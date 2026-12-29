import hashlib
import hmac


def sign(secret: str, body: bytes) -> str:
    """Value of the X-Signature header."""
    return "sha256=" + hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()
