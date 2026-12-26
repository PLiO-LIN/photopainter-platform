"""In-process WebSocket hint hub. One active connection per device; old connection is replaced."""
from __future__ import annotations

import asyncio
import logging
import time
import uuid
from typing import Any

logger = logging.getLogger("photopainter.ws")

# The device client sends one JSON ping roughly every 48 s (cloud_app.cpp).
# A socket can stay half-open after Wi-Fi loss, so room membership alone is
# not proof of a usable channel. 135 s tolerates two missed heartbeats while
# still expiring a dead connection quickly enough for honest online state.
PRESENCE_TTL_SECONDS = 135.0


class DeviceHub:
    def __init__(self) -> None:
        self.connections: dict[str, Any] = {}
        self.last_activity: dict[str, float] = {}
        self.lock = asyncio.Lock()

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


hub = DeviceHub()
