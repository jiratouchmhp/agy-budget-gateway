//go:build darwin

package main

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"os/exec"
	"strings"
)

type darwinKeychainStore struct{}

func newPlatformSecretStore(_ string) SecretStore {
	return &darwinKeychainStore{}
}

func (s *darwinKeychainStore) BackendName() string {
	return "macos-keychain"
}

func (s *darwinKeychainStore) Save(creds *StoredCredentials) error {
	raw, err := marshalCredentials(creds)
	if err != nil {
		return err
	}
	// Base64-encode JSON to pure ASCII [A-Za-z0-9+/=] and pass via `security -i` stdin
	// so secret material never appears in OS process arguments (`ps`).
	encoded := base64.StdEncoding.EncodeToString(raw)
	stdinCmd := fmt.Sprintf("add-generic-password -U -s %s -a %s -w %s\n",
		keychainServiceName, keychainAccountName, encoded)

	cmd := exec.Command("/usr/bin/security", "-i")
	cmd.Stdin = strings.NewReader(stdinCmd)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("macOS Keychain save failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func (s *darwinKeychainStore) Load() (*StoredCredentials, error) {
	cmd := exec.Command("/usr/bin/security", "find-generic-password",
		"-s", keychainServiceName,
		"-a", keychainAccountName,
		"-w",
	)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 44 {
			return nil, ErrCredentialsNotFound
		}
		if strings.Contains(stderr.String(), "could not be found") {
			return nil, ErrCredentialsNotFound
		}
		return nil, fmt.Errorf("macOS Keychain load failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}

	payload := strings.TrimSpace(stdout.String())
	if payload == "" {
		return nil, ErrCredentialsNotFound
	}
	if strings.HasPrefix(payload, "{") {
		return unmarshalCredentials([]byte(payload))
	}
	decoded, err := base64.StdEncoding.DecodeString(payload)
	if err != nil {
		return nil, fmt.Errorf("decode macOS Keychain payload: %w", err)
	}
	return unmarshalCredentials(decoded)
}

func (s *darwinKeychainStore) Delete() error {
	cmd := exec.Command("/usr/bin/security", "delete-generic-password",
		"-s", keychainServiceName,
		"-a", keychainAccountName,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 44 {
			return nil
		}
		if strings.Contains(stderr.String(), "could not be found") {
			return nil
		}
		return fmt.Errorf("macOS Keychain delete failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}
