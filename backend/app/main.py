"""PhotoPainter API application entry point."""
from __future__ import annotations

import asyncio
import json
import logging
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text

from .config import settings
from .db import Base, SessionLocal, engine
from .errors import APIError, install_error_handlers
from .models import utcnow
from .routers import admin, ai, albums, auth, device_protocol, device_storage, devices, files, integrations, mcp, media, photo_presets, playback_queues, public, studio
from .services.settings import ensure_default_system_settings
from .services.storage import ensure_local_backend
from .ws_hub import hub

logging.basicConfig(level=getattr(logging, settings.log_level.upper(), logging.INFO), format="%(asctime)s %(levelname)s %(name)s %(message)s")
logger = logging.getLogger("photopainter.main")


@asynccontextmanager
async def lifespan(app: FastAPI):
    if settings.auto_create_tables:
        Base.metadata.create_all(bind=engine)
    try:
        with SessionLocal() as db:
            ensure_default_system_settings(db)
            ensure_local_backend(db)
            db.commit()
    except Exception:
        logger.exception("startup seed failed")
        raise
    try:
        from .services import e6
        started = time.perf_counter()
        await asyncio.to_thread(e6.warm_runtime_caches)
        logger.info("E6 palette/gamut LUT prewarm finished in %.0f ms", (time.perf_counter() - started) * 1000)
    except Exception:
        # A prewarm problem must never prevent the API from serving requests;
        # the lazy tables will still be built on the first preview.
        logger.exception("E6 prewarm failed")
    if settings.app_env != "test":
        await hub.start_redis_listener()
    logger.info("PhotoPainter %s started (env=%s)", settings.app_version, settings.app_env)
    try:
        yield
    finally:
        await hub.stop_redis_listener()
        engine.dispose()


app = FastAPI(
    title="PhotoPainter API", version=settings.app_version, lifespan=lifespan,
    docs_url=None, redoc_url=None, openapi_url="/api/openapi.json",
)
install_error_handlers(app)


@app.middleware("http")
async def security_and_size_middleware(request: Request, call_next):
    cl = request.headers.get("content-length")
    if cl and cl.isdigit() and int(cl) > settings.upload_max_request_bytes and request.url.path.startswith(("/api/", "/device/")):
        return JSONResponse(status_code=413, content={"error": {"code": "PAYLOAD_TOO_LARGE", "message": "Request body exceeds the configured limit", "details": {"max_bytes": settings.upload_max_request_bytes}}})
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    response.headers.setdefault("Cross-Origin-Opener-Policy", "same-origin")
    response.headers.setdefault("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")
    if request.url.path.startswith(("/api/", "/device/")):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


for r in (auth.router, media.router, photo_presets.router, albums.router, studio.router, devices.router, device_storage.router, device_protocol.router, files.router,
          integrations.router, public.router, admin.router, ai.router, mcp.router, playback_queues.router):
    app.include_router(r)


@app.get("/healthz", include_in_schema=False)
def healthz():
    db_state = "ok"
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
    except Exception:
        db_state = "error"
    redis_state = "not_configured"
    try:
        import redis
        r = redis.Redis.from_url(settings.redis_url, socket_connect_timeout=0.5, socket_timeout=0.5)
        redis_state = "ok" if r.ping() else "unavailable"
        r.close()
    except Exception:
        redis_state = "unavailable"
    ok = db_state == "ok"
    body = {"status": "ok" if ok else "unavailable", "db": db_state, "redis": redis_state,
            "version": settings.app_version, "service": "photopainter-api", "time": utcnow().isoformat().replace("+00:00", "Z")}
    return JSONResponse(status_code=200 if ok else 503, content=body)


@app.get("/readyz", include_in_schema=False)
def readyz():
    return healthz()


@app.websocket("/device/v1/ws")
async def device_ws(websocket: WebSocket):
    from .deps import device_from_bearer
    db = SessionLocal()
    try:
        try:
            device = device_from_bearer(websocket, db, allow_waiting=False)
            db.commit()
        except APIError as exc:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": exc.code, "message": exc.message})
            await websocket.close(code=4401 if exc.status_code == 401 else (4403 if exc.status_code == 403 else 4409))
            return
        await websocket.accept()
        await hub.connect(device.id, websocket)
        try:
            while True:
                raw = await websocket.receive_text()
                hub.touch(device.id)
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                if isinstance(msg, dict) and msg.get("type") == "ping":
                    await websocket.send_json({"type": "pong", "ts": msg.get("ts")})
        except WebSocketDisconnect:
            pass
        except Exception:
            logger.debug("device websocket closed", exc_info=True)
        finally:
            await hub.disconnect(device.id, websocket)
    finally:
        db.close()


# ------------------------- SPA static frontend -------------------------
_DIST = Path(settings.web_dist_dir)
if (_DIST / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=str(_DIST / "assets")), name="assets")


@app.get("/{full_path:path}", include_in_schema=False)
def spa_fallback(full_path: str):
    if full_path.startswith(("api/", "device/")) or full_path in ("healthz", "readyz", "mcp"):
        raise APIError(404, "NOT_FOUND", "Endpoint not found")
    if full_path == "favicon.ico" and not (_DIST / "favicon.ico").exists():
        return Response(status_code=204)
    requested = _DIST / full_path
    try:
        resolved = requested.resolve()
        if resolved.is_file() and str(resolved).startswith(str(_DIST.resolve())):
            return FileResponse(str(resolved))
    except Exception:
        pass
    index = _DIST / "index.html"
    if index.is_file():
        return FileResponse(str(index), media_type="text/html; charset=utf-8", headers={"Cache-Control": "no-cache"})
    return JSONResponse(status_code=503, content={"error": {"code": "FRONTEND_NOT_BUILT", "message": "PhotoPainter web build is not installed yet. See /healthz."}})
