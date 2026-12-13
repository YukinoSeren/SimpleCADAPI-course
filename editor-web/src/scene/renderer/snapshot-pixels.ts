/** Convert RGBA8 render-target pixels to the top-first, tightly packed order used by Canvas2D. */
export function snapshotPixels(
  pixels: Uint8Array, width: number, height: number, backend: 'WebGPU' | 'WebGL2',
): Uint8ClampedArray<ArrayBuffer> {
  const rowBytes = width * 4;
  // WebGPU copies on 256-byte row boundaries. Its final row may omit trailing padding.
  const stride = backend === 'WebGPU' ? Math.ceil(rowBytes / 256) * 256 : rowBytes;
  if (pixels.length < (height - 1) * stride + rowBytes) throw new Error('Incomplete snapshot readback');
  const rgba = new Uint8ClampedArray(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const from = (backend === 'WebGL2' ? height - y - 1 : y) * stride;
    rgba.set(pixels.subarray(from, from + rowBytes), y * rowBytes);
  }
  return rgba;
}
