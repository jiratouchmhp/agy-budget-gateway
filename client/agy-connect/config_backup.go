package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	LocalBrokerManagedAPIKey = "local-broker-managed"
	LocalSecretHeaderName    = "X-AGY-Local-Secret"

	profileMarkerStart = "# >>> agy-connect initialize >>>"
	profileMarkerEnd   = "# <<< agy-connect initialize <<<"
	profileSourceLine  = `[ -f "$HOME/.config/antigravity/gateway.env" ] && source "$HOME/.config/antigravity/gateway.env"`
	legacyProfileNote  = "# Antigravity Enterprise Budget Gateway"
)

// BackupMetadata tracks original user config state prior to first agy-connect login.
type BackupMetadata struct {
	Version               int      `json:"version"`
	BackedUpAt            string   `json:"backedUpAt"`
	ExistedBefore         bool     `json:"existedBefore"`
	OriginalConfigSHA256  string   `json:"originalConfigSha256,omitempty"`
	WrittenConfigSHA256   string   `json:"writtenConfigSha256,omitempty"`
	GatewayEnvExisted     bool     `json:"gatewayEnvExisted"`
	ModifiedShellProfiles []string `json:"modifiedShellProfiles,omitempty"`
}

// ApplyConfigOptions configures managed Antigravity user config & gateway.env generation.
type ApplyConfigOptions struct {
	Port        int
	LocalSecret string
	NoOtel      bool
}

// RevertResult describes the exact actions performed by ConfigManager.Revert().
type RevertResult struct {
	ConfigAction      string
	RemovedGatewayEnv bool
	CleanedProfiles   []string
	ClearedBackup     bool
}

// BackupStatus summarizes current pre-install backup presence for `agy-connect status`.
type BackupStatus struct {
	HasMetadata        bool   `json:"hasMetadata"`
	OriginalFileExists bool   `json:"originalFileExists"`
	ExistedBefore      bool   `json:"existedBefore"`
	BackedUpAt         string `json:"backedUpAt,omitempty"`
	BackupPath         string `json:"backupPath"`
}

// ConfigManager manages atomic backups, merges, and clean reverts of Antigravity user config.
type ConfigManager struct {
	HomeDir       string
	ShellProfiles []string // optional override for deterministic tests
	GOOS          string   // defaults to runtime.GOOS
}

func NewConfigManager(homeDir string) *ConfigManager {
	return &ConfigManager{
		HomeDir: homeDir,
		GOOS:    runtime.GOOS,
	}
}

func (m *ConfigManager) effectiveOS() string {
	if m.GOOS != "" {
		return m.GOOS
	}
	return runtime.GOOS
}

func (m *ConfigManager) GeminiConfigDir() string {
	return filepath.Join(m.HomeDir, ".gemini", "config")
}

func (m *ConfigManager) GeminiConfigPath() string {
	return filepath.Join(m.GeminiConfigDir(), "config.json")
}

func (m *ConfigManager) AntigravityConfigDir() string {
	return filepath.Join(m.HomeDir, ".config", "antigravity")
}

func (m *ConfigManager) GatewayEnvPath() string {
	return filepath.Join(m.AntigravityConfigDir(), "gateway.env")
}

func (m *ConfigManager) BackupDir() string {
	return filepath.Join(m.AntigravityConfigDir(), "backups")
}

func (m *ConfigManager) BackupConfigPath() string {
	return filepath.Join(m.BackupDir(), "original-config.json")
}

func (m *ConfigManager) BackupGatewayEnvPath() string {
	return filepath.Join(m.BackupDir(), "original-gateway.env")
}

func (m *ConfigManager) BackupMetadataPath() string {
	return filepath.Join(m.BackupDir(), "metadata.json")
}

// GetBackupStatus inspects the backup directory without modifying files.
func (m *ConfigManager) GetBackupStatus() BackupStatus {
	status := BackupStatus{
		BackupPath: m.BackupConfigPath(),
	}
	if _, err := os.Stat(m.BackupConfigPath()); err == nil {
		status.OriginalFileExists = true
	}
	if meta, err := m.loadMetadata(); err == nil && meta != nil {
		status.HasMetadata = true
		status.ExistedBefore = meta.ExistedBefore
		status.BackedUpAt = meta.BackedUpAt
	}
	return status
}

func (m *ConfigManager) loadMetadata() (*BackupMetadata, error) {
	raw, err := os.ReadFile(m.BackupMetadataPath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("read backup metadata: %w", err)
	}
	var meta BackupMetadata
	if err := json.Unmarshal(raw, &meta); err != nil {
		return nil, fmt.Errorf("parse backup metadata: %w", err)
	}
	return &meta, nil
}

func (m *ConfigManager) saveMetadata(meta *BackupMetadata) error {
	data, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal backup metadata: %w", err)
	}
	data = append(data, '\n')
	return writeFileAtomic(m.BackupMetadataPath(), data, 0o600, 0o700)
}

// EnsureBackup snapshots ~/.gemini/config/config.json and ~/.config/antigravity/gateway.env
// BEFORE agy-connect's first modification. It is strictly idempotent so repeated logins
// never overwrite the user's true pre-install baseline.
func (m *ConfigManager) EnsureBackup() (*BackupMetadata, bool, error) {
	existing, err := m.loadMetadata()
	if err != nil {
		return nil, false, err
	}
	if existing != nil {
		return existing, false, nil
	}

	meta := &BackupMetadata{
		Version:    1,
		BackedUpAt: time.Now().UTC().Format(time.RFC3339),
	}

	if origBytes, err := os.ReadFile(m.GeminiConfigPath()); err == nil {
		meta.ExistedBefore = true
		meta.OriginalConfigSHA256 = sha256Hex(origBytes)
		if err := writeFileAtomic(m.BackupConfigPath(), origBytes, 0o600, 0o700); err != nil {
			return nil, false, fmt.Errorf("backup original config.json: %w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, false, fmt.Errorf("read existing config.json: %w", err)
	} else {
		meta.ExistedBefore = false
	}

	if envBytes, err := os.ReadFile(m.GatewayEnvPath()); err == nil {
		meta.GatewayEnvExisted = true
		if err := writeFileAtomic(m.BackupGatewayEnvPath(), envBytes, 0o600, 0o700); err != nil {
			return nil, false, fmt.Errorf("backup original gateway.env: %w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, false, fmt.Errorf("read existing gateway.env: %w", err)
	}

	if err := m.saveMetadata(meta); err != nil {
		return nil, false, err
	}
	return meta, true, nil
}

// ApplyConfig takes a pre-install backup (if not already present), merges `gateway` & `models`
// into ~/.gemini/config/config.json (0600), writes ~/.config/antigravity/gateway.env (0600),
// and adds a guarded shell profile source block idempotently.
func (m *ConfigManager) ApplyConfig(opts ApplyConfigOptions) error {
	if opts.Port < 1 || opts.Port > 65535 {
		return fmt.Errorf("invalid proxy port: %d", opts.Port)
	}
	if strings.TrimSpace(opts.LocalSecret) == "" {
		return errors.New("localSecret must not be empty")
	}

	meta, _, err := m.EnsureBackup()
	if err != nil {
		return err
	}

	// 1. Merge `gateway` + `models` into ~/.gemini/config/config.json while preserving other keys.
	existingCfg := map[string]any{}
	if raw, err := os.ReadFile(m.GeminiConfigPath()); err == nil {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) > 0 {
			var parsed map[string]any
			if jsonErr := json.Unmarshal(trimmed, &parsed); jsonErr == nil && parsed != nil {
				existingCfg = parsed
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read %s: %w", m.GeminiConfigPath(), err)
	}

	localBaseURL := fmt.Sprintf("http://127.0.0.1:%d", opts.Port)
	existingCfg["gateway"] = map[string]any{
		"enabled":       true,
		"url":           localBaseURL,
		"apiKey":        LocalBrokerManagedAPIKey,
		"wireProtocol":  "genai",
		"routeWebFetch": false,
		"customHeaders": map[string]string{
			LocalSecretHeaderName: opts.LocalSecret,
		},
	}
	existingCfg["models"] = defaultAntigravityModelsConfig()

	encodedCfg, err := json.MarshalIndent(existingCfg, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal config.json: %w", err)
	}
	encodedCfg = append(encodedCfg, '\n')
	if err := writeFileAtomic(m.GeminiConfigPath(), encodedCfg, 0o600, 0o700); err != nil {
		return fmt.Errorf("write %s: %w", m.GeminiConfigPath(), err)
	}

	// Record hash of what agy-connect wrote so Revert() can detect subsequent user edits.
	meta.WrittenConfigSHA256 = sha256Hex(encodedCfg)

	// 2. Write ~/.config/antigravity/gateway.env (0600, ZERO upstream tokens).
	envContent := RenderGatewayEnv(opts)
	if err := writeFileAtomic(m.GatewayEnvPath(), []byte(envContent), 0o600, 0o700); err != nil {
		return fmt.Errorf("write %s: %w", m.GatewayEnvPath(), err)
	}

	// 3. Add guarded shell profile source block on Unix (or set User env vars on Windows).
	if m.effectiveOS() == "windows" && len(m.ShellProfiles) == 0 {
		applyWindowsUserEnvVars(opts)
	} else {
		targets := m.targetShellProfilesForInstall()
		for _, prof := range targets {
			added, profErr := ensureShellProfileMarker(prof)
			if profErr != nil {
				return fmt.Errorf("update shell profile %s: %w", prof, profErr)
			}
			if added {
				meta.ModifiedShellProfiles = appendUniqueString(meta.ModifiedShellProfiles, prof)
			}
		}
	}

	return m.saveMetadata(meta)
}

// Revert restores the user's original ~/.gemini/config/config.json cleanly (or removes it if
// metadata records existedBefore=false), UNLESS the user edited other settings since login —
// in which case only `gateway` and `models` are removed while preserving all other user settings.
// It also deletes ~/.config/antigravity/gateway.env and removes guarded shell profile markers.
func (m *ConfigManager) Revert() (*RevertResult, error) {
	result := &RevertResult{}
	meta, err := m.loadMetadata()
	if err != nil {
		return nil, err
	}

	origBytes, origErr := os.ReadFile(m.BackupConfigPath())
	hasOrigBackup := origErr == nil

	currBytes, currErr := os.ReadFile(m.GeminiConfigPath())
	currExists := currErr == nil
	if currErr != nil && !errors.Is(currErr, os.ErrNotExist) {
		return nil, fmt.Errorf("read current config.json: %w", currErr)
	}

	userEditedOtherSettings := false
	if currExists && meta != nil && meta.WrittenConfigSHA256 != "" && sha256Hex(currBytes) != meta.WrittenConfigSHA256 {
		userEditedOtherSettings = hasOtherSettingsChanged(currBytes, origBytes, hasOrigBackup && meta.ExistedBefore)
	}

	switch {
	case userEditedOtherSettings:
		// User edited non-gateway/models settings after login: preserve their edits and strip only gateway/models.
		stripped, changed, stripErr := stripGatewayAndModels(currBytes)
		if stripErr != nil {
			return nil, fmt.Errorf("strip gateway/models from edited config.json: %w", stripErr)
		}
		if changed {
			if err := writeFileAtomic(m.GeminiConfigPath(), stripped, 0o600, 0o700); err != nil {
				return nil, err
			}
			result.ConfigAction = "removed gateway and models keys while preserving user edits made after login"
		} else {
			result.ConfigAction = "preserved user-edited config.json (no gateway/models keys found)"
		}

	case meta != nil && !meta.ExistedBefore:
		if currExists {
			if err := os.Remove(m.GeminiConfigPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, fmt.Errorf("remove config.json: %w", err)
			}
			result.ConfigAction = "removed config.json (did not exist before agy-connect login)"
		} else {
			result.ConfigAction = "config.json already absent"
		}

	case hasOrigBackup:
		if err := writeFileAtomic(m.GeminiConfigPath(), origBytes, 0o600, 0o700); err != nil {
			return nil, fmt.Errorf("restore original config.json: %w", err)
		}
		result.ConfigAction = "restored exact pre-install backup of config.json (0600)"

	case currExists:
		stripped, changed, stripErr := stripGatewayAndModels(currBytes)
		if stripErr != nil {
			return nil, fmt.Errorf("strip gateway/models from config.json: %w", stripErr)
		}
		if changed {
			if err := writeFileAtomic(m.GeminiConfigPath(), stripped, 0o600, 0o700); err != nil {
				return nil, err
			}
			result.ConfigAction = "removed gateway and models keys from config.json (preserved other settings)"
		} else {
			result.ConfigAction = "no gateway or models keys present in config.json"
		}

	default:
		result.ConfigAction = "no config.json present"
	}

	// Remove ~/.config/antigravity/gateway.env
	if err := os.Remove(m.GatewayEnvPath()); err == nil {
		result.RemovedGatewayEnv = true
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("remove gateway.env: %w", err)
	}

	// Clean shell profiles (recorded + standard ~/.zshrc & ~/.bashrc) or Windows user env vars.
	if m.effectiveOS() == "windows" && len(m.ShellProfiles) == 0 {
		clearWindowsUserEnvVars()
	}
	for _, prof := range m.candidateShellProfilesForRevert(meta) {
		removed, profErr := removeShellProfileMarker(prof)
		if profErr != nil {
			return nil, fmt.Errorf("clean shell profile %s: %w", prof, profErr)
		}
		if removed {
			result.CleanedProfiles = append(result.CleanedProfiles, prof)
		}
	}

	// Clean up backup files after successful restore so future logins take a fresh baseline.
	for _, p := range []string{m.BackupConfigPath(), m.BackupGatewayEnvPath(), m.BackupMetadataPath()} {
		if err := os.Remove(p); err == nil {
			result.ClearedBackup = true
		}
	}

	return result, nil
}

// RenderGatewayEnv formats ~/.config/antigravity/gateway.env with zero upstream tokens.
func RenderGatewayEnv(opts ApplyConfigOptions) string {
	localBaseURL := fmt.Sprintf("http://127.0.0.1:%d", opts.Port)
	var b strings.Builder
	b.WriteString("# Antigravity Connect — Zero-Key-Exposure Local Loopback Configuration\n")
	b.WriteString("# Permissions: chmod 600 (contains ZERO upstream tokens or static API keys)\n")
	fmt.Fprintf(&b, "export AGY_LLM_GATEWAY_URL=%s\n", posixShellQuote(localBaseURL))
	fmt.Fprintf(&b, "export AGY_LLM_GATEWAY_API_KEY=%s\n", posixShellQuote(LocalBrokerManagedAPIKey))
	b.WriteString("export AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'\n")
	fmt.Fprintf(&b, "export AGY_LLM_GATEWAY_HEADERS=%s\n", posixShellQuote(LocalSecretHeaderName+":"+opts.LocalSecret))
	b.WriteString("export AGY_LLM_GATEWAY_MODELS='gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon'\n")
	b.WriteString("export AGY_LLM_GATEWAY_TIER_FLASH_LITE='gemini-4-hydrogen'\n")
	b.WriteString("export AGY_LLM_GATEWAY_TIER_FLASH='gemini-4-hydrogen'\n")
	b.WriteString("export AGY_LLM_GATEWAY_TIER_PRO='gemini-4-neon'\n")
	if !opts.NoOtel {
		b.WriteString("# Antigravity Native Client OTLP/HTTP Telemetry (metadata only, routed via local DPoP broker)\n")
		fmt.Fprintf(&b, "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=%s\n", posixShellQuote(localBaseURL+"/agy-otel"))
		b.WriteString("export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'\n")
		fmt.Fprintf(&b, "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=%s\n", posixShellQuote(LocalSecretHeaderName+"="+opts.LocalSecret))
	}
	return b.String()
}

func defaultAntigravityModelsConfig() map[string]any {
	return map[string]any{
		"defaultModelId": "gemini-4-hydrogen",
		"list": []map[string]any{
			{
				"modelId":          "gemini-4-hydrogen",
				"displayName":      "Gemini 4 Hydrogen (Workhorse)",
				"provider":         "google",
				"supportsThinking": true,
			},
			{
				"modelId":          "gemini-4-neon",
				"displayName":      "Gemini 4 Neon (Balanced Pro)",
				"provider":         "google",
				"supportsThinking": true,
			},
			{
				"modelId":          "gemini-4-carbon",
				"displayName":      "Gemini 4 Carbon (Frontier Reasoning)",
				"provider":         "google",
				"supportsThinking": true,
			},
			{
				"modelId":          "gemini-4-argon",
				"displayName":      "Gemini 4 Argon (Frontier Reasoning)",
				"provider":         "google",
				"supportsThinking": true,
			},
		},
		"tiers": map[string][]string{
			"flashLite": {"gemini-4-hydrogen"},
			"flash":     {"gemini-4-hydrogen"},
			"pro":       {"gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"},
		},
	}
}

func (m *ConfigManager) targetShellProfilesForInstall() []string {
	if len(m.ShellProfiles) > 0 {
		return append([]string(nil), m.ShellProfiles...)
	}
	zshrc := filepath.Join(m.HomeDir, ".zshrc")
	bashrc := filepath.Join(m.HomeDir, ".bashrc")
	if m.effectiveOS() == "darwin" || strings.Contains(strings.ToLower(os.Getenv("SHELL")), "zsh") {
		return []string{zshrc}
	}
	return []string{bashrc}
}

func (m *ConfigManager) candidateShellProfilesForRevert(meta *BackupMetadata) []string {
	var list []string
	if len(m.ShellProfiles) > 0 {
		list = append(list, m.ShellProfiles...)
	} else {
		list = append(list,
			filepath.Join(m.HomeDir, ".zshrc"),
			filepath.Join(m.HomeDir, ".bashrc"),
		)
	}
	if meta != nil {
		for _, p := range meta.ModifiedShellProfiles {
			list = appendUniqueString(list, p)
		}
	}
	return list
}

func ensureShellProfileMarker(profilePath string) (bool, error) {
	var existing []byte
	var perm os.FileMode = 0o644
	if info, err := os.Stat(profilePath); err == nil {
		perm = info.Mode().Perm()
		existing, err = os.ReadFile(profilePath)
		if err != nil {
			return false, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}

	text := string(existing)
	if strings.Contains(text, profileMarkerStart) || strings.Contains(text, ".config/antigravity/gateway.env") {
		return false, nil
	}

	var b strings.Builder
	b.WriteString(text)
	if len(text) > 0 && !strings.HasSuffix(text, "\n") {
		b.WriteByte('\n')
	}
	if len(text) > 0 {
		b.WriteByte('\n')
	}
	b.WriteString(profileMarkerStart + "\n")
	b.WriteString(profileSourceLine + "\n")
	b.WriteString(profileMarkerEnd + "\n")

	if err := writeFileAtomic(profilePath, []byte(b.String()), perm, 0o755); err != nil {
		return false, err
	}
	return true, nil
}

func removeShellProfileMarker(profilePath string) (bool, error) {
	info, err := os.Stat(profilePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	raw, err := os.ReadFile(profilePath)
	if err != nil {
		return false, err
	}
	text := string(raw)
	if !strings.Contains(text, profileMarkerStart) && !strings.Contains(text, ".config/antigravity/gateway.env") {
		return false, nil
	}

	hadTrailingNewline := strings.HasSuffix(text, "\n")
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	out := make([]string, 0, len(lines))
	inBlock := false
	changed := false

	for i := 0; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == profileMarkerStart {
			inBlock = true
			changed = true
			// Drop single blank separator line immediately preceding the block if we added one.
			if len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == "" {
				out = out[:len(out)-1]
			}
			continue
		}
		if inBlock {
			if trimmed == profileMarkerEnd {
				inBlock = false
			}
			continue
		}
		// Also clean legacy source line from setup_laptop_unix.sh if present.
		if strings.Contains(trimmed, ".config/antigravity/gateway.env") {
			changed = true
			if len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == legacyProfileNote {
				out = out[:len(out)-1]
				if len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == "" {
					out = out[:len(out)-1]
				}
			}
			continue
		}
		out = append(out, lines[i])
	}

	if !changed {
		return false, nil
	}
	rebuilt := strings.Join(out, "\n")
	if len(out) > 0 && hadTrailingNewline {
		rebuilt += "\n"
	}
	if err := writeFileAtomic(profilePath, []byte(rebuilt), info.Mode().Perm(), 0o755); err != nil {
		return false, err
	}
	return true, nil
}

func hasOtherSettingsChanged(currBytes, origBytes []byte, hadOriginal bool) bool {
	currRest, currOK := nonGatewaySettingsCanonical(currBytes)
	if !currOK {
		// Current file is not a valid JSON object; treat conservatively as user-edited.
		return true
	}
	if !hadOriginal {
		// File did not exist before login: changed iff any key besides gateway/models now exists.
		return currRest != "{}"
	}
	origRest, origOK := nonGatewaySettingsCanonical(origBytes)
	if !origOK {
		return true
	}
	return currRest != origRest
}

func nonGatewaySettingsCanonical(raw []byte) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return "{}", true
	}
	var obj map[string]any
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return "", false
	}
	delete(obj, "gateway")
	delete(obj, "models")
	canonical, err := json.Marshal(obj)
	if err != nil {
		return "", false
	}
	return string(canonical), true
}

func stripGatewayAndModels(raw []byte) ([]byte, bool, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return raw, false, nil
	}
	var obj map[string]any
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return nil, false, err
	}
	if obj == nil {
		return raw, false, nil
	}
	_, hasGw := obj["gateway"]
	_, hasModels := obj["models"]
	if !hasGw && !hasModels {
		return raw, false, nil
	}
	delete(obj, "gateway")
	delete(obj, "models")
	encoded, err := json.MarshalIndent(obj, "", "  ")
	if err != nil {
		return nil, false, err
	}
	encoded = append(encoded, '\n')
	return encoded, true, nil
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func posixShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func appendUniqueString(slice []string, item string) []string {
	for _, existing := range slice {
		if existing == item {
			return slice
		}
	}
	return append(slice, item)
}

var windowsManagedEnvNames = []string{
	"AGY_LLM_GATEWAY_URL",
	"AGY_LLM_GATEWAY_API_KEY",
	"AGY_LLM_GATEWAY_WIRE_PROTOCOL",
	"AGY_LLM_GATEWAY_HEADERS",
	"AGY_LLM_GATEWAY_MODELS",
	"AGY_LLM_GATEWAY_TIER_FLASH_LITE",
	"AGY_LLM_GATEWAY_TIER_FLASH",
	"AGY_LLM_GATEWAY_TIER_PRO",
	"ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT",
	"ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL",
	"ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS",
}

func applyWindowsUserEnvVars(opts ApplyConfigOptions) {
	if runtime.GOOS != "windows" {
		return
	}
	localBaseURL := fmt.Sprintf("http://127.0.0.1:%d", opts.Port)
	pairs := map[string]string{
		"AGY_LLM_GATEWAY_URL":             localBaseURL,
		"AGY_LLM_GATEWAY_API_KEY":         LocalBrokerManagedAPIKey,
		"AGY_LLM_GATEWAY_WIRE_PROTOCOL":   "genai",
		"AGY_LLM_GATEWAY_HEADERS":         LocalSecretHeaderName + ":" + opts.LocalSecret,
		"AGY_LLM_GATEWAY_MODELS":          "gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon",
		"AGY_LLM_GATEWAY_TIER_FLASH_LITE": "gemini-4-hydrogen",
		"AGY_LLM_GATEWAY_TIER_FLASH":      "gemini-4-hydrogen",
		"AGY_LLM_GATEWAY_TIER_PRO":        "gemini-4-neon",
	}
	if !opts.NoOtel {
		pairs["ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT"] = localBaseURL + "/agy-otel"
		pairs["ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL"] = "http/protobuf"
		pairs["ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"] = LocalSecretHeaderName + "=" + opts.LocalSecret
	}
	var lines []string
	for k, v := range pairs {
		escaped := strings.ReplaceAll(v, "'", "''")
		lines = append(lines, fmt.Sprintf("[Environment]::SetEnvironmentVariable('%s', '%s', 'User')", k, escaped))
	}
	if opts.NoOtel {
		for _, k := range []string{
			"ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT",
			"ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL",
			"ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS",
		} {
			lines = append(lines, fmt.Sprintf("[Environment]::SetEnvironmentVariable('%s', $null, 'User')", k))
		}
	}
	_ = exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", strings.Join(lines, "; ")).Run()
}

func clearWindowsUserEnvVars() {
	if runtime.GOOS != "windows" {
		return
	}
	var lines []string
	for _, k := range windowsManagedEnvNames {
		lines = append(lines, fmt.Sprintf("[Environment]::SetEnvironmentVariable('%s', $null, 'User')", k))
	}
	_ = exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", strings.Join(lines, "; ")).Run()
}
