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
)

type linuxSecretStore struct {
	homeDir  string
	fallback *EncryptedFileStore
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
		return "linux-libsecret (secret-tool, encrypted-file fallback)"
	}
	return s.fallback.BackendName()
}

func (s *linuxSecretStore) Save(creds *StoredCredentials) error {
	raw, err := marshalCredentials(creds)
	if err != nil {
		return err
	}
	if hasSecretTool() {
		encoded := base64.StdEncoding.EncodeToString(raw)
		ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, "secret-tool", "store",
			"--label=Antigravity Connect Credentials",
			"application", keychainServiceName,
			"account", keychainAccountName,
		)
		cmd.Stdin = strings.NewReader(encoded)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Run(); err == nil {
			// Remove any stale fallback file so there is a single source of truth.
			_ = s.fallback.Delete()
			return nil
		}
	}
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
				if strings.HasPrefix(payload, "{") {
					return unmarshalCredentials([]byte(payload))
				}
				decoded, decErr := base64.StdEncoding.DecodeString(payload)
				if decErr != nil {
					return nil, fmt.Errorf("decode secret-tool payload: %w", decErr)
				}
				return unmarshalCredentials(decoded)
			}
		}
	}
	return s.fallback.Load()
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
	err := s.fallback.Delete()
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
