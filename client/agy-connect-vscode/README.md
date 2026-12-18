# Antigravity Zero-Key Connect (`gov-agy.agy-connect`)

Official VS Code / Antigravity IDE extension for zero-key-exposure ES256 + RFC 9449 DPoP connectivity to Antigravity Enterprise & Government Citizen AI Grants — with built-in individual usage monitoring (v1.1.0), automatic pre-install backup, and 1-click config revert.

## Why this extension

- **Zero static API keys on disk:** Generates an EC P-256 device keypair locally, stores only the device keypair and rotating refresh token in OS Keychain via VS Code `SecretStorage`, and keeps short-lived `agy_bt_<jwt>` access tokens strictly in RAM.
- **Built-in individual usage monitoring (v1.1.0):** Tracks your personal spend, token anatomy, budget headroom, and active generation speed right in the IDE — reusing your existing DPoP device session with zero extra login and zero prompt storage.
- **Zero external npm dependencies:** Implemented exclusively with Node.js >= 20 built-ins (`node:crypto`, `node:http`, `node:https`, `node:fs`, `node:path`, `node:os`, `node:url`, `node:zlib`) for deterministic offline builds and minimal supply-chain surface.
- **Hardened 127.0.0.1 loopback proxy:** Enforces loopback-only binding, DNS-rebinding (`Host`) and CSRF (`Origin` / `Sec-Fetch-Site`) checks, constant-time `X-AGY-Local-Secret` validation, `deviceId` port-ownership detection (falling back to an ephemeral port with its own `X-AGY-Local-Secret` on conflict), single-flight refresh token rotation, actionable `401`/`403` permanent refresh errors with 60-second backoff and live status bar updates, unbuffered SSE streaming, live `allowedModels` sync, and `/agy-otel/*` OTLP telemetry forwarding.
- **Automatic backup, surgical revert & uninstall cleanup:** Snapshots `~/.gemini/config/config.json` once to `~/.config/antigravity/backups/original-config.json` before first modification (compatible with the standalone `agy-connect` CLI). Reverting—or uninstalling the extension via the `vscode:uninstall` hook (`src/uninstallHook.js`)—restores the exact original file, deletes it if created fresh, or surgically strips only `gateway` and `models` while preserving newer user keys (such as `plugins`).

## Enrollment flows

1. **1-click deep link from Citizen / Enterprise Portal:**
   ```text
   antigravity://gov-agy.agy-connect/enroll?code=<bootstrapCode>&broker=<https://broker-url>&gateway=<https://gateway-url>
   ```
   The extension validates the scheme, enrollment code format, HTTPS URLs (no embedded credentials), and `agyConnect.trustedBrokerHosts` pinning, then displays a modal confirmation dialog clearly labeled **Verified Trusted Host** (when pinned) or **Unverified Host** (warning modal with **Cancel** as the default safe option when `trustedBrokerHosts` is empty) before modifying any files.
2. **Paste Full Deep Link or Manual Enrollment Code:**
   Run **Antigravity Connect: Connect with Enrollment Code** (`agyConnect.connectWithCode`) from the Command Palette and paste either a full `antigravity://...` / `vscode://...` enrollment link (auto-parsed without a separate Broker URL prompt) or a 5-minute single-use bootstrap code (using `agyConnect.defaultBrokerUrl` when set, or prompting for the Broker URL only when needed).

## Individual usage monitoring (v1.1.0)

Once connected, the extension monitors your own usage automatically using the existing ES256 + DPoP device session (`GET <brokerUrl>/me/usage`, strictly scoped to your `sub` claim). Neither the local proxy nor the sidebar ever stores prompt text, response bodies, or tokens.

- **Live Status Bar meter:** Displays your current spend, monthly cap percentage, and recent throughput (`AGY $2.27/$200 (1.1%) · 72 tok/s`), shifting to warning/error styling at 85%+ and 100%. Hovering shows Daily, Monthly, and Team ASCII quota bars plus prompt cache hit rate; clicking opens the Usage Monitor. Control density with `agyConnect.statusBarFormat` (`detailed`, `compact`, or `minimal`).
- **Activity Bar sidebar panel (`Antigravity Usage`):** Opens directly from the Activity Bar (or as a pop-out tab via **Antigravity Connect: Open Usage Monitor**) and adapts automatically to VS Code Light and Dark themes:
  - `Today`, `Month`, and `14d` window switcher with total tokens, spend, cache hit rate, and live `tok/s`.
  - 4-segment token anatomy bar (**Uncached Input**, **Cached Input**, **Thinking**, **Output**) with cache dollar savings.
  - Daily Personal, Monthly Personal, Team Pool, and BU Pool budget bars with 70/85/90/100% markers, reset countdown, and a 14-day daily burn bar chart.
  - Top models, top tools, recent metadata-only calls (model, budget action, cache %, `tok/s`, tokens, cost), and enrolled devices (`THIS DEVICE`).
  - One-click **Request Top-Up** (opens the Developer Portal top-up flow), **Copy CLI Command** (`agy-connect usage`), and **Connection Status** actions.
- **Budget threshold alerts:** Fires at most one notification per scope and billing cycle when crossing **70%**, **85%**, **90%** (auto-downgrade), or **100%** (hard stop), with **Open Usage Monitor** and **Request Top-Up** quick actions. Alert state resets automatically when a top-up increases your cap or a new billing cycle begins, and can be muted via `agyConnect.usageAlertsEnabled`.
- **Zero-duplicate-polling with the standalone `agy-connect` CLI:** Both the extension's in-process loopback proxy and the standalone Go `agy-connect` daemon expose `GET http://127.0.0.1:<port>/_agy_connect/usage` (authenticated via `X-AGY-Local-Secret`). Whichever process owns port `8787` runs the single passive SSE wire tap (last 50 metadata-only calls) and adaptive burn-rate cloud poller (`5m` idle, shortening to `30s` as headroom tightens, plus a `2s` debounced refresh after each call). If a healthy `agy-connect` daemon for the same `deviceId` is already running, the extension reads directly from its local endpoint instead of starting a second poller.

## Runtime resilience & live sync

- **Port ownership guard:** Before reusing an existing healthy daemon on `agyConnect.localPort`, the extension verifies that `/healthz` reports the same `deviceId`. If another device owns that port, the in-process proxy binds an ephemeral port (`0`), updates `~/.gemini/config/config.json` with its own `X-AGY-Local-Secret`, and logs the fallback.
- **Actionable refresh errors & status bar:** Permanent broker errors (`DEVICE_REVOKED`, `TOKEN_REUSE_DETECTED` → `401`; `COHORT_EXPIRED`, `USER_INACTIVE`, `BROKER_DISABLED` → `403`) return plain-language JSON remediation with the portal URL (never masked as `502`), cache the failure for 60 seconds, expose `lastErrorCode` and `lastErrorMessage` on `/healthz` and `/_agy_connect/health`, and immediately switch the status bar to `$(warning) AI Grant: Re-enroll Required`.
- **Live allowed-model sync:** When `/bootstrap/complete` or `/token/refresh` returns `allowedModels`, `models.list` in `~/.gemini/config/config.json` is updated atomically without disturbing the original backup manifest.

## Commands

| Command ID | Title | Description |
| --- | --- | --- |
| `agyConnect.connect` | Antigravity Connect: Sign In & Connect | Quick menu to enroll with code, open portal, or view status |
| `agyConnect.connectWithCode` | Antigravity Connect: Connect with Enrollment Code | Enroll by pasting a full `antigravity://` / `vscode://` link or a bootstrap code |
| `agyConnect.openUsageMonitor` | Antigravity Connect: Open Usage Monitor | Focus the Antigravity Usage sidebar panel (or open it in an editor tab) |
| `agyConnect.refreshUsage` | Antigravity Connect: Refresh Usage | Force an immediate DPoP-authenticated usage sync from the gateway |
| `agyConnect.requestTopUp` | Antigravity Connect: Request Budget Top-Up | Open the Developer Portal top-up request flow in your browser |
| `agyConnect.status` | Antigravity Connect: Connection & Grant Status | View user, team, grant expiry, proxy health, backup state, and 1-click revert |
| `agyConnect.revert` | Antigravity Connect: Disconnect & Restore Original Config | Revoke device (best-effort), stop proxy, clear secrets, and restore `~/.gemini/config/config.json` |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `agyConnect.trustedBrokerHosts` | `[]` | Optional allowlist of trusted broker hostnames (exact match or `*.go.th` wildcard suffix) |
| `agyConnect.defaultBrokerUrl` | `""` | Default Token Broker base URL |
| `agyConnect.defaultGatewayUrl` | `""` | Optional default Gateway base URL override |
| `agyConnect.localPort` | `8787` | Local `127.0.0.1` loopback proxy port (matches `agy-connect` default) |
| `agyConnect.usageAlertsEnabled` | `true` | Show deduplicated notifications when crossing 70%, 85%, 90%, or 100% of a budget cap |
| `agyConnect.statusBarFormat` | `"detailed"` | Status bar display density: `detailed` (`$2.27/$200 (1.1%) · 72 tok/s`), `compact` (`$2.27 (1.1%)`), or `minimal` (`1.1%`) |
| `agyConnect.usageRefreshSeconds` | `0` | Override cloud usage polling interval in seconds (`0` = automatic adaptive cadence between `30s` and `5m`; non-zero values floor at `15s` up to `3600s`) |

## Local verification & VSIX packaging

```bash
cd client/agy-connect-vscode

# Run built-in Node test suite (zero external dependencies)
node --test test/extension.test.mjs

# Build deterministic .vsix package (defaults to dist/agy-connect.vsix)
node scripts/build_vsix.mjs

# Optional custom output path
node scripts/build_vsix.mjs --out /tmp/agy-connect.vsix
```
