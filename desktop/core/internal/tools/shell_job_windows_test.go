//go:build windows

package tools

import (
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// 测试用的窗口程序：开一个屏幕外、不抢焦点的小窗口，然后一直等着（像没用 start 启动的记事本）
func TestHelperWindowProgram(t *testing.T) {
	if os.Getenv("P2D_WINDOW_HELPER") == "" {
		t.Skip("只在 TestShellExecWindow 里作为子进程运行")
	}
	user32 := syscall.NewLazyDLL("user32.dll")
	create := user32.NewProc("CreateWindowExW")
	cls, _ := syscall.UTF16PtrFromString("STATIC")
	title, _ := syscall.UTF16PtrFromString("p2d 测试窗口")
	const (
		wsExNoActivate = 0x08000000
		wsExToolWindow = 0x00000080
		wsPopup        = 0x80000000
		wsVisible      = 0x10000000
	)
	off := int32(-32000)
	h, _, err := create.Call(wsExNoActivate|wsExToolWindow, uintptr(unsafe.Pointer(cls)), uintptr(unsafe.Pointer(title)),
		wsPopup|wsVisible, uintptr(off), uintptr(off), 120, 80, 0, 0, 0, 0)
	if h == 0 {
		t.Fatalf("建窗口失败：%v", err)
	}
	time.Sleep(60 * time.Second)
}

// 命令打开了窗口：1～2 秒就返回、说明窗口标题，程序不被结束；shell_job kill 能结束它
func TestShellExecWindow(t *testing.T) {
	t.Setenv("P2D_WINDOW_HELPER", "1")
	cmd := `"` + os.Args[0] + `" -test.run=^TestHelperWindowProgram$`
	text, took := runShell(t, map[string]any{"command": cmd, "wait_sec": 20, "timeout_sec": 3})
	if took > 5*time.Second || !strings.Contains(text, "打开了窗口") || !strings.Contains(text, "p2d 测试窗口") {
		t.Fatalf("应该很快认出打开了窗口（用了 %v）：\n%s", took, text)
	}
	id := jobID(t, text)
	// 有窗口的程序不按 timeout_sec（3 秒）结束
	time.Sleep(4 * time.Second)
	if l := runJob(t, map[string]any{"action": "list"}); !strings.Contains(l, "打开了窗口") {
		t.Fatalf("超过 timeout_sec 后窗口程序不该被结束：\n%s", l)
	}
	if k := runJob(t, map[string]any{"action": "kill", "id": id}); !strings.Contains(k, "已按要求结束") {
		t.Fatalf("kill 的结果不对：\n%s", k)
	}
}
