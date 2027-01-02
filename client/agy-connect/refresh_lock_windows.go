//go:build windows

package main

import (
	"os"
	"syscall"
	"unsafe"
)

var (
	refreshLockKernel32 = syscall.NewLazyDLL("kernel32.dll")
	procLockFileEx      = refreshLockKernel32.NewProc("LockFileEx")
	procUnlockFileEx    = refreshLockKernel32.NewProc("UnlockFileEx")
)

const (
	winLockfileExclusiveLock   = 0x00000002
	winLockfileFailImmediately = 0x00000001
	winErrLockViolation        = syscall.Errno(33)
)

func openRefreshLockFileNoFollow(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
}

func tryAcquireOSFileLock(f *os.File) (bool, error) {
	var ol syscall.Overlapped
	r1, _, e1 := procLockFileEx.Call(
		f.Fd(),
		uintptr(winLockfileExclusiveLock|winLockfileFailImmediately),
		0,
		1,
		0,
		uintptr(unsafe.Pointer(&ol)),
	)
	if r1 != 0 {
		return true, nil
	}
	if e1 == winErrLockViolation {
		return false, nil
	}
	return false, e1
}

func releaseOSFileLock(f *os.File) error {
	var ol syscall.Overlapped
	r1, _, e1 := procUnlockFileEx.Call(
		f.Fd(),
		0,
		1,
		0,
		uintptr(unsafe.Pointer(&ol)),
	)
	if r1 != 0 {
		return nil
	}
	return e1
}
