"""Build and load the native C core used by host tests.

Requires a host C compiler. The project's build script uses Zig (`zig cc`)
because it needs no system-wide install; set ZIG or put zig on PATH.
"""
from __future__ import annotations

import ctypes
import hashlib
import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUILD_DIR = Path(__file__).resolve().parent / ".build"
SOURCES = [ROOT / "components/cloud_core/e6r1.c", ROOT / "components/cloud_core/cloud_util.c"]
INCLUDE = ROOT / "components/cloud_core/include"


def _compiler() -> str:
    zig = os.environ.get("ZIG") or shutil.which("zig")
    if not zig:
        raise RuntimeError(
            "No host compiler configured. Install Zig and set ZIG (or add zig to PATH), "
            "then run: python -m pytest firmware/tests -q"
        )
    return zig


def ensure_library() -> Path:
    BUILD_DIR.mkdir(parents=True, exist_ok=True)
    out = BUILD_DIR / ("cloud_core.dll" if os.name == "nt" else "libcloud_core.so")
    digest = hashlib.sha256()
    for src in [*SOURCES, INCLUDE / "e6r1.h", INCLUDE / "cloud_util.h"]:
        digest.update(src.read_bytes())
    stamp = BUILD_DIR / "source.sha256"
    if out.exists() and stamp.exists() and stamp.read_text().strip() == digest.hexdigest():
        return out
    cmd = [
        _compiler(), "cc", "-shared", "-O2", "-std=c11", "-Wall", "-Wextra",
        "-I", str(INCLUDE), *(str(s) for s in SOURCES), "-o", str(out),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"host library compile failed ({proc.returncode}):\n{proc.stdout}\n{proc.stderr}")
    if proc.stderr.strip():
        # Zig emits harmless linker notes on some platforms; keep them visible in test logs only.
        print(proc.stderr.strip())
    stamp.write_text(digest.hexdigest())
    return out


class CloudCore:
    def __init__(self) -> None:
        lib_path = ensure_library()
        self.lib = ctypes.CDLL(str(lib_path))
        self._bind()

    def _bind(self) -> None:
        lib = self.lib
        lib.e6r1_crc32.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
        lib.e6r1_crc32.restype = ctypes.c_uint32
        lib.e6r1_validate.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
        lib.e6r1_validate.restype = ctypes.c_int
        lib.e6r1_parse_header.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p]
        lib.e6r1_parse_header.restype = ctypes.c_int
        lib.e6r1_build_frame.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint16,
                                         ctypes.c_void_p, ctypes.c_size_t]
        lib.e6r1_build_frame.restype = ctypes.c_int
        lib.e6r1_error_name.argtypes = [ctypes.c_int]
        lib.e6r1_error_name.restype = ctypes.c_char_p
        lib.e6r1_color_allowed.argtypes = [ctypes.c_uint8]
        lib.e6r1_color_allowed.restype = ctypes.c_bool

        lib.cloud_sha256_hex_valid.argtypes = [ctypes.c_char_p]
        lib.cloud_sha256_hex_valid.restype = ctypes.c_bool
        lib.cloud_hex_to_bytes.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t]
        lib.cloud_hex_to_bytes.restype = ctypes.c_bool
        lib.cloud_bytes_to_hex.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t]
        lib.cloud_bytes_to_hex.restype = None
        lib.cloud_b64url_decode.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_void_p,
                                            ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
        lib.cloud_b64url_decode.restype = ctypes.c_bool
        lib.cloud_b64url_encode.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p,
                                            ctypes.c_size_t]
        lib.cloud_b64url_encode.restype = ctypes.c_size_t
        lib.cloud_https_url_valid.argtypes = [ctypes.c_char_p, ctypes.c_bool]
        lib.cloud_https_url_valid.restype = ctypes.c_bool
        lib.cloud_normalize_base_url.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t]
        lib.cloud_normalize_base_url.restype = ctypes.c_bool
        lib.cloud_semver_valid.argtypes = [ctypes.c_char_p]
        lib.cloud_semver_valid.restype = ctypes.c_bool
        lib.cloud_semver_compare.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        lib.cloud_semver_compare.restype = ctypes.c_int
        lib.cloud_ota_version_decision.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_bool]
        lib.cloud_ota_version_decision.restype = ctypes.c_int
        lib.cloud_ecdsa_der_to_raw.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p]
        lib.cloud_ecdsa_der_to_raw.restype = ctypes.c_bool
        lib.cloud_iso8601_to_epoch.argtypes = [ctypes.c_char_p, ctypes.POINTER(ctypes.c_int64)]
        lib.cloud_iso8601_to_epoch.restype = ctypes.c_bool
        lib.cloud_epoch_to_iso8601.argtypes = [ctypes.c_int64, ctypes.c_void_p, ctypes.c_size_t]
        lib.cloud_epoch_to_iso8601.restype = ctypes.c_bool
        lib.cloud_frame_id_valid.argtypes = [ctypes.c_char_p]
        lib.cloud_frame_id_valid.restype = ctypes.c_bool

    def validate(self, frame: bytes) -> int:
        buf = ctypes.create_string_buffer(frame, len(frame))
        return int(self.lib.e6r1_validate(buf, len(frame)))

    def parse_header(self, frame: bytes, length: int | None = None) -> tuple[int, bytes]:
        n = len(frame) if length is None else length
        buf = ctypes.create_string_buffer(frame, max(1, len(frame)))
        out = ctypes.create_string_buffer(24)
        rc = int(self.lib.e6r1_parse_header(buf, n, out))
        return rc, out.raw

    def build_frame(self, payload: bytes, flags: int = 1) -> tuple[int, bytes]:
        pin = ctypes.create_string_buffer(payload, len(payload))
        out = ctypes.create_string_buffer(192032)
        rc = int(self.lib.e6r1_build_frame(pin, len(payload), flags, out, len(out)))
        return rc, out.raw

    def error_name(self, code: int) -> str:
        return self.lib.e6r1_error_name(code).decode()
