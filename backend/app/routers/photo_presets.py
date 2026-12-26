"""Read and curate the saved render preset belonging to a photo."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import Actor, client_ip, get_current_actor, iso
from ..errors import APIError, forbidden
from ..models import MediaAsset, PhotoPreset, utcnow
from ..services.photo_presets import normalize_recipe, preset_public, photo_preset_for_asset
from ..services import device_sync
from ..ws_hub import hub
from .media import get_owned_asset

router = APIRouter(prefix="/api/v1", tags=["photo-presets"])


class PhotoPresetIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    note: str = Field(default="", max_length=500)
    recipe: dict
    expected_version: int | None = Field(default=None, ge=1)


@router.get("/media/{asset_id}/photo-preset")
def get_photo_preset(asset_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    # Public-album photos are readable by any signed-in actor, but private media
    # must remain indistinguishable from a missing asset here.
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=False, allow_public=True)
    row = photo_preset_for_asset(db, asset.id)
    return {
        "preset": preset_public(row) if row is not None else None,
        # Browser editors must not offer a save action that the server will
        # reject for a public-album photo owned by somebody else.
        "editable": asset.owner_user_id == actor.user.id or actor.user.role == "super_admin",
    }


@router.put("/media/{asset_id}/photo-preset")
def put_photo_preset(
    asset_id: str,
    payload: PhotoPresetIn,
    request: Request,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=False, allow_public=True)
    if asset.media_type != "image":
        raise APIError(422, "INVALID_PHOTO_PRESET", "photo presets are only supported for images")
    if asset.owner_user_id != actor.user.id and actor.user.role != "super_admin":
        raise forbidden("Only the photo owner or a super administrator may change a photo preset")
    name = payload.name.strip()
    if not name:
        raise APIError(422, "INVALID_PHOTO_PRESET", "name must not be blank")
    recipe = normalize_recipe(payload.recipe, width=asset.width, height=asset.height)
    row = photo_preset_for_asset(db, asset.id)
    current = row.version if row is not None else 0
    if payload.expected_version is not None and payload.expected_version != current:
        raise APIError(409, "PRESET_VERSION_CONFLICT", "照片预设已被更新，请刷新后再保存", details={"current_version": current})
    if row is None:
        row = PhotoPreset(asset_id=asset.id, name=name, note=payload.note.strip(), recipe=recipe, version=1, updated_by_user_id=actor.user.id)
        db.add(row)
    else:
        row.name = name
        row.note = payload.note.strip()
        row.recipe = recipe
        row.version = current + 1
        row.updated_by_user_id = actor.user.id
        row.updated_at = utcnow()
    db.flush()
    # If this photo is on a frame right now, the saved recipe should reach the
    # glass without waiting for the next scheduled refresh.
    refresh = device_sync.enqueue_photo_preset_refresh(db, asset)
    audit(db, action="photo_preset.update", resource_type="photo_preset", resource_id=asset.id, user_id=actor.user.id,
          details={"version": row.version, "settings": {"orientation_deg": recipe["orientation_deg"], **recipe["template_params"]}}, ip=client_ip(request))
    db.commit()
    db.refresh(row)
    for item in refresh:
        if item.get("queued"):
            hub.notify_background(item["device_id"], "preset_updated")
    return {"preset": preset_public(row), "asset": {"id": asset.id, "width": asset.width, "height": asset.height}, "refresh": refresh}
