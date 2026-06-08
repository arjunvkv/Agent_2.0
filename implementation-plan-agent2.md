# Technical Implementation Blueprint: Proxima Agent 2.0 Platform
**Target Repository Path:** `C:\Trading\Agent2.0\`  
**Host Environment Constraints:** Windows 11 / x64 / Python 3.12 / Node.js (build-time only)  
**Date of Document Issuance:** June 7, 2026 (revised after backend pivot)  
**Backend Stack:** **Python (FastAPI + asyncio + uvicorn)**. No Node.js in the runtime path.  
**Frontend Stack:** Next.js 14 (App Router) — browser-rendered, language-agnostic from the backend's perspective.

> **Pivot note:** Earlier drafts of this plan specified a Node.js orchestrator. The user decided (Jun 7 2026) to use Python for the backend. This revision reflects that decision. The Python components already in the codebase (`proxima-semantic-core.py`, `executor.py`, `checkpoint.py`, `start-llm-server.py`, `graphify-mcp.py`) are the foundation; the work below is the **glue + the missing pieces**, not a from-scratch rewrite.

---

## 1. Goals & Non-Goals

### Goals
* **Python Orchestrator:** A single FastAPI process that wires the existing Python components (`executor.py`, `checkpoint.py`, `proxima-semantic-core.py`, `graphify-mcp.py`) behind HTTP + WebSocket endpoints.
* **Incremental Manifest Processing:** A streaming JSON parser (using `ijson` or hand-rolled) that yields action objects as the LLM emits them, so the first action can execute while the rest is still being generated.
* **Safe Parallel Execution:** Use `concurrent.futures.ProcessPoolExecutor` (NOT asyncio + threads) to run `parallel_group_id` actions truly in parallel across CPU cores.
* **Atomic Selective Rollback:** A two-tier checkpoint store (in-memory `dict` + disk `sqlite3`/`shelve` fallback) feeding a KEEP/REVERT decision tree.
* **Closed Self-Healing Engine Loop:** Reuse the existing `retry_ctx` in `executor.py`; wire it to the orchestrator's failure path.
* **Cross-Platform:** No Linux-only paths (no `/dev/shm`, no `SIGTERM`); use `pathlib` and `psutil` everywhere.

### Non-Goals
* **Node.js Runtime:** Node is no longer in the runtime path. The legacy `start-servers.mjs` is replaced by a Python `backend/launcher.py`.
* **Cloud Deployment:** Single-machine local network only.
* **Multi-User Auth:** Single-user, no role system.
* **Mobile UI:** Desktop browser only.

---

## 2. Assumptions
* The system has persistent access to a local LLM completions endpoint on port `8081` driven by Qwen 2.5 Coder. `[verify-against-gap-analysis]`
* The Python components in `C:\Users\arjun\.config\opencode\` are importable / reusable (the gap analysis confirms they exist and run). `[inferred]`
* The `proxima-semantic-core.py` proxy either already runs on a non-conflicting port or can be remapped to 3210. `[user-input]`
* The user has authority to delete `src-tauri/` and the Vite frontend. `[user-input]`

---

## 3. Build Sequence

### Phase 0: Repo Skeleton & Contracts (Python typing)
* **Est. Complexity:** S (6 Hours)
* **Scope:** Define Pydantic models for the manifest schema in `shared/contracts.py`; map port allocations; install Python dependencies.
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\shared\contracts.py` (new — Pydantic models)
    * `C:\Trading\Agent2.0\backend\requirements.txt` (new — `fastapi`, `uvicorn[standard]`, `websockets`, `ijson`, `pydantic`, `httpx`, `psutil`, `pytest`, `pytest-asyncio`)
* **Key Contracts:**
    * Port 8080: Python Orchestrator
    * Port 8081: Local LLM Mediator
    * Port 3210: Proxima API Gate (after remap)
    * Port 3000: Next.js Frontend
* **Verification Gate:** `python -c "from shared.contracts import ExecutionManifest; ExecutionManifest.model_json_schema()"`.
* **Risks:** Schema drift if Proxima response format changes.

### Phase 1: Mediator Service Activation (verify existing)
* **Est. Complexity:** S (6 Hours)
* **Scope:** Verify `start-llm-server.py` is alive and responding. Build a thin `httpx` async client in `backend/mediator_client.py`.
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\backend\mediator_client.py` (new)
* **Key Contracts:** `POST http://127.0.0.1:8081/v1/chat/completions` with `{"model": "local-coder", ...}`. Streaming via SSE.
* **Verification Gate:** `curl http://127.0.0.1:8081/v1/models` returns the model list.
* **Risks:** CPU-only inference may be slow; consider CUDA detection.

### Phase 2: Cross-Platform Checkpoint Store
* **Est. Complexity:** M (14 Hours)
* **Scope:** Build `backend/checkpoint_store.py` as a two-tier cache: in-memory `dict` (hot) + `sqlite3` in `tempfile.gettempdir()` (cold). Wrap the existing `checkpoint.py` (don't rewrite it — it works) by adding a memory tier in front of it.
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\backend\checkpoint_store.py` (new — wrapper)
* **Key Contracts:** `snapshot(path) -> token`, `restore(token) -> None`, `flush() -> None` (called on global test pass).
* **Verification Gate:** `pytest backend/tests/test_checkpoint_store.py` with concurrent snapshot/restore stress.
* **Risks:** In-memory tier must cap to avoid OOM. Use a TTL + size cap (e.g., 256MB).

### Phase 3: Python Orchestrator (FastAPI)
* **Est. Complexity:** L (22 Hours)
* **Scope:** Build `backend/server.py` as the central async process. Routes:
    * `POST /api/task/submit` — accepts user prompt, kicks off the 5-phase lifecycle
    * `GET /api/health` — readiness/liveness
    * `WebSocket /ws/stream` — emits 5 channels
    * `GET /api/sessions/{id}` — session history
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\backend\server.py` (new — main app)
    * `C:\Trading\Agent2.0\backend\__init__.py` (new)
    * `C:\Trading\Agent2.0\backend\launcher.py` (new — replaces `start-servers.mjs`; uses `uvicorn` programmatically)
* **Key Contracts:** All HTTP routes return JSON; all WS frames are `{channel, payload}` envelopes.
* **Verification Gate:** `curl http://127.0.0.1:8080/api/health` returns 200.
* **Risks:** FastAPI lifespan startup/shutdown must clean child processes via `psutil` on Windows.

### Phase 4: WebSocket Bus + Streaming Parser
* **Est. Complexity:** L (28 Hours)
* **Scope:**
    * `backend/websocket_bus.py` — pub-sub on top of FastAPI's `ConnectionManager`. Channels: `mediator:prompt:stream`, `proxima:response:stream`, `workspace:execution:log`, `workspace:diff:stream`, `mediator:summary:final`.
    * `backend/stream_parser.py` — incremental JSON array parser using `ijson`. Yields action objects as they complete.
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\backend\websocket_bus.py` (new)
    * `C:\Trading\Agent2.0\backend\stream_parser.py` (new)
* **Verification Gate:** Feed a fragmented JSON array, assert objects are yielded in order with no leakage.
* **Risks:** Partial strings in `content` fields with unescaped quotes. Add a string-state machine.

### Phase 5: Parallel Worker Pool + Rollback Engine
* **Est. Complexity:** M (18 Hours)
* **Scope:**
    * `backend/worker_pool.py` — `concurrent.futures.ProcessPoolExecutor` with concurrency = `os.cpu_count()`. Honors `parallel_group_id` for true parallelism.
    * `backend/rollback_engine.py` — KEEP/REVERT decision tree. State tag for each action: `VERIFIED` | `FAILED` | `UNVERIFIED` | `PENDING`. Reverse-iterate the action history and restore from checkpoint store.
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\backend\worker_pool.py` (new)
    * `C:\Trading\Agent2.0\backend\rollback_engine.py` (new)
* **Key Contracts:** `worker.submit(action) -> Future[Result]`. `rollback.run(history, checkpoint_store) -> {reverted, retained}`.
* **Verification Gate:** Synthetic test: 5 writes, 1 fails, assert 4 retained + 1 reverted.
* **Risks:** On Windows, `multiprocessing` uses spawn (not fork); child processes don't share globals. Pass config explicitly.

### Phase 6: Next.js Real-Time Frontend
* **Est. Complexity:** L (35 Hours)
* **Scope:** Wipe Vite, scaffold Next.js 14 App Router project. Five panels (left, center, center-bottom, right, completion-modal). Each subscribes to one WS channel. Use `socket.io-client` (or native `WebSocket`).
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\frontend\package.json` (rewrite)
    * `C:\Trading\Agent2.0\frontend\app\layout.tsx` (new)
    * `C:\Trading\Agent2.0\frontend\app\page.tsx` (new — 5-panel grid)
    * `C:\Trading\Agent2.0\frontend\components\ConversationMonitor.tsx` (new)
    * `C:\Trading\Agent2.0\frontend\components\BrainOutputMonitor.tsx` (new)
    * `C:\Trading\Agent2.0\frontend\components\ActiveCodeDiff.tsx` (new)
    * `C:\Trading\Agent2.0\frontend\components\SystemRuntimeConsole.tsx` (new)
    * `C:\Trading\Agent2.0\frontend\components\CompletionModal.tsx` (new)
* **Verification Gate:** `http://127.0.0.1:3000` shows the 5-panel layout with live data.
* **Risks:** Diff rendering at high velocity. Use virtualized list (`react-window`).

### Phase 7: MCP Verification Hook
* **Est. Complexity:** M (10 Hours)
* **Scope:** `backend/mcp_client.py` — async client that wraps the existing `graphify-mcp.py` (which speaks MCP). Call it at the end of the lifecycle to validate the workspace's final state.
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\backend\mcp_client.py` (new)
* **Verification Gate:** `pytest backend/tests/test_mcp_client.py` with a mock graphify server.
* **Risks:** graphify-mcp.py is heavy on large repos. Run on a background thread with timeout.

### Phase 8: End-to-End Integration Test
* **Est. Complexity:** M (12 Hours)
* **Scope:** `tests/integration_e2e/test_full_lifecycle.py` using `pytest` + `pytest-asyncio`. Test: submit a prompt → orchestrator calls Proxima → Mediator compiles → workers execute → global test runs → rollback if fail → MCP verifies → summary streams. Use a sample repo (the `agent 2.0 plan.txt` itself is a candidate).
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\tests\integration_e2e\test_full_lifecycle.py` (new)
* **Verification Gate:** `pytest tests/integration_e2e` green.
* **Risks:** Timing flakes on Windows. Use generous timeouts + retries.

### Phase 9: Closed Self-Healing Loop
* **Est. Complexity:** M (20 Hours)
* **Scope:** `backend/healing_loop.py` — wire `executor.py`'s `retry_ctx` to the orchestrator's failure path. On global test fail: rollback, then build a feedback payload, then re-prompt Proxima with the failures + retained-successes list. Cap retries at 3 to prevent infinite loops.
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\backend\healing_loop.py` (new)
* **Verification Gate:** Inject a synthetic bug; assert the loop catches it within 3 iterations.
* **Risks:** Proxima may propose a fix that breaks a previously verified file. Add per-file guard.

### Phase 10: Tauri Removal, Documentation, Handoff
* **Est. Complexity:** S (6 Hours)
* **Scope:** Delete `src-tauri/`, remove Tauri scripts from `package.json`, write `README.md` with the new launch flow (`python backend/launcher.py`).
* **Files to Create/Modify:**
    * `C:\Trading\Agent2.0\README.md` (rewrite)
    * `C:\Trading\Agent2.0\package.json` (purge tauri)
    * DELETE `C:\Trading\Agent2.0\src-tauri\`
    * DELETE `C:\Trading\Agent2.0\start-servers.mjs`
* **Verification Gate:** `python backend/launcher.py` boots the full stack; `http://127.0.0.1:3000` shows the UI; `http://127.0.0.1:8080/api/health` is 200.
* **Risks:** Stray `tauri` references in scripts.

---

## 4. High-Velocity JSON Action Manifest Schema (Pydantic)

```python
# shared/contracts.py
from enum import Enum
from typing import Literal, Optional
from pydantic import BaseModel, Field, model_validator

class ActionType(str, Enum):
    write = "write"
    bash = "bash"
    test = "test"

class Phase(str, Enum):
    runtime = "runtime"
    final = "final"

class ActionState(str, Enum):
    PENDING = "PENDING"
    VERIFIED = "VERIFIED"
    FAILED = "FAILED"
    UNVERIFIED = "UNVERIFIED"

class ActionElement(BaseModel):
    action_id: str
    action: ActionType
    path: Optional[str] = None
    content: Optional[str] = None
    command: Optional[str] = None
    verify: Optional[str] = None
    parallel_group_id: Optional[str] = None
    phase: Optional[Phase] = None
    state: ActionState = ActionState.PENDING  # runtime-tagged

    @model_validator(mode="after")
    def _check_required_fields(self):
        if self.action == ActionType.write and not (self.path and isinstance(self.content, str)):
            raise ValueError("write action requires path and content")
        if self.action in (ActionType.bash, ActionType.test) and not self.command:
            raise ValueError(f"{self.action} action requires command")
        return self

class ExecutionManifest(BaseModel):
    session_id: str
    execution_mode: Literal["ULTRA_FAST_PARALLEL"] = "ULTRA_FAST_PARALLEL"
    actions: list[ActionElement]
```

---

## 5. Port & Protocol Matrix

| Port | Service | Protocol | Health Check | Key Endpoints |
| :--- | :--- | :--- | :--- | :--- |
| **8080** | Python Orchestrator (FastAPI) | HTTP + WS | `GET /api/health` | `POST /api/task/submit`, `WebSocket /ws/stream` |
| **8081** | Local LLM Mediator | HTTP REST (SSE) | `GET /v1/models` | `POST /v1/chat/completions` |
| **3210** | Proxima API Gate (after remap) | HTTP Bridge | socket ping | `POST /v1/chat/completions` |
| **19222** | Agent Hub Core | Raw TCP | socket verify | Direct JSON-RPC to cloud services |
| **3000** | Next.js Frontend | HTTP | browser load | `/` (5-panel dashboard) |

---

## 6. WebSocket Event Channel Reference (5 channels)

| Channel | Direction | Payload | Frequency |
| :--- | :--- | :--- | :--- |
| `mediator:prompt:stream` | Server → Client | `{session_id, token}` | per token from Mediator |
| `proxima:response:stream` | Server → Client | `{session_id, chunk}` | per token from Proxima |
| `workspace:execution:log` | Server → Client | `{action_id, status, message}` | per action lifecycle |
| `workspace:diff:stream` | Server → Client | `{filepath, diff_patch}` | per file mutation |
| `mediator:summary:final` | Server → Client | `{session_id, duration_ms, outcome, mutations}` | once per session |

---

## 7. Next.js UI Panel Allocation

| Panel | Position | Data Feed | Library |
| :--- | :--- | :--- | :--- |
| Conversation Monitor | Left | `mediator:prompt:stream` | monospace, autoscroll |
| Brain Output Monitor | Center | `proxima:response:stream` | markdown renderer |
| Active Code Inspector | Center-bottom | `workspace:diff:stream` | virtualized diff view |
| System Runtime Console | Right | `workspace:execution:log` | color-coded status feed |
| Completion Modal | Overlay | `mediator:summary:final` | dismissable card |

---

## 8. Cross-Platform Checkpoint Storage

```
        ┌────────────────────────────────────────┐
        │        Python Process Memory           │
        │  ┌──────────────────────────────────┐  │
        │  │  In-Memory Dict (Hot Tier)       │  │
        │  │  • {path: bytes}                 │  │
        │  │  • LRU eviction at 256MB         │  │
        │  └──────────────┬───────────────────┘  │
        └─────────────────┼──────────────────────┘
                          │ on cold path or shutdown
                          ▼
        ┌────────────────────────────────────────┐
        │        tempfile.gettempdir()          │
        │  ┌──────────────────────────────────┐  │
        │  │  sqlite3 WAL (Cold Tier)         │  │
        │  │  • persistent across restarts    │  │
        │  │  • flushed on global test pass   │  │
        │  └──────────────────────────────────┘  │
        └────────────────────────────────────────┘
```

**Why not `memfs`?** It's a Node.js library. Python has no equivalent by that name, but `dict` + `sqlite3` is faster and more portable.

---

## 9. Speculative Streaming Manifest Parser

```python
# backend/stream_parser.py
import ijson
import asyncio
from typing import AsyncIterator
from shared.contracts import ActionElement

async def stream_actions(response_stream) -> AsyncIterator[ActionElement]:
    """
    Yields ActionElement objects as soon as each one is fully parseable
    from the LLM's incremental JSON output.
    """
    parser = ijson.parse_async(response_stream)
    current_obj = None
    async for prefix, event, value in parser:
        if prefix == "actions.item" and event == "start_map":
            current_obj = {}
        elif prefix.startswith("actions.item.") and current_obj is not None:
            if event == "string":
                current_obj[prefix.rsplit(".", 1)[1]] = value
            elif event == "number":
                current_obj[prefix.rsplit(".", 1)[1]] = value
        elif prefix == "actions.item" and event == "end_map":
            yield ActionElement.model_validate(current_obj)
            current_obj = None
```

---

## 10. Parallel Worker Pool (ProcessPool, not threads)

```python
# backend/worker_pool.py
import os
from concurrent.futures import ProcessPoolExecutor, Future
from collections import defaultdict
from shared.contracts import ActionElement, ActionState

class WorkerPool:
    def __init__(self, max_workers: int | None = None):
        self.max_workers = max_workers or os.cpu_count()
        self.executor = ProcessPoolExecutor(max_workers=self.max_workers)
        self.futures: dict[str, Future] = {}

    def submit(self, action: ActionElement) -> Future:
        fut = self.executor.submit(_execute_in_child, action.model_dump_json())
        self.futures[action.action_id] = fut
        return fut

    def shutdown(self):
        self.executor.shutdown(wait=False, cancel_futures=True)

def _execute_in_child(action_json: str) -> dict:
    """Runs in a separate Python process. No shared state with parent."""
    import json, subprocess
    action = json.loads(action_json)
    if action["action"] == "write":
        # write logic
        return {"action_id": action["action_id"], "state": ActionState.VERIFIED.value}
    elif action["action"] in ("bash", "test"):
        result = subprocess.run(action["command"], shell=True, capture_output=True, text=True)
        state = ActionState.VERIFIED if result.returncode == 0 else ActionState.FAILED
        return {"action_id": action["action_id"], "state": state.value, "stdout": result.stdout, "stderr": result.stderr}
```

---

## 11. Selective Rollback Core Algorithm

```python
# backend/rollback_engine.py
from pathlib import Path
from shared.contracts import ActionElement, ActionState, ActionType

NEW_FILE_SENTINEL = "__NEW__"

def rollback(history: list[ActionElement], checkpoint_store) -> dict:
    """
    Reverse-iterate the action history. Revert FAILED/UNVERIFIED/PENDING.
    Keep VERIFIED mutations intact.
    """
    reverted, retained = [], []
    # Reverse so dependent files are restored before their dependencies
    for action in sorted(history, key=lambda a: a.action_id, reverse=True):
        if action.state in (ActionState.FAILED, ActionState.UNVERIFIED, ActionState.PENDING):
            if action.action == ActionType.write and action.path:
                snapshot = checkpoint_store.get(action.path)
                target = Path(action.path)
                try:
                    if snapshot == NEW_FILE_SENTINEL:
                        if target.exists():
                            target.unlink()
                    else:
                        target.write_text(snapshot, encoding="utf-8")
                    reverted.append(action.path)
                except OSError as e:
                    # Disk full, permissions, etc. — abort to prevent corruption
                    raise RuntimeError(f"Rollback failed for {action.path}: {e}")
        elif action.state == ActionState.VERIFIED:
            retained.append(action.path)
    return {"reverted": reverted, "retained": retained}
```

---

## 12. Automated Self-Healing Feedback Circuit

```json
{
  "type": "execution_feedback",
  "phase": "retry",
  "context": {
    "session_id": "sess_2026_06_07_001",
    "global_test_failure_trace": "Traceback ...\n  File 'src/signals/jpy.py', line 4\n    return 180°C\nSyntaxError: invalid syntax",
    "succeeded_actions": [
      {"action_id": "act_01", "path": "src/signals/eur.py", "state": "VERIFIED"}
    ],
    "failed_actions": [
      {"action_id": "act_02", "path": "src/signals/jpy.py", "state": "FAILED", "exit_code": 1}
    ]
  },
  "request": "Files marked VERIFIED are locked. Rewrite ONLY the FAILED actions. Do not modify verified files."
}
```

---

## 13. System Test Plan

### Unit
* `test_stream_parser.py` — fragmented JSON, unescaped strings, partial trailing objects
* `test_rollback_engine.py` — KEEP/REVERT decision matrix, NEW_FILE_SENTINEL cleanup
* `test_checkpoint_store.py` — concurrent snapshot/restore, LRU eviction

### Integration
* `test_orchestrator_mediator.py` — FastAPI ↔ `start-llm-server.py` roundtrip
* `test_websocket_bus.py` — concurrent subscribers, backpressure on slow clients
* `test_worker_pool.py` — `parallel_group_id` true concurrency (verify with timing)

### End-to-End
* `test_full_lifecycle.py` — submit prompt → execute → verify → summary; on synthetic failure, verify rollback + retry

---

## 14. Deployment & Migration Strategy

```
    Phase A: Side-by-Side Validation
    • Keep existing Python scripts running.
    • Start the new FastAPI server on a different port (8082).
    • Mirror outputs to verify behavior.
                              │
                              ▼
    Phase B: Port Re-mapping & Cutover
    • Move proxima-semantic-core.py to port 3210.
    • Move new orchestrator to 8080.
    • Update opencode.json / oh-my-openagent.json to point at 8080.
                              │
                              ▼
    Phase C: Tauri + Vite Wipe
    • rm -rf src-tauri/
    • rm start-servers.mjs
    • Purge tauri scripts from package.json.
    • Scaffold Next.js in frontend/.
                              │
                              ▼
    Phase D: OpenCode Decision
    • Either keep OpenCode as a dev tool (CLI only), or
    • Remove opencode.json + oh-my-openagent.json (decisive plan mandate).
```

---

## 15. Development Complexity Matrix (revised after Python pivot)

| Phase | Title | Complexity | Hours | Critical-Path |
| :---: | :--- | :---: | :---: | :--- |
| **0** | Repo Skeleton & Contracts | S | 6 | Low |
| **1** | Mediator Service Activation | S | 6 | High (dependency) |
| **2** | Checkpoint Store | M | 14 | Medium |
| **3** | Python Orchestrator (FastAPI) | L | 22 | **Critical** |
| **4** | WS Bus + Streaming Parser | L | 28 | **Critical** |
| **5** | Worker Pool + Rollback Engine | M | 18 | High |
| **6** | Next.js Frontend | L | 35 | Medium |
| **7** | MCP Verification | M | 10 | Low |
| **8** | E2E Integration Test | M | 12 | High |
| **9** | Self-Healing Loop | M | 20 | High |
| **10**| Tauri Removal & Handoff | S | 6 | Low |
| | **Total** | | **177** | |

> Down from 215 hours in the Node.js draft. Savings come from reusing the existing Python components.

---

## 16. Open Human Verification Checkpoints
* **OpenCode retention policy:** dev tool only, or fully removed?
* **Proxima proxy port:** remap from 8080 → 3210?
* **Local LLM verification:** is `local-coder.gguf` present and loadable? Is the server responding to `GET /v1/models`?
* **Tauri / Vite wipe authorization:** OK to delete `src-tauri/` and re-scaffold `frontend/` as Next.js?
* **CUDA acceleration:** should the local LLM server use GPU if available?
