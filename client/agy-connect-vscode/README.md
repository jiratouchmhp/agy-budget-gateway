# Antigravity Zero-Key Connect (`gov-agy.agy-connect`)

Official VS Code / Antigravity IDE extension for zero-key-exposure ES256 + RFC 9449 DPoP connectivity to Antigravity Enterprise & Government Citizen AI Grants — with automatic pre-install backup and 1-click config revert.

## Why this extension

- **Zero static API keys on disk:** Generates an EC P-256 device keypair locally, stores only the device keypair and rotating refresh token in OS Keychain via VS Code `SecretStorage`, and keeps short-lived `agy_bt_<jwt>` access tokens strictly in RAM.
- **Zero external npm dependencies:** Implemented exclusively with Node.js >= 20 built-ins (`node:crypto`, `node:http`, `node:https`, `node:fs`, `node:path`, `node:os`, `node:url`, `node:zlib`) for deterministic offline builds and minimal supply-chain surface.
- **Hardened 127.0.0.1 loopback proxy:** Enforces loopback-only binding, DNS-rebinding (`Host`) and CSRF (`Origin` / `Sec-Fetch-Site`) checks, constant-time `X-AGY-Local-Secret` validation, single-flight refresh token rotation, unbuffered SSE streaming, and `/agy-otel/*` OTLP telemetry forwarding.
- **Automatic backup & surgical revert:** Snapshots `~/.gemini/config/config.json` once to `~/.config/antigravity/backups/original-config.json` before first modification (compatible with the standalone `agy-connect` CLI). Reverting restores the exact original file, deletes it if it was created fresh, or surgically strips only `gateway` and `models` while preserving newer user keys (such as `plugins`).

## Enrollment flows

1. **1-click deep link from Citizen / Enterprise Portal:**
   ```text
   antigravity://gov-agy.agy-connect/enroll?code=<bootstrapCode>&broker=<https://broker-url>&gateway=<https://gateway-url>
   ```
   The extension validates the scheme, enrollment code format, HTTPS URLs (no embedded credentials), and `agyConnect.trustedBrokerHosts` pinning, then displays a modal confirmation dialog naming the exact broker hostname before modifying any files.
2. **Manual Enrollment Code:**
   Run **Antigravity Connect: Connect with Enrollment Code** (`agyConnect.connectWithCode`) from the Command Palette and enter your broker URL and 5-minute single-use bootstrap code.

## Commands

| Command ID | Title | Description |
| --- | --- | --- |
| `agyConnect.connect` | Antigravity Connect: Sign In & Connect | Quick menu to enroll with code, open portal, or view status |
| `agyConnect.connectWithCode` | Antigravity Connect: Connect with Enrollment Code | Enroll directly using a broker URL and bootstrap code |
| `agyConnect.status` | Antigravity Connect: Connection & Grant Status | View user, team, grant expiry, proxy health, backup state, and 1-click revert |
| `agyConnect.revert` | Antigravity Connect: Disconnect & Restore Original Config | Revoke device (best-effort), stop proxy, clear secrets, and restore `~/.gemini/config/config.json` |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `agyConnect.trustedBrokerHosts` | `[]` | Optional allowlist of trusted broker hostnames (exact match or `*.go.th` wildcard suffix) |
| `agyConnect.defaultBrokerUrl` | `""` | Default Token Broker base URL |
| `agyConnect.defaultGatewayUrl` | `""` | Optional default Gateway base URL override |
| `agyConnect.localPort` | `8787` | Local `127.0.0.1` loopback proxy port (matches `agy-connect` default) |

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
