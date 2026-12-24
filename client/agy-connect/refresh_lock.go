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
// lock path when homeDir is provided).
func DefaultRefreshLockPath(homeDir string) string {
	dir := strings.TrimSpace(homeDir)
	if dir == "" {
		if h, err := os.UserHomeDir(); err == nil && strings.TrimSpace(h) != "" {
			dir = h
		} else {
			dir = os.TempDir()
		}
	}
	return filepath.Join(dir, ".config", "antigravity", "refresh.lock")
}

// AcquireRefreshFileLock acquires an exclusive cross-process OS file lock on lockPath
// (Unix flock / Windows LockFileEx), polling until acquired or ctx is canceled/expired.
// Callers MUST invoke the returned unlock function when finished.
func AcquireRefreshFileLock(ctx context.Context, lockPath string) (func(), error) {
	cleaned := strings.TrimSpace(lockPath)
	if cleaned == "" {
		return func() {}, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}

	dir := filepath.Dir(cleaned)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, fmt.Errorf("create refresh lock directory %s: %w", dir, err)
		}
	}

	f, err := os.OpenFile(cleaned, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open refresh lock file %s: %w", cleaned, err)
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
