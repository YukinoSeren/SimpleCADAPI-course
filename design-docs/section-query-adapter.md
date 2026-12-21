# Formal section queries on a displayed instance

The course team assigned the adapter to zjc and acceptance to qfy on 2026-12-19.
The [task card](../docs/冲突评审/节点任务/剖切正式适配.md) defines the boundary and P0 checks.
The [wire contract](../src/simplecadapi/contracts/inspection-http-1.schema.json) is unchanged.

## Decisions

Resolve the occurrence and intersect its native shape inside a single kernel ticket. A separate
resolve call could refer to a binding that changed before the intersection. The HTTP handler
validates the entire input before admission. The shared dispatcher checks the binding at admission,
send and completion. Only pending requests with the same page, binding and section session can
replace each other. Each ticket owns its result file until the queue releases it, even when the
page disconnects. Dense polylines can exceed the kernel's console output limit. The queue worker
validates every returned sample before the final publication check.

An editor viewport owns a formal S-03 controller and contour layer. S-02 supplies the applied
target-local plane. The gate must vouch for the displayed preview, the renderer must agree on
the binding and the occurrence must map uniquely back to the target node. An invalid preview
leaves only the ordering watermark in the store. A byte load or unchanged notice for that
preview cannot reinstate the old binding.

## Calling from a tool

1. Update the clip with `view.setSectionClip({nodeId, localOriginMm, localNormal})` during drag.
   The normal points toward the retained side. Changes retire stale work immediately. Pose-only
   changes keep the result. Compare the two S-02 snapshots directly because repeated normalization
   of an oblique vector can change its low bits.
2. On release call `await view.sectionContours?.commit({max_chord_error_mm: 0.01})`.
   Sampling is optional. The controller retains the last sampling options for the target.
   Recommitting even the same plane produces a new request and plane revision.
3. Read `state` for the current result and `presentedState` for the last frame actually drawn.
   Standalone viewers without an editor preview store have no formal session.
4. Call `view.clearSectionClip()` to close the session. View disposal cancels requests and releases
   both subscriptions and the layer.

## Acceptance and commit sequence

| Decision or check | Evidence |
| --- | --- |
| Queue the native intersection against the confirmed occurrence | `feat(section): resolve and intersect the bound instance in one queued call` |
| Verify geometry, failures, ordering, cleanup and disconnection | `test(section): exercise formal HTTP replies and queue ownership` |
| Commit only the displayed local plane and preserve classified replies | `feat(section): commit the displayed plane to the formal contour layer` |
| Cover binding retirement, pose changes, replay and malformed replies | `test(section): verify viewport identity and formal transport failures` |

For an end-to-end check use a 60 mm tall tube with radii 20 and 12 mm. Set the plane at z=30
with normal [0, 0, -1] and commit with 1025 samples per edge. The area computed from the
polylines is about 804.243 mm², compared with the analytic 256π mm². Translating the node's
display matrix keeps that local result. At z=65 the raw counts must both be zero, the layer
cleared and the area null. An open wire or classified failure cannot supply a material area.
Image export, picking filters and section controls remain in their respective course tasks.

### Browser evidence

Chrome with WebGL2, a live editor and an independent marimo kernel, 2026-12-19.
The two captures show the same tube and z=30 mm plane. The first draws both loops.
After a sampling budget failure the second retains the clip and clears the contours.
The intervening pose and empty checks used the same binding and section session.

| S-03 frame | Request / plane revision | Result | Raw edges / vertices | Drawn contours | Area (mm²) |
| --- | --- | --- | --- | --- | --- |
| [10](section-query-adapter/middle.png) | 1 / 13 | ready | 2 / 2 | 2 | 804.242673 |
| 13 | 2 / 14 | ready after 7 mm display translation | 2 / 2 | 2 | 804.242673 |
| 16 | 3 / 27 | empty at z=65 mm | 0 / 0 | 0 | null |
| [18](section-query-adapter/budget.png) | 4 / 40 | budget_exceeded at 1e-8 mm chord error | 2 / 2 | 0 | null |
