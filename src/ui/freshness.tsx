import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { featureTitle, freshnessLabels as states } from "../human.js";
import type { FreshnessViewModel } from "./app.js";
import { FreshnessLegend, FreshnessTooltip } from "./components/freshness-charts.js";
import { ChoiceChip, ChoiceGroup } from "./components/choice.js";
import { Badge, FeatureTitle, recorded } from "./components/presentation.js";

type Feature = FreshnessViewModel["features"][number];
const stateOrder = ["fresh", "stale", "source", "blocked", "failed"] as const satisfies readonly Feature["state"][];
function FeatureRow({ feature, selected = false }: { feature: Feature; selected?: boolean }) {
  const { recipeChanged, changedFiles, prerequisite, state } = feature;
  return (
    <div className={selected ? "freshness-row selected-row" : "freshness-row"}
      id={selected ? "selected-feature" : undefined} role={selected ? "status" : undefined}>
      <FeatureTitle id={feature.feature} />
      <Badge tone={state}>{states[state]}</Badge>
      <div className="row-detail">
        {state === "stale" && <span>Changed since proof</span>}
        {recipeChanged && <span>Recipe changed</span>}
        {changedFiles.length > 0 && <span>{changedFiles.length} {changedFiles.length === 1 ? "file changed" : "files changed"}</span>}
        {prerequisite && <span>Needed · {recorded(prerequisite)}</span>}

      </div>
    </div>
  );
}

function FeatureGrid({ features, focusOnOpen }: { features: Feature[]; focusOnOpen: boolean }) {
  const [selected, select] = useState(() => features.find(({ state }) => state === "stale") ?? features[0]);
  const [hovered, setHovered] = useState<{ feature: Feature; anchor: HTMLElement } | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const activeTile = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (focusOnOpen) activeTile.current?.focus();
  }, [focusOnOpen]);
  const priority = features.filter((feature) => feature !== selected &&
    (feature.state === "stale" || feature.state === "failed" || feature.state === "blocked")).slice(0, 2);

  function moveRow(event: KeyboardEvent<HTMLDivElement>) {
    if (!grid.current || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    const cells = [...grid.current.querySelectorAll<HTMLButtonElement>("button")];
    const index = cells.findIndex((cell) => cell === event.target);
    if (index === -1) return;
    const columns = getComputedStyle(grid.current).gridTemplateColumns.split(" ").length;
    const next = Math.max(0, Math.min(cells.length - 1, index + (event.key === "ArrowUp" ? -columns : columns)));
    event.preventDefault();
    cells[next]?.focus();
  }

  return (
    <>
      <div className="freshness-tiles" ref={container}>
        <ChoiceGroup ref={grid} className="freshness-grid" aria-label="Features"
          value={[selected.feature]} deselectable={false} loop={false} onKeyDownCapture={moveRow}
          onValueChange={([id]) => {
            const feature = features.find((item) => item.feature === id);
            if (feature) select(feature);
          }}>
          {features.map((feature) => (
            <ChoiceChip key={feature.feature} value={feature.feature} className="tile" data-tone={feature.state}
              aria-label={`${featureTitle(feature.feature)} · ${states[feature.state]}`} aria-controls="selected-feature"
              ref={selected === feature ? activeTile : undefined}
              onFocus={() => select(feature)}
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") setHovered({ feature, anchor: event.currentTarget });
              }}
              onPointerLeave={() => setHovered(null)} />
          ))}
        </ChoiceGroup>
        <FreshnessTooltip containerRef={container} anchor={hovered?.anchor ?? null}>
          {hovered && <span aria-hidden="true">{featureTitle(hovered.feature.feature)} · {states[hovered.feature.state]}</span>}
        </FreshnessTooltip>
      </div>
      <div className="freshness-rows">
        <FeatureRow feature={selected} selected />
        {priority.map((feature) => <FeatureRow key={feature.feature} feature={feature} />)}
      </div>
    </>
  );
}

export function FreshnessContents({ model, expanded, focusOnOpen }: {
  model: FreshnessViewModel;
  expanded: boolean;
  focusOnOpen: boolean;
}) {
  const { features } = model;
  const counts = { fresh: 0, stale: 0, source: 0, blocked: 0, failed: 0 };
  for (const { state } of features) counts[state]++;
  const legend = <FreshnessLegend items={stateOrder.filter((state) => counts[state] > 0).map((state) => ({
    label: states[state], count: counts[state], state,
    color: state === "source" || state === "stale" ? "transparent" : `var(--tile-${state})`,
  }))} />;

  if (!expanded) return legend;
  return (
    <>
      <div className="freshness-summary">
        <strong aria-hidden="true">{features.length} features</strong>
        {legend}
      </div>
      <FeatureGrid features={features} focusOnOpen={focusOnOpen} />
    </>
  );
}
