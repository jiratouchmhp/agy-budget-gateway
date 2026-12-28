# bankfeed

Reads bank statement files and books them into the ledger.

- `bankfeed/parser.py` reads one file, see `docs/format.md`
- `bankfeed/importer.py` skips what was booked before
- `bankfeed/ledger.py` keeps balances

Run the tests with `python3 -m unittest`.
