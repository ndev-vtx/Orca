/*
 * MediaPlaybackService.java
 * Foreground media-playback service for Orca's Android APK.
 *
 * The music itself streams in the WebView (YouTube IFrame player). This
 * service exists purely to keep the process alive and the OS media surface
 * healthy when the screen locks or the app is backgrounded:
 *   - runs as a foreground service with foregroundServiceType="mediaPlayback"
 *   - holds a partial PowerManager.WakeLock (CPU stays on for decoding)
 *   - publishes an active MediaSessionCompat so lock-screen / notification
 *     controls (prev / play-pause / next) appear and work
 *   - shows a persistent media-style notification while audio plays
 *
 * Commands from the notification/session are relayed to the web layer as
 * window events ("orcamedia") via the emitter the OrcaMedia plugin installs;
 * the web player performs the actual play/pause/skip in the WebView.
 */
package com.orca.music;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;

import androidx.core.app.NotificationCompat;

import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.datasource.DefaultHttpDataSource;

public class MediaPlaybackService extends Service {

    public static final String TAG = "OrcaAudio";
    public static final String CHANNEL_ID = "orca_playback";

    /**
     * Chrome desktop UA for stream fetches: mirror/proxy instances (Piped,
     * Invidious, Cobalt) and googlevideo both serve without fuss, and it
     * matches the WebView's own hardened UA in MainActivity.
     */
    private static final String ORCA_HTTP_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    public static final int NOTIFICATION_ID = 4264;

    public static final String ACTION_PLAYPAUSE = "com.orca.music.MEDIA_PLAYPAUSE";
    public static final String ACTION_NEXT = "com.orca.music.MEDIA_NEXT";
    public static final String ACTION_PREV = "com.orca.music.MEDIA_PREV";
    public static final String ACTION_NATIVE_LOAD = "com.orca.music.NATIVE_LOAD";
    public static final String ACTION_NATIVE_PLAY = "com.orca.music.NATIVE_PLAY";
    public static final String ACTION_NATIVE_PAUSE = "com.orca.music.NATIVE_PAUSE";
    public static final String ACTION_NATIVE_PRELOAD = "com.orca.music.NATIVE_PRELOAD";

    /** Web-command relay, installed by OrcaMediaPlugin (bridge -> window event). */
    public interface Emitter {
        void emit(String json);
    }

    private static volatile Emitter emitter;

    public static void setEmitter(Emitter e) {
        emitter = e;
    }

    private static MediaPlaybackService instance;

    private MediaSessionCompat session;
    private PowerManager.WakeLock wakeLock;
    private String title = "Orca";
    private String artist = "";
    private String playing = "false";

    /*
     * Native audio sink (Media3 / ExoPlayer). When the web layer hands the
     * service a direct stream URL, playback runs HERE — inside the foreground
     * service — so Android cannot suspend it when the screen locks or the app
     * is backgrounded (WebView/iframe audio gets suspended; this does not).
     * Position/duration/state stream back to the web UI as "orcaaudio"
     * window events relayed by OrcaMediaPlugin.
     */
    private ExoPlayer player;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private boolean progressTicking = false;
    /* Bounded native auto-retry: one silent recovery per loaded item when
       ExoPlayer throws a source/network error. Without this, a mid-stream
       403/expired-URL error in the BACKGROUND (WebView frozen, JS unable to
       recover) killed playback permanently — the "background music dies
       abruptly" report. Reset on every nativeLoad and item transition. */
    private boolean errorRetryUsed = false;
    /* Persisted playback rate (speed / slowed+reverb pitch). ExoPlayer resets
       playback parameters on every new MediaItem, so nativeLoad re-applies
       them — the web layer's nativeRate call often arrives while the service
       is still starting and would otherwise be dropped. */
    private float rateSpeed = 1.0f;
    private float ratePitch = 1.0f;
    /*
     * Native queue continuation: the web layer preloads the NEXT track's
     * resolved stream URL here while the current one plays. ExoPlayer then
     * advances to it by itself when the current item ends — no WebView JS
     * involved — so backgrounded / screen-locked playback keeps going even
     * when Android freezes the page. Preloaded-track metadata is kept so the
     * media notification follows the auto-advanced track.
     */
    private static class TrackMeta {
        final String title;
        final String artist;
        TrackMeta(String title, String artist) {
            this.title = title == null || title.isEmpty() ? "Orca" : title;
            this.artist = artist == null ? "" : artist;
        }
    }
    private final java.util.Map<String, TrackMeta> metaByVideoId = new java.util.concurrent.ConcurrentHashMap<>();

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        instance = this;

        session = new MediaSessionCompat(this, "OrcaPlayback");
        session.setCallback(new MediaSessionCompat.Callback() {
            /* With the native (ExoPlayer) sink, play/pause are handled right
               here — no WebView round-trip, so lock-screen controls keep
               working even when the WebView is paused. Next/prev stay with
               the web layer, which owns the queue. */
            @Override public void onPlay() {
                if (hasNativeStream()) nativePlay(); else emitCommand("playpause");
            }
            @Override public void onPause() {
                if (hasNativeStream()) nativePause(); else emitCommand("playpause");
            }
            /* Native queue: next/prev work with the WebView frozen — JS is
               only asked when no preloaded neighbour exists. */
            @Override public void onSkipToNext() {
                if (player != null && player.hasNextMediaItem()) {
                    player.seekToNextMediaItem();
                } else {
                    emitCommand("next");
                }
            }
            @Override public void onSkipToPrevious() {
                if (player != null && player.getCurrentMediaItemIndex() > 0) {
                    player.seekToPreviousMediaItem();
                } else {
                    emitCommand("prev");
                }
            }
        });
        session.setActive(true);

        wakeLock = ((PowerManager) getSystemService(Context.POWER_SERVICE))
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "orca:playback");
        wakeLock.setReferenceCounted(false);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_PLAYPAUSE.equals(action)
                || ACTION_NEXT.equals(action)
                || ACTION_PREV.equals(action)) {
            /* A started-foreground service must call startForeground promptly
               on every startForegroundService() — even command-only relaunches. */
            if (session != null) startAsForeground();
            if (ACTION_PLAYPAUSE.equals(action) && hasNativeStream()) {
                /* Native sink live: control ExoPlayer directly — the media
                   notification keeps working even if the WebView is dead. */
                if ("true".equals(playing)) nativePause();
                else nativePlay();
                return START_STICKY;
            }
            if (ACTION_NEXT.equals(action)) emitCommand("next");
            else if (ACTION_PREV.equals(action)) emitCommand("prev");
            else emitCommand("playpause");
            return START_STICKY;
        }

        /* Native-sink control actions (ExoPlayer inside this service). */
        if (ACTION_NATIVE_LOAD.equals(action)) {
            Log.d(TAG, "onStartCommand NATIVE_LOAD");
            String url = intent.getStringExtra("url");
            long resumeMs = intent.getLongExtra("resumeMs", 0L);
            if (intent.getStringExtra("title") != null) title = intent.getStringExtra("title");
            if (intent.getStringExtra("artist") != null) artist = intent.getStringExtra("artist");
            String videoId = intent.getStringExtra("videoId");
            startAsForeground();
            nativeLoad(url, resumeMs, videoId);
            if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire();
            return START_STICKY;
        }
        if (ACTION_NATIVE_PRELOAD.equals(action)) {
            String url = intent.getStringExtra("url");
            String videoId = intent.getStringExtra("videoId");
            String pTitle = intent.getStringExtra("title");
            String pArtist = intent.getStringExtra("artist");
            nativePreload(url, videoId, pTitle, pArtist);
            return START_STICKY;
        }
        if (ACTION_NATIVE_PLAY.equals(action)) {
            nativePlay();
            return START_STICKY;
        }
        if (ACTION_NATIVE_PAUSE.equals(action)) {
            nativePause();
            return START_STICKY;
        }

        title = intent != null ? intent.getStringExtra("title") : null;
        artist = intent != null ? intent.getStringExtra("artist") : null;
        playing = intent != null ? intent.getStringExtra("playing") : "false";
        if (title == null || title.isEmpty()) title = "Orca";

        startAsForeground();
        updateSession();
        if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire();
        return START_STICKY;
    }

    /** Live state updates (track change / play-pause) without a restart. */
    public void update(String newTitle, String newArtist, String newPlaying) {
        if (newTitle != null && !newTitle.isEmpty()) title = newTitle;
        if (newArtist != null) artist = newArtist;
        if (newPlaying != null) playing = newPlaying;
        updateSession();
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification());
    }

    private void startAsForeground() {
        Notification notification = buildNotification();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void updateSession() {
        if (session == null) return;
        MediaMetadataCompat.Builder meta = new MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, artist)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, "Orca");
        session.setMetadata(meta.build());

        final int state = "true".equals(playing)
            ? PlaybackStateCompat.STATE_PLAYING
            : PlaybackStateCompat.STATE_PAUSED;
        session.setPlaybackState(new PlaybackStateCompat.Builder()
            .setActions(
                PlaybackStateCompat.ACTION_PLAY
                    | PlaybackStateCompat.ACTION_PAUSE
                    | PlaybackStateCompat.ACTION_PLAY_PAUSE
                    | PlaybackStateCompat.ACTION_SKIP_TO_NEXT
                    | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS)
            .setState(state, 0, 1f)
            .build());
    }

    /* --------------------------------------------- native (ExoPlayer) ---- */

    private void ensurePlayer() {
        if (player != null) return;
        /*
         * Browser-grade HTTP stack for stream fetching. ExoPlayer's defaults
         * break real-world mirror streams twice over:
         *   - the default "ExoPlayerLib/..." User-Agent is rejected by some
         *     Piped/Invidious proxy instances (403);
         *   - cross-protocol redirects (https -> http and back, common on
         *     proxy URLs) are NOT followed by default, so playback dies on
         *     the first 301.
         * A Chrome UA + explicit redirect allowance + short timeouts fix both.
         */
        DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
            .setUserAgent(ORCA_HTTP_UA)
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(8000)
            .setReadTimeoutMs(8000);
        player = new ExoPlayer.Builder(this, new DefaultMediaSourceFactory(httpFactory))
            .setAudioAttributes(
                new AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .build(),
                true /* handle audio focus */)
            .setHandleAudioBecomingNoisy(true) /* pause on headphone unplug */
            .setWakeMode(C.WAKE_MODE_NETWORK) /* keep wifi/cpu awake while streaming */
            .build();
        player.addListener(new Player.Listener() {
            @Override public void onIsPlayingChanged(boolean isPlaying) {
                playing = isPlaying ? "true" : "false";
                emitAudioState(isPlaying ? "playing" : "paused");
                updateSession();
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification());
                setProgressTicking(isPlaying);
            }

            @Override public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_ENDED) emitAudioState("ended");
                else if (state == Player.STATE_BUFFERING) emitAudioState("buffering");
            }

            @Override public void onMediaItemTransition(androidx.media3.common.MediaItem mediaItem, int reason) {
                /* Auto-advance into the preloaded next track — announce the
                   new videoId so the web layer syncs its queue cursor when it
                   wakes up (and instantly if the WebView is alive). */
                String videoId = mediaItem == null ? null : mediaItem.mediaId;
                Log.d(TAG, "onMediaItemTransition reason=" + reason + " videoId=" + videoId);
                TrackMeta meta = videoId == null ? null : metaByVideoId.get(videoId);
                if (meta != null) {
                    title = meta.title;
                    artist = meta.artist;
                }
                playing = "true";
                updateSession();
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification());
                errorRetryUsed = false;
                if (videoId != null && !videoId.isEmpty()) {
                    emitAudioTrack(videoId, title, artist);
                }
                setProgressTicking(true);
            }

            @Override public void onPlayerError(PlaybackException error) {
                String msg = error.getMessage() == null ? "native playback error" : error.getMessage();
                Log.e(TAG, "onPlayerError: " + msg, error);
                setProgressTicking(false);
                if (!errorRetryUsed) {
                    errorRetryUsed = true;
                    Log.w(TAG, "onPlayerError: native auto-retry");
                    mainHandler.postDelayed(() -> {
                        if (player == null) return;
                        try {
                            /* Expired mirror URL: hop to the next preloaded
                               item (a different, fresher stream) when one is
                               queued; otherwise give the same item one more
                               prepare from its start. */
                            if (player.hasNextMediaItem()) {
                                player.seekToNextMediaItem();
                            } else {
                                player.seekToDefaultPosition();
                            }
                            player.prepare();
                            player.play();
                        } catch (Exception e) {
                            Log.e(TAG, "native auto-retry failed", e);
                            emitAudioMessage("error", msg);
                        }
                    }, 600);
                    return;
                }
                emitAudioMessage("error", msg);
            }
        });
    }

    /*
     * ExoPlayer MUST be created and accessed from one thread. Capacitor
     * plugin methods run on a bridge background thread while service intents
     * arrive on the main thread — a plugin-thread nativeLoad followed by a
     * main-thread tick throws "Player is accessed on the wrong thread" and
     * kills playback silently. EVERY player operation therefore hops to the
     * main handler first.
     */
    private void runOnMain(Runnable r) {
        if (Looper.myLooper() == mainHandler.getLooper()) r.run();
        else mainHandler.post(r);
    }

    /** Hand a direct stream URL to the service's own ExoPlayer. */
    public void nativeLoad(String url, long resumeMs) {
        nativeLoad(url, resumeMs, null);
    }

    public void nativeLoad(String url, long resumeMs, String videoId) {
        if (url == null || url.isEmpty()) return;
        final String fTitle = title;
        final String fArtist = artist;
        runOnMain(() -> {
            ensurePlayer();
            Log.d(TAG, "nativeLoad resume=" + resumeMs + " videoId=" + videoId + " url=" + url);
            androidx.media3.common.MediaItem item = MediaItem.fromUri(Uri.parse(url));
            if (videoId != null && !videoId.isEmpty()) {
                item = item.buildUpon().setMediaId(videoId).build();
                metaByVideoId.put(videoId, new TrackMeta(fTitle, fArtist));
            }
            errorRetryUsed = false;
            player.setMediaItem(item, Math.max(0L, resumeMs));
            player.prepare();
            applyRate();
            player.setPlayWhenReady(true);
            playing = "true";
        });
    }

    /**
     * Queue the NEXT track's resolved stream URL natively. ExoPlayer then
     * transitions to it automatically when the current item ends — gapless
     * in the foreground, and background-continuous when the WebView is
     * frozen. The playlist is capped at 2 items (current + next).
     */
    public void nativePreload(String url, String videoId, String preloadTitle, String preloadArtist) {
        if (url == null || url.isEmpty() || videoId == null || videoId.isEmpty()) return;
        metaByVideoId.put(videoId, new TrackMeta(preloadTitle, preloadArtist));
        androidx.media3.common.MediaItem item = MediaItem.fromUri(Uri.parse(url))
            .buildUpon().setMediaId(videoId).build();
        runOnMain(() -> {
            if (player == null) return;
            int count = player.getMediaItemCount();
            if (count == 0) return; /* nothing playing — ignore */
            /* Queue DEPTH 4 (current + up to 3 preloaded): ExoPlayer advances
               natively through several tracks with ZERO WebView involvement —
               this is what keeps music alive once Android throttles/freezes
               background JS (the "worked at first, died later" lifecycle).
               Dedupe pending items by videoId, evict the oldest pending. */
            for (int i = 1; i < count; i++) {
                if (videoId.equals(player.getMediaItemAt(i).mediaId)) {
                    player.removeMediaItem(i);
                    count -= 1;
                    i -= 1;
                }
            }
            if (count >= 4) {
                player.removeMediaItem(1);
                count -= 1;
            }
            player.addMediaItem(item);
            Log.d(TAG, "nativePreload videoId=" + videoId + " depth=" + (count));
        });
    }

    /** Web layer woke up — publish authoritative native state for re-sync. */
    public void requestSync() {
        runOnMain(() -> {
            if (player == null) return;
            androidx.media3.common.MediaItem cur = player.getCurrentMediaItem();
            String videoId = cur == null ? "" : cur.mediaId;
            Emitter e = emitter;
            if (e == null) return;
            String safeId = videoId.replace("\\", "\\\\").replace("\"", "\\\"");
            String safeTitle = title.replace("\\", "\\\\").replace("\"", "\\\"");
            String safeArtist = artist.replace("\\", "\\\\").replace("\"", "\\\"");
            e.emit("{\"kind\":\"audio\",\"state\":\"sync\",\"videoId\":\"" + safeId
                + "\",\"title\":\"" + safeTitle
                + "\",\"artist\":\"" + safeArtist
                + "\",\"playing\":" + player.isPlaying()
                + ",\"positionMs\":" + nativePosition()
                + ",\"durationMs\":" + nativeDuration() + "}");
        });
    }

    public static void requestSyncInstance() {
        MediaPlaybackService svc = instance;
        if (svc != null) svc.requestSync();
    }

    private void applyRate() {
        runOnMain(() -> {
            if (player != null && (rateSpeed != 1.0f || ratePitch != 1.0f)) {
                player.setPlaybackParameters(new androidx.media3.common.PlaybackParameters(rateSpeed, ratePitch));
            }
        });
    }

    public void nativePlay() {
        runOnMain(() -> { if (player != null) player.play(); });
    }

    public void nativePause() {
        runOnMain(() -> { if (player != null) player.pause(); });
    }

    public void nativeSeek(long positionMs) {
        runOnMain(() -> { if (player != null) player.seekTo(Math.max(0L, positionMs)); });
    }

    public void nativeSetVolume(float volume) {
        runOnMain(() -> { if (player != null) player.setVolume(Math.max(0f, Math.min(1f, volume))); });
    }

    /** Playback speed (and pitch, for slowed/sped-up character). */
    public void nativeSetRate(float speed, float pitch) {
        rateSpeed = Math.max(0.5f, Math.min(2.5f, speed));
        ratePitch = Math.max(0.5f, Math.min(2.5f, pitch));
        // ExoPlayer has no setPitch() — speed/pitch travel together in PlaybackParameters.
        applyRate();
    }

    /** Full stop: drop the stream and let the process idle (wake lock released by onDestroy caller). */
    public void nativeStop() {
        runOnMain(() -> {
            if (player != null) {
                player.stop();
                player.clearMediaItems();
            }
        });
        metaByVideoId.clear();
        setProgressTicking(false);
    }

    public boolean hasNativeStream() {
        return player != null && player.getMediaItemCount() > 0;
    }

    private long nativePosition() {
        return player == null ? 0L : Math.max(0L, player.getCurrentPosition());
    }

    private long nativeDuration() {
        if (player == null) return 0L;
        long d = player.getDuration();
        return d < 0 ? 0L : d;
    }

    private void emitAudioState(String state) {
        Emitter e = emitter;
        if (e == null) return;
        e.emit("{\"kind\":\"audio\",\"state\":\"" + state
            + "\",\"positionMs\":" + nativePosition()
            + ",\"durationMs\":" + nativeDuration() + "}");
    }

    private void emitAudioMessage(String state, String message) {
        Emitter e = emitter;
        if (e == null) return;
        String safe = message.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", " ");
        e.emit("{\"kind\":\"audio\",\"state\":\"" + state
            + "\",\"positionMs\":" + nativePosition()
            + ",\"durationMs\":" + nativeDuration()
            + ",\"message\":\"" + safe + "\"}");
    }

    /** Announce a native auto-advance: the playing videoId changed. */
    private void emitAudioTrack(String videoId, String trackTitle, String trackArtist) {
        Emitter e = emitter;
        if (e == null) return;
        String safeId = videoId.replace("\\", "\\\\").replace("\"", "\\\"");
        String safeTitle = trackTitle.replace("\\", "\\\\").replace("\"", "\\\"");
        String safeArtist = trackArtist.replace("\\", "\\\\").replace("\"", "\\\"");
        e.emit("{\"kind\":\"audio\",\"state\":\"track\",\"videoId\":\"" + safeId
            + "\",\"title\":\"" + safeTitle
            + "\",\"artist\":\"" + safeArtist
            + "\",\"positionMs\":0,\"durationMs\":" + nativeDuration() + "}");
    }

    /* 500ms position ticker while the native sink is playing. */
    private final Runnable progressTick = new Runnable() {
        @Override public void run() {
            if (player == null || !player.isPlaying()) {
                progressTicking = false;
                return;
            }
            emitAudioState("progress");
            mainHandler.postDelayed(this, 500);
        }
    };

    private void setProgressTicking(boolean running) {
        if (running && !progressTicking) {
            progressTicking = true;
            mainHandler.postDelayed(progressTick, 500);
        } else if (!running) {
            progressTicking = false;
            mainHandler.removeCallbacks(progressTick);
        }
    }

    private Notification buildNotification() {
        boolean isPlaying = "true".equals(playing);
        Intent openApp = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent contentPi = PendingIntent.getActivity(
            this, 0, openApp,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent playPausePi = servicePendingIntent(ACTION_PLAYPAUSE, 1);
        PendingIntent nextPi = servicePendingIntent(ACTION_NEXT, 2);
        PendingIntent prevPi = servicePendingIntent(ACTION_PREV, 3);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(title)
            .setContentText(artist.isEmpty() ? "Orca" : artist)
            .setContentIntent(contentPi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .addAction(android.R.drawable.ic_media_previous, "Previous", prevPi)
            .addAction(
                isPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                isPlaying ? "Pause" : "Play",
                playPausePi)
            .addAction(android.R.drawable.ic_media_next, "Next", nextPi)
            .setStyle(new androidx.media.app.NotificationCompat.MediaStyle()
                .setMediaSession(session.getSessionToken())
                .setShowActionsInCompactView(0, 1, 2))
            .build();
    }

    private PendingIntent servicePendingIntent(String action, int requestCode) {
        Intent intent = new Intent(this, MediaPlaybackService.class).setAction(action);
        return PendingIntent.getService(
            this, requestCode, intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private void emitCommand(String command) {
        Emitter e = emitter;
        if (e != null) e.emit("{\"action\":\"" + command + "\"}");
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Orca playback", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Media controls while Orca plays music");
            channel.setShowBadge(false);
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(channel);
        }
    }

    @Override
    public void onDestroy() {
        setProgressTicking(false);
        if (player != null) {
            player.release();
            player = null;
        }
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (session != null) {
            session.release();
            session = null;
        }
        instance = null;
        super.onDestroy();
    }

    public static boolean isRunning() {
        return instance != null;
    }

    /** Live instance for same-process direct calls (may be null). */
    public static MediaPlaybackService running() {
        return instance;
    }

    public static void updateInstance(String title, String artist, String playing) {
        MediaPlaybackService svc = instance;
        if (svc != null) svc.update(title, artist, playing);
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
