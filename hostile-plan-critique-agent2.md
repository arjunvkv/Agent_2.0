# Hostile Plan Critique: Proxima Agent 2.0
**Date:** June 7, 2026  
**Target:** `C:\Trading\Agent2.0\` — Python FastAPI + asyncio + uvicorn on Windows 11  
**Reviewers:** 5 orthogonal hostile sub-agents  
**Status:** ⛔ Needs Major Revision Before Implementation  

---

## Executive Summary — The 5 Most Dangerous Findings

1. **🔴 THE PROXY IS SYNTACTICALLY BROKEN — AND NO PHASE FIXES IT**  
   `proxima-semantic-core.py` has a truncation in `do_POST`: `length = int(self.headers.ge` (missing `t(...)`). This is a `SyntaxError` that kills the entire API gate on the first POST. The implementation plan has ZERO phases addressing this. Phase 3 (Orchestrator, 22h) depends on this proxy. The dependency graph is invalid — Phase 3 is scheduled against a dead service. This single bug invalidates the first 28 hours of the build sequence.

2. **🔴 TRUSTED LLM OUTPUT = UNRESTRICTED FILESYSTEM ACCESS**  
   The architecture directly converts LLM-generated JSON manifests into file writes via `subprocess(..., shell=True)` and `Path(action.path)`. There is ZERO path sanitization — no `resolve()`, no `is_relative_to()`, no symlink check. A prompt-injected model can write `../../Windows/System32/drivers/etc/hosts` or `C:\Users\Public\Startup\evil.bat`. On Windows, junctions, UNC paths (`\\server\share`), and device paths (`\\?\C:\`) further expand the attack surface. The `shell=True` on `subprocess.run` turns any command injection into RCE.

3. **🔴 RECOVERY AND ROLLBACK HAVE CRITICAL DATA LOSS PATHS**  
   - `NEW_FILE_SENTINEL = "__NEW__"` (magic string): if any file literally contains `__NEW__`, rollback deletes it.  
   - LRU eviction in the 256MB hot checkpoint tier silently drops baseline snapshots during multi-iteration healing loops → `checkpoint_store.get()` returns `None` → rollback silently breaks.  
   - Two parallel writes to the same path (same `parallel_group_id`) create snapshot collisions — Worker B's snapshot includes Worker A's changes, so rollback restores a poisoned state.  
   - `rollback()` raises `RuntimeError` on disk failure — no `try/except` in the orchestrator. The `asyncio.Task` dies silently.

4. **🔴 PHASE 6 (NEXT.JS FRONTEND) IS UNDERESTIMATED BY 2-3x**  
   35 hours for a 5-panel real-time WebSocket dashboard with virtualized diffs, markdown rendering, autoscroll, completion modals, session management, error handling, and reconnect logic. Realistic production estimate: 80-100 hours. This alone shifts the total from 177h to 222-242h. Combined with no contingency buffer (industry norm 1.3-1.7x), the real project estimate is ~250-290 hours.

5. **🔴 OPENCODE RETENTION IS UNRESOLVED — CREATING DUAL-RUNTIME CHAOS**  
   Original plan: "completely removing the OpenCode TUI desktop sandbox." Implementation plan: "Open Question." The user has 11 OpenCode agents and `oh-my-openagent` plugin routing ALL dispatches. If OpenCode stays as a dev tool, the architecture is dual-runtime — two systems fighting for port 8080, workspace state, session ownership, and file watchers. This must be resolved BEFORE Phase 0.

---

## Section 1: Security Hunter (Agent 1)

### Summary
The architecture fundamentally trusts LLM-generated manifests as safe instructions. They are not. A compromised model output (via prompt injection) effectively has arbitrary filesystem write, command execution, and persistence capabilities.

### Findings

| # | Finding | Severity | Risk | Where | Fix |
|---|---------|----------|------|-------|-----|
| 1.1 | **Path traversal in write actions** | CRITICAL | LLM can write arbitrary files via `../../` traversal. Windows supports `..\..\`, UNC paths, device paths. No `resolve()` or `is_relative_to()` anywhere in the write path. | `rollback_engine.py`: `Path(action.path)` + `target.write_text()`. Used in all write actions. | Canonicalize via `Path.resolve()`, then validate `is_relative_to(workspace_root)`. Reject symlinks, junctions, UNC, and absolute paths. |
| 1.2 | **Symlink/junction escape** | CRITICAL | Workspace may contain a symlink pointing outside. `Path(action.path)` follows the link. Write escapes to `~/.ssh/authorized_keys`. | All file write paths in `rollback_engine.py` and `worker_pool.py` | Resolve final target BEFORE write check. `if path.is_symlink(): reject`. Check Windows junction `os.path.realpath()`. |
| 1.3 | **`shell=True` command injection** | CRITICAL | `subprocess.run(cmd, shell=True)` in `_execute_in_child`. Any semicolon/pipe/& in manifest command becomes OS injection. Combined with prompt injection: full RCE. | `backend/worker_pool.py` | Never use `shell=True`. Pass args as lists. Use native Python filesystem APIs for writes. |
| 1.4 | **Prompt injection → filesystem control** | CRITICAL | User prompt → LLM → manifest → filesystem. No policy engine or validator between LLM output and write execution. The model directly controls the filesystem. | Entire architecture: User → Model → Manifest → Filesystem chain | Introduce a Manifest Security Validator: allowed roots, allowed extensions, deny sensitive files, deny hidden paths, deny credential locations. |
| 1.5 | **Local LLM network exposure** | HIGH | `start-llm-server.py` on port 8081. Bind address not specified. If `0.0.0.0`, any LAN host can send prompts to the local model (DoS, prompt extraction, manifest generation). | `start-llm-server.py`, port 8081 | Bind to `127.0.0.1` only. Windows firewall rule. Require Bearer token even on localhost. |
| 1.6 | **WebSocket pub-sub authorization gap** | HIGH | 5 WS channels broadcast to ALL clients. No authentication, authorization, or channel isolation. User A can subscribe to User B's session. | `backend/websocket_bus.py` | Validate `user_id`, `session_id`, ownership before every subscription. |
| 1.7 | **Checkpoint poisoning (parallel writes)** | HIGH | Two actions writing to the same path in parallel — checkpoint key is path-only (`path`), not (`path`, `action_id`). Rollback restores wrong snapshot. | `checkpoint_store.py` keying + `rollback_engine.py` | Checkpoint key must be `(path, action_id)`. Immutable snapshots. Cryptographic hash verification. |
| 1.8 | **`NEW_FILE_SENTINEL` collision** | HIGH | Magic string `__NEW__` in `rollback_engine.py`. Real file containing `__NEW__` gets deleted on rollback. | `backend/rollback_engine.py` | Replace with structured metadata: `{"is_new_file": true}` or a custom type `NewFileSentinel()`. Never use sentinel values that collide with real content. |
| 1.9 | **API key exposure** | HIGH | `opencode.json` contains `ctx7sk-...` (Context7 MCP key). Could leak via git commit, frontend bundling, logs, error traces, checkpoint storage. | `opencode.json` | Move to `.env` or Windows Credential Manager. Never commit secrets. Add CI secret scanning (`gitleaks`/`trufflehog`). |
| 1.10 | **SQLite checkpoint tampering** | MEDIUM | Cold tier in `tempfile.gettempdir()` — Windows temp is not a secure trust boundary. Other processes can read/write checkpoints. | `checkpoint_store.py` cold tier | Move to `%LOCALAPPDATA%\ProximaAgent\` with restrictive ACLs. Add SHA-256 integrity verification on every checkpoint. |
| 1.11 | **Action explosion DoS** | MEDIUM | Manifest with thousands of actions → ProcessPoolExecutor spawn storm → CPU exhaustion → disk thrashing → checkpoint explosion → rollback explosion. | `worker_pool.py`, `checkpoint_store.py` | Enforce `MAX_ACTIONS_PER_MANIFEST`, `MAX_PARALLEL_WORKERS`, `MAX_TOTAL_WRITE_BYTES`. |

---

## Section 2: Performance Architect (Agent 2)

### Summary
The speculative execution "execute while the LLM is still talking" speedup collapses on Windows due to thread-switching overhead in `ijson`, cold spawn latency in `ProcessPoolExecutor` (2.88s for 4 workers), and unrecoverable LRU eviction in the checkpoint store during healing loops.

### Findings

| # | Finding | Severity | Risk | Where | Fix |
|---|---------|----------|------|-------|-----|
| 2.1 | **Windows spawn overhead destroys speculative execution** | CRITICAL | `ProcessPoolExecutor` on Windows uses `spawn` (not `fork`). Each worker imports full module graph (~720ms per process). 4 workers = 2.88s cold latency. The first action stalls for ~3s while the pool warms up — "execute while LLM talks" is a myth without pool pre-warming. | `backend/worker_pool.py` Phase 3 | Initialize and warm `ProcessPoolExecutor` GLOBALLY during application startup (FastAPI lifespan), not lazily on first request. Pre-spawn workers during boot. |
| 2.2 | **`ijson.parse_async` thread context switch storm** | HIGH | On Windows, `ijson`'s async uses `run_in_executor` (thread pool). Each parsed token = thread context switch. ~1,200 tokens × 2 switches = 2,400+ context switches per manifest. Parser becomes SLOWER than the network stream. | `backend/stream_parser.py` | Replace `ijson` with a lightweight string-buffer splitter using regex + `json.loads` on individual objects. Or use hand-rolled brace-counter — no thread switching needed. |
| 2.3 | **LRU eviction silently breaks rollback in healing loops** | HIGH | 256MB hot tier. 15 files × 3 healing iterations = 45 snapshots. Large files (`package-lock.json` ~1MB) evict baseline snapshots. `checkpoint_store.get(path)` returns `None` → rollback silently restores wrong state or breaks. | `backend/checkpoint_store.py` hot tier | Pin baseline snapshots (n=0) per session — exempt from LRU eviction. Use session-keyed multi-map, not global flat LRU. |
| 2.4 | **Uncancelled stream cascades in healing loop** | HIGH | Healing loop re-prompts Proxima but doesn't cancel previous stream parser `asyncio.Task`. Old stream continues processing, overwriting files and flooding WS with duplicate data. Consumes 200%+ more tokens. | `backend/healing_loop.py` ↔ `stream_parser.py` | Track `active_stream_task` reference. Call `task.cancel()` + `asyncio.sleep(0.01)` before starting new healing iteration. |
| 2.5 | **sqlite3 cold tier is blocking SSD I/O, not cold** | HIGH | Cold tier is `tempfile.gettempdir()` = SSD, not RAM. `sqlite3` runs synchronous blocking I/O. Called DURING active loop execution (not just on restart). Each write blocks the event loop for 10-50ms. | `backend/checkpoint_store.py` cold tier | Run SQLite in `asyncio.to_thread()`. Or prioritize memory-only operation during healing loops — flush to disk only on session completion. |
| 2.6 | **Next.js re-render storm** | MEDIUM | Per-token WS events at 60 tokens/sec → React re-renders 60 times/sec. Monospace autoscroll triggers layout thrashing. Without batching, browser drops to <15fps. | Frontend WS client + 5 UI panels | Implement micro-batching in WS bus: group tokens into 100ms windows. Emit batched updates at max 10Hz. |

---

## Section 3: Race Condition & Concurrency (Agent 3)

### Summary
The plan has NO write-lock mechanism, NO stream lifecycle management, and relies on string-sorted action IDs that can produce wrong restore order. These are not edge cases — they WILL happen in production.

### Findings

| # | Finding | Severity | Risk | Where | Fix |
|---|---------|----------|------|-------|-----|
| 3.1 | **Parallel writes to same path = snapshot collision** | CRITICAL | Two workers in same `parallel_group_id` modifying `src/signals/jpy.py`. Worker A snapshots at T0, Worker B snapshots at T1 (after A's write). On rollback, `checkpoint_store.get(path)` returns Worker B's snapshot (includes A's changes). Rolling back B's failure also undoes A's verified changes. | `checkpoint_store.py` keying + `worker_pool.py` `parallel_group_id` | Implement path mutex: prevent concurrent writes to same path. Use composite checkpoint keys `(path, action_id)` instead of `path` alone. Each action gets its own isolated snapshot. |
| 3.2 | **Completion order != submission order breaks state tracking** | CRITICAL | `ProcessPoolExecutor` Future completion order is non-deterministic. `act_03` (slow build) + `act_04` (fast write) — `act_04` finishes first, its VERIFIED state is recorded. Rollback iterates sorted by `action_id` but state tags were written in completion order, causing KEEP/REVERT decisions based on stale metadata. | `worker_pool.py` → `rollback_engine.py` | Decouple state tracking from completion order: initialize all action tracking entries synchronously at submission time with `PENDING` state. Update asynchronously on completion without reordering. |
| 3.3 | **Stream contamination in healing loop** | HIGH | Old stream parser `asyncio.Task` still running when healing loop starts new Proxima request. Old stream's partial actions contaminate the new manifest. Random file corruption and infinite validation loops. | `healing_loop.py` ↔ `stream_parser.py` | Assign session-specific `AbortController` or `asyncio.Event` to each parser task. Forcefully cancel old stream before launching new retry. Never let two streams coexist. |
| 3.4 | **Upstream WS payload OOM** | HIGH | WS spec lists channels as Server→Client only, but no protection against client sending 100MB upstream frames. Unbounded buffer leads to heap OOM. | `backend/websocket_bus.py` | Enforce `maxPayload` (e.g., 5MB). Reject upstream client data frames with WS close code 1008. |
| 3.5 | **String-sorted action IDs produce wrong rollback order** | MEDIUM | `sorted(history, key=lambda a: a.action_id, reverse=True)`. If IDs are `act_1, act_2, act_10` (no zero-padding), string sort gives `act_10` before `act_2` after reverse. File dependencies between those actions restore in wrong order. | `backend/rollback_engine.py` line 360 | Extract numeric component via regex: `int(re.search(r'\d+', a.action_id).group())`. Sort numerically, not lexically. |
| 3.6 | **Child process pipe deadlock** | HIGH | `subprocess.run(cmd, ... capture_output=True)` in `_execute_in_child`. OS pipe buffer is 4-64KB. If child writes a lot of stdout (e.g., `npm run build`), pipe fills, child freezes. | `backend/worker_pool.py` line 337 | Use `asyncio.create_subprocess_exec` with `asyncio.StreamReader` for non-blocking output consumption, or spawn with temporary files for stdout/stderr redirect. |

---

## Section 4: Error Handling & Resiliency (Agent 4)

### Summary
The architecture protects against workspace-level failures but has NO protection against infrastructure-level failures. Every assumption about the LLM, proxy, WebSocket, persistence, and process lifecycle is optimistic.

### Findings

| # | Finding | Severity | Risk | Where | Fix |
|---|---------|----------|------|-------|-----|
| 4.1 | **Validation exception escapes async generator** | CRITICAL | `ActionElement.model_validate()` raises `ValidationError` if LLM emits malformed action (e.g., `write` without `path`). No `try/except` in `stream_actions()`. Exception propagates through async generator → generator terminates → consumer gets `RuntimeError("async generator raised StopIteration")`. Session dies, WS client hangs forever. | `backend/stream_parser.py` | Wrap `model_validate()` in `try/except ValidationError`: yield `StreamError(code="INVALID_ACTION", details=...)`, then `continue`. Generator must NEVER raise. |
| 4.2 | **Proxima API returns 429/503 — no retry/backoff** | CRITICAL | Zero retry logic for upstream Proxima API. If Proxima returns 429 (rate limit), 503 (down), or timeout, the HTTP error body (or HTML) is fed directly to `ijson` parser → unexpected token error → session dead. | `backend/mediator_client.py` (Phase 1) → `stream_parser.py` (Phase 4) | Add exponential backoff retry (`tenacity` or hand-rolled: 1s, 2s, 4s, 8s). Classify errors: 429→retry, 503→retry, 408→retry, 4xx→fail. Validate response shape before parsing. Add circuit breaker for failure storms. |
| 4.3 | **Proxima proxy SyntaxError — never addressed** | CRITICAL | `proxima-semantic-core.py` has truncation in `do_POST`: `length = int(self.headers.ge` — missing `t(...)` → `SyntaxError` on import. Server never starts. Phase 3 (Orchestrator, 22h) depends on this proxy. Implementation plan has ZERO phases to fix it. | `proxima-semantic-core.py` (existing, not in any phase) | Insert Phase -1: "Critical Infrastructure Repair." Fix the truncation. Gate: `python -m py_compile proxima-semantic-core.py` must succeed. Add `py_compile` check for ALL runtime files in CI. |
| 4.4 | **WebSocket disconnect = total state loss** | CRITICAL | Orchestrator restart drops all in-memory state: `SessionStore`, action history, execution cursor, rollback state, streaming cursor. Checkpoint store persists FILES but not `history: list[ActionElement]`. Client gets WS CLOSE → reconnects → `GET /sessions/{id}` → 404. Blank page, lost work. | `backend/server.py` memory state | Persist `SessionMetadata`, `ActionHistory`, `ExecutionCursor`, `RollbackState` to sqlite. Implement WS reconnect protocol: resume handshake with `last_event_id`, replay missed events. Add ping/pong heartbeats at 15-30s. |
| 4.5 | **Checkpoint disk exhaustion — unhandled crash** | CRITICAL | `rollback_engine.py` raises `RuntimeError` on `OSError` (disk full). Orchestrator has NO `try/except` around `rollback()`. `RuntimeError` propagates to `asyncio.Task` → "Task exception was never retrieved" → session hangs forever with no cleanup, no WS error, no termination. | `backend/rollback_engine.py` + orchestrator call site | Rollback must NEVER raise. Return result object: `RollbackResult(success=False, reason=...)`. Add emergency mode: reject new actions, mark session degraded, emit WS warning, allow clean termination. |
| 4.6 | **local-coder.gguf may not exist** | HIGH | Plan ASSUMES model file is present. Phase 1 health check (`GET /v1/models`) returns empty list — PASSES but first chat completion returns 404. Silent downstream failure delayed until Phase 3. | Phase 1 verification gate | Startup gate must assert `len(models) > 0` AND `"local-coder" in models`. Better: `Path(model_file).exists()` + smoke test inference. Fail startup immediately if model unavailable. |
| 4.7 | **Orphan child processes on shutdown** | HIGH | `ProcessPoolExecutor.shutdown(wait=False, cancel_futures=True)` doesn't kill RUNNING subprocesses. CTRL+C on uvicorn → children become zombies. CPU leak, disk writes continue, port locks remain. | FastAPI lifespan shutdown | Track child PIDs. In lifespan shutdown: enumerate `psutil.Process(pid).children(recursive=True)`, `taskkill /T /F`. Code must be in FastAPI lifespan handler, not launcher. |
| 4.8 | **Partial JSON stream corruption** | HIGH | TCP closes mid-manifest. Parser state remains half-open. Next request inherits corrupted buffer. | `backend/stream_parser.py` | Add stream finalization timeout. Reset parser state on disconnection. Clear partial buffer. |
| 4.9 | **Infinite healing loop** | HIGH | Healing loop retries workspace failures. Cap of 3 iterations mentioned but no max cumulative budget. Possible fail→heal→fail→heal forever. | `backend/healing_loop.py` | Enforce both `MAX_HEAL_ATTEMPTS` (per action) and `MAX_HEAL_DURATION` (per session). Escalate to human after exhaustion. |
| 4.10 | **WS backpressure** | HIGH | Slow browser tab + fast producer → unbounded `await websocket.send_json()` queue growth → memory explosion. | `backend/websocket_bus.py` | Bounded queues per client. Drop or buffer-limit slow consumers. Emit backpressure signal. |
| 4.11 | **SQLite lock contention** | MEDIUM | Checkpoint persistence + session persistence concurrently. Default sqlite3 deadlocks on concurrent writes. | `backend/checkpoint_store.py` sqlite tier | Enable WAL mode + `busy_timeout`. Use separate database files for checkpoint vs session state. |

---

## Section 4: Error Handling & Resiliency (Agent 4)

### Summary
The architecture protects against workspace-level failures but has NO protection against infrastructure-level failures. Every assumption about the LLM, proxy, WebSocket, persistence, and process lifecycle is optimistic.

### Findings

| # | Finding | Severity | Risk | Where | Fix |
|---|---------|----------|------|-------|-----|
| 4.1 | **Validation exception escapes async generator** | CRITICAL | `ActionElement.model_validate()` raises `ValidationError` if LLM emits malformed action (e.g., `write` without `path`). No `try/except` in `stream_actions()`. Exception propagates through async generator → generator terminates → consumer gets RuntimeError. Session dies, WS client hangs forever. | `backend/stream_parser.py` | Wrap `model_validate()` in `try/except ValidationError`: yield `StreamError(code="INVALID_ACTION")`, then continue. Generator must NEVER raise. |
| 4.2 | **Proxima API 429/503 — no retry/backoff** | CRITICAL | Zero retry logic upstream to Proxima. If Proxima returns 429, 503, or timeout, the HTTP error body is fed directly to `ijson` parser → session dead. | `backend/mediator_client.py` / `stream_parser.py` | Add exponential backoff retry (`tenacity`: 1s, 2s, 4s, 8s). Classify errors: 429→retry, 503→retry, 4xx→fail. Circuit breaker. |
| 4.3 | **Proxima proxy SyntaxError — never addressed** | CRITICAL | `proxima-semantic-core.py` has truncation: `length = int(self.headers.ge` — missing `t(...)`. SyntaxError on import. Phase 3 (22h) depends on this dead service. No phase in plan fixes it. | `proxima-semantic-core.py` | Insert Phase -1: Critical Infrastructure Repair. Fix truncation. Gate: `python -m py_compile` must pass. |
| 4.4 | **WS disconnect = total state loss** | CRITICAL | Orchestrator restart drops all in-memory state. Client reconnects → `GET /sessions/{id}` → 404. Blank page, lost work. | `backend/server.py` | Persist session metadata + action history to sqlite. WS resume protocol with `last_event_id`. Ping/pong at 15-30s. |
| 4.5 | **Checkpoint disk exhaustion — unhandled crash** | CRITICAL | `rollback()` raises `RuntimeError` on OSError (disk full). No try/except in orchestrator. Task dies silently. | `rollback_engine.py` + orchestrator | Rollback must NEVER raise. Return `RollbackResult(success=False, reason=...)`. Add emergency degraded mode. |
| 4.6 | **local-coder.gguf may not exist** | HIGH | Plan assumes model is present. Health check returns empty list → passes, but first completion returns 404. | Phase 1 gate | Startup gate: `len(models) > 0` AND `"local-coder" in models`. Fail immediately. |
| 4.7 | **Orphan child processes on shutdown** | HIGH | `ProcessPoolExecutor.shutdown(wait=False)` doesn't kill running children. CTRL+C → zombies. | FastAPI lifespan | Track child PIDs. Shutdown: `psutil.Process(pid).children(recursive=True)` + `taskkill /T /F`. |
| 4.8 | **Partial JSON stream corruption** | HIGH | TCP closes mid-manifest. Next request inherits corrupted buffer. | `stream_parser.py` | Reset parser state on disconnect. Clear partial buffer. Stream finalization timeout. |
| 4.9 | **Infinite healing loop** | HIGH | Cap of 3 iterations, but no max cumulative budget. Fail→heal→fail→heal forever. | `healing_loop.py` | Enforce `MAX_HEAL_ATTEMPTS` (per action) AND `MAX_HEAL_DURATION` (per session). Escalate to human. |
| 4.10 | **WS backpressure** | HIGH | Slow consumer + fast producer → unbounded `send_json()` queue → OOM. | `websocket_bus.py` | Bounded queues per client. Drop slow consumers. Emit backpressure. |
| 4.11 | **SQLite lock contention** | MEDIUM | Checkpoint + session persistence concurrently. Default sqlite3 deadlocks. | `checkpoint_store.py` | WAL mode + `busy_timeout`. Separate DB files. |

---

## Section 5: Scope Creep & Plan Integrity (Agent 5)

### Summary
The plan has fundamental contradictions (non-goals vs architecture, OpenCode removal vs retention), an invalid dependency graph (missing Phase -1 to fix the proxy), and significant estimation errors (Phase 6 alone is off by 45-65 hours). Total real estimate: ~250-290 hours, not 177.

### Findings

| # | Finding | Severity | Risk | Where | Fix |
|---|---------|----------|------|-------|-----|
| 5.1 | **OpenCode removal contradiction** | CRITICAL | Plan line 4: "completely removing OpenCode TUI." Implementation Plan Section 16: "Open Question." 11 agents + oh-my-openagent. Dual-runtime conflict. | Original plan vs Implementation Plan | Resolve BEFORE Phase 0: remove OpenCode entirely OR keep as dev tool with documented dual-runtime. |
| 5.2 | **DAG dependency violation (broken proxy)** | CRITICAL | proxyma-semantic-core.py has SyntaxError. Phase 3 depends on it. Zero phases fix it. | Gap Analysis + Phase 3 | Insert Phase -1: fix proxy + compile-check gate BEFORE Phase 0. |
| 5.3 | **Non-goals contradict architecture** | HIGH | "Single-machine local" but Proxima routes to ChatGPT/Claude/Gemini cloud. Misleading. | Implementation Plan §1 | Replace with: "Single-machine orchestration. Cloud AI are external dependencies." |
| 5.4 | **Phase 6 Next.js severely underestimated** | HIGH | 35h for 5-panel real-time WS dashboard. Realistic: 80-100h. Missing WS state recovery (6-10h), diff virtualization (8-12h), streaming rendering (5-8h), completion UX (5-10h), integration tests (8-15h). | Phase 6 | Correct to 80-100h OR scope trim to V1 minimum (2 panels, no virtualization) at 35h. |
| 5.5 | **No contingency buffer** | HIGH | 177h stated with zero contingency. Industry norm for novel systems: 1.3-1.7x. Adjusted total: ~250-290h. | Section 15 | Add 20% contingency. Re-baseline estimate. |
| 5.6 | **Tauri removal has no safe migration** | HIGH | Phase 10 deletes `start-servers.mjs` (current launcher). New `launcher.py` untested until Phase 8. No coexistence period. | Phase 10 | Add 2-week coexistence. Run both launchers side-by-side before deleting old one. |
| 5.7 | **E2E testing too late** | HIGH | Phase 8 is after 121h of build work. First integration signal at ~115h. Fundamental assumption break = 100h+ rework. | Phase 8 | Add integration gates: Gate A after Phase 4, Gate B after Phase 5, Gate C after Phase 6. |
| 5.8 | **Open questions = blocking prerequisites** | HIGH | Section 16 lists 5 open questions that are actually hard blockers for Phase 0. | Section 16 | Reclassify as "Blocking Assumptions." Each must be resolved before any code is written. |
| 5.9 | **MCP verification too late** | MEDIUM | Phase 7 after frontend complete. If graphify-mcp assumptions are wrong, 100h+ invalidated. | Phase 7 | Move MCP proof-of-life into Phase 1/2 as dependency validation. |
| 5.10 | **Reuse assumption unvalidated** | MEDIUM | Plan assumes existing Python components are immediately reusable. One has SyntaxError. Others may have interface mismatches. | All Phase assumptions | Add "Reuse Validation Phase" (8-16h): compile-check + test primary interface of each component. |

---

## Aggregated Risk Matrix

| # | Finding | Severity | Phase(s) Impacted | Fix Urgency |
|---|---------|----------|-------------------|-------------|
| 1 | Proxy SyntaxError — no phase to fix it | **CRITICAL** | Phase 3, 4, 8 | **BEFORE Phase 0** |
| 2 | Path traversal + symlink escape + `shell=True` | **CRITICAL** | Phase 3, 5, 9 | **BEFORE Phase 3** |
| 3 | OpenCode retention unresolved — dual-runtime | **CRITICAL** | Phase 10, all | **BEFORE Phase 0** |
| 4 | Completion order ≠ submission order breaks rollback | **CRITICAL** | Phase 5, 9 | **DURING Phase 5** |
| 5 | Parallel writes same path — snapshot collision | **CRITICAL** | Phase 2, 5 | **DURING Phase 2** |
| 6 | Validation exception escapes generator | **CRITICAL** | Phase 4 | **DURING Phase 4** |
| 7 | Proxima 429/503 no retry/backoff | **CRITICAL** | Phase 1, 3, 4, 9 | **DURING Phase 1** |
| 8 | WS disconnect = total state loss | **CRITICAL** | Phase 4, 6 | **DURING Phase 4** |
| 9 | Checkpoint disk exhaustion — unhandled crash | **CRITICAL** | Phase 2, 5 | **DURING Phase 2** |
| 10 | Windows spawn overhead (2.88s) destroys speculative execution | **CRITICAL** | Phase 3, 5 | **DURING Phase 3** |
| 11 | `ijson` thread context switch storm | **HIGH** | Phase 4 | **DURING Phase 4** |
| 12 | LRU eviction silently breaks rollback in healing loops | **HIGH** | Phase 2, 5, 9 | **DURING Phase 2** |
| 13 | Uncancelled stream cascades in healing loop | **HIGH** | Phase 9 | **DURING Phase 9** |
| 14 | sqlite3 cold tier is blocking SSD I/O | **HIGH** | Phase 2 | **DURING Phase 2** |
| 15 | Stream contamination in healing loop | **HIGH** | Phase 4, 9 | **DURING Phase 4** |
| 16 | Upstream WS payload OOM | **HIGH** | Phase 3, 4 | **DURING Phase 4** |
| 17 | Child process pipe deadlock | **HIGH** | Phase 5 | **DURING Phase 5** |
| 18 | Local LLM network exposure | **HIGH** | Phase 1 | **DURING Phase 1** |
| 19 | WS pub-sub auth gap | **HIGH** | Phase 4 | **DURING Phase 4** |
| 20 | NEW_FILE_SENTINEL data loss | **HIGH** | Phase 5 | **DURING Phase 5** |
| 21 | API key exposure | **HIGH** | Phase 0 | **BEFORE Phase 0** |
| 22 | `local-coder.gguf` may not exist | **HIGH** | Phase 1, 3 | **BEFORE Phase 1** |
| 23 | Orphan child processes on shutdown | **HIGH** | Phase 3 | **DURING Phase 3** |
| 24 | Partial JSON stream corruption | **HIGH** | Phase 4 | **DURING Phase 4** |
| 25 | Infinite healing loop | **HIGH** | Phase 9 | **DURING Phase 9** |
| 26 | WS backpressure | **HIGH** | Phase 4 | **DURING Phase 4** |
| 27 | Non-goals contradict architecture | **HIGH** | All | **BEFORE Phase 0** |
| 28 | Phase 6 underestimated by 2-3x | **HIGH** | Phase 6 | **BEFORE Phase 6** |
| 29 | No contingency buffer (177h → ~265h) | **HIGH** | All | **BEFORE Phase 0** |
| 30 | Tauri removal no safe migration | **HIGH** | Phase 10 | **BEFORE Phase 10** |
| 31 | E2E testing too late (115h build before first integration) | **HIGH** | Phase 3, 4, 5, 8 | **DURING Phase 3** |
| 32 | Open questions are blocking prerequisites | **HIGH** | Phase 0 | **BEFORE Phase 0** |
| 33 | String-sorted action IDs wrong order | **MEDIUM** | Phase 5 | **DURING Phase 5** |
| 34 | Next.js re-render storm | **MEDIUM** | Phase 6 | **DURING Phase 6** |
| 35 | SQLite checkpoint tampering | **MEDIUM** | Phase 2 | **DURING Phase 2** |
| 36 | SQLite lock contention | **MEDIUM** | Phase 2 | **DURING Phase 2** |
| 37 | Action explosion DoS | **MEDIUM** | Phase 5 | **DURING Phase 5** |
| 38 | MCP verification too late | **MEDIUM** | Phase 7 | **BEFORE Phase 7** |
| 39 | Reuse assumption unvalidated | **MEDIUM** | Phase 0 | **BEFORE Phase 0** |

---

## "Don't Ship This" Gate Checklist

The following conditions MUST be met before Phase 0 (Repo Skeleton & Contracts) begins:

### Gate 1: 🔴 Fix the Proxy SyntaxError
- [ ] `python -m py_compile C:\Users\arjun\.config\opencode\proxima-semantic-core.py` passes
- [ ] `python C:\Users\arjun\.config\opencode\proxima-semantic-core.py` boots and responds to `POST /v1/chat/completions` with valid response
- [ ] Proxy moved from port 8080 to 3210 (or 8080 confirmed free for orchestrator)
- **Evidence:** `curl http://127.0.0.1:3210/v1/chat/completions -d '{"model":"test","messages":[{"role":"user","content":"hi"}]}'` returns HTTP 200

### Gate 2: 🔴 Resolve OpenCode Dual-Runtime Conflict
- [ ] Binary decision documented: OpenCode stays as dev tool OR is fully removed
- [ ] If removed: `opencode.json` / `oh-my-openagent.json` updated
- [ ] If kept: architecture acknowledges dual-runtime, port conflict resolved
- [ ] All 11 agent configs have migration path
- **Evidence:** Signed-off decision document in repo root

### Gate 3: 🔴 Verify All Existing Python Components Are Runnable
- [ ] `proxima-semantic-core.py` — compiles AND boots (Gate 1)
- [ ] `executor.py` — `python -c "import ast; ast.parse(open(r'C:\Users\arjun\.config\opencode\executor.py').read())"`
- [ ] `checkpoint.py` — imports without error
- [ ] `start-llm-server.py` — boots AND `GET /v1/models` returns non-empty list with `local-coder`
- [ ] `graphify-mcp.py` — boots and responds to MCP handshake
- **Evidence:** Output of each command committed

### Gate 4: 🔴 Address the 5 Critical Security Holes
- [ ] Path traversal fix: all write paths canonicalize via `Path.resolve()` + `is_relative_to(workspace_root)`
- [ ] `shell=True` eliminated
- [ ] Symlink/junction check on all write targets
- [ ] Magic string `NEW_FILE_SENTINEL` replaced with structured metadata
- [ ] Checkpoint store keys changed from `path` to `(path, action_id)` composite keys
- **Evidence:** Updated Pydantic models + sanitizers in `shared/contracts.py`

### Gate 5: 🟡 Establish the Realistic Baseline
- [ ] Implementation plan updated: Phase 6 = 80-100h (or scoped V1), total = 250-290h with contingency, Phase -1 added
- [ ] Integration checkpoints after Phase 4, Phase 5, Phase 6
- [ ] All "Open Questions" reclassified as "Blocking Assumptions" with documented resolutions
- [ ] Tauri removal includes 2-week coexistence with fallback launcher
- **Evidence:** Revised implementation plan

---

## Summary Assessment

| Metric | Rating |
|--------|--------|
| Architectural Direction | Acceptable (Python FastAPI + Next.js is the right stack) |
| Security Posture | ❌ **Fails** — LLM output treated as trusted, no path sanitization, `shell=True` |
| Error Handling | ❌ **Fails** — exceptions escape to kill sessions, no retry/backoff, state loss on restart |
| Concurrency Safety | ❌ **Fails** — no write locks, snapshot collisions, stream contamination, wrong rollback order |
| Performance Feasibility | ⚠️ **Needs Work** — Windows spawn overhead must be pre-warmed, `ijson` may need replacement |
| Estimation Accuracy | ❌ **Fails** — Phase 6 off by 2-3x, no contingency, missing Phase -1 |
| Dependency Graph | ❌ **Fails** — Phase 3 depends on a dead service |
| Overall | ⛔ **Needs Major Revision Before Implementation** |
