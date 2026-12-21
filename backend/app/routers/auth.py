from __future__ import annotations

import hmac
import re
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..config import settings
from ..db import get_db
from ..deps import Actor, actor_from_request, client_ip, get_current_actor, get_current_user, iso
from ..errors import APIError
from ..models import InviteCode, User, UserSession, utcnow
from ..ratelimit import clear as rl_clear, enforce as rl_enforce, hit as rl_hit
from ..security import hash_password, hash_token, new_token, sha256_hex, verify_password
from ..services import quota as quota_service
from ..services.settings import ensure_default_system_settings, get_setting
from ..services.storage import ensure_local_backend

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])
EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$")
_DUMMY_HASH = None


def valid_email(email: str) -> str:
    e = (email or "").strip().lower()
    if len(e) > 320 or not EMAIL_RE.fullmatch(e):
        raise APIError(422, "INVALID_EMAIL", "请输入有效的邮箱地址")
    return e


def validate_password(password: str) -> str:
    if not isinstance(password, str) or len(password) < 8 or len(password) > 256:
        raise APIError(422, "WEAK_PASSWORD", "密码需为 8–256 个字符")
    if password.isdigit() or password.isalpha():
        raise APIError(422, "WEAK_PASSWORD", "密码需同时包含字母与数字")
    return password


def user_public(user: User) -> dict:
    return {
        "id": user.id, "email": user.email, "display_name": user.display_name,
        "role": user.role, "status": user.status, "quota_bytes": user.quota_bytes,
        "timezone": user.timezone, "locale": user.locale, "preferences": user.preferences or {},
        "last_login_at": iso(user.last_login_at), "created_at": iso(user.created_at),
    }


def _new_session(db: Session, user: User, request: Request, response: Response) -> tuple[UserSession, str]:
    raw = new_token("ppsess_", 32)
    csrf = new_token("", 24)
    now = utcnow()
    sess = UserSession(
        user_id=user.id, token_hash=hash_token(raw), csrf_token=csrf,
        expires_at=now + timedelta(hours=settings.session_ttl_hours), last_seen_at=now,
        ip=client_ip(request), user_agent=(request.headers.get("user-agent") or "")[:300],
    )
    db.add(sess)
    db.flush()
    response.set_cookie(
        key=settings.session_cookie_name, value=raw, httponly=True,
        secure=bool(settings.cookie_secure), samesite="lax", max_age=settings.session_ttl_hours * 3600,
        path="/",
    )
    return sess, csrf


def _clear_cookie(response: Response):
    response.delete_cookie(settings.session_cookie_name, path="/")


def _dummy_verify(password: str) -> None:
    global _DUMMY_HASH
    if _DUMMY_HASH is None:
        _DUMMY_HASH = hash_password("not-a-real-password-9f8e7d")
    verify_password(password, _DUMMY_HASH)


class SetupIn(BaseModel):
    setup_token: str
    email: str
    password: str
    display_name: str = Field(default="管理员", max_length=80)


class LoginIn(BaseModel):
    email: str
    password: str


class RegisterIn(BaseModel):
    email: str
    password: str
    display_name: str = Field(default="新用户", max_length=80)
    invite_code: str | None = None


class ChangePwIn(BaseModel):
    current_password: str
    new_password: str


@router.get("/status")
def auth_status(db: Session = Depends(get_db)):
    users = int(db.scalar(select(func.count()).select_from(User)) or 0)
    return {
        "initialized": users > 0,
        "setup_required": users == 0,
        "registration_mode": get_setting(db, "registration_mode", "invite"),
        "invite_required": get_setting(db, "registration_mode", "invite") == "invite",
        "app_version": settings.app_version,
    }


@router.post("/setup")
def setup(payload: SetupIn, request: Request, response: Response, db: Session = Depends(get_db)):
    users = int(db.scalar(select(func.count()).select_from(User)) or 0)
    if users > 0:
        raise APIError(409, "SETUP_ALREADY_COMPLETE", "系统已完成初始化")
    rl_enforce(f"setup:{client_ip(request)}", 20, 600, "尝试过于频繁")
    expected = settings.setup_token or ""
    if not expected or not hmac.compare_digest(expected, payload.setup_token or ""):
        raise APIError(403, "SETUP_TOKEN_INVALID", "初始化令牌无效")
    email = valid_email(payload.email)
    validate_password(payload.password)
    name = (payload.display_name or "").strip()[:80] or "管理员"
    ensure_default_system_settings(db)
    ensure_local_backend(db)
    user = User(email=email, password_hash=hash_password(payload.password), display_name=name, role="super_admin", status="active", last_login_at=utcnow())
    db.add(user); db.flush()
    quota_service.get_or_create_usage(db, user.id)
    sess, csrf = _new_session(db, user, request, response)
    audit(db, action="auth.setup", resource_type="user", resource_id=user.id, user_id=user.id, details={"role": "super_admin"}, ip=client_ip(request))
    db.commit()
    return {"user": user_public(user), "csrf_token": csrf, "expires_at": iso(sess.expires_at), "initialized": True}


@router.post("/login")
def login(payload: LoginIn, request: Request, response: Response, db: Session = Depends(get_db)):
    email = (payload.email or "").strip().lower()
    ip = client_ip(request)
    key = f"login_fail:{ip}:{sha256_hex(email.encode())[:20]}"
    allowed, retry = rl_hit(key, 10, 600)
    if not allowed:
        raise APIError(429, "RATE_LIMITED", "登录尝试过多，请稍后再试", headers={"Retry-After": str(retry)}, details={"retry_after_ms": retry * 1000})
    user = db.scalar(select(User).where(User.email == email))
    if user is None:
        _dummy_verify(payload.password or "")
        raise APIError(401, "LOGIN_FAILED", "邮箱或密码不正确")
    ok = verify_password(payload.password or "", user.password_hash)
    if not ok:
        audit(db, action="auth.login_failed", resource_type="user", resource_id=user.id, user_id=user.id, actor_type="anonymous", ip=ip)
        db.commit()
        raise APIError(401, "LOGIN_FAILED", "邮箱或密码不正确")
    if user.status != "active":
        raise APIError(403, "ACCOUNT_DISABLED", "账号已被停用，请联系管理员")
    rl_clear(key)
    user.last_login_at = utcnow()
    sess, csrf = _new_session(db, user, request, response)
    audit(db, action="auth.login", resource_type="user", resource_id=user.id, user_id=user.id, ip=ip)
    db.commit()
    return {"user": user_public(user), "csrf_token": csrf, "expires_at": iso(sess.expires_at)}


@router.post("/register")
def register(payload: RegisterIn, request: Request, response: Response, db: Session = Depends(get_db)):
    ip = client_ip(request)
    rl_enforce(f"register:{ip}", 10, 3600, "注册尝试过于频繁")
    mode = get_setting(db, "registration_mode", "invite")
    if mode == "closed":
        raise APIError(403, "REGISTRATION_CLOSED", "当前仅限管理员邀请注册")
    email = valid_email(payload.email)
    validate_password(payload.password)
    if db.scalar(select(User).where(User.email == email)) is not None:
        raise APIError(409, "EMAIL_TAKEN", "该邮箱已注册")
    invite = None
    code = (payload.invite_code or "").strip()
    if mode == "invite":
        if not code:
            raise APIError(422, "INVITE_REQUIRED", "请输入邀请码")
        invite = db.scalar(select(InviteCode).where(InviteCode.code_hash == hash_token(code)).with_for_update())
        now = utcnow()
        if invite is None or invite.revoked_at is not None or (invite.expires_at and invite.expires_at <= now) or invite.used_count >= invite.max_uses:
            raise APIError(400, "INVITE_INVALID", "邀请码无效或已用完")
        invite.used_count += 1
    elif code:
        # open mode still accepts a code if supplied, consuming it if valid; invalid codes are ignored in open mode.
        invite = db.scalar(select(InviteCode).where(InviteCode.code_hash == hash_token(code)).with_for_update())
        if invite and invite.revoked_at is None and invite.used_count < invite.max_uses and (invite.expires_at is None or invite.expires_at > utcnow()):
            invite.used_count += 1
    ensure_default_system_settings(db)
    ensure_local_backend(db)
    user = User(email=email, password_hash=hash_password(payload.password), display_name=(payload.display_name or "").strip()[:80] or "新用户", role="user", status="active", last_login_at=utcnow())
    db.add(user); db.flush()
    quota_service.get_or_create_usage(db, user.id)
    sess, csrf = _new_session(db, user, request, response)
    audit(db, action="auth.register", resource_type="user", resource_id=user.id, user_id=user.id, details={"mode": mode}, ip=ip)
    db.commit()
    return {"user": user_public(user), "csrf_token": csrf, "expires_at": iso(sess.expires_at)}


@router.post("/logout")
def logout(request: Request, response: Response, db: Session = Depends(get_db)):
    actor = actor_from_request(request, db)
    if actor is not None and actor.session is not None:
        actor.session.revoked_at = utcnow()
        audit(db, action="auth.logout", resource_type="session", resource_id=actor.session.id, user_id=actor.user.id, ip=client_ip(request))
        db.commit()
    _clear_cookie(response)
    return {"ok": True}


@router.get("/me")
def me(request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    return {
        "user": user_public(actor.user),
        "auth_kind": actor.kind,
        "csrf_token": actor.session.csrf_token if actor.session else None,
        "quota": quota_service.quota_state(db, actor.user),
        "scopes": actor.scopes,
    }


@router.get("/csrf")
def csrf(actor: Actor = Depends(get_current_actor)):
    if actor.session is None:
        return {"csrf_token": None, "auth_kind": actor.kind}
    return {"csrf_token": actor.session.csrf_token, "auth_kind": actor.kind}


class MePatchIn(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=80)
    timezone: str | None = Field(default=None, max_length=64)
    locale: str | None = Field(default=None, max_length=16)
    preferences: dict | None = None


@router.patch("/me")
def patch_me(payload: MePatchIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    """Update the signed-in user's profile. Works for cookie sessions and scoped API tokens."""
    user = actor.user
    if actor.kind == "api_token" and not ({"*", "profile:write"} & set(actor.scopes or [])):
        raise APIError(403, "SCOPE_REQUIRED", "API token lacks scope: profile:write")
    fields = payload.model_dump(exclude_unset=True)
    if "display_name" in fields and fields["display_name"] is not None:
        name = fields["display_name"].strip()
        if not name:
            raise APIError(422, "INVALID_DISPLAY_NAME", "显示名称不能为空")
        user.display_name = name[:80]
    if "timezone" in fields and fields["timezone"] is not None:
        from zoneinfo import ZoneInfo
        try:
            ZoneInfo(fields["timezone"])
        except Exception:
            raise APIError(422, "INVALID_TIMEZONE", "未知的时区名称")
        user.timezone = fields["timezone"]
    if "locale" in fields and fields["locale"] is not None:
        if fields["locale"] not in ("zh-CN", "en-US"):
            raise APIError(422, "INVALID_LOCALE", "locale 仅支持 zh-CN 或 en-US")
        user.locale = fields["locale"]
    if "preferences" in fields and isinstance(fields["preferences"], dict):
        prefs = dict(user.preferences or {})
        for k, v in list(fields["preferences"].items())[:30]:
            if not isinstance(k, str) or len(k) > 40:
                continue
            if isinstance(v, (str, int, float, bool)) or v is None:
                prefs[k] = v[:200] if isinstance(v, str) else v
            elif isinstance(v, list) and len(v) <= 50:
                prefs[k] = [x[:200] if isinstance(x, str) else x for x in v if isinstance(x, (str, int, float, bool))]
        user.preferences = prefs
    audit(db, action="auth.profile.update", resource_type="user", resource_id=user.id, user_id=user.id, details={"fields": list(fields.keys())}, ip=client_ip(request))
    db.commit(); db.refresh(user)
    return {"user": user_public(user), "saved": True}


@router.post("/change-password")
def change_password(payload: ChangePwIn, request: Request, response: Response, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    user = actor.user
    if not verify_password(payload.current_password or "", user.password_hash):
        raise APIError(400, "CURRENT_PASSWORD_INVALID", "当前密码不正确")
    validate_password(payload.new_password)
    user.password_hash = hash_password(payload.new_password)
    now = utcnow()
    for sess in db.scalars(select(UserSession).where(UserSession.user_id == user.id, UserSession.revoked_at.is_(None))):
        sess.revoked_at = now
    new_sess, new_csrf = _new_session(db, user, request, response)
    audit(db, action="auth.change_password", resource_type="user", resource_id=user.id, user_id=user.id, ip=client_ip(request))
    db.commit()
    return {"ok": True, "csrf_token": new_csrf, "expires_at": iso(new_sess.expires_at), "user": user_public(user)}
