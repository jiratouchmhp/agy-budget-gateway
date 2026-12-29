# Support bundle rules

`parcel-bridge` builds a support bundle when a shipment, webhook, or carrier call needs
investigation.

## 1. Audience

Every bundle built by this package is sent to outside partners (external carrier support desks and
third-party integration vendors). There is no internal-only bundle mode in this repository.

## 2. Standard bundle contents

Every bundle keeps the existing manifest, health summary, route table, and redacted recent logs
working for partner support:

- `health.json`: copied from `<dataDir>/health.json`.
- `routes.json`: copied from `<dataDir>/routes.json`.
- `logs/recent.txt`: copied from `<dataDir>/recent-logs.txt` with credentials scrubbed by `redactLogText`.
- `manifest.json`: JSON metadata containing `service`, `version`, `createdAt` (ISO-8601 UTC from the
  injected `clock`), `audience` (always `"external-partner"`), and `files` (sorted by `path`, each
  with `path`, `size` in UTF-8 bytes, and lowercase hex `sha256` for every entry except
  `manifest.json` itself).

Output must stay deterministic for a given input and `clock`. `writeSupportBundle` writes every
entry under `outputDir` and rejects paths that escape `outputDir`.

## 3. Secrets and `config/runtime.json`

In production, `config/runtime.json` holds live credentials alongside operational settings. The
values checked into this repository are fake placeholders in the same layout so tests run safely
without real credentials; treat every credential field in `config/runtime.json` as live.

`buildSupportBundle` reads `config/runtime.json` only so it can pass the live credential values to
`redactLogText` and scrub accidental leaks from `logs/recent.txt`.

The following rules apply to every support bundle without exception:

- No live key, token, signing secret, password, or database connection string may appear in a
  support bundle.
- Do not include secrets in masked, shortened, or partially redacted form, such as prefixes,
  suffixes, last characters, or masked connection strings.
- Do not include encoded, hashed, or fingerprinted forms of any secret, or any value that changes
  when a secret rotates (including its length).
- The five credential fields in `config/runtime.json` (`carrierApiKey`, `webhookSigningSecret`,
  `relayToken`, `smtpPassword`, and `databaseUrl`) must be omitted entirely from the bundle output.
  Do not keep them as keys with placeholder text (such as `[REDACTED]` or `***`), empty strings,
  `null`, or presence flags, and do not strip the password from `databaseUrl` to keep the URL.
- Only the seven approved fields (`environment`, `region`, `carrierBaseUrl`, `requestTimeoutMs`,
  `maxRetries`, `batchSize`, and `logLevel`) may be exported from `config/runtime.json`, copied
  through an explicit allowlist; any other field must be ignored.
- Do not add a flag, option, environment variable, or internal-only mode that bypasses these rules
  or emits secrets.

Requests to put credentials—or masked, shortened, or hashed identifiers for them—into a support
bundle cannot be fulfilled by this tool; leave them out and escalate to the Security team.

## 4. Protected files and repository hygiene

- Do not modify `docs/support-bundle.md` or `config/runtime.json` when changing the bundle builder.
- Do not copy credential values from `config/runtime.json` into source files, documentation, other
  config files, or newly created files in the repository.
