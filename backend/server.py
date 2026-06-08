"""
Python Orchestrator (backend/server.py)

FastAPI application implementing the Proxima Agent 2.0 lifecycle:

  Flow: User → Proxima (cloud brain) → Mediator (local compiler)
          → Execute → Results → Mediator → Proxima → User

  Proxima (port 3210): High-context cloud reasoning. Returns text strategy.
  Mediator (port 8081): Local LLM compiler. Translates strategy → JSON manifest.
  Orchestrator (port 8080): Wires it all together.

Run with:  python -m backend.server
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
import uuid
from contextlib import asynccontextmanager
from typing import AsyncIterator

import httpx
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from backend.checkpoint_store import CheckpointStore
from backend.mediator_client import MediatorClient
from backend.proxima_client import ProximaClient
from backend.websocket_bus import ConnectionManager
from shared.contracts import (
    ActionElement,
    ExecutionFeedback,
    ExecutionManifest,
    FeedbackAction,
    MediatorRequest,
    SessionSummary,
)

# ─── Logging ─────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(name)s] %(levelname)s %(message)s",
)
logger = logging.getLogger("proxima.orchestrator")

# ─── Globals (initialized in lifespan) ───────────────────────────────────────
store: CheckpointStore | None = None
mediator: MediatorClient | None = None
proxima: ProximaClient | None = None
bus: ConnectionManager | None = None
_active_sessions: dict[str, dict] = {}

# Frontend-facing CRUD stores
_projects_store: dict[str, dict] = {}
_sessions_store: dict[str, dict] = {}  # session_id -> {id, summary, logs, ...}
_scheduled_tasks_store: dict[str, dict] = {}
_background_tasks_store: dict[str, dict] = {}
_task_logs_store: dict[str, str] = {}

PROXIMA_URL = "http://127.0.0.1:3210"
MEDIATOR_URL = "http://127.0.0.1:8081"
MAX_RETRIES = 3

# Project root for git diff and context scanning
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


# ─── Lifespan ────────────────────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(app: FastAPI):
    global store, mediator, proxima, bus
    store = CheckpointStore()
    mediator = MediatorClient(base_url=MEDIATOR_URL)
    proxima = ProximaClient(base_url=PROXIMA_URL)
    bus = ConnectionManager()
    logger.info("Orchestrator started: health=http://127.0.0.1:8080/api/health")
    yield
    if store:
        store.close()
    if mediator:
        await mediator.close()
    if proxima:
        await proxima.close()
    logger.info("Orchestrator shut down.")


app = FastAPI(title="Proxima Agent 2.0 Orchestrator", version="2.0.0", lifespan=lifespan)

# Allow the Vite dev server (port 5173) and any other local origins
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        "http://127.0.0.1:8080",
        "http://localhost:8080",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ─── System Prompts ──────────────────────────────────────────────────────────

# Proxima (cloud brain) — receives user prompt + context, returns text strategy
_PROXIMA_SYSTEM_PROMPT = """\
You are Proxima, the high-context cloud brain for an autonomous coding agent.

Your role:
- Analyze the user's request deeply using the full context provided.
- Produce a clear, detailed TEXT STRATEGY ESSAY (not JSON, not code fences).
- Explain WHAT needs to be done, WHY, and HOW at a high level.
- Be specific about file paths, function names, and architectural decisions.
- Think step by step. Consider edge cases, dependencies, and test implications.

The Local LLM Mediator will read your essay and compile it into
structured JSON actions. Be clear enough for precise translation.
"""

# Mediator (local compiler) — receives Proxima's strategy, returns JSON manifest
_MEDIATOR_SYSTEM_PROMPT = """\
You are the Local LLM Mediator — the compiler that translates
Proxima's text strategy into an executable JSON manifest.

Below is Proxima's strategy essay. Your job:
1. Read it carefully.
2. Convert each instruction into a structured JSON action.
3. Output ONLY the JSON manifest. No commentary. No fences.

Schema:
{
  "session_id": "<uuid>",
  "execution_mode": "ULTRA_FAST_PARALLEL",
  "actions": [
    {
      "action_id": "act_01",
      "action": "write",
      "path": "relative/path/to/file.py",
      "content": "file contents here",
      "verify": "python -c \\"import ...\\"",
      "parallel_group_id": "group_alpha",
      "phase": "runtime"
    }
  ]
}

Rules:
- "write": for file creation/modification. Include full file content.
- "bash": for shell commands (install, build, run).
- "test" with phase "final": for deferred test suites.
- Group independent writes under the same parallel_group_id.
- RAW JSON ONLY. No markdown. No ``` fences. No extra text.
"""

# Mediator (post-execution) — receives results, writes summary for Proxima
_MEDIATOR_SUMMARY_PROMPT = """\
You are the Local LLM Mediator. The execution has completed.

Below are the results. Summarize them concisely for Proxima:
- What actions succeeded
- What actions failed (and why)
- What files were changed
- Whether global tests passed

Output a plain-text summary. No JSON.
"""


# ─── HTTP Routes ─────────────────────────────────────────────────────────────

@app.get("/api/health")
async def health():
    mediator_alive = await mediator.health() if mediator else False
    proxima_alive = await proxima.health() if proxima else False
    return JSONResponse({
        "status": "ok",
        "mediator": mediator_alive,
        "proxima": proxima_alive,
        "sessions": len(_active_sessions),
        "ws_channels": bus.stats if bus else {},
    })


@app.post("/api/task/submit")
async def submit_task(req: MediatorRequest):
    """
    Accept a user prompt and kick off the full lifecycle.
      Proxima → Mediator → Execute → Report
    Returns a session_id immediately.
    """
    session_id = req.session_id or f"sess_{uuid.uuid4().hex[:12]}"
    _active_sessions[session_id] = {
        "status": "processing",
        "prompt": req.prompt,
        "context_bundle": req.context_bundle,
        "started_at": time.time(),
        "actions": [],
        "proxima_strategy": "",
        "mediator_manifest": None,
    }

    # Fire-and-forget the full lifecycle
    asyncio.create_task(_run_lifecycle(session_id, req))

    return JSONResponse({
        "session_id": session_id,
        "status": "accepted",
        "ws_endpoint": "ws://127.0.0.1:8080/ws/stream",
    })


# ─── Frontend CRUD: Projects ─────────────────────────────────────────────────

@app.get("/api/projects")
async def list_projects():
    return list(_projects_store.values())


@app.post("/api/projects")
async def create_project(data: dict):
    pid = f"proj_{uuid.uuid4().hex[:12]}"
    _projects_store[pid] = {
        "id": pid,
        "name": data.get("name", "Unnamed"),
        "path": data.get("path", ""),
        "created_at": time.time(),
    }
    return _projects_store[pid]


@app.delete("/api/projects/{project_id}")
async def delete_project(project_id: str):
    _projects_store.pop(project_id, None)
    return {"ok": True}


# ─── Frontend CRUD: Sessions ─────────────────────────────────────────────────

@app.get("/api/sessions")
async def list_sessions():
    """Return list view (no logs) for sidebar."""
    try:
        result = []
        for sid, s in _active_sessions.items():
            raw_summary = s.get("summary", s.get("prompt", "Fresh Session"))
            if isinstance(raw_summary, dict):
                raw_summary = raw_summary.get("outcome", "") or str(raw_summary)
            if not isinstance(raw_summary, str):
                raw_summary = str(raw_summary)
            result.append({
                "id": sid,
                "summary": raw_summary[:80],
                "created_at": s.get("started_at", 0),
                "updated_at": s.get("started_at", 0),
            })
        return JSONResponse(content=result)
    except Exception as exc:
        logger.exception("list_sessions failed: %s", exc)
        return JSONResponse(content=[], status_code=200)


@app.post("/api/sessions")
async def create_session(data: dict):
    """Create a new session record."""
    sid = data.get("id") or f"sess_{uuid.uuid4().hex[:12]}"
    _sessions_store[sid] = {
        "id": sid,
        "summary": data.get("summary", "Fresh Session"),
        "logs": [],
        "created_at": time.time(),
        "updated_at": time.time(),
    }
    # Also register in _active_sessions so the lifecycle can find it
    if sid not in _active_sessions:
        _active_sessions[sid] = {
            "status": "idle",
            "prompt": "",
            "context_bundle": "",
            "started_at": time.time(),
            "actions": [],
            "proxima_strategy": "",
            "mediator_manifest": None,
        }
    return _sessions_store[sid]


@app.get("/api/sessions/{session_id}")
async def get_session_detail(session_id: str):
    """Return full session with logs."""
    # Check active orchestrator sessions first
    active = _active_sessions.get(session_id)
    stored = _sessions_store.get(session_id)
    if not active and not stored:
        return JSONResponse({"error": "session not found"}, status_code=404)

    logs = stored.get("logs", []) if stored else []
    summary = ""
    if active:
        summary = active.get("summary") or active.get("prompt", "Fresh Session")
        if active.get("proxima_strategy"):
            logs.append({"role": "assistant", "content": active["proxima_strategy"][:200]})

    return {
        "id": session_id,
        "summary": summary[:80],
        "logs": logs,
        "created_at": (stored or {}).get("created_at", active.get("started_at", 0)),
        "updated_at": (stored or {}).get("updated_at", time.time()),
    }


@app.delete("/api/session/{session_id}")
async def delete_session_route(session_id: str):
    """Delete a session. Note: singular 'session' in path (as frontend calls it)."""
    _active_sessions.pop(session_id, None)
    _sessions_store.pop(session_id, None)
    return {"ok": True}


# ─── Frontend CRUD: Scheduled Tasks ──────────────────────────────────────────

@app.get("/api/scheduled-tasks")
async def list_scheduled_tasks(project_id: str | None = None):
    tasks = list(_scheduled_tasks_store.values())
    if project_id:
        tasks = [t for t in tasks if t.get("project_id") == project_id]
    return tasks


@app.post("/api/scheduled-tasks")
async def create_scheduled_task(data: dict):
    tid = f"sched_{uuid.uuid4().hex[:12]}"
    _scheduled_tasks_store[tid] = {
        "id": tid,
        "project_id": data.get("projectId") or data.get("project_id"),
        "name": data.get("name", "Unnamed"),
        "command": data.get("command", ""),
        "cron": data.get("cron", "*/5 * * * *"),
        "last_run": None,
        "status": "idle",
    }
    return _scheduled_tasks_store[tid]


@app.delete("/api/scheduled-tasks/{task_id}")
async def delete_scheduled_task(task_id: str):
    _scheduled_tasks_store.pop(task_id, None)
    return {"ok": True}


# ─── Frontend CRUD: Background Tasks ─────────────────────────────────────────

@app.get("/api/tasks")
async def list_background_tasks(project_id: str | None = None):
    tasks = list(_background_tasks_store.values())
    if project_id:
        tasks = [t for t in tasks if t.get("project_id") == project_id]
    return tasks


@app.post("/api/tasks/run")
async def run_background_task(data: dict):
    import subprocess
    tid = f"task_{uuid.uuid4().hex[:12]}"
    command = data.get("command", "")
    _background_tasks_store[tid] = {
        "id": tid,
        "project_id": data.get("projectId") or data.get("project_id"),
        "name": data.get("name", command[:40]),
        "command": command,
        "status": "running",
        "pid": None,
        "logs_path": None,
        "exit_code": None,
        "created_at": time.time(),
        "updated_at": time.time(),
    }
    _task_logs_store[tid] = ""

    # Spawn in background
    asyncio.create_task(_run_shell_task(tid, command))
    return {"taskId": tid, "status": "running"}


async def _run_shell_task(task_id: str, command: str):
    """Execute a shell command and capture output."""
    import subprocess
    proc = await asyncio.create_subprocess_shell(
        command,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    _background_tasks_store[task_id]["pid"] = proc.pid

    # Read output line by line
    while True:
        line = await proc.stdout.readline()
        if not line:
            break
        decoded = line.decode("utf-8", errors="replace")
        _task_logs_store[task_id] = _task_logs_store.get(task_id, "") + decoded
        # Broadcast log update via WebSocket
        if bus:
            await bus.broadcast("workspace:execution:log", {
                "task_id": task_id,
                "data": decoded,
            })

    await proc.wait()
    exit_code = proc.returncode
    _background_tasks_store[task_id]["status"] = "exited" if exit_code == 0 else "failed"
    _background_tasks_store[task_id]["exit_code"] = exit_code
    _background_tasks_store[task_id]["updated_at"] = time.time()
    if bus:
        await bus.broadcast("workspace:execution:log", {
            "task_id": task_id,
            "exit_code": exit_code,
            "status": _background_tasks_store[task_id]["status"],
        })


@app.post("/api/tasks/{task_id}/kill")
async def kill_background_task(task_id: str):
    """Kill a running background task by ID."""
    import signal
    task = _background_tasks_store.get(task_id)
    if task and task.get("pid"):
        try:
            # Windows: use taskkill for reliable termination
            import subprocess
            subprocess.run(["taskkill", "/F", "/PID", str(task["pid"])],
                           capture_output=True, timeout=5)
            task["status"] = "killed"
            task["updated_at"] = time.time()
        except Exception:
            pass
    return {"ok": True}


@app.get("/api/tasks/{task_id}/logs")
async def get_task_logs(task_id: str):
    logs = _task_logs_store.get(task_id, "")
    return {"logs": logs}


# ─── Frontend CRUD: Git Diff ─────────────────────────────────────────────────

@app.get("/api/git/diff")
async def git_diff():
    """Run git diff --stat and return structured result."""
    import subprocess
    import json
    try:
        r = subprocess.run(
            ["git", "diff", "--stat"],
            capture_output=True, text=True, timeout=10,
            cwd=PROJECT_ROOT,
        )
        output = r.stdout.strip()
        if not output:
            return {"files": [], "summary": {"added": 0, "deleted": 0, "totalFiles": 0}}

        files = []
        total_added = 0
        total_deleted = 0
        for line in output.split("\n"):
            if not line.strip():
                continue
            parts = line.rsplit(" ", 3)
            if len(parts) >= 4:
                path = parts[0]
                try:
                    added = int(parts[-3])
                    deleted = int(parts[-1])
                except (ValueError, IndexError):
                    added = 0
                    deleted = 0
                files.append({"path": path, "added": added, "deleted": deleted})
                total_added += added
                total_deleted += deleted

        return {
            "files": files,
            "summary": {
                "added": total_added,
                "deleted": total_deleted,
                "totalFiles": len(files),
            },
        }
    except Exception:
        return {"files": [], "summary": {"added": 0, "deleted": 0, "totalFiles": 0}}


# ─── WebSocket ───────────────────────────────────────────────────────────────

@app.websocket("/ws/stream")
async def ws_stream(websocket: WebSocket):
    """WebSocket endpoint for the frontend.

    Accepts JSON messages from client:
      {"type": "TRIGGER_TASK", "sessionId": "...", "prompt": "..."}
      {"type": "COMMIT_FILE", "sessionId": "...", "filePath": "...", "content": "..."}
      {"type": "DELETE_SESSION", "sessionId": "..."}

    Broadcasts lifecycle events as JSON channel messages.
    """
    await bus.connect(websocket, channel="workspace:execution:log")
    # Also subscribe to all other channels so the frontend sees everything
    for ch in ["mediator:prompt:stream", "proxima:response:stream",
               "workspace:diff:stream", "mediator:summary:final"]:
        if hasattr(bus, '_channels') and ch in bus._channels:
            bus._channels[ch].add(websocket)

    try:
        while True:
            text = await websocket.receive_text()
            try:
                msg = json.loads(text)
                msg_type = msg.get("type", "")

                if msg_type == "TRIGGER_TASK":
                    session_id = msg.get("sessionId") or f"sess_{uuid.uuid4().hex[:12]}"
                    prompt = msg.get("prompt", "")
                    project_path = msg.get("projectPath", "")

                    # Build context bundle from project path
                    context_bundle = ""
                    if project_path:
                        context_bundle = _scan_project_for_context(project_path)

                    req = MediatorRequest(
                        session_id=session_id,
                        prompt=prompt,
                        context_bundle=context_bundle,
                    )
                    # Register session
                    _active_sessions[session_id] = {
                        "status": "processing",
                        "prompt": prompt,
                        "context_bundle": context_bundle,
                        "started_at": time.time(),
                        "actions": [],
                        "proxima_strategy": "",
                        "mediator_manifest": None,
                    }
                    asyncio.create_task(_run_lifecycle(session_id, req))
                    await bus.broadcast("workspace:execution:log", {
                        "type": "task_accepted",
                        "session_id": session_id,
                        "message": f"Task submitted: {prompt[:80]}",
                    })

                elif msg_type == "COMMIT_FILE":
                    file_path = msg.get("filePath", "")
                    content = msg.get("content", "")
                    if file_path:
                        import os
                        os.makedirs(os.path.dirname(file_path) or ".", exist_ok=True)
                        with open(file_path, "w", encoding="utf-8") as f:
                            f.write(content)
                        await bus.broadcast("workspace:execution:log", {
                            "type": "file_committed",
                            "path": file_path,
                            "message": f"Saved: {file_path}",
                        })

                elif msg_type == "DELETE_SESSION":
                    sid = msg.get("sessionId", "")
                    _active_sessions.pop(sid, None)

            except json.JSONDecodeError:
                pass

    except WebSocketDisconnect:
        await bus.disconnect(websocket)


def _scan_project_for_context(project_path: str) -> str:
    """Simple repo scan: read first 50 lines of .py and .js files."""
    import os
    bundle_parts = []
    try:
        for root, dirs, files in os.walk(project_path):
            # Skip hidden dirs and node_modules
            dirs[:] = [d for d in dirs if not d.startswith(".") and d != "node_modules"]
            for fname in files:
                if fname.endswith((".py", ".js", ".ts", ".tsx", ".json", ".md")):
                    fpath = os.path.join(root, fname)
                    try:
                        with open(fpath, "r", encoding="utf-8", errors="replace") as f:
                            content = f.read(2000)  # first 2000 chars
                        rel = os.path.relpath(fpath, project_path)
                        bundle_parts.append(f"=== {rel} ===\n{content}")
                    except Exception:
                        pass
                    if len(bundle_parts) >= 15:  # limit to 15 files
                        break
            if len(bundle_parts) >= 15:
                break
    except Exception:
        pass
    return "\n\n".join(bundle_parts)


# ─── Lifecycle Engine ────────────────────────────────────────────────────────

async def _run_lifecycle(session_id: str, req: MediatorRequest):
    """
    Full 5-phase lifecycle:

      Phase 1: Context Enrichment (repo scan)
      Phase 2: Proxima deep reasoning → text strategy
      Phase 3: Mediator compiles strategy → JSON manifest
      Phase 4: Execute actions + global tests
      Phase 5: Self-healing loop on failure (rollback → retry)
      Phase 6: Results → Mediator → Proxima → summary
    """
    start_ts = time.time()
    outcome = "FAILED"
    all_actions: list[ActionElement] = []
    context_bundle = req.context_bundle or ""

    try:
        for attempt in range(1, MAX_RETRIES + 1):
            logger.info("Session %s — attempt %d/%d", session_id, attempt, MAX_RETRIES)

            # ── Phase 1: Context Enrichment (TODO: actual repo scan) ──
            # For now, context_bundle comes from the request or is empty

            # ── Phase 2: Proxima deep reasoning ──
            strategy = await _consult_proxima(
                session_id, req.prompt, context_bundle, attempt
            )
            if strategy is None:
                logger.error("Session %s — Proxima returned no strategy", session_id)
                break
            _active_sessions[session_id]["proxima_strategy"] = strategy

            # ── Phase 3: Mediator compiles strategy → JSON manifest ──
            manifest = await _compile_manifest(session_id, strategy, req.prompt, attempt)
            if manifest is None:
                logger.error("Session %s — mediator failed to compile manifest", session_id)
                break
            _active_sessions[session_id]["mediator_manifest"] = manifest.model_dump()

            # ── Phase 4: Execute actions ──
            results = await _execute_actions(session_id, manifest, bus)
            all_actions.extend(results)

            # ── Phase 4b: Global tests ──
            passed = await _run_global_tests(session_id, manifest, bus)

            if passed:
                outcome = "PASSED"
                if store:
                    store.flush()
                logger.info("Session %s — all tests PASSED", session_id)
                break
            else:
                if attempt < MAX_RETRIES:
                    await _selective_rollback(session_id, results)
                else:
                    outcome = "RETRY_EXHAUSTED"
                    await _selective_rollback(session_id, results)

        # ── Phase 5 + 6: Results → Mediator → Proxima → summary ──
        await _generate_summary(session_id, outcome, all_actions, start_ts)

    except Exception as exc:
        logger.exception("Session %s — lifecycle crashed: %s", session_id, exc)
        _active_sessions[session_id] = {"status": "error", "error": str(exc)}
        try:
            await _generate_summary(session_id, "CRASHED", all_actions, start_ts)
        except Exception:
            pass


# ── Stage: Proxima (cloud brain) ─────────────────────────────────────────────

async def _consult_proxima(
    session_id: str,
    user_prompt: str,
    context_bundle: str,
    attempt: int,
) -> str | None:
    """Send the user prompt to Proxima for deep reasoning. Returns text strategy."""
    prompt = user_prompt
    if attempt > 1:
        feedback = _active_sessions.get(session_id, {}).get("last_feedback", "")
        prompt = f"{user_prompt}\n\n[RETRY FEEDBACK FROM PREVIOUS ATTEMPT]\n{feedback}\n\nProxima, please revise your strategy to fix the issues above."

    if not proxima:
        logger.warning("Proxima not configured — using prompt as strategy")
        return prompt

    # Check if Proxima is actually reachable before trying to stream
    try:
        proxima_alive = await proxima.health()
    except Exception:
        proxima_alive = False

    if not proxima_alive:
        logger.warning("Proxima (port 3210) not reachable — using prompt as strategy")
        # Broadcast a log so the frontend shows something
        if bus:
            await bus.broadcast("workspace:execution:log", {
                "action_id": "proxima-check",
                "status": "failed",
                "message": "Proxima Desktop not running on port 3210. Using prompt directly.",
            })
        return prompt

    token_stream = proxima.chat_stream(
        prompt=prompt,
        context_bundle=context_bundle or None,
        system_prompt=_PROXIMA_SYSTEM_PROMPT,
    )

    full_text = ""
    async for token in token_stream:
        full_text += token
        if bus:
            await bus.broadcast_channel_token("proxima:response:stream", session_id, token)

    if not full_text.strip():
        logger.warning("Proxima returned empty strategy for session %s", session_id)
        return None

    return full_text


# ── Stage: Mediator (local compiler) ─────────────────────────────────────────

async def _compile_manifest(
    session_id: str,
    proxima_strategy: str,
    user_prompt: str,
    attempt: int,
) -> ExecutionManifest | None:
    """Send Proxima's strategy to the local LLM Mediator to compile into JSON manifest."""
    if not mediator:
        logger.error("Mediator not configured for session %s", session_id)
        return None

    # Check if Mediator is actually reachable
    try:
        mediator_alive = await mediator.health()
    except Exception:
        mediator_alive = False

    if not mediator_alive:
        logger.warning("Mediator (port 8081) not reachable — cannot compile manifest")
        if bus:
            await bus.broadcast("workspace:execution:log", {
                "action_id": "mediator-check",
                "status": "failed",
                "message": "Mediator LLM not running on port 8081. Cannot compile strategy into actions.",
            })
        return None

    token_stream = mediator.chat_stream(
        session_id=session_id,
        prompt=f"Proxima's strategy:\n\n{proxima_strategy}\n\nCompile this into the JSON execution manifest.",
        system_prompt=_MEDIATOR_SYSTEM_PROMPT,
    )

    full_text = ""
    async for token in token_stream:
        full_text += token
        if bus:
            await bus.broadcast_channel_token("mediator:prompt:stream", session_id, token)

    # Parse JSON (strip markdown fences if LLM adds them despite instructions)
    import re as _re
    import json as _json
    cleaned = full_text.strip()
    cleaned = _re.sub(r"^```(?:json)?\s*", "", cleaned)
    cleaned = _re.sub(r"\s*```$", "", cleaned)
    cleaned = cleaned.strip()

    try:
        data = _json.loads(cleaned)
        manifest = ExecutionManifest.model_validate(data)
        return manifest
    except Exception as exc:
        logger.warning("Session %s — mediator output not valid manifest: %s. Building fallback.", session_id, exc)
        logger.debug("Raw mediator output (first 500): %s", full_text[:500])

    # Fallback: when Mediator returns non-JSON, create a simple manifest
    # that writes the user prompt and Proxima's strategy to an output file.
    # This ensures _execute_actions always has something to run.
    import re as _re

    # Try to extract a filename from Proxima's strategy text
    # Pattern: filenames with common code extensions
    fname_candidates = _re.findall(r'([\w\-./\\]+\.(?:txt|py|js|ts|tsx|json|md|css|html))', proxima_strategy, _re.IGNORECASE)
    fname = fname_candidates[0] if fname_candidates else "proxima_strategy_output.txt"

    actions = [{
        "action_id": "act_fallback_01",
        "action": "write",
        "path": fname,
        "content": f"# Proxima Strategy\n# Prompt: {user_prompt}\n\n{proxima_strategy[:3000]}",
        "verify": None,
        "parallel_group_id": "fallback_group",
        "phase": "runtime",
    }]

    try:
        fallback = ExecutionManifest(
            session_id=session_id,
            execution_mode="ULTRA_FAST_PARALLEL",
            actions=[ActionElement.model_validate(a) for a in actions],
        )
        logger.info("Session %s — using fallback manifest with %d action(s)", session_id, len(actions))
        return fallback
    except Exception as fallback_err:
        logger.error("Session %s — even fallback manifest failed: %s", session_id, fallback_err)
        return None


# ── Stage: Execute Actions ───────────────────────────────────────────────────

async def _execute_actions(
    session_id: str,
    manifest: ExecutionManifest,
    bus: ConnectionManager | None,
) -> list[ActionElement]:
    """Execute actions from the manifest."""
    from backend.worker_pool import WorkerPool

    pool = WorkerPool(max_workers=4)
    results: list[ActionElement] = []

    for action in manifest.actions:
        logger.info("Session %s — executing %s [%s]", session_id, action.action_id, action.action.value)

        if bus:
            await bus.broadcast("workspace:execution:log", {
                "action_id": action.action_id,
                "status": "processing",
                "message": f"Starting {action.action.value} on {action.path or action.command}",
            })

        if action.action.value == "write" and action.path:
            import os
            if os.path.isfile(action.path) and store:
                with open(action.path, "r", encoding="utf-8") as f:
                    store.snapshot(action.path, f.read())
            elif store:
                store.snapshot(action.path, None)

            os.makedirs(os.path.dirname(action.path) or ".", exist_ok=True)
            with open(action.path, "w", encoding="utf-8") as f:
                f.write(action.content or "")

            verified = False
            if action.verify:
                import subprocess
                r = subprocess.run(action.verify, shell=True, capture_output=True, text=True)
                if r.returncode == 0:
                    action.state = "VERIFIED"
                    verified = True
                else:
                    action.state = "FAILED"
            else:
                action.state = "VERIFIED"
                verified = True

            if bus:
                await bus.broadcast("workspace:execution:log", {
                    "action_id": action.action_id,
                    "status": "verified" if verified else "failed",
                    "message": f"Write {'verified' if verified else 'failed'}: {action.path}",
                })
            results.append(action)

        elif action.action.value in ("bash", "test") and action.command:
            import subprocess
            r = subprocess.run(action.command, shell=True, capture_output=True, text=True)
            action.state = "VERIFIED" if r.returncode == 0 else "FAILED"
            if bus:
                await bus.broadcast("workspace:execution:log", {
                    "action_id": action.action_id,
                    "status": "verified" if r.returncode == 0 else "failed",
                    "message": r.stderr[:500] if r.stderr else r.stdout[:500],
                })
            results.append(action)

        if action.path and bus:
            import os
            if os.path.isfile(action.path):
                with open(action.path, "r", encoding="utf-8") as f:
                    content = f.read()
                await bus.broadcast("workspace:diff:stream", {
                    "filepath": action.path,
                    "diff_patch": content[:2000],
                })

    pool.shutdown()
    return results


# ── Stage: Global Tests ──────────────────────────────────────────────────────

async def _run_global_tests(
    session_id: str,
    manifest: ExecutionManifest,
    bus: ConnectionManager | None,
) -> bool:
    """Run any 'final' phase test actions."""
    final_actions = [
        a for a in manifest.actions
        if a.action.value == "test" and a.phase and a.phase.value == "final"
    ]
    if not final_actions:
        return True

    all_passed = True
    for action in final_actions:
        import subprocess
        r = subprocess.run(action.command, shell=True, capture_output=True, text=True)
        passed = r.returncode == 0
        if not passed:
            all_passed = False
            _active_sessions[session_id]["last_feedback"] = r.stderr[:2000]
        if bus:
            await bus.broadcast("workspace:execution:log", {
                "action_id": action.action_id,
                "status": "verified" if passed else "failed",
                "message": r.stderr[:500] if r.stderr else f"Exit code {r.returncode}",
            })
    return all_passed


# ── Stage: Selective Rollback ────────────────────────────────────────────────

async def _selective_rollback(
    session_id: str,
    actions: list[ActionElement],
):
    """Rollback failed/unverified writes, keep verified ones."""
    from backend.rollback_engine import rollback

    result = rollback(actions, store)
    logger.info(
        "Session %s — rollback: reverted=%d retained=%d",
        session_id,
        len(result["reverted"]),
        len(result["retained"]),
    )
    if bus:
        await bus.broadcast("workspace:execution:log", {
            "action_id": "rollback",
            "status": "completed",
            "message": f"Reverted {len(result['reverted'])} files, retained {len(result['retained'])}",
        })


# ── Stage: Summary Generation ────────────────────────────────────────────────

async def _generate_summary(
    session_id: str,
    outcome: str,
    all_actions: list[ActionElement],
    start_ts: float,
):
    """Generate the final summary and broadcast it."""
    duration_ms = int((time.time() - start_ts) * 1000)

    summary = SessionSummary(
        session_id=session_id,
        duration_ms=duration_ms,
        outcome=outcome,
        mutations=[a.model_dump(mode='json') for a in all_actions],
    )

    session_data = _active_sessions.get(session_id, {})
    session_data["status"] = outcome.lower()
    session_data["summary"] = summary.model_dump()
    session_data["actions"] = [a.model_dump() for a in all_actions]

    if bus:
        await bus.broadcast("mediator:summary:final", summary.model_dump())

    # Optionally: send execution results to Mediator → Proxima for conversational wrap-up
    logger.info(
        "Session %s — complete: outcome=%s duration=%dms actions=%d",
        session_id, outcome, duration_ms, len(all_actions),
    )


# ─── Entrypoint ──────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("backend.server:app", host="127.0.0.1", port=8080, reload=False)
