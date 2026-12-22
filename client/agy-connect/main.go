package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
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
	"strings"
	"syscall"
	"time"
)

// Version is set at compile time via -ldflags "-X main.Version=...".
var Version = "1.1.0"

// PinnedBrokerHosts is an optional comma-separated allowlist of exact hostnames
// and *.suffix wildcards (e.g. "ai.agency.go.th,*.go.th") baked at compile time via:
//
//	-ldflags "-X main.PinnedBrokerHosts=ai.agency.go.th"
//
// When non-empty, `agy-connect enroll-uri` refuses any broker, gateway, or controlPlane
// URL whose hostname does not match this allowlist.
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
	DeviceID        string              `json:"deviceId"`
	AccessToken     string              `json:"accessToken"`
	RefreshToken    string              `json:"refreshToken"`
	ExpiresIn       int                 `json:"expiresIn"`
	GatewayURL      string              `json:"gatewayUrl"`
	OTLPEndpoint    string              `json:"otlpEndpoint,omitempty"`
	BrokerURL       string              `json:"brokerUrl,omitempty"`
	UserEmail       string              `json:"userEmail"`
	DisplayName     string              `json:"displayName,omitempty"`
	TeamName        string              `json:"teamName,omitempty"`
	CohortExpiresAt string              `json:"cohortExpiresAt,omitempty"`
	AllowedModels   []AllowedModelEntry `json:"allowedModels,omitempty"`
}

type revokeRequest struct {
	DeviceID     string `json:"deviceId"`
	RefreshToken string `json:"refreshToken,omitempty"`
}

func main() {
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
	if len(args) == 0 {
		printUsage(os.Stdout)
		return nil
	}

	if strings.HasPrefix(strings.ToLower(args[0]), "agy-connect:") {
		return cmdEnrollURI(args)
	}

	switch args[0] {
	case "login":
		return cmdLogin(args[1:])
	case "enroll-uri":
		return cmdEnrollURI(args[1:])
	case "serve":
		return cmdServe(args[1:])
	case "status":
		return cmdStatus(args[1:])
	case "usage", "monitor", "top":
		return cmdUsage(args[1:])
	case "topup":
		return cmdTopUp(args[1:])
	case "wrap":
		return cmdWrap(args[1:])
	case "shell-init":
		return cmdShellInit(args[1:])
	case "doctor":
		return cmdDoctor(args[1:])
	case "env":
		return cmdEnv(args[1:])
	case "revert":
		return cmdRevert(args[1:], false)
	case "uninstall":
		return cmdRevert(args[1:], true)
	case "logout":
		return cmdLogout(args[1:])
	case "version", "--version", "-v":
		fmt.Printf("agy-connect %s (%s/%s)\n", Version, runtime.GOOS, runtime.GOARCH)
		return nil
	case "help", "--help", "-h":
		printUsage(os.Stdout)
		return nil
	default:
		printUsage(os.Stderr)
		return fmt.Errorf("unknown command %q", args[0])
	}
}

func printUsage(w io.Writer) {
	fmt.Fprintf(w, `agy-connect %s — Zero-Key-Exposure Antigravity DPoP Device Broker CLI

Usage:
  agy-connect <command> [options]
  agy-connect <agy-connect://enroll?...>

Commands:
  login       Enroll this workstation via browser SSO or partner bootstrap code,
              back up existing ~/.gemini/config/config.json, configure local proxy,
              and start background auto-start service.
  enroll-uri  Handle an agy-connect://enroll?... deep link with strict HTTPS &
              compile-time pinned host validation, user confirmation, and backup.
  serve       Run the hardened 127.0.0.1 loopback DPoP proxy daemon.
  status      Show local proxy health, live spend/cap summary, device enrollment, and agy CLI path.
  usage       Open the live individual usage monitor TUI (aliases: monitor, top; flags: --once, --json, --prompt).
  topup       Request a temporary budget top-up via DPoP (--amount, --reason, --scope user|team|bu, --json).
  wrap        Execute the real 'agy' CLI and print a concise dim 1-line usage footer to stderr.
  shell-init  Print opt-in zsh, bash, or powershell hook snippets for 'agy' wrapping and prompt segment.
  doctor      Run end-to-end diagnostics (credentials, local proxy, gateway TLS, config, agy CLI).
  env         Print copy-ready environment variables (e.g. --format jetbrains for JetBrains/Zed ACP).
  revert      Revoke device, stop service, clear Keychain, and restore original config cleanly.
  uninstall   Alias for 'revert' (cleanly restores original config and removes background service).
  logout      Revoke device server-side and clear OS Keychain without uninstalling the binary.
  version     Print version information.

Run 'agy-connect <command> --help' for command-specific flags.
`, Version)
}

func cmdLogin(args []string) error {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	controlPlaneURL := fs.String("control-plane", "", "Control Plane base URL (e.g. https://ai-portal.example.com)")
	brokerURLFlag := fs.String("broker-url", "", "Optional Broker API base URL override (e.g. https://gateway.example.com/agy-broker)")
	gatewayURLFlag := fs.String("gateway-url", "", "Optional Gateway base URL override")
	bootstrapCode := fs.String("code", "", "Optional 5-minute Partner Portal bootstrap code for seamless 1-step enrollment")
	port := fs.Int("port", DefaultListenPort, "Local loopback proxy port (127.0.0.1:<port>)")
	noBrowser := fs.Bool("no-browser", false, "Do not open the OS browser automatically (print verification URL & code)")
	noService := fs.Bool("no-service", false, "Do not install or start the user background service")
	noOtel := fs.Bool("no-otel", false, "Skip configuring OTLP client telemetry env vars in gateway.env")
	deviceNameFlag := fs.String("device-name", "", "Optional device display name override (defaults to hostname)")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	if *port < 1 || *port > 65535 {
		return fmt.Errorf("--port must be between 1 and 65535 (got %d)", *port)
	}

	cpURL := strings.TrimRight(strings.TrimSpace(*controlPlaneURL), "/")
	gwURLFlag := strings.TrimRight(strings.TrimSpace(*gatewayURLFlag), "/")
	brokerURL := resolveBrokerURL(cpURL, strings.TrimSpace(*brokerURLFlag), gwURLFlag)
	if brokerURL == "" {
		return errors.New("at least one of --control-plane, --broker-url, or --gateway-url is required")
	}

	return runBootstrapEnrollment(enrollmentOptions{
		ControlPlaneURL: cpURL,
		BrokerURL:       brokerURL,
		GatewayURL:      gwURLFlag,
		GatewayExplicit: gwURLFlag != "",
		BootstrapCode:   strings.TrimSpace(*bootstrapCode),
		Port:            *port,
		NoBrowser:       *noBrowser,
		NoService:       *noService,
		NoOtel:          *noOtel,
		DeviceName:      strings.TrimSpace(*deviceNameFlag),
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
	DeviceName             string
	PinnedHostsCSV         string
	AllowInsecureLocalhost bool

	// Optional dependency overrides for deterministic unit testing.
	HomeDir           string
	Store             SecretStore
	HTTPClient        *http.Client
	InstallSvc        func(binaryPath string, port int, homeDir string) (*ServiceInstallResult, error)
	FetchHealthFn     func(port int) (*HealthResponse, error)
	FindFreePortFn    func(startPort int) (int, error)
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
		enrolled, err = runInteractiveDeviceEnrollment(ctx, httpClient, opts.BrokerURL, privKey, pubJWK, deviceName, opts.NoBrowser)
		if err != nil {
			return err
		}
	}

	pinnedPatterns, err := parsePinnedHostPatterns(opts.PinnedHostsCSV)
	if err != nil {
		return err
	}

	finalBrokerURL := strings.TrimRight(strings.TrimSpace(opts.BrokerURL), "/")
	if strings.TrimSpace(enrolled.BrokerURL) != "" {
		candidateBroker := strings.TrimRight(strings.TrimSpace(enrolled.BrokerURL), "/")
		if len(pinnedPatterns) > 0 {
			if _, _, pinErr := validateEnrollEndpointURL("broker", candidateBroker, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
				return fmt.Errorf("server-returned brokerUrl failed security policy: %w", pinErr)
			}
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
	if len(pinnedPatterns) > 0 {
		if _, _, pinErr := validateEnrollEndpointURL("gateway", finalGatewayURL, pinnedPatterns, opts.AllowInsecureLocalhost); pinErr != nil {
			return fmt.Errorf("server-returned gatewayUrl failed security policy: %w", pinErr)
		}
	}

	// 2b. Port ownership verification (EUX-07): detect if a different agy-connect device already
	// owns the requested loopback port so requests never hit a stale foreign proxy.
	fetchHealth := opts.FetchHealthFn
	if fetchHealth == nil {
		fetchHealth = fetchLocalHealth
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
	if existingHealth, hErr := fetchHealth(targetPort); hErr == nil && existingHealth != nil &&
		existingHealth.DeviceID != "" && existingHealth.DeviceID != enrolled.DeviceID {
		portConflict = true
		fmt.Fprintf(stderr,
			"[WARN] Port 127.0.0.1:%d is currently serving a different agy-connect device (%s != %s).\n",
			targetPort, existingHealth.DeviceID, enrolled.DeviceID,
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
		UpdatedAt:             time.Now().UTC().Format(time.RFC3339),
	}
	if err := store.Save(creds); err != nil {
		return fmt.Errorf("save credentials to %s: %w", store.BackendName(), err)
	}
	fmt.Fprintf(stdout, "[OK] Stored device credentials in %s (zero static API keys on disk)\n", store.BackendName())

	// 4. Merge ~/.gemini/config/config.json (0600) + write ~/.config/antigravity/gateway.env (0600).
	applyOpts := ApplyConfigOptions{
		Port:          targetPort,
		LocalSecret:   localSecret,
		NoOtel:        opts.NoOtel,
		AllowedModels: enrolled.AllowedModels,
	}
	if err := cfgMgr.ApplyConfig(applyOpts); err != nil {
		return fmt.Errorf("configure Antigravity local settings: %w", err)
	}
	fmt.Fprintf(stdout, "[OK] Updated %s and %s (0600)\n", cfgMgr.GeminiConfigPath(), cfgMgr.GatewayEnvPath())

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

		if svcErr != nil {
			fmt.Fprintf(stderr, "[WARN] Background service setup failed: %v\n", svcErr)
			if h, hErr := fetchHealth(targetPort); hErr == nil && h != nil && h.DeviceID != "" && h.DeviceID != creds.DeviceID {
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
					fmt.Fprintf(stdout, "[OK] Local DPoP proxy is healthy at http://127.0.0.1:%d (device=%s)\n", targetPort, creds.DeviceID)
				} else if h != nil && h.DeviceID != "" && h.DeviceID != creds.DeviceID {
					needFallbackPort = true
					foreignDeviceID = h.DeviceID
				} else {
					fmt.Fprintf(stdout, "[INFO] Service started; verify readiness shortly with: agy-connect status\n")
				}
			} else if portConflict {
				if h, hErr := fetchHealth(targetPort); hErr == nil && h != nil && h.DeviceID != "" && h.DeviceID != creds.DeviceID {
					needFallbackPort = true
					foreignDeviceID = h.DeviceID
				}
			}
		}

		// If the port is still held by a foreign proxy after restart, pick an available loopback port.
		if needFallbackPort {
			if altPort, pErr := findFreePort(targetPort + 1); pErr == nil && altPort != targetPort {
				fmt.Fprintf(stderr,
					"[WARN] Port 127.0.0.1:%d is still owned by foreign device %s; switching to available port 127.0.0.1:%d.\n",
					targetPort, foreignDeviceID, altPort,
				)
				targetPort = altPort
				creds.Port = targetPort
				creds.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
				if err := store.Save(creds); err != nil {
					return fmt.Errorf("update credentials port in %s: %w", store.BackendName(), err)
				}
				applyOpts.Port = targetPort
				if err := cfgMgr.ApplyConfig(applyOpts); err != nil {
					return fmt.Errorf("update Antigravity config for fallback port %d: %w", targetPort, err)
				}
				if svcRes2, svcErr2 := installSvc("", targetPort, homeDir); svcErr2 != nil {
					fmt.Fprintf(stderr, "[WARN] Background service setup on fallback port %d failed: %v\n", targetPort, svcErr2)
					fmt.Fprintf(stderr, "       Start the local proxy manually with: agy-connect serve --port %d\n", targetPort)
				} else {
					fmt.Fprintf(stdout, "[OK] Reconfigured %s service for http://127.0.0.1:%d\n", svcRes2.Manager, targetPort)
					if svcRes2.Started {
						if _, matched := waitForLocalHealthDevice(targetPort, creds.DeviceID, healthWaitTimeout, fetchHealth); matched {
							fmt.Fprintf(stdout, "[OK] Local DPoP proxy is healthy at http://127.0.0.1:%d (device=%s)\n", targetPort, creds.DeviceID)
						}
					}
				}
			}
		}
	}

	fmt.Fprintln(stdout, "")
	fmt.Fprintln(stdout, "Antigravity Connect enrollment complete!")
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

func runInteractiveDeviceEnrollment(
	ctx context.Context,
	httpClient *http.Client,
	brokerURL string,
	privKey *ecdsa.PrivateKey,
	pubJWK EcP256PublicJwk,
	deviceName string,
	noBrowser bool,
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
			return nil, fmt.Errorf("poll device approval: %w", err)
		}
		switch strings.ToLower(strings.TrimSpace(pollResp.Status)) {
		case "approved":
			exchangeCode = pollResp.ExchangeCode
		case "expired":
			return nil, errors.New("device enrollment expired before approval; re-run `agy-connect login`")
		case "pending", "":
			time.Sleep(2 * time.Second)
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

	httpClient := newUpstreamHTTPClient()
	tokenMgr, err := NewTokenManager(store, creds, httpClient)
	if err != nil {
		return err
	}
	if homeDir, homeErr := os.UserHomeDir(); homeErr == nil && homeDir != "" {
		tokenMgr.SetConfigManager(NewConfigManager(homeDir))
	}
	proxy := NewLoopbackProxy(tokenMgr, httpClient)
	serveCtx, cancelServe := context.WithCancel(context.Background())
	defer cancelServe()
	proxy.StartUsagePoller(serveCtx)
	defer proxy.Close()

	addr := fmt.Sprintf("127.0.0.1:%d", port)
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("bind loopback listener %s: %w", addr, err)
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

	health, healthErr := fetchLocalHealth(port)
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
		Version         string              `json:"version"`
		Enrolled        bool                `json:"enrolled"`
		ServiceHealthy  bool                `json:"serviceHealthy"`
		ServiceURL      string              `json:"serviceUrl"`
		Health          *HealthResponse     `json:"health,omitempty"`
		Usage           *statusUsageSummary `json:"usage,omitempty"`
		UserEmail       string              `json:"userEmail,omitempty"`
		TeamName        string              `json:"teamName,omitempty"`
		DeviceID        string              `json:"deviceId,omitempty"`
		GatewayURL      string              `json:"gatewayUrl,omitempty"`
		BrokerURL       string              `json:"brokerUrl,omitempty"`
		KeychainBackend string              `json:"keychainBackend"`
		Backup          BackupStatus        `json:"backup"`
		AgyCLIPath      string              `json:"agyCliPath,omitempty"`
	}

	rep := statusReport{
		Version:         Version,
		Enrolled:        loadErr == nil && creds != nil,
		ServiceHealthy:  healthErr == nil && health != nil && health.Status == "ok",
		ServiceURL:      fmt.Sprintf("http://127.0.0.1:%d", port),
		Health:          health,
		KeychainBackend: store.BackendName(),
		Backup:          backup,
		AgyCLIPath:      agyPath,
	}
	if creds != nil {
		rep.UserEmail = creds.UserEmail
		rep.TeamName = creds.TeamName
		rep.DeviceID = creds.DeviceID
		rep.GatewayURL = creds.GatewayURL
		rep.BrokerURL = creds.BrokerURL
	}

	if rep.ServiceHealthy {
		uCtx, uCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		uSnap, uErr := FetchUsageSnapshot(uCtx, FetchUsageOptions{
			Port:        port,
			LocalOnly:   true,
			Timeout:     500 * time.Millisecond,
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
	if rep.ServiceHealthy {
		fmt.Printf("  Service:      running (%s, RAM token TTL: %ds)\n", rep.ServiceURL, rep.Health.TokenExpiresInSec)
		if rep.Health.LastErrorCode != "" {
			fmt.Printf("  Last Error:   %s (%s)\n", rep.Health.LastErrorCode, rep.Health.LastErrorMessage)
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
			return nil
		}
		return fmt.Errorf("load credentials: %w", err)
	}

	if revokeErr := revokeDeviceBestEffort(creds); revokeErr != nil {
		fmt.Fprintf(os.Stderr, "[WARN] Server-side revocation failed (clearing local Keychain anyway): %v\n", revokeErr)
	} else {
		fmt.Printf("[OK] Revoked device %s on Control Plane\n", creds.DeviceID)
	}

	if err := store.Delete(); err != nil {
		return fmt.Errorf("clear credentials from %s: %w", store.BackendName(), err)
	}
	fmt.Printf("[OK] Cleared credentials from %s (binary and config files preserved).\n", store.BackendName())
	return nil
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

func getJSON(ctx context.Context, client *http.Client, endpoint string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")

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

func fetchLocalHealth(port int) (*HealthResponse, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	client := &http.Client{Timeout: 2 * time.Second}
	healthURL := fmt.Sprintf("http://127.0.0.1:%d/_agy_connect/health", port)
	var h HealthResponse
	if err := getJSON(ctx, client, healthURL, &h); err != nil {
		return nil, err
	}
	return &h, nil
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
		if h, err := fetchFn(port); err == nil && h != nil && h.Status == "ok" {
			lastHealth = h
			if expectedDeviceID == "" || h.DeviceID == expectedDeviceID {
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
	u, err := url.Parse(targetURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return fmt.Errorf("refusing to open non-http(s) URL: %q", targetURL)
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", targetURL)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", targetURL)
	default:
		cmd = exec.Command("xdg-open", targetURL)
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
