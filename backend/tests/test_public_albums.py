"""Regression tests for the site-wide, administrator-owned public albums.

These are network/database-free unit checks.  The full HTTP flow is exercised
against the deployed service (admin editor / ordinary-user read-only viewer).
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.errors import APIError
from app.models import utcnow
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
