from __future__ import annotations

import json
import os
import re
import shutil
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from cryptography import x509
from fastapi import APIRouter, Depends, File, Form, Query, Request, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import case, func, or_, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..config import settings
from ..db import get_db
from ..deps import client_ip, get_current_user, iso, require_session_admin
from ..errors import APIError, forbidden, not_found
from ..models import (
    AiGenerationJob, ApiToken, AuditLog, Device, DeviceAlert, DeviceCollaborator, DeviceInvitation,
    DeviceShareLink, DeviceState, FirmwareRelease, FirmwareRollout, FirmwareRolloutDevice, IntegrationConfig,
    InviteCode, MediaAsset, PublicMaterial, ScheduledAnnouncement, StorageBackend, StorageObject,
    TakeoverEvent, User, UserSession, UserStorageUsage, VoiceClip, WebhookEndpoint, utcnow,
)
from ..ratelimit import clear as rl_clear
from ..security import decrypt_json, decrypt_secret, encrypt_secret, hash_token, new_token
from ..services import quota as quota_service
from ..services import render_cache
from ..services.ota import HARDWARE_MODEL, PARTITIONS, build_manifest, semver_tuple, sha256_bytes, sign_manifest, validate_firmware_binary, verify_manifest
from ..services.netguard import URISafetyError, validate_public_url
from ..services.settings import SYSTEM_SETTINGS_DEFAULTS, get_all_system_settings, get_setting, set_setting, validate_system_settings_patch
from ..services.storage import COSDriver, LocalDriver, StagedFile, active_backend, ensure_local_backend, get_driver, store_files
from ..services.templates import TEMPLATE_MAP
from ..ws_hub import hub

router = APIRouter(prefix="/api/v1/admin", tags=["admin"])
ALL_SCOPES = {"*", "mcp", "devices:read", "devices:write", "takeover:write", "media:read", "media:write", "chat"}


# ------------------------- usage & health -------------------------


@router.get("/usage")
def usage(admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    user_row = db.execute(
        select(
            func.count(User.id).label("total"),
            func.coalesce(func.sum(case((User.status == "active", 1), else_=0)), 0).label("active"),
            func.coalesce(func.sum(case((User.role == "super_admin", 1), else_=0)), 0).label("admins"),
            func.coalesce(func.sum(case((User.quota_bytes == -1, 1), else_=0)), 0).label("unlimited"),
        )
    ).one()
    user_total = int(user_row.total or 0)
    user_active = int(user_row.active or 0)
    user_admins = int(user_row.admins or 0)
    unlimited_users = int(user_row.unlimited or 0)

    device_rows = list(db.execute(select(Device.id, Device.status)))
    devices_total = len(device_rows)
    devices_online = sum(1 for row in device_rows if hub.online(row.id))
    devices_active = sum(1 for row in device_rows if row.status == "active")
    devices_pending = sum(1 for row in device_rows if row.status == "pending")
    devices_disabled = sum(1 for row in device_rows if row.status == "disabled")
    devices_unbound = sum(1 for row in device_rows if row.status in ("unbound", "revoked"))

    media_row = db.execute(
        select(
            func.count(MediaAsset.id).label("assets"),
            func.coalesce(func.sum(case((MediaAsset.media_type == "image", 1), else_=0)), 0).label("images"),
            func.coalesce(func.sum(case((MediaAsset.media_type == "audio", 1), else_=0)), 0).label("audio"),
            func.coalesce(func.sum(MediaAsset.original_bytes), 0).label("total_bytes"),
        ).where(MediaAsset.status != "purged")
    ).one()

    cat_rows = list(
        db.execute(
            select(
                StorageObject.category,
                func.coalesce(func.sum(StorageObject.size_bytes), 0).label("bytes"),
            )
            .where(StorageObject.state == "active")
            .group_by(StorageObject.category)
        )
    )
    by_cat = {str(r.category): int(r.bytes or 0) for r in cat_rows}
    used_bytes = sum(by_cat.values())

    default_quota = int(get_setting(db, "default_user_quota_bytes") or 0)
    quota_rows = list(
        db.execute(
            select(UserStorageUsage.total_bytes, UserStorageUsage.reserved_bytes, User.quota_bytes)
            .outerjoin(User, User.id == UserStorageUsage.user_id)
        )
    )
    reserved_bytes = sum(int(r.reserved_bytes or 0) for r in quota_rows)
    accounted_bytes = sum(int(r.total_bytes or 0) for r in quota_rows)
    over_80 = 0
    for r in quota_rows:
        used = int(r.total_bytes or 0)
        if used <= 0:
            continue
        limit = default_quota if r.quota_bytes is None else int(r.quota_bytes)
        if limit > 0 and (used / limit) >= 0.8:
            over_80 += 1

    jobs = list(db.scalars(select(AiGenerationJob).order_by(AiGenerationJob.created_at.desc()).limit(20)))
    open_alerts = int(db.scalar(select(func.count()).select_from(DeviceAlert).where(DeviceAlert.status == "open")) or 0)
    return {
        "users": {"total": user_total, "active": user_active, "disabled": user_total - user_active, "admins": user_admins},
        "devices": {
            "total": devices_total, "online": devices_online, "active": devices_active,
            "pending": devices_pending, "disabled": devices_disabled, "unbound": devices_unbound,
        },
        "media": {
            "assets": int(media_row.assets or 0),
            "images": int(media_row.images or 0),
            "audio": int(media_row.audio or 0),
            "total_bytes": int(media_row.total_bytes or 0),
        },
        "storage": {
            "used_bytes": used_bytes,
            "reserved_bytes": reserved_bytes,
            "by_category": by_cat,
            "accounted_bytes": accounted_bytes,
            "soft_limit_bytes": int(get_setting(db, "storage_soft_limit_bytes") or 0),
            "safety_margin_bytes": int(get_setting(db, "storage_safety_margin_bytes") or 0),
            "quota_users": len(quota_rows),
            "unlimited_users": unlimited_users,
            "over_80_percent": over_80,
        },
        "jobs": {
            "queued": sum(1 for j in jobs if j.status == "queued"),
            "running": sum(1 for j in jobs if j.status == "running"),
            "failed": sum(1 for j in jobs if j.status == "failed"),
            "recent": [{"id": j.id, "kind": j.kind, "status": j.status, "created_at": iso(j.created_at)} for j in jobs[:10]],
        },
        "alerts_open": open_alerts, "generated_at": iso(utcnow()),
    }


def _tls_info() -> dict:
    p = settings.tls_cert_path
    if not p or not os.path.isfile(p):
        return {"configured": bool(p), "readable": False, "days_remaining": None}
    try:
        cert = x509.load_pem_x509_certificate(Path(p).read_bytes())
        dt = cert.not_valid_after_utc if hasattr(cert, "not_valid_after_utc") else cert.not_valid_after.replace(tzinfo=timezone.utc)
        days = round((dt - utcnow()).total_seconds() / 86400, 2)
        return {
            "configured": True, "readable": True, "not_after": iso(dt),
            "days_remaining": days, "expiring_soon": bool(days < 2), "expired": bool(days <= 0),
        }
    except Exception:
        return {"configured": True, "readable": False, "days_remaining": None}


@router.get("/system/health")
def system_health(admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    db_ok = True
    try:
        db.execute(select(1))
    except Exception:
        db_ok = False
    redis_state = "unavailable"
    try:
        import redis
        r = redis.Redis.from_url(settings.redis_url, socket_connect_timeout=0.5, socket_timeout=0.5)
        redis_state = "ok" if r.ping() else "unavailable"; r.close()
    except Exception:
        pass
    disk = shutil.disk_usage(settings.data_path if settings.data_path.exists() else "/")
    mem = {}
    try:
        for line in open("/proc/meminfo", encoding="utf-8"):
            k, v = line.split(":", 1)
            mem[k] = int(v.strip().split()[0])
    except Exception:
        pass
    cert_file = settings.data_path / "tls_cert_expiry.json"
    tls = _tls_info()
    if not tls.get("readable") and cert_file.exists():
        try:
            tls = json.loads(cert_file.read_text(encoding="utf-8"))
        except Exception:
            pass
    active_rollouts = int(db.scalar(select(func.count()).select_from(FirmwareRollout).where(FirmwareRollout.status == "active")) or 0)
    open_alerts = int(db.scalar(select(func.count()).select_from(DeviceAlert).where(DeviceAlert.status == "open")) or 0)
    return {"service": "photopainter-api", "version": settings.app_version, "env": settings.app_env, "db": "ok" if db_ok else "error", "redis": redis_state,
            "disk": {"total_bytes": disk.total, "used_bytes": disk.used, "free_bytes": disk.free, "percent_used": round(disk.used / max(1, disk.total) * 100, 1)},
            "memory": {"total_kb": mem.get("MemTotal"), "available_kb": mem.get("MemAvailable")},
            "render_cache": render_cache.stats(),
            "tls": tls, "active_rollouts": active_rollouts, "open_alerts": open_alerts, "time": iso(utcnow()),
            "notes": ["memory limits enforced by systemd: api 700M, worker 360M, beat 160M", "storage soft limit and disk safety margin are enforced at upload time"]}


# ------------------------- users -------------------------


def _user_admin_public(db: Session, u: User) -> dict:
    usage = db.get(UserStorageUsage, u.id)
    limit = quota_service.effective_limit(db, u)
    return {"id": u.id, "email": u.email, "display_name": u.display_name, "role": u.role, "status": u.status,
            "quota_bytes": u.quota_bytes, "effective_quota_bytes": limit, "used_bytes": usage.total_bytes if usage else 0,
            "reserved_bytes": usage.reserved_bytes if usage else 0,
            "device_count": int(db.scalar(select(func.count()).select_from(Device).where(Device.owner_user_id == u.id)) or 0),
            "timezone": u.timezone, "locale": u.locale, "last_login_at": iso(u.last_login_at), "created_at": iso(u.created_at), "disabled_at": iso(u.disabled_at)}


@router.get("/users")
def list_users(q: str | None = Query(None, max_length=100), status: str | None = Query(None), limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0), admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    stmt = select(User)
    if q:
        like = f"%{q.strip().lower()}%"
        stmt = stmt.where(or_(func.lower(User.email).like(like), func.lower(User.display_name).like(like)))
    if status:
        stmt = stmt.where(User.status == status)
    total = int(db.scalar(select(func.count()).select_from(stmt.subquery())) or 0)
    rows = list(db.scalars(stmt.order_by(User.created_at.desc()).limit(limit).offset(offset)))
    return {"items": [_user_admin_public(db, u) for u in rows], "total": total, "limit": limit, "offset": offset}


class UserAdminPatch(BaseModel):
    status: str | None = None
    quota_bytes: int | None = None
    display_name: str | None = Field(default=None, min_length=1, max_length=80)
    role: str | None = None


@router.patch("/users/{user_id}")
def patch_user(user_id: str, payload: UserAdminPatch, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    u = db.get(User, user_id)
    if u is None:
        raise not_found("User")
    fields = payload.model_dump(exclude_unset=True)
    now = utcnow()
    if "status" in fields and fields["status"] is not None:
        if fields["status"] not in ("active", "disabled"):
            raise APIError(422, "INVALID_STATUS", "status must be active or disabled")
        if fields["status"] == "disabled" and u.id == admin.id:
            raise APIError(422, "CANNOT_DISABLE_SELF", "不能停用当前登录的管理员账号")
        if fields["status"] == "disabled" and u.status != "disabled":
            u.status = "disabled"; u.disabled_at = now
            for s in db.scalars(select(UserSession).where(UserSession.user_id == u.id, UserSession.revoked_at.is_(None))):
                s.revoked_at = now
            for t in db.scalars(select(ApiToken).where(ApiToken.user_id == u.id, ApiToken.revoked_at.is_(None))):
                t.revoked_at = now
            for d in db.scalars(select(Device).where(Device.owner_user_id == u.id, Device.status.notin_(("unbound", "revoked", "disabled")))):
                d.status = "disabled"
            for ep in db.scalars(select(WebhookEndpoint).where(WebhookEndpoint.user_id == u.id, WebhookEndpoint.enabled == True)):  # noqa: E712
                ep.enabled = False
            for sl in db.scalars(select(DeviceShareLink).join(Device, Device.id == DeviceShareLink.device_id).where(Device.owner_user_id == u.id, DeviceShareLink.enabled == True)):  # noqa: E712
                sl.enabled = False
        elif fields["status"] == "active" and u.status != "active":
            u.status = "active"; u.disabled_at = None
            for d in db.scalars(select(Device).where(Device.owner_user_id == u.id, Device.status == "disabled")):
                d.status = "active" if d.device_token_hash else "pending"
    if "role" in fields and fields["role"] is not None:
        if fields["role"] not in ("user", "super_admin"):
            raise APIError(422, "INVALID_ROLE", "role must be user or super_admin")
        if u.role == "super_admin" and fields["role"] != "super_admin":
            if u.id == admin.id:
                raise APIError(422, "CANNOT_DEMOTE_SELF", "不能降级当前登录的管理员账号")
            others = int(db.scalar(select(func.count()).select_from(User).where(User.role == "super_admin", User.status == "active", User.id != u.id)) or 0)
            if others == 0:
                raise APIError(422, "LAST_ADMIN", "至少需要保留一名启用的超级管理员")
        u.role = fields["role"]
    if "quota_bytes" in fields:
        qv = fields["quota_bytes"]
        if qv is not None and (not isinstance(qv, int) or qv < -1):
            raise APIError(422, "INVALID_QUOTA", "quota_bytes 必须为 null（使用系统默认）、-1（不限）或非负整数")
        u.quota_bytes = qv
    if "display_name" in fields and fields["display_name"]:
        u.display_name = fields["display_name"].strip()[:80]
    audit(db, action="admin.user.update", resource_type="user", resource_id=u.id, user_id=admin.id, details={"fields": list(fields.keys()), "status": u.status, "role": u.role}, ip=client_ip(request))
    db.commit(); db.refresh(u)
    return _user_admin_public(db, u)


# ------------------------- invite codes -------------------------


def _invite_public(i: InviteCode) -> dict:
    now = utcnow()
    return {"id": i.id, "hint": i.hint, "max_uses": i.max_uses, "used_count": i.used_count, "expires_at": iso(i.expires_at), "revoked_at": iso(i.revoked_at), "note": i.note, "created_at": iso(i.created_at),
            "status": "revoked" if i.revoked_at else ("expired" if i.expires_at and i.expires_at <= now else ("used" if i.used_count >= i.max_uses else "active"))}


@router.get("/invites")
def list_invites(admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(InviteCode).order_by(InviteCode.created_at.desc()).limit(200)))
    return {"items": [_invite_public(i) for i in rows]}


class InviteIn(BaseModel):
    max_uses: int = Field(default=1, ge=1, le=1000)
    expires_in_days: int | None = Field(default=30, ge=1, le=365)
    note: str | None = Field(default=None, max_length=200)


@router.post("/invites", status_code=201)
def create_invite(payload: InviteIn, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    raw = new_token("ppinv_", 18)
    inv = InviteCode(code_hash=hash_token(raw), hint=raw[:10], created_by_user_id=admin.id, max_uses=payload.max_uses,
                     expires_at=(utcnow() + timedelta(days=payload.expires_in_days)) if payload.expires_in_days else None,
                     note=(payload.note or "")[:200] or None)
    db.add(inv); db.flush()
    audit(db, action="admin.invite.create", resource_type="invite_code", resource_id=inv.id, user_id=admin.id, details={"max_uses": inv.max_uses, "hint": inv.hint}, ip=client_ip(request))
    db.commit()
    out = _invite_public(inv); out.update({"code": raw, "note_once": "邀请码只显示这一次，请复制后分享给受邀者。"})
    return out


@router.delete("/invites/{invite_id}")
def revoke_invite(invite_id: str, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    inv = db.get(InviteCode, invite_id)
    if inv is None:
        raise not_found("Invite code")
    inv.revoked_at = utcnow()
    audit(db, action="admin.invite.revoke", resource_type="invite_code", resource_id=inv.id, user_id=admin.id, ip=client_ip(request))
    db.commit(); return {"ok": True}


# ------------------------- audits & alerts -------------------------


@router.get("/audits")
def list_audits(action: str | None = Query(None, max_length=100), actor_user_id: str | None = Query(None), resource_type: str | None = Query(None, max_length=60), limit: int = Query(100, ge=1, le=500), offset: int = Query(0, ge=0), admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    stmt = select(AuditLog)
    if action:
        stmt = stmt.where(AuditLog.action.like(action + "%"))
    if actor_user_id:
        stmt = stmt.where(AuditLog.actor_user_id == actor_user_id)
    if resource_type:
        stmt = stmt.where(AuditLog.resource_type == resource_type)
    total = int(db.scalar(select(func.count()).select_from(stmt.subquery())) or 0)
    rows = list(db.scalars(stmt.order_by(AuditLog.id.desc()).limit(limit).offset(offset)))
    return {"items": [{"id": a.id, "actor_user_id": a.actor_user_id, "actor_type": a.actor_type, "actor_id": a.actor_id, "action": a.action, "resource_type": a.resource_type, "resource_id": a.resource_id, "details": a.details or {}, "ip": a.ip, "created_at": iso(a.created_at)} for a in rows], "total": total, "limit": limit, "offset": offset}


def _alert_public(a: DeviceAlert) -> dict:
    return {"id": a.id, "device_id": a.device_id, "kind": a.kind, "severity": a.severity, "title": a.title, "message": a.message, "status": a.status, "details": a.details or {}, "created_at": iso(a.created_at), "resolved_at": iso(a.resolved_at)}


@router.get("/alerts")
def list_alerts(status: str | None = Query(None), limit: int = Query(100, ge=1, le=300), admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    stmt = select(DeviceAlert)
    if status:
        stmt = stmt.where(DeviceAlert.status == status)
    rows = list(db.scalars(stmt.order_by(DeviceAlert.created_at.desc()).limit(limit)))
    return {"items": [_alert_public(a) for a in rows], "total": len(rows)}


@router.post("/alerts/{alert_id}/resolve")
def resolve_alert(alert_id: str, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    a = db.get(DeviceAlert, alert_id)
    if a is None:
        raise not_found("Alert")
    a.status = "resolved"; a.resolved_at = utcnow()
    audit(db, action="admin.alert.resolve", resource_type="device_alert", resource_id=a.id, user_id=admin.id, ip=client_ip(request))
    db.commit(); return _alert_public(a)


# ------------------------- system settings -------------------------


@router.get("/settings")
def get_admin_settings(admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    return {"settings": get_all_system_settings(db), "defaults": SYSTEM_SETTINGS_DEFAULTS}


@router.patch("/settings")
def patch_admin_settings(payload: dict, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    patch = payload.get("settings") if isinstance(payload.get("settings"), dict) else payload
    if not isinstance(patch, dict) or not patch:
        raise APIError(422, "EMPTY_SETTINGS", "没有可保存的设置")
    validated = validate_system_settings_patch(db, patch)
    for k, v in validated.items():
        set_setting(db, k, v, admin.id)
    audit(db, action="admin.settings.update", resource_type="system_setting", resource_id="system", user_id=admin.id, details={"keys": list(patch.keys())}, ip=client_ip(request))
    db.commit()
    return {"settings": get_all_system_settings(db), "saved": True}


# ------------------------- integrations -------------------------


def _integration_public(i: IntegrationConfig) -> dict:
    has_secret = bool(i.secret_encrypted)
    sec = {}
    if has_secret:
        try:
            sec = decrypt_json(i.secret_encrypted) or {}
            if not isinstance(sec, dict):
                sec = {}
        except Exception:
            sec = {}
    masked = {k: ("••••" + str(v)[-4:]) if v else "" for k, v in sec.items() if v}
    return {"id": i.id, "kind": i.kind, "provider": i.provider, "name": i.name, "base_url": i.base_url, "model": i.model,
            "config": i.config or {}, "enabled": i.enabled, "is_default": i.is_default, "has_secret": has_secret, "secret_masked": masked,
            "configured": bool(i.enabled and i.base_url and (i.model or i.kind == "tts" or i.kind == "image") and has_secret),
            "created_at": iso(i.created_at), "updated_at": iso(i.updated_at)}


class IntegrationIn(BaseModel):
    kind: str
    provider: str = "openai_compatible"
    name: str = Field(min_length=1, max_length=120)
    base_url: str = ""
    model: str = ""
    config: dict = Field(default_factory=dict)
    api_key: str | None = None
    secret: dict | None = None
    enabled: bool = True
    is_default: bool = False


@router.get("/integrations")
def list_integrations(admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(IntegrationConfig).order_by(IntegrationConfig.created_at.asc())))
    return {"items": [_integration_public(i) for i in rows]}


def _validate_integration_body(kind: str, base_url: str, provider: str) -> str:
    if kind not in ("llm", "vlm", "image", "tts"):
        raise APIError(422, "INVALID_KIND", "kind 必须为 llm、vlm、image 或 tts")
    if provider not in ("openai_compatible", "openai", "custom"):
        raise APIError(422, "INVALID_PROVIDER", "目前仅支持 openai_compatible / openai 兼容适配器")
    u = (base_url or "").strip().rstrip("/")
    if not u:
        raise APIError(422, "BASE_URL_REQUIRED", "请填写服务 Base URL（OpenAI 兼容 API 根路径）")
    if not re.match(r"^https?://", u, re.I):
        raise APIError(422, "INVALID_BASE_URL", "Base URL 必须以 https:// 或 http:// 开头")
    return u


@router.post("/integrations", status_code=201)
def create_integration(payload: IntegrationIn, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    base = _validate_integration_body(payload.kind, payload.base_url, payload.provider)
    secret_obj: dict = {}
    if payload.secret:
        secret_obj.update({k: str(v) for k, v in payload.secret.items() if v})
    if payload.api_key:
        secret_obj["api_key"] = payload.api_key.strip()
    if payload.is_default:
        for old in db.scalars(select(IntegrationConfig).where(IntegrationConfig.kind == payload.kind, IntegrationConfig.is_default == True)):  # noqa: E712
            old.is_default = False
    i = IntegrationConfig(kind=payload.kind, provider=payload.provider, name=payload.name.strip()[:120], base_url=base, model=payload.model.strip()[:160],
                          config=payload.config or {}, secret_encrypted=encrypt_secret(json.dumps(secret_obj)) if secret_obj else None,
                          enabled=payload.enabled, is_default=payload.is_default, created_by_user_id=admin.id)
    db.add(i); db.flush()
    audit(db, action="admin.integration.create", resource_type="integration_config", resource_id=i.id, user_id=admin.id, details={"kind": i.kind, "provider": i.provider, "name": i.name, "has_secret": bool(secret_obj)}, ip=client_ip(request))
    db.commit(); db.refresh(i)
    return _integration_public(i)


@router.patch("/integrations/{integration_id}")
def patch_integration(integration_id: str, payload: dict, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    i = db.get(IntegrationConfig, integration_id)
    if i is None:
        raise not_found("Integration")
    if "name" in payload:
        i.name = str(payload["name"]).strip()[:120] or i.name
    if "base_url" in payload:
        i.base_url = _validate_integration_body(i.kind, str(payload["base_url"]), i.provider)
    if "model" in payload:
        i.model = str(payload["model"]).strip()[:160]
    if "config" in payload and isinstance(payload["config"], dict):
        i.config = payload["config"]
    if "enabled" in payload:
        i.enabled = bool(payload["enabled"])
    if "is_default" in payload:
        want = bool(payload["is_default"])
        if want:
            for old in db.scalars(select(IntegrationConfig).where(IntegrationConfig.kind == i.kind, IntegrationConfig.is_default == True, IntegrationConfig.id != i.id)):  # noqa: E712
                old.is_default = False
        i.is_default = want
    if "api_key" in payload or "secret" in payload:
        sec = {}
        if i.secret_encrypted:
            try:
                sec = decrypt_json(i.secret_encrypted) or {}
            except Exception:
                sec = {}
        if isinstance(payload.get("secret"), dict):
            for k, v in payload["secret"].items():
                if v:
                    sec[str(k)] = str(v)
        if payload.get("api_key"):
            sec["api_key"] = str(payload["api_key"]).strip()
        if payload.get("clear_secret"):
            sec = {}
        i.secret_encrypted = encrypt_secret(json.dumps(sec)) if sec else None
    audit(db, action="admin.integration.update", resource_type="integration_config", resource_id=i.id, user_id=admin.id, details={"fields": list(payload.keys())}, ip=client_ip(request))
    db.commit(); db.refresh(i)
    return _integration_public(i)


@router.delete("/integrations/{integration_id}")
def delete_integration(integration_id: str, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    i = db.get(IntegrationConfig, integration_id)
    if i is None:
        raise not_found("Integration")
    i.enabled = False; i.is_default = False
    audit(db, action="admin.integration.disable", resource_type="integration_config", resource_id=i.id, user_id=admin.id, ip=client_ip(request))
    db.commit(); return {"ok": True}


@router.post("/integrations/{integration_id}/test")
def test_integration(integration_id: str, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    i = db.get(IntegrationConfig, integration_id)
    if i is None:
        raise not_found("Integration")
    sec = {}
    try:
        sec = decrypt_json(i.secret_encrypted) or {} if i.secret_encrypted else {}
    except Exception:
        sec = {}
    api_key = str(sec.get("api_key") or "") if isinstance(sec, dict) else ""
    if not api_key:
        return {"ok": False, "configured": False, "code": "INTEGRATION_NOT_CONFIGURED", "message": "未配置 API Key，适配器已就绪但不会发起真实请求。"}
    from ..services import intelligence
    return intelligence.test_integration(i)


# ------------------------- public materials -------------------------


def _material_public(m: PublicMaterial) -> dict:
    return {"id": m.id, "name": m.name, "kind": m.kind, "object_id": m.object_id, "source_url": m.source_url, "license": m.license, "attribution": m.attribution, "enabled": m.enabled, "metadata": m.metadata_json or {}, "created_at": iso(m.created_at), "updated_at": iso(m.updated_at)}


@router.get("/public-materials")
def list_public_materials(admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(PublicMaterial).order_by(PublicMaterial.created_at.desc())))
    return {"items": [_material_public(m) for m in rows]}


class MaterialIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    kind: str = Field(default="image", max_length=24)
    source_url: str | None = None
    license: str = Field(default="", max_length=160)
    attribution: str = Field(default="", max_length=240)
    enabled: bool = True
    metadata: dict = Field(default_factory=dict)


@router.post("/public-materials", status_code=201)
def create_public_material(payload: MaterialIn, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    if payload.kind not in ("image", "template", "font", "quote", "texture", "other"):
        raise APIError(422, "INVALID_KIND", "kind 必须为 image、template、font、quote、texture 或 other")
    if payload.source_url:
        try:
            validate_public_url(payload.source_url)
        except URISafetyError as exc:
            raise APIError(422, "URL_NOT_ALLOWED", "素材地址被安全策略拒绝", details={"reason": str(exc)})
    m = PublicMaterial(name=payload.name.strip()[:120], kind=payload.kind, source_url=payload.source_url, license=payload.license.strip()[:160], attribution=payload.attribution.strip()[:240], enabled=payload.enabled, metadata_json=payload.metadata or {}, created_by_user_id=admin.id)
    db.add(m); db.flush()
    audit(db, action="admin.material.create", resource_type="public_material", resource_id=m.id, user_id=admin.id, details={"kind": m.kind, "name": m.name}, ip=client_ip(request))
    db.commit(); db.refresh(m)
    return _material_public(m)


@router.delete("/public-materials/{material_id}")
def delete_public_material(material_id: str, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    m = db.get(PublicMaterial, material_id)
    if m is None:
        raise not_found("Public material")
    m.enabled = False
    audit(db, action="admin.material.disable", resource_type="public_material", resource_id=m.id, user_id=admin.id, ip=client_ip(request))
    db.commit(); return {"ok": True}


# ------------------------- storage backends -------------------------


def _storage_public(b: StorageBackend) -> dict:
    cfg = dict(b.config or {})
    masked_cfg = {}
    for k, v in cfg.items():
        if any(x in k.lower() for x in ("secret", "password", "key_id", "access_key")):
            masked_cfg[k] = "••••" + str(v)[-4:] if v else ""
        else:
            masked_cfg[k] = v
    return {"id": b.id, "name": b.name, "kind": b.kind, "config": masked_cfg, "is_active": b.is_active, "has_secret": bool(b.secret_encrypted), "created_at": iso(b.created_at), "updated_at": iso(b.updated_at)}


@router.get("/storage-backends")
def list_storage(admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    ensure_local_backend(db); db.commit()
    rows = list(db.scalars(select(StorageBackend).order_by(StorageBackend.created_at.asc())))
    counts = {}
    for o in db.scalars(select(StorageObject).where(StorageObject.state == "active")):
        counts[o.backend_id] = counts.get(o.backend_id, 0) + (o.size_bytes or 0)
    out = []
    for b in rows:
        d = _storage_public(b); d["active_bytes"] = counts.get(b.id, 0); d["object_count"] = int(db.scalar(select(func.count()).select_from(StorageObject).where(StorageObject.backend_id == b.id, StorageObject.state == "active")) or 0); out.append(d)
    return {"items": out}


class StorageIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    kind: str
    config: dict = Field(default_factory=dict)
    secret: dict | None = None
    is_active: bool = False


@router.post("/storage-backends", status_code=201)
def create_storage(payload: StorageIn, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    if payload.kind not in ("local", "cos"):
        raise APIError(422, "INVALID_STORAGE_KIND", "存储类型仅支持 local 或 cos")
    if db.scalar(select(StorageBackend).where(StorageBackend.name == payload.name.strip())) is not None:
        raise APIError(409, "STORAGE_NAME_EXISTS", "已存在同名存储后端")
    cfg = dict(payload.config or {})
    sec = {k: str(v) for k, v in (payload.secret or {}).items() if v}
    if payload.kind == "local":
        root = str(cfg.get("root") or "").strip()
        if not root:
            existing = active_backend(db)
            root = (existing.config or {}).get("root") or str(settings.data_path / "objects")
        cfg = {"root": root}
        sec = {}
    else:
        for k in ("bucket", "region"):
            if not cfg.get(k):
                raise APIError(422, "INVALID_STORAGE_CONFIG", f"COS 存储需要 {k}")
        if not (sec.get("secret_id") and sec.get("secret_key")):
            raise APIError(422, "INVALID_STORAGE_SECRET", "COS 存储需要 secret_id 和 secret_key")
    b = StorageBackend(name=payload.name.strip()[:80], kind=payload.kind, config=cfg, secret_encrypted=encrypt_secret(json.dumps(sec)) if sec else None, is_active=False)
    db.add(b); db.flush()
    if payload.is_active or (db.scalar(select(StorageBackend).where(StorageBackend.kind == payload.kind, StorageBackend.is_active == True)) is None and payload.kind == "local"):  # noqa: E712
        for old in db.scalars(select(StorageBackend).where(StorageBackend.is_active == True)):  # noqa: E712
            old.is_active = False
        b.is_active = True
    audit(db, action="admin.storage.create", resource_type="storage_backend", resource_id=b.id, user_id=admin.id, details={"kind": b.kind, "name": b.name}, ip=client_ip(request))
    db.commit(); db.refresh(b); return _storage_public(b)


@router.patch("/storage-backends/{backend_id}")
def patch_storage(backend_id: str, payload: dict, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    b = db.get(StorageBackend, backend_id)
    if b is None:
        raise not_found("Storage backend")
    if payload.get("name"):
        b.name = str(payload["name"]).strip()[:80]
    if isinstance(payload.get("config"), dict):
        merged = dict(b.config or {}); merged.update(payload["config"]); b.config = merged
    if payload.get("is_active") is True:
        for old in db.scalars(select(StorageBackend).where(StorageBackend.is_active == True)):  # noqa: E712
            old.is_active = False
        b.is_active = True
    if isinstance(payload.get("secret"), dict) and payload["secret"]:
        sec = {}
        try:
            sec = decrypt_json(b.secret_encrypted) or {} if b.secret_encrypted else {}
        except Exception:
            sec = {}
        sec.update({k: str(v) for k, v in payload["secret"].items() if v})
        b.secret_encrypted = encrypt_secret(json.dumps(sec))
    audit(db, action="admin.storage.update", resource_type="storage_backend", resource_id=b.id, user_id=admin.id, details={"fields": list(payload.keys()), "is_active": b.is_active}, ip=client_ip(request))
    db.commit(); db.refresh(b); return _storage_public(b)


@router.post("/storage-backends/{backend_id}/test")
def test_storage(backend_id: str, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    b = db.get(StorageBackend, backend_id)
    if b is None:
        raise not_found("Storage backend")
    try:
        drv = get_driver(b)
        key = f"_probe/{uuid.uuid4().hex}.txt"
        drv.put(key, b"photopainter-probe")
        got = drv.get(key)
        drv.delete(key)
        ok = got == b"photopainter-probe"
        return {"ok": ok, "kind": b.kind, "message": "读写探测成功" if ok else "探测数据不一致"}
    except Exception as exc:
        return {"ok": False, "kind": b.kind, "message": f"存储后端探测失败：{type(exc).__name__}"}


# ------------------------- firmware releases & rollouts -------------------------


def _release_public(r: FirmwareRelease) -> dict:
    return {"id": r.id, "version": r.version, "hardware_model": r.hardware_model, "partition": r.partition, "object_id": r.object_id,
            "sha256": r.sha256, "byte_size": r.byte_size, "min_battery_percent": r.min_battery_percent, "require_charging": r.require_charging,
            "force": r.force, "release_notes": r.release_notes, "manifest": r.manifest, "manifest_b64": r.manifest_b64,
            "signature_b64": r.signature_b64, "signature_alg": "ES256", "status": r.status,
            "created_by_user_id": r.created_by_user_id, "created_at": iso(r.created_at), "published_at": iso(r.published_at), "revoked_at": iso(r.revoked_at)}


@router.get("/firmware/releases")
def list_releases(admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(FirmwareRelease).order_by(FirmwareRelease.created_at.desc()).limit(100)))
    return {"items": [_release_public(r) for r in rows]}


@router.post("/firmware/releases", status_code=201)
async def upload_release(request: Request, file: UploadFile = File(...), version: str = Form(...), hardware_model: str = Form(HARDWARE_MODEL), partition: str = Form("ota_1"), min_battery_percent: int = Form(50), require_charging: bool = Form(False), force: bool = Form(False), release_notes: str = Form(""), admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    version = version.strip()
    if not re.fullmatch(r"v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?", version):
        raise APIError(422, "INVALID_VERSION", "version 需为语义化版本，如 1.2.0")
    if hardware_model != HARDWARE_MODEL:
        raise APIError(422, "UNSUPPORTED_HARDWARE", "hardware_model 与当前签名/烧录策略不匹配", details={"expected": HARDWARE_MODEL})
    if partition not in PARTITIONS:
        raise APIError(422, "INVALID_PARTITION", "目标槽位只能是 ota_0 或 ota_1（设备会从另一槽位升级至此槽位）")
    if not (0 <= min_battery_percent <= 100):
        raise APIError(422, "INVALID_MIN_BATTERY", "min_battery_percent 需在 0–100 之间")
    data = await file.read(settings.ota_slot_max_bytes + 1)
    if len(data) > settings.ota_slot_max_bytes:
        raise APIError(413, "FIRMWARE_TOO_LARGE", "固件超出 OTA 槽位上限", details={"max_bytes": settings.ota_slot_max_bytes})
    if not data:
        raise APIError(422, "EMPTY_FILE", "固件文件为空")
    try:
        validate_firmware_binary(data, max_bytes=settings.ota_slot_max_bytes)
        sha = sha256_bytes(data)
        semver_tuple(version)
        manifest = build_manifest(version=version, hardware_model=hardware_model, partition=partition, size=len(data), sha256=sha, min_battery_percent=min_battery_percent, require_charging=require_charging, force=force)
        mb64, sb64 = sign_manifest(manifest)
        verify_manifest(mb64, sb64)
    except FileNotFoundError:
        raise APIError(503, "SIGNING_KEY_MISSING", "OTA 签名私钥未配置，无法发布固件")
    except ValueError as exc:
        raise APIError(422, "INVALID_FIRMWARE", f"固件校验失败：{exc}")
    # Duplicate policy: same sha already present → 409; same version different binary → 409.
    dup = db.scalar(select(FirmwareRelease).where(FirmwareRelease.version == version, FirmwareRelease.status != "revoked"))
    if dup is not None:
        raise APIError(409, "RELEASE_VERSION_EXISTS", "该版本已存在未撤销的发布，请使用新版本号或先撤销旧版本")
    objs = store_files(db, owner_user_id=None, files=[StagedFile(category="ota", content_type="application/octet-stream", data=data, ref_type="firmware", object_key_suffix="bin")], reason="firmware", ref_type="firmware")
    obj = objs[0]
    rel = FirmwareRelease(version=version, hardware_model=hardware_model, partition=partition, object_id=obj.id, sha256=sha, byte_size=len(data), min_battery_percent=min_battery_percent, require_charging=require_charging, force=force, release_notes=release_notes[:2000], manifest=manifest, manifest_b64=mb64, signature_b64=sb64, status="published", created_by_user_id=admin.id, published_at=utcnow())
    db.add(rel); db.flush()
    obj.ref_id = rel.id
    audit(db, action="admin.firmware.publish", resource_type="firmware_release", resource_id=rel.id, user_id=admin.id, details={"version": version, "sha256": sha, "size": len(data), "partition": partition, "min_battery_percent": min_battery_percent, "require_charging": require_charging, "force": force}, ip=client_ip(request))
    db.commit(); db.refresh(rel)
    return _release_public(rel)


@router.post("/firmware/releases/{release_id}/revoke")
def revoke_release(release_id: str, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    rel = db.get(FirmwareRelease, release_id)
    if rel is None:
        raise not_found("Firmware release")
    rel.status = "revoked"; rel.revoked_at = utcnow()
    for ro in db.scalars(select(FirmwareRollout).where(FirmwareRollout.release_id == rel.id, FirmwareRollout.status.in_(("active", "paused", "draft")))):
        ro.status = "cancelled"
    audit(db, action="admin.firmware.revoke", resource_type="firmware_release", resource_id=rel.id, user_id=admin.id, details={"version": rel.version}, ip=client_ip(request))
    db.commit(); return _release_public(rel)


@router.get("/firmware/releases/{release_id}/download")
def download_release(release_id: str, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    rel = db.get(FirmwareRelease, release_id)
    if rel is None:
        raise not_found("Firmware release")
    obj = db.get(StorageObject, rel.object_id)
    if obj is None or obj.state != "active":
        raise APIError(410, "OBJECT_MISSING", "固件对象已不可用")
    from ..services.storage import issue_object_url
    return issue_object_url(obj, ttl_seconds=600, audience="ota")


@router.get("/firmware/rollouts")
def list_rollouts(admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(FirmwareRollout).order_by(FirmwareRollout.created_at.desc()).limit(100)))
    out = []
    for r in rows:
        rel = db.get(FirmwareRelease, r.release_id)
        devs = list(db.scalars(select(FirmwareRolloutDevice).where(FirmwareRolloutDevice.rollout_id == r.id)))
        states: dict[str, int] = {}
        for d in devs:
            states[d.state] = states.get(d.state, 0) + 1
        out.append({"id": r.id, "release_id": r.release_id, "release_version": rel.version if rel else None, "name": r.name, "status": r.status, "canary_percent": r.canary_percent, "target_group_ids": r.target_group_ids or [], "created_at": iso(r.created_at), "started_at": iso(r.started_at), "completed_at": iso(r.completed_at), "states": states, "device_count": len(devs)})
    return {"items": out}


class RolloutIn(BaseModel):
    release_id: str
    name: str = Field(min_length=1, max_length=120)
    canary_percent: int = Field(default=100, ge=1, le=100)
    target_group_ids: list[str] = Field(default_factory=list)


@router.post("/firmware/rollouts", status_code=201)
def create_rollout(payload: RolloutIn, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    rel = db.get(FirmwareRelease, payload.release_id)
    if rel is None:
        raise not_found("Firmware release")
    if rel.status != "published" or rel.revoked_at is not None:
        raise APIError(409, "RELEASE_NOT_PUBLISHED", "只有 published 状态且未撤销的固件可以创建灰度发布")
    active = db.scalar(select(FirmwareRollout).where(FirmwareRollout.release_id == rel.id, FirmwareRollout.status.in_(("active", "paused", "draft"))))
    if active is not None:
        raise APIError(409, "ROLLOUT_EXISTS", "该版本已有进行中的灰度发布")
    ro = FirmwareRollout(release_id=rel.id, name=payload.name.strip()[:120], status="draft", canary_percent=payload.canary_percent, target_group_ids=payload.target_group_ids or [], created_by_user_id=admin.id)
    db.add(ro); db.flush()
    audit(db, action="admin.rollout.create", resource_type="firmware_rollout", resource_id=ro.id, user_id=admin.id, details={"release_id": rel.id, "canary_percent": ro.canary_percent, "target_group_ids": ro.target_group_ids}, ip=client_ip(request))
    db.commit(); db.refresh(ro)
    return {"id": ro.id, "release_id": ro.release_id, "release_version": rel.version, "name": ro.name, "status": ro.status, "canary_percent": ro.canary_percent, "target_group_ids": ro.target_group_ids, "created_at": iso(ro.created_at), "started_at": None, "completed_at": None, "states": {}, "device_count": 0}


def _rollout_action(rollout_id: str, action: str, request: Request, admin: User, db: Session) -> dict:
    ro = db.scalar(select(FirmwareRollout).where(FirmwareRollout.id == rollout_id).with_for_update())
    if ro is None:
        raise not_found("Firmware rollout")
    now = utcnow()
    if action == "start":
        if ro.status != "draft":
            raise APIError(409, "INVALID_ROLLOUT_STATE", "只有草稿状态的灰度可以启动")
        rel = db.get(FirmwareRelease, ro.release_id)
        if rel is None or rel.status != "published" or rel.revoked_at is not None:
            raise APIError(409, "RELEASE_NOT_PUBLISHED", "固件版本已不可发布")
        ro.status = "active"; ro.started_at = now
    elif action == "pause":
        if ro.status != "active":
            raise APIError(409, "INVALID_ROLLOUT_STATE", "只有进行中的灰度可以暂停")
        ro.status = "paused"
    elif action == "resume":
        if ro.status != "paused":
            raise APIError(409, "INVALID_ROLLOUT_STATE", "只有暂停中的灰度可以恢复")
        ro.status = "active"
    elif action == "cancel":
        if ro.status not in ("draft", "active", "paused"):
            raise APIError(409, "INVALID_ROLLOUT_STATE", "该灰度已结束")
        ro.status = "cancelled"
        for d in db.scalars(select(FirmwareRolloutDevice).where(FirmwareRolloutDevice.rollout_id == ro.id, FirmwareRolloutDevice.state.in_(("pending", "offered", "downloading", "verifying", "trial")))):
            d.state = "cancelled"; d.updated_at = now
    audit(db, action=f"admin.rollout.{action}", resource_type="firmware_rollout", resource_id=ro.id, user_id=admin.id, details={"status": ro.status}, ip=client_ip(request))
    db.commit(); db.refresh(ro)
    return {"id": ro.id, "release_id": ro.release_id, "name": ro.name, "status": ro.status, "canary_percent": ro.canary_percent, "target_group_ids": ro.target_group_ids or [], "started_at": iso(ro.started_at), "completed_at": iso(ro.completed_at)}


@router.post("/firmware/rollouts/{rollout_id}/start")
def start_rollout(rollout_id: str, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    return _rollout_action(rollout_id, "start", request, admin, db)


@router.post("/firmware/rollouts/{rollout_id}/pause")
def pause_rollout(rollout_id: str, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    return _rollout_action(rollout_id, "pause", request, admin, db)


@router.post("/firmware/rollouts/{rollout_id}/resume")
def resume_rollout(rollout_id: str, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    return _rollout_action(rollout_id, "resume", request, admin, db)


@router.post("/firmware/rollouts/{rollout_id}/cancel")
def cancel_rollout(rollout_id: str, request: Request, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    return _rollout_action(rollout_id, "cancel", request, admin, db)


@router.get("/firmware/rollouts/{rollout_id}/devices")
def rollout_devices(rollout_id: str, admin: User = Depends(require_session_admin), db: Session = Depends(get_db)):
    ro = db.get(FirmwareRollout, rollout_id)
    if ro is None:
        raise not_found("Firmware rollout")
    rows = list(db.scalars(select(FirmwareRolloutDevice).where(FirmwareRolloutDevice.rollout_id == ro.id).order_by(FirmwareRolloutDevice.updated_at.desc())))
    out = []
    for d in rows:
        dev = db.get(Device, d.device_id)
        out.append({"id": d.id, "device_id": d.device_id, "device_name": dev.name if dev else None, "state": d.state, "version": d.version, "progress": d.progress, "last_error": d.last_error, "offered_at": iso(d.offered_at), "updated_at": iso(d.updated_at), "completed_at": iso(d.completed_at)})
    return {"items": out}
