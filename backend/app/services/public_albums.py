"""Visibility helpers for the site-wide public/system albums.

Albums marked ``is_system`` are owned and curated by an administrator, but are
read-only and linkable by every signed-in user.  These helpers are deliberately
small and shared so media reads, queue rendering and the web proxy all agree on
what counts as public.
"""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Album, AlbumItem, DeviceAlbum


def asset_ids_in_system_albums():
    """Selectable asset ids that belong to at least one public/system album."""
    return (
        select(AlbumItem.asset_id)
        .join(Album, Album.id == AlbumItem.album_id)
        .where(Album.is_system.is_(True))
    )


def asset_ids_in_device_system_albums(device_id: str):
    """Selectable asset ids from public/system albums currently linked to a device."""
    return (
        select(AlbumItem.asset_id)
        .join(Album, Album.id == AlbumItem.album_id)
        .join(DeviceAlbum, DeviceAlbum.album_id == Album.id)
        .where(Album.is_system.is_(True), DeviceAlbum.device_id == device_id)
    )


def asset_ids_in_device_linked_public_albums(device_id: str):
    """Public asset ids reachable through *any* album linked to a device.

    A personal album may contain reference-only entries pointing at public photos
    (no copy is made and no quota is consumed).  Those saved public photos must
    join the candidate pool when that personal album is linked to a device.
    Assets that have since left the public library are deliberately excluded.
    """
    return (
        select(AlbumItem.asset_id)
        .join(DeviceAlbum, DeviceAlbum.album_id == AlbumItem.album_id)
        .where(
            DeviceAlbum.device_id == device_id,
            AlbumItem.asset_id.in_(asset_ids_in_system_albums()),
        )
    )


def asset_in_system_album(db: Session, asset_id: str) -> bool:
    return db.scalar(
        asset_ids_in_system_albums().where(AlbumItem.asset_id == asset_id).limit(1)
    ) is not None


def asset_ids_in_system_albums_many(db: Session, asset_ids) -> set[str]:
    """Return the supplied asset ids that belong to at least one public album.

    This is the batched form of :func:`asset_in_system_album` for callers that
    render many albums/items at once.  It always executes at most one query,
    regardless of the number of ids, so visibility checks do not turn into an
    N+1 of their own.
    """
    ids = {str(asset_id) for asset_id in asset_ids if asset_id}
    if not ids:
        return set()
    return set(db.scalars(asset_ids_in_system_albums().where(AlbumItem.asset_id.in_(ids))))


def asset_can_be_referenced_in_album(db: Session, user, asset) -> bool:
    """Whether an album may link this asset without copying or charging quota.

    Owners may add their own active photos.  Every signed-in user may also link
    active photos from site-wide public albums by reference.  The same test
    backs cover selection so a saved public photo can become the album cover.
    """
    if asset is None or asset.status != "active":
        return False
    if asset.owner_user_id == user.id:
        return True
    if getattr(asset, "media_type", None) != "image":
        return False
    return asset_in_system_album(db, asset.id)
