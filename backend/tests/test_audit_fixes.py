"""Regression tests for 2027-01-02 full-stack audit fixes."""
from __future__ import annotations

import asyncio
import hashlib
import io
import json
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine, func, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.config import settings
from app.db import Base, get_db
from app.deps import Actor, get_current_actor
from app.errors import install_error_handlers
from app.models import (
    Album,
    AlbumItem,
    Device,
    DeviceAlbum,
    DeviceAlert,
    DeviceCardFile,
    DeviceCollaborator,
    DeviceConfig,
    DeviceShareLink,
    DeviceState,
    DisplayPlan,
    Frame,
    MediaAsset,
    StorageBackend,
    StorageObject,
    TakeoverEvent,
    User,
    VoiceClip,
    WebhookDelivery,
    WebhookEndpoint,
    utcnow,
)
from app.routers import admin as admin_router
from app.routers import ai as ai_router
from app.routers import albums as albums_router
from app.routers import device_protocol, devices, integrations, media, public, studio
from app.security import encrypt_secret, hash_token
from app.services import device_sync, intelligence, storage as storage_service
from app.services.schedule import compute_next_sync
from app.services.settings import default_device_settings, ensure_default_system_settings
from app.ws_hub import DeviceHub, hub


@compiles(JSONB, "sqlite")
def _compile_jsonb_for_sqlite(element, compiler, **kw):  # pragma: no cover
    return "JSON"


def _png_bytes(color=(180, 90, 60), size=(320, 240)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture()
def env(tmp_path: Path, monkeypatch):
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )
    Base.metadata.create_all(engine)
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(settings, "data_dir", str(data_dir))
    monkeypatch.setattr(
        storage_service.os,
        "statvfs",
        lambda _path: SimpleNamespace(f_bavail=10**9, f_frsize=4096),
        raising=False,
    )

    db = Session(engine, autoflush=False, expire_on_commit=False)
    ensure_default_system_settings(db)
    db.add(
        StorageBackend(
            id="local",
            name="local-test",
            kind="local",
            config={"root": str(data_dir / "objects")},
            is_active=True,
        )
    )
    db.commit()

    current = {"actor": None}
    app = FastAPI()
    install_error_handlers(app)
    for r in (
        admin_router.router,
        public.router,
        albums_router.router,
        media.router,
        studio.router,
        integrations.router,
        ai_router.router,
        device_protocol.router,
        devices.router,
    ):
        app.include_router(r)

    def _override_db():
        yield db

    def _override_actor():
        return current["actor"]

    app.dependency_overrides[get_db] = _override_db
    app.dependency_overrides[get_current_actor] = _override_actor

    client = TestClient(app)

    def set_user(user: User):
        current["actor"] = Actor(user=user, kind="session")

    try:
        yield SimpleNamespace(db=db, client=client, set_user=set_user, data_dir=data_dir, monkeypatch=monkeypatch)
    finally:
        db.close()
        engine.dispose()


def _make_user(db: Session, email: str, role: str = "user") -> User:
    u = User(email=email, password_hash="x", display_name=email.split("@")[0], role=role)
    db.add(u)
    db.flush()
    return u


def _make_device(db: Session, owner: User, name: str = "Frame", token: str | None = None) -> tuple[Device, DeviceConfig, DeviceState]:
    dev = Device(
        owner_user_id=owner.id,
        created_by_user_id=owner.id,
        name=name,
        hardware_id="hw-" + uuid.uuid4().hex[:12],
        firmware_version="2.6.1-cloud.8",
        status="active",
        device_token_hash=hash_token(token) if token else None,
    )
    db.add(dev)
    db.flush()
    cfg_dict = default_device_settings(db)
    cfg_dict["display"]["widgets"]["weather"]["enabled"] = False
    cfg_dict["display"]["widgets"]["indoor"]["enabled"] = False
    cfg = DeviceConfig(device_id=dev.id, version=1, schema_version=1, settings=cfg_dict)
    st = DeviceState(device_id=dev.id, connection_state="online", power_source="battery", battery_percent=80)
    db.add_all([cfg, st])
    db.flush()
    return dev, cfg, st


def test_admin_usage_uses_ws_hub_online_and_sql_aggregates(env):
    db = env.db
    admin = _make_user(db, "admin@example.com", role="super_admin")
    member = _make_user(db, "member@example.com", role="user")
    dev_http_only, _, st1 = _make_device(db, admin, "HTTP Only")
    dev_ws_live, _, st2 = _make_device(db, member, "WS Live")
    st1.last_seen_at = utcnow()
    st2.last_seen_at = utcnow() - timedelta(hours=2)
    backend = storage_service.ensure_local_backend(db)
    db.add(StorageObject(backend_id=backend.id, object_key="a.bin", category="frame", content_type="application/octet-stream", size_bytes=1234, sha256="0" * 64, state="active"))
    db.add(StorageObject(backend_id=backend.id, object_key="b.bin", category="frame", content_type="application/octet-stream", size_bytes=5678, sha256="1" * 64, state="deleted"))
    db.add(MediaAsset(owner_user_id=member.id, created_by_user_id=member.id, original_object_id=uuid.uuid4().hex, original_filename="a.png", mime_original="image/png", original_bytes=100, sha256_original="2" * 64, media_type="image", status="active", title="active-photo"))
    db.add(MediaAsset(owner_user_id=member.id, created_by_user_id=member.id, original_object_id=uuid.uuid4().hex, original_filename="b.png", mime_original="image/png", original_bytes=200, sha256_original="3" * 64, media_type="image", status="trashed", title="trashed-photo"))
    db.add(MediaAsset(owner_user_id=member.id, created_by_user_id=member.id, original_object_id=uuid.uuid4().hex, original_filename="c.png", mime_original="image/png", original_bytes=999, sha256_original="6" * 64, media_type="image", status="purged", title="purged-photo"))
    db.commit()

    hub.connections.pop(dev_http_only.id, None)
    hub.connections[dev_ws_live.id] = object()
    hub.last_activity[dev_ws_live.id] = time.monotonic()
    try:
        env.set_user(admin)
        resp = env.client.get("/api/v1/admin/usage")
        assert resp.status_code == 200
        body = resp.json()
        assert body["devices"]["total"] == 2
        assert body["devices"]["online"] == 1
        assert body["media"]["assets"] == 2
        assert body["media"]["images"] == 2
        assert body["media"]["total_bytes"] == 300
        assert body["storage"]["used_bytes"] == 1234
        assert body["storage"]["by_category"]["frame"] == 1234
        assert body["users"]["total"] == 2
        assert body["users"]["admins"] == 1
    finally:
        hub.connections.pop(dev_ws_live.id, None)
        hub.last_activity.pop(dev_ws_live.id, None)


def test_admin_tls_info_uses_cryptography_x509(tmp_path: Path, monkeypatch):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = datetime.now(timezone.utc)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "198.51.100.10")])
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=5))
        .sign(key, hashes.SHA256())
    )
    pem_path = tmp_path / "cert.pem"
    pem_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    monkeypatch.setattr(settings, "tls_cert_path", str(pem_path))

    info = admin_router._tls_info()
    assert info["configured"] is True
    assert info["readable"] is True
    assert info["not_after"] is not None
    assert 4.0 <= info["days_remaining"] <= 6.0


def test_public_showcase_persists_use_count_and_enforces_max_uses(env):
    db = env.db
    owner = _make_user(db, "owner@example.com")
    dev, _, _ = _make_device(db, owner)
    raw_token = "pp_pub_" + uuid.uuid4().hex
    link = DeviceShareLink(
        device_id=dev.id,
        created_by_user_id=owner.id,
        mode="d",
        token_hash=hash_token(raw_token),
        label="one-shot",
        max_uses=1,
        enabled=True,
    )
    db.add(link)
    db.commit()

    r1 = env.client.get(f"/api/v1/public/d/{raw_token}")
    assert r1.status_code == 200
    db.refresh(link)
    assert link.use_count == 1
    assert link.last_used_at is not None

    r2 = env.client.get(f"/api/v1/public/d/{raw_token}")
    assert r2.status_code == 410


def test_upload_with_invalid_album_writes_no_orphan_files(env):
    db = env.db
    owner = _make_user(db, "owner@example.com")
    db.commit()
    env.set_user(owner)

    files_before = list(env.data_dir.rglob("*"))
    resp = env.client.post(
        "/api/v1/media",
        files={"file": ("test.png", _png_bytes(), "image/png")},
        data={"album_id": "nonexistent-album-id"},
    )
    assert resp.status_code == 404
    assert db.scalar(select(func.count()).select_from(StorageObject)) == 0
    files_after = [p for p in env.data_dir.rglob("*") if p.is_file()]
    assert len(files_after) == len([p for p in files_before if p.is_file()])


def test_delete_frame_blocked_while_in_device_card_library(env):
    db = env.db
    owner = _make_user(db, "owner@example.com")
    dev, _, _ = _make_device(db, owner)
    backend = storage_service.ensure_local_backend(db)
    obj = StorageObject(backend_id=backend.id, object_key="f.e6r1", category="frame", content_type="application/octet-stream", size_bytes=192032, sha256="a" * 64, state="active")
    db.add(obj)
    db.flush()
    frame = Frame(
        owner_user_id=owner.id,
        template="pure_canvas_v1",
        dither="spectral_fan",
        object_id=obj.id,
        sha256="a" * 64,
        byte_size=192032,
    )
    db.add(frame)
    db.flush()
    card_row = DeviceCardFile(device_id=dev.id, frame_id=frame.id, sha256=frame.sha256, status="stored")
    db.add(card_row)
    db.commit()

    env.set_user(owner)
    r_blocked = env.client.delete(f"/api/v1/frames/{frame.id}")
    assert r_blocked.status_code == 409
    assert r_blocked.json()["error"]["code"] == "FRAME_IN_CARD_LIBRARY"

    card_row.status = "deleted"
    db.commit()
    r_ok = env.client.delete(f"/api/v1/frames/{frame.id}")
    assert r_ok.status_code == 200


def test_webhook_repeated_invalid_request_does_not_500(env):
    db = env.db
    owner = _make_user(db, "owner@example.com")
    raw_token = "ppwh_" + uuid.uuid4().hex
    ep = WebhookEndpoint(
        user_id=owner.id,
        name="hook",
        prefix=raw_token[:10],
        token_hash=hash_token(raw_token),
        secret_encrypted=encrypt_secret("topsecret"),
        enabled=True,
    )
    db.add(ep)
    db.commit()

    headers = {"X-PhotoPainter-Timestamp": "not-an-int", "X-PhotoPainter-Signature": "sha256=deadbeef"}
    r1 = env.client.post(f"/api/v1/webhooks/{raw_token}", json={"message": "hi"}, headers=headers)
    r2 = env.client.post(f"/api/v1/webhooks/{raw_token}", json={"message": "hi"}, headers=headers)
    assert r1.status_code == 401
    assert r2.status_code == 401


def test_ai_tts_validates_and_links_asset_id(env):
    db = env.db
    owner = _make_user(db, "owner@example.com")
    other = _make_user(db, "other@example.com")
    own_asset = MediaAsset(owner_user_id=owner.id, created_by_user_id=owner.id, original_object_id=uuid.uuid4().hex, original_filename="mine.png", mime_original="image/png", original_bytes=100, sha256_original="4" * 64, media_type="image", status="active", title="mine")
    other_asset = MediaAsset(owner_user_id=other.id, created_by_user_id=other.id, original_object_id=uuid.uuid4().hex, original_filename="theirs.png", mime_original="image/png", original_bytes=100, sha256_original="5" * 64, media_type="image", status="active", title="theirs")
    db.add_all([own_asset, other_asset])
    db.commit()

    env.monkeypatch.setattr(intelligence, "tts_available", lambda _db: True)
    env.monkeypatch.setattr(
        intelligence,
        "synthesize_speech",
        lambda _db, text: {"audio": b"OggS" + b"\x00" * 64, "ext": "ogg", "content_type": "audio/ogg", "provider": "test-tts"},
    )
    from app.services import media as media_service
    env.monkeypatch.setattr(
        media_service,
        "transcode_ogg_opus",
        lambda raw, suffix=".bin", max_seconds=60: (raw, 1200),
    )

    env.set_user(owner)
    r_bad = env.client.post("/api/v1/ai/tts", json={"text": "hello", "asset_id": other_asset.id})
    assert r_bad.status_code == 404

    r_ok = env.client.post("/api/v1/ai/tts", json={"text": "hello", "asset_id": own_asset.id})
    assert r_ok.status_code == 201
    clip_id = r_ok.json()["voice_clip_id"]
    assert r_ok.json()["asset_id"] == own_asset.id
    clip = db.get(VoiceClip, clip_id)
    assert clip is not None
    assert clip.asset_id == own_asset.id


def test_device_ack_recomputes_next_sync_out_of_action_pending(env):
    db = env.db
    owner = _make_user(db, "owner@example.com")
    token = "ppd_" + uuid.uuid4().hex
    dev, cfg, st = _make_device(db, owner, token=token)
    cfg.settings["dnd"]["enabled"] = False
    cfg.settings["delivery"]["sleep_poll_minutes"] = 0
    cfg.settings["refresh"]["battery"] = {"mode": "interval", "interval_minutes": 180}
    from sqlalchemy.orm.attributes import flag_modified
    flag_modified(cfg, "settings")
    plan = DisplayPlan(device_id=dev.id, action="show", reason="first_sync", status="delivered")
    db.add(plan)
    db.flush()
    st.current_plan_id = plan.id
    st.next_sync_at = utcnow() + timedelta(seconds=5)
    st.next_sync_reason = "action_pending"
    db.commit()

    resp = env.client.post(
        "/device/v1/ack",
        headers={"Authorization": f"Bearer {token}"},
        json={"protocol": 1, "acks": [{"kind": "plan", "plan_id": plan.id, "status": "applied", "refresh_ms": 47000}]},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["next_sync_reason"] == "scheduled_refresh"
    next_dt = datetime.fromisoformat(body["next_sync_at"].replace("Z", "+00:00"))
    assert (next_dt - utcnow()).total_seconds() > 3600


def test_schedule_preserves_urgent_action_and_ota_during_dnd_without_takeover_loop(env):
    db = env.db
    owner = _make_user(db, "owner@example.com")
    dev, cfg, st = _make_device(db, owner)
    # 23:00 Asia/Shanghai = 15:00 UTC (inside DND 22:30-07:00)
    now_dnd = datetime(2027, 1, 2, 15, 0, tzinfo=timezone.utc)
    s = {
        "refresh": {"timezone": "Asia/Shanghai", "battery": {"mode": "interval", "interval_minutes": 360}},
        "delivery": {"sleep_poll_minutes": 0, "usb_realtime": True, "wake_for_reminders": False},
        "dnd": {"enabled": True, "start": "22:30", "end": "07:00"},
    }
    t_ota, r_ota = compute_next_sync(now_dnd, s, ota_available=True)
    assert r_ota == "ota"
    assert (t_ota - now_dnd).total_seconds() == 20

    t_act, r_act = compute_next_sync(now_dnd, s, pending_action=True)
    assert r_act == "action_pending"
    assert (t_act - now_dnd).total_seconds() == 5

    # A queued takeover during DND must wake at DND end (07:00 local = 23:00 UTC), not loop every 5s.
    db.add(TakeoverEvent(device_id=dev.id, kind="airdrop", message_text="night note", status="queued"))
    db.commit()
    next_at, next_reason = device_sync.recompute_next_sync(db, dev, st, s, now=now_dnd, power_source="battery")
    assert next_at == datetime(2027, 1, 2, 23, 0, tzinfo=timezone.utc)
    assert next_reason in ("action_pending", "scheduled_refresh")


def test_device_health_alerts_open_deduplicate_and_auto_resolve(env):
    db = env.db
    owner = _make_user(db, "owner@example.com")
    dev, _, st = _make_device(db, owner, "Living Room")
    now = utcnow()
    st.power_source = "battery"
    st.charging = False
    st.battery_percent = 12
    st.last_seen_at = now - timedelta(hours=3)
    st.next_sync_at = now - timedelta(hours=2)
    db.commit()

    sweep = device_sync.sweep_device_health_alerts(db, now)
    db.commit()
    assert sweep["low_battery_alerts_opened"] == 1
    assert sweep["offline_alerts_opened"] == 1

    # Second sweep deduplicates both open alerts.
    sweep2 = device_sync.sweep_device_health_alerts(db, now + timedelta(minutes=10))
    db.commit()
    assert sweep2["low_battery_alerts_opened"] == 0
    assert sweep2["offline_alerts_opened"] == 0

    # Device syncs on USB / recovered battery -> auto-resolves both alerts.
    st.power_source = "usb"
    st.charging = True
    st.battery_percent = 30
    res = device_sync.sync_device_health_alerts(db, dev, st, now + timedelta(minutes=15), mark_online=True)
    db.commit()
    assert res["resolved"] == 2
    open_alerts = list(db.scalars(select(DeviceAlert).where(DeviceAlert.device_id == dev.id, DeviceAlert.status == "open")))
    assert open_alerts == []


def test_ws_hub_dispatches_pubsub_message():
    test_hub = DeviceHub()
    sent = []

    class FakeWS:
        async def send_json(self, payload):
            sent.append(payload)

    async def _run():
        await test_hub.connect("dev-1", FakeWS())
        ok = await test_hub.dispatch_pubsub_message(json.dumps({"device_id": "dev-1", "reason": "plan_updated"}).encode())
        assert ok is True

    asyncio.run(_run())
    assert len(sent) == 1
    assert sent[0]["type"] == "sync_now"
    assert sent[0]["reason"] == "plan_updated"


def test_photo_crop_preview_accepts_orientation_deg_and_rejects_legacy_key(env):
    db = env.db
    owner = _make_user(db, "owner@example.com")
    db.commit()
    env.set_user(owner)

    up = env.client.post("/api/v1/media", files={"file": ("crop.png", _png_bytes(), "image/png")})
    assert up.status_code == 201
    asset_id = up.json()["id"]

    r_bad = env.client.post(
        f"/api/v1/media/{asset_id}/photo-crop-preview",
        json={"asset_id": asset_id, "edit": {"crop": None, "rotate": 0, "flip_h": False, "flip_v": False, "orientation": 0}, "include_original": False, "draft": True},
    )
    assert r_bad.status_code == 422

    r_ok = env.client.post(
        f"/api/v1/media/{asset_id}/photo-crop-preview",
        json={"asset_id": asset_id, "edit": {"crop": None, "rotate": 0, "flip_h": False, "flip_v": False, "orientation_deg": 0}, "include_original": False, "draft": True},
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["preview_data_url"].startswith("data:image/")


def test_cleanup_expired_prunes_old_webhook_deliveries(env):
    from app import tasks as tasks_mod

    db = env.db
    owner = _make_user(db, "owner@example.com")
    ep = WebhookEndpoint(
        user_id=owner.id,
        name="hook-cleanup",
        prefix="ppwh_clean",
        token_hash=hash_token("ppwh_clean_" + uuid.uuid4().hex),
        secret_encrypted=encrypt_secret("secret"),
        enabled=True,
    )
    db.add(ep)
    db.flush()
    old_row = WebhookDelivery(
        endpoint_id=ep.id,
        signature_key="old-sig",
        timestamp_header="100",
        status="accepted",
        received_at=utcnow() - timedelta(days=45),
    )
    fresh_row = WebhookDelivery(
        endpoint_id=ep.id,
        signature_key="fresh-sig",
        timestamp_header="200",
        status="accepted",
        received_at=utcnow() - timedelta(days=2),
    )
    db.add_all([old_row, fresh_row])
    db.commit()

    class _NoCloseSession:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            return getattr(self._inner, name)

        def close(self):
            pass

    env.monkeypatch.setattr(tasks_mod, "SessionLocal", lambda: _NoCloseSession(db))
    res = tasks_mod.cleanup_expired()
    assert res["ok"] is True
    assert res["webhook_deliveries_deleted"] == 1
    remaining = list(db.scalars(select(WebhookDelivery.signature_key)))
    assert remaining == ["fresh-sig"]


def test_list_devices_hides_unbound_and_super_admin_can_unbind_any_device(env):
    db = env.db
    admin = _make_user(db, "admin-unbind@example.com", role="super_admin")
    qa_user = _make_user(db, "qa-user@example.com", role="user")
    live_dev, _, _ = _make_device(db, admin, "客厅真机")
    qa_active, _, _ = _make_device(db, qa_user, "QA 验证相框")
    qa_unbound, _, _ = _make_device(db, qa_user, "历史已解绑相框")
    qa_unbound.status = "unbound"
    db.commit()

    # Default list excludes unbound/revoked devices for both normal users and super_admin.
    env.set_user(qa_user)
    r_user = env.client.get("/api/v1/devices")
    assert r_user.status_code == 200
    assert [d["id"] for d in r_user.json()["items"]] == [qa_active.id]

    env.set_user(admin)
    r_admin = env.client.get("/api/v1/devices")
    assert r_admin.status_code == 200
    assert {d["id"] for d in r_admin.json()["items"]} == {live_dev.id, qa_active.id}

    # Explicit include_unbound=true still exposes historical unbound devices for audit.
    r_all = env.client.get("/api/v1/devices?include_unbound=true")
    assert r_all.status_code == 200
    assert {d["id"] for d in r_all.json()["items"]} == {live_dev.id, qa_active.id, qa_unbound.id}

    # super_admin can unbind another user's leftover QA device, and it disappears from default list.
    r_unbind = env.client.post(f"/api/v1/devices/{qa_active.id}/unbind")
    assert r_unbind.status_code == 200
    assert r_unbind.json()["ok"] is True

    r_after = env.client.get("/api/v1/devices")
    assert r_after.status_code == 200
    assert [d["id"] for d in r_after.json()["items"]] == [live_dev.id]


