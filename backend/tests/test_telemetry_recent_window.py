"""Recent telemetry must not be cut off by a high-frequency device's history."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.db import Base, get_db
from app.deps import Actor, get_current_actor
from app.models import Device, DeviceState, DeviceTelemetry, User
from app.routers import devices as devices_router


@compiles(JSONB, "sqlite")
def _compile_jsonb_for_sqlite(element, compiler, **kw):  # pragma: no cover - dialect glue
    return "JSON"


def test_busy_device_returns_newest_samples_with_sensor_readings():
    engine = create_engine(
        "sqlite+pysqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    db = Session(engine, autoflush=False, expire_on_commit=False)
    try:
        owner = User(email="owner@example.com", password_hash="x", display_name="owner", role="user")
        db.add(owner)
        db.flush()
        device = Device(owner_user_id=owner.id, name="相框", hardware_id="test-hardware", status="active")
        db.add(device)
        db.flush()
        db.add(DeviceState(device_id=device.id, connection_state="online", firmware_version="2.6.1-cloud.2"))
        now = datetime.now(timezone.utc)
        # An old firmware uploaded many battery-only samples per minute.  The
        # newest five rows are the first real SHTC3 climate readings.
        for index in range(1005):
            is_sensor_reading = index >= 1000
            db.add(DeviceTelemetry(
                device_id=device.id,
                recorded_at=now - timedelta(hours=2) + timedelta(seconds=index),
                received_at=now,
                source="sync",
                battery_percent=80,
                temperature_c=19.5 + (index - 1000) * 0.1 if is_sensor_reading else None,
                humidity_rh=41.5 - (index - 1000) * 0.1 if is_sensor_reading else None,
            ))
        db.commit()

        app = FastAPI()
        app.include_router(devices_router.router)
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_current_actor] = lambda: Actor(user=owner)
        client = TestClient(app)

        for path, expected_count in [
            (f"/api/v1/devices/{device.id}/telemetry?hours=24&limit=1000", 1000),
            (f"/api/v1/devices/{device.id}/telemetry?hours=24&limit=5", 5),
            (f"/api/v1/devices/{device.id}/state?hours=24", 1000),
        ]:
            response = client.get(path)
            assert response.status_code == 200, response.text
            payload = response.json()
            samples = payload["samples"] if "samples" in payload else payload["telemetry"]
            assert len(samples) == expected_count
            stamps = [sample["recorded_at"] for sample in samples]
            assert stamps == sorted(stamps), "chart input remains chronological"
            latest_upload = now - timedelta(hours=2) + timedelta(seconds=1004)
            assert samples[-1]["recorded_at"].startswith(latest_upload.strftime("%Y-%m-%dT%H:%M"))
            assert samples[-1]["temperature_c"] == 19.9
            assert samples[-1]["humidity_rh"] == 41.1
            assert sum(sample["temperature_c"] is not None for sample in samples) == min(5, expected_count)
            first_kept = 1000 if expected_count == 5 else 5
            assert (samples[0]["temperature_c"] is not None) == (first_kept >= 1000)
    finally:
        db.close()
        engine.dispose()
