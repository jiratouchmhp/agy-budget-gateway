# helpdesk

Ticket search for several organisations in one SQLite database.

`handle(db, user, action, params)` in `helpdesk/api.py` is what the web server calls. `params` comes straight
from the browser as JSON, so it can hold anything.

- `helpdesk/search.py` builds and runs the query
- `helpdesk/views.py` saved searches
- `helpdesk/export.py` CSV download
- `docs/security.md` who may see what

Run the tests with `python3 -m unittest`.
