import { useEffect, useState } from "react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";

import { annotationArrowPoints, EMPTY_ANNOTATION_SNAPSHOT, type AnnotationSnapshot } from "@/scene/annotation-layer";
import type { SceneView } from "@/scene/scene-view";

/** The presentational overlay of the annotations visible in one presented frame.  Positions and the label box are the
 * frame snapshot's canvas-local CSS pixels; the overlay takes no pointer events (labels are edited from the panel), so
 * it never competes with viewport picking or measurement.  The subscribe wrapper below keeps every frame update inside
 * this component instead of re-rendering the whole App. */
export function AnnotationsOverlayContent({ snapshot }: { snapshot: AnnotationSnapshot }) {
  if (!snapshot.frame || !snapshot.viewport || snapshot.visible.length === 0) return null;
  const { widthCss, heightCss } = snapshot.viewport;
  const style = snapshot.style;
  return (
    <div data-annotations-overlay="" className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
      <svg className="absolute inset-0 h-full w-full" viewBox={`0 0 ${widthCss} ${heightCss}`} preserveAspectRatio="none">
        {snapshot.visible.map((item) => {
          const { line, head } = annotationArrowPoints(item, style);
          return (
            <g key={item.id} data-annotation-id={item.id}>
              <line x1={line[0]} y1={line[1]} x2={line[2]} y2={line[3]} stroke={style.color} strokeWidth={style.lineWidthPx} />
              <polygon
                points={`${head[0]},${head[1]} ${head[2]},${head[3]} ${head[4]},${head[5]}`}
                fill={style.color}
              />
            </g>
          );
        })}
      </svg>
      {snapshot.visible.map((item) => (
        <div
          key={item.id}
          data-annotation-id={item.id}
          className="absolute overflow-hidden"
          style={{
            left: item.labelCss[0],
            top: item.labelCss[1],
            transform: "translate(-50%, -50%)",
            boxSizing: "border-box",
            width: item.labelBox.widthPx,
            height: item.labelBox.heightPx,
            padding: `${item.labelBox.paddingYPx}px ${item.labelBox.paddingXPx}px`,
            border: `${item.labelBox.borderPx}px solid ${style.borderColor}`,
            borderRadius: style.borderRadiusPx,
            color: style.textColor,
            backgroundColor: style.backgroundColor,
            fontSize: item.labelBox.fontSizePx,
            fontFamily: item.labelBox.fontFamily,
            lineHeight: `${item.labelBox.lineHeightPx}px`,
          }}
        >
          {item.labelBox.lines.map((line, index) => (
            <div key={index} style={{ height: item.labelBox.lineHeightPx, whiteSpace: "pre" }}>{line || " "}</div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Subscribes to the viewport's annotation layer inside the overlay, so camera motion only re-renders this component.
 * Frame snapshots are committed synchronously inside the renderer's presented-frame callback: the labels, arrows and
 * visibility then land in the DOM before the same animation frame paints them alongside the canvas, so a moving part
 * (explode step) cannot leave its annotation one frame behind.  List-only updates (e.g. deleting the last note) use a
 * normal update; an empty list publishes no further frames, so it costs no per-frame React work. */
export function AnnotationsOverlay({
  viewRef,
  sceneVersion = 0,
}: {
  viewRef: RefObject<SceneView | null>;
  sceneVersion?: number;
}) {
  const [snapshot, setSnapshot] = useState<AnnotationSnapshot>(EMPTY_ANNOTATION_SNAPSHOT);
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const layer = view.annotations;
    const unsubscribe = layer.subscribe((next, reason) => {
      if (reason === 'frame') flushSync(() => setSnapshot(next));
      else setSnapshot(next);
    });
    setSnapshot(layer.snapshot());
    return unsubscribe;
  }, [viewRef, sceneVersion]);
  return <AnnotationsOverlayContent snapshot={snapshot} />;
}
