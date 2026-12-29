class BadRequest(Exception):
    """The caller sent an invalid parameter. The message is returned as `error`."""


class Forbidden(Exception):
    """The caller is not allowed to perform the requested operation."""


class NotFound(Exception):
    """The requested action or saved report is not available."""
