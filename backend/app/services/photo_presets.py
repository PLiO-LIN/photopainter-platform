"""Validation and serialization for curated per-photo render presets."""
from __future__ import annotations

import math

from ..errors import APIError
from ..models import PhotoPreset
from .e6 import DEFAULT_DITHER, PALETTE_PROFILES, SUPPORTED_DITHERS
from .templates import FIT_MODES, MATTE_COLORS

_TOP_KEYS = {"orientation_deg", "template_params", "edit", "dither", "strength", "palette_id", "auto_enhance"}
_EDIT_KEYS = {"crop", "rotate", "flip_h", "flip_v", "brightness", "contrast", "saturation", "sharpness"}
_TUNE_KEYS = ("brightness", "contrast", "saturation", "sharpness")


def _bad(message: str):
    raise APIError(422, "INVALID_PHOTO_PRESET", message)


def _is_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def normalize_recipe(raw: dict, *, width: int | None = None, height: int | None = None) -> dict:
    """Return a canonical, bounded recipe or raise a stable 422 error.

    A preset controls only how the existing renderer treats the selected photo.
    It deliberately cannot carry a template, editable copy, weather or arbitrary
    template params: those stay explicit per-render/user choices.
    """
    if not isinstance(raw, dict):
        _bad("recipe must be an object")
    unknown = set(raw) - _TOP_KEYS
    if unknown:
        _bad(f"unsupported recipe fields: {', '.join(sorted(unknown))}")
    missing = _TOP_KEYS - set(raw)
    if missing:
        _bad(f"missing recipe fields: {', '.join(sorted(missing))}")

    orientation = raw.get("orientation_deg")
    if not _is_int(orientation) or orientation not in (0, 90, 180, 270):
        _bad("orientation_deg must be 0/90/180/270")

    tp_raw = raw.get("template_params")
    if not isinstance(tp_raw, dict):
        _bad("template_params must be an object")
    unknown = set(tp_raw) - {"fit_mode", "matte_color"}
    if unknown:
        _bad(f"unsupported template_params fields: {', '.join(sorted(unknown))}")
    if tp_raw.get("fit_mode") not in FIT_MODES:
        _bad(f"fit_mode must be one of {', '.join(FIT_MODES)}")
    if tp_raw.get("matte_color") not in MATTE_COLORS:
        _bad(f"matte_color must be one of {', '.join(MATTE_COLORS)}")
    tp = {"fit_mode": tp_raw["fit_mode"], "matte_color": tp_raw["matte_color"]}

    e_raw = raw.get("edit")
    if not isinstance(e_raw, dict):
        _bad("edit must be an object")
    unknown = set(e_raw) - _EDIT_KEYS
    if unknown:
        _bad(f"unsupported edit fields: {', '.join(sorted(unknown))}")
    edit: dict = {}
    crop = e_raw.get("crop")
    if crop is not None:
        if not isinstance(crop, dict) or set(crop) - {"x", "y", "w", "h"} or not {"x", "y", "w", "h"} <= set(crop):
            _bad("crop must contain normalized x,y,w,h")
        if not all(_is_number(crop[k]) for k in ("x", "y", "w", "h")):
            _bad("crop coordinates must be finite numbers")
        x, y, w, h = (float(crop[k]) for k in ("x", "y", "w", "h"))
        if not (0 <= x < 1 and 0 <= y < 1 and w > 0 and h > 0 and x + w <= 1.0001 and y + h <= 1.0001):
            _bad("crop must be inside the normalized source bounds")
        if width and height and (w * width < 16 or h * height < 16):
            _bad("crop must retain at least 16 pixels on each side")
        edit["crop"] = {"x": round(x, 6), "y": round(y, 6), "w": round(w, 6), "h": round(h, 6)}
    rotate = e_raw.get("rotate", 0)
    if rotate is not None:
        if not _is_int(rotate) or rotate not in (0, 90, 180, 270):
            _bad("rotate must be 0/90/180/270")
        edit["rotate"] = rotate
    for key in ("flip_h", "flip_v"):
        val = e_raw.get(key, False)
        if not isinstance(val, bool):
            _bad(f"{key} must be boolean")
        edit[key] = val
    for key in _TUNE_KEYS:
        val = e_raw.get(key, 0)
        if not _is_number(val) or not -100 <= float(val) <= 100:
            _bad(f"{key} must be a number in -100..100")
        edit[key] = int(round(float(val)))

    dither = raw.get("dither") or DEFAULT_DITHER
    if dither not in SUPPORTED_DITHERS:
        _bad(f"dither must be one of {', '.join(SUPPORTED_DITHERS)}")
    strength = raw.get("strength", 1.0)
    if not _is_number(strength) or not 0 <= float(strength) <= 2:
        _bad("strength must be a number in 0..2")
    palette_id = raw.get("palette_id")
    if palette_id not in PALETTE_PROFILES:
        _bad(f"palette_id must be one of {', '.join(PALETTE_PROFILES)}")
    auto_enhance = raw.get("auto_enhance")
    if not isinstance(auto_enhance, bool):
        _bad("auto_enhance must be boolean")
    return {
        "orientation_deg": orientation,
        "template_params": tp,
        "edit": edit,
        "dither": dither,
        "strength": round(float(strength), 4),
        "palette_id": palette_id,
        "auto_enhance": auto_enhance,
    }


def preset_public(row: PhotoPreset) -> dict:
    return {
        "asset_id": row.asset_id,
        "version": row.version,
        "name": row.name,
        "note": row.note,
        "recipe": row.recipe,
        "updated_at": row.updated_at.isoformat().replace("+00:00", "Z") if row.updated_at else None,
    }


def photo_preset_for_asset(db, asset_id: str | None) -> PhotoPreset | None:
    if not asset_id:
        return None
    return db.get(PhotoPreset, asset_id)
