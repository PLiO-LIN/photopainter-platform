"""Shared safe tool registry for MCP (/mcp) and web assistant (/api/v1/ai/chat).

Only the whitelisted, non-destructive tools below exist. Every invocation is bound to the
agent's device (never to a model-supplied device id), rate limited, checked against the
caller's device role, recorded in mcp_tool_calls and audited for writes.
"""
from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..errors import APIError
from ..models import (
    AiGenerationJob, Album, AlbumItem, Device, DeviceAlbum, DeviceConfig, DeviceConfigRevision,
    DeviceState, MediaAsset, McpToolCall, ScheduledAnnouncement, TakeoverEvent, User, utcnow,
)
from ..ratelimit import enforce as rl_enforce
from ..ws_hub import hub
from . import device_sync, intelligence
from .media import create_voice_clip
from .settings import validate_device_settings

READ_TOOLS = {"pp.get_device_status", "pp.get_current_photo", "pp.list_albums"}
WRITE_ROLES = {"sender", "manager", "owner"}

TOOL_SPECS: list[dict] = [
    {"name": "pp.get_device_status", "description": "读取本设备的实时通道状态（online）、最近是否同步（recently_synced）、电量、充电、温度湿度、当前照片标题、固件版本与最近同步时间（只读）。仅最近同步过但未连接实时通道时 online=false。", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "pp.get_current_photo", "description": "读取当前显示照片的标题、故事、拍摄时间与地点（只读）。", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "pp.list_albums", "description": "列出本设备可用的相册及照片数量（只读）。", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "pp.show_next", "description": "让相框下一张显示下一张照片；只入队，不代表屏幕已刷新。", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "pp.show_previous", "description": "让相框下一张显示上一张照片；只入队。", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "pp.show_album", "description": "把播放来源切换为某个相册并让其下一张显示该相册中的一张照片。", "inputSchema": {"type": "object", "properties": {"album_id": {"type": "string"}, "name": {"type": "string"}}, "additionalProperties": False}},
    {"name": "pp.favorite_current", "description": "切换当前照片的收藏标记；未知当前照片时报错。", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "pp.lock_current", "description": "锁定当前显示的照片（单张模式），直到解锁。", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "pp.unlock", "description": "解除当前锁定，恢复相册轮播。", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "pp.set_volume", "description": "设置相框扬声器音量（0-100）；在设备下次同步并应用配置后生效。", "inputSchema": {"type": "object", "properties": {"volume": {"type": "integer", "minimum": 0, "maximum": 100}}, "required": ["volume"], "additionalProperties": False}},
    {"name": "pp.set_dnd", "description": "设置勿扰模式开关与起止时间 HH:MM；按设备本地时区生效。", "inputSchema": {"type": "object", "properties": {"enabled": {"type": "boolean"}, "start": {"type": "string"}, "end": {"type": "string"}}, "required": ["enabled"], "additionalProperties": False}},
    {"name": "pp.create_reminder", "description": "创建一次性提醒。可给 when_local（ISO 本地时间）或 relative_minutes（1-10080）；连接实时通道时尽快送达，睡眠时等下次唤醒/轮询，不承诺秒级准点。", "inputSchema": {"type": "object", "properties": {"text": {"type": "string", "maxLength": 200}, "when_local": {"type": "string"}, "relative_minutes": {"type": "integer", "minimum": 1, "maximum": 10080}}, "required": ["text"], "additionalProperties": False}},
    {"name": "pp.speak", "description": "把一句话合成为语音并在相框上尽快播放；需管理员配置 TTS，否则明确返回未配置。", "inputSchema": {"type": "object", "properties": {"text": {"type": "string", "maxLength": 200}}, "required": ["text"], "additionalProperties": False}},
    {"name": "pp.generate_card", "description": "提交 AI 卡片/图片生成任务；需管理员配置生图 Provider。返回 job_id，生成中不代表已完成。", "inputSchema": {"type": "object", "properties": {"prompt": {"type": "string", "maxLength": 500}, "style": {"type": "string", "maxLength": 80}}, "required": ["prompt"], "additionalProperties": False}},
]
TOOL_MAP = {t["name"]: t for t in TOOL_SPECS}


class ToolDenied(Exception):
    def __init__(self, code: str, message: str, status: int = 400, details: dict | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details or {}


def public_tool_specs() -> list[dict]:
    return [{"name": t["name"], "description": t["description"], "inputSchema": t["inputSchema"]} for t in TOOL_SPECS]


def _redact_arguments(args: dict) -> dict:
    out = {}
    for k, v in (args or {}).items():
        if isinstance(v, str):
            out[k] = v[:600]
        elif isinstance(v, (int, float, bool)) or v is None:
            out[k] = v
        else:
            out[k] = str(v)[:300]
    return out


def _state_payload(device: Device, state: DeviceState) -> dict:
    now = utcnow()
    recently_synced = bool(state.last_seen_at and (now - state.last_seen_at).total_seconds() <= 90)
    return {
        "device": {"id": device.id, "name": device.name, "model": device.model, "status": device.status, "online": hub.online(device.id), "recently_synced": recently_synced},
        "battery_percent": state.battery_percent, "battery_mv": state.battery_mv, "charging": state.charging,
        "power_source": state.power_source, "wifi_rssi": state.wifi_rssi, "temperature_c": state.temperature_c,
        "humidity_rh": state.humidity_rh, "firmware_version": state.firmware_version or device.firmware_version,
        "last_seen_at": device_sync.iso(state.last_seen_at), "last_sync_at": device_sync.iso(state.last_sync_at),
        "next_sync_at": device_sync.iso(state.next_sync_at), "next_sync_reason": state.next_sync_reason,
        "current_asset_id": state.current_asset_id, "current_plan_id": state.current_plan_id,
        "locked": bool(state.locked_asset_id), "error_code": state.error_code,
    }


def _current_asset(db: Session, device: Device, state: DeviceState) -> MediaAsset | None:
    if not state.current_asset_id:
        return None
    a = db.get(MediaAsset, state.current_asset_id)
    if a is None or a.status != "active" or a.media_type != "image":
        return None
    # Hide content of removed collaborators even from voice tools.
    if a.owner_user_id != device.owner_user_id:
        from ..models import DeviceCollaborator
        collab = db.scalar(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.user_id == a.owner_user_id, DeviceCollaborator.status == "active"))
        if collab is None:
            return None
    return a


def _bump_config(db: Session, device: Device, state: DeviceState, cfg: DeviceConfig, user: User, new_settings: dict) -> DeviceConfig:
    validated = validate_device_settings(db, new_settings, device.id)
    cfg.settings = validated
    cfg.version = (cfg.version or 1) + 1
    cfg.updated_by_user_id = user.id
    cfg.updated_at = utcnow()
    db.add(DeviceConfigRevision(device_id=device.id, version=cfg.version, settings=validated, updated_by_user_id=user.id))
    db.flush()
    return cfg


def _queue_takeover(db: Session, device: Device, user: User, kind: str, *, asset_id: str | None = None, priority: int = 75, message: str = "") -> TakeoverEvent:
    ev = TakeoverEvent(device_id=device.id, created_by_user_id=user.id, kind=kind, asset_id=asset_id, message_text=message[:500], display_policy="next_only", priority=priority, start_at=utcnow(), status="queued")
    db.add(ev); db.flush()
    return ev


def _write_result(device: Device, **kw) -> dict:
    out = {"accepted": True, "status": "queued", "delivered_hint": hub.online(device.id), "note": "已入队；仅当设备连接实时通道时会收到同步提示，否则等待下一次轮询/唤醒。实际生效以设备回执为准，不代表屏幕已刷新。"}
    out.update(kw)
    return out


def _dispatch(db: Session, device: Device, role: str, user: User, name: str, args: dict) -> dict:
    state = db.get(DeviceState, device.id)
    cfg = db.get(DeviceConfig, device.id)
    if state is None or cfg is None:
        raise ToolDenied("DEVICE_STATE_UNINITIALIZED", "设备尚未完成初始化，无法执行该操作", 409)
    if state is None:
        state = device_sync.ensure_device_config_state(db, device)[1]
    if cfg is None:
        cfg = device_sync.ensure_device_config_state(db, device)[0]
    write = name not in READ_TOOLS
    if write and role not in WRITE_ROLES:
        raise ToolDenied("ROLE_FORBIDDEN", "当前账号对该设备只有只读权限，不能执行控制操作", 403)

    if name == "pp.get_device_status":
        out = _state_payload(device, state)
        a = _current_asset(db, device, state)
        out["current_photo"] = {"title": a.title} if a else None
        return out
    if name == "pp.get_current_photo":
        a = _current_asset(db, device, state)
        if a is None:
            return {"photo": None, "message": "当前没有可读取的显示照片"}
        return {"photo": {"id": a.id, "title": a.title or "", "story": a.story_text or "", "captured_at": device_sync.iso(a.captured_at), "location_name": a.location_name, "created_at": device_sync.iso(a.created_at)}}
    if name == "pp.list_albums":
        linked = {da.album_id for da in db.scalars(select(DeviceAlbum).where(DeviceAlbum.device_id == device.id))}
        albums = list(db.scalars(select(Album).where(Album.owner_user_id == device.owner_user_id).order_by(Album.created_at.desc()).limit(100)))
        out = []
        for al in albums:
            count = len([i for i in db.scalars(select(AlbumItem).where(AlbumItem.album_id == al.id)) if (a := db.get(MediaAsset, i.asset_id)) is not None and a.status == "active"])
            out.append({"id": al.id, "name": al.name, "photo_count": count, "linked_to_device": al.id in linked})
        return {"albums": out}
    if name in ("pp.show_next", "pp.show_previous"):
        eligible = device_sync._eligible_assets(db, device, cfg)
        if not eligible:
            raise ToolDenied("NO_ELIGIBLE_PHOTOS", "没有可供播放的照片")
        ids = [a.id for a in eligible]
        if state.current_asset_id in ids:
            idx = ids.index(state.current_asset_id)
            idx = (idx + 1) % len(ids) if name == "pp.show_next" else (idx - 1) % len(ids)
        else:
            idx = 0 if name == "pp.show_next" else len(ids) - 1
        target = eligible[idx]
        ev = _queue_takeover(db, device, user, "next" if name == "pp.show_next" else "previous", asset_id=target.id)
        audit(db, action="mcp.playback." + ("next" if name == "pp.show_next" else "previous"), resource_type="takeover", resource_id=ev.id, user_id=user.id, details={"device_id": device.id, "asset_id": target.id})
        return _write_result(device, takeover_id=ev.id, asset_id=target.id, asset_title=target.title)
    if name == "pp.show_album":
        album = None
        if args.get("album_id"):
            album = db.get(Album, str(args["album_id"]))
        elif args.get("name"):
            matches = list(db.scalars(select(Album).where(Album.owner_user_id == device.owner_user_id, Album.name == str(args["name"]).strip())))
            if len(matches) > 1:
                raise ToolDenied("ALBUM_AMBIGUOUS", "存在多个同名相册，请改用 album_id")
            album = matches[0] if matches else None
        if album is None or album.owner_user_id != device.owner_user_id:
            raise ToolDenied("ALBUM_NOT_FOUND", "没有找到该设备可用的相册", 404)
        ids = [i.asset_id for i in db.scalars(select(AlbumItem).where(AlbumItem.album_id == album.id).order_by(AlbumItem.position.asc()))]
        target = None
        for aid in ids:
            a = db.get(MediaAsset, aid)
            if a is not None and a.status == "active" and a.media_type == "image":
                target = a; break
        if target is None:
            raise ToolDenied("ALBUM_EMPTY", "相册里还没有可播放的照片")
        if db.get(DeviceAlbum, (device.id, album.id)) is None:
            db.add(DeviceAlbum(device_id=device.id, album_id=album.id, added_by_user_id=user.id))
            db.flush()
        import copy
        new_settings = copy.deepcopy(cfg.settings)
        pb = new_settings.setdefault("playback", {})
        pb["sources"] = [{"album_id": album.id, "weight": 1}]
        _bump_config(db, device, state, cfg, user, new_settings)
        ev = _queue_takeover(db, device, user, "album", asset_id=target.id)
        audit(db, action="mcp.playback.album", resource_type="device_config", resource_id=device.id, user_id=user.id, details={"device_id": device.id, "album_id": album.id, "album": album.name, "config_version": cfg.version, "takeover_id": ev.id})
        return _write_result(device, takeover_id=ev.id, album_id=album.id, album_name=album.name, asset_id=target.id, config_version=cfg.version, note="播放来源已切换，目标照片已入队；设备下次同步并应用配置后生效。")
    if name == "pp.favorite_current":
        a = _current_asset(db, device, state)
        if a is None:
            raise ToolDenied("NO_CURRENT_PHOTO", "当前没有可收藏的显示照片")
        a.is_favorite = not bool(a.is_favorite)
        audit(db, action="mcp.favorite.current", resource_type="media", resource_id=a.id, user_id=user.id, details={"device_id": device.id, "is_favorite": a.is_favorite})
        return {"accepted": True, "asset_id": a.id, "is_favorite": a.is_favorite, "status": "done", "note": "收藏状态已在服务器更新。"}
    if name == "pp.lock_current":
        a = _current_asset(db, device, state)
        if a is None:
            raise ToolDenied("NO_CURRENT_PHOTO", "当前没有可锁定的显示照片")
        state.locked_asset_id = a.id; state.lock_mode = "manual"; state.lock_expires_at = None; state.locked_by_user_id = user.id
        audit(db, action="mcp.lock.current", resource_type="device", resource_id=device.id, user_id=user.id, details={"asset_id": a.id})
        return _write_result(device, locked_asset={"id": a.id, "title": a.title})
    if name == "pp.unlock":
        state.locked_asset_id = None; state.lock_mode = None; state.lock_expires_at = None; state.locked_by_user_id = None
        audit(db, action="mcp.unlock", resource_type="device", resource_id=device.id, user_id=user.id, details={})
        return _write_result(device, locked_asset=None)
    if name == "pp.set_volume":
        v = args.get("volume")
        if isinstance(v, bool) or not isinstance(v, int) or not (0 <= v <= 100):
            raise ToolDenied("INVALID_VOLUME", "volume 必须是 0 到 100 的整数", 422)
        import copy
        new_settings = copy.deepcopy(cfg.settings)
        new_settings.setdefault("audio", {})["volume"] = v
        _bump_config(db, device, state, cfg, user, new_settings)
        audit(db, action="mcp.audio.volume", resource_type="device_config", resource_id=device.id, user_id=user.id, details={"volume": v, "config_version": cfg.version})
        return _write_result(device, volume=v, config_version=cfg.version, note="音量已写入设备期望配置；设备下次同步并应用配置后才生效，尚不能确认已调好。")
    if name == "pp.set_dnd":
        if not isinstance(args.get("enabled"), bool):
            raise ToolDenied("INVALID_DND", "enabled 必须是布尔值", 422)
        import copy
        new_settings = copy.deepcopy(cfg.settings)
        dnd = new_settings.setdefault("dnd", {"enabled": False, "start": "22:30", "end": "07:00", "allow_critical": False})
        hh = re.compile(r"^(?:[01]\d|2[0-3]):[0-5]\d$")
        start = args.get("start") if args.get("start") is not None else dnd.get("start", "22:30")
        end = args.get("end") if args.get("end") is not None else dnd.get("end", "07:00")
        if not hh.match(str(start)) or not hh.match(str(end)):
            raise ToolDenied("INVALID_DND", "start/end 必须是 HH:MM（24 小时制）", 422)
        if args["enabled"] and start == end:
            raise ToolDenied("INVALID_DND", "勿扰开启时起止时间不能相同", 422)
        dnd["enabled"] = args["enabled"]; dnd["start"] = start; dnd["end"] = end
        _bump_config(db, device, state, cfg, user, new_settings)
        audit(db, action="mcp.dnd", resource_type="device_config", resource_id=device.id, user_id=user.id, details={"enabled": args["enabled"], "start": start, "end": end, "config_version": cfg.version})
        return _write_result(device, dnd={"enabled": args["enabled"], "start": start, "end": end}, config_version=cfg.version, note="勿扰设置已保存；设备下次同步并应用配置后按设备本地时区生效。")
    if name == "pp.create_reminder":
        text = str(args.get("text") or "").strip()[:200]
        if not text:
            raise ToolDenied("INVALID_REMINDER", "提醒内容不能为空", 422)
        tzname = (cfg.settings.get("refresh") or {}).get("timezone") or user.timezone or "Asia/Shanghai"
        try:
            tz = ZoneInfo(tzname)
        except Exception:
            tz = ZoneInfo("Asia/Shanghai")
        now = utcnow()
        run_at = None
        if args.get("when_local"):
            try:
                raw = str(args["when_local"]).strip()
                dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=tz)
                run_at = dt.astimezone(timezone.utc)
            except Exception:
                raise ToolDenied("INVALID_TIME", "when_local 不是有效的 ISO 时间", 422)
        elif args.get("relative_minutes") is not None:
            mins = args["relative_minutes"]
            if isinstance(mins, bool) or not isinstance(mins, int) or not (1 <= mins <= 10080):
                raise ToolDenied("INVALID_TIME", "relative_minutes 需为 1–10080 的整数", 422)
            run_at = now + timedelta(minutes=mins)
        else:
            raise ToolDenied("INVALID_TIME", "请提供 when_local 或 relative_minutes", 422)
        if run_at <= now - timedelta(seconds=5):
            raise ToolDenied("INVALID_TIME", "提醒时间已经过去，请选择将来时间", 422)
        ann = ScheduledAnnouncement(device_id=device.id, created_by_user_id=user.id, kind="reminder", title=text[:60], text=text, run_at=run_at, enabled=True, status="pending")
        db.add(ann); db.flush()
        audit(db, action="mcp.reminder.create", resource_type="scheduled_announcement", resource_id=ann.id, user_id=user.id, details={"device_id": device.id, "run_at": device_sync.iso(run_at)})
        return _write_result(device, reminder_id=ann.id, run_at=device_sync.iso(run_at), timezone=tzname, note="提醒已创建；连接实时通道时到点后会尽快送达，否则等下次同步/唤醒/轮询。此提醒为文字通知，未生成语音；不承诺秒级准点或离线响铃。")
    if name == "pp.speak":
        text = str(args.get("text") or "").strip()[:200]
        if not text:
            raise ToolDenied("INVALID_TEXT", "播报内容不能为空", 422)
        if not intelligence.tts_available(db):
            raise ToolDenied("TTS_NOT_CONFIGURED", "尚未配置可用的 TTS Provider，未生成或播放语音。请管理员在管理后台配置 TTS 集成。", 503)
        try:
            speech = intelligence.synthesize_speech(db, text)
        except APIError as exc:
            raise ToolDenied(exc.code or "TTS_FAILED", exc.message, exc.status_code)
        clip = create_voice_clip(db, uploader=user, data=speech["audio"], filename="speech." + speech.get("ext", "mp3"), content_type=speech.get("content_type", "audio/mpeg"), title=text[:80], text=text, source="tts", provider=speech.get("provider"))
        db.flush()
        ev = TakeoverEvent(device_id=device.id, created_by_user_id=user.id, kind="voice", message_text="", voice_clip_id=clip.id, display_policy="next_only", priority=85, start_at=utcnow(), status="queued")
        db.add(ev); db.flush()
        audit(db, action="mcp.speak", resource_type="voice_clip", resource_id=clip.id, user_id=user.id, details={"device_id": device.id, "takeover_id": ev.id, "provider": clip.provider})
        return _write_result(device, voice_clip_id=clip.id, takeover_id=ev.id, note="语音已生成并排队，等待设备下一次同步取回播放；不代表已播放。")
    if name == "pp.generate_card":
        prompt = str(args.get("prompt") or "").strip()[:500]
        if not prompt:
            raise ToolDenied("INVALID_PROMPT", "生成提示词不能为空", 422)
        integ = intelligence.image_provider(db)
        if integ is None:
            raise ToolDenied("IMAGE_NOT_CONFIGURED", "尚未配置可用的生图 Provider，未创建生成任务。请管理员在管理后台配置图像生成集成。", 503)
        job = AiGenerationJob(user_id=user.id, device_id=device.id, kind="card", status="queued", prompt=prompt, style=str(args.get("style") or "")[:80], provider_id=integ.id)
        db.add(job); db.flush()
        audit(db, action="mcp.generate_card", resource_type="ai_job", resource_id=job.id, user_id=user.id, details={"device_id": device.id, "kind": "card"})
        db.commit()
        try:
            from ..tasks import run_generation_job
            run_generation_job.delay(job.id)
        except Exception as exc:
            job.status = "failed"; job.error_code = "QUEUE_UNAVAILABLE"; job.error_message = "无法连接任务队列，请稍后重试"; job.finished_at = utcnow(); db.commit()
            raise ToolDenied("QUEUE_UNAVAILABLE", "生成任务队列暂不可用，本次未排队成功，请稍后重试", 503)
        return {"accepted": True, "status": "queued", "job_id": job.id, "delivered_hint": False, "note": "AI 卡片生成任务已排队；生成中不代表已完成。完成后可在任务列表查看，并会在设备后续同步时按投送策略上屏。"}
    raise ToolDenied("TOOL_NOT_ALLOWED", "该工具不在允许的安全白名单中", 403)


def execute_tool(db: Session, *, user: User, device_id: str | None, role: str, name: str, arguments: dict | None, actor_type: str = "user", ip: str | None = None) -> dict:
    args = arguments if isinstance(arguments, dict) else {}
    call_actor = "mcp" if actor_type in ("mcp", "api_token") else "user"
    call = McpToolCall(user_id=user.id, actor_type=call_actor, device_id=device_id, tool_name=str(name)[:80], arguments=_redact_arguments(args), result={}, status="rejected")
    db.add(call); db.commit(); db.refresh(call)
    try:
        if name not in TOOL_MAP:
            raise ToolDenied("TOOL_NOT_ALLOWED", "该工具不在允许的安全白名单中", 403)
        schema = TOOL_MAP[name]["inputSchema"]
        allowed = set((schema.get("properties") or {}).keys())
        unknown = set(args.keys()) - allowed
        if unknown:
            raise ToolDenied("INVALID_ARGUMENTS", "包含不支持的参数", 422, {"unknown": sorted(unknown)})
        if "device_id" in args:
            raise ToolDenied("INVALID_ARGUMENTS", "设备由令牌/会话绑定决定，不能在参数中指定 device_id", 422)
        if not device_id:
            raise ToolDenied("DEVICE_BINDING_REQUIRED", "尚未绑定设备：请在创建 API Token 时选择设备，或先在网页选择设备", 403)
        device = db.get(Device, device_id)
        if device is None or device.status in ("unbound", "revoked", "disabled"):
            raise ToolDenied("DEVICE_UNAVAILABLE", "绑定设备不可用或已解绑", 410)
        rl_enforce(f"mcp:{user.id}:{device.id}", 40, 60, "安全工具调用过于频繁，请稍后再试")
        result = _dispatch(db, device, role, user, name, args)
        # _dispatch may have committed (generate_card). Reload the call record for safe update.
        call = db.get(McpToolCall, call.id)
        call.status = "ok"; call.error_code = None; call.result = result
        db.commit()
        if name not in READ_TOOLS:
            hub.notify_background(device.id, "mcp_tool")
        return result
    except ToolDenied as exc:
        db.rollback()
        call = db.get(McpToolCall, call.id)
        if call is not None:
            call.status = "rejected" if exc.status < 500 else "failed"
            call.error_code = exc.code[:80]; call.result = {"error": exc.message, "details": exc.details}
            db.commit()
        raise
    except APIError as exc:
        db.rollback()
        call = db.get(McpToolCall, call.id)
        if call is not None:
            call.status = "failed"; call.error_code = (exc.code or "TOOL_ERROR")[:80]; call.result = {"error": exc.message}
            db.commit()
        raise ToolDenied(exc.code or "TOOL_ERROR", exc.message, exc.status_code)
    except Exception as exc:
        db.rollback()
        try:
            call = db.get(McpToolCall, call.id)
            if call is not None:
                call.status = "failed"; call.error_code = "TOOL_INTERNAL_ERROR"; call.result = {"error": "内部错误"}; db.commit()
        except Exception:
            pass
        raise ToolDenied("TOOL_INTERNAL_ERROR", "工具执行出现内部错误，未完成", 500)
