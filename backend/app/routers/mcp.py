"""Platform MCP provider: JSON-RPC 2.0 over POST /mcp (Streamable-HTTP-compatible single request/response).

Auth: API token (ppat_...) with scope `mcp` (or `*`), bound to a device. The bound device is
the only device tools can touch; any model-supplied device_id is rejected.
"""
from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import SessionLocal
from ..deps import actor_from_request, get_device_role
from ..errors import APIError
from ..models import ApiToken, McpToolCall, User, utcnow
from ..ratelimit import enforce as rl_enforce
from ..services import mcp_tools
from ..ws_hub import hub

router = APIRouter(tags=["mcp"])
SUPPORTED_PROTOCOL = "2024-11-05"


def _rpc_error(req_id: Any, code: int, message: str, data: Any = None, http_status: int = 200) -> JSONResponse:
    err: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return JSONResponse({"jsonrpc": "2.0", "id": req_id, "error": err}, status_code=http_status)


def _rpc_result(req_id: Any, result: Any) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "id": req_id, "result": result})


@router.get("/mcp")
def mcp_get():
    return JSONResponse({"error": "METHOD_NOT_ALLOWED", "message": "MCP endpoint accepts JSON-RPC 2.0 via POST /mcp with Authorization: Bearer <ppat_ token>."}, status_code=405)


@router.post("/mcp")
async def mcp_post(request: Request):
    raw = await request.body()
    if len(raw) > 128 * 1024:
        return _rpc_error(None, -32600, "Request too large", http_status=413)
    try:
        payload = json.loads(raw)
    except Exception:
        return _rpc_error(None, -32700, "Parse error: invalid JSON", http_status=400)
    if isinstance(payload, list):
        return _rpc_error(None, -32600, "Batch requests are not supported", http_status=400)
    if not isinstance(payload, dict):
        return _rpc_error(None, -32600, "Invalid Request", http_status=400)
    req_id = payload.get("id")
    method = payload.get("method")
    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    if payload.get("jsonrpc") != "2.0" or not isinstance(method, str):
        return _rpc_error(req_id, -32600, "Invalid JSON-RPC 2.0 Request", http_status=400)

    db: Session = SessionLocal()
    try:
        # Authentication: API tokens only. Never accept interactive cookie sessions here.
        try:
            actor = actor_from_request(request, db)
        except APIError as exc:
            return _rpc_error(req_id, -32001, exc.message, {"code": exc.code}, http_status=401)
        if actor is None:
            return _rpc_error(req_id, -32001, "Authentication required: Authorization: Bearer <ppat_...>", {"code": "AUTH_MISSING"}, http_status=401)
        if actor.kind != "api_token" or actor.api_token is None:
            return _rpc_error(req_id, -32001, "MCP requires an API token, not a browser session", {"code": "API_TOKEN_REQUIRED"}, http_status=403)
        scopes = actor.scopes or []
        if "mcp" not in scopes and "*" not in scopes:
            return _rpc_error(req_id, -32003, "API token lacks the mcp scope", {"code": "SCOPE_REQUIRED"}, http_status=403)
        tok: ApiToken = actor.api_token
        user: User = actor.user
        try:
            rl_enforce(f"mcp_token:{tok.id}", 180, 60, "MCP 请求过于频繁")
            rl_enforce(f"mcp_ip:{request.client.host if request.client else 'unknown'}", 300, 60, "MCP 请求过于频繁")
        except APIError as exc:
            return _rpc_error(req_id, -32029, exc.message, {"code": exc.code}, http_status=429)
        db.commit()  # persist token last_used_at

        if method == "initialize":
            return _rpc_result(req_id, {"protocolVersion": SUPPORTED_PROTOCOL, "capabilities": {"tools": {"listChanged": False}}, "serverInfo": {"name": "photopainter-platform", "version": "1.1.0"}, "instructions": "PhotoPainter 相框安全工具集。工具结果中 status=queued/accepted 仅表示已入队，不代表设备已显示。只能操作此 Token 绑定的设备。"})
        if method == "notifications/initialized" or method == "notifications/cancelled":
            return Response(status_code=202)
        if method == "ping":
            return _rpc_result(req_id, {})
        if method == "tools/list":
            return _rpc_result(req_id, {"tools": mcp_tools.public_tool_specs()})
        if method == "resources/list":
            return _rpc_result(req_id, {"resources": []})
        if method == "prompts/list":
            return _rpc_result(req_id, {"prompts": []})
        if method == "tools/call":
            if not tok.device_id:
                return _rpc_error(req_id, -32002, "API token 未绑定设备：请管理员/用户在创建 Token 时选择 device_id。", {"code": "DEVICE_BINDING_REQUIRED"})
            name = str(params.get("name") or "")
            args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
            if name not in mcp_tools.TOOL_MAP:
                return _rpc_error(req_id, -32602, "Unknown or forbidden tool", {"code": "TOOL_NOT_ALLOWED", "allowed": list(mcp_tools.TOOL_MAP)})
            role = get_device_role(db, user, tok.device_id)
            if role is None:
                result = {"error": "当前 Token 所属账号无权访问绑定设备", "code": "DEVICE_FORBIDDEN"}
                return _rpc_result(req_id, {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}], "structuredContent": result, "isError": True})
            ip = request.client.host if request.client else None
            try:
                result = mcp_tools.execute_tool(db, user=user, device_id=tok.device_id, role=role, name=name, arguments=args, actor_type="mcp", ip=ip)
                return _rpc_result(req_id, {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}], "structuredContent": result, "isError": False})
            except mcp_tools.ToolDenied as exc:
                result = {"error": exc.message, "code": exc.code, "details": exc.details or {}}
                return _rpc_result(req_id, {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}], "structuredContent": result, "isError": True})
        return _rpc_error(req_id, -32601, f"Method not found: {method}")
    except APIError as exc:
        try:
            db.rollback()
        except Exception:
            pass
        return _rpc_error(req_id, -32000, exc.message, {"code": exc.code}, http_status=exc.status_code)
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
        return _rpc_error(req_id, -32603, "Internal error", http_status=500)
    finally:
        db.close()
