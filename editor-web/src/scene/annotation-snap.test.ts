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
    ) => isPointWithinOwnCurvedEdgeBand({
      nodeObject, nodeId: 'node/a', sidecar: sidecar(faceGroups, groups), entityId: groups[0].entity_id,
      faceEntityId, pointLocalCadMm: point, chordToleranceMm: toleranceMm,
    });
    expect(check(curvedNode, edgeGroup, [5, 0.02, 0])).toBe(true);
    expect(check(curvedNode, edgeGroup, [5, 0.07, 0])).toBe(false);
    expect(check(curvedNode, edgeGroup, [5, 0.02, 0], 0)).toBe(false);
    // Non-adjacent face (no shared edge vertex) is never excused, even when its point is inside the wide L0 band.
    expect(check(curvedNode, edgeGroup, [5, 0.6, 0], 0.35, 'entity/cube/face/top')).toBe(false);
    expect(check(curvedNode, edgeGroup, [5, 0.6, 0], 0.35, 'entity/cube/face/adjacent')).toBe(true);
    expect(check(curvedNode, edgeGroup, [5, 0.02, 0], 0.03, null)).toBe(false);

    const straightGeometry = new THREE.BufferGeometry();
    straightGeometry.setAttribute('position', gltf([[0, 0, 0], [10, 0, 0], [10, 0, 0], [20, 0, 0]]));
    straightGeometry.setIndex([0, 1, 2, 3]);
    const straightLine = new THREE.LineSegments(straightGeometry, new THREE.LineBasicMaterial());
    straightLine.name = 'cad-edge-pick';
    const straightNode = transformedNode(straightLine);
    expect(check(straightNode, edgeGroup, [5, 0.02, 0], 0.35)).toBe(false);
  });
});
