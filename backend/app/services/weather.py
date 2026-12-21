"""Keyless weather using Open-Meteo, with small in-process cache and honest failures."""
from __future__ import annotations

import logging
import time
from datetime import datetime, timezone

import httpx

from ..config import settings

logger = logging.getLogger("photopainter.weather")

_CACHE: dict[str, tuple[float, dict | None]] = {}
_SUCCESS_TTL = 1800
_FAILURE_TTL = 180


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


def _cache_get(key: str):
    hit = _CACHE.get(key)
    if hit and hit[0] > time.time():
        return hit[1], True
    return None, False


def get_weather(city: str, latitude: float | None = None, longitude: float | None = None, *, enabled: bool = True) -> dict | None:
    if not enabled:
        return None
    key = f"{latitude:.3f},{longitude:.3f}" if latitude is not None and longitude is not None else f"city:{city}"
    cached, ok = _cache_get(key)
    if ok:
        return cached
    timeout = settings.weather_fetch_timeout_seconds
    try:
        lat, lon = latitude, longitude
        resolved_city = city
        if lat is None or lon is None:
            with httpx.Client(timeout=timeout, follow_redirects=False) as client:
                r = client.get("https://geocoding-api.open-meteo.com/v1/search", params={"name": city, "count": 1, "language": "zh", "format": "json"})
                r.raise_for_status()
                results = r.json().get("results") or []
                if not results:
                    _CACHE[key] = (time.time() + _FAILURE_TTL, None)
                    return None
                lat, lon = float(results[0]["latitude"]), float(results[0]["longitude"])
                resolved_city = results[0].get("name") or city
        with httpx.Client(timeout=timeout, follow_redirects=False) as client:
            r = client.get(
                "https://api.open-meteo.com/v1/forecast",
                params={
                    "latitude": lat, "longitude": lon,
                    "current": "temperature_2m,apparent_temperature,weather_code,is_day",
                    "daily": "temperature_2m_max,temperature_2m_min,precipitation_probability_max",
                    "timezone": "auto", "forecast_days": 1,
                },
            )
            r.raise_for_status()
            data = r.json()
        cur = data.get("current") or {}
        daily = data.get("daily") or {}
        temp = float(cur.get("temperature_2m"))
        code = int(cur.get("weather_code")) if cur.get("weather_code") is not None else None
        label, icon = _condition(code)
        rain_prob = None
        if daily.get("precipitation_probability_max"):
            rain_prob = daily["precipitation_probability_max"][0]
        rainy = icon == "rain" or (rain_prob is not None and rain_prob >= 50)
        out = {
            "city": resolved_city or city,
            "temperature_c": round(temp, 1),
            "apparent_c": round(float(cur.get("apparent_temperature")), 1) if cur.get("apparent_temperature") is not None else None,
            "high": round(float(daily["temperature_2m_max"][0]), 1) if daily.get("temperature_2m_max") else None,
            "low": round(float(daily["temperature_2m_min"][0]), 1) if daily.get("temperature_2m_min") else None,
            "condition": label,
            "icon": icon,
            "dress_advice": _dress_advice(temp, rainy),
            "precipitation_probability": rain_prob,
            "source": "open-meteo",
            "updated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        }
        _CACHE[key] = (time.time() + _SUCCESS_TTL, out)
        return out
    except Exception as exc:
        logger.warning("weather fetch failed: %s", type(exc).__name__)
        _CACHE[key] = (time.time() + _FAILURE_TTL, None)
        return None


def clear_cache() -> None:
    _CACHE.clear()
