import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.cwd());
const svg = fs.readFileSync(path.join(root, 'public/logo.svg'));
const outDir = path.join(root, 'public/icons');
fs.mkdirSync(outDir, { recursive: true });

const targets = [
  ['icon-192.png', 192],
  ['icon-512.png', 512],
  ['icon-maskable-512.png', 512],
  ['apple-touch-icon.png', 180],
  ['favicon-32.png', 32],
];

for (const [name, size] of targets) {
  await sharp(svg, { density: 384 }).resize(size, size).png().toFile(path.join(outDir, name));
  console.log('wrote', name);
}

// Maskable icon: full-bleed square background with the envelope scaled into the safe zone.
const maskable = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" fill="#1f5eff"/>
  <g transform="translate(102 102) scale(0.6)">
    <rect x="92" y="150" width="328" height="214" rx="34" fill="#ffffff"/>
    <path d="M120 182 L256 296 L392 182" fill="none" stroke="#1f5eff" stroke-width="34" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M204 252 H308" stroke="#1f5eff" stroke-width="34" stroke-linecap="round"/>
  </g>
</svg>`;
await sharp(Buffer.from(maskable)).resize(512, 512).png().toFile(path.join(outDir, 'icon-maskable-512.png'));
console.log('wrote maskable');
