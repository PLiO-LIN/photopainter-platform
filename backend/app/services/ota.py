"""Authoritative PhotoPainter ES256 OTA: canonical manifest, signature and verification."""
from __future__ import annotations

import base64
import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

from ..config import settings

OTA_FORMAT = "photopainter-ota-v1"
HARDWARE_MODEL = "esp32s3-photopainter-e6"
PARTITIONS = {"ota_0", "ota_1"}
MANIFEST_KEYS = (
    "format", "version", "hardware_model", "partition", "size", "sha256",
    "min_battery_percent", "require_charging", "force",
)


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(text: str) -> bytes:
    pad = "=" * ((4 - len(text) % 4) % 4)
    return base64.urlsafe_b64decode(text + pad)


def canonical_bytes(manifest: dict) -> bytes:
    return json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def semver_tuple(version: str) -> tuple[int, int, int]:
    m = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?", (version or "").strip())
    if not m:
        raise ValueError("version must be semantic like 2.6.0")
    return int(m.group(1)), int(m.group(2)), int(m.group(3))


def compare_versions(a: str, b: str) -> int:
    """Semantic ordering including prerelease identifiers (2.6.0-cloud.10 > ...-cloud.2).

    Release > prerelease; numeric identifiers compare numerically and sort before
    alphanumeric ones; build metadata (+...) is ignored per SemVer.
    """
    def key(value: str):
        m = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?", (value or "").strip())
        if not m:
            raise ValueError("version must be semantic like 2.6.0-cloud.1")
        major, minor, patch, pre = int(m.group(1)), int(m.group(2)), int(m.group(3)), m.group(4)
        parts = tuple((0, int(p)) if p.isdigit() else (1, p) for p in pre.split(".")) if pre else ()
        return (major, minor, patch, 1 if pre is None else 0), parts
    ka, kb = key(a), key(b)
    if ka[0] != kb[0]:
        return (ka[0] > kb[0]) - (ka[0] < kb[0])
    # SemVer: identifiers are compared left-to-right; a shorter prefix sorts first.
    for pa, pb in zip(ka[1], kb[1]):
        if pa != pb:
            return (pa > pb) - (pa < pb)
    return (len(ka[1]) > len(kb[1])) - (len(ka[1]) < len(kb[1]))


def _private_key():
    path = Path(settings.ota_private_key_path)
    if not path.is_file():
        raise FileNotFoundError("OTA signing private key is not available")
    return serialization.load_pem_private_key(path.read_bytes(), password=None)


def public_key():
    path = Path(settings.ota_public_key_path)
    if not path.is_file():
        raise FileNotFoundError("OTA public key is not available")
    return serialization.load_pem_public_key(path.read_bytes())


def build_manifest(*, version: str, hardware_model: str, partition: str, size: int, sha256: str,
                   min_battery_percent: int, require_charging: bool, force: bool) -> dict:
    if hardware_model != HARDWARE_MODEL:
        raise ValueError(f"unsupported hardware_model: {hardware_model}")
    if partition not in PARTITIONS:
        raise ValueError("partition must be ota_0 or ota_1")
    semver_tuple(version)
    if size <= 0:
        raise ValueError("size must be positive")
    if not re.fullmatch(r"[0-9a-f]{64}", sha256 or ""):
        raise ValueError("sha256 must be 64 lowercase hex")
    if not isinstance(min_battery_percent, int) or not (0 <= min_battery_percent <= 100):
        raise ValueError("min_battery_percent must be 0..100")
    manifest = {
        "format": OTA_FORMAT,
        "version": version,
        "hardware_model": hardware_model,
        "partition": partition,
        "size": int(size),
        "sha256": sha256,
        "min_battery_percent": int(min_battery_percent),
        "require_charging": bool(require_charging),
        "force": bool(force),
    }
    if tuple(sorted(manifest.keys())) != tuple(sorted(MANIFEST_KEYS)):
        raise ValueError("manifest key mismatch")
    return manifest


def sign_manifest(manifest: dict) -> tuple[str, str]:
    if tuple(sorted(manifest.keys())) != tuple(sorted(MANIFEST_KEYS)):
        raise ValueError("unexpected manifest fields")
    raw = canonical_bytes(manifest)
    sig = _private_key().sign(raw, ec.ECDSA(hashes.SHA256()))
    return b64url_encode(raw), b64url_encode(sig)


def verify_manifest(manifest_b64: str, signature_b64: str, public_pem: bytes | None = None) -> dict:
    raw = b64url_decode(manifest_b64)
    sig = b64url_decode(signature_b64)
    key = serialization.load_pem_public_key(public_pem) if public_pem else public_key()
    try:
        key.verify(sig, raw, ec.ECDSA(hashes.SHA256()))
    except InvalidSignature as exc:
        raise ValueError("ES256 signature verification failed") from exc
    manifest = json.loads(raw.decode("utf-8"))
    if tuple(sorted(manifest.keys())) != tuple(sorted(MANIFEST_KEYS)):
        raise ValueError("unexpected manifest fields")
    if manifest.get("format") != OTA_FORMAT:
        raise ValueError("unsupported OTA format")
    if manifest.get("hardware_model") != HARDWARE_MODEL:
        raise ValueError("hardware model mismatch")
    if manifest.get("partition") not in PARTITIONS:
        raise ValueError("invalid partition")
    semver_tuple(manifest.get("version", ""))
    if canonical_bytes(manifest) != raw:
        raise ValueError("manifest is not canonical JSON")
    if not isinstance(manifest.get("size"), int) or manifest["size"] <= 0:
        raise ValueError("invalid size")
    return manifest


def validate_firmware_binary(data: bytes, max_bytes: int | None = None) -> None:
    limit = max_bytes or settings.ota_slot_max_bytes
    if len(data) == 0:
        raise ValueError("firmware image is empty")
    if len(data) > limit:
        raise ValueError(f"firmware image exceeds OTA slot limit ({limit} bytes)")
    if data[0] != 0xE9:
        raise ValueError("not an ESP32 app image (missing 0xE9 magic)")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def is_downgrade(offered_version: str, current_version: str | None) -> bool:
    if not current_version:
        return False
    try:
        return compare_versions(offered_version, current_version) < 0
    except ValueError:
        return True
