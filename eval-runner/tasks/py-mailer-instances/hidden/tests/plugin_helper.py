"""A helper module used by plugins. It registers nothing on its own when imported."""

import mailer


def add_stamp(label, order=0):
    @mailer.before_send(order=order)
    def stamp(message):
        message.body += f" [{label}]"

    return stamp
