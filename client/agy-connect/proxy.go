package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/subtle"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	DefaultListenPort       = 8787
	DefaultRefreshLeadTime  = 2 * time.Minute
	MaxProxyRequestBodySize = 64 * 1024 * 1024 // 64 MiB
)

// TokenRefreshResponse matches Control Plane POST /api/v1/broker/token & Gateway /agy-broker/token.
type TokenRefreshResponse struct {
	DeviceID     string `json:"deviceId"`
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	ExpiresIn    int    `json:"expiresIn"`
	GatewayURL   string `json:"gatewayUrl,omitempty"`
	OTLPEndpoint string `json:"otlpEndpoint,omitempty"`
}

// HealthResponse is returned by loopback GET /_agy_connect/health (strictly no secrets).
type HealthResponse struct {
	Status            string `json:"status"`
	DeviceID          string `json:"deviceId"`
	UserEmail         string `json:"userEmail"`
	GatewayURL        string `json:"gatewayUrl"`
	TokenExpiresInSec int64  `json:"tokenExpiresInSec"`
}

type refreshCall struct {
	done  chan struct{}
	token string
	err   error
}

// TokenManager holds short-lived `agy_bt_<jwt>` access tokens strictly in RAM and performs
// single-flight DPoP-authenticated refreshes 2 minutes before expiry.
type TokenManager struct {
	mu            sync.Mutex
	store         SecretStore
	creds         *StoredCredentials
	privKey       *ecdsa.PrivateKey
	httpClient    *http.Client
	nowFn         func() time.Time
	refreshBefore time.Duration

	accessToken string
	expiresAt   time.Time
	inFlight    *refreshCall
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
	return &TokenManager{
		store:         store,
		creds:         creds.Clone(),
		privKey:       priv,
		httpClient:    httpClient,
		nowFn:         func() time.Time { return time.Now().UTC() },
		refreshBefore: DefaultRefreshLeadTime,
	}, nil
}

func (m *TokenManager) now() time.Time {
	if m.nowFn != nil {
		return m.nowFn()
	}
	return time.Now().UTC()
}

// PrivateKey returns the device P-256 signing key.
func (m *TokenManager) PrivateKey() *ecdsa.PrivateKey {
	return m.privKey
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

// Invalidate immediately clears the cached RAM access token if it matches failedToken
// (e.g. after upstream HTTP 401).
func (m *TokenManager) Invalidate(failedToken string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if failedToken == "" || m.accessToken == failedToken {
		m.accessToken = ""
		m.expiresAt = time.Time{}
	}
}

// GetToken returns a valid in-RAM `agy_bt_<jwt>` access token, executing a single-flight
// refresh against POST <brokerUrl>/token when absent or within 2 minutes of expiry.
func (m *TokenManager) GetToken(ctx context.Context) (string, error) {
	m.mu.Lock()
	if m.accessToken != "" && m.now().Add(m.refreshBefore).Before(m.expiresAt) {
		tok := m.accessToken
		m.mu.Unlock()
		return tok, nil
	}
	if m.inFlight != nil {
		call := m.inFlight
		m.mu.Unlock()
		select {
		case <-call.done:
			return call.token, call.err
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}

	call := &refreshCall{done: make(chan struct{})}
	m.inFlight = call
	brokerURL := m.creds.BrokerURL
	deviceID := m.creds.DeviceID
	refreshToken := m.creds.RefreshToken
	m.mu.Unlock()

	// Run refresh with bounded context so one cancelled caller cannot starve waiting callers.
	refreshCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	resp, err := m.executeTokenRefresh(refreshCtx, brokerURL, deviceID, refreshToken)

	m.mu.Lock()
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
		m.accessToken = resp.AccessToken
		m.expiresAt = exp

		rotated := false
		if resp.RefreshToken != "" && resp.RefreshToken != m.creds.RefreshToken {
			m.creds.RefreshToken = resp.RefreshToken
			rotated = true
		}
		if resp.GatewayURL != "" && strings.TrimRight(resp.GatewayURL, "/") != strings.TrimRight(m.creds.GatewayURL, "/") {
			m.creds.GatewayURL = strings.TrimRight(resp.GatewayURL, "/")
			rotated = true
		}
		if resp.OTLPEndpoint != "" && resp.OTLPEndpoint != m.creds.OTLPEndpoint {
			m.creds.OTLPEndpoint = resp.OTLPEndpoint
			rotated = true
		}
		var credsToPersist *StoredCredentials
		if rotated && m.store != nil {
			m.creds.UpdatedAt = now.Format(time.RFC3339)
			credsToPersist = m.creds.Clone()
		}
		call.token = resp.AccessToken
		m.inFlight = nil
		close(call.done)
		m.mu.Unlock()

		// Persist rotated refresh token outside the lock so I/O never stalls readers.
		if credsToPersist != nil {
			_ = m.store.Save(credsToPersist)
		}
		return call.token, nil
	}

	call.err = err
	m.inFlight = nil
	close(call.done)
	m.mu.Unlock()
	return "", err
}

func (m *TokenManager) executeTokenRefresh(
	ctx context.Context,
	brokerURL string,
	deviceID string,
	refreshToken string,
) (*TokenRefreshResponse, error) {
	endpoint := strings.TrimRight(strings.TrimSpace(brokerURL), "/") + "/token"
	// Per wire contract: `ath` MUST be omitted on /token.
	dpopProof, err := SignDPoPProof(m.privKey, http.MethodPost, endpoint, "", m.now())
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

	resp, err := m.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("broker /token request failed: %w", err)
	}
	defer resp.Body.Close()

	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, fmt.Errorf("read /token response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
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

// LoopbackProxy is the hardened 127.0.0.1 DPoP-signing proxy server.
type LoopbackProxy struct {
	tokens     *TokenManager
	httpClient *http.Client
	maxBody    int64
}

func NewLoopbackProxy(tokens *TokenManager, httpClient *http.Client) *LoopbackProxy {
	if httpClient == nil {
		httpClient = newUpstreamHTTPClient()
	}
	return &LoopbackProxy{
		tokens:     tokens,
		httpClient: httpClient,
		maxBody:    MaxProxyRequestBodySize,
	}
}

func newUpstreamHTTPClient() *http.Client {
	transport := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   15 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   32,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 120 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		DisableCompression:    true,
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
		},
	}
	// No total Timeout on client so long-running SSE inference streams never time out mid-turn.
	return &http.Client{Transport: transport}
}

// ServeHTTP enforces loopback DNS-rebinding, CSRF, path-traversal, and X-AGY-Local-Secret checks
// before signing per-request RFC 9449 DPoP proofs and streaming upstream responses unbuffered.
func (p *LoopbackProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// 1. DNS-rebinding protection: strictly enforce loopback Host header.
	reqHost, reqPort, ok := parseLoopbackHost(r.Host)
	if !ok {
		writeJSONError(w, http.StatusForbidden, "Forbidden Host header")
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

	// 3. Path-traversal protection on raw request URI, RawPath, and decoded Path.
	rawPathPart := r.RequestURI
	if idx := strings.IndexByte(rawPathPart, '?'); idx >= 0 {
		rawPathPart = rawPathPart[:idx]
	}
	if hasPathTraversal(r.URL.Path) || hasPathTraversal(r.URL.RawPath) || hasPathTraversal(rawPathPart) {
		writeJSONError(w, http.StatusBadRequest, "Invalid path traversal segment")
		return
	}

	// 4. Loopback health endpoint (requires loopback Host + CSRF check, exposes zero secrets).
	if r.URL.Path == "/_agy_connect/health" {
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
			return
		}
		deviceID, userEmail, gatewayURL, _, remSec := p.tokens.SnapshotMetadata()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(HealthResponse{
			Status:            "ok",
			DeviceID:          deviceID,
			UserEmail:         userEmail,
			GatewayURL:        gatewayURL,
			TokenExpiresInSec: remSec,
		})
		return
	}

	// 5. Per-install X-AGY-Local-Secret validation (constant-time comparison).
	_, _, gatewayURL, localSecret, _ := p.tokens.SnapshotMetadata()
	providedSecret := strings.TrimSpace(r.Header.Get(LocalSecretHeaderName))
	if localSecret == "" || subtle.ConstantTimeCompare([]byte(providedSecret), []byte(localSecret)) != 1 {
		writeJSONError(w, http.StatusUnauthorized, "Invalid or missing X-AGY-Local-Secret")
		return
	}

	cleanPath := strings.TrimPrefix(r.URL.Path, "/")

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

	dpopProof, err := SignDPoPProof(p.tokens.PrivateKey(), r.Method, targetWithoutQuery, accessToken, p.tokens.now())
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "Failed to sign DPoP proof")
		return
	}

	var reqBody io.Reader
	if r.Body != nil && r.Body != http.NoBody {
		reqBody = http.MaxBytesReader(w, r.Body, p.maxBody)
	}

	upReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, reqBody)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "Invalid upstream request")
		return
	}
	if r.ContentLength > 0 {
		upReq.ContentLength = r.ContentLength
	}

	copySanitizedRequestHeaders(upReq.Header, r.Header)
	upReq.Header.Set("Authorization", "Bearer "+accessToken)
	upReq.Header.Set("DPoP", dpopProof)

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
	defer upResp.Body.Close()

	// 11. Auto-invalidate RAM token immediately on upstream HTTP 401 so the next request refreshes.
	if upResp.StatusCode == http.StatusUnauthorized {
		p.tokens.Invalidate(accessToken)
	}

	copySanitizedResponseHeaders(w.Header(), upResp.Header)
	w.WriteHeader(upResp.StatusCode)

	// 12. Stream upstream response body unbuffered via http.Flusher (SSE-safe).
	streamWithFlush(w, upResp.Body)
}

func streamWithFlush(w http.ResponseWriter, body io.Reader) {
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
	"x-api-key":                  {},
	"x-goog-api-key":             {},
	"dpop":                       {},
	"x-agy-local-secret":         {},
	"x-serverless-authorization": {},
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

func copySanitizedRequestHeaders(dst, src http.Header) {
	connTokens := parseConnectionTokens(src)
	for k, vals := range src {
		lk := strings.ToLower(k)
		if _, drop := hopByHopHeaders[lk]; drop {
			continue
		}
		if _, drop := connTokens[lk]; drop {
			continue
		}
		if _, drop := strippedInboundHeaders[lk]; drop {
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

func isAllowedLoopbackOrigin(originHeader, _ string, reqPort int) bool {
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
	_, originPort, ok := parseLoopbackHost(u.Host)
	if !ok {
		return false
	}
	return originPort == reqPort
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
		"key/",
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
