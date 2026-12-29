// Single-target real-time section clipping (S-02).
//
// The section plane's single source of truth is the target part's local CAD plane
// `(localOriginMm, localNormal)` in millimetres, where `localNormal` points toward
// the retained half-space (`s = n · (p - o) >= 0`, zero initial bias).
//
// Rendering derives the world-space clipping plane from the current display matrix
// via `H = R · D · F` (R = modelRoot.matrixWorld, D = node display matrix in
// modelRoot-local glTF metres, F = CAD_TO_GLTF) and attaches a Three.js WebGPU
// `ClippingGroup` inside the target node object around only its own visual children,
// cloning face and wide-edge materials so sibling nodes and overlays stay untouched.

import * as THREE from 'three';
import { ClippingGroup, MeshStandardNodeMaterial, PointsNodeMaterial } from 'three/webgpu';
import { color as tslColor, float, frontFacing, mrt, select } from 'three/tsl';

import { CAD_TO_GLTF, cadPointToGltf } from './cad-three';
import { LineMaterial } from './fat-lines';
import type { Vec3 } from './scene2';

/** Input specifying a single-part section plane in target-local CAD millimetres. */
export type SectionClipInput = {
  nodeId: string;
  /** Coplanar point in the target part's local CAD mm coordinates. */
  localOriginMm: readonly [number, number, number];
  /** Normal pointing toward the retained half-space in target-local CAD coordinates. */
  localNormal: readonly [number, number, number];
};

/** Immutable snapshot of the active section clip state exposed to viewport consumers. */
export type SectionClipState = {
  readonly nodeId: string;
  /** Coplanar point in the target part's local CAD mm coordinates (SSOT). */
  readonly localOriginMm: Vec3;
  /** Unit normal pointing toward the retained half-space in target-local CAD coordinates (SSOT). */
  readonly localNormal: Vec3;
  /** World-space clipping plane in metres (zero bias: `planeWorld.distanceToPoint(p) >= 0` is kept). */
  readonly planeWorld: THREE.Plane;
  /** Display pose revision used to derive `planeWorld`. */
  readonly poseRevision: number;
  /** Monotonic revision incremented on every clip target, plane, or derived transform update. */
  readonly revision: number;
};

const NORMAL_EPSILON = 1e-12;

/** Validate finite coordinates and normalize the local normal vector. */
export function normalizeLocalSectionPlane(
  localOriginMm: readonly [number, number, number],
  localNormal: readonly [number, number, number],
): { localOriginMm: Vec3; localNormal: Vec3 } {
  if (localOriginMm.length !== 3 || !localOriginMm.every(Number.isFinite)) {
    throw new Error('section plane localOriginMm must contain three finite numbers');
  }
  if (localNormal.length !== 3 || !localNormal.every(Number.isFinite)) {
    throw new Error('section plane localNormal must contain three finite numbers');
  }
  const len = Math.hypot(localNormal[0], localNormal[1], localNormal[2]);
  if (!Number.isFinite(len) || len <= NORMAL_EPSILON) {
    throw new Error('section plane localNormal must be a non-zero finite vector');
  }
  return {
    localOriginMm: [localOriginMm[0], localOriginMm[1], localOriginMm[2]],
    localNormal: [localNormal[0] / len, localNormal[1] / len, localNormal[2] / len],
  };
}

const _hMatrix = new THREE.Matrix4();
const _normalMatrix = new THREE.Matrix3();
const _originWorld = new THREE.Vector3();
const _normalWorld = new THREE.Vector3();

/**
 * Derive the world-space clipping plane (glTF/CAD world metres, zero bias) from the
 * part-local CAD mm plane using `H = R · D · F`, where:
 * - `R` = `modelRootMatrixWorld`
 * - `D` = `nodeDisplayMatrix` (modelRoot-local glTF metres)
 * - `F` = `CAD_TO_GLTF` (part-local CAD mm -> part-local glTF metres)
 *
 * Normals transform by the inverse-transpose of the linear part of `H`.
 */
export function deriveWorldSectionPlane(
  localOriginMm: readonly [number, number, number],
  localNormal: readonly [number, number, number],
  modelRootMatrixWorld: THREE.Matrix4,
  nodeDisplayMatrix: THREE.Matrix4,
  target: THREE.Plane = new THREE.Plane(),
): THREE.Plane {
  const { localOriginMm: o, localNormal: n } = normalizeLocalSectionPlane(localOriginMm, localNormal);
  // H = R * D * F
  _hMatrix.copy(modelRootMatrixWorld).multiply(nodeDisplayMatrix).multiply(CAD_TO_GLTF);
  _normalMatrix.getNormalMatrix(_hMatrix);

  _originWorld.copy(cadPointToGltf(o)).applyMatrix4(nodeDisplayMatrix).applyMatrix4(modelRootMatrixWorld);
  _normalWorld.set(n[0], n[1], n[2]).applyMatrix3(_normalMatrix);
  const normalLen = _normalWorld.length();
  if (!Number.isFinite(normalLen) || normalLen <= NORMAL_EPSILON) {
    throw new Error('failed to derive a valid world section plane from display matrix');
  }
  _normalWorld.divideScalar(normalLen);
  return target.setFromNormalAndCoplanarPoint(_normalWorld, _originWorld);
}

/** Signed distance `s = n_w · (p_w - o_w)` in world metres against the active section plane. */
export function sectionSignedDistanceWorld(planeWorld: THREE.Plane, pointWorld: THREE.Vector3): number {
  return planeWorld.distanceToPoint(pointWorld);
}

/** Shared half-space predicate (zero bias): points with `s >= 0` are retained. */
export function keepsWorldPoint(planeWorld: THREE.Plane, pointWorld: THREE.Vector3): boolean {
  return planeWorld.distanceToPoint(pointWorld) >= 0;
}

/** Compute a distinct, readable interior wall colour for clipped solid backfaces. */
function interiorTintFor(base: THREE.Color): THREE.Color {
  const interior = base.clone();
  // Darken and nudge subtly warmer so hollow inner walls read clearly against outer faces.
  interior.multiplyScalar(0.68);
  interior.r = Math.min(1, interior.r * 1.08 + 0.03);
  interior.g = Math.min(1, interior.g * 0.96 + 0.01);
  interior.b = Math.min(1, interior.b * 0.92);
  return interior;
}

/**
 * Clone a `MeshStandardNodeMaterial` for the clipped target part:
 * - uses `source.clone()` so future material fields (`blending`, `flatShading`, maps, etc.) are preserved;
 * - switches to `THREE.DoubleSide` so exposed inner walls render cleanly;
 * - tints backfaces via TSL `frontFacing` so cut cavities read clearly;
 * - preserves the `aoMask` MRT output so GTAO stays aligned with the clipped surface.
 */
export function cloneClippedFaceMaterial(source: MeshStandardNodeMaterial): MeshStandardNodeMaterial {
  const frontColor = source.color.clone();
  const backColor = interiorTintFor(frontColor);
  const cloned = source.clone();
  cloned.side = THREE.DoubleSide;
  cloned.alphaTest = source.alphaTest;
  cloned.colorNode = select(frontFacing, tslColor(frontColor), tslColor(backColor));
  if (!cloned.mrtNode) cloned.mrtNode = mrt({ aoMask: float(1) });
  cloned.userData = { ...source.userData, sectionCloned: true };
  return cloned;
}

/**
 * Clone a `LineMaterial` via `source.clone()` so `edgeDepthBias`, `userData.role`,
 * and any future `Line2NodeMaterial` fields stay intact without duplicating constructor args.
 */
export function cloneClippedEdgeMaterial(source: LineMaterial): LineMaterial {
  const cloned = source.clone();
  cloned.resolution.copy(source.resolution);
  cloned.alphaTest = source.alphaTest;
  cloned.userData = { ...source.userData, sectionCloned: true };
  return cloned;
}

/**
 * Clone a `PointsNodeMaterial` via `source.clone()` while explicitly preserving
 * `sizeAttenuation` (defined on `SpriteNodeMaterial.prototype` with a private
 * `_sizeAttenuation` field that Three.js 0.186 `NodeMaterial.copy()` omits) and
 * `alphaTest`, so screen-space vertex markers do not expand into world-space quads
 * when clipped.
 */
export function cloneClippedPointMaterial(source: PointsNodeMaterial): PointsNodeMaterial {
  const cloned = source.clone();
  cloned.sizeAttenuation = source.sizeAttenuation;
  cloned.alphaTest = source.alphaTest;
  cloned.userData = { ...source.userData, sectionCloned: true };
  return cloned;
}

function cloneClippedMaterial(material: THREE.Material): THREE.Material {
  if (material instanceof MeshStandardNodeMaterial) return cloneClippedFaceMaterial(material);
  if (material instanceof LineMaterial) return cloneClippedEdgeMaterial(material);
  if (material instanceof PointsNodeMaterial) return cloneClippedPointMaterial(material);
  const cloned = material.clone();
  cloned.alphaTest = material.alphaTest;
  cloned.userData = { ...material.userData, sectionCloned: true };
  return cloned;
}

type MaterialOwner = THREE.Object3D & { material: THREE.Material | THREE.Material[] };

function isMaterialOwner(object: THREE.Object3D): object is MaterialOwner {
  return 'material' in object && Boolean((object as { material?: unknown }).material);
}

function isInsideEntityOverlay(object: THREE.Object3D, stopAt: THREE.Object3D): boolean {
  for (let current: THREE.Object3D | null = object; current && current !== stopAt; current = current.parent) {
    if (current.name === 'entity-overlay') return true;
  }
  return false;
}

function isDescendantOf(object: THREE.Object3D, ancestor: THREE.Object3D): boolean {
  for (let current: THREE.Object3D | null = object.parent; current; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

/**
 * Manages a single-target `ClippingGroup` mounted inside the target node object.
 *
 * Mounting inside `nodeObject` (wrapping only that node's own non-node-object children)
 * keeps `nodeObject.parent` and `nodeObject.matrix` untouched for `DisplayMatrices`,
 * isolates nested child nodes from being accidentally clipped, and allows `swapPart`
 * (LOD) and `setTheme` to keep working through normal `nodeObject.traverse(...)`.
 */
export class SectionClipController {
  private readonly clipGroup = new ClippingGroup();
  private readonly planeWorld = new THREE.Plane();
  private targetNodeId: string | null = null;
  private targetObject: THREE.Group | null = null;
  private localOriginMm: Vec3 = [0, 0, 0];
  private localNormal: Vec3 = [0, 0, 1];
  private poseRevision = 0;
  private revision = 0;
  private wrappedChildren: THREE.Object3D[] = [];
  private originalMaterials = new Map<MaterialOwner, THREE.Material | THREE.Material[]>();
  private clonedMaterials = new Set<THREE.Material>();

  constructor() {
    this.clipGroup.name = 'section-clip-group';
    this.clipGroup.clippingPlanes = [this.planeWorld];
    this.clipGroup.enabled = true;
  }

  get activeNodeId(): string | null {
    return this.targetNodeId;
  }

  get activeObject(): THREE.Group | null {
    return this.targetObject;
  }

  get clippingGroup(): ClippingGroup {
    return this.clipGroup;
  }

  /** Local SSOT specification of the active clip, used to rebind cleanly across scene reloads. */
  localSpec(): SectionClipInput | null {
    if (!this.targetNodeId) return null;
    return {
      nodeId: this.targetNodeId,
      localOriginMm: [this.localOriginMm[0], this.localOriginMm[1], this.localOriginMm[2]],
      localNormal: [this.localNormal[0], this.localNormal[1], this.localNormal[2]],
    };
  }

  snapshot(): SectionClipState | null {
    if (!this.targetNodeId) return null;
    return {
      nodeId: this.targetNodeId,
      localOriginMm: [this.localOriginMm[0], this.localOriginMm[1], this.localOriginMm[2]],
      localNormal: [this.localNormal[0], this.localNormal[1], this.localNormal[2]],
      planeWorld: this.planeWorld.clone(),
      poseRevision: this.poseRevision,
      revision: this.revision,
    };
  }

  /**
   * Activate or update clipping on `nodeId`.
   *
   * When `nodeId` matches the already-attached target, only the local SSOT plane and
   * world clipping plane are updated in place (no scene-graph reparenting or material cloning).
   * `excludedChildren` prevents descendant scene nodes in nested assemblies from entering
   * the `ClippingGroup`.
   */
  apply(params: {
    nodeId: string;
    nodeObject: THREE.Group;
    excludedChildren: ReadonlySet<THREE.Object3D>;
    localOriginMm: readonly [number, number, number];
    localNormal: readonly [number, number, number];
    modelRootMatrixWorld: THREE.Matrix4;
    nodeDisplayMatrix: THREE.Matrix4;
    poseRevision: number;
  }): SectionClipState {
    const normalized = normalizeLocalSectionPlane(params.localOriginMm, params.localNormal);
    // Derive into a temporary plane first so invalid matrices never mutate active state.
    const nextPlane = deriveWorldSectionPlane(
      normalized.localOriginMm,
      normalized.localNormal,
      params.modelRootMatrixWorld,
      params.nodeDisplayMatrix,
      new THREE.Plane(),
    );

    const sameTarget = this.targetNodeId === params.nodeId && this.targetObject === params.nodeObject;
    if (!sameTarget) {
      if (this.targetNodeId) this.detach();
      this.attachToNode(params.nodeId, params.nodeObject, params.excludedChildren);
    }

    this.localOriginMm = normalized.localOriginMm;
    this.localNormal = normalized.localNormal;
    this.planeWorld.copy(nextPlane);
    this.poseRevision = params.poseRevision;
    this.revision++;
    return this.snapshot()!;
  }

  /**
   * Re-derive `planeWorld` from the stored local SSOT plane after the target node's
   * display matrix changes (e.g. during explode steps or reset). Returns the updated
   * snapshot, or `null` if no clip is active.
   */
  syncTransform(
    modelRootMatrixWorld: THREE.Matrix4,
    nodeDisplayMatrix: THREE.Matrix4,
    poseRevision: number,
  ): SectionClipState | null {
    if (!this.targetNodeId) return null;
    deriveWorldSectionPlane(
      this.localOriginMm,
      this.localNormal,
      modelRootMatrixWorld,
      nodeDisplayMatrix,
      this.planeWorld,
    );
    this.poseRevision = poseRevision;
    this.revision++;
    return this.snapshot();
  }

  /**
   * Detach the active `ClippingGroup`, restore original children and materials onto
   * the target node, and dispose all cloned materials. Returns `true` if a clip was active.
   */
  detach(edgeColorToSync?: string): boolean {
    if (!this.targetNodeId) return false;
    const ownerNode = this.targetObject;

    for (const [owner, original] of this.originalMaterials) {
      if (!isDescendantOf(owner, this.clipGroup)) continue;
      owner.material = original;
      if (edgeColorToSync) {
        const list = Array.isArray(original) ? original : [original];
        for (const mat of list) {
          if (mat.userData.role === 'edge' && mat instanceof LineMaterial) {
            mat.color.set(edgeColorToSync);
          }
        }
      }
    }
    this.originalMaterials.clear();

    for (const material of this.clonedMaterials) {
      material.dispose();
    }
    this.clonedMaterials.clear();

    if (ownerNode) {
      for (const child of this.wrappedChildren) {
        if (child.parent === this.clipGroup) {
          ownerNode.add(child);
        }
      }
      if (this.clipGroup.parent === ownerNode) {
        ownerNode.remove(this.clipGroup);
      }
    } else {
      this.clipGroup.clear();
    }
    this.wrappedChildren = [];
    this.targetNodeId = null;
    this.targetObject = null;
    this.revision++;
    return true;
  }

  private attachToNode(
    nodeId: string,
    nodeObject: THREE.Group,
    excludedChildren: ReadonlySet<THREE.Object3D>,
  ): void {
    const toWrap = nodeObject.children.filter(
      (child) => child !== this.clipGroup && !excludedChildren.has(child),
    );
    this.clipGroup.clear();
    for (const child of toWrap) {
      this.clipGroup.add(child);
    }
    nodeObject.add(this.clipGroup);
    this.clipGroup.updateMatrixWorld(true);

    // Clone materials for every renderable object inside the clipping group so the target
    // node never shares a material cache entry with unclipped nodes.
    const clonedBySource = new Map<THREE.Material, THREE.Material>();
    const cloneOrReuse = (source: THREE.Material): THREE.Material => {
      let cloned = clonedBySource.get(source);
      if (!cloned) {
        cloned = cloneClippedMaterial(source);
        clonedBySource.set(source, cloned);
        this.clonedMaterials.add(cloned);
      }
      return cloned;
    };

    for (const child of toWrap) {
      child.traverse((object) => {
        // Selection overlays already own unshared materials managed by SceneView/Viewport;
        // leave them uncloned so deselecting while sectioned disposes them cleanly without leaks.
        if (!isMaterialOwner(object) || isInsideEntityOverlay(object, this.clipGroup)) return;
        const original = object.material;
        this.originalMaterials.set(object, original);
        if (Array.isArray(original)) {
          object.material = original.map(cloneOrReuse);
        } else {
          object.material = cloneOrReuse(original);
        }
      });
    }

    this.wrappedChildren = toWrap;
    this.targetNodeId = nodeId;
    this.targetObject = nodeObject;
  }
}
