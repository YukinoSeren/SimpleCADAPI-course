# E-06 browser check

### pair

Notebook `examples/explode_steps/pair.py`, plan `examples/explode_steps/pair.explode.json` (revision `sha256:e987ca43d1a9fdf6e09b40e792c7c88f7ec91f5da717e688f27d33ef5cb45642`), backend WebGL2.

| round | action | step | moving part: assembled origin (mm) | display origin (mm) | D − B (mm) | other parts D − B | in-between frames | largest frame step |
|---|---|---|---|---|---|---|---|---|
| 1 | Next step | 1/1 | (3.000, 0.000, 0.000) | (23.000, 0.000, 0.000) | (20.000, 0.000, 0.000) | 0 (exact) | 18 | 20% |
| 1 | Previous step | 0/1 | (3.000, 0.000, 0.000) | (3.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | 0 (exact) | 18 | 24% |
| 1 | Next step | 1/1 | (3.000, 0.000, 0.000) | (23.000, 0.000, 0.000) | (20.000, 0.000, 0.000) | 0 (exact) | 10 | 34% |
| 1 | Reset explode | 0/1 | (3.000, 0.000, 0.000) | (3.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | 0 (exact) | 9 | 41% |
| 2 | Next step | 1/1 | (3.000, 0.000, 0.000) | (23.000, 0.000, 0.000) | (20.000, 0.000, 0.000) | 0 (exact) | 10 | 33% |
| 2 | Previous step | 0/1 | (3.000, 0.000, 0.000) | (3.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | 0 (exact) | 8 | 72% |
| 2 | Next step | 1/1 | (3.000, 0.000, 0.000) | (23.000, 0.000, 0.000) | (20.000, 0.000, 0.000) | 0 (exact) | 7 | 85% |
| 2 | Reset explode | 0/1 | (3.000, 0.000, 0.000) | (3.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | 0 (exact) | 12 | 23% |

### u-link

Notebook `examples/u_link_motor_mount/u_link_motor_mount.py`, plan `examples/u_link_motor_mount/u_link_motor_mount.explode.json` (revision `sha256:b9566a467428b033ed41c990d412cdab06cb398b84b0d3edd8ee5962781601e4`), backend WebGL2.

| round | action | step | moving part: assembled origin (mm) | display origin (mm) | D − B (mm) | other parts D − B | in-between frames | largest frame step |
|---|---|---|---|---|---|---|---|---|
| 1 | Next step | 1/1 | (0.000, 0.000, 0.000) | (0.000, -45.000, 0.000) | (0.000, -45.000, 0.000) | 0 (exact) | 13 | 41% |
| 1 | Previous step | 0/1 | (0.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | 0 (exact) | 15 | 29% |
| 1 | Next step | 1/1 | (0.000, 0.000, 0.000) | (0.000, -45.000, 0.000) | (0.000, -45.000, 0.000) | 0 (exact) | 4 | 88% |
| 1 | Reset explode | 0/1 | (0.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | 0 (exact) | 2 | 99% |
| 2 | Next step | 1/1 | (0.000, 0.000, 0.000) | (0.000, -45.000, 0.000) | (0.000, -45.000, 0.000) | 0 (exact) | 3 | 98% |
| 2 | Previous step | 0/1 | (0.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | 0 (exact) | 5 | 64% |
| 2 | Next step | 1/1 | (0.000, 0.000, 0.000) | (0.000, -45.000, 0.000) | (0.000, -45.000, 0.000) | 0 (exact) | 3 | 98% |
| 2 | Reset explode | 0/1 | (0.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | (0.000, 0.000, 0.000) | 0 (exact) | 4 | 97% |

Hole mouth of the shell (countersink circle, Ø5.4 mm, on the flat bottom y = 0.5 mm, hole at x = +12 mm). The anchor is picked once at step 0; at each pose it is re-projected through `inspectionPose`, then picked again where it is shown:

| pose | instance key | entity | local anchor (mm) | assembled point (mm) | display point (mm) | D − B (mm) | re-pick: entity, local (mm) |
|---|---|---|---|---|---|---|---|
| round 1 start (step 0) | `occ/u-link-motor-mount-assembly/shell` | edge `edge_57` | (14.699, 0.500, 0.000) | (14.699, 0.500, 0.000) | (14.699, 0.500, 0.000) | (0.000, 0.000, 0.000) | edge `edge_57`, (14.699, 0.500, 0.000) |
| round 1 moved (step 1) | `occ/u-link-motor-mount-assembly/shell` | edge `edge_57` | (14.699, 0.500, 0.000) | (14.699, 0.500, 0.000) | (14.699, -44.500, 0.000) | (0.000, -45.000, 0.000) | edge `edge_57`, (14.699, 0.500, 0.000) |
| round 1 reset (step 0) | `occ/u-link-motor-mount-assembly/shell` | edge `edge_57` | (14.699, 0.500, 0.000) | (14.699, 0.500, 0.000) | (14.699, 0.500, 0.000) | (0.000, 0.000, 0.000) | edge `edge_57`, (14.699, 0.500, 0.000) |

```
== pair: sca edit examples/explode_steps/pair.py --no-browser --host 127.0.0.1 --port 0  (from the repository root)
   ok  [pair] nodes on screen ['node/pair/base', 'node/pair/lid']
   ok  [pair] plan bound: 1 step, revision sha256:e987ca43d1a9…
   ok  [pair] toolbar starts at 'Assembled 0/1'
-- pair round 1: next -> previous -> next -> reset
   ok  [pair] round 1 next step -> 1: every presented pose on the straight path, never going back (18 in-between frames, largest frame step 20% of 20 mm)
   ok  [pair] round 1 next step -> 1: node/pair/base stays assembled in all 20 frames
   ok  [pair] round 1 next step -> 1: camera unchanged in every frame
   ok  [pair] round 1 next step: inspectionPose D - B = (20.000, 0.000, 0.000) mm (offsetMm (20.000, 0.000, 0.000)), planned (20.000, 0.000, 0.000)
   ok  [pair] round 1 next step: every assembled matrix B and the root R unchanged
   ok  [pair] round 1 next step: still parts D = B exactly
   ok  [pair] toolbar shows 1/1
   ok  [pair] round 1 previous step -> 0: every presented pose on the straight path, never going back (18 in-between frames, largest frame step 24% of 20 mm)
   ok  [pair] round 1 previous step -> 0: node/pair/base stays assembled in all 19 frames
   ok  [pair] round 1 previous step -> 0: camera unchanged in every frame
   ok  [pair] round 1 previous step: inspectionPose D - B = (0.000, 0.000, 0.000) mm (offsetMm (0.000, 0.000, 0.000)), planned (0.000, 0.000, 0.000)
   ok  [pair] round 1 previous step: every assembled matrix B and the root R unchanged
   ok  [pair] round 1 previous step: still parts D = B exactly
   ok  [pair] round 1 previous step: back to the first assembled pose, bit for bit
   ok  [pair] toolbar shows 0/1
   ok  [pair] round 1 next step -> 1: every presented pose on the straight path, never going back (10 in-between frames, largest frame step 34% of 20 mm)
   ok  [pair] round 1 next step -> 1: node/pair/base stays assembled in all 11 frames
   ok  [pair] round 1 next step -> 1: camera unchanged in every frame
   ok  [pair] round 1 next step: inspectionPose D - B = (20.000, 0.000, 0.000) mm (offsetMm (20.000, 0.000, 0.000)), planned (20.000, 0.000, 0.000)
   ok  [pair] round 1 next step: every assembled matrix B and the root R unchanged
   ok  [pair] round 1 next step: still parts D = B exactly
   ok  [pair] toolbar shows 1/1
   ok  [pair] round 1 reset explode -> 0: every presented pose on the straight path, never going back (9 in-between frames, largest frame step 41% of 20 mm)
   ok  [pair] round 1 reset explode -> 0: node/pair/base stays assembled in all 10 frames
   ok  [pair] round 1 reset explode -> 0: camera unchanged in every frame
   ok  [pair] round 1 reset explode: inspectionPose D - B = (0.000, 0.000, 0.000) mm (offsetMm (0.000, 0.000, 0.000)), planned (0.000, 0.000, 0.000)
   ok  [pair] round 1 reset explode: every assembled matrix B and the root R unchanged
   ok  [pair] round 1 reset explode: still parts D = B exactly
   ok  [pair] round 1 reset explode: back to the first assembled pose, bit for bit
   ok  [pair] toolbar shows 0/1
-- pair round 2: next -> previous -> next -> reset
   ok  [pair] round 2 next step -> 1: every presented pose on the straight path, never going back (10 in-between frames, largest frame step 33% of 20 mm)
   ok  [pair] round 2 next step -> 1: node/pair/base stays assembled in all 11 frames
   ok  [pair] round 2 next step -> 1: camera unchanged in every frame
   ok  [pair] round 2 next step: inspectionPose D - B = (20.000, 0.000, 0.000) mm (offsetMm (20.000, 0.000, 0.000)), planned (20.000, 0.000, 0.000)
   ok  [pair] round 2 next step: every assembled matrix B and the root R unchanged
   ok  [pair] round 2 next step: still parts D = B exactly
   ok  [pair] toolbar shows 1/1
   ok  [pair] round 2 previous step -> 0: every presented pose on the straight path, never going back (8 in-between frames, largest frame step 72% of 20 mm)
   ok  [pair] round 2 previous step -> 0: node/pair/base stays assembled in all 9 frames
   ok  [pair] round 2 previous step -> 0: camera unchanged in every frame
   ok  [pair] round 2 previous step: inspectionPose D - B = (0.000, 0.000, 0.000) mm (offsetMm (0.000, 0.000, 0.000)), planned (0.000, 0.000, 0.000)
   ok  [pair] round 2 previous step: every assembled matrix B and the root R unchanged
   ok  [pair] round 2 previous step: still parts D = B exactly
   ok  [pair] round 2 previous step: back to the first assembled pose, bit for bit
   ok  [pair] toolbar shows 0/1
   ok  [pair] round 2 next step -> 1: every presented pose on the straight path, never going back (7 in-between frames, largest frame step 85% of 20 mm)
   ok  [pair] round 2 next step -> 1: node/pair/base stays assembled in all 8 frames
   ok  [pair] round 2 next step -> 1: camera unchanged in every frame
   ok  [pair] round 2 next step: inspectionPose D - B = (20.000, 0.000, 0.000) mm (offsetMm (20.000, 0.000, 0.000)), planned (20.000, 0.000, 0.000)
   ok  [pair] round 2 next step: every assembled matrix B and the root R unchanged
   ok  [pair] round 2 next step: still parts D = B exactly
   ok  [pair] toolbar shows 1/1
   ok  [pair] round 2 reset explode -> 0: every presented pose on the straight path, never going back (12 in-between frames, largest frame step 23% of 20 mm)
   ok  [pair] round 2 reset explode -> 0: node/pair/base stays assembled in all 13 frames
   ok  [pair] round 2 reset explode -> 0: camera unchanged in every frame
   ok  [pair] round 2 reset explode: inspectionPose D - B = (0.000, 0.000, 0.000) mm (offsetMm (0.000, 0.000, 0.000)), planned (0.000, 0.000, 0.000)
   ok  [pair] round 2 reset explode: every assembled matrix B and the root R unchanged
   ok  [pair] round 2 reset explode: still parts D = B exactly
   ok  [pair] round 2 reset explode: back to the first assembled pose, bit for bit
   ok  [pair] toolbar shows 0/1
   ok  [pair] round 2 gives the same display matrices as round 1 after every action (no drift)
   ok  [pair] console errors and [sca edit] warnings: 0
== u-link: sca edit examples/u_link_motor_mount/u_link_motor_mount.py --no-browser --host 127.0.0.1 --port 0  (from the repository root)
   ok  [u-link] nodes on screen ['node/u-link-motor-mount-assembly/body', 'node/u-link-motor-mount-assembly/shell']
   ok  [u-link] plan bound: 1 step, revision sha256:b9566a467428…
   ok  [u-link] toolbar starts at 'Assembled 0/1'
-- u-link round 1: next -> previous -> next -> reset
   ok  [u-link] hole mouth picked: edge edge_57 on the countersink circle (y 0.500, r 2.699 mm)
   hole round 1 start (step 0): occ/u-link-motor-mount-assembly/shell edge edge_57 local (14.699, 0.500, 0.000) assembled (14.699, 0.500, 0.000) display (14.699, 0.500, 0.000)
   ok  [u-link] hole round 1 start (step 0): the anchor is shown at assembled + (0.000, 0.000, 0.000) mm
   ok  [u-link] hole round 1 start (step 0): picking where it is shown gives the same instance and entity, local point within 0.05 mm ((14.699, 0.500, 0.000))
   ok  [u-link] round 1 next step -> 1: every presented pose on the straight path, never going back (13 in-between frames, largest frame step 41% of 45 mm)
   ok  [u-link] round 1 next step -> 1: node/u-link-motor-mount-assembly/body stays assembled in all 15 frames
   ok  [u-link] round 1 next step -> 1: camera unchanged in every frame
   ok  [u-link] round 1 next step: inspectionPose D - B = (0.000, -45.000, 0.000) mm (offsetMm (0.000, -45.000, 0.000)), planned (0.000, -45.000, 0.000)
   ok  [u-link] round 1 next step: every assembled matrix B and the root R unchanged
   ok  [u-link] round 1 next step: still parts D = B exactly
   ok  [u-link] toolbar shows 1/1
   hole round 1 moved (step 1): occ/u-link-motor-mount-assembly/shell edge edge_57 local (14.699, 0.500, 0.000) assembled (14.699, 0.500, 0.000) display (14.699, -44.500, 0.000)
   ok  [u-link] hole round 1 moved (step 1): the anchor is shown at assembled + (0.000, -45.000, 0.000) mm
   ok  [u-link] hole round 1 moved (step 1): picking where it is shown gives the same instance and entity, local point within 0.05 mm ((14.699, 0.500, 0.000))
   ok  [u-link] round 1 previous step -> 0: every presented pose on the straight path, never going back (15 in-between frames, largest frame step 29% of 45 mm)
   ok  [u-link] round 1 previous step -> 0: node/u-link-motor-mount-assembly/body stays assembled in all 16 frames
   ok  [u-link] round 1 previous step -> 0: camera unchanged in every frame
   ok  [u-link] round 1 previous step: inspectionPose D - B = (0.000, 0.000, 0.000) mm (offsetMm (0.000, 0.000, 0.000)), planned (0.000, 0.000, 0.000)
   ok  [u-link] round 1 previous step: every assembled matrix B and the root R unchanged
   ok  [u-link] round 1 previous step: still parts D = B exactly
   ok  [u-link] round 1 previous step: back to the first assembled pose, bit for bit
   ok  [u-link] toolbar shows 0/1
   ok  [u-link] round 1 next step -> 1: every presented pose on the straight path, never going back (4 in-between frames, largest frame step 88% of 45 mm)
   ok  [u-link] round 1 next step -> 1: node/u-link-motor-mount-assembly/body stays assembled in all 5 frames
   ok  [u-link] round 1 next step -> 1: camera unchanged in every frame
   ok  [u-link] round 1 next step: inspectionPose D - B = (0.000, -45.000, 0.000) mm (offsetMm (0.000, -45.000, 0.000)), planned (0.000, -45.000, 0.000)
   ok  [u-link] round 1 next step: every assembled matrix B and the root R unchanged
   ok  [u-link] round 1 next step: still parts D = B exactly
   ok  [u-link] toolbar shows 1/1
   ok  [u-link] round 1 reset explode -> 0: every presented pose on the straight path, never going back (2 in-between frames, largest frame step 99% of 45 mm)
   ok  [u-link] round 1 reset explode -> 0: node/u-link-motor-mount-assembly/body stays assembled in all 3 frames
   ok  [u-link] round 1 reset explode -> 0: camera unchanged in every frame
   ok  [u-link] round 1 reset explode: inspectionPose D - B = (0.000, 0.000, 0.000) mm (offsetMm (0.000, 0.000, 0.000)), planned (0.000, 0.000, 0.000)
   ok  [u-link] round 1 reset explode: every assembled matrix B and the root R unchanged
   ok  [u-link] round 1 reset explode: still parts D = B exactly
   ok  [u-link] round 1 reset explode: back to the first assembled pose, bit for bit
   ok  [u-link] toolbar shows 0/1
   hole round 1 reset (step 0): occ/u-link-motor-mount-assembly/shell edge edge_57 local (14.699, 0.500, 0.000) assembled (14.699, 0.500, 0.000) display (14.699, 0.500, 0.000)
   ok  [u-link] hole round 1 reset (step 0): the anchor is shown at assembled + (0.000, 0.000, 0.000) mm
   ok  [u-link] hole round 1 reset (step 0): picking where it is shown gives the same instance and entity, local point within 0.05 mm ((14.699, 0.500, 0.000))
-- u-link round 2: next -> previous -> next -> reset
   ok  [u-link] round 2 next step -> 1: every presented pose on the straight path, never going back (3 in-between frames, largest frame step 98% of 45 mm)
   ok  [u-link] round 2 next step -> 1: node/u-link-motor-mount-assembly/body stays assembled in all 4 frames
   ok  [u-link] round 2 next step -> 1: camera unchanged in every frame
   ok  [u-link] round 2 next step: inspectionPose D - B = (0.000, -45.000, 0.000) mm (offsetMm (0.000, -45.000, 0.000)), planned (0.000, -45.000, 0.000)
   ok  [u-link] round 2 next step: every assembled matrix B and the root R unchanged
   ok  [u-link] round 2 next step: still parts D = B exactly
   ok  [u-link] toolbar shows 1/1
   ok  [u-link] round 2 previous step -> 0: every presented pose on the straight path, never going back (5 in-between frames, largest frame step 64% of 45 mm)
   ok  [u-link] round 2 previous step -> 0: node/u-link-motor-mount-assembly/body stays assembled in all 6 frames
   ok  [u-link] round 2 previous step -> 0: camera unchanged in every frame
   ok  [u-link] round 2 previous step: inspectionPose D - B = (0.000, 0.000, 0.000) mm (offsetMm (0.000, 0.000, 0.000)), planned (0.000, 0.000, 0.000)
   ok  [u-link] round 2 previous step: every assembled matrix B and the root R unchanged
   ok  [u-link] round 2 previous step: still parts D = B exactly
   ok  [u-link] round 2 previous step: back to the first assembled pose, bit for bit
   ok  [u-link] toolbar shows 0/1
   ok  [u-link] round 2 next step -> 1: every presented pose on the straight path, never going back (3 in-between frames, largest frame step 98% of 45 mm)
   ok  [u-link] round 2 next step -> 1: node/u-link-motor-mount-assembly/body stays assembled in all 4 frames
   ok  [u-link] round 2 next step -> 1: camera unchanged in every frame
   ok  [u-link] round 2 next step: inspectionPose D - B = (0.000, -45.000, 0.000) mm (offsetMm (0.000, -45.000, 0.000)), planned (0.000, -45.000, 0.000)
   ok  [u-link] round 2 next step: every assembled matrix B and the root R unchanged
   ok  [u-link] round 2 next step: still parts D = B exactly
   ok  [u-link] toolbar shows 1/1
   ok  [u-link] round 2 reset explode -> 0: every presented pose on the straight path, never going back (4 in-between frames, largest frame step 97% of 45 mm)
   ok  [u-link] round 2 reset explode -> 0: node/u-link-motor-mount-assembly/body stays assembled in all 5 frames
   ok  [u-link] round 2 reset explode -> 0: camera unchanged in every frame
   ok  [u-link] round 2 reset explode: inspectionPose D - B = (0.000, 0.000, 0.000) mm (offsetMm (0.000, 0.000, 0.000)), planned (0.000, 0.000, 0.000)
   ok  [u-link] round 2 reset explode: every assembled matrix B and the root R unchanged
   ok  [u-link] round 2 reset explode: still parts D = B exactly
   ok  [u-link] round 2 reset explode: back to the first assembled pose, bit for bit
   ok  [u-link] toolbar shows 0/1
   ok  [u-link] round 2 gives the same display matrices as round 1 after every action (no drift)
   ok  [u-link] hole: instance key occ/u-link-motor-mount-assembly/shell
   ok  [u-link] hole: its assembled point is the same at all three poses
   ok  [u-link] hole moved: the display point moved (0.000, -45.000, 0.000) mm
   ok  [u-link] hole reset: shown at its first display point again
   ok  [u-link] console errors and [sca edit] warnings: 0
== 0 failure(s)
```
