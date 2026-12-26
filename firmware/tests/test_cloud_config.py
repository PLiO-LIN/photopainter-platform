"""Host tests for the sync config parser (real cloud_config.cpp + cJSON).

The ESP-IDF NVS headers are replaced by tiny link stubs in host_stubs/; only
the pure parser and defaults are exercised here. No NVS behaviour is claimed.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
TESTS = ROOT / "tests"
BUILD = TESTS / ".build" / "config"
CJSON = ROOT / "managed_components" / "espressif__cjson" / "cJSON"

OK, ARGUMENT, VERSION, SCHEMA, UNSUPPORTED, INVALID = range(6)


def _compiler() -> str:
    zig = os.environ.get("ZIG") or shutil.which("zig")
    if not zig:
        raise RuntimeError("Install Zig and set ZIG (or add zig to PATH).")
    return zig


def _harness() -> Path:
    BUILD.mkdir(parents=True, exist_ok=True)
    out = BUILD / ("config_harness.exe" if os.name == "nt" else "config_harness")
    sources = [
        TESTS / "config_harness.cpp",
        TESTS / "nvs_stub.cpp",
        ROOT / "components/cloud_mode/cloud_config.cpp",
        ROOT / "components/cloud_mode/include/cloud_config.h",
        ROOT / "components/cloud_core/include/cloud_util.h",
        TESTS / "host_stubs/esp_err.h",
        TESTS / "host_stubs/nvs.h",
        TESTS / "host_stubs/nvs_flash.h",
        TESTS / "host_stubs/sdkconfig.h",
        CJSON / "cJSON.c",
        CJSON / "cJSON.h",
    ]
    digest = hashlib.sha256()
    for src in sources:
        digest.update(src.read_bytes())
    stamp = BUILD / "source.sha256"
    if out.exists() and stamp.exists() and stamp.read_text().strip() == digest.hexdigest():
        return out

    obj = BUILD / "cJSON.o"
    zig = _compiler()
    cc = [
        zig, "cc", "-O1", "-std=c11", "-I", str(CJSON), "-c", str(CJSON / "cJSON.c"),
        "-o", str(obj),
    ]
    proc = subprocess.run(cc, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"cJSON host compile failed:\n{proc.stdout}\n{proc.stderr}")
    cxx = [
        zig, "c++", "-O1", "-std=c++17", "-Wall", "-Wextra",
        "-I", str(TESTS / "host_stubs"),
        "-I", str(ROOT / "components/cloud_mode/include"),
        "-I", str(ROOT / "components/cloud_core/include"),
        "-I", str(CJSON),
        str(TESTS / "config_harness.cpp"),
        str(TESTS / "nvs_stub.cpp"),
        str(ROOT / "components/cloud_mode/cloud_config.cpp"),
        str(obj),
        "-o", str(out),
    ]
    proc = subprocess.run(cxx, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"config harness compile failed:\n{proc.stdout}\n{proc.stderr}")
    stamp.write_text(digest.hexdigest())
    return out


def run(config):
    proc = subprocess.run(
        [str(_harness())], input=json.dumps({"config": config}), capture_output=True,
        text=True, encoding="utf-8", timeout=20,
    )
    if proc.returncode != 0:
        raise AssertionError(f"harness failed ({proc.returncode}): {proc.stderr}")
    return json.loads(proc.stdout)


def backend_default_settings():
    """Shape of default_device_settings() in backend/app/services/settings.py."""
    return {
        "schema_version": 1,
        "display": {
            "template": "museum_v1", "template_params": {}, "orientation_deg": 0,
            "palette_id": "e6_default", "dither": "floyd_steinberg",
            "dither_params": {"strength": 1.0}, "brightness": 0, "contrast": 0,
            "saturation": 0, "sharpness": 0,
            "widgets": {
                "date": {"enabled": True, "show_weekday": True},
                "lunar": {"enabled": True},
                "weather": {"enabled": True, "city": "Shenzhen", "dress_advice": True},
                "indoor": {"enabled": False}, "anniversary": {"enabled": True},
                "battery": {"mode": "low_only"}, "caption": {"enabled": True},
                "voice_badge": True, "airdrop_badge": True,
            },
        },
        "refresh": {
            "timezone": "Asia/Shanghai",
            "battery": {"mode": "interval", "interval_minutes": 360, "daily_times": []},
            "usb": {"mode": "daily", "interval_minutes": 60,
                    "daily_times": ["07:30", "12:30", "19:30"]},
        },
        "delivery": {"sleep_poll_minutes": 30, "usb_realtime": True, "airdrop_enabled": True,
                     "wake_for_reminders": False},
        "dnd": {"enabled": False, "start": "22:30", "end": "07:00", "allow_critical": False},
        "playback": {"order": "weighted", "sources": [], "history_today_first": True,
                     "favorites_boost": 2, "no_repeat_last": 5, "scenes": []},
        "content": {"source_ids": []},
        "buttons": {
            "KEY": {"short": "next", "double": "play_voice", "long": "start_provisioning"},
            "BOOT": {"short": "sync_now", "double": "show_battery", "long": "nothing"},
        },
        "offline": {"enabled": True, "cache_count": 8, "fallback": "cycle_cached"},
        "audio": {"speaker_enabled": True, "mic_enabled": True, "volume": 55,
                  "prompt_tone": True, "auto_play_photo_voice": True},
        "ai": {"enabled": False, "wake_mode": "button_only", "xiaozhi_ws_url": "",
               "agent_ref": "", "voice": "", "speech_rate": 1.0},
        "meta": {"limits_voice_seconds": 60, "retention_days": 14},
    }


def config(settings, version=7, schema=1):
    return {"version": version, "schema_version": schema, "settings": settings}


def test_backend_default_config_is_accepted():
    r = run(config(backend_default_settings()))
    assert r["rc"] == OK and r["error"] == ""
    assert r["version"] == 7
    assert r["timezone"] == "Asia/Shanghai"
    assert r["battery_widget"] == 1
    assert r["refresh_battery_mode"] == 0 and r["refresh_battery_minutes"] == 360
    assert r["refresh_usb_mode"] == 1 and r["refresh_usb_minutes"] == 60
    assert r["sleep_poll_minutes"] == 30 and r["usb_realtime"] is True
    assert r["key_short"] == "next" and r["key_double"] == "play_voice"
    assert r["key_long"] == "start_provisioning"
    assert r["boot_short"] == "sync_now" and r["boot_double"] == "show_battery"
    assert r["boot_long"] == "nothing"
    assert r["offline_enabled"] is True and r["cache_count"] == 8
    assert r["audio_speaker_enabled"] is True and r["audio_volume"] == 55
    assert r["audio_auto_play_photo_voice"] is True and r["audio_prompt_tone"] is True
    assert r["audio_mic_enabled"] is True
    # A new/default configuration must not start an always-armed mic unless
    # the platform explicitly enables native AI.
    assert r["ai_enabled"] is False


def test_supported_values_applied():
    s = backend_default_settings()
    s["display"]["widgets"]["battery"]["mode"] = "always"
    s["refresh"] = {
        "timezone": "Europe/Berlin",
        "battery": {"mode": "interval", "interval_minutes": 90, "daily_times": []},
        "usb": {"mode": "manual", "interval_minutes": 60, "daily_times": []},
    }
    s["delivery"] = {"sleep_poll_minutes": 15, "usb_realtime": False, "airdrop_enabled": True,
                     "wake_for_reminders": True}
    s["offline"] = {"enabled": False, "cache_count": 3, "fallback": "cycle_cached"}
    s["audio"] = {"speaker_enabled": False, "mic_enabled": False, "volume": 0,
                  "prompt_tone": False, "auto_play_photo_voice": False}
    s["ai"]["enabled"] = True
    s["buttons"]["KEY"] = {"short": "previous", "double": "nothing", "long": "start_provisioning"}
    s["buttons"]["BOOT"] = {"short": "show_battery", "double": "sync_now", "long": "nothing"}
    r = run(config(s, version=9))
    assert r["rc"] == OK and r["version"] == 9
    assert r["timezone"] == "Europe/Berlin"
    assert r["battery_widget"] == 0
    assert r["refresh_battery_mode"] == 0 and r["refresh_battery_minutes"] == 90
    assert r["refresh_usb_mode"] == 2
    assert r["sleep_poll_minutes"] == 15 and r["usb_realtime"] is False
    assert r["offline_enabled"] is False and r["cache_count"] == 3
    assert r["audio_speaker_enabled"] is False and r["audio_volume"] == 0
    assert r["audio_auto_play_photo_voice"] is False and r["audio_prompt_tone"] is False
    assert r["audio_mic_enabled"] is False and r["ai_enabled"] is True
    assert r["key_short"] == "previous" and r["key_double"] == "nothing"
    assert r["boot_short"] == "show_battery" and r["boot_double"] == "sync_now"


def test_daily_refresh_and_hidden_widget():
    s = backend_default_settings()
    s["display"]["widgets"]["battery"]["mode"] = "hidden"
    s["refresh"]["battery"] = {"mode": "daily", "interval_minutes": 360,
                               "daily_times": ["07:30", "19:30"]}
    s["refresh"]["usb"] = {"mode": "interval", "interval_minutes": 45, "daily_times": []}
    s["delivery"]["sleep_poll_minutes"] = 0
    r = run(config(s))
    assert r["rc"] == OK
    assert r["battery_widget"] == 2
    assert r["refresh_battery_mode"] == 1 and r["refresh_usb_mode"] == 0
    assert r["refresh_usb_minutes"] == 45 and r["sleep_poll_minutes"] == 0


def test_partial_settings_keep_defaults():
    r = run(config({"audio": {"volume": 70}}, version=1))
    assert r["rc"] == OK and r["version"] == 1
    assert r["audio_volume"] == 70
    assert r["audio_speaker_enabled"] is True
    assert r["offline_enabled"] is True and r["cache_count"] == 8
    assert r["key_long"] == "start_provisioning" and r["refresh_usb_minutes"] == 60
    assert r["ai_enabled"] is False and r["audio_mic_enabled"] is True


@pytest.mark.parametrize("mic,ai", [(True, True), (True, False), (False, True), (False, False)])
def test_voice_opt_in_fields_round_trip_independently(mic, ai):
    s = backend_default_settings()
    s["audio"]["mic_enabled"] = mic
    s["ai"]["enabled"] = ai
    r = run(config(s))
    assert r["rc"] == OK
    assert r["audio_mic_enabled"] is mic and r["ai_enabled"] is ai


def test_empty_settings_keep_defaults():
    r = run(config({}, version=1))
    assert r["rc"] == OK and r["version"] == 1
    assert r["timezone"] == "Asia/Shanghai" and r["boot_double"] == "show_battery"


def test_unknown_button_action_is_unsupported():
    s = backend_default_settings()
    s["buttons"]["KEY"]["short"] = "play_slideshow"
    r = run(config(s))
    assert r["rc"] == UNSUPPORTED and r["error"] == "CONFIG_UNSUPPORTED"


def test_known_action_in_forbidden_slot_is_invalid():
    s = backend_default_settings()
    s["buttons"]["BOOT"]["long"] = "start_provisioning"
    r = run(config(s))
    assert r["rc"] == INVALID and r["error"] == "CONFIG_INVALID"


def test_malformed_button_map_is_invalid():
    s = backend_default_settings()
    s["buttons"]["KEY"] = "next"
    r = run(config(s))
    assert r["rc"] == INVALID and r["error"] == "CONFIG_INVALID"


@pytest.mark.parametrize(
    "mutate,rc,error",
    [
        (lambda c: c.update(version=0), VERSION, "CONFIG_INVALID"),
        (lambda c: c.update(version=1.5), VERSION, "CONFIG_INVALID"),
        (lambda c: c.update(version="7"), VERSION, "CONFIG_INVALID"),
        (lambda c: c.update(schema_version=2), SCHEMA, "CONFIG_UNSUPPORTED"),
        (lambda c: c.pop("settings"), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["offline"].update(cache_count=0), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["offline"].update(cache_count=21), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["offline"].update(cache_count=3.5), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["offline"].update(fallback="random"), UNSUPPORTED, "CONFIG_UNSUPPORTED"),
        (lambda c: c["settings"]["offline"].update(enabled="yes"), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["audio"].update(volume=101), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["audio"].update(volume=-1), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["audio"].update(mic_enabled="yes"), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["ai"].update(enabled="yes"), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"].update(ai=[]), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["delivery"].update(sleep_poll_minutes=45), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["delivery"].update(usb_realtime=1), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["refresh"]["battery"].update(interval_minutes=14), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["refresh"]["usb"].update(daily_times=[]), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["refresh"]["usb"].update(daily_times=["24:00"]), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["refresh"].update(timezone="../etc"), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["display"]["widgets"]["battery"].update(mode="sometimes"), INVALID, "CONFIG_INVALID"),
        (lambda c: c["settings"]["display"]["widgets"].update(battery="low_only"), INVALID, "CONFIG_INVALID"),
    ],
)
def test_invalid_or_unsupported_values_are_rejected(mutate, rc, error):
    s = backend_default_settings()
    c = config(s)
    mutate(c)
    r = run(c)
    assert r["rc"] == rc and r["error"] == error


def test_non_object_config_rejected():
    for value in ([], "settings", 5):
        r = run(value)
        assert r["rc"] == INVALID and r["error"] == "CONFIG_INVALID"
    r = run(None)
    assert r["rc"] == INVALID and r["error"] == "CONFIG_INVALID"


def test_firmware_version_macros_reach_cloud_header():
    r = run(config({}))
    assert r["firmware_version"] == "2.6.0-cloud.1"
    assert r["firmware_build"] == "20261222.1"


def test_ota_public_key_matches_embedded_trust_anchor():
    """The SHA-256 fingerprint asserted by cloud_ota.cpp must equal the PEM."""
    pem = (ROOT / "keys" / "ota_public.pem").read_text(encoding="ascii")
    der = base64.b64decode("".join(line for line in pem.splitlines()
                                   if line and not line.startswith("-----")))
    marker = b"\x03\x42\x00"  # BIT STRING, 66 bytes, zero unused bits
    pos = der.rfind(marker)
    assert pos >= 0
    pem_point = der[pos + len(marker):pos + len(marker) + 65]
    assert len(pem_point) == 65 and pem_point[0] == 0x04

    source = (ROOT / "components/cloud_mode/cloud_ota.cpp").read_text(encoding="utf-8")
    start = source.index("CLOUD_OTA_PUBLIC_KEY_HEX")
    block = source[start:source.index(";", start)]
    embedded_hex = "".join(re.findall(r'"([0-9a-fA-F]+)"', block))
    assert len(embedded_hex) == 130
    assert bytes.fromhex(embedded_hex) == pem_point
    assert hashlib.sha256(pem_point).hexdigest() == (
        "d32678d1bc2ed1255f883d01996b2f3c45e80be86679f567b83b4a102a3415d6")
