"""Host tests for battery deep-sleep gating and USB/WS sync pacing (D-1/D-2).

Three layers:
  * a tiny C++ harness compiled with Zig (or any host C++ compiler) exercises
    the pure timing helpers in cloud_ws.h across their boundaries;
  * a deterministic host state machine below drives those compiled helpers
    through sync, Wi-Fi jitter, WS loss/recovery, deep sleep and the DND/trial/
    USB exceptions (correction of t7 review findings T7-1..T7-5);
  * source assertions on cloud_app.cpp verify that those helpers are wired to
    the real standby/deep-sleep, sync-cap and WS-loss paths, and that battery
    standby can no longer be pinned awake by ``cloud_ws_connected()`` alone.

No ESP-IDF, radio, panel or device is touched.
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
MODE = ROOT / "components" / "cloud_mode"
INCLUDE = MODE / "include"
APP = MODE / "cloud_app.cpp"
HEADER = INCLUDE / "cloud_ws.h"
TESTS = Path(__file__).resolve().parent
HARNESS = TESTS / "realtime_policy_harness.cpp"
BUILD = TESTS / ".build" / "realtime_policy"
BIN = BUILD / ("realtime_policy_harness.exe" if os.name == "nt" else "realtime_policy_harness")

SECOND = 1_000_000  # microseconds
BASE_US = 5_000_000_000
NOW_S = 1_800_000_000


def _compiler() -> list[str] | None:
    zig = os.environ.get("ZIG") or shutil.which("zig")
    if zig:
        return [zig, "c++"]
    for name in ("g++", "clang++", "c++"):
        exe = shutil.which(name)
        if exe:
            return [exe]
    return None


def _build() -> Path:
    compiler = _compiler()
    if compiler is None:
        pytest.skip("no host C++ compiler (set ZIG or install Zig/g++)")
    BUILD.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    for src in (HARNESS, HEADER):
        digest.update(src.read_bytes())
    stamp = BUILD / "source.sha256"
    if BIN.exists() and stamp.exists() and stamp.read_text().strip() == digest.hexdigest():
        return BIN
    cmd = [
        *compiler, "-std=c++17", "-O2", "-Wall", "-Wextra",
        "-I", str(INCLUDE), str(HARNESS), "-o", str(BIN),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        raise RuntimeError(f"realtime policy harness compile failed:\n{proc.stdout}\n{proc.stderr}")
    if "warning:" in proc.stderr:
        print(proc.stderr.strip())
    stamp.write_text(digest.hexdigest())
    return BIN


@pytest.fixture(scope="module")
def harness() -> Path:
    return _build()


def _run(binary: Path, *args) -> str:
    proc = subprocess.run(
        [str(binary), *[str(a) for a in args]],
        text=True, encoding="utf-8", capture_output=True, timeout=20,
    )
    assert proc.returncode == 0, f"{args}: {proc.stderr}"
    return proc.stdout.strip()


# --------------------------------------------------------------------------- pure helpers


def test_policy_constants_are_short_and_bounded(harness):
    assert _run(harness, "constants") == (
        "grace_us=95000000 window_us=60000000 budget_us=95000000 usb_ws_s=300 usb_no_ws_s=60"
    )


def test_battery_hint_window_is_bounded_and_never_extends_itself(harness):
    assert _run(harness, "window", 0, BASE_US) == "0"
    assert _run(harness, "window", -1, BASE_US) == "0"
    assert _run(harness, "window", BASE_US, BASE_US - 1) == "0"
    assert _run(harness, "window", BASE_US, BASE_US) == "1"
    assert _run(harness, "window", BASE_US, BASE_US + 60 * SECOND - 1) == "1"
    # At the 60 s boundary the window is closed; it cannot be prolonged by the
    # caller because the helper is a pure function of the armed timestamp.
    assert _run(harness, "window", BASE_US, BASE_US + 60 * SECOND) == "0"
    assert _run(harness, "window", BASE_US, BASE_US + 3_600 * SECOND) == "0"


def test_reconnect_grace_is_bounded_to_95_seconds(harness):
    assert _run(harness, "grace", 0, BASE_US) == "0"
    assert _run(harness, "grace", BASE_US, BASE_US - 1) == "0"
    assert _run(harness, "grace", BASE_US, BASE_US) == "1"
    assert _run(harness, "grace", BASE_US, BASE_US + 94999999) == "1"
    assert _run(harness, "grace", BASE_US, BASE_US + 95000000) == "0"
    assert _run(harness, "grace", BASE_US, BASE_US + 3600 * SECOND) == "0"


def test_battery_arm_moves_only_on_sync_wake_and_usb_realtime_clears(harness):
    # A successful sync/wake (arm_on_sync=1) moves the single battery anchor.
    assert _run(harness, "arm", 0, 0, 1, 1, BASE_US) == str(BASE_US)
    assert _run(harness, "arm", BASE_US, 0, 1, 1, BASE_US + 30 * SECOND) == str(BASE_US + 30 * SECOND)
    # Wi-Fi/WS recovery restart (arm_on_sync=0) preserves the existing anchor.
    assert _run(harness, "arm", BASE_US, 0, 1, 0, BASE_US + 30 * SECOND) == str(BASE_US)
    assert _run(harness, "arm", 0, 0, 1, 0, BASE_US) == "0"
    # USB realtime clears the anchor regardless of the restart reason.
    assert _run(harness, "arm", BASE_US, 1, 1, 0, BASE_US + 30 * SECOND) == "0"
    assert _run(harness, "arm", BASE_US, 1, 1, 1, BASE_US + 30 * SECOND) == "0"
    # USB charging with usb_realtime off is battery-like.
    assert _run(harness, "arm", BASE_US, 1, 0, 1, BASE_US + 30 * SECOND) == str(BASE_US + 30 * SECOND)
    assert _run(harness, "arm", BASE_US, 1, 0, 0, BASE_US + 30 * SECOND) == str(BASE_US)
    # A missing/non-monotonic clock never arms a new window.
    assert _run(harness, "arm", BASE_US, 0, 1, 1, 0) == str(BASE_US)
    assert _run(harness, "arm", 0, 0, 1, 1, 0) == "0"


def test_battery_awake_budget_is_absolute_at_95_seconds(harness):
    assert _run(harness, "budget", 0, BASE_US) == "0"
    assert _run(harness, "budget", -1, BASE_US) == "0"
    assert _run(harness, "budget", BASE_US, BASE_US - 1) == "0"
    assert _run(harness, "budget", BASE_US, BASE_US) == "1"
    assert _run(harness, "budget", BASE_US, BASE_US + 95 * SECOND - 1) == "1"
    assert _run(harness, "budget", BASE_US, BASE_US + 95 * SECOND) == "0"
    # Even a fresh reconnect grace cannot keep the device awake past the
    # sync/wake-anchored budget.
    assert _run(harness, "budget", BASE_US, BASE_US + 3600 * SECOND) == "0"


def test_realtime_keeps_awake_unifies_window_grace_and_absolute_budget(harness):
    sync = BASE_US
    # Connected inside the 60 s window: the window alone decides (no grace
    # extension for an initial connection), so stand-by ends exactly at 60 s.
    assert _run(harness, "keep", 1, 1, 0, sync, sync, sync + 60 * SECOND - 1) == "1"
    assert _run(harness, "keep", 1, 1, 0, sync, sync, sync + 60 * SECOND) == "0"
    assert _run(harness, "keep", 1, 1, 0, sync, sync, sync + 95 * SECOND - 1) == "0"
    # A reconnect after the window (flag latched by the caller on transition)
    # may use the remaining reconnect grace, never beyond the 95 s budget.
    assert _run(harness, "keep", 1, 1, 1, sync, sync, sync + 60 * SECOND) == "1"
    assert _run(harness, "keep", 1, 1, 1, sync, sync, sync + 95 * SECOND - 1) == "1"
    assert _run(harness, "keep", 1, 1, 1, sync, sync, sync + 95 * SECOND) == "0"
    # Even if the caller refreshes attempt_us, the sync/wake anchor still caps
    # total awake time at 95 s.
    assert _run(harness, "keep", 1, 0, 0, sync, sync + 80 * SECOND, sync + 95 * SECOND) == "0"
    # Disconnected inside the budget keeps the bounded reconnect grace.
    assert _run(harness, "keep", 1, 0, 0, sync, sync, sync + 70 * SECOND) == "1"
    assert _run(harness, "keep", 1, 0, 1, sync, sync, sync + 95 * SECOND) == "0"
    # No sync/wake anchor (e.g. cleared by USB realtime or deep sleep) means
    # battery standby is never kept awake, whatever the attempt timestamp.
    assert _run(harness, "keep", 1, 1, 1, 0, sync, sync + 1 * SECOND) == "0"
    assert _run(harness, "keep", 1, 0, 1, 0, sync, sync + 1 * SECOND) == "0"
    # A not-started client uses the same bounded grace, never a connected path.
    assert _run(harness, "keep", 0, 0, 1, sync, sync, sync + 1 * SECOND) == "1"


def test_usb_realtime_fallback_clamps_any_ws_unavailable_state(harness):
    far = NOW_S + 3600
    # WS not actually up (Wi-Fi lost, stopped, start failed, or dropped before
    # a transition was observed): any far plan is pulled to now+60.
    assert _run(harness, "usbfallback", far, NOW_S, 1, 1, 0) == str(NOW_S + 60)
    # Only USB + usb_realtime + WS-down reaches the clamp.
    assert _run(harness, "usbfallback", far, NOW_S, 1, 1, 1) == str(far)
    assert _run(harness, "usbfallback", far, NOW_S, 0, 1, 0) == str(far)
    assert _run(harness, "usbfallback", far, NOW_S, 1, 0, 0) == str(far)
    # Earlier work (report retry, pending action) is never delayed, and an
    # unknown plan / clock is left unchanged.
    assert _run(harness, "usbfallback", NOW_S + 20, NOW_S, 1, 1, 0) == str(NOW_S + 20)
    assert _run(harness, "usbfallback", 0, NOW_S, 1, 1, 0) == "0"
    assert _run(harness, "usbfallback", far, 0, 1, 1, 0) == str(far)


def test_usb_sync_cap_depends_only_on_live_ws_health(harness):
    assert _run(harness, "usbcap", 1) == "300"
    assert _run(harness, "usbcap", 0) == "60"


def test_sync_cap_clamps_far_plans_but_preserves_sooner_work(harness):
    far = NOW_S + 3600
    assert _run(harness, "cap", far, NOW_S, 300) == str(NOW_S + 300)
    assert _run(harness, "cap", far, NOW_S, 60) == str(NOW_S + 60)
    # A sooner plan (e.g. pending action, OTA report retry) is never moved out.
    assert _run(harness, "cap", NOW_S + 120, NOW_S, 300) == str(NOW_S + 120)
    assert _run(harness, "cap", NOW_S + 20, NOW_S, 60) == str(NOW_S + 20)
    assert _run(harness, "cap", NOW_S - 10, NOW_S, 300) == str(NOW_S - 10)
    # Missing/past epoch or zero cap is returned unchanged.
    assert _run(harness, "cap", 0, NOW_S, 300) == "0"
    assert _run(harness, "cap", far, NOW_S, 0) == str(far)


# --------------------------------------------------------------------------- source wiring


def _clean(source: str) -> str:
    """Strip comments and string/char literal bodies (keeps structure/braces)."""
    out: list[str] = []
    i, n = 0, len(source)
    state = "code"
    while i < n:
        c = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if state == "code":
            if c == "/" and nxt == "/":
                state = "line"; i += 2; continue
            if c == "/" and nxt == "*":
                state = "block"; i += 2; continue
            if c == '"':
                state = "str"; out.append('"'); i += 1; continue
            if c == "'":
                state = "chr"; out.append("'"); i += 1; continue
            out.append(c); i += 1; continue
        if state == "line":
            if c == "\n":
                state = "code"; out.append("\n")
            i += 1; continue
        if state == "block":
            if c == "*" and nxt == "/":
                state = "code"; i += 2; continue
            if c == "\n":
                out.append("\n")
            i += 1; continue
        if state == "str":
            if c == "\\":
                i += 2; continue
            if c == '"':
                state = "code"; out.append('"')
            i += 1; continue
        if state == "chr":
            if c == "\\":
                i += 2; continue
            if c == "'":
                state = "code"; out.append("'")
            i += 1; continue
    return "".join(out)


def _body(clean: str, name: str) -> str:
    match = re.search(r"\b" + re.escape(name) + r"\s*\([^;{}]*\)\s*\{", clean)
    assert match is not None, f"function definition {name} not found"
    start = clean.index("{", match.start())
    depth = 0
    for index in range(start, len(clean)):
        if clean[index] == "{":
            depth += 1
        elif clean[index] == "}":
            depth -= 1
            if depth == 0:
                return clean[start + 1:index]
    raise AssertionError(f"unbalanced braces while reading {name}")


@pytest.fixture(scope="module")
def app_clean() -> str:
    return _clean(APP.read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def header_clean() -> str:
    return _clean(HEADER.read_text(encoding="utf-8"))


def test_battery_standby_uses_bounded_realtime_helper(app_clean):
    keep = _body(app_clean, "realtime_keeps_awake")
    assert "return true" not in keep
    assert "cloud_ws_realtime_keeps_awake(" in keep
    for argument in (
        "g_realtime_started", "cloud_ws_connected()", "g_ws_grace_after_window",
        "g_battery_hint_armed_us", "g_ws_attempt_us", "now_us",
    ):
        assert argument in keep
    # The connected/grace/budget decision lives in the compiled host-testable
    # helper; the app only samples state and passes the current clock.
    assert "cloud_ws_battery_hint_window_open" not in keep
    assert "cloud_ws_reconnect_grace_active" not in keep

    standby = _body(app_clean, "standby_should_stay_awake")
    assert "if (g_trial_pending) return true;" in standby
    assert "if (cloud_voice_should_stay_awake()) return true;" in standby
    assert "if (usb && g_settings.usb_realtime) return true;" in standby
    assert "return realtime_keeps_awake();" in standby
    assert "cloud_ws_connected" not in standby


def test_battery_anchor_is_set_only_by_sync_wake_and_preserved_across_recovery(app_clean):
    start = _body(app_clean, "start_realtime_channel")
    arm = re.search(
        r"g_battery_hint_armed_us\s*=\s*cloud_ws_battery_hint_arm_after_start\(\s*"
        r"g_battery_hint_armed_us,\s*power_is_usb\(\),\s*g_settings\.usb_realtime,\s*"
        r"arm_battery_hint,\s*now_us\);",
        start,
    )
    assert arm is not None, "arming must go through the sync/wake-only helper"
    # Reconnect-grace anchors move only under the arm_battery_hint guard.
    assert "if (arm_battery_hint) {" in start
    assert "g_ws_attempt_us = now_us;" in start
    assert "if (arm_battery_hint) g_ws_attempt_us = now_us;" in start

    # Stopping the WS client for Wi-Fi loss/recovery preserves both anchors.
    stop = _body(app_clean, "stop_realtime_channel")
    assert "cloud_ws_stop();" in stop
    assert re.search(r"g_battery_hint_armed_us\s*=", stop) is None
    assert re.search(r"g_ws_attempt_us\s*=", stop) is None

    sleep = _body(app_clean, "enter_deep_sleep")
    assert "stop_realtime_channel(" in sleep
    assert 'stop_realtime_channel("deep_sleep");' in APP.read_text(encoding="utf-8")
    assert "g_battery_hint_armed_us = 0;" in sleep
    assert "g_ws_attempt_us = 0;" in sleep
    assert "g_ws_grace_after_window = false;" in sleep
    assert "esp_deep_sleep_start();" in sleep
    assert "esp_sleep_enable_timer_wakeup(" in sleep
    assert "esp_sleep_enable_ext1_wakeup_io(" in sleep

    # Connection servicing, Wi-Fi recovery and the standby loop must never
    # move either anchor; only sync/wake and the search paths do.
    for name in ("service_realtime_channel", "service_wifi_recovery", "cloud_main_loop"):
        body = _body(app_clean, name)
        assert re.search(r"g_battery_hint_armed_us\s*=", body) is None, name
        assert re.search(r"g_ws_attempt_us\s*=", body) is None, name

    armed = [" ".join(item.split()) for item in re.findall(r"g_battery_hint_armed_us\s*=\s*([^;]+);", app_clean)]
    assert len(armed) == 4, armed  # declaration, provisioning, deep sleep, sync/wake helper
    assert armed[:3] == ["0", "0", "0"]
    assert armed[3].startswith("cloud_ws_battery_hint_arm_after_start(")
    attempts = [" ".join(item.split()) for item in re.findall(r"g_ws_attempt_us\s*=\s*([^;]+);", app_clean)]
    # declaration, provisioning, deep sleep, then the two arm_battery_hint
    # paths in start_realtime_channel (already-started and fresh start).
    assert attempts == ["0", "0", "0", "now_us", "now_us"], attempts


def test_battery_window_expiry_reaches_deep_sleep_and_trial_paths_survive(app_clean):
    loop = _body(app_clean, "cloud_main_loop")
    # Window expiry makes standby_should_stay_awake() false; the existing loop
    # then falls into the else branch and deep-sleeps until the planned epoch.
    assert "if (standby_should_stay_awake()) {" in loop
    assert "if (!standby_should_stay_awake()) {" in loop
    assert "enter_deep_sleep(g_next_sync_epoch);" in loop
    # OTA trial and voice keep their early wake guarantees and rollback checks.
    assert "if (g_trial_pending) maybe_rollback_trial(false);" in loop
    assert "if (g_dnd_active && !g_trial_pending && !g_voice_runtime_enabled &&" in loop
    assert "cloud_power_active_end();" in loop
    # Realtime hint still wakes an immediate sync.
    service = _body(app_clean, "service_realtime_channel")
    assert "if (cloud_ws_take_sync_hint()) {" in service
    assert "g_sync_requested = true;" in service


def test_usb_sync_cap_relaxes_only_while_ws_is_connected(app_clean):
    sync = _body(app_clean, "handle_sync_cycle")
    assert "if (!g_request_reboot) start_realtime_channel(true);" in sync
    assert "const bool ws_up = g_realtime_started && cloud_ws_connected();" in sync
    assert "g_ws_was_online = ws_up;" in sync
    assert "cloud_ws_usb_sync_cap_seconds(ws_up)" in sync
    assert "cloud_ws_cap_sync_epoch(g_next_sync_epoch, now, cloud_ws_usb_sync_cap_seconds(ws_up))" in sync
    # The old unconditional 60 s blanket cap must be gone.
    assert "int64_t cap = now + 60" not in sync
    # OTA trial/rollback report retry and the 3 s floor are preserved.
    assert "if (g_report_present && power_is_usb() && g_next_sync_epoch > now + 60) {" in sync
    assert "g_next_sync_epoch = now + 60;" in sync
    assert "if (g_next_sync_epoch < now + 3) g_next_sync_epoch = now + 3;" in sync
    # The channel is started before the cap is sampled, so a healthy existing
    # WS is seen; the first sync after boot (not yet connected) gets 60 s.
    assert sync.index("start_realtime_channel(true)") < sync.index("const bool ws_up")
    # The sync samples the real WS state and records it immediately (T7-4).
    assert sync.index("const bool ws_up") < sync.index("g_ws_was_online = ws_up;")
    assert sync.index("g_ws_was_online = ws_up;") < sync.index(
        "cloud_ws_cap_sync_epoch(g_next_sync_epoch, now, cloud_ws_usb_sync_cap_seconds(ws_up))"
    )


def test_usb_fallback_clamps_every_ws_unavailable_path(app_clean):
    service = _body(app_clean, "service_realtime_channel")
    compact = " ".join(service.split())
    # Universal guard: evaluated before any branch/return whenever WS is not
    # actually up; never conditioned on the loss-transition flag.
    assert "if (!(g_realtime_started && cloud_ws_connected())) { clamp_usb_realtime_sync_fallback(); }" in compact
    assert service.index("if (!(g_realtime_started && cloud_ws_connected()))") < service.index(
        "if (g_realtime_started && !cloud_wifi_is_connected())"
    )
    # Wi-Fi-loss early return clamps after stopping.
    wifi_loss = service.index("if (g_realtime_started && !cloud_wifi_is_connected())")
    wifi_loss_end = service.index("if (!g_realtime_started) return;")
    wifi_branch = service[wifi_loss:wifi_loss_end]
    assert "stop_realtime_channel(" in wifi_branch
    assert "clamp_usb_realtime_sync_fallback();" in wifi_branch
    # WS-loss branch clamps without moving the grace anchor.
    loss_index = service.index("else if (g_ws_was_online)")
    loss_end = service.index("if (cloud_ws_take_sync_hint())")
    loss_branch = service[loss_index:loss_end]
    assert "g_ws_was_online = false;" in loss_branch
    assert "clamp_usb_realtime_sync_fallback();" in loss_branch
    assert "g_ws_attempt_us" not in loss_branch
    assert re.search(r"g_ws_attempt_us\s*=", service) is None
    assert re.search(r"g_battery_hint_armed_us\s*=", service) is None

    clamp = _body(app_clean, "clamp_usb_realtime_sync_fallback")
    assert "cloud_ws_usb_realtime_fallback_epoch(" in clamp
    assert "power_is_usb(), g_settings.usb_realtime, ws_up" in clamp
    assert "g_ws_was_online" not in clamp

    # Wi-Fi recovery restarts WS without arming, then clamps if WS is still down.
    recovery = _body(app_clean, "service_wifi_recovery")
    assert "start_realtime_channel(false);" in recovery
    assert recovery.count("clamp_usb_realtime_sync_fallback();") >= 2
    assert re.search(r"g_ws_attempt_us\s*=", recovery) is None
    assert re.search(r"g_battery_hint_armed_us\s*=", recovery) is None

    # start_realtime_channel clamps on every failure/deferral/not-connected path.
    start = _body(app_clean, "start_realtime_channel")
    assert start.count("clamp_usb_realtime_sync_fallback();") >= 3
    raw = APP.read_text(encoding="utf-8")
    assert "realtime channel still reconnecting" in raw
    assert "realtime channel deferred: Wi-Fi has no IP" in raw
    assert "realtime channel unavailable" in raw
    assert "cloud_ws_usb_realtime_fallback_epoch(" not in start


def test_start_realtime_channel_call_sites_are_sync_wake_vs_recovery(app_clean):
    calls = re.findall(r"start_realtime_channel\((true|false)\)", app_clean)
    assert calls == ["true", "false"], calls
    assert "start_realtime_channel();" not in app_clean
    assert "start_realtime_channel(true);" in _body(app_clean, "handle_sync_cycle")
    assert "start_realtime_channel(false);" in _body(app_clean, "service_wifi_recovery")
    assert "start_realtime_channel(true);" not in _body(app_clean, "service_wifi_recovery")
    # The recovery caller must never be the arming path.
    assert "arm_battery_hint=true" not in _body(app_clean, "service_wifi_recovery")


def test_header_helpers_are_the_single_source_of_policy(app_clean, header_clean):
    assert "kWsConnectGraceUs = CLOUD_WS_CONNECT_GRACE_US;" in app_clean
    for helper in (
        "cloud_ws_battery_hint_window_open",
        "cloud_ws_battery_hint_arm_after_start",
        "cloud_ws_battery_awake_budget_open",
        "cloud_ws_reconnect_grace_active",
        "cloud_ws_realtime_keeps_awake",
        "cloud_ws_usb_sync_cap_seconds",
        "cloud_ws_cap_sync_epoch",
        "cloud_ws_usb_realtime_fallback_epoch",
    ):
        assert "static inline" in header_clean
        assert re.search(r"static inline\s+[\w:]+\s+" + helper + r"\s*\(", header_clean), helper
    assert "CLOUD_WS_BATTERY_HINT_WINDOW_US       (60LL * 1000000LL)" in HEADER.read_text(encoding="utf-8")
    assert "CLOUD_WS_BATTERY_AWAKE_BUDGET_US      (95LL * 1000000LL)" in HEADER.read_text(encoding="utf-8")
    assert "CLOUD_WS_USB_SYNC_WS_FALLBACK_SECONDS 300" in HEADER.read_text(encoding="utf-8")
    assert "CLOUD_WS_USB_SYNC_NO_WS_SECONDS       60" in HEADER.read_text(encoding="utf-8")


# --------------------------------------------------------------------------- deterministic state machine


_HELPER_CACHE: dict[tuple[str, ...], int] = {}


class RealtimePolicyModel:
    """Deterministic host model of the realtime/standby state machine.

    Every timing/arming/clamp decision is delegated to the compiled
    cloud_ws.h helpers through the harness binary.  Only the state transitions
    mirror cloud_app.cpp (sync -> start(true), Wi-Fi recovery -> start(false),
    Wi-Fi/WS loss, connect transition, deep sleep clearing anchors); the call
    sites and guards are asserted by the source tests above.
    """

    def __init__(self, harness: Path, *, power: str = "battery", usb_realtime: bool = True):
        assert power in ("battery", "usb")
        self.harness = harness
        self.power = power
        self.usb_realtime = usb_realtime
        self.wifi = True
        self.started = False
        self.connected = False
        self.was_online = False
        self.grace_after_window = False
        self.armed_us = 0
        self.attempt_us = 0
        self.now_us = BASE_US
        self.now_s = NOW_S
        self.next_sync_epoch = 0
        self.start_ok = True
        self.trial = False
        self.voice = False
        self.dnd = False
        self.syncs: list[float] = []
        self.deep_sleeps: list[float] = []

    @property
    def usb(self) -> bool:
        return self.power == "usb"

    @property
    def usb_rt(self) -> bool:
        return self.power == "usb" and self.usb_realtime

    def _set_time(self, t_s: float) -> None:
        self.now_us = BASE_US + int(round(t_s * SECOND))
        self.now_s = NOW_S + int(t_s)

    def _helper(self, *args) -> int:
        key = tuple(str(a) for a in args)
        if key not in _HELPER_CACHE:
            _HELPER_CACHE[key] = int(_run(self.harness, *key))
        return _HELPER_CACHE[key]

    def _window_open(self, t_us: int | None = None) -> bool:
        return self._helper("window", self.armed_us, self.now_us if t_us is None else t_us) == 1

    def _keep_awake(self) -> bool:
        return self._helper(
            "keep", int(self.started), int(self.connected), int(self.grace_after_window),
            self.armed_us, self.attempt_us, self.now_us,
        ) == 1

    def _clamp_usb(self) -> None:
        self.next_sync_epoch = self._helper(
            "usbfallback", self.next_sync_epoch, self.now_s, int(self.usb),
            int(self.usb_realtime), int(self.started and self.connected),
        )

    def _start(self, arm: bool, t_s: float) -> None:
        """Mirror start_realtime_channel(arm_battery_hint)."""
        self._set_time(t_s)
        self.armed_us = self._helper(
            "arm", self.armed_us, int(self.usb), int(self.usb_realtime), int(arm), self.now_us,
        )
        if self.started:
            if arm:
                self.attempt_us = self.now_us
                self.grace_after_window = False
            if not self.connected:
                self._clamp_usb()
            return
        if not self.wifi:
            self._clamp_usb()
            return
        if not self.start_ok:
            self._clamp_usb()
            return
        self.started = True
        self.connected = False
        self.was_online = False
        self.grace_after_window = False
        if arm:
            self.attempt_us = self.now_us

    def _stop(self) -> None:
        """Mirror stop_realtime_channel: anchors stay; the client is closed."""
        self.started = False
        self.connected = False
        self.was_online = False

    def _service(self, t_s: float) -> None:
        """Mirror service_realtime_channel."""
        self._set_time(t_s)
        if not (self.started and self.connected):
            self._clamp_usb()
        if self.started and not self.wifi:
            self._stop()
            self._clamp_usb()
            return
        if not self.started:
            return
        if self.connected:
            if not self.was_online:
                self.was_online = True
                self.grace_after_window = not self._window_open()
        elif self.was_online:
            self.was_online = False
            self._clamp_usb()

    def sync(self, t_s: float, *, plan_delay_s: int = 1800) -> bool:
        """Mirror a successful handle_sync_cycle(); returns True if DND slept."""
        self._set_time(t_s)
        self.syncs.append(t_s)
        self.next_sync_epoch = self.now_s + plan_delay_s
        self._start(True, t_s)
        ws_up = self.started and self.connected
        self.was_online = ws_up
        if self.usb_rt:
            cap = self._helper("usbcap", int(ws_up))
            self.next_sync_epoch = self._helper("cap", self.next_sync_epoch, self.now_s, cap)
        if (
            self.dnd and not self.trial and not self.voice and not self.usb_rt
            and self.next_sync_epoch > self.now_s + 3
        ):
            self.deep_sleep(t_s)
            return True
        return False

    def connect_ws(self, t_s: float) -> None:
        self._set_time(t_s)
        self.connected = True
        self._service(t_s)

    def drop_ws(self, t_s: float) -> None:
        self._set_time(t_s)
        self.connected = False
        self._service(t_s)

    def drop_wifi(self, t_s: float) -> None:
        self._set_time(t_s)
        self.wifi = False
        self._service(t_s)

    def restore_wifi(self, t_s: float) -> None:
        """Mirror service_wifi_recovery success: reconnect STA, start(false)."""
        self._set_time(t_s)
        self.wifi = True
        self._start(False, t_s)
        if not (self.started and self.connected):
            self._clamp_usb()

    def standby_awake(self, t_s: float) -> bool:
        self._set_time(t_s)
        if self.trial:
            return True
        if self.voice:
            return True
        if self.usb and self.usb_realtime:
            return True
        return self._keep_awake()

    def deep_sleep(self, t_s: float) -> None:
        """Mirror enter_deep_sleep: stop WS, clear anchors, sleep."""
        self._set_time(t_s)
        self._stop()
        self.attempt_us = 0
        self.armed_us = 0
        self.grace_after_window = False
        self.deep_sleeps.append(t_s)

    def standby_step(self, t_s: float) -> bool:
        """One standby-loop decision; deep-sleeps when standby is no longer allowed."""
        self._service(t_s)
        if not self.standby_awake(t_s):
            self.deep_sleep(t_s)
            return False
        return True


def test_state_machine_battery_connected_sleeps_at_60s_without_resync(harness):
    model = RealtimePolicyModel(harness)
    assert model.sync(0) is False
    model.connect_ws(1)
    assert model.standby_step(1) is True
    assert model.standby_step(59.999) is True
    assert model.standby_step(60) is False
    assert model.syncs == [0], "standby expiry must not trigger another sync"
    assert model.deep_sleeps == [60]
    assert model.started is False and model.connected is False
    assert model.armed_us == 0 and model.attempt_us == 0, "deep sleep clears the anchors"
    assert model.standby_awake(60) is False


def test_state_machine_wifi_jitter_every_30s_still_deep_sleeps_by_95s(harness):
    # WS reconnects after each Wi-Fi recovery: repeated reconnects must not
    # extend the single sync/wake budget.
    model = RealtimePolicyModel(harness)
    model.sync(0)
    model.connect_ws(1)
    for lost, recovered, connected in ((29, 30, 31), (59, 60, 61), (89, 90, 91)):
        model.drop_wifi(lost)
        model.restore_wifi(recovered)
        model.connect_ws(connected)
        assert model.armed_us == BASE_US, "recovery must not re-arm the hint anchor"
        assert model.attempt_us == BASE_US, "recovery must not move the grace anchor"
        assert model.standby_step(connected) is True
    assert model.standby_step(94.999) is True
    assert model.standby_step(95) is False
    assert model.syncs == [0], "Wi-Fi recovery never creates a sync/wake"
    assert model.deep_sleeps == [95]

    # Worst case: Wi-Fi flaps every 30 s but WS never reconnects.  The
    # sync/wake budget still forces deep sleep at 95 s.
    disconnected = RealtimePolicyModel(harness)
    disconnected.sync(0)
    disconnected.connect_ws(1)
    for recovered in (30, 60, 90):
        disconnected.drop_wifi(recovered - 1)
        disconnected.restore_wifi(recovered)
        assert disconnected.standby_step(recovered) is True
    assert disconnected.standby_step(94.999) is True
    assert disconnected.standby_step(95) is False
    assert disconnected.deep_sleeps == [95]
    assert disconnected.syncs == [0]


def test_state_machine_reconnect_after_window_uses_remaining_grace(harness):
    model = RealtimePolicyModel(harness)
    model.sync(0)
    model.connect_ws(1)
    model.drop_wifi(10)
    assert model.armed_us == BASE_US and model.attempt_us == BASE_US
    # Router comes back at +70 s, after the 60 s hint window but inside the
    # 95 s reconnect grace/budget.  The reconnect must stay awake until 95 s,
    # then sleep at the absolute cap (T7-3).
    assert model.standby_awake(70) is True
    model.restore_wifi(70)
    assert model.armed_us == BASE_US and model.attempt_us == BASE_US
    model.connect_ws(71)
    assert model.grace_after_window is True
    assert model.standby_step(94.999) is True
    assert model.standby_step(95) is False
    assert model.deep_sleeps == [95]
    assert model.syncs == [0]


def test_state_machine_usb_realtime_clamps_on_every_ws_unavailable_transition(harness):
    model = RealtimePolicyModel(harness, power="usb", usb_realtime=True)
    model.sync(0)
    model.connect_ws(1)
    model.sync(2)  # WS healthy at this sync -> 300 s safety net
    assert model.next_sync_epoch == NOW_S + 302

    # Wi-Fi loss: early stop branch must clamp (T7-2).
    model.drop_wifi(10)
    assert model.next_sync_epoch <= NOW_S + 10 + 60
    assert model.started is False
    # Wi-Fi recovery restarts WS but it is not connected yet -> clamp even
    # though the old 300 s plan would otherwise remain.
    model.restore_wifi(15)
    assert model.started is True and model.connected is False
    assert model.next_sync_epoch <= NOW_S + 15 + 60

    # Plain WS loss + reconnect: clamp while down; 300 s only after a new
    # healthy sync observes WS connected.
    model.connect_ws(16)
    model.next_sync_epoch = NOW_S + 16 + 300
    model.drop_ws(20)
    assert model.next_sync_epoch <= NOW_S + 20 + 60
    model.connect_ws(21)
    assert model.standby_awake(21) is True

    # start failure path: sync with failed cloud_ws_start still clamps.
    failed = RealtimePolicyModel(harness, power="usb", usb_realtime=True)
    failed.start_ok = False
    failed.sync(0)
    assert failed.started is False
    assert failed.next_sync_epoch == NOW_S + 60

    # Start failure after a Wi-Fi recovery also clamps.
    model.sync(22)  # healthy WS -> next = NOW_S+322
    assert model.next_sync_epoch == NOW_S + 322
    model.start_ok = False
    model.drop_wifi(40)
    assert model.next_sync_epoch <= NOW_S + 40 + 60
    model.restore_wifi(45)
    assert model.started is False
    assert model.next_sync_epoch <= NOW_S + 45 + 60

    # T7-4 race: WS was counted up at sync but dropped before the next poll;
    # even if g_ws_was_online was never latched, the universal guard clamps.
    race = RealtimePolicyModel(harness, power="usb", usb_realtime=True)
    race.sync(0)
    race.connect_ws(1)
    race.sync(2)
    assert race.next_sync_epoch == NOW_S + 302
    race.connected = False
    race.was_online = False
    assert race.standby_step(5) is True  # USB realtime stays awake
    assert race.next_sync_epoch == NOW_S + 5 + 60


def test_state_machine_battery_is_not_usb_clamped(harness):
    model = RealtimePolicyModel(harness)
    model.sync(0, plan_delay_s=1800)
    model.connect_ws(1)
    model.drop_ws(10)
    assert model.next_sync_epoch == NOW_S + 1800
    assert model.armed_us == BASE_US and model.attempt_us == BASE_US


def test_state_machine_dnd_trial_voice_and_usb_realtime_exceptions(harness):
    # DND without exceptions deep-sleeps immediately after sync even with a
    # brand-new hint window and a far plan.
    dnd = RealtimePolicyModel(harness)
    dnd.dnd = True
    assert dnd.sync(0) is True
    assert dnd.deep_sleeps == [0]
    assert dnd.armed_us == 0 and dnd.started is False

    # Pending OTA trial and active native voice always win over DND/window.
    for flag in ("trial", "voice"):
        model = RealtimePolicyModel(harness)
        model.dnd = True
        setattr(model, flag, True)
        assert model.sync(0) is False
        assert model.deep_sleeps == []
        assert model.standby_awake(3600) is True

    # Trial and voice also stay awake after the 60 s window/budget would have
    # expired without DND.
    for flag in ("trial", "voice"):
        model = RealtimePolicyModel(harness)
        setattr(model, flag, True)
        model.sync(0)
        model.connect_ws(1)
        assert model.standby_awake(3600) is True
        assert model.deep_sleeps == []

    # USB + usb_realtime bypasses DND and window expiry entirely.
    usb = RealtimePolicyModel(harness, power="usb", usb_realtime=True)
    usb.dnd = True
    assert usb.sync(0) is False
    assert usb.deep_sleeps == []
    assert usb.standby_awake(3600) is True

    # USB charging with usb_realtime off uses the same bounded battery policy.
    charging = RealtimePolicyModel(harness, power="usb", usb_realtime=False)
    charging.sync(0)
    assert charging.armed_us == BASE_US
    charging.connect_ws(1)
    assert charging.standby_step(59.999) is True
    assert charging.standby_step(60) is False
    assert charging.deep_sleeps == [60]
