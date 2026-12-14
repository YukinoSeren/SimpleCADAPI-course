import * as THREE from 'three';
import { describe, expect, it } from 'vitest';

import { CAD_TO_GLTF, GLTF_TO_CAD, placementMatrix } from '../cad-three';
import { DisplayMatrices } from './display-matrices';

/** A package-like tree under a model root turned +90 degrees about X (as BRepRenderer builds it):
 * `node/asm` turned +90 degrees about CAD Z, its leaf `node/asm/pin` at (10, 0, 0) mm, and a top-level `node/base`. */
function scene() {
  const root = new THREE.Group();
  root.rotation.x = Math.PI / 2;
  const nodes = new Map<string, THREE.Group>();
  const add = (id: string, parent: THREE.Object3D, origin: [number, number, number], turned: boolean) => {
    const object = new THREE.Group();
    object.matrixAutoUpdate = false;
    object.matrix.copy(placementMatrix({ origin, x_axis: turned ? [0, 1, 0] : [1, 0, 0], y_axis: turned ? [-1, 0, 0] : [0, 1, 0], z_axis: [0, 0, 1] }));
    object.userData.nodeId = id;
    parent.add(object);
    nodes.set(id, object);
    return object;
  };
  const asm = add('node/asm', root, [0, 0, 0], true);
  // a non-node group between a node and its child (the instance group a part hangs under) is skipped
  const holder = new THREE.Group();
  asm.add(holder);
  add('node/asm/pin', holder, [10, 0, 0], false);
  add('node/base', root, [0, 0, -5], false);
  root.updateMatrixWorld(true);
  const store = new DisplayMatrices();
  store.capture(nodes, root);
  return { root, nodes, store };
}

/** D = T(F d) A for an offset d in root CAD axes (mm). */
function exploded(assembled: THREE.Matrix4, d: [number, number, number]): THREE.Matrix4 {
  const shift = new THREE.Vector3(...d).applyMatrix4(CAD_TO_GLTF);
  return new THREE.Matrix4().makeTranslation(shift.x, shift.y, shift.z).multiply(assembled);
}

/** A part-local CAD point (mm) through a modelRoot-local matrix and the root, back in world CAD mm. */
function worldMm(root: THREE.Object3D, matrix: THREE.Matrix4, local: [number, number, number]): number[] {
  const p = new THREE.Vector3(...local).applyMatrix4(CAD_TO_GLTF).applyMatrix4(matrix).applyMatrix4(root.matrixWorld).multiplyScalar(1000);
  return [p.x, p.y, p.z].map((v) => Math.round(v * 1e9) / 1e9 + 0);
}

describe('DisplayMatrices', () => {
  it('captures the assembled matrix of a nested node as the product of its placements', () => {
    const { store, nodes } = scene();
    const expected = nodes.get('node/asm')!.matrix.clone().multiply(nodes.get('node/asm/pin')!.matrix);
    expect(store.assembled('node/asm/pin')!.elements).toEqual(expected.elements);
    expect(store.display('node/asm/pin')!.elements).toEqual(expected.elements);
    expect(store.displaced.size).toBe(0);
  });

  it('applies the offset in root axes on the left under a turned parent (design 3.4 worked case)', () => {
    const { store, root, nodes } = scene();
    const pin = 'node/asm/pin';
    const assembled = store.assembled(pin)!;
    // the pin's (2, 20, 30) mm: assembled at (-20, 12, 30) mm under the turned parent
    expect(worldMm(root, assembled, [2, 20, 30])).toEqual([-20, 12, 30]);
    const update = store.set(new Map([[pin, exploded(assembled, [0, 7, 11])]]))!;
    expect(update.event.nodeIds).toEqual([pin]);
    expect(update.displacementChanged).toEqual([pin]);
    // displayed 7 mm along root +Y and 11 mm along root +Z, not turned by the parent
    expect(worldMm(root, store.display(pin)!, [2, 20, 30])).toEqual([-20, 19, 41]);
    // the object in the scene graph agrees (its world matrix was refreshed before the update returned)
    const local = new THREE.Vector3(2, 20, 30).applyMatrix4(CAD_TO_GLTF);
    const drawn = local.applyMatrix4(nodes.get(pin)!.matrixWorld).multiplyScalar(1000);
    expect([drawn.x, drawn.y, drawn.z].map((v) => +v.toFixed(9))).toEqual([-20, 19, 41]);
    // the assembled pose stays what the assembly says
    expect(store.assembled(pin)!.elements).toEqual(assembled.elements);
    expect(store.display('node/asm')!.elements).toEqual(store.assembled('node/asm')!.elements);
    // the local CAD point comes back through the display matrix
    const back = new THREE.Vector3(-20, 19, 41).divideScalar(1000).applyMatrix4(root.matrixWorld.clone().multiply(store.display(pin)!).invert()).applyMatrix4(GLTF_TO_CAD);
    expect([back.x, back.y, back.z].map((v) => +v.toFixed(9))).toEqual([2, 20, 30]);
  });

  it('moves the children of a displaced parent with it and reports them', () => {
    const { store } = scene();
    const asm = 'node/asm';
    const update = store.set(new Map([[asm, exploded(store.assembled(asm)!, [0, 0, 40])]]))!;
    expect(update.event.nodeIds).toEqual([asm, 'node/asm/pin']);
    expect([...store.displaced].sort()).toEqual([asm, 'node/asm/pin']);
    const expected = exploded(store.assembled('node/asm/pin')!, [0, 0, 40]);
    store.display('node/asm/pin')!.elements.forEach((v, i) => expect(v).toBeCloseTo(expected.elements[i], 15));
  });

  it('keeps a placed child where it was placed when its parent moves afterwards', () => {
    const { store, root } = scene();
    const pin = 'node/asm/pin';
    const pinned = exploded(store.assembled(pin)!, [5, 0, 0]);
    store.set(new Map([[pin, pinned]]));
    const update = store.set(new Map([['node/asm', exploded(store.assembled('node/asm')!, [0, 0, 40])]]))!;
    expect(update.event.nodeIds).toEqual(['node/asm']); // the pin did not move
    expect(store.display(pin)!.elements).toEqual(pinned.elements);
    expect(worldMm(root, store.display(pin)!, [0, 0, 0])).toEqual([5, 10, 0]);
  });

  it('returns the same bits after many steps and back, and stops placing a node set to its inherited pose', () => {
    const { store, nodes } = scene();
    const pin = 'node/asm/pin';
    const assembled = store.assembled(pin)!;
    const local = nodes.get(pin)!.matrix.clone();
    for (let step = 1; step <= 100; step++) store.set(new Map([[pin, exploded(assembled, [Math.sin(step), 1 / step, step * 0.3])]]));
    const update = store.set(new Map([[pin, exploded(assembled, [0, 0, 0])]]))!;
    expect(update.displacementChanged).toEqual([pin]);
    expect(store.display(pin)!.elements).toEqual(assembled.elements);
    expect(nodes.get(pin)!.matrix.elements).toEqual(local.elements); // its own placement again, not a recomputed one
    expect(store.displaced.size).toBe(0);
  });

  it('reports nothing for a change that moves nothing, and a reset as a full reset', () => {
    const { store } = scene();
    const revision = store.poseRevision;
    expect(store.set(new Map([['node/base', store.assembled('node/base')!]]))).toBeNull();
    expect(store.reset()).toBeNull();
    expect(store.poseRevision).toBe(revision);
    store.set(new Map([['node/base', exploded(store.assembled('node/base')!, [1, 2, 3])]]));
    const reset = store.reset()!;
    expect(reset.event).toEqual({ nodeIds: [], poseRevision: revision + 2 });
    expect(reset.displacementChanged).toEqual(['node/base']);
    expect(store.display('node/base')!.elements).toEqual(store.assembled('node/base')!.elements);
  });

  it('refuses unknown nodes and matrices that are not finite invertible affine poses, all or nothing', () => {
    const { store } = scene();
    const good = exploded(store.assembled('node/base')!, [1, 0, 0]);
    const bad = (edit: (e: number[]) => void) => {
      const m = good.clone();
      edit(m.elements);
      return m;
    };
    expect(() => store.set(new Map([['node/base', good], ['node/none', good]]))).toThrow(/node\/none/);
    for (const matrix of [
      bad((e) => { e[13] = Number.POSITIVE_INFINITY; }),
      bad((e) => { e[3] = 0.5; }), // projective bottom row
      new THREE.Matrix4().makeScale(1, 0, 1), // singular
    ]) expect(() => store.set(new Map([['node/asm', good], ['node/base', matrix]]))).toThrow(/node\/base/);
    expect(store.display('node/base')!.elements).toEqual(store.assembled('node/base')!.elements);
    expect(store.display('node/asm')!.elements).toEqual(store.assembled('node/asm')!.elements);
    expect(store.displaced.size).toBe(0);
  });

  it('copies matrices in and out', () => {
    const { store } = scene();
    const given = exploded(store.assembled('node/base')!, [1, 0, 0]);
    store.set(new Map([['node/base', given]]));
    given.elements[12] = 99;
    const read = store.display('node/base')!;
    expect(read.elements[12]).not.toBe(99);
    read.elements[12] = 42;
    expect(store.display('node/base')!.elements[12]).not.toBe(42);
  });
});
