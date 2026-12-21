"""FastAPI dependencies: session/API-token actors, CSRF, device auth and RBAC."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Literal

from fastapi import Depends, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from .config import settings
from .db import get_db
from .errors import APIError, forbidden, not_found
from .models import ApiToken, Device, DeviceCollaborator, User, UserSession, utcnow
from .security import csrf_ok, hash_token

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
ROLE_RANK = {"viewer": 1, "sender": 2, "manager": 3, "owner": 4}
DEVICE_ROLES = {"owner", "manager", "sender", "viewer"}


@dataclass
class Actor:
    user: User
    kind: Literal["session", "api_token"] = "session"
    session: UserSession | None = None
    api_token: ApiToken | None = None
    scopes: list[str] | None = None
    bound_device_id: str | None = None


def _unauth(code: str = "AUTH_MISSING", message: str = "Authentication required") -> APIError:
    return APIError(401, code, message)


def _actor_from_session(request: Request, db: Session) -> Actor | None:
    raw = request.cookies.get(settings.session_cookie_name)
    if not raw:
        return None
    sess = db.scalar(select(UserSession).where(UserSession.token_hash == hash_token(raw)))
    now = utcnow()
    if sess is None or sess.revoked_at is not None or sess.expires_at <= now:
        return None
    user = db.get(User, sess.user_id)
    if user is None or user.status != "active":
        return None
    # Frictionless CSRF: every mutating cookie-authenticated API call must echo the
    # session's unguessable token. API tokens and device tokens are not cookie-auth.
    if request.method not in SAFE_METHODS and request.url.path.startswith("/api/"):
        supplied = request.headers.get("X-CSRF-Token")
        if not csrf_ok(sess.csrf_token, supplied):
            raise APIError(403, "CSRF_INVALID", "Missing or invalid CSRF token")
    if sess.last_seen_at is None or (now - sess.last_seen_at).total_seconds() > 300:
        sess.last_seen_at = now
    return Actor(user=user, kind="session", session=sess)


def _actor_from_api_token(request: Request, db: Session) -> Actor | None:
    auth = request.headers.get("Authorization") or ""
    if not auth.lower().startswith("bearer "):
        return None
    raw = auth.split(" ", 1)[1].strip()
    if raw.startswith("ppd_") or raw.startswith("pps_") or raw.startswith("ppw_"):
        return None
    tok = db.scalar(select(ApiToken).where(ApiToken.token_hash == hash_token(raw)))
    now = utcnow()
    if tok is None or tok.revoked_at is not None or (tok.expires_at is not None and tok.expires_at <= now):
        return None
    user = db.get(User, tok.user_id)
    if user is None or user.status != "active":
        return None
    tok.last_used_at = now
    return Actor(user=user, kind="api_token", api_token=tok, scopes=list(tok.scopes or []), bound_device_id=tok.device_id)


def actor_from_request(request: Request, db: Session) -> Actor | None:
    cached = getattr(request.state, "_pp_actor", None)
    if cached is not None:
        return cached
    actor = _actor_from_session(request, db)
    if actor is None:
        actor = _actor_from_api_token(request, db)
    if actor is not None:
        request.state._pp_actor = actor
    return actor


def get_current_actor(request: Request, db: Session = Depends(get_db)) -> Actor:
    actor = actor_from_request(request, db)
    if actor is None:
        auth = request.headers.get("Authorization") or ""
        if auth:
            raise _unauth("AUTH_INVALID", "Invalid or expired credentials")
        raise _unauth()
    return actor


def get_current_user(actor: Actor = Depends(get_current_actor)) -> User:
    return actor.user


def require_admin(actor: Actor = Depends(get_current_actor)) -> User:
    if actor.user.role != "super_admin":
        raise forbidden("Administrator access required")
    return actor.user


def require_session_admin(actor: Actor = Depends(get_current_actor)) -> User:
    if actor.user.role != "super_admin":
        raise forbidden("Administrator access required")
    if actor.kind == "api_token":
        raise forbidden("Admin endpoints require an interactive administrator session")
    return actor.user


def require_scope(actor: Actor, scope: str) -> None:
    if actor.kind == "api_token" and "*" not in (actor.scopes or []) and scope not in (actor.scopes or []):
        raise APIError(403, "SCOPE_REQUIRED", f"API token lacks scope: {scope}")


def get_device_role(db: Session, user: User, device_id: str) -> str | None:
    device = db.get(Device, device_id)
    if device is None:
        return None
    if device.owner_user_id == user.id:
        return "owner"
    collab = db.scalar(select(DeviceCollaborator).where(
        DeviceCollaborator.device_id == device_id, DeviceCollaborator.user_id == user.id,
        DeviceCollaborator.status == "active",
    ))
    if collab:
        return collab.role
    if user.role == "super_admin":
        return "owner"
    return None


def require_device_role(db: Session, user: User, device_id: str, minimum: str = "viewer") -> tuple[Device, str]:
    device = db.get(Device, device_id)
    if device is None:
        raise not_found("Device")
    role = get_device_role(db, user, device_id)
    if role is None:
        # Do not confirm existence of devices outside the actor's scope.
        raise not_found("Device")
    if ROLE_RANK.get(role, 0) < ROLE_RANK[minimum]:
        raise forbidden(f"Requires device role {minimum} or higher")
    if device.status in ("unbound", "revoked"):
        raise APIError(410, "DEVICE_UNBOUND", "Device has been unbound")
    return device, role


def require_takeover_writer(db: Session, actor: Actor, device_id: str) -> tuple[Device, str]:
    if actor.kind == "api_token" and actor.bound_device_id and actor.bound_device_id != device_id:
        raise forbidden("API token is bound to a different device")
    require_scope(actor, "takeover:write")
    return require_device_role(db, actor.user, device_id, "sender")


def device_from_bearer(request: Request, db: Session, *, allow_waiting: bool = False) -> Device:
    auth = request.headers.get("Authorization") or ""
    if not auth.lower().startswith("bearer "):
        raise _unauth("AUTH_MISSING", "Device token required")
    raw = auth.split(" ", 1)[1].strip()
    if not raw:
        raise _unauth("AUTH_MISSING", "Device token required")
    device = db.scalar(select(Device).where(Device.device_token_hash == hash_token(raw)))
    if device is None:
        raise _unauth("AUTH_INVALID", "Unknown device token")
    if device.status in ("unbound", "revoked") or device.revoked_at is not None:
        raise APIError(401, "DEVICE_REVOKED", "Device token has been revoked")
    if device.status == "disabled":
        raise APIError(403, "DEVICE_DISABLED", "Device is disabled")
    if device.status == "pending" and not allow_waiting:
        raise APIError(409, "DEVICE_NOT_ACTIVE", "Device must complete first sync")
    return device


def get_device(request: Request, db: Session = Depends(get_db)) -> Device:
    return device_from_bearer(request, db, allow_waiting=False)


def get_device_or_waiting(request: Request, db: Session = Depends(get_db)) -> Device:
    return device_from_bearer(request, db, allow_waiting=True)


def client_ip(request: Request) -> str:
    # Uvicorn trusts only loopback proxy headers in production; never trust arbitrary XFF without proxy.
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
