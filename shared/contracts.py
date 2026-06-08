"""
Proxima Agent 2.0 — Pydantic Contracts & Shared Types

Defines the JSON Action Manifest schema, action states, and all
WebSocket event envelopes shared between backend and frontend.

Port allocations:
    8080 — Python Orchestrator (FastAPI)
    8081 — Local LLM Mediator
    3210 — Proxima API Gate
    3000 — Next.js Frontend
"""

from __future__ import annotations

from enum import Enum
from typing import Literal, Optional

from pydantic import BaseModel, Field, model_validator


# ─── Action Types ────────────────────────────────────────────────────────────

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


# ─── Action Element ──────────────────────────────────────────────────────────

class ActionElement(BaseModel):
    """A single unit of work in the execution manifest."""

    action_id: str
    action: ActionType
    path: Optional[str] = None
    content: Optional[str] = None
    command: Optional[str] = None
    verify: Optional[str] = None
    parallel_group_id: Optional[str] = None
    phase: Optional[Phase] = None
    state: ActionState = ActionState.PENDING  # runtime-tagged by orchestrator

    @model_validator(mode="after")
    def _check_required_fields(self):
        if self.action == ActionType.write and not (self.path and isinstance(self.content, str)):
            raise ValueError("write action requires path and content")
        if self.action in (ActionType.bash, ActionType.test) and not self.command:
            raise ValueError(f"{self.action} action requires command")
        return self


# ─── Execution Manifest ──────────────────────────────────────────────────────

class ExecutionManifest(BaseModel):
    """Top-level manifest produced by the Local LLM Mediator."""

    session_id: str
    execution_mode: Literal["ULTRA_FAST_PARALLEL"] = "ULTRA_FAST_PARALLEL"
    actions: list[ActionElement]


# ─── WebSocket Event Envelopes ───────────────────────────────────────────────

class WsEvent(BaseModel):
    """Base wrapper for every WebSocket frame payload."""

    channel: str
    payload: dict


# ─── Mediator ↔ Orchestrator ─────────────────────────────────────────────────

class MediatorRequest(BaseModel):
    """Request sent to the Local LLM Mediator for compilation."""

    session_id: str
    prompt: str
    context_bundle: Optional[str] = None  # repo scan context


class MediatorResponse(BaseModel):
    """Streaming response from the Local LLM Mediator."""

    session_id: str
    token: str  # incremental token


# ─── Execution Feedback (self-healing loop) ──────────────────────────────────

class FeedbackAction(BaseModel):
    action_id: str
    path: Optional[str] = None
    state: str  # "VERIFIED" | "FAILED"


class ExecutionFeedback(BaseModel):
    """Packaged feedback payload for the self-healing retry loop."""

    type: Literal["execution_feedback"] = "execution_feedback"
    phase: Literal["retry"] = "retry"
    session_id: str
    global_test_failure_trace: str = ""
    succeeded_actions: list[FeedbackAction] = []
    failed_actions: list[FeedbackAction] = []
    request: str = (
        "Files marked VERIFIED are locked. "
        "Rewrite ONLY the FAILED actions. Do not modify verified files."
    )


# ─── Summary (final mediator output) ─────────────────────────────────────────

class SessionSummary(BaseModel):
    session_id: str
    duration_ms: int
    outcome: Literal["PASSED", "FAILED", "RETRY_EXHAUSTED"]
    mutations: list[dict]  # simplified action summaries
