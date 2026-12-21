import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';

import {
  ANNOTATION_SAME_DEPTH_TOLERANCE_M,
  MEASUREMENT_OCCLUSION_DEPTH_TOLERANCE_M,
  PICK_EDGE_SCREEN_TOLERANCE_PX,
  PICK_VERTEX_SCREEN_TOLERANCE_PX,
  SECTION_GEOMETRY_PLANE_BIAS_M,
  clipSegmentToHalfSpace,
  closestPointOnSegmentToRay,
  collectVisibleModelMeshes,
  nearestVisibleSurfaceOnRoot,
  resolveClippedEdgeHitPoint,
  sectionClipKeepsPoint,
  sectionKeepsEntityInNode,
  type SectionClipPlaneLike,
} from './section-pick';
import type { EntitySidecar } from './scene2';

const MM = 1e-3;

function planeFromNormalAndOriginM(
  normal: [number, number, number],
  originM: [number, number, number],
): THREE.Plane {
  return new THREE.Plane().setFromNormalAndCoplanarPoint(
    new THREE.Vector3(...normal).normalize(),
    new THREE.Vector3(...originM),
  );
}

describe('section-pick tolerance separation and zero-bias probes (P0-1)', () => {
  it('keeps geometric boundary, screen tolerances, measurement occlusion, and IA-04 same-depth tolerances distinct', () => {
    expect(SECTION_GEOMETRY_PLANE_BIAS_M).toBe(0);
    expect(PICK_EDGE_SCREEN_TOLERANCE_PX).toBe(5);
    expect(PICK_VERTEX_SCREEN_TOLERANCE_PX).toBe(8);
    expect(MEASUREMENT_OCCLUSION_DEPTH_TOLERANCE_M).toBe(5e-6);
    expect(ANNOTATION_SAME_DEPTH_TOLERANCE_M).toBe(1e-6);
    expect(MEASUREMENT_OCCLUSION_DEPTH_TOLERANCE_M).not.toBe(ANNOTATION_SAME_DEPTH_TOLERANCE_M);
  });

  it('classifies -0.0005 / 0 / +0.0005 mm probes as clipped / kept / kept and swaps sides on flip while keeping zero', () => {
    const posClip: SectionClipPlaneLike = {
      nodeId: 'node/target',
      planeWorld: planeFromNormalAndOriginM([1, 0, 0], [0, 0, 0]),
    };
    const negClip: SectionClipPlaneLike = {
      nodeId: 'node/target',
      planeWorld: planeFromNormalAndOriginM([-1, 0, 0], [0, 0, 0]),
    };

    const probes = [-0.0005 * MM, 0, 0.0005 * MM].map((x) => new THREE.Vector3(x, 0.002, -0.003));
    expect(probes.map((p) => sectionClipKeepsPoint(posClip, 'node/target', p))).toEqual([false, true, true]);
    expect(probes.map((p) => sectionClipKeepsPoint(negClip, 'node/target', p))).toEqual([true, true, false]);

    // Non-target instances and inactive clips always keep all points.
    expect(probes.map((p) => sectionClipKeepsPoint(posClip, 'node/other', p))).toEqual([true, true, true]);
    expect(probes.map((p) => sectionClipKeepsPoint(null, 'node/target', p))).toEqual([true, true, true]);
  });
});

describe('cross-plane segment clipping and closest point resolution (P0-2)', () => {
  it('clips [-0.5, +0.5] mm to [0, +0.5] mm and picks the clipped endpoint from 0.1 mm on the clipped side', () => {
    const plane = planeFromNormalAndOriginM([1, 0, 0], [0, 0, 0]);
    const clip: SectionClipPlaneLike = { nodeId: 'node/bar', planeWorld: plane };

    const a = new THREE.Vector3(-0.5 * MM, 0, 0);
    const b = new THREE.Vector3(0.5 * MM, 0, 0);
    const retained = clipSegmentToHalfSpace(a, b, plane);
    expect(retained).not.toBeNull();
    expect(retained![0].x).toBeCloseTo(0, 12);
    expect(retained![1].x).toBeCloseTo(0.5 * MM, 12);
    expect(sectionClipKeepsPoint(clip, 'node/bar', retained![0])).toBe(true);

    // Ray 0.1 mm into the clipped side; effective tolerance 0.2 mm accepts the clipped endpoint at x = 0.
    const nearClippedRay = new THREE.Ray(new THREE.Vector3(-0.1 * MM, 0, 0.1), new THREE.Vector3(0, 0, -1));
    const nearClosest = closestPointOnSegmentToRay(nearClippedRay, retained![0], retained![1]);
    expect(nearClosest.pointOnSegment.x).toBeCloseTo(0, 12);
    expect(Math.sqrt(nearClosest.distanceSq)).toBeCloseTo(0.1 * MM, 12);
    expect(Math.sqrt(nearClosest.distanceSq)).toBeLessThanOrEqual(0.2 * MM);

    // Ray 0.3 mm into the clipped side exceeds the 0.2 mm tolerance.
    const farClippedRay = new THREE.Ray(new THREE.Vector3(-0.3 * MM, 0, 0.1), new THREE.Vector3(0, 0, -1));
    const farClosest = closestPointOnSegmentToRay(farClippedRay, retained![0], retained![1]);
    expect(farClosest.pointOnSegment.x).toBeCloseTo(0, 12);
    expect(Math.sqrt(farClosest.distanceSq)).toBeCloseTo(0.3 * MM, 12);
    expect(Math.sqrt(farClosest.distanceSq)).toBeGreaterThan(0.2 * MM);

    // Flipped plane retains [-0.5, 0] mm.
    const flipped = planeFromNormalAndOriginM([-1, 0, 0], [0, 0, 0]);
    const flippedRetained = clipSegmentToHalfSpace(a, b, flipped);
    expect(flippedRetained).not.toBeNull();
    expect(flippedRetained![0].x).toBeCloseTo(-0.5 * MM, 12);
    expect(flippedRetained![1].x).toBeCloseTo(0, 12);
  });

  it('keeps oblique plane intersection endpoints on the s >= 0 side without IEEE-754 sign flip', () => {
    const plane = planeFromNormalAndOriginM([1, 2, 3], [0.007, -0.003, 0.011]);
    const clip: SectionClipPlaneLike = { nodeId: 'node/oblique', planeWorld: plane };
    const a = new THREE.Vector3(-0.05, -0.07, -0.03);
    const b = new THREE.Vector3(0.08, 0.09, 0.06);
    const clipped = clipSegmentToHalfSpace(a, b, plane);
    expect(clipped).not.toBeNull();
    expect(sectionClipKeepsPoint(clip, 'node/oblique', clipped![0])).toBe(true);
    expect(sectionClipKeepsPoint(clip, 'node/oblique', clipped![1])).toBe(true);
    expect(Math.abs(plane.distanceToPoint(clipped![0]))).toBeLessThan(1e-12);
  });

  it('returns null when an entire segment is clipped and resolves indexed LineSegments hits to the clipped endpoint', () => {
    const plane = planeFromNormalAndOriginM([1, 0, 0], [0, 0, 0]);
    const clip: SectionClipPlaneLike = { nodeId: 'node/bar', planeWorld: plane };
    expect(clipSegmentToHalfSpace(new THREE.Vector3(-2 * MM, 0, 0), new THREE.Vector3(-0.1 * MM, 0, 0), plane)).toBeNull();

    // Indexed LineSegments with one crossing segment [0 -> 1] and one fully clipped segment [2 -> 3].
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      -0.5 * MM, 0, 0,
      0.5 * MM, 0, 0,
      -2 * MM, 0, 0,
      -1 * MM, 0, 0,
    ], 3));
    geometry.setIndex([0, 1, 2, 3]);
    const line = new THREE.LineSegments(geometry);
    line.userData.nodeId = 'node/bar';
    line.updateMatrixWorld(true);

    const ray = new THREE.Ray(new THREE.Vector3(-0.1 * MM, 0, 0.1), new THREE.Vector3(0, 0, -1));
    const crossingHit = { object: line, index: 0, point: new THREE.Vector3(-0.1 * MM, 0, 0), distance: 0.1 } as THREE.Intersection;
    const resolved = resolveClippedEdgeHitPoint(ray, line, crossingHit, clip);
    expect(resolved).not.toBeNull();
    expect(resolved!.x).toBeCloseTo(0, 12);

    const clippedHit = { object: line, index: 2, point: new THREE.Vector3(-1.5 * MM, 0, 0), distance: 0.1 } as THREE.Intersection;
    expect(resolveClippedEdgeHitPoint(ray, line, clippedHit, clip)).toBeNull();
  });
});

describe('nearestVisibleSurfaceOnRoot occlusion and IA-04 fixed depth contrast (P0-3 / P0-4)', () => {
  it('ignores clipped outer shell, hits DoubleSide interior wall, excludes overlays, and normalizes ray direction copies', () => {
    const modelRoot = new THREE.Group();

    // Hollow clipped target: outer front face at z = +0.02 (clipped away by z <= 0), inner back wall at z = -0.01 (DoubleSide).
    const shellGeo = new THREE.PlaneGeometry(0.05, 0.05);
    const frontMesh = new THREE.Mesh(shellGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    frontMesh.position.set(0, 0, 0.02);
    frontMesh.userData.nodeId = 'node/hollow';

    // Inner back wall facing away from camera (+Z ray looking toward -Z hits its backface, visible because S-02 clones DoubleSide).
    const innerBack = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.05), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    innerBack.position.set(0, 0, -0.01);
    innerBack.rotation.y = Math.PI; // normal points -Z (backface toward camera at +Z)
    innerBack.userData.nodeId = 'node/hollow';

    // Behind-target unclipped solid at z = -0.05.
    const behind = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.05), new THREE.MeshBasicMaterial({ side: THREE.FrontSide }));
    behind.position.set(0, 0, -0.05);
    behind.userData.nodeId = 'node/behind';

    // Unpickable overlay / handle / helper frame in front of everything at z = +0.05.
    const helper = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.05), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    helper.position.set(0, 0, 0.05);
    helper.userData.nodeId = 'node/hollow';
    helper.userData.pickable = false;

    const entityOverlay = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.05), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    entityOverlay.name = 'entity-overlay';
    entityOverlay.position.set(0, 0, 0.04);
    entityOverlay.userData.nodeId = 'node/hollow';

    const untaggedHelper = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.05), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    untaggedHelper.position.set(0, 0, 0.03);

    // Overlay-layer helper mesh without `pickable = false` must still be excluded from model surface occlusion.
    const overlayLayerMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.05), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    overlayLayerMesh.position.set(0, 0, 0.045);
    overlayLayerMesh.layers.set(2);
    overlayLayerMesh.userData.nodeId = 'node/hollow';

    modelRoot.add(frontMesh, innerBack, behind, helper, entityOverlay, untaggedHelper, overlayLayerMesh);

    // Non-unit ray direction (0, 0, -5) must be normalized internally without mutating the caller's ray.
    const rawRay = new THREE.Ray(new THREE.Vector3(0, 0, 0.1), new THREE.Vector3(0, 0, -5));

    // Unclipped: hits frontMesh at z = +0.02 (all overlays/helpers ignored).
    const unclippedHit = nearestVisibleSurfaceOnRoot(modelRoot, rawRay, { clip: null });
    expect(unclippedHit).not.toBeNull();
    expect(unclippedHit!.z).toBeCloseTo(0.02, 9);
    expect(rawRay.direction.z).toBe(-5);

    // Clipped target (keep z <= 0): outer front face at +0.02 is clipped, ray hits DoubleSide inner back wall at -0.01 (not `behind` at -0.05).
    const clipKeepNegZ: SectionClipPlaneLike = {
      nodeId: 'node/hollow',
      planeWorld: planeFromNormalAndOriginM([0, 0, -1], [0, 0, 0]),
    };
    const innerHit = nearestVisibleSurfaceOnRoot(modelRoot, rawRay, { clip: clipKeepNegZ });
    expect(innerHit).not.toBeNull();
    expect(innerHit!.z).toBeCloseTo(-0.01, 9);

    // Clip past the entire hollow part (keep z <= -0.02): neither front nor inner wall remains -> hits unclipped `behind` at -0.05.
    const clipPastHollow: SectionClipPlaneLike = {
      nodeId: 'node/hollow',
      planeWorld: planeFromNormalAndOriginM([0, 0, -1], [0, 0, -0.02]),
    };
    const behindHit = nearestVisibleSurfaceOnRoot(modelRoot, rawRay, { clip: clipPastHollow });
    expect(behindHit).not.toBeNull();
    expect(behindHit!.z).toBeCloseTo(-0.05, 9);
  });

  it('reproduces the fixed orthographic same-depth contrast at z = 0, 0.5e-6, and 2e-6 m', () => {
    const origin = new THREE.Vector3(0, 0, 1);
    const dir = new THREE.Vector3(0, 0, -1);
    const anchor = new THREE.Vector3(0, 0, 0);
    const anchorT = anchor.clone().sub(origin).dot(dir); // 1.0 m
    const ray = new THREE.Ray(origin, dir);

    const evaluate = (surfaceZ: number) => {
      const root = new THREE.Group();
      const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), new THREE.MeshBasicMaterial({ side: THREE.FrontSide }));
      plate.position.set(0, 0, surfaceZ);
      plate.userData.nodeId = 'node/contrast';
      root.add(plate);
      const surface = nearestVisibleSurfaceOnRoot(root, ray, { clip: null })!;
      const surfaceT = surface.clone().sub(origin).dot(dir);
      const delta = anchorT - surfaceT;
      return {
        surfaceZ: surface.z,
        delta,
        visibleForAnnotation: delta <= ANNOTATION_SAME_DEPTH_TOLERANCE_M,
      };
    };

    const atZero = evaluate(0);
    const atHalfMicron = evaluate(0.5e-6);
    const atTwoMicrons = evaluate(2e-6);

    expect(atZero.surfaceZ).toBeCloseTo(0, 12);
    expect(atZero.delta).toBeCloseTo(0, 12);
    expect(atZero.visibleForAnnotation).toBe(true);

    expect(atHalfMicron.surfaceZ).toBeCloseTo(0.5e-6, 12);
    expect(atHalfMicron.delta).toBeCloseTo(0.5e-6, 12);
    expect(atHalfMicron.visibleForAnnotation).toBe(true);

    expect(atTwoMicrons.surfaceZ).toBeCloseTo(2e-6, 12);
    expect(atTwoMicrons.delta).toBeCloseTo(2e-6, 12);
    expect(atTwoMicrons.visibleForAnnotation).toBe(false);
  });

  it('reuses precollected visible model meshes without repeating updateMatrixWorld or changing hits', () => {
    const modelRoot = new THREE.Group();
    const front = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.05), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    front.position.set(0, 0, 0.02);
    front.userData.nodeId = 'node/front';

    const back = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.05), new THREE.MeshBasicMaterial({ side: THREE.FrontSide }));
    back.position.set(0, 0, -0.02);
    back.userData.nodeId = 'node/back';

    const overlay = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.05), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    overlay.position.set(0, 0, 0.05);
    overlay.layers.set(2);
    overlay.userData.nodeId = 'node/front';

    modelRoot.add(front, back, overlay);
    modelRoot.updateMatrixWorld(true);

    const precollected = collectVisibleModelMeshes(modelRoot);
    expect(precollected).toEqual([front, back]);

    const ray = new THREE.Ray(new THREE.Vector3(0, 0, 0.1), new THREE.Vector3(0, 0, -1));
    const clipFront: SectionClipPlaneLike = {
      nodeId: 'node/front',
      planeWorld: planeFromNormalAndOriginM([0, 0, -1], [0, 0, 0]),
    };

    const updateSpy = vi.spyOn(modelRoot, 'updateMatrixWorld');
    const precollectedUnclipped = nearestVisibleSurfaceOnRoot(modelRoot, ray, { clip: null, precollectedMeshes: precollected });
    const precollectedClipped = nearestVisibleSurfaceOnRoot(modelRoot, ray, { clip: clipFront, precollectedMeshes: precollected });
    expect(updateSpy).not.toHaveBeenCalled();

    const directUnclipped = nearestVisibleSurfaceOnRoot(modelRoot, ray, { clip: null });
    const directClipped = nearestVisibleSurfaceOnRoot(modelRoot, ray, { clip: clipFront });
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(precollectedUnclipped!.z).toBeCloseTo(directUnclipped!.z, 12);
    expect(precollectedClipped!.z).toBeCloseTo(directClipped!.z, 12);

    modelRoot.visible = false;
    expect(collectVisibleModelMeshes(modelRoot)).toEqual([]);
    expect(nearestVisibleSurfaceOnRoot(modelRoot, ray, { clip: null, precollectedMeshes: [] })).toBeNull();
  });
});

describe('sectionKeepsEntityInNode whole-entity retention (partial, full clip, invalid identity)', () => {
  function buildBarNode(): { node: THREE.Group; sidecar: EntitySidecar } {
    // 10 x 3 x 4 mm bar along X in [0, 0.010] m.
    const node = new THREE.Group();
    node.userData.nodeId = 'node/bar';

    const faceGeo = new THREE.BufferGeometry();
    faceGeo.setAttribute('position', new THREE.Float32BufferAttribute([
      // Face left (x = 0): indices 0,1,2
      0, 0, 0, 0, 0.003, 0, 0, 0, 0.004,
      // Face top (z = 4mm, spanning x in [0, 10mm]): indices 3,4,5
      0, 0, 0.004, 0.010, 0, 0.004, 0, 0.003, 0.004,
    ], 3));
    faceGeo.setIndex([0, 1, 2, 3, 4, 5]);
    const mesh = new THREE.Mesh(faceGeo, new THREE.MeshBasicMaterial());
    mesh.name = 'cad-faces';
    mesh.userData.nodeId = 'node/bar';
    node.add(mesh);

    const edgeGeo = new THREE.BufferGeometry();
    edgeGeo.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0,
      0.010, 0, 0,
      0, 0.003, 0,
      0, 0.003, 0.004,
    ], 3));
    edgeGeo.setIndex([0, 1, 2, 3]);
    const lines = new THREE.LineSegments(edgeGeo);
    lines.name = 'cad-edge-pick';
    lines.userData.nodeId = 'node/bar';
    node.add(lines);

    const vertexGeo = new THREE.BufferGeometry();
    vertexGeo.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0,
      0.010, 0, 0,
    ], 3));
    const points = new THREE.Points(vertexGeo);
    points.userData.nodeId = 'node/bar';
    points.userData.vertexEntityIds = ['entity/bar/vertex/v0', 'entity/bar/vertex/v1'];
    node.add(points);

    const sidecar: EntitySidecar = {
      schema_version: '2.0',
      edge_asset_id: 'edges',
      entities: [
        { entity_id: 'entity/bar/face/left', kind: 'face', label: null, properties: {} },
        { entity_id: 'entity/bar/face/top', kind: 'face', label: null, properties: {} },
        { entity_id: 'entity/bar/edge/long', kind: 'edge', label: null, properties: {} },
        { entity_id: 'entity/bar/edge/left_short', kind: 'edge', label: null, properties: {} },
        { entity_id: 'entity/bar/vertex/v0', kind: 'vertex', label: null, properties: {} },
        { entity_id: 'entity/bar/vertex/v1', kind: 'vertex', label: null, properties: {} },
      ],
      face_groups: [
        { entity_id: 'entity/bar/face/left', first_index: 0, index_count: 3 },
        { entity_id: 'entity/bar/face/top', first_index: 3, index_count: 3 },
      ],
      edge_groups: [
        { entity_id: 'entity/bar/edge/long', first_index: 0, index_count: 2 },
        { entity_id: 'entity/bar/edge/left_short', first_index: 2, index_count: 2 },
      ],
    };

    return { node, sidecar };
  }

  it('distinguishes partially retained long edge from fully clipped entities and from a clipped click point', () => {
    const { node, sidecar } = buildBarNode();
    // Clip at x = 6 mm keeping +X: previous click point at x = 2 mm is clipped, but the long edge [0, 10] still keeps [6, 10].
    const clipX6: SectionClipPlaneLike = {
      nodeId: 'node/bar',
      planeWorld: planeFromNormalAndOriginM([1, 0, 0], [0.006, 0, 0]),
    };

    expect(sectionClipKeepsPoint(clipX6, 'node/bar', new THREE.Vector3(0.002, 0, 0))).toBe(false);
    expect(sectionKeepsEntityInNode({ clip: clipX6, nodeId: 'node/bar', kind: 'edge', entityId: 'entity/bar/edge/long', nodeObject: node, sidecar })).toBe(true);
    expect(sectionKeepsEntityInNode({ clip: clipX6, nodeId: 'node/bar', kind: 'edge', entityId: 'entity/bar/edge/left_short', nodeObject: node, sidecar })).toBe(false);
    expect(sectionKeepsEntityInNode({ clip: clipX6, nodeId: 'node/bar', kind: 'face', entityId: 'entity/bar/face/top', nodeObject: node, sidecar })).toBe(true);
    expect(sectionKeepsEntityInNode({ clip: clipX6, nodeId: 'node/bar', kind: 'face', entityId: 'entity/bar/face/left', nodeObject: node, sidecar })).toBe(false);
    expect(sectionKeepsEntityInNode({ clip: clipX6, nodeId: 'node/bar', kind: 'vertex', entityId: 'entity/bar/vertex/v0', nodeObject: node, sidecar })).toBe(false);
    expect(sectionKeepsEntityInNode({ clip: clipX6, nodeId: 'node/bar', kind: 'vertex', entityId: 'entity/bar/vertex/v1', nodeObject: node, sidecar })).toBe(true);

    // Push plane to x = 11 mm: now the entire long edge and top face are clipped.
    const clipX11: SectionClipPlaneLike = {
      nodeId: 'node/bar',
      planeWorld: planeFromNormalAndOriginM([1, 0, 0], [0.011, 0, 0]),
    };
    expect(sectionKeepsEntityInNode({ clip: clipX11, nodeId: 'node/bar', kind: 'edge', entityId: 'entity/bar/edge/long', nodeObject: node, sidecar })).toBe(false);
    expect(sectionKeepsEntityInNode({ clip: clipX11, nodeId: 'node/bar', kind: 'face', entityId: 'entity/bar/face/top', nodeObject: node, sidecar })).toBe(false);
  });

  it('returns true for valid entities when unclipped or targeting another node, and null for missing/mismatched identities', () => {
    const { node, sidecar } = buildBarNode();
    const otherClip: SectionClipPlaneLike = {
      nodeId: 'node/other',
      planeWorld: planeFromNormalAndOriginM([1, 0, 0], [0.05, 0, 0]),
    };

    expect(sectionKeepsEntityInNode({ clip: null, nodeId: 'node/bar', kind: 'edge', entityId: 'entity/bar/edge/long', nodeObject: node, sidecar })).toBe(true);
    expect(sectionKeepsEntityInNode({ clip: otherClip, nodeId: 'node/bar', kind: 'edge', entityId: 'entity/bar/edge/left_short', nodeObject: node, sidecar })).toBe(true);

    // Invalid / missing identities return null even when unclipped.
    expect(sectionKeepsEntityInNode({ clip: null, nodeId: 'node/bar', kind: 'edge', entityId: 'entity/bar/edge/missing', nodeObject: node, sidecar })).toBeNull();
    expect(sectionKeepsEntityInNode({ clip: null, nodeId: 'node/bar', kind: 'face', entityId: 'entity/bar/edge/long', nodeObject: node, sidecar })).toBeNull();
    expect(sectionKeepsEntityInNode({ clip: null, nodeId: 'node/bar', kind: 'edge', entityId: 'entity/bar/edge/long', nodeObject: undefined, sidecar })).toBeNull();
    expect(sectionKeepsEntityInNode({ clip: null, nodeId: 'node/bar', kind: 'edge', entityId: 'entity/bar/edge/long', nodeObject: node, sidecar: null })).toBeNull();

    // Malformed group stride (odd index_count for edge segments) returns null.
    const badSidecar: EntitySidecar = {
      ...sidecar,
      edge_groups: [{ entity_id: 'entity/bar/edge/long', first_index: 0, index_count: 1 }],
    };
    expect(sectionKeepsEntityInNode({ clip: null, nodeId: 'node/bar', kind: 'edge', entityId: 'entity/bar/edge/long', nodeObject: node, sidecar: badSidecar })).toBeNull();
  });
});
