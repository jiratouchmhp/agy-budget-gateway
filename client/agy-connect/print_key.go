package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

const (
	otlpSurface              = "otlp"
	otlpKeyHeaderName        = "X-AGY-OTLP-Key"
	defaultWindowsAgyExePath = `C:\Program Files\Antigravity\agy-connect.exe`
	healthNonceHeaderName    = "X-AGY-Health-Nonce"
	healthProofHeaderName    = "X-AGY-Health-Proof"
)

var (
	derivedKeyHexRE = regexp.MustCompile(`^[0-9a-fA-F]{32,128}$`)
	healthNonceRE   = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)

	// Package-level seam for deterministic unit testing of Windows derived-key helper commands.
	resolveAgyConnectExeForKeyHelper = defaultResolveAgyConnectExeForKeyHelper
)

// deriveOtlpKey returns the lowercase hex HMAC-SHA256(localSecret, "otlp") key scoped
// strictly to POST /agy-otel/* on the local loopback proxy.
func deriveOtlpKey(localSecret string) string {
	mac := hmac.New(sha256.New, []byte(localSecret))
	mac.Write([]byte(otlpSurface))
	return hex.EncodeToString(mac.Sum(nil))
}

// computeHealthProof returns lowercase hex HMAC-SHA256(localSecret, nonce) proving possession
// of localSecret for a caller-supplied /healthz nonce without transmitting localSecret.
// Matches client/agy-connect-vscode/src/loopbackProxy.js and client/conformance/fixtures.json.
// Callers must validate nonce with isValidHealthNonce (16-128 chars; all derived-key surface
// labels are 4-11 chars and are strictly rejected so /healthz cannot forge a derived key).
func computeHealthProof(localSecret, nonce string) string {
	mac := hmac.New(sha256.New, []byte(strings.TrimSpace(localSecret)))
	mac.Write([]byte(nonce))
	return hex.EncodeToString(mac.Sum(nil))
}

func isValidHealthNonce(nonce string) bool {
	if !healthNonceRE.MatchString(nonce) {
		return false
	}
	switch strings.ToLower(nonce) {
	case copilotCLISurface, claudeCodeSurface, codexSurface, codexCLISurface, codexVSCodeSurface, otlpSurface:
		return false
	}
	return true
}

func containsUnsafeWindowsCmdExeChar(s string) bool {
	if containsUnsafePowerShellKeyPathChar(s) {
		return true
	}
	for _, r := range s {
		switch r {
		case '"', '%', '&', '|', '<', '>', '^', ';', '`':
			return true
		}
	}
	return false
}

func defaultResolveAgyConnectExeForKeyHelper(goos string) string {
	if goos == "windows" {
		if runtime.GOOS == "windows" {
			if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
				if resolved, evalErr := filepath.EvalSymlinks(exe); evalErr == nil && strings.TrimSpace(resolved) != "" {
					exe = resolved
				}
				lower := strings.ToLower(exe)
				if !strings.HasSuffix(lower, ".test.exe") && !containsUnsafeWindowsCmdExeChar(exe) {
					return exe
				}
			}
		}
		return defaultWindowsAgyExePath
	}
	if runtime.GOOS == goos {
		if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
			if resolved, evalErr := filepath.EvalSymlinks(exe); evalErr == nil && strings.TrimSpace(resolved) != "" {
				return resolved
			}
			return exe
		}
	}
	return "agy-connect"
}

// derivedKeyCommand returns the shell command executed by Copilot CLI or Claude Code to fetch
// "<hmacHex>.<base64urlNoPad(utf8(cwd))>". On Windows it invokes `agy-connect.exe print-key`
// directly so PowerShell Constrained Language Mode (CLM) and CWD hijacking never affect it.
func derivedKeyCommand(goos, surface, keyPath string) string {
	if goos == "windows" {
		exe := resolveAgyConnectExeForKeyHelper("windows")
		if strings.TrimSpace(exe) == "" || containsUnsafeWindowsCmdExeChar(exe) {
			exe = defaultWindowsAgyExePath
		}
		return fmt.Sprintf(`"%s" print-key --surface %s`, exe, surface)
	}
	return `sh -c 'printf "%s.%s\n" "$(cat "$1")" "$(printf "%s" "$(pwd)" | base64 | tr "+/" "-_" | tr -d "=\n")"' _ ` + posixShellQuote(keyPath)
}

type printKeyDeps struct {
	HomeDir string
	Getwd   func() (string, error)
	Stdout  io.Writer
	Stderr  io.Writer
}

func cmdPrintKey(args []string) error {
	return runPrintKey(args, printKeyDeps{})
}

func runPrintKey(args []string, deps printKeyDeps) error {
	stdout := deps.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stderr := deps.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}

	fs := flag.NewFlagSet("print-key", flag.ContinueOnError)
	fs.SetOutput(stderr)
	surfaceFlag := fs.String("surface", "", "Derived-key surface (claude-code, codex, copilot-cli, or otlp)")
	keyFileFlag := fs.String("key-file", "", "Optional derived-key file path inside ~/.config/antigravity/*.key")
	noCWD := fs.Bool("no-cwd", false, "Omit the base64url-encoded working directory suffix")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected positional arguments for print-key: %s", strings.Join(fs.Args(), " "))
	}

	homeDir := strings.TrimSpace(deps.HomeDir)
	if homeDir == "" {
		var err error
		homeDir, err = os.UserHomeDir()
		if err != nil {
			return fmt.Errorf("resolve home directory: %w", err)
		}
	}
	cfgMgr := NewConfigManager(homeDir)

	surface := strings.ToLower(strings.TrimSpace(*surfaceFlag))
	explicitKeyFile := strings.TrimSpace(*keyFileFlag)
	var keyPath string
	includeCWD := !*noCWD
	switch surface {
	case claudeCodeSurface:
		keyPath = cfgMgr.ClaudeCodeKeyPath()
	case codexSurface, codexCLISurface, codexVSCodeSurface:
		keyPath = cfgMgr.CodexKeyPath()
	case copilotCLISurface:
		keyPath = cfgMgr.CopilotCLIKeyPath()
	case otlpSurface:
		if explicitKeyFile != "" {
			return errors.New("--key-file cannot be combined with --surface otlp")
		}
		includeCWD = false
		_, secret, err := readLocalGatewayConfig(cfgMgr.GeminiConfigPath())
		if err != nil || strings.TrimSpace(secret) == "" {
			return errors.New("OTLP derived key unavailable (not enrolled; run `agy-connect login`)")
		}
		_, err = fmt.Fprintln(stdout, deriveOtlpKey(strings.TrimSpace(secret)))
		return err
	case "":
		if explicitKeyFile == "" {
			return errors.New("invalid or missing --surface (expected claude-code, codex, copilot-cli, or otlp)")
		}
		surface = "derived"
	default:
		return fmt.Errorf("invalid or missing --surface %q (expected claude-code, codex, copilot-cli, or otlp)", *surfaceFlag)
	}
	if explicitKeyFile != "" {
		validated, err := validatePrintKeyFilePath(homeDir, explicitKeyFile)
		if err != nil {
			return err
		}
		keyPath = validated
	}

	parentInfo, err := os.Lstat(filepath.Dir(keyPath))
	if err != nil {
		return fmt.Errorf("stat %s key directory: %w", surface, err)
	}
	if parentInfo.Mode()&os.ModeSymlink != 0 || !parentInfo.IsDir() {
		return fmt.Errorf("refusing symlinked or non-directory %s key directory %s", surface, filepath.Dir(keyPath))
	}
	info, err := os.Lstat(keyPath)
	if err != nil {
		return fmt.Errorf("read %s key file: %w", surface, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("refusing non-regular or symlinked %s key file %s", surface, keyPath)
	}
	raw, err := os.ReadFile(keyPath)
	if err != nil {
		return fmt.Errorf("read %s key file: %w", surface, err)
	}
	key := strings.TrimSpace(string(raw))
	if !derivedKeyHexRE.MatchString(key) {
		return fmt.Errorf("invalid %s key material in %s", surface, keyPath)
	}

	if includeCWD {
		getwd := deps.Getwd
		if getwd == nil {
			getwd = os.Getwd
		}
		if cwd, wdErr := getwd(); wdErr == nil && cwd != "" {
			encodedCWD := base64.RawURLEncoding.EncodeToString([]byte(cwd))
			_, err = fmt.Fprintf(stdout, "%s.%s\n", key, encodedCWD)
			return err
		}
	}
	_, err = fmt.Fprintln(stdout, key)
	return err
}

func validatePrintKeyFilePath(homeDir, rawPath string) (string, error) {
	cleaned := strings.TrimSpace(rawPath)
	if cleaned == "" || containsControlChars(cleaned) {
		return "", errors.New("invalid --key-file path")
	}
	if strings.HasPrefix(cleaned, `\\`) || strings.HasPrefix(cleaned, "//") {
		return "", errors.New("refusing UNC or device --key-file path")
	}
	absHome, err := filepath.Abs(homeDir)
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", err)
	}
	allowedDir := filepath.Clean(filepath.Join(absHome, ".config", "antigravity"))
	absTarget, err := filepath.Abs(cleaned)
	if err != nil {
		return "", fmt.Errorf("resolve --key-file path: %w", err)
	}
	rel, err := filepath.Rel(allowedDir, absTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", fmt.Errorf("refusing --key-file %q outside %s", cleaned, allowedDir)
	}
	if !strings.HasSuffix(strings.ToLower(rel), ".key") {
		return "", fmt.Errorf("refusing --key-file %q: must end with .key", cleaned)
	}
	return absTarget, nil
}
