# Proxima Agent 2.0 — Project Analysis

*Generated: 2026-06-07 21:21*

**Total Python backend files:** 11
**Total TypeScript files:** 1
**Total lines of code:** 1488

## Project Structure

```
C:\Trading\Agent2.0\
├── pyproject.toml              # Python project config + pytest settings
├── backend/
│   ├── __init__.py             # Package marker
│   ├── requirements.txt        # Python dependencies
│   ├── server.py               # FastAPI orchestrator (main entry point)
│   ├── mediator_client.py      # Async httpx client for local LLM
│   ├── checkpoint_store.py     # Two-tier hot/cold checkpoint storage
│   ├── stream_parser.py        # Incremental JSON action parser
│   ├── websocket_bus.py        # Pub-sub WebSocket connection manager
│   ├── worker_pool.py          # ProcessPoolExecutor parallel worker
│   ├── rollback_engine.py      # KEEP/REVERT selective rollback
│   ├── launcher.py             # Programmatic stack launcher
│   └── tests/
│       ├── __init__.py
│       ├── test_contracts.py         # 9 tests
│       ├── test_checkpoint_store.py  # 8 tests
│       ├── test_stream_parser.py     # 10 tests
│       ├── test_rollback_engine.py   # 6 tests
│       └── test_websocket_bus.py     # 9 tests
├── shared/
│   ├── __init__.py             # Package marker
│   ├── contracts.py            # Pydantic models (ActionElement, ExecutionManifest, etc.)
│   └── protocol.ts             # WebSocket binary frame protocol (TypeScript)
└── run_analysis.py             # One-shot analysis task runner
```


## Module Analysis



### `shared/__init__.py` (2 lines)

**Purpose:** No docstring

**Imports:**
  - *(none)*

**Key definitions:**
  - *(none)*


### `shared/contracts.py` (132 lines)

**Purpose:** Proxima Agent 2.0 — Pydantic Contracts & Shared Types

**Imports:**
  - `from __future__ import annotations`
  - `from enum import Enum`
  - `from typing import Literal, Optional`
  - `from pydantic import BaseModel, Field, model_validator`

**Key definitions:**
  - `class ActionType(...)`
  - `class Phase(...)`
  - `class ActionState(...)`
  - `class ActionElement(...)`
  - `def _check_required_fields(...)`
  - `class ExecutionManifest(...)`
  - `class WsEvent(...)`
  - `class MediatorRequest(...)`
  - `class MediatorResponse(...)`
  - `class FeedbackAction(...)`
  - `class ExecutionFeedback(...)`
  - `class SessionSummary(...)`


### `shared/protocol.ts` (112 lines)

**Purpose:** No docstring

**Imports:**
  - *(none)*

**Key definitions:**
  - *(none)*


### `backend/__init__.py` (2 lines)

**Purpose:** No docstring

**Imports:**
  - *(none)*

**Key definitions:**
  - *(none)*


### `backend/server.py` (425 lines)

**Purpose:** Python Orchestrator (backend/server.py)

**Imports:**
  - `from __future__ import annotations`
  - `import asyncio`
  - `import logging`
  - `import time`
  - `import uuid`
  - `from contextlib import asynccontextmanager`
  - `from typing import AsyncIterator`
  - `import httpx`
  - `from fastapi import FastAPI, WebSocket, WebSocketDisconnect`
  - `from fastapi.responses import JSONResponse`
  - *... and 14 more*

**Key definitions:**
  - *(none)*


### `backend/mediator_client.py` (101 lines)

**Purpose:** Mediator Service Client (backend/mediator_client.py)

**Imports:**
  - `from __future__ import annotations`
  - `import json`
  - `from typing import AsyncIterator`
  - `import httpx`

**Key definitions:**
  - `class MediatorClient:(...)`
  - `def __init__(...)`
  - `def model(...)`


### `backend/checkpoint_store.py` (157 lines)

**Purpose:** Cross-Platform Checkpoint Store (backend/checkpoint_store.py)

**Imports:**
  - `from __future__ import annotations`
  - `import sqlite3`
  - `import tempfile`
  - `import threading`
  - `import time`
  - `import uuid`
  - `from pathlib import Path`
  - `from typing import Optional`

**Key definitions:**
  - `class CheckpointStore:(...)`
  - `def __init__(...)`
  - `def snapshot(...)`
  - `def restore(...)`
  - `def get(...)`
  - `def flush(...)`
  - `def close(...)`
  - `def _evict_if_needed(...)`
  - `def hot_size_bytes(...)`
  - `def hot_entries(...)`


### `backend/stream_parser.py` (102 lines)

**Purpose:** Speculative Streaming Manifest Parser (backend/stream_parser.py)

**Imports:**
  - `from the LLM's incremental text output.`
  - `from __future__ import annotations`
  - `import json`
  - `from typing import AsyncIterator`
  - `from shared.contracts import ActionElement`

**Key definitions:**
  - `def _parse_content_chunk(...)`


### `backend/websocket_bus.py` (87 lines)

**Purpose:** WebSocket Event Bus (backend/websocket_bus.py)

**Imports:**
  - `from __future__ import annotations`
  - `import asyncio`
  - `import json`
  - `import logging`
  - `from typing import Any`
  - `from fastapi import WebSocket`

**Key definitions:**
  - `class ConnectionManager:(...)`
  - `def __init__(...)`
  - `def stats(...)`


### `backend/worker_pool.py` (138 lines)

**Purpose:** Parallel Worker Pool (backend/worker_pool.py)

**Imports:**
  - `from __future__ import annotations`
  - `import json`
  - `import os`
  - `import subprocess`
  - `from concurrent.futures import ProcessPoolExecutor, Future, as_completed`
  - `from typing import Optional`
  - `from shared.contracts import ActionElement, ActionState`

**Key definitions:**
  - `def _execute_in_child(...)`
  - `class WorkerPool:(...)`
  - `def __init__(...)`
  - `def submit(...)`
  - `def submit_batch(...)`
  - `def gather(...)`
  - `def map_results_to_actions(...)`
  - `def shutdown(...)`


### `backend/rollback_engine.py` (86 lines)

**Purpose:** Selective Rollback Engine (backend/rollback_engine.py)

**Imports:**
  - `from __future__ import annotations`
  - `from pathlib import Path`
  - `from typing import TYPE_CHECKING, Any`
  - `from shared.contracts import ActionElement, ActionState, ActionType`
  - `from backend.checkpoint_store import CheckpointStore`

**Key definitions:**
  - `def rollback(...)`


### `backend/launcher.py` (135 lines)

**Purpose:** Proxima Agent 2.0 Launcher (backend/launcher.py)

**Imports:**
  - `from __future__ import annotations`
  - `import asyncio`
  - `import logging`
  - `import os`
  - `import subprocess`
  - `import sys`
  - `import time`
  - `import uvicorn`
  - `import socket`
  - `import httpx`
  - *... and 1 more*

**Key definitions:**
  - `def _check_port(...)`
  - `def launch(...)`



## Port Architecture


| Port | Service | Protocol | Endpoints |
|:----:|---------|----------|-----------|
| 8080 | Python Orchestrator (FastAPI) | HTTP + WS | `GET /api/health`, `POST /api/task/submit`, `GET /api/sessions/{id}`, `WS /ws/stream` |
| 8081 | Local LLM Mediator (Qwen 2.5 Coder) | HTTP REST (SSE) | `GET /v1/models`, `POST /v1/chat/completions` |
| 3210 | Proxima API Gate | HTTP Bridge | Planned (port remap) |
| 3000 | Next.js Frontend | HTTP | Browser dashboard (planned) |



## Working Status


### ✅ Implemented & Working
- **FastAPI orchestrator** (`server.py`) — all HTTP routes respond, WebSocket bus operational
- **Pydantic contracts** (`contracts.py`) — all models validated, JSON schema generated
- **Checkpoint store** (`checkpoint_store.py`) — two-tier hot+cold, thread-safe, LRU eviction at 256MB
- **Mediator client** (`mediator_client.py`) — auto-discovers model name, streams tokens via SSE
- **Stream parser** (`stream_parser.py`) — incremental JSON parsing, handles fragmented input, embedded quotes
- **WebSocket bus** (`websocket_bus.py`) — 5 channels, dead-connection cleanup, pub-sub broadcasting
- **Worker pool** (`worker_pool.py`) — ProcessPoolExecutor with spawn-compatible serialization
- **Rollback engine** (`rollback_engine.py`) — KEEP/REVERT decision tree, NEW_FILE_SENTINEL cleanup
- **Launcher** (`launcher.py`) — programmatic stack boot with health wait
- **All 44 unit tests pass** — 1.75s runtime
- **All 7 integration tests pass** — live server health, task submit, session tracking, 404 handling

### 🟡 Partial / Needs Work
- **Server may fail to start** if port 8080 is in TIME_WAIT; needs retry logic
- **Context enrichment** (Phase 1 repo scan) is marked TODO in `server.py`
- **Parallel execution** by `parallel_group_id` is not yet wired in the server's `_execute_actions`

### ❌ Missing / Not Yet Implemented
- **Healing loop** (Phase 9) — `healing_loop.py` not created yet
- **MCP client** (Phase 7) — `mcp_client.py` not created yet
- **E2E integration test** (Phase 8) — `tests/integration_e2e/` not created
- **Next.js frontend** — the Vite app exists but the 5-panel WS dashboard is not built
- **Tauri removal** — `src-tauri/` still exists, `start-servers.mjs` still present
- **Documentation** — README still references old architecture



## Recommendations


1. **Add port retry logic** to `launcher.py` — handle TIME_WAIT by trying alternative ports
2. **Implement Phase 1 context enrichment** — repo scanner that reads relevant files before submitting to the LLM
3. **Wire `parallel_group_id`** — connect the WorkerPool to the action execution loop for true parallelism
4. **Build the healing loop** — wire `executor.py`'s `retry_ctx` to the orchestrator's failure path
5. **Create the MCP client** — async wrapper for `graphify-mcp.py` to validate final workspace state
6. **Scaffold Next.js frontend** — 5-panel WS dashboard with virtualized diff view
7. **Remove legacy Tauri/Vite** — clean up `src-tauri/`, `start-servers.mjs`, purge tauri from package.json
8. **Add end-to-end test** — submit prompt → execute → verify → rollback → retry lifecycle
9. **Add graceful degradation** — when LLM Mediator is unreachable, serve cached/stub responses
10. **Add request timeouts** — the 120s default timeout in MediatorClient may be too long for CPU-bound models

