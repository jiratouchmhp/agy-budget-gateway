from dataclasses import dataclass


@dataclass(frozen=True)
class User:
    id: int
    org_id: int
    role: str  # "agent" or "customer"

    @property
    def is_agent(self) -> bool:
        return self.role == "agent"
