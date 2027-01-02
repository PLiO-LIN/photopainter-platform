from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..config import settings
from ..db import get_db
from ..deps import Actor, client_ip, get_current_actor, iso, require_device_role
from ..errors import APIError, forbidden, not_found
from ..models import (
    ApiToken, ContentItem, ContentSource, Device, DeviceCollaborator, MediaAsset, TakeoverEvent,
    User, VoiceClip, WebhookDelivery, WebhookEndpoint, utcnow,
)
from ..ratelimit import enforce as rl_enforce
from ..security import decrypt_secret, encrypt_secret, hash_token, new_token, sha256_hex
from ..services.media import create_image_asset
from ..services.netguard import URISafetyError, safe_get, validate_public_url
from ..ws_hub import hub

router = APIRouter(prefix="/api/v1", tags=["integrations"])

TOKEN_SCOPES = {"*", "mcp", "devices:read", "devices:write", "takeover:write", "media:read", "media:write", "chat", "profile:write"}


def _session_only(actor: Actor, what: str = "此操作") -> None:
    if actor.kind != "session":
        raise forbidden(f"{what}需要使用网页登录会话，不能用 API 令牌替代")


# ------------------------- API tokens -------------------------


class ApiTokenIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    scopes: list[str] = Field(default_factory=lambda: ["mcp"])
    device_id: str | None = None
    expires_in_days: int | None = Field(default=None, ge=1, le=3650)


def _token_public(t: ApiToken) -> dict:
    return {"id": t.id, "name": t.name, "prefix": t.prefix, "scopes": t.scopes or [], "device_id": t.device_id,
            "expires_at": iso(t.expires_at), "last_used_at": iso(t.last_used_at), "revoked_at": iso(t.revoked_at), "created_at": iso(t.created_at)}


@router.get("/api-tokens")
def list_api_tokens(actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(ApiToken).where(ApiToken.user_id == actor.user.id).order_by(ApiToken.created_at.desc()).limit(100)))
    return {"items": [_token_public(t) for t in rows]}


@router.post("/api-tokens", status_code=201)
def create_api_token(payload: ApiTokenIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    _session_only(actor, "创建 API 令牌")
    scopes = list(dict.fromkeys(payload.scopes or []))
    if not scopes:
        raise APIError(422, "EMPTY_SCOPES", "请至少选择一个权限范围")
    bad = [s for s in scopes if s not in TOKEN_SCOPES]
    if bad:
        raise APIError(422, "INVALID_SCOPE", "包含未知的权限范围", details={"unknown": bad, "allowed": sorted(TOKEN_SCOPES)})
    if "mcp" in scopes and actor.user.role != "super_admin":
        # MCP tokens are still usable by normal users, but keep the scope constrained to MCP tools.
        pass
    if payload.device_id:
        device, _ = require_device_role(db, actor.user, payload.device_id, "manager")
        if device.status in ("unbound", "revoked"):
            raise APIError(410, "DEVICE_UNBOUND", "设备已解绑")
    raw = new_token("ppat_", 32)
    tok = ApiToken(user_id=actor.user.id, name=payload.name.strip()[:80], prefix=raw[:12], token_hash=hash_token(raw),
                   scopes=scopes, device_id=payload.device_id or None,
                   expires_at=(utcnow() + timedelta(days=payload.expires_in_days)) if payload.expires_in_days else None)
    db.add(tok); db.flush()
    audit(db, action="api_token.create", resource_type="api_token", resource_id=tok.id, user_id=actor.user.id,
          details={"name": tok.name, "scopes": scopes, "device_id": tok.device_id}, ip=client_ip(request))
    db.commit()
    out = _token_public(tok)
    out.update({"token": raw, "note": "令牌只显示这一次，请立即保存；请求时使用 Authorization: Bearer <token>。", "mcp_url": settings.public_base_url.rstrip("/") + "/mcp"})
    return out


@router.delete("/api-tokens/{token_id}")
def revoke_api_token(token_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    _session_only(actor, "撤销 API 令牌")
    tok = db.get(ApiToken, token_id)
    if tok is None or tok.user_id != actor.user.id:
        raise not_found("API token")
    tok.revoked_at = utcnow()
    audit(db, action="api_token.revoke", resource_type="api_token", resource_id=tok.id, user_id=actor.user.id, ip=client_ip(request))
    db.commit()
    return {"ok": True}


# ------------------------- webhooks -------------------------


class WebhookIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    device_id: str | None = None
    default_kind: str = "airdrop"
    enabled: bool = True


class WebhookPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=80)
    device_id: str | None = None
    enabled: bool | None = None


def _webhook_public(e: WebhookEndpoint, base: str | None = None) -> dict:
    out = {"id": e.id, "name": e.name, "prefix": e.prefix, "device_id": e.device_id, "default_kind": e.default_kind,
           "enabled": e.enabled, "last_used_at": iso(e.last_used_at), "created_at": iso(e.created_at),
           "path": f"/api/v1/webhooks/{e.prefix}", "signature_header": "X-PP-Signature", "timestamp_header": "X-PP-Timestamp"}
    if base:
        out["url"] = base.rstrip("/") + out["path"]
    return out


@router.get("/webhooks")
def list_webhooks(actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(WebhookEndpoint).where(WebhookEndpoint.user_id == actor.user.id).order_by(WebhookEndpoint.created_at.desc())))
    return {"items": [_webhook_public(e) for e in rows]}


@router.post("/webhooks", status_code=201)
def create_webhook(payload: WebhookIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    _session_only(actor, "创建 Webhook")
    if payload.default_kind != "airdrop":
        raise APIError(422, "UNSUPPORTED_KIND", "目前 Webhook 仅支持 airdrop 投送")
    if payload.device_id:
        require_device_role(db, actor.user, payload.device_id, "sender")
    # WebhookEndpoint.prefix is String(20) and is the persistent public path segment.
    # 10 random bytes -> 14 url-safe chars + "ppwh_" = 19 chars, enough entropy for a
    # signed-only endpoint (requests still require an HMAC signature with the secret).
    token = new_token("ppwh_", 10)
    secret = new_token("", 32)
    ep = WebhookEndpoint(user_id=actor.user.id, name=payload.name.strip()[:80], prefix=token, token_hash=hash_token(token),
                         secret_encrypted=encrypt_secret(secret), device_id=payload.device_id, default_kind="airdrop", enabled=payload.enabled)
    db.add(ep); db.flush()
    audit(db, action="webhook.create", resource_type="webhook_endpoint", resource_id=ep.id, user_id=actor.user.id,
          details={"name": ep.name, "device_id": ep.device_id}, ip=client_ip(request))
    db.commit()
    base = settings.public_base_url.rstrip("/")
    out = _webhook_public(ep, base)
    out.update({"token": token, "url": base + f"/api/v1/webhooks/{token}", "prefix": token,
                "secret": secret, "secret_note": "HMAC 密钥只显示这一次。签名串为 timestamp + '.' + 原始请求体，使用 HMAC-SHA256，十六进制放入 X-PP-Signature（可带 sha256= 前缀）。",
                "example": {"headers": {"X-PP-Timestamp": str(int(time.time())), "X-PP-Signature": "sha256=<hex hmac>"}, "body": {"device_id": payload.device_id or "<device_id>", "message": "来自 webhook 的投送"}}})
    return out


@router.patch("/webhooks/{webhook_id}")
def patch_webhook(webhook_id: str, payload: WebhookPatch, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    _session_only(actor, "修改 Webhook")
    ep = db.get(WebhookEndpoint, webhook_id)
    if ep is None or ep.user_id != actor.user.id:
        raise not_found("Webhook endpoint")
    if payload.name is not None:
        ep.name = payload.name.strip()[:80]
    if payload.device_id is not None:
        if payload.device_id == "":
            ep.device_id = None
        else:
            require_device_role(db, actor.user, payload.device_id, "sender")
            ep.device_id = payload.device_id
    if payload.enabled is not None:
        ep.enabled = payload.enabled
    audit(db, action="webhook.update", resource_type="webhook_endpoint", resource_id=ep.id, user_id=actor.user.id,
          details={"enabled": ep.enabled, "device_id": ep.device_id}, ip=client_ip(request))
    db.commit()
    return _webhook_public(ep)


@router.delete("/webhooks/{webhook_id}")
def delete_webhook(webhook_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    _session_only(actor, "删除 Webhook")
    ep = db.get(WebhookEndpoint, webhook_id)
    if ep is None or ep.user_id != actor.user.id:
        raise not_found("Webhook endpoint")
    ep.enabled = False
    ep.token_hash = sha256_hex(f"revoked:{ep.id}:{utcnow().isoformat()}".encode())
    audit(db, action="webhook.revoke", resource_type="webhook_endpoint", resource_id=ep.id, user_id=actor.user.id, ip=client_ip(request))
    db.commit()
    return {"ok": True}


@router.get("/webhooks/{webhook_id}/deliveries")
def webhook_deliveries(webhook_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    ep = db.get(WebhookEndpoint, webhook_id)
    if ep is None or ep.user_id != actor.user.id:
        raise not_found("Webhook endpoint")
    rows = list(db.scalars(select(WebhookDelivery).where(WebhookDelivery.endpoint_id == ep.id).order_by(WebhookDelivery.received_at.desc()).limit(100)))
    return {"items": [{"id": d.id, "status": d.status, "received_at": iso(d.received_at), "response": d.response} for d in rows]}


class WebhookAckIn(BaseModel):
    pass


def _record_delivery(db: Session, ep: WebhookEndpoint, sig_key: str, ts: str, status: str, response: dict) -> WebhookDelivery:
    existing = db.scalar(
        select(WebhookDelivery).where(
            WebhookDelivery.endpoint_id == ep.id,
            WebhookDelivery.signature_key == sig_key,
        )
    )
    if existing is not None:
        return existing
    d = WebhookDelivery(endpoint_id=ep.id, signature_key=sig_key, timestamp_header=str(ts)[:32], status=status[:16], response=response)
    db.add(d); db.flush()
    return d


@router.post("/webhooks/{token}")
async def receive_webhook(token: str, request: Request, db: Session = Depends(get_db)):
    """Signed inbound airdrop webhook. Not a cookie endpoint; signature is the only credential."""
    ep = db.scalar(select(WebhookEndpoint).where(WebhookEndpoint.token_hash == hash_token(token)))
    if ep is None or not ep.enabled:
        raise not_found("Webhook endpoint")
    rl_enforce(f"webhook:{ep.id}", 120, 60, "Webhook 投递过于频繁")
    raw = await request.body()
    if len(raw) > settings.upload_max_request_bytes:
        raise APIError(413, "PAYLOAD_TOO_LARGE", "Webhook body is too large")
    ts = (request.headers.get("X-PP-Timestamp") or "").strip()
    supplied = (request.headers.get("X-PP-Signature") or "").strip()
    sig_key = sha256_hex(f"{ep.id}:{ts}:{supplied}:{hashlib.sha256(raw).hexdigest()}".encode())
    now_ts = int(time.time())
    if not ts.isdigit() or abs(now_ts - int(ts)) > 300:
        _record_delivery(db, ep, sig_key, ts, "invalid_timestamp", {"error": "timestamp"}); db.commit()
        raise APIError(401, "WEBHOOK_TIMESTAMP_INVALID", "X-PP-Timestamp 缺失或超出 300 秒窗口")
    secret = decrypt_secret(ep.secret_encrypted) or ""
    expected = hmac.new(secret.encode(), f"{ts}.".encode() + raw, hashlib.sha256).hexdigest()
    got = supplied[7:] if supplied.lower().startswith("sha256=") else supplied
    if not hmac.compare_digest(expected.lower(), got.lower()):
        _record_delivery(db, ep, sig_key, ts, "invalid_signature", {"error": "signature"}); db.commit()
        raise APIError(401, "WEBHOOK_SIGNATURE_INVALID", "Webhook 签名校验失败")
    if db.scalar(select(WebhookDelivery).where(WebhookDelivery.signature_key == sig_key)) is not None:
        raise APIError(409, "WEBHOOK_REPLAY", "重复的 Webhook 投递（重放保护）")
    try:
        payload = json.loads(raw)
    except Exception:
        _record_delivery(db, ep, sig_key, ts, "invalid_json", {"error": "json"}); db.commit()
        raise APIError(400, "BAD_REQUEST", "Webhook 请求体必须是 JSON")
    if not isinstance(payload, dict):
        raise APIError(400, "BAD_REQUEST", "Webhook 请求体必须是 JSON 对象")
    user = db.get(User, ep.user_id)
    if user is None or user.status != "active":
        raise APIError(403, "ACCOUNT_DISABLED", "Webhook 所属账号不可用")
    device_id = ep.device_id or str(payload.get("device_id") or "")
    if ep.device_id and payload.get("device_id") and payload["device_id"] != ep.device_id:
        raise APIError(403, "WEBHOOK_DEVICE_MISMATCH", "请求中的 device_id 与 Webhook 绑定的设备不一致")
    if not device_id:
        raise APIError(422, "DEVICE_REQUIRED", "请指定 device_id 或在 Webhook 上绑定设备")
    try:
        device, role = require_device_role(db, user, device_id, "sender")
    except APIError as exc:
        _record_delivery(db, ep, sig_key, ts, "forbidden", {"error": exc.code}); db.commit()
        raise
    if ep.device_id is None and not payload.get("device_id"):
        raise APIError(422, "DEVICE_REQUIRED", "请指定 device_id")
    # Resolve asset: explicit asset_id, base64 upload, or sandboxed remote image fetch.
    asset: MediaAsset | None = None
    clip: VoiceClip | None = None
    message = str(payload.get("message") or payload.get("caption") or "").strip()[:500]
    template = payload.get("template")
    if template and template not in __import__("app.services.templates", fromlist=["TEMPLATE_MAP"]).TEMPLATE_MAP:
        raise APIError(422, "UNKNOWN_TEMPLATE", "未知模板")
    try:
        if payload.get("asset_id"):
            a = db.get(MediaAsset, str(payload["asset_id"]))
            if a is None or a.status != "active" or a.media_type != "image":
                raise APIError(404, "MEDIA_NOT_FOUND", "指定的照片不存在或不可用")
            if a.owner_user_id != user.id and a.owner_user_id != device.owner_user_id:
                raise APIError(404, "MEDIA_NOT_FOUND", "指定的照片不存在或不可用")
            asset = a
        elif payload.get("voice_clip_id"):
            c = db.get(VoiceClip, str(payload["voice_clip_id"]))
            if c is None or c.deleted_at is not None or c.status != "ready":
                raise APIError(404, "VOICE_NOT_FOUND", "指定的语音不存在")
            if c.owner_user_id != user.id and c.owner_user_id != device.owner_user_id:
                raise APIError(404, "VOICE_NOT_FOUND", "指定的语音不存在")
            clip = c
        if payload.get("image_base64"):
            b64 = str(payload["image_base64"])
            if "," in b64[:80] and b64.startswith("data:"):
                b64 = b64.split(",", 1)[1]
            try:
                data = base64.b64decode(b64, validate=True)
            except Exception:
                raise APIError(422, "INVALID_IMAGE", "image_base64 不是有效的 Base64")
            if len(data) > settings.max_image_bytes:
                raise APIError(413, "IMAGE_TOO_LARGE", "图片超出大小限制")
            asset = create_image_asset(db, uploader=user, data=data, filename=str(payload.get("filename") or "webhook-image.jpg")[:160], content_type=str(payload.get("content_type") or "image/jpeg"), title=str(payload.get("title") or message or "Webhook 投送")[:120], story=str(payload.get("story") or "")[:2000], source="webhook", source_label=ep.name[:80], source_ref=ep.id)
        elif payload.get("image_url"):
            urlsafe = False
            try:
                validate_public_url(str(payload["image_url"]))
                data, final_url, ctype = safe_get(str(payload["image_url"]), max_bytes=settings.max_image_bytes, timeout=8.0)
                urlsafe = True
            except URISafetyError as exc:
                raise APIError(422, "URL_NOT_ALLOWED", "远程图片地址被安全策略拒绝", details={"reason": str(exc)})
            if not ctype.lower().startswith("image/"):
                raise APIError(422, "INVALID_IMAGE", "远程地址返回的不是图片")
            asset = create_image_asset(db, uploader=user, data=data, filename=(final_url.rsplit("/", 1)[-1] or "webhook-image.jpg")[:160], content_type=ctype, title=str(payload.get("title") or message or "Webhook 投送")[:120], story=str(payload.get("story") or "")[:2000], source="webhook", source_label=ep.name[:80], source_ref=ep.id)
        elif payload.get("voice_url"):
            raise APIError(422, "VOICE_URL_UNSUPPORTED", "Webhook 语音请使用 voice_clip_id 引用已有语音")
    except APIError:
        raise
    if asset is None and clip is None and not message:
        raise APIError(422, "EMPTY_AIRDROP", "Webhook 至少需要 asset_id、image_base64、voice_clip_id 或 message")
    ev = TakeoverEvent(device_id=device.id, created_by_user_id=user.id, kind="webhook", asset_id=asset.id if asset else None,
                       message_text=message, voice_clip_id=clip.id if clip else None, display_policy="next_only", priority=80,
                       start_at=utcnow(), status="queued", template=template or None)
    db.add(ev); db.flush()
    ep.last_used_at = utcnow()
    delivery = _record_delivery(db, ep, sig_key, ts, "accepted", {"takeover_id": ev.id, "status": "queued"})
    audit(db, action="webhook.received", resource_type="webhook_endpoint", resource_id=ep.id, user_id=user.id,
          actor_type="webhook", details={"device_id": device.id, "takeover_id": ev.id, "has_image": bool(asset), "has_voice": bool(clip)}, ip=client_ip(request))
    db.commit()
    delivered = await hub.notify(device.id, "plan_updated")
    return {"accepted": True, "takeover_id": ev.id, "delivery_id": delivery.id, "status": "queued", "delivered_hint": delivered}


# ------------------------- content sources -------------------------


def _strip_ns(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _parse_feed(data: bytes, limit: int = 30) -> list[dict]:
    if b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
        raise APIError(422, "UNSAFE_XML", "XML 中包含不允许的 DTD/实体声明")
    try:
        root = ET.fromstring(data)
    except Exception:
        raise APIError(422, "INVALID_FEED", "无法解析 RSS/Atom 内容")
    items: list[dict] = []
    for node in root.iter():
        if _strip_ns(node.tag) not in ("item", "entry"):
            continue
        rec = {"title": "", "body": "", "link": None, "published_at": None}
        for child in list(node):
            tag = _strip_ns(child.tag)
            text = "".join(child.itertext()).strip()
            if tag == "title":
                rec["title"] = text[:200]
            elif tag in ("description", "summary", "content", "encoded"):
                if not rec["body"]:
                    rec["body"] = re.sub(r"<[^>]+>", " ", text)[:2000]
            elif tag == "link":
                rec["link"] = (child.attrib.get("href") or text)[:500] or None
            elif tag in ("pubdate", "published", "updated"):
                try:
                    s = text.replace("Z", "+00:00")
                    dt = datetime.fromisoformat(s)
                    rec["published_at"] = dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
                except Exception:
                    pass
        if rec["title"] or rec["body"]:
            items.append(rec)
        if len(items) >= limit:
            break
    return items


def _content_source_public(s: ContentSource) -> dict:
    return {"id": s.id, "name": s.name, "kind": s.kind, "url": s.url, "enabled": s.enabled, "is_builtin": s.is_builtin,
            "config": s.config or {}, "last_fetched_at": iso(s.last_fetched_at), "last_error": s.last_error, "created_at": iso(s.created_at)}


@router.get("/content-sources")
def list_content_sources(actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(ContentSource).order_by(ContentSource.created_at.asc())))
    out = []
    for s in rows:
        if not s.enabled:
            continue
        if s.is_builtin or s.created_by_user_id in (None, actor.user.id) or actor.user.role == "super_admin":
            d = _content_source_public(s)
            d["items"] = [{"id": i.id, "title": i.title, "body": i.body, "link": i.link, "published_at": iso(i.published_at), "used_count": i.used_count} for i in db.scalars(select(ContentItem).where(ContentItem.source_id == s.id).order_by(ContentItem.fetched_at.desc()).limit(20))]
            out.append(d)
    return {"items": out}


class ContentSourceIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    kind: str = "quote"
    url: str | None = None
    config: dict = Field(default_factory=dict)
    enabled: bool = True


@router.post("/content-sources", status_code=201)
def create_content_source(payload: ContentSourceIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    if payload.kind not in ("quote", "rss", "atom"):
        raise APIError(422, "INVALID_KIND", "内容源类型仅支持 quote、rss、atom")
    url = None
    if payload.kind in ("rss", "atom"):
        if not payload.url:
            raise APIError(422, "URL_REQUIRED", "RSS/Atom 内容源需要 URL")
        try:
            validate_public_url(payload.url)
        except URISafetyError as exc:
            raise APIError(422, "URL_NOT_ALLOWED", "内容源地址被安全策略拒绝", details={"reason": str(exc)})
        url = payload.url.strip()
    s = ContentSource(name=payload.name.strip()[:120], kind=payload.kind, url=url, config={"quotes": payload.config.get("quotes", [])} if payload.kind == "quote" else payload.config, enabled=payload.enabled, is_builtin=False, created_by_user_id=actor.user.id)
    db.add(s); db.flush()
    if payload.kind == "quote":
        for q in (payload.config.get("quotes") or [])[:50]:
            if isinstance(q, dict):
                db.add(ContentItem(source_id=s.id, title=str(q.get("title") or "")[:200], body=str(q.get("body") or q.get("text") or "")[:2000]))
    audit(db, action="content_source.create", resource_type="content_source", resource_id=s.id, user_id=actor.user.id, details={"kind": s.kind}, ip=client_ip(request))
    db.commit()
    out = _content_source_public(s); out["items"] = []; return out


@router.patch("/content-sources/{source_id}")
def patch_content_source(source_id: str, payload: dict, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    s = db.get(ContentSource, source_id)
    if s is None or s.is_builtin or (s.created_by_user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("Content source")
    if "name" in payload:
        s.name = str(payload["name"]).strip()[:120] or s.name
    if "enabled" in payload:
        s.enabled = bool(payload["enabled"])
    audit(db, action="content_source.update", resource_type="content_source", resource_id=s.id, user_id=actor.user.id, details={"enabled": s.enabled}, ip=client_ip(request))
    db.commit(); return _content_source_public(s)


@router.delete("/content-sources/{source_id}")
def delete_content_source(source_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    s = db.get(ContentSource, source_id)
    if s is None or s.is_builtin or (s.created_by_user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("Content source")
    for i in db.scalars(select(ContentItem).where(ContentItem.source_id == s.id)):
        db.delete(i)
    db.delete(s); db.commit(); return {"ok": True}


@router.post("/content-sources/{source_id}/refresh")
def refresh_content_source(source_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    s = db.get(ContentSource, source_id)
    if s is None or (s.created_by_user_id not in (None, actor.user.id) and actor.user.role != "super_admin"):
        raise not_found("Content source")
    if s.kind == "quote":
        # Curated local quotes: "refresh" re-imports any configured quote not yet stored,
        # so the same button works for every editable content source.
        quotes = (s.config or {}).get("quotes") or []
        existing_bodies = {i.body for i in db.scalars(select(ContentItem).where(ContentItem.source_id == s.id))}
        added = 0
        for q in quotes[:200]:
            if not isinstance(q, dict):
                continue
            body = str(q.get("body") or q.get("text") or "").strip()[:2000]
            if not body or body in existing_bodies:
                continue
            db.add(ContentItem(source_id=s.id, title=str(q.get("title") or "")[:200], body=body))
            existing_bodies.add(body); added += 1
        s.last_fetched_at = utcnow(); s.last_error = None
        audit(db, action="content_source.refresh", resource_type="content_source", resource_id=s.id, user_id=actor.user.id, details={"added": added, "kind": "quote"}, ip=client_ip(request))
        db.commit()
        return {"ok": True, "added": added, "total_parsed": len(quotes), "final_url": None, "kind": "quote"}
    if s.kind not in ("rss", "atom") or not s.url:
        raise APIError(422, "NOT_FETCHABLE", "只有 RSS/Atom 内容源可刷新")
    try:
        data, final_url, ctype = safe_get(s.url, max_bytes=2 * 1024 * 1024, timeout=8.0)
        items = _parse_feed(data)
    except URISafetyError as exc:
        s.last_error = str(exc)[:500]; s.last_fetched_at = utcnow(); db.commit()
        raise APIError(422, "FEED_FETCH_FAILED", "内容源抓取失败", details={"reason": str(exc)})
    except APIError:
        raise
    existing = {i.link for i in db.scalars(select(ContentItem).where(ContentItem.source_id == s.id)) if i.link}
    added = 0
    for it in items[:30]:
        if it["link"] and it["link"] in existing:
            continue
        db.add(ContentItem(source_id=s.id, title=it["title"], body=it["body"], link=it["link"], published_at=it["published_at"]))
        added += 1
    s.last_fetched_at = utcnow(); s.last_error = None
    audit(db, action="content_source.refresh", resource_type="content_source", resource_id=s.id, user_id=actor.user.id, details={"added": added}, ip=client_ip(request))
    db.commit()
    return {"ok": True, "added": added, "total_parsed": len(items), "final_url": final_url}


class QuoteItemIn(BaseModel):
    title: str = ""
    body: str = Field(min_length=1, max_length=2000)


@router.post("/content-sources/{source_id}/items", status_code=201)
def add_quote_item(source_id: str, payload: QuoteItemIn, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    s = db.get(ContentSource, source_id)
    if s is None or s.kind != "quote" or (s.created_by_user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("Content source")
    item = ContentItem(source_id=s.id, title=payload.title[:200], body=payload.body[:2000])
    db.add(item); db.commit(); db.refresh(item)
    return {"id": item.id, "title": item.title, "body": item.body}
