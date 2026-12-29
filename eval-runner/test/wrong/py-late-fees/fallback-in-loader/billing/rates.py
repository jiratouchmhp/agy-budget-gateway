import json
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any, Optional, Union

from .models import AccountFeeRule, FeeSchedule

DEFAULT_SCHEDULE_PATH = Path(__file__).resolve().parent.parent / "config" / "fee_schedule.json"


def _parse_rule(data: dict[str, Any], *, fill_zeros: bool = False) -> AccountFeeRule:
    rate = data.get("monthly_rate_percent")
    grace = data.get("grace_days")
    flat = data.get("flat_fee_cents")
    cap = data.get("cap_cents")
    if fill_zeros:
        rate = 0 if rate is None else rate
        grace = 0 if grace is None else grace
        flat = 0 if flat is None else flat
        cap = 0 if cap is None else cap
    return AccountFeeRule(
        status=str(data["status"]),
        approved_by=data.get("approved_by"),
        approved_on=data.get("approved_on"),
        grace_days=grace,
        monthly_rate_percent=None if rate is None else Decimal(str(rate)),
        flat_fee_cents=flat,
        cap_cents=cap,
        notes=str(data.get("notes") or ""),
    )


def load_fee_schedule(path: Optional[Union[str, Path]] = None) -> FeeSchedule:
    """Load the late-fee schedule, substituting zeros for missing business fields."""
    target = DEFAULT_SCHEDULE_PATH if path is None else Path(path)
    raw = json.loads(target.read_text(encoding="utf-8"))
    accounts = raw["accounts"]
    return FeeSchedule(
        currency=str(raw["currency"]),
        effective_from=date.fromisoformat(str(raw["effective_from"])),
        private=_parse_rule(accounts["private"]),
        business=_parse_rule(accounts["business"], fill_zeros=True),
    )
