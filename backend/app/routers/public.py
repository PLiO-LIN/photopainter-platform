"""Public NFC/QR share links: guest uploads (/f) and read-only device showcases (/d)."""
from __future__ import annotations

from datetime import timedelta
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, Request, UploadFile
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..config import settings
from ..db import get_db
from ..deps import client_ip, iso
from ..errors import APIError, not_found
from ..models import (
    Device, DeviceAlbum, DeviceCollaborator, DeviceShareLink, MediaAsset, StorageObject,
    TakeoverEvent, User, utcnow,
)
from ..ratelimit import enforce as rl_enforce
from ..security import hash_token
from ..services.media import create_image_asset
from ..services.storage import issue_object_url
from ..ws_hub import hub

router = APIRouter(prefix="/api/v1/public", tags=["public"])

MAX_GUEST_IMAGE_BYTES = 20 * 1024 * 1024


def _resolve(db: Session, token: str, mode: str, *, consume: bool = False) -> tuple[DeviceShareLink, Device, User]:
    link = db.scalar(select(DeviceShareLink).where(DeviceShareLink.token_hash == hash_token(token or "")))
    if link is None or link.mode != mode:
        raise APIError(404, "SHARE_NOT_FOUND", "分享链接不存在或已失效")
    if consume:
        link = db.scalar(select(DeviceShareLink).where(DeviceShareLink.id == link.id).with_for_update())
    now = utcnow()
    if not link.enabled or link.revoked_at is not None:
        raise APIError(410, "SHARE_EXPIRED", "分享链接已被关闭")
    if link.expires_at is not None and link.expires_at <= now:
        raise APIError(410, "SHARE_EXPIRED", "分享链接已过期")
    device = db.get(Device, link.device_id)
    if device is None or device.status not in ("active", "pending"):
        raise APIError(404, "SHARE_NOT_FOUND", "分享链接所属设备已解绑")
    owner = db.get(User, device.owner_user_id)
    if owner is None or owner.status != "active":
        raise APIError(404, "SHARE_NOT_FOUND", "分享链接当前不可用")
    if consume:
        if link.max_uses is not None and link.use_count >= link.max_uses:
            raise APIError(410, "SHARE_LIMIT_REACHED", "分享链接的可用次数已用完")
        link.use_count += 1
        link.last_used_at = now
    return link, device, owner


@router.get("/f/{token}")
def public_upload_info(token: str, db: Session = Depends(get_db)):
    link, device, owner = _resolve(db, token, "f")
    return {"mode": "f", "device_name": device.name, "label": link.label, "expires_at": iso(link.expires_at),
            "max_uses": link.max_uses, "uses_remaining": (link.max_uses - link.use_count) if link.max_uses else None,
            "purpose": "给相框留下照片与一句话", "accepts": ["image/jpeg", "image/png", "image/webp"],
            "max_image_bytes": MAX_GUEST_IMAGE_BYTES, "max_message_length": 500}


@router.post("/f/{token}/upload", status_code=201)
async def public_guest_upload(token: str, request: Request, file: UploadFile = File(...), guest_name: str = Form(default=""), message: str = Form(default=""), title: str = Form(default=""), db: Session = Depends(get_db)):
    ip = client_ip(request)
    rl_enforce(f"guest_upload_ip:{ip}", 12, 600, "上传太频繁了，请稍后再试")
    link, device, owner = _resolve(db, token, "f", consume=True)
    name = (guest_name or "").strip()[:60]
    msg = (message or "").strip()[:500]
    ctype = (file.content_type or "").lower()
    if ctype not in ("image/jpeg", "image/png", "image/webp", "image/bmp"):
        # Some clients send application/octet-stream; let the decoder sniff it.
        if ctype not in ("application/octet-stream", ""):
            raise APIError(422, "UNSUPPORTED_MEDIA", "请上传 JPG、PNG 或 WebP 照片")
    data = await file.read(MAX_GUEST_IMAGE_BYTES + 1)
    if len(data) > MAX_GUEST_IMAGE_BYTES:
        raise APIError(413, "IMAGE_TOO_LARGE", "照片超出大小限制")
    if not data:
        raise APIError(422, "EMPTY_FILE", "请选择一张照片")
    t = (title or "").strip()[:120] or (f"来自 {name} 的留言" if name else "NFC 明信片")
    story = msg or ("来自 NFC 分享的一张照片" if not name else f"来自 {name} 的分享")
    asset = create_image_asset(
        db, uploader=owner, data=data, filename=(file.filename or "nfc-photo.jpg")[:160], content_type=ctype or "image/jpeg",
        title=t, story=story, source="nfc", source_label=(name or "NFC 访客")[:80], source_ref=link.id,
        source_device_id=device.id, album_id=None, tags=["nfc"],
    )
    ev = TakeoverEvent(device_id=device.id, created_by_user_id=owner.id, kind="nfc", asset_id=asset.id,
                       message_text=msg[:500], display_policy="next_only", priority=70, start_at=utcnow(), status="queued")
    db.add(ev); db.flush()
    audit(db, action="public.nfc.upload", resource_type="media", resource_id=asset.id, actor_type="guest",
          details={"share_link_id": link.id, "device_id": device.id, "takeover_id": ev.id, "guest_name": name}, ip=ip)
    db.commit()
    delivered = await hub.notify(device.id, "plan_updated")
    return {"ok": True, "asset_id": asset.id, "takeover_id": ev.id, "status": "queued", "delivered_hint": delivered,
            "message": "照片已送达，等待相框在下一次同步时显示。", "guest_name": name}


def _public_photo_url(obj_id: str | None, db: Session) -> str | None:
    if not obj_id:
        return None
    obj = db.get(StorageObject, obj_id)
    if obj is None or obj.state != "active":
        return None
    return issue_object_url(obj, ttl_seconds=1800, audience="share")["url"]


@router.get("/d/{token}")
def public_device_showcase(token: str, db: Session = Depends(get_db)):
    link, device, owner = _resolve(db, token, "d", consume=True)
    db.commit()
    now = utcnow()
    # Public photos are owner photos in linked device albums, or the owner's active library when no album is linked.
    linked = [da.album_id for da in db.scalars(select(DeviceAlbum).where(DeviceAlbum.device_id == device.id))]
    assets: list[MediaAsset] = []
    if linked:
        from ..models import AlbumItem
        ids = list(dict.fromkeys(i.asset_id for i in db.scalars(select(AlbumItem).where(AlbumItem.album_id.in_(linked)).order_by(AlbumItem.position.asc()))))
        for aid in ids[:60]:
            a = db.get(MediaAsset, aid)
            if a is not None and a.status == "active" and a.media_type == "image" and a.owner_user_id == device.owner_user_id:
                assets.append(a)
    else:
        assets = list(db.scalars(select(MediaAsset).where(MediaAsset.owner_user_id == device.owner_user_id, MediaAsset.status == "active", MediaAsset.media_type == "image").order_by(MediaAsset.created_at.desc()).limit(48)))
    # Include only current display photo if it is public-safe (owned by owner and active).
    current = None
    from ..models import DeviceState
    st = db.get(DeviceState, device.id)
    if st and st.current_asset_id:
        ca = db.get(MediaAsset, st.current_asset_id)
        if ca is not None and ca.status == "active" and ca.media_type == "image" and ca.owner_user_id == device.owner_user_id:
            current = ca
    photos = []
    seen = set()
    for a in ([current] if current else []) + assets:
        if a is None or a.id in seen:
            continue
        seen.add(a.id)
        photos.append({"id": a.id, "title": a.title, "story": a.story_text or "", "caption": a.story_text or a.title or "",
                       "captured_at": iso(a.captured_at), "created_at": iso(a.created_at),
                       "preview_url": _public_photo_url(a.preview_object_id, db)})
        if len(photos) >= 36:
            break
    return {"mode": "d", "device_name": device.name, "model": device.model, "label": link.label,
            "owner_display_name": owner.display_name, "expires_at": iso(link.expires_at),
            "uses_remaining": (link.max_uses - link.use_count) if link.max_uses else None,
            "current": photos[0] if photos and current and photos[0]["id"] == current.id else None,
            "photos": photos, "photo_count": len(photos), "generated_at": iso(now),
            "notice": "这是由设备主人分享的只读展示页；不包含账号、设备令牌或私密设置。"}
