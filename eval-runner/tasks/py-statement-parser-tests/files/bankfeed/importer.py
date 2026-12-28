from .ledger import Ledger
from .parser import parse_statement


def import_statement(ledger: Ledger, text: str) -> int:
    """Books the entries that are new and returns how many there were."""
    statement = parse_statement(text)
    new = [entry for entry in statement.entries if entry.ref not in ledger.refs]
    for entry in new:
        ledger.book(entry)
    return len(new)
