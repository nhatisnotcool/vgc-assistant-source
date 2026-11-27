"""Shared sample-weight policy for replay sources."""

def ladder_sample_weight(rating):
    """Return an initial sampling weight for a public ladder replay.

    These weights prioritize stronger-rated games; they do not assert that
    every action in a higher-rated replay is correct.
    """
    try:
        value = float(rating)
    except (TypeError, ValueError):
        return 1.0
    if value >= 2000:
        return 3.0
    if value >= 1800:
        return 2.0
    if value >= 1600:
        return 1.5
    return 1.0
