"""Filters for templates: `{total|money}` and `{name|title}`."""

import mailer


@mailer.template_filter("money")
def money(cents):
    """Replaces the built-in filter, which leaves out the currency."""
    return f"{cents / 100:.2f} {mailer.get_settings()['currency']}"


mailer.template_filter("title")(str.title)
