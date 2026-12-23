"""Environment honesty tests: real device readings first, networked fallback labelled.

The board's temperature/humidity fields (``DeviceState.temperature_c`` /
``humidity_rh``) remain real sensor values or null.  The separate environment
summary may fill a missing field from Open-Meteo *outdoor* weather, but always
labels it "联网·<city>" with location/observation time and never calls it indoor.
"""
from __future__ import annotations

import threading
import time
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from app.models import SystemSetting
from app.services import environment as env
from app.services import render, templates, weather
from app.services.environment import (
    DEFAULT_WEATHER_LOCATION,
    LEGACY_DEFAULT_WEATHER_LOCATION,
    effective_default_location,
    get_environment,
    summarize_environment,
    weather_settings,
)

NOW = datetime(2026, 12, 23, 8, 30, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _clear_weather_cache():
    weather.clear_cache()
    yield
    weather.clear_cache()


class SettingDB:
    def __init__(self, values: dict | None = None):
        self.values = dict(values or {})

    def get(self, model, key=None):
        if model is SystemSetting and key in self.values:
            return SimpleNamespace(value=self.values[key])
        return None

    def scalar(self, *_args, **_kwargs):
        return None

    def scalars(self, *_args, **_kwargs):
        return []


def _weather(**overrides) -> dict:
    payload = {
        "city": "上海", "temperature_c": 23.4, "apparent_c": 24.0, "humidity_rh": 56.2,
        "high": 25.0, "low": 17.0, "condition": "多云", "icon": "cloudy",
        "dress_advice": "薄外套", "precipitation_probability": 20.0, "source": "open-meteo",
        "observed_at": "2026-12-23T08:00:00Z", "updated_at": "2026-12-23T08:30:00Z",
    }
    payload.update(overrides)
    return payload


def _state(temperature_c=None, humidity_rh=None, **overrides):
    values = dict(
        temperature_c=temperature_c, humidity_rh=humidity_rh,
        telemetry_recorded_at=datetime(2026, 12, 23, 8, 20, tzinfo=timezone.utc),
        battery_percent=80, battery_mv=4000, charging=False, power_source="battery",
        wifi_rssi=-55, uptime_s=120, free_heap_bytes=1000, clock_estimated=False,
        error_code=None, last_seen_at=NOW, last_sync_at=NOW, last_sync_ip="192.0.2.1",
        connection_state="online", next_sync_at=None, next_sync_reason=None,
        firmware_version="2.6.1-cloud.1", running_partition="ota_0", ota_slot_bytes=None,
        config_version=1, config_applied_version=1, config_apply_error=None,
        current_plan_id=None, current_asset_id=None,
        current_frame_id=None, current_source=None, last_refresh_at=None,
        last_refresh_ms=None, locked_asset_id=None, lock_mode=None, lock_expires_at=None,
    )
    values.update(overrides)
    return SimpleNamespace(**values)


# --------------------------------------------------------------------------- default location

def test_default_location_is_shanghai():
    loc, migrated = effective_default_location(SettingDB())
    assert loc["name"] == "上海"
    assert loc["latitude"] == pytest.approx(31.2304)
    assert loc["longitude"] == pytest.approx(121.4737)
    assert migrated is False


def test_legacy_stored_shenzhen_is_normalised_to_shanghai():
    loc, migrated = effective_default_location(SettingDB({"default_weather_location": LEGACY_DEFAULT_WEATHER_LOCATION}))
    assert loc["name"] == "上海"
    assert loc["latitude"] == pytest.approx(31.2304)
    assert migrated is True


@pytest.mark.parametrize("stored", [None, LEGACY_DEFAULT_WEATHER_LOCATION, DEFAULT_WEATHER_LOCATION])
def test_seeded_shenzhen_widget_city_resolves_to_shanghai(stored):
    values = {} if stored is None else {"default_weather_location": stored}
    config = {"display": {"widgets": {"weather": {"city": "深圳"}}}}
    ws = weather_settings(SettingDB(values), config)
    assert ws["city"] == "上海"
    assert ws["location"]["latitude"] == pytest.approx(31.2304)
    assert ws["location"]["longitude"] == pytest.approx(121.4737)


def test_explicit_other_widget_city_is_respected():
    config = {"display": {"widgets": {"weather": {"city": "北京"}}}}
    ws = weather_settings(SettingDB(), config)
    assert ws["city"] == "北京"
    assert ws["location"] == {}


def test_explicit_shenzhen_is_respected_when_default_is_a_custom_city():
    beijing = {"name": "北京", "latitude": 39.9042, "longitude": 116.4074, "timezone": "Asia/Shanghai"}
    config = {"display": {"widgets": {"weather": {"city": "深圳"}}}}
    ws = weather_settings(SettingDB({"default_weather_location": beijing}), config)
    assert ws["city"] == "深圳"
    assert ws["location"] == {}


# --------------------------------------------------------------------------- policy

def test_device_readings_win_without_any_network_call(monkeypatch):
    def fail(*_a, **_k):
        raise AssertionError("network must not be used when the device reported both fields")

    monkeypatch.setattr(env, "get_weather", fail)
    out = get_environment(SettingDB(), _state(22.3, 45.2))
    assert out["source"] == "device"
    assert out["source_label"] == "设备"
    assert out["temperature_c"] == pytest.approx(22.3)
    assert out["humidity_rh"] == pytest.approx(45.2)
    assert out["is_fallback"] is False
    assert out["fallback_reason"] is None
    assert out["location"] is None
    assert out["fields"]["temperature_c"]["source"] == "device"
    assert out["fields"]["humidity_rh"]["source_label"] == "设备"


def test_missing_device_uses_shanghai_network_fallback(monkeypatch):
    calls = []

    def fake(city, lat=None, lon=None, **_k):
        calls.append((city, lat, lon))
        return _weather()

    monkeypatch.setattr(env, "get_weather", fake)
    config = {"display": {"widgets": {"weather": {"city": "深圳"}}}}
    out = get_environment(SettingDB(), _state(None, None), config)
    assert calls == [("上海", 31.2304, 121.4737)]
    assert out["source"] == "weather"
    assert out["source_label"] == "联网·上海"
    assert out["is_fallback"] is True
    assert out["fallback_reason"] == "device_missing"
    assert out["temperature_c"] == pytest.approx(23.4)
    assert out["humidity_rh"] == pytest.approx(56.2)
    assert out["location"]["name"] == "上海"
    assert out["observed_at"] == "2026-12-23T08:00:00Z"
    for key in ("temperature_c", "humidity_rh"):
        assert out["fields"][key]["source"] == "weather"
        assert out["fields"][key]["source_label"] == "联网·上海"


def test_partial_device_fills_only_the_missing_field(monkeypatch):
    monkeypatch.setattr(env, "get_weather", lambda *_a, **_k: _weather())
    out = get_environment(SettingDB(), _state(24.0, None))
    assert out["source"] == "mixed"
    assert out["is_fallback"] is True
    assert out["temperature_c"] == 24.0
    assert out["humidity_rh"] == pytest.approx(56.2)
    assert out["fields"]["temperature_c"]["source"] == "device"
    assert out["fields"]["temperature_c"]["source_label"] == "设备"
    assert out["fields"]["humidity_rh"]["source"] == "weather"
    assert out["fields"]["humidity_rh"]["source_label"] == "联网·上海"
    assert out["fallback_reason"] == "device_partial"


def test_no_network_returns_unavailable_and_never_fabricates(monkeypatch):
    monkeypatch.setattr(env, "get_weather", lambda *_a, **_k: None)
    out = get_environment(SettingDB(), _state())
    assert out["source"] == "unavailable"
    assert out["source_label"] == "不可用"
    assert out["temperature_c"] is None and out["humidity_rh"] is None
    assert out["fields"] == {}
    assert out["is_fallback"] is False
    assert out["fallback_reason"] == "weather_unavailable"


def test_weather_disabled_does_not_call_network(monkeypatch):
    def fail(*_a, **_k):
        raise AssertionError("disabled weather must not be fetched")

    monkeypatch.setattr(env, "get_weather", fail)
    out = get_environment(SettingDB({"weather_enabled": False}), _state())
    assert out["source"] == "unavailable"
    assert out["fallback_reason"] == "weather_disabled"


def test_fetch_weather_false_is_not_requested(monkeypatch):
    monkeypatch.setattr(env, "get_weather", lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("no fetch")))
    out = get_environment(SettingDB(), _state(), fetch_weather=False)
    assert out["source"] == "unavailable"
    assert out["fallback_reason"] == "weather_not_requested"


def test_invalid_weather_values_are_rejected(monkeypatch):
    bad = _weather(temperature_c=float("nan"), humidity_rh=120.0)
    monkeypatch.setattr(env, "get_weather", lambda *_a, **_k: bad)
    out = get_environment(SettingDB(), _state())
    assert out["source"] == "unavailable"
    assert out["temperature_c"] is None and out["humidity_rh"] is None


def test_invalid_device_values_are_treated_as_missing():
    bad_state = _state(float("nan"), 140.0)
    summary = summarize_environment(
        bad_state, weather=_weather(), weather_settings=weather_settings(SettingDB()), weather_attempted=True,
    )
    assert summary["source"] == "weather"
    assert summary["temperature_c"] == pytest.approx(23.4)
    assert summary["humidity_rh"] == pytest.approx(56.2)


# --------------------------------------------------------------------------- templates

def test_indoor_string_labels_network_not_indoor(monkeypatch):
    monkeypatch.setattr(env, "get_weather", lambda *_a, **_k: _weather())
    out = get_environment(SettingDB(), _state())
    text = templates._indoor_str({"indoor": out, "environment": out})
    assert text == "联网·上海 23.4°C · 湿度 56%"
    assert "室内" not in text


def test_indoor_string_labels_device_readings():
    out = summarize_environment(_state(22.3, 45.2), weather=_weather())
    text = templates._indoor_str({"indoor": out, "environment": out})
    assert text == "设备 22.3°C · 湿度 45%"
    assert "室内" not in text


def test_indoor_string_mixed_sources_labels_each_field(monkeypatch):
    monkeypatch.setattr(env, "get_weather", lambda *_a, **_k: _weather())
    out = get_environment(SettingDB(), _state(24.0, None))
    text = templates._indoor_str({"indoor": out, "environment": out})
    assert "设备 24.0°C" in text
    assert "联网·上海 湿度 56%" in text
    assert "室内" not in text


def test_unavailable_environment_produces_no_line(monkeypatch):
    monkeypatch.setattr(env, "get_weather", lambda *_a, **_k: None)
    out = get_environment(SettingDB(), _state())
    assert templates._indoor_str({"indoor": out, "environment": out}) == ""
    assert templates._indoor_str({"environment": out}) == ""


def test_weather_fields_include_humidity_from_online_payload():
    ctx = {"weather": _weather(), "weather_city": "上海"}
    wf = templates._weather_fields(ctx)
    assert wf["humidity"] == pytest.approx(56.2)
    assert templates._humidity_text(wf) == "湿度 56%"
    assert templates._humidity_text({}) == ""


def test_build_context_integrates_labelled_fallback_and_legacy_widget(monkeypatch):
    monkeypatch.setattr(render, "get_weather", lambda city, lat=None, lon=None, **_k: _weather())
    db = SettingDB({"default_weather_location": LEGACY_DEFAULT_WEATHER_LOCATION})
    config = {"display": {"widgets": {"weather": {"city": "深圳"}}}}
    ctx = render.build_context(
        db, None, owner_user_id="u1", config=config, now_utc=NOW, fetch_weather=True, device_state=None,
    )
    assert ctx["weather_city"] == "上海"
    assert ctx["weather"]["humidity_rh"] == pytest.approx(56.2)
    assert ctx["indoor"]["source"] == "weather"
    assert ctx["environment"]["source_label"] == "联网·上海"
    assert templates._indoor_str(ctx) == "联网·上海 23.4°C · 湿度 56%"
    assert "室内" not in templates._indoor_str(ctx)


def test_build_context_respects_disabled_indoor_widget(monkeypatch):
    def fail(*_a, **_k):
        raise AssertionError("neither indoor nor weather widget is enabled")

    monkeypatch.setattr(render, "get_weather", fail)
    config = {"display": {"widgets": {"weather": {"enabled": False}, "indoor": {"enabled": False}}}}
    ctx = render.build_context(
        SettingDB(), None, owner_user_id="u1", config=config, now_utc=NOW, fetch_weather=True, device_state=None,
    )
    assert ctx["indoor"] is None
    assert ctx["environment"] is None


def test_build_context_partial_device_uses_labelled_weather(monkeypatch):
    monkeypatch.setattr(render, "get_weather", lambda *_a, **_k: _weather())
    ctx = render.build_context(
        SettingDB(), None, owner_user_id="u1", config={}, now_utc=NOW, fetch_weather=True,
        device_state=_state(24.0, None),
    )
    assert ctx["indoor"]["source"] == "mixed"
    text = templates._indoor_str(ctx)
    assert "设备 24.0°C" in text and "联网·上海 湿度 56%" in text


def test_weather_dress_template_draws_humidity_and_network_label(monkeypatch):
    monkeypatch.setattr(render, "get_weather", lambda *_a, **_k: _weather())
    ctx = render.build_context(SettingDB(), None, owner_user_id="u1", config={}, now_utc=NOW, fetch_weather=True)
    captured: list[str] = []
    original = templates.CrispCanvas.text

    def spy(self, xy, text, *args, **kwargs):
        captured.append(str(text))
        return original(self, xy, text, *args, **kwargs)

    monkeypatch.setattr(templates.CrispCanvas, "text", spy)
    from PIL import Image
    photo = Image.new("RGB", (64, 48), (80, 120, 160))
    templates.compose_template("weather_dress_v1", photo, ctx, {}, [], size=(800, 480))
    joined = "\n".join(captured)
    assert "湿度 56%" in joined
    assert "联网·上海 23.4°C · 湿度 56%" in joined
    assert "室内" not in joined


# --------------------------------------------------------------------------- device state API wiring

def test_state_api_adds_environment_only_on_state_endpoint(monkeypatch):
    from app.routers import devices as devices_router

    monkeypatch.setattr(devices_router, "get_environment", lambda db, state, config: {"source": "stub"})
    db = SettingDB()
    device = SimpleNamespace(id="dev-1", owner_user_id="owner-1", firmware_version=None, model="M", name="N")
    out = devices_router._device_state_dict(db, device, _state(), None, include_environment=True)
    assert out["environment"] == {"source": "stub"}
    # Legacy device fields stay untouched real telemetry values (or null).
    assert out["temperature_c"] is None and out["humidity_rh"] is None

    def fail(*_a, **_k):
        raise AssertionError("list/detail state must not pay for an environment network call")

    monkeypatch.setattr(devices_router, "get_environment", fail)
    plain = devices_router._device_state_dict(db, device, _state(), None)
    assert "environment" not in plain


# --------------------------------------------------------------------------- weather module

def _raw_weather(**overrides):
    current = {
        "time": "2026-12-23T16:30", "temperature_2m": 23.4, "apparent_temperature": 24.0,
        "relative_humidity_2m": 56.2, "weather_code": 2, "is_day": 1,
    }
    current.update(overrides.pop("current", {}))
    payload = {
        "current": current,
        "daily": {"temperature_2m_max": [25.0], "temperature_2m_min": [17.0], "precipitation_probability_max": [20]},
        "utc_offset_seconds": 28800,
    }
    payload.update(overrides)
    return payload


def test_weather_parse_exposes_humidity_and_observation_time():
    parsed = weather._parse_weather(_raw_weather(), "上海", "上海")
    assert parsed is not None
    assert parsed["humidity_rh"] == pytest.approx(56.2)
    assert parsed["temperature_c"] == pytest.approx(23.4)
    assert parsed["observed_at"] == "2026-12-23T08:30:00Z"
    assert parsed["source"] == "open-meteo"
    assert parsed["updated_at"].endswith("Z")
    assert parsed["city"] == "上海"


def test_weather_parse_missing_or_invalid_humidity_is_null_not_guessed():
    no_hum = _raw_weather(current={"relative_humidity_2m": None})
    assert weather._parse_weather(no_hum, "上海", "上海")["humidity_rh"] is None
    for bad in (120, -1, float("nan"), "n/a", True):
        payload = _raw_weather(current={"relative_humidity_2m": bad})
        assert weather._parse_weather(payload, "上海", "上海")["humidity_rh"] is None
    invalid_temp = _raw_weather(current={"temperature_2m": float("nan")})
    assert weather._parse_weather(invalid_temp, "上海", "上海") is None
    assert weather._parse_weather({}, "上海", "上海") is None


def test_weather_requests_humidity_field_and_caches(monkeypatch):
    calls = []

    def fake_request(url, params, timeout):
        calls.append((url, dict(params), timeout))
        return _raw_weather()

    monkeypatch.setattr(weather, "_request_json", fake_request)
    a = weather.get_weather("上海", 31.2304, 121.4737, timeout=0.5)
    b = weather.get_weather("上海", 31.2304, 121.4737, timeout=0.5)
    assert a is not None and b == a
    assert len(calls) == 1
    assert "relative_humidity_2m" in calls[0][1]["current"]
    assert a["humidity_rh"] == pytest.approx(56.2)
    assert a["observed_at"].endswith("Z")


def test_weather_failure_is_negative_cached(monkeypatch):
    calls = []

    def fail(*_a, **_k):
        calls.append(1)
        raise TimeoutError("offline")

    monkeypatch.setattr(weather, "_fetch_weather", fail)
    assert weather.get_weather("上海", 31.2304, 121.4737) is None
    assert weather.get_weather("上海", 31.2304, 121.4737) is None
    assert len(calls) == 1  # negative cache: an offline render is not blocked again


def test_weather_concurrent_same_city_fetches_once(monkeypatch):
    calls = []
    started = threading.Event()

    def slow_fetch(city, lat, lon, timeout):
        calls.append(city)
        started.set()
        time.sleep(0.15)
        return _weather()

    monkeypatch.setattr(weather, "_fetch_weather", slow_fetch)
    results: list = []

    def worker():
        results.append(weather.get_weather("上海", 31.2304, 121.4737))

    threads = [threading.Thread(target=worker) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5)
    assert started.is_set()
    assert len(calls) == 1
    assert len(results) == 4 and all(r is not None for r in results)
