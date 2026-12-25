# PhotoPainter Cloud mode — firmware notes and recovery

> **2026-12-25 update:** The storage-card photo library is now implemented and exercised on the physical ESP32-S3 board through an isolated local HTTPS backend. See [储存卡照片库实施与实机验收](../docs/PhotoPainter-储存卡照片库实施与实机验收.md) and the [production deployment record](../docs/PhotoPainter-20261225-生产部署记录.md). In short: on-demand SD-over-SPI with RAII leases replaced the crashing four-bit high-speed path; the 16 KB main-task stack overflow risk from cache-entry arrays was removed; explicit `target:"library"` uploads use a separate 128-entry durable library; the device reports real card capacity and platform file facts; `card` acks and `storage.delete` / `storage.clear` are handled. Only the private `/sdcard/photo_cloud/library/` index/files are managed. The 2026-12-23 status/known-limitations text below is historical and its “SD caching disabled in cloud mode” statement is superseded. Long-term/power-loss/battery-delivery limits remain.

## Status and scope

Cloud mode is integrated into the ESP-IDF 6.1 / ESP32-S3 PhotoPainter firmware as
NVS mode `5`. It adds device pairing, authenticated sync, signed E6R1 photo
delivery, audio delivery, physical key and operational sound cues, commands and
signed A/B OTA with rollback. **Offline SD caching is disabled in the current
`2.6.1-cloud.1` release** because of the boot-stability tradeoff documented
below; native firmware modes still mount SD normally, and existing XiaoZhi AI
is unchanged.

**Verification status (2026-12-23).** The current `2.6.1-cloud.1` build
(`20261223.2`) compiles, its host suite passes (155 tests), and it was
USB-app-flashed at `0x20000` without touching the bootloader, NVS or SD card.
Serial boot reached `cloud_app: cloud app start fw=2.6.1-cloud.1` and
`cloud_sound: cues ready: 9 motifs, volume=80`, then a normal sync. The
device kept reporting syncs and remained up for more than 10 minutes after
the flash. The preceding no-SD diagnostic build completed two real e-paper
plan refreshes (`50ae36c6…`, `ad37eeab…`) and an applied-plan ack; the final
flash was not given a new plan, so the last physical refresh before writing
this note is the 02:16 local refresh from that diagnostic build.

Earlier on the bench the user confirmed the Chinese confirmation and
provisioning screens and that a phone camera scanning the e-paper Wi-Fi QR
joins the temporary hotspot. **Audible speaker output, the microphone /
XiaoZhi AI end-to-end path, display timing and raw palette detail, SD-cache
operation (disabled), PMIC/Deep-sleep behaviour and OTA rollover still need
human/bench validation.** See
[Known limitations and untested paths](#known-limitations-and-untested-paths).

## Build

From `firmware/`, in an activated ESP-IDF 6.1 environment:

```powershell
idf.py build
```

The checked-in defaults select the custom 16 MB layout
(`partitions/v2/16m_cloud.csv`), enable bootloader/app rollback and disable the
`BOOTLOADER_SKIP_VALIDATE_*` shortcuts. Main artifacts:

| Artifact | Flash offset | Notes |
| --- | ---: | --- |
| `build/bootloader/bootloader.bin` | `0x0` | Rollback-aware bootloader |
| `build/partition_table/partition-table.bin` | `0x8000` | Cloud 16 MB layout |
| `build/ota_data_initial.bin` | `0xd000` | Initial slot selection |
| `build/xiaozhi.bin` | `0x20000` (`ota_0`) | Cloud app, must fit `0x5F0000` |
| `build/generated_assets.bin` | `0xC00000` (`assets`) | Up to `0x400000` |

`nvs` is at `0x9000..0xCFFF`; `otadata` is `0xD000..0xEFFF`; the two app slots
are `ota_0` (`0x20000`, `0x5F0000`) and `ota_1` (`0x610000`, `0x5F0000`).
The USB first-flash tool deliberately does not write NVS.

### Firmware identity and OTA version

Kconfig options under **PhotoPainter Cloud** define the reported identity:

- `CONFIG_CLOUD_FIRMWARE_VERSION` (default `2.6.1-cloud.1`)
- `CONFIG_CLOUD_FIRMWARE_BUILD` (default `20261223.2`)

They are reported in enrollment and sync `firmware.version/build` and are used
for OTA same-version/downgrade decisions. **Set the version for every release
and publish the uploaded image with exactly the same manifest version.**
Overrides normally live in `sdkconfig`; defaults are in `sdkconfig.defaults`.
After changing Kconfig values, run `idf.py reconfigure` (or a clean build) and
confirm the generated `build/config/sdkconfig.h`.

## Boot stability and SD tradeoff (2.6.1-cloud.1)

An earlier cloud build that still mounted SD boot-looped on the gift board:
every boot reached `cloud_wifi: net init: before esp_wifi_start` and then
panicked with `IllegalInstruction` at `PC 0x382d3564`, immediately before the
cloud app could start. The investigation found:

- the app partition read back byte-for-byte identical to the build; the RF/PHY
  calibration data at `0xf000` matched the pre-cloud 16 MiB backup;
- erasing NVS temporarily (then restoring the exact backup) did not change the
  crash, so corrupt tokens/NVS data were not the cause;
- disabling **only** the optional cloud-mode SD mount in `User_Mode_init`
  removed the crash. The diagnostic no-SD build booted, synced, painted two
  real plans, and stayed stable for repeated syncs; the final no-SD build
  likewise booted and synced.

The change is deliberately scoped: `User_Mode_init` returns before creating
`CustomSDPort` when the saved mode is cloud (`5`); native modes still run the
normal SD initialization. In the current release `SDPort` is therefore
`nullptr` in cloud mode, so SD-cache writes, prefetch, offline cache cycling
and cache cleanup have no mounted volume and are skipped. Cloud content still
arrives over HTTPS at each sync.

**Root cause is not proven.** The evidence isolates SD initialization/FATFS
activity after cloud cache writes as the trigger on this board, but does not
identify a specific SDMMC/FATFS/driver defect or prove that every SD card is
affected. Do not describe this as a fixed SD driver. Restoring cloud offline
cache requires first reproducing and fixing the underlying crash in a separate
bench investigation.

## USB backup, first flash and restore

`tools/cloud_flash.py` is an explicit safety wrapper around esptool. It needs a
Python with esptool; the ESP-IDF export environment is recommended. Use real
serial-port and private-directory values in place of the placeholders below.
The backed-up flash contains Wi-Fi credentials and device tokens: keep it
outside git and do not share it.

```powershell
# 1. Mandatory restore point. Reads all 16 MiB and writes a SHA-256 sidecar.
python tools/cloud_flash.py --port <SERIAL_PORT> backup --out-dir <PRIVATE_BACKUP_DIR>

# 2. First cloud flash. Refuses without the verified full backup and --yes.
python tools/cloud_flash.py --port <SERIAL_PORT> flash `
  --backup-file <PRIVATE_BACKUP_DIR>/photopainter-flash-16m.bin --yes

# 3. Erase and restore the complete pre-cloud image, if needed.
python tools/cloud_flash.py --port <SERIAL_PORT> restore `
  --backup-file <PRIVATE_BACKUP_DIR>/photopainter-flash-16m.bin --yes
```

The script verifies the backup is exactly 16 MiB and, when present, matches its
`.bin.json` SHA-256 metadata. `flash` parses the built partition table and
refuses if the cloud layout or image sizes are wrong. It writes only the five
offsets above and **preserves NVS**, so existing Wi-Fi and cloud credentials
survive a USB reflash. It supports esptool 4 and 5 and defaults to the IDF
Python environment when `IDF_PYTHON_ENV_PATH` is set. `CLOUD_SERIAL_PORT` and
`CLOUD_BACKUP_DIR` can replace the port/backup options.

The stock layout used different app/asset offsets. A stock restore therefore
needs the complete backup taken **before the first cloud flash**; writing a
stock app alone over this layout is not supported. The backup and flash
subcommands have been exercised on the 16 MB board; the restore subcommand has
not.

## First setup and pairing

The base URL is empty by default. With no URL/token the frame shows a Chinese
setup screen; hold **KEY** to open the on-device setup confirmation, then
long-press **KEY** again within 20 seconds. **BOOT short** cancels. Confirmation
starts a temporary Wi-Fi access point with a random password (valid for up to
10 minutes). The e-paper provisioning screen is in Chinese and shows:

- a standard Wi-Fi join QR (`WIFI:T:WPA;S:<SSID>;P:<password>;;`) that a phone
  camera can scan to join the temporary hotspot;
- the hotspot SSID and random password in large text, plus
  `http://192.168.4.1`;
- the next steps and `长按 KEY 3 秒可取消并重启`.

The local portal at `http://192.168.4.1` uses Chinese labels, hints,
validation errors and saved page. Enter the home Wi-Fi credentials and the
HTTPS backend URL; saving restarts the frame and keeps an existing device
token. On battery-limited setups the setup screen remains displayed while
waiting; the portal is a local provisioning path only.

All cloud-mode overlays (setup, confirmation, provisioning, pairing, paired,
errors, update verification and battery) are drawn with an embedded Noto Sans
SC bitmap subset. `tools/gen_cloud_ui_font.py` regenerates the glyph table from
the on-screen strings; `cloud_ui_screens.cpp` and `cloud_ui_draw.cpp` are pure
drawing code that host tests render directly, while `cloud_display.cpp` only
adds the panel lock and commit wrapper. License and font notice:
[`components/cloud_mode/FONT_NOTICE.md`](components/cloud_mode/FONT_NOTICE.md).

When no device token is stored, the firmware calls `/device/v1/enroll`, stores
the pending enrollment, and displays the QR code, claim URL and pairing code.
It polls `/device/v1/enroll/status` until the account claims it; a claimed
response carries the one-time device token. Enrollment expires after 10
minutes (the device requests a fresh code after an expiry response). HTTP 409
(already bound) backs off for 60 seconds instead of burning the enrollment
rate limit; HTTP 429 honors the server's retry hint within a bounded 5–120
second wait.

On a sync/ack `401`, `DEVICE_REVOKED` or `AUTH_INVALID` clears the unusable
local token and acks, then the device can enroll again. After a server-side
unbind the backend frees the hardware UID, so a new enrollment succeeds. There
is **no on-device factory-reset gesture** and no automatic NVS erase: server
unbind, then re-pair, is the supported recovery. Erasing NVS is a manual
esptool decision and removes credentials.

Namespaces: cloud state/auth use `ppcloud`/`ppauth`, Wi-Fi reuses the stock
`wifi` namespace, and mode selection/migration uses the stock `PhotoPainter`
namespace. Migration writes the legacy mode value before setting the cloud
marker; a failure leaves the migration retryable. Legacy numeric NVS modes are
still present for the stock firmware, but the cloud UI does not offer a switch
back to them.

## Sync, display and cache

All API/media calls require HTTPS with the ESP-IDF certificate bundle and
common-name checking; HTTP redirects are not followed. The device syncs the
wall clock by SNTP before HTTPS and refuses TLS without a plausible clock. The
endpoints are `/device/v1/enroll`, `/enroll/status`, `/sync`, `/ack`, and
`/render-jobs/{id}` (as applicable). Sync uses a unique
`request_id`; transport failures retry the same request body/id within
`api_request`, and the backend caches sync responses by that ID. Failure
backoff is bounded (30 s up to 900 s when the server gives no retry hint).

Display flow for an offered `E6R1` frame:

1. Require HTTPS, the exact 192,032-byte E6R1 frame (`32`-byte header +
   `192,000`-byte packed payload), exact download length, SHA-256 match and E6R1
   structure/CRC validation.
2. Commit the payload directly to the panel using the bounded-BUSY raw path in
   `components/port_bsp/display_bsp.cpp` (rotation 0, no mirror). The displayed
   image is only committed after validation; on any failure the old frame and
   saved display state are retained and a failed plan ack is sent.
3. Persist display state in NVS. In `2.6.1-cloud.1` cloud mode does not mount
   SD, so it does **not** store frames in `/sdcard/photo_cloud/cache/` and does
   not prefetch. The cache code is still present in the source tree, but
   `SDPort` is null and its readiness check returns false without performing SD
   I/O. In builds where SD is mounted, cached frames are bounded by
   `offline.cache_count` (1–20 entries); writes use a temporary file then a
   FatFs-compatible remove+rename, and prefetch uses a temporary PSRAM staging
   frame so it cannot clobber the stage buffer needed to restore overlays.

`E6R1` header/payload size and CRC rules are covered by host tests and generated
vectors (`tests/test_e6r1.py`, `tests/generate_vectors.py`). Pairing, setup,
battery and confirmation screens are local overlays; after an overlay the
firmware re-applies the saved frame from the staging buffer (or from SD cache
only in builds that mount SD, which the current release does not).
Battery/charging is read through the bounded PMIC helper and unknown readings
are reported as unavailable/null rather than invented.

The `offline.fallback: cycle_cached` path is retained in source, but with the
current no-SD cloud build there are no cache entries to cycle: physical
next/previous actions fall through to requesting a sync. `offline.enabled=false`
removes cache entries/index and disables prefetch whenever a cache volume is
mounted. A `cache.clear` command clears only the cloud cache directory/index
(not NVS display state or the panel image); in the current release it has no
mounted SD cache to clear and still acknowledges `ok` / `cleared: true`. The
last frame remains restorable from the staging buffer until another commit.

## Audio

Audio descriptors must be `format: "ogg_opus"`, HTTPS, 4 bytes–2 MiB, with a
matching SHA-256 and exact byte length. Clips are fetched into RAM, verified,
then played through the bounded codec wrapper.

- `play_when: "now"` is handled before the explicit configured display refresh
  (voice-only takeover/announcement). Its `attach_frame_id` is not required to
  match because it intentionally sounds without a new image.
- `play_when: "after_display"` runs after the display outcome and is skipped
  with `FRAME_MISMATCH` if a supplied attach frame is not the displayed frame;
  it is skipped with `AUTO_PLAY_DISABLED` when `audio.auto_play_photo_voice` is
  off for an attached photo voice.
- `play_when: "button"` is fetched/verified and retained as the latest replay
  clip but is not auto-played; it is acked `skipped` with `PLAY_ON_BUTTON` and
  can be played by the configured `play_voice` button action.
- Unknown/missing `play_when` fails with `AUDIO_DESCRIPTOR_INVALID`; with the
  speaker disabled, clips are acked `skipped`/`SPEAKER_DISABLED`. Malformed,
  expired, oversized or failed downloads are failed/acked with a token.

URL-clip playback is serialized on the main cloud task. There is no persisted
delivery queue beyond the latest stored clip and no microphone/voice-assistant
implementation. `mic_enabled` and the server's `prompt_tone` field are
accepted/stored for schema compatibility only; the local sound cues described
below are separate from that setting.

### Physical key and operational sound cues (2.6.1-cloud.1)

`cloud_sound` synthesizes nine short stereo S16 PCM motifs at 16 kHz on a
dedicated audio-cue task. Each motif is 0.10–0.62 s, uses 262–1568 Hz notes
with soft attack/release, and plays at fixed volume 80. Cues are queued
non-blockingly from button/UI/network paths and share the codec mutex with URL
clip playback, so they cannot overlap on the codec; the codec is still brought
up lazily on the first playback. Cue volume does not follow the server clip
volume, and cue playback is not gated by the URL-clip speaker setting.

| Physical / UI / network event | Cue (`cloud_sound_cue_t`) | Motif |
| --- | --- | --- |
| KEY long-press recognized, played while held | `CLOUD_SOUND_KEY_LONG` | 1047 Hz, 110 ms high blip |
| KEY or BOOT short press / double press handled | `CLOUD_SOUND_KEY_SHORT` | 1319 Hz, 115 ms mid blip |
| Provisioning confirmation screen is ready | `CLOUD_SOUND_CONFIRM_PROMPT` | falling 1175→880 Hz chime |
| Provisioning hotspot + Wi-Fi QR are ready | `CLOUD_SOUND_PROVISIONING_READY` | rising 784→988→1175 Hz |
| Wi-Fi credentials saved (restart path waits up to 3 s for the cue) | `CLOUD_SOUND_WIFI_OK` | rising 4-note phrase |
| Pairing QR is ready / account claimed the device | `CLOUD_SOUND_PAIRING_READY` / `CLOUD_SOUND_PAIRING_OK` | rising pair / 4-note fanfare |
| Provisioning failed / portal save rejected / confirmation cancelled or timed out | `CLOUD_SOUND_FAILED` / `CLOUD_SOUND_CANCELLED` | descending low / soft pair |

The KEY long cue is triggered from the button driver's timer callback via
`Custom_SetGP4LongCallback` and only enqueues — it never blocks the callback or
drives the codec there. KEY/BOOT short and double presses get the short blip in
`handle_buttons()` before dispatching their configured action, including when
the action is `nothing` or waits for the network. BOOT long is intentionally
hard-wired to no operation and gets no cue; the PWR key is not part of
cloud-mode button dispatch. These cues do not alter native XiaoZhi AI or the
stock audio paths.

Startup logs `cloud_sound: cues ready: 9 motifs, volume=80` once the task and
codec mutex are initialized; failure to initialize logs a warning and cloud
mode continues silent. Host tests (`tests/test_cloud_sound.py`) render every
motif from the pure synthesizer, check expected notes/envelopes/levels/unique
waveforms, and assert the firmware event wiring in source. **These are
synthesis and wiring checks only: actual audible output on the PhotoPainter
speaker and ES8311/codec playback have not been heard or measured.**

## Commands

The backend's actual allow-list is `cache.clear`, `display.refresh`,
`display.test_pattern`, `device.reboot` and `network.provision`. The firmware
accepts those names (plus the documented aliases `reboot` and
`provisioning.start`, and a diagnostic `diagnostics.ping`). Command IDs are
deduplicated in a bounded 16-entry RAM window. Results:

| Type | Firmware action | Ack result |
| --- | --- | --- |
| `cache.clear` | Clear cloud SD cache directory/index | `ok`, `cleared: true` |
| `display.refresh` | Redraw saved staging/cached frame if available; request an immediate sync | `ok`, `refreshed` boolean |
| `display.test_pattern` | Show six E6 colour bars for ~5 s, restore saved frame, request sync | `ok`, `shown: true`; or `failed` `DISPLAY_UNAVAILABLE` |
| `device.reboot` / `reboot` | Flush ack, short delay, restart | `ok`, `rebooting: true` |
| `network.provision` / `provisioning.start` | Ack then show the local confirmation; second KEY long runs the portal; BOOT short cancels | `ok`, `confirmation_required: true`, `timeout_ms: 20000` |
| `diagnostics.ping` | Return optional payload token plus RSSI/uptime/heap/PSRAM | `ok` |
| unknown / expired | No unsafe action | `failed` `UNSUPPORTED_COMMAND` / `expired` `COMMAND_EXPIRED` |

Provisioning is **never** started silently by a remote command: the physical
KEY confirmation and pairing-screen UX are still required. Command/config/plan
acks live in RAM only; a reboot before an ack flush can lose that ack (the
server's expiry/re-offer and idempotent repeats determine recovery). OTA trial
and rollback reports are persisted separately.

## Server settings support

`cloud_config_parse` validates a whole config object and only replaces the old
settings with defaults plus supported fields; on error it retains the previous
settings and acks `status: failed` with `CONFIG_UNSUPPORTED` or
`CONFIG_INVALID`. `schema_version` must be `1`; a bad version/schema is
rejected. A new config is acked `applied` only after `cloud_settings_save`
succeeds; save failure acks `CONFIG_PERSIST_FAILED` and keeps the old runtime
settings. The applied version is reported in sync state and persisted with the
settings blob.

Applied device fields:

- `buttons.KEY`/`BOOT` `short`, `double`, `long`: supported actions are
  `nothing`, `next`, `previous`, `play_voice`, `sync_now`, `show_battery`,
  `start_provisioning`. `start_provisioning` is accepted only as KEY long
  (always followed by physical confirmation). Unknown actions or
  `start_provisioning` in any other slot are rejected as unsupported/invalid.
  Keep KEY long mapped to `start_provisioning` if you need the physical
  post-provisioning gesture to reopen the Wi-Fi/URL portal: when no URL or
  device token is present the setup/pairing loop always allows KEY long to open
  confirmation, but once bound the normal button dispatch only does so when
  KEY long keeps that action. The server `network.provision` command still
  works (with the same confirmation) after a remap; otherwise NVS erase/manual
  recovery is required.
- `display.widgets.battery.mode`: `always`, `low_only`, `hidden` (stored;
  server-rendered frames carry the visual battery widget).
- `refresh.timezone`; `refresh.battery`/`refresh.usb` with `mode` in
  `interval|daily|manual`, `interval_minutes` 15–10080, and `daily_times`
  (1–12 valid `HH:MM` entries, required in daily mode). These are used for
  validation/persistence and fallback scheduling; the server's
  `next_sync_at` remains authoritative. The local fallback only uses fixed
  60-minute USB / 360-minute battery intervals (plus the `usb_realtime`
  60-second cap); it does not evaluate `daily_times` or `timezone` itself.
- `delivery.sleep_poll_minutes` (0/15/30/60/120/240/360) and `usb_realtime`.
  `airdrop_enabled` and `wake_for_reminders` are type-validated but are
  server-side policy/features not implemented as local transport/wakeup.
- `offline.enabled`, `cache_count` (1–20), `fallback: "cycle_cached"`.
- `audio.speaker_enabled`, `audio.auto_play_photo_voice`, `audio.volume`
  (0–100); `audio.prompt_tone` and `audio.mic_enabled` are type-validated and
  stored, but prompt tones and microphone capture are not implemented.

Server-side presentation/collection fields not applied locally are ignored
(display template/dither/brightness, playback sourcing, DND, content, AI
configuration). The backend should continue to send valid values for those
fields; the device is a server-rendered display, not a second rendering
engine. Missing optional sections keep defaults. Legacy/unknown extra settings
are tolerated for forward compatibility unless they are one of the fields above
with an invalid value or an unsupported action/policy.

## Signed OTA and rollback

USB flashing is described above; OTA uses the sync `ota` offer and the
backend release/rollout services. The trust anchor is the P-256 public key in
`keys/ota_public.pem`; the raw uncompressed point embedded in
`components/cloud_mode/cloud_ota.cpp` is asserted equal to that PEM by the host
tests. No signing private key is present in firmware.

The offer must have `signature_alg: "ES256"`, base64url `manifest_b64` and
`signature_b64` (the backend emits an ASN.1 DER ECDSA P-256/SHA-256 signature;
the firmware converts DER to fixed 64-byte `r||s` before PSA verification), and
the signed manifest must be the exact canonical, sorted-key, no-whitespace JSON
with these nine fields and no others:

`force`, `format` (`photopainter-ota-v1`), `hardware_model`
(`esp32s3-photopainter-e6`), `min_battery_percent`, `partition` (`ota_0` or
`ota_1`), `require_charging`, `sha256`, `size`, `version`.

The outer wrapper (`format`, `release_id`, `version`, `hardware_model`,
`partition`, `sha256`, `byte_size`, `min_battery_percent`, `require_charging`,
`force`, HTTPS `url`, optional `rollout_id`/`expires_at`/`release_notes`) must
agree with the signed values; a mismatch is rejected. The manifest signature is
checked before trusting manifest fields. The firmware additionally requires the
release's `partition` to be the *inactive* slot returned by
`esp_ota_get_next_update_partition`, the image to fit that slot, a non-downgrade
unless `force` allows it, and enough battery/charging per the manifest.
The backend must offer the image built for the inactive slot and report the
same version as `CONFIG_CLOUD_FIRMWARE_VERSION`; a mismatch is rejected/deferred
rather than forced.

**Backend release-version caveat (observed 2026-12-22):** the backend's
`compare_versions()` currently compares only the numeric `X.Y.Z` core. It
therefore treats `2.6.0-cloud.2` and `2.6.0-cloud.1` as equal and will not
offer that next build to a running `2.6.0-cloud.1` unless the release has
`force: true`; the firmware itself understands prerelease ordering and accepts
the newer `-cloud.2`. Either publish with `force` enabled (which also allows
re-applying the exact same version) or bump the numeric core, e.g.
`2.6.1-cloud.1`. The outer `release_notes` may be up to the backend's
2000-character limit; the firmware truncates this display-only field to its
160-byte local buffer and does not let it invalidate a signed offer.

On acceptance the firmware sends `downloading` progress, streams the exact
size, verifies SHA-256 and `esp_ota_end`, persists `trial_release_id/version`
**before** `esp_ota_set_boot_partition`, sends `verified` and `rebooting`, then
restarts. On failure it aborts and acks `failed`/`deferred` with an error token.

A pending-verify boot must complete network/TLS/clock/token work and a
successful cloud display commit before `maybe_finish_trial` marks the app valid
(`trial_ok`). A persisted outcome report survives the trial reboot/rollback; it
is retried rather than dropped on transport failure. If validation does not
finish within the 10-minute trial grace, or a forced failure path runs, the
device marks the slot invalid and rolls back (`rolled_back`), keeping the
previous slot. The bootloader must have rollback enabled (see Build). The trial
display marker is currently the generic successful cloud display commit, not a
dedicated new-frame end-to-end cryptographically distinct test.

## Tests and checks

```powershell
# Host tests: pure-C E6R1/utilities, cJSON+config parser (NVS stubbed),
# and the pure-C++ cloud overlay canvas (Zig compiles the host probe).
$env:ZIG = '<path-to-zig>';
python -m pytest firmware/tests -q
```

The host suite covers E6R1 headers/payload/CRC, URL/SHA/hex/base64url/semver/
time helpers, ECDSA DER→raw normalization, config defaults/validation/rejection
paths, the embedded OTA key/PEM fingerprint, and the cloud overlays:
`tests/test_cloud_ui.py` compiles the pure UI sources with Zig, renders exact
800x480 E6R1 staging buffers for the confirmation, provisioning, pairing and
setup screens, checks glyph coverage/layout regions, validates Wi-Fi join QR
payload escaping, and — when OpenCV is installed — decodes the Wi-Fi and
pairing QR codes from the rendered pixels. `tests/cloud_ui_harness.cpp` is the
host probe. `tests/host_stubs/` contains link-only NVS headers/stubs and is not
firmware code. The firmware build is a separate IDF compile/link check; host
tests do not exercise PSA, NVS, SD, the panel, codec, Wi-Fi, TLS sockets or
bootloader rollback.

After changing an on-screen string, refresh the embedded glyph table (needs
Pillow and the Noto Sans SC variable font; pass `--font` or set
`CLOUD_UI_FONT` if it is elsewhere):

```powershell
python firmware/tools/gen_cloud_ui_font.py
python firmware/tools/gen_cloud_ui_font.py --check
```

Latest local check (2026-12-23, ESP-IDF 6.1): full `idf.py build` completed
with exit 0 and no warnings from the cloud files. `xiaozhi.bin` is 4,207,168
bytes (SHA-256
`0e626fc4719cb73a4936375e4834b662bd55d4232501088c24c14387e3d4fcc0`;
about 32% free in `0x5F0000`), and `build/config/sdkconfig.h` reports
`CONFIG_CLOUD_FIRMWARE_VERSION "2.6.1-cloud.1"` and
`CONFIG_CLOUD_FIRMWARE_BUILD "20261223.2"`. Host suite: **155 passed**
(adjusted for the added short-key cue and its wiring check).

The final image was written app-only at `0x20000` on the 16 MB PhotoPainter
on `COM9`; the bootloader, NVS and SD card were not written. The new app was
backed up before flashing, and the earlier pre-cloud 16 MiB backup remains the
full recovery point. Post-flash serial boot showed:

```text
I (820) cloud_sound: cues ready: 9 motifs, volume=80
I (1340) cloud_wifi: net init: done
I (1340) cloud_app: cloud app start fw=2.6.1-cloud.1 partition=ota_0 token=1 trial=0
I (5760) cloud_app: sync ok; next_reason=scheduled_refresh
```

The platform API then reported the device with `firmware_version:
2.6.1-cloud.1`, `online: false`, `recently_synced: true` and no panic in
subsequent syncs. A 10-minute soak without opening the serial port reported
`uptime_s: 622` and consecutive `keep`/`ok` syncs every 61–62 s; no new plan
was issued, so `last_refresh_at` remained the 02:16 diagnostic-build paint.
On 2026-12-23 the user earlier confirmed on the bench that the Chinese
confirmation and provisioning screens appeared and that scanning the Wi-Fi QR
with a phone camera joined the temporary hotspot. Submitting the Chinese
portal form and persisting the resulting credentials remains a manual
end-to-end check.

## Known limitations and untested paths

- **Real-device verification is partial.** USB backup/app-flash, serial boot
  into Cloud mode, repeated HTTPS syncs, the Chinese confirmation/provisioning
  screens, two KEY long presses and phone-camera scanning of the Wi-Fi join QR
  have been exercised on the 16 MB board. Two real e-paper refreshes and an
  applied-plan ack came from the no-SD diagnostic build; the final
  `2.6.1-cloud.1` (`20261223.2`) build was verified booting, syncing and
  staying up, but it was not given a fresh display plan after its final flash.
  Portal form submission completion, display BUSY timing/orientation/raw E6
  palette detail, short/double key handling and GPIO wake, PMIC readings,
  SD/Flash cache on FAT (disabled in cloud mode for now), audio codec/Opus
  decoding, audible cue output, TLS/SNTP edge cases, NVS power cuts and OTA
  rollover still need bench validation. The bounded BSP changes
  (`display_bsp`, `button_bsp`, `codec_bsp`, `pmicpower/power_bsp`) are
  compile-verified unless noted above.
- **Sound cues are unverified on hardware audio.** The synthesizer, envelope,
  nine-motif table, queue/codec-mutex integration and event wiring are covered
  by host tests and compile in the final image; startup logs the nine motifs.
  Nobody has listened to the speaker output or measured loudness/tones on the
  ES8311. Cue volume is fixed at 80 (no UI/server setting) and bypasses the
  URL-clip speaker setting, so cues also sound when server clip playback is
  disabled; this release has no per-cue mute toggle.
- Trial validation is broad: any successful cloud display commit can set the
  marker, including an overlay screen, so it does not prove a newly downloaded
  E6 image rendered correctly. A dedicated frame-render self-test marker remains
  desirable.
- Non-OTA acks and seen-command IDs are RAM-only. A reboot/power loss before
  flushing an ack can drop it; delivery/expiry behaviour is server-driven.
  OTA trial/report persistence and config persistence-before-ack are
  implemented, but NVS failure modes are untested.
- **Repeated pending-plan offer observed (not fixed in this release).** On
  2026-12-23 the delivery log showed the same pending plan being offered on
  consecutive syncs (with duplicate `show` records) until its final `applied`
  ack was persisted; several different takeover/plan IDs were also created
  from repeated airdrops in that window. It is not yet determined whether the
  device's RAM-only acks / ack-persistence timing or backend pending-plan
  idempotency is responsible. It is documented as an open limitation; a fresh
  airdrop/ack-persistence regression on final firmware remains to be run.
- No on-device factory reset and no stock/cloud mode switch UI. There is no
  persisted audio queue/deduplication beyond the latest clip, no
  microphone/dictation, no server-defined prompt-tone implementation, and no
  local implementation of server-side airdrop/reminder/AI features. The local
  sound cues above are separate from the stored `audio.prompt_tone` field. The
  cloud UI does not expose stock modes.
- There is no WebSocket transport: sync advertises `capabilities.wss_hint:
  false`. Server WebSocket hints/`sync_now` cannot wake or push to the frame;
  commands and content become visible on the next scheduled HTTPS sync (the
  USB realtime path can cap that at 60 seconds when enabled, battery follows
  its schedule). The architecture protocol sketch's `wss_hint: true` is not
  implemented by this firmware.
- The backend must keep its release/rollout rules aligned with the signed
  manifest and slot selection described above. Firmware only accepts offers
  that pass the signed-file and inactive-slot checks.
- `tools/cloud_flash.py` backup and flash have been executed on hardware;
  its restore path and failure-injection paths have not been exercised on a
  real board.

For protocol/backend architecture see `docs/architecture/02-device-protocol-v1.md`
and `docs/adr/0003-firmware-partition-ota-rollback.md` in the repository.
