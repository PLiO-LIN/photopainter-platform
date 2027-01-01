"""Image edit pipeline, context builders, six-colour preview and rendered frame output."""
from __future__ import annotations

import base64
import calendar as pycalendar
import copy
import io
import logging
import threading
from functools import wraps
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import numpy as np
from PIL import Image, ImageEnhance, ImageOps
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import settings
from ..errors import APIError
from ..models import DeviceState, MediaAsset, SpecialDate, StorageObject
from . import render_cache
from .e6 import (
    CALIBRATED_RGB,
    DEFAULT_DITHER,
    FRAME_LEN,
    PALETTE_PROFILES,
    SUPPORTED_DITHERS,
    color_histogram_from_codes,
    decode_e6,
    encode_codes,
    preview_png_from_codes,
    preview_webp_from_codes,
    rotate_codes_for_hardware,
    rotate_rgb_for_orientation,
)
from .environment import device_fields, summarize_environment, weather_settings
from .photo_presets import normalize_recipe, photo_preset_for_asset
from .settings import get_setting
from .templates import TEMPLATE_MAP, compose_template, compose_to_codes, compose_to_rgb
from .weather import get_weather

logger = logging.getLogger("photopainter.render")

# Rendering is CPU/NumPy-memory heavy.  A process-wide slot prevents concurrent
# editor previews from each materialising full-size float buffers and decoded
# sources at the same time.  Requests waiting here have not allocated the large
# temporary arrays yet.
_RENDER_SLOTS = threading.BoundedSemaphore(max(1, int(settings.render_max_concurrency)))


def _bounded_render(fn):
    @wraps(fn)
    def wrapped(*args, **kwargs):
        with _RENDER_SLOTS:
            return fn(*args, **kwargs)

    return wrapped


def _original_preview_webp(image: Image.Image) -> bytes | None:
    """Small high-quality WebP for the side-by-side original reference.

    This is display-only and never replaces source masters or exported PNGs.
    PNG remains the canonical lossless original preview in the internal cache.
    """
    buf = io.BytesIO()
    try:
        image.save(buf, format="WEBP", lossless=False, quality=90, method=4)
    except (KeyError, OSError):
        return None
    data = buf.getvalue()
    return data if data[:4] == b"RIFF" and data[8:12] == b"WEBP" else None

WEEKDAYS = ["星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日"]
LUNAR_MONTHS = ["正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊"]
LUNAR_DAYS = [
    "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
    "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
    "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
]


def lunar_label(day: date) -> str:
    try:
        from lunardate import LunarDate
        lunar = LunarDate.fromSolarDate(day.year, day.month, day.day)
        m = LUNAR_MONTHS[lunar.month - 1]
        d = LUNAR_DAYS[lunar.day - 1]
        return f"农历{m}月{d}"
    except Exception:
        return ""


def _load_rgb(data: bytes) -> Image.Image:
    try:
        im = Image.open(io.BytesIO(data))
        # Pillow's exif_transpose() copies the whole decoded bitmap even when
        # there is no orientation tag (or it is already upright).  The old
        # unconditional copy cost ~0.15s / 66MB for a 22MP photo without
        # changing a single pixel.  Only transpose when EXIF actually asks.
        try:
            orientation = im.getexif().get(0x0112)
        except Exception:
            orientation = None
        if orientation in (2, 3, 4, 5, 6, 7, 8):
            im = ImageOps.exif_transpose(im)
        if im.mode != "RGB":
            im = im.convert("RGB")
        else:
            im.load()
        return im
    except Exception as exc:
        raise APIError(422, "IMAGE_DECODE_FAILED", "Image could not be decoded") from exc


def _asset_storage_object(db: Session, asset: MediaAsset) -> StorageObject:
    obj = db.get(StorageObject, asset.original_object_id)
    if obj is None:
        raise APIError(404, "OBJECT_MISSING", "Original image object not found")
    return obj


def _source_image(db: Session, obj: StorageObject) -> Image.Image:
    """Decode once per immutable source object; repeated previews reuse the RGB bitmap."""
    from .storage import read_object

    key = ("source", obj.id, obj.sha256, obj.size_bytes)

    def loader():
        return _load_rgb(read_object(db, obj))

    image, _hit = render_cache.image_cache.get_or_load(key, loader)
    return image


def load_asset_image(db: Session, asset: MediaAsset) -> Image.Image:
    return _source_image(db, _asset_storage_object(db, asset))


def _clamp(v, lo, hi):
    return max(lo, min(hi, v))


def apply_edits(image: Image.Image, edit: dict | None, *, apply_orientation: bool = True) -> Image.Image:
    edit = edit or {}
    # Never mutate the caller's image; all edits below return a new image.
    # Avoid an unconditional full-size RGB copy when the source is already RGB.
    im = image if image.mode == "RGB" else image.convert("RGB")
    crop = edit.get("crop")
    if isinstance(crop, dict):
        try:
            x, y, w, h = float(crop.get("x", 0)), float(crop.get("y", 0)), float(crop.get("w", 1)), float(crop.get("h", 1))
            if w > 0 and h > 0:
                x = _clamp(x, 0, 0.99)
                y = _clamp(y, 0, 0.99)
                w = _clamp(w, 0.01, 1 - x)
                h = _clamp(h, 0.01, 1 - y)
                box = (int(x * im.width), int(y * im.height), int((x + w) * im.width), int((y + h) * im.height))
                if box[2] - box[0] >= 16 and box[3] - box[1] >= 16:
                    im = im.crop(box)
        except (TypeError, ValueError):
            raise APIError(422, "INVALID_EDIT", "crop must contain normalized x,y,w,h")
    rotate = int(edit.get("rotate", 0) or 0)
    if rotate not in (0, 90, 180, 270):
        raise APIError(422, "INVALID_EDIT", "rotate must be 0/90/180/270")
    if rotate:
        im = im.rotate(-rotate, expand=True)
    if edit.get("flip_h"):
        im = ImageOps.mirror(im)
    if edit.get("flip_v"):
        im = ImageOps.flip(im)
    for key, enhancer in (("brightness", ImageEnhance.Brightness), ("contrast", ImageEnhance.Contrast), ("saturation", ImageEnhance.Color), ("sharpness", ImageEnhance.Sharpness)):
        val = float(edit.get(key, 0) or 0)
        if val:
            factor = max(0.05, 1 + _clamp(val, -100, 100) / 100.0)
            im = enhancer(im).enhance(factor)
    orientation = int(edit.get("orientation_deg", 0) or 0)
    if orientation and orientation not in (0, 90, 180, 270):
        raise APIError(422, "INVALID_EDIT", "orientation_deg must be 0/90/180/270")
    return rotate_rgb_for_orientation(im, orientation) if apply_orientation else im


_EDIT_RECIPE_KEYS = ("crop", "rotate", "flip_h", "flip_v", "brightness", "contrast", "saturation", "sharpness")


def normalize_preview_edit(edit: dict) -> dict:
    """Validate an unsaved crop using the saved recipe's pixel/source bounds.

    Preview-only overrides never create or update a saved photo recipe.
    """
    allowed = {"crop", "rotate", "flip_h", "flip_v", "orientation_deg"}
    if not isinstance(edit, dict) or set(edit) - allowed:
        raise APIError(422, "INVALID_EDIT", "Unsupported preview edit fields")
    geometry = {key: edit[key] for key in ("crop", "rotate", "flip_h", "flip_v") if key in edit}
    recipe = normalize_recipe({
        "orientation_deg": 0, "template_params": {"fit_mode": "contain", "matte_color": "paper"},
        "edit": geometry, "dither": DEFAULT_DITHER, "strength": 1.0,
        "palette_id": "e6_default", "auto_enhance": False,
    })
    # Only override the fields actually supplied; the saved preset remains
    # the baseline for everything else (including tune and fit settings).
    out = {key: recipe["edit"].get(key) for key in geometry}
    if "orientation_deg" in edit:
        orient = edit["orientation_deg"]
        if orient is not None and (isinstance(orient, bool) or orient not in (0, 90, 180, 270)):
            raise APIError(422, "INVALID_EDIT", "orientation_deg must be 0/90/180/270")
        out["orientation_deg"] = orient
    return out


def _edit_recipe_is_identity(recipe: dict) -> bool:
    """Cheap check for a recipe that changes no pixel (orientation is applied later)."""
    if not recipe:
        return True
    crop = recipe.get("crop")
    if isinstance(crop, dict):
        try:
            x = float(crop.get("x", 0))
            y = float(crop.get("y", 0))
            w = float(crop.get("w", 1))
            h = float(crop.get("h", 1))
        except (TypeError, ValueError):
            return False
        if not (x == 0 and y == 0 and w == 1 and h == 1):
            return False
    elif crop is not None:
        return False
    try:
        if int(recipe.get("rotate", 0) or 0) != 0:
            return False
    except (TypeError, ValueError):
        return False
    if recipe.get("flip_h") or recipe.get("flip_v"):
        return False
    for key in ("brightness", "contrast", "saturation", "sharpness"):
        try:
            if float(recipe.get(key, 0) or 0) != 0:
                return False
        except (TypeError, ValueError):
            return False
    return True


def _edited_source_image(db: Session, obj: StorageObject, recipe: dict) -> Image.Image:
    """Apply the full edit recipe, reusing a cached full-size result for identical recipes.

    The key covers every geometric and colour parameter that ``apply_edits`` reads.
    ``orientation_deg`` is intentionally excluded: render passes it to the canvas
    layout/rotation stage, not to this function.
    """
    base = _source_image(db, obj)
    if _edit_recipe_is_identity(recipe):
        return base
    part = {k: recipe.get(k) for k in _EDIT_RECIPE_KEYS if k in recipe}
    key = (
        "edited", obj.id, obj.sha256, obj.size_bytes,
        render_cache.canonical_digest(part),
    )

    def loader():
        # Geometry/colour only: orientation is resolved by the canvas stage and
        # may be the string "auto", which apply_edits must never parse as int.
        return apply_edits(base, part, apply_orientation=False)

    image, _hit = render_cache.image_cache.get_or_load(key, loader)
    return image


def _png_bytes(image: Image.Image) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="PNG", optimize=False)
    return buf.getvalue()


def _original_png_from_comp(comp, palette_id: str) -> bytes:
    return _png_bytes(compose_to_rgb(comp, palette_id=palette_id))


def _extra_images(db: Session, extra_sources: list) -> tuple[list[Image.Image], bool]:
    """Decode/apply extras; the bool says whether every resolved extra rendered."""
    images: list[Image.Image] = []
    ok = True
    for _ex, obj in extra_sources:
        try:
            images.append(_edited_source_image(db, obj, {}))
        except Exception:
            ok = False
    return images, ok


def _format_exif(asset: MediaAsset | None) -> str:
    if asset is None:
        return ""
    parts: list[str] = []
    cam = (asset.camera_model or "").strip() or (asset.camera_make or "").strip()
    if cam:
        parts.append(cam[:24].upper())
    exp = asset.exposure if isinstance(asset.exposure, dict) else {}
    fl = exp.get("focal_length") or exp.get("FocalLength")
    if fl:
        s = str(fl).strip()
        parts.append(s.upper() if "mm" in s.lower() else f"{s}MM")
    ap = exp.get("f_number") or exp.get("aperture") or exp.get("FNumber")
    if ap:
        s = str(ap).strip()
        parts.append(s.upper() if s.lower().startswith("f") else f"F/{s}")
    sh = exp.get("exposure_time") or exp.get("shutter") or exp.get("ExposureTime")
    if sh:
        s = str(sh).strip()
        parts.append(s.upper() if s.lower().endswith("s") else f"{s}S")
    iso_v = exp.get("iso") or exp.get("ISO") or exp.get("ISOSpeedRatings")
    if iso_v:
        parts.append(f"ISO {iso_v}")
    return " · ".join(parts[:4])


def _nearest_special_date(db: Session, owner_user_id: str, local_today: date) -> dict | None:
    rows = list(db.scalars(select(SpecialDate).where(SpecialDate.owner_user_id == owner_user_id, SpecialDate.enabled == True)))  # noqa: E712
    best: tuple[int, dict] | None = None
    for row in rows:
        try:
            if row.lunar_month and row.lunar_day:
                from lunardate import LunarDate
                candidates = []
                for yr in (local_today.year, local_today.year + 1, local_today.year + 2):
                    try:
                        sd = LunarDate(yr, row.lunar_month, row.lunar_day).toSolarDate()
                        candidates.append(date(sd.year, sd.month, sd.day))
                    except Exception:
                        continue
                nxt = next((d for d in sorted(candidates) if d >= local_today), None)
            elif row.event_date:
                base = row.event_date
                yr = local_today.year
                while True:
                    try:
                        cand = base.replace(year=yr)
                    except ValueError:
                        cand = base.replace(year=yr, day=28)
                    if cand >= local_today:
                        nxt = cand
                        break
                    yr += 1
                    if yr > local_today.year + 100:
                        nxt = None
                        break
            else:
                continue
            if nxt is None:
                continue
            days = (nxt - local_today).days
            item = {
                "title": row.title,
                "days_until": days,
                "date_label": f"{nxt.month}月{nxt.day}日",
                "caption": ("就是今天" if days == 0 else f"还有 {days} 天") + (" · " + row.notes if row.notes else ""),
                "kind": row.date_type,
            }
            if best is None or days < best[0]:
                best = (days, item)
        except Exception:
            continue
    return best[1] if best else None


def build_context(
    db: Session,
    asset: MediaAsset | None,
    *,
    owner_user_id: str,
    config: dict | None = None,
    now_utc: datetime | None = None,
    voice_text: str | None = None,
    fetch_weather: bool = True,
    device_state: DeviceState | None = None,
    message_override: str | None = None,
    content_item: dict | None = None,
    qr_url: str | None = None,
    on_this_day_years: int | None = None,
    author: str | None = None,
) -> dict:
    config = config or {}
    display = config.get("display") or {}
    refresh = config.get("refresh") or {}
    tz_name = refresh.get("timezone") or "Asia/Shanghai"
    try:
        tz = ZoneInfo(tz_name)
    except Exception:
        tz = ZoneInfo("Asia/Shanghai")
    now = (now_utc or datetime.now(timezone.utc)).astimezone(tz)
    today = now.date()
    widgets = display.get("widgets") or {}
    wcfg = weather_settings(db, config)
    wcity = wcfg["city"]
    weather_enabled = wcfg["enabled"]
    weather = None
    weather_attempted = False
    if fetch_weather and weather_enabled and wcfg["widget_enabled"]:
        wloc = wcfg["location"] or {}
        weather = get_weather(wcity, wloc.get("latitude"), wloc.get("longitude"), enabled=True)
        weather_attempted = True
    sd = _nearest_special_date(db, owner_user_id, today) if (widgets.get("anniversary") or {}).get("enabled", True) else None
    title = ""
    story = ""
    location = ""
    airdrop_badge = False
    if asset is not None:
        title = (asset.title or "").strip() or (asset.location_name or "").strip()
        if not title and asset.original_filename:
            title = asset.original_filename.rsplit(".", 1)[0][:36]
        story = (asset.story_text or "").strip()[:500]
        location = (asset.location_name or "").strip()[:80]
        airdrop_badge = asset.source in ("airdrop", "webhook")
    if message_override and message_override.strip():
        msg = message_override.strip()[:500]
        story = msg
        if not title and asset is None:
            title = ""
    caption_enabled = (widgets.get("caption") or {}).get("enabled", True)
    battery_percent = device_state.battery_percent if device_state is not None else None
    charging = device_state.charging if device_state is not None else None
    battery_mode = (widgets.get("battery") or {}).get("mode", "low_only")
    battery = None
    if battery_percent is not None:
        if battery_mode == "always" or (battery_mode == "low_only" and battery_percent <= 20):
            battery = max(0.0, min(1.0, battery_percent / 100.0))
    indoor = None
    environment = None
    indoor_enabled = (widgets.get("indoor") or {}).get("enabled", True) if "indoor" in widgets else True
    if indoor_enabled:
        dev_t, dev_h, _dev_obs = device_fields(device_state)
        device_complete = dev_t is not None and dev_h is not None
        # Weather is fetched only when actually needed: either the weather
        # widget asked for it above, or a missing device reading may fall back.
        if fetch_weather and weather_enabled and not device_complete and not weather_attempted:
            wloc = wcfg["location"] or {}
            weather = get_weather(wcity, wloc.get("latitude"), wloc.get("longitude"), enabled=True)
            weather_attempted = True
        environment = summarize_environment(
            device_state, weather=weather, weather_settings=wcfg,
            weather_enabled=weather_enabled, weather_attempted=weather_attempted, now_utc=now_utc,
        )
        if environment["temperature_c"] is not None or environment["humidity_rh"] is not None:
            indoor = environment
    if on_this_day_years and on_this_day_years > 0:
        tag = f"{on_this_day_years} 年前的今天"
        if not story:
            story = tag
        elif tag not in story:
            story = f"{tag} · {story}"
    return {
        "now": now,
        "date_label": f"{now.month}月{now.day}日",
        "date_short": now.strftime("%Y.%m.%d"),
        "weekday": WEEKDAYS[now.weekday()],
        "lunar": lunar_label(today) if (widgets.get("lunar") or {}).get("enabled", True) else "",
        "time_label": now.strftime("%H:%M"),
        "weather": weather,
        "weather_city": wcity,
        "indoor": indoor,
        "environment": environment,
        "special_date": sd,
        "title": title[:120],
        "story": story[:500],
        "message": (message_override or "").strip()[:500],
        "message_override": (message_override or "").strip()[:500],
        "location": location,
        "exif": _format_exif(asset),
        "exif_summary": _format_exif(asset),
        "content_item": content_item,
        "qr_url": (qr_url or "").strip()[:300] or None,
        "author": (author or "").strip()[:48],
        "on_this_day_years": on_this_day_years,
        "show_caption": bool(caption_enabled),
        "voice_text": voice_text,
        "airdrop_badge": airdrop_badge,
        "widgets": widgets,
        "battery": battery,
        "battery_percent": battery_percent if battery is not None else None,
        "charging": charging,
    }


def context_from_db(db: Session, owner_user_id: str, config: dict, now_utc: datetime | None = None) -> dict:
    """Lightweight context for non-photo templates."""
    return build_context(db, None, owner_user_id=owner_user_id, config=config, now_utc=now_utc, fetch_weather=False)


@_bounded_render
def render_composition(
    db: Session,
    *,
    asset: MediaAsset | None,
    owner_user_id: str,
    config: dict | None = None,
    template: str | None = None,
    template_params: dict | None = None,
    edit: dict | None = None,
    dither: str | None = None,
    strength: float | None = None,
    palette_id: str | None = None,
    auto_enhance: bool | None = None,
    orientation_deg: int | None = None,
    extra_assets: list[MediaAsset] | None = None,
    now_utc: datetime | None = None,
    fetch_weather: bool = True,
    include_original: bool = False,
    device_state: DeviceState | None = None,
    message_override: str | None = None,
    content_item: dict | None = None,
    qr_url: str | None = None,
    on_this_day_years: int | None = None,
    author: str | None = None,
    use_photo_preset: bool = True,
    draft: bool = False,
) -> dict:
    """Returns frame_bytes, preview_png, optional original_png, and metadata. Does not persist anything."""
    config = config or {}
    display = config.get("display") or {}
    tpl_id = template or display.get("template") or "pure_canvas_v1"
    if tpl_id == "none":
        tpl_id = "pure_canvas_v1"
    if tpl_id not in TEMPLATE_MAP:
        raise APIError(422, "UNKNOWN_TEMPLATE", f"Unknown template: {tpl_id}")
    tpl_def = TEMPLATE_MAP[tpl_id]
    if asset is None and not tpl_def.supports_no_photo:
        raise APIError(422, "ASSET_REQUIRED", "当前模板需要选择一张照片，或切换为「今日便签」纯文字模板")
    # A curated per-photo preset is the baseline for this photo. Explicit
    # request fields still win (manual editing), while global device settings
    # fill anything the preset does not specify. It never changes the template
    # or user copy, and never edits the stored source master.
    preset = photo_preset_for_asset(db, asset.id) if asset is not None and use_photo_preset else None
    preset_recipe: dict = {}
    if preset is not None:
        try:
            preset_recipe = normalize_recipe(preset.recipe or {}, width=asset.width, height=asset.height)
        except APIError as exc:
            # A bad saved row must not brick device playback; fall back to the
            # device defaults and leave the invalid data visible to operators.
            logger.warning("Ignoring invalid photo preset %s v%s: %s", preset.asset_id, preset.version, exc.code)
            preset_recipe = {}
    preset_tp = preset_recipe.get("template_params") or {}
    preset_edit = dict(preset_recipe.get("edit") or {})
    tpl_params = dict(display.get("template_params") or {})
    tpl_params.update(preset_tp)
    if template_params:
        tpl_params.update(template_params)
    dither_algo = dither or preset_recipe.get("dither") or display.get("dither") or DEFAULT_DITHER
    if dither_algo not in SUPPORTED_DITHERS:
        raise APIError(422, "INVALID_DITHER", f"dither must be one of {', '.join(SUPPORTED_DITHERS)}")
    pal_id = palette_id or preset_recipe.get("palette_id") or display.get("palette_id") or "e6_default"
    if pal_id not in PALETTE_PROFILES:
        raise APIError(422, "INVALID_PALETTE", f"palette_id must be one of {', '.join(PALETTE_PROFILES)}")
    if auto_enhance is not None:
        auto_enh = bool(auto_enhance)
    elif "auto_enhance" in preset_recipe:
        auto_enh = bool(preset_recipe["auto_enhance"])
    else:
        auto_enh = bool(display.get("auto_enhance", False))
    dparams = display.get("dither_params") or {}
    str_value = float(strength if strength is not None else preset_recipe.get("strength", dparams.get("strength", 1.0)))
    # Build the pixel recipe: saved preset < explicit request < global defaults
    # only where neither supplied a value. An explicit `crop: null` clears a
    # preset crop, which lets the editor really remove it when the user resets.
    recipe = dict(preset_edit)
    recipe.update(normalize_preview_edit(edit) if draft and edit is not None else (edit or {}))
    for key in ("brightness", "contrast", "saturation", "sharpness"):
        if key not in recipe and key in display:
            recipe[key] = display.get(key, 0)
    if "orientation_deg" not in recipe:
        if orientation_deg is not None:
            recipe["orientation_deg"] = orientation_deg
        elif "orientation_deg" in preset_recipe:
            recipe["orientation_deg"] = preset_recipe["orientation_deg"]
        else:
            recipe["orientation_deg"] = display.get("orientation_deg", 0)
    orient_raw = recipe.get("orientation_deg", 0)
    source_w = source_h = 0.0
    if asset is not None:
        try:
            source_w = float(getattr(asset, "width", None))
            source_h = float(getattr(asset, "height", None))
        except (TypeError, ValueError):
            source_w = source_h = 0.0
        if source_w > 0 and source_h > 0:
            rotate = int(recipe.get("rotate", 0) or 0)
            if rotate in (90, 270):
                source_w, source_h = source_h, source_w
            crop = recipe.get("crop")
            if isinstance(crop, dict):
                try:
                    cw = float(crop.get("w", 1))
                    ch = float(crop.get("h", 1))
                    if 0 < cw <= 1 and 0 < ch <= 1:
                        source_w, source_h = source_w * cw, source_h * ch
                except (TypeError, ValueError):
                    pass
    if orient_raw == "auto":
        # A frame has one fixed physical placement. 'auto' follows that mount
        # (landscape=0, portrait=90), not each photo's own aspect; otherwise a
        # mixed carousel would rotate individual photos sideways on the wall.
        # Legacy configs without mount_orientation keep the old aspect rule.
        mount = display.get("mount_orientation")
        if mount == "portrait":
            orient = 90
        elif mount == "landscape":
            orient = 0
        elif source_w > 0 and source_h > 0:
            orient = 90 if source_h > source_w else 0
        else:
            orient = 0
    else:
        try:
            orient = int(orient_raw or 0)
        except (TypeError, ValueError):
            orient = -1
    if orient not in (0, 90, 180, 270):
        raise APIError(422, "INVALID_EDIT", "orientation_deg must be auto/0/90/180/270")
    canvas_size = (480, 800) if orient in (90, 270) else (800, 480)
    if (orient_raw == "auto" and display.get("mount_orientation") in ("landscape", "portrait")
            and display.get("mixed_orientation") == "crop" and asset is not None
            and source_w > 0 and source_h > 0):
        canvas_portrait = orient in (90, 270)
        source_portrait = source_h > source_w * 1.02
        source_landscape = source_w > source_h * 1.02
        if (source_portrait and not canvas_portrait) or (source_landscape and canvas_portrait):
            # Smart centered cover crop: fills the fixed mount with no white
            # bars and never rotates the photo sideways. Pure-canvas honors
            # this by placing the photo edge-to-edge in the 800x480/480x800 box.
            tpl_params["fit_mode"] = "cover"
    # Interactive sliders ask for a half-resolution draft. The E6 quantization
    # dominates preview latency, so 1/4 the pixels plus no frame/PNG export
    # makes dragging responsive; the final 800x480 frame is rendered on pause.
    render_size = canvas_size
    if draft and tpl_id == "pure_canvas_v1":
        render_size = (max(1, canvas_size[0] // 2), max(1, canvas_size[1] // 2))
    if draft:
        include_original = False

    # Resolve immutable storage identities first.  A missing extra object keeps
    # the old behaviour: it is skipped instead of failing the composition.
    asset_obj = _asset_storage_object(db, asset) if asset is not None else None
    extra_sources: list = []
    for ex in extra_assets or []:
        try:
            ex_obj = _asset_storage_object(db, ex)
        except Exception:
            continue
        extra_sources.append((ex, ex_obj))

    voice_text = None
    if asset is not None:
        from ..models import VoiceClip
        vc = db.scalar(select(VoiceClip).where(VoiceClip.asset_id == asset.id, VoiceClip.status == "ready", VoiceClip.deleted_at.is_(None)).order_by(VoiceClip.created_at.desc()))
        if vc is not None:
            voice_text = vc.text or vc.title or "留声照片"
    ctx = build_context(
        db, asset, owner_user_id=owner_user_id, config=config, now_utc=now_utc,
        voice_text=voice_text, fetch_weather=fetch_weather, device_state=device_state,
        message_override=message_override, content_item=content_item, qr_url=qr_url,
        on_this_day_years=on_this_day_years, author=author,
    )

    # A preview is a pure function of everything below.  Include the whole
    # canonical render context (date, lunar, weather, environment, special date,
    # voice caption, author, content item, ...), not just the obvious knobs.
    # `include_original` is deliberately absent: it only controls the optional
    # undithered PNG, which lives beside the same cached base result.
    # Pure Canvas never reads the wall-clock value from the context. Keep its
    # other context inputs (caption switch, QR URL, asset metadata, etc.) in
    # the key, but do not evict an otherwise identical preview just because
    # the minute stamp ticked. Date-bearing templates still include it.
    cache_ctx = ctx
    if tpl_id == "pure_canvas_v1":
        cache_ctx = dict(ctx)
        # These are render-call clock stamps, not user data. Temperature,
        # humidity, caption switch and the other meaningful context fields
        # still invalidate normally.
        cache_ctx.pop("now", None)
        cache_ctx.pop("time_label", None)
        for key in ("environment", "indoor"):
            value = cache_ctx.get(key)
            if isinstance(value, dict):
                cache_ctx[key] = {k: v for k, v in value.items() if k != "fetched_at"}
    cache_payload = {
        "use_photo_preset": use_photo_preset,
        "preset_version": getattr(preset, "version", None),
        "template": tpl_id,
        "template_params": tpl_params,
        "edit": recipe,
        "dither": dither_algo,
        "strength": str_value,
        "palette_id": pal_id,
        "auto_enhance": auto_enh,
        "orientation_deg": orient,
        "canvas": list(canvas_size),
        "render_size": list(render_size),
        "draft": bool(draft),
        "context": render_cache.canonical_context(cache_ctx),
        "asset": render_cache.asset_fingerprint(asset, asset_obj) if asset is not None else None,
        "extras": [render_cache.asset_fingerprint(ex, obj) for ex, obj in extra_sources],
        "extra_asset_ids": [a.id for a in (extra_assets or [])],
    }
    cache_key = render_cache.result_cache_key(cache_payload)
    cached = render_cache.result_cache.get_entry(cache_key)
    if cached is not None:
        cached_base = cached["base"]
        if draft:
            return copy.deepcopy(cached_base)
        cached_original = cached.get("original_png")
        cached_original_webp = cached.get("original_webp")
        if include_original and (cached_original is None or cached_original_webp is None):
            # Base was previously rendered without the original preview.  Only
            # the undithered RGB composition + PNG encode are missing; source
            # decode, edits and quantisation all stay cached upstream.
            cached_edited = _edited_source_image(db, asset_obj, recipe) if asset_obj is not None else None
            cached_extras, cached_extras_ok = _extra_images(db, extra_sources)
            if cached_extras_ok:
                cached_comp = compose_template(tpl_id, cached_edited, ctx, tpl_params, cached_extras, size=canvas_size)
                cached_orig_img = compose_to_rgb(cached_comp, palette_id=pal_id)
                cached_original = _png_bytes(cached_orig_img)
                cached_original_webp = _original_preview_webp(cached_orig_img)
                render_cache.result_cache.attach_original(cache_key, cached_original, cached_original_webp)
        if not include_original or cached_original is not None:
            out = copy.deepcopy(cached_base)
            if include_original:
                out["original_png"] = cached_original
                out["original_webp"] = cached_original_webp
            return out

    edited = _edited_source_image(db, asset_obj, recipe) if asset_obj is not None else None
    extras_imgs, extras_ok = _extra_images(db, extra_sources)
    comp = compose_template(tpl_id, edited, ctx, tpl_params, extras_imgs, size=render_size)
    upright_codes = compose_to_codes(comp, dither=dither_algo, strength=str_value, palette_id=pal_id, auto_enhance=auto_enh)
    if draft:
        hw_codes = upright_codes
        frame = b""
        preview = None
        try:
            preview_webp = preview_webp_from_codes(upright_codes, palette_id=pal_id)
        except RuntimeError:
            preview_webp = None
            preview = preview_png_from_codes(upright_codes, palette_id=pal_id)
    else:
        hw_codes = rotate_codes_for_hardware(upright_codes, orient)
        frame = encode_codes(hw_codes)
        assert len(frame) == FRAME_LEN
        preview = preview_png_from_codes(upright_codes, palette_id=pal_id)
        try:
            preview_webp = preview_webp_from_codes(upright_codes, palette_id=pal_id)
        except RuntimeError:
            preview_webp = None
    original_png = None
    original_webp = None
    if include_original:
        original_img = compose_to_rgb(comp, palette_id=pal_id)
        original_png = _png_bytes(original_img)
        original_webp = _original_preview_webp(original_img)
    edit_out = {k: recipe.get(k) for k in ("crop", "rotate", "flip_h", "flip_v", "brightness", "contrast", "saturation", "sharpness", "orientation_deg") if k in recipe}
    edit_out["orientation_deg"] = orient
    edit_out["palette_id"] = pal_id
    edit_out["auto_enhance"] = auto_enh
    edit_out["strength"] = str_value
    edit_out["extra_asset_ids"] = [a.id for a in (extra_assets or [])]
    base_result = {
        "frame_bytes": frame,
        "preview_png": preview,
        "preview_webp": preview_webp,
        "original_png": None,
        "original_webp": None,
        "template": tpl_id,
        "template_params": tpl_params,
        "dither": dither_algo,
        "strength": str_value,
        "palette_id": pal_id,
        "auto_enhance": auto_enh,
        "orientation_deg": orient,
        "preview_width": render_size[0],
        "preview_height": render_size[1],
        "color_histogram": color_histogram_from_codes(hw_codes),
        "resolved_texts": comp.resolved_texts,
        "edit": edit_out,
        "ctx_summary": {
            "date": ctx["date_short"], "weekday": ctx["weekday"], "lunar": ctx["lunar"],
            "weather_available": ctx["weather"] is not None, "special_date": ctx["special_date"],
            "indoor_available": ctx["indoor"] is not None,
            "environment_source": (ctx.get("environment") or {}).get("source"),
            "environment_location": ((ctx.get("environment") or {}).get("location") or {}).get("name"),
            "weather_source": (ctx.get("weather") or {}).get("source"),
        },
        "frame": None if draft else decode_e6(frame),
        "draft": bool(draft),
    }
    entry = {"base": base_result, "original_png": original_png, "original_webp": original_webp}
    if extras_ok:
        render_cache.result_cache.put(cache_key, entry, render_cache.result_entry_size(entry))
    out = copy.deepcopy(base_result)
    if include_original:
        out["original_png"] = original_png
        out["original_webp"] = original_webp
    return out


def data_url(png_bytes: bytes) -> str:
    mime = "image/webp" if png_bytes[:4] == b"RIFF" and png_bytes[8:12] == b"WEBP" else "image/png"
    return f"data:{mime};base64," + base64.b64encode(png_bytes).decode("ascii")


def preview_data_url(result: dict) -> str:
    """Preferred transfer representation for a rendered result (WebP when available)."""
    return data_url(result.get("preview_webp") or result["preview_png"])


def original_preview_data_url(result: dict) -> str | None:
    """Compact visual reference for comparison; exports still use the lossless PNG."""
    data = result.get("original_webp") or result.get("original_png")
    return data_url(data) if data else None


def palette_info() -> list[dict]:
    return [
        {"code": code, "name": name, "hex": "#%02x%02x%02x" % CALIBRATED_RGB[code]}
        for code, name in ((0, "black"), (1, "white"), (2, "yellow"), (3, "red"), (5, "blue"), (6, "green"))
    ]
