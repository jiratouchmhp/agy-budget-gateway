//go:build windows

package main

import (
	"fmt"
	"os"
	"strings"
	"syscall"
	"unsafe"
)

const (
	winSeFileObject              = 1
	winOwnerSecurityInformation  = 0x00000001
	winSIDSystem                 = "S-1-5-18"
	winSIDBuiltinAdministrators  = "S-1-5-32-544"
	winSIDBuiltinUsers           = "S-1-5-32-545"
)

var procGetNamedSecurityInfoW = winAdvapi32.NewProc("GetNamedSecurityInfoW")

func openManagedSettingsFileNoFollow(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY, 0)
}

func verifyManagedSettingsOwnerOS(path string, _ os.FileInfo) error {
	pathPtr, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	var ownerSID *syscall.SID
	var secDesc syscall.Handle
	r1, _, _ := procGetNamedSecurityInfoW.Call(
		uintptr(unsafe.Pointer(pathPtr)),
		uintptr(winSeFileObject),
		uintptr(winOwnerSecurityInformation),
		uintptr(unsafe.Pointer(&ownerSID)),
		0,
		0,
		0,
		uintptr(unsafe.Pointer(&secDesc)),
	)
	if r1 != 0 {
		return fmt.Errorf("GetNamedSecurityInfoW failed: %w", syscall.Errno(r1))
	}
	if secDesc != 0 {
		defer func() { _, _ = syscall.LocalFree(secDesc) }()
	}
	if ownerSID == nil {
		return fmt.Errorf("file has no owner SID")
	}
	sidStr, err := ownerSID.String()
	if err != nil {
		return fmt.Errorf("format owner SID: %w", err)
	}
	upper := strings.ToUpper(strings.TrimSpace(sidStr))
	if upper != winSIDSystem && upper != winSIDBuiltinAdministrators {
		return fmt.Errorf("must be owned by SYSTEM (%s) or Administrators (%s), got %s", winSIDSystem, winSIDBuiltinAdministrators, upper)
	}
	return nil
}
