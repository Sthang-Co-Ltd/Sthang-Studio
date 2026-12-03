import type {
  CaptionAppearance,
  CaptionLayerExportResult,
  CaptionProject,
  CaptionSegment,
} from '@kcs/shared';

export interface CaptionLayerRenderCallbacks {
  onProgress?: (progress: number, message: string) => Promise<void> | void;
  shouldCancel?: () => boolean;
  /** Must durably record the exact verified result before the atomic rename. */
  beforePublish?: (result: CaptionLayerExportResult, sha256: string) => Promise<void>;
}

export type CaptionLayerRenderer = (
  project: CaptionProject,
  captions: CaptionSegment[],
  appearanceInput: Partial<CaptionAppearance> | undefined,
  callbacks?: CaptionLayerRenderCallbacks,
) => Promise<CaptionLayerExportResult>;
