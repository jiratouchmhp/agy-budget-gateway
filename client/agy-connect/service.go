package main

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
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
		return exec.Command(name, args...).CombinedOutput()
	}
	serviceLookPath = exec.LookPath
	serviceStat     = os.Stat
	serviceGetUID   = os.Getuid
)

// ServiceInstallResult summarizes background service installation outcome.
type ServiceInstallResult struct {
	Manager  string
	Target   string
	Started  bool
	Warnings []string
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

// RenderLaunchAgentPlist produces the macOS user LaunchAgent plist XML.
func RenderLaunchAgentPlist(binaryPath string, port int, homeDir string) string {
	stdoutLog, stderrLog := serviceLogPaths(homeDir)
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
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%s</string>
</dict>
</plist>
`, xmlEscape(macOSLaunchAgentLabel), xmlEscape(binaryPath), port, xmlEscape(stdoutLog), xmlEscape(stderrLog))
}

// RenderSystemdUnit produces the Linux user-level systemd unit file.
func RenderSystemdUnit(binaryPath string, port int) string {
	escapedBin := strings.ReplaceAll(binaryPath, `\`, `\\`)
	escapedBin = strings.ReplaceAll(escapedBin, `"`, `\"`)
	return fmt.Sprintf(`[Unit]
Description=Antigravity Connect Zero-Key-Exposure Local DPoP Proxy
After=network-online.target

[Service]
Type=simple
ExecStart="%s" serve --port %d
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`, escapedBin, port)
}

// RenderWindowsTaskXML produces a Windows Task Scheduler XML definition that runs
// under the current user at logon with no 72-hour execution timeout limit.
func RenderWindowsTaskXML(binaryPath string, port int) string {
	args := fmt.Sprintf("serve --port %d", port)
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Antigravity Connect Zero-Key-Exposure Local DPoP Proxy</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
  </Triggers>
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
`, xmlEscape(binaryPath), xmlEscape(args))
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
	if err := writeFileAtomic(plistPath, []byte(content), 0o644, 0o755); err != nil {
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
		strings.Contains(lower, `builtin\users`)
}

func isWindowsAccessError(err error, out []byte) bool {
	combined := strings.ToLower(string(out))
	if err != nil {
		combined += " " + strings.ToLower(err.Error())
	}
	return strings.Contains(combined, "access is denied") ||
		strings.Contains(combined, "permission") ||
		strings.Contains(combined, "privilege")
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

	if out, err := serviceRunCmd("schtasks", "/Create", "/F", "/TN", windowsTaskName, "/XML", tmpPath); err != nil {
		if isWindowsAccessError(err, out) && (taskExists || windowsScheduledTaskExists()) {
			return startMDMWindowsScheduledTask()
		}
		// Fallback to direct command-line /Create if XML import is blocked by group policy
		tr := fmt.Sprintf(`"%s" serve --port %s`, binaryPath, strconv.Itoa(port))
		if out2, err2 := serviceRunCmd("schtasks", "/Create", "/F", "/SC", "ONLOGON", "/TN", windowsTaskName, "/TR", tr); err2 != nil {
			if (isWindowsAccessError(err, out) || isWindowsAccessError(err2, out2)) && (taskExists || windowsScheduledTaskExists()) {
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
		lower := strings.ToLower(string(out))
		if strings.Contains(lower, "cannot find") || strings.Contains(lower, "does not exist") {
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

	content := RenderSystemdUnit(binaryPath, port)
	if err := writeFileAtomic(unitPath, []byte(content), 0o644, 0o755); err != nil {
		return nil, fmt.Errorf("write systemd user unit: %w", err)
	}

	res := &ServiceInstallResult{
		Manager: "systemd-user",
		Target:  unitPath,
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
