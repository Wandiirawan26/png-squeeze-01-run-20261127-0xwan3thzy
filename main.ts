// Driver: read /input/<id>/image.png, compress each, write /output/<id>/image.png.
// See lib.mjs for the pipeline (all code written for this entry).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { decodePng, screen, pngOfForm, deflateOptimal, countColours } from './lib.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(rgba, width, height);
  const zlib9 = deflateSync(best.data, { level: 9, memLevel: 9, strategy: 0 });
  let idat = new Uint8Array(zlib9.buffer, zlib9.byteOffset, zlib9.length);
  // Deflate tuning, chosen from the image itself (fixed work, no clock):
  // few colours -> lazy-parse init + long chain (greedy statistics are
  // peaked, hash chains long); many colours -> histogram init + short
  // chain (neutral length/distance costs, chains short). Near-stride
  // distance candidates only for few-colour images without an alpha
  // channel: with alpha the stride match rarely holds and misleads the
  // DP's cost model, and for many-colour images the gain is tiny while
  // the extra distance checks are the dominant cost.
  const fewColours = countColours(rgba) <= 10000;
  const init = fewColours ? 'lazy' : 'hist';
  const chain = fewColours ? 128 : 16;
  const stride = fewColours && best.form.bpp <= 3 ? best.form.bpp * width + 1 : 0;
  const opt = deflateOptimal(best.data, 2, chain, stride, init);
  if (opt !== null && opt.length < idat.length) idat = opt;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(width, height, best.form, idat));
}
