"""Durable SD-card library state, reconciliation and command helpers.

The card library is deliberately separate from the legacy rolling offline
cache.  The device is authoritative about which files actually exist; this
module only validates its report and keeps a server-side inventory for the
web API and for the up-to-four-frames-per-sync delivery queue.
"""
from __future__ import annotations

import re
import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from ..errors import APIError
from ..models import (
    Device,
    DeviceCardFile,
    DeviceCardState,
    DeviceCommand,
    DeviceSyncCache,
    Frame,
    MediaAsset,
    StorageObject,
    User,
    uid,
)
from .e6 import FRAME_LEN
from .public_albums import asset_in_system_album
from .templates import TEMPLATE_MAP

CARD_LIBRARY_MAX = 128
CARD_FRAME_BYTES = FRAME_LEN
# FAT allocation tables, temporary files and metadata need headroom; write
# failures are much more expensive than queuing another photo later.
CARD_SPACE_SAFETY_MARGIN_BYTES = 1024 * 1024
CARD_COMMAND_TTL = timedelta(hours=24)
CARD_VISIBLE_STATUSES = ("queued", "uploading", "stored", "failed", "missing", "deleting")
CARD_PENDING_UPLOAD_STATUSES = ("queued", "uploading")
CARD_PREFETCH_STATUSES = ("queued", "uploading")
CARD_RETRYABLE_STATUSES = ("failed", "missing")
CARD_HIDDEN_STATUSES = ("deleted", "cancelled")

_FRAME_ID_RE = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,62}$")
_ASSET_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,63}$")
_SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_MAX_REPORT_INT = (1 << 62) - 1


def iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _clean_error(value, fallback: str | None = None) -> str | None:
    text = str(value).strip() if value is not None else ""
    return (text[:80] or fallback)


def _clean_text(value, max_length: int) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text[:max_length] if text else None


def _clamp_limit(value) -> int:
    if _is_int(value):
        return max(0, min(value, CARD_LIBRARY_MAX))
    return CARD_LIBRARY_MAX


def _bounded_nonneg(value, *, allow_zero: bool = True) -> int | None:
    if not _is_int(value) or value < 0 or value > _MAX_REPORT_INT:
        return None
    if not allow_zero and value == 0:
        return None
    return value


def _ensure_card_state(db: Session, device: Device) -> DeviceCardState:
    state = db.get(DeviceCardState, device.id)
    if state is None:
        state = DeviceCardState(device_id=device.id, supported=False, mounted=False, library_limit=CARD_LIBRARY_MAX)
        db.add(state)
        db.flush()
    return state


def _invalidate_state_capacity(state: DeviceCardState) -> None:
    state.mounted = False
    state.total_bytes = None
    state.free_bytes = None
    state.card_name = None
    state.card_type = None
    state.sectors = None
    state.sector_size = None
    state.managed_bytes = 0
    state.reported_count = 0


def _mark_report_invalid(db: Session, device: Device, now: datetime) -> None:
    """Fail closed for a malformed report without touching the file inventory."""
    state = _ensure_card_state(db, device)
    state.supported = False
    _invalidate_state_capacity(state)
    state.error_code = "INVALID_STORAGE_REPORT"
    state.reported_at = now
    state.last_reconciled_at = now
    state.updated_at = now
    db.flush()


def _parse_report_entry(item) -> dict | None:
    """Validate one device-reported library entry.

    Filenames are never used for filesystem access; they are accepted only for
    display/storage and must be the canonical ``<frame_id>.e6r1`` spelling.
    """
    if not isinstance(item, dict):
        return None
    frame_id = item.get("frame_id")
    if not isinstance(frame_id, str) or not _FRAME_ID_RE.fullmatch(frame_id):
        return None
    sha = item.get("sha256")
    if not isinstance(sha, str) or not _SHA256_RE.fullmatch(sha):
        return None
    size = item.get("size_bytes")
    if not _is_int(size) or size != CARD_FRAME_BYTES:
        return None
    filename = item.get("filename")
    if filename is not None:
        if not isinstance(filename, str) or filename != f"{frame_id}.e6r1" or len(filename) > 120:
            return None
    asset_raw = item.get("asset_id")
    asset_id = None
    if isinstance(asset_raw, str) and asset_raw:
        if not _ASSET_ID_RE.fullmatch(asset_raw):
            return None
        asset_id = asset_raw
    elif asset_raw not in (None, ""):
        return None
    return {
        "frame_id": frame_id,
        "asset_id": asset_id,
        "sha256": sha.lower(),
        "size_bytes": size,
        "filename": filename or f"{frame_id}.e6r1",
    }


def _parse_report_files(raw_files) -> list[dict] | None:
    if not isinstance(raw_files, list):
        return None
    entries: list[dict] = []
    seen: set[str] = set()
    for item in raw_files:
        if len(entries) >= CARD_LIBRARY_MAX:
            break
        entry = _parse_report_entry(item)
        if entry is None or entry["frame_id"] in seen:
            continue
        seen.add(entry["frame_id"])
        entries.append(entry)
    return entries


def asset_visible_for_device(db: Session, device: Device, asset: MediaAsset | None) -> bool:
    """Same visibility rules as the device asset proxy, without an actor."""
    if asset is None or asset.status != "active":
        return False
    if asset.owner_user_id == device.owner_user_id:
        return True
    from ..models import DeviceCollaborator

    collab = db.scalar(
        select(DeviceCollaborator).where(
            DeviceCollaborator.device_id == device.id,
            DeviceCollaborator.user_id == asset.owner_user_id,
            DeviceCollaborator.status == "active",
        )
    )
    if collab is not None and asset.source_device_id == device.id:
        return True
    return asset_in_system_album(db, asset.id)


def frame_visible_for_device(db: Session, device: Device, frame: Frame | None) -> bool:
    if frame is None:
        return False
    if frame.media_id:
        return asset_visible_for_device(db, device, db.get(MediaAsset, frame.media_id))
    return frame.owner_user_id in (None, device.owner_user_id)


def _safe_asset_for_entry(db: Session, device: Device, entry: dict) -> str | None:
    frame = db.get(Frame, entry["frame_id"])
    frame_ok = (
        frame is not None
        and frame.sha256 == entry["sha256"]
        and frame.byte_size == entry["size_bytes"]
        and frame_visible_for_device(db, device, frame)
    )
    if frame_ok and frame.media_id:
        asset = db.get(MediaAsset, frame.media_id)
        if asset_visible_for_device(db, device, asset):
            return asset.id
    if entry["asset_id"]:
        asset = db.get(MediaAsset, entry["asset_id"])
        if asset_visible_for_device(db, device, asset):
            return asset.id
    return None


def _reconcile_files(db: Session, device: Device, entries: list[dict], now: datetime) -> None:
    by_frame = {entry["frame_id"]: entry for entry in entries}
    rows = list(db.scalars(select(DeviceCardFile).where(DeviceCardFile.device_id == device.id)))
    rows_by_frame = {row.frame_id: row for row in rows}

    # 1) Apply what the card actually contains.
    for frame_id, entry in by_frame.items():
        row = rows_by_frame.get(frame_id)
        if row is None:
            row = DeviceCardFile(
                device_id=device.id,
                frame_id=frame_id,
                asset_id=_safe_asset_for_entry(db, device, entry),
                sha256=entry["sha256"],
                byte_size=entry["size_bytes"],
                filename=entry["filename"],
                status="stored",
                error_code=None,
                attempts=0,
                offered_at=None,
                stored_at=now,
                created_by_user_id=None,
                created_at=now,
                updated_at=now,
            )
            db.add(row)
            rows_by_frame[frame_id] = row
            rows.append(row)
            continue
        if row.status in CARD_HIDDEN_STATUSES:
            # A completed/cancelled item is terminal from the user's viewpoint;
            # never silently resurrect it from a late or stale report.
            continue
        same_content = entry["sha256"] == row.sha256 and entry["size_bytes"] == row.byte_size
        if row.status == "deleting":
            # Presence by frame id means the requested removal is not confirmed.
            # Keep waiting; an explicit command failure is the retry signal.
            continue
        if row.status in ("queued", "uploading"):
            if same_content:
                row.status = "stored"
                row.stored_at = row.stored_at or now
                row.error_code = None
                row.updated_at = now
            # A queued/uploading entry absent from the card is normal; the
            # absence pass below resets only uploading.
            continue
        if row.status == "stored":
            if same_content:
                row.stored_at = row.stored_at or now
                row.error_code = None
                row.updated_at = now
            else:
                row.status = "missing"
                row.error_code = "CARD_SHA_MISMATCH"
                row.updated_at = now
            continue
        if row.status == "missing":
            if same_content:
                row.status = "stored"
                row.stored_at = row.stored_at or now
                row.error_code = None
                row.updated_at = now
            continue
        if row.status == "failed":
            # Failed transfers are retried explicitly by the user.  Seeing a
            # late physical file must not silently clear that review state.
            continue

    # 2) Reconcile absence using the still-mounted report.
    for row in rows:
        if row.frame_id in by_frame:
            continue
        if row.status == "stored":
            row.status = "missing"
            row.error_code = "CARD_FILE_MISSING"
            row.updated_at = now
        elif row.status == "uploading":
            # The offered transfer left no durable file.  A failed card ack
            # was already handled before reconciliation and is status=failed,
            # so only an otherwise-lost upload is returned to the queue.
            row.status = "queued"
            row.updated_at = now
        elif row.status == "deleting":
            row.status = "deleted"
            row.error_code = None
            row.updated_at = now
        # queued (not on card yet), failed, missing, cancelled and deleted keep
        # their explicit state.

    db.flush()


def reconcile_storage_report(db: Session, device: Device, payload: dict, now: datetime) -> bool:
    """Validate the current sync's storage report and reconcile on mounted=true.

    Returns True only when *this* report says supported=true and mounted=true,
    which is the gate for library prefetch delivery.  A missing storage field
    leaves stored state untouched (old firmware compatibility) but is not a
    delivery gate.
    """
    if "storage" not in payload or payload.get("storage") is None:
        return False
    raw = payload.get("storage")
    if not isinstance(raw, dict):
        _mark_report_invalid(db, device, now)
        return False
    supported = raw.get("supported")
    mounted = raw.get("mounted")
    if not isinstance(supported, bool) or not isinstance(mounted, bool):
        _mark_report_invalid(db, device, now)
        return False

    state = _ensure_card_state(db, device)
    state.supported = supported
    state.library_limit = _clamp_limit(raw.get("library_limit"))
    state.reported_at = now
    state.last_reconciled_at = now
    state.updated_at = now

    if not supported:
        _invalidate_state_capacity(state)
        state.error_code = _clean_error(raw.get("error_code"), "CARD_UNSUPPORTED")
        db.flush()
        return False

    if not mounted:
        # Mount failure is not evidence that files were removed.  Keep the
        # stored/missing/etc. inventory untouched and record the error.
        _invalidate_state_capacity(state)
        state.error_code = _clean_error(raw.get("error_code"), "SD_UNAVAILABLE")
        db.flush()
        return False

    total = _bounded_nonneg(raw.get("total_bytes"), allow_zero=False)
    free = _bounded_nonneg(raw.get("free_bytes"))
    files = _parse_report_files(raw.get("files"))
    if total is None or free is None or free > total or files is None:
        _mark_report_invalid(db, device, now)
        return False

    state.mounted = True
    state.total_bytes = total
    state.free_bytes = free
    state.card_name = _clean_text(raw.get("card_name"), 80)
    state.card_type = _clean_text(raw.get("card_type"), 32)
    sectors = _bounded_nonneg(raw.get("sectors"))
    sector_size = _bounded_nonneg(raw.get("sector_size"))
    state.sectors = sectors
    state.sector_size = sector_size if sector_size and sector_size <= 65536 else None
    state.managed_bytes = sum(entry["size_bytes"] for entry in files)
    state.reported_count = len(files)
    state.error_code = None
    _reconcile_files(db, device, files, now)
    db.flush()
    return True


def _timestamp(value: datetime | None) -> float:
    if value is None:
        return 0.0
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.timestamp()


def build_card_prefetch(db: Session, device: Device, *, now: datetime, enabled: bool, descriptor_factory) -> list[dict]:
    """Return up to four library descriptors for queued/uploading files.

    Queued (never delivered) rows go first so a permanently lost ack cannot
    starve new photos; uploading rows are then re-offered, implementing
    at-least-once delivery.  The caller supplies ``_frame_descriptor`` so this
    service stays independent of the sync engine.
    """
    if not enabled:
        return []
    state = db.get(DeviceCardState, device.id)
    if state is None or not state.supported or not state.mounted:
        return []
    rows = list(
        db.scalars(
            select(DeviceCardFile).where(
                DeviceCardFile.device_id == device.id,
                DeviceCardFile.status.in_(CARD_PREFETCH_STATUSES),
            )
        )
    )

    def order_key(row: DeviceCardFile):
        # Reconciliation turns an absent, previously offered upload back into
        # "queued".  Use the attempt history (not only the transient status)
        # so those retries cannot starve photos that have never been offered.
        if row.status == "queued" and not int(row.attempts or 0):
            return (0, _timestamp(row.created_at), row.id)
        return (1, _timestamp(row.offered_at or row.created_at), row.id)

    rows.sort(key=order_key)
    frames: list[dict] = []
    for row in rows:
        if len(frames) >= 4:
            break
        # Report-created rows are untrusted until their frame's sha/size and
        # visibility have been verified.  Locally uploaded rows carry the
        # server's creator marker and were already rendered from a visible
        # asset, so they remain deliverable even if the asset is later edited.
        frame = _trusted_frame_for_row(db, device, row)
        asset = db.get(MediaAsset, frame.media_id) if frame is not None and frame.media_id else None
        descriptor = descriptor_factory(db, frame, asset) if frame is not None else None
        if descriptor is None:
            row.status = "failed"
            row.error_code = "FRAME_MISSING"
            row.updated_at = now
            continue
        descriptor = dict(descriptor)
        descriptor["target"] = "library"
        frames.append(descriptor)
        row.status = "uploading"
        row.attempts = int(row.attempts or 0) + 1
        row.offered_at = now
        row.error_code = None
        row.updated_at = now
    db.flush()
    return frames


def apply_card_ack(db: Session, device: Device, ack: dict, now: datetime) -> bool:
    """Apply one card prefetch ack, rejecting cross-device/mismatched claims."""
    frame_id = ack.get("frame_id")
    sha = ack.get("sha256")
    status = ack.get("status")
    if not isinstance(frame_id, str) or not isinstance(sha, str) or not _SHA256_RE.fullmatch(sha):
        return False
    if status not in ("stored", "failed"):
        return False
    row = db.scalar(
        select(DeviceCardFile).where(
            DeviceCardFile.device_id == device.id,
            DeviceCardFile.frame_id == frame_id,
        )
    )
    if row is None:
        return False
    if str(ack.get("asset_id") or "") != (row.asset_id or ""):
        return False
    if sha.lower() != row.sha256:
        return False
    # A delayed upload ack must never undo a deletion or resurrect a hidden
    # file.  Missing is terminal until an explicit retry or fresh mounted report.
    if row.status in ("deleted", "cancelled", "deleting", "missing"):
        return False
    if status == "stored":
        if row.status == "stored":
            row.stored_at = row.stored_at or now
            return True
        if row.status in ("queued", "uploading", "failed"):
            row.status = "stored"
            row.stored_at = now
            row.error_code = None
            row.updated_at = now
            db.flush()
            return True
        return False
    # status == failed
    if row.status in ("queued", "uploading", "failed"):
        row.status = "failed"
        row.error_code = _clean_error(ack.get("error_code"), "CARD_STORE_FAILED")
        row.stored_at = None
        row.updated_at = now
        db.flush()
        return True
    return False


def _new_card_command(
    db: Session,
    device: Device,
    actor: User,
    *,
    command_type: str,
    payload: dict,
    now: datetime,
    target_id: str,
) -> DeviceCommand:
    cmd = DeviceCommand(
        id=uid(),
        device_id=device.id,
        type=command_type,
        payload=payload,
        status="queued",
        idempotency_key=f"{command_type}:{target_id}:{uuid.uuid4().hex[:12]}"[:80],
        created_by_user_id=actor.id,
        created_at=now,
        expires_at=now + CARD_COMMAND_TTL,
    )
    db.add(cmd)
    db.flush()
    return cmd


def _existing_card_command(db: Session, device: Device, command_id: str | None) -> DeviceCommand | None:
    if not command_id:
        return None
    cmd = db.get(DeviceCommand, command_id)
    if cmd is None or cmd.device_id != device.id or cmd.type not in ("storage.delete", "storage.clear"):
        return None
    return cmd


def request_file_deletion(db: Session, device: Device, row: DeviceCardFile, actor: User, now: datetime) -> tuple[DeviceCommand | None, bool]:
    """Queue an idempotent card delete.  Returns (command, changed)."""
    if row.status in CARD_HIDDEN_STATUSES:
        return None, False
    if row.status == "queued" and row.offered_at is None and not int(row.attempts or 0):
        # Never sent to the device: cancel locally, without touching the card.
        row.status = "cancelled"
        row.error_code = None
        row.stored_at = None
        row.updated_at = now
        db.flush()
        return None, True

    was_deleting = row.status == "deleting"
    previous_error = row.error_code
    row.status = "deleting"
    row.updated_at = now
    cmd = _existing_card_command(db, device, row.command_id)
    reuse = cmd is not None and cmd.status in ("queued", "delivered") and _command_live(cmd, now)
    if not reuse:
        cmd = _new_card_command(
            db, device, actor,
            command_type="storage.delete",
            payload={"frame_id": row.frame_id, "sha256": row.sha256},
            now=now,
            target_id=row.id,
        )
        row.command_id = cmd.id
        row.error_code = None
    elif not was_deleting:
        row.error_code = None
    elif cmd.status != "done" and previous_error:
        # A still-pending/retryable clear or delete command supersedes an old
        # failure message.
        row.error_code = None
    changed = (not was_deleting) or (not reuse) or previous_error != row.error_code
    db.flush()
    return cmd, changed


def request_clear(db: Session, device: Device, actor: User, now: datetime) -> tuple[DeviceCommand | None, int]:
    """Cancel queued uploads, mark other active rows deleting, queue storage.clear."""
    rows = list(
        db.scalars(
            select(DeviceCardFile).where(
                DeviceCardFile.device_id == device.id,
                DeviceCardFile.status.not_in(CARD_HIDDEN_STATUSES),
            )
        )
    )
    for row in rows:
        if row.status == "queued" and row.offered_at is None and not int(row.attempts or 0):
            row.status = "cancelled"
            row.error_code = None
            row.stored_at = None
        else:
            row.status = "deleting"
        row.updated_at = now

    deleting = [row for row in rows if row.status == "deleting"]
    latest = db.scalar(
        select(DeviceCommand)
        .where(DeviceCommand.device_id == device.id, DeviceCommand.type == "storage.clear")
        .order_by(DeviceCommand.created_at.desc())
    )
    cmd = latest
    need_new = False
    if latest is None:
        need_new = True
    elif latest.status in ("queued", "delivered"):
        if _command_live(latest, now):
            cmd = latest
        else:
            need_new = True
    elif latest.status == "done":
        if not deleting:
            # A completed clear with nothing left to delete is already final.
            cmd = latest
        else:
            # A successful command ack alone did not remove the rows.  An
            # explicit new clear must get a fresh command id: the firmware
            # deduplicates commands by id and would never execute the old one
            # again while we wait for a mounted report.
            need_new = True
    else:  # failed / expired / cancelled
        need_new = True

    if need_new:
        cmd = _new_card_command(
            db, device, actor,
            command_type="storage.clear",
            payload={},
            now=now,
            target_id=device.id,
        )

    if cmd is not None:
        for row in deleting:
            row.command_id = cmd.id
            if need_new or cmd.status in ("queued", "delivered"):
                row.error_code = None
    db.flush()
    return cmd, len(deleting)


def _command_live(cmd: DeviceCommand, now: datetime) -> bool:
    return cmd.expires_at is not None and _timestamp(cmd.expires_at) > _timestamp(now)


def expire_card_commands(db: Session, device: Device, now: datetime) -> int:
    """Expire timed-out card-only commands and surface a retryable error.

    Legacy command types keep their existing lifetime semantics; only the
    storage delete/clear rows carry the card-library error state.
    """
    expired = 0
    cmds = list(
        db.scalars(
            select(DeviceCommand).where(
                DeviceCommand.device_id == device.id,
                DeviceCommand.type.in_(("storage.delete", "storage.clear")),
                DeviceCommand.status.in_(("queued", "delivered")),
                DeviceCommand.expires_at <= now,
            )
        )
    )
    for cmd in cmds:
        cmd.status = "expired"
        cmd.error_code = "COMMAND_EXPIRED"
        expired += 1
        if cmd.type == "storage.delete":
            payload = cmd.payload or {}
            rows = list(
                db.scalars(
                    select(DeviceCardFile).where(
                        DeviceCardFile.device_id == device.id,
                        DeviceCardFile.frame_id == str(payload.get("frame_id") or ""),
                        DeviceCardFile.sha256 == str(payload.get("sha256") or ""),
                        DeviceCardFile.command_id == cmd.id,
                    )
                )
            )
        else:
            rows = list(
                db.scalars(
                    select(DeviceCardFile).where(
                        DeviceCardFile.device_id == device.id,
                        DeviceCardFile.status == "deleting",
                        DeviceCardFile.command_id == cmd.id,
                    )
                )
            )
        for row in rows:
            if row.status == "deleting":
                row.error_code = "COMMAND_EXPIRED"
                row.updated_at = now
    if expired:
        db.flush()
    return expired


def apply_storage_command_ack(db: Session, device: Device, cmd: DeviceCommand, ack: dict, now: datetime) -> None:
    """Extend command ack semantics for storage.delete/storage.clear.

    Deletion is confirmed by the next mounted storage inventory, not by an ok
    command ack alone.  A failed ack remains visible on the row so the user can
    call DELETE/clear again; a subsequent request creates a fresh command id
    (the firmware deduplicates by command id).
    """
    if cmd.device_id != device.id or cmd.type not in ("storage.delete", "storage.clear"):
        return
    if cmd.status in ("done", "failed", "expired", "cancelled"):
        return
    status = ack.get("status")
    result = ack.get("result") if isinstance(ack.get("result"), dict) else {}
    rows: list[DeviceCardFile] = []
    if cmd.type == "storage.delete":
        payload = cmd.payload or {}
        row = db.scalar(
            select(DeviceCardFile).where(
                DeviceCardFile.device_id == device.id,
                DeviceCardFile.frame_id == str(payload.get("frame_id") or ""),
                DeviceCardFile.sha256 == str(payload.get("sha256") or ""),
            )
        )
        if row is not None and row.command_id == cmd.id:
            rows = [row]
        success = status == "ok" and result.get("deleted") is True
        fallback_code = "CARD_DELETE_FAILED"
    else:
        rows = list(
            db.scalars(
                select(DeviceCardFile).where(
                    DeviceCardFile.device_id == device.id,
                    DeviceCardFile.status == "deleting",
                    DeviceCardFile.command_id == cmd.id,
                )
            )
        )
        removed = result.get("removed")
        success = status == "ok" and _is_int(removed) and removed >= 0
        fallback_code = "CARD_CLEAR_FAILED"

    if success:
        cmd.status = "done"
        cmd.acked_at = now
        cmd.result = result
        cmd.error_code = None
        # Do not mark rows deleted here: only a mounted=true storage.files
        # report can confirm that the file actually disappeared.
        for row in rows:
            if row.status == "deleting":
                row.error_code = None
                row.updated_at = now
        db.flush()
        return
    if status in ("failed", "expired"):
        cmd.status = status
        cmd.acked_at = now
        cmd.result = result
        cmd.error_code = _clean_error(ack.get("error_code"), "COMMAND_EXPIRED" if status == "expired" else fallback_code)
    elif status == "ok":
        # An "ok" without the firmware's documented success result is not a
        # delete confirmation.  Record it as failed so the action is retryable.
        cmd.status = "failed"
        cmd.acked_at = now
        cmd.result = result
        cmd.error_code = "CARD_DELETE_UNCONFIRMED" if cmd.type == "storage.delete" else "CARD_CLEAR_UNCONFIRMED"
    else:
        return
    for row in rows:
        if row.status == "deleting":
            row.error_code = cmd.error_code
            row.updated_at = now
    db.flush()


def invalidate_sync_cache(db: Session, device_id: str) -> None:
    """Drop cached sync responses so the next sync (even same request_id) sees card changes."""
    db.execute(delete(DeviceSyncCache).where(DeviceSyncCache.device_id == device_id))


def lock_device(db: Session, device: Device) -> Device:
    """Serialize per-device capacity/queue decisions on databases supporting row locks."""
    locked = db.scalar(select(Device).where(Device.id == device.id).with_for_update())
    return locked or device


def pending_counts(db: Session, device_id: str) -> tuple[int, int]:
    uploads = int(
        db.scalar(
            select(func.count()).select_from(DeviceCardFile).where(
                DeviceCardFile.device_id == device_id,
                DeviceCardFile.status.in_(CARD_PENDING_UPLOAD_STATUSES),
            )
        ) or 0
    )
    deletions = int(
        db.scalar(
            select(func.count()).select_from(DeviceCardFile).where(
                DeviceCardFile.device_id == device_id,
                DeviceCardFile.status == "deleting",
                DeviceCardFile.error_code.is_(None),
            )
        ) or 0
    )
    return uploads, deletions


def storage_state_label(state: DeviceCardState | None) -> str:
    if state is None or state.reported_at is None:
        return "unreported"
    if not state.supported:
        return "error"
    if state.mounted:
        return "ready"
    return "unmounted"


def storage_summary(db: Session, device: Device, role: str) -> dict:
    state = db.get(DeviceCardState, device.id)
    uploads, deletions = pending_counts(db, device.id)
    total = state.total_bytes if state is not None else None
    free = state.free_bytes if state is not None else None
    used = total - free if _is_int(total) and _is_int(free) and total >= free else None
    return {
        "device_id": device.id,
        "storage": {
            "supported": bool(state.supported) if state is not None else False,
            "mounted": bool(state.mounted) if state is not None else False,
            "total_bytes": total,
            "free_bytes": free,
            "used_bytes": used,
            "managed_bytes": int(state.managed_bytes or 0) if state is not None else 0,
            "library_limit": _clamp_limit(state.library_limit if state is not None else None),
            "card_name": state.card_name if state is not None else None,
            "card_type": state.card_type if state is not None else None,
            "error_code": state.error_code if state is not None else None,
            "reported_at": iso(state.reported_at) if state is not None else None,
            "state": storage_state_label(state),
            "pending_uploads": uploads,
            "pending_deletions": deletions,
        },
        "capabilities": {"manage": role in ("owner", "manager")},
    }


def _trusted_frame_for_row(db: Session, device: Device, row: DeviceCardFile) -> Frame | None:
    frame = db.get(Frame, row.frame_id)
    if frame is None or frame.sha256 != row.sha256 or frame.byte_size != row.byte_size:
        return None
    if row.created_by_user_id is None and not frame_visible_for_device(db, device, frame):
        return None
    return frame


def _title_for_item(db: Session, device: Device, row: DeviceCardFile, frame: Frame | None) -> str:
    asset = None
    if row.asset_id:
        candidate = db.get(MediaAsset, row.asset_id)
        if candidate is not None and (
            row.created_by_user_id is not None or asset_visible_for_device(db, device, candidate)
        ):
            asset = candidate
    if asset is None and frame is not None and frame.media_id:
        candidate = db.get(MediaAsset, frame.media_id)
        if candidate is not None and (
            row.created_by_user_id is not None or asset_visible_for_device(db, device, candidate)
        ):
            asset = candidate
    if asset is not None:
        if (asset.title or "").strip():
            return asset.title.strip()
        if (asset.original_filename or "").strip():
            return asset.original_filename.strip()
    if frame is not None:
        template = TEMPLATE_MAP.get(frame.template)
        label = template.name if template is not None else (frame.template or "画面")
        return f"{label} · {frame.id[:8]}"
    return "存储卡照片"


def card_item_public(db: Session, device: Device, row: DeviceCardFile) -> dict:
    frame = _trusted_frame_for_row(db, device, row)
    raw_frame = db.get(Frame, row.frame_id)
    if frame is None and raw_frame is not None and row.created_by_user_id is None:
        # Malicious/mismatched report rows must not inherit another frame's
        # template caption either.
        raw_frame = None
    preview_url = None
    if frame is not None:
        obj = db.get(StorageObject, frame.object_id)
        if obj is not None and obj.state == "active":
            preview_url = f"/api/v1/devices/{device.id}/storage/files/{row.id}/preview"
    return {
        "id": row.id,
        "frame_id": row.frame_id,
        "asset_id": row.asset_id,
        "title": _title_for_item(db, device, row, frame or raw_frame),
        "status": row.status,
        "size_bytes": row.byte_size,
        "sha256": row.sha256,
        "preview_url": preview_url,
        "created_at": iso(row.created_at),
        "stored_at": iso(row.stored_at),
        "error_code": row.error_code,
    }


def storage_overview(db: Session, device: Device, role: str) -> dict:
    out = storage_summary(db, device, role)
    rows = list(
        db.scalars(
            select(DeviceCardFile)
            .where(
                DeviceCardFile.device_id == device.id,
                DeviceCardFile.status.not_in(CARD_HIDDEN_STATUSES),
            )
            .order_by(DeviceCardFile.created_at.asc(), DeviceCardFile.id.asc())
        )
    )
    out["items"] = [card_item_public(db, device, row) for row in rows]
    return out


def ensure_upload_supported(db: Session, device: Device) -> None:
    state = db.get(DeviceCardState, device.id)
    if state is not None and not state.supported:
        raise APIError(409, "CARD_UNSUPPORTED", "该相框当前未报告支持存储卡管理")


def active_card_count(db: Session, device_id: str) -> int:
    return int(
        db.scalar(
            select(func.count()).select_from(DeviceCardFile).where(
                DeviceCardFile.device_id == device_id,
                DeviceCardFile.status.in_(CARD_VISIBLE_STATUSES),
            )
        ) or 0
    )


def card_library_limit(db: Session, device: Device) -> int:
    state = db.get(DeviceCardState, device.id)
    return _clamp_limit(state.library_limit if state is not None else None)


def check_upload_capacity(db: Session, device: Device) -> None:
    limit = card_library_limit(db, device)
    count = active_card_count(db, device.id)
    if count >= limit:
        raise APIError(
            409,
            "CARD_LIBRARY_FULL",
            "相框存储卡照片库已满",
            details={"library_limit": limit, "active_count": count},
        )
    state = db.get(DeviceCardState, device.id)
    if state is not None and state.supported and state.mounted and state.free_bytes is not None:
        pending_uploads, _pending_deletions = pending_counts(db, device.id)
        # Pending frames have not reached FAT yet, so reserve each of them in
        # addition to this upload and the safety margin.  This mirrors the web
        # panel's storageCapacity() budget and prevents a burst of accepted
        # uploads from overcommitting a nearly-full card.
        required = (pending_uploads + 1) * CARD_FRAME_BYTES + CARD_SPACE_SAFETY_MARGIN_BYTES
        if state.free_bytes < required:
            raise APIError(
                409,
                "CARD_NO_SPACE",
                "相框存储卡剩余空间不足",
                details={
                    "free_bytes": state.free_bytes,
                    "required_bytes": required,
                    "frame_bytes": CARD_FRAME_BYTES,
                    "pending_uploads": pending_uploads,
                    "safety_margin_bytes": CARD_SPACE_SAFETY_MARGIN_BYTES,
                },
            )


def find_duplicate_card_file(db: Session, device: Device, asset_id: str) -> DeviceCardFile | None:
    return db.scalar(
        select(DeviceCardFile).where(
            DeviceCardFile.device_id == device.id,
            DeviceCardFile.asset_id == asset_id,
            DeviceCardFile.status.not_in(CARD_HIDDEN_STATUSES),
        ).order_by(DeviceCardFile.created_at.asc())
    )


def card_descriptor_access(db: Session, device: Device, row: DeviceCardFile, *, preview: bool = False) -> tuple[Frame, StorageObject] | None:
    """Return the trusted local frame/object for a card item, or None for 404."""
    if row.status in CARD_HIDDEN_STATUSES:
        return None
    frame = _trusted_frame_for_row(db, device, row)
    if frame is None:
        return None
    obj = db.get(StorageObject, frame.object_id)
    if obj is None or obj.state != "active":
        return None
    if preview:
        return frame, obj
    return frame, obj
