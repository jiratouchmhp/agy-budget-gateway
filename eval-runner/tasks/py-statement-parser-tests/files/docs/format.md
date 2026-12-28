# Statement files

Plain text, one record per line, fields separated by `;`.

```
# Example Bank, account 12-345
opening;1,000.00
date;ref;text;amount
01/03/26;R1;Coffee;12.50-
02/03/2026;R2;Salary;2,000.00
closing;2,987.50
```

## Amounts: `parse_amount(text)`

Returns whole cents as an `int`, or `None` when the text is empty or only spaces.

- A point starts the cents. There are either exactly two digits after it, or no point at all:
  `7` is 700 cents. `7.5` and `7.505` are errors.
- Commas may group thousands. If there are commas, every group after the first has exactly three
  digits: `1,234.00` is fine, `12,34.00` is an error.
- An amount is negative when it has a minus in front (`-5.00`), a minus behind (`5.00-`), is in
  brackets (`(5.00)`) or ends in `DR` (`5.00 DR`). `CR` at the end means positive.
- Only one of these marks may be used. Two marks, such as `-5.00 DR` or `(5.00-)`, are an error.
- `CR` and `DR` may be written in lower case and with or without a space before them.
- Every error is a `ValueError`.

## Dates: `parse_date(text)`

Day first: `DD/MM/YYYY` or `DD/MM/YY`. Two-digit years 00 to 68 mean 2000 to 2068, and 69 to 99 mean
1969 to 1999. A date that does not exist is a `ValueError`. Returns `datetime.date`.

## Files: `parse_statement(text)`

Returns a `Statement` with `opening_cents`, `closing_cents` and `entries`, in file order.

- Empty lines and lines that start with `#` are skipped anywhere in the file.
- The first record is `opening`, the second is the header line `date;ref;text;amount`, the last is
  `closing`.
- Spaces around fields are removed. The text field may be empty.
- Some banks repeat a record when a page breaks. An entry with a `ref` that was seen before in the
  file is left out and does not count toward the balance.
- Opening balance plus all entries must equal the closing balance.
- Any problem raises `StatementError`, a kind of `ValueError`. Its `line` is the number of the line in
  the file, counting from 1 and counting skipped lines too. A wrong balance is reported on the
  `closing` line. When the file ends without `closing`, `line` is the number of the last line that
  is not empty.
