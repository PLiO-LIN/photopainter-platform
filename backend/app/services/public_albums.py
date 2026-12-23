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


def asset_in_system_album(db: Session, asset_id: str) -> bool:
    return db.scalar(
        asset_ids_in_system_albums().where(AlbumItem.asset_id == asset_id).limit(1)
    ) is not None
