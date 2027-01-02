package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/hmac"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const (
	DefaultListenPort                = 8787
	DefaultRefreshLeadTime           = 2 * time.Minute
	DefaultTokenExpiryGrace          = 5 * time.Second
	DefaultPermanentErrorBackoff     = 60 * time.Second
	MaxProxyRequestBodySize          = 64 * 1024 * 1024 // 64 MiB
	maxRefusalBodySize               = 64 * 1024
	maxCopilotModelPeekBytes         = 2 * 1024 * 1024
	maxCopilotJSONRewriteBytes       = 16 * 1024 * 1024
	maxCopilotCLISSELineBytes        = 512 * 1024
	maxDowngradeNoticedConversations = 500
	maxLocalProxyConnections         = 64
	maxDPoPClockSkewCorrectionSec    = 3600
	copilotVSCodeSurface             = "copilot-vscode"
	MinClientVersionHeader           = "X-AGY-Min-Client-Version"
)

var (
	proxyStreamIdleTimeout   = 5 * time.Minute
	proxyBodyReadIdleTimeout = 60 * time.Second
	caReloadEpoch            atomic.Int64
)

// TriggerCAReload signals all reloading corporate CA transports to refresh their RootCAs
// pool on the next outbound request (e.g. after receiving SIGHUP).
func TriggerCAReload() {
	caReloadEpoch.Add(1)
}

// TokenRefreshResponse matches Control Plane POST /api/v1/broker/token & Gateway /agy-broker/token.
type TokenRefreshResponse struct {
	DeviceID           string                    `json:"deviceId"`
	AccessToken        string                    `json:"accessToken"`
	RefreshToken       string                    `json:"refreshToken"`
	ExpiresIn          int                       `json:"expiresIn"`
	GatewayURL         string                    `json:"gatewayUrl,omitempty"`
	OTLPEndpoint       string                    `json:"otlpEndpoint,omitempty"`
	AllowedModels      []AllowedModelEntry       `json:"allowedModels,omitempty"`
	CopilotSettings    *CopilotSettings          `json:"copilotSettings,omitempty"`
	ClaudeCodeSettings *BrokerClaudeCodeSettings `json:"claudeCodeSettings,omitempty"`
	CodexSettings      *BrokerCodexSettings      `json:"codexSettings,omitempty"`
}

// HealthResponse is returned by authenticated loopback GET /_agy_connect/health (strictly no secrets).
type HealthResponse struct {
	OK                 bool   `json:"ok,omitempty"`
	Status             string `json:"status"`
	DeviceID           string `json:"deviceId"`
	UserEmail          string `json:"userEmail"`
	GatewayURL         string `json:"gatewayUrl"`
	TokenExpiresInSec  int64  `json:"tokenExpiresInSec"`
	ClockSkewSec       int64  `json:"clockSkewSec,omitempty"`
	LastErrorCode      string `json:"lastErrorCode,omitempty"`
	LastErrorMessage   string `json:"lastErrorMessage,omitempty"`
	MinClientVersion   string `json:"minClientVersion,omitempty"`
	UpgradeRequired    bool   `json:"upgradeRequired,omitempty"`
	UpgradeHint        string `json:"upgradeHint,omitempty"`
	OtlpForwardedCount int64  `json:"otlpForwardedCount"`
	LastOtlpSuccessAt  string `json:"lastOtlpSuccessAt,omitempty"`
}

// BrokerRefreshError captures actionable broker /token failure classifications.
type BrokerRefreshError struct {
	HTTPStatus      int
	GRPCStatus      string
	Code            string
	Message         string
	ControlPlaneURL string
	Permanent       bool
}

func (e *BrokerRefreshError) Error() string {
	if e == nil {
		return ""
	}
	if e.Code != "" {
		return fmt.Sprintf("%s: %s", e.Code, e.Message)
	}
	return e.Message
}

type refreshCall struct {
	done  chan struct{}
	token string
	err   error
}

// TokenManager holds short-lived `agy_bt_<jwt>` access tokens strictly in RAM and performs
// single-flight DPoP-authenticated refreshes 2 minutes before expiry.
type TokenManager struct {
	mu                   sync.Mutex
	store                SecretStore
	creds                *StoredCredentials
	privKey              *ecdsa.PrivateKey
	httpClient           *http.Client
	nowFn                func() time.Time
	refreshBefore        time.Duration
	expiryGrace          time.Duration
	permanentBackoff     time.Duration
	configMgr            *ConfigManager
	lockPath             string
	useFileLock          bool
	onClaudeCodeSettings func(*BrokerClaudeCodeSettings)
	onCodexSettings      func(*BrokerCodexSettings)

	accessToken          string
	expiresAt            time.Time
	lastInvalidatedToken string
	inFlight             *refreshCall
	lastErrorCode        string
	lastErrorMessage     string
	permanentErr         *BrokerRefreshError
	permanentErrUntil    time.Time
	minClientVersion     string
	upgradeRequired      bool
	upgradeHint          string
	lastLoggedMinVer     string
	clockSkewSec         int64
	loggedExcessiveSkew  bool
	revocationCleanedUp  bool
}

type refreshLockPathProvider interface {
	refreshLockPath() string
}

func resolveTokenManagerLockPath(store SecretStore) string {
	if store == nil {
		return ""
	}
	if p, ok := store.(refreshLockPathProvider); ok {
		return p.refreshLockPath()
	}
	if _, isMem := store.(*MemorySecretStore); isMem {
		return ""
	}
	return DefaultRefreshLockPath("")
}

func NewTokenManager(store SecretStore, creds *StoredCredentials, httpClient *http.Client) (*TokenManager, error) {
	if creds == nil {
		return nil, errors.New("credentials required")
	}
	priv, err := creds.PrivateKey()
	if err != nil {
		return nil, fmt.Errorf("load device P-256 private key: %w", err)
	}
	if httpClient == nil {
		httpClient = newUpstreamHTTPClient()
	}
	_, isMemStore := store.(*MemorySecretStore)
	return &TokenManager{
		store:            store,
		creds:            creds.Clone(),
		privKey:          priv,
		httpClient:       httpClient,
		nowFn:            func() time.Time { return time.Now().UTC() },
		refreshBefore:    DefaultRefreshLeadTime,
		expiryGrace:      DefaultTokenExpiryGrace,
		permanentBackoff: DefaultPermanentErrorBackoff,
		lockPath:         resolveTokenManagerLockPath(store),
		useFileLock:      store != nil && !isMemStore,
	}, nil
}

// SetConfigManager attaches a ConfigManager used to live-sync allowedModels from /token responses.
func (m *TokenManager) SetConfigManager(cfgMgr *ConfigManager) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.configMgr = cfgMgr
}

func (m *TokenManager) now() time.Time {
	if m.nowFn != nil {
		return m.nowFn()
	}
	return time.Now().UTC()
}

// dpopNow returns the current UTC time adjusted by the bounded server clock skew
// so workstations with moderate local drift still emit DPoP `iat` claims within tolerance.
func (m *TokenManager) dpopNow() time.Time {
	base := m.now()
	m.mu.Lock()
	skew := m.clockSkewSec
	m.mu.Unlock()
	if skew == 0 {
		return base
	}
	return base.Add(-time.Duration(skew) * time.Second)
}

// RecordServerDateFromResponse updates bounded local-vs-server clock skew from the Date header
// of an authenticated HTTPS response (CLI-23). Plaintext HTTP responses are ignored so an
// unauthenticated local/network peer (or loopback test server auto-emitting wall-clock Date)
// cannot bias DPoP `iat` timestamps.
func (m *TokenManager) RecordServerDateFromResponse(resp *http.Response) {
	if m == nil || resp == nil {
		return
	}
	if resp.Request != nil && resp.Request.URL != nil {
		if !strings.EqualFold(resp.Request.URL.Scheme, "https") {
			return
		}
	}
	rawDate := strings.TrimSpace(resp.Header.Get("Date"))
	if rawDate == "" {
		return
	}
	serverTime, err := http.ParseTime(rawDate)
	if err != nil {
		return
	}
	rawSkew := int64(math.Round(m.now().Sub(serverTime).Seconds()))
	clamped := rawSkew
	excessive := false
	if clamped > maxDPoPClockSkewCorrectionSec {
		clamped = maxDPoPClockSkewCorrectionSec
		excessive = true
	} else if clamped < -maxDPoPClockSkewCorrectionSec {
		clamped = -maxDPoPClockSkewCorrectionSec
		excessive = true
	}
	m.mu.Lock()
	m.clockSkewSec = clamped
	shouldLog := excessive && !m.loggedExcessiveSkew
	if shouldLog {
		m.loggedExcessiveSkew = true
	}
	m.mu.Unlock()
	if shouldLog {
		fmt.Fprintf(os.Stderr, "[WARN] Local clock differs from server Date header by %ds (clamped to ±%ds for DPoP proofs); check NTP sync.\n", rawSkew, maxDPoPClockSkewCorrectionSec)
	}
}

// PrivateKey returns the device P-256 signing key.
func (m *TokenManager) PrivateKey() *ecdsa.PrivateKey {
	return m.privKey
}

// BrokerURL returns the configured broker base URL safely under lock.
func (m *TokenManager) BrokerURL() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.creds == nil {
		return ""
	}
	return m.creds.BrokerURL
}

// SetCopilotSettings updates the cached Copilot settings safely under lock.
func (m *TokenManager) SetCopilotSettings(settings *CopilotSettings) {
	if m == nil || settings == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.creds != nil {
		m.creds.CopilotSettings = cloneCopilotSettings(settings)
	}
}

// CopilotSettingsSnapshot returns a cloned copy of cached Copilot settings, or nil if unset.
func (m *TokenManager) CopilotSettingsSnapshot() *CopilotSettings {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.creds == nil {
		return nil
	}
	return cloneCopilotSettings(m.creds.CopilotSettings)
}

// SetClaudeCodeSettingsHandler registers a callback invoked outside the lock whenever
// cached Claude Code settings are updated from a broker response or reloaded credentials.
func (m *TokenManager) SetClaudeCodeSettingsHandler(fn func(*BrokerClaudeCodeSettings)) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onClaudeCodeSettings = fn
}

// SetClaudeCodeSettings updates cached Claude Code settings safely under lock and notifies
// any registered sync handler without holding the lock.
func (m *TokenManager) SetClaudeCodeSettings(settings *BrokerClaudeCodeSettings) {
	if m == nil || settings == nil {
		return
	}
	cloned := cloneClaudeCodeSettings(settings)
	m.mu.Lock()
	if m.creds != nil {
		m.creds.ClaudeCodeSettings = cloned
	}
	handler := m.onClaudeCodeSettings
	m.mu.Unlock()
	if handler != nil {
		handler(cloneClaudeCodeSettings(cloned))
	}
}

// ClaudeCodeSettingsSnapshot returns a cloned copy of cached Claude Code settings, or nil if unset.
func (m *TokenManager) ClaudeCodeSettingsSnapshot() *BrokerClaudeCodeSettings {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.creds == nil {
		return nil
	}
	return cloneClaudeCodeSettings(m.creds.ClaudeCodeSettings)
}

// SetCodexSettingsHandler registers a callback invoked outside the lock whenever
// cached Codex settings are updated from a broker response or reloaded credentials.
func (m *TokenManager) SetCodexSettingsHandler(fn func(*BrokerCodexSettings)) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onCodexSettings = fn
}

// SetCodexSettings updates cached Codex settings safely under lock and notifies
// any registered sync handler without holding the lock.
func (m *TokenManager) SetCodexSettings(settings *BrokerCodexSettings) {
	if m == nil || settings == nil {
		return
	}
	cloned := cloneCodexSettings(settings)
	m.mu.Lock()
	if m.creds != nil {
		m.creds.CodexSettings = cloned
	}
	handler := m.onCodexSettings
	m.mu.Unlock()
	if handler != nil {
		handler(cloneCodexSettings(cloned))
	}
}

// CodexSettingsSnapshot returns a cloned copy of cached Codex settings, or nil if unset.
func (m *TokenManager) CodexSettingsSnapshot() *BrokerCodexSettings {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.creds == nil {
		return nil
	}
	return cloneCodexSettings(m.creds.CodexSettings)
}

// AllowedModelsSnapshot returns a cloned copy of cached allowed models, or nil if unset.
func (m *TokenManager) AllowedModelsSnapshot() []AllowedModelEntry {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.creds == nil || len(m.creds.AllowedModels) == 0 {
		return nil
	}
	return cloneAllowedModels(m.creds.AllowedModels)
}

// PermanentRetryAfterSec returns the remaining permanent-error backoff in seconds (at least 1).
func (m *TokenManager) PermanentRetryAfterSec() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.permanentErrUntil.IsZero() {
		if rem := m.permanentErrUntil.Sub(m.now()); rem > 0 {
			sec := int((rem + time.Second - 1) / time.Second)
			if sec > 0 {
				return sec
			}
		}
	}
	if m.permanentBackoff > 0 {
		if sec := int(m.permanentBackoff.Seconds()); sec > 0 {
			return sec
		}
	}
	return int(DefaultPermanentErrorBackoff.Seconds())
}

// SnapshotMetadata returns non-secret identity/routing metadata safely under lock.
func (m *TokenManager) SnapshotMetadata() (deviceID, userEmail, gatewayURL, localSecret string, tokenRemainingSec int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rem := int64(0)
	if m.accessToken != "" && !m.expiresAt.IsZero() {
		diff := m.expiresAt.Sub(m.now())
		if diff > 0 {
			rem = int64(diff.Seconds())
		}
	}
	return m.creds.DeviceID, m.creds.UserEmail, m.creds.GatewayURL, m.creds.LocalSecret, rem
}

// SnapshotHealth returns non-secret health and last-error telemetry safely under lock.
func (m *TokenManager) SnapshotHealth() HealthResponse {
	m.mu.Lock()
	defer m.mu.Unlock()
	rem := int64(0)
	if m.accessToken != "" && !m.expiresAt.IsZero() {
		diff := m.expiresAt.Sub(m.now())
		if diff > 0 {
			rem = int64(diff.Seconds())
		}
	}
	return HealthResponse{
		OK:                true,
		Status:            "ok",
		DeviceID:          m.creds.DeviceID,
		UserEmail:         m.creds.UserEmail,
		GatewayURL:        m.creds.GatewayURL,
		TokenExpiresInSec: rem,
		ClockSkewSec:      m.clockSkewSec,
		LastErrorCode:     m.lastErrorCode,
		LastErrorMessage:  m.lastErrorMessage,
		MinClientVersion:  m.minClientVersion,
		UpgradeRequired:   m.upgradeRequired,
		UpgradeHint:       m.upgradeHint,
	}
}

// RecordMinClientVersion inspects X-AGY-Min-Client-Version (and optional HTTP 426 flag)
// and updates proxy health/upgrade-hint state + logs an actionable upgrade notice once per min version.
func (m *TokenManager) RecordMinClientVersion(minVersion string, statusUpgradeRequired bool) {
	cleaned := strings.TrimSpace(minVersion)
	if cleaned == "" && !statusUpgradeRequired {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	if cleaned != "" {
		m.minClientVersion = cleaned
	}
	needsUpgrade := statusUpgradeRequired || (cleaned != "" && compareSemver(Version, cleaned) < 0)
	if needsUpgrade {
		m.upgradeRequired = true
		if cleaned != "" {
			m.upgradeHint = fmt.Sprintf(
				"agy-connect %s is below minimum supported version %s — run 'agy-connect update' to upgrade.",
				Version, cleaned,
			)
		} else {
			m.upgradeHint = fmt.Sprintf(
				"agy-connect %s is outdated (HTTP 426 Upgrade Required) — run 'agy-connect update' to upgrade.",
				Version,
			)
		}
		logKey := cleaned
		if logKey == "" {
			logKey = "426"
		}
		if m.lastLoggedMinVer != logKey {
			m.lastLoggedMinVer = logKey
			fmt.Fprintf(os.Stderr, "[WARN] %s\n", m.upgradeHint)
		}
	} else if cleaned != "" {
		m.upgradeRequired = false
		m.upgradeHint = ""
	}
}

// Invalidate immediately clears the cached RAM access token if it matches failedToken
// (e.g. after upstream HTTP 401).
func (m *TokenManager) Invalidate(failedToken string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if failedToken != "" {
		m.lastInvalidatedToken = failedToken
	}
	if failedToken == "" || m.accessToken == failedToken {
		m.accessToken = ""
		m.expiresAt = time.Time{}
	}
}

func (m *TokenManager) resolvePortalURLUnlocked() string {
	if cp := strings.TrimRight(strings.TrimSpace(m.creds.ControlPlaneURL), "/"); cp != "" {
		return cp
	}
	if b := strings.TrimSpace(m.creds.BrokerURL); b != "" {
		if origin, err := extractOrigin(b); err == nil && origin != "" {
			return origin
		}
	}
	return strings.TrimRight(strings.TrimSpace(m.creds.GatewayURL), "/")
}

type refreshParams struct {
	brokerURL      string
	deviceID       string
	refreshToken   string
	portalURL      string
	lockPath       string
	refreshLead    time.Duration
	invalidatedTok string
}

func (m *TokenManager) effectiveExpiryGraceLocked() time.Duration {
	if m.expiryGrace > 0 {
		return m.expiryGrace
	}
	return DefaultTokenExpiryGrace
}

func (m *TokenManager) startRefreshLocked() *refreshCall {
	call := &refreshCall{done: make(chan struct{})}
	m.inFlight = call
	params := refreshParams{
		brokerURL:      m.creds.BrokerURL,
		deviceID:       m.creds.DeviceID,
		refreshToken:   m.creds.RefreshToken,
		portalURL:      m.resolvePortalURLUnlocked(),
		lockPath:       m.lockPath,
		refreshLead:    m.refreshBefore,
		invalidatedTok: m.lastInvalidatedToken,
	}
	go m.runRefresh(call, params)
	return call
}

// GetToken returns a valid in-RAM `agy_bt_<jwt>` access token. While more than 5 seconds
// remain before expiry inside the 2-minute refresh window, it returns the current token
// immediately and triggers a single deduplicated background renewal against POST <brokerUrl>/token.
// It blocks waiting for renewal only when the token is missing or has 5 seconds or less left.
func (m *TokenManager) GetToken(ctx context.Context) (string, error) {
	m.mu.Lock()
	now := m.now()
	if m.accessToken != "" && now.Add(m.refreshBefore).Before(m.expiresAt) {
		tok := m.accessToken
		m.mu.Unlock()
		return tok, nil
	}
	if m.permanentErr != nil && now.Before(m.permanentErrUntil) {
		cachedErr := m.permanentErr
		m.mu.Unlock()
		return "", cachedErr
	}
	if m.accessToken != "" && now.Add(m.effectiveExpiryGraceLocked()).Before(m.expiresAt) {
		tok := m.accessToken
		if m.inFlight == nil {
			m.startRefreshLocked()
		}
		m.mu.Unlock()
		return tok, nil
	}
	call := m.inFlight
	if call == nil {
		call = m.startRefreshLocked()
	}
	m.mu.Unlock()

	select {
	case <-call.done:
		return call.token, call.err
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func isTerminalRevocationCode(code string) bool {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case "DEVICE_REVOKED", "DEVICE_NOT_FOUND", "INVALID_REFRESH_TOKEN",
		"REFRESH_TOKEN_REUSE", "TOKEN_REUSE_DETECTED", "USER_INACTIVE",
		"DEVICE_REAUTH_REQUIRED", "COHORT_EXPIRED", "TEAM_INACTIVE",
		"LOCAL_AUTH_DISABLED", "BROKER_DISABLED":
		return true
	default:
		return false
	}
}

func isLoopbackHTTPURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || !strings.EqualFold(u.Scheme, "http") {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	return isLoopbackLocalhostName(host) || host == "::1"
}

func validateRuntimeEndpointURL(fieldName, candidate, currentBrokerURL, currentGatewayURL string) (string, error) {
	policy, err := loadEffectiveHostPolicy("", nil, nil)
	if err != nil {
		return "", err
	}
	return validateRuntimeEndpointURLWithPolicy(fieldName, candidate, currentBrokerURL, currentGatewayURL, policy)
}

func validateRuntimeEndpointURLWithPolicy(fieldName, candidate, currentBrokerURL, currentGatewayURL string, policy *effectiveHostPolicy) (string, error) {
	allowLocalHTTP := isLoopbackHTTPURL(currentBrokerURL) || isLoopbackHTTPURL(currentGatewayURL)
	if policy == nil {
		return "", fmt.Errorf("%s URL rejected: host policy unavailable", fieldName)
	}
	if policy.RequirePinned && len(policy.Patterns) == 0 {
		return "", fmt.Errorf("%s URL rejected: pinned broker host policy allows zero hosts", fieldName)
	}
	var patterns []string
	if policy.RequirePinned {
		patterns = policy.Patterns
	}
	norm, _, err := validateEnrollEndpointURL(fieldName, candidate, patterns, allowLocalHTTP)
	return norm, err
}

func (m *TokenManager) runRefresh(call *refreshCall, params refreshParams) {
	brokerURL := params.brokerURL
	deviceID := params.deviceID
	refreshToken := params.refreshToken
	portalURL := params.portalURL
	lockPath := params.lockPath

	// Run refresh with bounded context so one cancelled caller cannot starve waiting callers.
	refreshCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// Acquire cross-process OS file lock (~/.config/antigravity/refresh.lock) BEFORE checking
	// persisted credentials and calling POST /token so concurrent CLI/daemon processes never
	// race single-use refresh-token rotation and trigger TOKEN_REUSE_DETECTED.
	if m.useFileLock {
		unlockFile, lockErr := AcquireRefreshFileLock(refreshCtx, lockPath)
		if lockErr != nil {
			m.mu.Lock()
			m.lastErrorCode = "REFRESH_LOCK_FAILED"
			m.lastErrorMessage = lockErr.Error()
			call.err = lockErr
			m.inFlight = nil
			close(call.done)
			m.mu.Unlock()
			return
		}
		defer unlockFile()
	}

	// Reload durable credentials from secure storage under the lock so we always send the
	// latest rotated refreshToken (short-lived access tokens are kept strictly in RAM).
	if m.store != nil {
		if fresh, loadErr := m.store.Load(); loadErr == nil && fresh != nil &&
			(fresh.DeviceID == "" || fresh.DeviceID == deviceID) {
			if strings.TrimSpace(fresh.RefreshToken) != "" {
				refreshToken = strings.TrimSpace(fresh.RefreshToken)
			}
			freshBrokerRaw := strings.TrimSpace(fresh.BrokerURL)
			freshGatewayRaw := strings.TrimSpace(fresh.GatewayURL)
			freshOTLPRaw := strings.TrimSpace(fresh.OTLPEndpoint)
			freshControlPlaneRaw := strings.TrimSpace(fresh.ControlPlaneURL)
			var hostPolicy *effectiveHostPolicy
			var hostPolicyErr error
			if freshBrokerRaw != "" || freshGatewayRaw != "" || freshOTLPRaw != "" || freshControlPlaneRaw != "" {
				hostPolicy, hostPolicyErr = loadEffectiveHostPolicy("", nil, nil)
			}

			m.mu.Lock()
			if fresh.RefreshToken != "" {
				m.creds.RefreshToken = fresh.RefreshToken
			}
			if hostPolicyErr == nil {
				if freshBrokerRaw != "" {
					if norm, vErr := validateRuntimeEndpointURLWithPolicy("broker", freshBrokerRaw, m.creds.BrokerURL, m.creds.GatewayURL, hostPolicy); vErr == nil {
						m.creds.BrokerURL = norm
						brokerURL = norm
					}
				}
				if freshGatewayRaw != "" {
					if norm, vErr := validateRuntimeEndpointURLWithPolicy("gateway", freshGatewayRaw, m.creds.BrokerURL, m.creds.GatewayURL, hostPolicy); vErr == nil {
						m.creds.GatewayURL = norm
					}
				}
				if freshOTLPRaw != "" {
					if norm, vErr := validateRuntimeEndpointURLWithPolicy("otlpEndpoint", freshOTLPRaw, m.creds.BrokerURL, m.creds.GatewayURL, hostPolicy); vErr == nil {
						m.creds.OTLPEndpoint = norm
					}
				}
				if freshControlPlaneRaw != "" {
					if norm, vErr := validateRuntimeEndpointURLWithPolicy("controlPlane", freshControlPlaneRaw, m.creds.BrokerURL, m.creds.GatewayURL, hostPolicy); vErr == nil {
						m.creds.ControlPlaneURL = norm
						portalURL = strings.TrimRight(norm, "/")
					}
				}
			}
			if fresh.CopilotSettings != nil {
				m.creds.CopilotSettings = cloneCopilotSettings(fresh.CopilotSettings)
			}
			if fresh.ClaudeCodeSettings != nil {
				m.creds.ClaudeCodeSettings = cloneClaudeCodeSettings(fresh.ClaudeCodeSettings)
			}
			if fresh.CodexSettings != nil {
				m.creds.CodexSettings = cloneCodexSettings(fresh.CodexSettings)
			}
			m.mu.Unlock()
		}
	}

	resp, err := m.executeTokenRefresh(refreshCtx, brokerURL, deviceID, refreshToken, portalURL)

	if err == nil {
		now := m.now()
		ttl := time.Duration(resp.ExpiresIn) * time.Second
		if ttl <= 0 {
			ttl = 15 * time.Minute
		}
		exp := now.Add(ttl)
		if jwtExp, parseErr := ParseBrokerTokenExpiry(resp.AccessToken); parseErr == nil && jwtExp.Before(exp) {
			exp = jwtExp
		}

		var respPolicy *effectiveHostPolicy
		var respPolicyErr error
		if resp.GatewayURL != "" || resp.OTLPEndpoint != "" {
			respPolicy, respPolicyErr = loadEffectiveHostPolicy("", nil, nil)
		}

		m.mu.Lock()
		m.accessToken = resp.AccessToken
		m.expiresAt = exp
		m.lastInvalidatedToken = ""
		m.lastErrorCode = ""
		m.lastErrorMessage = ""
		m.permanentErr = nil
		m.permanentErrUntil = time.Time{}
		m.revocationCleanedUp = false

		// Strictly never persist AccessToken / AccessTokenExpiresAt into StoredCredentials.
		m.creds.AccessToken = ""
		m.creds.AccessTokenExpiresAt = ""
		if resp.RefreshToken != "" && resp.RefreshToken != m.creds.RefreshToken {
			m.creds.RefreshToken = resp.RefreshToken
		}
		if resp.GatewayURL != "" {
			vErr := respPolicyErr
			var norm string
			if vErr == nil {
				norm, vErr = validateRuntimeEndpointURLWithPolicy("gateway", resp.GatewayURL, m.creds.BrokerURL, m.creds.GatewayURL, respPolicy)
			}
			if vErr != nil {
				fmt.Fprintf(os.Stderr, "[WARN] Ignoring server-returned gatewayUrl from /token: %v\n", vErr)
			} else if norm != strings.TrimRight(m.creds.GatewayURL, "/") {
				m.creds.GatewayURL = norm
			}
		}
		if resp.OTLPEndpoint != "" {
			vErr := respPolicyErr
			var norm string
			if vErr == nil {
				norm, vErr = validateRuntimeEndpointURLWithPolicy("otlpEndpoint", resp.OTLPEndpoint, m.creds.BrokerURL, m.creds.GatewayURL, respPolicy)
			}
			if vErr != nil {
				fmt.Fprintf(os.Stderr, "[WARN] Ignoring server-returned otlpEndpoint from /token: %v\n", vErr)
			} else if norm != m.creds.OTLPEndpoint {
				m.creds.OTLPEndpoint = norm
			}
		}
		if len(resp.AllowedModels) > 0 {
			m.creds.AllowedModels = normalizeAllowedModels(resp.AllowedModels)
		}
		var updatedClaudeSettings *BrokerClaudeCodeSettings
		var updatedCodexSettings *BrokerCodexSettings
		if resp.CopilotSettings != nil {
			m.creds.CopilotSettings = cloneCopilotSettings(resp.CopilotSettings)
		}
		if resp.ClaudeCodeSettings != nil {
			m.creds.ClaudeCodeSettings = cloneClaudeCodeSettings(resp.ClaudeCodeSettings)
			updatedClaudeSettings = cloneClaudeCodeSettings(resp.ClaudeCodeSettings)
		}
		if resp.CodexSettings != nil {
			m.creds.CodexSettings = cloneCodexSettings(resp.CodexSettings)
			updatedCodexSettings = cloneCodexSettings(resp.CodexSettings)
		}
		codexEnabledAfter := m.creds.CodexSettings != nil && m.creds.CodexSettings.Enabled
		var credsToPersist *StoredCredentials
		if m.store != nil {
			m.creds.UpdatedAt = now.Format(time.RFC3339)
			credsToPersist = m.creds.Clone()
			credsToPersist.AccessToken = ""
			credsToPersist.AccessTokenExpiresAt = ""
		}
		cfgMgr := m.configMgr
		allowedModels := resp.AllowedModels
		claudeHandler := m.onClaudeCodeSettings
		codexHandler := m.onCodexSettings
		m.mu.Unlock()

		// Persist rotated refresh token while STILL holding the cross-process file lock so
		// waiting processes immediately read the rotated state. Surface persistence failures
		// instead of silently dropping the rotated refresh token.
		var persistErr error
		if credsToPersist != nil {
			if saveErr := m.store.Save(credsToPersist); saveErr != nil {
				fmt.Fprintf(os.Stderr, "[ERROR] Failed to persist rotated credentials to %s: %v\n", m.store.BackendName(), saveErr)
				persistErr = fmt.Errorf("persist rotated credentials to %s: %w", m.store.BackendName(), saveErr)
			}
		}
		if persistErr != nil {
			m.mu.Lock()
			m.lastErrorCode = "CREDENTIAL_SAVE_FAILED"
			m.lastErrorMessage = persistErr.Error()
			call.err = persistErr
			m.inFlight = nil
			close(call.done)
			m.mu.Unlock()
			return
		}
		if len(allowedModels) > 0 && cfgMgr != nil {
			_, _ = cfgMgr.SyncAllowedModels(allowedModels)
		}
		if updatedClaudeSettings != nil && claudeHandler != nil {
			claudeHandler(updatedClaudeSettings)
		}
		if codexHandler != nil {
			if updatedCodexSettings != nil {
				codexHandler(updatedCodexSettings)
			} else if len(allowedModels) > 0 && codexEnabledAfter {
				codexHandler(nil)
			}
		}

		m.mu.Lock()
		call.token = resp.AccessToken
		m.inFlight = nil
		close(call.done)
		m.mu.Unlock()
		return
	}

	var cleanupCfgMgr *ConfigManager
	m.mu.Lock()
	var brokerErr *BrokerRefreshError
	if errors.As(err, &brokerErr) {
		m.lastErrorCode = brokerErr.Code
		m.lastErrorMessage = brokerErr.Message
		if brokerErr.Permanent {
			backoff := m.permanentBackoff
			if backoff <= 0 {
				backoff = DefaultPermanentErrorBackoff
			}
			m.permanentErr = brokerErr
			m.permanentErrUntil = m.now().Add(backoff)
			if isTerminalRevocationCode(brokerErr.Code) && m.configMgr != nil && !m.revocationCleanedUp {
				m.revocationCleanedUp = true
				cleanupCfgMgr = m.configMgr
			}
		}
	} else {
		m.lastErrorCode = "TOKEN_REFRESH_FAILED"
		m.lastErrorMessage = err.Error()
	}

	call.err = err
	m.inFlight = nil
	close(call.done)
	m.mu.Unlock()

	if cleanupCfgMgr != nil && isDaemonSessionOwner(cleanupCfgMgr, m) {
		_, _ = cleanupCfgMgr.RemoveCopilotCLI()
		_, _ = cleanupCfgMgr.RemoveClaudeCodeConfig()
		_, _ = cleanupCfgMgr.RemoveCodexConfig()
	}
}

func (m *TokenManager) executeTokenRefresh(
	ctx context.Context,
	brokerURL string,
	deviceID string,
	refreshToken string,
	portalURL string,
) (*TokenRefreshResponse, error) {
	endpoint := strings.TrimRight(strings.TrimSpace(brokerURL), "/") + "/token"
	// Per wire contract: `ath` MUST be omitted on /token.
	dpopProof, err := SignDPoPProof(m.privKey, http.MethodPost, endpoint, "", m.dpopNow())
	if err != nil {
		return nil, fmt.Errorf("sign DPoP proof for /token: %w", err)
	}

	bodyBytes, err := json.Marshal(map[string]string{
		"deviceId":     deviceID,
		"refreshToken": refreshToken,
	})
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, fmt.Errorf("create /token request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("DPoP", dpopProof)
	req.Header.Set("X-AGY-Client-Version", Version)

	resp, err := m.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("broker /token request failed: %w", err)
	}
	defer resp.Body.Close()
	m.RecordServerDateFromResponse(resp)

	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, fmt.Errorf("read /token response: %w", err)
	}

	minClientVer := strings.TrimSpace(resp.Header.Get(MinClientVersionHeader))
	if minClientVer == "" && resp.StatusCode == http.StatusUpgradeRequired {
		minClientVer = extractMinClientVersionFromBody(respBody)
	}
	if minClientVer != "" || resp.StatusCode == http.StatusUpgradeRequired {
		m.RecordMinClientVersion(minClientVer, resp.StatusCode == http.StatusUpgradeRequired)
	}

	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusUpgradeRequired {
			return nil, classifyUpgradeRequiredError(minClientVer, respBody, portalURL)
		}
		if classified := classifyBrokerRefreshError(resp.StatusCode, respBody, portalURL); classified != nil {
			return nil, classified
		}
		return nil, fmt.Errorf("broker /token returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
	}

	var parsed TokenRefreshResponse
	if err := json.Unmarshal(respBody, &parsed); err != nil {
		return nil, fmt.Errorf("parse /token response: %w", err)
	}
	if !strings.HasPrefix(parsed.AccessToken, BrokerTokenPrefix) {
		return nil, errors.New("broker /token returned accessToken without agy_bt_ prefix")
	}
	return &parsed, nil
}

func extractBrokerErrorCodeAndMsg(rawBody []byte) (code string, serverMsg string) {
	trimmed := bytes.TrimSpace(rawBody)
	if len(trimmed) == 0 {
		return "", ""
	}
	var obj map[string]any
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return "", string(trimmed)
	}
	if c, ok := obj["code"].(string); ok && strings.TrimSpace(c) != "" {
		code = strings.ToUpper(strings.TrimSpace(c))
	} else if c, ok := obj["errorCode"].(string); ok && strings.TrimSpace(c) != "" {
		code = strings.ToUpper(strings.TrimSpace(c))
	}
	switch errField := obj["error"].(type) {
	case string:
		serverMsg = strings.TrimSpace(errField)
	case map[string]any:
		if m, ok := errField["message"].(string); ok {
			serverMsg = strings.TrimSpace(m)
		}
		if code == "" {
			if details, ok := errField["details"].([]any); ok {
				for _, item := range details {
					if dm, ok := item.(map[string]any); ok {
						if r, ok := dm["reason"].(string); ok && strings.TrimSpace(r) != "" {
							code = strings.ToUpper(strings.TrimSpace(r))
							break
						}
					}
				}
			}
		}
	}
	if serverMsg == "" {
		if m, ok := obj["message"].(string); ok {
			serverMsg = strings.TrimSpace(m)
		}
	}
	return code, serverMsg
}

func extractMinClientVersionFromBody(rawBody []byte) string {
	trimmed := bytes.TrimSpace(rawBody)
	if len(trimmed) == 0 {
		return ""
	}
	var obj map[string]any
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return ""
	}
	for _, key := range []string{"minClientVersion", "minSupportedVersion", "minimumVersion"} {
		if v, ok := obj[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func classifyUpgradeRequiredError(minClientVer string, rawBody []byte, portalURL string) *BrokerRefreshError {
	code, serverMsg := extractBrokerErrorCodeAndMsg(rawBody)
	if code == "" {
		code = "CLIENT_UPGRADE_REQUIRED"
	}
	var msg string
	if strings.TrimSpace(minClientVer) != "" {
		msg = fmt.Sprintf(
			"Your agy-connect client (v%s) is below the minimum supported version (%s). Run 'agy-connect update' to upgrade.",
			Version, strings.TrimSpace(minClientVer),
		)
	} else if serverMsg != "" {
		msg = serverMsg + " Run 'agy-connect update' to upgrade."
	} else {
		msg = fmt.Sprintf(
			"Your agy-connect client (v%s) requires an upgrade (HTTP 426). Run 'agy-connect update' to upgrade.",
			Version,
		)
	}
	return &BrokerRefreshError{
		HTTPStatus:      http.StatusUpgradeRequired,
		GRPCStatus:      "FAILED_PRECONDITION",
		Code:            code,
		Message:         msg,
		ControlPlaneURL: portalURL,
		Permanent:       true,
	}
}

func classifyBrokerRefreshError(httpStatus int, rawBody []byte, portalURL string) *BrokerRefreshError {
	code, serverMsg := extractBrokerErrorCodeAndMsg(rawBody)
	portalHint := ""
	if strings.TrimSpace(portalURL) != "" {
		portalHint = fmt.Sprintf(" Visit %s to re-enroll or check access.", strings.TrimRight(strings.TrimSpace(portalURL), "/"))
	}

	switch code {
	case "DEVICE_REVOKED":
		return &BrokerRefreshError{
			HTTPStatus:      http.StatusUnauthorized,
			GRPCStatus:      "UNAUTHENTICATED",
			Code:            code,
			Message:         "This workstation enrollment was revoked or expired. Run 'agy-connect login' or open a new enrollment link to reconnect." + portalHint,
			ControlPlaneURL: portalURL,
			Permanent:       true,
		}
	case "DEVICE_REAUTH_REQUIRED":
		return &BrokerRefreshError{
			HTTPStatus:      http.StatusUnauthorized,
			GRPCStatus:      "UNAUTHENTICATED",
			Code:            code,
			Message:         "Your sign-in reached the 30-day limit for your identity provider. Run 'agy-connect login' to sign in again." + portalHint,
			ControlPlaneURL: portalURL,
			Permanent:       true,
		}
	case "TOKEN_REUSE_DETECTED", "REFRESH_TOKEN_REUSE":
		return &BrokerRefreshError{
			HTTPStatus:      http.StatusUnauthorized,
			GRPCStatus:      "UNAUTHENTICATED",
			Code:            code,
			Message:         "Refresh token reuse was detected and this workstation session was revoked for your security. Run 'agy-connect login' to re-authenticate." + portalHint,
			ControlPlaneURL: portalURL,
			Permanent:       true,
		}
	case "INVALID_REFRESH_TOKEN":
		return &BrokerRefreshError{
			HTTPStatus:      http.StatusUnauthorized,
			GRPCStatus:      "UNAUTHENTICATED",
			Code:            code,
			Message:         "Your saved sign-in is no longer valid. Run 'agy-connect login' to sign in again." + portalHint,
			ControlPlaneURL: portalURL,
			Permanent:       true,
		}
	case "COHORT_EXPIRED":
		return &BrokerRefreshError{
			HTTPStatus:      http.StatusForbidden,
			GRPCStatus:      "PERMISSION_DENIED",
			Code:            code,
			Message:         "Your program cohort grant has expired. Contact your program administrator or renew your cohort access." + portalHint,
			ControlPlaneURL: portalURL,
			Permanent:       true,
		}
	case "USER_INACTIVE":
		return &BrokerRefreshError{
			HTTPStatus:      http.StatusForbidden,
			GRPCStatus:      "PERMISSION_DENIED",
			Code:            code,
			Message:         "Your Antigravity Enterprise account is currently inactive or suspended. Contact your administrator to reactivate access." + portalHint,
			ControlPlaneURL: portalURL,
			Permanent:       true,
		}
	case "BROKER_DISABLED":
		return &BrokerRefreshError{
			HTTPStatus:      http.StatusForbidden,
			GRPCStatus:      "PERMISSION_DENIED",
			Code:            code,
			Message:         "The zero-key-exposure token broker is disabled by organization policy. Contact your administrator for current access instructions." + portalHint,
			ControlPlaneURL: portalURL,
			Permanent:       true,
		}
	case "LOCAL_AUTH_DISABLED":
		return &BrokerRefreshError{
			HTTPStatus:      http.StatusForbidden,
			GRPCStatus:      "PERMISSION_DENIED",
			Code:            code,
			Message:         "Your organization switched to corporate SSO — run 'agy-connect login' to sign in via SSO." + portalHint,
			ControlPlaneURL: portalURL,
			Permanent:       true,
		}
	case "TEAM_INACTIVE":
		return &BrokerRefreshError{
			HTTPStatus:      http.StatusForbidden,
			GRPCStatus:      "PERMISSION_DENIED",
			Code:            code,
			Message:         "Your team or business unit is currently inactive. Contact your administrator to reactivate access." + portalHint,
			ControlPlaneURL: portalURL,
			Permanent:       true,
		}
	case "DEVICE_NOT_FOUND":
		return &BrokerRefreshError{
			HTTPStatus:      http.StatusUnauthorized,
			GRPCStatus:      "UNAUTHENTICATED",
			Code:            code,
			Message:         "This workstation enrollment was not found on the server. Run 'agy-connect login' to re-enroll this device." + portalHint,
			ControlPlaneURL: portalURL,
			Permanent:       true,
		}
	case "CLIENT_VERSION_UNSUPPORTED", "CLIENT_UPGRADE_REQUIRED":
		return classifyUpgradeRequiredError(extractMinClientVersionFromBody(rawBody), rawBody, portalURL)
	default:
		if code != "" {
			msg := serverMsg
			if msg == "" {
				msg = fmt.Sprintf("broker /token returned HTTP %d (%s)", httpStatus, code)
			}
			return &BrokerRefreshError{
				HTTPStatus:      http.StatusBadGateway,
				GRPCStatus:      "UNAVAILABLE",
				Code:            code,
				Message:         msg,
				ControlPlaneURL: portalURL,
				Permanent:       false,
			}
		}
		return nil
	}
}

// LoopbackProxy is the hardened 127.0.0.1 DPoP-signing proxy server.
type LoopbackProxy struct {
	tokens           *TokenManager
	httpClient       *http.Client
	maxBody          int64
	usage            *UsageTracker
	mu               sync.RWMutex
	noAttribution    bool
	workDir          string
	downgradeMu      sync.Mutex
	downgradeNoticed map[string]struct{}
	downgradeOrder   []string
}

func NewLoopbackProxy(tokens *TokenManager, httpClient *http.Client) *LoopbackProxy {
	if httpClient == nil {
		httpClient = newProxyHTTPClient()
	}
	noAttr := false
	if tokens != nil {
		tokens.mu.Lock()
		if tokens.creds != nil {
			noAttr = tokens.creds.NoAttribution
		}
		tokens.mu.Unlock()
	}
	return &LoopbackProxy{
		tokens:        tokens,
		httpClient:    httpClient,
		maxBody:       MaxProxyRequestBodySize,
		usage:         NewUsageTracker(tokens, httpClient),
		noAttribution: noAttr,
	}
}

// SetNoAttribution toggles automatic X-AGY-* attribution header injection and .agy-project reading
// on proxied requests. Explicit X-AGY-Team-Id billing scope (from AGY_TEAM_ID or the caller) is still emitted.
func (p *LoopbackProxy) SetNoAttribution(disabled bool) {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.noAttribution = disabled
	p.mu.Unlock()
}

// SetWorkDir overrides the working directory used for .git/config & .agy-project attribution discovery.
func (p *LoopbackProxy) SetWorkDir(dir string) {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.workDir = dir
	p.mu.Unlock()
}

func (p *LoopbackProxy) attributionConfig() (disabled bool, workDir string) {
	p.mu.RLock()
	disabled = p.noAttribution
	workDir = p.workDir
	p.mu.RUnlock()
	return disabled, workDir
}

// Usage returns the passive usage tracker attached to this proxy.
func (p *LoopbackProxy) Usage() *UsageTracker {
	return p.usage
}

// StartUsagePoller starts the adaptive burn-rate cloud usage poller.
func (p *LoopbackProxy) StartUsagePoller(ctx context.Context) {
	if p != nil && p.usage != nil {
		p.usage.Start(ctx)
	}
}

// Close stops background usage polling timers cleanly.
func (p *LoopbackProxy) Close() {
	if p != nil && p.usage != nil {
		p.usage.Close()
	}
}

func defaultAdminSettingsPaths() []string {
	switch runtime.GOOS {
	case "darwin":
		return []string{
			"/Library/Application Support/Antigravity/admin_settings.json",
			"/etc/antigravity/admin_settings.json",
		}
	case "windows":
		progData := strings.TrimSpace(os.Getenv("ProgramData"))
		if progData == "" {
			progData = `C:\ProgramData`
		}
		return []string{
			filepath.Join(progData, "Antigravity", "admin_settings.json"),
		}
	default:
		return []string{
			"/etc/antigravity/admin_settings.json",
		}
	}
}

func resolveCorporateCACertPath(envBundlePath string, adminSettingsPaths []string) string {
	if envPath := strings.TrimSpace(envBundlePath); envPath != "" {
		return envPath
	}
	for _, cfgPath := range adminSettingsPaths {
		raw, err := os.ReadFile(cfgPath)
		if err != nil {
			continue
		}
		var parsed struct {
			CACertPath string `json:"caCertPath"`
			Gateway    *struct {
				CACertPath string `json:"caCertPath"`
			} `json:"gateway"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			continue
		}
		if p := strings.TrimSpace(parsed.CACertPath); p != "" {
			return p
		}
		if parsed.Gateway != nil {
			if p := strings.TrimSpace(parsed.Gateway.CACertPath); p != "" {
				return p
			}
		}
	}
	return ""
}

// loadCorporateRootCAsFromPaths loads a custom corporate CA PEM bundle from AGY_CORP_CA_BUNDLE
// or MDM admin_settings.json (`caCertPath`) and appends it to the OS system cert pool.
// Returns (nil, nil) when no custom CA bundle is configured (preserving default system roots).
func loadCorporateRootCAsFromPaths(envBundlePath string, adminSettingsPaths []string) (*x509.CertPool, error) {
	caPath := resolveCorporateCACertPath(envBundlePath, adminSettingsPaths)
	if caPath == "" {
		return nil, nil
	}
	pemBytes, err := os.ReadFile(caPath)
	if err != nil {
		return nil, fmt.Errorf("read corporate CA bundle %s: %w", caPath, err)
	}
	pool, poolErr := x509.SystemCertPool()
	if poolErr != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(pemBytes) {
		return nil, fmt.Errorf("no valid PEM certificates found in corporate CA bundle %s", caPath)
	}
	return pool, nil
}

type idleTimeoutConn struct {
	net.Conn
	timeout time.Duration
}

func (c *idleTimeoutConn) Read(p []byte) (int, error) {
	if c.timeout > 0 {
		_ = c.Conn.SetReadDeadline(time.Now().Add(c.timeout))
	}
	return c.Conn.Read(p)
}

func (c *idleTimeoutConn) Write(p []byte) (int, error) {
	if c.timeout > 0 {
		_ = c.Conn.SetWriteDeadline(time.Now().Add(c.timeout))
	}
	return c.Conn.Write(p)
}

type idleDeadlineReader struct {
	r       io.Reader
	rc      *http.ResponseController
	timeout time.Duration
}

func (r *idleDeadlineReader) Read(p []byte) (int, error) {
	if r.rc != nil && r.timeout > 0 {
		_ = r.rc.SetReadDeadline(time.Now().Add(r.timeout))
	}
	n, err := r.r.Read(p)
	if err == io.EOF {
		r.clear()
	}
	return n, err
}

func (r *idleDeadlineReader) clear() {
	if r.rc != nil {
		_ = r.rc.SetReadDeadline(time.Time{})
	}
}

func newUpstreamTransportWithPool(responseHeaderTimeout time.Duration, pool *x509.CertPool, streamIdleTimeout time.Duration) *http.Transport {
	tlsCfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
		RootCAs:    pool,
	}
	baseDialer := &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	dialFn := baseDialer.DialContext
	if streamIdleTimeout > 0 {
		dialFn = func(ctx context.Context, network, addr string) (net.Conn, error) {
			conn, err := baseDialer.DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return &idleTimeoutConn{Conn: conn, timeout: streamIdleTimeout}, nil
		}
	}
	return &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           dialFn,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   32,
		MaxConnsPerHost:       maxLocalProxyConnections,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: responseHeaderTimeout,
		ExpectContinueTimeout: 1 * time.Second,
		DisableCompression:    true,
		TLSClientConfig:       tlsCfg,
	}
}

func newUpstreamTransport(responseHeaderTimeout time.Duration) *http.Transport {
	var pool *x509.CertPool
	if loaded, err := loadCorporateRootCAsFromPaths(os.Getenv("AGY_CORP_CA_BUNDLE"), defaultAdminSettingsPaths()); err != nil {
		fmt.Fprintf(os.Stderr, "[WARN] Corporate CA bundle ignored: %v\n", err)
	} else {
		pool = loaded
	}
	return newUpstreamTransportWithPool(responseHeaderTimeout, pool, 0)
}

type reloadingCATransport struct {
	mu                    sync.Mutex
	responseHeaderTimeout time.Duration
	streamIdleTimeout     time.Duration
	envBundleFn           func() string
	adminPathsFn          func() []string
	transport             *http.Transport
	lastEpoch             int64
	lastPath              string
	lastModTime           time.Time
	lastSize              int64
	hasFile               bool
	initialized           bool
}

func newReloadingCATransport(responseHeaderTimeout, streamIdleTimeout time.Duration) *reloadingCATransport {
	return &reloadingCATransport{
		responseHeaderTimeout: responseHeaderTimeout,
		streamIdleTimeout:     streamIdleTimeout,
		envBundleFn:           func() string { return os.Getenv("AGY_CORP_CA_BUNDLE") },
		adminPathsFn:          defaultAdminSettingsPaths,
	}
}

func (rt *reloadingCATransport) currentTransport() *http.Transport {
	epoch := caReloadEpoch.Load()
	envBundle := ""
	if rt.envBundleFn != nil {
		envBundle = rt.envBundleFn()
	}
	var adminPaths []string
	if rt.adminPathsFn != nil {
		adminPaths = rt.adminPathsFn()
	}
	caPath := resolveCorporateCACertPath(envBundle, adminPaths)
	var modTime time.Time
	var size int64
	hasFile := false
	if caPath != "" {
		if info, err := os.Stat(caPath); err == nil && !info.IsDir() {
			modTime = info.ModTime()
			size = info.Size()
			hasFile = true
		}
	}

	rt.mu.Lock()
	unchanged := rt.initialized &&
		rt.lastEpoch == epoch &&
		rt.lastPath == caPath &&
		rt.hasFile == hasFile &&
		(!hasFile || (rt.lastModTime.Equal(modTime) && rt.lastSize == size))
	if unchanged && rt.transport != nil {
		tr := rt.transport
		rt.mu.Unlock()
		return tr
	}
	old := rt.transport
	rt.mu.Unlock()

	var pool *x509.CertPool
	if loaded, err := loadCorporateRootCAsFromPaths(envBundle, adminPaths); err != nil {
		fmt.Fprintf(os.Stderr, "[WARN] Corporate CA bundle reload ignored: %v\n", err)
	} else {
		pool = loaded
	}
	next := newUpstreamTransportWithPool(rt.responseHeaderTimeout, pool, rt.streamIdleTimeout)

	rt.mu.Lock()
	rt.transport = next
	rt.lastEpoch = epoch
	rt.lastPath = caPath
	rt.lastModTime = modTime
	rt.lastSize = size
	rt.hasFile = hasFile
	rt.initialized = true
	rt.mu.Unlock()

	if old != nil {
		old.CloseIdleConnections()
	}
	return next
}

func (rt *reloadingCATransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return rt.currentTransport().RoundTrip(req)
}

func (rt *reloadingCATransport) CloseIdleConnections() {
	rt.mu.Lock()
	tr := rt.transport
	rt.mu.Unlock()
	if tr != nil {
		tr.CloseIdleConnections()
	}
}

func restrictedUpstreamRedirect(req *http.Request, via []*http.Request) error {
	if len(via) == 0 {
		return nil
	}
	if len(via) >= 2 {
		return errors.New("stopped after 2 redirects")
	}
	orig := via[0].URL
	next := req.URL
	if orig == nil || next == nil || next.Host == "" {
		return errors.New("refusing redirect to invalid URL")
	}
	if next.User != nil {
		return errors.New("refusing redirect containing userinfo")
	}
	origScheme := strings.ToLower(orig.Scheme)
	nextScheme := strings.ToLower(next.Scheme)
	origHost := strings.ToLower(strings.TrimSuffix(orig.Hostname(), "."))
	nextHost := strings.ToLower(strings.TrimSuffix(next.Hostname(), "."))
	origPort := orig.Port()
	if origPort == "" {
		if origScheme == "https" {
			origPort = "443"
		} else {
			origPort = "80"
		}
	}
	nextPort := next.Port()
	if nextPort == "" {
		if nextScheme == "https" {
			nextPort = "443"
		} else {
			nextPort = "80"
		}
	}

	if origScheme == "https" && nextScheme != "https" {
		return fmt.Errorf("refusing insecure redirect downgrade from https to %s", nextScheme)
	}
	if nextScheme != "https" && !(nextScheme == "http" && (isLoopbackLocalhostName(origHost) || origHost == "::1")) {
		return fmt.Errorf("refusing redirect to unsupported scheme %s", nextScheme)
	}
	// Never pivot from a non-loopback origin into loopback/link-local addresses.
	if !isLoopbackLocalhostName(origHost) && origHost != "::1" {
		if isLoopbackLocalhostName(nextHost) || nextHost == "::1" {
			return fmt.Errorf("refusing redirect to loopback host %s", nextHost)
		}
		if ip := net.ParseIP(nextHost); ip != nil && (ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsPrivate()) {
			return fmt.Errorf("refusing redirect to private/link-local IP %s", nextHost)
		}
	}
	sameOrigin := origScheme == nextScheme && origHost == nextHost && origPort == nextPort
	if !sameOrigin {
		policy, err := loadEffectiveHostPolicy("", nil, nil)
		if err != nil || policy == nil || !policy.RequirePinned || policy.checkHost("redirect", nextHost) != nil {
			return fmt.Errorf("refusing cross-origin redirect to %s://%s", nextScheme, next.Host)
		}
		// Strip bound auth/custom headers on cross-host redirects.
		req.Header.Del("Authorization")
		req.Header.Del("DPoP")
	}
	return nil
}

func newUpstreamHTTPClient() *http.Client {
	// Bounded response-header timeout for broker sign-in, refresh, doctor, and control-plane calls,
	// with automatic CA bundle reload and strict same-origin/pinned-host redirect checks (max 2).
	return &http.Client{
		Transport:     newReloadingCATransport(120*time.Second, 0),
		CheckRedirect: restrictedUpstreamRedirect,
	}
}

func newProxyHTTPClient() *http.Client {
	// No total ResponseHeaderTimeout so long-thinking models and SSE inference streams remain
	// unbounded in total duration, while enforcing per-read/write idle socket timeouts, CA reload,
	// and never following upstream redirects (prevents SSRF pivoting).
	return &http.Client{
		Transport: newReloadingCATransport(0, proxyStreamIdleTimeout),
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

type boundedListener struct {
	net.Listener
	sem       chan struct{}
	closeOnce sync.Once
	done      chan struct{}
}

type boundedConn struct {
	net.Conn
	releaseOnce sync.Once
	release     func()
}

func (c *boundedConn) Close() error {
	err := c.Conn.Close()
	c.releaseOnce.Do(c.release)
	return err
}

// limitListener caps simultaneous accepted TCP connections without external dependencies.
func limitListener(l net.Listener, n int) net.Listener {
	if n <= 0 {
		return l
	}
	return &boundedListener{
		Listener: l,
		sem:      make(chan struct{}, n),
		done:     make(chan struct{}),
	}
}

func (l *boundedListener) acquire() bool {
	select {
	case <-l.done:
		return false
	case l.sem <- struct{}{}:
		return true
	}
}

func (l *boundedListener) release() { <-l.sem }

func (l *boundedListener) Accept() (net.Conn, error) {
	if !l.acquire() {
		return nil, net.ErrClosed
	}
	c, err := l.Listener.Accept()
	if err != nil {
		l.release()
		return nil, err
	}
	return &boundedConn{Conn: c, release: l.release}, nil
}

func (l *boundedListener) Close() error {
	l.closeOnce.Do(func() { close(l.done) })
	return l.Listener.Close()
}

// ServeHTTP enforces loopback DNS-rebinding, CSRF, path-traversal, and X-AGY-Local-Secret checks
// before signing per-request RFC 9449 DPoP proofs and streaming upstream responses unbuffered.
func (p *LoopbackProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// 1. DNS-rebinding protection: strictly enforce loopback Host header (and exact bound port).
	reqHost, reqPort, ok := parseLoopbackHost(r.Host)
	if !ok {
		writeJSONError(w, http.StatusForbidden, "Forbidden Host header")
		return
	}
	if localAddr, okAddr := r.Context().Value(http.LocalAddrContextKey).(*net.TCPAddr); okAddr && localAddr != nil && localAddr.Port > 0 && reqPort != localAddr.Port {
		writeJSONError(w, http.StatusForbidden, "Forbidden Host header port")
		return
	}

	// 2. CSRF protection: reject cross-site Sec-Fetch-Site and any non-matching Origin.
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site") {
		writeJSONError(w, http.StatusForbidden, "Cross-site request blocked")
		return
	}
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
		if !isAllowedLoopbackOrigin(origin, reqHost, reqPort) {
			writeJSONError(w, http.StatusForbidden, "Cross-origin request blocked")
			return
		}
	}

	// 3. Path-traversal & encoded delimiter protection on raw request URI, RawPath, and decoded Path.
	rawPathPart := r.RequestURI
	if idx := strings.IndexByte(rawPathPart, '?'); idx >= 0 {
		rawPathPart = rawPathPart[:idx]
	}
	if hasForbiddenEncodedPathChars(rawPathPart) || hasForbiddenEncodedPathChars(r.URL.RawPath) {
		writeJSONError(w, http.StatusBadRequest, "Invalid encoded path delimiter")
		return
	}
	if hasPathTraversal(r.URL.Path) || hasPathTraversal(r.URL.RawPath) || hasPathTraversal(rawPathPart) {
		writeJSONError(w, http.StatusBadRequest, "Invalid path traversal segment")
		return
	}

	// 4. Loopback health endpoints (requires loopback Host + CSRF check).
	// Without a valid X-AGY-Local-Secret, return only {"ok": true|false} with no identity/URL metadata.
	// When X-AGY-Health-Nonce (16-128 chars) is provided, return X-AGY-Health-Proof = HMAC-SHA256(localSecret, nonce)
	// so callers can prove listener ownership without ever transmitting the raw secret first.
	if r.URL.Path == "/healthz" || r.URL.Path == "/_agy_connect/health" {
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
			return
		}
		var localSecret string
		if p.tokens != nil {
			_, _, _, localSecret, _ = p.tokens.SnapshotMetadata()
		}
		providedSecret := strings.TrimSpace(r.Header.Get(LocalSecretHeaderName))
		hasValidSecret := localSecret != "" && subtle.ConstantTimeCompare([]byte(providedSecret), []byte(localSecret)) == 1
		if !hasValidSecret {
			if isOTLPDerivedKeyRequest(r, localSecret) {
				writeJSONError(w, http.StatusForbidden, "Route not allowed for OTLP key")
				return
			}
			if derived := parseDerivedToolRequest(r, localSecret); derived.surface != "" && !derived.routeAllowed {
				switch derived.surface {
				case copilotCLISurface:
					writeJSONError(w, http.StatusForbidden, "Route not allowed for Copilot CLI")
					return
				case claudeCodeSurface:
					writeJSONError(w, http.StatusForbidden, "Route not allowed for Claude Code")
					return
				case codexSurface:
					writeJSONError(w, http.StatusForbidden, "Route not allowed for Codex")
					return
				}
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if nonce := strings.TrimSpace(r.Header.Get(healthNonceHeaderName)); nonce != "" && localSecret != "" && isValidHealthNonce(nonce) {
			w.Header().Set(healthProofHeaderName, computeHealthProof(localSecret, nonce))
		}
		w.WriteHeader(http.StatusOK)
		if !hasValidSecret {
			healthy := p.tokens != nil && p.tokens.SnapshotHealth().Status == "ok"
			_ = json.NewEncoder(w).Encode(map[string]bool{"ok": healthy})
			return
		}
		health := p.tokens.SnapshotHealth()
		if p.usage != nil {
			health.OtlpForwardedCount, health.LastOtlpSuccessAt = p.usage.SnapshotOTLPStats()
		}
		_ = json.NewEncoder(w).Encode(health)
		return
	}

	// 5. Per-install X-AGY-Local-Secret validation (constant-time comparison). Derived tool keys
	//    (Copilot CLI, Claude Code, Codex, and OTLP-only) are strictly scoped to their own route allowlists.
	_, _, gatewayURL, localSecret, _ := p.tokens.SnapshotMetadata()
	providedSecret := strings.TrimSpace(r.Header.Get(LocalSecretHeaderName))
	hasValidMasterSecret := localSecret != "" && subtle.ConstantTimeCompare([]byte(providedSecret), []byte(localSecret)) == 1
	escapedPath := strings.TrimPrefix(r.URL.EscapedPath(), "/")
	isOTLPKey := false
	if !hasValidMasterSecret && isOTLPDerivedKeyRequest(r, localSecret) {
		if r.Method != http.MethodPost || !strings.HasPrefix(escapedPath, "agy-otel/") {
			writeJSONError(w, http.StatusForbidden, "Route not allowed for OTLP key")
			return
		}
		isOTLPKey = true
	}
	derived := parseDerivedToolRequest(r, localSecret)
	if derived.surface == claudeCodeSurface && !derived.routeAllowed {
		writeJSONError(w, http.StatusForbidden, "Route not allowed for Claude Code")
		return
	}
	if derived.surface == codexSurface {
		if isWebSocketUpgradeRequest(r) && (r.URL.Path == "/v1/responses" || r.URL.Path == "/v1/models") {
			writeCodexWebSocketRejected(w)
			return
		}
		if !derived.routeAllowed {
			writeJSONError(w, http.StatusForbidden, "Route not allowed for Codex")
			return
		}
	}
	isCopilotCLI := derived.surface == copilotCLISurface && derived.routeAllowed
	isClaudeCode := derived.surface == claudeCodeSurface && derived.routeAllowed
	isCodex := derived.surface == codexSurface && derived.routeAllowed
	isDerivedTool := isCopilotCLI || isClaudeCode || isCodex
	derivedCWD := derived.cwd
	if !isDerivedTool && !isOTLPKey && !hasValidMasterSecret {
		writeJSONError(w, http.StatusForbidden, "Forbidden: invalid or missing X-AGY-Local-Secret")
		return
	}
	if !isDerivedTool && !isOTLPKey && isWebSocketUpgradeRequest(r) && (r.URL.Path == "/v1/responses" || r.URL.Path == "/responses") {
		writeCodexWebSocketRejected(w)
		return
	}

	// 5b. Loopback personal usage endpoint (guarded by Host, Origin/CSRF, and X-AGY-Local-Secret).
	if r.URL.Path == "/_agy_connect/usage" {
		p.usage.HandleUsageEndpoint(w, r)
		return
	}

	// 5c. Authenticated local top-up proxy action so CLI/VSIX processes route through the
	//     running daemon's single-flight TokenManager instead of racing refresh-token rotation.
	if r.URL.Path == "/_agy_connect/topup" {
		p.handleLocalTopUpEndpoint(w, r)
		return
	}

	// 5d. Authenticated end-to-end gateway route verification (matching the VS Code extension contract).
	if r.URL.Path == "/_agy_connect/verify-route" {
		p.handleVerifyRouteEndpoint(w, r)
		return
	}

	cleanPath := rewriteBareOTLPPath(escapedPath)

	// 6. Immediately acknowledge Antigravity /v1internal:* & /v1beta:* telemetry endpoints.
	if strings.HasPrefix(cleanPath, "v1internal:") || strings.HasPrefix(cleanPath, "v1beta:") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("{}"))
		return
	}

	// 7. Enforce allowed upstream inference & OTLP path prefixes.
	if !isAllowedProxyPath(cleanPath) {
		writeJSONError(w, http.StatusNotFound, "Unsupported proxy path")
		return
	}

	// 8. Validate Content-Length and cap request body size.
	if r.ContentLength > p.maxBody {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "Request body too large")
		return
	}

	// 9. Acquire short-lived in-RAM broker access token (single-flight refresh if <2m remaining).
	accessToken, err := p.tokens.GetToken(r.Context())
	if err != nil {
		var brokerErr *BrokerRefreshError
		if errors.As(err, &brokerErr) && brokerErr.Permanent {
			refusal := gatewayRefusal{
				status:    brokerErr.HTTPStatus,
				code:      brokerErr.Code,
				message:   brokerErr.Message,
				portalURL: firstText(brokerErr.ControlPlaneURL, p.portalURLForRefusal()),
			}
			if isCopilotCLI && writeCopilotCLIRefusal(w, refusal) {
				return
			}
			if isClaudeCode && writeClaudeCodeRefusal(w, refusal) {
				return
			}
			if isCodex && writeCodexRefusal(w, refusal) {
				return
			}
			writeGoogleAPIError(
				w,
				brokerErr.HTTPStatus,
				brokerErr.GRPCStatus,
				brokerErr.Code,
				brokerErr.Message,
				brokerErr.ControlPlaneURL,
			)
			return
		}
		writeJSONError(w, http.StatusBadGateway, "Unable to obtain broker access token: "+err.Error())
		return
	}

	// 10. Construct upstream URL and per-request RFC 9449 DPoP proof (with `ath` bound to accessToken).
	upstreamBase := strings.TrimRight(strings.TrimSpace(gatewayURL), "/")
	if upstreamBase == "" {
		writeJSONError(w, http.StatusBadGateway, "Gateway URL is not configured")
		return
	}
	targetWithoutQuery := upstreamBase + "/" + cleanPath
	targetURL := targetWithoutQuery
	if r.URL.RawQuery != "" {
		targetURL = targetWithoutQuery + "?" + r.URL.RawQuery
	}

	dpopProof, err := SignDPoPProof(p.tokens.PrivateKey(), r.Method, targetWithoutQuery, accessToken, p.tokens.dpopNow())
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "Failed to sign DPoP proof")
		return
	}

	isCopilotVSCode := !isDerivedTool && !isOTLPKey && strings.EqualFold(strings.TrimSpace(r.Header.Get(AttributionClientSurfaceHeader)), copilotVSCodeSurface)
	isCopilotChat := (isCopilotCLI || isCopilotVSCode) && r.Method == http.MethodPost && cleanPath == "v1/chat/completions"
	isCodexResponses := isCodex && r.Method == http.MethodPost && cleanPath == "v1/responses"

	var reqBody io.Reader
	var requestedModel string
	contentLength := r.ContentLength
	var bodyIdleReader *idleDeadlineReader
	if r.Body != nil && r.Body != http.NoBody {
		srcBody := io.Reader(r.Body)
		if proxyBodyReadIdleTimeout > 0 {
			bodyIdleReader = &idleDeadlineReader{
				r:       r.Body,
				rc:      http.NewResponseController(w),
				timeout: proxyBodyReadIdleTimeout,
			}
			defer bodyIdleReader.clear()
			srcBody = bodyIdleReader
		}
		limited := http.MaxBytesReader(w, io.NopCloser(srcBody), p.maxBody)
		if isCopilotChat || isCodexResponses {
			peek, readErr := io.ReadAll(io.LimitReader(limited, maxCopilotModelPeekBytes+1))
			if readErr != nil {
				var maxBytesErr *http.MaxBytesError
				if errors.As(readErr, &maxBytesErr) {
					writeJSONError(w, http.StatusRequestEntityTooLarge, "Request body too large")
					return
				}
				writeJSONError(w, http.StatusBadRequest, "Failed to read request body")
				return
			}
			if int64(len(peek)) <= maxCopilotModelPeekBytes {
				requestedModel = extractRequestedModelFromJSON(peek)
				reqBody = bytes.NewReader(peek)
				contentLength = int64(len(peek))
			} else {
				requestedModel = extractRequestedModelFromJSONPrefix(peek)
				reqBody = io.MultiReader(bytes.NewReader(peek), limited)
			}
		} else {
			reqBody = limited
		}
	}

	upReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, reqBody)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "Invalid upstream request")
		return
	}
	if contentLength > 0 {
		upReq.ContentLength = contentLength
	}

	copySanitizedRequestHeaders(upReq.Header, r.Header, isDerivedTool || isOTLPKey)
	upReq.Header.Set("Authorization", "Bearer "+accessToken)
	upReq.Header.Set("DPoP", dpopProof)
	upReq.Header.Set("X-AGY-Client-Version", Version)
	if isCopilotCLI {
		upReq.Header.Set(AttributionClientSurfaceHeader, copilotCLISurface)
		// We could not read the reason in a packed refusal.
		upReq.Header.Del("Accept-Encoding")
	} else if isClaudeCode {
		upReq.Header.Set(AttributionClientSurfaceHeader, claudeCodeSurface)
		// Strip Accept-Encoding after sanitizeRequestHeaders so final refusals can be inspected.
		upReq.Header.Del("Accept-Encoding")
	} else if isCodex {
		upReq.Header.Set(AttributionClientSurfaceHeader, resolveCodexClientSurface(r.Header.Get("User-Agent")))
		// Strip Accept-Encoding after sanitization so final refusals and downgrade SSE can be inspected.
		upReq.Header.Del("Accept-Encoding")
	} else if isCopilotChat {
		upReq.Header.Del("Accept-Encoding")
	}

	isOTLP := strings.HasPrefix(cleanPath, "agy-otel/")
	if isOTLP {
		ensureOTLPUserAgent(upReq.Header)
	}
	noAttr, workDir := p.attributionConfig()
	if isDerivedTool {
		// Map the tool's per-session ID header to X-AGY-Conversation-Id when not already set.
		if strings.TrimSpace(upReq.Header.Get(AttributionConversationHeader)) == "" {
			if sessionID := strings.TrimSpace(r.Header.Get("X-Client-Session-Id")); sessionID != "" && !containsControlChars(sessionID) {
				if len(sessionID) > 128 {
					sessionID = sessionID[:128]
				}
				upReq.Header.Set(AttributionConversationHeader, sessionID)
			}
		}
		// Never apply the daemon's startup cwd attribution to derived-tool requests.
		if !noAttr && derivedCWD != "" {
			for k, v := range ResolveDirectoryAttributionHeaders(derivedCWD) {
				if strings.TrimSpace(upReq.Header.Get(k)) == "" && v != "" {
					upReq.Header.Set(k, v)
				}
			}
		}
		if strings.TrimSpace(upReq.Header.Get(AttributionWorkflowHeader)) == "" {
			upReq.Header.Set(AttributionWorkflowHeader, DetectWorkflowType())
		}
	} else {
		for k, v := range ResolveAttributionHeaders(workDir, !noAttr) {
			if strings.TrimSpace(upReq.Header.Get(k)) == "" && v != "" {
				upReq.Header.Set(k, v)
			}
		}
	}

	reqStarted := p.tokens.now()
	upResp, err := p.httpClient.Do(upReq)
	if err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "Request body too large")
			return
		}
		writeJSONError(w, http.StatusBadGateway, "Upstream gateway request failed: "+err.Error())
		return
	}
	p.tokens.RecordServerDateFromResponse(upResp)

	// 11. Auto-invalidate RAM token immediately on upstream HTTP 401; retry idempotent body-less
	//     GET/HEAD requests once with a fresh token (matching JS loopbackProxy.js).
	if upResp.StatusCode == http.StatusUnauthorized {
		p.tokens.Invalidate(accessToken)
		isRetryableRead := (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
			(r.Body == nil || r.Body == http.NoBody || r.ContentLength == 0)
		if isRetryableRead {
			if freshTok, tokErr := p.tokens.GetToken(r.Context()); tokErr == nil && freshTok != "" && freshTok != accessToken {
				if freshDPoP, dpopErr := SignDPoPProof(p.tokens.PrivateKey(), r.Method, targetWithoutQuery, freshTok, p.tokens.dpopNow()); dpopErr == nil {
					if retryReq, rErr := http.NewRequestWithContext(r.Context(), r.Method, targetURL, nil); rErr == nil {
						retryReq.Header = upReq.Header.Clone()
						retryReq.Header.Set("Authorization", "Bearer "+freshTok)
						retryReq.Header.Set("DPoP", freshDPoP)
						if retryResp, doErr := p.httpClient.Do(retryReq); doErr == nil {
							_ = upResp.Body.Close()
							upResp = retryResp
							accessToken = freshTok
							p.tokens.RecordServerDateFromResponse(upResp)
							if upResp.StatusCode == http.StatusUnauthorized {
								p.tokens.Invalidate(accessToken)
							}
						}
					}
				}
			}
		}
	}
	defer upResp.Body.Close()
	if minVer := strings.TrimSpace(upResp.Header.Get(MinClientVersionHeader)); minVer != "" || upResp.StatusCode == http.StatusUpgradeRequired {
		p.tokens.RecordMinClientVersion(minVer, upResp.StatusCode == http.StatusUpgradeRequired)
	}

	if isOTLP && p.usage != nil {
		p.usage.RecordOTLPForward(upResp.StatusCode)
	}

	var obs *StreamUsageObserver
	if p.usage != nil && isTrackableInferenceCall(r.Method, cleanPath, upResp.Header) {
		obs = p.usage.BeginCall(cleanPath, reqStarted, upResp.StatusCode, upResp.Header)
	}

	upBody := io.Reader(upResp.Body)
	// After a 401 the Copilot CLI tries again by itself, and then there is a new token.
	if isCopilotCLI && upResp.StatusCode >= 400 && upResp.StatusCode != http.StatusUnauthorized {
		start, _ := io.ReadAll(io.LimitReader(upResp.Body, maxRefusalBodySize))
		refusal := readGatewayRefusal(upResp.StatusCode, upResp.Header, start)
		refusal.portalURL = p.portalURLForRefusal()
		if writeCopilotCLIRefusal(w, refusal) {
			obs.Finish()
			return
		}
		upBody = io.MultiReader(bytes.NewReader(start), upResp.Body)
	} else if (isClaudeCode || isCodex) && upResp.StatusCode >= 400 && upResp.StatusCode != http.StatusUnauthorized {
		// Stream compressed, SSE, >64 KiB, 401, and retryable 429/5xx bodies through unchanged.
		contentEncoding := strings.TrimSpace(upResp.Header.Get("Content-Encoding"))
		uncompressed := contentEncoding == "" || strings.EqualFold(contentEncoding, "identity")
		isSSE := strings.HasPrefix(strings.ToLower(strings.TrimSpace(upResp.Header.Get("Content-Type"))), "text/event-stream")
		if uncompressed && !isSSE {
			start, _ := io.ReadAll(io.LimitReader(upResp.Body, maxRefusalBodySize+1))
			if len(start) <= maxRefusalBodySize {
				refusal := readGatewayRefusal(upResp.StatusCode, upResp.Header, start)
				refusal.portalURL = p.portalURLForRefusal()
				wrote := false
				if isCodex {
					wrote = writeCodexRefusal(w, refusal)
				} else {
					wrote = writeClaudeCodeRefusal(w, refusal)
				}
				if wrote {
					obs.Finish()
					return
				}
			}
			upBody = io.MultiReader(bytes.NewReader(start), upResp.Body)
		}
	}

	if isCodexResponses && upResp.StatusCode == http.StatusOK {
		conversationID := sanitizeInlineLabel(firstText(upReq.Header.Get(AttributionConversationHeader), r.Header.Get(AttributionConversationHeader)), 128)
		if requestedModel == "" {
			requestedModel = strings.TrimSpace(upResp.Header.Get("X-AGY-Requested-Model"))
		}
		servedModel := sanitizeInlineLabel(upResp.Header.Get("X-AGY-Served-Model"), maxTeamNameRunes)
		mediaType, _, _ := mime.ParseMediaType(upResp.Header.Get("Content-Type"))
		contentEncoding := strings.TrimSpace(upResp.Header.Get("Content-Encoding"))
		uncompressed := contentEncoding == "" || strings.EqualFold(contentEncoding, "identity")
		if uncompressed && strings.EqualFold(mediaType, "text/event-stream") &&
			conversationID != "" && !p.isDowngradeNoticed(conversationID) &&
			isDowngradeBudgetAction(upResp.Header.Get("X-AGY-Budget-Action")) &&
			servedModel != "" && (requestedModel == "" || !strings.EqualFold(requestedModel, servedModel)) {
			downgradeNotice := formatDowngradeNotice(servedModel)
			copySanitizedResponseHeaders(w.Header(), upResp.Header)
			w.Header().Del("Content-Length")
			w.WriteHeader(upResp.StatusCode)
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			streamCodexResponsesSSE(w, upBody, obs, func(meta codexDeltaMeta, withEventHeader bool) {
				if p.markDowngradeNoticedIfNew(conversationID) {
					writeCodexOutputTextDeltaSSE(w, meta, downgradeNotice, withEventHeader)
				}
			})
			if obs != nil {
				obs.Finish()
			}
			return
		}
	}

	if isCopilotChat && upResp.StatusCode == http.StatusOK {
		conversationID := sanitizeInlineLabel(firstText(upReq.Header.Get(AttributionConversationHeader), r.Header.Get(AttributionConversationHeader)), 128)
		if requestedModel == "" {
			requestedModel = strings.TrimSpace(upResp.Header.Get("X-AGY-Requested-Model"))
		}
		servedModel := sanitizeInlineLabel(upResp.Header.Get("X-AGY-Served-Model"), maxTeamNameRunes)
		downgradeNotice := ""
		if conversationID != "" &&
			isDowngradeBudgetAction(upResp.Header.Get("X-AGY-Budget-Action")) &&
			servedModel != "" && requestedModel != "" && !strings.EqualFold(requestedModel, servedModel) {
			downgradeNotice = formatDowngradeNotice(servedModel)
		}
		mediaType, _, _ := mime.ParseMediaType(upResp.Header.Get("Content-Type"))
		contentEncoding := strings.TrimSpace(upResp.Header.Get("Content-Encoding"))
		uncompressed := contentEncoding == "" || strings.EqualFold(contentEncoding, "identity")

		if uncompressed && strings.EqualFold(mediaType, "text/event-stream") && (isCopilotCLI || downgradeNotice != "") {
			copySanitizedResponseHeaders(w.Header(), upResp.Header)
			w.Header().Del("Content-Length")
			w.WriteHeader(upResp.StatusCode)
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			var onFirstText func()
			if downgradeNotice != "" {
				onFirstText = func() {
					if p.markDowngradeNoticedIfNew(conversationID) {
						now := p.tokens.now()
						writeCopilotChatChunkSSE(w, fmt.Sprintf("chatcmpl-downgrade-%d", now.UnixMilli()), now.Unix(), servedModel, downgradeNotice, nil)
					}
				}
			}
			streamCopilotSSE(w, upBody, obs, firstText(servedModel, requestedModel, "company-gateway"), p.tokens.now, isCopilotCLI, onFirstText)
			if obs != nil {
				obs.Finish()
			}
			return
		}

		if uncompressed && strings.EqualFold(mediaType, "application/json") && downgradeNotice != "" && !p.isDowngradeNoticed(conversationID) {
			raw, readErr := io.ReadAll(io.LimitReader(upBody, maxCopilotJSONRewriteBytes+1))
			if readErr != nil {
				writeJSONError(w, http.StatusBadGateway, "Upstream gateway response interrupted")
				if obs != nil {
					obs.Finish()
				}
				return
			}
			if int64(len(raw)) <= maxCopilotJSONRewriteBytes {
				out := raw
				if rewritten, ok := prependDowngradeNoticeToChatJSON(raw, downgradeNotice); ok && p.markDowngradeNoticedIfNew(conversationID) {
					out = rewritten
				}
				copySanitizedResponseHeaders(w.Header(), upResp.Header)
				w.Header().Set("Content-Length", strconv.Itoa(len(out)))
				w.WriteHeader(upResp.StatusCode)
				_, _ = w.Write(out)
				if obs != nil {
					obs.ObserveChunk(raw)
					obs.Finish()
				}
				return
			}
			upBody = io.MultiReader(bytes.NewReader(raw), upResp.Body)
		}
	}

	copySanitizedResponseHeaders(w.Header(), upResp.Header)
	w.WriteHeader(upResp.StatusCode)

	// 12. Stream upstream response body unbuffered via http.Flusher (SSE-safe) while tapping usage passively.
	streamWithFlush(w, upBody, obs)
	if obs != nil {
		obs.Finish()
	}
}

const maxCopilotCLICWDBytes = 4096

type derivedToolAuth struct {
	surface      string
	cwd          string
	routeAllowed bool
}

func matchDerivedToolKey(candidate, expectedKey string) (bool, string) {
	if candidate == "" || expectedKey == "" {
		return false, ""
	}
	keyPart, encodedCWD, hasDot := strings.Cut(candidate, ".")
	if !hmac.Equal([]byte(keyPart), []byte(expectedKey)) {
		return false, ""
	}
	if !hasDot || encodedCWD == "" {
		return true, ""
	}
	return true, decodeCopilotCLICWD(encodedCWD)
}

func isAllowedClaudeCodeRoute(method, path string) bool {
	switch method + " " + path {
	case "POST /v1/messages", "POST /v1/messages/count_tokens", "GET /v1/models":
		return true
	default:
		return false
	}
}

func isAllowedCodexRoute(method, path string) bool {
	switch method + " " + path {
	case "POST /v1/responses", "GET /v1/models":
		return true
	default:
		return false
	}
}

func isWebSocketUpgradeRequest(r *http.Request) bool {
	for _, val := range r.Header.Values("Upgrade") {
		for _, tok := range strings.Split(val, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), "websocket") {
				return true
			}
		}
	}
	return false
}

func resolveCodexClientSurface(userAgent string) string {
	lower := strings.ToLower(userAgent)
	if strings.Contains(lower, "codex_vscode") || strings.Contains(lower, "codex-vscode") {
		return codexVSCodeSurface
	}
	return codexCLISurface
}

func isOTLPDerivedKeyRequest(r *http.Request, localSecret string) bool {
	if localSecret == "" || r == nil {
		return false
	}
	otlpKey := deriveOtlpKey(localSecret)
	check := func(candidate string) bool {
		c := strings.TrimSpace(candidate)
		return c != "" && hmac.Equal([]byte(c), []byte(otlpKey))
	}
	if check(r.Header.Get(LocalSecretHeaderName)) {
		return true
	}
	if len(r.Header.Values(LocalSecretHeaderName)) > 0 {
		return false
	}
	if check(r.Header.Get(otlpKeyHeaderName)) {
		return true
	}
	if scheme, token, ok := strings.Cut(strings.TrimSpace(r.Header.Get("Authorization")), " "); ok && strings.EqualFold(scheme, "Bearer") {
		if check(token) {
			return true
		}
	}
	return false
}

// parseDerivedToolRequest validates derived keys for Copilot CLI (Authorization: Bearer),
// Claude Code (X-Api-Key or Authorization: Bearer), and Codex (Authorization: Bearer) in
// constant time. It rejects derived-key auth whenever X-AGY-Local-Secret is present.
func parseDerivedToolRequest(r *http.Request, localSecret string) derivedToolAuth {
	if localSecret == "" || len(r.Header.Values(LocalSecretHeaderName)) > 0 {
		return derivedToolAuth{}
	}
	var bearerToken string
	if scheme, token, ok := strings.Cut(strings.TrimSpace(r.Header.Get("Authorization")), " "); ok && strings.EqualFold(scheme, "Bearer") {
		bearerToken = strings.TrimSpace(token)
	}
	apiKeyToken := strings.TrimSpace(r.Header.Get("X-Api-Key"))

	route := r.Method + " " + r.URL.Path
	if ok, cwd := matchDerivedToolKey(bearerToken, deriveCopilotCLIKey(localSecret)); ok {
		allowed := route == "POST /v1/chat/completions" || route == "GET /v1/models"
		return derivedToolAuth{surface: copilotCLISurface, cwd: cwd, routeAllowed: allowed}
	}

	claudeKey := deriveClaudeCodeKey(localSecret)
	if ok, cwd := matchDerivedToolKey(apiKeyToken, claudeKey); ok {
		return derivedToolAuth{surface: claudeCodeSurface, cwd: cwd, routeAllowed: isAllowedClaudeCodeRoute(r.Method, r.URL.Path)}
	}
	if ok, cwd := matchDerivedToolKey(bearerToken, claudeKey); ok {
		return derivedToolAuth{surface: claudeCodeSurface, cwd: cwd, routeAllowed: isAllowedClaudeCodeRoute(r.Method, r.URL.Path)}
	}

	if ok, cwd := matchDerivedToolKey(bearerToken, deriveCodexKey(localSecret)); ok {
		return derivedToolAuth{surface: codexSurface, cwd: cwd, routeAllowed: isAllowedCodexRoute(r.Method, r.URL.Path)}
	}
	return derivedToolAuth{}
}

// isCopilotCLIRequest is true for a call with the Copilot CLI's own key. That key opens the chat and the list of
// models, and nothing else.
func isCopilotCLIRequest(r *http.Request, localSecret string) bool {
	ok, _ := parseCopilotCLIRequest(r, localSecret)
	return ok
}

// parseCopilotCLIRequest validates `<hmacHex>` or `<hmacHex>.<base64urlNoPad(utf8(cwd))>` in constant time.
// When the optional second segment decodes to an existing absolute directory (<= 4096 bytes, no NUL),
// it is returned as cwd; otherwise cwd is empty and the request is still accepted with home-team attribution.
func parseCopilotCLIRequest(r *http.Request, localSecret string) (bool, string) {
	auth := parseDerivedToolRequest(r, localSecret)
	if auth.surface != copilotCLISurface || !auth.routeAllowed {
		return false, ""
	}
	return true, auth.cwd
}

func decodeCopilotCLICWD(encoded string) string {
	// Allow up to 2 extra raw bytes (trailing \r\n from `pwd | base64`) before enforcing the 4096-byte cap.
	if len(encoded) == 0 || len(encoded) > base64.RawURLEncoding.EncodedLen(maxCopilotCLICWDBytes+2) {
		return ""
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || len(raw) == 0 || len(raw) > maxCopilotCLICWDBytes+2 {
		return ""
	}
	if bytes.IndexByte(raw, 0) >= 0 || !utf8.Valid(raw) {
		return ""
	}
	cwd := strings.TrimRight(string(raw), "\r\n")
	// Reject Windows UNC (\\server\share, //server/share) and device (\\?\, \\.\) paths
	// before calling os.Stat so derived keys cannot trigger outbound SMB/NTLM auth.
	if strings.HasPrefix(cwd, `\\`) || strings.HasPrefix(cwd, `//`) {
		return ""
	}
	if cwd == "" || len(cwd) > maxCopilotCLICWDBytes || containsControlChars(cwd) || !filepath.IsAbs(cwd) {
		return ""
	}
	info, err := os.Stat(cwd)
	if err != nil || !info.IsDir() {
		return ""
	}
	return cwd
}

// writeCopilotCLIRefusal tells the Copilot CLI why a call was refused. The CLI repeats a 429 for almost a minute
// and hides our words for 401 and 403, but it shows them at once for 400 and 402. It returns false, and writes
// nothing, when another try may work.
func writeCopilotCLIRefusal(w http.ResponseWriter, refusal gatewayRefusal) bool {
	reason := refusal.finalReason()
	if reason == "" {
		return false
	}
	status, kind := http.StatusBadRequest, "gateway_refused"
	if refusal.category == "budget" {
		status, kind = http.StatusPaymentRequired, "budget_exceeded"
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"message": reason, "type": kind}})
	return true
}

// writeClaudeCodeRefusal maps final non-retryable gateway refusals to the Anthropic error
// envelope (HTTP 402 for budget, HTTP 400 otherwise). Returns false when another try may work.
func writeClaudeCodeRefusal(w http.ResponseWriter, refusal gatewayRefusal) bool {
	if strings.TrimSpace(refusal.toolLabel) == "" {
		refusal.toolLabel = "Claude Code"
	}
	reason := refusal.finalReason()
	if reason == "" {
		return false
	}
	status, kind := http.StatusBadRequest, "invalid_request_error"
	if refusal.category == "budget" {
		status, kind = http.StatusPaymentRequired, "rate_limit_error"
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(map[string]any{
		"type":  "error",
		"error": map[string]string{"type": kind, "message": reason},
	})
	return true
}

func writeCodexWebSocketRejected(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusUpgradeRequired)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(map[string]any{
		"error": map[string]string{
			"message": "WebSocket connections are not supported here. Use standard HTTP requests.",
			"type":    "invalid_request_error",
			"code":    "websocket_not_supported",
		},
	})
}

// writeCodexRefusal maps final non-retryable gateway refusals to the OpenAI error envelope
// (HTTP 402 for budget, HTTP 400 otherwise). Returns false when another try may work.
func writeCodexRefusal(w http.ResponseWriter, refusal gatewayRefusal) bool {
	if strings.TrimSpace(refusal.toolLabel) == "" {
		refusal.toolLabel = "Codex"
	}
	reason := refusal.finalReason()
	if reason == "" {
		return false
	}
	status, kind := http.StatusBadRequest, "invalid_request_error"
	if refusal.category == "budget" {
		status, kind = http.StatusPaymentRequired, "rate_limit_error"
	}
	code := strings.ToUpper(strings.TrimSpace(refusal.code))
	if code == "" {
		if match := refusalCodePrefixRE.FindStringSubmatch(strings.TrimSpace(refusal.message)); match != nil {
			code = match[1]
		}
	}
	if code == "" {
		switch {
		case status == http.StatusPaymentRequired:
			code = "budget_exceeded"
		case strings.TrimSpace(refusal.category) != "":
			code = strings.ToLower(strings.TrimSpace(refusal.category))
		default:
			code = "policy"
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(map[string]any{
		"error": map[string]string{
			"message": reason,
			"type":    kind,
			"code":    code,
		},
	})
	return true
}

func (p *LoopbackProxy) portalURLForRefusal() string {
	if p == nil {
		return ""
	}
	if p.usage != nil {
		p.usage.mu.Lock()
		var link string
		if p.usage.cloud != nil {
			link = strings.TrimRight(strings.TrimSpace(p.usage.cloud.Links.PortalURL), "/")
		}
		p.usage.mu.Unlock()
		if safe := sanitizeSafeHTTPURL(link); safe != "" {
			return safe
		}
	}
	if p.tokens != nil {
		p.tokens.mu.Lock()
		var cp string
		if p.tokens.creds != nil {
			cp = strings.TrimRight(strings.TrimSpace(p.tokens.creds.ControlPlaneURL), "/")
		}
		p.tokens.mu.Unlock()
		if safe := sanitizeSafeHTTPURL(cp); safe != "" {
			return safe
		}
	}
	return ""
}

func (p *LoopbackProxy) isDowngradeNoticed(conversationID string) bool {
	if p == nil || conversationID == "" {
		return false
	}
	p.downgradeMu.Lock()
	defer p.downgradeMu.Unlock()
	_, seen := p.downgradeNoticed[conversationID]
	return seen
}

func (p *LoopbackProxy) markDowngradeNoticedIfNew(conversationID string) bool {
	if p == nil || conversationID == "" {
		return false
	}
	p.downgradeMu.Lock()
	defer p.downgradeMu.Unlock()
	if _, seen := p.downgradeNoticed[conversationID]; seen {
		return false
	}
	if p.downgradeNoticed == nil {
		p.downgradeNoticed = make(map[string]struct{}, maxDowngradeNoticedConversations)
	}
	if len(p.downgradeOrder) >= maxDowngradeNoticedConversations {
		evict := p.downgradeOrder[0]
		delete(p.downgradeNoticed, evict)
		copy(p.downgradeOrder, p.downgradeOrder[1:])
		p.downgradeOrder[len(p.downgradeOrder)-1] = conversationID
	} else {
		p.downgradeOrder = append(p.downgradeOrder, conversationID)
	}
	p.downgradeNoticed[conversationID] = struct{}{}
	return true
}

func isDowngradeBudgetAction(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "downgrade", "downgraded":
		return true
	default:
		return false
	}
}

func formatDowngradeNotice(servedModel string) string {
	return fmt.Sprintf("Your budget is nearly used up, so %s answers.\n\n", servedModel)
}

func extractRequestedModelFromJSON(data []byte) string {
	var envelope struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(data), &envelope); err != nil {
		return ""
	}
	return strings.TrimSpace(envelope.Model)
}

func extractRequestedModelFromJSONPrefix(prefix []byte) string {
	dec := json.NewDecoder(bytes.NewReader(prefix))
	tok, err := dec.Token()
	if err != nil {
		return ""
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return ""
	}
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return ""
		}
		key, ok := keyTok.(string)
		if !ok {
			return ""
		}
		if key == "model" {
			valTok, err := dec.Token()
			if err != nil {
				return ""
			}
			if model, ok := valTok.(string); ok {
				return strings.TrimSpace(model)
			}
			return ""
		}
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			return ""
		}
	}
	return ""
}

func prependDowngradeNoticeToChatJSON(raw []byte, notice string) ([]byte, bool) {
	var root map[string]json.RawMessage
	if err := json.Unmarshal(bytes.TrimSpace(raw), &root); err != nil || root == nil {
		return nil, false
	}
	choicesRaw, ok := root["choices"]
	if !ok {
		return nil, false
	}
	var choices []json.RawMessage
	if err := json.Unmarshal(choicesRaw, &choices); err != nil || len(choices) == 0 {
		return nil, false
	}
	var firstChoice map[string]json.RawMessage
	if err := json.Unmarshal(choices[0], &firstChoice); err != nil || firstChoice == nil {
		return nil, false
	}
	msgRaw, ok := firstChoice["message"]
	if !ok {
		return nil, false
	}
	var msg map[string]json.RawMessage
	if err := json.Unmarshal(msgRaw, &msg); err != nil || msg == nil {
		return nil, false
	}
	contentRaw := bytes.TrimSpace(msg["content"])
	if len(contentRaw) == 0 || contentRaw[0] != '"' {
		return nil, false
	}
	var content string
	if err := json.Unmarshal(contentRaw, &content); err != nil || content == "" {
		return nil, false
	}
	updatedContent, err := json.Marshal(notice + content)
	if err != nil {
		return nil, false
	}
	msg["content"] = updatedContent
	updatedMsg, err := json.Marshal(msg)
	if err != nil {
		return nil, false
	}
	firstChoice["message"] = updatedMsg
	updatedChoice, err := json.Marshal(firstChoice)
	if err != nil {
		return nil, false
	}
	choices[0] = updatedChoice
	updatedChoices, err := json.Marshal(choices)
	if err != nil {
		return nil, false
	}
	root["choices"] = updatedChoices
	out, err := json.Marshal(root)
	if err != nil {
		return nil, false
	}
	return out, true
}

func writeCopilotChatChunkSSE(w http.ResponseWriter, id string, created int64, model, content string, finishReason any) bool {
	delta := map[string]any{}
	if content != "" {
		delta["role"] = "assistant"
		delta["content"] = content
	}
	chunk := map[string]any{
		"id":      id,
		"object":  "chat.completion.chunk",
		"created": created,
		"model":   model,
		"choices": []map[string]any{
			{
				"index":         0,
				"delta":         delta,
				"finish_reason": finishReason,
			},
		},
	}
	encoded, err := json.Marshal(chunk)
	if err != nil {
		return false
	}
	if _, err := fmt.Fprintf(w, "data: %s\n\n", encoded); err != nil {
		return false
	}
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	return true
}

func isModelArmorBlockedSSELine(line []byte) bool {
	trimmed := bytes.TrimSpace(line)
	if !bytes.HasPrefix(trimmed, []byte("data:")) || !bytes.Contains(bytes.ToUpper(trimmed), []byte("MODEL_ARMOR_RESPONSE_BLOCKED")) {
		return false
	}
	data := bytes.TrimSpace(trimmed[len("data:"):])
	if len(data) == 0 || bytes.Equal(data, []byte("[DONE]")) {
		return false
	}
	var parsed struct {
		Code  string `json:"code"`
		Error any    `json:"error"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(parsed.Code), "MODEL_ARMOR_RESPONSE_BLOCKED") {
		return true
	}
	if errObj, ok := parsed.Error.(map[string]any); ok {
		if code, ok := errObj["code"].(string); ok && strings.EqualFold(strings.TrimSpace(code), "MODEL_ARMOR_RESPONSE_BLOCKED") {
			return true
		}
		if msg, ok := errObj["message"].(string); ok && strings.Contains(msg, "MODEL_ARMOR_RESPONSE_BLOCKED") {
			return true
		}
	}
	return false
}

func sseLineHasAssistantText(line []byte) bool {
	trimmed := bytes.TrimSpace(line)
	if !bytes.HasPrefix(trimmed, []byte("data:")) {
		return false
	}
	data := bytes.TrimSpace(trimmed[len("data:"):])
	if len(data) == 0 || bytes.Equal(data, []byte("[DONE]")) {
		return false
	}
	var parsed struct {
		Choices []struct {
			Delta struct {
				Content string `json:"content"`
			} `json:"delta"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil || len(parsed.Choices) == 0 {
		return false
	}
	return len(parsed.Choices[0].Delta.Content) > 0
}

type codexDeltaMeta struct {
	itemID       *string
	outputIndex  *int
	contentIndex *int
}

func isCodexBlockedSSELine(line []byte) bool {
	if isModelArmorBlockedSSELine(line) {
		return true
	}
	trimmed := bytes.TrimSpace(line)
	if !bytes.HasPrefix(trimmed, []byte("data:")) || !bytes.Contains(bytes.ToUpper(trimmed), []byte("MODEL_ARMOR_RESPONSE_BLOCKED")) {
		return false
	}
	data := bytes.TrimSpace(trimmed[len("data:"):])
	if len(data) == 0 || bytes.Equal(data, []byte("[DONE]")) {
		return false
	}
	var parsed struct {
		Response *struct {
			Error *struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		} `json:"response"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil || parsed.Response == nil || parsed.Response.Error == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(parsed.Response.Error.Code), "MODEL_ARMOR_RESPONSE_BLOCKED") ||
		strings.Contains(parsed.Response.Error.Message, "MODEL_ARMOR_RESPONSE_BLOCKED")
}

func parseCodexOutputTextDelta(line []byte) (codexDeltaMeta, bool) {
	trimmed := bytes.TrimSpace(line)
	if !bytes.HasPrefix(trimmed, []byte("data:")) || !bytes.Contains(trimmed, []byte("response.output_text.delta")) {
		return codexDeltaMeta{}, false
	}
	data := bytes.TrimSpace(trimmed[len("data:"):])
	if len(data) == 0 || bytes.Equal(data, []byte("[DONE]")) {
		return codexDeltaMeta{}, false
	}
	var parsed struct {
		Type         string  `json:"type"`
		Delta        string  `json:"delta"`
		ItemID       *string `json:"item_id"`
		OutputIndex  *int    `json:"output_index"`
		ContentIndex *int    `json:"content_index"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return codexDeltaMeta{}, false
	}
	if parsed.Type != "response.output_text.delta" || len(parsed.Delta) == 0 {
		return codexDeltaMeta{}, false
	}
	return codexDeltaMeta{
		itemID:       parsed.ItemID,
		outputIndex:  parsed.OutputIndex,
		contentIndex: parsed.ContentIndex,
	}, true
}

func writeCodexOutputTextDeltaSSE(w http.ResponseWriter, meta codexDeltaMeta, notice string, withEventHeader bool) bool {
	payload := map[string]any{
		"type":  "response.output_text.delta",
		"delta": notice,
	}
	if meta.itemID != nil {
		payload["item_id"] = *meta.itemID
	}
	if meta.outputIndex != nil {
		payload["output_index"] = *meta.outputIndex
	}
	if meta.contentIndex != nil {
		payload["content_index"] = *meta.contentIndex
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return false
	}
	if withEventHeader {
		if _, err := io.WriteString(w, "event: response.output_text.delta\n"); err != nil {
			return false
		}
	}
	if _, err := fmt.Fprintf(w, "data: %s\n\n", encoded); err != nil {
		return false
	}
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	return true
}

// streamCodexResponsesSSE forwards Responses API SSE lines incrementally and invokes
// onFirstText strictly before the first non-empty, non-blocked response.output_text.delta event.
func streamCodexResponsesSSE(w http.ResponseWriter, body io.Reader, obs *StreamUsageObserver, onFirstText func(codexDeltaMeta, bool)) {
	flusher, canFlush := w.(http.Flusher)
	writeRaw := func(chunk []byte) bool {
		if len(chunk) == 0 {
			return true
		}
		if _, err := w.Write(chunk); err != nil {
			return false
		}
		if canFlush {
			flusher.Flush()
		}
		if obs != nil {
			obs.ObserveChunk(chunk)
		}
		return true
	}

	var pendingLines [][]byte
	pendingBytes := 0
	pendingHasEvent := false
	flushPending := func() bool {
		if len(pendingLines) == 0 {
			return true
		}
		for _, pending := range pendingLines {
			if !writeRaw(pending) {
				pendingLines = nil
				pendingBytes = 0
				pendingHasEvent = false
				return false
			}
		}
		pendingLines = nil
		pendingBytes = 0
		pendingHasEvent = false
		return true
	}

	streamBlocked := false
	handleLine := func(line []byte) bool {
		if onFirstText != nil && !streamBlocked {
			trimmed := bytes.TrimSpace(line)
			if len(trimmed) > 0 && !bytes.HasPrefix(trimmed, []byte("data:")) {
				if pendingBytes+len(line) > maxCopilotCLISSELineBytes {
					if !flushPending() {
						return false
					}
					return writeRaw(line)
				}
				if bytes.HasPrefix(trimmed, []byte("event:")) {
					pendingHasEvent = true
				}
				pendingLines = append(pendingLines, append([]byte(nil), line...))
				pendingBytes += len(line)
				return true
			}
			if isCodexBlockedSSELine(line) {
				streamBlocked = true
				onFirstText = nil
				if !flushPending() {
					return false
				}
				return writeRaw(line)
			}
			if meta, ok := parseCodexOutputTextDelta(line); ok {
				cb := onFirstText
				onFirstText = nil
				cb(meta, pendingHasEvent)
			}
		}
		if !flushPending() {
			return false
		}
		return writeRaw(line)
	}

	buf := make([]byte, 4096)
	var carry []byte
	for {
		n, err := body.Read(buf)
		if n > 0 {
			data := buf[:n]
			if len(carry) > 0 {
				carry = append(carry, data...)
				data = carry
			}
			for {
				idx := bytes.IndexByte(data, '\n')
				if idx < 0 {
					break
				}
				line := data[:idx+1]
				data = data[idx+1:]
				if !handleLine(line) {
					return
				}
			}
			if len(data) > maxCopilotCLISSELineBytes {
				if !flushPending() || !writeRaw(data) {
					return
				}
				carry = carry[:0]
			} else if len(data) > 0 {
				carry = append(carry[:0], data...)
			} else {
				carry = carry[:0]
			}
		}
		if err != nil {
			if len(carry) > 0 {
				_ = handleLine(carry)
			}
			_ = flushPending()
			return
		}
	}
}

// streamCopilotSSE forwards SSE lines immediately on every newline (preserving incremental streaming),
// optionally rewriting mid-stream MODEL_ARMOR_RESPONSE_BLOCKED error frames into a clean assistant stop
// chunk and invoking onFirstText right before the first non-blocked chunk containing assistant text.
func streamCopilotSSE(w http.ResponseWriter, body io.Reader, obs *StreamUsageObserver, model string, nowFn func() time.Time, rewriteBlocked bool, onFirstText func()) {
	flusher, canFlush := w.(http.Flusher)
	emitBlocked := func() {
		now := time.Now().UTC()
		if nowFn != nil {
			now = nowFn()
		}
		chunkID := fmt.Sprintf("chatcmpl-blocked-%d", now.UnixMilli())
		if !writeCopilotChatChunkSSE(w, chunkID, now.Unix(), model, problemAnswerStopped, nil) {
			return
		}
		if !writeCopilotChatChunkSSE(w, chunkID, now.Unix(), model, "", "stop") {
			return
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		if canFlush {
			flusher.Flush()
		}
	}
	writeRaw := func(chunk []byte) bool {
		if len(chunk) == 0 {
			return true
		}
		if _, err := w.Write(chunk); err != nil {
			return false
		}
		if canFlush {
			flusher.Flush()
		}
		if obs != nil {
			obs.ObserveChunk(chunk)
		}
		return true
	}

	buf := make([]byte, 4096)
	var carry []byte
	for {
		n, err := body.Read(buf)
		if n > 0 {
			data := buf[:n]
			if len(carry) > 0 {
				carry = append(carry, data...)
				data = carry
			}
			for {
				idx := bytes.IndexByte(data, '\n')
				if idx < 0 {
					break
				}
				line := data[:idx+1]
				data = data[idx+1:]
				if rewriteBlocked && isModelArmorBlockedSSELine(line) {
					if obs != nil {
						obs.ObserveChunk(line)
					}
					emitBlocked()
					return
				}
				if onFirstText != nil && !isModelArmorBlockedSSELine(line) && sseLineHasAssistantText(line) {
					cb := onFirstText
					onFirstText = nil
					cb()
				}
				if !writeRaw(line) {
					return
				}
			}
			if len(data) > maxCopilotCLISSELineBytes {
				if !writeRaw(data) {
					return
				}
				carry = carry[:0]
			} else if len(data) > 0 {
				carry = append(carry[:0], data...)
			} else {
				carry = carry[:0]
			}
		}
		if err != nil {
			if len(carry) > 0 {
				if rewriteBlocked && isModelArmorBlockedSSELine(carry) {
					if obs != nil {
						obs.ObserveChunk(carry)
					}
					emitBlocked()
					return
				}
				if onFirstText != nil && !isModelArmorBlockedSSELine(carry) && sseLineHasAssistantText(carry) {
					cb := onFirstText
					onFirstText = nil
					cb()
				}
				_ = writeRaw(carry)
			}
			return
		}
	}
}

func streamWithFlush(w http.ResponseWriter, body io.Reader, obs *StreamUsageObserver) {
	flusher, canFlush := w.(http.Flusher)
	buf := make([]byte, 4096)
	for {
		n, err := body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
			if obs != nil {
				obs.ObserveChunk(buf[:n])
			}
		}
		if err != nil {
			return
		}
	}
}

var hopByHopHeaders = map[string]struct{}{
	"connection":          {},
	"keep-alive":          {},
	"proxy-authenticate":  {},
	"proxy-authorization": {},
	"proxy-connection":    {},
	"te":                  {},
	"trailer":             {},
	"trailers":            {},
	"transfer-encoding":   {},
	"upgrade":             {},
}

var strippedInboundHeaders = map[string]struct{}{
	"host":                       {},
	"authorization":              {},
	"api-key":                    {},
	"x-api-key":                  {},
	"x-goog-api-key":             {},
	"x-litellm-api-key":          {},
	"dpop":                       {},
	"x-agy-local-secret":         {},
	"x-agy-otlp-key":             {},
	"x-agy-health-nonce":         {},
	"x-serverless-authorization": {},
	"cookie":                     {},
	"forwarded":                  {},
	"x-real-ip":                  {},
}

func isStrippedInboundHeader(lowerName string, stripAllAgy bool) bool {
	if _, drop := hopByHopHeaders[lowerName]; drop {
		return true
	}
	if _, drop := strippedInboundHeaders[lowerName]; drop {
		return true
	}
	if strings.HasPrefix(lowerName, "x-forwarded-") ||
		strings.HasPrefix(lowerName, "x-goog-iap-") ||
		strings.HasPrefix(lowerName, "x-goog-authenticated-") {
		return true
	}
	if stripAllAgy && strings.HasPrefix(lowerName, "x-agy-") {
		return true
	}
	return false
}

func parseConnectionTokens(h http.Header) map[string]struct{} {
	out := map[string]struct{}{}
	for _, val := range h.Values("Connection") {
		for _, tok := range strings.Split(val, ",") {
			if name := strings.ToLower(strings.TrimSpace(tok)); name != "" {
				out[name] = struct{}{}
			}
		}
	}
	return out
}

func copySanitizedRequestHeaders(dst, src http.Header, stripAllAgy bool) {
	connTokens := parseConnectionTokens(src)
	for k, vals := range src {
		lk := strings.ToLower(k)
		if _, drop := connTokens[lk]; drop {
			continue
		}
		if isStrippedInboundHeader(lk, stripAllAgy) {
			continue
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func copySanitizedResponseHeaders(dst, src http.Header) {
	connTokens := parseConnectionTokens(src)
	for k, vals := range src {
		lk := strings.ToLower(k)
		if _, drop := hopByHopHeaders[lk]; drop {
			continue
		}
		if _, drop := connTokens[lk]; drop {
			continue
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func parseLoopbackHost(hostHeader string) (host string, port int, ok bool) {
	raw := strings.ToLower(strings.TrimSpace(hostHeader))
	if raw == "" {
		return "", 0, false
	}

	var rest string
	switch {
	case strings.HasPrefix(raw, "[::1]"):
		host = "[::1]"
		rest = raw[len("[::1]"):]
	case raw == "127.0.0.1" || strings.HasPrefix(raw, "127.0.0.1:"):
		host = "127.0.0.1"
		rest = raw[len("127.0.0.1"):]
	case raw == "localhost" || strings.HasPrefix(raw, "localhost:"):
		host = "localhost"
		rest = raw[len("localhost"):]
	default:
		return "", 0, false
	}

	if rest == "" {
		return host, 80, true
	}
	if !strings.HasPrefix(rest, ":") {
		return "", 0, false
	}
	p, err := strconv.Atoi(rest[1:])
	if err != nil || p < 1 || p > 65535 {
		return "", 0, false
	}
	return host, p, true
}

func isAllowedLoopbackOrigin(originHeader, reqHost string, reqPort int) bool {
	raw := strings.TrimSpace(originHeader)
	if raw == "" || strings.EqualFold(raw, "null") {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	if !strings.EqualFold(u.Scheme, "http") {
		return false
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return false
	}
	originHost, originPort, ok := parseLoopbackHost(u.Host)
	if !ok {
		return false
	}
	normReqHost := strings.ToLower(strings.TrimSpace(reqHost))
	if normReqHost != "" && originHost != normReqHost {
		return false
	}
	return originPort == reqPort
}

// hasForbiddenEncodedPathChars rejects percent-encoded path/query/fragment delimiters
// (%2f, %5c, %3f, %23, %00) in raw request paths before constructing upstream URLs.
func hasForbiddenEncodedPathChars(rawPath string) bool {
	lower := strings.ToLower(rawPath)
	for _, seq := range []string{"%2f", "%5c", "%3f", "%23", "%00"} {
		if strings.Contains(lower, seq) {
			return true
		}
	}
	return false
}

func hasPathTraversal(rawPath string) bool {
	candidate := rawPath
	for i := 0; i < 3; i++ {
		if strings.ContainsRune(candidate, '\\') || strings.ContainsRune(candidate, '\x00') {
			return true
		}
		for _, seg := range strings.Split(candidate, "/") {
			if seg == ".." || seg == "." {
				return true
			}
		}
		decoded, err := url.PathUnescape(candidate)
		if err != nil {
			return true
		}
		if decoded == candidate {
			break
		}
		candidate = decoded
	}
	return false
}

func rewriteBareOTLPPath(cleanPath string) string {
	normalized := strings.ToLower(strings.TrimRight(cleanPath, "/"))
	switch normalized {
	case "v1/logs", "v1/traces", "v1/metrics":
		return "agy-otel/" + normalized
	default:
		return cleanPath
	}
}

var antigravityUAIndicators = []string{
	"antigravity",
	"agy",
	"jetski",
	"google-genai",
	"gl-go",
}

func hasAntigravityUserAgentIndicator(ua string) bool {
	lower := strings.ToLower(ua)
	for _, ind := range antigravityUAIndicators {
		if strings.Contains(lower, ind) {
			return true
		}
	}
	return false
}

func ensureOTLPUserAgent(h http.Header) {
	ua := strings.TrimSpace(h.Get("User-Agent"))
	if hasAntigravityUserAgentIndicator(ua) {
		return
	}
	suffix := fmt.Sprintf("agy-connect/%s (antigravity-otlp)", Version)
	if ua == "" {
		h.Set("User-Agent", suffix)
	} else {
		h.Set("User-Agent", ua+" "+suffix)
	}
}

func isAllowedProxyPath(cleanPath string) bool {
	if cleanPath == "models" || strings.HasPrefix(cleanPath, "models/") {
		return true
	}
	for _, prefix := range []string{
		"v1beta/",
		"v1beta1/",
		"v1/",
		"agy-otel/",
		"chat/",
	} {
		if strings.HasPrefix(cleanPath, prefix) {
			return true
		}
	}
	return false
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func (p *LoopbackProxy) handleLocalTopUpEndpoint(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	const maxTopUpBody = 64 * 1024
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, maxTopUpBody+1))
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "Failed to read top-up request body")
		return
	}
	if len(rawBody) > maxTopUpBody {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "Top-up request body too large")
		return
	}
	var payload BrokerTopUpCreateRequest
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		writeJSONError(w, http.StatusBadRequest, "Invalid JSON payload for top-up request")
		return
	}

	if payload.DurationDays == 0 {
		rawScope := strings.ToLower(strings.TrimSpace(payload.ScopeType))
		if rawScope == "" && strings.TrimSpace(payload.TeamID) != "" {
			rawScope = "team"
		}
		if rawScope == "team" || rawScope == "bu" {
			payload.DurationDays = defaultSharedTopUpDurationDays(p.tokens.now(), p.usage.cachedMonthlyResetAtISO(rawScope))
		}
	}

	created, err := SubmitBrokerTopUp(r.Context(), p.tokens, p.httpClient, payload, p.tokens.now)
	if err != nil {
		var brokerErr *BrokerRefreshError
		if errors.As(err, &brokerErr) && brokerErr.Permanent {
			writeGoogleAPIError(
				w,
				brokerErr.HTTPStatus,
				brokerErr.GRPCStatus,
				brokerErr.Code,
				brokerErr.Message,
				brokerErr.ControlPlaneURL,
			)
			return
		}
		var httpErr *BrokerHTTPError
		if errors.As(err, &httpErr) && httpErr.StatusCode >= 400 && httpErr.StatusCode < 600 {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(httpErr.StatusCode)
			respObj := map[string]any{"error": httpErr.Message}
			if httpErr.Code != "" {
				respObj["code"] = httpErr.Code
			}
			_ = json.NewEncoder(w).Encode(respObj)
			return
		}
		var valErr *topUpValidationError
		if errors.As(err, &valErr) {
			writeJSONError(w, http.StatusBadRequest, valErr.Error())
			return
		}
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}

	if p.usage != nil {
		p.usage.TriggerDebouncedRefresh()
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	statusCode := http.StatusCreated
	if created.Joined {
		statusCode = http.StatusOK
	}
	w.WriteHeader(statusCode)
	_ = json.NewEncoder(w).Encode(created)
}

func (p *LoopbackProxy) handleVerifyRouteEndpoint(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}

	writeVerify := func(status int, payload map[string]any, retryAfterSec int) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if retryAfterSec > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(retryAfterSec))
		}
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(payload)
	}

	startedAt := p.tokens.now()
	_, _, gatewayURL, _, _ := p.tokens.SnapshotMetadata()
	upstreamBase := strings.TrimRight(strings.TrimSpace(gatewayURL), "/")
	if upstreamBase == "" {
		endedAt := p.tokens.now()
		writeVerify(http.StatusBadGateway, map[string]any{
			"ok":         false,
			"verifiedAt": endedAt.UTC().Format("2006-01-02T15:04:05.000Z"),
			"latencyMs":  max(int64(0), endedAt.Sub(startedAt).Milliseconds()),
			"error":      "Gateway URL is not configured",
			"httpStatus": http.StatusBadGateway,
			"gatewayUrl": "",
		}, 0)
		return
	}

	endpoint := upstreamBase + "/v1/models"
	verifyCtx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	for attempt := 0; attempt < 2; attempt++ {
		accessToken, err := p.tokens.GetToken(verifyCtx)
		if err != nil {
			endedAt := p.tokens.now()
			latencyMs := max(int64(0), endedAt.Sub(startedAt).Milliseconds())
			verifiedAt := endedAt.UTC().Format("2006-01-02T15:04:05.000Z")
			var brokerErr *BrokerRefreshError
			if errors.As(err, &brokerErr) {
				status := brokerErr.HTTPStatus
				if status == 0 {
					status = http.StatusUnauthorized
				}
				retryAfterSec := 0
				if brokerErr.Permanent {
					retryAfterSec = p.tokens.PermanentRetryAfterSec()
				}
				code := strings.ToUpper(strings.TrimSpace(brokerErr.Code))
				upgradeRequired := status == http.StatusUpgradeRequired || code == "CLIENT_UPGRADE_REQUIRED" || code == "CLIENT_VERSION_UNSUPPORTED"
				reEnrollRequired := code == "DEVICE_REVOKED" || code == "DEVICE_REAUTH_REQUIRED" || code == "TOKEN_REUSE_DETECTED" || code == "REFRESH_TOKEN_REUSE" || code == "INVALID_REFRESH_TOKEN" || code == "DEVICE_NOT_FOUND" || code == "LOCAL_AUTH_DISABLED"
				payload := map[string]any{
					"ok":               false,
					"verifiedAt":       verifiedAt,
					"latencyMs":        latencyMs,
					"error":            brokerErr.Message,
					"code":             brokerErr.Code,
					"status":           brokerErr.GRPCStatus,
					"portalUrl":        brokerErr.ControlPlaneURL,
					"upgradeRequired":  upgradeRequired,
					"minClientVersion": p.tokens.SnapshotHealth().MinClientVersion,
					"reEnrollRequired": reEnrollRequired,
					"httpStatus":       status,
					"gatewayUrl":       upstreamBase,
				}
				if retryAfterSec > 0 {
					payload["retryAfterSec"] = retryAfterSec
				}
				writeVerify(status, payload, retryAfterSec)
				return
			}
			writeVerify(http.StatusBadGateway, map[string]any{
				"ok":         false,
				"verifiedAt": verifiedAt,
				"latencyMs":  latencyMs,
				"error":      "Unable to obtain broker access token: " + err.Error(),
				"httpStatus": http.StatusBadGateway,
				"gatewayUrl": upstreamBase,
			}, 0)
			return
		}

		dpopProof, err := SignDPoPProof(p.tokens.PrivateKey(), http.MethodGet, endpoint, accessToken, p.tokens.dpopNow())
		if err != nil {
			endedAt := p.tokens.now()
			writeVerify(http.StatusInternalServerError, map[string]any{
				"ok":         false,
				"verifiedAt": endedAt.UTC().Format("2006-01-02T15:04:05.000Z"),
				"latencyMs":  max(int64(0), endedAt.Sub(startedAt).Milliseconds()),
				"error":      "Failed to sign DPoP proof",
				"httpStatus": http.StatusInternalServerError,
				"gatewayUrl": upstreamBase,
			}, 0)
			return
		}

		upReq, err := http.NewRequestWithContext(verifyCtx, http.MethodGet, endpoint, nil)
		if err != nil {
			endedAt := p.tokens.now()
			writeVerify(http.StatusBadGateway, map[string]any{
				"ok":         false,
				"verifiedAt": endedAt.UTC().Format("2006-01-02T15:04:05.000Z"),
				"latencyMs":  max(int64(0), endedAt.Sub(startedAt).Milliseconds()),
				"error":      "Gateway route verification failed: " + err.Error(),
				"httpStatus": nil,
				"gatewayUrl": upstreamBase,
			}, 0)
			return
		}
		upReq.Header.Set("Authorization", "Bearer "+accessToken)
		upReq.Header.Set("DPoP", dpopProof)
		upReq.Header.Set("Accept", "application/json")
		upReq.Header.Set("User-Agent", fmt.Sprintf("agy-connect/%s", Version))
		upReq.Header.Set("X-AGY-Client-Version", Version)

		upResp, err := p.httpClient.Do(upReq)
		if err != nil {
			endedAt := p.tokens.now()
			writeVerify(http.StatusBadGateway, map[string]any{
				"ok":         false,
				"verifiedAt": endedAt.UTC().Format("2006-01-02T15:04:05.000Z"),
				"latencyMs":  max(int64(0), endedAt.Sub(startedAt).Milliseconds()),
				"error":      "Gateway route verification failed: " + err.Error(),
				"httpStatus": nil,
				"gatewayUrl": upstreamBase,
			}, 0)
			return
		}
		p.tokens.RecordServerDateFromResponse(upResp)
		respBody, readErr := io.ReadAll(io.LimitReader(upResp.Body, 4<<20))
		_ = upResp.Body.Close()
		if readErr != nil {
			endedAt := p.tokens.now()
			writeVerify(http.StatusBadGateway, map[string]any{
				"ok":         false,
				"verifiedAt": endedAt.UTC().Format("2006-01-02T15:04:05.000Z"),
				"latencyMs":  max(int64(0), endedAt.Sub(startedAt).Milliseconds()),
				"error":      "Gateway route verification failed: " + readErr.Error(),
				"httpStatus": nil,
				"gatewayUrl": upstreamBase,
			}, 0)
			return
		}

		minVer := strings.TrimSpace(upResp.Header.Get(MinClientVersionHeader))
		if minVer == "" && upResp.StatusCode == http.StatusUpgradeRequired {
			minVer = extractMinClientVersionFromBody(respBody)
		}
		if minVer != "" || upResp.StatusCode == http.StatusUpgradeRequired {
			p.tokens.RecordMinClientVersion(minVer, upResp.StatusCode == http.StatusUpgradeRequired)
		}

		if upResp.StatusCode == http.StatusUnauthorized && attempt == 0 {
			p.tokens.Invalidate(accessToken)
			continue
		}

		endedAt := p.tokens.now()
		latencyMs := max(int64(0), endedAt.Sub(startedAt).Milliseconds())
		verifiedAt := endedAt.UTC().Format("2006-01-02T15:04:05.000Z")

		if upResp.StatusCode < 200 || upResp.StatusCode >= 300 {
			code, msg := extractBrokerErrorCodeAndMsg(respBody)
			if msg == "" {
				msg = fmt.Sprintf("Gateway returned HTTP %d", upResp.StatusCode)
			}
			payload := map[string]any{
				"ok":         false,
				"verifiedAt": verifiedAt,
				"latencyMs":  latencyMs,
				"error":      msg,
				"httpStatus": upResp.StatusCode,
				"gatewayUrl": upstreamBase,
			}
			if code != "" {
				payload["code"] = code
			}
			writeVerify(http.StatusBadGateway, payload, 0)
			return
		}

		var parsed map[string]any
		if err := json.Unmarshal(bytes.TrimSpace(respBody), &parsed); err != nil || parsed == nil {
			writeVerify(http.StatusBadGateway, map[string]any{
				"ok":         false,
				"verifiedAt": verifiedAt,
				"latencyMs":  latencyMs,
				"error":      "Gateway returned non-JSON response from /v1/models",
				"httpStatus": upResp.StatusCode,
				"gatewayUrl": upstreamBase,
			}, 0)
			return
		}

		modelIDs := extractModelIDsFromResponse(parsed)
		writeVerify(http.StatusOK, map[string]any{
			"ok":         true,
			"verifiedAt": verifiedAt,
			"latencyMs":  latencyMs,
			"modelCount": len(modelIDs),
			"modelIds":   modelIDs,
			"gatewayUrl": upstreamBase,
		}, 0)
		return
	}

	endedAt := p.tokens.now()
	writeVerify(http.StatusBadGateway, map[string]any{
		"ok":         false,
		"verifiedAt": endedAt.UTC().Format("2006-01-02T15:04:05.000Z"),
		"latencyMs":  max(int64(0), endedAt.Sub(startedAt).Milliseconds()),
		"error":      "Gateway route verification failed after retry",
		"httpStatus": http.StatusUnauthorized,
		"gatewayUrl": upstreamBase,
	}, 0)
}

func extractModelIDsFromResponse(obj map[string]any) []string {
	seen := map[string]struct{}{}
	if data, ok := obj["data"].([]any); ok {
		for _, item := range data {
			m, _ := item.(map[string]any)
			if m == nil {
				continue
			}
			if rawID, ok := m["id"].(string); ok {
				if trimmed := strings.TrimSpace(rawID); trimmed != "" {
					seen[trimmed] = struct{}{}
				}
			}
		}
	}
	if models, ok := obj["models"].([]any); ok {
		for _, item := range models {
			m, _ := item.(map[string]any)
			if m == nil {
				continue
			}
			rawName := ""
			if s, ok := m["name"].(string); ok && strings.TrimSpace(s) != "" {
				trimmed := strings.TrimSpace(s)
				if len(trimmed) >= 7 && strings.EqualFold(trimmed[:7], "models/") {
					trimmed = trimmed[7:]
				}
				rawName = trimmed
			} else if s, ok := m["modelId"].(string); ok && strings.TrimSpace(s) != "" {
				rawName = strings.TrimSpace(s)
			} else if s, ok := m["id"].(string); ok && strings.TrimSpace(s) != "" {
				rawName = strings.TrimSpace(s)
			}
			if rawName != "" {
				seen[rawName] = struct{}{}
			}
		}
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func writeGoogleAPIError(w http.ResponseWriter, httpStatus int, grpcStatus, reason, message, controlPlaneURL string) {
	metadata := map[string]string{}
	if strings.TrimSpace(controlPlaneURL) != "" {
		metadata["controlPlaneUrl"] = strings.TrimRight(strings.TrimSpace(controlPlaneURL), "/")
	}
	detail := map[string]any{
		"@type":  "type.googleapis.com/google.rpc.ErrorInfo",
		"reason": reason,
		"domain": "agy-connect.local",
	}
	if len(metadata) > 0 {
		detail["metadata"] = metadata
	}
	payload := map[string]any{
		"error": map[string]any{
			"code":    httpStatus,
			"message": message,
			"status":  grpcStatus,
			"details": []any{detail},
		},
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(httpStatus)
	_ = json.NewEncoder(w).Encode(payload)
}
