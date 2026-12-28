class StaleLease(Exception):
    """The caller no longer holds the lease on this job."""
