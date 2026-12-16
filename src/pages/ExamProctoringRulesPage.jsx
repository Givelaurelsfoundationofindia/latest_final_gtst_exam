import React, { useState, useRef, useContext, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { AuthContext } from "../context/AuthContext";
import { SystemCheckContext } from "../context/SystemCheckContext";
import { LiveInvigilationContext } from "../context/LiveInvigilationContext";
import Header from "../components/common/Header";
import Footer from "../components/common/Footer";
import { recordPresence, acceptProctoringRules } from "../services/examService";
import { usePreventBackNavigation } from "../hooks/usePreventBackNavigation";

// Static bundled rules rendered directly without calling /api/exam/rules.
const EXAM_RULES = [
  "Log in and complete all system checks only during the permitted exam window.",
  "Keep your camera and microphone switched on and unmuted for the entire duration of the exam.",
  "Remain visible within the camera frame at all times and do not leave your seat.",
  "Do not use mobile phones, books, notes, or any other external assistance.",
  "Do not communicate with any other person during the examination.",
  "Do not switch tabs, minimize the window, or exit fullscreen mode once the exam has started.",
  "Copying, screenshotting, recording or sharing exam content in any form is strictly prohibited.",
  "Report any technical issue immediately using the Help / Support option — do not close the browser.",
  "The exam will be automatically submitted once the time limit expires; no extensions will be granted.",
  "Violation of any of the above rules may lead to disqualification and cancellation of your candidature.",
];

// Seconds -> "m:ss" (or "h:mm:ss"); "--:--" until the length is known.
const formatVideoTime = (seconds) => {
  if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};

const YOUTUBE_VIDEO_ID = "Hc2Mt9bHDfg";
const SEEK_AHEAD_TOLERANCE_SECONDS = 0.75;
const END_COMPLETION_TOLERANCE_SECONDS = 1.25;
let youtubeApiPromise = null;

function loadYouTubePlayerApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (youtubeApiPromise) return youtubeApiPromise;

  youtubeApiPromise = new Promise((resolve, reject) => {
    let settled = false;
    const previousReady = window.onYouTubeIframeAPIReady;
    const script = document.createElement("script");
    const timeout = setTimeout(() => finish(new Error("YouTube player API timed out.")), 20000);

    const finish = (error, api) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (window.onYouTubeIframeAPIReady === handleReady) {
        window.onYouTubeIframeAPIReady = previousReady;
      }
      if (error) reject(error);
      else resolve(api);
    };
    const handleReady = () => {
      try {
        previousReady?.();
      } finally {
        if (window.YT?.Player) finish(null, window.YT);
        else finish(new Error("YouTube player API did not initialize."));
      }
    };

    window.onYouTubeIframeAPIReady = handleReady;
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.onerror = () => finish(new Error("Unable to load the YouTube player API."));
    document.head.appendChild(script);
  }).catch((error) => {
    youtubeApiPromise = null;
    throw error;
  });

  return youtubeApiPromise;
}

const ExamProctoringRulesPage = () => {
  const navigate = useNavigate();
  usePreventBackNavigation();
  const { student, token } = useContext(AuthContext);
  const { completeProctoringRules, resetSystemCheck, examSettings, settingsLoaded } = useContext(SystemCheckContext);
  const {
    enabled: liveEnabled,
    configLoaded: liveConfigLoaded,
    monitoringPlatform,
    screenShareSupported,
    screenSharePreGranted,
    screenShareBusy,
    screenShareError,
    requestScreenSharePermission,
  } = useContext(LiveInvigilationContext);


  const playerContainerRef = useRef(null);
  const playerRef = useRef(null);
  const [videoLoading, setVideoLoading] = useState(true);
  const [videoError, setVideoError] = useState('');
  const [videoRetry, setVideoRetry] = useState(0);
  const [videoPlayerReady, setVideoPlayerReady] = useState(false);
  const [videoCompleted, setVideoCompleted] = useState(false);
  const [videoTime, setVideoTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(0);
  const [needsPlayClick, setNeedsPlayClick] = useState(true);
  const [autoplayMuted, setAutoplayMuted] = useState(false);
  const [autoplayNeedsInteraction, setAutoplayNeedsInteraction] = useState(false);
  const maxWatchedTimeRef = useRef(0);
  const bufferingTimer = useRef(null);
  const autoplayFallbackTimerRef = useRef(null);
  const autoplayFallbackAttemptedRef = useRef(false);
  const navigationStartedRef = useRef(false);
  const [navigationPending, setNavigationPending] = useState(false);
  const [navigationError, setNavigationError] = useState("");
  const hasToken = Boolean(token);
  const registrationId = student?.registrationId;

  useEffect(() => {
    if (!student) navigate("/");
  }, [student, navigate]);

  useEffect(() => {
    if (!hasToken) return undefined;
    let cancelled = false;
    let player;
    let progressTimer;
    setVideoLoading(true);
    setVideoError('');
    setVideoPlayerReady(false);
    setVideoCompleted(false);
    setNeedsPlayClick(true);
    setAutoplayMuted(false);
    setAutoplayNeedsInteraction(false);
    setVideoTime(0);
    setVideoDuration(0);
    maxWatchedTimeRef.current = 0;
    autoplayFallbackAttemptedRef.current = false;
    clearTimeout(autoplayFallbackTimerRef.current);
    autoplayFallbackTimerRef.current = null;
    clearBuffering();

    const clearAutoplayFallbackTimer = () => {
      clearTimeout(autoplayFallbackTimerRef.current);
      autoplayFallbackTimerRef.current = null;
    };
    const requirePlaybackInteraction = () => {
      clearAutoplayFallbackTimer();
      setAutoplayMuted(false);
      setAutoplayNeedsInteraction(true);
      setNeedsPlayClick(true);
    };
    // The YouTube IFrame API returns void from playVideo(); use its blocked event and player state for policy fallback.
    const startMutedAutoplay = (blockedEvent = false) => {
      if (cancelled || !playerRef.current) return;
      const activePlayer = playerRef.current;
      const state = activePlayer.getPlayerState();
      if (state === window.YT?.PlayerState.PLAYING) return;
      if (!blockedEvent && state === window.YT?.PlayerState.BUFFERING) {
        scheduleAutoplayFallback();
        return;
      }
      if (autoplayFallbackAttemptedRef.current) {
        requirePlaybackInteraction();
        return;
      }
      autoplayFallbackAttemptedRef.current = true;
      setAutoplayMuted(true);
      setNeedsPlayClick(false);
      try {
        activePlayer.mute();
        activePlayer.setPlaybackRate(1);
        activePlayer.playVideo();
        scheduleAutoplayFallback();
      } catch {
        requirePlaybackInteraction();
      }
    };
    const scheduleAutoplayFallback = () => {
      clearAutoplayFallbackTimer();
      autoplayFallbackTimerRef.current = setTimeout(() => {
        autoplayFallbackTimerRef.current = null;
        const activePlayer = playerRef.current;
        if (cancelled || !activePlayer) return;
        const state = activePlayer.getPlayerState();
        if (state === window.YT?.PlayerState.PLAYING) return;
        if (state === window.YT?.PlayerState.BUFFERING) {
          scheduleAutoplayFallback();
          return;
        }
        startMutedAutoplay();
      }, 3000);
    };

    const failVideo = (message) => {
      if (cancelled) return;
      clearBuffering();
      clearAutoplayFallbackTimer();
      clearInterval(progressTimer);
      playerRef.current?.pauseVideo();
      setVideoLoading(false);
      setVideoCompleted(false);
      setVideoError(message);
    };

    loadYouTubePlayerApi()
      .then((youtube) => {
        if (cancelled || !playerContainerRef.current) return;
        const mount = document.createElement("div");
        playerContainerRef.current.replaceChildren(mount);
        player = new youtube.Player(mount, {
          width: "100%",
          height: "100%",
          videoId: YOUTUBE_VIDEO_ID,
          playerVars: {
            autoplay: 1,
            controls: 0,
            disablekb: 1,
            enablejsapi: 1,
            fs: 0,
            iv_load_policy: 3,
            modestbranding: 1,
            origin: window.location.origin,
            playsinline: 1,
            rel: 0,
          },
          events: {
            onReady: (event) => {
              if (cancelled) return;
              playerRef.current = event.target;
              setVideoPlayerReady(true);
              handleBuffering();
              setAutoplayNeedsInteraction(false);
              setNeedsPlayClick(false);
              try {
                event.target.unMute();
                event.target.setPlaybackRate(1);
                const state = event.target.getPlayerState();
                if (state !== youtube.PlayerState.PLAYING && state !== youtube.PlayerState.BUFFERING) {
                  event.target.playVideo();
                }
                if (state !== youtube.PlayerState.PLAYING) scheduleAutoplayFallback();
              } catch {
                startMutedAutoplay(true);
              }
            },
            onAutoplayBlocked: () => startMutedAutoplay(true),
            onStateChange: (event) => {
              if (cancelled) return;
              const yt = window.YT;
              const activePlayer = event.target;
              if (event.data === yt.PlayerState.PLAYING) {
                if (activePlayer.getCurrentTime() > maxWatchedTimeRef.current + SEEK_AHEAD_TOLERANCE_SECONDS) {
                  activePlayer.seekTo(maxWatchedTimeRef.current, true);
                }
                setNeedsPlayClick(false);
                setAutoplayNeedsInteraction(false);
                if (activePlayer.isMuted?.()) setAutoplayMuted(true);
                clearAutoplayFallbackTimer();
                clearBuffering();
              } else if (event.data === yt.PlayerState.PAUSED) {
                if (!autoplayFallbackTimerRef.current) setNeedsPlayClick(true);
                clearBuffering();
              } else if (event.data === yt.PlayerState.BUFFERING) {
                handleBuffering();
                if (!autoplayFallbackAttemptedRef.current) scheduleAutoplayFallback();
              } else if (event.data === yt.PlayerState.ENDED) {
                clearAutoplayFallbackTimer();
                const duration = activePlayer.getDuration();
                if (!Number.isFinite(duration) || duration <= 0 ||
                  maxWatchedTimeRef.current < duration - END_COMPLETION_TOLERANCE_SECONDS) {
                  activePlayer.seekTo(maxWatchedTimeRef.current, true);
                  activePlayer.playVideo();
                  return;
                }
                maxWatchedTimeRef.current = duration;
                setVideoTime(duration);
                setVideoDuration(duration);
                setVideoCompleted(true);
                setNeedsPlayClick(false);
                clearBuffering();
              }
            },
            onError: () => failVideo("The YouTube video could not be loaded or played. Check your connection and retry."),
          },
        });

        progressTimer = setInterval(() => {
          if (cancelled || !playerRef.current) return;
          const activePlayer = playerRef.current;
          const duration = activePlayer.getDuration();
          const currentTime = activePlayer.getCurrentTime();
          const state = activePlayer.getPlayerState();
          if (Number.isFinite(duration) && duration > 0) {
            setVideoDuration(duration);
            setVideoLoading(false);
            clearBuffering();
          }
          if (activePlayer.getPlaybackRate() !== 1) activePlayer.setPlaybackRate(1);
          if (!Number.isFinite(currentTime) || currentTime < 0) return;
          if (currentTime > maxWatchedTimeRef.current + SEEK_AHEAD_TOLERANCE_SECONDS) {
            activePlayer.seekTo(maxWatchedTimeRef.current, true);
            setVideoTime(maxWatchedTimeRef.current);
            return;
          }
          if (state === youtube.PlayerState.PLAYING) {
            maxWatchedTimeRef.current = Math.max(maxWatchedTimeRef.current, currentTime);
          }
          setVideoTime(currentTime);
        }, 250);
      })
      .catch(() => failVideo("Unable to load the YouTube video. Check your connection and retry."));
    return () => {
      cancelled = true;
      clearInterval(progressTimer);
      clearAutoplayFallbackTimer();
      clearBuffering();
      playerRef.current = null;
      player?.destroy();
      playerContainerRef.current?.replaceChildren();
    };
  }, [hasToken, registrationId, videoRetry]);

  useEffect(() => () => {
    clearTimeout(bufferingTimer.current);
    clearTimeout(autoplayFallbackTimerRef.current);
  }, []);
  const clearBuffering = () => clearTimeout(bufferingTimer.current);
  const handleBuffering = () => {
    clearBuffering();
    bufferingTimer.current = setTimeout(() => {
      setVideoError('The video stopped loading. Check your connection and retry the video.');
      setVideoCompleted(false);
      setVideoLoading(false);
    }, 20000);
  };

  // Display-only ping for the admin Live Students page — never blocks or
  // delays anything on this page if it fails.
  useEffect(() => {
    if (!student || !token) return;
    recordPresence(token, "RULES").catch(() => { });
    const interval = setInterval(() => recordPresence(token, "RULES").catch(() => { }), 10000);
    return () => clearInterval(interval);
  }, [student, token]);

  // Starting playback from this button is a user gesture, which permits
  // YouTube to play with sound in browsers that block autoplay.
  const playVideo = () => {
    const player = playerRef.current;
    if (!player || videoCompleted || videoError) return;
    try {
      player.unMute();
      player.setPlaybackRate(1);
      setAutoplayMuted(false);
      setAutoplayNeedsInteraction(false);
      player.playVideo();
    } catch {
      setVideoError("Unable to start the YouTube video. Please retry.");
      setVideoCompleted(false);
    }
  };
  const enableVideoSound = () => {
    const player = playerRef.current;
    if (!player || videoCompleted || videoError) return;
    try {
      player.unMute();
      setAutoplayMuted(false);
    } catch {
      setVideoError("Unable to enable video sound. Please retry.");
    }
  };

  const videoGateActive = examSettings.videoRequired;
  const isMobileBrowser = monitoringPlatform === "MOBILE_BROWSER";
  const screenShareBlocked = liveConfigLoaded && liveEnabled && screenShareSupported && !isMobileBrowser && !screenSharePreGranted;
  const screenShareOptionalPrompt = liveConfigLoaded && liveEnabled && screenShareSupported && isMobileBrowser && !screenSharePreGranted;
  const showVideoPanel = videoGateActive || videoPlayerReady || videoLoading || Boolean(videoError);
  const videoRequirementSatisfied = !videoGateActive || (
    videoPlayerReady && videoDuration > 0 && !videoError && videoCompleted
  );
  const shouldAutoNavigate = settingsLoaded && liveConfigLoaded && videoRequirementSatisfied && !screenShareBlocked;

  // The backend requires rules acceptance before the exam session can start.
  const navigateAfterVideo = useCallback(async () => {
    if (!shouldAutoNavigate || !token || navigationStartedRef.current) return;
    navigationStartedRef.current = true;
    setNavigationPending(true);
    setNavigationError("");
    try {
      await acceptProctoringRules(token);
      completeProctoringRules();
      navigate("/exam", { replace: true });
    } catch (error) {
      if (error?.data?.code === "PREFLIGHT_REQUIRED") {
        // The server has no (current) System Check on record for this
        // student — send them back through it.
        resetSystemCheck();
        navigate("/system-check", { replace: true });
        return;
      }
      navigationStartedRef.current = false;
      setNavigationError(error?.message || "Unable to record your acceptance. Please retry.");
      setNavigationPending(false);
    }
  }, [shouldAutoNavigate, token, completeProctoringRules, navigate, resetSystemCheck]);

  useEffect(() => {
    if (shouldAutoNavigate && !navigationError) void navigateAfterVideo();
  }, [shouldAutoNavigate, navigationError, navigateAfterVideo]);

  if (!student) return null;

  return (
    <>
      <Header />
      <div className="tricolor"></div>
      <div className="page-wrap">
        <div className={`page-head ${showVideoPanel ? "rules-page-head" : ""}`}>
          <h1>Exam Proctoring &amp; Rules</h1>
          <p>Review the rules carefully and confirm before you continue.</p>
        </div>

        {/* Video on the left, rules on the right; stacked (video first) on
            narrow screens. Without any video the rules use the full width. */}
        <div className={`rules-layout ${showVideoPanel ? "" : "rules-layout-single"}`}>
          {showVideoPanel && (
            <div className="rules-video-col">
              <div className="card sysreq-card">
                <h2 style={{ marginBottom: "4px" }}>Exam Process Video</h2>
                <p className="sysreq-hint" style={{ marginBottom: "12px" }}>
                  Watch the complete video before continuing.
                </p>
                <div className="proctoring-video-wrap">
                  <div ref={playerContainerRef} className="proctoring-youtube-player" />
                  {videoLoading && (
                    <div className="proctoring-video-loading" role="status">Loading YouTube video…</div>
                  )}
                  {videoPlayerReady && videoDuration > 0 && needsPlayClick && !videoCompleted && !videoError && (
                    <button type="button" className="proctoring-video-play" onClick={playVideo}>
                      <span className="play-ic" aria-hidden="true">▶</span>
                      {autoplayNeedsInteraction
                        ? "Start video with sound"
                        : videoTime > 0
                          ? "Resume video with sound"
                          : "Play video with sound"}
                    </button>
                  )}
                </div>
                {autoplayMuted && !videoCompleted && !videoError && (
                  <p className="sysreq-hint" role="status" style={{ marginTop: "10px" }}>
                    The video is playing muted because your browser blocked autoplay with sound.{" "}
                    <button type="button" className="link-btn" onClick={enableVideoSound}>Enable sound</button>
                  </p>
                )}
                {autoplayNeedsInteraction && needsPlayClick && !videoError && (
                  <p className="sysreq-hint" role="status" style={{ marginTop: "10px" }}>
                    Your browser blocked automatic playback. Click the button above to start the video.
                  </p>
                )}
                <div
                  className="proctoring-progress-bar"
                  role="progressbar"
                  aria-label="Video progress"
                  aria-valuemin={0}
                  aria-valuemax={Number.isFinite(videoDuration) ? Math.round(videoDuration) : undefined}
                  aria-valuenow={Math.round(videoTime)}
                  aria-valuetext={`${formatVideoTime(videoTime)} of ${formatVideoTime(videoDuration)}`}
                >
                  <div
                    className="proctoring-progress-fill"
                    style={{
                      width: `${Number.isFinite(videoDuration) && videoDuration > 0
                        ? Math.min(100, (videoTime / videoDuration) * 100)
                        : 0}%`,
                    }}
                  />
                </div>
                <div className="proctoring-video-time">
                  <span>
                    <strong>{formatVideoTime(videoTime)}</strong> / {formatVideoTime(videoDuration)}
                  </span>
                  <span>
                    {videoCompleted
                      ? "Video completed"
                      : Number.isFinite(videoDuration) && videoDuration > 0
                        ? `${formatVideoTime(videoDuration - videoTime)} remaining · Skipping ahead is disabled`
                        : "Skipping ahead is disabled"}
                  </span>
                </div>
                {!videoLoading && videoError && (
                  <div className="error-state" role="alert" style={{ marginTop: "12px" }}>
                    <p>{videoError}</p>
                    <button className="btn btn-primary" onClick={() => {
                      clearBuffering();
                      setVideoError('');
                      setVideoCompleted(false);
                      setVideoLoading(true);
                      setVideoRetry(count => count + 1);
                    }}>Retry Video</button>
                  </div>
                )}
              </div>
            </div>
          )}
          <div className="card sysreq-card rules-text-col">
            <h2 style={{ marginBottom: "4px" }}>Rules &amp; Regulations</h2>
            <p className="sysreq-hint" style={{ marginBottom: "4px" }}>
              Please read all the rules carefully before proceeding.
            </p>
            <ol className="instructions-list">
              {EXAM_RULES.map((rule, i) => (
                <li key={i}>
                  <span className="num">{i + 1}</span>
                  <span>{rule}</span>
                </li>
              ))}
            </ol>

            <p className="sysreq-hint">
              <strong>Watch the complete video to continue. Skipping is disabled.</strong>
            </p>
          </div>

          <div className="rules-actions">
            {(screenShareBlocked || screenShareOptionalPrompt) && (
              <div className={screenShareBlocked ? "error-state" : "sysreq-check-row"} role={screenShareBlocked ? "alert" : undefined} style={{ marginBottom: "12px", textAlign: "left", padding: "12px 14px", borderRadius: "10px", background: screenShareBlocked ? undefined : "#f8fafc", border: screenShareBlocked ? undefined : "1px solid #cbd5e1" }}>
                <p style={{ marginBottom: "8px", fontWeight: 600 }}>
                  {screenShareError ||
                    (screenShareBlocked
                      ? "Screen sharing permission is required before entering the examination."
                      : "Screen sharing is supported in this mobile browser (optional).")}
                </p>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={screenShareBusy}
                  onClick={() => void requestScreenSharePermission()}
                >
                  {screenShareBusy ? "Waiting for permission…" : screenShareBlocked ? "Allow Screen Share" : "Allow Screen Share (Optional)"}
                </button>
              </div>
            )}
            {navigationPending && (
              <p role="status" className="sysreq-hint">Recording rules acceptance…</p>
            )}
            {navigationError && (
              <div className="error-state" role="alert">
                <p>{navigationError}</p>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!shouldAutoNavigate || navigationPending}
                  onClick={() => {
                    setNavigationError("");
                    void navigateAfterVideo();
                  }}
                >
                  Retry acceptance
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <Footer />
    </>
  );
};

export default ExamProctoringRulesPage;
