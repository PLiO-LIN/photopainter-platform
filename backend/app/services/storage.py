"""Storage drivers (local + Tencent COS), quota-charged object storage and signed URLs."""
from __future__ import annotations

import logging
import os
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import settings
from ..errors import APIError
from ..models import (
    AlbumItem,
    Frame,
    MediaAsset,
    StorageBackend,
    StorageObject,
    VoiceClip,
    utcnow,
)
from ..security import create_signed_file_token, decrypt_json, sha256_hex
from . import quota as quota_service

logger = logging.getLogger("photopainter.storage")


@dataclass
class StagedFile:
    category: str
    content_type: str
    data: bytes
    media_id: str | None = None
    ref_type: str | None = None
    ref_id: str | None = None
    object_key_suffix: str = ""
    extra: dict = field(default_factory=dict)


class LocalDriver:
    def __init__(self, root: str | Path):
        self.root = Path(root)

    def _path(self, key: str) -> Path:
        root = self.root.resolve()
        target = (root / key).resolve()
        if root not in target.parents and target != root:
            raise ValueError("storage key escapes root")
        return target

    def put(self, key: str, data: bytes) -> None:
        target = self._path(key)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(target.name + ".tmp-" + uuid.uuid4().hex[:8])
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, target)

    def get(self, key: str) -> bytes:
        target = self._path(key)
        if not target.is_file():
            raise FileNotFoundError(key)
        return target.read_bytes()

    def delete(self, key: str) -> None:
        try:
            self._path(key).unlink(missing_ok=True)
        except OSError:
            logger.warning("Could not delete local object %s", key)


class COSDriver:
    """Tencent Cloud COS driver. Requires cos-python-sdk-v5 and encrypted credentials."""

    def __init__(self, config: dict, secret: dict):
        from qcloud_cos import CosConfig, CosS3Client  # lazy optional dependency

        region = config.get("region")
        bucket = config.get("bucket")
        secret_id = secret.get("secret_id")
        secret_key = secret.get("secret_key")
        if not all([region, bucket, secret_id, secret_key]):
            raise ValueError("COS config requires region, bucket, secret_id, secret_key")
        cfg = CosConfig(
            Region=region,
            SecretId=secret_id,
            SecretKey=secret_key,
            Token=secret.get("session_token") or None,
            Scheme=config.get("scheme", "https"),
            Timeout=config.get("timeout", 30),
        )
        self.client = CosS3Client(cfg)
        self.bucket = bucket
        self.prefix = (config.get("prefix") or "photopainter/").lstrip("/")

    def put(self, key: str, data: bytes) -> None:
        self.client.put_object(Bucket=self.bucket, Key=self.prefix + key, Body=data)

    def get(self, key: str) -> bytes:
        resp = self.client.get_object(Bucket=self.bucket, Key=self.prefix + key)
        stream = resp["Body"].get_raw_stream()
        return stream.read()

    def delete(self, key: str) -> None:
        self.client.delete_object(Bucket=self.bucket, Key=self.prefix + key)


def ensure_local_backend(db: Session) -> StorageBackend:
    backend = db.get(StorageBackend, "local")
    if backend is None:
        backend = StorageBackend(
            id="local", name="local", kind="local",
            config={"root": str(settings.data_path / "objects")}, is_active=True,
        )
        db.add(backend)
        db.flush()
    elif not backend.is_active and db.scalar(select(StorageBackend).where(StorageBackend.is_active == True)) is None:  # noqa: E712
        backend.is_active = True
        db.flush()
    return backend


def active_backend(db: Session) -> StorageBackend:
    backend = db.scalar(select(StorageBackend).where(StorageBackend.is_active == True).order_by(StorageBackend.created_at))  # noqa: E712
    if backend is None:
        backend = ensure_local_backend(db)
    return backend


def get_backend(db: Session, backend_id: str) -> StorageBackend | None:
    return db.get(StorageBackend, backend_id)


def get_driver(backend: StorageBackend):
    if backend.kind == "local":
        root = backend.config.get("root") if backend.config else None
        return LocalDriver(root or str(settings.data_path / "objects"))
    if backend.kind == "cos":
        secret = decrypt_json(backend.secret_encrypted) or {}
        try:
            return COSDriver(backend.config or {}, secret)
        except Exception as exc:
            raise APIError(503, "STORAGE_BACKEND_UNAVAILABLE", "COS backend is not configured correctly", details={"reason": type(exc).__name__}) from exc
    raise APIError(503, "STORAGE_BACKEND_UNAVAILABLE", f"Unknown storage backend kind: {backend.kind}")


def store_files(
    db: Session,
    *,
    owner_user_id: str | None,
    files: list[StagedFile],
    reason: str = "upload",
    ref_type: str = "media",
    ref_id: str | None = None,
    backend_id: str | None = None,
    media_id: str | None = None,
) -> list[StorageObject]:
    if not files:
        return []
    backend = db.get(StorageBackend, backend_id) if backend_id else active_backend(db)
    if backend is None:
        raise APIError(503, "STORAGE_BACKEND_UNAVAILABLE", "Storage backend not found")
    driver = get_driver(backend)
    total = sum(len(f.data) for f in files)
    res = None
    if owner_user_id is not None:
        res = quota_service.reserve(db, owner_user_id, total)
        # Soft physical cap + disk safety margin (system objects are excluded from quota but still counted here).
        soft_limit = int(quota_service.get_setting(db, "storage_soft_limit_bytes"))
        margin = int(quota_service.get_setting(db, "storage_safety_margin_bytes"))
        from sqlalchemy import func
        active_total = int(db.scalar(select(func.coalesce(func.sum(StorageObject.size_bytes), 0)).where(StorageObject.state == "active")) or 0)
        if active_total + total > soft_limit:
            quota_service.release_reservation(db, res)
            raise APIError(507, "STORAGE_FULL", "Platform storage soft limit reached", details={"soft_limit_bytes": soft_limit})
        if backend.kind == "local":
            root = Path(backend.config.get("root") or settings.data_path / "objects")
            probe = root
            while not probe.exists() and probe.parent != probe:
                probe = probe.parent
            try:
                free = os.statvfs(probe).f_bavail * os.statvfs(probe).f_frsize  # type: ignore[attr-defined]
                if free - total < margin:
                    quota_service.release_reservation(db, res)
                    raise APIError(507, "STORAGE_FULL", "Insufficient disk safety margin", details={"safety_margin_bytes": margin})
            except OSError:
                pass
    objects: list[StorageObject] = []
    written: list[tuple[StorageBackend, str]] = []
    try:
        for spec in files:
            oid = uuid.uuid4().hex
            suffix = spec.object_key_suffix.lstrip(".")
            key = f"{spec.category}/{oid[:2]}/{oid}" + (f".{suffix}" if suffix else "")
            driver.put(key, spec.data)
            written.append((backend, key))
            obj = StorageObject(
                id=oid,
                owner_user_id=owner_user_id,
                category=spec.category,
                backend_id=backend.id,
                object_key=key,
                content_type=spec.content_type,
                size_bytes=len(spec.data),
                sha256=sha256_hex(spec.data),
                state="active",
                media_id=spec.media_id if spec.media_id is not None else media_id,
                ref_type=spec.ref_type or ref_type,
                ref_id=spec.ref_id or ref_id,
            )
            db.add(obj)
            db.flush()
            objects.append(obj)
            if owner_user_id is not None:
                quota_service.record_object_charge(
                    db, owner_user_id, len(spec.data), spec.category, reason,
                    spec.ref_type or ref_type, spec.ref_id or ref_id or oid,
                )
        if res is not None:
            quota_service.finalize_reservation(db, res, total)
        return objects
    except Exception:
        for b, key in written:
            try:
                get_driver(b).delete(key)
            except Exception:
                pass
        if res is not None and res.status == "active":
            quota_service.release_reservation(db, res)
        raise


def read_object(db: Session, obj: StorageObject) -> bytes:
    if obj.state != "active":
        raise APIError(410, "OBJECT_GONE", "Object is no longer available")
    backend = db.get(StorageBackend, obj.backend_id)
    if backend is None:
        raise APIError(503, "STORAGE_BACKEND_UNAVAILABLE", "Storage backend missing")
    try:
        return get_driver(backend).get(obj.object_key)
    except FileNotFoundError as exc:
        raise APIError(404, "OBJECT_MISSING", "Stored object not found on backend") from exc


def issue_object_url(obj: StorageObject, *, ttl_seconds: int | None = None, audience: str = "media") -> dict:
    token, expires = create_signed_file_token(obj.id, ttl_seconds=ttl_seconds, audience=audience)
    base = settings.public_base_url.rstrip("/")
    return {
        "url": f"{base}/api/v1/files/{token}",
        "expires_at": expires.isoformat().replace("+00:00", "Z"),
        "byte_size": obj.size_bytes,
        "sha256": obj.sha256,
        "content_type": obj.content_type,
    }


def object_delete_files(db: Session, objects: list[StorageObject]) -> int:
    """Best-effort physical deletion; call AFTER committing the DB transaction."""
    by_backend: dict[str, list[str]] = {}
    for obj in objects:
        by_backend.setdefault(obj.backend_id, []).append(obj.object_key)
    deleted = 0
    for backend_id, keys in by_backend.items():
        backend = db.get(StorageBackend, backend_id)
        if backend is None:
            continue
        try:
            drv = get_driver(backend)
        except Exception:
            continue
        for key in keys:
            try:
                drv.delete(key)
                deleted += 1
            except Exception:
                logger.warning("Failed to delete physical object from %s", backend_id)
    return deleted


def delete_and_release_objects(db: Session, objects: list[StorageObject], *, reason: str = "purge") -> list[StorageObject]:
    """Mark active objects deleted and release usage/ledger. Caller commits, then calls object_delete_files."""
    changed: list[StorageObject] = []
    now = utcnow()
    for obj in objects:
        if obj.state != "active":
            continue
        obj.state = "deleted"
        obj.deleted_at = now
        if obj.owner_user_id:
            quota_service.record_object_release(
                db, obj.owner_user_id, obj.size_bytes, obj.category, reason,
                obj.ref_type or "object", obj.ref_id or obj.id,
            )
        changed.append(obj)
    db.flush()
    return changed


def purge_media(db: Session, asset: MediaAsset) -> list[StorageObject]:
    """Purge an asset's objects (including frames and linked voice audio) and mark DB rows. Caller commits."""
    objects = list(db.scalars(select(StorageObject).where(
        StorageObject.media_id == asset.id, StorageObject.state == "active"
    )))
    extra_ids = [x for x in (asset.original_object_id, asset.thumb_object_id, asset.preview_object_id) if x]
    for oid in extra_ids:
        obj = db.get(StorageObject, oid)
        if obj is not None and obj.state == "active" and obj not in objects:
            objects.append(obj)
    changed = delete_and_release_objects(db, objects, reason="purge")
    for item in list(db.scalars(select(AlbumItem).where(AlbumItem.asset_id == asset.id))):
        db.delete(item)
    for vc in list(db.scalars(select(VoiceClip).where(VoiceClip.asset_id == asset.id, VoiceClip.deleted_at.is_(None)))):
        vc.deleted_at = utcnow()
        vc.status = "deleted"
    for frame in list(db.scalars(select(Frame).where(Frame.media_id == asset.id))):
        if frame.owner_user_id:
            # frame object was charged to frame owner (often same uploader); if it was outside media_id, release it too
            fobj = db.get(StorageObject, frame.object_id)
            if fobj is not None and fobj.state == "active" and fobj not in objects:
                changed.extend(delete_and_release_objects(db, [fobj], reason="purge"))
    asset.status = "purged"
    asset.purged_at = utcnow()
    asset.purge_started_at = asset.purge_started_at or utcnow()
    db.flush()
    return changed
