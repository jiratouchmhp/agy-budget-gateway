package main

import (
	"bytes"
	"encoding/json"
	"encoding/xml"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

const (
	macOSLaunchAgentLabel = "com.antigravity.connect"
	windowsTaskName       = "AntigravityConnect"
	linuxSystemdUnitName  = "agy-connect.service"
)

// Package-level seams for deterministic cross-OS unit tests without invoking host service managers.
var (
	systemMacOSLaunchAgentPath = "/Library/LaunchAgents/" + macOSLaunchAgentLabel + ".plist"
	systemLinuxSystemdUnitPath = "/etc/systemd/user/" + linuxSystemdUnitName
	serviceRunCmd              = func(name string, args ...string) ([]byte, error) {
		resolved := name
		if runtime.GOOS == "windows" && strings.EqualFold(name, "schtasks") {
			resolved = windowsSystem32Exe("schtasks.exe")
		}
		return exec.Command(resolved, args...).CombinedOutput()
	}
	serviceLookPath       = exec.LookPath
	serviceStat           = os.Stat
	serviceGetUID         = os.Getuid
	serviceGetenv         = os.Getenv
	serviceCurrentUserSID = currentWindowsUserSID
	serviceLookupUser     = user.Lookup
	serviceLookupUserID   = user.LookupId
)

var serviceProxyEnvKeys = []string{
	"HTTPS_PROXY",
	"HTTP_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"https_proxy",
	"http_proxy",
	"all_proxy",
	"no_proxy",
	"AGY_CORP_CA_BUNDLE",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
	"REQUESTS_CA_BUNDLE",
	"CURL_CA_BUNDLE",
	// They say where the Copilot CLI, Claude Code, and Codex look for their settings. The service writes them there.
	copilotHomeEnv,
	copilotProvidersEnv,
	claudeCodeConfigDirEnv,
	codexHomeEnv,
}

func stripEnvControlChars(v string) string {
	return strings.NewReplacer("\r", "", "\n", "", "\x00", "").Replace(v)
}

func collectServiceProxyEnvVars() map[string]string {
	out := map[string]string{}
	for _, k := range serviceProxyEnvKeys {
		v := strings.TrimSpace(stripEnvControlChars(serviceGetenv(k)))
		if v == "" {
			continue
		}
		out[k] = v
	}
	return out
}

func linuxServiceEnvPath(homeDir string) string {
	return filepath.Join(NewConfigManager(homeDir).AntigravityConfigDir(), "service.env")
}

// loadServiceEnvIntoProcess loads persisted service.env proxy/CA variables into the current
// process without overriding variables already set in the environment (used on Windows where
// Task Scheduler XML has no EnvironmentVariables element, and when `serve` is started directly).
func loadServiceEnvIntoProcess(homeDir string) {
	if strings.TrimSpace(homeDir) == "" {
		return
	}
	envPath := linuxServiceEnvPath(homeDir)
	info, err := os.Lstat(envPath)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return
	}
	raw, err := os.ReadFile(envPath)
	if err != nil {
		return
	}
	allowed := make(map[string]struct{}, len(serviceProxyEnvKeys))
	for _, k := range serviceProxyEnvKeys {
		allowed[k] = struct{}{}
	}
	for _, rawLine := range strings.Split(string(raw), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		if _, permitted := allowed[k]; !permitted {
			continue
		}
		if os.Getenv(k) != "" {
			continue
		}
		v = strings.TrimSpace(v)
		if unq, uErr := strconv.Unquote(v); uErr == nil {
			v = unq
		}
		v = stripEnvControlChars(v)
		if v != "" {
			_ = os.Setenv(k, v)
		}
	}
}

// ServiceInstallResult summarizes background service installation outcome.
type ServiceInstallResult struct {
	Manager  string   `json:"manager"`
	Target   string   `json:"target"`
	Started  bool     `json:"started"`
	Warnings []string `json:"warnings,omitempty"`
}

// ServiceStatusResult summarizes background service installation and runtime state.
type ServiceStatusResult struct {
	OS         string `json:"os"`
	Manager    string `json:"manager"`
	Installed  bool   `json:"installed"`
	MDMManaged bool   `json:"mdmManaged"`
	Running    bool   `json:"running"`
	Healthy    bool   `json:"healthy"`
	Target     string `json:"target,omitempty"`
	EnvFile    string `json:"envFile,omitempty"`
	Port       int    `json:"port"`
	DeviceID   string `json:"deviceId,omitempty"`
	Detail     string `json:"detail,omitempty"`
}

func macOSLaunchAgentPath(homeDir string) string {
	return filepath.Join(homeDir, "Library", "LaunchAgents", macOSLaunchAgentLabel+".plist")
}

func linuxSystemdUnitPath(homeDir string) string {
	return filepath.Join(homeDir, ".config", "systemd", "user", linuxSystemdUnitName)
}

func serviceLogPaths(homeDir string) (stdoutLog, stderrLog string) {
	logDir := filepath.Join(homeDir, ".config", "antigravity", "logs")
	return filepath.Join(logDir, "agy-connect.stdout.log"), filepath.Join(logDir, "agy-connect.stderr.log")
}

// RenderLaunchAgentPlist produces the macOS user LaunchAgent plist XML including
// ANTIGRAVITY_OTEL_EXPORTER_OTLP_* EnvironmentVariables (loaded from gateway.env when present).
func RenderLaunchAgentPlist(binaryPath string, port int, homeDir string) string {
	return RenderLaunchAgentPlistWithEnv(binaryPath, port, homeDir, resolveLaunchAgentEnvVars(homeDir, port))
}

// RenderLaunchAgentPlistWithEnv produces the macOS user LaunchAgent plist XML with explicit EnvironmentVariables.
func RenderLaunchAgentPlistWithEnv(binaryPath string, port int, homeDir string, envVars map[string]string) string {
	stdoutLog, stderrLog := serviceLogPaths(homeDir)
	var envBlock strings.Builder
	if len(envVars) > 0 {
		keys := make([]string, 0, len(envVars))
		for k := range envVars {
			if strings.TrimSpace(k) != "" {
				keys = append(keys, k)
			}
		}
		sort.Strings(keys)
		if len(keys) > 0 {
			envBlock.WriteString("  <key>EnvironmentVariables</key>\n  <dict>\n")
			for _, k := range keys {
				fmt.Fprintf(&envBlock, "    <key>%s</key>\n    <string>%s</string>\n", xmlEscape(k), xmlEscape(envVars[k]))
			}
			envBlock.WriteString("  </dict>\n")
		}
	}
	keepAlivePath := NewConfigManager(homeDir).GatewayEnvPath()
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>%s</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>serve</string>
    <string>--port</string>
    <string>%d</string>
  </array>
%s  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>PathState</key>
    <dict>
      <key>%s</key>
      <true/>
    </dict>
  </dict>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%s</string>
</dict>
</plist>
`, xmlEscape(macOSLaunchAgentLabel), xmlEscape(binaryPath), port, envBlock.String(), xmlEscape(keepAlivePath), xmlEscape(stdoutLog), xmlEscape(stderrLog))
}

func resolveLaunchAgentEnvVars(homeDir string, port int) map[string]string {
	cfgMgr := NewConfigManager(homeDir)
	if raw, err := os.ReadFile(cfgMgr.GatewayEnvPath()); err == nil {
		parsed := parseShellExports(string(raw))
		envVars := map[string]string{}
		for _, k := range []string{
			"ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT",
			"ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL",
			"ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS",
			"OTEL_EXPORTER_OTLP_ENDPOINT",
			"OTEL_EXPORTER_OTLP_PROTOCOL",
			"OTEL_EXPORTER_OTLP_HEADERS",
		} {
			if v := strings.TrimSpace(parsed[k]); v != "" {
				envVars[k] = v
			}
		}
		for k, v := range collectServiceProxyEnvVars() {
			envVars[k] = v
		}
		return envVars
	}

	// Default OTLP environment variables when gateway.env has not been written yet.
	localBaseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	envVars := map[string]string{
		"ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT": localBaseURL + "/agy-otel",
		"ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
	}
	if _, secret, err := readLocalGatewayConfig(cfgMgr.GeminiConfigPath()); err == nil && secret != "" {
		envVars["ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"] = LocalSecretHeaderName + "=" + deriveOtlpKey(secret)
	}
	for k, v := range collectServiceProxyEnvVars() {
		envVars[k] = v
	}
	return envVars
}

func quoteSystemdEnvValue(v string) string {
	clean := stripEnvControlChars(v)
	escaped := strings.ReplaceAll(clean, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `"`, `\"`)
	return `"` + escaped + `"`
}

// RenderSystemdEnvFile formats a private (0600) systemd EnvironmentFile containing proxy and CA variables.
func RenderSystemdEnvFile(envVars map[string]string) string {
	keys := make([]string, 0, len(envVars))
	for k := range envVars {
		if strings.TrimSpace(k) != "" {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString("# AI Enterprise Gateway service proxy and CA environment (mode 0600)\n")
	for _, k := range keys {
		fmt.Fprintf(&b, "%s=%s\n", k, quoteSystemdEnvValue(envVars[k]))
	}
	return b.String()
}

func formatSystemdEnvFileDirective(envFilePath string) string {
	clean := strings.TrimSpace(stripEnvControlChars(envFilePath))
	if clean == "" {
		return "EnvironmentFile=-%h/.config/antigravity/service.env\n"
	}
	// systemd does not strip surrounding quotes on EnvironmentFile= (quoting breaks the leading '-'
	// and absolute-path check in systemd-analyze verify); only escape '%' specifiers.
	escaped := strings.ReplaceAll(clean, `%`, `%%`)
	return fmt.Sprintf("EnvironmentFile=-%s\n", escaped)
}

// RenderSystemdUnit produces the Linux user-level systemd unit file.
func RenderSystemdUnit(binaryPath string, port int) string {
	return RenderSystemdUnitWithEnvFile(binaryPath, port, "")
}

// RenderSystemdUnitWithEnvFile produces the Linux user-level systemd unit file with an optional
// private EnvironmentFile path (never embedding proxy URLs or credentials in the 0644 unit file).
func RenderSystemdUnitWithEnvFile(binaryPath string, port int, envFilePath string) string {
	escapedBin := strings.ReplaceAll(binaryPath, `\`, `\\`)
	escapedBin = strings.ReplaceAll(escapedBin, `"`, `\"`)
	envLine := formatSystemdEnvFileDirective(envFilePath)
	return fmt.Sprintf(`[Unit]
Description=AI Enterprise Gateway Local Proxy
After=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
%sExecStart="%s" serve --port %d
MemoryMax=512M
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`, envLine, escapedBin, port)
}

// RenderWindowsTaskXML produces a non-admin Windows Task Scheduler XML definition scoped
// to the current user (LeastPrivilege / InteractiveToken) with no 72-hour execution timeout limit.
func RenderWindowsTaskXML(binaryPath string, port int) string {
	return RenderWindowsTaskXMLWithUser(binaryPath, port, strings.TrimSpace(serviceCurrentUserSID()))
}

// RenderWindowsTaskXMLWithUser renders the Windows Task Scheduler XML with an explicit <UserId>
// (typically the current user's SID) so standard non-admin users can register a LogonTrigger.
func RenderWindowsTaskXMLWithUser(binaryPath string, port int, userID string) string {
	args := fmt.Sprintf("serve --port %d", port)
	cleanUser := strings.TrimSpace(userID)
	triggerUserLine := ""
	principalUserLine := ""
	if cleanUser != "" {
		escapedUser := xmlEscape(cleanUser)
		triggerUserLine = "\n      <UserId>" + escapedUser + "</UserId>"
		principalUserLine = "\n      <UserId>" + escapedUser + "</UserId>"
	}
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>AI Enterprise Gateway Local Proxy</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>%s
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">%s
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>%s</Command>
      <Arguments>%s</Arguments>
    </Exec>
  </Actions>
</Task>
`, triggerUserLine, principalUserLine, xmlEscape(binaryPath), xmlEscape(args))
}

func xmlEscape(s string) string {
	var buf bytes.Buffer
	_ = xml.EscapeText(&buf, []byte(s))
	return buf.String()
}

// InstallUserService installs and starts the OS-native user auto-start background daemon.
func InstallUserService(binaryPath string, port int, homeDir string) (*ServiceInstallResult, error) {
	if strings.TrimSpace(binaryPath) == "" {
		exe, err := os.Executable()
		if err != nil {
			return nil, fmt.Errorf("resolve agy-connect executable path: %w", err)
		}
		if resolved, err := filepath.EvalSymlinks(exe); err == nil {
			binaryPath = resolved
		} else {
			binaryPath = exe
		}
	}

	switch runtime.GOOS {
	case "darwin":
		return installDarwinLaunchAgent(binaryPath, port, homeDir)
	case "windows":
		return installWindowsScheduledTask(binaryPath, port)
	case "linux":
		return installLinuxSystemdService(binaryPath, port, homeDir)
	default:
		return nil, fmt.Errorf("unsupported OS for background service install: %s", runtime.GOOS)
	}
}

// UninstallUserService stops and removes the OS-native user background daemon.
func UninstallUserService(homeDir string) ([]string, error) {
	switch runtime.GOOS {
	case "darwin":
		return uninstallDarwinLaunchAgent(homeDir)
	case "windows":
		return uninstallWindowsScheduledTask()
	case "linux":
		return uninstallLinuxSystemdService(homeDir)
	default:
		return nil, nil
	}
}

func systemFileExists(path string) bool {
	if strings.TrimSpace(path) == "" {
		return false
	}
	info, err := serviceStat(path)
	if err != nil {
		return false
	}
	return info == nil || !info.IsDir()
}

func cmdErrDetail(err error, out []byte) string {
	msg := strings.TrimSpace(string(out))
	if msg != "" {
		return msg
	}
	if err != nil {
		return err.Error()
	}
	return "unknown error"
}

func installDarwinLaunchAgent(binaryPath string, port int, homeDir string) (*ServiceInstallResult, error) {
	plistPath := macOSLaunchAgentPath(homeDir)
	stdoutLog, _ := serviceLogPaths(homeDir)
	if err := os.MkdirAll(filepath.Dir(stdoutLog), 0o700); err != nil {
		return nil, fmt.Errorf("create log dir: %w", err)
	}
	domain := fmt.Sprintf("gui/%d", serviceGetUID())
	serviceTarget := domain + "/" + macOSLaunchAgentLabel

	if systemFileExists(systemMacOSLaunchAgentPath) {
		res := &ServiceInstallResult{
			Manager: "launchd-mdm",
			Target:  systemMacOSLaunchAgentPath,
		}
		// Remove any stale duplicate user LaunchAgent so launchd has zero label collision.
		if plistPath != systemMacOSLaunchAgentPath {
			if info, err := os.Stat(plistPath); err == nil && !info.IsDir() {
				_, _ = serviceRunCmd("launchctl", "bootout", domain, plistPath)
				if rmErr := os.Remove(plistPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
					res.Warnings = append(res.Warnings, fmt.Sprintf("could not remove duplicate user LaunchAgent %s: %v", plistPath, rmErr))
				}
			}
		}

		if kickOut, kickErr := serviceRunCmd("launchctl", "kickstart", "-k", serviceTarget); kickErr == nil {
			res.Started = true
			return res, nil
		} else {
			if bootOut, bootErr := serviceRunCmd("launchctl", "bootstrap", domain, systemMacOSLaunchAgentPath); bootErr != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf(
					"MDM LaunchAgent %s is installed, but launchctl could not start it in this session (kickstart: %s; bootstrap: %s); log into a GUI session or run `agy-connect serve` manually",
					systemMacOSLaunchAgentPath,
					cmdErrDetail(kickErr, kickOut),
					cmdErrDetail(bootErr, bootOut),
				))
				return res, nil
			}
			if kickOut2, kickErr2 := serviceRunCmd("launchctl", "kickstart", "-k", serviceTarget); kickErr2 != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf(
					"bootstrapped MDM LaunchAgent %s, but launchctl kickstart failed (%s); run `agy-connect serve` manually if needed",
					systemMacOSLaunchAgentPath,
					cmdErrDetail(kickErr2, kickOut2),
				))
				return res, nil
			}
			res.Started = true
			return res, nil
		}
	}

	content := RenderLaunchAgentPlist(binaryPath, port, homeDir)
	if err := writeFileAtomic(plistPath, []byte(content), 0o600, 0o755); err != nil {
		return nil, fmt.Errorf("write LaunchAgent plist: %w", err)
	}

	res := &ServiceInstallResult{
		Manager: "launchd",
		Target:  plistPath,
	}
	_, _ = serviceRunCmd("launchctl", "bootout", domain, plistPath)
	if out, err := serviceRunCmd("launchctl", "bootstrap", domain, plistPath); err != nil {
		// Fallback for older macOS launchctl versions
		if loadOut, loadErr := serviceRunCmd("launchctl", "load", "-w", plistPath); loadErr != nil {
			res.Warnings = append(res.Warnings, fmt.Sprintf("launchctl start failed (%v: %s; load: %s)", err, strings.TrimSpace(string(out)), strings.TrimSpace(string(loadOut))))
			return res, nil
		}
	}
	_, _ = serviceRunCmd("launchctl", "kickstart", "-k", serviceTarget)
	res.Started = true
	return res, nil
}

func uninstallDarwinLaunchAgent(homeDir string) ([]string, error) {
	// Only ever remove the user-owned plist under ~/Library/LaunchAgents; never touch
	// the root-owned MDM plist under /Library/LaunchAgents.
	plistPath := macOSLaunchAgentPath(homeDir)
	domain := fmt.Sprintf("gui/%d", serviceGetUID())
	_, _ = serviceRunCmd("launchctl", "bootout", domain, plistPath)
	_, _ = serviceRunCmd("launchctl", "unload", "-w", plistPath)
	var notes []string
	if err := os.Remove(plistPath); err == nil {
		notes = append(notes, "removed LaunchAgent "+plistPath)
	} else if !errors.Is(err, os.ErrNotExist) {
		return notes, fmt.Errorf("remove LaunchAgent %s: %w", plistPath, err)
	}
	return notes, nil
}

func isMDMWindowsTaskOutput(out string) bool {
	lower := strings.ToLower(out)
	return strings.Contains(lower, `program files\antigravity\agy-connect.exe`) ||
		strings.Contains(lower, `programdata\antigravity`) ||
		strings.Contains(lower, `s-1-5-32-545`) ||
		strings.Contains(lower, `s-1-5-18`) ||
		strings.Contains(lower, `s-1-5-32-544`) ||
		strings.Contains(lower, `<groupid>`) ||
		strings.Contains(lower, `<runlevel>highestavailable</runlevel>`) ||
		strings.Contains(lower, `builtin\users`)
}

// isWindowsAccessError checks language-neutral OS error codes and Windows HRESULTs
// (ERROR_ACCESS_DENIED=5 / 0x80070005, ERROR_PRIVILEGE_NOT_HELD=1314 / 0x80070522)
// rather than relying on localized English stderr strings.
func isWindowsAccessError(err error, out []byte) bool {
	if errors.Is(err, os.ErrPermission) || isWindowsErrnoAccessDenied(err) {
		return true
	}
	lower := strings.ToLower(string(out))
	if err != nil {
		lower += " " + strings.ToLower(err.Error())
	}
	return strings.Contains(lower, "0x80070005") ||
		strings.Contains(lower, "2147942405") ||
		strings.Contains(lower, "0x80070522") ||
		strings.Contains(lower, "2147943714")
}

func isWindowsNotFoundError(err error, out []byte) bool {
	if errors.Is(err, os.ErrNotExist) || isWindowsErrnoNotFound(err) {
		return true
	}
	lower := strings.ToLower(string(out))
	if err != nil {
		lower += " " + strings.ToLower(err.Error())
	}
	return strings.Contains(lower, "0x80070002") ||
		strings.Contains(lower, "0x80070003") ||
		strings.Contains(lower, "2147942402")
}

func windowsScheduledTaskExists() bool {
	_, err := serviceRunCmd("schtasks", "/Query", "/TN", windowsTaskName)
	return err == nil
}

func startMDMWindowsScheduledTask() (*ServiceInstallResult, error) {
	res := &ServiceInstallResult{
		Manager: "windows-task-scheduler-mdm",
		Target:  windowsTaskName,
	}
	if out, err := serviceRunCmd("schtasks", "/Run", "/TN", windowsTaskName); err != nil {
		res.Warnings = append(res.Warnings, fmt.Sprintf("MDM Scheduled Task %s could not be started via schtasks /Run (%s)", windowsTaskName, cmdErrDetail(err, out)))
		return res, nil
	}
	res.Started = true
	return res, nil
}

func installWindowsScheduledTask(binaryPath string, port int) (*ServiceInstallResult, error) {
	queryOut, queryErr := serviceRunCmd("schtasks", "/Query", "/TN", windowsTaskName, "/FO", "LIST", "/V")
	taskExists := queryErr == nil
	if taskExists && isMDMWindowsTaskOutput(string(queryOut)) {
		return startMDMWindowsScheduledTask()
	}

	res := &ServiceInstallResult{
		Manager: "windows-task-scheduler",
		Target:  windowsTaskName,
	}

	xmlStr := RenderWindowsTaskXML(binaryPath, port)
	tmpFile, err := os.CreateTemp("", "agy-connect-task-*.xml")
	if err != nil {
		return nil, fmt.Errorf("create temp task XML: %w", err)
	}
	tmpPath := tmpFile.Name()
	defer os.Remove(tmpPath)

	// Encode UTF-16LE with BOM as required by schtasks /XML
	utf16Bytes := encodeUTF16LEWithBOM(xmlStr)
	if _, err := tmpFile.Write(utf16Bytes); err != nil {
		_ = tmpFile.Close()
		return nil, fmt.Errorf("write task XML: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return nil, err
	}

	if homeDir, hErr := os.UserHomeDir(); hErr == nil && strings.TrimSpace(homeDir) != "" {
		proxyEnv := collectServiceProxyEnvVars()
		envFilePath := linuxServiceEnvPath(homeDir)
		if len(proxyEnv) > 0 {
			if wErr := writeFileAtomic(envFilePath, []byte(RenderSystemdEnvFile(proxyEnv)), 0o600, 0o700); wErr != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf("could not write %s: %v", envFilePath, wErr))
			}
		}
	}

	if out, err := serviceRunCmd("schtasks", "/Create", "/F", "/TN", windowsTaskName, "/XML", tmpPath); err != nil {
		// On non-English Windows locales, schtasks returns exit code 1 with localized messages;
		// re-querying existence is strictly language-neutral.
		if (isWindowsAccessError(err, out) || err != nil) && (taskExists || windowsScheduledTaskExists()) {
			return startMDMWindowsScheduledTask()
		}
		// Fallback to direct command-line /Create if XML import is blocked by group policy
		tr := fmt.Sprintf(`"%s" serve --port %s`, binaryPath, strconv.Itoa(port))
		if out2, err2 := serviceRunCmd("schtasks", "/Create", "/F", "/SC", "ONLOGON", "/RL", "LIMITED", "/TN", windowsTaskName, "/TR", tr); err2 != nil {
			if taskExists || windowsScheduledTaskExists() {
				return startMDMWindowsScheduledTask()
			}
			return nil, fmt.Errorf("create Scheduled Task %s failed: %w (%s; fallback: %s)",
				windowsTaskName, err, strings.TrimSpace(string(out)), strings.TrimSpace(string(out2)))
		}
	}

	_, _ = serviceRunCmd("schtasks", "/End", "/TN", windowsTaskName)
	if out, err := serviceRunCmd("schtasks", "/Run", "/TN", windowsTaskName); err != nil {
		res.Warnings = append(res.Warnings, fmt.Sprintf("schtasks /Run warning: %v (%s)", err, strings.TrimSpace(string(out))))
	} else {
		res.Started = true
	}
	return res, nil
}

func uninstallWindowsScheduledTask() ([]string, error) {
	_, _ = serviceRunCmd("schtasks", "/End", "/TN", windowsTaskName)
	out, err := serviceRunCmd("schtasks", "/Delete", "/TN", windowsTaskName, "/F")
	if err != nil {
		if isWindowsNotFoundError(err, out) || !windowsScheduledTaskExists() {
			return nil, nil
		}
		return []string{fmt.Sprintf("warning: could not delete Scheduled Task %s (%s)", windowsTaskName, strings.TrimSpace(string(out)))}, nil
	}
	return []string{"removed Windows Scheduled Task " + windowsTaskName}, nil
}

func installLinuxSystemdService(binaryPath string, port int, homeDir string) (*ServiceInstallResult, error) {
	unitPath := linuxSystemdUnitPath(homeDir)
	if systemFileExists(systemLinuxSystemdUnitPath) {
		res := &ServiceInstallResult{
			Manager: "systemd-user-mdm",
			Target:  systemLinuxSystemdUnitPath,
		}
		// Remove any stale duplicate user unit so the global MDM unit is not shadowed.
		if unitPath != systemLinuxSystemdUnitPath {
			if info, err := os.Stat(unitPath); err == nil && !info.IsDir() {
				if rmErr := os.Remove(unitPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
					res.Warnings = append(res.Warnings, fmt.Sprintf("could not remove duplicate user systemd unit %s: %v", unitPath, rmErr))
				}
			}
		}
		if _, err := serviceLookPath("systemctl"); err != nil {
			res.Warnings = append(res.Warnings, "systemctl not found; start the proxy manually with `agy-connect serve`")
			return res, nil
		}
		if out, err := serviceRunCmd("systemctl", "--user", "daemon-reload"); err != nil {
			res.Warnings = append(res.Warnings, fmt.Sprintf("systemd user bus unavailable (%s); run `agy-connect serve` manually", cmdErrDetail(err, out)))
			return res, nil
		}
		if out, err := serviceRunCmd("systemctl", "--user", "restart", linuxSystemdUnitName); err != nil {
			res.Warnings = append(res.Warnings, fmt.Sprintf("systemctl restart warning (%s); run `agy-connect serve` manually", cmdErrDetail(err, out)))
			return res, nil
		}
		res.Started = true
		return res, nil
	}

	proxyEnv := collectServiceProxyEnvVars()
	envFilePath := linuxServiceEnvPath(homeDir)
	var envWarnings []string
	if len(proxyEnv) > 0 {
		envContent := RenderSystemdEnvFile(proxyEnv)
		if err := writeFileAtomic(envFilePath, []byte(envContent), 0o600, 0o700); err != nil {
			return nil, fmt.Errorf("write systemd service env file: %w", err)
		}
	} else {
		if err := os.Remove(envFilePath); err != nil && !errors.Is(err, os.ErrNotExist) {
			envWarnings = append(envWarnings, fmt.Sprintf("could not remove stale %s: %v", envFilePath, err))
		}
	}

	content := RenderSystemdUnitWithEnvFile(binaryPath, port, envFilePath)
	if err := writeFileAtomic(unitPath, []byte(content), 0o644, 0o755); err != nil {
		return nil, fmt.Errorf("write systemd user unit: %w", err)
	}

	res := &ServiceInstallResult{
		Manager:  "systemd-user",
		Target:   unitPath,
		Warnings: envWarnings,
	}
	if _, err := serviceLookPath("systemctl"); err != nil {
		res.Warnings = append(res.Warnings, "systemctl not found; start the proxy manually with `agy-connect serve`")
		return res, nil
	}
	if out, err := serviceRunCmd("systemctl", "--user", "daemon-reload"); err != nil {
		res.Warnings = append(res.Warnings, fmt.Sprintf("systemd user bus unavailable (%s); run `agy-connect serve` manually", cmdErrDetail(err, out)))
		return res, nil
	}
	if out, err := serviceRunCmd("systemctl", "--user", "enable", linuxSystemdUnitName); err != nil {
		res.Warnings = append(res.Warnings, fmt.Sprintf("systemctl enable warning (%s); run `agy-connect serve` manually", cmdErrDetail(err, out)))
		return res, nil
	}
	if out, err := serviceRunCmd("systemctl", "--user", "restart", linuxSystemdUnitName); err != nil {
		res.Warnings = append(res.Warnings, fmt.Sprintf("systemctl restart warning (%s); run `agy-connect serve` manually", cmdErrDetail(err, out)))
		return res, nil
	}
	res.Started = true
	return res, nil
}

func uninstallLinuxSystemdService(homeDir string) ([]string, error) {
	unitPath := linuxSystemdUnitPath(homeDir)
	if _, err := serviceLookPath("systemctl"); err == nil {
		_, _ = serviceRunCmd("systemctl", "--user", "disable", "--now", linuxSystemdUnitName)
	}
	var notes []string
	if err := os.Remove(unitPath); err == nil {
		notes = append(notes, "removed systemd user service "+unitPath)
	} else if !errors.Is(err, os.ErrNotExist) {
		return notes, fmt.Errorf("remove systemd unit %s: %w", unitPath, err)
	}
	envFilePath := linuxServiceEnvPath(homeDir)
	if err := os.Remove(envFilePath); err == nil {
		notes = append(notes, "removed systemd service env file "+envFilePath)
	} else if !errors.Is(err, os.ErrNotExist) {
		return notes, fmt.Errorf("remove systemd service env file %s: %w", envFilePath, err)
	}
	if _, err := serviceLookPath("systemctl"); err == nil {
		_, _ = serviceRunCmd("systemctl", "--user", "daemon-reload")
	}
	return notes, nil
}

func encodeUTF16LEWithBOM(s string) []byte {
	units := utf16.Encode([]rune(s))
	out := make([]byte, 2+len(units)*2)
	out[0] = 0xFF
	out[1] = 0xFE
	for i, u := range units {
		out[2+i*2] = byte(u)
		out[2+i*2+1] = byte(u >> 8)
	}
	return out
}

// resolveServiceTargetUser resolves the non-root desktop user UID/username/home when a
// command such as `sudo agy-connect update` runs as UID 0.
func resolveServiceTargetUser(homeDir string) (uid int, username string, resolvedHome string, unresolvedRoot bool) {
	uid = serviceGetUID()
	resolvedHome = strings.TrimSpace(homeDir)
	if runtime.GOOS == "windows" || uid != 0 {
		return uid, "", resolvedHome, false
	}
	sudoUser := strings.TrimSpace(serviceGetenv("SUDO_USER"))
	sudoUIDStr := strings.TrimSpace(serviceGetenv("SUDO_UID"))
	if sudoUser != "" && sudoUser != "root" {
		if u, err := serviceLookupUser(sudoUser); err == nil && u != nil {
			if parsedUID, pErr := strconv.Atoi(strings.TrimSpace(u.Uid)); pErr == nil && parsedUID > 0 {
				if resolvedHome == "" || resolvedHome == "/root" || resolvedHome == "/var/root" {
					resolvedHome = u.HomeDir
				}
				return parsedUID, u.Username, resolvedHome, false
			}
		}
	}
	if parsedUID, err := strconv.Atoi(sudoUIDStr); err == nil && parsedUID > 0 {
		if u, uErr := serviceLookupUserID(strconv.Itoa(parsedUID)); uErr == nil && u != nil {
			if resolvedHome == "" || resolvedHome == "/root" || resolvedHome == "/var/root" {
				resolvedHome = u.HomeDir
			}
			return parsedUID, u.Username, resolvedHome, false
		}
		return parsedUID, sudoUser, resolvedHome, false
	}
	return 0, "", resolvedHome, true
}

// GetUserServiceStatus inspects installation and runtime status for the current OS user service.
func GetUserServiceStatus(goos string, port int, homeDir string, localSecret string) ServiceStatusResult {
	if goos == "" {
		goos = runtime.GOOS
	}
	if port <= 0 {
		port = DefaultListenPort
	}
	res := ServiceStatusResult{
		OS:   goos,
		Port: port,
	}
	if homeDir != "" {
		envPath := linuxServiceEnvPath(homeDir)
		if systemFileExists(envPath) {
			res.EnvFile = envPath
		}
	}

	switch goos {
	case "darwin":
		userPlist := macOSLaunchAgentPath(homeDir)
		if systemFileExists(systemMacOSLaunchAgentPath) {
			res.Manager = "launchd-mdm"
			res.Installed = true
			res.MDMManaged = true
			res.Target = systemMacOSLaunchAgentPath
		} else if systemFileExists(userPlist) {
			res.Manager = "launchd"
			res.Installed = true
			res.Target = userPlist
		} else {
			res.Manager = "launchd"
			res.Target = userPlist
		}
		uid, _, _, unresolvedRoot := resolveServiceTargetUser(homeDir)
		if !unresolvedRoot {
			target := fmt.Sprintf("gui/%d/%s", uid, macOSLaunchAgentLabel)
			if out, err := serviceRunCmd("launchctl", "print", target); err == nil {
				res.Running = strings.Contains(string(out), "state = running") || strings.Contains(string(out), "pid = ")
			}
		}

	case "linux":
		userUnit := linuxSystemdUnitPath(homeDir)
		if systemFileExists(systemLinuxSystemdUnitPath) {
			res.Manager = "systemd-user-mdm"
			res.Installed = true
			res.MDMManaged = true
			res.Target = systemLinuxSystemdUnitPath
		} else if systemFileExists(userUnit) {
			res.Manager = "systemd-user"
			res.Installed = true
			res.Target = userUnit
		} else {
			res.Manager = "systemd-user"
			res.Target = userUnit
		}
		if _, err := serviceLookPath("systemctl"); err == nil {
			out, err := serviceRunCmd("systemctl", "--user", "is-active", linuxSystemdUnitName)
			state := strings.TrimSpace(string(out))
			res.Running = err == nil && state == "active"
			if state != "" {
				res.Detail = state
			}
		}

	case "windows":
		res.Manager = "windows-task-scheduler"
		res.Target = windowsTaskName
		if out, err := serviceRunCmd("schtasks", "/Query", "/TN", windowsTaskName, "/FO", "LIST", "/V"); err == nil {
			res.Installed = true
			text := string(out)
			if isMDMWindowsTaskOutput(text) {
				res.Manager = "windows-task-scheduler-mdm"
				res.MDMManaged = true
			}
			// Check language-neutral running indicators (XML state or fallback health check below).
			if xmlOut, xErr := serviceRunCmd("schtasks", "/Query", "/TN", windowsTaskName, "/FO", "CSV", "/NH"); xErr == nil && len(xmlOut) > 0 {
				res.Detail = strings.TrimSpace(string(xmlOut))
			}
		}

	default:
		res.Manager = "unsupported"
		res.Detail = "unsupported OS: " + goos
	}

	if h, err := fetchLocalHealthWithSecret(port, localSecret, 1500*time.Millisecond); err == nil && isHealthyProxyResponse(h) {
		res.Healthy = true
		res.Running = true
		res.DeviceID = h.DeviceID
	}
	return res
}

type serviceCommandDeps struct {
	HomeDir       string
	GOOS          string
	Stdout        io.Writer
	Stderr        io.Writer
	InstallFn     func(binaryPath string, port int, homeDir string) (*ServiceInstallResult, error)
	UninstallFn   func(homeDir string) ([]string, error)
	StatusFn      func(goos string, port int, homeDir string, localSecret string) ServiceStatusResult
	ResolvePortFn func(homeDir string) (int, string)
}

func cmdService(args []string) error {
	return runServiceCommand(args, serviceCommandDeps{})
}

func defaultResolveServicePortAndSecret(homeDir string) (int, string) {
	port := 0
	secret := ""
	if cfgPort, cfgSecret, err := readLocalGatewayConfig(NewConfigManager(homeDir).GeminiConfigPath()); err == nil {
		if cfgPort >= 1 && cfgPort <= 65535 {
			port = cfgPort
		}
		secret = strings.TrimSpace(cfgSecret)
	}
	if port == 0 || secret == "" {
		if store, err := DefaultSecretStore(); err == nil && store != nil {
			if creds, lErr := store.Load(); lErr == nil && creds != nil {
				if port == 0 && creds.Port >= 1 && creds.Port <= 65535 {
					port = creds.Port
				}
				if secret == "" {
					secret = strings.TrimSpace(creds.LocalSecret)
				}
			}
		}
	}
	if port == 0 {
		port = DefaultListenPort
	}
	return port, secret
}

func runServiceCommand(args []string, deps serviceCommandDeps) error {
	stdout := deps.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stderr := deps.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}
	goos := strings.TrimSpace(deps.GOOS)
	if goos == "" {
		goos = runtime.GOOS
	}
	homeDir := strings.TrimSpace(deps.HomeDir)
	if homeDir == "" {
		h, err := os.UserHomeDir()
		if err != nil {
			return fmt.Errorf("resolve home directory: %w", err)
		}
		homeDir = h
	}
	installFn := deps.InstallFn
	if installFn == nil {
		installFn = InstallUserService
	}
	uninstallFn := deps.UninstallFn
	if uninstallFn == nil {
		uninstallFn = UninstallUserService
	}
	statusFn := deps.StatusFn
	if statusFn == nil {
		statusFn = GetUserServiceStatus
	}
	resolvePortFn := deps.ResolvePortFn
	if resolvePortFn == nil {
		resolvePortFn = defaultResolveServicePortAndSecret
	}

	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		fmt.Fprint(stdout, `Usage:
  agy-connect service install   [--port <port>] [--binary <path>] [--json]
  agy-connect service uninstall [--json]
  agy-connect service status    [--port <port>] [--json]

Manage the OS-native user background service (macOS LaunchAgent, Linux systemd user unit,
or Windows Scheduled Task with LeastPrivilege logon trigger).
`)
		return nil
	}

	switch args[0] {
	case "install":
		fs := flag.NewFlagSet("service install", flag.ContinueOnError)
		fs.SetOutput(stderr)
		portFlag := fs.Int("port", 0, "Local loopback proxy port (defaults to saved port or 8787)")
		binaryFlag := fs.String("binary", "", "Optional path to agy-connect binary (defaults to current executable)")
		asJSON := fs.Bool("json", false, "Output result as JSON")
		if err := fs.Parse(args[1:]); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return nil
			}
			return err
		}
		port := *portFlag
		if port == 0 {
			port, _ = resolvePortFn(homeDir)
		}
		if port < 1 || port > 65535 {
			return fmt.Errorf("--port must be between 1 and 65535 (got %d)", port)
		}
		res, err := installFn(strings.TrimSpace(*binaryFlag), port, homeDir)
		if err != nil {
			return err
		}
		if *asJSON {
			enc := json.NewEncoder(stdout)
			enc.SetIndent("", "  ")
			return enc.Encode(res)
		}
		fmt.Fprintf(stdout, "[OK] Installed %s service (%s)\n", res.Manager, res.Target)
		if res.Started {
			fmt.Fprintf(stdout, "[OK] Service started (http://127.0.0.1:%d)\n", port)
		}
		for _, w := range res.Warnings {
			fmt.Fprintf(stderr, "[WARN] %s\n", w)
		}
		return nil

	case "uninstall", "remove":
		fs := flag.NewFlagSet("service uninstall", flag.ContinueOnError)
		fs.SetOutput(stderr)
		asJSON := fs.Bool("json", false, "Output result as JSON")
		if err := fs.Parse(args[1:]); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return nil
			}
			return err
		}
		notes, err := uninstallFn(homeDir)
		if err != nil {
			return err
		}
		if *asJSON {
			enc := json.NewEncoder(stdout)
			enc.SetIndent("", "  ")
			return enc.Encode(map[string]any{"removed": len(notes) > 0, "notes": notes})
		}
		if len(notes) == 0 {
			fmt.Fprintln(stdout, "[OK] No user background service was installed.")
			return nil
		}
		for _, n := range notes {
			fmt.Fprintf(stdout, "[OK] %s\n", n)
		}
		return nil

	case "status":
		fs := flag.NewFlagSet("service status", flag.ContinueOnError)
		fs.SetOutput(stderr)
		portFlag := fs.Int("port", 0, "Local loopback proxy port override")
		asJSON := fs.Bool("json", false, "Output status as JSON")
		if err := fs.Parse(args[1:]); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return nil
			}
			return err
		}
		port, secret := resolvePortFn(homeDir)
		if *portFlag != 0 {
			if *portFlag < 1 || *portFlag > 65535 {
				return fmt.Errorf("--port must be between 1 and 65535 (got %d)", *portFlag)
			}
			port = *portFlag
		}
		st := statusFn(goos, port, homeDir, secret)
		if *asJSON {
			enc := json.NewEncoder(stdout)
			enc.SetIndent("", "  ")
			return enc.Encode(st)
		}
		fmt.Fprintf(stdout, "Service Manager: %s\n", st.Manager)
		fmt.Fprintf(stdout, "  Installed:     %t\n", st.Installed)
		fmt.Fprintf(stdout, "  Running:       %t\n", st.Running)
		fmt.Fprintf(stdout, "  Healthy:       %t (http://127.0.0.1:%d)\n", st.Healthy, st.Port)
		if st.Target != "" {
			fmt.Fprintf(stdout, "  Target:        %s\n", st.Target)
		}
		if st.EnvFile != "" {
			fmt.Fprintf(stdout, "  Env File:      %s\n", st.EnvFile)
		}
		if st.DeviceID != "" {
			fmt.Fprintf(stdout, "  Device ID:     %s\n", st.DeviceID)
		}
		if st.Detail != "" {
			fmt.Fprintf(stdout, "  Detail:        %s\n", st.Detail)
		}
		return nil

	default:
		return fmt.Errorf("unknown service subcommand %q (expected install, uninstall, or status)", args[0])
	}
}
