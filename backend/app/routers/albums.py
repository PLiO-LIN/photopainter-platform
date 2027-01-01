from __future__ import annotations

from copy import deepcopy

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import Actor, client_ip, get_current_actor, iso
from ..errors import APIError, not_found
from ..models import Album, AlbumItem, DeviceAlbum, DeviceConfig, DeviceConfigRevision, MediaAsset, utcnow
from ..services.public_albums import (
    asset_can_be_referenced_in_album,
    asset_ids_in_system_albums_many,
    asset_in_system_album,
)
from ..services.settings import validate_device_settings
from .media import asset_summary

router = APIRouter(prefix="/api/v1/albums", tags=["albums"])


def _owned_album(db: Session, actor: Actor, album_id: str) -> Album:
    album = db.get(Album, album_id)
    if album is None or (album.owner_user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("Album")
    return album


def _asset_visible_in_album(
    db: Session,
    album: Album,
    actor: Actor,
    asset: MediaAsset,
    *,
    system_asset_ids: set[str] | None = None,
) -> bool:
    """Mirror the album read rules, including saved public-photo references.

    Own photos remain visible in a shared/linked album, and public photos saved
    by reference stay visible only while they are active in a system album.
    ``system_asset_ids`` is the optional batched result for many-asset callers;
    when omitted the single-asset lookup is kept for direct callers.
    """
    if asset.status != "active":
        return False
    if actor.user.role == "super_admin" or album.is_system:
        return True
    if asset.owner_user_id in (actor.user.id, album.owner_user_id):
        return True
    if system_asset_ids is not None:
        return asset.id in system_asset_ids
    return asset_in_system_album(db, asset.id)


def _needs_system_membership(album: Album, actor: Actor, asset: MediaAsset) -> bool:
    """Whether this asset's album visibility depends on public-album membership."""
    if asset.status != "active":
        return False
    if actor.user.role == "super_admin" or album.is_system:
        return False
    return asset.owner_user_id not in (actor.user.id, album.owner_user_id)


def _album_payloads(
    db: Session,
    albums: list[Album],
    actor: Actor,
    include_items: bool = False,
    gallery_covers: bool = False,
) -> list[dict]:
    """Serialize one or many albums using a number of queries independent of items.

    All album items, their assets (plus explicit cover assets) and the public
    album membership needed by the visibility rule are fetched in bulk.  The
    result is identical to calling the old per-album serializer: same order
    (position, added_at), active-only counts, explicit-cover validation with
    first-visible fallback, and the owner/admin edit flag.
    """
    if not albums:
        return []
    album_by_id = {album.id: album for album in albums}
    item_rows = list(db.execute(
        select(AlbumItem.album_id, AlbumItem.asset_id)
        .where(AlbumItem.album_id.in_(list(album_by_id)))
        .order_by(AlbumItem.album_id, AlbumItem.position, AlbumItem.added_at)
    ))
    asset_ids = {row.asset_id for row in item_rows}
    asset_ids.update(album.cover_asset_id for album in albums if album.cover_asset_id)
    assets: dict = {}
    if asset_ids:
        if include_items:
            assets = {
                asset.id: asset
                for asset in db.scalars(select(MediaAsset).where(MediaAsset.id.in_(asset_ids)))
            }
        else:
            # List payloads only need identity/visibility plus the cover's type;
            # avoid hydrating full ORM rows (tags/story/JSONB) for every item.
            assets = {
                row.id: row
                for row in db.execute(
                    select(
                        MediaAsset.id,
                        MediaAsset.owner_user_id,
                        MediaAsset.status,
                        MediaAsset.media_type,
                        MediaAsset.preview_object_id,
                    ).where(MediaAsset.id.in_(asset_ids))
                )
            }

    grouped: dict[str, list[str]] = {}
    membership_candidates: set[str] = set()
    for row in item_rows:
        grouped.setdefault(row.album_id, []).append(row.asset_id)
        asset = assets.get(row.asset_id)
        if asset is not None and _needs_system_membership(album_by_id[row.album_id], actor, asset):
            membership_candidates.add(asset.id)
    for album in albums:
        asset = assets.get(album.cover_asset_id) if album.cover_asset_id else None
        if asset is not None and _needs_system_membership(album, actor, asset):
            membership_candidates.add(asset.id)
    system_asset_ids = (
        asset_ids_in_system_albums_many(db, membership_candidates)
        if membership_candidates
        else set()
    )

    out: list[dict] = []
    for album in albums:
        visible: list[MediaAsset] = []
        visible_count = 0
        first_visible: MediaAsset | None = None
        for item_asset_id in grouped.get(album.id, ()):
            asset = assets.get(item_asset_id)
            if asset is None or not _asset_visible_in_album(
                db, album, actor, asset, system_asset_ids=system_asset_ids,
            ):
                continue
            visible_count += 1
            if first_visible is None:
                first_visible = asset
            if include_items:
                visible.append(asset)
        cover_id = album.cover_asset_id or (first_visible.id if first_visible else None)
        if cover_id:
            cover_asset = assets.get(cover_id)
            if cover_asset is None or not _asset_visible_in_album(
                db, album, actor, cover_asset, system_asset_ids=system_asset_ids,
            ):
                cover_id = first_visible.id if first_visible else None
        cover_asset = assets.get(cover_id) if cover_id else None
        if (
            cover_id
            and gallery_covers
            and getattr(cover_asset, "media_type", None) == "image"
            and getattr(cover_asset, "preview_object_id", None)
        ):
            # Album cards only need a wall-sized cover; the 960px WebP gallery
            # variant is ~2-4x smaller than the 1400px preview.  Audio covers
            # (and assets without a stored preview) keep the previous URL.
            cover_url = f"/api/v1/media/{cover_id}/gallery"
        else:
            cover_url = f"/api/v1/media/{cover_id}/preview" if cover_id else None
        data = {
            "id": album.id, "name": album.name, "description": album.description,
            "cover_asset_id": cover_id, "is_system": album.is_system,
            "can_edit": album.owner_user_id == actor.user.id or actor.user.role == "super_admin",
            "item_count": visible_count, "created_at": iso(album.created_at), "updated_at": iso(album.updated_at),
            "cover_url": cover_url,
        }
        if include_items:
            data["items"] = [asset_summary(asset) for asset in visible]
        out.append(data)
    return out


def album_public(db: Session, album: Album, actor: Actor, include_items: bool = False) -> dict:
    return _album_payloads(db, [album], actor, include_items=include_items)[0]


class AlbumIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=1000)


class AlbumPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=1000)
    cover_asset_id: str | None = None


class AlbumItemsIn(BaseModel):
    asset_ids: list[str] = Field(min_length=1, max_length=500)


@router.get("")
def list_albums(actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(Album).where(Album.owner_user_id == actor.user.id).order_by(Album.created_at.desc())))
    # The site-wide public album(s) are visible to every signed-in user.  They
    # stay owned by the administrator and are shown first as the default picks.
    public_rows = list(db.scalars(select(Album).where(Album.is_system.is_(True), Album.owner_user_id != actor.user.id)))
    seen = {a.id for a in rows}
    rows.extend([a for a in public_rows if a.id not in seen])
    seen = {a.id for a in rows}
    # include albums shared via linked devices where the actor is an active collaborator
    from ..models import DeviceCollaborator
    shared_ids = [c.device_id for c in db.scalars(select(DeviceCollaborator).where(DeviceCollaborator.user_id == actor.user.id, DeviceCollaborator.status == "active"))]
    if shared_ids:
        linked = list(db.scalars(select(Album).join(DeviceAlbum, DeviceAlbum.album_id == Album.id).where(DeviceAlbum.device_id.in_(shared_ids), Album.owner_user_id != actor.user.id).distinct()))
        rows.extend([a for a in linked if a.id not in seen])
    # Public category albums are ordered by their curator-set name (the
    # numbered category titles sort reliably); personal albums stay newest first.
    system_rows = sorted((a for a in rows if a.is_system), key=lambda a: a.name)
    own_rows = sorted((a for a in rows if not a.is_system), key=lambda a: a.created_at, reverse=True)
    return {"items": _album_payloads(db, system_rows + own_rows, actor, gallery_covers=True)}


@router.post("", status_code=201)
def create_album(payload: AlbumIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    album = Album(owner_user_id=actor.user.id, name=payload.name.strip(), description=(payload.description or "").strip())
    db.add(album); db.flush()
    audit(db, action="album.create", resource_type="album", resource_id=album.id, user_id=actor.user.id, ip=client_ip(request))
    db.commit(); db.refresh(album)
    return album_public(db, album, actor, include_items=True)


@router.get("/{album_id}")
def get_album(album_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    album = db.get(Album, album_id)
    if album is None or (not album.is_system and album.owner_user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("Album")
    return album_public(db, album, actor, include_items=True)


@router.patch("/{album_id}")
def patch_album(album_id: str, payload: AlbumPatch, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    album = _owned_album(db, actor, album_id)
    if payload.name is not None:
        album.name = payload.name.strip()
    if payload.description is not None:
        album.description = payload.description.strip()
    if payload.cover_asset_id is not None:
        if payload.cover_asset_id == "":
            album.cover_asset_id = None
        else:
            a = db.get(MediaAsset, payload.cover_asset_id)
            if a is None or not asset_can_be_referenced_in_album(db, actor.user, a):
                raise APIError(422, "INVALID_COVER", "Cover asset must be your active photo or a public-album photo")
            album.cover_asset_id = a.id
    audit(db, action="album.update", resource_type="album", resource_id=album.id, user_id=actor.user.id, ip=client_ip(request))
    db.commit(); db.refresh(album)
    return album_public(db, album, actor, include_items=True)


@router.delete("/{album_id}")
def delete_album(album_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    album = _owned_album(db, actor, album_id)
    for it in list(db.scalars(select(AlbumItem).where(AlbumItem.album_id == album.id))):
        db.delete(it)
    links = list(db.scalars(select(DeviceAlbum).where(DeviceAlbum.album_id == album.id)))
    device_ids = [link.device_id for link in links]
    for link in links:
        db.delete(link)
    # The models intentionally have no ORM relationship/cascade; flush child DELETEs before
    # deleting the album row, otherwise PostgreSQL's album_items FK rejects the parent delete.
    db.flush()
    # Linked devices must also forget the removed album's playback source.  Leaving a
    # dangling source would make every later config save fail validation.
    for device_id in device_ids:
        cfg = db.scalar(select(DeviceConfig).where(DeviceConfig.device_id == device_id).with_for_update())
        if cfg is None:
            continue
        settings = deepcopy(cfg.settings or {})
        playback = settings.setdefault("playback", {})
        sources = list(playback.get("sources") or [])
        filtered = [s for s in sources if not (isinstance(s, dict) and s.get("album_id") == album.id)]
        if filtered == sources:
            continue
        playback["sources"] = filtered
        try:
            validated = validate_device_settings(db, settings, device_id)
        except APIError:
            # Never block deletion because some other pre-existing part of the
            # device config was invalid.  Healthy configs get a clean revision.
            continue
        cfg.settings = validated
        cfg.version += 1
        cfg.updated_by_user_id = actor.user.id
        cfg.updated_at = utcnow()
        db.add(DeviceConfigRevision(
            device_id=device_id,
            version=cfg.version,
            settings=validated,
            updated_by_user_id=actor.user.id,
        ))
    audit(db, action="album.delete", resource_type="album", resource_id=album.id, user_id=actor.user.id, ip=client_ip(request))
    db.delete(album)
    db.commit()
    return {"ok": True}


@router.post("/{album_id}/items")
def add_album_items(album_id: str, payload: AlbumItemsIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    album = _owned_album(db, actor, album_id)
    existing = list(db.scalars(select(AlbumItem).where(AlbumItem.album_id == album.id)))
    by_asset = {i.asset_id: i for i in existing}
    pos = max([i.position for i in existing], default=-1) + 1
    added = 0
    for aid in payload.asset_ids:
        a = db.get(MediaAsset, aid)
        if a is None or not asset_can_be_referenced_in_album(db, actor.user, a):
            raise APIError(422, "INVALID_ASSET", "Only your active photos or public-album photos can be added", details={"asset_id": aid})
        if aid in by_asset:
            continue
        db.add(AlbumItem(album_id=album.id, asset_id=aid, position=pos, added_by_user_id=actor.user.id))
        pos += 1; added += 1
    audit(db, action="album.items.add", resource_type="album", resource_id=album.id, user_id=actor.user.id, details={"added": added}, ip=client_ip(request))
    db.commit()
    return album_public(db, album, actor, include_items=True)


@router.delete("/{album_id}/items/{asset_id}")
def remove_album_item(album_id: str, asset_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    album = _owned_album(db, actor, album_id)
    item = db.scalar(select(AlbumItem).where(AlbumItem.album_id == album.id, AlbumItem.asset_id == asset_id))
    if item is None:
        raise not_found("Album item")
    db.delete(item)
    if album.cover_asset_id == asset_id:
        album.cover_asset_id = None
    audit(db, action="album.items.remove", resource_type="album", resource_id=album.id, user_id=actor.user.id, details={"asset_id": asset_id}, ip=client_ip(request))
    db.commit()
    return album_public(db, album, actor, include_items=True)
