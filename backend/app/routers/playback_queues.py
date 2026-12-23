"""Per-user playback queue templates and applying them to a controlled device."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import Actor, client_ip, get_current_actor, iso, require_device_role
from ..errors import APIError, not_found
from ..models import (
    Album,
    AlbumItem,
    MediaAsset,
    PlaybackQueueTemplate,
    utcnow,
)
from ..services import playback_queues as queue_service
from ..ws_hub import hub

router = APIRouter(prefix="/api/v1/playback-templates", tags=["playback-templates"])


class PlaybackTemplateIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    album_ids: list[str] = Field(default_factory=list, max_length=50)
    asset_ids: list[str] = Field(default_factory=list, max_length=500)


class PlaybackTemplatePatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    album_ids: list[str] | None = Field(default=None, max_length=50)
    asset_ids: list[str] | None = Field(default=None, max_length=500)
    expected_version: int | None = Field(default=None, ge=1)


class PlaybackTemplateApplyIn(BaseModel):
    device_id: str = Field(min_length=1, max_length=36)
    expected_version: int | None = Field(default=None, ge=1)


def _owned_template(db: Session, actor: Actor, template_id: str) -> PlaybackQueueTemplate:
    row = db.get(PlaybackQueueTemplate, template_id)
    # Templates are private.  Even a super administrator cannot read or change
    # somebody else's queue through this API.
    if row is None or row.owner_user_id != actor.user.id:
        raise not_found("Playback template")
    return row


def _album_brief(db: Session, album: Album) -> dict:
    rows = db.execute(
        select(AlbumItem.asset_id)
        .join(MediaAsset, MediaAsset.id == AlbumItem.asset_id)
        .where(
            AlbumItem.album_id == album.id,
            MediaAsset.status == "active",
            MediaAsset.media_type == "image",
        )
        .order_by(AlbumItem.position, AlbumItem.added_at)
    ).all()
    item_ids = [row[0] for row in rows]
    cover_id = album.cover_asset_id if album.cover_asset_id else (item_ids[0] if item_ids else None)
    return {
        "id": album.id,
        "name": album.name,
        "is_system": bool(album.is_system),
        "item_count": len(item_ids),
        "cover_url": f"/api/v1/media/{cover_id}/thumbnail" if cover_id else None,
    }


def _asset_brief(asset: MediaAsset) -> dict:
    is_image = asset.media_type == "image"
    return {
        "id": asset.id,
        "media_type": asset.media_type,
        "title": asset.title,
        "is_favorite": bool(asset.is_favorite),
        "created_at": iso(asset.created_at),
        "captured_at": iso(asset.captured_at),
        "thumbnail_url": f"/api/v1/media/{asset.id}/thumbnail" if is_image else None,
        "preview_url": f"/api/v1/media/{asset.id}/preview" if is_image else f"/api/v1/media/{asset.id}/content",
    }


def _template_public(db: Session, actor: Actor, row: PlaybackQueueTemplate) -> dict:
    """Persist raw ids for lossless editing; resolved lists only expose still-usable refs."""
    albums = []
    for album_id in row.album_ids or []:
        album = db.get(Album, album_id)
        if queue_service.album_usable_by_user(actor.user, album):
            albums.append(_album_brief(db, album))
    assets = []
    for asset_id in row.asset_ids or []:
        asset = db.get(MediaAsset, asset_id)
        if queue_service.asset_usable_by_user(db, actor.user, asset):
            assets.append(_asset_brief(asset))
    return {
        "id": row.id,
        "name": row.name,
        "version": row.version,
        "album_ids": list(row.album_ids or []),
        "asset_ids": list(row.asset_ids or []),
        "albums": albums,
        "assets": assets,
        "created_at": iso(row.created_at),
        "updated_at": iso(row.updated_at),
    }


@router.get("")
def list_playback_templates(actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    rows = list(
        db.scalars(
            select(PlaybackQueueTemplate)
            .where(PlaybackQueueTemplate.owner_user_id == actor.user.id)
            .order_by(PlaybackQueueTemplate.updated_at.desc(), PlaybackQueueTemplate.created_at.desc())
        )
    )
    return {"items": [_template_public(db, actor, row) for row in rows]}


@router.post("", status_code=201)
def create_playback_template(
    payload: PlaybackTemplateIn,
    request: Request,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    name = queue_service.clean_template_name(payload.name)
    albums, assets = queue_service.validate_template_selection(
        db, actor.user, payload.album_ids, payload.asset_ids
    )
    row = PlaybackQueueTemplate(
        owner_user_id=actor.user.id,
        name=name,
        album_ids=albums,
        asset_ids=assets,
        version=1,
    )
    db.add(row)
    db.flush()
    audit(
        db,
        action="playback_template.create",
        resource_type="playback_queue_template",
        resource_id=row.id,
        user_id=actor.user.id,
        details={"album_count": len(albums), "asset_count": len(assets)},
        ip=client_ip(request),
    )
    db.commit()
    db.refresh(row)
    return _template_public(db, actor, row)


@router.get("/{template_id}")
def get_playback_template(
    template_id: str,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    return _template_public(db, actor, _owned_template(db, actor, template_id))


@router.patch("/{template_id}")
def update_playback_template(
    template_id: str,
    payload: PlaybackTemplatePatch,
    request: Request,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    row = _owned_template(db, actor, template_id)
    fields = payload.model_fields_set
    if payload.expected_version is not None and payload.expected_version != row.version:
        raise APIError(
            409,
            "TEMPLATE_VERSION_CONFLICT",
            "队列模板已被其他操作修改，请刷新后重试",
            details={"current_version": row.version, "expected_version": payload.expected_version},
        )
    changed = False
    if "name" in fields:
        if payload.name is None:
            raise APIError(422, "TEMPLATE_NAME_REQUIRED", "请填写队列模板名称")
        row.name = queue_service.clean_template_name(payload.name)
        changed = True
    if "album_ids" in fields or "asset_ids" in fields:
        albums_in = (payload.album_ids or []) if "album_ids" in fields else (row.album_ids or [])
        assets_in = (payload.asset_ids or []) if "asset_ids" in fields else (row.asset_ids or [])
        albums, assets = queue_service.validate_template_selection(
            db, actor.user, albums_in, assets_in
        )
        row.album_ids = albums
        row.asset_ids = assets
        changed = True
    if not changed:
        raise APIError(422, "EMPTY_UPDATE", "请提供要修改的名称或队列选择")
    row.version += 1
    row.updated_at = utcnow()
    db.flush()
    audit(
        db,
        action="playback_template.update",
        resource_type="playback_queue_template",
        resource_id=row.id,
        user_id=actor.user.id,
        details={
            "version": row.version,
            "fields": [f for f in ("name", "album_ids", "asset_ids") if f in fields],
            "album_count": len(row.album_ids or []),
            "asset_count": len(row.asset_ids or []),
        },
        ip=client_ip(request),
    )
    db.commit()
    db.refresh(row)
    return _template_public(db, actor, row)


@router.delete("/{template_id}")
def delete_playback_template(
    template_id: str,
    request: Request,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    row = _owned_template(db, actor, template_id)
    # Deleting a template only forgets the saved selection.  Albums, photos and
    # any device playback snapshot stay exactly as they are.
    audit(
        db,
        action="playback_template.delete",
        resource_type="playback_queue_template",
        resource_id=row.id,
        user_id=actor.user.id,
        details={"name": row.name},
        ip=client_ip(request),
    )
    db.delete(row)
    db.commit()
    return {"ok": True, "id": template_id}


@router.post("/{template_id}/apply")
async def apply_playback_template(
    template_id: str,
    payload: PlaybackTemplateApplyIn,
    request: Request,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    row = _owned_template(db, actor, template_id)
    # Only a device owner / manager (or super admin) may change what a frame plays.
    device, _role = require_device_role(db, actor.user, payload.device_id, "manager")
    result = queue_service.apply_template_to_device(
        db, actor.user, row, device, expected_version=payload.expected_version
    )
    audit(
        db,
        action="playback_template.apply",
        resource_type="device",
        resource_id=device.id,
        user_id=actor.user.id,
        details={
            "template_id": row.id,
            "template_name": row.name,
            "config_version": result["config_version"],
            "eligible_count": result["eligible_count"],
            "skipped_album_count": len(result["skipped_album_ids"]),
            "skipped_asset_count": len(result["skipped_asset_ids"]),
        },
        ip=client_ip(request),
    )
    db.commit()
    await hub.notify(device.id, "config_updated")
    return result
