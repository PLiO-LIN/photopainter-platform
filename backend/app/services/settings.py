"""Default system settings and versioned device configuration validation."""
from __future__ import annotations

import copy
import math
import re
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..errors import APIError
from ..models import SystemSetting
from .e6 import DEFAULT_DITHER, PALETTE_PROFILES, SUPPORTED_DITHERS

GiB = 1024 ** 3
MiB = 1024 ** 2

SLEEP_POLL_OPTIONS = [0, 15, 30, 60, 120, 240, 360]
DITHERS = set(SUPPORTED_DITHERS)
PALETTES = set(PALETTE_PROFILES.keys())
ORIENTATIONS = {0, 90, 180, 270}
ORIENTATION_MODES = ("auto", *sorted(ORIENTATIONS))
BUTTON_ACTIONS = {
    "next", "previous", "play_voice", "sync_now", "show_battery",
    "start_provisioning", "nothing",
}
KEY_NAMES = {"KEY", "BOOT"}
REFRESH_MODES = {"interval", "daily", "manual"}

SYSTEM_SETTINGS_DEFAULTS: dict = {
    "registration_mode": "invite",  # invite | open | closed
    "default_user_quota_bytes": 2 * GiB,
    "storage_soft_limit_bytes": 20 * GiB,
    "storage_safety_margin_bytes": 2 * GiB,
    "limits": {"image_bytes": 25 * MiB, "audio_bytes": 10 * MiB, "voice_seconds": 60},
    "offline_cache_max_items": 20,
    "offline_cache_default_items": 8,
    "sleep_poll_minutes": 30,
    "sleep_poll_options": SLEEP_POLL_OPTIONS,
    "min_refresh_minutes": 15,
    "default_battery_refresh_minutes": 360,
    "default_usb_refresh_minutes": 60,
    "auto_compress_default": False,
    "auto_compress_max_edge": 4096,
    "jpeg_quality": 90,
    "default_weather_location": {
        "name": "上海", "latitude": 31.2304, "longitude": 121.4737, "timezone": "Asia/Shanghai"
    },
    "voice_prompt": "录一段不超过 60 秒的话，随照片一起留在相框里。",
    "retention": {
        "telemetry_days": 30,
        "telemetry_hourly_days": 365,
        "sync_logs_days": 30,
        "play_history_days": 90,
        "audit_days": 180,
        "trash_days": 14,
    },
    "dnd_allow_critical_default": False,
    "firmware_min_battery_percent_default": 50,
    "weather_enabled": True,
    "platform_notice": "",
}


def deep_merge(base: dict, patch: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (patch or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def ensure_default_system_settings(db: Session) -> None:
    for key, value in SYSTEM_SETTINGS_DEFAULTS.items():
        existing = db.get(SystemSetting, key)
        if existing is None:
            db.add(SystemSetting(key=key, value=copy.deepcopy(value)))
    db.flush()


def get_setting(db: Session, key: str, default=None):
    row = db.get(SystemSetting, key)
    if row is None or row.value is None:
        return copy.deepcopy(SYSTEM_SETTINGS_DEFAULTS.get(key, default))
    return row.value


def set_setting(db: Session, key: str, value, user_id: str | None = None) -> None:
    row = db.get(SystemSetting, key)
    if row is None:
        row = SystemSetting(key=key, value=value, updated_by_user_id=user_id)
        db.add(row)
    else:
        row.value = value
        row.updated_by_user_id = user_id
    db.flush()


def get_all_system_settings(db: Session) -> dict:
    return {k: get_setting(db, k) for k in SYSTEM_SETTINGS_DEFAULTS}


def _validate_hhmm(value: str) -> bool:
    return bool(re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", value or ""))


def validate_system_settings_patch(db: Session, patch: dict) -> dict:
    if not isinstance(patch, dict):
        raise APIError(422, "INVALID_SETTINGS", "Settings patch must be an object")
    known = set(SYSTEM_SETTINGS_DEFAULTS)
    unknown = sorted(set(patch) - known)
    if unknown:
        raise APIError(422, "INVALID_SETTINGS", "Unknown system setting(s)", details={"unknown": unknown})
    merged = deep_merge(get_all_system_settings(db), patch)
    if merged["registration_mode"] not in {"invite", "open", "closed"}:
        raise APIError(422, "INVALID_SETTINGS", "registration_mode must be invite | open | closed")
    for key in ("default_user_quota_bytes", "storage_soft_limit_bytes", "storage_safety_margin_bytes"):
        if not isinstance(merged[key], int) or merged[key] < 0:
            raise APIError(422, "INVALID_SETTINGS", f"{key} must be a non-negative integer")
    if merged["storage_safety_margin_bytes"] >= merged["storage_soft_limit_bytes"]:
        raise APIError(422, "INVALID_SETTINGS", "storage safety margin must be below the soft limit")
    lim = merged["limits"]
    if not isinstance(lim, dict):
        raise APIError(422, "INVALID_SETTINGS", "limits must be an object")
    if not (1 * MiB <= lim.get("image_bytes", 0) <= 100 * MiB):
        raise APIError(422, "INVALID_SETTINGS", "limits.image_bytes must be 1–100 MiB")
    if not (1 * MiB <= lim.get("audio_bytes", 0) <= 40 * MiB):
        raise APIError(422, "INVALID_SETTINGS", "limits.audio_bytes must be 1–40 MiB")
    if not (5 <= lim.get("voice_seconds", 0) <= 60):
        raise APIError(422, "INVALID_SETTINGS", "limits.voice_seconds must be 5–60")
    if merged["sleep_poll_minutes"] not in SLEEP_POLL_OPTIONS:
        raise APIError(422, "INVALID_SETTINGS", "sleep_poll_minutes must be one of 0,15,30,60,120,240,360")
    if merged["min_refresh_minutes"] < 15:
        raise APIError(422, "INVALID_SETTINGS", "min_refresh_minutes cannot be below 15")
    if not (1 <= merged["offline_cache_default_items"] <= merged["offline_cache_max_items"] <= 20):
        raise APIError(422, "INVALID_SETTINGS", "cache defaults must satisfy 1 ≤ default ≤ max ≤ 20")
    if merged["auto_compress_default"] not in (True, False):
        raise APIError(422, "INVALID_SETTINGS", "auto_compress_default must be boolean")
    if not (512 <= merged["auto_compress_max_edge"] <= 8192):
        raise APIError(422, "INVALID_SETTINGS", "auto_compress_max_edge must be 512–8192")
    if not (40 <= merged["jpeg_quality"] <= 95):
        raise APIError(422, "INVALID_SETTINGS", "jpeg_quality must be 40–95")
    loc = merged["default_weather_location"]
    if not isinstance(loc, dict) or not loc.get("name") or not isinstance(loc.get("latitude"), (int, float)) or not isinstance(loc.get("longitude"), (int, float)):
        raise APIError(422, "INVALID_SETTINGS", "default_weather_location requires name, latitude, longitude")
    ret = merged["retention"]
    for k in ("telemetry_days", "telemetry_hourly_days", "sync_logs_days", "play_history_days", "audit_days", "trash_days"):
        v = ret.get(k) if isinstance(ret, dict) else None
        if not isinstance(v, int) or not (1 <= v <= 3650):
            raise APIError(422, "INVALID_SETTINGS", f"retention.{k} must be 1–3650 days")
    return patch


def default_device_settings(db: Session) -> dict:
    lim = get_setting(db, "limits")
    ret = get_setting(db, "retention")
    min_refresh = int(get_setting(db, "min_refresh_minutes"))
    battery_interval = max(min_refresh, int(get_setting(db, "default_battery_refresh_minutes")))
    usb_interval = max(min_refresh, int(get_setting(db, "default_usb_refresh_minutes")))
    loc = get_setting(db, "default_weather_location")
    cache_default = int(get_setting(db, "offline_cache_default_items"))
    poll = int(get_setting(db, "sleep_poll_minutes"))
    return copy.deepcopy({
        "schema_version": 1,
        "display": {
            "template": "pure_canvas_v1",
            "template_params": {},
            "orientation_deg": "auto",
            # Physical frame placement and how mismatched photos are treated.
            # orientation_deg='auto' follows mount_orientation (landscape=0,
            # portrait=90); explicit 90/180/270 stays available for unusual
            # mounts. Legacy configs without mount_orientation keep the
            # previous photo-aspect auto behavior.
            "mount_orientation": "landscape",
            "mixed_orientation": "filter",
            "palette_id": "e6_default",
            "dither": DEFAULT_DITHER,
            "dither_params": {"strength": 1.0},
            "auto_enhance": False,
            "brightness": 0, "contrast": 0, "saturation": 0, "sharpness": 0,
            "widgets": {
                "date": {"enabled": False, "show_weekday": False},
                "lunar": {"enabled": False},
                "weather": {"enabled": False, "city": loc.get("name", "上海"), "dress_advice": False},
                "indoor": {"enabled": False},
                "anniversary": {"enabled": False},
                "battery": {"mode": "hidden"},
                "caption": {"enabled": False},
                "voice_badge": False,
                "airdrop_badge": False,
            },
        },
        "refresh": {
            "timezone": "Asia/Shanghai",
            "battery": {"mode": "interval", "interval_minutes": battery_interval, "daily_times": []},
            "usb": {"mode": "daily", "interval_minutes": usb_interval, "daily_times": ["07:30", "12:30", "19:30"]},
        },
        "delivery": {
            "sleep_poll_minutes": poll,
            "usb_realtime": True,
            "airdrop_enabled": True,
            "wake_for_reminders": False,
        },
        "dnd": {
            "enabled": False, "start": "22:30", "end": "07:00",
            "allow_critical": bool(get_setting(db, "dnd_allow_critical_default")),
        },
        "playback": {
            "source": "photos", "order": "weighted", "sources": [], "asset_ids": [], "history_today_first": True,
            "favorites_boost": 2, "no_repeat_last": 5, "scenes": [],
        },
        "content": {"source_ids": []},
        "buttons": {
            "KEY": {"short": "next", "double": "play_voice", "long": "start_provisioning"},
            "BOOT": {"short": "sync_now", "double": "show_battery", "long": "nothing"},
        },
        "offline": {"enabled": True, "cache_count": cache_default, "fallback": "cycle_cached"},
        "audio": {
            "speaker_enabled": True, "mic_enabled": True, "volume": 55,
            "prompt_tone": True, "auto_play_photo_voice": True,
        },
        "ai": {
            "enabled": False, "wake_mode": "button_only",
            "xiaozhi_ws_url": "", "agent_ref": "", "voice": "", "speech_rate": 1.0,
            "wake_word": "小智", "persona": "",
        },
        "meta": {"limits_voice_seconds": lim.get("voice_seconds", 60), "retention_days": ret.get("trash_days", 14)},
    })


def _invalid(message: str, **details) -> APIError:
    return APIError(422, "INVALID_CONFIG", message, details=details or None)


def validate_device_settings(db: Session, incoming: dict, device_id: str | None = None) -> dict:
    if not isinstance(incoming, dict):
        raise _invalid("settings must be an object")
    defaults = default_device_settings(db)
    merged = deep_merge(defaults, incoming)
    min_refresh = int(get_setting(db, "min_refresh_minutes"))
    poll_options = list(get_setting(db, "sleep_poll_options") or SLEEP_POLL_OPTIONS)
    max_cache = int(get_setting(db, "offline_cache_max_items"))
    display = merged.get("display") or {}
    if not isinstance(display, dict):
        raise _invalid("display must be an object")
    from .templates import TEMPLATE_MAP
    if display.get("template") in ("", "none", None):
        display["template"] = "pure_canvas_v1"
    if display.get("template") not in TEMPLATE_MAP:
        raise _invalid("unknown template", template=display.get("template"), available=list(TEMPLATE_MAP))
    if display.get("dither") not in DITHERS:
        raise _invalid(f"dither must be one of {', '.join(SUPPORTED_DITHERS)}")
    orientation = display.get("orientation_deg")
    if orientation != "auto" and orientation not in ORIENTATIONS:
        raise _invalid("orientation_deg must be auto, 0, 90, 180 or 270")
    if display.get("mount_orientation") not in {"landscape", "portrait"}:
        raise _invalid("display.mount_orientation must be landscape or portrait")
    if display.get("mixed_orientation") not in {"filter", "crop"}:
        raise _invalid("display.mixed_orientation must be filter or crop")
    if display.get("palette_id") not in PALETTES:
        raise _invalid(f"palette_id must be one of {', '.join(PALETTE_PROFILES)}")
    if "auto_enhance" in display and not isinstance(display.get("auto_enhance"), bool):
        raise _invalid("display.auto_enhance must be boolean")
    for key in ("brightness", "contrast", "saturation", "sharpness"):
        val = display.get(key, 0)
        if not isinstance(val, (int, float)) or isinstance(val, bool) or not (-100 <= val <= 100):
            raise _invalid(f"display.{key} must be in -100..100")
    widgets = display.get("widgets") or {}
    if not isinstance(widgets, dict):
        raise _invalid("display.widgets must be an object")
    battery_widget = widgets.get("battery") or {}
    if not isinstance(battery_widget, dict) or battery_widget.get("mode") not in {"always", "low_only", "hidden"}:
        raise _invalid("display.widgets.battery.mode must be always | low_only | hidden")
    refresh = merged.get("refresh") or {}
    if not isinstance(refresh, dict):
        raise _invalid("refresh must be an object")
    tz = refresh.get("timezone", "Asia/Shanghai")
    try:
        ZoneInfo(tz)
    except Exception:
        raise _invalid("refresh.timezone is not a valid IANA timezone")
    for channel in ("battery", "usb"):
        section = refresh.get(channel) or {}
        if not isinstance(section, dict):
            raise _invalid(f"refresh.{channel} must be an object")
        mode = section.get("mode", "interval")
        if mode not in REFRESH_MODES:
            raise _invalid(f"refresh.{channel}.mode must be interval | daily | manual")
        interval = section.get("interval_minutes")
        if not isinstance(interval, int) or isinstance(interval, bool):
            raise _invalid(f"refresh.{channel}.interval_minutes must be an integer")
        if interval < min_refresh:
            raise _invalid(f"refresh.{channel}.interval_minutes cannot be below {min_refresh} minutes")
        daily = section.get("daily_times") or []
        if not isinstance(daily, list) or len(daily) > 12:
            raise _invalid(f"refresh.{channel}.daily_times must have at most 12 entries")
        for t in daily:
            if not isinstance(t, str) or not _validate_hhmm(t):
                raise _invalid(f"refresh.{channel}.daily_times must be HH:MM")
        if mode == "daily" and not daily:
            raise _invalid(f"refresh.{channel}.daily_times is required for daily mode")
    delivery = merged.get("delivery") or {}
    if delivery.get("sleep_poll_minutes") not in poll_options:
        raise _invalid("delivery.sleep_poll_minutes must be one of the allowed options", options=poll_options)
    for key in ("usb_realtime", "airdrop_enabled", "wake_for_reminders"):
        if not isinstance(delivery.get(key), bool):
            raise _invalid(f"delivery.{key} must be boolean")
    dnd = merged.get("dnd") or {}
    if not isinstance(dnd, dict):
        raise _invalid("dnd must be an object")
    if not _validate_hhmm(dnd.get("start", "")) or not _validate_hhmm(dnd.get("end", "")):
        raise _invalid("dnd start/end must be HH:MM")
    if dnd.get("enabled") and dnd.get("start") == dnd.get("end"):
        raise _invalid("dnd.start and dnd.end cannot be equal while enabled")
    if not isinstance(dnd.get("allow_critical"), bool):
        raise _invalid("dnd.allow_critical must be boolean")
    offline = merged.get("offline") or {}
    if not isinstance(offline.get("enabled"), bool):
        raise _invalid("offline.enabled must be boolean")
    cache_count = offline.get("cache_count")
    if not isinstance(cache_count, int) or isinstance(cache_count, bool) or not (1 <= cache_count <= max_cache):
        raise _invalid(f"offline.cache_count must be 1..{max_cache}")
    audio = merged.get("audio") or {}
    if not isinstance(audio.get("volume"), int) or not (0 <= audio["volume"] <= 100):
        raise _invalid("audio.volume must be 0..100")
    for key in ("speaker_enabled", "mic_enabled", "prompt_tone", "auto_play_photo_voice"):
        if not isinstance(audio.get(key), bool):
            raise _invalid(f"audio.{key} must be boolean")
    buttons = merged.get("buttons") or {}
    if not isinstance(buttons, dict):
        raise _invalid("buttons must be an object")
    for button, mapping in buttons.items():
        if button not in KEY_NAMES:
            raise _invalid(f"unsupported button mapping: {button}")
        if not isinstance(mapping, dict):
            raise _invalid(f"buttons.{button} must be an object")
        for gesture, action in mapping.items():
            if gesture not in {"short", "double", "long"}:
                raise _invalid(f"buttons.{button}.{gesture} is not a supported gesture")
            if action not in BUTTON_ACTIONS:
                raise _invalid(f"buttons.{button}.{gesture} has unsupported action")
            if button == "BOOT" and gesture == "long" and action == "start_provisioning":
                raise _invalid("BOOT long press must never start provisioning or download mode")
    if buttons.get("KEY", {}).get("long") != "start_provisioning":
        raise _invalid("KEY long press must remain mapped to start_provisioning")
    playback = merged.get("playback") or {}
    if playback.get("source") not in {"photos", "storage_library"}:
        raise _invalid("playback.source must be photos or storage_library")
    if not isinstance(playback.get("sources", []), list):
        raise _invalid("playback.sources must be a list")
    if playback.get("order") not in {"shuffle", "weighted", "sequential", "recent"}:
        raise _invalid("playback.order is not supported")
    cleaned_sources = []
    seen_source_ids: set[str] = set()
    for src in playback.get("sources", []):
        if not isinstance(src, dict) or "album_id" not in src:
            raise _invalid("playback.sources entries need album_id")
        album_id = str(src["album_id"])
        weight = src.get("weight", 1)
        if (
            not isinstance(weight, (int, float))
            or isinstance(weight, bool)
            or not math.isfinite(float(weight))
            or not (0.1 <= float(weight) <= 10)
        ):
            raise _invalid("playback.sources weight must be a number in 0.1..10", album_id=album_id)
        if device_id:
            from ..models import DeviceAlbum, Album
            album = db.get(Album, album_id)
            linked = db.scalar(select(DeviceAlbum).where(DeviceAlbum.device_id == device_id, DeviceAlbum.album_id == album_id))
            if album is None or linked is None:
                raise _invalid("playback source album is not linked to this device", album_id=album_id)
        if album_id in seen_source_ids:
            continue
        seen_source_ids.add(album_id)
        clean_weight: int | float = round(float(weight), 3)
        if clean_weight == int(clean_weight):
            clean_weight = int(clean_weight)
        cleaned_sources.append({"album_id": album_id, "weight": clean_weight})
    # The list order is meaningful: sequential playback walks albums in this
    # order, while weighted/shuffle modes use the per-album weights or equal odds.
    playback["sources"] = cleaned_sources
    # Individually pinned photos live next to album sources.  They are deliberately not
    # existence-checked here: an applied queue may outlive a trashed photo and the runtime
    # skips stale/unavailable entries instead of letting an unrelated settings save fail.
    raw_asset_ids = playback.get("asset_ids")
    if raw_asset_ids is None:
        raw_asset_ids = []
    if not isinstance(raw_asset_ids, list):
        raise _invalid("playback.asset_ids must be a list")
    cleaned_asset_ids: list[str] = []
    seen_asset_ids: set[str] = set()
    for raw_asset_id in raw_asset_ids:
        if not isinstance(raw_asset_id, str):
            raise _invalid("playback.asset_ids entries must be strings")
        asset_id = raw_asset_id.strip()
        if not asset_id or asset_id in seen_asset_ids:
            continue
        seen_asset_ids.add(asset_id)
        cleaned_asset_ids.append(asset_id)
    if len(cleaned_asset_ids) > 500:
        raise _invalid("playback.asset_ids may contain at most 500 photos")
    playback["asset_ids"] = cleaned_asset_ids
    scenes = playback.get("scenes", [])
    if not isinstance(scenes, list) or len(scenes) > 16:
        raise _invalid("playback.scenes must be a list of at most 16 entries")
    cleaned_scenes = []
    for idx, sc in enumerate(scenes):
        if not isinstance(sc, dict):
            raise _invalid("playback.scenes entries must be objects")
        start = str(sc.get("start") or "")
        end = str(sc.get("end") or "")
        if not _validate_hhmm(start) or not _validate_hhmm(end):
            raise _invalid(f"playback.scenes[{idx}] start/end must be HH:MM")
        if start == end:
            raise _invalid(f"playback.scenes[{idx}] start and end cannot be equal")
        tpl = sc.get("template") or ""
        if tpl and tpl not in TEMPLATE_MAP:
            raise _invalid(f"playback.scenes[{idx}].template is unknown", template=tpl)
        pal = sc.get("palette_id") or ""
        if pal and pal not in PALETTES:
            raise _invalid(f"playback.scenes[{idx}].palette_id is unknown", palette_id=pal)
        days = sc.get("days", [0, 1, 2, 3, 4, 5, 6])
        if not isinstance(days, list) or any(not isinstance(d, int) or isinstance(d, bool) or not (0 <= d <= 6) for d in days):
            raise _invalid(f"playback.scenes[{idx}].days must contain integers 0..6")
        cleaned_scenes.append({
            "id": str(sc.get("id") or f"scene_{idx + 1}")[:36],
            "name": str(sc.get("name") or f"场景 {idx + 1}").strip()[:40],
            "enabled": bool(sc.get("enabled", True)),
            "days": sorted(set(days)) if days else [0, 1, 2, 3, 4, 5, 6],
            "start": start,
            "end": end,
            "template": tpl or None,
            "album_id": str(sc.get("album_id"))[:36] if sc.get("album_id") else None,
            "palette_id": pal or None,
        })
    playback["scenes"] = cleaned_scenes
    content_ids = (merged.get("content") or {}).get("source_ids", [])
    if not isinstance(content_ids, list):
        raise _invalid("content.source_ids must be a list")
    ai = merged.get("ai") or {}
    if not isinstance(ai, dict):
        raise _invalid("ai must be an object")
    if not isinstance(ai.get("enabled", False), bool):
        raise _invalid("ai.enabled must be boolean")
    wake_mode = str(ai.get("wake_mode") or "button_only")
    if wake_mode not in {"button_only", "wake_word", "always"}:
        raise _invalid("ai.wake_mode must be button_only | wake_word | always")
    ws_url = str(ai.get("xiaozhi_ws_url") or "").strip()
    if len(ws_url) > 512:
        raise _invalid("ai.xiaozhi_ws_url is too long")
    if ws_url and not (ws_url.startswith("ws://") or ws_url.startswith("wss://") or ws_url.startswith("http://") or ws_url.startswith("https://")):
        raise _invalid("ai.xiaozhi_ws_url must start with ws://, wss://, http:// or https://")
    speech_rate = ai.get("speech_rate", 1.0)
    if not isinstance(speech_rate, (int, float)) or isinstance(speech_rate, bool) or not (0.5 <= float(speech_rate) <= 2.0):
        raise _invalid("ai.speech_rate must be in 0.5..2.0")
    wake_word = str(ai.get("wake_word") or "小智").strip()
    if len(wake_word) > 32:
        raise _invalid("ai.wake_word must be at most 32 characters")
    persona = str(ai.get("persona") or "").strip()
    if len(persona) > 2000:
        raise _invalid("ai.persona must be at most 2000 characters")
    merged["ai"] = {
        "enabled": bool(ai.get("enabled", False)),
        "wake_mode": wake_mode,
        "xiaozhi_ws_url": ws_url,
        "agent_ref": str(ai.get("agent_ref") or "").strip()[:120],
        "voice": str(ai.get("voice") or "").strip()[:80],
        "speech_rate": round(float(speech_rate), 2),
        "wake_word": wake_word,
        "persona": persona,
    }
    merged.pop("meta", None)
    return merged
