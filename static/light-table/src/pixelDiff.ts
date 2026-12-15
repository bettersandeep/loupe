import type { FreezeZone } from './types';

export const MAX_DIFF_DIMENSION = 2048;
export const PIXEL_DIFF_THRESHOLD = 36;

export function loadImage(dataUri: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode proof image'));
    img.src = dataUri;
  });
}

export function clampDiffDimensions(
  naturalWidth: number,
  naturalHeight: number,
  maxDim = MAX_DIFF_DIMENSION
): { width: number; height: number } {
  const rawW = naturalWidth > 0 ? naturalWidth : 960;
  const rawH = naturalHeight > 0 ? naturalHeight : 540;
  const longest = Math.max(rawW, rawH);
  if (longest <= maxDim) {
    return { width: Math.round(rawW), height: Math.round(rawH) };
  }
  const scale = maxDim / longest;
  return {
    width: Math.max(1, Math.round(rawW * scale)),
    height: Math.max(1, Math.round(rawH * scale))
  };
}

function drawToOffscreen(img: HTMLImageElement, w: number, h: number): Uint8ClampedArray {
  const canvas = document.createElement('canvas');
  try {
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D unavailable');
    ctx.drawImage(img, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h).data;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function pixelRgbaDiff(
  baseData: Uint8ClampedArray,
  activeData: Uint8ClampedArray,
  offset: number
): number {
  return (
    Math.abs(baseData[offset] - activeData[offset]) +
    Math.abs(baseData[offset + 1] - activeData[offset + 1]) +
    Math.abs(baseData[offset + 2] - activeData[offset + 2]) +
    Math.abs(baseData[offset + 3] - activeData[offset + 3])
  );
}

/** Max re-export shift (px) that a Lock Box forgives. A harmless 1px nudge must not fail the gate. */
export const ALIGNMENT_TOLERANCE_PX = 2;

/**
 * Counts pixels in [x0, x1) x [y0, y1) of the baseline that differ from the active image
 * read at (x + dx, y + dy). Active reads outside the image clamp to the nearest edge pixel.
 * Stops early once the count passes `stopAbove`, because a worse shift can never win.
 */
function countChangedPixelsAtShift(
  baseData: Uint8ClampedArray,
  activeData: Uint8ClampedArray,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  dx: number,
  dy: number,
  stopAbove: number
): number {
  let changedPixels = 0;
  for (let y = y0; y < y1; y++) {
    const activeY = Math.min(height - 1, Math.max(0, y + dy));
    for (let x = x0; x < x1; x++) {
      const activeX = Math.min(width - 1, Math.max(0, x + dx));
      const b = (y * width + x) * 4;
      const a = (activeY * width + activeX) * 4;
      const diff =
        Math.abs(baseData[b] - activeData[a]) +
        Math.abs(baseData[b + 1] - activeData[a + 1]) +
        Math.abs(baseData[b + 2] - activeData[a + 2]) +
        Math.abs(baseData[b + 3] - activeData[a + 3]);
      if (diff > PIXEL_DIFF_THRESHOLD) {
        changedPixels++;
        if (changedPixels > stopAbove) return changedPixels;
      }
    }
  }
  return changedPixels;
}

/**
 * Deterministic Lock Box drift with +/- ALIGNMENT_TOLERANCE_PX alignment tolerance.
 * For each zone, tries every shift (dx, dy) in [-2, 2] x [-2, 2] (25 shifts) and keeps the
 * lowest drift. A pure 1px re-export shift reaches 0% at the matching shift. A real content
 * edit (a rewritten disclaimer) stays high at every shift, so it still fails.
 */
export function evaluateFreezeZonesFromBuffers(
  baseData: Uint8ClampedArray,
  activeData: Uint8ClampedArray,
  width: number,
  height: number,
  zones: FreezeZone[]
): FreezeZone[] {
  return zones.map((zone) => {
    const x0 = Math.max(0, Math.floor((zone.xPct / 100) * width));
    const y0 = Math.max(0, Math.floor((zone.yPct / 100) * height));
    const x1 = Math.min(width, Math.ceil(((zone.xPct + zone.wPct) / 100) * width));
    const y1 = Math.min(height, Math.ceil(((zone.yPct + zone.hPct) / 100) * height));
    const totalPixels = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);

    // A zone that covers no pixels (out of bounds or zero size) cannot prove anything. Fail closed.
    if (totalPixels === 0) {
      return { ...zone, driftPct: 100, violated: true, bestShift: { dx: 0, dy: 0 } };
    }

    // Start with the unshifted position so ties keep bestShift at { 0, 0 }.
    let bestChanged = countChangedPixelsAtShift(
      baseData, activeData, width, height, x0, y0, x1, y1, 0, 0, Infinity
    );
    let bestShift = { dx: 0, dy: 0 };
    // Never shift more than 1/8 of the box's smaller dimension, so tiny boxes cannot slide off themselves.
    const shiftRadius = Math.min(ALIGNMENT_TOLERANCE_PX, Math.floor(Math.min(x1 - x0, y1 - y0) / 8));
    for (let dy = -shiftRadius; dy <= shiftRadius && bestChanged > 0; dy++) {
      for (let dx = -shiftRadius; dx <= shiftRadius && bestChanged > 0; dx++) {
        if (dx === 0 && dy === 0) continue;
        const changed = countChangedPixelsAtShift(
          baseData, activeData, width, height, x0, y0, x1, y1, dx, dy, bestChanged
        );
        if (changed < bestChanged) {
          bestChanged = changed;
          bestShift = { dx, dy };
        }
      }
    }

    const driftPct = Number(((bestChanged / totalPixels) * 100).toFixed(2));
    const tol = zone.tolerancePct ?? 1.5;
    return {
      ...zone,
      driftPct,
      violated: driftPct > tol,
      bestShift
    };
  });
}

export function buildDiffHeatmapRgba(
  baseData: Uint8ClampedArray,
  activeData: Uint8ClampedArray,
  outData: Uint8ClampedArray
): void {
  for (let i = 0; i < baseData.length; i += 4) {
    const diff = pixelRgbaDiff(baseData, activeData, i);
    if (diff > PIXEL_DIFF_THRESHOLD) {
      outData[i] = 244;
      outData[i + 1] = 63;
      outData[i + 2] = 94;
      outData[i + 3] = Math.min(255, 110 + diff);
    } else {
      // Dim unchanged pixels so changes jump off the light-table
      outData[i] = Math.floor(activeData[i] * 0.35);
      outData[i + 1] = Math.floor(activeData[i + 1] * 0.35);
      outData[i + 2] = Math.floor(activeData[i + 2] * 0.35);
      outData[i + 3] = 255;
    }
  }
}

function renderHeatmapFromBuffers(
  baseData: Uint8ClampedArray,
  activeData: Uint8ClampedArray,
  width: number,
  height: number
): string {
  const canvas = document.createElement('canvas');
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    const out = ctx.createImageData(width, height);
    buildDiffHeatmapRgba(baseData, activeData, out.data);
    ctx.putImageData(out, 0, 0);
    return canvas.toDataURL('image/png');
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Evaluates all Lock Boxes and generates the pixel-diff heatmap from a single pair of
 * clamped offscreen RGBA buffers so each comparison rasterizes images only once.
 */
export function compareProofImages(
  baseImg: HTMLImageElement,
  activeImg: HTMLImageElement,
  zones: FreezeZone[],
  sameAttachment: boolean
): { evaluated: FreezeZone[]; diffUri: string | null } {
  if (sameAttachment) {
    return {
      evaluated: zones.map((z) => ({ ...z, driftPct: 0, violated: false })),
      diffUri: null
    };
  }

  const { width, height } = clampDiffDimensions(baseImg.naturalWidth, baseImg.naturalHeight);
  const baseData = drawToOffscreen(baseImg, width, height);
  const activeData = drawToOffscreen(activeImg, width, height);

  const evaluated = evaluateFreezeZonesFromBuffers(baseData, activeData, width, height, zones);
  const diffUri = renderHeatmapFromBuffers(baseData, activeData, width, height) || null;
  return { evaluated, diffUri };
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

  const { width, height } = clampDiffDimensions(baseImg.naturalWidth, baseImg.naturalHeight);
  const baseData = drawToOffscreen(baseImg, width, height);
  const activeData = drawToOffscreen(activeImg, width, height);
  return evaluateFreezeZonesFromBuffers(baseData, activeData, width, height, zones);
}

/**
 * Generates a visual neon-crimson pixel-diff heatmap image comparing base vs active.
 */
export function buildDiffHeatmapDataUri(
  baseImg: HTMLImageElement,
  activeImg: HTMLImageElement
): string {
  const { width, height } = clampDiffDimensions(baseImg.naturalWidth, baseImg.naturalHeight);
  const baseData = drawToOffscreen(baseImg, width, height);
  const activeData = drawToOffscreen(activeImg, width, height);
  return renderHeatmapFromBuffers(baseData, activeData, width, height);
}

export interface VisualPreflightResult {
  width: number;
  height: number;
  dominantHexes: string[];
  contrastRatio: number;
  wcagAaPass: boolean;
}

function toHexByte(v: number): string {
  return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
}

function quantizeChannel(v: number): number {
  return Math.min(255, Math.round(v / 32) * 32);
}

function srgbToLinear(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

/**
 * Deterministically inspects a raster proof image on a downscaled canvas (max 160x160),
 * extracts up to 4 quantized dominant hex colors, and computes WCAG AA contrast ratio.
 */
export function analyzeImageVisualPreflight(img: HTMLImageElement): VisualPreflightResult {
  const naturalW = img.naturalWidth > 0 ? Math.round(img.naturalWidth) : 960;
  const naturalH = img.naturalHeight > 0 ? Math.round(img.naturalHeight) : 540;
  const { width: sampleW, height: sampleH } = clampDiffDimensions(naturalW, naturalH, 160);
  const data = drawToOffscreen(img, sampleW, sampleH);

  const buckets = new Map<string, { r: number; g: number; b: number; count: number }>();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const qr = quantizeChannel(data[i]);
    const qg = quantizeChannel(data[i + 1]);
    const qb = quantizeChannel(data[i + 2]);
    const hex = `#${toHexByte(qr)}${toHexByte(qg)}${toHexByte(qb)}`;
    const existing = buckets.get(hex);
    if (existing) {
      existing.count += 1;
    } else {
      buckets.set(hex, { r: qr, g: qg, b: qb, count: 1 });
    }
  }

  const ranked = Array.from(buckets.entries())
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 4);

  const dominantHexes = ranked.map(([hex]) => hex);
  let contrastRatio = 1;
  if (ranked.length >= 2) {
    let minLum = Infinity;
    let maxLum = -Infinity;
    for (const [, rgb] of ranked) {
      const lum = relativeLuminance(rgb.r, rgb.g, rgb.b);
      if (lum < minLum) minLum = lum;
      if (lum > maxLum) maxLum = lum;
    }
    contrastRatio = Number(((maxLum + 0.05) / (minLum + 0.05)).toFixed(2));
  }

  return {
    width: naturalW,
    height: naturalH,
    dominantHexes,
    contrastRatio,
    wcagAaPass: contrastRatio >= 4.5
  };
}

export interface CertificateOptions {
  approverName?: string;
  sha256?: string;
}

/**
 * Computes the SHA-256 hex digest (64 lowercase hex characters) of a base64 data URI's binary payload.
 */
export async function computeDataUriSha256(dataUri: string): Promise<string> {
  const commaIdx = dataUri.indexOf(',');
  const b64 = (commaIdx >= 0 ? dataUri.slice(commaIdx + 1) : dataUri).replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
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
  timestamp: string = new Date().toISOString(),
  options: CertificateOptions = {}
): string {
  const { width: W, height: H } = clampDiffDimensions(
    activeImg.naturalWidth,
    activeImg.naturalHeight
  );
  const auditParts: string[] = [];
  if (options.approverName) {
    auditParts.push(`Approved by: ${options.approverName}`);
  }
  if (options.sha256) {
    auditParts.push(`SHA-256: ${options.sha256.slice(0, 16)}...`);
  }
  const hasAuditLine = auditParts.length > 0;
  const footerH = hasAuditLine ? 96 : 74;
  const canvas = document.createElement('canvas');

  try {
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
      const tw = Math.min(W, ctx.measureText(tag).width + 16);
      const tagX = Math.max(0, Math.min(x, W - tw));
      const tagY = Math.max(0, y - 24);
      ctx.fillRect(tagX, tagY, tw, 24);
      ctx.fillStyle = '#020617';
      const maxTagTextWidth = Math.max(0, tw - 16);
      ctx.fillText(tag, tagX + 8, Math.max(16, y - 7), maxTagTextWidth);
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

    const footerMaxWidth = Math.max(0, W - 48);
    ctx.fillStyle = '#10b981';
    ctx.font = 'bold 18px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillText(`PROOFLOCK VERIFIED CERTIFICATE  •  ${issueKey}`, 24, H + 30, footerMaxWidth);

    const verifiedCount = zones.filter((z) => !z.violated).length;
    ctx.fillStyle = '#94a3b8';
    ctx.font = '13px ui-monospace, Menlo, monospace';
    ctx.fillText(
      `Work item: ${issueKey}  |  Asset: ${filename}  |  Verified Freeze-Magnets: ${verifiedCount}  |  Timestamp: ${timestamp}`,
      24,
      H + 54,
      footerMaxWidth
    );

    if (hasAuditLine) {
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '12px ui-monospace, Menlo, monospace';
      ctx.fillText(auditParts.join('  |  '), 24, H + 78, footerMaxWidth);
    }

    return canvas.toDataURL('image/png');
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
