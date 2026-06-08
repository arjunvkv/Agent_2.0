"""
Tests for backend/checkpoint_store.py

Covers:
  - Basic snapshot / restore roundtrip
  - NEW_FILE_SENTINEL handling
  - flush behavior
  - Hot tier eviction (via size limit)
  - Concurrent snapshot/restore stress
"""

import tempfile
import threading

import pytest

from backend.checkpoint_store import CheckpointStore


@pytest.fixture
def store():
    db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
    db.close()
    cs = CheckpointStore(db_path=db.name)
    yield cs
    cs.close()


class TestCheckpointStore:
    def test_snapshot_and_restore(self, store):
        token = store.snapshot("test.py", "print('hello')")
        assert token is not None
        content = store.restore(token)
        assert content == "print('hello')"

    def test_get_latest(self, store):
        store.snapshot("f.py", "v1")
        store.snapshot("f.py", "v2")
        content = store.get("f.py")
        assert content == "v2"

    def test_new_file_sentinel(self, store):
        token = store.snapshot("new_file.py", None)
        content = store.restore(token)
        assert content == "__NEW__"
        content2 = store.get("new_file.py")
        assert content2 == "__NEW__"

    def test_flush_clears_all(self, store):
        store.snapshot("a.py", "aaa")
        store.snapshot("b.py", "bbb")
        store.flush()
        assert store.get("a.py") is None
        assert store.get("b.py") is None
        assert store.hot_size_bytes == 0

    def test_hot_tier_eviction(self, store):
        """Fill hot tier with small items and verify eviction doesn't crash."""
        # Use a very small limit for testing by monkey-patching
        original_max = store._max_hot_bytes
        store._max_hot_bytes = 100  # tiny
        try:
            for i in range(100):
                store.snapshot(f"f{i}.py", "x" * 50)
            # Should not crash — eviction kicks in
            assert store.hot_size_bytes <= store._max_hot_bytes + 50
        finally:
            store._max_hot_bytes = original_max

    def test_concurrent_snapshots(self, store):
        """Stress test: multiple threads snapshot/restore simultaneously."""
        errors = []

        def worker(n):
            try:
                for i in range(20):
                    path = f"concurrent_{n}_{i}.py"
                    token = store.snapshot(path, f"data_{n}_{i}")
                    assert store.restore(token) == f"data_{n}_{i}"
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(5)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert not errors, f"Concurrent errors: {errors}"

    def test_cold_tier_fallback(self, store):
        """After hot tier clear, cold tier should still serve data."""
        token = store.snapshot("persist.py", "persistent data")
        store._hot.clear()
        store._hot_size = 0
        content = store.restore(token)
        assert content == "persistent data"
        content2 = store.get("persist.py")
        assert content2 == "persistent data"

    def test_missing_token_returns_none(self, store):
        assert store.restore("nonexistent_token") is None
