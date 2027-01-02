package main

import (
	"bytes"
	"context"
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
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	keychainServiceName  = "com.antigravity.connect"
	keychainAccountName  = "credentials"
	encFileAAD           = "com.antigravity.connect:credentials:v1"
	encFilePBKDF2Iter    = 100000
	minEncFilePBKDF2Iter = 10000
	maxEncFilePBKDF2Iter = 1_000_000

	DefaultProfileName   = "default"
	ProfileEnvVar        = "AGY_CONNECT_PROFILE"
	AllowFileStoreEnvVar = "AGY_ALLOW_FILE_STORE"

	// Bound OS keychain CLI calls so headless SSH / locked keychain environments
	// never hang indefinitely waiting on an interactive GUI unlock dialog.
	keychainCmdTimeout = 5 * time.Second
)

var (
	profileNameRE = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)
	windowsSIDRE  = regexp.MustCompile(`^S-1-\d+(?:-\d+)+$`)
)

var (
	activeProfileOverrideMu  sync.RWMutex
	activeProfileOverride    string
	allowFileStoreOverrideMu sync.RWMutex
	allowFileStoreOverride   bool
	fileStoreWarnOnce        sync.Once
)

// ErrFileStoreDisabled is returned when the OS keychain is unavailable and the user has not
// explicitly opted into the obfuscation-only EncryptedFileStore fallback.
var ErrFileStoreDisabled = errors.New("refusing to use obfuscation-only EncryptedFileStore without explicit opt-in (pass --allow-file-store or set AGY_ALLOW_FILE_STORE=1 on headless systems)")

// SetAllowFileStoreOverride enables or disables the process-wide --allow-file-store flag override.
func SetAllowFileStoreOverride(allow bool) {
	allowFileStoreOverrideMu.Lock()
	allowFileStoreOverride = allow
	allowFileStoreOverrideMu.Unlock()
}

func isEncryptedFileStoreAllowed() bool {
	allowFileStoreOverrideMu.RLock()
	override := allowFileStoreOverride
	allowFileStoreOverrideMu.RUnlock()
	if override {
		return true
	}
	v := strings.ToLower(strings.TrimSpace(os.Getenv(AllowFileStoreEnvVar)))
	return v == "1" || v == "true" || v == "yes"
}

func warnEncryptedFileStoreFallbackOnce(reason string) {
	fileStoreWarnOnce.Do(func() {
		fmt.Fprintf(os.Stderr, "[WARN] Using obfuscation-only EncryptedFileStore (%s; --allow-file-store / %s=1). Credentials rely on OS 0600 file permissions and are not protected by a hardware/OS keychain.\n", reason, AllowFileStoreEnvVar)
	})
}

func loadFallbackIfAllowed(fb *EncryptedFileStore) (*StoredCredentials, error) {
	if fb == nil {
		return nil, ErrCredentialsNotFound
	}
	if _, err := os.Stat(fb.FilePath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrCredentialsNotFound
		}
		return nil, err
	}
	if !isEncryptedFileStoreAllowed() {
		return nil, ErrFileStoreDisabled
	}
	warnEncryptedFileStoreFallbackOnce("loading fallback credentials file")
	return fb.Load()
}

// buildWindowsOwnerACLArgs constructs language-neutral icacls.exe arguments using well-known
// SIDs (*S-1-5-18 SYSTEM, *S-1-5-32-544 Administrators) plus the current user SID.
func buildWindowsOwnerACLArgs(path, userSID string) ([]string, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("ACL target path is empty")
	}
	sid := strings.TrimSpace(userSID)
	if !windowsSIDRE.MatchString(sid) {
		return nil, fmt.Errorf("invalid Windows SID %q", userSID)
	}
	args := []string{path, "/inheritance:r", "/grant:r", "*S-1-5-18:(F)", "*S-1-5-32-544:(F)"}
	if !strings.EqualFold(sid, "S-1-5-18") && !strings.EqualFold(sid, "S-1-5-32-544") {
		args = append(args, "*"+sid+":(F)")
	}
	return args, nil
}

// ErrInvalidProfileName is returned when a profile name does not match [a-z0-9_-]{1,32}.
var ErrInvalidProfileName = errors.New("invalid profile name")

// ProfileMetadata stores non-secret summary info for a named profile in profiles.json.
type ProfileMetadata struct {
	Name               string              `json:"name"`
	GatewayURL         string              `json:"gatewayUrl,omitempty"`
	BrokerURL          string              `json:"brokerUrl,omitempty"`
	UserEmail          string              `json:"userEmail,omitempty"`
	TeamName           string              `json:"teamName,omitempty"`
	DeviceID           string              `json:"deviceId,omitempty"`
	NoOtel             bool                `json:"noOtel,omitempty"`
	ExportStandardOtel bool                `json:"exportStandardOtel,omitempty"`
	NoAttribution      bool                `json:"noAttribution,omitempty"`
	AllowedModels      []AllowedModelEntry `json:"allowedModels,omitempty"`
	UpdatedAt          string              `json:"updatedAt,omitempty"`
}

// ProfileInfo describes a known profile for `agy-connect profile list`.
type ProfileInfo struct {
	Name       string `json:"name"`
	Active     bool   `json:"active"`
	Enrolled   bool   `json:"enrolled"`
	GatewayURL string `json:"gatewayUrl,omitempty"`
	UserEmail  string `json:"userEmail,omitempty"`
	TeamName   string `json:"teamName,omitempty"`
	DeviceID   string `json:"deviceId,omitempty"`
	Service    string `json:"service"`
	FilePath   string `json:"filePath"`
}

type profileRegistryFile struct {
	Version  int                        `json:"version"`
	Profiles map[string]ProfileMetadata `json:"profiles"`
}

// ValidateProfileName validates that name matches [a-z0-9_-]{1,32}.
func ValidateProfileName(name string) (string, error) {
	cleaned := strings.TrimSpace(name)
	if !profileNameRE.MatchString(cleaned) {
		return "", fmt.Errorf("%w %q: must match ^[a-z0-9_-]{1,32}$", ErrInvalidProfileName, name)
	}
	return cleaned, nil
}

// NormalizeProfileName treats empty string as DefaultProfileName ("default") and validates non-empty names.
func NormalizeProfileName(name string) (string, error) {
	cleaned := strings.TrimSpace(name)
	if cleaned == "" {
		return DefaultProfileName, nil
	}
	return ValidateProfileName(cleaned)
}

// ProfileKeychainServiceName returns "com.antigravity.connect" for "default" and
// "com.antigravity.connect.<profile>" for named profiles.
func ProfileKeychainServiceName(profile string) (string, error) {
	norm, err := NormalizeProfileName(profile)
	if err != nil {
		return "", err
	}
	if norm == DefaultProfileName {
		return keychainServiceName, nil
	}
	return keychainServiceName + "." + norm, nil
}

// ProfileCredentialsFilePath returns ~/.config/antigravity/credentials.enc for "default"
// and ~/.config/antigravity/credentials.<profile>.enc for named profiles.
func ProfileCredentialsFilePath(homeDir, profile string) (string, error) {
	norm, err := NormalizeProfileName(profile)
	if err != nil {
		return "", err
	}
	if norm == DefaultProfileName {
		return filepath.Join(homeDir, ".config", "antigravity", "credentials.enc"), nil
	}
	return filepath.Join(homeDir, ".config", "antigravity", fmt.Sprintf("credentials.%s.enc", norm)), nil
}

// ProfileDPAPIFilePath returns %LOCALAPPDATA%\Antigravity\agy-connect\credentials.dpapi for
// "default" and %LOCALAPPDATA%\Antigravity\agy-connect\credentials.<profile>.dpapi for named profiles.
func ProfileDPAPIFilePath(homeDir, profile string) (string, error) {
	norm, err := NormalizeProfileName(profile)
	if err != nil {
		return "", err
	}
	baseDir := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
	if baseDir == "" {
		baseDir = filepath.Join(homeDir, ".config")
	}
	if norm == DefaultProfileName {
		return filepath.Join(baseDir, "Antigravity", "agy-connect", "credentials.dpapi"), nil
	}
	return filepath.Join(baseDir, "Antigravity", "agy-connect", fmt.Sprintf("credentials.%s.dpapi", norm)), nil
}

func dpapiCandidateDirs(homeDir string) []string {
	var dirs []string
	if localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localApp != "" {
		dirs = appendUniqueString(dirs, filepath.Join(localApp, "Antigravity", "agy-connect"))
	}
	if strings.TrimSpace(homeDir) != "" {
		dirs = appendUniqueString(dirs, filepath.Join(homeDir, "AppData", "Local", "Antigravity", "agy-connect"))
		dirs = appendUniqueString(dirs, filepath.Join(homeDir, ".config", "Antigravity", "agy-connect"))
	}
	return dirs
}

// ActiveProfileFilePath returns ~/.config/antigravity/active_profile.
func ActiveProfileFilePath(homeDir string) string {
	return filepath.Join(homeDir, ".config", "antigravity", "active_profile")
}

// ProfileRegistryFilePath returns ~/.config/antigravity/profiles.json (non-secret metadata index).
func ProfileRegistryFilePath(homeDir string) string {
	return filepath.Join(homeDir, ".config", "antigravity", "profiles.json")
}

// SetActiveProfileOverride sets (or clears when empty) the process-wide --profile CLI flag override.
func SetActiveProfileOverride(profile string) error {
	cleaned := strings.TrimSpace(profile)
	if cleaned != "" {
		if _, err := ValidateProfileName(cleaned); err != nil {
			return err
		}
	}
	activeProfileOverrideMu.Lock()
	activeProfileOverride = cleaned
	activeProfileOverrideMu.Unlock()
	return nil
}

// GetActiveProfileOverride returns the current process-wide --profile CLI flag override, if any.
func GetActiveProfileOverride() string {
	activeProfileOverrideMu.RLock()
	defer activeProfileOverrideMu.RUnlock()
	return activeProfileOverride
}

// ReadActiveProfile reads the persisted active profile from ~/.config/antigravity/active_profile,
// falling back to "default" when absent or unreadable.
func ReadActiveProfile(homeDir string) string {
	raw, err := os.ReadFile(ActiveProfileFilePath(homeDir))
	if err != nil {
		return DefaultProfileName
	}
	cleaned, err := ValidateProfileName(string(raw))
	if err != nil {
		return DefaultProfileName
	}
	return cleaned
}

// WriteActiveProfile persists the active profile name atomically to ~/.config/antigravity/active_profile (0600).
func WriteActiveProfile(homeDir, profile string) error {
	norm, err := NormalizeProfileName(profile)
	if err != nil {
		return err
	}
	return writeFileAtomic(ActiveProfileFilePath(homeDir), []byte(norm+"\n"), 0o600, 0o700)
}

// ResolveActiveProfile resolves the active profile name using the strict precedence order:
//  1. Global --profile CLI flag override
//  2. AGY_CONNECT_PROFILE environment variable
//  3. Persisted ~/.config/antigravity/active_profile
//  4. "default"
func ResolveActiveProfile(homeDir string) (string, error) {
	if override := GetActiveProfileOverride(); override != "" {
		return ValidateProfileName(override)
	}
	if envVal := strings.TrimSpace(os.Getenv(ProfileEnvVar)); envVal != "" {
		return ValidateProfileName(envVal)
	}
	return ReadActiveProfile(homeDir), nil
}

func loadProfileRegistry(homeDir string) *profileRegistryFile {
	reg := &profileRegistryFile{
		Version:  1,
		Profiles: map[string]ProfileMetadata{},
	}
	raw, err := os.ReadFile(ProfileRegistryFilePath(homeDir))
	if err != nil {
		return reg
	}
	var parsed profileRegistryFile
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed.Profiles == nil {
		return reg
	}
	reg.Profiles = parsed.Profiles
	return reg
}

func saveProfileRegistry(homeDir string, reg *profileRegistryFile) error {
	if reg == nil {
		return nil
	}
	reg.Version = 1
	if reg.Profiles == nil {
		reg.Profiles = map[string]ProfileMetadata{}
	}
	data, err := json.MarshalIndent(reg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return writeFileAtomic(ProfileRegistryFilePath(homeDir), data, 0o600, 0o700)
}

// GetProfileMetadata returns non-secret recorded metadata for a profile from profiles.json.
func GetProfileMetadata(homeDir, profile string) (ProfileMetadata, bool) {
	norm, err := NormalizeProfileName(profile)
	if err != nil {
		return ProfileMetadata{}, false
	}
	reg := loadProfileRegistry(homeDir)
	meta, ok := reg.Profiles[norm]
	if ok && len(meta.AllowedModels) > 0 {
		meta.AllowedModels = cloneAllowedModels(meta.AllowedModels)
	}
	return meta, ok
}

// RecordProfileMetadata updates non-secret summary metadata for a profile in profiles.json.
func RecordProfileMetadata(homeDir, profile string, creds *StoredCredentials) error {
	norm, err := NormalizeProfileName(profile)
	if err != nil {
		return err
	}
	reg := loadProfileRegistry(homeDir)
	prev := reg.Profiles[norm]
	meta := ProfileMetadata{
		Name:      norm,
		UpdatedAt: time.Now().UTC().Format(time.RFC3339),
	}
	if creds != nil {
		meta.GatewayURL = creds.GatewayURL
		meta.BrokerURL = creds.BrokerURL
		meta.UserEmail = creds.UserEmail
		meta.TeamName = creds.TeamName
		meta.DeviceID = creds.DeviceID
		meta.NoOtel = creds.NoOtel
		meta.ExportStandardOtel = creds.ExportStandardOtel
		meta.NoAttribution = creds.NoAttribution
		if len(creds.AllowedModels) > 0 {
			meta.AllowedModels = cloneAllowedModels(creds.AllowedModels)
		} else if len(prev.AllowedModels) > 0 {
			meta.AllowedModels = cloneAllowedModels(prev.AllowedModels)
		}
		if creds.UpdatedAt != "" {
			meta.UpdatedAt = creds.UpdatedAt
		}
	}
	reg.Profiles[norm] = meta
	return saveProfileRegistry(homeDir, reg)
}

// RemoveProfileMetadata removes a profile's non-secret entry from profiles.json.
func RemoveProfileMetadata(homeDir, profile string) error {
	norm, err := NormalizeProfileName(profile)
	if err != nil {
		return err
	}
	reg := loadProfileRegistry(homeDir)
	delete(reg.Profiles, norm)
	return saveProfileRegistry(homeDir, reg)
}

// ListProfiles returns all known profiles discovered from profiles.json, encrypted credential
// files under ~/.config/antigravity/, and the active profile.
func ListProfiles(homeDir string) ([]ProfileInfo, error) {
	active, err := ResolveActiveProfile(homeDir)
	if err != nil {
		active = DefaultProfileName
	}

	reg := loadProfileRegistry(homeDir)
	names := map[string]struct{}{
		DefaultProfileName: {},
		active:             {},
	}
	for k := range reg.Profiles {
		if norm, vErr := ValidateProfileName(k); vErr == nil {
			names[norm] = struct{}{}
		}
	}

	// Scan ~/.config/antigravity/ for credentials.enc and credentials.<profile>.enc
	cfgDir := filepath.Join(homeDir, ".config", "antigravity")
	if entries, readErr := os.ReadDir(cfgDir); readErr == nil {
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			fname := entry.Name()
			if fname == "credentials.enc" {
				names[DefaultProfileName] = struct{}{}
				continue
			}
			if strings.HasPrefix(fname, "credentials.") && strings.HasSuffix(fname, ".enc") {
				cand := strings.TrimSuffix(strings.TrimPrefix(fname, "credentials."), ".enc")
				if norm, vErr := ValidateProfileName(cand); vErr == nil {
					names[norm] = struct{}{}
				}
			}
		}
	}

	// Scan %LOCALAPPDATA%\Antigravity\agy-connect\ for credentials.dpapi and credentials.<profile>.dpapi
	dpapiProfiles := map[string]string{}
	for _, dpapiDir := range dpapiCandidateDirs(homeDir) {
		entries, readErr := os.ReadDir(dpapiDir)
		if readErr != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			fname := entry.Name()
			if fname == "credentials.dpapi" {
				names[DefaultProfileName] = struct{}{}
				if _, exists := dpapiProfiles[DefaultProfileName]; !exists {
					dpapiProfiles[DefaultProfileName] = filepath.Join(dpapiDir, fname)
				}
				continue
			}
			if strings.HasPrefix(fname, "credentials.") && strings.HasSuffix(fname, ".dpapi") {
				cand := strings.TrimSuffix(strings.TrimPrefix(fname, "credentials."), ".dpapi")
				if norm, vErr := ValidateProfileName(cand); vErr == nil {
					names[norm] = struct{}{}
					if _, exists := dpapiProfiles[norm]; !exists {
						dpapiProfiles[norm] = filepath.Join(dpapiDir, fname)
					}
				}
			}
		}
	}

	sortedNames := make([]string, 0, len(names))
	for n := range names {
		sortedNames = append(sortedNames, n)
	}
	sort.Slice(sortedNames, func(i, j int) bool {
		if sortedNames[i] == DefaultProfileName {
			return true
		}
		if sortedNames[j] == DefaultProfileName {
			return false
		}
		return sortedNames[i] < sortedNames[j]
	})

	out := make([]ProfileInfo, 0, len(sortedNames))
	for _, n := range sortedNames {
		svcName, _ := ProfileKeychainServiceName(n)
		filePath, _ := ProfileCredentialsFilePath(homeDir, n)
		if dpapiPath, hasDPAPI := dpapiProfiles[n]; hasDPAPI {
			filePath = dpapiPath
		} else if runtime.GOOS == "windows" {
			if dp, dpErr := ProfileDPAPIFilePath(homeDir, n); dpErr == nil {
				filePath = dp
			}
		}
		info := ProfileInfo{
			Name:     n,
			Active:   n == active,
			Service:  svcName,
			FilePath: filePath,
		}
		if meta, ok := reg.Profiles[n]; ok {
			info.GatewayURL = meta.GatewayURL
			info.UserEmail = meta.UserEmail
			info.TeamName = meta.TeamName
			info.DeviceID = meta.DeviceID
			if meta.DeviceID != "" || meta.GatewayURL != "" {
				info.Enrolled = true
			}
		}
		if _, hasDPAPI := dpapiProfiles[n]; hasDPAPI {
			info.Enrolled = true
		}
		if encPath, encErr := ProfileCredentialsFilePath(homeDir, n); encErr == nil {
			if _, statErr := os.Stat(encPath); statErr == nil {
				info.Enrolled = true
				if info.DeviceID == "" {
					if encStore, sErr := NewEncryptedFileStoreForProfile(homeDir, n); sErr == nil {
						if loaded, lErr := encStore.Load(); lErr == nil && loaded != nil {
							info.Enrolled = true
							info.GatewayURL = loaded.GatewayURL
							info.UserEmail = loaded.UserEmail
							info.TeamName = loaded.TeamName
							info.DeviceID = loaded.DeviceID
						}
					}
				}
			}
		}
		out = append(out, info)
	}
	return out, nil
}

// ErrCredentialsNotFound is returned when no agy-connect credentials are stored in the OS keychain.
var ErrCredentialsNotFound = errors.New("agy-connect credentials not found")

// StoredCredentials holds durable device enrollment state saved in OS secure storage
// (OS Keychain / Windows DPAPI / libsecret, or opt-in 0600 obfuscation-only encrypted file).
// AccessToken / AccessTokenExpiresAt are kept strictly in RAM and stripped before persistence.
type StoredCredentials struct {
	DevicePrivateKeyPKCS8 string                    `json:"devicePrivateKeyPkcs8"`
	DeviceID              string                    `json:"deviceId"`
	RefreshToken          string                    `json:"refreshToken"`
	AccessToken           string                    `json:"accessToken,omitempty"`
	AccessTokenExpiresAt  string                    `json:"accessTokenExpiresAt,omitempty"`
	ControlPlaneURL       string                    `json:"controlPlaneUrl,omitempty"`
	BrokerURL             string                    `json:"brokerUrl"`
	GatewayURL            string                    `json:"gatewayUrl"`
	OTLPEndpoint          string                    `json:"otlpEndpoint,omitempty"`
	UserEmail             string                    `json:"userEmail"`
	DisplayName           string                    `json:"displayName,omitempty"`
	TeamName              string                    `json:"teamName,omitempty"`
	CohortExpiresAt       string                    `json:"cohortExpiresAt,omitempty"`
	LocalSecret           string                    `json:"localSecret"`
	Port                  int                       `json:"port,omitempty"`
	NoOtel                bool                      `json:"noOtel,omitempty"`
	ExportStandardOtel    bool                      `json:"exportStandardOtel,omitempty"`
	NoAttribution         bool                      `json:"noAttribution,omitempty"`
	AllowedModels         []AllowedModelEntry       `json:"allowedModels,omitempty"`
	CopilotSettings       *CopilotSettings          `json:"copilotSettings,omitempty"`
	ClaudeCodeSettings    *BrokerClaudeCodeSettings `json:"claudeCodeSettings,omitempty"`
	CodexSettings         *BrokerCodexSettings      `json:"codexSettings,omitempty"`
	UpdatedAt             string                    `json:"updatedAt,omitempty"`
}

// ResolvedAccessTokenExpiry returns the effective UTC expiry time of the cached
// short-lived access token (taking the earliest of AccessTokenExpiresAt and the JWT `exp` claim).
func (c *StoredCredentials) ResolvedAccessTokenExpiry() (time.Time, bool) {
	if c == nil || !strings.HasPrefix(strings.TrimSpace(c.AccessToken), BrokerTokenPrefix) {
		return time.Time{}, false
	}
	var exp time.Time
	var hasExp bool
	if raw := strings.TrimSpace(c.AccessTokenExpiresAt); raw != "" {
		if parsed, err := parseFlexibleTimestamp(raw); err == nil {
			exp = parsed
			hasExp = true
		}
	}
	if jwtExp, err := ParseBrokerTokenExpiry(strings.TrimSpace(c.AccessToken)); err == nil {
		if !hasExp || jwtExp.Before(exp) {
			exp = jwtExp
			hasExp = true
		}
	}
	return exp, hasExp
}

// AccessTokenExpired reports whether the cached access token is missing or within `lead` of expiry.
func (c *StoredCredentials) AccessTokenExpired(lead time.Duration, now time.Time) bool {
	if c == nil || !strings.HasPrefix(strings.TrimSpace(c.AccessToken), BrokerTokenPrefix) {
		return true
	}
	exp, ok := c.ResolvedAccessTokenExpiry()
	if !ok {
		return true
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	return !now.Add(lead).Before(exp)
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
	if len(c.AllowedModels) > 0 {
		cp.AllowedModels = cloneAllowedModels(c.AllowedModels)
	}
	if c.CopilotSettings != nil {
		cp.CopilotSettings = cloneCopilotSettings(c.CopilotSettings)
	}
	if c.ClaudeCodeSettings != nil {
		cp.ClaudeCodeSettings = cloneClaudeCodeSettings(c.ClaudeCodeSettings)
	}
	if c.CodexSettings != nil {
		cp.CodexSettings = cloneCodexSettings(c.CodexSettings)
	}
	return &cp
}

// CopilotDefaultModelID returns the trimmed default Copilot model ID stored on the credentials, if any.
func (c *StoredCredentials) CopilotDefaultModelID() string {
	if c == nil || c.CopilotSettings == nil || c.CopilotSettings.DefaultModelID == nil {
		return ""
	}
	return strings.TrimSpace(*c.CopilotSettings.DefaultModelID)
}

// SecretStore abstracts OS-native credential storage (Keychain / DPAPI / libsecret + encrypted fallback).
type SecretStore interface {
	Save(creds *StoredCredentials) error
	Load() (*StoredCredentials, error)
	Delete() error
	BackendName() string
}

// DefaultSecretStore returns the native OS SecretStore for the currently active profile
// (resolved via --profile, AGY_CONNECT_PROFILE, ~/.config/antigravity/active_profile, or "default").
func DefaultSecretStore() (SecretStore, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, fmt.Errorf("resolve user home directory: %w", err)
	}
	profile, err := ResolveActiveProfile(home)
	if err != nil {
		return nil, err
	}
	return DefaultSecretStoreForProfile(home, profile)
}

// DefaultSecretStoreForProfile returns the OS-native SecretStore scoped to a specific profile.
// The "default" profile maps to the legacy `com.antigravity.connect` service and
// `~/.config/antigravity/credentials.enc` with zero breaking migration. Named profiles map
// to `com.antigravity.connect.<profile>` and `~/.config/antigravity/credentials.<profile>.enc`.
func DefaultSecretStoreForProfile(homeDir, profile string) (SecretStore, error) {
	norm, err := NormalizeProfileName(profile)
	if err != nil {
		return nil, err
	}
	if norm == DefaultProfileName {
		return newPlatformSecretStore(homeDir), nil
	}
	return newNamedProfileSecretStore(homeDir, norm)
}

// NewEncryptedFileStoreForProfile returns an AES-256-GCM EncryptedFileStore scoped to a profile.
func NewEncryptedFileStoreForProfile(homeDir, profile string) (*EncryptedFileStore, error) {
	filePath, err := ProfileCredentialsFilePath(homeDir, profile)
	if err != nil {
		return nil, err
	}
	return &EncryptedFileStore{
		FilePath: filePath,
	}, nil
}

// namedProfileSecretStore isolates non-default profiles into dedicated OS keychain service
// namespaces (`com.antigravity.connect.<profile>`), Windows DPAPI files
// (`%LOCALAPPDATA%\Antigravity\agy-connect\credentials.<profile>.dpapi`), and
// `~/.config/antigravity/credentials.<profile>.enc`.
type namedProfileSecretStore struct {
	homeDir            string
	profile            string
	serviceName        string
	winStore           SecretStore
	fallback           *EncryptedFileStore
	mu                 sync.Mutex
	loadedFromKeychain bool
}

func newNamedProfileSecretStore(homeDir, profile string) (SecretStore, error) {
	svcName, err := ProfileKeychainServiceName(profile)
	if err != nil {
		return nil, err
	}
	fb, err := NewEncryptedFileStoreForProfile(homeDir, profile)
	if err != nil {
		return nil, err
	}
	return &namedProfileSecretStore{
		homeDir:     homeDir,
		profile:     profile,
		serviceName: svcName,
		winStore:    newWindowsNamedProfileStore(homeDir, profile),
		fallback:    fb,
	}, nil
}

func (s *namedProfileSecretStore) refreshLockPath() string {
	return DefaultRefreshLockPath(s.homeDir)
}

func (s *namedProfileSecretStore) hasMacOSKeychainDir() bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	if strings.TrimSpace(s.homeDir) == "" {
		return true
	}
	info, err := os.Stat(filepath.Join(s.homeDir, "Library", "Keychains"))
	return err == nil && info.IsDir()
}

func (s *namedProfileSecretStore) hasLinuxSecretTool() bool {
	if runtime.GOOS != "linux" || os.Getenv("DBUS_SESSION_BUS_ADDRESS") == "" {
		return false
	}
	_, err := exec.LookPath("secret-tool")
	return err == nil
}

func (s *namedProfileSecretStore) BackendName() string {
	switch runtime.GOOS {
	case "darwin":
		if s.hasMacOSKeychainDir() {
			return fmt.Sprintf("macos-keychain (service=%s)", s.serviceName)
		}
		return fmt.Sprintf("%s (profile=%s)", s.fallback.BackendName(), s.profile)
	case "windows":
		if s.winStore != nil {
			return fmt.Sprintf("%s (profile=%s)", s.winStore.BackendName(), s.profile)
		}
		return fmt.Sprintf("%s (profile=%s)", s.fallback.BackendName(), s.profile)
	case "linux":
		if s.hasLinuxSecretTool() {
			return fmt.Sprintf("linux-libsecret (service=%s, encrypted-file fallback)", s.serviceName)
		}
		return fmt.Sprintf("%s (profile=%s)", s.fallback.BackendName(), s.profile)
	default:
		return fmt.Sprintf("%s (profile=%s)", s.fallback.BackendName(), s.profile)
	}
}

func (s *namedProfileSecretStore) Save(creds *StoredCredentials) error {
	raw, err := marshalCredentials(creds)
	if err != nil {
		return err
	}
	s.mu.Lock()
	fromKeychain := s.loadedFromKeychain
	s.mu.Unlock()

	var keychainErr error
	switch runtime.GOOS {
	case "darwin":
		if s.hasMacOSKeychainDir() {
			encoded := base64.StdEncoding.EncodeToString(raw)
			stdinCmd := fmt.Sprintf("add-generic-password -U -s %s -a %s -w %s\n",
				s.serviceName, keychainAccountName, encoded)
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
				_ = RecordProfileMetadata(s.homeDir, s.profile, creds)
				return nil
			} else {
				keychainErr = fmt.Errorf("macOS Keychain save failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
			}
		}
	case "windows":
		if s.winStore != nil {
			if err := s.winStore.Save(creds); err == nil {
				s.mu.Lock()
				s.loadedFromKeychain = true
				s.mu.Unlock()
				_ = s.fallback.Delete()
				_ = RecordProfileMetadata(s.homeDir, s.profile, creds)
				return nil
			} else {
				keychainErr = err
			}
		}
	case "linux":
		if s.hasLinuxSecretTool() {
			encoded := base64.StdEncoding.EncodeToString(raw)
			ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
			defer cancel()
			cmd := exec.CommandContext(ctx, "secret-tool", "store",
				fmt.Sprintf("--label=AI Enterprise Gateway Credentials (%s)", s.profile),
				"application", s.serviceName,
				"account", keychainAccountName,
			)
			cmd.Stdin = strings.NewReader(encoded)
			var stderr bytes.Buffer
			cmd.Stderr = &stderr
			if err := cmd.Run(); err == nil {
				s.mu.Lock()
				s.loadedFromKeychain = true
				s.mu.Unlock()
				_ = s.fallback.Delete()
				_ = RecordProfileMetadata(s.homeDir, s.profile, creds)
				return nil
			} else {
				keychainErr = fmt.Errorf("linux-libsecret save failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
			}
		}
	}
	if fromKeychain {
		if keychainErr != nil {
			return fmt.Errorf("%w (refusing silent downgrade)", keychainErr)
		}
		return errors.New("OS keychain unavailable (refusing silent downgrade)")
	}
	if !isEncryptedFileStoreAllowed() {
		if keychainErr != nil {
			return fmt.Errorf("%v; %w", keychainErr, ErrFileStoreDisabled)
		}
		return ErrFileStoreDisabled
	}
	warnEncryptedFileStoreFallbackOnce("OS keychain unavailable for profile " + s.profile)
	if err := s.fallback.Save(creds); err != nil {
		return err
	}
	_ = RecordProfileMetadata(s.homeDir, s.profile, creds)
	return nil
}

func (s *namedProfileSecretStore) Load() (*StoredCredentials, error) {
	markKeychain := func(creds *StoredCredentials, err error) (*StoredCredentials, error) {
		if err == nil && creds != nil {
			s.mu.Lock()
			s.loadedFromKeychain = true
			s.mu.Unlock()
		}
		return creds, err
	}
	switch runtime.GOOS {
	case "darwin":
		if s.hasMacOSKeychainDir() {
			ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
			defer cancel()
			cmd := exec.CommandContext(ctx, "/usr/bin/security", "find-generic-password",
				"-s", s.serviceName,
				"-a", keychainAccountName,
				"-w",
			)
			var stdout, stderr bytes.Buffer
			cmd.Stdout = &stdout
			cmd.Stderr = &stderr
			if err := cmd.Run(); err == nil {
				payload := strings.TrimSpace(stdout.String())
				if payload != "" {
					if strings.HasPrefix(payload, "{") {
						return markKeychain(unmarshalCredentials([]byte(payload)))
					}
					decoded, decErr := base64.StdEncoding.DecodeString(payload)
					if decErr != nil {
						return nil, fmt.Errorf("decode macOS Keychain payload: %w", decErr)
					}
					return markKeychain(unmarshalCredentials(decoded))
				}
			}
		}
	case "windows":
		if s.winStore != nil {
			if creds, err := s.winStore.Load(); err == nil && creds != nil {
				return markKeychain(creds, nil)
			} else if err != nil && !errors.Is(err, ErrCredentialsNotFound) {
				if fbCreds, fbErr := loadFallbackIfAllowed(s.fallback); fbErr == nil && fbCreds != nil {
					return fbCreds, nil
				}
				return nil, err
			}
		}
	case "linux":
		if s.hasLinuxSecretTool() {
			ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
			defer cancel()
			cmd := exec.CommandContext(ctx, "secret-tool", "lookup",
				"application", s.serviceName,
				"account", keychainAccountName,
			)
			var stdout bytes.Buffer
			cmd.Stdout = &stdout
			if err := cmd.Run(); err == nil {
				payload := strings.TrimSpace(stdout.String())
				if payload != "" {
					if strings.HasPrefix(payload, "{") {
						return markKeychain(unmarshalCredentials([]byte(payload)))
					}
					decoded, decErr := base64.StdEncoding.DecodeString(payload)
					if decErr != nil {
						return nil, fmt.Errorf("decode secret-tool payload: %w", decErr)
					}
					return markKeychain(unmarshalCredentials(decoded))
				}
			}
		}
	}
	return loadFallbackIfAllowed(s.fallback)
}

func (s *namedProfileSecretStore) Delete() error {
	switch runtime.GOOS {
	case "darwin":
		if s.hasMacOSKeychainDir() {
			ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
			defer cancel()
			_ = exec.CommandContext(ctx, "/usr/bin/security", "delete-generic-password",
				"-s", s.serviceName,
				"-a", keychainAccountName,
			).Run()
		}
	case "windows":
		if s.winStore != nil {
			_ = s.winStore.Delete()
		}
	case "linux":
		if s.hasLinuxSecretTool() {
			ctx, cancel := context.WithTimeout(context.Background(), keychainCmdTimeout)
			defer cancel()
			_ = exec.CommandContext(ctx, "secret-tool", "clear",
				"application", s.serviceName,
				"account", keychainAccountName,
			).Run()
		}
	}
	s.mu.Lock()
	s.loadedFromKeychain = false
	s.mu.Unlock()
	_ = RemoveProfileMetadata(s.homeDir, s.profile)
	err := s.fallback.Delete()
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func marshalCredentials(creds *StoredCredentials) ([]byte, error) {
	if creds == nil {
		return nil, errors.New("cannot save nil credentials")
	}
	cp := creds.Clone()
	// Strictly persist only durable device credentials — never persist short-lived access tokens.
	cp.AccessToken = ""
	cp.AccessTokenExpiresAt = ""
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

// EncryptedFileStore is an opt-in, obfuscation-only fallback store (AES-256-GCM with a key
// deterministically derived from machine-id + UID via PBKDF2-HMAC-SHA256). Confidentiality
// relies on OS owner-only 0600 file permissions, not a hardware or OS keychain.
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
	return "encrypted-file (obfuscation-only AES-256-GCM)"
}

func (s *EncryptedFileStore) refreshLockPath() string {
	if strings.TrimSpace(s.FilePath) == "" {
		return DefaultRefreshLockPath("")
	}
	return filepath.Join(filepath.Dir(s.FilePath), "refresh.lock")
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
	if env.Version != 1 || env.KDF != "pbkdf2-hmac-sha256" || env.Iterations < minEncFilePBKDF2Iter || env.Iterations > maxEncFilePBKDF2Iter {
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

func isUserHomeDir(dir string) bool {
	cleaned := filepath.Clean(dir)
	dirInfo, dirErr := os.Stat(cleaned)
	check := func(candidate string) bool {
		c := strings.TrimSpace(candidate)
		if c == "" {
			return false
		}
		if filepath.Clean(c) == cleaned {
			return true
		}
		if dirErr == nil {
			if cInfo, err := os.Stat(c); err == nil && os.SameFile(dirInfo, cInfo) {
				return true
			}
		}
		return false
	}
	if h, err := os.UserHomeDir(); err == nil && check(h) {
		return true
	}
	if check(os.Getenv("HOME")) {
		return true
	}
	return false
}

// writeFileAtomic writes content to a sibling temp file with strict permissions before renaming.
// It NEVER chmods a pre-existing home directory and never loosens any pre-existing parent directory.
func writeFileAtomic(targetPath string, content []byte, fileMode, dirMode os.FileMode) error {
	dir := filepath.Dir(targetPath)
	dirInfoBefore, statErr := os.Stat(dir)
	existedBefore := statErr == nil
	if err := os.MkdirAll(dir, dirMode.Perm()); err != nil {
		return fmt.Errorf("create directory %s: %w", dir, err)
	}
	if runtime.GOOS != "windows" {
		if !existedBefore {
			_ = os.Chmod(dir, dirMode.Perm())
		} else if dirInfoBefore != nil && !isUserHomeDir(dir) {
			// Only tighten (never loosen) a pre-existing non-HOME parent directory.
			curPerm := dirInfoBefore.Mode().Perm()
			wantPerm := dirMode.Perm()
			if curPerm&^wantPerm != 0 && wantPerm&^curPerm == 0 {
				_ = os.Chmod(dir, wantPerm)
			}
		}
	}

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
	if runtime.GOOS == "windows" && fileMode.Perm()&0o077 == 0 {
		if aclErr := lockWindowsFileOwnerACL(tmpPath); aclErr != nil {
			return fmt.Errorf("restrict Windows ACL on temp file: %w", aclErr)
		}
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return fmt.Errorf("rename temp file to %s: %w", targetPath, err)
	}
	cleanup = false
	if runtime.GOOS != "windows" {
		_ = os.Chmod(targetPath, fileMode)
	}
	return nil
}
