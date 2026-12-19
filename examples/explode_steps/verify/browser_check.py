"""E-06 acceptance in a real browser against a real `sca edit`: the two explode examples, two rounds each.

For each example (``pair`` and the U-link), with the camera fixed:

- round 1 and round 2: next -> previous -> next -> reset, with ordinary animation.  Every frame the renderer presents
  is sampled (``engine.presentedFrame``): the moving part goes there in several in-between frames, in one direction,
  without a jump, and every other part stays exactly assembled.
- after each action the poses are read back through ``SceneView.inspectionPose(nodeId)`` (assembled matrix B, display
  matrix D, model root R): D - B is the planned offset, B never changes, and the poses of a step are the same, bit for
  bit, in round 1 and round 2 (no drift).
- U-link only: the same hole mouth of the shell (the countersink circle on its flat bottom) is picked through the
  shared hit at the assembled, the moved and the reset pose: instance key, part-local anchor and display position.

Writes ``<out>/<example>.webm`` (a continuous recording), ``<out>/<example>.json`` (frames, poses, hits) and
``<out>/report.md`` (the position tables).  Needs Playwright with Chromium; run from the repository root:

    python examples/explode_steps/verify/browser_check.py [--out DIR] [--python PYTHON] [--pythonpath DIR]

``--python`` is the interpreter that runs ``sca edit`` (default: this one); ``--pythonpath`` is put in front of its
PYTHONPATH (a source overlay of ``src/simplecadapi``).  The editor's web UI must be built (``npm run build`` in
editor-web).
"""

from __future__ import annotations

import argparse
import itertools
import json
import math
import os
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO = Path(__file__).resolve().parents[3]

EXAMPLES = {
    "pair": {
        "notebook": "examples/explode_steps/pair.py",
        "moving": "node/pair/lid",
        "still": ["node/pair/base"],
        "offset": [20.0, 0.0, 0.0],
        # camera (assembly CAD mm): in front of and above both the assembled and the moved lid
        "camera": {"target": [13.0, 1.0, 1.0], "direction": [0.35, -1.0, 0.55], "distance": 72.0, "up": [0, 0, 1]},
    },
    "u-link": {
        "notebook": "examples/u_link_motor_mount/u_link_motor_mount.py",
        "moving": "node/u-link-motor-mount-assembly/shell",
        "still": ["node/u-link-motor-mount-assembly/body"],
        "offset": [0.0, -45.0, 0.0],
        # from below the split, in front: the shell's flat bottom (with its holes) and the body's underside
        "camera": {"target": [0.0, -18.0, 0.0], "direction": [1.0, -0.75, -0.5], "distance": 190.0, "up": [0, 0, 1]},
        # the hole mouth: the 90 degree countersink's large circle, diameter 5.4 mm, on the flat bottom y = 0.5 mm,
        # around the hole at x = +12 mm (shell.py, dimensions.py); aimed at its point nearest the camera
        "hole": {"centre": [12.0, 0.5, 0.0], "radius": 2.7},
    },
}

FRAME_JS = """(ids) => {
  const v = window.__studioView;
  const f = v.engine.presentedFrame;
  if (!f) return null;
  const poses = {};
  for (const id of ids) {
    const p = f.poses.get(id);
    poses[id] = p ? { assembled: [...p.assembled], display: [...p.display] } : null;
  }
  return { frameId: f.frameId, poseRevision: f.poseRevision, sceneGeneration: f.sceneGeneration, backend: f.backend,
           explode: f.explode, poses, camera: [...f.camera.matrixWorld], root: [...f.root], t: performance.now() };
}"""

# every presented frame, while recording is on (one rAF callback per animation frame)
SAMPLER_JS = """([ids]) => {
  window.__e06 = { frames: [], on: false, last: -1 };
  const tick = () => {
    const s = window.__e06;
    const f = window.__studioView?.engine?.presentedFrame;
    if (s.on && f && f.frameId !== s.last) {
      s.last = f.frameId;
      const poses = {};
      for (const id of ids) {
        const p = f.poses.get(id);
        poses[id] = p ? { assembled: [...p.assembled], display: [...p.display] } : null;
      }
      s.frames.push({ frameId: f.frameId, poseRevision: f.poseRevision, explode: f.explode, poses, camera: [...f.camera.matrixWorld], t: performance.now() });
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}"""

POSE_JS = """(ids) => {
  const v = window.__studioView;
  const out = {};
  for (const id of ids) {
    const p = v.inspectionPose(id);
    out[id] = p && { assembled: [...p.pose.assembled.elements], display: [...p.pose.display.elements], root: [...p.pose.root.elements],
                     offsetMm: [...p.pose.offsetMm], poseRevision: p.poseRevision, sceneGeneration: p.sceneGeneration };
  }
  return out;
}"""

# CAD mm in the assembly root <-> Three world metres: world = R F cad, F: (x, y, z) -> (x, z, -y) / 1000, R the model
# root's matrixWorld (docs/designs/zxr.md 3.4)
FRAMES_JS = """() => {
  const R = () => { const v = window.__studioView; v.engine.modelRoot.updateWorldMatrix(true, false); return v.engine.modelRoot.matrixWorld.elements; };
  const apply = (e, p, w) => [0, 1, 2].map((i) => e[i] * p[0] + e[4 + i] * p[1] + e[8 + i] * p[2] + w * e[12 + i]);
  window.__cadToWorld = (c, w = 1) => apply(R(), [c[0] / 1000, c[2] / 1000, -c[1] / 1000], w);
  window.__worldToCad = (p) => {
    const m = R().slice();
    // rigid R: inverse = transpose of the rotation, minus the rotated translation
    const t = [p[0] - m[12], p[1] - m[13], p[2] - m[14]];
    const g = [0, 1, 2].map((i) => m[4 * i] * t[0] + m[4 * i + 1] * t[1] + m[4 * i + 2] * t[2]);
    return [g[0] * 1000, -g[2] * 1000, g[1] * 1000];
  };
}"""

# the shared hit at a CAD point on the moving part's display: project it, then pick there (and around it)
HIT_JS = """([cadMm, nodeId]) => {
  const v = window.__studioView;
  const e = v.engine;
  const camera = e.camera;
  const rect = e.domElement.getBoundingClientRect();
  const w = window.__cadToWorld(cadMm);
  const p = camera.position.clone().set(w[0], w[1], w[2]).project(camera);
  const x0 = rect.left + (p.x + 1) / 2 * rect.width, y0 = rect.top + (1 - p.y) / 2 * rect.height;
  const tried = [];
  for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
    const hit = v.pickInspectionHit({ clientX: x0 + dx, clientY: y0 + dy });
    tried.push(hit ? hit.nodeId + ' ' + hit.kind : null);
    if (hit && hit.nodeId === nodeId) return { hit, displayCadMm: window.__worldToCad(hit.worldPointM), at: [x0 + dx, y0 + dy], tried };
  }
  return { hit: null, at: [x0, y0], tried };
}"""


# a part-local CAD point (mm) of a node, where the assembly puts it and where it is shown now, from inspectionPose:
# assembled = F^-1 B F local, shown = F^-1 R^-1 (R D F local) (docs/designs/zxr.md 3.4)
ANCHOR_JS = """([nodeId, local]) => {
  const v = window.__studioView;
  const p = v.inspectionPose(nodeId);
  const g = [local[0] / 1000, local[2] / 1000, -local[1] / 1000];
  const apply = (e, q) => [0, 1, 2].map((i) => e[i] * q[0] + e[4 + i] * q[1] + e[8 + i] * q[2] + e[12 + i]);
  const toCad = (q) => [q[0] * 1000, -q[2] * 1000, q[1] * 1000];
  const world = apply(p.pose.root.elements, apply(p.pose.display.elements, g));
  return { assembledCadMm: toCad(apply(p.pose.assembled.elements, g)), displayCadMm: window.__worldToCad(world), worldM: world,
           offsetMm: [...p.pose.offsetMm], poseRevision: p.poseRevision };
}"""


def say(log: list[str], line: str) -> None:
    print(line, flush=True)
    log.append(line)


def translation_mm(matrix: list[float]) -> list[float]:
    """The translation of a model-root-local glTF matrix, as CAD mm ((x, y, z) glTF -> (x, -z, y) CAD)."""
    return [matrix[12] * 1000, -matrix[14] * 1000, matrix[13] * 1000]


def offset_mm(pose: dict) -> list[float]:
    a, d = translation_mm(pose["assembled"]), translation_mm(pose["display"])
    return [y - x for x, y in zip(a, d)]


def near(a, b, tol: float) -> bool:
    return all(abs(x - y) <= tol for x, y in zip(a, b, strict=True))


def fmt(v) -> str:
    return "(" + ", ".join(f"{x:.3f}" for x in v) + ")"


def run_example(pw, name: str, spec: dict, args, out: Path, log: list[str], failures: list[str]) -> dict:
    def check(ok: bool, what: str) -> None:
        say(log, ("   ok  " if ok else "   FAIL ") + f"[{name}] {what}")
        if not ok:
            failures.append(f"[{name}] {what}")

    ids = [spec["moving"], *spec["still"]]
    offset = spec["offset"]
    chrome = sorted(Path.home().glob(".cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell"))
    nss = sorted(Path.home().glob(".cache/ms-playwright/firefox-*/firefox"))
    launch_env = {**os.environ, **({"LD_LIBRARY_PATH": str(nss[-1])} if nss else {})}
    browser = pw.chromium.launch(executable_path=str(chrome[-1]) if chrome else None, env=launch_env,
                                 args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"])
    video_dir = Path(tempfile.mkdtemp(prefix=f"e06-video-{name}-"))
    recording = {} if args.no_video else {"record_video_dir": str(video_dir), "record_video_size": {"width": 1280, "height": 800}}
    context = browser.new_context(viewport={"width": 1280, "height": 800}, **recording)
    page = context.new_page()
    console: list[str] = []
    page.on("console", lambda m: console.append(f"{m.type}: {m.text}"))
    page.on("pageerror", lambda e: console.append(f"pageerror: {e}"))

    env = {**os.environ}
    if args.pythonpath:
        env["PYTHONPATH"] = os.pathsep.join(p for p in (args.pythonpath, env.get("PYTHONPATH")) if p)
    command = [args.python, "-c", "from simplecadapi.cli import main; main()", "edit", spec["notebook"],
               "--no-browser", "--host", "127.0.0.1", "--port", "0"]
    say(log, f"== {name}: sca {' '.join(command[3:])}  (from the repository root)")
    proc = subprocess.Popen(command, cwd=REPO, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env,
                            start_new_session=True)
    record: dict = {"example": name, "notebook": spec["notebook"], "plan": spec["notebook"].replace(".py", ".explode.json"),
                    "offsetMm": offset, "rounds": [], "hole": []}
    try:
        info = None
        for line in proc.stdout:  # type: ignore[union-attr]
            if line.startswith("SCA_EDITOR_READY"):
                info = json.loads(line.split(" ", 1)[1])
                break
        if info is None:
            raise RuntimeError("sca edit did not start")
        page.goto(info["url"])
        page.get_by_role("toolbar", name="Explode steps").wait_for(timeout=300_000)
        page.wait_for_function("() => window.__studioView?.engine?.presentedFrame?.binding?.bindingStatus === 'ready'", timeout=300_000)

        def settled(step: int) -> dict:
            page.wait_for_function(
                f"() => {{ const f = window.__studioView.engine.presentedFrame; return f && f.explode && f.explode.step === {step} && f.explode.settled; }}",
                timeout=20_000)
            page.wait_for_timeout(50)
            return page.evaluate(FRAME_JS, ids)

        frame0 = settled(0)
        nodes = page.evaluate("() => window.__studioView.nodes.map((n) => n.node_id)")
        check(sorted(nodes) == sorted(ids), f"nodes on screen {nodes}")
        record["backend"] = frame0["backend"]
        record["planRevision"] = frame0["explode"]["planRevision"]
        check(frame0["explode"]["stepCount"] == 1, f"plan bound: {frame0['explode']['stepCount']} step, revision {frame0['explode']['planRevision'][:19]}…")

        collapse = page.get_by_role("button", name="Collapse the inspector")
        if collapse.count():
            collapse.first.click()  # the inspector would cover part of the viewport in the recording
        page.evaluate(FRAMES_JS)
        cam = spec["camera"]
        d = cam["direction"]
        n = math.sqrt(sum(x * x for x in d))
        target = page.evaluate("(c) => window.__cadToWorld(c)", cam["target"])
        position = page.evaluate("(c) => window.__cadToWorld(c)", [t + cam["distance"] * x / n for t, x in zip(cam["target"], d)])
        up = page.evaluate("(c) => window.__cadToWorld(c, 0)", cam["up"])
        # the camera rig directly: SceneView.setCameraState re-applies the projection, which frames the model again
        page.evaluate("""(s) => { const v = window.__studioView; const c = v.engine.camera;
          const vec = (a) => c.position.clone().set(a[0], a[1], a[2]);
          v.rig.set({ position: vec(s.position), target: vec(s.target), up: vec(s.up) }, s.fov_deg); v.engine.invalidate(); }""",
                      {"position": position, "target": target, "up": up, "fov_deg": 35})
        page.wait_for_timeout(args.rest_ms)
        camera0 = page.evaluate(FRAME_JS, ids)["camera"]
        record["camera"] = {"cadMm": cam, "world": {"position": position, "target": target, "up": up, "fov_deg": 35}}
        page.evaluate(SAMPLER_JS, [ids])
        toolbar = page.get_by_role("toolbar", name="Explode steps")
        check("0/1" in toolbar.inner_text(), f"toolbar starts at {toolbar.inner_text().strip()!r}")

        anchor: dict = {}

        def pick_hole(label: str, shift: list[float]) -> dict | None:
            """The hole mouth at this pose.  The first call picks it (the shared hit) and keeps the hit's instance,
            entity and part-local point as the anchor, as an annotation would; every call then re-projects that anchor
            through inspectionPose (exact) and picks again where it is shown (the hit must be the same entity)."""
            hole = spec.get("hole")
            if not hole:
                return None
            c, r = hole["centre"], hole["radius"]
            if not anchor:
                aim = [c[0] + r, c[1], c[2]]  # the +x point of the mouth circle, which faces the camera
                got = page.evaluate(HIT_JS, [aim, spec["moving"]])
                if not got["hit"]:
                    check(False, f"hole mouth {label}: no hit on the shell (tried {got['tried']})")
                    return None
                anchor.update(got["hit"])
                local = anchor["localCadPointMm"]
                radial = math.hypot(local[0] - c[0], local[2] - c[2])
                check(abs(local[1] - c[1]) < 0.05 and abs(radial - r) < 0.15,
                      f"hole mouth picked: {anchor['kind']} {anchor['topologyToken']} on the countersink circle (y {local[1]:.3f}, r {radial:.3f} mm)")
            shown = page.evaluate(ANCHOR_JS, [anchor["nodeId"], anchor["localCadPointMm"]])
            again = page.evaluate(HIT_JS, [shown["displayCadMm"], spec["moving"]])
            hit = again["hit"]
            row = {"pose": label, "occurrenceKey": anchor["occurrenceKey"], "nodeId": anchor["nodeId"], "kind": anchor["kind"],
                   "topologyToken": anchor["topologyToken"], "localCadPointMm": anchor["localCadPointMm"],
                   "assembledCadPointMm": shown["assembledCadMm"], "displayCadPointMm": shown["displayCadMm"],
                   "offsetMm": shown["offsetMm"], "poseRevision": shown["poseRevision"],
                   "repick": hit and {"occurrenceKey": hit["occurrenceKey"], "kind": hit["kind"], "topologyToken": hit["topologyToken"],
                                      "localCadPointMm": hit["localCadPointMm"], "displayCadPointMm": again["displayCadMm"]}}
            say(log, f"   hole {label}: {row['occurrenceKey']} {row['kind']} {row['topologyToken']} local {fmt(row['localCadPointMm'])} "
                     f"assembled {fmt(row['assembledCadPointMm'])} display {fmt(row['displayCadPointMm'])}")
            check(near([d - a for a, d in zip(shown["assembledCadMm"], shown["displayCadMm"])], shift, 1e-6),
                  f"hole {label}: the anchor is shown at assembled + {fmt(shift)} mm")
            same = bool(hit) and (hit["occurrenceKey"], hit["kind"], hit["topologyToken"]) == (anchor["occurrenceKey"], anchor["kind"], anchor["topologyToken"])
            check(same and near(hit["localCadPointMm"], anchor["localCadPointMm"], 0.05),
                  f"hole {label}: picking where it is shown gives the same instance and entity, local point within 0.05 mm"
                  + (f" ({fmt(hit['localCadPointMm'])})" if hit else f" (tried {again['tried']})"))
            record["hole"].append(row)
            return row

        def act(button: str, step: int) -> tuple[dict, dict]:
            page.evaluate("() => { window.__e06.frames = []; window.__e06.on = true; }")
            page.get_by_role("button", name=button).click()
            frame = settled(step)
            page.wait_for_timeout(150)
            frames = page.evaluate("() => { window.__e06.on = false; return window.__e06.frames; }")
            poses = page.evaluate(POSE_JS, ids)
            return frame, {"frames": frames, "poses": poses}

        def check_motion(label: str, frames: list[dict], start: list[float], end: list[float]) -> dict:
            moving = [offset_mm(f["poses"][spec["moving"]]) for f in frames]
            # drop frames presented before the click took effect and after the end was reached (duplicates)
            path = [start] + [m for m in moving if not near(m, start, 1e-9) and not near(m, end, 1e-9)] + [end]
            total = math.dist(start, end)
            steps = [math.dist(a, b) for a, b in itertools.pairwise(path)]
            # in one direction: every in-between point lies on the segment, and the progress never goes back
            progress = [(sum((p - s) * (e - s) for p, s, e in zip(pt, start, end)) / (total * total)) if total else 1.0 for pt in path]
            off_line = max((math.dist(pt, [s + t * (e - s) for s, e in zip(start, end)]) for pt, t in zip(path, progress)), default=0.0)
            monotone = all(b >= a - 1e-9 for a, b in itertools.pairwise(progress))
            inbetween = len(path) - 2
            biggest = max(steps) / total if total else 0.0
            still_ok = all(f["poses"][s]["display"] == f["poses"][s]["assembled"] for f in frames for s in spec["still"])
            camera_ok = all(f["camera"] == camera0 for f in frames)
            check(monotone and off_line < 1e-6,
                  f"{label}: every presented pose on the straight path, never going back ({inbetween} in-between frames, "
                  f"largest frame step {biggest:.0%} of {total:.0f} mm)")
            check(still_ok, f"{label}: {', '.join(spec['still'])} stays assembled in all {len(frames)} frames")
            check(camera_ok, f"{label}: camera unchanged in every frame")
            duration = frames[-1]["t"] - frames[0]["t"] if frames else 0.0
            return {"label": label, "frames": len(frames), "inBetween": inbetween, "largestStepFraction": biggest,
                    "durationMs": duration, "path": path}

        baseline = page.evaluate(POSE_JS, ids)
        zero = [0.0, 0.0, 0.0]
        for i in (1, 2):
            say(log, f"-- {name} round {i}: next -> previous -> next -> reset")
            rnd: dict = {"round": i, "actions": []}
            if i == 1:
                pick_hole("round 1 start (step 0)", zero)
            for button, step, start, end in (("Next step", 1, zero, offset), ("Previous step", 0, offset, zero),
                                             ("Next step", 1, zero, offset), ("Reset explode", 0, offset, zero)):
                frame, got = act(button, step)
                motion = check_motion(f"round {i} {button.lower()} -> {step}", got["frames"], start, end)
                poses = got["poses"]
                moving = poses[spec["moving"]]
                moved = offset_mm(moving)
                check(near(moved, end, 1e-6) and near(moving["offsetMm"], end, 1e-6),
                      f"round {i} {button.lower()}: inspectionPose D - B = {fmt(moved)} mm (offsetMm {fmt(moving['offsetMm'])}), planned {fmt(end)}")
                check(all(poses[n]["assembled"] == baseline[n]["assembled"] and poses[n]["root"] == baseline[n]["root"] for n in ids),
                      f"round {i} {button.lower()}: every assembled matrix B and the root R unchanged")
                check(all(poses[s]["display"] == poses[s]["assembled"] for s in spec["still"]), f"round {i} {button.lower()}: still parts D = B exactly")
                if step == 0:
                    check(all(poses[n]["display"] == baseline[n]["display"] for n in ids), f"round {i} {button.lower()}: back to the first assembled pose, bit for bit")
                check(f"{step}/1" in toolbar.inner_text(), f"toolbar shows {step}/1")
                rnd["actions"].append({"button": button, "step": step, "motion": motion, "frame": frame, "poses": poses,
                                       "origins": {n: {"assembledMm": translation_mm(poses[n]["assembled"]),
                                                       "displayMm": translation_mm(poses[n]["display"])} for n in ids}})
                if i == 1 and button == "Next step" and len(rnd["actions"]) == 1:
                    page.screenshot(path=str(out / f"{name}-step1.png"), timeout=300_000)
                    pick_hole("round 1 moved (step 1)", offset)
                if i == 1 and button == "Reset explode":
                    pick_hole("round 1 reset (step 0)", zero)
                # rest: a software GPU (SwiftShader) rasterises the frames of a transition seconds after the page drew
                # them; the next action waits for that backlog, so its own animation gets frames (and the recording
                # can be watched).  On a hardware GPU a short rest is enough.
                page.wait_for_timeout(args.rest_ms)
            record["rounds"].append(rnd)
        r1, r2 = record["rounds"]
        same = all(a["poses"][n]["display"] == b["poses"][n]["display"] for a, b in zip(r1["actions"], r2["actions"]) for n in ids)
        check(same, "round 2 gives the same display matrices as round 1 after every action (no drift)")
        page.screenshot(path=str(out / f"{name}-step0.png"), timeout=300_000)

        if len(record["hole"]) == 3:
            first, moved, reset = record["hole"]
            check(first["occurrenceKey"] == "occ/u-link-motor-mount-assembly/shell", f"hole: instance key {first['occurrenceKey']}")
            check(near(moved["assembledCadPointMm"], first["assembledCadPointMm"], 1e-9) and near(reset["assembledCadPointMm"], first["assembledCadPointMm"], 1e-9),
                  "hole: its assembled point is the same at all three poses")
            shown = [b - a for a, b in zip(first["displayCadPointMm"], moved["displayCadPointMm"])]
            check(near(shown, offset, 1e-6), f"hole moved: the display point moved {fmt(shown)} mm")
            check(near(reset["displayCadPointMm"], first["displayCadPointMm"], 1e-9), "hole reset: shown at its first display point again")
        elif spec.get("hole"):
            check(False, f"hole: {len(record['hole'])} of 3 poses recorded")
    finally:
        # the page first (it saves the recording), then the server: a page left open would log failed reconnects
        video = page.video
        context.close()
        browser.close()
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=30)
        if video is not None:
            shutil.move(video.path(), out / f"{name}.webm")
        shutil.rmtree(video_dir, ignore_errors=True)
    errors = [c for c in console if c.startswith(("error", "pageerror")) or "[sca edit]" in c]
    check(not errors, f"console errors and [sca edit] warnings: {len(errors)}")
    for c in errors[:10]:
        say(log, "   " + c[:300])
    (out / f"{name}.json").write_text(json.dumps(record, indent=1), encoding="utf-8")
    return record


def table(record: dict) -> list[str]:
    lines = [f"### {record['example']}", "",
             f"Notebook `{record['notebook']}`, plan `{record['plan']}` (revision `{record['planRevision']}`), backend {record['backend']}.",
             "", "| round | action | step | moving part: assembled origin (mm) | display origin (mm) | D − B (mm) | other parts D − B | in-between frames | largest frame step |",
             "|---|---|---|---|---|---|---|---|---|"]
    for rnd in record["rounds"]:
        for a in rnd["actions"]:
            moving = next(iter(a["origins"]))
            o = a["origins"][moving]
            delta = [d - s for s, d in zip(o["assembledMm"], o["displayMm"])]
            others = [n for n in a["origins"] if n != moving]
            still = all(a["origins"][n]["assembledMm"] == a["origins"][n]["displayMm"] for n in others)
            lines.append(f"| {rnd['round']} | {a['button']} | {a['step']}/1 | {fmt(o['assembledMm'])} | {fmt(o['displayMm'])} | {fmt(delta)} | "
                         f"{'0 (exact)' if still else 'MOVED'} | {a['motion']['inBetween']} | {a['motion']['largestStepFraction']:.0%} |")
    if record["hole"]:
        lines += ["", ("Hole mouth of the shell (countersink circle, Ø5.4 mm, on the flat bottom y = 0.5 mm, hole at x = +12 mm). "
                       "The anchor is picked once at step 0; at each pose it is re-projected through `inspectionPose`, then "
                       "picked again where it is shown:"), "",
                  "| pose | instance key | entity | local anchor (mm) | assembled point (mm) | display point (mm) | D − B (mm) | re-pick: entity, local (mm) |",
                  "|---|---|---|---|---|---|---|---|"]
        for h in record["hole"]:
            again = h["repick"]
            repick = f"{again['kind']} `{again['topologyToken']}`, {fmt(again['localCadPointMm'])}" if again else "no hit"
            lines.append(f"| {h['pose']} | `{h['occurrenceKey']}` | {h['kind']} `{h['topologyToken']}` | {fmt(h['localCadPointMm'])} | "
                         f"{fmt(h['assembledCadPointMm'])} | {fmt(h['displayCadPointMm'])} | {fmt(h['offsetMm'])} | {repick} |")
    return lines + [""]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", type=Path, default=Path(tempfile.gettempdir()) / "e06-evidence")
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--pythonpath", default=None)
    parser.add_argument("--only", choices=sorted(EXAMPLES), default=None)
    parser.add_argument("--no-video", action="store_true", help="do not record the page")
    parser.add_argument("--rest-ms", type=int, default=6000, help="pause after each action (default 6000, for a software GPU)")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    log: list[str] = []
    failures: list[str] = []
    records = []
    with sync_playwright() as pw:
        for name, spec in EXAMPLES.items():
            if args.only and name != args.only:
                continue
            records.append(run_example(pw, name, spec, args, args.out, log, failures))
    say(log, f"== {len(failures)} failure(s)")
    report = ["# E-06 browser check", ""] + [line for r in records for line in table(r)] + ["```", *log, "```", ""]
    (args.out / "report.md").write_text("\n".join(report), encoding="utf-8")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
