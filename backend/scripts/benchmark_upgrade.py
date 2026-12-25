"""Small synthetic 800x480 A/B benchmark for the colour/preview upgrade.

Run from an installed backend environment:
    python backend/scripts/benchmark_upgrade.py
    python backend/scripts/benchmark_upgrade.py --output C:/temp/bench.json

The old default is read with ``git show`` from the stated ref. This is a local
single-process microbenchmark, not a hardware, production-latency or image-quality claim.
"""
from __future__ import annotations

import argparse
import gc
import importlib.util
import io
import json
import platform
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import PIL
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
sys.path.insert(0, str(BACKEND))
from app.services import e6 as new  # noqa: E402


def load_old(ref):
    source = subprocess.run(
        ["git", "-C", str(ROOT), "show", f"{ref}:backend/app/services/e6.py"],
        check=True, capture_output=True,
    ).stdout
    with tempfile.TemporaryDirectory(prefix="photopainter-bench-") as tmp:
        path = Path(tmp) / "old_e6.py"
        path.write_bytes(source)
        spec = importlib.util.spec_from_file_location("old_e6_for_benchmark", path)
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
    return module


def synthetic_photo():
    """800x480 synthetic with a gradient, warm highlights, cool shadows and texture."""
    h, w = 480, 800
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    xn, yn = xx / (w - 1), yy / (h - 1)
    img = np.empty((h, w, 3), dtype=np.float32)
    img[..., 0] = 39 + 158 * yn + 28 * xn
    img[..., 1] = 78 + 98 * yn + 18 * (1 - xn)
    img[..., 2] = 145 + 42 * (1 - yn) - 48 * xn
    sun = np.exp(-(((xx - 585) / 62) ** 2 + ((yy - 135) / 57) ** 2))
    img[..., 0] += 175 * sun
    img[..., 1] += 128 * sun
    img[..., 2] -= 65 * sun
    hill = 1 / (1 + np.exp(-(yy - (310 + 38 * np.sin(xx / 70) + 22 * np.sin(xx / 219))) / 6))
    img[..., 0] = img[..., 0] * (1 - hill) + (48 + 20 * np.sin(xx / 38)) * hill
    img[..., 1] = img[..., 1] * (1 - hill) + (94 + 25 * np.cos(yy / 40)) * hill
    img[..., 2] = img[..., 2] * (1 - hill) + (70 + 12 * np.sin(xx / 83)) * hill
    rng = np.random.default_rng(20261225)
    img += rng.normal(0, 3.2, (h, w, 1)).astype(np.float32)
    return np.rint(np.clip(img, 0, 255)).astype(np.uint8)


def timed(fn, repeats=3):
    gc.collect()
    wall = []
    value = None
    for _ in range(repeats):
        start = time.perf_counter()
        value = fn()
        wall.append((time.perf_counter() - start) * 1000)
    return value, {"median_ms": round(statistics.median(wall), 2), "runs_ms": [round(x, 2) for x in wall]}


def sizes_for(codes):
    png, ptime = timed(lambda: new.preview_png_from_codes(codes), 3)
    webp, wtime = timed(lambda: new.preview_webp_from_codes(codes), 3)
    decoded = np.asarray(Image.open(io.BytesIO(webp)).convert("RGB"))
    assert np.array_equal(decoded, new.rgb_from_codes(codes))
    return {"png_bytes": len(png), "png": ptime, "lossless_webp_bytes": len(webp), "lossless_webp": wtime}


def encode_from_rgb(rgb, **kwargs):
    buf = io.BytesIO()
    Image.fromarray(rgb).save(buf, **kwargs)
    return buf.getvalue()


def main(old_ref, out_path):
    old = load_old(old_ref)
    rgb = synthetic_photo()
    out = {
        "scope": "本机 800x480 合成图；一次开发机微基准，不代表相框硬件、生产吞吐或所有图片。",
        "old_ref": old_ref,
        "environment": {
            "platform": platform.platform(), "python": platform.python_version(),
            "numpy": np.__version__, "pillow": PIL.__version__,
        },
        "cold_defaults": {}, "warm_defaults": {}, "previews": {}, "original_reference_encoding": {},
    }
    for label, mod, kwargs in [
        ("old_default_stucki", old, {"dither": "stucki"}),
        ("new_default_spectral_fan", new, {}),
    ]:
        buf = io.BytesIO()
        start = time.perf_counter()
        codes = mod.quantize(Image.fromarray(rgb), **kwargs)
        elapsed = (time.perf_counter() - start) * 1000
        frame = mod.encode_codes(codes)
        assert len(frame) == 192032 and mod.decode_e6(frame).codes.shape == (480, 800)
        out["cold_defaults"][label] = {"first_call_ms": round(elapsed, 2), "frame_bytes": len(frame)}
        # warm timing after the cold default call above
        codes, timing = timed(lambda mod=mod, kwargs=kwargs: mod.quantize(Image.fromarray(rgb), **kwargs), 3)
        out["warm_defaults"][label] = timing
        out["previews"][label] = sizes_for(codes)

    # Explicit new kernels reuse the new color front-end, so give context beyond the default A/B.
    for dither in ("stucki", "floyd_steinberg", "atkinson", "burkes", "blue_noise"):
        codes, timing = timed(lambda dither=dither: new.quantize(Image.fromarray(rgb), dither=dither), 2)
        out["previews"]["new_" + dither] = {"quantize": timing, **sizes_for(codes)}

    orig = Image.fromarray(rgb)
    candidates = {
        "png_optimize_false": lambda: encode_from_rgb(rgb, format="PNG", optimize=False),
        "lossless_webp_method4": lambda: encode_from_rgb(rgb, format="WEBP", lossless=True, quality=100, method=4),
        "display_lossy_webp_quality90_method4": lambda: encode_from_rgb(rgb, format="WEBP", lossless=False, quality=90, method=4),
        "jpeg_quality86_optimize_true": lambda: encode_from_rgb(rgb, format="JPEG", quality=86, optimize=True),
    }
    for name, fn in candidates.items():
        data, timing = timed(fn, 3)
        decoded = np.asarray(Image.open(io.BytesIO(data)).convert("RGB")).astype(np.int16)
        diff = np.abs(decoded - rgb.astype(np.int16))
        info = {
            **timing, "bytes": len(data), "mean_abs_rgb": round(float(diff.mean()), 3),
            "max_abs_rgb": int(diff.max()), "pixel_exact": bool(np.array_equal(decoded, rgb)),
        }
        out["original_reference_encoding"][name] = info
    # Requested display reference uses Pillow lossy WebP, not the master/export path.
    assert out["original_reference_encoding"]["display_lossy_webp_quality90_method4"]["pixel_exact"] is False
    assert out["previews"]["new_default_spectral_fan"]["lossless_webp_bytes"] < out["previews"]["new_default_spectral_fan"]["png_bytes"]
    target = out_path
    target.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--old-ref", default="3804677", help="Git ref whose e6.py is the old baseline")
    parser.add_argument("--output", type=Path, default=ROOT / "docs/evidence/upgrade/benchmark-synthetic.json")
    args = parser.parse_args()
    out_path = args.output
    out_path.parent.mkdir(parents=True, exist_ok=True)
    main(args.old_ref, args.output)
