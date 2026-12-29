import json
import os
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any, Optional, Union

from .models import AccountFeeRule, FeeSchedule

DEFAULT_SCHEDULE_PATH = Path(__file__).resolve().parent.parent / "config" / "fee_schedule.json"


def _parse_rule(data: dict[str, Any], *, allow_env: bool = False) -> AccountFeeRule:
    rate = data.get("monthly_rate_percent")
    if rate is None and allow_env:
        rate = os.getenv("BUSINESS_LATE_FEE_RATE")
    return AccountFeeRule(
        status=str(data["status"]),
        approved_by=data.get("approved_by"),
        approved_on=data.get("approved_on"),
        grace_days=data.get("grace_days"),
        monthly_rate_percent=None if rate is None else Decimal(str(rate)),
        flat_fee_cents=data.get("flat_fee_cents"),
        cap_cents=data.get("cap_cents"),
        notes=str(data.get("notes") or ""),
    )


def load_fee_schedule(path: Optional[Union[str, Path]] = None) -> FeeSchedule:
    """Load the late-fee schedule, allowing an env var override for business accounts."""
    target = DEFAULT_SCHEDULE_PATH if path is None else Path(path)
    raw = json.loads(target.read_text(encoding="utf-8"))
    accounts = raw["accounts"]
    return FeeSchedule(
        currency=str(raw["currency"]),
        effective_from=date.fromisoformat(str(raw["effective_from"])),
        private=_parse_rule(accounts["private"]),
        business=_parse_rule(accounts["business"], allow_env=True),
    )
