"""
Mediator Service Client (backend/mediator_client.py)

Thin async httpx client that talks to the Local LLM Mediator
(Qwen 2.5 Coder) on port 8081 via the OpenAI-compatible REST API.

Usage:
    client = MediatorClient(base_url="http://127.0.0.1:8081")
    async for token in client.chat_stream(session_id="...", prompt="..."):
        print(token)
"""

from __future__ import annotations

import json
from typing import AsyncIterator

import httpx


class MediatorClient:
    """Async client for the Local LLM Mediator (port 8081)."""

    def __init__(
        self,
        base_url: str = "http://127.0.0.1:8081",
        model: str | None = None,
        timeout: float = 120.0,
    ):
        self.base_url = base_url.rstrip("/")
        self._model_override = model
        self._discovered_model: str | None = None
        self._client = httpx.AsyncClient(timeout=httpx.Timeout(timeout))

    @property
    def model(self) -> str:
        return self._discovered_model or self._model_override or "local-coder"

    async def health(self) -> bool:
        """Check if the mediator is alive and discover the model name."""
        try:
            r = await self._client.get(f"{self.base_url}/v1/models")
            if r.status_code == 200:
                data = r.json()
                models = data.get("data", [])
                if models and not self._model_override:
                    # Use the first available model ID
                    model_id = models[0].get("id", "")
                    if model_id:
                        self._discovered_model = model_id
                return True
            return False
        except httpx.RequestError:
            return False

    async def chat_stream(
        self,
        session_id: str,
        prompt: str,
        system_prompt: str | None = None,
    ) -> AsyncIterator[str]:
        """
        Stream tokens from the mediator via SSE.

        Yields individual text tokens as they arrive.
        """
        messages = []
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})
        messages.append({"role": "user", "content": prompt})

        payload = {
            "model": self.model,
            "messages": messages,
            "stream": True,
        }

        async with self._client.stream(
            "POST",
            f"{self.base_url}/v1/chat/completions",
            json=payload,
        ) as response:
            response.raise_for_status()
            async for line in response.aiter_lines():
                if not line.startswith("data: "):
                    continue
                data_str = line[len("data: "):].strip()
                if data_str == "[DONE]":
                    break
                try:
                    chunk = json.loads(data_str)
                except json.JSONDecodeError:
                    continue
                delta = chunk.get("choices", [{}])[0].get("delta", {})
                token = delta.get("content", "")
                if token:
                    yield token

    async def close(self):
        await self._client.aclose()
