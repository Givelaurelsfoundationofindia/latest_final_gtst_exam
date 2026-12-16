/**
 * Adaptive microphone audio-activity classifier ported from src/utils/audioActivity.js
 * with an additional dBFS metering entry point (`updateDb`) for React Native native audio metering.
 */
export const MIC = {
  ABS_MIN_DB: -72,
  ACTIVE_SNR_DB: 5,
  FLOOR_INIT_DB: -90,
  FLOOR_MIN_DB: -100,
  FLOOR_MAX_DB: -20,
  FLOOR_RISE_DB_PER_S: 3,
  FLOOR_FALL: 0.35,
  METER_RANGE_DB: 36,
  WINDOW_MS: 1200,
  SPEECH_MODULATION_DB: 3,
  SPEECH_HANGOVER_MS: 500,
  NOISE_ACTIVE_SHARE: 0.5,
  NOISY_FLOOR_DB: -55,
  NO_SIGNAL_MS: 3000,
  INPUT_WINDOW_MS: 1000,
  INPUT_MIN_ACTIVE_READINGS: 3,
} as const;

export type MicActivity = 'silence' | 'speech' | 'noise' | 'no-signal';

export interface AudioReading {
  level: number;
  db: number;
  floorDb: number;
  active: boolean;
  activity: MicActivity;
  noSignalMs: number;
  inputConfirmed: boolean;
}

function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
}

export function createAudioDbAnalyzer() {
  let floorDb: number = MIC.FLOOR_INIT_DB;
  let lastTime: number | null = null;
  let history: Array<{ t: number; db: number; active: boolean }> = [];
  let zeroSince: number | null = null;
  let lastSpeech = -Infinity;

  return {
    updateDb(now: number, dbValue: number | null | undefined, { isDigitalZero = false }: { isDigitalZero?: boolean } = {}): AudioReading {
      const reading = typeof dbValue === 'number' && Number.isFinite(dbValue)
        ? Math.max(MIC.FLOOR_MIN_DB, Math.min(0, dbValue))
        : MIC.FLOOR_MIN_DB;
      const dt = lastTime === null ? 0 : Math.min(1, Math.max(0, now - lastTime) / 1000);
      lastTime = now;

      const snr = reading - floorDb;
      const active = reading > MIC.ABS_MIN_DB && snr >= MIC.ACTIVE_SNR_DB;
      if (reading < floorDb) floorDb += (reading - floorDb) * MIC.FLOOR_FALL;
      else floorDb = Math.min(reading, floorDb + MIC.FLOOR_RISE_DB_PER_S * dt);
      floorDb = Math.max(MIC.FLOOR_MIN_DB, Math.min(MIC.FLOOR_MAX_DB, floorDb));

      history.push({ t: now, db: reading, active });
      history = history.filter((h) => now - h.t <= MIC.WINDOW_MS);

      const modulation = stdDev(history.map((h) => Math.max(h.db, floorDb)));
      if (active && modulation >= MIC.SPEECH_MODULATION_DB) lastSpeech = now;

      // Exact digital zero or stuck -160 dBFS metering for >= 3s indicates no-signal
      const trulyDead = isDigitalZero || (typeof dbValue === 'number' && dbValue <= -155);
      if (trulyDead) zeroSince ??= now;
      else zeroSince = null;
      const noSignalMs = zeroSince === null ? 0 : now - zeroSince;
      const activeShare = history.filter((h) => h.active).length / Math.max(1, history.length);

      let activity: MicActivity = 'silence';
      if (noSignalMs >= MIC.NO_SIGNAL_MS) activity = 'no-signal';
      else if (now - lastSpeech <= MIC.SPEECH_HANGOVER_MS) activity = 'speech';
      else if (activeShare >= MIC.NOISE_ACTIVE_SHARE || floorDb >= MIC.NOISY_FLOOR_DB) activity = 'noise';

      const level = reading > MIC.ABS_MIN_DB
        ? Math.max(0, Math.min(100, Math.round((snr / MIC.METER_RANGE_DB) * 100)))
        : 0;
      const recentActive = history.filter((h) => h.active && now - h.t <= MIC.INPUT_WINDOW_MS).length;

      return {
        level,
        db: reading,
        floorDb,
        active,
        activity,
        noSignalMs,
        inputConfirmed: recentActive >= MIC.INPUT_MIN_ACTIVE_READINGS,
      };
    },
  };
}

