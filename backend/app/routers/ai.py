from __future__ import annotations

import json
import time
import uuid
from typing import Any, Iterator

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import SessionLocal, get_db
from ..deps import Actor, client_ip, get_current_actor, iso, require_device_role, require_scope
from ..errors import APIError, forbidden, not_found
from ..models import AiGenerationJob, Device, MediaAsset, TakeoverEvent, User, VoiceClip, utcnow
from ..ratelimit import enforce as rl_enforce
from ..services import intelligence, mcp_tools
from ..services.media import create_voice_clip
from ..ws_hub import hub

router = APIRouter(prefix="/api/v1/ai", tags=["ai"])


def _provider_status(db: Session, kind: str) -> dict:
    i = intelligence._pick(db, kind)
    if i is None:
        return {"configured": False, "name": None, "model": None, "provider": None}
    return {"configured": True, "name": i.name, "model": i.model, "provider": i.provider}


@router.get("/status")
def ai_status(actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    st = {k: _provider_status(db, k) for k in ("llm", "image", "tts", "vlm")}
    return {
        "llm": st["llm"], "image": st["image"], "tts": st["tts"], "vlm": st["vlm"],
        "chat_available": st["llm"]["configured"], "generate_available": st["image"]["configured"], "tts_available": st["tts"]["configured"],
        "tools": mcp_tools.public_tool_specs(),
        "mcp": {"endpoint": "/mcp", "auth": "Authorization: Bearer <scope=mcp API Token bound to a device>", "protocol": "JSON-RPC 2.0 (initialize, tools/list, tools/call)"},
        "honesty": ["未配置 Provider 时不会返回伪造对话、图片或语音", "工具入队 only 表示已接受，实际显示以设备回执为准"],
    }


class ChatIn(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    device_id: str | None = None
    conversation_id: str | None = Field(default=None, max_length=64)
    history: list[dict] | None = None


def _sse(event: str, data: Any) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, default=str)}\n\n"


SYSTEM_PROMPT = """你是 PhotoPainter 照片相框的网页文字助手。请用简体中文简洁回答。
你可以通过提供的工具读取和操作已绑定的相框，但必须遵守：
1. 只能把工具实际返回的结果当作事实；绝不说“已显示/已播放/已调好”，除非设备返回了明确回执。工具返回 status=queued/accepted 时只能说“已排队/已接受”，并说明要等设备下次同步。
2. 设备由当前会话绑定，不能指定或猜测其它设备 ID；不承诺访问未授权的相框。
3. 不能删除照片、修改成员、解绑设备、管理密钥/OTA/重启。遇到这类请求，说明这些操作不在语音/文字助手的权限中，请用户到对应页面处理。
4. 未配置 AI Provider 时系统不会调用你；某个工具提示 NOT_CONFIGURED 时，如实告诉用户需要管理员配置，不能虚构结果。
5. 时间/提醒语义：在线（USB/WSS）时尽快送达；睡眠时下一次唤醒/轮询送达；不承诺秒级准点或离线响铃。
6. 文字提醒可能没有语音；只有实际返回 voice_clip_id 时才说会播放语音。"""


def _openai_tools(role: str | None) -> list[dict] | None:
    if not role:
        return None
    specs = mcp_tools.public_tool_specs()
    if role == "viewer":
        specs = [t for t in specs if t["name"] in mcp_tools.READ_TOOLS]
    return [{"type": "function", "function": {"name": t["name"], "description": t["description"], "parameters": t["inputSchema"]}} for t in specs]


@router.post("/chat")
def chat(payload: ChatIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    if actor.kind == "api_token":
        require_scope(actor, "chat")
        if actor.bound_device_id and payload.device_id and actor.bound_device_id != payload.device_id:
            raise forbidden("API token 绑定的是另一个设备")
    rl_enforce(f"ai_chat:{actor.user.id}", 20, 60, "AI 助手请求过于频繁，请稍后再试")
    text = payload.message.strip()
    if not text:
        raise APIError(422, "EMPTY_MESSAGE", "消息不能为空")
    intelligence.provider_for(db, "llm")  # honest 503 LLM_NOT_CONFIGURED before opening SSE
    device_id = payload.device_id or (actor.bound_device_id if actor.kind == "api_token" else None)
    role = None
    device_name = None
    if device_id:
        device, role = require_device_role(db, actor.user, device_id, "viewer")
        device_name = device.name
    history: list[dict] = []
    for h in (payload.history or [])[-10:]:
        if isinstance(h, dict) and h.get("role") in ("user", "assistant") and isinstance(h.get("content"), str) and h["content"].strip():
            history.append({"role": h["role"], "content": h["content"][:2000]})
    conv_id = payload.conversation_id or ("conv_" + uuid.uuid4().hex[:16])
    user_id = actor.user.id
    ip = client_ip(request)
    actor_kind = actor.kind

    def event_stream() -> Iterator[str]:
        db2 = SessionLocal()
        started = time.monotonic()
        tool_trace: list[dict] = []
        yielded_meta = False
        try:
            role_tools = _openai_tools(role)
            sys_extra = f"\n当前绑定设备：{device_name or '（未绑定）'}；你的设备角色：{role or 'none'}。"
            if not device_id:
                sys_extra += " 未绑定设备时不能操作任何相框；如需控制，请让用户在页面选择设备或创建绑定设备的 API Token。"
            messages: list[dict] = [{"role": "system", "content": SYSTEM_PROMPT + sys_extra}]
            messages.extend(history)
            messages.append({"role": "user", "content": text})
            yield _sse("meta", {"conversation_id": conv_id, "device_id": device_id, "device_name": device_name, "role": role, "model": intelligence.provider_for(db2, "llm").model, "tools_enabled": bool(role_tools), "started_at": iso(utcnow())})
            final = ""
            rounds = 0
            for _ in range(5):
                rounds += 1
                try:
                    msg = intelligence.chat_completion(db2, messages, tools=role_tools)
                except APIError as exc:
                    yield _sse("error", {"code": exc.code, "message": exc.message, "details": exc.details or {}})
                    return
                calls = msg.get("tool_calls") or []
                if not calls:
                    final = (msg.get("content") or "").strip()
                    break
                if len(tool_trace) + len(calls) > 10:
                    yield _sse("error", {"code": "TOO_MANY_TOOLS", "message": "本轮工具调用次数已达上限，请缩小请求范围后重试。"})
                    return
                messages.append({"role": "assistant", "content": msg.get("content") or None, "tool_calls": calls})
                for tc in calls:
                    name = tc["function"]["name"]
                    raw_args = tc["function"].get("arguments") or "{}"
                    try:
                        args = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
                    except Exception:
                        args = None
                    if not isinstance(args, dict):
                        result = {"error": "工具参数不是有效 JSON 对象", "code": "INVALID_ARGUMENTS"}
                        yield _sse("tool_result", {"id": tc["id"], "name": name, "ok": False, "error": result})
                        tool_trace.append({"name": name, "ok": False, "error": "INVALID_ARGUMENTS"})
                        messages.append({"role": "tool", "tool_call_id": tc["id"], "content": json.dumps(result, ensure_ascii=False)})
                        continue
                    yield _sse("tool_call", {"id": tc["id"], "name": name, "arguments": mcp_tools._redact_arguments(args)})
                    try:
                        result = mcp_tools.execute_tool(db2, user=db2.get(User, user_id), device_id=device_id, role=role or "viewer", name=name, arguments=args, actor_type="mcp" if actor_kind == "api_token" else "user", ip=ip)
                        ok = True
                        yield _sse("tool_result", {"id": tc["id"], "name": name, "ok": True, "result": result})
                        tool_trace.append({"name": name, "ok": True, "accepted": bool(result.get("accepted", True)), "status": result.get("status", "ok")})
                    except mcp_tools.ToolDenied as exc:
                        ok = False
                        result = {"error": exc.message, "code": exc.code, "details": exc.details or {}}
                        yield _sse("tool_result", {"id": tc["id"], "name": name, "ok": False, "error": result})
                        tool_trace.append({"name": name, "ok": False, "error": exc.code})
                    messages.append({"role": "tool", "tool_call_id": tc["id"], "content": json.dumps(result, ensure_ascii=False)[:12000]})
                # remove any raw fields the provider might reject; our normalized calls are clean
            if not final:
                final = "（模型没有返回文字回复。你可以换一种说法，或查看上方工具结果。）"
            # Emit the real content in bounded chunks for progressive rendering; this is chunked display of a completed
            # provider response, not token streaming (documented in AI status/README).
            for pos in range(0, len(final), 80):
                yield _sse("delta", {"text": final[pos:pos + 80]})
            yield _sse("done", {"conversation_id": conv_id, "message": final, "tool_calls": tool_trace, "rounds": rounds, "duration_ms": int(round((time.monotonic() - started) * 1000)), "note": "内容来自已配置的 LLM Provider；工具结果已入队不代表设备已显示。"})
        finally:
            db2.close()
        # best effort audit (after session closed use a fresh one)
        try:
            db3 = SessionLocal()
            try:
                audit(db3, action="ai.chat", resource_type="ai_chat", resource_id=conv_id, user_id=user_id, details={"device_id": device_id, "tools": tool_trace, "message_chars": len(text), "duration_ms": int(round((time.monotonic() - started) * 1000))}, ip=ip)
                db3.commit()
            finally:
                db3.close()
        except Exception:
            pass

    return StreamingResponse(event_stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", "Connection": "keep-alive"})


class GenerateIn(BaseModel):
    prompt: str = Field(min_length=1, max_length=500)
    kind: str = "card"
    style: str = Field(default="", max_length=80)
    device_id: str | None = None
    title: str = Field(default="", max_length=120)


def _job_public(j: AiGenerationJob) -> dict:
    return {"id": j.id, "kind": j.kind, "status": j.status, "prompt": j.prompt, "style": j.style, "device_id": j.device_id,
            "provider_id": j.provider_id, "result_asset_id": j.result_asset_id, "error_code": j.error_code, "error_message": j.error_message,
            "result": j.result or {}, "created_at": iso(j.created_at), "started_at": iso(j.started_at), "finished_at": iso(j.finished_at)}


@router.post("/generate", status_code=202)
def generate(payload: GenerateIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    if actor.kind == "api_token":
        require_scope(actor, "media:write")
    rl_enforce(f"ai_generate:{actor.user.id}", 10, 300, "生成请求过于频繁，请稍后再试")
    if payload.kind not in ("card", "image"):
        raise APIError(422, "INVALID_KIND", "kind 仅支持 card 或 image")
    integ = intelligence.image_provider(db)
    if integ is None:
        raise APIError(503, "IMAGE_NOT_CONFIGURED", "尚未配置可用的生图 Provider，未创建任务。请管理员在管理后台配置图像生成集成。")
    device_id = payload.device_id or (actor.bound_device_id if actor.kind == "api_token" else None)
    if device_id:
        require_device_role(db, actor.user, device_id, "sender")
    job = AiGenerationJob(user_id=actor.user.id, device_id=device_id, kind=payload.kind, status="queued", prompt=payload.prompt.strip(), style=payload.style.strip(), provider_id=integ.id)
    if payload.title:
        job.result = {"requested_title": payload.title.strip()}
    db.add(job); db.flush()
    audit(db, action="ai.generate.request", resource_type="ai_job", resource_id=job.id, user_id=actor.user.id, details={"kind": job.kind, "device_id": device_id, "provider_id": integ.id}, ip=client_ip(request))
    db.commit(); db.refresh(job)
    try:
        from ..tasks import run_generation_job
        run_generation_job.delay(job.id)
    except Exception:
        job.status = "failed"; job.error_code = "QUEUE_UNAVAILABLE"; job.error_message = "无法连接任务队列"; job.finished_at = utcnow(); db.commit()
        raise APIError(503, "QUEUE_UNAVAILABLE", "生成任务队列暂不可用，未排队成功，请稍后重试")
    return {"job_id": job.id, "status": "queued", "kind": job.kind, "message": "生成任务已排队，尚未完成；完成后可在任务列表查看。", "_job": _job_public(job)}


@router.get("/jobs")
def list_jobs(limit: int = Query(30, ge=1, le=100), actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    if actor.kind == "api_token":
        require_scope(actor, "chat")
    rows = list(db.scalars(select(AiGenerationJob).where(AiGenerationJob.user_id == actor.user.id).order_by(AiGenerationJob.created_at.desc()).limit(limit)))
    return {"items": [_job_public(j) for j in rows]}


@router.get("/jobs/{job_id}")
def get_job(job_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    j = db.get(AiGenerationJob, job_id)
    if j is None or (j.user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("AI job")
    return _job_public(j)


@router.post("/jobs/{job_id}/cancel")
def cancel_job(job_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    j = db.get(AiGenerationJob, job_id)
    if j is None or (j.user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("AI job")
    if j.status not in ("queued", "running"):
        raise APIError(409, "JOB_NOT_CANCELLABLE", "只有排队中或运行中的任务可以取消")
    j.status = "cancelled"; j.error_code = "CANCELLED"; j.error_message = "用户取消"; j.finished_at = utcnow()
    audit(db, action="ai.job.cancel", resource_type="ai_job", resource_id=j.id, user_id=actor.user.id, details={}, ip=client_ip(request))
    db.commit(); return _job_public(j)


class TtsIn(BaseModel):
    text: str = Field(min_length=1, max_length=200)
    title: str = Field(default="", max_length=120)
    device_id: str | None = None
    asset_id: str | None = None


@router.post("/tts", status_code=201)
def tts(payload: TtsIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    if actor.kind == "api_token":
        require_scope(actor, "takeover:write")
    rl_enforce(f"tts:{actor.user.id}", 12, 300, "语音合成请求过于频繁，请稍后再试")
    if not intelligence.tts_available(db):
        raise APIError(503, "TTS_NOT_CONFIGURED", "尚未配置可用的 TTS Provider。请管理员在管理后台配置 TTS 集成；本次未生成语音。")
    device_id = payload.device_id or (actor.bound_device_id if actor.kind == "api_token" else None)
    if device_id:
        require_device_role(db, actor.user, device_id, "sender")
    if payload.asset_id:
        from .media import get_owned_asset
        get_owned_asset(db, actor, payload.asset_id, allow_trashed=False)
    text = payload.text.strip()
    speech = intelligence.synthesize_speech(db, text)
    clip = create_voice_clip(
        db, uploader=actor.user, data=speech["audio"],
        filename="tts." + speech.get("ext", "mp3"),
        content_type=speech.get("content_type", "audio/mpeg"),
        title=payload.title.strip() or text[:80], text=text,
        asset_id=payload.asset_id, source="tts", provider=speech.get("provider"),
    )
    ev = None
    if device_id:
        ev = TakeoverEvent(device_id=device_id, created_by_user_id=actor.user.id, kind="voice", message_text="", voice_clip_id=clip.id, display_policy="next_only", priority=85, start_at=utcnow(), status="queued")
        db.add(ev); db.flush()
    audit(db, action="ai.tts.create", resource_type="voice_clip", resource_id=clip.id, user_id=actor.user.id, details={"bytes": clip.byte_size, "duration_ms": clip.duration_ms, "device_id": device_id, "takeover_id": ev.id if ev else None}, ip=client_ip(request))
    db.commit(); db.refresh(clip)
    delivered = hub.online(device_id) if device_id else False
    if device_id and ev is not None:
        hub.notify_background(device_id, "plan_updated")
    return {"voice_clip_id": clip.id, "clip_id": clip.id, "title": clip.title, "text": clip.text, "duration_ms": clip.duration_ms, "byte_size": clip.byte_size,
            "provider": clip.provider, "asset_id": payload.asset_id, "takeover_id": ev.id if ev else None, "status": "queued" if ev else "ready",
            "delivered_hint": delivered, "note": "语音已生成并可播放" + ("，已排队等待设备下一次同步取回；不代表已播放。" if ev else "。")}
