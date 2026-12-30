from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import os
import tempfile
import threading
import unittest
from uuid import uuid4

from services.media_storage import (
    LocalMediaStorage,
    ObjectMetadata,
    StorageConflictError,
    StorageIntegrityError,
)


def metadata(data: bytes) -> ObjectMetadata:
    return ObjectMetadata(len(data), sha256(data).hexdigest())


class LocalMediaStorageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.storage = LocalMediaStorage(self.root)
        self.key = uuid4()

    def test_private_root_overlap_is_rejected(self):
        for overlapping in (self.root, self.root.parent, self.root / "public"):
            with self.subTest(path=overlapping), self.assertRaises(ValueError):
                self.storage.ensure_disjoint(overlapping)
        self.storage.ensure_disjoint(self.root.with_name("unrelated-root"))

    def test_discard_is_scoped_to_intent_key(self):
        sibling = uuid4()
        data = b"fixture"
        for key in (self.key, sibling):
            self.storage.put(key, BytesIO(data), metadata(data))
            (self.root / f".pending-{key.hex}-fixture").write_bytes(b"partial")
        self.storage.discard_uncommitted(self.key)
        self.storage.discard_uncommitted(self.key)
        self.assertIsNone(self.storage.head(self.key))
        self.assertEqual(self.storage.head(sibling), metadata(data))
        self.assertEqual(sorted(p.name for p in self.root.iterdir()),
                         sorted([sibling.hex, f".pending-{sibling.hex}-fixture"]))

    def test_roundtrip_head_and_delete(self):
        data = b"synthetic object" * 100000
        self.assertIsNone(self.storage.head(self.key))
        self.assertEqual(self.storage.put(self.key, BytesIO(data), metadata(data)), metadata(data))
        self.assertEqual(self.storage.head(self.key), metadata(data))
        with self.storage.open_reader(self.key) as stream:
            self.assertEqual(stream.read(), data)
        self.assertTrue(self.storage.delete(self.key))
        self.assertFalse(self.storage.delete(self.key))
        self.assertIsNone(self.storage.head(self.key))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_truncated_oversized_and_wrong_digest_do_not_publish(self):
        valid = b"correct"
        expected = metadata(valid)
        for data in (valid[:-1], valid + b"x", b"changed"):
            with self.subTest(data=data), self.assertRaises(StorageIntegrityError):
                self.storage.put(self.key, BytesIO(data), expected)
            self.assertIsNone(self.storage.head(self.key))
            self.assertEqual(list(self.root.iterdir()), [])

    def test_reader_failure_does_not_leave_partial_object(self):
        class Failing(BytesIO):
            count = 0

            def read(self, size=-1):
                self.count += 1
                if self.count > 1:
                    raise OSError("fixture stream failure")
                return super().read(1)

        with self.assertRaises(OSError):
            self.storage.put(self.key, Failing(b"data"), metadata(b"data"))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_idempotent_retry_and_conflict_preserve_original(self):
        first, second = b"first", b"second"
        self.storage.put(self.key, BytesIO(first), metadata(first))
        self.storage.put(self.key, BytesIO(first), metadata(first))
        with self.assertRaises(StorageConflictError):
            self.storage.put(self.key, BytesIO(second), metadata(second))
        with self.assertRaises(StorageIntegrityError):
            self.storage.put(self.key, BytesIO(second), metadata(first))
        self.assertEqual(self.storage.head(self.key), metadata(first))
        self.assertEqual(len(list(self.root.iterdir())), 1)

    def test_concurrent_same_key_never_overwrites(self):
        barrier = threading.Barrier(2)
        def put(data):
            barrier.wait(timeout=5)
            try:
                return self.storage.put(self.key, BytesIO(data), metadata(data))
            except StorageConflictError:
                return None

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(put, (b"payload A", b"payload B")))
        self.assertEqual(sum(result is None for result in outcomes), 1)
        self.assertEqual(self.storage.head(self.key), next(result for result in outcomes if result))
        self.assertEqual(len(list(self.root.iterdir())), 1)

    def test_concurrent_identical_retry_is_idempotent(self):
        barrier = threading.Barrier(2)
        data = b"synthetic object"

        def put(_):
            barrier.wait(timeout=5)
            return self.storage.put(self.key, BytesIO(data), metadata(data))

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(put, range(2)))
        self.assertEqual(outcomes, [metadata(data), metadata(data)])
        self.assertEqual(list(self.root.iterdir()), [self.root / self.key.hex])

    def test_head_hashes_actual_bytes_and_keys_are_typed(self):
        first, second = b"first", b"other"
        self.storage.put(self.key, BytesIO(first), metadata(first))
        (self.root / self.key.hex).write_bytes(second)
        self.assertEqual(self.storage.head(self.key), metadata(second))
        with self.assertRaises(TypeError):
            self.storage.head("not-a-uuid")

    def test_rejects_non_regular_objects(self):
        path = self.root / self.key.hex
        path.mkdir()
        with self.assertRaises(OSError):
            self.storage.head(self.key)
        with self.assertRaises(OSError):
            self.storage.delete(self.key)
        self.assertTrue(path.is_dir())

    @unittest.skipUnless(os.name == "posix", "POSIX symlinks")
    def test_non_object_link_is_not_consumed_or_deleted(self):
        unrelated = self.root / "fixture"
        unrelated.write_bytes(b"fixture")
        (self.root / self.key.hex).symlink_to(unrelated)
        with self.assertRaises(OSError):
            self.storage.open_reader(self.key)
        with self.assertRaises(OSError):
            self.storage.delete(self.key)
        self.assertEqual(unrelated.read_bytes(), b"fixture")

    def test_invalid_metadata(self):
        for size in (0, -1, True, 2**63):
            with self.subTest(size=size), self.assertRaises(ValueError):
                ObjectMetadata(size, "0" * 64)
        with self.assertRaises(ValueError):
            ObjectMetadata(1, "invalid")

    @unittest.skipUnless(os.name == "posix", "POSIX permissions")
    def test_root_and_file_permissions(self):
        public_root = self.root / "shared"
        public_root.mkdir(mode=0o755)
        with self.assertRaises(ValueError):
            LocalMediaStorage(public_root)
        self.storage.put(self.key, BytesIO(b"a"), metadata(b"a"))
        self.assertEqual((self.root / self.key.hex).stat().st_mode & 0o077, 0)
