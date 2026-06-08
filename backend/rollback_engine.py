"""
Selective Rollback Engine (backend/rollback_engine.py)

Implements the KEEP/REVERT decision tree:
  - Keep   VERIFIED files intact.
  - Revert FAILED / UNVERIFIED / PENDING files to their checkpoint state.

Strategy: reverse-iterate the action history so dependent files are
restored before their dependants.

Usage:
    result = rollback(actions, checkpoint_store)
    print(f"Reverted: {result['reverted']}, Retained: {result['retained']}")
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

from shared.contracts import ActionElement, ActionState, ActionType

if TYPE_CHECKING:
    from backend.checkpoint_store import CheckpointStore

NEW_FILE_SENTINEL = "__NEW__"


def rollback(
    history: list[ActionElement],
    checkpoint_store: Any,  # CheckpointStore duck-typing
) -> dict[str, list[str]]:
    """
    Reverse-iterate the action history.
    Revert FAILED / UNVERIFIED / PENDING mutations.
    Retain VERIFIED mutations.

    Args:
        history: Ordered list of executed ActionElements.
        checkpoint_store: A store with .get(path) -> str | None.

    Returns:
        {"reverted": [paths], "retained": [paths]}
    """
    reverted: list[str] = []
    retained: list[str] = []

    # Reverse so dependent files are restored before their dependencies
    for action in sorted(history, key=lambda a: a.action_id, reverse=True):
        if action.state in (
            ActionState.FAILED,
            ActionState.UNVERIFIED,
            ActionState.PENDING,
        ):
            if action.action == ActionType.write and action.path:
                snapshot = (
                    checkpoint_store.get(action.path)
                    if checkpoint_store
                    else None
                )
                target = Path(action.path)
                try:
                    if snapshot == NEW_FILE_SENTINEL:
                        # This was a new file; delete it
                        if target.exists():
                            target.unlink()
                    elif snapshot is not None:
                        # Restore from checkpoint
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_text(snapshot, encoding="utf-8")
                    else:
                        # No checkpoint exists; leave the file as-is
                        # (conservative: don't delete something we didn't snapshot)
                        pass
                    reverted.append(action.path)
                except OSError as e:
                    raise RuntimeError(
                        f"Rollback failed for {action.path}: {e}"
                    ) from e

        elif action.state == ActionState.VERIFIED:
            if action.action == ActionType.write and action.path:
                retained.append(action.path)

    return {"reverted": reverted, "retained": retained}
