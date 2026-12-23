"""Regression tests for faster preview reuse and config-to-current-frame updates."""
from __future__ import annotations

from types import SimpleNamespace

import numpy as np
import pytest

from app.errors import APIError
from app.services import device_sync, e6, settings as settings_svc


def test_quantize_region_cache_reuses_preview_and_returns_independent_copy():
    e6._quantize_region_cached.cache_clear()
    rgb = np.zeros((72, 96, 3), dtype=np.uint8)
    rgb[:, :, 0] = 160
    rgb[::2, ::2, 1] = 90
    first = e6.quantize_region(rgb, dither="floyd_steinberg")
    misses_before = e6._quantize_region_cached.cache_info().misses
    second = e6.quantize_region(rgb.copy(), dither="floyd_steinberg")
    info = e6._quantize_region_cached.cache_info()
    assert np.array_equal(first, second)
    assert first is not second
    assert info.misses == misses_before and info.hits >= 1
    # Caller mutation cannot poison the pure cache.
    first[:] = 7
    third = e6.quantize_region(rgb, dither="floyd_steinberg")
    assert np.array_equal(second, third)


class _FakeDB:
    def __init__(self, objects=None):
        self.objects = objects or {}

    def scalar(self, _stmt):
        return self.objects.get("state")

    def get(self, model, ident):
        return self.objects.get((model.__name__, ident))


def _refresh_world(status="planned", template="pure_canvas_v1"):
    plan = SimpleNamespace(id="plan-old", device_id="dev", status=status, asset_id="asset", frame_id="frame", template=template, created_at=None, takeover_id=None)
    asset = SimpleNamespace(id="asset", status="active", deleted_at=None)
    frame = SimpleNamespace(template=template)
    state = SimpleNamespace(current_plan_id=plan.id, current_asset_id="asset")
    objects = {
        "state": state,
        ("DisplayPlan", plan.id): plan,
        ("MediaAsset", asset.id): asset,
        ("Frame", "frame"): frame,
    }
    return plan, asset, frame, state, objects


def test_display_refresh_queues_same_asset_without_audio(monkeypatch):
    old = _refresh_world()
    plan, asset, frame, state, objects = old
    new_plan = SimpleNamespace(id="plan-new", frame_id="frame-new", asset_id="asset")
    calls = {}

    def fake_make(db, device, st, selected_asset, cfg, now, reason, source, **kwargs):
        calls.update(dict(asset=selected_asset, reason=reason, source=source, kwargs=kwargs))
        return new_plan

    monkeypatch.setattr(device_sync, "_make_plan", fake_make)
    db = _FakeDB(objects)
    device = SimpleNamespace(id="dev")
    result = device_sync.enqueue_display_refresh(
        db, device, {"display": {"palette_id": "a"}}, {"display": {"palette_id": "b"}}
    )
    assert result["queued"] is True and result["plan_id"] == "plan-new"
    assert result["replaced_pending"] is True
    assert plan.status == "superseded"
    assert calls["asset"] is asset and calls["reason"] == "display_refresh"
    assert calls["source"] == "config_refresh" and calls["kwargs"]["play_audio"] is False


def test_display_refresh_skips_no_display_change_grid_and_no_frame(monkeypatch):
    plan, asset, frame, state, objects = _refresh_world(template="grid_4_v1")
    monkeypatch.setattr(device_sync, "_make_plan", lambda *a, **k: pytest.fail("must not render"))
    db = _FakeDB(objects)
    device = SimpleNamespace(id="dev")
    same = device_sync.enqueue_display_refresh(db, device, {"display": {"x": 1}}, {"display": {"x": 1}})
    assert same == {"queued": False, "reason": "display_unchanged"}
    grid = device_sync.enqueue_display_refresh(db, device, {"display": {"x": 1}}, {"display": {"x": 2}})
    assert grid["reason"] == "multi_photo_waits_for_refresh"
    state.current_plan_id = None
    none = device_sync.enqueue_display_refresh(db, device, {"display": {"x": 1}}, {"display": {"x": 2}})
    assert none["reason"] == "no_current_frame"


def test_applied_display_refresh_keeps_applied_plan_visible(monkeypatch):
    plan, asset, frame, state, objects = _refresh_world(status="applied")
    new_plan = SimpleNamespace(id="plan-new", frame_id="f2", asset_id="asset")
    monkeypatch.setattr(device_sync, "_make_plan", lambda *a, **k: new_plan)
    result = device_sync.enqueue_display_refresh(
        _FakeDB(objects), SimpleNamespace(id="dev"), {"display": {"x": 1}}, {"display": {"x": 2}}
    )
    assert result["queued"] and not result["replaced_pending"]
    assert plan.status == "applied"


class _SettingsDB:
    def get(self, *_args, **_kwargs):
        return None


def test_xiaozhi_draft_fields_are_validated_and_persisted():
    db = _SettingsDB()
    defaults = settings_svc.default_device_settings(db)["ai"]
    assert defaults["wake_word"] == "小智" and defaults["persona"] == ""
    ai = settings_svc.validate_device_settings(db, {"ai": {"wake_word": "  你好小智 ", "persona": " 温和、简洁地回答。 "}})["ai"]
    assert ai["wake_word"] == "你好小智" and ai["persona"] == "温和、简洁地回答。"
    with pytest.raises(APIError):
        settings_svc.validate_device_settings(db, {"ai": {"wake_word": "x" * 33}})
    with pytest.raises(APIError):
        settings_svc.validate_device_settings(db, {"ai": {"persona": "x" * 2001}})
