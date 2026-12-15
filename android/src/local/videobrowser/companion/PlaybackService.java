package local.videobrowser.companion;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONObject;

/**
 * Keeps playback going with the screen off or the app in the background, and gives it a media notification,
 * lock-screen controls and headset / Bluetooth buttons: the phone's version of the desktop app's media keys and
 * taskbar buttons. The page reports what it's playing (MainActivity.Bridge.playerState); the buttons go back to the
 * page as window.__androidMedia(command).
 */
public class PlaybackService extends Service {
    private static final String CHANNEL = "playback";
    private static final int ID = 1;
    private static PlaybackService instance;
    private static JSONObject pending;

    private MediaSession session;
    private boolean foreground;
    private JSONObject last;

    // a song's cover (MainActivity.loadArt fetches it): shown while the state's artwork is this address
    private static String artUrl;
    private static Bitmap artBmp;

    static boolean hasArt(String url) { return artBmp != null && url.equals(artUrl); }

    static void art(String url, Bitmap b) {
        artUrl = url;
        artBmp = b;
        if (instance != null && instance.last != null && url.equals(instance.last.optString("artwork"))) instance.apply(instance.last);
    }

    private static Bitmap artFor(JSONObject s) {
        String u = s.optString("artwork", "");
        return !u.isEmpty() && u.equals(artUrl) ? artBmp : null;
    }

    static void update(Context ctx, JSONObject s) {
        if ("closed".equals(s.optString("state"))) { stop(ctx); return; }
        if (instance != null) { instance.apply(s); return; }
        pending = s;
        try {
            Intent i = new Intent(ctx, PlaybackService.class);
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i); else ctx.startService(i);
        } catch (Exception ignored) { /* not allowed right now (background start); the next report tries again */ }
    }

    static void stop(Context ctx) {
        pending = null;
        if (instance != null) instance.shutdown();
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, getString(R.string.channel_playback), NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        session = new MediaSession(this, "SmileVideoViewer");
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { send("play"); }
            @Override public void onPause() { send("pause"); }
            @Override public void onSkipToNext() { send("next"); }
            @Override public void onSkipToPrevious() { send("prev"); }
            @Override public void onFastForward() { send("forward"); }
            @Override public void onRewind() { send("rewind"); }
            @Override public void onSeekTo(long pos) { send("seek:" + (pos / 1000.0)); }
            @Override public void onStop() { send("pause"); }
        });
        session.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (action != null) send(action); // a notification button
        JSONObject s = pending;
        pending = null;
        if (s != null) apply(s);
        else if (!foreground) { // started without anything to show: satisfy startForeground, then go away
            startInForeground(build(new JSONObject(), false));
            shutdown();
        }
        return START_NOT_STICKY;
    }

    private void send(String command) {
        MainActivity a = MainActivity.current;
        if (a != null) a.runOnUiThread(() -> a.media(command));
    }

    private long lastState;

    void apply(JSONObject s) {
        last = s;
        boolean playing = "playing".equals(s.optString("state"));
        boolean hasPrev = s.optBoolean("hasPrev"), hasNext = s.optBoolean("hasNext");
        String album = s.optString("album", ""); // music: the song's album; a video: the app's name
        MediaMetadata.Builder meta = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, s.optString("title"))
                .putString(MediaMetadata.METADATA_KEY_ARTIST, s.optString("subtitle"))
                .putString(MediaMetadata.METADATA_KEY_ALBUM, album.isEmpty() ? getString(R.string.app_name) : album)
                .putLong(MediaMetadata.METADATA_KEY_DURATION, s.optLong("duration"));
        Bitmap art = artFor(s);
        if (art != null) meta.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, art).putBitmap(MediaMetadata.METADATA_KEY_ART, art);
        session.setMetadata(meta.build());
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SEEK_TO | PlaybackState.ACTION_FAST_FORWARD | PlaybackState.ACTION_REWIND | PlaybackState.ACTION_STOP;
        if (hasPrev) actions |= PlaybackState.ACTION_SKIP_TO_PREVIOUS;
        if (hasNext) actions |= PlaybackState.ACTION_SKIP_TO_NEXT;
        session.setPlaybackState(new PlaybackState.Builder()
                .setActions(actions)
                .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED, s.optLong("position"), playing ? 1f : 0f)
                .build());
        Notification n = build(s, playing);
        if (!foreground) startInForeground(n);
        else getSystemService(NotificationManager.class).notify(ID, n);
        lastState = System.currentTimeMillis();
    }

    private void startInForeground(Notification n) {
        if (Build.VERSION.SDK_INT >= 29) startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(ID, n);
        foreground = true;
    }

    @SuppressWarnings("deprecation")
    private Notification build(JSONObject s, boolean playing) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        b.setSmallIcon(R.drawable.ic_notify)
                .setContentTitle(s.optString("title", getString(R.string.app_name)))
                .setContentText(s.optString("subtitle", ""))
                .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT))
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setOngoing(playing)
                .addAction(action(android.R.drawable.ic_media_previous, "Previous", "prev"))
                .addAction(playing ? action(android.R.drawable.ic_media_pause, "Pause", "pause") : action(android.R.drawable.ic_media_play, "Play", "play"))
                .addAction(action(android.R.drawable.ic_media_next, "Next", "next"))
                .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(0, 1, 2));
        Bitmap art = artFor(s);
        if (art != null) b.setLargeIcon(art);
        return b.build();
    }

    private Notification.Action action(int icon, String title, String command) {
        Intent i = new Intent(this, PlaybackService.class).setAction(command);
        PendingIntent pi = PendingIntent.getService(this, command.hashCode(), i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Action.Builder(icon, title, pi).build();
    }

    private void shutdown() {
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE); else stopForeground(true);
        foreground = false;
        stopSelf();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) { shutdown(); }

    @Override
    public void onDestroy() {
        if (instance == this) instance = null;
        if (session != null) { session.setActive(false); session.release(); }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
