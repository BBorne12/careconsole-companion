// Renders public/icons/icon.svg into the PNG icons the manifest and iPhones need.
//   node tools/make-icons.mjs
// Uses the Playwright browser that the tests already use (Edge on Windows).

import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('../public/icons/', import.meta.url));
const svg = readFileSync(dir + 'icon.svg', 'utf8');
// Square corners for the PNGs: Android, Windows and iOS apply their own mask.
const square = svg.replace(/<rect([^>]*) rx="\d+"/, '<rect$1');

const icons = [
  { file: 'icon-192.png', size: 192, inset: 0 },
  { file: 'icon-512.png', size: 512, inset: 0 },
  { file: 'apple-touch-icon.png', size: 180, inset: 0 },
  // Maskable: the shape must sit inside the middle 80%, so shrink it on a white square.
  { file: 'maskable-512.png', size: 512, inset: 0.14 },
];

const browser = await chromium.launch({ channel: process.env.CC_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined) });
const page = await browser.newPage();
for (const { file, size, inset } of icons) {
  const pad = Math.round(size * inset);
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<body style="margin:0;background:#fff">
    <div style="width:${size}px;height:${size}px;box-sizing:border-box;padding:${pad}px">${square.replace('<svg ', `<svg width="${size - 2 * pad}" height="${size - 2 * pad}" `)}</div>`);
  await page.screenshot({ path: dir + file, omitBackground: false });
  console.log(`wrote ${file}`);
}
await browser.close();
