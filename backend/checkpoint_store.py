"""
Cross-Platform Checkpoint Store (backend/checkpoint_store.py)

Two-tier storage:
    Hot tier  — in-memory dict with LRU eviction at 256 MB
    Cold tier — sqlite3 WAL in tempfile.gettempdir() for persistence

API:
    snapshot(path, content) -> token
    restore(token) -> str | None
    get(path) -> str | None          (alias for restore, keyed by path)
    flush() -> None                  (purge cold tier on global test pass)
    close() -> None
"""

from __future__ import annotations

import sqlite3
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Optional

NEW_FILE_SENTINEL = "__NEW__"

# ~256 MB in bytes (class-level so tests can monkey-patch)
MAX_HOT_TIER_BYTES = 256 * 1024 * 1024


class CheckpointStore:
    """Two-tier checkpoint store with LRU-like eviction."""

    # Test seam: tests can override this on the class
    _max_hot_bytes = MAX_HOT_TIER_BYTES

    def __init__(self, db_path: str | None = None):
        # Thread safety
        self._lock = threading.Lock()

        # Hot tier: {path: (content, size, timestamp)}
        self._hot: dict[str, tuple[str, int, float]] = {}
        self._hot_size: int = 0

        # Cold tier
        if db_path is None:
            db_dir = Path(tempfile.gettempdir()) / "proxima_checkpoints"
            db_dir.mkdir(parents=True, exist_ok=True)
            db_path = str(db_dir / "checkpoint_store.db")
        self._db_path = db_path
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute(
            "CREATE TABLE IF NOT EXISTS checkpoints ("
            "  token TEXT PRIMARY KEY,"
            "  path TEXT NOT NULL,"
            "  content TEXT NOT NULL,"
            "  created_at REAL NOT NULL"
            ")"
        )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_checkpoints_path "
            "ON checkpoints(path)"
        )
        self._conn.commit()

    # ── public API ──────────────────────────────────────────────────────

    def snapshot(self, path: str, content: str | None) -> str:
        """
        Store a snapshot of *path*.

        If *content* is None the file is treated as new (sentinel).
        Returns a unique token string.
        """
        token = f"{uuid.uuid4().hex}"

        if content is None:
            content = NEW_FILE_SENTINEL

        size = len(content)

        with self._lock:
            # Hot tier
            self._evict_if_needed(size)
            self._hot[path] = (content, size, time.time())
            self._hot_size += size

            # Cold tier
            self._conn.execute(
                "INSERT OR REPLACE INTO checkpoints (token, path, content, created_at) "
                "VALUES (?, ?, ?, ?)",
                (token, path, content, time.time()),
            )
            self._conn.commit()

        return token

    def restore(self, token: str) -> Optional[str]:
        """Restore content by token (cold tier lookup)."""
        with self._lock:
            cursor = self._conn.execute(
                "SELECT content FROM checkpoints WHERE token = ?", (token,)
            )
            row = cursor.fetchone()
        return row[0] if row else None

    def get(self, path: str) -> Optional[str]:
        """
        Get the latest snapshot for *path*.
        Checks hot tier first, then cold tier.
        """
        with self._lock:
            if path in self._hot:
                content, _, _ = self._hot[path]
                return content

            cursor = self._conn.execute(
                "SELECT content FROM checkpoints WHERE path = ? "
                "ORDER BY created_at DESC LIMIT 1",
                (path,),
            )
            row = cursor.fetchone()
        return row[0] if row else None

    def flush(self) -> None:
        """Drop all checkpoints (called after global test pass)."""
        with self._lock:
            self._hot.clear()
            self._hot_size = 0
            self._conn.execute("DELETE FROM checkpoints")
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    # ── internals ────────────────────────────────────────────────────────

    def _evict_if_needed(self, incoming_size: int) -> None:
        """Evict oldest entries from hot tier until incoming fits."""
        max_bytes = self._max_hot_bytes
        while self._hot_size + incoming_size > max_bytes and self._hot:
            # Evict oldest by timestamp
            oldest_path = min(self._hot, key=lambda p: self._hot[p][2])
            _, size, _ = self._hot.pop(oldest_path)
            self._hot_size -= size

    @property
    def hot_size_bytes(self) -> int:
        return self._hot_size

    @property
    def hot_entries(self) -> int:
        return len(self._hot)
