"""OpenAI-compatible provider adapters (LLM / VLM / image / TTS).

Keys live encrypted in integration_configs and are never returned or logged. When no
provider is configured every entry point raises an explicit *_NOT_CONFIGURED error; no
fake conversations, images or audio are ever produced.
"""
from __future__ import annotations

import base64
import json
import re
import time

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import settings
from ..errors import APIError
from ..models import IntegrationConfig
from ..security import decrypt_json


def _secret(i: IntegrationConfig) -> dict:
    if not i.secret_encrypted:
        return {}
    try:
        d = decrypt_json(i.secret_encrypted) or {}
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _api_key(i: IntegrationConfig) -> str:
    return str(_secret(i).get("api_key") or "").strip()


def _sanitize(text: str, key: str) -> str:
    s = str(text or "")
    if key:
        s = s.replace(key, "***")
    s = re.sub(r"(?i)bearer\s+[A-Za-z0-9._\-]{12,}", "Bearer ***", s)
    s = re.sub(r"sk-[A-Za-z0-9_\-]{12,}", "sk-***", s)
    return s[:400]


def providers(db: Session, kind: str) -> list[IntegrationConfig]:
    return list(db.scalars(select(IntegrationConfig).where(IntegrationConfig.kind == kind, IntegrationConfig.enabled == True).order_by(IntegrationConfig.is_default.desc(), IntegrationConfig.created_at.asc())))  # noqa: E712


def _pick(db: Session, kind: str) -> IntegrationConfig | None:
    rows = providers(db, kind)
    for i in rows:
        if _api_key(i) and (i.model or kind in ("tts", "image")) and i.base_url:
            return i
    return None


def provider_for(db: Session, kind: str) -> IntegrationConfig:
    i = _pick(db, kind)
    if i is None:
        labels = {"llm": "LLM 文字助手", "vlm": "VLM 图片理解", "image": "图像生成", "tts": "TTS 语音合成"}
        raise APIError(503, f"{kind.upper()}_NOT_CONFIGURED", f"尚未配置可用的{labels.get(kind, kind)} Provider。请管理员在管理后台「管理 → AI 集成」中配置并启用 OpenAI-compatible 服务与 API Key。")
    return i


def image_provider(db: Session) -> IntegrationConfig | None:
    return _pick(db, "image")


def tts_available(db: Session) -> bool:
    return _pick(db, "tts") is not None


def llm_available(db: Session) -> bool:
    return _pick(db, "llm") is not None


def _url(i: IntegrationConfig, path: str) -> str:
    base = i.base_url.rstrip("/")
    return base + "/" + path.lstrip("/")


def _headers(i: IntegrationConfig) -> dict:
    return {"Authorization": "Bearer " + _api_key(i), "Content-Type": "application/json", "Accept": "application/json"}


def _post_json(i: IntegrationConfig, path: str, payload: dict, timeout: float | None = None) -> dict:
    key = _api_key(i)
    if not key:
        raise APIError(503, "INTEGRATION_NOT_CONFIGURED", "该集成缺少 API Key")
    t = timeout or float((i.config or {}).get("timeout_seconds") or 45)
    try:
        with httpx.Client(timeout=httpx.Timeout(t, connect=min(8.0, t)), trust_env=False) as client:
            resp = client.post(_url(i, path), headers=_headers(i), json=payload)
    except httpx.TimeoutException:
        raise APIError(504, "PROVIDER_TIMEOUT", "AI 服务响应超时，请稍后重试或检查 Provider 配置")
    except httpx.HTTPError:
        raise APIError(502, "PROVIDER_UNREACHABLE", "无法连接到 AI 服务，请检查 Base URL 或网络")
    if resp.status_code >= 400:
        msg = ""
        try:
            body = resp.json()
            err = body.get("error") if isinstance(body, dict) else None
            msg = err.get("message") if isinstance(err, dict) else (str(err) if err else "")
        except Exception:
            msg = resp.text[:200]
        raise APIError(502, "PROVIDER_ERROR", "AI 服务返回错误", details={"status": resp.status_code, "provider_message": _sanitize(msg, key)})
    try:
        data = resp.json()
    except Exception:
        raise APIError(502, "PROVIDER_BAD_RESPONSE", "AI 服务返回了无法解析的响应")
    if not isinstance(data, dict):
        raise APIError(502, "PROVIDER_BAD_RESPONSE", "AI 服务返回了意外的响应格式")
    return data


def chat_completion(db: Session, messages: list[dict], *, tools: list[dict] | None = None, timeout: float | None = None) -> dict:
    i = provider_for(db, "llm")
    payload: dict = {"model": i.model, "messages": messages}
    cfg = i.config or {}
    if "temperature" in cfg and isinstance(cfg["temperature"], (int, float)):
        payload["temperature"] = max(0, min(2, float(cfg["temperature"])))
    if "max_tokens" in cfg and isinstance(cfg["max_tokens"], int):
        payload["max_tokens"] = max(16, min(8192, cfg["max_tokens"]))
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"
    data = _post_json(i, "chat/completions", payload, timeout=timeout)
    choices = data.get("choices") or []
    if not choices or not isinstance(choices[0], dict):
        raise APIError(502, "PROVIDER_BAD_RESPONSE", "AI 服务未返回 choices")
    msg = choices[0].get("message") or {}
    if not isinstance(msg, dict):
        raise APIError(502, "PROVIDER_BAD_RESPONSE", "AI 服务未返回消息")
    out = {"role": "assistant", "content": msg.get("content") or "", "tool_calls": []}
    raw_calls = msg.get("tool_calls") or []
    if isinstance(raw_calls, list):
        for idx, c in enumerate(raw_calls[:8]):
            if not isinstance(c, dict):
                continue
            fn = c.get("function") or {}
            out["tool_calls"].append({"id": str(c.get("id") or f"call_{idx}"), "type": "function", "function": {"name": str(fn.get("name") or "")[:80], "arguments": fn.get("arguments") if isinstance(fn.get("arguments"), str) else json.dumps(fn.get("arguments") or {}, ensure_ascii=False)}})
    return out


def test_integration(i: IntegrationConfig) -> dict:
    key = _api_key(i)
    t0 = time.monotonic()
    if not key:
        return {"ok": False, "configured": False, "code": "INTEGRATION_NOT_CONFIGURED", "message": "未配置 API Key，不会发起真实请求。"}
    if not i.base_url:
        return {"ok": False, "configured": False, "code": "INTEGRATION_NOT_CONFIGURED", "message": "未配置 Base URL。"}
    try:
        with httpx.Client(timeout=httpx.Timeout(10.0, connect=5.0), trust_env=False) as client:
            resp = client.get(_url(i, "models"), headers=_headers(i))
        ms = int(round((time.monotonic() - t0) * 1000))
        if 200 <= resp.status_code < 300:
            models = []
            try:
                d = resp.json()
                models = [str(m.get("id")) for m in (d.get("data") or []) if isinstance(m, dict) and m.get("id")][:20]
            except Exception:
                pass
            return {"ok": True, "configured": True, "status": resp.status_code, "latency_ms": ms, "models": models, "message": "连接成功：Base URL 与 API Key 可用（/models）。"}
        return {"ok": False, "configured": True, "status": resp.status_code, "latency_ms": ms, "code": "PROVIDER_ERROR", "message": "Provider 返回 HTTP 错误", "provider_message": _sanitize(resp.text[:300], key)}
    except httpx.TimeoutException:
        return {"ok": False, "configured": True, "code": "PROVIDER_TIMEOUT", "message": "连接超时，请检查 Base URL 或网络。"}
    except httpx.HTTPError as exc:
        return {"ok": False, "configured": True, "code": "PROVIDER_UNREACHABLE", "message": "无法连接 Provider：" + type(exc).__name__}


def generate_image(db: Session, prompt: str, style: str = "") -> dict:
    i = provider_for(db, "image")
    p = prompt.strip()
    if style.strip():
        p = f"{p}\n风格：{style.strip()}"
    key = _api_key(i)
    cfg = i.config or {}
    payload: dict = {"model": i.model, "prompt": p, "n": 1}
    if cfg.get("size"):
        payload["size"] = str(cfg["size"])
    payload["response_format"] = "b64_json"
    data = _post_json(i, "images/generations", payload, timeout=float(cfg.get("timeout_seconds") or 120))
    items = data.get("data") or []
    if not items or not isinstance(items[0], dict):
        raise APIError(502, "PROVIDER_BAD_RESPONSE", "图像服务没有返回图片")
    it = items[0]
    raw = None
    if it.get("b64_json"):
        try:
            raw = base64.b64decode(it["b64_json"])
        except Exception:
            raise APIError(502, "PROVIDER_BAD_RESPONSE", "图像服务返回了无效的 Base64 图片")
    elif it.get("url"):
        url = str(it["url"])
        if not url.startswith(("http://", "https://")):
            raise APIError(502, "PROVIDER_BAD_RESPONSE", "图像服务返回了无效的图片地址")
        try:
            with httpx.Client(timeout=httpx.Timeout(60.0, connect=8.0), trust_env=False, follow_redirects=False) as client:
                resp = client.get(url)
                if resp.status_code != 200:
                    raise APIError(502, "PROVIDER_BAD_RESPONSE", "图像服务图片下载失败")
                raw = resp.content
                if len(raw) > settings.max_image_bytes:
                    raise APIError(502, "PROVIDER_BAD_RESPONSE", "图像服务返回的图片过大")
        except httpx.HTTPError:
            raise APIError(502, "PROVIDER_UNREACHABLE", "无法下载 Provider 返回的图片")
    if not raw:
        raise APIError(502, "PROVIDER_BAD_RESPONSE", "图像服务没有返回图片数据")
    if len(raw) > settings.max_image_bytes:
        raise APIError(502, "PROVIDER_BAD_RESPONSE", "生成图片超过大小限制")
    return {"image": raw, "provider": i.provider, "provider_id": i.id, "model": i.model, "api_key": key}


def synthesize_speech(db: Session, text: str) -> dict:
    i = provider_for(db, "tts")
    cfg = i.config or {}
    key = _api_key(i)
    payload = {"model": i.model, "input": text, "voice": str(cfg.get("voice") or "alloy"), "response_format": str(cfg.get("response_format") or "mp3")}
    if cfg.get("speed"):
        payload["speed"] = cfg["speed"]
    try:
        with httpx.Client(timeout=httpx.Timeout(float(cfg.get("timeout_seconds") or 60), connect=8.0), trust_env=False) as client:
            resp = client.post(_url(i, "audio/speech"), headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"}, json=payload)
    except httpx.TimeoutException:
        raise APIError(504, "PROVIDER_TIMEOUT", "TTS 服务响应超时")
    except httpx.HTTPError:
        raise APIError(502, "PROVIDER_UNREACHABLE", "无法连接到 TTS 服务")
    if resp.status_code >= 400:
        raise APIError(502, "TTS_PROVIDER_ERROR", "TTS 服务返回错误", details={"status": resp.status_code, "provider_message": _sanitize(resp.text[:300], key)})
    audio = resp.content
    if not audio or len(audio) < 100:
        raise APIError(502, "PROVIDER_BAD_RESPONSE", "TTS 服务没有返回有效音频")
    if len(audio) > settings.max_audio_bytes:
        raise APIError(413, "AUDIO_TOO_LARGE", "TTS 生成的音频超过大小限制")
    ctype = (resp.headers.get("content-type") or "audio/mpeg").split(";")[0]
    ext = "mp3" if "mpeg" in ctype or "mp3" in ctype else ("wav" if "wav" in ctype or "wave" in ctype else ("ogg" if "ogg" in ctype else "mp3"))
    return {"audio": audio, "content_type": ctype, "ext": ext, "provider": i.provider, "provider_id": i.id, "model": i.model}
