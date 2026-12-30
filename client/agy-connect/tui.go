package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"os/signal"
	"sort"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

type usagePeriod string

const (
	periodToday usagePeriod = "today"
	periodMonth usagePeriod = "month"
	period14d   usagePeriod = "14d"
)

func parseUsagePeriod(raw string) (usagePeriod, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "today", "day", "daily":
		return periodToday, nil
	case "month", "mtd", "monthly":
		return periodMonth, nil
	case "14d", "rolling14d", "14days", "total":
		return period14d, nil
	default:
		return "", fmt.Errorf("invalid --period %q (expected today, month, or 14d)", raw)
	}
}

func (p usagePeriod) label() string {
	switch p {
	case periodMonth:
		return "Month"
	case period14d:
		return "14d"
	default:
		return "Today"
	}
}

func (p usagePeriod) next() usagePeriod {
	switch p {
	case periodToday:
		return periodMonth
	case periodMonth:
		return period14d
	default:
		return periodToday
	}
}

func (p usagePeriod) prev() usagePeriod {
	switch p {
	case periodToday:
		return period14d
	case periodMonth:
		return periodToday
	default:
		return periodMonth
	}
}

type ansiPalette struct {
	enabled bool
}

func (a ansiPalette) code(seq string) string {
	if !a.enabled {
		return ""
	}
	return seq
}

func (a ansiPalette) reset() string      { return a.code("\x1b[0m") }
func (a ansiPalette) bold() string       { return a.code("\x1b[1m") }
func (a ansiPalette) dim() string        { return a.code("\x1b[2m") }
func (a ansiPalette) underline() string  { return a.code("\x1b[4m") }
func (a ansiPalette) border() string     { return a.code("\x1b[38;5;240m") }
func (a ansiPalette) muted() string      { return a.code("\x1b[38;5;245m") }
func (a ansiPalette) bright() string     { return a.code("\x1b[97m") }
func (a ansiPalette) blue() string       { return a.code("\x1b[38;5;39m") }
func (a ansiPalette) emerald() string    { return a.code("\x1b[38;5;42m") }
func (a ansiPalette) violet() string     { return a.code("\x1b[38;5;141m") }
func (a ansiPalette) coral() string      { return a.code("\x1b[38;5;209m") }
func (a ansiPalette) amber() string      { return a.code("\x1b[38;5;214m") }
func (a ansiPalette) red() string        { return a.code("\x1b[38;5;203m") }
func (a ansiPalette) cyan() string       { return a.code("\x1b[38;5;45m") }

func (a ansiPalette) wrap(color, text string) string {
	if !a.enabled || color == "" {
		return text
	}
	return color + text + "\x1b[0m"
}

type tuiRenderState struct {
	Width      int
	Height     int
	Period     usagePeriod
	Compact    bool
	NoColor    bool
	Port       int
	GatewayURL string
	StatusNote string
	Now        time.Time
}

type tuiKeyEvent int

const (
	keyNone tuiKeyEvent = iota
	keyQuit
	keyPrevPeriod
	keyNextPeriod
	keyPeriodToday
	keyPeriodMonth
	keyPeriod14d
	keyRefresh
	keyToggleCompact
)

func cmdUsage(args []string) error {
	fs := flag.NewFlagSet("usage", flag.ContinueOnError)
	once := fs.Bool("once", false, "Print a formatted static usage summary and exit")
	asJSON := fs.Bool("json", false, "Output raw usage snapshot JSON")
	promptMode := fs.Bool("prompt", false, "Output a compact 1-line shell prompt segment and exit")
	watch := fs.Bool("watch", false, "Run the live interactive terminal UI")
	periodStr := fs.String("period", "today", "Usage window period: today, month, or 14d")
	portFlag := fs.Int("port", 0, "Local loopback proxy port override")
	refreshSec := fs.Int("refresh", 5, "Live TUI refresh interval in seconds")
	noColor := fs.Bool("no-color", false, "Disable ANSI terminal colors")
	compact := fs.Bool("compact", false, "Start TUI in compact layout")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if *portFlag < 0 || *portFlag > 65535 {
		return fmt.Errorf("--port must be between 1 and 65535 (got %d)", *portFlag)
	}
	if *refreshSec < 1 {
		return fmt.Errorf("--refresh must be >= 1 second (got %d)", *refreshSec)
	}
	period, err := parseUsagePeriod(*periodStr)
	if err != nil {
		return err
	}

	disableColor := *noColor || strings.TrimSpace(os.Getenv("NO_COLOR")) != ""

	// 1. Ultra-fast --prompt mode: strictly non-blocking local lookup, silent empty output if unenrolled/stopped.
	if *promptMode {
		ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
		defer cancel()
		snap, fetchErr := FetchUsageSnapshot(ctx, FetchUsageOptions{
			Port:      *portFlag,
			LocalOnly: true,
			Timeout:   200 * time.Millisecond,
		})
		if fetchErr != nil || snap == nil {
			return nil
		}
		if line := formatPromptString(snap); line != "" {
			fmt.Println(line)
		}
		return nil
	}

	// Resolve optional metadata (port + gateway URL) for footer display.
	resolvedPort := *portFlag
	gatewayURL := ""
	if store, sErr := DefaultSecretStore(); sErr == nil && store != nil {
		if creds, lErr := store.Load(); lErr == nil && creds != nil {
			if resolvedPort == 0 && creds.Port > 0 {
				resolvedPort = creds.Port
			}
			gatewayURL = creds.GatewayURL
		}
	}
	if resolvedPort == 0 {
		resolvedPort = DefaultListenPort
	}

	// 2. --json mode
	if *asJSON {
		snap, fetchErr := FetchUsageSnapshot(context.Background(), FetchUsageOptions{
			Port:    *portFlag,
			Refresh: false,
			Details: true,
		})
		if fetchErr != nil {
			if errors.Is(fetchErr, ErrCredentialsNotFound) {
				return errors.New("not logged in; run `agy-connect login --control-plane <URL>` first")
			}
			return fetchErr
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(snap)
	}

	// 3. --once mode (or auto-fallback when stdout is not a TTY and --watch was not requested)
	stdoutTTY := isTerminalFile(os.Stdout)
	if *once || (!*watch && !stdoutTTY) {
		snap, fetchErr := FetchUsageSnapshot(context.Background(), FetchUsageOptions{
			Port:    *portFlag,
			Refresh: false,
			Details: true,
		})
		if fetchErr != nil {
			if errors.Is(fetchErr, ErrCredentialsNotFound) {
				return errors.New("not logged in; run `agy-connect login --control-plane <URL>` first")
			}
			return fetchErr
		}
		report := renderOnceReport(snap, tuiRenderState{
			Width:      88,
			Period:     period,
			Compact:    *compact,
			NoColor:    disableColor || !stdoutTTY,
			Port:       resolvedPort,
			GatewayURL: gatewayURL,
			Now:        time.Now().UTC(),
		})
		_, err := io.WriteString(os.Stdout, report)
		return err
	}

	// 4. Interactive full-screen TUI
	return runInteractiveTUI(interactiveTUIOptions{
		Port:       *portFlag,
		DisplayPort: resolvedPort,
		GatewayURL: gatewayURL,
		Period:     period,
		Compact:    *compact,
		NoColor:    disableColor,
		RefreshSec: *refreshSec,
	})
}

type interactiveTUIOptions struct {
	Port        int
	DisplayPort int
	GatewayURL  string
	Period      usagePeriod
	Compact     bool
	NoColor     bool
	RefreshSec  int
}

func runInteractiveTUI(opts interactiveTUIOptions) error {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Initial snapshot fetch before taking over alternate screen so auth errors print cleanly.
	snap, err := FetchUsageSnapshot(ctx, FetchUsageOptions{
		Port:    opts.Port,
		Refresh: false,
		Details: true,
	})
	if err != nil {
		if errors.Is(err, ErrCredentialsNotFound) {
			return errors.New("not logged in; run `agy-connect login --control-plane <URL>` first")
		}
		return err
	}

	restoreTTY, _ := enableRawMode(os.Stdin, os.Stdout)
	defer restoreTTY()

	// Enter alternate screen buffer and hide cursor; restore unconditionally on exit.
	_, _ = io.WriteString(os.Stdout, "\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H")
	defer func() {
		_, _ = io.WriteString(os.Stdout, "\x1b[0m\x1b[?25h\x1b[?1049l")
	}()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	resizeCh := make(chan os.Signal, 2)
	stopResize := watchTerminalResize(resizeCh)
	defer stopResize()

	keyCh := make(chan tuiKeyEvent, 16)
	go readKeysLoop(os.Stdin, keyCh)

	state := tuiRenderState{
		Period:     opts.Period,
		Compact:    opts.Compact,
		NoColor:    opts.NoColor,
		Port:       opts.DisplayPort,
		GatewayURL: opts.GatewayURL,
	}

	redraw := func() {
		cols, rows := getTerminalSize(os.Stdout)
		state.Width = cols
		state.Height = rows
		state.Now = time.Now().UTC()
		frame := renderDashboardFrame(snap, state)
		_, _ = io.WriteString(os.Stdout, "\x1b[H\x1b[2J"+frame)
	}

	redraw()

	ticker := time.NewTicker(time.Duration(opts.RefreshSec) * time.Second)
	defer ticker.Stop()
	lastDirectFetch := time.Now()

	for {
		select {
		case <-sigCh:
			return nil
		case <-resizeCh:
			redraw()
		case <-ticker.C:
			allowDirect := time.Since(lastDirectFetch) >= defaultDetailPollInterval
			if updated, fetchErr := FetchUsageSnapshot(ctx, FetchUsageOptions{
				Port:      opts.Port,
				Refresh:   false,
				Details:   true,
				LocalOnly: !allowDirect,
				Timeout:   3 * time.Second,
			}); fetchErr == nil && updated != nil {
				snap = updated
				state.StatusNote = ""
				if allowDirect {
					lastDirectFetch = time.Now()
				}
			} else if allowDirect && fetchErr != nil {
				state.StatusNote = "refresh error"
			}
			redraw()
		case ev, ok := <-keyCh:
			if !ok || ev == keyQuit {
				return nil
			}
			switch ev {
			case keyPrevPeriod:
				state.Period = state.Period.prev()
				state.StatusNote = ""
				redraw()
			case keyNextPeriod:
				state.Period = state.Period.next()
				state.StatusNote = ""
				redraw()
			case keyPeriodToday:
				state.Period = periodToday
				state.StatusNote = ""
				redraw()
			case keyPeriodMonth:
				state.Period = periodMonth
				state.StatusNote = ""
				redraw()
			case keyPeriod14d:
				state.Period = period14d
				state.StatusNote = ""
				redraw()
			case keyToggleCompact:
				state.Compact = !state.Compact
				redraw()
			case keyRefresh:
				state.StatusNote = "syncing..."
				redraw()
				if updated, fetchErr := FetchUsageSnapshot(ctx, FetchUsageOptions{
					Port:    opts.Port,
					Refresh: true,
					Details: true,
					Timeout: 10 * time.Second,
				}); fetchErr == nil && updated != nil {
					snap = updated
					lastDirectFetch = time.Now()
					state.StatusNote = ""
				} else if fetchErr != nil {
					state.StatusNote = "sync failed"
				}
				redraw()
			}
		}
	}
}

func readKeysLoop(r io.Reader, out chan<- tuiKeyEvent) {
	buf := make([]byte, 16)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			for i := 0; i < n; i++ {
				b := buf[i]
				switch b {
				case 'q', 'Q', 0x03, 0x04: // q, Ctrl+C, Ctrl+D
					out <- keyQuit
					return
				case '1':
					out <- keyPeriodToday
				case '2':
					out <- keyPeriodMonth
				case '3':
					out <- keyPeriod14d
				case 'h', 'H':
					out <- keyPrevPeriod
				case 'l', 'L', '\t':
					out <- keyNextPeriod
				case 'r', 'R':
					out <- keyRefresh
				case 'c', 'C':
					out <- keyToggleCompact
				case 0x1b: // Escape sequence (arrow keys: ESC [ D / ESC [ C / ESC O D / ESC O C)
					if i+2 < n && (buf[i+1] == '[' || buf[i+1] == 'O') {
						switch buf[i+2] {
						case 'D':
							out <- keyPrevPeriod
						case 'C':
							out <- keyNextPeriod
						}
						i += 2
					}
				}
			}
		}
		if err != nil {
			close(out)
			return
		}
	}
}

// formatPromptString renders an ultra-compact 1-line shell prompt segment.
// Returns "" if snap is nil so shell prompts never display noise or break.
func formatPromptString(snap *LocalUsageResponse) string {
	return formatPromptStringAt(snap, time.Now().UTC())
}

func formatPromptStringAt(snap *LocalUsageResponse, now time.Time) string {
	if snap == nil {
		return ""
	}

	info := resolveHeadlineBudgetInfo(snap, now)
	cachePct, hasCache := resolveHeadlineCachePct(snap)

	switch strings.ToLower(strings.TrimSpace(info.action)) {
	case "blocked":
		if !info.sharedConstrained && info.maxPct > 0 {
			return fmt.Sprintf("AGY %.0f%% BLOCKED", info.maxPct)
		}
		if info.sharedConstrained {
			return "AGY BLOCKED"
		}
		return "AGY 100% BLOCKED"
	case "rate_limited":
		if info.retryAfterSec > 0 {
			return fmt.Sprintf("AGY RATE LIMITED (%ds)", info.retryAfterSec)
		}
		return "AGY RATE LIMITED"
	case "downgraded":
		if !info.sharedConstrained && info.maxPct > 0 {
			return fmt.Sprintf("AGY %.0f%% DOWNGRADED", info.maxPct)
		}
		return "AGY DOWNGRADED"
	}

	if info.hasSpend {
		var base string
		if info.isDaily {
			if info.capped {
				if info.maxPct >= 100 {
					return fmt.Sprintf("AGY %.0f%% BLOCKED", info.maxPct)
				}
				if info.maxPct >= 90 {
					return fmt.Sprintf("AGY %.0f%% DOWNGRADED", info.maxPct)
				}
				if info.spend == 0 && info.pct == 0 {
					base = fmt.Sprintf("AGY %s/%s today", formatCompactUSD(info.spend), formatCompactCapUSD(info.limit))
				} else {
					base = fmt.Sprintf("AGY %s/%s (%s) today", formatCompactUSD(info.spend), formatCompactCapUSD(info.limit), formatCompactPct(info.pct))
				}
			} else {
				base = fmt.Sprintf("AGY %s today", formatCompactUSD(info.spend))
			}
		} else if info.capped {
			if info.maxPct >= 100 {
				return fmt.Sprintf("AGY %.0f%% BLOCKED", info.maxPct)
			}
			if info.maxPct >= 90 {
				return fmt.Sprintf("AGY %.0f%% DOWNGRADED", info.maxPct)
			}
			base = fmt.Sprintf("AGY %s/%s %.1f%%", formatCompactUSD(info.spend), formatCompactCapUSD(info.limit), info.pct)
		} else {
			base = fmt.Sprintf("AGY %s uncapped", formatCompactUSD(info.spend))
		}
		if hasCache {
			return fmt.Sprintf("%s · %.0f%% cache", base, cachePct)
		}
		return base
	}

	if snap.LocalSession.TotalTokens > 0 {
		base := fmt.Sprintf("AGY %s tok · %s", formatCompactTokens(snap.LocalSession.TotalTokens), formatCompactUSD(snap.LocalSession.EstimatedSpendUsd))
		if hasCache {
			return fmt.Sprintf("%s · %.0f%% cache", base, cachePct)
		}
		return base
	}

	return "AGY ready"
}

type headlineBudgetInfo struct {
	spend             float64
	limit             float64
	pct               float64
	maxPct            float64
	capped            bool
	hasSpend          bool
	isDaily           bool
	action            string
	sharedConstrained bool
	retryAfterSec     int
}

func isCloudFresherThanLocalHeaders(snap *LocalUsageResponse) bool {
	if snap == nil || snap.Cloud == nil {
		return false
	}
	var cloudTS time.Time
	hasCloudTS := false
	if snap.LastCloudSyncAt != nil && strings.TrimSpace(*snap.LastCloudSyncAt) != "" {
		if t, err := parseISO8601(*snap.LastCloudSyncAt); err == nil {
			cloudTS = t
			hasCloudTS = true
		}
	}
	if !hasCloudTS && strings.TrimSpace(snap.Cloud.SyncedAt) != "" {
		if t, err := parseISO8601(snap.Cloud.SyncedAt); err == nil {
			cloudTS = t
			hasCloudTS = true
		}
	}
	if !hasCloudTS {
		return false
	}

	rawLocal := ""
	if snap.LocalSession.LastHeaderAt != nil && strings.TrimSpace(*snap.LocalSession.LastHeaderAt) != "" {
		rawLocal = *snap.LocalSession.LastHeaderAt
	} else if snap.LocalSession.LastCallAt != nil && strings.TrimSpace(*snap.LocalSession.LastCallAt) != "" {
		rawLocal = *snap.LocalSession.LastCallAt
	}
	if rawLocal == "" {
		return snap.LastCloudSyncAt != nil
	}
	localTS, err := parseISO8601(rawLocal)
	if err != nil {
		return false
	}
	return cloudTS.After(localTS)
}

func isCloudFresherThanLastCall(snap *LocalUsageResponse) bool {
	if snap == nil || snap.Cloud == nil {
		return false
	}
	var cloudTS time.Time
	hasCloudTS := false
	if snap.LastCloudSyncAt != nil && strings.TrimSpace(*snap.LastCloudSyncAt) != "" {
		if t, err := parseISO8601(*snap.LastCloudSyncAt); err == nil {
			cloudTS = t
			hasCloudTS = true
		}
	}
	if !hasCloudTS && strings.TrimSpace(snap.Cloud.SyncedAt) != "" {
		if t, err := parseISO8601(snap.Cloud.SyncedAt); err == nil {
			cloudTS = t
			hasCloudTS = true
		}
	}
	if !hasCloudTS {
		return false
	}
	if snap.LocalSession.LastCallAt == nil || strings.TrimSpace(*snap.LocalSession.LastCallAt) == "" {
		return snap.LastCloudSyncAt != nil
	}
	callTS, err := parseISO8601(*snap.LocalSession.LastCallAt)
	if err != nil {
		return false
	}
	return cloudTS.After(callTS)
}

func resolveHeadlineBudget(snap *LocalUsageResponse) (spend, limit, pct float64, capped, hasSpend bool, action string) {
	info := resolveHeadlineBudgetInfo(snap, time.Now().UTC())
	return info.spend, info.limit, info.pct, info.capped, info.hasSpend, info.action
}

func resolveHeadlineBudgetDetail(snap *LocalUsageResponse) (spend, limit, pct, maxPct float64, capped, hasSpend bool, action string, sharedConstrained bool) {
	info := resolveHeadlineBudgetInfo(snap, time.Now().UTC())
	return info.spend, info.limit, info.pct, info.maxPct, info.capped, info.hasSpend, info.action, info.sharedConstrained
}

func resolveHeadlineBudgetInfo(snap *LocalUsageResponse, now time.Time) headlineBudgetInfo {
	var info headlineBudgetInfo
	if snap == nil {
		return info
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}

	ls := snap.LocalSession
	cloudFresherHdr := isCloudFresherThanLocalHeaders(snap)
	cloudFresherCall := isCloudFresherThanLastCall(snap)

	// 1. Resolve personal DAILY allowance (primary quota).
	var dailySpend, dailyLimit, dailyPct float64
	var hasDaily, dailyCapped, dailyBlocked, dailyDowngraded bool

	if snap.Cloud != nil && snap.Cloud.Limits.Daily != nil {
		d := snap.Cloud.Limits.Daily
		dailySpend = d.SpendUsd
		hasDaily = true
		if lim, ok := d.EffectiveLimit(); ok {
			dailyLimit = lim
			dailyCapped = true
			dailyPct = d.UtilizationPct
			if dailyPct == 0 && lim > 0 && dailySpend > 0 {
				dailyPct = (dailySpend / lim) * 100
			}
		} else if !d.Uncapped && d.LimitUsd != nil && *d.LimitUsd <= 0 {
			// Explicit $0 daily freeze
			dailyCapped = true
			dailyPct = 100
			dailyBlocked = true
		}
		if strings.EqualFold(d.Status, "blocked") || (dailyCapped && d.HardStopPct > 0 && dailyPct >= d.HardStopPct) {
			dailyBlocked = true
		} else if strings.EqualFold(d.Status, "downgraded") || (dailyCapped && d.DowngradePct > 0 && dailyPct >= d.DowngradePct) {
			dailyDowngraded = true
		}
	}

	if !cloudFresherHdr && ls.LastHeaderDailySpendUsd != nil {
		dailySpend = *ls.LastHeaderDailySpendUsd
		hasDaily = true
		if !ls.LastHeaderDailyUncapped {
			if ls.LastHeaderDailyLimitUsd != nil && *ls.LastHeaderDailyLimitUsd > 0 {
				dailyLimit = *ls.LastHeaderDailyLimitUsd
				dailyCapped = true
			}
			if ls.LastHeaderDailyPct != nil {
				dailyPct = *ls.LastHeaderDailyPct
				if !dailyCapped && dailyPct > 0 && dailySpend > 0 {
					dailyLimit = math.Round((dailySpend/dailyPct)*100*100) / 100
					dailyCapped = true
				}
			} else if dailyCapped && dailyLimit > 0 {
				dailyPct = (dailySpend / dailyLimit) * 100
			}
		}
		if dailyCapped && dailyPct >= 100 {
			dailyBlocked = true
		} else if dailyCapped && dailyPct >= 90 {
			dailyDowngraded = true
		}
	}

	// 2. Resolve personal MONTHLY spend & optional ceiling (fallback only if daily unavailable & monthly capped).
	var monthlySpend, monthlyLimit, monthlyPct float64
	var hasMonthly, monthlyCapped, monthlyBlocked, monthlyDowngraded bool

	if snap.Cloud != nil && snap.Cloud.Limits.Monthly != nil {
		m := snap.Cloud.Limits.Monthly
		monthlySpend = m.SpendUsd
		hasMonthly = true
		if lim, ok := m.EffectiveLimit(); ok {
			monthlyLimit = lim
			monthlyCapped = true
			monthlyPct = m.UtilizationPct
			if monthlyPct == 0 && lim > 0 && monthlySpend > 0 {
				monthlyPct = (monthlySpend / lim) * 100
			}
		}
		if !m.Uncapped && (strings.EqualFold(m.Status, "blocked") || (monthlyCapped && m.HardStopPct > 0 && monthlyPct >= m.HardStopPct)) {
			monthlyBlocked = true
		} else if !m.Uncapped && (strings.EqualFold(m.Status, "downgraded") || (monthlyCapped && m.DowngradePct > 0 && monthlyPct >= m.DowngradePct)) {
			monthlyDowngraded = true
		}
	}

	if !cloudFresherHdr && ls.LastHeaderSpendUsd != nil {
		monthlySpend = *ls.LastHeaderSpendUsd
		hasMonthly = true
		cloudMonthlyUncapped := snap.Cloud != nil && snap.Cloud.Limits.Monthly != nil && snap.Cloud.Limits.Monthly.Uncapped
		if !cloudMonthlyUncapped && ls.LastHeaderLimitUsd != nil && *ls.LastHeaderLimitUsd > 0 {
			monthlyLimit = *ls.LastHeaderLimitUsd
			monthlyCapped = true
			if ls.LastHeaderPct != nil {
				monthlyPct = *ls.LastHeaderPct
			} else {
				monthlyPct = (monthlySpend / monthlyLimit) * 100
			}
			if monthlyPct >= 100 {
				monthlyBlocked = true
			} else if monthlyPct >= 90 {
				monthlyDowngraded = true
			}
		}
	}

	// 3. Choose Daily-first headline; fall back to monthly only when daily is unavailable (or uncapped)
	//    and monthly is explicitly capped (!monthly.Uncapped).
	useDaily := dailyCapped || (!monthlyCapped && hasDaily)
	if useDaily {
		info.spend = dailySpend
		info.limit = dailyLimit
		info.pct = dailyPct
		info.capped = dailyCapped
		info.hasSpend = hasDaily
		info.isDaily = true
	} else if hasMonthly {
		info.spend = monthlySpend
		info.limit = monthlyLimit
		info.pct = monthlyPct
		info.capped = monthlyCapped
		info.hasSpend = true
		info.isDaily = false
	}

	if dailyCapped && dailyPct > info.maxPct {
		info.maxPct = dailyPct
	}
	if monthlyCapped && monthlyPct > info.maxPct {
		info.maxPct = monthlyPct
	}

	// 4. Determine effective action: distinguish transient rate_limit from genuine budget block,
	//    and ignore sticky local blocked action once a fresher healthy cloud sync arrives.
	rawAction := strings.ToLower(strings.TrimSpace(ls.LastBudgetAction))
	localIsRateLimit := isRateLimitBlock(ls.LastErrorCode, ls.LastBlockCategory, rawAction)
	localIsNonBudgetPolicy := !localIsRateLimit && (rawAction == "policy_blocked" ||
		(ls.LastBlockCategory != "" && ls.LastBlockCategory != "budget"))

	transientRateLimitActive := false
	if localIsRateLimit && !cloudFresherCall {
		rlRaw := ""
		if ls.LastRateLimitedAt != nil && strings.TrimSpace(*ls.LastRateLimitedAt) != "" {
			rlRaw = *ls.LastRateLimitedAt
		} else if ls.LastCallAt != nil && strings.TrimSpace(*ls.LastCallAt) != "" {
			rlRaw = *ls.LastCallAt
		}
		if rlRaw == "" {
			transientRateLimitActive = true
		} else if rlTS, err := parseISO8601(rlRaw); err == nil {
			if now.Sub(rlTS) < transientRateLimitTTL {
				transientRateLimitActive = true
			}
		}
	}

	sharedBlocked := false
	sharedDowngraded := false
	if snap.Cloud != nil {
		if notice := resolveSharedPoolNotice(snap.Cloud); notice != nil {
			if notice.State == "blocked" {
				sharedBlocked = true
			} else if notice.State == "downgraded" {
				sharedDowngraded = true
			}
		}
	}

	cloudHealthy := snap.Cloud != nil && !dailyBlocked && !monthlyBlocked && !sharedBlocked && cloudFresherCall
	localBudgetBlocked := rawAction == "blocked" && !localIsRateLimit && !localIsNonBudgetPolicy && !cloudHealthy

	switch {
	case dailyBlocked || monthlyBlocked || localBudgetBlocked:
		info.action = "blocked"
	case sharedBlocked:
		info.action = "blocked"
		info.sharedConstrained = true
	case transientRateLimitActive:
		info.action = "rate_limited"
		info.retryAfterSec = ls.LastRetryAfterSec
	case dailyDowngraded || monthlyDowngraded || (rawAction == "downgraded" && !cloudFresherHdr):
		info.action = "downgraded"
	case sharedDowngraded:
		info.action = "downgraded"
		info.sharedConstrained = true
	}

	return info
}

func resolveHeadlineCachePct(snap *LocalUsageResponse) (float64, bool) {
	if snap == nil {
		return 0, false
	}
	if snap.Cloud != nil {
		w := snap.Cloud.Windows.Month
		if w.InputTokens+w.CachedInputTokens > 0 {
			if w.CacheHitRatePct > 0 {
				return w.CacheHitRatePct, true
			}
			return float64(w.CachedInputTokens) / float64(w.InputTokens+w.CachedInputTokens) * 100, true
		}
		wt := snap.Cloud.Windows.Today
		if wt.InputTokens+wt.CachedInputTokens > 0 {
			if wt.CacheHitRatePct > 0 {
				return wt.CacheHitRatePct, true
			}
			return float64(wt.CachedInputTokens) / float64(wt.InputTokens+wt.CachedInputTokens) * 100, true
		}
	}
	ls := snap.LocalSession
	if ls.InputTokens+ls.CachedInputTokens > 0 {
		return float64(ls.CachedInputTokens) / float64(ls.InputTokens+ls.CachedInputTokens) * 100, true
	}
	return 0, false
}

// resolveWindowMetrics picks the requested period's BrokerUsageWindow, falling back to localSession.
func resolveWindowMetrics(snap *LocalUsageResponse, period usagePeriod) BrokerUsageWindow {
	if snap == nil {
		return BrokerUsageWindow{}
	}
	if snap.Cloud != nil {
		var w BrokerUsageWindow
		switch period {
		case periodMonth:
			w = snap.Cloud.Windows.Month
		case period14d:
			w = snap.Cloud.Windows.Rolling14d
		default:
			w = snap.Cloud.Windows.Today
		}
		if w.TotalTokens == 0 {
			w.TotalTokens = w.InputTokens + w.CachedInputTokens + w.OutputTokens + w.ThinkingTokens
		}
		if w.CacheHitRatePct == 0 && (w.InputTokens+w.CachedInputTokens) > 0 {
			w.CacheHitRatePct = math.Round((float64(w.CachedInputTokens)/float64(w.InputTokens+w.CachedInputTokens))*1000) / 10
		}
		if w.AvgTokensPerSec == 0 && snap.LocalSession.LiveTokensPerSec > 0 {
			w.AvgTokensPerSec = snap.LocalSession.LiveTokensPerSec
		}
		return w
	}

	ls := snap.LocalSession
	cachePct := 0.0
	if ls.InputTokens+ls.CachedInputTokens > 0 {
		cachePct = math.Round((float64(ls.CachedInputTokens)/float64(ls.InputTokens+ls.CachedInputTokens))*1000) / 10
	}
	return BrokerUsageWindow{
		TotalTokens:       ls.TotalTokens,
		InputTokens:       ls.InputTokens,
		CachedInputTokens: ls.CachedInputTokens,
		OutputTokens:      ls.OutputTokens,
		ThinkingTokens:    ls.ThinkingTokens,
		SpendUsd:          ls.EstimatedSpendUsd,
		CacheHitRatePct:   cachePct,
		RequestCount:      ls.RequestCount,
		AvgTokensPerSec:   ls.LiveTokensPerSec,
	}
}

func resolveMergedLimits(snap *LocalUsageResponse) []BrokerUsageLimitScope {
	if snap == nil {
		return nil
	}
	var out []BrokerUsageLimitScope
	cloudFresherHdr := isCloudFresherThanLocalHeaders(snap)
	if snap.Cloud != nil {
		for _, ptr := range []*BrokerUsageLimitScope{
			snap.Cloud.Limits.Daily,
			snap.Cloud.Limits.Monthly,
		} {
			if ptr == nil {
				continue
			}
			cp := *ptr
			// Only overlay live headers when they are fresher than the last /me/usage sync.
			if !cloudFresherHdr {
				if cp.Scope == "user_daily" && snap.LocalSession.LastHeaderDailySpendUsd != nil {
					cp.SpendUsd = *snap.LocalSession.LastHeaderDailySpendUsd
					if snap.LocalSession.LastHeaderDailyLimitUsd != nil && *snap.LocalSession.LastHeaderDailyLimitUsd > 0 {
						cp.LimitUsd = cloneFloatPtr(snap.LocalSession.LastHeaderDailyLimitUsd)
						cp.Uncapped = false
					}
					if snap.LocalSession.LastHeaderDailyPct != nil {
						cp.UtilizationPct = *snap.LocalSession.LastHeaderDailyPct
						cp.RemainingPct = math.Max(0, 100-cp.UtilizationPct)
					} else if lim, ok := cp.EffectiveLimit(); ok && lim > 0 {
						cp.UtilizationPct = (cp.SpendUsd / lim) * 100
						cp.RemainingPct = math.Max(0, 100-cp.UtilizationPct)
					}
				}
				if cp.Scope == "user_monthly" && snap.LocalSession.LastHeaderSpendUsd != nil {
					cp.SpendUsd = *snap.LocalSession.LastHeaderSpendUsd
					if !cp.Uncapped && snap.LocalSession.LastHeaderPct != nil {
						cp.UtilizationPct = *snap.LocalSession.LastHeaderPct
						cp.RemainingPct = math.Max(0, 100-cp.UtilizationPct)
					}
				}
			}
			out = append(out, cp)
		}
	} else {
		ls := snap.LocalSession
		if ls.LastHeaderDailySpendUsd != nil {
			pct := 0.0
			if ls.LastHeaderDailyPct != nil {
				pct = *ls.LastHeaderDailyPct
			}
			var dailyLimitPtr *float64
			if ls.LastHeaderDailyLimitUsd != nil && *ls.LastHeaderDailyLimitUsd > 0 {
				dailyLimitPtr = cloneFloatPtr(ls.LastHeaderDailyLimitUsd)
				if pct == 0 {
					pct = (*ls.LastHeaderDailySpendUsd / *dailyLimitPtr) * 100
				}
			} else if pct > 0 && *ls.LastHeaderDailySpendUsd > 0 {
				inferred := math.Round((*ls.LastHeaderDailySpendUsd/pct)*100*100) / 100
				dailyLimitPtr = &inferred
			}
			out = append(out, BrokerUsageLimitScope{
				Scope:          "user_daily",
				Label:          "Daily Allowance",
				SpendUsd:       *ls.LastHeaderDailySpendUsd,
				LimitUsd:       dailyLimitPtr,
				Uncapped:       ls.LastHeaderDailyUncapped || dailyLimitPtr == nil,
				UtilizationPct: pct,
				RemainingPct:   math.Max(0, 100-pct),
				Status:         inferScopeStatus(pct, ls.LastBudgetAction),
			})
		}
		if ls.LastHeaderSpendUsd != nil {
			pct := 0.0
			if ls.LastHeaderPct != nil {
				pct = *ls.LastHeaderPct
			}
			uncapped := ls.LastHeaderLimitUsd == nil || *ls.LastHeaderLimitUsd <= 0
			out = append(out, BrokerUsageLimitScope{
				Scope:          "user_monthly",
				Label:          "Monthly Personal",
				SpendUsd:       *ls.LastHeaderSpendUsd,
				LimitUsd:       cloneFloatPtr(ls.LastHeaderLimitUsd),
				Uncapped:       uncapped,
				UtilizationPct: pct,
				RemainingPct:   math.Max(0, 100-pct),
				Status:         inferScopeStatus(pct, ls.LastBudgetAction),
			})
		}
	}
	return out
}

func inferScopeStatus(pct float64, action string) string {
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "blocked":
		return "blocked"
	case "downgraded":
		return "downgraded"
	}
	if pct >= 100 {
		return "blocked"
	}
	if pct >= 90 {
		return "downgraded"
	}
	if pct >= 70 {
		return "warning"
	}
	return "healthy"
}

type mergedRequestRow struct {
	Timestamp         string
	RequestedModel    string
	ServedModel       string
	BudgetAction      string
	ErrorCode         string
	TriggeredScope    string
	BlockCategory     string
	BlockReasonLabel  string
	StatusCode        int
	InputTokens       int64
	CachedInputTokens int64
	OutputTokens      int64
	ThinkingTokens    int64
	TotalTokens       int64
	CostUsd           float64
	TokensPerSec      float64
	Key               string
}

func resolveMergedRecentRequests(snap *LocalUsageResponse, maxRows int) []mergedRequestRow {
	if snap == nil || maxRows <= 0 {
		return nil
	}
	seenIdx := make(map[string]int)
	rows := make([]mergedRequestRow, 0, maxRows*2)

	for _, c := range snap.LocalSession.RecentCalls {
		tot := c.TotalTokens
		if tot == 0 {
			tot = c.InputTokens + c.CachedInputTokens + c.OutputTokens + c.ThinkingTokens
		}
		statusCode := c.StatusCode
		if statusCode == 0 {
			statusCode = c.HTTPStatus
		}
		row := mergedRequestRow{
			Timestamp:         c.Timestamp,
			RequestedModel:    c.RequestedModel,
			ServedModel:       c.ServedModel,
			BudgetAction:      c.BudgetAction,
			ErrorCode:         c.ErrorCode,
			TriggeredScope:    c.TriggeredScope,
			BlockCategory:     c.BlockCategory,
			BlockReasonLabel:  c.BlockReasonLabel,
			StatusCode:        statusCode,
			InputTokens:       c.InputTokens,
			CachedInputTokens: c.CachedInputTokens,
			OutputTokens:      c.OutputTokens,
			ThinkingTokens:    c.ThinkingTokens,
			TotalTokens:       tot,
			CostUsd:           c.EstimatedCostUsd,
			TokensPerSec:      c.TokensPerSec,
			Key:               c.RequestID,
		}
		idx := len(rows)
		rows = append(rows, row)
		if c.RequestID != "" {
			seenIdx[c.RequestID] = idx
		}
		if c.TraceID != "" {
			seenIdx[c.TraceID] = idx
		}
	}

	if snap.Cloud != nil {
		for _, r := range snap.Cloud.RecentRequests {
			dupIdx := -1
			if r.RequestID != "" {
				if idx, ok := seenIdx[r.RequestID]; ok {
					dupIdx = idx
				}
			}
			if dupIdx < 0 && r.TraceID != "" {
				if idx, ok := seenIdx[r.TraceID]; ok {
					dupIdx = idx
				}
			}
			if dupIdx >= 0 {
				if rows[dupIdx].ErrorCode == "" && r.ErrorCode != "" {
					rows[dupIdx].ErrorCode = r.ErrorCode
				}
				if rows[dupIdx].TriggeredScope == "" && r.TriggeredScope != "" {
					rows[dupIdx].TriggeredScope = r.TriggeredScope
				}
				if rows[dupIdx].BlockCategory == "" && r.BlockCategory != "" {
					rows[dupIdx].BlockCategory = r.BlockCategory
				}
				if rows[dupIdx].BlockReasonLabel == "" && r.BlockReasonLabel != "" {
					rows[dupIdx].BlockReasonLabel = r.BlockReasonLabel
				}
				if rows[dupIdx].StatusCode == 0 && r.HTTPStatus > 0 {
					rows[dupIdx].StatusCode = r.HTTPStatus
				}
				continue
			}

			tot := r.InputTokens + r.CachedInputTokens + r.OutputTokens + r.ThinkingTokens
			row := mergedRequestRow{
				Timestamp:         r.Timestamp,
				RequestedModel:    r.RequestedModel,
				ServedModel:       r.ServedModel,
				BudgetAction:      r.BudgetAction,
				ErrorCode:         r.ErrorCode,
				TriggeredScope:    r.TriggeredScope,
				BlockCategory:     r.BlockCategory,
				BlockReasonLabel:  r.BlockReasonLabel,
				StatusCode:        r.HTTPStatus,
				InputTokens:       r.InputTokens,
				CachedInputTokens: r.CachedInputTokens,
				OutputTokens:      r.OutputTokens,
				ThinkingTokens:    r.ThinkingTokens,
				TotalTokens:       tot,
				CostUsd:           r.CostUsd,
				TokensPerSec:      r.TokensPerSec,
				Key:               r.RequestID,
			}
			idx := len(rows)
			rows = append(rows, row)
			if r.RequestID != "" {
				seenIdx[r.RequestID] = idx
			}
			if r.TraceID != "" {
				seenIdx[r.TraceID] = idx
			}
		}
	}

	sort.SliceStable(rows, func(i, j int) bool {
		return rows[i].Timestamp > rows[j].Timestamp
	})
	if len(rows) > maxRows {
		rows = rows[:maxRows]
	}
	return rows
}

func resolveRowBlockDisplay(r mergedRequestRow) (isRejected bool, category, fullReason, shortReason string) {
	act := strings.ToLower(strings.TrimSpace(r.BudgetAction))
	isRejected = act == "blocked" || act == "rate_limited" || act == "policy_blocked" ||
		r.ErrorCode != "" || r.StatusCode >= 400
	if !isRejected {
		return false, "", "", ""
	}
	cat, lbl, shortLbl := formatBlockReason(r.ErrorCode, r.BlockCategory, r.TriggeredScope, r.StatusCode, act, 0)
	if strings.TrimSpace(r.BlockCategory) != "" {
		cat = normalizeBlockCategory(r.BlockCategory)
		if cat == "" {
			cat = "system"
		}
	}
	if strings.TrimSpace(r.BlockReasonLabel) != "" {
		lbl = strings.TrimSpace(r.BlockReasonLabel)
	}
	if shortLbl == "" || shortLbl == "Blocked" {
		shortLbl = lbl
	}
	return true, cat, lbl, shortLbl
}

// renderDashboardFrame produces the full-screen ANSI dashboard frame inspired by token-monitor's cli-agent.png.
func renderDashboardFrame(snap *LocalUsageResponse, state tuiRenderState) string {
	w := state.Width
	if w < 60 {
		w = 60
	}
	if w > 160 {
		w = 160
	}
	h := state.Height
	if h < 20 {
		h = 20
	}
	now := state.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	p := ansiPalette{enabled: !state.NoColor}

	var out []string

	// 1. Top Bar: Σ Antigravity Usage · user email · Today | Month | 14d · ● Synced HH:MM:SS
	out = append(out, renderTopBar(snap, state, w, p))

	// 2. Summary Panel: Total tokens, Cost, Requests, tok/s, 4-color stacked Token Anatomy bar, 14d sparkline
	showSparkline := !state.Compact && h >= 28
	out = append(out, renderSummaryPanel(snap, state.Period, w, showSparkline, p)...)

	// 3. Split Panels: Top Models + Tools & Surfaces
	if w >= 78 {
		leftW := (w - 1) / 2
		rightW := w - 1 - leftW
		modelsBox := renderTopModelsBox(snap, leftW, 3, p)
		toolsBox := renderToolsAndSurfacesBox(snap, rightW, 3, p)
		out = append(out, joinSideBySide(modelsBox, toolsBox, leftW, rightW)...)
	} else {
		out = append(out, renderTopModelsBox(snap, w, 3, p)...)
		out = append(out, renderToolsAndSurfacesBox(snap, w, 2, p)...)
	}

	// 4. Recent Requests table
	maxRecent := 4
	if state.Compact || h < 28 {
		maxRecent = 2
	} else if h >= 36 {
		maxRecent = 5
	}
	out = append(out, renderRecentRequestsBox(snap, w, maxRecent, p)...)

	// 5. Bottom Split Panels: Budget Limits + Live Activity tail
	if w >= 78 {
		leftW := (w - 1) / 2
		rightW := w - 1 - leftW
		limitsBox := renderLimitsBox(snap, leftW, now, p)
		actBox := renderActivityBox(snap, rightW, len(limitsBox)-2, p)
		out = append(out, joinSideBySide(limitsBox, actBox, leftW, rightW)...)
	} else {
		out = append(out, renderLimitsBox(snap, w, now, p)...)
		out = append(out, renderActivityBox(snap, w, 3, p)...)
	}

	// 6. Footer key legend
	out = append(out, renderFooterLegend(snap, state, w, p))

	return strings.Join(out, "\n") + "\n"
}

func renderTopBar(snap *LocalUsageResponse, state tuiRenderState, width int, p ansiPalette) string {
	userLabel := "local-session"
	if snap != nil && snap.Cloud != nil && snap.Cloud.User.Email != "" {
		userLabel = snap.Cloud.User.Email
	}
	left := p.wrap(p.bold()+p.bright(), "Σ Antigravity Usage") + p.wrap(p.muted(), " · "+userLabel)

	tabItem := func(target usagePeriod, lbl string) string {
		if state.Period == target {
			return p.wrap(p.bold()+p.underline()+p.bright(), lbl)
		}
		return p.wrap(p.muted(), lbl)
	}
	tabs := tabItem(periodToday, "Today") + "  " + tabItem(periodMonth, "Month") + "  " + tabItem(period14d, "14d")

	right := renderSyncBadge(snap, state.StatusNote, p)

	leftW := visibleWidth(left)
	tabsW := visibleWidth(tabs)
	rightW := visibleWidth(right)

	if leftW+tabsW+rightW+4 <= width {
		gap1 := (width - leftW - tabsW - rightW) / 2
		gap2 := width - leftW - tabsW - rightW - gap1
		return left + strings.Repeat(" ", gap1) + tabs + strings.Repeat(" ", gap2) + right
	}
	// Narrow fallback: trim user label slightly
	availLeft := width - tabsW - rightW - 2
	if availLeft < 10 {
		return truncateVisible(left+" "+tabs+" "+right, width)
	}
	return padRightVisible(truncateVisible(left, availLeft), availLeft) + " " + tabs + " " + right
}

func renderSyncBadge(snap *LocalUsageResponse, statusNote string, p ansiPalette) string {
	if statusNote != "" {
		return p.wrap(p.amber(), "◐ "+statusNote)
	}
	if snap == nil {
		return p.wrap(p.muted(), "○ Disconnected")
	}
	if snap.Source == "local_only" || snap.Cloud == nil {
		if snap.Stale {
			return p.wrap(p.amber(), "◐ Local (sync err)")
		}
		return p.wrap(p.cyan(), "◌ Local session")
	}
	tsStr := ""
	if snap.LastCloudSyncAt != nil && *snap.LastCloudSyncAt != "" {
		tsStr = formatHHMMSS(*snap.LastCloudSyncAt)
	} else if snap.Cloud.SyncedAt != "" {
		tsStr = formatHHMMSS(snap.Cloud.SyncedAt)
	}
	if snap.Stale {
		if tsStr != "" {
			return p.wrap(p.amber(), "◐ Stale "+tsStr)
		}
		return p.wrap(p.amber(), "◐ Stale")
	}
	if tsStr != "" {
		return p.wrap(p.emerald(), "●") + " " + p.wrap(p.bright(), "Synced "+tsStr)
	}
	return p.wrap(p.emerald(), "● Synced")
}

func renderSummaryPanel(snap *LocalUsageResponse, period usagePeriod, width int, showSparkline bool, p ansiPalette) []string {
	innerW := width - 4
	if innerW < 20 {
		innerW = 20
	}
	win := resolveWindowMetrics(snap, period)
	var lines []string

	// Metric line: big tabular token total on left; Cost / Requests / tok/s on right
	tokPrimary := p.wrap(p.bold()+p.bright(), formatCommaInt(win.TotalTokens)) +
		p.wrap(p.muted(), " ≈ "+formatCompactTokens(win.TotalTokens))

	rightStats := fmt.Sprintf("%s %s   %s %s",
		p.wrap(p.muted(), "Cost"), p.wrap(p.bold()+p.bright(), formatCompactUSD(win.SpendUsd)),
		p.wrap(p.muted(), "Requests"), p.wrap(p.bold()+p.bright(), formatCommaInt(win.RequestCount)),
	)
	if win.AvgTokensPerSec > 0 {
		rightStats += fmt.Sprintf("   %s", p.wrap(p.cyan(), fmt.Sprintf("%.1f tok/s", win.AvgTokensPerSec)))
	}
	lines = append(lines, joinLeftRight(tokPrimary, rightStats, innerW))

	// 4-color stacked Token Anatomy bar
	lines = append(lines, renderStackedTokenBar(win.InputTokens, win.CachedInputTokens, win.ThinkingTokens, win.OutputTokens, innerW, p))

	// Legend line under anatomy bar
	legendLeft := strings.Join([]string{
		p.wrap(p.blue(), "■") + " " + p.wrap(p.muted(), "Input ") + p.wrap(p.bright(), formatCompactTokens(win.InputTokens)),
		p.wrap(p.emerald(), "■") + " " + p.wrap(p.muted(), "Cache ") + p.wrap(p.bright(), formatCompactTokens(win.CachedInputTokens)),
		p.wrap(p.violet(), "■") + " " + p.wrap(p.muted(), "Thinking ") + p.wrap(p.bright(), formatCompactTokens(win.ThinkingTokens)),
		p.wrap(p.coral(), "■") + " " + p.wrap(p.muted(), "Output ") + p.wrap(p.bright(), formatCompactTokens(win.OutputTokens)),
	}, "  ")
	legendRight := p.wrap(p.muted(), "Cache hit ") + p.wrap(p.bold()+p.emerald(), fmt.Sprintf("%.1f%%", win.CacheHitRatePct))
	if win.CacheSavedUsd > 0 && innerW >= 82 {
		legendRight += p.wrap(p.muted(), " · Saved ") + p.wrap(p.emerald(), formatCompactUSD(win.CacheSavedUsd))
	}
	lines = append(lines, joinLeftRight(legendLeft, legendRight, innerW))

	// 14-day Unicode sparkline chart (when not compact and terminal has room)
	if showSparkline {
		var pts []BrokerDailyBurnPoint
		if snap != nil && snap.Cloud != nil {
			pts = snap.Cloud.DailyBurn14d
		}
		lines = append(lines, "")
		lines = append(lines, renderSparklineSection(pts, innerW, p)...)
	}

	return renderBox("Total tokens · "+period.label(), "", lines, width, p)
}

func renderStackedTokenBar(inputTok, cachedTok, thinkTok, outTok int64, width int, p ansiPalette) string {
	if width <= 0 {
		return ""
	}
	total := inputTok + cachedTok + thinkTok + outTok
	if total <= 0 {
		return p.wrap(p.border(), strings.Repeat("─", width))
	}
	counts := [4]int64{inputTok, cachedTok, thinkTok, outTok}
	colors := [4]string{p.blue(), p.emerald(), p.violet(), p.coral()}
	segs := [4]int{}
	assigned := 0
	for i, c := range counts {
		if c > 0 {
			w := int(math.Round(float64(c) / float64(total) * float64(width)))
			if w == 0 {
				w = 1
			}
			segs[i] = w
			assigned += w
		}
	}
	// Adjust largest non-zero segment to hit exact bar width.
	for assigned != width {
		best := -1
		for i := range segs {
			if segs[i] > 0 && (best == -1 || segs[i] > segs[best]) {
				best = i
			}
		}
		if best < 0 {
			break
		}
		if assigned > width {
			if segs[best] <= 1 {
				break
			}
			segs[best]--
			assigned--
		} else {
			segs[best]++
			assigned++
		}
	}

	var b strings.Builder
	for i, segW := range segs {
		if segW <= 0 {
			continue
		}
		b.WriteString(p.wrap(colors[i], strings.Repeat("━", segW)))
	}
	return b.String()
}

func renderSparklineSection(pts []BrokerDailyBurnPoint, width int, p ansiPalette) []string {
	var totalSpend float64
	var peakSpend float64
	var totalTok int64
	var peakTok int64
	useSpend := false
	for _, pt := range pts {
		totalSpend += pt.SpendUsd
		if pt.SpendUsd > peakSpend {
			peakSpend = pt.SpendUsd
		}
		totalTok += pt.TotalTokens
		if pt.TotalTokens > peakTok {
			peakTok = pt.TotalTokens
		}
	}
	if peakSpend > 0 {
		useSpend = true
	}

	n := len(pts)
	headerLeft := p.wrap(p.emerald(), "Last 14 days")
	headerRight := p.wrap(p.muted(), "No daily history yet")
	if n > 0 {
		if useSpend {
			avg := totalSpend / float64(n)
			headerRight = fmt.Sprintf("%s %s   %s %s",
				p.wrap(p.muted(), "Avg"), p.wrap(p.bright(), formatCompactUSD(avg)+"/day"),
				p.wrap(p.muted(), "Peak"), p.wrap(p.bright(), formatCompactUSD(peakSpend)),
			)
		} else if peakTok > 0 {
			avg := totalTok / int64(n)
			headerRight = fmt.Sprintf("%s %s   %s %s",
				p.wrap(p.muted(), "Avg"), p.wrap(p.bright(), formatCompactTokens(avg)+"/day"),
				p.wrap(p.muted(), "Peak"), p.wrap(p.bright(), formatCompactTokens(peakTok)),
			)
		}
	}

	lines := []string{joinLeftRight(headerLeft, headerRight, width)}
	if n == 0 || (peakSpend == 0 && peakTok == 0) {
		lines = append(lines, p.wrap(p.border(), strings.Repeat("·", width)))
		return lines
	}

	// Build a crisp 3-row Braille dot-matrix density sparkline interpolated across `width` columns.
	values := make([]float64, n)
	maxVal := 0.0
	for i, pt := range pts {
		v := float64(pt.TotalTokens)
		if useSpend {
			v = pt.SpendUsd
		}
		values[i] = v
		if v > maxVal {
			maxVal = v
		}
	}

	const chartRows = 3
	// Each Braille cell covers 4 vertical sub-rows × 2 horizontal dots (left col & right col).
	subCols := width * 2
	heights := make([]int, subCols)
	maxSubY := chartRows * 4
	for sc := 0; sc < subCols; sc++ {
		var val float64
		if n == 1 {
			val = values[0]
		} else {
			pos := float64(sc) * float64(n-1) / float64(subCols-1)
			lo := int(math.Floor(pos))
			hi := int(math.Ceil(pos))
			frac := pos - float64(lo)
			val = values[lo]*(1-frac) + values[hi]*frac
		}
		h := int(math.Round((val / maxVal) * float64(maxSubY)))
		if val > 0 && h == 0 {
			h = 1
		}
		heights[sc] = h
	}

	// Braille dot bits from bottom (row 3) to top (row 0) within a 2x4 cell.
	leftBits := [4]rune{0x40, 0x04, 0x02, 0x01}  // bottom -> top
	rightBits := [4]rune{0x80, 0x20, 0x10, 0x08} // bottom -> top

	for row := chartRows - 1; row >= 0; row-- {
		baseY := row * 4
		var rb strings.Builder
		for col := 0; col < width; col++ {
			lh := heights[col*2]
			rh := heights[col*2+1]
			var mask rune
			for dy := 0; dy < 4; dy++ {
				level := baseY + dy + 1
				if lh >= level {
					mask |= leftBits[dy]
				}
				if rh >= level {
					mask |= rightBits[dy]
				}
			}
			ch := rune(0x2800) + mask
			if mask == 0 {
				rb.WriteByte(' ')
			} else if col >= width-2 {
				rb.WriteString(p.wrap(p.bright(), string(ch)))
			} else if row == chartRows-1 {
				rb.WriteString(p.wrap(p.cyan(), string(ch)))
			} else {
				rb.WriteString(p.wrap(p.blue(), string(ch)))
			}
		}
		lines = append(lines, rb.String())
	}

	// Date axis row underneath the chart
	firstDate := formatShortDate(pts[0].Date)
	midDate := formatShortDate(pts[n/2].Date)
	lastDate := "Today"
	if n > 0 && pts[n-1].Date != "" {
		lastDate = formatShortDate(pts[n-1].Date)
	}
	axis := formatAxisLabels(firstDate, midDate, lastDate, width)
	lines = append(lines, p.wrap(p.muted(), axis))
	return lines
}

func formatAxisLabels(left, mid, right string, width int) string {
	lw := utf8.RuneCountInString(left)
	mw := utf8.RuneCountInString(mid)
	rw := utf8.RuneCountInString(right)
	if lw+mw+rw+4 <= width {
		gap1 := (width - lw - mw - rw) / 2
		gap2 := width - lw - mw - rw - gap1
		return left + strings.Repeat(" ", gap1) + mid + strings.Repeat(" ", gap2) + right
	}
	if lw+rw+1 <= width {
		return left + strings.Repeat(" ", width-lw-rw) + right
	}
	return truncateVisible(left, width)
}

func renderTopModelsBox(snap *LocalUsageResponse, width, maxItems int, p ansiPalette) []string {
	innerW := width - 4
	if innerW < 16 {
		innerW = 16
	}
	swatchColors := []string{p.blue(), p.emerald(), p.violet(), p.coral()}
	var lines []string

	var models []BrokerTopModel
	if snap != nil && snap.Cloud != nil && len(snap.Cloud.TopModels) > 0 {
		models = snap.Cloud.TopModels
	} else if snap != nil && len(snap.LocalSession.RecentCalls) > 0 {
		models = aggregateLocalTopModels(snap.LocalSession.RecentCalls)
	}

	if len(models) == 0 {
		lines = append(lines, p.wrap(p.muted(), "No model usage recorded yet"))
	} else {
		limit := maxItems
		if len(models) < limit {
			limit = len(models)
		}
		for i := 0; i < limit; i++ {
			m := models[i]
			name := m.DisplayName
			if name == "" {
				name = m.ModelID
			}
			right := fmt.Sprintf("%s  %s  %3.0f%%",
				p.wrap(p.bright(), formatCompactTokens(m.TotalTokens)),
				p.wrap(p.muted(), formatCompactUSD(m.SpendUsd)),
				m.SpendSharePct,
			)
			rightW := visibleWidth(right)
			nameMax := innerW - rightW - 3
			if nameMax < 8 {
				nameMax = 8
			}
			left := p.wrap(swatchColors[i%len(swatchColors)], "■") + " " + truncateVisible(name, nameMax)
			lines = append(lines, joinLeftRight(left, right, innerW))
		}
	}
	for len(lines) < maxItems {
		lines = append(lines, "")
	}
	rightTitle := ""
	if len(models) > 0 {
		rightTitle = fmt.Sprintf("Top %d", minInt(len(models), maxItems))
	}
	return renderBox("Top Models", rightTitle, lines, width, p)
}

func aggregateLocalTopModels(calls []LocalCallRecord) []BrokerTopModel {
	byModel := make(map[string]*BrokerTopModel)
	var totalCost float64
	var totalTok int64
	for _, c := range calls {
		id := c.ServedModel
		if id == "" {
			id = c.RequestedModel
		}
		if id == "" {
			id = "unknown"
		}
		entry, ok := byModel[id]
		if !ok {
			entry = &BrokerTopModel{ModelID: id, DisplayName: id}
			byModel[id] = entry
		}
		entry.Requests++
		entry.TotalTokens += c.TotalTokens
		entry.SpendUsd += c.EstimatedCostUsd
		totalCost += c.EstimatedCostUsd
		totalTok += c.TotalTokens
	}
	out := make([]BrokerTopModel, 0, len(byModel))
	for _, m := range byModel {
		if totalCost > 0 {
			m.SpendSharePct = (m.SpendUsd / totalCost) * 100
		} else if totalTok > 0 {
			m.SpendSharePct = float64(m.TotalTokens) / float64(totalTok) * 100
		}
		out = append(out, *m)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].SpendUsd != out[j].SpendUsd {
			return out[i].SpendUsd > out[j].SpendUsd
		}
		return out[i].TotalTokens > out[j].TotalTokens
	})
	return out
}

func renderToolsAndSurfacesBox(snap *LocalUsageResponse, width, maxItems int, p ansiPalette) []string {
	innerW := width - 4
	if innerW < 16 {
		innerW = 16
	}
	swatchColors := []string{p.coral(), p.cyan(), p.blue(), p.violet()}
	var lines []string
	rightTitle := ""

	if snap != nil && snap.Cloud != nil && len(snap.Cloud.TopTools) > 0 {
		tools := snap.Cloud.TopTools
		limit := minInt(len(tools), maxItems)
		rightTitle = fmt.Sprintf("Top %d", limit)
		for i := 0; i < limit; i++ {
			t := tools[i]
			errBadge := ""
			if t.ErrorCount > 0 {
				errBadge = " " + p.wrap(p.red(), fmt.Sprintf("(%d err)", t.ErrorCount))
			}
			right := p.wrap(p.bright(), fmt.Sprintf("%d calls", t.Invocations)) + errBadge
			rightW := visibleWidth(right)
			catSuffix := ""
			if t.Category != "" {
				catSuffix = " " + p.wrap(p.muted(), "["+t.Category+"]")
			}
			nameMax := innerW - rightW - 3
			if nameMax < 8 {
				nameMax = 8
			}
			left := p.wrap(swatchColors[i%len(swatchColors)], "■") + " " + truncateVisible(t.ToolName+catSuffix, nameMax)
			lines = append(lines, joinLeftRight(left, right, innerW))
		}
	} else if snap != nil && snap.Cloud != nil && len(snap.Cloud.Devices) > 0 {
		devs := snap.Cloud.Devices
		limit := minInt(len(devs), maxItems)
		rightTitle = fmt.Sprintf("%d devices", len(devs))
		for i := 0; i < limit; i++ {
			d := devs[i]
			badge := p.wrap(p.muted(), d.OS+"/"+d.Arch)
			if d.IsCurrentDevice {
				badge = p.wrap(p.emerald(), "THIS DEVICE")
			}
			left := p.wrap(p.blue(), "■") + " " + truncateVisible(d.DeviceName, innerW-visibleWidth(badge)-4)
			lines = append(lines, joinLeftRight(left, badge, innerW))
		}
	} else {
		lines = append(lines, p.wrap(p.muted(), "No tool or device telemetry yet"))
	}

	for len(lines) < maxItems {
		lines = append(lines, "")
	}
	return renderBox("Tools & Surfaces", rightTitle, lines, width, p)
}

func renderRecentRequestsBox(snap *LocalUsageResponse, width, maxRows int, p ansiPalette) []string {
	innerW := width - 4
	if innerW < 24 {
		innerW = 24
	}
	rows := resolveMergedRecentRequests(snap, maxRows)
	var lines []string

	if len(rows) == 0 {
		lines = append(lines, p.wrap(p.muted(), "No recent requests yet — calls routed through 127.0.0.1 appear here live"))
	} else {
		// Column layout
		hdr := fmt.Sprintf("%-8s  %-26s  %-10s  %6s  %8s  %8s  %8s",
			"Time", "Model", "Action", "Cache%", "tok/s", "Tokens", "Cost")
		if innerW < 82 {
			hdr = fmt.Sprintf("%-5s %-18s %-8s %5s %7s %7s", "Time", "Model", "Action", "Cache", "Tokens", "Cost")
		}
		lines = append(lines, p.wrap(p.muted(), truncateVisible(hdr, innerW)))

		for _, r := range rows {
			modelDisp := r.ServedModel
			if modelDisp == "" {
				modelDisp = r.RequestedModel
			}
			if r.RequestedModel != "" && r.ServedModel != "" && r.RequestedModel != r.ServedModel {
				modelDisp = shortModelName(r.RequestedModel) + "→" + shortModelName(r.ServedModel)
			} else {
				modelDisp = shortModelName(modelDisp)
			}

			isBlocked, blockCat, fullReason, _ := resolveRowBlockDisplay(r)
			if isBlocked {
				badgeColor := p.red()
				badgePrefix := "✕ "
				if blockCat == "rate_limit" {
					badgeColor = p.amber()
					badgePrefix = "▲ "
				}
				if innerW >= 82 {
					timeStr := formatHHMMSS(r.Timestamp)
					if timeStr == "" {
						timeStr = "--:--:--"
					}
					reasonMax := innerW - 8 - 2 - 26 - 2
					if reasonMax < 12 {
						reasonMax = 12
					}
					line := fmt.Sprintf("%s  %s  %s",
						p.wrap(p.muted(), padRightVisible(timeStr, 8)),
						padRightVisible(truncateVisible(modelDisp, 26), 26),
						p.wrap(badgeColor, truncateVisible(badgePrefix+fullReason, reasonMax)),
					)
					lines = append(lines, truncateVisible(line, innerW))
				} else {
					timeStr := formatHHMM(r.Timestamp)
					if timeStr == "" {
						timeStr = "--:--"
					}
					reasonMax := innerW - 5 - 1 - 18 - 1
					if reasonMax < 10 {
						reasonMax = 10
					}
					line := fmt.Sprintf("%s %s %s",
						p.wrap(p.muted(), padRightVisible(timeStr, 5)),
						padRightVisible(truncateVisible(modelDisp, 18), 18),
						p.wrap(badgeColor, truncateVisible(badgePrefix+fullReason, reasonMax)),
					)
					lines = append(lines, truncateVisible(line, innerW))
				}
				continue
			}

			cacheStr := "  -"
			if r.InputTokens+r.CachedInputTokens > 0 {
				pct := float64(r.CachedInputTokens) / float64(r.InputTokens+r.CachedInputTokens) * 100
				cacheStr = fmt.Sprintf("%4.0f%%", pct)
			}
			tpsStr := "   -"
			if r.TokensPerSec > 0 {
				tpsStr = fmt.Sprintf("%5.1f/s", r.TokensPerSec)
			}
			actionStr := formatActionBadge(r.BudgetAction, p)
			tokStr := formatCompactTokens(r.TotalTokens)
			costStr := formatCompactUSD(r.CostUsd)

			if innerW >= 82 {
				timeStr := formatHHMMSS(r.Timestamp)
				if timeStr == "" {
					timeStr = "--:--:--"
				}
				line := fmt.Sprintf("%s  %s  %s  %6s  %8s  %8s  %8s",
					p.wrap(p.muted(), padRightVisible(timeStr, 8)),
					padRightVisible(truncateVisible(modelDisp, 26), 26),
					padRightVisible(actionStr, 10),
					p.wrap(p.emerald(), cacheStr),
					p.wrap(p.cyan(), tpsStr),
					p.wrap(p.bright(), tokStr),
					p.wrap(p.bright(), costStr),
				)
				lines = append(lines, truncateVisible(line, innerW))
			} else {
				timeStr := formatHHMM(r.Timestamp)
				if timeStr == "" {
					timeStr = "--:--"
				}
				line := fmt.Sprintf("%s %s %s %5s %7s %7s",
					p.wrap(p.muted(), padRightVisible(timeStr, 5)),
					padRightVisible(truncateVisible(modelDisp, 18), 18),
					padRightVisible(actionStr, 8),
					p.wrap(p.emerald(), cacheStr),
					p.wrap(p.bright(), tokStr),
					p.wrap(p.bright(), costStr),
				)
				lines = append(lines, truncateVisible(line, innerW))
			}
		}
	}
	return renderBox("Recent Requests", "Latest", lines, width, p)
}

func renderLimitsBox(snap *LocalUsageResponse, width int, now time.Time, p ansiPalette) []string {
	innerW := width - 4
	if innerW < 24 {
		innerW = 24
	}
	scopes := resolveMergedLimits(snap)
	var notice *BrokerSharedPoolNotice
	if snap != nil {
		notice = resolveSharedPoolNotice(snap.Cloud)
	}
	var lines []string

	if len(scopes) == 0 && notice == nil {
		lines = append(lines, p.wrap(p.muted(), "No budget limits loaded yet"))
		lines = append(lines, "")
		lines = append(lines, "")
	} else {
		barW := 12
		if innerW >= 54 {
			barW = 16
		} else if innerW < 38 {
			barW = 8
		}
		for _, sc := range scopes {
			label := shortScopeLabel(sc.Scope, sc.Label)
			dotColor := limitColorForPct(sc.UtilizationPct, sc.Status, p)

			if lim, capped := sc.EffectiveLimit(); capped {
				remPct := sc.RemainingPct
				if remPct == 0 && sc.UtilizationPct < 100 {
					remPct = math.Max(0, 100-sc.UtilizationPct)
				}
				bar := renderProgressBar(sc.UtilizationPct, barW, dotColor, p)
				countdown := formatResetCountdown(sc.ResetAtIso, now)
				if countdown == "" {
					countdown = fmt.Sprintf("%s/%s", formatCompactUSD(sc.SpendUsd), formatCompactCapUSD(lim))
				}
				left := p.wrap(dotColor, "■") + " " + padRightVisible(truncateVisible(label, 8), 8) + " " + bar
				right := p.wrap(dotColor, fmt.Sprintf("%3.0f%% left", remPct)) + " " + p.wrap(p.muted(), padRightVisible(countdown, 7))
				lines = append(lines, joinLeftRight(left, right, innerW))
			} else if sc.Scope == "user_monthly" {
				// Hide personal monthly progress bar when uncapped; render plain informational text.
				left := p.wrap(p.muted(), "This month: ") + p.wrap(p.bright(), formatCompactUSD(sc.SpendUsd))
				right := p.wrap(p.muted(), "no personal cap")
				lines = append(lines, joinLeftRight(left, right, innerW))
			} else {
				bar := p.wrap(p.border(), strings.Repeat("─", barW))
				left := p.wrap(p.emerald(), "■") + " " + padRightVisible(truncateVisible(label, 8), 8) + " " + bar
				right := p.wrap(p.bright(), formatCompactUSD(sc.SpendUsd)) + " " + p.wrap(p.muted(), "uncapped")
				lines = append(lines, joinLeftRight(left, right, innerW))
			}
		}
		if notice != nil {
			noticeColor := p.amber()
			if notice.State == "blocked" {
				noticeColor = p.red()
			}
			noticeLine := formatSharedPoolNoticeLine(notice)
			lines = append(lines, p.wrap(noticeColor, truncateVisible(noticeLine, innerW)))
		}
		for len(lines) < 3 {
			lines = append(lines, "")
		}
	}
	return renderBox("Budget Limits", "% Left · Reset", lines, width, p)
}

func renderActivityBox(snap *LocalUsageResponse, width, targetRows int, p ansiPalette) []string {
	innerW := width - 4
	if innerW < 20 {
		innerW = 20
	}
	if targetRows < 3 {
		targetRows = 3
	}
	var lines []string

	if snap != nil {
		if snap.LastCloudSyncAt != nil && *snap.LastCloudSyncAt != "" {
			ts := formatHHMMSS(*snap.LastCloudSyncAt)
			if snap.LastCloudError != nil && *snap.LastCloudError != "" {
				lines = append(lines, p.wrap(p.muted(), ts)+" "+p.wrap(p.amber(), "! Sync warning: "+truncateVisible(*snap.LastCloudError, innerW-24)))
			} else {
				lines = append(lines, p.wrap(p.muted(), ts)+" "+p.wrap(p.emerald(), "✓")+" Synced with Gateway")
			}
		} else if snap.LastCloudError != nil && *snap.LastCloudError != "" {
			lines = append(lines, p.wrap(p.amber(), "! "+truncateVisible(*snap.LastCloudError, innerW-2)))
		}

		for _, c := range snap.LocalSession.RecentCalls {
			if len(lines) >= targetRows {
				break
			}
			ts := formatHHMMSS(c.Timestamp)
			if ts == "" {
				ts = "--:--:--"
			}
			icon := p.wrap(p.cyan(), "↑")
			actLower := strings.ToLower(strings.TrimSpace(c.BudgetAction))
			isCallRejected := actLower == "blocked" || actLower == "rate_limited" || actLower == "policy_blocked" ||
				c.ErrorCode != "" || c.StatusCode >= 400
			var msg string
			if isCallRejected {
				cat, lbl, _ := formatBlockReason(c.ErrorCode, c.BlockCategory, c.TriggeredScope, c.StatusCode, actLower, c.RetryAfterSec)
				if c.BlockCategory != "" {
					cat = c.BlockCategory
				}
				if c.BlockReasonLabel != "" {
					lbl = c.BlockReasonLabel
				}
				if cat == "rate_limit" {
					icon = p.wrap(p.amber(), "▲")
				} else {
					icon = p.wrap(p.red(), "✕")
				}
				msg = fmt.Sprintf("%s · %s", shortModelName(c.ServedModel), lbl)
			} else {
				if actLower == "downgraded" {
					icon = p.wrap(p.amber(), "▲")
				}
				msg = fmt.Sprintf("%s +%s tok", shortModelName(c.ServedModel), formatCompactTokens(c.TotalTokens))
				if c.TokensPerSec > 0 {
					msg += fmt.Sprintf(" (%.0f/s)", c.TokensPerSec)
				}
			}
			lines = append(lines, truncateVisible(p.wrap(p.muted(), ts)+" "+icon+" "+msg, innerW))
		}

		if len(lines) < targetRows && snap.LocalSession.StartedAt != "" {
			ts := formatHHMMSS(snap.LocalSession.StartedAt)
			lines = append(lines, p.wrap(p.muted(), ts+" · Proxy session active"))
		}
	}

	if len(lines) == 0 {
		lines = append(lines, p.wrap(p.muted(), "Waiting for proxied LLM traffic..."))
	}
	for len(lines) < targetRows {
		lines = append(lines, "")
	}
	if len(lines) > targetRows {
		lines = lines[:targetRows]
	}
	return renderBox("Live Activity", "", lines, width, p)
}

func renderFooterLegend(snap *LocalUsageResponse, state tuiRenderState, width int, p ansiPalette) string {
	port := state.Port
	if port <= 0 {
		port = DefaultListenPort
	}
	gwHost := "gateway"
	if state.GatewayURL != "" {
		if u, err := url.Parse(state.GatewayURL); err == nil && u.Host != "" {
			gwHost = u.Host
		}
	} else if snap != nil && snap.Cloud != nil && snap.Cloud.Links.PortalURL != "" {
		if u, err := url.Parse(snap.Cloud.Links.PortalURL); err == nil && u.Host != "" {
			gwHost = u.Host
		}
	}
	left := p.wrap(p.muted(), fmt.Sprintf("127.0.0.1:%d → %s", port, gwHost))
	right := p.wrap(p.bright(), "←/→") + p.wrap(p.muted(), " or ") +
		p.wrap(p.bright(), "1/2/3") + p.wrap(p.muted(), " period · ") +
		p.wrap(p.bright(), "r") + p.wrap(p.muted(), " refresh · ") +
		p.wrap(p.bright(), "c") + p.wrap(p.muted(), " compact · ") +
		p.wrap(p.bright(), "q") + p.wrap(p.muted(), " quit")
	return joinLeftRight(left, right, width)
}

// renderOnceReport renders a clean, readable static usage report for `--once` or non-TTY stdout.
func renderOnceReport(snap *LocalUsageResponse, state tuiRenderState) string {
	p := ansiPalette{enabled: !state.NoColor}
	now := state.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}

	var b strings.Builder
	userEmail := "local-session"
	teamPart := ""
	if snap != nil && snap.Cloud != nil {
		if snap.Cloud.User.Email != "" {
			userEmail = snap.Cloud.User.Email
		}
		if snap.Cloud.User.TeamName != "" {
			teamPart = " · " + snap.Cloud.User.TeamName
		}
	}

	b.WriteString(p.wrap(p.bold()+p.bright(), fmt.Sprintf("Σ Antigravity Usage (v%s)", Version)))
	b.WriteString(p.wrap(p.muted(), fmt.Sprintf(" · %s%s · Period: %s · ", userEmail, teamPart, state.Period.label())))
	b.WriteString(renderSyncBadge(snap, "", p))
	b.WriteString("\n")
	b.WriteString(p.wrap(p.border(), strings.Repeat("─", 78)) + "\n")

	win := resolveWindowMetrics(snap, state.Period)
	fmt.Fprintf(&b, "Tokens:   %s (%s)   Cost: %s   Requests: %s",
		p.wrap(p.bold()+p.bright(), formatCommaInt(win.TotalTokens)),
		formatCompactTokens(win.TotalTokens),
		p.wrap(p.bold()+p.bright(), formatCompactUSD(win.SpendUsd)),
		formatCommaInt(win.RequestCount),
	)
	if win.AvgTokensPerSec > 0 {
		fmt.Fprintf(&b, "   Speed: %s", p.wrap(p.cyan(), fmt.Sprintf("%.1f tok/s", win.AvgTokensPerSec)))
	}
	b.WriteString("\n")
	b.WriteString("Anatomy:  " + renderStackedTokenBar(win.InputTokens, win.CachedInputTokens, win.ThinkingTokens, win.OutputTokens, 44, p) + "\n")
	fmt.Fprintf(&b, "          Input %s · Cache %s (%.1f%% hit) · Thinking %s · Output %s",
		formatCompactTokens(win.InputTokens),
		formatCompactTokens(win.CachedInputTokens),
		win.CacheHitRatePct,
		formatCompactTokens(win.ThinkingTokens),
		formatCompactTokens(win.OutputTokens),
	)
	if win.CacheSavedUsd > 0 {
		fmt.Fprintf(&b, " · Saved %s", formatCompactUSD(win.CacheSavedUsd))
	}
	b.WriteString("\n")

	// Budget Limits (Personal allowances only + quiet non-dollar shared guardrail notice if active)
	scopes := resolveMergedLimits(snap)
	var sharedNotice *BrokerSharedPoolNotice
	if snap != nil {
		sharedNotice = resolveSharedPoolNotice(snap.Cloud)
	}
	if len(scopes) > 0 || sharedNotice != nil {
		b.WriteString("\n" + p.wrap(p.bold(), "Budget Limits") + "\n")
		for _, sc := range scopes {
			label := sc.Label
			if label == "" {
				label = shortScopeLabel(sc.Scope, sc.Scope)
			}
			c := limitColorForPct(sc.UtilizationPct, sc.Status, p)
			if lim, capped := sc.EffectiveLimit(); capped {
				bar := renderProgressBar(sc.UtilizationPct, 20, c, p)
				reset := formatResetCountdown(sc.ResetAtIso, now)
				resetSuffix := ""
				if reset != "" {
					resetSuffix = fmt.Sprintf("  (resets in %s)", reset)
				}
				fmt.Fprintf(&b, "  %-16s %s  %7s / %-7s  %5.1f%% used  %s%s\n",
					truncateVisible(label, 16),
					bar,
					formatCompactUSD(sc.SpendUsd),
					formatCompactCapUSD(lim),
					sc.UtilizationPct,
					p.wrap(c, strings.ToUpper(sc.Status)),
					resetSuffix,
				)
			} else if sc.Scope == "user_monthly" {
				// Hide personal monthly progress bar when uncapped; show plain informational MTD spend.
				fmt.Fprintf(&b, "  This month: %s (no personal monthly cap)\n",
					formatCompactUSD(sc.SpendUsd),
				)
			} else {
				fmt.Fprintf(&b, "  %-16s %s  %7s (uncapped)\n",
					truncateVisible(label, 16),
					p.wrap(p.border(), strings.Repeat("─", 20)),
					formatCompactUSD(sc.SpendUsd),
				)
			}
		}
		if sharedNotice != nil {
			nc := p.amber()
			if sharedNotice.State == "blocked" {
				nc = p.red()
			}
			b.WriteString("  " + p.wrap(nc, formatSharedPoolNoticeLine(sharedNotice)) + "\n")
		}
	}

	// Top Models
	var models []BrokerTopModel
	if snap != nil && snap.Cloud != nil && len(snap.Cloud.TopModels) > 0 {
		models = snap.Cloud.TopModels
	} else if snap != nil && len(snap.LocalSession.RecentCalls) > 0 {
		models = aggregateLocalTopModels(snap.LocalSession.RecentCalls)
	}
	if len(models) > 0 {
		b.WriteString("\n" + p.wrap(p.bold(), "Top Models") + "\n")
		for i := 0; i < minInt(len(models), 5); i++ {
			m := models[i]
			name := m.DisplayName
			if name == "" {
				name = m.ModelID
			}
			fmt.Fprintf(&b, "  %-28s %8s tok  %8s  %4.1f%%  (%d reqs)\n",
				truncateVisible(name, 28),
				formatCompactTokens(m.TotalTokens),
				formatCompactUSD(m.SpendUsd),
				m.SpendSharePct,
				m.Requests,
			)
		}
	}

	// Recent Requests
	recent := resolveMergedRecentRequests(snap, 5)
	if len(recent) > 0 {
		b.WriteString("\n" + p.wrap(p.bold(), "Recent Requests") + "\n")
		for _, r := range recent {
			modelDisp := r.ServedModel
			if r.RequestedModel != "" && r.ServedModel != "" && r.RequestedModel != r.ServedModel {
				modelDisp = r.RequestedModel + " -> " + r.ServedModel
			}
			isBlocked, blockCat, fullReason, _ := resolveRowBlockDisplay(r)
			if isBlocked {
				tag := "BLOCKED"
				tagColor := p.red()
				if blockCat == "rate_limit" {
					tag = "RATE LIMITED"
					tagColor = p.amber()
				}
				fmt.Fprintf(&b, "  %s  %-26s  %s (%s)\n",
					formatHHMMSS(r.Timestamp),
					truncateVisible(modelDisp, 26),
					p.wrap(tagColor, tag),
					fullReason,
				)
				continue
			}
			cachePct := "-"
			if r.InputTokens+r.CachedInputTokens > 0 {
				cachePct = fmt.Sprintf("%.0f%%", float64(r.CachedInputTokens)/float64(r.InputTokens+r.CachedInputTokens)*100)
			}
			tps := "-"
			if r.TokensPerSec > 0 {
				tps = fmt.Sprintf("%.1f tok/s", r.TokensPerSec)
			}
			fmt.Fprintf(&b, "  %s  %-26s  %-10s  %5s cache  %10s  %7s tok  %s\n",
				formatHHMMSS(r.Timestamp),
				truncateVisible(modelDisp, 26),
				strings.ToUpper(r.BudgetAction),
				cachePct,
				tps,
				formatCompactTokens(r.TotalTokens),
				formatCompactUSD(r.CostUsd),
			)
		}
	}

	if snap != nil && snap.Cloud != nil && snap.Cloud.Links.PortalURL != "" {
		b.WriteString("\n" + p.wrap(p.muted(), "Portal: "+snap.Cloud.Links.PortalURL) + "\n")
	}
	return b.String()
}

// --- Box & ANSI Layout Helpers ---

func renderBox(title, rightTitle string, lines []string, width int, p ansiPalette) []string {
	if width < 10 {
		width = 10
	}
	innerW := width - 2

	// Top border: ╭─ Title ───────── RightTitle ─╮
	var top strings.Builder
	top.WriteString(p.wrap(p.border(), "╭─"))
	used := 2
	if title != "" {
		t := " " + title + " "
		maxTitle := innerW - 4
		if rightTitle != "" {
			maxTitle -= utf8.RuneCountInString(rightTitle) + 3
		}
		if maxTitle < 4 {
			maxTitle = 4
		}
		t = truncateVisible(t, maxTitle)
		top.WriteString(p.wrap(p.bold()+p.bright(), t))
		used += visibleWidth(t)
	}
	rightRendered := ""
	rightW := 0
	if rightTitle != "" {
		rt := " " + rightTitle + " "
		rightRendered = p.wrap(p.muted(), rt)
		rightW = visibleWidth(rt)
	}
	fill := width - used - rightW - 2 // -2 for trailing "─╮"
	if fill < 0 {
		fill = 0
	}
	top.WriteString(p.wrap(p.border(), strings.Repeat("─", fill)))
	if rightRendered != "" {
		top.WriteString(rightRendered)
	}
	top.WriteString(p.wrap(p.border(), "─╮"))

	result := make([]string, 0, len(lines)+2)
	result = append(result, top.String())

	contentW := innerW - 2
	if contentW < 1 {
		contentW = 1
	}
	for _, line := range lines {
		padded := padRightVisible(truncateVisible(line, contentW), contentW)
		result = append(result, p.wrap(p.border(), "│")+" "+padded+" "+p.wrap(p.border(), "│"))
	}
	result = append(result, p.wrap(p.border(), "╰"+strings.Repeat("─", innerW)+"╯"))
	return result
}

func joinSideBySide(left, right []string, leftW, rightW int) []string {
	maxLen := len(left)
	if len(right) > maxLen {
		maxLen = len(right)
	}
	out := make([]string, maxLen)
	for i := 0; i < maxLen; i++ {
		l := ""
		if i < len(left) {
			l = left[i]
		}
		r := ""
		if i < len(right) {
			r = right[i]
		}
		out[i] = padRightVisible(l, leftW) + " " + padRightVisible(r, rightW)
	}
	return out
}

func joinLeftRight(left, right string, width int) string {
	lw := visibleWidth(left)
	rw := visibleWidth(right)
	if lw+rw+1 <= width {
		return left + strings.Repeat(" ", width-lw-rw) + right
	}
	availLeft := width - rw - 1
	if availLeft <= 0 {
		return truncateVisible(left+" "+right, width)
	}
	return padRightVisible(truncateVisible(left, availLeft), availLeft) + " " + right
}

// visibleWidth returns the display column count of s ignoring ANSI CSI sequences.
func visibleWidth(s string) int {
	width := 0
	inEsc := false
	for i := 0; i < len(s); {
		if !inEsc && s[i] == 0x1b && i+1 < len(s) && s[i+1] == '[' {
			inEsc = true
			i += 2
			continue
		}
		if inEsc {
			if s[i] >= '@' && s[i] <= '~' {
				inEsc = false
			}
			i++
			continue
		}
		_, size := utf8.DecodeRuneInString(s[i:])
		width++
		i += size
	}
	return width
}

func padRightVisible(s string, targetWidth int) string {
	vw := visibleWidth(s)
	if vw >= targetWidth {
		return s
	}
	return s + strings.Repeat(" ", targetWidth-vw)
}

func truncateVisible(s string, maxWidth int) string {
	if maxWidth <= 0 {
		return ""
	}
	if visibleWidth(s) <= maxWidth {
		return s
	}
	var b strings.Builder
	width := 0
	inEsc := false
	hadEsc := false
	limit := maxWidth
	addEllipsis := maxWidth >= 2
	if addEllipsis {
		limit = maxWidth - 1
	}

	for i := 0; i < len(s); {
		if !inEsc && s[i] == 0x1b && i+1 < len(s) && s[i+1] == '[' {
			inEsc = true
			hadEsc = true
			b.WriteByte(s[i])
			b.WriteByte(s[i+1])
			i += 2
			continue
		}
		if inEsc {
			b.WriteByte(s[i])
			if s[i] >= '@' && s[i] <= '~' {
				inEsc = false
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if width >= limit {
			break
		}
		b.WriteRune(r)
		width++
		i += size
	}
	if addEllipsis {
		b.WriteRune('…')
	}
	if hadEsc {
		b.WriteString("\x1b[0m")
	}
	return b.String()
}

func renderProgressBar(utilizationPct float64, width int, fillColor string, p ansiPalette) string {
	if width <= 0 {
		return ""
	}
	pct := utilizationPct
	if pct < 0 {
		pct = 0
	}
	if pct > 100 {
		pct = 100
	}
	filled := int(math.Round((pct / 100.0) * float64(width)))
	if pct > 0 && filled == 0 {
		filled = 1
	}
	if filled > width {
		filled = width
	}
	empty := width - filled
	return p.wrap(fillColor, strings.Repeat("━", filled)) + p.wrap(p.border(), strings.Repeat("─", empty))
}

func limitColorForPct(pct float64, status string, p ansiPalette) string {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "blocked", "critical":
		return p.red()
	case "downgraded", "warning":
		return p.amber()
	}
	if pct >= 90 {
		return p.red()
	}
	if pct >= 70 {
		return p.amber()
	}
	return p.emerald()
}

func formatActionBadge(action string, p ansiPalette) string {
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "blocked":
		return p.wrap(p.red(), "✕ BLOCK")
	case "downgraded":
		return p.wrap(p.amber(), "▲ DOWNGRD")
	case "allowed":
		return p.wrap(p.emerald(), "● ALLOW")
	default:
		if action == "" {
			return p.wrap(p.muted(), "· OK")
		}
		return p.wrap(p.muted(), strings.ToUpper(action))
	}
}

func shortScopeLabel(scope, fallback string) string {
	switch scope {
	case "user_daily":
		return "Daily"
	case "user_monthly":
		return "Monthly"
	case "team_monthly":
		return "Team"
	case "bu_monthly":
		return "BU Pool"
	default:
		if fallback != "" {
			return fallback
		}
		return scope
	}
}

func shortModelName(model string) string {
	m := strings.TrimSpace(model)
	m = strings.TrimPrefix(m, "vertex_ai/")
	m = strings.TrimPrefix(m, "models/")
	if m == "" {
		return "-"
	}
	return m
}

func formatCompactTokens(n int64) string {
	abs := n
	sign := ""
	if abs < 0 {
		sign = "-"
		abs = -abs
	}
	switch {
	case abs >= 1_000_000_000:
		return fmt.Sprintf("%s%.1fB", sign, float64(abs)/1_000_000_000.0)
	case abs >= 1_000_000:
		return fmt.Sprintf("%s%.1fM", sign, float64(abs)/1_000_000.0)
	case abs >= 1_000:
		v := float64(abs) / 1_000.0
		if v >= 100 {
			return fmt.Sprintf("%s%.0fK", sign, v)
		}
		return fmt.Sprintf("%s%.1fK", sign, v)
	default:
		return fmt.Sprintf("%s%d", sign, abs)
	}
}

func formatCommaInt(n int64) string {
	s := fmt.Sprintf("%d", n)
	neg := false
	if strings.HasPrefix(s, "-") {
		neg = true
		s = s[1:]
	}
	if len(s) <= 3 {
		if neg {
			return "-" + s
		}
		return s
	}
	var out []byte
	rem := len(s) % 3
	if rem > 0 {
		out = append(out, s[:rem]...)
	}
	for i := rem; i < len(s); i += 3 {
		if len(out) > 0 {
			out = append(out, ',')
		}
		out = append(out, s[i:i+3]...)
	}
	if neg {
		return "-" + string(out)
	}
	return string(out)
}

func formatCompactUSD(v float64) string {
	abs := math.Abs(v)
	switch {
	case abs == 0:
		return "$0.00"
	case abs < 0.01:
		return fmt.Sprintf("$%.4f", v)
	case abs >= 1000:
		return fmt.Sprintf("$%.0f", v)
	default:
		return fmt.Sprintf("$%.2f", v)
	}
}

func formatCompactCapUSD(v float64) string {
	if math.Abs(v-math.Round(v)) < 0.005 {
		return fmt.Sprintf("$%.0f", math.Round(v))
	}
	return fmt.Sprintf("$%.2f", v)
}

func formatCompactPct(pct float64) string {
	if pct <= 0 {
		return "0%"
	}
	if pct >= 10 {
		return fmt.Sprintf("%.0f%%", pct)
	}
	return fmt.Sprintf("%.1f%%", pct)
}

func formatHHMMSS(iso string) string {
	t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(iso))
	if err != nil {
		t, err = time.Parse(time.RFC3339, strings.TrimSpace(iso))
		if err != nil {
			return ""
		}
	}
	return t.Local().Format("15:04:05")
}

func formatHHMM(iso string) string {
	t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(iso))
	if err != nil {
		t, err = time.Parse(time.RFC3339, strings.TrimSpace(iso))
		if err != nil {
			return ""
		}
	}
	return t.Local().Format("15:04")
}

func formatShortDate(dateStr string) string {
	t, err := time.Parse("2006-01-02", strings.TrimSpace(dateStr))
	if err != nil {
		return dateStr
	}
	return t.Format("Jan 2")
}

func formatResetCountdown(resetIso string, now time.Time) string {
	if strings.TrimSpace(resetIso) == "" {
		return ""
	}
	t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(resetIso))
	if err != nil {
		t, err = time.Parse(time.RFC3339, strings.TrimSpace(resetIso))
		if err != nil {
			return ""
		}
	}
	d := t.Sub(now)
	if d <= 0 {
		return "now"
	}
	days := int(d.Hours()) / 24
	hours := int(d.Hours()) % 24
	mins := int(d.Minutes()) % 60
	if days > 0 {
		return fmt.Sprintf("%dd %dh", days, hours)
	}
	if hours > 0 {
		return fmt.Sprintf("%dh %dm", hours, mins)
	}
	return fmt.Sprintf("%dm", mins)
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
