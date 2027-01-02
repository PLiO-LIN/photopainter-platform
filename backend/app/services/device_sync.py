"""Device sync engine: telemetry, acks, playback selection, plans, audio, OTA offers."""
from __future__ import annotations

import hashlib
import logging
import random
import copy
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..config import settings
from ..errors import APIError
from ..models import (
    Album, AlbumItem, DeviceAlbum, AudioDelivery, ContentItem, ContentSource, Device, DeviceAlert, DeviceCollaborator, DeviceCommand,
    DeviceCardFile, DeviceConfig, DevicePlayHistory, DeviceState, DeviceSyncCache, DeviceSyncLog, DeviceTelemetry,
    DeviceTelemetryHourly, DisplayPlan, FirmwareRelease, FirmwareRollout, FirmwareRolloutDevice, Frame,
    MediaAsset, ScheduledAnnouncement, StorageObject, TakeoverEvent, VoiceClip, utcnow,
)
from . import device_storage, render as render_service
from .ota import HARDWARE_MODEL, compare_versions, is_downgrade
from .public_albums import (
    asset_ids_in_device_linked_public_albums,
    asset_ids_in_device_system_albums,
    asset_ids_in_system_albums,
    asset_in_system_album,
)
from .schedule import compute_next_sync, dnd_end_after, in_dnd
from .settings import default_device_settings, get_setting
from .storage import issue_object_url
from .templates import TEMPLATE_MAP

logger = logging.getLogger("photopainter.sync")


def iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_dt(value: Any) -> datetime | None:
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    try:
        s = str(value).strip().replace("Z", "+00:00")
        dt = datetime.fromisoformat(s)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:
        return None


def ensure_device_config_state(db: Session, device: Device) -> tuple[DeviceConfig, DeviceState]:
    cfg = db.get(DeviceConfig, device.id)
    if cfg is None:
        cfg = DeviceConfig(device_id=device.id, version=1, schema_version=1, settings=default_device_settings(db))
        db.add(cfg); db.flush()
    state = db.get(DeviceState, device.id)
    if state is None:
        state = DeviceState(device_id=device.id, connection_state="unknown")
        db.add(state); db.flush()
    return cfg, state


def _num(value, cast=float):
    if value is None or value == "":
        return None
    try:
        return cast(value)
    except Exception:
        return None


def _valid_power_source(value) -> str | None:
    """Only battery/usb are valid power attributions.

    A generic ``source`` key is also emitted by the environment subsystem
    (``"shtc3"``); it must never be mistaken for the power supply.  Legacy
    callers that send ``source: "battery"``/``"usb"`` keep working.
    """
    return value if value in ("battery", "usb") else None


def record_telemetry(db: Session, device_id: str, sample: dict, *, source: str = "sync", received_at: datetime | None = None, clock_estimated: bool = False) -> DeviceTelemetry:
    now = received_at or utcnow()
    recorded = parse_dt(sample.get("recorded_at"))
    estimated = bool(clock_estimated or sample.get("clock_estimated"))
    if recorded is None:
        recorded = now
        estimated = True
    # Clamp far-future timestamps to receipt time to keep hourly aggregation sane.
    if recorded > now + timedelta(minutes=5):
        recorded = now; estimated = True
    row = DeviceTelemetry(
        device_id=device_id, recorded_at=recorded, received_at=now, source=source,
        battery_percent=_num(sample.get("battery_percent"), int),
        battery_mv=_num(sample.get("battery_mv"), int),
        charging=sample.get("charging") if isinstance(sample.get("charging"), bool) else None,
        power_source=_valid_power_source(sample.get("power_source") or sample.get("source")),
        temperature_c=_num(sample.get("temperature_c")), humidity_rh=_num(sample.get("humidity_rh")),
        wifi_rssi=_num(sample.get("wifi_rssi"), int), uptime_s=_num(sample.get("uptime_s"), int),
        free_heap_bytes=_num(sample.get("free_heap_bytes"), int), clock_estimated=estimated,
    )
    row.recorded_at = recorded
    db.add(row)
    hour_start = recorded.astimezone(timezone.utc).replace(minute=0, second=0, microsecond=0)
    agg = db.scalar(select(DeviceTelemetryHourly).where(DeviceTelemetryHourly.device_id == device_id, DeviceTelemetryHourly.hour_start == hour_start))
    metrics = {
        "battery_percent": row.battery_percent, "temperature_c": row.temperature_c,
        "humidity_rh": row.humidity_rh, "wifi_rssi": row.wifi_rssi, "battery_mv": row.battery_mv,
    }
    if agg is None:
        agg = DeviceTelemetryHourly(device_id=device_id, hour_start=hour_start, sample_count=1, aggregates={k: {"min": v, "max": v, "avg": v} for k, v in metrics.items() if v is not None})
        db.add(agg)
    else:
        a = dict(agg.aggregates or {})
        n = agg.sample_count
        for k, v in metrics.items():
            if v is None:
                continue
            cur = a.get(k)
            if cur is None:
                a[k] = {"min": v, "max": v, "avg": v, "last": v}
            else:
                cur["min"] = min(cur["min"], v); cur["max"] = max(cur["max"], v)
                cur["avg"] = round((cur.get("avg", v) * n + v) / (n + 1), 2); cur["last"] = v
        agg.aggregates = a
        agg.sample_count = n + 1
    db.flush()
    return row


def _apply_telemetry_to_state(state: DeviceState, payload: dict, now: datetime) -> None:
    power = payload.get("power") or {}
    env = payload.get("environment") or {}
    net = payload.get("network") or {}
    fw = payload.get("firmware") or {}
    st = payload.get("state") or {}
    if power:
        state.power_source = power.get("source") or state.power_source
        state.battery_percent = _num(power.get("battery_percent"), int) if power.get("battery_percent") is not None else state.battery_percent
        state.battery_mv = _num(power.get("battery_mv"), int) if power.get("battery_mv") is not None else state.battery_mv
        state.charging = power.get("charging") if isinstance(power.get("charging"), bool) else state.charging
    if env:
        state.temperature_c = _num(env.get("temperature_c")) if env.get("temperature_c") is not None else state.temperature_c
        state.humidity_rh = _num(env.get("humidity_rh")) if env.get("humidity_rh") is not None else state.humidity_rh
    if net:
        state.wifi_rssi = _num(net.get("wifi_rssi"), int) if net.get("wifi_rssi") is not None else state.wifi_rssi
    if fw:
        if fw.get("version"):
            state.firmware_version = str(fw["version"])[:60]
        if fw.get("partition"):
            state.running_partition = str(fw["partition"])[:20]
    if st.get("uptime_s") is not None:
        state.uptime_s = _num(st.get("uptime_s"), int)
    if st.get("free_heap_bytes") is not None:
        state.free_heap_bytes = _num(st.get("free_heap_bytes"), int)
    caps = payload.get("capabilities") or {}
    if caps.get("ota_slot_bytes") is not None:
        state.ota_slot_bytes = _num(caps.get("ota_slot_bytes"), int)
    state.telemetry_recorded_at = now
    state.updated_at = now


LOW_BATTERY_ALERT_THRESHOLD = 15
LOW_BATTERY_RESOLVE_THRESHOLD = 25
OFFLINE_ALERT_GRACE_MINUTES = 90


def sync_device_health_alerts(db: Session, device: Device, state: DeviceState, now: datetime, *, mark_online: bool = True) -> dict[str, int]:
    """Maintain deduplicated device_offline and low_battery alerts from live device state."""
    opened_low = 0
    resolved = 0
    if mark_online:
        open_offline = list(db.scalars(
            select(DeviceAlert).where(
                DeviceAlert.device_id == device.id,
                DeviceAlert.kind == "device_offline",
                DeviceAlert.status == "open",
            )
        ))
        for alert in open_offline:
            details = dict(alert.details or {})
            details["auto_resolved_at"] = iso(now)
            details["auto_resolved_reason"] = "device_synced"
            alert.details = details
            alert.status = "resolved"
            alert.resolved_at = now
            resolved += 1

    battery_ok = (
        state.power_source == "usb"
        or state.charging is True
        or (state.battery_percent is not None and state.battery_percent >= LOW_BATTERY_RESOLVE_THRESHOLD)
    )
    open_low = list(db.scalars(
        select(DeviceAlert).where(
            DeviceAlert.device_id == device.id,
            DeviceAlert.kind == "low_battery",
            DeviceAlert.status == "open",
        )
    ))
    if battery_ok:
        for alert in open_low:
            details = dict(alert.details or {})
            details["auto_resolved_at"] = iso(now)
            details["auto_resolved_reason"] = "battery_recovered"
            details["battery_percent"] = state.battery_percent
            details["power_source"] = state.power_source
            alert.details = details
            alert.status = "resolved"
            alert.resolved_at = now
            resolved += 1
    elif (
        state.power_source == "battery"
        and state.charging is not True
        and state.battery_percent is not None
        and state.battery_percent <= LOW_BATTERY_ALERT_THRESHOLD
    ):
        severity = "critical" if state.battery_percent <= 5 else "warning"
        if open_low:
            alert = open_low[0]
            details = dict(alert.details or {})
            details.update({
                "battery_percent": state.battery_percent,
                "battery_mv": state.battery_mv,
                "power_source": state.power_source,
            })
            alert.details = details
            alert.severity = severity
        else:
            db.add(DeviceAlert(
                device_id=device.id,
                kind="low_battery",
                severity=severity,
                title="设备电量过低",
                message=f"设备 {device.name} 当前电量仅 {state.battery_percent}%，请尽快充电。",
                details={
                    "battery_percent": state.battery_percent,
                    "battery_mv": state.battery_mv,
                    "power_source": state.power_source,
                },
            ))
            opened_low += 1
    return {"low_battery_opened": opened_low, "resolved": resolved}


def sweep_device_health_alerts(db: Session, now: datetime) -> dict[str, int]:
    """Periodic sweep for overdue offline devices and unalerted low-battery states."""
    offline_opened = 0
    low_battery_opened = 0
    resolved = 0
    rows = db.execute(
        select(Device, DeviceState)
        .join(DeviceState, DeviceState.device_id == Device.id)
        .where(Device.status == "active")
    ).all()
    grace = timedelta(minutes=OFFLINE_ALERT_GRACE_MINUTES)
    for device, state in rows:
        res = sync_device_health_alerts(db, device, state, now, mark_online=False)
        low_battery_opened += res["low_battery_opened"]
        resolved += res["resolved"]
        last_seen = state.last_seen_at
        next_sync = state.next_sync_at
        if last_seen is None or next_sync is None:
            continue
        if last_seen.tzinfo is None:
            last_seen = last_seen.replace(tzinfo=timezone.utc)
        if next_sync.tzinfo is None:
            next_sync = next_sync.replace(tzinfo=timezone.utc)
        if now > next_sync + grace and last_seen < next_sync:
            existing = db.scalar(
                select(DeviceAlert).where(
                    DeviceAlert.device_id == device.id,
                    DeviceAlert.kind == "device_offline",
                    DeviceAlert.status == "open",
                )
            )
            if existing is None:
                db.add(DeviceAlert(
                    device_id=device.id,
                    kind="device_offline",
                    severity="warning",
                    title="设备长时间未同步",
                    message=f"设备 {device.name} 已超过计划同步时间 {OFFLINE_ALERT_GRACE_MINUTES} 分钟未上报，请检查网络或电量。",
                    details={
                        "last_seen_at": iso(last_seen),
                        "expected_sync_at": iso(next_sync),
                    },
                ))
                offline_opened += 1
    return {
        "offline_alerts_opened": offline_opened,
        "low_battery_alerts_opened": low_battery_opened,
        "health_alerts_resolved": resolved,
    }


def recompute_next_sync(
    db: Session,
    device: Device,
    state: DeviceState,
    cfg: dict,
    *,
    now: datetime,
    power_source: str,
    display: dict | None = None,
    ota: dict | None = None,
    card_prefetch_enabled: bool = False,
) -> tuple[datetime, str]:
    """Compute and persist the next wake schedule from current pending work."""
    timezone_name = ((cfg.get("refresh") or {}).get("timezone") or "Asia/Shanghai")
    try:
        tz = ZoneInfo(timezone_name)
    except Exception:
        tz = ZoneInfo("Asia/Shanghai")
    dnd = cfg.get("dnd") or {}
    local_now = now.astimezone(tz)
    dnd_active = in_dnd(local_now, dnd)

    pending_audio = db.scalar(select(func.count()).select_from(AudioDelivery).where(AudioDelivery.device_id == device.id, AudioDelivery.status.in_(("queued", "delivered")))) or 0
    pending_takeover = db.scalar(select(func.count()).select_from(TakeoverEvent).where(TakeoverEvent.device_id == device.id, TakeoverEvent.status.in_(("queued", "delivering")))) or 0
    pending_cmd = db.scalar(select(func.count()).select_from(DeviceCommand).where(DeviceCommand.device_id == device.id, DeviceCommand.status == "queued")) or 0
    if card_prefetch_enabled:
        pending_card_uploads, pending_card_deletions = device_storage.pending_counts(db, device.id)
    else:
        pending_card_uploads, pending_card_deletions = 0, 0
    if display is not None:
        pending_plan_now = bool(display.get("plan_id")) and display.get("action") == "show"
    elif state.current_plan_id:
        cur_plan = db.get(DisplayPlan, state.current_plan_id)
        pending_plan_now = bool(
            cur_plan is not None
            and cur_plan.device_id == device.id
            and cur_plan.status in ("planned", "delivered")
        )
    else:
        pending_plan_now = False

    ota_actionable = bool(
        ota
        and (not ota.get("require_charging") or state.charging is True or power_source == "usb")
        and (
            state.battery_percent is None
            or state.battery_percent >= int(ota.get("min_battery_percent") or 0)
            or power_source == "usb"
        )
    )
    # Display takeovers and audio are held during DND, so only treat them as immediate
    # action_pending outside DND; during DND, wake right when DND finishes instead of looping.
    urgent_action = bool(
        pending_plan_now
        or pending_cmd
        or pending_card_uploads
        or pending_card_deletions
        or (not dnd_active and (pending_audio or pending_takeover))
    )
    reminders = (
        [a.run_at for a in db.scalars(select(ScheduledAnnouncement).where(ScheduledAnnouncement.device_id == device.id, ScheduledAnnouncement.enabled == True, ScheduledAnnouncement.status == "pending"))]  # noqa: E712
        if (cfg.get("delivery") or {}).get("wake_for_reminders")
        else []
    )
    min_refresh = int(get_setting(db, "min_refresh_minutes") or 15)
    next_at, next_reason = compute_next_sync(
        now, cfg, power_source=power_source,
        pending_action=urgent_action,
        reminders=reminders,
        ota_available=ota_actionable,
        min_refresh_minutes=min_refresh,
    )
    if dnd_active and not urgent_action and not ota_actionable and (pending_audio or pending_takeover):
        dnd_end_utc = dnd_end_after(local_now, dnd).astimezone(timezone.utc)
        if dnd_end_utc < next_at:
            next_at = dnd_end_utc
            next_reason = "action_pending"
    state.next_sync_at = next_at
    state.next_sync_reason = next_reason
    return next_at, next_reason


def _open_ota_failure_alerts(db: Session, device: Device) -> list[DeviceAlert]:
    return list(db.scalars(
        select(DeviceAlert).where(
            DeviceAlert.device_id == device.id,
            DeviceAlert.kind == "ota_failed",
            DeviceAlert.status == "open",
        ).order_by(DeviceAlert.created_at.asc(), DeviceAlert.id.asc())
    ))


def _alert_release_id(alert: DeviceAlert) -> str | None:
    release_id = (alert.details or {}).get("release_id")
    return str(release_id) if release_id else None


def _resolve_ota_failures(
    db: Session,
    device: Device,
    now: datetime,
    *,
    running_version: str | None = None,
    success_release_id: str | None = None,
    success_version: str | None = None,
) -> int:
    """Resolve open ota_failed alerts that are provably stale.

    Two independent signals make an old failure stale:
      * a ``success``/``trial_ok`` ack for the alert's release; or
      * the device's reported running version is at least the failed target
        release's version (the device already runs that firmware or newer).

    The original details are kept and extended with resolution metadata; each
    resolution also writes a device-attributed audit row.  Alerts for a newer
    target (running version is still older) are deliberately left open.
    """
    alerts = _open_ota_failure_alerts(db, device)
    if not alerts:
        return 0
    achieved_version = success_version or running_version
    target_versions: dict[str, str | None] = {}
    resolved = 0
    for alert in alerts:
        release_id = _alert_release_id(alert)
        reason = None
        target_version = None
        if success_release_id and release_id == success_release_id:
            reason = "ota_success"
        if reason is None and achieved_version and release_id:
            if release_id not in target_versions:
                release = db.get(FirmwareRelease, release_id)
                target_versions[release_id] = release.version if release is not None else None
            target_version = target_versions[release_id]
            if target_version:
                try:
                    if compare_versions(achieved_version, target_version) >= 0:
                        reason = "running_version"
                except ValueError:
                    # Unknown/legacy version strings must not clear an alert.
                    reason = None
        if reason is None:
            continue
        details = dict(alert.details or {})
        details["auto_resolved_at"] = iso(now)
        details["auto_resolved_reason"] = reason
        details["auto_resolved_version"] = achieved_version
        alert.details = details
        alert.status = "resolved"
        alert.resolved_at = now
        audit(
            db, action="device.alert.auto_resolve", resource_type="device_alert", resource_id=alert.id,
            actor_type="device", actor_id=device.id,
            details={"kind": "ota_failed", "release_id": release_id, "target_version": target_version,
                     "running_version": achieved_version, "reason": reason},
        )
        resolved += 1
    return resolved


def _record_ota_failure(
    db: Session, device: Device, now: datetime, *, release_id: str, new_state: str,
    error_code: str | None,
) -> DeviceAlert:
    """Create one open alert per device/release/error_code, updating repeats."""
    for alert in _open_ota_failure_alerts(db, device):
        details = dict(alert.details or {})
        existing_error = details.get("error_code")
        if _alert_release_id(alert) != release_id or (str(existing_error) if existing_error else None) != error_code:
            continue
        try:
            occurrences = int(details.get("occurrences") or 1)
        except (TypeError, ValueError):
            occurrences = 1
        details["occurrences"] = occurrences + 1
        details["last_seen_at"] = iso(now)
        details["last_state"] = new_state
        alert.details = details
        return alert
    details = {
        "release_id": release_id, "state": new_state, "error_code": error_code,
        "occurrences": 1, "first_seen_at": iso(now), "last_seen_at": iso(now),
    }
    alert = DeviceAlert(
        device_id=device.id, kind="ota_failed", severity="warning", title="固件升级未完成",
        message=f"设备 {device.name} 的 OTA 状态为 {new_state}，已停止自动重试该版本。",
        details=details,
    )
    db.add(alert)
    # Sessions are configured with autoflush=False; make the new alert visible
    # to the next ack in this same sync (dedupe and success-resolution).
    db.flush()
    return alert


def process_ota_ack(db: Session, device: Device, state: DeviceState, ack: dict) -> None:
    release_id = ack.get("release_id")
    new_state = str(ack.get("state") or ack.get("status") or "")
    if not release_id or not new_state:
        return
    now = utcnow()
    # The rollout row must belong to this device AND to a rollout whose release
    # is the one named by the ack.  FirmwareRelease is joined explicitly: the
    # old query filtered FirmwareRelease.id without joining it, which turned
    # the release into an implicit cross-join and could pick another release's
    # rollout_device row.
    rd = db.scalar(
        select(FirmwareRolloutDevice)
        .join(FirmwareRollout, FirmwareRollout.id == FirmwareRolloutDevice.rollout_id)
        .join(FirmwareRelease, FirmwareRelease.id == FirmwareRollout.release_id)
        .where(
            FirmwareRolloutDevice.device_id == device.id,
            FirmwareRollout.release_id == release_id,
            FirmwareRelease.id == release_id,
        )
        .order_by(FirmwareRolloutDevice.updated_at.desc(), FirmwareRollout.started_at.desc())
    )
    if rd is None:
        rollout = db.scalar(select(FirmwareRollout).where(FirmwareRollout.release_id == release_id, FirmwareRollout.status.in_(("active", "paused"))).order_by(FirmwareRollout.started_at.desc()))
        if rollout is None:
            return
        rd = FirmwareRolloutDevice(rollout_id=rollout.id, device_id=device.id, state="pending")
        db.add(rd)
    rd.state = new_state[:24]
    if ack.get("progress") is not None:
        try:
            rd.progress = max(0, min(100, int(ack["progress"])))
        except Exception:
            pass
    if ack.get("version"):
        rd.version = str(ack["version"])[:60]
    if ack.get("error_code"):
        rd.last_error = str(ack["error_code"])[:120]
    rd.updated_at = now
    if new_state in ("success", "trial_ok", "failed", "rolled_back"):
        rd.completed_at = now

    release = db.get(FirmwareRelease, release_id)
    target_version = release.version if release is not None else (
        str(ack["version"])[:60] if ack.get("version") else None
    )
    running_version = state.firmware_version or device.firmware_version
    error_code = str(ack["error_code"])[:120] if ack.get("error_code") else None
    if new_state in ("failed", "rolled_back"):
        stale = False
        if running_version and target_version:
            try:
                stale = compare_versions(running_version, target_version) >= 0
            except ValueError:
                stale = False
        if stale:
            # A delayed failure ack for firmware the device already runs (or has
            # moved past) is stale: converge old alerts, never open a new one.
            _resolve_ota_failures(db, device, now, running_version=running_version)
        else:
            _record_ota_failure(
                db, device, now, release_id=release_id, new_state=new_state, error_code=error_code,
            )
    elif new_state in ("success", "trial_ok"):
        # Same-release failures are definitely obsolete; older targets are
        # resolved only when the acknowledged version is at least their version.
        _resolve_ota_failures(
            db, device, now, running_version=running_version,
            success_release_id=release_id,
            success_version=(ack.get("version") or target_version),
        )
    audit(db, action="ota.device_ack", resource_type="firmware_release", resource_id=release_id, actor_type="device", actor_id=device.id, details={"state": new_state, "progress": rd.progress, "version": ack.get("version")})


def handle_acks(db: Session, device: Device, state: DeviceState, acks: list, now: datetime) -> int:
    count = 0
    for ack in (acks or [])[:100]:
        if not isinstance(ack, dict):
            continue
        kind = ack.get("kind")
        count += 1
        if kind == "config":
            ver = _num(ack.get("version"), int)
            if ver is None:
                continue
            status = ack.get("status")
            if status == "applied":
                if ver > state.config_applied_version:
                    state.config_applied_version = ver
                state.config_apply_error = None
            elif status == "failed":
                err = str(ack.get("error_code") or "CONFIG_FAILED")[:60]
                state.config_apply_error = f"{err}@{ver}"[:120]
        elif kind == "plan":
            plan_id = ack.get("plan_id")
            plan = db.get(DisplayPlan, plan_id) if plan_id else None
            if plan is None or plan.device_id != device.id:
                continue
            if ack.get("frame_id") and plan.frame_id and ack["frame_id"] != plan.frame_id:
                continue
            status = ack.get("status")
            if plan.status in ("applied", "failed", "superseded", "cancelled"):
                continue
            if status == "applied":
                plan.status = "applied"; plan.acked_at = now
                if not plan.delivered_at:
                    plan.delivered_at = now
                state.current_plan_id = plan.id
                state.current_frame_id = plan.frame_id
                state.current_asset_id = plan.asset_id
                state.current_source = plan.source
                state.last_refresh_at = now
                state.last_refresh_ms = _num(ack.get("refresh_ms"), int)
                state.error_code = None
                asset = db.get(MediaAsset, plan.asset_id) if plan.asset_id else None
                db.add(DevicePlayHistory(
                    device_id=device.id, asset_id=plan.asset_id, frame_id=plan.frame_id, plan_id=plan.id,
                    title_snapshot=(asset.title if asset else None), story_snapshot=(asset.story_text if asset else None),
                    source=plan.source, started_at=parse_dt(ack.get("started_at")) or now,
                    ended_at=parse_dt(ack.get("completed_at")) or now,
                ))
                if plan.takeover_id:
                    ev = db.get(TakeoverEvent, plan.takeover_id)
                    if ev is not None and ev.status in ("queued", "delivering"):
                        ev.status = "displayed"; ev.updated_at = now
            elif status == "failed":
                plan.status = "failed"; plan.acked_at = now
                plan.error_code = str(ack.get("error_code") or "PLAN_FAILED")[:80]
                state.error_code = plan.error_code
                if state.current_plan_id == plan.id:
                    state.current_plan_id = None
                if plan.takeover_id:
                    ev = db.get(TakeoverEvent, plan.takeover_id)
                    if ev is not None:
                        ev.status = "failed"; ev.updated_at = now
                db.add(DeviceAlert(device_id=device.id, kind="plan_failed", severity="warning", title="画面更新失败", message=f"设备 {device.name} 未能应用画面：{plan.error_code}", details={"plan_id": plan.id, "frame_id": plan.frame_id, "error_code": plan.error_code}))
        elif kind == "audio":
            ad = db.get(AudioDelivery, ack.get("delivery_id")) if ack.get("delivery_id") else None
            if ad is None or ad.device_id != device.id or ad.status in ("played", "failed", "skipped"):
                continue
            st = ack.get("status")
            if st in ("played", "failed", "skipped"):
                ad.status = st; ad.acked_at = now
                ad.error_code = str(ack.get("error_code"))[:80] if ack.get("error_code") else None
                if ad.takeover_id:
                    ev = db.get(TakeoverEvent, ad.takeover_id)
                    if ev is not None and ev.status in ("queued", "delivering"):
                        ev.status = "displayed" if st == "played" else "failed"
                        ev.updated_at = now
        elif kind == "card":
            if device_storage.apply_card_ack(db, device, ack, now):
                audit(
                    db, action="device.card_ack", resource_type="device_card_file",
                    resource_id=str(ack.get("frame_id") or "")[:64], actor_type="device", actor_id=device.id,
                    details={"status": ack.get("status"), "error_code": ack.get("error_code")},
                )
        elif kind == "command":
            cmd = db.get(DeviceCommand, ack.get("command_id")) if ack.get("command_id") else None
            if cmd is None or cmd.device_id != device.id:
                continue
            if cmd.status in ("done", "failed", "expired"):
                continue
            if cmd.type in ("storage.delete", "storage.clear"):
                device_storage.apply_storage_command_ack(db, device, cmd, ack, now)
                continue
            st = ack.get("status")
            if st == "ok":
                cmd.status = "done"; cmd.acked_at = now; cmd.result = ack.get("result") or {}
            elif st in ("failed", "expired"):
                cmd.status = st; cmd.acked_at = now; cmd.error_code = str(ack.get("error_code") or st)[:80]
        elif kind == "ota":
            process_ota_ack(db, device, state, ack)
    db.flush()
    return count


def _build_ota_object(db: Session, device: Device, state: DeviceState, now: datetime) -> dict | None:
    rollouts = list(db.scalars(select(FirmwareRollout).where(FirmwareRollout.status == "active").order_by(FirmwareRollout.started_at.asc())))
    current_fw = state.firmware_version or device.firmware_version
    for rollout in rollouts:
        if rollout.target_group_ids and device.group_id not in (rollout.target_group_ids or []):
            continue
        bucket = int(hashlib.sha256(f"{device.id}:{rollout.id}".encode()).hexdigest()[:8], 16) % 100
        if bucket >= (rollout.canary_percent or 0):
            continue
        rel = db.get(FirmwareRelease, rollout.release_id)
        if rel is None or rel.status != "published" or rel.revoked_at is not None:
            continue
        # Enrollment stores the generic product model ("PhotoPainter") while signed firmware
        # targets the concrete hardware model constant. Accept both spellings for the known board.
        dev_model = (device.model or "").strip()
        if rel.hardware_model != HARDWARE_MODEL:
            continue
        if dev_model not in (HARDWARE_MODEL, "PhotoPainter", ""):
            continue
        # OTA must write to the inactive slot. A device running ota_0 must receive an ota_1 image
        # and vice versa; the firmware independently rejects manifest.partition != next slot.
        running_slot = state.running_partition if state.running_partition in ("ota_0", "ota_1") else "ota_0"
        target_slot = "ota_1" if running_slot == "ota_0" else "ota_0"
        if rel.partition != target_slot:
            continue
        existing = db.scalar(select(FirmwareRolloutDevice).where(FirmwareRolloutDevice.rollout_id == rollout.id, FirmwareRolloutDevice.device_id == device.id))
        if existing is not None and existing.state in ("failed", "rolled_back", "success"):
            continue
        if existing is not None and existing.state in ("failed",):
            continue
        if current_fw:
            if is_downgrade(rel.version, current_fw) and not rel.force:
                continue
            try:
                cmp = compare_versions(rel.version, current_fw)
            except ValueError:
                cmp = 1
            if cmp == 0 and not rel.force:
                continue
            if cmp == 0 and existing is not None and existing.state in ("success", "trial_ok"):
                continue
        obj = db.get(StorageObject, rel.object_id)
        if obj is None or obj.state != "active":
            continue
        if state.ota_slot_bytes is not None and rel.byte_size > state.ota_slot_bytes:
            continue
        if existing is None:
            existing = FirmwareRolloutDevice(rollout_id=rollout.id, device_id=device.id, state="offered", version=rel.version, progress=0)
            db.add(existing)
        else:
            existing.state = "offered"; existing.updated_at = now; existing.offered_at = now
        existing.offered_at = existing.offered_at or now
        url_info = issue_object_url(obj, ttl_seconds=1800, audience="ota")
        audit(db, action="ota.offered", resource_type="firmware_release", resource_id=rel.id, actor_type="device", actor_id=device.id, details={"rollout_id": rollout.id, "version": rel.version})
        return {
            "format": "photopainter-ota-v1", "release_id": rel.id, "rollout_id": rollout.id,
            "version": rel.version, "hardware_model": rel.hardware_model, "partition": rel.partition,
            "url": url_info["url"], "expires_at": url_info["expires_at"], "byte_size": rel.byte_size,
            "sha256": rel.sha256, "manifest_b64": rel.manifest_b64,
            "signature_alg": "ES256", "signature_b64": rel.signature_b64,
            "min_battery_percent": rel.min_battery_percent, "require_charging": rel.require_charging,
            "force": rel.force, "release_notes": rel.release_notes,
        }
    return None


def _frame_descriptor(db: Session, frame: Frame, asset: MediaAsset | None) -> dict | None:
    obj = db.get(StorageObject, frame.object_id)
    if obj is None or obj.state != "active":
        return None
    url = issue_object_url(obj, ttl_seconds=settings.device_signed_url_ttl_seconds, audience="frame")
    return {
        "frame_id": frame.id, "asset_id": frame.media_id, "format": "E6R1", "width": 800, "height": 480,
        "bpp": 4, "byte_size": frame.byte_size, "sha256": frame.sha256, "url": url["url"],
        "expires_at": url["expires_at"], "template": frame.template, "is_dynamic": bool(frame.is_dynamic),
        "caption": (asset.title if asset else "") or "", "caption_style": "story" if (asset and asset.story_text) else "title",
    }


def _is_refresh_due(last_refresh: datetime | None, now: datetime, cfg: dict, power_source: str) -> bool:
    if last_refresh is None:
        return True
    if last_refresh.tzinfo is None:
        last_refresh = last_refresh.replace(tzinfo=timezone.utc)
    refresh = cfg.get("refresh") or {}
    channel = "usb" if power_source == "usb" else "battery"
    rc = refresh.get(channel) or refresh.get("battery") or {}
    mode = rc.get("mode") or "interval"
    if mode == "manual":
        return False
    if mode == "interval":
        interval = max(15, int(rc.get("interval_minutes") or 360))
        return last_refresh + timedelta(minutes=interval) <= now
    try:
        tz = ZoneInfo(refresh.get("timezone") or "Asia/Shanghai")
    except Exception:
        tz = ZoneInfo("Asia/Shanghai")
    local_now = now.astimezone(tz)
    local_last = last_refresh.astimezone(tz)
    latest_slot = None
    days = [local_now.date(), (local_now - timedelta(days=1)).date()]
    for d in days:
        for tstr in rc.get("daily_times") or []:
            try:
                hh, mm = [int(x) for x in tstr.split(":")[:2]]
                cand = datetime.combine(d, datetime.min.time().replace(hour=hh, minute=mm), tzinfo=tz)
                if cand <= local_now and (latest_slot is None or cand > latest_slot):
                    latest_slot = cand
            except Exception:
                continue
    return latest_slot is not None and local_last < latest_slot


def _active_takeover(db: Session, device: Device, now: datetime, state: DeviceState) -> TakeoverEvent | None:
    events = list(db.scalars(select(TakeoverEvent).where(TakeoverEvent.device_id == device.id, TakeoverEvent.status.in_(("queued", "delivering"))).order_by(TakeoverEvent.priority.desc(), TakeoverEvent.created_at.asc())))
    for ev in events:
        if ev.start_at and ev.start_at > now:
            continue
        if ev.end_at and ev.end_at < now:
            ev.status = "expired"; continue
        if ev.asset_id:
            asset = db.get(MediaAsset, ev.asset_id)
            if asset is None or asset.status != "active":
                ev.status = "cancelled"; continue
            # Removed collaborators' assets cannot be delivered.
            if asset.owner_user_id != device.owner_user_id and not asset_in_system_album(db, asset.id):
                collab = db.scalar(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.user_id == asset.owner_user_id, DeviceCollaborator.status == "active"))
                if collab is None:
                    ev.status = "cancelled"; continue
        # If a plan already exists for this takeover and is still pending, reuse it.
        plan = db.scalar(select(DisplayPlan).where(DisplayPlan.takeover_id == ev.id, DisplayPlan.device_id == device.id, DisplayPlan.status.in_(("planned", "delivered"))).order_by(DisplayPlan.created_at.desc()))
        if plan is not None:
            continue
        # Avoid duplicate takeover if already displayed by another plan.
        old = db.scalar(select(DisplayPlan).where(DisplayPlan.takeover_id == ev.id, DisplayPlan.device_id == device.id, DisplayPlan.status.in_(("applied", "failed", "superseded", "cancelled"))))
        if old is not None and old.status in ("applied", "cancelled", "failed"):
            ev.status = "displayed" if old.status == "applied" else ev.status
            continue
        return ev
    return None


def _active_scene(cfg: dict, local_now: datetime) -> dict | None:
    scenes = ((cfg.get("playback") or {}).get("scenes") or [])
    if not isinstance(scenes, list):
        return None
    hhmm = local_now.strftime("%H:%M")
    wd = local_now.weekday()
    for sc in scenes:
        if not isinstance(sc, dict) or not sc.get("enabled", True):
            continue
        days = sc.get("days")
        start = str(sc.get("start") or "")
        end = str(sc.get("end") or "")
        if not start or not end or start == end:
            continue
        # Overnight windows belong to the weekday on which they start: a Friday
        # 22:00–02:00 scene also covers Saturday 00:00–02:00, but not Saturday night.
        if start < end:
            if not (start <= hhmm < end):
                continue
            active_wd = wd
        else:
            if hhmm >= start:
                active_wd = wd
            elif hhmm < end:
                active_wd = (wd - 1) % 7
            else:
                continue
        if isinstance(days, list) and days and active_wd not in days:
            continue
        return sc
    return None


def _pick_content_item(db: Session, device: Device, cfg: dict) -> dict | None:
    source_ids = ((cfg.get("content") or {}).get("source_ids") or [])
    sources: list[ContentSource] = []
    visible = ((ContentSource.is_builtin == True) | (ContentSource.created_by_user_id == device.owner_user_id))  # noqa: E712
    if source_ids:
        # Explicit IDs must obey the same ownership rule as the default list;
        # otherwise a device config could leak another tenant's private quote/RSS.
        sources = list(db.scalars(select(ContentSource).where(
            ContentSource.id.in_(source_ids), ContentSource.enabled == True, visible,  # noqa: E712
        )))
    else:
        sources = list(db.scalars(select(ContentSource).where(
            ContentSource.enabled == True, visible,  # noqa: E712
        ).limit(10)))
    if not sources:
        return None
    src_map = {s.id: s for s in sources}
    item = db.scalar(select(ContentItem).where(ContentItem.source_id.in_(list(src_map.keys()))).order_by(ContentItem.used_count.asc(), ContentItem.fetched_at.desc()).limit(1))
    if item is None:
        return None
    src = src_map.get(item.source_id)
    return {
        "id": item.id,
        "source_name": src.name if src else "",
        "title": item.title,
        "body": item.body,
        "link": item.link,
    }


def _eligible_assets(db: Session, device: Device, cfg: dict, *, scene_album_id: str | None = None) -> list[MediaAsset]:
    owner_id = device.owner_user_id
    collab_ids = [c.user_id for c in db.scalars(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.status == "active"))]
    # The normal pool is the device owner's photos plus active collaborators'
    # uploads.  Photos from public/system albums linked to this device are also
    # eligible even though they are owned by the administrator.  The same is
    # true for public photos saved by reference into a linked personal album.
    public_ids = asset_ids_in_device_system_albums(device.id)
    linked_public_ids = asset_ids_in_device_linked_public_albums(device.id)
    visible = (
        (MediaAsset.owner_user_id == owner_id)
        | MediaAsset.id.in_(public_ids)
        | MediaAsset.id.in_(linked_public_ids)
    )
    if collab_ids:
        visible = visible | ((MediaAsset.owner_user_id.in_(collab_ids)) & (MediaAsset.source_device_id == device.id))
    playback = cfg.get("playback") or {}
    if playback.get("source") == "storage_library":
        return []
    # Individually pinned photos from a template queue.  Public/system-album
    # photos stay readable even when their album is not linked to this device.
    pinned_ids = [str(x) for x in (playback.get("asset_ids") or []) if isinstance(x, str) and x.strip()]
    if pinned_ids:
        visible = visible | (MediaAsset.id.in_(pinned_ids) & MediaAsset.id.in_(asset_ids_in_system_albums()))
    assets = list(db.scalars(select(MediaAsset).where(MediaAsset.status == "active", MediaAsset.media_type == "image", visible)))
    display = cfg.get("display") or {}
    mount = display.get("mount_orientation")
    if (display.get("orientation_deg") == "auto"
            and display.get("mixed_orientation") == "filter"
            and mount in ("landscape", "portrait")):
        def _same_placement(asset: MediaAsset) -> bool:
            try:
                w, h = float(asset.width), float(asset.height)
            except (TypeError, ValueError):
                return True
            if w <= 0 or h <= 0:
                return True
            if mount == "landscape":
                return not (h > w * 1.02)
            return not (w > h * 1.02)
        assets = [a for a in assets if _same_placement(a)]
    if scene_album_id:
        linked = db.get(DeviceAlbum, (device.id, scene_album_id))
        if linked is None:
            return []
        sc_ids = {i.asset_id for i in db.scalars(select(AlbumItem).where(AlbumItem.album_id == scene_album_id))}
        # A scene tied to an album is intentionally scoped: an empty album must
        # not silently fall back to the wider photo pool.
        return [a for a in assets if a.id in sc_ids]
    sources = playback.get("sources") or []
    album_ids = [s.get("album_id") for s in sources if isinstance(s, dict) and s.get("album_id")]
    if album_ids or pinned_ids:
        # A queue selection exists: the candidate pool is exactly the union of
        # selected album contents (live: later additions join automatically)
        # and explicitly pinned photos.  Never fall back to the whole library
        # when every selected source has gone away.
        allowed_ids: set[str] = set(pinned_ids)
        linked = {d.album_id for d in db.scalars(select(DeviceAlbum).where(DeviceAlbum.device_id == device.id))}
        allowed_albums = [aid for aid in album_ids if aid in linked]
        if allowed_albums:
            allowed_ids.update(
                i.asset_id for i in db.scalars(select(AlbumItem).where(AlbumItem.album_id.in_(allowed_albums)))
            )
        assets = [a for a in assets if a.id in allowed_ids]
    return assets


def _source_preferences(
    db: Session, assets: list[MediaAsset], playback: dict
) -> tuple[dict[str, tuple[int, int]], dict[str, float]]:
    """Return each asset's position in the selected album playlist and its weight.

    The selected source order is significant for sequential playback.  Within
    an album, ``AlbumItem.position`` (the curated order) wins over creation time.
    Assets reachable through more than one selected source use the first source
    in the playlist for ordering and weighting.
    """
    sources = [s for s in (playback.get("sources") or []) if isinstance(s, dict) and s.get("album_id")]
    source_ids = [str(s["album_id"]) for s in sources]
    asset_ids = [a.id for a in assets]
    if not source_ids or not asset_ids:
        return {}, {}
    source_rank = {album_id: idx for idx, album_id in enumerate(source_ids)}
    source_weight = {
        str(s["album_id"]): max(0.1, float(s.get("weight", 1) or 1))
        for s in sources
    }
    rows = db.execute(
        select(AlbumItem.album_id, AlbumItem.asset_id, AlbumItem.position).where(
            AlbumItem.album_id.in_(source_ids), AlbumItem.asset_id.in_(asset_ids)
        )
    ).all()
    placements: dict[str, tuple[int, int]] = {}
    weights: dict[str, float] = {}
    for album_id, asset_id, position in rows:
        if album_id not in source_rank:
            continue
        placement = (source_rank[album_id], int(position))
        if asset_id not in placements or placement < placements[asset_id]:
            placements[asset_id] = placement
            weights[asset_id] = source_weight[album_id]
    return placements, weights


def order_assets_sequential(db: Session, cfg: dict, assets: list[MediaAsset]) -> list[MediaAsset]:
    """Order assets by playlist source order, then curated order inside each album."""
    if not assets:
        return []
    placements, _weights = _source_preferences(db, assets, cfg.get("playback") or {})
    if placements:
        missing = (10**9, 10**9)
        return sorted(assets, key=lambda a: (placements.get(a.id, missing), a.created_at, a.id))
    return sorted(assets, key=lambda a: (a.created_at, a.id))


def _pick_asset(db: Session, device: Device, state: DeviceState, cfg: dict, assets: list[MediaAsset], now: datetime) -> tuple[MediaAsset | None, list[MediaAsset], int | None]:
    if not assets:
        return None, [], None
    pb = cfg.get("playback") or {}
    no_repeat = max(0, int(pb.get("no_repeat_last") or 5))
    recent_rows = list(db.scalars(select(DevicePlayHistory).where(DevicePlayHistory.device_id == device.id).order_by(DevicePlayHistory.started_at.desc()).limit(max(no_repeat, 20))))
    recent_ids = [r.asset_id for r in recent_rows if r.asset_id]
    recent_set = set(recent_ids[:no_repeat]) if no_repeat else set()
    if state.current_asset_id:
        recent_set.add(state.current_asset_id)
    pool = [a for a in assets if a.id not in recent_set]
    if not pool:
        pool = [a for a in assets if a.id != state.current_asset_id] or assets[:]
    on_this_day_years: int | None = None
    if pb.get("history_today_first", True):
        try:
            tz = ZoneInfo((cfg.get("refresh") or {}).get("timezone") or "Asia/Shanghai")
        except Exception:
            tz = ZoneInfo("Asia/Shanghai")
        today = now.astimezone(tz).date()
        today_ids = {r.asset_id for r in db.scalars(select(DevicePlayHistory).where(DevicePlayHistory.device_id == device.id, DevicePlayHistory.asset_id.is_not(None))).all() if r.started_at and r.started_at.astimezone(tz).date() == today}
        # True "On This Day" priority: captured on same month/day in a prior year, not yet played today.
        anniv_hits: list[tuple[int, MediaAsset]] = []
        for a in pool:
            if a.id in today_ids or a.captured_at is None:
                continue
            cap_dt = a.captured_at if a.captured_at.tzinfo else a.captured_at.replace(tzinfo=timezone.utc)
            cap_local = cap_dt.astimezone(tz).date()
            if cap_local.month == today.month and cap_local.day == today.day and cap_local.year < today.year:
                anniv_hits.append((today.year - cap_local.year, a))
        if anniv_hits:
            anniv_hits.sort(key=lambda pair: (-pair[0], pair[1].created_at))
            on_this_day_years, chosen = anniv_hits[0]
            extras = [a for a in pool if a.id != chosen.id][:3]
            return chosen, extras, on_this_day_years
        fresh = [a for a in pool if a.id not in today_ids]
        if fresh:
            pool = fresh
    order = pb.get("order") or "weighted"
    chosen = None
    if order == "recent":
        pool.sort(key=lambda a: (a.created_at, a.id), reverse=True)
        chosen = pool[0]
    elif order == "sequential":
        ordered = order_assets_sequential(db, cfg, assets)
        ids = [a.id for a in ordered]
        cur_idx = ids.index(state.current_asset_id) if state.current_asset_id in ids else -1
        for step in range(1, len(ordered) + 1):
            cand = ordered[(cur_idx + step) % len(ordered)]
            if cand in pool:
                chosen = cand; break
        chosen = chosen or pool[0]
    else:
        seed = hashlib.sha256(f"{device.id}:{state.current_asset_id}:{int(now.timestamp() // 60)}".encode()).hexdigest()
        rng = random.Random(int(seed[:16], 16))
        if order == "weighted":
            boost = max(1, int(pb.get("favorites_boost") or 2))
            _placements, album_weights = _source_preferences(db, assets, pb)
            weights = [
                max(0.1, album_weights.get(a.id, 1.0)) * (boost if a.is_favorite else 1)
                for a in pool
            ]
            chosen = rng.choices(pool, weights=weights, k=1)[0]
        else:
            chosen = rng.choice(pool)
    extras = [a for a in pool if a.id != chosen.id][:3]
    return chosen, extras, on_this_day_years


def _pick_card_library_frame(
    db: Session, device: Device, state: DeviceState, cfg: dict, now: datetime
) -> tuple[DeviceCardFile | None, Frame | None]:
    """Choose a durable card-library frame without re-rendering or HTTPS.

    Card frames are already E6R1 payloads. They are eligible only after the
    storage reconciliation marked the row ``stored`` and their sha/size still
    match the trusted Frame. Fixed physical placement filters out frames whose
    baked canvas orientation would appear sideways.
    """
    rows = list(db.scalars(select(DeviceCardFile).where(
        DeviceCardFile.device_id == device.id,
        DeviceCardFile.status == "stored",
    )))
    display = cfg.get("display") or {}
    mount = display.get("mount_orientation")
    candidates: list[tuple[DeviceCardFile, Frame]] = []
    for row in rows:
        frame = device_storage._trusted_frame_for_row(db, device, row)
        if frame is None:
            continue
        frame_orient = int(frame.orientation_deg or 0) % 360
        if mount == "portrait" and frame_orient not in (90, 270):
            continue
        if mount == "landscape" and frame_orient not in (0, 180):
            continue
        candidates.append((row, frame))
    if not candidates:
        return None, None
    pb = cfg.get("playback") or {}
    no_repeat = max(0, int(pb.get("no_repeat_last") or 5))
    recent_rows = list(db.scalars(select(DevicePlayHistory).where(
        DevicePlayHistory.device_id == device.id,
        DevicePlayHistory.frame_id.is_not(None),
    ).order_by(DevicePlayHistory.started_at.desc()).limit(max(no_repeat, 20))))
    recent_ids = {r.frame_id for r in recent_rows if r.frame_id}
    recent_set = set(list(recent_ids)[:no_repeat]) if no_repeat else set()
    if state.current_frame_id:
        recent_set.add(state.current_frame_id)
    pool = [pair for pair in candidates if pair[1].id not in recent_set]
    if not pool:
        pool = [pair for pair in candidates if pair[1].id != state.current_frame_id] or candidates
    order = pb.get("order") or "weighted"
    ordered = sorted(candidates, key=lambda pair: (
        pair[0].stored_at or pair[0].created_at or now, pair[0].id,
    ))
    if order == "recent":
        ordered.reverse()
    if order in ("shuffle", "weighted"):
        seed = hashlib.sha256(f"{device.id}:card:{state.current_frame_id}:{int(now.timestamp() // 60)}".encode()).hexdigest()
        rng = random.Random(int(seed[:16], 16))
        return rng.choice(pool)
    if order == "sequential":
        cur_idx = next((i for i, (_, f) in enumerate(ordered) if f.id == state.current_frame_id), -1)
        for step in range(1, len(ordered) + 1):
            cand = ordered[(cur_idx + step) % len(ordered)]
            if cand in pool:
                return cand
    return pool[0]


def _audio_descriptor(db: Session, ad: AudioDelivery, frame_id: str | None = None) -> dict | None:
    clip = db.get(VoiceClip, ad.voice_clip_id) if ad.voice_clip_id else None
    if clip is None or clip.deleted_at is not None or clip.status != "ready" or not clip.object_id:
        return None
    if clip.asset_id:
        asset = db.get(MediaAsset, clip.asset_id)
        if asset is None or asset.status != "active":
            return None
    obj = db.get(StorageObject, clip.object_id)
    if obj is None or obj.state != "active":
        return None
    url = issue_object_url(obj, ttl_seconds=settings.device_signed_url_ttl_seconds, audience="audio")
    return {
        "delivery_id": ad.id, "clip_id": clip.id, "url": url["url"], "expires_at": url["expires_at"],
        "format": "ogg_opus", "sample_rate_hz": clip.sample_rate_hz or 16000, "channels": clip.channels or 1,
        "duration_ms": clip.duration_ms, "byte_size": clip.byte_size, "sha256": clip.sha256,
        "play_when": ad.play_when or "after_display", "attach_frame_id": frame_id,
        "text": clip.text or clip.title or "",
    }


def _make_plan(
    db: Session,
    device: Device,
    state: DeviceState,
    asset: MediaAsset | None,
    cfg: dict,
    now: datetime,
    reason: str,
    source: str,
    *,
    takeover: TakeoverEvent | None = None,
    template: str | None = None,
    palette_id: str | None = None,
    extra_assets: list[MediaAsset] | None = None,
    message_override: str | None = None,
    content_item: dict | None = None,
    on_this_day_years: int | None = None,
    template_params: dict | None = None,
    play_audio: bool = True,
) -> DisplayPlan | None:
    from ..routers.studio import persist_frame
    owner_uid = asset.owner_user_id if asset is not None else device.owner_user_id
    tpl_id = template or (cfg.get("display") or {}).get("template") or ("note_card_v1" if asset is None else "pure_canvas_v1")
    if tpl_id == "none":
        tpl_id = "pure_canvas_v1"
    if asset is None and (tpl_id not in TEMPLATE_MAP or not TEMPLATE_MAP[tpl_id].supports_no_photo):
        tpl_id = "note_card_v1"
    render_cfg = cfg
    if asset is not None:
        # Photos are shown as photos. The former decorative templates and
        # date/weather/battery overlays are retired from device playback: keep
        # only the user's fit/matte choice on the clean canvas. The template
        # engine stays available for API/backward compatibility, but no new
        # device frame can opt back into an overlay through legacy settings.
        tpl_id = "pure_canvas_v1"
        raw_params = template_params if template_params is not None else ((cfg.get("display") or {}).get("template_params") or {})
        template_params = {k: raw_params[k] for k in ("fit_mode", "matte_color") if k in raw_params}
        render_cfg = copy.deepcopy(cfg)
        display = render_cfg.setdefault("display", {})
        display["template"] = tpl_id
        display["template_params"] = template_params
        display["widgets"] = {
            "date": {"enabled": False, "show_weekday": False},
            "lunar": {"enabled": False},
            "weather": {"enabled": False, "city": "", "dress_advice": False},
            "indoor": {"enabled": False},
            "anniversary": {"enabled": False},
            "battery": {"mode": "hidden"},
            "caption": {"enabled": False},
            "voice_badge": False,
            "airdrop_badge": False,
        }
    try:
        result = render_service.render_composition(
            db, asset=asset, owner_user_id=owner_uid, config=render_cfg,
            template=tpl_id, template_params=template_params, palette_id=palette_id, extra_assets=extra_assets or [],
            orientation_deg=(render_cfg.get("display") or {}).get("orientation_deg") if asset is not None else None,
            device_state=state, message_override=message_override,
            content_item=content_item, on_this_day_years=on_this_day_years,
        )
        frame = persist_frame(db, asset=asset, owner_user_id=owner_uid, result=result)
    except APIError as exc:
        logger.warning("render skipped for device %s: %s", device.id, exc.code)
        return None
    except Exception:
        logger.exception("render failed for device %s", device.id)
        return None
    if content_item and content_item.get("id") and tpl_id in ("info_panel_v1", "note_card_v1"):
        ci = db.get(ContentItem, content_item["id"])
        if ci is not None:
            ci.used_count = (ci.used_count or 0) + 1
    plan = DisplayPlan(
        device_id=device.id, frame_id=frame.id, asset_id=(asset.id if asset else None), action="show", reason=reason,
        locked=bool(state.locked_asset_id), source=source, takeover_id=takeover.id if takeover else None,
        template=frame.template, status="planned", delivered_at=now,
    )
    db.add(plan); db.flush()
    state.current_plan_id = plan.id
    state.current_source = source
    if takeover is not None:
        takeover.plan_id = plan.id; takeover.status = "delivering"; takeover.updated_at = now
    # Auto-play a bound voice clip once when this photo is planned, subject to user config and DND.
    audio_cfg = cfg.get("audio") or {}
    if play_audio and asset is not None and audio_cfg.get("speaker_enabled", True) and audio_cfg.get("auto_play_photo_voice", True) and not in_dnd(now.astimezone(ZoneInfo((cfg.get("refresh") or {}).get("timezone") or "Asia/Shanghai")), cfg.get("dnd") or {}):
        clip = db.scalar(select(VoiceClip).where(VoiceClip.asset_id == asset.id, VoiceClip.status == "ready", VoiceClip.deleted_at.is_(None)).order_by(VoiceClip.created_at.desc()))
        if clip is not None:
            existing = db.scalar(select(AudioDelivery).where(AudioDelivery.device_id == device.id, AudioDelivery.voice_clip_id == clip.id, AudioDelivery.status.in_(("queued", "delivered"))))
            if existing is None:
                db.add(AudioDelivery(device_id=device.id, voice_clip_id=clip.id, asset_id=asset.id, play_when="after_display", status="queued"))
    if play_audio and takeover is not None and takeover.voice_clip_id:
        clip = db.get(VoiceClip, takeover.voice_clip_id)
        if clip is not None and clip.status == "ready":
            db.add(AudioDelivery(device_id=device.id, voice_clip_id=clip.id, asset_id=(asset.id if asset else None), takeover_id=takeover.id, play_when="after_display", status="queued"))
    return plan


def enqueue_display_refresh(
    db: Session,
    device: Device,
    previous_settings: dict,
    new_settings: dict,
    *,
    now: datetime | None = None,
) -> dict:
    """Re-render the *current* picture when its display recipe was changed.

    Saving palette/contrast/fit/template is a request about the picture the user
    is looking at now, not merely about the next scheduled photo. Without this,
    a device keeps its already-applied frame until the next refresh window.
    We only create a new plan from the same asset: no next-photo draw, no
    playback history advance, and no replay of an attached voice clip.
    """
    if (previous_settings.get("display") or {}) == (new_settings.get("display") or {}):
        return {"queued": False, "reason": "display_unchanged"}
    state = db.scalar(select(DeviceState).where(DeviceState.device_id == device.id).with_for_update())
    if state is None or not state.current_plan_id:
        return {"queued": False, "reason": "no_current_frame"}
    old_plan = db.get(DisplayPlan, state.current_plan_id)
    if old_plan is None or old_plan.device_id != device.id or old_plan.status not in ("planned", "delivered", "applied"):
        return {"queued": False, "reason": "no_current_frame"}
    pending = old_plan.status in ("planned", "delivered")
    asset_id = old_plan.asset_id if pending else (state.current_asset_id or old_plan.asset_id)
    asset = db.get(MediaAsset, asset_id) if asset_id else None
    if asset is not None and (asset.status != "active" or asset.deleted_at is not None):
        asset = None
    if asset is None and asset_id is not None:
        return {"queued": False, "reason": "asset_unavailable"}

    old_frame = db.get(Frame, old_plan.frame_id) if old_plan.frame_id else None
    old_template = (old_frame.template if old_frame is not None else old_plan.template) or ""
    new_template = (new_settings.get("display") or {}).get("template") or "pure_canvas_v1"
    effective_template = old_template if old_template and old_template != "none" else new_template
    # Grid is a multi-photo collage whose companions are chosen only during a
    # normal refresh. Do not replace it with a degraded single-photo copy.
    if effective_template == "grid_4_v1" or new_template == "grid_4_v1":
        return {"queued": False, "reason": "multi_photo_waits_for_refresh"}
    # Photo playback is clean-canvas only. A legacy template frame is not
    # preserved when the display recipe changes; the same photo is re-rendered
    # with the user's fit/matte settings and automatic orientation.
    if asset is not None:
        effective_template = "pure_canvas_v1"

    takeover = None
    if pending and old_plan.takeover_id:
        takeover = db.get(TakeoverEvent, old_plan.takeover_id)
        if takeover is not None and takeover.status not in ("queued", "delivering"):
            takeover = None
    if takeover is not None and asset is None:
        # A takeover may carry its own template (e.g. airdrop note). Preserve
        # that layout while applying the user's new display recipe.
        effective_template = (old_frame.template if old_frame is not None else takeover.template) or effective_template

    plan = _make_plan(
        db, device, state, asset, new_settings, now or utcnow(),
        "display_refresh", "config_refresh",
        takeover=takeover,
        template=effective_template,
        play_audio=False,
    )
    if plan is None:
        return {"queued": False, "reason": "render_failed"}
    if pending:
        old_plan.status = "superseded"
    return {
        "queued": True,
        "plan_id": plan.id,
        "frame_id": plan.frame_id,
        "asset_id": plan.asset_id,
        "reason": "display_refresh",
        "replaced_pending": pending,
    }


def enqueue_photo_preset_refresh(db: Session, asset: MediaAsset, *, now: datetime | None = None) -> list[dict]:
    """Re-render any device currently showing ``asset`` after its preset changed.

    This is a targeted current-screen refresh: no next-photo draw, no playback
    history advance and no voice replay. Pending plans for the same screen are
    superseded so an older render cannot arrive after the new recipe.
    """
    now = now or utcnow()
    results: list[dict] = []
    states = list(db.scalars(select(DeviceState).where(DeviceState.current_asset_id == asset.id).with_for_update()))
    for state in states:
        device = db.get(Device, state.device_id)
        if device is None or state.current_plan_id is None:
            continue
        old_plan = db.get(DisplayPlan, state.current_plan_id)
        if old_plan is None or old_plan.device_id != device.id or old_plan.status not in ("planned", "delivered", "applied"):
            continue
        cfg_row = db.get(DeviceConfig, device.id)
        cfg = cfg_row.settings if cfg_row is not None else default_device_settings(db)
        pending = old_plan.status in ("planned", "delivered")
        takeover = None
        if pending and old_plan.takeover_id:
            takeover = db.get(TakeoverEvent, old_plan.takeover_id)
            if takeover is not None and takeover.status not in ("queued", "delivering"):
                takeover = None
        plan = _make_plan(
            db, device, state, asset, cfg, now,
            "preset_refresh", "preset_refresh",
            takeover=takeover, template="pure_canvas_v1", play_audio=False,
        )
        if plan is None:
            results.append({"device_id": device.id, "queued": False, "reason": "render_failed"})
            continue
        if pending:
            old_plan.status = "superseded"
        results.append({
            "device_id": device.id, "queued": True, "plan_id": plan.id,
            "frame_id": plan.frame_id, "reason": "preset_refresh",
            "replaced_pending": pending,
        })
    db.flush()
    return results


def _due_announcements(db: Session, device: Device, cfg: dict, now: datetime) -> list[ScheduledAnnouncement]:
    rows = list(db.scalars(select(ScheduledAnnouncement).where(ScheduledAnnouncement.device_id == device.id, ScheduledAnnouncement.enabled == True, ScheduledAnnouncement.status == "pending", ScheduledAnnouncement.run_at <= now).order_by(ScheduledAnnouncement.run_at.asc()).limit(10)))  # noqa: E712
    return rows


def _sync_config_for_response(db: Session, device: Device, state: DeviceState, cfg: DeviceConfig) -> tuple[dict | None, str | None]:
    if cfg.version <= state.config_applied_version:
        return None, None
    if state.config_apply_error and "@" in state.config_apply_error:
        err, ver = state.config_apply_error.rsplit("@", 1)
        if err == "CONFIG_UNSUPPORTED" and ver == str(cfg.version):
            return None, "config_unsupported_skipped"
    return {"version": cfg.version, "schema_version": cfg.schema_version, "settings": cfg.settings}, None


def build_sync_response(db: Session, device: Device, payload: dict, *, request_ip: str | None = None, started_monotonic: float | None = None) -> dict:
    """Build one sync response and persist its side effects.

    ``started_monotonic`` is the ``time.monotonic()`` reading captured when the
    sync route was entered.  When supplied, the sync log records the elapsed
    server-side processing up to response assembly here (excluding response
    serialization, socket send and the route's later commit).  Direct callers
    that omit it leave ``DeviceSyncLog.latency_ms`` NULL instead of inventing a
    sample.
    """
    now = utcnow()
    ensure_device_config_state(db, device)
    cfg_row: DeviceConfig = db.get(DeviceConfig, device.id)
    state: DeviceState = db.get(DeviceState, device.id)
    state = db.scalar(select(DeviceState).where(DeviceState.device_id == device.id).with_for_update())
    cfg = cfg_row.settings or {}

    # First authenticated sync activates the device and closes enrollment atomically.
    if device.status == "pending":
        device.status = "active"
        device.activated_at = now
        from ..models import DeviceEnrollment
        enr = db.scalar(select(DeviceEnrollment).where(DeviceEnrollment.device_id == device.id).order_by(DeviceEnrollment.created_at.desc()))
        if enr is not None:
            enr.state = "active"; enr.activated_at = now; enr.enrollment_token_hash = None

    applied_from_device = _num((payload.get("state") or {}).get("config_applied_version"), int)
    if applied_from_device is not None and applied_from_device > state.config_applied_version:
        state.config_applied_version = applied_from_device
        if applied_from_device >= cfg_row.version:
            state.config_apply_error = None

    _apply_telemetry_to_state(state, payload, now)
    state.last_sync_at = now; state.last_seen_at = now; state.last_sync_ip = request_ip
    state.connection_state = "online"
    device.last_seen_at = now
    if (payload.get("firmware") or {}).get("version"):
        device.firmware_version = str(payload["firmware"]["version"])[:60]
    if payload.get("state"):
        st = payload["state"]
        # Accept device-reported current frame/asset when we have no pending local plan.
        local_plan = db.get(DisplayPlan, state.current_plan_id) if state.current_plan_id else None
        if local_plan is None or local_plan.status not in ("planned", "delivered"):
            if st.get("current_plan_id"):
                p = db.get(DisplayPlan, st["current_plan_id"])
                if p is not None and p.device_id == device.id:
                    state.current_plan_id = p.id
            if st.get("current_frame_id") and db.get(Frame, st["current_frame_id"]) is not None:
                state.current_frame_id = st["current_frame_id"]
            if st.get("current_asset_id") and db.get(MediaAsset, st["current_asset_id"]) is not None:
                state.current_asset_id = st["current_asset_id"]
    power_source = (payload.get("power") or {}).get("source") or state.power_source or "battery"
    if power_source not in ("battery", "usb"):
        power_source = "battery"
    state.power_source = power_source
    sync_device_health_alerts(db, device, state, now, mark_online=True)

    acks = payload.get("acks") or []
    handle_acks(db, device, state, acks, now)
    # Every sync can heal old OTA failures: if the device now reports running a
    # version at least as new as an open ota_failed target, that alert is stale
    # even when no success/trial_ok ack was ever persisted.  Newer targets stay
    # open, so an in-progress upgrade's failure is never cleared early.
    _resolve_ota_failures(
        db, device, now,
        running_version=state.firmware_version or device.firmware_version,
    )
    # The current sync's report is the delivery gate.  A missing storage field
    # (old firmware) leaves the prior inventory intact but never offers card
    # frames in this response.
    card_prefetch_enabled = device_storage.reconcile_storage_report(db, device, payload, now)
    # Storage commands have a 24h TTL.  Surface expiry on their card rows so
    # the user gets an explicit, retryable error instead of a row that looks
    # in-flight forever.  Legacy command types keep their existing semantics.
    device_storage.expire_card_commands(db, device, now)

    # Telemetry snapshot + optional batch samples.
    # Merge subsystems with power last so battery readings win any overlap, and
    # set power attribution explicitly from the normalized power source above.
    # environment.source ("shtc3") identifies the climate sensor and must never
    # become DeviceTelemetry.power_source.  The same-sync state block carries
    # uptime/heap; persist only values actually reported (no fake zeros, no
    # stale carry-forward from DeviceState).
    if payload.get("power") or payload.get("environment") or payload.get("network"):
        snap = {}
        for src_k in ("environment", "network", "power"):
            snap.update(payload.get(src_k) or {})
        snap["power_source"] = power_source
        reported_state = payload.get("state")
        if isinstance(reported_state, dict):
            for state_key in ("uptime_s", "free_heap_bytes"):
                if reported_state.get(state_key) is not None:
                    snap[state_key] = reported_state[state_key]
        snap["recorded_at"] = payload.get("recorded_at") or now.isoformat()
        try:
            record_telemetry(db, device.id, snap, source="sync", received_at=now)
        except Exception:
            logger.exception("telemetry snapshot failed")
    for sample in (payload.get("telemetry") or [])[:240]:
        if isinstance(sample, dict):
            try:
                record_telemetry(db, device.id, sample, source="sync", received_at=now, clock_estimated=not bool(sample.get("recorded_at")))
            except Exception:
                logger.exception("telemetry batch row failed")

    notices: list[str] = []
    timezone_name = ((cfg.get("refresh") or {}).get("timezone") or "Asia/Shanghai")
    try:
        tz = ZoneInfo(timezone_name)
    except Exception:
        tz = ZoneInfo("Asia/Shanghai")
    local_now = now.astimezone(tz)
    dnd_active = in_dnd(local_now, cfg.get("dnd") or {})
    active_scene = _active_scene(cfg, local_now)
    content_item = _pick_content_item(db, device, cfg)

    # 1) Re-offer an unacknowledged pending plan (before deciding a new image).
    display: dict = {"plan_id": None, "action": "keep", "reason": "no_content", "locked": False, "frame": None, "render_job": None, "poll_after_ms": None}
    pending_plan = db.get(DisplayPlan, state.current_plan_id) if state.current_plan_id else None
    valid_pending = None
    if pending_plan is not None and pending_plan.device_id == device.id and pending_plan.status in ("planned", "delivered"):
        if pending_plan.asset_id is None:
            valid_pending = pending_plan
        else:
            asset_p = db.get(MediaAsset, pending_plan.asset_id)
            if asset_p is None or asset_p.status != "active":
                pending_plan.status = "cancelled"
            elif asset_p.owner_user_id != device.owner_user_id and db.scalar(select(DeviceCollaborator).where(DeviceCollaborator.device_id == device.id, DeviceCollaborator.user_id == asset_p.owner_user_id, DeviceCollaborator.status == "active")) is None and not asset_in_system_album(db, asset_p.id):
                pending_plan.status = "cancelled"
                if pending_plan.takeover_id:
                    ev = db.get(TakeoverEvent, pending_plan.takeover_id)
                    if ev: ev.status = "cancelled"
            else:
                valid_pending = pending_plan

    if valid_pending is not None and not dnd_active:
        frame = db.get(Frame, valid_pending.frame_id) if valid_pending.frame_id else None
        descriptor = _frame_descriptor(db, frame, db.get(MediaAsset, valid_pending.asset_id) if valid_pending.asset_id else None) if frame else None
        if descriptor:
            display = {"plan_id": valid_pending.id, "action": "show", "reason": valid_pending.reason, "locked": bool(state.locked_asset_id), "frame": descriptor, "render_job": None, "poll_after_ms": None}
        else:
            valid_pending.status = "failed"; valid_pending.error_code = "FRAME_MISSING"
            state.current_plan_id = None
    elif dnd_active:
        display["reason"] = "dnd"

    if display["action"] == "keep" and not dnd_active:
        # 2) Lock, then takeover, then scheduled refresh / first sync.
        selected = None; source = ""; reason = ""; takeover = None; extras: list[MediaAsset] = []; on_this_day_years = None
        locked_asset = None
        if state.locked_asset_id:
            lock_valid = state.lock_expires_at is None or state.lock_expires_at > now
            a = db.get(MediaAsset, state.locked_asset_id)
            if lock_valid and a is not None and a.status == "active":
                locked_asset = a
            else:
                state.locked_asset_id = None; state.lock_expires_at = None; state.lock_mode = None
        if locked_asset is not None:
            # Only re-plan when we have no current displayed frame, or the current is not the locked one.
            if state.current_asset_id != locked_asset.id or not state.current_plan_id:
                selected, source, reason = locked_asset, "locked", "locked"
        if selected is None:
            takeover = _active_takeover(db, device, now, state)
            if takeover is not None and takeover.asset_id:
                a = db.get(MediaAsset, takeover.asset_id)
                if a is not None and a.status == "active":
                    selected, source, reason = a, ("airdrop" if takeover.kind in ("airdrop", "webhook") else takeover.kind), ("airdrop_next" if takeover.kind in ("airdrop", "webhook") else "takeover")
        if selected is None and takeover is None:
            if (cfg.get("playback") or {}).get("source") == "storage_library":
                need_card_pick = (
                    state.current_frame_id is None
                    or state.current_source != "storage_library"
                    or _is_refresh_due(state.last_refresh_at, now, cfg, power_source)
                )
                card_row, card_frame = _pick_card_library_frame(db, device, state, cfg, now) if need_card_pick else (None, None)
                if not need_card_pick:
                    display["reason"] = "waiting"
                elif card_frame is not None:
                    if state.current_frame_id == card_frame.id and state.current_plan_id:
                        display["reason"] = "waiting"
                    else:
                        plan = DisplayPlan(
                            device_id=device.id, frame_id=card_frame.id, asset_id=card_frame.media_id,
                            action="show", reason="storage_library", locked=bool(state.locked_asset_id),
                            source="storage_library", template=card_frame.template, status="planned",
                            delivered_at=now,
                        )
                        db.add(plan); db.flush()
                        state.current_plan_id = plan.id
                        state.current_source = "storage_library"
                        card_asset = db.get(MediaAsset, card_frame.media_id) if card_frame.media_id else None
                        descriptor = _frame_descriptor(db, card_frame, card_asset)
                        if descriptor is not None:
                            display = {
                                "plan_id": plan.id, "action": "show", "reason": "storage_library",
                                "locked": bool(state.locked_asset_id), "frame": descriptor,
                                "render_job": None, "poll_after_ms": None,
                            }
                        else:
                            plan.status = "failed"; plan.error_code = "FRAME_MISSING"
                            display["reason"] = "storage_library_missing"
                else:
                    display["reason"] = "storage_library_empty"
            else:
                assets = _eligible_assets(db, device, cfg, scene_album_id=(active_scene.get("album_id") if active_scene else None))
                if assets:
                    if state.current_asset_id is None and state.current_frame_id is None:
                        selected, extras, on_this_day_years = _pick_asset(db, device, state, cfg, assets, now)
                        source, reason = "library", "first_sync"
                    elif _is_refresh_due(state.last_refresh_at, now, cfg, power_source):
                        selected, extras, on_this_day_years = _pick_asset(db, device, state, cfg, assets, now)
                        source, reason = "library", "scheduled_refresh"
                    else:
                        display["reason"] = "waiting"
                else:
                    display["reason"] = "no_content"
        if selected is not None:
            extra_assets = extras if (takeover is None and not state.locked_asset_id) else []
            effective_tpl = (takeover.template if takeover and takeover.template else None) or (active_scene.get("template") if active_scene and not takeover else None)
            effective_pal = (active_scene.get("palette_id") if active_scene and not takeover else None)
            if (effective_tpl or (cfg.get("display") or {}).get("template")) == "grid_4_v1" and not extra_assets:
                pool = [a for a in _eligible_assets(db, device, cfg) if a.id != selected.id]
                extra_assets = pool[:3]
            plan = _make_plan(
                db, device, state, selected, cfg, now, reason, source,
                takeover=takeover, template=effective_tpl, palette_id=effective_pal,
                extra_assets=extra_assets,
                message_override=(takeover.message_text if takeover and takeover.message_text else None),
                content_item=content_item, on_this_day_years=on_this_day_years,
            )
            if plan is not None:
                frame = db.get(Frame, plan.frame_id)
                descriptor = _frame_descriptor(db, frame, selected)
                display = {"plan_id": plan.id, "action": "show", "reason": reason, "locked": bool(state.locked_asset_id), "frame": descriptor, "render_job": None, "poll_after_ms": None}
            else:
                display["reason"] = "render_failed"
                notices.append("画面生成失败，已保留当前画面，稍后重试。")
        elif takeover is not None:
            msg_text = (takeover.message_text or "").strip()
            if msg_text:
                # Render a real typographic E6R1 note card so message-only airdrops actually appear on screen.
                note_tpl = takeover.template if (takeover.template in TEMPLATE_MAP and TEMPLATE_MAP[takeover.template].supports_no_photo) else "note_card_v1"
                plan = _make_plan(
                    db, device, state, None, cfg, now, "airdrop_note", "airdrop",
                    takeover=takeover, template=note_tpl, message_override=msg_text,
                    # Replace (not merge) the editable text map so a saved note-card
                    # body or another template's title can never shadow the airdrop.
                    template_params={"texts": {"body": msg_text, "title": ""}},
                    content_item=None,
                )
                if plan is not None:
                    frame = db.get(Frame, plan.frame_id)
                    descriptor = _frame_descriptor(db, frame, None)
                    display = {"plan_id": plan.id, "action": "show", "reason": "airdrop_note", "locked": bool(state.locked_asset_id), "frame": descriptor, "render_job": None, "poll_after_ms": None}
                else:
                    notices.append(msg_text[:160])
                    takeover.status = "displayed"; takeover.updated_at = now
            else:
                # Pure voice-only takeover: deliver audio without changing the display frame.
                if takeover.voice_clip_id:
                    clip = db.get(VoiceClip, takeover.voice_clip_id)
                    if clip is not None and clip.status == "ready":
                        existing = db.scalar(select(AudioDelivery).where(AudioDelivery.device_id == device.id, AudioDelivery.takeover_id == takeover.id, AudioDelivery.status.in_(("queued", "delivered"))))
                        if existing is None:
                            db.add(AudioDelivery(device_id=device.id, voice_clip_id=clip.id, takeover_id=takeover.id, play_when="now", status="queued"))
                    takeover.status = "delivering"; takeover.updated_at = now
                else:
                    takeover.status = "displayed"; takeover.updated_at = now

    # 3) Due reminders/announcements.
    due = _due_announcements(db, device, cfg, now)
    for ann in due:
        if dnd_active:
            break
        created_ad = None
        if ann.voice_clip_id:
            clip = db.get(VoiceClip, ann.voice_clip_id)
            if clip is not None and clip.status == "ready" and clip.deleted_at is None:
                ad = AudioDelivery(device_id=device.id, voice_clip_id=clip.id, asset_id=ann.asset_id, announcement_id=ann.id, play_when="now", status="queued")
                db.add(ad); db.flush()
                ann.audio_delivery_id = ad.id; created_ad = ad
        ann.status = "sent"; ann.sent_at = now
        if created_ad is None and ann.text:
            notices.append(f"{ann.title}: {ann.text}"[:200])
            audit(db, action="announcement.text_delivered", resource_type="scheduled_announcement", resource_id=ann.id, actor_type="device", actor_id=device.id, details={"title": ann.title})

    # 4) Queued audio deliveries.
    audio_clips: list[dict] = []
    if not dnd_active and ((cfg.get("audio") or {}).get("speaker_enabled", True)):
        ads = list(db.scalars(select(AudioDelivery).where(AudioDelivery.device_id == device.id, AudioDelivery.status.in_(("queued", "delivered"))).order_by(AudioDelivery.created_at.asc()).limit(5)))
        for ad in ads:
            if ad.status == "delivered" and ad.delivered_at and (now - ad.delivered_at) > timedelta(minutes=10):
                # Do not indefinitely re-offer unacked audio that the device has moved past.
                ad.status = "failed"; ad.error_code = "AUDIO_ACK_TIMEOUT"
                continue
            desc = _audio_descriptor(db, ad, frame_id=display.get("plan_id") and display.get("frame", {}).get("frame_id") if display.get("frame") else None)
            if desc is None:
                ad.status = "failed"; ad.error_code = "AUDIO_UNAVAILABLE"
                continue
            if display.get("frame"):
                desc["attach_frame_id"] = display["frame"]["frame_id"]
            audio_clips.append(desc)
            ad.status = "delivered"; ad.delivered_at = ad.delivered_at or now
        # Expire stale queued audio (>24h)
        for ad in db.scalars(select(AudioDelivery).where(AudioDelivery.device_id == device.id, AudioDelivery.status == "queued", AudioDelivery.created_at < now - timedelta(hours=24))):
            ad.status = "failed"; ad.error_code = "AUDIO_OFFER_EXPIRED"

    # 5) Commands.
    commands_out = []
    for cmd in db.scalars(select(DeviceCommand).where(DeviceCommand.device_id == device.id, DeviceCommand.status == "queued", DeviceCommand.expires_at > now).order_by(DeviceCommand.created_at.asc()).limit(10)):
        commands_out.append({"id": cmd.id, "type": cmd.type, "payload": cmd.payload or {}, "expires_at": iso(cmd.expires_at), "idempotency_key": cmd.idempotency_key})
        cmd.status = "delivered"; cmd.delivered_at = now

    # 5b) Explicit user-managed card library uploads.  This is separate from
    # the legacy rolling offline cache and is gated by this sync's mounted card.
    card_frames = device_storage.build_card_prefetch(
        db, device, now=now, enabled=card_prefetch_enabled, descriptor_factory=_frame_descriptor
    )

    # 6) OTA.
    ota = _build_ota_object(db, device, state, now)

    # 7) Config only if newer than applied version.
    config_out, config_skip = _sync_config_for_response(db, device, state, cfg_row)
    if config_skip:
        notices.append("设备报告不支持当前配置，已暂停下发；管理员可修改后重试。")

    # 8) next_sync_at.
    next_at, next_reason = recompute_next_sync(
        db, device, state, cfg,
        now=now,
        power_source=power_source,
        display=display,
        ota=ota,
        card_prefetch_enabled=card_prefetch_enabled,
    )

    response = {
        "protocol": 1, "request_id": payload.get("request_id") or "srv-" + now.strftime("%Y%m%d%H%M%S"),
        "server_time": iso(now), "next_sync_at": iso(next_at), "next_sync_reason": next_reason,
        "config": config_out, "display": display, "audio_clips": audio_clips, "commands": commands_out,
        "prefetch": {
            "cache_count": int((cfg.get("offline") or {}).get("cache_count") or 8),
            "frames": card_frames,
        },
        "ota": ota, "notices": notices,
    }
    # 9) Audit, sync log and idempotency cache.
    # Server-side latency: route entry -> response assembled.  It includes
    # auth, body parsing, cache lookup and content selection, and excludes JSON
    # serialization, socket send and the post-build commit.  No timestamp from
    # the route (other callers) means no measurement: leave latency_ms NULL.
    latency_ms: int | None = None
    if started_monotonic is not None:
        latency_ms = int(round(max(0.0, time.monotonic() - started_monotonic) * 1000))
    req_id = payload.get("request_id") or response["request_id"]
    audit(db, action="device.sync", resource_type="device", resource_id=device.id, actor_type="device", actor_id=device.id,
          details={"request_id": req_id, "action": display["action"], "reason": display["reason"], "config_version": cfg_row.version, "next_reason": next_reason})
    db.add(DeviceSyncLog(device_id=device.id, request_id=str(req_id)[:64], http_status=200, result="ok", action=display["action"],
                         plan_id=display.get("plan_id"), config_version=(config_out or {}).get("version"), latency_ms=latency_ms,
                         next_sync_at=next_at, client_ip=request_ip))
    cache_request_id = str(req_id)[:64]
    cache = db.scalar(select(DeviceSyncCache).where(
        DeviceSyncCache.device_id == device.id,
        DeviceSyncCache.request_id == cache_request_id,
    ))
    if cache is None:
        cache = DeviceSyncCache(
            device_id=device.id, request_id=cache_request_id,
            response_json=response, expires_at=now + timedelta(minutes=10),
        )
        db.add(cache)
    else:
        # The route only falls through to this slow path when the cached
        # response is missing or expired. (device_id, request_id) is unique, so
        # inserting another row for an expired retry would violate
        # uq_device_sync_request and turn the retry into a 500. Refresh the
        # existing row in place: one row, fresh response, fresh 10-minute lease.
        cache.response_json = response
        cache.expires_at = now + timedelta(minutes=10)
        cache.created_at = now
    db.flush()
    return response
