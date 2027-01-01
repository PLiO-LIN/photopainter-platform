"""Regression tests for device telemetry attribution and sync latency logging.

Covers the two platform fixes from the real-device audit:
  * D-4: environment.source ("shtc3") must never overwrite power.source in the
    merged sync snapshot; uptime_s/free_heap_bytes from payload.state belong in
    the new telemetry row, while unreported values stay NULL.
  * D-6: successful syncs persist the real route processing latency in
    device_sync_logs.latency_ms; cache hits and failed requests keep their
    existing behaviour (no fabricated log rows).
"""
from __future__ import annotations

import time
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.db import Base, get_db
from app.deps import Actor, get_current_actor
from app.errors import install_error_handlers
from app.models import (
    Device,
    DeviceConfig,
    DeviceState,
    DeviceSyncCache,
    DeviceSyncLog,
    DeviceTelemetry,
    User,
)
from app.routers import device_protocol
from app.routers import devices as devices_router
from app.security import hash_token
from app.services import device_sync
from app.services.settings import default_device_settings, ensure_default_system_settings


@compiles(JSONB, "sqlite")
def _compile_jsonb_for_sqlite(element, compiler, **kw):  # pragma: no cover - dialect glue
    return "JSON"


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


@pytest.fixture()
def world():
    engine = create_engine(
        "sqlite+pysqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    db = Session(engine, autoflush=False, expire_on_commit=False)
    ensure_default_system_settings(db)
    owner = User(email="owner@example.com", password_hash="x", display_name="owner", role="user")
    db.add(owner)
    db.flush()
    token = "ppd_sync_health_" + uuid.uuid4().hex
    device = Device(
        owner_user_id=owner.id,
        created_by_user_id=owner.id,
        name="health-frame",
        hardware_id="hw-" + uuid.uuid4().hex,
        firmware_version="2.6.1-cloud.7",
        status="active",
        device_token_hash=hash_token(token),
    )
    db.add(device)
    db.flush()
    settings = default_device_settings(db)
    settings["display"]["widgets"]["weather"]["enabled"] = False
    settings["display"]["widgets"]["indoor"]["enabled"] = False
    db.add(DeviceConfig(
        device_id=device.id,
        version=1,
        schema_version=1,
        settings=settings,
        updated_by_user_id=owner.id,
    ))
    db.add(DeviceState(device_id=device.id, config_applied_version=1, connection_state="online"))
    db.commit()

    app = FastAPI()
    install_error_handlers(app)
    app.include_router(devices_router.router)
    app.include_router(device_protocol.router)

    def _db_override():
        try:
            yield db
        except Exception:
            db.rollback()
            raise

    app.dependency_overrides[get_db] = _db_override
    app.dependency_overrides[get_current_actor] = lambda: Actor(user=owner)
    w = SimpleNamespace(
        db=db,
        owner=owner,
        device=device,
        token=token,
        client=TestClient(app),
        engine=engine,
    )
    yield w
    db.close()
    engine.dispose()


def sync(world, *, request_id: str | None = None, extra: dict | None = None, headers: dict | None = None):
    payload = {
        "protocol": 1,
        "request_id": request_id or ("req-" + uuid.uuid4().hex[:20]),
        "firmware": {"version": "2.6.1-cloud.7"},
    }
    if extra:
        payload.update(extra)
    request_headers = {"Authorization": f"Bearer {world.token}"}
    if headers:
        request_headers.update(headers)
    return world.client.post("/device/v1/sync", json=payload, headers=request_headers)


def telemetry_rows(world) -> list[DeviceTelemetry]:
    return list(world.db.scalars(
        select(DeviceTelemetry)
        .where(DeviceTelemetry.device_id == world.device.id)
        .order_by(DeviceTelemetry.id.asc())
    ))


def sync_logs(world) -> list[DeviceSyncLog]:
    return list(world.db.scalars(
        select(DeviceSyncLog)
        .where(DeviceSyncLog.device_id == world.device.id)
        .order_by(DeviceSyncLog.id.asc())
    ))


def test_snapshot_uses_power_source_and_keeps_all_sensor_fields(world):
    now = datetime.now(timezone.utc)
    response = sync(world, extra={
        "recorded_at": _iso(now),
        "power": {"source": "usb", "battery_percent": 13, "battery_mv": 3650, "charging": True},
        # Overlapping keys are synthetic on purpose: power is merged last, so
        # its battery readings must win even if another block carries them.
        "environment": {"source": "shtc3", "temperature_c": 13.82, "humidity_rh": 29.4, "battery_percent": 99},
        "network": {"wifi_rssi": -46, "battery_mv": 1},
        "state": {"uptime_s": 900, "free_heap_bytes": 6_757_199, "config_applied_version": 1},
    })
    assert response.status_code == 200, response.text

    rows = telemetry_rows(world)
    assert len(rows) == 1
    row = rows[0]
    assert row.source == "sync"
    assert row.power_source == "usb"
    assert row.battery_percent == 13
    assert row.battery_mv == 3650
    assert row.charging is True
    assert row.temperature_c == pytest.approx(13.82)
    assert row.humidity_rh == pytest.approx(29.4)
    assert row.wifi_rssi == -46
    assert row.uptime_s == 900
    assert row.free_heap_bytes == 6_757_199
    assert all(r.power_source != "shtc3" for r in rows)

    # The dashboard state endpoint exposes the same new row.
    state_response = world.client.get(f"/api/v1/devices/{world.device.id}/state?hours=24")
    assert state_response.status_code == 200, state_response.text
    latest = state_response.json()["telemetry"][-1]
    assert latest["source"] == "sync"
    assert latest["power_source"] == "usb"
    assert latest["battery_percent"] == 13
    assert latest["battery_mv"] == 3650
    assert latest["charging"] is True
    assert latest["temperature_c"] == pytest.approx(13.82)
    assert latest["humidity_rh"] == pytest.approx(29.4)
    assert latest["wifi_rssi"] == -46
    assert latest["uptime_s"] == 900
    assert latest["free_heap_bytes"] == 6_757_199


def test_snapshot_tracks_usb_battery_switch_and_state_fallback_without_env_pollution(world):
    base = {
        "power": {"source": "usb", "battery_percent": 40, "battery_mv": 3700, "charging": True},
        "environment": {"source": "shtc3", "temperature_c": 14.1, "humidity_rh": 30.2},
    }
    assert sync(world, extra=base).status_code == 200

    # Environment-only report: no power block and no power.source.  The
    # environment's "shtc3" source must not win; attribution falls back to the
    # device's previous state (usb).
    env_only = {
        "environment": {"source": "shtc3", "temperature_c": 14.2, "humidity_rh": 30.1},
        "state": {"uptime_s": 300},
    }
    assert sync(world, extra=env_only).status_code == 200

    # Cable removed: explicit power.source=battery wins over environment.source.
    battery = {
        "power": {"source": "battery", "battery_percent": 39, "battery_mv": 3690, "charging": False},
        "environment": {"source": "shtc3", "temperature_c": 14.3, "humidity_rh": 30.0},
        "state": {"uptime_s": 600},
    }
    assert sync(world, extra=battery).status_code == 200
    assert sync(world, extra=env_only).status_code == 200

    rows = telemetry_rows(world)
    assert [r.power_source for r in rows] == ["usb", "usb", "battery", "battery"]
    # Existing rows are never rewritten by later transitions.
    assert rows[0].battery_percent == 40 and rows[0].charging is True
    assert rows[1].temperature_c == pytest.approx(14.2)
    assert rows[1].temperature_c is not None and rows[1].humidity_rh == pytest.approx(30.1)
    assert rows[2].battery_percent == 39 and rows[2].charging is False
    state = world.db.get(DeviceState, world.device.id)
    assert state.power_source == "battery"


def test_unreported_uptime_heap_stay_null_and_reported_zero_is_kept(world):
    assert sync(world, extra={
        "power": {"source": "usb", "battery_percent": 20},
        "state": {"uptime_s": 900, "free_heap_bytes": 6_757_199},
    }).status_code == 200

    # No state block at all: no fabricated zero / no stale copy from DeviceState.
    assert sync(world, extra={"power": {"source": "usb", "battery_percent": 21}}).status_code == 200

    # Explicitly reported zero is real data and must be stored as 0, while the
    # omitted heap field stays NULL.
    assert sync(world, extra={
        "power": {"source": "usb", "battery_percent": 22},
        "state": {"uptime_s": 0},
    }).status_code == 200

    rows = telemetry_rows(world)
    assert len(rows) == 3
    assert (rows[0].uptime_s, rows[0].free_heap_bytes) == (900, 6_757_199)
    assert rows[1].uptime_s is None and rows[1].free_heap_bytes is None
    assert rows[2].uptime_s == 0 and rows[2].free_heap_bytes is None
    state = world.db.get(DeviceState, world.device.id)
    # DeviceState keeps its existing "last reported value" semantics; the
    # telemetry row above did not copy its stale heap into the new sample.
    assert state.uptime_s == 0
    assert state.free_heap_bytes == 6_757_199


def test_batch_telemetry_and_embedded_samples_keep_other_source_behaviour(world):
    now = datetime.now(timezone.utc)
    samples = [
        {
            "recorded_at": _iso(now - timedelta(minutes=2)),
            "power_source": "usb",
            "battery_percent": 55,
            "temperature_c": 20.1,
            "uptime_s": 300,
            "free_heap_bytes": 123456,
        },
        {
            "recorded_at": _iso(now - timedelta(minutes=1)),
            "source": "battery",  # legacy generic key, still a valid power type
            "battery_percent": 54,
            "temperature_c": 20.2,
        },
        {
            "recorded_at": _iso(now),
            "source": "shtc3",  # sensor identifier must never become power_source
            "battery_percent": 53,
        },
    ]
    response = world.client.post(
        "/device/v1/telemetry",
        json={"protocol": 1, "request_id": "tel-" + uuid.uuid4().hex[:12], "samples": samples},
        headers={"Authorization": f"Bearer {world.token}"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["accepted_count"] == 3

    rows = telemetry_rows(world)
    assert [r.source for r in rows] == ["telemetry", "telemetry", "telemetry"]
    assert rows[0].power_source == "usb"
    assert rows[0].uptime_s == 300 and rows[0].free_heap_bytes == 123456
    assert rows[0].temperature_c == pytest.approx(20.1)
    assert rows[1].power_source == "battery"
    assert rows[1].temperature_c == pytest.approx(20.2)
    assert rows[2].power_source is None

    # Telemetry samples embedded in a sync keep source="sync" and their own
    # fields, independent of the main snapshot fix.
    assert sync(world, extra={
        "power": {"source": "usb", "battery_percent": 52},
        "telemetry": [{
            "recorded_at": _iso(now),
            "battery_percent": 51,
            "power_source": "battery",
            "temperature_c": 20.3,
        }],
    }).status_code == 200
    rows = telemetry_rows(world)
    assert rows[-1].source == "sync"
    assert rows[-1].power_source == "battery"
    assert rows[-1].battery_percent == 51
    assert rows[-1].temperature_c == pytest.approx(20.3)


def test_sync_route_records_latency_for_real_work_and_cache_hit_is_unchanged(world, monkeypatch):
    original_pick = device_sync._pick_content_item
    injected_sleep_s = 0.08

    def slow_pick(*args, **kwargs):
        time.sleep(injected_sleep_s)
        return original_pick(*args, **kwargs)

    monkeypatch.setattr(device_sync, "_pick_content_item", slow_pick)

    request_id = "lat-" + uuid.uuid4().hex[:12]
    extra = {
        "power": {"source": "usb", "battery_percent": 30},
        "state": {"uptime_s": 120, "free_heap_bytes": 6_700_000},
    }
    first = sync(world, request_id=request_id, extra=extra)
    assert first.status_code == 200, first.text

    logs = sync_logs(world)
    assert len(logs) == 1
    log = logs[0]
    assert log.request_id == request_id
    assert log.latency_ms is not None
    assert log.latency_ms >= 0
    # The measured span includes the 80 ms of real work inside the build.
    assert log.latency_ms >= int(injected_sleep_s * 1000) - 10
    telemetry_count = len(telemetry_rows(world))
    assert telemetry_count == 1

    # The logs API exposes the persisted latency.
    logs_response = world.client.get(f"/api/v1/devices/{world.device.id}/logs?limit=5")
    assert logs_response.status_code == 200, logs_response.text
    assert logs_response.json()["items"][0]["latency_ms"] == log.latency_ms

    # Same request_id again: existing idempotent fast path returns the cached
    # response and must not add latency logs, telemetry or sync log rows.
    second = sync(world, request_id=request_id, extra=extra)
    assert second.status_code == 200, second.text
    assert second.json() == first.json()
    assert len(sync_logs(world)) == len(logs)
    assert len(telemetry_rows(world)) == telemetry_count


def test_direct_build_caller_without_route_timestamp_leaves_latency_null(world):
    request_id = "direct-" + uuid.uuid4().hex[:12]
    payload = {
        "protocol": 1,
        "request_id": request_id,
        "firmware": {"version": "2.6.1-cloud.7"},
        "power": {"source": "battery", "battery_percent": 12, "battery_mv": 3350},
        "environment": {"source": "shtc3", "temperature_c": 10.5, "humidity_rh": 33.0},
    }
    response = device_sync.build_sync_response(
        world.db,
        world.device,
        payload,
        request_ip="127.0.0.1",
    )
    assert response["protocol"] == 1
    world.db.commit()

    log = world.db.scalar(select(DeviceSyncLog).where(DeviceSyncLog.request_id == request_id))
    assert log is not None
    # No route timestamp supplied: "no sampling" means NULL, never a made-up 0.
    assert log.latency_ms is None
    row = telemetry_rows(world)[-1]
    assert row.power_source == "battery"
    assert row.temperature_c == pytest.approx(10.5)


def test_sync_route_failure_keeps_existing_rollback_semantics(world, monkeypatch):
    def boom(*args, **kwargs):
        raise RuntimeError("simulated build failure")

    monkeypatch.setattr(device_sync, "_pick_content_item", boom)
    with pytest.raises(RuntimeError, match="simulated build failure"):
        sync(world, extra={"power": {"source": "usb", "battery_percent": 12}, "state": {"uptime_s": 10}})
    world.db.rollback()
    assert sync_logs(world) == []
    assert telemetry_rows(world) == []
    assert world.db.scalar(select(DeviceSyncCache).where(DeviceSyncCache.device_id == world.device.id)) is None

    # Header/request-id disagreement is still rejected before any side effect.
    request_id = "mismatch-" + uuid.uuid4().hex[:10]
    rejected = sync(world, request_id=request_id, headers={"X-Request-Id": "other-id"})
    assert rejected.status_code == 400, rejected.text
    assert sync_logs(world) == []
    assert telemetry_rows(world) == []
