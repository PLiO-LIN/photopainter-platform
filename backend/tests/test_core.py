"""Fast, network-free regression tests for the PhotoPainter backend core.

These run without Postgres/Redis and without external network access. The full
HTTP/device/OTA/webhook flows are exercised against the live deployment by the
acceptance probes and documented in docs/evidence/.
"""
from __future__ import annotations

import base64
import hashlib
import io
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pytest
from PIL import Image, ImageDraw

from app.services import e6, templates
from app.services.ota import b64url_decode, b64url_encode, compare_versions, is_downgrade, validate_firmware_binary
from app.services.schedule import in_dnd
from app.services import mcp_tools
from app.services.netguard import URISafetyError, validate_public_url
from app.routers.auth import validate_password, valid_email
from app.errors import APIError


# ------------------------- E6R1 codec -------------------------

def _sample_image() -> Image.Image:
    img = Image.new("RGB", (e6.WIDTH, e6.HEIGHT), (255, 255, 255))
    d = ImageDraw.Draw(img)
    d.rectangle((0, 0, 399, 239), fill=(0, 0, 0))
    d.rectangle((400, 0, 799, 239), fill=(230, 200, 0))
    d.rectangle((0, 240, 399, 479), fill=(210, 40, 30))
    d.rectangle((400, 240, 799, 479), fill=(30, 70, 160))
    return img


@pytest.mark.parametrize("dither", ["floyd_steinberg", "atkinson"])
def test_e6_encode_decode_roundtrip(dither):
    frame = e6.encode_e6(_sample_image(), dither=dither)
    assert len(frame) == e6.FRAME_LEN == 192032
    assert frame[:4] == e6.MAGIC
    decoded = e6.decode_e6(frame)
    assert decoded.header["width"] == 800 and decoded.header["height"] == 480
    assert set(np.unique(decoded.codes).tolist()) <= set(e6.ALLOWED_CODES)
    # Calibrated quadrants choose the expected six-colour codes.
    assert int(decoded.codes[10, 10]) == 0
    assert int(decoded.codes[10, 790]) == 2
    assert int(decoded.codes[470, 10]) == 3
    assert int(decoded.codes[470, 790]) == 5
    png = e6.preview_png_from_frame(frame)
    assert png[:8] == b"\x89PNG\r\n\x1a\n"


def test_e6_rejects_bad_inputs():
    with pytest.raises(ValueError):
        e6.encode_e6(Image.new("RGB", (10, 10)), dither="none")
    with pytest.raises(ValueError):
        e6.decode_e6(b"short")
    frame = bytearray(e6.encode_e6(_sample_image()))
    frame[4] = 99  # unsupported header version
    with pytest.raises(ValueError):
        e6.decode_e6(bytes(frame))


def test_e6_header_contains_hash_and_dimensions():
    frame = e6.encode_e6(_sample_image())
    stats = e6.frame_stats(frame)
    assert stats["byte_size"] == 192032
    assert stats["header"]["width"] == 800 and stats["header"]["height"] == 480
    assert stats["sha256"] == hashlib.sha256(frame).hexdigest()
    # payload bytes are 4bpp: 800*480/2 = 192000, header is 32 bytes
    assert len(frame) == 32 + 800 * 480 // 2


# ------------------------- templates -------------------------

def _ctx():
    now = datetime(2026, 12, 22, 8, 30, tzinfo=ZoneInfo("Asia/Shanghai"))
    return {
        "now": now, "date_label": "12月22日", "date_short": "2026.12.22", "weekday": "星期二",
        "lunar": "冬月初四", "time_label": "08:30", "weather": {"kind": "sunny", "text": "晴", "temp_c": 12, "temp_min": 3, "temp_max": 15, "city": "上海", "advice": "适合散步"},
        "weather_city": "上海", "special_date": None, "title": "冬日海边", "story": "把这一刻留在纸上。",
        "location": "上海", "show_caption": True, "voice_text": "你好，这是一段留声。", "airdrop_badge": False,
        "widgets": {}, "battery": 0.86, "battery_percent": 86, "anniversary": None, "days_until": None, "days_since": None,
    }


def test_template_catalog_has_twelve_unique_entries():
    items = templates.template_list()
    assert len(items) == 12
    ids = [x["id"] for x in items]
    assert len(set(ids)) == 12
    assert {"full_bleed_v1", "museum_v1", "calendar_v1", "grid_4_v1", "voice_badge_v1"} <= set(ids)
    for x in items:
        assert x["name"] and x["description"] and x["category"]
        assert isinstance(x["supports_gallery"], bool)


@pytest.mark.parametrize("tid", list(templates.TEMPLATE_MAP.keys()))
def test_all_twelve_templates_render_800x480_rgb(tid):
    img = Image.new("RGB", (960, 720), (214, 187, 150))
    d = ImageDraw.Draw(img)
    d.ellipse((150, 100, 600, 500), fill=(55, 100, 130))
    extras = [img.rotate(10), img.rotate(-15), img.rotate(25)]
    out = templates.render_template(tid, img, _ctx(), extras=extras)
    assert out.size == (800, 480) and out.mode == "RGB"
    assert len(out.tobytes()) == 800 * 480 * 3


def test_unknown_template_rejected():
    with pytest.raises(ValueError):
        templates.render_template("no_such_template", Image.new("RGB", (10, 10), "white"), _ctx())


def test_palette_is_exactly_six_codes():
    from app.services.render import palette_info
    pal = palette_info()
    assert len(pal) == 6
    assert {p["name"] for p in pal} == {"black", "white", "yellow", "red", "blue", "green"}
    assert {p["code"] for p in pal} == {0, 1, 2, 3, 5, 6}
    assert all(p["hex"].startswith("#") for p in pal)


# ------------------------- SSRF guard -------------------------

@pytest.mark.parametrize("url", [
    "http://127.0.0.1/", "http://localhost/", "http://[::1]/", "http://10.0.0.1/", "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/", "http://172.16.0.1/", "file:///etc/passwd", "ftp://example.com/x",
    "http://user:pass@93.184.216.34/", "http://93.184.216.34:8080/", "gopher://93.184.216.34/",
])
def test_netguard_blocks_private_and_non_http_targets(url):
    with pytest.raises(URISafetyError):
        validate_public_url(url)


def test_netguard_allows_public_http_only_when_enabled():
    ips = validate_public_url("https://93.184.216.34/path")
    assert "93.184.216.34" in ips
    with pytest.raises(URISafetyError):
        validate_public_url("http://93.184.216.34/", allow_http=False)


# ------------------------- OTA helpers -------------------------

def test_ota_b64url_roundtrip():
    raw = b"\xfb\xffhello-photopainter\x00"
    assert b64url_decode(b64url_encode(raw)) == raw
    assert "=" not in b64url_encode(raw)


def test_firmware_binary_gate():
    validate_firmware_binary(b"\xe9" + b"\x00" * 100)
    with pytest.raises(ValueError):
        validate_firmware_binary(b"")
    with pytest.raises(ValueError):
        validate_firmware_binary(b"not-esp" * 10)
    with pytest.raises(ValueError):
        validate_firmware_binary(b"\xe9" + b"\x00" * 100, max_bytes=50)


def test_semver_compare_and_downgrade():
    assert compare_versions("1.2.0", "1.1.9") == 1
    assert compare_versions("v1.1.0", "1.1.0") == 0
    assert compare_versions("2.6.0-cloud.2", "2.6.0-cloud.1") == 1
    assert compare_versions("2.6.0-cloud.10", "2.6.0-cloud.2") == 1
    assert compare_versions("2.6.0-cloud.1", "2.6.0") == -1
    assert compare_versions("2.6.0-alpha", "2.6.0-beta") == -1
    assert compare_versions("2.6.0-rc.1", "2.6.0") == -1
    assert compare_versions("2.6.0+build1", "2.6.0+build2") == 0
    assert is_downgrade("1.0.0", "1.1.0") is True
    assert is_downgrade("1.2.0", "1.1.0") is False
    assert is_downgrade("2.6.0-cloud.2", "2.6.0-cloud.1") is False
    assert is_downgrade("1.0.0", None) is False


# ------------------------- schedule -------------------------

def test_dnd_cross_midnight_window():
    dnd = {"enabled": True, "start": "22:30", "end": "07:00"}
    assert in_dnd(datetime(2026, 12, 22, 23, 0, tzinfo=ZoneInfo("Asia/Shanghai")), dnd) is True
    assert in_dnd(datetime(2026, 12, 22, 6, 59, tzinfo=ZoneInfo("Asia/Shanghai")), dnd) is True
    assert in_dnd(datetime(2026, 12, 22, 7, 0, tzinfo=ZoneInfo("Asia/Shanghai")), dnd) is False
    assert in_dnd(datetime(2026, 12, 22, 12, 0, tzinfo=ZoneInfo("Asia/Shanghai")), dnd) is False
    assert in_dnd(datetime(2026, 12, 22, 23, 0, tzinfo=ZoneInfo("Asia/Shanghai")), {"enabled": False}) is False


# ------------------------- MCP tool registry -------------------------

def test_mcp_tool_registry_is_safe_and_complete():
    specs = mcp_tools.public_tool_specs()
    names = [s["name"] for s in specs]
    assert len(specs) == 14 and len(set(names)) == 14
    assert len(names) >= 12
    assert {"pp.get_device_status", "pp.show_next", "pp.set_volume", "pp.speak", "pp.generate_card"} <= set(names)
    for s in specs:
        assert s["description"] and s["inputSchema"]["type"] == "object"
        props = s["inputSchema"].get("properties", {})
        assert "device_id" not in props  # device is always bound by token/session, never an argument
    assert mcp_tools.READ_TOOLS <= set(names)
    assert mcp_tools.READ_TOOLS.isdisjoint({"pp.show_next", "pp.set_volume", "pp.create_reminder"})
    assert mcp_tools.WRITE_ROLES == {"sender", "manager", "owner"}


# ------------------------- auth validation -------------------------

def test_password_and_email_validation():
    assert validate_password("abc12345") == "abc12345"
    for bad in ("short1", "12345678", "abcdefgh", "a" * 300):
        with pytest.raises(APIError) as ei:
            validate_password(bad)
        assert ei.value.code == "WEAK_PASSWORD"
    assert valid_email(" User@Example.COM ") == "user@example.com"
    for bad in ("nope", "a@b", "bad mail@example.com", ""):
        with pytest.raises(APIError):
            valid_email(bad)
