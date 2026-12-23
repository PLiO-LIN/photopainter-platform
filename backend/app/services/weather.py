"""Keyless weather using Open-Meteo, with a bounded in-process cache and honest failures.

The weather payload is *outdoor* data.  Callers that use it as a fallback for a
missing device temperature/humidity reading must label it as networked data and
must never present it as an on-device (indoor) measurement.  See
``services/environment.py`` for that policy.

Concurrency notes: the API runs sync handlers in a thread pool, so two preview
requests can ask for the same city at once.  A per-key in-flight event makes one
thread perform the network request while the others wait for its cached result.
A single overall deadline bounds geocoding + forecast; a failed lookup is cached
for a short period so an offline network never blocks every render for the full
timeout.
"""
from __future__ import annotations

import logging
import math
import threading
import time
from datetime import datetime, timedelta, timezone

import httpx

from ..config import settings

logger = logging.getLogger("photopainter.weather")

# key -> (expires_at monotonic-ish epoch, payload or None for a cached failure)
_CACHE: dict[str, tuple[float, dict | None]] = {}
_CACHE_LOCK = threading.Lock()
_INFLIGHT: dict[str, threading.Event] = {}
_SUCCESS_TTL = 1800
_FAILURE_TTL = 180
_MAX_CACHE_ENTRIES = 64

GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search"
FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
CURRENT_FIELDS = "temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,is_day"
DAILY_FIELDS = "temperature_2m_max,temperature_2m_min,precipitation_probability_max"


def _condition(code: int | None) -> tuple[str, str]:
    if code is None:
        return "未知", "cloudy"
    if code == 0:
        return "晴", "sunny"
    if code in (1, 2):
        return "多云", "cloudy"
    if code == 3:
        return "阴", "cloudy"
    if code in (45, 48):
        return "有雾", "cloudy"
    if code in (51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82):
        return "有雨", "rain"
    if code in (71, 73, 75, 77, 85, 86):
        return "有雪", "rain"
    if code in (95, 96, 99):
        return "雷雨", "rain"
    return "多云", "cloudy"


def _dress_advice(temp: float, rain: bool) -> str:
    if temp <= 5:
        base = "厚羽绒服、围巾和手套，注意保暖。"
    elif temp <= 12:
        base = "大衣或厚外套配针织衫，早晚添衣。"
    elif temp <= 18:
        base = "薄外套配长袖，出门带一件针织开衫。"
    elif temp <= 24:
        base = "一件舒适的长袖或轻薄外套刚刚好。"
    elif temp <= 29:
        base = "清爽的短袖或薄衬衫，注意补水。"
    else:
        base = "透气轻薄的衣物，避开正午长时间户外。"
    return ("可能下雨，记得带伞。" if rain else "") + base


def _finite(value) -> float | None:
    """Return a finite float or None.  JSON booleans/strings are not measurements."""
    if isinstance(value, bool) or value is None:
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def _round_or_none(value: float | None, digits: int = 1) -> float | None:
    return round(value, digits) if value is not None else None


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _observed_time_iso(current: dict, data: dict) -> str | None:
    """Open-Meteo `current.time` is local wall time; attach the reported UTC offset.

    If the provider omits the time we do not fabricate an observation time; the
    summary keeps the fetch time separately.
    """
    raw = current.get("time")
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        offset = _finite(data.get("utc_offset_seconds"))
        if offset is not None:
            dt = dt.replace(tzinfo=timezone(timedelta(seconds=int(offset))))
        else:
            dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _daily_at(daily: dict, key: str, index: int = 0):
    values = daily.get(key)
    if not isinstance(values, (list, tuple)) or len(values) <= index:
        return None
    return values[index]


def _parse_weather(data: dict, city: str, resolved_city: str) -> dict | None:
    """Validate + normalise a forecast payload.  Invalid measurements are never guessed."""
    if not isinstance(data, dict):
        return None
    current = data.get("current")
    if not isinstance(current, dict):
        return None
    temp = _finite(current.get("temperature_2m"))
    if temp is None or not (-90.0 <= temp <= 70.0):
        return None
    humidity = _finite(current.get("relative_humidity_2m"))
    if humidity is not None and not (0.0 <= humidity <= 100.0):
        humidity = None
    apparent = _finite(current.get("apparent_temperature"))
    if apparent is not None and not (-120.0 <= apparent <= 90.0):
        apparent = None
    raw_code = _finite(current.get("weather_code"))
    code = int(raw_code) if raw_code is not None else None
    label, icon = _condition(code)
    daily = data.get("daily") if isinstance(data.get("daily"), dict) else {}
    rain_prob = _finite(_daily_at(daily, "precipitation_probability_max"))
    if rain_prob is not None and not (0.0 <= rain_prob <= 100.0):
        rain_prob = None
    high = _finite(_daily_at(daily, "temperature_2m_max"))
    low = _finite(_daily_at(daily, "temperature_2m_min"))
    rainy = icon == "rain" or (rain_prob is not None and rain_prob >= 50)
    fetched_at = _utcnow_iso()
    return {
        "city": resolved_city or city,
        "temperature_c": round(temp, 1),
        "apparent_c": _round_or_none(apparent),
        "humidity_rh": _round_or_none(humidity),
        "high": _round_or_none(high),
        "low": _round_or_none(low),
        "condition": label,
        "icon": icon,
        "dress_advice": _dress_advice(temp, rainy),
        "precipitation_probability": rain_prob,
        "source": "open-meteo",
        "observed_at": _observed_time_iso(current, data) or fetched_at,
        "updated_at": fetched_at,
    }


def _request_json(url: str, params: dict, timeout: float) -> dict:
    """Single HTTP request with an explicit timeout (patchable in tests)."""
    with httpx.Client(timeout=timeout, follow_redirects=False) as client:
        response = client.get(url, params=params)
        response.raise_for_status()
        data = response.json()
    if not isinstance(data, dict):
        raise ValueError("weather response was not an object")
    return data


def _fetch_weather(city: str, latitude: float | None, longitude: float | None, timeout: float) -> dict | None:
    """Fetch + parse with one shared deadline so geocoding cannot double the wait."""
    budget = max(0.05, float(timeout))
    deadline = time.monotonic() + budget
    lat, lon = latitude, longitude
    resolved_city = city
    if lat is None or lon is None:
        remaining = max(0.05, deadline - time.monotonic())
        geo = _request_json(
            GEOCODING_URL,
            {"name": city, "count": 1, "language": "zh", "format": "json"},
            remaining,
        )
        results = geo.get("results") or []
        if not isinstance(results, list) or not results:
            return None
        first = results[0] if isinstance(results[0], dict) else {}
        lat = _finite(first.get("latitude"))
        lon = _finite(first.get("longitude"))
        if lat is None or lon is None:
            return None
        resolved_city = str(first.get("name") or city)
    remaining = max(0.05, deadline - time.monotonic())
    data = _request_json(
        FORECAST_URL,
        {
            "latitude": lat, "longitude": lon,
            "current": CURRENT_FIELDS,
            "daily": DAILY_FIELDS,
            "timezone": "auto", "forecast_days": 1,
        },
        remaining,
    )
    return _parse_weather(data, city, resolved_city)


def _cache_lookup_locked(key: str) -> tuple[bool, dict | None]:
    """Caller holds ``_CACHE_LOCK``.  Returns (fresh_entry_found, value)."""
    hit = _CACHE.get(key)
    if hit is None:
        return False, None
    expires, value = hit
    if expires > time.time():
        return True, value
    _CACHE.pop(key, None)
    return False, None


def _cache_put(key: str, value: dict | None) -> None:
    ttl = _SUCCESS_TTL if value is not None else _FAILURE_TTL
    now = time.time()
    with _CACHE_LOCK:
        _CACHE[key] = (now + ttl, value)
        if len(_CACHE) > _MAX_CACHE_ENTRIES:
            for stale in [k for k, (exp, _v) in _CACHE.items() if exp <= now]:
                _CACHE.pop(stale, None)
            while len(_CACHE) > _MAX_CACHE_ENTRIES:
                _CACHE.pop(next(iter(_CACHE)), None)


def get_weather(
    city: str,
    latitude: float | None = None,
    longitude: float | None = None,
    *,
    enabled: bool = True,
    timeout: float | None = None,
) -> dict | None:
    """Return cached/fetched outdoor weather, or None.  Never raises on network failure.

    ``timeout`` overrides the configured single-request budget; it is applied as
    an overall deadline for the geocoding + forecast sequence.
    """
    if not enabled:
        return None
    key = f"{latitude:.3f},{longitude:.3f}" if latitude is not None and longitude is not None else f"city:{city}"
    budget = float(timeout if timeout is not None else settings.weather_fetch_timeout_seconds)
    budget = max(0.05, min(budget, 10.0))

    while True:
        with _CACHE_LOCK:
            found, cached = _cache_lookup_locked(key)
            if found:
                return cached
            event = _INFLIGHT.get(key)
            owner = event is None
            if owner:
                event = threading.Event()
                _INFLIGHT[key] = event

        if owner:
            try:
                try:
                    value = _fetch_weather(city, latitude, longitude, budget)
                except Exception as exc:  # network, timeout, invalid JSON ...
                    logger.warning("weather fetch failed: %s", type(exc).__name__)
                    value = None
                _cache_put(key, value)
                return value
            finally:
                with _CACHE_LOCK:
                    _INFLIGHT.pop(key, None)
                event.set()

        # Another request is already fetching this key: wait for its result (or
        # its cached failure) instead of issuing a duplicate network request.
        event.wait(timeout=budget + 1.5)
        with _CACHE_LOCK:
            found, cached = _cache_lookup_locked(key)
            if found:
                return cached
        return None


def clear_cache() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()
