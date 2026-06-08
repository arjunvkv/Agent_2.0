"""
Proxima Agent 2.0 — Discord Bot (backend/discord_bot.py)

Flow:
  User → Proxima (cloud AI, auto-selects best provider) → strategy text
       → Mediator (local LLM) analyzes & decides:
           - CHAT → just respond conversationally
           - ACTIONS → compile JSON manifest → execute in workspace/

Commands:
  /ask <prompt>  — Full pipeline
  /status        — Last session
  /recent        — Last 5 sessions

Requires:
  DISCORD_BOT_TOKEN, DISCORD_GUILD_ID (optional)
  Proxima Desktop :3210, Mediator LLM :8081
"""

from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import time
import uuid
from typing import Optional

import discord
from discord import app_commands
from discord.ext import commands

from backend.mediator_client import MediatorClient
from backend.proxima_client import ProximaClient
from shared.contracts import ActionElement, ActionState, ActionType, ExecutionManifest

# ─── Logging ───────────────────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(name)s] %(levelname)s %(message)s",
)
logger = logging.getLogger("proxima.discord_bot")

# ─── System Prompts ────────────────────────────────────────────────────────

_PROXIMA_SYSTEM_PROMPT = """\
You are Proxima, the high-context cloud brain for an autonomous agent.
Analyze the user's request deeply and produce a detailed TEXT STRATEGY.
Explain WHAT, WHY, and HOW — be specific about file paths and architecture.
The Local LLM Mediator will read your essay and decide what to do next.
"""

_MEDIATOR_ANALYZER_PROMPT = """\
You are the Mediator — an autonomous analyst and executor.

You receive Proxima's strategy below. Your job is to ANALYZE it and decide:

**Option A — CHAT**: If Proxima's response is purely conversational
(explaining something, answering a question, giving advice with no file actions),
then output your summary/response starting with: CHAT:

**Option B — ACTIONS**: If Proxima describes file creation, modification,
or any code/coding task, then compile a JSON ExecutionManifest.

ExecutionManifest schema:
{
  "session_id": "<uuid>",
  "execution_mode": "ULTRA_FAST_PARALLEL",
  "actions": [
    {
      "action_id": "act_01",
      "action": "write",
      "path": "relative/path/to/file.py",
      "content": "full file contents here",
      "verify": null
    }
  ]
}

Rules:
- "write": for file creation. Include FULL file content.
- "bash": for shell commands.
- Output RAW JSON ONLY for Option B. No markdown fences.
- For Option A, start with CHAT: then your natural response.

Think carefully. If the strategy mentions ANY file paths or code changes,
use Option B. Otherwise use Option A.
"""

_WORKSPACE_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "workspace"
)
_MAX_MSG_LEN = 1900

_proxima_client: ProximaClient | None = None
_mediator_client: MediatorClient | None = None
_GUILD_ID: int | None = None
_sessions: dict[str, dict] = {}


def _truncate(text: str, length: int = 200) -> str:
    return text[:length-3] + "..." if len(text) > length else text


def _parse_mediator_output(
    session_id: str,
    raw: str,
) -> tuple[str, ExecutionManifest | None]:
    """Parse Mediator output. Returns (response_text, manifest_or_None)."""
    cleaned = raw.strip()

    # Option A — CHAT
    if cleaned.upper().startswith("CHAT:"):
        return cleaned[5:].strip(), None  # noqa

    # Option B — try JSON
    cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
    cleaned = re.sub(r"\s*```$", "", cleaned)
    cleaned = cleaned.strip()
    try:
        data = json.loads(cleaned)
        manifest = ExecutionManifest.model_validate(data)
        # Rewrite paths into workspace/
        for a in manifest.actions:
            if a.path and not a.path.startswith(_WORKSPACE_DIR):
                a.path = os.path.join(_WORKSPACE_DIR, a.path.lstrip("/\\").lstrip(".\\"))
        return "manifest", manifest
    except Exception:
        pass

    # Fallback — treat as chat
    return raw.strip(), None


def _build_fallback_manifest(session_id: str, strategy: str, prompt: str) -> ExecutionManifest | None:
    """When Mediator is unavailable, extract filename from strategy."""
    fnames = re.findall(
        r"([\w\-./\\]+\.(?:txt|py|js|ts|tsx|json|md|css|html))",
        strategy, re.IGNORECASE,
    )
    fname = fnames[0] if fnames else "proxima_output.txt"
    fpath = os.path.join(_WORKSPACE_DIR, os.path.basename(fname))
    try:
        return ExecutionManifest(
            session_id=session_id,
            actions=[ActionElement(
                action_id="act_01",
                action=ActionType.write,
                path=fpath,
                content=f"# Proxima Strategy\n# {prompt}\n\n{strategy}",
                state=ActionState.PENDING,
            )],
        )
    except Exception:
        return None


async def _execute(manifest: ExecutionManifest) -> list[ActionElement]:
    """Execute manifest actions. Returns results with states."""
    results = []
    os.makedirs(_WORKSPACE_DIR, exist_ok=True)
    for a in manifest.actions:
        if a.action == ActionType.write and a.path:
            os.makedirs(os.path.dirname(a.path) or _WORKSPACE_DIR, exist_ok=True)
            with open(a.path, "w", encoding="utf-8") as f:
                f.write(a.content or "")
            a.state = ActionState.VERIFIED
            logger.info("Wrote %s", a.path)
            results.append(a)
        elif a.action in (ActionType.bash, ActionType.test) and a.command:
            r = subprocess.run(a.command, shell=True, capture_output=True, text=True)
            a.state = ActionState.VERIFIED if r.returncode == 0 else ActionState.FAILED
            results.append(a)
    return results


# ─── Bot Setup ─────────────────────────────────────────────────────────────

intents = discord.Intents.default()
intents.message_content = True
bot = commands.Bot(command_prefix="!", intents=intents)
tree = bot.tree


@bot.event
async def on_connect():
    global _proxima_client, _mediator_client, _GUILD_ID
    _proxima_client = ProximaClient(base_url="ws://127.0.0.1:3210", http_url="http://127.0.0.1:3210")
    _mediator_client = MediatorClient(base_url="http://127.0.0.1:8081")
    raw = os.environ.get("DISCORD_GUILD_ID", "")
    _GUILD_ID = int(raw) if raw.strip() else None
    logger.info("Clients initialized%s", f" — guild={_GUILD_ID}" if _GUILD_ID else "")


@bot.event
async def on_ready():
    logger.info("Logged in as %s", bot.user)
    if _GUILD_ID:
        g = discord.Object(id=_GUILD_ID)
        tree.copy_global_to(guild=g)
        await tree.sync(guild=g)
    else:
        await tree.sync()
    cmds = [c.name for c in tree.get_commands()]
    print(f"[Online] {bot.user} — Commands: {cmds}")


async def _guild_guard(interaction: discord.Interaction) -> bool:
    if _GUILD_ID is not None and interaction.guild_id != _GUILD_ID:
        await interaction.response.send_message("Restricted server.", ephemeral=True)
        return False
    return True


tree.interaction_check = _guild_guard


async def _edit(msg: discord.Message, content: str):
    """Safely edit a Discord message, handling truncation."""
    if len(content) > _MAX_MSG_LEN:
        content = content[:_MAX_MSG_LEN] + "\n...*(truncated)*"
    try:
        await msg.edit(content=content)
    except discord.HTTPException:
        pass


# ─── /ask ───────────────────────────────────────────────────────────────────

@tree.command(name="ask", description="Consult Proxima + Mediator AI pipeline")
@app_commands.describe(prompt="What do you want?")
async def cmd_ask(interaction: discord.Interaction, prompt: str):
    """
    Flow:
      1. Proxima (cloud) → strategy text
      2. Mediator (local) analyzes → decides CHAT or ACTIONS
      3. If CHAT → show response
      4. If ACTIONS → execute manifest → show results
    """
    await interaction.response.defer(ephemeral=False)
    msg = await interaction.original_response()
    sid = f"sess_{uuid.uuid4().hex[:12]}"
    t0 = time.time()
    _sessions[sid] = {"prompt": prompt, "started_at": t0}

    try:
        # ── 1. Proxima ────────────────────────────────────────────────────
        await _edit(msg, "**Proxima** — consulting cloud AI...")
        strategy = ""
        try:
            alive = _proxima_client and await _proxima_client.health()
        except Exception:
            alive = False

        if not alive:
            await _edit(msg, "⚠️ Proxima unavailable. Make sure Proxima Desktop is running.")
            _sessions[sid]["status"] = "failed"
            return

        last_up = time.time()
        async for tok in _proxima_client.chat_stream(prompt=prompt, system_prompt=_PROXIMA_SYSTEM_PROMPT):
            strategy += tok
            if time.time() - last_up > 2.0:
                last_up = time.time()
                await _edit(msg, f"**Proxima** — thinking... ({len(strategy)} chars)\n```\n{_truncate(strategy, 250)}\n```")

        if not strategy.strip():
            await _edit(msg, "❌ Proxima returned empty.")
            return

        # ── 2. Mediator analyzes ──────────────────────────────────────────
        await _edit(msg, f"**Proxima** — strategy received.\n**Mediator** — analyzing & deciding...")

        mediator_raw = ""
        try:
            alive_m = _mediator_client and await _mediator_client.health()
        except Exception:
            alive_m = False

        if alive_m:
            last_up = time.time()
            async for tok in _mediator_client.chat_stream(
                session_id=sid,
                prompt=f"Proxima's strategy:\n\n{strategy}\n\nAnalyze and decide: CHAT or ACTIONS?",
                system_prompt=_MEDIATOR_ANALYZER_PROMPT,
            ):
                mediator_raw += tok
                if time.time() - last_up > 2.0:
                    last_up = time.time()
                    await _edit(msg, f"**Mediator** — analyzing... ({len(mediator_raw)} chars)\n```\n{_truncate(mediator_raw, 200)}\n```")
        else:
            logger.info("Mediator unavailable — using fallback")
            # No Mediator → use regex heuristic + fallback manifest
            if re.search(r'[\w\-./\\]+\.(?:py|js|ts|txt|json|md|css|html)', strategy, re.IGNORECASE):
                manifest = _build_fallback_manifest(sid, strategy, prompt)
                if manifest:
                    await _edit(msg, f"⚙️ **Mediator unavailable.** Using fallback — executing {len(manifest.actions)} action(s)...")
                    results = await _execute(manifest)
                    await _show_results(msg, sid, results, t0)
                    return
            await _edit(msg, f"**Proxima says:**\n\n{strategy[:1800]}")
            _sessions[sid]["status"] = "completed"
            return

        # ── 3. Parse Mediator decision ────────────────────────────────────
        response_text, manifest = _parse_mediator_output(sid, mediator_raw)

        if manifest is None:
            # CHAT — just respond
            await _edit(msg, f"**Proxima + Mediator:**\n\n{response_text[:1800]}")
            _sessions[sid].update({"status": "completed", "type": "chat"})
            return

        # ACTIONS — execute
        await _edit(msg, f"✅ **Manifest compiled** — {len(manifest.actions)} action(s)\n⚙️ Executing in workspace/...")
        results = await _execute(manifest)
        await _show_results(msg, sid, results, t0)

    except Exception as exc:
        logger.exception("Crash")
        await _edit(msg, f"💥 **Error:** `{_truncate(str(exc), 200)}`")
        _sessions[sid]["status"] = "crashed"


async def _show_results(msg: discord.Message, sid: str, results: list[ActionElement], t0: float):
    """Show execution results in Discord."""
    outcome = "PASSED" if all(a.state == ActionState.VERIFIED for a in results) else "FAILED"
    dur = int((time.time() - t0) * 1000)
    lines = [
        f"{'✅' if outcome == 'PASSED' else '❌'} **Pipeline {outcome}** — {dur}ms",
        "",
        "**Actions:**",
    ]
    for a in results:
        icon = "✅" if a.state == ActionState.VERIFIED else "❌"
        loc = a.path.replace(_WORKSPACE_DIR, "workspace") if a.path else (a.command or "")
        lines.append(f"{icon} `{a.action_id}` — {loc}")

    files = [
        a.path for a in results
        if a.path and a.state == ActionState.VERIFIED and os.path.isfile(a.path)
    ]
    if files:
        lines.append("")
        lines.append("**Files (workspace/):**")
        for fp in files:
            rel = fp.replace(_WORKSPACE_DIR, "workspace")
            lines.append(f"📄 `{rel}` ({os.path.getsize(fp)}b)")

    content = "\n".join(lines)
    await _edit(msg, content)
    _sessions[sid].update({
        "status": outcome.lower(), "type": "actions",
        "duration_ms": dur, "actions_count": len(results), "files": files,
    })


# ─── /status ───────────────────────────────────────────────────────────────

@tree.command(name="status", description="Latest session")
async def cmd_status(interaction: discord.Interaction):
    if not _sessions:
        return await interaction.response.send_message("No sessions yet.", ephemeral=True)
    latest = max(_sessions, key=lambda k: _sessions[k].get("started_at", 0))
    s = _sessions[latest]
    emoji = {"processing": "🔄", "completed": "✅", "passed": "✅", "failed": "❌", "crashed": "💥"}.get(s.get("status", ""), "❓")
    lines = [
        f"{emoji} **{s.get('status', '?')}** `{latest[:12]}...`",
        f"├ Type: `{s.get('type', '?')}`",
        f"├ Prompt: `{_truncate(s.get('prompt', ''), 80)}`",
    ]
    if s.get("duration_ms"):
        lines.append(f"├ Duration: {s['duration_ms']}ms")
    if s.get("actions_count"):
        lines.append(f"├ Actions: {s['actions_count']}")
    if s.get("files"):
        lines.append(f"└ Files: {len(s['files'])}")
    await interaction.response.send_message("\n".join(lines), ephemeral=True)


# ─── /recent ───────────────────────────────────────────────────────────────

@tree.command(name="recent", description="Last 5 sessions")
async def cmd_recent(interaction: discord.Interaction):
    if not _sessions:
        return await interaction.response.send_message("No sessions.", ephemeral=True)
    sorted_s = sorted(_sessions.items(), key=lambda kv: kv[1].get("started_at", 0), reverse=True)[:5]
    lines = ["**Recent Sessions:**"]
    for sid, d in sorted_s:
        em = {"processing": "🔄", "completed": "✅", "passed": "✅", "failed": "❌", "crashed": "💥"}.get(d.get("status", ""), "❓")
        lines.append(f"{em} `{sid[:12]}...` — {_truncate(d.get('prompt', '?'), 60)}")
    await interaction.response.send_message("\n".join(lines), ephemeral=True)


# ─── Entrypoint ────────────────────────────────────────────────────────────

def main():
    token = os.environ.get("DISCORD_BOT_TOKEN")
    if not token:
        print("ERROR: DISCORD_BOT_TOKEN required")
        return
    bot.run(token)


if __name__ == "__main__":
    main()
