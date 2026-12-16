/**
 * Ported verbatim from GTST-EXAM-TEST-main/src/utils/faceTracker.js.
 * Turns raw per-frame face detections into a stable proctoring state.
 */
export const FACE_MIN_SCORE = 0.5;
export const EXTRA_FACE_MIN_SCORE = 0.7;
export const EXTRA_FACE_MIN_AREA_RATIO = 0.08;
export const FACE_MIN_WIDTH_RATIO = 0.04;
const DUPLICATE_IOU = 0.3;

export interface FaceBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RawFaceDetection {
  boundingBox?: {
    originX?: number;
    originY?: number;
    width?: number;
    height?: number;
  };
  categories?: Array<{ score?: number }>;
}

function boxOf(detection: RawFaceDetection): FaceBox | null {
  const b = detection?.boundingBox;
  if (!b || !(b.width && b.width > 0) || !(b.height && b.height > 0)) return null;
  return { x: b.originX ?? 0, y: b.originY ?? 0, w: b.width, h: b.height };
}

function scoreOf(detection: RawFaceDetection): number {
  return detection?.categories?.[0]?.score ?? 0;
}

function iou(a: FaceBox, b: FaceBox): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  return inter / (a.w * a.h + b.w * b.h - inter);
}

function centreInside(inner: FaceBox, outer: FaceBox): boolean {
  const cx = inner.x + inner.w / 2;
  const cy = inner.y + inner.h / 2;
  return cx >= outer.x && cx <= outer.x + outer.w && cy >= outer.y && cy <= outer.y + outer.h;
}

export function countFaces(detections: RawFaceDetection[], frameWidth?: number): number {
  const faces = (detections || [])
    .map((d) => ({ box: boxOf(d), score: scoreOf(d) }))
    .filter((f): f is { box: FaceBox; score: number } =>
      Boolean(f.box && f.score >= FACE_MIN_SCORE && (!frameWidth || f.box.w >= frameWidth * FACE_MIN_WIDTH_RATIO))
    )
    .sort((a, b) => b.score - a.score);

  const kept: Array<{ box: FaceBox; score: number }> = [];
  for (const face of faces) {
    if (!kept.some((k) => iou(face.box, k.box) > DUPLICATE_IOU || centreInside(face.box, k.box) || centreInside(k.box, face.box))) {
      kept.push(face);
    }
  }
  if (kept.length <= 1) return kept.length;

  const area = (f: { box: FaceBox }) => f.box.w * f.box.h;
  const main = kept.reduce((best, f) => (area(f) > area(best) ? f : best));
  const extras = kept.filter(
    (f) => f !== main && f.score >= EXTRA_FACE_MIN_SCORE && area(f) >= area(main) * EXTRA_FACE_MIN_AREA_RATIO
  );
  return 1 + extras.length;
}

export const FACE_CONFIRM = {
  single: { ms: 3600, share: 0.6 },
  multiple: { ms: 2000, share: 0.6 },
  none: { ms: 2500, share: 0.7 },
  noneLowLight: { ms: 3500, share: 0.7 },
} as const;

export const FACE_STALE_MS = 6000;
const HISTORY_MS = 8000;
const MIN_WINDOW_READINGS = 3;

export type FaceState = 'checking' | 'single' | 'none' | 'multiple';

const rawState = (count: number): 'none' | 'single' | 'multiple' =>
  count === 0 ? 'none' : count === 1 ? 'single' : 'multiple';

export function createFaceStabilizer() {
  let samples: Array<{ t: number; count: number; lowLight: boolean }> = [];
  let state: FaceState = 'checking';
  let stableCount = 0;

  const share = (now: number, ms: number, predicate: (s: { t: number; count: number; lowLight: boolean }) => boolean) => {
    if (!samples.length || now - samples[0].t < Math.min(ms, 900)) return 0;
    const recent = samples.filter((s) => now - s.t <= ms);
    if (!recent.length) return 0;
    if (recent.length < MIN_WINDOW_READINGS) {
      if (recent.every(predicate) && (now - samples[0].t >= 900 || recent.length >= 2)) {
        return 1.0;
      }
      return 0;
    }
    return recent.filter(predicate).length / recent.length;
  };

  const modeOfMultiple = (now: number) => {
    const counts: Record<number, number> = {};
    for (const s of samples) {
      if (now - s.t <= FACE_CONFIRM.multiple.ms && s.count >= 2) {
        counts[s.count] = (counts[s.count] || 0) + 1;
      }
    }
    const best = Object.entries(counts).sort((a, b) => Number(b[1]) - Number(a[1]) || Number(b[0]) - Number(a[0]))[0];
    return best ? Number(best[0]) : 2;
  };

  return {
    push(now: number, count: number | null | undefined, { lowLight = false }: { lowLight?: boolean } = {}) {
      if (count !== null && count !== undefined) samples.push({ t: now, count, lowLight });
      samples = samples.filter((s) => now - s.t <= HISTORY_MS);
      const last = samples[samples.length - 1];
      if (!last || now - last.t > FACE_STALE_MS) {
        state = 'checking';
        stableCount = 0;
        return { state, count: stableCount };
      }

      const dim = share(now, FACE_CONFIRM.none.ms, (s) => s.lowLight) >= 0.5;
      const noneRule = dim ? FACE_CONFIRM.noneLowLight : FACE_CONFIRM.none;
      const candidates: Array<[Exclude<FaceState, 'checking'>, { ms: number; share: number }]> = [
        ['multiple', FACE_CONFIRM.multiple],
        ['none', noneRule],
        ['single', FACE_CONFIRM.single],
      ];
      for (const [name, rule] of candidates) {
        if (share(now, rule.ms, (s) => rawState(s.count) === name) >= rule.share) {
          state = name;
          break;
        }
      }
      stableCount = state === 'multiple' ? modeOfMultiple(now) : state === 'single' ? 1 : 0;
      return { state, count: stableCount };
    },
    reset() {
      samples = [];
      state = 'checking';
      stableCount = 0;
    },
  };
}

