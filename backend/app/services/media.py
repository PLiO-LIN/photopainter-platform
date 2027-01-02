"""Image/audio ingestion. EXIF transpose, optional compression, thumbnails and FFmpeg Ogg/Opus."""
from __future__ import annotations

import io
import json
import logging
import os
import subprocess
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

from PIL import ExifTags, Image, ImageOps, UnidentifiedImageError
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import settings
from ..errors import APIError
from ..models import MediaAsset, User, VoiceClip, uid, utcnow
from ..security import sha256_hex
from . import quota as quota_service
from .settings import get_setting

logger = logging.getLogger("photopainter.media")
Image.MAX_IMAGE_PIXELS = 60_000_000

IMAGE_FORMATS = {"JPEG": ("image/jpeg", "jpg"), "PNG": ("image/png", "png"), "WEBP": ("image/webp", "webp"), "BMP": ("image/bmp", "bmp")}
AUDIO_EXTS = {".ogg", ".opus", ".mp3", ".wav", ".m4a", ".aac", ".flac"}
FFMPEG = os.environ.get("FFMPEG_BIN", "/usr/bin/ffmpeg")
FFPROBE = os.environ.get("FFPROBE_BIN", "/usr/bin/ffprobe")


def _limits(db: Session) -> dict:
    lim = get_setting(db, "limits") or {}
    return {
        "image_bytes": int(lim.get("image_bytes") or settings.max_image_bytes),
        "audio_bytes": int(lim.get("audio_bytes") or settings.max_audio_bytes),
        "voice_seconds": int(lim.get("voice_seconds") or settings.max_voice_seconds),
    }


def _ext(filename: str | None) -> str:
    return Path(filename or "").suffix.lower()


def _safe_filename(name: str | None) -> str:
    base = Path(name or "upload").name
    return base[:200] or "upload"


def _exif_data(im: Image.Image) -> dict:
    try:
        raw = im.getexif()
    except Exception:
        return {}
    out: dict = {}
    try:
        make = str(raw.get(271) or "").strip()
        model = str(raw.get(272) or "").strip()
        if make:
            out["make"] = make[:120]
        if model:
            out["model"] = model[:120]
        dt = raw.get(36867) or raw.get(306)
        if dt:
            for fmt in ("%Y:%m:%d %H:%M:%S", "%Y-%m-%d %H:%M:%S"):
                try:
                    out["captured_at"] = datetime.strptime(str(dt).strip(), fmt).replace(tzinfo=timezone.utc)
                    break
                except ValueError:
                    pass
        exif_ifd = raw.get_ifd(ExifTags.IFD.Exif) if hasattr(ExifTags, "IFD") else {}
        lens = exif_ifd.get(42036) if exif_ifd else None
        if lens:
            out["lens"] = str(lens)[:120]
        exposure = {}
        for key, name in ((33434, "exposure_time"), (33437, "f_number"), (34855, "iso"), (37386, "focal_length")):
            v = exif_ifd.get(key) if exif_ifd else None
            if v is not None:
                try:
                    exposure[name] = float(v)
                except Exception:
                    exposure[name] = str(v)
        if exposure:
            out["exposure"] = exposure
        gps = raw.get_ifd(ExifTags.IFD.GPSInfo) if hasattr(ExifTags, "IFD") else None
        if gps:
            def _ratio(v):
                try:
                    return float(v)
                except Exception:
                    try:
                        return v[0] / v[1]
                    except Exception:
                        return None
            lat = gps.get(2); lon = gps.get(4)
            if lat and lon:
                lat_v = _ratio(lat[0]) + _ratio(lat[1]) / 60 + _ratio(lat[2]) / 3600
                lon_v = _ratio(lon[0]) + _ratio(lon[1]) / 60 + _ratio(lon[2]) / 3600
                if gps.get(1) == "S":
                    lat_v = -lat_v
                if gps.get(3) == "W":
                    lon_v = -lon_v
                if -90 <= lat_v <= 90 and -180 <= lon_v <= 180:
                    out["gps_lat"] = round(lat_v, 6)
                    out["gps_lng"] = round(lon_v, 6)
    except Exception:
        logger.debug("exif extraction failed", exc_info=False)
    return out


def _plain_rgb(im: Image.Image) -> Image.Image:
    if im.mode == "RGBA":
        bg = Image.new("RGB", im.size, (255, 255, 255))
        bg.paste(im, mask=im.split()[3])
        return bg
    if im.mode in ("P", "LA"):
        return im.convert("RGBA").convert("RGB")
    return im.convert("RGB")


def inspect_image(data: bytes) -> dict:
    try:
        im = Image.open(io.BytesIO(data))
        fmt = (im.format or "").upper()
        im.verify()
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError, ValueError) as exc:
        raise APIError(415, "UNSUPPORTED_MEDIA_TYPE", "File is not a supported image") from exc
    if fmt not in IMAGE_FORMATS:
        raise APIError(415, "UNSUPPORTED_MEDIA_TYPE", "Only JPEG, PNG, WebP and BMP images are accepted")
    try:
        im = Image.open(io.BytesIO(data))
        im.load()
        im = ImageOps.exif_transpose(im)
    except Exception as exc:
        raise APIError(422, "IMAGE_DECODE_FAILED", "Image could not be decoded safely") from exc
    if im.width < 8 or im.height < 8 or im.width * im.height > 60_000_000:
        raise APIError(422, "INVALID_IMAGE_DIMENSIONS", "Image dimensions are outside the supported range")
    return {"format": fmt, "mime": IMAGE_FORMATS[fmt][0], "ext": IMAGE_FORMATS[fmt][1], "width": im.width, "height": im.height}


def _make_variants(im: Image.Image) -> tuple[bytes, bytes]:
    rgb = _plain_rgb(im)
    thumb = ImageOps.fit(rgb, (640, 480), method=Image.Resampling.LANCZOS, centering=(0.5, 0.45))
    tb = io.BytesIO(); thumb.save(tb, "JPEG", quality=82, optimize=True); thumb_bytes = tb.getvalue()
    preview = rgb.copy(); preview.thumbnail((1400, 1400), Image.Resampling.LANCZOS)
    pb = io.BytesIO(); preview.save(pb, "JPEG", quality=86, optimize=True); preview_bytes = pb.getvalue()
    return thumb_bytes, preview_bytes


def create_image_asset(
    db: Session,
    *,
    uploader: User,
    data: bytes,
    filename: str,
    content_type: str | None = None,
    title: str = "",
    story: str = "",
    source: str = "upload",
    source_device_id: str | None = None,
    source_label: str | None = None,
    source_ref: str | None = None,
    created_by_user_id: str | None = None,
    auto_compress: bool | None = None,
    album_id: str | None = None,
    tags: list[str] | None = None,
) -> MediaAsset:
    limits = _limits(db)
    if len(data) > limits["image_bytes"]:
        raise APIError(413, "PAYLOAD_TOO_LARGE", "Image exceeds the configured upload limit", details={"max_bytes": limits["image_bytes"]})
    info = inspect_image(data)
    try:
        im = ImageOps.exif_transpose(Image.open(io.BytesIO(data)))
        im.load()
    except Exception as exc:
        raise APIError(422, "IMAGE_DECODE_FAILED", "Image could not be decoded") from exc
    exif = _exif_data(Image.open(io.BytesIO(data)))
    if auto_compress is None:
        auto_compress = bool(get_setting(db, "auto_compress_default"))
    max_edge = int(get_setting(db, "auto_compress_max_edge"))
    jpeg_quality = int(get_setting(db, "jpeg_quality"))
    meta: dict = {"original_input_bytes": len(data), "original_format": info["format"]}
    orig_bytes = data
    orig_mime = info["mime"]
    orig_ext = info["ext"]
    auto_compressed = False
    if auto_compress:
        rgb = _plain_rgb(im)
        if max(rgb.size) > max_edge:
            rgb.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
        b = io.BytesIO(); rgb.save(b, "JPEG", quality=jpeg_quality, optimize=True)
        if len(b.getvalue()) <= len(data) or max(im.size) > max_edge or info["format"] != "JPEG":
            orig_bytes = b.getvalue(); orig_mime = "image/jpeg"; orig_ext = "jpg"; auto_compressed = True
            meta.update({"max_edge": max_edge, "jpeg_quality": jpeg_quality, "output_bytes": len(orig_bytes)})
        im = rgb
    target_album = None
    if album_id:
        from ..models import Album, AlbumItem
        target_album = db.get(Album, album_id)
        if target_album is None or target_album.owner_user_id != uploader.id:
            raise APIError(404, "ALBUM_NOT_FOUND", "Album not found")
    thumb_bytes, preview_bytes = _make_variants(im)
    asset_id = uid()
    asset = MediaAsset(
        id=asset_id,
        owner_user_id=uploader.id,
        created_by_user_id=created_by_user_id,
        original_object_id="",
        original_filename=_safe_filename(filename),
        mime_original=orig_mime,
        original_bytes=len(orig_bytes),
        width=im.width,
        height=im.height,
        sha256_original=sha256_hex(data),
        auto_compressed=auto_compressed,
        compression_meta=meta,
        source=source,
        source_device_id=source_device_id,
        source_label=source_label,
        source_ref=source_ref,
        media_type="image",
        title=(title or "").strip()[:120],
        story_text=(story or "").strip()[:2000],
        tags=[str(t).strip()[:40] for t in (tags or []) if str(t).strip()][:20],
        status="active",
    )
    mapping = {"make": "camera_make", "model": "camera_model", "lens": "lens", "captured_at": "captured_at",
               "exposure": "exposure", "gps_lat": "gps_lat", "gps_lng": "gps_lng"}
    for src_key, dst_key in mapping.items():
        if src_key in exif:
            setattr(asset, dst_key, exif[src_key])
    db.add(asset)
    db.flush()
    from .storage import StagedFile, store_files
    objs = store_files(
        db,
        owner_user_id=uploader.id,
        files=[
            StagedFile("image", orig_mime, orig_bytes, media_id=asset_id, ref_type="media", ref_id=asset_id, object_key_suffix=orig_ext),
            StagedFile("image", "image/jpeg", thumb_bytes, media_id=asset_id, ref_type="media_thumb", ref_id=asset_id, object_key_suffix="jpg"),
            StagedFile("image", "image/jpeg", preview_bytes, media_id=asset_id, ref_type="media_preview", ref_id=asset_id, object_key_suffix="jpg"),
        ],
        reason="upload",
        ref_type="media",
        ref_id=asset_id,
    )
    asset.original_object_id = objs[0].id
    asset.thumb_object_id = objs[1].id
    asset.preview_object_id = objs[2].id
    db.flush()
    if target_album is not None:
        from ..models import AlbumItem
        pos = 0
        existing = list(db.scalars(select(AlbumItem).where(AlbumItem.album_id == target_album.id)))
        if existing:
            pos = max(i.position for i in existing) + 1
        db.add(AlbumItem(album_id=target_album.id, asset_id=asset_id, position=pos, added_by_user_id=uploader.id))
    db.flush()
    return asset


def probe_audio(data: bytes, suffix: str = ".bin") -> dict:
    with tempfile.TemporaryDirectory(prefix="pp_audio_") as td:
        path = Path(td) / ("input" + suffix)
        path.write_bytes(data)
        try:
            proc = subprocess.run(
                [FFPROBE, "-v", "error", "-show_entries", "format=duration,format_name:stream=codec_name,channels,sample_rate", "-of", "json", str(path)],
                capture_output=True, timeout=30,
            )
        except FileNotFoundError as exc:
            raise APIError(503, "AUDIO_TOOL_UNAVAILABLE", "FFmpeg/ffprobe is not installed on the server") from exc
        if proc.returncode != 0:
            raise APIError(415, "UNSUPPORTED_MEDIA_TYPE", "File is not valid audio")
        try:
            info = json.loads(proc.stdout.decode("utf-8", "replace"))
        except Exception as exc:
            raise APIError(415, "UNSUPPORTED_MEDIA_TYPE", "Audio could not be probed") from exc
        streams = info.get("streams") or []
        if not streams:
            raise APIError(415, "UNSUPPORTED_MEDIA_TYPE", "No audio stream found")
        try:
            duration = float((info.get("format") or {}).get("duration") or 0)
        except Exception:
            duration = 0.0
        return {"duration": duration, "streams": streams, "format": (info.get("format") or {}).get("format_name", "")}


def transcode_ogg_opus(data: bytes, *, suffix: str = ".bin", max_seconds: int = 60) -> tuple[bytes, int]:
    info = probe_audio(data, suffix=suffix)
    if info["duration"] <= 0 or info["duration"] > max_seconds + 0.25:
        raise APIError(422, "AUDIO_TOO_LONG", f"Audio must be longer than 0 and no more than {max_seconds} seconds", details={"duration_s": round(info["duration"], 2), "max_seconds": max_seconds})
    with tempfile.TemporaryDirectory(prefix="pp_transcode_") as td:
        src = Path(td) / ("input" + suffix)
        dst = Path(td) / "out.ogg"
        src.write_bytes(data)
        cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", str(src), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", "-f", "ogg", str(dst)]
        try:
            proc = subprocess.run(cmd, capture_output=True, timeout=90)
        except FileNotFoundError as exc:
            raise APIError(503, "AUDIO_TOOL_UNAVAILABLE", "FFmpeg is not installed on the server") from exc
        if proc.returncode != 0 or not dst.exists():
            raise APIError(422, "AUDIO_TRANSCODE_FAILED", "FFmpeg could not transcode this audio", details={"stderr_tail": proc.stderr.decode("utf-8", "replace")[-300:]})
        out = dst.read_bytes()
        if out[:4] != b"OggS":
            raise APIError(422, "AUDIO_TRANSCODE_FAILED", "Transcoded output is not Ogg")
        back = probe_audio(out, suffix=".ogg")
        st = (back.get("streams") or [{}])[0]
        if st.get("codec_name") != "opus" or int(st.get("channels") or 0) != 1 or int(st.get("sample_rate") or 0) != 16000:
            raise APIError(422, "AUDIO_TRANSCODE_FAILED", "Transcoded output is not 16 kHz mono Ogg/Opus", details={"probe": st})
        return out, int(round(back["duration"] * 1000))


def create_audio_asset(
    db: Session,
    *,
    uploader: User,
    data: bytes,
    filename: str,
    content_type: str | None = None,
    title: str = "",
    story: str = "",
    source: str = "upload",
    source_device_id: str | None = None,
    source_label: str | None = None,
    created_by_user_id: str | None = None,
    album_id: str | None = None,
) -> MediaAsset:
    limits = _limits(db)
    if len(data) > limits["audio_bytes"]:
        raise APIError(413, "PAYLOAD_TOO_LARGE", "Audio exceeds the configured upload limit", details={"max_bytes": limits["audio_bytes"]})
    suffix = _ext(filename) or ".bin"
    if suffix not in AUDIO_EXTS:
        # Let ffprobe decide, but reject obvious executable/file types early.
        if suffix not in (".bin", ".tmp", ""):
            raise APIError(415, "UNSUPPORTED_MEDIA_TYPE", "Unsupported audio file extension")
    ogg, duration_ms = transcode_ogg_opus(data, suffix=suffix, max_seconds=limits["voice_seconds"])
    asset_id = uid()
    asset = MediaAsset(
        id=asset_id,
        owner_user_id=uploader.id,
        created_by_user_id=created_by_user_id,
        original_object_id="",
        original_filename=_safe_filename(filename),
        mime_original=content_type or "application/octet-stream",
        original_bytes=len(data),
        width=None, height=None,
        duration_ms=duration_ms,
        sha256_original=sha256_hex(data),
        source=source,
        source_device_id=source_device_id,
        source_label=source_label,
        media_type="audio",
        title=(title or "").strip()[:120],
        story_text=(story or "").strip()[:2000],
        tags=[],
        status="active",
    )
    db.add(asset)
    db.flush()
    from .storage import StagedFile, store_files
    objs = store_files(
        db,
        owner_user_id=uploader.id,
        files=[
            StagedFile("audio", content_type or "application/octet-stream", data, media_id=asset_id, ref_type="media_audio_original", ref_id=asset_id, object_key_suffix=suffix.lstrip(".")),
            StagedFile("audio", "audio/ogg", ogg, media_id=asset_id, ref_type="media_audio_playback", ref_id=asset_id, object_key_suffix="ogg"),
        ],
        reason="upload_audio", ref_type="media", ref_id=asset_id,
    )
    asset.original_object_id = objs[0].id
    # The playable Ogg object is stored in preview_object_id for audio assets.
    asset.preview_object_id = objs[1].id
    db.flush()
    if album_id:
        from ..models import Album, AlbumItem
        album = db.get(Album, album_id)
        if album is None or album.owner_user_id != uploader.id:
            raise APIError(404, "ALBUM_NOT_FOUND", "Album not found")
        existing = list(db.scalars(select(AlbumItem).where(AlbumItem.album_id == album_id)))
        pos = max([i.position for i in existing], default=-1) + 1
        db.add(AlbumItem(album_id=album_id, asset_id=asset_id, position=pos, added_by_user_id=uploader.id))
        db.flush()
    return asset


def create_voice_clip(
    db: Session,
    *,
    uploader: User,
    data: bytes | None = None,
    title: str = "",
    text: str = "",
    asset_id: str | None = None,
    source: str = "upload",
    filename: str | None = None,
    content_type: str | None = None,
    provider: str | None = None,
    already_ogg: bool = False,
) -> VoiceClip:
    limits = _limits(db)
    if data is None:
        raise APIError(422, "AUDIO_REQUIRED", "Audio data is required")
    if len(data) > limits["audio_bytes"]:
        raise APIError(413, "PAYLOAD_TOO_LARGE", "Audio exceeds the configured upload limit", details={"max_bytes": limits["audio_bytes"]})
    if already_ogg:
        tid = uuid.uuid4().hex
        with tempfile.TemporaryDirectory(prefix="pp_voice_") as td:
            src = Path(td) / "voice.ogg"
            src.write_bytes(data)
            info = probe_audio(data, suffix=".ogg")
            st = (info.get("streams") or [{}])[0]
            if st.get("codec_name") != "opus" or int(st.get("channels") or 0) != 1 or int(st.get("sample_rate") or 0) != 16000:
                ogg, duration_ms = transcode_ogg_opus(data, suffix=".ogg", max_seconds=limits["voice_seconds"])
            else:
                if info["duration"] > limits["voice_seconds"] + 0.25:
                    raise APIError(422, "AUDIO_TOO_LONG", "Voice clip is longer than allowed")
                ogg = data
                duration_ms = int(round(info["duration"] * 1000))
    else:
        ogg, duration_ms = transcode_ogg_opus(data, suffix=_ext(filename) or ".bin", max_seconds=limits["voice_seconds"])
    clip_id = uid()
    clip = VoiceClip(
        id=clip_id, owner_user_id=uploader.id, asset_id=asset_id,
        title=(title or "").strip()[:120], text=(text or "").strip()[:2000],
        source=source, status="pending", duration_ms=duration_ms, byte_size=len(ogg),
        sha256=sha256_hex(ogg), format="ogg_opus", sample_rate_hz=16000, channels=1,
        provider=provider,
    )
    db.add(clip); db.flush()
    from .storage import StagedFile, store_files
    files: list[StagedFile] = []
    if data is not None and not already_ogg:
        files.append(StagedFile("audio", content_type or "application/octet-stream", data, media_id=asset_id, ref_type="voice_original", ref_id=clip_id, object_key_suffix=(_ext(filename) or "bin").lstrip(".")))
    files.append(StagedFile("audio", "audio/ogg", ogg, media_id=asset_id, ref_type="voice_playback", ref_id=clip_id, object_key_suffix="ogg"))
    objs = store_files(db, owner_user_id=uploader.id, files=files, reason="voice", ref_type="voice_clip", ref_id=clip_id)
    clip.object_id = objs[-1].id
    clip.original_object_id = objs[0].id if (data is not None and not already_ogg) else None
    clip.status = "ready"
    db.flush()
    return clip
