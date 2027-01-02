package main

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode/utf16"
)

type recordedCmd struct {
	Name string
	Args []string
}

func (c recordedCmd) String() string {
	if len(c.Args) == 0 {
		return c.Name
	}
	return c.Name + " " + strings.Join(c.Args, " ")
}

func saveAndRestoreServiceSeams(t *testing.T) {
	t.Helper()
	origMacPath := systemMacOSLaunchAgentPath
	origLinuxPath := systemLinuxSystemdUnitPath
	origRunCmd := serviceRunCmd
	origLookPath := serviceLookPath
	origStat := serviceStat
	origGetUID := serviceGetUID
	origGetenv := serviceGetenv
	t.Cleanup(func() {
		systemMacOSLaunchAgentPath = origMacPath
		systemLinuxSystemdUnitPath = origLinuxPath
		serviceRunCmd = origRunCmd
		serviceLookPath = origLookPath
		serviceStat = origStat
		serviceGetUID = origGetUID
		serviceGetenv = origGetenv
	})
}

func decodeUTF16LEWithBOM(t *testing.T, raw []byte) string {
	t.Helper()
	if len(raw) < 2 || raw[0] != 0xFF || raw[1] != 0xFE {
		t.Fatalf("expected UTF-16LE BOM (0xFF 0xFE), got prefix %x", raw[:min(len(raw), 4)])
	}
	body := raw[2:]
	if len(body)%2 != 0 {
		t.Fatalf("UTF-16LE payload has odd byte length: %d", len(body))
	}
	units := make([]uint16, len(body)/2)
	for i := range units {
		units[i] = uint16(body[i*2]) | (uint16(body[i*2+1]) << 8)
	}
	return string(utf16.Decode(units))
}

func assertCommandsContain(t *testing.T, cmds []recordedCmd, want recordedCmd) {
	t.Helper()
	for _, c := range cmds {
		if c.Name == want.Name && reflect.DeepEqual(c.Args, want.Args) {
			return
		}
	}
	t.Fatalf("expected command %q not found in recorded commands: %v", want.String(), cmds)
}

func assertNoCommandWithArg(t *testing.T, cmds []recordedCmd, name string, arg string) {
	t.Helper()
	for _, c := range cmds {
		if c.Name != name {
			continue
		}
		for _, a := range c.Args {
			if a == arg {
				t.Fatalf("unexpected command %q containing arg %q", c.String(), arg)
			}
		}
	}
}

// -----------------------------------------------------------------------------
// macOS LaunchAgent Tests (Standalone + Jamf Pro MDM Coexistence)
// -----------------------------------------------------------------------------

func TestInstallDarwinLaunchAgentStandalone(t *testing.T) {
	saveAndRestoreServiceSeams(t)

	home := t.TempDir()
	systemMacOSLaunchAgentPath = filepath.Join(t.TempDir(), "nonexistent-mdm.plist")
	serviceGetUID = func() int { return 501 }

	var cmds []recordedCmd
	serviceRunCmd = func(name string, args ...string) ([]byte, error) {
		cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
		return nil, nil
	}

	res, err := installDarwinLaunchAgent("/usr/local/bin/agy-connect", 8787, home)
	if err != nil {
		t.Fatalf("installDarwinLaunchAgent standalone failed: %v", err)
	}
	wantPlist := macOSLaunchAgentPath(home)
	if res.Manager != "launchd" {
		t.Fatalf("Manager = %q, want %q", res.Manager, "launchd")
	}
	if res.Target != wantPlist {
		t.Fatalf("Target = %q, want %q", res.Target, wantPlist)
	}
	if !res.Started {
		t.Fatal("expected Started = true")
	}
	if len(res.Warnings) != 0 {
		t.Fatalf("unexpected warnings: %v", res.Warnings)
	}

	raw, err := os.ReadFile(wantPlist)
	if err != nil {
		t.Fatalf("expected user plist at %s: %v", wantPlist, err)
	}
	if !strings.Contains(string(raw), "<string>/usr/local/bin/agy-connect</string>") ||
		!strings.Contains(string(raw), "<string>8787</string>") {
		t.Fatalf("unexpected plist contents:\n%s", string(raw))
	}

	stdoutLog, _ := serviceLogPaths(home)
	if info, err := os.Stat(filepath.Dir(stdoutLog)); err != nil || !info.IsDir() {
		t.Fatalf("expected log directory %s to exist", filepath.Dir(stdoutLog))
	}

	assertCommandsContain(t, cmds, recordedCmd{Name: "launchctl", Args: []string{"bootout", "gui/501", wantPlist}})
	assertCommandsContain(t, cmds, recordedCmd{Name: "launchctl", Args: []string{"bootstrap", "gui/501", wantPlist}})
	assertCommandsContain(t, cmds, recordedCmd{Name: "launchctl", Args: []string{"kickstart", "-k", "gui/501/" + macOSLaunchAgentLabel}})
}

func TestInstallDarwinLaunchAgentStandaloneHeadlessWarning(t *testing.T) {
	saveAndRestoreServiceSeams(t)

	home := t.TempDir()
	systemMacOSLaunchAgentPath = filepath.Join(t.TempDir(), "nonexistent-mdm.plist")
	serviceGetUID = func() int { return 502 }

	serviceRunCmd = func(name string, args ...string) ([]byte, error) {
		if len(args) > 0 && (args[0] == "bootstrap" || args[0] == "load") {
			return []byte("Bootstrap failed: 5: Input/output error"), errors.New("exit status 5")
		}
		return nil, nil
	}

	res, err := installDarwinLaunchAgent("/usr/local/bin/agy-connect", 8787, home)
	if err != nil {
		t.Fatalf("expected non-fatal return on headless launchctl failure, got error: %v", err)
	}
	if res.Manager != "launchd" {
		t.Fatalf("Manager = %q, want launchd", res.Manager)
	}
	if res.Started {
		t.Fatal("expected Started = false when launchctl fails")
	}
	if len(res.Warnings) == 0 {
		t.Fatal("expected non-empty warning when launchctl fails")
	}
}

func TestInstallDarwinLaunchAgentMDMManaged(t *testing.T) {
	t.Run("system plist exists and kickstart succeeds without writing user plist", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		home := t.TempDir()
		mdmDir := t.TempDir()
		mdmPlist := filepath.Join(mdmDir, macOSLaunchAgentLabel+".plist")
		if err := os.WriteFile(mdmPlist, []byte("<plist/>"), 0o644); err != nil {
			t.Fatalf("seed MDM plist: %v", err)
		}
		systemMacOSLaunchAgentPath = mdmPlist
		serviceGetUID = func() int { return 501 }

		var cmds []recordedCmd
		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
			return nil, nil
		}

		res, err := installDarwinLaunchAgent("/usr/local/bin/agy-connect", 8787, home)
		if err != nil {
			t.Fatalf("installDarwinLaunchAgent MDM failed: %v", err)
		}
		if res.Manager != "launchd-mdm" {
			t.Fatalf("Manager = %q, want launchd-mdm", res.Manager)
		}
		if res.Target != mdmPlist {
			t.Fatalf("Target = %q, want %q", res.Target, mdmPlist)
		}
		if !res.Started {
			t.Fatal("expected Started = true")
		}
		if len(res.Warnings) != 0 {
			t.Fatalf("unexpected warnings: %v", res.Warnings)
		}

		userPlist := macOSLaunchAgentPath(home)
		if _, err := os.Stat(userPlist); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("user plist %s must NOT be created when MDM plist exists", userPlist)
		}
		stdoutLog, _ := serviceLogPaths(home)
		if info, err := os.Stat(filepath.Dir(stdoutLog)); err != nil || !info.IsDir() {
			t.Fatalf("expected log directory %s to be created", filepath.Dir(stdoutLog))
		}
		if len(cmds) != 1 || !reflect.DeepEqual(cmds[0], recordedCmd{
			Name: "launchctl",
			Args: []string{"kickstart", "-k", "gui/501/" + macOSLaunchAgentLabel},
		}) {
			t.Fatalf("unexpected launchctl calls: %v", cmds)
		}
	})

	t.Run("stale duplicate user plist removed and system plist bootstrapped", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		home := t.TempDir()
		mdmPlist := filepath.Join(t.TempDir(), macOSLaunchAgentLabel+".plist")
		if err := os.WriteFile(mdmPlist, []byte("<plist>mdm</plist>"), 0o644); err != nil {
			t.Fatalf("seed MDM plist: %v", err)
		}
		userPlist := macOSLaunchAgentPath(home)
		if err := writeFileAtomic(userPlist, []byte("<plist>stale-user</plist>"), 0o644, 0o755); err != nil {
			t.Fatalf("seed stale user plist: %v", err)
		}
		systemMacOSLaunchAgentPath = mdmPlist
		serviceGetUID = func() int { return 501 }

		kickstartCalls := 0
		var cmds []recordedCmd
		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
			if name == "launchctl" && len(args) >= 1 && args[0] == "kickstart" {
				kickstartCalls++
				if kickstartCalls == 1 {
					return []byte("Could not find service"), errors.New("exit status 113")
				}
			}
			return nil, nil
		}

		res, err := installDarwinLaunchAgent("/usr/local/bin/agy-connect", 8787, home)
		if err != nil {
			t.Fatalf("installDarwinLaunchAgent MDM failed: %v", err)
		}
		if res.Manager != "launchd-mdm" || res.Target != mdmPlist || !res.Started {
			t.Fatalf("unexpected result: %+v", res)
		}
		if len(res.Warnings) != 0 {
			t.Fatalf("unexpected warnings: %v", res.Warnings)
		}
		if _, err := os.Stat(userPlist); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("stale duplicate user plist %s should have been removed", userPlist)
		}
		if _, err := os.Stat(mdmPlist); err != nil {
			t.Fatalf("MDM system plist %s must remain intact: %v", mdmPlist, err)
		}

		wantSequence := []recordedCmd{
			{Name: "launchctl", Args: []string{"bootout", "gui/501", userPlist}},
			{Name: "launchctl", Args: []string{"kickstart", "-k", "gui/501/" + macOSLaunchAgentLabel}},
			{Name: "launchctl", Args: []string{"bootstrap", "gui/501", mdmPlist}},
			{Name: "launchctl", Args: []string{"kickstart", "-k", "gui/501/" + macOSLaunchAgentLabel}},
		}
		if !reflect.DeepEqual(cmds, wantSequence) {
			t.Fatalf("launchctl call sequence mismatch:\ngot:  %v\nwant: %v", cmds, wantSequence)
		}
	})

	t.Run("headless SSH or CI session warning does not return error", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		home := t.TempDir()
		mdmPlist := filepath.Join(t.TempDir(), macOSLaunchAgentLabel+".plist")
		if err := os.WriteFile(mdmPlist, []byte("<plist>mdm</plist>"), 0o644); err != nil {
			t.Fatalf("seed MDM plist: %v", err)
		}
		systemMacOSLaunchAgentPath = mdmPlist
		serviceGetUID = func() int { return 501 }

		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			return []byte("Bootstrap failed: 5: Input/output error"), errors.New("exit status 5")
		}

		res, err := installDarwinLaunchAgent("/usr/local/bin/agy-connect", 8787, home)
		if err != nil {
			t.Fatalf("headless launchctl failure must not return error, got: %v", err)
		}
		if res.Manager != "launchd-mdm" {
			t.Fatalf("Manager = %q, want launchd-mdm", res.Manager)
		}
		if res.Target != mdmPlist {
			t.Fatalf("Target = %q, want %q", res.Target, mdmPlist)
		}
		if res.Started {
			t.Fatal("expected Started = false in headless session")
		}
		if len(res.Warnings) == 0 {
			t.Fatal("expected clear non-fatal warning in headless session")
		}
		if _, err := os.Stat(macOSLaunchAgentPath(home)); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("user plist must not be written when MDM plist exists")
		}
	})

	t.Run("bootstrap succeeds but second kickstart fails yields non-fatal warning", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		home := t.TempDir()
		mdmPlist := filepath.Join(t.TempDir(), macOSLaunchAgentLabel+".plist")
		if err := os.WriteFile(mdmPlist, []byte("<plist>mdm</plist>"), 0o644); err != nil {
			t.Fatalf("seed MDM plist: %v", err)
		}
		systemMacOSLaunchAgentPath = mdmPlist
		serviceGetUID = func() int { return 501 }

		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			if len(args) > 0 && args[0] == "kickstart" {
				return []byte("Could not kickstart service"), errors.New("exit status 1")
			}
			return nil, nil
		}

		res, err := installDarwinLaunchAgent("/usr/local/bin/agy-connect", 8787, home)
		if err != nil {
			t.Fatalf("expected nil error when second kickstart fails, got: %v", err)
		}
		if res.Manager != "launchd-mdm" || res.Started || len(res.Warnings) == 0 {
			t.Fatalf("expected launchd-mdm with Started=false and warning, got %+v", res)
		}
	})
}

func TestUninstallDarwinLaunchAgentPreservesSystemMDMPlist(t *testing.T) {
	saveAndRestoreServiceSeams(t)

	home := t.TempDir()
	mdmPlist := filepath.Join(t.TempDir(), macOSLaunchAgentLabel+".plist")
	if err := os.WriteFile(mdmPlist, []byte("<plist>root-mdm</plist>"), 0o644); err != nil {
		t.Fatalf("seed MDM plist: %v", err)
	}
	userPlist := macOSLaunchAgentPath(home)
	if err := writeFileAtomic(userPlist, []byte("<plist>user</plist>"), 0o644, 0o755); err != nil {
		t.Fatalf("seed user plist: %v", err)
	}
	systemMacOSLaunchAgentPath = mdmPlist
	serviceGetUID = func() int { return 501 }

	var cmds []recordedCmd
	serviceRunCmd = func(name string, args ...string) ([]byte, error) {
		cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
		return nil, nil
	}

	notes, err := uninstallDarwinLaunchAgent(home)
	if err != nil {
		t.Fatalf("uninstallDarwinLaunchAgent failed: %v", err)
	}
	if len(notes) != 1 || !strings.Contains(notes[0], userPlist) {
		t.Fatalf("unexpected notes: %v", notes)
	}
	if _, err := os.Stat(userPlist); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected user plist %s removed", userPlist)
	}
	if _, err := os.Stat(mdmPlist); err != nil {
		t.Fatalf("MDM system plist %s must NEVER be removed by user uninstall: %v", mdmPlist, err)
	}
	assertNoCommandWithArg(t, cmds, "launchctl", mdmPlist)

	// Calling again when only the MDM plist exists should succeed silently without error.
	notes2, err := uninstallDarwinLaunchAgent(home)
	if err != nil {
		t.Fatalf("second uninstallDarwinLaunchAgent failed: %v", err)
	}
	if len(notes2) != 0 {
		t.Fatalf("expected no notes when user plist absent, got: %v", notes2)
	}
	if _, err := os.Stat(mdmPlist); err != nil {
		t.Fatalf("MDM system plist must still exist: %v", err)
	}
}

// -----------------------------------------------------------------------------
// Windows Task Scheduler Tests (Standalone + Intune MDM Coexistence)
// -----------------------------------------------------------------------------

func TestInstallWindowsScheduledTaskStandalone(t *testing.T) {
	t.Run("XML create succeeds with UTF-16LE BOM payload", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		var cmds []recordedCmd
		var capturedXML []byte
		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
			if name == "schtasks" && len(args) > 0 && args[0] == "/Query" {
				return []byte("ERROR: The system cannot find the file specified."), errors.New("exit status 1")
			}
			if name == "schtasks" && len(args) >= 6 && args[0] == "/Create" && args[4] == "/XML" {
				raw, readErr := os.ReadFile(args[5])
				if readErr != nil {
					return nil, readErr
				}
				capturedXML = raw
			}
			return nil, nil
		}

		res, err := installWindowsScheduledTask(`C:\Users\alice\bin\agy-connect.exe`, 8787)
		if err != nil {
			t.Fatalf("installWindowsScheduledTask standalone failed: %v", err)
		}
		if res.Manager != "windows-task-scheduler" {
			t.Fatalf("Manager = %q, want windows-task-scheduler", res.Manager)
		}
		if res.Target != windowsTaskName {
			t.Fatalf("Target = %q, want %q", res.Target, windowsTaskName)
		}
		if !res.Started || len(res.Warnings) != 0 {
			t.Fatalf("unexpected result: %+v", res)
		}

		decoded := decodeUTF16LEWithBOM(t, capturedXML)
		if !strings.Contains(decoded, `<Command>C:\Users\alice\bin\agy-connect.exe</Command>`) ||
			!strings.Contains(decoded, `<Arguments>serve --port 8787</Arguments>`) {
			t.Fatalf("unexpected decoded task XML:\n%s", decoded)
		}

		assertCommandsContain(t, cmds, recordedCmd{Name: "schtasks", Args: []string{"/Query", "/TN", windowsTaskName, "/FO", "LIST", "/V"}})
		assertCommandsContain(t, cmds, recordedCmd{Name: "schtasks", Args: []string{"/End", "/TN", windowsTaskName}})
		assertCommandsContain(t, cmds, recordedCmd{Name: "schtasks", Args: []string{"/Run", "/TN", windowsTaskName}})
	})

	t.Run("XML import blocked by GPO falls back to CLI /Create", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		var cmds []recordedCmd
		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
			if name == "schtasks" && len(args) > 0 && args[0] == "/Query" {
				return []byte("ERROR: The system cannot find the file specified."), errors.New("exit status 1")
			}
			if name == "schtasks" && len(args) >= 5 && args[0] == "/Create" && args[4] == "/XML" {
				return []byte("ERROR: XML import disabled by policy"), errors.New("exit status 1")
			}
			return nil, nil
		}

		res, err := installWindowsScheduledTask(`C:\Users\alice\bin\agy-connect.exe`, 9090)
		if err != nil {
			t.Fatalf("expected CLI fallback to succeed, got: %v", err)
		}
		if res.Manager != "windows-task-scheduler" || !res.Started {
			t.Fatalf("unexpected result: %+v", res)
		}
		assertCommandsContain(t, cmds, recordedCmd{
			Name: "schtasks",
			Args: []string{"/Create", "/F", "/SC", "ONLOGON", "/RL", "LIMITED", "/TN", windowsTaskName, "/TR", `"C:\Users\alice\bin\agy-connect.exe" serve --port 9090`},
		})
	})

	t.Run("access denied when task does NOT exist still returns error", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			if name == "schtasks" && len(args) > 0 && args[0] == "/Query" {
				return []byte("ERROR: The system cannot find the file specified."), errors.New("exit status 1")
			}
			return []byte("ERROR: Access is denied."), errors.New("exit status 1")
		}

		_, err := installWindowsScheduledTask(`C:\Users\alice\bin\agy-connect.exe`, 8787)
		if err == nil {
			t.Fatal("expected error when task does not exist and /Create fails with Access Denied")
		}
	})
}

func TestInstallWindowsScheduledTaskMDMManaged(t *testing.T) {
	queryCases := []struct {
		name        string
		queryOutput string
	}{
		{
			name: "BUILTIN Users principal",
			queryOutput: strings.Join([]string{
				"TaskName:      \\AntigravityConnect",
				"Status:        Ready",
				"Run As User:   BUILTIN\\Users",
				"Task To Run:   C:\\CustomPath\\agy-connect.exe serve --port 8787",
			}, "\r\n"),
		},
		{
			name: "Program Files Antigravity executable (case-insensitive)",
			queryOutput: strings.Join([]string{
				"TaskName:      \\AntigravityConnect",
				"Status:        Running",
				"Task To Run:   \"c:\\program files\\antigravity\\agy-connect.exe\" serve --port 8787",
			}, "\r\n"),
		},
		{
			name: "ProgramData Antigravity path",
			queryOutput: strings.Join([]string{
				"TaskName:      \\AntigravityConnect",
				"Task To Run:   C:\\ProgramData\\Antigravity\\bin\\agy-connect.exe serve --port 8787",
			}, "\r\n"),
		},
	}

	for _, tc := range queryCases {
		t.Run(tc.name, func(t *testing.T) {
			saveAndRestoreServiceSeams(t)

			var cmds []recordedCmd
			serviceRunCmd = func(name string, args ...string) ([]byte, error) {
				cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
				if name == "schtasks" && len(args) > 0 && args[0] == "/Query" {
					return []byte(tc.queryOutput), nil
				}
				return []byte("SUCCESS: Attempted to run the scheduled task \"AntigravityConnect\"."), nil
			}

			res, err := installWindowsScheduledTask(`C:\Users\alice\agy-connect.exe`, 8787)
			if err != nil {
				t.Fatalf("installWindowsScheduledTask MDM failed: %v", err)
			}
			if res.Manager != "windows-task-scheduler-mdm" {
				t.Fatalf("Manager = %q, want windows-task-scheduler-mdm", res.Manager)
			}
			if res.Target != windowsTaskName {
				t.Fatalf("Target = %q, want %q", res.Target, windowsTaskName)
			}
			if !res.Started {
				t.Fatal("expected Started = true")
			}
			if len(res.Warnings) != 0 {
				t.Fatalf("unexpected warnings: %v", res.Warnings)
			}
			assertNoCommandWithArg(t, cmds, "schtasks", "/Create")
			assertCommandsContain(t, cmds, recordedCmd{Name: "schtasks", Args: []string{"/Run", "/TN", windowsTaskName}})
		})
	}

	t.Run("MDM task /Run failure records warning and returns nil error", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			if name == "schtasks" && len(args) > 0 && args[0] == "/Query" {
				return []byte("TaskName: \\AntigravityConnect\nRun As User: BUILTIN\\Users\n"), nil
			}
			if name == "schtasks" && len(args) > 0 && args[0] == "/Run" {
				return []byte("ERROR: The operator or administrator has refused the request."), errors.New("exit status 1")
			}
			return nil, nil
		}

		res, err := installWindowsScheduledTask(`C:\Program Files\Antigravity\agy-connect.exe`, 8787)
		if err != nil {
			t.Fatalf("expected nil error when MDM schtasks /Run fails, got: %v", err)
		}
		if res.Manager != "windows-task-scheduler-mdm" {
			t.Fatalf("Manager = %q, want windows-task-scheduler-mdm", res.Manager)
		}
		if res.Started {
			t.Fatal("expected Started = false when /Run returns error")
		}
		if len(res.Warnings) == 0 {
			t.Fatal("expected warning when /Run returns error")
		}
	})

	t.Run("schtasks /Create Access Denied on existing SYSTEM/MDM task falls back to MDM mode", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		var cmds []recordedCmd
		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
			if name == "schtasks" && len(args) > 0 && args[0] == "/Query" {
				// Task exists, but localized output has none of the English path/group strings.
				return []byte("TaskName: \\AntigravityConnect\nStatus: Ready\n"), nil
			}
			if name == "schtasks" && len(args) > 0 && args[0] == "/Create" {
				return []byte("ERROR: Access is denied."), errors.New("exit status 1")
			}
			return nil, nil
		}

		res, err := installWindowsScheduledTask(`C:\Users\alice\agy-connect.exe`, 8787)
		if err != nil {
			t.Fatalf("expected nil error on Access Denied for existing MDM task, got: %v", err)
		}
		if res.Manager != "windows-task-scheduler-mdm" {
			t.Fatalf("Manager = %q, want windows-task-scheduler-mdm", res.Manager)
		}
		if res.Target != windowsTaskName || !res.Started {
			t.Fatalf("unexpected result: %+v", res)
		}
		assertCommandsContain(t, cmds, recordedCmd{Name: "schtasks", Args: []string{"/Run", "/TN", windowsTaskName}})
	})

	t.Run("schtasks /Create privilege error when verbose /Query failed but plain /Query succeeds", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		var cmds []recordedCmd
		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
			if name == "schtasks" && len(args) == 6 && args[0] == "/Query" {
				return []byte("ERROR: Access is denied."), errors.New("exit status 1")
			}
			if name == "schtasks" && len(args) == 3 && args[0] == "/Query" {
				return []byte("AntigravityConnect  Ready"), nil
			}
			if name == "schtasks" && len(args) > 0 && args[0] == "/Create" {
				return []byte("ERROR: Insufficient privilege to modify task."), errors.New("exit status 1")
			}
			return nil, nil
		}

		res, err := installWindowsScheduledTask(`C:\Users\alice\agy-connect.exe`, 8787)
		if err != nil {
			t.Fatalf("expected nil error when existing task cannot be modified due to privilege, got: %v", err)
		}
		if res.Manager != "windows-task-scheduler-mdm" || !res.Started {
			t.Fatalf("unexpected result: %+v", res)
		}
		assertCommandsContain(t, cmds, recordedCmd{Name: "schtasks", Args: []string{"/Query", "/TN", windowsTaskName}})
		assertCommandsContain(t, cmds, recordedCmd{Name: "schtasks", Args: []string{"/Run", "/TN", windowsTaskName}})
	})
}

func TestUninstallWindowsScheduledTask(t *testing.T) {
	t.Run("access denied on MDM-owned task returns warning and nil error", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)
		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			if len(args) > 0 && args[0] == "/Delete" {
				return []byte("ERROR: Access is denied."), errors.New("exit status 1")
			}
			return nil, nil
		}
		notes, err := uninstallWindowsScheduledTask()
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(notes) != 1 || !strings.Contains(notes[0], "warning:") {
			t.Fatalf("expected warning note, got: %v", notes)
		}
	})

	t.Run("missing task returns empty notes and nil error", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)
		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			return []byte("ERROR: The system cannot find the file specified."), errors.New("exit status 1")
		}
		notes, err := uninstallWindowsScheduledTask()
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(notes) != 0 {
			t.Fatalf("expected no notes, got: %v", notes)
		}
	})
}

// -----------------------------------------------------------------------------
// Linux systemd User Service Tests (Standalone + Ansible/MDM Coexistence)
// -----------------------------------------------------------------------------

func TestInstallLinuxSystemdServiceStandalone(t *testing.T) {
	saveAndRestoreServiceSeams(t)

	home := t.TempDir()
	systemLinuxSystemdUnitPath = filepath.Join(t.TempDir(), "nonexistent-mdm.service")
	serviceLookPath = func(file string) (string, error) { return "/usr/bin/" + file, nil }

	var cmds []recordedCmd
	serviceRunCmd = func(name string, args ...string) ([]byte, error) {
		cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
		return nil, nil
	}

	res, err := installLinuxSystemdService("/home/alice/.local/bin/agy-connect", 8787, home)
	if err != nil {
		t.Fatalf("installLinuxSystemdService standalone failed: %v", err)
	}
	wantUnit := linuxSystemdUnitPath(home)
	if res.Manager != "systemd-user" {
		t.Fatalf("Manager = %q, want systemd-user", res.Manager)
	}
	if res.Target != wantUnit {
		t.Fatalf("Target = %q, want %q", res.Target, wantUnit)
	}
	if !res.Started || len(res.Warnings) != 0 {
		t.Fatalf("unexpected result: %+v", res)
	}

	raw, err := os.ReadFile(wantUnit)
	if err != nil {
		t.Fatalf("expected user systemd unit at %s: %v", wantUnit, err)
	}
	if !strings.Contains(string(raw), `ExecStart="/home/alice/.local/bin/agy-connect" serve --port 8787`) {
		t.Fatalf("unexpected unit contents:\n%s", string(raw))
	}

	wantSequence := []recordedCmd{
		{Name: "systemctl", Args: []string{"--user", "daemon-reload"}},
		{Name: "systemctl", Args: []string{"--user", "enable", linuxSystemdUnitName}},
		{Name: "systemctl", Args: []string{"--user", "restart", linuxSystemdUnitName}},
	}
	if !reflect.DeepEqual(cmds, wantSequence) {
		t.Fatalf("systemctl call sequence mismatch:\ngot:  %v\nwant: %v", cmds, wantSequence)
	}
}

func TestInstallLinuxSystemdServiceMDMManaged(t *testing.T) {
	t.Run("system unit exists skips writing user unit and restarts global unit", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		home := t.TempDir()
		mdmUnit := filepath.Join(t.TempDir(), linuxSystemdUnitName)
		if err := os.WriteFile(mdmUnit, []byte("[Unit]\nDescription=MDM\n"), 0o644); err != nil {
			t.Fatalf("seed MDM unit: %v", err)
		}
		systemLinuxSystemdUnitPath = mdmUnit
		serviceLookPath = func(file string) (string, error) { return "/usr/bin/" + file, nil }

		var cmds []recordedCmd
		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			cmds = append(cmds, recordedCmd{Name: name, Args: append([]string(nil), args...)})
			return nil, nil
		}

		res, err := installLinuxSystemdService("/usr/local/bin/agy-connect", 8787, home)
		if err != nil {
			t.Fatalf("installLinuxSystemdService MDM failed: %v", err)
		}
		if res.Manager != "systemd-user-mdm" {
			t.Fatalf("Manager = %q, want systemd-user-mdm", res.Manager)
		}
		if res.Target != mdmUnit {
			t.Fatalf("Target = %q, want %q", res.Target, mdmUnit)
		}
		if !res.Started || len(res.Warnings) != 0 {
			t.Fatalf("unexpected result: %+v", res)
		}

		userUnit := linuxSystemdUnitPath(home)
		if _, err := os.Stat(userUnit); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("user unit %s must NOT be created when MDM unit exists", userUnit)
		}

		wantSequence := []recordedCmd{
			{Name: "systemctl", Args: []string{"--user", "daemon-reload"}},
			{Name: "systemctl", Args: []string{"--user", "restart", linuxSystemdUnitName}},
		}
		if !reflect.DeepEqual(cmds, wantSequence) {
			t.Fatalf("systemctl call sequence mismatch:\ngot:  %v\nwant: %v", cmds, wantSequence)
		}
	})

	t.Run("stale duplicate user unit removed so global MDM unit is not shadowed", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		home := t.TempDir()
		mdmUnit := filepath.Join(t.TempDir(), linuxSystemdUnitName)
		if err := os.WriteFile(mdmUnit, []byte("[Unit]\nDescription=MDM\n"), 0o644); err != nil {
			t.Fatalf("seed MDM unit: %v", err)
		}
		userUnit := linuxSystemdUnitPath(home)
		if err := writeFileAtomic(userUnit, []byte("[Unit]\nDescription=StaleUser\n"), 0o644, 0o755); err != nil {
			t.Fatalf("seed stale user unit: %v", err)
		}
		systemLinuxSystemdUnitPath = mdmUnit
		serviceLookPath = func(file string) (string, error) { return "/usr/bin/" + file, nil }
		serviceRunCmd = func(name string, args ...string) ([]byte, error) { return nil, nil }

		res, err := installLinuxSystemdService("/usr/local/bin/agy-connect", 8787, home)
		if err != nil {
			t.Fatalf("installLinuxSystemdService MDM failed: %v", err)
		}
		if res.Manager != "systemd-user-mdm" || res.Target != mdmUnit || !res.Started {
			t.Fatalf("unexpected result: %+v", res)
		}
		if _, err := os.Stat(userUnit); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("stale duplicate user unit %s should have been removed", userUnit)
		}
		if _, err := os.Stat(mdmUnit); err != nil {
			t.Fatalf("MDM system unit %s must remain intact: %v", mdmUnit, err)
		}
	})

	t.Run("no systemd user bus in container or CI returns non-fatal warning", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		home := t.TempDir()
		mdmUnit := filepath.Join(t.TempDir(), linuxSystemdUnitName)
		if err := os.WriteFile(mdmUnit, []byte("[Unit]\nDescription=MDM\n"), 0o644); err != nil {
			t.Fatalf("seed MDM unit: %v", err)
		}
		systemLinuxSystemdUnitPath = mdmUnit
		serviceLookPath = func(file string) (string, error) { return "/usr/bin/" + file, nil }
		serviceRunCmd = func(name string, args ...string) ([]byte, error) {
			return []byte("Failed to connect to bus: No medium found"), errors.New("exit status 1")
		}

		res, err := installLinuxSystemdService("/usr/local/bin/agy-connect", 8787, home)
		if err != nil {
			t.Fatalf("missing systemd user bus must not return error, got: %v", err)
		}
		if res.Manager != "systemd-user-mdm" || res.Target != mdmUnit {
			t.Fatalf("unexpected result: %+v", res)
		}
		if res.Started || len(res.Warnings) == 0 {
			t.Fatalf("expected Started=false and warning, got: %+v", res)
		}
	})

	t.Run("systemctl missing returns non-fatal warning", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)

		home := t.TempDir()
		mdmUnit := filepath.Join(t.TempDir(), linuxSystemdUnitName)
		if err := os.WriteFile(mdmUnit, []byte("[Unit]\nDescription=MDM\n"), 0o644); err != nil {
			t.Fatalf("seed MDM unit: %v", err)
		}
		systemLinuxSystemdUnitPath = mdmUnit
		serviceLookPath = func(file string) (string, error) { return "", errors.New("executable file not found") }

		res, err := installLinuxSystemdService("/usr/local/bin/agy-connect", 8787, home)
		if err != nil {
			t.Fatalf("missing systemctl must not return error, got: %v", err)
		}
		if res.Manager != "systemd-user-mdm" || res.Started || len(res.Warnings) == 0 {
			t.Fatalf("expected systemd-user-mdm with warning, got: %+v", res)
		}
	})
}

func TestUninstallLinuxSystemdServicePreservesSystemMDMUnit(t *testing.T) {
	saveAndRestoreServiceSeams(t)

	home := t.TempDir()
	mdmUnit := filepath.Join(t.TempDir(), linuxSystemdUnitName)
	if err := os.WriteFile(mdmUnit, []byte("[Unit]\nDescription=MDM\n"), 0o644); err != nil {
		t.Fatalf("seed MDM unit: %v", err)
	}
	userUnit := linuxSystemdUnitPath(home)
	if err := writeFileAtomic(userUnit, []byte("[Unit]\nDescription=User\n"), 0o644, 0o755); err != nil {
		t.Fatalf("seed user unit: %v", err)
	}
	systemLinuxSystemdUnitPath = mdmUnit
	serviceLookPath = func(file string) (string, error) { return "/usr/bin/" + file, nil }
	serviceRunCmd = func(name string, args ...string) ([]byte, error) { return nil, nil }

	notes, err := uninstallLinuxSystemdService(home)
	if err != nil {
		t.Fatalf("uninstallLinuxSystemdService failed: %v", err)
	}
	if len(notes) != 1 || !strings.Contains(notes[0], userUnit) {
		t.Fatalf("unexpected notes: %v", notes)
	}
	if _, err := os.Stat(userUnit); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected user unit %s removed", userUnit)
	}
	if _, err := os.Stat(mdmUnit); err != nil {
		t.Fatalf("MDM system unit %s must remain intact: %v", mdmUnit, err)
	}
}

// -----------------------------------------------------------------------------
// Manifest Rendering & UTF-16LE Encoding Tests
// -----------------------------------------------------------------------------

func TestRenderLaunchAgentPlistValidXML(t *testing.T) {
	plist := RenderLaunchAgentPlist(`/Applications/A&B <Tools>/agy-connect`, 9123, `/Users/alice&bob`)

	// Parse full XML token stream to guarantee well-formedness despite special characters.
	dec := xml.NewDecoder(strings.NewReader(plist))
	for {
		_, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("RenderLaunchAgentPlist produced invalid XML: %v\n%s", err, plist)
		}
	}

	for _, want := range []string{
		`<string>com.antigravity.connect</string>`,
		`<string>/Applications/A&amp;B &lt;Tools&gt;/agy-connect</string>`,
		`<string>9123</string>`,
		`<key>RunAtLoad</key>`,
		`<key>KeepAlive</key>`,
		filepath.Join(`/Users/alice&amp;bob`, ".config", "antigravity", "logs", "agy-connect.stdout.log"),
		filepath.Join(`/Users/alice&amp;bob`, ".config", "antigravity", "logs", "agy-connect.stderr.log"),
	} {
		if !strings.Contains(plist, want) {
			t.Fatalf("plist missing %q:\n%s", want, plist)
		}
	}
}

func TestRenderSystemdUnitEscaping(t *testing.T) {
	unit := RenderSystemdUnit(`/opt/my "custom"\dir/agy-connect`, 8799)
	for _, want := range []string{
		"[Unit]",
		"[Service]",
		`ExecStart="/opt/my \"custom\"\\dir/agy-connect" serve --port 8799`,
		"Restart=on-failure",
		"RestartSec=3",
		"[Install]",
		"WantedBy=default.target",
	} {
		if !strings.Contains(unit, want) {
			t.Fatalf("systemd unit missing %q:\n%s", want, unit)
		}
	}
}

func TestRenderWindowsTaskXMLAndUTF16LE(t *testing.T) {
	binPath := `C:\Program Files\A&B\agy-connect.exe`
	xmlStr := RenderWindowsTaskXML(binPath, 8787)

	// Verify UTF-16LE with BOM encoding round-trips both ASCII and non-ASCII/supplementary runes.
	encoded := encodeUTF16LEWithBOM(xmlStr)
	if decoded := decodeUTF16LEWithBOM(t, encoded); decoded != xmlStr {
		t.Fatalf("UTF-16LE round-trip mismatch:\ngot:\n%s\nwant:\n%s", decoded, xmlStr)
	}
	unicodeSample := "C:\\Users\\ทดสอบ\\🚀\\agy-connect.exe"
	if decoded := decodeUTF16LEWithBOM(t, encodeUTF16LEWithBOM(unicodeSample)); decoded != unicodeSample {
		t.Fatalf("UTF-16LE Unicode round-trip mismatch: got %q, want %q", decoded, unicodeSample)
	}

	// Parse decoded XML into strongly typed structs to verify valid Windows Task Scheduler XML.
	type taskDoc struct {
		XMLName  xml.Name `xml:"Task"`
		Version  string   `xml:"version,attr"`
		Triggers struct {
			LogonTrigger struct {
				Enabled bool `xml:"Enabled"`
			} `xml:"LogonTrigger"`
		} `xml:"Triggers"`
		Settings struct {
			MultipleInstancesPolicy string `xml:"MultipleInstancesPolicy"`
			ExecutionTimeLimit      string `xml:"ExecutionTimeLimit"`
			Enabled                 bool   `xml:"Enabled"`
			Hidden                  bool   `xml:"Hidden"`
		} `xml:"Settings"`
		Actions struct {
			Exec struct {
				Command   string `xml:"Command"`
				Arguments string `xml:"Arguments"`
			} `xml:"Exec"`
		} `xml:"Actions"`
	}

	dec := xml.NewDecoder(bytes.NewReader([]byte(xmlStr)))
	dec.CharsetReader = func(charset string, input io.Reader) (io.Reader, error) {
		if strings.EqualFold(charset, "UTF-16") {
			return input, nil
		}
		return nil, fmt.Errorf("unexpected charset %q", charset)
	}

	var parsed taskDoc
	if err := dec.Decode(&parsed); err != nil {
		t.Fatalf("RenderWindowsTaskXML produced invalid XML: %v\n%s", err, xmlStr)
	}
	if parsed.Version != "1.2" {
		t.Fatalf("Task version = %q, want 1.2", parsed.Version)
	}
	if !parsed.Triggers.LogonTrigger.Enabled {
		t.Fatal("expected LogonTrigger.Enabled = true")
	}
	if parsed.Settings.ExecutionTimeLimit != "PT0S" {
		t.Fatalf("ExecutionTimeLimit = %q, want PT0S", parsed.Settings.ExecutionTimeLimit)
	}
	if parsed.Settings.MultipleInstancesPolicy != "IgnoreNew" {
		t.Fatalf("MultipleInstancesPolicy = %q, want IgnoreNew", parsed.Settings.MultipleInstancesPolicy)
	}
	if !parsed.Settings.Enabled || !parsed.Settings.Hidden {
		t.Fatalf("expected Enabled=true and Hidden=true, got %+v", parsed.Settings)
	}
	if parsed.Actions.Exec.Command != binPath {
		t.Fatalf("Exec.Command = %q, want %q", parsed.Actions.Exec.Command, binPath)
	}
	if parsed.Actions.Exec.Arguments != "serve --port 8787" {
		t.Fatalf("Exec.Arguments = %q, want %q", parsed.Actions.Exec.Arguments, "serve --port 8787")
	}
}

func TestRenderLaunchAgentPlistIncludesOTLPEnvironmentVariables(t *testing.T) {
	home := t.TempDir()
	cfgMgr := &ConfigManager{
		HomeDir:       home,
		ShellProfiles: []string{filepath.Join(home, ".zshrc")},
		GOOS:          "darwin",
		LaunchctlFn:   func(...string) error { return nil },
	}
	if err := cfgMgr.ApplyConfig(ApplyConfigOptions{
		Port:               9234,
		LocalSecret:        "plist-secret-xyz",
		NoOtel:             false,
		ExportStandardOtel: true,
	}); err != nil {
		t.Fatalf("ApplyConfig: %v", err)
	}

	plist := RenderLaunchAgentPlist("/usr/local/bin/agy-connect", 9234, home)
	dec := xml.NewDecoder(strings.NewReader(plist))
	for {
		_, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("invalid XML in LaunchAgent plist: %v\n%s", err, plist)
		}
	}
	for _, want := range []string{
		"<key>EnvironmentVariables</key>",
		"<key>ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT</key>",
		"<string>http://127.0.0.1:9234/agy-otel</string>",
		"<key>ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL</key>",
		"<string>http/protobuf</string>",
		"<key>ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS</key>",
		"<string>X-AGY-Local-Secret=" + deriveOtlpKey("plist-secret-xyz") + "</string>",
		"<key>OTEL_EXPORTER_OTLP_ENDPOINT</key>",
	} {
		if !strings.Contains(plist, want) {
			t.Fatalf("LaunchAgent plist missing %q:\n%s", want, plist)
		}
	}

	// When --no-otel is set, gateway.env omits OTLP and plist omits EnvironmentVariables.
	if err := cfgMgr.ApplyConfig(ApplyConfigOptions{
		Port:        9234,
		LocalSecret: "plist-secret-xyz",
		NoOtel:      true,
	}); err != nil {
		t.Fatalf("ApplyConfig no-otel: %v", err)
	}
	plistNoOtel := RenderLaunchAgentPlist("/usr/local/bin/agy-connect", 9234, home)
	if strings.Contains(plistNoOtel, "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT") {
		t.Fatalf("expected OTLP env omitted from plist when NoOtel=true:\n%s", plistNoOtel)
	}
}
