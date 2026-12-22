package com.photopainter.console;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.format.Formatter;
import android.util.Log;
import android.util.TypedValue;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Keeps the Android console in sync with the cloud without reinstalling the app:
 *
 * 1. Web console updates: the WebView loads the cloud-hosted responsive web app.
 *    A tiny fingerprint of the cloud index.html is checked when the app resumes;
 *    when it changed, the user can reload the current WebView in place.
 * 2. Android shell updates: /app/android/latest.json on the same origin describes
 *    a newer signed APK. We show an in-app prompt, download it over HTTPS with the
 *    app's cookie jar, verify its SHA-256 and hand it to the system package
 *    installer through the read-only UpdateApkProvider. Android always asks the
 *    user to confirm installing a sideloaded APK; no second manual download is
 *    needed, and data / WebView login cookies are preserved by an in-place upgrade.
 *
 * Network checks are deliberately best-effort: failing to fetch the manifest must
 * never interrupt normal use of the console.
 */
class UpdateManager {
    private static final String TAG = "PPUpdate";
    private static final String PREFS = "pp_android";
    private static final String KEY_LAST_CHECK = "last_check_ms";
    private static final String KEY_WEB_HASH = "web_hash";
    private static final String KEY_SNOOZE_CODE = "snooze_code";
    private static final String KEY_SNOOZE_UNTIL = "snooze_until";

    private static final long RESUME_CHECK_INTERVAL_MS = 10L * 60L * 1000L;
    private static final long APK_SNOOZE_MS = 24L * 60L * 60L * 1000L;
    private static final long MAX_APK_BYTES = 80L * 1024L * 1024L;
    private static final long MAX_MANIFEST_BYTES = 128L * 1024L;
    private static final long MAX_HTML_BYTES = 512L * 1024L;
    private static final String MIME_APK = "application/vnd.android.package-archive";

    private final Activity activity;
    private final WebView webView;
    private final SharedPreferences prefs;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private final String baseUrl;
    private final String baseHost;
    private final int basePort;
    private final long currentVersionCode;
    private final String currentVersionName;

    private volatile boolean destroyed;
    private volatile boolean downloadCancelled;

    private boolean resumed;
    private boolean checkInFlight;
    private boolean pageLoaded;
    private boolean downloadInFlight;
    private boolean awaitingInstallPermission;
    private boolean pausedSincePermissionRequest;
    private boolean settingsLaunched;
    private UpdateInfo pendingUpdate;
    private File pendingInstallApk;
    private UpdateInfo pendingInstallInfo;
    private String deferredWebHash;

    private AlertDialog activeDialog;
    private AlertDialog progressDialog;
    private ProgressBar progressBar;
    private TextView progressText;

    UpdateManager(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
        this.prefs = activity.getApplicationContext().getSharedPreferences(PREFS, Activity.MODE_PRIVATE);
        this.baseUrl = AppRuntimeConfig.BASE_URL;
        URL parsed;
        try {
            parsed = new URL(baseUrl);
        } catch (Exception e) {
            throw new IllegalStateException("Invalid app base URL", e);
        }
        this.baseHost = parsed.getHost();
        this.basePort = effectivePort(parsed);
        PackageInfo info = packageInfo();
        this.currentVersionCode = versionCodeOf(info);
        this.currentVersionName = info.versionName == null ? "1.0.0" : info.versionName;
    }

    // ------------------------------------------------------------------ lifecycle

    void onPageLoadStarted() {
        pageLoaded = false;
    }

    void onPageFinished(boolean success) {
        if (destroyed) {
            return;
        }
        pageLoaded = success;
        if (success) {
            // A freshly loaded page is the baseline; only resumes compare hashes.
            runCheck(true);
        }
    }

    void onResume() {
        if (destroyed) {
            return;
        }
        resumed = true;
        if (awaitingInstallPermission) {
            // Only evaluate after the activity actually returned from the system
            // "install unknown apps" screen, not on the resume that happened
            // while the settings activity was being launched.
            if (!pausedSincePermissionRequest) {
                return;
            }
            pausedSincePermissionRequest = false;
            settingsLaunched = false;
            UpdateInfo info = pendingUpdate;
            pendingUpdate = null;
            if (info != null && canRequestPackageInstalls()) {
                awaitingInstallPermission = false;
                startDownload(info);
            } else {
                awaitingInstallPermission = false;
                toast(R.string.update_permission_denied);
            }
            return;
        }
        if (pendingInstallApk != null && pendingInstallInfo != null && activeDialog == null) {
            // The download finished while PhotoPainter was in the background.
            // Android 10+ may block activity starts from the background, so
            // hand the already-downloaded APK to the installer on return.
            File apk = pendingInstallApk;
            UpdateInfo info = pendingInstallInfo;
            pendingInstallApk = null;
            pendingInstallInfo = null;
            installApk(info, apk);
            return;
        }
        if (!pageLoaded || downloadInFlight) {
            return;
        }
        long last = prefs.getLong(KEY_LAST_CHECK, 0L);
        if (System.currentTimeMillis() - last >= RESUME_CHECK_INTERVAL_MS) {
            runCheck(false);
        }
    }

    void onPause() {
        resumed = false;
        if (awaitingInstallPermission && settingsLaunched) {
            pausedSincePermissionRequest = true;
        }
    }

    void onDestroy() {
        destroyed = true;
        downloadCancelled = true;
        pendingInstallApk = null;
        pendingInstallInfo = null;
        mainHandler.removeCallbacksAndMessages(null);
        if (activeDialog != null) {
            try {
                activeDialog.dismiss();
            } catch (Exception ignored) {
            }
            activeDialog = null;
        }
        dismissProgressDialog();
        executor.shutdownNow();
    }

    // ------------------------------------------------------------- sync checks

    private void runCheck(final boolean justLoadedPage) {
        if (destroyed || checkInFlight || downloadInFlight || awaitingInstallPermission
                || activeDialog != null || progressDialog != null) {
            return;
        }
        checkInFlight = true;
        executor.execute(new Runnable() {
            @Override
            public void run() {
                UpdateInfo foundInfo = null;
                String foundHash = null;
                try {
                    foundInfo = fetchUpdateInfo();
                } catch (Exception e) {
                    Log.d(TAG, "update manifest unavailable: " + e.getClass().getSimpleName());
                }
                try {
                    byte[] html = fetchBytes(rootHtmlUrl(), MAX_HTML_BYTES, 8000);
                    foundHash = sha256Hex(html);
                } catch (Exception e) {
                    Log.d(TAG, "web version probe unavailable: " + e.getClass().getSimpleName());
                }
                final UpdateInfo info = foundInfo;
                final String hash = foundHash;
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        finishCheck(info, hash, justLoadedPage);
                    }
                });
            }
        });
    }

    private void finishCheck(UpdateInfo info, String hash, boolean justLoadedPage) {
        checkInFlight = false;
        if (destroyed) {
            return;
        }
        long now = System.currentTimeMillis();
        prefs.edit().putLong(KEY_LAST_CHECK, now).apply();
        if (!pageLoaded) {
            // A newer page load started or failed while the probe was in flight;
            // the page's own onPageFinished will schedule a fresh baseline.
            return;
        }

        boolean webChanged = false;
        if (hash != null) {
            String stored = prefs.getString(KEY_WEB_HASH, "");
            if (justLoadedPage || stored.isEmpty()) {
                prefs.edit().putString(KEY_WEB_HASH, hash).apply();
            } else if (!hash.equals(stored)) {
                webChanged = true;
            }
        }

        if (info != null && isNewer(info) && !isSnoozed(info)) {
            showUpdateDialog(info, webChanged ? hash : null);
            return;
        }
        if (webChanged) {
            showWebUpdateDialog(hash);
        }
    }

    private UpdateInfo fetchUpdateInfo() throws Exception {
        URL manifestUrl = new URL(new URL(baseUrl), "download/android/latest.json?t=" + System.currentTimeMillis());
        byte[] bytes = fetchBytes(manifestUrl, MAX_MANIFEST_BYTES, 8000);
        JSONObject obj = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
        if (!activity.getPackageName().equals(obj.optString("package", ""))) {
            throw new IOException("update manifest package mismatch");
        }
        UpdateInfo info = new UpdateInfo();
        info.versionCode = obj.getInt("versionCode");
        info.versionName = obj.optString("versionName", "").trim();
        if (info.versionCode <= 0 || info.versionName.isEmpty()) {
            throw new IOException("invalid version in manifest");
        }
        URL apkUrl = new URL(manifestUrl, obj.getString("apkUrl"));
        if (!isTrustedAppUrl(apkUrl)) {
            throw new IOException("apk URL must stay on the app's HTTPS origin");
        }
        info.apkUrl = apkUrl.toString();
        info.sha256 = obj.getString("sha256").trim().toLowerCase(Locale.ROOT);
        if (!info.sha256.matches("[0-9a-f]{64}")) {
            throw new IOException("invalid apk sha256");
        }
        info.signerSha256 = obj.optString("signerSha256", "").trim().toLowerCase(Locale.ROOT);
        if (!info.signerSha256.matches("[0-9a-f]{64}")) {
            throw new IOException("invalid signer sha256");
        }
        Set<String> installedSigners = installedSignerDigests();
        if (installedSigners.size() != 1 || !installedSigners.contains(info.signerSha256)) {
            throw new IOException("update signer does not match the installed app");
        }
        info.size = obj.optLong("size", 0L);
        if (info.size < 0 || info.size > MAX_APK_BYTES) {
            throw new IOException("invalid apk size");
        }
        info.notes = obj.optString("notes", "").trim();
        if (info.notes.length() > 1500) {
            info.notes = info.notes.substring(0, 1500) + "…";
        }
        return info;
    }

    private boolean isNewer(UpdateInfo info) {
        return currentVersionCode > 0 && info.versionCode > currentVersionCode;
    }

    private boolean isSnoozed(UpdateInfo info) {
        return prefs.getInt(KEY_SNOOZE_CODE, -1) == info.versionCode
                && System.currentTimeMillis() < prefs.getLong(KEY_SNOOZE_UNTIL, 0L);
    }

    private void snooze(UpdateInfo info) {
        prefs.edit()
                .putInt(KEY_SNOOZE_CODE, info.versionCode)
                .putLong(KEY_SNOOZE_UNTIL, System.currentTimeMillis() + APK_SNOOZE_MS)
                .apply();
    }

    // ------------------------------------------------------------- update dialogs

    private void showUpdateDialog(final UpdateInfo info, final String webHashAfter) {
        if (destroyed || activity.isFinishing() || activity.isDestroyed() || activeDialog != null) {
            return;
        }
        deferredWebHash = webHashAfter;
        String notes = info.notes.isEmpty()
                ? activity.getString(R.string.update_message_no_notes)
                : info.notes;
        String size = info.size > 0 ? Formatter.formatShortFileSize(activity, info.size) : "—";
        final AlertDialog dialog = new AlertDialog.Builder(activity)
                .setTitle(activity.getString(R.string.update_title, info.versionName))
                .setMessage(activity.getString(R.string.update_message, notes, size))
                .setPositiveButton(R.string.update_now, null)
                .setNegativeButton(R.string.update_later, null)
                .setCancelable(false)
                .create();
        dialog.setOnShowListener(d -> {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
                dialog.dismiss();
                if (activeDialog == dialog) {
                    activeDialog = null;
                }
                deferredWebHash = null;
                beginUpdate(info);
            });
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setOnClickListener(v -> {
                snooze(info);
                dialog.dismiss();
                if (activeDialog == dialog) {
                    activeDialog = null;
                }
                String next = deferredWebHash;
                deferredWebHash = null;
                if (next != null) {
                    showWebUpdateDialog(next);
                }
            });
        });
        dialog.setOnDismissListener(d -> {
            if (activeDialog == dialog) {
                activeDialog = null;
            }
        });
        activeDialog = dialog;
        dialog.show();
    }

    private void showWebUpdateDialog(final String newHash) {
        if (destroyed || activity.isFinishing() || activity.isDestroyed()
                || activeDialog != null || downloadInFlight || awaitingInstallPermission) {
            return;
        }
        final AlertDialog dialog = new AlertDialog.Builder(activity)
                .setTitle(R.string.web_update_title)
                .setMessage(R.string.web_update_message)
                .setPositiveButton(R.string.web_update_now, null)
                .setNegativeButton(R.string.web_update_later, null)
                .create();
        dialog.setOnShowListener(d -> {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
                rememberWebHash(newHash);
                dialog.dismiss();
                if (activeDialog == dialog) {
                    activeDialog = null;
                }
                pageLoaded = false;
                webView.reload();
            });
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setOnClickListener(v -> {
                rememberWebHash(newHash);
                dialog.dismiss();
                if (activeDialog == dialog) {
                    activeDialog = null;
                }
            });
        });
        dialog.setOnDismissListener(d -> {
            if (activeDialog == dialog) {
                activeDialog = null;
            }
        });
        dialog.setOnCancelListener(d -> rememberWebHash(newHash));
        activeDialog = dialog;
        dialog.show();
    }

    private void rememberWebHash(String hash) {
        prefs.edit().putString(KEY_WEB_HASH, hash).apply();
    }

    // ---------------------------------------------------------- install/download

    private void beginUpdate(UpdateInfo info) {
        if (destroyed || downloadInFlight) {
            return;
        }
        if (!canRequestPackageInstalls()) {
            pendingUpdate = info;
            awaitingInstallPermission = true;
            showInstallPermissionDialog(info);
            return;
        }
        startDownload(info);
    }

    private void showInstallPermissionDialog(final UpdateInfo info) {
        if (destroyed || activity.isFinishing() || activity.isDestroyed()) {
            awaitingInstallPermission = false;
            pendingUpdate = null;
            return;
        }
        final AlertDialog dialog = new AlertDialog.Builder(activity)
                .setTitle(R.string.update_permission_title)
                .setMessage(R.string.update_permission_message)
                .setPositiveButton(R.string.update_permission_go, null)
                .setNegativeButton(R.string.update_cancel, null)
                .setCancelable(false)
                .create();
        dialog.setOnShowListener(d -> {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
                dialog.dismiss();
                if (activeDialog == dialog) {
                    activeDialog = null;
                }
                openUnknownSourcesSettings();
            });
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setOnClickListener(v -> {
                awaitingInstallPermission = false;
                pendingUpdate = null;
                dialog.dismiss();
                if (activeDialog == dialog) {
                    activeDialog = null;
                }
            });
        });
        dialog.setOnDismissListener(d -> {
            if (activeDialog == dialog) {
                activeDialog = null;
            }
        });
        activeDialog = dialog;
        dialog.show();
    }

    private void openUnknownSourcesSettings() {
        Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + activity.getPackageName()));
        try {
            activity.startActivity(intent);
            settingsLaunched = true;
        } catch (ActivityNotFoundException e) {
            try {
                activity.startActivity(new Intent(Settings.ACTION_SECURITY_SETTINGS));
                settingsLaunched = true;
            } catch (Exception e2) {
                awaitingInstallPermission = false;
                pendingUpdate = null;
                toast(R.string.update_install_failed);
            }
        }
    }

    private void startDownload(final UpdateInfo info) {
        if (destroyed || downloadInFlight) {
            return;
        }
        downloadInFlight = true;
        downloadCancelled = false;
        pendingUpdate = null;
        awaitingInstallPermission = false;

        int pad = dp(24);
        LinearLayout box = new LinearLayout(activity);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(pad, dp(8), pad, 0);
        final ProgressBar bar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        bar.setIndeterminate(false);
        bar.setMax(100);
        bar.setProgress(0);
        box.addView(bar, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        final TextView text = new TextView(activity);
        text.setText(R.string.update_download_waiting);
        text.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        text.setTextColor(activity.getColor(R.color.pp_muted));
        text.setPadding(0, dp(12), 0, 0);
        box.addView(text, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        final AlertDialog dialog = new AlertDialog.Builder(activity)
                .setTitle(R.string.update_downloading)
                .setView(box)
                .setNegativeButton(R.string.update_cancel, (d, which) -> downloadCancelled = true)
                .setCancelable(false)
                .create();
        dialog.setOnDismissListener(d -> {
            if (progressDialog == dialog) {
                progressDialog = null;
                progressBar = null;
                progressText = null;
            }
        });
        progressDialog = dialog;
        progressBar = bar;
        progressText = text;
        dialog.show();

        executor.execute(new Runnable() {
            @Override
            public void run() {
                File apk = null;
                int errorRes = R.string.update_download_failed;
                boolean cancelled = false;
                try {
                    apk = downloadApk(info);
                } catch (CancelledDownloadException e) {
                    cancelled = true;
                } catch (VerifyFailedException e) {
                    errorRes = R.string.update_verify_failed;
                } catch (Exception e) {
                    Log.d(TAG, "update download failed: " + e.getClass().getSimpleName());
                }
                final File downloaded = apk;
                final int finalErrorRes = errorRes;
                final boolean finalCancelled = cancelled;
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (downloaded != null) {
                            onDownloaded(info, downloaded);
                        } else {
                            finishDownloadFailure(finalErrorRes, finalCancelled);
                        }
                    }
                });
            }
        });
    }

    private void onDownloaded(final UpdateInfo info, final File apk) {
        if (destroyed) {
            return;
        }
        if (downloadCancelled) {
            finishDownloadFailure(0, true);
            return;
        }
        downloadInFlight = false;
        dismissProgressDialog();
        if (!resumed) {
            pendingInstallApk = apk;
            pendingInstallInfo = info;
            toast(R.string.update_downloaded_ready);
            return;
        }
        toast(R.string.update_ready_to_install);
        installApk(info, apk);
    }

    private void finishDownloadFailure(int messageRes, boolean cancelled) {
        if (destroyed) {
            return;
        }
        downloadInFlight = false;
        dismissProgressDialog();
        if (cancelled) {
            toast(R.string.update_cancelled);
            return;
        }
        if (activity.isFinishing() || activity.isDestroyed()) {
            return;
        }
        AlertDialog dialog = new AlertDialog.Builder(activity)
                .setTitle(R.string.update_download_failed_title)
                .setMessage(messageRes)
                .setPositiveButton(android.R.string.ok, null)
                .create();
        dialog.setOnDismissListener(d -> {
            if (activeDialog == dialog) {
                activeDialog = null;
            }
        });
        activeDialog = dialog;
        dialog.show();
    }

    private File downloadApk(UpdateInfo info) throws Exception {
        File dir = new File(activity.getCacheDir(), UpdateApkProvider.UPDATE_DIR);
        if (!dir.isDirectory() && !dir.mkdirs()) {
            throw new IOException("cannot create update cache");
        }
        File[] old = dir.listFiles();
        if (old != null) {
            for (File file : old) {
                // noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        }
        File part = new File(dir, "update-" + info.versionCode + ".apk.part");
        File apk = new File(dir, "update-" + info.versionCode + ".apk");
        HttpURLConnection conn = null;
        try {
            URL url = new URL(info.apkUrl);
            if (!isTrustedAppUrl(url)) {
                throw new IOException("untrusted update URL");
            }
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("Cache-Control", "no-cache");
            conn.setRequestProperty("Accept-Encoding", "identity");
            int code = conn.getResponseCode();
            if (code != HttpURLConnection.HTTP_OK) {
                throw new IOException("HTTP " + code);
            }
            URL finalUrl = conn.getURL();
            if (finalUrl == null || !isTrustedAppUrl(finalUrl)) {
                throw new IOException("untrusted redirect");
            }
            long total = conn.getContentLengthLong();
            if (total <= 0) {
                total = info.size;
            }
            if (total > MAX_APK_BYTES) {
                throw new IOException("update too large");
            }
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long read = 0L;
            long lastUi = 0L;
            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 OutputStream out = new FileOutputStream(part)) {
                byte[] buffer = new byte[32 * 1024];
                int n;
                while ((n = in.read(buffer)) > 0) {
                    if (downloadCancelled || destroyed) {
                        throw new CancelledDownloadException();
                    }
                    out.write(buffer, 0, n);
                    digest.update(buffer, 0, n);
                    read += n;
                    if (read > MAX_APK_BYTES) {
                        throw new IOException("update too large");
                    }
                    long now = System.currentTimeMillis();
                    if (now - lastUi > 180) {
                        lastUi = now;
                        final int pct = total > 0 ? (int) Math.min(99L, read * 100L / total) : -1;
                        postProgress(pct);
                    }
                }
            }
            if (downloadCancelled || destroyed) {
                throw new CancelledDownloadException();
            }
            String actual = hex(digest.digest());
            if (!actual.equalsIgnoreCase(info.sha256)
                    || (info.size > 0 && part.length() != info.size)) {
                throw new VerifyFailedException();
            }
            verifyDownloadedApk(part, info);
            if (apk.exists() && !apk.delete()) {
                throw new IOException("cannot replace old update");
            }
            if (!part.renameTo(apk)) {
                throw new IOException("cannot finalize update");
            }
            return apk;
        } catch (CancelledDownloadException | VerifyFailedException e) {
            throw e;
        } catch (Exception e) {
            throw e;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
            if (part.exists()) {
                // noinspection ResultOfMethodCallIgnored
                part.delete();
            }
        }
    }

    private void postProgress(final int pct) {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (destroyed || progressDialog == null || progressBar == null) {
                    return;
                }
                if (pct >= 0) {
                    progressBar.setProgress(Math.max(0, Math.min(100, pct)));
                    if (progressText != null) {
                        progressText.setText(activity.getString(R.string.update_download_progress, pct));
                    }
                } else if (progressText != null) {
                    progressText.setText(R.string.update_download_waiting);
                }
            }
        });
    }

    private void installApk(final UpdateInfo info, final File apk) {
        pendingInstallApk = null;
        pendingInstallInfo = null;
        if (destroyed) {
            return;
        }
        if (!canRequestPackageInstalls()) {
            pendingUpdate = info;
            awaitingInstallPermission = true;
            showInstallPermissionDialog(info);
            return;
        }
        Uri uri = new Uri.Builder()
                .scheme("content")
                .authority(activity.getPackageName() + UpdateApkProvider.AUTHORITY_SUFFIX)
                .appendPath(apk.getName())
                .build();
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, MIME_APK);
        intent.setClipData(ClipData.newRawUri("update", uri));
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            activity.startActivity(intent);
        } catch (ActivityNotFoundException e) {
            toast(R.string.update_install_failed);
        }
    }

    private void dismissProgressDialog() {
        AlertDialog dialog = progressDialog;
        progressDialog = null;
        progressBar = null;
        progressText = null;
        if (dialog != null && dialog.isShowing()) {
            try {
                dialog.dismiss();
            } catch (Exception ignored) {
            }
        }
    }

    // --------------------------------------------------------------- networking

    private byte[] fetchBytes(URL url, long maxBytes, int timeoutMs) throws IOException {
        if (!isTrustedAppUrl(url)) {
            throw new IOException("refusing non-app URL");
        }
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("Cache-Control", "no-cache");
            conn.setRequestProperty("Pragma", "no-cache");
            conn.setRequestProperty("Accept-Encoding", "identity");
            conn.setRequestProperty("User-Agent", "PhotoPainterAndroid/" + currentVersionName);
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new IOException("HTTP " + code);
            }
            URL finalUrl = conn.getURL();
            if (finalUrl == null || !isTrustedAppUrl(finalUrl)) {
                throw new IOException("untrusted redirect");
            }
            long contentLength = conn.getContentLengthLong();
            if (contentLength > maxBytes) {
                throw new IOException("response too large");
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (InputStream in = conn.getInputStream()) {
                byte[] buffer = new byte[16 * 1024];
                int n;
                while ((n = in.read(buffer)) > 0) {
                    if (out.size() + (long) n > maxBytes) {
                        throw new IOException("response too large");
                    }
                    out.write(buffer, 0, n);
                }
            }
            return out.toByteArray();
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private URL rootHtmlUrl() throws IOException {
        return new URL(baseUrl + "?t=" + System.currentTimeMillis());
    }

    private boolean isTrustedAppUrl(URL url) {
        if (url == null || !"https".equalsIgnoreCase(url.getProtocol())) {
            return false;
        }
        String host = url.getHost();
        return host != null && host.equalsIgnoreCase(baseHost) && effectivePort(url) == basePort;
    }

    private static int effectivePort(URL url) {
        int port = url.getPort();
        return port == -1 ? url.getDefaultPort() : port;
    }

    private static String sha256Hex(byte[] data) throws Exception {
        return hex(MessageDigest.getInstance("SHA-256").digest(data));
    }

    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    // ------------------------------------------------------------------ helpers

    private boolean canRequestPackageInstalls() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return activity.getPackageManager().canRequestPackageInstalls();
        }
        return true;
    }

    private PackageInfo packageInfo() {
        try {
            return activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
        } catch (PackageManager.NameNotFoundException e) {
            throw new IllegalStateException(e);
        }
    }

    /**
     * PackageManager-verified signing certificate digests of an APK/package.
     * The app and future updates must be signed by the same single certificate.
     */
    @SuppressWarnings("deprecation")
    private Set<String> signerDigests(PackageInfo info) throws Exception {
        Signature[] signatures;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            SigningInfo signingInfo = info.signingInfo;
            signatures = signingInfo == null ? null : signingInfo.getApkContentsSigners();
        } else {
            signatures = info.signatures;
        }
        Set<String> digests = new HashSet<>();
        if (signatures != null) {
            for (Signature signature : signatures) {
                if (signature != null) {
                    digests.add(sha256Hex(signature.toByteArray()));
                }
            }
        }
        return digests;
    }

    @SuppressWarnings("deprecation")
    private Set<String> installedSignerDigests() throws Exception {
        PackageManager pm = activity.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo info = pm.getPackageInfo(activity.getPackageName(), flags);
        return signerDigests(info);
    }

    /**
     * Parse the downloaded archive with PackageManager before handing it to the
     * installer: it must be the same app, the same manifest version and signed
     * by exactly the certificate(s) of the installed app / manifest pin.
     */
    @SuppressWarnings("deprecation")
    private void verifyDownloadedApk(File file, UpdateInfo info) throws Exception {
        PackageManager pm = activity.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo archive = pm.getPackageArchiveInfo(file.getAbsolutePath(), flags);
        if (archive == null) {
            throw new VerifyFailedException();
        }
        if (!activity.getPackageName().equals(archive.packageName)
                || versionCodeOf(archive) != info.versionCode
                || archive.versionName == null
                || !info.versionName.equals(archive.versionName)) {
            throw new VerifyFailedException();
        }
        Set<String> archiveSigners = signerDigests(archive);
        Set<String> installedSigners = installedSignerDigests();
        if (archiveSigners.isEmpty() || !archiveSigners.equals(installedSigners)
                || !archiveSigners.contains(info.signerSha256)) {
            throw new VerifyFailedException();
        }
    }

    @SuppressWarnings("deprecation")
    private static long versionCodeOf(PackageInfo info) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return info.getLongVersionCode();
        }
        return info.versionCode;
    }

    private int dp(int value) {
        return Math.round(value * activity.getResources().getDisplayMetrics().density);
    }

    private void toast(int resId) {
        Toast.makeText(activity.getApplicationContext(), resId, Toast.LENGTH_SHORT).show();
    }

    private static class UpdateInfo {
        int versionCode;
        String versionName = "";
        String apkUrl = "";
        String sha256 = "";
        String signerSha256 = "";
        long size;
        String notes = "";
    }

    private static class CancelledDownloadException extends Exception {
    }

    private static class VerifyFailedException extends Exception {
    }
}
