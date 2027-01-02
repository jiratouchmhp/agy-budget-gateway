package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const refreshLockRetryInterval = 15 * time.Millisecond

// DefaultRefreshLockPath returns ~/.config/antigravity/refresh.lock (or a profile-specific
// lock path when homeDir is provided), aligned with the VS Code extension's lock contract.
// Returns "" if the home directory cannot be resolved; callers MUST fail closed rather than
// falling back to a shared world-writable /tmp directory.
func DefaultRefreshLockPath(homeDir string) string {
	dir := strings.TrimSpace(homeDir)
	if dir == "" {
		h, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(h) == "" {
			return ""
		}
		dir = h
	}
	return filepath.Join(dir, ".config", "antigravity", "refresh.lock")
}

// AcquireRefreshFileLock acquires an exclusive cross-process OS file lock on lockPath
// (Unix flock / Windows LockFileEx), polling until acquired or ctx is canceled/expired.
// Callers MUST invoke the returned unlock function when finished.
func AcquireRefreshFileLock(ctx context.Context, lockPath string) (func(), error) {
	cleaned := strings.TrimSpace(lockPath)
	if cleaned == "" {
		return nil, errors.New("refresh lock path is empty (unable to resolve home directory); refusing insecure /tmp fallback")
	}
	if ctx == nil {
		ctx = context.Background()
	}

	dir := filepath.Dir(cleaned)
	if dir != "" && dir != "." {
		if dInfo, lErr := os.Lstat(dir); lErr == nil && dInfo.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("refusing to open refresh lock inside symlinked directory %s", dir)
		}
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, fmt.Errorf("create refresh lock directory %s: %w", dir, err)
		}
	}

	created := false
	f, err := os.OpenFile(cleaned, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err == nil {
		created = true
	} else if errors.Is(err, os.ErrExist) {
		if info, lErr := os.Lstat(cleaned); lErr == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return nil, fmt.Errorf("refusing to open symlinked refresh lock %s", cleaned)
			}
			if !info.Mode().IsRegular() {
				return nil, fmt.Errorf("refresh lock %s is not a regular file", cleaned)
			}
		} else if errors.Is(lErr, os.ErrNotExist) {
			created = true
		} else {
			return nil, fmt.Errorf("stat refresh lock %s: %w", cleaned, lErr)
		}
		f, err = openRefreshLockFileNoFollow(cleaned)
		if err != nil {
			return nil, fmt.Errorf("open refresh lock file %s: %w", cleaned, err)
		}
	} else {
		return nil, fmt.Errorf("open refresh lock file %s: %w", cleaned, err)
	}
	if created {
		if aclErr := lockWindowsFileOwnerACL(cleaned); aclErr != nil {
			_ = f.Close()
			return nil, fmt.Errorf("lock refresh lock ACL %s: %w", cleaned, aclErr)
		}
	}

	for {
		locked, lockErr := tryAcquireOSFileLock(f)
		if lockErr != nil {
			_ = f.Close()
			return nil, fmt.Errorf("acquire OS lock on %s: %w", cleaned, lockErr)
		}
		if locked {
			var released bool
			return func() {
				if released {
					return
				}
				released = true
				_ = releaseOSFileLock(f)
				_ = f.Close()
			}, nil
		}

		select {
		case <-ctx.Done():
			_ = f.Close()
			return nil, fmt.Errorf("timed out waiting for refresh lock %s: %w", cleaned, ctx.Err())
		case <-time.After(refreshLockRetryInterval):
		}
	}
}

var errLockBusy = errors.New("lock held by another process")
