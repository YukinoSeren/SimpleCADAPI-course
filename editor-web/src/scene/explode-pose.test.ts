import * as THREE from "three";
import { describe, expect, it } from "vitest";

import { GLTF_TO_CAD, placementMatrix } from "./cad-three";
import {
  displayMatrix,
  inspectionPose,
  localCadNormalToWorld,
  localCadPointToAssembled,
  localCadPointToAssembledWorld,
  localCadPointToWorld,
  localCadToWorldMatrix,
  offsetToGltf,
  worldNormalToLocalCad,
  worldPointToPose,
  type Vec3Mm,
} from "./explode-pose";

const near = (v: THREE.Vector3, expected: Vec3Mm, digits = 9) => {
  expect(v.x).toBeCloseTo(expected[0], digits);
  expect(v.y).toBeCloseTo(expected[1], digits);
  expect(v.z).toBeCloseTo(expected[2], digits);
};

/** R exactly as BRepRenderer builds it: modelRoot.rotation.x = PI / 2. */
function modelRootWorld(): THREE.Matrix4 {
  const root = new THREE.Object3D();
  root.rotation.x = Math.PI / 2;
  root.updateMatrixWorld(true);
  return root.matrixWorld.clone();
}

/** A part under a sub-assembly turned +90 degrees about CAD Z: local (15, 2, 30) mm sits at (12, 20, 30) mm. */
const ROTATED_PARENT = placementMatrix({ origin: [14, 5, 0], x_axis: [0, 1, 0], y_axis: [-1, 0, 0], z_axis: [0, 0, 1] });
const LOCAL_POINT: Vec3Mm = [15, 2, 30];
const OFFSET: Vec3Mm = [0, 7, 11];

describe("display matrix", () => {
  it("adds the root-axis offset on the left, leaving the linear part bit for bit", () => {
    const display = displayMatrix(ROTATED_PARENT, OFFSET);
    const b = ROTATED_PARENT.elements;
    const d = display.elements;
    for (const i of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15]) expect(d[i]).toBe(b[i]);
    const shift = offsetToGltf(OFFSET);
    expect([d[12], d[13], d[14]]).toEqual([b[12] + shift.x, b[13] + shift.y, b[14] + shift.z]);
    // multiplying on the right would turn the offset by the parent's rotation: a different place
    const wrong = ROTATED_PARENT.clone().multiply(new THREE.Matrix4().makeTranslation(shift));
    expect(new THREE.Vector3().setFromMatrixPosition(wrong).distanceTo(new THREE.Vector3().setFromMatrixPosition(display))).toBeGreaterThan(0.005);
  });

  it("a zero offset is an exact copy of the assembled matrix, in a new object", () => {
    const target = new THREE.Matrix4().makeScale(5, 5, 5);
    const display = displayMatrix(ROTATED_PARENT, [0, 0, 0], target);
    expect(display).toBe(target);
    expect(display.elements).toEqual(ROTATED_PARENT.elements);
    expect(displayMatrix(ROTATED_PARENT, [-0, 0, -0]).elements).toEqual(ROTATED_PARENT.elements);
  });

  it("maps a CAD offset (x, y, z) mm to glTF (x, z, -y) m", () => {
    near(offsetToGltf([1000, 2000, 3000]), [1, 3, -2]);
  });
});

describe("two poses under a rotated model root and a rotated parent", () => {
  const pose = inspectionPose(ROTATED_PARENT, OFFSET, modelRootWorld());

  it("assembled (12, 20, 30) mm is displayed at (12, 27, 41) mm = (0.012, 0.027, 0.041) m in Three world", () => {
    near(localCadPointToAssembled(pose, LOCAL_POINT), [12, 20, 30]);
    near(localCadPointToWorld(pose, LOCAL_POINT), [0.012, 0.027, 0.041], 12);
  });

  it("a world hit maps back to the local, assembled and displayed points", () => {
    const hit = worldPointToPose(pose, new THREE.Vector3(0.012, 0.027, 0.041))!;
    near(hit.localCadMm, LOCAL_POINT);
    near(hit.assembledCadMm, [12, 20, 30]);
    near(hit.displayCadMm, [12, 27, 41]);
    near(hit.localGltf, [0.015, 0.03, -0.002]);
  });

  it("the shortcut F^-1 on a world point would turn it twice: (12, -41, 27)", () => {
    near(new THREE.Vector3(0.012, 0.027, 0.041).applyMatrix4(GLTF_TO_CAD), [12, -41, 27]);
  });

  it("with today's root, assembled = 1000 r - d", () => {
    const r = localCadPointToWorld(pose, LOCAL_POINT);
    near(r.clone().multiplyScalar(1000).sub(new THREE.Vector3(...OFFSET)), [12, 20, 30]);
  });

  it("normals follow the rotation only, and come back", () => {
    near(localCadNormalToWorld(pose, [1, 0, 0])!, [0, 1, 0]);
    near(localCadNormalToWorld(pose, [0, 0, 2])!, [0, 0, 1]);
    near(worldNormalToLocalCad(pose, new THREE.Vector3(0, 1, 0))!, [1, 0, 0]);
    const n = new THREE.Vector3(0.3, -0.4, 0.5).normalize();
    near(worldNormalToLocalCad(pose, localCadNormalToWorld(pose, [n.x, n.y, n.z])!)!, [n.x, n.y, n.z]);
    expect(localCadNormalToWorld(pose, [0, 0, 0])).toBeNull();
  });

  it("H = R D F maps local CAD mm to world metres", () => {
    near(new THREE.Vector3(...LOCAL_POINT).applyMatrix4(localCadToWorldMatrix(pose)), [0.012, 0.027, 0.041], 12);
  });

  it("the assembled world position ignores the explode offset (import pre-check uses the post-reset state)", () => {
    const assembledPose = inspectionPose(ROTATED_PARENT, [0, 0, 0], modelRootWorld());
    const expected = localCadPointToWorld(assembledPose, LOCAL_POINT);
    near(localCadPointToAssembledWorld(pose, LOCAL_POINT), [expected.x, expected.y, expected.z], 12);
    // It differs from the currently displayed (exploded) position, so an import pre-check must not use that.
    expect(localCadPointToWorld(pose, LOCAL_POINT).distanceTo(expected)).toBeGreaterThan(0.001);
  });
});

describe("pose snapshots", () => {
  it("copy their inputs", () => {
    const assembled = ROTATED_PARENT.clone();
    const root = modelRootWorld();
    const offset: [number, number, number] = [1, 2, 3];
    const pose = inspectionPose(assembled, offset, root);
    assembled.makeScale(2, 2, 2);
    root.identity();
    offset[0] = 99;
    expect(pose.assembled.elements).toEqual(ROTATED_PARENT.elements);
    expect(pose.root.elements).toEqual(modelRootWorld().elements);
    expect(pose.offsetMm).toEqual([1, 2, 3]);
  });

  it("a singular pose maps nothing", () => {
    const pose = inspectionPose(new THREE.Matrix4().makeScale(0, 1, 1), [0, 0, 0], modelRootWorld());
    expect(worldPointToPose(pose, new THREE.Vector3())).toBeNull();
    expect(localCadNormalToWorld(pose, [1, 0, 0])).toBeNull();
    expect(worldNormalToLocalCad(pose, new THREE.Vector3(1, 0, 0))).toBeNull();
  });
});
