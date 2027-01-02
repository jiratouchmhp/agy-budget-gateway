package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	maxLocalCallRingSize       = 50
	maxStreamTailBufferBytes   = 64 * 1024 // 64 KB bounded tail buffer
	maxStreamLineBufferBytes   = 16 * 1024 // 16 KB bounded incremental SSE line buffer
	defaultIdlePollInterval    = 5 * time.Minute
	defaultMinPollInterval     = 5 * time.Minute
	defaultDetailPollInterval  = 60 * time.Second
	defaultPostCallDebounce    = 2 * time.Second
	defaultCloudStaleThreshold = 10 * time.Minute
	transientRateLimitTTL      = 15 * time.Second
)

// Exact wire contract DTOs matching Control Plane GET /api/v1/broker/me/usage
// and LiteLLM Gateway relay GET /agy-broker/me/usage.

type BrokerUsageUser struct {
	UserID          string  `json:"userId"`
	Email           string  `json:"email"`
	DisplayName     string  `json:"displayName"`
	TeamName        string  `json:"teamName"`
	BUName          string  `json:"buName"`
	OrgName         string  `json:"orgName"`
	Role            string  `json:"role"`
	CohortExpiresAt *string `json:"cohortExpiresAt"`
}

type BrokerUsageCurrency struct {
	Code              string  `json:"code"`
	ExchangeRateToUsd float64 `json:"exchangeRateToUsd"`
}

type BrokerUsageLimitScope struct {
	Scope          string   `json:"scope"`
	Label          string   `json:"label"`
	SpendUsd       float64  `json:"spendUsd"`
	LimitUsd       *float64 `json:"limitUsd"`
	Uncapped       bool     `json:"uncapped"`
	Redacted       bool     `json:"redacted,omitempty"`
	UtilizationPct float64  `json:"utilizationPct"`
	RemainingPct   float64  `json:"remainingPct"`
	Status         string   `json:"status"`
	ResetAtIso     string   `json:"resetAtIso"`
	DowngradePct   float64  `json:"downgradePct"`
	HardStopPct    float64  `json:"hardStopPct"`
	ActiveTopupUsd float64  `json:"activeTopupUsd"`
}

// EffectiveLimit returns the finite USD limit and true when capped, or (0, false) when uncapped or redacted.
func (s *BrokerUsageLimitScope) EffectiveLimit() (float64, bool) {
	if s == nil || s.Uncapped || s.Redacted || s.LimitUsd == nil || *s.LimitUsd <= 0 {
		return 0, false
	}
	return *s.LimitUsd, true
}

// BrokerSharedPoolNotice communicates an active non-dollar shared guardrail state
// (Team, Business Unit, or Organization) without disclosing confidential pool dollar figures.
type BrokerSharedPoolNotice struct {
	Scope              string `json:"scope"`
	ScopeName          string `json:"scopeName,omitempty"`
	State              string `json:"state"`
	DowngradeModelName string `json:"downgradeModelName,omitempty"`
}

type BrokerUsageLimits struct {
	Daily       *BrokerUsageLimitScope `json:"daily,omitempty"`
	Monthly     *BrokerUsageLimitScope `json:"monthly,omitempty"`
	TeamMonthly *BrokerUsageLimitScope `json:"teamMonthly,omitempty"`
	BUMonthly   *BrokerUsageLimitScope `json:"buMonthly,omitempty"`
}

type BrokerUsageWindow struct {
	TotalTokens       int64   `json:"totalTokens"`
	InputTokens       int64   `json:"inputTokens"`
	CachedInputTokens int64   `json:"cachedInputTokens"`
	OutputTokens      int64   `json:"outputTokens"`
	ThinkingTokens    int64   `json:"thinkingTokens"`
	SpendUsd          float64 `json:"spendUsd"`
	CacheSavedUsd     float64 `json:"cacheSavedUsd"`
	CacheHitRatePct   float64 `json:"cacheHitRatePct"`
	RequestCount      int64   `json:"requestCount"`
	AvgTokensPerSec   float64 `json:"avgTokensPerSec"`
}

type BrokerUsageWindows struct {
	Today      BrokerUsageWindow `json:"today"`
	Month      BrokerUsageWindow `json:"month"`
	Rolling14d BrokerUsageWindow `json:"rolling14d"`
}

type BrokerDailyBurnPoint struct {
	Date        string  `json:"date"`
	SpendUsd    float64 `json:"spendUsd"`
	TotalTokens int64   `json:"totalTokens"`
	Requests    int64   `json:"requests"`
}

type BrokerTopModel struct {
	ModelID       string  `json:"modelId"`
	DisplayName   string  `json:"displayName"`
	Provider      string  `json:"provider"`
	SpendUsd      float64 `json:"spendUsd"`
	TotalTokens   int64   `json:"totalTokens"`
	Requests      int64   `json:"requests"`
	SpendSharePct float64 `json:"spendSharePct"`
}

type BrokerTopTool struct {
	ToolName    string `json:"toolName"`
	Category    string `json:"category"`
	Invocations int64  `json:"invocations"`
	ErrorCount  int64  `json:"errorCount"`
}

type BrokerRecentRequest struct {
	RequestID         string  `json:"requestId"`
	Timestamp         string  `json:"timestamp"`
	RequestedModel    string  `json:"requestedModel"`
	ServedModel       string  `json:"servedModel"`
	BudgetAction      string  `json:"budgetAction"`
	ErrorCode         string  `json:"errorCode,omitempty"`
	TriggeredScope    string  `json:"triggeredScope,omitempty"`
	HTTPStatus        int     `json:"httpStatus,omitempty"`
	BlockCategory     string  `json:"blockCategory,omitempty"`
	BlockReasonLabel  string  `json:"blockReasonLabel,omitempty"`
	InputTokens       int64   `json:"inputTokens"`
	CachedInputTokens int64   `json:"cachedInputTokens"`
	OutputTokens      int64   `json:"outputTokens"`
	ThinkingTokens    int64   `json:"thinkingTokens"`
	CostUsd           float64 `json:"costUsd"`
	LatencyMs         int64   `json:"latencyMs"`
	TokensPerSec      float64 `json:"tokensPerSec"`
	ClientSurface     string  `json:"clientSurface"`
	TraceID           string  `json:"traceId"`
}

type BrokerEnrolledDevice struct {
	DeviceID        string `json:"deviceId"`
	DeviceName      string `json:"deviceName"`
	OS              string `json:"os"`
	Arch            string `json:"arch"`
	LastSeenAt      string `json:"lastSeenAt"`
	IsCurrentDevice bool   `json:"isCurrentDevice"`
}

type BrokerUsageLinks struct {
	PortalURL string `json:"portalUrl"`
	TopUpURL  string `json:"topUpUrl"`
}

type BrokerLatestTopUpRequest struct {
	RequestID      string   `json:"requestId"`
	ScopeType      string   `json:"scopeType"`
	ScopeID        string   `json:"scopeId"`
	ScopeName      *string  `json:"scopeName"`
	Status         string   `json:"status"`
	RequestedUsd   float64  `json:"requestedUsd"`
	ApprovedUsd    *float64 `json:"approvedUsd"`
	DurationDays   int      `json:"durationDays"`
	TargetPeriod   string   `json:"targetPeriod"`
	CreatedAt      string   `json:"createdAt"`
	DecidedAt      *string  `json:"decidedAt"`
	ExpiresAt      *string  `json:"expiresAt"`
	ApproverName   *string  `json:"approverName"`
	ApproverEmail  *string  `json:"approverEmail"`
	DecisionNote   *string  `json:"decisionNote"`
	RequesterCount int      `json:"requesterCount"`
}

func cloneLatestTopUpRequest(src *BrokerLatestTopUpRequest) *BrokerLatestTopUpRequest {
	if src == nil {
		return nil
	}
	cp := *src
	cp.ScopeName = cloneStringPtr(src.ScopeName)
	cp.ApprovedUsd = cloneFloatPtr(src.ApprovedUsd)
	cp.DecidedAt = cloneStringPtr(src.DecidedAt)
	cp.ExpiresAt = cloneStringPtr(src.ExpiresAt)
	cp.ApproverName = cloneStringPtr(src.ApproverName)
	cp.ApproverEmail = cloneStringPtr(src.ApproverEmail)
	cp.DecisionNote = cloneStringPtr(src.DecisionNote)
	return &cp
}

type BrokerPersonalUsageResponse struct {
	User               BrokerUsageUser           `json:"user"`
	Currency           BrokerUsageCurrency       `json:"currency"`
	Limits             BrokerUsageLimits         `json:"limits"`
	SharedPoolNotice   *BrokerSharedPoolNotice   `json:"sharedPoolNotice,omitempty"`
	LatestTopUpRequest *BrokerLatestTopUpRequest `json:"latestTopUpRequest,omitempty"`
	LimitingScope      *string                   `json:"limitingScope,omitempty"`
	LimitingTeamID     *string                   `json:"limitingTeamId,omitempty"`
	LimitingTeamName   *string                   `json:"limitingTeamName,omitempty"`
	Windows            BrokerUsageWindows        `json:"windows"`
	DailyBurn14d       []BrokerDailyBurnPoint    `json:"dailyBurn14d"`
	TopModels          []BrokerTopModel          `json:"topModels"`
	TopTools           []BrokerTopTool           `json:"topTools"`
	RecentRequests     []BrokerRecentRequest     `json:"recentRequests"`
	Devices            []BrokerEnrolledDevice    `json:"devices"`
	Links              BrokerUsageLinks          `json:"links"`
	CopilotSettings    *CopilotSettings          `json:"copilotSettings,omitempty"`
	ClaudeCodeSettings *BrokerClaudeCodeSettings `json:"claudeCodeSettings,omitempty"`
	CodexSettings      *BrokerCodexSettings      `json:"codexSettings,omitempty"`
	SyncedAt           string                    `json:"syncedAt"`
	DetailsLoaded      *bool                     `json:"detailsLoaded,omitempty"`
}

// resolveSharedPoolNotice extracts an active non-dollar shared guardrail notice from
// cloud.SharedPoolNotice (preferred) or falls back to TeamMonthly/BUMonthly status when
// actively downgraded/blocked. Returns nil when shared pools are healthy.
func resolveSharedPoolNotice(cloud *BrokerPersonalUsageResponse) *BrokerSharedPoolNotice {
	if cloud == nil {
		return nil
	}
	if n := cloud.SharedPoolNotice; n != nil {
		state := strings.ToLower(strings.TrimSpace(n.State))
		if state == "downgraded" || state == "blocked" {
			scope := strings.ToLower(strings.TrimSpace(n.Scope))
			if scope != "team" && scope != "bu" && scope != "org" {
				scope = "team"
			}
			return &BrokerSharedPoolNotice{
				Scope:              scope,
				ScopeName:          strings.TrimSpace(n.ScopeName),
				State:              state,
				DowngradeModelName: strings.TrimSpace(n.DowngradeModelName),
			}
		}
	}

	teamStatus := ""
	if cloud.Limits.TeamMonthly != nil {
		teamStatus = strings.ToLower(strings.TrimSpace(cloud.Limits.TeamMonthly.Status))
	}
	buStatus := ""
	if cloud.Limits.BUMonthly != nil {
		buStatus = strings.ToLower(strings.TrimSpace(cloud.Limits.BUMonthly.Status))
	}
	switch {
	case teamStatus == "blocked":
		return &BrokerSharedPoolNotice{Scope: "team", State: "blocked"}
	case buStatus == "blocked":
		return &BrokerSharedPoolNotice{Scope: "bu", State: "blocked"}
	case teamStatus == "downgraded":
		return &BrokerSharedPoolNotice{Scope: "team", State: "downgraded"}
	case buStatus == "downgraded":
		return &BrokerSharedPoolNotice{Scope: "bu", State: "downgraded"}
	default:
		return nil
	}
}

// formatSharedPoolNoticeLine returns a concise non-dollar terminal notice for an active
// shared pool guardrail, or "" when nil.
func formatSharedPoolNoticeLine(notice *BrokerSharedPoolNotice) string {
	if notice == nil {
		return ""
	}
	scopeLabel := "Team"
	switch notice.Scope {
	case "bu":
		scopeLabel = "Business unit"
	case "org":
		scopeLabel = "Organization"
	}
	if notice.State == "blocked" {
		return fmt.Sprintf("Note: %s shared budget reached its limit — ask your manager for a top-up.", scopeLabel)
	}
	if notice.DowngradeModelName != "" {
		return fmt.Sprintf("Note: %s shared budget is in Economy mode — frontier calls route to %s until reset.", scopeLabel, notice.DowngradeModelName)
	}
	return fmt.Sprintf("Note: %s shared budget is in Economy mode — frontier models are using a lower-cost model.", scopeLabel)
}

// LocalCallRecord holds metadata-only telemetry for a proxied LLM request.
// Prompt text, response bodies, refresh tokens, and access tokens are NEVER stored.
// Emits canonical `costUsd` and `statusCode` alongside backward-compatible
// `estimatedCostUsd` and `httpStatus` aliases for seamless Go <-> VSIX interop.
type LocalCallRecord struct {
	RequestID         string  `json:"requestId"`
	Timestamp         string  `json:"timestamp"`
	RequestedModel    string  `json:"requestedModel"`
	ServedModel       string  `json:"servedModel"`
	BudgetAction      string  `json:"budgetAction"`
	TriggeredScope    string  `json:"triggeredScope,omitempty"`
	ErrorCode         string  `json:"errorCode,omitempty"`
	BlockCategory     string  `json:"blockCategory,omitempty"`
	BlockReasonLabel  string  `json:"blockReasonLabel,omitempty"`
	RetryAfterSec     int     `json:"retryAfterSec,omitempty"`
	StatusCode        int     `json:"statusCode"`
	HTTPStatus        int     `json:"httpStatus"`
	InputTokens       int64   `json:"inputTokens"`
	CachedInputTokens int64   `json:"cachedInputTokens"`
	OutputTokens      int64   `json:"outputTokens"`
	ThinkingTokens    int64   `json:"thinkingTokens"`
	TotalTokens       int64   `json:"totalTokens"`
	CostUsd           float64 `json:"costUsd"`
	EstimatedCostUsd  float64 `json:"estimatedCostUsd"`
	LatencyMs         int64   `json:"latencyMs"`
	TokensPerSec      float64 `json:"tokensPerSec"`
	TraceID           string  `json:"traceId,omitempty"`
}

// UnmarshalJSON accepts both canonical (`costUsd`, `statusCode`) and legacy
// (`estimatedCostUsd`, `httpStatus`) fields from either a Go or VSIX proxy.
func (r *LocalCallRecord) UnmarshalJSON(data []byte) error {
	type alias LocalCallRecord
	var aux alias
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	if aux.CostUsd == 0 && aux.EstimatedCostUsd != 0 {
		aux.CostUsd = aux.EstimatedCostUsd
	} else if aux.EstimatedCostUsd == 0 && aux.CostUsd != 0 {
		aux.EstimatedCostUsd = aux.CostUsd
	}
	if aux.StatusCode == 0 && aux.HTTPStatus != 0 {
		aux.StatusCode = aux.HTTPStatus
	} else if aux.HTTPStatus == 0 && aux.StatusCode != 0 {
		aux.HTTPStatus = aux.StatusCode
	}
	*r = LocalCallRecord(aux)
	return nil
}

// LocalSessionUsage matches the shared /_agy_connect/usage `localSession` contract.
type LocalSessionUsage struct {
	StartedAt               string            `json:"startedAt"`
	RequestCount            int64             `json:"requestCount"`
	TotalTokens             int64             `json:"totalTokens"`
	InputTokens             int64             `json:"inputTokens"`
	CachedInputTokens       int64             `json:"cachedInputTokens"`
	OutputTokens            int64             `json:"outputTokens"`
	ThinkingTokens          int64             `json:"thinkingTokens"`
	EstimatedSpendUsd       float64           `json:"estimatedSpendUsd"`
	LiveTokensPerSec        float64           `json:"liveTokensPerSec"`
	LastModel               string            `json:"lastModel"`
	LastBudgetAction        string            `json:"lastBudgetAction"`
	LastErrorCode           string            `json:"lastErrorCode,omitempty"`
	LastBlockCategory       string            `json:"lastBlockCategory,omitempty"`
	LastTriggeredScope      string            `json:"lastTriggeredScope,omitempty"`
	LastBlockReasonLabel    string            `json:"lastBlockReasonLabel,omitempty"`
	LastRetryAfterSec       int               `json:"lastRetryAfterSec,omitempty"`
	LastRateLimitedAt       *string           `json:"lastRateLimitedAt,omitempty"`
	LastHeaderAt            *string           `json:"lastHeaderAt,omitempty"`
	LastHeaderSpendUsd      *float64          `json:"lastHeaderSpendUsd"`
	LastHeaderLimitUsd      *float64          `json:"lastHeaderLimitUsd"`
	LastHeaderPct           *float64          `json:"lastHeaderPct"`
	LastHeaderDailySpendUsd *float64          `json:"lastHeaderDailySpendUsd"`
	LastHeaderDailyLimitUsd *float64          `json:"lastHeaderDailyLimitUsd,omitempty"`
	LastHeaderDailyUncapped bool              `json:"lastHeaderDailyUncapped,omitempty"`
	LastHeaderDailyPct      *float64          `json:"lastHeaderDailyPct"`
	LastCallAt              *string           `json:"lastCallAt"`
	OtlpForwardedCount      int64             `json:"otlpForwardedCount"`
	LastOtlpSuccessAt       *string           `json:"lastOtlpSuccessAt,omitempty"`
	RecentCalls             []LocalCallRecord `json:"recentCalls"`
}

// LocalUsageResponse is returned by loopback GET /_agy_connect/usage.
type LocalUsageResponse struct {
	OK              bool                         `json:"ok"`
	Source          string                       `json:"source"`
	Cloud           *BrokerPersonalUsageResponse `json:"cloud"`
	LocalSession    LocalSessionUsage            `json:"localSession"`
	LastCloudSyncAt *string                      `json:"lastCloudSyncAt"`
	LastCloudError  *string                      `json:"lastCloudError"`
	Stale           bool                         `json:"stale"`
}

type cloudRefreshFlight struct {
	done           chan struct{}
	includeDetails bool
	err            error
}

// UsageTracker passively taps proxied LLM inference responses and runs a throttled
// DPoP cloud poller against GET <brokerUrl>/me/usage.
type UsageTracker struct {
	mu                 sync.Mutex
	tokens             *TokenManager
	httpClient         *http.Client
	nowFn              func() time.Time
	debounceDuration   time.Duration
	idlePollInterval   time.Duration
	minPollInterval    time.Duration
	detailPollInterval time.Duration

	startedAt      time.Time
	session        LocalSessionUsage
	recentCallTS   []time.Time // timestamps of recent local calls for adaptive burn-rate
	localReqSeq    atomic.Uint64
	cloud          *BrokerPersonalUsageResponse
	lastSyncTime   time.Time
	lastDetailSync time.Time
	lastCloudErr   string
	inFlightSync   *cloudRefreshFlight
	pollerRunning  bool
	pollerCancel   context.CancelFunc
	debounceTimer  *time.Timer
	wakeCh         chan struct{}
	closed         bool
}

func NewUsageTracker(tokens *TokenManager, httpClient *http.Client) *UsageTracker {
	if httpClient == nil {
		httpClient = newUpstreamHTTPClient()
	}
	nowFn := func() time.Time { return time.Now().UTC() }
	if tokens != nil && tokens.nowFn != nil {
		nowFn = tokens.nowFn
	}
	started := nowFn()
	return &UsageTracker{
		tokens:             tokens,
		httpClient:         httpClient,
		nowFn:              nowFn,
		debounceDuration:   defaultPostCallDebounce,
		idlePollInterval:   defaultIdlePollInterval,
		minPollInterval:    defaultMinPollInterval,
		detailPollInterval: defaultDetailPollInterval,
		startedAt:          started,
		session: LocalSessionUsage{
			StartedAt:   started.Format(time.RFC3339),
			RecentCalls: []LocalCallRecord{},
		},
		wakeCh: make(chan struct{}, 1),
	}
}

func (u *UsageTracker) now() time.Time {
	if u != nil && u.nowFn != nil {
		return u.nowFn()
	}
	if u != nil && u.tokens != nil {
		return u.tokens.now()
	}
	return time.Now().UTC()
}

// Start launches the adaptive burn-rate background poller. Calling Start multiple times is safe.
func (u *UsageTracker) Start(ctx context.Context) {
	if u == nil {
		return
	}
	u.mu.Lock()
	if u.pollerRunning || u.closed {
		u.mu.Unlock()
		return
	}
	runCtx, cancel := context.WithCancel(ctx)
	u.pollerRunning = true
	u.pollerCancel = cancel
	u.mu.Unlock()

	go u.pollLoop(runCtx)
}

// Close stops the background poller and cancels any pending post-call debounce timer.
func (u *UsageTracker) Close() {
	if u == nil {
		return
	}
	u.mu.Lock()
	u.closed = true
	cancel := u.pollerCancel
	u.pollerCancel = nil
	u.pollerRunning = false
	if u.debounceTimer != nil {
		u.debounceTimer.Stop()
		u.debounceTimer = nil
	}
	u.mu.Unlock()

	if cancel != nil {
		cancel()
	}
}

func (u *UsageTracker) pollLoop(ctx context.Context) {
	// Perform an initial summary cloud sync shortly after startup so /_agy_connect/usage is warm.
	syncCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	_ = u.refresh(syncCtx, false, false)
	cancel()

	for {
		interval := u.ComputeAdaptivePollInterval()
		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-u.wakeCh:
			timer.Stop()
			// Explicit post-mutation refresh (for example after a budget top-up).
			rCtx, rCancel := context.WithTimeout(ctx, 15*time.Second)
			_ = u.refresh(rCtx, false, true)
			rCancel()
		case <-timer.C:
			rCtx, rCancel := context.WithTimeout(ctx, 15*time.Second)
			_ = u.refresh(rCtx, false, false)
			rCancel()
		}
	}
}

func (u *UsageTracker) scheduleDebouncedRefreshLocked() {
	if !u.pollerRunning || u.closed {
		return
	}
	delay := u.debounceDuration
	if delay <= 0 {
		delay = defaultPostCallDebounce
	}
	if u.debounceTimer != nil {
		u.debounceTimer.Reset(delay)
		return
	}
	u.debounceTimer = time.AfterFunc(delay, func() {
		u.mu.Lock()
		running := u.pollerRunning && !u.closed
		u.mu.Unlock()
		if !running {
			return
		}
		select {
		case u.wakeCh <- struct{}{}:
		default:
		}
	})
}

func (u *UsageTracker) effectiveMinPollIntervalLocked() time.Duration {
	if u.minPollInterval > 0 {
		return u.minPollInterval
	}
	return defaultMinPollInterval
}

func (u *UsageTracker) effectiveDetailPollIntervalLocked() time.Duration {
	if u.detailPollInterval > 0 {
		return u.detailPollInterval
	}
	return defaultDetailPollInterval
}

// ComputeAdaptivePollInterval returns the automatic background poll interval.
// Background refreshes stay at or above minPollInterval (default 5m) because
// live budget state is updated from X-AGY-User-* headers on each model answer.
func (u *UsageTracker) ComputeAdaptivePollInterval() time.Duration {
	u.mu.Lock()
	defer u.mu.Unlock()

	idle := u.idlePollInterval
	if idle <= 0 {
		idle = defaultIdlePollInterval
	}
	minInt := u.effectiveMinPollIntervalLocked()
	if minInt > idle {
		idle = minInt
	}

	interval := idle
	now := u.now()

	// 1. Recent local activity accelerates refresh cadence.
	recent2m := 0
	for _, ts := range u.recentCallTS {
		if now.Sub(ts) <= 2*time.Minute {
			recent2m++
		}
	}
	if recent2m >= 3 {
		interval = minDuration(interval, 45*time.Second)
	} else if recent2m >= 1 {
		interval = minDuration(interval, 60*time.Second)
	}

	// 2. Budget utilization headroom from both live headers and authoritative cloud limits.
	maxPct := 0.0
	if u.session.LastHeaderPct != nil && *u.session.LastHeaderPct > maxPct {
		maxPct = *u.session.LastHeaderPct
	}
	if u.session.LastHeaderDailyPct != nil && *u.session.LastHeaderDailyPct > maxPct {
		maxPct = *u.session.LastHeaderDailyPct
	}
	action := strings.ToLower(strings.TrimSpace(u.session.LastBudgetAction))
	if action == "downgraded" || action == "blocked" {
		interval = minDuration(interval, 30*time.Second)
	}

	if u.cloud != nil {
		if u.cloud.LatestTopUpRequest != nil && strings.EqualFold(strings.TrimSpace(u.cloud.LatestTopUpRequest.Status), "pending") {
			return 30 * time.Second
		}
		for _, scope := range []*BrokerUsageLimitScope{
			u.cloud.Limits.Daily,
			u.cloud.Limits.Monthly,
		} {
			if scope == nil || scope.Uncapped || scope.Redacted {
				continue
			}
			if scope.UtilizationPct > maxPct {
				maxPct = scope.UtilizationPct
			}
			// Estimate time-to-exhaustion from session burn rate.
			if lim, ok := scope.EffectiveLimit(); ok && u.session.EstimatedSpendUsd > 0 {
				elapsedHours := now.Sub(u.startedAt).Hours()
				if elapsedHours < 0.05 {
					elapsedHours = 0.05
				}
				burnPerHour := u.session.EstimatedSpendUsd / elapsedHours
				remainingUsd := lim - scope.SpendUsd
				if burnPerHour > 0 && remainingUsd >= 0 {
					hoursLeft := remainingUsd / burnPerHour
					if hoursLeft <= 0.25 {
						interval = minDuration(interval, 30*time.Second)
					} else if hoursLeft <= 1.0 {
						interval = minDuration(interval, 60*time.Second)
					}
				}
			}
		}
		if resolveSharedPoolNotice(u.cloud) != nil {
			interval = minDuration(interval, 30*time.Second)
		}
	}

	switch {
	case maxPct >= 90:
		interval = minDuration(interval, 30*time.Second)
	case maxPct >= 80:
		interval = minDuration(interval, 45*time.Second)
	case maxPct >= 70:
		interval = minDuration(interval, 60*time.Second)
	case maxPct >= 50:
		interval = minDuration(interval, 2*time.Minute)
	}

	if interval < minInt {
		interval = minInt
	}
	if interval > idle {
		interval = idle
	}
	return interval
}

func minDuration(a, b time.Duration) time.Duration {
	if a < b {
		return a
	}
	return b
}

// TriggerDebouncedRefresh schedules a post-mutation debounced cloud usage refresh
// when the background poller is running (e.g. after submitting a budget top-up).
func (u *UsageTracker) TriggerDebouncedRefresh() {
	if u == nil {
		return
	}
	u.mu.Lock()
	u.scheduleDebouncedRefreshLocked()
	u.mu.Unlock()
}

// RefreshNow performs an immediate single-flight DPoP-authenticated GET <brokerUrl>/me/usage
// summary fetch (without ?details=1).
func (u *UsageTracker) RefreshNow(ctx context.Context) error {
	return u.refresh(ctx, false, true)
}

func (u *UsageTracker) refresh(ctx context.Context, includeDetails bool, force bool) error {
	if u == nil || u.tokens == nil {
		return errors.New("usage tracker has no token manager")
	}

	var flight *cloudRefreshFlight
	for {
		u.mu.Lock()
		if !force {
			now := u.now()
			if includeDetails {
				if !u.lastDetailSync.IsZero() && now.Sub(u.lastDetailSync) < u.effectiveDetailPollIntervalLocked() {
					u.mu.Unlock()
					return nil
				}
			} else {
				if !u.lastSyncTime.IsZero() && now.Sub(u.lastSyncTime) < u.effectiveMinPollIntervalLocked() {
					u.mu.Unlock()
					return nil
				}
			}
		}
		if u.inFlightSync != nil {
			existing := u.inFlightSync
			u.mu.Unlock()
			select {
			case <-existing.done:
				if existing.err != nil || !includeDetails || existing.includeDetails {
					return existing.err
				}
				continue
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		flight = &cloudRefreshFlight{
			done:           make(chan struct{}),
			includeDetails: includeDetails,
		}
		u.inFlightSync = flight
		u.mu.Unlock()
		break
	}

	resp, err := fetchBrokerPersonalUsage(ctx, u.tokens, u.httpClient, u.now, includeDetails)

	u.mu.Lock()
	if err == nil && resp != nil {
		syncTime := u.now()
		if !includeDetails && u.cloud != nil && resp.DetailsLoaded != nil && !*resp.DetailsLoaded {
			if len(resp.DailyBurn14d) == 0 && len(u.cloud.DailyBurn14d) > 0 {
				resp.DailyBurn14d = u.cloud.DailyBurn14d
			}
			if len(resp.TopModels) == 0 && len(u.cloud.TopModels) > 0 {
				resp.TopModels = u.cloud.TopModels
			}
			if len(resp.TopTools) == 0 && len(u.cloud.TopTools) > 0 {
				resp.TopTools = u.cloud.TopTools
			}
			if len(resp.RecentRequests) == 0 && len(u.cloud.RecentRequests) > 0 {
				resp.RecentRequests = u.cloud.RecentRequests
			}
			// Preserve previously fetched detailed window counts/tokens/rolling14d when the
			// server returns a lightweight summary payload (detailsLoaded=false).
			prev := u.cloud.Windows
			if resp.Windows.Rolling14d.RequestCount == 0 && prev.Rolling14d.RequestCount > 0 {
				resp.Windows.Rolling14d = prev.Rolling14d
			}
			if resp.Windows.Today.RequestCount == 0 && prev.Today.RequestCount > 0 {
				kept := prev.Today
				if resp.Windows.Today.SpendUsd > 0 {
					kept.SpendUsd = resp.Windows.Today.SpendUsd
				}
				resp.Windows.Today = kept
			}
			if resp.Windows.Month.RequestCount == 0 && prev.Month.RequestCount > 0 {
				kept := prev.Month
				if resp.Windows.Month.SpendUsd > 0 {
					kept.SpendUsd = resp.Windows.Month.SpendUsd
				}
				resp.Windows.Month = kept
			}
		}
		u.cloud = resp
		u.lastSyncTime = syncTime
		if includeDetails {
			u.lastDetailSync = syncTime
		}
		u.lastCloudErr = ""

		// Clear sticky local blocked / rate_limited / policy_blocked state when a fresh
		// cloud sync confirms daily allowance, optional monthly cap, and shared pools are not blocked.
		if cloudConfirmsNotBlocked(resp) {
			curAction := strings.ToLower(strings.TrimSpace(u.session.LastBudgetAction))
			isNewerThanCall := true
			if u.session.LastCallAt != nil && strings.TrimSpace(*u.session.LastCallAt) != "" {
				if callTS, parseErr := parseISO8601(*u.session.LastCallAt); parseErr == nil {
					effCloudTS := syncTime
					if resp.SyncedAt != "" {
						if respTS, rErr := parseISO8601(resp.SyncedAt); rErr == nil && respTS.After(effCloudTS) {
							effCloudTS = respTS
						}
					}
					isNewerThanCall = effCloudTS.After(callTS)
				}
			}
			nextHealthy := "allowed"
			if cloudConfirmsDowngraded(resp) {
				nextHealthy = "downgraded"
			}
			if curAction == "rate_limited" || curAction == "policy_blocked" ||
				(curAction == "blocked" && isNewerThanCall) {
				u.session.LastBudgetAction = nextHealthy
				u.session.LastErrorCode = ""
				u.session.LastBlockCategory = ""
				u.session.LastTriggeredScope = ""
				u.session.LastBlockReasonLabel = ""
				u.session.LastRetryAfterSec = 0
				u.session.LastRateLimitedAt = nil
			}
		}
	} else if err != nil {
		u.lastCloudErr = err.Error()
	}
	var syncedCopilotSettings *CopilotSettings
	var syncedClaudeCodeSettings *BrokerClaudeCodeSettings
	var syncedCodexSettings *BrokerCodexSettings
	if err == nil && resp != nil {
		if resp.CopilotSettings != nil {
			syncedCopilotSettings = cloneCopilotSettings(resp.CopilotSettings)
		}
		if resp.ClaudeCodeSettings != nil {
			syncedClaudeCodeSettings = cloneClaudeCodeSettings(resp.ClaudeCodeSettings)
		}
		if resp.CodexSettings != nil {
			syncedCodexSettings = cloneCodexSettings(resp.CodexSettings)
		}
	}
	tokens := u.tokens
	flight.err = err
	u.inFlightSync = nil
	close(flight.done)
	u.mu.Unlock()
	if syncedCopilotSettings != nil && tokens != nil {
		tokens.SetCopilotSettings(syncedCopilotSettings)
	}
	if syncedClaudeCodeSettings != nil && tokens != nil {
		tokens.SetClaudeCodeSettings(syncedClaudeCodeSettings)
	}
	if syncedCodexSettings != nil && tokens != nil {
		tokens.SetCodexSettings(syncedCodexSettings)
	}

	return err
}

// fetchBrokerPersonalUsage calls GET <brokerUrl>/me/usage (with optional ?details=1).
func fetchBrokerPersonalUsage(
	ctx context.Context,
	tokens *TokenManager,
	httpClient *http.Client,
	nowFn func() time.Time,
	includeDetails bool,
) (*BrokerPersonalUsageResponse, error) {
	if tokens == nil {
		return nil, errors.New("token manager required")
	}
	brokerURL := strings.TrimRight(strings.TrimSpace(tokens.BrokerURL()), "/")
	if brokerURL == "" {
		return nil, errors.New("brokerUrl is not configured")
	}
	endpoint := brokerURL + "/me/usage"
	query := ""
	if includeDetails {
		query = "details=1"
	}

	status, _, body, err := getWithDeviceToken(ctx, tokens, httpClient, nowFn, endpoint, query, nil)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d from %s: %s", status, endpoint, strings.TrimSpace(string(body)))
	}
	var parsed BrokerPersonalUsageResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("parse /me/usage response: %w", err)
	}
	return &parsed, nil
}

// getWithDeviceToken sends a GET with Bearer agy_bt_ + ES256 DPoP (ath). On HTTP 401, it invalidates
// the cached RAM token once and retries with a fresh token.
func getWithDeviceToken(
	ctx context.Context,
	tokens *TokenManager,
	httpClient *http.Client,
	nowFn func() time.Time,
	endpoint string,
	query string,
	extraHeaders map[string]string,
) (status int, headers http.Header, body []byte, err error) {
	if httpClient == nil {
		httpClient = newUpstreamHTTPClient()
	}
	signNowFn := nowFn
	if signNowFn == nil {
		signNowFn = tokens.dpopNow
	}
	requestURL := endpoint
	if query != "" {
		requestURL += "?" + query
	}

	for attempt := 0; ; attempt++ {
		accessToken, err := tokens.GetToken(ctx)
		if err != nil {
			return 0, nil, nil, fmt.Errorf("acquire broker token: %w", err)
		}

		// Sign the DPoP proof against the query-free endpoint per RFC 9449 Section 4.2.
		dpopProof, err := SignDPoPProof(tokens.PrivateKey(), http.MethodGet, endpoint, accessToken, signNowFn())
		if err != nil {
			return 0, nil, nil, fmt.Errorf("sign DPoP proof for %s: %w", endpoint, err)
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, requestURL, nil)
		if err != nil {
			return 0, nil, nil, fmt.Errorf("create request for %s: %w", endpoint, err)
		}
		req.Header.Set("Authorization", "Bearer "+accessToken)
		req.Header.Set("DPoP", dpopProof)
		req.Header.Set("Accept", "application/json")
		req.Header.Set("X-AGY-Client-Version", Version)
		for name, value := range extraHeaders {
			req.Header.Set(name, value)
		}

		resp, err := httpClient.Do(req)
		if err != nil {
			return 0, nil, nil, fmt.Errorf("GET %s failed: %w", endpoint, err)
		}
		tokens.RecordServerDateFromResponse(resp)
		bodyBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		resp.Body.Close()
		if readErr != nil {
			return 0, nil, nil, fmt.Errorf("read response from %s: %w", endpoint, readErr)
		}
		if resp.StatusCode == http.StatusUnauthorized && attempt == 0 {
			tokens.Invalidate(accessToken)
			continue
		}
		return resp.StatusCode, resp.Header, bodyBytes, nil
	}
}

// Snapshot returns a thread-safe deep-enough copy of LocalUsageResponse for /_agy_connect/usage.
func (u *UsageTracker) Snapshot() LocalUsageResponse {
	u.mu.Lock()
	defer u.mu.Unlock()

	sessionCopy := u.session
	sessionCopy.RecentCalls = make([]LocalCallRecord, len(u.session.RecentCalls))
	copy(sessionCopy.RecentCalls, u.session.RecentCalls)
	sessionCopy.LastHeaderSpendUsd = cloneFloatPtr(u.session.LastHeaderSpendUsd)
	sessionCopy.LastHeaderLimitUsd = cloneFloatPtr(u.session.LastHeaderLimitUsd)
	sessionCopy.LastHeaderPct = cloneFloatPtr(u.session.LastHeaderPct)
	sessionCopy.LastHeaderDailySpendUsd = cloneFloatPtr(u.session.LastHeaderDailySpendUsd)
	sessionCopy.LastHeaderDailyLimitUsd = cloneFloatPtr(u.session.LastHeaderDailyLimitUsd)
	sessionCopy.LastHeaderDailyPct = cloneFloatPtr(u.session.LastHeaderDailyPct)
	sessionCopy.LastHeaderAt = cloneStringPtr(u.session.LastHeaderAt)
	sessionCopy.LastRateLimitedAt = cloneStringPtr(u.session.LastRateLimitedAt)
	sessionCopy.LastCallAt = cloneStringPtr(u.session.LastCallAt)
	sessionCopy.LastOtlpSuccessAt = cloneStringPtr(u.session.LastOtlpSuccessAt)

	var cloudCopy *BrokerPersonalUsageResponse
	if u.cloud != nil {
		cp := *u.cloud
		if u.cloud.SharedPoolNotice != nil {
			np := *u.cloud.SharedPoolNotice
			cp.SharedPoolNotice = &np
		}
		cp.LatestTopUpRequest = cloneLatestTopUpRequest(u.cloud.LatestTopUpRequest)
		cp.LimitingScope = cloneStringPtr(u.cloud.LimitingScope)
		cp.LimitingTeamID = cloneStringPtr(u.cloud.LimitingTeamID)
		cp.LimitingTeamName = cloneStringPtr(u.cloud.LimitingTeamName)
		if u.cloud.CopilotSettings != nil {
			cp.CopilotSettings = cloneCopilotSettings(u.cloud.CopilotSettings)
		}
		if u.cloud.ClaudeCodeSettings != nil {
			cp.ClaudeCodeSettings = cloneClaudeCodeSettings(u.cloud.ClaudeCodeSettings)
		}
		if u.cloud.CodexSettings != nil {
			cp.CodexSettings = cloneCodexSettings(u.cloud.CodexSettings)
		}
		cloudCopy = &cp
	}

	source := "local_only"
	if cloudCopy != nil {
		source = "cloud+local"
	}

	var lastSyncPtr *string
	if !u.lastSyncTime.IsZero() {
		ts := u.lastSyncTime.UTC().Format(time.RFC3339)
		lastSyncPtr = &ts
	}
	var lastErrPtr *string
	if strings.TrimSpace(u.lastCloudErr) != "" {
		msg := u.lastCloudErr
		lastErrPtr = &msg
	}

	stale := false
	if cloudCopy != nil && !u.lastSyncTime.IsZero() {
		if u.now().Sub(u.lastSyncTime) > defaultCloudStaleThreshold || u.lastCloudErr != "" {
			stale = true
		}
	} else if u.lastCloudErr != "" {
		stale = true
	}

	return LocalUsageResponse{
		OK:              true,
		Source:          source,
		Cloud:           cloudCopy,
		LocalSession:    sessionCopy,
		LastCloudSyncAt: lastSyncPtr,
		LastCloudError:  lastErrPtr,
		Stale:           stale,
	}
}

// HandleUsageEndpoint serves GET /_agy_connect/usage (caller must already enforce
// loopback Host, Origin/CSRF, path-traversal, and constant-time X-AGY-Local-Secret).
func (u *UsageTracker) HandleUsageEndpoint(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	q := r.URL.Query()
	refreshParam := strings.ToLower(strings.TrimSpace(q.Get("refresh")))
	detailsParam := strings.ToLower(strings.TrimSpace(q.Get("details")))
	wantRefresh := refreshParam == "1" || refreshParam == "true"
	wantDetails := detailsParam == "1" || detailsParam == "true"
	if wantRefresh || wantDetails {
		refreshCtx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		_ = u.refresh(refreshCtx, wantDetails, wantRefresh)
		cancel()
	}

	snap := u.Snapshot()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(snap)
}

// RecordOTLPForward records an upstream OTLP telemetry forward attempt.
// On HTTP 2xx, it increments otlpForwardedCount and updates lastOtlpSuccessAt.
func (u *UsageTracker) RecordOTLPForward(statusCode int) {
	if u == nil {
		return
	}
	if statusCode >= 200 && statusCode < 300 {
		ts := u.now().UTC().Format(time.RFC3339)
		u.mu.Lock()
		u.session.OtlpForwardedCount++
		u.session.LastOtlpSuccessAt = &ts
		u.mu.Unlock()
	}
}

// SnapshotOTLPStats returns the thread-safe OTLP forwarded count and last success timestamp.
func (u *UsageTracker) SnapshotOTLPStats() (count int64, lastSuccessAt string) {
	if u == nil {
		return 0, ""
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.session.LastOtlpSuccessAt != nil {
		lastSuccessAt = *u.session.LastOtlpSuccessAt
	}
	return u.session.OtlpForwardedCount, lastSuccessAt
}

func isOTLPTelemetryPath(cleanPath string) bool {
	norm := strings.ToLower(strings.TrimRight(strings.TrimLeft(cleanPath, "/"), "/"))
	return strings.HasPrefix(norm, "agy-otel/") ||
		norm == "agy-otel" ||
		norm == "v1/logs" ||
		norm == "v1/traces" ||
		norm == "v1/metrics"
}

// isTrackableInferenceCall determines whether a proxied request should be tracked
// as an LLM inference call (excluding OTLP telemetry & key management paths).
func isTrackableInferenceCall(method, cleanPath string, respHeaders http.Header) bool {
	if isOTLPTelemetryPath(cleanPath) || strings.HasPrefix(cleanPath, "key/") {
		return false
	}
	if respHeaders != nil {
		if strings.TrimSpace(respHeaders.Get("X-AGY-Budget-Action")) != "" ||
			strings.TrimSpace(respHeaders.Get("X-AGY-Served-Model")) != "" ||
			strings.TrimSpace(respHeaders.Get("X-AGY-User-Spend-Usd")) != "" ||
			strings.TrimSpace(respHeaders.Get("X-AGY-User-Daily-Spend-Usd")) != "" ||
			strings.TrimSpace(respHeaders.Get("X-AGY-Error-Code")) != "" ||
			strings.TrimSpace(respHeaders.Get("X-AGY-Block-Category")) != "" {
			return true
		}
	}
	if !strings.EqualFold(method, http.MethodPost) {
		return false
	}
	if cleanPath == "models" {
		return false
	}
	return strings.HasPrefix(cleanPath, "v1beta/") ||
		strings.HasPrefix(cleanPath, "v1beta1/") ||
		strings.HasPrefix(cleanPath, "v1/") ||
		strings.HasPrefix(cleanPath, "chat/") ||
		strings.HasPrefix(cleanPath, "models/")
}

// StreamUsageObserver passively collects metadata from an active proxied LLM stream.
// It keeps at most a 64 KB rolling tail buffer and discards all bytes upon Finish().
type StreamUsageObserver struct {
	tracker        *UsageTracker
	cleanPath      string
	startedAt      time.Time
	firstChunkAt   time.Time
	httpStatus     int
	reqModel       string
	servedModel    string
	budgetAction   string
	triggeredScope string
	errorCode      string
	blockCategory  string
	retryAfterSec  int
	requestID      string
	traceID        string

	hdrSpendUsd      *float64
	hdrLimitUsd      *float64
	hdrUncapped      bool
	hdrPct           *float64
	hdrDailySpendUsd *float64
	hdrDailyLimitUsd *float64
	hdrDailyUncapped bool
	hdrDailyPct      *float64

	tailBuf     []byte
	lineCarry   []byte
	streamUsage parsedTokenUsage
	finished    bool
}

type parsedTokenUsage struct {
	Found             bool
	Model             string
	InputTokens       int64
	CachedInputTokens int64
	OutputTokens      int64
	ThinkingTokens    int64
	TotalTokens       int64
}

// BeginCall creates a passive StreamUsageObserver for a proxied LLM call.
func (u *UsageTracker) BeginCall(
	cleanPath string,
	startedAt time.Time,
	httpStatus int,
	respHeaders http.Header,
) *StreamUsageObserver {
	if u == nil {
		return nil
	}
	obs := &StreamUsageObserver{
		tracker:    u,
		cleanPath:  cleanPath,
		startedAt:  startedAt,
		httpStatus: httpStatus,
	}

	if respHeaders != nil {
		obs.reqModel = strings.TrimSpace(respHeaders.Get("X-AGY-Requested-Model"))
		obs.servedModel = strings.TrimSpace(respHeaders.Get("X-AGY-Served-Model"))
		obs.budgetAction = strings.ToLower(strings.TrimSpace(respHeaders.Get("X-AGY-Budget-Action")))
		obs.triggeredScope = strings.TrimSpace(respHeaders.Get("X-AGY-Triggered-Scope"))
		obs.errorCode = strings.TrimSpace(respHeaders.Get("X-AGY-Error-Code"))
		if obs.errorCode == "" {
			obs.errorCode = strings.TrimSpace(respHeaders.Get("X-AGY-Rate-Limit-Reason"))
		}
		obs.blockCategory = normalizeBlockCategory(respHeaders.Get("X-AGY-Block-Category"))
		obs.retryAfterSec = parseRetryAfterSec(respHeaders.Get("Retry-After"), u.now())
		obs.requestID = strings.TrimSpace(respHeaders.Get("X-AGY-Request-Id"))
		obs.traceID = strings.TrimSpace(respHeaders.Get("X-AGY-Trace-Id"))

		if v, ok := parseOptionalFloat(respHeaders.Get("X-AGY-User-Spend-Usd")); ok {
			obs.hdrSpendUsd = floatPtr(v)
		}
		rawLimit := strings.TrimSpace(respHeaders.Get("X-AGY-User-Limit-Usd"))
		if strings.EqualFold(rawLimit, "uncapped") {
			obs.hdrUncapped = true
		} else if v, ok := parseOptionalFloat(rawLimit); ok {
			obs.hdrLimitUsd = floatPtr(v)
		}
		if v, ok := parseOptionalFloat(respHeaders.Get("X-AGY-User-Pct")); ok {
			obs.hdrPct = floatPtr(v)
		}
		if v, ok := parseOptionalFloat(respHeaders.Get("X-AGY-User-Daily-Spend-Usd")); ok {
			obs.hdrDailySpendUsd = floatPtr(v)
		}
		rawDailyLimit := strings.TrimSpace(respHeaders.Get("X-AGY-User-Daily-Limit-Usd"))
		if strings.EqualFold(rawDailyLimit, "uncapped") {
			obs.hdrDailyUncapped = true
		} else if v, ok := parseOptionalFloat(rawDailyLimit); ok {
			obs.hdrDailyLimitUsd = floatPtr(v)
		}
		if v, ok := parseOptionalFloat(respHeaders.Get("X-AGY-User-Daily-Pct")); ok {
			obs.hdrDailyPct = floatPtr(v)
		}
	}

	if obs.reqModel == "" {
		obs.reqModel = extractModelFromPath(cleanPath)
	}
	if obs.servedModel == "" {
		obs.servedModel = obs.reqModel
	}
	if obs.budgetAction == "" {
		if httpStatus == http.StatusTooManyRequests {
			obs.budgetAction = "blocked"
		} else if httpStatus >= 200 && httpStatus < 300 {
			obs.budgetAction = "allowed"
		}
	}

	return obs
}

// ObserveChunk inspects a response chunk passively (called AFTER flushing to client).
func (o *StreamUsageObserver) ObserveChunk(chunk []byte) {
	if o == nil || o.finished || len(chunk) == 0 {
		return
	}
	if o.firstChunkAt.IsZero() {
		o.firstChunkAt = o.tracker.now()
	}

	// 1. Maintain bounded 64 KB rolling tail buffer.
	if len(chunk) >= maxStreamTailBufferBytes {
		o.tailBuf = append(o.tailBuf[:0], chunk[len(chunk)-maxStreamTailBufferBytes:]...)
	} else {
		total := len(o.tailBuf) + len(chunk)
		if total > maxStreamTailBufferBytes {
			drop := total - maxStreamTailBufferBytes
			copy(o.tailBuf, o.tailBuf[drop:])
			o.tailBuf = o.tailBuf[:len(o.tailBuf)-drop]
		}
		o.tailBuf = append(o.tailBuf, chunk...)
	}

	// 2. Incrementally scan SSE lines so early Anthropic message_start usage isn't lost on long streams.
	data := chunk
	if len(o.lineCarry) > 0 {
		combined := make([]byte, 0, len(o.lineCarry)+len(chunk))
		combined = append(combined, o.lineCarry...)
		combined = append(combined, chunk...)
		o.lineCarry = o.lineCarry[:0]
		data = combined
	}

	for len(data) > 0 {
		idx := bytes.IndexByte(data, '\n')
		if idx < 0 {
			if len(data) <= maxStreamLineBufferBytes {
				o.lineCarry = append(o.lineCarry[:0], data...)
			}
			break
		}
		line := bytes.TrimSpace(data[:idx])
		data = data[idx+1:]
		if len(line) == 0 {
			continue
		}
		o.scanJSONLineIfUsage(line)
	}
}

func (o *StreamUsageObserver) scanJSONLineIfUsage(line []byte) {
	trimmed := line
	if bytes.HasPrefix(trimmed, []byte("data:")) {
		trimmed = bytes.TrimSpace(trimmed[5:])
	}
	if len(trimmed) < 2 || trimmed[0] != '{' {
		return
	}
	// Cheap pre-filter so we don't JSON-unmarshal every text delta token.
	if !bytes.Contains(trimmed, []byte("usage")) && !bytes.Contains(trimmed, []byte("usageMetadata")) {
		return
	}
	if parsed, ok := parseUsageJSONObject(trimmed); ok {
		o.streamUsage = mergeParsedUsage(o.streamUsage, parsed)
	}
}

// Finish finalizes token metrics, updates the ring buffer, and discards body bytes.
// Live budget state comes from X-AGY-User-* response headers rather than polling /me/usage after each call.
func (o *StreamUsageObserver) Finish() {
	if o == nil || o.finished {
		return
	}
	o.finished = true
	finishedAt := o.tracker.now()

	// Process any final carried line plus the bounded 64 KB tail buffer (for non-SSE JSON payloads).
	if len(o.lineCarry) > 0 {
		o.scanJSONLineIfUsage(bytes.TrimSpace(o.lineCarry))
	}
	if len(o.tailBuf) > 0 {
		if tailParsed, ok := parseUsageFromTailBuffer(o.tailBuf); ok {
			o.streamUsage = mergeParsedUsage(o.streamUsage, tailParsed)
		}
	}

	// Explicitly drop temporary stream byte buffers so zero response content persists in RAM.
	o.tailBuf = nil
	o.lineCarry = nil

	usage := o.streamUsage
	model := o.servedModel
	if model == "" && usage.Model != "" {
		model = usage.Model
	}
	if model == "" {
		model = o.reqModel
	}
	reqModel := o.reqModel
	if reqModel == "" {
		reqModel = model
	}

	latencyMs := finishedAt.Sub(o.startedAt).Milliseconds()
	if latencyMs < 0 {
		latencyMs = 0
	}

	genTokens := usage.OutputTokens + usage.ThinkingTokens
	tokPerSec := 0.0
	if genTokens > 0 {
		genDur := finishedAt.Sub(o.startedAt)
		if !o.firstChunkAt.IsZero() && finishedAt.Sub(o.firstChunkAt) >= 50*time.Millisecond {
			genDur = finishedAt.Sub(o.firstChunkAt)
		}
		if genDur < 10*time.Millisecond {
			genDur = 10 * time.Millisecond
		}
		tokPerSec = math.Round((float64(genTokens)/genDur.Seconds())*10) / 10
	}

	estCost := estimateTokenCostUSD(model, usage.InputTokens, usage.CachedInputTokens, usage.OutputTokens, usage.ThinkingTokens)
	reqID := o.requestID
	if reqID == "" {
		seq := o.tracker.localReqSeq.Add(1)
		reqID = fmt.Sprintf("local-%d-%d", finishedAt.Unix(), seq)
	}

	rawAction := strings.ToLower(strings.TrimSpace(o.budgetAction))
	isRejected := rawAction == "blocked" || rawAction == "rate_limited" || rawAction == "policy_blocked" ||
		o.httpStatus >= 400 || o.errorCode != ""
	var blockCat, blockLabel string
	recordAction := rawAction
	sessionAction := rawAction
	if isRejected {
		blockCat, blockLabel, _ = formatBlockReason(
			o.errorCode,
			o.blockCategory,
			o.triggeredScope,
			o.httpStatus,
			rawAction,
			o.retryAfterSec,
		)
		if recordAction == "" || recordAction == "rate_limited" || recordAction == "policy_blocked" {
			recordAction = "blocked"
		}
		switch blockCat {
		case "rate_limit":
			sessionAction = "rate_limited"
		case "budget":
			sessionAction = "blocked"
		default:
			sessionAction = "policy_blocked"
		}
	}

	tsISO := finishedAt.UTC().Format(time.RFC3339)
	rec := LocalCallRecord{
		RequestID:         reqID,
		Timestamp:         tsISO,
		RequestedModel:    reqModel,
		ServedModel:       model,
		BudgetAction:      recordAction,
		TriggeredScope:    o.triggeredScope,
		ErrorCode:         o.errorCode,
		BlockCategory:     blockCat,
		BlockReasonLabel:  blockLabel,
		RetryAfterSec:     o.retryAfterSec,
		StatusCode:        o.httpStatus,
		HTTPStatus:        o.httpStatus,
		InputTokens:       usage.InputTokens,
		CachedInputTokens: usage.CachedInputTokens,
		OutputTokens:      usage.OutputTokens,
		ThinkingTokens:    usage.ThinkingTokens,
		TotalTokens:       usage.TotalTokens,
		CostUsd:           estCost,
		EstimatedCostUsd:  estCost,
		LatencyMs:         latencyMs,
		TokensPerSec:      tokPerSec,
		TraceID:           o.traceID,
	}

	u := o.tracker
	u.mu.Lock()
	u.session.RequestCount++
	u.session.TotalTokens += rec.TotalTokens
	u.session.InputTokens += rec.InputTokens
	u.session.CachedInputTokens += rec.CachedInputTokens
	u.session.OutputTokens += rec.OutputTokens
	u.session.ThinkingTokens += rec.ThinkingTokens
	u.session.EstimatedSpendUsd = roundUSD(u.session.EstimatedSpendUsd + rec.EstimatedCostUsd)
	if rec.TokensPerSec > 0 {
		u.session.LiveTokensPerSec = rec.TokensPerSec
	}
	if rec.ServedModel != "" {
		u.session.LastModel = rec.ServedModel
	}

	switch sessionAction {
	case "rate_limited":
		u.session.LastBudgetAction = "rate_limited"
		u.session.LastErrorCode = o.errorCode
		u.session.LastBlockCategory = "rate_limit"
		u.session.LastTriggeredScope = o.triggeredScope
		u.session.LastBlockReasonLabel = blockLabel
		u.session.LastRetryAfterSec = o.retryAfterSec
		rlTS := tsISO
		u.session.LastRateLimitedAt = &rlTS
	case "blocked":
		u.session.LastBudgetAction = "blocked"
		u.session.LastErrorCode = o.errorCode
		u.session.LastBlockCategory = "budget"
		u.session.LastTriggeredScope = o.triggeredScope
		u.session.LastBlockReasonLabel = blockLabel
		u.session.LastRetryAfterSec = o.retryAfterSec
		u.session.LastRateLimitedAt = nil
	case "policy_blocked":
		u.session.LastBudgetAction = "policy_blocked"
		u.session.LastErrorCode = o.errorCode
		u.session.LastBlockCategory = blockCat
		u.session.LastTriggeredScope = o.triggeredScope
		u.session.LastBlockReasonLabel = blockLabel
		u.session.LastRetryAfterSec = o.retryAfterSec
		u.session.LastRateLimitedAt = nil
	default:
		if sessionAction != "" {
			u.session.LastBudgetAction = sessionAction
		}
		u.session.LastErrorCode = ""
		u.session.LastBlockCategory = ""
		u.session.LastTriggeredScope = ""
		u.session.LastBlockReasonLabel = ""
		u.session.LastRetryAfterSec = 0
		u.session.LastRateLimitedAt = nil
	}

	hasAnyUserHeader := o.hdrSpendUsd != nil || o.hdrUncapped || o.hdrLimitUsd != nil ||
		o.hdrPct != nil || o.hdrDailySpendUsd != nil || o.hdrDailyUncapped ||
		o.hdrDailyLimitUsd != nil || o.hdrDailyPct != nil
	if hasAnyUserHeader {
		hdrTS := tsISO
		u.session.LastHeaderAt = &hdrTS
	}
	if o.hdrSpendUsd != nil {
		u.session.LastHeaderSpendUsd = cloneFloatPtr(o.hdrSpendUsd)
	}
	if o.hdrUncapped {
		u.session.LastHeaderLimitUsd = nil
	} else if o.hdrLimitUsd != nil {
		u.session.LastHeaderLimitUsd = cloneFloatPtr(o.hdrLimitUsd)
	}
	if o.hdrPct != nil {
		u.session.LastHeaderPct = cloneFloatPtr(o.hdrPct)
	}
	if o.hdrDailySpendUsd != nil {
		u.session.LastHeaderDailySpendUsd = cloneFloatPtr(o.hdrDailySpendUsd)
	}
	if o.hdrDailyUncapped {
		u.session.LastHeaderDailyUncapped = true
		u.session.LastHeaderDailyLimitUsd = nil
	} else if o.hdrDailyLimitUsd != nil {
		u.session.LastHeaderDailyUncapped = false
		u.session.LastHeaderDailyLimitUsd = cloneFloatPtr(o.hdrDailyLimitUsd)
	}
	if o.hdrDailyPct != nil {
		u.session.LastHeaderDailyPct = cloneFloatPtr(o.hdrDailyPct)
	}
	lastAt := rec.Timestamp
	u.session.LastCallAt = &lastAt

	// Prepend newest call to bounded 50-entry ring buffer.
	if len(u.session.RecentCalls) >= maxLocalCallRingSize {
		copy(u.session.RecentCalls[1:], u.session.RecentCalls[:maxLocalCallRingSize-1])
		u.session.RecentCalls[0] = rec
	} else {
		u.session.RecentCalls = append([]LocalCallRecord{rec}, u.session.RecentCalls...)
	}

	// Keep recent timestamps (last 10m) for adaptive burn-rate polling.
	cutoff := finishedAt.Add(-10 * time.Minute)
	kept := u.recentCallTS[:0]
	for _, ts := range u.recentCallTS {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	u.recentCallTS = append(kept, finishedAt)
	u.mu.Unlock()
}

// parseUsageFromTailBuffer parses a bounded 64 KB buffer that may contain SSE lines,
// a single JSON object, or a JSON array of response chunks (e.g. Vertex REST array).
func parseUsageFromTailBuffer(buf []byte) (parsedTokenUsage, bool) {
	trimmed := bytes.TrimSpace(buf)
	if len(trimmed) == 0 {
		return parsedTokenUsage{}, false
	}

	// Case 1: Plain JSON object.
	if trimmed[0] == '{' {
		if u, ok := parseUsageJSONObject(trimmed); ok {
			return u, true
		}
	}

	// Case 2: JSON array of chunks (e.g. GenAI non-SSE streaming JSON array).
	if trimmed[0] == '[' {
		var items []json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err == nil {
			var acc parsedTokenUsage
			for _, item := range items {
				if u, ok := parseUsageJSONObject(item); ok {
					acc = mergeParsedUsage(acc, u)
				}
			}
			if acc.Found {
				return acc, true
			}
		}
	}

	// Case 3: SSE lines ("data: {...}") inside tail buffer.
	var acc parsedTokenUsage
	for _, rawLine := range bytes.Split(trimmed, []byte("\n")) {
		line := bytes.TrimSpace(rawLine)
		if bytes.HasPrefix(line, []byte("data:")) {
			line = bytes.TrimSpace(line[5:])
		}
		if len(line) < 2 || line[0] != '{' {
			continue
		}
		if !bytes.Contains(line, []byte("usage")) && !bytes.Contains(line, []byte("usageMetadata")) {
			continue
		}
		if u, ok := parseUsageJSONObject(line); ok {
			acc = mergeParsedUsage(acc, u)
		}
	}
	if acc.Found {
		return acc, true
	}

	// Case 4: Pretty-printed / truncated tail containing an embedded "usageMetadata" or "usage" object.
	for _, key := range [][]byte{[]byte(`"usageMetadata"`), []byte(`"usage"`)} {
		if idx := bytes.LastIndex(trimmed, key); idx >= 0 {
			sub := trimmed[idx+len(key):]
			braceStart := bytes.IndexByte(sub, '{')
			if braceStart >= 0 {
				if obj := extractBalancedJSONObject(sub[braceStart:]); len(obj) > 0 {
					wrapped := append([]byte(`{`), key...)
					wrapped = append(wrapped, ':')
					wrapped = append(wrapped, obj...)
					wrapped = append(wrapped, '}')
					if u, ok := parseUsageJSONObject(wrapped); ok {
						return u, true
					}
				}
			}
		}
	}

	return parsedTokenUsage{}, false
}

func extractBalancedJSONObject(b []byte) []byte {
	depth := 0
	inString := false
	escaped := false
	for i, ch := range b {
		if inString {
			if escaped {
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == '"' {
				inString = false
			}
			continue
		}
		switch ch {
		case '"':
			inString = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return b[:i+1]
			}
		}
	}
	return nil
}

// parseUsageJSONObject extracts token counts from GenAI, OpenAI, or Anthropic payloads.
func parseUsageJSONObject(raw []byte) (parsedTokenUsage, bool) {
	var envelope struct {
		Type         string `json:"type"`
		Model        string `json:"model"`
		ModelVersion string `json:"modelVersion"`

		// Google GenAI / Vertex AI
		UsageMetadata *struct {
			PromptTokenCount        int64 `json:"promptTokenCount"`
			CachedContentTokenCount int64 `json:"cachedContentTokenCount"`
			CandidatesTokenCount    int64 `json:"candidatesTokenCount"`
			ThoughtsTokenCount      int64 `json:"thoughtsTokenCount"`
			TotalTokenCount         int64 `json:"totalTokenCount"`
		} `json:"usageMetadata"`

		// OpenAI Chat/Responses & Anthropic message_delta / non-streaming
		Usage *struct {
			PromptTokens             int64 `json:"prompt_tokens"`
			CompletionTokens         int64 `json:"completion_tokens"`
			TotalTokens              int64 `json:"total_tokens"`
			InputTokens              int64 `json:"input_tokens"`
			OutputTokens             int64 `json:"output_tokens"`
			CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
			CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
			PromptTokensDetails      *struct {
				CachedTokens int64 `json:"cached_tokens"`
			} `json:"prompt_tokens_details"`
			InputTokensDetails *struct {
				CachedTokens int64 `json:"cached_tokens"`
			} `json:"input_tokens_details"`
			CompletionTokensDetails *struct {
				ReasoningTokens int64 `json:"reasoning_tokens"`
			} `json:"completion_tokens_details"`
			OutputTokensDetails *struct {
				ReasoningTokens int64 `json:"reasoning_tokens"`
			} `json:"output_tokens_details"`
		} `json:"usage"`

		// Anthropic message_start wrapper
		Message *struct {
			Model string `json:"model"`
			Usage *struct {
				InputTokens              int64 `json:"input_tokens"`
				OutputTokens             int64 `json:"output_tokens"`
				CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
				CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
			} `json:"usage"`
		} `json:"message"`
	}

	if err := json.Unmarshal(raw, &envelope); err != nil {
		return parsedTokenUsage{}, false
	}

	model := strings.TrimSpace(envelope.ModelVersion)
	if model == "" {
		model = strings.TrimSpace(envelope.Model)
	}
	if model == "" && envelope.Message != nil {
		model = strings.TrimSpace(envelope.Message.Model)
	}

	// 1. Google GenAI usageMetadata
	if um := envelope.UsageMetadata; um != nil {
		if um.PromptTokenCount > 0 || um.CandidatesTokenCount > 0 || um.TotalTokenCount > 0 || um.CachedContentTokenCount > 0 || um.ThoughtsTokenCount > 0 {
			cached := maxInt64(0, um.CachedContentTokenCount)
			uncached := maxInt64(0, um.PromptTokenCount-cached)
			out := maxInt64(0, um.CandidatesTokenCount)
			think := maxInt64(0, um.ThoughtsTokenCount)
			total := uncached + cached + out + think
			if um.TotalTokenCount > total {
				total = um.TotalTokenCount
			}
			return parsedTokenUsage{
				Found:             true,
				Model:             model,
				InputTokens:       uncached,
				CachedInputTokens: cached,
				OutputTokens:      out,
				ThinkingTokens:    think,
				TotalTokens:       total,
			}, true
		}
	}

	// 2. Anthropic message_start
	if envelope.Message != nil && envelope.Message.Usage != nil {
		au := envelope.Message.Usage
		if au.InputTokens > 0 || au.OutputTokens > 0 || au.CacheReadInputTokens > 0 || au.CacheCreationInputTokens > 0 {
			cached := maxInt64(0, au.CacheReadInputTokens)
			uncached := maxInt64(0, au.InputTokens) + maxInt64(0, au.CacheCreationInputTokens)
			out := maxInt64(0, au.OutputTokens)
			return parsedTokenUsage{
				Found:             true,
				Model:             model,
				InputTokens:       uncached,
				CachedInputTokens: cached,
				OutputTokens:      out,
				TotalTokens:       uncached + cached + out,
			}, true
		}
	}

	// 3. OpenAI or Anthropic top-level usage
	if u := envelope.Usage; u != nil {
		isAnthropic := envelope.Type == "message_delta" || envelope.Type == "message" ||
			u.CacheReadInputTokens > 0 || u.CacheCreationInputTokens > 0 ||
			(u.PromptTokens == 0 && u.CompletionTokens == 0 && u.TotalTokens == 0 && (u.InputTokens > 0 || u.OutputTokens > 0) && u.InputTokensDetails == nil && u.OutputTokensDetails == nil)

		if isAnthropic {
			if u.InputTokens > 0 || u.OutputTokens > 0 || u.CacheReadInputTokens > 0 || u.CacheCreationInputTokens > 0 {
				cached := maxInt64(0, u.CacheReadInputTokens)
				uncached := maxInt64(0, u.InputTokens) + maxInt64(0, u.CacheCreationInputTokens)
				out := maxInt64(0, u.OutputTokens)
				return parsedTokenUsage{
					Found:             true,
					Model:             model,
					InputTokens:       uncached,
					CachedInputTokens: cached,
					OutputTokens:      out,
					TotalTokens:       uncached + cached + out,
				}, true
			}
			return parsedTokenUsage{}, false
		}

		// OpenAI Chat Completions / Responses API
		promptTotal := u.PromptTokens
		if promptTotal == 0 {
			promptTotal = u.InputTokens
		}
		completionTotal := u.CompletionTokens
		if completionTotal == 0 {
			completionTotal = u.OutputTokens
		}
		var cached int64
		if u.PromptTokensDetails != nil {
			cached = maxInt64(0, u.PromptTokensDetails.CachedTokens)
		} else if u.InputTokensDetails != nil {
			cached = maxInt64(0, u.InputTokensDetails.CachedTokens)
		}
		var reasoning int64
		if u.CompletionTokensDetails != nil {
			reasoning = maxInt64(0, u.CompletionTokensDetails.ReasoningTokens)
		} else if u.OutputTokensDetails != nil {
			reasoning = maxInt64(0, u.OutputTokensDetails.ReasoningTokens)
		}

		if promptTotal > 0 || completionTotal > 0 || u.TotalTokens > 0 || cached > 0 || reasoning > 0 {
			uncached := maxInt64(0, promptTotal-cached)
			out := completionTotal
			if reasoning > 0 && completionTotal >= reasoning {
				out = completionTotal - reasoning
			}
			total := uncached + cached + out + reasoning
			if u.TotalTokens > total {
				total = u.TotalTokens
			}
			return parsedTokenUsage{
				Found:             true,
				Model:             model,
				InputTokens:       uncached,
				CachedInputTokens: cached,
				OutputTokens:      out,
				ThinkingTokens:    reasoning,
				TotalTokens:       total,
			}, true
		}
	}

	return parsedTokenUsage{}, false
}

func mergeParsedUsage(prev, next parsedTokenUsage) parsedTokenUsage {
	if !prev.Found {
		return next
	}
	if !next.Found {
		return prev
	}
	out := prev
	if next.Model != "" {
		out.Model = next.Model
	}
	if next.InputTokens > out.InputTokens {
		out.InputTokens = next.InputTokens
	}
	if next.CachedInputTokens > out.CachedInputTokens {
		out.CachedInputTokens = next.CachedInputTokens
	}
	if next.OutputTokens > out.OutputTokens {
		out.OutputTokens = next.OutputTokens
	}
	if next.ThinkingTokens > out.ThinkingTokens {
		out.ThinkingTokens = next.ThinkingTokens
	}
	sum := out.InputTokens + out.CachedInputTokens + out.OutputTokens + out.ThinkingTokens
	out.TotalTokens = maxInt64(sum, maxInt64(out.TotalTokens, next.TotalTokens))
	out.Found = true
	return out
}

func extractModelFromPath(cleanPath string) string {
	// Matches e.g. v1beta/models/gemini-4-hydrogen:streamGenerateContent or models/gemini-4-neon:generateContent
	idx := strings.Index(cleanPath, "models/")
	if idx < 0 {
		return ""
	}
	rest := cleanPath[idx+len("models/"):]
	if colon := strings.IndexByte(rest, ':'); colon >= 0 {
		rest = rest[:colon]
	}
	if slash := strings.IndexByte(rest, '/'); slash >= 0 {
		rest = rest[:slash]
	}
	return strings.TrimSpace(rest)
}

func estimateTokenCostUSD(model string, uncachedIn, cachedIn, out, thinking int64) float64 {
	if uncachedIn == 0 && cachedIn == 0 && out == 0 && thinking == 0 {
		return 0
	}
	m := strings.ToLower(strings.TrimSpace(model))
	// Per-1M token fallback rates (USD) aligned with VSIX usageTracker.js.
	inRate, cachedRate, outRate := 0.50, 0.125, 3.00
	switch {
	case strings.Contains(m, "hydrogen") || strings.Contains(m, "flash"):
		inRate, cachedRate, outRate = 0.30, 0.075, 2.50
	case strings.Contains(m, "neon") || strings.Contains(m, "pro"):
		inRate, cachedRate, outRate = 1.25, 0.3125, 10.00
	case strings.Contains(m, "carbon") || strings.Contains(m, "argon"):
		inRate, cachedRate, outRate = 2.50, 0.625, 15.00
	case strings.Contains(m, "opus"):
		inRate, cachedRate, outRate = 15.00, 1.50, 75.00
	case strings.Contains(m, "sonnet"):
		inRate, cachedRate, outRate = 3.00, 0.30, 15.00
	}
	cost := (float64(uncachedIn)*inRate +
		float64(cachedIn)*cachedRate +
		float64(out+thinking)*outRate) / 1_000_000.0
	return roundUSD(cost)
}

func roundUSD(v float64) float64 {
	return math.Round(v*1_000_000) / 1_000_000
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func parseOptionalFloat(raw string) (float64, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false
	}
	v, err := strconv.ParseFloat(trimmed, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, false
	}
	return v, true
}

func parseISO8601(raw string) (time.Time, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Time{}, errors.New("empty timestamp")
	}
	if t, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		return t, nil
	}
	return time.Parse(time.RFC3339, trimmed)
}

func parseRetryAfterSec(raw string, now time.Time) int {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0
	}
	if f, err := strconv.ParseFloat(trimmed, 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) && f > 0 {
		return int(math.Ceil(f))
	}
	if dt, err := http.ParseTime(trimmed); err == nil && dt.After(now) {
		secs := int(math.Ceil(dt.Sub(now).Seconds()))
		if secs > 0 {
			return secs
		}
	}
	return 0
}

func normalizeBlockCategory(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "budget", "rate_limit", "guardrail", "model_policy", "tool_policy", "system":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return ""
	}
}

func isKnownBudgetScope(scope string) bool {
	switch strings.ToLower(strings.TrimSpace(scope)) {
	case "user_daily", "user_monthly", "team_monthly", "bu_monthly", "org_monthly":
		return true
	default:
		return false
	}
}

func budgetScopeBlockLabel(scope string) string {
	switch strings.ToLower(strings.TrimSpace(scope)) {
	case "user_daily":
		return "Daily cap reached"
	case "team_monthly":
		return "Team pool reached"
	case "bu_monthly":
		return "BU pool reached"
	case "org_monthly":
		return "Org pool reached"
	case "user_monthly":
		return "Monthly cap reached"
	default:
		return "Budget cap reached"
	}
}

func isRateLimitBlock(errorCode, blockCategory, budgetAction string) bool {
	if strings.EqualFold(strings.TrimSpace(blockCategory), "rate_limit") ||
		strings.EqualFold(strings.TrimSpace(budgetAction), "rate_limited") {
		return true
	}
	code := strings.ToUpper(strings.TrimSpace(errorCode))
	if code == "" {
		return false
	}
	return code == "RATE_LIMIT_CONCURRENCY" ||
		code == "RATE_LIMIT_RPM" ||
		code == "RATE_LIMIT_TPM" ||
		code == "MAX_PARALLEL_REQUESTS" ||
		code == "REQUEST_TOKEN_LIMIT_EXCEEDED" ||
		strings.HasPrefix(code, "RATE_LIMIT_") ||
		strings.Contains(code, "CONCURRENCY")
}

// formatBlockReason classifies a gateway rejection into a canonical category, full human
// reason label, and concise short label (parity with packages/shared/src/blockReason.ts).
func formatBlockReason(errorCode, blockCategory, triggeredScope string, httpStatus int, budgetAction string, retryAfterSec int) (category, label, shortLabel string) {
	code := strings.ToUpper(strings.TrimSpace(errorCode))
	explicitCat := normalizeBlockCategory(blockCategory)
	scope := strings.ToLower(strings.TrimSpace(triggeredScope))
	action := strings.ToLower(strings.TrimSpace(budgetAction))

	if code != "" {
		switch {
		case code == "RATE_LIMIT_CONCURRENCY" || code == "MAX_PARALLEL_REQUESTS" || strings.Contains(code, "CONCURRENCY"):
			if retryAfterSec > 0 {
				return "rate_limit", fmt.Sprintf("Too many parallel calls (retry in %ds)", retryAfterSec), "Too many parallel calls"
			}
			return "rate_limit", "Too many parallel calls", "Too many parallel calls"
		case code == "RATE_LIMIT_RPM" || code == "RATE_LIMIT_TPM" || strings.HasPrefix(code, "RATE_LIMIT_") || code == "REQUEST_TOKEN_LIMIT_EXCEEDED":
			if retryAfterSec > 0 {
				return "rate_limit", fmt.Sprintf("Rate limit reached (retry in %ds)", retryAfterSec), "Rate limit reached"
			}
			return "rate_limit", "Rate limit reached (retry shortly)", "Rate limit reached"
		case strings.HasPrefix(code, "MODEL_ARMOR") || strings.Contains(code, "PROMPT_INJECTION") || code == "PROMPT_BLOCKED" || code == "CONTENT_BLOCKED":
			return "guardrail", "Blocked by Model Armor", "Model Armor"
		case code == "MODEL_DISABLED" || code == "MODEL_NOT_REGISTERED" || code == "MODEL_NOT_ALLOWED_FOR_SCOPE" || code == "MODEL_NOT_ALLOWED" || code == "MODEL_DEPRECATED":
			return "model_policy", "Model not allowed", "Model not allowed"
		case code == "MCP_SERVER_BLOCKED" || code == "TOOL_BLOCKED" || code == "TOOL_SCHEMA_LIMIT_EXCEEDED" || strings.HasPrefix(code, "MCP_") || strings.HasPrefix(code, "TOOL_"):
			return "tool_policy", "Tool blocked by policy", "Tool blocked"
		case code == "POLICIES_NOT_READY" || code == "REDIS_UNAVAILABLE" || code == "BUDGET_STORE_UNAVAILABLE":
			return "system", "Gateway syncing policies", "Gateway syncing"
		case code == "BUDGET_EXCEEDED" || strings.HasPrefix(code, "BUDGET_"):
			lbl := budgetScopeBlockLabel(scope)
			return "budget", lbl, lbl
		case code == "REQUEST_COST_LIMIT_EXCEEDED":
			return "budget", "Single-request cost limit reached", "Request cost limit"
		case code == "MAX_INPUT_TOKENS_EXCEEDED":
			return "budget", "Request token limit reached", "Token limit reached"
		}
	}

	if explicitCat != "" {
		switch explicitCat {
		case "rate_limit":
			if retryAfterSec > 0 {
				return "rate_limit", fmt.Sprintf("Rate limit reached (retry in %ds)", retryAfterSec), "Rate limit reached"
			}
			return "rate_limit", "Rate limit reached (retry shortly)", "Rate limit reached"
		case "guardrail":
			return "guardrail", "Blocked by Model Armor", "Model Armor"
		case "model_policy":
			return "model_policy", "Model not allowed", "Model not allowed"
		case "tool_policy":
			return "tool_policy", "Tool blocked by policy", "Tool blocked"
		case "budget":
			lbl := budgetScopeBlockLabel(scope)
			return "budget", lbl, lbl
		default:
			return "system", "Gateway error", "Gateway error"
		}
	}

	if action == "rate_limited" {
		if retryAfterSec > 0 {
			return "rate_limit", fmt.Sprintf("Rate limit reached (retry in %ds)", retryAfterSec), "Rate limit reached"
		}
		return "rate_limit", "Rate limit reached (retry shortly)", "Rate limit reached"
	}
	if action == "policy_blocked" {
		if httpStatus == http.StatusBadRequest {
			return "guardrail", "Blocked by Model Armor", "Model Armor"
		}
		return "model_policy", "Model not allowed", "Model not allowed"
	}
	if action == "block" || action == "blocked" {
		if isKnownBudgetScope(scope) {
			lbl := budgetScopeBlockLabel(scope)
			return "budget", lbl, lbl
		}
		switch httpStatus {
		case http.StatusBadRequest:
			return "guardrail", "Blocked by Model Armor", "Model Armor"
		case http.StatusForbidden:
			return "model_policy", "Model not allowed", "Model not allowed"
		case http.StatusServiceUnavailable:
			return "system", "Gateway syncing policies", "Gateway syncing"
		case http.StatusTooManyRequests:
			lbl := budgetScopeBlockLabel(scope)
			return "budget", lbl, lbl
		}
	}

	switch {
	case httpStatus == http.StatusTooManyRequests:
		if isKnownBudgetScope(scope) {
			lbl := budgetScopeBlockLabel(scope)
			return "budget", lbl, lbl
		}
		return "rate_limit", "Rate limit reached (retry shortly)", "Rate limit reached"
	case httpStatus == http.StatusForbidden:
		return "model_policy", "Model not allowed", "Model not allowed"
	case httpStatus == http.StatusBadRequest:
		return "guardrail", "Blocked by Model Armor", "Model Armor"
	case httpStatus == http.StatusServiceUnavailable:
		return "system", "Gateway syncing policies", "Gateway syncing"
	case httpStatus >= 500:
		return "system", "Gateway error", "Gateway error"
	default:
		return "system", "Request blocked by gateway", "Blocked"
	}
}

func cloudConfirmsNotBlocked(cloud *BrokerPersonalUsageResponse) bool {
	if cloud == nil {
		return false
	}
	if d := cloud.Limits.Daily; d != nil && !d.Uncapped {
		if strings.EqualFold(d.Status, "blocked") || (d.LimitUsd != nil && *d.LimitUsd <= 0) {
			return false
		}
	}
	if m := cloud.Limits.Monthly; m != nil && !m.Uncapped {
		if strings.EqualFold(m.Status, "blocked") {
			return false
		}
	}
	if notice := resolveSharedPoolNotice(cloud); notice != nil && notice.State == "blocked" {
		return false
	}
	return true
}

func cloudConfirmsDowngraded(cloud *BrokerPersonalUsageResponse) bool {
	if cloud == nil {
		return false
	}
	if d := cloud.Limits.Daily; d != nil && !d.Uncapped && strings.EqualFold(d.Status, "downgraded") {
		return true
	}
	if m := cloud.Limits.Monthly; m != nil && !m.Uncapped && strings.EqualFold(m.Status, "downgraded") {
		return true
	}
	if notice := resolveSharedPoolNotice(cloud); notice != nil && notice.State == "downgraded" {
		return true
	}
	return false
}

func floatPtr(v float64) *float64 {
	c := v
	return &c
}

func cloneFloatPtr(p *float64) *float64 {
	if p == nil {
		return nil
	}
	c := *p
	return &c
}

func cloneStringPtr(p *string) *string {
	if p == nil {
		return nil
	}
	c := *p
	return &c
}

// FetchUsageOptions controls how CLI subcommands retrieve usage snapshots.
type FetchUsageOptions struct {
	Port         int
	Refresh      bool
	Details      bool
	LocalOnly    bool
	Timeout      time.Duration
	HomeDir      string
	Store        SecretStore
	Credentials  *StoredCredentials
	HTTPClient   *http.Client
	LocalBaseURL string // optional test override (default: http://127.0.0.1:<port>)
}

// FetchUsageSnapshot checks the local loopback proxy GET /_agy_connect/usage first (<5ms),
// and falls back to direct DPoP GET <brokerUrl>/me/usage using OS Keychain credentials if
// the local daemon is stopped (unless opts.LocalOnly is true).
func FetchUsageSnapshot(ctx context.Context, opts FetchUsageOptions) (*LocalUsageResponse, error) {
	homeDir := opts.HomeDir
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}

	creds := opts.Credentials
	store := opts.Store
	if creds == nil {
		if store == nil {
			var err error
			store, err = DefaultSecretStore()
			if err == nil && store != nil {
				creds, _ = store.Load()
			}
		} else {
			creds, _ = store.Load()
		}
	}

	port := opts.Port
	localSecret := ""
	if creds != nil {
		if port == 0 && creds.Port >= 1 && creds.Port <= 65535 {
			port = creds.Port
		}
		localSecret = strings.TrimSpace(creds.LocalSecret)
	}

	// Fallback: inspect ~/.gemini/config/config.json (allows reading a VSIX-owned loopback proxy).
	if (localSecret == "" || port == 0) && homeDir != "" {
		cfgPort, cfgSecret := readLocalProxyConfigFromGeminiConfig(homeDir)
		if port == 0 && cfgPort > 0 {
			port = cfgPort
		}
		if localSecret == "" && cfgSecret != "" {
			localSecret = cfgSecret
		}
	}
	if port == 0 {
		port = DefaultListenPort
	}

	client := opts.HTTPClient
	localTimeout := opts.Timeout
	if localTimeout <= 0 {
		if opts.Refresh || opts.Details {
			localTimeout = 10 * time.Second
		} else {
			localTimeout = 1500 * time.Millisecond
		}
	}

	// 1. Fast path: local loopback proxy /_agy_connect/usage (<5ms).
	if localSecret != "" {
		baseURL := strings.TrimRight(strings.TrimSpace(opts.LocalBaseURL), "/")
		if baseURL == "" {
			baseURL = fmt.Sprintf("http://127.0.0.1:%d", port)
		}
		endpoint := baseURL + "/_agy_connect/usage"
		params := url.Values{}
		if opts.Refresh {
			params.Set("refresh", "1")
		}
		if opts.Details {
			params.Set("details", "1")
		}
		if encoded := params.Encode(); encoded != "" {
			endpoint += "?" + encoded
		}

		localClient := client
		if localClient == nil {
			localClient = newLoopbackHTTPClient(localTimeout)
		}
		// Prove loopback listener owns localSecret via HMAC challenge-response before sending the secret.
		probeCtx, probeCancel := context.WithTimeout(ctx, localTimeout)
		verified, _ := verifyLocalHealthOwnership(probeCtx, localClient, baseURL, localSecret)
		probeCancel()
		if verified {
			reqCtx, cancel := context.WithTimeout(ctx, localTimeout)
			req, reqErr := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
			if reqErr == nil {
				req.Header.Set("Accept", "application/json")
				req.Header.Set(LocalSecretHeaderName, localSecret)
				resp, doErr := localClient.Do(req)
				if doErr == nil {
					bodyBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
					resp.Body.Close()
					cancel()
					if readErr == nil && resp.StatusCode == http.StatusOK {
						var parsed LocalUsageResponse
						if jsonErr := json.Unmarshal(bodyBytes, &parsed); jsonErr == nil && parsed.OK {
							if parsed.LocalSession.RecentCalls == nil {
								parsed.LocalSession.RecentCalls = []LocalCallRecord{}
							}
							return &parsed, nil
						}
					}
				} else {
					cancel()
				}
			} else {
				cancel()
			}
		}
	}

	if opts.LocalOnly {
		return nil, errors.New("local proxy usage endpoint unavailable")
	}

	// 2. Fallback: direct DPoP GET <brokerUrl>/me/usage using OS Keychain credentials.
	if creds == nil {
		return nil, ErrCredentialsNotFound
	}
	remoteTimeout := opts.Timeout
	if remoteTimeout <= 0 {
		remoteTimeout = 15 * time.Second
	}
	remoteClient := client
	if remoteClient == nil {
		remoteClient = newUpstreamHTTPClient()
		remoteClient.Timeout = remoteTimeout
	}
	tm, err := NewTokenManager(store, creds, remoteClient)
	if err != nil {
		return nil, err
	}
	remoteCtx, cancel := context.WithTimeout(ctx, remoteTimeout)
	defer cancel()

	cloudResp, err := fetchBrokerPersonalUsage(remoteCtx, tm, remoteClient, nil, opts.Details)
	if err != nil {
		return nil, err
	}
	nowISO := time.Now().UTC().Format(time.RFC3339)
	syncTS := cloudResp.SyncedAt
	if syncTS == "" {
		syncTS = nowISO
	}
	return &LocalUsageResponse{
		OK:     true,
		Source: "cloud+local",
		Cloud:  cloudResp,
		LocalSession: LocalSessionUsage{
			StartedAt:   nowISO,
			RecentCalls: []LocalCallRecord{},
		},
		LastCloudSyncAt: &syncTS,
		LastCloudError:  nil,
		Stale:           false,
	}, nil
}

func readLocalProxyConfigFromGeminiConfig(homeDir string) (port int, localSecret string) {
	cfgPath := filepath.Join(homeDir, ".gemini", "config", "config.json")
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		return 0, ""
	}
	var parsed struct {
		Gateway struct {
			URL           string            `json:"url"`
			CustomHeaders map[string]string `json:"customHeaders"`
		} `json:"gateway"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return 0, ""
	}
	if parsed.Gateway.URL != "" {
		if u, err := url.Parse(parsed.Gateway.URL); err == nil {
			if _, p, ok := parseLoopbackHost(u.Host); ok && p >= 1 && p <= 65535 {
				port = p
			}
		}
	}
	for k, v := range parsed.Gateway.CustomHeaders {
		if strings.EqualFold(strings.TrimSpace(k), LocalSecretHeaderName) {
			localSecret = strings.TrimSpace(v)
			break
		}
	}
	return port, localSecret
}

// cachedMonthlyResetAtISO returns the latest cached monthly reset timestamp for a shared scope, if known.
func (u *UsageTracker) cachedMonthlyResetAtISO(scope string) string {
	if u == nil {
		return ""
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.cloud == nil {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(scope)) {
	case "team":
		if u.cloud.Limits.TeamMonthly != nil && strings.TrimSpace(u.cloud.Limits.TeamMonthly.ResetAtIso) != "" {
			return strings.TrimSpace(u.cloud.Limits.TeamMonthly.ResetAtIso)
		}
	case "bu":
		if u.cloud.Limits.BUMonthly != nil && strings.TrimSpace(u.cloud.Limits.BUMonthly.ResetAtIso) != "" {
			return strings.TrimSpace(u.cloud.Limits.BUMonthly.ResetAtIso)
		}
	}
	if u.cloud.Limits.Monthly != nil {
		return strings.TrimSpace(u.cloud.Limits.Monthly.ResetAtIso)
	}
	return ""
}

// defaultSharedTopUpDurationDays computes the default number of days (1..31) through the end
// of the active budget month, using resetAtISO when present and falling back to UTC month end.
func defaultSharedTopUpDurationDays(now time.Time, resetAtISO string) int {
	if trimmed := strings.TrimSpace(resetAtISO); trimmed != "" {
		if resetAt, err := time.Parse(time.RFC3339, trimmed); err == nil && resetAt.After(now) {
			days := int(math.Ceil(resetAt.Sub(now).Hours() / 24.0))
			return max(1, min(31, days))
		}
	}
	ref := now.UTC()
	y, m, d := ref.Date()
	today := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	nextMonth := time.Date(y, m+1, 1, 0, 0, 0, 0, time.UTC)
	days := int(nextMonth.Sub(today) / (24 * time.Hour))
	return max(1, min(31, days))
}

func validateTopUpScopeIdentifier(flagName, raw string) (string, error) {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return "", nil
	}
	if len(cleaned) > 128 {
		return "", &topUpValidationError{msg: fmt.Sprintf("%s must be 128 characters or fewer", flagName)}
	}
	if containsControlChars(cleaned) {
		return "", &topUpValidationError{msg: fmt.Sprintf("%s contains invalid characters", flagName)}
	}
	return cleaned, nil
}

func parseBrokerTopUpResponse(bodyBytes []byte, source string) (*BrokerTopUpResponse, error) {
	var wrapped struct {
		TopUp          *BrokerTopUpResponse `json:"topup"`
		Joined         bool                 `json:"joined,omitempty"`
		RequesterCount int                  `json:"requesterCount,omitempty"`
		Message        string               `json:"message,omitempty"`
	}
	if err := json.Unmarshal(bodyBytes, &wrapped); err == nil && wrapped.TopUp != nil && wrapped.TopUp.RequestID != "" {
		if wrapped.Joined {
			wrapped.TopUp.Joined = true
		}
		if wrapped.RequesterCount > 0 && wrapped.TopUp.RequesterCount == 0 {
			wrapped.TopUp.RequesterCount = wrapped.RequesterCount
		}
		if strings.TrimSpace(wrapped.Message) != "" && strings.TrimSpace(wrapped.TopUp.Message) == "" {
			wrapped.TopUp.Message = strings.TrimSpace(wrapped.Message)
		}
		return wrapped.TopUp, nil
	}
	var parsed BrokerTopUpResponse
	if err := json.Unmarshal(bodyBytes, &parsed); err != nil {
		return nil, fmt.Errorf("parse %s response: %w", source, err)
	}
	if parsed.RequestID == "" {
		return nil, fmt.Errorf("%s response missing requestId", source)
	}
	return &parsed, nil
}

func formatTopUpAmountDisplay(created *BrokerTopUpResponse, defaultedEndOfMonth bool) string {
	if created == nil {
		return ""
	}
	scope := strings.ToLower(strings.TrimSpace(created.ScopeType))
	period := strings.ToLower(strings.TrimSpace(created.TargetPeriod))
	isDaily := period == "daily" || (period == "" && scope == "user")
	days := created.DurationDays
	if isDaily {
		if days <= 1 {
			return fmt.Sprintf("$%.2f for today", created.RequestedUsd)
		}
		total := created.RequestedUsd * float64(days)
		return fmt.Sprintf("$%.2f/day x %d = $%.2f", created.RequestedUsd, days, total)
	}
	dayWord := "days"
	if days == 1 {
		dayWord = "day"
	}
	if defaultedEndOfMonth && !created.Joined && days > 0 {
		return fmt.Sprintf("$%.2f (until end of budget month, %d %s)", created.RequestedUsd, days, dayWord)
	}
	if days > 0 {
		return fmt.Sprintf("$%.2f (%d %s)", created.RequestedUsd, days, dayWord)
	}
	return fmt.Sprintf("$%.2f", created.RequestedUsd)
}

// BrokerTopUpCreateRequest matches POST <brokerUrl>/me/topups (or <gateway>/agy-broker/me/topups).
type BrokerTopUpCreateRequest struct {
	ScopeType     string  `json:"scopeType"`
	ScopeID       string  `json:"scopeId,omitempty"`
	TeamID        string  `json:"teamId,omitempty"`
	RequestedUsd  float64 `json:"requestedUsd"`
	DurationDays  int     `json:"durationDays,omitempty"`
	TargetPeriod  string  `json:"targetPeriod,omitempty"`
	Justification string  `json:"justification"`
}

// BrokerTopUpResponse matches the created or joined TopUpRequest DTO returned by POST /me/topups.
type BrokerTopUpResponse struct {
	RequestID       string  `json:"requestId"`
	RequesterUserID string  `json:"requesterUserId,omitempty"`
	RequesterEmail  string  `json:"requesterEmail,omitempty"`
	ScopeType       string  `json:"scopeType"`
	ScopeID         string  `json:"scopeId,omitempty"`
	ScopeName       string  `json:"scopeName,omitempty"`
	RequestedUsd    float64 `json:"requestedUsd"`
	DurationDays    int     `json:"durationDays"`
	TargetPeriod    string  `json:"targetPeriod,omitempty"`
	Justification   string  `json:"justification"`
	Status          string  `json:"status"`
	CreatedAt       string  `json:"createdAt,omitempty"`
	ExpiresAt       *string `json:"expiresAt,omitempty"`
	Joined          bool    `json:"joined,omitempty"`
	RequesterCount  int     `json:"requesterCount,omitempty"`
	Message         string  `json:"message,omitempty"`
}

// TopUpCLIOptions provides optional dependency injection for deterministic testing of `agy-connect topup`.
type TopUpCLIOptions struct {
	Store        SecretStore
	Credentials  *StoredCredentials
	HTTPClient   *http.Client
	NowFn        func() time.Time
	Stdin        io.Reader
	Stdout       io.Writer
	Stderr       io.Writer
	IsTTY        *bool
	HomeDir      string
	Port         int
	LocalBaseURL string // optional test override for local daemon /_agy_connect/topup
}

type topUpValidationError struct {
	msg string
}

func (e *topUpValidationError) Error() string { return e.msg }

// BrokerHTTPError preserves the upstream HTTP status code & error code for local proxy forwarding.
type BrokerHTTPError struct {
	StatusCode int
	Endpoint   string
	Code       string
	Message    string
}

func (e *BrokerHTTPError) Error() string {
	if e.Message != "" && e.Code != "" {
		return fmt.Sprintf("HTTP %d from %s [%s]: %s", e.StatusCode, e.Endpoint, e.Code, e.Message)
	}
	if e.Message != "" {
		return fmt.Sprintf("HTTP %d from %s: %s", e.StatusCode, e.Endpoint, e.Message)
	}
	return fmt.Sprintf("HTTP %d from %s", e.StatusCode, e.Endpoint)
}

func validateTopUpAmount(amount float64) error {
	if math.IsNaN(amount) || math.IsInf(amount, 0) || amount <= 0 {
		return &topUpValidationError{msg: "--amount must be a positive USD amount (e.g. --amount 25)"}
	}
	if amount > 100000 {
		return &topUpValidationError{msg: "--amount must be <= 100000 USD"}
	}
	return nil
}

func validateTopUpScope(raw string) (string, error) {
	scope := strings.ToLower(strings.TrimSpace(raw))
	if scope == "" {
		return "user", nil
	}
	switch scope {
	case "user", "team", "bu":
		return scope, nil
	default:
		return "", &topUpValidationError{msg: fmt.Sprintf("invalid --scope %q (expected user, team, or bu)", raw)}
	}
}

func validateTopUpReason(raw string) (string, error) {
	reason := strings.TrimSpace(raw)
	if len(reason) < 5 {
		return "", &topUpValidationError{msg: "--reason must be at least 5 characters"}
	}
	if len(reason) > 500 {
		return "", &topUpValidationError{msg: "--reason must be 500 characters or fewer"}
	}
	return reason, nil
}

func resolveBrokerTopUpEndpoint(tokens *TokenManager) (string, error) {
	brokerURL := strings.TrimRight(strings.TrimSpace(tokens.BrokerURL()), "/")
	if brokerURL != "" {
		return brokerURL + "/me/topups", nil
	}
	_, _, gatewayURL, _, _ := tokens.SnapshotMetadata()
	gw := strings.TrimRight(strings.TrimSpace(gatewayURL), "/")
	if gw != "" {
		return gw + "/agy-broker/me/topups", nil
	}
	return "", errors.New("neither brokerUrl nor gatewayUrl is configured in stored credentials")
}

// SubmitBrokerTopUp submits a DPoP-authenticated POST <brokerUrl>/me/topups request
// (relayed through <gateway>/agy-broker/me/topups under IAP). On HTTP 401, it
// invalidates the cached RAM token once and retries with a freshly refreshed token.
func SubmitBrokerTopUp(
	ctx context.Context,
	tokens *TokenManager,
	httpClient *http.Client,
	payload BrokerTopUpCreateRequest,
	nowFn func() time.Time,
) (*BrokerTopUpResponse, error) {
	if tokens == nil {
		return nil, errors.New("token manager required")
	}
	if err := validateTopUpAmount(payload.RequestedUsd); err != nil {
		return nil, err
	}
	teamID, err := validateTopUpScopeIdentifier("--team", payload.TeamID)
	if err != nil {
		return nil, err
	}
	scopeID, err := validateTopUpScopeIdentifier("scopeId", payload.ScopeID)
	if err != nil {
		return nil, err
	}
	rawScope := strings.TrimSpace(payload.ScopeType)
	if rawScope == "" && teamID != "" {
		rawScope = "team"
	}
	scope, err := validateTopUpScope(rawScope)
	if err != nil {
		return nil, err
	}
	if teamID != "" {
		if scope != "team" {
			return nil, &topUpValidationError{msg: "--team can only be used with --scope team"}
		}
		if scopeID != "" && scopeID != teamID {
			return nil, &topUpValidationError{msg: "scopeId and teamId must match when both are provided"}
		}
		scopeID = teamID
	}
	reason, err := validateTopUpReason(payload.Justification)
	if err != nil {
		return nil, err
	}
	if httpClient == nil {
		httpClient = newUpstreamHTTPClient()
	}
	signNowFn := nowFn
	if signNowFn == nil {
		signNowFn = tokens.dpopNow
	}
	if nowFn == nil {
		nowFn = tokens.now
	}

	days := payload.DurationDays
	if days == 0 {
		if scope == "user" {
			days = 1
		} else {
			days = defaultSharedTopUpDurationDays(nowFn(), "")
		}
	}
	if days < 1 || days > 31 {
		return nil, &topUpValidationError{msg: fmt.Sprintf("--days must be between 1 and 31 (got %d)", days)}
	}

	endpoint, err := resolveBrokerTopUpEndpoint(tokens)
	if err != nil {
		return nil, err
	}

	targetPeriod := strings.ToLower(strings.TrimSpace(payload.TargetPeriod))
	if targetPeriod != "daily" && targetPeriod != "monthly" {
		if scope == "user" {
			targetPeriod = "daily"
		} else {
			targetPeriod = "monthly"
		}
	}

	wirePayload := BrokerTopUpCreateRequest{
		ScopeType:     scope,
		ScopeID:       scopeID,
		TeamID:        teamID,
		RequestedUsd:  math.Round(payload.RequestedUsd*100) / 100,
		DurationDays:  days,
		TargetPeriod:  targetPeriod,
		Justification: reason,
	}
	encodedBody, err := json.Marshal(wirePayload)
	if err != nil {
		return nil, fmt.Errorf("marshal top-up payload: %w", err)
	}

	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		accessToken, err := tokens.GetToken(ctx)
		if err != nil {
			return nil, fmt.Errorf("acquire broker token: %w", err)
		}

		dpopProof, err := SignDPoPProof(tokens.PrivateKey(), http.MethodPost, endpoint, accessToken, signNowFn())
		if err != nil {
			return nil, fmt.Errorf("sign DPoP proof for /me/topups: %w", err)
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encodedBody))
		if err != nil {
			return nil, fmt.Errorf("create /me/topups request: %w", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Authorization", "Bearer "+accessToken)
		req.Header.Set("DPoP", dpopProof)
		req.Header.Set("X-AGY-Client-Version", Version)

		resp, err := httpClient.Do(req)
		if err != nil {
			return nil, fmt.Errorf("POST %s failed: %w", endpoint, err)
		}
		tokens.RecordServerDateFromResponse(resp)
		bodyBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		resp.Body.Close()
		if readErr != nil {
			return nil, fmt.Errorf("read /me/topups response: %w", readErr)
		}

		if resp.StatusCode == http.StatusUnauthorized && attempt == 0 {
			tokens.Invalidate(accessToken)
			lastErr = formatBrokerHTTPError(resp.StatusCode, endpoint, bodyBytes)
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, formatBrokerHTTPError(resp.StatusCode, endpoint, bodyBytes)
		}

		return parseBrokerTopUpResponse(bodyBytes, "broker /me/topups")
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, errors.New("failed to submit top-up request")
}

func formatBrokerHTTPError(statusCode int, endpoint string, body []byte) error {
	code, msg := extractBrokerErrorCodeAndMsg(body)
	if msg == "" {
		msg = strings.TrimSpace(string(body))
	}
	return &BrokerHTTPError{
		StatusCode: statusCode,
		Endpoint:   endpoint,
		Code:       code,
		Message:    msg,
	}
}

// submitTopUpViaLocalDaemon attempts to submit a top-up request through a healthy local
// loopback daemon's POST /_agy_connect/topup endpoint so the running daemon performs any
// single-flight token refresh without cross-process refresh-token races.
// Returns (resp, true, err) if the daemon handled the request (success or domain error),
// or (nil, false, nil) if no compatible daemon is running and direct fallback should be used.
func submitTopUpViaLocalDaemon(
	ctx context.Context,
	localBaseURL string,
	localSecret string,
	expectedDeviceID string,
	httpClient *http.Client,
	payload BrokerTopUpCreateRequest,
) (*BrokerTopUpResponse, bool, error) {
	base := strings.TrimRight(strings.TrimSpace(localBaseURL), "/")
	secret := strings.TrimSpace(localSecret)
	if base == "" || secret == "" {
		return nil, false, nil
	}

	client := httpClient
	if client == nil {
		client = newLoopbackHTTPClient(20 * time.Second)
	}

	// Verify daemon health & deviceId ownership via HMAC challenge-response before sending localSecret.
	healthCtx, healthCancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	health, healthErr := fetchLocalHealthBaseURL(healthCtx, client, base, secret)
	healthCancel()
	if healthErr != nil || health == nil || health.Status != "ok" {
		return nil, false, nil
	}
	if expectedDeviceID != "" && health.DeviceID != "" && health.DeviceID != expectedDeviceID {
		return nil, false, nil
	}

	encodedBody, err := json.Marshal(payload)
	if err != nil {
		return nil, true, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/_agy_connect/topup", bytes.NewReader(encodedBody))
	if err != nil {
		return nil, false, nil
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set(LocalSecretHeaderName, secret)

	resp, err := client.Do(req)
	if err != nil {
		return nil, false, nil
	}
	bodyBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	resp.Body.Close()
	if readErr != nil {
		return nil, true, fmt.Errorf("read local daemon /_agy_connect/topup response: %w", readErr)
	}
	// Older daemons without /_agy_connect/topup return 404 or 405 -> fall back to locked direct refresh.
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed {
		return nil, false, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, true, formatBrokerHTTPError(resp.StatusCode, base+"/_agy_connect/topup", bodyBytes)
	}

	parsed, err := parseBrokerTopUpResponse(bodyBytes, "local daemon /_agy_connect/topup")
	return parsed, true, err
}

func cmdTopUp(args []string) error {
	return runTopUpCommand(args, TopUpCLIOptions{})
}

func runTopUpCommand(args []string, opts TopUpCLIOptions) error {
	stdout := opts.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stderr := opts.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}
	stdin := opts.Stdin
	if stdin == nil {
		stdin = os.Stdin
	}

	fs := flag.NewFlagSet("topup", flag.ContinueOnError)
	fs.SetOutput(stderr)
	amountFlag := fs.Float64("amount", 0, "Requested temporary top-up amount in USD (e.g. 25)")
	reasonFlag := fs.String("reason", "", "Justification reason for the top-up request (5-500 chars)")
	scopeFlag := fs.String("scope", "user", "Target budget scope: user, team, or bu")
	teamFlag := fs.String("team", "", "Target team ID for a secondary or project team request")
	daysFlag := fs.Int("days", 0, "Temporary top-up duration in days (1-31; defaults to 1 for user, end of budget month for team/bu)")
	asJSON := fs.Bool("json", false, "Output created top-up request as JSON")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	amountProvided := false
	reasonProvided := false
	scopeProvided := false
	teamProvided := false
	daysProvided := false
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "amount":
			amountProvided = true
		case "reason":
			reasonProvided = true
		case "scope":
			scopeProvided = true
		case "team":
			teamProvided = true
		case "days":
			daysProvided = true
		}
	})

	teamID, err := validateTopUpScopeIdentifier("--team", *teamFlag)
	if err != nil {
		return err
	}
	if teamProvided && teamID == "" {
		return errors.New("--team must not be empty")
	}

	rawScope := *scopeFlag
	if teamID != "" && !scopeProvided {
		rawScope = "team"
	}
	scope, err := validateTopUpScope(rawScope)
	if err != nil {
		return err
	}
	if teamID != "" && scope != "team" {
		return errors.New("--team can only be used with --scope team")
	}

	days := *daysFlag
	defaultedEndOfMonth := false
	if daysProvided {
		if days < 1 || days > 31 {
			return fmt.Errorf("--days must be between 1 and 31 (got %d)", days)
		}
	} else if scope == "user" {
		days = 1
	} else {
		now := time.Now().UTC()
		if opts.NowFn != nil {
			now = opts.NowFn()
		}
		days = defaultSharedTopUpDurationDays(now, "")
		defaultedEndOfMonth = true
	}

	isTTY := false
	if opts.IsTTY != nil {
		isTTY = *opts.IsTTY
	} else {
		isTTY = isTerminalFile(os.Stdin)
	}

	var reader *bufio.Reader
	readPromptLine := func(prompt string) (string, error) {
		if reader == nil {
			reader = bufio.NewReader(stdin)
		}
		fmt.Fprint(stderr, prompt)
		line, readErr := reader.ReadString('\n')
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return "", readErr
		}
		if errors.Is(readErr, io.EOF) && strings.TrimSpace(line) == "" {
			return "", errors.New("aborted (empty input)")
		}
		return strings.TrimSpace(line), nil
	}

	amount := *amountFlag
	if amountProvided {
		if err := validateTopUpAmount(amount); err != nil {
			return err
		}
	} else {
		if !isTTY {
			return errors.New("--amount <usd> is required when running non-interactively (e.g. --amount 25)")
		}
		rawAmt, promptErr := readPromptLine("Top-up amount in USD (e.g. 25): ")
		if promptErr != nil {
			return promptErr
		}
		rawAmt = strings.TrimPrefix(strings.TrimSpace(rawAmt), "$")
		parsedAmt, parseErr := strconv.ParseFloat(rawAmt, 64)
		if parseErr != nil {
			return fmt.Errorf("invalid USD amount %q (expected a positive number like 25)", rawAmt)
		}
		if err := validateTopUpAmount(parsedAmt); err != nil {
			return err
		}
		amount = parsedAmt
	}

	reason := strings.TrimSpace(*reasonFlag)
	if reasonProvided {
		reason, err = validateTopUpReason(reason)
		if err != nil {
			return err
		}
	} else if reason == "" {
		if !isTTY {
			return errors.New("--reason \"<text>\" is required when running non-interactively (5-500 characters)")
		}
		rawReason, promptErr := readPromptLine("Justification reason (5-500 chars): ")
		if promptErr != nil {
			return promptErr
		}
		reason, err = validateTopUpReason(rawReason)
		if err != nil {
			return err
		}
	}

	homeDir := opts.HomeDir
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}

	store := opts.Store
	creds := opts.Credentials
	var loadErr error
	if creds == nil {
		if store == nil {
			store, err = DefaultSecretStore()
			if err != nil {
				return err
			}
		}
		creds, loadErr = store.Load()
	}

	payload := BrokerTopUpCreateRequest{
		ScopeType:     scope,
		ScopeID:       teamID,
		TeamID:        teamID,
		RequestedUsd:  amount,
		DurationDays:  days,
		Justification: reason,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 1. Prefer routing through the active local loopback daemon's /_agy_connect/topup
	//    endpoint whenever healthy so we never trigger an out-of-band /token rotation.
	port := opts.Port
	localSecret := ""
	expectedDeviceID := ""
	if creds != nil {
		expectedDeviceID = creds.DeviceID
		if port == 0 && creds.Port >= 1 && creds.Port <= 65535 {
			port = creds.Port
		}
		localSecret = strings.TrimSpace(creds.LocalSecret)
	}
	if (localSecret == "" || port == 0) && homeDir != "" {
		cfgPort, cfgSecret := readLocalProxyConfigFromGeminiConfig(homeDir)
		if port == 0 && cfgPort > 0 {
			port = cfgPort
		}
		if localSecret == "" && cfgSecret != "" {
			localSecret = cfgSecret
		}
	}
	if port == 0 {
		port = DefaultListenPort
	}

	localBase := strings.TrimRight(strings.TrimSpace(opts.LocalBaseURL), "/")
	if localBase == "" && localSecret != "" && (opts.HTTPClient == nil || opts.Port > 0) {
		localBase = fmt.Sprintf("http://127.0.0.1:%d", port)
	}

	var created *BrokerTopUpResponse
	var handledByDaemon bool
	if localBase != "" && localSecret != "" {
		var daemonClient *http.Client
		if opts.LocalBaseURL != "" {
			daemonClient = opts.HTTPClient
		}
		created, handledByDaemon, err = submitTopUpViaLocalDaemon(ctx, localBase, localSecret, expectedDeviceID, daemonClient, payload)
		if handledByDaemon && err != nil {
			return err
		}
	}

	// 2. Fallback to locked direct refresh only when no compatible local daemon is running.
	if !handledByDaemon {
		if creds == nil {
			if loadErr == nil || errors.Is(loadErr, ErrCredentialsNotFound) {
				return errors.New("not logged in; run `agy-connect login --control-plane <URL>` first")
			}
			return fmt.Errorf("load credentials: %w", loadErr)
		}

		httpClient := opts.HTTPClient
		if httpClient == nil {
			httpClient = newUpstreamHTTPClient()
			httpClient.Timeout = 20 * time.Second
		}

		tm, err := NewTokenManager(store, creds, httpClient)
		if err != nil {
			return err
		}
		if opts.NowFn != nil {
			tm.nowFn = opts.NowFn
		}

		created, err = SubmitBrokerTopUp(ctx, tm, httpClient, payload, opts.NowFn)
		if err != nil {
			return err
		}
	}

	if *asJSON {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(created)
	}

	scopeLabel := created.ScopeType
	if created.ScopeName != "" {
		scopeLabel = fmt.Sprintf("%s (%s)", created.ScopeType, created.ScopeName)
	} else if created.ScopeID != "" {
		scopeLabel = fmt.Sprintf("%s:%s", created.ScopeType, created.ScopeID)
	}
	status := created.Status
	if status == "" {
		status = "pending"
	}
	if created.Joined {
		if created.RequesterCount > 1 {
			fmt.Fprintf(stdout, "[OK] Added your name to the open request (%d people asked).\n", created.RequesterCount)
		} else {
			fmt.Fprintf(stdout, "[OK] Added your name to the open request.\n")
		}
	} else {
		fmt.Fprintf(stdout, "[OK] Top-up request submitted.\n")
	}
	fmt.Fprintf(stdout, "  Request ID:    %s\n", created.RequestID)
	fmt.Fprintf(stdout, "  Status:        %s\n", status)
	fmt.Fprintf(stdout, "  Scope:         %s\n", scopeLabel)
	fmt.Fprintf(stdout, "  Amount:        %s\n", formatTopUpAmountDisplay(created, defaultedEndOfMonth))
	fmt.Fprintf(stdout, "  Justification: %s\n", created.Justification)
	return nil
}
