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
