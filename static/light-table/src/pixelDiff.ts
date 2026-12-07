import type { FreezeZone } from './types';

export function loadImage(dataUri: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (e) => reject(e);
    img.src = dataUri;
  });
}

function drawToOffscreen(img: HTMLImageElement, w: number, h: number): Uint8ClampedArray {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D unavailable');
  ctx.drawImage(img, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}

/**
 * Deterministically computes exact pixel drift (%) inside every Legal Freeze-Magnet
 * comparing the baseline attachment pixels against the active attachment pixels.
 */
export function evaluateFreezeZones(
  baseImg: HTMLImageElement,
  activeImg: HTMLImageElement,
  zones: FreezeZone[],
  sameAttachment: boolean
): FreezeZone[] {
  if (sameAttachment) {
    return zones.map((z) => ({ ...z, driftPct: 0, violated: false }));
  }

  const W = baseImg.naturalWidth || 960;
  const H = baseImg.naturalHeight || 540;
  const baseData = drawToOffscreen(baseImg, W, H);
  const activeData = drawToOffscreen(activeImg, W, H);

  return zones.map((zone) => {
    const x0 = Math.max(0, Math.floor((zone.xPct / 100) * W));
    const y0 = Math.max(0, Math.floor((zone.yPct / 100) * H));
    const x1 = Math.min(W, Math.ceil(((zone.xPct + zone.wPct) / 100) * W));
    const y1 = Math.min(H, Math.ceil(((zone.yPct + zone.hPct) / 100) * H));

    let totalPixels = 0;
    let changedPixels = 0;

    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * W + x) * 4;
        const dr = Math.abs(baseData[i] - activeData[i]);
        const dg = Math.abs(baseData[i + 1] - activeData[i + 1]);
        const db = Math.abs(baseData[i + 2] - activeData[i + 2]);
        const da = Math.abs(baseData[i + 3] - activeData[i + 3]);
        totalPixels++;
        if (dr + dg + db + da > 36) {
          changedPixels++;
        }
      }
    }

    const driftPct = totalPixels > 0 ? Number(((changedPixels / totalPixels) * 100).toFixed(2)) : 0;
    const tol = zone.tolerancePct ?? 1.5;
    return {
      ...zone,
      driftPct,
      violated: driftPct > tol
    };
  });
}

/**
 * Generates a visual neon-crimson pixel-diff heatmap image comparing base vs active.
 */
export function buildDiffHeatmapDataUri(
  baseImg: HTMLImageElement,
  activeImg: HTMLImageElement
): string {
  const W = baseImg.naturalWidth || 960;
  const H = baseImg.naturalHeight || 540;
  const baseData = drawToOffscreen(baseImg, W, H);
  const activeData = drawToOffscreen(activeImg, W, H);

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const out = ctx.createImageData(W, H);
  for (let i = 0; i < baseData.length; i += 4) {
    const diff =
      Math.abs(baseData[i] - activeData[i]) +
      Math.abs(baseData[i + 1] - activeData[i + 1]) +
      Math.abs(baseData[i + 2] - activeData[i + 2]);
    if (diff > 36) {
      out.data[i] = 244;
      out.data[i + 1] = 63;
      out.data[i + 2] = 94;
      out.data[i + 3] = Math.min(255, 110 + diff);
    } else {
      // Dim unchanged pixels so changes jump off the light-table
      out.data[i] = Math.floor(activeData[i] * 0.35);
      out.data[i + 1] = Math.floor(activeData[i + 1] * 0.35);
      out.data[i + 2] = Math.floor(activeData[i + 2] * 0.35);
      out.data[i + 3] = 255;
    }
  }
  ctx.putImageData(out, 0, 0);
  return canvas.toDataURL('image/png');
}

/**
 * Renders a flattened Approved Proof Certificate PNG stamped with verified Lock Boxes.
 */
export function renderCertificatePng(
  activeImg: HTMLImageElement,
  issueKey: string,
  filename: string,
  zones: FreezeZone[],
  // Callers pass the timestamp so the UI can show the exact value stamped into the PNG.
  timestamp: string = new Date().toISOString()
): string {
  const W = activeImg.naturalWidth || 960;
  const H = activeImg.naturalHeight || 540;
  const footerH = 74;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H + footerH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable');

  ctx.drawImage(activeImg, 0, 0, W, H);

  // Draw verified Lock Boxes
  for (const z of zones) {
    const x = (z.xPct / 100) * W;
    const y = (z.yPct / 100) * H;
    const w = (z.wPct / 100) * W;
    const h = (z.hPct / 100) * H;
    ctx.strokeStyle = z.violated ? '#f43f5e' : '#10b981';
    ctx.lineWidth = 3;
    ctx.strokeRect(x, y, w, h);
    ctx.fillStyle = z.violated ? 'rgba(244,63,94,0.88)' : 'rgba(16,185,129,0.9)';
    const tag = `${z.violated ? 'VIOLATED' : 'LOCKED OK'}: ${z.label} (${z.driftPct.toFixed(1)}% drift)`;
    ctx.font = 'bold 13px -apple-system, BlinkMacSystemFont, sans-serif';
    const tw = ctx.measureText(tag).width + 16;
    ctx.fillRect(x, Math.max(0, y - 24), tw, 24);
    ctx.fillStyle = '#020617';
    ctx.fillText(tag, x + 8, Math.max(16, y - 7));
  }

  // Certificate footer bar
  ctx.fillStyle = '#0b1120';
  ctx.fillRect(0, H, W, footerH);
  ctx.strokeStyle = '#10b981';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, H);
  ctx.lineTo(W, H);
  ctx.stroke();

  ctx.fillStyle = '#10b981';
  ctx.font = 'bold 18px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText(`PROOFLOCK VERIFIED CERTIFICATE  •  ${issueKey}`, 24, H + 30);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '13px ui-monospace, Menlo, monospace';
  ctx.fillText(
    `Asset: ${filename}  |  Lock Boxes Verified: ${zones.length}  |  Timestamp: ${timestamp}`,
    24,
    H + 54
  );

  return canvas.toDataURL('image/png');
}
