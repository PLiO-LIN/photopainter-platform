"""Regression tests for expired idempotent sync-cache retries.

``/device/v1/sync`` caches the built response for ten minutes in
``DeviceSyncCache``, keyed by the unique pair ``(device_id, request_id)``.  The
route replays an unexpired row directly; after the lease expires the same
request_id enters ``build_sync_response`` again.  That slow path must refresh
the existing expired row in place instead of inserting a second row for the
same unique key (which used to raise IntegrityError / return HTTP 500).

These tests use isolated in-memory SQLite only; no production database,
network or device is involved.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.db import Base, get_db
from app.deps import Actor, get_current_actor
from app.errors import install_error_handlers
from app.models import (
    AuditLog,
    Device,
    DeviceConfig,
    DeviceState,
    DeviceSyncCache,
    DeviceSyncLog,
    DeviceTelemetry,
    User,
    utcnow,
)
from app.routers import device_protocol
from app.routers import devices as devices_router
from app.security import hash_token
from app.services import device_sync
from app.services.settings import default_device_settings, ensure_default_system_settings


@compiles(JSONB, "sqlite")
def _compile_jsonb_for_sqlite(element, compiler, **kw):  # pragma: no cover - dialect glue
    return "JSON"


def _aware(dt: datetime) -> datetime:
    """SQLite drops tzinfo; cache timestamps are stored as UTC."""
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


def _add_device(db: Session, owner: User, name: str, *, firmware: str = "2.6.1-cloud.8") -> tuple[Device, str]:
    token = "ppd_cache_" + uuid.uuid4().hex
    device = Device(
        owner_user_id=owner.id,
        created_by_user_id=owner.id,
        name=name,
        hardware_id="hw-" + uuid.uuid4().hex,
        firmware_version=firmware,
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
    return device, token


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
    owner = User(email="cache-owner@example.com", password_hash="x", display_name="cache-owner", role="user")
    db.add(owner)
    db.flush()
    device, token = _add_device(db, owner, "cache-frame-a")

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
        engine=engine,
        owner=owner,
        device=device,
        token=token,
        client=TestClient(app),
    )
    yield w
    db.close()
    engine.dispose()


TELEMETRY_EXTRA = {
    "power": {"source": "usb", "battery_percent": 30},
    "state": {"uptime_s": 100, "free_heap_bytes": 1000},
}


def sync(w, *, token: str | None = None, request_id: str | None = None, extra: dict | None = None):
    payload = {
        "protocol": 1,
        "request_id": request_id or ("req-" + uuid.uuid4().hex[:20]),
        "firmware": {"version": "2.6.1-cloud.8"},
    }
    if extra:
        payload.update(extra)
    return w.client.post(
        "/device/v1/sync",
        json=payload,
        headers={"Authorization": f"Bearer {token or w.token}"},
    )


def cache_rows(w, device_id: str | None = None) -> list[DeviceSyncCache]:
    stmt = select(DeviceSyncCache).order_by(DeviceSyncCache.created_at.asc(), DeviceSyncCache.id.asc())
    if device_id is not None:
        stmt = stmt.where(DeviceSyncCache.device_id == device_id)
    return list(w.db.scalars(stmt))


def cache_snapshot(row: DeviceSyncCache):
    return (
        row.id,
        row.device_id,
        row.request_id,
        row.response_json,
        _aware(row.created_at),
        _aware(row.expires_at),
    )


def count_rows(w, model, *where) -> int:
    stmt = select(func.count()).select_from(model)
    for cond in where:
        stmt = stmt.where(cond)
    return int(w.db.scalar(stmt) or 0)


def sync_log_count(w) -> int:
    return count_rows(w, DeviceSyncLog, DeviceSyncLog.device_id == w.device.id)


def telemetry_count(w) -> int:
    return count_rows(w, DeviceTelemetry, DeviceTelemetry.device_id == w.device.id)


def audit_count(w) -> int:
    return count_rows(w, AuditLog, AuditLog.action == "device.sync")


def _expire_with_marker(w, row: DeviceSyncCache, marker: str) -> None:
    """Make the row look like an expired cache entry with a recognisable body."""
    row.response_json = {"stale_marker": marker}
    row.expires_at = utcnow() - timedelta(minutes=1)
    row.created_at = utcnow() - timedelta(hours=3)
    w.db.commit()
    w.db.expire_all()


def test_first_sync_creates_exactly_one_cache_row(world):
    rid = "first-" + uuid.uuid4().hex[:12]
    first = sync(world, request_id=rid, extra=TELEMETRY_EXTRA)
    assert first.status_code == 200, first.text

    world.db.expire_all()
    rows = cache_rows(world)
    assert len(rows) == 1
    row = rows[0]
    assert row.device_id == world.device.id
    assert row.request_id == rid
    assert row.response_json == first.json()
    assert row.response_json["protocol"] == 1
    assert row.response_json["request_id"] == rid

    created = _aware(row.created_at)
    expires = _aware(row.expires_at)
    now = datetime.now(timezone.utc)
    assert now - timedelta(seconds=10) <= created <= now + timedelta(seconds=10)
    # The cache lease is ten minutes from the build's ``now``.
    assert timedelta(minutes=9) <= expires - created <= timedelta(minutes=11)


def test_expired_same_request_id_retry_reuses_row_and_refreshes_cache(world):
    rid = "expired-" + uuid.uuid4().hex[:12]
    first = sync(world, request_id=rid, extra=TELEMETRY_EXTRA)
    assert first.status_code == 200, first.text

    world.db.expire_all()
    row = cache_rows(world)[0]
    old_id = row.id
    old_created = _aware(row.created_at)
    _expire_with_marker(world, row, "must-be-replaced")

    logs_before = sync_log_count(world)
    telemetry_before = telemetry_count(world)
    retry_started = datetime.now(timezone.utc)
    retry = sync(world, request_id=rid, extra=TELEMETRY_EXTRA)
    assert retry.status_code == 200, retry.text
    body = retry.json()
    assert body["protocol"] == 1
    assert body["request_id"] == rid

    world.db.expire_all()
    rows = cache_rows(world)
    assert len(rows) == 1, "expired retry must refresh the unique row, not insert another"
    updated = rows[0]
    assert updated.id == old_id, "the existing expired row is reused in place"
    assert updated.response_json == body
    assert "stale_marker" not in updated.response_json

    created = _aware(updated.created_at)
    expires = _aware(updated.expires_at)
    assert created > old_created
    assert created >= retry_started - timedelta(seconds=2)
    assert expires > retry_started + timedelta(minutes=9)
    assert timedelta(minutes=9, seconds=55) <= expires - created <= timedelta(minutes=10, seconds=5)

    # The slow path really rebuilt the response (new log + new telemetry row),
    # and both committed together with the refreshed cache row.
    assert sync_log_count(world) == logs_before + 1
    assert telemetry_count(world) == telemetry_before + 1

    # The refreshed lease is now replayable without running the build again.
    again = sync(world, request_id=rid, extra=TELEMETRY_EXTRA)
    assert again.status_code == 200, again.text
    assert again.json() == body
    world.db.expire_all()
    assert len(cache_rows(world)) == 1
    assert cache_rows(world)[0].response_json == body
    assert sync_log_count(world) == logs_before + 1
    assert telemetry_count(world) == telemetry_before + 1

    # A later new request still commits normally alongside the refreshed row.
    fresh_rid = "fresh-" + uuid.uuid4().hex[:12]
    fresh = sync(world, request_id=fresh_rid, extra=TELEMETRY_EXTRA)
    assert fresh.status_code == 200, fresh.text
    world.db.expire_all()
    rows = cache_rows(world)
    assert len(rows) == 2
    assert {(r.device_id, r.request_id) for r in rows} == {
        (world.device.id, rid),
        (world.device.id, fresh_rid),
    }


def test_unexpired_retry_replays_cache_without_side_effects(world, monkeypatch):
    rid = "cached-" + uuid.uuid4().hex[:12]
    first = sync(world, request_id=rid, extra=TELEMETRY_EXTRA)
    assert first.status_code == 200, first.text

    world.db.expire_all()
    before = cache_rows(world)[0]
    before_snap = cache_snapshot(before)
    logs_before = sync_log_count(world)
    telemetry_before = telemetry_count(world)
    audits_before = audit_count(world)
    assert logs_before == 1 and telemetry_before == 1 and audits_before == 1

    # If the unexpired request entered build_sync_response this would fail;
    # the cached fast path must answer without running any build side effects.
    def fail_build(*args, **kwargs):
        raise AssertionError("unexpired cache hit must not run the sync build path")

    monkeypatch.setattr(device_sync, "_pick_content_item", fail_build)
    second = sync(world, request_id=rid, extra=TELEMETRY_EXTRA)
    assert second.status_code == 200, second.text
    assert second.json() == first.json()

    world.db.expire_all()
    after = cache_rows(world)[0]
    assert cache_snapshot(after) == before_snap
    assert sync_log_count(world) == logs_before
    assert telemetry_count(world) == telemetry_before
    assert audit_count(world) == audits_before


def test_cache_rows_are_scoped_by_device_and_request_id(world):
    a, token_a = world.device, world.token
    b, token_b = _add_device(world.db, world.owner, "cache-frame-b")
    rid_same = "shared-" + uuid.uuid4().hex[:12]
    rid_other = "other-" + uuid.uuid4().hex[:12]

    a_same = sync(world, token=token_a, request_id=rid_same, extra=TELEMETRY_EXTRA)
    a_other = sync(world, token=token_a, request_id=rid_other, extra={
        "power": {"source": "usb", "battery_percent": 31},
    })
    b_same = sync(world, token=token_b, request_id=rid_same, extra={
        "power": {"source": "usb", "battery_percent": 40},
    })
    assert a_same.status_code == 200, a_same.text
    assert a_other.status_code == 200, a_other.text
    assert b_same.status_code == 200, b_same.text

    world.db.expire_all()
    rows = cache_rows(world)
    assert len(rows) == 3
    by_key = {(r.device_id, r.request_id): r for r in rows}
    assert set(by_key) == {(a.id, rid_same), (a.id, rid_other), (b.id, rid_same)}
    a_other_snap = cache_snapshot(by_key[(a.id, rid_other)])
    b_same_snap = cache_snapshot(by_key[(b.id, rid_same)])

    target = by_key[(a.id, rid_same)]
    old_id = target.id
    _expire_with_marker(world, target, "a-same-stale")
    retry = sync(world, token=token_a, request_id=rid_same, extra=TELEMETRY_EXTRA)
    assert retry.status_code == 200, retry.text

    world.db.expire_all()
    rows = cache_rows(world)
    assert len(rows) == 3
    by_key = {(r.device_id, r.request_id): r for r in rows}
    updated = by_key[(a.id, rid_same)]
    assert updated.id == old_id
    assert updated.response_json == retry.json()
    # Expiring/refreshing A's row must not touch A's other request or device B.
    assert cache_snapshot(by_key[(a.id, rid_other)]) == a_other_snap
    assert cache_snapshot(by_key[(b.id, rid_same)]) == b_same_snap

    # Both untouched rows remain valid caches and replay their own responses.
    again_b = sync(world, token=token_b, request_id=rid_same, extra={
        "power": {"source": "usb", "battery_percent": 40},
    })
    again_a_other = sync(world, token=token_a, request_id=rid_other, extra={
        "power": {"source": "usb", "battery_percent": 31},
    })
    assert again_b.status_code == 200, again_b.text
    assert again_b.json() == b_same.json()
    assert again_a_other.status_code == 200, again_a_other.text
    assert again_a_other.json() == a_other.json()

    world.db.expire_all()
    rows = cache_rows(world)
    assert len(rows) == 3
    by_key = {(r.device_id, r.request_id): r for r in rows}
    assert cache_snapshot(by_key[(a.id, rid_other)]) == a_other_snap
    assert cache_snapshot(by_key[(b.id, rid_same)]) == b_same_snap
