#!/usr/bin/env python3
"""Reproducible, dependency-light build for the PhotoPainter Android console.

The shell is a plain Android SDK app (no Gradle, no AndroidX, no third-party
libraries). This script drives the Android build-tools directly:

    aapt2 compile -> aapt2 link -> javac -> d8 -> package dex
        -> zipalign -> apksigner sign -> zipalign/apksigner/aapt2 verification

Usage (from the repository root):

    python android/build.py

Configuration is read from android/local.properties (gitignored):

    app.base_url=https://<your-photopainter-host>:11400/
    sdk.dir=C:\\path\\to\\android-sdk        (or ANDROID_SDK_ROOT / ANDROID_HOME)
    jdk.dir=C:\\path\\to\\jdk-17              (or JAVA_HOME)
    signing.config=C:\\path\\to\\keystore.json

Command-line flags (--base-url, --sdk-root, --java-home, --signing-config,
--ks, --ks-key-alias, --ks-pass, --key-pass) override the properties file.
Secrets are passed to apksigner through environment variables and are never
printed. Build outputs go to android/build (intermediates) and android/dist
(signed APK, latest.json, download page); both are gitignored.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parent
SRC = ROOT / "app" / "src" / "main"
BUILD = ROOT / "build"
DIST = ROOT / "dist"
SITE_TEMPLATE = ROOT / "site" / "index.html"
VERSION_FILE = ROOT / "version.json"

PACKAGE = "com.photopainter.console"
APP_LABEL = "PhotoPainter"
MIN_SDK = 26
TARGET_SDK = 34
PREFERRED_BUILD_TOOLS = "34.0.0"
PREFERRED_PLATFORM = "android-34"
EXPECTED_PERMISSIONS = {
    "android.permission.INTERNET",
    "android.permission.ACCESS_NETWORK_STATE",
    "android.permission.REQUEST_INSTALL_PACKAGES",
}


class BuildError(Exception):
    pass


def log(message: str) -> None:
    print(message, flush=True)


def read_properties(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or line.startswith("!"):
            continue
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip().replace("\\\\", "\\")
    return values


def run(cmd: list, label: str, *, env: dict | None = None, cwd: Path | None = None,
        check: bool = True) -> subprocess.CompletedProcess:
    cmd = [str(part) for part in cmd]
    proc = subprocess.run(
        cmd,
        cwd=str(cwd or ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    output = (proc.stdout or "").strip()
    if check and proc.returncode != 0:
        raise BuildError(f"{label} failed (exit {proc.returncode}):\n{output[-6000:]}")
    return proc


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build and sign the PhotoPainter Android console APK.")
    parser.add_argument("--base-url", help="Cloud console origin, e.g. https://your-host:11400/ (default: app.base_url in local.properties)")
    parser.add_argument("--sdk-root", help="Android SDK root (contains build-tools and platforms)")
    parser.add_argument("--java-home", help="JDK 17 home")
    parser.add_argument("--signing-config", help="JSON file with keystore, alias, store_password, key_password")
    parser.add_argument("--ks", help="Release keystore path (instead of --signing-config)")
    parser.add_argument("--ks-key-alias", help="Release key alias (default: photopainter)")
    parser.add_argument("--ks-pass", help="Keystore password (prefer env PP_KS_PASS or --signing-config)")
    parser.add_argument("--key-pass", help="Key password (prefer env PP_KEY_PASS or --signing-config)")
    return parser.parse_args()


def normalize_base_url(raw: str) -> str:
    raw = (raw or "").strip()
    if not raw:
        raise BuildError("No app base URL configured. Set app.base_url in android/local.properties or pass --base-url.")
    parts = urlsplit(raw)
    if parts.scheme.lower() != "https":
        raise BuildError("app.base_url must use https (the app forbids cleartext traffic)")
    if not parts.hostname or not parts.netloc:
        raise BuildError("app.base_url must include a host")
    if parts.username is not None or parts.password is not None:
        raise BuildError("app.base_url must not contain credentials")
    if parts.query or parts.fragment:
        raise BuildError("app.base_url must not contain a query string or fragment")
    if parts.path not in ("", "/"):
        raise BuildError("app.base_url must be an origin (path is only '/')")
    if not re.fullmatch(r"[A-Za-z0-9.\-:\[\]]+", parts.netloc):
        raise BuildError("app.base_url has unexpected characters in its host/port")
    return f"https://{parts.netloc}/"


def load_version() -> tuple[str, int, list[str]]:
    try:
        data = json.loads(VERSION_FILE.read_text(encoding="utf-8"))
    except Exception as exc:
        raise BuildError(f"Cannot read {VERSION_FILE}: {exc}")
    name = str(data.get("version_name", "")).strip()
    try:
        code = int(data.get("version_code", 0))
    except Exception:
        code = 0
    if not re.fullmatch(r"[0-9A-Za-z._-]{1,32}", name):
        raise BuildError("version.json version_name must match [0-9A-Za-z._-]{1,32}")
    if not (1 <= code <= 2_100_000_000):
        raise BuildError("version.json version_code must be a positive 32-bit integer")
    notes = data.get("release_notes", [])
    if not isinstance(notes, list) or not all(isinstance(n, str) and n.strip() for n in notes):
        raise BuildError("version.json release_notes must be a list of non-empty strings")
    return name, code, [n.strip() for n in notes]


def find_build_tools(sdk: Path) -> Path:
    base = sdk / "build-tools"
    preferred = base / PREFERRED_BUILD_TOOLS
    if preferred.is_dir():
        return preferred
    if base.is_dir():
        candidates = sorted((p for p in base.iterdir() if p.is_dir()), key=lambda p: p.name, reverse=True)
        if candidates:
            return candidates[0]
    raise BuildError(f"Android build-tools not found under {base}; install build-tools {PREFERRED_BUILD_TOOLS}.")


def find_platform(sdk: Path) -> Path:
    jar = sdk / "platforms" / PREFERRED_PLATFORM / "android.jar"
    if jar.is_file():
        return jar
    platforms = sdk / "platforms"
    if platforms.is_dir():
        for candidate in sorted(platforms.iterdir(), reverse=True):
            jar = candidate / "android.jar"
            if jar.is_file():
                return jar
    raise BuildError(f"Android platform {PREFERRED_PLATFORM} (android.jar) not found under {platforms}.")


def load_signing(args: argparse.Namespace, local: dict[str, str]) -> dict[str, str]:
    config_path = args.signing_config or os.environ.get("PP_SIGNING_CONFIG") or local.get("signing.config")
    config: dict[str, str] = {}
    config_dir = ROOT
    if config_path:
        path = Path(config_path).expanduser()
        if not path.is_absolute():
            path = ROOT / path
        if not path.is_file():
            raise BuildError(f"Signing config not found: {path}")
        try:
            config = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise BuildError(f"Cannot parse signing config: {exc}")
        config_dir = path.parent
    if args.ks:
        config["keystore"] = args.ks
    if args.ks_key_alias:
        config["alias"] = args.ks_key_alias
    if args.ks_pass or os.environ.get("PP_KS_PASS"):
        config["store_password"] = args.ks_pass or os.environ.get("PP_KS_PASS")
    if args.key_pass or os.environ.get("PP_KEY_PASS"):
        config["key_password"] = args.key_pass or os.environ.get("PP_KEY_PASS")
    if not config.get("keystore"):
        raise BuildError("No release signing config. Pass --signing-config or --ks (see android/README.md).")
    keystore = Path(config["keystore"]).expanduser()
    if not keystore.is_absolute():
        keystore = config_dir / keystore
    if not keystore.is_file():
        raise BuildError(f"Release keystore not found: {keystore}")
    alias = str(config.get("alias") or "photopainter")
    store_password = str(config.get("store_password") or "")
    key_password = str(config.get("key_password") or store_password)
    if not store_password or not key_password:
        raise BuildError("Signing config must provide store_password and key_password (or use PP_KS_PASS / PP_KEY_PASS).")
    return {
        "keystore": str(keystore),
        "store_type": str(config.get("store_type") or "PKCS12"),
        "alias": alias,
        "store_password": store_password,
        "key_password": key_password,
    }


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def human_size(size: int) -> str:
    if size < 1024:
        return f"{size} B"
    if size < 1024 * 1024:
        return f"{size / 1024:.0f} KB"
    return f"{size / (1024 * 1024):.2f} MB"


def java_escape(value: str) -> str:
    out = []
    for ch in value:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ord(ch) < 0x20 or ord(ch) > 0x7E:
            out.append("\\u%04x" % ord(ch))
        else:
            out.append(ch)
    return "".join(out)


def build() -> None:
    args = parse_args()
    local = read_properties(ROOT / "local.properties")
    version_name, version_code, notes = load_version()
    base_url = normalize_base_url(
        args.base_url or os.environ.get("PP_APP_BASE_URL") or local.get("app.base_url", "")
    )
    base_parts = urlsplit(base_url)
    base_port = base_parts.port or 443
    base_display = f"https://<configured-host>:{base_port}/"

    sdk_value = args.sdk_root or os.environ.get("ANDROID_SDK_ROOT") or os.environ.get("ANDROID_HOME") or local.get("sdk.dir")
    java_value = args.java_home or os.environ.get("JAVA_HOME") or local.get("jdk.dir")
    if not sdk_value:
        raise BuildError("Android SDK not configured. Set sdk.dir in android/local.properties or ANDROID_SDK_ROOT.")
    if not java_value:
        raise BuildError("JDK not configured. Set jdk.dir in android/local.properties or JAVA_HOME.")
    sdk = Path(sdk_value).expanduser()
    jdk = Path(java_value).expanduser()
    ext = ".exe" if os.name == "nt" else ""

    javac = jdk / "bin" / f"javac{ext}"
    java = jdk / "bin" / f"java{ext}"
    for required in (javac, java):
        if not required.is_file():
            raise BuildError(f"JDK tool not found: {required}")
    build_tools = find_build_tools(sdk)
    aapt2 = build_tools / f"aapt2{ext}"
    zipalign = build_tools / f"zipalign{ext}"
    d8_jar = build_tools / "lib" / "d8.jar"
    apksigner_jar = build_tools / "lib" / "apksigner.jar"
    for required in (aapt2, zipalign, d8_jar, apksigner_jar):
        if not required.is_file():
            raise BuildError(f"Android build-tools file not found: {required}")
    android_jar = find_platform(sdk)
    signing = load_signing(args, local)

    log("PhotoPainter Android console build")
    log(f"  version: {version_name} (versionCode {version_code}), minSdk {MIN_SDK}, targetSdk {TARGET_SDK}")
    log(f"  base URL: {base_display} (HTTPS enforced)")
    log(f"  build-tools: {build_tools.name}; platform: {android_jar.parent.name}; JDK: {jdk.name}")

    # Clean only generated directories under android/.
    if BUILD.exists():
        shutil.rmtree(BUILD)
    if DIST.exists():
        shutil.rmtree(DIST)
    BUILD.mkdir(parents=True, exist_ok=True)
    (BUILD / "gen").mkdir()
    gen_java = BUILD / "generated_src" / "com" / "photopainter" / "console"
    gen_java.mkdir(parents=True)
    classes_dir = BUILD / "classes"
    classes_dir.mkdir()
    dex_dir = BUILD / "dex"
    dex_dir.mkdir()

    # 1. Manifest: fill version attributes from version.json.
    manifest_src = (SRC / "AndroidManifest.xml").read_text(encoding="utf-8")
    manifest = (
        manifest_src
        .replace("{@BUILD_VERSION_CODE@}", str(version_code))
        .replace("{@BUILD_VERSION_NAME@}", version_name)
    )
    if "{@BUILD_" in manifest:
        raise BuildError("Unresolved manifest placeholder")
    manifest_path = BUILD / "AndroidManifest.xml"
    manifest_path.write_text(manifest, encoding="utf-8")

    # 2. Generated config: the production origin lives only in the built APK,
    #    never in tracked source. The base URL is validated as HTTPS above.
    (gen_java / "AppRuntimeConfig.java").write_text(
        "package com.photopainter.console;\n\n"
        "/** Generated by android/build.py from local.properties; do not commit. */\n"
        "final class AppRuntimeConfig {\n"
        f'    static final String BASE_URL = "{java_escape(base_url)}";\n'
        "    private AppRuntimeConfig() {}\n"
        "}\n",
        encoding="utf-8",
    )

    # 3. Resources.
    log("[1/7] aapt2 compile resources")
    compiled_res = BUILD / "compiled-res.zip"
    run([aapt2, "compile", "--dir", SRC / "res", "-o", compiled_res], "aapt2 compile")

    log("[2/7] aapt2 link resources")
    base_apk = BUILD / "base-unaligned.apk"
    run([
        aapt2, "link",
        "-o", base_apk,
        "-I", android_jar,
        "--manifest", manifest_path,
        "-R", compiled_res,
        "--java", BUILD / "gen",
        "--auto-add-overlay",
    ], "aapt2 link")
    r_java = BUILD / "gen" / "com" / "photopainter" / "console" / "R.java"
    if not r_java.is_file():
        raise BuildError("aapt2 did not generate R.java")

    # 4. Java compile.
    log("[3/7] javac (Java 8 source, android.jar)")
    sources = sorted((SRC / "java").rglob("*.java"))
    sources += sorted((BUILD / "gen").rglob("*.java"))
    sources += [gen_java / "AppRuntimeConfig.java"]
    compile_cmd = [
        javac, "-encoding", "UTF-8", "--release", "8", "-g",
        "-classpath", android_jar,
        "-d", classes_dir,
    ] + sources
    run(compile_cmd, "javac")

    # 5. D8 -> classes.dex.
    log("[4/7] d8 classes.dex")
    class_files = sorted(classes_dir.rglob("*.class"))
    if not class_files:
        raise BuildError("No compiled classes")
    run([
        java, "-Xmx1024M", "-cp", d8_jar, "com.android.tools.r8.D8",
        "--release", "--min-api", str(MIN_SDK), "--lib", android_jar,
        "--output", dex_dir,
    ] + class_files, "d8")
    dex_file = dex_dir / "classes.dex"
    if not dex_file.is_file() or dex_file.stat().st_size == 0:
        raise BuildError("d8 did not produce classes.dex")

    # 6. Add classes.dex to the resource APK, align, sign.
    log("[5/7] package, zipalign, apksigner sign")
    unsigned_apk = BUILD / "unsigned-unaligned.apk"
    shutil.copy2(base_apk, unsigned_apk)
    with zipfile.ZipFile(unsigned_apk, "a", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.write(dex_file, "classes.dex")
    aligned_apk = BUILD / "unsigned-aligned.apk"
    run([zipalign, "-f", "-p", "4", unsigned_apk, aligned_apk], "zipalign")

    output_name = f"photopainter-console-{version_name}.apk"
    signed_apk = BUILD / output_name
    sign_env = os.environ.copy()
    sign_env["PP_KS_PASS"] = signing["store_password"]
    sign_env["PP_KEY_PASS"] = signing["key_password"]
    run([
        java, "-Xmx1024M", "-jar", apksigner_jar, "sign",
        "--ks", signing["keystore"],
        "--ks-type", signing["store_type"],
        "--ks-key-alias", signing["alias"],
        "--ks-pass", "env:PP_KS_PASS",
        "--key-pass", "env:PP_KEY_PASS",
        "--v2-signing-enabled", "true",
        "--v3-signing-enabled", "true",
        "--v4-signing-enabled", "false",
        "--out", signed_apk,
        aligned_apk,
    ], "apksigner sign", env=sign_env)
    if not signed_apk.is_file():
        raise BuildError("apksigner did not produce an APK")

    # 7. Verify: signature, alignment, manifest/badging, archive contents.
    log("[6/7] verify signature, alignment, manifest and contents")
    verify = run([java, "-jar", apksigner_jar, "verify", "--verbose", "--print-certs", signed_apk],
                 "apksigner verify")
    verify_out = verify.stdout or ""
    # minSdk is 26 (Android 8.0), where APK Signature Scheme v2 is fully
    # supported; v3 adds key-rotation protection on Android 9+. v1 (JAR
    # signing) is only needed for Android 6.x and older, which we don't target.
    required_schemes = ["Verified using v2 scheme (APK Signature Scheme v2): true",
                        "Verified using v3 scheme (APK Signature Scheme v3): true"]
    for scheme in required_schemes:
        if scheme not in verify_out:
            raise BuildError(f"Signature verification did not report: {scheme}")
    match = re.search(r"Signer #1 certificate SHA-256 digest:\s*([0-9a-fA-F:]+)", verify_out)
    if not match:
        raise BuildError("Could not read signer certificate SHA-256 digest")
    signer_sha256 = match.group(1).replace(":", "").lower()

    align = run([zipalign, "-c", "-p", "4", signed_apk], "zipalign check", check=False)
    if align.returncode != 0:
        raise BuildError("Signed APK is not zipaligned:\n" + (align.stdout or "")[-2000:])

    badging_proc = run([aapt2, "dump", "badging", signed_apk], "aapt2 dump badging")
    badging = badging_proc.stdout or ""
    expected_bits = [
        f"package: name='{PACKAGE}' versionCode='{version_code}' versionName='{version_name}'",
        f"sdkVersion:'{MIN_SDK}'",
        f"targetSdkVersion:'{TARGET_SDK}'",
        f"application-label:'{APP_LABEL}'",
        "launchable-activity: name='com.photopainter.console.MainActivity'",
    ]
    for bit in expected_bits:
        if bit not in badging:
            raise BuildError(f"Badging check failed; missing: {bit}")

    perms_proc = run([aapt2, "dump", "permissions", signed_apk], "aapt2 dump permissions")
    perms: set[str] = set()
    for line in (perms_proc.stdout or "").splitlines():
        found = re.search(r"uses-permission: name='([^']+)'", line)
        if found:
            perms.add(found.group(1))
    if perms != EXPECTED_PERMISSIONS:
        raise BuildError(f"Unexpected APK permissions: {sorted(perms)}")

    with zipfile.ZipFile(signed_apk) as archive:
        bad = archive.testzip()
        if bad is not None:
            raise BuildError(f"APK zip CRC failure at {bad}")
        names = set(archive.namelist())
    for required_entry in ("AndroidManifest.xml", "resources.arsc", "classes.dex"):
        if required_entry not in names:
            raise BuildError(f"APK is missing {required_entry}")
    if not any(name.startswith("res/") for name in names):
        raise BuildError("APK is missing compiled resources")
    if any(name.endswith(".java") or name.endswith(".kt") for name in names):
        raise BuildError("APK unexpectedly contains source files")

    size = signed_apk.stat().st_size
    sha256 = sha256_file(signed_apk)
    published = datetime.now(timezone.utc).replace(microsecond=0)
    published_at = published.isoformat().replace("+00:00", "Z")
    published_date = published.strftime("%Y-%m-%d")
    notes_text = "\n".join("• " + note for note in notes)

    manifest_json = {
        "schema": 1,
        "package": PACKAGE,
        "versionName": version_name,
        "versionCode": version_code,
        "minSdk": MIN_SDK,
        "apkUrl": output_name,
        "size": size,
        "sha256": sha256,
        "signerSha256": signer_sha256,
        "publishedAt": published_at,
        "notes": notes_text,
    }

    # 8. Publishable output directory.
    log("[7/7] write dist artifacts")
    DIST.mkdir(parents=True, exist_ok=True)
    shutil.copy2(signed_apk, DIST / output_name)
    stable_apk = DIST / "photopainter-console.apk"
    shutil.copy2(signed_apk, stable_apk)
    (DIST / "latest.json").write_text(
        json.dumps(manifest_json, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    template = SITE_TEMPLATE.read_text(encoding="utf-8")
    replacements = {
        "{{VERSION_NAME}}": html.escape(version_name),
        "{{VERSION_CODE}}": str(version_code),
        "{{APK_FILE}}": html.escape(output_name),
        "{{APK_SIZE_LABEL}}": html.escape(human_size(size)),
        "{{APK_SIZE_BYTES}}": str(size),
        "{{SHA256}}": sha256,
        "{{SIGNER_SHA256}}": signer_sha256,
        "{{PUBLISHED_AT}}": published_at,
        "{{PUBLISHED_DATE}}": published_date,
        "{{MIN_SDK_LABEL}}": "Android 8.0",
        "{{RELEASE_NOTES_HTML}}": "\n".join(f"<li>{html.escape(note)}</li>" for note in notes),
    }
    site_html = template
    for key, value in replacements.items():
        site_html = site_html.replace(key, value)
    if re.search(r"\{\{[A-Z0-9_]+\}\}", site_html):
        raise BuildError("Unresolved placeholder in download page template")
    (DIST / "index.html").write_text(site_html, encoding="utf-8")

    log("")
    log("BUILD OK")
    log(f"  APK: {DIST / output_name}")
    log(f"  Stable alias: {stable_apk}")
    log(f"  Size: {size} bytes ({human_size(size)})")
    log(f"  SHA-256: {sha256}")
    log(f"  Signer cert SHA-256: {signer_sha256}")
    log(f"  Version: {version_name} / versionCode {version_code} / minSdk {MIN_SDK} / targetSdk {TARGET_SDK}")
    log(f"  Signature: v2+v3 verified; zipalign 4-byte verified; permissions = {', '.join(sorted(perms))}")
    log(f"  Manifest: {DIST / 'latest.json'}")
    log(f"  Download page: {DIST / 'index.html'}")


def main() -> int:
    try:
        build()
        return 0
    except BuildError as exc:
        print(f"BUILD FAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
