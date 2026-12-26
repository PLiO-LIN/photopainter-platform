"""Durable SD-card library: sync reconciliation, delivery, acks and web API.

Uses an isolated in-memory SQLite database and a temporary local object store.
Only the object-store free-space probe is shimmed for Windows; E6 rendering,
persisting, decoding and WebP preview generation all use the real pipeline.
"""
from __future__ import annotations

import hashlib
import io
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
from sqlalchemy import create_engine, func, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.audit import AuditLog
from app.db import Base, get_db
from app.deps import Actor, get_current_actor
from app.errors import install_error_handlers
from app.models import (
    Device,
    DeviceCardFile,
    DeviceCardState,
    DeviceCollaborator,
    DeviceCommand,
    DeviceConfig,
    DeviceState,
    DeviceSyncCache,
    DisplayPlan,
    Frame,
    MediaAsset,
    PhotoPreset,
    StorageBackend,
    StorageObject,
    User,
    UserStorageUsage,
)
from app.routers import device_protocol, device_storage, devices
from app.security import hash_token
from app.services import device_storage as card_service
from app.services import device_sync
from app.services import storage as storage_service
from app.services.photo_presets import normalize_recipe
from app.services.device_sync import parse_dt
from app.services.e6 import FRAME_LEN
from app.services.settings import default_device_settings, ensure_default_system_settings
from app.services.storage import StagedFile


@compiles(JSONB, "sqlite")
def _compile_jsonb_for_sqlite(element, compiler, **kw):  # pragma: no cover - dialect glue
    return "JSON"


BASE_TIME = datetime(2025, 1, 1, tzinfo=timezone.utc)
NO_STORAGE = object()
AUTO_FRAME = object()
FREE_SPACE = 8 * 1024 ** 3
TOTAL_SPACE = 32 * 1024 ** 3


def _user(db: Session, email: str, role: str = "user") -> User:
    row = User(email=email, password_hash="x", display_name=email.split("@")[0], role=role)
    db.add(row)
    db.flush()
    return row


def _device(db: Session, owner: User, name: str, token: str | None = None) -> Device:
    row = Device(
        owner_user_id=owner.id,
        created_by_user_id=owner.id,
        name=name,
        hardware_id="hw-" + uuid.uuid4().hex,
        firmware_version="3.0.0",
        status="active",
        device_token_hash=hash_token(token) if token else None,
    )
    settings = default_device_settings(db)
    # Keep the real renderer deterministic/network-free in tests.
    settings["display"]["widgets"]["weather"]["enabled"] = False
    settings["display"]["widgets"]["indoor"]["enabled"] = False
    db.add(row)
    db.flush()
    db.add(
        DeviceConfig(
            device_id=row.id,
            version=1,
            schema_version=1,
            settings=settings,
            updated_by_user_id=owner.id,
        )
    )
    db.add(DeviceState(device_id=row.id, config_applied_version=1))
    db.flush()
    return row


def _collab(db: Session, device: Device, user: User, role: str) -> None:
    db.add(
        DeviceCollaborator(
            device_id=device.id, user_id=user.id, role=role, status="active"
        )
    )
    db.flush()


def _sample_jpeg(accent: tuple[int, int, int]) -> bytes:
    img = Image.new("RGB", (800, 480), (238, 235, 224))
    draw = ImageDraw.Draw(img)
    draw.rectangle((0, 0, 800, 170), fill=(34, 56, 84))
    draw.ellipse((480, 90, 700, 310), fill=accent)
    draw.rectangle((70, 250, 390, 430), fill=(185, 78, 45))
    draw.line((40, 440, 760, 440), fill=(20, 20, 20), width=8)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=88)
    return out.getvalue()


def _real_asset(db: Session, owner: User, title: str, accent: tuple[int, int, int]) -> MediaAsset:
    data = _sample_jpeg(accent)
    obj = storage_service.store_files(
        db,
        owner_user_id=owner.id,
        files=[StagedFile("original", "image/jpeg", data)],
        reason="upload",
        ref_type="media",
    )[0]
    row = MediaAsset(
        owner_user_id=owner.id,
        created_by_user_id=owner.id,
        original_object_id=obj.id,
        original_filename=f"{title}.jpg",
        mime_original="image/jpeg",
        original_bytes=len(data),
        width=800,
        height=480,
        sha256_original=obj.sha256,
        title=title,
        status="active",
        media_type="image",
    )
    db.add(row)
    db.flush()
    obj.media_id = row.id
    db.flush()
    return row


def _fake_asset(db: Session, owner: User, title: str) -> MediaAsset:
    row = MediaAsset(
        owner_user_id=owner.id,
        created_by_user_id=owner.id,
        original_object_id=uuid.uuid4().hex,
        original_filename=f"{title}.jpg",
        mime_original="image/jpeg",
        original_bytes=100,
        sha256_original=uuid.uuid4().hex,
        title=title,
        status="active",
        media_type="image",
        created_at=BASE_TIME,
        updated_at=BASE_TIME,
    )
    db.add(row)
    db.flush()
    return row


@pytest.fixture()
def world(tmp_path, monkeypatch):
    engine = create_engine(
        "sqlite+pysqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    db = Session(engine, autoflush=False, expire_on_commit=False)
    ensure_default_system_settings(db)
    backend = StorageBackend(
        id="local",
        name="local-test",
        kind="local",
        config={"root": str(tmp_path / "objects")},
        is_active=True,
    )
    db.add(backend)
    db.flush()
    # os.statvfs is POSIX-only; shim just that probe to exercise the real store.
    monkeypatch.setattr(
        storage_service.os,
        "statvfs",
        lambda _path: SimpleNamespace(f_bavail=10 ** 9, f_frsize=4096),
        raising=False,
    )

    owner = _user(db, "owner@example.com")
    other = _user(db, "other@example.com")
    manager = _user(db, "manager@example.com")
    sender = _user(db, "sender@example.com")
    viewer = _user(db, "viewer@example.com")
    admin = _user(db, "admin@example.com", role="super_admin")
    token = "ppd_storage_" + uuid.uuid4().hex
    token2 = "ppd_storage_" + uuid.uuid4().hex
    device = _device(db, owner, "客厅相框", token)
    device2 = _device(db, owner, "书房相框", token2)
    _collab(db, device, manager, "manager")
    _collab(db, device, sender, "sender")
    _collab(db, device, viewer, "viewer")

    asset_a = _real_asset(db, owner, "海边日落", (228, 156, 40))
    asset_b = _real_asset(db, owner, "窗边静物", (46, 126, 140))
    other_asset = _fake_asset(db, other, "别人的秘密照片")
    db.commit()

    w = SimpleNamespace(
        engine=engine,
        db=db,
        backend=backend,
        owner=owner,
        other=other,
        manager=manager,
        sender=sender,
        viewer=viewer,
        admin=admin,
        device=device,
        device2=device2,
        token=token,
        token2=token2,
        asset_a=asset_a,
        asset_b=asset_b,
        other_asset=other_asset,
        clients={},
    )
    yield w
    db.close()
    engine.dispose()


def client(world, user: User) -> TestClient:
    if user.id in world.clients:
        return world.clients[user.id]
    app = FastAPI()
    install_error_handlers(app)
    app.include_router(devices.router)
    app.include_router(device_storage.router)
    app.include_router(device_protocol.router)

    def _db_override():
        try:
            yield world.db
        except Exception:
            world.db.rollback()
            raise

    app.dependency_overrides[get_db] = _db_override
    app.dependency_overrides[get_current_actor] = lambda: Actor(user=user)
    test_client = TestClient(app)
    world.clients[user.id] = test_client
    return test_client


def make_frame(
    world,
    *,
    sha: str | None = None,
    media: MediaAsset | None = None,
    owner: User | None = None,
    object_id: str | None = None,
    template: str = "pure_canvas_v1",
) -> Frame:
    sha = sha or hashlib.sha256(uuid.uuid4().hex.encode()).hexdigest()
    row = Frame(
        media_id=media.id if media is not None else None,
        owner_user_id=(owner or world.owner).id,
        object_id=object_id or world.asset_a.original_object_id,
        template=template,
        orientation_deg=0,
        dither="spectral_fan",
        sha256=sha,
        byte_size=FRAME_LEN,
        width=800,
        height=480,
        edit={},
        template_params={},
        is_dynamic=False,
    )
    world.db.add(row)
    world.db.flush()
    return row


def add_card_file(
    world,
    *,
    status: str = "queued",
    frame=AUTO_FRAME,
    asset: MediaAsset | None = None,
    frame_id: str | None = None,
    sha: str | None = None,
    device: Device | None = None,
    offered_at: datetime | None = None,
    attempts: int | None = None,
    error_code: str | None = None,
    stored_at: datetime | None = None,
    created_by_user_id: str | None = None,
    created_at: datetime | None = None,
    command_id: str | None = None,
) -> DeviceCardFile:
    target_device = device or world.device
    if frame is AUTO_FRAME:
        frame = make_frame(world, sha=sha, media=asset, owner=world.owner)
    fid = frame.id if frame is not None else (frame_id or uuid.uuid4().hex)
    file_sha = frame.sha256 if frame is not None else (sha or hashlib.sha256(fid.encode()).hexdigest())
    file_asset = asset.id if asset is not None else (frame.media_id if frame is not None else None)
    now = created_at or datetime.now(timezone.utc)
    row = DeviceCardFile(
        device_id=target_device.id,
        frame_id=fid,
        asset_id=file_asset,
        sha256=file_sha,
        byte_size=FRAME_LEN,
        filename=f"{fid}.e6r1",
        status=status,
        error_code=error_code,
        attempts=attempts if attempts is not None else (1 if offered_at is not None else 0),
        offered_at=offered_at,
        stored_at=stored_at if stored_at is not None else (now if status == "stored" else None),
        created_by_user_id=created_by_user_id,
        command_id=command_id,
        created_at=now,
        updated_at=now,
    )
    world.db.add(row)
    world.db.flush()
    return row


def entry_for(row: DeviceCardFile, *, asset_id: str | None | object = AUTO_FRAME) -> dict:
    aid = row.asset_id if asset_id is AUTO_FRAME else asset_id
    return {
        "frame_id": row.frame_id,
        "asset_id": aid,
        "sha256": row.sha256,
        "size_bytes": row.byte_size,
        "filename": f"{row.frame_id}.e6r1",
    }


def report(
    files: list | None = None,
    *,
    mounted: bool = True,
    supported: bool = True,
    total: int = TOTAL_SPACE,
    free: int = FREE_SPACE,
    limit: int = 128,
    error: str | None = None,
    card_name: str = "SD",
    card_type: str = "SDHC",
) -> dict:
    files = list(files or [])
    managed = sum(item.get("size_bytes", 0) for item in files if isinstance(item, dict) and isinstance(item.get("size_bytes"), int))
    if not supported:
        return {
            "supported": False,
            "library_limit": limit,
            "mounted": False,
            "total_bytes": None,
            "free_bytes": None,
            "card_name": None,
            "card_type": None,
            "sectors": None,
            "sector_size": None,
            "count": 0,
            "managed_bytes": 0,
            "files": [],
            "error_code": error or "CARD_UNSUPPORTED",
        }
    if not mounted:
        return {
            "supported": True,
            "library_limit": limit,
            "mounted": False,
            "total_bytes": None,
            "free_bytes": None,
            "card_name": None,
            "card_type": None,
            "sectors": None,
            "sector_size": None,
            "count": 0,
            "managed_bytes": 0,
            "files": [],
            "error_code": error or "SD_UNAVAILABLE",
        }
    return {
        "supported": True,
        "library_limit": limit,
        "mounted": True,
        "total_bytes": total,
        "free_bytes": free,
        "card_name": card_name,
        "card_type": card_type,
        "sectors": total // 512,
        "sector_size": 512,
        "count": len(files),
        "managed_bytes": managed,
        "files": files,
        "error_code": error,
    }


def sync(
    world,
    storage=NO_STORAGE,
    *,
    request_id: str | None = None,
    acks: list | None = None,
    token: str | None = None,
):
    payload = {
        "protocol": 1,
        "request_id": request_id or ("req-" + uuid.uuid4().hex[:24]),
        "firmware": {"version": "3.0.0"},
    }
    if storage is not NO_STORAGE:
        payload["storage"] = storage
    if acks is not None:
        payload["acks"] = acks
    return client(world, world.owner).post(
        "/device/v1/sync",
        json=payload,
        headers={"Authorization": f"Bearer {token or world.token}"},
    )


def device_ack(world, acks: list, *, token: str | None = None):
    return client(world, world.owner).post(
        "/device/v1/ack",
        json={"protocol": 1, "acks": acks},
        headers={"Authorization": f"Bearer {token or world.token}"},
    )


def get_storage(world, user: User | None = None, device: Device | None = None) -> dict:
    dev = device or world.device
    response = client(world, user or world.owner).get(f"/api/v1/devices/{dev.id}/storage")
    assert response.status_code == 200, response.text
    return response.json()


def item_by_id(body: dict, file_id: str) -> dict:
    return next(item for item in body["items"] if item["id"] == file_id)


def set_ready_state(
    world,
    *,
    limit: int = 128,
    total: int = TOTAL_SPACE,
    free: int = FREE_SPACE,
    device: Device | None = None,
) -> DeviceCardState:
    dev = device or world.device
    state = world.db.get(DeviceCardState, dev.id)
    if state is None:
        state = DeviceCardState(device_id=dev.id)
        world.db.add(state)
    state.supported = True
    state.mounted = True
    state.total_bytes = total
    state.free_bytes = free
    state.library_limit = limit
    state.card_name = "SD"
    state.card_type = "SDHC"
    state.managed_bytes = 0
    state.reported_count = 0
    state.error_code = None
    state.reported_at = datetime.now(timezone.utc)
    state.last_reconciled_at = state.reported_at
    world.db.flush()
    return state


# --------------------------------------------------------------------------- sync/report


def test_old_firmware_without_storage_is_compatible_and_gets_no_card_prefetch(world):
    queued = add_card_file(world, status="queued")
    response = sync(world)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["prefetch"]["frames"] == []
    assert "storage" not in body
    world.db.refresh(queued)
    assert queued.status == "queued"
    assert world.db.get(DeviceCardState, world.device.id) is None

    overview = get_storage(world, world.owner)
    assert overview["storage"] == {
        "supported": False,
        "mounted": False,
        "total_bytes": None,
        "free_bytes": None,
        "used_bytes": None,
        "managed_bytes": 0,
        "library_limit": 128,
        "card_name": None,
        "card_type": None,
        "error_code": None,
        "reported_at": None,
        "state": "unreported",
        "pending_uploads": 1,
        "pending_deletions": 0,
    }
    assert [item["id"] for item in overview["items"]] == [queued.id]
    assert overview["capabilities"] == {"manage": True}
    viewer_overview = get_storage(world, world.viewer)
    assert viewer_overview["capabilities"] == {"manage": False}
    assert viewer_overview["items"][0]["title"]


def test_valid_report_capacity_inventory_and_invalid_entries_ignored(world):
    fid = "remote-frame-001"
    sha = hashlib.sha256(b"remote-card-frame").hexdigest()
    valid = {
        "frame_id": fid,
        "asset_id": world.asset_a.id,
        "sha256": sha.upper(),
        "size_bytes": FRAME_LEN,
        "filename": f"{fid}.e6r1",
    }
    files = [
        {"frame_id": "../escape", "asset_id": None, "sha256": "a" * 64, "size_bytes": FRAME_LEN, "filename": "../escape.e6r1"},
        {"frame_id": "short-sha", "asset_id": None, "sha256": "abc", "size_bytes": FRAME_LEN, "filename": "short-sha.e6r1"},
        {"frame_id": "bad-size", "asset_id": None, "sha256": "b" * 64, "size_bytes": FRAME_LEN + 1, "filename": "bad-size.e6r1"},
        {"frame_id": "bad-name", "asset_id": None, "sha256": "c" * 64, "size_bytes": FRAME_LEN, "filename": "/etc/passwd"},
        "not-an-object",
        valid,
    ]
    full = report(files, total=32 * 1024 ** 3, free=20 * 1024 ** 3, limit=999)
    full["managed_bytes"] = 999999
    full["count"] = 99
    response = sync(world, full)
    assert response.status_code == 200, response.text

    body = get_storage(world, world.viewer)
    storage = body["storage"]
    assert storage["state"] == "ready" and storage["supported"] is True and storage["mounted"] is True
    assert storage["total_bytes"] == 32 * 1024 ** 3
    assert storage["free_bytes"] == 20 * 1024 ** 3
    assert storage["used_bytes"] == 12 * 1024 ** 3
    assert storage["managed_bytes"] == FRAME_LEN
    assert storage["library_limit"] == 128
    assert storage["card_name"] == "SD" and storage["card_type"] == "SDHC"
    assert storage["error_code"] is None and storage["reported_at"]
    assert len(body["items"]) == 1
    item = body["items"][0]
    assert item["frame_id"] == fid and item["asset_id"] == world.asset_a.id
    assert item["title"] == world.asset_a.title
    assert item["status"] == "stored" and item["size_bytes"] == FRAME_LEN
    assert item["sha256"] == sha
    assert item["preview_url"] is None and item["stored_at"] is not None
    state = world.db.get(DeviceCardState, world.device.id)
    assert state.last_reconciled_at is not None and state.reported_count == 1


def test_report_caps_library_entries_at_128(world):
    files = [
        {
            "frame_id": f"cap-{i:03d}",
            "asset_id": None,
            "sha256": hashlib.sha256(f"cap-{i}".encode()).hexdigest(),
            "size_bytes": FRAME_LEN,
            "filename": f"cap-{i:03d}.e6r1",
        }
        for i in range(130)
    ]
    response = sync(world, report(files))
    assert response.status_code == 200, response.text
    body = get_storage(world, world.owner)
    assert len(body["items"]) == 128
    assert body["storage"]["managed_bytes"] == 128 * FRAME_LEN
    assert body["storage"]["state"] == "ready"
    assert body["storage"]["library_limit"] == 128
    assert world.db.scalar(select(func.count()).select_from(DeviceCardFile)) == 128


def test_mount_failure_preserves_stored_then_mounted_empty_report_marks_missing(world):
    row = add_card_file(world, status="stored", asset=world.asset_a)
    first = sync(world, report([entry_for(row)]))
    assert first.status_code == 200
    assert get_storage(world)["storage"]["state"] == "ready"

    unmounted = sync(world, report(mounted=False, error="SD_UNAVAILABLE"))
    assert unmounted.status_code == 200
    body = get_storage(world)
    assert body["storage"]["state"] == "unmounted"
    assert body["storage"]["mounted"] is False
    assert body["storage"]["total_bytes"] is None and body["storage"]["free_bytes"] is None
    assert body["storage"]["used_bytes"] is None
    assert body["storage"]["managed_bytes"] == 0
    assert body["storage"]["error_code"] == "SD_UNAVAILABLE"
    assert body["items"][0]["status"] == "stored", "mount failure must not mark stored files missing"

    empty = sync(world, report([]))
    assert empty.status_code == 200
    body = get_storage(world)
    assert body["storage"]["state"] == "ready" and body["storage"]["error_code"] is None
    assert body["items"][0]["status"] == "missing"
    assert body["items"][0]["error_code"] == "CARD_FILE_MISSING"


def test_prefetch_is_target_library_gated_capped_at_four_and_retries_lost_acks(world):
    eligible = [add_card_file(world, status="queued") for _ in range(6)]
    stored = add_card_file(world, status="stored")
    failed = add_card_file(world, status="failed", error_code="SD_WRITE_FAILED")
    missing = add_card_file(world, status="missing", error_code="CARD_FILE_MISSING")
    deleting = add_card_file(world, status="deleting")
    # Present rows keep their statuses; missing is absent by design; the six
    # queued rows are deliberately absent from the card and remain deliverable.
    base_files = [entry_for(stored), entry_for(failed), entry_for(deleting)]

    first = sync(world, report(base_files))
    assert first.status_code == 200, first.text
    frames = first.json()["prefetch"]["frames"]
    assert len(frames) == 4
    assert {f["frame_id"] for f in frames} <= {r.frame_id for r in eligible}
    for desc in frames:
        assert desc["target"] == "library"
        assert desc["format"] == "E6R1" and desc["byte_size"] == FRAME_LEN
        assert desc["sha256"] and desc["url"] and desc["expires_at"]
        assert "target" in desc

    for row in eligible:
        world.db.refresh(row)
    assert sum(1 for r in eligible if r.status == "uploading") == 4
    assert sum(1 for r in eligible if r.status == "queued") == 2
    delivered = [r for r in eligible if r.status == "uploading"]
    assert all(r.attempts == 1 and r.offered_at is not None and r.error_code is None for r in delivered)
    for row in (stored, failed, missing, deleting):
        world.db.refresh(row)
    assert stored.status == "stored" and failed.status == "failed"
    assert deleting.status == "deleting" and missing.status == "missing"

    second = sync(world, report(base_files))
    assert second.status_code == 200
    frames2 = second.json()["prefetch"]["frames"]
    assert len(frames2) == 4
    assert all(f["target"] == "library" for f in frames2)
    for row in eligible:
        world.db.refresh(row)
    # Absent "uploading" rows return to queued at reconciliation.  The second
    # offer must prioritize the two photos that had never been attempted.
    assert sum(1 for r in eligible if r.status == "uploading") == 4
    assert sum(1 for r in eligible if r.status == "queued") == 2
    assert sorted(r.attempts for r in eligible) == [1, 1, 1, 1, 2, 2]
    # 4 first offers + 4 second offers (2 never-offered + 2 re-offered uploads).
    assert sum(r.attempts for r in eligible) == 8
    assert max(r.attempts for r in eligible) == 2

    no_storage = sync(world)  # old firmware / downgrade: no report, no library offer
    assert no_storage.status_code == 200
    assert no_storage.json()["prefetch"]["frames"] == []

    # A current mounted report resumes re-offering the uploading rows.
    resumed = sync(world, report(base_files))
    frames3 = resumed.json()["prefetch"]["frames"]
    assert len(frames3) == 4
    assert all(f["target"] == "library" for f in frames3)
    for row in eligible:
        world.db.refresh(row)
    assert {f["frame_id"] for f in frames3} == {r.frame_id for r in eligible if r.status == "uploading"}
    assert sum(r.attempts for r in eligible) == 12

    unmounted = sync(world, report(mounted=False))
    assert unmounted.json()["prefetch"]["frames"] == []
    unsupported = sync(world, report(supported=False))
    assert unsupported.json()["prefetch"]["frames"] == []
    assert get_storage(world)["storage"]["state"] == "error"


def test_ack_stored_failed_validation_retry_and_cross_device_isolation(world):
    first = add_card_file(world, status="queued")
    second = add_card_file(world, status="queued")
    offered = sync(world, report([]))
    assert offered.status_code == 200, offered.text
    frames = offered.json()["prefetch"]["frames"]
    assert {f["frame_id"] for f in frames} == {first.frame_id, second.frame_id}
    desc1 = next(f for f in frames if f["frame_id"] == first.frame_id)
    desc2 = next(f for f in frames if f["frame_id"] == second.frame_id)

    wrong_sha = {"kind": "card", "frame_id": first.frame_id, "asset_id": first.asset_id or "", "sha256": "0" * 64, "status": "stored"}
    assert device_ack(world, [wrong_sha]).status_code == 200
    world.db.refresh(first)
    assert first.status == "uploading"

    # Same frame_id on a different device token must not touch this device's file.
    other_token_ack = {"kind": "card", "frame_id": first.frame_id, "asset_id": first.asset_id or "", "sha256": first.sha256, "status": "failed", "error_code": "WRONG_DEVICE"}
    assert device_ack(world, [other_token_ack], token=world.token2).status_code == 200
    world.db.refresh(first)
    assert first.status == "uploading" and first.error_code is None

    failed_ack = {
        "kind": "card", "frame_id": second.frame_id, "asset_id": second.asset_id or "",
        "sha256": second.sha256, "status": "failed", "error_code": "SD_FULL_OR_IO",
    }
    stored_ack = {
        "kind": "card", "frame_id": first.frame_id, "asset_id": desc1["asset_id"] or "",
        "sha256": desc1["sha256"], "status": "stored",
    }
    ack_response = device_ack(world, [failed_ack, stored_ack])
    assert ack_response.status_code == 200
    assert ack_response.json()["processed"] == 2
    world.db.refresh(first)
    world.db.refresh(second)
    assert first.status == "stored" and first.stored_at is not None and first.error_code is None
    assert second.status == "failed" and second.error_code == "SD_FULL_OR_IO"
    assert second.stored_at is None

    body = get_storage(world, world.viewer)
    assert item_by_id(body, first.id)["status"] == "stored"
    assert item_by_id(body, second.id)["error_code"] == "SD_FULL_OR_IO"
    assert body["storage"]["pending_uploads"] == 0
    assert client(world, world.manager).post(f"/api/v1/devices/{world.device.id}/storage/files/{first.id}/retry").status_code == 409

    # Wallet/role: only manager/owner may retry.
    assert client(world, world.viewer).post(f"/api/v1/devices/{world.device.id}/storage/files/{second.id}/retry").status_code == 403
    assert client(world, world.sender).post(f"/api/v1/devices/{world.device.id}/storage/files/{second.id}/retry").status_code == 403
    retry = client(world, world.manager).post(f"/api/v1/devices/{world.device.id}/storage/files/{second.id}/retry")
    assert retry.status_code == 200, retry.text
    retried = retry.json()
    assert retried["status"] == "queued" and retried["error_code"] is None and retried["stored_at"] is None
    world.db.refresh(second)
    assert second.offered_at is not None and second.attempts == 1, "retry is not 'never offered'"
    assert client(world, world.manager).post(f"/api/v1/devices/{world.device.id}/storage/files/{second.id}/retry").status_code == 409

    again = sync(world, report([]))
    assert again.status_code == 200
    frames2 = again.json()["prefetch"]["frames"]
    assert len(frames2) == 1 and frames2[0]["frame_id"] == second.frame_id
    assert frames2[0]["target"] == "library"
    world.db.refresh(second)
    assert second.status == "uploading" and second.attempts == 2
    assert device_ack(world, [{
        "kind": "card", "frame_id": second.frame_id, "asset_id": second.asset_id or "",
        "sha256": second.sha256, "status": "stored",
    }]).status_code == 200
    world.db.refresh(second)
    assert second.status == "stored" and second.error_code is None and second.stored_at is not None
    # The final empty mounted inventory treated the earlier "stored" file as
    # missing, so it is legitimately retryable (not still stored).
    world.db.refresh(first)
    assert first.status == "missing"


def test_mounted_reconciliation_status_matrix(world):
    stored_present = add_card_file(world, status="stored")
    stored_absent = add_card_file(world, status="stored")
    uploading_present = add_card_file(world, status="uploading", offered_at=datetime.now(timezone.utc))
    uploading_absent = add_card_file(world, status="uploading", offered_at=datetime.now(timezone.utc))
    queued_absent = add_card_file(world, status="queued")
    deleting_present = add_card_file(world, status="deleting")
    deleting_absent = add_card_file(world, status="deleting")
    failed_present = add_card_file(world, status="failed", error_code="OLD_FAILURE")
    failed_absent = add_card_file(world, status="failed", error_code="OLD_FAILURE")
    missing_absent = add_card_file(world, status="missing", error_code="CARD_FILE_MISSING")
    missing_present = add_card_file(world, status="missing", error_code="CARD_FILE_MISSING")
    cancelled = add_card_file(world, status="cancelled")
    unknown_entry = {
        "frame_id": "previously-unknown-stored",
        "asset_id": None,
        "sha256": hashlib.sha256(b"unknown-card-file").hexdigest(),
        "size_bytes": FRAME_LEN,
        "filename": "previously-unknown-stored.e6r1",
    }
    present = [
        stored_present, uploading_present, deleting_present,
        failed_present, missing_present,
    ]
    # Cancelled card files are terminal and must not come back from a report.
    files = [entry_for(row) for row in present] + [entry_for(cancelled), unknown_entry]
    now = datetime.now(timezone.utc)
    ready = card_service.reconcile_storage_report(world.db, world.device, {"storage": report(files)}, now)
    assert ready is True
    world.db.commit()

    for row in (
        stored_present, stored_absent, uploading_present, uploading_absent,
        queued_absent, deleting_present, deleting_absent, failed_present,
        failed_absent, missing_absent, missing_present, cancelled,
    ):
        world.db.refresh(row)
    assert stored_present.status == "stored"
    assert stored_absent.status == "missing" and stored_absent.error_code == "CARD_FILE_MISSING"
    assert uploading_present.status == "stored" and uploading_present.stored_at is not None
    assert uploading_absent.status == "queued"
    assert queued_absent.status == "queued"
    assert deleting_present.status == "deleting"
    assert deleting_absent.status == "deleted"
    assert failed_present.status == "failed" and failed_present.error_code == "OLD_FAILURE"
    assert failed_absent.status == "failed" and failed_absent.error_code == "OLD_FAILURE"
    assert missing_absent.status == "missing"
    assert missing_present.status == "stored" and missing_present.error_code is None
    assert cancelled.status == "cancelled"
    unknown = world.db.scalar(select(DeviceCardFile).where(DeviceCardFile.frame_id == unknown_entry["frame_id"]))
    assert unknown is not None and unknown.status == "stored" and unknown.stored_at is not None

    body = get_storage(world)
    ids = {item["id"] for item in body["items"]}
    assert deleting_absent.id not in ids and cancelled.id not in ids
    assert unknown.id in ids
    assert body["storage"]["pending_deletions"] == 1
    assert body["storage"]["pending_uploads"] == 2  # queued_absent + uploading_absent
    # managed_bytes reflects what the mounted card reports (including a stale
    # entry the server had already cancelled locally); it is not a count of
    # visible UI rows.
    assert body["storage"]["managed_bytes"] == len(files) * FRAME_LEN


# --------------------------------------------------------------------------- HTTP upload/preview


def test_upload_real_e6_render_preview_rbac_duplicate_capacity_and_cross_device(world):
    ready = sync(world, report([], limit=128, free=FREE_SPACE))
    assert ready.status_code == 200
    device_url = f"/api/v1/devices/{world.device.id}/storage"

    assert client(world, world.viewer).post(f"{device_url}/files", json={"asset_id": world.asset_a.id}).status_code == 403
    assert client(world, world.sender).post(f"{device_url}/files", json={"asset_id": world.asset_a.id}).status_code == 403
    assert client(world, world.other).post(f"{device_url}/files", json={"asset_id": world.asset_a.id}).status_code == 404
    assert client(world, world.other).get(device_url).status_code == 404

    created = client(world, world.manager).post(f"{device_url}/files", json={"asset_id": world.asset_a.id})
    assert created.status_code == 201, created.text
    item = created.json()
    assert item["status"] == "queued" and item["asset_id"] == world.asset_a.id
    assert item["title"] == world.asset_a.title and item["size_bytes"] == FRAME_LEN
    assert len(item["sha256"]) == 64 and item["stored_at"] is None and item["error_code"] is None
    assert item["preview_url"] == f"{device_url}/files/{item['id']}/preview"

    row = world.db.get(DeviceCardFile, item["id"])
    frame = world.db.get(Frame, row.frame_id)
    obj = world.db.get(StorageObject, frame.object_id)
    assert row.created_by_user_id == world.manager.id and row.attempts == 0
    assert frame.media_id == world.asset_a.id and frame.byte_size == FRAME_LEN
    assert frame.sha256 == item["sha256"] and frame.sha256 == obj.sha256
    assert obj.size_bytes == FRAME_LEN
    frame_bytes = storage_service.read_object(world.db, obj)
    assert len(frame_bytes) == FRAME_LEN and frame_bytes[:4] == b"E6R1"
    assert len(hashlib.sha256(frame_bytes).hexdigest()) == 64
    usage = world.db.get(UserStorageUsage, world.manager.id)
    assert usage is not None and usage.total_bytes >= FRAME_LEN
    audit_row = world.db.scalar(select(AuditLog).where(AuditLog.action == "device.storage.upload"))
    assert audit_row is not None and audit_row.actor_user_id == world.manager.id

    listed = get_storage(world, world.viewer)
    assert listed["capabilities"]["manage"] is False
    assert item_by_id(listed, item["id"])["title"] == world.asset_a.title
    assert listed["storage"]["pending_uploads"] == 1

    preview = client(world, world.viewer).get(item["preview_url"])
    assert preview.status_code == 200, preview.text
    assert preview.headers["content-type"].split(";")[0] in ("image/webp", "image/png")
    assert preview.headers["cache-control"].startswith("private")
    image = Image.open(io.BytesIO(preview.content))
    assert image.width > 0 and image.height > 0
    assert preview.content[:4] in (b"RIFF", b"\x89PNG")
    # Same user owns device2, but the file belongs to device1 only.
    cross = client(world, world.owner).get(f"/api/v1/devices/{world.device2.id}/storage/files/{item['id']}/preview")
    assert cross.status_code == 404

    unknown = add_card_file(world, status="stored", frame=None, frame_id="unknown-no-frame", asset=None)
    assert client(world, world.owner).get(f"{device_url}/files/{unknown.id}/preview").status_code == 404

    duplicate = client(world, world.manager).post(f"{device_url}/files", json={"asset_id": world.asset_a.id})
    assert duplicate.status_code == 409 and duplicate.json()["error"]["code"] == "CARD_PHOTO_EXISTS"

    state = world.db.get(DeviceCardState, world.device.id)
    state.library_limit = 1
    world.db.commit()
    full = client(world, world.manager).post(f"{device_url}/files", json={"asset_id": world.asset_b.id})
    assert full.status_code == 409 and full.json()["error"]["code"] == "CARD_LIBRARY_FULL"

    state.library_limit = 128
    state.free_bytes = FRAME_LEN + 1024  # below the 1 MiB safety margin
    world.db.commit()
    no_space = client(world, world.manager).post(f"{device_url}/files", json={"asset_id": world.asset_b.id})
    assert no_space.status_code == 409 and no_space.json()["error"]["code"] == "CARD_NO_SPACE"
    # One upload is already queued and not yet reflected in free_bytes, so the
    # next one must reserve two frames plus the FAT safety margin.
    no_space_details = no_space.json()["error"]["details"]
    assert no_space_details["pending_uploads"] == 1
    assert no_space_details["required_bytes"] == 2 * FRAME_LEN + card_service.CARD_SPACE_SAFETY_MARGIN_BYTES


def test_sync_cache_is_invalidated_after_upload_and_delete(world):
    request_id = "cache-request-1"
    initial = sync(world, report([]), request_id=request_id)
    assert initial.status_code == 200
    assert initial.json()["prefetch"]["frames"] == []
    cached = world.db.scalar(
        select(DeviceSyncCache).where(
            DeviceSyncCache.device_id == world.device.id,
            DeviceSyncCache.request_id == request_id,
        )
    )
    assert cached is not None

    created = client(world, world.manager).post(
        f"/api/v1/devices/{world.device.id}/storage/files",
        json={"asset_id": world.asset_b.id},
    )
    assert created.status_code == 201, created.text
    file_id = created.json()["id"]
    assert world.db.scalar(
        select(DeviceSyncCache).where(
            DeviceSyncCache.device_id == world.device.id,
            DeviceSyncCache.request_id == request_id,
        )
    ) is None

    # Reusing the same request_id would have returned the cached empty prefetch
    # if upload had not invalidated it.  It must now offer the new card frame.
    after_upload = sync(world, report([]), request_id=request_id)
    assert after_upload.status_code == 200, after_upload.text
    frames = after_upload.json()["prefetch"]["frames"]
    assert len(frames) == 1 and frames[0]["target"] == "library"
    row = world.db.get(DeviceCardFile, file_id)
    assert frames[0]["frame_id"] == row.frame_id
    world.db.refresh(row)
    assert row.status == "uploading" and row.attempts == 1
    assert world.db.scalar(
        select(DeviceSyncCache).where(
            DeviceSyncCache.device_id == world.device.id,
            DeviceSyncCache.request_id == request_id,
        )
    ) is not None

    deleted = client(world, world.manager).delete(
        f"/api/v1/devices/{world.device.id}/storage/files/{file_id}"
    )
    assert deleted.status_code == 202, deleted.text
    assert deleted.json()["status"] == "deleting"
    assert world.db.scalar(
        select(DeviceSyncCache).where(
            DeviceSyncCache.device_id == world.device.id,
            DeviceSyncCache.request_id == request_id,
        )
    ) is None

    after_delete = sync(world, report([]), request_id=request_id)
    assert after_delete.status_code == 200, after_delete.text
    # Fresh response: the deleting frame is not offered again, while the delete
    # command is delivered.  (The mounted empty inventory also confirms deletion.)
    assert after_delete.json()["prefetch"]["frames"] == []
    assert any(c["type"] == "storage.delete" for c in after_delete.json()["commands"])
    world.db.refresh(row)
    assert row.status == "deleted"


# --------------------------------------------------------------------------- deletion / clear


def test_delete_command_ack_failure_retry_report_confirmation_and_local_cancel(world):
    file1 = add_card_file(world, status="stored", asset=world.asset_a)
    file2 = add_card_file(world, status="stored", asset=world.asset_b)
    assert sync(world, report([entry_for(file1), entry_for(file2)])).status_code == 200
    device_url = f"/api/v1/devices/{world.device.id}/storage"

    assert client(world, world.viewer).delete(f"{device_url}/files/{file1.id}").status_code == 403
    assert client(world, world.sender).delete(f"{device_url}/files/{file1.id}").status_code == 403
    first = client(world, world.manager).delete(f"{device_url}/files/{file1.id}")
    assert first.status_code == 202, first.text
    assert first.json()["status"] == "deleting"
    cmd1_id = first.json()["command_id"]
    world.db.refresh(file1)
    cmd1 = world.db.get(DeviceCommand, cmd1_id)
    assert cmd1 is not None and cmd1.type == "storage.delete"
    assert cmd1.payload == {"frame_id": file1.frame_id, "sha256": file1.sha256}
    assert cmd1.status == "queued" and cmd1.created_by_user_id == world.manager.id
    ttl = parse_dt(cmd1.expires_at) - parse_dt(cmd1.created_at)
    assert timedelta(hours=23, minutes=59) <= ttl <= timedelta(hours=24, minutes=1)
    assert cmd1.idempotency_key and len(cmd1.idempotency_key) <= 80

    again = client(world, world.manager).delete(f"{device_url}/files/{file1.id}")
    assert again.status_code == 202 and again.json()["command_id"] == cmd1.id
    assert world.db.scalar(select(func.count()).select_from(DeviceCommand).where(DeviceCommand.type == "storage.delete", DeviceCommand.device_id == world.device.id)) == 1

    second_del = client(world, world.manager).delete(f"{device_url}/files/{file2.id}")
    assert second_del.status_code == 202
    cmd2_id = second_del.json()["command_id"]

    delivered = sync(world, report([entry_for(file1), entry_for(file2)]))
    assert delivered.status_code == 200
    cmds = {c["id"]: c for c in delivered.json()["commands"]}
    assert cmd1_id in cmds and cmd2_id in cmds
    assert cmds[cmd1_id]["payload"] == {"frame_id": file1.frame_id, "sha256": file1.sha256}
    assert world.db.get(DeviceCommand, cmd1_id).status == "delivered"

    ack1 = device_ack(world, [{
        "kind": "command", "command_id": cmd1_id, "status": "ok", "result": {"deleted": True},
    }])
    assert ack1.status_code == 200
    world.db.refresh(cmd1)
    world.db.refresh(file1)
    assert cmd1.status == "done" and cmd1.result.get("deleted") is True
    assert file1.status == "deleting", "ok ack is not deletion confirmation until mounted report"
    # Report still contains file1: no failed ack -> remain deleting.
    still_there = sync(world, report([entry_for(file1), entry_for(file2)]))
    assert still_there.status_code == 200
    world.db.refresh(file1)
    assert file1.status == "deleting"

    # A "done" ack is not removal confirmation.  If the next report still has
    # the file, an explicit DELETE must issue a fresh command id; the firmware
    # deduplicates the old id and would otherwise never retry.
    done_retry = client(world, world.manager).delete(f"{device_url}/files/{file1.id}")
    assert done_retry.status_code == 202, done_retry.text
    cmd1b_id = done_retry.json()["command_id"]
    assert cmd1b_id != cmd1_id
    world.db.refresh(file1)
    assert file1.status == "deleting" and file1.error_code is None
    assert world.db.get(DeviceCommand, cmd1b_id).status == "queued"
    delivered_done_retry = sync(world, report([entry_for(file1), entry_for(file2)]))
    assert delivered_done_retry.status_code == 200
    assert any(c["id"] == cmd1b_id for c in delivered_done_retry.json()["commands"])
    assert device_ack(world, [{
        "kind": "command", "command_id": cmd1b_id, "status": "ok", "result": {"deleted": True},
    }]).status_code == 200

    ack2 = device_ack(world, [{
        "kind": "command", "command_id": cmd2_id, "status": "failed", "error_code": "SD_UNAVAILABLE",
    }])
    assert ack2.status_code == 200
    world.db.refresh(cmd2 := world.db.get(DeviceCommand, cmd2_id))
    world.db.refresh(file2)
    assert cmd2.status == "failed" and cmd2.error_code == "SD_UNAVAILABLE"
    assert file2.status == "deleting" and file2.error_code == "SD_UNAVAILABLE"
    body = get_storage(world, world.manager)
    assert body["capabilities"]["manage"] is True
    assert item_by_id(body, file2.id)["error_code"] == "SD_UNAVAILABLE"
    # The failed-ack row is explicitly actionable, not an in-flight deletion.
    assert body["storage"]["pending_deletions"] == 1

    # A failed ack can be retried; this must be a fresh command id because the
    # firmware deduplicates by command id.
    retried = client(world, world.manager).delete(f"{device_url}/files/{file2.id}")
    assert retried.status_code == 202
    cmd2b_id = retried.json()["command_id"]
    assert cmd2b_id != cmd2_id
    world.db.refresh(file2)
    assert file2.status == "deleting" and file2.error_code is None
    cmd2b = world.db.get(DeviceCommand, cmd2b_id)
    assert cmd2b.status == "queued" and cmd2b.type == "storage.delete"
    assert world.db.get(DeviceCommand, cmd2_id).status == "failed"

    # Local cancellation for a queued, never-offered row: no card command.
    local = add_card_file(world, status="queued")
    local_del = client(world, world.manager).delete(f"{device_url}/files/{local.id}")
    assert local_del.status_code == 202 and local_del.json()["status"] == "cancelled"
    assert local_del.json()["command_id"] is None
    # cmd1, cmd1b (fresh retry after a done ack), cmd2 (failed) and cmd2b
    # (fresh retry) exist; cancelling the local queued row creates no command.
    assert world.db.scalar(select(func.count()).select_from(DeviceCommand).where(DeviceCommand.type == "storage.delete", DeviceCommand.device_id == world.device.id)) == 4
    assert all(i["id"] != local.id for i in get_storage(world)["items"])

    delivered2 = sync(world, report([entry_for(file1), entry_for(file2), entry_for(local)]))
    assert delivered2.status_code == 200
    assert any(c["id"] == cmd2b_id for c in delivered2.json()["commands"])
    assert device_ack(world, [{
        "kind": "command", "command_id": cmd2b_id, "status": "ok", "result": {"deleted": True},
    }]).status_code == 200

    # An empty mounted inventory is now authoritative for both deletions.
    # The cancelled local row is terminal and must not be revived by the report.
    confirmed = sync(world, report([]))
    assert confirmed.status_code == 200
    for row in (file1, file2, local):
        world.db.refresh(row)
        assert row.status in ("deleted", "cancelled")
    assert file1.status == "deleted" and file2.status == "deleted"
    final_body = get_storage(world)
    assert final_body["items"] == []
    assert final_body["storage"]["pending_deletions"] == 0


def test_clear_cancels_queued_ack_failure_retry_and_report_confirmation(world):
    queued = add_card_file(world, status="queued")
    uploading = add_card_file(world, status="uploading", offered_at=datetime.now(timezone.utc))
    stored = add_card_file(world, status="stored")
    failed = add_card_file(world, status="failed", error_code="SD_FULL_OR_IO")
    missing = add_card_file(world, status="missing", error_code="CARD_FILE_MISSING")
    already_deleting = add_card_file(world, status="deleting")
    set_ready_state(world)
    world.db.commit()
    device_url = f"/api/v1/devices/{world.device.id}/storage"
    assert client(world, world.viewer).post(f"{device_url}/clear").status_code == 403

    cleared = client(world, world.manager).post(f"{device_url}/clear")
    assert cleared.status_code == 202, cleared.text
    assert cleared.json() == {"accepted": True, "queued": 5}
    world.db.refresh(queued)
    assert queued.status == "cancelled"
    for row in (uploading, stored, failed, missing, already_deleting):
        world.db.refresh(row)
        assert row.status == "deleting"
    clear_cmd = world.db.scalar(
        select(DeviceCommand).where(
            DeviceCommand.device_id == world.device.id,
            DeviceCommand.type == "storage.clear",
        ).order_by(DeviceCommand.created_at.desc())
    )
    assert clear_cmd is not None and clear_cmd.payload == {} and clear_cmd.status == "queued"
    first_cmd_id = clear_cmd.id
    assert all(world.db.get(DeviceCardFile, row.id).command_id == first_cmd_id for row in (uploading, stored, failed, missing, already_deleting))

    repeated = client(world, world.manager).post(f"{device_url}/clear", json={"confirm": True})
    assert repeated.status_code == 202 and repeated.json() == {"accepted": True, "queued": 5}
    assert world.db.scalar(select(func.count()).select_from(DeviceCommand).where(DeviceCommand.type == "storage.clear", DeviceCommand.device_id == world.device.id)) == 1
    assert client(world, world.manager).post(f"{device_url}/clear", json={"confirm": False}).status_code == 422

    failed_ack = device_ack(world, [{
        "kind": "command", "command_id": first_cmd_id, "status": "failed", "error_code": "SD_UNAVAILABLE",
    }])
    assert failed_ack.status_code == 200
    world.db.refresh(world.db.get(DeviceCommand, first_cmd_id))
    assert world.db.get(DeviceCommand, first_cmd_id).status == "failed"
    for row in (uploading, stored, failed, missing, already_deleting):
        world.db.refresh(row)
        assert row.status == "deleting" and row.error_code == "SD_UNAVAILABLE"

    retry = client(world, world.manager).post(f"{device_url}/clear")
    assert retry.status_code == 202 and retry.json() == {"accepted": True, "queued": 5}
    clear_cmd2 = world.db.scalar(
        select(DeviceCommand).where(
            DeviceCommand.device_id == world.device.id,
            DeviceCommand.type == "storage.clear",
        ).order_by(DeviceCommand.created_at.desc())
    )
    assert clear_cmd2.id != first_cmd_id and clear_cmd2.status == "queued"
    for row in (uploading, stored, failed, missing, already_deleting):
        world.db.refresh(row)
        assert row.error_code is None and row.command_id == clear_cmd2.id

    ok_ack = device_ack(world, [{
        "kind": "command", "command_id": clear_cmd2.id, "status": "ok", "result": {"removed": 5},
    }])
    assert ok_ack.status_code == 200
    world.db.refresh(clear_cmd2)
    assert clear_cmd2.status == "done" and clear_cmd2.result.get("removed") == 5
    # Ack success alone does not delete server rows.
    assert all(world.db.get(DeviceCardFile, row.id).status == "deleting" for row in (uploading, stored, failed, missing, already_deleting))

    # First mounted inventory still reports one file -> exactly that one waits;
    # all absent deleting rows are confirmed deleted.  Cancelled queued is hidden.
    present_one = sync(world, report([entry_for(stored)]))
    assert present_one.status_code == 200
    world.db.refresh(stored)
    assert stored.status == "deleting"
    for row in (uploading, failed, missing, already_deleting):
        world.db.refresh(row)
        assert row.status == "deleted"
    world.db.refresh(queued)
    assert queued.status == "cancelled"

    # The first clear is done but the mounted report still shows the stored
    # file.  A new explicit clear must not reuse that done command id.
    done_retry = client(world, world.manager).post(f"{device_url}/clear")
    assert done_retry.status_code == 202, done_retry.text
    assert done_retry.json() == {"accepted": True, "queued": 1}
    clear_cmd3 = world.db.scalar(
        select(DeviceCommand).where(
            DeviceCommand.device_id == world.device.id,
            DeviceCommand.type == "storage.clear",
        ).order_by(DeviceCommand.created_at.desc())
    )
    assert clear_cmd3.id != clear_cmd2.id and clear_cmd3.status == "queued"
    world.db.refresh(stored)
    assert stored.status == "deleting" and stored.command_id == clear_cmd3.id
    delivered3 = sync(world, report([entry_for(stored)]))
    assert delivered3.status_code == 200
    assert any(c["id"] == clear_cmd3.id for c in delivered3.json()["commands"])
    assert device_ack(world, [{
        "kind": "command", "command_id": clear_cmd3.id, "status": "ok", "result": {"removed": 1},
    }]).status_code == 200
    world.db.refresh(clear_cmd3)
    assert clear_cmd3.status == "done"

    # Final empty mounted inventory confirms the last file.
    final = sync(world, report([]))
    assert final.status_code == 200
    world.db.refresh(stored)
    assert stored.status == "deleted"
    body = get_storage(world)
    assert body["items"] == [] and body["storage"]["pending_deletions"] == 0


def test_explicit_unsupported_upload_is_rejected_and_does_not_leak_on_report(world):
    unsupported = sync(world, report(supported=False))
    assert unsupported.status_code == 200
    body = get_storage(world)
    assert body["storage"]["supported"] is False
    assert body["storage"]["state"] == "error"
    assert body["storage"]["error_code"] == "CARD_UNSUPPORTED"
    rejected = client(world, world.manager).post(
        f"/api/v1/devices/{world.device.id}/storage/files",
        json={"asset_id": world.asset_a.id},
    )
    assert rejected.status_code == 409 and rejected.json()["error"]["code"] == "CARD_UNSUPPORTED"
    assert world.db.scalar(select(func.count()).select_from(DeviceCardFile)) == 0


def test_expired_delete_command_surfaces_error_and_retry_gets_fresh_id(world):
    row = add_card_file(world, status="stored", asset=world.asset_a)
    assert sync(world, report([entry_for(row)])).status_code == 200
    device_url = f"/api/v1/devices/{world.device.id}/storage"
    first = client(world, world.manager).delete(f"{device_url}/files/{row.id}")
    assert first.status_code == 202
    old_id = first.json()["command_id"]
    old_cmd = world.db.get(DeviceCommand, old_id)
    old_cmd.expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
    world.db.commit()
    assert get_storage(world)["storage"]["pending_deletions"] == 1

    after_expiry = sync(world, report([entry_for(row)]))
    assert after_expiry.status_code == 200
    assert all(c["id"] != old_id for c in after_expiry.json()["commands"])
    world.db.refresh(old_cmd)
    world.db.refresh(row)
    assert old_cmd.status == "expired" and old_cmd.error_code == "COMMAND_EXPIRED"
    assert row.status == "deleting" and row.error_code == "COMMAND_EXPIRED"
    waiter = get_storage(world)
    assert waiter["storage"]["pending_deletions"] == 0
    assert item_by_id(waiter, row.id)["error_code"] == "COMMAND_EXPIRED"

    retried = client(world, world.manager).delete(f"{device_url}/files/{row.id}")
    assert retried.status_code == 202
    new_id = retried.json()["command_id"]
    assert new_id != old_id
    world.db.refresh(row)
    assert row.status == "deleting" and row.error_code is None and row.command_id == new_id
    assert world.db.get(DeviceCommand, new_id).status == "queued"
    delivered = sync(world, report([entry_for(row)]))
    assert any(c["id"] == new_id for c in delivered.json()["commands"])
    assert all(c["id"] != old_id for c in delivered.json()["commands"])
    assert device_ack(world, [{
        "kind": "command", "command_id": new_id, "status": "ok", "result": {"deleted": True},
    }]).status_code == 200
    confirmed = sync(world, report([]))
    assert confirmed.status_code == 200
    world.db.refresh(row)
    assert row.status == "deleted"


def test_clear_only_locally_cancels_never_offered_and_reissues_expired_command(world):
    never_offered = add_card_file(world, status="queued")
    previously_offered = add_card_file(
        world, status="queued", offered_at=datetime.now(timezone.utc), attempts=1
    )
    stored = add_card_file(world, status="stored")
    set_ready_state(world)
    world.db.commit()
    device_url = f"/api/v1/devices/{world.device.id}/storage"

    first = client(world, world.manager).post(f"{device_url}/clear")
    assert first.status_code == 202 and first.json() == {"accepted": True, "queued": 2}
    world.db.refresh(never_offered)
    world.db.refresh(previously_offered)
    world.db.refresh(stored)
    assert never_offered.status == "cancelled"
    assert previously_offered.status == "deleting"
    assert stored.status == "deleting"
    old_cmd = world.db.scalar(
        select(DeviceCommand).where(
            DeviceCommand.device_id == world.device.id,
            DeviceCommand.type == "storage.clear",
        )
    )
    assert old_cmd is not None and previously_offered.command_id == old_cmd.id
    old_id = old_cmd.id
    old_cmd.expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
    world.db.commit()

    second = client(world, world.manager).post(f"{device_url}/clear")
    assert second.status_code == 202 and second.json() == {"accepted": True, "queued": 2}
    world.db.refresh(previously_offered)
    world.db.refresh(stored)
    assert stored.command_id != old_id
    new_cmd = world.db.get(DeviceCommand, stored.command_id)
    assert new_cmd is not None and new_cmd.type == "storage.clear" and new_cmd.status == "queued"
    assert previously_offered.command_id == new_cmd.id and previously_offered.error_code is None
    assert stored.command_id == new_cmd.id and stored.error_code is None

    delivered = sync(world, report([entry_for(stored)]))
    assert delivered.status_code == 200, delivered.text
    ids = {c["id"] for c in delivered.json()["commands"]}
    assert new_cmd.id in ids and old_id not in ids
    world.db.refresh(old_cmd)
    world.db.refresh(previously_offered)
    assert old_cmd.status == "expired"
    assert previously_offered.status == "deleted", "absent deleting row is confirmed removed"
    world.db.refresh(stored)
    assert stored.status == "deleting"


def test_foreign_frame_in_report_is_unknown_and_never_leaks_title_or_preview(world):
    secret_asset = _fake_asset(world.db, world.other, "SECRET-OTHER-TENANT")
    world.db.commit()
    foreign_frame = make_frame(
        world,
        media=secret_asset,
        owner=world.other,
        object_id=world.asset_a.original_object_id,
        sha=hashlib.sha256(b"foreign-frame-content").hexdigest(),
    )
    world.db.commit()
    entry = {
        "frame_id": foreign_frame.id,
        "asset_id": secret_asset.id,
        "sha256": foreign_frame.sha256,
        "size_bytes": FRAME_LEN,
        "filename": f"{foreign_frame.id}.e6r1",
    }
    response = sync(world, report([entry]))
    assert response.status_code == 200, response.text
    body = get_storage(world, world.owner)
    assert len(body["items"]) == 1
    item = body["items"][0]
    assert item["status"] == "stored"
    assert item["asset_id"] is None
    assert item["preview_url"] is None
    assert "SECRET-OTHER-TENANT" not in item["title"]
    preview = client(world, world.owner).get(
        f"/api/v1/devices/{world.device.id}/storage/files/{item['id']}/preview"
    )
    assert preview.status_code == 404


def test_storage_library_playback_picks_only_matching_mount_orientation(world):
    cfg = world.db.get(DeviceConfig, world.device.id)
    cfg.settings = {
        **cfg.settings,
        "display": {
            **cfg.settings["display"],
            "orientation_deg": "auto",
            "mount_orientation": "portrait",
            "mixed_orientation": "filter",
        },
        "playback": {**cfg.settings["playback"], "source": "storage_library"},
    }
    landscape = make_frame(world, media=world.asset_a)
    landscape.orientation_deg = 0
    portrait = make_frame(world, media=world.asset_b)
    portrait.orientation_deg = 90
    add_card_file(world, status="stored", frame=landscape, asset=world.asset_a)
    add_card_file(world, status="stored", frame=portrait, asset=world.asset_b)
    world.db.commit()

    response = sync(world)
    assert response.status_code == 200, response.text
    display = response.json()["display"]
    assert display["reason"] == "storage_library"
    assert display["frame"]["frame_id"] == portrait.id
    assert display["frame"]["template"] == "pure_canvas_v1"
    # The plan reuses the card frame: no render job and no HTTPS upload.
    assert display["render_job"] is None
    state = world.db.get(DeviceState, world.device.id)
    assert state.current_source == "storage_library"

    queue = client(world, world.owner).get(f"/api/v1/devices/{world.device.id}/queue")
    assert queue.status_code == 200
    assert queue.json()["playback"]["source"] == "storage_library"

    # A routine poll after the card frame is applied must not advance the
    # slideshow on every sync; it waits for the configured refresh window.
    first_plan = world.db.get(DisplayPlan, state.current_plan_id)
    first_plan.status = "applied"
    first_plan.acked_at = datetime.now(timezone.utc)
    state.current_frame_id = portrait.id
    state.current_source = "storage_library"
    state.last_refresh_at = datetime.now(timezone.utc)
    world.db.commit()
    second = sync(world)
    assert second.status_code == 200, second.text
    assert second.json()["display"]["reason"] == "waiting"
    assert state.current_plan_id is not None


def test_saving_a_photo_preset_replans_the_current_frame(world):
    state = world.db.get(DeviceState, world.device.id)
    cfg = world.db.get(DeviceConfig, world.device.id).settings
    now = datetime.now(timezone.utc)
    first = device_sync._make_plan(
        world.db, world.device, state, world.asset_a, cfg, now,
        "first_sync", "library", play_audio=False,
    )
    assert first is not None
    state.current_plan_id = first.id
    state.current_asset_id = world.asset_a.id
    state.current_frame_id = first.frame_id
    first.status = "applied"
    recipe = normalize_recipe({
        "orientation_deg": 0,
        "template_params": {"fit_mode": "cover", "matte_color": "paper"},
        "edit": {"brightness": 24, "contrast": 8},
        "dither": "atkinson", "strength": 0.82,
        "palette_id": "e6_paper", "auto_enhance": False,
    })
    world.db.add(PhotoPreset(
        asset_id=world.asset_a.id, name="新预设", note="", recipe=recipe,
        version=1, updated_by_user_id=world.owner.id,
    ))
    world.db.flush()
    results = device_sync.enqueue_photo_preset_refresh(world.db, world.asset_a, now=now)
    world.db.commit()
    assert len(results) == 1 and results[0]["queued"] is True
    refreshed = world.db.get(DisplayPlan, results[0]["plan_id"])
    assert refreshed.reason == "preset_refresh"
    assert refreshed.asset_id == world.asset_a.id
    assert refreshed.frame_id != first.frame_id
    assert state.current_plan_id == refreshed.id
