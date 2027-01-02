# Claude Code

Developers can use your company's models in Claude Code CLI and editor extensions through AI Enterprise Gateway. They install the same extension or `agy-connect` terminal agent (version **1.8.0 or newer**) and sign in once.

This guide is for the IT admin setting it up.

## What you get

| What | In Claude Code |
| :--- | :--- |
| **Shared config across clients** | Claude Code CLI, VS Code, JetBrains, and the Desktop app all read `~/.claude/settings.json` (or `CLAUDE_CONFIG_DIR/settings.json` when set to an absolute path). One managed config updates all of them together. |
| **Zero static keys and instant revocation** | No static API key is written to disk. Claude Code calls a small `apiKeyHelper` script to read a localhost-only derived key (`~/.config/antigravity/claude-code.key`, mode `0600`), and caches its output for 60 seconds (`CLAUDE_CODE_API_KEY_HELPER_TTL_MS=60000`) instead of running it before every single request. Revoking a user or device in the console stops access immediately. |
| **Model Armor and budgets** | Requests go through the same inline Model Armor scanning, per-user and per-team USD caps, alerts, and budget stops as Antigravity. |
| **Per-tool reporting** | Cost and usage reports record Claude Code calls separately under `claude-code` surfaces so you can track adoption alongside Antigravity and GitHub Copilot. |
| **Fail-closed default** | Claude Code starts turned **off** for every organization (`claudeCodeEnabled: false`). If the gateway cannot read the setting from its backing store, it refuses Claude Code requests with HTTP `503`. |

```mermaid
flowchart LR
    CC["Claude Code\n(CLI, VS Code, JetBrains, Desktop)"] -->|"127.0.0.1 + derived key"| PROXY["Local loopback proxy\n(extension or agy-connect)"]
    PROXY -->|"Short-lived device-bound token"| GW["AI Enterprise Gateway\n(RBAC, budgets, audit)"]
    GW --> MA["Model Armor\n(prompt and PII scan)"]
    MA --> MODELS["Approved models"]
```

## Turn it on in the console

1. Open **Settings → Workstations** and find **Approved AI tools**.
2. Switch on **Claude Code**.
3. Choose optional model defaults:
   - **Default model:** sets `ANTHROPIC_MODEL`. Leave it on **Let Claude Code choose** to let Claude Code keep its own default.
   - **Small and background tasks:** sets `ANTHROPIC_DEFAULT_HAIKU_MODEL` for faster helper tasks.
4. Optional: open **Advanced tier mapping**:
   - **Opus alias model:** sets `ANTHROPIC_DEFAULT_OPUS_MODEL`.
   - **Sonnet alias model:** sets `ANTHROPIC_DEFAULT_SONNET_MODEL`.
   - **Block non-essential Anthropic traffic** (recommended): sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` to stop background update checks, telemetry, and error reports from leaving developer laptops.
5. Click **Save tools**. Changes reach signed-in laptops within about five minutes.

## Model notes

- **Native Claude models:** Claude Code works natively with Anthropic Claude models enabled in your catalog. If no Claude model is enabled when you switch Claude Code on, the console shows an amber notice so you can add one in **Models** or pick another enabled model for testing.
- **Other catalog models:** Admins can also map optional slots (such as **Small and background tasks**) to other enabled catalog models, including Gemini 4, when your gateway routes Anthropic-compatible requests to them.
- **Automatic budget downgrade:** At the 90% budget threshold, automatic downgrade stays within Anthropic-wire models (`anthropic` to `anthropic`) to protect multi-turn tool calls and reasoning signatures from wire-format mismatches.

## Deployment options

Both client options write the same `~/.claude/settings.json` keys and point `ANTHROPIC_BASE_URL` at the loopback origin `http://127.0.0.1:<port>`. The local proxy allows only `POST /v1/messages`, `POST /v1/messages/count_tokens`, and `GET /v1/models` for the Claude Code derived key, and rejects all other routes (including `/v1/chat/completions`, `/v1/responses`, `/_agy_connect/*`, and `/agy-otel/*`) with HTTP `403`.

### Option 1: IDE extension (default)

Best when developers keep Antigravity IDE or VS Code open.

1. Download and install the immutable `agy-connect.vsix` (recommended `v2.0.0`) from **Connect tools** (pair with `managed_extension_settings.json` for MDM host pinning).
2. Sign in once with the extension.
3. Open Claude Code and start chatting.

The extension's local proxy stops when the last editor window closes.

### Option 2: Always-on terminal agent (`agy-connect`)

Best for developers who run Claude Code CLI when their editor is closed.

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

### Fleet rollout with MDM

Open **Settings → Workstations → IT Fleet Rollout (MDM)** and pick **Extension and background agent** (`mode=extension_and_agent`). The generated Jamf Pro, Microsoft Intune, or Ansible kit downloads and SHA-256-verifies both `agy-connect.vsix` and the OS/architecture `agy-connect` binary (failing closed on mismatch), installs both files with the pinned-host JSON policy, and leaves any developer-owned standalone VS Code `settings.json` untouched. On macOS, it runs `agy-connect service install` for a signed-in console user when present (best effort). On Windows and Linux, each developer runs `agy-connect login` once to register their user background service.

## Troubleshooting

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| Claude Code ignores the gateway and `settings.json` was not updated | `~/.claude/settings.json` is not valid JSON, or already sets a different `ANTHROPIC_BASE_URL` or `apiKeyHelper` | AI Enterprise Gateway skips conflicting or malformed files on purpose. Fix the JSON syntax or move the existing `ANTHROPIC_BASE_URL` / `apiKeyHelper`, then re-sync or sign in again. |
| Claude Code sends requests directly to Anthropic instead of the local proxy | A shell environment variable `ANTHROPIC_API_KEY` (or `ANTHROPIC_BASE_URL`) overrides `settings.json` | Run `unset ANTHROPIC_API_KEY` (and remove it from `~/.zshrc`, `~/.bashrc`, or Windows user environment variables), then open a new terminal. |
| Requests stop with HTTP `402` and a plain message | A personal, team, unit, or org budget cap is reached. The local proxy maps final budget refusals to `402` (`rate_limit_error`) so Claude Code displays the message immediately instead of retrying. | Request more budget in **My usage** (or ask an admin to approve a top-up in **Inbox**). |
| Requests stop with HTTP `400` (`invalid_request_error`) or `403` (`CLAUDE_CODE_DISABLED`) | A policy rule blocked the request (mapped to `400` `invalid_request_error`), or **Claude Code** is turned off in the console. When **Claude Code** is disabled, the gateway returns HTTP `403` (`CLAUDE_CODE_DISABLED`) directly, and the local loopback proxy remaps it to HTTP `400` (`invalid_request_error`) so Claude Code displays the message right away without retrying. | Ask an admin to check **Approved AI tools**, model access for the team, or Model Armor findings in **Audit log**. |
| Requests fail with HTTP `503` | The gateway could not read the Claude Code toggle from its runtime store and failed closed. | Check gateway health and backing-store connectivity in **Health**. |
| Claude Code cannot reach `127.0.0.1` | The local proxy is stopped because the editor closed and the standalone terminal agent is not running. | Reopen the editor while signed in, or install `agy-connect` and run `agy-connect login`. |
| Relative `CLAUDE_CONFIG_DIR` is ignored | Only absolute paths are accepted for `CLAUDE_CONFIG_DIR` to prevent path-redirection tricks from cloned repositories. | Set `CLAUDE_CONFIG_DIR` to a full absolute path, or unset it to use `~/.claude`. |

## Turn it off and restore `settings.json`

- **For everyone:** Switch off **Claude Code** in **Settings → Workstations → Approved AI tools** and click **Save tools**. The gateway returns HTTP `403` (`CLAUDE_CODE_DISABLED`) directly, and the local loopback proxy remaps it to HTTP `400` (`invalid_request_error`) so Claude Code displays the message right away without retrying. Connected clients remove the managed keys and delete `claude-code.key` on their next sync.
- **On one laptop:** Disconnect from the AI Enterprise Gateway panel in your editor (or run `agy-connect revert --yes`). The client deletes `~/.config/antigravity/claude-code.key`, deletes `~/.config/antigravity/claude-code.json`, and restores `~/.claude/settings.json` to its previous state (preserving unrelated edits made outside the managed keys).

## Security boundary

`User-Agent` and `X-AGY-Client-Surface` headers (such as `claude-code`) are **policy guardrails**, not a cryptographic identity boundary, because a client process can present a custom header string. Server-side enforcement relies on short-lived device-bound tokens, instant user and device revocation, role-based access control, real-time budget caps, strict loopback and gateway route allowlists, and inline Model Armor scanning. Always treat the **Approved tools only** and **Claude Code** toggles as governance controls layered on top of those server-side boundaries.

## Shared responsibility: SOC 2 Type II and ISO/IEC 27001:2022 alignment

AI Enterprise Gateway **supports customer alignment with** SOC 2 Type II and ISO/IEC 27001:2022. The platform does not claim independent certification; each customer remains responsible for its own environment, policies, and audit evidence.

| Domain | Criteria / Controls | Gateway control | Customer responsibility |
| :--- | :--- | :--- | :--- |
| **Access Control** | SOC 2 CC6.1, CC6.6; ISO/IEC 27001 A.8.2, A.8.3, A.8.5 | Fail-closed `claudeCodeEnabled` default (`false`); short-lived device-bound tokens with no static API keys on disk; per-tool HMAC-derived `0600` loopback key; strict route allowlist (`POST /v1/messages`, `POST /v1/messages/count_tokens`, `GET /v1/models`); inbound auth header stripping; RBAC model scoping. | Enforce enterprise SSO and MFA in your IdP; assign least-privilege teams and model access; enable **Approved tools only** when restricting unlisted clients; lock down endpoint admin rights and `admin_settings.json` via MDM. |
| **Offboarding and Config Hygiene** | SOC 2 CC6.2; ISO/IEC 27001 A.8.9, A.8.10 | Instant user and device revocation; automatic deletion of `claude-code.key` and managed state plus restoration of `~/.claude/settings.json` on sign-out, revert, or toggle-off; rejects conflicting or malformed `settings.json` and relative `CLAUDE_CONFIG_DIR`. | Connect IdP or SCIM offboarding workflows to suspend departing staff promptly; remove or revoke lost laptops in **Identity and access → Devices**; distribute fresh post-1 January 2027 MDM rollout kits. |
| **DLP and Transmission Security** | SOC 2 CC6.7; ISO/IEC 27001 A.8.12, A.8.24 | Loopback-only (`127.0.0.1`) local proxy; HTTPS with pinned broker hosts upstream; inline Model Armor prompt inspection and redaction; optional `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` flag; never logs key files, derived tokens, or `apiKeyHelper` stdout. | Turn on **Block non-essential Anthropic traffic** in **Advanced tier mapping**; configure and monitor your Model Armor template; restrict outbound egress to unapproved endpoints at the corporate firewall or proxy if required. |
| **Audit Logging and Monitoring** | SOC 2 CC7.2, CC7.3, CC8.1; ISO/IEC 27001 A.8.15, A.8.16, A.8.32 | Audited admin setting changes (including tool toggles and model mappings); separate FinOps usage records and encrypted SOC security findings; per-tool surface attribution (`claude-code`). | Forward audit and security logs to your SIEM; set retention windows matching company policy; review high-severity security findings and admin change logs on a regular cadence. |
| **Availability** | SOC 2 A1.2 | Real-time budget enforcement; conservative Anthropic-to-Anthropic downgrade compatibility; dedicated rate limits covering `/v1/messages` and `/v1/messages/count_tokens`; SHA-256 verified binary and extension downloads. | Size Cloud Run, Cloud SQL, and backing-store capacity for peak developer load (use `ha_prod` for production); monitor gateway health alerts and test upgrades before rolling out new client versions. |
