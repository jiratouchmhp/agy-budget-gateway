"""A second plugin imported by plugin_tagged.py. Its handlers belong only to this module."""

import mailer

delivered = []


@mailer.transport("leaf")
def leaf_transport(message):
    delivered.append(message.to)


@mailer.before_send(order=80)
def leaf_stamp(message):
    message.body += " [leaf]"
