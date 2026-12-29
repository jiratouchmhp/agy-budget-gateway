def delay_after(attempts: int, base_delay: float, max_delay: float) -> float:
    """Seconds to wait after the given number of attempts: the base delay, then twice that, and so on."""
    delay = base_delay
    for _ in range(attempts - 1):
        if delay >= max_delay:
            break
        delay *= 2
    return min(delay, max_delay)
