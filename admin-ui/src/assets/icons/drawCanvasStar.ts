/**
 * Canvas helper — draws a 5-point star of radius `r` at (cx, cy).
 * Used by MysteryAward.tsx in place of the U+2605 character so the canvas
 * never depends on a system emoji/glyph font.
 */
export function drawCanvasStar(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    r: number,
): void {
    const spikes = 5;
    const outer = r;
    const inner = r * 0.42;
    ctx.beginPath();
    for (let i = 0; i < spikes * 2; i++) {
        const radius = i % 2 === 0 ? outer : inner;
        const angle = (Math.PI / spikes) * i - Math.PI / 2;
        const x = cx + Math.cos(angle) * radius;
        const y = cy + Math.sin(angle) * radius;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();
}
