"""Host tests for the pure-C URL/version/time/base64 helpers used by Cloud mode."""
from __future__ import annotations

import base64
import ctypes
import datetime as dt
import os

import pytest

from hostlib import CloudCore


@pytest.fixture(scope="module")
def core():
    return CloudCore()


def _ptr_bytes(data: bytes):
    return ctypes.create_string_buffer(data, len(data))


def test_sha256_and_hex(core):
    good = "ab" * 32
    assert core.lib.cloud_sha256_hex_valid(good.encode()) is True
    assert core.lib.cloud_sha256_hex_valid(("AB" * 32).encode()) is True
    assert core.lib.cloud_sha256_hex_valid(("a" * 63).encode()) is False
    assert core.lib.cloud_sha256_hex_valid(("g" * 64).encode()) is False
    assert core.lib.cloud_sha256_hex_valid(None) is False
    out = (ctypes.c_ubyte * 4)()
    assert core.lib.cloud_hex_to_bytes(b"00ff10ab", out, 4) is True
    assert bytes(out) == b"\x00\xff\x10\xab"
    assert core.lib.cloud_hex_to_bytes(b"00ff1", out, 4) is False
    assert core.lib.cloud_hex_to_bytes(b"00ff1z", out, 4) is False
    buf = ctypes.create_string_buffer(9)
    core.lib.cloud_bytes_to_hex(out, 4, buf, 9)
    assert buf.value == b"00ff10ab"
    tiny = ctypes.create_string_buffer(4)
    core.lib.cloud_bytes_to_hex(out, 4, tiny, 4)
    assert tiny.value == b""


@pytest.mark.parametrize("raw", [b"", b"f", b"fo", b"foo", b"hello world", b"\x00\xff\x10\x80", os.urandom(65)])
def test_b64url_roundtrip(core, raw):
    enc = ctypes.create_string_buffer(256)
    n = core.lib.cloud_b64url_encode(_ptr_bytes(raw), len(raw), enc, 256)
    expected = base64.urlsafe_b64encode(raw).rstrip(b"=").decode()
    assert n == len(expected)
    assert enc.value.decode() == expected
    out = (ctypes.c_ubyte * 128)()
    out_len = ctypes.c_size_t(999)
    assert core.lib.cloud_b64url_decode(enc.value, len(expected), out, 128, ctypes.byref(out_len)) is True
    assert out_len.value == len(raw)
    assert bytes(out[: out_len.value]) == raw


def test_b64url_rejects_bad_input(core):
    out = (ctypes.c_ubyte * 128)()
    out_len = ctypes.c_size_t(0)
    for bad in (b"A", b"AAAAA", b"AB==", b"a+b/", b"!!!!"):
        assert core.lib.cloud_b64url_decode(bad, len(bad), out, 128, ctypes.byref(out_len)) is False
    # Non-zero unused trailing bits are not canonical.
    assert core.lib.cloud_b64url_decode(b"AA", 2, out, 128, ctypes.byref(out_len)) is True
    assert core.lib.cloud_b64url_decode(b"AB", 2, out, 128, ctypes.byref(out_len)) is False
    assert core.lib.cloud_b64url_decode(b"AC", 2, out, 128, ctypes.byref(out_len)) is False
    small = (ctypes.c_ubyte * 1)()
    assert core.lib.cloud_b64url_decode(b"AAAA", 4, small, 1, ctypes.byref(out_len)) is False


def _url_ok(core, url):
    return bool(core.lib.cloud_https_url_valid(url.encode(), False))


@pytest.mark.parametrize("url", [
    "https://photos.example.com/ink",
    "https://photos.example.com:8443/ink",
    "https://192.0.2.10/ink",
    "https://[2001:db8::1]/ink",
    "https://[2001:db8::1]:8443/api/v1",
    "https://example.com",
    "https://example.com/",
])
def test_valid_https_base_urls(core, url):
    assert _url_ok(core, url)


@pytest.mark.parametrize("url", [
    "http://photos.example.com/ink",
    "https://",
    "https:///ink",
    "https://user:pass@example.com/ink",
    "https://example.com/ink?x=1",
    "https://example.com/ink#frag",
    "https://example.com:0/ink",
    "https://example.com:99999/ink",
    "https://example.com:abc/ink",
    "https://example.com/a b",
    "https://example.com/a\r\nX: y",
    "https://2001:db8::1/ink",
    "ftp://example.com/ink",
    "photos.example.com/ink",
    "https://example.com\\evil",
])
def test_invalid_https_base_urls(core, url):
    assert not _url_ok(core, url)


def test_signed_media_url_query_allowed_only_when_requested(core):
    url = "https://cdn.example.com/frames/f1.e6r1?X-Amz-Signature=abc123&X-Amz-Expires=300"
    assert core.lib.cloud_https_url_valid(url.encode(), True) is True
    assert core.lib.cloud_https_url_valid(url.encode(), False) is False
    assert core.lib.cloud_https_url_valid(b"https://cdn.example.com/f?x=1#frag", True) is False
    assert core.lib.cloud_https_url_valid(b"http://cdn.example.com/f?x=1", True) is False


def test_normalize_base_url(core):
    out = ctypes.create_string_buffer(512)
    assert core.lib.cloud_normalize_base_url(b"https://example.com/ink///", out, 512) is True
    assert out.value == b"https://example.com/ink"
    assert core.lib.cloud_normalize_base_url(b"https://example.com/", out, 512) is True
    assert out.value == b"https://example.com"
    assert core.lib.cloud_normalize_base_url(b"https://example.com/ink?x=1", out, 512) is False
    assert core.lib.cloud_normalize_base_url(b"http://example.com/ink", out, 512) is False
    short = ctypes.create_string_buffer(8)
    assert core.lib.cloud_normalize_base_url(b"https://example.com/ink", short, 8) is False
    assert short.value == b""


@pytest.mark.parametrize("a,b,expected", [
    ("2.6.0", "2.6.0", 0),
    ("2.6.0-cloud.1", "2.6.0-cloud.1", 0),
    ("2.6.0-cloud.2", "2.6.0-cloud.1", 1),
    ("2.6.0", "2.6.0-cloud.9", 1),
    ("2.6.0-cloud.10", "2.6.0-cloud.2", 1),
    ("2.10.0", "2.9.9", 1),
    ("1.99.99", "2.0.0", -1),
    ("2.6.0+build1", "2.6.0+build2", 0),
    ("2.6.0-cloud.alpha", "2.6.0-cloud.beta", -1),
    ("2.6.0-cloud.alpha", "2.6.0-cloud.1", 1),
])
def test_semver_compare(core, a, b, expected):
    got = core.lib.cloud_semver_compare(a.encode(), b.encode())
    assert (got > 0) - (got < 0) == expected
    assert core.lib.cloud_semver_valid(a.encode()) is True


@pytest.mark.parametrize("bad", ["", "2", "2.6", "2.6.0-", "2.6.0+", "2.6.0.1", "v2.6.0", "2.6.x", "2..0", "2.6.0-a..b"])
def test_semver_rejects_malformed(core, bad):
    assert core.lib.cloud_semver_valid(bad.encode()) is False


def test_ota_version_decision(core):
    d = core.lib.cloud_ota_version_decision
    assert d(b"2.5.0", b"2.6.0", False) == 0
    assert d(b"2.5.0", b"2.5.0", False) == -3
    assert d(b"2.5.0", b"2.5.0", True) == 0
    assert d(b"2.6.0", b"2.5.9", True) == -2
    assert d(b"2.6.0", b"2.6.0-cloud.1", False) == -2
    assert d(b"2.6.0", b"2.6.0-cloud.1", True) == -2
    assert d(b"garbage", b"2.6.0", True) == -1
    assert d(b"2.6.0", b"garbage", True) == -1


def test_iso8601_epoch_roundtrip(core):
    epoch_out = ctypes.c_int64()
    cases = {
        "1970-01-01T00:00:00Z": 0,
        "2026-12-22T00:00:00Z": 1797897600,
        "2024-02-29T23:59:59Z": 1709251199,
        "2000-01-01T00:00:00Z": 946684800,
        "2026-12-22T08:00:00+08:00": 1797897600,
        "2026-12-21T19:00:00-05:00": 1797897600,
        "2026-12-22T00:00:00.123456Z": 1797897600,
    }
    for text, expected in cases.items():
        assert core.lib.cloud_iso8601_to_epoch(text.encode(), ctypes.byref(epoch_out)) is True, text
        assert epoch_out.value == expected, text
    for bad in ["", "2026-12-22T00:00:00", "2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z",
                "2026-12-22 00:00:00Z", "2026-12-22T24:00:00Z", "not-a-date", "2026-12-22T00:00:00.Z"]:
        assert core.lib.cloud_iso8601_to_epoch(bad.encode(), ctypes.byref(epoch_out)) is False, bad
    out = ctypes.create_string_buffer(32)
    for epoch, text in [(0, "1970-01-01T00:00:00Z"), (1797897600, "2026-12-22T00:00:00Z"),
                        (1709251199, "2024-02-29T23:59:59Z"), (-1, None)]:
        ok = core.lib.cloud_epoch_to_iso8601(epoch, out, 32)
        if text is None:
            assert ok is False
        else:
            assert ok is True and out.value.decode() == text
    small = ctypes.create_string_buffer(20)
    assert core.lib.cloud_epoch_to_iso8601(0, small, 20) is False


@pytest.mark.parametrize("fid,ok", [
    ("frm_ABC-123.e6", True), ("a", True), ("..", False), (".hidden", False), ("", False),
    ("a/b", False), ("a\\b", False), ("a b", False), ("x" * 63, True), ("x" * 64, False),
    ("frame\n", False),
])
def test_frame_id_safety(core, fid, ok):
    assert bool(core.lib.cloud_frame_id_valid(fid.encode())) is ok


# Disposable fixture signatures (test-only throwaway key, never a release key).
# Each tuple is (DER from ECDSA P-256/SHA-256, expected fixed 64-byte r||s).
_ECDSA_FIXTURES = [
    ("30440220194b2a1e3bd6bc7cfa9dc0c2ab1f62f67affc3a006923f93ba56f1a44222a4020220443641e01ed962d47702180e5a8d6a13e12b25c43cb32451d5214362d14eb23e",
     "194b2a1e3bd6bc7cfa9dc0c2ab1f62f67affc3a006923f93ba56f1a44222a402443641e01ed962d47702180e5a8d6a13e12b25c43cb32451d5214362d14eb23e"),
    ("304502210082715c14b989b39dfabe07f01fc09e9dd90b307f3e750a5d090ef859c66a86e4022065f54540fc0822f27576b74c4c33ac8a50a8485d050f9ae55a13592f5b518d18",
     "82715c14b989b39dfabe07f01fc09e9dd90b307f3e750a5d090ef859c66a86e465f54540fc0822f27576b74c4c33ac8a50a8485d050f9ae55a13592f5b518d18"),
    ("3044022079ae25eb554552a8b4b773e3b2d4c75bdcb86253bfb658783f9f1b0291edeb1602200a55407d2d44fefd8a06bb9e0dbda69fce85abe3b432d17769bf23973efbe8db",
     "79ae25eb554552a8b4b773e3b2d4c75bdcb86253bfb658783f9f1b0291edeb160a55407d2d44fefd8a06bb9e0dbda69fce85abe3b432d17769bf23973efbe8db"),
]


def _der_to_raw(core, der: bytes):
    out = (ctypes.c_ubyte * 64)()
    ok = bool(core.lib.cloud_ecdsa_der_to_raw(_ptr_bytes(der), len(der), out))
    return ok, bytes(out)


@pytest.mark.parametrize("der_hex,raw_hex", _ECDSA_FIXTURES)
def test_ecdsa_der_to_raw_matches_backend_signature_format(core, der_hex, raw_hex):
    # The backend signs with cryptography's ec.ECDSA(SHA256), which emits DER.
    # PSA's psa_verify_hash expects r||s of exactly 32+32 bytes.
    ok, raw = _der_to_raw(core, bytes.fromhex(der_hex))
    assert ok is True
    assert raw == bytes.fromhex(raw_hex)
    assert len(raw) == 64


def test_ecdsa_der_to_raw_rejects_noncanonical_or_invalid(core):
    der = bytes.fromhex(_ECDSA_FIXTURES[0][0])
    # Trailing data, truncated input, wrong outer tag.
    assert _der_to_raw(core, der + b"\x00")[0] is False
    assert _der_to_raw(core, der[:-1])[0] is False
    assert _der_to_raw(core, b"\x31" + der[1:])[0] is False
    # Negative INTEGER: clear the leading 0x00 pad on a high-bit scalar.
    hi = bytes.fromhex(_ECDSA_FIXTURES[1][0])
    neg = b"\x30\x44\x02\x20" + hi[5:]  # drop 0x00 pad, lengths otherwise consistent
    assert _der_to_raw(core, neg)[0] is False
    # Redundant leading zero on a positive INTEGER with a low top bit.
    r_body = der[4:4 + 32]
    s_part = der[4 + 32:]
    redundant = bytes([0x30, 0x45, 0x02, 0x21, 0x00]) + r_body + s_part
    assert _der_to_raw(core, redundant)[0] is False
    # r = 0, s = 1 is structurally DER but not a valid nonzero ECDSA pair.
    assert _der_to_raw(core, bytes.fromhex("3006020100020101"))[0] is False
    # Long-form length is not canonical DER for this small SEQUENCE.
    assert _der_to_raw(core, b"\x30\x81" + der[1:])[0] is False
    # Oversized scalar (33 significant bytes).
    big = bytes([0x30, 0x47, 0x02, 0x21, 0x01]) + b"\x11" * 32 + bytes([0x02, 0x01, 0x01])
    assert _der_to_raw(core, big)[0] is False
