// src/png-ansi.mjs — Zero-dependency PNG decoder + ANSI TrueColor half-block renderer
// (plus optional Kitty Graphics Protocol passthrough) for `sb watch`.

import zlib from 'node:zlib';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_DIMENSION = 32768;
const MAX_PIXELS = 64_000_000;
const KITTY_CHUNK_SIZE = 4096;

const COLOR_TYPE_BPP = Object.freeze({
  0: 1, // Grayscale
  2: 3, // Truecolor (RGB)
  3: 1, // Indexed-color (PLTE)
  4: 2, // Grayscale + Alpha
  6: 4, // Truecolor + Alpha (RGBA)
});

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Expected a Buffer or Uint8Array containing PNG data');
}

function hasPngSignature(bytes) {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Fast header-only PNG dimension reader (reads IHDR without inflating IDAT).
 * Returns `{ width, height }` or `null` if the buffer is not a valid PNG header.
 */
export function readPngDimensions(buf) {
  try {
    const bytes = toBuffer(buf);
    if (bytes.length < 24 || !hasPngSignature(bytes)) return null;
    if (bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (!width || !height) return null;
    return { width, height };
  } catch {
    return null;
  }
}

/**
 * Decode an 8-bit non-interlaced PNG buffer into normalized RGBA pixels.
 * Supports PNG color types 0 (Grayscale), 2 (RGB), 3 (Palette/PLTE + tRNS),
 * 4 (Grayscale+Alpha), and 6 (RGBA), and all 5 PNG scanline filters (0-4).
 *
 * @param {Buffer|Uint8Array} buf
 * @returns {{ width: number, height: number, rgba: Uint8Array }}
 */
export function decodePng(buf) {
  const bytes = toBuffer(buf);
  if (!hasPngSignature(bytes)) {
    throw new Error('Invalid PNG signature');
  }

  let ihdr = null;
  let plte = null;
  let trns = null;
  const idatChunks = [];

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    if (dataEnd + 4 > bytes.length) {
      throw new Error(`Truncated PNG chunk "${type}"`);
    }

    if (type === 'IHDR') {
      if (length !== 13) {
        throw new Error(`Invalid IHDR chunk length: ${length}`);
      }
      const width = bytes.readUInt32BE(dataStart);
      const height = bytes.readUInt32BE(dataStart + 4);
      const bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];

      if (width === 0 || height === 0 || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) {
        throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
      }
      if (compression !== 0) {
        throw new Error(`Unsupported PNG compression method: ${compression}`);
      }
      if (filter !== 0) {
        throw new Error(`Unsupported PNG filter method: ${filter}`);
      }
      if (interlace !== 0) {
        throw new Error(`Unsupported interlaced PNG (interlace=${interlace})`);
      }
      if (bitDepth !== 8) {
        throw new Error(`Unsupported PNG bit depth: ${bitDepth} (expected 8)`);
      }
      if (!(colorType in COLOR_TYPE_BPP)) {
        throw new Error(`Unsupported PNG color type: ${colorType}`);
      }

      ihdr = { width, height, bitDepth, colorType };
    } else if (type === 'PLTE') {
      if (length === 0 || length % 3 !== 0) {
        throw new Error(`Invalid PLTE chunk length: ${length}`);
      }
      plte = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      if (length > 0) {
        idatChunks.push(bytes.subarray(dataStart, dataEnd));
      }
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (!ihdr) {
    throw new Error('Missing PNG IHDR chunk');
  }
  if (idatChunks.length === 0) {
    throw new Error('Missing PNG IDAT chunk');
  }

  const { width, height, colorType } = ihdr;
  if (colorType === 3 && !plte) {
    throw new Error('Indexed-color PNG is missing PLTE chunk');
  }

  const idatBuf = idatChunks.length === 1 ? idatChunks[0] : Buffer.concat(idatChunks);
  let raw;
  try {
    raw = zlib.inflateSync(idatBuf);
  } catch (err) {
    throw new Error(`Failed to inflate PNG IDAT stream: ${err.message}`);
  }

  const bpp = COLOR_TYPE_BPP[colorType];
  const stride = width * bpp;
  const expectedBytes = height * (1 + stride);
  if (raw.length < expectedBytes) {
    throw new Error(`Truncated PNG image data: got ${raw.length} bytes, expected at least ${expectedBytes}`);
  }

  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let curr = new Uint8Array(stride);

  const grayTrns = colorType === 0 && trns && trns.length >= 2 ? trns[1] : -1;
  const hasRgbTrns = colorType === 2 && trns && trns.length >= 6;
  const rgbTrnsR = hasRgbTrns ? trns[1] : -1;
  const rgbTrnsG = hasRgbTrns ? trns[3] : -1;
  const rgbTrnsB = hasRgbTrns ? trns[5] : -1;

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    const filterType = raw[rowStart];
    const src = rowStart + 1;

    switch (filterType) {
      case 0: // None
        curr.set(raw.subarray(src, src + stride));
        break;
      case 1: // Sub
        for (let i = 0; i < stride; i++) {
          const a = i >= bpp ? curr[i - bpp] : 0;
          curr[i] = (raw[src + i] + a) & 0xff;
        }
        break;
      case 2: // Up
        for (let i = 0; i < stride; i++) {
          curr[i] = (raw[src + i] + prev[i]) & 0xff;
        }
        break;
      case 3: // Average
        for (let i = 0; i < stride; i++) {
          const a = i >= bpp ? curr[i - bpp] : 0;
          const b = prev[i];
          curr[i] = (raw[src + i] + ((a + b) >>> 1)) & 0xff;
        }
        break;
      case 4: // Paeth
        for (let i = 0; i < stride; i++) {
          const a = i >= bpp ? curr[i - bpp] : 0;
          const b = prev[i];
          const c = i >= bpp ? prev[i - bpp] : 0;
          curr[i] = (raw[src + i] + paethPredictor(a, b, c)) & 0xff;
        }
        break;
      default:
        throw new Error(`Unsupported PNG scanline filter type: ${filterType} (row ${y})`);
    }

    const dstRow = y * width * 4;
    if (colorType === 6) {
      rgba.set(curr, dstRow);
    } else if (colorType === 2) {
      for (let x = 0, si = 0, di = dstRow; x < width; x++, si += 3, di += 4) {
        const r = curr[si];
        const g = curr[si + 1];
        const b = curr[si + 2];
        rgba[di] = r;
        rgba[di + 1] = g;
        rgba[di + 2] = b;
        rgba[di + 3] = (hasRgbTrns && r === rgbTrnsR && g === rgbTrnsG && b === rgbTrnsB) ? 0 : 255;
      }
    } else if (colorType === 0) {
      for (let x = 0, di = dstRow; x < width; x++, di += 4) {
        const v = curr[x];
        rgba[di] = v;
        rgba[di + 1] = v;
        rgba[di + 2] = v;
        rgba[di + 3] = v === grayTrns ? 0 : 255;
      }
    } else if (colorType === 4) {
      for (let x = 0, si = 0, di = dstRow; x < width; x++, si += 2, di += 4) {
        const v = curr[si];
        rgba[di] = v;
        rgba[di + 1] = v;
        rgba[di + 2] = v;
        rgba[di + 3] = curr[si + 1];
      }
    } else if (colorType === 3) {
      for (let x = 0, di = dstRow; x < width; x++, di += 4) {
        const idx = curr[x];
        const p = idx * 3;
        if (p + 2 >= plte.length) {
          throw new Error(`PNG palette index ${idx} out of range (palette size ${plte.length / 3})`);
        }
        rgba[di] = plte[p];
        rgba[di + 1] = plte[p + 1];
        rgba[di + 2] = plte[p + 2];
        rgba[di + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }

    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return { width, height, rgba };
}

function resampleToRgb(srcWidth, srcHeight, rgba, targetW, targetH) {
  const out = new Uint8Array(targetW * targetH * 3);
  const xStart = new Int32Array(targetW);
  const xEnd = new Int32Array(targetW);
  const yStart = new Int32Array(targetH);
  const yEnd = new Int32Array(targetH);

  for (let dx = 0; dx < targetW; dx++) {
    const x0 = Math.min(srcWidth - 1, Math.floor((dx * srcWidth) / targetW));
    const x1 = Math.min(srcWidth, Math.max(x0 + 1, Math.floor(((dx + 1) * srcWidth) / targetW)));
    xStart[dx] = x0;
    xEnd[dx] = x1;
  }
  for (let dy = 0; dy < targetH; dy++) {
    const y0 = Math.min(srcHeight - 1, Math.floor((dy * srcHeight) / targetH));
    const y1 = Math.min(srcHeight, Math.max(y0 + 1, Math.floor(((dy + 1) * srcHeight) / targetH)));
    yStart[dy] = y0;
    yEnd[dy] = y1;
  }

  let di = 0;
  for (let dy = 0; dy < targetH; dy++) {
    const sy0 = yStart[dy];
    const sy1 = yEnd[dy];
    const singleY = sy1 - sy0 === 1;

    for (let dx = 0; dx < targetW; dx++) {
      const sx0 = xStart[dx];
      const sx1 = xEnd[dx];

      if (singleY && sx1 - sx0 === 1) {
        const si = (sy0 * srcWidth + sx0) * 4;
        const a = rgba[si + 3];
        if (a === 255) {
          out[di] = rgba[si];
          out[di + 1] = rgba[si + 1];
          out[di + 2] = rgba[si + 2];
        } else if (a === 0) {
          out[di] = 0;
          out[di + 1] = 0;
          out[di + 2] = 0;
        } else {
          out[di] = ((rgba[si] * a + 127) / 255) | 0;
          out[di + 1] = ((rgba[si + 1] * a + 127) / 255) | 0;
          out[di + 2] = ((rgba[si + 2] * a + 127) / 255) | 0;
        }
      } else {
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let count = 0;
        for (let sy = sy0; sy < sy1; sy++) {
          let si = (sy * srcWidth + sx0) * 4;
          for (let sx = sx0; sx < sx1; sx++, si += 4) {
            const a = rgba[si + 3];
            if (a === 255) {
              sumR += rgba[si];
              sumG += rgba[si + 1];
              sumB += rgba[si + 2];
            } else if (a > 0) {
              sumR += ((rgba[si] * a + 127) / 255) | 0;
              sumG += ((rgba[si + 1] * a + 127) / 255) | 0;
              sumB += ((rgba[si + 2] * a + 127) / 255) | 0;
            }
            count++;
          }
        }
        const half = count >>> 1;
        out[di] = ((sumR + half) / count) | 0;
        out[di + 1] = ((sumG + half) / count) | 0;
        out[di + 2] = ((sumB + half) / count) | 0;
      }

      di += 3;
    }
  }

  return out;
}

/**
 * Render a PNG buffer or decoded `{ width, height, rgba }` image to ANSI 24-bit
 * TrueColor half-block (`▀`) text sized to fit within `cols` x `rows`.
 *
 * @param {Buffer|Uint8Array|{ width: number, height: number, rgba: Uint8Array }} pngInput
 * @param {{ cols?: number, rows?: number, preserveAspect?: boolean }} [opts]
 * @returns {{ text: string, renderedCols: number, renderedRows: number }}
 */
export function renderHalfBlock(pngInput, { cols = 80, rows = 24, preserveAspect = true } = {}) {
  const decoded = (Buffer.isBuffer(pngInput) || pngInput instanceof Uint8Array)
    ? decodePng(pngInput)
    : pngInput;

  if (!decoded || !Number.isInteger(decoded.width) || !Number.isInteger(decoded.height)
    || decoded.width <= 0 || decoded.height <= 0
    || !(decoded.rgba instanceof Uint8Array)
    || decoded.rgba.length < decoded.width * decoded.height * 4) {
    throw new TypeError('renderHalfBlock expects a PNG Buffer or decoded { width, height, rgba }');
  }

  const maxCols = Math.max(1, Math.floor(Number.isFinite(cols) && cols > 0 ? cols : 80));
  const maxRows = Math.max(1, Math.floor(Number.isFinite(rows) && rows > 0 ? rows : 24));
  const maxPixelH = maxRows * 2;

  let targetW;
  let targetH;
  if (preserveAspect) {
    const scale = Math.min(maxCols / decoded.width, maxPixelH / decoded.height);
    targetW = Math.max(1, Math.min(maxCols, Math.round(decoded.width * scale)));
    targetH = Math.max(2, Math.min(maxPixelH, Math.round((decoded.height * scale) / 2) * 2));
    if (targetH % 2 !== 0) {
      targetH = Math.max(2, targetH - 1);
    }
  } else {
    targetW = maxCols;
    targetH = maxPixelH;
  }

  const rgb = resampleToRgb(decoded.width, decoded.height, decoded.rgba, targetW, targetH);
  const renderedCols = targetW;
  const renderedRows = targetH / 2;
  const padLeft = maxCols > targetW ? Math.floor((maxCols - targetW) / 2) : 0;
  const padStr = padLeft > 0 ? ' '.repeat(padLeft) : '';

  const lines = new Array(renderedRows);
  const rowStride = targetW * 3;

  for (let row = 0; row < renderedRows; row++) {
    let topIdx = (row * 2) * rowStride;
    let botIdx = topIdx + rowStride;

    let line = padStr;
    let prevR1 = -1;
    let prevG1 = -1;
    let prevB1 = -1;
    let prevR2 = -1;
    let prevG2 = -1;
    let prevB2 = -1;

    for (let x = 0; x < targetW; x++, topIdx += 3, botIdx += 3) {
      const r1 = rgb[topIdx];
      const g1 = rgb[topIdx + 1];
      const b1 = rgb[topIdx + 2];
      const r2 = rgb[botIdx];
      const g2 = rgb[botIdx + 1];
      const b2 = rgb[botIdx + 2];

      const fgChanged = r1 !== prevR1 || g1 !== prevG1 || b1 !== prevB1;
      const bgChanged = r2 !== prevR2 || g2 !== prevG2 || b2 !== prevB2;

      if (fgChanged && bgChanged) {
        line += `\x1b[38;2;${r1};${g1};${b1};48;2;${r2};${g2};${b2}m▀`;
        prevR1 = r1; prevG1 = g1; prevB1 = b1;
        prevR2 = r2; prevG2 = g2; prevB2 = b2;
      } else if (fgChanged) {
        line += `\x1b[38;2;${r1};${g1};${b1}m▀`;
        prevR1 = r1; prevG1 = g1; prevB1 = b1;
      } else if (bgChanged) {
        line += `\x1b[48;2;${r2};${g2};${b2}m▀`;
        prevR2 = r2; prevG2 = g2; prevB2 = b2;
      } else {
        line += '▀';
      }
    }

    lines[row] = `${line}\x1b[0m\x1b[K`;
  }

  return {
    text: lines.join('\n'),
    renderedCols,
    renderedRows,
  };
}

/**
 * Format a raw PNG buffer as chunked Kitty Graphics Protocol escape sequences.
 * Uses image id `i=1` (in-place replacement) and quiet mode `q=2`.
 *
 * @param {Buffer|Uint8Array} pngBuf
 * @param {{ cols?: number, rows?: number }} [opts]
 * @returns {string}
 */
export function renderKittyPng(pngBuf, { cols, rows } = {}) {
  const bytes = toBuffer(pngBuf);
  if (bytes.length === 0) return '';

  const b64 = bytes.toString('base64');
  const params = ['a=T', 'f=100', 'i=1', 'q=2'];
  if (Number.isInteger(cols) && cols > 0) params.push(`c=${cols}`);
  if (Number.isInteger(rows) && rows > 0) params.push(`r=${rows}`);

  if (b64.length <= KITTY_CHUNK_SIZE) {
    return `\x1b_G${params.join(',')},m=0;${b64}\x1b\\`;
  }

  const out = [];
  for (let offset = 0; offset < b64.length; offset += KITTY_CHUNK_SIZE) {
    const chunk = b64.slice(offset, offset + KITTY_CHUNK_SIZE);
    const more = offset + KITTY_CHUNK_SIZE < b64.length ? 1 : 0;
    if (offset === 0) {
      out.push(`\x1b_G${params.join(',')},m=${more};${chunk}\x1b\\`);
    } else {
      out.push(`\x1b_Gm=${more};${chunk}\x1b\\`);
    }
  }
  return out.join('');
}

/**
 * Clear all Kitty Graphics Protocol images on screen.
 */
export function clearKittyGraphics() {
  return '\x1b_Ga=d,d=A,q=2\x1b\\';
}

/**
 * Resolve the terminal rendering protocol.
 * Defaults to `'ansi'` (universal, zero scrollback/mux artifacts) unless an explicit
 * `'ansi'` or `'kitty'` override is passed or configured via `SB_WATCH_PROTO`.
 *
 * @param {NodeJS.ProcessEnv|string} [env=process.env]
 * @param {string} [override]
 * @returns {'ansi'|'kitty'}
 */
export function detectTerminalProtocol(env = process.env, override) {
  let explicit = override;
  let envObj = env;
  if (typeof env === 'string') {
    explicit = env;
    envObj = process.env;
  }

  const candidate = (typeof explicit === 'string' && explicit.trim())
    ? explicit.trim().toLowerCase()
    : (typeof envObj?.SB_WATCH_PROTO === 'string' && envObj.SB_WATCH_PROTO.trim()
      ? envObj.SB_WATCH_PROTO.trim().toLowerCase()
      : 'ansi');

  if (candidate === 'ansi' || candidate === 'auto') return 'ansi';
  if (candidate === 'kitty') return 'kitty';
  throw new Error(`Unsupported watch protocol "${candidate}". Expected "ansi" or "kitty".`);
}
