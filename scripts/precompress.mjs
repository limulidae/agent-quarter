#!/usr/bin/env node
/**
 * Precompress the built frontend so the server never sends raw JS/CSS.
 *
 * Measured before this existed: first paint shipped ~486 KB of raw
 * JS+CSS (~147 KB gzipped) and the lazy 3D chunk alone was 568 KB raw
 * (~150 KB gzipped) — on a phone over LAN/VPN that is seconds of dead
 * click. Compression happens once here, at build time (start scripts
 * and packaging both go through `npm run build`), and
 * @fastify/static's preCompressed mode serves the .br/.gz sibling that
 * matches Accept-Encoding, falling back to the original file.
 *
 * No new dependencies: node:zlib has gzip and brotli built in.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = resolve(process.argv[2] ?? join(root, 'dist'));

// Text formats that shrink; already-compressed media (png/jpg/woff2)
// is left alone. Below ~1 KB the header/framing eats the win and
// @fastify/static would still serve the sibling, so skip tiny files.
const COMPRESSIBLE = new Set(['.js', '.css', '.html', '.svg', '.json', '.txt', '.xml', '.map']);
const MIN_BYTES = 1024;

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

let files = 0;
let rawTotal = 0;
let gzTotal = 0;
let brTotal = 0;
for (const path of walk(distDir)) {
  if (!COMPRESSIBLE.has(extname(path).toLowerCase())) continue;
  const raw = readFileSync(path);
  if (raw.length < MIN_BYTES) continue;
  const gz = gzipSync(raw, { level: constants.Z_BEST_COMPRESSION });
  const br = brotliCompressSync(raw, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 9 },
  });
  // Only keep a sibling that actually beats the original; the static
  // server falls back to the plain file when a sibling is missing.
  if (gz.length < raw.length) writeFileSync(`${path}.gz`, gz);
  if (br.length < raw.length) writeFileSync(`${path}.br`, br);
  files += 1;
  rawTotal += raw.length;
  gzTotal += Math.min(gz.length, raw.length);
  brTotal += Math.min(br.length, raw.length);
}

const kb = (n) => `${Math.round(n / 1024)} KB`;
console.log(
  `precompress: ${files} files, ${kb(rawTotal)} raw -> ${kb(gzTotal)} gzip / ${kb(brTotal)} brotli (${statSync(distDir).isDirectory() ? distDir : ''})`,
);
