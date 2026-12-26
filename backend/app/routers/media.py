from __future__ import annotations

import base64
from datetime import timedelta

from fastapi import APIRouter, Depends, File, Form, Query, Request, Response, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import Text, and_, cast, func, or_, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..config import settings
from ..db import get_db
from ..deps import Actor, client_ip, get_current_actor, get_current_user, iso
from ..errors import APIError, forbidden, not_found
from ..models import Frame, MediaAsset, StorageObject, User, VoiceClip, utcnow
from ..ratelimit import enforce as rl_enforce
from ..services import gallery_images
from ..services import media as media_service
from ..services.public_albums import asset_ids_in_system_albums
from ..services import quota as quota_service
from ..services.settings import get_setting
from ..services.storage import issue_object_url, object_delete_files, purge_media, read_object

router = APIRouter(prefix="/api/v1", tags=["media"])


def asset_summary(asset: MediaAsset) -> dict:
    return {
        "id": asset.id, "media_type": asset.media_type, "title": asset.title,
        "story_text": asset.story_text, "location_name": asset.location_name,
        "tags": asset.tags or [], "is_favorite": asset.is_favorite,
        "status": asset.status, "source": asset.source,
        "width": asset.width, "height": asset.height, "duration_ms": asset.duration_ms,
        "original_bytes": asset.original_bytes, "mime_original": asset.mime_original,
        "original_filename": asset.original_filename,
        "created_at": iso(asset.created_at), "updated_at": iso(asset.updated_at),
        "captured_at": iso(asset.captured_at),
        "deleted_at": iso(asset.deleted_at), "purge_after": iso(asset.purge_after),
        "auto_compressed": asset.auto_compressed,
        "thumbnail_url": f"/api/v1/media/{asset.id}/thumbnail" if asset.media_type == "image" else None,
        "gallery_url": f"/api/v1/media/{asset.id}/gallery" if asset.media_type == "image" else None,
        "preview_url": f"/api/v1/media/{asset.id}/preview" if asset.media_type == "image" else f"/api/v1/media/{asset.id}/content",
        "original_url": f"/api/v1/media/{asset.id}/original",
        "content_url": f"/api/v1/media/{asset.id}/content",
        "ai_labels": asset.ai_labels or [], "ai_caption": asset.ai_caption,
    }


def asset_detail(db: Session, asset: MediaAsset, viewer: User | None = None) -> dict:
    data = asset_summary(asset)
    data.update({
        "sha256_original": asset.sha256_original,
        "compression_meta": asset.compression_meta or {},
        "camera_make": asset.camera_make, "camera_model": asset.camera_model,
        "lens": asset.lens, "exposure": asset.exposure or {},
        "gps_lat": asset.gps_lat, "gps_lng": asset.gps_lng,
        "source_device_id": asset.source_device_id, "source_label": asset.source_label,
        "source_ref": asset.source_ref, "created_by_user_id": asset.created_by_user_id,
        "ai_score": asset.ai_score, "ai_narrative": asset.ai_narrative,
        "has_original_object": bool(asset.original_object_id),
    })
    from ..models import AlbumItem, Album
    albums = list(db.scalars(select(Album).join(AlbumItem, AlbumItem.album_id == Album.id).where(AlbumItem.asset_id == asset.id)))
    # A recipient of a public-album photo must not discover the owner's other,
    # private albums (or listen to their voice clips) through the asset detail.
    is_owner_or_admin = viewer is None or asset.owner_user_id == viewer.id or viewer.role == "super_admin"
    if viewer is not None and viewer.role != "super_admin":
        # Reference albums owned by the viewer are useful (and safe) to show;
        # albums owned by other users must stay hidden unless they are public.
        albums = [a for a in albums if a.is_system or getattr(a, "owner_user_id", None) == getattr(viewer, "id", None)]
    data["albums"] = [{"id": a.id, "name": a.name, "is_system": a.is_system} for a in albums]
    clips = list(db.scalars(select(VoiceClip).where(VoiceClip.asset_id == asset.id, VoiceClip.deleted_at.is_(None)).order_by(VoiceClip.created_at.desc())))
    data["voice_clips"] = [voice_public(c) for c in clips] if is_owner_or_admin else []
    return data


def voice_public(clip: VoiceClip) -> dict:
    return {
        "id": clip.id, "asset_id": clip.asset_id, "title": clip.title, "text": clip.text,
        "source": clip.source, "status": clip.status, "duration_ms": clip.duration_ms,
        "byte_size": clip.byte_size, "format": clip.format, "sample_rate_hz": clip.sample_rate_hz,
        "channels": clip.channels, "provider": clip.provider, "error_code": clip.error_code,
        "created_at": iso(clip.created_at),
        "content_url": f"/api/v1/voice/{clip.id}/content" if clip.status == "ready" else None,
    }


def get_owned_asset(
    db: Session,
    actor: Actor,
    asset_id: str,
    *,
    allow_trashed: bool = True,
    allow_purged: bool = False,
    allow_public: bool = False,
) -> MediaAsset:
    asset = db.get(MediaAsset, asset_id)
    if asset is None:
        raise not_found("Media")
    if asset.owner_user_id != actor.user.id and actor.user.role != "super_admin":
        # Photos curated into a site-wide system album are read-only for other
        # users.  Mutating routes keep allow_public=False and remain owner-only.
        from ..services.public_albums import asset_in_system_album
        if not (allow_public and asset.status == "active" and asset_in_system_album(db, asset.id)):
            raise not_found("Media")
    if asset.status == "purged" and not allow_purged:
        raise APIError(410, "ASSET_PURGED", "This asset has been permanently purged")
    if asset.status == "trashed" and not allow_trashed:
        raise APIError(410, "ASSET_TRASHED", "This asset is in trash")
    return asset


def _parse_bool(v: str | None) -> bool | None:
    if v is None or v == "":
        return None
    return v.lower() in ("1", "true", "yes", "on")


@router.post("/media", status_code=201)
async def upload_media(
    request: Request,
    file: UploadFile = File(...),
    title: str = Form(""),
    story: str = Form(""),
    album_id: str | None = Form(None),
    auto_compress: str | None = Form(None),
    tags: str | None = Form(None),
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    # The site administrator also performs bulk curation of the public library;
    # allow that account a larger hourly upload budget without weakening the
    # spam guard for ordinary members.
    upload_limit = 5000 if actor.user.role == "super_admin" else 120
    rl_enforce(f"upload:{actor.user.id}", upload_limit, 3600, "上传过于频繁，请稍后再试")
    filename = file.filename or "upload.bin"
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    ctype = (file.content_type or "").lower()
    lim = get_setting(db, "limits") or {}
    hard_cap = max(int(lim.get("image_bytes", settings.max_image_bytes)), int(lim.get("audio_bytes", settings.max_audio_bytes)))
    data = await file.read(hard_cap + 1)
    await file.close()
    if len(data) > hard_cap:
        raise APIError(413, "PAYLOAD_TOO_LARGE", "文件超出大小限制", details={"max_bytes": hard_cap})
    if not data:
        raise APIError(422, "EMPTY_FILE", "不能上传空文件")
    audio_like = ctype.startswith("audio/") or ext in media_service.AUDIO_EXTS
    tag_list = [t.strip() for t in (tags or "").split(",") if t.strip()][:20]
    if audio_like:
        asset = media_service.create_audio_asset(
            db, uploader=actor.user, data=data, filename=filename, content_type=file.content_type,
            title=title, story=story, source="upload", created_by_user_id=actor.user.id, album_id=album_id,
        )
    else:
        asset = media_service.create_image_asset(
            db, uploader=actor.user, data=data, filename=filename, content_type=file.content_type,
            title=title, story=story, source="upload", created_by_user_id=actor.user.id,
            auto_compress=_parse_bool(auto_compress), album_id=album_id, tags=tag_list,
        )
    audit(db, action="media.upload", resource_type="media", resource_id=asset.id, user_id=actor.user.id, details={"media_type": asset.media_type, "bytes": len(data)}, ip=client_ip(request))
    db.commit()
    db.refresh(asset)
    return asset_detail(db, asset, actor.user)


@router.get("/media")
def list_media(
    status: str = Query("active"),
    media_type: str | None = Query(None),
    favorite: str | None = Query(None),
    q: str | None = Query(None, max_length=120),
    tag: str | None = Query(None, max_length=60),
    orientation: str | None = Query(None, pattern="^(landscape|portrait|square)$"),
    album_id: str | None = Query(None),
    include_public: bool = Query(False),
    cursor: str | None = Query(None),
    limit: int = Query(30, ge=1, le=100),
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    if include_public:
        # Opt-in discovery pool for share/push pickers.  It contains only the
        # caller's own assets plus active photos in site-wide public albums;
        # other users' private library items remain invisible.  Gallery and
        # management callers keep the default owner-only behaviour.
        stmt = select(MediaAsset).where(
            or_(
                MediaAsset.owner_user_id == actor.user.id,
                and_(
                    MediaAsset.status == "active",
                    MediaAsset.id.in_(asset_ids_in_system_albums()),
                ),
            )
        )
    else:
        stmt = select(MediaAsset).where(MediaAsset.owner_user_id == actor.user.id)
    if status in ("active", "trashed", "purged", "all"):
        if status != "all":
            stmt = stmt.where(MediaAsset.status == status)
    else:
        raise APIError(422, "INVALID_STATUS", "status must be active, trashed, purged or all")
    if media_type in ("image", "audio"):
        stmt = stmt.where(MediaAsset.media_type == media_type)
    if _parse_bool(favorite):
        stmt = stmt.where(MediaAsset.is_favorite == True)  # noqa: E712
    if q:
        like = "%" + q.replace("%", "\\%").replace("_", "\\_") + "%"
        stmt = stmt.where(or_(
            MediaAsset.title.ilike(like, escape="\\"),
            MediaAsset.story_text.ilike(like, escape="\\"),
            MediaAsset.location_name.ilike(like, escape="\\"),
            cast(MediaAsset.tags, Text).ilike(like, escape="\\"),
        ))
    if tag:
        stmt = stmt.where(MediaAsset.tags.contains([tag]))
    # Shape tags are derived from the stored upright dimensions, so existing
    # photos need no migration or manual tagging. A 2% tolerance keeps nearly
    # square photos in the square filter instead of calling them portrait.
    if orientation == "landscape":
        stmt = stmt.where(MediaAsset.width.is_not(None), MediaAsset.height.is_not(None), MediaAsset.width * 100 > MediaAsset.height * 102)
    elif orientation == "portrait":
        stmt = stmt.where(MediaAsset.width.is_not(None), MediaAsset.height.is_not(None), MediaAsset.height * 100 > MediaAsset.width * 102)
    elif orientation == "square":
        stmt = stmt.where(
            MediaAsset.width.is_not(None), MediaAsset.height.is_not(None),
            MediaAsset.width * 100 <= MediaAsset.height * 102,
            MediaAsset.height * 100 <= MediaAsset.width * 102,
        )
    if album_id:
        from ..models import Album, AlbumItem
        album = db.get(Album, album_id)
        can_read_album = album is not None and (
            album.owner_user_id == actor.user.id
            or (include_public and album.is_system)
        )
        if not can_read_album:
            raise not_found("Album")
        stmt = stmt.join(AlbumItem, AlbumItem.asset_id == MediaAsset.id).where(AlbumItem.album_id == album_id)
    offset = 0
    if cursor:
        try:
            offset = max(0, int(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode()))
        except Exception:
            raise APIError(400, "INVALID_CURSOR", "Invalid pagination cursor")
    stmt = stmt.order_by(MediaAsset.created_at.desc(), MediaAsset.id.desc()).offset(offset).limit(limit + 1)
    rows = list(db.scalars(stmt).unique())
    has_more = len(rows) > limit
    rows = rows[:limit]
    next_cursor = base64.urlsafe_b64encode(str(offset + limit).encode()).decode().rstrip("=") if has_more else None
    return {"items": [asset_summary(a) for a in rows], "next_cursor": next_cursor, "limit": limit}


@router.get("/media/{asset_id}")
def get_media(asset_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=True, allow_purged=True, allow_public=True)
    return asset_detail(db, asset, actor.user)


class MediaPatch(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    story_text: str | None = Field(default=None, max_length=2000)
    location_name: str | None = Field(default=None, max_length=120)
    tags: list[str] | None = None
    is_favorite: bool | None = None
    captured_at: str | None = None


@router.patch("/media/{asset_id}")
def patch_media(asset_id: str, payload: MediaPatch, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=False)
    if asset.media_type != "image":
        raise APIError(422, "NOT_AN_IMAGE", "Only photo metadata can be edited here")
    if payload.title is not None:
        asset.title = payload.title.strip()[:120]
    if payload.story_text is not None:
        asset.story_text = payload.story_text.strip()[:2000]
    if payload.location_name is not None:
        asset.location_name = payload.location_name.strip()[:120] or None
    if payload.tags is not None:
        asset.tags = [str(t).strip()[:40] for t in payload.tags if str(t).strip()][:20]
    if payload.is_favorite is not None:
        asset.is_favorite = bool(payload.is_favorite)
    if payload.captured_at is not None:
        try:
            from datetime import datetime
            asset.captured_at = datetime.fromisoformat(payload.captured_at.replace("Z", "+00:00"))
        except Exception:
            raise APIError(422, "INVALID_DATE", "captured_at must be ISO-8601")
    audit(db, action="media.update", resource_type="media", resource_id=asset.id, user_id=actor.user.id, details={"fields": [k for k, v in payload.model_dump().items() if v is not None]}, ip=client_ip(request))
    db.commit(); db.refresh(asset)
    return asset_detail(db, asset, actor.user)


@router.delete("/media/{asset_id}")
def trash_media(asset_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=True)
    if asset.status == "trashed":
        return {"ok": True, "already_trashed": True, "asset": asset_summary(asset)}
    if asset.status != "active":
        raise APIError(409, "ASSET_NOT_ACTIVE", "Asset cannot be trashed from its current state")
    days = int((get_setting(db, "retention") or {}).get("trash_days", 14))
    now = utcnow()
    asset.status = "trashed"; asset.deleted_at = now; asset.purge_after = now + timedelta(days=days)
    audit(db, action="media.trash", resource_type="media", resource_id=asset.id, user_id=actor.user.id, details={"purge_after_days": days}, ip=client_ip(request))
    db.commit(); db.refresh(asset)
    return {"ok": True, "asset": asset_summary(asset), "quota": quota_service.quota_state(db, actor.user)}


@router.post("/media/{asset_id}/restore")
def restore_media(asset_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=True)
    if asset.status == "active":
        return {"ok": True, "asset": asset_summary(asset)}
    if asset.status != "trashed":
        raise APIError(409, "ASSET_NOT_RESTORABLE", "This asset can no longer be restored")
    asset.status = "active"; asset.deleted_at = None; asset.purge_after = None
    audit(db, action="media.restore", resource_type="media", resource_id=asset.id, user_id=actor.user.id, ip=client_ip(request))
    db.commit(); db.refresh(asset)
    return {"ok": True, "asset": asset_summary(asset)}


@router.post("/media/{asset_id}/purge")
def purge_media_endpoint(asset_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=True, allow_purged=True)
    if asset.status == "purged":
        return {"ok": True, "already_purged": True, "quota": quota_service.quota_state(db, actor.user)}
    if asset.status != "trashed":
        raise APIError(409, "MUST_TRASH_FIRST", "Move the asset to trash before purging")
    freed_estimate = sum(o.size_bytes for o in db.scalars(select(StorageObject).where(StorageObject.media_id == asset.id, StorageObject.state == "active")))
    changed = purge_media(db, asset)
    audit(db, action="media.purge", resource_type="media", resource_id=asset.id, user_id=actor.user.id, details={"freed_bytes": freed_estimate, "objects": len(changed)}, ip=client_ip(request))
    db.commit()
    object_delete_files(db, changed)
    db.refresh(actor.user)
    return {"ok": True, "freed_bytes": freed_estimate, "quota": quota_service.quota_state(db, actor.user)}


def _serve_object(db: Session, object_id: str | None, *, cache: str = "private, max-age=300") -> Response:
    if not object_id:
        raise not_found("Object")
    obj = db.get(StorageObject, object_id)
    if obj is None:
        raise not_found("Object")
    data = read_object(db, obj)
    return Response(content=data, media_type=obj.content_type, headers={"Cache-Control": cache, "X-Content-Type-Options": "nosniff"})


@router.get("/media/{asset_id}/thumbnail")
def media_thumbnail(asset_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=True, allow_public=True)
    if asset.media_type != "image":
        raise APIError(404, "THUMBNAIL_NOT_AVAILABLE", "Audio has no thumbnail")
    return _serve_object(db, asset.thumb_object_id)


@router.get("/media/{asset_id}/preview")
def media_preview(asset_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=True, allow_public=True)
    if asset.media_type == "image":
        return _serve_object(db, asset.preview_object_id)
    return _serve_object(db, asset.preview_object_id)


@router.get("/media/{asset_id}/gallery")
def media_gallery(asset_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    """A light, uncropped wall image. The original and preview stay untouched."""
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=True, allow_public=True)
    if asset.media_type != "image" or not asset.preview_object_id:
        raise APIError(404, "GALLERY_IMAGE_NOT_AVAILABLE", "This media has no gallery image")
    obj = db.get(StorageObject, asset.preview_object_id)
    if obj is None:
        raise not_found("Object")
    try:
        data = gallery_images.get_gallery_variant(
            obj.id, obj.sha256, lambda: read_object(db, obj),
        )
    except (OSError, ValueError):
        raise APIError(422, "INVALID_GALLERY_IMAGE", "The stored preview could not be resized") from None
    return Response(content=data, media_type="image/webp", headers={
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
    })


@router.get("/media/{asset_id}/original")
def media_original(asset_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=True, allow_public=True)
    obj = db.get(StorageObject, asset.original_object_id)
    if obj is None:
        raise not_found("Object")
    data = read_object(db, obj)
    filename = (asset.original_filename or "file").replace('"', "")
    return Response(content=data, media_type=asset.mime_original, headers={
        "Content-Disposition": f"inline; filename*=UTF-8''{__import__('urllib.parse', fromlist=['quote']).quote(filename)}",
        "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff",
    })


@router.get("/media/{asset_id}/content")
def media_content(asset_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=True, allow_public=True)
    obj = db.get(StorageObject, asset.preview_object_id if asset.media_type == "audio" else asset.original_object_id)
    if obj is None:
        raise not_found("Object")
    data = read_object(db, obj)
    return Response(content=data, media_type=obj.content_type, headers={"Cache-Control": "private, max-age=300", "Accept-Ranges": "none"})


# ---------------- voice clips ----------------


@router.get("/voice")
def list_voice(actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(VoiceClip).where(VoiceClip.owner_user_id == actor.user.id, VoiceClip.deleted_at.is_(None)).order_by(VoiceClip.created_at.desc()).limit(200)))
    return {"items": [voice_public(c) for c in rows]}


@router.post("/voice", status_code=201)
async def upload_voice(
    request: Request,
    file: UploadFile = File(...),
    title: str = Form(""),
    text: str = Form(""),
    asset_id: str | None = Form(None),
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    rl_enforce(f"voice_upload:{actor.user.id}", 40, 3600, "语音上传过于频繁")
    data = await file.read(int((get_setting(db, "limits") or {}).get("audio_bytes", settings.max_audio_bytes)) + 1)
    await file.close()
    if asset_id:
        get_owned_asset(db, actor, asset_id, allow_trashed=False)
    if not data:
        raise APIError(422, "EMPTY_FILE", "不能上传空音频")
    clip = media_service.create_voice_clip(
        db, uploader=actor.user, data=data, title=title, text=text, asset_id=asset_id,
        source="upload", filename=file.filename, content_type=file.content_type,
    )
    audit(db, action="voice.upload", resource_type="voice_clip", resource_id=clip.id, user_id=actor.user.id, details={"duration_ms": clip.duration_ms}, ip=client_ip(request))
    db.commit(); db.refresh(clip)
    return voice_public(clip)


@router.get("/voice/{clip_id}")
def get_voice(clip_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    clip = db.get(VoiceClip, clip_id)
    if clip is None or clip.deleted_at is not None or (clip.owner_user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("Voice clip")
    return voice_public(clip)


@router.get("/voice/{clip_id}/content")
def voice_content(clip_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    clip = db.get(VoiceClip, clip_id)
    if clip is None or clip.deleted_at is not None or (clip.owner_user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("Voice clip")
    obj = db.get(StorageObject, clip.object_id)
    if obj is None or obj.state != "active":
        raise APIError(410, "VOICE_GONE", "Voice audio is no longer available")
    data = read_object(db, obj)
    return Response(content=data, media_type="audio/ogg", headers={"Cache-Control": "private, max-age=300", "Accept-Ranges": "none"})


@router.delete("/voice/{clip_id}")
def delete_voice(clip_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    clip = db.get(VoiceClip, clip_id)
    if clip is None or clip.deleted_at is not None or (clip.owner_user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("Voice clip")
    from ..services.storage import delete_and_release_objects
    objs = []
    for oid in (clip.object_id, clip.original_object_id):
        if oid:
            obj = db.get(StorageObject, oid)
            if obj is not None and obj.state == "active":
                objs.append(obj)
    changed = delete_and_release_objects(db, objs, reason="voice_delete")
    clip.deleted_at = utcnow(); clip.status = "deleted"
    audit(db, action="voice.delete", resource_type="voice_clip", resource_id=clip.id, user_id=actor.user.id)
    db.commit()
    object_delete_files(db, changed)
    return {"ok": True}
