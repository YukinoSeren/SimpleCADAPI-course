import { t } from '../../i18n';
import { annotationArrowPoints, type AnnotationSnapshot } from '../annotation-layer';
import type { FrameViewport } from '../presented-frame';

function scale(viewport: FrameViewport): [number, number] {
  const { widthCss, heightCss, drawingBuffer: [width, height] } = viewport;
  if (![widthCss, heightCss, width, height].every(value => Number.isFinite(value) && value > 0)) {
    throw new Error(t('Invalid viewport size. Please retry.'));
  }
  return [width / widthCss, height / heightCss];
}

/** Use the actual buffer ratios, including fractional CSS sizes and a capped device ratio. */
export function clientToPng(viewport: FrameViewport, client: readonly [number, number]): [number, number] {
  const [sx, sy] = scale(viewport);
  return [(client[0] - viewport.originCss[0]) * sx, (client[1] - viewport.originCss[1]) * sy];
}

/** IA-04 already chose visibility, offsets and lines. Match the SVG-then-HTML paint order. */
export function composeAnnotations(canvas: HTMLCanvasElement, viewport: FrameViewport, snapshot: AnnotationSnapshot) {
  if (canvas.width !== viewport.drawingBuffer[0] || canvas.height !== viewport.drawingBuffer[1]) {
    throw new Error(t('The image size no longer matches the frame. Please retry.'));
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(t('Could not compose annotations. Please retry.'));
  const { style, visible } = snapshot;
  ctx.save();
  try {
    // Coordinates are local: the viewport origin has already been subtracted by IA-04.
    ctx.scale(...scale(viewport));
    ctx.beginPath();
    ctx.rect(0, 0, viewport.widthCss, viewport.heightCss);
    ctx.clip();
    ctx.strokeStyle = ctx.fillStyle = style.color;
    ctx.lineWidth = style.lineWidthPx;
    for (const item of visible) {
      const { line, head } = annotationArrowPoints(item, style);
      ctx.beginPath();
      ctx.moveTo(line[0], line[1]);
      ctx.lineTo(line[2], line[3]);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(head[0], head[1]);
      ctx.lineTo(head[2], head[3]);
      ctx.lineTo(head[4], head[5]);
      ctx.closePath();
      ctx.fill();
    }
    for (const { labelCss: [x, y], labelBox: box } of visible) {
      const { widthPx: w, heightPx: h, borderPx: b, lineHeightPx: lineHeight } = box;
      ctx.save();
      try {
        ctx.translate(x - w / 2, y - h / 2);
        ctx.beginPath();
        ctx.roundRect(b / 2, b / 2, w - b, h - b, Math.max(0, style.borderRadiusPx - b / 2));
        ctx.fillStyle = style.backgroundColor;
        ctx.fill();
        ctx.lineWidth = b;
        ctx.strokeStyle = style.borderColor;
        ctx.stroke();
        ctx.beginPath();
        ctx.rect(b, b, w - 2 * b, h - 2 * b);
        ctx.clip();
        ctx.fillStyle = style.textColor;
        ctx.font = `${box.fontSizePx}px ${box.fontFamily}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        const metrics = ctx.measureText('M');
        const baseline = (lineHeight + metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent) / 2;
        for (const [i, text] of box.lines.entries()) {
          ctx.fillText(text, b + box.paddingXPx, b + box.paddingYPx + i * lineHeight + baseline);
        }
      } finally {
        ctx.restore();
      }
    }
  } finally {
    ctx.restore();
  }
}
