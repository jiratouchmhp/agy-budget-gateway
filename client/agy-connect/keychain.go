package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	keychainServiceName = "com.antigravity.connect"
	keychainAccountName = "credentials"
	encFileAAD          = "com.antigravity.connect:credentials:v1"
	encFilePBKDF2Iter   = 100000
)

// ErrCredentialsNotFound is returned when no agy-connect credentials are stored in the OS keychain.
var ErrCredentialsNotFound = errors.New("agy-connect credentials not found")

// StoredCredentials holds non-ephemeral device enrollment state saved in OS secure storage.
// Short-lived `agy_bt_` access tokens are NEVER persisted here (they live strictly in RAM).
type StoredCredentials struct {
	DevicePrivateKeyPKCS8 string `json:"devicePrivateKeyPkcs8"`
	DeviceID              string `json:"deviceId"`
	RefreshToken          string `json:"refreshToken"`
	ControlPlaneURL       string `json:"controlPlaneUrl,omitempty"`
	BrokerURL             string `json:"brokerUrl"`
	GatewayURL            string `json:"gatewayUrl"`
	OTLPEndpoint          string `json:"otlpEndpoint,omitempty"`
	UserEmail             string `json:"userEmail"`
	DisplayName           string `json:"displayName,omitempty"`
	TeamName              string `json:"teamName,omitempty"`
	CohortExpiresAt       string `json:"cohortExpiresAt,omitempty"`
	LocalSecret           string `json:"localSecret"`
	Port                  int    `json:"port,omitempty"`
	UpdatedAt             string `json:"updatedAt,omitempty"`
}

// PrivateKey parses the stored P-256 device private key.
func (c *StoredCredentials) PrivateKey() (*ecdsa.PrivateKey, error) {
	if c == nil {
		return nil, errors.New("nil credentials")
	}
	return ParsePrivateKeyPKCS8(c.DevicePrivateKeyPKCS8)
}

// Clone returns a deep copy of StoredCredentials.
func (c *StoredCredentials) Clone() *StoredCredentials {
	if c == nil {
		return nil
	}
	cp := *c
	return &cp
}

// SecretStore abstracts OS-native credential storage (Keychain / DPAPI / libsecret + encrypted fallback).
type SecretStore interface {
	Save(creds *StoredCredentials) error
	Load() (*StoredCredentials, error)
	Delete() error
	BackendName() string
}

// DefaultSecretStore returns the native OS SecretStore for the current platform.
func DefaultSecretStore() (SecretStore, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, fmt.Errorf("resolve user home directory: %w", err)
	}
	return newPlatformSecretStore(home), nil
}

func marshalCredentials(creds *StoredCredentials) ([]byte, error) {
	if creds == nil {
		return nil, errors.New("cannot save nil credentials")
	}
	cp := creds.Clone()
	if cp.UpdatedAt == "" {
		cp.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	return json.Marshal(cp)
}

func unmarshalCredentials(data []byte) (*StoredCredentials, error) {
	var creds StoredCredentials
	if err := json.Unmarshal(data, &creds); err != nil {
		return nil, fmt.Errorf("unmarshal stored credentials: %w", err)
	}
	return &creds, nil
}

// MemorySecretStore is an in-memory SecretStore implementation for unit tests.
type MemorySecretStore struct {
	mu    sync.Mutex
	creds *StoredCredentials
}

func NewMemorySecretStore(initial *StoredCredentials) *MemorySecretStore {
	var cp *StoredCredentials
	if initial != nil {
		cp = initial.Clone()
	}
	return &MemorySecretStore{creds: cp}
}

func (m *MemorySecretStore) Save(creds *StoredCredentials) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := creds.Clone()
	if cp.UpdatedAt == "" {
		cp.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	m.creds = cp
	return nil
}

func (m *MemorySecretStore) Load() (*StoredCredentials, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.creds == nil {
		return nil, ErrCredentialsNotFound
	}
	return m.creds.Clone(), nil
}

func (m *MemorySecretStore) Delete() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.creds = nil
	return nil
}

func (m *MemorySecretStore) BackendName() string {
	return "memory"
}

// EncryptedFileStore encrypts StoredCredentials with AES-256-GCM using a key derived from
// machine-id + user identity via PBKDF2-HMAC-SHA256, stored with owner-only 0600 permissions.
type EncryptedFileStore struct {
	FilePath  string
	MachineID string // optional override for deterministic unit testing
}

type encryptedEnvelope struct {
	Version    int    `json:"version"`
	KDF        string `json:"kdf"`
	Iterations int    `json:"iterations"`
	Salt       string `json:"salt"`
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
}

func NewEncryptedFileStore(homeDir string) *EncryptedFileStore {
	return &EncryptedFileStore{
		FilePath: filepath.Join(homeDir, ".config", "antigravity", "credentials.enc"),
	}
}

func (s *EncryptedFileStore) BackendName() string {
	return "encrypted-file (AES-256-GCM)"
}

func (s *EncryptedFileStore) deriveKey(salt []byte, iterations int) []byte {
	mid := strings.TrimSpace(s.MachineID)
	if mid == "" {
		mid = readMachineIdentity()
	}
	secret := fmt.Sprintf("agy-connect:v1:%s:uid=%d", mid, os.Getuid())
	return pbkdf2HMACSHA256([]byte(secret), salt, iterations, 32)
}

func (s *EncryptedFileStore) Save(creds *StoredCredentials) error {
	plaintext, err := marshalCredentials(creds)
	if err != nil {
		return err
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return fmt.Errorf("generate encryption salt: %w", err)
	}
	key := s.deriveKey(salt, encFilePBKDF2Iter)
	block, err := aes.NewCipher(key)
	if err != nil {
		return fmt.Errorf("init AES cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return fmt.Errorf("init AES-GCM: %w", err)
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return fmt.Errorf("generate AES-GCM nonce: %w", err)
	}
	ciphertext := gcm.Seal(nil, nonce, plaintext, []byte(encFileAAD))

	env := encryptedEnvelope{
		Version:    1,
		KDF:        "pbkdf2-hmac-sha256",
		Iterations: encFilePBKDF2Iter,
		Salt:       base64.StdEncoding.EncodeToString(salt),
		Nonce:      base64.StdEncoding.EncodeToString(nonce),
		Ciphertext: base64.StdEncoding.EncodeToString(ciphertext),
	}
	encoded, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal encrypted envelope: %w", err)
	}
	encoded = append(encoded, '\n')
	return writeFileAtomic(s.FilePath, encoded, 0o600, 0o700)
}

func (s *EncryptedFileStore) Load() (*StoredCredentials, error) {
	raw, err := os.ReadFile(s.FilePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrCredentialsNotFound
		}
		return nil, fmt.Errorf("read encrypted credentials file: %w", err)
	}
	var env encryptedEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, fmt.Errorf("parse encrypted credentials envelope: %w", err)
	}
	if env.Version != 1 || env.KDF != "pbkdf2-hmac-sha256" || env.Iterations < 10000 {
		return nil, errors.New("unsupported encrypted credentials envelope format")
	}
	salt, err := base64.StdEncoding.DecodeString(env.Salt)
	if err != nil || len(salt) < 16 {
		return nil, errors.New("invalid encrypted credentials salt")
	}
	nonce, err := base64.StdEncoding.DecodeString(env.Nonce)
	if err != nil {
		return nil, errors.New("invalid encrypted credentials nonce")
	}
	ciphertext, err := base64.StdEncoding.DecodeString(env.Ciphertext)
	if err != nil {
		return nil, errors.New("invalid encrypted credentials ciphertext")
	}

	key := s.deriveKey(salt, env.Iterations)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("init AES cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("init AES-GCM: %w", err)
	}
	if len(nonce) != gcm.NonceSize() {
		return nil, errors.New("unexpected AES-GCM nonce size")
	}
	plaintext, err := gcm.Open(nil, nonce, ciphertext, []byte(encFileAAD))
	if err != nil {
		return nil, fmt.Errorf("decrypt credentials file (wrong host/user or tampered): %w", err)
	}
	return unmarshalCredentials(plaintext)
}

func (s *EncryptedFileStore) Delete() error {
	err := os.Remove(s.FilePath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// readMachineIdentity reads stable local machine identifiers without external dependencies.
func readMachineIdentity() string {
	for _, candidate := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
		if data, err := os.ReadFile(candidate); err == nil {
			if trimmed := strings.TrimSpace(string(data)); trimmed != "" {
				return trimmed
			}
		}
	}
	host, _ := os.Hostname()
	home, _ := os.UserHomeDir()
	return fmt.Sprintf("host=%s;home=%s", host, home)
}

// pbkdf2HMACSHA256 implements RFC 2898 PBKDF2 with HMAC-SHA256 using only Go stdlib.
func pbkdf2HMACSHA256(password, salt []byte, iter, keyLen int) []byte {
	hashLen := sha256.Size
	numBlocks := (keyLen + hashLen - 1) / hashLen
	dk := make([]byte, 0, numBlocks*hashLen)
	var blockIndex [4]byte

	for block := 1; block <= numBlocks; block++ {
		binary.BigEndian.PutUint32(blockIndex[:], uint32(block))
		mac := hmac.New(sha256.New, password)
		mac.Write(salt)
		mac.Write(blockIndex[:])
		u := mac.Sum(nil)
		t := make([]byte, len(u))
		copy(t, u)

		for i := 1; i < iter; i++ {
			mac.Reset()
			mac.Write(u)
			u = mac.Sum(u[:0])
			for j := range t {
				t[j] ^= u[j]
			}
		}
		dk = append(dk, t...)
	}
	return dk[:keyLen]
}

// writeFileAtomic writes content to a sibling temp file with strict permissions before renaming.
func writeFileAtomic(targetPath string, content []byte, fileMode, dirMode os.FileMode) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, dirMode); err != nil {
		return fmt.Errorf("create directory %s: %w", dir, err)
	}
	_ = os.Chmod(dir, dirMode)

	tmpFile, err := os.CreateTemp(dir, ".agy-tmp-*")
	if err != nil {
		return fmt.Errorf("create temp file in %s: %w", dir, err)
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmpFile.Chmod(fileMode); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if _, err := tmpFile.Write(content); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return fmt.Errorf("rename temp file to %s: %w", targetPath, err)
	}
	cleanup = false
	_ = os.Chmod(targetPath, fileMode)
	return nil
}
