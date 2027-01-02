"""Source regression assertions for 2027-01-02 firmware audit fixes."""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLOUD_APP = ROOT / "components" / "cloud_mode" / "cloud_app.cpp"
CLOUD_HTTP = ROOT / "components" / "cloud_mode" / "cloud_http.cpp"
CLOUD_OTA = ROOT / "components" / "cloud_mode" / "cloud_ota.cpp"
CLOUD_VOICE = ROOT / "main" / "cloud_voice.cpp"


def _func_body(source: str, name: str) -> str:
    m = re.search(r"\b" + re.escape(name) + r"\s*\([^;{}]*\)\s*\{", source)
    assert m is not None, f"function {name} not found"
    start = source.index("{", m.start())
    depth = 0
    for i in range(start, len(source)):
        if source[i] == "{":
            depth += 1
        elif source[i] == "}":
            depth -= 1
            if depth == 0:
                return source[start + 1 : i]
    raise AssertionError(f"unbalanced braces in {name}")


def test_flush_acks_drops_all_sent_and_updates_next_sync_epoch():
    src = CLOUD_APP.read_text(encoding="utf-8")
    body = _func_body(src, "flush_acks")
    assert "drop_sent_acks(sent);" in body
    assert 'json_str(ack_resp, "next_sync_at")' in body
    assert "g_next_sync_epoch = next_epoch;" in body
    assert "g_acks[0].clear()" not in body


def test_capabilities_advertises_wss_hint():
    src = CLOUD_APP.read_text(encoding="utf-8")
    body = _func_body(src, "add_capabilities")
    assert 'cJSON_AddBoolToObject(caps, "wss_hint", true);' in body


def test_apply_config_updates_voice_volume_and_preserves_mute():
    app_src = CLOUD_APP.read_text(encoding="utf-8")
    apply_body = _func_body(app_src, "apply_config")
    assert "cloud_voice_set_volume(" in apply_body
    assert "ns.audio_speaker_enabled" in apply_body

    voice_src = CLOUD_VOICE.read_text(encoding="utf-8")
    start_body = _func_body(voice_src, "cloud_voice_start")
    assert "volume_0_100 == 0 ? 55" not in start_body
    assert "volume_0_100 > 100 ? 100 : volume_0_100" in start_body


def test_usb_cable_change_triggers_resync():
    src = CLOUD_APP.read_text(encoding="utf-8")
    loop_body = _func_body(src, "cloud_main_loop")
    m = re.search(r"if\s*\(\s*power_is_usb\(\)\s*!=\s*was_usb\s*\)\s*\{([^}]*)\}", loop_body)
    assert m is not None
    assert "g_need_sync = true;" in m.group(1)


def test_http_and_ota_do_not_allocate_large_buffers_on_stack():
    http_src = CLOUD_HTTP.read_text(encoding="utf-8")
    assert re.search(r"\bchar\s+buf\s*\[\s*4096\s*\]", http_src) is None
    assert "malloc(kChunkBufSize)" in http_src
    assert "free(buf);" in http_src

    ota_src = CLOUD_OTA.read_text(encoding="utf-8")
    assert re.search(r"\buint8_t\s+manifest\s*\[\s*2048\s*\]", ota_src) is None
    assert re.search(r"\bchar\s+canonical\s*\[\s*1024\s*\]", ota_src) is None
    assert "std::vector<uint8_t> manifest" in ota_src
    assert "std::string canonical" in ota_src
