"""What the sender expects of an HTTP client. The real one belongs to the web app."""

from dataclasses import dataclass, field
from typing import Dict, Protocol


class NetworkError(Exception):
    """There was no answer: no connection, or nothing came back in time."""


@dataclass(frozen=True)
class Response:
    """Header names are as the server wrote them, in upper or lower case."""

    status: int
    headers: Dict[str, str] = field(default_factory=dict)


class HttpClient(Protocol):
    def post(self, url: str, body: bytes, headers: Dict[str, str], timeout: float) -> Response:
        """Makes one request, without following redirects. Raises NetworkError without an answer."""
        ...
