"""
Proxima Agent 2.0 Launcher (backend/launcher.py)

Replaces start-servers.mjs.
Boots the full stack programmatically:
  1. Python Orchestrator (FastAPI on :8080)
  2. (Optional) Local LLM Mediator if managed
  3. (Optional) Next.js dev server

Usage:
    python backend/launcher.py              # full stack
    python backend/launcher.py --no-frontend # backend only
    python backend/launcher.py --no-llm      # skip LLM health check
"""

from __future__ import annotations

import asyncio
import logging
import os
import subprocess
import sys
import time

import uvicorn

logger = logging.getLogger("proxima.launcher")

BACKEND_PORT = 8080
LLM_PORT = 8081
PROXIMA_PORT = 3210
FRONTEND_PORT = 5173
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _check_port(port: int, service: str) -> bool:
    """Quick TCP check using Python socket."""
    import socket
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=2):
            logger.info("%s is already running on port %d", service, port)
            return True
    except (ConnectionRefusedError, OSError, TimeoutError):
        logger.info("%s not detected on port %d", service, port)
        return False


async def _wait_for_health(url: str, label: str, timeout: float = 15.0) -> bool:
    """Wait for an HTTP health endpoint to return 200."""
    import httpx
    deadline = time.monotonic() + timeout
    async with httpx.AsyncClient() as client:
        while time.monotonic() < deadline:
            try:
                r = await client.get(url)
                if r.status_code == 200:
                    logger.info("%s is healthy (%s)", label, url)
                    return True
            except httpx.RequestError:
                pass
            await asyncio.sleep(0.5)
    logger.warning("%s did not become healthy within %.0fs", label, timeout)
    return False


def launch():
    """Launch the Proxima Agent 2.0 stack."""
    import argparse
    parser = argparse.ArgumentParser(description="Proxima Agent 2.0 Launcher")
    parser.add_argument("--no-frontend", action="store_true", help="Skip frontend dev server")
    parser.add_argument("--no-llm", action="store_true", help="Skip LLM health check")
    parser.add_argument("--reload", action="store_true", help="Enable uvicorn reload (dev)")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(name)s] %(levelname)s %(message)s")

    logger.info("=" * 60)
    logger.info("Proxima Agent 2.0 — Starting Stack")
    logger.info("=" * 60)

    # ── Phase A: Check external services ──
    proxima_alive = _check_port(PROXIMA_PORT, "Proxima API Gate")
    if not args.no_llm:
        llm_alive = _check_port(LLM_PORT, "LLM Mediator")
        if not llm_alive:
            logger.warning(
                "LLM Mediator not found on %d. "
                "The Mediator compiles Proxima's strategy into JSON.", LLM_PORT
            )

    # ── Phase B: Start Backend (uvicorn) ──
    logger.info("Starting Python Orchestrator on 127.0.0.1:%d", BACKEND_PORT)
    backend_proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "backend.server:app",
         "--host", "127.0.0.1", "--port", str(BACKEND_PORT),
         *(("--reload",) if args.reload else ())],
        cwd=PROJECT_ROOT,
    )

    # ── Phase C: Wait for Backend ──
    asyncio.run(_wait_for_health(
        f"http://127.0.0.1:{BACKEND_PORT}/api/health",
        "Backend",
        timeout=20.0,
    ))

    # ── Phase D: Start Frontend (Vite) ──
    if not args.no_frontend:
        frontend_dir = os.path.join(PROJECT_ROOT, "frontend")
        if os.path.isdir(frontend_dir) and os.path.isfile(os.path.join(frontend_dir, "package.json")):
            logger.info("Starting frontend on 127.0.0.1:%d", FRONTEND_PORT)
            frontend_proc = subprocess.Popen(
                ["npx", "vite", "--host", "127.0.0.1", "--port", str(FRONTEND_PORT)],
                cwd=frontend_dir,
                shell=True,
            )
        else:
            logger.warning("Frontend directory not found; skipping.")

    logger.info("=" * 60)
    logger.info("Stack launched — Proxima Agent 2.0")
    logger.info("=" * 60)
    logger.info("  Frontend UI:  http://127.0.0.1:%d", FRONTEND_PORT)
    logger.info("  Backend API:  http://127.0.0.1:%d/api/health", BACKEND_PORT)
    logger.info("  WebSocket:    ws://127.0.0.1:%d/ws/stream", BACKEND_PORT)
    logger.info("")
    logger.info("  Expected external services:")
    logger.info("  Proxima API:   port %d (cloud brain)", PROXIMA_PORT)
    logger.info("  LLM Mediator:  port %d (local compiler)", LLM_PORT)
    logger.info("")
    logger.info("  The frontend will show an error banner about Proxima")
    logger.info("  until Proxima Desktop is running on port %d.", PROXIMA_PORT)
    logger.info("Press Ctrl+C to stop all services.")

    try:
        backend_proc.wait()
    except KeyboardInterrupt:
        logger.info("Shutting down...")
        backend_proc.terminate()


if __name__ == "__main__":
    launch()
