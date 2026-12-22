import { annotationArrowPoints, type AnnotationSnapshot } from "@/scene/annotation-layer";

/** The viewport overlay of the annotations that are visible in the latest presented frame.  Positions are canvas-local
 * CSS pixels from the same frame snapshot; the overlay takes no pointer events (labels are edited from the panel), so
 * it never competes with viewport picking or measurement. */
export function AnnotationsOverlay({ snapshot }: { snapshot: AnnotationSnapshot }) {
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
          className="absolute max-w-[14rem] whitespace-pre-wrap break-words leading-4"
          style={{
            left: item.labelCss[0],
            top: item.labelCss[1],
            transform: "translate(-50%, -50%)",
            color: style.textColor,
            backgroundColor: style.backgroundColor,
            border: `1px solid ${style.borderColor}`,
            borderRadius: style.borderRadiusPx,
            padding: "2px 6px",
            fontSize: style.fontSizePx,
            fontFamily: style.fontFamily,
          }}
        >
          {item.text}
        </div>
      ))}
    </div>
  );
}
