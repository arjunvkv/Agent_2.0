"""
Tests for backend/websocket_bus.py

Covers:
  - Connection lifecycle (connect / disconnect)
  - Broadcast to subscribers
  - Unknown channel warning
  - Dead connection cleanup
  - Broadcast token convenience method
"""

import pytest
from unittest.mock import AsyncMock, MagicMock, patch

from backend.websocket_bus import ConnectionManager, VALID_CHANNELS


@pytest.fixture
def bus():
    return ConnectionManager()


@pytest.mark.asyncio
async def test_connect_and_disconnect(bus):
    ws = AsyncMock()
    await bus.connect(ws, channel="workspace:execution:log")
    assert ws in bus._channels["workspace:execution:log"]
    assert ws.accept.called

    await bus.disconnect(ws)
    assert ws not in bus._channels["workspace:execution:log"]


@pytest.mark.asyncio
async def test_broadcast_reaches_subscriber(bus):
    ws = AsyncMock()
    await bus.connect(ws, channel="workspace:execution:log")
    await bus.broadcast("workspace:execution:log", {"msg": "hello"})
    ws.send_text.assert_called_once()
    call_arg = ws.send_text.call_args[0][0]
    assert "hello" in call_arg


@pytest.mark.asyncio
async def test_broadcast_skips_unknown_channel(bus):
    """Broadcasting on an unknown channel should not crash."""
    await bus.broadcast("nonexistent:channel", {"x": 1})
    # No assertions needed — just shouldn't raise


@pytest.mark.asyncio
async def test_disconnect_removes_from_specific_channel(bus):
    ws = AsyncMock()
    await bus.connect(ws, channel="mediator:prompt:stream")
    await bus.disconnect(ws, channel="mediator:prompt:stream")
    assert ws not in bus._channels["mediator:prompt:stream"]


@pytest.mark.asyncio
async def test_disconnect_removes_from_all_channels(bus):
    ws = AsyncMock()
    await bus.connect(ws, channel="proxima:response:stream")
    await bus.disconnect(ws)  # no channel specified = all
    for ch_set in bus._channels.values():
        assert ws not in ch_set


@pytest.mark.asyncio
async def test_dead_connection_cleanup(bus):
    """A WebSocket that raises on send_text should be removed."""
    ws = AsyncMock()
    ws.send_text = MagicMock(side_effect=Exception("gone"))
    await bus.connect(ws, channel="workspace:execution:log")
    await bus.broadcast("workspace:execution:log", {"x": 1})
    assert ws not in bus._channels["workspace:execution:log"]


@pytest.mark.asyncio
async def test_broadcast_channel_token(bus):
    ws = AsyncMock()
    await bus.connect(ws, channel="mediator:prompt:stream")
    await bus.broadcast_channel_token("mediator:prompt:stream", "sess_1", "hello")
    ws.send_text.assert_called_once()
    call_arg = ws.send_text.call_args[0][0]
    assert "sess_1" in call_arg
    assert "hello" in call_arg


class TestStats:
    def test_stats_after_connections(self):
        bus = ConnectionManager()
        assert sum(bus.stats.values()) == 0
        # stats should show 0 across all channels
        for ch in VALID_CHANNELS:
            assert bus.stats[ch] == 0
