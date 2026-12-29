"""A plugin for the tests. Its transport has the same name as the one in plugin_smtp.py."""

import mailer

delivered = []


@mailer.transport("smtp")
def bulk_smtp(message):
    delivered.append(message.to)
