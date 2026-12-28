class Ledger:
    """Balance and booked references for one account."""

    def __init__(self, balance_cents: int = 0) -> None:
        self.balance_cents = balance_cents
        self.refs = set()

    def book(self, entry) -> None:
        self.refs.add(entry.ref)
        self.balance_cents += entry.amount_cents
