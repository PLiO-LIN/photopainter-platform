"""Celery tasks: AI image/card generation and periodic retention/expiry cleanup.

Every task opens its own short-lived DB session. Worker settings: concurrency=1,
max-tasks-per-child=50, prefetch=1, memory limited by systemd.
"""
from __future__ import annotations

import logging
from datetime import timedelta

from sqlalchemy import delete, select

from .audit import audit
from .celery_app import celery_app
from .config import settings
from .db import SessionLocal
from .errors import APIError
from .models import (
    AiGenerationJob, AudioDelivery, AuditLog, DeviceCommand, DeviceEnrollment, DeviceInvitation,
    DevicePlayHistory, DeviceSyncCache, DeviceSyncLog, DeviceTelemetry, DeviceTelemetryHourly,
    MediaAsset, StorageReservation, TakeoverEvent, User, VoiceClip, WebhookDelivery, utcnow,
)
from .services import device_sync, intelligence
from .services.media import create_image_asset
from .services.storage import object_delete_files, purge_media
from .ws_hub import publish_notify

logger = logging.getLogger("photopainter.tasks")


@celery_app.task(name="app.tasks.run_generation_job", bind=True, max_retries=0)
def run_generation_job(self, job_id: str) -> dict:
    db = SessionLocal()
    try:
        job = db.get(AiGenerationJob, job_id)
        if job is None:
            return {"ok": False, "error": "JOB_NOT_FOUND"}
        if job.status != "queued":
            return {"ok": True, "skipped": True, "status": job.status}
        job.status = "running"; job.started_at = utcnow(); db.commit()
        try:
            user = db.get(User, job.user_id)
            if user is None or user.status != "active":
                raise APIError(403, "ACCOUNT_UNAVAILABLE", "任务所属账号不可用")
            out = intelligence.generate_image(db, job.prompt, job.style or "")
            asset = create_image_asset(
                db, uploader=user, data=out["image"], filename=f"ai-{job.kind}-{job.id[:8]}.png", content_type="image/png",
                title=(str((job.result or {}).get("requested_title") or "").strip() or job.prompt[:100]), story=("AI 生成" + (f" · {job.style}" if job.style else ""))[:2000],
                source="ai", source_label=(out.get("model") or "AI")[:80], tags=["ai", job.kind],
            )
            job = db.get(AiGenerationJob, job_id)
            if job is None or job.status == "cancelled":
                db.rollback()
                return {"ok": False, "cancelled": True}
            job.status = "succeeded"
            job.result_asset_id = asset.id
            result = dict(job.result or {})
            result.update({"asset_id": asset.id, "title": asset.title, "width": asset.width, "height": asset.height, "model": out.get("model")})
            job.result = result
            job.error_code = None; job.error_message = None; job.finished_at = utcnow()
            takeover_id = None
            if job.device_id:
                from .models import Device, TakeoverEvent as TE
                dev = db.get(Device, job.device_id)
                if dev is not None and dev.status not in ("unbound", "revoked", "disabled"):
                    ev = TE(device_id=dev.id, created_by_user_id=user.id, kind="ai", asset_id=asset.id, message_text="", display_policy="next_only", priority=60, start_at=utcnow(), status="queued")
                    db.add(ev); db.flush(); takeover_id = ev.id
            audit(db, action="ai.generate.complete", resource_type="ai_job", resource_id=job.id, user_id=user.id, details={"asset_id": asset.id, "device_id": job.device_id, "takeover_id": takeover_id, "model": out.get("model")})
            db.commit()
            if takeover_id and job.device_id:
                publish_notify(job.device_id, "plan_updated")
            return {"ok": True, "job_id": job.id, "asset_id": asset.id, "takeover_id": takeover_id}
        except APIError as exc:
            db.rollback()
            job = db.get(AiGenerationJob, job_id)
            if job is not None and job.status != "cancelled":
                job.status = "failed"; job.error_code = (exc.code or "GENERATION_FAILED")[:80]; job.error_message = exc.message[:1000]; job.finished_at = utcnow()
                audit(db, action="ai.generate.failed", resource_type="ai_job", resource_id=job.id, user_id=job.user_id, details={"error_code": job.error_code})
                db.commit()
            logger.warning("generation job %s failed: %s", job_id, exc.code)
            return {"ok": False, "error": exc.code}
        except Exception as exc:
            db.rollback()
            job = db.get(AiGenerationJob, job_id)
            if job is not None and job.status != "cancelled":
                job.status = "failed"; job.error_code = "GENERATION_INTERNAL_ERROR"; job.error_message = "生成服务内部错误"; job.finished_at = utcnow()
                audit(db, action="ai.generate.failed", resource_type="ai_job", resource_id=job.id, user_id=job.user_id, details={"error_code": job.error_code})
                db.commit()
            logger.exception("generation job %s internal error", job_id)
            return {"ok": False, "error": "INTERNAL_ERROR"}
    finally:
        db.close()


@celery_app.task(name="app.tasks.cleanup_expired", bind=True)
def cleanup_expired(self) -> dict:
    """Retention + expiry sweep (runs every 10 minutes via beat; idempotent)."""
    db = SessionLocal()
    now = utcnow()
    result: dict[str, int] = {}
    try:
        # Device sync response cache (10 min idempotency window).
        r = db.execute(delete(DeviceSyncCache).where(DeviceSyncCache.expires_at < now)); result["sync_cache"] = r.rowcount or 0
        # Pending enrollments expire.
        expired_enr = list(db.scalars(select(DeviceEnrollment).where(DeviceEnrollment.state == "pending", DeviceEnrollment.expires_at < now)))
        for e in expired_enr:
            e.state = "expired"
        result["enrollments_expired"] = len(expired_enr)
        # Pending invitations expire.
        invs = list(db.scalars(select(DeviceInvitation).where(DeviceInvitation.accepted_at.is_(None), DeviceInvitation.revoked_at.is_(None), DeviceInvitation.expires_at < now)))
        for i in invs:
            i.revoked_at = now
        result["invitations_expired"] = len(invs)
        # Reserved storage TTL.
        resv = list(db.scalars(select(StorageReservation).where(StorageReservation.status == "reserved", StorageReservation.expires_at < now)))
        from .services import quota as quota_service
        for rv in resv:
            quota_service.release_reservation(db, rv)
        result["reservations_expired"] = len(resv)
        # Audio deliveries: no reoffer after 10 minutes unacknowledged; queued offers expire after 24h.
        auds = list(db.scalars(select(AudioDelivery).where(AudioDelivery.status == "delivered", AudioDelivery.delivered_at.is_not(None), AudioDelivery.delivered_at < now - timedelta(minutes=10))))
        for a in auds:
            a.status = "failed"; a.error_code = "AUDIO_ACK_TIMEOUT"; a.acked_at = None
        result["audio_delivery_ack_timeout"] = len(auds)
        auds2 = list(db.scalars(select(AudioDelivery).where(AudioDelivery.status == "queued", AudioDelivery.created_at < now - timedelta(hours=24))))
        for a in auds2:
            a.status = "failed"; a.error_code = "AUDIO_OFFER_EXPIRED"
        result["audio_offer_expired"] = len(auds2)
        # Commands past deadline.
        cmds = list(db.scalars(select(DeviceCommand).where(DeviceCommand.status.in_(("queued", "delivered")), DeviceCommand.expires_at < now)))
        for c in cmds:
            if c.status == "queued":
                c.status = "expired"; c.error_code = "COMMAND_EXPIRED"
            elif c.status == "delivered":
                c.status = "failed"; c.error_code = "COMMAND_ACK_TIMEOUT"
        result["commands_expired"] = len(cmds)
        # Retention windows (align with docs defaults; hard-coded frozen v1.1 values).
        r = db.execute(delete(DeviceTelemetry).where(DeviceTelemetry.recorded_at < now - timedelta(days=30))); result["telemetry_raw_deleted"] = r.rowcount or 0
        r = db.execute(delete(DeviceTelemetryHourly).where(DeviceTelemetryHourly.hour_start < now - timedelta(days=365))); result["telemetry_hourly_deleted"] = r.rowcount or 0
        r = db.execute(delete(DeviceSyncLog).where(DeviceSyncLog.occurred_at < now - timedelta(days=30))); result["sync_logs_deleted"] = r.rowcount or 0
        r = db.execute(delete(DevicePlayHistory).where(DevicePlayHistory.started_at < now - timedelta(days=90))); result["play_history_deleted"] = r.rowcount or 0
        r = db.execute(delete(AuditLog).where(AuditLog.created_at < now - timedelta(days=180))); result["audit_deleted"] = r.rowcount or 0
        r = db.execute(delete(WebhookDelivery).where(WebhookDelivery.received_at < now - timedelta(days=30))); result["webhook_deliveries_deleted"] = r.rowcount or 0
        result.update(device_sync.sweep_device_health_alerts(db, now))
        # Trash auto-purge: objects are removed after the 14-day (or configured) retention.
        trashed = list(db.scalars(select(MediaAsset).where(MediaAsset.status == "trashed", MediaAsset.purge_after.is_not(None), MediaAsset.purge_after < now).limit(200)))
        purge_files = []
        for a in trashed:
            changed = purge_media(db, a)
            purge_files.extend(changed)
            audit(db, action="media.auto_purge", resource_type="media", resource_id=a.id, user_id=None, actor_type="system", details={"freed_bytes": sum(o.size_bytes for o in changed), "objects": len(changed)})
        result["media_auto_purged"] = len(trashed)
        db.commit()
        if purge_files:
            try:
                object_delete_files(db, purge_files)
            except Exception:
                logger.exception("auto purge file deletion failed for %d objects", len(purge_files))
        logger.info("cleanup_expired: %s", result)
        return {"ok": True, **result}
    except Exception:
        db.rollback()
        logger.exception("cleanup_expired failed")
        return {"ok": False}
    finally:
        db.close()
