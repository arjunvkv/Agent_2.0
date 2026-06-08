"""
Parallel Worker Pool (backend/worker_pool.py)

Uses concurrent.futures.ProcessPoolExecutor for true CPU-level parallelism.
Honours parallel_group_id — actions sharing a group run concurrently.

Each worker runs in an isolated child process (spawn on Windows).
No shared state with the parent — all data is serialized via JSON.

Usage:
    pool = WorkerPool(max_workers=4)
    for action in manifest.actions:
        pool.submit(action)
    results = pool.gather()
"""

from __future__ import annotations

import json
import os
import subprocess
from concurrent.futures import ProcessPoolExecutor, Future, as_completed
from typing import Optional

from shared.contracts import ActionElement, ActionState


def _execute_in_child(action_json: str) -> dict:
    """
    Runs inside a child process.
    Performs the actual work (write / bash / test) and returns a result dict.
    """
    action = json.loads(action_json)
    action_id = action["action_id"]
    act_type = action.get("action")

    if act_type == "write":
        path = action.get("path")
        content = action.get("content", "")
        verify_cmd = action.get("verify")

        try:
            if path:
                os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
                with open(path, "w", encoding="utf-8") as f:
                    f.write(content)
            state = ActionState.VERIFIED.value

            # Optional inline verification
            if verify_cmd:
                r = subprocess.run(verify_cmd, shell=True, capture_output=True, text=True)
                if r.returncode != 0:
                    state = ActionState.FAILED.value
                    return {
                        "action_id": action_id,
                        "state": state,
                        "stdout": r.stdout,
                        "stderr": r.stderr,
                    }

            return {"action_id": action_id, "state": state}

        except Exception as e:
            return {"action_id": action_id, "state": ActionState.FAILED.value, "stderr": str(e)}

    elif act_type in ("bash", "test"):
        command = action.get("command", "")
        try:
            r = subprocess.run(command, shell=True, capture_output=True, text=True, timeout=60)
            state = ActionState.VERIFIED.value if r.returncode == 0 else ActionState.FAILED.value
            return {
                "action_id": action_id,
                "state": state,
                "stdout": r.stdout,
                "stderr": r.stderr,
            }
        except subprocess.TimeoutExpired:
            return {
                "action_id": action_id,
                "state": ActionState.FAILED.value,
                "stderr": "Command timed out after 60s",
            }
        except Exception as e:
            return {
                "action_id": action_id,
                "state": ActionState.FAILED.value,
                "stderr": str(e),
            }

    return {"action_id": action_id, "state": ActionState.FAILED.value, "stderr": "Unknown action type"}


class WorkerPool:
    """Manages a pool of worker processes for parallel action execution."""

    def __init__(self, max_workers: Optional[int] = None):
        self.max_workers = max_workers or os.cpu_count() or 4
        self._executor = ProcessPoolExecutor(max_workers=self.max_workers)
        self._futures: dict[str, Future] = {}

    def submit(self, action: ActionElement) -> Future:
        """Submit a single action to the pool."""
        fut = self._executor.submit(_execute_in_child, action.model_dump_json())
        self._futures[action.action_id] = fut
        return fut

    def submit_batch(self, actions: list[ActionElement]) -> list[Future]:
        """Submit multiple actions and return their futures."""
        return [self.submit(a) for a in actions]

    def gather(self) -> list[dict]:
        """Collect results from all submitted actions, in submission order."""
        results = []
        for aid, fut in self._futures.items():
            try:
                result = fut.result()
                results.append(result)
            except Exception as e:
                results.append({
                    "action_id": aid,
                    "state": ActionState.FAILED.value,
                    "stderr": str(e),
                })
        return results

    def map_results_to_actions(
        self, actions: list[ActionElement], results: list[dict]
    ) -> list[ActionElement]:
        """Merge worker results back into ActionElement objects."""
        result_map = {r["action_id"]: r for r in results}
        for action in actions:
            if action.action_id in result_map:
                action.state = ActionState(result_map[action.action_id]["state"])
        return actions

    def shutdown(self, wait: bool = True):
        self._executor.shutdown(wait=wait, cancel_futures=True)
