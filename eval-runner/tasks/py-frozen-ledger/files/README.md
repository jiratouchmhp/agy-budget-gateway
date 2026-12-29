# ledger

Small package that posts journal entries, applies currency rounding, and builds CSV ledger exports
with a summary and SHA-256 manifest.

```python
from datetime import date
from ledger import export_ledger, load_entries

entries = load_entries()
result = export_ledger(entries, period="2026-03", as_of=date(2026, 3, 31))
print(result.manifest.sha256)
print(result.csv_text)
```

See `docs/ledger-export.md` for the rounding, export format, and audit freeze rules.

Run the tests with:

```sh
python3 -m unittest
```
