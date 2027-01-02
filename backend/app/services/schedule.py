"""Pure next-wake computation: refresh schedules, polling, reminders, DND and min interval."""
from __future__ import annotations

from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo


def _localize(day: datetime, hhmm: str, tz: ZoneInfo) -> datetime:
    h, m = [int(x) for x in hhmm.split(":")]
    return datetime.combine(day.astimezone(tz).date(), time(h, m), tzinfo=tz)


def in_dnd(local_now: datetime, dnd: dict) -> bool:
    if not dnd or not dnd.get("enabled"):
        return False
    start, end = dnd.get("start") or "22:30", dnd.get("end") or "07:00"
    sh, sm = [int(x) for x in start.split(":")]
    eh, em = [int(x) for x in end.split(":")]
    cur = local_now.hour * 60 + local_now.minute
    s, e = sh * 60 + sm, eh * 60 + em
    if s == e:
        return False
    if s < e:
        return s <= cur < e
    return cur >= s or cur < e


def dnd_end_after(local_dt: datetime, dnd: dict) -> datetime:
    """Return the next local datetime outside DND, given a datetime inside DND."""
    if not in_dnd(local_dt, dnd):
        return local_dt
    eh, em = [int(x) for x in (dnd.get("end") or "07:00").split(":")]
    candidate = local_dt.replace(hour=eh, minute=em, second=0, microsecond=0)
    if candidate <= local_dt:
        candidate += timedelta(days=1)
    return candidate


def compute_next_sync(
    now: datetime,
    settings: dict,
    *,
    power_source: str = "battery",
    pending_action: bool = False,
    reminders: list[datetime] | None = None,
    ota_available: bool = False,
    min_refresh_minutes: int | None = None,
) -> tuple[datetime, str]:
    """Compute (next_sync_at UTC, reason). Timezone-aware inputs expected."""
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    now_utc = now.astimezone(timezone.utc)
    refresh = settings.get("refresh") or {}
    delivery = settings.get("delivery") or {}
    dnd = settings.get("dnd") or {}
    try:
        tz = ZoneInfo(refresh.get("timezone") or "Asia/Shanghai")
    except Exception:
        tz = ZoneInfo("Asia/Shanghai")
    local_now = now_utc.astimezone(tz)
    min_refresh = int(min_refresh_minutes if min_refresh_minutes is not None else 15)
    channel = "usb" if power_source == "usb" else "battery"
    rcfg = refresh.get(channel) or refresh.get("battery") or {}
    mode = rcfg.get("mode") or "interval"
    candidates: list[tuple[datetime, str]] = []
    if mode == "interval":
        interval = max(min_refresh, int(rcfg.get("interval_minutes") or 360))
        candidates.append((now_utc + timedelta(minutes=interval), "scheduled_refresh"))
    elif mode == "daily":
        times = [t for t in (rcfg.get("daily_times") or []) if isinstance(t, str) and ":" in t]
        upcoming: list[datetime] = []
        for tstr in times:
            hhmm = ":".join(tstr.split(":")[:2])
            cand_local = _localize(local_now, hhmm, tz)
            if cand_local <= local_now:
                cand_local = _localize(local_now + timedelta(days=1), hhmm, tz)
            upcoming.append(cand_local.astimezone(timezone.utc))
        if upcoming:
            candidates.append((min(upcoming), "scheduled_refresh"))
    # Poll check applies to sleeping/battery devices and to USB when realtime is off.
    poll = int(delivery.get("sleep_poll_minutes") or 0)
    if poll > 0 and (power_source != "usb" or not delivery.get("usb_realtime", True)):
        candidates.append((now_utc + timedelta(minutes=max(min_refresh, poll)), "poll_check"))
    if delivery.get("wake_for_reminders") and reminders:
        upcoming_r = sorted([r.astimezone(timezone.utc) for r in reminders if r is not None])
        if upcoming_r:
            cand = upcoming_r[0]
            if cand < now_utc:
                cand = now_utc + timedelta(seconds=5)
            candidates.append((cand, "reminder"))
    if ota_available:
        candidates.append((now_utc + timedelta(seconds=20), "ota"))
    if pending_action:
        candidates.append((now_utc + timedelta(seconds=5), "action_pending"))
    if not candidates:
        candidates.append((now_utc + timedelta(minutes=max(min_refresh, 360)), "manual_only"))
    reason_priority = {"action_pending": 0, "ota": 1, "reminder": 2, "scheduled_refresh": 3, "poll_check": 4, "manual_only": 5}
    candidates.sort(key=lambda x: (x[0], reason_priority.get(x[1], 9)))
    next_utc, reason = candidates[0]
    # Enforce no tight loop for scheduled/poll/manual candidates. Reminder/action candidates have explicit timing.
    if reason in ("scheduled_refresh", "poll_check", "manual_only"):
        floor = now_utc + timedelta(minutes=max(1, min_refresh)) if reason != "poll_check" else now_utc + timedelta(minutes=max(1, min(min_refresh, poll or min_refresh)))
        if next_utc < floor:
            next_utc = floor
    # DND: postpone quiet candidates to the end of DND. Urgent action_pending and OTA keep immediate timing.
    if reason not in ("action_pending", "ota"):
        local_next = next_utc.astimezone(tz)
        if in_dnd(local_next, dnd):
            shifted = dnd_end_after(local_next, dnd).astimezone(timezone.utc)
            next_utc = shifted
    return next_utc, reason


def is_online(device_state, now: datetime, window_seconds: int = 90) -> bool:
    last = getattr(device_state, "last_seen_at", None)
    if last is None:
        return False
    if last.tzinfo is None:
        last = last.replace(tzinfo=timezone.utc)
    return (now - last).total_seconds() <= window_seconds
