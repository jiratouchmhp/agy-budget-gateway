//go:build windows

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
	"time"
)

// Cold PowerShell + CLR + System.Security startup on Windows laptops with
// endpoint AV or freshly booted CI runners can exceed the 5s POSIX keychain timeout.
const windowsDPAPICmdTimeout = 20 * time.Second

type windowsDPAPIStore struct {
	homeDir  string
	filePath string
}

func newPlatformSecretStore(homeDir string) SecretStore {
	dpapiPath, err := ProfileDPAPIFilePath(homeDir, DefaultProfileName)
	if err != nil {
		baseDir := os.Getenv("LOCALAPPDATA")
		if strings.TrimSpace(baseDir) == "" {
			baseDir = filepath.Join(homeDir, ".config")
		}
		dpapiPath = filepath.Join(baseDir, "Antigravity", "agy-connect", "credentials.dpapi")
	}
	return &windowsDPAPIStore{
		homeDir:  homeDir,
		filePath: dpapiPath,
	}
}

func newWindowsNamedProfileStore(homeDir, profile string) SecretStore {
	dpapiPath, err := ProfileDPAPIFilePath(homeDir, profile)
	if err != nil {
		return nil
	}
	return &windowsDPAPIStore{
		homeDir:  homeDir,
		filePath: dpapiPath,
	}
}

func (s *windowsDPAPIStore) refreshLockPath() string {
	return DefaultRefreshLockPath(s.homeDir)
}

func (s *windowsDPAPIStore) BackendName() string {
	return "windows-dpapi (CurrentUser)"
}

func findPowerShell() string {
	if p, err := exec.LookPath("powershell.exe"); err == nil {
		return p
	}
	if p, err := exec.LookPath("pwsh.exe"); err == nil {
		return p
	}
	return "powershell.exe"
}

func (s *windowsDPAPIStore) Save(creds *StoredCredentials) error {
	raw, err := marshalCredentials(creds)
	if err != nil {
		return err
	}
	plainB64 := base64.StdEncoding.EncodeToString(raw)

	// Pass plaintext via stdin (never CLI args) and encrypt with CurrentUser DPAPI scope.
	psScript := strings.Join([]string{
		"$ErrorActionPreference = 'Stop'",
		"Add-Type -AssemblyName System.Security",
		"$inB64 = [Console]::In.ReadToEnd().Trim()",
		"$plain = [Convert]::FromBase64String($inB64)",
		"$protected = [System.Security.Cryptography.ProtectedData]::Protect($plain, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
		"[Console]::Out.Write([Convert]::ToBase64String($protected))",
	}, "; ")

	ctx, cancel := context.WithTimeout(context.Background(), windowsDPAPICmdTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, findPowerShell(), "-NoProfile", "-NonInteractive", "-Command", psScript)
	cmd.Stdin = strings.NewReader(plainB64)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("Windows DPAPI protect failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}

	protectedB64 := strings.TrimSpace(stdout.String())
	if protectedB64 == "" {
		return errors.New("Windows DPAPI protect returned empty output")
	}
	if err := writeFileAtomic(s.filePath, []byte(protectedB64+"\n"), 0o600, 0o700); err != nil {
		return err
	}
	lockWindowsFileOwnerACL(s.filePath)
	return nil
}

func (s *windowsDPAPIStore) Load() (*StoredCredentials, error) {
	raw, err := os.ReadFile(s.filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrCredentialsNotFound
		}
		return nil, fmt.Errorf("read DPAPI credentials file: %w", err)
	}
	protectedB64 := strings.TrimSpace(string(raw))
	if protectedB64 == "" {
		return nil, ErrCredentialsNotFound
	}

	psScript := strings.Join([]string{
		"$ErrorActionPreference = 'Stop'",
		"Add-Type -AssemblyName System.Security",
		"$inB64 = [Console]::In.ReadToEnd().Trim()",
		"$protected = [Convert]::FromBase64String($inB64)",
		"$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
		"[Console]::Out.Write([Convert]::ToBase64String($plain))",
	}, "; ")

	ctx, cancel := context.WithTimeout(context.Background(), windowsDPAPICmdTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, findPowerShell(), "-NoProfile", "-NonInteractive", "-Command", psScript)
	cmd.Stdin = strings.NewReader(protectedB64)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("Windows DPAPI unprotect failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}

	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(stdout.String()))
	if err != nil {
		return nil, fmt.Errorf("decode DPAPI plaintext: %w", err)
	}
	return unmarshalCredentials(decoded)
}

func (s *windowsDPAPIStore) Delete() error {
	err := os.Remove(s.filePath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func lockWindowsFileOwnerACL(path string) {
	user := os.Getenv("USERNAME")
	domain := os.Getenv("USERDOMAIN")
	if strings.TrimSpace(user) == "" {
		return
	}
	principal := user
	if strings.TrimSpace(domain) != "" {
		principal = domain + `\` + user
	}
	ctx, cancel := context.WithTimeout(context.Background(), windowsDPAPICmdTimeout)
	defer cancel()
	_ = exec.CommandContext(ctx, "icacls", path, "/inheritance:r", "/grant:r", "SYSTEM:(F)", principal+":(F)").Run()
}
