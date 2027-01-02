//go:build windows

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

var (
	winAdvapi32            = syscall.NewLazyDLL("advapi32.dll")
	winUser32              = syscall.NewLazyDLL("user32.dll")
	procRegSetValueExW     = winAdvapi32.NewProc("RegSetValueExW")
	procRegDeleteValueW    = winAdvapi32.NewProc("RegDeleteValueW")
	procMessageBoxW        = winUser32.NewProc("MessageBoxW")
	procSendMessageTimeout = winUser32.NewProc("SendMessageTimeoutW")
)

const (
	winHWNDBroadcast    = uintptr(0xFFFF)
	winWMSettingChange  = uintptr(0x001A)
	winSMTOAbortIfHung  = uintptr(0x0002)
	winErrAccessDenied  = syscall.Errno(5)
	winErrFileNotFound  = syscall.Errno(2)
	winErrPathNotFound  = syscall.Errno(3)
	winErrPrivNotHeld   = syscall.Errno(1314)
)

func windowsSystem32Exe(name string) string {
	sysRoot := strings.TrimSpace(os.Getenv("SystemRoot"))
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}
	return filepath.Join(sysRoot, "System32", name)
}

func currentWindowsUserSID() string {
	proc, err := syscall.GetCurrentProcess()
	if err != nil {
		return ""
	}
	var token syscall.Token
	if err := syscall.OpenProcessToken(proc, syscall.TOKEN_QUERY, &token); err != nil {
		return ""
	}
	defer token.Close()

	tu, err := token.GetTokenUser()
	if err != nil || tu == nil || tu.User.Sid == nil {
		return ""
	}
	sidStr, err := tu.User.Sid.String()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(sidStr)
}

// windowsMessageBox invokes Win32 user32.dll MessageBoxW natively (no PowerShell, CLM-safe).
func windowsMessageBox(text, caption string, flags uint32) int {
	textPtr, err := syscall.UTF16PtrFromString(text)
	if err != nil {
		return 0
	}
	captionPtr, err := syscall.UTF16PtrFromString(caption)
	if err != nil {
		return 0
	}
	r1, _, _ := procMessageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(textPtr)),
		uintptr(unsafe.Pointer(captionPtr)),
		uintptr(flags),
	)
	return int(r1)
}

// syncWindowsUserEnvRegistry writes/deletes HKCU\Environment values via advapi32.dll
// and broadcasts WM_SETTINGCHANGE via SendMessageTimeoutW (no PowerShell, CLM-safe).
func syncWindowsUserEnvRegistry(setPairs map[string]string, deleteKeys []string) error {
	subkey, err := syscall.UTF16PtrFromString("Environment")
	if err != nil {
		return err
	}
	var hKey syscall.Handle
	if err := syscall.RegOpenKeyEx(syscall.HKEY_CURRENT_USER, subkey, 0, syscall.KEY_SET_VALUE, &hKey); err != nil {
		return fmt.Errorf("open HKCU\\Environment: %w", err)
	}
	defer syscall.RegCloseKey(hKey)

	var firstErr error
	for k, v := range setPairs {
		namePtr, nErr := syscall.UTF16PtrFromString(k)
		if nErr != nil {
			if firstErr == nil {
				firstErr = nErr
			}
			continue
		}
		valUTF16, vErr := syscall.UTF16FromString(v)
		if vErr != nil {
			if firstErr == nil {
				firstErr = vErr
			}
			continue
		}
		byteLen := uint32(len(valUTF16) * 2)
		r1, _, _ := procRegSetValueExW.Call(
			uintptr(hKey),
			uintptr(unsafe.Pointer(namePtr)),
			0,
			uintptr(syscall.REG_SZ),
			uintptr(unsafe.Pointer(&valUTF16[0])),
			uintptr(byteLen),
		)
		if r1 != 0 && firstErr == nil {
			firstErr = fmt.Errorf("RegSetValueExW(%s): %w", k, syscall.Errno(r1))
		}
	}
	for _, k := range deleteKeys {
		namePtr, nErr := syscall.UTF16PtrFromString(k)
		if nErr != nil {
			continue
		}
		r1, _, _ := procRegDeleteValueW.Call(
			uintptr(hKey),
			uintptr(unsafe.Pointer(namePtr)),
		)
		if r1 != 0 && syscall.Errno(r1) != winErrFileNotFound && syscall.Errno(r1) != winErrPathNotFound && firstErr == nil {
			firstErr = fmt.Errorf("RegDeleteValueW(%s): %w", k, syscall.Errno(r1))
		}
	}

	if envParam, pErr := syscall.UTF16PtrFromString("Environment"); pErr == nil {
		var result uintptr
		_, _, _ = procSendMessageTimeout.Call(
			winHWNDBroadcast,
			winWMSettingChange,
			0,
			uintptr(unsafe.Pointer(envParam)),
			winSMTOAbortIfHung,
			5000,
			uintptr(unsafe.Pointer(&result)),
		)
	}
	return firstErr
}

func isWindowsErrnoAccessDenied(err error) bool {
	return errors.Is(err, winErrAccessDenied) || errors.Is(err, winErrPrivNotHeld)
}

func isWindowsErrnoNotFound(err error) bool {
	return errors.Is(err, winErrFileNotFound) || errors.Is(err, winErrPathNotFound)
}
