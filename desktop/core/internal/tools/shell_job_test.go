package tools

import (
	"context"
	"encoding/json"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func runShell(t *testing.T, args map[string]any) (string, time.Duration) {
	t.Helper()
	raw, _ := json.Marshal(args)
	st := time.Now()
	r, err := shellExec(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	return firstText(r), time.Since(st)
}

func runJob(t *testing.T, args map[string]any) string {
	t.Helper()
	raw, _ := json.Marshal(args)
	r, err := shellJobTool(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	return firstText(r)
}

var jobIDRe = regexp.MustCompile(`后台编号 #(\d+)`)

func jobID(t *testing.T, text string) int {
	t.Helper()
	m := jobIDRe.FindStringSubmatch(text)
	if m == nil {
		t.Fatalf("结果里没有后台编号：\n%s", text)
	}
	n, _ := strconv.Atoi(m[1])
	return n
}

// 慢命令：先输出 first，过 sec 秒再输出 second
func slowCmd(first, second string, sec int) string {
	if runtime.GOOS == "windows" {
		return "echo " + first + " & ping -n " + strconv.Itoa(sec+1) + " 127.0.0.1 >nul & echo " + second
	}
	return "echo " + first + "; sleep " + strconv.Itoa(sec) + "; echo " + second
}

func TestLimitedBufferSince(t *testing.T) {
	b := &limitedBuffer{limit: 20}
	b.Write([]byte("0123456789"))
	if s, n := b.since(4); s != "456789" || n != 10 {
		t.Fatalf("since(4) = %q, %d", s, n)
	}
	b.Write([]byte("abcdefghijklmnopqrstuvwxyz")) // 头 10 字节 + 尾 10 字节，中间丢掉 16 字节
	if s, n := b.since(0); n != 36 || !strings.HasPrefix(s, "0123456789") || !strings.HasSuffix(s, "qrstuvwxyz") || !strings.Contains(s, "省略 16 字节") {
		t.Fatalf("since(0) = %q, %d", s, n)
	}
	if s, _ := b.since(30); s != "uvwxyz" {
		t.Fatalf("since(30) = %q", s)
	}
	if s, _ := b.since(36); s != "" {
		t.Fatalf("since(36) = %q", s)
	}
}

func TestLooksLikePrompt(t *testing.T) {
	yes := []string{"Continue? [Y/N]", "Do you agree to all the source agreements terms?\n[Y] Yes  [N] No: ", "Password:", "请输入密码：", "Enter passphrase for key 'id_rsa': ", "请按任意键继续. . . "}
	no := []string{"Downloading 45%", "完成", "Resolving deltas: 100% (5/5), done."}
	for _, s := range yes {
		if i := strings.LastIndex(s, "\n"); i >= 0 {
			s = s[i+1:]
		}
		if !looksLikePrompt(s) {
			t.Errorf("应该算提示：%q", s)
		}
	}
	for _, s := range no {
		if looksLikePrompt(s) {
			t.Errorf("不该算提示：%q", s)
		}
	}
}

func TestShellExecQuick(t *testing.T) {
	text, _ := runShell(t, map[string]any{"command": "echo hello"})
	if !strings.Contains(text, "退出码：0") || !strings.Contains(text, "hello") || strings.Contains(text, "后台") {
		t.Fatalf("快速命令的结果不对：\n%s", text)
	}
}

// 超过 wait_sec 转到后台，shell_job wait 拿到后面的输出和退出码，前面给过的输出不再重复
func TestShellExecYieldAndWait(t *testing.T) {
	text, took := runShell(t, map[string]any{"command": slowCmd("first-part", "second-part", 3), "wait_sec": 1})
	if took > 3*time.Second || !strings.Contains(text, "还在运行") || !strings.Contains(text, "first-part") {
		t.Fatalf("应该 1 秒左右转到后台（用了 %v）：\n%s", took, text)
	}
	id := jobID(t, text)
	if l := runJob(t, map[string]any{"action": "list"}); !strings.Contains(l, "#"+strconv.Itoa(id)+" 运行中") {
		t.Fatalf("list 里没有这个后台命令：\n%s", l)
	}
	done := runJob(t, map[string]any{"action": "wait", "id": id, "wait_sec": 20})
	if !strings.Contains(done, "已结束") || !strings.Contains(done, "退出码：0") || !strings.Contains(done, "second-part") || strings.Contains(done, "first-part") {
		t.Fatalf("wait 的结果不对：\n%s", done)
	}
	// 结果取过以后就不在表里了
	if again := runJob(t, map[string]any{"id": id}); !strings.Contains(again, "没有后台命令") {
		t.Fatalf("取过结果后还在：\n%s", again)
	}
}

func TestShellJobKill(t *testing.T) {
	text, _ := runShell(t, map[string]any{"command": slowCmd("x", "never", 60), "wait_sec": 1})
	id := jobID(t, text)
	st := time.Now()
	killed := runJob(t, map[string]any{"action": "kill", "id": id})
	if time.Since(st) > 8*time.Second || !strings.Contains(killed, "已按要求结束") || strings.Contains(killed, "never") {
		t.Fatalf("kill 的结果不对（用了 %v）：\n%s", time.Since(st), killed)
	}
}

// 输出停在「[Y/N]」上：2 秒多就返回，不等满 wait_sec
func TestShellExecPrompt(t *testing.T) {
	cmd := "printf 'Continue? [y/n] '; sleep 20"
	if runtime.GOOS == "windows" {
		cmd = "<nul set /p =Continue? [Y/N] & ping -n 21 127.0.0.1 >nul"
	}
	text, took := runShell(t, map[string]any{"command": cmd, "wait_sec": 15})
	if took > 6*time.Second || !strings.Contains(text, "等待输入") || !strings.Contains(text, "Continue?") {
		t.Fatalf("应该在几秒内认出在等输入（用了 %v）：\n%s", took, text)
	}
	runJob(t, map[string]any{"action": "kill", "id": jobID(t, text)})
}

// 超时照常结束进程
func TestShellExecTimeout(t *testing.T) {
	text, took := runShell(t, map[string]any{"command": slowCmd("x", "never", 30), "timeout_sec": 2})
	if took > 8*time.Second || !strings.Contains(text, "超时") || strings.Contains(text, "never") {
		t.Fatalf("超时结果不对（用了 %v）：\n%s", took, text)
	}
}

// 用户点停止：第一次等的时候取消，命令被结束
func TestShellExecCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(time.Second)
		cancel()
	}()
	raw, _ := json.Marshal(map[string]any{"command": slowCmd("x", "never", 30)})
	st := time.Now()
	r, _ := shellExec(ctx, raw)
	if text := firstText(r); time.Since(st) > 8*time.Second || !strings.Contains(text, "已取消") || !r.IsError {
		t.Fatalf("取消的结果不对（用了 %v）：\n%s", time.Since(st), text)
	}
}

func TestShellTimes(t *testing.T) {
	cases := []struct {
		timeout, wait int
		wantT, wantW  time.Duration
	}{
		{0, 0, 300 * time.Second, 20 * time.Second},
		{10, 0, 10 * time.Second, 10 * time.Second},
		{120, 120, 120 * time.Second, 120 * time.Second},
		{99999, 5, 1800 * time.Second, 5 * time.Second},
	}
	for _, c := range cases {
		tt, w := shellTimes(c.timeout, c.wait)
		if tt != c.wantT || w != c.wantW {
			t.Errorf("shellTimes(%d, %d) = %v, %v", c.timeout, c.wait, tt, w)
		}
	}
}
