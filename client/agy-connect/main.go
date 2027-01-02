package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/hmac"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Version is set at compile time via -ldflags "-X main.Version=...".
var Version = "2.0.0"

// PinnedBrokerHosts is an optional comma-separated allowlist of exact hostnames
// and *.suffix wildcards (e.g. "ai.example.com,*.example.com") baked at compile time via:
//
//	-ldflags "-X main.PinnedBrokerHosts=ai.example.com"
//
// When non-empty, `agy-connect login`, `agy-connect enroll-uri`, and headless workload
// exchange refuse any broker, gateway, or controlPlane URL whose hostname does not match.
var PinnedBrokerHosts = ""

// Wire DTOs matching Control Plane / Gateway broker endpoints (camelCase).

type deviceStartRequest struct {
	DeviceName    string          `json:"deviceName"`
	OS            string          `json:"os"`
	Arch          string          `json:"arch"`
	ClientVersion string          `json:"clientVersion"`
	PublicJWK     EcP256PublicJwk `json:"publicJwk"`
	CodeChallenge string          `json:"codeChallenge"`
}

type deviceStartResponse struct {
	EnrollmentID    string `json:"enrollmentId"`
	UserCode        string `json:"userCode"`
	VerificationURL string `json:"verificationUrl"`
	ExpiresAt       string `json:"expiresAt"`
}

type devicePollResponse struct {
	Status       string `json:"status"`
	ExchangeCode string `json:"exchangeCode,omitempty"`
}

type deviceCompleteRequest struct {
	EnrollmentID string `json:"enrollmentId"`
	ExchangeCode string `json:"exchangeCode"`
	CodeVerifier string `json:"codeVerifier"`
}

type deviceCompleteBootstrapRequest struct {
	BootstrapCode string          `json:"bootstrapCode"`
	DeviceName    string          `json:"deviceName"`
	OS            string          `json:"os"`
	Arch          string          `json:"arch"`
	ClientVersion string          `json:"clientVersion"`
	PublicJWK     EcP256PublicJwk `json:"publicJwk"`
}

type deviceCompleteResponse struct {
	DeviceID           string                    `json:"deviceId"`
	AccessToken        string                    `json:"accessToken"`
	RefreshToken       string                    `json:"refreshToken"`
	ExpiresIn          int                       `json:"expiresIn"`
	GatewayURL         string                    `json:"gatewayUrl"`
	OTLPEndpoint       string                    `json:"otlpEndpoint,omitempty"`
	BrokerURL          string                    `json:"brokerUrl,omitempty"`
	UserEmail          string                    `json:"userEmail"`
	DisplayName        string                    `json:"displayName,omitempty"`
	TeamName           string                    `json:"teamName,omitempty"`
	CohortExpiresAt    string                    `json:"cohortExpiresAt,omitempty"`
	AllowedModels      []AllowedModelEntry       `json:"allowedModels,omitempty"`
	CopilotSettings    *CopilotSettings          `json:"copilotSettings,omitempty"`
	ClaudeCodeSettings *BrokerClaudeCodeSettings `json:"claudeCodeSettings,omitempty"`
	CodexSettings      *BrokerCodexSettings      `json:"codexSettings,omitempty"`
}

type revokeRequest struct {
	DeviceID     string `json:"deviceId"`
	RefreshToken string `json:"refreshToken,omitempty"`
}

func main() {
	cleanupStaleWindowsUpdateBinary()
	if err := runCLI(os.Args[1:]); err != nil {
		var exitErr *ExitCodeError
		if errors.As(err, &exitErr) {
			os.Exit(exitErr.Code)
		}
		fmt.Fprintf(os.Stderr, "Error: %v\n", err)
		os.Exit(1)
	}
}

func runCLI(args []string) error {
	profileFlag, allowFileStore, cleanArgs, err := extractGlobalFlags(args)
	if err != nil {
		return err
	}
	if profileFlag != "" {
		if err := SetActiveProfileOverride(profileFlag); err != nil {
			return err
		}
		defer func() { _ = SetActiveProfileOverride("") }()
	}
	if allowFileStore {
		SetAllowFileStoreOverride(true)
		defer SetAllowFileStoreOverride(false)
	}

	if len(cleanArgs) == 0 {
		printUsage(os.Stdout)
		return nil
	}

	if strings.HasPrefix(strings.ToLower(cleanArgs[0]), "agy-connect:") {
		return cmdEnrollURI(cleanArgs)
	}

	switch cleanArgs[0] {
	case "login":
		return cmdLogin(cleanArgs[1:])
	case "admin":
		return cmdAdmin(cleanArgs[1:])
	case "profile":
		return cmdProfile(cleanArgs[1:])
	case "update":
		return cmdUpdate(cleanArgs[1:])
	case "enroll-uri":
		return cmdEnrollURI(cleanArgs[1:])
	case "serve":
		return cmdServe(cleanArgs[1:])
	case "service":
		return cmdService(cleanArgs[1:])
	case "print-key":
		return cmdPrintKey(cleanArgs[1:])
	case "status":
		return cmdStatus(cleanArgs[1:])
	case "usage", "monitor", "top":
		return cmdUsage(cleanArgs[1:])
	case "topup":
		return cmdTopUp(cleanArgs[1:])
	case "wrap":
		return cmdWrap(cleanArgs[1:])
	case "shell-init":
		return cmdShellInit(cleanArgs[1:])
	case "doctor":
		return cmdDoctor(cleanArgs[1:])
	case "env":
		return cmdEnv(cleanArgs[1:])
	case "revert":
		return cmdRevert(cleanArgs[1:], false)
	case "uninstall":
		return cmdRevert(cleanArgs[1:], true)
	case "logout":
		return cmdLogout(cleanArgs[1:])
	case "version", "--version", "-v":
		fmt.Printf("agy-connect %s (%s/%s)\n", Version, runtime.GOOS, runtime.GOARCH)
		return nil
	case "help", "--help", "-h":
		printUsage(os.Stdout)
		return nil
	default:
		printUsage(os.Stderr)
		return fmt.Errorf("unknown command %q", cleanArgs[0])
	}
}

// extractGlobalProfileFlag extracts `--profile <name>` or `--profile=<name>` from args
// (stopping before `--` or child args of `wrap`), validating the profile name.
func extractGlobalProfileFlag(args []string) (string, []string, error) {
	profile, _, rest, err := extractGlobalFlags(args)
	return profile, rest, err
}

func extractGlobalFlags(args []string) (string, bool, []string, error) {
	var profile string
	var allowFileStore bool
	out := make([]string, 0, len(args))
	inWrapChild := false
	seenCmd := ""

	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			out = append(out, args[i:]...)
			break
		}
		if inWrapChild {
			out = append(out, arg)
			continue
		}
		if arg == "--allow-file-store" || arg == "-allow-file-store" {
			allowFileStore = true
			continue
		}
		if arg == "--profile" || arg == "-profile" {
			if i+1 >= len(args) {
				return "", false, nil, errors.New("--profile requires a profile name argument")
			}
			val, err := ValidateProfileName(args[i+1])
			if err != nil {
				return "", false, nil, err
			}
			profile = val
			i++
			continue
		}
		if strings.HasPrefix(arg, "--profile=") {
			val, err := ValidateProfileName(strings.TrimPrefix(arg, "--profile="))
			if err != nil {
				return "", false, nil, err
			}
			profile = val
			continue
		}
		if strings.HasPrefix(arg, "-profile=") {
			val, err := ValidateProfileName(strings.TrimPrefix(arg, "-profile="))
			if err != nil {
				return "", false, nil, err
			}
			profile = val
			continue
		}

		if seenCmd == "" && !strings.HasPrefix(arg, "-") {
			seenCmd = arg
		} else if seenCmd == "wrap" && !strings.HasPrefix(arg, "-") {
			inWrapChild = true
		}
		out = append(out, arg)
	}
	return profile, allowFileStore, out, nil
}

func printUsage(w io.Writer) {
	fmt.Fprintf(w, `agy-connect %s — Zero-Key-Exposure Antigravity DPoP Device Broker CLI

Usage:
  agy-connect [--profile <name>] <command> [options]
  agy-connect <agy-connect://enroll?...>

Global Flags:
  --profile <name>    Select a named gateway profile ([a-z0-9_-]{1,32}; overrides
                      AGY_CONNECT_PROFILE and ~/.config/antigravity/active_profile).
  --allow-file-store  Explicitly permit the obfuscation-only EncryptedFileStore fallback
                      when no OS keychain is available (headless Linux; also AGY_ALLOW_FILE_STORE=1).

Commands:
  login       Enroll this workstation via browser SSO, partner bootstrap code, or
              headless CI/CD OIDC workload exchange (--oidc-token-env / --oidc-token-stdin).
  admin       Declarative GitOps tenant config management (export | apply --file <config.json>).
  profile     Manage named gateway profiles (list | use <name> | delete <name>).
  update      Check for CLI updates or perform an Ed25519 + SHA-256 verified self-update.
  enroll-uri  Handle an agy-connect://enroll?... deep link with strict HTTPS &
              compile-time pinned host validation, user confirmation, and backup.
  serve       Run the hardened 127.0.0.1 loopback DPoP proxy daemon.
  service     Manage the OS-native user background service (install | uninstall | status).
  print-key   Print a scoped derived key for a supported CLI tool (--surface claude-code|codex|copilot-cli|otlp).
  status      Show local proxy health, live spend/cap summary, active profile, and agy CLI path.
  usage       Open the live individual usage monitor TUI (aliases: monitor, top; flags: --once, --json, --prompt).
  topup       Request a temporary budget top-up (--amount, --reason, --scope user|team|bu, --team, --days, --json).
  wrap        Execute the real 'agy' CLI and print a concise dim 1-line usage footer to stderr.
  shell-init  Print opt-in zsh, bash, or powershell hook snippets for 'agy' wrapping and prompt segment.
  doctor      Run end-to-end diagnostics (credentials, local proxy, gateway TLS, config, agy CLI).
  env         Print copy-ready environment variables (e.g. --format jetbrains for JetBrains/Zed ACP).
  revert      Revoke device, stop service, clear Keychain, and restore original config cleanly.
  uninstall   Alias for 'revert' (cleanly restores original config and removes background service).
  logout      Revoke device server-side and clear OS Keychain without uninstalling the binary.
  version     Print version information.

The GitHub Copilot CLI gets your company models while 'serve' runs. 'agy-connect status' shows how to start it.

Run 'agy-connect <command> --help' for command-specific flags.
`, Version)
}

func cmdLogin(args []string) error {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	controlPlaneURL := fs.String("control-plane", "", "Control Plane base URL (e.g. https://ai-portal.example.com)")
	brokerURLFlag := fs.String("broker-url", "", "Optional Broker API base URL override (e.g. https://gateway.example.com/agy-broker)")
	gatewayURLFlag := fs.String("gateway-url", "", "Optional Gateway base URL override")
	gatewayAliasFlag := fs.String("gateway", "", "Alias for --gateway-url (e.g. https://gateway.example.com)")
	bootstrapCode := fs.String("code", "", "Optional 5-minute Partner Portal bootstrap code for seamless 1-step enrollment")
	oidcTokenFlag := fs.String("oidc-token", "", "DEPRECATED: Headless CI/CD OIDC JWT on CLI args (requires --allow-insecure-cli-token; prefer --oidc-token-env or --oidc-token-stdin)")
	oidcTokenEnvFlag := fs.String("oidc-token-env", "", "Environment variable holding a CI/CD OIDC JWT (e.g. ACTIONS_ID_TOKEN_REQUEST_TOKEN)")
	oidcTokenStdinFlag := fs.Bool("oidc-token-stdin", false, "Read a CI/CD OIDC JWT from stdin")
	allowCLITokenFlag := fs.Bool("allow-insecure-cli-token", false, "Explicitly permit the deprecated --oidc-token CLI flag")
	allowInsecureLocalhost := fs.Bool("allow-insecure-localhost", false, "Allow http:// URLs strictly for localhost or 127.0.0.1 (testing only)")
	saIDFlag := fs.String("sa-id", "", "Optional CI/CD workload service account ID for OIDC workload exchange")
	asJSON := fs.Bool("json", false, "Output headless workload login summary as JSON")
	port := fs.Int("port", DefaultListenPort, "Local loopback proxy port (127.0.0.1:<port>)")
	noBrowser := fs.Bool("no-browser", false, "Do not open the OS browser automatically (print verification URL & code)")
	noService := fs.Bool("no-service", false, "Do not install or start the user background service")
	noOtel := fs.Bool("no-otel", false, "Skip configuring OTLP client telemetry env vars in gateway.env")
	exportStandardOtel := fs.Bool("export-standard-otel", false, "Also export standard OTEL_EXPORTER_OTLP_* env vars alongside ANTIGRAVITY_OTEL_EXPORTER_OTLP_*")
	noAttribution := fs.Bool("no-attribution", false, "Disable automatic workspace attribution headers and .agy-project reading (explicit AGY_TEAM_ID still applies)")
	deviceNameFlag := fs.String("device-name", "", "Optional device display name override (defaults to hostname)")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	cpURL := strings.TrimRight(strings.TrimSpace(*controlPlaneURL), "/")
	gwURLFlag := strings.TrimRight(strings.TrimSpace(*gatewayURLFlag), "/")
	gwAlias := strings.TrimRight(strings.TrimSpace(*gatewayAliasFlag), "/")
	if gwURLFlag == "" {
		gwURLFlag = gwAlias
	} else if gwAlias != "" && gwAlias != gwURLFlag {
		return errors.New("conflicting values passed to --gateway and --gateway-url")
	}

	oidcToken := strings.TrimSpace(*oidcTokenFlag)
	oidcTokenEnv := strings.TrimSpace(*oidcTokenEnvFlag)
	oidcSources := 0
	if oidcToken != "" {
		oidcSources++
	}
	if oidcTokenEnv != "" {
		oidcSources++
	}
	if *oidcTokenStdinFlag {
		oidcSources++
	}
	if oidcSources > 1 {
		return errors.New("specify only one of --oidc-token, --oidc-token-env, or --oidc-token-stdin")
	}
	if oidcToken != "" {
		if !*allowCLITokenFlag {
			return errors.New("--oidc-token on the command line is deprecated and disabled by default (exposes JWTs in process lists and shell history); use --oidc-token-env, --oidc-token-stdin, or pass --allow-insecure-cli-token")
		}
		fmt.Fprintln(os.Stderr, "[WARN] --oidc-token is deprecated and may expose credentials in process arguments; prefer --oidc-token-env or --oidc-token-stdin.")
	}
	if *oidcTokenStdinFlag {
		rawTok, readErr := readBoundedBody(os.Stdin, 64*1024)
		if readErr != nil {
			return fmt.Errorf("read OIDC token from stdin: %w", readErr)
		}
		oidcToken = strings.TrimSpace(string(rawTok))
		if oidcToken == "" {
			return errors.New("no OIDC token provided on stdin")
		}
	}
	if oidcToken != "" || oidcTokenEnv != "" {
		res, err := runWorkloadLogin(context.Background(), workloadLoginOptions{
			ControlPlaneURL:        cpURL,
			BrokerURL:              strings.TrimSpace(*brokerURLFlag),
			GatewayURL:             gwURLFlag,
			OIDCToken:              oidcToken,
			OIDCTokenEnv:           oidcTokenEnv,
			SAID:                   strings.TrimSpace(*saIDFlag),
			NoOtel:                 *noOtel,
			ExportStandardOtel:     *exportStandardOtel,
			NoAttribution:          *noAttribution,
			AsJSON:                 *asJSON,
			PinnedHostsCSV:         PinnedBrokerHosts,
			AllowInsecureLocalhost: *allowInsecureLocalhost,
		})
		if err != nil {
			return err
		}
		if *asJSON {
			enc := json.NewEncoder(os.Stdout)
			enc.SetIndent("", "  ")
			return enc.Encode(res)
		}
		return nil
	}

	if *port < 1 || *port > 65535 {
		return fmt.Errorf("--port must be between 1 and 65535 (got %d)", *port)
	}

	brokerURL := resolveBrokerURL(cpURL, strings.TrimSpace(*brokerURLFlag), gwURLFlag)
	if brokerURL == "" {
		return errors.New("at least one of --control-plane, --broker-url, or --gateway / --gateway-url is required")
	}

	return runBootstrapEnrollment(enrollmentOptions{
		ControlPlaneURL:    cpURL,
		BrokerURL:          brokerURL,
		GatewayURL:         gwURLFlag,
		GatewayExplicit:    gwURLFlag != "",
		BootstrapCode:      strings.TrimSpace(*bootstrapCode),
		Port:               *port,
		NoBrowser:          *noBrowser,
		NoService:          *noService,
		NoOtel:             *noOtel,
		ExportStandardOtel: *exportStandardOtel,
		NoAttribution:      *noAttribution,
		DeviceName:             strings.TrimSpace(*deviceNameFlag),
		PinnedHostsCSV:         PinnedBrokerHosts,
		AllowInsecureLocalhost: *allowInsecureLocalhost,
	})
}

type enrollmentOptions struct {
	ControlPlaneURL        string
	BrokerURL              string
	GatewayURL             string
	GatewayExplicit        bool
	BootstrapCode          string
	Port                   int
	NoBrowser              bool
	NoService              bool
	NoOtel                 bool
	ExportStandardOtel     bool
	NoAttribution          bool
	DeviceName             string
	PinnedHostsCSV         string
	ManagedSettingsPaths   []string
	AllowInsecureLocalhost bool

	// Optional dependency overrides for deterministic unit testing.
	HomeDir           string
	Store             SecretStore
	HTTPClient        *http.Client
	InstallSvc        func(binaryPath string, port int, homeDir string) (*ServiceInstallResult, error)
	FetchHealthFn     func(port int) (*HealthResponse, error)
	FindFreePortFn    func(startPort int) (int, error)
	VerifyServiceFn   func(ctx context.Context, cfgMgr *ConfigManager, creds *StoredCredentials, port int) error
	HealthWaitTimeout time.Duration
	Stdout            io.Writer
	Stderr            io.Writer
}

func runBootstrapEnrollment(opts enrollmentOptions) error {
	if opts.Port < 1 || opts.Port > 65535 {
		return fmt.Errorf("--port must be between 1 and 65535 (got %d)", opts.Port)
	}
	if strings.TrimSpace(opts.BrokerURL) == "" {
		return errors.New("broker URL is required")
	}

	policy, err := loadEffectiveHostPolicy(opts.PinnedHostsCSV, nil, opts.ManagedSettingsPaths)
	if err != nil {
		return fmt.Errorf("load managed host policy: %w", err)
	}
	if policy.RequirePinned && len(policy.Patterns) == 0 {
		return errors.New("pinned broker host policy allows zero hosts after managed settings intersection")
	}
	var pinnedPatterns []string
	if policy.RequirePinned {
		pinnedPatterns = policy.Patterns
	}
	// Always validate HTTPS (unless --allow-insecure-localhost for loopback) and pinned host policy.
	if _, _, pinErr := validateEnrollEndpointURL("broker", opts.BrokerURL, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
		return fmt.Errorf("broker URL failed security/pinned host policy: %w", pinErr)
	}
	if strings.TrimSpace(opts.GatewayURL) != "" {
		if _, _, pinErr := validateEnrollEndpointURL("gateway", opts.GatewayURL, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
			return fmt.Errorf("gateway URL failed security/pinned host policy: %w", pinErr)
		}
	}
	if strings.TrimSpace(opts.ControlPlaneURL) != "" {
		if _, _, pinErr := validateEnrollEndpointURL("controlPlane", opts.ControlPlaneURL, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
			return fmt.Errorf("controlPlane URL failed security/pinned host policy: %w", pinErr)
		}
	}

	stdout := opts.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stderr := opts.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}

	homeDir := opts.HomeDir
	if homeDir == "" {
		var err error
		homeDir, err = os.UserHomeDir()
		if err != nil {
			return fmt.Errorf("resolve home directory: %w", err)
		}
	}
	cfgMgr := NewConfigManager(homeDir)

	store := opts.Store
	if store == nil {
		var err error
		store, err = DefaultSecretStore()
		if err != nil {
			return err
		}
	}

	// 1. Take automatic pre-install backup BEFORE any modification.
	_, createdBackup, err := cfgMgr.EnsureBackup()
	if err != nil {
		return fmt.Errorf("pre-install backup failed: %w", err)
	}
	if createdBackup {
		fmt.Fprintf(stdout, "[OK] Backed up pre-install Antigravity configuration to %s\n", cfgMgr.BackupDir())
	} else {
		fmt.Fprintf(stdout, "[OK] Existing pre-install backup preserved in %s\n", cfgMgr.BackupDir())
	}

	// 2. Load existing P-256 keypair + localSecret from OS Keychain, or generate fresh ones.
	var privKey *ecdsa.PrivateKey
	var localSecret string
	if existing, loadErr := store.Load(); loadErr == nil && existing != nil {
		if k, keyErr := existing.PrivateKey(); keyErr == nil {
			privKey = k
		}
		if existing.LocalSecret != "" {
			localSecret = existing.LocalSecret
		}
	}
	if privKey == nil {
		privKey, err = GenerateP256KeyPair()
		if err != nil {
			return err
		}
	}
	if localSecret == "" {
		localSecret, err = GenerateRandomBase64URL(32)
		if err != nil {
			return fmt.Errorf("generate local secret: %w", err)
		}
	}

	pubJWK, err := PublicJWKFromKey(&privKey.PublicKey)
	if err != nil {
		return err
	}
	privPKCS8, err := EncodePrivateKeyPKCS8Base64(privKey)
	if err != nil {
		return err
	}

	deviceName := strings.TrimSpace(opts.DeviceName)
	if deviceName == "" {
		if h, hErr := os.Hostname(); hErr == nil && strings.TrimSpace(h) != "" {
			deviceName = strings.TrimSpace(h)
		} else {
			deviceName = "workstation"
		}
	}

	httpClient := opts.HTTPClient
	if httpClient == nil {
		httpClient = newUpstreamHTTPClient()
		httpClient.Timeout = 30 * time.Second
	}
	ctx := context.Background()

	var enrolled *deviceCompleteResponse
	code := strings.TrimSpace(opts.BootstrapCode)
	if code != "" {
		fmt.Fprintln(stdout, "==> Completing seamless Partner Portal bootstrap enrollment...")
		enrolled, err = completeBootstrapEnrollment(ctx, httpClient, opts.BrokerURL, privKey, deviceCompleteBootstrapRequest{
			BootstrapCode: code,
			DeviceName:    deviceName,
			OS:            runtime.GOOS,
			Arch:          runtime.GOARCH,
			ClientVersion: Version,
			PublicJWK:     pubJWK,
		})
		if err != nil {
			return err
		}
	} else {
		enrolled, err = runInteractiveDeviceEnrollment(ctx, httpClient, opts.BrokerURL, privKey, pubJWK, deviceName, opts.NoBrowser, policy, opts.AllowInsecureLocalhost)
		if err != nil {
			return err
		}
	}

	finalBrokerURL := strings.TrimRight(strings.TrimSpace(opts.BrokerURL), "/")
	if strings.TrimSpace(enrolled.BrokerURL) != "" {
		candidateBroker := strings.TrimRight(strings.TrimSpace(enrolled.BrokerURL), "/")
		if _, _, pinErr := validateEnrollEndpointURL("broker", candidateBroker, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
			return fmt.Errorf("server-returned brokerUrl failed security policy: %w", pinErr)
		}
		finalBrokerURL = candidateBroker
	}

	finalGatewayURL := strings.TrimRight(strings.TrimSpace(enrolled.GatewayURL), "/")
	if opts.GatewayExplicit && strings.TrimSpace(opts.GatewayURL) != "" {
		finalGatewayURL = strings.TrimRight(strings.TrimSpace(opts.GatewayURL), "/")
	} else if finalGatewayURL == "" && strings.TrimSpace(opts.GatewayURL) != "" {
		finalGatewayURL = strings.TrimRight(strings.TrimSpace(opts.GatewayURL), "/")
	}
	if finalGatewayURL == "" {
		return errors.New("broker enrollment succeeded but gatewayUrl was empty; re-run with --gateway-url")
	}
	if _, _, pinErr := validateEnrollEndpointURL("gateway", finalGatewayURL, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
		return fmt.Errorf("server-returned gatewayUrl failed security policy: %w", pinErr)
	}

	// 2b. Port ownership verification (EUX-07): detect if a different agy-connect device or
	// another non-agy-connect program already owns the requested loopback port.
	fetchHealth := opts.FetchHealthFn
	if fetchHealth == nil {
		fetchHealth = func(p int) (*HealthResponse, error) {
			return fetchLocalHealthWithSecret(p, localSecret, 2*time.Second)
		}
	}
	findFreePort := opts.FindFreePortFn
	if findFreePort == nil {
		findFreePort = findAvailableLoopbackPort
	}
	healthWaitTimeout := opts.HealthWaitTimeout
	if healthWaitTimeout <= 0 {
		healthWaitTimeout = 3 * time.Second
	}

	targetPort := opts.Port
	portConflict := false
	occupiedByOther := false
	var existingHealth *HealthResponse
	var hErr error
	if opts.FetchHealthFn != nil {
		existingHealth, hErr = fetchHealth(targetPort)
		if (hErr != nil || !isHealthyProxyResponse(existingHealth)) && !isLoopbackPortAvailable(targetPort) {
			occupiedByOther = true
		}
	} else if !isLoopbackPortAvailable(targetPort) {
		existingHealth, hErr = fetchHealth(targetPort)
		if hErr != nil || !isHealthyProxyResponse(existingHealth) {
			occupiedByOther = true
		}
	}

	if occupiedByOther {
		altPort, pErr := findFreePort(targetPort + 1)
		if pErr != nil {
			return fmt.Errorf("port 127.0.0.1:%d is already in use by another program and no free loopback port was found: %w", targetPort, pErr)
		}
		// Unconditionally rotate localSecret whenever another listener occupies the port.
		rotatedSecret, rErr := GenerateRandomBase64URL(32)
		if rErr != nil {
			return fmt.Errorf("rotate local secret after port conflict: %w", rErr)
		}
		localSecret = rotatedSecret
		fmt.Fprintf(stderr, "[WARN] Port 127.0.0.1:%d is already in use by another program; rotated local secret and switching to available loopback port 127.0.0.1:%d.\n", targetPort, altPort)
		targetPort = altPort
	} else if hErr == nil && isForeignProxyHealth(existingHealth, enrolled.DeviceID) {
		portConflict = true
		// Unconditionally rotate localSecret whenever a foreign proxy is detected on the port.
		rotatedSecret, rErr := GenerateRandomBase64URL(32)
		if rErr != nil {
			return fmt.Errorf("rotate local secret after foreign proxy detection: %w", rErr)
		}
		localSecret = rotatedSecret
		foreignLabel := existingHealth.DeviceID
		if foreignLabel == "" {
			foreignLabel = "another local proxy"
		}
		fmt.Fprintf(stderr,
			"[WARN] Port 127.0.0.1:%d is currently serving a different agy-connect device (%s != %s); rotated local secret.\n",
			targetPort, foreignLabel, enrolled.DeviceID,
		)
		if opts.NoService {
			if altPort, pErr := findFreePort(targetPort + 1); pErr == nil && altPort != targetPort {
				fmt.Fprintf(stderr, "[WARN] Switching to available loopback port 127.0.0.1:%d to avoid hitting a foreign proxy.\n", altPort)
				targetPort = altPort
				portConflict = false
			}
		}
	}

	// 3. Save rotating refresh token + P-256 keypair in OS Keychain (ZERO static key, ZERO access token persisted).
	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: privPKCS8,
		DeviceID:              enrolled.DeviceID,
		RefreshToken:          enrolled.RefreshToken,
		ControlPlaneURL:       opts.ControlPlaneURL,
		BrokerURL:             finalBrokerURL,
		GatewayURL:            finalGatewayURL,
		OTLPEndpoint:          enrolled.OTLPEndpoint,
		UserEmail:             enrolled.UserEmail,
		DisplayName:           enrolled.DisplayName,
		TeamName:              enrolled.TeamName,
		CohortExpiresAt:       enrolled.CohortExpiresAt,
		LocalSecret:           localSecret,
		Port:                  targetPort,
		NoOtel:                opts.NoOtel,
		ExportStandardOtel:    opts.ExportStandardOtel,
		NoAttribution:         opts.NoAttribution,
		AllowedModels:         normalizeAllowedModels(enrolled.AllowedModels),
		CopilotSettings:       cloneCopilotSettings(enrolled.CopilotSettings),
		ClaudeCodeSettings:    cloneClaudeCodeSettings(enrolled.ClaudeCodeSettings),
		CodexSettings:         cloneCodexSettings(enrolled.CodexSettings),
		UpdatedAt:             time.Now().UTC().Format(time.RFC3339),
	}
	if err := store.Save(creds); err != nil {
		return fmt.Errorf("save credentials to %s: %w", store.BackendName(), err)
	}
	if activeProfile, pErr := ResolveActiveProfile(homeDir); pErr == nil {
		_ = RecordProfileMetadata(homeDir, activeProfile, creds)
	}
	fmt.Fprintf(stdout, "[OK] Stored device credentials in %s (zero static API keys on disk)\n", store.BackendName())

	// 4. Merge ~/.gemini/config/config.json (0600) + write ~/.config/antigravity/gateway.env (0600).
	applyOpts := ApplyConfigOptions{
		Port:               targetPort,
		LocalSecret:        localSecret,
		NoOtel:             opts.NoOtel,
		ExportStandardOtel: opts.ExportStandardOtel,
		NoAttribution:      opts.NoAttribution,
		AllowedModels:      enrolled.AllowedModels,
	}
	if err := cfgMgr.ApplyConfig(applyOpts); err != nil {
		return fmt.Errorf("configure Antigravity local settings: %w", err)
	}
	// Take ownership of config.json from the VS Code extension (keep original-config.json and metadata.json).
	cfgMgr.ClearVSCodeExtensionRoutingFiles()
	fmt.Fprintf(stdout, "[OK] Updated %s and %s (0600)\n", cfgMgr.GeminiConfigPath(), cfgMgr.GatewayEnvPath())
	syncClaudeCodeAfterLogin(cfgMgr, targetPort, localSecret, enrolled.ClaudeCodeSettings, stdout, stderr)
	syncCodexAfterLogin(cfgMgr, targetPort, localSecret, enrolled.CodexSettings, codexModelsFromAllowed(enrolled.AllowedModels), stdout, stderr)

	// 5. Install & start user background service unless --no-service.
	if !opts.NoService {
		installSvc := opts.InstallSvc
		if installSvc == nil {
			installSvc = InstallUserService
		}
		if portConflict {
			fmt.Fprintf(stdout, "==> Restarting managed background service to reclaim 127.0.0.1:%d...\n", targetPort)
		}
		svcRes, svcErr := installSvc("", targetPort, homeDir)
		needFallbackPort := false
		foreignDeviceID := ""
		serviceReady := false

		if svcErr != nil {
			fmt.Fprintf(stderr, "[WARN] Background service setup failed: %v\n", svcErr)
			if h, hErr := fetchHealth(targetPort); hErr == nil && isForeignProxyHealth(h, creds.DeviceID) {
				needFallbackPort = true
				foreignDeviceID = h.DeviceID
			} else {
				fmt.Fprintf(stderr, "       Start the local proxy manually with: agy-connect serve --port %d\n", targetPort)
			}
		} else {
			fmt.Fprintf(stdout, "[OK] Configured %s service (%s)\n", svcRes.Manager, svcRes.Target)
			for _, w := range svcRes.Warnings {
				fmt.Fprintf(stderr, "[WARN] %s\n", w)
			}
			if svcRes.Started {
				h, matched := waitForLocalHealthDevice(targetPort, creds.DeviceID, healthWaitTimeout, fetchHealth)
				if matched {
					serviceReady = true
					fmt.Fprintf(stdout, "[OK] Local DPoP proxy is healthy at http://127.0.0.1:%d (device=%s)\n", targetPort, creds.DeviceID)
				} else if isForeignProxyHealth(h, creds.DeviceID) {
					needFallbackPort = true
					foreignDeviceID = h.DeviceID
				} else {
					fmt.Fprintf(stdout, "[INFO] Service started; verify readiness shortly with: agy-connect status\n")
				}
			} else if portConflict {
				if h, hErr := fetchHealth(targetPort); hErr == nil && isForeignProxyHealth(h, creds.DeviceID) {
					needFallbackPort = true
					foreignDeviceID = h.DeviceID
				}
			}
		}

		// If the port is still held by a foreign proxy after restart, pick an available loopback port.
		if needFallbackPort {
			if foreignDeviceID == "" {
				foreignDeviceID = "another local proxy"
			}
			if altPort, pErr := findFreePort(targetPort + 1); pErr == nil && altPort != targetPort {
				rotatedSecret, rErr := GenerateRandomBase64URL(32)
				if rErr != nil {
					return fmt.Errorf("rotate local secret for fallback port: %w", rErr)
				}
				localSecret = rotatedSecret
				fmt.Fprintf(stderr,
					"[WARN] Port 127.0.0.1:%d is still owned by foreign device %s; rotated local secret and switching to available port 127.0.0.1:%d.\n",
					targetPort, foreignDeviceID, altPort,
				)
				targetPort = altPort
				creds.Port = targetPort
				creds.LocalSecret = localSecret
				creds.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
				if err := store.Save(creds); err != nil {
					return fmt.Errorf("update credentials port in %s: %w", store.BackendName(), err)
				}
				applyOpts.Port = targetPort
				applyOpts.LocalSecret = localSecret
				if err := cfgMgr.ApplyConfig(applyOpts); err != nil {
					return fmt.Errorf("update Antigravity config for fallback port %d: %w", targetPort, err)
				}
				cfgMgr.ClearVSCodeExtensionRoutingFiles()
				syncClaudeCodeAfterLogin(cfgMgr, targetPort, localSecret, enrolled.ClaudeCodeSettings, stdout, stderr)
				syncCodexAfterLogin(cfgMgr, targetPort, localSecret, enrolled.CodexSettings, codexModelsFromAllowed(enrolled.AllowedModels), stdout, stderr)
				if svcRes2, svcErr2 := installSvc("", targetPort, homeDir); svcErr2 != nil {
					fmt.Fprintf(stderr, "[WARN] Background service setup on fallback port %d failed: %v\n", targetPort, svcErr2)
					fmt.Fprintf(stderr, "       Start the local proxy manually with: agy-connect serve --port %d\n", targetPort)
				} else {
					fmt.Fprintf(stdout, "[OK] Reconfigured %s service for http://127.0.0.1:%d\n", svcRes2.Manager, targetPort)
					if svcRes2.Started {
						if _, matched := waitForLocalHealthDevice(targetPort, creds.DeviceID, healthWaitTimeout, fetchHealth); matched {
							serviceReady = true
							fmt.Fprintf(stdout, "[OK] Local DPoP proxy is healthy at http://127.0.0.1:%d (device=%s)\n", targetPort, creds.DeviceID)
						}
					}
				}
			}
		}

		if serviceReady {
			verifySvc := opts.VerifyServiceFn
			if verifySvc == nil {
				verifySvc = verifyLocalServiceGatewayConnectivity
			}
			if verifyErr := verifySvc(ctx, cfgMgr, creds, targetPort); verifyErr != nil {
				fmt.Fprintf(stderr, "[ERROR] Local service could not reach the Gateway: %v\n", verifyErr)
				fmt.Fprintf(stderr, "        Run 'agy-connect doctor' and check your proxy settings.\n")
				return fmt.Errorf("local service could not reach the Gateway; run 'agy-connect doctor' and check your proxy settings: %w", verifyErr)
			}
			fmt.Fprintf(stdout, "[OK] Verified Gateway connectivity through local service at http://127.0.0.1:%d\n", targetPort)
		}
	}

	fmt.Fprintln(stdout, "")
	fmt.Fprintln(stdout, "AI Enterprise Gateway enrollment complete.")
	fmt.Fprintf(stdout, "  User:         %s", creds.UserEmail)
	if creds.TeamName != "" {
		fmt.Fprintf(stdout, " (Team: %s)", creds.TeamName)
	}
	fmt.Fprintln(stdout)
	fmt.Fprintf(stdout, "  Device ID:    %s\n", creds.DeviceID)
	fmt.Fprintf(stdout, "  Gateway URL:  %s\n", creds.GatewayURL)
	fmt.Fprintf(stdout, "  Local Proxy:  http://127.0.0.1:%d\n", targetPort)
	fmt.Fprintf(stdout, "  Revert any time: agy-connect revert --yes\n")
	return nil
}

func resolveBrokerURL(controlPlaneURL, brokerURLFlag, gatewayURLFlag string) string {
	if brokerURLFlag != "" {
		return strings.TrimRight(brokerURLFlag, "/")
	}
	if controlPlaneURL != "" {
		return strings.TrimRight(controlPlaneURL, "/") + "/api/v1/broker"
	}
	if gatewayURLFlag != "" {
		return strings.TrimRight(gatewayURLFlag, "/") + "/agy-broker"
	}
	return ""
}

func completeBootstrapEnrollment(
	ctx context.Context,
	httpClient *http.Client,
	brokerURL string,
	privKey *ecdsa.PrivateKey,
	payload deviceCompleteBootstrapRequest,
) (*deviceCompleteResponse, error) {
	endpoint := strings.TrimRight(brokerURL, "/") + "/device/complete-bootstrap"
	// Per wire contract: `ath` is omitted on /device/complete-bootstrap.
	dpopProof, err := SignDPoPProof(privKey, http.MethodPost, endpoint, "", time.Now().UTC())
	if err != nil {
		return nil, err
	}
	var out deviceCompleteResponse
	if err := postJSON(ctx, httpClient, endpoint, payload, dpopProof, &out); err != nil {
		return nil, fmt.Errorf("bootstrap enrollment failed: %w", err)
	}
	if out.DeviceID == "" || out.RefreshToken == "" {
		return nil, errors.New("broker returned incomplete bootstrap enrollment response")
	}
	return &out, nil
}

func validateVerificationURL(rawURL string, policy *effectiveHostPolicy, allowInsecureLocalhost bool) error {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || containsControlChars(trimmed) || strings.ContainsAny(trimmed, " \t") {
		return errors.New("broker verificationUrl is empty or contains invalid whitespace/control characters")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Opaque != "" || u.Host == "" {
		return fmt.Errorf("broker verificationUrl is malformed: %q", rawURL)
	}
	if u.User != nil {
		return errors.New("broker verificationUrl must not contain userinfo")
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" || !isValidEndpointHostname(host) {
		return fmt.Errorf("broker verificationUrl has invalid hostname %q", u.Hostname())
	}
	switch scheme {
	case "https":
	case "http":
		if !allowInsecureLocalhost || !isLoopbackLocalhostName(host) {
			return fmt.Errorf("broker verificationUrl must use https:// (got %q)", rawURL)
		}
	default:
		return fmt.Errorf("broker verificationUrl must use https:// (got scheme %q)", u.Scheme)
	}
	if policy != nil {
		if err := policy.checkHost("verificationUrl", host); err != nil {
			return err
		}
	}
	return nil
}

func runInteractiveDeviceEnrollment(
	ctx context.Context,
	httpClient *http.Client,
	brokerURL string,
	privKey *ecdsa.PrivateKey,
	pubJWK EcP256PublicJwk,
	deviceName string,
	noBrowser bool,
	policy *effectiveHostPolicy,
	allowInsecureLocalhost bool,
) (*deviceCompleteResponse, error) {
	verifier, challenge, err := GeneratePKCE()
	if err != nil {
		return nil, err
	}

	startURL := strings.TrimRight(brokerURL, "/") + "/device/start"
	var startResp deviceStartResponse
	if err := postJSON(ctx, httpClient, startURL, deviceStartRequest{
		DeviceName:    deviceName,
		OS:            runtime.GOOS,
		Arch:          runtime.GOARCH,
		ClientVersion: Version,
		PublicJWK:     pubJWK,
		CodeChallenge: challenge,
	}, "", &startResp); err != nil {
		return nil, fmt.Errorf("start device enrollment: %w", err)
	}
	if startResp.EnrollmentID == "" || startResp.VerificationURL == "" {
		return nil, errors.New("broker /device/start returned empty enrollmentId or verificationUrl")
	}
	if err := validateVerificationURL(startResp.VerificationURL, policy, allowInsecureLocalhost); err != nil {
		return nil, err
	}

	fmt.Println("")
	fmt.Println("Complete workstation sign-in in your browser:")
	fmt.Printf("  URL:  %s\n", startResp.VerificationURL)
	if startResp.UserCode != "" {
		fmt.Printf("  Code: %s\n", startResp.UserCode)
	}
	fmt.Println("")

	if !noBrowser {
		if err := openBrowserURL(startResp.VerificationURL); err != nil {
			fmt.Fprintf(os.Stderr, "[INFO] Could not launch browser automatically (%v); open the URL above manually.\n", err)
		}
	}

	// Poll GET <brokerUrl>/device/poll?enrollmentId=... until approved (3-minute timeout).
	pollDeadline := time.Now().Add(3 * time.Minute)
	if startResp.ExpiresAt != "" {
		if expTime, parseErr := time.Parse(time.RFC3339, startResp.ExpiresAt); parseErr == nil && expTime.Before(pollDeadline) {
			pollDeadline = expTime
		}
	}

	fmt.Println("Waiting for browser approval (up to 3 minutes)...")
	pollBase := strings.TrimRight(brokerURL, "/") + "/device/poll?enrollmentId=" + url.QueryEscape(startResp.EnrollmentID)
	var exchangeCode string

	for {
		if time.Now().After(pollDeadline) {
			return nil, errors.New("timed out waiting for device enrollment approval (3m limit)")
		}
		var pollResp devicePollResponse
		if err := getJSON(ctx, httpClient, pollBase, &pollResp); err != nil {
			var statusErr *httpStatusError
			if errors.As(err, &statusErr) && statusErr.StatusCode == http.StatusTooManyRequests {
				wait := parseDevicePollRetryAfter(statusErr.RetryAfter, time.Now())
				rem := time.Until(pollDeadline)
				if rem <= 0 {
					return nil, errors.New("timed out waiting for device enrollment approval (3m limit)")
				}
				if wait > rem {
					wait = rem
				}
				if sleepErr := devicePollSleepFn(ctx, wait); sleepErr != nil {
					return nil, fmt.Errorf("poll device approval cancelled: %w", sleepErr)
				}
				continue
			}
			return nil, fmt.Errorf("poll device approval: %w", err)
		}
		switch strings.ToLower(strings.TrimSpace(pollResp.Status)) {
		case "approved":
			exchangeCode = pollResp.ExchangeCode
		case "expired":
			return nil, errors.New("device enrollment expired before approval; re-run `agy-connect login`")
		case "pending", "":
			if sleepErr := devicePollSleepFn(ctx, defaultDevicePollInterval); sleepErr != nil {
				return nil, fmt.Errorf("poll device approval cancelled: %w", sleepErr)
			}
			continue
		default:
			return nil, fmt.Errorf("unexpected enrollment poll status: %q", pollResp.Status)
		}
		if exchangeCode != "" {
			break
		}
		return nil, errors.New("device approved without exchangeCode")
	}

	completeURL := strings.TrimRight(brokerURL, "/") + "/device/complete"
	// Per wire contract: `ath` is omitted on /device/complete.
	dpopProof, err := SignDPoPProof(privKey, http.MethodPost, completeURL, "", time.Now().UTC())
	if err != nil {
		return nil, err
	}
	var completeResp deviceCompleteResponse
	if err := postJSON(ctx, httpClient, completeURL, deviceCompleteRequest{
		EnrollmentID: startResp.EnrollmentID,
		ExchangeCode: exchangeCode,
		CodeVerifier: verifier,
	}, dpopProof, &completeResp); err != nil {
		return nil, fmt.Errorf("complete device enrollment: %w", err)
	}
	if completeResp.DeviceID == "" || completeResp.RefreshToken == "" {
		return nil, errors.New("broker /device/complete returned incomplete credentials")
	}
	return &completeResp, nil
}

func cmdServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	portFlag := fs.Int("port", 0, "Local loopback listen port (defaults to saved port or 8787)")
	noAttributionFlag := fs.Bool("no-attribution", false, "Disable automatic workspace attribution headers and .agy-project reading (explicit AGY_TEAM_ID still applies)")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	store, err := DefaultSecretStore()
	if err != nil {
		return err
	}
	creds, err := store.Load()
	if err != nil {
		if errors.Is(err, ErrCredentialsNotFound) {
			return errors.New("not logged in; run `agy-connect login --control-plane <URL>` first")
		}
		return fmt.Errorf("load credentials: %w", err)
	}

	port := *portFlag
	if port == 0 {
		if creds.Port >= 1 && creds.Port <= 65535 {
			port = creds.Port
		} else {
			port = DefaultListenPort
		}
	}
	if port < 1 || port > 65535 {
		return fmt.Errorf("--port must be between 1 and 65535 (got %d)", port)
	}

	var cfgMgr *ConfigManager
	if homeDir, homeErr := os.UserHomeDir(); homeErr == nil && homeDir != "" {
		loadServiceEnvIntoProcess(homeDir)
		cfgMgr = NewConfigManager(homeDir)
	}
	brokerHTTPClient := newUpstreamHTTPClient()
	proxyHTTPClient := newProxyHTTPClient()
	tokenMgr, err := NewTokenManager(store, creds, brokerHTTPClient)
	if err != nil {
		return err
	}
	if cfgMgr != nil {
		tokenMgr.SetConfigManager(cfgMgr)
	}
	proxy := NewLoopbackProxy(tokenMgr, proxyHTTPClient)
	if *noAttributionFlag || creds.NoAttribution {
		proxy.SetNoAttribution(true)
	}
	var claudeSync *claudeCodeSync
	var codexMgrSync *codexSync
	if cfgMgr != nil {
		claudeSync = newClaudeCodeSync(cfgMgr, tokenMgr, port, os.Stderr)
		tokenMgr.SetClaudeCodeSettingsHandler(claudeSync.sync)
		codexMgrSync = newCodexSync(cfgMgr, tokenMgr, brokerHTTPClient, port, os.Stderr)
		tokenMgr.SetCodexSettingsHandler(codexMgrSync.sync)
	}
	serveCtx, cancelServe := context.WithCancel(context.Background())
	defer cancelServe()
	proxy.StartUsagePoller(serveCtx)
	defer proxy.Close()

	addr := fmt.Sprintf("127.0.0.1:%d", port)
	rawListener, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("bind loopback listener %s: %w", addr, err)
	}
	listener := limitListener(rawListener, maxLocalProxyConnections)
	if cfgMgr != nil {
		copilotCLI := &copilotCLISync{
			cfgMgr:     cfgMgr,
			tokens:     tokenMgr,
			httpClient: brokerHTTPClient,
			port:       port,
			interval:   copilotCLISyncInterval,
			log:        os.Stderr,
			onTick: func() {
				claudeSync.sync(nil)
				codexMgrSync.refreshModels(serveCtx)
			},
		}
		stopCopilotCLI := copilotCLI.start(serveCtx)
		defer stopCopilotCLI()
	}

	srv := &http.Server{
		Handler:           proxy,
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		fmt.Printf("agy-connect %s listening strictly on http://%s (device=%s, user=%s)\n",
			Version, addr, creds.DeviceID, creds.UserEmail)
		if serveErr := srv.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			errCh <- serveErr
		}
		close(errCh)
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	reloadCh := make(chan os.Signal, 1)
	notifyCAReloadSignal(reloadCh)
	defer signal.Stop(reloadCh)
	go func() {
		for {
			select {
			case <-reloadCh:
				TriggerCAReload()
			case <-serveCtx.Done():
				return
			}
		}
	}()

	select {
	case serveErr := <-errCh:
		return serveErr
	case <-sigCh:
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return srv.Shutdown(shutdownCtx)
	}
}

func cmdStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	portFlag := fs.Int("port", 0, "Local loopback proxy port override")
	asJSON := fs.Bool("json", false, "Output status as JSON")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	homeDir, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	cfgMgr := NewConfigManager(homeDir)
	store, err := DefaultSecretStore()
	if err != nil {
		return err
	}

	creds, loadErr := store.Load()
	port := *portFlag
	if port == 0 {
		if creds != nil && creds.Port >= 1 && creds.Port <= 65535 {
			port = creds.Port
		} else {
			port = DefaultListenPort
		}
	}

	health, healthErr := fetchLocalHealthWithSecret(port, resolveLocalSecretForHealth(homeDir, creds), 2*time.Second)
	backup := cfgMgr.GetBackupStatus()
	agyPath := findAgyCLIPath(homeDir)

	type statusUsageSummary struct {
		Source          string   `json:"source"`
		TodaySpendUsd   float64  `json:"todaySpendUsd"`
		TodayCapPct     *float64 `json:"todayCapPct,omitempty"`
		MonthSpendUsd   float64  `json:"monthSpendUsd"`
		MonthLimitUsd   *float64 `json:"monthLimitUsd,omitempty"`
		MonthUncapped   bool     `json:"monthUncapped,omitempty"`
		MonthCapPct     *float64 `json:"monthCapPct,omitempty"`
		CacheHitRatePct *float64 `json:"cacheHitRatePct,omitempty"`
		BudgetAction    string   `json:"budgetAction,omitempty"`
	}

	type statusReport struct {
		Version            string              `json:"version"`
		Profile            string              `json:"profile"`
		Enrolled           bool                `json:"enrolled"`
		ServiceHealthy     bool                `json:"serviceHealthy"`
		ServiceURL         string              `json:"serviceUrl"`
		Health             *HealthResponse     `json:"health,omitempty"`
		Usage              *statusUsageSummary `json:"usage,omitempty"`
		OtlpForwardedCount int64               `json:"otlpForwardedCount"`
		LastOtlpSuccessAt  string              `json:"lastOtlpSuccessAt,omitempty"`
		UserEmail          string              `json:"userEmail,omitempty"`
		TeamName           string              `json:"teamName,omitempty"`
		DeviceID           string              `json:"deviceId,omitempty"`
		GatewayURL         string              `json:"gatewayUrl,omitempty"`
		BrokerURL          string              `json:"brokerUrl,omitempty"`
		KeychainBackend    string              `json:"keychainBackend"`
		Backup             BackupStatus        `json:"backup"`
		AgyCLIPath         string              `json:"agyCliPath,omitempty"`
		CopilotCLICommand  string              `json:"copilotCliCommand,omitempty"`
		ClaudeCodeStatus   string              `json:"claudeCodeStatus,omitempty"`
		CodexStatus        string              `json:"codexStatus,omitempty"`
	}

	activeProfile, _ := ResolveActiveProfile(homeDir)
	if activeProfile == "" {
		activeProfile = DefaultProfileName
	}

	rep := statusReport{
		Version:         Version,
		Profile:         activeProfile,
		Enrolled:        loadErr == nil && creds != nil,
		ServiceHealthy:  healthErr == nil && health != nil && health.Status == "ok",
		ServiceURL:      fmt.Sprintf("http://127.0.0.1:%d", port),
		Health:          health,
		KeychainBackend: store.BackendName(),
		Backup:          backup,
		AgyCLIPath:      agyPath,
	}
	if health != nil {
		rep.OtlpForwardedCount = health.OtlpForwardedCount
		rep.LastOtlpSuccessAt = health.LastOtlpSuccessAt
	}
	copilotCommand, copilotErr := cfgMgr.CopilotCLICommand(creds.CopilotDefaultModelID())
	rep.CopilotCLICommand = copilotCommand
	claudeInfo := cfgMgr.InspectClaudeCodeConfig()
	rep.ClaudeCodeStatus = claudeInfo.Status
	codexInfo := cfgMgr.InspectCodexConfig()
	rep.CodexStatus = codexInfo.Status
	if creds != nil {
		rep.UserEmail = creds.UserEmail
		rep.TeamName = creds.TeamName
		rep.DeviceID = creds.DeviceID
		rep.GatewayURL = creds.GatewayURL
		rep.BrokerURL = creds.BrokerURL
	}

	if rep.ServiceHealthy {
		uCtx, uCancel := context.WithTimeout(context.Background(), 2*time.Second)
		uSnap, uErr := FetchUsageSnapshot(uCtx, FetchUsageOptions{
			Port:        port,
			Details:     true,
			LocalOnly:   true,
			Timeout:     2 * time.Second,
			HomeDir:     homeDir,
			Credentials: creds,
		})
		uCancel()
		if uErr == nil && uSnap != nil {
			summary := &statusUsageSummary{
				Source:       uSnap.Source,
				BudgetAction: uSnap.LocalSession.LastBudgetAction,
			}
			hasAny := false
			if uSnap.Cloud != nil {
				summary.TodaySpendUsd = uSnap.Cloud.Windows.Today.SpendUsd
				summary.MonthSpendUsd = uSnap.Cloud.Windows.Month.SpendUsd
				hasAny = true
				if uSnap.Cloud.Limits.Daily != nil && !uSnap.Cloud.Limits.Daily.Uncapped {
					summary.TodayCapPct = floatPtr(uSnap.Cloud.Limits.Daily.UtilizationPct)
				}
				if uSnap.Cloud.Limits.Monthly != nil {
					summary.MonthSpendUsd = uSnap.Cloud.Limits.Monthly.SpendUsd
					if lim, capped := uSnap.Cloud.Limits.Monthly.EffectiveLimit(); capped {
						summary.MonthLimitUsd = floatPtr(lim)
						summary.MonthCapPct = floatPtr(uSnap.Cloud.Limits.Monthly.UtilizationPct)
					} else {
						summary.MonthUncapped = true
					}
				}
			}
			if uSnap.LocalSession.LastHeaderSpendUsd != nil && (!hasAny || *uSnap.LocalSession.LastHeaderSpendUsd >= summary.MonthSpendUsd) {
				summary.MonthSpendUsd = *uSnap.LocalSession.LastHeaderSpendUsd
				hasAny = true
				if uSnap.LocalSession.LastHeaderLimitUsd != nil && *uSnap.LocalSession.LastHeaderLimitUsd > 0 {
					summary.MonthLimitUsd = cloneFloatPtr(uSnap.LocalSession.LastHeaderLimitUsd)
					summary.MonthUncapped = false
					if uSnap.LocalSession.LastHeaderPct != nil {
						summary.MonthCapPct = cloneFloatPtr(uSnap.LocalSession.LastHeaderPct)
					}
				} else if summary.MonthLimitUsd == nil {
					summary.MonthUncapped = true
				}
			}
			if uSnap.LocalSession.LastHeaderDailySpendUsd != nil {
				summary.TodaySpendUsd = *uSnap.LocalSession.LastHeaderDailySpendUsd
				hasAny = true
				if uSnap.LocalSession.LastHeaderDailyPct != nil {
					summary.TodayCapPct = cloneFloatPtr(uSnap.LocalSession.LastHeaderDailyPct)
				}
			}
			if cachePct, ok := resolveHeadlineCachePct(uSnap); ok {
				summary.CacheHitRatePct = floatPtr(cachePct)
				hasAny = true
			}
			if hasAny {
				rep.Usage = summary
			}
		}
	}

	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(rep)
	}

	fmt.Printf("agy-connect %s\n", rep.Version)
	fmt.Printf("  Profile:      %s\n", rep.Profile)
	if rep.ServiceHealthy {
		fmt.Printf("  Service:      running (%s, RAM token TTL: %ds)\n", rep.ServiceURL, rep.Health.TokenExpiresInSec)
		if rep.Health.LastErrorCode != "" {
			fmt.Printf("  Last Error:   %s (%s)\n", rep.Health.LastErrorCode, rep.Health.LastErrorMessage)
		}
		if rep.Health.UpgradeHint != "" {
			fmt.Printf("  Upgrade:      %s\n", rep.Health.UpgradeHint)
		}
		if rep.LastOtlpSuccessAt != "" {
			fmt.Printf("  OTLP Sent:    %d batches (last success %s)\n", rep.OtlpForwardedCount, rep.LastOtlpSuccessAt)
		} else {
			fmt.Printf("  OTLP Sent:    %d batches\n", rep.OtlpForwardedCount)
		}
	} else {
		fmt.Printf("  Service:      stopped (%s)\n", rep.ServiceURL)
	}
	if rep.Usage != nil {
		todayLine := formatCompactUSD(rep.Usage.TodaySpendUsd)
		if rep.Usage.TodayCapPct != nil {
			todayLine += fmt.Sprintf(" (%.1f%% daily cap)", *rep.Usage.TodayCapPct)
		}
		if rep.Usage.CacheHitRatePct != nil {
			todayLine += fmt.Sprintf(" · %.1f%% cache hit", *rep.Usage.CacheHitRatePct)
		}
		fmt.Printf("  Today Usage:  %s\n", todayLine)

		monthLine := formatCompactUSD(rep.Usage.MonthSpendUsd)
		if rep.Usage.MonthLimitUsd != nil {
			pct := 0.0
			if rep.Usage.MonthCapPct != nil {
				pct = *rep.Usage.MonthCapPct
			}
			monthLine += fmt.Sprintf(" / %s (%.1f%% MTD)", formatCompactCapUSD(*rep.Usage.MonthLimitUsd), pct)
		} else if rep.Usage.MonthUncapped {
			monthLine += " (uncapped)"
		}
		if rep.Usage.BudgetAction != "" && !strings.EqualFold(rep.Usage.BudgetAction, "allowed") {
			monthLine += fmt.Sprintf(" [%s]", strings.ToUpper(rep.Usage.BudgetAction))
		}
		fmt.Printf("  Month Usage:  %s\n", monthLine)
	}
	if rep.Enrolled {
		fmt.Printf("  User Email:   %s\n", rep.UserEmail)
		if rep.TeamName != "" {
			fmt.Printf("  Team:         %s\n", rep.TeamName)
		}
		fmt.Printf("  Device ID:    %s\n", rep.DeviceID)
		fmt.Printf("  Gateway URL:  %s\n", rep.GatewayURL)
		fmt.Printf("  Broker URL:   %s\n", rep.BrokerURL)
	} else {
		fmt.Println("  Enrollment:   not enrolled (run `agy-connect login --control-plane <URL>`)")
	}
	fmt.Printf("  Keychain:     %s\n", rep.KeychainBackend)
	switch {
	case backup.OriginalFileExists:
		fmt.Printf("  Backup:       present (%s, backed up %s)\n", backup.BackupPath, backup.BackedUpAt)
	case backup.HasMetadata && !backup.ExistedBefore:
		fmt.Printf("  Backup:       recorded (config.json did not exist prior to install, %s)\n", backup.BackedUpAt)
	default:
		fmt.Println("  Backup:       absent")
	}
	if agyPath != "" {
		fmt.Printf("  agy CLI:      %s\n", agyPath)
	} else {
		fmt.Println("  agy CLI:      not found on PATH")
	}
	fmt.Printf("  Copilot CLI:  %s\n", describeCopilotCLI(copilotCommand, copilotErr))
	fmt.Printf("  Claude Code:  %s\n", describeClaudeCodeStatus(claudeInfo))
	fmt.Printf("  Codex:        %s\n", describeCodexStatus(codexInfo))
	return nil
}

func cmdRevert(args []string, isUninstall bool) error {
	name := "revert"
	if isUninstall {
		name = "uninstall"
	}
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	yes := fs.Bool("yes", false, "Skip interactive confirmation prompt")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	if !*yes {
		fmt.Print("Revoke this device, stop the local proxy, and restore original Antigravity config? [y/N]: ")
		reader := bufio.NewReader(os.Stdin)
		line, readErr := reader.ReadString('\n')
		if readErr != nil && strings.TrimSpace(line) == "" {
			return errors.New("aborted (non-interactive stdin; pass --yes to proceed)")
		}
		ans := strings.ToLower(strings.TrimSpace(line))
		if ans != "y" && ans != "yes" {
			fmt.Println("Aborted; no changes were made.")
			return nil
		}
	}

	homeDir, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	store, err := DefaultSecretStore()
	if err != nil {
		return err
	}
	cfgMgr := NewConfigManager(homeDir)

	// 1. Best-effort server-side device revocation with DPoP proof.
	if creds, loadErr := store.Load(); loadErr == nil && creds != nil {
		if revokeErr := revokeDeviceBestEffort(creds); revokeErr != nil {
			fmt.Fprintf(os.Stderr, "[WARN] Best-effort server revocation failed (continuing local revert): %v\n", revokeErr)
		} else {
			fmt.Printf("[OK] Revoked device %s on Control Plane\n", creds.DeviceID)
		}
	}

	// 2. Stop & remove background auto-start service.
	svcNotes, svcErr := UninstallUserService(homeDir)
	if svcErr != nil {
		fmt.Fprintf(os.Stderr, "[WARN] Service removal warning: %v\n", svcErr)
	}
	for _, note := range svcNotes {
		fmt.Printf("[OK] %s\n", note)
	}

	// 3. Delete OS Keychain credentials.
	if err := store.Delete(); err != nil {
		fmt.Fprintf(os.Stderr, "[WARN] Keychain cleanup warning: %v\n", err)
	} else {
		fmt.Printf("[OK] Cleared credentials from %s\n", store.BackendName())
	}

	// 4. Clean Revert of ~/.gemini/config/config.json, gateway.env, and shell profile markers.
	revertRes, err := cfgMgr.Revert()
	if err != nil {
		return fmt.Errorf("revert configuration: %w", err)
	}
	fmt.Printf("[OK] Config revert: %s\n", revertRes.ConfigAction)
	if revertRes.RemovedGatewayEnv {
		fmt.Printf("[OK] Removed %s\n", cfgMgr.GatewayEnvPath())
	}
	if revertRes.RemovedLinuxEnvD {
		fmt.Printf("[OK] Removed %s\n", cfgMgr.LinuxEnvironmentDPath())
	}
	if revertRes.RemovedFishConfig {
		fmt.Printf("[OK] Removed %s\n", cfgMgr.FishConfigPath())
	}
	if revertRes.RemovedCopilotCLI {
		fmt.Printf("[OK] %s\n", copilotCLIRemoved)
	}
	if revertRes.RemovedClaudeCode {
		fmt.Printf("[OK] %s\n", claudeCodeRemoved)
	}
	if revertRes.RemovedCodex {
		fmt.Printf("[OK] %s\n", codexRemoved)
	}
	for _, w := range revertRes.Warnings {
		fmt.Fprintf(os.Stderr, "[WARN] %s\n", w)
	}
	for _, prof := range revertRes.CleanedProfiles {
		fmt.Printf("[OK] Removed agy-connect source block from %s\n", prof)
	}

	if isUninstall {
		if exe, exeErr := os.Executable(); exeErr == nil {
			fmt.Printf("\nClean uninstall complete. To delete the CLI binary itself, remove: %s\n", exe)
		} else {
			fmt.Println("\nClean uninstall complete.")
		}
	} else {
		fmt.Println("\nRevert complete. Restart Antigravity App / IDE to resume your prior configuration.")
	}
	return nil
}

func cmdLogout(args []string) error {
	fs := flag.NewFlagSet("logout", flag.ContinueOnError)
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	store, err := DefaultSecretStore()
	if err != nil {
		return err
	}
	creds, err := store.Load()
	if err != nil {
		if errors.Is(err, ErrCredentialsNotFound) {
			fmt.Println("Already logged out (no stored device credentials found).")
			removeCopilotCLIOnLogout(nil)
			removeClaudeCodeOnLogout(nil)
			removeCodexOnLogout(nil)
			return nil
		}
		return fmt.Errorf("load credentials: %w", err)
	}

	if revokeErr := revokeDeviceBestEffort(creds); revokeErr != nil {
		fmt.Fprintf(os.Stderr, "[WARN] Server-side revocation failed (clearing local Keychain anyway): %v\n", revokeErr)
	} else {
		fmt.Printf("[OK] Revoked device %s on Control Plane\n", creds.DeviceID)
	}

	err = store.Delete()
	// Not earlier: a running service would add the models again.
	removeCopilotCLIOnLogout(creds)
	removeClaudeCodeOnLogout(creds)
	removeCodexOnLogout(creds)
	if err != nil {
		return fmt.Errorf("clear credentials from %s: %w", store.BackendName(), err)
	}
	fmt.Printf("[OK] Cleared credentials from %s (binary and config files preserved).\n", store.BackendName())
	return nil
}

func removeCopilotCLIOnLogout(creds *StoredCredentials) {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return
	}
	cfgMgr := NewConfigManager(homeDir)
	if isClaudeCodeOwnedByAnotherSession(cfgMgr, creds) {
		return
	}
	removed, err := cfgMgr.RemoveCopilotCLI()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[WARN] %s: %v\n", copilotCLINotRemoved, err)
	}
	if removed {
		fmt.Printf("[OK] %s\n", copilotCLIRemoved)
	}
}

func removeClaudeCodeOnLogout(creds *StoredCredentials) {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return
	}
	cfgMgr := NewConfigManager(homeDir)
	if isClaudeCodeOwnedByAnotherSession(cfgMgr, creds) {
		return
	}
	removed, err := cfgMgr.RemoveClaudeCodeConfig()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[WARN] %s: %v\n", claudeCodeNotRemoved, err)
	}
	if removed {
		fmt.Printf("[OK] %s\n", claudeCodeRemoved)
	}
}

func syncClaudeCodeAfterLogin(cfgMgr *ConfigManager, port int, localSecret string, settings *BrokerClaudeCodeSettings, stdout, stderr io.Writer) {
	if cfgMgr == nil {
		return
	}
	res, err := cfgMgr.SyncClaudeCodeConfig(port, localSecret, settings)
	if err != nil {
		fmt.Fprintf(stderr, "[WARN] Could not update Claude Code settings (%s): %v\n", res.SettingsPath, err)
		return
	}
	switch res.Status {
	case ClaudeCodeStatusReady:
		fmt.Fprintf(stdout, "[OK] Updated Claude Code settings (%s)\n", res.SettingsPath)
	case ClaudeCodeStatusSkippedConflict, ClaudeCodeStatusSkippedInvalid:
		fmt.Fprintf(stderr, "[WARN] Skipped Claude Code settings (%s): %s\n", res.SettingsPath, res.Reason)
	}
}

func removeCodexOnLogout(creds *StoredCredentials) {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return
	}
	cfgMgr := NewConfigManager(homeDir)
	if isCodexOwnedByAnotherSession(cfgMgr, creds) {
		return
	}
	removed, err := cfgMgr.RemoveCodexConfig()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[WARN] %s: %v\n", codexNotRemoved, err)
	}
	if removed {
		fmt.Printf("[OK] %s\n", codexRemoved)
	}
}

func syncCodexAfterLogin(cfgMgr *ConfigManager, port int, localSecret string, settings *BrokerCodexSettings, models []CodexModelInput, stdout, stderr io.Writer) {
	if cfgMgr == nil {
		return
	}
	res, err := cfgMgr.SyncCodexConfig(port, localSecret, settings, models)
	if err != nil {
		fmt.Fprintf(stderr, "[WARN] Could not update Codex settings (%s): %v\n", res.ConfigPath, err)
		return
	}
	switch res.Status {
	case CodexStatusReady:
		fmt.Fprintf(stdout, "[OK] Updated Codex settings (%s)\n", res.ConfigPath)
	case CodexStatusSkippedConflict, CodexStatusSkippedInvalid:
		fmt.Fprintf(stderr, "[WARN] Skipped Codex settings (%s): %s\n", res.ConfigPath, res.Reason)
	}
}

func revokeDeviceBestEffort(creds *StoredCredentials) error {
	if creds == nil || creds.BrokerURL == "" || creds.DeviceID == "" {
		return nil
	}
	priv, err := creds.PrivateKey()
	if err != nil {
		return err
	}
	endpoint := strings.TrimRight(creds.BrokerURL, "/") + "/revoke"
	dpopProof, err := SignDPoPProof(priv, http.MethodPost, endpoint, "", time.Now().UTC())
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	httpClient := newUpstreamHTTPClient()
	httpClient.Timeout = 10 * time.Second

	return postJSON(ctx, httpClient, endpoint, revokeRequest{
		DeviceID:     creds.DeviceID,
		RefreshToken: creds.RefreshToken,
	}, dpopProof, nil)
}

func postJSON(ctx context.Context, client *http.Client, endpoint string, body any, dpopProof string, out any) error {
	encoded, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-AGY-Client-Version", Version)
	if dpopProof != "" {
		req.Header.Set("DPoP", dpopProof)
	}

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d from %s: %s", resp.StatusCode, endpoint, strings.TrimSpace(string(respBytes)))
	}
	if out != nil {
		if err := json.Unmarshal(respBytes, out); err != nil {
			return fmt.Errorf("parse JSON from %s: %w", endpoint, err)
		}
	}
	return nil
}

const (
	defaultDevicePollInterval   = 2 * time.Second
	defaultDevicePollRetryAfter = 5 * time.Second
	minDevicePollRetryAfter     = 2 * time.Second
	maxDevicePollRetryAfter     = 30 * time.Second
)

// Package-level seam for deterministic unit testing of device poll backoff sleeps.
var devicePollSleepFn = sleepWithContext

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func clampDevicePollRetryAfter(d time.Duration) time.Duration {
	if d < minDevicePollRetryAfter {
		return minDevicePollRetryAfter
	}
	if d > maxDevicePollRetryAfter {
		return maxDevicePollRetryAfter
	}
	return d
}

func parseDevicePollRetryAfter(raw string, now time.Time) time.Duration {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return defaultDevicePollRetryAfter
	}
	if secs, err := strconv.Atoi(trimmed); err == nil {
		if secs < 0 {
			return defaultDevicePollRetryAfter
		}
		return clampDevicePollRetryAfter(time.Duration(secs) * time.Second)
	}
	if secs := parseRetryAfterSec(trimmed, now); secs > 0 {
		return clampDevicePollRetryAfter(time.Duration(secs) * time.Second)
	}
	return defaultDevicePollRetryAfter
}

type httpStatusError struct {
	StatusCode int
	Endpoint   string
	Body       string
	RetryAfter string
}

func (e *httpStatusError) Error() string {
	return fmt.Sprintf("HTTP %d from %s: %s", e.StatusCode, e.Endpoint, e.Body)
}

func getJSON(ctx context.Context, client *http.Client, endpoint string, out any) error {
	return getJSONWithHeaders(ctx, client, endpoint, nil, out)
}

func getJSONWithHeaders(ctx context.Context, client *http.Client, endpoint string, headers map[string]string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	for k, v := range headers {
		if strings.TrimSpace(k) != "" && strings.TrimSpace(v) != "" {
			req.Header.Set(k, v)
		}
	}

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &httpStatusError{
			StatusCode: resp.StatusCode,
			Endpoint:   endpoint,
			Body:       strings.TrimSpace(string(respBytes)),
			RetryAfter: resp.Header.Get("Retry-After"),
		}
	}
	if out != nil {
		if err := json.Unmarshal(respBytes, out); err != nil {
			return fmt.Errorf("parse JSON from %s: %w", endpoint, err)
		}
	}
	return nil
}

const maxHealthResponseBytes = 64 * 1024

func newLoopbackHTTPClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: &http.Transport{Proxy: nil},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// verifyLocalHealthOwnership challenges a loopback listener with a fresh X-AGY-Health-Nonce
// (WITHOUT transmitting X-AGY-Local-Secret) and verifies its domain-separated HMAC-SHA256 proof.
func verifyLocalHealthOwnership(ctx context.Context, client *http.Client, baseURL, localSecret string) (bool, *HealthResponse) {
	secret := strings.TrimSpace(localSecret)
	if secret == "" {
		return false, nil
	}
	nonce, err := GenerateRandomBase64URL(16)
	if err != nil {
		return false, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(baseURL, "/")+"/_agy_connect/health", nil)
	if err != nil {
		return false, nil
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set(healthNonceHeaderName, nonce)
	resp, err := client.Do(req)
	if err != nil {
		return false, nil
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxHealthResponseBytes+1))
	if readErr != nil || len(body) > maxHealthResponseBytes || resp.StatusCode != http.StatusOK {
		return false, nil
	}
	var h HealthResponse
	if json.Unmarshal(body, &h) != nil {
		return false, nil
	}
	unauthOnly := &HealthResponse{OK: h.OK}
	proof := strings.TrimSpace(resp.Header.Get(healthProofHeaderName))
	if proof == "" {
		return false, unauthOnly
	}
	expected := computeHealthProof(secret, nonce)
	if !hmac.Equal([]byte(strings.ToLower(proof)), []byte(expected)) {
		return false, unauthOnly
	}
	return true, unauthOnly
}

func fetchLocalHealthBaseURL(ctx context.Context, client *http.Client, baseURL, localSecret string) (*HealthResponse, error) {
	healthURL := strings.TrimRight(baseURL, "/") + "/_agy_connect/health"
	secret := strings.TrimSpace(localSecret)
	if secret != "" {
		verified, unauthHealth := verifyLocalHealthOwnership(ctx, client, baseURL, secret)
		if !verified {
			if unauthHealth != nil {
				return unauthHealth, nil
			}
			// Fall back to returning the underlying network/status error without sending localSecret.
			var h HealthResponse
			if err := getJSONWithHeaders(ctx, client, healthURL, nil, &h); err != nil {
				return nil, err
			}
			return &HealthResponse{OK: h.OK}, nil
		}
		var h HealthResponse
		if err := getJSONWithHeaders(ctx, client, healthURL, map[string]string{LocalSecretHeaderName: secret}, &h); err != nil {
			return nil, err
		}
		return &h, nil
	}
	var h HealthResponse
	if err := getJSONWithHeaders(ctx, client, healthURL, nil, &h); err != nil {
		return nil, err
	}
	return &h, nil
}

func fetchLocalHealth(port int) (*HealthResponse, error) {
	return fetchLocalHealthWithSecret(port, "", 2*time.Second)
}

func fetchLocalHealthWithSecret(port int, localSecret string, timeout time.Duration) (*HealthResponse, error) {
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	client := newLoopbackHTTPClient(timeout)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	return fetchLocalHealthBaseURL(ctx, client, baseURL, localSecret)
}

func resolveLocalSecretForHealth(homeDir string, creds *StoredCredentials) string {
	if creds != nil && strings.TrimSpace(creds.LocalSecret) != "" {
		return strings.TrimSpace(creds.LocalSecret)
	}
	if strings.TrimSpace(homeDir) != "" {
		if _, cfgSecret, err := readLocalGatewayConfig(NewConfigManager(homeDir).GeminiConfigPath()); err == nil && cfgSecret != "" {
			return cfgSecret
		}
	}
	return ""
}

func isHealthyProxyResponse(h *HealthResponse) bool {
	return h != nil && (h.Status == "ok" || h.OK)
}

func isForeignProxyHealth(h *HealthResponse, expectedDeviceID string) bool {
	if !isHealthyProxyResponse(h) {
		return false
	}
	if h.DeviceID != "" {
		return expectedDeviceID != "" && h.DeviceID != expectedDeviceID
	}
	// Under S5, a healthy proxy that did not accept our X-AGY-Local-Secret returns {"ok": true} with no status/deviceId.
	return h.OK && h.Status != "ok"
}

func isLoopbackPortAvailable(port int) bool {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return false
	}
	_ = ln.Close()
	return true
}

func waitForLocalHealthDevice(
	port int,
	expectedDeviceID string,
	timeout time.Duration,
	fetchFn func(int) (*HealthResponse, error),
) (*HealthResponse, bool) {
	if fetchFn == nil {
		fetchFn = fetchLocalHealth
	}
	deadline := time.Now().Add(timeout)
	var lastHealth *HealthResponse
	for {
		if h, err := fetchFn(port); err == nil && isHealthyProxyResponse(h) {
			lastHealth = h
			if h.Status == "ok" && (expectedDeviceID == "" || h.DeviceID == expectedDeviceID) {
				return h, true
			}
		}
		if time.Now().After(deadline) {
			return lastHealth, false
		}
		time.Sleep(150 * time.Millisecond)
	}
}

func findAvailableLoopbackPort(startPort int) (int, error) {
	if startPort < 1024 || startPort > 65500 {
		startPort = DefaultListenPort + 1
	}
	for p := startPort; p < startPort+50 && p <= 65535; p++ {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p))
		if err == nil {
			_ = ln.Close()
			return p, nil
		}
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		return 0, errors.New("could not determine ephemeral loopback port")
	}
	return tcpAddr.Port, nil
}

func openBrowserURL(targetURL string) error {
	trimmed := strings.TrimSpace(targetURL)
	if trimmed == "" || containsControlChars(trimmed) || strings.ContainsAny(trimmed, " \t") {
		return fmt.Errorf("refusing to open malformed URL: %q", targetURL)
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || u.User != nil {
		return fmt.Errorf("refusing to open invalid URL: %q", targetURL)
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if scheme != "https" && !(scheme == "http" && (isLoopbackLocalhostName(host) || host == "::1")) {
		return fmt.Errorf("refusing to open non-HTTPS URL: %q", targetURL)
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", trimmed)
	case "windows":
		cmd = exec.Command(windowsSystem32Exe("rundll32.exe"), "url.dll,FileProtocolHandler", trimmed)
	default:
		cmd = exec.Command("xdg-open", trimmed)
	}
	return cmd.Start()
}

func findAgyCLIPath(homeDir string) string {
	if p, err := exec.LookPath("agy"); err == nil {
		return p
	}
	candidates := []string{
		filepath.Join(homeDir, ".local", "bin", "agy"),
		filepath.Join(homeDir, ".antigravity", "bin", "agy"),
		"/usr/local/bin/agy",
	}
	if runtime.GOOS == "windows" {
		candidates = append(candidates,
			filepath.Join(homeDir, ".local", "bin", "agy.exe"),
			filepath.Join(homeDir, ".antigravity", "bin", "agy.exe"),
		)
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c
		}
	}
	return ""
}

// -----------------------------------------------------------------------------
// Multi-Profile Management (`agy-connect profile list | use <name> | delete <name>`)
// -----------------------------------------------------------------------------

// Package-level seam for deterministic testing of best-effort revocation in `profile delete`.
var profileRevokeDeviceFn = revokeDeviceBestEffort

func resyncToolsForProfileSwitch(cfgMgr *ConfigManager, port int, creds *StoredCredentials, stdout, stderr io.Writer) {
	if cfgMgr == nil {
		return
	}
	if creds == nil || strings.TrimSpace(creds.LocalSecret) == "" {
		if !hasVSCodeRoutingFile(cfgMgr) {
			_, _ = cfgMgr.RemoveCopilotCLI()
			_, _ = cfgMgr.RemoveClaudeCodeConfig()
			_, _ = cfgMgr.RemoveCodexConfig()
		}
		return
	}
	syncClaudeCodeAfterLogin(cfgMgr, port, creds.LocalSecret, creds.ClaudeCodeSettings, stdout, stderr)
	syncCodexAfterLogin(cfgMgr, port, creds.LocalSecret, creds.CodexSettings, codexModelsFromAllowed(creds.AllowedModels), stdout, stderr)
	// Refresh Copilot CLI derived key if present (or remove if disabled in the new profile).
	if creds.CopilotSettings != nil && !creds.CopilotSettings.Enabled {
		_, _ = cfgMgr.RemoveCopilotCLI()
	} else if _, err := os.Stat(cfgMgr.CopilotCLIStatePath()); err == nil {
		key := deriveCopilotCLIKey(creds.LocalSecret) + "\n"
		if err := writeFileAtomic(cfgMgr.CopilotCLIKeyPath(), []byte(key), 0o600, 0o700); err != nil {
			fmt.Fprintf(stderr, "[WARN] Could not refresh Copilot CLI key for profile switch: %v\n", err)
		}
	}
}

func cmdProfile(args []string) error {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return fmt.Errorf("resolve home directory: %w", err)
	}
	return runProfileCommand(args, homeDir, os.Stdout, DefaultSecretStoreForProfile)
}

func runProfileCommand(
	args []string,
	homeDir string,
	stdout io.Writer,
	storeFactory func(homeDir, profile string) (SecretStore, error),
) error {
	if stdout == nil {
		stdout = os.Stdout
	}
	if storeFactory == nil {
		storeFactory = DefaultSecretStoreForProfile
	}
	if len(args) == 0 || args[0] == "--help" || args[0] == "-h" || args[0] == "help" {
		fmt.Fprint(stdout, `Usage:
  agy-connect profile list [--json]
  agy-connect profile use <name>
  agy-connect profile delete <name>

Manage named gateway profiles ([a-z0-9_-]{1,32}).
The "default" profile maps to com.antigravity.connect and ~/.config/antigravity/credentials.enc.
Named profiles map to com.antigravity.connect.<profile> and ~/.config/antigravity/credentials.<profile>.enc.
`)
		return nil
	}

	switch args[0] {
	case "list", "ls":
		fs := flag.NewFlagSet("profile list", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "Output profiles as JSON")
		if err := fs.Parse(args[1:]); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return nil
			}
			return err
		}
		profiles, err := ListProfiles(homeDir)
		if err != nil {
			return err
		}
		if *asJSON {
			enc := json.NewEncoder(stdout)
			enc.SetIndent("", "  ")
			return enc.Encode(profiles)
		}
		for _, p := range profiles {
			marker := " "
			if p.Active {
				marker = "*"
			}
			status := "not enrolled"
			if p.Enrolled {
				if p.UserEmail != "" && p.GatewayURL != "" {
					status = fmt.Sprintf("%s @ %s", p.UserEmail, p.GatewayURL)
				} else if p.GatewayURL != "" {
					status = p.GatewayURL
				} else {
					status = "enrolled"
				}
			}
			fmt.Fprintf(stdout, "%s %-16s  %s  (%s)\n", marker, p.Name, status, p.Service)
		}
		return nil

	case "use", "switch":
		if len(args) < 2 {
			return errors.New("usage: agy-connect profile use <name>")
		}
		name, err := ValidateProfileName(args[1])
		if err != nil {
			return err
		}
		if err := WriteActiveProfile(homeDir, name); err != nil {
			return fmt.Errorf("persist active profile: %w", err)
		}
		store, err := storeFactory(homeDir, name)
		if err != nil {
			return err
		}
		if creds, loadErr := store.Load(); loadErr == nil && creds != nil {
			prevMeta, hasMeta := GetProfileMetadata(homeDir, name)
			effectiveNoOtel := creds.NoOtel
			effectiveExportStdOtel := creds.ExportStandardOtel
			effectiveNoAttribution := creds.NoAttribution
			effectiveModels := creds.AllowedModels
			if hasMeta {
				if !effectiveNoOtel && prevMeta.NoOtel {
					effectiveNoOtel = true
				}
				if !effectiveExportStdOtel && prevMeta.ExportStandardOtel {
					effectiveExportStdOtel = true
				}
				if !effectiveNoAttribution && prevMeta.NoAttribution {
					effectiveNoAttribution = true
				}
				if len(effectiveModels) == 0 && len(prevMeta.AllowedModels) > 0 {
					effectiveModels = prevMeta.AllowedModels
				}
			}
			mergedCreds := creds.Clone()
			mergedCreds.NoOtel = effectiveNoOtel
			mergedCreds.ExportStandardOtel = effectiveExportStdOtel
			mergedCreds.NoAttribution = effectiveNoAttribution
			mergedCreds.AllowedModels = effectiveModels
			_ = RecordProfileMetadata(homeDir, name, mergedCreds)

			port := creds.Port
			if port < 1 || port > 65535 {
				port = DefaultListenPort
			}
			if strings.TrimSpace(creds.LocalSecret) != "" {
				cfgMgr := NewConfigManager(homeDir)
				_ = cfgMgr.ApplyConfig(ApplyConfigOptions{
					Port:               port,
					LocalSecret:        creds.LocalSecret,
					NoOtel:             effectiveNoOtel,
					ExportStandardOtel: effectiveExportStdOtel,
					NoAttribution:      effectiveNoAttribution,
					AllowedModels:      effectiveModels,
				})
				resyncToolsForProfileSwitch(cfgMgr, port, mergedCreds, stdout, os.Stderr)
			}
			fmt.Fprintf(stdout, "[OK] Switched active profile to %q (%s @ %s)\n", name, creds.UserEmail, creds.GatewayURL)
			fmt.Fprintf(stdout, "     Restart local proxy (`agy-connect serve --port %d`) if running.\n", port)
		} else {
			resyncToolsForProfileSwitch(NewConfigManager(homeDir), DefaultListenPort, nil, stdout, os.Stderr)
			fmt.Fprintf(stdout, "[OK] Switched active profile to %q (not yet enrolled; run `agy-connect login --control-plane <URL>`)\n", name)
		}
		return nil

	case "delete", "rm", "remove":
		if len(args) < 2 {
			return errors.New("usage: agy-connect profile delete <name>")
		}
		name, err := ValidateProfileName(args[1])
		if err != nil {
			return err
		}
		store, err := storeFactory(homeDir, name)
		if err != nil {
			return err
		}
		var doomedCreds *StoredCredentials
		if loaded, loadErr := store.Load(); loadErr == nil && loaded != nil {
			doomedCreds = loaded
			if profileRevokeDeviceFn != nil {
				if revErr := profileRevokeDeviceFn(loaded); revErr != nil {
					fmt.Fprintf(os.Stderr, "[WARN] Best-effort server revocation failed for profile %q: %v\n", name, revErr)
				}
			}
		}
		if err := store.Delete(); err != nil {
			return fmt.Errorf("delete credentials for profile %q: %w", name, err)
		}
		_ = RemoveProfileMetadata(homeDir, name)

		currentActive := ReadActiveProfile(homeDir)
		if currentActive == name {
			cfgMgr := NewConfigManager(homeDir)
			if !isClaudeCodeOwnedByAnotherSession(cfgMgr, doomedCreds) {
				_, _ = cfgMgr.RemoveCopilotCLI()
				_, _ = cfgMgr.RemoveClaudeCodeConfig()
				_, _ = cfgMgr.RemoveCodexConfig()
			}
		}
		if currentActive == name && name != DefaultProfileName {
			if err := WriteActiveProfile(homeDir, DefaultProfileName); err != nil {
				return fmt.Errorf("reset active profile to default: %w", err)
			}
			fmt.Fprintf(stdout, "[OK] Deleted profile %q and reset active profile to %q\n", name, DefaultProfileName)
		} else {
			fmt.Fprintf(stdout, "[OK] Deleted profile %q credentials\n", name)
		}
		return nil

	default:
		return fmt.Errorf("unknown profile subcommand %q (expected list, use, or delete)", args[0])
	}
}

// -----------------------------------------------------------------------------
// Headless CI/CD OIDC Workload Login (`agy-connect login --oidc-token ...`)
// -----------------------------------------------------------------------------

type workloadExchangeRequest struct {
	OIDCToken        string `json:"oidcToken"`
	SAID             string `json:"saId,omitempty"`
	ServiceAccountID string `json:"serviceAccountId,omitempty"`
	ClientVersion    string `json:"clientVersion,omitempty"`
}

type workloadExchangeResponse struct {
	AccessToken      string              `json:"accessToken"`
	Token            string              `json:"token,omitempty"`
	ExpiresIn        int                 `json:"expiresIn,omitempty"`
	ExpiresAt        string              `json:"expiresAt,omitempty"`
	GatewayURL       string              `json:"gatewayUrl,omitempty"`
	OTLPEndpoint     string              `json:"otlpEndpoint,omitempty"`
	SAID             string              `json:"saId,omitempty"`
	ServiceAccountID string              `json:"serviceAccountId,omitempty"`
	UserEmail        string              `json:"userEmail,omitempty"`
	Principal        string              `json:"principal,omitempty"`
	TeamName         string              `json:"teamName,omitempty"`
	AllowedModels    []AllowedModelEntry `json:"allowedModels,omitempty"`
}

type workloadLoginOptions struct {
	ControlPlaneURL        string
	BrokerURL              string
	GatewayURL             string
	OIDCToken              string
	OIDCTokenEnv           string
	SAID                   string
	NoOtel                 bool
	ExportStandardOtel     bool
	NoAttribution          bool
	AsJSON                 bool
	PinnedHostsCSV         string
	ManagedSettingsPaths   []string
	AllowInsecureLocalhost bool

	// Optional overrides for deterministic unit tests.
	HomeDir    string
	HTTPClient *http.Client
	Stdout     io.Writer
	EnvLookup  func(string) string
}

type workloadLoginResult struct {
	Mode             string `json:"mode"`
	GatewayURL       string `json:"gatewayUrl"`
	ExchangeURL      string `json:"exchangeUrl"`
	ServiceAccountID string `json:"serviceAccountId,omitempty"`
	Principal        string `json:"principal,omitempty"`
	TeamName         string `json:"teamName,omitempty"`
	ExpiresIn        int    `json:"expiresIn,omitempty"`
	ExpiresAt        string `json:"expiresAt,omitempty"`
	ConfigPath       string `json:"configPath"`
	GatewayEnvPath   string `json:"gatewayEnvPath"`
}

func resolveWorkloadExchangeURL(controlPlaneURL, brokerURL, gatewayURL string) (string, error) {
	if b := strings.TrimRight(strings.TrimSpace(brokerURL), "/"); b != "" {
		return b + "/workload-exchange", nil
	}
	if g := strings.TrimRight(strings.TrimSpace(gatewayURL), "/"); g != "" {
		if strings.HasSuffix(strings.ToLower(g), "/agy-broker") {
			return g + "/workload-exchange", nil
		}
		return g + "/agy-broker/workload-exchange", nil
	}
	if cp := strings.TrimRight(strings.TrimSpace(controlPlaneURL), "/"); cp != "" {
		return cp + "/api/v1/broker/workload-exchange", nil
	}
	return "", errors.New("--gateway (or --gateway-url / --broker-url) is required for headless OIDC workload login")
}

func resolveWorkloadOIDCToken(ctx context.Context, client *http.Client, opts workloadLoginOptions, audience string) (string, error) {
	if tok := strings.TrimSpace(opts.OIDCToken); tok != "" {
		return tok, nil
	}
	envName := strings.TrimSpace(opts.OIDCTokenEnv)
	if envName == "" {
		return "", errors.New("either --oidc-token or --oidc-token-env is required")
	}
	lookup := opts.EnvLookup
	if lookup == nil {
		lookup = os.Getenv
	}
	rawVal := strings.TrimSpace(lookup(envName))
	if rawVal == "" {
		return "", fmt.Errorf("OIDC token environment variable %q is unset or empty", envName)
	}

	// If the value is already a 3-part JWT, use it directly.
	if strings.Count(rawVal, ".") == 2 {
		return rawVal, nil
	}

	// GitHub Actions native OIDC request-token exchange when ACTIONS_ID_TOKEN_REQUEST_URL is also present.
	if envName == "ACTIONS_ID_TOKEN_REQUEST_TOKEN" {
		reqURL := strings.TrimSpace(lookup("ACTIONS_ID_TOKEN_REQUEST_URL"))
		if reqURL != "" {
			u, err := url.Parse(reqURL)
			if err != nil || u.Host == "" || u.User != nil {
				return "", fmt.Errorf("invalid ACTIONS_ID_TOKEN_REQUEST_URL: %w", err)
			}
			reqScheme := strings.ToLower(u.Scheme)
			reqHost := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
			if reqScheme != "https" && !(opts.AllowInsecureLocalhost && reqScheme == "http" && (isLoopbackLocalhostName(reqHost) || reqHost == "::1")) {
				return "", fmt.Errorf("ACTIONS_ID_TOKEN_REQUEST_URL must use https:// (got %q)", reqURL)
			}
			if strings.TrimSpace(audience) != "" {
				q := u.Query()
				q.Set("audience", strings.TrimSpace(audience))
				u.RawQuery = q.Encode()
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
			if err != nil {
				return "", err
			}
			req.Header.Set("Authorization", "Bearer "+rawVal)
			req.Header.Set("Accept", "application/json")
			resp, err := client.Do(req)
			if err != nil {
				return "", fmt.Errorf("request GitHub Actions OIDC JWT: %w", err)
			}
			body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
			resp.Body.Close()
			if readErr != nil {
				return "", readErr
			}
			if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				return "", fmt.Errorf("GitHub Actions OIDC endpoint returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
			}
			var ghResp struct {
				Value string `json:"value"`
			}
			if err := json.Unmarshal(body, &ghResp); err != nil || strings.TrimSpace(ghResp.Value) == "" {
				return "", errors.New("GitHub Actions OIDC response missing 'value' JWT")
			}
			return strings.TrimSpace(ghResp.Value), nil
		}
	}

	return rawVal, nil
}

func runWorkloadLogin(ctx context.Context, opts workloadLoginOptions) (*workloadLoginResult, error) {
	if strings.TrimSpace(opts.SAID) == "" {
		return nil, errors.New("--sa-id <service-account-id> is required when using --oidc-token or --oidc-token-env")
	}

	exchangeURL, err := resolveWorkloadExchangeURL(opts.ControlPlaneURL, opts.BrokerURL, opts.GatewayURL)
	if err != nil {
		return nil, err
	}

	policy, err := loadEffectiveHostPolicy(opts.PinnedHostsCSV, nil, opts.ManagedSettingsPaths)
	if err != nil {
		return nil, fmt.Errorf("load managed host policy: %w", err)
	}
	if policy.RequirePinned && len(policy.Patterns) == 0 {
		return nil, errors.New("pinned broker host policy allows zero hosts after managed settings intersection")
	}
	var pinnedPatterns []string
	if policy.RequirePinned {
		pinnedPatterns = policy.Patterns
	}
	if _, _, pinErr := validateEnrollEndpointURL("broker", exchangeURL, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
		return nil, fmt.Errorf("workload exchange URL failed security/pinned host policy: %w", pinErr)
	}
	if strings.TrimSpace(opts.GatewayURL) != "" {
		if _, _, pinErr := validateEnrollEndpointURL("gateway", opts.GatewayURL, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
			return nil, fmt.Errorf("gateway URL failed security/pinned host policy: %w", pinErr)
		}
	}
	if strings.TrimSpace(opts.ControlPlaneURL) != "" {
		if _, _, pinErr := validateEnrollEndpointURL("controlPlane", opts.ControlPlaneURL, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
			return nil, fmt.Errorf("controlPlane URL failed security/pinned host policy: %w", pinErr)
		}
	}

	client := opts.HTTPClient
	if client == nil {
		client = newUpstreamHTTPClient()
		client.Timeout = 30 * time.Second
	}

	audience := strings.TrimRight(strings.TrimSpace(opts.GatewayURL), "/")
	if audience == "" {
		if origin, oErr := extractOrigin(exchangeURL); oErr == nil {
			audience = origin
		}
	}

	oidcJWT, err := resolveWorkloadOIDCToken(ctx, client, opts, audience)
	if err != nil {
		return nil, err
	}

	payload := workloadExchangeRequest{
		OIDCToken:     oidcJWT,
		ClientVersion: Version,
	}
	if saID := strings.TrimSpace(opts.SAID); saID != "" {
		payload.SAID = saID
		payload.ServiceAccountID = saID
	}

	var resp workloadExchangeResponse
	if err := postJSON(ctx, client, exchangeURL, payload, "", &resp); err != nil {
		return nil, fmt.Errorf("workload OIDC exchange failed: %w", err)
	}

	workloadToken := strings.TrimSpace(resp.AccessToken)
	if workloadToken == "" {
		workloadToken = strings.TrimSpace(resp.Token)
	}
	if !strings.HasPrefix(workloadToken, BrokerTokenPrefix) {
		return nil, errors.New("workload exchange returned missing or invalid token (expected agy_bt_ prefix)")
	}

	finalGatewayURL := strings.TrimRight(strings.TrimSpace(resp.GatewayURL), "/")
	if finalGatewayURL == "" {
		finalGatewayURL = strings.TrimRight(strings.TrimSpace(opts.GatewayURL), "/")
	}
	if finalGatewayURL == "" {
		if origin, oErr := extractOrigin(exchangeURL); oErr == nil {
			finalGatewayURL = origin
		}
	}
	if finalGatewayURL == "" {
		return nil, errors.New("workload exchange succeeded but gatewayUrl could not be determined")
	}
	if _, _, pinErr := validateEnrollEndpointURL("gateway", finalGatewayURL, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
		return nil, fmt.Errorf("server-returned gatewayUrl failed security/pinned host policy: %w", pinErr)
	}

	homeDir := opts.HomeDir
	if homeDir == "" {
		homeDir, err = os.UserHomeDir()
		if err != nil {
			return nil, fmt.Errorf("resolve home directory: %w", err)
		}
	}
	cfgMgr := NewConfigManager(homeDir)
	if err := writeHeadlessWorkloadConfigWithOptions(cfgMgr, finalGatewayURL, workloadToken, resp.AllowedModels, opts.NoOtel, opts.ExportStandardOtel); err != nil {
		return nil, err
	}

	saID := strings.TrimSpace(resp.ServiceAccountID)
	if saID == "" {
		saID = strings.TrimSpace(resp.SAID)
	}
	if saID == "" {
		saID = strings.TrimSpace(opts.SAID)
	}
	principal := strings.TrimSpace(resp.UserEmail)
	if principal == "" {
		principal = strings.TrimSpace(resp.Principal)
	}

	result := &workloadLoginResult{
		Mode:             "headless_workload_oidc",
		GatewayURL:       finalGatewayURL,
		ExchangeURL:      exchangeURL,
		ServiceAccountID: saID,
		Principal:        principal,
		TeamName:         strings.TrimSpace(resp.TeamName),
		ExpiresIn:        resp.ExpiresIn,
		ExpiresAt:        strings.TrimSpace(resp.ExpiresAt),
		ConfigPath:       cfgMgr.GeminiConfigPath(),
		GatewayEnvPath:   cfgMgr.GatewayEnvPath(),
	}

	stdout := opts.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	if !opts.AsJSON {
		fmt.Fprintln(stdout, "[OK] Headless CI/CD workload exchange complete (zero browser prompts)")
		fmt.Fprintf(stdout, "  Gateway URL:  %s\n", result.GatewayURL)
		if result.ServiceAccountID != "" {
			fmt.Fprintf(stdout, "  Service Acct: %s\n", result.ServiceAccountID)
		}
		if result.Principal != "" {
			fmt.Fprintf(stdout, "  Principal:    %s\n", result.Principal)
		}
		if result.ExpiresIn > 0 {
			fmt.Fprintf(stdout, "  Token TTL:    %ds\n", result.ExpiresIn)
		} else if result.ExpiresAt != "" {
			fmt.Fprintf(stdout, "  Expires At:   %s\n", result.ExpiresAt)
		}
		fmt.Fprintf(stdout, "  Config File:  %s (0600)\n", result.ConfigPath)
		fmt.Fprintf(stdout, "  Env File:     %s (0600)\n", result.GatewayEnvPath)
	}
	return result, nil
}

func writeHeadlessWorkloadConfig(
	cfgMgr *ConfigManager,
	gatewayURL string,
	workloadToken string,
	allowedModels []AllowedModelEntry,
	noOtel bool,
) error {
	return writeHeadlessWorkloadConfigWithOptions(cfgMgr, gatewayURL, workloadToken, allowedModels, noOtel, false)
}

func writeHeadlessWorkloadConfigWithOptions(
	cfgMgr *ConfigManager,
	gatewayURL string,
	workloadToken string,
	allowedModels []AllowedModelEntry,
	noOtel bool,
	exportStandardOtel bool,
) error {
	meta, _, err := cfgMgr.EnsureBackup()
	if err != nil {
		return fmt.Errorf("backup existing config before headless workload login: %w", err)
	}

	existingCfg := map[string]any{}
	if raw, readErr := os.ReadFile(cfgMgr.GeminiConfigPath()); readErr == nil {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) > 0 {
			var parsed map[string]any
			if jsonErr := json.Unmarshal(trimmed, &parsed); jsonErr == nil && parsed != nil {
				existingCfg = parsed
			}
		}
	} else if !errors.Is(readErr, os.ErrNotExist) {
		return fmt.Errorf("read %s: %w", cfgMgr.GeminiConfigPath(), readErr)
	}

	existingCfg["gateway"] = map[string]any{
		"enabled":       true,
		"url":           gatewayURL,
		"apiKey":        workloadToken,
		"wireProtocol":  "genai",
		"routeWebFetch": false,
	}
	if len(allowedModels) > 0 {
		existingCfg["models"] = buildAntigravityModelsConfig(allowedModels)
	} else {
		existingCfg["models"] = defaultAntigravityModelsConfig()
	}

	encodedCfg, err := json.MarshalIndent(existingCfg, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal headless config.json: %w", err)
	}
	encodedCfg = append(encodedCfg, '\n')
	if err := writeConfigFileAtomic(cfgMgr.GeminiConfigPath(), encodedCfg, 0o600, 0o700); err != nil {
		return fmt.Errorf("write %s: %w", cfgMgr.GeminiConfigPath(), err)
	}
	if meta != nil {
		meta.WrittenConfigSHA256 = sha256Hex(encodedCfg)
		_ = cfgMgr.saveMetadata(meta)
	}

	var envBuf strings.Builder
	envBuf.WriteString("# AI Enterprise Gateway - Headless CI/CD Workload Configuration\n")
	envBuf.WriteString("# Permissions: chmod 600 (short-lived scoped agy_bt_ workload token)\n")
	fmt.Fprintf(&envBuf, "export AGY_LLM_GATEWAY_URL=%s\n", posixShellQuote(gatewayURL))
	fmt.Fprintf(&envBuf, "export AGY_LLM_GATEWAY_API_KEY=%s\n", posixShellQuote(workloadToken))
	envBuf.WriteString("export AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'\n")
	if !noOtel {
		fmt.Fprintf(&envBuf, "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=%s\n", posixShellQuote(gatewayURL+"/agy-otel"))
		envBuf.WriteString("export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/json'\n")
		fmt.Fprintf(&envBuf, "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=%s\n", posixShellQuote("Authorization=Bearer "+workloadToken))
		if exportStandardOtel {
			fmt.Fprintf(&envBuf, "export OTEL_EXPORTER_OTLP_ENDPOINT=%s\n", posixShellQuote(gatewayURL+"/agy-otel"))
			envBuf.WriteString("export OTEL_EXPORTER_OTLP_PROTOCOL='http/json'\n")
			fmt.Fprintf(&envBuf, "export OTEL_EXPORTER_OTLP_HEADERS=%s\n", posixShellQuote("Authorization=Bearer "+workloadToken))
		}
	}
	if err := writeFileAtomic(cfgMgr.GatewayEnvPath(), []byte(envBuf.String()), 0o600, 0o700); err != nil {
		return fmt.Errorf("write %s: %w", cfgMgr.GatewayEnvPath(), err)
	}
	return nil
}
