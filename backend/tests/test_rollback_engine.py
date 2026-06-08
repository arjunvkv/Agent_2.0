"""
Tests for backend/rollback_engine.py

Covers:
  - KEEP/REVERT decision matrix
  - NEW_FILE_SENTINEL cleanup (delete new files on revert)
  - Verified files are retained
  - Missing checkpoints leave file untouched
"""

import tempfile
from pathlib import Path

import pytest

from backend.checkpoint_store import CheckpointStore
from backend.rollback_engine import rollback
from shared.contracts import ActionElement, ActionState, ActionType


@pytest.fixture
def tmp_dir():
    d = tempfile.mkdtemp()
    yield Path(d)


@pytest.fixture
def store():
    db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
    db.close()
    cs = CheckpointStore(db_path=db.name)
    yield cs
    cs.close()


class TestRollbackEngine:
    def test_keep_verified_file(self, tmp_dir, store):
        """VERIFIED write should be retained (not reverted)."""
        target = tmp_dir / "keep.py"
        target.write_text("keep me", encoding="utf-8")
        store.snapshot(str(target), "keep me")

        target.write_text("modified", encoding="utf-8")

        action = ActionElement(
            action_id="a1",
            action=ActionType.write,
            path=str(target),
            content="modified",
            state=ActionState.VERIFIED,
        )

        result = rollback([action], store)
        assert str(target) in result["retained"]
        assert str(target) not in result["reverted"]
        assert target.read_text(encoding="utf-8") == "modified"

    def test_revert_failed_file(self, tmp_dir, store):
        """FAILED write should be restored to checkpoint."""
        target = tmp_dir / "revert.py"
        target.write_text("original content", encoding="utf-8")
        store.snapshot(str(target), "original content")

        target.write_text("bad change", encoding="utf-8")

        action = ActionElement(
            action_id="a1",
            action=ActionType.write,
            path=str(target),
            content="bad change",
            state=ActionState.FAILED,
        )

        result = rollback([action], store)
        assert str(target) in result["reverted"]
        assert target.read_text(encoding="utf-8") == "original content"

    def test_revert_new_file(self, tmp_dir, store):
        """A new file (sentinel) that FAILED should be deleted."""
        target = tmp_dir / "new_file.py"
        target.write_text("should be gone", encoding="utf-8")
        store.snapshot(str(target), None)  # None → sentinel

        action = ActionElement(
            action_id="a1",
            action=ActionType.write,
            path=str(target),
            content="should be gone",
            state=ActionState.FAILED,
        )

        result = rollback([action], store)
        assert str(target) in result["reverted"]
        assert not target.exists()

    def test_mixed_keep_and_revert(self, tmp_dir, store):
        """Mixed states: verified kept, failed reverted."""
        keep_file = tmp_dir / "keep.py"
        revert_file = tmp_dir / "revert.py"

        keep_file.write_text("original keep", encoding="utf-8")
        revert_file.write_text("original revert", encoding="utf-8")
        store.snapshot(str(keep_file), "original keep")
        store.snapshot(str(revert_file), "original revert")

        keep_file.write_text("modified keep", encoding="utf-8")
        revert_file.write_text("modified revert", encoding="utf-8")

        actions = [
            ActionElement(
                action_id="a1",
                action=ActionType.write,
                path=str(keep_file),
                content="modified keep",
                state=ActionState.VERIFIED,
            ),
            ActionElement(
                action_id="a2",
                action=ActionType.write,
                path=str(revert_file),
                content="modified revert",
                state=ActionState.FAILED,
            ),
        ]

        result = rollback(actions, store)
        assert str(keep_file) in result["retained"]
        assert str(revert_file) in result["reverted"]
        assert keep_file.read_text(encoding="utf-8") == "modified keep"
        assert revert_file.read_text(encoding="utf-8") == "original revert"

    def test_pending_action_is_reverted(self, tmp_dir, store):
        """PENDING actions should be treated like FAILED."""
        target = tmp_dir / "pending.py"
        target.write_text("original", encoding="utf-8")
        store.snapshot(str(target), "original")
        target.write_text("pending change", encoding="utf-8")

        action = ActionElement(
            action_id="a1",
            action=ActionType.write,
            path=str(target),
            content="pending change",
            state=ActionState.PENDING,
        )

        result = rollback([action], store)
        assert str(target) in result["reverted"]
        assert target.read_text(encoding="utf-8") == "original"

    def test_no_checkpoint_leaves_file_untouched(self, tmp_dir):
        """If no checkpoint exists, don't touch the file."""
        target = tmp_dir / "no_cp.py"
        target.write_text("some content", encoding="utf-8")

        action = ActionElement(
            action_id="a1",
            action=ActionType.write,
            path=str(target),
            content="some content",
            state=ActionState.FAILED,
        )

        result = rollback([action], None)
        # File should still exist (conservative — we didn't snapshot it)
        assert target.exists()
