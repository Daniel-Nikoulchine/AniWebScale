import {
  contentRectKey,
  detectContentRectPlanar,
  detectContentRectRgba,
  fullContentRect,
  isFullFrame,
  snapCropToTargetGrid,
  verifyCropHoldsPlanar,
  verifyCropHoldsRgba,
  type ContentRect,
  type LetterboxTracker,
} from './realesrgan-letterbox';
import {
  STILLFRAME_HOLD_AFTER,
  hashFrameBytes,
  type StillframeTracker,
} from './realesrgan-stillframe';

interface FrameContentState {
  width: number;
  height: number;
  tightRgba: Uint8Array | null;
  planar: Float32Array | null;
  cropTracker: LetterboxTracker;
  transportTargetWidth: number;
  transportTargetHeight: number;
}

interface FrameContentDecision {
  crop: ContentRect;
  cropActive: boolean;
}

export function decideFrameContent(state: FrameContentState): FrameContentDecision {
  const fullW = state.width;
  const fullH = state.height;
  let detected: ContentRect | null = null;
  const detect = (): ContentRect => {
    if (!detected) {
      detected = state.tightRgba
        ? detectContentRectRgba(state.tightRgba, fullW, fullH)
        : state.planar
          ? detectContentRectPlanar(state.planar, fullW, fullH)
          : fullContentRect(fullW, fullH);
    }
    return detected;
  };
  let crop = state.cropTracker.current(fullW, fullH);
  if (!isFullFrame(crop, fullW, fullH)) {
    const holds = state.tightRgba
      ? verifyCropHoldsRgba(state.tightRgba, fullW, fullH, crop)
      : state.planar
        ? verifyCropHoldsPlanar(state.planar, fullW, fullH, crop)
        : false;
    if (!holds) crop = state.cropTracker.expand(detect(), fullW, fullH);
  }
  if (state.cropTracker.poll()) {
    crop = state.cropTracker.observe(detect(), fullW, fullH);
  }
  if (!isFullFrame(crop, fullW, fullH)
    && state.transportTargetWidth > 0 && state.transportTargetHeight > 0) {
    crop = snapCropToTargetGrid(crop, fullW, fullH, state.transportTargetWidth, state.transportTargetHeight);
  }
  return { crop, cropActive: !isFullFrame(crop, fullW, fullH) };
}

interface CropGeometry {
  inferWidth: number;
  inferHeight: number;
  targetWidth: number;
  targetHeight: number;
}

export function planCropGeometry(
  crop: ContentRect,
  fullW: number,
  fullH: number,
  transportTargetWidth: number,
  transportTargetHeight: number,
): CropGeometry {
  const cropActive = !isFullFrame(crop, fullW, fullH);
  const inferWidth = cropActive ? crop.width : fullW;
  const inferHeight = cropActive ? crop.height : fullH;
  let targetWidth = transportTargetWidth;
  let targetHeight = transportTargetHeight;
  if (cropActive && targetWidth > 0 && targetHeight > 0) {
    targetWidth = Math.min(inferWidth * 4, Math.max(1, Math.round(targetWidth * inferWidth / fullW)));
    targetHeight = Math.min(inferHeight * 4, Math.max(1, Math.round(targetHeight * inferHeight / fullH)));
  }
  return { inferWidth, inferHeight, targetWidth, targetHeight };
}

export function stillframeGeometryKey(inferWidth: number, inferHeight: number, crop: ContentRect): string {
  return `${inferWidth}x${inferHeight}:${contentRectKey(crop)}`;
}

interface CropPaste {
  ox: number;
  oy: number;
}

type CropPasteDecision =
  | { kind: 'paste'; paste: CropPaste }
  | { kind: 'skip' };

export function decideCropPaste(
  crop: ContentRect,
  inferWidth: number,
  inferHeight: number,
  outWidth: number,
  outHeight: number,
  resultWidth: number,
  resultHeight: number,
): CropPasteDecision {
  let ox = Math.round(outWidth * crop.x / inferWidth);
  let oy = Math.round(outHeight * crop.y / inferHeight);
  if (ox < 0 || oy < 0) {
    throw new Error(`RealESRGAN crop paste ${ox},${oy} ${resultWidth}x${resultHeight} does not fit `
      + `in ${outWidth}x${outHeight}.`);
  }
  const overX = ox + resultWidth - outWidth;
  const overY = oy + resultHeight - outHeight;
  if (overX > 2 || overY > 2) return { kind: 'skip' };
  if (overX > 0) ox -= overX;
  if (overY > 0) oy -= overY;
  return { kind: 'paste', paste: { ox, oy } };
}

interface StillframeHoldState {
  stillTracker: StillframeTracker;
  hashBytes: Uint8Array;
  geometryKey: string;
  firstResultLanded: boolean;
}

export function shouldHoldPresentedResult(state: StillframeHoldState): boolean {
  if (!state.firstResultLanded) return false;
  const identicalRun = state.stillTracker.observe(
    hashFrameBytes(state.hashBytes),
    state.geometryKey,
  );
  return identicalRun >= STILLFRAME_HOLD_AFTER;
}
