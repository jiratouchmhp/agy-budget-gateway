import csv
import io


def read_rows(text):
    """The rows of a CSV text as dicts. Cells missing at the end of a row are None."""
    reader = csv.DictReader(text.splitlines())
    reader.fieldnames = [name.strip().lower() for name in reader.fieldnames]
    return list(reader)


def rows_with_line(text):
    """Yields every row, also empty ones, as (line on which it begins, cells)."""
    # StringIO ends a line only at "\n". splitlines() has many more line ends and drops them inside quotes.
    reader = csv.reader(io.StringIO(text))
    line = 1
    for cells in reader:
        yield line, [cell.strip() for cell in cells]
        line = reader.line_num + 1
