import * as THREE from 'three';
import { describe, expect, it } from 'vitest';

import { cadPointToGltf } from './cad-three';
import { isPointWithinOwnCurvedEdgeBand, snapAnchorToEntityMesh } from './annotation-snap';
import type { EntitySidecar } from './scene2';

type PointMm = readonly [number, number, number];

function gltf(points: readonly PointMm[]): THREE.BufferAttribute {
  const values: number[] = [];
  for (const point of points) values.push(...cadPointToGltf(point).toArray());
  return new THREE.BufferAttribute(new Float32Array(values), 3);
}

function expectPoint(actual: readonly number[], expected: readonly number[], digits = 5): void {
  expect(actual).toHaveLength(3);
  expected.forEach((value, index) => expect(actual[index]).toBeCloseTo(value, digits));
}

function transformedNode(child: THREE.Object3D): THREE.Group {
  const node = new THREE.Group();
  node.matrixAutoUpdate = false;
  node.matrix.makeRotationZ(0.7).setPosition(0.03, -0.02, 0.05);
  node.add(child);
  node.updateMatrixWorld(true);
  return node;
}

function faceMesh(): THREE.Mesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', gltf([[0, 0, 0], [10, 0, 0], [0, 10, 0]]));
  geometry.setIndex([0, 1, 2]);
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
  mesh.name = 'cad-faces';
  return mesh;
}

function sidecar(faceGroups: EntitySidecar['face_groups'], edgeGroups: EntitySidecar['edge_groups']): EntitySidecar {
  return {
    schema_version: '2.0',
    definition_id: 'def',
    geometry_asset_id: '',
    edge_asset_id: '',
    entities: [],
    face_groups: faceGroups,
    edge_groups: edgeGroups,
  };
}

describe('annotation anchor snapping for the occlusion sightline', () => {
  it('snaps a face anchor to the nearest point of the same entity triangle within the coarsest LOD tolerance', () => {
    const node = transformedNode(faceMesh());
    const groups = [{ entity_id: 'entity/cube/face/f1', first_index: 0, index_count: 3 }];
    const snap = (point: PointMm, entityId = 'entity/cube/face/f1') =>
      snapAnchorToEntityMesh({
        nodeObject: node, nodeId: 'node/a', sidecar: sidecar(groups, []), kind: 'face', entityId, anchorLocalCadMm: point,
      });
    expectPoint(snap([2, 3, 0.2]), [2, 3, 0]);
    expectPoint(snap([2, 3, -0.2]), [2, 3, 0]);
    expectPoint(snap([5, -0.2, 0]), [5, 0, 0]);
    expectPoint(snap([-0.1, 0.1, 0]), [0, 0.1, 0]);
    // 0.36 mm > LOD_LEVELS[0].linear (0.35 mm): not snapped, saved anchor returned unchanged.
    expect(snap([2, 3, 0.36])).toEqual([2, 3, 0.36]);
    expect(snap([2, 3, 0.2], 'entity/cube/face/f2')).toEqual([2, 3, 0.2]);
  });

  it('snaps an edge anchor to the nearest point of the same entity polyline within tolerance', () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', gltf([[0, 0, 0], [10, 0, 0], [10, 0, 0], [10, 10, 0]]));
    geometry.setIndex([0, 1, 2, 3]);
    const line = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial());
    line.name = 'cad-edge-pick';
    const node = transformedNode(line);
    const first = [{ entity_id: 'entity/cube/edge/e1', first_index: 0, index_count: 2 }];
    const second = [{ entity_id: 'entity/cube/edge/e2', first_index: 2, index_count: 2 }];
    const snap = (groups: EntitySidecar['edge_groups'], point: PointMm) =>
      snapAnchorToEntityMesh({
        nodeObject: node,
        nodeId: 'node/a',
        sidecar: sidecar([], groups),
        kind: 'edge',
        entityId: groups[0].entity_id,
        anchorLocalCadMm: point,
      });
    expectPoint(snap(first, [5, 0.2, 0]), [5, 0, 0]);
    expect(snap(first, [5, 0.4, 0])).toEqual([5, 0.4, 0]);
    expectPoint(snap(first, [10, 5, 0]), [10, 5, 0]); // 5 mm from the segment: past tolerance, unchanged
    expectPoint(snap(second, [10.2, 10, 0]), [10, 10, 0]);
    expectPoint(snap(second, [10, 5, 0]), [10, 5, 0]);
  });

  it('returns the saved anchor when the node, sidecar, entity geometry or buffers cannot be confirmed', () => {
    const anchor: PointMm = [2, 3, 0.2];
    expect(snapAnchorToEntityMesh({
      nodeObject: undefined, nodeId: 'node/a', sidecar: null, kind: 'face', entityId: 'entity/cube/face/f1', anchorLocalCadMm: anchor,
    })).toEqual(anchor);
    const node = transformedNode(faceMesh());
    expect(snapAnchorToEntityMesh({
      nodeObject: node, nodeId: 'node/a', sidecar: sidecar([], []), kind: 'face', entityId: 'entity/cube/face/f1', anchorLocalCadMm: anchor,
    })).toEqual(anchor);
    const invalidRange = [{ entity_id: 'entity/cube/face/f1', first_index: 0, index_count: 9 }];
    expect(snapAnchorToEntityMesh({
      nodeObject: node, nodeId: 'node/a', sidecar: sidecar(invalidRange, []), kind: 'face', entityId: 'entity/cube/face/f1', anchorLocalCadMm: anchor,
    })).toEqual(anchor);
  });

  it('applies the sub-object transform before converting glTF to CAD (non-identity child offset)', () => {
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    mesh.geometry.setAttribute('position', gltf([[0, 0, 0], [10, 0, 0], [0, 10, 0]]));
    mesh.geometry.setIndex([0, 1, 2]);
    mesh.name = 'cad-faces';
    // The child mesh is shifted +10 mm in CAD x relative to its node.
    mesh.position.copy(cadPointToGltf([10, 0, 0]));
    const node = new THREE.Group();
    node.add(mesh);
    node.updateMatrixWorld(true);
    const groups = [{ entity_id: 'entity/cube/face/f1', first_index: 0, index_count: 3 }];
    const snapped = snapAnchorToEntityMesh({
      nodeObject: node, nodeId: 'node/a', sidecar: sidecar(groups, []), kind: 'face',
      entityId: 'entity/cube/face/f1', anchorLocalCadMm: [12, 3, 0.2],
    });
    expectPoint(snapped, [12, 3, 0]);
  });

  it('accepts a point near a curved edge polyline only on an adjacent face sharing a polyline vertex', () => {
    const curvedGeometry = new THREE.BufferGeometry();
    curvedGeometry.setAttribute('position', gltf([[0, 0, 0], [10, 0, 0], [10, 0, 0], [10, 10, 0]]));
    curvedGeometry.setIndex([0, 1, 2, 3]);
    const curvedLine = new THREE.LineSegments(curvedGeometry, new THREE.LineBasicMaterial());
    curvedLine.name = 'cad-edge-pick';
    // Face A shares vertex (10, 0, 0) with the curved polyline; face B (like a thin disk's top face) shares none.
    const facesGeometry = new THREE.BufferGeometry();
    facesGeometry.setAttribute('position', gltf([
      [10, 0, 0], [20, 0, 0], [10, 10, 0],
      [100, 0, 0], [110, 0, 0], [100, 10, 0],
    ]));
    facesGeometry.setIndex([0, 1, 2, 3, 4, 5]);
    const faces = new THREE.Mesh(facesGeometry, new THREE.MeshBasicMaterial());
    faces.name = 'cad-faces';
    const content = new THREE.Group();
    content.add(curvedLine, faces);
    const curvedNode = transformedNode(content);
    const edgeGroup = [{ entity_id: 'entity/cube/edge/e1', first_index: 0, index_count: 4 }];
    const faceGroups = [
      { entity_id: 'entity/cube/face/adjacent', first_index: 0, index_count: 3 },
      { entity_id: 'entity/cube/face/top', first_index: 3, index_count: 3 },
    ];
    const check = (
      nodeObject: THREE.Object3D,
      groups: EntitySidecar['edge_groups'],
      point: PointMm,
      toleranceMm = 0.03,
      faceEntityId: string | null = 'entity/cube/face/adjacent',
      anchorPoint: PointMm = [5, 0, 0],
      facePlaneDistanceMm: number | null = 0.02,
    ) => isPointWithinOwnCurvedEdgeBand({
      nodeObject, nodeId: 'node/a', sidecar: sidecar(faceGroups, groups), entityId: groups[0].entity_id,
      faceEntityId, anchorLocalCadMm: anchorPoint, pointLocalCadMm: point,
      facePlaneDistanceMm, chordToleranceMm: toleranceMm,
    });
    expect(check(curvedNode, edgeGroup, [5, 0.02, 0])).toBe(true);
    // Grazing projection can move the hit along the edge by ~tan(80°)×chord error; 0.2 mm at L2 (8×0.03=0.24) passes.
    expect(check(curvedNode, edgeGroup, [5.2, 0.02, 0])).toBe(true);
    expect(check(curvedNode, edgeGroup, [5.5, 0.02, 0])).toBe(false);
    // A hit plane farther than the chord tolerance is real occlusion, even near the edge (e.g. 92° raking).
    expect(check(curvedNode, edgeGroup, [5, 0.02, 0], 0.03, undefined, [5, 0, 0], 0.04)).toBe(false);
    expect(check(curvedNode, edgeGroup, [5, 0.02, 0], 0.03, undefined, [5, 0, 0], null)).toBe(false);
    expect(check(curvedNode, edgeGroup, [5, 0.02, 0], 0)).toBe(false);
    // Non-adjacent face (no shared edge vertex) is never excused, even when its point is inside the wide L0 band.
    expect(check(curvedNode, edgeGroup, [5, 0.6, 0], 0.35, 'entity/cube/face/top', [5, 0, 0], 0.02)).toBe(false);
    expect(check(curvedNode, edgeGroup, [5, 0.6, 0], 0.35, 'entity/cube/face/adjacent', [5, 0, 0], 0.02)).toBe(true);
    expect(check(curvedNode, edgeGroup, [5, 0.02, 0], 0.03, null)).toBe(false);

    const straightGeometry = new THREE.BufferGeometry();
    straightGeometry.setAttribute('position', gltf([[0, 0, 0], [10, 0, 0], [10, 0, 0], [20, 0, 0]]));
    straightGeometry.setIndex([0, 1, 2, 3]);
    const straightLine = new THREE.LineSegments(straightGeometry, new THREE.LineBasicMaterial());
    straightLine.name = 'cad-edge-pick';
    const straightNode = transformedNode(straightLine);
    expect(check(straightNode, edgeGroup, [5, 0.02, 0], 0.35)).toBe(false);

    // A planar adjacent face triangulated without an exact polyline vertex is accepted when the anchor lies in the
    // hit triangle's plane within 1 µm; a parallel face at a real thickness is rejected even inside the L0 chord
    // tolerance (e.g. a 0.3 mm thin disk top face at L0 where chordTolerance = 0.35 mm).
    const sampledPosition = gltf([[5, 0.02, 0], [6, 2, 0], [4, 2, 0]]);
    const sampledGeometry = new THREE.BufferGeometry();
    sampledGeometry.setAttribute('position', sampledPosition);
    sampledGeometry.setIndex([0, 1, 2]);
    const sampledFace = new THREE.Mesh(sampledGeometry, new THREE.MeshBasicMaterial());
    sampledFace.name = 'cad-faces';
    const sampledLine = new THREE.LineSegments(curvedGeometry.clone(), new THREE.LineBasicMaterial());
    sampledLine.name = 'cad-edge-pick';
    const sampledContent = new THREE.Group();
    sampledContent.add(sampledFace, sampledLine);
    const sampledNode = transformedNode(sampledContent);
    const sampledGroups = [{ entity_id: 'entity/cube/face/sampled', first_index: 0, index_count: 3 }];
    const boundaryCheck = (planeDistanceMm: number | null, entityId = 'entity/cube/face/sampled') =>
      isPointWithinOwnCurvedEdgeBand({
        nodeObject: sampledNode, nodeId: 'node/a', sidecar: sidecar(sampledGroups, edgeGroup),
        entityId: edgeGroup[0].entity_id, faceEntityId: entityId,
        anchorLocalCadMm: [5, 0, 0], pointLocalCadMm: [5, 0.02, 0], facePlaneDistanceMm: planeDistanceMm,
        chordToleranceMm: 0.03,
      });
    expect(boundaryCheck(0.0005)).toBe(true);
    expect(boundaryCheck(0.0015)).toBe(false);
    expect(boundaryCheck(0.0005, null)).toBe(false);
    // Thin 0.3 mm disk at L0: plane distance 0.3 mm is within chordTolerance 0.35 mm but must be rejected.
    expect(check(curvedNode, edgeGroup, [5, 0.6, 0], 0.35, 'entity/cube/face/top', [5, 0, 0], 0.3)).toBe(false);
  });

  it('rejects a raking 92° cylinder occlusion 24.5 mm ahead while accepting a grazing own-face chord error', () => {
    const radius = 400;
    const count = 16;
    const points: PointMm[] = Array.from({ length: count }, (_, i) => {
      const angle = (i * 2 * Math.PI) / count;
      return [radius * Math.cos(angle), radius * Math.sin(angle), 0];
    });
    const rimGeometry = new THREE.BufferGeometry();
    rimGeometry.setAttribute('position', gltf(points));
    const indices: number[] = [];
    for (let i = 0; i < count; i++) indices.push(i, (i + 1) % count);
    rimGeometry.setIndex(indices);
    const rim = new THREE.LineSegments(rimGeometry, new THREE.LineBasicMaterial());
    rim.name = 'cad-edge-pick';
    const faceGeometry = new THREE.BufferGeometry();
    faceGeometry.setAttribute('position', gltf([points[0], points[1], [0, 0, 1]]));
    faceGeometry.setIndex([0, 1, 2]);
    const face = new THREE.Mesh(faceGeometry, new THREE.MeshBasicMaterial());
    face.name = 'cad-faces';
    const content = new THREE.Group();
    content.add(rim, face);
    const node = transformedNode(content);
    const edgeGroups = [{ entity_id: 'entity/cyl/edge/rim', first_index: 0, index_count: count * 2 }];
    const faceGroups = [{ entity_id: 'entity/cyl/face/side', first_index: 0, index_count: 3 }];
    const anchor: PointMm = [points[0][0], points[0][1], 0];
    const call = (point: PointMm, planeDistanceMm: number | null, toleranceMm: number) =>
      isPointWithinOwnCurvedEdgeBand({
        nodeObject: node, nodeId: 'node/cyl', sidecar: sidecar(faceGroups, edgeGroups), entityId: 'entity/cyl/edge/rim',
        faceEntityId: 'entity/cyl/face/side', anchorLocalCadMm: anchor, pointLocalCadMm: point,
        facePlaneDistanceMm: planeDistanceMm, chordToleranceMm: toleranceMm,
      });
    // L0: a 24.5 mm raking hit projected far along the rim is outside the tight local span even with a small plane gap.
    const tangent: PointMm = [points[0][0] - 24.5, points[0][1] + 2, 0];
    expect(call(tangent, 0.2, 0.35)).toBe(false);
    expect(call(tangent, 0.8, 0.35)).toBe(false);
    // A local own-face hit whose anchor is in the hit plane within 1 µm passes.
    expect(call([points[0][0] - 1, points[0][1] + 1, 0], 0.0005, 0.35)).toBe(true);
  });

  it('rejects the far side of the same circular edge (cylinder far-side face cannot borrow the near-side band)', () => {
    const radius = 400;
    const count = 16;
    const points: PointMm[] = Array.from({ length: count }, (_, i) => {
      const angle = (i * 2 * Math.PI) / count;
      return [radius * Math.cos(angle), radius * Math.sin(angle), 0];
    });
    const rimGeometry = new THREE.BufferGeometry();
    rimGeometry.setAttribute('position', gltf(points));
    const indices: number[] = [];
    for (let i = 0; i < count; i++) indices.push(i, (i + 1) % count);
    rimGeometry.setIndex(indices);
    const rim = new THREE.LineSegments(rimGeometry, new THREE.LineBasicMaterial());
    rim.name = 'cad-edge-pick';
    const faceGeometry = new THREE.BufferGeometry();
    faceGeometry.setAttribute('position', gltf([points[0], points[1], [0, 0, 1]]));
    faceGeometry.setIndex([0, 1, 2]);
    const face = new THREE.Mesh(faceGeometry, new THREE.MeshBasicMaterial());
    face.name = 'cad-faces';
    const content = new THREE.Group();
    content.add(rim, face);
    const node = transformedNode(content);
    const edgeGroups = [{ entity_id: 'entity/cyl/edge/rim', first_index: 0, index_count: count * 2 }];
    const faceGroups = [{ entity_id: 'entity/cyl/face/side', first_index: 0, index_count: 3 }];
    const mid = (a: PointMm, b: PointMm): PointMm => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, 0];
    const near = mid(points[0], points[1]);
    const far = mid(points[8], points[9]);
    const check = (anchor: PointMm, point: PointMm) => isPointWithinOwnCurvedEdgeBand({
      nodeObject: node, nodeId: 'node/cyl', sidecar: sidecar(faceGroups, edgeGroups), entityId: 'entity/cyl/edge/rim',
      faceEntityId: 'entity/cyl/face/side', anchorLocalCadMm: anchor, pointLocalCadMm: point,
      facePlaneDistanceMm: 0.02, chordToleranceMm: 0.03,
    });
    // A local adjacent-face mismatch near the near-side anchor is excused; the opposite side of the same rim is not.
    expect(check(near, [near[0], near[1] + 0.02, 0])).toBe(true);
    expect(check(near, far)).toBe(false);
  });
});
