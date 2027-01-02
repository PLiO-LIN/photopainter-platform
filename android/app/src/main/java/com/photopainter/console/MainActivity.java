package com.photopainter.console;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.util.Log;
import android.view.View;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebBackForwardList;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import android.net.http.SslError;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * PhotoPainter Android console.
 *
 * The console intentionally runs the real, responsive, cloud-hosted PhotoPainter
 * web app inside a hardened WebView instead of re-implementing pages natively.
 * That keeps every screen, interaction and design token identical to the web
 * console, and means cloud web deployments reach the app without reinstalling.
 * Native code only supplies the things a browser tab cannot: a proper launcher
 * entry, back navigation, file upload chooser, authenticated downloads, an
 * offline/error surface and the in-app shell update channel (UpdateManager).
 */
public class MainActivity extends Activity {
    private static final String TAG = "PPConsole";
    private static final int REQUEST_FILE_CHOOSER = 1001;
    private static final long DOUBLE_BACK_MS = 2000L;
    private static final long MAX_DOWNLOAD_BYTES = 200L * 1024L * 1024L;

    private WebView webView;
    private ProgressBar progressBar;
    private View errorView;
    private TextView errorTitle;
    private TextView errorMessage;

    private UpdateManager updateManager;
    private ValueCallback<Uri[]> filePathCallback;
    private WebView popupWebView;
    private boolean popupRouted;

    private String appHost;
    private int appPort;
    private boolean mainFrameFailed;
    private String lastFailedUrl;
    private long lastBackPress;

    private final ExecutorService downloadExecutor = Executors.newSingleThreadExecutor();

    // -------------------------------------------------------------------- setup

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Uri base = Uri.parse(AppRuntimeConfig.BASE_URL);
        appHost = base.getHost();
        appPort = base.getPort() == -1 ? 443 : base.getPort();

        setContentView(R.layout.activity_main);
        configureSystemBars();

        webView = findViewById(R.id.webview);
        progressBar = findViewById(R.id.page_progress);
        errorView = findViewById(R.id.error_view);
        errorTitle = findViewById(R.id.error_title);
        errorMessage = findViewById(R.id.error_message);
        findViewById(R.id.retry_button).setOnClickListener(v -> retryLoad());

        setupWebView();
        updateManager = new UpdateManager(this, webView);

        if (savedInstanceState != null) {
            WebBackForwardList restored = webView.restoreState(savedInstanceState);
            if (restored != null) {
                updateManager.onPageFinished(true);
                return;
            }
        }
        webView.loadUrl(AppRuntimeConfig.BASE_URL);
    }

    private void configureSystemBars() {
        Window window = getWindow();
        int canvas = getColor(R.color.pp_canvas);
        window.setStatusBarColor(canvas);
        window.setNavigationBarColor(canvas);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }
        View decor = window.getDecorView();
        int flags = decor.getSystemUiVisibility();
        flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        decor.setSystemUiVisibility(flags);
    }

    @SuppressWarnings("SetJavaScriptEnabled")
    private void setupWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setSupportMultipleWindows(true);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setUserAgentString(settings.getUserAgentString() + " PhotoPainterAndroid/" + versionName());
        webView.setBackgroundColor(getColor(R.color.pp_canvas));
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setOverScrollMode(View.OVER_SCROLL_IF_CONTENT_SCROLLS);

        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, false);

        webView.setWebViewClient(new ConsoleWebViewClient());
        webView.setWebChromeClient(new ConsoleWebChromeClient());
        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimetype, long contentLength) {
                handleDownload(url, userAgent, contentDisposition, mimetype);
            }
        });
    }

    private String versionName() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return info.versionName == null ? "1.0.0" : info.versionName;
        } catch (PackageManager.NameNotFoundException e) {
            return "1.0.0";
        }
    }

    // ------------------------------------------------------------------ lifecycle

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        if (webView != null) {
            webView.saveState(outState);
        }
        super.onSaveInstanceState(outState);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (updateManager != null) {
            updateManager.onResume();
        }
    }

    @Override
    protected void onPause() {
        if (updateManager != null) {
            updateManager.onPause();
        }
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (updateManager != null) {
            updateManager.onDestroy();
        }
        downloadExecutor.shutdownNow();
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        cleanupPopup(popupWebView);
        if (webView != null) {
            webView.stopLoading();
            webView.destroy();
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        long now = SystemClock.elapsedRealtime();
        if (now - lastBackPress <= DOUBLE_BACK_MS) {
            super.onBackPressed();
        } else {
            lastBackPress = now;
            Toast.makeText(getApplicationContext(), R.string.back_again_to_exit, Toast.LENGTH_SHORT).show();
        }
    }

    // --------------------------------------------------------------- WebView client

    private class ConsoleWebViewClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!request.isForMainFrame()) {
                // Only the console itself may load in this WebView; external
                // sub-frames are blocked instead of silently opening a browser.
                return !isAppUrl(uri);
            }
            return handleNavigation(uri);
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            super.onPageStarted(view, url, favicon);
            if (view != webView) {
                return;
            }
            updateZoomPolicy(url);
            if (url == null || !isAppUrl(Uri.parse(url))) {
                // Internal chrome-error:// pages and blank pages must not clear
                // the error surface or reset the failure flag.
                return;
            }
            mainFrameFailed = false;
            lastFailedUrl = null;
            errorView.setVisibility(View.GONE);
            if (updateManager != null) {
                updateManager.onPageLoadStarted();
            }
            progressBar.setProgress(0);
            progressBar.setVisibility(View.VISIBLE);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            if (view != webView) {
                return;
            }
            updateZoomPolicy(url);
            progressBar.setVisibility(View.GONE);
            boolean ok = !mainFrameFailed && url != null && isAppUrl(Uri.parse(url));
            if (ok) {
                errorView.setVisibility(View.GONE);
            }
            if (updateManager != null) {
                updateManager.onPageFinished(ok);
            }
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (view != webView || request == null || !request.isForMainFrame()) {
                return;
            }
            mainFrameFailed = true;
            lastFailedUrl = request.getUrl() == null ? null : request.getUrl().toString();
            Log.d(TAG, "main frame error code " + error.getErrorCode());
            showError(messageForError(error.getErrorCode()));
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (view != webView || request == null || !request.isForMainFrame() || response == null) {
                return;
            }
            int status = response.getStatusCode();
            if (status < 400) {
                return;
            }
            mainFrameFailed = true;
            lastFailedUrl = request.getUrl() == null ? null : request.getUrl().toString();
            Log.d(TAG, "main frame HTTP " + status);
            showError(status >= 500 ? R.string.error_server : R.string.error_generic);
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            // Never bypass certificate validation. Production uses a publicly
            // trusted TLS certificate; a failure here is shown and cancelled.
            mainFrameFailed = true;
            lastFailedUrl = error == null ? null : error.getUrl();
            Log.d(TAG, "main frame TLS verification failed");
            showError(R.string.error_security);
            handler.cancel();
        }

        @Override
        public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
            if (view == webView) {
                Log.d(TAG, "WebView renderer gone; recreating activity");
                Toast.makeText(getApplicationContext(), R.string.web_process_restart, Toast.LENGTH_SHORT).show();
                new Handler(Looper.getMainLooper()).post(() -> {
                    if (!isFinishing() && !isDestroyed()) {
                        recreate();
                    }
                });
                return true;
            }
            return super.onRenderProcessGone(view, detail);
        }
    }

    private boolean handleNavigation(Uri uri) {
        if (uri == null) {
            return false;
        }
        String scheme = uri.getScheme();
        if ("about".equalsIgnoreCase(scheme) || "javascript".equalsIgnoreCase(scheme)) {
            return false;
        }
        if (isAppUrl(uri)) {
            return false;
        }
        openExternal(uri);
        return true;
    }

    private void updateZoomPolicy(String url) {
        if (webView == null) {
            return;
        }
        boolean allowZoom = false;
        if (url != null) {
            Uri uri = Uri.parse(url);
            String path = uri.getPath();
            allowZoom = isAppUrl(uri) && path != null && path.endsWith("/original");
        }
        WebSettings ws = webView.getSettings();
        ws.setSupportZoom(allowZoom);
        ws.setBuiltInZoomControls(allowZoom);
        ws.setDisplayZoomControls(false);
    }

    private boolean isAppUrl(Uri uri) {
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme())) {
            return false;
        }
        String host = uri.getHost();
        if (host == null || appHost == null || !host.equalsIgnoreCase(appHost)) {
            return false;
        }
        int port = uri.getPort() == -1 ? 443 : uri.getPort();
        return port == appPort;
    }

    private void openExternal(Uri uri) {
        if (uri == null) {
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            String scheme = uri.getScheme();
            if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                intent.addCategory(Intent.CATEGORY_BROWSABLE);
            }
            startActivity(intent);
        } catch (ActivityNotFoundException | SecurityException e) {
            Toast.makeText(getApplicationContext(), R.string.link_open_failed, Toast.LENGTH_SHORT).show();
        }
    }

    // ------------------------------------------------------------- WebChromeClient

    private class ConsoleWebChromeClient extends WebChromeClient {
        @Override
        public void onProgressChanged(WebView view, int newProgress) {
            if (view != webView) {
                return;
            }
            if (newProgress >= 100) {
                progressBar.setVisibility(View.GONE);
            } else {
                if (progressBar.getVisibility() != View.VISIBLE) {
                    progressBar.setVisibility(View.VISIBLE);
                }
                progressBar.setProgress(newProgress);
            }
        }

        @Override
        public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture,
                                      Message resultMsg) {
            if (view != webView || resultMsg == null
                    || !(resultMsg.obj instanceof WebView.WebViewTransport)) {
                return false;
            }
            cleanupPopup(popupWebView);
            popupRouted = false;
            final WebView popup = new WebView(MainActivity.this);
            WebSettings ps = popup.getSettings();
            ps.setJavaScriptEnabled(true);
            ps.setDomStorageEnabled(true);
            ps.setSupportMultipleWindows(false);
            ps.setJavaScriptCanOpenWindowsAutomatically(false);
            popup.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                    return routePopup(popup, request.getUrl());
                }

                @Override
                public void onPageStarted(WebView v, String url, Bitmap favicon) {
                    if (url != null && !url.equals("about:blank") && !url.startsWith("about:")) {
                        routePopup(popup, Uri.parse(url));
                    }
                }
            });
            popup.setWebChromeClient(new WebChromeClient() {
                @Override
                public void onCloseWindow(WebView window) {
                    cleanupPopup(window);
                }

                @Override
                public void onPermissionRequest(PermissionRequest request) {
                    request.deny();
                }
            });
            popupWebView = popup;
            WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
            transport.setWebView(popup);
            resultMsg.sendToTarget();
            return true;
        }

        @Override
        public void onCloseWindow(WebView window) {
            if (window == popupWebView) {
                cleanupPopup(window);
            }
        }

        @Override
        public void onPermissionRequest(PermissionRequest request) {
            // The current web console has no camera / microphone capture; file
            // inputs use the Android document picker below, so protected media
            // permissions are not requested by the manifest. Deny any unexpected
            // webpage request rather than prompting for unused permissions.
            request.deny();
        }

        @Override
        public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback,
                                         FileChooserParams fileChooserParams) {
            if (filePathCallback != null) {
                filePathCallback.onReceiveValue(null);
            }
            filePathCallback = callback;
            try {
                Intent intent = Intent.createChooser(buildFileChooserIntent(fileChooserParams),
                        getString(R.string.file_chooser_title));
                startActivityForResult(intent, REQUEST_FILE_CHOOSER);
                return true;
            } catch (ActivityNotFoundException e) {
                filePathCallback = null;
                callback.onReceiveValue(null);
                Toast.makeText(getApplicationContext(), R.string.file_chooser_unavailable,
                        Toast.LENGTH_SHORT).show();
                return false;
            }
        }
    }

    private void cleanupPopup(WebView popup) {
        if (popup == null) {
            return;
        }
        if (popupWebView == popup) {
            popupWebView = null;
        }
        try {
            popup.stopLoading();
            popup.destroy();
        } catch (Exception ignored) {
        }
    }

    /**
     * New-window navigations (target="_blank", window.open) either stay in the
     * main console when they point at our own cloud origin, or leave to the
     * system browser. Same-origin links include "view original" images and
     * expiring firmware download URLs, so they must keep the WebView cookies.
     */
    private boolean routePopup(final WebView popup, Uri uri) {
        if (popupRouted) {
            return true;
        }
        if (uri == null) {
            return true;
        }
        String scheme = uri.getScheme();
        if ("about".equalsIgnoreCase(scheme)) {
            return false;
        }
        popupRouted = true;
        new Handler(Looper.getMainLooper()).post(() -> {
            cleanupPopup(popup);
            if (isAppUrl(uri)) {
                if (webView != null) {
                    webView.loadUrl(uri.toString());
                }
            } else {
                openExternal(uri);
            }
        });
        return true;
    }

    // ------------------------------------------------------------- file chooser

    private static void addMime(List<String> list, String mime) {
        if (!list.contains(mime)) {
            list.add(mime);
        }
    }

    private Intent buildFileChooserIntent(WebChromeClient.FileChooserParams params) {
        boolean allowAll = true;
        List<String> mimes = new ArrayList<>();
        if (params != null) {
            String[] accepts = params.getAcceptTypes();
            if (accepts != null) {
                allowAll = false;
                for (String raw : accepts) {
                    if (raw == null) {
                        continue;
                    }
                    for (String part : raw.split(",")) {
                        String token = part.trim().toLowerCase(Locale.ROOT);
                        if (token.isEmpty()) {
                            continue;
                        }
                        if (token.equals("*/*")) {
                            allowAll = true;
                        } else if (token.startsWith(".")) {
                            if (token.equals(".bin")) {
                                // Android's document picker often hides .bin files
                                // when filtered to application/octet-stream; let
                                // the user choose any file and let the server
                                // validate the firmware image.
                                allowAll = true;
                            } else {
                                String mapped = MimeTypeMap.getSingleton()
                                        .getMimeTypeFromExtension(token.substring(1));
                                if (mapped == null) {
                                    allowAll = true;
                                } else {
                                    addMime(mimes, mapped);
                                }
                            }
                        } else if (token.contains("/")) {
                            if (token.equals("application/octet-stream")) {
                                allowAll = true;
                            } else {
                                addMime(mimes, token);
                            }
                        } else {
                            allowAll = true;
                        }
                    }
                }
            }
        }
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        if (!allowAll && !mimes.isEmpty()) {
            if (mimes.size() == 1) {
                intent.setType(mimes.get(0));
            } else {
                intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
            }
        }
        if (params != null && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        return intent;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_FILE_CHOOSER) {
            return;
        }
        ValueCallback<Uri[]> callback = filePathCallback;
        filePathCallback = null;
        if (callback == null) {
            return;
        }
        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                results = new Uri[clip.getItemCount()];
                for (int i = 0; i < clip.getItemCount(); i++) {
                    results[i] = clip.getItemAt(i).getUri();
                }
            } else if (data.getData() != null) {
                results = new Uri[]{data.getData()};
            }
        }
        callback.onReceiveValue(results);
    }

    // ---------------------------------------------------------------- downloads

    private void handleDownload(final String url, final String userAgent,
                                final String contentDisposition, final String mimetype) {
        if (url == null) {
            return;
        }
        Uri uri = Uri.parse(url);
        if (!isAppUrl(uri)) {
            if ("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme())) {
                openExternal(uri);
            } else {
                Toast.makeText(getApplicationContext(), R.string.download_failed, Toast.LENGTH_SHORT).show();
            }
            return;
        }
        String guessed = URLUtil.guessFileName(url, contentDisposition, mimetype);
        if ((mimetype == null || mimetype.isEmpty() || "application/octet-stream".equalsIgnoreCase(mimetype))
                && uri.getPath() != null && uri.getPath().startsWith("/api/v1/files/")
                && !guessed.contains(".")) {
            // Opaque signed URLs (for example firmware releases) carry no
            // Content-Disposition header. Keep them identifiable as binaries.
            guessed = guessed + ".bin";
        }
        String filename = safeFilename(guessed);
        String cookies = CookieManager.getInstance().getCookie(url);
        Toast.makeText(getApplicationContext(), getString(R.string.download_started, filename),
                Toast.LENGTH_SHORT).show();
        downloadExecutor.execute(() -> {
            try {
                downloadToDevice(url, filename, mimetype, cookies, userAgent);
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) {
                        return;
                    }
                    int message = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                            ? R.string.download_complete_downloads
                            : R.string.download_complete;
                    Toast.makeText(getApplicationContext(), getString(message, filename), Toast.LENGTH_LONG).show();
                });
            } catch (Exception e) {
                Log.d(TAG, "download failed: " + e.getClass().getSimpleName());
                runOnUiThread(() -> {
                    if (!isFinishing() && !isDestroyed()) {
                        Toast.makeText(getApplicationContext(), R.string.download_failed_detail,
                                Toast.LENGTH_LONG).show();
                    }
                });
            }
        });
    }

    private static String safeFilename(String guessed) {
        String name = guessed == null ? "" : guessed;
        name = name.replaceAll("[\\\\/:*?\"<>|\\x00-\\x1F]", "_").trim();
        while (name.startsWith(".")) {
            name = name.substring(1);
        }
        if (name.isEmpty()) {
            name = "photopainter-download.bin";
        }
        if (name.length() > 120) {
            int dot = name.lastIndexOf('.');
            String ext = dot > 0 && name.length() - dot <= 12 ? name.substring(dot) : "";
            name = name.substring(0, Math.min(96, name.length())) + ext;
        }
        return name;
    }

    private void downloadToDevice(String url, String filename, String mimetype,
                                  String cookies, String userAgent) throws Exception {
        URL current = new URL(url);
        for (int hop = 0; hop <= 3; hop++) {
            if (!isAppUrl(Uri.parse(current.toString()))) {
                throw new IOException("untrusted download URL");
            }
            HttpURLConnection conn = (HttpURLConnection) current.openConnection();
            try {
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(30000);
                conn.setInstanceFollowRedirects(false);
                conn.setUseCaches(false);
                conn.setRequestProperty("Accept-Encoding", "identity");
                conn.setRequestProperty("Referer", AppRuntimeConfig.BASE_URL);
                if (cookies != null && !cookies.isEmpty()) {
                    conn.setRequestProperty("Cookie", cookies);
                }
                if (userAgent != null && !userAgent.isEmpty()) {
                    conn.setRequestProperty("User-Agent", userAgent);
                }
                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM
                        || code == HttpURLConnection.HTTP_MOVED_TEMP
                        || code == HttpURLConnection.HTTP_SEE_OTHER
                        || code == 307
                        || code == 308) {
                    String location = conn.getHeaderField("Location");
                    if (location == null || location.isEmpty() || hop == 3) {
                        throw new IOException("invalid redirect");
                    }
                    URL next = new URL(current, location);
                    if (!isAppUrl(Uri.parse(next.toString()))) {
                        throw new IOException("untrusted redirect");
                    }
                    current = next;
                    continue;
                }
                if (code != HttpURLConnection.HTTP_OK) {
                    throw new IOException("HTTP " + code);
                }
                long contentLength = conn.getContentLengthLong();
                if (contentLength > MAX_DOWNLOAD_BYTES) {
                    throw new IOException("file too large");
                }
                String mime = mimetype == null || mimetype.trim().isEmpty() || mimetype.startsWith("text/")
                        ? guessMime(filename) : mimetype;
                try (InputStream in = new BufferedInputStream(conn.getInputStream())) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        QDownloads.save(MainActivity.this, in, filename, mime);
                    } else {
                        saveIntoAppDownloads(in, filename);
                    }
                }
                return;
            } finally {
                conn.disconnect();
            }
        }
        throw new IOException("too many redirects");
    }

    private String guessMime(String filename) {
        String lower = filename.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".e6r1")) {
            return "application/octet-stream";
        }
        int dot = lower.lastIndexOf('.');
        if (dot >= 0) {
            String mapped = MimeTypeMap.getSingleton().getMimeTypeFromExtension(lower.substring(dot + 1));
            if (mapped != null) {
                return mapped;
            }
        }
        return "application/octet-stream";
    }

    private void saveIntoAppDownloads(InputStream in, String filename) throws IOException {
        File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (dir == null) {
            dir = new File(getFilesDir(), "downloads");
        }
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IOException("cannot create downloads directory");
        }
        File target = uniqueFile(dir, filename);
        try (FileOutputStream out = new FileOutputStream(target)) {
            copyStream(in, out);
        }
    }

    private static File uniqueFile(File dir, String filename) {
        File candidate = new File(dir, filename);
        if (!candidate.exists()) {
            return candidate;
        }
        int dot = filename.lastIndexOf('.');
        String stem = dot > 0 ? filename.substring(0, dot) : filename;
        String ext = dot > 0 ? filename.substring(dot) : "";
        for (int i = 1; i < 1000; i++) {
            candidate = new File(dir, stem + "-" + i + ext);
            if (!candidate.exists()) {
                return candidate;
            }
        }
        return new File(dir, System.currentTimeMillis() + "-" + filename);
    }

    private static void copyStream(InputStream in, OutputStream out) throws IOException {
        byte[] buffer = new byte[32 * 1024];
        int n;
        long total = 0L;
        while ((n = in.read(buffer)) > 0) {
            total += n;
            if (total > MAX_DOWNLOAD_BYTES) {
                throw new IOException("file too large");
            }
            out.write(buffer, 0, n);
        }
        out.flush();
    }

    /** MediaStore.Downloads only exists on Android 10+; isolated to avoid class loading on older releases. */
    private static final class QDownloads {
        static void save(Activity activity, InputStream in, String filename, String mime) throws IOException {
            ContentResolver resolver = activity.getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/PhotoPainter");
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            Uri item = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (item == null) {
                throw new IOException("MediaStore insert failed");
            }
            boolean completed = false;
            try {
                try (OutputStream out = resolver.openOutputStream(item)) {
                    if (out == null) {
                        throw new IOException("cannot open downloads output");
                    }
                    copyStream(in, out);
                }
                ContentValues done = new ContentValues();
                done.put(MediaStore.MediaColumns.IS_PENDING, 0);
                resolver.update(item, done, null, null);
                completed = true;
            } finally {
                if (!completed) {
                    try {
                        resolver.delete(item, null, null);
                    } catch (Exception ignored) {
                    }
                }
            }
        }
    }

    // ---------------------------------------------------------------- error view

    private void showError(int messageRes) {
        progressBar.setVisibility(View.GONE);
        errorTitle.setText(R.string.error_title);
        errorMessage.setText(messageRes);
        errorView.setVisibility(View.VISIBLE);
        errorView.bringToFront();
    }

    private void retryLoad() {
        String target = lastFailedUrl;
        if (target == null || !isAppUrl(Uri.parse(target))) {
            target = AppRuntimeConfig.BASE_URL;
        }
        mainFrameFailed = false;
        errorView.setVisibility(View.GONE);
        progressBar.setProgress(0);
        progressBar.setVisibility(View.VISIBLE);
        webView.loadUrl(target);
    }

    private int messageForError(int code) {
        switch (code) {
            case WebViewClient.ERROR_HOST_LOOKUP:
            case WebViewClient.ERROR_CONNECT:
            case WebViewClient.ERROR_TIMEOUT:
            case WebViewClient.ERROR_IO:
            case WebViewClient.ERROR_PROXY_AUTHENTICATION:
                return R.string.error_network;
            case WebViewClient.ERROR_FAILED_SSL_HANDSHAKE:
                return R.string.error_security;
            default:
                return R.string.error_generic;
        }
    }
}
