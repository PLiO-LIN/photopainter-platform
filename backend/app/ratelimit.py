"""Small fixed-window limiter. Redis-backed when available; process memory fallback for tests."""
from __future__ import annotations

import threading
import time

from .config import settings
from .errors import APIError

_MEM: dict[str, tuple[float, int]] = {}
_LOCK = threading.Lock()
_CLIENT = None
_CLIENT_TRIED = False


def _redis():
    global _CLIENT, _CLIENT_TRIED
    if _CLIENT_TRIED:
        return _CLIENT
    _CLIENT_TRIED = True
    try:
        import redis
        _CLIENT = redis.Redis.from_url(settings.redis_url, socket_connect_timeout=0.4, socket_timeout=0.4, decode_responses=True)
        _CLIENT.ping()
    except Exception:
        _CLIENT = None
    return _CLIENT


def hit(key: str, limit: int, window_seconds: int) -> tuple[bool, int]:
    """Increment and return (allowed, retry_after_seconds)."""
    r = _redis()
    if r is not None:
        try:
            full = f"pp:rl:{key}"
            count = r.incr(full)
            if count == 1:
                r.expire(full, window_seconds)
            ttl = r.ttl(full)
            return count <= limit, max(1, int(ttl if ttl and ttl > 0 else window_seconds))
        except Exception:
            pass
    now = time.time()
    with _LOCK:
        reset, count = _MEM.get(key, (now + window_seconds, 0))
        if now >= reset:
            reset, count = now + window_seconds, 0
        count += 1
        _MEM[key] = (reset, count)
        return count <= limit, max(1, int(reset - now))


def clear(key: str) -> None:
    r = _redis()
    if r is not None:
        try:
            r.delete(f"pp:rl:{key}")
        except Exception:
            pass
    with _LOCK:
        _MEM.pop(key, None)


def enforce(key: str, limit: int, window_seconds: int, message: str = "Too many requests") -> None:
    allowed, retry = hit(key, limit, window_seconds)
    if not allowed:
        raise APIError(429, "RATE_LIMITED", message, details={"retry_after_ms": retry * 1000}, headers={"Retry-After": str(retry)})


def reset_memory() -> None:
    with _LOCK:
        _MEM.clear()
