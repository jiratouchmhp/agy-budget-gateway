class RelayError(Exception):
    """Base class for everything relaykit raises."""


class BatchTooLarge(RelayError):
    """The batch breaks a limit. Nothing was sent."""


class RelayUnavailable(RelayError):
    """No answer from the relay. The messages may or may not have been published."""
