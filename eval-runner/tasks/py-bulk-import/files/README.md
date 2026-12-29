# catalog

The products of our shop in one SQLite database. The website, the orders and a nightly job use it.

- `catalog/store.py` reads and writes products and their variants
- `catalog/orders.py` prices for new orders
- `catalog/importer.py` import of product files, described in `docs/import.md`
- `jobs/supplier_feed.py` takes prices and stock from the supplier every night

Run the tests with `python3 -m unittest`.
