class BadRequest(Exception):
    """The caller sent something wrong. The text is shown to them."""


class NotFound(Exception):
    pass
