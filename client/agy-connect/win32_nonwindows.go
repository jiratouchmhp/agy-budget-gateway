//go:build !windows

package main

import (
	"errors"
	"syscall"
)

func windowsSystem32Exe(name string) string {
	return name
}

func currentWindowsUserSID() string {
	return ""
}

func windowsMessageBox(_, _ string, _ uint32) int {
	return 0
}

func syncWindowsUserEnvRegistry(_ map[string]string, _ []string) error {
	return nil
}

func isWindowsErrnoAccessDenied(err error) bool {
	return errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.EPERM)
}

func isWindowsErrnoNotFound(err error) bool {
	return errors.Is(err, syscall.ENOENT)
}
