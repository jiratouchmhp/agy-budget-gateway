package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	DoctorStatusPass = "PASS"
	DoctorStatusWarn = "WARN"
	DoctorStatusFail = "FAIL"
)

// DoctorCheck represents a single diagnostic row produced by `agy-connect doctor`.
type DoctorCheck struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Status  string `json:"status"`
	Message string `json:"message"`
}

// DoctorSummary aggregates PASS/WARN/FAIL counts.
type DoctorSummary struct {
	Pass int `json:"pass"`
	Warn int `json:"warn"`
	Fail int `json:"fail"`
}

// DoctorReport is the structured output of `agy-connect doctor`.
type DoctorReport struct {
	Version       string        `json:"version"`
	OverallStatus string        `json:"overallStatus"`
	OK            bool          `json:"ok"`
	Summary       DoctorSummary `json:"summary"`
	Checks        []DoctorCheck `json:"checks"`
}

type doctorOptions struct {
	HomeDir        string
	Store          SecretStore
	PortOverride   int
	HTTPClient     *http.Client
	NowFn          func() time.Time
	FetchHealthFn  func(port int) (*HealthResponse, error)
	FindAgyPathFn  func(homeDir string) string
	AgyVersionFn   func(agyPath string) (string, error)
	EnvLookup      func(string) string // optional env lookup override for deterministic tests
	LocalProxyBase string              // optional local proxy base URL override for OTLP probe tests
	GOOS           string
}

func cmdDoctor(args []string) error {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "Output diagnostics report as JSON")
	portFlag := fs.Int("port", 0, "Local loopback proxy port override")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if *portFlag < 0 || *portFlag > 65535 {
		return fmt.Errorf("--port must be between 1 and 65535 (got %d)", *portFlag)
	}

	homeDir, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	store, err := DefaultSecretStore()
	if err != nil {
		return err
	}

	report := runDoctorChecks(context.Background(), doctorOptions{
		HomeDir:      homeDir,
		Store:        store,
		PortOverride: *portFlag,
	})
	return writeDoctorReport(os.Stdout, report, *asJSON)
}

func writeDoctorReport(w io.Writer, report DoctorReport, asJSON bool) error {
	if asJSON {
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		return enc.Encode(report)
	}

	fmt.Fprintf(w, "agy-connect doctor (v%s)\n", report.Version)
	for _, c := range report.Checks {
		fmt.Fprintf(w, "  [%-4s] %-22s %s\n", c.Status, c.Name+":", c.Message)
	}
	fmt.Fprintf(w, "\nSummary: %d PASS, %d WARN, %d FAIL\n", report.Summary.Pass, report.Summary.Warn, report.Summary.Fail)
	return nil
}

func runDoctorChecks(ctx context.Context, opts doctorOptions) DoctorReport {
	nowFn := opts.NowFn
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	now := nowFn()

	fetchHealth := opts.FetchHealthFn
	findAgy := opts.FindAgyPathFn
	if findAgy == nil {
		findAgy = findAgyCLIPath
	}
	agyVersion := opts.AgyVersionFn
	if agyVersion == nil {
		agyVersion = detectAgyCLIVersion
	}
	effectiveOS := opts.GOOS
	if effectiveOS == "" {
		effectiveOS = runtime.GOOS
	}
	httpClient := opts.HTTPClient
	if httpClient == nil {
		httpClient = newUpstreamHTTPClient()
		httpClient.Timeout = 5 * time.Second
	}

	cfgMgr := NewConfigManager(opts.HomeDir)
	cfgMgr.GOOS = effectiveOS
	cfgMgr.EnvLookup = opts.EnvLookup

	// 1. Stored OS Keychain / DPAPI / encrypted-file credentials & deviceId + cohort expiry check.
	var creds *StoredCredentials
	var loadErr error
	backendName := "unknown"
	if opts.Store != nil {
		backendName = opts.Store.BackendName()
		creds, loadErr = opts.Store.Load()
	} else {
		loadErr = ErrCredentialsNotFound
	}
	check1 := doctorCheckCredentials(creds, loadErr, backendName, now)

	port := opts.PortOverride
	if port == 0 {
		if creds != nil && creds.Port >= 1 && creds.Port <= 65535 {
			port = creds.Port
		} else if cfgPort, _, cfgErr := readLocalGatewayConfig(cfgMgr.GeminiConfigPath()); cfgErr == nil && cfgPort > 0 {
			port = cfgPort
		} else {
			port = DefaultListenPort
		}
	}

	// 2. Local loopback proxy /_agy_connect/health reachability & deviceId ownership verification (EUX-07).
	if fetchHealth == nil {
		secret := resolveLocalSecretForHealth(opts.HomeDir, creds)
		fetchHealth = func(p int) (*HealthResponse, error) {
			return fetchLocalHealthWithSecret(p, secret, 2*time.Second)
		}
	}
	check2 := doctorCheckLocalProxy(port, creds, fetchHealth)

	// 3. Remote Gateway /healthz or /agy-broker/jwks.json TLS reachability.
	check3 := doctorCheckRemoteGateway(ctx, httpClient, creds)

	// 4. System clock skew against the control plane HTTP Date header.
	checkClock := doctorCheckClockSkew(ctx, httpClient, creds, nowFn)

	// 5. ~/.gemini/config/config.json existence, 0600 perms, X-AGY-Local-Secret presence, and backup manifest status.
	check4 := doctorCheckConfigAndBackup(cfgMgr, creds, effectiveOS)

	// 6. agy CLI detection & version.
	check5 := doctorCheckAgyCLI(opts.HomeDir, findAgy, agyVersion)

	// 7. OTLP Tool Telemetry config + authenticated empty-batch JSON probe to /agy-otel/v1/logs.
	check6 := doctorCheckOTLPTelemetry(ctx, cfgMgr, creds, opts.Store, port, check2.Status == DoctorStatusPass, httpClient, opts)

	// 8. Company models in the GitHub Copilot CLI.
	check7 := doctorCheckCopilotCLI(cfgMgr, creds.CopilotDefaultModelID())

	// 9. Claude Code local settings status (read-only, never prints key bytes).
	check8 := doctorCheckClaudeCode(cfgMgr)

	// 10. Codex local settings status (read-only, never prints key bytes).
	check9 := doctorCheckCodex(cfgMgr)

	checks := []DoctorCheck{check1, check2, check3, checkClock, check4, check5, check6, check7, check8, check9}
	var summary DoctorSummary
	for _, c := range checks {
		switch c.Status {
		case DoctorStatusPass:
			summary.Pass++
		case DoctorStatusWarn:
			summary.Warn++
		case DoctorStatusFail:
			summary.Fail++
		}
	}

	overall := DoctorStatusPass
	if summary.Fail > 0 {
		overall = DoctorStatusFail
	} else if summary.Warn > 0 {
		overall = DoctorStatusWarn
	}

	return DoctorReport{
		Version:       Version,
		OverallStatus: overall,
		OK:            summary.Fail == 0,
		Summary:       summary,
		Checks:        checks,
	}
}

func doctorCheckCredentials(creds *StoredCredentials, loadErr error, backend string, now time.Time) DoctorCheck {
	check := DoctorCheck{
		ID:   "credentials",
		Name: "Credentials & Cohort",
	}
	if loadErr != nil || creds == nil {
		check.Status = DoctorStatusFail
		if errors.Is(loadErr, ErrCredentialsNotFound) || creds == nil {
			check.Message = fmt.Sprintf("not enrolled (no credentials in %s); run 'agy-connect login' or open an enrollment link", backend)
		} else {
			check.Message = fmt.Sprintf("failed to load credentials from %s: %v", backend, loadErr)
		}
		return check
	}
	if strings.TrimSpace(creds.DeviceID) == "" {
		check.Status = DoctorStatusFail
		check.Message = fmt.Sprintf("stored credentials in %s are missing deviceId; re-run 'agy-connect login'", backend)
		return check
	}
	if _, keyErr := creds.PrivateKey(); keyErr != nil {
		check.Status = DoctorStatusFail
		check.Message = fmt.Sprintf("stored P-256 device key in %s is invalid: %v", backend, keyErr)
		return check
	}

	cohortNote := "no cohort expiry"
	if rawExp := strings.TrimSpace(creds.CohortExpiresAt); rawExp != "" {
		expTime, parseErr := parseFlexibleTimestamp(rawExp)
		if parseErr != nil {
			check.Status = DoctorStatusWarn
			check.Message = fmt.Sprintf("enrolled as %s (device=%s, store=%s), but cohortExpiresAt %q could not be parsed", creds.UserEmail, creds.DeviceID, backend, rawExp)
			return check
		}
		if !now.Before(expTime) {
			check.Status = DoctorStatusFail
			check.Message = fmt.Sprintf("cohort grant expired on %s (user=%s, device=%s, store=%s); contact your administrator", expTime.Format(time.RFC3339), creds.UserEmail, creds.DeviceID, backend)
			return check
		}
		remaining := expTime.Sub(now)
		if remaining <= 7*24*time.Hour {
			days := int(remaining.Hours() / 24)
			check.Status = DoctorStatusWarn
			check.Message = fmt.Sprintf("enrolled as %s (device=%s, store=%s), cohort expires soon on %s (%dd remaining)", creds.UserEmail, creds.DeviceID, backend, expTime.Format("2006-01-02"), days)
			return check
		}
		cohortNote = fmt.Sprintf("cohort valid until %s", expTime.Format("2006-01-02"))
	}

	check.Status = DoctorStatusPass
	check.Message = fmt.Sprintf("enrolled as %s (device=%s, store=%s, %s)", creds.UserEmail, creds.DeviceID, backend, cohortNote)
	return check
}

func doctorCheckLocalProxy(port int, creds *StoredCredentials, fetchHealth func(int) (*HealthResponse, error)) DoctorCheck {
	check := DoctorCheck{
		ID:   "local_proxy",
		Name: "Local Loopback Proxy",
	}
	health, err := fetchHealth(port)
	if err != nil || health == nil {
		check.Status = DoctorStatusFail
		check.Message = fmt.Sprintf("unreachable at http://127.0.0.1:%d/_agy_connect/health (%v); start with 'agy-connect serve --port %d'", port, err, port)
		return check
	}
	if health.Status != "ok" {
		check.Status = DoctorStatusFail
		if health.OK {
			check.Message = fmt.Sprintf("local proxy on 127.0.0.1:%d rejected stored %s (belongs to another session or device); restart service or re-run 'agy-connect login'", port, LocalSecretHeaderName)
		} else {
			check.Message = fmt.Sprintf("unhealthy status %q at http://127.0.0.1:%d/_agy_connect/health", health.Status, port)
		}
		return check
	}
	if creds != nil && creds.DeviceID != "" && health.DeviceID != creds.DeviceID {
		check.Status = DoctorStatusFail
		check.Message = fmt.Sprintf("port ownership mismatch on 127.0.0.1:%d: proxy serves deviceId=%q but stored credentials have deviceId=%q; restart service or re-run 'agy-connect login'", port, health.DeviceID, creds.DeviceID)
		return check
	}
	if health.LastErrorCode != "" {
		switch strings.ToUpper(health.LastErrorCode) {
		case "DEVICE_REVOKED", "COHORT_EXPIRED", "USER_INACTIVE", "TOKEN_REUSE_DETECTED", "REFRESH_TOKEN_REUSE",
			"INVALID_REFRESH_TOKEN", "DEVICE_REAUTH_REQUIRED", "BROKER_DISABLED",
			"LOCAL_AUTH_DISABLED", "TEAM_INACTIVE", "DEVICE_NOT_FOUND",
			"CLIENT_VERSION_UNSUPPORTED", "CLIENT_UPGRADE_REQUIRED":
			check.Status = DoctorStatusFail
			check.Message = fmt.Sprintf("reachable at http://127.0.0.1:%d (device=%s), but last broker error is %s: %s", port, health.DeviceID, health.LastErrorCode, health.LastErrorMessage)
			return check
		default:
			check.Status = DoctorStatusWarn
			check.Message = fmt.Sprintf("reachable at http://127.0.0.1:%d (device=%s), recent warning %s: %s", port, health.DeviceID, health.LastErrorCode, health.LastErrorMessage)
			return check
		}
	}
	if health.UpgradeRequired {
		check.Status = DoctorStatusWarn
		hint := health.UpgradeHint
		if hint == "" {
			hint = fmt.Sprintf("client upgrade recommended (min version %s)", health.MinClientVersion)
		}
		check.Message = fmt.Sprintf("reachable at http://127.0.0.1:%d (device=%s), %s", port, health.DeviceID, hint)
		return check
	}

	check.Status = DoctorStatusPass
	check.Message = fmt.Sprintf("healthy at http://127.0.0.1:%d (device=%s matches credentials, RAM token TTL %ds)", port, health.DeviceID, health.TokenExpiresInSec)
	return check
}

func doctorCheckRemoteGateway(ctx context.Context, client *http.Client, creds *StoredCredentials) DoctorCheck {
	check := DoctorCheck{
		ID:   "remote_gateway",
		Name: "Remote Gateway TLS",
	}
	if creds == nil || (strings.TrimSpace(creds.GatewayURL) == "" && strings.TrimSpace(creds.BrokerURL) == "") {
		check.Status = DoctorStatusWarn
		check.Message = "skipped (no gatewayUrl configured in stored credentials)"
		return check
	}

	var candidates []string
	gw := strings.TrimRight(strings.TrimSpace(creds.GatewayURL), "/")
	if gw != "" {
		candidates = append(candidates, gw+"/healthz", gw+"/agy-broker/jwks.json")
	}
	if br := strings.TrimRight(strings.TrimSpace(creds.BrokerURL), "/"); br != "" {
		jwks := br + "/jwks.json"
		candidates = appendUniqueString(candidates, jwks)
	}

	var lastFailure string
	for _, probeURL := range candidates {
		probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, probeURL, nil)
		if err != nil {
			cancel()
			lastFailure = fmt.Sprintf("%s: %v", probeURL, err)
			continue
		}
		req.Header.Set("Accept", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			cancel()
			lastFailure = fmt.Sprintf("%s: %v", probeURL, err)
			continue
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		cancel()

		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			u, _ := url.Parse(probeURL)
			if resp.TLS != nil {
				check.Status = DoctorStatusPass
				check.Message = fmt.Sprintf("reachable at %s (HTTP %d, %s)", probeURL, resp.StatusCode, tlsVersionString(resp.TLS.Version))
				return check
			}
			if u != nil && strings.EqualFold(u.Scheme, "http") && !isLoopbackLocalhostName(strings.ToLower(u.Hostname())) {
				check.Status = DoctorStatusWarn
				check.Message = fmt.Sprintf("reachable at %s (HTTP %d), but using insecure http:// instead of https://", probeURL, resp.StatusCode)
				return check
			}
			check.Status = DoctorStatusPass
			check.Message = fmt.Sprintf("reachable at %s (HTTP %d, loopback)", probeURL, resp.StatusCode)
			return check
		}
		lastFailure = fmt.Sprintf("%s returned HTTP %d", probeURL, resp.StatusCode)
	}

	check.Status = DoctorStatusFail
	check.Message = fmt.Sprintf("remote gateway probe failed (%s)", lastFailure)
	return check
}

const maxAllowedClockSkew = 120 * time.Second

func doctorCheckClockSkew(ctx context.Context, client *http.Client, creds *StoredCredentials, nowFn func() time.Time) DoctorCheck {
	check := DoctorCheck{
		ID:   "clock_skew",
		Name: "Clock Skew",
	}
	if creds == nil {
		check.Status = DoctorStatusWarn
		check.Message = "skipped (no server URL configured in stored credentials)"
		return check
	}
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}

	var candidates []string
	addHealthCandidates := func(base string) {
		trimmed := strings.TrimRight(strings.TrimSpace(base), "/")
		if trimmed == "" {
			return
		}
		candidates = appendUniqueString(candidates, trimmed+"/api/v1/health")
		candidates = appendUniqueString(candidates, trimmed+"/healthz")
	}
	addHealthCandidates(creds.ControlPlaneURL)
	if origin, err := extractOrigin(creds.BrokerURL); err == nil && origin != "" {
		addHealthCandidates(origin)
	}
	addHealthCandidates(creds.GatewayURL)

	if len(candidates) == 0 {
		check.Status = DoctorStatusWarn
		check.Message = "skipped (no server URL configured in stored credentials)"
		return check
	}

	var (
		hasServerTime bool
		serverTime    time.Time
		sampleNow     time.Time
		hasFallback   bool
		fallbackTime  time.Time
		fallbackNow   time.Time
		lastFailure   string
	)
	for _, probeURL := range candidates {
		probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, probeURL, nil)
		if err != nil {
			cancel()
			lastFailure = fmt.Sprintf("%s: %v", probeURL, err)
			continue
		}
		reqStart := nowFn()
		resp, err := client.Do(req)
		reqEnd := nowFn()
		if err != nil {
			cancel()
			lastFailure = fmt.Sprintf("%s: %v", probeURL, err)
			continue
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		cancel()

		dateHdr := strings.TrimSpace(resp.Header.Get("Date"))
		if dateHdr == "" {
			lastFailure = fmt.Sprintf("%s returned no Date header", probeURL)
			continue
		}
		parsed, parseErr := http.ParseTime(dateHdr)
		if parseErr != nil {
			lastFailure = fmt.Sprintf("%s returned invalid Date header %q", probeURL, dateHdr)
			continue
		}
		mid := reqStart.Add(reqEnd.Sub(reqStart) / 2)
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			serverTime = parsed.UTC()
			sampleNow = mid.UTC()
			hasServerTime = true
			break
		}
		if !hasFallback {
			fallbackTime = parsed.UTC()
			fallbackNow = mid.UTC()
			hasFallback = true
		}
		lastFailure = fmt.Sprintf("%s returned HTTP %d", probeURL, resp.StatusCode)
	}

	if !hasServerTime && hasFallback {
		serverTime = fallbackTime
		sampleNow = fallbackNow
		hasServerTime = true
	}
	if !hasServerTime {
		check.Status = DoctorStatusWarn
		if lastFailure != "" {
			check.Message = fmt.Sprintf("could not check clock skew (%s)", lastFailure)
		} else {
			check.Message = "could not check clock skew (no Date header received from server)"
		}
		return check
	}

	skew := sampleNow.Sub(serverTime)
	absSkew := skew
	direction := "ahead"
	if absSkew < 0 {
		absSkew = -absSkew
		direction = "behind"
	}
	if absSkew > maxAllowedClockSkew {
		mins := int(math.Round(absSkew.Minutes()))
		if mins < 1 {
			mins = 1
		}
		check.Status = DoctorStatusWarn
		check.Message = fmt.Sprintf("Your computer's clock is %d minutes %s.", mins, direction)
		return check
	}

	check.Status = DoctorStatusPass
	check.Message = fmt.Sprintf("in sync with server (%ds offset)", int(math.Round(absSkew.Seconds())))
	return check
}

func doctorCheckConfigAndBackup(cfgMgr *ConfigManager, creds *StoredCredentials, effectiveOS string) DoctorCheck {
	check := DoctorCheck{
		ID:   "antigravity_config",
		Name: "Antigravity Config",
	}
	cfgPath := cfgMgr.GeminiConfigPath()
	info, err := os.Stat(cfgPath)
	if err != nil {
		check.Status = DoctorStatusFail
		if errors.Is(err, os.ErrNotExist) {
			check.Message = fmt.Sprintf("%s does not exist; run 'agy-connect login'", cfgPath)
		} else {
			check.Message = fmt.Sprintf("cannot inspect %s: %v", cfgPath, err)
		}
		return check
	}

	var warnings []string
	permNote := "permissions ok"
	if effectiveOS != "windows" {
		perm := info.Mode().Perm()
		if perm != 0o600 {
			warnings = append(warnings, fmt.Sprintf("permissions are %04o (expected 0600)", perm))
			permNote = fmt.Sprintf("%04o != 0600", perm)
		} else {
			permNote = "0600"
		}
	}

	_, secret, parseErr := readLocalGatewayConfig(cfgPath)
	if parseErr != nil {
		check.Status = DoctorStatusFail
		check.Message = fmt.Sprintf("%s could not be parsed: %v", cfgPath, parseErr)
		return check
	}
	if secret == "" {
		check.Status = DoctorStatusFail
		check.Message = fmt.Sprintf("%s is missing gateway.customHeaders.%s", cfgPath, LocalSecretHeaderName)
		return check
	}
	if creds != nil && creds.LocalSecret != "" && secret != creds.LocalSecret {
		check.Status = DoctorStatusFail
		check.Message = fmt.Sprintf("%s in %s does not match stored Keychain secret; re-run 'agy-connect login'", LocalSecretHeaderName, cfgPath)
		return check
	}

	backup := cfgMgr.GetBackupStatus()
	backupNote := "backup manifest absent"
	switch {
	case backup.OriginalFileExists:
		backupNote = fmt.Sprintf("pre-install backup present (%s)", backup.BackedUpAt)
	case backup.HasMetadata && !backup.ExistedBefore:
		backupNote = fmt.Sprintf("backup manifest recorded (fresh install %s)", backup.BackedUpAt)
	default:
		warnings = append(warnings, "pre-install backup manifest absent")
	}

	if len(warnings) > 0 {
		check.Status = DoctorStatusWarn
		check.Message = fmt.Sprintf("%s present with %s (%s)", cfgPath, LocalSecretHeaderName, strings.Join(warnings, "; "))
		return check
	}

	check.Status = DoctorStatusPass
	check.Message = fmt.Sprintf("%s (%s), %s verified, %s", cfgPath, permNote, LocalSecretHeaderName, backupNote)
	return check
}

func doctorCheckAgyCLI(homeDir string, findAgy func(string) string, getVersion func(string) (string, error)) DoctorCheck {
	check := DoctorCheck{
		ID:   "agy_cli",
		Name: "agy CLI",
	}
	agyPath := findAgy(homeDir)
	if agyPath == "" {
		check.Status = DoctorStatusWarn
		check.Message = "agy CLI not found on PATH (optional if using IDE extension only)"
		return check
	}
	ver, err := getVersion(agyPath)
	if err != nil {
		check.Status = DoctorStatusWarn
		check.Message = fmt.Sprintf("found at %s (version check failed: %v)", agyPath, err)
		return check
	}
	if ver == "" {
		check.Status = DoctorStatusPass
		check.Message = fmt.Sprintf("found at %s", agyPath)
		return check
	}
	check.Status = DoctorStatusPass
	check.Message = fmt.Sprintf("%s (%s)", agyPath, ver)
	return check
}

// doctorCheckCopilotCLI passes without models too. Many people do not use Copilot, and an admin can turn it off.
func doctorCheckCopilotCLI(cfgMgr *ConfigManager, preferredModelID ...string) DoctorCheck {
	command, err := cfgMgr.CopilotCLICommand(preferredModelID...)
	check := DoctorCheck{
		ID:      "copilot_cli",
		Name:    "GitHub Copilot CLI",
		Status:  DoctorStatusPass,
		Message: describeCopilotCLI(command, err),
	}
	if err != nil {
		check.Status = DoctorStatusWarn
	}
	return check
}

// doctorCheckClaudeCode reports read-only Claude Code settings status without printing key contents.
func doctorCheckClaudeCode(cfgMgr *ConfigManager) DoctorCheck {
	info := cfgMgr.InspectClaudeCodeConfig()
	check := DoctorCheck{
		ID:      "claude_code",
		Name:    "Claude Code",
		Status:  DoctorStatusPass,
		Message: describeClaudeCodeStatus(info),
	}
	if info.Status == ClaudeCodeStatusSkippedConflict ||
		info.Status == ClaudeCodeStatusSkippedInvalid ||
		(info.Status == ClaudeCodeStatusNotConfigured && info.Reason != "") {
		check.Status = DoctorStatusWarn
	}
	return check
}

// doctorCheckCodex reports read-only Codex settings status without printing key contents.
func doctorCheckCodex(cfgMgr *ConfigManager) DoctorCheck {
	info := cfgMgr.InspectCodexConfig()
	check := DoctorCheck{
		ID:      "codex",
		Name:    "Codex",
		Status:  DoctorStatusPass,
		Message: describeCodexStatus(info),
	}
	if info.Status == CodexStatusSkippedConflict ||
		info.Status == CodexStatusSkippedInvalid ||
		(info.Status == CodexStatusNotConfigured && info.Reason != "") {
		check.Status = DoctorStatusWarn
	}
	return check
}

const emptyOTLPLogsProbePayload = `{"resourceLogs":[]}`

// verifyLocalServiceGatewayConnectivity reuses doctor's empty-batch OTLP probe strictly
// through the local loopback service (never directly from the terminal) so login verifies
// the background daemon can reach the broker and Gateway with its own proxy and CA settings.
func verifyLocalServiceGatewayConnectivity(
	ctx context.Context,
	cfgMgr *ConfigManager,
	creds *StoredCredentials,
	port int,
) error {
	localBase := fmt.Sprintf("http://127.0.0.1:%d", port)
	localClient := &http.Client{
		Timeout:       8 * time.Second,
		Transport:     &http.Transport{Proxy: nil},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	defer localClient.CloseIdleConnections()

	check := doctorCheckOTLPTelemetry(ctx, cfgMgr, creds, nil, port, true, localClient, doctorOptions{
		HomeDir:        cfgMgr.HomeDir,
		LocalProxyBase: localBase,
		EnvLookup: func(key string) string {
			if key == "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT" {
				return localBase + "/agy-otel"
			}
			return ""
		},
	})
	if check.Status == DoctorStatusPass {
		return nil
	}
	return errors.New(check.Message)
}

func doctorCheckOTLPTelemetry(
	ctx context.Context,
	cfgMgr *ConfigManager,
	creds *StoredCredentials,
	store SecretStore,
	port int,
	localProxyHealthy bool,
	httpClient *http.Client,
	opts doctorOptions,
) DoctorCheck {
	check := DoctorCheck{
		ID:   "otlp_telemetry",
		Name: "OTLP Tool Telemetry",
	}

	envLookup := opts.EnvLookup
	if envLookup == nil {
		envLookup = os.Getenv
	}

	var otlpEndpoint string
	var otlpHeaders string
	configSource := ""

	if envRaw, err := os.ReadFile(cfgMgr.GatewayEnvPath()); err == nil {
		envMap := parseShellExports(string(envRaw))
		if ep := strings.TrimSpace(envMap["ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT"]); ep != "" {
			otlpEndpoint = ep
			otlpHeaders = strings.TrimSpace(envMap["ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"])
			configSource = "gateway.env"
		}
	}
	if otlpEndpoint == "" {
		if ep := strings.TrimSpace(envLookup("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT")); ep != "" {
			otlpEndpoint = ep
			otlpHeaders = strings.TrimSpace(envLookup("ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"))
			configSource = "environment"
		}
	}

	if otlpEndpoint == "" {
		check.Status = DoctorStatusWarn
		check.Message = "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT not configured in gateway.env or environment (disabled via --no-otel or not logged in)"
		return check
	}

	parsedHeaders := parseOTLPKeyValueHeaders(otlpHeaders)
	endpointIsLoopback := isLoopbackEndpointURL(otlpEndpoint)

	// 1. Prefer probing via the local loopback proxy when healthy (or explicitly overridden in tests).
	if opts.LocalProxyBase != "" || (endpointIsLoopback && localProxyHealthy) {
		localSecret := strings.TrimSpace(parsedHeaders[LocalSecretHeaderName])
		if localSecret == "" {
			for k, v := range parsedHeaders {
				if strings.EqualFold(k, LocalSecretHeaderName) && strings.TrimSpace(v) != "" {
					localSecret = strings.TrimSpace(v)
					break
				}
			}
		}
		if localSecret == "" {
			if _, cfgSecret, err := readLocalGatewayConfig(cfgMgr.GeminiConfigPath()); err == nil && cfgSecret != "" {
				localSecret = cfgSecret
			}
		}
		if localSecret == "" && creds != nil {
			localSecret = strings.TrimSpace(creds.LocalSecret)
		}

		probeURL := resolveOTLPLogsProbeURL(otlpEndpoint)
		if opts.LocalProxyBase != "" {
			probeURL = strings.TrimRight(strings.TrimSpace(opts.LocalProxyBase), "/") + "/agy-otel/v1/logs"
		}

		hdrs := map[string]string{}
		if localSecret != "" {
			hdrs[LocalSecretHeaderName] = localSecret
		}
		status, detail, err := sendEmptyOTLPLogsProbe(ctx, httpClient, probeURL, hdrs)
		if err == nil {
			if status >= 200 && status < 300 {
				check.Status = DoctorStatusPass
				check.Message = fmt.Sprintf("configured in %s (%s); probe %s -> HTTP %d via local proxy", configSource, otlpEndpoint, probeURL, status)
				return check
			}
			check.Status = DoctorStatusFail
			check.Message = fmt.Sprintf("configured (%s), but OTLP probe %s returned HTTP %d%s", otlpEndpoint, probeURL, status, formatProbeDetailSuffix(detail))
			return check
		}
		// If explicit local proxy test override failed or no direct gateway creds exist, fail cleanly.
		if opts.LocalProxyBase != "" || creds == nil || strings.TrimSpace(creds.GatewayURL) == "" {
			check.Status = DoctorStatusFail
			check.Message = fmt.Sprintf("configured (%s), but local proxy OTLP probe %s failed: %v", otlpEndpoint, probeURL, err)
			return check
		}
		// Otherwise fall through to direct gateway probe (e.g. local proxy not listening on that socket).
	}

	// 2. Direct gateway OTLP probe (headless workload Authorization header OR DPoP TokenManager).
	if !endpointIsLoopback && len(parsedHeaders) > 0 {
		directURL := resolveOTLPLogsProbeURL(otlpEndpoint)
		status, detail, err := sendEmptyOTLPLogsProbe(ctx, httpClient, directURL, parsedHeaders)
		if err != nil {
			check.Status = DoctorStatusFail
			check.Message = fmt.Sprintf("configured in %s (%s), but direct OTLP probe %s failed: %v", configSource, otlpEndpoint, directURL, err)
			return check
		}
		if status >= 200 && status < 300 {
			check.Status = DoctorStatusPass
			check.Message = fmt.Sprintf("configured in %s (%s); direct probe %s -> HTTP %d", configSource, otlpEndpoint, directURL, status)
			return check
		}
		check.Status = DoctorStatusFail
		check.Message = fmt.Sprintf("configured in %s (%s), but direct OTLP probe %s returned HTTP %d%s", configSource, otlpEndpoint, directURL, status, formatProbeDetailSuffix(detail))
		return check
	}

	if creds != nil && strings.TrimSpace(creds.GatewayURL) != "" {
		directURL := strings.TrimRight(strings.TrimSpace(creds.GatewayURL), "/") + "/agy-otel/v1/logs"
		nowFn := opts.NowFn
		if nowFn == nil {
			nowFn = func() time.Time { return time.Now().UTC() }
		}
		tm, tmErr := NewTokenManager(store, creds, httpClient)
		if tmErr != nil {
			check.Status = DoctorStatusFail
			check.Message = fmt.Sprintf("configured (%s), but could not initialize DPoP signer for direct OTLP probe: %v", otlpEndpoint, tmErr)
			return check
		}
		tm.nowFn = nowFn

		probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		accessToken, tokErr := tm.GetToken(probeCtx)
		if tokErr != nil {
			check.Status = DoctorStatusFail
			check.Message = fmt.Sprintf("configured (%s), but failed to acquire broker token for direct OTLP probe %s: %v", otlpEndpoint, directURL, tokErr)
			return check
		}
		dpopProof, dpopErr := SignDPoPProof(tm.PrivateKey(), http.MethodPost, directURL, accessToken, nowFn())
		if dpopErr != nil {
			check.Status = DoctorStatusFail
			check.Message = fmt.Sprintf("configured (%s), but failed to sign DPoP proof for direct OTLP probe: %v", otlpEndpoint, dpopErr)
			return check
		}

		status, detail, err := sendEmptyOTLPLogsProbe(probeCtx, httpClient, directURL, map[string]string{
			"Authorization": "Bearer " + accessToken,
			"DPoP":          dpopProof,
		})
		if err != nil {
			check.Status = DoctorStatusFail
			check.Message = fmt.Sprintf("configured (%s), but direct gateway OTLP probe %s failed: %v", otlpEndpoint, directURL, err)
			return check
		}
		if status >= 200 && status < 300 {
			check.Status = DoctorStatusPass
			check.Message = fmt.Sprintf("configured in %s (%s); direct gateway probe %s -> HTTP %d", configSource, otlpEndpoint, directURL, status)
			return check
		}
		check.Status = DoctorStatusFail
		check.Message = fmt.Sprintf("configured (%s), but direct gateway OTLP probe %s returned HTTP %d%s", otlpEndpoint, directURL, status, formatProbeDetailSuffix(detail))
		return check
	}

	check.Status = DoctorStatusFail
	check.Message = fmt.Sprintf("configured in %s (%s), but neither local proxy nor gateway credentials are available to probe /agy-otel/v1/logs", configSource, otlpEndpoint)
	return check
}

func sendEmptyOTLPLogsProbe(
	ctx context.Context,
	client *http.Client,
	probeURL string,
	extraHeaders map[string]string,
) (statusCode int, detail string, err error) {
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(probeCtx, http.MethodPost, probeURL, bytes.NewReader([]byte(emptyOTLPLogsProbePayload)))
	if err != nil {
		return 0, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", fmt.Sprintf("agy-connect/%s (antigravity-otlp)", Version))
	req.Header.Set("X-AGY-Client-Version", Version)
	for k, v := range extraHeaders {
		if strings.TrimSpace(k) != "" && strings.TrimSpace(v) != "" {
			req.Header.Set(k, v)
		}
	}

	resp, err := client.Do(req)
	if err != nil {
		return 0, "", err
	}
	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	_ = resp.Body.Close()
	return resp.StatusCode, strings.TrimSpace(string(bodyBytes)), nil
}

func resolveOTLPLogsProbeURL(otlpEndpoint string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(otlpEndpoint), "/")
	if strings.HasSuffix(trimmed, "/v1/logs") {
		return trimmed
	}
	if strings.HasSuffix(trimmed, "/agy-otel") {
		return trimmed + "/v1/logs"
	}
	return trimmed + "/agy-otel/v1/logs"
}

func isLoopbackEndpointURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return false
	}
	_, _, ok := parseLoopbackHost(u.Host)
	return ok
}

func parseOTLPKeyValueHeaders(raw string) map[string]string {
	out := map[string]string{}
	for _, item := range strings.Split(strings.TrimSpace(raw), ",") {
		p := strings.TrimSpace(item)
		if p == "" {
			continue
		}
		eq := strings.IndexByte(p, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(p[:eq])
		v := strings.TrimSpace(p[eq+1:])
		if k != "" && v != "" {
			out[k] = v
		}
	}
	return out
}

func formatProbeDetailSuffix(detail string) string {
	d := strings.TrimSpace(detail)
	if d == "" {
		return ""
	}
	if len(d) > 160 {
		d = d[:160] + "..."
	}
	return ": " + d
}

func detectAgyCLIVersion(agyPath string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, agyPath, "--version").CombinedOutput()
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(out), "\n") {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			return trimmed, nil
		}
	}
	return "", nil
}

func parseFlexibleTimestamp(raw string) (time.Time, error) {
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02"} {
		if t, err := time.Parse(layout, raw); err == nil {
			if layout == "2006-01-02" {
				// Date-only values stay valid through the end of that UTC day.
				t = t.Add(24*time.Hour - time.Second)
			}
			return t.UTC(), nil
		}
	}
	return time.Time{}, fmt.Errorf("unsupported timestamp format %q", raw)
}

func tlsVersionString(v uint16) string {
	switch v {
	case tls.VersionTLS13:
		return "TLS 1.3"
	case tls.VersionTLS12:
		return "TLS 1.2"
	case tls.VersionTLS11:
		return "TLS 1.1"
	case tls.VersionTLS10:
		return "TLS 1.0"
	default:
		return fmt.Sprintf("TLS 0x%04x", v)
	}
}

func readLocalGatewayConfig(configPath string) (port int, localSecret string, err error) {
	raw, err := os.ReadFile(configPath)
	if err != nil {
		return 0, "", err
	}
	var cfg map[string]any
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return 0, "", err
	}
	gw, _ := cfg["gateway"].(map[string]any)
	if gw == nil {
		return 0, "", nil
	}
	if rawURL, ok := gw["url"].(string); ok && strings.TrimSpace(rawURL) != "" {
		if u, uErr := url.Parse(strings.TrimSpace(rawURL)); uErr == nil {
			if pStr := u.Port(); pStr != "" {
				if p, convErr := strconv.Atoi(pStr); convErr == nil && p >= 1 && p <= 65535 {
					port = p
				}
			}
		}
	}
	if customHdrs, ok := gw["customHeaders"].(map[string]any); ok && customHdrs != nil {
		if val, ok := customHdrs[LocalSecretHeaderName].(string); ok {
			localSecret = strings.TrimSpace(val)
		}
	}
	return port, localSecret, nil
}

// ---------------------------------------------------------------------------
// `agy-connect env --format jetbrains` (EUX-10)
// ---------------------------------------------------------------------------

type envExportData struct {
	Port                 int
	LocalSecret          string
	OTLPIncluded         bool
	OTLPEndpoint         string
	OTLPProtocol         string
	OTLPHeaders          string
	StandardOTLPIncluded bool
	StandardOTLPEndpoint string
	StandardOTLPProtocol string
	StandardOTLPHeaders  string
}

type envOptions struct {
	Format  string
	HomeDir string
	Store   SecretStore
}

func cmdEnv(args []string) error {
	fs := flag.NewFlagSet("env", flag.ContinueOnError)
	format := fs.String("format", "jetbrains", "Output format: jetbrains (JetBrains/Zed ACP), zed, shell, or json")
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
	store, err := DefaultSecretStore()
	if err != nil {
		return err
	}

	out, err := renderEnvCommand(envOptions{
		Format:  *format,
		HomeDir: homeDir,
		Store:   store,
	})
	if err != nil {
		return err
	}
	_, err = io.WriteString(os.Stdout, out)
	return err
}

func renderEnvCommand(opts envOptions) (string, error) {
	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		format = "jetbrains"
	}
	switch format {
	case "jetbrains", "zed", "acp", "shell", "json":
	default:
		return "", fmt.Errorf("unsupported --format %q (expected jetbrains, zed, shell, or json)", opts.Format)
	}

	data, err := loadEnvExportData(opts.HomeDir, opts.Store)
	if err != nil {
		return "", err
	}

	localBaseURL := fmt.Sprintf("http://127.0.0.1:%d", data.Port)
	headersJSON, err := json.Marshal(map[string]string{
		LocalSecretHeaderName: data.LocalSecret,
	})
	if err != nil {
		return "", err
	}

	type kv struct {
		key string
		val string
	}
	pairs := []kv{
		{key: "AGY_LLM_GATEWAY_URL", val: localBaseURL},
		{key: "AGY_LLM_GATEWAY_API_KEY", val: LocalBrokerManagedAPIKey},
		{key: "AGY_LLM_GATEWAY_WIRE_PROTOCOL", val: "genai"},
		{key: "AGY_LLM_GATEWAY_HEADERS", val: string(headersJSON)},
	}
	if data.OTLPIncluded {
		pairs = append(pairs,
			kv{key: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", val: data.OTLPEndpoint},
			kv{key: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", val: data.OTLPProtocol},
			kv{key: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS", val: data.OTLPHeaders},
		)
	}
	if data.StandardOTLPIncluded {
		pairs = append(pairs,
			kv{key: "OTEL_EXPORTER_OTLP_ENDPOINT", val: data.StandardOTLPEndpoint},
			kv{key: "OTEL_EXPORTER_OTLP_PROTOCOL", val: data.StandardOTLPProtocol},
			kv{key: "OTEL_EXPORTER_OTLP_HEADERS", val: data.StandardOTLPHeaders},
		)
	}

	switch format {
	case "jetbrains", "zed", "acp":
		var b strings.Builder
		for _, item := range pairs {
			fmt.Fprintf(&b, "%s=%s\n", item.key, item.val)
		}
		return b.String(), nil

	case "shell":
		var b strings.Builder
		for _, item := range pairs {
			val := item.val
			if item.key == "AGY_LLM_GATEWAY_HEADERS" {
				val = LocalSecretHeaderName + ":" + data.LocalSecret
			}
			fmt.Fprintf(&b, "export %s=%s\n", item.key, posixShellQuote(val))
		}
		return b.String(), nil

	case "json":
		m := make(map[string]string, len(pairs))
		for _, item := range pairs {
			m[item.key] = item.val
		}
		encoded, err := json.MarshalIndent(m, "", "  ")
		if err != nil {
			return "", err
		}
		return string(encoded) + "\n", nil
	}

	return "", fmt.Errorf("unsupported format %q", format)
}

func loadEnvExportData(homeDir string, store SecretStore) (*envExportData, error) {
	cfgMgr := NewConfigManager(homeDir)

	var port int
	var secret string
	if cfgPort, cfgSecret, err := readLocalGatewayConfig(cfgMgr.GeminiConfigPath()); err == nil {
		port = cfgPort
		secret = cfgSecret
	}

	var creds *StoredCredentials
	if store != nil {
		if loaded, err := store.Load(); err == nil && loaded != nil {
			creds = loaded
		}
	}

	if port == 0 && creds != nil && creds.Port >= 1 && creds.Port <= 65535 {
		port = creds.Port
	}
	if secret == "" && creds != nil {
		secret = strings.TrimSpace(creds.LocalSecret)
	}
	if secret == "" {
		return nil, errors.New("no local proxy secret found in ~/.gemini/config/config.json or OS Keychain; run 'agy-connect login' first")
	}
	if port == 0 {
		port = DefaultListenPort
	}

	localBaseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	data := &envExportData{
		Port:        port,
		LocalSecret: secret,
	}

	if envRaw, err := os.ReadFile(cfgMgr.GatewayEnvPath()); err == nil {
		envMap := parseShellExports(string(envRaw))
		if ep, ok := envMap["ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT"]; ok && ep != "" {
			data.OTLPIncluded = true
			data.OTLPEndpoint = ep
			if proto := envMap["ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL"]; proto != "" {
				data.OTLPProtocol = proto
			} else {
				data.OTLPProtocol = "http/protobuf"
			}
			if hdr := envMap["ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"]; hdr != "" {
				data.OTLPHeaders = hdr
			} else {
				data.OTLPHeaders = LocalSecretHeaderName + "=" + deriveOtlpKey(secret)
			}
		}
		if stdEp, ok := envMap["OTEL_EXPORTER_OTLP_ENDPOINT"]; ok && stdEp != "" {
			data.StandardOTLPIncluded = true
			data.StandardOTLPEndpoint = stdEp
			if proto := envMap["OTEL_EXPORTER_OTLP_PROTOCOL"]; proto != "" {
				data.StandardOTLPProtocol = proto
			} else {
				data.StandardOTLPProtocol = "http/protobuf"
			}
			if hdr := envMap["OTEL_EXPORTER_OTLP_HEADERS"]; hdr != "" {
				data.StandardOTLPHeaders = hdr
			} else {
				data.StandardOTLPHeaders = LocalSecretHeaderName + "=" + deriveOtlpKey(secret)
			}
		}
	} else if creds != nil && strings.TrimSpace(creds.OTLPEndpoint) != "" {
		data.OTLPIncluded = true
		data.OTLPEndpoint = localBaseURL + "/agy-otel"
		data.OTLPProtocol = "http/protobuf"
		data.OTLPHeaders = LocalSecretHeaderName + "=" + deriveOtlpKey(secret)
	}

	return data, nil
}

func parseShellExports(content string) map[string]string {
	out := make(map[string]string)
	for _, rawLine := range strings.Split(content, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		idx := strings.IndexByte(line, '=')
		if idx <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:idx])
		v := strings.TrimSpace(line[idx+1:])
		if len(v) >= 2 && v[0] == '\'' && v[len(v)-1] == '\'' {
			v = strings.ReplaceAll(v[1:len(v)-1], `'\''`, `'`)
		} else if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
			v = v[1 : len(v)-1]
		}
		out[k] = v
	}
	return out
}
