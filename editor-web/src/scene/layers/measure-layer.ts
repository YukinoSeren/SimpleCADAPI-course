import { Matrix4, Vector2, Vector3 } from 'three';
import type { MeasurementReading } from '../../lib/inspection-contracts';
import { CAD_TO_GLTF } from '../cad-three';
import { frameWorldToClientCss, type PresentedFrame } from '../presented-frame';
import type { SceneView } from '../scene-view';

type Reading = Extract<MeasurementReading, { status: 'ready' }>;
type Notice = 'clipped' | 'assembly' | null;
type Dimension = { reading: Reading; label: string; bindingId: string; scene: number };

/** Project only the selected kernel result. All lengths and angles in the label come from /api/measure. */
export class MeasureLayer {
  private current: Dimension | null = null;
  private graphic: SVGSVGElement | null = null;
  private notice: Notice = null;
  private readonly unsubscribe: () => void;

  constructor(private readonly view: SceneView, private readonly notify: (notice: Notice) => void) {
    this.unsubscribe = view.engine.onFramePresented(frame => this.present(frame));
  }

  show(reading: Reading, label: string): void {
    const { currentBindingId: bindingId, sceneGeneration: scene } = this.view.engine;
    if (!bindingId) return this.clear();
    if (this.current?.reading === reading && this.current.label === label &&
        this.current.bindingId === bindingId && this.current.scene === scene) return;
    this.removeGraphic(null);
    this.current = { reading, label, bindingId, scene };
    // Use the next submitted frame, so a new clip or pose is never mixed with an older projection.
    this.view.engine.requestFrame();
  }

  clear(): void {
    this.current = null;
    this.removeGraphic(null);
  }

  dispose(): void {
    this.unsubscribe();
    this.clear();
  }

  private removeGraphic(notice: Notice): void {
    this.graphic?.remove();
    this.graphic = null;
    if (this.notice !== notice) {
      this.notice = notice;
      this.notify(notice);
    }
  }

  private present(frame: PresentedFrame): void {
    if (!this.current) return;
    const { reading, label, bindingId, scene } = this.current;
    const { engine } = this.view;
    if (engine.currentBindingId !== bindingId || engine.sceneGeneration !== scene) return this.clear();
    if (frame.binding?.bindingId !== bindingId || frame.sceneGeneration !== scene) return this.removeGraphic(null);

    const root = new Matrix4().fromArray(frame.root);
    const points: Vector2[] = [];
    let firstChange: Matrix4 | undefined;
    for (const anchor of reading.anchors) {
      const id = this.view.nodeIdForOccurrence(anchor.occurrence_key);
      if (!id) return this.removeGraphic(null);
      const pose = frame.poses.get(id);
      if (!pose) return this.removeGraphic(null);
      // The server supplies assembly CAD mm, not part-local mm. Apply only D B^-1 after F, then R.
      const assembled = new Matrix4().fromArray(pose.assembled);
      const display = new Matrix4().fromArray(pose.display);
      const change = display.equals(assembled) ? new Matrix4() : display.multiply(assembled.invert());
      firstChange ??= change;
      if (change.elements.some((value, i) => Math.abs(value - firstChange!.elements[i]) > 1e-10)) {
        return this.removeGraphic('assembly');
      }
      const world = new Vector3(...anchor.assembled_cad_point_mm)
        .applyMatrix4(CAD_TO_GLTF).applyMatrix4(change).applyMatrix4(root);
      if (!this.view.keepsPoint(id, world)) return this.removeGraphic('clipped');
      const css = frameWorldToClientCss(frame, world);
      if (!css) return this.removeGraphic(null);
      const [x, y] = frame.viewport.originCss;
      points.push(new Vector2(css[0] - x, css[1] - y));
    }

    this.removeGraphic(null);
    const canvas = engine.domElement;
    const { widthCss, heightCss } = frame.viewport;
    if (!points.length || !widthCss || !heightCss) return;
    this.graphic = drawDimension(canvas.ownerDocument, widthCss, heightCss, reading.id, points, label);
    canvas.parentElement?.append(this.graphic);
  }
}

const xy = (p: Vector2) => `${p.x} ${p.y}`;

/** M-01 gives two unit rays as [origin, tip, origin, tip]. Make their directions legible at any zoom.
 *  A ray along the camera axis can collapse to a point; keep the other ray and the exact numeric label. */
function anglePath([a, b, c, d]: Vector2[]): string {
  const u = b.clone().sub(a).normalize();
  const v = d.clone().sub(c).normalize();
  const tip = (direction: Vector2, length: number) => xy(a.clone().addScaledVector(direction, length));
  let path = `M ${tip(u, 42)} L ${xy(a)} ${tip(v, 42)}`;
  if (u.lengthSq() && v.lengthSq() && u.distanceToSquared(v) > 1e-10) {
    path += ` M ${tip(u, 25)} A 25 25 0 0 ${u.cross(v) > 0 ? 1 : 0} ${tip(v, 25)}`;
  }
  return path;
}

function dimensionPath(id: string, [a, b]: Vector2[]): string {
  const direction = b.clone().sub(a).normalize();
  const normal = new Vector2(-direction.y, direction.x);
  const tick = (p: Vector2) => {
    const length = id === 'parallel_plane_distance' ? 18 : 6;
    return `M ${xy(p.clone().addScaledVector(normal, -length))} L ${xy(p.clone().addScaledVector(normal, length))}`;
  };
  return `M ${xy(a)} L ${xy(b)} ${tick(a)} ${tick(b)}`;
}

/** Single, pointer-transparent SVG over the canvas. Coordinates and stroke sizes stay in CSS pixels. */
function drawDimension(doc: Document, width: number, height: number, id: string, points: Vector2[], label: string) {
  function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, number | string>) {
    const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  }
  const layer = svg('svg', {
    'data-measure-layer': id, 'pointer-events': 'none', 'aria-hidden': 'true',
    style: 'position:absolute;inset:0;width:100%;height:100%;overflow:hidden;user-select:none',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none',
  });
  const ink = '#10253a';
  const accent = '#76edfa';
  const [a, b, centre] = points;
  const angle = id === 'line_angle' || id === 'plane_angle';
  const span = !angle && b && a.distanceTo(b) > 0.5;
  const anchor = span ? a.clone().lerp(b, 0.5) : a;
  const marks = span ? [a, b] : [a];
  if (id === 'circle_diameter' && centre && span) marks.push(centre);
  const geometry = angle && points.length === 4 ? anglePath(points) : span ? dimensionPath(id, points) : '';

  const labelWidth = 18 + [...label].reduce((w, ch) => w + (ch.charCodeAt(0) > 255 ? 13 : 8), 0);
  const margin = labelWidth / 2 + 6;
  const x = Math.max(margin, Math.min(width - margin, anchor.x + (anchor.x < width / 2 ? 54 : -54)));
  const y = Math.max(20, Math.min(height - 20, anchor.y + (anchor.y > 70 ? -48 : 48)));
  const d = `${geometry} M ${xy(anchor)} L ${x} ${y}`;
  layer.append(
    svg('path', { d, stroke: ink, 'stroke-width': 3.6 }),
    svg('path', { d, stroke: accent, 'stroke-width': 1.8 }),
  );
  for (const point of marks) {
    layer.append(svg('circle', { cx: point.x, cy: point.y, r: 3.6, fill: accent, stroke: ink, 'stroke-width': 1.5 }));
  }
  const text = svg('text', {
    x, y: y + 4.5, fill: '#fff', 'font-family': 'system-ui,sans-serif', 'font-size': 13,
    'font-weight': 600, 'text-anchor': 'middle',
  });
  text.textContent = label;
  layer.append(svg('rect', { x: x - labelWidth / 2, y: y - 13, width: labelWidth, height: 26, rx: 5, fill: ink, stroke: accent }), text);
  return layer;
}
