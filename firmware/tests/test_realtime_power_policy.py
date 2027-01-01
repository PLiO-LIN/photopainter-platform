"""Host tests for battery deep-sleep gating and USB/WS sync pacing (D-1/D-2).

Two layers:
  * a tiny C++ harness compiled with Zig (or any host C++ compiler) exercises
    the pure timing helpers in cloud_ws.h across their boundaries;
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
    assert _run(harness, "constants") == "grace_us=95000000 window_us=60000000 usb_ws_s=300 usb_no_ws_s=60"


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


def test_battery_connected_ws_uses_window_not_always_true(app_clean):
    keep = _body(app_clean, "realtime_keeps_awake")
    assert "return true" not in keep
    assert "cloud_ws_connected()" in keep
    assert "cloud_ws_battery_hint_window_open(g_battery_hint_armed_us, now_us)" in keep
    assert "cloud_ws_reconnect_grace_active(g_ws_attempt_us, now_us)" in keep
    # Connected branch must consult the armed window, not return true.
    connected_branch = keep.split("cloud_ws_connected()", 1)[1]
    assert "cloud_ws_battery_hint_window_open(g_battery_hint_armed_us, now_us)" in connected_branch
    assert "return true" not in connected_branch

    standby = _body(app_clean, "standby_should_stay_awake")
    assert "if (g_trial_pending) return true;" in standby
    assert "if (cloud_voice_should_stay_awake()) return true;" in standby
    assert "if (usb && g_settings.usb_realtime) return true;" in standby
    assert "return realtime_keeps_awake();" in standby
    assert "cloud_ws_connected" not in standby


def test_battery_window_is_armed_only_by_sync_wake_and_cleared_on_stop(app_clean):
    start = _body(app_clean, "start_realtime_channel")
    arm = re.search(
        r"if\s*\(\s*power_is_usb\(\)\s*&&\s*g_settings\.usb_realtime\s*\)\s*\{\s*"
        r"g_battery_hint_armed_us\s*=\s*0;\s*\}\s*else\s*\{\s*"
        r"g_battery_hint_armed_us\s*=\s*now_us;\s*\}",
        start,
    )
    assert arm is not None, "USB realtime must clear the battery window; everything else arms it at sync/wake"

    stop = _body(app_clean, "stop_realtime_channel")
    assert "cloud_ws_stop();" in stop
    assert "g_battery_hint_armed_us = 0;" in stop

    sleep = _body(app_clean, "enter_deep_sleep")
    assert "stop_realtime_channel(" in sleep
    assert 'stop_realtime_channel("deep_sleep");' in APP.read_text(encoding="utf-8")
    assert "g_battery_hint_armed_us = 0;" in sleep
    assert "esp_deep_sleep_start();" in sleep
    assert "esp_sleep_enable_timer_wakeup(" in sleep
    assert "esp_sleep_enable_ext1_wakeup_io(" in sleep

    # Connection-state servicing and the standby loop must never re-arm or
    # extend the battery window.
    assert "g_battery_hint_armed_us" not in _body(app_clean, "service_realtime_channel")
    assert "g_battery_hint_armed_us" not in _body(app_clean, "cloud_main_loop")
    # Every assignment in the file: declaration 0, provisioning 0, stop 0,
    # deep sleep 0, start's USB-realtime 0 and start's battery/wake now_us.
    assignments = re.findall(r"g_battery_hint_armed_us\s*=\s*([^;]+);", app_clean)
    assert assignments == ["0", "0", "0", "0", "0", "now_us"]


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
    assert "if (!g_request_reboot) start_realtime_channel();" in sync
    assert "const bool ws_up = g_realtime_started && cloud_ws_connected();" in sync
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
    assert sync.index("start_realtime_channel();") < sync.index("const bool ws_up")


def test_usb_ws_loss_pulls_next_sync_back_to_60s(app_clean):
    service = _body(app_clean, "service_realtime_channel")
    loss_index = service.index("else if (g_ws_was_online)")
    clamp = "g_next_sync_epoch = cloud_ws_cap_sync_epoch(g_next_sync_epoch, now_epoch, CLOUD_WS_USB_SYNC_NO_WS_SECONDS);"
    use_index = service.index(clamp)
    assert use_index > loss_index, "the 60 s clamp belongs to the WS-loss branch"
    branch = service[loss_index:use_index]
    assert "g_ws_was_online = false;" in branch
    assert "g_ws_attempt_us = now_us;" in branch
    assert "if (power_is_usb() && g_settings.usb_realtime && g_next_sync_epoch > 0) {" in branch
    assert clamp in service
    # Only clamped on USB realtime; battery keeps its planned sleep epoch.
    assert "cloud_ws_cap_sync_epoch(g_next_sync_epoch, now_epoch, CLOUD_WS_USB_SYNC_NO_WS_SECONDS)" in service


def test_header_helpers_are_the_single_source_of_policy(app_clean, header_clean):
    assert "kWsConnectGraceUs = CLOUD_WS_CONNECT_GRACE_US;" in app_clean
    for helper in (
        "cloud_ws_battery_hint_window_open",
        "cloud_ws_reconnect_grace_active",
        "cloud_ws_usb_sync_cap_seconds",
        "cloud_ws_cap_sync_epoch",
    ):
        assert f"static inline" in header_clean
        assert re.search(r"static inline\s+[\w:]+\s+" + helper + r"\s*\(", header_clean), helper
    assert "CLOUD_WS_BATTERY_HINT_WINDOW_US       (60LL * 1000000LL)" in HEADER.read_text(encoding="utf-8")
    assert "CLOUD_WS_USB_SYNC_WS_FALLBACK_SECONDS 300" in HEADER.read_text(encoding="utf-8")
    assert "CLOUD_WS_USB_SYNC_NO_WS_SECONDS       60" in HEADER.read_text(encoding="utf-8")
