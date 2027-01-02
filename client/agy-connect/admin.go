package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	AdminTokenEnvVar        = "AGY_ADMIN_TOKEN"
	AdminURLEnvVar          = "AGY_CONTROL_PLANE_URL"
	adminRequestTimeout     = 60 * time.Second
	maxAdminResponseBytes   = 32 << 20 // 32 MiB
	maxAdminConfigFileBytes = 32 << 20 // 32 MiB
	maxAdminDiffPrintItems  = 50
)

type adminCommandDeps struct {
	HTTPClient *http.Client
	Stdout     io.Writer
	Stderr     io.Writer
	Stdin      io.Reader
	EnvLookup  func(string) string
}

type adminExportOptions struct {
	ControlPlaneURL string
	Token           string
	OutFile         string
}

type adminApplyOptions struct {
	ControlPlaneURL string
	Token           string
	FilePath        string
	DryRun          bool
	Prune           bool
	AsJSON          bool
}

type adminImportDiff struct {
	Creates []string `json:"creates,omitempty"`
	Created []string `json:"created,omitempty"`
	Updates []string `json:"updates,omitempty"`
	Updated []string `json:"updated,omitempty"`
	Prunes  []string `json:"prunes,omitempty"`
	Pruned  []string `json:"pruned,omitempty"`
	Deletes []string `json:"deletes,omitempty"`
	Deleted []string `json:"deleted,omitempty"`
	Removed []string `json:"removed,omitempty"`
}

type adminImportSummary struct {
	OrganizationsUpserted    int  `json:"organizationsUpserted,omitempty"`
	BusinessUnitsUpserted    int  `json:"businessUnitsUpserted,omitempty"`
	TeamsUpserted            int  `json:"teamsUpserted,omitempty"`
	PoliciesUpserted         int  `json:"policiesUpserted,omitempty"`
	ModelsUpserted           int  `json:"modelsUpserted,omitempty"`
	OpsSettingsUpdated       bool `json:"opsSettingsUpdated,omitempty"`
	IdpConfigUpdated         bool `json:"idpConfigUpdated,omitempty"`
	IdpGroupMappingsUpserted int  `json:"idpGroupMappingsUpserted,omitempty"`
	PartnerConfigsUpserted   int  `json:"partnerConfigsUpserted,omitempty"`

	Created                *int `json:"created,omitempty"`
	Updated                *int `json:"updated,omitempty"`
	Pruned                 *int `json:"pruned,omitempty"`
	PrunedCount            *int `json:"prunedCount,omitempty"`
	OrganizationsPruned    int  `json:"organizationsPruned,omitempty"`
	BusinessUnitsPruned    int  `json:"businessUnitsPruned,omitempty"`
	TeamsPruned            int  `json:"teamsPruned,omitempty"`
	PoliciesPruned         int  `json:"policiesPruned,omitempty"`
	ModelsPruned           int  `json:"modelsPruned,omitempty"`
	IdpGroupMappingsPruned int  `json:"idpGroupMappingsPruned,omitempty"`
	PartnerConfigsPruned   int  `json:"partnerConfigsPruned,omitempty"`
}

type adminImportResponse struct {
	DryRun       *bool               `json:"dryRun,omitempty"`
	Prune        *bool               `json:"prune,omitempty"`
	AppliedAt    string              `json:"appliedAt,omitempty"`
	Summary      *adminImportSummary `json:"summary,omitempty"`
	Warnings     []string            `json:"warnings,omitempty"`
	Diff         *adminImportDiff    `json:"diff,omitempty"`
	Created      []string            `json:"created,omitempty"`
	Updated      []string            `json:"updated,omitempty"`
	Pruned       []string            `json:"pruned,omitempty"`
	CreatedCount *int                `json:"createdCount,omitempty"`
	UpdatedCount *int                `json:"updatedCount,omitempty"`
	PrunedCount  *int                `json:"prunedCount,omitempty"`
}

type resolvedImportDiff struct {
	Creates      []string
	Updates      []string
	Prunes       []string
	CreatedCount int
	UpdatedCount int
	PrunedCount  int
}

func cmdAdmin(args []string) error {
	return runAdminCommand(args, adminCommandDeps{})
}

func printAdminUsage(w io.Writer) {
	fmt.Fprint(w, `Usage:
  agy-connect admin export --url <control-plane-url> [--token-file <path|->] [--out <file>]
  agy-connect admin apply  --file <config.json> --url <control-plane-url> [--token-file <path|->] [--dry-run] [--prune] [--json]

Declarative GitOps management for AI Enterprise Gateway Control Plane configuration.

Authentication:
  Set the AGY_ADMIN_TOKEN environment variable (recommended) or pass --token-file <path|->
  (sent as Authorization: Bearer <token>). The legacy --token CLI flag is deprecated because
  process arguments are visible to other users and requires --allow-insecure-cli-token.

Subcommands:
  export   Fetch sanitized declarative config from GET /api/v1/ops/export-config.
  apply    Reconcile declarative config via POST /api/v1/ops/import-config?dryRun=<bool>&prune=<bool>.
`)
}

func runAdminCommand(args []string, deps adminCommandDeps) error {
	stdout := deps.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stderr := deps.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}
	deps.Stdout = stdout
	deps.Stderr = stderr

	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		printAdminUsage(stdout)
		return nil
	}

	switch args[0] {
	case "export":
		return runAdminExportCLI(args[1:], deps)
	case "apply":
		return runAdminApplyCLI(args[1:], deps)
	default:
		printAdminUsage(stderr)
		return fmt.Errorf("unknown admin subcommand %q (expected export or apply)", args[0])
	}
}

func runAdminExportCLI(args []string, deps adminCommandDeps) error {
	fs := flag.NewFlagSet("admin export", flag.ContinueOnError)
	fs.SetOutput(deps.Stderr)
	urlFlag := fs.String("url", "", "Control Plane base URL (e.g. https://ai-portal.example.com; falls back to AGY_CONTROL_PLANE_URL)")
	tokenFlag := fs.String("token", "", "DEPRECATED: Org Admin Bearer PAT on CLI args (requires --allow-insecure-cli-token; prefer AGY_ADMIN_TOKEN or --token-file)")
	tokenFileFlag := fs.String("token-file", "", "Read Org Admin Bearer PAT from a file (or '-' for stdin)")
	allowCLITokenFlag := fs.Bool("allow-insecure-cli-token", false, "Explicitly permit the deprecated --token CLI flag")
	outFlag := fs.String("out", "", "Optional output file path (writes pretty-printed JSON to stdout when omitted or '-')")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected positional arguments for admin export: %s", strings.Join(fs.Args(), " "))
	}

	cliToken, err := readAdminTokenFromCLI(*tokenFlag, *tokenFileFlag, *allowCLITokenFlag, deps.Stdin, deps.Stderr)
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), adminRequestTimeout)
	defer cancel()

	return runAdminExport(ctx, adminExportOptions{
		ControlPlaneURL: *urlFlag,
		Token:           cliToken,
		OutFile:         *outFlag,
	}, deps)
}

func runAdminApplyCLI(args []string, deps adminCommandDeps) error {
	fs := flag.NewFlagSet("admin apply", flag.ContinueOnError)
	fs.SetOutput(deps.Stderr)
	fileFlag := fs.String("file", "", "Path to declarative tenant config JSON file (use '-' for stdin)")
	urlFlag := fs.String("url", "", "Control Plane base URL (e.g. https://ai-portal.example.com; falls back to AGY_CONTROL_PLANE_URL)")
	tokenFlag := fs.String("token", "", "DEPRECATED: Org Admin Bearer PAT on CLI args (requires --allow-insecure-cli-token; prefer AGY_ADMIN_TOKEN or --token-file)")
	tokenFileFlag := fs.String("token-file", "", "Read Org Admin Bearer PAT from a file (or '-' for stdin)")
	allowCLITokenFlag := fs.Bool("allow-insecure-cli-token", false, "Explicitly permit the deprecated --token CLI flag")
	dryRunFlag := fs.Bool("dry-run", false, "Preview declarative diff without mutating Control Plane state")
	pruneFlag := fs.Bool("prune", false, "Prune resources absent from the declarative config file")
	asJSONFlag := fs.Bool("json", false, "Print raw JSON response instead of human-readable summary")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected positional arguments for admin apply: %s", strings.Join(fs.Args(), " "))
	}
	if strings.TrimSpace(*fileFlag) == "-" && strings.TrimSpace(*tokenFileFlag) == "-" {
		return errors.New("cannot read both --file and --token-file from stdin ('-')")
	}

	cliToken, err := readAdminTokenFromCLI(*tokenFlag, *tokenFileFlag, *allowCLITokenFlag, deps.Stdin, deps.Stderr)
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), adminRequestTimeout)
	defer cancel()

	_, err = runAdminApply(ctx, adminApplyOptions{
		ControlPlaneURL: *urlFlag,
		Token:           cliToken,
		FilePath:        *fileFlag,
		DryRun:          *dryRunFlag,
		Prune:           *pruneFlag,
		AsJSON:          *asJSONFlag,
	}, deps)
	return err
}

func runAdminExport(ctx context.Context, opts adminExportOptions, deps adminCommandDeps) error {
	stdout := deps.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	envLookup := deps.EnvLookup
	if envLookup == nil {
		envLookup = os.Getenv
	}

	baseURL, err := resolveAdminBaseURL(opts.ControlPlaneURL, envLookup)
	if err != nil {
		return err
	}
	token, err := resolveAdminToken(opts.Token, envLookup)
	if err != nil {
		return err
	}

	client := deps.HTTPClient
	if client == nil {
		client = newUpstreamHTTPClient()
		client.Timeout = adminRequestTimeout
	}

	endpoint := baseURL + "/api/v1/ops/export-config"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return fmt.Errorf("build export request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-AGY-Client-Version", Version)

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("admin export request failed: %w", err)
	}
	defer resp.Body.Close()

	respBytes, err := readBoundedBody(resp.Body, maxAdminResponseBytes)
	if err != nil {
		return fmt.Errorf("read export response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return formatAdminHTTPError("admin export", resp.StatusCode, resp.Status, respBytes)
	}

	trimmed := bytes.TrimSpace(respBytes)
	if len(trimmed) == 0 || !json.Valid(trimmed) {
		return errors.New("admin export failed: server returned empty or invalid JSON")
	}

	var pretty bytes.Buffer
	if err := json.Indent(&pretty, trimmed, "", "  "); err != nil {
		return fmt.Errorf("format exported JSON: %w", err)
	}
	pretty.WriteByte('\n')

	outPath := strings.TrimSpace(opts.OutFile)
	if outPath == "" || outPath == "-" {
		if _, err := stdout.Write(pretty.Bytes()); err != nil {
			return fmt.Errorf("write export to stdout: %w", err)
		}
		return nil
	}

	if err := writeAdminOutputFileAtomic(outPath, pretty.Bytes(), 0o600); err != nil {
		return fmt.Errorf("write export file %s: %w", outPath, err)
	}
	fmt.Fprintf(stdout, "[OK] Exported tenant configuration to %s (%d bytes)\n", outPath, pretty.Len())
	return nil
}

func runAdminApply(ctx context.Context, opts adminApplyOptions, deps adminCommandDeps) (*adminImportResponse, error) {
	stdout := deps.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stdin := deps.Stdin
	if stdin == nil {
		stdin = os.Stdin
	}
	envLookup := deps.EnvLookup
	if envLookup == nil {
		envLookup = os.Getenv
	}

	filePath := strings.TrimSpace(opts.FilePath)
	if filePath == "" {
		return nil, errors.New("--file <config.json> is required for admin apply")
	}

	baseURL, err := resolveAdminBaseURL(opts.ControlPlaneURL, envLookup)
	if err != nil {
		return nil, err
	}
	token, err := resolveAdminToken(opts.Token, envLookup)
	if err != nil {
		return nil, err
	}

	rawConfig, err := readAdminConfigPayload(filePath, stdin)
	if err != nil {
		return nil, err
	}

	client := deps.HTTPClient
	if client == nil {
		client = newUpstreamHTTPClient()
		client.Timeout = adminRequestTimeout
	}

	endpoint := fmt.Sprintf("%s/api/v1/ops/import-config?dryRun=%t&prune=%t", baseURL, opts.DryRun, opts.Prune)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawConfig))
	if err != nil {
		return nil, fmt.Errorf("build apply request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-AGY-Client-Version", Version)

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("admin apply request failed: %w", err)
	}
	defer resp.Body.Close()

	respBytes, err := readBoundedBody(resp.Body, maxAdminResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("read apply response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, formatAdminHTTPError("admin apply", resp.StatusCode, resp.Status, respBytes)
	}

	trimmed := bytes.TrimSpace(respBytes)
	if len(trimmed) == 0 || !json.Valid(trimmed) {
		return nil, errors.New("admin apply failed: server returned empty or invalid JSON")
	}

	var parsed adminImportResponse
	if err := json.Unmarshal(trimmed, &parsed); err != nil {
		return nil, fmt.Errorf("parse apply response JSON: %w", err)
	}

	if opts.AsJSON {
		var pretty bytes.Buffer
		if err := json.Indent(&pretty, trimmed, "", "  "); err != nil {
			return nil, fmt.Errorf("format apply response JSON: %w", err)
		}
		pretty.WriteByte('\n')
		if _, err := stdout.Write(pretty.Bytes()); err != nil {
			return nil, fmt.Errorf("write apply JSON response: %w", err)
		}
		return &parsed, nil
	}

	effectiveDryRun := opts.DryRun
	if parsed.DryRun != nil {
		effectiveDryRun = *parsed.DryRun
	}
	effectivePrune := opts.Prune
	if parsed.Prune != nil {
		effectivePrune = *parsed.Prune
	}

	printAdminApplySummary(stdout, baseURL, effectiveDryRun, effectivePrune, &parsed)
	return &parsed, nil
}

func readAdminTokenFromCLI(tokenFlag, tokenFileFlag string, allowCLIToken bool, stdin io.Reader, stderr io.Writer) (string, error) {
	tok := strings.TrimSpace(tokenFlag)
	tokFile := strings.TrimSpace(tokenFileFlag)
	if tok != "" && tokFile != "" {
		return "", errors.New("specify only one of --token or --token-file")
	}
	if tok != "" {
		if !allowCLIToken {
			return "", fmt.Errorf("--token on the command line is deprecated and disabled by default (exposes PATs in process lists and shell history); set %s, use --token-file, or pass --allow-insecure-cli-token", AdminTokenEnvVar)
		}
		if stderr != nil {
			fmt.Fprintf(stderr, "[WARN] --token is deprecated and may expose credentials in process arguments; prefer %s or --token-file.\n", AdminTokenEnvVar)
		}
		return tok, nil
	}
	if tokFile != "" {
		var raw []byte
		var err error
		if tokFile == "-" {
			if stdin == nil {
				stdin = os.Stdin
			}
			raw, err = readBoundedBody(stdin, 64*1024)
		} else {
			raw, err = os.ReadFile(tokFile)
		}
		if err != nil {
			return "", fmt.Errorf("read admin token file %s: %w", tokFile, err)
		}
		return strings.TrimSpace(string(raw)), nil
	}
	return "", nil
}

func resolveAdminBaseURL(flagVal string, envLookup func(string) string) (string, error) {
	raw := strings.TrimSpace(flagVal)
	if raw == "" && envLookup != nil {
		raw = strings.TrimSpace(envLookup(AdminURLEnvVar))
	}
	if raw == "" {
		return "", fmt.Errorf("--url <control-plane-url> is required (or set %s)", AdminURLEnvVar)
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("invalid --url %q: %w", raw, err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("invalid --url %q: scheme must be http or https", raw)
	}
	if strings.TrimSpace(u.Host) == "" {
		return "", fmt.Errorf("invalid --url %q: missing host", raw)
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if scheme == "http" && !isLoopbackLocalhostName(host) && host != "::1" {
		return "", fmt.Errorf("invalid --url %q: refusing plaintext http:// for non-loopback host %q (use https://)", raw, host)
	}
	if u.User != nil {
		return "", fmt.Errorf("invalid --url: embedded credentials are not allowed; use %s or --token-file", AdminTokenEnvVar)
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("invalid --url %q: base URL must not contain query parameters or fragments", raw)
	}
	return strings.TrimRight(raw, "/"), nil
}

func resolveAdminToken(flagVal string, envLookup func(string) string) (string, error) {
	tok := strings.TrimSpace(flagVal)
	if tok == "" && envLookup != nil {
		tok = strings.TrimSpace(envLookup(AdminTokenEnvVar))
	}
	if tok == "" {
		return "", fmt.Errorf("admin token is required (set %s or pass --token-file <path|->)", AdminTokenEnvVar)
	}
	if strings.ContainsAny(tok, "\r\n") {
		return "", errors.New("invalid admin token: must not contain newline characters")
	}
	return tok, nil
}

func readAdminConfigPayload(filePath string, stdin io.Reader) ([]byte, error) {
	var raw []byte
	var err error
	if filePath == "-" {
		raw, err = readBoundedBody(stdin, maxAdminConfigFileBytes)
		if err != nil {
			return nil, fmt.Errorf("read config JSON from stdin: %w", err)
		}
	} else {
		f, openErr := os.Open(filePath)
		if openErr != nil {
			return nil, fmt.Errorf("open config file %s: %w", filePath, openErr)
		}
		raw, err = readBoundedBody(f, maxAdminConfigFileBytes)
		_ = f.Close()
		if err != nil {
			return nil, fmt.Errorf("read config file %s: %w", filePath, err)
		}
	}

	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("config file %s is empty", filePath)
	}
	if !json.Valid(trimmed) {
		return nil, fmt.Errorf("config file %s does not contain valid JSON", filePath)
	}
	if trimmed[0] != '{' {
		return nil, fmt.Errorf("config file %s must contain a JSON object at top level", filePath)
	}
	return trimmed, nil
}

func readBoundedBody(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("payload exceeds maximum supported size (%d bytes)", limit)
	}
	return data, nil
}

func formatAdminHTTPError(action string, statusCode int, statusText string, body []byte) error {
	detail := extractAdminErrorMessage(body)
	label := strings.TrimSpace(statusText)
	if label == "" {
		label = fmt.Sprintf("%d %s", statusCode, http.StatusText(statusCode))
	}
	if detail != "" {
		return fmt.Errorf("%s failed: HTTP %s: %s", action, label, detail)
	}
	return fmt.Errorf("%s failed: HTTP %s", action, label)
}

func extractAdminErrorMessage(body []byte) string {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return ""
	}
	var payload struct {
		Error   string `json:"error"`
		Message string `json:"message"`
		Detail  string `json:"detail"`
	}
	if json.Unmarshal(trimmed, &payload) == nil {
		msg := strings.TrimSpace(payload.Message)
		errCode := strings.TrimSpace(payload.Error)
		detail := strings.TrimSpace(payload.Detail)
		switch {
		case msg != "" && errCode != "" && !strings.EqualFold(msg, errCode):
			return fmt.Sprintf("%s (%s)", msg, errCode)
		case msg != "":
			return msg
		case detail != "":
			return detail
		case errCode != "":
			return errCode
		}
	}
	text := strings.TrimSpace(string(trimmed))
	const maxSnippet = 512
	if len(text) > maxSnippet {
		return text[:maxSnippet] + "..."
	}
	return text
}

func resolveAdminImportDiff(resp *adminImportResponse) resolvedImportDiff {
	var out resolvedImportDiff
	if resp == nil {
		return out
	}

	if resp.Diff != nil {
		out.Creates = firstNonEmptyStrings(resp.Diff.Creates, resp.Diff.Created, resp.Created)
		out.Updates = firstNonEmptyStrings(resp.Diff.Updates, resp.Diff.Updated, resp.Updated)
		out.Prunes = firstNonEmptyStrings(
			resp.Diff.Prunes,
			resp.Diff.Pruned,
			resp.Diff.Deletes,
			resp.Diff.Deleted,
			resp.Diff.Removed,
			resp.Pruned,
		)
	} else {
		out.Creates = resp.Created
		out.Updates = resp.Updated
		out.Prunes = resp.Pruned
	}

	switch {
	case len(out.Creates) > 0:
		out.CreatedCount = len(out.Creates)
	case resp.CreatedCount != nil:
		out.CreatedCount = *resp.CreatedCount
	case resp.Summary != nil && resp.Summary.Created != nil:
		out.CreatedCount = *resp.Summary.Created
	}

	switch {
	case len(out.Updates) > 0:
		out.UpdatedCount = len(out.Updates)
	case resp.UpdatedCount != nil:
		out.UpdatedCount = *resp.UpdatedCount
	case resp.Summary != nil && resp.Summary.Updated != nil:
		out.UpdatedCount = *resp.Summary.Updated
	}

	switch {
	case len(out.Prunes) > 0:
		out.PrunedCount = len(out.Prunes)
	case resp.PrunedCount != nil:
		out.PrunedCount = *resp.PrunedCount
	case resp.Summary != nil && resp.Summary.Pruned != nil:
		out.PrunedCount = *resp.Summary.Pruned
	case resp.Summary != nil && resp.Summary.PrunedCount != nil:
		out.PrunedCount = *resp.Summary.PrunedCount
	case resp.Summary != nil:
		out.PrunedCount = resp.Summary.OrganizationsPruned +
			resp.Summary.BusinessUnitsPruned +
			resp.Summary.TeamsPruned +
			resp.Summary.PoliciesPruned +
			resp.Summary.ModelsPruned +
			resp.Summary.IdpGroupMappingsPruned +
			resp.Summary.PartnerConfigsPruned
	}

	return out
}

func firstNonEmptyStrings(candidates ...[]string) []string {
	for _, c := range candidates {
		if len(c) > 0 {
			return c
		}
	}
	return nil
}

func printAdminApplySummary(w io.Writer, baseURL string, dryRun, prune bool, resp *adminImportResponse) {
	resolved := resolveAdminImportDiff(resp)

	if dryRun {
		fmt.Fprintf(w, "[DRY-RUN] Declarative configuration plan for %s (no changes applied)\n", baseURL)
		fmt.Fprintf(w, "  Mode:     dry-run (prune=%t)\n", prune)
	} else {
		fmt.Fprintf(w, "[OK] Applied declarative configuration to %s\n", baseURL)
		fmt.Fprintf(w, "  Mode:     apply (prune=%t)\n", prune)
	}
	if resp != nil && strings.TrimSpace(resp.AppliedAt) != "" {
		fmt.Fprintf(w, "  Time:     %s\n", strings.TrimSpace(resp.AppliedAt))
	}

	fmt.Fprintf(w, "  Created:  %d\n", resolved.CreatedCount)
	fmt.Fprintf(w, "  Updated:  %d\n", resolved.UpdatedCount)
	fmt.Fprintf(w, "  Pruned:   %d\n", resolved.PrunedCount)

	if resp != nil && resp.Summary != nil {
		s := resp.Summary
		if s.OrganizationsUpserted > 0 || s.BusinessUnitsUpserted > 0 || s.TeamsUpserted > 0 ||
			s.PoliciesUpserted > 0 || s.ModelsUpserted > 0 || s.OpsSettingsUpdated || s.IdpConfigUpdated {
			fmt.Fprintf(
				w,
				"  Scope:    orgs=%d, bus=%d, teams=%d, policies=%d, models=%d\n",
				s.OrganizationsUpserted,
				s.BusinessUnitsUpserted,
				s.TeamsUpserted,
				s.PoliciesUpserted,
				s.ModelsUpserted,
			)
		}
	}

	totalItems := len(resolved.Creates) + len(resolved.Updates) + len(resolved.Prunes)
	if totalItems > 0 {
		fmt.Fprintln(w, "  Changes:")
		printed := 0
		printGroup := func(prefix string, items []string) {
			for _, item := range items {
				if printed >= maxAdminDiffPrintItems {
					return
				}
				fmt.Fprintf(w, "    %s %s\n", prefix, item)
				printed++
			}
		}
		printGroup("+", resolved.Creates)
		printGroup("~", resolved.Updates)
		printGroup("-", resolved.Prunes)
		if totalItems > printed {
			fmt.Fprintf(w, "    ... and %d more change(s)\n", totalItems-printed)
		}
	}

	if resp != nil && len(resp.Warnings) > 0 {
		fmt.Fprintln(w, "  Warnings:")
		for _, warn := range resp.Warnings {
			fmt.Fprintf(w, "    ! %s\n", warn)
		}
	}
}

// writeAdminOutputFileAtomic writes an exported config atomically without altering permissions
// on pre-existing parent directories (such as the user's current working directory or /tmp).
func writeAdminOutputFileAtomic(targetPath string, content []byte, fileMode os.FileMode) error {
	dir := filepath.Dir(targetPath)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("create directory %s: %w", dir, err)
		}
	}

	tmpFile, err := os.CreateTemp(dir, ".agy-admin-export-*")
	if err != nil {
		return fmt.Errorf("create temp file in %s: %w", dir, err)
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmpFile.Chmod(fileMode); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if _, err := tmpFile.Write(content); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return fmt.Errorf("rename temp file to %s: %w", targetPath, err)
	}
	cleanup = false
	_ = os.Chmod(targetPath, fileMode)
	return nil
}
