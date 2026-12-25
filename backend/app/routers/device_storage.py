"""HTTP API for the durable photo library on a frame's SD card."""
from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import Actor, client_ip, get_current_actor
from ..errors import APIError, not_found
from ..models import (
    Device,
    DeviceCardFile,
    DeviceConfig,
    DeviceState,
    MediaAsset,
    utcnow,
)
from ..services import device_storage, render as render_service
from ..services.e6 import (
    PALETTE_PROFILES,
    SUPPORTED_DITHERS,
    decode_e6,
    preview_png_from_codes,
    preview_webp_from_codes,
)
from ..services.storage import read_object
from ..ws_hub import hub
from .devices import _get_device, _json_obj

router = APIRouter(prefix="/api/v1", tags=["device-storage"])


class CardUploadIn(BaseModel):
    asset_id: str = Field(min_length=1, max_length=64)
    dither: str | None = "spectral_fan"
    strength: float | None = Field(default=None, ge=0.0, le=2.0)
    palette_id: str | None = Field(default=None, max_length=64)


def _load_file(db: Session, device: Device, file_id: str) -> DeviceCardFile:
    row = db.scalar(
        select(DeviceCardFile).where(
            DeviceCardFile.id == file_id,
            DeviceCardFile.device_id == device.id,
        )
    )
    if row is None:
        raise not_found("Card file")
    return row


def _now() -> datetime:
    return utcnow()


@router.get("/devices/{device_id}/storage")
def get_device_storage(
    device_id: str,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    device, role = _get_device(db, actor, device_id, "viewer")
    return device_storage.storage_overview(db, device, role)


@router.post("/devices/{device_id}/storage/files", status_code=201)
async def upload_card_file(
    device_id: str,
    payload: CardUploadIn,
    request: Request,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    device, _role = _get_device(db, actor, device_id, "manager")
    device = device_storage.lock_device(db, device)
    device_storage.ensure_upload_supported(db, device)

    asset = db.get(MediaAsset, payload.asset_id)
    if not device_storage.asset_visible_for_device(db, device, asset):
        raise not_found("Media")
    if asset is not None and asset.media_type != "image":
        raise APIError(422, "NOT_AN_IMAGE", "Only images can be uploaded to the card library")
    if payload.dither is not None and payload.dither not in SUPPORTED_DITHERS:
        raise APIError(422, "INVALID_DITHER", f"dither must be one of {', '.join(SUPPORTED_DITHERS)}")
    if payload.palette_id is not None and payload.palette_id not in PALETTE_PROFILES:
        raise APIError(422, "INVALID_PALETTE", f"palette_id must be one of {', '.join(PALETTE_PROFILES)}")

    duplicate = device_storage.find_duplicate_card_file(db, device, asset.id)  # type: ignore[union-attr]
    if duplicate is not None:
        raise APIError(
            409,
            "CARD_PHOTO_EXISTS",
            "这张照片已在存储卡照片库或上传队列中",
            details={"file_id": duplicate.id, "status": duplicate.status},
        )
    device_storage.check_upload_capacity(db, device)

    cfg = db.get(DeviceConfig, device.id)
    dev_state = db.get(DeviceState, device.id)
    try:
        result = render_service.render_composition(
            db,
            asset=asset,
            owner_user_id=actor.user.id,
            config=cfg.settings if cfg is not None else None,
            dither=payload.dither or "spectral_fan",
            strength=payload.strength,
            palette_id=payload.palette_id,
            device_state=dev_state,
            author=actor.user.display_name or None,
        )
        from .studio import persist_frame

        frame = persist_frame(
            db,
            asset=asset,
            owner_user_id=actor.user.id,
            result=result,
        )
        now = _now()
        row = DeviceCardFile(
            device_id=device.id,
            frame_id=frame.id,
            asset_id=asset.id if asset is not None else None,
            sha256=frame.sha256,
            byte_size=frame.byte_size,
            filename=f"{frame.id}.e6r1",
            status="queued",
            error_code=None,
            attempts=0,
            offered_at=None,
            stored_at=None,
            created_by_user_id=actor.user.id,
            created_at=now,
            updated_at=now,
        )
        db.add(row)
        db.flush()
        device_storage.invalidate_sync_cache(db, device.id)
        audit(
            db,
            action="device.storage.upload",
            resource_type="device_card_file",
            resource_id=row.id,
            user_id=actor.user.id,
            details={
                "device_id": device.id,
                "asset_id": row.asset_id,
                "frame_id": row.frame_id,
                "sha256": row.sha256,
                "byte_size": row.byte_size,
                "dither": result.get("dither"),
                "palette_id": result.get("palette_id"),
            },
            ip=client_ip(request),
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    await hub.notify(device.id, "plan_updated")
    return device_storage.card_item_public(db, device, row)


@router.post("/devices/{device_id}/storage/files/{file_id}/retry")
async def retry_card_file(
    device_id: str,
    file_id: str,
    request: Request,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    device, _role = _get_device(db, actor, device_id, "manager")
    device = device_storage.lock_device(db, device)
    row = _load_file(db, device, file_id)
    if row.status not in device_storage.CARD_RETRYABLE_STATUSES:
        raise APIError(
            409,
            "CARD_FILE_NOT_RETRYABLE",
            "只有失败或卡内缺失的条目可以重试",
            details={"status": row.status},
        )
    now = _now()
    row.status = "queued"
    row.error_code = None
    row.stored_at = None
    row.updated_at = now
    device_storage.invalidate_sync_cache(db, device.id)
    audit(
        db,
        action="device.storage.retry",
        resource_type="device_card_file",
        resource_id=row.id,
        user_id=actor.user.id,
        details={"device_id": device.id, "frame_id": row.frame_id, "attempts": row.attempts},
        ip=client_ip(request),
    )
    db.commit()
    await hub.notify(device.id, "plan_updated")
    return device_storage.card_item_public(db, device, row)


@router.delete("/devices/{device_id}/storage/files/{file_id}", status_code=202)
async def delete_card_file(
    device_id: str,
    file_id: str,
    request: Request,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    device, _role = _get_device(db, actor, device_id, "manager")
    device = device_storage.lock_device(db, device)
    row = _load_file(db, device, file_id)
    cmd, changed = device_storage.request_file_deletion(db, device, row, actor.user, _now())
    if changed:
        device_storage.invalidate_sync_cache(db, device.id)
        audit(
            db,
            action="device.storage.delete",
            resource_type="device_card_file",
            resource_id=row.id,
            user_id=actor.user.id,
            details={
                "device_id": device.id,
                "frame_id": row.frame_id,
                "status": row.status,
                "command_id": cmd.id if cmd is not None else None,
            },
            ip=client_ip(request),
        )
        db.commit()
        await hub.notify(device.id, "command_queued")
    out = {
        "accepted": True,
        "status": row.status,
        "command_id": cmd.id if cmd is not None else row.command_id,
        "file": device_storage.card_item_public(db, device, row),
    }
    return out


@router.post("/devices/{device_id}/storage/clear", status_code=202)
async def clear_card_library(
    device_id: str,
    request: Request,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    device, _role = _get_device(db, actor, device_id, "manager")
    device = device_storage.lock_device(db, device)
    body = await _json_obj(request)
    if "confirm" in body and body.get("confirm") is not True:
        raise APIError(422, "CARD_CLEAR_NOT_CONFIRMED", "confirm must be true when provided")
    cmd, queued = device_storage.request_clear(db, device, actor.user, _now())
    device_storage.invalidate_sync_cache(db, device.id)
    audit(
        db,
        action="device.storage.clear",
        resource_type="device",
        resource_id=device.id,
        user_id=actor.user.id,
        details={"queued": queued, "command_id": cmd.id if cmd is not None else None},
        ip=client_ip(request),
    )
    db.commit()
    await hub.notify(device.id, "command_queued")
    return {"accepted": True, "queued": queued}


@router.get("/devices/{device_id}/storage/files/{file_id}/preview")
def card_file_preview(
    device_id: str,
    file_id: str,
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    device, _role = _get_device(db, actor, device_id, "viewer")
    row = _load_file(db, device, file_id)
    access = device_storage.card_descriptor_access(db, device, row, preview=True)
    if access is None:
        raise not_found("Card file")
    frame, obj = access
    try:
        data = read_object(db, obj)
    except APIError as exc:
        if exc.status_code in (404, 410):
            raise not_found("Card file") from exc
        raise
    if len(data) != device_storage.CARD_FRAME_BYTES:
        raise not_found("Card file")
    try:
        decoded = decode_e6(data)
    except Exception:
        raise not_found("Card file")

    palette = None
    if isinstance(frame.edit, dict):
        palette = frame.edit.get("palette_id")
    palette_id = palette if palette in PALETTE_PROFILES else "e6_default"
    try:
        body = preview_webp_from_codes(decoded.codes, palette_id=palette_id)
        media_type = "image/webp"
    except Exception:
        body = preview_png_from_codes(decoded.codes, palette_id=palette_id)
        media_type = "image/png"
    return Response(
        content=body,
        media_type=media_type,
        headers={
            "Cache-Control": "private, max-age=300",
            "X-Content-Type-Options": "nosniff",
        },
    )
