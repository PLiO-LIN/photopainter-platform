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

from app.services import device_sync, e6, templates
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


@pytest.mark.parametrize("dither", list(e6.SUPPORTED_DITHERS))
def test_e6_encode_decode_roundtrip(dither):
    frame = e6.encode_e6(_sample_image(), dither=dither)
    assert len(frame) == e6.FRAME_LEN == 192032
    assert frame[:4] == e6.MAGIC
    decoded = e6.decode_e6(frame)
    assert decoded.header["width"] == 800 and decoded.header["height"] == 480
    assert set(np.unique(decoded.codes).tolist()) <= set(e6.ALLOWED_CODES)
    # Each calibrated quadrant is still dominated by its named ink.  The v3
    # gamut mapping is intentionally allowed to mix black/neighbouring inks to
    # represent dark blue and saturated yellow faithfully (the old affine map
    # forced those silhouettes to a brighter, wrong-luminance solid ink).
    assert float((decoded.codes[10:220, 10:380] == 0).mean()) >= 0.90
    assert float((decoded.codes[10:220, 420:790] == 2).mean()) >= 0.70
    assert float((decoded.codes[260:470, 10:380] == 3).mean()) >= 0.85
    assert float((decoded.codes[260:470, 420:790] == 5).mean()) >= 0.70
    png = e6.preview_png_from_frame(frame)
    assert png[:8] == b"\x89PNG\r\n\x1a\n"


def test_e6_white_margin_no_error_blowup():
    """Regression guard: pure white margins must stay spotless and never wash out adjacent dark pixels."""
    img = Image.new("RGB", (800, 480), (255, 255, 255))
    ImageDraw.Draw(img).rectangle((100, 80, 300, 280), fill=(40, 40, 40))
    for algo in ("stucki", "floyd_steinberg", "atkinson", "burkes"):
        codes = e6.quantize(img, dither=algo)
        # Top white margin must be 100% pure white (code 1)
        assert bool((codes[:70, :] == 1).all()), f"{algo} polluted white margin"
        # Top 20 rows of dark block must remain overwhelmingly black (code 0)
        top_dark = codes[80:100, 100:300]
        black_ratio = float((top_dark == 0).mean())
        assert black_ratio >= 0.70, f"{algo} suffered dark-edge washout: {black_ratio:.2f}"


def test_blue_noise_preserves_tone_average():
    """Ordered blue-noise mixing must not tint flat mid-greys green or crush highlights."""
    _, pal_lin, _ = e6._palette_table("e6_default")
    for v in (64, 128, 180, 224):
        rgb = np.full((e6.HEIGHT, e6.WIDTH, 3), v, dtype=np.uint8)
        codes = e6.quantize(rgb, dither="blue_noise", strength=1.0)
        target = e6._gamut_map_linear(rgb, pal_lin).mean(axis=(0, 1))
        idx = np.searchsorted(e6.ALLOWED_CODES_ARR, codes)
        got = pal_lin[idx].mean(axis=(0, 1))
        assert float(np.max(np.abs(got - target))) < 0.02, f"tone {v}: got {got}, want {target}"
    assert (e6.quantize(np.full((e6.HEIGHT, e6.WIDTH, 3), 255, dtype=np.uint8), dither="blue_noise") == 1).all()
    assert (e6.quantize(np.zeros((e6.HEIGHT, e6.WIDTH, 3), dtype=np.uint8), dither="blue_noise") == 0).all()


def test_e6_portrait_hardware_rotation_dimensions():
    portrait = np.full((800, 480), 1, dtype=np.uint8)
    portrait[0, 0] = 3  # red top-left marker
    for deg in (90, 270):
        hw = e6.rotate_codes_for_hardware(portrait, deg)
        assert hw.shape == (480, 800)
        frame = e6.encode_codes(hw)
        assert len(frame) == e6.FRAME_LEN
    hw180 = e6.rotate_codes_for_hardware(np.full((480, 800), 1, dtype=np.uint8), 180)
    assert hw180.shape == (480, 800)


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


def test_template_catalog_has_fourteen_unique_entries_with_editable_slots():
    items = templates.template_list()
    assert len(items) == 14
    ids = [x["id"] for x in items]
    assert len(set(ids)) == 14
    assert {"full_bleed_v1", "museum_v1", "calendar_v1", "grid_4_v1", "voice_badge_v1", "pure_canvas_v1", "note_card_v1"} <= set(ids)
    for x in items:
        assert x["name"] and x["description"] and x["category"]
        assert isinstance(x["supports_gallery"], bool)
        assert isinstance(x["supports_no_photo"], bool)
        assert isinstance(x["slots"], list) and len(x["slots"]) >= 1
        for slot in x["slots"]:
            assert slot["key"] and slot["label"]


@pytest.mark.parametrize("tid", list(templates.TEMPLATE_MAP.keys()))
def test_all_fourteen_templates_render_landscape_and_portrait_codes(tid):
    img = Image.new("RGB", (960, 720), (214, 187, 150))
    d = ImageDraw.Draw(img)
    d.ellipse((150, 100, 600, 500), fill=(55, 100, 130))
    extras = [img.rotate(10), img.rotate(-15), img.rotate(25)]
    out = templates.render_template(tid, img, _ctx(), extras=extras)
    assert out.size == (800, 480) and out.mode == "RGB"
    assert len(out.tobytes()) == 800 * 480 * 3
    # Layered portrait compose & quantize to valid hardware codes
    comp_p = templates.compose_template(tid, img, _ctx(), params={"accent_color": "red", "font_style": "serif"}, extras=extras, size=(480, 800))
    codes_p = templates.compose_to_codes(comp_p, dither="blue_noise")
    assert codes_p.shape == (800, 480)
    assert set(np.unique(codes_p).tolist()) <= set(e6.ALLOWED_CODES)


def test_template_editable_text_slots_and_photoless_note_card():
    img = Image.new("RGB", (600, 400), (120, 150, 170))
    comp = templates.compose_template(
        "museum_v1", img, _ctx(),
        params={"texts": {"title": "自定义展签标题", "subtitle": "手写副标题内容", "meta_left": "京都 · 35MM"}},
    )
    assert comp.resolved_texts["title"] == "自定义展签标题"
    assert comp.resolved_texts["subtitle"] == "手写副标题内容"
    assert comp.resolved_texts["meta_left"] == "京都 · 35MM"
    # Photo-less typographic note card renders cleanly with img=None
    note_comp = templates.compose_template(
        "note_card_v1", None, _ctx(),
        params={"texts": {"eyebrow": "客厅留言", "title": "记得带伞", "body": "今晚有小雨，玄关放了折叠伞。", "author": "小林"}},
    )
    assert note_comp.resolved_texts["title"] == "记得带伞"
    codes = templates.compose_to_codes(note_comp, dither="stucki")
    assert codes.shape == (480, 800)
    assert len(e6.encode_codes(codes)) == e6.FRAME_LEN


def test_scene_time_window_matching():
    cfg = {
        "playback": {
            "scenes": [
                {"name": "晨间日报", "enabled": True, "days": [0, 1, 2, 3, 4], "start": "07:00", "end": "09:30", "template": "info_panel_v1"},
                {"name": "夜间画廊", "enabled": True, "days": [0, 1, 2, 3, 4, 5, 6], "start": "21:00", "end": "02:00", "template": "museum_v1"},
                {"name": "关闭场景", "enabled": False, "days": [0, 1, 2, 3, 4, 5, 6], "start": "00:00", "end": "23:59", "template": "minimal_v1"},
            ]
        }
    }
    tue_morning = datetime(2026, 12, 22, 8, 15, tzinfo=ZoneInfo("Asia/Shanghai"))
    sat_morning = datetime(2026, 12, 26, 8, 15, tzinfo=ZoneInfo("Asia/Shanghai"))
    late_night = datetime(2026, 12, 22, 23, 30, tzinfo=ZoneInfo("Asia/Shanghai"))
    after_midnight = datetime(2026, 12, 23, 1, 10, tzinfo=ZoneInfo("Asia/Shanghai"))
    noon = datetime(2026, 12, 22, 12, 0, tzinfo=ZoneInfo("Asia/Shanghai"))
    assert device_sync._active_scene(cfg, tue_morning)["template"] == "info_panel_v1"
    assert device_sync._active_scene(cfg, sat_morning) is None
    assert device_sync._active_scene(cfg, late_night)["template"] == "museum_v1"
    assert device_sync._active_scene(cfg, after_midnight)["template"] == "museum_v1"
    assert device_sync._active_scene(cfg, noon) is None
    friday_only = {
        "playback": {"scenes": [
            {"name": "周五夜读", "enabled": True, "days": [4], "start": "22:00", "end": "02:00", "template": "minimal_v1"},
        ]}
    }
    fri_night = datetime(2026, 12, 25, 23, 0, tzinfo=ZoneInfo("Asia/Shanghai"))
    sat_early = datetime(2026, 12, 26, 1, 0, tzinfo=ZoneInfo("Asia/Shanghai"))
    sat_night = datetime(2026, 12, 26, 23, 0, tzinfo=ZoneInfo("Asia/Shanghai"))
    sun_early = datetime(2026, 12, 27, 1, 0, tzinfo=ZoneInfo("Asia/Shanghai"))
    assert device_sync._active_scene(friday_only, fri_night)["template"] == "minimal_v1"
    assert device_sync._active_scene(friday_only, sat_early)["template"] == "minimal_v1"
    assert device_sync._active_scene(friday_only, sat_night) is None
    assert device_sync._active_scene(friday_only, sun_early) is None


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


# ------------------------- defaults & xiaozhi settings -------------------------

def test_default_template_is_pure_canvas_and_xiaozhi_validation():
    from app.services import settings as settings_svc

    class _FakeDB:
        def get(self, *_args, **_kwargs):
            return None

    tlist = templates.template_list()
    assert tlist[0]["id"] == "pure_canvas_v1"
    assert tlist[0]["name"] == "无模板"

    defaults = settings_svc.default_device_settings(_FakeDB())
    assert defaults["display"]["template"] == "pure_canvas_v1"

    normalized = settings_svc.validate_device_settings(_FakeDB(), {"display": {"template": "none"}})
    assert normalized["display"]["template"] == "pure_canvas_v1"

    ok_ai = settings_svc.validate_device_settings(_FakeDB(), {
        "ai": {
            "enabled": True,
            "wake_mode": "wake_word",
            "xiaozhi_ws_url": "wss://api.tenclass.net/xiaozhi/v1/",
            "agent_ref": "home-bot",
            "voice": "xiaoxiao",
            "speech_rate": 1.15,
        }
    })
    assert ok_ai["ai"]["enabled"] is True
    assert ok_ai["ai"]["wake_mode"] == "wake_word"
    assert ok_ai["ai"]["xiaozhi_ws_url"] == "wss://api.tenclass.net/xiaozhi/v1/"
    assert ok_ai["ai"]["speech_rate"] == 1.15

    with pytest.raises(APIError):
        settings_svc.validate_device_settings(_FakeDB(), {"ai": {"xiaozhi_ws_url": "ftp://bad"}})
    with pytest.raises(APIError):
        settings_svc.validate_device_settings(_FakeDB(), {"ai": {"speech_rate": 3.0}})
    with pytest.raises(APIError):
        settings_svc.validate_device_settings(_FakeDB(), {"ai": {"wake_mode": "invalid"}})
    for bad in ("nope", "a@b", "bad mail@example.com", ""):
        with pytest.raises(APIError):
            valid_email(bad)
