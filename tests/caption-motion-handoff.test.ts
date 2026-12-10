import assert from 'node:assert/strict';
import test from 'node:test';
import type { CaptionRenderState, CaptionSegment } from '@kcs/shared';
import { pausedExactRampTail } from '../apps/web/src/caption-preview-motion.js';
import { handoffWeights, relativeMotionPose } from '../apps/web/src/caption-motion-handoff.js';

const captions: CaptionSegment[] = [{ id: 'cue', text: 'Words', startMs: 0, endMs: 400 }];
const ramp = (atMs: number, opacity: number, paintKey = `0|${opacity}`, key = '0'): CaptionRenderState => ({
  atMs, endMs: atMs + 20, key, paintKey, text: 'Words',
  cueOpacities: [{ captionIndex: 0, opacity }],
});
const states = [ramp(0, 0), ramp(20, 0.2), ramp(40, 0.4), ramp(60, 0.4, '0|other-word|0.4'),
  ramp(80, 1), ramp(200, 1), ramp(340, 0.6), ramp(360, 0.3), ramp(380, 0), ramp(400, 0.2, '1|0.2', '1')];

test('paused ramp planning keeps the current exact paint first and respects the endpoint and cap', () => {
  assert.deepEqual(pausedExactRampTail(states, 1, captions, 16), states.slice(1, 5));
  assert.deepEqual(pausedExactRampTail(states, 1, captions, 2), states.slice(1, 3));
  assert.deepEqual(pausedExactRampTail(states, 6, captions, 8), states.slice(6, 9));
});

test('paused ramp planning excludes zero, settled and overlap states, and stops at an overlap edge', () => {
  const overlap = ramp(40, 0.4, '0,1|0.4', '0,1');
  for (const index of [-1, 0, 4, 5, 8]) assert.deepEqual(pausedExactRampTail(states, index, captions, 16), []);
  assert.deepEqual(pausedExactRampTail([overlap], 0, captions, 16), []);
  assert.deepEqual(pausedExactRampTail([states[1], overlap, states[3]], 0, captions, 16), [states[1]]);
});

test('handoff weights start on the exact image and reach the resting or transparent endpoint', () => {
  assert.deepEqual(handoffWeights('entrance', 0.25, 0.25), { exact: 1, resting: 0 });
  assert.deepEqual(handoffWeights('entrance', 0.25, 0.625), { exact: 0.5, resting: 0.5 });
  assert.deepEqual(handoffWeights('entrance', 0.25, 1), { exact: 0, resting: 1 });
  assert.deepEqual(handoffWeights('exit', 0.5, 0.5), { exact: 1, resting: 0 });
  assert.deepEqual(handoffWeights('exit', 0.5, 0.125), { exact: 0.25, resting: 0 });
  assert.deepEqual(handoffWeights('exit', 0.5, 0), { exact: 0, resting: 0 });
});

test('relative pose takes points from the exact anchor pose to the current pose', () => {
  assert.deepEqual(relativeMotionPose({ scale: 1, x: 0, y: 12 }, { scale: 1, x: 0, y: 7 }), { scale: 1, x: 0, y: -5 });
  assert.deepEqual(relativeMotionPose({ scale: 0.5, x: 50, y: 100 }, { scale: 0.75, x: 25, y: 50 }), { scale: 1.5, x: -50, y: -100 });
});
