// Pixel comparison for visual testing (pixelmatch over PNGs of possibly different sizes).
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

export interface DiffResult {
  mismatchPct: number;
  diffPixels: number;
  diffPng: Buffer;
  width: number;
  height: number;
}

function padTo(img: PNG, width: number, height: number): Buffer {
  if (img.width === width && img.height === height) return img.data as unknown as Buffer;
  const out = Buffer.alloc(width * height * 4, 0);
  for (let y = 0; y < Math.min(img.height, height); y++) {
    const src = y * img.width * 4;
    (img.data as unknown as Buffer).copy(out, y * width * 4, src, src + Math.min(img.width, width) * 4);
  }
  return out;
}

export function pngSize(buf: Buffer): { width: number; height: number } {
  // PNG IHDR: width/height at bytes 16..24
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * Compares two PNGs. Areas outside the overlap (size differences) count as mismatching pixels.
 * `threshold` is pixelmatch's per-pixel colour sensitivity (0..1).
 */
export function diffPng(a: Buffer, b: Buffer, threshold = 0.1): DiffResult {
  const ia = PNG.sync.read(a);
  const ib = PNG.sync.read(b);
  const width = Math.max(ia.width, ib.width);
  const height = Math.max(ia.height, ib.height);
  const da = padTo(ia, width, height);
  const dbuf = padTo(ib, width, height);
  const out = new PNG({ width, height });
  const diffPixels = pixelmatch(da, dbuf, out.data, width, height, { threshold, includeAA: false, alpha: 0.3 });
  return {
    mismatchPct: Math.round((diffPixels / (width * height)) * 100 * 1000) / 1000,
    diffPixels,
    diffPng: PNG.sync.write(out),
    width,
    height,
  };
}
