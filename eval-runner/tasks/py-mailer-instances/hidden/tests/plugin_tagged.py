"""A plugin that registers through a helper and also imports another plugin."""

import mailer
from tests import plugin_helper
from tests import plugin_leaf  # noqa: F401  separate plugin

plugin_helper.add_stamp("tagged", order=20)


@mailer.before_send(order=25)
def own_stamp(message):
    message.body += " [own]"


def register_later(label="later"):
    """Called after import (or inside a handler); must not become part of this plugin."""
    return plugin_helper.add_stamp(label, order=95)
