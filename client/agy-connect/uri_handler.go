package main

import (
	"bufio"
	"bytes"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"unicode"
)

const maxEnrollURILength = 4096

var enrollBootstrapCodeRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8,256}$`)

// EnrollURIParams contains validated parameters extracted from an agy-connect://enroll deep link.
type EnrollURIParams struct {
	RawURI               string
	Code                 string
	BrokerURL            string
	GatewayURL           string
	ControlPlaneURL      string
	GatewayExplicit      bool
	ControlPlaneExplicit bool
	BrokerHost           string
	GatewayHost          string
	ControlPlaneHost     string
	HostVerifiedByPin    bool
}

type enrollURIFlags struct {
	Yes                    bool
	NoService              bool
	NoOtel                 bool
	ExportStandardOtel     bool
	NoAttribution          bool
	Port                   int
	AllowInsecureLocalhost bool
	DeviceName             string
	RawURI                 string
}

// Injectable hooks for deterministic unit testing of cmdEnrollURI.
var (
	enrollURIConfirmFunc       = confirmEnrollURI
	enrollURIRunEnrollmentFunc = runBootstrapEnrollment
	enrollURINotifyFunc        = notifyEnrollResult
)

// ParseAndValidateEnrollURI strictly validates an agy-connect://enroll?... deep link,
// enforcing scheme, host/path, bootstrap code format, HTTPS (unless allowInsecureLocalhost
// is true for 127.0.0.1/localhost), absence of userinfo/whitespace/shell metacharacters,
// and optional compile-time pinned broker host allowlist (exact hosts or *.suffix wildcards).
func ParseAndValidateEnrollURI(rawURI string, pinnedHostsCSV string, allowInsecureLocalhost bool) (*EnrollURIParams, error) {
	if rawURI == "" {
		return nil, errors.New("enrollment URI must not be empty")
	}
	if len(rawURI) > maxEnrollURILength {
		return nil, fmt.Errorf("enrollment URI exceeds maximum allowed length (%d bytes)", maxEnrollURILength)
	}
	if err := rejectUnsafeRawURIChars(rawURI); err != nil {
		return nil, err
	}

	u, err := url.Parse(rawURI)
	if err != nil {
		return nil, fmt.Errorf("malformed enrollment URI: %w", err)
	}
	if !strings.EqualFold(u.Scheme, "agy-connect") {
		return nil, fmt.Errorf("invalid URI scheme %q: expected agy-connect://", u.Scheme)
	}
	if u.User != nil {
		return nil, errors.New("enrollment URI must not contain userinfo")
	}
	if u.Opaque != "" {
		return nil, fmt.Errorf("invalid enrollment URI format (expected agy-connect://enroll?...)")
	}
	if u.Port() != "" {
		return nil, fmt.Errorf("enrollment URI host must not include a port (got %q)", u.Host)
	}
	if u.Fragment != "" {
		return nil, errors.New("enrollment URI must not include a fragment")
	}

	validAction := (strings.EqualFold(u.Host, "enroll") && (u.Path == "" || u.Path == "/")) ||
		(u.Host == "" && strings.EqualFold(u.Path, "/enroll"))
	if !validAction {
		return nil, fmt.Errorf("unsupported agy-connect URI target host=%q path=%q: expected agy-connect://enroll", u.Host, u.Path)
	}

	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return nil, fmt.Errorf("invalid enrollment URI query parameters: %w", err)
	}

	code, err := singleQueryParam(query, "code")
	if err != nil {
		return nil, err
	}
	if code == "" {
		return nil, errors.New("enrollment URI missing required 'code' query parameter")
	}
	if !enrollBootstrapCodeRE.MatchString(code) {
		return nil, errors.New("invalid enrollment 'code' parameter (must be 8-256 characters matching [A-Za-z0-9_-])")
	}

	rawBroker, err := singleQueryParam(query, "broker")
	if err != nil {
		return nil, err
	}
	if rawBroker == "" {
		return nil, errors.New("enrollment URI missing required 'broker' query parameter")
	}

	rawGateway, err := singleQueryParam(query, "gateway")
	if err != nil {
		return nil, err
	}
	rawControlPlane, err := singleQueryParam(query, "controlPlane")
	if err != nil {
		return nil, err
	}

	pinnedPatterns, err := parsePinnedHostPatterns(pinnedHostsCSV)
	if err != nil {
		return nil, err
	}

	brokerURL, brokerHost, err := validateEnrollEndpointURL("broker", rawBroker, pinnedPatterns, allowInsecureLocalhost)
	if err != nil {
		return nil, err
	}
	brokerOrigin, err := extractOrigin(brokerURL)
	if err != nil {
		return nil, err
	}

	gatewayURL := brokerOrigin
	gatewayHost := brokerHost
	gatewayExplicit := false
	if rawGateway != "" {
		gatewayURL, gatewayHost, err = validateEnrollEndpointURL("gateway", rawGateway, pinnedPatterns, allowInsecureLocalhost)
		if err != nil {
			return nil, err
		}
		gatewayExplicit = true
	}

	controlPlaneURL := brokerOrigin
	controlPlaneHost := brokerHost
	controlPlaneExplicit := false
	if rawControlPlane != "" {
		controlPlaneURL, controlPlaneHost, err = validateEnrollEndpointURL("controlPlane", rawControlPlane, pinnedPatterns, allowInsecureLocalhost)
		if err != nil {
			return nil, err
		}
		controlPlaneExplicit = true
	}

	return &EnrollURIParams{
		RawURI:               rawURI,
		Code:                 code,
		BrokerURL:            brokerURL,
		GatewayURL:           gatewayURL,
		ControlPlaneURL:      controlPlaneURL,
		GatewayExplicit:      gatewayExplicit,
		ControlPlaneExplicit: controlPlaneExplicit,
		BrokerHost:           brokerHost,
		GatewayHost:          gatewayHost,
		ControlPlaneHost:     controlPlaneHost,
		HostVerifiedByPin:    len(pinnedPatterns) > 0,
	}, nil
}

func singleQueryParam(query url.Values, key string) (string, error) {
	vals, ok := query[key]
	if !ok || len(vals) == 0 {
		return "", nil
	}
	if len(vals) > 1 {
		return "", fmt.Errorf("duplicate %q query parameter in enrollment URI", key)
	}
	return vals[0], nil
}

func rejectUnsafeRawURIChars(raw string) error {
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return errors.New("enrollment URI must not contain whitespace or control characters")
		}
		switch r {
		case ';', '|', '`', '$', '\'', '"', '\\', '<', '>', '(', ')', '{', '}', '*', '!', '^':
			return fmt.Errorf("enrollment URI contains forbidden shell metacharacter %q", r)
		}
	}
	return nil
}

func rejectUnsafeEndpointURLChars(fieldName, raw string) error {
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return fmt.Errorf("%s URL must not contain whitespace or control characters", fieldName)
		}
		switch r {
		case ';', '|', '`', '$', '\'', '"', '\\', '<', '>', '(', ')', '{', '}', '*', '!', '^', '&', '?', '#', '[', ']':
			return fmt.Errorf("%s URL contains forbidden character %q", fieldName, r)
		}
	}
	return nil
}

func validateEnrollEndpointURL(fieldName, rawURL string, pinnedPatterns []string, allowInsecureLocalhost bool) (string, string, error) {
	if rawURL == "" {
		return "", "", fmt.Errorf("%s URL must not be empty", fieldName)
	}
	if err := rejectUnsafeEndpointURLChars(fieldName, rawURL); err != nil {
		return "", "", err
	}

	u, err := url.Parse(rawURL)
	if err != nil {
		return "", "", fmt.Errorf("invalid %s URL: %w", fieldName, err)
	}
	if u.Opaque != "" {
		return "", "", fmt.Errorf("invalid %s URL %q: missing '//' authority", fieldName, rawURL)
	}
	if u.User != nil || strings.Contains(u.Host, "@") {
		return "", "", fmt.Errorf("%s URL must not contain userinfo (user:pass@)", fieldName)
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", "", fmt.Errorf("%s URL must not contain query parameters or fragments", fieldName)
	}
	if hasPathTraversal(u.Path) || hasPathTraversal(u.RawPath) {
		return "", "", fmt.Errorf("%s URL contains invalid path traversal segment", fieldName)
	}

	scheme := strings.ToLower(u.Scheme)
	rawHostname := u.Hostname()
	host := strings.ToLower(strings.TrimSuffix(rawHostname, "."))
	if host == "" || !isValidEndpointHostname(host) {
		return "", "", fmt.Errorf("invalid %s URL hostname %q", fieldName, rawHostname)
	}

	portStr := u.Port()
	if portStr != "" {
		p, convErr := strconv.Atoi(portStr)
		if convErr != nil || p < 1 || p > 65535 {
			return "", "", fmt.Errorf("invalid %s URL port %q", fieldName, portStr)
		}
	}

	switch scheme {
	case "https":
		// Always allowed (subject to pinned host policy below).
	case "http":
		if !allowInsecureLocalhost || !isLoopbackLocalhostName(host) {
			return "", "", fmt.Errorf("%s URL must use https:// (got %q)", fieldName, rawURL)
		}
	default:
		return "", "", fmt.Errorf("%s URL must use https:// (unsupported scheme %q)", fieldName, u.Scheme)
	}

	if len(pinnedPatterns) > 0 && !hostMatchesPinnedPatterns(host, pinnedPatterns) {
		return "", "", fmt.Errorf(
			"%s host %q is rejected by pinned broker host policy (%s)",
			fieldName,
			host,
			strings.Join(pinnedPatterns, ", "),
		)
	}

	normalizedHostPort := host
	if portStr != "" {
		normalizedHostPort = net.JoinHostPort(host, portStr)
	}
	cleanPath := strings.TrimRight(u.EscapedPath(), "/")
	normalizedURL := scheme + "://" + normalizedHostPort + cleanPath
	return normalizedURL, host, nil
}

func extractOrigin(normalizedURL string) (string, error) {
	u, err := url.Parse(normalizedURL)
	if err != nil {
		return "", err
	}
	return strings.ToLower(u.Scheme) + "://" + u.Host, nil
}

func isLoopbackLocalhostName(host string) bool {
	return host == "127.0.0.1" || host == "localhost"
}

func isValidEndpointHostname(host string) bool {
	if len(host) == 0 || len(host) > 253 {
		return false
	}
	if ip := net.ParseIP(host); ip != nil {
		// Allow IPv4 literals (such as 127.0.0.1).
		return ip.To4() != nil && !strings.Contains(host, ":")
	}
	labels := strings.Split(host, ".")
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				return false
			}
		}
	}
	return true
}

func parsePinnedHostPatterns(pinnedHostsCSV string) ([]string, error) {
	trimmed := strings.TrimSpace(pinnedHostsCSV)
	if trimmed == "" {
		return nil, nil
	}
	parts := strings.Split(trimmed, ",")
	patterns := make([]string, 0, len(parts))
	for _, raw := range parts {
		p := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
		if p == "" {
			continue
		}
		if strings.HasPrefix(p, "*.") {
			suffix := p[2:]
			if suffix == "" || strings.Contains(suffix, "*") || !isValidEndpointHostname(suffix) || net.ParseIP(suffix) != nil {
				return nil, fmt.Errorf("invalid pinned host wildcard pattern %q", raw)
			}
			patterns = append(patterns, "*."+suffix)
			continue
		}
		if strings.Contains(p, "*") || !isValidEndpointHostname(p) {
			return nil, fmt.Errorf("invalid pinned host pattern %q", raw)
		}
		patterns = append(patterns, p)
	}
	return patterns, nil
}

func hostMatchesPinnedPatterns(host string, patterns []string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" || !isValidEndpointHostname(h) {
		return false
	}
	isIP := net.ParseIP(h) != nil
	for _, p := range patterns {
		if strings.HasPrefix(p, "*.") {
			if isIP {
				continue
			}
			suffix := p[2:]
			if len(h) > len(suffix)+1 && strings.HasSuffix(h, "."+suffix) {
				prefix := h[:len(h)-len(suffix)-1]
				if prefix != "" && !strings.HasPrefix(prefix, ".") && !strings.HasSuffix(prefix, ".") && !strings.Contains(prefix, "..") {
					return true
				}
			}
			continue
		}
		if h == p {
			return true
		}
	}
	return false
}

func parseEnrollURIArgs(args []string) (*enrollURIFlags, bool, error) {
	valueFlags := map[string]bool{
		"-port":        true,
		"--port":       true,
		"-device-name": true,
		"--device-name": true,
	}

	var flagArgs []string
	var positionals []string
	afterDoubleDash := false

	for i := 0; i < len(args); i++ {
		arg := args[i]
		if afterDoubleDash {
			positionals = append(positionals, arg)
			continue
		}
		if arg == "--" {
			afterDoubleDash = true
			continue
		}
		if strings.HasPrefix(arg, "-") && arg != "-" {
			flagArgs = append(flagArgs, arg)
			if valueFlags[arg] && i+1 < len(args) {
				i++
				flagArgs = append(flagArgs, args[i])
			}
			continue
		}
		positionals = append(positionals, arg)
	}

	fs := flag.NewFlagSet("enroll-uri", flag.ContinueOnError)
	fs.Usage = func() {
		fmt.Fprintf(fs.Output(), "Usage: agy-connect enroll-uri [--yes] [--no-service] [--no-otel] [--port %d] [--allow-insecure-localhost] <agy-connect://...>\n\nOptions:\n", DefaultListenPort)
		fs.PrintDefaults()
	}

	yes := fs.Bool("yes", false, "Skip interactive host confirmation prompt")
	noService := fs.Bool("no-service", false, "Do not install or start the user background service")
	noOtel := fs.Bool("no-otel", false, "Skip configuring OTLP client telemetry env vars in gateway.env")
	exportStandardOtel := fs.Bool("export-standard-otel", false, "Also export standard OTEL_EXPORTER_OTLP_* env vars alongside ANTIGRAVITY_OTEL_EXPORTER_OTLP_*")
	noAttribution := fs.Bool("no-attribution", false, "Disable automatic X-AGY-* attribution headers")
	port := fs.Int("port", DefaultListenPort, "Local loopback proxy port (127.0.0.1:<port>)")
	allowInsecureLocalhost := fs.Bool("allow-insecure-localhost", false, "Allow http:// URLs strictly for localhost or 127.0.0.1 (testing only)")
	deviceName := fs.String("device-name", "", "Optional device display name override (defaults to hostname)")

	if err := fs.Parse(flagArgs); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil, true, nil
		}
		return nil, false, err
	}

	// Include any leftover args reported by FlagSet (if any).
	positionals = append(positionals, fs.Args()...)
	if len(positionals) == 0 {
		return nil, false, errors.New("missing enrollment URI argument (expected agy-connect://enroll?...)")
	}
	if len(positionals) > 1 {
		return nil, false, fmt.Errorf("expected a single enrollment URI argument, got %d", len(positionals))
	}
	if *port < 1 || *port > 65535 {
		return nil, false, fmt.Errorf("--port must be between 1 and 65535 (got %d)", *port)
	}

	return &enrollURIFlags{
		Yes:                    *yes,
		NoService:              *noService,
		NoOtel:                 *noOtel,
		ExportStandardOtel:     *exportStandardOtel,
		NoAttribution:          *noAttribution,
		Port:                   *port,
		AllowInsecureLocalhost: *allowInsecureLocalhost,
		DeviceName:             strings.TrimSpace(*deviceName),
		RawURI:                 positionals[0],
	}, false, nil
}

func cmdEnrollURI(args []string) error {
	opts, helpShown, err := parseEnrollURIArgs(args)
	if err != nil {
		return err
	}
	if helpShown {
		return nil
	}

	params, err := ParseAndValidateEnrollURI(opts.RawURI, PinnedBrokerHosts, opts.AllowInsecureLocalhost)
	if err != nil {
		if !opts.Yes {
			enrollURINotifyFunc(false, "AI Enterprise Gateway Enrollment Failed", err.Error())
		}
		return err
	}

	if !opts.Yes {
		confirmed, confirmErr := enrollURIConfirmFunc(params)
		if confirmErr != nil {
			enrollURINotifyFunc(false, "AI Enterprise Gateway Enrollment Failed", confirmErr.Error())
			return confirmErr
		}
		if !confirmed {
			fmt.Println("Enrollment canceled by user; no changes were made.")
			return nil
		}
	}

	runErr := enrollURIRunEnrollmentFunc(enrollmentOptions{
		ControlPlaneURL:        params.ControlPlaneURL,
		BrokerURL:              params.BrokerURL,
		GatewayURL:             params.GatewayURL,
		GatewayExplicit:        params.GatewayExplicit,
		BootstrapCode:          params.Code,
		Port:                   opts.Port,
		NoBrowser:              true,
		NoService:              opts.NoService,
		NoOtel:                 opts.NoOtel,
		ExportStandardOtel:     opts.ExportStandardOtel,
		NoAttribution:          opts.NoAttribution,
		DeviceName:             opts.DeviceName,
		PinnedHostsCSV:         PinnedBrokerHosts,
		AllowInsecureLocalhost: opts.AllowInsecureLocalhost,
	})
	if runErr != nil {
		if !opts.Yes {
			enrollURINotifyFunc(false, "AI Enterprise Gateway Enrollment Failed", runErr.Error())
		}
		return runErr
	}

	if !opts.Yes {
		successMsg := fmt.Sprintf(
			"Workstation enrolled with %s.\n\nGateway: %s\nLocal proxy: http://127.0.0.1:%d\n\nYou can now launch Antigravity App, VS Code, or 'agy'. Revert any time with: agy-connect revert --yes",
			params.BrokerHost,
			params.GatewayURL,
			opts.Port,
		)
		enrollURINotifyFunc(true, "AI Enterprise Gateway Enrolled", successMsg)
	}
	return nil
}

func formatEnrollConfirmationMessage(params *EnrollURIParams) string {
	var b strings.Builder
	b.WriteString("Enroll this workstation with AI Enterprise Gateway?\n\n")
	if params.HostVerifiedByPin {
		fmt.Fprintf(&b, "Verified Trusted Host: %s\n", params.BrokerHost)
	} else {
		fmt.Fprintf(&b, "Unverified Broker Host: %s\n", params.BrokerHost)
		b.WriteString("Warning: This binary has no compile-time pinned broker host allowlist. Only proceed if you trust this host.\n")
	}
	fmt.Fprintf(&b, "Broker URL: %s\n", params.BrokerURL)
	if params.GatewayURL != "" {
		fmt.Fprintf(&b, "Gateway URL: %s\n", params.GatewayURL)
	}
	if params.ControlPlaneURL != "" && params.ControlPlaneURL != params.GatewayURL {
		fmt.Fprintf(&b, "Control Plane URL: %s\n", params.ControlPlaneURL)
	}
	b.WriteString("\nBackup notice: Existing ~/.gemini/config/config.json will be backed up automatically before any changes. ")
	b.WriteString("You can revert cleanly at any time with: agy-connect revert --yes")
	return b.String()
}

// confirmEnrollURI prompts the user via native OS dialog (macOS osascript, Windows PowerShell
// MessageBox, Linux zenity/kdialog when DISPLAY/WAYLAND_DISPLAY is set) and falls back cleanly to
// stdin TTY confirmation when a GUI session is unavailable.
func confirmEnrollURI(params *EnrollURIParams) (bool, error) {
	msg := formatEnrollConfirmationMessage(params)
	defaultCancel := !params.HostVerifiedByPin

	switch runtime.GOOS {
	case "darwin":
		if confirmed, handled := confirmWithMacOSDialog(msg, defaultCancel); handled {
			return confirmed, nil
		}
	case "windows":
		if confirmed, handled := confirmWithWindowsDialog(msg, defaultCancel); handled {
			return confirmed, nil
		}
	default:
		if os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != "" {
			if confirmed, handled := confirmWithLinuxZenity(msg, defaultCancel); handled {
				return confirmed, nil
			}
			if confirmed, handled := confirmWithLinuxKdialog(msg, defaultCancel); handled {
				return confirmed, nil
			}
		}
	}

	return confirmEnrollURITTY(params, os.Stdin, os.Stdout)
}

func buildMacOSConfirmArgs(msg string, defaultCancel bool) []string {
	defaultBtn := "Enroll"
	iconClause := ""
	if defaultCancel {
		defaultBtn = "Cancel"
		iconClause = " with icon caution"
	}
	dialogLine := fmt.Sprintf(
		`display dialog (item 1 of argv) with title "AI Enterprise Gateway Enrollment" buttons {"Cancel", "Enroll"} default button "%s"%s`,
		defaultBtn,
		iconClause,
	)
	return []string{
		"-e", "on run argv",
		"-e", dialogLine,
		"-e", "end run",
		"--",
		msg,
	}
}

func confirmWithMacOSDialog(msg string, defaultCancel bool) (confirmed bool, handled bool) {
	if _, err := exec.LookPath("osascript"); err != nil {
		return false, false
	}
	var stdout, stderr bytes.Buffer
	cmd := exec.Command("osascript", buildMacOSConfirmArgs(msg, defaultCancel)...)
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		// When Cancel is clicked, AppleScript exits with -128 ("User canceled");
		// additionally verify Enroll was selected.
		if strings.Contains(stdout.String(), "button returned:Enroll") || !strings.Contains(stdout.String(), "button returned:Cancel") {
			return true, true
		}
		return false, true
	}
	errOut := strings.ToLower(stderr.String())
	if strings.Contains(errOut, "user canceled") || strings.Contains(errOut, "-128") {
		return false, true
	}
	return false, false
}

func buildWindowsConfirmScript(defaultCancel bool) string {
	image := "Question"
	defaultResult := "Yes"
	if defaultCancel {
		image = "Warning"
		defaultResult = "No"
	}
	return fmt.Sprintf(
		`Add-Type -AssemblyName PresentationFramework; $r = [System.Windows.MessageBox]::Show($env:AGY_DIALOG_MSG, 'AI Enterprise Gateway Enrollment', [System.Windows.MessageBoxButton]::YesNo, [System.Windows.MessageBoxImage]::%s, [System.Windows.MessageBoxResult]::%s); Write-Output $r`,
		image,
		defaultResult,
	)
}

func confirmWithWindowsDialog(msg string, defaultCancel bool) (confirmed bool, handled bool) {
	psPath, err := exec.LookPath("powershell.exe")
	if err != nil {
		psPath, err = exec.LookPath("powershell")
		if err != nil {
			return false, false
		}
	}
	cmd := exec.Command(psPath, "-NoProfile", "-NonInteractive", "-STA", "-Command", buildWindowsConfirmScript(defaultCancel))
	cmd.Env = append(os.Environ(), "AGY_DIALOG_MSG="+msg)
	out, runErr := cmd.Output()
	if runErr != nil {
		return false, false
	}
	switch strings.TrimSpace(string(out)) {
	case "Yes":
		return true, true
	case "No":
		return false, true
	default:
		return false, false
	}
}

func buildLinuxZenityConfirmArgs(msg string, defaultCancel bool) []string {
	args := []string{
		"--question",
		"--no-markup",
		"--title=AI Enterprise Gateway Enrollment",
		"--ok-label=Enroll",
		"--cancel-label=Cancel",
	}
	if defaultCancel {
		args = append(args, "--default-cancel")
	}
	args = append(args, "--text="+msg)
	return args
}

func confirmWithLinuxZenity(msg string, defaultCancel bool) (confirmed bool, handled bool) {
	zenityPath, err := exec.LookPath("zenity")
	if err != nil {
		return false, false
	}
	cmd := exec.Command(zenityPath, buildLinuxZenityConfirmArgs(msg, defaultCancel)...)
	err = cmd.Run()
	if err == nil {
		return true, true
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		code := exitErr.ExitCode()
		if code == 1 || code == 5 {
			return false, true
		}
	}
	return false, false
}

func buildLinuxKdialogConfirmArgs(msg string, defaultCancel bool) []string {
	mode := "--yesno"
	if defaultCancel {
		mode = "--warningyesno"
	}
	args := []string{
		mode, msg,
		"--title", "AI Enterprise Gateway Enrollment",
		"--yes-label", "Enroll",
		"--no-label", "Cancel",
	}
	if defaultCancel {
		args = append(args, "--defaultno")
	}
	return args
}

func confirmWithLinuxKdialog(msg string, defaultCancel bool) (confirmed bool, handled bool) {
	kdialogPath, err := exec.LookPath("kdialog")
	if err != nil {
		return false, false
	}
	cmd := exec.Command(kdialogPath, buildLinuxKdialogConfirmArgs(msg, defaultCancel)...)
	err = cmd.Run()
	if err == nil {
		return true, true
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if exitErr.ExitCode() == 1 {
			return false, true
		}
	}
	return false, false
}

// notifyEnrollResult shows a native OS dialog with enrollment outcome for GUI/browser-launched
// invocations, falling back to stdout/stderr in headless environments.
func notifyEnrollResult(success bool, title, message string) {
	switch runtime.GOOS {
	case "darwin":
		if notifyWithMacOSDialog(success, title, message) {
			return
		}
	case "windows":
		if notifyWithWindowsDialog(success, title, message) {
			return
		}
	default:
		if os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != "" {
			if notifyWithLinuxZenity(success, title, message) {
				return
			}
			if notifyWithLinuxKdialog(success, title, message) {
				return
			}
		}
	}

	if success {
		fmt.Fprintf(os.Stdout, "%s: %s\n", title, message)
	} else {
		fmt.Fprintf(os.Stderr, "%s: %s\n", title, message)
	}
}

func buildMacOSNotifyArgs(success bool, title, message string) []string {
	icon := "stop"
	if success {
		icon = "note"
	}
	dialogLine := fmt.Sprintf(
		`display dialog (item 1 of argv) with title (item 2 of argv) buttons {"OK"} default button "OK" with icon %s`,
		icon,
	)
	return []string{
		"-e", "on run argv",
		"-e", dialogLine,
		"-e", "end run",
		"--",
		message,
		title,
	}
}

func notifyWithMacOSDialog(success bool, title, message string) bool {
	if _, err := exec.LookPath("osascript"); err != nil {
		return false
	}
	return exec.Command("osascript", buildMacOSNotifyArgs(success, title, message)...).Run() == nil
}

func buildWindowsNotifyScript(success bool) string {
	image := "Error"
	if success {
		image = "Information"
	}
	return fmt.Sprintf(
		`Add-Type -AssemblyName PresentationFramework; [void][System.Windows.MessageBox]::Show($env:AGY_DIALOG_MSG, $env:AGY_DIALOG_TITLE, [System.Windows.MessageBoxButton]::OK, [System.Windows.MessageBoxImage]::%s)`,
		image,
	)
}

func notifyWithWindowsDialog(success bool, title, message string) bool {
	psPath, err := exec.LookPath("powershell.exe")
	if err != nil {
		psPath, err = exec.LookPath("powershell")
		if err != nil {
			return false
		}
	}
	cmd := exec.Command(psPath, "-NoProfile", "-NonInteractive", "-STA", "-Command", buildWindowsNotifyScript(success))
	cmd.Env = append(os.Environ(), "AGY_DIALOG_MSG="+message, "AGY_DIALOG_TITLE="+title)
	return cmd.Run() == nil
}

func notifyWithLinuxZenity(success bool, title, message string) bool {
	zenityPath, err := exec.LookPath("zenity")
	if err != nil {
		return false
	}
	mode := "--error"
	if success {
		mode = "--info"
	}
	cmd := exec.Command(zenityPath, mode, "--no-markup", "--title="+title, "--text="+message)
	return cmd.Run() == nil
}

func notifyWithLinuxKdialog(success bool, title, message string) bool {
	kdialogPath, err := exec.LookPath("kdialog")
	if err != nil {
		return false
	}
	mode := "--error"
	if success {
		mode = "--msgbox"
	}
	cmd := exec.Command(kdialogPath, mode, message, "--title", title)
	return cmd.Run() == nil
}

func confirmEnrollURITTY(params *EnrollURIParams, in io.Reader, out io.Writer) (bool, error) {
	fmt.Fprintln(out, formatEnrollConfirmationMessage(params))
	fmt.Fprint(out, "\nProceed with workstation enrollment? [y/N]: ")

	reader := bufio.NewReader(in)
	line, readErr := reader.ReadString('\n')
	trimmed := strings.ToLower(strings.TrimSpace(line))
	if readErr != nil && trimmed == "" {
		return false, errors.New("aborted (non-interactive stdin; pass --yes to proceed)")
	}
	return trimmed == "y" || trimmed == "yes", nil
}
