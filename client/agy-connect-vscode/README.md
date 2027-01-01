# AI Enterprise Gateway (`antigravity-gateway.agy-connect`)

Official VS Code and Antigravity IDE extension for connecting Antigravity, GitHub Copilot, and the `agy` CLI to AI Enterprise Gateway without static API keys on disk. It includes live personal usage monitoring, automatic config backups, and 1-click config restore.

> **Note:** The `agy` CLI and desktop app route through the gateway while VS Code is open. To keep them routed after closing VS Code, install and sign in with `agy-connect`.

## Core capabilities

- **No static API keys on disk:** Generates an EC P-256 keypair on the device and stores only the keypair and rotating refresh token in OS Keychain via VS Code `SecretStorage`. Short-lived `agy_bt_<jwt>` access tokens stay in RAM only and sign requests with ES256 DPoP proofs.
- **GitHub Copilot Chat and CLI too:** The same sign-in puts your team's models into Copilot Chat in VS Code (1.4.0+) and the Copilot CLI (1.5.0+), with the same budgets and safety checks.
- **Built-in personal usage monitor:** Shows your spend, token breakdown, budget headroom, and generation speed (`tok/s`) right in the IDE. It reuses your existing device session and never stores prompt text, responses, or tokens.
- **Zero external npm dependencies:** Built solely on Node.js `>= 20` standard modules (`node:crypto`, `node:http`, `node:https`, `node:fs`, `node:path`, `node:os`, `node:url`, `node:zlib`) for offline builds and a minimal supply-chain footprint.
- **Automatic backup and clean revert:** Snapshots `~/.gemini/config/config.json` once to `~/.config/antigravity/backups/original-config.json` before its first edit (same format as the `agy-connect` CLI). Reverting—or uninstalling via `vscode:uninstall` (`src/uninstallHook.js`)—restores the original file, deletes it if created fresh, or removes only `gateway` and `models` while keeping newer user keys like `plugins`.

### Local loopback proxy (`127.0.0.1`)

The extension runs a hardened local proxy with the following protections:

| Capability | Behavior |
| :--- | :--- |
| **Loopback & header checks** | Binds only to `127.0.0.1`, validates `Host` (DNS rebinding) and `Origin` / `Sec-Fetch-Site` (CSRF), and checks `X-AGY-Local-Secret` in constant time. |
| **Port ownership guard** | Returns only `{ "ok": true }` from `/healthz` and `/_agy_connect/health` unless `X-AGY-Local-Secret` matches. When reusing `agyConnect.localPort`, checks `deviceId` with the configured secret; if another device owns that port, binds an ephemeral port (`0`), updates `~/.gemini/config/config.json` with its own `X-AGY-Local-Secret`, and logs the fallback. |
| **Streaming & OTLP** | Streams SSE responses unbuffered and forwards `/agy-otel/*` OpenTelemetry tool metrics to the gateway. |
| **Token rotation & model sync** | Uses single-flight refresh token rotation and atomically updates `models.list` in `~/.gemini/config/config.json` whenever `/bootstrap/complete` or `/token/refresh` returns `allowedModels` (leaving the backup untouched). |

## Enrollment flows

You can enroll a workstation in two ways:

1. **1-click deep link from the Portal:**
   ```text
   antigravity://antigravity-gateway.agy-connect/enroll?code=<bootstrapCode>&broker=<https://broker-url>&gateway=<https://gateway-url>
   ```
   The extension checks the URI scheme, bootstrap code format, HTTPS URLs (rejecting embedded credentials), and `agyConnect.trustedBrokerHosts`. Before changing any files, it prompts with **Verified Trusted Host** (when the host is pinned) or an **Unverified Host** warning (with **Cancel** selected by default when `trustedBrokerHosts` is empty).

2. **Command Palette (paste link or code):**
   Run **AI Enterprise Gateway: Connect with Link or Code** (`agyConnect.connectWithCode`). Paste either a full `antigravity://...` / `vscode://...` enrollment link (parsed automatically with no extra Broker URL prompt) or a 5-minute single-use bootstrap code (uses `agyConnect.defaultBrokerUrl` when set, or prompts only if needed).

### After you sign in or out

Antigravity reads its model settings only when it starts, so the extension restarts it for you after you sign in or sign out. This takes a few seconds. Your files and terminals stay open, but an Antigravity task running in that window stops. With most Antigravity versions, the other extensions in that window restart too.

The extension asks first if a debug session is running or if you turned off `agyConnect.autoRestartAntigravity`. Other open VS Code windows never restart by themselves. They offer a restart instead.

In the Antigravity IDE, the extension asks you to reload the window instead of restarting by itself. It may ask again when you next open the IDE, because closing it puts your own settings back.

### GitHub Copilot Chat and CLI

In VS Code 1.147 or newer, your team's models are also in Copilot Chat after you sign in. Run **AI Enterprise Gateway: Open Copilot Chat** and pick one from the model list. You do not need a GitHub account for this. The models disappear when you sign out.

Starting with version 1.5.0, the extension also configures the GitHub Copilot CLI (`@github/copilot`). `src/copilotCli.js` adds a `company-gateway` provider to `~/.copilot/providers.json` (or `COPILOT_PROVIDERS_CONFIG` / `COPILOT_HOME` when absolute) pointing at the local proxy, with a derived, localhost-only key stored in `~/.config/antigravity/copilot-cli.key` (mode `0600`) and read through `apiKeyCommand`. Run **AI Enterprise Gateway: Start Copilot CLI** (`agyConnect.startCopilotCli`) to open a terminal with the launch command, and run `/config model company-gateway/<id>` inside the CLI to save a default model. If you use the Copilot CLI while VS Code is closed, install and sign in with `agy-connect` 1.5.0+ so its background service stays running (both clients share the same files and derived key). Signing out, reverting, uninstalling, or closing the last VS Code window (when the `agy-connect` service is not running) removes the key and restores `providers.json`.

- `src/copilotProvider.js` offers the models through VS Code's Language Model Chat Provider API. It reads the list from `GET /v1/models` and sends each request to `POST /v1/chat/completions`, both through the local proxy. `src/chatMessages.js` translates the messages.
- Only Copilot may use the models. The extension refuses other extensions, because VS Code does not ask the user.
- VS Code uses GitHub's models for chat titles and commit messages. On your first sign-in, if you have not set `chat.byokUtilityModelDefault` yourself, the extension sets it to `mainAgent`, so they use the model you picked. If you change it back later, your choice is left alone. It removes `mainAgent` when you sign out (and retries on the next start if `settings.json` could not be saved). If you uninstall the extension while VS Code is not running, the setting may stay.

[GitHub Copilot](../../docs/github-copilot.md) has the steps for admins, the limits, and what to check when models are missing.

### Still seeing native models?

You signed in, but Antigravity still lists its built-in models instead of the ones your team set up.

- **Version 1.2.3 or later:** The window you signed in from restarts Antigravity by itself. If the status bar says **Restart Antigravity to load models** or the **AI Enterprise Gateway Usage** view says **Restart to load gateway models**, click it to restart. You may see this in other open windows, or if you chose not to restart earlier.
- **Version 1.2.2 or older:** Update the extension. Until then, quit VS Code completely and open it again after signing in. Avoid **Reload Window**, which can bring the native models back.
- **Still built-in names after a restart?** Your team may have no models enabled yet. Antigravity then shows built-in names even though you are connected. Version 1.2.3 says **No models are enabled for your team yet**. Ask your admin to enable one.

## Individual usage monitoring

Once enrolled, the extension polls `GET <brokerUrl>/me/usage` using your existing device session, scoped strictly to your own `sub` claim.

### Status bar meter

- Shows current spend, monthly cap percentage, and recent throughput (for example, `AI $2.27/$200 (1.1%) · 72 tok/s`).
- Switches to warning styling at 85%+ and error styling at 100%.
- Hovering displays Daily and Monthly personal allowance bars plus prompt cache hit rate (and a quiet non-dollar notice only if a shared guardrail is actively throttling); clicking opens the Usage Monitor.
- Configure density with `agyConnect.statusBarFormat` (`detailed`, `compact`, or `minimal`).

### Activity Bar sidebar (`AI Enterprise Gateway Usage`)

Open from the Activity Bar or as a pop-out tab via **AI Enterprise Gateway: Open Usage Monitor**. The view adapts to VS Code Light and Dark themes and shows:

- `Today`, `Month`, and `14d` window switcher with total tokens, spend, cache hit rate, and live `tok/s`.
- 4-segment token breakdown (**Uncached Input**, **Cached Input**, **Thinking**, **Output**) with cache dollar savings.
- Personal allowances only (**Today** and **This month**) with reset countdown, a quiet non-dollar notice when a shared pool guardrail is active, and a 14-day daily burn chart with a dashed daily allowance reference line.
- Top models, top tools, recent metadata-only calls (model, budget action, cache %, `tok/s`, tokens, cost), and enrolled devices (`THIS DEVICE`).
- Quick actions for **Request Top-Up**, **Copy CLI Command** (`agy-connect usage`), and **Connection Status**.

### Threshold alerts and shared CLI polling

- **Deduplicated alerts:** Fires at most one alert per scope and billing cycle at **70%**, **85%**, **90%** (auto-downgrade), and **100%** (hard stop), with **Open Usage Monitor** and **Request Top-Up** actions. State resets when a top-up raises your cap or a new cycle begins; mute anytime with `agyConnect.usageAlertsEnabled`.
- **Single local usage endpoint:** Both the extension proxy and the standalone Go daemon expose `GET http://127.0.0.1:<port>/_agy_connect/usage`, authenticated via `X-AGY-Local-Secret`.
- **No duplicate polling:** Whichever process owns port `8787` runs the single passive SSE wire tap (last 50 metadata-only calls) and adaptive cloud poller (`5m` idle, shortening to `30s` near caps, plus a `2s` post-call refresh). If a healthy CLI daemon for the same `deviceId` is already running, the extension reads from it directly.

## Permanent refresh error handling

When the token broker returns a permanent error, the proxy responds with plain-language JSON and the portal URL instead of masking it as `502`. It caches the failure for 60 seconds, exposes `lastErrorCode` and `lastErrorMessage` on `/healthz` and `/_agy_connect/health`, and switches the status bar to `$(warning) AI Gateway: Reconnect Required`.

| HTTP Status | Broker Error Codes | Meaning |
| :--- | :--- | :--- |
| `401` | `DEVICE_REVOKED`, `INVALID_REFRESH_TOKEN`, `TOKEN_REUSE_DETECTED` | Device was revoked, the saved refresh token is no longer valid, or a stale refresh token was replayed; sign in again from the portal. |
| `403` | `COHORT_EXPIRED`, `USER_INACTIVE`, `BROKER_DISABLED` | Grant window ended, account was deactivated, or broker access was disabled by an admin. |

## Commands

| Command ID | Title | Description |
| :--- | :--- | :--- |
| `agyConnect.connect` | AI Enterprise Gateway: Sign In & Connect | Quick menu to enroll with a code, open the portal, or view status |
| `agyConnect.connectWithCode` | AI Enterprise Gateway: Connect with Link or Code | Enroll by pasting a full `antigravity://` / `vscode://` link or a bootstrap code |
| `agyConnect.openUsageMonitor` | AI Enterprise Gateway: Open Usage Monitor | Focus the AI Enterprise Gateway Usage sidebar panel (or open it in an editor tab) |
| `agyConnect.openCopilotChat` | AI Enterprise Gateway: Open Copilot Chat | Open GitHub Copilot Chat, or sign in first if you are signed out |
| `agyConnect.startCopilotCli` | AI Enterprise Gateway: Start Copilot CLI | Open a terminal with the command to start the GitHub Copilot CLI using a company model |
| `agyConnect.refreshUsage` | AI Enterprise Gateway: Refresh Usage | Force an immediate usage sync from the gateway |
| `agyConnect.requestTopUp` | AI Enterprise Gateway: Request Budget Top-Up | Open the Developer Portal top-up flow in your browser |
| `agyConnect.status` | AI Enterprise Gateway: Connection & Usage Status | View user, team, grant expiry, proxy health, backup state, and 1-click revert |
| `agyConnect.revert` | AI Enterprise Gateway: Disconnect & Restore Original Config | Revoke device (best-effort), stop proxy, clear secrets, and restore `~/.gemini/config/config.json` and Copilot CLI `providers.json` |

## Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| `agyConnect.trustedBrokerHosts` | `[]` | Optional allowlist of trusted broker hostnames (exact match or `*.example.com` wildcard suffix) |
| `agyConnect.defaultBrokerUrl` | `""` | Default Token Broker base URL |
| `agyConnect.defaultGatewayUrl` | `""` | Optional default Gateway base URL override |
| `agyConnect.localPort` | `8787` | Local `127.0.0.1` loopback proxy port (matches `agy-connect` default) |
| `agyConnect.autoRestartAntigravity` | `true` | Restart Antigravity after you sign in or out. Most versions need all extensions in the window to restart. Turn off to be asked first |
| `agyConnect.usageAlertsEnabled` | `true` | Show deduplicated notifications at 70%, 85%, 90%, and 100% of a budget cap |
| `agyConnect.statusBarFormat` | `"detailed"` | Status bar density: `detailed` (`$2.27/$200 (1.1%) · 72 tok/s`), `compact` (`$2.27 (1.1%)`), or `minimal` (`1.1%`) |
| `agyConnect.usageRefreshSeconds` | `0` | Cloud usage polling override in seconds (`0` = automatic adaptive cadence between `30s` and `5m`; non-zero values accept `15s` to `3600s`) |

## Local verification & VSIX packaging

```bash
cd client/agy-connect-vscode

# Run built-in Node test suite (zero external dependencies)
npm test

# Build reproducible .vsix package (defaults to dist/agy-connect.vsix)
node scripts/build_vsix.mjs

# Optional custom output path
node scripts/build_vsix.mjs --out /tmp/agy-connect.vsix

# Test the package in a real VS Code with Antigravity and a mock gateway (Node 24; downloads both on first run)
node test/e2e/run.mjs --vsix dist/agy-connect.vsix
```

See [Admin & Developer Onboarding](../../docs/onboarding.md) and [Citizen & Public-Sector Programs](../../docs/citizen-programs.md) for deployment and distribution details.
