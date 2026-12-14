// QR rendering from the vendored CommonJS qrcode core — no runtime dependencies.
// Only the matrix generator is used; the SVG is assembled here from plain numbers.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const QRCode = require('../vendor/qrcode/core/qrcode.js');

export function renderQrSvg(text, { margin = 4, scale = 6, dark = '#000000', light = '#ffffff' } = {}) {
  const value = String(text ?? '');
  if (!value) throw new Error('二维码内容为空');
  const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const data = qr.modules.data;
  const dim = (size + margin * 2) * scale;

  let path = '';
  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (!data[y * size + x]) { x++; continue; }
      let run = 1;
      while (x + run < size && data[y * size + x + run]) run++;
      path += `M${(x + margin) * scale},${(y + margin) * scale}h${run * scale}v${scale}h${-run * scale}z`;
      x += run;
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">` +
    `<rect width="${dim}" height="${dim}" fill="${light}"/>` +
    `<path d="${path}" fill="${dark}"/></svg>`;
}
