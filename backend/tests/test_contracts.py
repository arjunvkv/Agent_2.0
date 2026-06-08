"""
Tests for shared/contracts.py

Verification Gate:
    python -c "from shared.contracts import ExecutionManifest; print(ExecutionManifest.model_json_schema())"
"""

import json

import pytest
from pydantic import ValidationError

from shared.contracts import (
    ActionElement,
    ActionState,
    ActionType,
    ExecutionFeedback,
    ExecutionManifest,
    FeedbackAction,
    MediatorRequest,
    SessionSummary,
)


class TestActionElement:
    def test_write_action_requires_path_and_content(self):
        """A 'write' action must have path + content."""
        with pytest.raises(ValidationError):
            ActionElement(action_id="a1", action=ActionType.write)

        a = ActionElement(
            action_id="a1",
            action=ActionType.write,
            path="src/test.py",
            content="print('hello')",
        )
        assert a.path == "src/test.py"
        assert a.content == "print('hello')"
        assert a.state == ActionState.PENDING

    def test_bash_action_requires_command(self):
        with pytest.raises(ValidationError):
            ActionElement(action_id="a2", action=ActionType.bash)

        a = ActionElement(action_id="a2", action=ActionType.bash, command="ls")
        assert a.command == "ls"

    def test_default_state_is_pending(self):
        a = ActionElement(
            action_id="a3", action=ActionType.write, path="f.txt", content="x"
        )
        assert a.state == ActionState.PENDING

    def test_model_dump_roundtrip(self):
        a = ActionElement(
            action_id="a4",
            action=ActionType.write,
            path="f.txt",
            content="hello",
            parallel_group_id="g1",
        )
        d = a.model_dump()
        a2 = ActionElement.model_validate(d)
        assert a2.action_id == a.action_id
        assert a2.parallel_group_id == "g1"


class TestExecutionManifest:
    def test_minimal_manifest(self):
        m = ExecutionManifest(
            session_id="test_001",
            actions=[
                ActionElement(
                    action_id="a1",
                    action=ActionType.write,
                    path="f.py",
                    content="x",
                )
            ],
        )
        assert m.execution_mode == "ULTRA_FAST_PARALLEL"
        assert len(m.actions) == 1

    def test_json_schema_generation(self):
        schema = ExecutionManifest.model_json_schema()
        assert "properties" in schema
        assert "session_id" in schema["properties"]
        assert "actions" in schema["properties"]

    def test_serialization_roundtrip(self):
        m = ExecutionManifest(
            session_id="roundtrip",
            actions=[
                ActionElement(
                    action_id="a1",
                    action=ActionType.write,
                    path="f.py",
                    content="print(1)",
                ),
            ],
        )
        json_str = m.model_dump_json()
        m2 = ExecutionManifest.model_validate_json(json_str)
        assert m2.session_id == "roundtrip"
        assert m2.actions[0].content == "print(1)"


class TestExecutionFeedback:
    def test_feedback_creation(self):
        fb = ExecutionFeedback(
            session_id="sess_001",
            global_test_failure_trace="SyntaxError",
            failed_actions=[
                FeedbackAction(action_id="a2", path="bug.py", state="FAILED")
            ],
        )
        assert fb.type == "execution_feedback"
        assert len(fb.failed_actions) == 1

    def test_default_request_text(self):
        fb = ExecutionFeedback(session_id="sess_002")
        assert "VERIFIED" in fb.request


class TestMediatorRequest:
    def test_request_creation(self):
        req = MediatorRequest(session_id="s1", prompt="Write a test")
        assert req.prompt == "Write a test"


class TestSessionSummary:
    def test_summary_creation(self):
        s = SessionSummary(
            session_id="s1", duration_ms=100, outcome="PASSED", mutations=[]
        )
        assert s.outcome == "PASSED"
