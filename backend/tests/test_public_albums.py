"""Regression tests for the site-wide, administrator-owned public albums.

These are network/database-free unit checks.  The full HTTP flow is exercised
against the deployed service (admin editor / ordinary-user read-only viewer).
"""
from __future__ import annotations

import time
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.db import Base, get_db
from app.deps import Actor, get_current_actor
from app.errors import APIError
from app.errors import install_error_handlers
from app.models import (
    Album,
    AlbumItem,
    Device,
    DeviceAlbum,
    DeviceCollaborator,
    MediaAsset,
    User,
    utcnow,
)
from app.routers import albums as albums_router
from app.routers import devices as devices_router
from app.routers import media as media_router


OWNER = "admin-id"
OTHER = "other-id"
ASSET = "public-asset"


def _actor(user_id=OTHER, role="user"):
    return SimpleNamespace(user=SimpleNamespace(id=user_id, role=role))


def _album(*, is_system=True, owner=OWNER, album_id="public-album"):
    now = utcnow()
    return SimpleNamespace(
        id=album_id, name="全站公共精选", description="管理员维护", owner_user_id=owner,
        cover_asset_id=None, is_system=is_system, created_at=now, updated_at=now,
    )


class _AlbumDB:
    def __init__(self, album, *, items=(), assets=None):
        self.album = album
        self.items = list(items)
        self.assets = assets or {}

    def get(self, _model, key):
        return self.assets.get(key)

    def scalars(self, _stmt):
        return iter(self.items)

    def execute(self, _stmt):
        return []


def test_album_public_marks_owner_editor_and_everyone_else_read_only():
    album = _album()
    db = _AlbumDB(album)
    owner_view = albums_router.album_public(db, album, _actor(OWNER, "super_admin"))
    reader_view = albums_router.album_public(db, album, _actor(OTHER, "user"))
    assert owner_view["can_edit"] is True
    assert owner_view["is_system"] is True
    assert reader_view["can_edit"] is False
    assert reader_view["is_system"] is True


def test_system_album_is_readable_but_all_mutations_stay_owner_only():
    album = _album(is_system=True)
    db = _AlbumDB(album, assets={album.id: album})
    reader = _actor(OTHER, "user")
    visible = albums_router.get_album(album.id, actor=reader, db=db)
    assert visible["id"] == album.id and visible["can_edit"] is False

    payload = albums_router.AlbumPatch(name="hacked")
    items_payload = albums_router.AlbumItemsIn(asset_ids=[ASSET])
    for call in (
        lambda: albums_router.patch_album(album.id, payload, None, reader, db),
        lambda: albums_router.delete_album(album.id, None, reader, db),
        lambda: albums_router.add_album_items(album.id, items_payload, None, reader, db),
        lambda: albums_router.remove_album_item(album.id, ASSET, None, reader, db),
    ):
        with pytest.raises(APIError) as raised:
            call()
        assert raised.value.status_code == 404


def test_private_album_is_not_readable_by_other_users():
    album = _album(is_system=False)
    db = _AlbumDB(album, assets={album.id: album})
    with pytest.raises(APIError) as raised:
        albums_router.get_album(album.id, actor=_actor(OTHER, "user"), db=db)
    assert raised.value.status_code == 404


class _AssetAccessDB:
    def __init__(self, asset, *, public=True):
        self.asset = asset
        self.public = public

    def get(self, _model, _key):
        return self.asset

    def scalar(self, _stmt):
        return "anchor-id" if self.public else None


def _asset(*, owner=OWNER, status="active"):
    return SimpleNamespace(id=ASSET, owner_user_id=owner, status=status)


def test_public_photo_can_be_read_but_not_mutated_by_another_user():
    asset = _asset(status="active")
    db = _AssetAccessDB(asset, public=True)
    reader = _actor(OTHER, "user")
    assert media_router.get_owned_asset(db, reader, ASSET, allow_public=True) is asset
    with pytest.raises(APIError) as raised:
        media_router.get_owned_asset(db, reader, ASSET)  # mutating routes default allow_public=False
    assert raised.value.status_code == 404


def test_public_photo_permission_depends_on_system_album_membership():
    asset = _asset()
    reader = _actor(OTHER, "user")
    with pytest.raises(APIError) as raised:
        media_router.get_owned_asset(_AssetAccessDB(asset, public=False), reader, ASSET, allow_public=True)
    assert raised.value.status_code == 404
    # Super administrators and the photo's owner retain their normal access.
    assert media_router.get_owned_asset(_AssetAccessDB(asset, public=False), _actor(OWNER, "user"), ASSET) is asset
    assert media_router.get_owned_asset(_AssetAccessDB(asset, public=False), _actor("admin-2", "super_admin"), ASSET) is asset


def test_trashed_public_photo_is_not_publicly_readable():
    asset = _asset(status="trashed")
    with pytest.raises(APIError) as raised:
        media_router.get_owned_asset(_AssetAccessDB(asset, public=True), _actor(OTHER, "user"), ASSET, allow_public=True)
    assert raised.value.status_code == 404


def _detail_asset():
    now = utcnow()
    return SimpleNamespace(
        id=ASSET, owner_user_id=OWNER, created_by_user_id=OWNER, media_type="image", title="神奈川冲浪里",
        story_text="描述", location_name=None, tags=["浮世绘"], is_favorite=False, status="active", source="upload",
        width=2400, height=1613, duration_ms=None, original_bytes=1024, mime_original="image/jpeg",
        original_filename="wave.jpg", sha256_original="abc", original_object_id="obj-original", auto_compressed=False,
        compression_meta={}, captured_at=None, camera_make=None, camera_model=None, lens=None, exposure={},
        gps_lat=None, gps_lng=None, source_device_id=None, source_label=None, source_ref=None,
        ai_labels=[], ai_caption=None, ai_score=None, ai_narrative=None, deleted_at=None, purge_after=None,
        created_at=now, updated_at=now,
    )


def _detail_db():
    pub = SimpleNamespace(id="public-album", name="全站公共精选", is_system=True)
    private = SimpleNamespace(id="admin-private", name="管理员的私人相册", is_system=False)
    clip = SimpleNamespace(
        id="clip-1", asset_id=ASSET, title="我的语音", text="不应向公众展示的备注", source="tts", status="ready",
        duration_ms=1000, byte_size=10, format="mp3", sample_rate_hz=16000, channels=1, provider=None,
        error_code=None, created_at=utcnow(),
    )
    calls = []

    class DB:
        def scalars(self, _stmt):
            calls.append(_stmt)
            return iter([pub, private] if len(calls) == 1 else [clip])

    return DB()


def test_asset_detail_for_public_viewer_hides_private_albums_and_voice_notes():
    out = media_router.asset_detail(_detail_db(), _detail_asset(), SimpleNamespace(id=OTHER, role="user"))
    assert [a["id"] for a in out["albums"]] == ["public-album"]
    assert out["albums"][0]["is_system"] is True
    assert out["voice_clips"] == []


def test_asset_detail_for_owner_keeps_their_private_album_links_and_voice_notes():
    out = media_router.asset_detail(_detail_db(), _detail_asset(), SimpleNamespace(id=OWNER, role="super_admin"))
    assert [a["id"] for a in out["albums"]] == ["public-album", "admin-private"]
    assert [c["id"] for c in out["voice_clips"]] == ["clip-1"]


class _ProxyDB:
    def __init__(self, asset, public):
        self.asset = asset
        self.public = public
        self.scalar_calls = 0

    def get(self, _model, _key):
        return self.asset

    def scalar(self, _stmt):
        self.scalar_calls += 1
        # First scalar is the active-collaborator lookup, second is public membership.
        return "public-anchor" if (self.public and self.scalar_calls >= 2) else None


def test_device_proxy_can_see_public_album_photo_without_becoming_a_collaborator():
    device = SimpleNamespace(id="device-1", owner_user_id="device-owner")
    asset = SimpleNamespace(id=ASSET, owner_user_id=OWNER, status="active", media_type="image", source_device_id=None)
    assert devices_router._asset_visible_to_device(_ProxyDB(asset, public=True), device, ASSET) is asset
    assert devices_router._asset_visible_to_device(_ProxyDB(asset, public=False), device, ASSET) is None


def test_linking_system_album_flushes_link_before_config_validation(monkeypatch):
    """SessionLocal disables autoflush; validation must see the new device-album link."""
    import asyncio

    album = _album(is_system=True)
    device = SimpleNamespace(id="temp-device", owner_user_id=OTHER)
    cfg = SimpleNamespace(settings={}, version=1, updated_by_user_id=None, updated_at=None)
    actor = _actor(OTHER, "user")
    request = SimpleNamespace(headers={}, client=SimpleNamespace(host="127.0.0.1"))
    seen = {}

    class DB:
        flushed = False
        committed = False
        added_link = False

        def get(self, model, key):
            from app.models import Album, DeviceAlbum

            if model is Album:
                return album
            if model is DeviceAlbum:
                if self.added_link:
                    assert self.flushed, "the new link must be flushed before reading it back"
                return None
            return None

        def add(self, obj):
            from app.models import DeviceAlbum

            if isinstance(obj, DeviceAlbum):
                self.added_link = True

        def flush(self):
            self.flushed = True

        def scalar(self, _stmt):
            return cfg

        def commit(self):
            self.committed = True

    db = DB()
    monkeypatch.setattr(devices_router, "_get_device", lambda *a, **k: (device, "owner"))

    async def notify(*_a, **_k):
        return None

    monkeypatch.setattr(devices_router.hub, "notify", notify)

    def validate(_db, settings, device_id):
        assert _db.flushed, "link must be written before settings validation"
        seen["sources"] = settings["playback"]["sources"]
        seen["version"] = cfg.version
        return settings

    monkeypatch.setattr(devices_router, "validate_device_settings", validate)
    out = asyncio.run(
        devices_router.link_device_album(device.id, devices_router.AlbumLinkIn(album_id=album.id), request, actor, db)
    )
    assert out == {"ok": True, "album_id": album.id, "config_version": 2}
    assert seen == {"sources": [{"album_id": album.id, "weight": 1}], "version": 1}
    assert db.flushed and db.committed


class _PlaybackDB:
    def __init__(self, rows):
        self.rows = rows

    def execute(self, _stmt):
        return SimpleNamespace(all=lambda: list(self.rows))

    def scalars(self, _stmt):
        return iter([])


def _play_asset(asset_id, created_at, favorite=False):
    return SimpleNamespace(id=asset_id, created_at=created_at, is_favorite=favorite)


def _playback_cfg(order, sources, **extra):
    return {
        "playback": {
            "order": order,
            "sources": sources,
            "no_repeat_last": 0,
            "history_today_first": False,
            "favorites_boost": 1,
            **extra,
        }
    }


def test_sequential_playback_follows_selected_album_order_then_curated_order():
    from datetime import datetime, timedelta, timezone
    from app.services import device_sync

    now = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)
    # Creation time is deliberately the reverse of curated album order.
    a1 = _play_asset("a1", now + timedelta(seconds=3))
    a2 = _play_asset("a2", now + timedelta(seconds=2))
    b1 = _play_asset("b1", now + timedelta(seconds=1))
    assets = [a1, a2, b1]
    rows = [("album-a", "a1", 0), ("album-a", "a2", 1), ("album-b", "b1", 0)]
    db = _PlaybackDB(rows)
    device = SimpleNamespace(id="dev-order")
    state = SimpleNamespace(current_asset_id=None)
    cfg = _playback_cfg("sequential", [{"album_id": "album-a", "weight": 1}, {"album_id": "album-b", "weight": 3}])

    first, _, _ = device_sync._pick_asset(db, device, state, cfg, assets, now)
    assert first.id == "a1", "first selected album's first curated item must play first"
    state.current_asset_id = "a1"
    second, _, _ = device_sync._pick_asset(db, device, state, cfg, assets, now)
    assert second.id == "a2", "curated item order inside an album must win over creation time"
    state.current_asset_id = "a2"
    third, _, _ = device_sync._pick_asset(db, device, state, cfg, assets, now)
    assert third.id == "b1"
    state.current_asset_id = "b1"
    wrapped, _, _ = device_sync._pick_asset(db, device, state, cfg, assets, now)
    assert wrapped.id == "a1"

    # Moving album-b in front of album-a changes the sequential order.
    state.current_asset_id = None
    cfg2 = _playback_cfg("sequential", [{"album_id": "album-b", "weight": 1}, {"album_id": "album-a", "weight": 1}])
    reordered, _, _ = device_sync._pick_asset(db, device, state, cfg2, assets, now)
    assert reordered.id == "b1"
    assert [a.id for a in device_sync.order_assets_sequential(db, cfg, assets)] == ["a1", "a2", "b1"]


def test_weighted_playback_uses_selected_album_weights():
    from datetime import datetime, timezone
    from app.services import device_sync

    now = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)
    a = _play_asset("light", now)
    b = _play_asset("heavy", now)
    db = _PlaybackDB([("album-light", "light", 0), ("album-heavy", "heavy", 0)])
    cfg = _playback_cfg("weighted", [{"album_id": "album-light", "weight": 1}, {"album_id": "album-heavy", "weight": 9}])
    state = SimpleNamespace(current_asset_id=None)
    picks = [device_sync._pick_asset(db, SimpleNamespace(id=f"device-{i}"), state, cfg, [a, b], now)[0].id for i in range(240)]
    assert picks.count("heavy") > 160, f"higher-weight album should be selected more often: {picks.count('heavy')}/240"
    assert picks.count("light") > 5


class _EmptyScalars(list):
    def unique(self):
        return self


def test_media_picker_scope_includes_only_public_system_photos_opt_in():
    from sqlalchemy.dialects import postgresql
    from app.routers import media as media_router

    captured = {}

    class DB:
        def scalars(self, stmt):
            captured["sql"] = str(stmt.compile(dialect=postgresql.dialect()))
            return _EmptyScalars()

    common = dict(status="active", media_type="image", favorite=None, q=None, tag=None, album_id=None, cursor=None, limit=100, actor=_actor(OTHER, "user"))
    media_router.list_media(**common, include_public=False, db=DB())
    assert "media_assets.owner_user_id =" in captured["sql"]
    assert "albums.is_system" not in captured["sql"]

    media_router.list_media(**common, include_public=True, db=DB())
    sql = captured["sql"]
    assert " OR " in sql and "media_assets.owner_user_id =" in sql
    # Public discovery requires membership in a system album AND active status.
    assert "albums.is_system IS true" in sql
    assert "media_assets.status =" in sql
    assert "FROM album_items JOIN albums ON albums.id = album_items.album_id" in sql


def test_media_picker_public_album_filter_is_limited_to_system_album():
    from types import SimpleNamespace
    from sqlalchemy.dialects import postgresql
    from app.errors import APIError
    from app.routers import media as media_router

    class DB:
        def __init__(self, album):
            self.album = album

        def get(self, _model, _key):
            return self.album

        def scalars(self, stmt):
            self.last_sql = str(stmt.compile(dialect=postgresql.dialect()))
            return _EmptyScalars()

    common = dict(status="active", media_type="image", favorite=None, q=None, tag=None, cursor=None, limit=100, actor=_actor(OTHER, "user"))
    public = SimpleNamespace(id="pub", owner_user_id=OWNER, is_system=True)
    db = DB(public)
    assert media_router.list_media(**common, album_id="pub", include_public=True, db=db)["items"] == []
    assert "JOIN album_items" in db.last_sql
    private = SimpleNamespace(id="prv", owner_user_id=OWNER, is_system=False)
    with pytest.raises(APIError) as raised:
        media_router.list_media(**common, album_id="prv", include_public=True, db=DB(private))
    assert raised.value.status_code == 404
    # Without the discovery opt-in, even a system album is not accessible via the old owner path.
    with pytest.raises(APIError) as raised:
        media_router.list_media(**common, album_id="pub", include_public=False, db=DB(public))
    assert raised.value.status_code == 404


# ---------------------------------------------------------------------------
# Batched album serialization regression coverage (SQLite, no network/PG).
# ---------------------------------------------------------------------------


@compiles(JSONB, "sqlite")
def _compile_jsonb_for_sqlite(element, compiler, **kw):  # pragma: no cover - dialect glue
    return "JSON"


ALBUM_BASE_TIME = datetime(2025, 1, 1, tzinfo=timezone.utc)


def _aw_time(day: int = 0, hours: int = 0) -> datetime:
    return ALBUM_BASE_TIME + timedelta(days=day, hours=hours)


def _aw_user(db: Session, email: str, *, role: str = "user") -> User:
    row = User(email=email, password_hash="x", display_name=email.split("@")[0], role=role)
    db.add(row)
    db.flush()
    return row


def _aw_asset(
    db: Session,
    owner: User,
    title: str,
    *,
    day: int,
    status: str = "active",
    media_type: str = "image",
) -> MediaAsset:
    row = MediaAsset(
        owner_user_id=owner.id,
        original_object_id=uuid.uuid4().hex,
        preview_object_id=("preview-" + uuid.uuid4().hex) if media_type == "image" else None,
        original_filename=f"{title}.jpg",
        mime_original="image/jpeg",
        original_bytes=100,
        sha256_original=uuid.uuid4().hex,
        title=title,
        status=status,
        media_type=media_type,
        created_at=_aw_time(day=day),
        updated_at=_aw_time(day=day),
    )
    db.add(row)
    db.flush()
    return row


def _aw_album(
    db: Session,
    owner: User,
    name: str,
    *,
    day: int,
    is_system: bool = False,
    cover_asset_id: str | None = None,
) -> Album:
    row = Album(
        owner_user_id=owner.id,
        name=name,
        is_system=is_system,
        cover_asset_id=cover_asset_id,
        created_at=_aw_time(day=day),
        updated_at=_aw_time(day=day),
    )
    db.add(row)
    db.flush()
    return row


def _aw_item(
    db: Session,
    album: Album,
    asset_id: str,
    position: int,
    *,
    added_hours: int = 0,
) -> AlbumItem:
    row = AlbumItem(
        album_id=album.id,
        asset_id=asset_id,
        position=position,
        added_at=_aw_time(hours=added_hours),
    )
    db.add(row)
    db.flush()
    return row


def _aw_device(db: Session, owner: User, name: str, hardware_id: str) -> Device:
    row = Device(
        owner_user_id=owner.id,
        created_by_user_id=owner.id,
        name=name,
        hardware_id=hardware_id,
        status="active",
    )
    db.add(row)
    db.flush()
    return row


@pytest.fixture()
def album_world():
    """Mixed system / owned / shared albums over an isolated in-memory SQLite DB."""
    engine = create_engine(
        "sqlite+pysqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    db = Session(engine, autoflush=False, expire_on_commit=False)

    admin = _aw_user(db, "admin@albums.test", role="super_admin")
    owner = _aw_user(db, "owner@albums.test")
    other = _aw_user(db, "other@albums.test")
    sharer = _aw_user(db, "sharer@albums.test")

    p_owner1 = _aw_asset(db, owner, "owner-1", day=1)
    p_owner2 = _aw_asset(db, owner, "owner-2", day=2)
    p_owner3 = _aw_asset(db, owner, "owner-3", day=3)
    p_trashed = _aw_asset(db, owner, "trashed", day=4, status="trashed")
    p_audio = _aw_asset(db, owner, "voice", day=5, media_type="audio")
    p_public_ref = _aw_asset(db, other, "public-ref", day=5)
    p_other_private = _aw_asset(db, other, "other-private", day=6)
    p_sharer = _aw_asset(db, sharer, "sharer-photo", day=7)
    p_admin = _aw_asset(db, admin, "admin-photo", day=8)

    sys_a = _aw_album(db, admin, "A · 公共精选", day=1, is_system=True)
    sys_b = _aw_album(db, admin, "B · 公共精选", day=2, is_system=True)
    owner_system = _aw_album(db, owner, "C · 自建公共", day=3, is_system=True)
    shared_album = _aw_album(db, sharer, "共享相册", day=5)
    other_shared_album = _aw_album(db, other, "他人的共享相册", day=4)
    not_shared_album = _aw_album(db, other, "未共享给当前用户", day=6)
    mine_new = _aw_album(db, owner, "我的新相册", day=3, cover_asset_id=p_owner3.id)
    mine_audio = _aw_album(db, owner, "含语音封面", day=2, cover_asset_id=p_audio.id)
    mine_old = _aw_album(db, owner, "我的旧相册", day=1, cover_asset_id=p_trashed.id)
    other_private = _aw_album(db, other, "他人的私密相册", day=7)
    removed_album = _aw_album(db, sharer, "已移除协作者相册", day=8)

    # System albums: all active assets are visible; trashed and orphan items are not.
    _aw_item(db, sys_a, p_public_ref.id, 0)
    _aw_item(db, sys_a, p_admin.id, 1)
    _aw_item(db, sys_a, p_trashed.id, 2)
    _aw_item(db, sys_a, "missing-asset", 3)
    _aw_item(db, sys_b, p_admin.id, 0)
    _aw_item(db, sys_b, p_trashed.id, 1)
    _aw_item(db, owner_system, p_owner3.id, 0)
    _aw_item(db, owner_system, p_trashed.id, 1)

    # Owner album: owned + public reference + other's private + trashed + orphan.
    _aw_item(db, mine_old, p_owner2.id, 2)
    _aw_item(db, mine_old, p_owner1.id, 0)
    _aw_item(db, mine_old, p_public_ref.id, 1)
    _aw_item(db, mine_old, p_other_private.id, 3)
    _aw_item(db, mine_old, p_trashed.id, 4)
    _aw_item(db, mine_old, "missing-asset", 5)
    # Explicit cover is valid and visible but is not one of the album's items.
    _aw_item(db, mine_new, p_owner2.id, 0)
    _aw_item(db, mine_new, p_public_ref.id, 1)
    _aw_item(db, mine_new, p_other_private.id, 2)
    # Audio cover must keep the preview URL (gallery images are image-only).
    _aw_item(db, mine_audio, p_owner1.id, 0)

    # Shared album owned by the sharer: public reference, actor's own photo,
    # album owner's photo, other's private photo, trashed item, missing cover.
    _aw_item(db, shared_album, p_public_ref.id, 0, added_hours=2)
    _aw_item(db, shared_album, p_owner1.id, 0, added_hours=1)
    _aw_item(db, shared_album, p_sharer.id, 1)
    _aw_item(db, shared_album, p_other_private.id, 2)
    _aw_item(db, shared_album, p_trashed.id, 3)
    shared_album.cover_asset_id = "ghost-cover"

    _aw_item(db, other_shared_album, p_owner1.id, 0)
    _aw_item(db, other_shared_album, p_other_private.id, 1)
    _aw_item(db, other_shared_album, p_public_ref.id, 2)
    _aw_item(db, other_shared_album, p_sharer.id, 3)
    _aw_item(db, other_shared_album, p_trashed.id, 4)

    _aw_item(db, not_shared_album, p_owner1.id, 0)
    _aw_item(db, other_private, p_other_private.id, 0)
    _aw_item(db, other_private, p_public_ref.id, 1)
    _aw_item(db, other_private, p_sharer.id, 2)
    _aw_item(db, other_private, p_trashed.id, 3)
    _aw_item(db, removed_album, p_sharer.id, 0)

    shared_device = _aw_device(db, sharer, "共享设备", "hw-shared")
    db.add(DeviceCollaborator(device_id=shared_device.id, user_id=owner.id, role="viewer", status="active"))
    db.add(DeviceAlbum(device_id=shared_device.id, album_id=shared_album.id))
    db.add(DeviceAlbum(device_id=shared_device.id, album_id=other_shared_album.id))

    removed_device = _aw_device(db, sharer, "已移除设备", "hw-removed")
    db.add(DeviceCollaborator(device_id=removed_device.id, user_id=owner.id, role="viewer", status="removed"))
    db.add(DeviceAlbum(device_id=removed_device.id, album_id=removed_album.id))

    other_device = _aw_device(db, other, "未共享设备", "hw-other")
    db.add(DeviceAlbum(device_id=other_device.id, album_id=not_shared_album.id))
    db.commit()

    world = SimpleNamespace(
        engine=engine,
        db=db,
        admin=admin,
        owner=owner,
        other=other,
        sharer=sharer,
        p_owner1=p_owner1,
        p_owner2=p_owner2,
        p_owner3=p_owner3,
        p_trashed=p_trashed,
        p_audio=p_audio,
        p_public_ref=p_public_ref,
        p_other_private=p_other_private,
        p_sharer=p_sharer,
        p_admin=p_admin,
        sys_a=sys_a,
        sys_b=sys_b,
        owner_system=owner_system,
        shared_album=shared_album,
        other_shared_album=other_shared_album,
        not_shared_album=not_shared_album,
        mine_new=mine_new,
        mine_audio=mine_audio,
        mine_old=mine_old,
        other_private=other_private,
        removed_album=removed_album,
    )
    try:
        yield world
    finally:
        db.close()
        engine.dispose()


def _aw_actor(user: User) -> SimpleNamespace:
    return SimpleNamespace(user=SimpleNamespace(id=user.id, role=user.role))


def _aw_albums_by_id(payload: dict) -> dict[str, dict]:
    return {item["id"]: item for item in payload["items"]}


def test_list_albums_keeps_mixed_visibility_counts_covers_order_and_urls(album_world):
    w = album_world
    actor = _aw_actor(w.owner)
    payload = albums_router.list_albums(actor=actor, db=w.db)
    albums = payload["items"]
    # System albums sort by name; personal/shared albums follow newest first.
    assert [a["name"] for a in albums] == [
        "A · 公共精选", "B · 公共精选", "C · 自建公共",
        "共享相册", "他人的共享相册", "我的新相册", "含语音封面", "我的旧相册",
    ]
    assert w.other_private.id not in {a["id"] for a in albums}
    assert w.not_shared_album.id not in {a["id"] for a in albums}
    assert w.removed_album.id not in {a["id"] for a in albums}
    by_id = _aw_albums_by_id(payload)
    expected = {
        w.sys_a.id: (2, w.p_public_ref.id, False),
        w.sys_b.id: (1, w.p_admin.id, False),
        w.owner_system.id: (1, w.p_owner3.id, True),
        w.shared_album.id: (3, w.p_owner1.id, False),
        w.other_shared_album.id: (3, w.p_owner1.id, False),
        w.mine_new.id: (2, w.p_owner3.id, True),
        w.mine_audio.id: (1, w.p_audio.id, True),
        w.mine_old.id: (3, w.p_owner1.id, True),
    }
    for album_id, (count, cover, can_edit) in expected.items():
        row = by_id[album_id]
        assert row["item_count"] == count, row["name"]
        assert row["cover_asset_id"] == cover, row["name"]
        assert row["can_edit"] is can_edit, row["name"]
        assert "items" not in row
        assert set(row) == {
            "id", "name", "description", "cover_asset_id", "is_system", "can_edit",
            "item_count", "created_at", "updated_at", "cover_url",
        }
    # The list uses the compact 960px WebP gallery image for image covers, while
    # audio covers (no gallery image) keep the existing preview URL.
    assert by_id[w.mine_new.id]["cover_url"] == f"/api/v1/media/{w.p_owner3.id}/gallery"
    assert by_id[w.mine_old.id]["cover_url"] == f"/api/v1/media/{w.p_owner1.id}/gallery"
    assert by_id[w.sys_b.id]["cover_url"] == f"/api/v1/media/{w.p_admin.id}/gallery"
    assert by_id[w.mine_audio.id]["cover_url"] == f"/api/v1/media/{w.p_audio.id}/preview"

    # The same serializer keeps the previous preview URL for single-album detail
    # callers (and include_items stays untouched: full asset summaries, original order).
    detail = albums_router.get_album(w.mine_old.id, actor=actor, db=w.db)
    assert detail["cover_asset_id"] == w.p_owner1.id
    assert detail["cover_url"] == f"/api/v1/media/{w.p_owner1.id}/preview"
    assert detail["item_count"] == 3
    assert [a["id"] for a in detail["items"]] == [w.p_owner1.id, w.p_public_ref.id, w.p_owner2.id]
    assert "thumbnail_url" in detail["items"][0] and "preview_url" in detail["items"][0]

    # Same-position items sort by added_at (shared album: owner1 before public_ref).
    shared = by_id[w.shared_album.id]
    assert shared["cover_asset_id"] == w.p_owner1.id
    detail_shared_denied = True
    with pytest.raises(APIError) as raised:
        albums_router.get_album(w.shared_album.id, actor=actor, db=w.db)
    assert raised.value.status_code == 404
    assert detail_shared_denied


def test_list_albums_per_actor_permissions_and_include_items_order(album_world):
    w = album_world
    owner_actor = _aw_actor(w.owner)

    # Newest personal album: explicit valid cover not in items; order by position.
    detail = albums_router.get_album(w.mine_new.id, actor=owner_actor, db=w.db)
    assert detail["cover_asset_id"] == w.p_owner3.id
    assert detail["cover_url"] == f"/api/v1/media/{w.p_owner3.id}/preview"
    assert [a["id"] for a in detail["items"]] == [w.p_owner2.id, w.p_public_ref.id]

    # Invalid explicit cover (trashed) falls back to the first visible item.
    detail_old = albums_router.get_album(w.mine_old.id, actor=owner_actor, db=w.db)
    assert detail_old["cover_asset_id"] == w.p_owner1.id

    # System album: another user can read it, cannot edit it.
    detail_sys = albums_router.get_album(w.sys_b.id, actor=owner_actor, db=w.db)
    assert detail_sys["can_edit"] is False
    assert [a["id"] for a in detail_sys["items"]] == [w.p_admin.id]

    # Private album of another user stays hidden.
    with pytest.raises(APIError) as raised:
        albums_router.get_album(w.other_private.id, actor=owner_actor, db=w.db)
    assert raised.value.status_code == 404

    # Different actor: own private/shared/unshared albums, system albums still first.
    other_payload = albums_router.list_albums(actor=_aw_actor(w.other), db=w.db)
    other_albums = other_payload["items"]
    assert [a["name"] for a in other_albums] == [
        "A · 公共精选", "B · 公共精选", "C · 自建公共",
        "他人的私密相册", "未共享给当前用户", "他人的共享相册",
    ]
    other_by_id = _aw_albums_by_id(other_payload)
    # other sees own active items in their private album, not the sharer's photo.
    assert other_by_id[w.other_private.id]["item_count"] == 2
    assert other_by_id[w.other_private.id]["cover_asset_id"] == w.p_other_private.id
    # An album owned by other, containing only the actor's (owner's) hidden photo:
    # for `other` the owner's photo is not visible; empty album is still listed.
    assert other_by_id[w.not_shared_album.id]["item_count"] == 0
    assert other_by_id[w.not_shared_album.id]["cover_asset_id"] is None
    assert other_by_id[w.not_shared_album.id]["cover_url"] is None
    assert other_by_id[w.other_shared_album.id]["item_count"] == 2
    assert other_by_id[w.other_shared_album.id]["cover_asset_id"] == w.p_other_private.id

    # Super admin sees every active asset in any album and can edit everything.
    admin_payload = albums_router.list_albums(actor=_aw_actor(w.admin), db=w.db)
    assert [a["name"] for a in admin_payload["items"]] == ["A · 公共精选", "B · 公共精选", "C · 自建公共"]
    assert all(a["can_edit"] for a in admin_payload["items"])
    admin_detail = albums_router.get_album(w.mine_old.id, actor=_aw_actor(w.admin), db=w.db)
    assert admin_detail["item_count"] == 4  # trashed + orphan excluded, other's private included
    assert [a["id"] for a in admin_detail["items"]] == [
        w.p_owner1.id, w.p_public_ref.id, w.p_owner2.id, w.p_other_private.id,
    ]


def _count_queries(engine, fn):
    statements: list[str] = []

    def before_cursor_execute(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", before_cursor_execute)
    try:
        result = fn()
    finally:
        event.remove(engine, "before_cursor_execute", before_cursor_execute)
    return result, statements


def test_list_albums_query_count_is_constant_at_production_shape(album_world):
    w = album_world
    actor = _aw_actor(w.owner)
    small, small_queries = _count_queries(w.engine, lambda: albums_router.list_albums(actor=actor, db=w.db))
    assert len(small["items"]) == 8
    # 4 album/collaborator lookups + items + assets + system membership, all bulk.
    assert len(small_queries) == 7, [q.splitlines()[0] for q in small_queries]
    assert not any("media_assets.id =" in q and "IN" not in q for q in small_queries)

    # Grow to 28 extra albums x 55 items = 1540 items, mirroring the live shape
    # (28 albums / 1547 album_items) without adding a single extra asset query.
    extra_albums = []
    for index in range(28):
        album = _aw_album(w.db, w.owner, f"批量相册-{index:02d}", day=30 + index)
        extra_albums.append(album)
    batch_assets = [_aw_asset(w.db, w.owner, f"batch-{i}", day=40 + i) for i in range(55)]
    w.db.add_all([
        AlbumItem(album_id=album.id, asset_id=asset.id, position=position, added_at=_aw_time(hours=position))
        for album in extra_albums
        for position, asset in enumerate(batch_assets)
    ])
    w.db.commit()

    started = time.perf_counter()
    large, large_queries = _count_queries(w.engine, lambda: albums_router.list_albums(actor=actor, db=w.db))
    elapsed_ms = (time.perf_counter() - started) * 1000
    assert len(large["items"]) == 8 + 28
    assert len(large_queries) == len(small_queries) == 7, [q.splitlines()[0] for q in large_queries]
    assert not any("db.get" in q for q in large_queries)
    # No SQL is issued per album item: the seven statements are identical in count.
    assert sum("album_items" in q for q in large_queries) == 2
    assert sum("media_assets" in q for q in large_queries) == 1
    print(f"list_albums 28 extra albums/1540 items: queries={len(large_queries)} elapsed={elapsed_ms:.1f}ms")

    # All 28 new albums have the correct count (55 visible items each).
    by_id = _aw_albums_by_id(large)
    for album in extra_albums:
        assert by_id[album.id]["item_count"] == 55
        assert by_id[album.id]["cover_asset_id"] == batch_assets[0].id
        assert by_id[album.id]["cover_url"] == f"/api/v1/media/{batch_assets[0].id}/gallery"


def test_get_albums_http_response_shape_is_backward_compatible(album_world):
    w = album_world
    app = FastAPI()
    install_error_handlers(app)
    app.include_router(albums_router.router)

    def _db_override():
        yield w.db

    app.dependency_overrides[get_db] = _db_override
    app.dependency_overrides[get_current_actor] = lambda: Actor(user=w.owner)
    client = TestClient(app)

    response = client.get("/api/v1/albums")
    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"items"}
    assert [a["name"] for a in body["items"]][:3] == ["A · 公共精选", "B · 公共精选", "C · 自建公共"]
    listed = _aw_albums_by_id(body)
    assert listed[w.mine_old.id]["item_count"] == 3
    assert listed[w.mine_old.id]["cover_url"] == f"/api/v1/media/{w.p_owner1.id}/gallery"

    detail = client.get(f"/api/v1/albums/{w.mine_old.id}")
    assert detail.status_code == 200
    detail_body = detail.json()
    assert detail_body["cover_url"] == f"/api/v1/media/{w.p_owner1.id}/preview"
    assert [a["id"] for a in detail_body["items"]] == [w.p_owner1.id, w.p_public_ref.id, w.p_owner2.id]

    denied = client.get(f"/api/v1/albums/{w.other_private.id}")
    assert denied.status_code == 404
