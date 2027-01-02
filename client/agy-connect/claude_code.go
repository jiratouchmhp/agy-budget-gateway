package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"
)

// Claude Code reads its configuration from settings.json (under CLAUDE_CONFIG_DIR when set to
// an absolute path, otherwise ~/.claude/settings.json). We store the derived key in a separate
// 0600 file and point apiKeyHelper at it so no secret ever sits in settings.json.
//
// client/agy-connect-vscode/src/claudeCode.js uses the same files and command shape so users
// can move between the IDE extension and this CLI without drift.

const (
	claudeCodeConfigDirEnv = "CLAUDE_CONFIG_DIR"
	claudeCodeSurface      = "claude-code"
	claudeCodeKeyFile      = "claude-code.key"
	claudeCodeStateFile    = "claude-code.json"
	claudeCodeHelperTTLMS  = "60000"

	claudeTopAPIKeyHelper        = "apiKeyHelper"
	claudeEnvBaseURL             = "ANTHROPIC_BASE_URL"
	claudeEnvHelperTTL           = "CLAUDE_CODE_API_KEY_HELPER_TTL_MS"
	claudeEnvCustomHeaders       = "ANTHROPIC_CUSTOM_HEADERS"
	claudeEnvModel               = "ANTHROPIC_MODEL"
	claudeEnvHaikuModel          = "ANTHROPIC_DEFAULT_HAIKU_MODEL"
	claudeEnvOpusModel           = "ANTHROPIC_DEFAULT_OPUS_MODEL"
	claudeEnvSonnetModel         = "ANTHROPIC_DEFAULT_SONNET_MODEL"
	claudeEnvDisableNonessential = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"

	claudeCodeCustomHeaderValue = AttributionClientSurfaceHeader + ": " + claudeCodeSurface

	ClaudeCodeStatusReady           = "ready"
	ClaudeCodeStatusSkippedConflict = "skipped_conflict"
	ClaudeCodeStatusSkippedInvalid  = "skipped_invalid"
	ClaudeCodeStatusNotConfigured   = "not_configured"

	claudeCodeRemoved    = "Removed AI Enterprise Gateway settings from Claude Code"
	claudeCodeNotRemoved = "Could not remove AI Enterprise Gateway settings from Claude Code"
)

var (
	claudeLoopbackBaseURLRE = regexp.MustCompile(`^http://127\.0\.0\.1:[0-9]+$`)

	claudeAllManagedEnvKeys = []string{
		claudeEnvBaseURL,
		claudeEnvHelperTTL,
		claudeEnvCustomHeaders,
		claudeEnvModel,
		claudeEnvHaikuModel,
		claudeEnvOpusModel,
		claudeEnvSonnetModel,
		claudeEnvDisableNonessential,
	}
)

// BrokerClaudeCodeSettings matches broker claudeCodeSettings returned on
// POST /api/v1/broker/bootstrap/complete, POST /api/v1/broker/token, and GET /api/v1/broker/me/usage.
type BrokerClaudeCodeSettings struct {
	Enabled                    bool    `json:"enabled"`
	DefaultModelID             *string `json:"defaultModelId,omitempty"`
	SmallTaskModelID           *string `json:"smallTaskModelId,omitempty"`
	OpusModelID                *string `json:"opusModelId,omitempty"`
	SonnetModelID              *string `json:"sonnetModelId,omitempty"`
	DisableNonessentialTraffic bool    `json:"disableNonessentialTraffic"`
}

func cloneClaudeCodeSettings(src *BrokerClaudeCodeSettings) *BrokerClaudeCodeSettings {
	if src == nil {
		return nil
	}
	cp := *src
	cp.DefaultModelID = cloneStringPtr(src.DefaultModelID)
	cp.SmallTaskModelID = cloneStringPtr(src.SmallTaskModelID)
	cp.OpusModelID = cloneStringPtr(src.OpusModelID)
	cp.SonnetModelID = cloneStringPtr(src.SonnetModelID)
	return &cp
}

// ClaudeCodeSyncResult summarizes a SyncClaudeCodeConfig call without exposing key material.
type ClaudeCodeSyncResult struct {
	Status       string
	Changed      bool
	SettingsPath string
	Reason       string
}

// ClaudeCodeInspectResult summarizes read-only Claude Code configuration status without key material.
type ClaudeCodeInspectResult struct {
	Status       string
	SettingsPath string
	Reason       string
}

// claudeCodeState tracks the user's pre-existing settings.json and the exact keys we manage.
// Original is nil when settings.json did not exist prior to our first write.
type claudeCodeState struct {
	SettingsPath   string                     `json:"settingsPath"`
	Original       *string                    `json:"original"`
	ManagedEnvKeys []string                   `json:"managedEnvKeys"`
	ManagedTopKeys []string                   `json:"managedTopKeys"`
	PreviousValues map[string]json.RawMessage `json:"previousValues"`
}

// deriveClaudeCodeKey returns the lowercase hex HMAC-SHA256(localSecret, "claude-code") key.
func deriveClaudeCodeKey(localSecret string) string {
	mac := hmac.New(sha256.New, []byte(localSecret))
	mac.Write([]byte(claudeCodeSurface))
	return hex.EncodeToString(mac.Sum(nil))
}

// claudeCodeKeyCommand prints "<hmacHex>.<base64urlNoPad(utf8(cwd))>" using the shared
// POSIX `sh -c` helper and CLM-safe Windows `agy-connect.exe print-key --surface claude-code`.
func claudeCodeKeyCommand(keyPath, goos string) string {
	return derivedKeyCommand(goos, claudeCodeSurface, keyPath)
}

func (m *ConfigManager) ClaudeCodeKeyPath() string {
	return filepath.Join(m.AntigravityConfigDir(), claudeCodeKeyFile)
}

func (m *ConfigManager) ClaudeCodeStatePath() string {
	return filepath.Join(m.AntigravityConfigDir(), claudeCodeStateFile)
}

// claudeCodeSettingsPath returns CLAUDE_CONFIG_DIR/settings.json when CLAUDE_CONFIG_DIR is
// non-empty and absolute, otherwise <home>/.claude/settings.json. Relative paths are ignored.
func (m *ConfigManager) claudeCodeSettingsPath() string {
	getenv := m.EnvLookup
	if getenv == nil {
		getenv = os.Getenv
	}
	dir := getenv(claudeCodeConfigDirEnv)
	if dir == "" || !filepath.IsAbs(dir) {
		dir = filepath.Join(m.HomeDir, ".claude")
	}
	return filepath.Join(dir, "settings.json")
}

func desiredClaudeCodeEnv(port int, settings *BrokerClaudeCodeSettings) map[string]string {
	env := map[string]string{
		claudeEnvBaseURL:       fmt.Sprintf("http://127.0.0.1:%d", port),
		claudeEnvHelperTTL:     claudeCodeHelperTTLMS,
		claudeEnvCustomHeaders: claudeCodeCustomHeaderValue,
	}
	if settings == nil {
		return env
	}
	setOptional := func(key string, value *string) {
		if value == nil {
			return
		}
		if trimmed := strings.TrimSpace(*value); trimmed != "" {
			env[key] = trimmed
		}
	}
	setOptional(claudeEnvModel, settings.DefaultModelID)
	setOptional(claudeEnvHaikuModel, settings.SmallTaskModelID)
	setOptional(claudeEnvOpusModel, settings.OpusModelID)
	setOptional(claudeEnvSonnetModel, settings.SonnetModelID)
	if settings.DisableNonessentialTraffic {
		env[claudeEnvDisableNonessential] = "1"
	}
	return env
}

func isOurClaudeKeyCommand(raw json.RawMessage, keyPath string) bool {
	var cmd string
	if json.Unmarshal(raw, &cmd) != nil || cmd == "" {
		return false
	}
	if cmd == claudeCodeKeyCommand(keyPath, "linux") || cmd == claudeCodeKeyCommand(keyPath, "windows") {
		return true
	}
	// Recognize print-key helper regardless of installation path (e.g. per-user vs Program Files).
	if strings.HasSuffix(cmd, ` print-key --surface `+claudeCodeSurface) &&
		strings.Contains(strings.ToLower(cmd), "agy-connect") {
		return true
	}
	// Recognize legacy v1.9.0 PowerShell helper command during upgrade/removal.
	escapedLegacy := strings.ReplaceAll(keyPath, "'", "''")
	legacyWin := `powershell -NoProfile -NonInteractive -Command "$k=(Get-Content -LiteralPath '` + escapedLegacy + `' -Raw).Trim(); $b=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path)).TrimEnd('=').Replace('+','-').Replace('/','_'); Write-Output ($k+'.'+$b)"`
	return cmd == legacyWin
}

func isOurClaudeLoopbackBaseURL(raw json.RawMessage) bool {
	var u string
	if json.Unmarshal(raw, &u) != nil {
		return false
	}
	return claudeLoopbackBaseURLRE.MatchString(u)
}

func isNonEmptyJSONSetting(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false
	}
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		return strings.TrimSpace(s) != ""
	}
	return true
}

func hasOurClaudeSurfaceHeader(raw json.RawMessage) bool {
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return false
	}
	return strings.Contains(s, claudeCodeCustomHeaderValue)
}

func jsonRawValuesEqual(a, b json.RawMessage) bool {
	var va, vb any
	if json.Unmarshal(a, &va) != nil || json.Unmarshal(b, &vb) != nil {
		return bytes.Equal(bytes.TrimSpace(a), bytes.TrimSpace(b))
	}
	return reflect.DeepEqual(va, vb)
}

func checkClaudeCodeConflict(doc *claudeCodeSettingsDoc, state *claudeCodeState, keyPath string) string {
	helperIsOurs := false
	if raw, ok := doc.top.get(claudeTopAPIKeyHelper); ok {
		helperIsOurs = isOurClaudeKeyCommand(raw, keyPath)
		if isNonEmptyJSONSetting(raw) && !helperIsOurs {
			return "apiKeyHelper is already set by another configuration"
		}
	}

	if raw, ok := doc.env.get(claudeEnvBaseURL); ok && isNonEmptyJSONSetting(raw) {
		if !isOurClaudeLoopbackBaseURL(raw) {
			return "ANTHROPIC_BASE_URL is already set to another address"
		}
		managedBase := state != nil && slices.Contains(state.ManagedEnvKeys, claudeEnvBaseURL)
		recoveredBase := state == nil && helperIsOurs
		if !managedBase && !recoveredBase {
			return "ANTHROPIC_BASE_URL is already set by another configuration"
		}
	}

	if raw, ok := doc.env.get(claudeEnvCustomHeaders); ok && isNonEmptyJSONSetting(raw) && !hasOurClaudeSurfaceHeader(raw) {
		var savedPrev json.RawMessage
		hasPrev := false
		if state != nil {
			savedPrev, hasPrev = lookupPreviousEnvValue(state.PreviousValues, claudeEnvCustomHeaders)
		}
		if !hasPrev || !jsonRawValuesEqual(raw, savedPrev) {
			return "ANTHROPIC_CUSTOM_HEADERS is already set by another configuration"
		}
	}

	return ""
}

func stripClaudeCodeWithoutState(current *claudeCodeSettingsDoc) *claudeCodeSettingsDoc {
	next := current.clone()
	next.top.delete(claudeTopAPIKeyHelper)
	if next.hasEnv {
		rawSurface, hasSurface := next.env.get(claudeEnvCustomHeaders)
		hadSurface := hasSurface && hasOurClaudeSurfaceHeader(rawSurface)
		if rawBase, ok := next.env.get(claudeEnvBaseURL); ok && isOurClaudeLoopbackBaseURL(rawBase) {
			next.env.delete(claudeEnvBaseURL)
		}
		if rawTTL, ok := next.env.get(claudeEnvHelperTTL); ok {
			var ttl string
			if json.Unmarshal(rawTTL, &ttl) == nil && ttl == claudeCodeHelperTTLMS {
				next.env.delete(claudeEnvHelperTTL)
			}
		}
		if hadSurface {
			for _, k := range claudeAllManagedEnvKeys {
				if k == claudeEnvBaseURL {
					if rawBase, ok := next.env.get(k); !ok || !isOurClaudeLoopbackBaseURL(rawBase) {
						continue
					}
				}
				next.env.delete(k)
			}
		}
		next.dropEmptyEnvIfCreated(false)
	}
	return next
}

// SyncClaudeCodeConfig writes or updates Claude Code settings when settings.Enabled is true,
// or removes managed entries when settings is nil or disabled. Conflicts and invalid JSON files
// are skipped without modifying settings.json, claude-code.key, or claude-code.json.
func (m *ConfigManager) SyncClaudeCodeConfig(port int, localSecret string, settings *BrokerClaudeCodeSettings) (ClaudeCodeSyncResult, error) {
	if settings == nil || !settings.Enabled || port <= 0 || localSecret == "" {
		path := m.claudeCodeSettingsPath()
		if state, err := m.loadClaudeCodeState(); err == nil && state != nil {
			path = state.SettingsPath
		}
		removed, err := m.RemoveClaudeCodeConfig()
		return ClaudeCodeSyncResult{
			Status:       ClaudeCodeStatusNotConfigured,
			Changed:      removed,
			SettingsPath: path,
		}, err
	}

	state, err := m.loadClaudeCodeState()
	if err != nil {
		return ClaudeCodeSyncResult{}, err
	}
	path := m.claudeCodeSettingsPath()
	if state != nil {
		path = state.SettingsPath
	}

	text, err := readTextFile(path)
	if err != nil {
		return ClaudeCodeSyncResult{Status: ClaudeCodeStatusSkippedInvalid, SettingsPath: path, Reason: err.Error()}, err
	}
	current, err := parseClaudeCodeSettings(text)
	if err != nil {
		return ClaudeCodeSyncResult{
			Status:       ClaudeCodeStatusSkippedInvalid,
			SettingsPath: path,
			Reason:       err.Error(),
		}, nil
	}

	keyPath := m.ClaudeCodeKeyPath()
	if conflict := checkClaudeCodeConflict(current, state, keyPath); conflict != "" {
		return ClaudeCodeSyncResult{
			Status:       ClaudeCodeStatusSkippedConflict,
			SettingsPath: path,
			Reason:       conflict,
		}, nil
	}

	next := current.clone()
	prevValues := clonePreviousValues(state)
	prevManagedEnv := map[string]bool{}
	prevManagedTop := map[string]bool{}
	if state != nil {
		for _, k := range state.ManagedEnvKeys {
			prevManagedEnv[k] = true
		}
		for _, k := range state.ManagedTopKeys {
			prevManagedTop[k] = true
		}
	}

	original := text
	recovered := false
	if state == nil {
		// If the state file was deleted while our entry remained, reconstruct the original
		// document without our managed keys so a later removal can still clean up cleanly.
		if rawHelper, ok := current.top.get(claudeTopAPIKeyHelper); ok && isOurClaudeKeyCommand(rawHelper, keyPath) {
			recovered = true
			stripped := stripClaudeCodeWithoutState(current)
			for _, k := range claudeAllManagedEnvKeys {
				prevManagedEnv[k] = false
			}
			original = stripped.textOrNil()
		}
	} else {
		original = state.Original
	}

	desiredEnv := desiredClaudeCodeEnv(port, settings)
	var nextManagedEnv []string

	// Restore or remove previously managed optional env keys that are no longer desired.
	for _, k := range claudeAllManagedEnvKeys {
		if _, want := desiredEnv[k]; want {
			continue
		}
		if !prevManagedEnv[k] {
			continue
		}
		if prevRaw, hadPrev := lookupPreviousEnvValue(prevValues, k); hadPrev {
			next.env.set(k, prevRaw)
			deletePreviousEnvValue(prevValues, k)
		} else {
			next.env.delete(k)
		}
	}

	// Apply desired managed env keys in deterministic order, preserving any prior user value once.
	for _, k := range claudeAllManagedEnvKeys {
		val, want := desiredEnv[k]
		if !want {
			continue
		}
		if !prevManagedEnv[k] && !recovered {
			if existing, exists := current.env.get(k); exists {
				if _, alreadySaved := lookupPreviousEnvValue(prevValues, k); !alreadySaved {
					prevValues["env."+k] = slices.Clone(existing)
				}
			}
		}
		next.env.set(k, plainJSON(val))
		next.hasEnv = true
		nextManagedEnv = append(nextManagedEnv, k)
	}

	// Apply top-level apiKeyHelper.
	helperCmd := claudeCodeKeyCommand(keyPath, m.effectiveOS())
	if !prevManagedTop[claudeTopAPIKeyHelper] {
		if existing, exists := current.top.get(claudeTopAPIKeyHelper); exists && !isOurClaudeKeyCommand(existing, keyPath) {
			if _, alreadySaved := lookupPreviousTopValue(prevValues, claudeTopAPIKeyHelper); !alreadySaved {
				prevValues[claudeTopAPIKeyHelper] = slices.Clone(existing)
			}
		}
	}
	next.top.set(claudeTopAPIKeyHelper, plainJSON(helperCmd))
	nextManagedTop := []string{claudeTopAPIKeyHelper}

	// Write settings.json BEFORE the key and state files so a write failure never falsely marks Claude Code ready.
	changed := text == nil || !next.equals(current)
	if changed {
		if err := writeCopilotProviders(path, next.render()); err != nil {
			return ClaudeCodeSyncResult{}, err
		}
	}

	keyContent := deriveClaudeCodeKey(localSecret) + "\n"
	if saved, _ := readTextFile(keyPath); saved == nil || *saved != keyContent {
		if err := writeFileAtomic(keyPath, []byte(keyContent), 0o600, 0o700); err != nil {
			return ClaudeCodeSyncResult{}, err
		}
	}

	if nextManagedEnv == nil {
		nextManagedEnv = []string{}
	}
	if prevValues == nil {
		prevValues = map[string]json.RawMessage{}
	}
	newState := claudeCodeState{
		SettingsPath:   path,
		Original:       original,
		ManagedEnvKeys: nextManagedEnv,
		ManagedTopKeys: nextManagedTop,
		PreviousValues: prevValues,
	}
	stateContent := string(append(plainJSON(newState), '\n'))
	statePath := m.ClaudeCodeStatePath()
	if saved, _ := readTextFile(statePath); saved == nil || *saved != stateContent {
		if err := writeFileAtomic(statePath, []byte(stateContent), 0o600, 0o700); err != nil {
			return ClaudeCodeSyncResult{}, err
		}
	}

	return ClaudeCodeSyncResult{
		Status:       ClaudeCodeStatusReady,
		Changed:      changed,
		SettingsPath: path,
	}, nil
}

// RemoveClaudeCodeConfig deletes claude-code.key and claude-code.json and restores settings.json
// byte-for-byte when no unrelated edits remain, removes an empty settings.json (and empty default
// non-symlink ~/.claude directory) when we created it, or selectively removes managed keys and
// restores previousValues when the user edited settings.json in the meantime.
func (m *ConfigManager) RemoveClaudeCodeConfig() (bool, error) {
	keyErr := removeIfThere(m.ClaudeCodeKeyPath())
	state, err := m.loadClaudeCodeState()
	if err != nil {
		return false, errors.Join(keyErr, err)
	}
	removed := false
	if state != nil {
		if removed, err = m.restoreClaudeCodeSettings(state); err != nil {
			return false, errors.Join(keyErr, err)
		}
	} else {
		if removed, err = m.stripClaudeCodeSettingsWithoutState(); err != nil {
			return false, errors.Join(keyErr, err, removeIfThere(m.ClaudeCodeStatePath()))
		}
	}
	return removed, errors.Join(keyErr, removeIfThere(m.ClaudeCodeStatePath()))
}

func (m *ConfigManager) removeClaudeSettingsFileAndDefaultDir(path string) error {
	if err := removeIfThere(followLink(path)); err != nil {
		return err
	}
	// Only remove the default ~/.claude directory when it is a real empty directory (not a symlink).
	defaultDir := filepath.Join(m.HomeDir, ".claude")
	if info, err := os.Lstat(defaultDir); err == nil && info.IsDir() && filepath.Clean(filepath.Dir(path)) == filepath.Clean(defaultDir) {
		_ = os.Remove(defaultDir)
	}
	return nil
}

func (m *ConfigManager) stripClaudeCodeSettingsWithoutState() (bool, error) {
	path := m.claudeCodeSettingsPath()
	text, err := readTextFile(path)
	if err != nil || text == nil {
		return false, err
	}
	current, err := parseClaudeCodeSettings(text)
	if err != nil {
		return false, nil // Leave unreadable user edits untouched.
	}
	rawHelper, ok := current.top.get(claudeTopAPIKeyHelper)
	if !ok || !isOurClaudeKeyCommand(rawHelper, m.ClaudeCodeKeyPath()) {
		return false, nil
	}
	next := stripClaudeCodeWithoutState(current)
	if next.isEmpty() {
		if err := m.removeClaudeSettingsFileAndDefaultDir(path); err != nil {
			return false, err
		}
		return true, nil
	}
	if err := writeCopilotProviders(path, next.render()); err != nil {
		return false, err
	}
	return true, nil
}

func (m *ConfigManager) restoreClaudeCodeSettings(state *claudeCodeState) (bool, error) {
	path := state.SettingsPath
	text, err := readTextFile(path)
	if err != nil || text == nil {
		return false, err
	}
	current, err := parseClaudeCodeSettings(text)
	if err != nil {
		return false, nil // Leave unreadable user edits untouched.
	}

	keyPath := m.ClaudeCodeKeyPath()
	rest := current.clone()
	rawHelper, hasHelper := current.top.get(claudeTopAPIKeyHelper)
	helperIsOurs := hasHelper && isOurClaudeKeyCommand(rawHelper, keyPath)
	rawBase, hasBase := current.env.get(claudeEnvBaseURL)
	baseURLIsOurs := current.hasEnv && hasBase && isOurClaudeLoopbackBaseURL(rawBase)
	rawSurface, hasSurface := current.env.get(claudeEnvCustomHeaders)
	surfaceIsOurs := current.hasEnv && hasSurface && hasOurClaudeSurfaceHeader(rawSurface)
	stillOurs := helperIsOurs || (!hasHelper && (baseURLIsOurs || surfaceIsOurs))
	hadOurs := false

	for _, k := range state.ManagedTopKeys {
		if _, exists := rest.top.get(k); !exists {
			continue
		}
		if k == claudeTopAPIKeyHelper && !helperIsOurs {
			continue // User replaced apiKeyHelper with their own command.
		}
		if k != claudeTopAPIKeyHelper && !stillOurs {
			continue
		}
		hadOurs = true
		if prevRaw, hadPrev := lookupPreviousTopValue(state.PreviousValues, k); hadPrev {
			rest.top.set(k, prevRaw)
		} else {
			rest.top.delete(k)
		}
	}

	if current.hasEnv {
		for _, k := range state.ManagedEnvKeys {
			if _, exists := rest.env.get(k); !exists {
				continue
			}
			if k == claudeEnvBaseURL && !(baseURLIsOurs && stillOurs) {
				continue // User replaced apiKeyHelper or ANTHROPIC_BASE_URL with their own setting.
			}
			if k == claudeEnvCustomHeaders && !surfaceIsOurs {
				continue // User replaced ANTHROPIC_CUSTOM_HEADERS with their own headers.
			}
			if k != claudeEnvBaseURL && k != claudeEnvCustomHeaders && !stillOurs {
				continue
			}
			hadOurs = true
			if prevRaw, hadPrev := lookupPreviousEnvValue(state.PreviousValues, k); hadPrev {
				rest.env.set(k, prevRaw)
			} else {
				rest.env.delete(k)
			}
		}
	}

	if !hadOurs {
		return false, nil
	}

	before, beforeErr := parseClaudeCodeSettings(state.Original)
	originalHadEnv := state.Original != nil && beforeErr == nil && before.hasEnv
	rest.dropEmptyEnvIfCreated(originalHadEnv)

	if state.Original != nil {
		if beforeErr == nil && rest.equals(before) {
			if *text == *state.Original {
				return false, nil
			}
			return true, writeCopilotProviders(path, []byte(*state.Original))
		}
		return true, writeCopilotProviders(path, rest.render())
	}

	if rest.isEmpty() {
		if err := m.removeClaudeSettingsFileAndDefaultDir(path); err != nil {
			return false, err
		}
		return true, nil
	}
	return true, writeCopilotProviders(path, rest.render())
}

// InspectClaudeCodeConfig returns the read-only Claude Code configuration status.
// It never writes to disk and never returns key bytes.
func (m *ConfigManager) InspectClaudeCodeConfig() ClaudeCodeInspectResult {
	state, _ := m.loadClaudeCodeState()
	path := m.claudeCodeSettingsPath()
	if state != nil {
		path = state.SettingsPath
	}

	text, err := readTextFile(path)
	if err != nil {
		return ClaudeCodeInspectResult{
			Status:       ClaudeCodeStatusSkippedInvalid,
			SettingsPath: path,
			Reason:       err.Error(),
		}
	}
	if text == nil {
		return ClaudeCodeInspectResult{
			Status:       ClaudeCodeStatusNotConfigured,
			SettingsPath: path,
		}
	}

	current, err := parseClaudeCodeSettings(text)
	if err != nil {
		return ClaudeCodeInspectResult{
			Status:       ClaudeCodeStatusSkippedInvalid,
			SettingsPath: path,
			Reason:       err.Error(),
		}
	}

	keyPath := m.ClaudeCodeKeyPath()
	if conflict := checkClaudeCodeConflict(current, state, keyPath); conflict != "" {
		return ClaudeCodeInspectResult{
			Status:       ClaudeCodeStatusSkippedConflict,
			SettingsPath: path,
			Reason:       conflict,
		}
	}

	rawHelper, hasHelper := current.top.get(claudeTopAPIKeyHelper)
	rawBase, hasBase := current.env.get(claudeEnvBaseURL)
	_, keyStatErr := os.Stat(keyPath)
	if hasHelper && isOurClaudeKeyCommand(rawHelper, keyPath) &&
		hasBase && isOurClaudeLoopbackBaseURL(rawBase) &&
		keyStatErr == nil {
		return ClaudeCodeInspectResult{
			Status:       ClaudeCodeStatusReady,
			SettingsPath: path,
		}
	}

	return ClaudeCodeInspectResult{
		Status:       ClaudeCodeStatusNotConfigured,
		SettingsPath: path,
	}
}

func describeClaudeCodeStatus(info ClaudeCodeInspectResult) string {
	switch info.Status {
	case ClaudeCodeStatusReady:
		return fmt.Sprintf("Ready (%s)", info.SettingsPath)
	case ClaudeCodeStatusSkippedConflict:
		return fmt.Sprintf("Config skipped (%s: %s)", info.SettingsPath, info.Reason)
	case ClaudeCodeStatusSkippedInvalid:
		return fmt.Sprintf("Config skipped (%s: %s)", info.SettingsPath, info.Reason)
	default:
		if info.Reason != "" {
			return fmt.Sprintf("Not configured (%s)", info.Reason)
		}
		return "Not configured (the running service adds it when your admin enables Claude Code)"
	}
}

func (m *ConfigManager) loadClaudeCodeState() (*claudeCodeState, error) {
	text, err := readTextFile(m.ClaudeCodeStatePath())
	if err != nil || text == nil {
		return nil, err
	}
	var state claudeCodeState
	if json.Unmarshal([]byte(*text), &state) != nil || !filepath.IsAbs(state.SettingsPath) {
		return nil, nil
	}
	if state.ManagedEnvKeys == nil {
		state.ManagedEnvKeys = []string{}
	}
	if state.ManagedTopKeys == nil {
		state.ManagedTopKeys = []string{}
	}
	if state.PreviousValues == nil {
		state.PreviousValues = map[string]json.RawMessage{}
	}
	return &state, nil
}

func clonePreviousValues(state *claudeCodeState) map[string]json.RawMessage {
	out := map[string]json.RawMessage{}
	if state == nil {
		return out
	}
	for k, v := range state.PreviousValues {
		out[k] = slices.Clone(v)
	}
	return out
}

func lookupPreviousEnvValue(prev map[string]json.RawMessage, envKey string) (json.RawMessage, bool) {
	if len(prev) == 0 {
		return nil, false
	}
	if v, ok := prev["env."+envKey]; ok {
		return slices.Clone(v), true
	}
	if rawEnv, ok := prev["env"]; ok {
		var nested map[string]json.RawMessage
		if json.Unmarshal(rawEnv, &nested) == nil {
			if v, ok := nested[envKey]; ok {
				return slices.Clone(v), true
			}
		}
	}
	if v, ok := prev[envKey]; ok {
		return slices.Clone(v), true
	}
	return nil, false
}

func deletePreviousEnvValue(prev map[string]json.RawMessage, envKey string) {
	if len(prev) == 0 {
		return
	}
	delete(prev, "env."+envKey)
	delete(prev, envKey)
	if rawEnv, ok := prev["env"]; ok {
		var nested map[string]json.RawMessage
		if json.Unmarshal(rawEnv, &nested) == nil {
			if _, exists := nested[envKey]; exists {
				delete(nested, envKey)
				if len(nested) == 0 {
					delete(prev, "env")
				} else {
					prev["env"] = plainJSON(nested)
				}
			}
		}
	}
}

func lookupPreviousTopValue(prev map[string]json.RawMessage, topKey string) (json.RawMessage, bool) {
	if len(prev) == 0 {
		return nil, false
	}
	if v, ok := prev[topKey]; ok {
		return slices.Clone(v), true
	}
	if rawTop, ok := prev["top"]; ok {
		var nested map[string]json.RawMessage
		if json.Unmarshal(rawTop, &nested) == nil {
			if v, ok := nested[topKey]; ok {
				return slices.Clone(v), true
			}
		}
	}
	return nil, false
}

// orderedJSONObject preserves key insertion order and exact raw JSON bytes for untouched entries.
type orderedJSONObject struct {
	keys   []string
	values map[string]json.RawMessage
}

func newOrderedJSONObject() orderedJSONObject {
	return orderedJSONObject{values: map[string]json.RawMessage{}}
}

func (o *orderedJSONObject) clone() orderedJSONObject {
	cp := orderedJSONObject{
		keys:   slices.Clone(o.keys),
		values: make(map[string]json.RawMessage, len(o.values)),
	}
	for k, v := range o.values {
		cp.values[k] = slices.Clone(v)
	}
	return cp
}

func (o *orderedJSONObject) get(key string) (json.RawMessage, bool) {
	v, ok := o.values[key]
	return v, ok
}

func (o *orderedJSONObject) set(key string, val json.RawMessage) {
	if _, exists := o.values[key]; !exists {
		o.keys = append(o.keys, key)
	}
	o.values[key] = slices.Clone(val)
}

func (o *orderedJSONObject) delete(key string) {
	if _, exists := o.values[key]; !exists {
		return
	}
	delete(o.values, key)
	o.keys = slices.DeleteFunc(o.keys, func(k string) bool { return k == key })
}

func (o *orderedJSONObject) len() int {
	return len(o.keys)
}

func parseOrderedJSONObject(raw []byte) (orderedJSONObject, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	start, err := decoder.Token()
	if err != nil || start != json.Delim('{') {
		return orderedJSONObject{}, errors.New("this is not a JSON object")
	}
	obj := newOrderedJSONObject()
	for decoder.More() {
		tok, err := decoder.Token()
		if err != nil {
			return orderedJSONObject{}, err
		}
		key, _ := tok.(string)
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return orderedJSONObject{}, err
		}
		obj.set(key, value)
	}
	return obj, nil
}

func (o *orderedJSONObject) writeCompact(buf *bytes.Buffer) {
	buf.WriteByte('{')
	for i, k := range o.keys {
		if i > 0 {
			buf.WriteByte(',')
		}
		buf.Write(plainJSON(k))
		buf.WriteByte(':')
		buf.Write(o.values[k])
	}
	buf.WriteByte('}')
}

type claudeCodeSettingsDoc struct {
	top    orderedJSONObject
	env    orderedJSONObject
	hasEnv bool
}

func parseClaudeCodeSettings(text *string) (*claudeCodeSettingsDoc, error) {
	raw := []byte("{}")
	if text != nil && strings.TrimSpace(*text) != "" {
		raw = []byte(*text)
	}
	if !json.Valid(raw) || !utf8.Valid(raw) {
		return nil, errors.New("this is not valid JSON")
	}
	top, err := parseOrderedJSONObject(raw)
	if err != nil {
		return nil, err
	}
	doc := &claudeCodeSettingsDoc{
		top: top,
		env: newOrderedJSONObject(),
	}
	if rawEnv, ok := top.get("env"); ok {
		doc.hasEnv = true
		envObj, err := parseOrderedJSONObject(bytes.TrimSpace(rawEnv))
		if err != nil {
			return nil, errors.New("env is not a JSON object")
		}
		doc.env = envObj
	}
	return doc, nil
}

func (d *claudeCodeSettingsDoc) clone() *claudeCodeSettingsDoc {
	return &claudeCodeSettingsDoc{
		top:    d.top.clone(),
		env:    d.env.clone(),
		hasEnv: d.hasEnv,
	}
}

func (d *claudeCodeSettingsDoc) dropEmptyEnvIfCreated(keepEmpty bool) {
	if d.env.len() == 0 && !keepEmpty {
		d.hasEnv = false
		d.top.delete("env")
	}
}

func (d *claudeCodeSettingsDoc) isEmpty() bool {
	if d.top.len() == 0 && !d.hasEnv {
		return true
	}
	if d.top.len() == 1 {
		if _, onlyEnv := d.top.get("env"); onlyEnv && d.env.len() == 0 && !d.hasEnv {
			return true
		}
	}
	return false
}

func (d *claudeCodeSettingsDoc) render() []byte {
	topCopy := d.top.clone()
	if d.hasEnv {
		var envBuf bytes.Buffer
		d.env.writeCompact(&envBuf)
		topCopy.set("env", envBuf.Bytes())
	} else {
		topCopy.delete("env")
	}
	var raw, pretty bytes.Buffer
	topCopy.writeCompact(&raw)
	_ = json.Indent(&pretty, raw.Bytes(), "", "  ")
	pretty.WriteByte('\n')
	return pretty.Bytes()
}

func (d *claudeCodeSettingsDoc) equals(other *claudeCodeSettingsDoc) bool {
	var a, b any
	_ = json.Unmarshal(d.render(), &a)
	_ = json.Unmarshal(other.render(), &b)
	return reflect.DeepEqual(a, b)
}

func (d *claudeCodeSettingsDoc) textOrNil() *string {
	if d.isEmpty() {
		return nil
	}
	s := string(d.render())
	return &s
}

func hasVSCodeRoutingFile(cfgMgr *ConfigManager) bool {
	if cfgMgr == nil {
		return false
	}
	_, err := os.Stat(filepath.Join(cfgMgr.AntigravityConfigDir(), "vscode-routing.json"))
	return err == nil
}

// isDaemonSessionOwner reports whether this running daemon still owns local routing files
// and has not been superseded by sign-out, revert, another device, or the IDE extension.
func isDaemonSessionOwner(cfgMgr *ConfigManager, tokens *TokenManager) bool {
	if cfgMgr == nil || tokens == nil || tokens.store == nil {
		return false
	}
	if hasVSCodeRoutingFile(cfgMgr) {
		return false
	}
	deviceID, _, _, localSecret, _ := tokens.SnapshotMetadata()
	if deviceID == "" || localSecret == "" {
		return false
	}
	_, configSecret, err := readLocalGatewayConfig(cfgMgr.GeminiConfigPath())
	if err != nil || configSecret == "" || configSecret != localSecret {
		return false
	}
	saved, err := tokens.store.Load()
	return err == nil && saved != nil && saved.DeviceID == deviceID
}

// isClaudeCodeOwnedByAnotherSession returns true when the IDE extension or another enrolled
// local session currently owns config.json, so logout avoids removing its Claude Code key.
func isClaudeCodeOwnedByAnotherSession(cfgMgr *ConfigManager, creds *StoredCredentials) bool {
	if cfgMgr == nil {
		return false
	}
	if hasVSCodeRoutingFile(cfgMgr) {
		return true
	}
	if creds != nil && strings.TrimSpace(creds.LocalSecret) != "" {
		_, configSecret, err := readLocalGatewayConfig(cfgMgr.GeminiConfigPath())
		if err == nil && configSecret != "" && configSecret != strings.TrimSpace(creds.LocalSecret) {
			return true
		}
	}
	return false
}

// claudeCodeSync coordinates safe, serialized Claude Code settings updates while serve runs.
type claudeCodeSync struct {
	mu       sync.Mutex
	cfgMgr   *ConfigManager
	tokens   *TokenManager
	port     int
	log      io.Writer
	reported string
}

func newClaudeCodeSync(cfgMgr *ConfigManager, tokens *TokenManager, port int, log io.Writer) *claudeCodeSync {
	if log == nil {
		log = io.Discard
	}
	return &claudeCodeSync{
		cfgMgr: cfgMgr,
		tokens: tokens,
		port:   port,
		log:    log,
	}
}

func (s *claudeCodeSync) sync(settings *BrokerClaudeCodeSettings) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !isDaemonSessionOwner(s.cfgMgr, s.tokens) {
		return
	}
	if settings == nil {
		settings = s.tokens.ClaudeCodeSettingsSnapshot()
	}
	_, _, _, localSecret, _ := s.tokens.SnapshotMetadata()
	res, err := s.cfgMgr.SyncClaudeCodeConfig(s.port, localSecret, settings)
	if err != nil {
		s.report("could not update settings", fmt.Sprintf("%s: %v", res.SettingsPath, err))
		return
	}
	switch res.Status {
	case ClaudeCodeStatusSkippedConflict, ClaudeCodeStatusSkippedInvalid:
		s.report("config skipped", fmt.Sprintf("%s: %s", res.SettingsPath, res.Reason))
	default:
		s.reported = ""
	}
}

func (s *claudeCodeSync) report(problem, detail string) {
	key := problem + ":" + detail
	if s.reported == key {
		return
	}
	s.reported = key
	fmt.Fprintf(s.log, "[WARN] Claude Code: %s (%s)\n", problem, detail)
}
