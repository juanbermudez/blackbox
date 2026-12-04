import { bisector } from "d3-array";
import { scaleLinear } from "d3-scale";
import { curveMonotoneX } from "d3-shape";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { useElementSize } from "../vendor/bklit/components/charts/chart-parent-size";
import { LinePath, linePathD } from "../vendor/bklit/components/charts/line-path";
import { computeReferenceAreaRect } from "../vendor/bklit/components/charts/reference-area-geometry";

type Sample = { atMs: number; frameMs: number };
type PlotPoint = Sample & { sourceIndex: number };

type FrameChartProps = {
  samples: readonly Sample[];
  budgetMs: number;
  selectedIndex: number;
  onSelectIndex: (index: number) => void;
  domainStartMs?: number;
  domainEndMs?: number;
  onPreviewIndex?: (index: number | null) => void;
};

const topInset = 8;
const traceWidth = 1.5;
const touchDragThreshold = 4;
const nearestPoint = bisector((point: PlotPoint) => point.atMs).center;
const milliseconds = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

function snapRule(position: number, extent: number) {
  return Math.max(0.5, Math.min(Math.floor(extent) - 0.5, Math.round(position) + 0.5));
}

function pixelExtrema(points: PlotPoint[], x: (value: number) => number, width: number) {
  const columns: { column: number; low: PlotPoint; high: PlotPoint }[] = [];
  const renderPoints: PlotPoint[] = [points[0]];
  let start = 0;
  while (start < points.length) {
    const column = Math.min(width - 1, Math.floor(x(points[start].atMs)));
    let low = start;
    let high = start;
    let end = start + 1;
    while (end < points.length && Math.min(width - 1, Math.floor(x(points[end].atMs))) === column) {
      if (points[end].frameMs < points[low].frameMs) low = end;
      if (points[end].frameMs > points[high].frameMs) high = end;
      end++;
    }

    const earlier = points[Math.min(low, high)];
    const later = points[Math.max(low, high)];
    if (renderPoints.at(-1) !== earlier) renderPoints.push(earlier);
    if (earlier !== later) renderPoints.push(later);
    columns.push({ column, low: points[low], high: points[high] });
    start = end;
  }

  const last = points[points.length - 1];
  if (renderPoints.at(-1) !== last) renderPoints.push(last);
  return { columns, renderPoints };
}

export function FrameChart({
  samples,
  budgetMs,
  selectedIndex,
  onSelectIndex,
  domainStartMs,
  domainEndMs,
  onPreviewIndex,
}: FrameChartProps) {
  const container = useRef<HTMLDivElement>(null);
  const { width, height } = useElementSize(container, 10);
  const plotHeight = Math.max(0, height - topInset);
  const signalClip = `evidence-frame-signal-${useId()}`;
  const [previewPoint, setPreviewPoint] = useState<PlotPoint | null>(null);
  const currentPreview = useRef<PlotPoint | null>(null);
  const drag = useRef<{ id: number; startX: number; startY: number; selecting: boolean; committed?: number } | null>(null);
  const previewCallback = useRef(onPreviewIndex);

  const points = useMemo(() => samples
    .flatMap((sample, sourceIndex) => Number.isFinite(sample.atMs) && Number.isFinite(sample.frameMs)
      ? [{ ...sample, sourceIndex }]
      : [])
    .sort((a, b) => a.atMs - b.atMs), [samples]);
  const first = points[0]?.atMs ?? 0;
  const last = points.at(-1)?.atMs ?? first;
  const start = domainStartMs ?? first;
  const end = domainEndMs ?? last;
  const validDomain = Number.isFinite(start) && Number.isFinite(end) && start < end;
  const xStart = validDomain ? start : first;
  const xEnd = validDomain ? end : last;
  const visible = useMemo(() => points.filter(({ atMs }) => atMs >= xStart && atMs <= xEnd),
    [points, xStart, xEnd]);
  const peak = useMemo(() => visible.reduce((max, point) => Math.max(max, point.frameMs), 0), [visible]);
  const budget = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : 0;
  const yMax = budget > 0
    ? Math.max(Math.min(peak, 6 * budget), 1.25 * budget)
    : Math.max(peak, 1);

  const x = useMemo(() => scaleLinear().domain([xStart, xEnd]).range([0, width]), [width, xStart, xEnd]);
  const y = useMemo(() => scaleLinear().domain([0, yMax]).range([plotHeight, 0]).clamp(true), [plotHeight, yMax]);
  const dense = width > 0 && visible.length > 3 * width;
  const path = useMemo(() => {
    if (!visible.length || width < 1) return "";
    const extrema = visible.length > 2 * width ? pixelExtrema(visible, x, width) : undefined;
    if (dense && extrema) {
      return extrema.columns.map(({ column, low, high }) => {
        const top = Math.round(y(high.frameMs));
        const bottom = Math.max(top + 1, Math.round(y(low.frameMs)));
        return `M${column},${top}h1V${bottom}h-1Z`;
      }).join("");
    }
    return linePathD(extrema?.renderPoints ?? visible, {
      x: (point) => x(point.atMs),
      y: (point) => y(point.frameMs),
      curve: curveMonotoneX,
    });
  }, [dense, visible, width, x, y]);
  const budgetArea = computeReferenceAreaRect({
    innerWidth: width, innerHeight: plotHeight, xScale: (value) => x(value.getTime()),
    yScale: y, y2: budget,
  });
  const capY = snapRule(y(budget), plotHeight);
  const baselineY = snapRule(plotHeight - 1, plotHeight);
  const budgetLabel = `${milliseconds.format(budget)} ms budget`;
  const labelY = Math.max(11, capY - 3);
  const labelLeft = width - 6 - budgetLabel.length * 7;
  const labelOverlapsTrace = visible.some((point, index) => {
    if (x(point.atMs) < labelLeft) return false;
    const current = y(point.frameMs);
    const previous = y(visible[Math.max(0, index - 1)].frameMs);
    return Math.min(current, previous) <= labelY + 2 && Math.max(current, previous) >= labelY - 12;
  });

  const selected = samples[selectedIndex];
  const pin = selected && Number.isFinite(selected.frameMs) && selected.atMs >= xStart && selected.atMs <= xEnd
    ? { x: Math.round(x(selected.atMs)), y: Math.round(y(selected.frameMs)), clipped: selected.frameMs > yMax }
    : null;
  const hover = previewPoint && visible.includes(previewPoint)
    ? { x: Math.round(x(previewPoint.atMs)), y: Math.round(y(previewPoint.frameMs)) }
    : null;

  useEffect(() => { previewCallback.current = onPreviewIndex; }, [onPreviewIndex]);

  useEffect(() => () => {
    if (currentPreview.current) {
      currentPreview.current = null;
      previewCallback.current?.(null);
    }
  }, [visible]);

  function setPreview(point: PlotPoint | null) {
    if (currentPreview.current === point) return;
    currentPreview.current = point;
    setPreviewPoint(point);
    previewCallback.current?.(point?.sourceIndex ?? null);
  }

  function selectAt(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width) return;
    const pixel = (event.clientX - bounds.left) * width / bounds.width;
    const point = visible[nearestPoint(visible, x.invert(pixel))];
    if (!point) return;
    setPreview(point);
    const active = drag.current;
    if (commit && active && active.committed !== point.sourceIndex) {
      active.committed = point.sourceIndex;
      onSelectIndex(point.sourceIndex);
    }
  }

  function endPointer(event: PointerEvent<HTMLDivElement>, cancelled: boolean) {
    if (drag.current?.id !== event.pointerId) return;
    if (!cancelled) selectAt(event, true);
    drag.current = null;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (cancelled || event.pointerType === "touch" ||
      event.clientX < bounds.left || event.clientX > bounds.right ||
      event.clientY < bounds.top || event.clientY > bounds.bottom) setPreview(null);
  }

  if (points.length === 0) {
    return <div ref={container}><p className="evidence-frame-empty">No frame-time samples.</p></div>;
  }

  return (
    <div className="evidence-frame-plot" ref={container}>
      {width > 0 && plotHeight > 0 && (
        <>
          <svg aria-hidden="true" width={width} height={height} data-dense={dense || undefined}>
            <g transform={`translate(0 ${topInset})`}>
              {budgetArea && <rect className="evidence-frame-budget" {...budgetArea} />}
              <defs>
                <clipPath id={signalClip}><rect width={width} height={y(budget)} /></clipPath>
              </defs>
              {dense ? <>
                <path className="evidence-frame-envelope" d={path} />
                <path className="evidence-frame-envelope evidence-frame-envelope-signal" d={path}
                  clipPath={`url(#${signalClip})`} />
              </> : <>
                <LinePath className="evidence-frame-trace" d={path} fill="none" strokeWidth={traceWidth} />
                <LinePath className="evidence-frame-trace evidence-frame-trace-signal" d={path} fill="none"
                  clipPath={`url(#${signalClip})`} strokeWidth={traceWidth} />
              </>}
              <line className="evidence-frame-baseline" x2={width} y1={baselineY} y2={baselineY} />
              <line className="evidence-frame-budget-rule" x2={width} y1={capY} y2={capY} />
              {hover && (
                <g className="evidence-frame-preview">
                  <line x1={snapRule(hover.x, width)} x2={snapRule(hover.x, width)} y2={plotHeight} />
                  <circle cx={hover.x} cy={hover.y} r={2.5} />
                </g>
              )}
              {pin && (
                <g className="evidence-frame-selection" data-frame-index={selectedIndex}
                  data-over={selected.frameMs > budget ? "" : undefined}>
                  <line className="evidence-frame-cursor" x1={snapRule(pin.x, width)} x2={snapRule(pin.x, width)}
                    y1={pin.y} y2={plotHeight} />
                  {pin.clipped ? (
                    <path className="evidence-frame-clipped-arrow"
                      d={`M${pin.x - 3},-1 L${pin.x},-6 L${pin.x + 3},-1`} />
                  ) : <circle className="evidence-frame-pin-dot" cx={pin.x} cy={pin.y} r={3.5} />}
                </g>
              )}
              <text className="evidence-frame-budget-label" x={width - 3}
                y={labelOverlapsTrace ? 11 : labelY} textAnchor="end">{budgetLabel}</text>
            </g>
          </svg>
          <div
            aria-hidden="true"
            className="evidence-frame-hit-target"
            style={{ top: topInset }}
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0) return;
              const selecting = event.pointerType !== "touch";
              drag.current = { id: event.pointerId, startX: event.clientX, startY: event.clientY, selecting };
              event.currentTarget.setPointerCapture(event.pointerId);
              selectAt(event, selecting);
            }}
            onPointerMove={(event) => {
              if (!event.isPrimary) return;
              const active = drag.current;
              if (active?.id === event.pointerId) {
                const dx = Math.abs(event.clientX - active.startX);
                const dy = Math.abs(event.clientY - active.startY);
                active.selecting ||= dx >= touchDragThreshold && dx > dy;
                if (active.selecting) selectAt(event, event.pointerType !== "touch");
              } else if (event.pointerType !== "touch") {
                selectAt(event, false);
              }
            }}
            onPointerLeave={() => { if (!drag.current) setPreview(null); }}
            onPointerUp={(event) => endPointer(event, false)}
            onPointerCancel={(event) => endPointer(event, true)}
            onLostPointerCapture={(event) => endPointer(event, true)}
          />
        </>
      )}
    </div>
  );
}
