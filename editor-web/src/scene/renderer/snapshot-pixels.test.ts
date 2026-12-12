import { describe, expect, it } from 'vitest';

import { snapshotPixels } from './snapshot-pixels';

const top = [255, 20, 0, 255, 64, 0, 0, 255];
const bottom = [0, 128, 255, 255, 0, 0, 60, 255];

describe('snapshotPixels', () => {
  it('skips WebGPU row padding, including when the final row has no padding', () => {
    const padded = new Uint8Array(256 + top.length);
    padded.fill(11);
    padded.set(top, 0);
    padded.set(bottom, 256);
    expect(Array.from(snapshotPixels(padded, 2, 2, 'WebGPU'))).toEqual([...top, ...bottom]);
  });

  it('reverses the bottom-first WebGL framebuffer rows', () => {
    const bottomFirst = new Uint8Array([...bottom, ...top]);
    expect(Array.from(snapshotPixels(bottomFirst, 2, 2, 'WebGL2'))).toEqual([...top, ...bottom]);
  });

  it('rejects an incomplete transfer instead of encoding transparent pixels', () => {
    expect(() => snapshotPixels(new Uint8Array(255), 2, 2, 'WebGPU')).toThrow(/incomplete/i);
  });
});
