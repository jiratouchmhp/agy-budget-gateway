import hashlib
import hmac


def sign(secret: str, body: bytes) -> str:
    """Value of the X-Signature header."""
    return "sha256=" + _hmac(secret, body)


def sign_with_time(secret: str, body: bytes, seconds: int) -> str:
    """Value of the Webhook-Signature header."""
    return f"t={seconds},v1=" + _hmac(secret, f"{seconds}.".encode("ascii") + body)


def _hmac(secret: str, message: bytes) -> str:
    return hmac.new(secret.encode("utf-8"), message, hashlib.sha256).hexdigest()
