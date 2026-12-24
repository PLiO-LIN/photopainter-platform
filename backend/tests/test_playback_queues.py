"""Playback queue templates: CRUD, permissions, apply and device-sync compatibility.

These tests run against an isolated in-memory SQLite database.  The PostgreSQL
``JSONB`` column type is compiled to plain JSON for the test connection; no
production database or network is used.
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
    Album,
    AlbumItem,
    Device,
    DeviceAlbum,
    DeviceCollaborator,
    DeviceConfig,
    DeviceConfigRevision,
    DevicePlayHistory,
    DeviceState,
    DisplayPlan,
    MediaAsset,
    PlaybackQueueTemplate,
    User,
)
from app.routers import devices as devices_router
from app.routers import playback_queues as queue_router
from app.services import device_sync
from app.services.settings import (
    default_device_settings,
    ensure_default_system_settings,
    validate_device_settings,
)


@compiles(JSONB, "sqlite")
def _compile_jsonb_for_sqlite(element, compiler, **kw):  # pragma: no cover - dialect glue
    return "JSON"


BASE_TIME = datetime(2025, 1, 1, tzinfo=timezone.utc)


# --------------------------------------------------------------------------- fixtures


def _user(db: Session, email: str, role: str = "user") -> User:
    row = User(email=email, password_hash="x", display_name=email.split("@")[0], role=role)
    db.add(row)
    db.flush()
    return row


def _asset(
    db: Session,
    owner: User,
    title: str,
    *,
    day: int,
    status: str = "active",
    media_type: str = "image",
    source_device_id: str | None = None,
) -> MediaAsset:
    created = BASE_TIME + timedelta(days=day)
    row = MediaAsset(
        owner_user_id=owner.id,
        original_object_id=uuid.uuid4().hex,
        original_filename=f"{title}.jpg",
        mime_original="image/jpeg",
        original_bytes=100,
        sha256_original=uuid.uuid4().hex,
        title=title,
        status=status,
        media_type=media_type,
        source_device_id=source_device_id,
        created_at=created,
        updated_at=created,
    )
    db.add(row)
    db.flush()
    return row


def _album(db: Session, owner: User, name: str, *, is_system: bool = False) -> Album:
    row = Album(owner_user_id=owner.id, name=name, is_system=is_system)
    db.add(row)
    db.flush()
    return row


def _album_add(db: Session, album: Album, asset: MediaAsset, position: int = 0) -> AlbumItem:
    row = AlbumItem(
        album_id=album.id,
        asset_id=asset.id,
        position=position,
        added_at=BASE_TIME + timedelta(hours=position),
    )
    db.add(row)
    db.flush()
    return row


def _device(db: Session, owner: User, name: str) -> Device:
    row = Device(
        owner_user_id=owner.id,
        created_by_user_id=owner.id,
        name=name,
        hardware_id="hw-" + uuid.uuid4().hex,
        status="active",
    )
    db.add(row)
    db.flush()
    db.add(
        DeviceConfig(
            device_id=row.id,
            version=1,
            schema_version=1,
            settings=default_device_settings(db),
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

    owner = _user(db, "owner@example.com")
    other = _user(db, "other@example.com")
    manager = _user(db, "manager@example.com")
    sender = _user(db, "sender@example.com")
    viewer = _user(db, "viewer@example.com")
    admin = _user(db, "admin@example.com", role="super_admin")

    device = _device(db, owner, "客厅相框")
    device2 = _device(db, owner, "书房相框")
    _collab(db, device, manager, "manager")
    _collab(db, device, sender, "sender")
    _collab(db, device, viewer, "viewer")

    # Owner albums: A1 is selected whole; A2 stands for an unselected album.
    a1 = _album(db, owner, "旅行")
    a2 = _album(db, owner, "未选相册")
    public = _album(db, admin, "公共精选", is_system=True)
    other_album = _album(db, other, "别人的私密相册")

    p1 = _asset(db, owner, "p1", day=1)
    p2 = _asset(db, owner, "p2", day=2)
    p3 = _asset(db, owner, "p3", day=3)
    p4 = _asset(db, owner, "p4", day=4)
    p5 = _asset(db, admin, "p5", day=5)
    p6 = _asset(db, admin, "p6", day=6)
    p7 = _asset(db, owner, "p7", day=7)
    p8 = _asset(db, owner, "p8", day=8)
    p9 = _asset(db, other, "p9", day=9)
    p10 = _asset(db, other, "p10", day=10)
    p_audio = _asset(db, owner, "p_audio", day=11, media_type="audio")
    p_trash = _asset(db, owner, "p_trash", day=12, status="trashed")

    _album_add(db, a1, p1, 0)
    _album_add(db, a1, p2, 1)
    _album_add(db, a1, p3, 2)
    _album_add(db, a2, p4, 0)
    _album_add(db, public, p5, 0)
    _album_add(db, public, p6, 1)
    _album_add(db, other_album, p9, 0)
    db.commit()

    w = SimpleNamespace(
        engine=engine,
        db=db,
        owner=owner,
        other=other,
        manager=manager,
        sender=sender,
        viewer=viewer,
        admin=admin,
        device=device,
        device2=device2,
        a1=a1,
        a2=a2,
        public=public,
        other_album=other_album,
        p1=p1,
        p2=p2,
        p3=p3,
        p4=p4,
        p5=p5,
        p6=p6,
        p7=p7,
        p8=p8,
        p9=p9,
        p10=p10,
        p_audio=p_audio,
        p_trash=p_trash,
        clients={},
    )
    yield w
    db.close()
    engine.dispose()


def client(world, user: User) -> TestClient:
    key = user.id
    if key in world.clients:
        return world.clients[key]
    app = FastAPI()
    install_error_handlers(app)
    app.include_router(queue_router.router)

    def _db_override():
        try:
            yield world.db
        except Exception:
            world.db.rollback()
            raise

    app.dependency_overrides[get_db] = _db_override
    app.dependency_overrides[get_current_actor] = lambda: Actor(user=user)
    test_client = TestClient(app)
    world.clients[key] = test_client
    return test_client


def create_template(world, user: User, name: str, album_ids=(), asset_ids=()):
    response = client(world, user).post(
        "/api/v1/playback-templates",
        json={"name": name, "album_ids": list(album_ids), "asset_ids": list(asset_ids)},
    )
    assert response.status_code == 201, response.text
    return response.json()


def apply_template(world, user: User, template_id: str, device: Device, **extra):
    payload = {"device_id": device.id, **extra}
    return client(world, user).post(
        f"/api/v1/playback-templates/{template_id}/apply", json=payload
    )


def cfg_of(world, device: Device) -> DeviceConfig:
    world.db.expire_all()
    return world.db.get(DeviceConfig, device.id)


def eligible_ids(world, device: Device, **kwargs) -> list[str]:
    cfg = cfg_of(world, device)
    return [a.id for a in device_sync._eligible_assets(world.db, device, cfg.settings, **kwargs)]


def template_row_count(world) -> int:
    return int(world.db.scalar(select(func.count()).select_from(PlaybackQueueTemplate)) or 0)


# --------------------------------------------------------------------------- CRUD / validation


def test_crud_dedupe_rename_version_and_private_isolation(world):
    w = world
    db = w.db
    owner = w.owner
    other = w.other

    # Duplicates collapse preserving first-occurrence order; blank name is rejected.
    resp = client(w, owner).post(
        "/api/v1/playback-templates",
        json={
            "name": "  周末精选  ",
            "album_ids": [w.a1.id, w.public.id, w.a1.id, " "],
            "asset_ids": [w.p4.id, w.p5.id, w.p4.id],
        },
    )
    assert resp.status_code == 201, resp.text
    tpl = resp.json()
    assert tpl["name"] == "周末精选"
    assert tpl["album_ids"] == [w.a1.id, w.public.id]
    assert tpl["asset_ids"] == [w.p4.id, w.p5.id]
    assert tpl["version"] == 1
    assert [a["id"] for a in tpl["albums"]] == [w.a1.id, w.public.id]
    assert [a["id"] for a in tpl["assets"]] == [w.p4.id, w.p5.id]
    assert tpl["albums"][0]["item_count"] == 3
    assert tpl["albums"][1]["is_system"] is True

    # Owner sees it in list and by id.
    listing = client(w, owner).get("/api/v1/playback-templates").json()["items"]
    assert [row["id"] for row in listing] == [tpl["id"]]
    got = client(w, owner).get(f"/api/v1/playback-templates/{tpl['id']}")
    assert got.status_code == 200 and got.json()["name"] == "周末精选"

    # Every other user (including a super admin) cannot see or touch it.
    for stranger in (other, w.admin):
        assert client(w, stranger).get("/api/v1/playback-templates").json()["items"] == []
        assert client(w, stranger).get(f"/api/v1/playback-templates/{tpl['id']}").status_code == 404
        assert (
            client(w, stranger)
            .patch(f"/api/v1/playback-templates/{tpl['id']}", json={"name": "偷改"})
            .status_code
            == 404
        )
        assert (
            client(w, stranger).delete(f"/api/v1/playback-templates/{tpl['id']}").status_code
            == 404
        )
        assert apply_template(w, stranger, tpl["id"], w.device).status_code == 404
    assert template_row_count(w) == 1

    # Rename with optimistic version; a stale expected_version conflicts.
    renamed = client(w, owner).patch(
        f"/api/v1/playback-templates/{tpl['id']}",
        json={"name": " 新的名字 ", "expected_version": 1},
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["name"] == "新的名字" and renamed.json()["version"] == 2
    stale = client(w, owner).patch(
        f"/api/v1/playback-templates/{tpl['id']}",
        json={"name": "旧版本保存", "expected_version": 1},
    )
    assert stale.status_code == 409 and stale.json()["error"]["code"] == "TEMPLATE_VERSION_CONFLICT"
    assert client(w, owner).get(f"/api/v1/playback-templates/{tpl['id']}").json()["name"] == "新的名字"

    # Selection replacement: replace both sides.
    updated = client(w, owner).patch(
        f"/api/v1/playback-templates/{tpl['id']}",
        json={"album_ids": [w.a2.id], "asset_ids": [w.p7.id], "expected_version": 2},
    )
    assert updated.status_code == 200, updated.text
    body = updated.json()
    assert body["album_ids"] == [w.a2.id] and body["asset_ids"] == [w.p7.id]
    assert body["version"] == 3

    # Empty patch / blank name / empty selection are deterministic 422s.
    path = f"/api/v1/playback-templates/{tpl['id']}"
    empty_patch = client(w, owner).patch(path, json={})
    assert empty_patch.status_code == 422 and empty_patch.json()["error"]["code"] == "EMPTY_UPDATE"
    blank = client(w, owner).patch(path, json={"name": "   "})
    assert blank.status_code == 422
    empty_selection = client(w, owner).patch(path, json={"album_ids": [], "asset_ids": []})
    assert empty_selection.status_code == 422
    assert empty_selection.json()["error"]["code"] == "EMPTY_QUEUE"
    too_long = client(w, owner).patch(path, json={"name": "x" * 61})
    assert too_long.status_code == 422
    # Rejected updates did not bump the version.
    assert client(w, owner).get(path).json()["version"] == 3

    # Deleting the template never deletes albums, photos or device links.
    before_album_items = int(db.scalar(select(func.count()).select_from(AlbumItem)) or 0)
    deleted = client(w, owner).delete(path)
    assert deleted.status_code == 200 and deleted.json()["ok"] is True
    assert client(w, owner).get(path).status_code == 404
    assert db.get(Album, w.a1.id) is not None and db.get(Album, w.a2.id) is not None
    assert db.get(MediaAsset, w.p4.id) is not None and db.get(MediaAsset, w.p7.id) is not None
    assert int(db.scalar(select(func.count()).select_from(AlbumItem)) or 0) == before_album_items
    assert db.scalar(select(func.count()).select_from(DeviceAlbum)) == 0


def test_template_validation_rejects_empty_foreign_and_non_playable_refs(world):
    w = world
    owner = w.owner
    other = w.other
    c = client(w, owner)

    cases = [
        ({"name": "", "album_ids": [w.a1.id]}, "blank name"),
        ({"name": "   ", "album_ids": [w.a1.id]}, "spaces name"),
        ({"name": "x" * 61, "album_ids": [w.a1.id]}, "long name"),
        ({"name": "empty queue", "album_ids": [], "asset_ids": []}, "empty queue"),
    ]
    for payload, label in cases:
        r = c.post("/api/v1/playback-templates", json=payload)
        assert r.status_code == 422, f"{label}: {r.text}"
    assert template_row_count(w) == 0

    # Foreign private album and photo are rejected together in details.
    r = c.post(
        "/api/v1/playback-templates",
        json={"name": "越权", "album_ids": [w.a1.id, w.other_album.id], "asset_ids": [w.p1.id, w.p9.id]},
    )
    assert r.status_code == 422
    err = r.json()["error"]
    assert err["code"] == "INVALID_QUEUE_REFERENCE"
    assert err["details"]["album_ids"] == [w.other_album.id]
    assert err["details"]["asset_ids"] == [w.p9.id]
    assert template_row_count(w) == 0

    # Missing ids, non-image media and trashed photos are all invalid references.
    r = c.post(
        "/api/v1/playback-templates",
        json={"name": "坏选择", "album_ids": ["no-such-album"], "asset_ids": [w.p_audio.id, w.p_trash.id, "no-such-asset"]},
    )
    assert r.status_code == 422
    assert r.json()["error"]["code"] == "INVALID_QUEUE_REFERENCE"
    assert r.json()["error"]["details"]["album_ids"] == ["no-such-album"]
    assert r.json()["error"]["details"]["asset_ids"] == [w.p_audio.id, w.p_trash.id, "no-such-asset"]

    # The same ids are fine for the user who actually owns them.
    own = create_template(w, other, "我的", album_ids=[w.other_album.id], asset_ids=[w.p9.id, w.p10.id])
    assert own["album_ids"] == [w.other_album.id]

    # Public/system albums and their active photos are read-only usable by everyone.
    shared = create_template(w, other, "公共分享", album_ids=[w.public.id], asset_ids=[w.p5.id])
    assert shared["albums"][0]["is_system"] is True
    assert shared["assets"][0]["id"] == w.p5.id

    # A public photo that is NOT in any public album cannot be pinned by a stranger.
    r = client(w, other).post(
        "/api/v1/playback-templates",
        json={"name": "假公共", "album_ids": [], "asset_ids": [w.p8.id]},
    )
    assert r.status_code == 422 and r.json()["error"]["code"] == "INVALID_QUEUE_REFERENCE"

    # A template containing a ref that later becomes unusable still reports usable refs only,
    # while its raw stored ids stay lossless for apply-time skipping.
    w.p5.status = "trashed"
    w.db.commit()
    got = client(w, other).get(f"/api/v1/playback-templates/{shared['id']}").json()
    assert got["album_ids"] == [w.public.id]
    assert got["asset_ids"] == [w.p5.id]
    assert [a["id"] for a in got["assets"]] == []


def test_api_token_actor_is_limited_to_its_owner_templates(world):
    # The router derives ownership from actor.user, not any caller-supplied owner id.
    w = world
    tpl = create_template(w, w.owner, "owner-only", album_ids=[w.a1.id])
    r = client(w, w.other).get(f"/api/v1/playback-templates/{tpl['id']}")
    assert r.status_code == 404
    # PATCH cannot reassign ownership: the payload has no owner field and extra keys are ignored.
    r = client(w, w.owner).patch(
        f"/api/v1/playback-templates/{tpl['id']}",
        json={"name": "still-mine", "owner_user_id": w.other.id},
    )
    assert r.status_code == 200
    assert r.json()["name"] == "still-mine"
    assert w.db.get(PlaybackQueueTemplate, tpl["id"]).owner_user_id == w.owner.id


# --------------------------------------------------------------------------- apply + device sync


def test_apply_updates_playback_and_drives_actual_candidates_and_next(world):
    w = world
    db = w.db
    owner = w.owner
    tpl = create_template(
        w,
        owner,
        "混排",
        album_ids=[w.a1.id, w.public.id],
        asset_ids=[w.p4.id, w.p7.id, w.p6.id, w.p3.id],
    )
    assert tpl["asset_ids"] == [w.p4.id, w.p7.id, w.p6.id, w.p3.id]
    # Deterministic next-photo checks below use sequential mode; apply must preserve it.
    cfg0 = cfg_of(w, w.device)
    cfg0.settings["playback"]["order"] = "sequential"
    db.commit()

    res = apply_template(w, owner, tpl["id"], w.device)
    assert res.status_code == 200, res.text
    body = res.json()
    cfg = cfg_of(w, w.device)
    assert body["ok"] is True and body["saved"] is True
    assert body["config_version"] == 2 == cfg.version
    assert body["template_id"] == tpl["id"]
    assert cfg.updated_by_user_id == owner.id
    pb = cfg.settings["playback"]
    assert [s["album_id"] for s in pb["sources"]] == [w.a1.id, w.public.id]
    assert all(s["weight"] == 1 for s in pb["sources"])
    assert pb["asset_ids"] == [w.p4.id, w.p7.id, w.p6.id, w.p3.id]
    assert body["skipped_album_ids"] == [] and body["skipped_asset_ids"] == []

    # The device's linked albums gained the template albums (idempotently).
    links = set(
        db.scalars(select(DeviceAlbum.album_id).where(DeviceAlbum.device_id == w.device.id))
    )
    assert links == {w.a1.id, w.public.id}
    # A config revision was written and the state still knows about the old applied version.
    rev = db.scalar(
        select(DeviceConfigRevision).where(
            DeviceConfigRevision.device_id == w.device.id, DeviceConfigRevision.version == 2
        )
    )
    assert rev is not None and rev.settings["playback"]["asset_ids"] == pb["asset_ids"]

    # Actual candidate pool: albums stay live, pinned photos stay fixed, overlap deduped,
    # unselected albums and loose photos stay out, and non-active/non-image media never enter.
    expected = {w.p1.id, w.p2.id, w.p3.id, w.p4.id, w.p5.id, w.p6.id, w.p7.id}
    got = eligible_ids(w, w.device)
    assert len(got) == len(set(got)) == len(expected)
    assert set(got) == expected
    assert body["eligible_count"] == len(expected)

    # Deterministic sequential order: album source order, then curated item position,
    # then pinned-only photos (by creation time, id). Duplicates from album + pinned occur once.
    ordered = [
        a.id
        for a in device_sync.order_assets_sequential(
            db, cfg.settings, device_sync._eligible_assets(db, w.device, cfg.settings)
        )
    ]
    assert ordered == [w.p1.id, w.p2.id, w.p3.id, w.p5.id, w.p6.id, w.p4.id, w.p7.id]

    # Next asset really follows the applied queue: after p3 comes p5 (p4 is pinned-only and later).
    state = db.get(DeviceState, w.device.id)
    state.current_asset_id = w.p3.id
    db.flush()
    chosen, _extras, _years = device_sync._pick_asset(
        db, w.device, state, cfg.settings, device_sync._eligible_assets(db, w.device, cfg.settings),
        datetime(2025, 6, 1, tzinfo=timezone.utc),
    )
    assert chosen is not None and chosen.id == w.p5.id

    # The queue summary endpoint reflects the real config and only lists queue candidates.
    queue = devices_router.get_device_queue(w.device.id, 12, Actor(user=owner), db)
    assert queue["total_eligible"] == len(expected)
    assert queue["playback"]["source_album_ids"] == [w.a1.id, w.public.id]
    assert queue["playback"]["asset_ids"] == pb["asset_ids"]
    upcoming_ids = {item["id"] for item in queue["upcoming"]}
    assert upcoming_ids <= expected
    assert w.p8.id not in upcoming_ids and w.p9.id not in upcoming_ids

    # Dynamic album: a photo added to a selected album joins automatically, without re-applying.
    p_new = _asset(db, owner, "new-in-album", day=20)
    _album_add(db, w.a1, p_new, 9)
    # Adding photos to an unselected album or loose in the library does not.
    p_unselected = _asset(db, owner, "new-unselected", day=21)
    _album_add(db, w.a2, p_unselected, 5)
    p_loose = _asset(db, owner, "new-loose", day=22)
    db.commit()
    got2 = eligible_ids(w, w.device)
    assert set(got2) == expected | {p_new.id}
    assert p_unselected.id not in got2 and p_loose.id not in got2
    assert p_new.id not in cfg.settings["playback"]["asset_ids"]  # dynamic, not snapshotted
    ordered2 = [
        a.id
        for a in device_sync.order_assets_sequential(
            db, cfg.settings, device_sync._eligible_assets(db, w.device, cfg.settings)
        )
    ]
    # p_new (source rank 0, position 9) still sorts before the second source album.
    assert ordered2.index(p_new.id) < ordered2.index(w.p5.id)
    assert ordered2[:4] == [w.p1.id, w.p2.id, w.p3.id, p_new.id]


def test_deleted_removed_and_unlinked_entries_are_skipped_without_fallback(world):
    w = world
    db = w.db
    owner = w.owner
    tpl = create_template(
        w,
        owner,
        "含失效",
        album_ids=[w.a1.id, w.public.id],
        asset_ids=[w.p4.id, w.p7.id, w.p6.id],
    )
    assert apply_template(w, owner, tpl["id"], w.device).status_code == 200
    base = {w.p1.id, w.p2.id, w.p3.id, w.p4.id, w.p5.id, w.p6.id, w.p7.id}
    assert set(eligible_ids(w, w.device)) == base

    # Soft-deleted (trashed) photo disappears silently.
    w.p1.status = "trashed"
    db.delete(db.scalar(select(AlbumItem).where(AlbumItem.album_id == w.a1.id, AlbumItem.asset_id == w.p2.id)))
    # p6 stays in the public album as well as in the pinned list: it must appear exactly once.
    db.delete(db.scalar(select(AlbumItem).where(AlbumItem.album_id == w.public.id, AlbumItem.asset_id == w.p5.id)))
    db.commit()
    got = set(eligible_ids(w, w.device))
    assert w.p1.id not in got and w.p2.id not in got and w.p5.id not in got
    assert {w.p3.id, w.p4.id, w.p6.id, w.p7.id} == got

    # Unlink the second selected album: its remaining photos are skipped, pinned stay.
    link = db.get(DeviceAlbum, (w.device.id, w.public.id))
    db.delete(link)
    db.commit()
    got = set(eligible_ids(w, w.device))
    assert got == {w.p3.id, w.p4.id, w.p6.id, w.p7.id}

    # An album-only template whose album disappears yields an EMPTY pool, never the whole library.
    tpl2 = create_template(w, owner, "仅相册", album_ids=[w.a2.id])
    r = apply_template(w, owner, tpl2["id"], w.device2)
    assert r.status_code == 200 and r.json()["eligible_count"] == 1
    assert set(eligible_ids(w, w.device2)) == {w.p4.id}
    link2 = db.get(DeviceAlbum, (w.device2.id, w.a2.id))
    db.delete(link2)
    db.commit()
    assert eligible_ids(w, w.device2) == []
    assert cfg_of(w, w.device2).settings["playback"]["sources"][0]["album_id"] == w.a2.id

    # Apply-time skipping: a stale template reference is omitted and reported.
    r = apply_template(w, owner, tpl["id"], w.device)
    assert r.status_code == 200, r.text
    applied = r.json()
    # w.p2 was removed from A1, so A1 now holds only p3. p5 was removed from P. p1 is trashed
    # but p1 was never pinned. All pinned photos p4,p7,p6 are still valid.
    assert applied["skipped_album_ids"] == []
    assert applied["skipped_asset_ids"] == []
    assert set(applied["playback"]["asset_ids"]) == {w.p4.id, w.p7.id, w.p6.id}
    assert set(applied["playback"]["sources"][0].values()) >= {w.a1.id, 1}
    assert applied["eligible_count"] == 4

    # Make every reference unusable -> apply rejects instead of silently clearing the queue.
    w.a1.owner_user_id = w.other.id
    w.public.is_system = False
    w.public.owner_user_id = w.other.id
    for asset in (w.p4, w.p6, w.p7):
        asset.status = "trashed"
    db.commit()
    before = cfg_of(w, w.device).version
    r = apply_template(w, owner, tpl["id"], w.device)
    assert r.status_code == 422 and r.json()["error"]["code"] == "EMPTY_QUEUE"
    assert cfg_of(w, w.device).version == before

    # Deleting the template after a successful apply leaves the device's snapshot untouched.
    snapshot_version = cfg_of(w, w.device).version
    snapshot_pb = {
        "sources": [dict(s) for s in cfg_of(w, w.device).settings["playback"]["sources"]],
        "asset_ids": list(cfg_of(w, w.device).settings["playback"]["asset_ids"]),
    }
    assert client(w, owner).delete(f"/api/v1/playback-templates/{tpl['id']}").status_code == 200
    assert cfg_of(w, w.device).version == snapshot_version
    assert cfg_of(w, w.device).settings["playback"]["sources"] == snapshot_pb["sources"]
    assert cfg_of(w, w.device).settings["playback"]["asset_ids"] == snapshot_pb["asset_ids"]
    assert db.get(Album, w.a1.id) is not None and db.get(MediaAsset, w.p4.id) is not None


def test_apply_permissions_owner_manager_and_role_checks(world):
    w = world
    db = w.db
    owner = w.owner

    # A non-owner's template cannot be applied to their own device either.
    other_tpl = create_template(w, w.other, "别人的模板", album_ids=[w.public.id])
    device_other = _device(db, w.other, "别人的相框")
    db.commit()
    assert apply_template(w, w.other, other_tpl["id"], device_other).status_code == 200
    assert apply_template(w, owner, other_tpl["id"], w.device).status_code == 404
    # Owner template cannot be applied to a device the owner does not control.
    owner_tpl = create_template(w, owner, "我的模板", album_ids=[w.a1.id])
    assert apply_template(w, owner, owner_tpl["id"], device_other).status_code == 404

    # An unrelated user gets 404 (existence is not disclosed).
    assert apply_template(w, w.other, owner_tpl["id"], w.device).status_code == 404

    # Manager (active collaborator) may apply their own public-album template to the device.
    manager_tpl = create_template(
        w, w.manager, "管理员的公共队列", album_ids=[w.public.id], asset_ids=[w.p5.id]
    )
    res = apply_template(w, w.manager, manager_tpl["id"], w.device)
    assert res.status_code == 200, res.text
    cfg = cfg_of(w, w.device)
    assert [s["album_id"] for s in cfg.settings["playback"]["sources"]] == [w.public.id]
    assert cfg.settings["playback"]["asset_ids"] == [w.p5.id]

    # sender/viewer roles cannot apply even their own template to the shared device.
    for weak in (w.sender, w.viewer):
        tpl = create_template(w, weak, f"{weak.display_name}-template", album_ids=[w.public.id])
        denied = apply_template(w, weak, tpl["id"], w.device)
        assert denied.status_code == 403, denied.text

    # A manager's private photo cannot be pinned into the owner's frame: it is skipped at
    # apply time and cannot widen device visibility.  With only such a photo the apply fails.
    manager_private = _asset(db, w.manager, "manager-private", day=30)
    db.commit()
    private_tpl = create_template(
        w, w.manager, "仅自己的照片", album_ids=[], asset_ids=[manager_private.id]
    )
    denied = apply_template(w, w.manager, private_tpl["id"], w.device)
    assert denied.status_code == 422 and denied.json()["error"]["code"] == "EMPTY_QUEUE"
    # A mixed template succeeds but reports the skipped private photo.
    mixed = create_template(
        w,
        w.manager,
        "公共+自己的",
        album_ids=[w.public.id],
        asset_ids=[w.p5.id, manager_private.id],
    )
    res = apply_template(w, w.manager, mixed["id"], w.device)
    assert res.status_code == 200, res.text
    assert res.json()["skipped_asset_ids"] == [manager_private.id]
    assert manager_private.id not in res.json()["playback"]["asset_ids"]
    eligible = set(eligible_ids(w, w.device))
    assert manager_private.id not in eligible

    # Super admin can apply any owner's template to any device (role owner).
    admin_tpl = create_template(w, w.admin, "admin", album_ids=[w.public.id])
    res = apply_template(w, w.admin, admin_tpl["id"], device_other)
    assert res.status_code == 200, res.text
    # ... but still cannot read another user's private template.
    assert client(w, w.admin).get(f"/api/v1/playback-templates/{owner_tpl['id']}").status_code == 404


def test_apply_concurrency_expected_version_and_revisions(world):
    w = world
    db = w.db
    owner = w.owner
    tpl = create_template(w, owner, "并发", album_ids=[w.a1.id])
    cfg = cfg_of(w, w.device)
    start_version = cfg.version

    conflict = apply_template(w, owner, tpl["id"], w.device, expected_version=start_version + 5)
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "CONFIG_VERSION_CONFLICT"
    assert conflict.json()["error"]["details"]["current_version"] == start_version
    assert cfg_of(w, w.device).version == start_version

    ok = apply_template(w, owner, tpl["id"], w.device, expected_version=start_version)
    assert ok.status_code == 200 and ok.json()["config_version"] == start_version + 1

    # A second writer holding the old version loses instead of clobbering the first.
    stale = apply_template(w, owner, tpl["id"], w.device, expected_version=start_version)
    assert stale.status_code == 409
    assert cfg_of(w, w.device).version == start_version + 1
    assert len(cfg_of(w, w.device).settings["playback"]["sources"]) == 1
    revisions = list(
        db.scalars(
            select(DeviceConfigRevision)
            .where(DeviceConfigRevision.device_id == w.device.id)
            .order_by(DeviceConfigRevision.version)
        )
    )
    assert revisions[-1].version == start_version + 1
    assert len({r.version for r in revisions}) == len(revisions)

    # The template version guards renames/updates too.
    path = f"/api/v1/playback-templates/{tpl['id']}"
    r = client(w, owner).patch(path, json={"name": "并发2", "expected_version": 2})
    assert r.status_code == 409
    assert client(w, owner).get(path).json()["name"] == "并发"
    r = client(w, owner).patch(path, json={"name": "并发2", "expected_version": 1})
    assert r.status_code == 200 and r.json()["version"] == 2

    # Invalid payload types/ranges are refused by request validation before any write.
    bad = client(w, owner).post(
        "/api/v1/playback-templates",
        json={"name": "bad", "album_ids": "not-a-list", "asset_ids": [123]},
    )
    assert bad.status_code == 422
    bad_apply = client(w, owner).post(
        f"/api/v1/playback-templates/{tpl['id']}/apply",
        json={"device_id": w.device.id, "expected_version": "oops"},
    )
    assert bad_apply.status_code == 422


def test_apply_preserves_legacy_playback_fields_scenes_history_and_current_plan(world):
    w = world
    db = w.db
    owner = w.owner
    device = w.device

    # Link A2 and prepare a rich legacy playback config (order, boosts, scene, no asset_ids).
    db.add(DeviceAlbum(device_id=device.id, album_id=w.a2.id, added_by_user_id=owner.id))
    db.flush()
    cfg = cfg_of(w, device)
    rich = cfg.settings
    rich["playback"].update(
        {
            "order": "sequential",
            "favorites_boost": 4,
            "no_repeat_last": 3,
            "history_today_first": False,
            "scenes": [
                {
                    "id": "scene_1",
                    "name": "晚饭",
                    "enabled": True,
                    "days": [0, 1, 2, 3, 4, 5, 6],
                    "start": "18:00",
                    "end": "20:00",
                    "template": None,
                    "album_id": w.a2.id,
                    "palette_id": None,
                }
            ],
        }
    )
    cfg.settings = rich
    db.add(DisplayPlan(device_id=device.id, asset_id=w.p4.id, action="show", reason="scheduled", status="planned"))
    db.flush()
    plan = db.scalar(select(DisplayPlan).where(DisplayPlan.device_id == device.id))
    state = db.get(DeviceState, device.id)
    state.current_plan_id = plan.id
    state.current_asset_id = w.p4.id
    db.commit()

    tpl = create_template(w, owner, "顺序", album_ids=[w.a1.id], asset_ids=[])
    res = apply_template(w, owner, tpl["id"], device)
    assert res.status_code == 200, res.text
    fresh = cfg_of(w, device).settings
    assert fresh["playback"]["order"] == "sequential"
    assert fresh["playback"]["favorites_boost"] == 4
    assert fresh["playback"]["no_repeat_last"] == 3
    assert fresh["playback"]["history_today_first"] is False
    assert fresh["playback"]["scenes"] == rich["playback"]["scenes"]
    assert fresh["playback"]["asset_ids"] == []
    assert [s["album_id"] for s in fresh["playback"]["sources"]] == [w.a1.id]
    # Display/refresh/etc. are untouched.
    assert fresh["display"] == cfg_of(w, device).settings["display"]
    assert fresh["refresh"] == cfg_of(w, device).settings["refresh"]

    # Current plan and current asset are NOT rewritten by applying a queue.
    db.expire_all()
    plane = db.get(DisplayPlan, plan.id)
    state = db.get(DeviceState, device.id)
    assert plane.status == "planned" and plane.asset_id == w.p4.id
    assert state.current_plan_id == plan.id and state.current_asset_id == w.p4.id

    # A scene bound to its album still scopes the pool even after a template was applied.
    scoped = eligible_ids(w, device, scene_album_id=w.a2.id)
    assert scoped == [w.p4.id]
    # Unknown scene album (not linked) yields nothing; it never falls back to the template queue.
    assert eligible_ids(w, device, scene_album_id=w.public.id) == []

    # History is still respected when choosing the next photo from the applied queue:
    # with p1 current, p2 recently played and no-repeat=3, sequential mode skips to p3.
    cfg2 = cfg_of(w, device).settings
    state = db.get(DeviceState, device.id)
    state.current_asset_id = w.p1.id
    db.add(
        DevicePlayHistory(
            device_id=device.id,
            asset_id=w.p2.id,
            started_at=datetime(2025, 5, 31, tzinfo=timezone.utc),
        )
    )
    db.flush()
    pool = device_sync._eligible_assets(db, device, cfg2)
    chosen, _extras, _years = device_sync._pick_asset(
        db, device, state, cfg2, pool, datetime(2025, 6, 1, tzinfo=timezone.utc)
    )
    assert chosen is not None and chosen.id == w.p3.id


def test_defaults_and_legacy_configs_are_backward_compatible(world):
    w = world
    db = w.db
    owner = w.owner

    defaults = default_device_settings(db)
    assert defaults["playback"]["asset_ids"] == []
    assert defaults["playback"]["sources"] == []
    assert defaults["playback"]["order"] == "weighted"
    # Default (no queue selection) keeps the historical "all owner photos" pool.
    assert set(eligible_ids(w, w.device)) == {
        w.p1.id, w.p2.id, w.p3.id, w.p4.id, w.p7.id, w.p8.id
    }

    # A legacy config saved before this feature has no asset_ids key at all.
    legacy = default_device_settings(db)
    legacy["playback"].pop("asset_ids")
    legacy["playback"]["sources"] = [{"album_id": w.a2.id, "weight": 3}]
    legacy["playback"]["order"] = "sequential"
    db.add(DeviceAlbum(device_id=w.device.id, album_id=w.a2.id, added_by_user_id=owner.id))
    db.commit()
    validated = validate_device_settings(db, legacy, w.device.id)
    assert validated["playback"]["asset_ids"] == []
    assert validated["playback"]["sources"] == [{"album_id": w.a2.id, "weight": 3}]
    assert validated["playback"]["order"] == "sequential"
    cfg = cfg_of(w, w.device)
    cfg.settings = validated
    db.commit()
    # Legacy album-only selection still filters to linked selected album items.
    assert set(eligible_ids(w, w.device)) == {w.p4.id}

    # Pinning an unknown or another tenant's photo through raw device config cannot widen
    # the device's visible photo pool (runtime visibility always applies first).
    cfg = cfg_of(w, w.device)
    settings = cfg.settings
    settings["playback"]["asset_ids"] = [w.p9.id, w.p10.id, "missing-photo"]
    validated = validate_device_settings(db, settings, w.device.id)
    assert validated["playback"]["asset_ids"] == [w.p9.id, w.p10.id, "missing-photo"]
    cfg.settings = validated
    db.commit()
    # Only the still-selected legacy album source contributes; foreign/missing pins add nothing.
    assert eligible_ids(w, w.device) == [w.p4.id]

    # public/ system-album photos can be pinned by id without selecting their album.
    tpl = create_template(w, owner, "只选公共单张", asset_ids=[w.p5.id, w.p6.id])
    assert apply_template(w, owner, tpl["id"], w.device).status_code == 200
    assert set(eligible_ids(w, w.device)) == {w.p5.id, w.p6.id}
    # Public album linking is not required for a pinned public photo; album selection is dynamic.
    db.delete(db.get(DeviceAlbum, (w.device.id, w.public.id))) if db.get(DeviceAlbum, (w.device.id, w.public.id)) else None
    db.commit()
    assert set(eligible_ids(w, w.device)) == {w.p5.id, w.p6.id}

    # Validation still rejects malformed asset_ids containers/entries and caps the list.
    bad = cfg_of(w, w.device).settings
    bad["playback"]["asset_ids"] = "oops"
    with pytest.raises(Exception) as excinfo:
        validate_device_settings(db, bad, w.device.id)
    assert getattr(excinfo.value, "code", "") == "INVALID_CONFIG"
    bad2 = cfg_of(w, w.device).settings
    bad2["playback"]["asset_ids"] = [123]
    with pytest.raises(Exception) as excinfo2:
        validate_device_settings(db, bad2, w.device.id)
    assert getattr(excinfo2.value, "code", "") == "INVALID_CONFIG"
    bad3 = cfg_of(w, w.device).settings
    bad3["playback"]["asset_ids"] = [f"id-{i}" for i in range(501)]
    with pytest.raises(Exception):
        validate_device_settings(db, bad3, w.device.id)


def test_public_photo_saved_to_personal_album_is_a_reference_and_is_playable(world):
    """A public photo links into a private album without copying or quota use."""
    import pytest
    from app.errors import APIError
    from app.models import MediaAsset
    from app.routers import albums as albums_router
    from app.routers import media as media_router

    w = world
    db = w.db
    request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"), headers={})
    owner_actor = Actor(user=w.owner)

    before_assets = int(db.scalar(select(func.count()).select_from(MediaAsset)) or 0)
    updated = albums_router.add_album_items(
        w.a1.id,
        albums_router.AlbumItemsIn(asset_ids=[w.p5.id]),
        request,
        owner_actor,
        db,
    )
    after_assets = int(db.scalar(select(func.count()).select_from(MediaAsset)) or 0)
    assert after_assets == before_assets, "reference add must not clone a media asset"
    assert updated["item_count"] == 4
    assert any(item["id"] == w.p5.id for item in updated["items"])
    assert w.p5.owner_user_id == w.admin.id, "the saved photo keeps its original owner"

    # A reference can also be chosen as the album cover.
    covered = albums_router.patch_album(
        w.a1.id,
        albums_router.AlbumPatch(cover_asset_id=w.p5.id),
        request,
        owner_actor,
        db,
    )
    assert covered["cover_asset_id"] == w.p5.id
    assert w.p5.id in (covered["cover_url"] or "")

    # The public photo's detail now exposes the saver's own album too.
    detail = media_router.asset_detail(db, w.p5, w.owner)
    album_ids = {album["id"] for album in detail["albums"]}
    assert w.a1.id in album_ids and w.public.id in album_ids

    # Another user's private asset is still rejected, atomically.
    private_asset = _asset(db, w.admin, "admin-private-reference", day=31)
    db.commit()
    items_before_rejected_add = int(db.scalar(select(func.count()).select_from(AlbumItem)) or 0)
    with pytest.raises(APIError) as rejected:
        albums_router.add_album_items(
            w.a1.id,
            albums_router.AlbumItemsIn(asset_ids=[private_asset.id]),
            request,
            owner_actor,
            db,
        )
    assert rejected.value.status_code == 422
    assert int(db.scalar(select(func.count()).select_from(AlbumItem)) or 0) == items_before_rejected_add

    # Playback follows the linked personal album and includes the saved public
    # photo, while other admin-only or unrelated photos stay out.
    template = create_template(w, w.owner, "收藏轮播", album_ids=[w.a1.id])
    applied = apply_template(w, w.owner, template["id"], w.device)
    assert applied.status_code == 200, applied.text
    assert applied.json()["eligible_count"] == 4
    assert set(eligible_ids(w, w.device)) == {w.p1.id, w.p2.id, w.p3.id, w.p5.id}
    queue = devices_router.get_device_queue(w.device.id, limit=30, actor=owner_actor, db=db)
    assert queue["total_eligible"] == 4
    assert any(item["id"] == w.p5.id for item in queue["upcoming"])

    # If the photo leaves the public library, reference-only visibility and
    # playback entitlement end together; the marker is hidden and cover falls back.
    public_item = db.scalar(
        select(AlbumItem).where(AlbumItem.album_id == w.public.id, AlbumItem.asset_id == w.p5.id)
    )
    assert public_item is not None
    db.delete(public_item)
    db.commit()
    after_unpublish = albums_router.get_album(w.a1.id, actor=owner_actor, db=db)
    assert after_unpublish["item_count"] == 3
    assert all(item["id"] != w.p5.id for item in after_unpublish["items"])
    assert after_unpublish["cover_asset_id"] == w.p1.id
    assert set(eligible_ids(w, w.device)) == {w.p1.id, w.p2.id, w.p3.id}

    # Deleting an album also removes its playback source from every linked device,
    # otherwise the next config save would fail validation on a dangling album id.
    version_before_delete = cfg_of(w, w.device).version
    deleted = albums_router.delete_album(w.a1.id, request, owner_actor, db)
    assert deleted == {"ok": True}
    assert db.get(Album, w.a1.id) is None
    assert db.get(DeviceAlbum, (w.device.id, w.a1.id)) is None
    cfg_after_delete = cfg_of(w, w.device)
    assert cfg_after_delete.version == version_before_delete + 1
    assert all(s.get("album_id") != w.a1.id for s in cfg_after_delete.settings["playback"]["sources"])
    assert validate_device_settings(db, cfg_after_delete.settings, w.device.id)["playback"]["sources"] == []
    assert w.p5.id not in eligible_ids(w, w.device)
