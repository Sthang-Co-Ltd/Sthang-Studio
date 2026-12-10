import type { CaptionMotionGeometry } from '@kcs/shared';

export type RampDirection = 'entrance' | 'exit';
type MotionPose = { scale: number; x: number; y: number };

export function handoffWeights(direction: RampDirection, anchor: number, opacity: number) {
  if (direction === 'exit') return { exact: Math.min(1, Math.max(0, opacity / anchor)), resting: 0 };
  const resting = Math.min(1, Math.max(0, (opacity - anchor) / (1 - anchor)));
  return { exact: 1 - resting, resting };
}

export function relativeMotionPose(anchor: MotionPose, current: MotionPose): MotionPose {
  const scale = current.scale / anchor.scale;
  return { scale, x: current.x - scale * anchor.x, y: current.y - scale * anchor.y };
}

export function exactAnchorTransform(geometry: CaptionMotionGeometry, displayScaleX: number, displayScaleY: number) {
  const scale = geometry.scale;
  // The parent already applies the live pose. Its child applies the inverse
  // anchor pose, so the exact pixels move by G · inverse(Gq) overall.
  const inverse = relativeMotionPose({
    scale, x: (1 - scale) * geometry.anchorX, y: (1 - scale) * geometry.anchorY + geometry.risePixels,
  }, { scale: 1, x: 0, y: 0 });
  return `matrix(${inverse.scale}, 0, 0, ${inverse.scale}, ${inverse.x * displayScaleX}, ${inverse.y * displayScaleY})`;
}
