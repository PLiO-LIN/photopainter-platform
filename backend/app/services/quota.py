"""Per-uploader quota: row-locked reservations, exact ledger, trash vs purge."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..errors import APIError
from ..models import StorageLedger, StorageObject, StorageReservation, User, UserStorageUsage, utcnow
from .settings import get_setting

UNLIMITED = -1


def get_or_create_usage(db: Session, user_id: str) -> UserStorageUsage:
    usage = db.get(UserStorageUsage, user_id)
    if usage is None:
        usage = UserStorageUsage(user_id=user_id, total_bytes=0, reserved_bytes=0, by_category={})
        db.add(usage)
        db.flush()
    return usage


def lock_usage(db: Session, user_id: str) -> UserStorageUsage:
    usage = db.scalar(select(UserStorageUsage).where(UserStorageUsage.user_id == user_id).with_for_update())
    if usage is None:
        usage = get_or_create_usage(db, user_id)
        usage = db.scalar(select(UserStorageUsage).where(UserStorageUsage.user_id == user_id).with_for_update())
    return usage


def effective_limit(db: Session, user: User) -> int:
    if user.quota_bytes is not None:
        return int(user.quota_bytes)
    return int(get_setting(db, "default_user_quota_bytes"))


def quota_state(db: Session, user: User) -> dict:
    usage = get_or_create_usage(db, user.id)
    limit = effective_limit(db, user)
    remaining = None if limit == UNLIMITED else max(0, limit - usage.total_bytes - usage.reserved_bytes)
    percent = None if limit == UNLIMITED else round(min(100.0, (usage.total_bytes + usage.reserved_bytes) * 100.0 / limit), 2) if limit > 0 else 100.0
    if limit == UNLIMITED:
        level = "normal"
    elif percent is not None and percent >= 100:
        level = "full"
    elif percent is not None and percent >= 95:
        level = "critical"
    elif percent is not None and percent >= 80:
        level = "warning"
    else:
        level = "normal"
    return {
        "limit_bytes": limit,
        "unlimited": limit == UNLIMITED,
        "used_bytes": usage.total_bytes,
        "reserved_bytes": usage.reserved_bytes,
        "remaining_bytes": remaining,
        "percent": percent,
        "level": level,
        "thresholds": {"warning": 80, "critical": 95, "full": 100},
        "by_category": dict(usage.by_category or {}),
    }


def reserve(db: Session, user_id: str, amount: int, *, ttl_minutes: int = 30) -> StorageReservation:
    if amount < 0:
        raise ValueError("reservation amount must be non-negative")
    user = db.get(User, user_id)
    if user is None or user.status != "active":
        raise APIError(403, "ACCOUNT_UNAVAILABLE", "Account is not active")
    usage = lock_usage(db, user_id)
    limit = effective_limit(db, user)
    projected = usage.total_bytes + usage.reserved_bytes + amount
    if limit != UNLIMITED and projected > limit:
        raise APIError(
            409,
            "QUOTA_EXCEEDED",
            "Storage quota exceeded",
            details={
                "limit_bytes": limit,
                "used_bytes": usage.total_bytes,
                "reserved_bytes": usage.reserved_bytes,
                "required_bytes": amount,
                "remaining_bytes": max(0, limit - usage.total_bytes - usage.reserved_bytes),
            },
        )
    now = utcnow()
    res = StorageReservation(
        user_id=user_id, bytes=amount, status="active", created_at=now,
        expires_at=now + timedelta(minutes=ttl_minutes),
    )
    db.add(res)
    usage.reserved_bytes += amount
    usage.updated_at = now
    db.flush()
    return res


def release_reservation(db: Session, res: StorageReservation | None) -> None:
    if res is None or res.status != "active":
        return
    usage = lock_usage(db, res.user_id)
    usage.reserved_bytes = max(0, usage.reserved_bytes - res.bytes)
    res.status = "released"
    usage.updated_at = utcnow()
    db.flush()


def finalize_reservation(db: Session, res: StorageReservation, actual_total: int) -> None:
    """Consume a reservation; usage.total_bytes is incremented separately per object."""
    if res.status != "active":
        return
    if actual_total > res.bytes:
        raise APIError(409, "QUOTA_RESERVATION_UNDERFLOW", "Stored bytes exceed reserved quota")
    usage = lock_usage(db, res.user_id)
    usage.reserved_bytes = max(0, usage.reserved_bytes - res.bytes)
    usage.updated_at = utcnow()
    res.status = "committed"
    res.committed_at = utcnow()
    db.flush()


def record_object_charge(db: Session, user_id: str, size_bytes: int, category: str, reason: str, ref_type: str, ref_id: str | None) -> None:
    usage = lock_usage(db, user_id)
    usage.total_bytes += size_bytes
    by_cat = dict(usage.by_category or {})
    by_cat[category] = by_cat.get(category, 0) + size_bytes
    usage.by_category = by_cat
    usage.updated_at = utcnow()
    db.add(StorageLedger(user_id=user_id, delta_bytes=size_bytes, reason=reason, ref_type=ref_type, ref_id=ref_id))
    db.flush()


def record_object_release(db: Session, user_id: str, size_bytes: int, category: str, reason: str, ref_type: str, ref_id: str | None) -> None:
    usage = lock_usage(db, user_id)
    if usage.total_bytes < size_bytes:
        raise RuntimeError("quota ledger underflow: releasing more bytes than used")
    usage.total_bytes -= size_bytes
    by_cat = dict(usage.by_category or {})
    by_cat[category] = max(0, by_cat.get(category, 0) - size_bytes)
    if by_cat[category] == 0:
        by_cat.pop(category)
    usage.by_category = by_cat
    usage.updated_at = utcnow()
    db.add(StorageLedger(user_id=user_id, delta_bytes=-size_bytes, reason=reason, ref_type=ref_type, ref_id=ref_id))
    db.flush()


def ledger_sum(db: Session, user_id: str) -> int:
    from sqlalchemy import func
    return int(db.scalar(select(func.coalesce(func.sum(StorageLedger.delta_bytes), 0)).where(StorageLedger.user_id == user_id)) or 0)


def active_object_sum(db: Session, user_id: str) -> int:
    from sqlalchemy import func
    return int(db.scalar(select(func.coalesce(func.sum(StorageObject.size_bytes), 0)).where(
        StorageObject.owner_user_id == user_id, StorageObject.state == "active"
    )) or 0)
