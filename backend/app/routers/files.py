"""Short-lived HMAC signed object URLs for devices and public share downloads."""
from __future__ import annotations

import hashlib

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy.orm import Session

from ..db import get_db
from ..errors import APIError
from ..models import StorageObject
from ..security import verify_signed_file_token
from ..services.storage import read_object

router = APIRouter(prefix="/api/v1", tags=["files"])


@router.get("/files/{token}")
def signed_file(token: str, request: Request, db: Session = Depends(get_db)):
    payload = verify_signed_file_token(token)
    obj = db.get(StorageObject, payload.get("o"))
    if obj is None or obj.state != "active":
        raise APIError(404, "OBJECT_MISSING", "File is no longer available")
    data = read_object(db, obj)
    etag = f'"{obj.sha256 or hashlib.sha256(data).hexdigest()}"'
    headers = {
        "ETag": etag,
        "Cache-Control": "private, max-age=60",
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "none",
        "Referrer-Policy": "no-referrer",
    }
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(content=data, media_type=obj.content_type or "application/octet-stream", headers=headers)
