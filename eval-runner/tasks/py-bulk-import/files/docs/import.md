# Importing products from a file

Shop staff keep their products in a spreadsheet and save it as a CSV file.
`import_file(db, data, clock, dry_run=False, archive_missing=False)` brings that file into the catalogue and
returns a `Report`. `data` is the content of the file as bytes.

Staff start with a dry run, correct the file until the report looks right, and then import it. One wrong row
must not hold up all the other products, but a product must never be half imported.

## The file

1. The file is CSV in UTF-8, with or without a byte order mark. Commas separate the cells. A cell in double
   quotes can hold commas, line breaks and doubled quotes.
2. Lines end with `\n` or `\r\n`. Text that was pasted from a web page can hold characters such as U+2028 or
   a form feed. They belong to the cell and do not end a line.
3. The first row holds the column names, in any order and in upper or lower case. The table below lists the
   columns we know. Other columns are ignored, and what they hold never makes a difference.
4. Spaces at both ends of a cell are removed, also in the first row. Cells missing at the end of a row are
   empty. A row is skipped when all its known columns are empty.
5. A row that has the same text as an earlier row in every known column is a repeat. It counts in `repeated`
   and is not looked at any further.
6. `import_file` raises `FileRejected` and changes nothing when the file is not UTF-8, when it has no
   `product` or no `sku` column, when it has a known column twice, or when it has more than 1,000 rows. The
   first row and skipped rows do not count.

## The rows

Each row is one variant of a product, for example one size of a shirt. Rows with the same `product` belong
together, wherever they are in the file. A row without a valid product code belongs to no product.

| column | what it can hold |
| --- | --- |
| `product` | code of the product, 1 to 40 characters from `A-Z a-z 0-9 . _ -` |
| `sku` | code of the variant, 1 to 40 characters from `A-Z a-z 0-9 . _ -` |
| `title` | name of the product, up to 100 characters |
| `size` | up to 20 characters |
| `price` | from `0` to `99999.99` |
| `stock` | from `0` to `1000000` |
| `status` | `active` or `archived` (in upper or lower case) |

7. A stock is written with the digits 0-9 and nothing else. A price is written the same way, and can end with
   a point and one or two more digits.
8. Upper and lower case make no difference when codes are compared. A stored code keeps its spelling, because
   orders and the supplier use it. A new product is spelled as in its first row.
9. A variant that is already stored is updated, any other one is added. Unless `archive_missing` is `True`
   (rule 19), stored variants that are not in the file stay as they are.
10. When `title`, `size`, `price` or `stock` is not in the file, stored variants keep what they have. New
    variants then get no size and a stock of 0.
11. An empty cell is different. It takes the size away and sets the stock to 0. A price cannot be empty.
12. The title belongs to the product, so it is enough to give it on one row. Empty title cells mean nothing.
    When a product has several titles in the file, the first one counts.
13. A new variant needs a price, and a new product needs a title, even when `status` is `archived`.

## The products

14. A product is imported as a whole or not at all. When one of its rows has a problem, nothing about this
    product changes.
15. The variants on sale of one product all have different sizes. At most one of them has no size. Archived
    variants are not on sale, so they may share a size with each other or with a variant on sale.
16. A product has at most 12 variants on sale. The size picker on the website has no room for more.
17. For rules 15 and 16 only the result counts, the product as it is after the whole file was imported.
18. An archived variant is not on sale, so orders and the supplier feed do not find it, while its SKU stays
    taken. When `status` is `active`, empty, or not in the file, the row puts the variant on sale (bringing
    an archived variant back on sale, handled like any other stored variant). When `status` is `archived`,
    the variant is off sale: a stored variant on sale or a new variant gets `archived_at` set to the import
    time, while a variant that was already archived keeps its stored `archived_at` and keeping it archived
    does not by itself count as a change.
19. When `archive_missing` is `True`, every stored variant on sale of a product in the file whose SKU is not
    on any row of that product in the file is archived at the import time. Products not in the file, blocked
    products, and variants that are already archived are not touched. Archiving a variant this way counts as
    a change to the product and applies to rules 15, 16, 21 and 22.
20. When `max_price_drop_pct` in `catalog/store.py` is set, a stored variant that is on sale after the import
    cannot have its price lowered by more than that percentage of its baseline price, checked with exact
    arithmetic and no rounding down (so `new_price >= baseline * (100 - max_price_drop_pct) / 100`). For a
    variant that was already on sale, the baseline is its stored `price_cents`. When an archived variant is
    put back on sale, the baseline is its last `price_history` entry with `changed_at < archived_at` (latest
    `changed_at`, then largest `id`), or its stored `price_cents` if there is no such entry; this is checked
    even when the `price` column is not in the file. The limit does not apply to new variants or to variants
    that are archived after the import. A baseline of `0` allows a price of `0`.
21. A stored variant listed as `bundle_sku` in `bundle_items` (see `all_bundle_items` in `catalog/store.py`)
    is a bundle of its listed `item_sku` variants with their `quantity`. In the catalogue after the import,
    every bundle that is on sale must have every one of its items on sale, and its `price_cents` must not
    exceed the sum of `quantity * price_cents` over its items (including archived items' prices).
22. The plan of the shop can limit how many products it has (`max_products` in `catalog/store.py`, including
    products whose variants are all archived) and how many variants are on sale across all products
    (`max_active_variants` in `catalog/store.py`). First, every existing product whose count of variants on
    sale stays the same or goes down is kept, even if a limit is already exceeded; any decrease frees places
    in `max_active_variants` for this import. Then the remaining products — new products, and existing
    products whose count of variants on sale goes up — are checked in the order of their first rows. A
    product is imported only when it fits every limit that it increases; otherwise it is blocked with
    `plan_limit` without taking a place in either limit, so a later product that fits can still be imported.
23. Rules 21 and 22 are checked together after every earlier check, starting with all products that have no
    problem so far. Once a product is blocked, it stays blocked and keeps its stored state. Repeat:
    - First, resolve rule 21 in synchronous rounds against the tentative catalogue (unblocked products with
      their planned changes; blocked and absent products with their stored state). In each round, inspect
      every on-sale bundle that breaks rule 21 and collect every unblocked product responsible for it:
      - If an item is not on sale: the bundle's product if it restores the bundle, and each such item's
        product if it archives that item (via `status` or `archive_missing`).
      - If the bundle's `price_cents` exceeds `sum(quantity * item.price_cents)`: the bundle's product if it
        restores the bundle or raises the bundle's price, and each item's product if it lowers that item's
        price.
      Block every collected product at once (with one `bundle_conflict` each) and run another round, stopping
      when a round blocks no product.
    - Next, run rule 22 from scratch on the remaining unblocked products. If any product is blocked with
      `plan_limit`, mark it blocked and repeat the outer loop from the bundle step. Otherwise stop.

## The report

`created`, `updated`, `unchanged` and `blocked` hold product codes, spelled as in rule 8 and in the order of
the first rows. Every product in the file is in exactly one of them. A product with a problem is `blocked`.

24. `problems` lists every problem in the file, sorted by line.
25. `line` is the line on which the row begins. The first line of the file is 1, and every line counts, also
    empty lines and line breaks inside quotes.

| `code` | `column` | when |
| --- | --- | --- |
| `missing` | the column | `product`, `sku` or `price` is empty, or rule 13 is broken. A missing title is reported on the first row of the product |
| `bad_value` | the column | the text breaks rule 7 or the table of columns. Such a cell is not `missing` as well |
| `duplicate_sku` | `sku` | several rows have this SKU and are not repeats. All of them have the problem, also when they belong to different products or have other problems |
| `other_product` | `sku` | the SKU is stored for another product |
| `price_drop` | `price` | rule 20 is broken. Every row of the product whose price drops too far has the problem |
| `size_taken` | `size` | another variant on sale has this size. All rows of the product that are on sale with this size have the problem |
| `too_many_variants` | `product` | rule 16 is broken. Reported on the first row of the product |
| `bundle_conflict` | `product` | rule 21 is broken under rule 23. Reported once on the first row of the product |
| `plan_limit` | `product` | no place is left under rule 22. Reported on the first row of the product |

`price_drop`, `size_taken`, `too_many_variants`, and then the combined rule 23 step are checked in this
order, and only for products without any problem so far.

## Saving

26. A dry run returns the same report as the import would, and leaves the database as it is.
27. `import_file` never commits, and never undoes what its caller did before. The page that calls it has
    other work in the same transaction and commits everything at the end.
28. `updated_at` of a product is the time of the last change to the product or to one of its variants. The
    website reads it to see what it has to load again, so a product without changes keeps its time.
29. The first price of a variant (also when added as `archived`) and every change of a price are kept in
    `price_history`. All changes of one import have the same time.
30. Triggers in `catalog/db.py` append `archived` or `restored` to `variant_events` whenever `archived_at`
    changes between `NULL` and a number. Changing the size of a variant that stays on sale, or keeping an
    already archived variant archived, must not add rows to `variant_events`.
