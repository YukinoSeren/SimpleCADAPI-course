import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import { emptyMeasurementSelection, measurementCandidates } from "@/lib/measure-selection";
import { applyOrthographic } from "./camera-projection";
import { SceneView } from "./scene-view";
import type { EntitySidecar, SceneNode } from "./scene2";

function testView() {
  const width = 1440;
  const height = 900;
  const modelRoot = new THREE.Group();
  const camera = new THREE.PerspectiveCamera(45, width / height, 0.001, 10);
  const distance = (height / 10000) / (2 * Math.tan(Math.PI / 8));
  camera.position.set(0, 0, distance);
  camera.lookAt(0, 0, 0);
  camera.userData.orthographic = true;
  applyOrthographic(camera, distance);
  camera.updateMatrixWorld(true);

  const groups: EntitySidecar["edge_groups"] = [];
  const node = { node_id: "node/plate", definition_kind: "single_solid", display_name: "Stepped plate" } as SceneNode;
  const sidecar = { edge_groups: groups, face_groups: [], entities: [] } as unknown as EntitySidecar;
  const points: number[] = [];
  const n = 128;
  for (const [id, radius, z] of [["top", 0.005, 0.008], ["shoulder", 0.0047, 0.006], ["bottom", 0.0049, 0.002]] as const) {
    groups.push({ entity_id: id, first_index: points.length / 3, index_count: n * 2 });
    for (let index = 0; index < n; index += 1) {
      for (const end of [index, index + 1]) {
        const angle = end * Math.PI * 2 / n;
        points.push(radius * Math.cos(angle), radius * Math.sin(angle), z);
      }
    }
  }
  const rings = new THREE.LineSegments(
    new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(points, 3)),
  );
  rings.userData.nodeId = node.node_id;
  modelRoot.add(rings);
  const shoulder = new THREE.Mesh(new THREE.RingGeometry(0.0047, 0.005, n));
  shoulder.userData.nodeId = node.node_id;
  shoulder.position.z = 0.006;
  modelRoot.add(shoulder);
  const view = Object.assign(Object.create(SceneView.prototype) as SceneView, {
    engine: {
      camera, modelRoot, controls: { target: new THREE.Vector3() }, seamsShown: true,
      nodes: [node], sidecarFor: () => sidecar, nodeOccurrence: () => null,
      domElement: { getBoundingClientRect: () => ({ left: 0, top: 0, width, height }) },
      setVertexCloudsVisible: vi.fn(),
    },
    raycaster: new THREE.Raycaster(), pointer: new THREE.Vector2(),
    inspectionTool: null, measurementPositionVisible: null, selectionMode: "solid",
  });
  const cursor = {
    clientX: width / 2 + 49 / Math.sqrt(2),
    clientY: height / 2 - 49 / Math.sqrt(2),
  } as PointerEvent;
  return { view, cursor };
}

describe("measurement viewport", () => {
  it("ranks the two visible stepped-bore rims and excludes the occluded rim along its own ray", () => {
    const { view, cursor } = testView();
    const query = () => measurementCandidates(view.pickMeasurementCandidates(cursor), emptyMeasurementSelection());
    expect(query().map((c) => c.entityId)).toEqual(["top", "shoulder"]);
    expect(query().map((c) => c.entityId)).toEqual(["top", "shoulder"]);

    view.measurementPositionVisible = (_, point) => point.z < 0.004;
    expect(query().map((c) => c.entityId)).toEqual(["bottom"]);
  });

  it("keeps untagged meshes out of measurement visibility and occlusion checks", () => {
    const { view, cursor } = testView();
    const helper = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.05));
    helper.position.z = 0.01;
    view.engine.modelRoot.add(helper);
    const visible = vi.fn(() => true);
    view.measurementPositionVisible = visible;

    const candidates = measurementCandidates(view.pickMeasurementCandidates(cursor), emptyMeasurementSelection());

    expect(candidates.map((candidate) => candidate.entityId)).toEqual(["top", "shoulder"]);
    expect(visible).toHaveBeenCalledWith("node/plate", expect.any(THREE.Vector3));
    expect(visible).not.toHaveBeenCalledWith(undefined, expect.anything());
  });

  it("hands geometry, blank and sketch clicks to the active inspection tool once and restores ordinary routing on exit", () => {
    const { view, cursor } = testView();
    const receiver = vi.fn();
    view.onPick = vi.fn();
    view.onClear = vi.fn();
    view.onSketchPick = vi.fn();
    const pick = vi.spyOn(view, "pick");
    pick.mockReturnValue({ nodeId: "part", entityId: "edge", entity: null, mode: "edge" });
    view.setInspectionTool(receiver);
    view["dispatchViewportClick"](cursor);
    pick.mockReturnValue(null);
    view["dispatchViewportClick"](cursor);
    view.setSelectionMode("sketch");
    view["dispatchViewportClick"](cursor);
    expect(receiver).toHaveBeenCalledTimes(3);
    expect(pick).not.toHaveBeenCalled();
    expect(view.onPick).not.toHaveBeenCalled();
    expect(view.onClear).not.toHaveBeenCalled();
    expect(view.onSketchPick).not.toHaveBeenCalled();

    view.setInspectionTool(null);
    view.sketchHitter = () => "sketch1";
    view["dispatchViewportClick"](cursor);
    expect(view.onSketchPick).toHaveBeenCalledWith("sketch1", undefined);
    view.setSelectionMode("edge");
    view["dispatchViewportClick"](cursor);
    expect(view.onClear).toHaveBeenCalledOnce();
    pick.mockReturnValue({ nodeId: "part", entityId: "edge", entity: null, mode: "edge" });
    view["dispatchViewportClick"]({ ...cursor, ctrlKey: true });
    expect(view.onPick).toHaveBeenCalledWith(expect.objectContaining({ additive: true }));
  });

  it("returns the edge that passed the seam check, not a hidden seam edge in front of it", () => {
    const { view } = testView();
    const modelRoot = new THREE.Group();
    const nodes: SceneNode[] = [];
    const sidecars = new Map<string, EntitySidecar>();
    for (const [name, z, seam] of [["seam", 0.004, true], ["rim", 0.001, false]] as const) {
      const nodeId = `node/${name}`;
      const line = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute(
        "position", new THREE.Float32BufferAttribute([-0.01, 0, z, 0.01, 0, z], 3)));
      line.userData.nodeId = nodeId;
      modelRoot.add(line);
      nodes.push({ node_id: nodeId, definition_kind: "single_solid", display_name: name } as SceneNode);
      sidecars.set(nodeId, {
        edge_groups: [{ entity_id: `edge/${name}`, first_index: 0, index_count: 2 }],
        face_groups: [],
        entities: [{ entity_id: `edge/${name}`, kind: "edge", properties: { seam } }],
      } as unknown as EntitySidecar);
    }
    Object.assign(view.engine, {
      modelRoot, nodes, seamsShown: false, entityFor: () => null,
      sidecarFor: (node: SceneNode | undefined) => sidecars.get(node?.node_id ?? "") ?? null,
    });
    view.setSelectionMode("edge");

    // the ray down the middle crosses the hidden seam edge first
    expect(view.pick({ clientX: 720, clientY: 450 } as PointerEvent)).toMatchObject({ nodeId: "node/rim", entityId: "edge/rim" });
  });
});
