import QRCode from 'qrcode';

/** A QR code as one SVG path, one unit a module. Null when the text cannot be encoded. */
export function qrPath(text: string): { n: number; d: string } | null {
  try {
    const q = QRCode.create(text, { errorCorrectionLevel: 'M' });
    const n = q.modules.size;
    let d = '';
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) if (q.modules.get(y, x)) d += `M${x} ${y}h1v1h-1z`;
    }
    return { n, d };
  } catch {
    return null;
  }
}
