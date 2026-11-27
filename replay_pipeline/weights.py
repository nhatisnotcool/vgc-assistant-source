"""Shared sample-weight policy for replay sources."""

def ladder_sample_weight(rating):
    """Prioritize stronger-rated games without treating actions as expert labels."""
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

def duration_sample_weight(turns):
    """Softly downweight very short games; never reward length without limit.

    Short games can still contain valuable tactics, so the penalty is modest.
    Seven or more turns receive neutral duration weight.
    """
    try:
        count = int(turns)
    except (TypeError, ValueError):
        return 1.0
    if count < 4:
        return 0.65
    if count < 7:
        return 0.85
    return 1.0
