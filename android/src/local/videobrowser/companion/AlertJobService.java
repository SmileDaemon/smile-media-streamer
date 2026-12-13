package local.videobrowser.companion;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.HttpURLConnection;
import java.net.URL;

/**
 * New-episode alerts while the app is closed. About once an hour (when the phone has a network) Android runs this
 * job; it asks the PC for new episodes with the phone's alerts-only token (made in Settings → This phone app;
 * /api/alerts, which shows nothing but the new-episode list) and posts a notification for each one not seen yet.
 * Needs Tailscale (or the home network) to reach the PC; when it can't, it quietly tries again next time.
 * No push service is involved: the phone asks, the PC answers.
 */
public class AlertJobService extends JobService {
    private static final int JOB_ID = 4201;
    private static final String CHANNEL = "episodes";

    /** Turn the hourly check on (with the token from the PC) or off (token null). */
    static void schedule(Context ctx, String token) {
        SharedPreferences prefs = ctx.getSharedPreferences("app", MODE_PRIVATE);
        JobScheduler js = ctx.getSystemService(JobScheduler.class);
        if (token == null || token.isEmpty()) {
            prefs.edit().remove("alertToken").apply();
            js.cancel(JOB_ID);
            return;
        }
        prefs.edit().putString("alertToken", token).apply();
        if (!prefs.contains("alertSince")) prefs.edit().putLong("alertSince", System.currentTimeMillis()).apply();
        js.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(ctx, AlertJobService.class))
                .setPeriodic(60 * 60 * 1000L)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPersisted(true)
                .build());
    }

    static boolean scheduled(Context ctx) {
        return ctx.getSharedPreferences("app", MODE_PRIVATE).getString("alertToken", null) != null;
    }

    @Override
    public boolean onStartJob(final JobParameters params) {
        new Thread(() -> {
            try { check(); } catch (Exception ignored) {}
            jobFinished(params, false);
        }).start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) { return true; }

    private void check() throws Exception {
        SharedPreferences prefs = getSharedPreferences("app", MODE_PRIVATE);
        String server = prefs.getString("server", null), token = prefs.getString("alertToken", null);
        if (server == null || token == null) return;
        HttpURLConnection c = (HttpURLConnection) new URL(server + "api/alerts").openConnection();
        c.setRequestProperty("Authorization", "Bearer " + token); // in a header, so the token never appears in a URL
        c.setConnectTimeout(15000);
        c.setReadTimeout(15000);
        int code = c.getResponseCode();
        if (code == 401 || code == 403) { schedule(this, null); return; } // token revoked on the PC: stop asking
        if (code != 200) return;
        JSONObject o = new JSONObject(MainActivity.read(c.getInputStream()));
        c.disconnect();
        if (!o.optBoolean("enabled", true)) return;
        JSONArray list = o.optJSONArray("notices");
        if (list == null) list = new JSONArray();
        long since = prefs.getLong("alertSince", 0), newest = since;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null)
            nm.createNotificationChannel(new NotificationChannel(CHANNEL, "New episodes", NotificationManager.IMPORTANCE_DEFAULT));
        int shown = 0;
        for (int i = 0; i < list.length(); i++) {
            JSONObject n = list.getJSONObject(i);
            long at = n.optLong("at");
            if (at <= since) continue;
            newest = Math.max(newest, at);
            if (shown++ >= 5) continue; // a burst of new files: five notifications are enough
            Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    .putExtra("openVideo", n.optString("id"));
            Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
            b.setSmallIcon(R.drawable.ic_notify)
                    .setContentTitle("New episode: " + n.optString("show") + " " + n.optString("code"))
                    .setContentText(n.optString("title"))
                    .setAutoCancel(true)
                    .setGroup("episodes")
                    .setContentIntent(PendingIntent.getActivity(this, n.optString("id").hashCode(), open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
            nm.notify(("ep-" + n.optString("id")).hashCode(), b.build());
        }
        prefs.edit().putLong("alertSince", newest).apply();
        announcements(o.optJSONArray("announcements"), prefs, nm);
    }

    /** 📣 Unread announcements (already filtered for this person by the PC): one notification each, newest first, at most 3. */
    private void announcements(JSONArray list, SharedPreferences prefs, NotificationManager nm) throws Exception {
        if (list == null || list.length() == 0) return;
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel("announcements") == null)
            nm.createNotificationChannel(new NotificationChannel("announcements", "Announcements", NotificationManager.IMPORTANCE_DEFAULT));
        long since = prefs.getLong("annSince", 0), newest = since;
        if (since == 0) since = System.currentTimeMillis() - 24 * 3600e3 > 0 ? (long) (System.currentTimeMillis() - 24 * 3600e3) : 0; // first run: only the last day
        int shown = 0;
        for (int i = 0; i < list.length(); i++) {
            JSONObject a = list.getJSONObject(i);
            long at = a.optLong("at");
            if (at <= since) continue;
            newest = Math.max(newest, at);
            if (shown++ >= 3) continue;
            // a video leaving the library: open its details (with ⬇ Download a copy); anything else: the Announcements page
            boolean leaving = "media-removed".equals(a.optString("kind")) && a.optString("videoId").matches("[a-f0-9]{16}");
            Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            if (leaving) open.putExtra("openVideo", a.optString("videoId")); else open.putExtra("openView", "announcements");
            Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, "announcements") : new Notification.Builder(this);
            String text = a.optString("text");
            b.setSmallIcon(R.drawable.ic_notify)
                    .setContentTitle(leaving ? "⏳ Leaving the library soon" : "📣 Smile Media Streamer")
                    .setContentText(text)
                    .setStyle(new Notification.BigTextStyle().bigText(text))
                    .setAutoCancel(true)
                    .setContentIntent(PendingIntent.getActivity(this, ("ann-" + a.optString("id")).hashCode(), open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
            nm.notify(("ann-" + a.optString("id")).hashCode(), b.build());
        }
        prefs.edit().putLong("annSince", Math.max(newest, since)).apply();
    }
}
