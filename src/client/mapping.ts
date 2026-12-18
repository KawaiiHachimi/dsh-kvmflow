// Mirrors src/host/view.ts. The client half cannot import the Host module
// across the bundle boundary, so the same two formulas live here.
export function isFullFrameMapping(mapping: any): boolean {
  return mapping === undefined || mapping === null
    || (mapping.left === 0 && mapping.top === 0 && mapping.right === 1 && mapping.bottom === 1);
}

export function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

export function frameToTargetPoint(mapping: any, x: number, y: number): { x: number; y: number } {
  if (isFullFrameMapping(mapping)) return { x: clamp01(x), y: clamp01(y) };
  return {
    x: clamp01((x - mapping.left) / Math.max(1e-6, mapping.right - mapping.left)),
    y: clamp01((y - mapping.top) / Math.max(1e-6, mapping.bottom - mapping.top)),
  };
}

/**
 * Find the target's screen inside a captured frame by trimming uniform black
 * bars. A frame that is entirely the target returns undefined; so does an
 * ambiguous result, because a wrong mapping is worse than no mapping.
 */
export function detectContentMapping(media: any): any {
  try {
    // Works for an <img> snapshot and for a <video> element.
    const naturalWidth = media.videoWidth || media.naturalWidth || media.width;
    const naturalHeight = media.videoHeight || media.naturalHeight || media.height;
    if (!(naturalWidth > 0) || !(naturalHeight > 0)) return undefined;
    const width = 360;
    const height = Math.max(8, Math.round(width * naturalHeight / naturalWidth));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (context === null || context === undefined) return undefined;
    context.drawImage(media, 0, 0, width, height);
    const data = context.getImageData(0, 0, width, height).data;
    const luma = (x: number, y: number): number => {
      const index = (y * width + x) * 4;
      return (data[index] + data[index + 1] + data[index + 2]) / 3;
    };
    const isBar = (x: number, y: number): boolean => luma(x, y) <= 22;
    const columnIsBar = (x: number): boolean => {
      let dark = 0;
      for (let y = 0; y < height; y += 1) if (isBar(x, y)) dark += 1;
      return dark / height >= 0.985;
    };
    const rowIsBar = (y: number): boolean => {
      let dark = 0;
      for (let x = 0; x < width; x += 1) if (isBar(x, y)) dark += 1;
      return dark / width >= 0.985;
    };
    const limitX = Math.floor(width * 0.3);
    const limitY = Math.floor(height * 0.3);
    let left = 0;
    while (left < limitX && columnIsBar(left)) left += 1;
    let right = width - 1;
    while (right > width - 1 - limitX && columnIsBar(right)) right -= 1;
    let top = 0;
    while (top < limitY && rowIsBar(top)) top += 1;
    let bottom = height - 1;
    while (bottom > height - 1 - limitY && rowIsBar(bottom)) bottom -= 1;
    if (right - left + 1 < width * 0.45 || bottom - top + 1 < height * 0.45) return undefined;
    let sum = 0;
    let count = 0;
    for (let y = top; y <= bottom; y += 2) {
      for (let x = left; x <= right; x += 2) {
        sum += luma(x, y);
        count += 1;
      }
    }
    const contentLuma = count === 0 ? 0 : sum / count;
    // An all-black frame would otherwise trim to a false 40% box.
    if (contentLuma < 12) return null; // No usable frame yet. Preserve the last mapping.
    const mapping = {
      left: left / width,
      top: top / height,
      right: (right + 1) / width,
      bottom: (bottom + 1) / height,
    };
    if (mapping.left < 0.006) mapping.left = 0;
    if (mapping.top < 0.006) mapping.top = 0;
    if (mapping.right > 0.994) mapping.right = 1;
    if (mapping.bottom > 0.994) mapping.bottom = 1;
    if (isFullFrameMapping(mapping)) return undefined;
    const contentAspect = ((mapping.right - mapping.left) * naturalWidth) / ((mapping.bottom - mapping.top) * naturalHeight);
    if (contentAspect < 0.4 || contentAspect > 2.8) return undefined;
    return mapping;
  } catch (error) {
    return undefined;
  }
}
