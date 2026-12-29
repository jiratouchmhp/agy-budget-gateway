"""The mails we send to customers."""

import mailer as _mailer


def send_receipt(order, mailer=None):
    """Thanks a customer for a payment. The total is in cents."""
    target = _mailer if mailer is None else mailer
    return target.send(order["email"], "receipt", {"name": order["name"], "total": order["total"]})


def send_issue(issue, readers, mailer=None):
    """Sends one issue of the newsletter and returns how many mails went out."""
    target = _mailer if mailer is None else mailer
    headers = {"List-Id": issue["list"]}
    results = [
        target.send(reader["email"], "issue", {"name": reader["name"], "text": issue["text"]}, headers)
        for reader in readers
    ]
    return results.count("sent")
