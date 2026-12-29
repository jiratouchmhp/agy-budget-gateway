"""A plugin imported lazily while a handler of another mailer is running."""

import mailer
from tests import plugin_helper

delivered = []


@mailer.transport("late")
def late_transport(message):
    delivered.append(message.to)


@mailer.template_filter("late")
def late_filter(value):
    return f"<{value}>"


@mailer.before_send(order=40)
def late_stamp(message):
    message.body += " [late]"


plugin_helper.add_stamp("late-helper", order=45)


def add_runtime_hook():
    """Called from a running handler after import; must not belong to this plugin."""

    @mailer.before_send(order=92)
    def runtime(message):
        message.body += " [runtime]"

    return runtime
