// The two poses of every node on screen (E-03): where the assembly puts it, and where it is displayed.
//
// Both are matrices in modelRoot-local glTF metres (see lib/inspection-contracts.ts).  The assembled matrix A is fixed
// when a scene loads: the product of the node's placement and its parent nodes' placements.  The display matrix D is A
// with display-only changes, e.g. an explode step's D = T(F d) A (scene/explode-pose.ts, E-01).  A node keeps D until told
// otherwise; a node nobody placed follows its parent, as the scene graph already does.
//
// The store writes each node object's local matrix (object.matrix = D(parent)^-1 D) and its world matrix, and reports
// which nodes moved.  It never builds a matrix from the previous frame: D is copied as given, so stepping back to an
// earlier pose returns the same bits.

import * as THREE from 'three';
import type { DisplayMatrixChangeEvent } from '../../lib/inspection-contracts';

type NodeEntry = {
  object: THREE.Object3D;
  parent: string | null;
  children: string[];
  /** Tree order: a parent comes before its children. */
  order: number;
  /** The node's placement under its parent (object.matrix when it loaded). */
  local: THREE.Matrix4;
  assembled: THREE.Matrix4;
  display: THREE.Matrix4;
  /** The display matrix someone set; absent: the node follows its parent. */
  placed: THREE.Matrix4 | null;
};

/** One node's two poses at one moment, as plain column-major numbers (`Matrix4.fromArray` reads them back). */
export type FrozenNodePose = {
  readonly assembled: readonly number[];
  readonly display: readonly number[];
};

/** The poses of every node on screen at one pose revision.  Never changes: a later pose gets a new table. */
export type FrozenPoseTable = ReadonlyMap<string, FrozenNodePose>;

const freezeElements = (matrix: THREE.Matrix4): readonly number[] => Object.freeze([...matrix.elements]);
const sameElements = (frozen: readonly number[], matrix: THREE.Matrix4): boolean =>
  matrix.elements.every((value, index) => Object.is(value, frozen[index]));

/** A map nobody can change through its own methods (a frame hands it to other modules). */
class FrozenMap<K, V> extends Map<K, V> {
  private sealed = false;
  constructor(entries: Iterable<readonly [K, V]>) {
    super(entries);
    this.sealed = true;
  }
  override set(key: K, value: V): this {
    if (this.sealed) throw new TypeError('a frozen pose table cannot change');
    return super.set(key, value);
  }
  override delete(): boolean {
    throw new TypeError('a frozen pose table cannot change');
  }
  override clear(): void {
    throw new TypeError('a frozen pose table cannot change');
  }
}

/** The result of one change: the event to hand to listeners, and whether a node left or reached its assembled pose. */
export type DisplayMatrixUpdate = {
  event: DisplayMatrixChangeEvent;
  /** Nodes now displaced (display differs from assembled) that were not, or the reverse. */
  displacementChanged: readonly string[];
};

function isUsable(matrix: THREE.Matrix4): boolean {
  const e = matrix.elements;
  if (e.length !== 16 || !e.every(Number.isFinite)) return false;
  // an affine pose: the bottom row is 0 0 0 1 and the linear part can be inverted (children are placed under it)
  if (e[3] !== 0 || e[7] !== 0 || e[11] !== 0 || e[15] !== 1) return false;
  const det = matrix.determinant();
  return Number.isFinite(det) && det !== 0;
}

export class DisplayMatrices {
  private readonly entries = new Map<string, NodeEntry>();
  private readonly displacedIds = new Set<string>();
  private readonly listeners = new Set<(event: DisplayMatrixChangeEvent) => void>();
  private revision = 0;
  private readonly scratch = new THREE.Matrix4();
  private frozen: { revision: number; table: FrozenPoseTable } = { revision: -1, table: new FrozenMap([]) };

  /** The poses of every node at the current revision (E-05 frames carry it).  The same table comes back until a pose
   * changes; a new table reuses the entries of the nodes that did not move, so an animation frame copies only what
   * moved. */
  snapshot(): FrozenPoseTable {
    if (this.frozen.revision === this.revision) return this.frozen.table;
    const previous = this.frozen.table;
    const entries: [string, FrozenNodePose][] = [];
    for (const [nodeId, entry] of this.entries) {
      const kept = previous.get(nodeId);
      const same = kept && sameElements(kept.display, entry.display) && sameElements(kept.assembled, entry.assembled);
      entries.push([nodeId, same ? kept : Object.freeze({ assembled: freezeElements(entry.assembled), display: freezeElements(entry.display) })]);
    }
    this.frozen = { revision: this.revision, table: new FrozenMap(entries) };
    return this.frozen.table;
  }

  /** Bumped by every change of a display matrix and by every scene replacement. */
  get poseRevision(): number {
    return this.revision;
  }

  /** The nodes displayed away from their assembled pose (they cannot be drawn in a shared batch). */
  get displaced(): ReadonlySet<string> {
    return this.displacedIds;
  }

  /** Read the scene that just loaded: every node at its assembled pose.  `nodes` must list a parent before its
   * children (the order the renderer builds them in); an object's parent node is its nearest ancestor in `nodes`. */
  capture(nodes: ReadonlyMap<string, THREE.Object3D>, root: THREE.Object3D): DisplayMatrixUpdate {
    this.entries.clear();
    this.displacedIds.clear();
    const byObject = new Map<THREE.Object3D, string>();
    for (const [nodeId, object] of nodes) byObject.set(object, nodeId);
    let order = 0;
    for (const [nodeId, object] of nodes) {
      let parent: string | null = null;
      for (let up = object.parent; up && up !== root; up = up.parent) {
        const id = byObject.get(up);
        if (id !== undefined) {
          parent = id;
          break;
        }
      }
      const parentEntry = parent === null ? undefined : this.entries.get(parent);
      if (parent !== null && !parentEntry) throw new Error(`node ${nodeId} is listed before its parent ${parent}`);
      object.matrixAutoUpdate = false; // the store owns object.matrix
      const local = object.matrix.clone();
      const assembled = parentEntry ? parentEntry.assembled.clone().multiply(local) : local.clone();
      this.entries.set(nodeId, { object, parent, children: [], order: order++, local, assembled, display: assembled.clone(), placed: null });
      parentEntry?.children.push(nodeId);
    }
    this.revision++;
    return { event: { nodeIds: [], poseRevision: this.revision }, displacementChanged: [] };
  }

  /** Forget the nodes (their objects are leaving the scene); listeners hear nothing until the next capture. */
  clear(): void {
    this.entries.clear();
    this.displacedIds.clear();
    this.frozen = { revision: -1, table: new FrozenMap([]) };
  }

  /** modelRoot-local assembled matrix of a node (a copy), or null for a node not on screen. */
  assembled(nodeId: string): THREE.Matrix4 | null {
    return this.entries.get(nodeId)?.assembled.clone() ?? null;
  }

  /** modelRoot-local display matrix of a node (a copy), or null for a node not on screen. */
  display(nodeId: string): THREE.Matrix4 | null {
    return this.entries.get(nodeId)?.display.clone() ?? null;
  }

  /** Display each node of `matrices` at its matrix (modelRoot-local glTF metres).  All or nothing: an unknown node or a
   * matrix that is not a finite invertible affine pose throws before anything changes.  A matrix equal to the pose the
   * node has from its parent (at rest: its assembled matrix) stops placing it.  Returns null when nothing moved. */
  set(matrices: ReadonlyMap<string, THREE.Matrix4>): DisplayMatrixUpdate | null {
    for (const [nodeId, matrix] of matrices) {
      if (!this.entries.has(nodeId)) throw new Error(`no node ${nodeId} on screen`);
      if (!isUsable(matrix)) throw new Error(`display matrix of ${nodeId} is not a finite invertible affine pose`);
    }
    const requested = new Map<string, THREE.Matrix4>();
    for (const [nodeId, matrix] of matrices) requested.set(nodeId, matrix.clone());
    return this.apply(requested, false);
  }

  /** Every node back at its assembled pose.  Returns null when every node already was. */
  reset(): DisplayMatrixUpdate | null {
    const placed = [...this.entries].filter(([, entry]) => entry.placed !== null).map(([id]) => id);
    if (!placed.length) return null;
    return this.apply(new Map(placed.map((id) => [id, null])), true);
  }

  onChanged(listener: (event: DisplayMatrixChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Hand a change to the listeners (after the renderer has drawn its consequences: batches, invalidation). */
  emit(event: DisplayMatrixChangeEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  clearListeners(): void {
    this.listeners.clear();
  }

  /** `requested`: the new placement of each node (null: follow the parent).  Recomputes these nodes and their
   * descendants top down, writes the objects, and reports the nodes whose display matrix changed. */
  private apply(requested: ReadonlyMap<string, THREE.Matrix4 | null>, fullReset: boolean): DisplayMatrixUpdate | null {
    const affected = new Set<string>();
    const stack = [...requested.keys()];
    while (stack.length) {
      const nodeId = stack.pop()!;
      if (affected.has(nodeId)) continue;
      affected.add(nodeId);
      stack.push(...this.entries.get(nodeId)!.children);
    }
    const ordered = [...affected].sort((a, b) => this.entries.get(a)!.order - this.entries.get(b)!.order);
    const moved: string[] = [];
    const displacementChanged: string[] = [];
    const touched: THREE.Object3D[] = [];
    for (const nodeId of ordered) {
      const entry = this.entries.get(nodeId)!;
      const parentDisplay = entry.parent === null ? null : this.entries.get(entry.parent)!.display;
      const inherited = parentDisplay ? parentDisplay.clone().multiply(entry.local) : entry.local.clone();
      let placed = requested.has(nodeId) ? requested.get(nodeId)! : entry.placed;
      if (placed && placed.equals(inherited)) placed = null;
      entry.placed = placed;
      const display = placed ?? inherited;
      // a top-level node takes D as it is; a nested one is placed under its parent's display pose (rounding aside)
      const local = !placed ? entry.local : parentDisplay ? this.scratch.copy(parentDisplay).invert().multiply(placed) : placed;
      if (!entry.object.matrix.equals(local)) {
        entry.object.matrix.copy(local);
        entry.object.matrixWorldNeedsUpdate = true;
        touched.push(entry.object);
      }
      if (!entry.display.equals(display)) {
        entry.display.copy(display);
        moved.push(nodeId);
      }
      const displaced = !display.equals(entry.assembled);
      if (displaced !== this.displacedIds.has(nodeId)) {
        if (displaced) this.displacedIds.add(nodeId);
        else this.displacedIds.delete(nodeId);
        displacementChanged.push(nodeId);
      }
    }
    if (!moved.length) return null;
    // world matrices before anyone hears of the change (clipping planes, layers and picks read them)
    for (const object of touched) object.updateWorldMatrix(true, true);
    this.revision++;
    return { event: { nodeIds: fullReset ? [] : moved, poseRevision: this.revision }, displacementChanged };
  }
}
