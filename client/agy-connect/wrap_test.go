package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
)

func boolPtr(v bool) *bool { return &v }
func strPtr(v string) *string { return &v }

func writeFakeAgyScript(t *testing.T, dir, name, scriptBody string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(scriptBody), 0o755); err != nil {
		t.Fatalf("write fake script %s: %v", p, err)
	}
	return p
}

func TestParseWrapArgs(t *testing.T) {
	port, noFooter, showHelp, childArgs, err := parseWrapArgs([]string{"--port", "9090", "--no-footer", "--", "--model", "gemini-4-hydrogen", "-p", "4"})
	if err != nil {
		t.Fatalf("parseWrapArgs error: %v", err)
	}
	if port != 9090 || !noFooter || showHelp {
		t.Fatalf("unexpected flags: port=%d noFooter=%v help=%v", port, noFooter, showHelp)
	}
	if strings.Join(childArgs, " ") != "--model gemini-4-hydrogen -p 4" {
		t.Fatalf("unexpected childArgs: %v", childArgs)
	}

	// Leading redundant "agy" after `--` is stripped cleanly.
	_, _, _, childArgs2, err := parseWrapArgs([]string{"--", "agy", "--model", "gemini-4-hydrogen", "-p", "4"})
	if err != nil {
		t.Fatalf("parseWrapArgs with leading agy: %v", err)
	}
	if strings.Join(childArgs2, " ") != "--model gemini-4-hydrogen -p 4" {
		t.Fatalf("expected leading 'agy' stripped, got %v", childArgs2)
	}

	// Direct args without `--` are passed straight through.
	_, _, _, childArgs3, err := parseWrapArgs([]string{"-p", "hello"})
	if err != nil {
		t.Fatalf("parseWrapArgs direct args: %v", err)
	}
	if strings.Join(childArgs3, " ") != "-p hello" {
		t.Fatalf("unexpected direct childArgs: %v", childArgs3)
	}
}

func TestWrapExitCodeStdoutIsolationAndFooter(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell test helper requires unix")
	}

	tmpDir := t.TempDir()
	fakeAgy := writeFakeAgyScript(t, tmpDir, "agy", `#!/bin/sh
printf '{"answer":4,"args":"%s"}\n' "$*"
printf 'child-stderr-note\n' >&2
exit "${FAKE_EXIT_CODE:-0}"
`)

	preSnap := &LocalUsageResponse{
		OK:     true,
		Source: "cloud+local",
		Cloud:  sampleBrokerPersonalUsage(),
		LocalSession: LocalSessionUsage{
			StartedAt:         "2026-12-18T04:00:00Z",
			RequestCount:      1,
			TotalTokens:       1000,
			InputTokens:       500,
			CachedInputTokens: 300,
			OutputTokens:      200,
			EstimatedSpendUsd: 0.001,
			RecentCalls:       []LocalCallRecord{},
		},
	}
	postSnap := &LocalUsageResponse{
		OK:     true,
		Source: "cloud+local",
		Cloud:  sampleBrokerPersonalUsage(),
		LocalSession: LocalSessionUsage{
			StartedAt:          "2026-12-18T04:00:00Z",
			RequestCount:       2,
			TotalTokens:        15200,
			InputTokens:        4500,
			CachedInputTokens:  8300,
			OutputTokens:       2000,
			ThinkingTokens:     400,
			EstimatedSpendUsd:  0.0094,
			LiveTokensPerSec:   74.0,
			LastModel:          "gemini-4-hydrogen",
			LastBudgetAction:   "allowed",
			LastHeaderSpendUsd: floatPtr(2.28),
			LastHeaderLimitUsd: floatPtr(200.0),
			LastHeaderPct:      floatPtr(1.14),
			RecentCalls: []LocalCallRecord{
				{
					RequestID:         "req-wrap-2",
					Timestamp:         "2026-12-18T05:02:00Z",
					RequestedModel:    "gemini-4-hydrogen",
					ServedModel:       "gemini-4-hydrogen",
					BudgetAction:      "allowed",
					InputTokens:       4000,
					CachedInputTokens: 8000,
					OutputTokens:      1800,
					ThinkingTokens:    400,
					TotalTokens:       14200,
					EstimatedCostUsd:  0.0084,
					TokensPerSec:      74.0,
				},
			},
		},
	}

	// 1. Successful run with TTY stderr -> stdout strictly untouched, dim footer printed to stderr.
	var fetchCalls atomic.Int32
	var stdoutBuf, stderrBuf bytes.Buffer
	err := runWrap([]string{"-p", "2+2"}, wrapOptions{
		Port:         8787,
		BinaryPath:   fakeAgy,
		Stdout:       &stdoutBuf,
		Stderr:       &stderrBuf,
		StderrIsTTY:  boolPtr(true),
		FooterEnvVal: strPtr(""),
		FetchHealthFn: func(int) (*HealthResponse, error) {
			return &HealthResponse{Status: "ok", DeviceID: "dev-001"}, nil
		},
		FetchUsageFn: func(context.Context, int) (*LocalUsageResponse, error) {
			if fetchCalls.Add(1) == 1 {
				return preSnap, nil
			}
			return postSnap, nil
		},
	})
	if err != nil {
		t.Fatalf("runWrap expected nil error, got %v", err)
	}
	if stdoutBuf.String() != "{\"answer\":4,\"args\":\"-p 2+2\"}\n" {
		t.Fatalf("stdout was polluted! got %q", stdoutBuf.String())
	}
	stderrStr := stderrBuf.String()
	for _, want := range []string{
		"child-stderr-note",
		"[agy]",
		"gemini-4-hydrogen",
		"14.2K tok",
		"67% cache",
		"$0.0084",
		"74 tok/s",
		"MTD $2.28/$200 (1.1%)",
		"agy-connect usage",
	} {
		if !strings.Contains(stderrStr, want) {
			t.Errorf("stderr footer missing %q:\n%s", want, stderrStr)
		}
	}

	// 2. Non-zero exit code (42) is passed through via ExitCodeError without polluting stdout.
	t.Setenv("FAKE_EXIT_CODE", "42")
	stdoutBuf.Reset()
	stderrBuf.Reset()
	fetchCalls.Store(0)
	err = runWrap([]string{"--fail"}, wrapOptions{
		Port:         8787,
		BinaryPath:   fakeAgy,
		Stdout:       &stdoutBuf,
		Stderr:       &stderrBuf,
		StderrIsTTY:  boolPtr(false), // non-TTY suppresses footer
		FooterEnvVal: strPtr(""),
		FetchHealthFn: func(int) (*HealthResponse, error) {
			return &HealthResponse{Status: "ok"}, nil
		},
		FetchUsageFn: func(context.Context, int) (*LocalUsageResponse, error) {
			return preSnap, nil
		},
	})
	var exitErr *ExitCodeError
	if !errors.As(err, &exitErr) || exitErr.Code != 42 {
		t.Fatalf("expected ExitCodeError(42), got %v", err)
	}
	if strings.Contains(stderrBuf.String(), "[agy]") {
		t.Fatalf("expected no footer when stderr is non-TTY, got %q", stderrBuf.String())
	}

	// 3. AGY_USAGE_FOOTER=0 suppresses footer even on TTY stderr.
	t.Setenv("FAKE_EXIT_CODE", "0")
	stderrBuf.Reset()
	fetchCalls.Store(0)
	err = runWrap([]string{"-p", "hi"}, wrapOptions{
		Port:         8787,
		BinaryPath:   fakeAgy,
		Stdout:       &stdoutBuf,
		Stderr:       &stderrBuf,
		StderrIsTTY:  boolPtr(true),
		FooterEnvVal: strPtr("0"),
		FetchHealthFn: func(int) (*HealthResponse, error) {
			return &HealthResponse{Status: "ok"}, nil
		},
		FetchUsageFn: func(context.Context, int) (*LocalUsageResponse, error) {
			return postSnap, nil
		},
	})
	if err != nil {
		t.Fatalf("runWrap with AGY_USAGE_FOOTER=0: %v", err)
	}
	if strings.Contains(stderrBuf.String(), "[agy]") {
		t.Fatalf("expected AGY_USAGE_FOOTER=0 to suppress footer, got %q", stderrBuf.String())
	}

	// 4. No new call through proxy -> still prints clean compact MTD footer on TTY without failing.
	stderrBuf.Reset()
	err = runWrap([]string{"--version"}, wrapOptions{
		Port:         8787,
		BinaryPath:   fakeAgy,
		Stdout:       &stdoutBuf,
		Stderr:       &stderrBuf,
		StderrIsTTY:  boolPtr(true),
		NoColor:      true,
		FooterEnvVal: strPtr(""),
		FetchHealthFn: func(int) (*HealthResponse, error) {
			return &HealthResponse{Status: "ok"}, nil
		},
		FetchUsageFn: func(context.Context, int) (*LocalUsageResponse, error) {
			return preSnap, nil
		},
	})
	if err != nil {
		t.Fatalf("runWrap zero-delta: %v", err)
	}
	if !strings.Contains(stderrBuf.String(), "[agy] MTD $2.27/$200 (1.1%) · Run 'agy-connect usage'") {
		t.Fatalf("expected compact MTD fallback footer on zero delta, got %q", stderrBuf.String())
	}

	// 5. Local proxy stopped -> prints non-blocking note and still executes agy cleanly.
	stdoutBuf.Reset()
	stderrBuf.Reset()
	err = runWrap([]string{"-p", "offline"}, wrapOptions{
		Port:        8787,
		BinaryPath:  fakeAgy,
		Stdout:      &stdoutBuf,
		Stderr:      &stderrBuf,
		StderrIsTTY: boolPtr(true),
		FetchHealthFn: func(int) (*HealthResponse, error) {
			return nil, errors.New("connection refused")
		},
	})
	if err != nil {
		t.Fatalf("runWrap should still succeed when local proxy is stopped: %v", err)
	}
	if !strings.Contains(stdoutBuf.String(), "offline") {
		t.Fatalf("expected agy to still run when proxy is down, stdout=%q", stdoutBuf.String())
	}
	if !strings.Contains(stderrBuf.String(), "is not running") {
		t.Fatalf("expected soft proxy warning on stderr, got %q", stderrBuf.String())
	}
}

func TestFindRealAgyBinaryRecursionGuard(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink/chmod test helper requires unix")
	}

	root := t.TempDir()
	selfDir := filepath.Join(root, "self")
	dirSymlink := filepath.Join(root, "dir1")
	dirWrapper := filepath.Join(root, "dir2")
	dirReal := filepath.Join(root, "dir3")
	for _, d := range []string{selfDir, dirSymlink, dirWrapper, dirReal} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	selfBin := writeFakeAgyScript(t, selfDir, "agy-connect", "#!/bin/sh\necho self\n")
	if err := os.Symlink(selfBin, filepath.Join(dirSymlink, "agy")); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	writeFakeAgyScript(t, dirWrapper, "agy", "#!/bin/sh\nexec agy-connect wrap -- \"$@\"\n")
	realBin := writeFakeAgyScript(t, dirReal, "agy", "#!/bin/sh\necho real-agy\n")

	// PATH puts recursive symlink & wrapper script BEFORE the real binary.
	pathEnv := strings.Join([]string{dirSymlink, dirWrapper, dirReal}, string(os.PathListSeparator))
	found, err := findRealAgyBinary(pathEnv, root, selfBin)
	if err != nil {
		t.Fatalf("findRealAgyBinary failed: %v", err)
	}
	if filepath.Clean(found) != filepath.Clean(realBin) {
		t.Fatalf("expected real binary %q, got %q", realBin, found)
	}

	// If ONLY recursive entries exist, must refuse cleanly instead of looping.
	onlyRecursivePath := strings.Join([]string{dirSymlink, dirWrapper}, string(os.PathListSeparator))
	if got, err := findRealAgyBinary(onlyRecursivePath, root, selfBin); err == nil {
		t.Fatalf("expected recursion error when only wrapper/symlink exist, got %q", got)
	} else if !strings.Contains(err.Error(), "recursion prevented") {
		t.Fatalf("expected recursion prevented message, got %v", err)
	}
}

func TestShellInitSnippets(t *testing.T) {
	cases := []struct {
		shell      string
		withPrompt bool
		wantParts  []string
	}{
		{
			shell:      "zsh",
			withPrompt: false,
			wantParts:  []string{"agy()", `agy-connect wrap -- "$@"`, "AGY_USAGE_FOOTER=0"},
		},
		{
			shell:      "zsh",
			withPrompt: true,
			wantParts:  []string{"agy()", "setopt prompt_subst", "agy-connect usage --prompt", "RPROMPT="},
		},
		{
			shell:      "bash",
			withPrompt: true,
			wantParts:  []string{"agy()", `agy-connect wrap -- "$@"`, "agy-connect usage --prompt", "PS1="},
		},
		{
			shell:      "powershell",
			withPrompt: true,
			wantParts:  []string{"function agy", "& agy-connect wrap -- @args", "function prompt", "agy-connect usage --prompt"},
		},
	}

	for _, tc := range cases {
		out, err := renderShellInit(tc.shell, tc.withPrompt)
		if err != nil {
			t.Fatalf("renderShellInit(%s, %v): %v", tc.shell, tc.withPrompt, err)
		}
		for _, want := range tc.wantParts {
			if !strings.Contains(out, want) {
				t.Errorf("shell-init %s (prompt=%v) missing %q:\n%s", tc.shell, tc.withPrompt, want, out)
			}
		}
	}

	// Verify flag-before-shell and shell-before-flag argument parsing.
	sh1, wp1, _, err1 := parseShellInitArgs([]string{"--with-prompt", "zsh"})
	if err1 != nil || sh1 != "zsh" || !wp1 {
		t.Fatalf("parseShellInitArgs(--with-prompt zsh): sh=%q wp=%v err=%v", sh1, wp1, err1)
	}
	sh2, wp2, _, err2 := parseShellInitArgs([]string{"bash", "--with-prompt"})
	if err2 != nil || sh2 != "bash" || !wp2 {
		t.Fatalf("parseShellInitArgs(bash --with-prompt): sh=%q wp=%v err=%v", sh2, wp2, err2)
	}

	if _, err := renderShellInit("fish", false); err == nil {
		t.Fatal("expected error for unsupported shell 'fish'")
	}
}
