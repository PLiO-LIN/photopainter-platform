"""SSRF guard for user-supplied URLs (webhooks, RSS, remote images).

Every hop is resolved and every address must be globally routable unicast. Credentials in
URLs, localhost names, non-http(s) schemes, private/loopback/link-local/multicast/reserved
ranges and IPv4-mapped/6to4 addresses are rejected. Redirects are followed manually with a
hard cap and revalidated. ``trust_env`` is disabled so proxy env vars cannot bypass checks.
"""
from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urljoin, urlsplit

import httpx

BLOCKED_HOSTNAMES = {"localhost", "localhost.localdomain", "metadata.google.internal", "metadata", "instance-data"}
MAX_REDIRECTS = 3


class URISafetyError(ValueError):
    pass


def _check_ip(value: str) -> None:
    try:
        ip = ipaddress.ip_address(value.split("%")[0])
    except ValueError as exc:
        raise URISafetyError("unparseable IP address") from exc
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if (not ip.is_global or ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified):
        raise URISafetyError("target resolves to a non-public address")


def validate_public_url(url: str, *, allow_http: bool = True) -> list[str]:
    if not isinstance(url, str) or not url.strip() or len(url) > 2000:
        raise URISafetyError("invalid URL")
    try:
        parts = urlsplit(url.strip())
    except Exception as exc:
        raise URISafetyError("invalid URL") from exc
    if parts.username or parts.password:
        raise URISafetyError("URLs with embedded credentials are not allowed")
    scheme = (parts.scheme or "").lower()
    if scheme not in (("http", "https") if allow_http else ("https",)):
        raise URISafetyError("only http(s) URLs are allowed")
    host = (parts.hostname or "").rstrip(".").lower()
    if not host or host in BLOCKED_HOSTNAMES or host.endswith(".local") or host.endswith(".internal") or host.endswith(".localhost"):
        raise URISafetyError("hostname is not allowed")
    if len(host) > 253:
        raise URISafetyError("hostname too long")
    try:
        port = parts.port or (443 if scheme == "https" else 80)
    except ValueError as exc:
        raise URISafetyError("invalid port") from exc
    if port not in (80, 443):
        raise URISafetyError("only ports 80 and 443 are allowed")
    try:
        ipaddress.ip_address(host)
        literal = True
    except ValueError:
        literal = False
    if literal:
        _check_ip(host)
        return [host]
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except Exception as exc:
        raise URISafetyError("hostname could not be resolved") from exc
    if not infos:
        raise URISafetyError("hostname could not be resolved")
    ips: list[str] = []
    for info in infos:
        addr = info[4][0]
        _check_ip(addr)
        if addr not in ips:
            ips.append(addr)
    if not ips:
        raise URISafetyError("hostname could not be resolved")
    return ips


def safe_get(url: str, *, max_bytes: int = 5 * 1024 * 1024, timeout: float = 8.0, max_redirects: int = MAX_REDIRECTS, allow_http: bool = True) -> tuple[bytes, str, str]:
    """Fetch a public URL with manual redirects. Returns (body, final_url, content_type)."""
    current = url.strip()
    headers = {"User-Agent": "PhotoPainter/1.1 (+safe-fetch)", "Accept": "*/*"}
    with httpx.Client(follow_redirects=False, trust_env=False, timeout=httpx.Timeout(timeout, connect=min(4.0, timeout)), headers=headers) as client:
        for hop in range(max_redirects + 1):
            validate_public_url(current, allow_http=allow_http)
            with client.stream("GET", current) as resp:
                if resp.status_code in (301, 302, 303, 307, 308):
                    if hop >= max_redirects:
                        raise URISafetyError("too many redirects")
                    loc = resp.headers.get("location")
                    if not loc:
                        raise URISafetyError("redirect without location")
                    current = urljoin(current, loc)
                    continue
                if resp.status_code < 200 or resp.status_code >= 300:
                    raise URISafetyError(f"upstream returned HTTP {resp.status_code}")
                chunks: list[bytes] = []
                total = 0
                for chunk in resp.iter_bytes():
                    total += len(chunk)
                    if total > max_bytes:
                        raise URISafetyError("upstream response too large")
                    chunks.append(chunk)
                return b"".join(chunks), str(resp.url), resp.headers.get("content-type", "application/octet-stream")
    raise URISafetyError("redirect loop")
