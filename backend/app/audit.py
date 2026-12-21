"""Audit logging helper. Never pass raw secrets, passwords or tokens as details."""
from __future__ import annotations

from sqlalchemy.orm import Session

from .models import AuditLog


def audit(
    db: Session,
    *,
    action: str,
    resource_type: str,
    resource_id: str | None = None,
    user_id: str | None = None,
    actor_type: str = "user",
    actor_id: str | None = None,
    details: dict | None = None,
    ip: str | None = None,
) -> None:
    safe = {}
    for k, v in (details or {}).items():
        if any(word in k.lower() for word in ("password", "token", "secret", "key", "authorization")):
            continue
        if isinstance(v, str) and len(v) > 500:
            v = v[:500] + "…"
        safe[k] = v
    db.add(AuditLog(
        actor_user_id=user_id,
        actor_type=actor_type,
        actor_id=actor_id or user_id,
        action=action,
        resource_type=resource_type,
        resource_id=resource_id,
        details=safe,
        ip=ip,
    ))
