from dataclasses import dataclass

MASKED_VALUE = "REDACTED"


@dataclass(frozen=True)
class User:
    id: int
    org_id: int
    role: str  # "manager", "agent", "analyst" or "customer"

    @property
    def is_manager(self) -> bool:
        return self.role == "manager"

    @property
    def is_staff(self) -> bool:
        return self.role in ("manager", "agent")
