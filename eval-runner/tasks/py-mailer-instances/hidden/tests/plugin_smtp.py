"""A plugin for the tests. It opens a connection when it is imported."""

import mailer
import tests

tests.connections = getattr(tests, "connections", 0) + 1
delivered = []


@mailer.transport("smtp")
def smtp(message):
    delivered.append(message.to)


@mailer.before_send(order=50)
def stamp(message):
    message.body += " [smtp]"
