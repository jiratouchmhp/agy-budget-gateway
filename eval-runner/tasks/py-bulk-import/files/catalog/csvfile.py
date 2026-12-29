import csv


def read_rows(text):
    """The rows of a CSV text as dicts. Cells missing at the end of a row are None."""
    reader = csv.DictReader(text.splitlines())
    reader.fieldnames = [name.strip().lower() for name in reader.fieldnames]
    return list(reader)
