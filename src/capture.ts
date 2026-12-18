import { Monitor } from 'node-screenshots';
import sharp from 'sharp';

export interface CaptureResult {
  buffer: Buffer;
  width: number;
  height: number;
  scaleFactor: number;
  captureMs: number;
  encodeMs: number;
}

const MAX_IMAGE_WIDTH = 1024;
const JPEG_QUALITY = 70;

/**
 * Captures the primary monitor, resizes it to at most 1024px wide,
 * and encodes it as a JPEG buffer while recording capture and encode timings.
 */
export async function captureScreen(): Promise<CaptureResult> {
  const monitors = Monitor.all();
  const primary = monitors.find((m) => m.isPrimary()) ?? monitors[0];

  if (!primary) {
    throw new Error('No monitors detected for screen capture.');
  }

  const width = primary.width();
  const height = primary.height();
  const scaleFactor = primary.scaleFactor();

  const captureStart = performance.now();
  const image = await primary.captureImage();
  const rawBuffer = await image.toRaw();
  const captureMs = performance.now() - captureStart;

  const encodeStart = performance.now();
  const buffer = await sharp(rawBuffer, {
    raw: {
      width: image.width,
      height: image.height,
      channels: 4,
    },
  })
    .resize({
      width: MAX_IMAGE_WIDTH,
      withoutEnlargement: true,
    })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
  const encodeMs = performance.now() - encodeStart;

  return {
    buffer,
    width,
    height,
    scaleFactor,
    captureMs,
    encodeMs,
  };
}
