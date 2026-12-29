# deskreport

Report preview and CSV export for a multi-organisation helpdesk backed by SQLite.

`handle(db, user, action, params)` in `deskreport/api.py` is the entry point called by the web
server. `params` comes straight from the browser as decoded JSON, so its keys and values cannot be
trusted.

- `deskreport/api.py` action dispatch and error responses
- `deskreport/db.py` SQLite schema and connection helper
- `deskreport/query.py` filtering, visibility, sorting, paging and totals
- `deskreport/export.py` CSV output, formula handling and download file names
- `deskreport/reports.py` saving, listing and running saved reports
- `deskreport/digest.py` nightly summary helper used by the archive job
- `docs/export-security.md` access, query, masking and export rules

Run the tests with `python3 -m unittest`.
