"""
Proxima API Gate Client (backend/proxima_client.py)

Async client for the Proxima Desktop app on port 3210.
Proxima is the high-context cloud brain — it routes to ChatGPT, Claude,
Gemini, or Perplexity for deep structural reasoning.

Uses Proxima's WebSocket streaming endpoint (ws://localhost:3210/ws):
    ws.send(JSON.stringify({ action: "ask", message: "...", systemPrompt: "..." }))
    ← receives streaming text tokens as JSON messages

Usage:
    client = ProximaClient()
    async for chunk in client.chat_stream(prompt="..."):
        print(chunk, end="", flush=True)
"""

from __future__ import annotations

import asyncio
import json
from typing import AsyncIterator

import websockets


class ProximaClient:
    """Async WebSocket client for Proxima Desktop (port 3210)."""

    # Proxima provider routing — appended to system prompt
    PROVIDER_HINTS = {
        "auto": "Automatically select the best provider for this task.",
        "chatgpt": "Route to ChatGPT (OpenAI) for this request.",
        "claude": "Route to Claude (Anthropic) for this request.",
        "gemini": "Route to Gemini (Google) for this request.",
        "perplexity": "Route to Perplexity for this request.",
    }

    def __init__(
        self,
        base_url: str = "ws://127.0.0.1:3210",
        http_url: str = "http://127.0.0.1:3210",
        timeout: float = 180.0,
        default_provider: str = "auto",
    ):
        self.ws_url = base_url.rstrip("/") + "/ws"
        self.http_url = http_url.rstrip("/")
        self.default_provider = default_provider
        self._timeout = timeout

    async def health(self) -> bool:
        """Check if Proxima Desktop is reachable via HTTP."""
        try:
            import httpx
            async with httpx.AsyncClient(timeout=5.0) as client:
                r = await client.get(f"{self.http_url}/v1/models")
                return r.status_code == 200
        except Exception:
            return False

    async def chat_stream(
        self,
        prompt: str,
        context_bundle: str | None = None,
        system_prompt: str | None = None,
        provider: str | None = None,
    ) -> AsyncIterator[str]:
        """
        Stream a strategy essay from Proxima via WebSocket.

        Args:
            prompt: The user's request.
            context_bundle: Optional repo context (file contents, structure).
            system_prompt: Override the default Proxima system prompt.
            provider: One of "auto", "chatgpt", "claude", "gemini", "perplexity".

        Yields:
            Text tokens from Proxima's streaming response.
        """
        chosen_provider = provider or self.default_provider
        provider_hint = self.PROVIDER_HINTS.get(chosen_provider, "")

        sys_prompt = system_prompt or _DEFAULT_PROXIMA_SYSTEM_PROMPT
        if provider_hint:
            sys_prompt += f"\n\nProvider routing: {provider_hint}"

        if context_bundle:
            sys_prompt += f"\n\nRepository context:\n{context_bundle}"

        ws_payload = {
            "action": "ask",
            "message": prompt,
            "systemPrompt": sys_prompt,
        }

        try:
            async with websockets.connect(self.ws_url, ping_interval=None) as ws:
                await ws.send(json.dumps(ws_payload))

                async for raw in ws:
                    if not raw or not raw.strip():
                        continue

                    # Parse JSON message from Proxima
                    try:
                        msg = json.loads(raw)
                    except json.JSONDecodeError:
                        # Not JSON — skip
                        continue

                    # Proxima sends: {"type":"response", "content":"..."}
                    # or:       {"type":"status", "status":"processing", ...}
                    msg_type = msg.get("type") if isinstance(msg, dict) else None

                    if msg_type == "response":
                        content = msg.get("content", "")
                        if content:
                            yield content
                        break  # response complete
                    elif msg_type == "connected":
                        # Connection confirmed, continue listening for stream
                        continue
                    elif msg_type == "status":
                        # Status update (processing, etc.) — continue
                        continue
                    else:
                        # Unknown message type — skip
                        continue
        except websockets.exceptions.ConnectionClosed:
            return

    async def close(self):
        pass  # websockets handles its own connection lifecycle


# ─── Default System Prompt for Proxima ─────────────────────────────────────

_DEFAULT_PROXIMA_SYSTEM_PROMPT = """\
You are Proxima, the high-context cloud brain for an autonomous coding agent.

Your role:
- Analyze the user's request deeply using the full context provided.
- Produce a clear, detailed TEXT STRATEGY ESSAY (not JSON, not code blocks).
- Your essay should explain WHAT needs to be done, WHY, and HOW at a high level.
- Be specific about file paths, function names, and architectural decisions.
- Think step by step. Consider edge cases, dependencies, and test implications.

Output format:
- Write in natural language paragraphs.
- Use bullet points for lists of actions.
- Include specific file paths like `src/signals/jpy.py`.
- Reference specific functions, classes, and design patterns.

The Local LLM Mediator will read your essay and compile it into
structured JSON actions for execution. Be clear enough that it can
translate your instructions into precise file writes and commands.

You have access to the full repository context. Use it.
"""