"""Provider-neutral byte storage for future social-media assets.

Internal storage only: the caller owns authorization, quota reservations,
scanning, lifecycle and the mapping from asset IDs to storage keys.
No existing upload or moderation path is redirected to this provider.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import os
from pathlib import Path
import re
import stat
from tempfile import NamedTemporaryFile
from typing import BinaryIO, Protocol
from uuid import UUID

_CHUNK_BYTES = 1024 * 1024
_SHA256 = re.compile(r"[0-9a-f]{64}")


@dataclass(frozen=True)
class ObjectMetadata:
    size: int
    sha256: str

    def __post_init__(self) -> None:
        if type(self.size) is not int or not 0 < self.size <= 2**63 - 1:
            raise ValueError("invalid expected size")
        if not isinstance(self.sha256, str) or not _SHA256.fullmatch(self.sha256):
            raise ValueError("invalid expected SHA-256")


class StorageIntegrityError(ValueError):
    """The supplied bytes do not match the declared metadata."""


class StorageConflictError(FileExistsError):
    """The immutable object key already holds different bytes."""


class MediaStorage(Protocol):
    """Private object storage; no credentials or public URL in the contract."""

    def put(self, key: UUID, source: BinaryIO, expected: ObjectMetadata) -> ObjectMetadata: ...
    def head(self, key: UUID) -> ObjectMetadata | None: ...
    def open_reader(self, key: UUID) -> BinaryIO: ...
    def delete(self, key: UUID) -> bool: ...


class LocalMediaStorage:
    """Real filesystem adapter for dev/tests.

    The operator must supply an existing private root on a single filesystem,
    outside static mounts, public uploads and moderation evidence. Each key is
    server-generated and opaque; filenames and URLs never become paths here.
    """

    def __init__(self, root: Path) -> None:
        if root.is_symlink() or not root.is_dir():
            raise ValueError("private storage root must be a real directory")
        self._root = root.resolve(strict=True)
        if os.name == "posix" and self._root.stat().st_mode & 0o077:
            raise ValueError("private storage root permissions must exclude group/other")

    def ensure_disjoint(self, *forbidden: Path) -> None:
        for directory in forbidden:
            path = directory.resolve()
            if path == self._root or path in self._root.parents or self._root in path.parents:
                raise ValueError("private storage root overlaps another storage area")

    def _path(self, key: UUID) -> Path:
        if not isinstance(key, UUID):
            raise TypeError("storage key must be a UUID")
        return self._root / key.hex

    def open_reader(self, key: UUID) -> BinaryIO:
        path = self._path(key)
        if not stat.S_ISREG(path.lstat().st_mode):
            raise OSError("storage object is not a regular file")
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise OSError("storage object is not a regular file")
            return os.fdopen(fd, "rb")
        except BaseException:
            os.close(fd)
            raise

    def head(self, key: UUID) -> ObjectMetadata | None:
        # HEAD semantics: verified by hashing bytes, not trusting a sidecar.
        # A future S3 adapter must verify independent provider metadata.
        try:
            stream = self.open_reader(key)
        except FileNotFoundError:
            return None
        with stream:
            digest = sha256()
            count = 0
            while chunk := stream.read(_CHUNK_BYTES):
                count += len(chunk)
                digest.update(chunk)
            return ObjectMetadata(count, digest.hexdigest())

    def put(self, key: UUID, source: BinaryIO, expected: ObjectMetadata) -> ObjectMetadata:
        destination = self._path(key)
        temporary: Path | None = None
        try:
            # Stage on the same filesystem. The final object is absent until
            # all bytes and their metadata have been verified.
            with NamedTemporaryFile(dir=self._root, prefix=f".pending-{key.hex}-", delete=False) as stage:
                temporary = Path(stage.name)
                count = 0
                digest = sha256()
                while chunk := source.read(min(_CHUNK_BYTES, expected.size - count + 1)):
                    count += len(chunk)
                    if count > expected.size:
                        raise StorageIntegrityError("object size mismatch")
                    digest.update(chunk)
                    stage.write(chunk)
                if count != expected.size or digest.hexdigest() != expected.sha256:
                    raise StorageIntegrityError("object metadata mismatch")
                stage.flush()
                os.fsync(stage.fileno())
            try:
                # Create without replacing an earlier object at this key.
                os.link(temporary, destination)
            except FileExistsError:
                if self.head(key) != expected:
                    raise StorageConflictError("immutable object conflict")
            self._sync_root()
            return expected
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
                self._sync_root()

    def _sync_root(self) -> None:
        if os.name == "posix":
            fd = os.open(self._root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
            try:
                os.fsync(fd)
            finally:
                os.close(fd)

    def discard_uncommitted(self, key: UUID) -> None:
        """Caller holds the exclusive lifecycle lock for this never-reused key."""
        self.delete(key)
        self.discard_stages(key)

    def discard_stages(self, key: UUID) -> None:
        self._path(key)  # validate opaque UUID before constructing the glob
        for stage in self._root.glob(f".pending-{key.hex}-*"):
            if not stat.S_ISREG(stage.lstat().st_mode):
                raise OSError("storage stage is not a regular file")
            stage.unlink()
        self._sync_root()

    def delete(self, key: UUID) -> bool:
        path = self._path(key)
        try:
            if not stat.S_ISREG(path.lstat().st_mode):
                raise OSError("storage object is not a regular file")
            path.unlink()
            self._sync_root()
        except FileNotFoundError:
            return False
        return True
