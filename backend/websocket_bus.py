"""
WebSocket Event Bus (backend/websocket_bus.py)

Pub-sub connection manager on top of FastAPI's WebSocket.
Five channels:
    mediator:prompt:stream
    proxima:response:stream
    workspace:execution:log
    workspace:diff:stream
    mediator:summary:final

Usage:
    bus = ConnectionManager()
    await bus.connect(websocket)
    await bus.broadcast("workspace:execution:log", {"action_id": "...", "status": "..."})
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from fastapi import WebSocket

logger = logging.getLogger(__name__)

VALID_CHANNELS = frozenset({
    "mediator:prompt:stream",
    "proxima:response:stream",
    "workspace:execution:log",
    "workspace:diff:stream",
    "mediator:summary:final",
})


class ConnectionManager:
    """Manages WebSocket connections and channel-based broadcasting."""

    def __init__(self):
        # {channel: set[WebSocket]}
        self._channels: dict[str, set[WebSocket]] = {ch: set() for ch in VALID_CHANNELS}
        self._lock = asyncio.Lock()

    async def connect(self, websocket: WebSocket, channel: str = "workspace:execution:log"):
        """Accept a new WebSocket connection and subscribe it to a channel."""
        if channel not in VALID_CHANNELS:
            channel = "workspace:execution:log"
        await websocket.accept()
        async with self._lock:
            self._channels[channel].add(websocket)
        logger.info("WebSocket connected on channel=%s", channel)

    async def disconnect(self, websocket: WebSocket, channel: str | None = None):
        """Remove a WebSocket from one or all channels."""
        async with self._lock:
            if channel:
                self._channels.get(channel, set()).discard(websocket)
            else:
                for ch_set in self._channels.values():
                    ch_set.discard(websocket)

    async def broadcast(self, channel: str, payload: dict):
        """Send a JSON message to all subscribers of *channel*."""
        if channel not in VALID_CHANNELS:
            logger.warning("Unknown channel: %s", channel)
            return
        message = json.dumps({"channel": channel, "payload": payload})
        async with self._lock:
            dead: list[WebSocket] = []
            for ws in list(self._channels[channel]):
                try:
                    await ws.send_text(message)
                except Exception:
                    dead.append(ws)
            for ws in dead:
                self._channels[channel].discard(ws)

    async def broadcast_channel_token(self, channel: str, session_id: str, token: str):
        """Convenience: broadcast a single text token on a stream channel."""
        await self.broadcast(channel, {"session_id": session_id, "token": token})

    @property
    def stats(self) -> dict[str, int]:
        return {ch: len(ws_set) for ch, ws_set in self._channels.items()}
