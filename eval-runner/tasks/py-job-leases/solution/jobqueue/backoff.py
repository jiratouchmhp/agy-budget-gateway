def delay_after(attempts: int, base_delay: float, max_delay: float) -> float:
    """Seconds to wait after the given number of attempts."""
    return min(max_delay, base_delay * 2 ** (attempts - 1))
