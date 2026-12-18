//go:build windows

package procutil

import (
	"sync"
	"syscall"
	"unsafe"
)

var (
	user32                       = syscall.NewLazyDLL("user32.dll")
	procEnumWindows              = user32.NewProc("EnumWindows")
	procGetWindowThreadProcessId = user32.NewProc("GetWindowThreadProcessId")
	procIsWindowVisible          = user32.NewProc("IsWindowVisible")
	procGetWindowTextW           = user32.NewProc("GetWindowTextW")
	procGetWindowRect            = user32.NewProc("GetWindowRect")
)

// 一个进程里 syscall.NewCallback 能建的回调有上限，只建一个，用锁保护共享状态
var (
	enumMu   sync.Mutex
	enumPids map[uint32]string
	enumHit  struct {
		title, exe string
		ok         bool
	}
	enumCb = syscall.NewCallback(enumWindow)
)

func enumWindow(hwnd, _ uintptr) uintptr {
	if v, _, _ := procIsWindowVisible.Call(hwnd); v == 0 {
		return 1
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	exe, ok := enumPids[pid]
	if !ok {
		return 1
	}
	var r struct{ l, t, r, b int32 }
	procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
	if r.r-r.l <= 0 || r.b-r.t <= 0 {
		return 1
	}
	buf := make([]uint16, 256)
	n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	title := syscall.UTF16ToString(buf[:n])
	if !enumHit.ok || (enumHit.title == "" && title != "") {
		enumHit.title, enumHit.exe, enumHit.ok = title, exe, true
	}
	if title != "" {
		return 0 // 找到有标题的窗口就够了
	}
	return 1
}

// VisibleWindow 进程 pid 和它的子孙进程有没有打开可见的顶层窗口；有的话返回窗口标题（可能为空）和程序名。
// 用来判断 cmd /C 是不是在等一个窗口程序关闭（没用 start 启动记事本、安装程序弹出向导、PowerShell 弹出凭据框等）。
func VisibleWindow(pid int) (title, exe string, ok bool) {
	pids := processTree(uint32(pid))
	if len(pids) == 0 {
		return "", "", false
	}
	enumMu.Lock()
	defer enumMu.Unlock()
	enumPids = pids
	enumHit.title, enumHit.exe, enumHit.ok = "", "", false
	procEnumWindows.Call(enumCb, 0)
	enumPids = nil
	return enumHit.title, enumHit.exe, enumHit.ok
}

// processTree 进程 root 和它所有子孙进程：进程号 → 程序名
func processTree(root uint32) map[uint32]string {
	h, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer syscall.CloseHandle(h)
	parent := map[uint32]uint32{}
	names := map[uint32]string{}
	var pe syscall.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	for err = syscall.Process32First(h, &pe); err == nil; err = syscall.Process32Next(h, &pe) {
		parent[pe.ProcessID] = pe.ParentProcessID
		names[pe.ProcessID] = syscall.UTF16ToString(pe.ExeFile[:])
	}
	if _, ok := names[root]; !ok {
		return nil
	}
	out := map[uint32]string{root: names[root]}
	for changed := true; changed; {
		changed = false
		for p, pp := range parent {
			if _, in := out[p]; in || p == pp {
				continue
			}
			if _, pin := out[pp]; pin {
				out[p] = names[p]
				changed = true
			}
		}
	}
	return out
}
