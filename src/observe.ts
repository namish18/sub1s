import { Monitor } from 'node-screenshots';
import sharp from 'sharp';
import type { AgentState } from './state.js';

export const THUMB_WIDTH = 160;
export const THUMB_HEIGHT = 90;
const TARGET_FRAME_INTERVAL_MS = 33; // ~30 FPS cap

/**
 * Computes Mean Absolute Difference (MAD) normalized to 0.0-1.0 between two raw grayscale buffers.
 */
export function computeGrayDiff(bufA: Buffer, bufB: Buffer): number {
  const len = Math.min(bufA.length, bufB.length);
  if (len === 0) {
    return 1;
  }

  let sumAbsDiff = 0;
  for (let i = 0; i < len; i += 1) {
    sumAbsDiff += Math.abs(bufA[i] - bufB[i]);
  }

  return sumAbsDiff / (len * 255);
}

/**
 * Computes normalized MAD (0.0-1.0) over a local crop centered at normalized (0-1000) coordinates
 * inside a 160x90 grayscale thumbnail.
 */
export function computeLocalGrayDiff(
  bufA: Buffer,
  bufB: Buffer,
  normX: number,
  normY: number,
  patchSize = 32,
): number {
  const centerX = Math.round((Math.max(0, Math.min(1000, normX)) / 1000) * (THUMB_WIDTH - 1));
  const centerY = Math.round((Math.max(0, Math.min(1000, normY)) / 1000) * (THUMB_HEIGHT - 1));
  const half = Math.floor(patchSize / 2);

  const startX = Math.max(0, centerX - half);
  const endX = Math.min(THUMB_WIDTH - 1, centerX + half);
  const startY = Math.max(0, centerY - half);
  const endY = Math.min(THUMB_HEIGHT - 1, centerY + half);

  let sumAbsDiff = 0;
  let pixels = 0;

  for (let y = startY; y <= endY; y += 1) {
    const rowOffset = y * THUMB_WIDTH;
    for (let x = startX; x <= endX; x += 1) {
      const idx = rowOffset + x;
      if (idx < bufA.length && idx < bufB.length) {
        sumAbsDiff += Math.abs(bufA[idx] - bufB[idx]);
        pixels += 1;
      }
    }
  }

  if (pixels === 0) {
    return 1;
  }

  return sumAbsDiff / (pixels * 255);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Continuously captures the primary monitor, computes a 160x90 grayscale diff,
 * and encodes a compact JPEG only when the screen changes meaningfully.
 */
export async function observe(state: AgentState, signal: AbortSignal): Promise<void> {
  const threshold = Number(process.env.FRAME_DIFF_THRESHOLD ?? '0.02');
  const maxImageWidth = Number(process.env.IMAGE_MAX_WIDTH ?? '800');
  const jpegQuality = Number(process.env.IMAGE_JPEG_QUALITY ?? '55');
  const monitors = Monitor.all();
  const primary = monitors.find((m) => m.isPrimary()) ?? monitors[0];

  if (!primary) {
    throw new Error('No monitors detected for observe loop.');
  }

  const width = primary.width();
  const height = primary.height();
  const scaleFactor = primary.scaleFactor();
  let frameId = 0;

  while (!signal.aborted) {
    const loopStart = performance.now();

    try {
      const image = await primary.captureImage();
      const rawBuffer = await image.toRaw();

      const baseSharp = sharp(rawBuffer, {
        raw: {
          width: image.width,
          height: image.height,
          channels: 4,
        },
      });

      const grayThumb = await baseSharp
        .clone()
        .resize(THUMB_WIDTH, THUMB_HEIGHT, { fit: 'fill' })
        .grayscale()
        .raw()
        .toBuffer();

      const prevThumb = state.latestFrame?.grayThumb;
      const diff = prevThumb ? computeGrayDiff(prevThumb, grayThumb) : 1;

      if (!prevThumb || diff > threshold) {
        const encodeStart = performance.now();
        const jpegBuffer = await baseSharp
          .resize({ width: maxImageWidth, withoutEnlargement: true })
          .jpeg({
            quality: jpegQuality,
            mozjpeg: false,
            chromaSubsampling: '4:2:0',
          })
          .toBuffer();
        const encodeMs = Number((performance.now() - encodeStart).toFixed(2));
        const payloadKB = Number((jpegBuffer.byteLength / 1024).toFixed(1));

        frameId += 1;
        state.updateFrame({
          id: frameId,
          jpegBuffer,
          grayThumb,
          width,
          height,
          scaleFactor,
          encodeMs,
          payloadKB,
          timestamp: performance.now(),
        });

        console.log(
          `[OBSERVE] Frame #${frameId} | encode: ${encodeMs}ms | payload: ${payloadKB}KB | diff: ${diff.toFixed(3)}`,
        );
      }
    } catch (error) {
      if (signal.aborted) {
        break;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[OBSERVE ERROR] ${message}`);
    }

    const elapsed = performance.now() - loopStart;
    await sleep(TARGET_FRAME_INTERVAL_MS - elapsed, signal);
  }
}
