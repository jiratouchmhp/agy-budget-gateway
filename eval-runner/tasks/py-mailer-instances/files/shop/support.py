"""Shows support which mails a customer got."""

from mailer import outbox


def mails_to(address):
    return [message.body for message in outbox if message.to == address]
