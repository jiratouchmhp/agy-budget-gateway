package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ExitCodeError signals main() to exit with a specific child exit code without printing an extra Error line.
type ExitCodeError struct {
	Code int
}

func (e *ExitCodeError) Error() string {
	return fmt.Sprintf("exit status %d", e.Code)
}

type wrapOptions struct {
	Port          int
	NoFooter      bool
	NoColor       bool
	NoAttribution bool
	HomeDir       string
	WorkDir       string   // optional override for deterministic attribution tests
	BaseEnv       []string // optional override for os.Environ() in tests
	PathEnv       string
	SelfPath      string
	BinaryPath    string // optional explicit override for tests
	Stdin         io.Reader
	Stdout        io.Writer
	Stderr        io.Writer
	StderrIsTTY   *bool
	FooterEnvVal  *string // optional override for AGY_USAGE_FOOTER in tests
	FetchHealthFn func(port int) (*HealthResponse, error)
	FetchUsageFn  func(ctx context.Context, port int) (*LocalUsageResponse, error)
}

func cmdWrap(args []string) error {
	port, noFooter, showHelp, childArgs, err := parseWrapArgs(args)
	if err != nil {
		return err
	}
	if showHelp {
		printWrapHelp(os.Stdout)
		return nil
	}

	homeDir, _ := os.UserHomeDir()
	resolvedPort := port
	noAttribution := false
	if store, sErr := DefaultSecretStore(); sErr == nil && store != nil {
		if creds, lErr := store.Load(); lErr == nil && creds != nil {
			if resolvedPort == 0 && creds.Port > 0 {
				resolvedPort = creds.Port
			}
			noAttribution = creds.NoAttribution
		}
	}
	if resolvedPort == 0 && homeDir != "" {
		if cfgPort, _ := readLocalProxyConfigFromGeminiConfig(homeDir); cfgPort > 0 {
			resolvedPort = cfgPort
		}
	}
	if resolvedPort == 0 {
		resolvedPort = DefaultListenPort
	}

	return runWrap(childArgs, wrapOptions{
		Port:          resolvedPort,
		NoFooter:      noFooter,
		NoColor:       strings.TrimSpace(os.Getenv("NO_COLOR")) != "",
		NoAttribution: noAttribution,
		HomeDir:       homeDir,
		PathEnv:       os.Getenv("PATH"),
		Stdin:         os.Stdin,
		Stdout:        os.Stdout,
		Stderr:        os.Stderr,
	})
}

func printWrapHelp(w io.Writer) {
	fmt.Fprint(w, `Usage:
  agy-connect wrap [--port N] [--no-footer] -- <agy args...>

Runs the real 'agy' CLI with stdin/stdout/stderr inherited directly, preserving its
exact exit code, and prints a concise 1-line dim usage footer to stderr when stderr
is a TTY (disable anytime with AGY_USAGE_FOOTER=0 or --no-footer).

Flags:
  --port int     Local loopback proxy port override
  --no-footer    Suppress the post-command stderr usage footer
  --help, -h     Show this help message
`)
}

func parseWrapArgs(args []string) (port int, noFooter bool, showHelp bool, childArgs []string, err error) {
	i := 0
	for i < len(args) {
		tok := args[i]
		if tok == "--" {
			childArgs = args[i+1:]
			break
		}
		switch {
		case tok == "-h" || tok == "--help":
			return 0, false, true, nil, nil
		case tok == "--no-footer" || tok == "-no-footer":
			noFooter = true
			i++
		case tok == "--port" || tok == "-port":
			if i+1 >= len(args) {
				return 0, false, false, nil, errors.New("--port requires a numeric argument")
			}
			p, pErr := strconv.Atoi(strings.TrimSpace(args[i+1]))
			if pErr != nil || p < 1 || p > 65535 {
				return 0, false, false, nil, fmt.Errorf("--port must be between 1 and 65535 (got %q)", args[i+1])
			}
			port = p
			i += 2
		case strings.HasPrefix(tok, "--port=") || strings.HasPrefix(tok, "-port="):
			val := tok[strings.IndexByte(tok, '=')+1:]
			p, pErr := strconv.Atoi(strings.TrimSpace(val))
			if pErr != nil || p < 1 || p > 65535 {
				return 0, false, false, nil, fmt.Errorf("--port must be between 1 and 65535 (got %q)", val)
			}
			port = p
			i++
		default:
			// Stop parsing wrapper flags at the first non-wrapper arg so `agy-connect wrap -p "hi"` works.
			childArgs = args[i:]
			i = len(args)
		}
	}

	// Support both `agy-connect wrap -- -p "4"` and `agy-connect wrap -- agy -p "4"`.
	if len(childArgs) > 0 {
		first := strings.ToLower(filepath.Base(childArgs[0]))
		if first == "agy" || first == "agy.exe" {
			childArgs = childArgs[1:]
		}
	}
	return port, noFooter, false, childArgs, nil
}

func runWrap(childArgs []string, opts wrapOptions) error {
	stdin := opts.Stdin
	if stdin == nil {
		stdin = os.Stdin
	}
	stdout := opts.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stderr := opts.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}

	port := opts.Port
	if port <= 0 {
		port = DefaultListenPort
	}

	// 1. Locate the real `agy` binary while guarding against recursion back into `agy-connect`.
	agyBin := opts.BinaryPath
	if agyBin == "" {
		selfPath := opts.SelfPath
		if selfPath == "" {
			selfPath, _ = os.Executable()
		}
		var err error
		agyBin, err = findRealAgyBinary(opts.PathEnv, opts.HomeDir, selfPath)
		if err != nil {
			return err
		}
	}

	// 2. Non-blocking local proxy health check (warns softly if stopped, still runs agy).
	fetchHealth := opts.FetchHealthFn
	if fetchHealth == nil {
		fetchHealth = func(p int) (*HealthResponse, error) {
			return fetchLocalHealthWithTimeout(p, 400*time.Millisecond)
		}
	}
	fetchUsage := opts.FetchUsageFn
	if fetchUsage == nil {
		fetchUsage = func(ctx context.Context, p int) (*LocalUsageResponse, error) {
			return FetchUsageSnapshot(ctx, FetchUsageOptions{
				Port:      p,
				LocalOnly: true,
				Timeout:   400 * time.Millisecond,
				HomeDir:   opts.HomeDir,
			})
		}
	}

	proxyHealthy := false
	if h, hErr := fetchHealth(port); hErr == nil && h != nil && h.Status == "ok" {
		proxyHealthy = true
	} else {
		fmt.Fprintf(stderr, "[agy-connect] Note: local proxy at 127.0.0.1:%d is not running (run 'agy-connect serve' or 'agy-connect login').\n", port)
	}

	// 3. Snapshot pre-call local usage counters.
	var preSnap *LocalUsageResponse
	if proxyHealthy {
		preCtx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
		preSnap, _ = fetchUsage(preCtx, port)
		cancel()
	}

	// 4. Execute real `agy` with stdin/stdout/stderr directly inherited and gateway.env + attribution overlayed.
	cmd := exec.Command(agyBin, childArgs...)
	baseEnv := opts.BaseEnv
	if baseEnv == nil {
		baseEnv = os.Environ()
	}
	cmd.Env = buildWrapEnv(baseEnv, opts.HomeDir, opts.WorkDir, opts.NoAttribution)
	cmd.Stdin = stdin
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt)
	doneSig := make(chan struct{})
	go func() {
		for {
			select {
			case <-sigCh:
			case <-doneSig:
				return
			}
		}
	}()

	runErr := cmd.Run()
	signal.Stop(sigCh)
	close(doneSig)

	exitCode := 0
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return fmt.Errorf("execute %s: %w", agyBin, runErr)
		}
	}

	// 5. Post-call dim 1-line footer on stderr (ONLY if stderr is a TTY and footer is enabled).
	stderrIsTTY := false
	if opts.StderrIsTTY != nil {
		stderrIsTTY = *opts.StderrIsTTY
	} else if f, ok := stderr.(*os.File); ok {
		stderrIsTTY = isTerminalFile(f)
	}

	footerEnv := os.Getenv("AGY_USAGE_FOOTER")
	if opts.FooterEnvVal != nil {
		footerEnv = *opts.FooterEnvVal
	}

	if proxyHealthy && !opts.NoFooter && stderrIsTTY && strings.TrimSpace(footerEnv) != "0" {
		postCtx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
		postSnap, postErr := fetchUsage(postCtx, port)
		cancel()
		if postErr == nil && postSnap != nil {
			if footer := formatWrapFooter(preSnap, postSnap, !opts.NoColor); footer != "" {
				fmt.Fprintln(stderr, footer)
			}
		}
	}

	if exitCode != 0 {
		return &ExitCodeError{Code: exitCode}
	}
	return nil
}

func fetchLocalHealthWithTimeout(port int, timeout time.Duration) (*HealthResponse, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	client := newLocalFastHTTPClient(timeout)
	healthURL := fmt.Sprintf("http://127.0.0.1:%d/_agy_connect/health", port)
	var h HealthResponse
	if err := getJSON(ctx, client, healthURL, &h); err != nil {
		return nil, err
	}
	return &h, nil
}

func newLocalFastHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout}
}

// buildWrapEnv starts from parentEnv, overlays unset variables from ~/.config/antigravity/gateway.env,
// and injects AGY_REPO_SLUG / AGY_TEAM_ID / X-AGY-Repo / X-AGY-Team-Id / X-AGY-Workflow / per-invocation
// X-AGY-Conversation-Id (`agy-wrap-<uuid>`) so wrapped `agy` CLI invocations emit Layer 2 OTLP + attribution.
// When noAttribution is true, `.agy-project` is not read and workspace attribution headers are omitted,
// while an explicit AGY_TEAM_ID is still forwarded as X-AGY-Team-Id in AGY_LLM_GATEWAY_HEADERS.
func buildWrapEnv(parentEnv []string, homeDir string, workDir string, noAttribution bool) []string {
	type envEntry struct {
		key string
		val string
	}
	var entries []envEntry
	indexByNormKey := make(map[string]int, len(parentEnv)+16)
	normKey := func(k string) string {
		if runtime.GOOS == "windows" {
			return strings.ToUpper(k)
		}
		return k
	}
	setEntry := func(k, v string) {
		nk := normKey(k)
		if idx, exists := indexByNormKey[nk]; exists {
			entries[idx].val = v
			return
		}
		indexByNormKey[nk] = len(entries)
		entries = append(entries, envEntry{key: k, val: v})
	}
	getEntry := func(k string) (string, bool) {
		if idx, exists := indexByNormKey[normKey(k)]; exists {
			return entries[idx].val, true
		}
		return "", false
	}
	setIfUnset := func(k, v string) {
		if strings.TrimSpace(v) == "" {
			return
		}
		if existing, exists := getEntry(k); exists && strings.TrimSpace(existing) != "" {
			return
		}
		setEntry(k, v)
	}

	for _, kv := range parentEnv {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		setEntry(kv[:eq], kv[eq+1:])
	}

	// 1. Overlay parsed ~/.config/antigravity/gateway.env entries when unset in parent env.
	if strings.TrimSpace(homeDir) != "" {
		envPath := NewConfigManager(homeDir).GatewayEnvPath()
		if raw, err := os.ReadFile(envPath); err == nil {
			parsed := parseShellExports(string(raw))
			keys := make([]string, 0, len(parsed))
			for k := range parsed {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				setIfUnset(k, parsed[k])
			}
		}
	}

	// 2. Inject attribution env vars and merge X-AGY-* headers + per-invocation X-AGY-Conversation-Id.
	// When noAttribution is true, `.agy-project` is skipped; only an explicit AGY_TEAM_ID
	// (preferring parentEnv/BaseEnv, then os.Getenv) is forwarded as X-AGY-Team-Id.
	attrs := ResolveAttributionHeaders(workDir, !noAttribution)
	if parentTeam, ok := getEntry("AGY_TEAM_ID"); ok {
		if clean := SanitizeTeamID(parentTeam); clean != "" {
			attrs[AttributionTeamHeader] = clean
		} else if noAttribution {
			delete(attrs, AttributionTeamHeader)
		}
	}
	if !noAttribution {
		// Respect parent env overrides when BaseEnv was injected in tests.
		if parentRepo, ok := getEntry("AGY_REPO_SLUG"); ok {
			if clean := SanitizeRepoSlug(parentRepo); clean != "" {
				attrs[AttributionRepoHeader] = clean
			}
		}
		if parentProj, ok := getEntry("AGY_PROJECT_TAG"); ok {
			if clean := SanitizeProjectTag(parentProj); clean != "" {
				attrs[AttributionProjectHeader] = clean
			}
		}
		if parentWF, ok := getEntry("AGY_WORKFLOW_TYPE"); ok {
			if clean := strings.ToLower(strings.TrimSpace(parentWF)); clean != "" {
				if _, allowed := allowedWorkflowTypes[clean]; allowed {
					attrs[AttributionWorkflowHeader] = clean
				}
			}
		}
		if parentSurf, ok := getEntry("AGY_CLIENT_SURFACE"); ok {
			if clean := strings.ToLower(strings.TrimSpace(parentSurf)); clean != "" && clientSurfaceRE.MatchString(clean) {
				attrs[AttributionClientSurfaceHeader] = clean
			}
		}

		convID := "agy-wrap-" + generateUUIDv4()
		if existingConv, ok := getEntry("AGY_CONVERSATION_ID"); ok && strings.TrimSpace(existingConv) != "" {
			convID = strings.TrimSpace(existingConv)
		}
		attrs[AttributionConversationHeader] = convID

		setIfUnset("AGY_REPO_SLUG", attrs[AttributionRepoHeader])
		setIfUnset("AGY_PROJECT_TAG", attrs[AttributionProjectHeader])
		setIfUnset("AGY_WORKFLOW_TYPE", attrs[AttributionWorkflowHeader])
		setIfUnset("AGY_CLIENT_SURFACE", attrs[AttributionClientSurfaceHeader])
		setIfUnset("AGY_CONVERSATION_ID", convID)
	}
	setIfUnset("AGY_TEAM_ID", attrs[AttributionTeamHeader])

	if len(attrs) > 0 {
		if gwHdrs, ok := getEntry("AGY_LLM_GATEWAY_HEADERS"); ok && strings.TrimSpace(gwHdrs) != "" {
			setEntry("AGY_LLM_GATEWAY_HEADERS", mergeGatewayHeaders(gwHdrs, attrs))
		}
		if !noAttribution {
			if otlpHdrs, ok := getEntry("ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"); ok && strings.TrimSpace(otlpHdrs) != "" {
				setEntry("ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS", mergeOTLPHeaders(otlpHdrs, attrs))
			} else if ep, ok := getEntry("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT"); ok && strings.TrimSpace(ep) != "" {
				setEntry("ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS", mergeOTLPHeaders("", attrs))
			}
			if stdOtlpHdrs, ok := getEntry("OTEL_EXPORTER_OTLP_HEADERS"); ok && strings.TrimSpace(stdOtlpHdrs) != "" {
				setEntry("OTEL_EXPORTER_OTLP_HEADERS", mergeOTLPHeaders(stdOtlpHdrs, attrs))
			} else if ep, ok := getEntry("OTEL_EXPORTER_OTLP_ENDPOINT"); ok && strings.TrimSpace(ep) != "" {
				setEntry("OTEL_EXPORTER_OTLP_HEADERS", mergeOTLPHeaders("", attrs))
			}
		}
	}

	out := make([]string, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.key+"="+e.val)
	}
	return out
}

func generateUUIDv4() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40 // version 4
	b[8] = (b[8] & 0x3f) | 0x80 // variant RFC 4122
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func sortedHeaderKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k, v := range m {
		if strings.TrimSpace(k) != "" && strings.TrimSpace(v) != "" {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	return keys
}

func mergeGatewayHeaders(existing string, additions map[string]string) string {
	trimmed := strings.TrimSpace(existing)
	if strings.HasPrefix(trimmed, "{") {
		var obj map[string]string
		if err := json.Unmarshal([]byte(trimmed), &obj); err == nil && obj != nil {
			lowerSeen := make(map[string]bool, len(obj))
			for k := range obj {
				lowerSeen[strings.ToLower(strings.TrimSpace(k))] = true
			}
			for _, k := range sortedHeaderKeys(additions) {
				if !lowerSeen[strings.ToLower(k)] {
					obj[k] = additions[k]
				}
			}
			if encoded, mErr := json.Marshal(obj); mErr == nil {
				return string(encoded)
			}
		}
	}

	var parts []string
	lowerSeen := map[string]bool{}
	if trimmed != "" {
		for _, item := range strings.Split(trimmed, ",") {
			p := strings.TrimSpace(item)
			if p == "" {
				continue
			}
			parts = append(parts, p)
			if colon := strings.IndexByte(p, ':'); colon > 0 {
				lowerSeen[strings.ToLower(strings.TrimSpace(p[:colon]))] = true
			}
		}
	}
	for _, k := range sortedHeaderKeys(additions) {
		if !lowerSeen[strings.ToLower(k)] {
			parts = append(parts, k+":"+additions[k])
		}
	}
	return strings.Join(parts, ",")
}

func mergeOTLPHeaders(existing string, additions map[string]string) string {
	trimmed := strings.TrimSpace(existing)
	var parts []string
	lowerSeen := map[string]bool{}
	if trimmed != "" {
		for _, item := range strings.Split(trimmed, ",") {
			p := strings.TrimSpace(item)
			if p == "" {
				continue
			}
			parts = append(parts, p)
			if eq := strings.IndexByte(p, '='); eq > 0 {
				lowerSeen[strings.ToLower(strings.TrimSpace(p[:eq]))] = true
			}
		}
	}
	for _, k := range sortedHeaderKeys(additions) {
		if !lowerSeen[strings.ToLower(k)] {
			parts = append(parts, k+"="+additions[k])
		}
	}
	return strings.Join(parts, ",")
}

// findRealAgyBinary locates the real `agy` CLI binary on PATH (and fallback directories),
// skipping any symlink or wrapper script that resolves back to `agy-connect` to avoid recursion.
func findRealAgyBinary(pathEnv, homeDir, selfPath string) (string, error) {
	resolvedSelf := ""
	var selfInfo os.FileInfo
	if strings.TrimSpace(selfPath) != "" {
		if eval, err := filepath.EvalSymlinks(selfPath); err == nil {
			resolvedSelf = filepath.Clean(eval)
		} else {
			resolvedSelf = filepath.Clean(selfPath)
		}
		selfInfo, _ = os.Stat(resolvedSelf)
	}

	var candidates []string
	names := []string{"agy"}
	if runtime.GOOS == "windows" {
		names = []string{"agy.exe", "agy.cmd", "agy.bat", "agy"}
	}

	for _, dir := range filepath.SplitList(pathEnv) {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		for _, name := range names {
			candidates = append(candidates, filepath.Join(dir, name))
		}
	}

	if homeDir != "" {
		for _, name := range names {
			candidates = append(candidates,
				filepath.Join(homeDir, ".local", "bin", name),
				filepath.Join(homeDir, ".antigravity", "bin", name),
			)
		}
	}
	if runtime.GOOS != "windows" {
		candidates = append(candidates, "/usr/local/bin/agy")
	}

	seen := make(map[string]struct{}, len(candidates))
	skippedSelfOrWrapper := false
	for _, cand := range candidates {
		cleanCand := filepath.Clean(cand)
		if _, dup := seen[cleanCand]; dup {
			continue
		}
		seen[cleanCand] = struct{}{}

		info, err := os.Stat(cleanCand)
		if err != nil || info.IsDir() {
			continue
		}
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
			continue
		}

		// Guard 1: reject symlink or copy pointing directly to `agy-connect`.
		resolvedCand := cleanCand
		if eval, evalErr := filepath.EvalSymlinks(cleanCand); evalErr == nil {
			resolvedCand = filepath.Clean(eval)
		}
		if resolvedSelf != "" && resolvedCand == resolvedSelf {
			skippedSelfOrWrapper = true
			continue
		}
		if selfInfo != nil {
			if candInfo, statErr := os.Stat(resolvedCand); statErr == nil && os.SameFile(selfInfo, candInfo) {
				skippedSelfOrWrapper = true
				continue
			}
		}
		baseResolved := strings.ToLower(filepath.Base(resolvedCand))
		if baseResolved == "agy-connect" || baseResolved == "agy-connect.exe" {
			skippedSelfOrWrapper = true
			continue
		}

		// Guard 2: reject tiny wrapper scripts that invoke `agy-connect wrap`.
		if isAgyConnectWrapperScript(resolvedCand, info.Size()) {
			skippedSelfOrWrapper = true
			continue
		}

		return cleanCand, nil
	}

	if skippedSelfOrWrapper {
		return "", errors.New("could not find real 'agy' CLI binary on PATH (only agy-connect wrapper/symlink was found; recursion prevented)")
	}
	return "", errors.New("could not find 'agy' CLI binary on PATH")
}

func isAgyConnectWrapperScript(path string, size int64) bool {
	if size <= 0 || size > 4096 {
		return false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	// Quick binary check: skip ELF / Mach-O / PE / NUL-bearing binaries.
	if strings.IndexByte(string(raw), 0) >= 0 {
		return false
	}
	text := strings.ToLower(string(raw))
	return strings.Contains(text, "agy-connect") && strings.Contains(text, "wrap")
}

// formatWrapFooter builds the concise 1-line post-command usage footer written to stderr.
func formatWrapFooter(pre, post *LocalUsageResponse, useColor bool) string {
	if post == nil {
		return ""
	}
	var preReqs int64
	var preTotal, preIn, preCached int64
	var preSpend float64
	if pre != nil {
		preReqs = pre.LocalSession.RequestCount
		preTotal = pre.LocalSession.TotalTokens
		preIn = pre.LocalSession.InputTokens
		preCached = pre.LocalSession.CachedInputTokens
		preSpend = pre.LocalSession.EstimatedSpendUsd
	}

	deltaReqs := post.LocalSession.RequestCount - preReqs
	mtdSegment := formatCompactMTDSegment(post)

	var line string
	if deltaReqs > 0 {
		deltaTotal := post.LocalSession.TotalTokens - preTotal
		deltaIn := post.LocalSession.InputTokens - preIn
		deltaCached := post.LocalSession.CachedInputTokens - preCached
		deltaCost := post.LocalSession.EstimatedSpendUsd - preSpend
		if deltaCost < 0 {
			deltaCost = 0
		}

		model := shortModelName(post.LocalSession.LastModel)
		tps := post.LocalSession.LiveTokensPerSec
		action := strings.ToLower(strings.TrimSpace(post.LocalSession.LastBudgetAction))
		var latestCall *LocalCallRecord

		// Prefer exact aggregation of the new call records when present in the ring buffer.
		take := int(deltaReqs)
		if take > len(post.LocalSession.RecentCalls) {
			take = len(post.LocalSession.RecentCalls)
		}
		if take > 0 && take == int(deltaReqs) {
			var sumTok, sumIn, sumCached int64
			var sumCost float64
			for i := 0; i < take; i++ {
				c := post.LocalSession.RecentCalls[i]
				sumTok += c.TotalTokens
				sumIn += c.InputTokens
				sumCached += c.CachedInputTokens
				sumCost += c.EstimatedCostUsd
			}
			deltaTotal = sumTok
			deltaIn = sumIn
			deltaCached = sumCached
			deltaCost = sumCost
			latestCall = &post.LocalSession.RecentCalls[0]
			if latestCall.ServedModel != "" {
				model = shortModelName(latestCall.ServedModel)
			}
			if latestCall.TokensPerSec > 0 {
				tps = latestCall.TokensPerSec
			}
			if latestCall.BudgetAction != "" {
				action = strings.ToLower(strings.TrimSpace(latestCall.BudgetAction))
			}
		}

		var parts []string
		if model != "" && model != "-" {
			parts = append(parts, model)
		}
		isRejectedCall := action == "blocked" || action == "rate_limited" || action == "policy_blocked" ||
			(latestCall != nil && (latestCall.ErrorCode != "" || latestCall.StatusCode >= 400))
		if isRejectedCall {
			reason := ""
			if latestCall != nil {
				if strings.TrimSpace(latestCall.BlockReasonLabel) != "" {
					reason = strings.TrimSpace(latestCall.BlockReasonLabel)
				} else {
					_, lbl, _ := formatBlockReason(
						latestCall.ErrorCode,
						latestCall.BlockCategory,
						latestCall.TriggeredScope,
						latestCall.StatusCode,
						action,
						latestCall.RetryAfterSec,
					)
					reason = lbl
				}
			} else if strings.TrimSpace(post.LocalSession.LastBlockReasonLabel) != "" {
				reason = strings.TrimSpace(post.LocalSession.LastBlockReasonLabel)
			} else {
				_, lbl, _ := formatBlockReason(
					post.LocalSession.LastErrorCode,
					post.LocalSession.LastBlockCategory,
					post.LocalSession.LastTriggeredScope,
					0,
					action,
					post.LocalSession.LastRetryAfterSec,
				)
				reason = lbl
			}
			parts = append(parts, reason)
		} else if action == "downgraded" {
			parts = append(parts, "DOWNGRADED")
		}
		if deltaTotal > 0 {
			tokPart := fmt.Sprintf("%s tok", formatCompactTokens(deltaTotal))
			if deltaIn+deltaCached > 0 {
				cachePct := float64(deltaCached) / float64(deltaIn+deltaCached) * 100
				tokPart += fmt.Sprintf(" (%.0f%% cache)", cachePct)
			}
			parts = append(parts, tokPart)
		}
		if deltaCost > 0 {
			parts = append(parts, formatCompactUSD(deltaCost))
		}
		if tps > 0 {
			parts = append(parts, fmt.Sprintf("%.0f tok/s", tps))
		}

		left := "[agy] " + strings.Join(parts, " · ")
		if mtdSegment != "" {
			line = fmt.Sprintf("%s | %s · Run 'agy-connect usage'", left, mtdSegment)
		} else {
			line = fmt.Sprintf("%s · Run 'agy-connect usage'", left)
		}
	} else if mtdSegment != "" {
		line = fmt.Sprintf("[agy] %s · Run 'agy-connect usage'", mtdSegment)
	} else {
		return ""
	}

	if useColor {
		return "\x1b[2m" + line + "\x1b[0m"
	}
	return line
}

func formatCompactMTDSegment(snap *LocalUsageResponse) string {
	info := resolveHeadlineBudgetInfo(snap, time.Now().UTC())
	if !info.hasSpend {
		return ""
	}
	if info.isDaily {
		if info.capped {
			if info.spend == 0 && info.pct == 0 {
				return fmt.Sprintf("Today %s/%s", formatCompactUSD(info.spend), formatCompactCapUSD(info.limit))
			}
			return fmt.Sprintf("Today %s/%s (%s)", formatCompactUSD(info.spend), formatCompactCapUSD(info.limit), formatCompactPct(info.pct))
		}
		return fmt.Sprintf("Today %s", formatCompactUSD(info.spend))
	}
	if info.capped {
		return fmt.Sprintf("MTD %s/%s (%.1f%%)", formatCompactUSD(info.spend), formatCompactCapUSD(info.limit), info.pct)
	}
	return fmt.Sprintf("MTD %s (uncapped)", formatCompactUSD(info.spend))
}

// cmdShellInit prints copy-ready, opt-in shell wrapper & optional prompt snippets.
func cmdShellInit(args []string) error {
	shellName, withPrompt, showHelp, err := parseShellInitArgs(args)
	if err != nil {
		return err
	}
	if showHelp {
		printShellInitHelp(os.Stdout)
		return nil
	}
	snippet, err := renderShellInit(shellName, withPrompt)
	if err != nil {
		return err
	}
	_, err = io.WriteString(os.Stdout, snippet)
	return err
}

func printShellInitHelp(w io.Writer) {
	fmt.Fprint(w, `Usage:
  agy-connect shell-init <zsh|bash|powershell> [--with-prompt]

Prints an opt-in shell snippet defining an 'agy' function that wraps the real 'agy' CLI
via 'agy-connect wrap -- "$@"' (plus an optional prompt segment with --with-prompt).

Examples:
  eval "$(agy-connect shell-init zsh)"
  eval "$(agy-connect shell-init bash --with-prompt)"
  agy-connect shell-init powershell | Invoke-Expression
`)
}

func parseShellInitArgs(args []string) (shellName string, withPrompt bool, showHelp bool, err error) {
	for _, tok := range args {
		switch tok {
		case "-h", "--help":
			return "", false, true, nil
		case "--with-prompt", "-with-prompt":
			withPrompt = true
		default:
			if strings.HasPrefix(tok, "-") {
				return "", false, false, fmt.Errorf("unknown flag %q for shell-init", tok)
			}
			if shellName != "" {
				return "", false, false, fmt.Errorf("unexpected extra argument %q", tok)
			}
			shellName = strings.ToLower(strings.TrimSpace(tok))
		}
	}
	if shellName == "" {
		return "", false, false, errors.New("shell argument required: expected zsh, bash, or powershell")
	}
	return shellName, withPrompt, false, nil
}

func renderShellInit(shellName string, withPrompt bool) (string, error) {
	switch strings.ToLower(strings.TrimSpace(shellName)) {
	case "zsh":
		var b strings.Builder
		b.WriteString("# Antigravity Connect opt-in CLI usage wrapper (disable footer: AGY_USAGE_FOOTER=0)\n")
		b.WriteString("agy() {\n")
		b.WriteString("  agy-connect wrap -- \"$@\"\n")
		b.WriteString("}\n")
		if withPrompt {
			b.WriteString("\n# Optional Antigravity usage prompt segment\n")
			b.WriteString("setopt prompt_subst\n")
			b.WriteString("_agy_usage_prompt() {\n")
			b.WriteString("  local seg\n")
			b.WriteString("  seg=\"$(agy-connect usage --prompt 2>/dev/null)\"\n")
			b.WriteString("  [ -n \"$seg\" ] && printf '[%s] ' \"$seg\"\n")
			b.WriteString("}\n")
			b.WriteString("RPROMPT='$(_agy_usage_prompt)'\"${RPROMPT}\"\n")
		}
		return b.String(), nil

	case "bash":
		var b strings.Builder
		b.WriteString("# Antigravity Connect opt-in CLI usage wrapper (disable footer: AGY_USAGE_FOOTER=0)\n")
		b.WriteString("agy() {\n")
		b.WriteString("  agy-connect wrap -- \"$@\"\n")
		b.WriteString("}\n")
		if withPrompt {
			b.WriteString("\n# Optional Antigravity usage prompt segment\n")
			b.WriteString("_agy_usage_prompt() {\n")
			b.WriteString("  local seg\n")
			b.WriteString("  seg=\"$(agy-connect usage --prompt 2>/dev/null)\"\n")
			b.WriteString("  [ -n \"$seg\" ] && printf '[%s] ' \"$seg\"\n")
			b.WriteString("}\n")
			b.WriteString("PS1='$(_agy_usage_prompt)'\"${PS1}\"\n")
		}
		return b.String(), nil

	case "powershell", "pwsh":
		var b strings.Builder
		b.WriteString("# Antigravity Connect opt-in CLI usage wrapper (disable footer: $env:AGY_USAGE_FOOTER = '0')\n")
		b.WriteString("function agy {\n")
		b.WriteString("  & agy-connect wrap -- @args\n")
		b.WriteString("}\n")
		if withPrompt {
			b.WriteString("\n# Optional Antigravity usage prompt segment\n")
			b.WriteString("if (Test-Path Function:\\prompt) {\n")
			b.WriteString("  $function:_agy_orig_prompt = $function:prompt\n")
			b.WriteString("}\n")
			b.WriteString("function prompt {\n")
			b.WriteString("  $seg = (& agy-connect usage --prompt 2>$null)\n")
			b.WriteString("  $prefix = if ($seg) { \"[$seg] \" } else { '' }\n")
			b.WriteString("  if (Test-Path Function:\\_agy_orig_prompt) {\n")
			b.WriteString("    return $prefix + (& _agy_orig_prompt)\n")
			b.WriteString("  }\n")
			b.WriteString("  return \"${prefix}PS $($executionContext.SessionState.Path.CurrentLocation)> \"\n")
			b.WriteString("}\n")
		}
		return b.String(), nil

	default:
		return "", fmt.Errorf("unsupported shell %q (expected zsh, bash, or powershell)", shellName)
	}
}
