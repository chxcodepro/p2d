//go:build !windows

package procutil

// VisibleWindow 只在 Windows 上实现：Linux、Mac 上启动窗口程序的命令要求加 &（Mac 用 open -a），不会卡住。
func VisibleWindow(pid int) (title, exe string, ok bool) { return "", "", false }
