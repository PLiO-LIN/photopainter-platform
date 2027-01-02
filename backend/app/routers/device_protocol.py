from __future__ import annotations

import json
import secrets
import time
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..config import settings
from ..db import get_db
from ..deps import client_ip, device_from_bearer, get_device, iso
from ..errors import APIError
from ..models import (
    Device, DeviceCardState, DeviceConfig, DeviceEnrollment, DeviceState, DeviceSyncCache, DeviceSyncLog,
    DeviceTelemetry, utcnow,
)
from ..ratelimit import enforce as rl_enforce
from ..security import hash_token, new_token
from ..services import device_sync
from ..services.schedule import compute_next_sync
from ..services.settings import ensure_default_system_settings, get_setting

router = APIRouter(prefix="/device/v1", tags=["device-protocol"])
MAX_SYNC_BYTES = 65536


async def json_body(request: Request, max_bytes: int = MAX_SYNC_BYTES) -> dict:
    raw = await request.body()
    if len(raw) > max_bytes:
        raise APIError(413, "PAYLOAD_TOO_LARGE", "Request body is too large", details={"max_bytes": max_bytes})
    if not raw:
        raise APIError(400, "BAD_REQUEST", "JSON body required")
    try:
        data = json.loads(raw)
    except Exception:
        raise APIError(400, "BAD_REQUEST", "Invalid JSON body")
    if not isinstance(data, dict):
        raise APIError(400, "BAD_REQUEST", "JSON object required")
    return data


def _check_protocol(payload: dict) -> None:
    if payload.get("protocol", 1) != 1:
        raise APIError(400, "PROTOCOL_UNSUPPORTED", "Only protocol 1 is supported")


def _claim_url(token: str) -> str:
    return settings.public_base_url.rstrip("/") + f"/pair?t={token}"


@router.post("/enroll", status_code=201)
async def enroll(request: Request, db: Session = Depends(get_db)):
    ip = client_ip(request)
    rl_enforce(f"enroll_ip:{ip}", 60, 600, "配对请求过于频繁，请稍后再试")
    payload = await json_body(request)
    _check_protocol(payload)
    device_uid = str(payload.get("device_uid") or "").strip()
    if len(device_uid) < 6 or len(device_uid) > 128:
        raise APIError(422, "INVALID_DEVICE_UID", "device_uid must be 6–128 characters")
    rl_enforce(f"enroll_uid:{device_uid}", 15, 600, "该设备配对请求过于频繁")
    now = utcnow()
    # Active bound devices must keep their token and use re-provisioning, never create a new enrollment.
    device = db.scalar(select(Device).where(Device.hardware_id == device_uid))
    if device is not None and device.status not in ("unbound", "revoked"):
        existing = db.scalar(select(DeviceEnrollment).where(DeviceEnrollment.device_id == device.id, DeviceEnrollment.state.in_(("claimed", "active"))).order_by(DeviceEnrollment.created_at.desc()))
        if existing is not None and existing.state == "claimed":
            raise APIError(409, "ENROLL_ALREADY_CLAIMED", "设备已被认领，等待首次同步")
        raise APIError(409, "DEVICE_ALREADY_BOUND", "设备已绑定，请重新配网并保留设备令牌")
    active = db.scalar(select(DeviceEnrollment).where(DeviceEnrollment.hardware_id == device_uid, DeviceEnrollment.state.in_(("pending", "claimed"))).order_by(DeviceEnrollment.created_at.desc()))
    if active is not None and active.state == "claimed" and active.expires_at > now:
        # A claimed-but-not-yet-synced enrollment is closed to new enroll requests; device must poll status.
        raise APIError(409, "ENROLL_ALREADY_CLAIMED", "设备已被认领，等待首次同步")
    if active is not None and active.state == "pending" and active.expires_at <= now:
        active.state = "expired"; db.flush(); active = None
    claim_token = new_token("ppclaim_", 24)
    enroll_token = new_token("ppenr_", 32)
    for _ in range(20):
        code = f"{secrets.randbelow(1000000):06d}"
        clash = db.scalar(select(DeviceEnrollment).where(DeviceEnrollment.claim_code == code, DeviceEnrollment.state == "pending", DeviceEnrollment.expires_at > now))
        if clash is None or (active is not None and clash.id == active.id):
            break
    firmware = payload.get("firmware") or {}
    expires = now + timedelta(minutes=10)
    if active is not None:
        enr = active
        enr.claim_code = code
        enr.claim_token_hash = hash_token(claim_token)
        enr.enrollment_token_hash = hash_token(enroll_token)
        enr.model = str(payload.get("model") or "PhotoPainter")[:64]
        enr.firmware_version = str(firmware.get("version") or "")[:60] or None
        enr.expires_at = expires
    else:
        enr = DeviceEnrollment(
            hardware_id=device_uid, model=str(payload.get("model") or "PhotoPainter")[:64],
            firmware_version=(str(firmware.get("version") or "")[:60] or None), state="pending",
            claim_code=code, claim_token_hash=hash_token(claim_token), enrollment_token_hash=hash_token(enroll_token),
            expires_at=expires,
        )
        db.add(enr); db.flush()
    audit(db, action="device.enroll.created", resource_type="device_enrollment", resource_id=enr.id, actor_type="device", actor_id=device_uid, details={"model": enr.model, "firmware": enr.firmware_version}, ip=ip)
    db.commit()
    return {
        "protocol": 1, "enrollment_id": enr.id, "enrollment_token": enroll_token,
        "pairing": {"code": code, "claim_url": _claim_url(claim_token), "expires_at": iso(expires)},
        "poll_after_ms": 3000,
    }


@router.post("/enroll/status")
async def enroll_status(request: Request, db: Session = Depends(get_db)):
    payload = await json_body(request)
    _check_protocol(payload)
    auth = request.headers.get("Authorization") or ""
    if not auth.lower().startswith("bearer "):
        raise APIError(401, "AUTH_MISSING", "enrollment_token required")
    raw = auth.split(" ", 1)[1].strip()
    enr = db.scalar(select(DeviceEnrollment).where(DeviceEnrollment.enrollment_token_hash == hash_token(raw)).with_for_update())
    if enr is None:
        raise APIError(401, "AUTH_INVALID", "Invalid enrollment token")
    now = utcnow()
    enr.last_polled_at = now
    if enr.state == "active":
        db.commit()
        raise APIError(409, "ENROLLMENT_CLOSED", "设备已完成首次同步，请使用 device_token")
    if enr.state in ("revoked", "expired"):
        db.commit()
        raise APIError(410, "ENROLL_EXPIRED", "配对已过期，请重新生成配对码")
    if enr.state == "pending":
        if enr.expires_at <= now:
            enr.state = "expired"; db.commit()
            raise APIError(410, "ENROLL_EXPIRED", "配对码已过期，请刷新设备屏幕")
        db.commit()
        return {"protocol": 1, "status": "pending", "expires_at": iso(enr.expires_at), "poll_after_ms": 3000}
    if enr.state == "claimed":
        device = db.get(Device, enr.device_id) if enr.device_id else None
        if device is None or device.status in ("unbound", "revoked"):
            db.commit()
            raise APIError(410, "ENROLL_EXPIRED", "设备绑定已取消，请重新配对")
        if device.status == "active":
            enr.state = "active"; enr.activated_at = now; enr.enrollment_token_hash = None
            db.commit()
            raise APIError(409, "ENROLLMENT_CLOSED", "设备已完成首次同步，请使用 device_token")
        if device.status == "disabled":
            db.commit()
            raise APIError(403, "DEVICE_DISABLED", "设备已被禁用")
        # Reissue and rotate the device token; previous token immediately becomes invalid.
        raw_device = new_token("ppd_", 32)
        device.device_token_hash = hash_token(raw_device)
        device.token_issued_at = now
        ensure_default_system_settings(db)
        cfg = db.get(DeviceConfig, device.id)
        if cfg is None:
            from ..services.device_sync import ensure_device_config_state
            cfg, state = ensure_device_config_state(db, device)
        state = db.get(DeviceState, device.id)
        min_refresh = int(get_setting(db, "min_refresh_minutes") or 15)
        next_at, next_reason = compute_next_sync(now, cfg.settings or {}, power_source="battery", pending_action=True, min_refresh_minutes=min_refresh)
        enr.last_polled_at = now
        audit(db, action="device.enroll.token_reissued", resource_type="device", resource_id=device.id, actor_type="device", actor_id=device.id, ip=client_ip(request))
        db.commit()
        return {
            "protocol": 1, "status": "claimed", "device_id": device.id, "device_token": raw_device,
            "server_time": iso(now), "config": {"version": cfg.version, "schema_version": cfg.schema_version, "settings": cfg.settings},
            "next_sync_at": iso(next_at), "next_sync_reason": next_reason,
        }
    raise APIError(409, "ENROLLMENT_CLOSED", "Enrollment is no longer open")


@router.post("/sync")
async def sync(request: Request, db: Session = Depends(get_db)):
    # Latency scope: from entering this route (auth, body parse, cache lookup)
    # until build_sync_response has assembled the response.  JSON encoding,
    # socket send and the post-build commit are excluded; the value is stored
    # on the DeviceSyncLog row created inside build_sync_response.
    started = time.monotonic()
    device = device_from_bearer(request, db, allow_waiting=True)
    payload = await json_body(request)
    _check_protocol(payload)
    request_id = str(payload.get("request_id") or "").strip()
    if not request_id or len(request_id) > 64:
        raise APIError(400, "INVALID_REQUEST_ID", "request_id is required and must be <= 64 chars")
    header_id = request.headers.get("X-Request-Id")
    if header_id and header_id != request_id:
        raise APIError(400, "REQUEST_ID_MISMATCH", "X-Request-Id must match body request_id")
    payload["request_id"] = request_id
    now = utcnow()
    cached = db.scalar(select(DeviceSyncCache).where(DeviceSyncCache.device_id == device.id, DeviceSyncCache.request_id == request_id).order_by(DeviceSyncCache.created_at.desc()))
    if cached is not None and cached.expires_at is not None:
        expires_at = cached.expires_at
        if expires_at.tzinfo is None:
            # Cache expiry is always stored as UTC; SQLite drops the offset on
            # read.  Postgres timestamptz rows are already aware (no-op here).
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if expires_at > now:
            # Existing idempotent fast path: replay the cached response without
            # writing sync logs, telemetry or latency rows (no new sample exists).
            return JSONResponse(cached.response_json)
    try:
        response = device_sync.build_sync_response(db, device, payload, request_ip=client_ip(request), started_monotonic=started)
        db.commit()
    except APIError:
        db.rollback(); raise
    except Exception:
        db.rollback()
        raise
    return response


@router.post("/ack")
async def ack(request: Request, db: Session = Depends(get_db)):
    device = get_device(request, db) if False else device_from_bearer(request, db, allow_waiting=False)
    payload = await json_body(request)
    _check_protocol(payload)
    state = db.scalar(select(DeviceState).where(DeviceState.device_id == device.id).with_for_update())
    if state is None:
        from ..services.device_sync import ensure_device_config_state
        ensure_device_config_state(db, device)
        state = db.scalar(select(DeviceState).where(DeviceState.device_id == device.id).with_for_update())
    now = utcnow()
    acks = payload.get("acks") or []
    if not isinstance(acks, list):
        raise APIError(422, "INVALID_ACKS", "acks must be an array")
    n = device_sync.handle_acks(db, device, state, acks, now)
    device.last_seen_at = now; state.last_seen_at = now
    cfg_row = db.get(DeviceConfig, device.id)
    next_at = state.next_sync_at
    next_reason = state.next_sync_reason
    if cfg_row is not None:
        card_state = db.get(DeviceCardState, device.id)
        next_at, next_reason = device_sync.recompute_next_sync(
            db, device, state, cfg_row.settings or {},
            now=now,
            power_source=(state.power_source if state.power_source in ("battery", "usb") else "battery"),
            card_prefetch_enabled=bool(card_state is not None and card_state.mounted),
        )
    audit(db, action="device.ack", resource_type="device", resource_id=device.id, actor_type="device", actor_id=device.id, details={"count": n})
    db.commit()
    return {
        "accepted": True,
        "server_time": iso(now),
        "processed": n,
        "next_sync_at": iso(next_at),
        "next_sync_reason": next_reason,
    }


@router.post("/telemetry")
async def telemetry(request: Request, db: Session = Depends(get_db)):
    device = device_from_bearer(request, db, allow_waiting=False)
    payload = await json_body(request)
    _check_protocol(payload)
    samples = payload.get("samples") or []
    if not isinstance(samples, list):
        raise APIError(422, "INVALID_SAMPLES", "samples must be an array")
    if len(samples) > 240:
        raise APIError(413, "TOO_MANY_SAMPLES", "At most 240 samples are accepted per request")
    now = utcnow()
    count = 0
    for s in samples:
        if not isinstance(s, dict):
            continue
        device_sync.record_telemetry(db, device.id, s, source="telemetry", received_at=now, clock_estimated=not bool(s.get("recorded_at")))
        count += 1
    state = db.get(DeviceState, device.id)
    if state is not None:
        state.last_seen_at = now; state.connection_state = "online"
    device.last_seen_at = now
    device_sync.audit(db, action="device.telemetry", resource_type="device", resource_id=device.id, actor_type="device", actor_id=device.id, details={"samples": count})
    db.commit()
    return {"accepted": True, "accepted_count": count, "server_time": iso(now)}


@router.get("/render-jobs/{job_id}")
def render_job(job_id: str, request: Request, db: Session = Depends(get_db)):
    device = device_from_bearer(request, db, allow_waiting=False)
    # Rendering is synchronous in v1.1; pending jobs are only returned if a future async worker creates them.
    raise APIError(404, "JOB_NOT_FOUND", "Render job not found or already completed", details={"job_id": job_id[:64], "hint": "sync again; frames are rendered inline"})
