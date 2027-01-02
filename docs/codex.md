# OpenAI Codex

Developers can use your company's models in OpenAI Codex CLI, the VS Code extension (`openai.chatgpt`), and the Desktop app through AI Enterprise Gateway. They install the same extension or `agy-connect` terminal agent (recommended **`v2.0.0`**) and sign in once.

This guide is for the IT admin setting it up.

## What you get

| What | In OpenAI Codex |
| :--- | :--- |
| **Shared config across clients** | Codex CLI, the VS Code extension (`openai.chatgpt`), and the Desktop app all read `~/.codex/config.toml` (or `CODEX_HOME/config.toml` when set to an absolute path). AI Enterprise Gateway writes comment-safe, marker-delimited root and provider blocks so all three clients update together while preserving comments and unrelated settings. |
| **Zero static keys and instant revocation** | No static API key is written to disk. Codex runs a small command-backed `[model_providers.company_gateway.auth]` helper that reads a localhost-only HMAC-SHA256 derived key (`~/.config/antigravity/codex.key`, mode `0600`) and appends the encoded working directory for isolated attribution. Output is refreshed every 60 seconds (`refresh_interval_ms = 60000`, `timeout_ms = 5000`). The provider block omits `requires_openai_auth`, `env_key`, and `experimental_bearer_token` as required by Codex when using `[auth]`. Revoking a user or device in the console stops access immediately. |
| **Stateless Responses API** | Requests route over `POST /v1/responses` (`wire_api = "responses"`) and `GET /v1/models` only. The gateway forces `store: false`, rejects `previous_response_id` and `background: true`, and blocks WebSocket upgrades (`supports_websockets = false`) so every turn stays scanned and metered. |
| **Model Armor and budgets** | Requests and responses go through the same inline Model Armor scanning (prompts, outputs, reasoning summaries, refusals, and tool call arguments), per-user and per-team USD caps, alerts, 90% downgrade notices, and 100% hard stops as Antigravity. |
| **Per-tool reporting** | Cost and usage reports record Codex calls separately under `codex-cli` and `codex-vscode` surfaces so you can track adoption alongside Antigravity, GitHub Copilot, and Claude Code. |
| **Fail-closed default** | Codex starts turned **off** for every organization (`codexEnabled: false`). If the gateway cannot read the setting from its backing store, it refuses Codex requests with HTTP `503`. |

```mermaid
flowchart LR
    CX["OpenAI Codex\n(CLI, VS Code, Desktop)"] -->|"127.0.0.1 + derived key"| PROXY["Local loopback proxy\n(extension or agy-connect)"]
    PROXY -->|"Short-lived device-bound token"| GW["AI Enterprise Gateway\n(RBAC, budgets, audit)"]
    GW --> MA["Model Armor\n(prompt and PII scan)"]
    MA --> MODELS["Approved models"]
```

## Turn it on in the console

1. Open **Settings → Workstations** and find **Approved AI tools**.
2. Switch on **Codex**.
3. Choose optional defaults:
   - **Default model:** sets `model` in the managed root block. Leave it on **Let Codex choose** to let Codex keep its own default.
   - **Reasoning effort:** sets `model_reasoning_effort` (`Default`, `Low`, `Medium`, `High`, or `Extra high`, mapping to `low`, `medium`, `high`, or `xhigh`). Leave it on **Default** to omit the override.
4. Click **Save tools**. Changes reach signed-in laptops within about five minutes.

## Why Responses API and stateless mode

OpenAI removed `wire_api = "chat"` from Codex in February 2026, so current Codex clients require the Responses API (`wire_api = "responses"`). To keep every turn visible to inline Model Armor inspection and metered accurately against real-time USD and token budgets, AI Enterprise Gateway restricts `/v1/responses` to stateless calls:

- **Method and path allowlist:** Only `POST /v1/responses` (and `POST /responses`) plus `GET /v1/models` (and `GET /models`) are allowed. Other HTTP methods (`GET`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`) on `/v1/responses` or `/responses` are rejected with HTTP `405` (`Allow: POST`). Sub-paths like `/v1/responses/<id>` (or `/responses/<id>`) return HTTP `403` (`ENDPOINT_NOT_ALLOWED`).
- **No server-side conversation chaining:** Non-empty `previous_response_id` values are rejected with HTTP `400` (`UNSUPPORTED_PARAMETER`) so the full prompt context is sent and inspected on each turn.
- **No background execution:** Truthy `background` values (`true` or `"true"`) are rejected with HTTP `400` (`UNSUPPORTED_PARAMETER`) so responses cannot finish outside the active inline scan and metering pipeline.
- **No stored responses:** The gateway sets `store` to `false` unconditionally on every `/v1/responses` request.
- **No WebSockets:** The managed provider sets `supports_websockets = false`, and both the local loopback proxy and the gateway reject `Upgrade: websocket` requests.
- **Logprob stripping in enforce mode:** When Model Armor enforce mode is active, `logprobs` and `top_logprobs` are stripped before forwarding.

## Model notes

- **Native OpenAI and Azure OpenAI models:** Codex works natively with OpenAI and Azure OpenAI models enabled in your catalog (providers `openai` and `azure_openai`, or model IDs starting with `gpt-`, `o1`, `o3`, `o4`, or `codex`). If no matching model is enabled when you switch Codex on, the console shows an amber notice so you can add one in **Models** or pick another enabled model for testing.
- **Other catalog models:** Admins can also pick other enabled catalog models when your gateway translates Responses API requests to those upstream providers.
- **Model catalog metadata:** When models are available, the client writes `~/.config/antigravity/codex-models.json` (mode `0600`) containing each model's `slug`, `display_name`, `description`, `context_window`, `default_reasoning_level`, and `supported_reasoning_levels`, and points `model_catalog_json` at that file. When the available model list is empty, `model_catalog_json` is omitted.

## Deployment options

Both client options write the same marker-delimited blocks in `~/.codex/config.toml` and point `base_url` at `http://127.0.0.1:<port>/v1`. For the Codex derived key, the local loopback proxy allows only `POST /v1/responses` and `GET /v1/models`, rejects all other routes (including `/healthz` and `/_agy_connect/health`) with HTTP `403`, rejects WebSocket upgrades with HTTP `426`, and stamps `X-AGY-Client-Surface` as `codex-vscode` or `codex-cli` based on the client `User-Agent`.

### Option 1: IDE extension (default)

Best when developers keep Antigravity IDE or VS Code open.

1. Download and install the immutable `agy-connect.vsix` (recommended **`v2.0.0`**) from **Connect tools** (pair with `managed_extension_settings.json` for MDM host pinning).
2. Sign in once with the extension.
3. Open Codex (CLI, VS Code extension, or Desktop app) and start chatting.

The extension's local proxy stops when the last editor window closes.

### Option 2: Always-on terminal agent (`agy-connect`)

Best for developers who run Codex CLI when their editor is closed.

1. In **Settings → Workstations**, turn on **Always-on terminal agent** (`distTerminalAgentEnabled`) inside the extension card and save.
2. On **Connect tools**, switch from **IDE extension** to **Terminal agent**.
3. Download the binary for the machine's OS and architecture, and verify its SHA-256 checksum against the digest shown on the page (or `checksums.txt`):
   - **macOS:** `shasum -a 256 ~/Downloads/<filename>`
   - **Linux:** `sha256sum ~/Downloads/<filename>`
   - **Windows (PowerShell):** `Get-FileHash "$env:USERPROFILE\Downloads\<filename>" -Algorithm SHA256`
4. Place the verified binary on `PATH` (and mark it executable on macOS or Linux), then run:

   ```bash
   agy-connect login
   ```

   This signs in with the developer's company account and starts the user background service (`launchd` on macOS, Scheduled Task on Windows, or `systemd --user` on Linux).

### Fleet rollout with MDM and optional lock-down policies

Open **Settings → Workstations → IT Fleet Rollout (MDM)** and pick **Extension only** (`mode=extension_only`) or **Extension and background agent** (`mode=extension_and_agent`). The generated Jamf Pro, Microsoft Intune, or Ansible kit downloads and SHA-256-verifies `agy-connect.vsix` (and the OS/architecture `agy-connect` binary in `extension_and_agent` mode, failing closed on mismatch), installs the pinned-host `managed_extension_settings.json` policy (the portal also downloads a preview copy as `admin_settings.<os>.<mode>.json`), and leaves standalone VS Code `settings.json` untouched. On macOS in `extension_and_agent` mode, it runs `agy-connect service install` for a signed-in console user when present (best effort). On Windows and Linux, each developer runs `agy-connect login` once to register their user background service.

Check **Include Claude Code and Codex managed policy files** (`includeToolPolicies=true`) to also embed optional system-level lock-down templates inside the `extension_only` or `extension_and_agent` install script and preview them before downloading. Each download records `includeToolPolicies` in the `ops.mdm_bundle_download` audit log.

| Tool | File | Target paths by OS | What it restricts |
| :--- | :--- | :--- | :--- |
| **Codex** | `requirements.toml` | macOS and Linux: `/etc/codex/requirements.toml`<br>Windows: `%ProgramData%\OpenAI\Codex\requirements.toml` | Sets `allowed_approval_policies = ["on-request"]` and blocks file reads under `[permissions.filesystem]` (`deny_read`) for `/**/*.env`, `/**/*.env.*`, `/**/secrets/**`, `~/.config/antigravity/*.key`, `~/.ssh`, and `/etc/shadow`. |
| **Claude Code** | `managed-settings.json` | macOS: `/Library/Application Support/ClaudeCode/managed-settings.json`<br>Windows: `C:\Program Files\ClaudeCode\managed-settings.json`<br>Linux: `/etc/claude-code/managed-settings.json` | Sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1"`, denies reading `.env`, `.env.*`, `secrets/**`, `~/.config/antigravity/*.key`, and `/etc/shadow`, disables bypass permissions mode (`permissions.disableBypassPermissionsMode = "disable"`), and restricts MCP servers to managed-only (`allowManagedMcpServersOnly = true`, `allowedMcpServers = []`). |

The install scripts write these system-level files with safe permissions (mode `0644` on macOS and Linux) and never modify user-owned `~/.codex/config.toml`, `~/.claude/settings.json`, or standalone VS Code `settings.json`.

## Troubleshooting

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| Codex ignores the gateway and `config.toml` was not updated | `~/.codex/config.toml` already contains an unmanaged `[model_providers.company_gateway]` (or `[model_providers.company_gateway.auth]`) section outside the managed markers, or has malformed or unbalanced managed markers | AI Enterprise Gateway skips conflicting files on purpose (`skipped_conflict`) and leaves `config.toml` untouched. Rename or remove the unmanaged `company_gateway` block (or fix broken markers), then sign in or re-sync. |
| Requests stop with HTTP `403` (`CODEX_DISABLED`) directly, or HTTP `400` (`invalid_request_error`) via the local proxy | **Codex** is turned off in the console (or a policy rule blocked the request). The gateway returns HTTP `403` (`CODEX_DISABLED`) directly, and the local loopback proxy maps final non-retryable refusals to HTTP `400` (`invalid_request_error`) so Codex shows the plain message immediately instead of retrying. | Ask an admin to turn on **Codex** in **Approved AI tools**, check team model access, or inspect Model Armor findings in **Audit log**. |
| Requests stop with HTTP `402` (`rate_limit_error`) and a plain message | A personal, team, unit, or org budget cap is reached. The local proxy maps final budget refusals to HTTP `402` (`rate_limit_error`) so Codex surfaces the message right away. | Request more budget in **My usage** (or ask an admin to approve a top-up in **Inbox**). |
| A reply starts with `Your budget is nearly used up, so <model> answers.` | The user or team reached the 90% budget threshold and the gateway downgraded the request to the configured lower-cost model. The local proxy prepends this notice once per conversation before the first non-empty, non-blocked text delta (it is not shown on tool-call-only streams and never repeated in the same conversation). | No action is required to continue working; check remaining budget in **My usage** or request a top-up if needed. |
| Requests fail with HTTP `400` (`UNSUPPORTED_PARAMETER`) | The request sent a non-empty `previous_response_id` or a truthy `background` flag, which are rejected to keep `/v1/responses` stateless, scanned, and metered. | Keep Codex on the managed stateless provider configuration and avoid tools that rely on stored server-side response IDs or background jobs. |
| Requests fail with HTTP `503` | The gateway could not read the Codex toggle from its backing store and failed closed. | Check gateway health and backing-store connectivity in **Health**. |
| Codex cannot reach `127.0.0.1` | The local proxy is stopped because the editor closed and the standalone terminal agent is not running. | Reopen the editor while signed in, or install `agy-connect` and run `agy-connect login`. |
| Relative `CODEX_HOME` is ignored | Only absolute paths are accepted for `CODEX_HOME` to prevent path-redirection tricks from cloned repositories. | Set `CODEX_HOME` to a full absolute path, or unset it to use `~/.codex`. |

## Turn it off and restore `config.toml`

- **For everyone:** Switch off **Codex** in **Settings → Workstations → Approved AI tools** and click **Save tools**. The gateway returns HTTP `403` (`CODEX_DISABLED`) directly, and the local loopback proxy remaps it to HTTP `400` (`invalid_request_error`) so Codex displays the message right away without retrying. Connected clients remove the managed blocks and delete `codex.key`, `codex-models.json`, and `codex.json` on their next sync.
- **On one laptop:** Disconnect from the AI Enterprise Gateway panel in your editor (or run `agy-connect revert --yes`). The client deletes `~/.config/antigravity/codex.key`, `~/.config/antigravity/codex-models.json`, and `~/.config/antigravity/codex.json`. When removing both managed blocks and uncommenting preserved `# agy-managed-prev:` root lines matches the saved snapshot, `~/.codex/config.toml` is restored **byte-for-byte** (or deleted, removing `~/.codex` if empty, when the file did not exist before sign-in). If you edited `config.toml` while signed in, those user edits are kept while the managed blocks are cleanly stripped and previous root lines uncommented.

## Security boundary

`User-Agent` and `X-AGY-Client-Surface` headers (such as `codex`, `codex-cli`, and `codex-vscode`) are **policy guardrails**, not a cryptographic identity boundary, because a client process can present a custom header string. Server-side enforcement relies on short-lived device-bound tokens, instant user and device revocation, role-based access control, real-time budget caps, strict loopback and gateway route allowlists, unconditional stateless enforcement on `/v1/responses`, and inline Model Armor scanning. Always treat the **Approved tools only** and **Codex** toggles as governance controls layered on top of those server-side boundaries.

## Shared responsibility: SOC 2 Type II and ISO/IEC 27001:2022 alignment

AI Enterprise Gateway **supports customer alignment with** SOC 2 Type II and ISO/IEC 27001:2022. The platform does not claim independent certification; each customer remains responsible for its own environment, policies, and audit evidence.

| Domain | Criteria / Controls | Gateway control | Customer responsibility |
| :--- | :--- | :--- | :--- |
| **Access Control** | SOC 2 CC6.1, CC6.6; ISO/IEC 27001 A.8.2, A.8.3, A.8.5 | Fail-closed `codexEnabled` default (`false`); short-lived device-bound tokens with no static API keys on disk; per-tool HMAC-SHA256 derived `0600` loopback key read by the `[auth]` helper (on Windows, Codex launches `powershell.exe` directly without `cmd.exe` and reads the key via `-LiteralPath '<escaped>'` as a single-quoted literal with single quotes doubled and control characters or Unicode single-quote delimiters rejected; on POSIX, it launches `/bin/sh` with the key path passed as a positional argument in `args`); strict route allowlist (`POST /v1/responses`, `GET /v1/models`); inbound auth header stripping; WebSocket blocking; RBAC model scoping. | Enforce enterprise SSO and MFA in your IdP; assign least-privilege teams and model access; enable **Approved tools only** when restricting unlisted clients; lock down endpoint admin rights and `admin_settings.json` via MDM. |
| **Offboarding and Config Hygiene** | SOC 2 CC6.2; ISO/IEC 27001 A.8.9, A.8.10 | Instant user and device revocation; automatic deletion of `codex.key`, `codex-models.json`, and `codex.json` plus byte-for-byte restoration of `~/.codex/config.toml` on sign-out, revert, or toggle-off; skips conflicting unmanaged `company_gateway` blocks or malformed markers; rejects relative `CODEX_HOME`; optional system-level `requirements.toml` and `managed-settings.json` MDM templates. | Connect IdP or SCIM offboarding workflows to suspend departing staff promptly; remove or revoke lost laptops in **Identity and access → Devices**; deploy optional MDM managed tool policy files where endpoint lock-down is required. |
| **DLP and Transmission Security** | SOC 2 CC6.7; ISO/IEC 27001 A.8.12, A.8.24 | Loopback-only (`127.0.0.1`) local proxy; HTTPS with pinned broker hosts upstream; unconditional `store: false` and rejection of `previous_response_id` and `background: true`; inline Model Armor scanning across prompts, streaming frames, reasoning summaries, and tool call payloads; strips `logprobs` in enforce mode; never logs key files, derived tokens, or `[auth]` command stdout. | Configure and monitor your Model Armor template; restrict outbound egress to unapproved model endpoints at the corporate firewall or proxy; review and deploy `requirements.toml` and `managed-settings.json` to block local secret and `.env` reads. |
| **Audit Logging and Monitoring** | SOC 2 CC7.2, CC7.3, CC8.1; ISO/IEC 27001 A.8.15, A.8.16, A.8.32 | Audited admin setting changes (including `codexEnabled`, default model, and reasoning effort); audited `ops.mdm_bundle_download` records capturing `includeToolPolicies`; policy rejection telemetry for stateless parameter rejections; separate FinOps usage records and encrypted SOC security findings; per-tool surface attribution (`codex-cli`, `codex-vscode`). | Forward audit and security logs to your SIEM; set retention windows matching company policy; review high-severity security findings, MDM bundle downloads, and admin change logs on a regular cadence. |
| **Availability** | SOC 2 A1.2 | Real-time budget enforcement with once-per-conversation downgrade notices; pre-call token estimation covering `instructions`, `input`, and `tools`; metering of Responses API usage including output and reasoning deltas; SHA-256 verified binary and extension downloads. | Size Cloud Run, Cloud SQL, and backing-store capacity for peak developer load (use `ha_prod` for production); monitor gateway health alerts and test upgrades before rolling out new client versions. |
