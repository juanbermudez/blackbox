import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { LegendItemProvider } from "../vendor/bklit/components/charts/legend/legend-context";
import { LegendLabel } from "../vendor/bklit/components/charts/legend/legend-label";
import { LegendMarker } from "../vendor/bklit/components/charts/legend/legend-marker";
import { LegendValue } from "../vendor/bklit/components/charts/legend/legend-value";

type FreshnessLegendProps = {
  items: readonly { label: string; count: number; color: string; state: string }[];
};

export function FreshnessLegend({ items }: FreshnessLegendProps) {
  return (
    <ul aria-label="Feature counts" className="legend evidence-freshness-legend" role="list">
      {items.map(({ label, count, color, state }, index) => (
        <li key={label} data-freshness-state={state}>
          <LegendItemProvider value={{
            item: { label, value: count, color },
            index,
            isHovered: false,
            isFaded: false,
            percentage: 0,
          }}>
            <LegendLabel className="evidence-freshness-label" />
            <LegendMarker className="evidence-freshness-swatch" />
            <LegendValue className="evidence-freshness-count" />
          </LegendItemProvider>
        </li>
      ))}
    </ul>
  );
}

type FreshnessTooltipProps = {
  containerRef: RefObject<HTMLDivElement | null>;
  anchor: HTMLElement | null;
  children: ReactNode;
  id?: string;
};

export function FreshnessTooltip({ containerRef, anchor, children, id }: FreshnessTooltipProps) {
  const panel = useRef<HTMLDivElement>(null);
  const [location, setLocation] = useState<{ x: number; y: number; width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!anchor || !container || !container.contains(anchor)) {
      setLocation(null);
      return;
    }
    function measure() {
      if (!anchor || !container) return;
      const wrapper = container.getBoundingClientRect();
      const cell = anchor.getBoundingClientRect();
      const scaleX = container.offsetWidth / (wrapper.width || 1);
      const scaleY = container.offsetHeight / (wrapper.height || 1);
      setLocation({
        x: (cell.left - wrapper.left + cell.width / 2) * scaleX - container.clientLeft,
        y: (cell.top - wrapper.top + cell.height / 2) * scaleY - container.clientTop,
        width: container.clientWidth,
        height: container.clientHeight,
      });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(anchor);
    container.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      container.removeEventListener("scroll", measure);
    };
  }, [anchor, containerRef]);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element || !location) return;
    const { x, y, width, height } = location;
    const offset = 8;
    const flip = x + element.offsetWidth + offset > width;
    // Bklit TooltipBox placement, using the static branch for the freshness grid.
    element.style.left = `${flip ? x - offset - element.offsetWidth : x + offset}px`;
    element.style.top = `${Math.max(offset, Math.min(y - element.offsetHeight / 2, height - element.offsetHeight - offset))}px`;
  }, [children, location]);

  if (!anchor || !location || location.width <= 20) return null;
  return (
    <div ref={panel} className="evidence-freshness-tooltip"
      style={{ maxWidth: Math.min(176, Math.floor(location.width / 2) - 8) }}>
      <div className="evidence-chart-tooltip-content" id={id}
        role={id ? "tooltip" : undefined} aria-hidden={id ? undefined : true}>
        {children}
      </div>
    </div>
  );
}
