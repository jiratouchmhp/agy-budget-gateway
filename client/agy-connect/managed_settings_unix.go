//go:build unix

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

func openManagedSettingsFileNoFollow(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
}

func verifyManagedSettingsOwnerOS(path string, info os.FileInfo) error {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return errors.New("unable to inspect file ownership")
	}
	if st.Uid != 0 {
		return fmt.Errorf("must be owned by root (uid 0), got uid %d", st.Uid)
	}
	if info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("must not be group- or world-writable (mode %04o)", info.Mode().Perm())
	}
	// Also verify the immediate parent directory is owned by root and not group/world-writable.
	if pInfo, err := os.Stat(filepath.Dir(path)); err == nil {
		if pst, ok := pInfo.Sys().(*syscall.Stat_t); ok && pst != nil {
			if pst.Uid != 0 {
				return fmt.Errorf("parent directory must be owned by root (uid 0), got uid %d", pst.Uid)
			}
		}
		if pInfo.Mode().Perm()&0o022 != 0 {
			return fmt.Errorf("parent directory must not be group- or world-writable (mode %04o)", pInfo.Mode().Perm())
		}
	}
	return nil
}
