import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';

import type { MeasurementReading } from '../../lib/inspection-contracts';
import type { PresentedFrame } from '../presented-frame';
import type { SceneView } from '../scene-view';
import { MeasureLayer } from './measure-layer';

// Vitest runs without a browser. Record the actual SVG attributes and attachment lifecycle.
class ElementStub {
  children: ElementStub[] = [];
  parent: ElementStub | null = null;
  attrs: Record<string, string> = {};
  textContent = '';
  constructor(readonly tag: string) {}
  setAttribute(key: string, value: string) { this.attrs[key] = value; }
  append(...elements: ElementStub[]) {
    for (const element of elements) {
      element.remove();
      element.parent = this;
      this.children.push(element);
    }
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
}

const anchor = (x: number, z = 0, key = 'left') => ({
  occurrence_key: key, assembled_cad_point_mm: [x, 0, z] as const,
});
const origin = anchor(0);
const pair = [origin, anchor(30, 0, 'right')];
function reading(id: string, anchors = pair): Extract<MeasurementReading, { status: 'ready' }> {
  return { id, status: 'ready', unit: id.endsWith('angle') ? 'deg' : 'mm', value: 30, anchors };
}

function setup() {
  const host = new ElementStub('host');
  const listeners = new Set<(frame: PresentedFrame) => void>();
  const engine = {
    domElement: { parentElement: host, ownerDocument: { createElementNS: (_: string, tag: string) => new ElementStub(tag) } },
    currentBindingId: 'A',
    sceneGeneration: 1,
    requestFrame: vi.fn(),
    onFramePresented: (fn: (frame: PresentedFrame) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const notify = vi.fn();
  const keepsPoint = vi.fn((_id: string, _point: THREE.Vector3) => true);
  const view = { engine, keepsPoint, nodeIdForOccurrence: (key: string) => 'node/' + key };
  const layer = new MeasureLayer(view as unknown as SceneView, notify);
  let frameId = 0;
  function present(left = 0, right = 0, angle = 0, bindingId = 'A') {
    const pose = (x: number, moved: number) => {
      const assembled = new THREE.Matrix4().makeRotationY(Math.PI / 2).setPosition(x, 0, 0);
      const display = new THREE.Matrix4().makeTranslation(moved, 0, 0).multiply(assembled);
      return { assembled: assembled.elements, display: display.elements };
    };
    const frame = {
      frameId: ++frameId, sceneGeneration: 1, binding: { bindingId }, root: new THREE.Matrix4().elements,
      poses: new Map([['node/left', pose(0, left)], ['node/right', pose(0.03, right)]]),
      camera: {
        viewMatrix: new THREE.Matrix4().makeRotationZ(angle).elements,
        projectionMatrix: new THREE.Matrix4().makeScale(10, 10, 1).elements,
        clipDepth: 'zero-to-one',
      },
      viewport: { originCss: [20, 40], widthCss: 1000, heightCss: 400, pixelRatio: 2 },
    } as unknown as PresentedFrame;
    for (const fn of listeners) fn(frame);
  }
  const parts = (tag: string) => host.children[0]?.children.filter(node => node.tag === tag) ?? [];
  return { host, layer, present, parts, notify, engine, keepsPoint, listeners };
}

describe('M-04 dimensions on a presented frame', () => {
  it('projects assembly anchors exactly once, in canvas CSS pixels, and follows camera changes', () => {
    const { host, layer, present, parts, engine, keepsPoint } = setup();
    layer.show(reading('vertex_distance'), '30.00 mm');
    expect(engine.requestFrame).toHaveBeenCalled();
    expect(host.children).toHaveLength(0);
    present();
    expect(host.children[0].attrs['pointer-events']).toBe('none');
    expect(parts('circle').map(node => +node.attrs.cx)).toEqual([500, 650]);
    expect(keepsPoint).toHaveBeenCalledWith('node/right', new THREE.Vector3(0.03, 0, 0));
    present(0, 0, Math.PI / 2);
    expect(parts('circle').map(node => +node.attrs.cy)).toEqual([200, 140]);
    expect(parts('text')[0].textContent).toEqual('30.00 mm');
  });

  it('hides only during relative movement and restores after reset or a common displacement', () => {
    const { layer, present, parts, notify, host } = setup();
    layer.show(reading('vertex_distance'), '30 mm');
    present(0, 0.05);
    expect(host.children).toHaveLength(0);
    expect(notify).toHaveBeenLastCalledWith('assembly');
    present(0.02, 0.02);
    expect(parts('circle').map(node => +node.attrs.cx)).toEqual([600, 750]);
    expect(notify).toHaveBeenLastCalledWith(null);
    present();
    expect(parts('circle').map(node => +node.attrs.cx)).toEqual([500, 650]);
  });

  it('applies keepsPoint to the displayed midpoint of a partially retained edge and recovers on unclip', () => {
    const { layer, present, parts, notify, keepsPoint, host } = setup();
    layer.show(reading('edge_length', [anchor(5)]), '10 mm');
    keepsPoint.mockImplementation((_, world) => world.x >= 0.006);
    present();
    expect(host.children).toHaveLength(0);
    expect(notify).toHaveBeenLastCalledWith('clipped');
    keepsPoint.mockReturnValue(true);
    present();
    expect(+parts('circle')[0].attrs.cx).toBe(525);
    expect(notify).toHaveBeenLastCalledWith(null);
  });

  it('switches diameter, radius, centre distance, plane gap and contact without accumulating graphics', () => {
    const { host, layer, parts, present } = setup();
    for (const [id, anchors, count] of [
      ['circle_diameter', [anchor(-5), anchor(5), origin], 3],
      ['circle_radius', [origin, anchor(5)], 2],
      ['circle_center_distance', pair, 2],
      ['parallel_plane_distance', pair, 2],
      ['minimum_distance', [origin, origin], 1],
    ] as const) {
      layer.show(reading(id, [...anchors]), id);
      present();
      expect(parts('circle')).toHaveLength(count);
      expect(parts('text')[0].textContent).toBe(id);
      expect(host.children).toHaveLength(1);
    }
  });

  it.each(['line_angle', 'plane_angle'])('marks %s directions, including parallel directions', id => {
    const { layer, parts, present } = setup();
    layer.show(reading(id, [origin, anchor(1), origin, anchor(0, 1)]), '90°');
    present();
    expect(parts('path').some(node => node.attrs.d.includes('A'))).toBe(true);
    layer.show(reading(id, [origin, anchor(1), origin, anchor(1)]), '0°');
    present();
    expect(parts('text')[0].textContent).toBe('0°');
    expect(parts('path').every(node => !/NaN|Infinity/.test(node.attrs.d))).toBe(true);
  });

  it('clears synchronously and ignores stale bindings, scene replacements and disposed callbacks', () => {
    const { host, layer, engine, present, listeners } = setup();
    layer.show(reading('vertex_distance'), '30 mm');
    present();
    layer.clear();
    expect(host.children).toHaveLength(0);
    present();
    expect(host.children).toHaveLength(0);
    layer.show(reading('vertex_distance'), '30 mm');
    engine.currentBindingId = 'B';
    present(0, 0, 0, 'B');
    expect(host.children).toHaveLength(0);
    engine.currentBindingId = 'A';
    engine.sceneGeneration++;
    present();
    expect(host.children).toHaveLength(0);
    layer.dispose();
    expect(listeners.size).toBe(0);
  });
});
