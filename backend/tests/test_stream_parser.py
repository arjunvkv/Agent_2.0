"""
Tests for backend/stream_parser.py

Covers:
  - Valid complete JSON array
  - Incremental (fragmented) token input
  - Empty input
  - Partial trailing object
  - Unescaped strings in content fields
"""

import pytest

from backend.stream_parser import _parse_content_chunk, stream_actions
from shared.contracts import ActionElement


class TestParseContentChunk:
    def test_empty_input(self):
        assert _parse_content_chunk("") == []

    def test_single_action(self):
        chunk = '{"action_id": "a1", "action": "write", "path": "f.py", "content": "x"}'
        results = _parse_content_chunk(chunk)
        assert len(results) == 1
        assert results[0].action_id == "a1"

    def test_multiple_actions(self):
        chunk = (
            '{"action_id": "a1", "action": "write", "path": "a.py", "content": "x"}'
            ','
            '{"action_id": "a2", "action": "bash", "command": "ls"}'
        )
        results = _parse_content_chunk(chunk)
        assert len(results) == 2
        assert results[0].action_id == "a1"
        assert results[1].action_id == "a2"

    def test_truncated_object(self):
        """Partial JSON should not yield incomplete objects."""
        chunk = '{"action_id": "a1", "action": "write"'
        results = _parse_content_chunk(chunk)
        assert len(results) == 0  # not parseable yet

    def test_with_surrounding_array_brackets(self):
        chunk = '[{"action_id": "a1", "action": "write", "path": "f.py", "content": "x"}]'
        results = _parse_content_chunk(chunk)
        assert len(results) == 1

    def test_content_with_quotes(self):
        """Content field with embedded quotes should not break parser."""
        chunk = (
            '{"action_id": "a1", "action": "write", '
            '"path": "f.py", "content": "print(\'hello\')"}'
        )
        results = _parse_content_chunk(chunk)
        assert len(results) == 1
        assert "hello" in results[0].content


class TestStreamActions:
    @pytest.mark.asyncio
    async def test_stream_single_token(self):
        """Full JSON in one token."""
        async def tokens():
            yield '[{"action_id": "a1", "action": "write", "path": "f.py", "content": "x"}]'

        results = [a async for a in stream_actions(tokens())]
        assert len(results) == 1
        assert results[0].action_id == "a1"

    @pytest.mark.asyncio
    async def test_stream_fragmented(self):
        """JSON arriving character by character."""
        full = '[{"action_id": "a1", "action": "write", "path": "f.py", "content": "x"}]'

        async def char_tokens():
            for ch in full:
                yield ch

        results = [a async for a in stream_actions(char_tokens())]
        assert len(results) == 1
        assert results[0].action_id == "a1"

    @pytest.mark.asyncio
    async def test_stream_multiple_actions(self):
        async def tokens():
            yield (
                '{"action_id": "a1", "action": "write", "path": "a.py", "content": "x"}'
                '{"action_id": "a2", "action": "bash", "command": "ls"}'
            )

        results = [a async for a in stream_actions(tokens())]
        assert len(results) == 2

    @pytest.mark.asyncio
    async def test_stream_empty(self):
        async def tokens():
            yield ""

        results = [a async for a in stream_actions(tokens())]
        assert len(results) == 0

    @pytest.mark.asyncio
    async def test_stream_partial_then_complete(self):
        async def tokens():
            yield '{"action_id": "a1", "action": "write"'
            yield ', "path": "f.py", "content": "x"}'

        results = [a async for a in stream_actions(tokens())]
        assert len(results) == 1
        assert results[0].action_id == "a1"
