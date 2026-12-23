"""Host tests for the Chinese cloud-mode overlays and Wi-Fi join QR.

These compile the pure canvas/text code in components/cloud_mode with Zig,
render real 800x480 E6R1 staging buffers, and (when OpenCV is available) decode
the rendered QR codes from pixels. No ESP-IDF or hardware is required.
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
MODE = ROOT / "components" / "cloud_mode"
INCLUDE = MODE / "include"
QR_DIR = MODE / "qrcodegen"
TESTS = Path(__file__).resolve().parent
BUILD = TESTS / ".build" / "cloud_ui"
BIN = BUILD / ("cloud_ui_harness.exe" if os.name == "nt" else "cloud_ui_harness")

UI_SOURCES = [MODE / "cloud_ui_screens.cpp", MODE / "cloud_app.cpp", MODE / "cloud_display.cpp"]
PROBE_SOURCES = [
    TESTS / "cloud_ui_harness.cpp",
    MODE / "cloud_ui_draw.cpp",
    MODE / "cloud_ui_screens.cpp",
    MODE / "cloud_ui_font.cpp",
    INCLUDE / "cloud_ui_font.h",
    INCLUDE / "cloud_ui_screens.h",
    QR_DIR / "qrcodegen.c",
    QR_DIR / "qrcodegen.h",
]

STANDARD_SSID = "PhotoPainter-D378"
STANDARD_PASS = "k7m2pq9x"
STANDARD_PAYLOAD = f"WIFI:T:WPA;S:{STANDARD_SSID};P:{STANDARD_PASS};;"
PAIR_URL = "https://photos.example.com:11400/pair?t=ppclaim_AbCdEfGhIjKlMnOpQrStUvWx"


def _zig() -> str:
    zig = os.environ.get("ZIG") or shutil.which("zig")
    if not zig:
        raise RuntimeError("No host compiler configured. Install Zig and set ZIG (or add zig to PATH).")
    return zig


def _run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, text=True, encoding="utf-8", errors="replace", **kwargs)


def _build() -> Path:
    BUILD.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    for src in PROBE_SOURCES:
        digest.update(src.name.encode())
        digest.update(src.read_bytes())
    stamp = BUILD / "source.sha256"
    if BIN.exists() and stamp.exists() and stamp.read_text().strip() == digest.hexdigest():
        return BIN
    zig = _zig()
    qr_obj = BUILD / "qrcodegen.o"
    c = _run([zig, "cc", "-O2", "-I", str(QR_DIR), "-c", str(QR_DIR / "qrcodegen.c"), "-o", str(qr_obj)],
             capture_output=True)
    if c.returncode != 0:
        raise RuntimeError(f"qrcodegen host compile failed:\n{c.stdout}\n{c.stderr}")
    cpp_sources = [
        TESTS / "cloud_ui_harness.cpp",
        MODE / "cloud_ui_draw.cpp",
        MODE / "cloud_ui_screens.cpp",
        MODE / "cloud_ui_font.cpp",
    ]
    cmd = [
        zig, "c++", "-std=c++17", "-O2", "-Wall", "-Wextra",
        "-I", str(INCLUDE), "-I", str(QR_DIR),
        *(str(p) for p in cpp_sources), str(qr_obj), "-o", str(BIN),
    ]
    c = _run(cmd, capture_output=True)
    if c.returncode != 0:
        raise RuntimeError(f"cloud UI host compile failed:\n{c.stdout}\n{c.stderr}")
    if "warning:" in c.stderr:
        print(c.stderr.strip())
    stamp.write_text(digest.hexdigest())
    return BIN


@pytest.fixture(scope="module")
def harness() -> Path:
    return _build()


@pytest.fixture(scope="module")
def payloads(harness) -> dict[str, str]:
    c = _run([str(harness), "payload"], capture_output=True)
    assert c.returncode == 0, c.stderr
    result = {}
    for line in c.stdout.splitlines():
        key, sep, value = line.partition("=")
        assert sep, line
        result[key] = value
    return result


@pytest.fixture(scope="module")
def rendered(harness, tmp_path_factory) -> dict[str, bytes]:
    out = BUILD / "render"
    out.mkdir(parents=True, exist_ok=True)
    c = _run([str(harness), "render", str(out)], capture_output=True)
    assert c.returncode == 0, c.stderr
    assert "wifi_qr_ok=1" in c.stdout
    assert "title_font_covers_ascii=1 body_font_covers_ascii=1 small_font_covers_ascii=1" in c.stdout
    return {name: (out / f"{name}.bin").read_bytes()
            for name in ("confirm", "provisioning", "pairing", "setup")}


def _pixels(raw: bytes) -> bytearray:
    assert len(raw) == 800 * 480 // 2
    out = bytearray(800 * 480)
    for i, b in enumerate(raw):
        out[2 * i] = b >> 4
        out[2 * i + 1] = b & 0x0F
    return out


def _black(px: bytearray, x0: int, x1: int, y0: int, y1: int) -> int:
    return sum(1 for y in range(y0, y1) for x in range(x0, x1) if px[y * 800 + x] == 0)


def _gap_clear(px: bytearray, x0: int, x1: int, y0: int, y1: int) -> bool:
    return all(px[y * 800 + x] != 0 for y in range(y0, y1) for x in range(x0, x1))


def _assert_no_margin_ink(px: bytearray, x0: int) -> None:
    assert _black(px, x0, 800, 0, 480) == 0


def _decode_qr(raw: bytes) -> str:
    cv2 = pytest.importorskip("cv2")
    import numpy as np

    px = np.frombuffer(raw, dtype=np.uint8)
    values = np.empty(800 * 480, dtype=np.uint8)
    values[0::2] = px >> 4
    values[1::2] = px & 0x0F
    gray = np.where(values.reshape(480, 800) == 0, 0, 255).astype(np.uint8)
    data, _points, _ = cv2.QRCodeDetector().detectAndDecode(gray)
    return data


def _wifi_escape(value: str) -> str:
    return "".join(("\\" + c) if c in '\\;,:"' else c for c in value)


def test_wifi_payload_format(payloads):
    assert payloads["standard"] == STANDARD_PAYLOAD
    assert payloads["standard"].startswith("WIFI:T:WPA;S:")


def test_wifi_payload_escaping(payloads):
    odd_ssid = 'My;Net:2,5\\"x'
    odd_pass = 'pass;with,special:chars\\"'
    expected = f"WIFI:T:WPA;S:{_wifi_escape(odd_ssid)};P:{_wifi_escape(odd_pass)};;"
    assert payloads["escaping"] == expected
    for raw in (";", ",", ":", '"', "\\"):
        assert ("\\" + raw) in payloads["escaping"]


def test_wifi_payload_boundaries(payloads):
    max_expected = "WIFI:T:WPA;S:" + "S" * 32 + ";P:" + "p" * 64 + ";;"
    assert payloads["max_length_ok"] == f"1 len={len(max_expected)}"
    assert payloads["overflow_ok"] == "0 cleared=1"
    assert payloads["small_buffer_ok"] == "0"


def test_font_covers_all_on_screen_copy():
    generated = (MODE / "cloud_ui_font.cpp").read_text(encoding="utf-8")
    codepoints = {int(v, 16) for v in re.findall(r"\{0x([0-9A-F]{4})u,", generated)}
    assert set(range(0x20, 0x7F)) <= codepoints
    for path in UI_SOURCES:
        for ch in path.read_text(encoding="utf-8"):
            cp = ord(ch)
            if 0x80 <= cp <= 0xFFFF and ch not in "\ufeff\r\n":
                assert cp in codepoints, f"{path.name}: U+{cp:04X} {ch!r} missing from font"


def test_generated_font_is_current():
    pytest.importorskip("PIL")
    font = Path(os.environ.get("CLOUD_UI_FONT", r"C:\Windows\Fonts\NotoSansSC-VF.ttf"))
    if not font.is_file():
        pytest.skip(f"Noto Sans SC variable font not installed at {font}")
    c = _run([sys.executable, str(ROOT / "tools" / "gen_cloud_ui_font.py"), "--check"], capture_output=True)
    assert c.returncode == 0, c.stdout + c.stderr


def test_provisioning_screen_has_chinese_copy_and_wifi_qr(rendered):
    raw = rendered["provisioning"]
    px = _pixels(raw)
    assert _black(px, 40, 330, 12, 58) > 300  # Chinese title
    assert _black(px, 386, 760, 78, 410) > 2000  # right-hand Chinese instructions
    assert _black(px, 40, 330, 82, 425) > 4000  # QR + finder patterns
    assert _gap_clear(px, 374, 386, 64, 436)  # QR / text column gutter
    assert _black(px, 40, 720, 442, 478) > 100  # footer instruction
    assert _gap_clear(px, 0, 36, 0, 480)  # left page margin (dividers start at 36)
    _assert_no_margin_ink(px, 765)
    # Footer divider line.
    assert all(px[436 * 800 + x] == 0 for x in range(36, 764))
    assert _decode_qr(raw) == STANDARD_PAYLOAD


def test_pairing_screen_layout_and_qr(rendered):
    raw = rendered["pairing"]
    px = _pixels(raw)
    assert _black(px, 40, 360, 12, 92) > 500  # Chinese header
    assert _black(px, 386, 760, 102, 432) > 2000  # instructions + code + URL
    assert _gap_clear(px, 362, 386, 96, 436)  # QR/text gutter
    assert _black(px, 388, 742, 224, 287) > 1000  # pairing-code blocks
    assert _black(px, 40, 720, 442, 478) > 100
    _assert_no_margin_ink(px, 765)
    assert _decode_qr(raw) == PAIR_URL


def test_confirm_and_setup_screens_fit(rendered):
    for name in ("confirm", "setup"):
        px = _pixels(rendered[name])
        assert _black(px, 40, 740, 12, 60) > 200  # title
        assert _black(px, 40, 740, 70, 432) > 1000  # body copy
        assert _black(px, 40, 720, 442, 478) > 100  # footer
        assert _black(px, 40, 740, 433, 436) == 0  # clear line above footer divider
        assert all(px[436 * 800 + x] == 0 for x in range(36, 764))
        _assert_no_margin_ink(px, 765)


def test_old_english_overlays_were_replaced():
    app = (MODE / "cloud_app.cpp").read_text(encoding="utf-8")
    display = (MODE / "cloud_display.cpp").read_text(encoding="utf-8")
    screens = (MODE / "cloud_ui_screens.cpp").read_text(encoding="utf-8")
    for old in ("Cloud setup", "Start Wi-Fi setup?", "Wi-Fi Setup", "Pair this picture frame",
                "Hold KEY for setup", "Hold KEY 3 s to cancel", "This frame is now paired."):
        assert old not in app + display + screens


def test_setup_portal_page_is_chinese():
    wifi = (MODE / "cloud_wifi.cpp").read_text(encoding="utf-8")
    for expected in ("PhotoPainter 云端配网", "Wi-Fi 名称（SSID）", "Wi-Fi 密码",
                     "云端服务器地址（HTTPS）", "连接并保存", "设置已保存"):
        assert expected in wifi
    for old in ("PhotoPainter Cloud setup", "Connect and save", "<h1>Saved</h1>",
                "Cloud server URL (HTTPS)"):
        assert old not in wifi
