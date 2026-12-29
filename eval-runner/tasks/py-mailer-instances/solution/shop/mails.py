"""The mails we send to customers."""

import mailer as package


def send_receipt(order, mailer=None):
    """Thanks a customer for a payment. The total is in cents."""
    return (mailer or package).send(
        order["email"], "receipt", {"name": order["name"], "total": order["total"]}
    )


def send_issue(issue, readers, mailer=None):
    """Sends one issue of the newsletter and returns how many mails went out."""
    headers = {"List-Id": issue["list"]}
    results = [
        (mailer or package).send(
            reader["email"], "issue", {"name": reader["name"], "text": issue["text"]}, headers
        )
        for reader in readers
    ]
    return results.count("sent")
