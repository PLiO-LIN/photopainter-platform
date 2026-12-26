"""Auto orientation: photo aspect picks the upright canvas without manual settings."""
from __future__ import annotations

import io
from datetime import datetime, timezone
from types import SimpleNamespace

from PIL import Image

from app.models import StorageObject
from app.services import render, render_cache, e6
from app.services import settings as settings_svc


class _DB:
    def __init__(self, obj=None):
        self.obj = obj

    def get(self, model, ident=None):
        if model is StorageObject:
            return self.obj
        return None

    def scalar(self, *_args, **_kwargs):
        return None

    def scalars(self, *_args, **_kwargs):
        return []


def _render_with_size(width: int, height: int, orientation):
    image = Image.new("RGB", (width, height), (180, 90, 60))
    asset = SimpleNamespace(
        id=f"auto-{width}x{height}", original_object_id="obj", title="", story_text="", location_name="",
        original_filename="test.jpg", source="upload", camera_model=None, camera_make=None, exposure={},
        owner_user_id="owner", media_type="image", status="active", width=width, height=height,
    )
    obj = SimpleNamespace(id="obj", sha256="x", size_bytes=1, state="active")
    render_cache.clear()
    e6._quantize_region_cached.cache_clear()
    old = render._source_image
    try:
        render._source_image = lambda _db, _obj: image
        return render.render_composition(
            _DB(obj), asset=asset, owner_user_id="owner",
            config={"display": {"orientation_deg": orientation, "template": "pure_canvas_v1", "template_params": {"fit_mode": "contain"}}},
            template="pure_canvas_v1", now_utc=datetime(2026, 12, 26, tzinfo=timezone.utc), fetch_weather=False,
        )
    finally:
        render._source_image = old
        render_cache.clear()


def test_auto_orientation_follows_portrait_and_landscape_photo_ratio():
    portrait = _render_with_size(480, 800, "auto")
    assert portrait["orientation_deg"] == 90
    assert (portrait["preview_width"], portrait["preview_height"]) == (480, 800)
    landscape = _render_with_size(800, 480, "auto")
    assert landscape["orientation_deg"] == 0
    assert (landscape["preview_width"], landscape["preview_height"]) == (800, 480)
    square = _render_with_size(600, 600, "auto")
    assert square["orientation_deg"] == 0


def test_explicit_orientation_still_wins_over_auto():
    out = _render_with_size(480, 800, 180)
    assert out["orientation_deg"] == 180
    assert (out["preview_width"], out["preview_height"]) == (800, 480)


def test_auto_is_a_valid_device_orientation_and_default():
    db = _DB()
    defaults = settings_svc.default_device_settings(db)
    assert defaults["display"]["orientation_deg"] == "auto"
    validated = settings_svc.validate_device_settings(db, {"display": {"orientation_deg": "auto"}})
    assert validated["display"]["orientation_deg"] == "auto"
    try:
        settings_svc.validate_device_settings(db, {"display": {"orientation_deg": "sideways"}})
    except Exception as exc:
        assert getattr(exc, "code", None) == "INVALID_CONFIG"
    else:
        raise AssertionError("invalid orientation should be rejected")
