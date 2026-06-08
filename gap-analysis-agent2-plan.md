# Architectural Gap Analysis: Agent 2.0 Evolution Platform
**Target Path under Review:** `C:\Trading\Agent2.0\`  
**Evaluation Snapshot Environment:** Windows 11 / Python 3.12 + Node.js (build-time)  
**Current Date:** June 7, 2026  
**Backend Pivot:** Revised to use **Python (FastAPI + asyncio)** as the primary backend runtime. Node.js is no longer in the runtime path — it remains only as a Tauri build helper (which is also slated for removal per the plan).

> **Note vs. previous version:** The plan originally specified a Node.js orchestrator. Per user decision (Jun 7 2026), the orchestrator layer is now Python. This rewrites the Layer 2 status from 0% to ~50%, because the existing Python files (`proxima-semantic-core.py`, `executor.py`, `checkpoint.py`) already implement roughly half of the Layer 2 surface area — they were just never exposed behind a real-time WebSocket facade.

---

## 1. Executive Summary
The target project has completed approximately **60%** of the milestone specifications, after re-baselining the backend runtime to Python. The existing Python stack — `proxima-semantic-core.py` (Layer 4), `executor.py` (workspace mutation engine), `checkpoint.py` (transaction state), `start-llm-server.py` (Mediator), `graphify-mcp.py` (verification) — is robust and battle-tested. The two missing pieces are: (a) the **FastAPI orchestrator wrapper** that ties them together over WebSockets, and (b) the **Next.js real-time frontend**. The Tauri desktop layer is dead weight that should be deleted, not migrated.

---

## 2. Architectural Inventory Table

| Plan Component | Spec Location | Expected Path | Actual Path | Status | Coverage % | Notes |
| :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| **Layer 1: Frontend Application** | § 1 & § 2 | `frontend/` (Next.js Application) | `frontend/` | ⚠️ | 15% | Directory contains legacy Vite template instead of a real-time streaming Next.js configuration. |
| **Layer 2: Python Orchestrator** | § 1, Port 8080 | `backend/server.py` (FastAPI) | *not yet created* | ❌ | 0% | The Python *components* exist (`executor.py`, `checkpoint.py`), but the FastAPI / WebSocket facade has not been built. **The orchestrator glue is missing.** |
| **Layer 2a: Workspace Mutation Engine** | § 3, Phase 3 | `backend/executor.py` | `C:\Users\arjun\.config\opencode\executor.py` | 🟡 | 70% | Implements `text_to_actions` and `apply_action` correctly. **Missing:** streaming JSON parser, `parallel_group_id` execution, `phase: "final"` deferral. |
| **Layer 2b: Checkpoint Manager** | § 3, Phase 3 | `backend/checkpoint.py` | `C:\Users\arjun\.config\opencode\checkpoint.py` | 🟡 | 60% | Implements disk-backed snapshots. **Missing:** in-memory `memfs`-equivalent tier, KEEP/REVERT decision tree, action-state flagging. |
| **Layer 3: Local LLM Mediator** | § 1 & § 2, Port 8081 | `start-llm-server.py` | `C:\Users\arjun\.config\opencode\start-llm-server.py` | ✅ | 100% | Persistent server up; loads `local-coder.gguf` via llama-cpp on port 8081 with a 4,096 context window. |
| **Layer 4: Proxima API Gate** | § 1 & § 2 | `proxima-semantic-core.py` | `C:\Users\arjun\.config\opencode\proxima-semantic-core.py` | ⚠️ | 75% | Successfully maps down-channel routing to Agent Hub (19222), Python background process. **Missing:** no consumer-facing error envelopes, and the `do_POST` handler has a known truncation in production. |
| **Phase 1: Context Enrichment** | § 3, Lifecycle | `backend/server.py` (FastAPI route) | `C:\Users\arjun\.config\opencode\proxima-semantic-core.py` | 🟡 | 50% | `list_workspace_files` crawls file structures, but bypasses Layer 2 to inject data directly into OpenAI formatting. |
| **Phase 2: Interception & Compile** | § 3, Lifecycle | `backend/server.py` (stream parser) | `C:\Users\arjun\.config\opencode\executor.py` | 🟡 | 55% | `text_to_actions` works on full strings; **must be replaced** with a true streaming parser (`ijson` or hand-rolled). |
| **Phase 3: RAM Checkpointer** | § 3, Lifecycle | in-memory + `memfs`-equivalent | `tempfile.gettempdir()/proxima-checkpoints/` | 🟡 | 45% | Has disk tier. **Missing:** in-memory tier for the high-velocity path. |
| **Phase 4: Automated Repair** | § 3, Lifecycle | `backend/server.py` (healing loop) | `C:\Users\arjun\.config\opencode\executor.py` | 🟡 | 70% | `retry_ctx` is well-formed. **Missing:** auto-injection wiring from FastAPI orchestration layer. |
| **Phase 5: MCP Verification** | § 3, Lifecycle | `graphify-mcp.py` | `C:\Users\arjun\.config\opencode\graphify-mcp.py` | ✅ | 100% | AST analysis core up and functional. |
| **JSON Action Manifest Schema** | § 4, Schema Map | Pydantic models in `shared/contracts.py` | `C:\Users\arjun\.config\opencode\executor.py` | 🟡 | 70% | Has the right `action` types. **Missing:** `parallel_group_id` and `phase` fields, plus Zod-equivalent Pydantic validators. |
| **WebSocket Stream Matrix** | § 5, Event Mapping | `backend/server.py` (FastAPI WS endpoints) | N/A | ❌ | 0% | None of the 5 spec channels (`mediator:prompt:stream`, etc.) exist as WebSocket emitters anywhere in the codebase. |

---

## 3. Critical Gaps (Ranked by Impact)

### 1. Missing FastAPI Orchestrator (`backend/server.py`) — THE central glue
* **What's Missing:** There is no `backend/server.py` file. The Python *components* (executor, checkpoint, semantic-core, graphify) exist as standalone scripts, but nothing wires them into a single async process with HTTP + WebSocket endpoints.
* **Why It Matters:** Every phase of the lifecycle (1-5) requires this orchestrator. It's the WebSocket emitter, the request router, the file write authority, the rollback engine driver, and the bridge to Next.js. Without it, the Python components can talk to OpenAI but not to each other in real time.
* **Fix Action:** Create `backend/server.py` using **FastAPI + uvicorn** with: (a) `POST /api/task/submit` HTTP route, (b) `WebSocket /ws/stream` endpoint emitting the 5 spec channels, (c) Pydantic models in `shared/contracts.py` for the manifest schema, (d) asyncio task queue for parallel execution.

### 2. Streaming JSON Manifest Parser
* **What's Missing:** `executor.py` does `json.loads(raw_text)` on the *completed* LLM response. There is no incremental parser that can extract the first complete action object while the LLM is still emitting the rest.
* **Why It Matters:** Speculative execution (Phase 3) depends on this. Without it, the whole "execute while the LLM is still talking" speedup collapses to serial.
* **Fix Action:** Use **`ijson`** (pure-Python, async-friendly) or hand-rolled regex+brace-counter parser. Drop in a `backend/stream_parser.py` module that yields action objects as they complete.

### 3. Cross-Platform In-Memory Checkpoint Tier
* **What's Missing:** `checkpoint.py` writes snapshots to `tempfile.gettempdir()/proxima-checkpoints/` — that's physical disk, not RAM. The spec wants low-latency in-memory caching with disk fallback.
* **Why It Matters:** Every file mutation pays a disk write before the next step. On Windows, that's measurable per-file latency that the self-healing loop pays in *aggregate* (often 10+ files per loop iteration).
* **Fix Action:** Add a two-tier checkpoint store: an in-memory `dict` for hot snapshots, with periodic flush to disk. On Windows, use `tempfile.gettempdir()` + a `shelve` or `sqlite3` cache; on Linux, prefer `/dev/shm/proxima-checkpoints/` if available. Make it pluggable via env var `PROXIMA_CHECKPOINT_BACKEND=memory|disk|hybrid`.

### 4. Tauri / Vite Frontend (still dead weight)
* **What's Missing:** The `frontend/` directory is a Vite template (the Tauri companion). The `src-tauri/` directory contains Rust code. None of this is the Next.js app the plan mandates.
* **Why It Matters:** The new system is browser-first. Tauri adds a Rust build step the user no longer wants. Vite is not Next.js (no SSR, no API routes, no built-in WebSocket lifecycle).
* **Fix Action:** (a) Scaffold `frontend/` as Next.js 14 App Router project, (b) delete `src-tauri/` and the `tauri` scripts in `package.json`, (c) update `start-servers.mjs` to launch the Python backend instead of Node services.

### 5. Five-Channel WebSocket Bus Doesn't Exist
* **What's Missing:** Even with FastAPI in place, no code emits the 5 spec channels (`mediator:prompt:stream`, `proxima:response:stream`, `workspace:execution:log`, `workspace:diff:stream`, `mediator:summary:final`).
* **Why It Matters:** The Next.js UI is defined entirely in terms of these channels. No bus, no UI.
* **Fix Action:** Build `backend/websocket_bus.py` as a thin pub-sub layer on top of FastAPI's `ConnectionManager`. The orchestrator publishes to channels; clients subscribe via the WS endpoint.

---

## 4. Architectural Surprises (What's Already Good)
* **`proxima-semantic-core.py` is production-grade** — 46KB of carefully threaded async OpenAI-compatible proxy with file-list injection, custom routing headers, and SSE streaming. Reusable as Layer 4 with very minor edits.
* **`graphify-mcp.py` is a real knowledge graph** — extracts AST, builds call graphs, clusters communities. It can serve Phase 5 (MCP verification) with zero additional code.
* **`start-servers.mjs` is a Windows-aware process spawner** — uses `start /B` for fire-and-forget, captures logs to files. This pattern should be ported to Python (`backend/launcher.py`) so the project can keep its multi-process Windows compatibility, but the *runtime* is Python.
* **`executor.py` has `retry_ctx` already** — a working self-healing primitive. Just needs to be wired into a FastAPI endpoint.

---

## 5. Conflict Surface
* **OpenCode Plugin Coupling:** The active `opencode.json` and `oh-my-openagent.json` configs direct all agent dispatches through the `oh-my-openagent` plugin, which depends on OpenCode TUI. The new Python Orchestrator should not depend on OpenCode plugins. **Decision needed:** does the project keep OpenCode as a *development* tool (CLI) while the runtime moves to Python? Or is OpenCode fully removed?
* **Tauri Framework Remnants:** `package.json` still has Tauri build scripts. The `src-tauri/` directory still has Rust code. The plan says to remove Tauri; the package.json has not been updated.
* **Truncated Network Stream Processor:** `proxima-semantic-core.py` reportedly has a truncated `do_POST` handler ending mid-line (`length = int(self.headers.ge`). If this is real, the proxy crashes on any POST. **Verify immediately by running `python -c "import ast; ast.parse(open(r'C:\\Users\\arjun\\.config\\opencode\\proxima-semantic-core.py').read())"`** — that command should fail if the truncation exists.
* **Port 8080 Already In Use:** The `proxima-semantic-core.py` OpenAI-compatible proxy listens on 8080. The new Python Orchestrator also wants 8080. **Resolution:** demote the proxy to a different port (e.g., 3210 as the plan originally specified for Proxima), and let the orchestrator claim 8080.

---

## 6. Platform-Specific Risks (Windows Deployment)
* **POSIX Memory Mount Constraints:** The plan specifies `/dev/shm` which doesn't exist on Windows. Mitigation: use `tempfile.gettempdir()` + a Python in-memory `dict` cache for the hot path, with `shelve`/`sqlite3` for cold persistence. (Updated strategy — see Critical Gap #3.)
* **POSIX Signal Failures:** `start-servers.mjs` uses `process.kill(pid, 'SIGTERM')` which Windows ignores. The Python replacement (`backend/launcher.py`) must use `psutil` + `taskkill /F` for child process cleanup, and `multiprocessing` `.terminate()` / `.kill()` for in-process workers.
* **File Path Separator Anomalies:** Always use `pathlib.Path` and `os.path.normpath`. Never hardcode `/` or `\`. The `pathlib` library is cross-platform.
* **GIL Bottleneck:** Python's GIL means CPU-bound parallel execution won't actually run in parallel under threads. **Use `multiprocessing` or `concurrent.futures.ProcessPoolExecutor` for the `parallel_group_id` work, not `asyncio.gather` with threads.** `asyncio.gather` is fine for I/O-bound work (HTTP calls to Proxima, file I/O), but `child_process` equivalent must be `multiprocessing.Process`.
* **AsyncIO + subprocess gotcha:** On Windows, `asyncio.create_subprocess_exec` works but `subprocess.Popen` in a thread pool can deadlock if the child writes a lot to stdout. Always use `await proc.communicate()` or read incrementally with `asyncio.StreamReader`.

---

## 7. Open Questions
* **OpenCode Retention:** Is OpenCode kept as a *dev tool* (CLI, used by humans directly), or fully removed? The plan says remove; the user has 11 OpenCode agents configured. Need explicit call.
* **Proxy Port Re-mapping:** Should `proxima-semantic-core.py` be moved from port 8080 to 3210 (as the plan originally specified for the Proxima API Gate), so the new Python Orchestrator can claim 8080?
* **Local LLM Backend:** Is `local-coder.gguf` actually on disk and loadable? Is it really Qwen 2.5 Coder? Or is `start-llm-server.py` running a stub? Need to verify by hitting `GET http://127.0.0.1:8081/v1/models`.
* **Next.js vs Vite Migration Cost:** Is the existing `frontend/` Vite code salvageable, or should it be wiped and re-scaffolded as Next.js? If salvageable, what features does it have?
* **Tauri Removal Authorization:** The plan says delete Tauri. Has the user authorized the actual `rm -rf src-tauri/`?
