from __future__ import annotations

import copy
import re
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..config import settings
from ..db import get_db
from ..deps import (
    DEVICE_ROLES, ROLE_RANK, Actor, actor_from_request, client_ip, get_current_actor,
    iso, require_device_role, require_session_admin,
)
from ..errors import APIError, forbidden, not_found
from ..models import (
    Album, AlbumItem, ApiToken, AudioDelivery, Device, DeviceAlbum, DeviceAlert, DeviceCollaborator,
    DeviceCardFile, DeviceCommand, DeviceConfig, DeviceConfigRevision, DeviceEnrollment, DeviceGroup, DeviceInvitation,
    DevicePlayHistory, DeviceShareLink, DeviceState, DeviceSyncLog, DeviceTelemetry, DeviceTelemetryHourly,
    DisplayPlan, Frame, MediaAsset, ScheduledAnnouncement, SpecialDate, StorageObject, TakeoverEvent,
    User, VoiceClip, utcnow,
)
from ..ratelimit import clear as rl_clear, hit as rl_hit, enforce as rl_enforce
from ..security import hash_password, hash_token, new_token, sha256_hex
from ..services import device_storage, device_sync, render as render_service
from ..services.environment import get_environment
from ..services.public_albums import asset_in_system_album
from ..services.e6 import FRAME_LEN, SUPPORTED_DITHERS, decode_e6, palette_profiles_public, preview_png_from_codes
from ..services.media import AUDIO_EXTS
from ..services.schedule import compute_next_sync
from ..services.settings import (
    BUTTON_ACTIONS, DITHERS, ORIENTATION_MODES, ORIENTATIONS, SLEEP_POLL_OPTIONS, default_device_settings,
    deep_merge, get_setting, validate_device_settings,
)
from ..services.storage import issue_object_url, read_object
from ..services.templates import TEMPLATE_MAP, template_list
from ..ws_hub import hub

router = APIRouter(prefix="/api/v1", tags=["devices"])


async def _json_obj(request: Request, max_bytes: int = 512 * 1024) -> dict:
    raw = await request.body()
    if len(raw) > max_bytes:
        raise APIError(413, "PAYLOAD_TOO_LARGE", "Request body is too large")
    if not raw:
        return {}
    try:
        data = __import__("json").loads(raw)
    except Exception:
        raise APIError(400, "BAD_REQUEST", "Invalid JSON body")
    if not isinstance(data, dict):
        raise APIError(400, "BAD_REQUEST", "JSON object required")
    return data


def _online(state: DeviceState | None) -> bool:
    """Recent sync within the 90s window (NOT proof of a live control channel)."""
    if state is None or state.last_seen_at is None:
        return False
    last = state.last_seen_at
    if last.tzinfo is None:
        last = last.replace(tzinfo=timezone.utc)
    return (utcnow() - last) <= timedelta(seconds=90)


def _device_state_dict(db: Session, device: Device, state: DeviceState | None, cfg: DeviceConfig | None, *, include_environment: bool = False) -> dict:
    now = utcnow()
    # "online" means a live real-time doorbell connection (WebSocket) exists.
    # A recent HTTP sync only proves polling; it must not be presented as
    # immediate control. Keep the 90s timestamp window as a separate field.
    ws_online = hub.online(device.id)
    recently_synced = _online(state)
    next_at = state.next_sync_at if state else None
    if next_at is not None and next_at.tzinfo is None:
        next_at = next_at.replace(tzinfo=timezone.utc)
    # Three honest states for the UI:
    #   online   = live WebSocket doorbell (battery light-sleep standby or USB)
    #   sleeping = planned battery deep sleep / DND, waiting for next_sync_at
    #   offline  = the planned wake cycle was missed, or no usable schedule
    if ws_online:
        presence = "online"
    elif state is not None and state.last_seen_at is not None and (
        (next_at is not None and now <= next_at + timedelta(seconds=120))
        or (next_at is None and recently_synced)
    ):
        presence = "sleeping"
    else:
        presence = "offline"
    asset = db.get(MediaAsset, state.current_asset_id) if state and state.current_asset_id else None
    current_asset = None
    if asset is not None and asset.status in ("active", "trashed"):
        title = asset.title or asset.original_filename
        owner_is_removed = asset.owner_user_id != device.owner_user_id and db.scalar(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.user_id == asset.owner_user_id, DeviceCollaborator.status == "active")) is None and not asset_in_system_album(db, asset.id)
        if owner_is_removed:
            title = "[已移除成员的内容]"
        current_asset = {
            "id": asset.id, "title": title, "story_text": None if owner_is_removed else asset.story_text,
            "media_type": asset.media_type, "width": asset.width, "height": asset.height,
            "preview_url": f"/api/v1/devices/{device.id}/assets/{asset.id}/preview" if asset.media_type == "image" and asset.status == "active" else None,
        }
    plan = db.get(DisplayPlan, state.current_plan_id) if state and state.current_plan_id else None
    locked_asset = db.get(MediaAsset, state.locked_asset_id) if state and state.locked_asset_id else None
    current_frame = db.get(Frame, state.current_frame_id) if state and state.current_frame_id else None
    # Legacy template frames are retired. Until the device refreshes its
    # current photo, hide that old rendered frame and let the UI show the
    # original photo cleanly rather than continuing to advertise a template.
    # Also guard against a stale frame pointing at a different asset than
    # state.current_asset_id, and include ?v=<frame_id> so browsers/WebViews
    # never keep displaying the previous image after a new push.
    frame_matches_asset = (
        current_frame is not None
        and (
            state is None
            or not state.current_asset_id
            or not current_frame.media_id
            or current_frame.media_id == state.current_asset_id
        )
    )
    current_frame_out = {
        "id": current_frame.id,
        "template": current_frame.template,
        "orientation_deg": int(current_frame.orientation_deg or 0),
        "preview_url": f"/api/v1/devices/{device.id}/frame-preview.png?v={current_frame.id}",
    } if frame_matches_asset and current_frame.template in ("pure_canvas_v1", "none") else None
    out = {
        "connection_state": state.connection_state if state else "unknown",
        "presence": presence,
        "online": ws_online,
        "ws_online": ws_online,
        "recently_synced": recently_synced,
        "online_window_seconds": 90,
        "last_seen_at": iso(state.last_seen_at if state else None),
        "last_sync_at": iso(state.last_sync_at if state else None),
        "last_sync_ip": state.last_sync_ip if state else None,
        "next_sync_at": iso(state.next_sync_at if state else None),
        "next_sync_reason": state.next_sync_reason if state else None,
        "firmware_version": (state.firmware_version if state else None) or device.firmware_version,
        "running_partition": state.running_partition if state else None,
        "ota_slot_bytes": state.ota_slot_bytes if state else None,
        "free_heap_bytes": state.free_heap_bytes if state else None,
        "uptime_s": state.uptime_s if state else None,
        "config_version": cfg.version if cfg else None,
        "config_applied_version": state.config_applied_version if state else None,
        "config_apply_error": state.config_apply_error if state else None,
        "pending_config": bool(cfg and state and cfg.version > state.config_applied_version),
        "current_plan": {"id": plan.id, "status": plan.status, "action": plan.action, "reason": plan.reason, "source": plan.source, "created_at": iso(plan.created_at), "delivered_at": iso(plan.delivered_at), "acked_at": iso(plan.acked_at), "error_code": plan.error_code} if plan else None,
        "current_asset": current_asset,
        "current_frame_id": state.current_frame_id if state else None,
        "current_frame": current_frame_out,
        "current_source": state.current_source if state else None,
        "last_refresh_at": iso(state.last_refresh_at if state else None),
        "last_refresh_ms": state.last_refresh_ms if state else None,
        "locked_asset_id": state.locked_asset_id if state else None,
        "locked_asset": {"id": locked_asset.id, "title": locked_asset.title} if locked_asset and locked_asset.status == "active" else None,
        "lock_mode": state.lock_mode if state else None,
        "lock_expires_at": iso(state.lock_expires_at if state else None),
        "battery_percent": state.battery_percent if state else None,
        "battery_mv": state.battery_mv if state else None,
        "charging": state.charging if state else None,
        "power_source": state.power_source if state else None,
        "wifi_rssi": state.wifi_rssi if state else None,
        "temperature_c": state.temperature_c if state else None,
        "humidity_rh": state.humidity_rh if state else None,
        "telemetry_recorded_at": iso(state.telemetry_recorded_at if state else None),
        "clock_estimated": bool(state.clock_estimated) if state else False,
        "error_code": state.error_code if state else None,
        "checked_at": iso(now),
    }
    if include_environment:
        # The state endpoint is the device-data page's source.  Only here do we
        # pay for the short, cached weather fallback; list/detail endpoints stay
        # network-free.  Legacy temperature_c/humidity_rh above remain the real
        # device telemetry values (or null).
        config = cfg.settings if cfg is not None and isinstance(cfg.settings, dict) else None
        out["environment"] = get_environment(db, state, config)
    return out


def _role_for(db: Session, user: User, device: Device) -> str | None:
    if device.owner_user_id == user.id:
        return "owner"
    c = db.scalar(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.user_id == user.id, DeviceCollaborator.status == "active"))
    if c:
        return c.role
    if user.role == "super_admin":
        return "owner"
    return None


def device_public(db: Session, user: User, device: Device) -> dict:
    cfg = db.get(DeviceConfig, device.id)
    state = db.get(DeviceState, device.id)
    role = _role_for(db, user, device)
    st = _device_state_dict(db, device, state, cfg)
    s_dict = (cfg.settings if cfg and isinstance(cfg.settings, dict) else {}) or {}
    audio_cfg = s_dict.get("audio") or {}
    disp_cfg = s_dict.get("display") or {}
    ref_cfg = s_dict.get("refresh") or {}
    ai_cfg = s_dict.get("ai") or {}
    return {
        "id": device.id, "name": device.name, "model": device.model, "hardware_id": device.hardware_id,
        "status": device.status, "role": role, "group_id": device.group_id,
        "owner_user_id": device.owner_user_id, "is_owner": device.owner_user_id == user.id,
        "firmware_version": device.firmware_version, "hardware_revision": device.hardware_revision,
        "claimed_at": iso(device.claimed_at), "activated_at": iso(device.activated_at),
        "created_at": iso(device.created_at), "last_seen_at": iso(device.last_seen_at),
        "online": st["online"], "ws_online": st["ws_online"], "recently_synced": st["recently_synced"],
        "connection_state": st["connection_state"], "presence": st["presence"],
        "battery_percent": st["battery_percent"], "charging": st["charging"], "power_source": st["power_source"],
        "current_asset": st["current_asset"], "current_plan": st["current_plan"], "current_frame": st["current_frame"],
        "last_refresh_at": st["last_refresh_at"], "next_sync_at": st["next_sync_at"], "next_sync_reason": st["next_sync_reason"],
        "config_version": cfg.version if cfg else None, "config_applied_version": st["config_applied_version"],
        "pending_config": st["pending_config"], "locked_asset": st["locked_asset"],
        "audio_enabled": bool(audio_cfg.get("speaker_enabled", True)),
        "mic_enabled": bool(audio_cfg.get("mic_enabled", True)),
        "volume": int(audio_cfg.get("volume", 55)) if isinstance(audio_cfg.get("volume"), int) else 55,
        "template": disp_cfg.get("template") or "pure_canvas_v1",
        "ai_enabled": bool(ai_cfg.get("enabled", False)),
        "refresh_summary": {
            "battery": ref_cfg.get("battery") or {},
            "usb": ref_cfg.get("usb") or {},
        },
    }


# ------------------------- device claims -------------------------


class ClaimResolveIn(BaseModel):
    claim_token: str | None = None
    code: str | None = None


class ClaimAcceptIn(BaseModel):
    device_name: str = Field(default="我的相框", max_length=80)


@router.post("/device-claims/resolve")
def resolve_claim(payload: ClaimResolveIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    ip = client_ip(request)
    now = utcnow()
    enr: DeviceEnrollment | None = None
    if payload.claim_token:
        token = payload.claim_token.strip()
        if len(token) > 200 or not token:
            raise APIError(404, "CLAIM_INVALID", "配对码无效或已过期")
        enr = db.scalar(select(DeviceEnrollment).where(DeviceEnrollment.claim_token_hash == hash_token(token)))
        if enr is None:
            raise APIError(404, "CLAIM_INVALID", "配对码无效或已过期")
    elif payload.code:
        code = payload.code.strip()
        if not re.fullmatch(r"\d{6}", code):
            raise APIError(404, "CLAIM_INVALID", "配对码无效或已过期")
        key = f"claim_code:{actor.user.id}:{ip}"
        allowed, retry = rl_hit(key, 5, 600)
        if not allowed:
            raise APIError(429, "RATE_LIMITED", "配对尝试过多，请稍后再试", headers={"Retry-After": str(retry)}, details={"retry_after_ms": retry * 1000})
        enr = db.scalar(select(DeviceEnrollment).where(DeviceEnrollment.claim_code == code, DeviceEnrollment.state.in_(("pending", "claimed"))).order_by(DeviceEnrollment.created_at.desc()))
        if enr is None:
            audit(db, action="device_claim.resolve_failed", resource_type="device_enrollment", user_id=actor.user.id, actor_type="user", ip=ip)
            db.commit()
            raise APIError(404, "CLAIM_INVALID", "配对码无效或已过期")
    else:
        raise APIError(422, "CLAIM_REQUIRED", "请输入 6 位配对码或使用扫码链接")
    if enr.state == "pending" and enr.expires_at <= now:
        enr.state = "expired"; db.commit()
        raise APIError(410, "ENROLL_EXPIRED", "配对码已过期，请在相框上重新生成")
    if enr.state == "expired":
        raise APIError(410, "ENROLL_EXPIRED", "配对码已过期，请在相框上重新生成")
    if enr.state == "active":
        raise APIError(409, "ENROLLMENT_CLOSED", "该设备已完成配对")
    if enr.state == "revoked":
        raise APIError(410, "ENROLL_EXPIRED", "配对已取消")
    if enr.state == "claimed" and enr.owner_user_id != actor.user.id:
        raise APIError(409, "ENROLL_ALREADY_CLAIMED", "设备已被其他用户认领")
    rl_clear(f"claim_code:{actor.user.id}:{ip}")
    return {
        "enrollment_id": enr.id,
        "state": enr.state,
        "device_summary": {"hardware_id": enr.hardware_id, "model": enr.model, "firmware_version": enr.firmware_version, "hardware_rev": None},
        "expires_at": iso(enr.expires_at),
        "already_claimed": enr.state == "claimed",
    }


@router.post("/device-claims/{enrollment_id}/accept")
def accept_claim(enrollment_id: str, payload: ClaimAcceptIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    now = utcnow()
    enr = db.scalar(select(DeviceEnrollment).where(DeviceEnrollment.id == enrollment_id).with_for_update())
    if enr is None:
        raise not_found("Enrollment")
    if enr.state == "claimed" and enr.owner_user_id == actor.user.id and enr.device_id:
        dev = db.get(Device, enr.device_id)
        if dev is not None:
            return {"device_id": dev.id, "status": dev.status, "enrollment_id": enr.id, "device_name": dev.name, "already_claimed": True}
        raise APIError(409, "ENROLL_ALREADY_CLAIMED", "设备已被认领")
    if enr.state == "claimed":
        raise APIError(409, "ENROLL_ALREADY_CLAIMED", "设备已被其他用户认领")
    if enr.state in ("expired", "revoked"):
        raise APIError(410, "ENROLL_EXPIRED", "配对已过期，请在相框上重新生成")
    if enr.state != "pending":
        raise APIError(409, "ENROLLMENT_CLOSED", "该设备已完成配对")
    if enr.expires_at <= now:
        enr.state = "expired"; db.commit()
        raise APIError(410, "ENROLL_EXPIRED", "配对已过期，请在相框上重新生成")
    clash = db.scalar(select(Device).where(Device.hardware_id == enr.hardware_id))
    if clash is not None:
        raise APIError(409, "ENROLL_ALREADY_CLAIMED", "该设备已绑定，请先在原账号解绑")
    name = (payload.device_name or "").strip()[:80] or "我的相框"
    device = Device(
        owner_user_id=actor.user.id, created_by_user_id=actor.user.id, name=name,
        hardware_id=enr.hardware_id, model=enr.model or "PhotoPainter", firmware_version=enr.firmware_version,
        status="pending", claimed_at=now,
    )
    db.add(device); db.flush()
    cfg = DeviceConfig(device_id=device.id, version=1, schema_version=1, settings=default_device_settings(db), updated_by_user_id=actor.user.id)
    db.add(cfg)
    db.add(DeviceConfigRevision(device_id=device.id, version=1, settings=cfg.settings, updated_by_user_id=actor.user.id))
    db.add(DeviceState(device_id=device.id, connection_state="unknown"))
    enr.state = "claimed"; enr.claimed_at = now; enr.owner_user_id = actor.user.id; enr.device_id = device.id
    audit(db, action="device_claim.accept", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"enrollment_id": enr.id, "name": name}, ip=client_ip(request))
    db.commit()
    return {"device_id": device.id, "status": "pending", "enrollment_id": enr.id, "device_name": name, "message": "设备将在下一次同步后完成绑定"}


# ------------------------- devices CRUD/state -------------------------


@router.get("/devices")
def list_devices(
    include_unbound: bool = Query(default=False),
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    inactive_statuses = ("unbound", "revoked")
    owned_q = select(Device).where(Device.owner_user_id == actor.user.id)
    if not include_unbound:
        owned_q = owned_q.where(Device.status.notin_(inactive_statuses))
    owned = list(db.scalars(owned_q))
    collab_ids = [c.device_id for c in db.scalars(select(DeviceCollaborator).where(DeviceCollaborator.user_id == actor.user.id, DeviceCollaborator.status == "active"))]
    if collab_ids:
        shared_q = select(Device).where(Device.id.in_(collab_ids))
        if not include_unbound:
            shared_q = shared_q.where(Device.status.notin_(inactive_statuses))
        shared = list(db.scalars(shared_q))
    else:
        shared = []
    rows = owned + [d for d in shared if d.id not in {x.id for x in owned}]
    if actor.user.role == "super_admin":
        admin_q = select(Device)
        if not include_unbound:
            admin_q = admin_q.where(Device.status.notin_(inactive_statuses))
        seen_ids = {x.id for x in rows}
        for d in db.scalars(admin_q):
            if d.id not in seen_ids:
                rows.append(d)
    rows.sort(key=lambda d: d.created_at, reverse=True)
    return {"items": [device_public(db, actor.user, d) for d in rows], "count": len(rows)}


def _get_device(db: Session, actor: Actor, device_id: str, minimum: str = "viewer") -> tuple[Device, str]:
    return require_device_role(db, actor.user, device_id, minimum)


@router.get("/devices/{device_id}")
def get_device_detail(device_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "viewer")
    out = device_public(db, actor.user, device)
    out["role"] = role
    out["state"] = _device_state_dict(db, device, db.get(DeviceState, device.id), db.get(DeviceConfig, device.id))
    links = list(db.scalars(select(DeviceAlbum).where(DeviceAlbum.device_id == device.id)))
    out["albums"] = [{"id": a.id, "name": a.name} for a in (db.get(Album, l.album_id) for l in links) if a is not None]
    collabs = list(db.scalars(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.status == "active")))
    out["collaborator_count"] = len(collabs)
    out["open_alerts"] = int(db.scalar(select(func.count()).select_from(DeviceAlert).where(DeviceAlert.device_id == device.id, DeviceAlert.status == "open")) or 0)
    out["next_sync_options"] = {"sleep_poll_minutes": SLEEP_POLL_OPTIONS}
    return out


class DevicePatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=80)
    group_id: str | None = None


@router.patch("/devices/{device_id}")
def patch_device(device_id: str, payload: DevicePatch, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "manager")
    if payload.name is not None:
        device.name = payload.name.strip()[:80]
    if payload.group_id is not None:
        if payload.group_id == "":
            device.group_id = None
        else:
            grp = db.get(DeviceGroup, payload.group_id)
            if grp is None or grp.owner_user_id != device.owner_user_id:
                raise APIError(422, "INVALID_GROUP", "设备分组不存在")
            device.group_id = grp.id
    audit(db, action="device.update", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"fields": [k for k, v in payload.model_dump().items() if v is not None]}, ip=client_ip(request))
    db.commit(); db.refresh(device)
    return device_public(db, actor.user, device)


@router.post("/devices/{device_id}/unbind")
async def unbind_device(device_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device = db.get(Device, device_id)
    if device is None or (device.owner_user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("Device")
    if device.status in ("unbound", "revoked"):
        return {"ok": True, "already_unbound": True}
    now = utcnow()
    old_hw = device.hardware_id
    device.status = "unbound"; device.revoked_at = now; device.device_token_hash = None
    # Free the original hardware UID for a fresh pairing while retaining the old row for audit.
    new_hw = f"revoked:{device.id}:{old_hw}"[:128]
    clash = db.scalar(select(Device).where(Device.hardware_id == new_hw, Device.id != device.id))
    if clash is None:
        device.hardware_id = new_hw
    for enr in db.scalars(select(DeviceEnrollment).where(DeviceEnrollment.device_id == device.id, DeviceEnrollment.state.in_(("pending", "claimed", "active")))):
        enr.state = "revoked"; enr.enrollment_token_hash = None
    for p in db.scalars(select(DisplayPlan).where(DisplayPlan.device_id == device.id, DisplayPlan.status.in_(("planned", "delivered")))):
        p.status = "cancelled"
    for ev in db.scalars(select(TakeoverEvent).where(TakeoverEvent.device_id == device.id, TakeoverEvent.status.in_(("queued", "delivering")))):
        ev.status = "cancelled"
    for ad in db.scalars(select(AudioDelivery).where(AudioDelivery.device_id == device.id, AudioDelivery.status.in_(("queued", "delivered")))):
        ad.status = "cancelled"
    for cmd in db.scalars(select(DeviceCommand).where(DeviceCommand.device_id == device.id, DeviceCommand.status.in_(("queued", "delivered")))):
        cmd.status = "cancelled"
    for ann in db.scalars(select(ScheduledAnnouncement).where(ScheduledAnnouncement.device_id == device.id, ScheduledAnnouncement.status == "pending")):
        ann.enabled = False; ann.status = "cancelled"
    for c in db.scalars(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.status == "active")):
        c.status = "removed"; c.removed_at = now
    for inv in db.scalars(select(DeviceInvitation).where(DeviceInvitation.device_id == device.id, DeviceInvitation.accepted_at.is_(None), DeviceInvitation.revoked_at.is_(None))):
        inv.revoked_at = now
    for sl in db.scalars(select(DeviceShareLink).where(DeviceShareLink.device_id == device.id, DeviceShareLink.enabled == True)):  # noqa: E712
        sl.enabled = False
    for tok in db.scalars(select(ApiToken).where(ApiToken.device_id == device.id, ApiToken.revoked_at.is_(None))):
        tok.revoked_at = now
    st = db.get(DeviceState, device.id)
    if st is not None:
        st.locked_asset_id = None; st.lock_expires_at = None; st.current_plan_id = None
    audit(db, action="device.unbind", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"name": device.name}, ip=client_ip(request))
    db.commit()
    await hub.notify(device.id, "plan_updated")
    return {"ok": True, "message": "设备已解绑，设备令牌和待执行队列已撤销；屏幕保留最后画面直到重新配对"}


def _recent_telemetry_rows(db: Session, device_id: str, since: datetime, limit: int) -> list[DeviceTelemetry]:
    """Return the most recent samples that fit the limit, in chronological order.

    Devices can upload much faster than once a minute.  Applying LIMIT to an
    ascending query silently returned only the oldest rows of a busy 24-hour
    window: the dashboard then showed stale KPIs and missed fresh SHTC3
    readings.  Select newest-first so the limit trims history, not live data.
    """
    rows = list(db.scalars(
        select(DeviceTelemetry)
        .where(DeviceTelemetry.device_id == device_id, DeviceTelemetry.recorded_at >= since)
        .order_by(DeviceTelemetry.recorded_at.desc(), DeviceTelemetry.id.desc())
        .limit(limit)
    ))
    rows.reverse()
    return rows


@router.get("/devices/{device_id}/state")
def get_device_state(device_id: str, hours: int = Query(24, ge=1, le=168), actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "viewer")
    cfg = db.get(DeviceConfig, device.id); state = db.get(DeviceState, device.id)
    out = _device_state_dict(db, device, state, cfg, include_environment=True)
    out.update({"device_id": device.id, "name": device.name, "role": role, "model": device.model})
    since = utcnow() - timedelta(hours=hours)
    rows = _recent_telemetry_rows(db, device.id, since, 1000)
    out["telemetry"] = [{
        "recorded_at": iso(t.recorded_at), "source": t.source, "battery_percent": t.battery_percent,
        "battery_mv": t.battery_mv, "charging": t.charging, "power_source": t.power_source,
        "temperature_c": t.temperature_c, "humidity_rh": t.humidity_rh, "wifi_rssi": t.wifi_rssi,
        "uptime_s": t.uptime_s, "free_heap_bytes": t.free_heap_bytes, "clock_estimated": t.clock_estimated,
    } for t in rows]
    out["history"] = [{
        "id": h.id, "asset_id": h.asset_id, "frame_id": h.frame_id, "plan_id": h.plan_id,
        "title": h.title_snapshot, "story": h.story_snapshot, "source": h.source,
        "started_at": iso(h.started_at), "ended_at": iso(h.ended_at), "redacted": h.redacted_at is not None,
    } for h in db.scalars(select(DevicePlayHistory).where(DevicePlayHistory.device_id == device.id).order_by(DevicePlayHistory.started_at.desc()).limit(30))]
    return out


@router.get("/devices/{device_id}/telemetry")
def get_telemetry(device_id: str, hours: int = Query(24, ge=1, le=720), limit: int = Query(500, ge=1, le=2000), actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "viewer")
    since = utcnow() - timedelta(hours=hours)
    rows = _recent_telemetry_rows(db, device.id, since, limit)
    hourly = list(db.scalars(select(DeviceTelemetryHourly).where(DeviceTelemetryHourly.device_id == device.id, DeviceTelemetryHourly.hour_start >= since).order_by(DeviceTelemetryHourly.hour_start.asc()).limit(limit)))
    return {"samples": [{"recorded_at": iso(t.recorded_at), "received_at": iso(t.received_at), "battery_percent": t.battery_percent, "battery_mv": t.battery_mv, "charging": t.charging, "power_source": t.power_source, "temperature_c": t.temperature_c, "humidity_rh": t.humidity_rh, "wifi_rssi": t.wifi_rssi, "uptime_s": t.uptime_s, "free_heap_bytes": t.free_heap_bytes, "clock_estimated": t.clock_estimated} for t in rows], "hourly": [{"hour_start": iso(h.hour_start), "sample_count": h.sample_count, "aggregates": h.aggregates or {}} for h in hourly]}


@router.get("/devices/{device_id}/logs")
def get_logs(device_id: str, limit: int = Query(50, ge=1, le=200), actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "viewer")
    rows = list(db.scalars(select(DeviceSyncLog).where(DeviceSyncLog.device_id == device.id).order_by(DeviceSyncLog.occurred_at.desc()).limit(limit)))
    return {"items": [{"id": l.id, "request_id": l.request_id, "occurred_at": iso(l.occurred_at), "http_status": l.http_status, "latency_ms": l.latency_ms, "result": l.result, "plan_id": l.plan_id, "action": l.action, "config_version": l.config_version, "next_sync_at": iso(l.next_sync_at), "error_code": l.error_code} for l in rows]}


@router.get("/devices/{device_id}/alerts")
def get_device_alerts(device_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "viewer")
    rows = list(db.scalars(select(DeviceAlert).where(DeviceAlert.device_id == device.id).order_by(DeviceAlert.created_at.desc()).limit(100)))
    return {"items": [{"id": a.id, "kind": a.kind, "severity": a.severity, "title": a.title, "message": a.message, "status": a.status, "details": a.details or {}, "created_at": iso(a.created_at), "resolved_at": iso(a.resolved_at)} for a in rows]}


# ------------------------- config -------------------------


def _config_public(db: Session, device: Device, cfg: DeviceConfig, state: DeviceState | None) -> dict:
    return {
        "device_id": device.id, "version": cfg.version, "schema_version": cfg.schema_version,
        "settings": cfg.settings, "updated_at": iso(cfg.updated_at),
        "applied_version": state.config_applied_version if state else 0,
        "pending": bool(state and cfg.version > state.config_applied_version),
        "config_apply_error": state.config_apply_error if state else None,
        "saved": False,
        "options": {
            "templates": template_list(), "dithers": list(SUPPORTED_DITHERS), "palettes": palette_profiles_public(),
            "orientations": list(ORIENTATION_MODES),
            "sleep_poll_options": SLEEP_POLL_OPTIONS, "button_actions": sorted(BUTTON_ACTIONS),
            "cache_max": int(get_setting(db, "offline_cache_max_items") or 20),
            "min_refresh_minutes": int(get_setting(db, "min_refresh_minutes") or 15),
        },
    }


@router.get("/devices/{device_id}/config")
def get_config(device_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "viewer")
    device_sync.ensure_device_config_state(db, device)
    db.commit()
    cfg = db.get(DeviceConfig, device.id); state = db.get(DeviceState, device.id)
    out = _config_public(db, device, cfg, state); out["role"] = role
    return out


def _expected_version(body: dict, request: Request) -> int | None:
    v = body.get("expected_version", body.get("base_version"))
    if v is None:
        ifm = request.headers.get("If-Match")
        if ifm:
            v = ifm.strip().strip('"').removeprefix("W/")
    if v is None:
        return None
    try:
        return int(v)
    except Exception:
        raise APIError(422, "INVALID_EXPECTED_VERSION", "expected_version must be an integer")


async def _update_config(device_id: str, request: Request, actor: Actor, db: Session, *, patch_mode: bool):
    device, role = _get_device(db, actor, device_id, "manager")
    body = await _json_obj(request)
    expected = _expected_version(body, request)
    device_sync.ensure_device_config_state(db, device)
    cfg = db.scalar(select(DeviceConfig).where(DeviceConfig.device_id == device.id).with_for_update())
    if expected is not None and expected != cfg.version:
        raise APIError(409, "CONFIG_VERSION_CONFLICT", "配置已被其他操作修改，请刷新后重试", details={"current_version": cfg.version, "expected_version": expected, "current": cfg.settings})
    raw = body.get("settings")
    if not isinstance(raw, dict):
        raw = {k: v for k, v in body.items() if k not in ("expected_version", "base_version", "version", "note")}
    if not raw:
        raise APIError(422, "EMPTY_CONFIG", "没有可保存的配置项")
    old_settings = cfg.settings or {}
    merged = deep_merge(old_settings, raw)
    validated = validate_device_settings(db, merged, device.id)
    cfg.version += 1
    cfg.settings = validated
    cfg.schema_version = 1
    cfg.updated_by_user_id = actor.user.id
    cfg.updated_at = utcnow()
    db.add(DeviceConfigRevision(device_id=device.id, version=cfg.version, settings=validated, updated_by_user_id=actor.user.id))
    state = db.get(DeviceState, device.id)
    # A display recipe change applies to the current picture as well as future
    # ones. Same asset, freshly rendered with the saved config.
    refresh = device_sync.enqueue_display_refresh(db, device, old_settings, validated)
    audit(db, action="device.config.update", resource_type="device", resource_id=device.id, user_id=actor.user.id,
          details={"version": cfg.version, "changed_keys": list(raw.keys()), "patch_mode": patch_mode}, ip=client_ip(request))
    db.commit()
    await hub.notify(device.id, "config_updated")
    out = _config_public(db, device, cfg, state); out["saved"] = True; out["role"] = role; out["refresh"] = refresh
    return out


@router.put("/devices/{device_id}/config")
async def put_config(device_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    return await _update_config(device_id, request, actor, db, patch_mode=False)


@router.patch("/devices/{device_id}/config")
async def patch_config(device_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    return await _update_config(device_id, request, actor, db, patch_mode=True)


@router.get("/devices/{device_id}/config/revisions")
def list_config_revisions(device_id: str, limit: int = Query(30, ge=1, le=100), actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "viewer")
    rows = list(db.scalars(select(DeviceConfigRevision).where(DeviceConfigRevision.device_id == device.id).order_by(DeviceConfigRevision.version.desc()).limit(limit)))
    return {"items": [{"id": r.id, "version": r.version, "settings": r.settings, "created_at": iso(r.created_at), "updated_by_user_id": r.updated_by_user_id} for r in rows]}


class ConfigPreviewIn(BaseModel):
    settings: dict | None = None
    asset_id: str | None = None
    template: str | None = None
    template_params: dict | None = None
    include_original: bool = True
    draft: bool = False


class PhotoCropPreviewIn(BaseModel):
    """An unsaved crop preview attached to a photo, not to a device."""

    asset_id: str | None = None
    edit: dict
    include_original: bool = False
    draft: bool = False


@router.post("/media/{asset_id}/photo-crop-preview")
def photo_crop_preview(asset_id: str, payload: PhotoCropPreviewIn, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    """Render a draft crop without changing saved recipes or device settings."""
    from .media import get_owned_asset

    if payload.asset_id is not None and payload.asset_id != asset_id:
        raise APIError(422, "INVALID_ASSET", "照片与预览目标不一致")
    if not payload.draft:
        raise APIError(422, "DRAFT_PREVIEW_ONLY", "照片裁切预览只接受草稿")
    asset = get_owned_asset(db, actor, asset_id, allow_trashed=False, allow_public=True)
    if asset.media_type != "image":
        raise APIError(422, "NOT_AN_IMAGE", "只有照片可以裁切")
    edit = render_service.normalize_preview_edit(payload.edit)
    if "orientation_deg" not in edit:
        raise APIError(422, "INVALID_EDIT", "裁切预览需要屏幕方向")
    config = default_device_settings(db)
    config["display"]["orientation_deg"] = "auto"
    result = render_service.render_composition(
        db, asset=asset, owner_user_id=actor.user.id, config=config,
        template="pure_canvas_v1", edit=edit, fetch_weather=False,
        include_original=False, draft=True,
    )
    return {
        "preview_data_url": render_service.preview_data_url(result),
        "original_preview_data_url": None,
        "color_histogram": result.get("color_histogram"),
        "resolved_texts": None,
        "asset_id": asset.id,
        "template": result["template"], "dither": result["dither"], "palette_id": result["palette_id"],
        "orientation_deg": result["orientation_deg"],
        "preview_width": result["preview_width"], "preview_height": result["preview_height"],
        "draft": True, "byte_size": 0, "sha256": None, "settings_version_base": None,
        "ctx_summary": result["ctx_summary"],
    }


@router.post("/devices/{device_id}/config/preview")
def config_preview(device_id: str, payload: ConfigPreviewIn, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "viewer")
    cfg = db.get(DeviceConfig, device.id); state = db.get(DeviceState, device.id)
    base = cfg.settings if cfg else default_device_settings(db)
    draft = deep_merge(base, payload.settings or {}) if payload.settings else copy.deepcopy(base)
    try:
        validated = validate_device_settings(db, draft, device.id)
    except APIError:
        raise
    asset = None
    if payload.asset_id:
        asset = db.get(MediaAsset, payload.asset_id)
        if asset is None or asset.status != "active" or asset.media_type != "image":
            raise APIError(422, "INVALID_ASSET", "请选择有效的照片")
        if asset.owner_user_id != device.owner_user_id and asset.owner_user_id != actor.user.id and not asset_in_system_album(db, asset.id):
            raise not_found("Media")
    elif state and state.current_asset_id:
        asset = db.get(MediaAsset, state.current_asset_id)
        if asset is not None and asset.status != "active":
            asset = None
    if asset is None:
        asset = db.scalar(select(MediaAsset).where(MediaAsset.owner_user_id == device.owner_user_id, MediaAsset.status == "active", MediaAsset.media_type == "image").order_by(MediaAsset.created_at.desc()))
    tpl_id = payload.template or validated.get("display", {}).get("template") or "pure_canvas_v1"
    if tpl_id == "none":
        tpl_id = "pure_canvas_v1"
    if asset is None and (tpl_id not in TEMPLATE_MAP or not TEMPLATE_MAP[tpl_id].supports_no_photo):
        raise APIError(422, "NO_PHOTO", "还没有可用于预览的照片，请先上传一张照片")
    result = render_service.render_composition(
        db, asset=asset, owner_user_id=actor.user.id, config=validated,
        template=tpl_id, template_params=payload.template_params,
        fetch_weather=True, include_original=payload.include_original and not payload.draft,
        device_state=state, draft=payload.draft,
    )
    return {
        "preview_data_url": render_service.preview_data_url(result),
        "original_preview_data_url": render_service.original_preview_data_url(result),
        "color_histogram": result.get("color_histogram"),
        "resolved_texts": result.get("resolved_texts"),
        "asset_id": asset.id if asset else None,
        "template": result["template"], "dither": result["dither"], "palette_id": result["palette_id"],
        "orientation_deg": result["orientation_deg"], "preview_width": result["preview_width"], "preview_height": result["preview_height"],
        "draft": bool(result.get("draft")),
        "byte_size": len(result["frame_bytes"]) if result.get("frame_bytes") else 0,
        "sha256": __import__("hashlib").sha256(result["frame_bytes"]).hexdigest() if result.get("frame_bytes") else None,
        "settings_version_base": cfg.version if cfg else None, "ctx_summary": result["ctx_summary"],
    }


@router.get("/devices/{device_id}/queue")
def get_device_queue(device_id: str, limit: int = Query(12, ge=1, le=30), actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "viewer")
    cfg = db.get(DeviceConfig, device.id)
    state = db.get(DeviceState, device.id)
    settings_dict = cfg.settings if cfg and isinstance(cfg.settings, dict) else default_device_settings(db)
    pb = settings_dict.get("playback") or {}
    ref = settings_dict.get("refresh") or {}
    now = utcnow()

    def _asset_item(a: MediaAsset | None) -> dict | None:
        if a is None or a.status != "active":
            return None
        return {
            "id": a.id,
            "title": a.title,
            "is_favorite": bool(a.is_favorite),
            "captured_at": iso(a.captured_at),
            "created_at": iso(a.created_at),
            "thumbnail_url": f"/api/v1/devices/{device.id}/assets/{a.id}/thumbnail" if a.thumb_object_id else None,
            "preview_url": f"/api/v1/devices/{device.id}/assets/{a.id}/preview" if a.preview_object_id else None,
        }

    current_asset = db.get(MediaAsset, state.current_asset_id) if state and state.current_asset_id else None
    locked_asset = db.get(MediaAsset, state.locked_asset_id) if state and state.locked_asset_id else None

    pending_rows = list(db.scalars(
        select(TakeoverEvent)
        .where(TakeoverEvent.device_id == device.id, TakeoverEvent.status.in_(("queued", "delivering")))
        .order_by(TakeoverEvent.priority.desc(), TakeoverEvent.created_at.asc())
        .limit(12)
    ))
    pending_takeovers = []
    for e in pending_rows:
        ea = db.get(MediaAsset, e.asset_id) if e.asset_id else None
        pending_takeovers.append({
            "id": e.id,
            "kind": e.kind,
            "asset_id": e.asset_id,
            "asset_title": ea.title if ea else None,
            "thumbnail_url": f"/api/v1/devices/{device.id}/assets/{ea.id}/thumbnail" if ea and ea.status == "active" and ea.thumb_object_id else None,
            "message_text": e.message_text,
            "voice_clip_id": e.voice_clip_id,
            "priority": e.priority,
            "status": e.status,
            "template": e.template,
            "created_at": iso(e.created_at),
        })

    if pb.get("source") == "storage_library":
        eligible = []
        for row in db.scalars(select(DeviceCardFile).where(
            DeviceCardFile.device_id == device.id, DeviceCardFile.status == "stored",
        )):
            frame = device_storage._trusted_frame_for_row(db, device, row)
            asset = db.get(MediaAsset, frame.media_id) if frame is not None and frame.media_id else None
            if asset is not None and asset.status == "active" and asset.media_type == "image":
                eligible.append(asset)
    else:
        eligible = device_sync._eligible_assets(db, device, settings_dict)
    no_repeat = max(0, int(pb.get("no_repeat_last") or 5))
    recent_rows = list(db.scalars(
        select(DevicePlayHistory)
        .where(DevicePlayHistory.device_id == device.id)
        .order_by(DevicePlayHistory.started_at.desc())
        .limit(max(no_repeat, 20))
    ))
    recent_set = {r.asset_id for r in recent_rows[:no_repeat] if r.asset_id} if no_repeat else set()
    if state and state.current_asset_id:
        recent_set.add(state.current_asset_id)

    order = pb.get("order") or "weighted"
    if order == "recent":
        ordered = sorted(eligible, key=lambda a: (a.created_at, a.id), reverse=True)
    elif order == "sequential":
        seq = device_sync.order_assets_sequential(db, settings_dict, eligible)
        ids = [a.id for a in seq]
        cur_idx = ids.index(state.current_asset_id) if state and state.current_asset_id in ids else -1
        ordered = [seq[(cur_idx + 1 + i) % len(seq)] for i in range(len(seq))] if seq else []
    else:
        ordered = sorted(eligible, key=lambda a: (1 if a.is_favorite else 0, a.created_at), reverse=True)

    fresh = [a for a in ordered if a.id not in recent_set]
    fallback = [a for a in ordered if a.id in recent_set and a.id != (state.current_asset_id if state else None)]
    upcoming_assets = (fresh + fallback)[:limit]

    return {
        "current": _asset_item(current_asset),
        "current_source": state.current_source if state else None,
        "locked": {
            "asset": _asset_item(locked_asset),
            "expires_at": iso(state.lock_expires_at) if state else None,
        } if locked_asset and locked_asset.status == "active" else None,
        "pending_takeovers": pending_takeovers,
        "upcoming": [item for item in (_asset_item(a) for a in upcoming_assets) if item is not None],
        "total_eligible": len(eligible),
        "playback": {
            "source": pb.get("source") or "photos",
            "order": order,
            "favorites_boost": pb.get("favorites_boost", 2),
            "no_repeat_last": no_repeat,
            "source_album_ids": [s.get("album_id") for s in (pb.get("sources") or []) if isinstance(s, dict) and s.get("album_id")],
            "asset_ids": [x for x in (pb.get("asset_ids") or []) if isinstance(x, str)],
        },
        "schedule": {
            "timezone": ref.get("timezone", "Asia/Shanghai"),
            "battery": ref.get("battery") or {},
            "usb": ref.get("usb") or {},
            "next_sync_at": iso(state.next_sync_at if state else None),
            "next_sync_reason": state.next_sync_reason if state else None,
        },
        "checked_at": iso(now),
    }


# ------------------------- media proxy -------------------------


def _asset_visible_to_device(db: Session, device: Device, asset_id: str) -> MediaAsset | None:
    asset = db.get(MediaAsset, asset_id)
    if asset is None or asset.status != "active":
        return None
    if asset.owner_user_id == device.owner_user_id:
        return asset
    c = db.scalar(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.user_id == asset.owner_user_id, DeviceCollaborator.status == "active"))
    if c is not None and asset.source_device_id == device.id:
        return asset
    # Site-wide public album photos are usable on any device whose viewer is
    # allowed to see this device, regardless of who uploaded the photo.
    if asset_in_system_album(db, asset.id):
        return asset
    return None


@router.get("/devices/{device_id}/assets/{asset_id}/{variant}")
def device_asset_proxy(device_id: str, asset_id: str, variant: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "viewer")
    asset = _asset_visible_to_device(db, device, asset_id)
    if asset is None or asset.media_type != "image":
        raise not_found("Media")
    oid = asset.thumb_object_id if variant == "thumbnail" else asset.preview_object_id
    if variant not in ("preview", "thumbnail"):
        raise not_found("Media")
    obj = db.get(StorageObject, oid) if oid else None
    if obj is None:
        raise not_found("Media")
    data = read_object(db, obj)
    return Response(content=data, media_type=obj.content_type, headers={"Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff"})


@router.get("/devices/{device_id}/frame-preview.png")
def device_current_frame_preview(
    device_id: str,
    v: str | None = Query(default=None),
    actor: Actor = Depends(get_current_actor),
    db: Session = Depends(get_db),
):
    """Upright preview of the frame the device is actually showing.

    Unlike the asset preview proxy, this reflects the rendered canvas: clean
    photo, current orientation (including auto), dither and palette. The
    preview is device-scoped so viewers/collaborators see the same shape as
    the owner without needing access to the underlying Frame object.
    """
    import numpy as np

    device, _ = _get_device(db, actor, device_id, "viewer")
    state = db.get(DeviceState, device.id)
    frame = db.get(Frame, state.current_frame_id) if state and state.current_frame_id else None
    if frame is None:
        raise not_found("Current frame")
    obj = db.get(StorageObject, frame.object_id)
    if obj is None or obj.state != "active":
        raise not_found("Current frame")
    codes = decode_e6(read_object(db, obj)).codes
    deg = int(frame.orientation_deg or 0)
    if deg == 90:
        codes = np.rot90(codes, k=3)
    elif deg == 180:
        codes = np.rot90(codes, k=2)
    elif deg == 270:
        codes = np.rot90(codes, k=1)
    pal_id = (frame.edit or {}).get("palette_id") or "e6_default"
    png = preview_png_from_codes(codes, palette_id=pal_id)
    # Frame IDs are immutable UUIDs: versioned requests (?v=<current_frame.id>)
    # can be safely cached forever, while unversioned or stale URLs must never
    # stick in browser/WebView cache.
    cache_hdr = "private, max-age=31536000, immutable" if (v and v == frame.id) else "private, no-store"
    return Response(content=png, media_type="image/png", headers={"Cache-Control": cache_hdr, "X-Content-Type-Options": "nosniff"})


# ------------------------- push / airdrop / playback / announcements -------------------------


class PushFrameIn(BaseModel):
    frame_id: str


@router.post("/devices/{device_id}/push-frame")
async def push_frame(device_id: str, payload: PushFrameIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "sender")
    frame = db.get(Frame, payload.frame_id)
    if frame is None:
        raise not_found("Frame")
    # A sender may push their own frame or (owner/manager) the owner's frames.
    if frame.owner_user_id not in (actor.user.id, device.owner_user_id):
        raise not_found("Frame")
    if frame.owner_user_id != actor.user.id and role not in ("owner", "manager"):
        raise forbidden("Only the owner or manager can push another member's frame")
    asset = db.get(MediaAsset, frame.media_id) if frame.media_id else None
    if frame.media_id is not None and (asset is None or asset.status != "active"):
        raise APIError(410, "ASSET_GONE", "原照片已被删除或移除，无法推送此帧")
    obj = db.get(StorageObject, frame.object_id)
    if obj is None or obj.state != "active":
        raise APIError(410, "FRAME_GONE", "画面文件已失效，请重新渲染")
    state = db.scalar(select(DeviceState).where(DeviceState.device_id == device.id).with_for_update())
    now = utcnow()
    if state is None:
        device_sync.ensure_device_config_state(db, device); state = db.scalar(select(DeviceState).where(DeviceState.device_id == device.id).with_for_update())
    for old in db.scalars(select(DisplayPlan).where(DisplayPlan.device_id == device.id, DisplayPlan.status.in_(("planned", "delivered")))):
        old.status = "superseded"
    plan = DisplayPlan(device_id=device.id, frame_id=frame.id, asset_id=(asset.id if asset else None), action="show", reason="frame_push", locked=bool(state.locked_asset_id), source="studio", template=frame.template, status="planned", delivered_at=now)
    db.add(plan); db.flush()
    state.current_plan_id = plan.id; state.current_source = "studio"
    audit(db, action="device.push_frame", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"frame_id": frame.id, "plan_id": plan.id, "asset_id": asset.id if asset else None}, ip=client_ip(request))
    db.commit()
    delivered = await hub.notify(device.id, "plan_updated")
    return {"accepted": True, "plan_id": plan.id, "frame_id": frame.id, "delivered_hint": delivered, "online": delivered, "message": ("已通知在线相框，等待屏幕刷新回执。" if delivered else "相框当前未连接实时通道；已排入队列，将在下次唤醒/同步时显示。")}


class AirdropIn(BaseModel):
    asset_id: str | None = None
    voice_clip_id: str | None = None
    message: str | None = Field(default=None, max_length=500)
    template: str | None = None
    priority: int | None = Field(default=None, ge=1, le=100)


def _assert_asset_for_device(db: Session, device: Device, actor: Actor, role: str, asset_id: str) -> MediaAsset:
    asset = db.get(MediaAsset, asset_id)
    if asset is None or asset.status != "active":
        raise not_found("Media")
    if asset.owner_user_id == actor.user.id:
        return asset
    if asset.owner_user_id == device.owner_user_id and role in ("owner", "manager"):
        return asset
    if asset_in_system_album(db, asset.id):
        return asset
    raise not_found("Media")


def _assert_clip_for_device(db: Session, device: Device, actor: Actor, role: str, clip_id: str) -> VoiceClip:
    clip = db.get(VoiceClip, clip_id)
    if clip is None or clip.status != "ready" or clip.deleted_at is not None:
        raise not_found("Voice clip")
    if clip.owner_user_id == actor.user.id:
        return clip
    if clip.owner_user_id == device.owner_user_id and role in ("owner", "manager"):
        return clip
    raise not_found("Voice clip")


@router.post("/devices/{device_id}/airdrop")
async def airdrop(device_id: str, payload: AirdropIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "sender")
    if not (payload.asset_id or payload.voice_clip_id or (payload.message or "").strip()):
        raise APIError(422, "EMPTY_AIRDROP", "请至少选择一张照片、一段语音或写一句话")
    if payload.template and payload.template not in TEMPLATE_MAP:
        raise APIError(422, "UNKNOWN_TEMPLATE", "未知的模板")
    asset = _assert_asset_for_device(db, device, actor, role, payload.asset_id) if payload.asset_id else None
    if asset is not None and asset.media_type != "image":
        raise APIError(422, "NOT_AN_IMAGE", "投送照片必须是图片")
    clip = _assert_clip_for_device(db, device, actor, role, payload.voice_clip_id) if payload.voice_clip_id else None
    ev = TakeoverEvent(
        device_id=device.id, created_by_user_id=actor.user.id, kind="airdrop",
        asset_id=asset.id if asset else None, message_text=(payload.message or "").strip()[:500],
        voice_clip_id=clip.id if clip else None, display_policy="next_only",
        priority=payload.priority if payload.priority is not None else 80, start_at=utcnow(),
        status="queued", template=payload.template,
    )
    db.add(ev); db.flush()
    audit(db, action="device.airdrop", resource_type="takeover_event", resource_id=ev.id, user_id=actor.user.id,
          details={"device_id": device.id, "asset_id": ev.asset_id, "voice_clip_id": ev.voice_clip_id, "has_message": bool(ev.message_text)}, ip=client_ip(request))
    db.commit()
    delivered = await hub.notify(device.id, "plan_updated")
    return {"accepted": True, "takeover_id": ev.id, "status": ev.status, "delivered_hint": delivered, "online": delivered,
            "message": "已送入相框的下一张队列；屏幕刷新完成前不会标记为已显示。"}


@router.get("/devices/{device_id}/takeovers")
def list_takeovers(device_id: str, limit: int = Query(30, ge=1, le=100), actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "viewer")
    rows = list(db.scalars(select(TakeoverEvent).where(TakeoverEvent.device_id == device.id).order_by(TakeoverEvent.created_at.desc()).limit(limit)))
    out = []
    for e in rows:
        asset = db.get(MediaAsset, e.asset_id) if e.asset_id else None
        out.append({"id": e.id, "kind": e.kind, "asset_id": e.asset_id, "asset_title": asset.title if asset else None, "message_text": e.message_text, "voice_clip_id": e.voice_clip_id, "priority": e.priority, "status": e.status, "plan_id": e.plan_id, "template": e.template, "created_at": iso(e.created_at)})
    return {"items": out}


@router.delete("/devices/{device_id}/takeovers/{takeover_id}")
async def cancel_takeover(device_id: str, takeover_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "sender")
    ev = db.get(TakeoverEvent, takeover_id)
    if ev is None or ev.device_id != device.id:
        raise not_found("Takeover")
    if ev.status not in ("queued", "delivering"):
        raise APIError(409, "TAKEOVER_NOT_CANCELLABLE", "该投送已开始显示或已结束")
    ev.status = "cancelled"
    if ev.plan_id:
        plan = db.get(DisplayPlan, ev.plan_id)
        if plan is not None and plan.status in ("planned", "delivered"):
            plan.status = "cancelled"
            st = db.get(DeviceState, device.id)
            if st and st.current_plan_id == plan.id:
                st.current_plan_id = None
    db.commit()
    await hub.notify(device.id, "plan_updated")
    return {"ok": True}


class AnnouncementIn(BaseModel):
    title: str = Field(default="", max_length=120)
    text: str = Field(default="", max_length=1000)
    voice_clip_id: str | None = None
    asset_id: str | None = None
    run_at: str
    kind: str = Field(default="reminder", max_length=24)


@router.get("/devices/{device_id}/announcements")
def list_announcements(device_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "viewer")
    rows = list(db.scalars(select(ScheduledAnnouncement).where(ScheduledAnnouncement.device_id == device.id).order_by(ScheduledAnnouncement.run_at.desc()).limit(100)))
    return {"items": [{"id": a.id, "kind": a.kind, "title": a.title, "text": a.text, "voice_clip_id": a.voice_clip_id, "asset_id": a.asset_id, "run_at": iso(a.run_at), "enabled": a.enabled, "status": a.status, "sent_at": iso(a.sent_at), "audio_delivery_id": a.audio_delivery_id, "created_at": iso(a.created_at)} for a in rows]}


@router.post("/devices/{device_id}/announcements", status_code=201)
async def create_announcement(device_id: str, payload: AnnouncementIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "sender")
    if not (payload.text.strip() or payload.voice_clip_id or payload.title.strip()):
        raise APIError(422, "EMPTY_ANNOUNCEMENT", "提醒至少需要文字或语音")
    run_at = device_sync.parse_dt(payload.run_at)
    if run_at is None:
        raise APIError(422, "INVALID_RUN_AT", "run_at 需为 ISO-8601 时间")
    clip = _assert_clip_for_device(db, device, actor, role, payload.voice_clip_id) if payload.voice_clip_id else None
    asset = None
    if payload.asset_id:
        asset = _assert_asset_for_device(db, device, actor, role, payload.asset_id)
    ann = ScheduledAnnouncement(
        device_id=device.id, created_by_user_id=actor.user.id, kind=payload.kind[:24],
        title=payload.title.strip()[:120] or "提醒", text=payload.text.strip()[:1000],
        voice_clip_id=clip.id if clip else None, asset_id=asset.id if asset else None,
        run_at=run_at, enabled=True, status="pending",
    )
    db.add(ann); db.flush()
    audit(db, action="announcement.create", resource_type="scheduled_announcement", resource_id=ann.id, user_id=actor.user.id,
          details={"device_id": device.id, "run_at": iso(run_at), "has_voice": bool(clip)}, ip=client_ip(request))
    db.commit(); db.refresh(ann)
    delivered = await hub.notify(device.id, "reminder_queued") if run_at <= utcnow() + timedelta(seconds=30) else False
    return {"id": ann.id, "title": ann.title, "text": ann.text, "voice_clip_id": ann.voice_clip_id, "asset_id": ann.asset_id, "run_at": iso(ann.run_at), "enabled": ann.enabled, "status": ann.status, "delivered_hint": delivered,
            "semantics": "在线 USB/WSS 会在到点时收到门铃；睡眠设备将在下次计划唤醒时执行。开启“主动唤醒提醒”后才会把到期时间纳入下次唤醒。"}


@router.delete("/devices/{device_id}/announcements/{announcement_id}")
async def cancel_announcement(device_id: str, announcement_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "sender")
    ann = db.get(ScheduledAnnouncement, announcement_id)
    if ann is None or ann.device_id != device.id:
        raise not_found("Announcement")
    if ann.status == "pending":
        ann.enabled = False; ann.status = "cancelled"
    db.commit()
    return {"ok": True, "status": ann.status}


@router.post("/devices/{device_id}/sync-now")
async def sync_now(device_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "sender")
    st = db.get(DeviceState, device.id)
    delivered = await hub.notify(device.id, "plan_updated")
    connected = hub.online(device.id)
    if delivered:
        message = "已通过实时通道送达同步门铃，相框将立即拉取最新状态。"
    elif _online(st):
        message = "相框最近同步过（HTTP 轮询），但未连接实时通道；门铃未送达，将在下次唤醒或轮询时同步（不会唤醒睡眠设备）。"
    else:
        message = "相框未连接实时通道，最近也没有同步；门铃未送达，将在下次唤醒/轮询时同步（不会唤醒睡眠设备）。"
    return {"accepted": True, "delivered_hint": delivered, "ws_connected": delivered, "online": connected, "recently_synced": _online(st), "message": message}


class CommandIn(BaseModel):
    type: str = Field(min_length=1, max_length=48)
    payload: dict = Field(default_factory=dict)
    idempotency_key: str | None = Field(default=None, max_length=80)


ALLOWED_COMMANDS = {"cache.clear", "display.refresh", "device.reboot", "network.provision", "display.test_pattern"}


@router.post("/devices/{device_id}/commands")
async def queue_command(device_id: str, payload: CommandIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "sender")
    if payload.type not in ALLOWED_COMMANDS:
        raise APIError(422, "UNSUPPORTED_COMMAND", "不支持的命令类型")
    if payload.type in ("device.reboot", "network.provision") and role not in ("owner", "manager"):
        raise forbidden("该命令需要 owner 或 manager 权限")
    if payload.idempotency_key:
        old = db.scalar(select(DeviceCommand).where(DeviceCommand.device_id == device.id, DeviceCommand.idempotency_key == payload.idempotency_key))
        if old is not None:
            return {"accepted": True, "command_id": old.id, "status": old.status, "idempotent": True}
    now = utcnow()
    cmd = DeviceCommand(device_id=device.id, type=payload.type, payload=payload.payload or {}, status="queued", idempotency_key=payload.idempotency_key, created_by_user_id=actor.user.id, expires_at=now + timedelta(minutes=5))
    db.add(cmd); db.flush()
    audit(db, action="device.command.queue", resource_type="device_command", resource_id=cmd.id, user_id=actor.user.id, details={"device_id": device.id, "type": payload.type}, ip=client_ip(request))
    db.commit()
    delivered = await hub.notify(device.id, "command_queued")
    return {"accepted": True, "command_id": cmd.id, "status": "queued", "delivered_hint": delivered, "message": "命令已入队，等待设备回执。"}


@router.post("/devices/{device_id}/playback/next")
@router.post("/devices/{device_id}/playback/previous")
async def playback_action(device_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    # Register concrete routes so FastAPI does not let the dynamic segment swallow
    # /playback/favorite, /playback/lock or /playback/unlock (declared below).
    action = request.url.path.rsplit("/", 1)[-1]
    device, role = _get_device(db, actor, device_id, "sender")
    if action not in ("next", "previous"):
        raise APIError(404, "ACTION_NOT_FOUND", "Unknown playback action")
    st = db.get(DeviceState, device.id)
    cfg = db.get(DeviceConfig, device.id)
    eligible = device_sync._eligible_assets(db, device, cfg.settings if cfg else {})
    if not eligible:
        raise APIError(409, "NO_PLAYABLE_ASSETS", "设备轮播池里还没有可用照片")
    ordered = sorted(eligible, key=lambda a: (a.created_at, a.id))
    ids = [a.id for a in ordered]
    cur = ids.index(st.current_asset_id) if st and st.current_asset_id in ids else -1
    step = 1 if action == "next" else -1
    chosen = ordered[(cur + step) % len(ordered)]
    ev = TakeoverEvent(device_id=device.id, created_by_user_id=actor.user.id, kind=action, asset_id=chosen.id, display_policy="next_only", priority=75, start_at=utcnow(), status="queued")
    db.add(ev); db.flush()
    audit(db, action=f"device.playback.{action}", resource_type="takeover_event", resource_id=ev.id, user_id=actor.user.id, details={"device_id": device.id, "asset_id": chosen.id}, ip=client_ip(request))
    db.commit()
    delivered = await hub.notify(device.id, "plan_updated")
    return {"accepted": True, "takeover_id": ev.id, "asset_id": chosen.id, "asset_title": chosen.title, "delivered_hint": delivered, "status": "queued"}


@router.post("/devices/{device_id}/playback/favorite")
async def favorite_current(device_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "sender")
    st = db.get(DeviceState, device.id)
    asset = db.get(MediaAsset, st.current_asset_id) if st and st.current_asset_id else None
    if asset is None or asset.status != "active":
        raise APIError(409, "NO_CURRENT_PHOTO", "当前没有正在显示的照片")
    if asset.owner_user_id != device.owner_user_id and asset.owner_user_id != actor.user.id:
        raise forbidden("Cannot favorite this asset")
    asset.is_favorite = not asset.is_favorite
    audit(db, action="device.playback.favorite", resource_type="media", resource_id=asset.id, user_id=actor.user.id, details={"device_id": device.id, "is_favorite": asset.is_favorite}, ip=client_ip(request))
    db.commit()
    return {"accepted": True, "asset_id": asset.id, "is_favorite": asset.is_favorite}


class LockIn(BaseModel):
    asset_id: str | None = None
    lock_expires_at: str | None = None


@router.post("/devices/{device_id}/playback/lock")
async def lock_current(device_id: str, payload: LockIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "sender")
    st = db.scalar(select(DeviceState).where(DeviceState.device_id == device.id).with_for_update())
    aid = payload.asset_id or (st.current_asset_id if st else None)
    if not aid:
        raise APIError(409, "NO_CURRENT_PHOTO", "当前没有可锁定的照片")
    asset = _assert_asset_for_device(db, device, actor, _role_for(db, actor.user, device) or "viewer", aid)
    if asset.media_type != "image":
        raise APIError(422, "NOT_AN_IMAGE", "只能锁定照片")
    exp = None
    if payload.lock_expires_at:
        exp = device_sync.parse_dt(payload.lock_expires_at)
        if exp is None or exp <= utcnow():
            raise APIError(422, "INVALID_LOCK_EXPIRY", "lock_expires_at 需为将来的 ISO-8601 时间")
    st.locked_asset_id = asset.id; st.lock_mode = "manual"; st.lock_expires_at = exp; st.locked_by_user_id = actor.user.id
    audit(db, action="device.lock", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"asset_id": asset.id, "lock_expires_at": iso(exp)}, ip=client_ip(request))
    db.commit()
    delivered = await hub.notify(device.id, "plan_updated")
    return {"accepted": True, "locked_asset": {"id": asset.id, "title": asset.title}, "lock_expires_at": iso(exp), "delivered_hint": delivered, "message": "已锁定当前照片；下一次同步会显示并保持该照片。"}


@router.post("/devices/{device_id}/playback/unlock")
async def unlock_current(device_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "sender")
    st = db.scalar(select(DeviceState).where(DeviceState.device_id == device.id).with_for_update())
    st.locked_asset_id = None; st.lock_mode = None; st.lock_expires_at = None; st.locked_by_user_id = None
    audit(db, action="device.unlock", resource_type="device", resource_id=device.id, user_id=actor.user.id, ip=client_ip(request))
    db.commit()
    delivered = await hub.notify(device.id, "plan_updated")
    return {"accepted": True, "delivered_hint": delivered, "message": "已解除锁定，下一次计划刷新将恢复正常轮播。"}


# ------------------------- collaborators / invitations -------------------------


def _collab_public(db: Session, c: DeviceCollaborator) -> dict:
    u = db.get(User, c.user_id)
    return {"id": c.id, "user_id": c.user_id, "email": u.email if u else None, "display_name": u.display_name if u else "已注销用户", "role": c.role, "status": c.status, "created_at": iso(c.created_at)}


def _redact_removed_member(db: Session, device: Device, user_id: str, now: datetime) -> None:
    owned = list(db.scalars(select(MediaAsset).where(MediaAsset.owner_user_id == user_id)))
    asset_ids = {a.id for a in owned}
    st = db.get(DeviceState, device.id)
    if asset_ids:
        for h in db.scalars(select(DevicePlayHistory).where(DevicePlayHistory.device_id == device.id, DevicePlayHistory.asset_id.in_(asset_ids))):
            h.title_snapshot = "[已移除成员的内容]"; h.story_snapshot = None; h.redacted_at = now
        for ev in db.scalars(select(TakeoverEvent).where(TakeoverEvent.device_id == device.id, TakeoverEvent.status.in_(("queued", "delivering")), TakeoverEvent.asset_id.in_(asset_ids))):
            ev.status = "cancelled"
            if ev.plan_id:
                p = db.get(DisplayPlan, ev.plan_id)
                if p is not None and p.status in ("planned", "delivered"):
                    p.status = "cancelled"
                    if st and st.current_plan_id == p.id:
                        st.current_plan_id = None
        for p in db.scalars(select(DisplayPlan).where(DisplayPlan.device_id == device.id, DisplayPlan.status.in_(("planned", "delivered")), DisplayPlan.asset_id.in_(asset_ids))):
            p.status = "cancelled"
            if st and st.current_plan_id == p.id:
                st.current_plan_id = None
        for ann in db.scalars(select(ScheduledAnnouncement).where(ScheduledAnnouncement.device_id == device.id, ScheduledAnnouncement.status == "pending", ScheduledAnnouncement.asset_id.in_(asset_ids))):
            ann.enabled = False; ann.status = "cancelled"
    clip_ids = {c.id for c in db.scalars(select(VoiceClip).where(VoiceClip.owner_user_id == user_id))}
    if clip_ids:
        for ad in db.scalars(select(AudioDelivery).where(AudioDelivery.device_id == device.id, AudioDelivery.status.in_(("queued", "delivered")), AudioDelivery.voice_clip_id.in_(clip_ids))):
            ad.status = "cancelled"
        for ann in db.scalars(select(ScheduledAnnouncement).where(ScheduledAnnouncement.device_id == device.id, ScheduledAnnouncement.status == "pending", ScheduledAnnouncement.voice_clip_id.in_(clip_ids))):
            ann.enabled = False; ann.status = "cancelled"


@router.get("/devices/{device_id}/collaborators")
def list_collaborators(device_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "viewer")
    rows = list(db.scalars(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.status == "active")))
    owner = db.get(User, device.owner_user_id)
    out = [{"id": "owner", "user_id": device.owner_user_id, "email": owner.email if owner else None, "display_name": owner.display_name if owner else "", "role": "owner", "status": "active", "created_at": iso(device.claimed_at)}]
    out += [_collab_public(db, c) for c in rows]
    return {"items": out}


class CollabIn(BaseModel):
    email: str
    role: str = Field(default="viewer")


class CollabPatch(BaseModel):
    role: str


@router.post("/devices/{device_id}/collaborators")
def add_collaborator(device_id: str, payload: CollabIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device = db.get(Device, device_id)
    if device is None or device.owner_user_id != actor.user.id:
        raise not_found("Device")
    if payload.role not in ("manager", "sender", "viewer"):
        raise APIError(422, "INVALID_ROLE", "协作者角色只能是 manager、sender 或 viewer")
    email = payload.email.strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email or ""):
        raise APIError(422, "INVALID_EMAIL", "请输入有效邮箱")
    owner = db.get(User, device.owner_user_id)
    if owner and owner.email == email:
        raise APIError(409, "ALREADY_OWNER", "设备所有者无需添加为协作者")
    user = db.scalar(select(User).where(User.email == email))
    if user is not None:
        if user.status != "active":
            raise APIError(409, "USER_UNAVAILABLE", "该用户账号当前不可用")
        existing = db.scalar(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.user_id == user.id))
        if existing is not None:
            existing.role = payload.role; existing.status = "active"; existing.removed_at = None
            collab = existing
        else:
            collab = DeviceCollaborator(device_id=device.id, user_id=user.id, role=payload.role, invited_by_user_id=actor.user.id, status="active")
            db.add(collab); db.flush()
        audit(db, action="device.collaborator.add", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"collaborator_user_id": user.id, "role": payload.role}, ip=client_ip(request))
        db.commit()
        return {"status": "added", "collaborator": _collab_public(db, collab), "invite_token": None}
    now = utcnow()
    raw = new_token("ppinv_", 32)
    inv = DeviceInvitation(device_id=device.id, invited_by_user_id=actor.user.id, email=email, role=payload.role, token_hash=hash_token(raw), expires_at=now + timedelta(days=7))
    db.add(inv); db.flush()
    audit(db, action="device.collaborator.invite", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"email": email, "role": payload.role}, ip=client_ip(request))
    db.commit()
    base = settings.public_base_url.rstrip("/")
    return {"status": "invited", "invitation_id": inv.id, "email": email, "role": payload.role, "invite_token": raw, "accept_path": f"/pair?invite={raw}", "accept_url": f"{base}/pair?invite={raw}", "expires_at": iso(inv.expires_at),
            "message": "该邮箱尚未注册。已将邀请链接返回，请复制给受邀者；平台不会自动发送邮件。"}


@router.patch("/devices/{device_id}/collaborators/{user_id}")
def patch_collaborator(device_id: str, user_id: str, payload: CollabPatch, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device = db.get(Device, device_id)
    if device is None or device.owner_user_id != actor.user.id:
        raise not_found("Device")
    if payload.role not in ("manager", "sender", "viewer"):
        raise APIError(422, "INVALID_ROLE", "协作者角色只能是 manager、sender 或 viewer")
    collab = db.scalar(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.user_id == user_id, DeviceCollaborator.status == "active"))
    if collab is None:
        raise not_found("Collaborator")
    collab.role = payload.role
    audit(db, action="device.collaborator.role", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"collaborator_user_id": user_id, "role": payload.role}, ip=client_ip(request))
    db.commit()
    return _collab_public(db, collab)


@router.delete("/devices/{device_id}/collaborators/{user_id}")
async def remove_collaborator(device_id: str, user_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device = db.get(Device, device_id)
    if device is None or device.owner_user_id != actor.user.id:
        raise not_found("Device")
    if user_id == device.owner_user_id:
        raise APIError(422, "CANNOT_REMOVE_OWNER", "不能移除设备所有者")
    collab = db.scalar(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.user_id == user_id, DeviceCollaborator.status == "active"))
    if collab is None:
        raise not_found("Collaborator")
    now = utcnow()
    collab.status = "removed"; collab.removed_at = now
    _redact_removed_member(db, device, user_id, now)
    audit(db, action="device.collaborator.remove", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"collaborator_user_id": user_id, "history_redacted": True}, ip=client_ip(request))
    db.commit()
    await hub.notify(device.id, "plan_updated")
    return {"ok": True, "message": "已移除协作者；其个人照片已从后续轮播与待执行队列中排除，历史播放记录已脱敏保留。"}


@router.get("/devices/{device_id}/invitations")
def list_invitations(device_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device = db.get(Device, device_id)
    if device is None or device.owner_user_id != actor.user.id:
        raise not_found("Device")
    now = utcnow()
    rows = list(db.scalars(select(DeviceInvitation).where(DeviceInvitation.device_id == device.id).order_by(DeviceInvitation.created_at.desc()).limit(50)))
    return {"items": [{"id": x.id, "email": x.email, "role": x.role, "expires_at": iso(x.expires_at), "accepted_at": iso(x.accepted_at), "revoked_at": iso(x.revoked_at), "created_at": iso(x.created_at), "pending": x.accepted_at is None and x.revoked_at is None and x.expires_at > now} for x in rows]}


async def accept_invitation_common(token: str, request: Request, actor: Actor, db: Session):
    inv = db.scalar(select(DeviceInvitation).where(DeviceInvitation.token_hash == hash_token(token or "")).with_for_update())
    now = utcnow()
    if inv is None or inv.revoked_at is not None or inv.accepted_at is not None or inv.expires_at <= now:
        raise APIError(404, "INVITATION_INVALID", "邀请链接无效或已过期")
    if actor.user.email.lower() != inv.email.lower():
        raise APIError(403, "INVITE_EMAIL_MISMATCH", "请使用收到邀请的邮箱登录后接受邀请")
    device = db.get(Device, inv.device_id)
    if device is None or device.status in ("unbound", "revoked"):
        raise APIError(410, "INVITATION_INVALID", "设备已解绑，邀请失效")
    existing = db.scalar(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.user_id == actor.user.id))
    if existing is None:
        collab = DeviceCollaborator(device_id=device.id, user_id=actor.user.id, role=inv.role, invited_by_user_id=inv.invited_by_user_id, status="active")
        db.add(collab)
    else:
        existing.role = inv.role; existing.status = "active"; existing.removed_at = None
    inv.accepted_at = now; inv.accepted_by_user_id = actor.user.id
    audit(db, action="device.invitation.accept", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"role": inv.role}, ip=client_ip(request))
    db.commit()
    return {"ok": True, "device_id": device.id, "device_name": device.name, "role": inv.role}


class InviteAcceptIn(BaseModel):
    token: str


@router.post("/device-invitations/accept")
async def accept_invitation(payload: InviteAcceptIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    return await accept_invitation_common(payload.token, request, actor, db)


# ------------------------- linked albums -------------------------


class AlbumLinkIn(BaseModel):
    album_id: str


@router.get("/devices/{device_id}/albums")
def list_device_albums(device_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "viewer")
    links = list(db.scalars(select(DeviceAlbum).where(DeviceAlbum.device_id == device.id)))
    out = []
    for l in links:
        a = db.get(Album, l.album_id)
        if a is None:
            continue
        cnt = int(db.scalar(select(func.count()).select_from(AlbumItem).where(AlbumItem.album_id == a.id)) or 0)
        out.append({"id": a.id, "name": a.name, "description": a.description, "item_count": cnt, "owner_user_id": a.owner_user_id, "added_by_user_id": l.added_by_user_id})
    return {"items": out}


@router.post("/devices/{device_id}/albums")
async def link_device_album(device_id: str, payload: AlbumLinkIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "manager")
    album = db.get(Album, payload.album_id)
    if album is None or (not album.is_system and album.owner_user_id not in (device.owner_user_id, actor.user.id)):
        raise not_found("Album")
    link = db.get(DeviceAlbum, (device.id, album.id))
    if link is None:
        db.add(DeviceAlbum(device_id=device.id, album_id=album.id, added_by_user_id=actor.user.id))
        # Sessions here disable autoflush. Persist the link before settings validation
        # checks that every playback source is actually linked to this device.
        db.flush()
    cfg = db.scalar(select(DeviceConfig).where(DeviceConfig.device_id == device.id).with_for_update())
    if cfg is not None:
        settings = copy.deepcopy(cfg.settings or {})
        pb = settings.setdefault("playback", {})
        sources = list(pb.get("sources") or [])
        if not any(isinstance(s, dict) and s.get("album_id") == album.id for s in sources):
            sources.append({"album_id": album.id, "weight": 1})
            pb["sources"] = sources
            validated = validate_device_settings(db, settings, device.id)
            cfg.settings = validated; cfg.version += 1; cfg.updated_by_user_id = actor.user.id; cfg.updated_at = utcnow()
            db.add(DeviceConfigRevision(device_id=device.id, version=cfg.version, settings=validated, updated_by_user_id=actor.user.id))
    audit(db, action="device.album.link", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"album_id": album.id, "config_version": cfg.version if cfg else None}, ip=client_ip(request))
    db.commit()
    await hub.notify(device.id, "config_updated")
    return {"ok": True, "album_id": album.id, "config_version": cfg.version if cfg else None}


@router.delete("/devices/{device_id}/albums/{album_id}")
async def unlink_device_album(device_id: str, album_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "manager")
    link = db.get(DeviceAlbum, (device.id, album_id))
    if link is None:
        raise not_found("Device album")
    db.delete(link)
    cfg = db.scalar(select(DeviceConfig).where(DeviceConfig.device_id == device.id).with_for_update())
    if cfg is not None:
        settings = copy.deepcopy(cfg.settings or {})
        pb = settings.setdefault("playback", {})
        sources = [s for s in (pb.get("sources") or []) if not (isinstance(s, dict) and s.get("album_id") == album_id)]
        if sources != (pb.get("sources") or []):
            pb["sources"] = sources
            try:
                cfg.settings = validate_device_settings(db, settings, device.id)
                cfg.version += 1; cfg.updated_by_user_id = actor.user.id; cfg.updated_at = utcnow()
                db.add(DeviceConfigRevision(device_id=device.id, version=cfg.version, settings=cfg.settings, updated_by_user_id=actor.user.id))
            except APIError:
                # Removing a source should always be valid; if not, leave the config itself unchanged.
                pass
    audit(db, action="device.album.unlink", resource_type="device", resource_id=device.id, user_id=actor.user.id, details={"album_id": album_id}, ip=client_ip(request))
    db.commit()
    await hub.notify(device.id, "config_updated")
    return {"ok": True}


# ------------------------- share links -------------------------


class ShareLinkIn(BaseModel):
    mode: str = Field(pattern="^[fd]$")
    label: str = Field(default="", max_length=80)
    expires_in_days: int | None = Field(default=None, ge=1, le=3650)
    max_uses: int | None = Field(default=None, ge=1, le=1000000)


def share_public(db: Session, s: DeviceShareLink) -> dict:
    path = f"/{s.mode}/{s.id}"  # unreachable placeholder; real token only at creation
    return {"id": s.id, "mode": s.mode, "label": s.label, "enabled": s.enabled, "expires_at": iso(s.expires_at), "max_uses": s.max_uses, "use_count": s.use_count, "created_at": iso(s.created_at), "last_used_at": iso(s.last_used_at)}


@router.get("/devices/{device_id}/share-links")
def list_share_links(device_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "manager")
    rows = list(db.scalars(select(DeviceShareLink).where(DeviceShareLink.device_id == device.id).order_by(DeviceShareLink.created_at.desc())))
    return {"items": [share_public(db, s) for s in rows]}


@router.post("/devices/{device_id}/share-links", status_code=201)
def create_share_link(device_id: str, payload: ShareLinkIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, role = _get_device(db, actor, device_id, "manager")
    raw = new_token("ppshare_", 32)
    now = utcnow()
    sl = DeviceShareLink(device_id=device.id, created_by_user_id=actor.user.id, mode=payload.mode, token_hash=hash_token(raw), label=payload.label.strip()[:80], expires_at=(now + timedelta(days=payload.expires_in_days)) if payload.expires_in_days else None, max_uses=payload.max_uses, use_count=0, enabled=True)
    db.add(sl); db.flush()
    audit(db, action="device.share_link.create", resource_type="device_share_link", resource_id=sl.id, user_id=actor.user.id, details={"device_id": device.id, "mode": payload.mode, "label": sl.label}, ip=client_ip(request))
    db.commit()
    base = settings.public_base_url.rstrip("/")
    path = f"/{payload.mode}/{raw}"
    out = share_public(db, sl)
    out.update({"token": raw, "path": path, "url": base + path, "note": f"这是 {'访客上传 / NFC 留言' if payload.mode == 'f' else '只读设备展示'} 链接；请妥善保管，令牌只显示这一次。"})
    return out


@router.delete("/devices/{device_id}/share-links/{link_id}")
def revoke_share_link(device_id: str, link_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    device, _ = _get_device(db, actor, device_id, "manager")
    sl = db.get(DeviceShareLink, link_id)
    if sl is None or sl.device_id != device.id:
        raise not_found("Share link")
    sl.enabled = False
    audit(db, action="device.share_link.revoke", resource_type="device_share_link", resource_id=sl.id, user_id=actor.user.id, details={"device_id": device.id}, ip=client_ip(request))
    db.commit()
    return {"ok": True}


# ------------------------- device groups -------------------------


class GroupIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)


@router.get("/device-groups")
def list_groups(actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(DeviceGroup).where(DeviceGroup.owner_user_id == actor.user.id).order_by(DeviceGroup.name)))
    counts = {g.id: 0 for g in rows}
    for d in db.scalars(select(Device).where(Device.owner_user_id == actor.user.id, Device.group_id.is_not(None), Device.status.notin_(("unbound", "revoked")))):
        if d.group_id in counts:
            counts[d.group_id] += 1
    return {"items": [{"id": g.id, "name": g.name, "device_count": counts.get(g.id, 0), "created_at": iso(g.created_at)} for g in rows]}


@router.post("/device-groups", status_code=201)
def create_group(payload: GroupIn, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    grp = DeviceGroup(owner_user_id=actor.user.id, name=payload.name.strip()[:80])
    db.add(grp); db.commit(); db.refresh(grp)
    return {"id": grp.id, "name": grp.name, "device_count": 0, "created_at": iso(grp.created_at)}


@router.patch("/device-groups/{group_id}")
def patch_group(group_id: str, payload: GroupIn, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    grp = db.get(DeviceGroup, group_id)
    if grp is None or grp.owner_user_id != actor.user.id:
        raise not_found("Device group")
    grp.name = payload.name.strip()[:80]
    db.commit()
    return {"id": grp.id, "name": grp.name, "created_at": iso(grp.created_at)}


@router.delete("/device-groups/{group_id}")
def delete_group(group_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    grp = db.get(DeviceGroup, group_id)
    if grp is None or grp.owner_user_id != actor.user.id:
        raise not_found("Device group")
    for d in db.scalars(select(Device).where(Device.owner_user_id == actor.user.id, Device.group_id == group_id)):
        d.group_id = None
    db.delete(grp); db.commit()
    return {"ok": True}
