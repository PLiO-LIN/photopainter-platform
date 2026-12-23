"""Validation and apply logic for reusable, user-owned playback queue templates.

The template is a saved selection (whole albums + individually pinned photos).  Applying it
snapshots that selection into the normal ``DeviceConfig.settings.playback`` document, so the
device sync engine never needs to consult a template at playback time.  This keeps deleting a
template harmless to devices and keeps legacy device configs untouched.
"""
from __future__ import annotations

import copy

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..deps import iso
from ..errors import APIError
from ..models import (
    Album,
    Device,
    DeviceAlbum,
    DeviceCollaborator,
    DeviceConfig,
    DeviceConfigRevision,
    DeviceState,
    MediaAsset,
    PlaybackQueueTemplate,
    User,
    utcnow,
)
from .public_albums import asset_in_system_album

MAX_ALBUM_IDS = 50
MAX_ASSET_IDS = 500


def clean_template_name(raw: str | None) -> str:
    name = (raw or "").strip()
    if not name:
        raise APIError(422, "TEMPLATE_NAME_REQUIRED", "请填写队列模板名称")
    if len(name) > 60:
        raise APIError(422, "TEMPLATE_NAME_TOO_LONG", "队列模板名称不能超过 60 个字符")
    return name


def _dedupe_ids(values) -> list[str]:
    """Strip, drop empties and dedupe while keeping the first occurrence's position."""
    out: list[str] = []
    seen: set[str] = set()
    for value in values or []:
        if not isinstance(value, str):
            raise APIError(422, "INVALID_QUEUE_SELECTION", "相册和照片 ID 必须是字符串")
        item = value.strip()
        if not item or item in seen:
            continue
        seen.add(item)
        out.append(item)
    return out


def album_usable_by_user(user: User, album: Album | None) -> bool:
    """A queue may reference the user's own albums or public/system albums (read-only)."""
    if album is None:
        return False
    if album.is_system or album.owner_user_id == user.id:
        return True
    return user.role == "super_admin"


def asset_usable_by_user(db: Session, user: User, asset: MediaAsset | None) -> bool:
    """A queue may pin the user's own active photos or public/system-album photos."""
    if asset is None or asset.status != "active" or asset.media_type != "image":
        return False
    if asset.owner_user_id == user.id or user.role == "super_admin":
        return True
    return asset_in_system_album(db, asset.id)


def validate_template_selection(
    db: Session, user: User, album_ids, asset_ids
) -> tuple[list[str], list[str]]:
    """Strict save-time validation: reject foreign/missing/invalid refs, dedupe repeats."""
    albums = _dedupe_ids(album_ids)
    assets = _dedupe_ids(asset_ids)
    if len(albums) > MAX_ALBUM_IDS:
        raise APIError(422, "TOO_MANY_QUEUE_ALBUMS", f"一个队列最多选择 {MAX_ALBUM_IDS} 个相册")
    if len(assets) > MAX_ASSET_IDS:
        raise APIError(422, "TOO_MANY_QUEUE_ASSETS", f"一个队列最多选择 {MAX_ASSET_IDS} 张单张照片")
    if not albums and not assets:
        raise APIError(422, "EMPTY_QUEUE", "至少选择一个相册或一张照片")
    invalid_albums: list[str] = []
    for album_id in albums:
        if not album_usable_by_user(user, db.get(Album, album_id)):
            invalid_albums.append(album_id)
    invalid_assets: list[str] = []
    for asset_id in assets:
        asset = db.get(MediaAsset, asset_id)
        if not asset_usable_by_user(db, user, asset):
            invalid_assets.append(asset_id)
    if invalid_albums or invalid_assets:
        raise APIError(
            422,
            "INVALID_QUEUE_REFERENCE",
            "所选相册或照片不存在，或你无权在播放队列中使用",
            details={"album_ids": invalid_albums, "asset_ids": invalid_assets},
        )
    return albums, assets


def device_can_pin_asset(db: Session, device: Device, asset: MediaAsset | None) -> bool:
    """Whether a pinned photo can actually be delivered to this device.

    Mirrors the device visibility rules: the owner's own active photos, public system-album
    photos, and active collaborators' uploads that belong to this device.  Anything else is
    skipped on apply so a template can never widen what a device is allowed to show.
    """
    if asset is None or asset.status != "active" or asset.media_type != "image":
        return False
    if asset.owner_user_id == device.owner_user_id:
        return True
    if asset_in_system_album(db, asset.id):
        return True
    if asset.source_device_id == device.id:
        collaborator = db.scalar(
            select(DeviceCollaborator).where(
                DeviceCollaborator.device_id == device.id,
                DeviceCollaborator.user_id == asset.owner_user_id,
                DeviceCollaborator.status == "active",
            )
        )
        return collaborator is not None
    return False


def apply_template_to_device(
    db: Session,
    actor_user: User,
    template: PlaybackQueueTemplate,
    device: Device,
    *,
    expected_version: int | None = None,
) -> dict:
    """Snapshot a template's selections into a device's persisted playback settings.

    Only ``playback.sources`` and ``playback.asset_ids`` are replaced.  Everything else —
    order, weights of untouched fields, scenes, history options, display config — is preserved.
    The current display plan is intentionally untouched: the new queue applies to future
    selections, not to the picture already on the frame.
    """
    from . import device_sync
    from .settings import validate_device_settings

    device_sync.ensure_device_config_state(db, device)
    cfg = db.scalar(
        select(DeviceConfig).where(DeviceConfig.device_id == device.id).with_for_update()
    )
    if cfg is None:
        raise APIError(409, "CONFIG_UNAVAILABLE", "设备配置暂不可用，请稍后重试")
    if expected_version is not None and expected_version != cfg.version:
        raise APIError(
            409,
            "CONFIG_VERSION_CONFLICT",
            "该相框的播放配置已被其他操作更新，请刷新后重试",
            details={"current_version": cfg.version, "expected_version": expected_version},
        )

    # Revalidate at apply time: the template may have been saved before a photo was
    # trashed, an album deleted, or a public album entry removed.
    skipped_albums: list[str] = []
    skipped_assets: list[str] = []
    valid_album_ids: list[str] = []
    for album_id in _dedupe_ids(template.album_ids or []):
        album = db.get(Album, album_id)
        if not album_usable_by_user(actor_user, album):
            skipped_albums.append(album_id)
            continue
        # Apply is the only path that links a template album into the device's linked set.
        # Every album that passes the user check above is one this manager may link (public or
        # their own; super_admin keeps their existing override).
        link = db.get(DeviceAlbum, (device.id, album_id))
        if link is None:
            db.add(
                DeviceAlbum(
                    device_id=device.id,
                    album_id=album_id,
                    added_by_user_id=actor_user.id,
                )
            )
        valid_album_ids.append(album_id)

    valid_asset_ids: list[str] = []
    for asset_id in _dedupe_ids(template.asset_ids or []):
        asset = db.get(MediaAsset, asset_id)
        if not device_can_pin_asset(db, device, asset):
            skipped_assets.append(asset_id)
            continue
        valid_asset_ids.append(asset_id)

    if not valid_album_ids and not valid_asset_ids:
        raise APIError(
            422,
            "EMPTY_QUEUE",
            "模板里的相册和照片已失效，或这台相框无法使用这些照片",
            details={"skipped_album_ids": skipped_albums, "skipped_asset_ids": skipped_assets},
        )

    db.flush()
    old_settings = copy.deepcopy(cfg.settings or {})
    settings = copy.deepcopy(old_settings)
    playback = settings.get("playback")
    if not isinstance(playback, dict):
        playback = {}
        settings["playback"] = playback
    playback["sources"] = [{"album_id": album_id, "weight": 1} for album_id in valid_album_ids]
    playback["asset_ids"] = valid_asset_ids
    validated = validate_device_settings(db, settings, device.id)

    cfg.version += 1
    cfg.settings = validated
    cfg.schema_version = 1
    cfg.updated_by_user_id = actor_user.id
    cfg.updated_at = utcnow()
    db.add(
        DeviceConfigRevision(
            device_id=device.id,
            version=cfg.version,
            settings=validated,
            updated_by_user_id=actor_user.id,
        )
    )
    db.flush()
    eligible = device_sync._eligible_assets(db, device, validated)
    state = db.get(DeviceState, device.id)
    played = validated.get("playback") or {}
    return {
        "ok": True,
        "saved": True,
        "template_id": template.id,
        "template_name": template.name,
        "device_id": device.id,
        "device_name": device.name,
        "config_version": cfg.version,
        "applied_version": state.config_applied_version if state else 0,
        "pending": bool(state and cfg.version > state.config_applied_version),
        "playback": {
            "order": played.get("order") or "weighted",
            "sources": played.get("sources") or [],
            "asset_ids": played.get("asset_ids") or [],
        },
        "eligible_count": len(eligible),
        "skipped_album_ids": skipped_albums,
        "skipped_asset_ids": skipped_assets,
        "updated_at": iso(cfg.updated_at),
        "message": "播放队列已保存到相框配置，将用于后续轮播选片；当前画面不会立即更换。",
    }
