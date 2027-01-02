// Interactive BRep selection view used by the reverse-engineering mode.
// A thin selection/annotation layer on top of the standalone BRepRenderer
// component (src/renderer): this class adds raycast picking, selection
// modes and annotation marks. All rendering — materials, edge display,
// lighting, ambient occlusion, camera — lives in the renderer component.

import type { SceneTheme } from './theme';
import * as THREE from 'three';
import { LineMaterial, LineSegments2, LineSegmentsGeometry } from './fat-lines';
import { pointSprites } from './point-sprites';
import { bindClickSelection } from './components/click-selection';
import { disposeObject } from './cad-three';
import { CameraRig } from './camera-rig';
import { PROJECTION_CHANGED_EVENT, rayThrough } from './camera-projection';
import { emptyMeasurementSelection, measurementCandidates, type MeasurementCandidate } from '../lib/measure-selection';
import type { InspectionEntityKind, InspectionHit, InspectionPickReceiver, InspectionSectionVisibility } from '../lib/inspection-contracts';
import { BRepRenderer, OVERLAY_LAYER, type CameraState, type LiveGeometryPayload, type SectionClipInput, type SectionClipState } from './renderer';
import { buildInspectionHit, entityKindAndToken, nodeInspectionPose, type NodeInspectionPose } from './inspection-hit';
import {
  MEASUREMENT_OCCLUSION_DEPTH_TOLERANCE_M,
  PICK_EDGE_SCREEN_TOLERANCE_PX,
  PICK_VERTEX_SCREEN_TOLERANCE_PX,
  collectVisibleModelMeshes,
  computePickThresholds,
  nearestVisibleSurfaceOnRoot,
  resolveClippedEdgeHitPoint,
  screenDistancePx,
  sectionClipKeepsPoint,
  sectionKeepsEntityInNode,
} from './section-pick';
import type { PreviewStateStore } from '../lib/preview-state';
import { SectionQueries } from '../lib/section-queries';
import { AnnotationLayer, type AnnotationItem, type AnnotationSnapshot, type SurfaceHit } from './annotation-layer';
import { isPointWithinOwnCurvedEdgeBand, snapAnchorToEntityMesh } from './annotation-snap';
import { LOD_LEVELS } from './lod';
import type { Vec3Mm } from './explode-pose';

export type { LiveGeometryPayload, SectionClipInput, SectionClipState };
import type { PackageFiles } from './product-package';
import { SURFACE_NODE_PREFIX, type PreviewData } from '../lib/preview';
import type { Entity, EntitySidecar, FaceGroup, SceneNode } from './scene2';

export type SelectionMode = 'component' | 'solid' | 'face' | 'edge' | 'vertex' | 'sketch';
export type PickResult = {
  nodeId: string;
  entityId: string | null;
  mode: SelectionMode;
  entity: Entity | null;
  /** Ctrl/Cmd was held: add to (or toggle in) the selection instead of replacing it. */
  additive?: boolean;
  /** The shared hit of the same intersection (E-04); absent when the node is not a bound instance. */
  hit?: InspectionHit;
};
export type { CameraState };

export const MARK_COLORS = ['#ff5c5c', '#ffd23f', '#4ade80', '#60a5fa', '#c084fc', '#fb923c', '#f472b6', '#34d399'];

export type SceneViewOptions = {
  /** Editor views can query the kernel when the displayed preview has a confirmed binding. */
  previewState?: PreviewStateStore;
  onPick?: (result: PickResult) => void;
  /** A click that hit nothing. */
  onClear?: () => void;
  /** A click in sketch mode: the name of the sketch (or 3D curve) under it, or null (the sketch and curve layers answer which). */
  onSketchPick?: (name: string | null, additive: boolean) => void;
  selectionMode?: SelectionMode;
  background?: string;
  /** The scene's theme (default dark). */
  theme?: SceneTheme;
  interactive?: boolean;
  /** GTAO ambient occlusion (default on). */
  ssao?: boolean;
  /** Show seam/degenerate edges (default off). */
  seams?: boolean;
};

type Mark = { key: string; color: string; overlays: THREE.Object3D[] };

/** Where vertex *index* of a vertex cloud is (Three world): the vertex itself, not the ray's nearest point. */
function vertexWorldPoint(points: THREE.Points, index: number): THREE.Vector3 {
  return new THREE.Vector3().fromBufferAttribute(points.geometry.getAttribute('position'), index).applyMatrix4(points.matrixWorld);
}

export class SceneView implements InspectionSectionVisibility {
  readonly engine: BRepRenderer;
  readonly sectionContours: SectionQueries | null;
  /** Editable annotations and their same-frame visibility snapshot (IA-04). */
  readonly annotations: AnnotationLayer;
  private readonly previewState: PreviewStateStore | undefined;
  /** Direct camera control (sketch mode parks the trackball and drives the camera through it). */
  readonly rig: CameraRig;
  private inspectionTool: ((event: PointerEvent) => void) | null = null;
  /** Optional measurement visibility check, shared by candidate and occluder queries. */
  measurementPositionVisible: ((nodeId: string, pointWorld: THREE.Vector3) => boolean) | null = null;
  onPick: ((result: PickResult) => void) | null;
  onClear: (() => void) | null;
  onSketchPick: ((name: string | null, additive: boolean) => void) | null;
  /** Which sketch is under a pointer event (set by the sketch layer; null when nothing is). */
  sketchHitter: ((event: { clientX: number; clientY: number }) => string | null) | null = null;
  /** Which of the notebook's 3D curves is under a pointer event (set by the curve layer, components/CurveLines.tsx):
   * the sketch selection mode picks them too. */
  curveHitter: ((event: { clientX: number; clientY: number }) => string | null) | null = null;

  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  selectionMode: SelectionMode;
  marks: Mark[] = [];
  private unbindClick: (() => void) | null = null;
  private unbindGeometry: (() => void) | null = null;
  private disposed = false;

  constructor(host: HTMLElement, options: SceneViewOptions = {}) {
    this.onPick = options.onPick ?? null;
    this.onClear = options.onClear ?? null;
    this.onSketchPick = options.onSketchPick ?? null;
    this.selectionMode = options.selectionMode ?? 'face';
    this.engine = new BRepRenderer(host, { background: options.background, theme: options.theme, ssao: options.ssao, seams: options.seams });
    this.previewState = options.previewState;
    this.rig = new CameraRig(this.engine);
    this.sectionContours = options.previewState ? new SectionQueries(this, options.previewState) : null;
    this.annotations = new AnnotationLayer({
      presentedFrame: () => this.engine.presentedFrame,
      keepsPoint: (nodeId, worldPoint) => this.keepsPoint(nodeId, worldPoint),
      nearestVisibleSurface: (ray) => this.nearestVisibleSurface(ray),
      nearestVisibleSurfaceHit: (ray) => this.nearestVisibleSurfaceHit(ray),
      prepareSurfaceQueries: () => this.prepareSurfaceQueries(),
      snapAnchorToMesh: (nodeId, anchorLocalCadMm, entityId, kind) =>
        this.snapAnnotationAnchor(nodeId, anchorLocalCadMm, entityId, kind),
      isOwnEdgeMeshPoint: (nodeId, entityId, faceEntityId, anchorLocalCadMm, pointLocalCadMm, facePlaneDistanceMm) =>
        this.isOwnEdgeMeshPoint(nodeId, entityId, faceEntityId, anchorLocalCadMm, pointLocalCadMm, facePlaneDistanceMm),
      restoreGate: (frameBindingId) => {
        const gate = this.previewState?.gate();
        return gate?.allowed === true && frameBindingId !== null
          && gate.state.bindingId === frameBindingId && this.engine.currentBindingId === frameBindingId;
      },
      getSectionClip: () => this.getSectionClip(),
      nodeOccurrence: (nodeId) => this.engine.nodeOccurrence(nodeId),
      nodeIdForOccurrence: (occurrenceKey) => this.nodeIdForOccurrence(occurrenceKey),
      onFramePresented: (listener) => this.engine.onFramePresented(listener),
      requestFrame: () => this.engine.requestFrame(),
    });
    // a finer level of detail: the marks and the annotations' mesh-snap cache are built again on the new triangles
    this.unbindGeometry = this.engine.onGeometryChanged(() => {
      this.annotationSnapCache.clear();
      this.rebuildMarks();
      this.annotations.rebuild();
    });
    if (options.interactive !== false) {
      this.unbindClick = bindClickSelection({
        element: this.engine.domElement,
        camera: this.engine.camera,
        controls: this.engine.controls,
        onClick: (event) => this.dispatchViewportClick(event),
      });
    }
  }

  private dispatchViewportClick(event: PointerEvent): void {
    if (this.inspectionTool) {
      this.inspectionTool(event);
      return;
    }
    if (this.previewState?.reviewing) return;
    if (this.selectionMode === 'sketch') {
      this.onSketchPick?.(this.sketchHitter?.(event) ?? this.curveHitter?.(event) ?? this.surfaceAt(event), event.ctrlKey || event.metaKey);
      return;
    }
    const result = this.pick(event);
    if (result) this.onPick?.({ ...result, additive: event.ctrlKey || event.metaKey });
    else if (!(event.ctrlKey || event.metaKey)) this.onClear?.();
  }

  // -- scene loading ---------------------------------------------------------

  async loadScene(files: PackageFiles): Promise<void> {
    this.clearMarks();
    await this.engine.loadScene(files);
    this.applySelectionModeVisibility();
  }

  loadPreview(preview: PreviewData): void {
    this.clearMarks();
    this.engine.loadPreview(preview);
    this.applySelectionModeVisibility();
  }

  get isPreview(): boolean {
    return this.engine.isPreview;
  }

  loadLiveGeometry(payload: LiveGeometryPayload): void {
    this.clearMarks();
    this.engine.loadLiveGeometry(payload);
  }

  /** Pause/resume the render loop (inactive editor modes must not render). */
  setRunning(running: boolean): void {
    this.engine.setRunning(running);
  }

  clearScene(): void {
    this.clearMarks();
    this.engine.clearScene();
  }

  sidecarFor(node: SceneNode | undefined): EntitySidecar | null {
    return this.engine.sidecarFor(node);
  }

  entityFor(nodeId: string, entityId: string): Entity | null {
    return this.engine.entityFor(nodeId, entityId);
  }

  get nodes(): SceneNode[] {
    return this.engine.nodes;
  }

  nodeObject(nodeId: string): THREE.Group | undefined {
    return this.engine.nodeObject(nodeId);
  }

  // -- picking ---------------------------------------------------------------

  setInspectionTool(receiver: ((event: PointerEvent) => void) | null): void {
    this.inspectionTool = receiver;
    this.applySelectionModeVisibility();
  }

  setSelectionMode(mode: SelectionMode): void {
    this.selectionMode = mode;
    this.applySelectionModeVisibility();
  }

  private applySelectionModeVisibility(): void {
    this.engine.setVertexCloudsVisible(this.inspectionTool !== null || this.selectionMode === 'vertex');
  }

  private isEffectivelyVisible(object: THREE.Object3D): boolean {
    for (let current: THREE.Object3D | null = object; current; current = current.parent) {
      if (!current.visible) return false;
      if (current === this.engine.modelRoot) break;
    }
    return true;
  }

  private pointerRay(event: PointerEvent): void {
    const bounds = this.engine.domElement.getBoundingClientRect();
    this.pointer.x = ((event.clientX - bounds.left) / bounds.width) * 2 - 1;
    this.pointer.y = -((event.clientY - bounds.top) / bounds.height) * 2 + 1;
    rayThrough(this.raycaster, this.pointer, this.engine.camera);
    const distance = this.engine.camera.position.distanceTo(this.engine.controls.target);
    const worldPerPixel = 2 * Math.tan(THREE.MathUtils.degToRad(this.engine.camera.fov * 0.5)) * distance / Math.max(bounds.height, 1);
    this.raycaster.params.Line.threshold = worldPerPixel * 5;
    this.raycaster.params.Points.threshold = worldPerPixel * 8;
  }

  /** A hidden seam/degenerate edge must not answer edge picks. */
  private isEdgePickable(entityId: string | undefined, sidecar: EntitySidecar | null): boolean {
    if (this.engine.seamsShown) return true;
    const entity = sidecar?.entities.find((item) => item.entity_id === entityId);
    const props = entity?.properties as { seam?: unknown; degenerate?: unknown } | undefined;
    return props?.seam !== true && props?.degenerate !== true;
  }

  /** Whether a node is a surface value of the notebook rather than a part.  Its instance key says so (`surface/<name>`;
   * an assembly or part merely NAMED `surface` has `occ/surface/...` or `part/...`); a preview without keys falls back to
   * the node id's `node/surface/` prefix. */
  private isLooseSurface(nodeId: string): boolean {
    const occurrence = this.engine.nodeOccurrence(nodeId);
    if (occurrence) return occurrence.occurrenceKey.startsWith('surface/');
    return nodeId.startsWith(SURFACE_NODE_PREFIX);
  }

  /** The name of the notebook's surface (a face or shell value the preview shows as `node/surface/<name>`) under a
   * pointer event, or null: the sketch selection mode picks surfaces whole, with sketches and curves. */
  surfaceAt(event: { clientX: number; clientY: number }): string | null {
    this.pointerRay(event as PointerEvent);
    const hit = this.raycaster
      .intersectObjects(this.engine.modelRoot.children, true)
      .find((item) => item.object instanceof THREE.Mesh && this.isEffectivelyVisible(item.object) && typeof item.object.userData.nodeId === 'string');
    const nodeId = hit?.object.userData.nodeId as string | undefined;
    return nodeId !== undefined && this.isLooseSurface(nodeId) ? nodeId.slice(SURFACE_NODE_PREFIX.length) : null;
  }

  private isEffectivelyPickable(object: THREE.Object3D): boolean {
    if (object instanceof THREE.Mesh && (object.layers.mask & 1) === 0) return false;
    for (let current: THREE.Object3D | null = object; current; current = current.parent) {
      if (!current.visible || current.userData.pickable === false || current.name === 'entity-overlay') return false;
      if (current === this.engine.modelRoot) break;
    }
    return true;
  }

  private activeSectionClip(): SectionClipState | null {
    return this.engine.getSectionClip?.() ?? null;
  }

  /** Whether `worldPoint` on `nodeId` survives the active section clip (zero-bias `s >= 0`). */
  keepsPoint(nodeId: string, worldPoint: THREE.Vector3): boolean {
    return sectionClipKeepsPoint(this.activeSectionClip(), nodeId, worldPoint);
  }

  /** Visible model meshes collected once per annotation evaluation (world matrices refreshed once here). */
  private surfaceQueryMeshes: THREE.Mesh[] | null = null;

  /** Snapped local anchors, keyed by node/entity/kind/saved anchor.  Cleared on geometry changes and list changes; it is
   * never recomputed per frame. */
  private readonly annotationSnapCache = new Map<string, Vec3Mm>();
  private annotationSnapSceneGeneration = -1;

  private prepareSurfaceQueries(): void {
    const modelRoot = this.engine.modelRoot;
    modelRoot.updateMatrixWorld(true);
    this.surfaceQueryMeshes = modelRoot.visible
      ? collectVisibleModelMeshes(modelRoot, (object) => this.isEffectivelyVisible(object))
      : [];
    if (this.annotationSnapSceneGeneration !== this.engine.sceneGeneration) {
      this.annotationSnapCache.clear();
      this.annotationSnapSceneGeneration = this.engine.sceneGeneration;
    }
  }

  /** Before the per-frame occlusion comparison a face/edge anchor is put back onto its own entity's current mesh;
   * the saved local anchor itself never changes.  See scene/annotation-snap.ts. */
  private snapAnnotationAnchor(
    nodeId: string,
    anchorLocalCadMm: Vec3Mm,
    entityId: string | undefined,
    kind: 'face' | 'edge',
  ): Vec3Mm {
    if (entityId === undefined) return anchorLocalCadMm;
    if (this.annotationSnapSceneGeneration !== this.engine.sceneGeneration) {
      this.annotationSnapCache.clear();
      this.annotationSnapSceneGeneration = this.engine.sceneGeneration;
    }
    const key = `${nodeId}\u0000${kind}\u0000${entityId}\u0000${anchorLocalCadMm[0]},${anchorLocalCadMm[1]},${anchorLocalCadMm[2]}`;
    const cached = this.annotationSnapCache.get(key);
    if (cached) return cached;
    const node = this.engine.nodes.find((item) => item.node_id === nodeId);
    const snapped = snapAnchorToEntityMesh({
      nodeObject: this.engine.nodeObject(nodeId),
      nodeId,
      sidecar: this.sidecarFor(node),
      kind,
      entityId,
      anchorLocalCadMm,
    });
    this.annotationSnapCache.set(key, snapped);
    return snapped;
  }

  /** Current linear chord tolerance (mm) of the node's displayed mesh level; coarsest level when unknown/static. */
  private nodeMeshChordToleranceMm(nodeId: string): number {
    const partKey = this.engine.nodeObject(nodeId)?.userData.partKey;
    const level = typeof partKey === 'string' ? this.engine.detailLevels.get(partKey) ?? 0 : 0;
    return (LOD_LEVELS[level] ?? LOD_LEVELS[0]).linear;
  }

  /** Edge/adjacent-face mesh mismatch allowance: only a same-instance surface point inside a curved edge's chord band
   * qualifies; straight edges stay exact and thin/back faces remain occluders. */
  private isOwnEdgeMeshPoint(
    nodeId: string,
    entityId: string,
    faceEntityId: string | null,
    anchorLocalCadMm: Vec3Mm,
    pointLocalCadMm: Vec3Mm,
    facePlaneDistanceMm: number | null,
  ): boolean {
    const node = this.engine.nodes.find((item) => item.node_id === nodeId);
    return isPointWithinOwnCurvedEdgeBand({
      nodeObject: this.engine.nodeObject(nodeId),
      nodeId,
      sidecar: this.sidecarFor(node),
      entityId,
      faceEntityId,
      anchorLocalCadMm,
      pointLocalCadMm,
      facePlaneDistanceMm,
      chordToleranceMm: this.nodeMeshChordToleranceMm(nodeId),
    });
  }

  /** World-space normal of the hit triangle (null when the hit carries no usable triangle). */
  private hitTriangleNormal(hit: THREE.Intersection): THREE.Vector3 | null {
    const face = hit.face;
    if (!face) return null;
    const object = hit.object as THREE.Mesh;
    const position = object.geometry?.getAttribute?.('position') as THREE.BufferAttribute | undefined;
    if (!position) return null;
    const a = new THREE.Vector3().fromBufferAttribute(position, face.a).applyMatrix4(object.matrixWorld);
    const b = new THREE.Vector3().fromBufferAttribute(position, face.b).applyMatrix4(object.matrixWorld);
    const c = new THREE.Vector3().fromBufferAttribute(position, face.c).applyMatrix4(object.matrixWorld);
    const normal = b.sub(a).cross(c.sub(a));
    return normal.lengthSq() > 1e-24 ? normal.normalize() : null;
  }

  /** Annotation occlusion query: S-04's filters on the precollected visible meshes, plus the hit node/entity id. */
  private nearestVisibleSurfaceHit(ray: THREE.Ray): SurfaceHit | null {
    if (!Number.isFinite(ray.origin.x) || !Number.isFinite(ray.origin.y) || !Number.isFinite(ray.origin.z)) return null;
    if (!Number.isFinite(ray.direction.x) || !Number.isFinite(ray.direction.y) || !Number.isFinite(ray.direction.z)) return null;
    const dirLenSq = ray.direction.lengthSq();
    if (!Number.isFinite(dirLenSq) || dirLenSq <= 1e-24) return null;
    if (!this.surfaceQueryMeshes) this.prepareSurfaceQueries();
    const meshes = this.surfaceQueryMeshes ?? [];
    if (!meshes.length) return null;
    const clip = this.activeSectionClip();
    const raycaster = new THREE.Raycaster(ray.origin.clone(), ray.direction.clone().divideScalar(Math.sqrt(dirLenSq)), 0, Infinity);
    const hits = raycaster.intersectObjects(meshes, false);
    for (const hit of hits) {
      if (!Number.isFinite(hit.distance) || hit.distance < 0) continue;
      const nodeId = hit.object.userData.nodeId;
      if (typeof nodeId !== 'string') continue;
      if (!sectionClipKeepsPoint(clip, nodeId, hit.point)) continue;
      let entityId: string | null = null;
      if (typeof hit.faceIndex === 'number') {
        const node = this.engine.nodes.find((item) => item.node_id === nodeId);
        const sidecar = this.sidecarFor(node);
        const index = hit.faceIndex * 3;
        entityId = sidecar?.face_groups.find((group) => index >= group.first_index && index < group.first_index + group.index_count)?.entity_id ?? null;
      }
      return { point: hit.point.clone(), nodeId, entityId, normal: this.hitTriangleNormal(hit) };
    }
    return null;
  }

  /** First visible model surface intersection along `ray` in world metres, excluding tool overlays and clipped geometry. */
  nearestVisibleSurface(ray: THREE.Ray): THREE.Vector3 | null {
    return nearestVisibleSurfaceOnRoot(this.engine.modelRoot, ray, {
      clip: this.activeSectionClip(),
      isEffectivelyVisible: (object) => this.isEffectivelyVisible(object),
    });
  }

  /**
   * Whether the active section clip retains any displayed geometry of `(nodeId, kind, entityId)`.
   * Returns `true` when valid and at least partially retained, `false` when valid and fully clipped,
   * or `null` when the entity identity or geometry cannot be reliably confirmed.
   */
  sectionKeepsEntity(nodeId: string, kind: InspectionEntityKind, entityId: string): boolean | null {
    const clip = this.activeSectionClip();
    const node = this.engine.nodes.find((item) => item.node_id === nodeId);
    const sidecar = this.sidecarFor(node);
    const nodeObject = this.engine.nodeObject?.(nodeId);
    return sectionKeepsEntityInNode({ clip, nodeId, kind, entityId, nodeObject, sidecar });
  }

  /** Replace the editable annotations; the layer re-evaluates them against the presented frame and the section. */
  setAnnotations(records: readonly AnnotationItem[]): void {
    this.annotationSnapCache.clear();
    this.annotations.setAnnotations(records);
  }

  /** Re-evaluate the annotations now (e.g. after an edit) and ask for one presented frame. */
  rebuildAnnotations(): void {
    this.annotations.rebuild();
  }

  /** The latest same-frame visible/hidden annotation snapshot (IA-06 freezes this with the presented frame). */
  annotationSnapshot(): AnnotationSnapshot {
    return this.annotations.snapshot();
  }

  pick(event: PointerEvent): PickResult | null {
    if (this.selectionMode === 'sketch') return null; // sketches are picked by the sketch layer, not by ray
    const bounds = this.engine.domElement.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return null;
    const { camera, modelRoot } = this.engine;
    modelRoot.updateMatrixWorld(true);
    this.pointerRay(event);
    const thresholds = computePickThresholds(camera, modelRoot, bounds.height);
    if (thresholds) {
      this.raycaster.params.Line.threshold = thresholds.lineThreshold;
      this.raycaster.params.Points.threshold = thresholds.pointsThreshold;
    }
    const clip = this.activeSectionClip();
    const hits = this.raycaster.intersectObjects(modelRoot.children, true).filter((hit) => {
      if (!this.isEffectivelyPickable(hit.object)) return false;
      return typeof hit.object.userData.nodeId === 'string';
    });
    const visibleMeshHit = hits.find(
      (hit) => hit.object instanceof THREE.Mesh && sectionClipKeepsPoint(clip, hit.object.userData.nodeId as string, hit.point),
    );
    const shared = (nodeId: string, kind: InspectionEntityKind | null, entityId: string | null, point: THREE.Vector3) => {
      const inspection = buildInspectionHit(this.engine, nodeId, kind, entityId, point);
      return inspection ? { hit: inspection } : {};
    };
    if (this.selectionMode === 'component' || this.selectionMode === 'solid' || this.selectionMode === 'face') {
      if (!visibleMeshHit) return null;
      const nodeId = visibleMeshHit.object.userData.nodeId as string;
      const node = this.engine.nodes.find((item) => item.node_id === nodeId);
      const sidecar = this.sidecarFor(node);
      if (this.selectionMode === 'component') {
        return { nodeId, entityId: null, mode: 'component', entity: null, ...shared(nodeId, null, null, visibleMeshHit.point) };
      }
      if (this.selectionMode === 'solid') {
        const solid = sidecar?.entities.find((item) => item.kind === 'solid') ?? null;
        return { nodeId, entityId: solid?.entity_id ?? null, mode: 'solid', entity: solid, ...shared(nodeId, null, solid?.entity_id ?? null, visibleMeshHit.point) };
      }
      if (typeof visibleMeshHit.faceIndex !== 'number') return null;
      const triangleOffset = visibleMeshHit.faceIndex * 3;
      const entityId = sidecar?.face_groups.find((group: FaceGroup) => triangleOffset >= group.first_index && triangleOffset < group.first_index + group.index_count)?.entity_id;
      if (!entityId) return null;
      return { nodeId, entityId, mode: 'face', entity: this.entityFor(nodeId, entityId), ...shared(nodeId, 'face', entityId, visibleMeshHit.point) };
    }

    const mode = this.selectionMode;
    const maxScreenDistance = mode === 'edge' ? PICK_EDGE_SCREEN_TOLERANCE_PX : PICK_VERTEX_SCREEN_TOLERANCE_PX;
    const surfaceRay = new THREE.Raycaster();
    const visibleCheck = (object: THREE.Object3D) => this.isEffectivelyVisible(object);
    let visibleModelMeshes: THREE.Mesh[] | null = null;
    let best: { nodeId: string; entityId: string; point: THREE.Vector3; screenDistance: number; depth: number; key: string } | null = null;
    for (const hit of hits) {
      if (mode === 'edge' ? !(hit.object instanceof THREE.LineSegments) : !(hit.object instanceof THREE.Points)) continue;
      const nodeId = hit.object.userData.nodeId as string;
      const node = this.engine.nodes.find((item) => item.node_id === nodeId);
      const sidecar = this.sidecarFor(node);
      let entityId: string | undefined;
      let point: THREE.Vector3;
      if (mode === 'edge' && hit.object instanceof THREE.LineSegments) {
        entityId = this.edgeEntityIdForHit(hit, sidecar);
        if (!entityId || !this.isEdgePickable(entityId, sidecar)) continue;
        const resolved = resolveClippedEdgeHitPoint(this.raycaster.ray, hit.object, hit, clip);
        if (!resolved) continue;
        point = resolved;
      } else if (mode === 'vertex' && hit.object instanceof THREE.Points && typeof hit.index === 'number') {
        entityId = hit.object.userData.vertexEntityIds?.[hit.index];
        if (!entityId) continue;
        point = vertexWorldPoint(hit.object, hit.index);
        if (!sectionClipKeepsPoint(clip, nodeId, point)) continue;
      } else {
        continue;
      }

      const { screenDistance, projected } = screenDistancePx(point, camera, this.pointer, bounds.width, bounds.height);
      if (screenDistance > maxScreenDistance) continue;
      rayThrough(surfaceRay, new THREE.Vector2(projected.x, projected.y), camera);
      const depth = point.clone().sub(surfaceRay.ray.origin).dot(surfaceRay.ray.direction);
      if (!Number.isFinite(depth) || depth <= 0) continue;
      visibleModelMeshes ??= collectVisibleModelMeshes(modelRoot, visibleCheck);
      const occluder = nearestVisibleSurfaceOnRoot(modelRoot, surfaceRay.ray, {
        clip,
        precollectedMeshes: visibleModelMeshes,
      });
      if (occluder) {
        const occluderDepth = occluder.sub(surfaceRay.ray.origin).dot(surfaceRay.ray.direction);
        if (occluderDepth + MEASUREMENT_OCCLUSION_DEPTH_TOLERANCE_M < depth) continue;
      }
      const candidateKey = JSON.stringify([nodeId, mode, entityId]);
      if (
        !best ||
        screenDistance < best.screenDistance ||
        (screenDistance === best.screenDistance && (depth < best.depth || (depth === best.depth && candidateKey.localeCompare(best.key) < 0)))
      ) {
        best = { nodeId, entityId, point, screenDistance, depth, key: candidateKey };
      }
    }
    // the intersection that passed the checks above is the one returned: never look the list up again
    if (!best) return null;
    return {
      nodeId: best.nodeId,
      entityId: best.entityId,
      mode,
      entity: this.entityFor(best.nodeId, best.entityId),
      ...shared(best.nodeId, mode, best.entityId, best.point),
    };
  }

  /** Candidates for the measurement tool. Both hover and commit use this query. */
  pickMeasurementCandidates(event: PointerEvent): MeasurementCandidate[] {
    this.pointerRay(event);
    const bounds = this.engine.domElement.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return [];

    const { camera, modelRoot } = this.engine;
    modelRoot.updateMatrixWorld(true);
    const thresholds = computePickThresholds(camera, modelRoot, bounds.height);
    if (!thresholds) return [];
    this.raycaster.params.Line.threshold = thresholds.lineThreshold;
    this.raycaster.params.Points.threshold = thresholds.pointsThreshold;
    const clip = this.activeSectionClip();
    const visibleCheck = (object: THREE.Object3D) => this.isEffectivelyVisible(object);
    const positionVisible = (nodeId: string, point: THREE.Vector3) =>
      sectionClipKeepsPoint(clip, nodeId, point) && (this.measurementPositionVisible?.(nodeId, point) ?? true);
    const meshIsVisible = (hit: THREE.Intersection) => {
      const nodeId: unknown = hit.object.userData.nodeId;
      return hit.object instanceof THREE.Mesh && this.isEffectivelyPickable(hit.object) &&
        typeof nodeId === 'string' && positionVisible(nodeId, hit.point);
    };
    const hits = this.raycaster.intersectObjects(modelRoot.children, true);
    const visibleFace = hits.find(meshIsVisible);
    const surfaceRay = new THREE.Raycaster();
    let visibleModelMeshes: THREE.Mesh[] | null = null;
    const results: MeasurementCandidate[] = [];
    const nodes = new Map(this.nodes.map((node) => [node.node_id, node]));
    for (const hit of hits) {
      const object = hit.object;
      if (!this.isEffectivelyPickable(object)) continue;
      const nodeId = object.userData.nodeId as string | undefined;
      const node = nodeId === undefined ? undefined : nodes.get(nodeId);
      if (!node || this.isLooseSurface(node.node_id) || node.definition_kind !== 'single_solid') continue;
      const sidecar = this.sidecarFor(node);
      let kind: MeasurementCandidate['kind'];
      let entityId: string | undefined;
      let point = hit.point;
      if (object instanceof THREE.Points && hit.index !== undefined && object.userData.vertexEntityIds) {
        kind = 'vertex';
        entityId = object.userData.vertexEntityIds[hit.index];
        point = vertexWorldPoint(object, hit.index);
      } else if (object instanceof THREE.LineSegments) {
        kind = 'edge';
        entityId = this.edgeEntityIdForHit(hit, sidecar);
        if (!this.isEdgePickable(entityId, sidecar)) continue;
        const resolved = resolveClippedEdgeHitPoint(this.raycaster.ray, object, hit, clip);
        if (!resolved) continue;
        point = resolved;
      } else if (hit === visibleFace && typeof hit.faceIndex === 'number') {
        kind = 'face';
        const index = hit.faceIndex * 3;
        entityId = sidecar?.face_groups.find((group) => index >= group.first_index && index < group.first_index + group.index_count)?.entity_id;
      } else {
        continue;
      }
      if (!entityId || !positionVisible(node.node_id, point)) continue;

      const { screenDistance, projected } = screenDistancePx(point, camera, this.pointer, bounds.width, bounds.height);
      if (kind !== 'face' && screenDistance > (kind === 'vertex' ? PICK_VERTEX_SCREEN_TOLERANCE_PX : PICK_EDGE_SCREEN_TOLERANCE_PX)) continue;
      // Use the candidate's own projected ray, rather than the cursor's surface hit.
      rayThrough(surfaceRay, new THREE.Vector2(projected.x, projected.y), camera);
      const depth = point.clone().sub(surfaceRay.ray.origin).dot(surfaceRay.ray.direction);
      if (!Number.isFinite(depth) || depth <= 0) continue;
      if (kind !== 'face') {
        visibleModelMeshes ??= collectVisibleModelMeshes(modelRoot, visibleCheck);
        const occluder = nearestVisibleSurfaceOnRoot(modelRoot, surfaceRay.ray, {
          clip,
          extraPointVisible: this.measurementPositionVisible,
          precollectedMeshes: visibleModelMeshes,
        });
        if (occluder) {
          const occluderDepth = occluder.sub(surfaceRay.ray.origin).dot(surfaceRay.ray.direction);
          if (occluderDepth + MEASUREMENT_OCCLUSION_DEPTH_TOLERANCE_M < depth) continue;
        }
      }
      // the shared hit is built from this very candidate, so what a tool is offered is what it gets
      const shared = buildInspectionHit(this.engine, node.node_id, kind, entityId, point);
      results.push({
        nodeId: node.node_id, entityId, kind, instanceLabel: node.display_name,
        pointWorld: [point.x, point.y, point.z], screenDistance, depth,
        ...(shared ? { hit: shared } : {}),
      });
    }
    return results;
  }

  /** The shared hit under a pointer event (E-04): the first candidate of the measurement query (a vertex before an edge
   * before a face, then the nearest on screen), so a tool and the measurement agree on what a click means.  null when
   * nothing bound is under the pointer. */
  pickInspectionHit(event: PointerEvent): InspectionHit | null {
    // the first candidate or nothing: an unbound part in front is not skipped for a bound one behind it
    return measurementCandidates(this.pickMeasurementCandidates(event), emptyMeasurementSelection())[0]?.hit ?? null;
  }

  /** A click handler for setInspectionTool that hands *receiver* each shared hit once; a click on nothing bound is
   * consumed and goes nowhere (the tool still owns the viewport). */
  inspectionHitReceiver(receiver: InspectionPickReceiver): (event: PointerEvent) => void {
    return (event) => {
      const hit = this.pickInspectionHit(event);
      if (hit) receiver(hit);
    };
  }

  /** Whether *hit* was made in the scene on screen now and its node still is that instance.  A tool holding a hit
   * checks this before it sends the hit on (a model swap or a clear makes every older hit stale). */
  isHitCurrent(hit: InspectionHit): boolean {
    return hit.sceneGeneration === this.engine.sceneGeneration &&
      this.engine.nodeOccurrence(hit.nodeId)?.occurrenceKey === hit.occurrenceKey;
  }

  /** A node's assembled and display matrices and the model root's now (fresh copies), for re-projecting a local point
   * with scene/explode-pose.ts or lib/annotation-anchor.ts; null for a node not on screen. */
  inspectionPose(nodeId: string): NodeInspectionPose | null {
    return nodeInspectionPose(this.engine, nodeId);
  }

  /** The node on screen that is instance *occurrenceKey* (a saved record names instances, not nodes); null when no
   * node is, or more than one claims the key (never guessed). */
  nodeIdForOccurrence(occurrenceKey: string): string | null {
    const found = this.engine.nodes.filter((node) => this.engine.nodeOccurrence(node.node_id)?.occurrenceKey === occurrenceKey);
    return found.length === 1 ? found[0].node_id : null;
  }

  private edgeEntityIdForHit(hit: THREE.Intersection, sidecar: EntitySidecar | null): string | undefined {
    if (!(hit.object instanceof THREE.LineSegments) || typeof hit.index !== 'number' || !sidecar) return undefined;
    return sidecar.edge_groups.find((group: FaceGroup) => hit.index! >= group.first_index && hit.index! < group.first_index + group.index_count)?.entity_id;
  }

  /** The model's B-rep vertices in the world frame, in mm (what a sketch snaps to once projected onto its plane). */
  modelVertices(): [number, number, number][] {
    this.engine.modelRoot.updateMatrixWorld(true);
    const seen = new Set<string>();
    const out: [number, number, number][] = [];
    const point = new THREE.Vector3();
    this.engine.modelRoot.traverse((object) => {
      if (!(object instanceof THREE.Points) || !Array.isArray(object.userData.vertexEntityIds)) return;
      const position = object.geometry.getAttribute('position');
      for (let i = 0; i < position.count; i++) {
        point.fromBufferAttribute(position, i).applyMatrix4(object.matrixWorld).multiplyScalar(1000);
        const key = `${Math.round(point.x * 100)}:${Math.round(point.y * 100)}:${Math.round(point.z * 100)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push([point.x, point.y, point.z]);
      }
    });
    return out;
  }

  /** A face of the model as the viewport draws it: its area-weighted centroid (mm, world) and outward normal, from its
   * triangles (null when the node or face is not on screen).  Immediate: no kernel round trip. */
  faceFrameMm(nodeId: string, entityId: string): { centroid: [number, number, number]; normal: [number, number, number] } | null {
    const object = this.engine.nodeObject(nodeId);
    const node = this.engine.nodes.find((item) => item.node_id === nodeId);
    const group = this.engine.sidecarFor(node)?.face_groups.find((item: FaceGroup) => item.entity_id === entityId);
    let mesh: THREE.Mesh | null = null;
    object?.traverse((child) => {
      if (!mesh && child instanceof THREE.Mesh && child.name === 'cad-faces') mesh = child;
    });
    if (!group || !mesh) return null;
    const faces = mesh as THREE.Mesh;
    faces.updateWorldMatrix(true, false);
    const position = faces.geometry.getAttribute('position');
    const index = faces.geometry.index;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    const centroid = new THREE.Vector3(), normal = new THREE.Vector3(), cross = new THREE.Vector3();
    let area = 0;
    for (let i = group.first_index; i + 2 < group.first_index + group.index_count; i += 3) {
      const at = (k: number) => (index ? index.getX(k) : k);
      a.fromBufferAttribute(position, at(i)).applyMatrix4(faces.matrixWorld);
      b.fromBufferAttribute(position, at(i + 1)).applyMatrix4(faces.matrixWorld);
      c.fromBufferAttribute(position, at(i + 2)).applyMatrix4(faces.matrixWorld);
      cross.subVectors(b, a).cross(c.clone().sub(a));
      const twice = cross.length();
      if (twice === 0) continue;
      area += twice;
      normal.add(cross);
      centroid.addScaledVector(a.clone().add(b).add(c), twice / 3);
    }
    if (area === 0) return null;
    centroid.divideScalar(area).multiplyScalar(1000);
    normal.normalize();
    return { centroid: [centroid.x, centroid.y, centroid.z], normal: [normal.x, normal.y, normal.z] };
  }

  /** The model's bounding box in the world frame, mm ([min, max]), or null for an empty scene. */
  modelBoundsMm(): { min: [number, number, number]; max: [number, number, number] } | null {
    this.engine.modelRoot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.engine.modelRoot);
    if (box.isEmpty()) return null;
    return { min: [box.min.x * 1000, box.min.y * 1000, box.min.z * 1000], max: [box.max.x * 1000, box.max.y * 1000, box.max.z * 1000] };
  }

  // -- highlight + marks -------------------------------------------------------

  private attachOverlay(source: THREE.Object3D, overlay: THREE.Object3D): THREE.Object3D {
    this.engine.invalidate();
    overlay.name = 'entity-overlay';
    overlay.userData.pickable = false;
    // Overlays composite in the post-AO edge pass (see BRepRenderer): their
    // color must not be darkened by ambient occlusion.
    overlay.layers.set(OVERLAY_LAYER);
    overlay.renderOrder = 10;
    overlay.matrix.copy(source.matrix);
    overlay.matrixAutoUpdate = false;
    overlay.visible = source.visible;
    source.parent?.add(overlay);
    return overlay;
  }

  buildEntityOverlays(nodeId: string, entityId: string | null, color: string, opacity = 0.72): THREE.Object3D[] {
    const object = this.engine.nodeObject(nodeId);
    const node = this.engine.nodes.find((item) => item.node_id === nodeId);
    const sidecar = this.engine.sidecarFor(node);
    if (!object || !sidecar) return [];
    const overlays: THREE.Object3D[] = [];
    const entityGroup = entityId ? sidecar.face_groups.find((group: FaceGroup) => group.entity_id === entityId) : undefined;
    const edgeGroup = entityId ? sidecar.edge_groups.find((group: FaceGroup) => group.entity_id === entityId) : undefined;
    // The entity's own record says its kind; an id the sidecar does not list is read from its end (`<kind>/<token>`):
    // the definition and body segments before it are names the notebook chose and may read `face` or `solid`.
    const kindOf = (id: string | null | undefined) =>
      id ? sidecar.entities.find((item) => item.entity_id === id)?.kind ?? entityKindAndToken(id)?.kind : undefined;
    const isSolid = kindOf(entityId) === 'solid';
    const isVertex = kindOf(entityId) === 'vertex';
    object.traverse((child: THREE.Object3D) => {
      if (overlays.length || !this.isEffectivelyVisible(child) || !(child instanceof THREE.Mesh || child instanceof THREE.LineSegments || child instanceof THREE.Points)) return;
      const source = child as THREE.Mesh | THREE.LineSegments | THREE.Points;
      const range = entityGroup || edgeGroup;
      if (!range && !isVertex && !isSolid) return;
      if (entityGroup && !(source instanceof THREE.Mesh)) return;
      if (edgeGroup && !entityGroup && !(source instanceof THREE.LineSegments)) return;
      if (isVertex && !source.userData.vertexEntityIds?.includes(entityId!)) return;
      if (source instanceof THREE.LineSegments && range) {
        const lineGeometry = new LineSegmentsGeometry();
        const positions: number[] = [];
        const index = source.geometry.index;
        const position = source.geometry.getAttribute('position');
        for (let offset = range.first_index; offset < range.first_index + range.index_count; offset += 2) {
          const a = index ? index.getX(offset) : offset;
          const b = index ? index.getX(offset + 1) : offset + 1;
          positions.push(position.getX(a), position.getY(a), position.getZ(a), position.getX(b), position.getY(b), position.getZ(b));
        }
        lineGeometry.setPositions(positions);
        const material = new LineMaterial({ color, linewidth: 5, worldUnits: false, transparent: true, opacity: 1, depthTest: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
        material.resolution.set(this.engine.domElement.clientWidth, this.engine.domElement.clientHeight);
        overlays.push(this.attachOverlay(source, new LineSegments2(lineGeometry, material)));
      } else if (source instanceof THREE.Points) {
        // the picked vertex as a 16 px dot (a sprite: WebGPU points are one pixel wide)
        const vertexIndex = source.userData.vertexEntityIds.indexOf(entityId!);
        const position = source.geometry.getAttribute('position');
        const one = new THREE.BufferAttribute(new Float32Array([position.getX(vertexIndex), position.getY(vertexIndex), position.getZ(vertexIndex)]), 3);
        overlays.push(this.attachOverlay(source, pointSprites(one, { color, size: 16 })));
      } else {
        const geometry = source.geometry.clone();
        if (range) geometry.setDrawRange(range.first_index, range.index_count);
        // Depth-tested so highlights hide behind the body like real geometry;
        // the polygon offset keeps the overlay from z-fighting its own face.
        overlays.push(this.attachOverlay(source, new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: isSolid ? opacity * 0.55 : opacity, depthTest: true, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }))));
      }
    });
    return overlays;
  }

  addMark(nodeId: string, entityId: string | null, color: string): void {
    const key = `${nodeId}::${entityId ?? 'component'}`;
    if (this.marks.some((mark) => mark.key === key)) return;
    const overlays = this.buildEntityOverlays(nodeId, entityId, color);
    if (overlays.length) this.marks.push({ key, color, overlays });
  }

  private rebuildMarks(): void {
    for (const mark of this.marks) {
      for (const overlay of mark.overlays) {
        overlay.parent?.remove(overlay);
        disposeObject(overlay);
      }
      const [nodeId, entity] = mark.key.split('::');
      mark.overlays = this.buildEntityOverlays(nodeId, entity === 'component' ? null : entity, mark.color);
    }
  }

  removeMark(key: string): void {
    const index = this.marks.findIndex((mark) => mark.key === key);
    if (index < 0) return;
    for (const overlay of this.marks[index].overlays) {
      overlay.parent?.remove(overlay);
      disposeObject(overlay);
    }
    this.marks.splice(index, 1);
  }

  clearMarks(): void {
    this.engine.invalidate();
    for (const mark of this.marks) {
      for (const overlay of mark.overlays) {
        overlay.parent?.remove(overlay);
        disposeObject(overlay);
      }
    }
    this.marks = [];
  }

  hasMark(nodeId: string, entityId: string | null): boolean {
    return this.marks.some((mark) => mark.key === `${nodeId}::${entityId ?? 'component'}`);
  }

  // -- single-target section clipping (S-02) -----------------------------------

  /** Clip one target node against a part-local CAD mm plane. */
  setSectionClip(input: SectionClipInput): SectionClipState {
    return this.engine.setSectionClip(input);
  }

  /** Re-derive the world clipping plane from the target node's current display matrix. */
  syncSectionTransform(nodeId?: string): SectionClipState | null {
    return this.engine.syncSectionTransform(nodeId);
  }

  /** Clear the active section clip and restore the target node's original materials and batching. */
  clearSectionClip(): void {
    this.engine.clearSectionClip();
  }

  /** Immutable snapshot of the active section clip, or null when inactive. */
  getSectionClip(): SectionClipState | null {
    return this.engine.getSectionClip();
  }

  /** Subscribe to section clip activation, plane/pose updates, and clearing. */
  onSectionClipChanged(listener: (state: SectionClipState | null) => void): () => void {
    return this.engine.onSectionClipChanged(listener);
  }

  // -- display options + camera + lifecycle --------------------------------------

  setEdgesVisible(visible: boolean): void {
    this.engine.invalidate();
    this.engine.setEdgesVisible(visible);
  }

  setSeamsVisible(visible: boolean): void {
    this.engine.invalidate();
    this.engine.setSeamsVisible(visible);
  }

  /** Recolor the scene for another theme without reloading it. */
  setTheme(theme: SceneTheme): void {
    this.engine.setTheme(theme);
  }

  setSSAO(enabled: boolean): void {
    this.engine.invalidate();
    this.engine.setSSAO(enabled);
  }

  frame(): void {
    this.engine.invalidate();
    this.engine.frame();
  }

  getCameraState(): CameraState {
    return this.engine.getCameraState();
  }

  /** Restore the saved projection (a record without one restores as perspective), framing and field of view within the current viewport. */
  setCameraState({ position, target, up, fov_deg, projection }: CameraState): void {
    this.engine.preferProjection(projection === 'orthographic', true);
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new Event(PROJECTION_CHANGED_EVENT));
    }
    this.rig.set({
      position: new THREE.Vector3(...position),
      target: new THREE.Vector3(...target),
      up: new THREE.Vector3(...up),
    }, fov_deg);
  }

  snapshotPng(): Promise<string | null> {
    return this.engine.snapshotPng();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.rig.cancelAnimation();
    this.unbindClick?.();
    this.unbindGeometry?.();
    this.annotations.dispose();
    this.sectionContours?.dispose();
    this.clearSectionClip();
    this.engine.dispose();
  }
}
