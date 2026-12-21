"""Passwords, opaque tokens, signed URLs, encryption, CSRF helpers."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from datetime import datetime, timedelta, timezone

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerifyMismatchError
from cryptography.fernet import Fernet, InvalidToken

from .config import settings
from .errors import APIError

_hasher = PasswordHasher(time_cost=2, memory_cost=19456, parallelism=1, hash_len=32, salt_len=16)


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        return _hasher.verify(stored_hash, password)
    except (VerifyMismatchError, InvalidHashError):
        return False


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def new_token(prefix: str, nbytes: int = 32) -> str:
    return prefix + secrets.token_urlsafe(nbytes)


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _fernet() -> Fernet:
    key = settings.app_encryption_key.strip()
    if not key:
        # Deterministic fallback for local tests; production supplies an explicit key.
        raw = hashlib.sha256(("fernet:" + settings.secret_key).encode()).digest()
        key = base64.urlsafe_b64encode(raw).decode()
    try:
        return Fernet(key.encode())
    except Exception as exc:  # pragma: no cover - misconfiguration path
        raise RuntimeError("APP_ENCRYPTION_KEY must be a Fernet key") from exc


def encrypt_secret(value: str) -> str:
    return _fernet().encrypt(value.encode("utf-8")).decode("ascii")


def decrypt_secret(value: str | None) -> str | None:
    if value is None:
        return None
    try:
        return _fernet().decrypt(value.encode("ascii")).decode("utf-8")
    except (InvalidToken, ValueError) as exc:
        raise APIError(500, "SECRET_DECRYPT_FAILED", "Stored secret could not be decrypted") from exc


def encrypt_json(value: dict | list) -> str:
    return encrypt_secret(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")))


def decrypt_json(value: str | None) -> dict | list | None:
    raw = decrypt_secret(value)
    return json.loads(raw) if raw is not None else None


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def create_signed_file_token(object_id: str, *, ttl_seconds: int | None = None, audience: str = "media") -> tuple[str, datetime]:
    ttl = ttl_seconds if ttl_seconds is not None else settings.device_signed_url_ttl_seconds
    expires = datetime.now(timezone.utc) + timedelta(seconds=ttl)
    body = json.dumps({"o": object_id, "e": int(expires.timestamp()), "a": audience}, separators=(",", ":")).encode()
    sig = hmac.new(settings.secret_key.encode(), body, hashlib.sha256).digest()
    return b64url(body) + "." + b64url(sig), expires


def verify_signed_file_token(token: str) -> dict:
    try:
        body_b64, sig_b64 = token.split(".", 1)
        body = b64url_decode(body_b64)
        sig = b64url_decode(sig_b64)
        expected = hmac.new(settings.secret_key.encode(), body, hashlib.sha256).digest()
        if not hmac.compare_digest(sig, expected):
            raise ValueError("bad signature")
        payload = json.loads(body)
        if int(payload["e"]) < int(time.time()):
            raise APIError(410, "URL_EXPIRED", "Download URL has expired, sync again")
        return payload
    except APIError:
        raise
    except Exception as exc:
        raise APIError(403, "URL_INVALID", "Invalid signed URL") from exc


def csrf_ok(expected: str, supplied: str | None) -> bool:
    return bool(supplied) and hmac.compare_digest(expected or "", supplied or "")
