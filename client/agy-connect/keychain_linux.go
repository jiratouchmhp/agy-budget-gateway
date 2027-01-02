//go:build linux

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
)

type linuxSecretStore struct {
	homeDir            string
	fallback           *EncryptedFileStore
	mu                 sync.Mutex
	loadedFromKeychain bool
}

func newPlatformSecretStore(homeDir string) SecretStore {
	return &linuxSecretStore{
		homeDir:  homeDir,
		fallback: NewEncryptedFileStore(homeDir),
	}
}

func (s *linuxSecretStore) refreshLockPath() string {
	return DefaultRefreshLockPath(s.homeDir)
}

func hasSecretTool() bool {
	if os.Getenv("DBUS_SESSION_BUS_ADDRESS") == "" {
		return false
	}
	_, err := exec.LookPath("secret-tool")
	return err == nil
}

func (s *linuxSecretStore) BackendName() string {
	if hasSecretTool() {
		return "linux-libsecret (secret-tool)"
	}
	return s.fallback.BackendName()
}

func (s *linuxSecretStore) Save(creds *StoredCredentials) error {
	raw, err := marshalCredentials(creds)
	if err != nil {
		return err
	}
	s.mu.Lock()
	fromKeychain := s.loadedFromKeychain
	s.mu.Unlock()

	if hasSecretTool() {
		encoded := base64.StdEncoding.EncodeToString(raw)
		ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, "secret-tool", "store",
			"--label=AI Enterprise Gateway Credentials",
			"application", keychainServiceName,
			"account", keychainAccountName,
		)
		cmd.Stdin = strings.NewReader(encoded)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Run(); err == nil {
			s.mu.Lock()
			s.loadedFromKeychain = true
			s.mu.Unlock()
			// Remove any stale fallback file so there is a single source of truth.
			_ = s.fallback.Delete()
			return nil
		} else if fromKeychain {
			// Never silently downgrade credentials loaded from libsecret during refresh.
			return fmt.Errorf("linux-libsecret save failed (refusing silent downgrade): %w (%s)", err, strings.TrimSpace(stderr.String()))
		} else if !isEncryptedFileStoreAllowed() {
			return fmt.Errorf("linux-libsecret unavailable (%v: %s); %w", err, strings.TrimSpace(stderr.String()), ErrFileStoreDisabled)
		}
	} else {
		if fromKeychain {
			return errors.New("linux-libsecret unavailable (refusing silent downgrade)")
		}
		if !isEncryptedFileStoreAllowed() {
			return ErrFileStoreDisabled
		}
	}
	warnEncryptedFileStoreFallbackOnce("linux-libsecret unavailable")
	return s.fallback.Save(creds)
}

func (s *linuxSecretStore) Load() (*StoredCredentials, error) {
	if hasSecretTool() {
		ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, "secret-tool", "lookup",
			"application", keychainServiceName,
			"account", keychainAccountName,
		)
		var stdout bytes.Buffer
		cmd.Stdout = &stdout
		if err := cmd.Run(); err == nil {
			payload := strings.TrimSpace(stdout.String())
			if payload != "" {
				var creds *StoredCredentials
				if strings.HasPrefix(payload, "{") {
					creds, err = unmarshalCredentials([]byte(payload))
				} else {
					decoded, decErr := base64.StdEncoding.DecodeString(payload)
					if decErr != nil {
						return nil, fmt.Errorf("decode secret-tool payload: %w", decErr)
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

func (s *linuxSecretStore) Delete() error {
	if hasSecretTool() {
		ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
		defer cancel()
		_ = exec.CommandContext(ctx, "secret-tool", "clear",
			"application", keychainServiceName,
			"account", keychainAccountName,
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
