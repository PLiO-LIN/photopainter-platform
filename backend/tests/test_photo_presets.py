"""Saved per-photo presets: validation, rendering precedence, orientation and ownership."""
from __future__ import annotations

import hashlib
import io
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from PIL import Image

from app.errors import APIError
from app.models import PhotoPreset, StorageObject, SystemSetting
from app.routers import photo_presets as router
from app.services import e6, render, render_cache, storage
from app.services.photo_presets import normalize_recipe

NOW = datetime(2026, 12, 24, 1, 30, tzinfo=timezone.utc)


def _raw_portrait() -> bytes:
    # Upright portrait master: warm red above, deep blue below.  A canvas/device
    # mounted portrait (orientation 90) must show it upright in this same order.
    im = Image.new("RGB", (480, 800))
    px = im.load()
    for y in range(800):
        for x in range(480):
            px[x, y] = (220, 50, 35) if y < 400 else (20, 65, 210)
    b = io.BytesIO()
    im.save(b, format="JPEG", quality=97)
    return b.getvalue()


RAW = _raw_portrait()
ASSET_ID = "asset-portrait"
OBJ_ID = "obj-portrait"
OBJ = SimpleNamespace(id=OBJ_ID, sha256=hashlib.sha256(RAW).hexdigest(), size_bytes=len(RAW), state="active")
ASSET = SimpleNamespace(
    id=ASSET_ID, original_object_id=OBJ_ID, title="Portrait plate", story_text="", location_name="",
    original_filename="portrait.jpg", source="upload", camera_model=None, camera_make=None, exposure={},
    owner_user_id="owner-1", media_type="image", status="active", width=480, height=800,
)


def _recipe(**overrides) -> dict:
    raw = {
        "orientation_deg": 90,
        "template_params": {"fit_mode": "contain", "matte_color": "paper"},
        "edit": {"brightness": 3, "contrast": 2, "saturation": -1, "sharpness": 1},
        "dither": "atkinson", "strength": 0.82, "palette_id": "e6_paper", "auto_enhance": False,
    }
    raw.update(overrides)
    return normalize_recipe(raw)


def _preset(recipe=None):
    return SimpleNamespace(asset_id=ASSET_ID, version=3, name="测试预设", note="测试说明", recipe=recipe or _recipe(), updated_at=NOW)


class RegistryDB:
    def __init__(self, preset=None):
        self.preset = preset

    def get(self, model, ident=None):
        if model is StorageObject:
            return OBJ if ident == OBJ_ID else None
        if model is PhotoPreset:
            return self.preset if self.preset is not None and ident == ASSET_ID else None
        if model is SystemSetting:
            return None
        return None

    def scalar(self, *_args, **_kwargs):
        return None

    def scalars(self, *_args, **_kwargs):
        return []


@pytest.fixture(autouse=True)
def _clean_caches(monkeypatch):
    render_cache.clear()
    e6._quantize_region_cached.cache_clear()
    monkeypatch.setattr(storage, "read_object", lambda _db, _obj: RAW)
    yield
    render_cache.clear()
    e6._quantize_region_cached.cache_clear()


def _render(db, **kwargs):
    params = dict(asset=ASSET, owner_user_id="owner-1", config={}, template="pure_canvas_v1", now_utc=NOW, fetch_weather=False)
    params.update(kwargs)
    return render.render_composition(db, **params)


def test_saved_preset_is_baseline_when_request_omits_fields():
    out = _render(RegistryDB(_preset()))
    assert out["orientation_deg"] == 90
    assert out["dither"] == "atkinson" and out["strength"] == pytest.approx(0.82)
    assert out["palette_id"] == "e6_paper" and out["auto_enhance"] is False
    assert out["template_params"] == {"fit_mode": "contain", "matte_color": "paper"}
    for key, value in {"brightness": 3, "contrast": 2, "saturation": -1, "sharpness": 1}.items():
        assert out["edit"][key] == value
    assert (out["preview_width"], out["preview_height"]) == (480, 800)


def test_portrait_orientation_previews_upright_and_rotates_hardware_codes():
    out = _render(RegistryDB(_preset()))
    preview = Image.open(io.BytesIO(out["preview_png"])).convert("RGB")
    assert preview.size == (480, 800)  # displayed upright portrait
    top = preview.crop((0, 50, 480, 180))
    bottom = preview.crop((0, 620, 480, 750))
    tr, tg, tb = [sum(channel.getdata()) / (len(channel.getdata())) for channel in top.split()]
    br, bg, bb = [sum(channel.getdata()) / (len(channel.getdata())) for channel in bottom.split()]
    assert tr > tb * 1.4 and tr > tg  # original top is red, not sideways
    assert bb > br * 1.4 and bb > bg  # original bottom is blue
    # The packed hardware buffer is rotated CCW for a frame mounted 90deg CW.
    decoded = e6.decode_e6(out["frame_bytes"])
    assert decoded.codes.shape == (480, 800)
    hw_rgb = e6.rgb_from_codes(decoded.codes, palette_id="e6_paper")
    left = hw_rgb[:, :120].reshape(-1, 3).mean(axis=0)
    right = hw_rgb[:, 680:].reshape(-1, 3).mean(axis=0)
    assert left[0] > left[2] + 30 and right[2] > right[0] + 15


def test_explicit_fields_override_saved_preset_and_null_crop_clears_it():
    crop = {"x": 0.1, "y": 0.1, "w": 0.8, "h": 0.8}
    db = RegistryDB(_preset(_recipe(edit={"crop": crop, "brightness": 4, "contrast": 2, "saturation": 1, "sharpness": 2})))
    out = _render(db, orientation_deg=0, dither="blue_noise", strength=1.2, palette_id="e6_vivid", auto_enhance=True,
                  template_params={"fit_mode": "cover", "matte_color": "ink"},
                  edit={"crop": None, "brightness": 0, "contrast": 0, "saturation": 0, "sharpness": 0})
    assert out["orientation_deg"] == 0 and (out["preview_width"], out["preview_height"]) == (800, 480)
    assert out["dither"] == "blue_noise" and out["strength"] == pytest.approx(1.2)
    assert out["palette_id"] == "e6_vivid" and out["auto_enhance"] is True
    assert out["template_params"] == {"fit_mode": "cover", "matte_color": "ink"}
    assert out["edit"].get("crop") is None
    assert all(out["edit"][k] == 0 for k in ("brightness", "contrast", "saturation", "sharpness"))


def test_use_photo_preset_false_ignores_saved_row_and_invalid_row_falls_back():
    off = _render(RegistryDB(_preset()), use_photo_preset=False)
    assert off["orientation_deg"] == 0 and (off["preview_width"], off["preview_height"]) == (800, 480)
    assert off["dither"] == e6.DEFAULT_DITHER and off["palette_id"] == "e6_default"
    # Corrupt stored data cannot brick previews/device playback.
    broken = _render(RegistryDB(_preset({"unknown": "garbage"})))
    assert broken["orientation_deg"] == 0 and broken["dither"] == e6.DEFAULT_DITHER


def test_saved_crop_is_applied_to_actual_rendered_pixels():
    crop = {"x": 0, "y": 0, "w": 0.5, "h": 0.5}
    db = RegistryDB(_preset(_recipe(orientation_deg=0, edit={"crop": crop, "brightness": 0, "contrast": 0, "saturation": 0, "sharpness": 0},
                                              template_params={"fit_mode": "cover", "matte_color": "paper"})))
    out = _render(db)
    assert out["edit"]["crop"] == crop
    preview = Image.open(io.BytesIO(out["preview_png"])).convert("RGB")
    # Only the red upper-left region remains in the crop: no blue survives.
    pixels = list(preview.resize((48, 48)).getdata())
    assert sum(1 for r, g, b in pixels if r > b * 1.4) > len(pixels) * 0.9


def _actor(user_id="reader-1", role="user"):
    return SimpleNamespace(user=SimpleNamespace(id=user_id, role=role))


def _http_request():
    return SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))


def test_non_owner_cannot_write_public_photo_preset():
    payload = router.PhotoPresetIn(name="hack", note="", recipe=_recipe())
    # Public readability doesn't confer write access.
    with pytest.raises(APIError) as exc:
        router.put_photo_preset(ASSET_ID, payload, _http_request(), _actor(), RegistryDB())
    assert exc.value.status_code in (403, 404)
    assert exc.value.code in ("FORBIDDEN", "NOT_FOUND")


def test_preset_read_exposes_edit_capability_without_granting_it(monkeypatch):
    monkeypatch.setattr(router, "get_owned_asset", lambda *_args, **_kwargs: ASSET)
    db = RegistryDB(_preset())
    owner = router.get_photo_preset(ASSET_ID, _actor("owner-1"), db)
    assert owner["preset"]["name"] == "测试预设" and owner["editable"] is True
    reader = router.get_photo_preset(ASSET_ID, _actor("reader-1"), db)
    assert reader["preset"]["version"] == 3 and reader["editable"] is False
    admin = router.get_photo_preset(ASSET_ID, _actor("admin-1", "super_admin"), db)
    assert admin["editable"] is True


@pytest.mark.parametrize("mutate", [
    lambda r: r.update(orientation_deg=45),
    lambda r: r.update(dither="bogus"),
    lambda r: r.update(palette_id="cmyk"),
    lambda r: r.update(strength=2.1),
    lambda r: r.update(auto_enhance="yes"),
    lambda r: r.update(extra="unsafe"),
    lambda r: r["template_params"].update(fit_mode="scale"),
    lambda r: r["template_params"].update(texts={"title": "not allowed"}),
    lambda r: r["edit"].update(crop={"x": -.1, "y": 0, "w": 1, "h": 1}),
    lambda r: r["edit"].update(crop={"x": .8, "y": 0, "w": .4, "h": 1}),
    lambda r: r["edit"].update(brightness=101),
    lambda r: r["edit"].update(rotate=33),
    lambda r: r["edit"].update(flip_h=1),
])
def test_invalid_presets_are_rejected(mutate):
    raw = {
        "orientation_deg": 0, "template_params": {"fit_mode": "contain", "matte_color": "paper"},
        "edit": {"brightness": 0, "contrast": 0, "saturation": 0, "sharpness": 0},
        "dither": "stucki", "strength": 1.0, "palette_id": "e6_default", "auto_enhance": False,
    }
    mutate(raw)
    with pytest.raises(APIError) as exc:
        normalize_recipe(raw)
    assert exc.value.status_code == 422 and exc.value.code == "INVALID_PHOTO_PRESET"


def test_validator_does_not_let_a_preset_carry_a_template_or_caption():
    good = _recipe()
    assert good["template_params"] == {"fit_mode": "contain", "matte_color": "paper"}
    # geometry and adjustments are canonicalized and optional defaults are explicit
    assert good["edit"]["rotate"] == 0 and good["edit"]["flip_h"] is False and good["edit"]["flip_v"] is False
