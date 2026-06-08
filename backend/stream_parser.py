"""
Speculative Streaming Manifest Parser (backend/stream_parser.py)

Incremental JSON array parser using ijson.
Yields ActionElement objects as soon as each one is fully parseable
from the LLM's incremental text output.

Usage:
    async for action in stream_actions(async_text_iterator()):
        print(action.action_id, action.action_type)
"""

from __future__ import annotations

import json
from typing import AsyncIterator

from shared.contracts import ActionElement


def _parse_content_chunk(buffer: str) -> list[ActionElement]:
    """
    Attempt to extract complete ActionElement objects from a JSON buffer.

    This hand-rolled parser handles the common case where the LLM emits
    a JSON array of actions incrementally.  It uses a simple state
    machine rather than ijson to avoid the async iterator complexity
    while remaining safe on partial strings.

    Yields:
        Complete ActionElement objects found in *buffer*.
    """
    results: list[ActionElement] = []
    decoder = json.JSONDecoder()
    idx = 0

    while idx < len(buffer):
        # Skip whitespace
        while idx < len(buffer) and buffer[idx] in " \t\n\r":
            idx += 1
        if idx >= len(buffer):
            break

        # We only care about object literals inside the array
        if buffer[idx] == "{":
            try:
                obj, end = decoder.raw_decode(buffer, idx)
                results.append(ActionElement.model_validate(obj))
                idx = end
            except (json.JSONDecodeError, Exception):
                # Not enough data yet
                break
        elif buffer[idx] in "[] ,":
            idx += 1
        else:
            # Unexpected character; skip
            idx += 1

    return results


async def stream_actions(
    token_stream: AsyncIterator[str],
) -> AsyncIterator[ActionElement]:
    """
    Yield ActionElement objects incrementally from a stream of text tokens.

    Args:
        token_stream: An async iterator yielding text fragments (tokens).

    Yields:
        ActionElement instances as they become fully parseable.
    """
    buffer = ""
    processed_to = 0

    async for token in token_stream:
        buffer += token

        # Only scan the new portion plus a small overlap
        scan_start = max(0, processed_to - 1)
        chunk = buffer[scan_start:]

        try:
            actions = _parse_content_chunk(chunk)
        except Exception:
            continue

        if actions:
            # Calculate how much of the buffer was consumed
            last_action_json = actions[-1].model_dump_json()
            # Find where this action ends in the buffer
            try:
                consumed_end = buffer.rindex(last_action_json) + len(last_action_json)
            except ValueError:
                consumed_end = len(buffer)

            processed_to = max(processed_to, consumed_end)

            for action in actions:
                yield action
