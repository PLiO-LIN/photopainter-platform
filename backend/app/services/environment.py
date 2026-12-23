"""Honest environment summary: real device readings first, networked weather only as fallback.

PhotoPainter's board has an SHTC3 sensor, but the cloud firmware may not report
temperature/humidity yet.  The device state fields ``temperature_c`` and
``humidity_rh`` stay untouched (a real sensor value or ``None``).  This module
builds a separate ``environment`` summary:

* If the device reported a valid value, it is always used.
* Only a missing field may be filled from Open-Meteo outdoor weather, explicitly
  labelled ``联网·<city>`` together with its city, observation time and source.
* The networked numbers are never labelled "室内" / "indoor" and are never
  written back into the device state fields.
* If neither source has valid data we return an ``unavailable`` summary with a
  concrete reason and never invent numbers.

Default location is Shanghai.  The historical built-in default was Shenzhen;
because the shared settings service keeps that stale default, the read layer
maps exactly that legacy default to Shanghai (an explicitly configured other
location is respected).  Deployment should still update the stored setting.
"""
from __future__ import annotations

import math
from datetime import datetime, timezone

from .settings import get_setting
from .weather import get_weather

DEFAULT_WEATHER_LOCATION: dict = {
    "name": "上海",
    "latitude": 31.2304,
    "longitude": 121.4737,
    "timezone": "Asia/Shanghai",
}
LEGACY_DEFAULT_WEATHER_LOCATION: dict = {
    "name": "深圳",
    "latitude": 22.5431,
    "longitude": 114.0579,
    "timezone": "Asia/Shanghai",
}

# SHTC3 operating range is roughly -40..125 °C / 0..100 %RH.  Keep a slightly
# wider temperature envelope for other supported sensors, but reject NaN/inf.
_TEMP_MIN, _TEMP_MAX = -50.0, 100.0


def _finite_in_range(value, lo: float, hi: float) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(out) or out < lo or out > hi:
        return None
    return out


def _valid_temperature(value) -> float | None:
    return _finite_in_range(value, _TEMP_MIN, _TEMP_MAX)


def _valid_humidity(value) -> float | None:
    return _finite_in_range(value, 0.0, 100.0)


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _now_iso(now_utc: datetime | None = None) -> str:
    now = now_utc or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _is_legacy_shenzhen_default(loc: dict) -> bool:
    """True only for the old built-in value, not for an arbitrary custom city."""
    try:
        name = str(loc.get("name") or "").strip()
        lat = float(loc.get("latitude"))
        lon = float(loc.get("longitude"))
    except (TypeError, ValueError):
        return False
    legacy = LEGACY_DEFAULT_WEATHER_LOCATION
    return (
        name == legacy["name"]
        and abs(lat - legacy["latitude"]) < 1e-4
        and abs(lon - legacy["longitude"]) < 1e-4
    )


def _is_default_shanghai(loc: dict) -> bool:
    default = DEFAULT_WEATHER_LOCATION
    try:
        return (
            str(loc.get("name") or "").strip() == default["name"]
            and abs(float(loc.get("latitude")) - default["latitude"]) < 1e-4
            and abs(float(loc.get("longitude")) - default["longitude"]) < 1e-4
        )
    except (TypeError, ValueError):
        return False


def effective_default_location(db) -> tuple[dict, bool]:
    """Return ``(location, migrated_from_legacy_default)``.

    The shared settings module still defines Shenzhen as its built-in default.
    Reading through this helper makes Shanghai the effective default without
    editing that module, while preserving any real custom location.
    """
    loc = get_setting(db, "default_weather_location") if db is not None else None
    if not isinstance(loc, dict):
        return dict(DEFAULT_WEATHER_LOCATION), True
    name = str(loc.get("name") or "").strip()
    lat = _finite_in_range(loc.get("latitude"), -90.0, 90.0)
    lon = _finite_in_range(loc.get("longitude"), -180.0, 180.0)
    if not name or lat is None or lon is None:
        return dict(DEFAULT_WEATHER_LOCATION), True
    normalised = {
        "name": name,
        "latitude": lat,
        "longitude": lon,
        "timezone": str(loc.get("timezone") or "Asia/Shanghai"),
    }
    if _is_legacy_shenzhen_default(normalised):
        return dict(DEFAULT_WEATHER_LOCATION), True
    return normalised, False


def _resolve_city(raw_city, location: dict, legacy_default: bool) -> str:
    city = str(raw_city or "").strip()
    if not city:
        return location["name"]
    # Older device configs were seeded with the legacy widget city "深圳" even
    # though the owner never picked a city.  This is true whether the stored
    # location is still the legacy Shenzhen value OR was later migrated to the
    # Shanghai default: in both cases the seeded widget value means "default".
    # A custom default (e.g. Beijing) does not trigger this alias, so an
    # explicitly chosen Shenzhen widget city is still honoured there.
    legacy_widget_seed = legacy_default or _is_default_shanghai(location)
    if legacy_widget_seed and city == LEGACY_DEFAULT_WEATHER_LOCATION["name"]:
        return location["name"]
    return city


def weather_settings(db, config: dict | None = None) -> dict:
    """Resolve effective weather city/location for a device or studio config."""
    config = config or {}
    widgets = ((config.get("display") or {}).get("widgets") or {}) if isinstance(config, dict) else {}
    weather_widget = widgets.get("weather") or {}
    location, migrated = effective_default_location(db)
    city = _resolve_city(weather_widget.get("city"), location, migrated)
    # Only reuse stored coordinates when the effective city is that location's
    # name; a custom city needs its own geocode even if the default has coords.
    matched_location = location if city == location["name"] else {}
    return {
        "city": city,
        "location": matched_location,
        "default_location": location,
        "legacy_default": migrated,
        "enabled": bool(get_setting(db, "weather_enabled", True)) if db is not None else True,
        "widget_enabled": bool(weather_widget.get("enabled", True)),
    }


def device_fields(state) -> tuple[float | None, float | None, str | None]:
    """Validated ``(temperature_c, humidity_rh, recorded_at)`` from real device telemetry."""
    if state is None:
        return None, None, None
    temperature = _valid_temperature(getattr(state, "temperature_c", None))
    humidity = _valid_humidity(getattr(state, "humidity_rh", None))
    observed = _iso(getattr(state, "telemetry_recorded_at", None))
    return temperature, humidity, observed


def _latest_iso(values: list[str | None]) -> str | None:
    best: tuple[datetime, str] | None = None
    for value in values:
        if not value:
            continue
        try:
            dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except ValueError:
            continue
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        if best is None or dt > best[0]:
            best = (dt, str(value))
    return best[1] if best else None


def summarize_environment(
    state=None,
    *,
    weather: dict | None = None,
    weather_settings: dict | None = None,
    weather_enabled: bool = True,
    weather_attempted: bool = False,
    now_utc: datetime | None = None,
) -> dict:
    """Build the env summary from a device state and an optional weather payload."""
    ws = weather_settings or {
        "city": DEFAULT_WEATHER_LOCATION["name"],
        "location": dict(DEFAULT_WEATHER_LOCATION),
        "default_location": dict(DEFAULT_WEATHER_LOCATION),
        "legacy_default": True,
        "enabled": weather_enabled,
        "widget_enabled": True,
    }
    dev_t, dev_h, dev_obs = device_fields(state)
    w = weather if isinstance(weather, dict) else None
    w_t = _valid_temperature(w.get("temperature_c")) if w else None
    w_h = _valid_humidity(w.get("humidity_rh")) if w else None
    w_obs = None
    if w_t is not None or w_h is not None:
        w_obs = w.get("observed_at") or w.get("updated_at")

    weather_city = str((w or {}).get("city") or ws.get("city") or DEFAULT_WEATHER_LOCATION["name"])
    loc_cfg = ws.get("location") or {}
    if weather_city == loc_cfg.get("name"):
        weather_location = {
            "name": weather_city,
            "latitude": loc_cfg.get("latitude"),
            "longitude": loc_cfg.get("longitude"),
        }
    else:
        weather_location = {"name": weather_city, "latitude": None, "longitude": None}

    w_label = f"联网·{weather_city}"
    fields: dict[str, dict] = {}
    if dev_t is not None:
        fields["temperature_c"] = {
            "value": dev_t, "unit": "°C", "source": "device", "source_label": "设备", "observed_at": dev_obs,
        }
    elif w_t is not None:
        fields["temperature_c"] = {
            "value": w_t, "unit": "°C", "source": "weather", "source_label": w_label, "observed_at": w_obs,
        }
    if dev_h is not None:
        fields["humidity_rh"] = {
            "value": dev_h, "unit": "%", "source": "device", "source_label": "设备", "observed_at": dev_obs,
        }
    elif w_h is not None:
        fields["humidity_rh"] = {
            "value": w_h, "unit": "%", "source": "weather", "source_label": w_label, "observed_at": w_obs,
        }

    used_weather = any(f["source"] == "weather" for f in fields.values())
    used_device = any(f["source"] == "device" for f in fields.values())
    if used_weather and used_device:
        source = "mixed"
        source_label = f"设备 + {w_label}"
    elif used_weather:
        source = "weather"
        source_label = w_label
    elif used_device:
        source = "device"
        source_label = "设备"
    else:
        source = "unavailable"
        source_label = "不可用"

    temperature_c = fields.get("temperature_c", {}).get("value")
    humidity_rh = fields.get("humidity_rh", {}).get("value")

    if dev_t is not None and dev_h is not None:
        fallback_reason = None
    elif source == "weather":
        fallback_reason = "device_missing"
    elif source == "mixed":
        fallback_reason = "device_partial"
    elif used_device:
        fallback_reason = "device_partial_weather_unavailable"
    elif not weather_enabled:
        fallback_reason = "weather_disabled"
    elif not weather_attempted:
        fallback_reason = "weather_not_requested"
    else:
        fallback_reason = "weather_unavailable"

    return {
        "temperature_c": temperature_c,
        "humidity_rh": humidity_rh,
        "source": source,
        "source_label": source_label,
        "is_fallback": used_weather,
        "location": weather_location if (used_weather or not used_device) else None,
        "observed_at": _latest_iso([f.get("observed_at") for f in fields.values()]),
        "fetched_at": _now_iso(now_utc),
        "fields": fields,
        "fallback_reason": fallback_reason,
    }


def get_environment(
    db,
    state=None,
    config: dict | None = None,
    *,
    fetch_weather: bool = True,
    now_utc: datetime | None = None,
) -> dict:
    """Device-state API helper: device readings first, short cached network fallback."""
    ws = weather_settings(db, config)
    dev_t, dev_h, _ = device_fields(state)
    weather = None
    attempted = False
    if (dev_t is None or dev_h is None) and fetch_weather and ws["enabled"]:
        attempted = True
        location = ws.get("location") or {}
        weather = get_weather(
            ws["city"], location.get("latitude"), location.get("longitude"), enabled=True,
        )
    return summarize_environment(
        state, weather=weather, weather_settings=ws,
        weather_enabled=ws["enabled"], weather_attempted=attempted, now_utc=now_utc,
    )
