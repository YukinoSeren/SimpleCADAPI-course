import { describe, expect, it, vi } from 'vitest';
import { ANNOTATION_STYLE, layoutAnnotationLabel, type AnnotationSnapshot } from '../annotation-layer';
import { clientToPng, composeAnnotations } from './compose';

const viewport = {
  originCss: [120, 80], widthCss: 800, heightCss: 600, pixelRatio: 2, drawingBuffer: [1600, 1200],
} as const;

describe('course PNG coordinates', () => {
  it('maps page points with a nonzero origin and an actual device buffer', () => {
    expect(clientToPng(viewport, [520, 380])).toEqual([800, 600]);
    expect(clientToPng(viewport, [320, 230])).toEqual([400, 300]);
    expect(clientToPng({ ...viewport, drawingBuffer: [800, 600], pixelRatio: 1 }, [320, 230])).toEqual([200, 150]);
    expect(clientToPng({ ...viewport, drawingBuffer: [1001, 749] }, [520, 380])).toEqual([500.5, 374.5]);
    expect(() => clientToPng({ ...viewport, widthCss: 0 }, [0, 0])).toThrow();
  });

  it('clips the viewport, draws each arrow once, then paints the frozen lines in order', () => {
    const ctx = {
      save: vi.fn(), restore: vi.fn(), scale: vi.fn(), rect: vi.fn(), roundRect: vi.fn(),
      clip: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(),
      fill: vi.fn(), stroke: vi.fn(), translate: vi.fn(), fillText: vi.fn(),
      measureText: () => ({ fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 3 }),
    };
    const canvas = { getContext: () => ctx, width: 1600, height: 1200 } as unknown as HTMLCanvasElement;
    const first = layoutAnnotationLabel('左孔\n\n' + '公差复核'.repeat(18));
    const second = layoutAnnotationLabel('右孔');
    const snapshot = {
      style: ANNOTATION_STYLE, hidden: [{ id: 'hidden', reason: 'clipped' }],
      visible: [
        { anchorCss: [-1, 122], labelCss: [85, 80], labelBox: first },
        { anchorCss: [795, 598], labelCss: [751, 555], labelBox: second },
      ],
    } as unknown as AnnotationSnapshot;
    composeAnnotations(canvas, viewport, snapshot);
    expect(first.lines.length).toBeGreaterThan(3);
    expect(ctx.scale).toHaveBeenCalledWith(2, 2);
    expect(ctx.rect).toHaveBeenNthCalledWith(1, 0, 0, 800, 600);
    expect(ctx.moveTo.mock.calls).toEqual([[85, 80], [-1, 122], [751, 555], [795, 598]]);
    expect(ctx.fillText.mock.calls.map(call => call[0])).toEqual([...first.lines, '右孔']);
    expect(ctx.moveTo.mock.invocationCallOrder[3]).toBeLessThan(ctx.fillText.mock.invocationCallOrder[0]);
    expect(ctx.fill).toHaveBeenCalledTimes(4);
    expect(ctx.stroke).toHaveBeenCalledTimes(4);
    expect(ctx.save.mock.calls.length).toBe(ctx.restore.mock.calls.length);
    canvas.width--;
    expect(() => composeAnnotations(canvas, viewport, snapshot)).toThrow(/image size no longer matches/);
  });
});
