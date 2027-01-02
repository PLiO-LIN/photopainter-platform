"""In-process WebSocket hint hub with optional Redis Pub/Sub bridge for worker processes."""
from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from typing import Any

from .config import settings

logger = logging.getLogger("photopainter.ws")

# The device client sends one JSON ping roughly every 48 s (cloud_app.cpp).
# A socket can stay half-open after Wi-Fi loss, so room membership alone is
# not proof of a usable channel. 135 s tolerates two missed heartbeats while
# still expiring a dead connection quickly enough for honest online state.
PRESENCE_TTL_SECONDS = 135.0
REDIS_NOTIFY_CHANNEL = "photopainter:ws_notify"


def publish_notify(device_id: str, reason: str = "plan_updated") -> bool:
    """Publish a cross-process wake hint over Redis Pub/Sub (used by Celery workers)."""
    if not device_id or not settings.redis_url:
        return False
    client = None
    try:
        import redis
        client = redis.Redis.from_url(settings.redis_url, socket_connect_timeout=0.5, socket_timeout=0.5)
        payload = json.dumps({"device_id": device_id, "reason": reason})
        delivered = client.publish(REDIS_NOTIFY_CHANNEL, payload)
        return bool(delivered)
    except Exception:
        logger.debug("redis ws_notify publish failed for device %s", device_id, exc_info=True)
        return False
    finally:
        if client is not None:
            try:
                client.close()
            except Exception:
                pass


class DeviceHub:
    def __init__(self) -> None:
        self.connections: dict[str, Any] = {}
        self.last_activity: dict[str, float] = {}
        self.lock = asyncio.Lock()
        self._redis_task: asyncio.Task | None = None
        self._redis_stop = False

    async def connect(self, device_id: str, websocket) -> None:
        async with self.lock:
            old = self.connections.get(device_id)
            self.connections[device_id] = websocket
            self.last_activity[device_id] = time.monotonic()
        if old is not None and old is not websocket:
            try:
                await old.close(code=4001)
            except Exception:
                pass

    async def disconnect(self, device_id: str, websocket) -> None:
        async with self.lock:
            if self.connections.get(device_id) is websocket:
                self.connections.pop(device_id, None)
                self.last_activity.pop(device_id, None)

    def touch(self, device_id: str) -> None:
        if device_id in self.connections:
            self.last_activity[device_id] = time.monotonic()

    def online(self, device_id: str) -> bool:
        if device_id not in self.connections:
            return False
        last = self.last_activity.get(device_id)
        if last is None:
            return False
        return (time.monotonic() - last) <= PRESENCE_TTL_SECONDS

    async def notify(self, device_id: str, reason: str = "plan_updated") -> bool:
        ws = self.connections.get(device_id)
        if ws is None:
            return False
        hint = {"type": "sync_now", "reason": reason, "hint_id": "hint_" + uuid.uuid4().hex[:12]}
        try:
            await ws.send_json(hint)
            self.last_activity[device_id] = time.monotonic()
            return True
        except Exception:
            await self.disconnect(device_id, ws)
            return False

    def notify_background(self, device_id: str, reason: str = "plan_updated") -> None:
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(self.notify(device_id, reason))
        except RuntimeError:
            pass

    async def dispatch_pubsub_message(self, raw_data: Any) -> bool:
        """Handle one Redis Pub/Sub payload and forward it to a locally connected device."""
        if isinstance(raw_data, bytes):
            raw_data = raw_data.decode("utf-8", errors="ignore")
        if not isinstance(raw_data, str) or not raw_data:
            return False
        try:
            msg = json.loads(raw_data)
        except Exception:
            return False
        if not isinstance(msg, dict):
            return False
        device_id = str(msg.get("device_id") or "").strip()
        if not device_id:
            return False
        reason = str(msg.get("reason") or "plan_updated")[:64]
        return await self.notify(device_id, reason)

    async def _redis_listener_loop(self) -> None:
        while not self._redis_stop:
            client = None
            pubsub = None
            try:
                import redis.asyncio as aioredis
                client = aioredis.from_url(settings.redis_url, socket_connect_timeout=2.0)
                pubsub = client.pubsub()
                await pubsub.subscribe(REDIS_NOTIFY_CHANNEL)
                logger.info("ws_hub Redis listener subscribed to %s", REDIS_NOTIFY_CHANNEL)
                while not self._redis_stop:
                    msg = await pubsub.get_message(ignore_subscribe_messages=True, timeout=1.0)
                    if msg and msg.get("type") == "message":
                        await self.dispatch_pubsub_message(msg.get("data"))
            except asyncio.CancelledError:
                break
            except Exception:
                logger.debug("ws_hub Redis listener disconnected; retrying in 5s", exc_info=True)
                await asyncio.sleep(5.0)
            finally:
                if pubsub is not None:
                    try:
                        await pubsub.close()
                    except Exception:
                        pass
                if client is not None:
                    try:
                        await client.aclose()
                    except Exception:
                        pass

    async def start_redis_listener(self) -> None:
        if not settings.redis_url:
            return
        if self._redis_task is not None and not self._redis_task.done():
            return
        self._redis_stop = False
        self._redis_task = asyncio.create_task(self._redis_listener_loop(), name="ws-hub-redis")

    async def stop_redis_listener(self) -> None:
        self._redis_stop = True
        task = self._redis_task
        self._redis_task = None
        if task is not None:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass


hub = DeviceHub()
