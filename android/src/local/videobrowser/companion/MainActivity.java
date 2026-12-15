package local.videobrowser.companion;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.app.PictureInPictureParams;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.util.Rational;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Smile Media Streamer for Android.
 *
 * The PC runs the library server; this app shows its UI (the same one the desktop app shows) in a WebView and adds
 * what a phone needs on top: a first-run screen to pick the PC, the back button, fullscreen in landscape, downloads
 * through Android's download manager, lock-screen / headphone media controls (PlaybackService), keeping the screen
 * on while a video plays, and updates of the app itself from the PC.
 *
 * The page talks to the app through window.android (Bridge below). The bridge answers only pages from the PC
 * the app is connected to.
 */
public class MainActivity extends Activity {
    static final int ACCENT = 0xFFBF00FF;
    // Colors of the native screens and the system bars, matched to the page's day / night theme (theme.js → setTheme).
    private boolean day;
    private int BG, PANEL2, LINE, TEXT, MUTED;

    private void palette(boolean isDay) {
        day = isDay;
        BG = isDay ? 0xFFF4F5F8 : 0xFF0F1115;
        PANEL2 = isDay ? 0xFFECEEF3 : 0xFF1F232C;
        LINE = isDay ? 0xFFD6DAE2 : 0xFF2A2F3A;
        TEXT = isDay ? 0xFF1A1D24 : 0xFFE8EAF0;
        MUTED = isDay ? 0xFF5A6272 : 0xFF8B93A5;
    }

    /** Status and navigation bars in the page's background color, with dark icons in day mode. */
    @SuppressWarnings("deprecation")
    private void paintBars() {
        Window w = getWindow();
        w.setStatusBarColor(BG);
        w.setNavigationBarColor(BG);
        if (root != null) root.setBackgroundColor(BG);
        if (web != null) web.setBackgroundColor(BG);
        if (customView != null) return; // fullscreen video: bars are hidden
        if (Build.VERSION.SDK_INT >= 30 && w.getInsetsController() != null) {
            int light = android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            w.getInsetsController().setSystemBarsAppearance(day ? light : 0, light);
        } else {
            View d = w.getDecorView();
            int flags = d.getSystemUiVisibility() & ~(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
            if (day) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | (Build.VERSION.SDK_INT >= 26 ? View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR : 0);
            d.setSystemUiVisibility(flags);
        }
    }

    /** Is the phone itself in dark mode? (for the page's "Match my phone") */
    private boolean systemDark() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    @Override
    public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        // the phone's dark theme was switched (uiMode is handled here, so the page isn't reloaded): tell the page
        if (web != null) web.evaluateJavascript("window.__androidSystemTheme && window.__androidSystemTheme(" + systemDark() + ")", null);
    }
    static final String TAILSCALE_PKG = "com.tailscale.ipn";
    private static final int REQ_FILE = 1, REQ_NOTIFY = 2, REQ_STORAGE = 3;

    static MainActivity current; // the PlaybackService sends media buttons here

    private SharedPreferences prefs;
    private FrameLayout root;
    private WebView web;
    private View setupView, errorView, customView;
    private ProgressBar loading;
    private WebChromeClient.CustomViewCallback customCallback;
    private ValueCallback<Uri[]> fileCallback;
    private String server;               // e.g. https://my-pc.tailnet.ts.net/
    private volatile String pageOrigin;  // origin of the page currently shown, for the bridge's check
    private volatile boolean playing;
    private volatile boolean music;      // what plays is music (music.js): no mini player, it plays on with the screen off
    private boolean updateChecked;
    private long updateDownload = -1;
    private final Handler ui = new Handler(Looper.getMainLooper());

    // ------------------------------------------------------------------ lifecycle
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        current = this;
        prefs = getSharedPreferences("app", MODE_PRIVATE);
        // the theme the page last used ("day"/"night"); before the first page, follow the phone
        palette(prefs.contains("day") ? prefs.getBoolean("day", false) : !systemDark());
        root = new FrameLayout(this);
        root.setFitsSystemWindows(true);
        setContentView(root);
        paintBars();

        server = prefs.getString("server", null);
        // An svv://connect link can come from any web page, so it never switches the PC by itself: the first time it
        // only fills in the address (the person still taps Connect), later it asks first, as onNewIntent does.
        String linked = linkedServer(getIntent());
        if (server == null) showSetup(null, linked);
        else { showWeb(); if (linked != null && !linked.equals(server)) askSwitch(linked); }
        takeOpenVideo(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        takeOpenVideo(intent);
        final String linked = linkedServer(intent);
        if (linked == null || linked.equals(server)) return;
        if (server == null) { showSetup(null, linked); return; }
        askSwitch(linked);
    }

    private void askSwitch(final String linked) {
        new AlertDialog.Builder(this)
                .setTitle("Switch PC?")
                .setMessage("Connect this app to " + linked + " instead of " + server + "?")
                .setPositiveButton("Switch", (d, i) -> connectTo(linked))
                .setNegativeButton("Cancel", null).show();
    }

    @Override
    protected void onResume() {
        super.onResume();
        current = this;
        if (web != null) web.onResume();
    }

    @Override
    protected void onPause() {
        super.onPause();
        // keep playing in the background (the notification controls it); otherwise let the page rest
        if (web != null && !playing) web.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        if (current == this) current = null;
        PlaybackService.stop(this);
        try { unregisterReceiver(downloadDone); } catch (Exception ignored) {}
        if (web != null) { web.destroy(); web = null; }
        super.onDestroy();
    }

    // ------------------------------------------------------------------ picture-in-picture (the phone's mini player)
    @Override
    protected void onUserLeaveHint() { // Home / recent apps while a video plays: keep it on screen in a small window
        super.onUserLeaveHint();
        if (playing && !music && customView == null && Build.VERSION.SDK_INT >= 26 && Build.VERSION.SDK_INT < 31) {
            try { enterPictureInPictureMode(pipParams(false)); } catch (Exception ignored) {}
        }
    }

    private PictureInPictureParams pipParams(boolean auto) {
        PictureInPictureParams.Builder b = new PictureInPictureParams.Builder().setAspectRatio(new Rational(16, 9));
        if (Build.VERSION.SDK_INT >= 31) b.setAutoEnterEnabled(auto).setSeamlessResizeEnabled(true);
        return b.build();
    }

    private void updatePip() {
        if (Build.VERSION.SDK_INT >= 31) try { setPictureInPictureParams(pipParams(playing && !music)); } catch (Exception ignored) {} // music has no picture: it plays on in the background
    }

    @Override
    public void onPictureInPictureModeChanged(boolean inPip, Configuration config) {
        super.onPictureInPictureModeChanged(inPip, config);
        if (web != null) web.evaluateJavascript("window.__androidPip && window.__androidPip(" + inPip + ")", null);
    }

    @Override
    public void onBackPressed() {
        if (customView != null) { exitFullscreen(); return; }
        if (setupView != null && server != null && web != null) { removeSetup(); return; }
        if (errorView != null && setupView == null) { moveTaskToBack(true); return; }
        if (web == null || setupView != null) { super.onBackPressed(); return; }
        web.evaluateJavascript("(window.__androidBack && window.__androidBack()) ? 1 : 0", r -> {
            if ("1".equals(r)) return;
            if (web != null && web.canGoBack()) web.goBack();
            else moveTaskToBack(true);
        });
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        // a hardware keyboard / remote's Escape behaves like the desktop's
        if (e.getKeyCode() == KeyEvent.KEYCODE_ESCAPE && e.getAction() == KeyEvent.ACTION_UP && customView != null) { exitFullscreen(); return true; }
        if (mediaKey(e)) return true;
        return super.dispatchKeyEvent(e);
    }

    // ------------------------------------------------------------------ Android TV, the phone's own player, alerts
    private static final int REQ_NATIVE = 7;
    private String pendingOpen; // a video to open once the page is ready (tapped new-episode notification)
    private boolean pageReady;

    /** Running on a TV (Android TV / Google TV)? The page then uses its remote-friendly layout. */
    boolean isTv() {
        android.app.UiModeManager um = (android.app.UiModeManager) getSystemService(UI_MODE_SERVICE);
        return um != null && um.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION;
    }

    private void takeOpenVideo(Intent intent) {
        String view = intent == null ? null : intent.getStringExtra("openView"); // 📣 a tapped announcement notification
        if (view != null && view.matches("[a-z]{1,30}")) { intent.removeExtra("openView"); pendingView = view; deliverOpen(); }
        String id = intent == null ? null : intent.getStringExtra("openVideo");
        if (id == null || !id.matches("[a-f0-9]{16}")) return;
        intent.removeExtra("openVideo");
        pendingOpen = id;
        deliverOpen();
    }
    private String pendingView;
    private void deliverOpen() {
        if (pendingView != null && web != null && pageReady) {
            web.evaluateJavascript("window.__androidView && window.__androidView(" + JSONObject.quote(pendingView) + ")", null);
            pendingView = null;
        }
        if (pendingOpen == null || web == null || !pageReady) return;
        web.evaluateJavascript("window.__androidOpen && window.__androidOpen(" + JSONObject.quote(pendingOpen) + ")", null);
        pendingOpen = null;
    }

    /** TV remote and keyboard media keys: they control the page's player (the D-pad moves between items in the page). */
    private boolean mediaKey(KeyEvent e) {
        if (web == null || setupView != null || errorView != null || e.getAction() != KeyEvent.ACTION_DOWN) return false;
        String cmd = null;
        switch (e.getKeyCode()) {
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE: cmd = "toggle"; break;
            case KeyEvent.KEYCODE_MEDIA_PLAY: cmd = "play"; break;
            case KeyEvent.KEYCODE_MEDIA_PAUSE: cmd = "pause"; break;
            case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD: cmd = "forward"; break;
            case KeyEvent.KEYCODE_MEDIA_REWIND: cmd = "rewind"; break;
            case KeyEvent.KEYCODE_MEDIA_NEXT: cmd = "next"; break;
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS: cmd = "prev"; break;
        }
        if (cmd == null) return false;
        media(cmd);
        return true;
    }

    // ------------------------------------------------------------------ choosing the PC
    /** svv://connect?server=https://… (from the /android page) */
    private static String linkedServer(Intent intent) {
        if (intent == null || intent.getData() == null || !"svv".equals(intent.getData().getScheme())) return null;
        return normalize(intent.getData().getQueryParameter("server"));
    }

    /** "my-pc.tailnet.ts.net" → https://my-pc.tailnet.ts.net/, "100.1.2.3" → http://100.1.2.3:8420/ */
    static String normalize(String s) {
        if (s == null) return null;
        s = s.trim();
        if (s.isEmpty()) return null;
        if (!s.matches("(?i)^https?://.*")) {
            String host = s.replaceAll("/.*$", "");
            boolean ts = host.toLowerCase().endsWith(".ts.net");
            boolean hasPort = host.matches(".*:\\d+$");
            s = (ts ? "https://" : "http://") + s + (ts || hasPort || s.contains("/") ? "" : ":8420");
        }
        try {
            Uri u = Uri.parse(s);
            if (u.getHost() == null || u.getHost().isEmpty()) return null;
            return u.getScheme().toLowerCase() + "://" + u.getHost() + (u.getPort() > 0 ? ":" + u.getPort() : "") + "/";
        } catch (Exception e) { return null; }
    }

    private static String originOf(String url) {
        try {
            Uri u = Uri.parse(url);
            if (u.getHost() == null) return "";
            return u.getScheme() + "://" + u.getHost() + (u.getPort() > 0 ? ":" + u.getPort() : "");
        } catch (Exception e) { return ""; }
    }

    private void connectTo(String url) {
        // the alerts-only token belongs to the PC that made it: never send it to another address
        if (server != null && !server.equals(url)) AlertJobService.schedule(this, null);
        server = url;
        prefs.edit().putString("server", server).apply();
        updateChecked = false;
        removeSetup();
        if (web == null) showWeb(); else { hideError(); web.loadUrl(server); }
    }

    private void showSetup(String message) { showSetup(message, null); }

    private void showSetup(String message, String linked) {
        if (setupView != null) root.removeView(setupView);
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BG);
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setGravity(Gravity.CENTER_HORIZONTAL);
        int p = dp(24);
        col.setPadding(p, dp(40), p, p);
        scroll.addView(col, new ScrollView.LayoutParams(-1, -2));

        ImageView logo = new ImageView(this);
        logo.setImageResource(R.mipmap.ic_launcher);
        col.addView(logo, new LinearLayout.LayoutParams(dp(88), dp(88)));
        col.addView(text("Smile Media Streamer", 24, TEXT, true), wrapTop(16));
        col.addView(text("Connect to the PC that has your videos. Open Settings → Other devices on the PC to see its address (or scan its QR code with this phone's camera, then tap \"Open the app and connect\").", 14, MUTED, false), wrapTop(8));

        final EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setHint("my-pc.tailnet.ts.net  or  100.x.y.z:8420");
        input.setHintTextColor(MUTED);
        input.setTextColor(TEXT);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setImeOptions(EditorInfo.IME_ACTION_GO);
        input.setBackground(box(PANEL2, LINE));
        input.setPadding(dp(14), dp(12), dp(14), dp(12));
        String prefill = linked != null ? linked : server != null ? server : clipboardAddress();
        if (prefill != null) input.setText(prefill);
        col.addView(input, fullTop(24));

        final TextView status = text(message != null ? message : "", 14, 0xFFFF6B6F, false);
        col.addView(status, fullTop(10));

        final Button connect = button("Connect", true);
        col.addView(connect, fullTop(8));
        final Runnable go = () -> {
            final String url = normalize(input.getText().toString());
            if (url == null) { status.setText("Type the PC's address."); return; }
            status.setTextColor(MUTED);
            status.setText("Connecting to " + url + " …");
            connect.setEnabled(false);
            new Thread(() -> {
                final String err = probe(url);
                ui.post(() -> {
                    connect.setEnabled(true);
                    if (err == null) { connectTo(url); return; }
                    status.setTextColor(0xFFFF6B6F);
                    status.setText(err);
                });
            }).start();
        };
        connect.setOnClickListener(v -> go.run());
        input.setOnEditorActionListener((v, id, ev) -> { go.run(); return true; });

        Button ts = button(hasTailscale() ? "Open Tailscale" : "Get Tailscale", false);
        ts.setOnClickListener(v -> openTailscale());
        col.addView(ts, fullTop(8));
        if (server != null && web != null) {
            Button cancel = button("Cancel", false);
            cancel.setOnClickListener(v -> removeSetup());
            col.addView(cancel, fullTop(8));
        }
        col.addView(text("Away from home, Tailscale must be connected on this phone, signed in to the same account as the PC. The https://….ts.net address is best: it also lets you save videos on this phone for offline watching.", 12, MUTED, false), wrapTop(20));

        setupView = scroll;
        root.addView(setupView, new FrameLayout.LayoutParams(-1, -1));
    }

    private void removeSetup() {
        if (setupView != null) { root.removeView(setupView); setupView = null; }
    }

    /** null when the address answers like a Smile Media Streamer server, else a message for the user. */
    private static String probe(String url) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url + "api/status").openConnection();
            c.setConnectTimeout(8000);
            c.setReadTimeout(8000);
            int code = c.getResponseCode();
            if (code == 403) return "The PC refused this phone. It only lets in devices on its home network or tailnet.";
            if (code != 200) return "That address answered, but it isn't Smile Media Streamer (error " + code + ").";
            JSONObject o = new JSONObject(read(c.getInputStream()));
            if (!o.has("version")) return "That address answered, but it isn't Smile Media Streamer.";
            return null;
        } catch (javax.net.ssl.SSLException e) {
            return "Secure connection failed. On the PC, check that HTTPS certificates are turned on in the Tailscale admin console.";
        } catch (java.net.UnknownHostException e) {
            return "Couldn't find that address. Is Tailscale connected on this phone?";
        } catch (Exception e) {
            return "Couldn't reach " + url + ". Is the PC on and the app running, and is Tailscale connected on this phone? (" + e.getClass().getSimpleName() + ")";
        } finally { if (c != null) c.disconnect(); }
    }

    private String clipboardAddress() {
        try {
            ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            ClipData clip = cm.getPrimaryClip();
            if (clip == null || clip.getItemCount() == 0) return null;
            CharSequence t = clip.getItemAt(0).getText();
            if (t == null) return null;
            String s = t.toString().trim();
            return s.matches("(?i)^https?://[^\\s]+$") && s.length() < 200 ? normalize(s) : null;
        } catch (Exception e) { return null; }
    }

    // ------------------------------------------------------------------ the web UI
    private void showWeb() {
        if (web == null) {
            web = new WebView(this);
            web.setBackgroundColor(BG);
            WebSettings s = web.getSettings();
            s.setJavaScriptEnabled(true);
            s.setDomStorageEnabled(true);
            s.setDatabaseEnabled(true);
            s.setMediaPlaybackRequiresUserGesture(false);
            s.setAllowFileAccess(false);
            s.setAllowContentAccess(false);
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            s.setSupportMultipleWindows(false);
            s.setUserAgentString(s.getUserAgentString() + " SmileVideoViewerAndroid/" + versionName());
            CookieManager.getInstance().setAcceptCookie(true);
            CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
            if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true);
            web.addJavascriptInterface(new Bridge(), "android");
            web.setWebViewClient(new Client());
            web.setWebChromeClient(new Chrome());
            web.setDownloadListener((url, ua, disposition, mime, length) -> download(url, ua, disposition, mime));
            root.addView(web, 0, new FrameLayout.LayoutParams(-1, -1));

            loading = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
            loading.setIndeterminate(true);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(-1, dp(4));
            lp.gravity = Gravity.TOP;
            root.addView(loading, lp);
        }
        hideError();
        web.loadUrl(server);
    }

    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            Uri u = req.getUrl();
            if ("svv".equals(u.getScheme())) { onNewIntent(new Intent(Intent.ACTION_VIEW, u)); return true; }
            if (originOf(u.toString()).equals(originOf(server))) return false;
            if (!req.isForMainFrame()) return false; // embedded frames (the 🎞 trailer player) stay inside the page
            // anything else (themoviedb, Tailscale download page, …) opens outside the app
            if ("intent".equals(u.getScheme())) {
                try {
                    Intent i = Intent.parseUri(u.toString(), Intent.URI_INTENT_SCHEME);
                    i.addCategory(Intent.CATEGORY_BROWSABLE);
                    i.setComponent(null);
                    i.setSelector(null);
                    startActivity(i);
                } catch (Exception ignored) {}
                return true;
            }
            try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (ActivityNotFoundException ignored) {}
            return true;
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            pageOrigin = originOf(url);
            if (loading != null) loading.setVisibility(View.VISIBLE);
        }

        @Override
        public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) { pageOrigin = originOf(url); }

        @Override
        public void onPageFinished(WebView view, String url) {
            pageOrigin = originOf(url);
            if (loading != null) loading.setVisibility(View.GONE);
            if (!updateChecked && originOf(url).equals(originOf(server))) { updateChecked = true; checkUpdate(false); }
            pageReady = originOf(url).equals(originOf(server));
            deliverOpen();
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
            if (req.isForMainFrame()) showError(String.valueOf(err.getDescription()));
        }
    }

    private class Chrome extends WebChromeClient {
        @Override
        public void onShowCustomView(View view, CustomViewCallback cb) { // the player's fullscreen
            if (customView != null) { cb.onCustomViewHidden(); return; }
            customView = view;
            customCallback = cb;
            root.setFitsSystemWindows(false);
            root.addView(view, new FrameLayout.LayoutParams(-1, -1));
            setFullscreenUi(true);
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        }

        @Override
        public void onHideCustomView() {
            if (customView == null) return;
            root.removeView(customView);
            customView = null;
            customCallback = null;
            setFullscreenUi(false);
            paintBars();
            root.setFitsSystemWindows(true);
            root.requestApplyInsets();
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        }

        @Override
        public Bitmap getDefaultVideoPoster() { // no grey "play" placeholder before a video starts
            return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) { // Restore from file…, 📥 Upload from this device…
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = cb;
            // Android's own picker, with several files when the page allows it. Subtitle files (.srt, .vtt) have no
            // dependable type on phones, so when the page also takes those the picker shows every file.
            Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE);
            java.util.List<String> mimes = new java.util.ArrayList<>();
            boolean anyFile = false;
            for (String a : params.getAcceptTypes()) {
                for (String t : a.split(",")) {
                    t = t.trim().toLowerCase();
                    if (t.isEmpty()) continue;
                    if (t.startsWith(".")) { anyFile = true; continue; } // an extension like .srt
                    mimes.add(t);
                }
            }
            if (anyFile || mimes.isEmpty()) pick.setType("*/*");
            else if (mimes.size() == 1) pick.setType(mimes.get(0));
            else { pick.setType("*/*"); pick.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0])); }
            if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            try { startActivityForResult(Intent.createChooser(pick, params.getTitle() != null ? params.getTitle() : "Choose files"), REQ_FILE); }
            catch (ActivityNotFoundException e) { fileCallback = null; return false; }
            return true;
        }
    }

    @Override
    protected void onActivityResult(int req, int result, Intent data) {
        if (req == REQ_NATIVE) { // back from the phone's own player: the page saves where it stopped
            if (data != null && web != null) {
                try {
                    String r = new JSONObject().put("id", data.getStringExtra("id")).put("t", data.getDoubleExtra("t", 0))
                            .put("d", data.getDoubleExtra("d", 0)).put("cluster", data.getBooleanExtra("cluster", false)) // a cluster video: id is its key
                            .put("ended", data.getBooleanExtra("ended", false)).put("error", data.getStringExtra("error")).toString();
                    web.evaluateJavascript("window.__androidNativeDone && window.__androidNativeDone(" + r + ")", null);
                } catch (Exception ignored) {}
            }
            return;
        }
        if (req == REQ_FILE && fileCallback != null) {
            Uri[] picked = null;
            if (result == RESULT_OK && data != null && data.getClipData() != null) { // several files
                android.content.ClipData clip = data.getClipData();
                picked = new Uri[clip.getItemCount()];
                for (int k = 0; k < picked.length; k++) picked[k] = clip.getItemAt(k).getUri();
            } else picked = WebChromeClient.FileChooserParams.parseResult(result, data);
            fileCallback.onReceiveValue(picked);
            fileCallback = null;
            return;
        }
        super.onActivityResult(req, result, data);
    }

    private void exitFullscreen() {
        if (web != null) web.evaluateJavascript("document.fullscreenElement && document.exitFullscreen()", null);
        if (customCallback != null) customCallback.onCustomViewHidden();
    }

    @SuppressWarnings("deprecation")
    private void setFullscreenUi(boolean on) {
        View d = getWindow().getDecorView();
        d.setSystemUiVisibility(on ? View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE : 0);
        if (Build.VERSION.SDK_INT >= 28) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = on ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
            getWindow().setAttributes(lp);
        }
    }

    // ------------------------------------------------------------------ "can't reach the PC"
    private void showError(String detail) {
        if (loading != null) loading.setVisibility(View.GONE);
        hideError();
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setGravity(Gravity.CENTER);
        col.setBackgroundColor(BG);
        int p = dp(28);
        col.setPadding(p, p, p, p);
        col.setClickable(true);
        col.addView(text("Can't reach your PC", 22, TEXT, true), wrapTop(0));
        col.addView(text(server + "\n\nCheck that the PC is on and Smile Media Streamer is running, and that Tailscale is connected on this phone." + (detail != null ? "\n\n(" + detail + ")" : ""), 14, MUTED, false), wrapTop(10));
        Button retry = button("Try again", true);
        retry.setOnClickListener(v -> { hideError(); web.reload(); });
        col.addView(retry, fullTop(24));
        if (canWake()) {
            final TextView wakeStatus = text("", 13, MUTED, false);
            Button wake = button("Wake the PC", false);
            wake.setOnClickListener(v -> wakeAndWait(wakeStatus));
            col.addView(wake, fullTop(8));
            col.addView(wakeStatus, fullTop(6));
        }
        Button ts = button(hasTailscale() ? "Open Tailscale" : "Get Tailscale", false);
        ts.setOnClickListener(v -> openTailscale());
        col.addView(ts, fullTop(8));
        Button change = button("Change PC / address", false);
        change.setOnClickListener(v -> showSetup(null));
        col.addView(change, fullTop(8));
        errorView = col;
        root.addView(errorView, new FrameLayout.LayoutParams(-1, -1));
    }

    private void hideError() {
        if (errorView != null) { root.removeView(errorView); errorView = null; }
    }

    // ------------------------------------------------------------------ Wake-on-LAN
    // The PC's network cards (MAC + broadcast address) come from /api/wol while connected (Bridge.saveWake).
    // A magic packet only travels on the PC's home network: Tailscale can't carry it, so away from home it can't work.
    private String wakeKey() { return "wake:" + server; }

    boolean canWake() { return server != null && prefs.getString(wakeKey(), null) != null; }

    /** Sends the magic packet to every saved network card; returns how many cards it was sent for. */
    int sendWake() {
        int sent = 0;
        try {
            org.json.JSONArray cards = new JSONObject(prefs.getString(wakeKey(), "{}")).optJSONArray("cards");
            if (cards == null) return 0;
            java.net.DatagramSocket sock = new java.net.DatagramSocket();
            sock.setBroadcast(true);
            for (int round = 0; round < 3; round++) {
                for (int i = 0; i < cards.length(); i++) {
                    JSONObject c = cards.getJSONObject(i);
                    String[] hex = c.optString("mac").split("[:-]");
                    if (hex.length != 6) continue;
                    byte[] pkt = new byte[6 + 16 * 6];
                    for (int b = 0; b < 6; b++) pkt[b] = (byte) 0xFF;
                    for (int r = 0; r < 16; r++) for (int b = 0; b < 6; b++) pkt[6 + r * 6 + b] = (byte) Integer.parseInt(hex[b], 16);
                    for (String dest : new String[]{c.optString("broadcast"), "255.255.255.255"}) {
                        if (dest.isEmpty()) continue;
                        for (int port : new int[]{9, 7}) {
                            try { sock.send(new java.net.DatagramPacket(pkt, pkt.length, java.net.InetAddress.getByName(dest), port)); } catch (Exception ignored) {}
                        }
                    }
                    if (round == 0) sent++;
                }
                Thread.sleep(250);
            }
            sock.close();
        } catch (Exception ignored) {}
        return sent;
    }

    private boolean onLocalNetwork() {
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            android.net.NetworkCapabilities nc = cm.getNetworkCapabilities(cm.getActiveNetwork());
            return nc != null && (nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) || nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET));
        } catch (Exception e) { return true; }
    }

    /** Wake the PC, then keep trying to reach it for two minutes and open the app when it answers. */
    private void wakeAndWait(final TextView status) {
        final boolean local = onLocalNetwork();
        status.setText(local ? "Sending the wake-up signal…" : "This phone isn't on Wi-Fi. Wake-on-LAN only works on the PC's home network (Tailscale can't carry it). Sending anyway…");
        new Thread(() -> {
            int n = sendWake();
            if (n == 0) { ui.post(() -> status.setText("The PC's network details aren't saved yet. Connect to it once while it's on.")); return; }
            long until = System.currentTimeMillis() + 120000;
            while (System.currentTimeMillis() < until && errorView != null) {
                final int left = (int) ((until - System.currentTimeMillis()) / 1000);
                ui.post(() -> status.setText("Wake-up sent. Waiting for the PC to start… (" + left + " s)"));
                if (probe(server) == null) { ui.post(() -> { hideError(); if (web != null) web.reload(); }); return; }
                try { Thread.sleep(5000); } catch (InterruptedException e) { return; }
            }
            ui.post(() -> status.setText("The PC didn't answer. Check that Wake-on-LAN is turned on for its network card (see Settings → This phone app on the phone)." + (local ? "" : " And be on the PC's home Wi-Fi.")));
        }).start();
    }

    // ------------------------------------------------------------------ downloads (⬇ Download, backups)
    private void download(String url, String ua, String disposition, String mime) {
        if (Build.VERSION.SDK_INT < 29 && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQ_STORAGE);
            toast("Allow storage access, then tap Download again.");
            return;
        }
        try {
            String name = downloadName(url, disposition, mime);
            // app packages (📦 Repositories' files are mostly .apk) are only saved: kept as plain files, so tapping the
            // finished download never hands them to the installer
            String ending = name.substring(name.lastIndexOf('.') + 1).toLowerCase();
            boolean appPackage = ending.matches("apk|apks|xapk|apkm") || (mime != null && mime.contains("package-archive"));
            if (appPackage) mime = "application/octet-stream";
            // the PC sends books as plain "octet-stream": say what they are, so tapping the finished download opens a reader
            else if (mime == null || mime.contains("octet-stream")) {
                String known = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(name.lastIndexOf('.') + 1).toLowerCase());
                if (known != null) mime = known;
            }
            DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) r.addRequestHeader("Cookie", cookie);
            r.addRequestHeader("User-Agent", ua);
            if (mime != null) r.setMimeType(mime);
            r.setTitle(name);
            r.setDescription("Smile Media Streamer");
            r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            // 📷 captures go where phones keep pictures and videos; everything else to Downloads
            boolean capture = url.contains("/api/captures/");
            String dir = !capture ? Environment.DIRECTORY_DOWNLOADS : (mime != null && mime.startsWith("video/")) || name.endsWith(".mp4") ? Environment.DIRECTORY_MOVIES : Environment.DIRECTORY_PICTURES;
            r.setDestinationInExternalPublicDir(dir, "Smile Media Streamer/" + name);
            if (capture) r.allowScanningByMediaScanner(); // show up in the gallery
            ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).enqueue(r);
            toast("Downloading " + name + " — see the notification.");
        } catch (Exception e) {
            toast("Couldn't start the download: " + e.getMessage());
        }
    }

    /** The file's own name. Android's guess doesn't know the modern form (filename*=UTF-8''…), and would give "file.bin". */
    private static String downloadName(String url, String disposition, String mime) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("filename\\*=UTF-8''([^;\\s]+)", java.util.regex.Pattern.CASE_INSENSITIVE).matcher(disposition == null ? "" : disposition);
        if (m.find()) {
            try {
                String n = Uri.decode(m.group(1)).replaceAll("[\\\\/:*?\"<>|\\x00-\\x1f]", "_").replaceAll("^[. ]+", "");
                if (n.length() > 120) { // keep the ending (.pdf)
                    int dot = n.lastIndexOf('.');
                    String ext = dot > 0 && n.length() - dot <= 8 ? n.substring(dot) : "";
                    n = n.substring(0, 120 - ext.length()) + ext;
                }
                if (!n.isEmpty()) return n;
            } catch (Exception ignored) {}
        }
        return URLUtil.guessFileName(url, disposition, mime);
    }

    // ------------------------------------------------------------------ app updates from the PC
    private void checkUpdate(final boolean manual) {
        final String base = server;
        new Thread(() -> {
            JSONObject o = null;
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(base + "android/version.json").openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(8000);
                if (c.getResponseCode() == 200) o = new JSONObject(read(c.getInputStream()));
                c.disconnect();
            } catch (Exception ignored) {}
            final JSONObject info = o;
            ui.post(() -> {
                if (isFinishing()) return;
                if (info == null) { if (manual) toast("The PC has no Android app to offer."); return; }
                long theirs = info.optLong("versionCode", 0);
                if (theirs <= versionCode()) { if (manual) toast("You have the latest version (" + versionName() + ")."); return; }
                if (!manual && prefs.getLong("skipVersion", 0) == theirs) return;
                new AlertDialog.Builder(this)
                        .setTitle("Update available")
                        .setMessage("Version " + info.optString("version") + " of the app is on your PC (you have " + versionName() + "). Install it now?")
                        .setPositiveButton("Update", (d, i) -> installUpdate(base + "android/app.apk", info.optString("version")))
                        .setNegativeButton("Not now", (d, i) -> prefs.edit().putLong("skipVersion", theirs).apply())
                        .show();
            });
        }).start();
    }

    private void installUpdate(String url, String version) {
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            toast("Allow this app to install updates, then tap Update again.");
            startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
            prefs.edit().remove("skipVersion").apply();
            updateChecked = false;
            return;
        }
        try {
            DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
            r.setMimeType("application/vnd.android.package-archive");
            r.setTitle("Smile Media Streamer " + version);
            r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE);
            r.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, "update-" + version + ".apk");
            IntentFilter f = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(downloadDone, f, Context.RECEIVER_EXPORTED); else registerReceiver(downloadDone, f);
            updateDownload = ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).enqueue(r);
            toast("Downloading the update…");
        } catch (Exception e) {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); // let the browser fetch it
        }
    }

    private final BroadcastReceiver downloadDone = new BroadcastReceiver() {
        @Override
        public void onReceive(Context ctx, Intent intent) {
            long id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -2);
            if (id != updateDownload) return;
            Uri apk = ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).getUriForDownloadedFile(id);
            if (apk == null) { toast("The update didn't download. Try again later."); return; }
            Intent install = new Intent(Intent.ACTION_VIEW).setDataAndType(apk, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            try { startActivity(install); } catch (Exception e) { toast("Couldn't open the installer: " + e.getMessage()); }
        }
    };

    // ------------------------------------------------------------------ the page's bridge: window.android
    private class Bridge {
        private boolean trusted() { return server != null && originOf(server).equals(pageOrigin); }

        @JavascriptInterface
        public String info() {
            if (!trusted()) return "{}";
            try {
                return new JSONObject().put("version", versionName()).put("versionCode", versionCode()).put("server", server)
                        .put("tailscale", hasTailscale()).put("android", Build.VERSION.RELEASE).put("tv", isTv())
                        .put("nativeCluster", true).toString(); // playNative takes { cluster } (a cluster video); older apps don't
            } catch (Exception e) { return "{}"; }
        }

        @JavascriptInterface
        public void changeServer() { if (trusted()) ui.post(() -> showSetup(null)); }

        @JavascriptInterface
        public void checkUpdate(boolean manual) { if (trusted()) ui.post(() -> MainActivity.this.checkUpdate(manual)); }

        @JavascriptInterface
        public void openTailscale() { if (trusted()) ui.post(MainActivity.this::openTailscale); }

        @JavascriptInterface
        public void keepScreenOn(final boolean on) {
            if (!trusted()) return;
            ui.post(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        /** theme.js: the page switched to "day" or "night"; bg is its --bg color (#rrggbb). */
        @JavascriptInterface
        public void setTheme(final String theme, final String bg) {
            if (!trusted()) return;
            ui.post(() -> {
                boolean isDay = "day".equals(theme);
                prefs.edit().putBoolean("day", isDay).apply();
                palette(isDay); // also when only the background changed (high contrast: pure black / white)
                try { if (bg != null && bg.matches("#[0-9a-fA-F]{6}")) BG = Color.parseColor(bg); } catch (Exception ignored) {}
                paintBars();
            });
        }

        /** Android share sheet (watch-together invites). */
        @JavascriptInterface
        public void share(final String title, final String text) {
            if (!trusted()) return;
            ui.post(() -> {
                Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_SUBJECT, title).putExtra(Intent.EXTRA_TEXT, text);
                try { startActivity(Intent.createChooser(send, title)); } catch (Exception e) { toast("Couldn't open sharing."); }
            });
        }

        /** A notification that opens the app (e.g. "Continue … on this phone?" while the app is in the background). */
        @JavascriptInterface
        public void notify(final String title, final String text) {
            if (!trusted()) return;
            ui.post(() -> {
                try {
                    android.app.NotificationManager nm = getSystemService(android.app.NotificationManager.class);
                    if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel("messages") == null)
                        nm.createNotificationChannel(new android.app.NotificationChannel("messages", "From your other devices", android.app.NotificationManager.IMPORTANCE_DEFAULT));
                    Intent open = new Intent(MainActivity.this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
                    android.app.Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new android.app.Notification.Builder(MainActivity.this, "messages") : new android.app.Notification.Builder(MainActivity.this);
                    b.setSmallIcon(R.drawable.ic_notify).setContentTitle(title).setContentText(text).setAutoCancel(true)
                            .setStyle(new android.app.Notification.BigTextStyle().bigText(text))
                            .setContentIntent(android.app.PendingIntent.getActivity(MainActivity.this, 2, open, android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT));
                    nm.notify(2, b.build());
                } catch (Exception ignored) {}
            });
        }

        /** The PC's Wake-on-LAN details from /api/wol, kept for when it's asleep. */
        @JavascriptInterface
        public void saveWake(String json) {
            if (!trusted()) return;
            try { if (new JSONObject(json).optJSONArray("cards") != null) prefs.edit().putString(wakeKey(), json).apply(); } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public String wakeInfo() { return trusted() ? prefs.getString(wakeKey(), "") : ""; }

        @JavascriptInterface
        public boolean canWake() { return trusted() && MainActivity.this.canWake(); }

        /** Offline page's "Wake the PC": sends the packet; the page then retries the connection itself. */
        @JavascriptInterface
        public boolean wake() {
            if (!trusted()) return false;
            new Thread(MainActivity.this::sendWake).start();
            return onLocalNetwork();
        }

        /** Play in the phone's own player (sound-track choice, more formats). json: { id, title, start } */
        @JavascriptInterface
        public void playNative(final String json) {
            if (!trusted()) return;
            ui.post(() -> {
                try {
                    JSONObject o = new JSONObject(json);
                    String id = o.optString("id");
                    // a video in the cluster (cluster.js): its key as the page put it in /clusterstream/<key>, i.e.
                    // encodeURIComponent's characters only (no / ? #), within the PC's 300-character limit
                    String cluster = o.optString("cluster");
                    boolean fromCluster = cluster.length() > 0 && cluster.length() <= 300 && cluster.matches("[A-Za-z0-9%._~!*'()-]+")
                            && !cluster.matches("\\.+"); // not "." or "..", which would make clusterstream/.. another path on the PC
                    if (fromCluster) id = cluster;
                    else if (!id.matches("[a-f0-9]{16}")) return;
                    // a video on another PC (peers.js) or in the cluster: played as it is, through this PC (no adaptive stream for those)
                    String peer = o.optString("peer");
                    boolean fromPeer = !fromCluster && peer.matches("[a-f0-9]{1,32}");
                    boolean hls = !fromPeer && !fromCluster && o.optBoolean("hls");
                    String original = server + (fromCluster ? "clusterstream/" + cluster : fromPeer ? "peerstream/" + peer + "/" + id : "stream/" + id);
                    Intent i = new Intent(MainActivity.this, NativePlayerActivity.class)
                            .putExtra("id", id).putExtra("cluster", fromCluster).putExtra("title", o.optString("title")).putExtra("start", o.optDouble("start", 0))
                            .putExtra("url", hls ? server + "api/hls/" + id + "/master.m3u8" : original) // adaptive quality away from home
                            .putExtra("streamUrl", original).putExtra("hls", hls).putExtra("audioCount", o.optInt("audioCount", 0))
                            .putExtra("cookie", CookieManager.getInstance().getCookie(server));
                    startActivityForResult(i, REQ_NATIVE);
                } catch (Exception ignored) {}
            });
        }

        /** New-episode alerts while the app is closed: the alerts-only token from the PC, or "" to turn them off. */
        @JavascriptInterface
        public void setAlerts(final String token) {
            if (!trusted()) return;
            ui.post(() -> {
                AlertJobService.schedule(MainActivity.this, token);
                if (token != null && !token.isEmpty() && Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
                    requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFY);
            });
        }

        @JavascriptInterface
        public boolean alertsOn() { return trusted() && AlertJobService.scheduled(MainActivity.this); }

        @JavascriptInterface
        public String alertToken() { return trusted() ? prefs.getString("alertToken", "") : ""; }

        /** For "Match my phone": the phone's own dark-mode setting. */
        @JavascriptInterface
        public boolean systemDark() { return MainActivity.this.systemDark(); }

        /** { state: playing|paused|closed, title, subtitle, position, duration (ms), hasPrev, hasNext }; music.js adds
         *  kind: 'music', album and artwork (the PC's /api/music/cover/<album> address) */
        @JavascriptInterface
        public void playerState(final String json) {
            if (!trusted()) return;
            ui.post(() -> {
                try {
                    JSONObject s = new JSONObject(json);
                    playing = "playing".equals(s.optString("state"));
                    music = "music".equals(s.optString("kind"));
                    if (playing) askForNotifications();
                    updatePip();
                    // the cover is fetched with the sign-in cookie, so only from this PC's own cover address
                    String art = s.optString("artwork", "");
                    if (server == null || !art.startsWith(server + "api/music/cover/")) art = "";
                    s.put("artwork", art);
                    PlaybackService.update(MainActivity.this, s);
                    if (!art.isEmpty()) loadArt(art);
                } catch (Exception ignored) {}
            });
        }
    }

    /** From the notification, lock screen or a headset button: play, pause, toggle, next, prev, forward, rewind, seek:<seconds> */
    void media(String command) {
        if (web == null) return;
        web.evaluateJavascript("window.__androidMedia && window.__androidMedia(" + JSONObject.quote(command) + ")", null);
    }

    // ------------------------------------------------------------------ a song's cover on the lock screen / notification
    private String artLoading, artFailed;

    /** Fetches a music cover (playerState checked it's this PC's own cover address) for PlaybackService, once per address. */
    private void loadArt(final String url) {
        if (url.equals(artLoading) || url.equals(artFailed) || PlaybackService.hasArt(url)) return;
        artLoading = url;
        final String cookie = CookieManager.getInstance().getCookie(server);
        new Thread(() -> {
            Bitmap bmp = null;
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setInstanceFollowRedirects(false); // the sign-in cookie goes to this address only
                c.setConnectTimeout(8000);
                c.setReadTimeout(15000);
                if (cookie != null) c.setRequestProperty("Cookie", cookie);
                if (c.getResponseCode() == 200) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    try (InputStream in = c.getInputStream()) {
                        byte[] buf = new byte[16384];
                        for (int n; (n = in.read(buf)) > 0; ) { out.write(buf, 0, n); if (out.size() > (8 << 20)) throw new Exception("too big"); }
                    }
                    byte[] data = out.toByteArray();
                    android.graphics.BitmapFactory.Options o = new android.graphics.BitmapFactory.Options();
                    o.inJustDecodeBounds = true;
                    android.graphics.BitmapFactory.decodeByteArray(data, 0, data.length, o);
                    int sample = 1;
                    while (Math.max(o.outWidth, o.outHeight) / (sample * 2) >= 512) sample *= 2;
                    o = new android.graphics.BitmapFactory.Options();
                    o.inSampleSize = sample;
                    o.inPreferredConfig = Bitmap.Config.RGB_565; // covers are JPEG: no see-through parts, half the memory
                    bmp = android.graphics.BitmapFactory.decodeByteArray(data, 0, data.length, o);
                    int side = bmp == null ? 0 : Math.max(bmp.getWidth(), bmp.getHeight());
                    if (side > 512) bmp = Bitmap.createScaledBitmap(bmp, bmp.getWidth() * 512 / side, bmp.getHeight() * 512 / side, true);
                }
            } catch (Exception ignored) {
            } finally { if (c != null) c.disconnect(); }
            final Bitmap art = bmp;
            ui.post(() -> {
                if (url.equals(artLoading)) artLoading = null;
                if (art != null) PlaybackService.art(url, art); else artFailed = url;
            });
        }).start();
    }

    private void askForNotifications() {
        if (Build.VERSION.SDK_INT < 33 || prefs.getBoolean("askedNotify", false)) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        prefs.edit().putBoolean("askedNotify", true).apply();
        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFY);
    }

    // ------------------------------------------------------------------ helpers
    boolean hasTailscale() {
        try { getPackageManager().getPackageInfo(TAILSCALE_PKG, 0); return true; } catch (Exception e) { return false; }
    }

    void openTailscale() {
        Intent i = getPackageManager().getLaunchIntentForPackage(TAILSCALE_PKG);
        if (i == null) {
            i = new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + TAILSCALE_PKG));
            if (i.resolveActivity(getPackageManager()) == null) i = new Intent(Intent.ACTION_VIEW, Uri.parse("https://tailscale.com/download/android"));
        }
        try { startActivity(i); } catch (Exception e) { toast("Couldn't open Tailscale."); }
    }

    @SuppressWarnings("deprecation")
    long versionCode() {
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            return Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
        } catch (Exception e) { return 0; }
    }

    String versionName() {
        try { return getPackageManager().getPackageInfo(getPackageName(), 0).versionName; } catch (Exception e) { return "?"; }
    }

    static String read(InputStream in) throws java.io.IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] b = new byte[8192];
        int n;
        while ((n = in.read(b)) > 0) out.write(b, 0, n);
        in.close();
        return out.toString("UTF-8");
    }

    private void toast(String s) { Toast.makeText(this, s, Toast.LENGTH_LONG).show(); }

    private int dp(int v) { return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()); }

    private TextView text(String s, int sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        t.setGravity(Gravity.CENTER_HORIZONTAL);
        t.setLineSpacing(0, 1.15f);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    private Button button(String label, boolean primary) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(16);
        b.setTextColor(primary ? Color.WHITE : TEXT);
        b.setBackground(box(primary ? ACCENT : PANEL2, primary ? ACCENT : LINE));
        b.setStateListAnimator(null);
        b.setPadding(dp(16), dp(12), dp(16), dp(12));
        return b;
    }

    private GradientDrawable box(int fill, int stroke) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(fill);
        g.setStroke(dp(1), stroke);
        g.setCornerRadius(dp(10));
        return g;
    }

    private LinearLayout.LayoutParams wrapTop(int top) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(top);
        return lp;
    }

    private LinearLayout.LayoutParams fullTop(int top) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(top);
        return lp;
    }
}
