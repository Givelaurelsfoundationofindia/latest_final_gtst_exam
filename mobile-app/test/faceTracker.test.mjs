import test from 'node:test';
import assert from 'node:assert/strict';
import { countFaces, createFaceStabilizer } from '../src/utils/faceTracker.ts';

test('countFaces deduplicates overlapping detections and filters tiny noise', () => {
  const mainFace = {
    boundingBox: { originX: 100, originY: 100, width: 200, height: 220 },
    categories: [{ score: 0.95 }],
  };
  const overlappingDup = {
    boundingBox: { originX: 110, originY: 105, width: 195, height: 215 },
    categories: [{ score: 0.85 }],
  };
  const secondFace = {
    boundingBox: { originX: 400, originY: 110, width: 140, height: 150 },
    categories: [{ score: 0.9 }],
  };
  const tinyBackgroundArtifact = {
    boundingBox: { originX: 10, originY: 10, width: 10, height: 10 },
    categories: [{ score: 0.9 }],
  };

  assert.equal(countFaces([mainFace, overlappingDup], 640), 1);
  assert.equal(countFaces([mainFace, secondFace, tinyBackgroundArtifact], 640), 2);
});

test('face stabilizer requires sustained majority window before changing state', () => {
  const stabilizer = createFaceStabilizer();
  assert.deepEqual(stabilizer.push(0, 1), { state: 'checking', count: 0 });
  assert.deepEqual(stabilizer.push(300, 1), { state: 'checking', count: 0 });
  assert.deepEqual(stabilizer.push(600, 1), { state: 'checking', count: 0 });
  assert.deepEqual(stabilizer.push(950, 1), { state: 'single', count: 1 });

  // Single transient miss should not flip immediately.
  assert.equal(stabilizer.push(1300, 0).state, 'single');

  // Sustained multiple-face readings over >= 2000ms trigger 'multiple'.
  stabilizer.push(1600, 2);
  stabilizer.push(2400, 2);
  stabilizer.push(3200, 2);
  const res = stabilizer.push(4000, 2);
  assert.deepEqual(res, { state: 'multiple', count: 2 });
});
