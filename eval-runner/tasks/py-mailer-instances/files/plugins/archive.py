"""Sends a copy of every mail to the archive."""

from mailer import before_send, send
from mailer.settings import get_settings

ARCHIVE = "archive@example.com"


@before_send(order=90)
def archive(message):
    if message.to != ARCHIVE:
        send(ARCHIVE, "copy", {"to": message.to, "body": message.body})
        message.headers["X-Archived-By"] = get_settings()["sender"]
