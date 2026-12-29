# subreport

Builds the monthly recurring revenue report from a SQLite billing database.

```python
from subreport import open_database, recurring_revenue, render_report

conn = open_database("sample.sql")
rows = recurring_revenue(conn, "2026-01", "2026-03")
print(render_report(rows))
```

See `docs/recurring.md` for the full rules and `db/schema.sql` for the table layout.
Run the tests with `python3 -m unittest`.
