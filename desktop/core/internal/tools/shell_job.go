package tools

// 后台命令：shell_exec 不再傻等到超时。命令超过 wait_sec 还没结束、打开了窗口（Windows 上没用 start 启动的
// 窗口程序、弹出的凭据框和安装向导）、或者输出停在像「[Y/N]」「密码:」这样的提示上不动时，先把目前的输出交给模型，
// 命令转到后台接着运行，模型再用 shell_job 等待、查看或结束它。
// 做法参考 Codex 的 exec_command（yield_time_ms）和 OpenHands 的无新输出超时。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"p2d/core/internal/perm"
	"p2d/core/internal/procutil"
)

const (
	jobPoll = 250 * time.Millisecond
	// promptIdle 输出停在提示上多久算在等输入
	promptIdle = 2 * time.Second
	// windowAfter 命令运行多久后开始查窗口（start 启动的程序 cmd 马上就退出了，不用查）
	windowAfter = 800 * time.Millisecond
	maxJobs     = 20
	// jobKeep 结束了但模型没来取结果的后台命令保留多久
	jobKeep = time.Hour
	// defaultJobWait shell_job wait 默认等多久
	defaultJobWait = 30 * time.Second
	maxJobWaitSec  = 600
)

// nonInteractiveEnv 让常见工具不停下来问（参考 opencode、Goose）：git 不在终端里要账号密码、pip 不问、
// apt 不弹配置对话框、分页器直接输出。标准输入本来就是空的，这些只是让它们直接失败或继续，而不是卡住。
var nonInteractiveEnv = []string{
	"GIT_TERMINAL_PROMPT=0",
	"GIT_PAGER=cat",
	"PAGER=cat",
	"PIP_NO_INPUT=1",
	"DEBIAN_FRONTEND=noninteractive",
}

// outputSource 命令的输出：since(off) 返回第 off 字节之后的输出和目前的总字节数
type outputSource interface {
	since(off int) (string, int)
}

type shellJob struct {
	command string
	cwd     string
	note    string
	start   time.Time
	timeout time.Duration
	// pid 用来查窗口；为 0 时不查
	pid  int
	done chan struct{}
	kill func()

	mu        sync.Mutex
	id        int // 转到后台后才有编号
	out       outputSource
	errOut    outputSource
	exitCode  int
	waitErr   error
	endAt     time.Time
	endReason string // 超时、已取消、已按要求结束
	window    string // 打开的窗口（有窗口的程序不按超时结束）
	shownOut  int
	shownErr  int
	promptAt  int // 上次报告「在等输入」时的输出位置，同一个位置不重复报告
	timer     *time.Timer
}

var jobs = struct {
	sync.Mutex
	next int
	m    map[int]*shellJob
}{m: map[int]*shellJob{}}

func newJob(command, cwd, note string, timeout time.Duration) *shellJob {
	return &shellJob{command: command, cwd: cwd, note: note, start: time.Now(), timeout: timeout, done: make(chan struct{}), exitCode: -1}
}

// startProcJob 启动 exec.Cmd，输出收在内存里
func startProcJob(cmd *exec.Cmd, command, cwd, note string, timeout time.Duration) (*shellJob, error) {
	j := newJob(command, cwd, note, timeout)
	stdout := &limitedBuffer{limit: shellMaxOutput}
	stderr := &limitedBuffer{limit: shellMaxOutput / 2}
	j.out, j.errOut = stdout, stderr
	cmd.Dir = cwd
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	cmd.Stdin = nil
	if cmd.Env == nil {
		cmd.Env = append(os.Environ(), nonInteractiveEnv...)
	}
	cmd.WaitDelay = 3 * time.Second // 后台子进程占用管道时不至于一直卡住
	procutil.Prepare(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	j.pid = cmd.Process.Pid
	j.kill = func() { procutil.KillTree(cmd) }
	go func() {
		err := cmd.Wait()
		code := -1
		if cmd.ProcessState != nil {
			code = cmd.ProcessState.ExitCode()
		}
		j.finish(code, err)
	}()
	j.armTimeout()
	return j, nil
}

// armTimeout 到 timeout 还没结束就结束进程（打开了窗口的程序除外：那是用户要用的程序）
func (j *shellJob) armTimeout() {
	t := time.AfterFunc(j.timeout, func() {
		j.mu.Lock()
		if j.window != "" || !j.endAt.IsZero() {
			j.mu.Unlock()
			return
		}
		j.mu.Unlock()
		j.stop(fmt.Sprintf("超时（%v）已结束进程", j.timeout))
	})
	j.mu.Lock()
	j.timer = t
	j.mu.Unlock()
}

func (j *shellJob) finish(code int, err error) {
	j.mu.Lock()
	j.exitCode, j.waitErr, j.endAt = code, err, time.Now()
	if j.timer != nil {
		j.timer.Stop()
	}
	j.mu.Unlock()
	close(j.done)
}

func (j *shellJob) finished() bool {
	select {
	case <-j.done:
		return true
	default:
		return false
	}
}

// stop 结束进程并记下原因；等它真正退出（最多 10 秒）
func (j *shellJob) stop(reason string) {
	if j.finished() {
		return
	}
	j.mu.Lock()
	if j.endReason == "" {
		j.endReason = reason
	}
	j.mu.Unlock()
	if j.kill != nil {
		j.kill()
	}
	select {
	case <-j.done:
	case <-time.After(10 * time.Second):
	}
}

func (j *shellJob) outputs() (outputSource, outputSource) {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.out, j.errOut
}

func (j *shellJob) outTotal() int {
	o, e := j.outputs()
	_, a := o.since(math.MaxInt)
	_, b := e.since(math.MaxInt)
	return a + b
}

// lastLine 输出（标准输出和错误输出里后写的那个分不清，两个都看）的最后一行，没有换行结尾时才算
func (j *shellJob) promptLine() string {
	o, e := j.outputs()
	for _, src := range []outputSource{o, e} {
		_, total := src.since(math.MaxInt)
		s, _ := src.since(total - 300)
		s = strings.TrimRight(s, " \t")
		if s == "" || strings.HasSuffix(s, "\n") || strings.HasSuffix(s, "\r") {
			continue
		}
		if i := strings.LastIndexAny(s, "\r\n"); i >= 0 {
			s = s[i+1:]
		}
		if looksLikePrompt(s) {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

var (
	// promptWordRe 出现在最后一行任何位置都算
	promptWordRe = regexp.MustCompile(`(?i)\[y/n\]|\(y/n\)|\[yes/no\]|\(yes/no\)|\[y\]\s*yes|password|passphrase|密码|口令|请输入|按任意键|press any key|是否继续`)
	// promptEndRe 结尾是问号、冒号、> 的
	promptEndRe = regexp.MustCompile(`[?？:：>]$`)
)

// looksLikePrompt 输出的最后一行（没有换行）像不像在等输入
func looksLikePrompt(line string) bool {
	line = strings.TrimSpace(line)
	if line == "" || len(line) > 300 {
		return false
	}
	return promptWordRe.MatchString(line) || promptEndRe.MatchString(line)
}

type awaitState int

const (
	stateDone awaitState = iota
	stateRunning
	stateWindow
	statePrompt
)

// await 等命令结束，最多 wait；中途打开了窗口、停在等输入的提示上时提前返回。
// initial 为 true 表示 shell_exec 第一次等：ctx 取消（用户点了停止）时结束命令。shell_job 等的时候取消也结束（有窗口的除外）。
func (j *shellJob) await(ctx context.Context, wait time.Duration, initial bool) *Result {
	deadline := time.Now().Add(wait)
	// 等到超时（wait_sec 和 timeout_sec 一样）：让超时先结束进程，再返回最终结果，不要先报「还在运行」
	if end := j.start.Add(j.timeout); !deadline.Before(end) {
		deadline = end.Add(5 * time.Second)
	}
	tick := time.NewTicker(jobPoll)
	defer tick.Stop()
	lastTotal, lastChange := -1, time.Now()
	var lastWinCheck time.Time
	for {
		select {
		case <-j.done:
			return j.report(stateDone)
		case <-ctx.Done():
			j.mu.Lock()
			hasWindow := j.window != ""
			j.mu.Unlock()
			if hasWindow && !initial {
				return j.report(stateWindow)
			}
			j.stop("已取消")
			return j.report(stateDone)
		case <-tick.C:
		}
		now := time.Now()
		if !now.Before(deadline) {
			return j.report(stateRunning)
		}
		j.mu.Lock()
		knownWindow := j.window != ""
		j.mu.Unlock()
		if j.pid != 0 && !knownWindow && now.Sub(j.start) >= windowAfter && now.Sub(lastWinCheck) >= time.Second {
			lastWinCheck = now
			if title, exe, ok := procutil.VisibleWindow(j.pid); ok && !j.finished() {
				w := exe
				if title != "" {
					w = fmt.Sprintf("「%s」（%s）", title, exe)
				}
				j.mu.Lock()
				j.window = w
				j.mu.Unlock()
				return j.report(stateWindow)
			}
		}
		total := j.outTotal()
		if total != lastTotal {
			lastTotal, lastChange = total, now
			continue
		}
		j.mu.Lock()
		reported := j.promptAt == total
		j.mu.Unlock()
		if total > 0 && !reported && now.Sub(lastChange) >= promptIdle && now.Sub(j.start) >= promptIdle {
			if line := j.promptLine(); line != "" {
				j.mu.Lock()
				j.promptAt = total
				j.mu.Unlock()
				return j.reportPrompt(line, now.Sub(lastChange))
			}
		}
	}
}

func fmtDur(d time.Duration) string {
	s := int(d.Round(time.Second) / time.Second)
	if s < 60 {
		return fmt.Sprintf("%d 秒", s)
	}
	if s%60 == 0 {
		return fmt.Sprintf("%d 分钟", s/60)
	}
	return fmt.Sprintf("%d 分 %d 秒", s/60, s%60)
}

// writeOutput 把还没交给模型的输出写进结果
func (j *shellJob) writeOutput(sb *strings.Builder) {
	o, e := j.outputs()
	j.mu.Lock()
	fromOut, fromErr := j.shownOut, j.shownErr
	j.mu.Unlock()
	out, outTotal := o.since(fromOut)
	errOut, errTotal := e.since(fromErr)
	label := func(name string, from int) string {
		if from > 0 {
			return "--- " + name + "（接着上次）---\n"
		}
		return "--- " + name + " ---\n"
	}
	if out = strings.TrimRight(out, "\r\n"); out != "" {
		sb.WriteString(label("标准输出", fromOut))
		sb.WriteString(out)
		sb.WriteString("\n")
	}
	if errOut = strings.TrimRight(errOut, "\r\n"); errOut != "" {
		sb.WriteString(label("错误输出", fromErr))
		sb.WriteString(errOut)
		sb.WriteString("\n")
	}
	j.mu.Lock()
	if outTotal > j.shownOut {
		j.shownOut = outTotal
	}
	if errTotal > j.shownErr {
		j.shownErr = errTotal
	}
	j.mu.Unlock()
}

func (j *shellJob) report(st awaitState) *Result {
	var sb strings.Builder
	sb.WriteString(j.note)
	switch st {
	case stateDone:
		j.mu.Lock()
		id, reason, code, werr, end := j.id, j.endReason, j.exitCode, j.waitErr, j.endAt
		j.mu.Unlock()
		if id != 0 {
			fmt.Fprintf(&sb, "后台命令 #%d 已结束。\n", id)
			unregister(id)
		}
		if reason != "" {
			sb.WriteString(reason + "\n")
		} else if werr != nil && !errors.As(werr, new(*exec.ExitError)) && !errors.Is(werr, exec.ErrWaitDelay) {
			fmt.Fprintf(&sb, "执行出错：%v\n", werr)
		}
		if end.IsZero() {
			end = time.Now()
		}
		fmt.Fprintf(&sb, "退出码：%d（耗时 %.1f 秒，目录 %s）\n", code, end.Sub(j.start).Seconds(), j.cwd)
		j.writeOutput(&sb)
		res := TextResult(sb.String())
		res.IsError = reason != "" && !strings.HasPrefix(reason, "已按要求")
		return res
	case stateRunning:
		id := register(j)
		fmt.Fprintf(&sb, "命令还在运行（已运行 %s），已转到后台继续执行：后台编号 #%d。\n", fmtDur(time.Since(j.start)), id)
		before := sb.Len()
		j.writeOutput(&sb)
		if sb.Len() == before {
			sb.WriteString("（目前还没有输出）\n")
		}
		fmt.Fprintf(&sb, "下一步：要等它结束，调用 shell_job（action: \"wait\", id: %d）；它卡住了、在等输入或者不需要了，调用 shell_job（action: \"kill\", id: %d）结束它，再改用不需要交互的参数重新执行（如 -y、--yes、/quiet）。", id, id)
		j.mu.Lock()
		hasWindow := j.window != ""
		j.mu.Unlock()
		if !hasWindow {
			fmt.Fprintf(&sb, "运行满 %s 还没结束会自动结束。", fmtDur(j.timeout))
		}
		sb.WriteString("\n")
		return TextResult(sb.String())
	case stateWindow:
		id := register(j)
		j.mu.Lock()
		w := j.window
		j.mu.Unlock()
		fmt.Fprintf(&sb, "命令打开了窗口 %s，要等这个窗口关闭命令才会结束，所以不再等它（后台编号 #%d）。程序保持打开，不会被自动结束。\n", w, id)
		sb.WriteString("如果只是要打开这个程序，这样就可以了（以后用 start \"\" 程序 启动，命令会马上返回）。需要在窗口里操作时用 ui_tree / ui_act 或截图；" +
			"如果是安装程序向导、确认框这类不该弹出的窗口，用 shell_job（action: \"kill\"）结束它，改用静默参数（如 /S、/quiet、/qn）重新执行；要等它关闭后的结果，用 shell_job（action: \"wait\"）。\n")
		j.writeOutput(&sb)
		return TextResult(sb.String())
	}
	return TextResult(sb.String())
}

func (j *shellJob) reportPrompt(line string, idle time.Duration) *Result {
	var sb strings.Builder
	sb.WriteString(j.note)
	id := register(j)
	if len(line) > 120 {
		line = "…" + line[len(line)-120:]
	}
	fmt.Fprintf(&sb, "命令好像在等待输入：输出停在「%s」，已经 %s 没有变化（后台编号 #%d，命令还在运行）。这里不能向命令输入内容。\n", line, fmtDur(idle), id)
	j.writeOutput(&sb)
	fmt.Fprintf(&sb, "如果确实在等输入：调用 shell_job（action: \"kill\", id: %d）结束它，改用不需要交互的参数重新执行（如 -y、--yes、/quiet，winget 加 --accept-source-agreements --accept-package-agreements，PowerShell 加 -Confirm:$false），"+
		"需要密码的改用 admin: true 或请用户自己操作。如果只是还在处理，调用 shell_job（action: \"wait\", id: %d）接着等。\n", id, id)
	return TextResult(sb.String())
}

// ---------- 后台命令表 ----------

func register(j *shellJob) int {
	jobs.Lock()
	defer jobs.Unlock()
	j.mu.Lock()
	id := j.id
	j.mu.Unlock()
	if id != 0 {
		return id
	}
	pruneLocked()
	jobs.next++
	id = jobs.next
	j.mu.Lock()
	j.id = id
	j.mu.Unlock()
	jobs.m[id] = j
	return id
}

func unregister(id int) {
	jobs.Lock()
	delete(jobs.m, id)
	jobs.Unlock()
}

// pruneLocked 去掉结束很久的；太多时先去掉结束了的，再结束最早的（有窗口的除外）
func pruneLocked() {
	ids := make([]int, 0, len(jobs.m))
	for id, j := range jobs.m {
		j.mu.Lock()
		end := j.endAt
		j.mu.Unlock()
		if !end.IsZero() && time.Since(end) > jobKeep {
			delete(jobs.m, id)
			continue
		}
		ids = append(ids, id)
	}
	if len(ids) < maxJobs {
		return
	}
	sort.Ints(ids)
	for _, onlyFinished := range []bool{true, false} {
		for _, id := range ids {
			if len(jobs.m) < maxJobs {
				return
			}
			j, ok := jobs.m[id]
			if !ok {
				continue
			}
			j.mu.Lock()
			hasWindow := j.window != ""
			j.mu.Unlock()
			if onlyFinished && !j.finished() || hasWindow {
				continue
			}
			delete(jobs.m, id)
			go j.stop("后台命令太多，已结束最早的")
		}
	}
}

// StopJobs 电脑端服务退出时结束后台命令（打开了窗口的程序留着）
func StopJobs() {
	jobs.Lock()
	list := make([]*shellJob, 0, len(jobs.m))
	for _, j := range jobs.m {
		list = append(list, j)
	}
	jobs.m = map[int]*shellJob{}
	jobs.Unlock()
	var wg sync.WaitGroup
	for _, j := range list {
		j.mu.Lock()
		hasWindow := j.window != ""
		j.mu.Unlock()
		if hasWindow || j.finished() {
			continue
		}
		wg.Add(1)
		go func(j *shellJob) {
			defer wg.Done()
			j.stop("电脑端服务退出")
		}(j)
	}
	wg.Wait()
}

// ---------- shell_job 工具 ----------

func registerShellJob(r *Registry) {
	r.Add(&Tool{
		Name: "shell_job",
		Description: "等待、查看或结束转到后台的命令（shell_exec 超过等待时间、打开了窗口或停在等待输入的提示上时，命令会转到后台继续运行，结果里有后台编号 #N）。" +
			"action：wait（默认）等它结束，最多等 wait_sec 秒，中途有窗口或停在等输入时提前返回，返回新的输出；kill 结束它和它启动的子进程；list 列出所有后台命令。",
		InputSchema: object(map[string]prop{
			"action":   enum("要做什么，默认 wait", "wait", "kill", "list"),
			"id":       intg("后台编号（shell_exec 结果里的 #N）；list 时不用填"),
			"wait_sec": intg("wait 时最多等多少秒，默认 30，最大 600"),
		}),
		Category: perm.CatShell,
		Kind:     perm.Dangerous,
		Handler:  shellJobTool,
	})
}

func shellJobTool(ctx context.Context, raw json.RawMessage) (*Result, error) {
	var a struct {
		Action  string `json:"action"`
		ID      int    `json:"id"`
		WaitSec int    `json:"wait_sec"`
	}
	if err := decode(raw, &a); err != nil {
		return nil, err
	}
	if a.Action == "list" {
		return TextResult(listJobs()), nil
	}
	jobs.Lock()
	j := jobs.m[a.ID]
	jobs.Unlock()
	if j == nil {
		if a.ID == 0 {
			return nil, errors.New("需要 id（后台编号）；不知道编号时用 action: \"list\" 查看")
		}
		return ErrorResult(fmt.Sprintf("没有后台命令 #%d（可能已经结束并取过结果，或者电脑端服务重启过）。用 action: \"list\" 查看现有的后台命令。", a.ID)), nil
	}
	switch a.Action {
	case "kill":
		j.stop("已按要求结束")
		return j.report(stateDone), nil
	case "", "wait":
		wait := defaultJobWait
		if a.WaitSec > 0 {
			if a.WaitSec > maxJobWaitSec {
				a.WaitSec = maxJobWaitSec
			}
			wait = time.Duration(a.WaitSec) * time.Second
		}
		return j.await(ctx, wait, false), nil
	default:
		return nil, fmt.Errorf("不认识的 action：%s（可用 wait、kill、list）", a.Action)
	}
}

func listJobs() string {
	jobs.Lock()
	pruneLocked()
	list := make([]*shellJob, 0, len(jobs.m))
	for _, j := range jobs.m {
		list = append(list, j)
	}
	jobs.Unlock()
	if len(list) == 0 {
		return "没有后台命令。"
	}
	sort.Slice(list, func(a, b int) bool { return list[a].id < list[b].id })
	var sb strings.Builder
	for _, j := range list {
		j.mu.Lock()
		id, end, code, w := j.id, j.endAt, j.exitCode, j.window
		j.mu.Unlock()
		cmd := j.command
		if r := []rune(cmd); len(r) > 80 {
			cmd = string(r[:80]) + "…"
		}
		var st string
		switch {
		case !end.IsZero():
			st = fmt.Sprintf("已结束，退出码 %d，结果还没取（用 wait 取）", code)
		case w != "":
			st = fmt.Sprintf("运行中（已 %s），打开了窗口 %s", fmtDur(time.Since(j.start)), w)
		default:
			st = fmt.Sprintf("运行中（已 %s）", fmtDur(time.Since(j.start)))
		}
		fmt.Fprintf(&sb, "#%d %s：%s\n", id, st, cmd)
	}
	return sb.String()
}
