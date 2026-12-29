// Unit tests for S-02 section plane math, half-space boundary probes, material cloning,
// and SectionClipController lifecycle / nested-node isolation.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { MeshStandardNodeMaterial, PointsNodeMaterial } from 'three/webgpu';

import { CAD_TO_GLTF, cadPointToGltf, placementMatrix } from './cad-three';
import { LineMaterial, LineSegments2, LineSegmentsGeometry } from './fat-lines';
import { pointSprites } from './point-sprites';
import {
  SectionClipController,
  cloneClippedEdgeMaterial,
  cloneClippedFaceMaterial,
  cloneClippedPointMaterial,
  deriveWorldSectionPlane,
  keepsWorldPoint,
  normalizeLocalSectionPlane,
  sectionSignedDistanceWorld,
} from './section-clip';

/** Model root rotation used by BRepRenderer (glTF Y-up -> CAD Z-up in world metres). */
function modelRootWorld(): THREE.Matrix4 {
  const root = new THREE.Group();
  root.rotation.x = Math.PI / 2;
  root.updateMatrixWorld(true);
  return root.matrixWorld.clone();
}

/** Build a synthetic node group with faces, wide edges, and optional nested child node. */
function makePartNode(nodeId: string, sharedEdgeMat: LineMaterial) {
  const nodeObject = new THREE.Group();
  nodeObject.name = nodeId;
  nodeObject.userData.nodeId = nodeId;

  const visualGroup = new THREE.Group();
  visualGroup.name = `${nodeId}-visual`;

  const faceMat = new MeshStandardNodeMaterial({ color: new THREE.Color(0.72, 0.75, 0.78), side: THREE.FrontSide });
  const faces = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.02, 0.02), faceMat);
  faces.name = 'cad-faces';
  visualGroup.add(faces);

  const pickEdges = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ visible: false }));
  pickEdges.name = 'cad-edge-pick';
  const edgeGeo = new LineSegmentsGeometry();
  edgeGeo.setPositions([0, 0, 0, 0.02, 0, 0]);
  const visualEdges = new LineSegments2(edgeGeo, sharedEdgeMat);
  visualEdges.name = 'cad-edge-visual';
  pickEdges.add(visualEdges);
  visualGroup.add(pickEdges);

  nodeObject.add(visualGroup);
  return { nodeObject, visualGroup, faces, faceMat, visualEdges };
}

describe('section-clip plane math and shared boundary', () => {
  it('validates and normalizes local section planes, rejecting zero or non-finite inputs', () => {
    const plane = normalizeLocalSectionPlane([10, 20, 30], [0, 3, 4]);
    expect(plane.localOriginMm).toEqual([10, 20, 30]);
    expect(plane.localNormal[0]).toBeCloseTo(0, 12);
    expect(plane.localNormal[1]).toBeCloseTo(0.6, 12);
    expect(plane.localNormal[2]).toBeCloseTo(0.8, 12);

    expect(() => normalizeLocalSectionPlane([0, 0, 0], [0, 0, 0])).toThrow(/non-zero/i);
    expect(() => normalizeLocalSectionPlane([Number.NaN, 0, 0], [0, 0, 1])).toThrow(/finite/i);
    expect(() => normalizeLocalSectionPlane([0, 0, 0], [0, Number.POSITIVE_INFINITY, 0])).toThrow(/finite/i);
  });

  it('derives an unbiased world plane from rotated/translated display matrices and honors -0.0005 / 0 / +0.0005 mm probes', () => {
    const R = modelRootWorld();
    // Part rotated +90 deg about CAD Z and placed at (100, 20, 10) mm.
    const D = placementMatrix({
      origin: [100, 20, 10],
      x_axis: [0, 1, 0],
      y_axis: [-1, 0, 0],
      z_axis: [0, 0, 1],
    });

    // Cut along local +X at x_local = 5 mm -> world normal is +Y, world origin is (100, 25, 10) mm.
    const planeWorld = deriveWorldSectionPlane([5, 0, 0], [1, 0, 0], R, D);
    expect(planeWorld.normal.x).toBeCloseTo(0, 12);
    expect(planeWorld.normal.y).toBeCloseTo(1, 12);
    expect(planeWorld.normal.z).toBeCloseTo(0, 12);
    expect(planeWorld.constant).toBeCloseTo(-0.025, 12);

    const worldOfLocalMm = (p: [number, number, number]) =>
      cadPointToGltf(p).applyMatrix4(D).applyMatrix4(R);

    // Exact §10.2 item 10 boundary probes: -0.0005 mm discarded, 0 kept, +0.0005 mm kept.
    const neg = worldOfLocalMm([5 - 0.0005, 3, 7]);
    const onPlane = worldOfLocalMm([5, 3, 7]);
    const pos = worldOfLocalMm([5 + 0.0005, 3, 7]);

    expect(sectionSignedDistanceWorld(planeWorld, neg)).toBeCloseTo(-5e-7, 12);
    expect(sectionSignedDistanceWorld(planeWorld, onPlane)).toBeCloseTo(0, 12);
    expect(sectionSignedDistanceWorld(planeWorld, pos)).toBeCloseTo(5e-7, 12);
    expect(keepsWorldPoint(planeWorld, neg)).toBe(false);
    expect(keepsWorldPoint(planeWorld, onPlane)).toBe(true);
    expect(keepsWorldPoint(planeWorld, pos)).toBe(true);

    // Flipping normal swaps the two sides while still keeping points on the plane.
    const flipped = deriveWorldSectionPlane([5, 0, 0], [-1, 0, 0], R, D);
    expect(keepsWorldPoint(flipped, neg)).toBe(true);
    expect(keepsWorldPoint(flipped, onPlane)).toBe(true);
    expect(keepsWorldPoint(flipped, pos)).toBe(false);
  });

  it('follows display-only translation without changing local SSOT plane', () => {
    const R = modelRootWorld();
    const assembled = placementMatrix({
      origin: [10, 5, 0],
      x_axis: [1, 0, 0],
      y_axis: [0, 1, 0],
      z_axis: [0, 0, 1],
    });
    const shift = new THREE.Vector3(0, 0, 45).applyMatrix4(CAD_TO_GLTF);
    const displaced = new THREE.Matrix4().makeTranslation(shift.x, shift.y, shift.z).multiply(assembled);

    const before = deriveWorldSectionPlane([0, 0, 30], [0, 0, 1], R, assembled);
    const after = deriveWorldSectionPlane([0, 0, 30], [0, 0, 1], R, displaced);

    // World cut shifts from z = 30 mm to z = 75 mm while normal stays +Z.
    expect(before.constant).toBeCloseTo(-0.03, 12);
    expect(after.constant).toBeCloseTo(-0.075, 12);
    expect(after.normal.z).toBeCloseTo(1, 12);
  });
});

describe('section-clip material cloning and controller lifecycle', () => {
  it('clones face material via source.clone() as DoubleSide with frontFacing interior tint, preserving AO mask and extra material fields', () => {
    const src = new MeshStandardNodeMaterial({
      color: new THREE.Color(0.72, 0.75, 0.78),
      side: THREE.FrontSide,
      flatShading: true,
      blending: THREE.CustomBlending,
    });
    const cloned = cloneClippedFaceMaterial(src);

    expect(cloned).not.toBe(src);
    expect(cloned.side).toBe(THREE.DoubleSide);
    expect(cloned.flatShading).toBe(true);
    expect(cloned.blending).toBe(THREE.CustomBlending);
    expect(cloned.colorNode).toBeTruthy();
    expect(cloned.mrtNode).toBeTruthy();
    expect(cloned.userData.sectionCloned).toBe(true);
    expect(src.side).toBe(THREE.FrontSide);
    cloned.dispose();
    src.dispose();
  });

  it('clones LineMaterial via source.clone() while preserving edgeDepthBias, resolution, and theme role', () => {
    const src = new LineMaterial({ color: '#3a414d', linewidth: 2.4, edgeDepthBias: 0.0004 });
    src.resolution.set(1280, 720);
    src.userData.role = 'edge';

    const cloned = cloneClippedEdgeMaterial(src);
    expect(cloned).not.toBe(src);
    expect((cloned as unknown as { edgeDepthBias: number }).edgeDepthBias).toBe(0.0004);
    expect(cloned.resolution.x).toBe(1280);
    expect(cloned.resolution.y).toBe(720);
    expect(cloned.userData.role).toBe('edge');
    expect(cloned.userData.sectionCloned).toBe(true);
    cloned.dispose();
    src.dispose();
  });

  it('clones PointsNodeMaterial via cloneClippedPointMaterial while preserving sizeAttenuation: false, sizeNode, positionNode, and opacity', () => {
    const positions = new THREE.Float32BufferAttribute([0, 0, 0, 0.012, 0, -0.0025], 3);
    const sprite = pointSprites(positions, { color: '#22c55e', size: 7, opacity: 0.48 });
    const src = sprite.material as unknown as PointsNodeMaterial;
    expect(src.sizeAttenuation).toBe(false);

    const cloned = cloneClippedPointMaterial(src);
    expect(cloned).not.toBe(src);
    expect(cloned.sizeAttenuation).toBe(false);
    expect(cloned.sizeNode).toBeTruthy();
    expect(cloned.positionNode).toBeTruthy();
    expect(cloned.opacity).toBeCloseTo(0.48, 6);
    expect(cloned.transparent).toBe(true);
    expect(cloned.depthWrite).toBe(false);
    expect(cloned.userData.sectionCloned).toBe(true);
    cloned.dispose();
    src.dispose();
    sprite.geometry.dispose();
  });

  it('preserves vertex-cloud PointsNodeMaterial sizeAttenuation: false across apply and detach on a clipped target', () => {
    const R = modelRootWorld();
    const D = new THREE.Matrix4();
    const sharedEdge = new LineMaterial({ color: '#3a414d', linewidth: 2.4, edgeDepthBias: 0.0004 });
    const part = makePartNode('node/root/part', sharedEdge);

    const vertexPositions = new THREE.Float32BufferAttribute([0, 0, 0, 0.012, 0.00135, -0.0025], 3);
    const vertexCloud = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ visible: false }));
    vertexCloud.userData.pickRole = 'vertex';
    const vertexSprite = pointSprites(vertexPositions, { color: '#22c55e', size: 7, opacity: 0.48 });
    vertexSprite.userData.role = 'vertex';
    const originalSpriteMat = vertexSprite.material as unknown as PointsNodeMaterial;
    vertexCloud.add(vertexSprite);
    part.visualGroup.add(vertexCloud);

    const controller = new SectionClipController();
    controller.apply({
      nodeId: 'node/root/part',
      nodeObject: part.nodeObject,
      excludedChildren: new Set(),
      localOriginMm: [0, 0, 0],
      localNormal: [1, 0, 0],
      modelRootMatrixWorld: R,
      nodeDisplayMatrix: D,
      poseRevision: 1,
    });

    const clippedSpriteMat = vertexSprite.material as unknown as PointsNodeMaterial;
    expect(clippedSpriteMat).not.toBe(originalSpriteMat);
    expect(clippedSpriteMat.sizeAttenuation).toBe(false);
    expect(clippedSpriteMat.sizeNode).toBeTruthy();
    expect(clippedSpriteMat.positionNode).toBeTruthy();
    expect(clippedSpriteMat.userData.sectionCloned).toBe(true);

    expect(controller.detach()).toBe(true);
    expect(vertexSprite.material).toBe(originalSpriteMat);
    expect(originalSpriteMat.sizeAttenuation).toBe(false);
    originalSpriteMat.dispose();
    vertexSprite.geometry.dispose();
    sharedEdge.dispose();
  });

  it('skips cloning entity-overlay materials so deselecting during sectioning does not leak original materials', () => {
    const R = modelRootWorld();
    const D = new THREE.Matrix4();
    const sharedEdge = new LineMaterial({ color: '#3a414d', linewidth: 2.4, edgeDepthBias: 0.0004 });
    const part = makePartNode('node/root/part', sharedEdge);

    // Attach an existing selection overlay inside the target visual group before clipping.
    const overlayMat = new THREE.MeshBasicMaterial({ color: '#ff5c5c', transparent: true, opacity: 0.72 });
    const overlay = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.02, 0.02), overlayMat);
    overlay.name = 'entity-overlay';
    part.visualGroup.add(overlay);

    const controller = new SectionClipController();
    controller.apply({
      nodeId: 'node/root/part',
      nodeObject: part.nodeObject,
      excludedChildren: new Set(),
      localOriginMm: [0, 0, 10],
      localNormal: [0, 0, 1],
      modelRootMatrixWorld: R,
      nodeDisplayMatrix: D,
      poseRevision: 1,
    });

    // Overlay stays inside ClippingGroup (still clipped), but keeps its own unshared material.
    expect(overlay.parent).toBe(part.visualGroup);
    expect(part.visualGroup.parent).toBe(controller.clippingGroup);
    expect(overlay.material).toBe(overlayMat);

    // Simulate SceneView clearing selection while clipped: remove overlay and dispose its material.
    overlay.parent?.remove(overlay);
    overlay.geometry.dispose();
    overlayMat.dispose();

    // Detaching later does not touch the removed overlay and restores part's own materials cleanly.
    expect(controller.detach()).toBe(true);
    expect(overlay.parent).toBeNull();
    expect(part.faces.material).toBe(part.faceMat);
    expect(part.visualEdges.material).toBe(sharedEdge);
  });

  it('attaches ClippingGroup inside target node only, isolates child nodes, updates in place, and restores cleanly on detach', () => {
    const R = modelRootWorld();
    const D = new THREE.Matrix4();
    const sharedEdge = new LineMaterial({ color: '#3a414d', linewidth: 2.4, edgeDepthBias: 0.0004 });
    sharedEdge.userData.role = 'edge';

    const parent = makePartNode('node/root/parent', sharedEdge);
    const child = makePartNode('node/root/child', sharedEdge);
    parent.nodeObject.add(child.nodeObject);

    const controller = new SectionClipController();
    const excluded = new Set<THREE.Object3D>([child.nodeObject]);

    const s1 = controller.apply({
      nodeId: 'node/root/parent',
      nodeObject: parent.nodeObject,
      excludedChildren: excluded,
      localOriginMm: [0, 0, 30],
      localNormal: [0, 0, 1],
      modelRootMatrixWorld: R,
      nodeDisplayMatrix: D,
      poseRevision: 1,
    });

    expect(s1.nodeId).toBe('node/root/parent');
    expect(s1.revision).toBe(1);
    expect(parent.visualGroup.parent).toBe(controller.clippingGroup);
    expect(controller.clippingGroup.parent).toBe(parent.nodeObject);
    // Nested child node stays outside the ClippingGroup and keeps its original materials!
    expect(child.nodeObject.parent).toBe(parent.nodeObject);
    expect(child.faces.material).toBe(child.faceMat);
    expect(child.visualEdges.material).toBe(sharedEdge);

    // Parent node got isolated cloned materials.
    const clonedFaceMat = parent.faces.material as MeshStandardNodeMaterial;
    const clonedEdgeMat = parent.visualEdges.material as LineMaterial;
    expect(clonedFaceMat).not.toBe(parent.faceMat);
    expect(clonedEdgeMat).not.toBe(sharedEdge);
    expect(clonedFaceMat.side).toBe(THREE.DoubleSide);

    // Updating plane on the same target updates planeWorld in place without re-cloning materials.
    const s2 = controller.apply({
      nodeId: 'node/root/parent',
      nodeObject: parent.nodeObject,
      excludedChildren: excluded,
      localOriginMm: [0, 0, 15],
      localNormal: [0, 0, -1],
      modelRootMatrixWorld: R,
      nodeDisplayMatrix: D,
      poseRevision: 1,
    });
    expect(s2.revision).toBe(2);
    expect(parent.faces.material).toBe(clonedFaceMat);
    expect(parent.visualEdges.material).toBe(clonedEdgeMat);
    expect(s2.planeWorld.normal.z).toBeCloseTo(-1, 12);
    expect(s2.planeWorld.constant).toBeCloseTo(0.015, 12);

    // Detach restores original children, original materials, and removes ClippingGroup.
    expect(controller.detach('#abcdef')).toBe(true);
    expect(controller.snapshot()).toBeNull();
    expect(parent.visualGroup.parent).toBe(parent.nodeObject);
    expect(controller.clippingGroup.parent).toBeNull();
    expect(parent.faces.material).toBe(parent.faceMat);
    expect(parent.visualEdges.material).toBe(sharedEdge);
    expect(sharedEdge.color.getHexString()).toBe('abcdef');
    expect(controller.detach()).toBe(false);
  });
});
