//go:build darwin

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

type darwinKeychainStore struct {
	homeDir            string
	fallback           *EncryptedFileStore
	mu                 sync.Mutex
	loadedFromKeychain bool
}

func newPlatformSecretStore(homeDir string) SecretStore {
	return &darwinKeychainStore{
		homeDir:  homeDir,
		fallback: NewEncryptedFileStore(homeDir),
	}
}

func (s *darwinKeychainStore) hasKeychainDir() bool {
	if strings.TrimSpace(s.homeDir) == "" {
		return true
	}
	info, err := os.Stat(filepath.Join(s.homeDir, "Library", "Keychains"))
	return err == nil && info.IsDir()
}

func (s *darwinKeychainStore) refreshLockPath() string {
	return DefaultRefreshLockPath(s.homeDir)
}

func (s *darwinKeychainStore) BackendName() string {
	if s.hasKeychainDir() {
		return "macos-keychain"
	}
	return s.fallback.BackendName()
}

func (s *darwinKeychainStore) Save(creds *StoredCredentials) error {
	raw, err := marshalCredentials(creds)
	if err != nil {
		return err
	}
	s.mu.Lock()
	fromKeychain := s.loadedFromKeychain
	s.mu.Unlock()

	if s.hasKeychainDir() {
		// Base64-encode JSON to pure ASCII [A-Za-z0-9+/=] and pass via `security -i` stdin
		// so secret material never appears in OS process arguments (`ps`).
		encoded := base64.StdEncoding.EncodeToString(raw)
		stdinCmd := fmt.Sprintf("add-generic-password -U -s %s -a %s -w %s\n",
			keychainServiceName, keychainAccountName, encoded)

		ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, "/usr/bin/security", "-i")
		cmd.Stdin = strings.NewReader(stdinCmd)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Run(); err == nil {
			s.mu.Lock()
			s.loadedFromKeychain = true
			s.mu.Unlock()
			_ = s.fallback.Delete()
			return nil
		} else if fromKeychain {
			// Never silently downgrade credentials loaded from macOS Keychain during refresh;
			// splitting rotated refresh tokens across stores causes TOKEN_REUSE_DETECTED.
			return fmt.Errorf("macOS Keychain save failed (refusing silent downgrade): %w (%s)", err, strings.TrimSpace(stderr.String()))
		} else if !isEncryptedFileStoreAllowed() {
			return fmt.Errorf("macOS Keychain unavailable (%v: %s); %w", err, strings.TrimSpace(stderr.String()), ErrFileStoreDisabled)
		}
	} else {
		if fromKeychain {
			return errors.New("macOS Keychain directory unavailable (refusing silent downgrade)")
		}
		if !isEncryptedFileStoreAllowed() {
			return ErrFileStoreDisabled
		}
	}
	warnEncryptedFileStoreFallbackOnce("macOS Keychain unavailable")
	return s.fallback.Save(creds)
}

func (s *darwinKeychainStore) Load() (*StoredCredentials, error) {
	if s.hasKeychainDir() {
		ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, "/usr/bin/security", "find-generic-password",
			"-s", keychainServiceName,
			"-a", keychainAccountName,
			"-w",
		)
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		if err := cmd.Run(); err == nil {
			payload := strings.TrimSpace(stdout.String())
			if payload != "" {
				var creds *StoredCredentials
				if strings.HasPrefix(payload, "{") {
					creds, err = unmarshalCredentials([]byte(payload))
				} else {
					decoded, decErr := base64.StdEncoding.DecodeString(payload)
					if decErr != nil {
						return nil, fmt.Errorf("decode macOS Keychain payload: %w", decErr)
					}
					creds, err = unmarshalCredentials(decoded)
				}
				if err == nil {
					s.mu.Lock()
					s.loadedFromKeychain = true
					s.mu.Unlock()
				}
				return creds, err
			}
		}
	}
	return loadFallbackIfAllowed(s.fallback)
}

func (s *darwinKeychainStore) Delete() error {
	if s.hasKeychainDir() {
		ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
		defer cancel()
		_ = exec.CommandContext(ctx, "/usr/bin/security", "delete-generic-password",
			"-s", keychainServiceName,
			"-a", keychainAccountName,
		).Run()
	}
	s.mu.Lock()
	s.loadedFromKeychain = false
	s.mu.Unlock()
	err := s.fallback.Delete()
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
