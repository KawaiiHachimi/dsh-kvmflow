/** Full-width context around the candidate, including its row and neighbours. */
export function inspectionBand(height, centerY) {
    const outputHeight = Math.min(height, 640);
    const rows = outputHeight >= 320 ? Math.ceil(outputHeight / 2) : outputHeight;
    const top = Math.max(0, Math.min(height - rows, centerY - Math.floor(rows / 2)));
    return { top, rows, outputHeight };
}
/** Geometry only. The model must still identify the control and approve
 * the final marker in the correct row before any pointer input is sent. */
export function isEllipsisTarget(label) {
    return /^(?:[⋮⋯…︙]|\.{3})$|三(?:个)?点(?:菜单|按钮|图标|$)|更多选项|\b(?:ellipsis|three[ -]dots?|more options)\b/i.test(label.trim());
}
/** Find a single isolated horizontal or vertical triplet in a small patch.
 * A low-contrast, ambiguous or missing match leaves the original point alone.
 * Nothing is remembered across frames, resolutions or devices. */
export function ellipsisCenter(image, cx, cy) {
    const radius = 64;
    const left = Math.max(0, cx - radius), top = Math.max(0, cy - radius);
    const w = Math.min(image.width - left, radius * 2 + 1);
    const h = Math.min(image.height - top, radius * 2 + 1);
    const tone = new Uint8Array(w * h);
    const histogram = new Uint32Array(256);
    for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
            const i = ((top + y) * image.width + left + x) * 4;
            const luma = (image.data[i] + 2 * image.data[i + 1] + image.data[i + 2]) >> 2;
            tone[y * w + x] = luma;
            histogram[luma]++;
        }
    let bg = 0, count = 0;
    while (bg < 255 && (count += histogram[bg]) < tone.length / 2)
        bg++;
    const ink = tone.map(v => Math.abs(v - bg) >= 72 ? 1 : 0);
    const dots = [];
    const queue = [];
    for (let seed = 0; seed < ink.length; seed++) {
        if (!ink[seed])
            continue;
        ink[seed] = 0;
        queue.length = 0;
        queue.push(seed);
        let l = w, r = 0, t = h, b = 0;
        for (const index of queue) {
            const x = index % w, y = Math.floor(index / w);
            l = Math.min(l, x);
            r = Math.max(r, x);
            t = Math.min(t, y);
            b = Math.max(b, y);
            for (let j = Math.max(0, y - 1); j <= Math.min(h - 1, y + 1); j++) {
                for (let i = Math.max(0, x - 1); i <= Math.min(w - 1, x + 1); i++) {
                    const pos = j * w + i;
                    if (ink[pos]) {
                        ink[pos] = 0;
                        queue.push(pos);
                    }
                }
            }
        }
        const dx = r - l + 1, dy = b - t + 1, size = Math.max(dx, dy);
        if (!l || !t || r === w - 1 || b === h - 1 || size > 12 || Math.min(dx, dy) < 2 ||
            Math.abs(dx - dy) > Math.max(1, size / 4) || queue.length < dx * dy * 0.55)
            continue;
        dots.push({ x: left + (l + r) / 2, y: top + (t + b) / 2, size });
        if (dots.length > 48)
            return;
    }
    const matches = [];
    for (const axis of ['x', 'y']) {
        const cross = axis === 'x' ? 'y' : 'x';
        for (const mid of dots) {
            const group = dots.filter(d => Math.abs(d[cross] - mid[cross]) <= 1 &&
                Math.abs(d[axis] - mid[axis]) <= 3.6 * mid.size && Math.abs(d.size - mid.size) <= 1);
            if (group.length !== 3)
                continue;
            const [a, b, c] = group.sort((a, b) => a[axis] - b[axis]);
            if (b !== mid)
                continue;
            const gap = (c[axis] - a[axis]) / 2;
            if (gap < mid.size * 1.4 || gap > mid.size * 3 || Math.abs(a[axis] + c[axis] - 2 * b[axis]) > 1.5)
                continue;
            matches.push(mid);
        }
    }
    if (matches.length !== 1)
        return;
    const { x, y } = matches[0];
    return { x: Math.round(x), y: Math.round(y) };
}
