from dataclasses import dataclass

MINUTE = 60
HOUR = 60 * MINUTE


@dataclass(frozen=True)
class Settings:
    """Agreed with operations. Times are in seconds. docs/delivery.md says what each one does."""

    first_wait: float = 10
    max_wait: float = 1 * HOUR
    max_retry_after: float = 6 * HOUR
    pause_after: int = 5
    first_pause: float = 15 * MINUTE
    max_pause: float = 4 * HOUR
    max_attempts: int = 8
    max_age: float = 24 * HOUR
