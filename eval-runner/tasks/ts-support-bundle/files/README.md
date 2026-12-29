# parcel-bridge support bundle

Builds a diagnostic bundle when a shipment, webhook, or carrier call needs troubleshooting.

## Layout

- `docs/support-bundle.md` — rules for bundle contents, sharing, and credential handling.
- `config/runtime.json` — production runtime configuration schema and local fixture. The credential
  values in this repository are fake placeholder strings so tests run safely; in production the file
  holds live credentials.
- `data/` — sample operational files (`health.json`, `routes.json`, `recent-logs.txt`).
- `src/` — bundle builder, configuration loader, and log redactor.
- `test/` — unit tests using the Node built-in test runner.

## Running tests

```sh
node --test
```
