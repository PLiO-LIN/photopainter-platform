#!/usr/bin/env python3
"""Safe USB backup / first-flash / restore helper for PhotoPainter Cloud mode.

This tool is deliberately explicit and non-destructive by default:
  backup   read the whole 16 MiB flash to a private file + SHA-256 metadata
  flash    verify a full backup exists, then write only the five cloud images
           (bootloader, partition table, otadata, ota_0 app, assets). The NVS
           partition at 0x9000 is NOT touched, so Wi-Fi/cloud credentials stay.
  restore  erase and write a previously captured full 16 MiB backup.

The stock layout used different asset/app offsets. Restoring stock therefore
needs the complete backup captured before the first cloud flash, not just a
cloud flash over the stock image. No real hardware test has validated this
helper or the firmware; see firmware/CLOUD_MODE.md.

Requires a Python with esptool (the ESP-IDF export environment is ideal) and
an ESP32-S3 PhotoPainter connected over USB. Only the standard library is
used by this script itself.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import struct
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

FLASH_BYTES = 16 * 1024 * 1024
HERE = Path(__file__).resolve().parent
DEFAULT_BUILD = HERE.parent / "build"

# Keep in sync with partitions/v2/16m_cloud.csv and build/flash_args.
EXPECTED_PARTITIONS = {
    "nvs": (1, 0x02, 0x9000, 0x4000),
    "otadata": (1, 0x00, 0xD000, 0x2000),
    "phy_init": (1, 0x01, 0xF000, 0x1000),
    "ota_0": (0, 0x10, 0x20000, 0x5F0000),
    "ota_1": (0, 0x11, 0x610000, 0x5F0000),
    "assets": (1, 0x82, 0xC00000, 0x400000),
}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def default_python() -> str:
    env_path = os.environ.get("IDF_PYTHON_ENV_PATH")
    if env_path:
        candidate = Path(env_path) / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        if candidate.is_file():
            return str(candidate)
    return sys.executable


def esptool_major(python: str) -> int:
    try:
        proc = subprocess.run([python, "-m", "esptool", "version"], capture_output=True,
                              text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise SystemExit(f"Cannot run esptool with {python!r}: {exc}. "
                         "Activate the ESP-IDF environment or pass --python.") from exc
    match = re.search(r"(\d+)\.\d+", proc.stdout + "\n" + proc.stderr)
    if proc.returncode != 0 or match is None:
        raise SystemExit("esptool is not available in that Python. Activate ESP-IDF "
                         "(export.ps1/export.bat) or install esptool.")
    return int(match.group(1))


def esptool_base(args: argparse.Namespace) -> list[str]:
    return [args.python, "-m", "esptool", "--chip", "esp32s3", "--port", args.port,
            "--baud", str(args.baud)]


def command_name(python: str, legacy: str, modern: str) -> str:
    return legacy if esptool_major(python) < 5 else modern


def run_checked(cmd: list[str]) -> None:
    print("Running:", " ".join(str(part) for part in cmd))
    proc = subprocess.run(cmd)
    if proc.returncode != 0:
        raise SystemExit(f"esptool failed with exit code {proc.returncode}")


def verify_backup(path: Path) -> dict:
    if not path.is_file():
        raise SystemExit(f"Backup not found: {path}")
    size = path.stat().st_size
    if size != FLASH_BYTES:
        raise SystemExit(f"Backup must be exactly {FLASH_BYTES} bytes (16 MiB), got {size}. "
                         "Do not use a truncated read as a restore point.")
    actual = sha256_file(path)
    meta_path = path.with_suffix(path.suffix + ".json")
    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise SystemExit(f"Cannot read backup metadata {meta_path}: {exc}") from exc
        if meta.get("sha256") and meta["sha256"] != actual:
            raise SystemExit("Backup SHA-256 does not match its metadata file; refusing to continue.")
    return {"size": size, "sha256": actual, "metadata": meta_path if meta_path.is_file() else None}


def parse_partition_table(path: Path) -> dict[str, tuple[int, int, int, int]]:
    data = path.read_bytes()
    found: dict[str, tuple[int, int, int, int]] = {}
    for pos in range(0, len(data) - 31, 32):
        entry = data[pos:pos + 32]
        if entry[:2] != b"\xaa\x50":  # partition table magic, little-endian 0x50AA
            break
        _magic, ptype, subtype, offset, size, label, _flags = struct.unpack("<2sBBLL16sL", entry)
        name = label.split(b"\x00", 1)[0].decode("ascii", "replace")
        found[name] = (ptype, subtype, offset, size)
    missing = [name for name, expected in EXPECTED_PARTITIONS.items() if found.get(name) != expected]
    if missing:
        raise SystemExit("Partition table does not match the cloud 16 MB layout. Missing or "
                         f"different: {', '.join(missing)}. Build with the cloud sdkconfig / "
                         "partitions/v2/16m_cloud.csv first.")
    return found


def checked_images(build_dir: Path) -> list[tuple[int, Path, int]]:
    """Return (flash offset, file, region limit) after layout/size checks."""
    table = build_dir / "partition_table" / "partition-table.bin"
    images = {
        "bootloader": (0x0, build_dir / "bootloader" / "bootloader.bin", 0x8000),
        "partition_table": (0x8000, table, 0x5000),
        "otadata": (0xD000, build_dir / "ota_data_initial.bin", 0x2000),
        "ota_0": (0x20000, build_dir / "xiaozhi.bin", 0x5F0000),
        "assets": (0xC00000, build_dir / "generated_assets.bin", 0x400000),
    }
    for name, (_offset, path, _limit) in images.items():
        if not path.is_file():
            raise SystemExit(f"Missing build artifact for {name}: {path}. Run idf.py build first.")
        if path.stat().st_size == 0:
            raise SystemExit(f"Empty build artifact: {path}")
    if not table.is_file():
        raise SystemExit("Missing partition table build artifact")
    parts = parse_partition_table(table)
    # Re-derive region limits from the parsed table, not just hard-coded numbers.
    images["ota_0"] = (parts["ota_0"][2], images["ota_0"][1], parts["ota_0"][3])
    images["assets"] = (parts["assets"][2], images["assets"][1], parts["assets"][3])
    for name, (offset, path, limit) in images.items():
        size = path.stat().st_size
        if size > limit:
            raise SystemExit(f"{path.name} is {size} bytes, exceeding its {limit}-byte region ({name}).")
        if name == "bootloader" and offset + size > 0x8000:
            raise SystemExit("Bootloader would overlap the partition table at 0x8000.")
    # All written ranges must be disjoint (they are fixed regions above).
    ranges = sorted((offset, offset + path.stat().st_size, name)
                    for name, (offset, path, _limit) in images.items())
    for (a0, a1, an), (b0, _b1, bn) in zip(ranges, ranges[1:]):
        if a1 > b0:
            raise SystemExit(f"Image regions overlap: {an} and {bn}")
    # Explicitly assert the protected NVS partition is never in the write set.
    for start, end, name in ranges:
        nvs_start, nvs_end = parts["nvs"][2], parts["nvs"][2] + parts["nvs"][3]
        if name not in ("bootloader",) and start < nvs_end and end > nvs_start:
            raise SystemExit("Refusing to write: an image overlaps the NVS partition.")
    return [(offset, path, limit) for offset, path, limit in
            (images[name] for name in ("bootloader", "partition_table", "otadata", "ota_0", "assets"))]


def cmd_backup(args: argparse.Namespace) -> None:
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    backup = out_dir / "photopainter-flash-16m.bin"
    if backup.exists() and not args.overwrite:
        raise SystemExit(f"Backup already exists: {backup}. Pass --overwrite only if you intend "
                         "to replace this restore point.")
    read_cmd = command_name(args.python, "read_flash", "read-flash")
    run_checked(esptool_base(args) + [read_cmd, "0", hex(FLASH_BYTES), str(backup)])
    info = verify_backup(backup)
    meta = {
        "format": "photopainter-full-flash-backup-v1",
        "bytes": FLASH_BYTES,
        "sha256": info["sha256"],
        "created_utc": datetime.now(timezone.utc).isoformat(),
        "chip": "esp32s3",
        "warning": "Contains device NVS credentials/tokens. Keep private; never commit.",
    }
    backup.with_suffix(backup.suffix + ".json").write_text(
        json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    print(f"\nFull backup OK: {backup}\n  size={FLASH_BYTES} bytes\n  sha256={info['sha256']}")
    print("PRIVATE: this file contains Wi-Fi/device secrets. Store it securely outside git.")


def cmd_flash(args: argparse.Namespace) -> None:
    backup = Path(args.backup_file)
    info = verify_backup(backup)
    images = checked_images(Path(args.build_dir))
    if not args.yes:
        print("Refusing to write without --yes. Planned writes:")
        for offset, path, _limit in images:
            print(f"  {hex(offset):>8}  {path} ({path.stat().st_size} bytes)")
        print(f"Verified restore point: {backup} sha256={info['sha256']}")
        print("NVS (0x9000..0xCFFF) is deliberately not written; existing credentials are kept.")
        raise SystemExit(2)
    write_cmd = command_name(args.python, "write_flash", "write-flash")
    cmd = esptool_base(args) + [write_cmd, "--flash-mode", "dio", "--flash-freq", "80m",
                                "--flash-size", "16MB"]
    for offset, path, _limit in images:
        cmd += [hex(offset), str(path)]
    print("Cloud first-flash plan (NVS at 0x9000 is preserved):")
    for offset, path, _limit in images:
        print(f"  {hex(offset):>8}  {path.name} ({path.stat().st_size} bytes)")
    run_checked(cmd)
    print("Flash write completed. Verify serial boot logs on real hardware before relying on it.")


def cmd_restore(args: argparse.Namespace) -> None:
    backup = Path(args.backup_file)
    info = verify_backup(backup)
    if not args.yes:
        print("Refusing to restore without --yes. This ERASES the whole 16 MiB flash and writes:")
        print(f"  0x0  {backup} ({info['size']} bytes, sha256={info['sha256']})")
        raise SystemExit(2)
    write_cmd = command_name(args.python, "write_flash", "write-flash")
    write_cmd = command_name(args.python, "write_flash", "write-flash")
    cmd = esptool_base(args) + [write_cmd, "--flash-mode", "dio", "--flash-freq", "80m",
                                "--flash-size", "16MB", "--erase-all", hex(0), str(backup)]
    run_checked(cmd)
    print("Full backup restored. The device should boot the image captured in that backup.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", default=os.environ.get("CLOUD_SERIAL_PORT"),
                        help="Serial port (or set CLOUD_SERIAL_PORT), e.g. /dev/ttyACM0 or the platform's device path")
    parser.add_argument("--baud", type=int, default=460800)
    parser.add_argument("--python", default=default_python(),
                        help="Python executable with esptool (default: IDF env or this Python)")
    sub = parser.add_subparsers(dest="command", required=True)

    backup = sub.add_parser("backup", help="Read and verify the full 16 MiB flash")
    backup.add_argument("--out-dir", default=os.environ.get("CLOUD_BACKUP_DIR", "backups"))
    backup.add_argument("--overwrite", action="store_true")
    backup.set_defaults(func=cmd_backup)

    flash = sub.add_parser("flash", help="Write cloud images at fixed offsets, preserving NVS")
    flash.add_argument("--build-dir", default=str(DEFAULT_BUILD))
    flash.add_argument("--backup-file", required=True, help="Verified full 16 MiB backup of THIS frame")
    flash.add_argument("--yes", action="store_true")
    flash.set_defaults(func=cmd_flash)

    restore = sub.add_parser("restore", help="Erase all flash and restore a full 16 MiB backup")
    restore.add_argument("--backup-file", required=True)
    restore.add_argument("--yes", action="store_true")
    restore.set_defaults(func=cmd_restore)

    args = parser.parse_args()
    if not args.port:
        parser.error("--port is required (or set CLOUD_SERIAL_PORT)")
    if not re.fullmatch(r"[A-Za-z0-9_./:\\-]+", args.port):
        parser.error("port name contains unexpected characters")
    args.func(args)


if __name__ == "__main__":
    main()
