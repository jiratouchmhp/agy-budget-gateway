"""The mails we send to customers."""

import mailer


def send_receipt(order):
    """Thanks a customer for a payment. The total is in cents."""
    return mailer.send(order["email"], "receipt", {"name": order["name"], "total": order["total"]})


def send_issue(issue, readers):
    """Sends one issue of the newsletter and returns how many mails went out."""
    headers = {"List-Id": issue["list"]}
    results = [
        mailer.send(reader["email"], "issue", {"name": reader["name"], "text": issue["text"]}, headers)
        for reader in readers
    ]
    return results.count("sent")
