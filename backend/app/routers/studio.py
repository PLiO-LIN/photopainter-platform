from __future__ import annotations

import base64
from datetime import date, datetime, timezone

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import Actor, client_ip, get_current_actor, iso
from ..errors import APIError, not_found
from ..ratelimit import enforce as rl_enforce
from ..models import (
    Device, DeviceConfig, DevicePlayHistory, DeviceState, DisplayPlan, Frame, MediaAsset,
    SpecialDate, StorageObject, utcnow,
)
from ..services import intelligence, quota as quota_service
from ..services import render as render_service
from ..services.e6 import (
    FRAME_LEN, decode_e6, palette_profiles_public, preview_png_from_codes,
)
from ..services.settings import default_device_settings, get_setting
from ..services.environment import weather_settings
from ..services.storage import (
    StagedFile, delete_and_release_objects, object_delete_files, read_object, store_files,
)
from ..services.templates import TEMPLATE_MAP, template_list
from ..services.weather import get_weather
from .media import get_owned_asset

router = APIRouter(prefix="/api/v1", tags=["studio"])


class SpecialDateIn(BaseModel):
    title: str = Field(min_length=1, max_length=80)
    date_type: str = Field(default="anniversary", max_length=16)
    event_date: str | None = None
    lunar_month: int | None = Field(default=None, ge=1, le=12)
    lunar_day: int | None = Field(default=None, ge=1, le=30)
    recurring: bool = True
    enabled: bool = True
    notes: str = Field(default="", max_length=500)
    device_id: str | None = None


class SpecialDatePatch(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=80)
    date_type: str | None = None
    event_date: str | None = None
    lunar_month: int | None = Field(default=None, ge=1, le=12)
    lunar_day: int | None = Field(default=None, ge=1, le=30)
    recurring: bool | None = None
    enabled: bool | None = None
    notes: str | None = Field(default=None, max_length=500)


def sd_public(sd: SpecialDate) -> dict:
    return {
        "id": sd.id, "title": sd.title, "date_type": sd.date_type,
        "event_date": sd.event_date.isoformat() if sd.event_date else None,
        "lunar_month": sd.lunar_month, "lunar_day": sd.lunar_day,
        "recurring": sd.recurring, "enabled": sd.enabled, "notes": sd.notes,
        "device_id": sd.device_id, "created_at": iso(sd.created_at),
    }


def _parse_event_date(value: str | None) -> date | None:
    if not value:
        return None
    try:
        return date.fromisoformat(value[:10])
    except Exception:
        raise APIError(422, "INVALID_DATE", "event_date must be YYYY-MM-DD")


@router.get("/templates")
def templates(actor: Actor = Depends(get_current_actor)):
    return {"items": template_list(), "count": len(template_list())}


@router.get("/palettes")
def palettes(actor: Actor = Depends(get_current_actor)):
    return {
        "default": "e6_default",
        "items": palette_profiles_public(),
    }


@router.get("/studio/presets")
def studio_presets(actor: Actor = Depends(get_current_actor)):
    return {"items": [
        {"id": "gallery", "name": "画廊标准", "edit": {"contrast": 4, "sharpness": 6}, "dither": "stucki", "strength": 1.0, "palette_id": "e6_default", "auto_enhance": True},
        {"id": "original", "name": "原片直出", "edit": {}, "dither": "stucki", "strength": 1.0, "palette_id": "e6_default", "auto_enhance": False},
        {"id": "film", "name": "清透胶片", "edit": {"contrast": 10, "saturation": -4, "sharpness": 8}, "dither": "atkinson", "strength": 1.0, "palette_id": "e6_paper", "auto_enhance": False},
        {"id": "vivid", "name": "鲜明展厅", "edit": {"contrast": 8, "saturation": 14, "sharpness": 10}, "dither": "stucki", "strength": 1.05, "palette_id": "e6_vivid", "auto_enhance": True},
        {"id": "warm", "name": "暖光纸感", "edit": {"brightness": 5, "contrast": 4, "saturation": 10, "sharpness": 6}, "dither": "burkes", "strength": 1.0, "palette_id": "e6_paper", "auto_enhance": False},
        {"id": "fast_art", "name": "蓝噪版画", "edit": {"contrast": 6, "saturation": 8}, "dither": "blue_noise", "strength": 0.95, "palette_id": "e6_default", "auto_enhance": True},
    ]}


class RenderIn(BaseModel):
    asset_id: str | None = None
    template: str | None = None
    template_params: dict | None = None
    edit: dict | None = None
    dither: str | None = None
    strength: float | None = Field(default=None, ge=0.0, le=2.0)
    palette_id: str | None = None
    auto_enhance: bool | None = None
    orientation_deg: int | None = None
    extra_asset_ids: list[str] = Field(default_factory=list, max_length=3)
    save: bool = True
    include_original: bool = True
    save_caption_to_asset: bool = False
    device_id: str | None = None


def persist_frame(db: Session, *, asset: MediaAsset | None, owner_user_id: str, result: dict, device_id: str | None = None) -> Frame:
    from ..models import uid
    frame_id = uid()
    media_id = asset.id if asset is not None else None
    objs = store_files(
        db, owner_user_id=owner_user_id,
        files=[StagedFile("frame", "application/octet-stream", result["frame_bytes"], media_id=media_id, ref_type="frame", ref_id=frame_id, object_key_suffix="e6r1")],
        reason="render", ref_type="frame", ref_id=frame_id,
    )
    frame = Frame(
        id=frame_id, media_id=media_id, owner_user_id=owner_user_id, object_id=objs[0].id,
        template=result["template"], orientation_deg=int(result.get("orientation_deg", 0)),
        dither=result["dither"], sha256=objs[0].sha256, byte_size=FRAME_LEN,
        width=800, height=480, edit=result.get("edit") or {}, template_params=result.get("template_params") or {},
        is_dynamic=False,
    )
    db.add(frame); db.flush()
    return frame


def frame_public(frame: Frame) -> dict:
    return {
        "id": frame.id, "media_id": frame.media_id, "template": frame.template,
        "orientation_deg": frame.orientation_deg, "dither": frame.dither,
        "sha256": frame.sha256, "byte_size": frame.byte_size, "width": frame.width, "height": frame.height,
        "format": "E6R1", "edit": frame.edit or {}, "template_params": frame.template_params or {},
        "is_dynamic": frame.is_dynamic, "created_at": iso(frame.created_at),
        "preview_url": f"/api/v1/frames/{frame.id}/preview.png",
        "frame_url": f"/api/v1/frames/{frame.id}/frame.bin",
    }


@router.post("/studio/render")
def studio_render(payload: RenderIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    # Active photos from a site-wide public album can be rendered into the
    # caller's own frame and pushed to a device they can control.  This grants
    # read-only source access, never ownership: the caption write-back below is
    # still restricted to the asset owner or a super administrator.
    asset = get_owned_asset(db, actor, payload.asset_id, allow_trashed=False, allow_public=True) if payload.asset_id else None
    if asset is not None and asset.media_type != "image":
        raise APIError(422, "NOT_AN_IMAGE", "Only images can be rendered on the photo frame")
    template = payload.template
    config = None
    device_state = None
    orientation = payload.orientation_deg
    palette_id = payload.palette_id
    auto_enhance = payload.auto_enhance
    params = dict(payload.template_params or {})
    if payload.device_id:
        from ..deps import require_device_role
        device, role = require_device_role(db, actor.user, payload.device_id, "viewer")
        cfg = db.get(DeviceConfig, device.id)
        device_state = db.get(DeviceState, device.id)
        if cfg is not None:
            disp = cfg.settings.get("display", {})
            config = {"display": disp, "refresh": cfg.settings.get("refresh", {})}
            orientation = payload.orientation_deg if payload.orientation_deg is not None else disp.get("orientation_deg", 0)
            if template is None:
                template = disp.get("template")
            if payload.dither is None:
                payload.dither = disp.get("dither")
            if payload.strength is None:
                dparams = disp.get("dither_params") or {}
                payload.strength = dparams.get("strength", 1.0)
            if palette_id is None:
                palette_id = disp.get("palette_id")
            if auto_enhance is None:
                auto_enhance = disp.get("auto_enhance")
            cfg_params = disp.get("template_params") or {}
            if payload.template_params is None:
                params.update(cfg_params)
    template = template or ("note_card_v1" if asset is None else "pure_canvas_v1")
    if template == "none":
        template = "pure_canvas_v1"
    extra_assets: list[MediaAsset] = []
    for eid in payload.extra_asset_ids[:3]:
        if asset is not None and eid == asset.id:
            continue
        extra_assets.append(get_owned_asset(db, actor, eid, allow_trashed=False, allow_public=True))
    result = render_service.render_composition(
        db, asset=asset, owner_user_id=actor.user.id, config=config, template=template,
        template_params=params or None, edit=payload.edit, dither=payload.dither,
        strength=payload.strength, palette_id=palette_id, auto_enhance=auto_enhance,
        orientation_deg=orientation, extra_assets=extra_assets,
        include_original=payload.include_original, device_state=device_state,
        author=actor.user.display_name or None,
    )
    frame = persist_frame(db, asset=asset, owner_user_id=actor.user.id, result=result, device_id=payload.device_id) if payload.save else None
    # Read-only previews must never mutate the source asset; caption writeback is
    # part of saving a frame, not of rendering one.
    may_write_caption = asset is not None and (
        asset.owner_user_id == actor.user.id or actor.user.role == "super_admin"
    )
    if frame is not None and payload.save_caption_to_asset and may_write_caption and isinstance(params.get("texts"), dict):
        texts = params["texts"]
        new_title = next((str(texts[k]).strip() for k in ("title", "headline", "motto", "event_title", "photo_caption") if k in texts and str(texts[k]).strip()), None)
        new_story = next((str(texts[k]).strip() for k in ("story", "message", "body", "subnote", "caption", "subtitle") if k in texts and texts[k] is not None), None)
        if new_title:
            asset.title = new_title[:120]
        if new_story is not None:
            asset.story_text = new_story[:1000]
    audit(db, action="studio.render", resource_type="frame", resource_id=frame.id if frame else None, user_id=actor.user.id,
          details={"asset_id": asset.id if asset else None, "template": template, "dither": result["dither"], "palette_id": result["palette_id"], "saved": bool(frame)}, ip=client_ip(request))
    db.commit()
    out = {
        "frame_id": frame.id if frame else None,
        "asset_id": asset.id if asset else None,
        "template": result["template"], "template_params": result["template_params"],
        "dither": result["dither"], "strength": result["strength"],
        "palette_id": result["palette_id"], "auto_enhance": result["auto_enhance"],
        "orientation_deg": result["orientation_deg"], "edit": result["edit"],
        "width": 800, "height": 480,
        "preview_width": result["preview_width"], "preview_height": result["preview_height"],
        "bpp": 4, "format": "E6R1", "byte_size": len(result["frame_bytes"]),
        "sha256": frame.sha256 if frame else __import__("hashlib").sha256(result["frame_bytes"]).hexdigest(),
        "preview_data_url": render_service.data_url(result["preview_png"]),
        "original_preview_data_url": render_service.data_url(result["original_png"]) if result.get("original_png") else None,
        "color_histogram": result["color_histogram"],
        "resolved_texts": result["resolved_texts"],
        "ctx_summary": result["ctx_summary"],
        "quota": quota_service.quota_state(db, actor.user) if frame else None,
    }
    if frame is not None:
        out["frame"] = frame_public(frame)
    return out


class AiCaptionIn(BaseModel):
    asset_id: str | None = Field(default=None, max_length=64)
    template: str = Field(default="museum_v1", max_length=64)
    current_title: str = Field(default="", max_length=120)
    current_story: str = Field(default="", max_length=1000)
    location: str = Field(default="", max_length=100)


@router.post("/studio/ai-caption")
def studio_ai_caption(payload: AiCaptionIn, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    """Generate concise gallery caption / seal text via configured LLM provider (honest 503 if unconfigured)."""
    import json as _json
    rl_enforce(f"ai_caption:{actor.user.id}", 15, 300, "AI 帮写请求过于频繁，请稍后再试")
    asset = get_owned_asset(db, actor, payload.asset_id, allow_trashed=False, allow_public=True) if payload.asset_id else None
    tpl = TEMPLATE_MAP.get(payload.template)
    tpl_name = tpl.name if tpl else payload.template
    title = payload.current_title.strip() or (asset.title if asset else "")
    story = payload.current_story.strip() or (asset.story_text if asset else "")
    loc = payload.location.strip() or (asset.location_name if asset else "")
    tags = ", ".join(asset.tags[:6]) if asset and asset.tags else ""
    prompt = (
        f"你是一位擅长美术馆策展与纸质出版物文案的编辑。请为电子墨水屏相框模板「{tpl_name}」撰写精炼、克制、有质感的中文展签文字。\n"
        f"参考信息：原题「{title or '未命名'}」，原注「{story or '无'}」，地点「{loc or '未标注'}」，标签「{tags or '无'}」。\n"
        "请只输出严格 JSON，包含键：title（4-14字标题）、subtitle（12-36字短注）、seal_text（2-4字雅致印章短语，如「岁时」「清欢」）。不要输出其他任何说明。"
    )
    reply = intelligence.chat_completion(db, [{"role": "user", "content": prompt}], timeout=25.0)
    raw = (reply.get("content") or "").strip()
    if "```" in raw:
        raw = raw.split("```", 2)[1].lstrip("json").strip()
    try:
        parsed = _json.loads(raw)
        if not isinstance(parsed, dict):
            raise ValueError("not dict")
    except Exception:
        parsed = {"title": title or "此刻留影", "subtitle": raw[:80], "seal_text": "留影"}
    return {
        "title": str(parsed.get("title") or "")[:40],
        "subtitle": str(parsed.get("subtitle") or "")[:120],
        "seal_text": str(parsed.get("seal_text") or "")[:6],
    }


def _owned_frame(db: Session, actor: Actor, frame_id: str) -> Frame:
    frame = db.get(Frame, frame_id)
    if frame is None or (frame.owner_user_id != actor.user.id and actor.user.role != "super_admin"):
        raise not_found("Frame")
    return frame


@router.get("/frames")
def list_frames(limit: int = Query(30, ge=1, le=100), actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(Frame).where(Frame.owner_user_id == actor.user.id).order_by(Frame.created_at.desc()).limit(limit)))
    return {"items": [frame_public(f) for f in rows]}


@router.get("/frames/{frame_id}")
def get_frame(frame_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    return frame_public(_owned_frame(db, actor, frame_id))


@router.get("/frames/{frame_id}/preview.png")
def frame_preview(frame_id: str, download: bool = Query(False), actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    import numpy as np
    frame = _owned_frame(db, actor, frame_id)
    obj = db.get(StorageObject, frame.object_id)
    if obj is None or obj.state != "active":
        raise APIError(410, "FRAME_GONE", "Frame object is gone")
    codes = decode_e6(read_object(db, obj)).codes
    deg = int(frame.orientation_deg or 0)
    if deg == 90:
        codes = np.rot90(codes, k=3)
    elif deg == 180:
        codes = np.rot90(codes, k=2)
    elif deg == 270:
        codes = np.rot90(codes, k=1)
    pal_id = (frame.edit or {}).get("palette_id") or "e6_default"
    png = preview_png_from_codes(codes, palette_id=pal_id)
    headers = {"Cache-Control": "private, max-age=600"}
    if download:
        headers["Content-Disposition"] = f'attachment; filename="photopainter-{frame.id[:8]}.png"'
    return Response(content=png, media_type="image/png", headers=headers)


@router.delete("/frames/{frame_id}")
def delete_frame(frame_id: str, request: Request, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    frame = _owned_frame(db, actor, frame_id)
    for st in db.scalars(select(DeviceState).where(DeviceState.current_frame_id == frame.id)):
        st.current_frame_id = None
    for plan in db.scalars(select(DisplayPlan).where(DisplayPlan.frame_id == frame.id)):
        if plan.status in ("planned", "delivered"):
            plan.status = "cancelled"
        plan.frame_id = None
    for hist in db.scalars(select(DevicePlayHistory).where(DevicePlayHistory.frame_id == frame.id)):
        hist.frame_id = None
    obj = db.get(StorageObject, frame.object_id) if frame.object_id else None
    changed = delete_and_release_objects(db, [obj], reason="frame_delete") if obj is not None else []
    db.delete(frame)
    audit(db, action="studio.frame_delete", resource_type="frame", resource_id=frame_id, user_id=actor.user.id, ip=client_ip(request))
    db.commit()
    if changed:
        object_delete_files(db, changed)
    return {"ok": True, "frame_id": frame_id, "quota": quota_service.quota_state(db, actor.user)}


@router.get("/frames/{frame_id}/frame.bin")
def frame_binary(frame_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    frame = _owned_frame(db, actor, frame_id)
    obj = db.get(StorageObject, frame.object_id)
    if obj is None or obj.state != "active":
        raise APIError(410, "FRAME_GONE", "Frame object is gone")
    data = read_object(db, obj)
    return Response(content=data, media_type="application/octet-stream", headers={
        "Content-Disposition": f'attachment; filename="{frame.id}.e6r1"', "X-Frame-SHA256": frame.sha256,
    })


@router.get("/weather")
def weather(city: str | None = Query(None, max_length=60), lat: float | None = Query(None, ge=-90, le=90), lon: float | None = Query(None, ge=-180, le=180), actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    wcfg = weather_settings(db)
    loc = wcfg["location"] or wcfg["default_location"]
    if not wcfg["enabled"]:
        raise APIError(503, "WEATHER_DISABLED", "天气服务已在系统设置中关闭")
    c = city or wcfg["city"]
    if city and city != wcfg["city"]:
        data = get_weather(city, lat, lon)
    else:
        data = get_weather(c, lat if lat is not None else loc.get("latitude"), lon if lon is not None else loc.get("longitude"))
    if data is None:
        raise APIError(503, "WEATHER_UNAVAILABLE", "暂时无法获取天气，请稍后再试")
    return data


@router.get("/special-dates")
def list_special_dates(actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    rows = list(db.scalars(select(SpecialDate).where(SpecialDate.owner_user_id == actor.user.id).order_by(SpecialDate.created_at.desc())))
    return {"items": [sd_public(x) for x in rows]}


def _validate_sd(payload: SpecialDateIn):
    if payload.event_date is None and (payload.lunar_month is None or payload.lunar_day is None):
        raise APIError(422, "INVALID_SPECIAL_DATE", "请填写公历日期或农历月日")
    if payload.event_date and (payload.lunar_month is not None or payload.lunar_day is not None):
        raise APIError(422, "INVALID_SPECIAL_DATE", "公历与农历日期只能二选一")
    if (payload.lunar_month is None) != (payload.lunar_day is None):
        raise APIError(422, "INVALID_SPECIAL_DATE", "农历月和日需同时填写")


@router.post("/special-dates", status_code=201)
def create_special_date(payload: SpecialDateIn, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    _validate_sd(payload)
    if payload.device_id:
        from ..deps import require_device_role
        require_device_role(db, actor.user, payload.device_id, "viewer")
    sd = SpecialDate(
        owner_user_id=actor.user.id, device_id=payload.device_id, title=payload.title.strip(),
        date_type=payload.date_type, event_date=_parse_event_date(payload.event_date),
        lunar_month=payload.lunar_month, lunar_day=payload.lunar_day,
        recurring=payload.recurring, enabled=payload.enabled, notes=payload.notes.strip(),
    )
    db.add(sd); db.commit(); db.refresh(sd)
    return sd_public(sd)


@router.patch("/special-dates/{sd_id}")
def patch_special_date(sd_id: str, payload: SpecialDatePatch, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    sd = db.get(SpecialDate, sd_id)
    if sd is None or sd.owner_user_id != actor.user.id:
        raise not_found("Special date")
    data = payload.model_dump(exclude_unset=True)
    if "event_date" in data:
        sd.event_date = _parse_event_date(data.pop("event_date"))
    for k, v in data.items():
        setattr(sd, k, v)
    if sd.event_date is None and (sd.lunar_month is None or sd.lunar_day is None):
        raise APIError(422, "INVALID_SPECIAL_DATE", "请填写公历日期或农历月日")
    db.commit(); db.refresh(sd)
    return sd_public(sd)


@router.delete("/special-dates/{sd_id}")
def delete_special_date(sd_id: str, actor: Actor = Depends(get_current_actor), db: Session = Depends(get_db)):
    sd = db.get(SpecialDate, sd_id)
    if sd is None or sd.owner_user_id != actor.user.id:
        raise not_found("Special date")
    db.delete(sd); db.commit()
    return {"ok": True}
