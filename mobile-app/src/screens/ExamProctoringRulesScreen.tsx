import React, { useEffect, useRef, useState } from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAuth } from '../context/AuthContext';
import { useSystemCheck } from '../context/SystemCheckContext';
import { useLiveInvigilation } from '../context/LiveInvigilationContext';
import { usePreventBackNavigation } from '../hooks/usePreventBackNavigation';
import {
  acceptProctoringRules,
  fetchMockVideo,
  recordPresence,
} from '../services/examService';
import { FALLBACK_RULES } from '../utils/constants';
import { GTSTHeader } from '../components/common/GTSTHeader';
import { GTSTFooter } from '../components/common/GTSTFooter';
import { GTSTCard } from '../components/ui/GTSTCard';
import { GTSTButton } from '../components/ui/GTSTButton';
import { GTSTAlert } from '../components/ui/GTSTAlert';
import { COLORS, RADII, SPACING } from '../theme/tokens';
import type { RootStackParamList } from '../types';

type NavProp = NativeStackNavigationProp<RootStackParamList, 'ExamProctoringRules'>;

function formatVideoTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function ExamProctoringRulesScreen() {
  const navigation = useNavigation<NavProp>();
  usePreventBackNavigation();

  const { width } = useWindowDimensions();
  const { student, token } = useAuth();
  const { completeProctoringRules, resetSystemCheck, examSettings, settingsLoaded } =
    useSystemCheck();
  const {
    enabled: liveEnabled,
    configLoaded: liveConfigLoaded,
    monitoringPlatform,
    screenShareSupported,
    screenSharePreGranted,
    screenShareBusy,
    screenShareError,
    requestScreenSharePermission,
  } = useLiveInvigilation();

  const [videoSrc, setVideoSrc] = useState<string | null>(null);
  const [videoLoading, setVideoLoading] = useState(true);
  const [videoError, setVideoError] = useState('');
  const [videoRetry, setVideoRetry] = useState(0);
  const [videoCompleted, setVideoCompleted] = useState(false);
  const [videoTime, setVideoTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(0);
  const [needsPlayClick, setNeedsPlayClick] = useState(true);
  const rules = FALLBACK_RULES;
  const [continuePending, setContinuePending] = useState(false);
  const [continueError, setContinueError] = useState('');

  const maxWatchedTimeRef = useRef(0);
  const bufferingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const durationRef = useRef(0);
  durationRef.current = videoDuration;

  const clearBuffering = () => {
    if (bufferingTimerRef.current) {
      clearTimeout(bufferingTimerRef.current);
      bufferingTimerRef.current = null;
    }
  };

  const handleBuffering = () => {
    clearBuffering();
    bufferingTimerRef.current = setTimeout(() => {
      setVideoError('The video stopped loading. Check your connection and retry the video.');
      setVideoCompleted(false);
    }, 20000);
  };

  useEffect(() => () => clearBuffering(), []);

  useEffect(() => {
    if (!token) return undefined;
    let cancelled = false;
    setVideoLoading(true);
    setVideoError('');
    setVideoCompleted(false);
    setNeedsPlayClick(true);
    setVideoTime(0);
    setVideoDuration(0);
    maxWatchedTimeRef.current = 0;

    fetchMockVideo(token)
      .then((res) => {
        if (cancelled) return;
        setVideoSrc(res?.video?.url || null);
      })
      .catch(() => {
        if (!cancelled) {
          setVideoSrc(null);
          setVideoError('Unable to load the instruction video. Check your connection and retry.');
        }
      })
      .finally(() => {
        if (!cancelled) setVideoLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [token, student?.registrationId, videoRetry]);

  useEffect(() => {
    if (!student || !token) return undefined;
    recordPresence(token, 'RULES').catch(() => {});
    const interval = setInterval(() => {
      recordPresence(token, 'RULES').catch(() => {});
    }, 10000);
    return () => clearInterval(interval);
  }, [student, token]);

  const player = useVideoPlayer(videoSrc, (instance) => {
    instance.loop = false;
    instance.muted = false;
    instance.playbackRate = 1;
    instance.timeUpdateEventInterval = 0.25;
  });

  useEffect(() => {
    if (!player || !videoSrc) return undefined;

    const subs = [
      player.addListener('sourceLoad', (payload) => {
        clearBuffering();
        if (Number.isFinite(payload.duration) && payload.duration > 0) {
          setVideoDuration(payload.duration);
        } else if (Number.isFinite(player.duration) && player.duration > 0) {
          setVideoDuration(player.duration);
        }
      }),
      player.addListener('playingChange', (payload) => {
        setNeedsPlayClick(!payload.isPlaying);
        if (payload.isPlaying) {
          clearBuffering();
        }
      }),
      player.addListener('statusChange', (payload) => {
        if (payload.status === 'loading') {
          handleBuffering();
        } else if (payload.status === 'readyToPlay') {
          clearBuffering();
          if (Number.isFinite(player.duration) && player.duration > 0) {
            setVideoDuration(player.duration);
          }
        } else if (payload.status === 'error') {
          clearBuffering();
          setVideoCompleted(false);
          setVideoError(
            payload.error?.message ||
              'This video could not be played. Retry or contact the administrator for a compatible MP4 (H.264/AAC) video.'
          );
        }
      }),
      player.addListener('playbackRateChange', (payload) => {
        if (payload.playbackRate !== 1) {
          player.playbackRate = 1;
        }
      }),
      player.addListener('timeUpdate', (payload) => {
        const cur = payload.currentTime;
        if (cur > maxWatchedTimeRef.current + 1.5) {
          // Prevent skipping ahead beyond already watched range.
          player.currentTime = maxWatchedTimeRef.current;
          setVideoTime(maxWatchedTimeRef.current);
          return;
        }
        maxWatchedTimeRef.current = Math.max(maxWatchedTimeRef.current, cur);
        setVideoTime(cur);
        if (
          Number.isFinite(player.duration) &&
          player.duration > 0 &&
          durationRef.current <= 0
        ) {
          setVideoDuration(player.duration);
        }
      }),
      player.addListener('playToEnd', () => {
        clearBuffering();
        const dur = Number.isFinite(player.duration) && player.duration > 0
          ? player.duration
          : durationRef.current;
        if (Number.isFinite(dur) && dur > 0 && maxWatchedTimeRef.current < dur - 2) {
          player.currentTime = maxWatchedTimeRef.current;
          player.play();
          return;
        }
        if (dur > 0) {
          maxWatchedTimeRef.current = dur;
          setVideoTime(dur);
        }
        setVideoCompleted(true);
        setNeedsPlayClick(false);
      }),
    ];

    return () => {
      subs.forEach((s) => s.remove());
    };
  }, [player, videoSrc]);

  const handlePlayPress = () => {
    if (!player || videoCompleted) return;
    player.muted = false;
    player.playbackRate = 1;
    player.play();
    setNeedsPlayClick(false);
  };

  const videoGateActive = examSettings.videoRequired;
  const isMobileBrowser = monitoringPlatform === 'MOBILE_BROWSER';
  const screenShareBlocked =
    liveConfigLoaded &&
    liveEnabled &&
    screenShareSupported &&
    !isMobileBrowser &&
    !screenSharePreGranted;
  const screenShareOptionalPrompt =
    liveConfigLoaded &&
    liveEnabled &&
    screenShareSupported &&
    isMobileBrowser &&
    !screenSharePreGranted;

  const canContinue =
    settingsLoaded &&
    !videoLoading &&
    (!videoGateActive || (Boolean(videoSrc) && !videoError && videoCompleted));

  const handleContinue = async () => {
    if (!canContinue || screenShareBlocked || continuePending || !token) return;
    setContinuePending(true);
    setContinueError('');
    try {
      await acceptProctoringRules(token);
      completeProctoringRules();
      navigation.reset({ index: 0, routes: [{ name: 'Exam' }] });
    } catch (error: any) {
      if (error?.data?.code === 'PREFLIGHT_REQUIRED') {
        resetSystemCheck();
        navigation.reset({ index: 0, routes: [{ name: 'SystemCheck' }] });
        return;
      }
      setContinueError(
        error instanceof Error
          ? error.message
          : 'Unable to record your acceptance. Please try again.'
      );
      setContinuePending(false);
    }
  };

  if (!student) return null;

  const isWide = width >= 860;
  const hasVideoSection = Boolean(videoSrc || videoLoading || videoError || videoGateActive);
  const progressPercent =
    Number.isFinite(videoDuration) && videoDuration > 0
      ? Math.min(100, (videoTime / videoDuration) * 100)
      : 0;

  return (
    <View style={styles.root}>
      <GTSTHeader />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.pageWrap}>
          <View style={styles.head}>
            <Text style={styles.title}>Exam Proctoring & Rules</Text>
            <Text style={styles.subtitle}>
              Review the rules carefully and confirm before you continue.
            </Text>
          </View>

          <View style={[styles.layout, isWide && hasVideoSection && styles.layoutWide]}>
            {hasVideoSection ? (
              <View style={[styles.col, isWide && styles.videoCol]}>
                {videoSrc ? (
                  <GTSTCard style={styles.card}>
                    <Text style={styles.cardTitle}>Exam Process Video</Text>
                    <Text style={styles.hint}>
                      Watch the video provided by the administrator before continuing.
                    </Text>

                    <View style={styles.videoWrap}>
                      <VideoView
                        key={videoRetry}
                        player={player}
                        style={styles.video}
                        contentFit="contain"
                        nativeControls
                        requiresLinearPlayback
                        allowsFullscreen={false}
                        allowsPictureInPicture={false}
                      />
                      {needsPlayClick && !videoCompleted && !videoError ? (
                        <TouchableOpacity
                          style={styles.playOverlayBtn}
                          onPress={handlePlayPress}
                          activeOpacity={0.88}
                        >
                          <Text style={styles.playIcon}>▶</Text>
                          <Text style={styles.playLabel}>
                            {videoTime > 0 ? 'Resume video with sound' : 'Play video with sound'}
                          </Text>
                        </TouchableOpacity>
                      ) : null}
                    </View>

                    <View style={styles.progressTrack}>
                      <View style={[styles.progressFill, { width: `${progressPercent}%` }]} />
                    </View>

                    <View style={styles.videoTimeRow}>
                      <Text style={styles.timeBold}>
                        {formatVideoTime(videoTime)}{' '}
                        <Text style={styles.timeMuted}>/ {formatVideoTime(videoDuration)}</Text>
                      </Text>
                      <Text style={styles.timeStatus}>
                        {videoCompleted
                          ? 'Video completed'
                          : Number.isFinite(videoDuration) && videoDuration > 0
                            ? `${formatVideoTime(videoDuration - videoTime)} remaining · Skipping ahead is disabled`
                            : 'Skipping ahead is disabled'}
                      </Text>
                    </View>
                  </GTSTCard>
                ) : null}

                {videoLoading ? (
                  <Text style={styles.hint}>Loading administrator video…</Text>
                ) : null}

                {!videoLoading && (videoError || (videoGateActive && !videoSrc)) ? (
                  <GTSTCard style={styles.errCard}>
                    <Text style={styles.errText}>
                      {videoError ||
                        'The required instruction video is unavailable. Contact the administrator or retry.'}
                    </Text>
                    <GTSTButton
                      title="Retry Video"
                      onPress={() => {
                        clearBuffering();
                        setVideoSrc(null);
                        setVideoError('');
                        setVideoCompleted(false);
                        setVideoRetry((c) => c + 1);
                      }}
                      size="sm"
                      style={styles.retryBtn}
                    />
                  </GTSTCard>
                ) : null}
              </View>
            ) : null}

            <GTSTCard style={[styles.card, isWide && hasVideoSection ? styles.rulesCol : null]}>
              <Text style={styles.cardTitle}>Rules & Regulations</Text>
              <Text style={styles.hint}>Please read all the rules carefully before proceeding.</Text>

              <View style={styles.rulesList}>
                {rules.map((rule, i) => (
                  <View key={i} style={styles.ruleRow}>
                    <View style={styles.numBadge}>
                      <Text style={styles.numText}>{i + 1}</Text>
                    </View>
                    <Text style={styles.ruleText}>{rule}</Text>
                  </View>
                ))}
              </View>

              {videoGateActive && !videoCompleted ? (
                <Text style={styles.watchNote}>
                  Watch the complete video to continue. Skipping is disabled.
                </Text>
              ) : null}
            </GTSTCard>
          </View>

          <View style={styles.actionsWrap}>
            {screenShareBlocked || screenShareOptionalPrompt ? (
              <GTSTCard style={screenShareBlocked ? styles.errCard : styles.optCard}>
                <Text style={screenShareBlocked ? styles.errText : styles.optText}>
                  {screenShareError ||
                    (screenShareBlocked
                      ? 'Screen sharing permission is required before entering the examination.'
                      : 'Screen sharing is supported on this device (optional).')}
                </Text>
                <GTSTButton
                  title={
                    screenShareBusy
                      ? 'Waiting for permission…'
                      : screenShareBlocked
                        ? 'Allow Screen Share'
                        : 'Allow Screen Share (Optional)'
                  }
                  onPress={() => {
                    void requestScreenSharePermission();
                  }}
                  disabled={screenShareBusy}
                  size="sm"
                  style={styles.retryBtn}
                />
              </GTSTCard>
            ) : null}

            <GTSTButton
              title={
                videoLoading
                  ? 'Loading…'
                  : continuePending
                    ? 'Confirming…'
                    : screenShareBlocked
                      ? 'Allow Screen Share to Continue'
                      : canContinue
                        ? 'Continue to Exam →'
                        : 'Watch the Video to Continue'
              }
              onPress={() => {
                void handleContinue();
              }}
              variant="success"
              size="lg"
              block
              disabled={!canContinue || screenShareBlocked || continuePending}
              loading={continuePending}
            />

            {continueError ? (
              <GTSTAlert message={continueError} tone="danger" />
            ) : null}
          </View>
        </View>
        <GTSTFooter />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'space-between',
    paddingBottom: 96,
  },
  pageWrap: {
    width: '100%',
    maxWidth: 1120,
    alignSelf: 'center',
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.lg,
    gap: SPACING.base,
  },
  head: {
    marginBottom: SPACING.xs,
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 13.5,
    color: COLORS.inkMuted,
  },
  layout: {
    gap: SPACING.base,
  },
  layoutWide: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  col: {
    gap: SPACING.base,
  },
  videoCol: {
    flex: 1.05,
  },
  rulesCol: {
    flex: 1,
  },
  card: {
    padding: SPACING.base,
  },
  cardTitle: {
    fontSize: 16.5,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: 4,
  },
  hint: {
    fontSize: 13,
    color: COLORS.inkMuted,
    marginBottom: SPACING.md,
  },
  videoWrap: {
    height: 220,
    borderRadius: RADII.md,
    overflow: 'hidden',
    backgroundColor: '#000',
    position: 'relative',
  },
  video: {
    width: '100%',
    height: '100%',
  },
  playOverlayBtn: {
    position: 'absolute',
    bottom: SPACING.base,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
    backgroundColor: 'rgba(15, 23, 42, 0.88)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.35)',
    borderRadius: RADII.pill,
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.sm,
  },
  playIcon: {
    color: COLORS.white,
    fontSize: 13,
  },
  playLabel: {
    color: COLORS.white,
    fontSize: 13,
    fontWeight: '700',
  },
  progressTrack: {
    height: 6,
    backgroundColor: COLORS.borderSoft,
    borderRadius: RADII.pill,
    overflow: 'hidden',
    marginTop: SPACING.md,
    marginBottom: SPACING.xs,
  },
  progressFill: {
    height: '100%',
    backgroundColor: COLORS.blue,
  },
  videoTimeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: SPACING.xs,
  },
  timeBold: {
    fontSize: 12.5,
    fontWeight: '700',
    color: COLORS.navy,
  },
  timeMuted: {
    fontWeight: '400',
    color: COLORS.inkMuted,
  },
  timeStatus: {
    fontSize: 12,
    color: COLORS.inkMuted,
  },
  rulesList: {
    gap: SPACING.sm + 2,
    marginBottom: SPACING.md,
  },
  ruleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: SPACING.sm + 2,
  },
  numBadge: {
    width: 22,
    height: 22,
    borderRadius: RADII.pill,
    backgroundColor: COLORS.blueTint,
    borderWidth: 1,
    borderColor: COLORS.blueTintBorder,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 1,
  },
  numText: {
    fontSize: 11.5,
    fontWeight: '700',
    color: COLORS.blue,
  },
  ruleText: {
    flex: 1,
    fontSize: 13.5,
    color: COLORS.ink,
    lineHeight: 20,
  },
  watchNote: {
    fontSize: 12.5,
    color: COLORS.warning,
    fontWeight: '600',
  },
  actionsWrap: {
    gap: SPACING.md,
    marginTop: SPACING.xs,
  },
  errCard: {
    padding: SPACING.md,
    backgroundColor: COLORS.dangerTint,
    borderColor: COLORS.dangerBorder,
  },
  errText: {
    fontSize: 13.5,
    color: COLORS.dangerDark,
    fontWeight: '600',
    marginBottom: SPACING.sm,
  },
  optCard: {
    padding: SPACING.md,
    backgroundColor: COLORS.bg,
    borderColor: COLORS.border,
  },
  optText: {
    fontSize: 13.5,
    color: COLORS.navy,
    fontWeight: '600',
    marginBottom: SPACING.sm,
  },
  retryBtn: {
    alignSelf: 'flex-start',
  },
});
