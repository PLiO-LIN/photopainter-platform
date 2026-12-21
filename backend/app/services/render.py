"""Image edit pipeline, context builders, six-colour preview and rendered frame output."""
from __future__ import annotations

import base64
import calendar as pycalendar
import io
import logging
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import numpy as np
from PIL import Image, ImageEnhance, ImageOps
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import settings
from ..errors import APIError
from ..models import MediaAsset, SpecialDate, StorageObject
from .e6 import (
    CALIBRATED_RGB,
    FRAME_LEN,
    decode_e6,
    encode_codes,
    preview_png_from_codes,
    quantize,
    rotate_rgb_for_orientation,
)
from .settings import get_setting
from .templates import TEMPLATE_MAP, render_template
from .weather import get_weather

logger = logging.getLogger("photopainter.render")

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
        im = ImageOps.exif_transpose(im)
        return im.convert("RGB")
    except Exception as exc:
        raise APIError(422, "IMAGE_DECODE_FAILED", "Image could not be decoded") from exc


def load_asset_image(db: Session, asset: MediaAsset) -> Image.Image:
    from .storage import read_object
    obj = db.get(StorageObject, asset.original_object_id)
    if obj is None:
        raise APIError(404, "OBJECT_MISSING", "Original image object not found")
    return _load_rgb(read_object(db, obj))


def _clamp(v, lo, hi):
    return max(lo, min(hi, v))


def apply_edits(image: Image.Image, edit: dict | None) -> Image.Image:
    edit = edit or {}
    im = image.convert("RGB")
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
    return rotate_rgb_for_orientation(im, orientation)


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
    asset: MediaAsset,
    *,
    owner_user_id: str,
    config: dict | None = None,
    now_utc: datetime | None = None,
    voice_text: str | None = None,
    fetch_weather: bool = True,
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
    weather = None
    if fetch_weather and bool(get_setting(db, "weather_enabled")) and (widgets.get("weather") or {}).get("enabled", True):
        loc = get_setting(db, "default_weather_location") or {}
        wcity = (widgets.get("weather") or {}).get("city") or loc.get("name") or "深圳"
        wloc = loc if wcity == loc.get("name") else {}
        weather = get_weather(wcity, wloc.get("latitude"), wloc.get("longitude"), enabled=True)
    sd = _nearest_special_date(db, owner_user_id, today) if (widgets.get("anniversary") or {}).get("enabled", True) else None
    title = (asset.title or "").strip() or (asset.location_name or "").strip()
    if not title and asset.original_filename:
        title = asset.original_filename.rsplit(".", 1)[0][:36]
    caption_enabled = (widgets.get("caption") or {}).get("enabled", True)
    battery = None
    return {
        "now": now,
        "date_label": f"{now.month}月{now.day}日",
        "date_short": now.strftime("%Y.%m.%d"),
        "weekday": WEEKDAYS[now.weekday()],
        "lunar": lunar_label(today),
        "time_label": now.strftime("%H:%M"),
        "weather": weather,
        "weather_city": ((widgets.get("weather") or {}).get("city") or (get_setting(db, "default_weather_location") or {}).get("name") or "深圳"),
        "special_date": sd,
        "title": title[:120],
        "story": (asset.story_text or "").strip()[:500],
        "location": (asset.location_name or "").strip()[:80],
        "show_caption": bool(caption_enabled),
        "voice_text": voice_text,
        "airdrop_badge": (asset.source == "airdrop" or asset.source == "webhook"),
        "widgets": widgets,
        "battery": battery,
    }


def context_from_db(db: Session, owner_user_id: str, config: dict, now_utc: datetime | None = None) -> dict:
    """Lightweight context for non-photo templates."""
    dummy = MediaAsset(owner_user_id=owner_user_id, original_object_id="", original_filename="", mime_original="image/jpeg", original_bytes=0, sha256_original="", title="", story_text="")
    return build_context(db, dummy, owner_user_id=owner_user_id, config=config, now_utc=now_utc, fetch_weather=False)


def render_composition(
    db: Session,
    *,
    asset: MediaAsset,
    owner_user_id: str,
    config: dict | None = None,
    template: str | None = None,
    template_params: dict | None = None,
    edit: dict | None = None,
    dither: str | None = None,
    strength: float | None = None,
    orientation_deg: int | None = None,
    extra_assets: list[MediaAsset] | None = None,
    now_utc: datetime | None = None,
    fetch_weather: bool = True,
) -> dict:
    """Returns frame_bytes, preview_png, and metadata. Does not persist anything."""
    config = config or {}
    display = config.get("display") or {}
    tpl_id = template or display.get("template") or "museum_v1"
    if tpl_id not in TEMPLATE_MAP:
        raise APIError(422, "UNKNOWN_TEMPLATE", f"Unknown template: {tpl_id}")
    tpl_params = dict(display.get("template_params") or {})
    if template_params:
        tpl_params.update(template_params)
    dither_algo = dither or display.get("dither") or "floyd_steinberg"
    if dither_algo not in ("floyd_steinberg", "atkinson"):
        raise APIError(422, "INVALID_DITHER", "dither must be floyd_steinberg or atkinson")
    dparams = display.get("dither_params") or {}
    str_value = float(strength if strength is not None else dparams.get("strength", 1.0))
    # Build edit recipe from explicit edit, then config display effect fields and orientation.
    recipe = dict(edit or {})
    for key in ("brightness", "contrast", "saturation", "sharpness"):
        if key not in recipe and key in display:
            recipe[key] = display.get(key, 0)
    if "orientation_deg" not in recipe:
        recipe["orientation_deg"] = orientation_deg if orientation_deg is not None else display.get("orientation_deg", 0)
    source = load_asset_image(db, asset)
    edited = apply_edits(source, recipe)
    extras_imgs: list[Image.Image] = []
    for ex in extra_assets or []:
        try:
            extras_imgs.append(apply_edits(load_asset_image(db, ex), {"orientation_deg": recipe.get("orientation_deg", 0)}))
        except Exception:
            continue
    voice_text = None
    from ..models import VoiceClip
    vc = db.scalar(select(VoiceClip).where(VoiceClip.asset_id == asset.id, VoiceClip.status == "ready", VoiceClip.deleted_at.is_(None)).order_by(VoiceClip.created_at.desc()))
    if vc is not None:
        voice_text = vc.text or vc.title or "留声照片"
    ctx = build_context(db, asset, owner_user_id=owner_user_id, config=config, now_utc=now_utc, voice_text=voice_text, fetch_weather=fetch_weather)
    rgb = render_template(tpl_id, edited, ctx, tpl_params, extras_imgs)
    codes = quantize(np.asarray(rgb), dither_algo, str_value)
    frame = encode_codes(codes)
    assert len(frame) == FRAME_LEN
    preview = preview_png_from_codes(codes)
    return {
        "frame_bytes": frame,
        "preview_png": preview,
        "template": tpl_id,
        "template_params": tpl_params,
        "dither": dither_algo,
        "strength": str_value,
        "orientation_deg": int(recipe.get("orientation_deg", 0)),
        "edit": {k: recipe.get(k) for k in ("crop", "rotate", "flip_h", "flip_v", "brightness", "contrast", "saturation", "sharpness", "orientation_deg") if k in recipe},
        "ctx_summary": {
            "date": ctx["date_short"], "weekday": ctx["weekday"], "lunar": ctx["lunar"],
            "weather_available": ctx["weather"] is not None, "special_date": ctx["special_date"],
        },
        "frame": decode_e6(frame),
    }


def data_url(png_bytes: bytes) -> str:
    return "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")


def palette_info() -> list[dict]:
    return [
        {"code": code, "name": name, "hex": "#%02x%02x%02x" % CALIBRATED_RGB[code]}
        for code, name in ((0, "black"), (1, "white"), (2, "yellow"), (3, "red"), (5, "blue"), (6, "green"))
    ]
