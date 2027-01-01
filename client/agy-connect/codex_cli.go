package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"
)

// OpenAI Codex (CLI, VS Code extension, and Desktop app) reads config.toml from CODEX_HOME
// when set to an absolute path, otherwise ~/.codex/config.toml. We store the derived key in
// a separate 0600 file and point [model_providers.company_gateway.auth] at it so no secret
// ever sits in config.toml.
//
// client/agy-connect-vscode/src/codexCli.js uses the same files, markers, and TOML layout so
// users can switch between the IDE extension and this CLI without drift.

const (
	codexHomeEnv       = "CODEX_HOME"
	codexSurface       = "codex"
	codexCLISurface    = "codex-cli"
	codexVSCodeSurface = "codex-vscode"
	codexKeyFile       = "codex.key"
	codexCatalogFile   = "codex-models.json"
	codexStateFile     = "codex.json"

	codexProviderID   = "company_gateway"
	codexProviderName = "AI Enterprise Gateway"

	codexRootBegin     = "# BEGIN AI ENTERPRISE GATEWAY ROOT (managed)"
	codexRootEnd       = "# END AI ENTERPRISE GATEWAY ROOT (managed)"
	codexProviderBegin = "# BEGIN AI ENTERPRISE GATEWAY PROVIDER (managed)"
	codexProviderEnd   = "# END AI ENTERPRISE GATEWAY PROVIDER (managed)"
	codexPrevPrefix    = "# agy-managed-prev: "

	codexRootModelProvider   = "model_provider"
	codexRootModel           = "model"
	codexRootReasoningEffort = "model_reasoning_effort"
	codexRootModelCatalog    = "model_catalog_json"

	codexAuthTimeoutMS         = 5000
	codexAuthRefreshIntervalMS = 60000

	codexModelDescription = "Company-approved model routed via AI Enterprise Gateway"

	CodexStatusReady           = "ready"
	CodexStatusSkippedConflict = "skipped_conflict"
	CodexStatusSkippedInvalid  = "skipped_invalid"
	CodexStatusNotConfigured   = "not_configured"

	codexRemoved    = "Removed AI Enterprise Gateway settings from Codex"
	codexNotRemoved = "Could not remove AI Enterprise Gateway settings from Codex"

	codexPOSIXAuthScript         = `printf '%s.%s\n' "$(cat "$1")" "$(printf '%s' "$(pwd)" | base64 | tr '+/' '-_' | tr -d '=\n')"`
	codexWindowsAuthScriptPrefix = `$k=(Get-Content -LiteralPath '`
	codexWindowsAuthScriptSuffix = `' -Raw).Trim(); $b=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path)).TrimEnd('=').Replace('+','-').Replace('/','_'); Write-Output ($k+'.'+$b)`
)

var (
	codexAllManagedRootKeys = []string{
		codexRootModelProvider,
		codexRootModel,
		codexRootReasoningEffort,
		codexRootModelCatalog,
	}

	codexEffortDescriptions = map[string]string{
		"low":    "Fast responses with lighter reasoning",
		"medium": "Balanced speed and reasoning depth",
		"high":   "Deeper reasoning for complex tasks",
		"xhigh":  "Maximum reasoning depth for the hardest tasks",
	}

	codexDefaultReasoningEfforts = []string{"low", "medium", "high"}

	errCodexDisabled = errors.New("codex is disabled")
)

// BrokerCodexSettings matches broker codexSettings returned on
// POST /api/v1/broker/bootstrap/complete, POST /api/v1/broker/token, and GET /api/v1/broker/me/usage.
type BrokerCodexSettings struct {
	Enabled         bool    `json:"enabled"`
	DefaultModelID  *string `json:"defaultModelId,omitempty"`
	ReasoningEffort *string `json:"reasoningEffort,omitempty"`
}

func cloneCodexSettings(src *BrokerCodexSettings) *BrokerCodexSettings {
	if src == nil {
		return nil
	}
	cp := *src
	cp.DefaultModelID = cloneStringPtr(src.DefaultModelID)
	cp.ReasoningEffort = cloneStringPtr(src.ReasoningEffort)
	return &cp
}

func normalizeCodexReasoningEffort(raw *string) string {
	if raw == nil {
		return ""
	}
	trimmed := strings.ToLower(strings.TrimSpace(*raw))
	if _, ok := codexEffortDescriptions[trimmed]; ok {
		return trimmed
	}
	return ""
}

// CodexModelInput describes a model passed into SyncCodexConfig to populate codex-models.json.
type CodexModelInput struct {
	ID              string
	Name            string
	DisplayName     string
	Description     string
	ContextWindow   int64
	MaxInputTokens  int64
	MaxOutputTokens int64
	EffortLevels    []string
	DefaultEffort   string
}

type codexReasoningLevel struct {
	Effort      string `json:"effort"`
	Description string `json:"description"`
}

type codexCatalogModel struct {
	Slug                     string                `json:"slug"`
	DisplayName              string                `json:"display_name"`
	Description              string                `json:"description"`
	ContextWindow            int64                 `json:"context_window"`
	DefaultReasoningLevel    string                `json:"default_reasoning_level,omitempty"`
	SupportedReasoningLevels []codexReasoningLevel `json:"supported_reasoning_levels,omitempty"`
}

type codexModelCatalog struct {
	Models []codexCatalogModel `json:"models"`
}

// CodexSyncResult summarizes a SyncCodexConfig call without exposing key material.
type CodexSyncResult struct {
	Status     string
	Changed    bool
	ConfigPath string
	Reason     string
}

// CodexInspectResult summarizes read-only Codex configuration status without key material.
type CodexInspectResult struct {
	Status     string
	ConfigPath string
	Reason     string
}

type codexCommentedLine struct {
	Key          string `json:"key"`
	OriginalLine string `json:"originalLine"`
}

// codexState tracks the user's pre-existing config.toml and our managed root keys.
// Original is nil when config.toml did not exist prior to our first write.
type codexState struct {
	ConfigPath      string               `json:"configPath"`
	CatalogPath     *string              `json:"catalogPath"`
	Original        *string              `json:"original"`
	ManagedRootKeys []string             `json:"managedRootKeys"`
	CommentedLines  []codexCommentedLine `json:"commentedLines"`
}

// deriveCodexKey returns the lowercase hex HMAC-SHA256(localSecret, "codex") key.
func deriveCodexKey(localSecret string) string {
	mac := hmac.New(sha256.New, []byte(localSecret))
	mac.Write([]byte(codexSurface))
	return hex.EncodeToString(mac.Sum(nil))
}

func (m *ConfigManager) CodexKeyPath() string {
	return filepath.Join(m.AntigravityConfigDir(), codexKeyFile)
}

func (m *ConfigManager) CodexCatalogPath() string {
	return filepath.Join(m.AntigravityConfigDir(), codexCatalogFile)
}

func (m *ConfigManager) CodexStatePath() string {
	return filepath.Join(m.AntigravityConfigDir(), codexStateFile)
}

// codexConfigPath returns CODEX_HOME/config.toml when CODEX_HOME is non-empty and absolute,
// otherwise <home>/.codex/config.toml. Relative paths are ignored.
func (m *ConfigManager) codexConfigPath() string {
	getenv := m.EnvLookup
	if getenv == nil {
		getenv = os.Getenv
	}
	dir := getenv(codexHomeEnv)
	if dir == "" || strings.ContainsRune(dir, '\x00') || !filepath.IsAbs(dir) {
		dir = filepath.Join(m.HomeDir, ".codex")
	}
	return filepath.Join(dir, "config.toml")
}

func tomlEscapeBasicString(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 2)
	b.WriteByte('"')
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '\\':
			b.WriteString(`\\`)
		case '"':
			b.WriteString(`\"`)
		case '\b':
			b.WriteString(`\b`)
		case '\t':
			b.WriteString(`\t`)
		case '\n':
			b.WriteString(`\n`)
		case '\f':
			b.WriteString(`\f`)
		case '\r':
			b.WriteString(`\r`)
		default:
			if c < 0x20 || c == 0x7f {
				fmt.Fprintf(&b, `\u%04X`, c)
			} else {
				b.WriteByte(c)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

func tomlFormatStringArray(items []string) string {
	var b strings.Builder
	b.WriteByte('[')
	for i, item := range items {
		if i > 0 {
			b.WriteString(", ")
		}
		b.WriteString(tomlEscapeBasicString(item))
	}
	b.WriteByte(']')
	return b.String()
}

// containsUnsafePowerShellKeyPathChar reports whether s contains a NUL, line break, or
// Unicode single-quote delimiter (U+2018-U+201B) that PowerShell treats like `'`.
func containsUnsafePowerShellKeyPathChar(s string) bool {
	for _, r := range s {
		switch r {
		case '\x00', '\r', '\n', '\u2018', '\u2019', '\u201A', '\u201B':
			return true
		}
	}
	return false
}

func codexAuthCommandAndArgs(goos, keyPath string) (string, []string, error) {
	if goos == "windows" {
		if containsUnsafePowerShellKeyPathChar(keyPath) {
			return "", nil, errors.New("codex key path contains characters unsafe for PowerShell quoting")
		}
		escaped := strings.ReplaceAll(keyPath, "'", "''")
		return "powershell.exe", []string{
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			codexWindowsAuthScriptPrefix + escaped + codexWindowsAuthScriptSuffix,
		}, nil
	}
	return "/bin/sh", []string{
		"-c",
		codexPOSIXAuthScript,
		"_",
		keyPath,
	}, nil
}

func buildCodexRootBlock(defaultModel, reasoningEffort, catalogPath string) ([]string, []string) {
	lines := []string{
		codexRootBegin,
		codexRootModelProvider + " = " + tomlEscapeBasicString(codexProviderID),
	}
	managed := []string{codexRootModelProvider}
	if defaultModel != "" {
		lines = append(lines, codexRootModel+" = "+tomlEscapeBasicString(defaultModel))
		managed = append(managed, codexRootModel)
	}
	if reasoningEffort != "" {
		lines = append(lines, codexRootReasoningEffort+" = "+tomlEscapeBasicString(reasoningEffort))
		managed = append(managed, codexRootReasoningEffort)
	}
	if catalogPath != "" {
		lines = append(lines, codexRootModelCatalog+" = "+tomlEscapeBasicString(catalogPath))
		managed = append(managed, codexRootModelCatalog)
	}
	lines = append(lines, codexRootEnd)
	return lines, managed
}

func buildCodexProviderBlock(port int, goos, keyPath string) ([]string, error) {
	cmd, args, err := codexAuthCommandAndArgs(goos, keyPath)
	if err != nil {
		return nil, err
	}
	// Omit requires_openai_auth, env_key, and experimental_bearer_token: Codex rejects
	// combining any of those fields with [model_providers.<id>.auth].
	return []string{
		codexProviderBegin,
		"[model_providers." + codexProviderID + "]",
		"name = " + tomlEscapeBasicString(codexProviderName),
		"base_url = " + tomlEscapeBasicString(fmt.Sprintf("http://127.0.0.1:%d/v1", port)),
		`wire_api = "responses"`,
		"supports_websockets = false",
		`http_headers = { "X-AGY-Client-Surface" = "codex" }`,
		"",
		"[model_providers." + codexProviderID + ".auth]",
		"command = " + tomlEscapeBasicString(cmd),
		"args = " + tomlFormatStringArray(args),
		fmt.Sprintf("timeout_ms = %d", codexAuthTimeoutMS),
		fmt.Sprintf("refresh_interval_ms = %d", codexAuthRefreshIntervalMS),
		codexProviderEnd,
	}, nil
}

func buildCodexModelCatalog(models []CodexModelInput) codexModelCatalog {
	out := codexModelCatalog{Models: []codexCatalogModel{}}
	seen := make(map[string]bool, len(models))
	for _, model := range models {
		slug := strings.TrimSpace(model.ID)
		if slug == "" || seen[slug] {
			continue
		}
		seen[slug] = true

		ctxWindow := int64(defaultContextTokens)
		if model.MaxInputTokens > 0 && model.MaxOutputTokens >= 0 {
			ctxWindow = model.MaxInputTokens + model.MaxOutputTokens
		} else if model.ContextWindow > 0 {
			ctxWindow = model.ContextWindow
		}

		var levels []codexReasoningLevel
		seenEffort := map[string]bool{}
		if model.EffortLevels != nil {
			for _, rawEffort := range model.EffortLevels {
				effort := strings.ToLower(strings.TrimSpace(rawEffort))
				desc, ok := codexEffortDescriptions[effort]
				if !ok || seenEffort[effort] {
					continue
				}
				seenEffort[effort] = true
				levels = append(levels, codexReasoningLevel{Effort: effort, Description: desc})
			}
		} else {
			for _, effort := range codexDefaultReasoningEfforts {
				levels = append(levels, codexReasoningLevel{
					Effort:      effort,
					Description: codexEffortDescriptions[effort],
				})
				seenEffort[effort] = true
			}
		}

		entry := codexCatalogModel{
			Slug:          slug,
			DisplayName:   firstText(model.Name, model.DisplayName, slug),
			Description:   codexModelDescription,
			ContextWindow: ctxWindow,
		}
		if len(levels) > 0 {
			defaultEffort := strings.ToLower(strings.TrimSpace(model.DefaultEffort))
			if !seenEffort[defaultEffort] {
				if seenEffort["medium"] {
					defaultEffort = "medium"
				} else {
					defaultEffort = levels[0].Effort
				}
			}
			entry.DefaultReasoningLevel = defaultEffort
			entry.SupportedReasoningLevels = levels
		}

		out.Models = append(out.Models, entry)
	}
	return out
}

func renderCodexCatalogJSON(catalog codexModelCatalog) string {
	var pretty bytes.Buffer
	_ = json.Indent(&pretty, plainJSON(catalog), "", "  ")
	pretty.WriteByte('\n')
	return pretty.String()
}

func codexModelsFromAllowed(entries []AllowedModelEntry) []CodexModelInput {
	if len(entries) == 0 {
		return nil
	}
	out := make([]CodexModelInput, 0, len(entries))
	for _, entry := range entries {
		id := strings.TrimSpace(entry.ModelID)
		if id == "" {
			continue
		}
		out = append(out, CodexModelInput{
			ID:           id,
			DisplayName:  strings.TrimSpace(entry.DisplayName),
			EffortLevels: slices.Clone(entry.EffortLevels),
		})
	}
	return out
}

type codexBlockSpan struct {
	found bool
	start int
	end   int // inclusive
}

type codexParsedTOML struct {
	lines    []string
	root     codexBlockSpan
	provider codexBlockSpan
	conflict string
}

func splitTOMLLines(s string) []string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.TrimSuffix(s, "\n")
	if s == "" {
		return nil
	}
	return strings.Split(s, "\n")
}

func isBareTOMLKeyChar(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
}

// readTOMLKeyToken parses one bare, basic-quoted, or literal-quoted TOML key starting at s[pos].
func readTOMLKeyToken(s string, pos int) (key string, next int, ok bool) {
	if pos >= len(s) {
		return "", pos, false
	}
	switch s[pos] {
	case '"':
		var b strings.Builder
		i := pos + 1
		for i < len(s) {
			c := s[i]
			if c == '\\' {
				if i+1 >= len(s) {
					return "", pos, false
				}
				switch s[i+1] {
				case '\\', '"':
					b.WriteByte(s[i+1])
				case 'n':
					b.WriteByte('\n')
				case 'r':
					b.WriteByte('\r')
				case 't':
					b.WriteByte('\t')
				case 'b':
					b.WriteByte('\b')
				case 'f':
					b.WriteByte('\f')
				default:
					return "", pos, false
				}
				i += 2
				continue
			}
			if c == '"' {
				return b.String(), i + 1, true
			}
			b.WriteByte(c)
			i++
		}
		return "", pos, false
	case '\'':
		end := strings.IndexByte(s[pos+1:], '\'')
		if end < 0 {
			return "", pos, false
		}
		return s[pos+1 : pos+1+end], pos + 1 + end + 1, true
	default:
		i := pos
		for i < len(s) && isBareTOMLKeyChar(s[i]) {
			i++
		}
		if i == pos {
			return "", pos, false
		}
		return s[pos:i], i, true
	}
}

func skipInlineSpace(s string, pos int) int {
	for pos < len(s) && (s[pos] == ' ' || s[pos] == '\t') {
		pos++
	}
	return pos
}

// parseTOMLTableHeader parses `[a.b]` or `[[a.b]]` (with optional quotes, whitespace, and trailing comment)
// and returns the individual key segments without joining on "." so quoted literal dots stay intact.
func parseTOMLTableHeader(line string) ([]string, bool) {
	pos := skipInlineSpace(line, 0)
	if pos >= len(line) || line[pos] != '[' {
		return nil, false
	}
	isArray := false
	pos++
	if pos < len(line) && line[pos] == '[' {
		isArray = true
		pos++
	}
	var parts []string
	for {
		pos = skipInlineSpace(line, pos)
		tok, next, ok := readTOMLKeyToken(line, pos)
		if !ok {
			return nil, false
		}
		parts = append(parts, tok)
		pos = skipInlineSpace(line, next)
		if pos < len(line) && line[pos] == '.' {
			pos++
			continue
		}
		break
	}
	if isArray {
		if pos+1 >= len(line) || line[pos] != ']' || line[pos+1] != ']' {
			return nil, false
		}
		pos += 2
	} else {
		if pos >= len(line) || line[pos] != ']' {
			return nil, false
		}
		pos++
	}
	pos = skipInlineSpace(line, pos)
	if pos < len(line) && line[pos] != '#' {
		return nil, false
	}
	return parts, true
}

// parseTOMLAssignmentPath parses a dotted `a.b = ...` assignment key path.
func parseTOMLAssignmentPath(line string) ([]string, bool) {
	pos := skipInlineSpace(line, 0)
	if pos >= len(line) || line[pos] == '#' || line[pos] == '[' {
		return nil, false
	}
	var parts []string
	for {
		pos = skipInlineSpace(line, pos)
		key, next, ok := readTOMLKeyToken(line, pos)
		if !ok {
			return nil, false
		}
		parts = append(parts, key)
		pos = skipInlineSpace(line, next)
		if pos < len(line) && line[pos] == '.' {
			pos++
			continue
		}
		if pos < len(line) && line[pos] == '=' {
			return parts, true
		}
		return nil, false
	}
}

// parseTOMLRootKeyAssignment parses a single-segment `key = ...` assignment line.
func parseTOMLRootKeyAssignment(line string) (string, bool) {
	parts, ok := parseTOMLAssignmentPath(line)
	if !ok || len(parts) != 1 || parts[0] == "" {
		return "", false
	}
	return parts[0], true
}

// advanceTOMLMultilineState tracks whether the next line begins inside triple-quoted strings.
func advanceTOMLMultilineState(line string, quote byte) byte {
	for i := 0; i < len(line); {
		if quote != 0 {
			if quote == '"' && line[i] == '\\' {
				i += 2
				continue
			}
			if i+2 < len(line) && line[i] == quote && line[i+1] == quote && line[i+2] == quote {
				run := 3
				for i+run < len(line) && line[i+run] == quote && run < 5 {
					run++
				}
				quote = 0
				i += run
				continue
			}
			i++
			continue
		}
		switch line[i] {
		case '#':
			return 0
		case '"':
			if i+2 < len(line) && line[i+1] == '"' && line[i+2] == '"' {
				quote = '"'
				i += 3
				continue
			}
			i++
			for i < len(line) {
				if line[i] == '\\' {
					i += 2
					continue
				}
				if line[i] == '"' {
					i++
					break
				}
				i++
			}
		case '\'':
			if i+2 < len(line) && line[i+1] == '\'' && line[i+2] == '\'' {
				quote = '\''
				i += 3
				continue
			}
			i++
			for i < len(line) {
				if line[i] == '\'' {
					i++
					break
				}
				i++
			}
		default:
			i++
		}
	}
	return quote
}

func isForeignCodexProviderHeader(parts []string) bool {
	return len(parts) >= 2 && parts[0] == "model_providers" && parts[1] == codexProviderID
}

func parseCodexTOML(text *string) codexParsedTOML {
	if text == nil {
		return codexParsedTOML{}
	}
	lines := splitTOMLLines(*text)
	parsed := codexParsedTOML{lines: lines}

	const (
		blockNone     = ""
		blockRoot     = "root"
		blockProvider = "provider"
	)
	openKind := blockNone
	openStart := -1
	var multilineQuote byte
	var currentTable []string

	for i, line := range lines {
		if multilineQuote == 0 {
			trimmed := strings.TrimSpace(line)
			if openKind != blockNone {
				switch trimmed {
				case codexRootBegin, codexProviderBegin:
					parsed.conflict = "malformed AI Enterprise Gateway marker block"
					return parsed
				case codexRootEnd:
					if openKind != blockRoot {
						parsed.conflict = "unbalanced AI Enterprise Gateway marker block"
						return parsed
					}
					parsed.root = codexBlockSpan{found: true, start: openStart, end: i}
					openKind = blockNone
					openStart = -1
					continue
				case codexProviderEnd:
					if openKind != blockProvider {
						parsed.conflict = "unbalanced AI Enterprise Gateway marker block"
						return parsed
					}
					parsed.provider = codexBlockSpan{found: true, start: openStart, end: i}
					openKind = blockNone
					openStart = -1
					continue
				}
			} else {
				switch trimmed {
				case codexRootBegin:
					if parsed.root.found {
						parsed.conflict = "duplicate AI Enterprise Gateway root marker block"
						return parsed
					}
					openKind = blockRoot
					openStart = i
					continue
				case codexProviderBegin:
					if parsed.provider.found {
						parsed.conflict = "duplicate AI Enterprise Gateway provider marker block"
						return parsed
					}
					openKind = blockProvider
					openStart = i
					continue
				case codexRootEnd, codexProviderEnd:
					parsed.conflict = "unbalanced AI Enterprise Gateway marker block"
					return parsed
				}
			}

			inProvider := openKind == blockProvider
			if hdr, ok := parseTOMLTableHeader(line); ok {
				currentTable = hdr
				if !inProvider && isForeignCodexProviderHeader(hdr) {
					parsed.conflict = "model_providers.company_gateway is already set by another configuration"
					return parsed
				}
			} else if !inProvider {
				if segs, isAssign := parseTOMLAssignmentPath(line); isAssign {
					full := make([]string, 0, len(currentTable)+len(segs))
					full = append(full, currentTable...)
					full = append(full, segs...)
					if isForeignCodexProviderHeader(full) {
						parsed.conflict = "model_providers.company_gateway is already set by another configuration"
						return parsed
					}
				}
			}
		}

		multilineQuote = advanceTOMLMultilineState(line, multilineQuote)
	}

	if openKind != blockNone {
		parsed.conflict = "unclosed AI Enterprise Gateway marker block"
	}
	return parsed
}

func (p codexParsedTOML) hasManagedMarkers() bool {
	return p.root.found || p.provider.found
}

func (p codexParsedTOML) providerBlockLooksOurs() bool {
	if !p.provider.found {
		return false
	}
	hasHeader := false
	hasBaseURL := false
	for i := p.provider.start + 1; i < p.provider.end; i++ {
		trimmed := strings.TrimSpace(p.lines[i])
		if trimmed == "[model_providers."+codexProviderID+"]" {
			hasHeader = true
		}
		if strings.HasPrefix(trimmed, `base_url = "http://127.0.0.1:`) {
			hasBaseURL = true
		}
	}
	return hasHeader && hasBaseURL
}

func stripManagedBlocks(parsed codexParsedTOML) []string {
	type blockRemoval struct {
		start  int
		end    int
		isRoot bool
	}
	var removals []blockRemoval
	if parsed.root.found {
		removals = append(removals, blockRemoval{start: parsed.root.start, end: parsed.root.end, isRoot: true})
	}
	if parsed.provider.found {
		removals = append(removals, blockRemoval{start: parsed.provider.start, end: parsed.provider.end, isRoot: false})
	}
	if len(removals) == 2 && removals[0].start < removals[1].start {
		removals[0], removals[1] = removals[1], removals[0]
	}

	lines := slices.Clone(parsed.lines)
	for _, rem := range removals {
		lines = slices.Delete(lines, rem.start, rem.end+1)
		if rem.isRoot {
			if rem.start < len(lines) && lines[rem.start] == "" {
				lines = slices.Delete(lines, rem.start, rem.start+1)
			}
		} else {
			if rem.start > 0 && rem.start-1 < len(lines) && lines[rem.start-1] == "" {
				lines = slices.Delete(lines, rem.start-1, rem.start)
			}
		}
	}
	return lines
}

func findFirstTOMLTableIndex(lines []string) int {
	var multilineQuote byte
	for i, line := range lines {
		if multilineQuote == 0 {
			if _, ok := parseTOMLTableHeader(line); ok {
				return i
			}
		}
		multilineQuote = advanceTOMLMultilineState(line, multilineQuote)
	}
	return len(lines)
}

func collectActiveManagedRootKeys(rootLines []string) map[string]bool {
	active := map[string]bool{}
	var multilineQuote byte
	for _, line := range rootLines {
		if multilineQuote == 0 {
			if key, ok := parseTOMLRootKeyAssignment(line); ok && slices.Contains(codexAllManagedRootKeys, key) {
				active[key] = true
			}
		}
		multilineQuote = advanceTOMLMultilineState(line, multilineQuote)
	}
	return active
}

func reconcileCodexRootLines(body []string, desiredKeys map[string]bool) ([]string, []codexCommentedLine) {
	splitIdx := findFirstTOMLTableIndex(body)
	rootLines := body[:splitIdx]
	restLines := body[splitIdx:]

	activeUser := collectActiveManagedRootKeys(rootLines)
	seenPrev := map[string]bool{}
	commented := []codexCommentedLine{}
	out := make([]string, 0, len(body))

	var multilineQuote byte
	var commentingKey string
	var prevMode string // "", "keep", "restore", "drop"
	var prevKey string
	var prevMultilineQuote byte
	for _, line := range rootLines {
		if commentingKey != "" {
			out = append(out, codexPrevPrefix+line)
			commented = append(commented, codexCommentedLine{Key: commentingKey, OriginalLine: line})
			multilineQuote = advanceTOMLMultilineState(line, multilineQuote)
			if multilineQuote == 0 {
				commentingKey = ""
			}
			continue
		}

		if prevMode != "" {
			if strings.HasPrefix(line, codexPrevPrefix) {
				orig := strings.TrimPrefix(line, codexPrevPrefix)
				prevMultilineQuote = advanceTOMLMultilineState(orig, prevMultilineQuote)
				switch prevMode {
				case "keep":
					out = append(out, line)
					commented = append(commented, codexCommentedLine{Key: prevKey, OriginalLine: orig})
				case "restore":
					out = append(out, orig)
				}
				if prevMultilineQuote == 0 {
					prevMode = ""
					prevKey = ""
				}
				continue
			}
			prevMode = ""
			prevKey = ""
			prevMultilineQuote = 0
		}

		if multilineQuote == 0 && strings.HasPrefix(line, codexPrevPrefix) {
			orig := strings.TrimPrefix(line, codexPrevPrefix)
			if key, ok := parseTOMLRootKeyAssignment(orig); ok && slices.Contains(codexAllManagedRootKeys, key) {
				nextPrevML := advanceTOMLMultilineState(orig, 0)
				if activeUser[key] || seenPrev[key] {
					if nextPrevML != 0 {
						prevMode = "drop"
						prevMultilineQuote = nextPrevML
					}
					continue
				}
				seenPrev[key] = true
				if desiredKeys[key] {
					out = append(out, line)
					commented = append(commented, codexCommentedLine{Key: key, OriginalLine: orig})
					if nextPrevML != 0 {
						prevMode = "keep"
						prevKey = key
						prevMultilineQuote = nextPrevML
					}
				} else {
					out = append(out, orig)
					if nextPrevML != 0 {
						prevMode = "restore"
						prevKey = key
						prevMultilineQuote = nextPrevML
					}
				}
				continue
			}
		}

		if multilineQuote == 0 {
			if key, ok := parseTOMLRootKeyAssignment(line); ok && desiredKeys[key] {
				out = append(out, codexPrevPrefix+line)
				commented = append(commented, codexCommentedLine{Key: key, OriginalLine: line})
				seenPrev[key] = true
				multilineQuote = advanceTOMLMultilineState(line, 0)
				if multilineQuote != 0 {
					commentingKey = key
				}
				continue
			}
		}

		out = append(out, line)
		multilineQuote = advanceTOMLMultilineState(line, multilineQuote)
	}

	out = append(out, restLines...)
	return out, commented
}

func joinTOMLLines(lines []string) string {
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\n") + "\n"
}

func composeCodexTOML(rootBlock, body, providerBlock []string) string {
	out := make([]string, 0, len(rootBlock)+len(body)+len(providerBlock)+2)
	out = append(out, rootBlock...)
	out = append(out, "")
	if len(body) > 0 {
		out = append(out, body...)
		out = append(out, "")
	}
	out = append(out, providerBlock...)
	return strings.Join(out, "\n") + "\n"
}

func codexMatchesOriginal(stripped, original string) bool {
	normStripped := strings.ReplaceAll(stripped, "\r\n", "\n")
	normOriginal := strings.ReplaceAll(original, "\r\n", "\n")
	if normStripped == normOriginal {
		return true
	}
	if strings.TrimSpace(normStripped) == "" && strings.TrimSpace(normOriginal) == "" {
		return true
	}
	if normStripped == normOriginal+"\n" || normOriginal == normStripped+"\n" {
		return true
	}
	return strings.Trim(normStripped, "\n") == strings.Trim(normOriginal, "\n")
}

// SyncCodexConfig writes or updates Codex config.toml, codex.key, codex-models.json, and
// codex.json when settings.Enabled is true, or removes managed entries when disabled or when
// port/localSecret are empty. Conflicts and invalid UTF-8 files are skipped without writing.
func (m *ConfigManager) SyncCodexConfig(port int, localSecret string, settings *BrokerCodexSettings, models []CodexModelInput) (CodexSyncResult, error) {
	if settings == nil || !settings.Enabled || port <= 0 || port > 65535 || localSecret == "" {
		path := m.codexConfigPath()
		if state, err := m.loadCodexState(); err == nil && state != nil {
			path = state.ConfigPath
		}
		removed, err := m.RemoveCodexConfig()
		return CodexSyncResult{
			Status:     CodexStatusNotConfigured,
			Changed:    removed,
			ConfigPath: path,
		}, err
	}

	state, err := m.loadCodexState()
	if err != nil {
		return CodexSyncResult{}, err
	}
	path := m.codexConfigPath()
	if state != nil {
		path = state.ConfigPath
	}

	text, err := readTextFile(path)
	if err != nil {
		return CodexSyncResult{Status: CodexStatusSkippedInvalid, ConfigPath: path, Reason: err.Error()}, err
	}
	if text != nil && !utf8.ValidString(*text) {
		return CodexSyncResult{
			Status:     CodexStatusSkippedInvalid,
			ConfigPath: path,
			Reason:     "config.toml is not valid UTF-8",
		}, nil
	}

	parsed := parseCodexTOML(text)
	if parsed.conflict != "" {
		return CodexSyncResult{
			Status:     CodexStatusSkippedConflict,
			ConfigPath: path,
			Reason:     parsed.conflict,
		}, nil
	}

	stripped := stripManagedBlocks(parsed)
	original := text
	if state == nil {
		if parsed.hasManagedMarkers() {
			recoveredLines, _ := reconcileCodexRootLines(stripped, nil)
			recoveredText := joinTOMLLines(recoveredLines)
			if strings.TrimSpace(recoveredText) == "" {
				original = nil
			} else {
				original = &recoveredText
			}
		}
	} else {
		original = state.Original
	}

	catalog := buildCodexModelCatalog(models)
	catalogPath := m.CodexCatalogPath()
	activeCatalogPath := ""
	catalogChanged := false
	createdCatalog := false
	var catalogContent string
	if len(catalog.Models) > 0 {
		activeCatalogPath = catalogPath
		catalogContent = renderCodexCatalogJSON(catalog)
		savedCatalog, _ := readTextFile(catalogPath)
		createdCatalog = savedCatalog == nil
		catalogChanged = savedCatalog == nil || *savedCatalog != catalogContent
	}

	defaultModel := ""
	if settings.DefaultModelID != nil {
		defaultModel = strings.TrimSpace(*settings.DefaultModelID)
	}
	reasoningEffort := normalizeCodexReasoningEffort(settings.ReasoningEffort)

	rootBlock, managedRootKeys := buildCodexRootBlock(defaultModel, reasoningEffort, activeCatalogPath)
	desiredKeySet := make(map[string]bool, len(managedRootKeys))
	for _, k := range managedRootKeys {
		desiredKeySet[k] = true
	}
	body, commentedLines := reconcileCodexRootLines(stripped, desiredKeySet)

	keyPath := m.CodexKeyPath()
	providerBlock, err := buildCodexProviderBlock(port, m.effectiveOS(), keyPath)
	if err != nil {
		return CodexSyncResult{
			Status:     CodexStatusSkippedInvalid,
			ConfigPath: path,
			Reason:     err.Error(),
		}, nil
	}
	nextText := composeCodexTOML(rootBlock, body, providerBlock)

	// Write codex-models.json before config.toml when non-empty so model_catalog_json never dangles.
	if activeCatalogPath != "" && catalogChanged {
		if err := writeFileAtomic(catalogPath, []byte(catalogContent), 0o600, 0o700); err != nil {
			return CodexSyncResult{}, err
		}
		lockWindowsFileOwnerACL(catalogPath)
	}

	// Write config.toml before codex.key and codex.json so a write failure never marks Codex ready.
	configChanged := text == nil || *text != nextText
	if configChanged {
		if err := writeCopilotProviders(path, []byte(nextText)); err != nil {
			if createdCatalog {
				_ = removeIfThere(catalogPath)
			}
			return CodexSyncResult{}, err
		}
	}

	if activeCatalogPath == "" {
		if _, statErr := os.Stat(catalogPath); statErr == nil {
			catalogChanged = true
		}
		if err := removeIfThere(catalogPath); err != nil {
			return CodexSyncResult{}, err
		}
	}

	keyContent := deriveCodexKey(localSecret) + "\n"
	if saved, _ := readTextFile(keyPath); saved == nil || *saved != keyContent {
		if err := writeFileAtomic(keyPath, []byte(keyContent), 0o600, 0o700); err != nil {
			return CodexSyncResult{}, err
		}
		lockWindowsFileOwnerACL(keyPath)
	}

	var stateCatalogPtr *string
	if activeCatalogPath != "" {
		cp := activeCatalogPath
		stateCatalogPtr = &cp
	}
	if managedRootKeys == nil {
		managedRootKeys = []string{}
	}
	if commentedLines == nil {
		commentedLines = []codexCommentedLine{}
	}
	newState := codexState{
		ConfigPath:      path,
		CatalogPath:     stateCatalogPtr,
		Original:        original,
		ManagedRootKeys: managedRootKeys,
		CommentedLines:  commentedLines,
	}
	var stateBuf bytes.Buffer
	_ = json.Indent(&stateBuf, plainJSON(newState), "", "  ")
	stateBuf.WriteByte('\n')
	stateContent := stateBuf.String()
	statePath := m.CodexStatePath()
	if saved, _ := readTextFile(statePath); saved == nil || *saved != stateContent {
		if err := writeFileAtomic(statePath, []byte(stateContent), 0o600, 0o700); err != nil {
			return CodexSyncResult{}, err
		}
		lockWindowsFileOwnerACL(statePath)
	}

	return CodexSyncResult{
		Status:     CodexStatusReady,
		Changed:    configChanged || catalogChanged,
		ConfigPath: path,
	}, nil
}

// RemoveCodexConfig deletes codex.key, codex-models.json, and codex.json and restores
// config.toml byte-for-byte when no unrelated edits remain, deletes an empty config.toml
// (and empty default non-symlink ~/.codex directory) when we created it, or writes the
// cleanly stripped and uncommented text preserving user edits made while signed in.
func (m *ConfigManager) RemoveCodexConfig() (bool, error) {
	keyErr := removeIfThere(m.CodexKeyPath())
	catalogErr := removeIfThere(m.CodexCatalogPath())
	state, err := m.loadCodexState()
	if err != nil {
		return false, errors.Join(keyErr, catalogErr, err)
	}
	removed := false
	if state != nil {
		if removed, err = m.restoreCodexConfig(state); err != nil {
			return false, errors.Join(keyErr, catalogErr, err)
		}
	} else {
		if removed, err = m.stripCodexConfigWithoutState(); err != nil {
			return false, errors.Join(keyErr, catalogErr, err, removeIfThere(m.CodexStatePath()))
		}
	}
	return removed, errors.Join(keyErr, catalogErr, removeIfThere(m.CodexStatePath()))
}

func (m *ConfigManager) removeCodexFileAndDefaultDir(path string) error {
	if err := removeIfThere(followLink(path)); err != nil {
		return err
	}
	defaultDir := filepath.Join(m.HomeDir, ".codex")
	if info, err := os.Lstat(defaultDir); err == nil && info.IsDir() && filepath.Clean(filepath.Dir(path)) == filepath.Clean(defaultDir) {
		_ = os.Remove(defaultDir)
	}
	return nil
}

func (m *ConfigManager) stripCodexConfigWithoutState() (bool, error) {
	path := m.codexConfigPath()
	text, err := readTextFile(path)
	if err != nil || text == nil {
		return false, err
	}
	if !utf8.ValidString(*text) {
		return false, nil
	}
	parsed := parseCodexTOML(text)
	if parsed.conflict != "" || !parsed.hasManagedMarkers() {
		return false, nil
	}
	restoredLines, _ := reconcileCodexRootLines(stripManagedBlocks(parsed), nil)
	restoredText := joinTOMLLines(restoredLines)
	if strings.TrimSpace(restoredText) == "" {
		if err := m.removeCodexFileAndDefaultDir(path); err != nil {
			return false, err
		}
		return true, nil
	}
	return true, writeCopilotProviders(path, []byte(restoredText))
}

func (m *ConfigManager) restoreCodexConfig(state *codexState) (bool, error) {
	path := state.ConfigPath
	text, err := readTextFile(path)
	if err != nil || text == nil {
		return false, err
	}
	if !utf8.ValidString(*text) {
		return false, nil
	}
	parsed := parseCodexTOML(text)
	if parsed.conflict != "" {
		return false, nil
	}
	hasMarkers := parsed.hasManagedMarkers()
	stripped := parsed.lines
	if hasMarkers {
		stripped = stripManagedBlocks(parsed)
	}
	restoredLines, _ := reconcileCodexRootLines(stripped, nil)
	if !hasMarkers && slices.Equal(restoredLines, stripped) {
		return false, nil
	}
	restoredText := joinTOMLLines(restoredLines)

	if state.Original != nil {
		if codexMatchesOriginal(restoredText, *state.Original) {
			if *text == *state.Original {
				return false, nil
			}
			return true, writeCopilotProviders(path, []byte(*state.Original))
		}
		return true, writeCopilotProviders(path, []byte(restoredText))
	}

	if strings.TrimSpace(restoredText) == "" {
		if err := m.removeCodexFileAndDefaultDir(path); err != nil {
			return false, err
		}
		return true, nil
	}
	return true, writeCopilotProviders(path, []byte(restoredText))
}

// InspectCodexConfig returns the read-only Codex configuration status.
// It never writes to disk and never returns key bytes.
func (m *ConfigManager) InspectCodexConfig() CodexInspectResult {
	state, _ := m.loadCodexState()
	path := m.codexConfigPath()
	if state != nil {
		path = state.ConfigPath
	}

	text, err := readTextFile(path)
	if err != nil {
		return CodexInspectResult{
			Status:     CodexStatusSkippedInvalid,
			ConfigPath: path,
			Reason:     err.Error(),
		}
	}
	if text == nil {
		return CodexInspectResult{
			Status:     CodexStatusNotConfigured,
			ConfigPath: path,
		}
	}
	if !utf8.ValidString(*text) {
		return CodexInspectResult{
			Status:     CodexStatusSkippedInvalid,
			ConfigPath: path,
			Reason:     "config.toml is not valid UTF-8",
		}
	}

	parsed := parseCodexTOML(text)
	if parsed.conflict != "" {
		return CodexInspectResult{
			Status:     CodexStatusSkippedConflict,
			ConfigPath: path,
			Reason:     parsed.conflict,
		}
	}

	_, keyStatErr := os.Stat(m.CodexKeyPath())
	if parsed.root.found && parsed.providerBlockLooksOurs() && keyStatErr == nil {
		return CodexInspectResult{
			Status:     CodexStatusReady,
			ConfigPath: path,
		}
	}
	return CodexInspectResult{
		Status:     CodexStatusNotConfigured,
		ConfigPath: path,
	}
}

func describeCodexStatus(info CodexInspectResult) string {
	switch info.Status {
	case CodexStatusReady:
		return fmt.Sprintf("Ready (%s)", info.ConfigPath)
	case CodexStatusSkippedConflict, CodexStatusSkippedInvalid:
		return fmt.Sprintf("Config skipped (%s: %s)", info.ConfigPath, info.Reason)
	default:
		if info.Reason != "" {
			return fmt.Sprintf("Not configured (%s)", info.Reason)
		}
		return "Not configured (the running service adds it when your admin enables Codex)"
	}
}

func (m *ConfigManager) loadCodexState() (*codexState, error) {
	text, err := readTextFile(m.CodexStatePath())
	if err != nil || text == nil {
		return nil, err
	}
	var state codexState
	if json.Unmarshal([]byte(*text), &state) != nil || !filepath.IsAbs(state.ConfigPath) {
		return nil, nil
	}
	if state.CatalogPath != nil && *state.CatalogPath != "" && !filepath.IsAbs(*state.CatalogPath) {
		return nil, nil
	}
	if state.ManagedRootKeys == nil {
		state.ManagedRootKeys = []string{}
	}
	if state.CommentedLines == nil {
		state.CommentedLines = []codexCommentedLine{}
	}
	return &state, nil
}

// isCodexOwnedByAnotherSession returns true when the IDE extension or another enrolled
// local session currently owns config.json, so logout avoids removing its Codex key.
func isCodexOwnedByAnotherSession(cfgMgr *ConfigManager, creds *StoredCredentials) bool {
	return isClaudeCodeOwnedByAnotherSession(cfgMgr, creds)
}

func fetchCodexModels(ctx context.Context, tokens *TokenManager, httpClient *http.Client) ([]CodexModelInput, error) {
	if tokens == nil {
		return nil, errors.New("token manager required")
	}
	_, _, gatewayURL, _, _ := tokens.SnapshotMetadata()
	base := strings.TrimRight(strings.TrimSpace(gatewayURL), "/")
	if base == "" {
		return nil, errors.New("gatewayUrl is not configured")
	}
	endpoint := base + "/v1/models"
	surface := map[string]string{AttributionClientSurfaceHeader: codexCLISurface}
	status, headers, body, err := getWithDeviceToken(ctx, tokens, httpClient, nil, endpoint, "", surface)
	if err != nil {
		return nil, err
	}
	if status == http.StatusForbidden && readGatewayRefusal(status, headers, body).is("CODEX_DISABLED") {
		return nil, errCodexDisabled
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d from %s", status, endpoint)
	}
	return parseCodexModels(body)
}

func parseCodexModels(body []byte) ([]CodexModelInput, error) {
	var answer struct {
		Data []any `json:"data"`
	}
	if err := json.Unmarshal(body, &answer); err != nil || answer.Data == nil {
		return nil, errors.New("the answer is not a list of models")
	}
	models := make([]CodexModelInput, 0, len(answer.Data))
	for _, item := range answer.Data {
		entry, _ := item.(map[string]any)
		id := firstText(entry["id"])
		if id == "" || entry["supports_tools"] == false {
			continue
		}
		var levels []string
		if rawList, present := entry["effort_levels"]; present {
			if sent, ok := rawList.([]any); ok {
				levels = []string{}
				for _, raw := range sent {
					if name, ok := raw.(string); ok {
						lower := strings.ToLower(strings.TrimSpace(name))
						if _, valid := codexEffortDescriptions[lower]; valid {
							levels = append(levels, lower)
						}
					}
				}
			}
		}
		models = append(models, CodexModelInput{
			ID:              id,
			DisplayName:     firstText(entry["display_name"], id),
			Description:     firstText(entry["description"]),
			ContextWindow:   positiveInt(entry["context_window"], defaultContextTokens),
			MaxOutputTokens: positiveInt(entry["max_output_tokens"], 0),
			EffortLevels:    levels,
			DefaultEffort:   strings.ToLower(firstText(entry["default_effort"])),
		})
	}
	return models, nil
}

// codexSync coordinates safe, serialized Codex settings and model catalog updates while serve runs.
type codexSync struct {
	mu           sync.Mutex
	cfgMgr       *ConfigManager
	tokens       *TokenManager
	httpClient   *http.Client
	port         int
	log          io.Writer
	reported     string
	modelsLoaded bool
	models       []CodexModelInput
}

func newCodexSync(cfgMgr *ConfigManager, tokens *TokenManager, httpClient *http.Client, port int, log io.Writer) *codexSync {
	if log == nil {
		log = io.Discard
	}
	return &codexSync{
		cfgMgr:     cfgMgr,
		tokens:     tokens,
		httpClient: httpClient,
		port:       port,
		log:        log,
	}
}

func (s *codexSync) effectiveModelsLocked() []CodexModelInput {
	if s.modelsLoaded {
		return slices.Clone(s.models)
	}
	return codexModelsFromAllowed(s.tokens.AllowedModelsSnapshot())
}

func (s *codexSync) sync(settings *BrokerCodexSettings) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !isDaemonSessionOwner(s.cfgMgr, s.tokens) {
		return
	}
	if settings == nil {
		settings = s.tokens.CodexSettingsSnapshot()
	}
	_, _, _, localSecret, _ := s.tokens.SnapshotMetadata()
	res, err := s.cfgMgr.SyncCodexConfig(s.port, localSecret, settings, s.effectiveModelsLocked())
	if err != nil {
		s.report("could not update settings", fmt.Sprintf("%s: %v", res.ConfigPath, err))
		return
	}
	switch res.Status {
	case CodexStatusSkippedConflict, CodexStatusSkippedInvalid:
		s.report("config skipped", fmt.Sprintf("%s: %s", res.ConfigPath, res.Reason))
	default:
		s.reported = ""
	}
}

func (s *codexSync) refreshModels(ctx context.Context) {
	if s == nil || !isDaemonSessionOwner(s.cfgMgr, s.tokens) {
		return
	}
	settings := s.tokens.CodexSettingsSnapshot()
	if settings == nil || !settings.Enabled || s.httpClient == nil {
		s.sync(settings)
		return
	}
	listCtx, cancel := context.WithTimeout(ctx, copilotCLIListTimeout)
	models, err := fetchCodexModels(listCtx, s.tokens, s.httpClient)
	cancel()

	if errors.Is(err, errCodexDisabled) {
		s.sync(&BrokerCodexSettings{Enabled: false})
		return
	}
	if err != nil {
		if ctx.Err() == nil {
			s.mu.Lock()
			s.report("could not read the model list", err.Error())
			s.mu.Unlock()
		}
		s.sync(settings)
		return
	}

	s.mu.Lock()
	s.models = slices.Clone(models)
	s.modelsLoaded = true
	s.mu.Unlock()
	s.sync(nil)
}

func (s *codexSync) report(problem, detail string) {
	key := problem + ":" + detail
	if s.reported == key {
		return
	}
	s.reported = key
	fmt.Fprintf(s.log, "[WARN] Codex: %s (%s)\n", problem, detail)
}
