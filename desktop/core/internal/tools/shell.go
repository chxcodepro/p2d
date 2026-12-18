package tools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"

	"p2d/core/internal/perm"
	"p2d/core/internal/sysinfo"
	"p2d/core/internal/textenc"
)

const shellMaxOutput = 100 * 1024

const (
	// defaultLifetime 命令最长运行多久（timeout_sec 的默认值）。转到后台后仍按它结束，打开了窗口的程序除外
	defaultLifetime = 300 * time.Second
	maxLifetimeSec  = 1800
	// defaultWait shell_exec 这次调用最多等多久（wait_sec 的默认值），还没结束就转到后台、先把输出交给模型
	defaultWait = 20 * time.Second
)

func registerShell(r *Registry) {
	shellName := posixShellName()
	if runtime.GOOS == "windows" {
		shellName = "cmd.exe"
	}
	r.Add(&Tool{
		Name: "shell_exec",
		Description: "在电脑上执行命令并返回退出码和输出（当前系统使用 " + shellName + "）。" +
			"适合查询信息、运行脚本、启动程序。标准输入是空的，不能交互：要确认的命令加 -y、--yes、/quiet 之类的参数。" +
			"启动 GUI 程序时，Windows 用 `start \"\" 程序`，Mac 用 `open -a 程序名`，Linux 在命令末尾加 `&`。" +
			"命令超过 wait_sec（默认 20 秒）还没结束、打开了窗口、或者停在等待输入的提示上时，不会一直等：先返回目前的输出，命令转到后台继续运行，" +
			"结果里给出后台编号，用 shell_job 等待、查看或结束它。" +
			"需要管理员 / root 权限的命令（启停系统服务、安装驱动、写系统目录、重置网络等）设置 admin 为 true：" +
			"电脑上会弹出系统授权框（Windows UAC，Mac 为系统密码框，Linux 为 pkexec 密码框），需要用户在电脑上确认。",
		InputSchema: object(map[string]prop{
			"command":     str("要执行的命令"),
			"cwd":         str("工作目录，默认为用户主目录"),
			"timeout_sec": intg("命令最长运行多少秒，到时结束进程，默认 300，最大 1800"),
			"wait_sec":    intg("这次最多等多少秒，默认 20；到时还没结束就转到后台继续运行。确定要等到结束（如运行安装、扫描脚本）时设成和 timeout_sec 一样"),
			"admin":       boolean("以管理员 / root 身份执行（会请求用户在电脑上授权）"),
		}, "command"),
		Category: perm.CatShell,
		Kind:     perm.Dangerous,
		Handler:  shellExec,
	})
	registerShellJob(r)
}

// limitedBuffer 只保留前一部分和最后一部分输出，防止内存暴涨。
// 按写入的总字节数记位置：since(off) 取第 off 字节之后的输出（转到后台的命令每次只交新的输出）。
type limitedBuffer struct {
	mu      sync.Mutex
	head    bytes.Buffer
	tail    []byte
	dropped int
	limit   int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	n := len(p)
	headLimit := b.limit / 2
	if room := headLimit - b.head.Len(); room > 0 {
		if room > len(p) {
			room = len(p)
		}
		b.head.Write(p[:room])
		p = p[room:]
	}
	if len(p) > 0 {
		b.tail = append(b.tail, p...)
		tailLimit := b.limit - headLimit
		if over := len(b.tail) - tailLimit; over > 0 {
			b.dropped += over
			b.tail = append(b.tail[:0], b.tail[over:]...)
		}
	}
	return n, nil
}

func (b *limitedBuffer) String() string {
	s, _ := b.since(0)
	return s
}

// since 返回第 off 字节之后的输出（中间被丢掉的部分用省略号代替）和目前写入的总字节数。
func (b *limitedBuffer) since(off int) (string, int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	head := b.head.Bytes()
	tailStart := len(head) + b.dropped
	total := tailStart + len(b.tail)
	if off < 0 {
		off = 0
	}
	if off >= total {
		return "", total
	}
	var sb strings.Builder
	if off < len(head) {
		s, _ := textenc.Decode(head[off:])
		sb.WriteString(s)
		off = len(head)
	}
	if off < tailStart {
		fmt.Fprintf(&sb, "\n…（中间省略 %d 字节）…\n", tailStart-off)
		off = tailStart
	}
	s, _ := textenc.Decode(b.tail[off-tailStart:])
	sb.WriteString(s)
	return sb.String(), total
}

func shellCommand(command string) *exec.Cmd {
	if runtime.GOOS == "windows" {
		cmd := exec.Command("cmd.exe")
		// 直接传入原始命令行，避免 Go 对引号再次转义导致 cmd 解析错误
		setRawCmdLine(cmd, `cmd.exe /S /C "`+command+`"`)
		return cmd
	}
	return posixShell(command)
}

// shellTimes 把 timeout_sec、wait_sec 换成时长：timeout 默认 300 秒、最大 1800；wait 默认 20 秒，不超过 timeout
func shellTimes(timeoutSec, waitSec int) (timeout, wait time.Duration) {
	timeout = defaultLifetime
	if timeoutSec > 0 {
		if timeoutSec > maxLifetimeSec {
			timeoutSec = maxLifetimeSec
		}
		timeout = time.Duration(timeoutSec) * time.Second
	}
	wait = defaultWait
	if waitSec > 0 {
		wait = time.Duration(waitSec) * time.Second
	}
	if wait > timeout {
		wait = timeout
	}
	return timeout, wait
}

func shellExec(ctx context.Context, raw json.RawMessage) (*Result, error) {
	var a struct {
		Command    string `json:"command"`
		Cwd        string `json:"cwd"`
		TimeoutSec int    `json:"timeout_sec"`
		WaitSec    int    `json:"wait_sec"`
		Admin      bool   `json:"admin"`
	}
	if err := decode(raw, &a); err != nil {
		return nil, err
	}
	if strings.TrimSpace(a.Command) == "" {
		return nil, errors.New("command 不能为空")
	}
	timeout, wait := shellTimes(a.TimeoutSec, a.WaitSec)
	cwd := a.Cwd
	if cwd == "" {
		cwd, _ = os.UserHomeDir()
	} else {
		cwd = resolvePath(cwd)
	}

	if a.Admin && !sysinfo.IsAdmin() {
		return shellExecAdmin(ctx, a.Command, cwd, timeout, wait)
	}
	return runCommand(ctx, shellCommand(a.Command), a.Command, cwd, timeout, wait, ""), nil
}

// runCommand 启动命令，最多等 wait：结束了就返回退出码和输出；还没结束（或打开了窗口、停在等待输入的提示上）
// 就转到后台继续运行，返回目前的输出和后台编号。note 显示在结果开头。
func runCommand(ctx context.Context, cmd *exec.Cmd, command, cwd string, timeout, wait time.Duration, note string) *Result {
	j, err := startProcJob(cmd, command, cwd, note, timeout)
	if err != nil {
		return ErrorResult(note + fmt.Sprintf("无法启动命令：%v", err))
	}
	return j.await(ctx, wait, true)
}

func firstText(r *Result) string {
	if r == nil || len(r.Content) == 0 {
		return ""
	}
	return r.Content[0].Text
}
