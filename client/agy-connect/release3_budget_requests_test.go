package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestRelease3VersionAndHelpText(t *testing.T) {
	if Version != "2.0.0" {
		t.Fatalf("Version = %q, want 2.0.0", Version)
	}
	var buf bytes.Buffer
	printUsage(&buf)
	for _, line := range strings.Split(buf.String(), "\n") {
		if strings.Contains(line, "  topup ") {
			if !strings.Contains(line, "--team") || !strings.Contains(line, "--days") {
				t.Fatalf("topup help line missing --team/--days: %q", line)
			}
			if strings.Contains(line, "DPoP") {
				t.Fatalf("topup help line should avoid jargon: %q", line)
			}
			return
		}
	}
	t.Fatalf("topup line not found in usage output:\n%s", buf.String())
}

func TestRelease3DefaultSharedTopUpDurationDays(t *testing.T) {
	cases := []struct {
		name       string
		now        time.Time
		resetAtISO string
		want       int
	}{
		{"mid month UTC", time.Date(2027, 1, 15, 10, 0, 0, 0, time.UTC), "", 17},
		{"first day of 31-day month", time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC), "", 31},
		{"last day of month", time.Date(2027, 1, 31, 23, 0, 0, 0, time.UTC), "", 1},
		{"leap year February", time.Date(2028, 2, 1, 0, 0, 0, 0, time.UTC), "", 29},
		{"custom billing reset", time.Date(2027, 1, 15, 10, 0, 0, 0, time.UTC), "2027-01-20T00:00:00Z", 5},
		{"past reset falls back to UTC month end", time.Date(2027, 1, 15, 10, 0, 0, 0, time.UTC), "2027-01-01T00:00:00Z", 17},
		{"distant reset clamped to 31", time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC), "2027-04-01T00:00:00Z", 31},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := defaultSharedTopUpDurationDays(tc.now, tc.resetAtISO); got != tc.want {
				t.Fatalf("defaultSharedTopUpDurationDays(%v, %q) = %d, want %d", tc.now, tc.resetAtISO, got, tc.want)
			}
		})
	}
}

func TestRelease3TopUpDefaultsTotalsTeamAndJoined(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	fixedNow := time.Date(2027, 1, 15, 8, 0, 0, 0, time.UTC)
	clock := &testClock{now: fixedNow}

	var mu sync.Mutex
	var lastReq BrokerTopUpCreateRequest
	var nextStatus int
	var nextBody string

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/agy-broker/token" && r.Method == http.MethodPost:
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-r3-topup",
				AccessToken:  makeFakeBrokerJWT(clock.Now().Add(15*time.Minute), 1),
				RefreshToken: "rt-r3-1",
				ExpiresIn:    900,
				GatewayURL:   "http://" + r.Host,
			})
		case r.URL.Path == "/agy-broker/me/topups" && r.Method == http.MethodPost:
			var req BrokerTopUpCreateRequest
			if decErr := json.NewDecoder(r.Body).Decode(&req); decErr != nil {
				http.Error(w, decErr.Error(), http.StatusBadRequest)
				return
			}
			mu.Lock()
			lastReq = req
			status := nextStatus
			body := nextBody
			nextStatus = 0
			nextBody = ""
			mu.Unlock()

			w.Header().Set("Content-Type", "application/json")
			if status != 0 {
				w.WriteHeader(status)
				_, _ = io.WriteString(w, body)
				return
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(BrokerTopUpResponse{
				RequestID:     "req-r3-1",
				ScopeType:     req.ScopeType,
				ScopeID:       firstText(req.ScopeID, "usr-1"),
				RequestedUsd:  req.RequestedUsd,
				DurationDays:  req.DurationDays,
				TargetPeriod:  req.TargetPeriod,
				Justification: req.Justification,
				Status:        "pending",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer brokerSrv.Close()

	baseCreds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-r3-topup",
		RefreshToken:          "rt-r3-0",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            brokerSrv.URL,
		UserEmail:             "dev@example.com",
		LocalSecret:           "r3-local-secret",
		Port:                  8787,
	}
	nonTTY := false
	run := func(args ...string) (string, error) {
		var stdout, stderr bytes.Buffer
		runErr := runTopUpCommand(args, TopUpCLIOptions{
			Store:      NewMemorySecretStore(baseCreds.Clone()),
			HTTPClient: brokerSrv.Client(),
			NowFn:      clock.Now,
			Stdout:     &stdout,
			Stderr:     &stderr,
			IsTTY:      &nonTTY,
		})
		return stdout.String(), runErr
	}

	// 1. Personal default = 1 day, formatted as "$25.00 for today", without exclamation marks.
	out, err := run("--amount", "25", "--reason", "Finishing release verification")
	if err != nil {
		t.Fatalf("user default topup failed: %v", err)
	}
	mu.Lock()
	gotReq := lastReq
	mu.Unlock()
	if gotReq.ScopeType != "user" || gotReq.DurationDays != 1 || gotReq.TargetPeriod != "daily" {
		t.Fatalf("user default payload = %+v, want user/1/daily", gotReq)
	}
	if !strings.Contains(out, "[OK] Top-up request submitted.") || strings.Contains(out, "!") {
		t.Fatalf("unexpected header line:\n%s", out)
	}
	if !strings.Contains(out, "$25.00 for today") {
		t.Fatalf("expected '$25.00 for today' in:\n%s", out)
	}

	// 2. Multi-day personal request prints "$25.00/day x 7 = $175.00".
	out, err = run("--amount", "25", "--days", "7", "--reason", "Week-long migration work")
	if err != nil {
		t.Fatalf("user 7-day topup failed: %v", err)
	}
	if !strings.Contains(out, "$25.00/day x 7 = $175.00") {
		t.Fatalf("expected '$25.00/day x 7 = $175.00' in:\n%s", out)
	}

	// 3. Shared team and BU default to end of budget month (17 days from 2027-01-15).
	for _, scope := range []string{"team", "bu"} {
		out, err = run("--scope", scope, "--amount", "500", "--reason", "Shared sprint capacity")
		if err != nil {
			t.Fatalf("%s default topup failed: %v", scope, err)
		}
		mu.Lock()
		gotReq = lastReq
		mu.Unlock()
		if gotReq.ScopeType != scope || gotReq.DurationDays != 17 || gotReq.TargetPeriod != "monthly" {
			t.Fatalf("%s default payload = %+v, want %s/17/monthly", scope, gotReq, scope)
		}
		if !strings.Contains(out, "$500.00 (until end of budget month, 17 days)") {
			t.Fatalf("%s output missing end-of-month label:\n%s", scope, out)
		}
	}

	// 4. --team defaults scope to team and sends both teamId and scopeId.
	out, err = run("--team", "team-rewrite", "--amount", "500", "--reason", "Payments rewrite project pool")
	if err != nil {
		t.Fatalf("--team topup failed: %v", err)
	}
	mu.Lock()
	gotReq = lastReq
	mu.Unlock()
	if gotReq.ScopeType != "team" || gotReq.TeamID != "team-rewrite" || gotReq.ScopeID != "team-rewrite" || gotReq.DurationDays != 17 {
		t.Fatalf("--team payload = %+v, want team/team-rewrite/17", gotReq)
	}
	if !strings.Contains(out, "team:team-rewrite") {
		t.Fatalf("expected team:team-rewrite scope in:\n%s", out)
	}

	// 5. Validation errors for invalid --team and explicit --days.
	for _, badArgs := range [][]string{
		{"--amount", "25", "--reason", "Valid reason text", "--team", ""},
		{"--amount", "25", "--reason", "Valid reason text", "--team", "team-rewrite", "--scope", "user"},
		{"--amount", "25", "--reason", "Valid reason text", "--team", "team-rewrite", "--scope", "bu"},
		{"--amount", "25", "--reason", "Valid reason text", "--team", "bad\nteam"},
		{"--amount", "25", "--reason", "Valid reason text", "--days", "0"},
		{"--amount", "25", "--reason", "Valid reason text", "--days", "32"},
	} {
		if _, badErr := run(badArgs...); badErr == nil {
			t.Errorf("expected error for args %v, got nil", badArgs)
		}
	}

	// 6. Joined flat HTTP 200 response with requesterCount = 4.
	mu.Lock()
	nextStatus = http.StatusOK
	nextBody = `{"requestId":"req-open-9","scopeType":"team","scopeId":"team-rewrite","scopeName":"Payments Rewrite","requestedUsd":500,"durationDays":10,"targetPeriod":"monthly","justification":"Earlier ask","status":"pending","joined":true,"requesterCount":4,"message":"Added your name to the open request."}`
	mu.Unlock()
	out, err = run("--team", "team-rewrite", "--amount", "250", "--reason", "Joining the open project request")
	if err != nil {
		t.Fatalf("joined topup failed: %v", err)
	}
	if !strings.Contains(out, "[OK] Added your name to the open request (4 people asked).") {
		t.Fatalf("expected joined line with count in:\n%s", out)
	}
	if strings.Contains(out, "until end of budget month") || !strings.Contains(out, "$500.00 (10 days)") {
		t.Fatalf("joined request should show existing 10-day duration:\n%s", out)
	}

	// 7. Joined wrapped HTTP 200 response with requesterCount = 1 avoids "1 people".
	mu.Lock()
	nextStatus = http.StatusOK
	nextBody = `{"topup":{"requestId":"req-self-1","scopeType":"user","scopeId":"usr-1","requestedUsd":25,"durationDays":1,"targetPeriod":"daily","justification":"Still need more","status":"pending"},"joined":true,"requesterCount":1}`
	mu.Unlock()
	out, err = run("--amount", "25", "--reason", "Duplicate personal request")
	if err != nil {
		t.Fatalf("joined self topup failed: %v", err)
	}
	if !strings.Contains(out, "[OK] Added your name to the open request.\n") || strings.Contains(out, "1 people") {
		t.Fatalf("unexpected singular joined output:\n%s", out)
	}

	// 8. Local daemon /_agy_connect/topup uses cached ResetAtIso when durationDays is omitted and returns HTTP 200 for joined responses.
	tm, err := NewTokenManager(NewMemorySecretStore(baseCreds.Clone()), baseCreds.Clone(), brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	tm.nowFn = clock.Now
	proxy := NewLoopbackProxy(tm, brokerSrv.Client())
	t.Cleanup(proxy.Close)
	proxy.Usage().mu.Lock()
	cloud := sampleBrokerPersonalUsage()
	cloud.Limits.TeamMonthly = &BrokerUsageLimitScope{Scope: "team_monthly", ResetAtIso: "2027-01-22T00:00:00Z"}
	proxy.Usage().cloud = cloud
	proxy.Usage().mu.Unlock()

	daemonSrv := httptest.NewServer(proxy)
	defer daemonSrv.Close()

	mu.Lock()
	nextStatus = http.StatusOK
	nextBody = `{"requestId":"req-daemon-join","scopeType":"team","scopeId":"team-rewrite","requestedUsd":500,"durationDays":7,"targetPeriod":"monthly","justification":"Earlier ask","status":"pending","joined":true,"requesterCount":3}`
	mu.Unlock()

	resp, body := callProxy(
		t,
		http.MethodPost,
		daemonSrv.URL+"/_agy_connect/topup",
		`{"teamId":"team-rewrite","requestedUsd":500,"justification":"Project pool via daemon"}`,
		map[string]string{LocalSecretHeaderName: baseCreds.LocalSecret},
	)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("daemon joined status = %d, want 200 (body=%s)", resp.StatusCode, body)
	}
	mu.Lock()
	gotReq = lastReq
	mu.Unlock()
	if gotReq.ScopeType != "team" || gotReq.TeamID != "team-rewrite" || gotReq.ScopeID != "team-rewrite" || gotReq.DurationDays != 7 {
		t.Fatalf("daemon forwarded payload = %+v, want team/team-rewrite/7 from cached resetAtIso", gotReq)
	}
	var parsed BrokerTopUpResponse
	if err := json.Unmarshal([]byte(body), &parsed); err != nil || !parsed.Joined || parsed.RequesterCount != 3 {
		t.Fatalf("unexpected daemon joined body %s (err=%v)", body, err)
	}
}

func TestRelease3UsagePreservesLatestTopUpAndLimitingScope(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	clock := &testClock{now: time.Date(2027, 1, 15, 8, 0, 0, 0, time.UTC)}

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/agy-broker/token":
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-r3-usage",
				AccessToken:  makeFakeBrokerJWT(clock.Now().Add(15*time.Minute), 1),
				RefreshToken: "rt-r3-usage",
				ExpiresIn:    900,
				GatewayURL:   "http://" + r.Host,
			})
		case "/agy-broker/me/usage":
			_, _ = io.WriteString(w, `{
				"user":{"userId":"u1","email":"dev@example.com","displayName":"Dev","teamName":"Core","buName":"Eng","orgName":"Acme","role":"developer"},
				"currency":{"code":"USD","exchangeRateToUsd":1},
				"limits":{},
				"windows":{"today":{},"month":{},"rolling14d":{}},
				"dailyBurn14d":[],"topModels":[],"topTools":[],"recentRequests":[],"devices":[],
				"links":{"portalUrl":"https://portal.example.com","topUpUrl":"https://portal.example.com/?mode=portal&action=topup"},
				"latestTopUpRequest":{"requestId":"req-99","scopeType":"team","scopeId":"team-rewrite","scopeName":"Payments Rewrite","status":"approved","requestedUsd":500,"approvedUsd":400,"durationDays":17,"targetPeriod":"monthly","createdAt":"2027-01-15T07:00:00Z","decidedAt":"2027-01-15T07:10:00Z","expiresAt":"2027-02-01T00:00:00Z","approverName":"Ana","approverEmail":"ana@example.com","decisionNote":"Approved partial","requesterCount":5},
				"limitingScope":"team_monthly",
				"limitingTeamId":"team-rewrite",
				"limitingTeamName":"Payments Rewrite",
				"syncedAt":"2027-01-15T08:00:00Z"
			}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer brokerSrv.Close()

	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-r3-usage",
		RefreshToken:          "rt-r3-usage-0",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            brokerSrv.URL,
		LocalSecret:           "sec-r3-usage",
	}
	tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	tm.nowFn = clock.Now
	proxy := NewLoopbackProxy(tm, brokerSrv.Client())
	t.Cleanup(proxy.Close)
	proxySrv := httptest.NewServer(proxy)
	defer proxySrv.Close()

	resp, body := callProxy(t, http.MethodGet, proxySrv.URL+"/_agy_connect/usage?refresh=1", "", map[string]string{
		LocalSecretHeaderName: creds.LocalSecret,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("usage status = %d, body = %s", resp.StatusCode, body)
	}
	var snap LocalUsageResponse
	if err := json.Unmarshal([]byte(body), &snap); err != nil {
		t.Fatalf("unmarshal usage: %v", err)
	}
	if snap.Cloud == nil || snap.Cloud.LatestTopUpRequest == nil {
		t.Fatalf("expected latestTopUpRequest preserved in usage snapshot: %s", body)
	}
	req := snap.Cloud.LatestTopUpRequest
	if req.RequestID != "req-99" || req.Status != "approved" || req.ApprovedUsd == nil || *req.ApprovedUsd != 400 || req.RequesterCount != 5 {
		t.Fatalf("unexpected latestTopUpRequest: %+v", req)
	}
	if snap.Cloud.LimitingScope == nil || *snap.Cloud.LimitingScope != "team_monthly" ||
		snap.Cloud.LimitingTeamID == nil || *snap.Cloud.LimitingTeamID != "team-rewrite" ||
		snap.Cloud.LimitingTeamName == nil || *snap.Cloud.LimitingTeamName != "Payments Rewrite" {
		t.Fatalf("unexpected limiting fields: scope=%v teamId=%v teamName=%v", snap.Cloud.LimitingScope, snap.Cloud.LimitingTeamID, snap.Cloud.LimitingTeamName)
	}
}

func TestRelease3ProjectTeamAndBudgetStopMessages(t *testing.T) {
	const wantProject = "This repository charges a project team you cannot use any more. Ask the project owner, or remove .agy-project."

	// B10: all three project-team codes map to the dedicated message.
	for _, code := range []string{"TEAM_MEMBERSHIP_REQUIRED", "COHORT_EXPIRED", "TEAM_INACTIVE"} {
		t.Run("B10/"+code, func(t *testing.T) {
			hdr := http.Header{"X-Agy-Error-Code": []string{code}}
			if got := readGatewayRefusal(http.StatusForbidden, hdr, []byte(`{"error":"denied"}`)).finalReason(); got != wantProject {
				t.Fatalf("header code %s: got %q, want %q", code, got, wantProject)
			}
			body := fmt.Sprintf(`{"error":{"message":"%s: no longer active"}}`, code)
			if got := readGatewayRefusal(http.StatusForbidden, http.Header{}, []byte(body)).finalReason(); got != wantProject {
				t.Fatalf("prefix code %s: got %q, want %q", code, got, wantProject)
			}
		})
	}

	// B11: budget stop wording across scopes, team names, portal links, and org_monthly.
	cases := []struct {
		name      string
		headers   map[string]string
		body      string
		portalURL string
		want      string
	}{
		{
			name:    "without portal link includes topup command",
			headers: map[string]string{"X-AGY-Block-Category": "budget", "X-AGY-Triggered-Scope": "user_daily"},
			body:    `{"error":{"message":"You have used your $25.00 budget for today."}}`,
			want:    "You have used your $25.00 budget for today. You can ask for more in the portal. Run 'agy-connect topup' to ask for more.",
		},
		{
			name:      "with configured portal link",
			headers:   map[string]string{"X-AGY-Block-Category": "budget", "X-AGY-Triggered-Scope": "user_daily"},
			body:      `{"error":{"message":"You have used your $25.00 budget for today."}}`,
			portalURL: "https://portal.example.com/",
			want:      "You have used your $25.00 budget for today. You can ask for more at https://portal.example.com. Run 'agy-connect topup' to ask for more.",
		},
		{
			name: "topup header link preferred over portal fallback",
			headers: map[string]string{
				"X-AGY-Block-Category":  "budget",
				"X-AGY-Triggered-Scope": "team_monthly",
				"X-AGY-Team-Name":       "Payments Rewrite",
				"X-AGY-Topup-Url":       "https://portal.example.com/?mode=portal&action=topup&scope=team",
			},
			body:      `{"error":{"message":"The Payments Rewrite budget of $500.00 for this month is used up."}}`,
			portalURL: "https://portal.example.com",
			want:      "The Payments Rewrite budget of $500.00 for this month is used up. You can ask for more at https://portal.example.com/?mode=portal&action=topup&scope=team. Run 'agy-connect topup' to ask for more.",
		},
		{
			name: "team_monthly injects team name into generic gateway wording",
			headers: map[string]string{
				"X-AGY-Block-Category":  "budget",
				"X-AGY-Triggered-Scope": "team_monthly",
				"X-AGY-Team-Name":       "Payments Rewrite",
			},
			body:      `{"error":{"message":"Your team has used its $500.00 budget for this month."}}`,
			portalURL: "https://portal.example.com",
			want:      "Your team (Payments Rewrite) has used its $500.00 budget for this month. You can ask for more at https://portal.example.com. Run 'agy-connect topup' to ask for more.",
		},
		{
			name: "team_monthly handles possessive wording",
			headers: map[string]string{
				"X-AGY-Block-Category":  "budget",
				"X-AGY-Triggered-Scope": "team_monthly",
				"X-AGY-Team-Name":       "Payments Rewrite",
			},
			body: `{"error":{"message":"Your team's budget for this month is $0."}}`,
			want: "The Payments Rewrite budget for this month is $0. You can ask for more in the portal. Run 'agy-connect topup' to ask for more.",
		},
		{
			name: "team_monthly uses team name when body is technical",
			headers: map[string]string{
				"X-AGY-Block-Category":  "budget",
				"X-AGY-Triggered-Scope": "team_monthly",
				"X-AGY-Team-Name":       "Payments Rewrite",
			},
			body: `{"error":{"message":"BUDGET_EXCEEDED: team_monthly"}}`,
			want: "The Payments Rewrite budget for this month is used up. You can ask for more in the portal. Run 'agy-connect topup' to ask for more.",
		},
		{
			name:      "unsafe portal URL ignored",
			headers:   map[string]string{"X-AGY-Block-Category": "budget"},
			body:      `{"error":{"message":"You have used your allowance."}}`,
			portalURL: "javascript:alert(1)",
			want:      "You have used your allowance. You can ask for more in the portal. Run 'agy-connect topup' to ask for more.",
		},
		{
			name:      "does not duplicate portal link already present in gateway message",
			headers:   map[string]string{"X-AGY-Block-Category": "budget"},
			body:      `{"error":{"message":"Budget used up. Request a temporary top-up at https://portal.example.com"}}`,
			portalURL: "https://portal.example.com",
			want:      "Budget used up. Request a temporary top-up at https://portal.example.com. Run 'agy-connect topup' to ask for more.",
		},
		{
			name: "org_monthly tells user admins were told without link or topup command",
			headers: map[string]string{
				"X-AGY-Block-Category":  "budget",
				"X-AGY-Triggered-Scope": "org_monthly",
				"X-AGY-Topup-Url":       "https://portal.example.com/?mode=portal&action=topup",
			},
			body:      `{"error":{"message":"Your company has used its $10,000.00 budget for this month."}}`,
			portalURL: "https://portal.example.com",
			want:      "Your company has used its $10,000.00 budget for this month. Your admins have been told.",
		},
		{
			name: "org_monthly does not duplicate admins told sentence",
			headers: map[string]string{
				"X-AGY-Block-Category":  "budget",
				"X-AGY-Triggered-Scope": "org_monthly",
			},
			body: `{"error":{"message":"Your company has used its budget for this month. Your admins have been told."}}`,
			want: "Your company has used its budget for this month. Your admins have been told.",
		},
		{
			name: "org_monthly with technical body uses plain org sentence",
			headers: map[string]string{
				"X-AGY-Block-Category":  "budget",
				"X-AGY-Triggered-Scope": "org_monthly",
			},
			body: `{"error":{"message":"BUDGET_EXCEEDED: org_monthly"}}`,
			want: "The organization budget for this month is used up. Your admins have been told.",
		},
	}

	for _, tc := range cases {
		t.Run("B11/"+tc.name, func(t *testing.T) {
			hdr := http.Header{}
			for k, v := range tc.headers {
				hdr.Set(k, v)
			}
			got := readGatewayRefusal(http.StatusTooManyRequests, hdr, []byte(tc.body)).finalReasonWithPortal(tc.portalURL)
			if got != tc.want {
				t.Fatalf("got  %q\nwant %q", got, tc.want)
			}
			if strings.Contains(got, "Antigravity") || strings.Contains(got, "!") || strings.Contains(got, "\u2014") {
				t.Fatalf("disallowed wording in budget stop message: %q", got)
			}
		})
	}

	// End-to-end proxy test: configured ControlPlaneURL flows into Copilot CLI 402 budget message,
	// and TEAM_MEMBERSHIP_REQUIRED returns HTTP 400 gateway_refused with project-team message.
	upstreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Header.Get("X-Test-Case") {
		case "budget":
			w.Header().Set("X-AGY-Block-Category", "budget")
			w.Header().Set("X-AGY-Triggered-Scope", "team_monthly")
			w.Header().Set("X-AGY-Team-Name", "Payments Rewrite")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(w, `{"error":{"message":"Your team has used its $500.00 budget for this month."}}`)
		case "project":
			w.Header().Set("X-AGY-Error-Code", "TEAM_MEMBERSHIP_REQUIRED")
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"error":"not a member"}`)
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{}`)
		}
	}))
	defer upstreamSrv.Close()

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
			DeviceID:     "dev-r3-b11",
			AccessToken:  makeFakeBrokerJWT(time.Now().Add(15*time.Minute), 1),
			RefreshToken: "rt-r3-b11",
			ExpiresIn:    900,
			GatewayURL:   upstreamSrv.URL,
		})
	}))
	defer brokerSrv.Close()

	creds := makeTestStoredCreds(t, upstreamSrv.URL, brokerSrv.URL)
	creds.ControlPlaneURL = "https://portal.example.com"
	tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	proxy := NewLoopbackProxy(tm, upstreamSrv.Client())
	t.Cleanup(proxy.Close)
	proxySrv := httptest.NewServer(proxy)
	defer proxySrv.Close()

	cliAuth := "Bearer " + deriveCopilotCLIKey(creds.LocalSecret)
	resp, body := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", `{"model":"gemini-4-neon"}`, map[string]string{
		"Authorization": cliAuth,
		"X-Test-Case":   "budget",
	})
	if resp.StatusCode != http.StatusPaymentRequired {
		t.Fatalf("budget proxy status = %d, want 402 (%s)", resp.StatusCode, body)
	}
	if !strings.Contains(body, "Payments Rewrite") || !strings.Contains(body, "https://portal.example.com") || !strings.Contains(body, "Run 'agy-connect topup' to ask for more.") {
		t.Fatalf("unexpected proxy budget refusal body: %s", body)
	}

	resp, body = callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", `{"model":"gemini-4-neon"}`, map[string]string{
		"Authorization": cliAuth,
		"X-Test-Case":   "project",
	})
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(body, wantProject) {
		t.Fatalf("project proxy status = %d, body = %s", resp.StatusCode, body)
	}
}

func TestRelease3DowngradeNoticeOncePerChatAndSSEBlock(t *testing.T) {
	const wantNotice = "Your budget is nearly used up, so gemini-4-hydrogen answers.\n\n"

	var upstreamMode atomic.Value
	upstreamMode.Store("sse")
	var upstreamAction atomic.Value
	upstreamAction.Store("DOWNGRADE")
	var upstreamServed atomic.Value
	upstreamServed.Store("gemini-4-hydrogen")
	var upstreamEncoding atomic.Value
	upstreamEncoding.Store("")

	proxySrv, _, _, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if enc := upstreamEncoding.Load().(string); enc != "" {
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Content-Encoding", enc)
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "raw-compressed-payload")
			return
		}
		if act := upstreamAction.Load().(string); act != "" {
			w.Header().Set("X-AGY-Budget-Action", act)
		}
		if srv := upstreamServed.Load().(string); srv != "" {
			w.Header().Set("X-AGY-Served-Model", srv)
		}
		switch upstreamMode.Load().(string) {
		case "sse":
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "data: {\"id\":\"c1\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Here is the fix.\"},\"finish_reason\":null}]}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
		case "sse-blocked":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "data: {\"error\":{\"code\":\"MODEL_ARMOR_RESPONSE_BLOCKED\",\"message\":\"Response blocked\"}}\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"should-not-appear\"}}]}\n\n")
		case "sse-literal":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Code MODEL_ARMOR_RESPONSE_BLOCKED is logged.\"},\"finish_reason\":null}]}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
		case "json":
			payload := `{"id":"cmpl-1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"Here is the fix."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, payload)
		case "json-toolcall":
			payload := `{"id":"cmpl-2","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function"}]},"finish_reason":"tool_calls"}]}`
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, payload)
		}
	})

	cliKey := "Bearer " + deriveCopilotCLIKey(localSecret)
	reqBody := `{"messages":[{"role":"user","content":"fix it"}],"model":"gemini-4-neon"}`

	// 1. SSE: first turn in conv-sse-1 prepends one chat.completion.chunk; second turn does not.
	resp, body := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization":         cliKey,
		"X-AGY-Conversation-Id": "conv-sse-1",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("SSE status = %d, body = %s", resp.StatusCode, body)
	}
	var events []string
	scanner := bufio.NewScanner(strings.NewReader(body))
	for scanner.Scan() {
		if strings.HasPrefix(scanner.Text(), "data: ") {
			events = append(events, strings.TrimPrefix(scanner.Text(), "data: "))
		}
	}
	if len(events) != 3 {
		t.Fatalf("expected 3 SSE data lines (notice + answer + [DONE]), got %d:\n%s", len(events), body)
	}
	var firstChunk struct {
		Object  string `json:"object"`
		Model   string `json:"model"`
		Choices []struct {
			Delta struct {
				Content string `json:"content"`
			} `json:"delta"`
		} `json:"choices"`
	}
	if err := json.Unmarshal([]byte(events[0]), &firstChunk); err != nil {
		t.Fatalf("unmarshal synthetic SSE chunk: %v (%s)", err, events[0])
	}
	if firstChunk.Object != "chat.completion.chunk" || firstChunk.Model != "gemini-4-hydrogen" ||
		len(firstChunk.Choices) != 1 || firstChunk.Choices[0].Delta.Content != wantNotice {
		t.Fatalf("unexpected synthetic SSE chunk: %+v", firstChunk)
	}

	_, body2 := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization":         cliKey,
		"X-AGY-Conversation-Id": "conv-sse-1",
	})
	if strings.Contains(body2, "nearly used up") {
		t.Fatalf("second turn in same conversation must not repeat downgrade notice:\n%s", body2)
	}

	// 2. Lowercase "downgraded" header (as emitted by gateway/callbacks.py) + X-Client-Session-Id mapping.
	upstreamAction.Store("downgraded")
	_, bodySess := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization":       cliKey,
		"X-Client-Session-Id": "sess-cli-2",
	})
	if !strings.Contains(bodySess, "nearly used up") {
		t.Fatalf("expected downgrade notice for lowercase downgraded + X-Client-Session-Id:\n%s", bodySess)
	}

	// 3. copilot-vscode surface also receives the notice once per conversation.
	upstreamAction.Store("DOWNGRADE")
	_, bodyVSCode := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		LocalSecretHeaderName:   localSecret,
		"X-AGY-Client-Surface":  "copilot-vscode",
		"X-AGY-Conversation-Id": "conv-vscode-1",
	})
	if !strings.Contains(bodyVSCode, "nearly used up") {
		t.Fatalf("expected downgrade notice for copilot-vscode:\n%s", bodyVSCode)
	}

	// 4. Non-Copilot caller, empty conversation ID, same model, and gzip response are all skipped.
	_, bodyOther := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		LocalSecretHeaderName:   localSecret,
		"X-AGY-Conversation-Id": "conv-other-1",
	})
	if strings.Contains(bodyOther, "nearly used up") {
		t.Fatalf("non-Copilot caller must not get downgrade notice:\n%s", bodyOther)
	}

	_, bodyNoConv := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization": cliKey,
	})
	if strings.Contains(bodyNoConv, "nearly used up") {
		t.Fatalf("empty conversation ID must not get downgrade notice:\n%s", bodyNoConv)
	}

	upstreamServed.Store("gemini-4-neon")
	_, bodySame := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization":         cliKey,
		"X-AGY-Conversation-Id": "conv-same-model",
	})
	if strings.Contains(bodySame, "nearly used up") {
		t.Fatalf("same served model must not trigger downgrade notice:\n%s", bodySame)
	}
	upstreamServed.Store("gemini-4-hydrogen")

	proxySrv.Config.Handler.(*LoopbackProxy).httpClient = &http.Client{
		Transport: &http.Transport{DisableCompression: true},
	}
	upstreamEncoding.Store("gzip")
	respGzip, bodyGzip := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization":         cliKey,
		"Accept-Encoding":       "gzip",
		"X-AGY-Conversation-Id": "conv-gzip",
	})
	if respGzip.Header.Get("Content-Encoding") != "gzip" || bodyGzip != "raw-compressed-payload" {
		t.Fatalf("compressed upstream response must not be modified: enc=%q body=%q", respGzip.Header.Get("Content-Encoding"), bodyGzip)
	}
	upstreamEncoding.Store("")

	// 5. Non-streaming JSON: tool-call (content: null) is left untouched and does not consume notice;
	// subsequent assistant text turn prepends notice, updates Content-Length, and second text turn does not repeat.
	upstreamMode.Store("json-toolcall")
	respTC, bodyTC := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization":         cliKey,
		"X-AGY-Conversation-Id": "conv-json-1",
	})
	if respTC.StatusCode != http.StatusOK || strings.Contains(bodyTC, "nearly used up") || !strings.Contains(bodyTC, `"content":null`) {
		t.Fatalf("tool-call JSON should remain untouched: status=%d body=%s", respTC.StatusCode, bodyTC)
	}

	upstreamMode.Store("json")
	respJSON, bodyJSON := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization":         cliKey,
		"X-AGY-Conversation-Id": "conv-json-1",
	})
	if respJSON.StatusCode != http.StatusOK {
		t.Fatalf("JSON status = %d, body = %s", respJSON.StatusCode, bodyJSON)
	}
	if gotCL := respJSON.Header.Get("Content-Length"); gotCL != strconv.Itoa(len(bodyJSON)) {
		t.Fatalf("Content-Length = %q, want %d", gotCL, len(bodyJSON))
	}
	var cmpl struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Usage struct {
			PromptTokens int `json:"prompt_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal([]byte(bodyJSON), &cmpl); err != nil {
		t.Fatalf("unmarshal rewritten JSON: %v (%s)", err, bodyJSON)
	}
	if len(cmpl.Choices) != 1 || cmpl.Choices[0].Message.Content != wantNotice+"Here is the fix." || cmpl.Usage.PromptTokens != 10 {
		t.Fatalf("unexpected rewritten JSON: %+v", cmpl)
	}

	_, bodyJSON2 := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization":         cliKey,
		"X-AGY-Conversation-Id": "conv-json-1",
	})
	if strings.Contains(bodyJSON2, "nearly used up") {
		t.Fatalf("second JSON turn must not repeat downgrade notice:\n%s", bodyJSON2)
	}

	// 6. HTTP 200 SSE MODEL_ARMOR_RESPONSE_BLOCKED rewrite on Copilot CLI.
	upstreamAction.Store("allowed")
	upstreamMode.Store("sse-blocked")
	respBlk, bodyBlk := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization": cliKey,
	})
	if respBlk.StatusCode != http.StatusOK {
		t.Fatalf("blocked SSE status = %d", respBlk.StatusCode)
	}
	if !strings.Contains(bodyBlk, problemAnswerStopped) || !strings.Contains(bodyBlk, `"finish_reason":"stop"`) || !strings.Contains(bodyBlk, "data: [DONE]") {
		t.Fatalf("expected clean rewritten SSE stop frame:\n%s", bodyBlk)
	}
	if strings.Contains(bodyBlk, "should-not-appear") {
		t.Fatalf("proxy must stop forwarding after MODEL_ARMOR_RESPONSE_BLOCKED:\n%s", bodyBlk)
	}

	// Normal assistant text mentioning MODEL_ARMOR_RESPONSE_BLOCKED is forwarded untouched.
	upstreamMode.Store("sse-literal")
	_, bodyLit := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", reqBody, map[string]string{
		"Authorization": cliKey,
	})
	if !strings.Contains(bodyLit, "Code MODEL_ARMOR_RESPONSE_BLOCKED is logged.") {
		t.Fatalf("literal mention of MODEL_ARMOR_RESPONSE_BLOCKED should pass through:\n%s", bodyLit)
	}
}

func TestRelease3DowngradeNoticeBoundedSetAndPrefixModel(t *testing.T) {
	proxy := &LoopbackProxy{}

	// Concurrency: only 1 of 16 goroutines wins for the same conversation ID.
	var winners atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if proxy.markDowngradeNoticedIfNew("conv-0") {
				winners.Add(1)
			}
		}()
	}
	wg.Wait()
	if winners.Load() != 1 {
		t.Fatalf("winners = %d, want 1", winners.Load())
	}

	// Fill up to maxDowngradeNoticedConversations (500).
	for i := 1; i < maxDowngradeNoticedConversations; i++ {
		if !proxy.markDowngradeNoticedIfNew(fmt.Sprintf("conv-%d", i)) {
			t.Fatalf("expected conv-%d to be new", i)
		}
	}
	if len(proxy.downgradeNoticed) != maxDowngradeNoticedConversations || len(proxy.downgradeOrder) != maxDowngradeNoticedConversations {
		t.Fatalf("unexpected set sizes: map=%d order=%d", len(proxy.downgradeNoticed), len(proxy.downgradeOrder))
	}

	// 501st entry evicts conv-0, keeping conv-1 and size bounded at 500.
	if !proxy.markDowngradeNoticedIfNew("conv-500") {
		t.Fatal("expected conv-500 to be new")
	}
	if len(proxy.downgradeNoticed) != maxDowngradeNoticedConversations || len(proxy.downgradeOrder) != maxDowngradeNoticedConversations {
		t.Fatalf("set exceeded cap: map=%d order=%d", len(proxy.downgradeNoticed), len(proxy.downgradeOrder))
	}
	if proxy.isDowngradeNoticed("conv-0") {
		t.Fatal("expected oldest entry conv-0 to be evicted")
	}
	if !proxy.isDowngradeNoticed("conv-1") || !proxy.isDowngradeNoticed("conv-500") {
		t.Fatal("expected conv-1 and conv-500 to remain tracked")
	}

	// Empty ID is never recorded.
	if proxy.markDowngradeNoticedIfNew("") || proxy.isDowngradeNoticed("") {
		t.Fatal("empty conversation ID must never be recorded")
	}

	// Prefix JSON parser extracts top-level model before a truncated messages array.
	truncated := []byte(`{"meta":{"model":"nested-ignore"},"model":"gemini-4-neon","messages":[{"role":"user","content":"unterminated`)
	if got := extractRequestedModelFromJSONPrefix(truncated); got != "gemini-4-neon" {
		t.Fatalf("extractRequestedModelFromJSONPrefix = %q, want gemini-4-neon", got)
	}
}

func TestRelease3SSEDowngradeSkipsNonTextAndBlockedStreams(t *testing.T) {
	run := func(body string, rewriteBlocked bool) (string, int) {
		rec := httptest.NewRecorder()
		calls := 0
		streamCopilotSSE(rec, strings.NewReader(body), nil, "gemini-4-hydrogen", func() time.Time {
			return time.Unix(1700000000, 0).UTC()
		}, rewriteBlocked, func() {
			calls++
			writeCopilotChatChunkSSE(rec, "dg-1", 1700000000, "gemini-4-hydrogen", "NOTICE\n\n", nil)
		})
		return rec.Body.String(), calls
	}

	// Tool-call-only stream must not emit notice or consume slot.
	toolStream := `data: {"choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"id":"c1"}]}}]}` + "\n\ndata: [DONE]\n\n"
	if out, calls := run(toolStream, false); calls != 0 || strings.Contains(out, "NOTICE") {
		t.Fatalf("tool-call stream emitted notice: calls=%d out=%q", calls, out)
	}

	// Empty / [DONE]-only stream must not emit notice.
	if out, calls := run("data: [DONE]\n\n", true); calls != 0 || strings.Contains(out, "NOTICE") {
		t.Fatalf("[DONE]-only stream emitted notice: calls=%d out=%q", calls, out)
	}

	// Blocked first frame must not emit notice.
	blockedStream := `data: {"error":{"code":"MODEL_ARMOR_RESPONSE_BLOCKED","message":"stop"}}` + "\n\n"
	if out, calls := run(blockedStream, true); calls != 0 || strings.Contains(out, "NOTICE") {
		t.Fatalf("blocked stream emitted notice: calls=%d out=%q", calls, out)
	}

	// Leading role-only chunk passes through; notice fires right before first non-empty content chunk with role=assistant.
	roleThenText := `data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}` + "\n\n" +
		`data: {"choices":[{"index":0,"delta":{"content":"Hi"}}]}` + "\n\ndata: [DONE]\n\n"
	out, calls := run(roleThenText, false)
	if calls != 1 {
		t.Fatalf("calls = %d, want 1", calls)
	}
	noticeIdx := strings.Index(out, "NOTICE")
	hiIdx := strings.Index(out, `"content":"Hi"`)
	if noticeIdx < 0 || hiIdx < noticeIdx || !strings.Contains(out, `"role":"assistant"`) {
		t.Fatalf("unexpected ordering/role: %s", out)
	}

	// Non-streaming JSON with empty content string is left untouched.
	if _, ok := prependDowngradeNoticeToChatJSON([]byte(`{"choices":[{"message":{"role":"assistant","content":""}}]}`), "NOTICE\n\n"); ok {
		t.Fatal("empty content JSON should not be rewritten")
	}

	// Pending top-up drops adaptive poll interval to 30s.
	tracker := &UsageTracker{
		minPollInterval:  5 * time.Minute,
		idlePollInterval: 10 * time.Minute,
		nowFn:            time.Now,
		cloud: &BrokerPersonalUsageResponse{
			LatestTopUpRequest: &BrokerLatestTopUpRequest{Status: "pending"},
		},
	}
	if got := tracker.ComputeAdaptivePollInterval(); got != 30*time.Second {
		t.Fatalf("ComputeAdaptivePollInterval(pending) = %v, want 30s", got)
	}
}
