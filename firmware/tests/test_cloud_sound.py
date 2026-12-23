"""Host tests for the cloud-mode speaker cues.

Compiles the pure PCM synthesizer with Zig, renders every cue, and checks
loudness, envelopes, note pitches/contours, streaming correctness and the
event wiring in the firmware sources. No ESP-IDF, speaker, or microphone is
used by these tests.
"""
from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
MODE = ROOT / "components" / "cloud_mode"
INCLUDE = MODE / "include"
TESTS = Path(__file__).resolve().parent
BUILD = TESTS / ".build" / "cloud_sound"
BIN = BUILD / ("cloud_sound_harness.exe" if os.name == "nt" else "cloud_sound_harness")

SOURCES = [
    TESTS / "cloud_sound_harness.cpp",
    MODE / "cloud_sound_synth.cpp",
    INCLUDE / "cloud_sound.h",
]
COMPILE_SOURCES = [
    TESTS / "cloud_sound_harness.cpp",
    MODE / "cloud_sound_synth.cpp",
]
RATE = 16000

# (frequency Hz, active ms, trailing gap ms). Durations are multiples of 5 ms,
# which is exactly representable at 16 kHz. Keep this table in sync with
# cloud_sound_synth.cpp: it documents the melody contract users hear.
EXPECTED = {
    "key_long": {"notes": [(1047, 90, 20)]},
    "confirm_prompt": {"notes": [(1175, 120, 25), (880, 180, 0)]},
    "provisioning_ready": {"notes": [(784, 90, 25), (988, 90, 25), (1175, 170, 0)]},
    "wifi_ok": {"notes": [(659, 95, 25), (784, 95, 25), (988, 95, 25), (1319, 260, 0)]},
    "pairing_ready": {"notes": [(880, 95, 25), (1175, 190, 0)]},
    "pairing_ok": {"notes": [(784, 85, 20), (988, 85, 20), (1175, 85, 20), (1568, 300, 0)]},
    "failed": {"notes": [(349, 150, 40), (262, 240, 0)]},
    "cancelled": {"notes": [(660, 110, 30), (494, 180, 0)]},
    "key_short": {"notes": [(1319, 100, 15)]},
}


def _zig() -> str:
    zig = os.environ.get("ZIG") or shutil.which("zig")
    if not zig:
        raise RuntimeError("No host compiler configured. Install Zig and set ZIG (or add zig to PATH).")
    return zig


def _build() -> Path:
    BUILD.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    for src in SOURCES:
        digest.update(src.name.encode())
        digest.update(src.read_bytes())
    stamp = BUILD / "source.sha256"
    if BIN.exists() and stamp.exists() and stamp.read_text().strip() == digest.hexdigest():
        return BIN
    cmd = [
        _zig(), "c++", "-std=c++17", "-O2", "-Wall", "-Wextra",
        "-I", str(INCLUDE), *(str(p) for p in COMPILE_SOURCES), "-o", str(BIN),
    ]
    c = subprocess.run(cmd, text=True, encoding="utf-8", errors="replace", capture_output=True)
    if c.returncode != 0:
        raise RuntimeError(f"cloud sound host compile failed:\n{c.stdout}\n{c.stderr}")
    if "warning:" in c.stderr:
        print(c.stderr.strip())
    stamp.write_text(digest.hexdigest())
    return BIN


@pytest.fixture(scope="module")
def harness() -> Path:
    return _build()


@pytest.fixture(scope="module")
def info(harness) -> dict:
    c = subprocess.run([str(harness), "info"], text=True, encoding="utf-8", capture_output=True)
    assert c.returncode == 0, c.stderr
    cues = {}
    for line in c.stdout.splitlines():
        parts = line.split()
        if parts and parts[0] == "cue":
            cues[parts[2]] = {"index": int(parts[1]), "frames": int(parts[3])}
        elif parts and parts[0] == "rate":
            assert parts[1] == str(RATE) and parts[3] == "2", line
    return cues


@pytest.fixture(scope="module")
def rendered(harness, info) -> dict[str, np.ndarray]:
    out = BUILD / "render"
    out.mkdir(parents=True, exist_ok=True)
    c = subprocess.run([str(harness), "render", str(out)], text=True, encoding="utf-8", capture_output=True)
    assert c.returncode == 0, c.stderr
    result = {}
    for name, meta in info.items():
        # Files are prefixed with the cue index so ordering stays stable.
        matches = list(out.glob(f"*-{name}.pcm"))
        assert len(matches) == 1, (name, matches)
        raw = matches[0].read_bytes()
        assert len(raw) == meta["frames"] * 4, name
        samples = np.frombuffer(raw, dtype="<i2").astype(np.int16).reshape(-1, 2)
        result[name] = samples
    return result


def _expected_frames(notes) -> int:
    return sum((int(ms * RATE / 1000) + int(gap * RATE / 1000)) for _, ms, gap in notes)


def _tone_hz(mono: np.ndarray, start: int, length: int) -> float:
    seg = mono[start:start + length].astype(np.float64)
    seg -= seg.mean()
    window = np.hanning(len(seg))
    spec = np.abs(np.fft.rfft(seg * window))
    freqs = np.fft.rfftfreq(len(seg), 1.0 / RATE)
    mask = (freqs >= 200.0) & (freqs <= 2500.0)
    return float(freqs[mask][np.argmax(spec[mask])])


def test_cue_set_and_frames(info):
    assert list(info) == list(EXPECTED), info
    for name, entry in EXPECTED.items():
        assert info[name]["frames"] == _expected_frames(entry["notes"]), name
        assert 1600 <= info[name]["frames"] <= 12000, name  # 0.10-0.75 s
    durations = [info[name]["frames"] for name in EXPECTED]
    assert len(set(durations)) == len(durations), "each cue should have a distinct length"


def test_audible_clean_enveloped_stereo(rendered):
    for name, samples in rendered.items():
        mono = samples[:, 0]
        assert np.array_equal(samples[:, 0], samples[:, 1]), f"{name}: stereo channels differ"
        assert np.issubdtype(samples.dtype, np.signedinteger)
        peak = int(np.max(np.abs(mono.astype(np.int32))))
        rms = float(np.sqrt(np.mean(mono.astype(np.float64) ** 2)))
        assert 6000 <= peak <= 20000, f"{name}: peak={peak}"
        assert rms >= 1400, f"{name}: rms={rms}"
        assert abs(int(samples[0, 0])) <= 2 and abs(int(samples[-1, 0])) <= 2, (
            f"{name}: cue must start/end near zero to avoid clicks")
        assert np.max(np.abs(samples[:12].astype(np.int32))) <= 1200, f"{name}: attack too abrupt"
        # Each motif must contain quiet gaps between notes, not one continuous drone.
        if len(EXPECTED[name]["notes"]) > 1:
            assert np.count_nonzero(samples.astype(np.int32)) < samples.size, name


@pytest.mark.parametrize("name", list(EXPECTED))
def test_note_pitches_and_contour(rendered, info, name):
    notes = EXPECTED[name]["notes"]
    mono = rendered[name][:, 0]
    pos = 0
    detected = []
    for hz, ms, gap in notes:
        dur = int(ms * RATE / 1000)
        start = pos + int(dur * 0.30)
        length = max(320, int(dur * 0.40))
        got = _tone_hz(mono, start, length)
        assert abs(got - hz) <= max(25.0, hz * 0.04), f"{name}: expected {hz} Hz, got {got:.1f} Hz"
        detected.append(got)
        pos += dur + int(gap * RATE / 1000)
    if name in ("provisioning_ready", "wifi_ok", "pairing_ready", "pairing_ok"):
        assert detected[-1] > detected[0], f"{name}: success cue should rise"
    if name in ("confirm_prompt", "failed", "cancelled"):
        assert detected[-1] < detected[0], f"{name}: prompt/failure cue should fall"
    assert len(mono) == info[name]["frames"]


def test_all_motifs_are_distinct(rendered, info):
    fingerprints = set()
    for name, samples in rendered.items():
        mono = samples[:, 0].astype(np.float64)
        # Coarse RMS envelope fingerprint plus duration; motifs should not collide.
        env = np.interp(np.linspace(0, len(mono) - 1, 32), np.arange(len(mono)), mono)
        fp = tuple(np.round(env / (np.max(np.abs(env)) + 1.0), 2)) + (len(mono),)
        fingerprints.add(fp)
    assert len(fingerprints) == len(EXPECTED), "cues should sound different"


def test_selftest_streaming_and_edge_cases(harness):
    c = subprocess.run([str(harness), "selftest"], text=True, encoding="utf-8", capture_output=True)
    assert c.returncode == 0, c.stderr or c.stdout
    for key in ("chunked_ok=1", "tail_ok=1", "invalid_ok=1", "null_ok=1"):
        assert key in c.stdout, c.stdout


def test_firmware_event_wiring():
    app = (MODE / "cloud_app.cpp").read_text(encoding="utf-8")
    wifi = (MODE / "cloud_wifi.cpp").read_text(encoding="utf-8")
    sound = (MODE / "cloud_sound.cpp").read_text(encoding="utf-8")
    button = (ROOT / "components" / "port_bsp" / "button_bsp.c").read_text(encoding="utf-8")
    button_h = (ROOT / "components" / "port_bsp" / "button_bsp.h").read_text(encoding="utf-8")

    assert "cloud_sound_init()" in app
    assert "cloud_sound_init()" not in app.replace("if (!cloud_sound_init())", "")
    for cue in ("CONFIRM_PROMPT", "PAIRING_READY", "PAIRING_OK", "WIFI_OK", "CANCELLED", "FAILED"):
        assert f"CLOUD_SOUND_{cue}" in app, f"cloud_app does not trigger {cue}"
    assert "cloud_sound_wait_idle" in app, "planned restart should let the cue finish"
    assert "CLOUD_SOUND_PROVISIONING_READY" in wifi
    assert "CLOUD_SOUND_FAILED" in wifi and "send_save_error" in wifi
    assert "send_html(req, \"400 Bad Request\"" not in wifi.split("esp_err_t save_handler")[1], (
        "save_handler error paths should all route through send_save_error")
    assert "Custom_SetGP4LongCallback" in sound and "Custom_SetGP4LongCallback" in button_h
    assert "Custom_SetGP4LongCallback" in button
    assert "s_gp4_long_callback();" in button
    assert "CLOUD_SOUND_KEY_LONG" in sound
    assert "CLOUD_SOUND_KEY_SHORT" in app
    handle = app.split("void handle_buttons(void) {")[1].split("void service_provision_button")[0]
    assert "if (short_press_feedback) cloud_sound_play(CLOUD_SOUND_KEY_SHORT);" in handle
    assert "set_bit_button(0) | set_bit_button(3)" in handle and "set_bit_button(0) | set_bit_button(2)" in handle
    # The button hook must only enqueue; actual playback belongs to the audio task.
    hook = sound.split("void on_gp4_long_press(void)")[1].split("}")[0]
    assert "cloud_sound_play(CLOUD_SOUND_KEY_LONG)" in hook
    assert "cloud_audio_play_pcm" not in hook
