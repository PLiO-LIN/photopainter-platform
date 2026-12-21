from __future__ import annotations

from celery import Celery

from .config import settings

celery_app = Celery(
    "photopainter",
    broker=settings.celery_broker_url,
    backend=settings.celery_result_backend,
    include=["app.tasks"],
)

celery_app.conf.update(
    timezone="UTC",
    enable_utc=True,
    task_serializer="json",
    result_serializer="json",
    accept_content=["json"],
    task_acks_late=True,
    task_reject_on_worker_lost=True,
    worker_prefetch_multiplier=1,
    task_track_started=True,
    task_time_limit=180,
    task_soft_time_limit=150,
    result_expires=3600,
    broker_connection_retry_on_startup=True,
    beat_schedule={
        "cleanup-expired": {"task": "app.tasks.cleanup_expired", "schedule": 600.0},
    },
)
