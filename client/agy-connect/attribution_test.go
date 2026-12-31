package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func clearAttributionCIEnv(t *testing.T) {
	t.Helper()
	for _, k := range []string{
		"AGY_REPO_SLUG",
		"AGY_PROJECT_TAG",
		"AGY_TEAM_ID",
		"AGY_WORKFLOW_TYPE",
		"AGY_CLIENT_SURFACE",
		"CI",
		"GITHUB_ACTIONS",
		"GITLAB_CI",
		"CLOUD_BUILD",
		"BUILDKITE",
	} {
		t.Setenv(k, "")
	}
}

func TestParseGitRemoteSlug(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{"https standard", "https://github.com/acme-org/payments-api.git", "acme-org/payments-api"},
		{"https without .git", "https://github.com/acme-org/payments-api", "acme-org/payments-api"},
		{"https trailing slash", "https://github.com/acme-org/payments-api/", "acme-org/payments-api"},
		{"https strips user:token", "https://bot-user:ghp_SuperSecretToken123@github.com/acme-org/payments-api.git", "acme-org/payments-api"},
		{"https strips single token", "https://oauth2@gitlab.example.com/group/sub-group/repo.git", "group/sub-group/repo"},
		{"ssh url with port", "ssh://git@gitlab.example.com:2222/team/service-a.git", "team/service-a"},
		{"ssh url with creds", "ssh://deploy:secret@git.example.com/org/app.git", "org/app"},
		{"scp git@host:", "git@github.com:acme-org/platform-core.git", "acme-org/platform-core"},
		{"scp custom user", "ci-bot@git.corp.example:dept/sub/repo.git", "dept/sub/repo"},
		{"git protocol", "git://github.com/acme-org/sdk.git", "acme-org/sdk"},
		{"rejects traversal in https", "https://github.com/acme/../etc/passwd.git", ""},
		{"rejects traversal in scp", "git@github.com:../secret-repo.git", ""},
		{"rejects dotdot only", "..", ""},
		{"rejects backslash", `https://github.com/acme\repo.git`, ""},
		{"rejects file scheme", "file:///tmp/local-repo.git", ""},
		{"rejects whitespace/CRLF", "https://github.com/acme/repo\r\nX-Injected: 1", ""},
		{"rejects invalid chars", "https://github.com/acme/repo$bad!.git", ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseGitRemoteSlug(tc.raw)
			if got != tc.want {
				t.Fatalf("ParseGitRemoteSlug(%q) = %q, want %q", tc.raw, got, tc.want)
			}
			if strings.Contains(got, "SuperSecretToken") || strings.Contains(got, "secret") {
				t.Fatalf("credential leaked into parsed slug: %q", got)
			}
		})
	}

	// Verify 128-character bound on repo slugs.
	longRepo := "https://github.com/acme/" + strings.Repeat("a", 150) + ".git"
	gotLong := ParseGitRemoteSlug(longRepo)
	if len(gotLong) != 128 {
		t.Fatalf("expected slug truncated to 128 chars, got len=%d (%q)", len(gotLong), gotLong)
	}
}

func TestAttributionUpwardSearchTTLCacheAndWorktree(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	origNow := attributionNowFn
	t.Cleanup(func() {
		attributionNowFn = origNow
		clearAttributionCache()
	})

	clock := &testClock{now: time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)}
	attributionNowFn = clock.Now

	root := t.TempDir()
	nested := filepath.Join(root, "services", "billing", "internal")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}
	gitDir := filepath.Join(root, ".git")
	if err := os.MkdirAll(gitDir, 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	gitConfig := `[core]
	repositoryformatversion = 0
[remote "upstream"]
	url = https://github.com/other/upstream.git
[remote "origin"]
	url = https://user:secret_pat_token@github.com/acme-corp/billing-service.git
	fetch = +refs/heads/*:refs/remotes/origin/*
`
	if err := os.WriteFile(filepath.Join(gitDir, "config"), []byte(gitConfig), 0o644); err != nil {
		t.Fatalf("write .git/config: %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, ".agy-project"), []byte("# comment line\nfinops:billing-v2\n"), 0o644); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}

	// 1. Resolve from deeply nested subdirectory -> discovers repo + .agy-project.
	hdrs := ResolveAttributionHeaders(nested, true)
	if hdrs[AttributionRepoHeader] != "acme-corp/billing-service" {
		t.Fatalf("X-AGY-Repo = %q, want acme-corp/billing-service", hdrs[AttributionRepoHeader])
	}
	if hdrs[AttributionProjectHeader] != "finops:billing-v2" {
		t.Fatalf("X-AGY-Project = %q, want finops:billing-v2", hdrs[AttributionProjectHeader])
	}
	if hdrs[AttributionWorkflowHeader] != "interactive_ide" {
		t.Fatalf("X-AGY-Workflow = %q, want interactive_ide", hdrs[AttributionWorkflowHeader])
	}
	if hdrs[AttributionClientSurfaceHeader] != "agy-cli" {
		t.Fatalf("X-AGY-Client-Surface = %q, want agy-cli", hdrs[AttributionClientSurfaceHeader])
	}

	// 2. Modify .git/config and .agy-project -> within 30s TTL cache MUST return cached values.
	updatedConfig := `[remote "origin"]
	url = git@github.com:acme-corp/renamed-service.git
`
	if err := os.WriteFile(filepath.Join(gitDir, "config"), []byte(updatedConfig), 0o644); err != nil {
		t.Fatalf("update .git/config: %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, ".agy-project"), []byte("finops:billing-v3\n"), 0o644); err != nil {
		t.Fatalf("update .agy-project: %v", err)
	}

	clock.Advance(20 * time.Second)
	cachedHdrs := ResolveAttributionHeaders(nested, true)
	if cachedHdrs[AttributionRepoHeader] != "acme-corp/billing-service" || cachedHdrs[AttributionProjectHeader] != "finops:billing-v2" {
		t.Fatalf("expected 30s TTL cache hit, got %+v", cachedHdrs)
	}

	// 3. Advance past 30s TTL -> picks up updated .git/config and .agy-project.
	clock.Advance(15 * time.Second)
	refreshedHdrs := ResolveAttributionHeaders(nested, true)
	if refreshedHdrs[AttributionRepoHeader] != "acme-corp/renamed-service" {
		t.Fatalf("expected refreshed X-AGY-Repo acme-corp/renamed-service, got %q", refreshedHdrs[AttributionRepoHeader])
	}
	if refreshedHdrs[AttributionProjectHeader] != "finops:billing-v3" {
		t.Fatalf("expected refreshed X-AGY-Project finops:billing-v3, got %q", refreshedHdrs[AttributionProjectHeader])
	}

	// 4. Disabled returns empty map.
	disabled := ResolveAttributionHeaders(nested, false)
	if len(disabled) != 0 {
		t.Fatalf("expected empty map when disabled, got %+v", disabled)
	}

	// 5. Git worktree `.git` file with `gitdir:` + `commondir` resolves origin cleanly.
	wtRoot := t.TempDir()
	wtGitDir := filepath.Join(root, ".git", "worktrees", "wt1")
	if err := os.MkdirAll(wtGitDir, 0o755); err != nil {
		t.Fatalf("mkdir worktree gitdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wtGitDir, "commondir"), []byte("../..\n"), 0o644); err != nil {
		t.Fatalf("write commondir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wtRoot, ".git"), []byte("gitdir: "+wtGitDir+"\n"), 0o644); err != nil {
		t.Fatalf("write .git file: %v", err)
	}
	wtHdrs := ResolveAttributionHeaders(wtRoot, true)
	if wtHdrs[AttributionRepoHeader] != "acme-corp/renamed-service" {
		t.Fatalf("worktree X-AGY-Repo = %q, want acme-corp/renamed-service", wtHdrs[AttributionRepoHeader])
	}
}

func TestAttributionEnvDetectionAndOverrides(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	emptyDir := t.TempDir()

	// Default non-CI environment outside a git repo falls back to the folder basename (#41).
	h := ResolveAttributionHeaders(emptyDir, true)
	if h[AttributionWorkflowHeader] != "interactive_ide" || h[AttributionClientSurfaceHeader] != "agy-cli" {
		t.Fatalf("unexpected defaults: %+v", h)
	}
	wantFallback := filepath.Base(emptyDir)
	if h[AttributionRepoHeader] != wantFallback {
		t.Fatalf("X-AGY-Repo = %q, want folder fallback %q", h[AttributionRepoHeader], wantFallback)
	}

	// Each CI variable triggers ci_agent
	for _, ciVar := range []string{"CI", "GITHUB_ACTIONS", "GITLAB_CI", "CLOUD_BUILD", "BUILDKITE"} {
		t.Run("ci_"+ciVar, func(t *testing.T) {
			clearAttributionCIEnv(t)
			t.Setenv(ciVar, "true")
			got := ResolveAttributionHeaders(emptyDir, true)
			if got[AttributionWorkflowHeader] != "ci_agent" {
				t.Fatalf("%s=true: X-AGY-Workflow = %q, want ci_agent", ciVar, got[AttributionWorkflowHeader])
			}
		})
	}

	// CI=false does NOT trigger ci_agent
	clearAttributionCIEnv(t)
	t.Setenv("CI", "false")
	if got := DetectWorkflowType(); got != "interactive_ide" {
		t.Fatalf("CI=false should yield interactive_ide, got %q", got)
	}

	// Explicit env overrides take precedence and enforce sanitization
	clearAttributionCIEnv(t)
	t.Setenv("CI", "true")
	t.Setenv("AGY_WORKFLOW_TYPE", "background_subagent")
	t.Setenv("AGY_CLIENT_SURFACE", "antigravity-ide")
	t.Setenv("AGY_PROJECT_TAG", "proj:alpha_01")
	t.Setenv("AGY_REPO_SLUG", "org/custom-repo")

	overridden := ResolveAttributionHeaders(emptyDir, true)
	if overridden[AttributionWorkflowHeader] != "background_subagent" ||
		overridden[AttributionClientSurfaceHeader] != "antigravity-ide" ||
		overridden[AttributionProjectHeader] != "proj:alpha_01" ||
		overridden[AttributionRepoHeader] != "org/custom-repo" {
		t.Fatalf("unexpected env overrides: %+v", overridden)
	}

	// Invalid AGY_PROJECT_TAG / AGY_REPO_SLUG / AGY_WORKFLOW_TYPE are rejected cleanly.
	// Outside a git repo, an invalid AGY_REPO_SLUG is discarded and falls back to the folder basename
	// (or is omitted when the directory is skipped such as /tmp).
	clearAttributionCIEnv(t)
	t.Setenv("AGY_PROJECT_TAG", "bad project tag with spaces!")
	t.Setenv("AGY_REPO_SLUG", "../traversal")
	t.Setenv("AGY_WORKFLOW_TYPE", "not_allowed_workflow")
	t.Setenv("AGY_CLIENT_SURFACE", "bad surface\r\n")
	sanitized := ResolveAttributionHeaders(emptyDir, true)
	if _, ok := sanitized[AttributionProjectHeader]; ok {
		t.Fatalf("invalid project tag should be omitted: %+v", sanitized)
	}
	if sanitized[AttributionRepoHeader] != wantFallback || strings.Contains(sanitized[AttributionRepoHeader], "..") {
		t.Fatalf("traversal repo slug should be rejected and fall back to %q, got %+v", wantFallback, sanitized)
	}
	if sanitized[AttributionWorkflowHeader] != "interactive_ide" || sanitized[AttributionClientSurfaceHeader] != "agy-cli" {
		t.Fatalf("invalid overrides should fall back to defaults: %+v", sanitized)
	}
	if tmpHdrs := ResolveAttributionHeaders("/tmp", true); tmpHdrs[AttributionRepoHeader] != "" {
		t.Fatalf("traversal repo slug in skipped dir should omit X-AGY-Repo, got %+v", tmpHdrs)
	}
}

func TestAttributionRepoNameFallback(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	origNow := attributionNowFn
	t.Cleanup(func() {
		attributionNowFn = origNow
		clearAttributionCache()
	})

	clock := &testClock{now: time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)}
	attributionNowFn = clock.Now

	sandbox := t.TempDir()

	// 1. Plain non-git folder uses sanitized basename.
	plainDir := filepath.Join(sandbox, "local-service")
	if err := os.MkdirAll(plainDir, 0o755); err != nil {
		t.Fatalf("mkdir plainDir: %v", err)
	}
	if got := ResolveAttributionHeaders(plainDir, true)[AttributionRepoHeader]; got != "local-service" {
		t.Fatalf("plain folder X-AGY-Repo = %q, want local-service", got)
	}

	// 2. Spaces become hyphens and disallowed characters are stripped; punctuation-only is omitted.
	messyDir := filepath.Join(sandbox, "My   Cool App (v2)!")
	if err := os.MkdirAll(messyDir, 0o755); err != nil {
		t.Fatalf("mkdir messyDir: %v", err)
	}
	if got := ResolveAttributionHeaders(messyDir, true)[AttributionRepoHeader]; got != "My-Cool-App-v2" {
		t.Fatalf("messy folder X-AGY-Repo = %q, want My-Cool-App-v2", got)
	}

	invalidDir := filepath.Join(sandbox, "!!! @@@")
	if err := os.MkdirAll(invalidDir, 0o755); err != nil {
		t.Fatalf("mkdir invalidDir: %v", err)
	}
	if got, ok := ResolveAttributionHeaders(invalidDir, true)[AttributionRepoHeader]; ok {
		t.Fatalf("expected X-AGY-Repo omitted for disallowed-only folder, got %q", got)
	}

	// 3. .agy-project takes priority over folder name and maps ':' to '-'.
	taggedDir := filepath.Join(sandbox, "tagged-folder")
	if err := os.MkdirAll(taggedDir, 0o755); err != nil {
		t.Fatalf("mkdir taggedDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(taggedDir, ".agy-project"), []byte("finops:billing-v2\n"), 0o644); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}
	taggedHdrs := ResolveAttributionHeaders(taggedDir, true)
	if taggedHdrs[AttributionRepoHeader] != "finops-billing-v2" {
		t.Fatalf(".agy-project fallback X-AGY-Repo = %q, want finops-billing-v2", taggedHdrs[AttributionRepoHeader])
	}
	if taggedHdrs[AttributionProjectHeader] != "finops:billing-v2" {
		t.Fatalf("X-AGY-Project = %q, want finops:billing-v2", taggedHdrs[AttributionProjectHeader])
	}

	// 4. AGY_PROJECT_TAG overrides .agy-project and folder name immediately; AGY_REPO_SLUG wins over both.
	t.Setenv("AGY_PROJECT_TAG", "team:payments")
	if got := ResolveAttributionHeaders(taggedDir, true)[AttributionRepoHeader]; got != "team-payments" {
		t.Fatalf("AGY_PROJECT_TAG fallback X-AGY-Repo = %q, want team-payments", got)
	}
	t.Setenv("AGY_REPO_SLUG", "acme/explicit-override")
	if got := ResolveAttributionHeaders(taggedDir, true)[AttributionRepoHeader]; got != "acme/explicit-override" {
		t.Fatalf("AGY_REPO_SLUG override X-AGY-Repo = %q, want acme/explicit-override", got)
	}
	t.Setenv("AGY_REPO_SLUG", "")
	t.Setenv("AGY_PROJECT_TAG", "")

	// 5. Git repo without origin remote uses gitRoot basename even from a nested subfolder.
	localRepo := filepath.Join(sandbox, "local-only-repo")
	nested := filepath.Join(localRepo, "src", "internal")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(localRepo, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	gitCfgPath := filepath.Join(localRepo, ".git", "config")
	if err := os.WriteFile(gitCfgPath, []byte("[core]\n\trepositoryformatversion = 0\n[remote \"upstream\"]\n\turl = git@github.com:other/upstream.git\n"), 0o644); err != nil {
		t.Fatalf("write .git/config: %v", err)
	}
	if got := ResolveAttributionHeaders(nested, true)[AttributionRepoHeader]; got != "local-only-repo" {
		t.Fatalf("local git repo subfolder X-AGY-Repo = %q, want local-only-repo", got)
	}

	// 6. Adding an origin remote is picked up after the 30s cache TTL expires.
	if err := os.WriteFile(gitCfgPath, []byte("[remote \"origin\"]\n\turl = https://github.com/acme/local-only-repo.git\n"), 0o644); err != nil {
		t.Fatalf("update .git/config: %v", err)
	}
	clock.Advance(15 * time.Second)
	if got := ResolveAttributionHeaders(nested, true)[AttributionRepoHeader]; got != "local-only-repo" {
		t.Fatalf("expected cached fallback within TTL, got %q", got)
	}
	clock.Advance(16 * time.Second)
	if got := ResolveAttributionHeaders(nested, true)[AttributionRepoHeader]; got != "acme/local-only-repo" {
		t.Fatalf("expected origin remote after TTL, got %q", got)
	}

	// 7. Git repo without origin remote and with .agy-project prefers project tag over gitRoot basename.
	localTaggedRepo := filepath.Join(sandbox, "local-tagged-repo")
	localTaggedSub := filepath.Join(localTaggedRepo, "cmd")
	if err := os.MkdirAll(localTaggedSub, 0o755); err != nil {
		t.Fatalf("mkdir localTaggedSub: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(localTaggedRepo, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	if err := os.WriteFile(filepath.Join(localTaggedRepo, ".agy-project"), []byte("team:checkout\n"), 0o644); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}
	if got := ResolveAttributionHeaders(localTaggedSub, true)[AttributionRepoHeader]; got != "team-checkout" {
		t.Fatalf("local tagged git repo X-AGY-Repo = %q, want team-checkout", got)
	}

	// 8. Skipped directories omit X-AGY-Repo, while subdirectories of home keep their basename.
	fakeHome := filepath.Join(sandbox, "sample-home-dir")
	homeChild := filepath.Join(fakeHome, "my-project")
	if err := os.MkdirAll(homeChild, 0o755); err != nil {
		t.Fatalf("mkdir homeChild: %v", err)
	}
	t.Setenv("HOME", fakeHome)

	for _, skipped := range []string{
		"/",
		".",
		"..",
		"./",
		"../",
		"C:",
		`C:\`,
		"C:/",
		"/tmp",
		"/tmp/",
		os.TempDir(),
		fakeHome,
	} {
		if got, ok := ResolveAttributionHeaders(skipped, true)[AttributionRepoHeader]; ok {
			t.Fatalf("expected X-AGY-Repo omitted for %q, got %q", skipped, got)
		}
	}
	if got := ResolveAttributionHeaders(homeChild, true)[AttributionRepoHeader]; got != "my-project" {
		t.Fatalf("home child X-AGY-Repo = %q, want my-project", got)
	}

	// 9. Disabled returns empty map even when fallback applies.
	if disabled := ResolveAttributionHeaders(homeChild, false); len(disabled) != 0 {
		t.Fatalf("expected empty map when disabled, got %+v", disabled)
	}
}

func TestSanitizeTeamID(t *testing.T) {
	exact64 := strings.Repeat("a", 64)
	tooLong65 := strings.Repeat("a", 65)

	valid := map[string]string{
		"team-payments":         "team-payments",
		"  team_core.2026:v1  ": "team_core.2026:v1",
		"A1._:-z9":              "A1._:-z9",
		exact64:                 exact64,
	}
	for in, want := range valid {
		if got := SanitizeTeamID(in); got != want {
			t.Errorf("SanitizeTeamID(%q) = %q, want %q", in, got, want)
		}
	}

	invalid := []string{
		"",
		"   ",
		tooLong65,
		"team with spaces",
		"team\ttab",
		"team-a\r\n",
		"team-a\n",
		"team-a\r\nX-Injected: 1",
		"team\x00null",
		"team\x7fdel",
		"org/team",
		"../etc",
		"team$bad!",
		`"team-payments"`,
		"team=1",
	}
	for _, in := range invalid {
		if got := SanitizeTeamID(in); got != "" {
			t.Errorf("SanitizeTeamID(%q) = %q, want empty string", in, got)
		}
	}
}

func TestParseAgyProjectFileFormats(t *testing.T) {
	cases := []struct {
		name        string
		raw         string
		wantProject string
		wantTeam    string
	}{
		{"legacy bare tag", "payments-api\n", "payments-api", ""},
		{"legacy colon tag", "# comment\nfinops:billing-v2\n", "finops:billing-v2", ""},
		{"legacy team colon tag without space", "team:obs-v1\n", "team:obs-v1", ""},
		{"legacy team colon checkout", "team:checkout\n", "team:checkout", ""},
		{"yaml project and team", "project: payments-api\nteam: team-payments\n", "payments-api", "team-payments"},
		{"yaml team only", "team: team-payments\n", "", "team-payments"},
		{"equals team", "team=team-payments\n", "", "team-payments"},
		{"equals team with spaces", "team = team-payments\n", "", "team-payments"},
		{"equals team_id", "team_id=team-payments\n", "", "team-payments"},
		{"yaml team_id", "team_id: team-payments\n", "", "team-payments"},
		{"compact team_id colon", "team_id:team-payments\n", "", "team-payments"},
		{"camelCase teamId", "teamId=team-payments\n", "", "team-payments"},
		{"kebab team-id", "team-id: team-payments\n", "", "team-payments"},
		{"compact two-line project and team", "project:payments-api\nteam:team-payments\n", "payments-api", "team-payments"},
		{"mixed bare and yaml team", "payments-api\nteam: team-payments\n", "payments-api", "team-payments"},
		{"mixed legacy team colon and team_id", "team:obs-v1\nteam_id=team-payments\n", "team:obs-v1", "team-payments"},
		{"colon inside values", "project: finops:billing-v2\nteam: org:team-payments\n", "finops:billing-v2", "org:team-payments"},
		{"quoted and inline comment", "project: \"payments-api\" # tag\nteam: 'team-payments' # client rewrite\n", "payments-api", "team-payments"},
		{"unquoted inline comment", "team: team-payments # client rewrite\n", "", "team-payments"},
		{"unknown key ignored", "owner: alice\nteam: team-payments\n", "", "team-payments"},
		{"bom and crlf", "\uFEFFproject=payments-api\r\nteam_id=team-payments\r\n", "payments-api", "team-payments"},
		{"invalid team rejected", "project: payments-api\nteam: bad team!\n", "payments-api", ""},
		{"invalid trailing text after quote", "team: \"team-payments\" extra\n", "", ""},
		{"empty team key", "team:\n", "", ""},
		{"project_tag alias", "project_tag:core-api\nteam_id:team-core\n", "core-api", "team-core"},
		{"explicit project overrides bare line", "legacy-bare\nproject: explicit-api\n", "explicit-api", ""},
		{"comments and blank only", "\n# only comment\n   \n", "", ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := parseAgyProjectFile(tc.raw)
			if got.projectTag != tc.wantProject || got.teamID != tc.wantTeam {
				t.Fatalf("parseAgyProjectFile(%q) = %+v, want {projectTag:%q teamID:%q}", tc.raw, got, tc.wantProject, tc.wantTeam)
			}
		})
	}
}

func TestAttributionTeamIDResolutionAndDisabledMode(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	origNow := attributionNowFn
	t.Cleanup(func() {
		attributionNowFn = origNow
		clearAttributionCache()
	})

	clock := &testClock{now: time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)}
	attributionNowFn = clock.Now

	sandbox := t.TempDir()
	repo := filepath.Join(sandbox, "client-rewrite")
	nested := filepath.Join(repo, "services", "api")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	projectFile := filepath.Join(repo, ".agy-project")
	if err := os.WriteFile(projectFile, []byte("team: team-payments-rewrite\n"), 0o644); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}

	// Team-only .agy-project sets X-AGY-Team-Id and does not leak team ID into X-AGY-Repo.
	hdrs := ResolveAttributionHeaders(nested, true)
	if hdrs[AttributionTeamHeader] != "team-payments-rewrite" {
		t.Fatalf("X-AGY-Team-Id = %q, want team-payments-rewrite", hdrs[AttributionTeamHeader])
	}
	if _, hasProj := hdrs[AttributionProjectHeader]; hasProj {
		t.Fatalf("expected no X-AGY-Project for team-only file, got %+v", hdrs)
	}
	if hdrs[AttributionRepoHeader] != "client-rewrite" {
		t.Fatalf("X-AGY-Repo = %q, want client-rewrite", hdrs[AttributionRepoHeader])
	}

	// Cached for 30s, then refreshed after TTL expires.
	if err := os.WriteFile(projectFile, []byte("project: payments-api\nteam_id=team-payments-v2\n"), 0o644); err != nil {
		t.Fatalf("update .agy-project: %v", err)
	}
	clock.Advance(15 * time.Second)
	if got := ResolveAttributionHeaders(nested, true)[AttributionTeamHeader]; got != "team-payments-rewrite" {
		t.Fatalf("expected cached team ID within TTL, got %q", got)
	}
	clock.Advance(16 * time.Second)
	refreshed := ResolveAttributionHeaders(nested, true)
	if refreshed[AttributionTeamHeader] != "team-payments-v2" || refreshed[AttributionProjectHeader] != "payments-api" {
		t.Fatalf("expected refreshed team/project after TTL, got %+v", refreshed)
	}

	// AGY_TEAM_ID overrides .agy-project immediately; invalid AGY_TEAM_ID falls back to .agy-project.
	t.Setenv("AGY_TEAM_ID", "team-env-override")
	if got := ResolveAttributionHeaders(nested, true)[AttributionTeamHeader]; got != "team-env-override" {
		t.Fatalf("AGY_TEAM_ID override = %q, want team-env-override", got)
	}
	t.Setenv("AGY_TEAM_ID", "bad team!\r\n")
	if got := ResolveAttributionHeaders(nested, true)[AttributionTeamHeader]; got != "team-payments-v2" {
		t.Fatalf("invalid AGY_TEAM_ID should fall back to file team, got %q", got)
	}

	// When enabled=false, do NOT read .agy-project from disk; emit X-AGY-Team-Id only from AGY_TEAM_ID.
	t.Setenv("AGY_TEAM_ID", "")
	disabledFile := ResolveAttributionHeaders(nested, false)
	if len(disabledFile) != 0 {
		t.Fatalf("expected empty map when disabled without AGY_TEAM_ID (must skip .agy-project), got %+v", disabledFile)
	}

	t.Setenv("AGY_TEAM_ID", "team-explicit-disabled")
	disabledEnv := ResolveAttributionHeaders(nested, false)
	if len(disabledEnv) != 1 || disabledEnv[AttributionTeamHeader] != "team-explicit-disabled" {
		t.Fatalf("expected only env X-AGY-Team-Id when disabled, got %+v", disabledEnv)
	}

	// When enabled=false and no team ID is set anywhere, return empty map.
	t.Setenv("AGY_TEAM_ID", "")
	noTeamDir := filepath.Join(sandbox, "no-team")
	if err := os.MkdirAll(filepath.Join(noTeamDir, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir noTeamDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(noTeamDir, ".agy-project"), []byte("payments-api\n"), 0o644); err != nil {
		t.Fatalf("write noTeamDir .agy-project: %v", err)
	}
	if disabledEmpty := ResolveAttributionHeaders(noTeamDir, false); len(disabledEmpty) != 0 {
		t.Fatalf("expected empty map when disabled without team ID, got %+v", disabledEmpty)
	}
}

func TestProxyTeamIDInjectionOverrideAndNoAttribution(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	t.Cleanup(clearAttributionCache)

	repoDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(repoDir, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, ".agy-project"), []byte("project: billing\nteam: team-billing\n"), 0o644); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}

	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	clock := &testClock{now: time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)}
	const localSecret = "team-id-proxy-secret"

	type seen struct {
		Team    string
		Project string
		Repo    string
	}
	var mu sync.Mutex
	var got []seen

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		got = append(got, seen{
			Team:    r.Header.Get(AttributionTeamHeader),
			Project: r.Header.Get(AttributionProjectHeader),
			Repo:    r.Header.Get(AttributionRepoHeader),
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(upstream.Close)

	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
			DeviceID:     "dev-team-id",
			AccessToken:  makeFakeBrokerJWT(clock.Now().Add(15*time.Minute), 1),
			RefreshToken: "rt-team-1",
			ExpiresIn:    900,
			GatewayURL:   upstream.URL,
		})
	}))
	t.Cleanup(broker.Close)

	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-team-id",
		RefreshToken:          "rt-team-0",
		BrokerURL:             broker.URL + "/agy-broker",
		GatewayURL:            upstream.URL,
		LocalSecret:           localSecret,
		Port:                  8787,
	}
	tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, broker.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	tm.nowFn = clock.Now

	proxy := NewLoopbackProxy(tm, upstream.Client())
	proxy.SetWorkDir(repoDir)
	proxySrv := httptest.NewServer(proxy)
	t.Cleanup(proxySrv.Close)

	send := func(callerTeam string) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/gemini-4-hydrogen:generateContent", strings.NewReader(`{}`))
		req.Header.Set(LocalSecretHeaderName, localSecret)
		if callerTeam != "" {
			req.Header.Set(AttributionTeamHeader, callerTeam)
		}
		resp, err := proxySrv.Client().Do(req)
		if err != nil {
			t.Fatalf("proxy request failed: %v", err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}
	}

	// 1. Default injects X-AGY-Team-Id and X-AGY-Project from .agy-project.
	send("")
	// 2. Caller-supplied X-AGY-Team-Id is forwarded without being overwritten.
	send("team-caller-override")
	// 3. NoAttribution=true suppresses repo/project and does NOT read .agy-project.
	proxy.SetNoAttribution(true)
	send("")
	// 4. NoAttribution=true still emits explicit AGY_TEAM_ID env var.
	t.Setenv("AGY_TEAM_ID", "team-env-noattr")
	send("")
	// 5. NoAttribution=true also preserves caller-supplied X-AGY-Team-Id over AGY_TEAM_ID.
	send("team-caller-noattr")

	mu.Lock()
	defer mu.Unlock()
	if len(got) != 5 {
		t.Fatalf("got %d upstream requests, want 5", len(got))
	}
	if got[0].Team != "team-billing" || got[0].Project != "billing" {
		t.Errorf("req[0] = %+v, want team=team-billing project=billing", got[0])
	}
	if got[1].Team != "team-caller-override" {
		t.Errorf("req[1] = %+v, want team=team-caller-override", got[1])
	}
	if got[2].Team != "" || got[2].Project != "" || got[2].Repo != "" {
		t.Errorf("req[2] = %+v, want empty headers with noAttribution and no AGY_TEAM_ID", got[2])
	}
	if got[3].Team != "team-env-noattr" || got[3].Project != "" || got[3].Repo != "" {
		t.Errorf("req[3] = %+v, want only team=team-env-noattr with noAttribution + AGY_TEAM_ID", got[3])
	}
	if got[4].Team != "team-caller-noattr" || got[4].Project != "" {
		t.Errorf("req[4] = %+v, want team=team-caller-noattr with noAttribution", got[4])
	}
}

func TestAttributionFilesystemSafetyAndStopDir(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	t.Cleanup(clearAttributionCache)

	sandbox := t.TempDir()

	// 1. Symlink .agy-project is rejected (does not read target outside repo).
	outside := filepath.Join(sandbox, "outside.txt")
	if err := os.WriteFile(outside, []byte("project: leaked\nteam: team-leaked\n"), 0o644); err != nil {
		t.Fatalf("write outside: %v", err)
	}
	symlinkRepo := filepath.Join(sandbox, "symlink-repo")
	if err := os.MkdirAll(filepath.Join(symlinkRepo, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir symlinkRepo: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(symlinkRepo, ".agy-project")); err == nil {
		h := ResolveAttributionHeaders(symlinkRepo, true)
		if h[AttributionTeamHeader] != "" || h[AttributionProjectHeader] != "" {
			t.Fatalf("symlink .agy-project must be rejected, got %+v", h)
		}
	}

	// 2. Directory named .agy-project is rejected.
	dirRepo := filepath.Join(sandbox, "dir-repo")
	if err := os.MkdirAll(filepath.Join(dirRepo, ".agy-project"), 0o755); err != nil {
		t.Fatalf("mkdir dirRepo: %v", err)
	}
	if _, ok := readAgyProjectFile(filepath.Join(dirRepo, ".agy-project")); ok {
		t.Fatalf("directory .agy-project must be rejected")
	}

	// 3. Files > 4 KiB are rejected; exact 4 KiB regular files are accepted.
	sizeRepo := filepath.Join(sandbox, "size-repo")
	if err := os.MkdirAll(sizeRepo, 0o755); err != nil {
		t.Fatalf("mkdir sizeRepo: %v", err)
	}
	prefix := "team: team-exact\n#"
	exactPayload := prefix + strings.Repeat("a", maxProjectFileBytes-len(prefix))
	exactPath := filepath.Join(sizeRepo, ".agy-project")
	if err := os.WriteFile(exactPath, []byte(exactPayload), 0o644); err != nil {
		t.Fatalf("write exact .agy-project: %v", err)
	}
	if cfg, ok := readAgyProjectFile(exactPath); !ok || cfg.teamID != "team-exact" {
		t.Fatalf("expected exact 4 KiB .agy-project accepted, got ok=%v cfg=%+v", ok, cfg)
	}
	if err := os.WriteFile(exactPath, []byte(exactPayload+"b"), 0o644); err != nil {
		t.Fatalf("write oversized .agy-project: %v", err)
	}
	if cfg, ok := readAgyProjectFile(exactPath); ok {
		t.Fatalf("expected 4097-byte .agy-project rejected, got cfg=%+v", cfg)
	}

	// 4. Outside a git repo, stopDir is workDir itself (never walks up into parent directory).
	parentDir := filepath.Join(sandbox, "shared-parent")
	childDir := filepath.Join(parentDir, "scratch-child")
	if err := os.MkdirAll(childDir, 0o755); err != nil {
		t.Fatalf("mkdir childDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(parentDir, ".agy-project"), []byte("project: parent-proj\nteam: team-parent\n"), 0o644); err != nil {
		t.Fatalf("write parent .agy-project: %v", err)
	}
	childHdrs := ResolveAttributionHeaders(childDir, true)
	if childHdrs[AttributionTeamHeader] != "" || childHdrs[AttributionProjectHeader] != "" {
		t.Fatalf("outside git repo, child must not inherit parent .agy-project, got %+v", childHdrs)
	}
	parentHdrs := ResolveAttributionHeaders(parentDir, true)
	if parentHdrs[AttributionTeamHeader] != "team-parent" || parentHdrs[AttributionProjectHeader] != "parent-proj" {
		t.Fatalf("parent dir itself must read its own .agy-project, got %+v", parentHdrs)
	}
	// Once parent becomes a git root, child inherits .agy-project up to git root.
	if err := os.MkdirAll(filepath.Join(parentDir, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir parent .git: %v", err)
	}
	clearAttributionCache()
	childInGit := ResolveAttributionHeaders(childDir, true)
	if childInGit[AttributionTeamHeader] != "team-parent" || childInGit[AttributionProjectHeader] != "parent-proj" {
		t.Fatalf("inside git repo, child must read git-root .agy-project, got %+v", childInGit)
	}

	// 5. enabled=false does not touch/populate the filesystem discovery cache.
	clearAttributionCache()
	if disabled := ResolveAttributionHeaders(childDir, false); len(disabled) != 0 {
		t.Fatalf("expected empty map when disabled without AGY_TEAM_ID, got %+v", disabled)
	}
	attributionCacheMu.Lock()
	cacheLen := len(attributionCache)
	attributionCacheMu.Unlock()
	if cacheLen != 0 {
		t.Fatalf("expected attribution cache untouched when disabled, got %d entries", cacheLen)
	}
}

func envSliceToMap(env []string) map[string]string {
	out := make(map[string]string, len(env))
	for _, kv := range env {
		if eq := strings.IndexByte(kv, '='); eq > 0 {
			out[kv[:eq]] = kv[eq+1:]
		}
	}
	return out
}

func TestBuildWrapEnvTeamIDAndNoAttribution(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	t.Cleanup(clearAttributionCache)

	repoDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(repoDir, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, ".agy-project"), []byte("project: wrap-proj\nteam: team-from-file\n"), 0o644); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}
	emptyHome := t.TempDir()

	// 1. noAttribution=true skips .agy-project and injects no headers when AGY_TEAM_ID is unset.
	envNoTeam := envSliceToMap(buildWrapEnv([]string{
		"AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:sec",
		"ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=X-AGY-Local-Secret=sec",
	}, emptyHome, repoDir, true))
	if envNoTeam["AGY_LLM_GATEWAY_HEADERS"] != "X-AGY-Local-Secret:sec" {
		t.Fatalf("expected gateway headers unchanged without AGY_TEAM_ID, got %q", envNoTeam["AGY_LLM_GATEWAY_HEADERS"])
	}
	if envNoTeam["AGY_TEAM_ID"] != "" || envNoTeam["AGY_REPO_SLUG"] != "" {
		t.Fatalf("expected no AGY_TEAM_ID/AGY_REPO_SLUG without AGY_TEAM_ID, got %+v", envNoTeam)
	}

	// 2. noAttribution=true forwards explicit AGY_TEAM_ID from parentEnv/BaseEnv into AGY_LLM_GATEWAY_HEADERS.
	envParentTeam := envSliceToMap(buildWrapEnv([]string{
		"AGY_TEAM_ID=team-parent",
		"AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:sec",
		"ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=X-AGY-Local-Secret=sec",
	}, emptyHome, repoDir, true))
	if !strings.Contains(envParentTeam["AGY_LLM_GATEWAY_HEADERS"], "X-AGY-Team-Id:team-parent") {
		t.Fatalf("expected X-AGY-Team-Id:team-parent in gateway headers, got %q", envParentTeam["AGY_LLM_GATEWAY_HEADERS"])
	}
	if strings.Contains(envParentTeam["AGY_LLM_GATEWAY_HEADERS"], "X-AGY-Repo") ||
		strings.Contains(envParentTeam["AGY_LLM_GATEWAY_HEADERS"], "X-AGY-Project") ||
		strings.Contains(envParentTeam["AGY_LLM_GATEWAY_HEADERS"], "X-AGY-Conversation-Id") {
		t.Fatalf("unexpected workspace attribution headers with noAttribution=true: %q", envParentTeam["AGY_LLM_GATEWAY_HEADERS"])
	}
	if envParentTeam["ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"] != "X-AGY-Local-Secret=sec" {
		t.Fatalf("expected OTLP headers untouched with noAttribution=true, got %q", envParentTeam["ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"])
	}

	// 3. noAttribution=true preserves caller-supplied X-AGY-Team-Id already in AGY_LLM_GATEWAY_HEADERS.
	envCallerTeam := envSliceToMap(buildWrapEnv([]string{
		"AGY_TEAM_ID=team-parent",
		"AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:sec,X-AGY-Team-Id:team-caller",
	}, emptyHome, repoDir, true))
	if !strings.Contains(envCallerTeam["AGY_LLM_GATEWAY_HEADERS"], "X-AGY-Team-Id:team-caller") ||
		strings.Contains(envCallerTeam["AGY_LLM_GATEWAY_HEADERS"], "team-parent") {
		t.Fatalf("expected caller X-AGY-Team-Id preserved, got %q", envCallerTeam["AGY_LLM_GATEWAY_HEADERS"])
	}

	// 4. noAttribution=true falls back to os.Getenv("AGY_TEAM_ID") when absent from BaseEnv,
	//    prefers BaseEnv when both are set, and does not fall back to os.Getenv when BaseEnv sets an invalid value.
	t.Setenv("AGY_TEAM_ID", "team-os-env")
	envOsTeam := envSliceToMap(buildWrapEnv([]string{
		"AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:sec",
	}, emptyHome, repoDir, true))
	if !strings.Contains(envOsTeam["AGY_LLM_GATEWAY_HEADERS"], "X-AGY-Team-Id:team-os-env") {
		t.Fatalf("expected os.Getenv AGY_TEAM_ID forwarded, got %q", envOsTeam["AGY_LLM_GATEWAY_HEADERS"])
	}
	if envOsTeam["AGY_TEAM_ID"] != "team-os-env" {
		t.Fatalf("expected AGY_TEAM_ID=team-os-env set, got %q", envOsTeam["AGY_TEAM_ID"])
	}

	envBoth := envSliceToMap(buildWrapEnv([]string{
		"AGY_TEAM_ID=team-base-wins",
		"AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:sec",
	}, emptyHome, repoDir, true))
	if !strings.Contains(envBoth["AGY_LLM_GATEWAY_HEADERS"], "X-AGY-Team-Id:team-base-wins") {
		t.Fatalf("expected BaseEnv AGY_TEAM_ID to win over os.Getenv, got %q", envBoth["AGY_LLM_GATEWAY_HEADERS"])
	}

	envInvalidBase := envSliceToMap(buildWrapEnv([]string{
		"AGY_TEAM_ID=bad team!",
		"AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:sec",
	}, emptyHome, repoDir, true))
	if strings.Contains(envInvalidBase["AGY_LLM_GATEWAY_HEADERS"], "X-AGY-Team-Id") {
		t.Fatalf("expected invalid BaseEnv AGY_TEAM_ID rejected without falling back to os.Getenv, got %q", envInvalidBase["AGY_LLM_GATEWAY_HEADERS"])
	}

	// 5. noAttribution=false propagates .agy-project team to AGY_TEAM_ID and lets BaseEnv override it.
	t.Setenv("AGY_TEAM_ID", "")
	envEnabledFile := envSliceToMap(buildWrapEnv([]string{
		"AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:sec",
	}, emptyHome, repoDir, false))
	if envEnabledFile["AGY_TEAM_ID"] != "team-from-file" ||
		!strings.Contains(envEnabledFile["AGY_LLM_GATEWAY_HEADERS"], "X-AGY-Team-Id:team-from-file") {
		t.Fatalf("expected .agy-project team propagated when enabled, got %+v", envEnabledFile)
	}
	envEnabledOverride := envSliceToMap(buildWrapEnv([]string{
		"AGY_TEAM_ID=team-base-override",
		"AGY_LLM_GATEWAY_HEADERS=X-AGY-Local-Secret:sec",
	}, emptyHome, repoDir, false))
	if !strings.Contains(envEnabledOverride["AGY_LLM_GATEWAY_HEADERS"], "X-AGY-Team-Id:team-base-override") {
		t.Fatalf("expected BaseEnv AGY_TEAM_ID override when enabled, got %q", envEnabledOverride["AGY_LLM_GATEWAY_HEADERS"])
	}
}
