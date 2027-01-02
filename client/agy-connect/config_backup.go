package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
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

// AllowedModelEntry defines an organization-approved model synced from the broker.
type AllowedModelEntry struct {
	ModelID                    string   `json:"modelId"`
	DisplayName                string   `json:"displayName,omitempty"`
	Provider                   string   `json:"provider,omitempty"`
	Tier                       string   `json:"tier,omitempty"`
	SupportsThinking           bool     `json:"supportsThinking"`
	SupportsThoughtCirculation *bool    `json:"supportsThoughtCirculation,omitempty"`
	EffortLevels               []string `json:"effortLevels"`
}

// ExpandedModelVariant represents an Antigravity-ready model entry after adaptive effort expansion.
type ExpandedModelVariant struct {
	ModelID                    string
	DisplayName                string
	Provider                   string
	BaseModelID                string
	Effort                     string
	Tier                       string
	SupportsThinking           bool
	SupportsThoughtCirculation *bool
}

// CanonicalEffortLevels defines the ascending order of Antigravity reasoning effort levels.
var CanonicalEffortLevels = []string{"low", "medium", "high", "xhigh", "max"}

var (
	effortLabels = map[string]string{
		"low":    "Low",
		"medium": "Medium",
		"high":   "High",
		"xhigh":  "XHigh",
		"max":    "Max",
	}

	effortSuffixRE                     = regexp.MustCompile(`(?i)-(low|medium|high|xhigh|max)$`)
	nonReasoningModelRE                = regexp.MustCompile(`(?i)(?:^|[-_./])(flash[-_]lite|haiku|mini|nano|embed|embedding|imagen|dall-e|image|audio|tts|whisper|moderation|rerank)(?:$|[-_./])`)
	openAIOrXAIModelRE                 = regexp.MustCompile(`(?i)(?:^|[-_./])(gpt-|o[1-9]|grok)`)
	genericReasoningModelRE            = regexp.MustCompile(`(?i)(?:deepseek-r|qwq|thinking|reasoner|reasoning|(?:^|[-_./])r1(?:$|[-_./]))`)
	flashWorkhorseModelRE              = regexp.MustCompile(`(?i)(?:^|[-_./])(flash|hydrogen|helium|workhorse)(?:$|[-_./])`)
	geminiFourLevelFamilyRE            = regexp.MustCompile(`(?i)(?:helium|neon|hydrogen)`)
	claudeModelRE                      = regexp.MustCompile(`(?i)claude`)
	geminiModelRE                      = regexp.MustCompile(`(?i)gemini`)
	trailingDescriptiveOrEffortParenRE = regexp.MustCompile(`(?i)\s*\((?:low|medium|high|x-?high|max|workhorse|balanced(?:\s+pro)?|frontier(?:\s+reasoning)?|deep\s+reasoning|reasoning|thinking|fast(?:\s+worker)?|economy|preview|public\s+preview|private\s+preview|experimental|beta)\)\s*$`)
)

// ApplyConfigOptions configures managed Antigravity user config & gateway.env generation.
type ApplyConfigOptions struct {
	Port               int
	LocalSecret        string
	NoOtel             bool
	ExportStandardOtel bool
	NoAttribution      bool
	AllowedModels      []AllowedModelEntry
}

// RevertResult describes the exact actions performed by ConfigManager.Revert().
type RevertResult struct {
	ConfigAction      string
	RemovedGatewayEnv bool
	RemovedLinuxEnvD  bool
	RemovedFishConfig bool
	RemovedCopilotCLI bool
	RemovedClaudeCode bool
	RemovedCodex      bool
	CleanedProfiles   []string
	ClearedBackup     bool
	Warnings          []string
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
	ShellProfiles []string                   // optional override for deterministic tests
	ShellEnv      string                     // optional SHELL env override for deterministic tests
	EnvLookup     func(string) string        // optional env lookup override for deterministic tests
	GOOS          string                     // defaults to runtime.GOOS
	LaunchctlFn   func(args ...string) error // optional launchctl runner override for deterministic tests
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

func (m *ConfigManager) effectiveShell() string {
	if m.ShellEnv != "" {
		return m.ShellEnv
	}
	return os.Getenv("SHELL")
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

func (m *ConfigManager) LinuxEnvironmentDPath() string {
	return filepath.Join(m.HomeDir, ".config", "environment.d", "60-antigravity-gateway.conf")
}

func (m *ConfigManager) FishConfigPath() string {
	return filepath.Join(m.HomeDir, ".config", "fish", "conf.d", "antigravity-gateway.fish")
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

// ClearVSCodeExtensionRoutingFiles removes the VS Code extension's routing ownership
// markers (backups/manifest.json and vscode-routing.json) when agy-connect takes over
// config.json, preserving original-config.json and metadata.json for restore.
func (m *ConfigManager) ClearVSCodeExtensionRoutingFiles() {
	_ = removeIfThere(filepath.Join(m.BackupDir(), "manifest.json"))
	_ = removeIfThere(filepath.Join(m.AntigravityConfigDir(), "vscode-routing.json"))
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

	if existingOrig, backupErr := os.ReadFile(m.BackupConfigPath()); backupErr == nil {
		// Preserve an existing pre-install backup (e.g. written by the VS Code extension before takeover).
		meta.ExistedBefore = true
		meta.OriginalConfigSHA256 = sha256Hex(existingOrig)
	} else if origBytes, err := os.ReadFile(m.GeminiConfigPath()); err == nil {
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
	if len(opts.AllowedModels) > 0 {
		existingCfg["models"] = buildAntigravityModelsConfig(opts.AllowedModels)
	} else {
		existingCfg["models"] = defaultAntigravityModelsConfig()
	}

	encodedCfg, err := json.MarshalIndent(existingCfg, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal config.json: %w", err)
	}
	encodedCfg = append(encodedCfg, '\n')
	if err := writeConfigFileAtomic(m.GeminiConfigPath(), encodedCfg, 0o600, 0o700); err != nil {
		return fmt.Errorf("write %s: %w", m.GeminiConfigPath(), err)
	}

	// Record hash of what agy-connect wrote so Revert() can detect subsequent user edits.
	meta.WrittenConfigSHA256 = sha256Hex(encodedCfg)

	// 2. Write ~/.config/antigravity/gateway.env (0600, ZERO upstream tokens).
	envContent := RenderGatewayEnv(opts)
	if err := writeFileAtomic(m.GatewayEnvPath(), []byte(envContent), 0o600, 0o700); err != nil {
		return fmt.Errorf("write %s: %w", m.GatewayEnvPath(), err)
	}

	// 3. Add guarded shell profile source block on Unix (or set User env vars on Windows),
	//    plus OS-native GUI session propagation (Linux systemd environment.d, Fish conf.d, macOS launchctl setenv).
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
		if m.shouldWriteFishConfig() {
			fishContent := RenderFishGatewayConfig(opts)
			if err := writeFileAtomic(m.FishConfigPath(), []byte(fishContent), 0o600, 0o700); err != nil {
				return fmt.Errorf("write %s: %w", m.FishConfigPath(), err)
			}
		}
		if m.effectiveOS() == "linux" {
			envDContent := RenderLinuxEnvironmentD(opts)
			if err := writeFileAtomic(m.LinuxEnvironmentDPath(), []byte(envDContent), 0o600, 0o700); err != nil {
				return fmt.Errorf("write %s: %w", m.LinuxEnvironmentDPath(), err)
			}
		}
		if m.effectiveOS() == "darwin" {
			m.applyDarwinLaunchctlEnv(opts)
		}
	}

	return m.saveMetadata(meta)
}

// RevertConfig is an alias for Revert.
func (m *ConfigManager) RevertConfig() (*RevertResult, error) {
	return m.Revert()
}

// Revert restores the user's original ~/.gemini/config/config.json cleanly (or removes it if
// metadata records existedBefore=false), UNLESS the user edited other settings since login —
// in which case only `gateway` and `models` are removed while preserving all other user settings.
// It also deletes ~/.config/antigravity/gateway.env, removes guarded shell profile markers, and takes
// our models out of the GitHub Copilot CLI.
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

	// Compares the settings and not a hash of the file. The user may have installed a plugin before we
	// wrote the file for the last time, and then our own last version already contains it.
	hasBackup := meta != nil || hasOrigBackup
	hadOriginal := hasOrigBackup && (meta == nil || meta.ExistedBefore)
	createdByUs := meta != nil && !meta.ExistedBefore
	userEditedOtherSettings := currExists && hasBackup &&
		hasOtherSettingsChanged(currBytes, origBytes, hadOriginal)

	switch {
	case userEditedOtherSettings:
		// User edited non-gateway/models settings after login: preserve their edits and restore the
		// original gateway/models keys when present (or strip only agy-connect's managed keys).
		updated, restoredOrig, changed, mergeErr := revertGatewayAndModels(currBytes, origBytes, hadOriginal, createdByUs)
		if mergeErr != nil {
			return nil, fmt.Errorf("strip gateway/models from edited config.json: %w", mergeErr)
		}
		if changed {
			if err := writeConfigFileAtomic(m.GeminiConfigPath(), updated, 0o600, 0o700); err != nil {
				return nil, err
			}
			if restoredOrig {
				result.ConfigAction = "restored original gateway and models keys while preserving user edits made after login"
			} else {
				result.ConfigAction = "removed gateway and models keys while preserving user edits made after login"
			}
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
		if err := writeConfigFileAtomic(m.GeminiConfigPath(), origBytes, 0o600, 0o700); err != nil {
			return nil, fmt.Errorf("restore original config.json: %w", err)
		}
		result.ConfigAction = "restored exact pre-install backup of config.json (0600)"

	case currExists:
		stripped, changed, managed, stripErr := stripManagedGatewayAndModels(currBytes)
		if stripErr != nil {
			return nil, fmt.Errorf("strip gateway/models from config.json: %w", stripErr)
		}
		if changed {
			if err := writeConfigFileAtomic(m.GeminiConfigPath(), stripped, 0o600, 0o700); err != nil {
				return nil, err
			}
			result.ConfigAction = "removed gateway and models keys from config.json (preserved other settings)"
		} else if !managed {
			result.ConfigAction = "preserved config.json (no backup found and gateway is not managed by agy-connect)"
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

	// Remove Linux systemd environment.d drop-in if present
	if err := os.Remove(m.LinuxEnvironmentDPath()); err == nil {
		result.RemovedLinuxEnvD = true
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("remove %s: %w", m.LinuxEnvironmentDPath(), err)
	}

	// Remove Fish shell conf.d drop-in if present
	if err := os.Remove(m.FishConfigPath()); err == nil {
		result.RemovedFishConfig = true
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("remove %s: %w", m.FishConfigPath(), err)
	}

	// Clear macOS launchctl GUI session env vars (best-effort)
	if m.effectiveOS() == "darwin" {
		m.clearDarwinLaunchctlEnv()
	}

	// Clean shell profiles (recorded + standard ~/.zshrc, ~/.bashrc, ~/.bash_profile) or Windows user env vars.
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

	// A problem with somebody else's file should not stop the revert of Antigravity.
	removed, copilotErr := m.RemoveCopilotCLI()
	result.RemovedCopilotCLI = removed
	if copilotErr != nil {
		result.Warnings = append(result.Warnings, fmt.Sprintf("%s: %v", copilotCLINotRemoved, copilotErr))
	}
	removedClaude, claudeErr := m.RemoveClaudeCodeConfig()
	result.RemovedClaudeCode = removedClaude
	if claudeErr != nil {
		result.Warnings = append(result.Warnings, fmt.Sprintf("%s: %v", claudeCodeNotRemoved, claudeErr))
	}
	removedCodex, codexErr := m.RemoveCodexConfig()
	result.RemovedCodex = removedCodex
	if codexErr != nil {
		result.Warnings = append(result.Warnings, fmt.Sprintf("%s: %v", codexNotRemoved, codexErr))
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
	b.WriteString("# AI Enterprise Gateway - Zero-Key-Exposure Local Loopback Configuration\n")
	b.WriteString("# Permissions: chmod 600 (contains ZERO upstream tokens or static API keys)\n")
	fmt.Fprintf(&b, "export AGY_LLM_GATEWAY_URL=%s\n", posixShellQuote(localBaseURL))
	fmt.Fprintf(&b, "export AGY_LLM_GATEWAY_API_KEY=%s\n", posixShellQuote(LocalBrokerManagedAPIKey))
	b.WriteString("export AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'\n")
	fmt.Fprintf(&b, "export AGY_LLM_GATEWAY_HEADERS=%s\n", posixShellQuote(LocalSecretHeaderName+":"+opts.LocalSecret))
	modelsCSV, flashLiteTier, flashTier, proTier := envModelSettingsForOptions(opts.AllowedModels)
	fmt.Fprintf(&b, "export AGY_LLM_GATEWAY_MODELS=%s\n", posixShellQuote(modelsCSV))
	fmt.Fprintf(&b, "export AGY_LLM_GATEWAY_TIER_FLASH_LITE=%s\n", posixShellQuote(flashLiteTier))
	fmt.Fprintf(&b, "export AGY_LLM_GATEWAY_TIER_FLASH=%s\n", posixShellQuote(flashTier))
	fmt.Fprintf(&b, "export AGY_LLM_GATEWAY_TIER_PRO=%s\n", posixShellQuote(proTier))
	if !opts.NoOtel {
		otlpKey := deriveOtlpKey(opts.LocalSecret)
		b.WriteString("# Antigravity Native Client OTLP/HTTP Telemetry (metadata only, OTLP-scoped key routed via local DPoP broker)\n")
		fmt.Fprintf(&b, "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=%s\n", posixShellQuote(localBaseURL+"/agy-otel"))
		b.WriteString("export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'\n")
		fmt.Fprintf(&b, "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=%s\n", posixShellQuote(LocalSecretHeaderName+"="+otlpKey))
		if opts.ExportStandardOtel {
			b.WriteString("# Standard OpenTelemetry OTLP/HTTP Telemetry (opt-in via --export-standard-otel)\n")
			fmt.Fprintf(&b, "export OTEL_EXPORTER_OTLP_ENDPOINT=%s\n", posixShellQuote(localBaseURL+"/agy-otel"))
			b.WriteString("export OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'\n")
			fmt.Fprintf(&b, "export OTEL_EXPORTER_OTLP_HEADERS=%s\n", posixShellQuote(LocalSecretHeaderName+"="+otlpKey))
		}
	}
	return b.String()
}

// RenderLinuxEnvironmentD formats ~/.config/environment.d/60-antigravity-gateway.conf
// for Linux systemd/Wayland/X11 GUI session propagation (0600, zero upstream tokens).
func RenderLinuxEnvironmentD(opts ApplyConfigOptions) string {
	localBaseURL := fmt.Sprintf("http://127.0.0.1:%d", opts.Port)
	var b strings.Builder
	b.WriteString("# AI Enterprise Gateway - Linux GUI Session Environment (systemd environment.d)\n")
	b.WriteString("# Permissions: chmod 600 (contains ZERO upstream tokens or static API keys)\n")
	fmt.Fprintf(&b, "AGY_LLM_GATEWAY_URL=%s\n", localBaseURL)
	fmt.Fprintf(&b, "AGY_LLM_GATEWAY_API_KEY=%s\n", LocalBrokerManagedAPIKey)
	b.WriteString("AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai\n")
	fmt.Fprintf(&b, "AGY_LLM_GATEWAY_HEADERS=%s:%s\n", LocalSecretHeaderName, opts.LocalSecret)
	if !opts.NoOtel {
		otlpKey := deriveOtlpKey(opts.LocalSecret)
		fmt.Fprintf(&b, "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=%s/agy-otel\n", localBaseURL)
		b.WriteString("ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\n")
		fmt.Fprintf(&b, "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=%s=%s\n", LocalSecretHeaderName, otlpKey)
		if opts.ExportStandardOtel {
			fmt.Fprintf(&b, "OTEL_EXPORTER_OTLP_ENDPOINT=%s/agy-otel\n", localBaseURL)
			b.WriteString("OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\n")
			fmt.Fprintf(&b, "OTEL_EXPORTER_OTLP_HEADERS=%s=%s\n", LocalSecretHeaderName, otlpKey)
		}
	}
	return b.String()
}

// RenderFishGatewayConfig formats ~/.config/fish/conf.d/antigravity-gateway.fish
// using native Fish `set -gx` syntax (0600, zero upstream tokens).
func RenderFishGatewayConfig(opts ApplyConfigOptions) string {
	localBaseURL := fmt.Sprintf("http://127.0.0.1:%d", opts.Port)
	modelsCSV, flashLiteTier, flashTier, proTier := envModelSettingsForOptions(opts.AllowedModels)
	var b strings.Builder
	b.WriteString("# AI Enterprise Gateway - Fish Shell Configuration (chmod 600, zero upstream tokens)\n")
	fmt.Fprintf(&b, "set -gx AGY_LLM_GATEWAY_URL %s\n", fishShellQuote(localBaseURL))
	fmt.Fprintf(&b, "set -gx AGY_LLM_GATEWAY_API_KEY %s\n", fishShellQuote(LocalBrokerManagedAPIKey))
	b.WriteString("set -gx AGY_LLM_GATEWAY_WIRE_PROTOCOL 'genai'\n")
	fmt.Fprintf(&b, "set -gx AGY_LLM_GATEWAY_HEADERS %s\n", fishShellQuote(LocalSecretHeaderName+":"+opts.LocalSecret))
	fmt.Fprintf(&b, "set -gx AGY_LLM_GATEWAY_MODELS %s\n", fishShellQuote(modelsCSV))
	fmt.Fprintf(&b, "set -gx AGY_LLM_GATEWAY_TIER_FLASH_LITE %s\n", fishShellQuote(flashLiteTier))
	fmt.Fprintf(&b, "set -gx AGY_LLM_GATEWAY_TIER_FLASH %s\n", fishShellQuote(flashTier))
	fmt.Fprintf(&b, "set -gx AGY_LLM_GATEWAY_TIER_PRO %s\n", fishShellQuote(proTier))
	if !opts.NoOtel {
		otlpKey := deriveOtlpKey(opts.LocalSecret)
		fmt.Fprintf(&b, "set -gx ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT %s\n", fishShellQuote(localBaseURL+"/agy-otel"))
		b.WriteString("set -gx ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL 'http/protobuf'\n")
		fmt.Fprintf(&b, "set -gx ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS %s\n", fishShellQuote(LocalSecretHeaderName+"="+otlpKey))
		if opts.ExportStandardOtel {
			fmt.Fprintf(&b, "set -gx OTEL_EXPORTER_OTLP_ENDPOINT %s\n", fishShellQuote(localBaseURL+"/agy-otel"))
			b.WriteString("set -gx OTEL_EXPORTER_OTLP_PROTOCOL 'http/protobuf'\n")
			fmt.Fprintf(&b, "set -gx OTEL_EXPORTER_OTLP_HEADERS %s\n", fishShellQuote(LocalSecretHeaderName+"="+otlpKey))
		}
	}
	return b.String()
}

func defaultAntigravityModelsConfig() map[string]any {
	return buildAntigravityModelsConfig([]AllowedModelEntry{
		{
			ModelID:          "gemini-4-hydrogen",
			DisplayName:      "Gemini 4 Hydrogen (Workhorse)",
			Provider:         "google",
			Tier:             "flash",
			SupportsThinking: true,
		},
		{
			ModelID:          "gemini-4-neon",
			DisplayName:      "Gemini 4 Neon (Balanced Pro)",
			Provider:         "google",
			Tier:             "pro",
			SupportsThinking: true,
		},
		{
			ModelID:          "gemini-4-carbon",
			DisplayName:      "Gemini 4 Carbon (Frontier Reasoning)",
			Provider:         "google",
			Tier:             "frontier",
			SupportsThinking: true,
		},
		{
			ModelID:          "gemini-4-argon",
			DisplayName:      "Gemini 4 Argon (Frontier Reasoning)",
			Provider:         "google",
			Tier:             "frontier",
			SupportsThinking: true,
		},
	})
}

func cloneBoolPtr(v *bool) *bool {
	if v == nil {
		return nil
	}
	cp := *v
	return &cp
}

func cloneAllowedModels(src []AllowedModelEntry) []AllowedModelEntry {
	if len(src) == 0 {
		return nil
	}
	out := make([]AllowedModelEntry, len(src))
	for i, m := range src {
		cp := m
		cp.SupportsThoughtCirculation = cloneBoolPtr(m.SupportsThoughtCirculation)
		if m.EffortLevels != nil {
			cp.EffortLevels = append([]string{}, m.EffortLevels...)
		}
		out[i] = cp
	}
	return out
}

func normalizeModelTier(raw string) string {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	cleaned = strings.ReplaceAll(cleaned, "-", "_")
	cleaned = strings.ReplaceAll(cleaned, " ", "_")
	switch cleaned {
	case "flash_lite", "flashlite":
		return "flash_lite"
	case "flash":
		return "flash"
	case "pro":
		return "pro"
	case "frontier":
		return "frontier"
	default:
		return ""
	}
}

// NormalizeEffortLevels normalizes an effort-level slice into canonical ascending order
// ("low", "medium", "high", "xhigh", "max"), deduplicated.
// Returns nil when raw == nil ("Auto — adaptive pattern") and a non-nil empty slice
// when raw is an explicit empty slice ("Off / disabled").
func NormalizeEffortLevels(raw []string) []string {
	if raw == nil {
		return nil
	}
	valid := make(map[string]struct{}, len(raw))
	for _, item := range raw {
		lower := strings.ToLower(strings.TrimSpace(item))
		if _, ok := effortLabels[lower]; ok {
			valid[lower] = struct{}{}
		}
	}
	out := make([]string, 0, len(valid))
	for _, level := range CanonicalEffortLevels {
		if _, ok := valid[level]; ok {
			out = append(out, level)
		}
	}
	return out
}

// StripEffortSuffix splits a trailing effort suffix (-low, -medium, -high, -xhigh, -max)
// from a model ID, returning the canonical base model ID and parsed effort level (or "").
func StripEffortSuffix(modelID string) (baseModelID string, effort string) {
	trimmed := strings.TrimSpace(modelID)
	loc := effortSuffixRE.FindStringSubmatchIndex(trimmed)
	if loc == nil {
		return trimmed, ""
	}
	return trimmed[:loc[0]], strings.ToLower(trimmed[loc[2]:loc[3]])
}

// CleanBaseModelDisplayName strips trailing descriptive parentheticals (e.g. "(Workhorse)",
// "(Balanced Pro)", "(Frontier Reasoning)", "(Preview)") and existing effort parentheticals
// so expanded variant names format cleanly as "<Base Name> (<Effort>)".
func CleanBaseModelDisplayName(displayName, modelID string) string {
	fallback := strings.TrimSpace(modelID)
	initial := strings.TrimSpace(displayName)
	if initial == "" {
		initial = fallback
	}

	cleaned := initial
	for trailingDescriptiveOrEffortParenRE.MatchString(cleaned) {
		next := strings.TrimSpace(trailingDescriptiveOrEffortParenRE.ReplaceAllString(cleaned, ""))
		if next == "" || next == cleaned {
			break
		}
		cleaned = next
	}

	if cleaned != "" {
		return cleaned
	}
	if initial != "" {
		return initial
	}
	return modelID
}

// ResolveModelEffortLevels resolves the canonical reasoning effort levels for any model
// using adaptive provider, tier, and thinking-capability patterns (mirroring
// packages/shared/src/modelEffort.ts with zero hardcoded model-ID lookup tables).
func ResolveModelEffortLevels(model AllowedModelEntry) []string {
	if model.EffortLevels != nil {
		return NormalizeEffortLevels(model.EffortLevels)
	}

	id := strings.TrimSpace(model.ModelID)
	if id == "" || effortSuffixRE.MatchString(id) {
		return nil
	}

	tier := normalizeModelTier(model.Tier)
	if !model.SupportsThinking || tier == "flash_lite" || nonReasoningModelRE.MatchString(id) {
		return nil
	}

	provider := strings.ToLower(strings.TrimSpace(model.Provider))

	if provider == "anthropic" || claudeModelRE.MatchString(id) {
		return []string{"low", "medium", "high", "max"}
	}

	if provider == "google" || geminiModelRE.MatchString(id) {
		if tier == "frontier" && !geminiFourLevelFamilyRE.MatchString(id) {
			return []string{"low", "medium", "high"}
		}
		return []string{"low", "medium", "high", "xhigh"}
	}

	if provider == "openai" || provider == "xai" || openAIOrXAIModelRE.MatchString(id) {
		return []string{"low", "medium", "high", "xhigh"}
	}

	if model.SupportsThinking || genericReasoningModelRE.MatchString(id) {
		return []string{"low", "medium", "high"}
	}

	return nil
}

// PickDefaultEffortVariant selects the recommended default variant ID for a base model:
// prefers "medium" for flash/workhorse models, "high" for pro/frontier models, and falls back
// to the first resolved level (or bare baseID when fewer than 2 effort levels exist).
func PickDefaultEffortVariant(baseID string, levels []string, tier string) string {
	id := strings.TrimSpace(baseID)
	normalized := NormalizeEffortLevels(levels)
	if id == "" || len(normalized) < 2 {
		return id
	}

	normTier := normalizeModelTier(tier)
	preferMedium := normTier == "flash" || normTier == "flash_lite" ||
		(normTier == "" && flashWorkhorseModelRE.MatchString(id))
	preferHigh := normTier == "pro" || normTier == "frontier" ||
		(normTier == "" && !preferMedium)

	hasLevel := func(target string) bool {
		for _, l := range normalized {
			if l == target {
				return true
			}
		}
		return false
	}

	chosen := normalized[0]
	if preferMedium && hasLevel("medium") {
		chosen = "medium"
	} else if preferHigh && hasLevel("high") {
		chosen = "high"
	}
	return id + "-" + chosen
}

// ExpandModelsWithEffortVariants expands multi-effort models into "<modelId>-<effort>" entries
// with clean "<Base Name> (<Effort>)" labels and zero bare-ID duplicates, while keeping
// single/non-effort models flat and deduplicating by modelId in input order.
func ExpandModelsWithEffortVariants(models []AllowedModelEntry) []ExpandedModelVariant {
	seen := make(map[string]struct{}, len(models)*4)
	out := make([]ExpandedModelVariant, 0, len(models)*4)

	for _, model := range models {
		baseID := strings.TrimSpace(model.ModelID)
		if baseID == "" {
			continue
		}

		provider := strings.TrimSpace(model.Provider)
		if provider == "" {
			provider = "google"
		}
		tier := normalizeModelTier(model.Tier)
		levels := ResolveModelEffortLevels(model)

		if len(levels) >= 2 {
			cleanBase := CleanBaseModelDisplayName(model.DisplayName, baseID)
			for _, level := range levels {
				variantID := baseID + "-" + level
				if _, dup := seen[variantID]; dup {
					continue
				}
				seen[variantID] = struct{}{}
				out = append(out, ExpandedModelVariant{
					ModelID:                    variantID,
					DisplayName:                fmt.Sprintf("%s (%s)", cleanBase, effortLabels[level]),
					Provider:                   provider,
					BaseModelID:                baseID,
					Effort:                     level,
					Tier:                       tier,
					SupportsThinking:           true,
					SupportsThoughtCirculation: cloneBoolPtr(model.SupportsThoughtCirculation),
				})
			}
			continue
		}

		if _, dup := seen[baseID]; dup {
			continue
		}
		seen[baseID] = struct{}{}

		strippedBase, existingEffort := StripEffortSuffix(baseID)
		var displayName string
		if existingEffort != "" {
			if strings.TrimSpace(model.DisplayName) != "" {
				displayName = fmt.Sprintf("%s (%s)", CleanBaseModelDisplayName(model.DisplayName, strippedBase), effortLabels[existingEffort])
			} else {
				displayName = baseID
			}
		} else {
			displayName = CleanBaseModelDisplayName(model.DisplayName, baseID)
		}

		out = append(out, ExpandedModelVariant{
			ModelID:                    baseID,
			DisplayName:                displayName,
			Provider:                   provider,
			BaseModelID:                strippedBase,
			Effort:                     existingEffort,
			Tier:                       tier,
			SupportsThinking:           model.SupportsThinking,
			SupportsThoughtCirculation: cloneBoolPtr(model.SupportsThoughtCirculation),
		})
	}

	return out
}

func normalizeAllowedModels(entries []AllowedModelEntry) []AllowedModelEntry {
	if len(entries) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(entries))
	out := make([]AllowedModelEntry, 0, len(entries))
	for _, entry := range entries {
		id := strings.TrimSpace(entry.ModelID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		displayName := strings.TrimSpace(entry.DisplayName)
		if displayName == "" {
			displayName = id
		}
		provider := strings.TrimSpace(entry.Provider)
		if provider == "" {
			provider = "google"
		}
		var effortCopy []string
		if entry.EffortLevels != nil {
			effortCopy = NormalizeEffortLevels(entry.EffortLevels)
		}
		out = append(out, AllowedModelEntry{
			ModelID:                    id,
			DisplayName:                displayName,
			Provider:                   provider,
			Tier:                       normalizeModelTier(entry.Tier),
			SupportsThinking:           entry.SupportsThinking,
			SupportsThoughtCirculation: cloneBoolPtr(entry.SupportsThoughtCirculation),
			EffortLevels:               effortCopy,
		})
	}
	return out
}

func buildAntigravityModelsConfig(entries []AllowedModelEntry) map[string]any {
	norm := normalizeAllowedModels(entries)
	if len(norm) == 0 {
		return defaultAntigravityModelsConfig()
	}

	expanded := ExpandModelsWithEffortVariants(norm)
	if len(expanded) == 0 {
		return defaultAntigravityModelsConfig()
	}

	list := make([]map[string]any, 0, len(expanded))
	idSet := make(map[string]bool, len(expanded))
	firstVariantByBase := make(map[string]string, len(norm))
	for _, v := range expanded {
		idSet[v.ModelID] = true
		if _, ok := firstVariantByBase[v.BaseModelID]; !ok {
			firstVariantByBase[v.BaseModelID] = v.ModelID
		}
		item := map[string]any{
			"modelId":          v.ModelID,
			"displayName":      v.DisplayName,
			"provider":         v.Provider,
			"supportsThinking": v.SupportsThinking,
		}
		if v.SupportsThoughtCirculation != nil {
			item["supportsThoughtCirculation"] = *v.SupportsThoughtCirculation
		}
		list = append(list, item)
	}

	// Pick each base model's representative expanded ID for tier routing & defaults.
	repByBase := make(map[string]string, len(norm))
	var byFlashLite, byFlash, byPro, byFrontier, untiered []string
	var allReps []string
	for _, m := range norm {
		levels := ResolveModelEffortLevels(m)
		repID := PickDefaultEffortVariant(m.ModelID, levels, m.Tier)
		if !idSet[repID] {
			if fallback, ok := firstVariantByBase[m.ModelID]; ok {
				repID = fallback
			} else {
				continue
			}
		}
		baseKey, _ := StripEffortSuffix(m.ModelID)
		if _, exists := repByBase[m.ModelID]; !exists {
			repByBase[m.ModelID] = repID
		}
		if _, exists := repByBase[baseKey]; !exists {
			repByBase[baseKey] = repID
		}
		allReps = appendUniqueString(allReps, repID)
		switch m.Tier {
		case "flash_lite":
			byFlashLite = appendUniqueString(byFlashLite, repID)
		case "flash":
			byFlash = appendUniqueString(byFlash, repID)
		case "pro":
			byPro = appendUniqueString(byPro, repID)
		case "frontier":
			byFrontier = appendUniqueString(byFrontier, repID)
		default:
			untiered = appendUniqueString(untiered, repID)
		}
	}
	if len(allReps) == 0 {
		allReps = []string{expanded[0].ModelID}
	}

	hasTierMetadata := len(byFlashLite)+len(byFlash)+len(byPro)+len(byFrontier) > 0

	var defaultModelID string
	var flashLiteTier, flashTier, proTier []string

	if hasTierMetadata {
		if hydroRep, ok := repByBase["gemini-4-hydrogen"]; ok && idSet[hydroRep] {
			defaultModelID = hydroRep
		} else if len(byFlash) > 0 {
			defaultModelID = byFlash[0]
		} else if len(byPro) > 0 {
			defaultModelID = byPro[0]
		} else if len(byFlashLite) > 0 {
			defaultModelID = byFlashLite[0]
		} else if len(byFrontier) > 0 {
			defaultModelID = byFrontier[0]
		} else {
			defaultModelID = allReps[0]
		}

		if len(byFlashLite) > 0 {
			flashLiteTier = byFlashLite
		} else if len(byFlash) > 0 {
			flashLiteTier = byFlash
		} else {
			flashLiteTier = []string{defaultModelID}
		}

		if len(byFlash) > 0 {
			flashTier = byFlash
		} else if len(byFlashLite) > 0 {
			flashTier = byFlashLite
		} else {
			flashTier = []string{defaultModelID}
		}

		proAndFrontier := make([]string, 0, len(byPro)+len(byFrontier)+len(untiered))
		for _, id := range byPro {
			proAndFrontier = appendUniqueString(proAndFrontier, id)
		}
		for _, id := range byFrontier {
			proAndFrontier = appendUniqueString(proAndFrontier, id)
		}
		for _, id := range untiered {
			proAndFrontier = appendUniqueString(proAndFrontier, id)
		}
		if len(proAndFrontier) > 0 {
			proTier = proAndFrontier
		} else if len(byFlash) > 0 {
			proTier = byFlash
		} else if len(byFlashLite) > 0 {
			proTier = byFlashLite
		} else {
			proTier = []string{defaultModelID}
		}
	} else {
		if hydroRep, ok := repByBase["gemini-4-hydrogen"]; ok && idSet[hydroRep] {
			defaultModelID = hydroRep
		} else {
			defaultModelID = allReps[0]
		}
		flashLiteTier = []string{defaultModelID}
		flashTier = []string{defaultModelID}

		for _, candidate := range []string{"gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"} {
			if rep, ok := repByBase[candidate]; ok && idSet[rep] {
				proTier = appendUniqueString(proTier, rep)
			}
		}
		if len(proTier) == 0 {
			for _, rep := range allReps {
				if rep != defaultModelID {
					proTier = appendUniqueString(proTier, rep)
				}
			}
		}
		if len(proTier) == 0 {
			proTier = []string{defaultModelID}
		}
	}

	return map[string]any{
		"defaultModelId": defaultModelID,
		"list":           list,
		"tiers": map[string][]string{
			"flashLite": flashLiteTier,
			"flash":     flashTier,
			"pro":       proTier,
		},
	}
}

func isSafeEnvModelID(id string) bool {
	if id == "" || len(id) > 256 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == ':' || c == '/' || c == '@' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func envModelSettingsForOptions(allowed []AllowedModelEntry) (modelsCSV, flashLiteTier, flashTier, proTier string) {
	cfg := buildAntigravityModelsConfig(allowed)
	rawList, _ := cfg["list"].([]map[string]any)
	ids := make([]string, 0, len(rawList))
	for _, item := range rawList {
		if id, ok := item["modelId"].(string); ok && isSafeEnvModelID(id) {
			ids = append(ids, id)
		}
	}
	modelsCSV = strings.Join(ids, ",")
	defID, _ := cfg["defaultModelId"].(string)
	if !isSafeEnvModelID(defID) {
		defID = ""
	}
	flashLiteTier = defID
	flashTier = defID
	proTier = defID
	if tiers, ok := cfg["tiers"].(map[string][]string); ok {
		if len(tiers["flashLite"]) > 0 && isSafeEnvModelID(tiers["flashLite"][0]) {
			flashLiteTier = tiers["flashLite"][0]
		}
		if len(tiers["flash"]) > 0 && isSafeEnvModelID(tiers["flash"][0]) {
			flashTier = tiers["flash"][0]
		}
		if len(tiers["pro"]) > 0 && isSafeEnvModelID(tiers["pro"][0]) {
			proTier = tiers["pro"][0]
		}
	}
	return modelsCSV, flashLiteTier, flashTier, proTier
}

// SyncAllowedModels updates `models.list` (and keeps defaultModelId/tiers valid) inside
// ~/.gemini/config/config.json while preserving all unrelated settings and keeping the
// existing pre-install backup manifest untouched.
func (m *ConfigManager) SyncAllowedModels(allowed []AllowedModelEntry) (bool, error) {
	norm := normalizeAllowedModels(allowed)
	if len(norm) == 0 {
		return false, nil
	}

	raw, err := os.ReadFile(m.GeminiConfigPath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("read %s for model sync: %w", m.GeminiConfigPath(), err)
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return false, nil
	}
	var cfg map[string]any
	if err := json.Unmarshal(trimmed, &cfg); err != nil || cfg == nil {
		return false, fmt.Errorf("parse %s for model sync: %w", m.GeminiConfigPath(), err)
	}

	newModels := buildAntigravityModelsConfig(norm)
	if existingModels, ok := cfg["models"].(map[string]any); ok && existingModels != nil {
		// Preserve user/broker defaultModelId if it is still in the expanded allowed set,
		// or upgrade a legacy bare base model ID to its preferred expanded effort variant.
		if curDef, ok := existingModels["defaultModelId"].(string); ok && curDef != "" {
			rawList, _ := newModels["list"].([]map[string]any)
			expandedSet := make(map[string]bool, len(rawList))
			for _, item := range rawList {
				if id, ok := item["modelId"].(string); ok && id != "" {
					expandedSet[id] = true
				}
			}
			if expandedSet[curDef] {
				newModels["defaultModelId"] = curDef
			} else {
				for _, entry := range norm {
					if entry.ModelID == curDef {
						upgraded := PickDefaultEffortVariant(entry.ModelID, ResolveModelEffortLevels(entry), entry.Tier)
						if expandedSet[upgraded] {
							newModels["defaultModelId"] = upgraded
						}
						break
					}
				}
			}
		}
	}
	cfg["models"] = newModels

	encoded, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return false, fmt.Errorf("marshal synced config.json: %w", err)
	}
	encoded = append(encoded, '\n')
	if bytes.Equal(raw, encoded) {
		return false, nil
	}

	prevHash := sha256Hex(raw)
	if err := writeConfigFileAtomic(m.GeminiConfigPath(), encoded, 0o600, 0o700); err != nil {
		return false, fmt.Errorf("write synced %s: %w", m.GeminiConfigPath(), err)
	}

	// Keep metadata's WrittenConfigSHA256 in sync ONLY if the user had not edited
	// config.json independently, without ever modifying original-config.json or ExistedBefore.
	if meta, metaErr := m.loadMetadata(); metaErr == nil && meta != nil && meta.WrittenConfigSHA256 == prevHash {
		meta.WrittenConfigSHA256 = sha256Hex(encoded)
		_ = m.saveMetadata(meta)
	}

	return true, nil
}

func (m *ConfigManager) shouldWriteFishConfig() bool {
	if m.effectiveOS() == "windows" {
		return false
	}
	if strings.Contains(strings.ToLower(m.effectiveShell()), "fish") {
		return true
	}
	if info, err := os.Stat(filepath.Join(m.HomeDir, ".config", "fish")); err == nil && info.IsDir() {
		return true
	}
	return false
}

func (m *ConfigManager) targetShellProfilesForInstall() []string {
	if len(m.ShellProfiles) > 0 {
		return append([]string(nil), m.ShellProfiles...)
	}
	zshrc := filepath.Join(m.HomeDir, ".zshrc")
	bashrc := filepath.Join(m.HomeDir, ".bashrc")
	bashProfile := filepath.Join(m.HomeDir, ".bash_profile")

	var targets []string
	if m.effectiveOS() == "darwin" || strings.Contains(strings.ToLower(m.effectiveShell()), "zsh") {
		targets = append(targets, zshrc)
		if info, err := os.Stat(bashrc); err == nil && !info.IsDir() {
			targets = appendUniqueString(targets, bashrc)
		}
	} else {
		targets = append(targets, bashrc)
		if info, err := os.Stat(zshrc); err == nil && !info.IsDir() {
			targets = appendUniqueString(targets, zshrc)
		}
	}
	if info, err := os.Stat(bashProfile); err == nil && !info.IsDir() {
		targets = appendUniqueString(targets, bashProfile)
	}
	return targets
}

func (m *ConfigManager) candidateShellProfilesForRevert(meta *BackupMetadata) []string {
	var list []string
	if len(m.ShellProfiles) > 0 {
		list = append(list, m.ShellProfiles...)
	} else {
		list = append(list,
			filepath.Join(m.HomeDir, ".zshrc"),
			filepath.Join(m.HomeDir, ".bashrc"),
			filepath.Join(m.HomeDir, ".bash_profile"),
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
		// We start from an empty object when the original is not JSON.
		origRest = "{}"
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

func isManagedLocalGateway(obj map[string]any) bool {
	if obj == nil {
		return false
	}
	gw, ok := obj["gateway"].(map[string]any)
	if !ok || gw == nil {
		return false
	}
	apiKey, _ := gw["apiKey"].(string)
	if strings.TrimSpace(apiKey) != LocalBrokerManagedAPIKey {
		return false
	}
	rawURL, _ := gw["url"].(string)
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	if !strings.EqualFold(u.Scheme, "http") && !strings.EqualFold(u.Scheme, "https") {
		return false
	}
	return u.Hostname() == "127.0.0.1"
}

func stripManagedGatewayAndModels(raw []byte) ([]byte, bool, bool, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return raw, false, false, nil
	}
	var obj map[string]any
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return nil, false, false, err
	}
	if !isManagedLocalGateway(obj) {
		return raw, false, false, nil
	}
	stripped, changed, err := stripGatewayAndModels(raw)
	return stripped, changed, true, err
}

func revertGatewayAndModels(currBytes, origBytes []byte, hadOriginal, createdByUs bool) ([]byte, bool, bool, error) {
	trimmed := bytes.TrimSpace(currBytes)
	if len(trimmed) == 0 {
		return currBytes, false, false, nil
	}
	var currObj map[string]any
	if err := json.Unmarshal(trimmed, &currObj); err != nil {
		return nil, false, false, err
	}
	if currObj == nil {
		return currBytes, false, false, nil
	}

	var origObj map[string]any
	if hadOriginal {
		origTrimmed := bytes.TrimSpace(origBytes)
		if len(origTrimmed) > 0 {
			var parsed map[string]any
			if err := json.Unmarshal(origTrimmed, &parsed); err == nil && parsed != nil {
				origObj = parsed
			}
		}
	}

	changed := false
	restoredOrig := false
	if origObj != nil {
		for _, key := range []string{"gateway", "models"} {
			origVal, origHas := origObj[key]
			currVal, currHas := currObj[key]
			if origHas {
				if !currHas || !reflect.DeepEqual(currVal, origVal) {
					currObj[key] = origVal
					changed = true
					restoredOrig = true
				}
			} else if currHas {
				delete(currObj, key)
				changed = true
			}
		}
	} else if createdByUs || isManagedLocalGateway(currObj) {
		for _, key := range []string{"gateway", "models"} {
			if _, currHas := currObj[key]; currHas {
				delete(currObj, key)
				changed = true
			}
		}
	}

	if !changed {
		return currBytes, false, false, nil
	}
	encoded, err := json.MarshalIndent(currObj, "", "  ")
	if err != nil {
		return nil, false, false, err
	}
	encoded = append(encoded, '\n')
	return encoded, restoredOrig, true, nil
}

// writeConfigFileAtomic writes secret-bearing config.json atomically and REFUSES to follow
// symlinks on targetPath or its immediate parent directory so local secrets are never written
// into an external target (such as a Git-tracked dotfiles repository).
func writeConfigFileAtomic(targetPath string, content []byte, fileMode, dirMode os.FileMode) error {
	if parentInfo, err := os.Lstat(filepath.Dir(targetPath)); err == nil && parentInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to write secret-bearing config into symlinked directory %s", filepath.Dir(targetPath))
	}
	if info, err := os.Lstat(targetPath); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to write secret-bearing config through symlink %s", targetPath)
	}
	return writeFileAtomic(targetPath, content, fileMode, dirMode)
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func posixShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func fishShellQuote(s string) string {
	escaped := strings.ReplaceAll(s, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `'`, `\'`)
	return "'" + escaped + "'"
}

func (m *ConfigManager) runDarwinLaunchctl(args ...string) {
	if m.effectiveOS() != "darwin" {
		return
	}
	if m.LaunchctlFn != nil {
		_ = m.LaunchctlFn(args...)
		return
	}
	// Guard real host `launchctl` invocations so non-macOS hosts and temp-dir unit tests
	// never execute launchctl or mutate a developer's live macOS GUI session.
	if runtime.GOOS != "darwin" || len(m.ShellProfiles) > 0 {
		return
	}
	realHome, err := os.UserHomeDir()
	if err != nil || filepath.Clean(m.HomeDir) != filepath.Clean(realHome) {
		return
	}
	if _, err := exec.LookPath("launchctl"); err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = exec.CommandContext(ctx, "launchctl", args...).Run()
}

var darwinManagedOTLPEnvKeys = []string{
	"ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT",
	"ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL",
	"ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS",
}

var darwinStandardOTLPEnvKeys = []string{
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"OTEL_EXPORTER_OTLP_PROTOCOL",
	"OTEL_EXPORTER_OTLP_HEADERS",
}

func (m *ConfigManager) applyDarwinLaunchctlEnv(opts ApplyConfigOptions) {
	localBaseURL := fmt.Sprintf("http://127.0.0.1:%d", opts.Port)
	if opts.NoOtel {
		m.clearDarwinLaunchctlEnv()
		return
	}
	// Never pass the master X-AGY-Local-Secret via launchctl setenv; only the OTLP-scoped derived key.
	otlpKey := deriveOtlpKey(opts.LocalSecret)
	m.runDarwinLaunchctl("setenv", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", localBaseURL+"/agy-otel")
	m.runDarwinLaunchctl("setenv", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")
	m.runDarwinLaunchctl("setenv", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS", LocalSecretHeaderName+"="+otlpKey)
	if opts.ExportStandardOtel {
		m.runDarwinLaunchctl("setenv", "OTEL_EXPORTER_OTLP_ENDPOINT", localBaseURL+"/agy-otel")
		m.runDarwinLaunchctl("setenv", "OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")
		m.runDarwinLaunchctl("setenv", "OTEL_EXPORTER_OTLP_HEADERS", LocalSecretHeaderName+"="+otlpKey)
	} else {
		for _, k := range darwinStandardOTLPEnvKeys {
			m.runDarwinLaunchctl("unsetenv", k)
		}
	}
}

func (m *ConfigManager) clearDarwinLaunchctlEnv() {
	for _, k := range darwinManagedOTLPEnvKeys {
		m.runDarwinLaunchctl("unsetenv", k)
	}
	for _, k := range darwinStandardOTLPEnvKeys {
		m.runDarwinLaunchctl("unsetenv", k)
	}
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
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"OTEL_EXPORTER_OTLP_PROTOCOL",
	"OTEL_EXPORTER_OTLP_HEADERS",
}

func buildWindowsUserEnvChanges(opts ApplyConfigOptions) (map[string]string, []string) {
	localBaseURL := fmt.Sprintf("http://127.0.0.1:%d", opts.Port)
	modelsCSV, flashLiteTier, flashTier, proTier := envModelSettingsForOptions(opts.AllowedModels)
	pairs := map[string]string{
		"AGY_LLM_GATEWAY_URL":             localBaseURL,
		"AGY_LLM_GATEWAY_API_KEY":         LocalBrokerManagedAPIKey,
		"AGY_LLM_GATEWAY_WIRE_PROTOCOL":   "genai",
		"AGY_LLM_GATEWAY_MODELS":          modelsCSV,
		"AGY_LLM_GATEWAY_TIER_FLASH_LITE": flashLiteTier,
		"AGY_LLM_GATEWAY_TIER_FLASH":      flashTier,
		"AGY_LLM_GATEWAY_TIER_PRO":        proTier,
	}
	// Never persist the master X-AGY-Local-Secret in HKCU\Environment; remove any legacy entry.
	deleteKeys := []string{"AGY_LLM_GATEWAY_HEADERS"}
	if !opts.NoOtel {
		otlpKey := deriveOtlpKey(opts.LocalSecret)
		pairs["ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT"] = localBaseURL + "/agy-otel"
		pairs["ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL"] = "http/protobuf"
		pairs["ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"] = LocalSecretHeaderName + "=" + otlpKey
		if opts.ExportStandardOtel {
			pairs["OTEL_EXPORTER_OTLP_ENDPOINT"] = localBaseURL + "/agy-otel"
			pairs["OTEL_EXPORTER_OTLP_PROTOCOL"] = "http/protobuf"
			pairs["OTEL_EXPORTER_OTLP_HEADERS"] = LocalSecretHeaderName + "=" + otlpKey
		} else {
			deleteKeys = append(deleteKeys,
				"OTEL_EXPORTER_OTLP_ENDPOINT",
				"OTEL_EXPORTER_OTLP_PROTOCOL",
				"OTEL_EXPORTER_OTLP_HEADERS",
			)
		}
	} else {
		deleteKeys = append(deleteKeys,
			"ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT",
			"ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL",
			"ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS",
			"OTEL_EXPORTER_OTLP_ENDPOINT",
			"OTEL_EXPORTER_OTLP_PROTOCOL",
			"OTEL_EXPORTER_OTLP_HEADERS",
		)
	}
	return pairs, deleteKeys
}

func applyWindowsUserEnvVars(opts ApplyConfigOptions) {
	if runtime.GOOS != "windows" {
		return
	}
	pairs, deleteKeys := buildWindowsUserEnvChanges(opts)
	_ = syncWindowsUserEnvRegistry(pairs, deleteKeys)
}

func clearWindowsUserEnvVars() {
	if runtime.GOOS != "windows" {
		return
	}
	_ = syncWindowsUserEnvRegistry(nil, windowsManagedEnvNames)
}
