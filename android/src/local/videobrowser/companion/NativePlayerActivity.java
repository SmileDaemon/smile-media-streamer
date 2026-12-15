package local.videobrowser.companion;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * The phone's own player (android.media.MediaPlayer). The web player can't switch sound tracks in the Android
 * WebView, and the phone's own decoders often play more (e.g. AC3/DTS sound, HEVC). It plays the PC's /stream/<id>
 * with the app's sign-in cookie, offers the file's sound tracks, and hands the position back to the page on exit.
 * Touch: tap shows/hides the controls. TV remote: ◀ ▶ jump 10 s, OK pauses, ▲ opens the sound tracks, Back leaves.
 */
public class NativePlayerActivity extends Activity implements SurfaceHolder.Callback {
    private MediaPlayer mp;
    private SurfaceView surface;
    private FrameLayout root;
    private LinearLayout controls;
    private SeekBar seek;
    private TextView time, titleView;
    private Button playBtn, soundBtn;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private boolean prepared, ended, seekingByUser;
    private int startMs, videoW, videoH;
    private String videoId;
    private final List<int[]> audioTracks = new ArrayList<>(); // [track index]
    private final List<String> audioNames = new ArrayList<>();
    private int audioChosen = -1;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON | WindowManager.LayoutParams.FLAG_FULLSCREEN);
        Intent in = getIntent();
        videoId = in.getStringExtra("id");
        startMs = (int) (in.getDoubleExtra("start", 0) * 1000);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        surface = new SurfaceView(this);
        root.addView(surface, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        surface.getHolder().addCallback(this);
        root.setOnClickListener(v -> toggleControls());

        // top: title; bottom: transport, position, sound tracks
        titleView = label(in.getStringExtra("title"), 18);
        titleView.setPadding(dp(20), dp(16), dp(20), dp(8));
        titleView.setBackgroundColor(0x99000000);
        root.addView(titleView, new FrameLayout.LayoutParams(-1, -2, Gravity.TOP));

        controls = new LinearLayout(this);
        controls.setOrientation(LinearLayout.VERTICAL);
        controls.setBackgroundColor(0xB3000000);
        controls.setPadding(dp(16), dp(8), dp(16), dp(16));
        LinearLayout row1 = new LinearLayout(this);
        row1.setGravity(Gravity.CENTER_VERTICAL);
        time = label("0:00", 14);
        seek = new SeekBar(this);
        seek.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            public void onProgressChanged(SeekBar s, int p, boolean user) { if (user) time.setText(fmt(p) + " / " + fmt(s.getMax())); }
            public void onStartTrackingTouch(SeekBar s) { seekingByUser = true; ui.removeCallbacks(hide); }
            public void onStopTrackingTouch(SeekBar s) { seekingByUser = false; if (prepared) mp.seekTo(s.getProgress()); hideLater(); }
        });
        row1.addView(seek, new LinearLayout.LayoutParams(0, -2, 1));
        row1.addView(time, new LinearLayout.LayoutParams(-2, -2));
        controls.addView(row1);
        LinearLayout row2 = new LinearLayout(this);
        row2.setGravity(Gravity.CENTER);
        row2.addView(button("⏪ 10", v -> jump(-10000)));
        playBtn = button("⏸", v -> togglePlay());
        row2.addView(playBtn);
        row2.addView(button("10 ⏩", v -> jump(10000)));
        soundBtn = button("🔊 Sound", v -> chooseSound());
        soundBtn.setVisibility(View.GONE);
        row2.addView(soundBtn);
        row2.addView(button("✕", v -> finishWithPosition()));
        controls.addView(row2);
        root.addView(controls, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
        setContentView(root);

        streamUrl = in.getStringExtra("streamUrl");
        cookie = in.getStringExtra("cookie");
        hlsMode = in.getBooleanExtra("hls", false) && streamUrl != null;
        audioCount = in.getIntExtra("audioCount", 0);
        openSource(in.getStringExtra("url"), startMs);
        ui.post(tick);
        hideLater();
    }

    // ---- adaptive quality (HLS) with a way back to the original file ----
    // The adaptive stream has only the first sound track, and some phones may not send the sign-in with every piece of
    // it: if it fails, or another sound track is wanted, the same spot is opened from the original file instead.
    private String streamUrl, cookie;
    private boolean hlsMode, pickSoundAfterPrepare;
    private int audioCount;
    private SurfaceHolder holder;

    private int currentMs() { try { return prepared ? mp.getCurrentPosition() : startMs; } catch (Exception e) { return startMs; } }

    private void openSource(String url, int atMs) {
        if (mp != null) { try { mp.release(); } catch (Exception ignored) {} }
        prepared = false;
        startMs = atMs;
        audioTracks.clear(); audioNames.clear();
        mp = new MediaPlayer();
        try {
            Map<String, String> headers = new HashMap<>();
            if (cookie != null) headers.put("Cookie", cookie);
            mp.setDataSource(this, Uri.parse(url), headers);
        } catch (Exception e) {
            if (hlsMode) { toOriginal(atMs, false); return; }
            fail("Couldn't open this video: " + e.getMessage()); return;
        }
        if (holder != null) mp.setDisplay(holder);
        mp.setOnPreparedListener(p -> onPrepared());
        mp.setOnVideoSizeChangedListener((p, w, h) -> { videoW = w; videoH = h; fitSurface(); });
        mp.setOnCompletionListener(p -> { ended = true; finishWithPosition(); });
        mp.setOnErrorListener((p, what, extra) -> {
            if (hlsMode) { toOriginal(currentMs(), false); return true; }
            fail("This phone can't play this file (" + what + "/" + extra + "). Use the app's own player instead."); return true;
        });
        mp.prepareAsync();
    }

    /** Leave the adaptive stream for the original file at the same spot (after an error, or to pick another sound track). */
    private void toOriginal(int atMs, boolean thenPickSound) {
        hlsMode = false;
        pickSoundAfterPrepare = thenPickSound;
        if (!thenPickSound) Toast.makeText(this, "Playing the original file instead of the adaptive stream.", Toast.LENGTH_SHORT).show();
        openSource(streamUrl, atMs);
    }

    private void onPrepared() {
        prepared = true;
        seek.setMax(Math.max(1, mp.getDuration()));
        try {
            MediaPlayer.TrackInfo[] tracks = mp.getTrackInfo();
            for (int i = 0; i < tracks.length; i++) {
                if (tracks[i].getTrackType() != MediaPlayer.TrackInfo.MEDIA_TRACK_TYPE_AUDIO) continue;
                String lang = tracks[i].getLanguage();
                String name = lang == null || lang.equals("und") || lang.isEmpty() ? "Track " + (audioTracks.size() + 1)
                        : new Locale(lang).getDisplayLanguage() + " (" + (audioTracks.size() + 1) + ")";
                audioTracks.add(new int[]{i});
                audioNames.add(name);
            }
            if (audioTracks.size() > 1 || (hlsMode && audioCount > 1)) soundBtn.setVisibility(View.VISIBLE); // adaptive stream: the other tracks are in the original file
            audioChosen = audioTracks.isEmpty() ? -1 : 0;
        } catch (Exception ignored) {}
        if (startMs > 1000) mp.seekTo(startMs);
        mp.start();
        playBtn.setText("⏸");
        if (pickSoundAfterPrepare) { pickSoundAfterPrepare = false; chooseSound(); }
    }

    private void chooseSound() {
        if (hlsMode && audioCount > 1) { toOriginal(currentMs(), true); return; } // the adaptive stream has one track
        if (audioTracks.size() < 2) return;
        ui.removeCallbacks(hide);
        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle("Sound track")
                .setSingleChoiceItems(audioNames.toArray(new String[0]), audioChosen, (d, which) -> {
                    try { mp.selectTrack(audioTracks.get(which)[0]); audioChosen = which; soundBtn.setText("🔊 " + audioNames.get(which)); }
                    catch (Exception e) { Toast.makeText(this, "This phone can't switch to that sound track while playing.", Toast.LENGTH_LONG).show(); }
                    d.dismiss(); hideLater();
                })
                .setOnCancelListener(d -> hideLater())
                .show();
    }

    private void fitSurface() {
        if (videoW == 0 || videoH == 0) return;
        int w = root.getWidth(), h = root.getHeight();
        if (w == 0 || h == 0) { root.post(this::fitSurface); return; }
        float scale = Math.min(w / (float) videoW, h / (float) videoH);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams((int) (videoW * scale), (int) (videoH * scale), Gravity.CENTER);
        surface.setLayoutParams(lp);
    }

    private final Runnable tick = new Runnable() {
        public void run() {
            if (prepared && !seekingByUser) {
                int p = mp.getCurrentPosition();
                seek.setProgress(p);
                time.setText(fmt(p) + " / " + fmt(mp.getDuration()));
            }
            ui.postDelayed(this, 500);
        }
    };
    private final Runnable hide = () -> { if (prepared && mp.isPlaying()) { controls.setVisibility(View.GONE); titleView.setVisibility(View.GONE); } };
    private void hideLater() { ui.removeCallbacks(hide); ui.postDelayed(hide, 3500); }
    private void showControls() { controls.setVisibility(View.VISIBLE); titleView.setVisibility(View.VISIBLE); hideLater(); }
    private void toggleControls() { if (controls.getVisibility() == View.VISIBLE) hide.run(); else showControls(); }
    private void togglePlay() {
        if (!prepared) return;
        if (mp.isPlaying()) { mp.pause(); playBtn.setText("▶"); showControls(); ui.removeCallbacks(hide); }
        else { mp.start(); playBtn.setText("⏸"); hideLater(); }
    }
    private void jump(int ms) { if (prepared) { mp.seekTo(Math.max(0, Math.min(mp.getDuration(), mp.getCurrentPosition() + ms))); showControls(); } }

    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        if (e.getAction() != KeyEvent.ACTION_DOWN) return super.dispatchKeyEvent(e);
        boolean shown = controls.getVisibility() == View.VISIBLE;
        switch (e.getKeyCode()) {
            case KeyEvent.KEYCODE_DPAD_LEFT: case KeyEvent.KEYCODE_MEDIA_REWIND: if (!shown || !controls.hasFocus()) { jump(-10000); return true; } break;
            case KeyEvent.KEYCODE_DPAD_RIGHT: case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD: if (!shown || !controls.hasFocus()) { jump(10000); return true; } break;
            case KeyEvent.KEYCODE_DPAD_CENTER: case KeyEvent.KEYCODE_ENTER: if (!shown || !controls.hasFocus()) { togglePlay(); return true; } break;
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE: case KeyEvent.KEYCODE_SPACE: togglePlay(); return true;
            case KeyEvent.KEYCODE_MEDIA_PLAY: if (prepared && !mp.isPlaying()) togglePlay(); return true;
            case KeyEvent.KEYCODE_MEDIA_PAUSE: if (prepared && mp.isPlaying()) togglePlay(); return true;
            case KeyEvent.KEYCODE_DPAD_UP: case KeyEvent.KEYCODE_DPAD_DOWN: if (!shown) { showControls(); playBtn.requestFocus(); return true; } break;
        }
        return super.dispatchKeyEvent(e);
    }

    @Override
    public void onBackPressed() { finishWithPosition(); }

    private void finishWithPosition() {
        double t = prepared ? (ended ? mp.getDuration() : mp.getCurrentPosition()) / 1000.0 : startMs / 1000.0;
        double d = prepared ? Math.max(0, mp.getDuration()) / 1000.0 : 0; // a cluster video's position is saved with its length
        setResult(RESULT_OK, new Intent().putExtra("id", videoId).putExtra("t", t).putExtra("d", d).putExtra("ended", ended)
                .putExtra("cluster", getIntent().getBooleanExtra("cluster", false)));
        finish();
    }
    private void fail(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
        setResult(RESULT_CANCELED, new Intent().putExtra("id", videoId).putExtra("error", msg).putExtra("cluster", getIntent().getBooleanExtra("cluster", false)));
        finish();
    }

    @Override
    protected void onPause() { super.onPause(); if (prepared && mp.isPlaying()) { mp.pause(); playBtn.setText("▶"); } }

    @Override
    protected void onDestroy() { ui.removeCallbacksAndMessages(null); if (mp != null) { mp.release(); mp = null; } super.onDestroy(); }

    public void surfaceCreated(SurfaceHolder h) { holder = h; if (mp != null) mp.setDisplay(h); }
    public void surfaceChanged(SurfaceHolder h, int f, int w, int hh) {}
    public void surfaceDestroyed(SurfaceHolder h) { holder = null; if (mp != null) try { mp.setDisplay(null); } catch (Exception ignored) {} }

    private static String fmt(int ms) {
        int s = Math.max(0, ms / 1000), hr = s / 3600, m = (s % 3600) / 60, sec = s % 60;
        return hr > 0 ? String.format(Locale.US, "%d:%02d:%02d", hr, m, sec) : String.format(Locale.US, "%d:%02d", m, sec);
    }
    private int dp(int v) { return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()); }
    private TextView label(String s, int sp) { TextView t = new TextView(this); t.setText(s); t.setTextSize(sp); t.setTextColor(Color.WHITE); return t; }
    private Button button(String text, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextColor(Color.WHITE);
        b.setTextSize(16);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(0x33FFFFFF);
        bg.setCornerRadius(dp(10));
        b.setBackground(bg);
        b.setOnFocusChangeListener((v, has) -> bg.setStroke(has ? dp(3) : 0, MainActivity.ACCENT)); // visible focus for TV remotes
        b.setOnClickListener(l);
        b.setMinWidth(dp(64));
        b.setMinHeight(dp(48));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, -2);
        lp.setMargins(dp(6), dp(4), dp(6), dp(4));
        b.setLayoutParams(lp);
        return b;
    }
}
