package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	maxUpdateBinaryBytes    = 128 * 1024 * 1024 // 128 MiB safety bound
	maxUpdateSignatureBytes = 16 * 1024         // 16 KiB safety bound
)

// PinnedUpdateSigningPublicKeyB64 is the base64-encoded Ed25519 public key (raw 32-byte key
// or SPKI DER) injected at compile time via:
//
//	-ldflags "-X main.PinnedUpdateSigningPublicKeyB64=..."
//
// (populated from AGY_UPDATE_SIGNING_PUBLIC_KEY_B64 in release workflows).
// When empty or invalid, applying self-updates fails closed and refuses unsigned installs.
var PinnedUpdateSigningPublicKeyB64 = ""

// SetupManifestArtifact describes a downloadable client artifact advertised by /setup/manifest.
type SetupManifestArtifact struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	OS          string `json:"os"`
	Arch        string `json:"arch"`
	Filename    string `json:"filename"`
	Available   bool   `json:"available"`
	SizeBytes   int64  `json:"sizeBytes"`
	SHA256      string `json:"sha256,omitempty"`
	DownloadURL string `json:"downloadUrl,omitempty"`
}

// SetupManifest matches GET /agy-broker/setup/manifest and GET /api/v1/setup/manifest.
type SetupManifest struct {
	GeneratedAt         string                  `json:"generatedAt,omitempty"`
	LatestVersion       string                  `json:"latestVersion"`
	MinSupportedVersion string                  `json:"minSupportedVersion,omitempty"`
	MinClientVersion    string                  `json:"minClientVersion,omitempty"`
	MinimumVersion      string                  `json:"minimumVersion,omitempty"`
	ChecksumsURL          string                  `json:"checksumsUrl,omitempty"`
	ChecksumsSigURL       string                  `json:"checksumsSigUrl,omitempty"`
	ChecksumsSignatureURL string                  `json:"checksumsSignatureUrl,omitempty"`
	SignatureURL          string                  `json:"signatureUrl,omitempty"`
	ChecksumsEd25519URL   string                  `json:"checksumsEd25519Url,omitempty"`
	ChecksumsSignature    string                  `json:"checksumsSignature,omitempty"`
	GatewayURL          string                  `json:"gatewayUrl,omitempty"`
	ControlPlaneURL     string                  `json:"controlPlaneUrl,omitempty"`
	Artifacts           []SetupManifestArtifact `json:"artifacts,omitempty"`
}

// EffectiveMinSupportedVersion returns the configured minimum supported version if present.
func (m *SetupManifest) EffectiveMinSupportedVersion() string {
	if m == nil {
		return ""
	}
	if v := strings.TrimSpace(m.MinSupportedVersion); v != "" {
		return v
	}
	if v := strings.TrimSpace(m.MinClientVersion); v != "" {
		return v
	}
	return strings.TrimSpace(m.MinimumVersion)
}

type parsedSemver struct {
	major      int
	minor      int
	patch      int
	prerelease []string
	valid      bool
}

func parseSemver(raw string) parsedSemver {
	s := strings.TrimSpace(raw)
	if s == "" {
		return parsedSemver{}
	}
	if strings.HasPrefix(s, "v") || strings.HasPrefix(s, "V") {
		s = s[1:]
	}
	// Strip SemVer 2.0.0 build metadata (+...)
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	var prerelease []string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		preStr := strings.TrimSpace(s[idx+1:])
		s = s[:idx]
		if preStr != "" {
			prerelease = strings.Split(preStr, ".")
		}
	}
	parts := strings.Split(s, ".")
	if len(parts) == 0 || len(parts) > 3 {
		return parsedSemver{}
	}
	nums := [3]int{}
	for i, p := range parts {
		if p == "" {
			return parsedSemver{}
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return parsedSemver{}
		}
		nums[i] = n
	}
	return parsedSemver{
		major:      nums[0],
		minor:      nums[1],
		patch:      nums[2],
		prerelease: prerelease,
		valid:      true,
	}
}

// compareSemver compares two semantic version strings (e.g. "1.1.0", "v1.2.0-rc.1").
// Returns -1 if a < b, 0 if a == b, and +1 if a > b.
func compareSemver(a, b string) int {
	pa := parseSemver(a)
	pb := parseSemver(b)
	if !pa.valid || !pb.valid {
		na := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(a), "v"), "V")
		nb := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(b), "v"), "V")
		switch {
		case na < nb:
			return -1
		case na > nb:
			return 1
		default:
			return 0
		}
	}
	if pa.major != pb.major {
		if pa.major < pb.major {
			return -1
		}
		return 1
	}
	if pa.minor != pb.minor {
		if pa.minor < pb.minor {
			return -1
		}
		return 1
	}
	if pa.patch != pb.patch {
		if pa.patch < pb.patch {
			return -1
		}
		return 1
	}

	// Per SemVer 2.0.0: a normal release has higher precedence than a pre-release.
	if len(pa.prerelease) == 0 && len(pb.prerelease) == 0 {
		return 0
	}
	if len(pa.prerelease) == 0 {
		return 1
	}
	if len(pb.prerelease) == 0 {
		return -1
	}
	maxLen := len(pa.prerelease)
	if len(pb.prerelease) > maxLen {
		maxLen = len(pb.prerelease)
	}
	for i := 0; i < maxLen; i++ {
		if i >= len(pa.prerelease) {
			return -1
		}
		if i >= len(pb.prerelease) {
			return 1
		}
		ia, ib := pa.prerelease[i], pb.prerelease[i]
		if ia == ib {
			continue
		}
		na, errA := strconv.Atoi(ia)
		nb, errB := strconv.Atoi(ib)
		switch {
		case errA == nil && errB == nil:
			if na < nb {
				return -1
			}
			return 1
		case errA == nil && errB != nil:
			// Numeric identifiers always have lower precedence than non-numeric identifiers.
			return -1
		case errA != nil && errB == nil:
			return 1
		default:
			if ia < ib {
				return -1
			}
			return 1
		}
	}
	return 0
}

// ExpectedBinaryFilename returns the canonical release artifact filename for goos/goarch.
func ExpectedBinaryFilename(goos, goarch string) (string, error) {
	key := strings.ToLower(strings.TrimSpace(goos)) + ":" + strings.ToLower(strings.TrimSpace(goarch))
	switch key {
	case "darwin:arm64":
		return "agy-connect-darwin-arm64", nil
	case "darwin:amd64":
		return "agy-connect-darwin-amd64", nil
	case "linux:amd64":
		return "agy-connect-linux-amd64", nil
	case "linux:arm64":
		return "agy-connect-linux-arm64", nil
	case "windows:amd64":
		return "agy-connect-windows-amd64.exe", nil
	case "windows:arm64":
		return "agy-connect-windows-arm64.exe", nil
	default:
		return "", fmt.Errorf("unsupported platform %s/%s for self-update", goos, goarch)
	}
}

// ParseChecksumsText parses standard sha256sum / shasum -a 256 text files into filename -> lowercase hex sha256.
func ParseChecksumsText(raw string) map[string]string {
	out := map[string]string{}
	scanner := bufio.NewScanner(strings.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		digest := strings.ToLower(strings.TrimSpace(fields[0]))
		if !isValidSHA256Hex(digest) {
			continue
		}
		fname := strings.TrimSpace(strings.TrimPrefix(fields[1], "*"))
		fname = strings.TrimPrefix(fname, "./")
		if fname == "" {
			continue
		}
		out[fname] = digest
		base := filepath.Base(fname)
		if base != "" && base != "." && base != "/" {
			if _, exists := out[base]; !exists {
				out[base] = digest
			}
		}
	}
	return out
}

func isValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func parsePinnedEd25519PublicKey(rawB64 string) (ed25519.PublicKey, error) {
	cleaned := strings.TrimSpace(rawB64)
	if cleaned == "" {
		return nil, errors.New("no pinned Ed25519 update signing public key configured (PinnedUpdateSigningPublicKeyB64 / AGY_UPDATE_SIGNING_PUBLIC_KEY_B64 is empty; refusing unsigned install)")
	}
	var (
		decoded []byte
		err     error
	)
	for _, enc := range []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	} {
		if decoded, err = enc.DecodeString(cleaned); err == nil {
			break
		}
	}
	if err != nil {
		return nil, fmt.Errorf("invalid base64 in pinned Ed25519 update signing public key: %w", err)
	}
	if len(decoded) == ed25519.PublicKeySize {
		return ed25519.PublicKey(decoded), nil
	}
	if parsed, pErr := x509.ParsePKIXPublicKey(decoded); pErr == nil {
		if pub, ok := parsed.(ed25519.PublicKey); ok && len(pub) == ed25519.PublicKeySize {
			return pub, nil
		}
	}
	return nil, fmt.Errorf("pinned Ed25519 update signing public key has invalid length %d (expected 32 raw bytes or SPKI DER)", len(decoded))
}

func decodeEd25519Signature(raw []byte) ([]byte, error) {
	if len(raw) == ed25519.SignatureSize {
		return append([]byte(nil), raw...), nil
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil, errors.New("empty signature")
	}
	for _, enc := range []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	} {
		if decoded, err := enc.DecodeString(trimmed); err == nil && len(decoded) == ed25519.SignatureSize {
			return decoded, nil
		}
	}
	return nil, fmt.Errorf("invalid Ed25519 signature encoding/length (%d bytes)", len(raw))
}

func validateUpdateEndpointURL(fieldName, rawURL string, policy *effectiveHostPolicy, allowInsecureLocalhost bool, sameHostAs string) (string, error) {
	if policy != nil && policy.RequirePinned && len(policy.Patterns) == 0 {
		return "", fmt.Errorf("%s URL %q rejected: pinned broker host policy allows zero hosts", fieldName, rawURL)
	}
	var patterns []string
	if policy != nil && policy.RequirePinned {
		patterns = policy.Patterns
	}
	normalized, host, err := validateEnrollEndpointURL(fieldName, rawURL, patterns, allowInsecureLocalhost)
	if err != nil {
		return "", err
	}
	// When no explicit/managed pin list exists, require manifest-referenced artifacts, checksums,
	// and detached signatures to stay on the same host as the manifest itself.
	if (policy == nil || !policy.RequirePinned) && strings.TrimSpace(sameHostAs) != "" {
		wantHost := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(sameHostAs), "."))
		if host != wantHost {
			return "", fmt.Errorf("%s host %q differs from manifest host %q (refusing cross-origin update URL)", fieldName, host, wantHost)
		}
	}
	return normalized, nil
}

func buildManifestCandidateURLs(rawBase string) ([]string, error) {
	cleaned := strings.TrimRight(strings.TrimSpace(rawBase), "/")
	if cleaned == "" {
		return nil, errors.New("gateway URL is required")
	}
	u, err := url.Parse(cleaned)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("invalid gateway URL %q: must be https://...", rawBase)
	}

	lowerPath := strings.ToLower(u.Path)
	switch {
	case strings.HasSuffix(lowerPath, "/setup/manifest"):
		return []string{cleaned}, nil
	case strings.HasSuffix(lowerPath, "/agy-broker"):
		return []string{cleaned + "/setup/manifest"}, nil
	case strings.HasSuffix(lowerPath, "/api/v1/broker"):
		originBase := strings.TrimSuffix(cleaned, "/broker")
		return []string{originBase + "/setup/manifest"}, nil
	default:
		return []string{
			cleaned + "/agy-broker/setup/manifest",
			cleaned + "/api/v1/setup/manifest",
		}, nil
	}
}

func resolveRelativeOrAbsoluteURL(baseURL, candidate string) (string, error) {
	cand := strings.TrimSpace(candidate)
	if cand == "" {
		return "", errors.New("empty URL")
	}
	bu, err := url.Parse(baseURL)
	if err != nil {
		return "", err
	}
	cu, err := url.Parse(cand)
	if err != nil {
		return "", err
	}
	resolved := bu.ResolveReference(cu)
	if resolved.Scheme != "https" && resolved.Scheme != "http" {
		return "", fmt.Errorf("unsupported URL scheme %q", resolved.Scheme)
	}
	// Never downgrade an https:// manifest to a plaintext http:// artifact download.
	if strings.EqualFold(bu.Scheme, "https") && !strings.EqualFold(resolved.Scheme, "https") {
		return "", fmt.Errorf("refusing insecure HTTP download URL %q from HTTPS manifest", resolved.String())
	}
	return resolved.String(), nil
}

func fetchSetupManifest(ctx context.Context, client *http.Client, gatewayOrBaseURL string) (*SetupManifest, string, error) {
	return fetchSetupManifestValidated(ctx, client, gatewayOrBaseURL, nil, false)
}

func fetchSetupManifestValidated(ctx context.Context, client *http.Client, gatewayOrBaseURL string, policy *effectiveHostPolicy, allowInsecureLocalhost bool) (*SetupManifest, string, error) {
	if _, err := validateUpdateEndpointURL("update", gatewayOrBaseURL, policy, allowInsecureLocalhost, ""); err != nil {
		return nil, "", err
	}
	candidates, err := buildManifestCandidateURLs(gatewayOrBaseURL)
	if err != nil {
		return nil, "", err
	}
	var lastErr error
	for idx, endpoint := range candidates {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if reqErr != nil {
			lastErr = reqErr
			continue
		}
		req.Header.Set("Accept", "application/json")
		req.Header.Set("X-AGY-Client-Version", Version)

		resp, doErr := client.Do(req)
		if doErr != nil {
			lastErr = doErr
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}
		if resp.StatusCode == http.StatusNotFound && idx < len(candidates)-1 {
			lastErr = fmt.Errorf("HTTP 404 from %s", endpoint)
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			lastErr = fmt.Errorf("HTTP %d from %s: %s", resp.StatusCode, endpoint, strings.TrimSpace(string(body)))
			continue
		}
		var manifest SetupManifest
		if unmarshalErr := json.Unmarshal(body, &manifest); unmarshalErr != nil {
			return nil, "", fmt.Errorf("parse manifest JSON from %s: %w", endpoint, unmarshalErr)
		}
		return &manifest, endpoint, nil
	}
	if lastErr == nil {
		lastErr = errors.New("unable to fetch setup manifest")
	}
	return nil, "", lastErr
}

func fetchChecksumsMap(ctx context.Context, client *http.Client, manifestURL string, manifest *SetupManifest) (map[string]string, string, error) {
	parsed, _, endpoint, err := fetchChecksumsRawAndMap(ctx, client, manifestURL, manifest, nil, false, "")
	return parsed, endpoint, err
}

func fetchChecksumsRawAndMap(
	ctx context.Context,
	client *http.Client,
	manifestURL string,
	manifest *SetupManifest,
	policy *effectiveHostPolicy,
	allowInsecureLocalhost bool,
	manifestHost string,
) (map[string]string, []byte, string, error) {
	var candidates []string
	if manifest != nil && strings.TrimSpace(manifest.ChecksumsURL) != "" {
		resolved, err := resolveRelativeOrAbsoluteURL(manifestURL, manifest.ChecksumsURL)
		if err != nil {
			return nil, nil, "", fmt.Errorf("invalid checksumsUrl in manifest: %w", err)
		}
		if _, err := validateUpdateEndpointURL("checksums", resolved, policy, allowInsecureLocalhost, manifestHost); err != nil {
			return nil, nil, "", fmt.Errorf("invalid checksumsUrl in manifest: %w", err)
		}
		candidates = append(candidates, resolved)
	}
	if strings.HasSuffix(manifestURL, "/manifest") {
		derived := strings.TrimSuffix(manifestURL, "/manifest") + "/checksums.txt"
		candidates = appendUniqueString(candidates, derived)
	}
	if u, err := url.Parse(manifestURL); err == nil && u.Scheme != "" && u.Host != "" {
		rootChecksums := fmt.Sprintf("%s://%s/checksums.txt", u.Scheme, u.Host)
		candidates = appendUniqueString(candidates, rootChecksums)
	}

	var lastErr error
	for idx, endpoint := range candidates {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if reqErr != nil {
			lastErr = reqErr
			continue
		}
		req.Header.Set("Accept", "text/plain")
		req.Header.Set("X-AGY-Client-Version", Version)

		resp, doErr := client.Do(req)
		if doErr != nil {
			lastErr = doErr
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}
		if resp.StatusCode == http.StatusNotFound && idx < len(candidates)-1 {
			lastErr = fmt.Errorf("HTTP 404 from %s", endpoint)
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			lastErr = fmt.Errorf("HTTP %d from %s: %s", resp.StatusCode, endpoint, strings.TrimSpace(string(body)))
			continue
		}
		parsed := ParseChecksumsText(string(body))
		if len(parsed) == 0 {
			return nil, nil, "", fmt.Errorf("checksums file at %s contained zero valid SHA-256 entries (failing closed)", endpoint)
		}
		return parsed, body, endpoint, nil
	}
	if lastErr == nil {
		lastErr = errors.New("unable to download checksums.txt")
	}
	return nil, nil, "", fmt.Errorf("fetch checksums.txt failed (failing closed): %w", lastErr)
}

func verifyChecksumsEd25519Signature(
	ctx context.Context,
	client *http.Client,
	manifestURL string,
	manifest *SetupManifest,
	checksumsURL string,
	rawChecksums []byte,
	pubKey ed25519.PublicKey,
	policy *effectiveHostPolicy,
	allowInsecureLocalhost bool,
	manifestHost string,
) (string, error) {
	var candidates []string
	if manifest != nil {
		for _, rawField := range []string{
			manifest.ChecksumsEd25519URL,
			manifest.ChecksumsSigURL,
			manifest.ChecksumsSignatureURL,
			manifest.SignatureURL,
		} {
			if strings.TrimSpace(rawField) == "" {
				continue
			}
			resolved, err := resolveRelativeOrAbsoluteURL(manifestURL, rawField)
			if err != nil {
				return "", fmt.Errorf("invalid checksums signature URL in manifest: %w", err)
			}
			if _, err := validateUpdateEndpointURL("checksumsSignature", resolved, policy, allowInsecureLocalhost, manifestHost); err != nil {
				return "", fmt.Errorf("invalid checksums signature URL in manifest: %w", err)
			}
			candidates = appendUniqueString(candidates, resolved)
		}
	}
	candidates = appendUniqueString(candidates, checksumsURL+".ed25519")
	candidates = appendUniqueString(candidates, checksumsURL+".sig")
	if strings.HasSuffix(checksumsURL, "/checksums.txt") {
		base := strings.TrimSuffix(checksumsURL, "/checksums.txt")
		candidates = appendUniqueString(candidates, base+"/SHA256SUMS.ed25519")
		candidates = appendUniqueString(candidates, base+"/SHA256SUMS.sig")
	}

	var lastErr error
	for _, endpoint := range candidates {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if reqErr != nil {
			lastErr = reqErr
			continue
		}
		req.Header.Set("Accept", "application/octet-stream, text/plain")
		req.Header.Set("X-AGY-Client-Version", Version)
		resp, doErr := client.Do(req)
		if doErr != nil {
			lastErr = doErr
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxUpdateSignatureBytes+1))
		resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}
		if resp.StatusCode == http.StatusNotFound {
			lastErr = fmt.Errorf("HTTP 404 from %s", endpoint)
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			lastErr = fmt.Errorf("HTTP %d from %s", resp.StatusCode, endpoint)
			continue
		}
		if len(body) > maxUpdateSignatureBytes {
			lastErr = fmt.Errorf("signature from %s exceeds maximum size", endpoint)
			continue
		}
		sigBytes, decErr := decodeEd25519Signature(body)
		if decErr != nil {
			lastErr = fmt.Errorf("%s: %w", endpoint, decErr)
			continue
		}
		if ed25519.Verify(pubKey, rawChecksums, sigBytes) {
			return endpoint, nil
		}
		lastErr = fmt.Errorf("Ed25519 signature verification failed for %s", endpoint)
	}

	if manifest != nil && strings.TrimSpace(manifest.ChecksumsSignature) != "" {
		sigBytes, decErr := decodeEd25519Signature([]byte(strings.TrimSpace(manifest.ChecksumsSignature)))
		if decErr == nil && ed25519.Verify(pubKey, rawChecksums, sigBytes) {
			return manifestURL + "#checksumsSignature", nil
		}
		return "", errors.New("inline manifest Ed25519 signature verification failed (failing closed)")
	}
	if lastErr == nil {
		lastErr = errors.New("no detached Ed25519 signature found")
	}
	return "", fmt.Errorf("Ed25519 signature verification failed (failing closed): %w", lastErr)
}

func resolveBinaryDownloadTarget(manifestURL string, manifest *SetupManifest, goos, goarch string) (filename, downloadURL, manifestSHA string, err error) {
	filename, err = ExpectedBinaryFilename(goos, goarch)
	if err != nil {
		return "", "", "", err
	}

	normOS := strings.ToLower(strings.TrimSpace(goos))
	if normOS == "darwin" {
		normOS = "macos"
	}
	normArch := strings.ToLower(strings.TrimSpace(goarch))

	if manifest != nil {
		for _, art := range manifest.Artifacts {
			if strings.EqualFold(art.Filename, filename) ||
				(strings.EqualFold(art.Kind, "binary") &&
					(strings.EqualFold(art.OS, normOS) || strings.EqualFold(art.OS, goos)) &&
					strings.EqualFold(art.Arch, normArch)) {
				manifestSHA = strings.ToLower(strings.TrimSpace(art.SHA256))
				if strings.TrimSpace(art.DownloadURL) != "" {
					resolved, rErr := resolveRelativeOrAbsoluteURL(manifestURL, art.DownloadURL)
					if rErr != nil {
						return "", "", "", fmt.Errorf("invalid artifact downloadUrl: %w", rErr)
					}
					return filename, resolved, manifestSHA, nil
				}
				break
			}
		}
	}

	setupBase := strings.TrimSuffix(manifestURL, "/manifest")
	fallbackURL := fmt.Sprintf("%s/binary/%s/%s", strings.TrimRight(setupBase, "/"), strings.ToLower(goos), strings.ToLower(goarch))
	return filename, fallbackURL, manifestSHA, nil
}

// verifySHA256FailClosed verifies computed hex digest against expected hex digest in constant time.
func verifySHA256FailClosed(data []byte, expectedHex string) (string, error) {
	expected := strings.ToLower(strings.TrimSpace(expectedHex))
	if !isValidSHA256Hex(expected) {
		return "", errors.New("expected SHA-256 digest is missing or malformed (failing closed)")
	}
	sum := sha256.Sum256(data)
	actual := hex.EncodeToString(sum[:])
	if subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) != 1 {
		return actual, fmt.Errorf("SHA-256 verification failed (failing closed): expected %s, got %s", expected, actual)
	}
	return actual, nil
}

// atomicReplaceBinary writes newBytes to a sibling temp file with executable permissions
// and atomically replaces targetPath (with safe .old swap on Windows).
func atomicReplaceBinary(targetPath string, newBytes []byte) error {
	if strings.TrimSpace(targetPath) == "" {
		return errors.New("target executable path is empty")
	}
	if len(newBytes) == 0 {
		return errors.New("refusing to replace binary with empty payload")
	}

	resolvedPath := targetPath
	if eval, err := filepath.EvalSymlinks(targetPath); err == nil && eval != "" {
		resolvedPath = eval
	}

	mode := os.FileMode(0o755)
	if info, err := os.Stat(resolvedPath); err == nil && info.Mode().Perm() != 0 {
		mode = info.Mode().Perm() | 0o700
	}

	dir := filepath.Dir(resolvedPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		if errors.Is(err, os.ErrPermission) {
			return formatUnwritableUpdatePathError(resolvedPath, err)
		}
		return fmt.Errorf("ensure binary directory %s: %w", dir, err)
	}

	tmpFile, err := os.CreateTemp(dir, ".agy-connect-update-*")
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			return formatUnwritableUpdatePathError(resolvedPath, err)
		}
		return fmt.Errorf("create temp update file in %s: %w", dir, err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmpFile.Chmod(mode); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("chmod temp update binary: %w", err)
	}
	if _, err := tmpFile.Write(newBytes); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("write temp update binary: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("sync temp update binary: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close temp update binary: %w", err)
	}

	if runtime.GOOS == "windows" {
		backupPath := resolvedPath + ".old"
		_ = os.Remove(backupPath)
		if _, statErr := os.Stat(resolvedPath); statErr == nil {
			if err := os.Rename(resolvedPath, backupPath); err != nil {
				return fmt.Errorf("move active Windows binary aside: %w", err)
			}
			if err := os.Rename(tmpPath, resolvedPath); err != nil {
				_ = os.Rename(backupPath, resolvedPath)
				return fmt.Errorf("install updated Windows binary: %w", err)
			}
			cleanupTmp = false
			return nil
		}
	}

	if err := os.Rename(tmpPath, resolvedPath); err != nil {
		if errors.Is(err, os.ErrPermission) {
			return formatUnwritableUpdatePathError(resolvedPath, err)
		}
		return fmt.Errorf("atomically replace %s: %w", resolvedPath, err)
	}
	cleanupTmp = false
	_ = os.Chmod(resolvedPath, mode)
	return nil
}

func formatUnwritableUpdatePathError(targetPath string, cause error) error {
	hint := "Re-run with elevated permissions (e.g. `sudo agy-connect update`) or upgrade through your system package manager (brew/apt/dnf/MDM)."
	lower := strings.ToLower(targetPath)
	switch {
	case runtime.GOOS == "windows":
		hint = "Re-run PowerShell as Administrator or upgrade via Winget (`winget upgrade Antigravity.AgyConnect`), MSI, or Intune."
	case strings.Contains(lower, "homebrew") || strings.Contains(lower, "/cellar/"):
		hint = "This binary is managed by Homebrew — upgrade with `brew upgrade agy-connect` (or re-run with `sudo`)."
	case strings.HasPrefix(lower, "/usr/bin/"):
		hint = "This binary is managed by a system package — upgrade via apt/dnf/rpm or re-run with `sudo agy-connect update`."
	case strings.HasPrefix(lower, "/applications/"):
		hint = "This app bundle is installed in /Applications — upgrade with the latest .pkg installer or re-run with `sudo agy-connect update`."
	}
	return fmt.Errorf("cannot overwrite %s (permission denied: %w). %s", targetPath, cause, hint)
}

// cleanupStaleUpdateBinary removes a leftover "<exe>.old" binary created during a prior Windows self-update.
func cleanupStaleUpdateBinary(exePath string) {
	trimmed := strings.TrimSpace(exePath)
	if trimmed == "" {
		return
	}
	oldPath := trimmed + ".old"
	if info, err := os.Lstat(oldPath); err == nil && info.Mode().IsRegular() {
		_ = os.Remove(oldPath)
	}
	if resolved, err := filepath.EvalSymlinks(trimmed); err == nil && resolved != "" && resolved != trimmed {
		resolvedOld := resolved + ".old"
		if info, err := os.Lstat(resolvedOld); err == nil && info.Mode().IsRegular() {
			_ = os.Remove(resolvedOld)
		}
	}
}

func cleanupStaleWindowsUpdateBinary() {
	if runtime.GOOS != "windows" {
		return
	}
	if exe, err := os.Executable(); err == nil {
		cleanupStaleUpdateBinary(exe)
	}
}

// restartManagedUserService restarts an installed LaunchAgent / systemd user unit / Windows Scheduled Task
// after a successful self-update so the running local proxy immediately uses the new binary.
// When invoked under sudo (UID 0), it targets SUDO_USER's UID/home rather than UID 0.
func restartManagedUserService(homeDir string) (restarted bool, note string) {
	return restartManagedUserServiceForOS(runtime.GOOS, homeDir)
}

func restartManagedUserServiceForOS(goos, homeDir string) (restarted bool, note string) {
	targetUID, targetUser, resolvedHome, unresolvedRoot := resolveServiceTargetUser(homeDir)
	homeDir = resolvedHome
	if strings.TrimSpace(homeDir) == "" {
		if h, err := os.UserHomeDir(); err == nil {
			homeDir = h
		}
	}
	switch goos {
	case "darwin":
		if unresolvedRoot {
			return false, "running as root without SUDO_USER; restart the user's LaunchAgent manually with `launchctl kickstart -k gui/<uid>/" + macOSLaunchAgentLabel + "`"
		}
		userPlist := macOSLaunchAgentPath(homeDir)
		hasUser := systemFileExists(userPlist)
		hasMDM := systemFileExists(systemMacOSLaunchAgentPath)
		if !hasUser && !hasMDM {
			return false, ""
		}
		target := fmt.Sprintf("gui/%d/%s", targetUID, macOSLaunchAgentLabel)
		if out, err := serviceRunCmd("launchctl", "kickstart", "-k", target); err != nil {
			return false, fmt.Sprintf("LaunchAgent restart failed (%s); restart manually with `launchctl kickstart -k %s`", cmdErrDetail(err, out), target)
		}
		return true, "restarted macOS LaunchAgent (" + macOSLaunchAgentLabel + ")"

	case "linux":
		if unresolvedRoot {
			return false, "running as root without SUDO_USER; restart the user's service manually with `systemctl --user restart " + linuxSystemdUnitName + "`"
		}
		userUnit := linuxSystemdUnitPath(homeDir)
		if !systemFileExists(userUnit) && !systemFileExists(systemLinuxSystemdUnitPath) {
			return false, ""
		}
		if _, err := serviceLookPath("systemctl"); err != nil {
			return false, "systemctl not found; restart `agy-connect serve` manually"
		}
		var out []byte
		var err error
		if serviceGetUID() == 0 && targetUser != "" && targetUID > 0 {
			runtimeDir := fmt.Sprintf("XDG_RUNTIME_DIR=/run/user/%d", targetUID)
			if _, ruErr := serviceLookPath("runuser"); ruErr == nil {
				out, err = serviceRunCmd("runuser", "-u", targetUser, "--", "env", runtimeDir, "systemctl", "--user", "restart", linuxSystemdUnitName)
			} else {
				out, err = serviceRunCmd("sudo", "-u", targetUser, "env", runtimeDir, "systemctl", "--user", "restart", linuxSystemdUnitName)
			}
		} else {
			out, err = serviceRunCmd("systemctl", "--user", "restart", linuxSystemdUnitName)
		}
		if err != nil {
			return false, fmt.Sprintf("systemd user service restart skipped (%s); restart `agy-connect serve` manually", cmdErrDetail(err, out))
		}
		return true, "restarted systemd user service (" + linuxSystemdUnitName + ")"

	case "windows":
		if !windowsScheduledTaskExists() {
			return false, ""
		}
		_, _ = serviceRunCmd("schtasks", "/End", "/TN", windowsTaskName)
		if out, err := serviceRunCmd("schtasks", "/Run", "/TN", windowsTaskName); err != nil {
			return false, fmt.Sprintf("Scheduled Task restart skipped (%s); restart task %s manually", cmdErrDetail(err, out), windowsTaskName)
		}
		return true, "restarted Windows Scheduled Task (" + windowsTaskName + ")"
	}
	return false, ""
}

// UpdateOptions configures RunSelfUpdate for CLI execution and deterministic unit tests.
type UpdateOptions struct {
	GatewayURL                string
	CheckOnly                 bool
	Force                     bool
	CurrentVersion            string
	GOOS                      string
	GOARCH                    string
	ExecutablePath            string
	HomeDir                   string
	RestartService            bool
	RestartServiceFn          func(homeDir string) (bool, string)
	HTTPClient                *http.Client
	Stdout                    io.Writer
	UpdateSigningPublicKeyB64 string
	PinnedHostsCSV            string
	AllowInsecureLocalhost    bool
	ManagedSettingsPaths      []string
}

// UpdateResult summarizes the outcome of a version check or signed self-update.
type UpdateResult struct {
	CurrentVersion         string `json:"currentVersion"`
	LatestVersion          string `json:"latestVersion"`
	MinSupportedVersion    string `json:"minSupportedVersion,omitempty"`
	UpdateAvailable        bool   `json:"updateAvailable"`
	BelowMinimum           bool   `json:"belowMinimum"`
	ServerBehindMinVersion bool   `json:"serverBehindMinVersion,omitempty"`
	SignatureVerified      bool   `json:"signatureVerified,omitempty"`
	Updated                bool   `json:"updated"`
	ServiceRestarted       bool   `json:"serviceRestarted,omitempty"`
	ServiceRestartNote     string `json:"serviceRestartNote,omitempty"`
	ManifestURL            string `json:"manifestUrl"`
	ChecksumsURL           string `json:"checksumsUrl,omitempty"`
	ChecksumsSigURL        string `json:"checksumsSigUrl,omitempty"`
	DownloadURL            string `json:"downloadUrl,omitempty"`
	BinaryFilename         string `json:"binaryFilename,omitempty"`
	SHA256                 string `json:"sha256,omitempty"`
	TargetPath             string `json:"targetPath,omitempty"`
}

// RunSelfUpdate queries /setup/manifest and checksums.txt, evaluates SemVer status, and
// (when CheckOnly is false) verifies the detached Ed25519 signature over checksums.txt,
// downloads, SHA-256 verifies (fail-closed), and atomically replaces the binary.
func RunSelfUpdate(ctx context.Context, opts UpdateOptions) (*UpdateResult, error) {
	curVer := strings.TrimSpace(opts.CurrentVersion)
	if curVer == "" {
		curVer = Version
	}
	goos := strings.TrimSpace(opts.GOOS)
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := strings.TrimSpace(opts.GOARCH)
	if goarch == "" {
		goarch = runtime.GOARCH
	}

	policy, err := loadEffectiveHostPolicy(opts.PinnedHostsCSV, nil, opts.ManagedSettingsPaths)
	if err != nil {
		return nil, fmt.Errorf("load managed update host policy: %w", err)
	}

	client := opts.HTTPClient
	if client == nil {
		client = newUpstreamHTTPClient()
		client.Timeout = 60 * time.Second
	}

	manifest, manifestURL, err := fetchSetupManifestValidated(ctx, client, opts.GatewayURL, policy, opts.AllowInsecureLocalhost)
	if err != nil {
		return nil, fmt.Errorf("check for updates: %w", err)
	}
	manifestHost := ""
	if mu, pErr := url.Parse(manifestURL); pErr == nil {
		manifestHost = strings.ToLower(strings.TrimSuffix(mu.Hostname(), "."))
	}

	latestVer := strings.TrimSpace(manifest.LatestVersion)
	minVer := manifest.EffectiveMinSupportedVersion()
	updateAvail := latestVer != "" && compareSemver(curVer, latestVer) < 0
	belowMin := minVer != "" && compareSemver(curVer, minVer) < 0
	serverBehindMin := belowMin && (latestVer == "" || compareSemver(latestVer, minVer) < 0 || compareSemver(latestVer, curVer) <= 0)

	res := &UpdateResult{
		CurrentVersion:         curVer,
		LatestVersion:          latestVer,
		MinSupportedVersion:    minVer,
		UpdateAvailable:        updateAvail && !serverBehindMin,
		BelowMinimum:           belowMin,
		ServerBehindMinVersion: serverBehindMin,
		ManifestURL:            manifestURL,
	}

	if opts.CheckOnly {
		return res, nil
	}
	if serverBehindMin && !opts.Force {
		return res, fmt.Errorf("server latestVersion (%q) is behind required minimum version (%s) or not newer than current (%s); refusing downgrade", latestVer, minVer, curVer)
	}
	if !updateAvail && !opts.Force {
		return res, nil
	}

	pubKeyB64 := strings.TrimSpace(opts.UpdateSigningPublicKeyB64)
	if pubKeyB64 == "" {
		pubKeyB64 = strings.TrimSpace(PinnedUpdateSigningPublicKeyB64)
	}
	pubKey, err := parsePinnedEd25519PublicKey(pubKeyB64)
	if err != nil {
		return res, err
	}

	checksums, rawChecksums, checksumsURL, err := fetchChecksumsRawAndMap(ctx, client, manifestURL, manifest, policy, opts.AllowInsecureLocalhost, manifestHost)
	if err != nil {
		return res, err
	}
	res.ChecksumsURL = checksumsURL

	sigURL, err := verifyChecksumsEd25519Signature(ctx, client, manifestURL, manifest, checksumsURL, rawChecksums, pubKey, policy, opts.AllowInsecureLocalhost, manifestHost)
	if err != nil {
		return res, err
	}
	res.SignatureVerified = true
	res.ChecksumsSigURL = sigURL

	binFilename, downloadURL, manifestSHA, err := resolveBinaryDownloadTarget(manifestURL, manifest, goos, goarch)
	if err != nil {
		return res, err
	}
	if _, err := validateUpdateEndpointURL("download", downloadURL, policy, opts.AllowInsecureLocalhost, manifestHost); err != nil {
		return res, fmt.Errorf("invalid artifact downloadUrl: %w", err)
	}
	res.BinaryFilename = binFilename
	res.DownloadURL = downloadURL

	expectedSHA, ok := checksums[binFilename]
	if !ok || !isValidSHA256Hex(expectedSHA) {
		return res, fmt.Errorf("no valid SHA-256 entry for %q in %s (failing closed)", binFilename, checksumsURL)
	}
	if manifestSHA != "" && isValidSHA256Hex(manifestSHA) &&
		subtle.ConstantTimeCompare([]byte(manifestSHA), []byte(expectedSHA)) != 1 {
		return res, fmt.Errorf("manifest SHA-256 disagrees with checksums.txt for %q (failing closed)", binFilename)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, downloadURL, nil)
	if err != nil {
		return res, fmt.Errorf("create binary download request: %w", err)
	}
	req.Header.Set("X-AGY-Client-Version", curVer)

	resp, err := client.Do(req)
	if err != nil {
		return res, fmt.Errorf("download %s: %w", downloadURL, err)
	}
	binBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, maxUpdateBinaryBytes+1))
	resp.Body.Close()
	if readErr != nil {
		return res, fmt.Errorf("read binary download %s: %w", downloadURL, readErr)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return res, fmt.Errorf("download %s returned HTTP %d", downloadURL, resp.StatusCode)
	}
	if int64(len(binBytes)) > maxUpdateBinaryBytes {
		return res, fmt.Errorf("downloaded binary exceeds maximum allowed size (%d bytes)", maxUpdateBinaryBytes)
	}

	verifiedSHA, err := verifySHA256FailClosed(binBytes, expectedSHA)
	if err != nil {
		return res, err
	}
	res.SHA256 = verifiedSHA

	targetPath := strings.TrimSpace(opts.ExecutablePath)
	if targetPath == "" {
		targetPath, err = os.Executable()
		if err != nil {
			return res, fmt.Errorf("resolve current executable path: %w", err)
		}
	}
	res.TargetPath = targetPath

	if err := atomicReplaceBinary(targetPath, binBytes); err != nil {
		return res, err
	}
	res.Updated = true

	if opts.RestartService || opts.RestartServiceFn != nil {
		restartFn := opts.RestartServiceFn
		if restartFn == nil {
			restartFn = restartManagedUserService
		}
		restarted, note := restartFn(opts.HomeDir)
		res.ServiceRestarted = restarted
		res.ServiceRestartNote = note
	}
	return res, nil
}

func cmdUpdate(args []string) error {
	fs := flag.NewFlagSet("update", flag.ContinueOnError)
	checkOnly := fs.Bool("check", false, "Check for available updates without downloading or replacing the binary")
	gatewayFlag := fs.String("gateway", "", "Gateway or Control Plane base URL (defaults to active profile gateway URL)")
	gatewayURLAlias := fs.String("gateway-url", "", "Alias for --gateway")
	force := fs.Bool("force", false, "Re-download and verify the binary even if already on the latest version")
	asJSON := fs.Bool("json", false, "Output update result as JSON")
	allowInsecureLocalhost := fs.Bool("allow-insecure-localhost", false, "Allow http:// URLs strictly for localhost or 127.0.0.1 (testing only)")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	gwURL := strings.TrimSpace(*gatewayFlag)
	if gwURL == "" {
		gwURL = strings.TrimSpace(*gatewayURLAlias)
	}
	if gwURL == "" {
		if store, sErr := DefaultSecretStore(); sErr == nil && store != nil {
			if creds, lErr := store.Load(); lErr == nil && creds != nil {
				switch {
				case strings.TrimSpace(creds.GatewayURL) != "":
					gwURL = strings.TrimSpace(creds.GatewayURL)
				case strings.TrimSpace(creds.ControlPlaneURL) != "":
					gwURL = strings.TrimSpace(creds.ControlPlaneURL)
				case strings.TrimSpace(creds.BrokerURL) != "":
					gwURL = strings.TrimSpace(creds.BrokerURL)
				}
			}
		}
	}
	if gwURL == "" {
		return errors.New("gateway URL is required; pass --gateway <URL> or enroll with `agy-connect login` first")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	res, err := RunSelfUpdate(ctx, UpdateOptions{
		GatewayURL:             gwURL,
		CheckOnly:              *checkOnly,
		Force:                  *force,
		CurrentVersion:         Version,
		RestartService:         true,
		AllowInsecureLocalhost: *allowInsecureLocalhost,
	})
	if err != nil {
		return err
	}

	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(res)
	}

	fmt.Printf("Current version:       %s\n", res.CurrentVersion)
	if res.LatestVersion != "" {
		fmt.Printf("Latest version:        %s\n", res.LatestVersion)
	}
	if res.MinSupportedVersion != "" {
		fmt.Printf("Min supported version: %s\n", res.MinSupportedVersion)
	}
	fmt.Printf("Manifest URL:          %s\n", res.ManifestURL)

	switch {
	case res.Updated:
		fmt.Printf("[OK] Verified Ed25519 signature + SHA-256 (%s) and updated %s to %s\n", res.SHA256[:16]+"...", res.TargetPath, res.LatestVersion)
		if res.ServiceRestarted && res.ServiceRestartNote != "" {
			fmt.Printf("[OK] %s\n", res.ServiceRestartNote)
		} else if res.ServiceRestartNote != "" {
			fmt.Printf("[WARN] %s\n", res.ServiceRestartNote)
		}
	case res.ServerBehindMinVersion:
		fmt.Printf("[WARN] Current version %s is below minimum supported version %s, but server only advertises %s; contact your admin before upgrading.\n",
			res.CurrentVersion, res.MinSupportedVersion, res.LatestVersion)
	case res.BelowMinimum:
		fmt.Printf("[WARN] Current version %s is below minimum supported version %s. Run `agy-connect update --gateway %s` to upgrade.\n",
			res.CurrentVersion, res.MinSupportedVersion, gwURL)
	case res.UpdateAvailable:
		fmt.Printf("[INFO] Update available (%s -> %s). Run `agy-connect update --gateway %s` to install.\n",
			res.CurrentVersion, res.LatestVersion, gwURL)
	default:
		fmt.Printf("[OK] agy-connect %s is already up to date.\n", res.CurrentVersion)
	}
	return nil
}
