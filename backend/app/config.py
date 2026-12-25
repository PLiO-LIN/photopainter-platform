"""Runtime configuration. Production values come from /etc/photopainter/env."""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", extra="ignore", case_sensitive=False
    )

    app_name: str = "PhotoPainter"
    app_version: str = "1.1.0"
    app_env: str = "production"

    database_url: str = "postgresql+psycopg://photopainter_app:change-me@127.0.0.1:5432/photopainter"
    redis_url: str = "redis://127.0.0.1:6379/0"
    celery_broker_url: str = "redis://127.0.0.1:6379/1"
    celery_result_backend: str = "redis://127.0.0.1:6379/2"

    secret_key: str = "dev-only-change-me"
    app_encryption_key: str = ""
    setup_token: str = ""
    public_base_url: str = "http://127.0.0.1:8140"
    cookie_secure: bool = True
    session_cookie_name: str = "pp_session"
    session_ttl_hours: int = 24 * 7
    upload_max_request_bytes: int = 30 * 1024 * 1024

    data_dir: str = "/srv/photopainter/data"
    web_dist_dir: str = "/srv/photopainter/current/web/dist"
    ota_private_key_path: str = ""
    ota_public_key_path: str = ""
    ota_slot_max_bytes: int = 6225920
    tls_cert_path: str = ""
    device_signed_url_ttl_seconds: int = 900
    auto_create_tables: bool = True

    # Media limits (also surfaced as system settings)
    max_image_bytes: int = 25 * 1024 * 1024
    max_audio_bytes: int = 10 * 1024 * 1024
    max_voice_seconds: int = 60

    # Local memory-safe defaults: one process, one worker task at a time.
    log_level: str = "INFO"
    winter_enabled: bool = True
    weather_fetch_timeout_seconds: float = 1.8
    reraise_server_exceptions: bool = False
    # Bounded, process-local preview caches (see services/render_cache.py).
    # Decoded/processed source images are the large entries (w*h*3 bytes); the
    # rendered-result cache stores frame bytes + preview PNGs.  Keep the total
    # comfortably below systemd MemoryHigh=520M on the single API worker.
    render_image_cache_bytes: int = 128 * 1024 * 1024
    render_result_cache_bytes: int = 24 * 1024 * 1024
    render_result_cache_max_items: int = 32
    # Serialise memory-heavy renders inside each API process by default.  Raise
    # only after measuring worker RSS and the host's memory ceiling.
    render_max_concurrency: int = 1

    @property
    def data_path(self) -> Path:
        return Path(self.data_dir)


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
