"""In-process WebSocket hint hub. One active connection per device; old connection is replaced."""
from __future__ import annotations

import asyncio
import logging
import uuid
from typing import Any

logger = logging.getLogger("photopainter.ws")


class DeviceHub:
    def __init__(self) -> None:
        self.connections: dict[str, Any] = {}
        self.lock = asyncio.Lock()

    async def connect(self, device_id: str, websocket) -> None:
        async with self.lock:
            old = self.connections.get(device_id)
            self.connections[device_id] = websocket
        if old is not None and old is not websocket:
            try:
                await old.close(code=4001)
            except Exception:
                pass

    async def disconnect(self, device_id: str, websocket) -> None:
        async with self.lock:
            if self.connections.get(device_id) is websocket:
                self.connections.pop(device_id, None)

    def online(self, device_id: str) -> bool:
        return device_id in self.connections

    async def notify(self, device_id: str, reason: str = "plan_updated") -> bool:
        ws = self.connections.get(device_id)
        if ws is None:
            return False
        hint = {"type": "sync_now", "reason": reason, "hint_id": "hint_" + uuid.uuid4().hex[:12]}
        try:
            await ws.send_json(hint)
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
