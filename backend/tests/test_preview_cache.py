"""Preview performance cache: correctness, invalidation, memory bounds, thread safety."""
from __future__ import annotations

import copy
import hashlib
import io
import threading
import time
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
import numpy as np
from PIL import Image

from app.models import SystemSetting
from app.services import e6, render, render_cache, storage

NOW = datetime(2026, 12, 23, 8, 30, tzinfo=timezone.utc)


def _jpeg(seed: int) -> bytes:
    im = Image.new("RGB", (160, 120))
    px = im.load()
    for y in range(120):
        for x in range(160):
            px[x, y] = ((x * 3 + seed * 41) % 256, (y * 5 + seed * 29) % 256, ((x + y) * 2 + seed * 13) % 256)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


RAW1 = _jpeg(1)
RAW2 = _jpeg(2)


def _obj(ident: str, raw: bytes):
    return SimpleNamespace(id=ident, sha256=hashlib.sha256(raw).hexdigest(), size_bytes=len(raw), state="active")


class RegistryDB:
    def __init__(self, raw1: bytes = RAW1, raw2: bytes = RAW2, *, weather_enabled: bool = False):
        self.raws = {"obj-1": raw1, "obj-2": raw2}
        self.objects = {
            "obj-1": _obj("obj-1", raw1),
            "obj-2": _obj("obj-2", raw2),
        }
        self.weather_enabled = weather_enabled

    def get(self, model, ident=None):
        if model is render.StorageObject:
            return self.objects.get(ident)
        if model is SystemSetting and ident == "weather_enabled":
            return SimpleNamespace(value=self.weather_enabled)
        return None

    def scalar(self, *_args, **_kwargs):
        return None

    def scalars(self, *_args, **_kwargs):
        return []


def _asset(ident: str = "asset-1", obj: str = "obj-1", title: str = "Test Title"):
    return SimpleNamespace(
        id=ident, original_object_id=obj, title=title, story_text="A short story.", location_name="",
        original_filename="test.jpg", source="upload", camera_model=None, camera_make=None, exposure={},
        owner_user_id="u1", media_type="image", status="active",
    )


def _weather(temp: float = 23.4, humidity: float = 56.2) -> dict:
    return {
        "city": "上海", "temperature_c": temp, "apparent_c": temp, "humidity_rh": humidity,
        "high": temp + 2, "low": temp - 4, "condition": "多云", "icon": "cloudy",
        "dress_advice": "薄外套", "precipitation_probability": 20.0, "source": "open-meteo",
        "observed_at": "2026-12-23T08:00:00Z", "updated_at": "2026-12-23T08:30:00Z",
    }


@pytest.fixture(autouse=True)
def _clean_caches():
    render_cache.clear()
    e6._quantize_region_cached.cache_clear()
    yield
    render_cache.clear()
    e6._quantize_region_cached.cache_clear()


@pytest.fixture
def db(monkeypatch):
    registry = RegistryDB()
    monkeypatch.setattr(storage, "read_object", lambda _db, obj: registry.raws[obj.id])
    return registry


def _render(db, **overrides):
    params = dict(
        asset=_asset(), owner_user_id="u1", config={}, template="pure_canvas_v1",
        now_utc=NOW, fetch_weather=False,
    )
    params.update(overrides)
    return render.render_composition(db, **params)


def _results():
    return render_cache.stats()["results"]


def test_second_identical_render_is_a_hit_and_returns_isolated_copies(db):
    a = _render(db)
    sha = hashlib.sha256(a["frame_bytes"]).hexdigest()
    assert _results()["misses"] == 1 and _results()["hits"] == 0
    assert a["original_png"] is None

    # Mutating the caller's result must never poison the cached entry.
    a["ctx_summary"]["date"] = "POISON"
    a["frame_bytes"] = b"poison"
    a["resolved_texts"]["__poison__"] = "POISON"
    a["frame"].codes[0, 0] = 255

    b = _render(db)
    c = _render(db)
    for out in (b, c):
        assert hashlib.sha256(out["frame_bytes"]).hexdigest() == sha
        assert out["ctx_summary"]["date"] != "POISON"
        assert "__poison__" not in out["resolved_texts"]
        assert int(out["frame"].codes[0, 0]) != 255
    assert _results()["misses"] == 1
    assert _results()["hits"] >= 2


def test_cached_result_is_byte_identical_to_uncached_result(db):
    a = _render(db)
    render_cache.clear()
    b = _render(db)
    assert a["frame_bytes"] == b["frame_bytes"]
    assert a["preview_png"] == b["preview_png"]
    assert a["color_histogram"] == b["color_histogram"]
    assert a["resolved_texts"] == b["resolved_texts"]
    assert a["ctx_summary"] == b["ctx_summary"]


def test_every_render_parameter_change_misses_and_hits_again(db):
    _render(db)
    changes = [
        {"template": "museum_v1"},
        {"edit": {"brightness": 25}},
        {"edit": {"brightness": 25, "contrast": 10}},
        {"dither": "atkinson"},
        {"strength": 0.6},
        {"palette_id": "e6_vivid"},
        {"auto_enhance": True},
        {"orientation_deg": 90},
        {"author": "Different Author"},
        {"message_override": "A different note"},
        {"on_this_day_years": 3},
        {"extra_assets": [_asset("asset-2", "obj-2", "Extra")]},
        {"now_utc": datetime(2026, 12, 24, 8, 30, tzinfo=timezone.utc)},
    ]
    for change in changes:
        first = _render(db, **change)
        again = _render(db, **change)
        assert first["frame_bytes"] == again["frame_bytes"], change
    baseline_again = _render(db)
    stats = _results()
    assert stats["misses"] == 1 + len(changes), stats
    # every changed case was served from cache on its second call
    assert stats["hits"] == len(changes) + 1, stats  # +1: baseline _render after the loop


def test_pure_canvas_ignores_time_only_changes_but_time_template_invalidates(db):
    first = _render(db)
    later = datetime(2026, 12, 23, 8, 31, tzinfo=timezone.utc)
    again = _render(db, now_utc=later)
    assert first["frame_bytes"] == again["frame_bytes"]
    assert _results()["misses"] == 1 and _results()["hits"] == 1
    # Context changes that Pure Canvas really consumes still invalidate.
    authored = _render(db, template_params={"texts": {"corner_sign": "2027 · SHANGHAI"}})
    changed = _render(db, now_utc=later, template_params={"texts": {"corner_sign": "2027 · SHANGHAI"}})
    assert authored["frame_bytes"] == changed["frame_bytes"]
    assert _results()["misses"] == 2 and _results()["hits"] == 2
    # The date-bearing templates must still recompute after the minute rolls.
    render_cache.clear()
    morning = _render(db, template="museum_v1")
    evening = _render(db, template="museum_v1", now_utc=datetime(2026, 12, 23, 9, 31, tzinfo=timezone.utc))
    assert morning["frame_bytes"]  # both usable frames; the time key is what differs
    assert _results()["misses"] == 2


def test_template_params_change_invalidates(db):
    base = _render(db, template="info_panel_v1", template_params={"texts": {"masthead": "EDITION A"}})
    changed = _render(db, template="info_panel_v1", template_params={"texts": {"masthead": "EDITION B"}})
    assert base["frame_bytes"] != changed["frame_bytes"]
    assert base["resolved_texts"]["masthead"] == "EDITION A"
    assert changed["resolved_texts"]["masthead"] == "EDITION B"
    assert _results()["misses"] == 2
    again = _render(db, template="info_panel_v1", template_params={"texts": {"masthead": "EDITION B"}})
    assert again["frame_bytes"] == changed["frame_bytes"]
    assert _results()["hits"] == 1


def test_changed_knobs_actually_change_pixels_not_just_key(db):
    base = _render(db)
    assert _render(db, edit={"brightness": 30})["frame_bytes"] != base["frame_bytes"]
    assert _render(db, template="museum_v1")["frame_bytes"] != base["frame_bytes"]
    assert _render(db, orientation_deg=90)["preview_width"] == 480
    assert _render(db, palette_id="e6_vivid")["preview_png"] != base["preview_png"]


def test_context_weather_and_device_state_changes_invalidate(db, monkeypatch):
    db.weather_enabled = True
    state = {"payload": _weather(23.4, 56.2)}
    monkeypatch.setattr(render, "get_weather", lambda *_a, **_k: state["payload"])
    tpl = "weather_dress_v1"
    a = _render(db, template=tpl, fetch_weather=True)
    b = _render(db, template=tpl, fetch_weather=True)
    assert a["frame_bytes"] == b["frame_bytes"]
    assert _results()["misses"] == 1 and _results()["hits"] == 1

    state["payload"] = _weather(27.8, 40.0)
    c = _render(db, template=tpl, fetch_weather=True)
    assert _results()["misses"] == 2
    assert c["frame_bytes"] != a["frame_bytes"]

    # device readings enter the context (indoor line / battery); changed values miss
    s1 = SimpleNamespace(temperature_c=22.0, humidity_rh=45.0, battery_percent=80, charging=False)
    s2 = SimpleNamespace(temperature_c=24.5, humidity_rh=45.0, battery_percent=80, charging=False)
    d1 = _render(db, template=tpl, device_state=s1)
    d1b = _render(db, template=tpl, device_state=s1)
    d2 = _render(db, template=tpl, device_state=s2)
    assert d1["frame_bytes"] == d1b["frame_bytes"]
    assert d1["frame_bytes"] != d2["frame_bytes"]
    assert _results()["misses"] == 4


def test_asset_metadata_and_source_fingerprint_invalidate(db, monkeypatch):
    base = _render(db)
    assert _results()["misses"] == 1
    titled = _asset(title="Renamed Title")
    _render(db, asset=titled)
    assert _results()["misses"] == 2
    assert _render(db)["frame_bytes"] == base["frame_bytes"]  # original key still cached

    # Same asset id but a different immutable storage object identity = new source.
    monkeypatch.setattr(storage, "read_object", lambda _db, obj: RAW2)
    db.objects["obj-1"] = _obj("obj-1", RAW2)
    new = _render(db)
    assert _results()["misses"] == 3
    assert new["frame_bytes"] != base["frame_bytes"]


def test_include_original_backfills_and_reuses_the_same_base(db):
    a = _render(db, include_original=False)
    assert _results()["misses"] == 1 and _results()["hits"] == 0
    b = _render(db, include_original=True)
    assert b["original_png"] is not None and a["original_png"] is None
    assert b["frame_bytes"] == a["frame_bytes"] and b["preview_png"] == a["preview_png"]
    assert _results()["misses"] == 1  # base hit, only the original PNG was built
    c = _render(db, include_original=True)
    assert c["original_png"] == b["original_png"]
    d = _render(db, include_original=False)
    assert d["frame_bytes"] == a["frame_bytes"] and d["original_png"] is None
    assert _results()["hits"] >= 3

    # reference: the original PNG from a completely uncached render is identical
    render_cache.clear()
    reference = _render(db, include_original=True)
    assert reference["original_png"] == b["original_png"]
    assert reference["frame_bytes"] == a["frame_bytes"]


def test_include_original_first_does_not_leak_into_plain_preview(db):
    a = _render(db, include_original=True)
    assert a["original_png"] is not None
    b = _render(db, include_original=False)
    assert b["original_png"] is None
    assert b["frame_bytes"] == a["frame_bytes"]


def test_identity_recipe_shortcut_has_no_effect_on_pixels():
    assert render._edit_recipe_is_identity({}) is True
    assert render._edit_recipe_is_identity({"orientation_deg": 90}) is True
    assert render._edit_recipe_is_identity({"crop": {"x": 0, "y": 0, "w": 1, "h": 1}}) is True
    assert render._edit_recipe_is_identity({"brightness": 1}) is False
    assert render._edit_recipe_is_identity({"crop": {"x": 0.1, "y": 0, "w": 1, "h": 1}}) is False
    assert render._edit_recipe_is_identity({"rotate": 90}) is False
    assert render._edit_recipe_is_identity({"flip_h": True}) is False


def test_apply_edits_does_not_mutate_input():
    img = Image.new("RGB", (24, 24), (10, 20, 30))
    before = img.tobytes()
    out = render.apply_edits(img, {"brightness": 30, "contrast": 20}, apply_orientation=False)
    assert img.tobytes() == before
    assert out is not img


def test_byte_lru_evicts_by_bytes_and_items():
    cache = render_cache.ByteLRU(max_bytes=10, max_items=10)
    cache.put("a", 1, 6)
    cache.put("b", 2, 6)
    assert cache.stats()["bytes"] == 6 and cache.stats()["items"] == 1
    assert cache.get("a") is render_cache.MISSING
    assert cache.get("b") == 2
    assert cache.stats()["evictions"] == 1

    by_items = render_cache.ByteLRU(max_bytes=1000, max_items=2)
    for key in ("a", "b", "c"):
        by_items.put(key, key, 1)
    assert by_items.stats()["items"] == 2
    assert by_items.get("a") is render_cache.MISSING and by_items.get("c") == "c"

    too_big = render_cache.ByteLRU(max_bytes=5)
    too_big.put("huge", object(), 6)
    assert too_big.stats()["items"] == 0 and too_big.stats()["bytes"] == 0


def test_image_lru_respects_byte_budget_and_serves_hits():
    small = Image.new("RGB", (10, 10))  # 300 bytes
    cache = render_cache.ImageLRU(max_bytes=1000, max_items=8)
    calls = []

    def loader():
        calls.append(1)
        return small

    first, hit1 = cache.get_or_load("a", loader)
    second, hit2 = cache.get_or_load("a", loader)
    assert first is small and second is small
    assert hit1 is False and hit2 is True and calls == [1]
    assert cache.stats()["bytes"] == 300

    # A single image bigger than the budget is returned but never retained.
    big = Image.new("RGB", (30, 30))  # 2700 bytes
    value, hit = cache.get_or_load("b", lambda: big)
    assert value is big and hit is False
    assert cache.stats()["items"] == 1
    assert cache.stats()["bytes"] == 300


def test_image_lru_single_flight_loads_once_under_concurrency():
    cache = render_cache.ImageLRU(max_bytes=1_000_000, max_items=8)
    calls = []
    lock = threading.Lock()
    start = threading.Barrier(4)

    def slow_loader():
        with lock:
            calls.append(1)
        time.sleep(0.1)
        return Image.new("RGB", (8, 8))

    results = []

    def worker():
        start.wait(timeout=5)
        results.append(cache.get_or_load("same", slow_loader)[0])

    threads = [threading.Thread(target=worker) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5)
    assert len(calls) == 1
    assert len(results) == 4
    assert all(r is results[0] for r in results)


def test_result_cache_attach_original_updates_existing_entry():
    cache = render_cache.ResultLRU(max_bytes=10000, max_items=4)
    cache.put("k", {"base": {"frame_bytes": b"1234", "preview_png": b"5678"}, "original_png": None}, 100)
    cache.attach_original("k", b"original")
    entry = cache.get_entry("k")
    assert entry["original_png"] == b"original"
    assert cache.stats()["bytes"] == 108


def test_render_results_carry_compact_webp_and_original_preview(db):
    a = _render(db, include_original=True)
    assert a["preview_png"][:8] == b"\x89PNG\r\n\x1a\n"
    assert a["preview_webp"][:4] == b"RIFF" and a["preview_webp"][8:12] == b"WEBP"
    assert a["original_png"][:8] == b"\x89PNG\r\n\x1a\n"
    assert a["original_webp"][:4] == b"RIFF" and a["original_webp"][8:12] == b"WEBP"
    # Dither preview and original-reference are both transport-compressed,
    # while the internal PNGs (and the export path) remain lossless.
    assert len(a["preview_webp"]) < len(a["preview_png"])
    assert len(a["original_webp"]) < len(a["original_png"])
    from PIL import ImageStat, ImageChops

    png_img = Image.open(io.BytesIO(a["original_png"])).convert("RGB")
    webp_img = Image.open(io.BytesIO(a["original_webp"])).convert("RGB")
    assert png_img.size == webp_img.size == (e6.WIDTH, e6.HEIGHT)
    # The reference shown beside the output is deliberately lossy WebP q90;
    # bound its ordinary pixel error rather than asserting losslessness.
    mean_error = sum(ImageStat.Stat(ImageChops.difference(png_img, webp_img)).mean) / 3
    assert mean_error < 4.0
    b = _render(db, include_original=True)
    assert b["preview_webp"] == a["preview_webp"]
    assert b["original_webp"] == a["original_webp"]
    assert _results()["misses"] == 1
    assert render.data_url(a["preview_webp"]).startswith("data:image/webp;base64,")
    assert render.data_url(a["preview_png"]).startswith("data:image/png;base64,")
    assert render.original_preview_data_url(a) == render.data_url(a["original_webp"])


def test_render_slots_bound_concurrent_heavy_work_and_release_on_error(db, monkeypatch):
    monkeypatch.setattr(render, "_RENDER_SLOTS", threading.BoundedSemaphore(1))
    lock = threading.Lock()
    state = {"active": 0, "peak": 0}
    original = render.compose_to_codes

    def slow(*args, **kwargs):
        with lock:
            state["active"] += 1
            state["peak"] = max(state["peak"], state["active"])
        try:
            time.sleep(0.04)
            return original(*args, **kwargs)
        finally:
            with lock:
                state["active"] -= 1

    monkeypatch.setattr(render, "compose_to_codes", slow)
    errors = []

    def worker(brightness):
        try:
            _render(db, edit={"brightness": brightness})
        except Exception as exc:  # make thread failures visible to pytest
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(v,)) for v in (3, 7, 11)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=20)
    assert not errors
    assert state["peak"] == 1

    def boom(*_args, **_kwargs):
        raise RuntimeError("simulated render failed")

    monkeypatch.setattr(render, "compose_to_codes", boom)
    with pytest.raises(RuntimeError, match="simulated render failed"):
        _render(db, edit={"brightness": 21})
    monkeypatch.setattr(render, "compose_to_codes", original)
    assert _render(db, edit={"brightness": 23})["frame_bytes"]
