"""Regression tests for OTA ack association and ota_failed alert convergence.

Runs against isolated in-memory SQLite (PostgreSQL JSONB compiled as JSON);
no production database, network or device is touched.
"""
from __future__ import annotations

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
from app.errors import install_error_handlers
from app.models import (
    AuditLog,
    Device,
    DeviceAlert,
    DeviceConfig,
    DeviceState,
    FirmwareRelease,
    FirmwareRollout,
    FirmwareRolloutDevice,
    User,
    utcnow,
)
from app.routers import device_protocol
from app.security import hash_token
from app.services import device_sync
from app.services.ota import HARDWARE_MODEL
from app.services.settings import default_device_settings, ensure_default_system_settings


@compiles(JSONB, "sqlite")
def _compile_jsonb_for_sqlite(element, compiler, **kw):  # pragma: no cover - dialect glue
    return "JSON"


BASE_TIME = datetime(2026, 12, 26, 4, 0, tzinfo=timezone.utc)


def _at(hours: int = 0, minutes: int = 0) -> datetime:
    return BASE_TIME + timedelta(hours=hours, minutes=minutes)


@pytest.fixture()
def w():
    engine = create_engine(
        "sqlite+pysqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    db = Session(engine, autoflush=False, expire_on_commit=False)
    ensure_default_system_settings(db)

    owner = User(email="ota-owner@example.com", password_hash="x", display_name="ota-owner", role="user")
    db.add(owner)
    db.flush()
    token = "ppd_ota_" + uuid.uuid4().hex
    device = Device(
        owner_user_id=owner.id, created_by_user_id=owner.id, name="ota-frame",
        hardware_id="hw-" + uuid.uuid4().hex, firmware_version="2.6.1-cloud.7",
        status="active", device_token_hash=hash_token(token),
    )
    db.add(device)
    db.flush()
    settings = default_device_settings(db)
    settings["display"]["widgets"]["weather"]["enabled"] = False
    settings["display"]["widgets"]["indoor"]["enabled"] = False
    db.add(DeviceConfig(device_id=device.id, version=1, schema_version=1, settings=settings, updated_by_user_id=owner.id))
    state = DeviceState(
        device_id=device.id, config_applied_version=1, connection_state="online",
        firmware_version="2.6.1-cloud.7", running_partition="ota_1",
    )
    db.add(state)
    db.commit()

    app = FastAPI()
    install_error_handlers(app)
    app.include_router(device_protocol.router)
    app.dependency_overrides[get_db] = lambda: db
    client = TestClient(app)
    w = SimpleNamespace(
        engine=engine, db=db, owner=owner, device=device, state=state, token=token, client=client,
    )
    try:
        yield w
    finally:
        db.close()
        engine.dispose()


def _release(w, version: str, *, hours: int = 0, status: str = "published") -> FirmwareRelease:
    row = FirmwareRelease(
        version=version, hardware_model=HARDWARE_MODEL, partition="ota_1",
        object_id="obj-" + uuid.uuid4().hex[:12], sha256="0" * 64, byte_size=1000,
        manifest={}, manifest_b64="bWFuaWZlc3Q=", signature_b64="c2ln", status=status,
        created_at=_at(hours=hours), published_at=_at(hours=hours),
    )
    w.db.add(row)
    w.db.flush()
    return row


def _rollout(w, release: FirmwareRelease, *, status: str = "cancelled", hours: int = 0) -> FirmwareRollout:
    row = FirmwareRollout(
        release_id=release.id, name=f"rollout-{release.version}", status=status,
        canary_percent=100, target_group_ids=[], started_at=_at(hours=hours),
        created_at=_at(hours=hours), updated_at=_at(hours=hours),
    )
    w.db.add(row)
    w.db.flush()
    return row


def _rollout_device(
    w, rollout: FirmwareRollout, *, state: str = "downloading", version: str | None = None,
    updated_hours: int = 0, error: str | None = None, device: Device | None = None,
) -> FirmwareRolloutDevice:
    row = FirmwareRolloutDevice(
        rollout_id=rollout.id, device_id=(device or w.device).id, state=state,
        version=version, progress=0, last_error=error,
        offered_at=_at(hours=updated_hours), updated_at=_at(hours=updated_hours),
    )
    w.db.add(row)
    w.db.flush()
    return row


def _alert(
    w, release: FirmwareRelease, *, error: str | None = "OTA_WRAPPER_MISMATCH",
    state: str = "failed", device: Device | None = None, kind: str = "ota_failed",
    status: str = "open", hours: int = 0,
) -> DeviceAlert:
    details = {"release_id": release.id if release is not None else None, "state": state, "error_code": error}
    row = DeviceAlert(
        device_id=(device or w.device).id, kind=kind, severity="warning",
        title="固件升级未完成", message="OTA failed", status=status, details=details,
        created_at=_at(hours=hours),
    )
    w.db.add(row)
    w.db.flush()
    return row


def _ota_acks(w, acks: list[dict]) -> list[DeviceAlert]:
    """Process OTA acks through the real handle_acks path and return fresh alerts."""
    device_sync.handle_acks(w.db, w.device, w.state, [{"kind": "ota", **ack} for ack in acks], utcnow())
    w.db.flush()
    w.db.expire_all()
    return list(w.db.scalars(select(DeviceAlert).where(DeviceAlert.device_id == w.device.id).order_by(DeviceAlert.created_at.asc())))


def _sync(w, *, firmware: str | None = "2.6.1-cloud.7", acks: list[dict] | None = None, request_id: str | None = None):
    payload = {
        "protocol": 1,
        "request_id": request_id or ("ota-" + uuid.uuid4().hex[:20]),
        "firmware": {"version": firmware} if firmware else {},
    }
    if acks:
        payload["acks"] = [{"kind": "ota", **ack} for ack in acks]
    return w.client.post("/device/v1/sync", json=payload, headers={"Authorization": f"Bearer {w.token}"})


def test_ota_ack_targets_only_the_matching_device_rollout_release(w):
    old = _release(w, "2.6.1-cloud.3", hours=1, status="revoked")
    new = _release(w, "2.6.1-cloud.7", hours=2)
    bad = _release(w, "2.6.1-cloud.8", hours=3)
    rollout_old = _rollout(w, old, hours=1)
    rollout_new = _rollout(w, new, hours=2)
    rollout_bad = _rollout(w, bad, hours=3)
    rd_old = _rollout_device(w, rollout_old, state="failed", version=old.version, updated_hours=1)
    rd_new = _rollout_device(w, rollout_new, state="trial_ok", version=new.version, updated_hours=2)
    rd_bad = _rollout_device(w, rollout_bad, state="downloading", version=bad.version, updated_hours=3)
    # Another device has a row for the same release; the ack must not touch it.
    other = Device(
        owner_user_id=w.owner.id, created_by_user_id=w.owner.id, name="other-frame",
        hardware_id="hw-" + uuid.uuid4().hex, firmware_version="2.6.1-cloud.7", status="active",
    )
    w.db.add(other)
    w.db.flush()
    rd_other = _rollout_device(w, rollout_bad, state="offered", version=bad.version, updated_hours=4, device=other)
    w.db.commit()
    release_snapshot = (old.status, old.revoked_at, new.status, bad.status)

    # A delayed failure ack for cloud.3 arrives while the device runs cloud.7.
    _ota_acks(w, [{"release_id": old.id, "state": "rolled_back", "version": old.version, "progress": 100, "error_code": "OTA_WRAPPER_MISMATCH"}])
    w.db.expire_all()
    rd_old = w.db.get(FirmwareRolloutDevice, rd_old.id)
    rd_new = w.db.get(FirmwareRolloutDevice, rd_new.id)
    rd_bad = w.db.get(FirmwareRolloutDevice, rd_bad.id)
    rd_other = w.db.get(FirmwareRolloutDevice, rd_other.id)
    assert rd_old.state == "rolled_back" and rd_old.last_error == "OTA_WRAPPER_MISMATCH"
    assert rd_old.completed_at is not None
    # The buggy implicit cross-join updated this newer cloud.7 row instead.
    assert (rd_new.state, rd_new.version, rd_new.last_error) == ("trial_ok", new.version, None)
    assert rd_new.completed_at is None
    assert rd_bad.state == "downloading"
    assert (rd_other.state, rd_other.version) == ("offered", bad.version)
    # A stale failure ack resolves old alerts instead of adding one for cloud.3.
    alerts = _ota_acks(w, [{"release_id": old.id, "state": "failed", "version": old.version, "error_code": "OTA_WRAPPER_MISMATCH"}])
    assert not [a for a in alerts if a.kind == "ota_failed" and a.status == "open"]

    # A real failure for cloud.8 (newer than running cloud.7) updates only the
    # device's own cloud.8 row and opens exactly one alert.
    after = _ota_acks(w, [{"release_id": bad.id, "state": "failed", "version": bad.version, "progress": 40, "error_code": "OTA_BOOT_FAILED"}])
    w.db.expire_all()
    rd_bad = w.db.get(FirmwareRolloutDevice, rd_bad.id)
    rd_new = w.db.get(FirmwareRolloutDevice, rd_new.id)
    rd_other = w.db.get(FirmwareRolloutDevice, rd_other.id)
    assert rd_bad.state == "failed" and rd_bad.last_error == "OTA_BOOT_FAILED" and rd_bad.progress == 40
    assert rd_bad.completed_at is not None
    assert rd_new.state == "trial_ok"
    assert rd_other.state == "offered"
    open_alerts = [a for a in after if a.kind == "ota_failed" and a.status == "open"]
    assert len(open_alerts) == 1
    assert open_alerts[0].details["release_id"] == bad.id
    assert open_alerts[0].details["error_code"] == "OTA_BOOT_FAILED"
    # Releases and rollouts are read-only for the ack path.
    w.db.expire_all()
    assert (w.db.get(FirmwareRelease, old.id).status, w.db.get(FirmwareRelease, old.id).revoked_at,
            w.db.get(FirmwareRelease, new.id).status, w.db.get(FirmwareRelease, bad.id).status) == release_snapshot
    assert w.db.get(FirmwareRollout, rollout_old.id).status == "cancelled"


def test_duplicate_failures_are_deduplicated_by_release_and_error_code(w):
    first = _release(w, "2.6.1-cloud.8", hours=1)
    second = _release(w, "2.6.1-cloud.9", hours=2)
    r1 = _rollout(w, first, hours=1)
    r2 = _rollout(w, second, hours=2)
    _rollout_device(w, r1, state="downloading", version=first.version, updated_hours=1)
    _rollout_device(w, r2, state="downloading", version=second.version, updated_hours=2)
    other = Device(
        owner_user_id=w.owner.id, created_by_user_id=w.owner.id, name="other-frame",
        hardware_id="hw-" + uuid.uuid4().hex, firmware_version="2.6.1-cloud.7", status="active",
    )
    w.db.add(other)
    w.db.flush()
    _rollout_device(w, r1, state="downloading", version=first.version, updated_hours=3, device=other)
    w.db.commit()
    plan_alert = _alert(w, first, error="PLAN_X", kind="plan_failed")
    plan_alert.details = {"plan_id": "p1", "error_code": "PLAN_X"}
    w.db.commit()

    acks = [
        {"release_id": first.id, "state": "failed", "version": first.version, "progress": 10, "error_code": "OTA_BOOT_FAILED"},
        {"release_id": first.id, "state": "rolled_back", "version": first.version, "progress": 20, "error_code": "OTA_BOOT_FAILED"},
        {"release_id": first.id, "state": "rolled_back", "version": first.version, "progress": 30, "error_code": "OTA_BOOT_FAILED"},
    ]
    alerts = _ota_acks(w, acks)
    ota = [a for a in alerts if a.kind == "ota_failed"]
    assert len(ota) == 1
    assert ota[0].status == "open" and ota[0].resolved_at is None
    assert ota[0].details["release_id"] == first.id
    assert ota[0].details["error_code"] == "OTA_BOOT_FAILED"
    assert ota[0].details["occurrences"] == 3
    assert ota[0].details["state"] == "failed" and ota[0].details["last_state"] == "rolled_back"
    assert ota[0].details["last_seen_at"] and ota[0].details["first_seen_at"]

    # Different error code on the same release stays separately trackable.
    alerts = _ota_acks(w, [{"release_id": first.id, "state": "failed", "version": first.version, "error_code": "OTA_SHA256_MISMATCH"}])
    ota = [a for a in alerts if a.kind == "ota_failed"]
    assert len(ota) == 2 and {a.details["error_code"] for a in ota} == {"OTA_BOOT_FAILED", "OTA_SHA256_MISMATCH"}
    # Same error code on another release is a separate failure too.
    alerts = _ota_acks(w, [{"release_id": second.id, "state": "failed", "version": second.version, "error_code": "OTA_BOOT_FAILED"}])
    ota = [a for a in alerts if a.kind == "ota_failed"]
    assert len(ota) == 3 and sorted(a.details["release_id"] for a in ota).count(first.id) == 2

    # Another device's identical failure gets its own single alert.
    alerts_other = _ota_acks(w, [{"release_id": first.id, "state": "failed", "version": first.version, "error_code": "OTA_BOOT_FAILED"}])
    assert len([a for a in alerts_other if a.kind == "ota_failed" and a.device_id == other.id]) == 0
    device_sync.process_ota_ack(
        w.db, other, w.state, {"release_id": first.id, "state": "failed", "version": first.version, "error_code": "OTA_BOOT_FAILED"},
    )
    w.db.flush()
    other_open = list(w.db.scalars(select(DeviceAlert).where(DeviceAlert.device_id == other.id, DeviceAlert.kind == "ota_failed", DeviceAlert.status == "open")))
    assert len(other_open) == 1 and other_open[0].details["occurrences"] == 1
    # Non-OTA alerts are never modified.
    w.db.expire_all()
    untouched = w.db.get(DeviceAlert, plan_alert.id)
    assert untouched.kind == "plan_failed" and untouched.status == "open" and untouched.resolved_at is None


def test_success_ack_resolves_same_and_older_failures_but_not_newer(w):
    v3 = _release(w, "2.6.1-cloud.3", hours=1, status="revoked")
    v4 = _release(w, "2.6.1-cloud.4", hours=2)
    v7 = _release(w, "2.6.1-cloud.7", hours=3)
    v8 = _release(w, "2.6.1-cloud.8", hours=4)
    r7 = _rollout(w, v7, hours=3)
    _rollout_device(w, r7, state="verifying", version=v7.version, updated_hours=3)
    old3a = _alert(w, v3, error="OTA_WRAPPER_MISMATCH", hours=1)
    old3b = _alert(w, v3, error="OTA_WRAPPER_MISMATCH", hours=2)
    old4 = _alert(w, v4, error="OTA_WRAPPER_MISMATCH", hours=3)
    old7 = _alert(w, v7, error="OTA_OLD_ATTEMPT", hours=4)
    newer8 = _alert(w, v8, error="OTA_BOOT_FAILED", hours=5)
    other_alert = _alert(w, v8, error="PLAN_X", kind="plan_failed", hours=5)
    # The ack reports the new firmware version even though the stored running
    # state still says cloud.6 (e.g. before the next boot report is persisted).
    w.state.firmware_version = "2.6.1-cloud.6"
    w.device.firmware_version = "2.6.1-cloud.6"
    w.db.commit()

    alerts = _ota_acks(w, [{"release_id": v7.id, "state": "trial_ok", "version": "2.6.1-cloud.7", "progress": 100}])
    by_id = {a.id: a for a in alerts}
    for old in (old3a, old3b, old4, old7):
        row = by_id[old.id]
        assert row.status == "resolved" and row.resolved_at is not None, old.details
        assert row.details["auto_resolved_at"]
        assert row.details["auto_resolved_version"] == "2.6.1-cloud.7"
        assert row.details["release_id"] == old.details["release_id"]
        assert row.details["error_code"] == old.details["error_code"]
    assert by_id[old7.id].details["auto_resolved_reason"] == "ota_success"
    assert by_id[old4.id].details["auto_resolved_reason"] == "running_version"
    assert by_id[newer8.id].status == "open" and by_id[newer8.id].resolved_at is None
    assert by_id[other_alert.id].status == "open"
    audits = list(w.db.scalars(select(AuditLog).where(AuditLog.action == "device.alert.auto_resolve").order_by(AuditLog.id.asc())))
    assert len(audits) == 4
    assert {a.resource_id for a in audits} == {old3a.id, old3b.id, old4.id, old7.id}
    assert all(a.actor_type == "device" and a.actor_id == w.device.id for a in audits)
    w.db.expire_all()
    assert w.db.get(DeviceState, w.device.id).firmware_version == "2.6.1-cloud.6"


def test_sync_heals_historical_cloud3_cloud4_alerts_and_keeps_newer_failure(w):
    v3 = _release(w, "2.6.1-cloud.3", hours=1, status="revoked")
    v4 = _release(w, "2.6.1-cloud.4", hours=2)
    v8 = _release(w, "2.6.1-cloud.8", hours=4)
    r8 = _rollout(w, v8, hours=4)
    rd8 = _rollout_device(w, r8, state="failed", version=v8.version, updated_hours=4, error="OTA_BOOT_FAILED")
    historical = [_alert(w, v3, hours=i) for i in range(4)] + [_alert(w, v4, hours=5)]
    new8 = _alert(w, v8, error="OTA_BOOT_FAILED", hours=6)
    plan = _alert(w, v8, error="PLAN_X", kind="plan_failed", hours=6)
    w.state.firmware_version = "2.6.1-cloud.6"
    w.device.firmware_version = "2.6.1-cloud.6"
    w.db.commit()
    # No acks at all: the sync's reported running version is enough to heal the
    # five old failures.  The cloud.8 failure (newer than running cloud.7) stays.
    response = _sync(w, firmware="2.6.1-cloud.7")
    assert response.status_code == 200, response.text
    w.db.expire_all()
    for old in historical:
        row = w.db.get(DeviceAlert, old.id)
        assert row.status == "resolved" and row.resolved_at is not None, old.id
        assert row.details["auto_resolved_reason"] == "running_version"
        assert row.details["auto_resolved_version"] == "2.6.1-cloud.7"
        assert row.details["error_code"] == "OTA_WRAPPER_MISMATCH"
    assert w.db.get(DeviceAlert, new8.id).status == "open"
    assert w.db.get(DeviceAlert, plan.id).status == "open"
    assert w.db.get(DeviceState, w.device.id).firmware_version == "2.6.1-cloud.7"
    audits = list(w.db.scalars(select(AuditLog).where(AuditLog.action == "device.alert.auto_resolve")))
    assert len(audits) == 5 and {a.resource_id for a in audits} == {a.id for a in historical}
    # No rollout/release/device row was rewritten by an ack or by healing.
    assert (w.db.get(FirmwareRelease, v3.id).status, w.db.get(FirmwareRelease, v4.id).status, w.db.get(FirmwareRollout, r8.id).status) == ("revoked", "published", "cancelled")
    r8_row = w.db.get(FirmwareRolloutDevice, rd8.id)
    assert (r8_row.state, r8_row.last_error, r8_row.version) == ("failed", "OTA_BOOT_FAILED", v8.version)
    assert w.db.get(Device, w.device.id).firmware_version == "2.6.1-cloud.7"

    # Only after the device actually reports running cloud.8 does that failure heal.
    response = _sync(w, firmware="2.6.1-cloud.8")
    assert response.status_code == 200, response.text
    w.db.expire_all()
    healed = w.db.get(DeviceAlert, new8.id)
    assert healed.status == "resolved" and healed.resolved_at is not None
    assert healed.details["auto_resolved_reason"] == "running_version"
    assert w.db.get(DeviceAlert, plan.id).status == "open"
    assert w.db.get(DeviceState, w.device.id).firmware_version == "2.6.1-cloud.8"
    assert len(list(w.db.scalars(select(AuditLog).where(AuditLog.action == "device.alert.auto_resolve")))) == 6


def test_stale_failure_ack_never_reopens_and_newer_failure_is_kept(w):
    v7 = _release(w, "2.6.1-cloud.7", hours=1)
    v8 = _release(w, "2.6.1-cloud.8", hours=2)
    r7 = _rollout(w, v7, hours=1)
    r8 = _rollout(w, v8, hours=2)
    _rollout_device(w, r7, state="trial_ok", version=v7.version, updated_hours=1)
    _rollout_device(w, r8, state="downloading", version=v8.version, updated_hours=2)
    old7 = _alert(w, v7, error="OTA_OLD_ATTEMPT", hours=1)
    w.state.firmware_version = "2.6.1-cloud.7"
    w.device.firmware_version = "2.6.1-cloud.7"
    w.db.commit()

    # Delayed failure ack for firmware the device already runs: converge, no new card.
    alerts = _ota_acks(w, [{"release_id": v7.id, "state": "failed", "version": v7.version, "progress": 100, "error_code": "OTA_LATE_ACK"}])
    w.db.expire_all()
    assert w.db.get(DeviceAlert, old7.id).status == "resolved"
    assert not [a for a in alerts if a.status == "open" and a.kind == "ota_failed"]

    # Running cloud.6 and failing cloud.8 is a real in-progress failure: keep it.
    w.state.firmware_version = "2.6.1-cloud.6"
    w.device.firmware_version = "2.6.1-cloud.6"
    w.db.commit()
    alerts = _ota_acks(w, [{"release_id": v8.id, "state": "failed", "version": v8.version, "progress": 30, "error_code": "OTA_BOOT_FAILED"}])
    w.db.expire_all()
    open8 = [a for a in w.db.scalars(select(DeviceAlert).where(DeviceAlert.device_id == w.device.id, DeviceAlert.kind == "ota_failed", DeviceAlert.status == "open"))]
    assert len(open8) == 1 and open8[0].details["release_id"] == v8.id and open8[0].details["error_code"] == "OTA_BOOT_FAILED"
    # A downloading/verifying ack for the same newer target must not clear it.
    _ota_acks(w, [{"release_id": v8.id, "state": "downloading", "version": v8.version, "progress": 55}])
    w.db.expire_all()
    assert w.db.get(DeviceAlert, open8[0].id).status == "open"
    # Nor does a success ack for the older cloud.7.
    _ota_acks(w, [{"release_id": v7.id, "state": "success", "version": v7.version, "progress": 100}])
    w.db.expire_all()
    assert w.db.get(DeviceAlert, open8[0].id).status == "open"
    # Once cloud.8 is running, the old failure is stale and heals.
    device_sync._resolve_ota_failures(w.db, w.device, utcnow(), running_version="2.6.1-cloud.8")
    w.db.flush()
    w.db.expire_all()
    healed = w.db.get(DeviceAlert, open8[0].id)
    assert healed.status == "resolved" and healed.resolved_at is not None
    assert healed.details["auto_resolved_version"] == "2.6.1-cloud.8"
