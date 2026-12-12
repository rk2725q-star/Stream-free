export interface Normalized16x9Result {
  dataUrl: string;
  sourceWidth: number;
  sourceHeight: number;
  outputWidth: number;
  outputHeight: number;
  adaptedTo16x9: boolean;
}

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const TARGET_WIDTHS = [960, 768, 640] as const;

function renderCanvasTo16x9(img: HTMLImageElement, targetWidth: number): {
  canvas: HTMLCanvasElement;
  adaptedTo16x9: boolean;
} {
  const targetHeight = Math.round((targetWidth * 9) / 16);
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable in this browser.');

  const srcW = Math.max(1, img.naturalWidth || img.width);
  const srcH = Math.max(1, img.naturalHeight || img.height);
  const ratio = srcW / srcH;
  const targetRatio = 16 / 9;

  // Fill dark cinema base
  ctx.fillStyle = '#09090b';
  ctx.fillRect(0, 0, targetWidth, targetHeight);

  // Near-16:9 images render clean edge-to-edge cover crop
  if (ratio >= 1.58 && ratio <= 1.98) {
    let drawW = targetWidth;
    let drawH = targetHeight;
    let dx = 0;
    let dy = 0;
    if (ratio > targetRatio) {
      drawW = targetHeight * ratio;
      dx = (targetWidth - drawW) / 2;
    } else {
      drawH = targetWidth / ratio;
      dy = (targetHeight - drawH) / 2;
    }
    ctx.drawImage(img, dx, dy, drawW, drawH);
    return { canvas, adaptedTo16x9: false };
  }

  // Portrait, square, or ultra-wide images get a cross-browser blurred 16:9 ambient stage + uncropped center frame
  const tinyCanvas = document.createElement('canvas');
  tinyCanvas.width = 24;
  tinyCanvas.height = 14;
  const tinyCtx = tinyCanvas.getContext('2d');
  if (tinyCtx) {
    tinyCtx.drawImage(img, 0, 0, 24, 14);
    ctx.save();
    ctx.globalAlpha = 0.48;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(tinyCanvas, -24, -14, targetWidth + 48, targetHeight + 28);
    ctx.restore();
  }

  const grad = ctx.createRadialGradient(
    targetWidth / 2,
    targetHeight / 2,
    targetHeight * 0.1,
    targetWidth / 2,
    targetHeight / 2,
    targetWidth * 0.72,
  );
  grad.addColorStop(0, 'rgba(9, 9, 11, 0.18)');
  grad.addColorStop(1, 'rgba(9, 9, 11, 0.85)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, targetWidth, targetHeight);

  const scale = Math.min((targetWidth * 0.94) / srcW, (targetHeight * 0.94) / srcH);
  const fgW = Math.max(1, Math.round(srcW * scale));
  const fgH = Math.max(1, Math.round(srcH * scale));
  const fgX = Math.round((targetWidth - fgW) / 2);
  const fgY = Math.round((targetHeight - fgH) / 2);

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.72)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 8;
  ctx.drawImage(img, fgX, fgY, fgW, fgH);
  ctx.restore();

  return { canvas, adaptedTo16x9: true };
}

/**
 * Converts any PNG, JPEG, or WebP upload into a compact exact 16:9 image data URL
 * so Telegram & catalog thumbnails always fit 16:9 frames without cropping faces or stretching.
 */
export async function convertImageFileTo16x9DataUrl(
  file: File,
  maxChars = 235000,
): Promise<Normalized16x9Result> {
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    throw new Error('Only PNG, JPEG, and WebP images are supported.');
  }
  if (file.size > 10 * 1024 * 1024) {
    throw new Error('Image must be smaller than 10 MB.');
  }

  return new Promise<Normalized16x9Result>((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      try {
        const srcW = Math.max(1, img.naturalWidth || img.width);
        const srcH = Math.max(1, img.naturalHeight || img.height);
        let adaptedTo16x9 = false;

        for (const width of TARGET_WIDTHS) {
          const rendered = renderCanvasTo16x9(img, width);
          adaptedTo16x9 = rendered.adaptedTo16x9;
          const height = rendered.canvas.height;

          const attempts = [
            rendered.canvas.toDataURL('image/webp', 0.84),
            rendered.canvas.toDataURL('image/jpeg', 0.8),
            rendered.canvas.toDataURL('image/jpeg', 0.62),
          ];

          for (const candidate of attempts) {
            if (candidate.startsWith('data:image/') && candidate.length <= maxChars) {
              resolve({
                dataUrl: candidate,
                sourceWidth: srcW,
                sourceHeight: srcH,
                outputWidth: width,
                outputHeight: height,
                adaptedTo16x9,
              });
              return;
            }
          }
        }

        reject(
          new Error('Image is still too large after 16:9 optimization. Choose a smaller image or paste an image URL.'),
        );
      } catch (err) {
        reject(err instanceof Error ? err : new Error('Failed to normalize image to 16:9.'));
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Failed to read the selected image file.'));
    };

    img.src = objectUrl;
  });
}
