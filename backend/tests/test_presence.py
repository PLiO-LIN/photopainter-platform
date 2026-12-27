"""Presence semantics regression tests.

A recent HTTP sync proves the device is polling, not that a live control
channel exists.  ``online`` / ``ws_online`` must only reflect the real-time
WebSocket room; ``recently_synced`` carries the 90-second HTTP window.
"""
from __future__ import annotations

import asyncio
import time
from datetime import timedelta
from types import SimpleNamespace

from app.models import utcnow
from app.routers import devices as devices_router
from app.services import mcp_tools
from app import ws_hub
from app.ws_hub import DeviceHub, hub


def _set_live(device_id: str) -> None:
    hub.connections[device_id] = object()
    hub.last_activity[device_id] = time.monotonic()


def _clear_live(device_id: str) -> None:
    hub.connections.pop(device_id, None)
    hub.last_activity.pop(device_id, None)


def _state(**overrides):
    values = dict(
        last_seen_at=utcnow(),
        last_sync_at=utcnow(),
        last_sync_ip="192.0.2.10",
        next_sync_at=None,
        next_sync_reason="scheduled_refresh",
        firmware_version="2.6.1-cloud.1",
        running_partition="ota_0",
        ota_slot_bytes=None,
        free_heap_bytes=None,
        uptime_s=64,
        connection_state="online",
        config_version=1,
        config_applied_version=1,
        config_apply_error=None,
        current_plan_id=None,
        current_asset_id=None,
        current_frame_id=None,
        current_source=None,
        last_refresh_at=None,
        last_refresh_ms=None,
        locked_asset_id=None,
        lock_mode=None,
        lock_expires_at=None,
        battery_percent=100,
        battery_mv=4100,
        charging=False,
        power_source="battery",
        wifi_rssi=-50,
        temperature_c=None,
        humidity_rh=None,
        telemetry_recorded_at=None,
        clock_estimated=False,
        error_code=None,
        updated_at=utcnow(),
    )
    values.update(overrides)
    return SimpleNamespace(**values)


class _NoRowsDB:
    def get(self, *_args, **_kwargs):
        return None

    def scalar(self, *_args, **_kwargs):
        return None


def _public(device_id: str, state) -> dict:
    device = SimpleNamespace(id=device_id, owner_user_id="owner-1", firmware_version="2.6.1-cloud.1")
    return devices_router._device_state_dict(_NoRowsDB(), device, state, None)


def test_recent_sync_without_live_channel_is_not_online():
    device_id = "presence-recent-only"
    _clear_live(device_id)
    out = _public(device_id, _state())
    assert out["online"] is False
    assert out["ws_online"] is False
    assert out["recently_synced"] is True
    assert out["presence"] == "sleeping"


def test_live_channel_is_online_even_before_first_sync():
    device_id = "presence-live-no-sync"
    _set_live(device_id)
    try:
        out = _public(device_id, _state(last_seen_at=None, last_sync_at=None))
        assert out["online"] is True
        assert out["ws_online"] is True
        assert out["recently_synced"] is False
    finally:
        _clear_live(device_id)


def test_live_channel_with_recent_sync_reports_both_independently():
    device_id = "presence-live-and-recent"
    _set_live(device_id)
    try:
        out = _public(device_id, _state(last_seen_at=utcnow() - timedelta(seconds=30)))
        assert out["online"] is True
        assert out["recently_synced"] is True
    finally:
        _clear_live(device_id)


def test_disconnected_device_after_old_sync_is_not_online_or_recent():
    device_id = "presence-stale"
    _clear_live(device_id)
    out = _public(device_id, _state(last_seen_at=utcnow() - timedelta(seconds=91)))
    assert out["online"] is False
    assert out["recently_synced"] is False
    assert out["presence"] == "offline"


def test_three_state_presence_uses_the_planned_wake_cycle():
    device_id = "presence-sleep-cycle"
    _clear_live(device_id)
    future = _state(next_sync_at=utcnow() + timedelta(minutes=20))
    assert _public(device_id, future)["presence"] == "sleeping"
    missed = _state(next_sync_at=utcnow() - timedelta(minutes=5), last_seen_at=utcnow() - timedelta(minutes=30))
    assert _public(device_id, missed)["presence"] == "offline"
    _set_live(device_id)
    try:
        assert _public(device_id, future)["presence"] == "online"
    finally:
        _clear_live(device_id)


def test_websocket_presence_ttl_covers_48s_heartbeat_with_network_jitter():
    assert ws_hub.PRESENCE_TTL_SECONDS >= 120


def test_old_sync_window_boundary_is_exclusive_enough_for_ui():
    # 89s is recent; the boundary is checked against the production helper.
    state = _state(last_seen_at=utcnow() - timedelta(seconds=89))
    assert devices_router._online(state) is True
    assert devices_router._online(_state(last_seen_at=utcnow() - timedelta(seconds=100))) is False
    assert devices_router._online(None) is False


def test_hub_connect_disconnect_controls_online_membership():
    class _Socket:
        async def close(self, **_kwargs):
            return None

    async def scenario():
        local = DeviceHub()
        ws = _Socket()
        assert local.online("d1") is False
        await local.connect("d1", ws)
        assert local.online("d1") is True
        await local.disconnect("d1", ws)
        assert local.online("d1") is False
        # Disconnecting a replaced socket must not evict its successor.
        old, new = _Socket(), _Socket()
        await local.connect("d1", old)
        await local.connect("d1", new)
        await local.disconnect("d1", old)
        assert local.online("d1") is True
        # A half-open socket stops counting as online once its heartbeat is stale.
        local.last_activity["d1"] = time.monotonic() - (ws_hub.PRESENCE_TTL_SECONDS + 5)
        assert local.online("d1") is False
        local.touch("d1")
        assert local.online("d1") is True

    asyncio.run(scenario())


def test_mcp_status_distinguishes_live_channel_from_recent_poll():
    device_id = "presence-mcp"
    _clear_live(device_id)
    device = SimpleNamespace(id=device_id, name="gift", model="PhotoPainter", status="active", firmware_version="2.6.1-cloud.1")
    state = _state()
    out = mcp_tools._state_payload(device, state)
    assert out["device"]["online"] is False
    assert out["device"]["recently_synced"] is True
    _set_live(device_id)
    try:
        out = mcp_tools._state_payload(device, state)
        assert out["device"]["online"] is True
        assert out["device"]["recently_synced"] is True
    finally:
        _clear_live(device_id)


def test_current_frame_preview_url_includes_version_and_guards_asset_mismatch():
    from app.models import Frame, MediaAsset

    device = SimpleNamespace(id="dev-frame-v", owner_user_id="owner-1", firmware_version="2.6.1-cloud.7")
    asset = SimpleNamespace(
        id="asset-new", owner_user_id="owner-1", status="active", title="新图",
        original_filename="new.jpg", story_text=None, media_type="image", width=1552, height=1552,
    )
    frame_ok = SimpleNamespace(id="frame-new", template="pure_canvas_v1", orientation_deg=90, media_id="asset-new")
    frame_stale = SimpleNamespace(id="frame-old", template="pure_canvas_v1", orientation_deg=90, media_id="asset-old")

    class _FakeDB:
        def __init__(self, frame):
            self.frame = frame

        def get(self, model, ident=None):
            if model is MediaAsset and ident == "asset-new":
                return asset
            if model is Frame and ident == self.frame.id:
                return self.frame
            return None

        def scalar(self, *_args, **_kwargs):
            return None

    out_ok = devices_router._device_state_dict(
        _FakeDB(frame_ok), device, _state(current_asset_id="asset-new", current_frame_id="frame-new"), None
    )
    assert out_ok["current_frame"]["preview_url"] == "/api/v1/devices/dev-frame-v/frame-preview.png?v=frame-new"

    out_stale = devices_router._device_state_dict(
        _FakeDB(frame_stale), device, _state(current_asset_id="asset-new", current_frame_id="frame-old"), None
    )
    assert out_stale["current_frame"] is None
    assert out_stale["current_asset"]["id"] == "asset-new"
