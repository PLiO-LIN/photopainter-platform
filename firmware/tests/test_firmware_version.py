"""Release identity regression: every tracked firmware version source agrees.

The image's compiled identity comes from CONFIG_CLOUD_FIRMWARE_VERSION /
CONFIG_CLOUD_FIRMWARE_BUILD (Kconfig -> sdkconfig.defaults -> the local,
untracked firmware/sdkconfig).  cloud_config.h only falls back to its literals
when those CONFIG symbols are undefined.  If the three tracked sources drift, a
clean build silently reports the previous release and the OTA platform treats
the candidate as old/duplicate.  These checks are pure text parsing and need no
ESP-IDF toolchain or device.
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
EXPECTED_VERSION = "2.6.1-cloud.8"
EXPECTED_BUILD = "20270102.1"
PREVIOUS_VERSION = "2.6.1-cloud.7"
PREVIOUS_BUILD = "20261226.5"


def _text(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


def _kconfig_default(source: str, symbol: str) -> str:
    block = re.search(
        rf"^\s*config\s+{symbol}\s*$(.*?)(?=^\s*(?:config|menu|endmenu|choice|endchoice)\b|\Z)",
        source,
        re.M | re.S,
    )
    assert block is not None, f"Kconfig block for {symbol} not found"
    default = re.search(r'^\s*default\s+"([^"]+)"\s*$', block.group(1), re.M)
    assert default is not None, f"Kconfig default for {symbol} not found"
    return default.group(1)


def _sdkconfig_value(source: str, symbol: str) -> str:
    values = re.findall(rf'^CONFIG_{symbol}="([^"]*)"\s*$', source, re.M)
    assert len(values) == 1, f"expected exactly one CONFIG_{symbol}, got {values}"
    return values[0]


def _header_fallback(source: str, macro: str, config_macro: str) -> str:
    pattern = (
        rf"#ifdef\s+{config_macro}\s*\n"
        rf"#define\s+{macro}\s+{config_macro}\s*\n"
        rf"#else\s*\n"
        rf'#define\s+{macro}\s+"([^"]+)"\s*\n'
        rf"#endif"
    )
    match = re.search(pattern, source)
    assert match is not None, f"{macro} fallback for {config_macro} not found"
    return match.group(1)


def _tracked_sources() -> dict[str, tuple[str, str]]:
    kconfig = _text("components/cloud_mode/Kconfig")
    defaults = _text("sdkconfig.defaults")
    header = _text("components/cloud_mode/include/cloud_config.h")
    return {
        "Kconfig": (
            _kconfig_default(kconfig, "CLOUD_FIRMWARE_VERSION"),
            _kconfig_default(kconfig, "CLOUD_FIRMWARE_BUILD"),
        ),
        "sdkconfig.defaults": (
            _sdkconfig_value(defaults, "CLOUD_FIRMWARE_VERSION"),
            _sdkconfig_value(defaults, "CLOUD_FIRMWARE_BUILD"),
        ),
        "cloud_config.h fallback": (
            _header_fallback(header, "CLOUD_FW_VERSION", "CONFIG_CLOUD_FIRMWARE_VERSION"),
            _header_fallback(header, "CLOUD_FW_BUILD", "CONFIG_CLOUD_FIRMWARE_BUILD"),
        ),
    }


def test_tracked_version_sources_agree_on_candidate_identity():
    sources = _tracked_sources()
    assert sources == {
        name: (EXPECTED_VERSION, EXPECTED_BUILD) for name in sources
    }, sources
    assert len(set(sources.values())) == 1


def test_previous_cloud7_identity_is_not_a_default_anywhere():
    kconfig = _text("components/cloud_mode/Kconfig")
    defaults = _text("sdkconfig.defaults")
    header = _text("components/cloud_mode/include/cloud_config.h")
    for name, (version, build) in _tracked_sources().items():
        assert version != PREVIOUS_VERSION, f"{name} still defaults to cloud.7"
        assert build != PREVIOUS_BUILD, f"{name} still defaults to the old build"
    # Only active assignments matter: historical comments may keep old values.
    assert not re.search(r'^\s*default\s+"2\.6\.1-cloud\.7"', kconfig, re.M)
    assert not re.search(r'^\s*default\s+"20261226\.5"', kconfig, re.M)
    assert not re.search(r'^CONFIG_CLOUD_FIRMWARE_VERSION="2\.6\.1-cloud\.7"', defaults, re.M)
    assert not re.search(r'^CONFIG_CLOUD_FIRMWARE_BUILD="20261226\.5"', defaults, re.M)
    assert not re.search(r'^#define\s+CLOUD_FW_VERSION\s+"2\.6\.1-cloud\.7"', header, re.M)
    assert not re.search(r'^#define\s+CLOUD_FW_BUILD\s+"20261226\.5"', header, re.M)


def test_candidate_build_is_strictly_newer_than_cloud7():
    current = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)-cloud\.(\d+)", EXPECTED_VERSION)
    previous = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)-cloud\.(\d+)", PREVIOUS_VERSION)
    assert current is not None and previous is not None
    assert tuple(map(int, current.groups())) > tuple(map(int, previous.groups()))
    assert re.fullmatch(r"\d{8}\.\d+", EXPECTED_BUILD)
    # The default OTA version must still be accepted by the device-side
    # compare_versions() grammar: numeric major.minor.patch plus -cloud.N.
    assert re.fullmatch(r"\d+\.\d+\.\d+-cloud\.\d+", EXPECTED_VERSION)


def test_local_sdkconfig_uses_candidate_identity_when_present():
    """firmware/sdkconfig is untracked but is what idf.py actually compiles.

    A clean checkout has no local sdkconfig (it is generated from the tracked
    defaults and should then match); on this release machine the pre-existing
    file must be bumped too, otherwise the image keeps the old identity.
    """
    local = ROOT / "sdkconfig"
    if not local.exists():
        pytest.skip("local firmware/sdkconfig not present (clean checkout)")
    source = local.read_text(encoding="utf-8")
    assert _sdkconfig_value(source, "CLOUD_FIRMWARE_VERSION") == EXPECTED_VERSION
    assert _sdkconfig_value(source, "CLOUD_FIRMWARE_BUILD") == EXPECTED_BUILD
