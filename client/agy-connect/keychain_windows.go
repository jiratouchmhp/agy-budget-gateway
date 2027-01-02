//go:build windows

package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	windowsACLTimeout       = 15 * time.Second
	winCryptProtectUIForbid = 0x01
)

var (
	winCrypt32             = syscall.NewLazyDLL("crypt32.dll")
	procCryptProtectData   = winCrypt32.NewProc("CryptProtectData")
	procCryptUnprotectData = winCrypt32.NewProc("CryptUnprotectData")
)

type winDataBlob struct {
	cbData uint32
	pbData *byte
}

func zeroBytes(b []byte) {
	for i := range b {
		b[i] = 0
	}
}

func dpapiProtectCurrentUser(plain []byte) ([]byte, error) {
	if len(plain) == 0 {
		return nil, errors.New("Windows DPAPI protect called with empty plaintext")
	}
	inBlob := winDataBlob{
		cbData: uint32(len(plain)),
		pbData: &plain[0],
	}
	var outBlob winDataBlob
	r1, _, e1 := procCryptProtectData.Call(
		uintptr(unsafe.Pointer(&inBlob)),
		0,
		0,
		0,
		0,
		uintptr(winCryptProtectUIForbid),
		uintptr(unsafe.Pointer(&outBlob)),
	)
	runtime.KeepAlive(plain)
	if r1 == 0 {
		return nil, fmt.Errorf("CryptProtectData failed: %w", e1)
	}
	if outBlob.pbData == nil || outBlob.cbData == 0 {
		return nil, errors.New("CryptProtectData returned empty blob")
	}
	defer func() {
		raw := unsafe.Slice(outBlob.pbData, outBlob.cbData)
		zeroBytes(raw)
		_, _ = syscall.LocalFree(syscall.Handle(uintptr(unsafe.Pointer(outBlob.pbData))))
	}()
	out := make([]byte, outBlob.cbData)
	copy(out, unsafe.Slice(outBlob.pbData, outBlob.cbData))
	return out, nil
}

func dpapiUnprotectCurrentUser(protected []byte) ([]byte, error) {
	if len(protected) == 0 {
		return nil, errors.New("Windows DPAPI unprotect called with empty ciphertext")
	}
	inBlob := winDataBlob{
		cbData: uint32(len(protected)),
		pbData: &protected[0],
	}
	var outBlob winDataBlob
	r1, _, e1 := procCryptUnprotectData.Call(
		uintptr(unsafe.Pointer(&inBlob)),
		0,
		0,
		0,
		0,
		uintptr(winCryptProtectUIForbid),
		uintptr(unsafe.Pointer(&outBlob)),
	)
	runtime.KeepAlive(protected)
	if r1 == 0 {
		return nil, fmt.Errorf("CryptUnprotectData failed: %w", e1)
	}
	if outBlob.pbData == nil || outBlob.cbData == 0 {
		return nil, errors.New("CryptUnprotectData returned empty plaintext")
	}
	defer func() {
		raw := unsafe.Slice(outBlob.pbData, outBlob.cbData)
		zeroBytes(raw)
		_, _ = syscall.LocalFree(syscall.Handle(uintptr(unsafe.Pointer(outBlob.pbData))))
	}()
	out := make([]byte, outBlob.cbData)
	copy(out, unsafe.Slice(outBlob.pbData, outBlob.cbData))
	return out, nil
}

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
	return "windows-dpapi (CurrentUser, OS-encrypted)"
}

func (s *windowsDPAPIStore) Save(creds *StoredCredentials) error {
	raw, err := marshalCredentials(creds)
	if err != nil {
		return err
	}
	defer zeroBytes(raw)

	protected, err := dpapiProtectCurrentUser(raw)
	if err != nil {
		return fmt.Errorf("Windows DPAPI protect failed: %w", err)
	}
	protectedB64 := base64.StdEncoding.EncodeToString(protected)
	if err := writeFileAtomic(s.filePath, []byte(protectedB64+"\n"), 0o600, 0o700); err != nil {
		return err
	}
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
	protected, err := base64.StdEncoding.DecodeString(protectedB64)
	if err != nil {
		return nil, fmt.Errorf("decode DPAPI ciphertext: %w", err)
	}
	plain, err := dpapiUnprotectCurrentUser(protected)
	if err != nil {
		return nil, fmt.Errorf("Windows DPAPI unprotect failed: %w", err)
	}
	defer zeroBytes(plain)
	return unmarshalCredentials(plain)
}

func (s *windowsDPAPIStore) Delete() error {
	err := os.Remove(s.filePath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// lockWindowsFileOwnerACL restricts path using language-neutral SIDs (SYSTEM, Administrators,
// and the current user SID) via %SystemRoot%\System32\icacls.exe and returns any failure.
func lockWindowsFileOwnerACL(path string) error {
	if strings.TrimSpace(path) == "" {
		return errors.New("ACL target path is empty")
	}
	userSID := currentWindowsUserSID()
	if userSID == "" {
		return errors.New("could not resolve current Windows user SID for ACL restriction")
	}
	args, err := buildWindowsOwnerACLArgs(path, userSID)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), windowsACLTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, windowsSystem32Exe("icacls.exe"), args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("icacls failed for %s: %w (%s)", path, err, strings.TrimSpace(string(out)))
	}
	return nil
}
