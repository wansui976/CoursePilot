// 渲染每种风格的样帧：node styles/shoot.mjs → out/styles/<名字>.png
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webp': 'image/webp', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const p = path.join(repo, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!p.startsWith(repo) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch();
const out = path.join(here, '..', 'out', 'styles');
fs.mkdirSync(out, { recursive: true });
const names = process.argv.slice(2).length ? process.argv.slice(2) : ['editorial', 'keynote', 'sketch', 'pixel', 'zine'];
for (const n of names) {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  page.on('pageerror', (e) => console.error(`[${n}]`, e.message));
  page.on('console', (m) => m.type() === 'error' && console.error(`[${n}]`, m.text()));
  await page.goto(`http://127.0.0.1:${server.address().port}/promo/styles/${n}.html`);
  await page.waitForFunction(() => window.__ready, null, { timeout: 60000 }).catch(() => console.error(`[${n}] 没就绪`));
  await page.waitForTimeout(300);
  await page.locator('#f').screenshot({ path: path.join(out, `${n}.png`) });
  console.log(n);
  await page.close();
}
await browser.close();
server.close();
