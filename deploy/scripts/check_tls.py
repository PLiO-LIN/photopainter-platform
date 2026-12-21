#!/usr/bin/env python3
"""Read the TLS certificate (as root) and publish a non-secret expiry summary.

The API service runs as the unprivileged `photopainter` user and cannot read
Let's Encrypt's private-key directory. This small one-shot job runs as root on a
systemd timer, reads only the public certificate chain, and writes:

    $DATA_DIR/tls_cert_expiry.json  (0644)

`GET /api/v1/admin/system/health` falls back to that file when the certificate
is not directly readable. No private key, hostname, or certificate body is
written; only expiry timestamps and a day count are stored.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

from cryptography import x509


def main() -> int:
    parser = argparse.ArgumentParser(description="Publish TLS certificate expiry summary")
    parser.add_argument("--cert", default=os.environ.get("TLS_CERT_PATH", "/etc/letsencrypt/live/localhost/fullchain.pem"))
    parser.add_argument("--out", default=os.path.join(os.environ.get("DATA_DIR", "/srv/photopainter/data"), "tls_cert_expiry.json"))
    args = parser.parse_args()
    now = datetime.now(timezone.utc)
    cert_path = Path(args.cert)
    out_path = Path(args.out)
    record: dict = {"configured": bool(str(cert_path)), "readable": False, "days_remaining": None, "checked_at": now.isoformat()}
    try:
        pem = cert_path.read_bytes()
        cert = x509.load_pem_x509_certificate(pem)
        not_after = cert.not_valid_after_utc if hasattr(cert, "not_valid_after_utc") else cert.not_valid_after.replace(tzinfo=timezone.utc)
        days = round((not_after - now).total_seconds() / 86400.0, 2)
        record.update({"readable": True, "not_after": not_after.isoformat().replace("+00:00", "Z"), "days_remaining": days,
                       # This deployment uses short-lived IP certificates (~6 day lifetime), so the
                       # actionable threshold is 48h rather than the classic 14-day web-cert window.
                       "expiring_soon": bool(days is not None and days < 2), "expired": bool(days is not None and days <= 0)})
    except Exception as exc:  # certificate missing/unreadable: publish an honest failure summary
        record["error"] = type(exc).__name__
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(record, ensure_ascii=False, indent=1), encoding="utf-8")
    os.chmod(tmp, 0o644)
    os.replace(tmp, out_path)
    print(json.dumps({k: v for k, v in record.items() if k != "error"}, ensure_ascii=False))
    return 0 if record.get("readable") else 1


if __name__ == "__main__":
    sys.exit(main())
