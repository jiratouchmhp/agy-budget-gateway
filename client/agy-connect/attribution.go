package main

import (
	"bufio"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	AttributionRepoHeader          = "X-AGY-Repo"
	AttributionProjectHeader       = "X-AGY-Project"
	AttributionWorkflowHeader      = "X-AGY-Workflow"
	AttributionClientSurfaceHeader = "X-AGY-Client-Surface"
	AttributionConversationHeader  = "X-AGY-Conversation-Id"

	DefaultClientSurface = "agy-cli"
	attributionCacheTTL  = 30 * time.Second
	maxGitSearchDepth    = 64
	maxGitConfigBytes    = 512 * 1024
	maxProjectFileBytes  = 4 * 1024
)

var (
	repoSlugRE           = regexp.MustCompile(`^[a-zA-Z0-9._/-]{1,128}$`)
	projectTagRE         = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,64}$`)
	clientSurfaceRE      = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,48}$`)
	whitespaceRunRE      = regexp.MustCompile(`\s+`)
	fallbackDisallowedRE = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)
	multiDashRE          = regexp.MustCompile(`-+`)
	windowsDriveRootRE   = regexp.MustCompile(`^[a-zA-Z]:[\\/]*$`)

	allowedWorkflowTypes = map[string]struct{}{
		"interactive_ide":     {},
		"ci_agent":            {},
		"background_subagent": {},
		"api":                 {},
	}

	ciEnvVars = []string{
		"CI",
		"GITHUB_ACTIONS",
		"GITLAB_CI",
		"CLOUD_BUILD",
		"BUILDKITE",
	}
)

type cachedDirAttribution struct {
	repoSlug   string
	projectTag string
	gitRoot    string
	expiresAt  time.Time
}

var (
	attributionCacheMu sync.Mutex
	attributionCache   = map[string]cachedDirAttribution{}
	attributionNowFn   = func() time.Time { return time.Now().UTC() }
)

// clearAttributionCache clears the in-memory 30s filesystem discovery cache (used in tests).
func clearAttributionCache() {
	attributionCacheMu.Lock()
	attributionCache = map[string]cachedDirAttribution{}
	attributionCacheMu.Unlock()
}

// ResolveAttributionHeaders computes default attribution HTTP headers for a working directory
// using a 30s TTL pure-Go `.git/config` + `.agy-project` upward search (zero subprocesses).
// When enabled is false, an empty map is returned.
func ResolveAttributionHeaders(workDir string, enabled bool) map[string]string {
	if !enabled {
		return map[string]string{}
	}

	dirRepo, dirProject, gitRoot, resolvedDir := resolveCachedDirAttribution(workDir)

	projectTag := SanitizeProjectTag(os.Getenv("AGY_PROJECT_TAG"))
	if projectTag == "" {
		projectTag = dirProject
	}

	repoSlug := SanitizeRepoSlug(os.Getenv("AGY_REPO_SLUG"))
	if repoSlug == "" {
		repoSlug = dirRepo
	}
	if repoSlug == "" {
		repoSlug = fallbackRepoSlugFromProjectTag(projectTag)
	}
	if repoSlug == "" {
		fallbackDir := gitRoot
		if fallbackDir == "" {
			fallbackDir = resolvedDir
		}
		repoSlug = fallbackRepoSlugFromDir(fallbackDir)
	}

	headers := map[string]string{
		AttributionWorkflowHeader:      DetectWorkflowType(),
		AttributionClientSurfaceHeader: DetectClientSurface(),
	}
	if repoSlug != "" {
		headers[AttributionRepoHeader] = repoSlug
	}
	if projectTag != "" {
		headers[AttributionProjectHeader] = projectTag
	}
	return headers
}

// DetectWorkflowType returns X-AGY-Workflow: AGY_WORKFLOW_TYPE override (if allowlisted),
// otherwise "ci_agent" when a standard CI environment variable is active, else "interactive_ide".
func DetectWorkflowType() string {
	if raw := strings.ToLower(strings.TrimSpace(os.Getenv("AGY_WORKFLOW_TYPE"))); raw != "" {
		if _, ok := allowedWorkflowTypes[raw]; ok {
			return raw
		}
	}
	for _, key := range ciEnvVars {
		if isEnvTruthy(os.Getenv(key)) {
			return "ci_agent"
		}
	}
	return "interactive_ide"
}

// DetectClientSurface returns X-AGY-Client-Surface: AGY_CLIENT_SURFACE override (sanitized),
// defaulting to "agy-cli".
func DetectClientSurface() string {
	if raw := strings.ToLower(strings.TrimSpace(os.Getenv("AGY_CLIENT_SURFACE"))); raw != "" {
		if !containsControlChars(raw) && clientSurfaceRE.MatchString(raw) {
			return raw
		}
	}
	return DefaultClientSurface
}

func isEnvTruthy(val string) bool {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return false
	}
	if strings.EqualFold(trimmed, "false") || trimmed == "0" {
		return false
	}
	return true
}

func containsControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c == 0x7f {
			return true
		}
	}
	return false
}

// SanitizeRepoSlug validates and normalizes a repository slug to `[a-zA-Z0-9._/-]{1,128}`,
// rejecting path traversal (`..`), backslashes, and control characters.
func SanitizeRepoSlug(raw string) string {
	val := strings.TrimSpace(raw)
	if val == "" || containsControlChars(val) {
		return ""
	}
	if strings.Contains(val, "..") || strings.ContainsRune(val, '\\') {
		return ""
	}
	val = strings.Trim(val, "/")
	if val == "" || val == "." || val == ".." {
		return ""
	}
	if len(val) > 128 {
		val = strings.TrimRight(val[:128], "/")
	}
	if val == "" || val == "." || val == ".." || !repoSlugRE.MatchString(val) {
		return ""
	}
	return val
}

// SanitizeProjectTag validates a project tag against `[a-zA-Z0-9._:-]{1,64}`.
func SanitizeProjectTag(raw string) string {
	val := strings.TrimSpace(raw)
	if val == "" || containsControlChars(val) {
		return ""
	}
	if len(val) > 64 {
		val = val[:64]
	}
	if !projectTagRE.MatchString(val) {
		return ""
	}
	return val
}

// ParseGitRemoteSlug parses a git remote URL (HTTPS with optional user:token@, ssh://,
// git://, or SCP-style git@host:owner/repo.git) into a sanitized `owner/repo` slug.
// Credentials and hosts are always stripped; path traversal (`..`) is rejected.
func ParseGitRemoteSlug(rawURL string) string {
	val := strings.TrimSpace(rawURL)
	if val == "" || containsControlChars(val) || strings.ContainsRune(val, '\\') {
		return ""
	}
	// Reject traversal segments before any URL normalization can collapse them.
	if strings.Contains(val, "..") {
		return ""
	}

	var repoPath string
	if strings.Contains(val, "://") {
		u, err := url.Parse(val)
		if err != nil {
			return ""
		}
		scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
		switch scheme {
		case "http", "https", "ssh", "git":
			if strings.TrimSpace(u.Host) == "" {
				return ""
			}
			repoPath = u.Path
		default:
			return ""
		}
	} else if colonIdx := strings.IndexByte(val, ':'); colonIdx > 0 {
		// SCP-like syntax: git@github.com:owner/repo.git or host.example.com:org/repo.git
		left := val[:colonIdx]
		right := val[colonIdx+1:]
		if strings.ContainsRune(left, '/') || right == "" {
			return ""
		}
		// Reject single-character Windows drive prefixes like C:/foo.
		if len(left) == 1 {
			return ""
		}
		repoPath = right
	} else {
		// Bare slug fallback (e.g. owner/repo.git)
		repoPath = val
	}

	// Strip query/fragment if present on non-URL inputs.
	if qIdx := strings.IndexAny(repoPath, "?#"); qIdx >= 0 {
		repoPath = repoPath[:qIdx]
	}
	repoPath = strings.TrimSpace(repoPath)
	repoPath = strings.Trim(repoPath, "/")
	if strings.HasSuffix(strings.ToLower(repoPath), ".git") {
		repoPath = repoPath[:len(repoPath)-4]
		repoPath = strings.TrimRight(repoPath, "/")
	}
	return SanitizeRepoSlug(repoPath)
}

func isDotOrSlashOnly(raw string) bool {
	if raw == "" {
		return true
	}
	trimmedSlashes := strings.TrimRight(raw, `/\`)
	return trimmedSlashes == "" || trimmedSlashes == "." || trimmedSlashes == ".."
}

func isWindowsDriveRoot(raw string) bool {
	return windowsDriveRootRE.MatchString(raw)
}

func isNonWorkspaceRootOrDrive(raw string) bool {
	return isDotOrSlashOnly(raw) || isWindowsDriveRoot(raw)
}

func attributionPathsEqual(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func fallbackRepoSlugFromProjectTag(projectTag string) string {
	trimmed := strings.TrimSpace(projectTag)
	if trimmed == "" {
		return ""
	}
	return SanitizeRepoSlug(strings.ReplaceAll(trimmed, ":", "-"))
}

func sanitizeFallbackFolderName(rawName string) string {
	trimmed := strings.TrimSpace(rawName)
	if trimmed == "" || containsControlChars(trimmed) || trimmed == "." || trimmed == ".." || isWindowsDriveRoot(trimmed) {
		return ""
	}
	normalized := whitespaceRunRE.ReplaceAllString(trimmed, "-")
	normalized = fallbackDisallowedRE.ReplaceAllString(normalized, "")
	normalized = multiDashRE.ReplaceAllString(normalized, "-")
	normalized = strings.Trim(normalized, "-")
	if normalized == "" {
		return ""
	}
	return SanitizeRepoSlug(normalized)
}

func fallbackRepoSlugFromDir(dirPath string) string {
	trimmed := strings.TrimSpace(dirPath)
	if trimmed == "" || containsControlChars(trimmed) || isNonWorkspaceRootOrDrive(trimmed) {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	if cleaned == "" || cleaned == "." || cleaned == ".." || filepath.Dir(cleaned) == cleaned {
		return ""
	}

	slashNorm := strings.TrimRight(trimmed, `/\`)
	if slashNorm == "" {
		slashNorm = "/"
	}
	if slashNorm == "/tmp" || slashNorm == "/private/tmp" {
		return ""
	}

	excluded := []string{"/tmp", "/private/tmp"}
	if homeDir, err := os.UserHomeDir(); err == nil && strings.TrimSpace(homeDir) != "" {
		excluded = append(excluded, filepath.Clean(homeDir))
	}
	if tmpDir := strings.TrimSpace(os.TempDir()); tmpDir != "" {
		excluded = append(excluded, filepath.Clean(tmpDir))
	}
	for _, ex := range excluded {
		if attributionPathsEqual(cleaned, filepath.Clean(ex)) {
			return ""
		}
	}

	return sanitizeFallbackFolderName(filepath.Base(cleaned))
}

func resolveCachedDirAttribution(workDir string) (repoSlug string, projectTag string, gitRoot string, resolvedDir string) {
	dir := strings.TrimSpace(workDir)
	if dir == "" {
		var err error
		dir, err = os.Getwd()
		if err != nil || strings.TrimSpace(dir) == "" {
			return "", "", "", ""
		}
	} else if isNonWorkspaceRootOrDrive(dir) || containsControlChars(dir) {
		return "", "", "", ""
	}
	dir = filepath.Clean(dir)
	if dir == "" || isNonWorkspaceRootOrDrive(dir) || containsControlChars(dir) {
		return "", "", "", ""
	}

	now := attributionNowFn()
	attributionCacheMu.Lock()
	if entry, ok := attributionCache[dir]; ok && now.Before(entry.expiresAt) {
		attributionCacheMu.Unlock()
		return entry.repoSlug, entry.projectTag, entry.gitRoot, dir
	}
	attributionCacheMu.Unlock()

	repo, proj, root := discoverDirAttributionUncached(dir)

	attributionCacheMu.Lock()
	// Bound cache size defensively for long-running daemons.
	if len(attributionCache) > 256 {
		for k, v := range attributionCache {
			if !now.Before(v.expiresAt) {
				delete(attributionCache, k)
			}
		}
		if len(attributionCache) > 256 {
			attributionCache = map[string]cachedDirAttribution{}
		}
	}
	attributionCache[dir] = cachedDirAttribution{
		repoSlug:   repo,
		projectTag: proj,
		gitRoot:    root,
		expiresAt:  now.Add(attributionCacheTTL),
	}
	attributionCacheMu.Unlock()

	return repo, proj, root, dir
}

func discoverDirAttributionUncached(startDir string) (repoSlug string, projectTag string, gitRoot string) {
	cur := filepath.Clean(startDir)
	for depth := 0; depth < maxGitSearchDepth; depth++ {
		if projectTag == "" {
			if tag := readAgyProjectFile(filepath.Join(cur, ".agy-project")); tag != "" {
				projectTag = tag
			}
		}
		if repoSlug == "" {
			if cfgPaths := resolveGitConfigPaths(cur); len(cfgPaths) > 0 {
				if gitRoot == "" {
					gitRoot = cur
				}
				for _, cfgPath := range cfgPaths {
					if rawURL := parseGitOriginURLFromFile(cfgPath); rawURL != "" {
						if slug := ParseGitRemoteSlug(rawURL); slug != "" {
							repoSlug = slug
							break
						}
					}
				}
				// Stop searching further above the repository root once .git is found.
				if projectTag != "" {
					break
				}
				// If .agy-project wasn't inside or at repo root, check if repo root has one (already checked above) and stop.
				break
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return repoSlug, projectTag, gitRoot
}

func resolveGitConfigPaths(dir string) []string {
	dotGit := filepath.Join(dir, ".git")
	info, err := os.Stat(dotGit)
	if err != nil {
		return nil
	}
	if info.IsDir() {
		return []string{filepath.Join(dotGit, "config")}
	}
	// Handle git worktrees / submodules where `.git` is a file containing `gitdir: <path>`.
	raw, err := os.ReadFile(dotGit)
	if err != nil || len(raw) > maxProjectFileBytes {
		return nil
	}
	line := strings.TrimSpace(string(raw))
	if !strings.HasPrefix(strings.ToLower(line), "gitdir:") {
		return nil
	}
	gitDir := strings.TrimSpace(line[len("gitdir:"):])
	if gitDir == "" {
		return nil
	}
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Clean(filepath.Join(dir, gitDir))
	}
	paths := []string{filepath.Join(gitDir, "config")}
	// For linked worktrees, remote definitions live in the common git dir referenced by `commondir`.
	if commonRaw, cErr := os.ReadFile(filepath.Join(gitDir, "commondir")); cErr == nil && len(commonRaw) <= maxProjectFileBytes {
		commonRel := strings.TrimSpace(string(commonRaw))
		if commonRel != "" {
			commonDir := commonRel
			if !filepath.IsAbs(commonDir) {
				commonDir = filepath.Clean(filepath.Join(gitDir, commonRel))
			}
			paths = append(paths, filepath.Join(commonDir, "config"))
		}
	}
	return paths
}

func parseGitOriginURLFromFile(configPath string) string {
	info, err := os.Stat(configPath)
	if err != nil || info.IsDir() || info.Size() > maxGitConfigBytes {
		return ""
	}
	f, err := os.Open(configPath)
	if err != nil {
		return ""
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	inOriginSection := false
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if strings.HasPrefix(line, "[") {
			inOriginSection = isGitRemoteOriginHeader(line)
			continue
		}
		if !inOriginSection {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(line[:eq]))
		if key != "url" {
			continue
		}
		val := strings.TrimSpace(line[eq+1:])
		if len(val) >= 2 && ((val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'')) {
			val = strings.TrimSpace(val[1 : len(val)-1])
		}
		if val != "" {
			return val
		}
	}
	return ""
}

func isGitRemoteOriginHeader(line string) bool {
	end := strings.IndexByte(line, ']')
	if end <= 1 {
		return false
	}
	inner := strings.TrimSpace(line[1:end])
	// Standard git config formats:
	//   [remote "origin"]
	//   [remote 'origin']
	//   [remote.origin]
	lower := strings.ToLower(inner)
	if lower == "remote.origin" {
		return true
	}
	if !strings.HasPrefix(lower, "remote") {
		return false
	}
	rest := strings.TrimSpace(inner[len("remote"):])
	if len(rest) >= 2 && ((rest[0] == '"' && rest[len(rest)-1] == '"') || (rest[0] == '\'' && rest[len(rest)-1] == '\'')) {
		return rest[1:len(rest)-1] == "origin"
	}
	return false
}

func readAgyProjectFile(path string) string {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() || info.Size() > maxProjectFileBytes {
		return ""
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	for _, rawLine := range strings.Split(string(raw), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if tag := SanitizeProjectTag(line); tag != "" {
			return tag
		}
		return ""
	}
	return ""
}
