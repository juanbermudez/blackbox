import { badge, button, featureTitle, node, notice, recorded } from "./dom.js";

const states = {
  fresh: { label: "Fresh", count: "proved since last change" },
  stale: { label: "Stale", count: "changed since proof" },
  source: { label: "Source only", count: "never proved live" },
  blocked: { label: "Blocked", count: "missing a prerequisite" },
  failed: { label: "Failed", count: "failed" },
};

function featureRow(feature, selected = false) {
  const data = [];
  if (feature.commit) data.push(node("span", { title: feature.commit },
    `${feature.state === "fresh" || feature.state === "stale" ? "Proved" : "Recorded"} on ${feature.commit.slice(0, 7)}`));
  if (feature.recipeChanged) data.push(node("span", {}, "Recipe changed"));
  if (feature.changedFiles.length) data.push(node("span", {},
    `Changed files · ${feature.changedFiles.map(recorded).join(", ")}`));
  if (feature.prerequisite) data.push(node("span", {},
    `Prerequisite · Untrusted recorded content · ${recorded(feature.prerequisite)}`));
  if (!data.length) data.push(node("span", {}, "No live proof"));
  return node("div", { class: selected ? "freshness-row selected-row" : "freshness-row" },
    featureTitle(feature.feature), badge(states[feature.state].label, feature.state),
    node("div", { class: "row-detail" }, ...data),
  );
}

export function freshnessView(model, expanded, open) {
  const features = model.features;
  const counts = Object.fromEntries(Object.keys(states).map((state) => [state, 0]));
  for (const feature of features) counts[feature.state]++;
  const title = node("h1", {}, "Freshness map");
  const legend = node("ul", { class: "legend", "aria-label": "Feature counts" },
    ...Object.entries(states).filter(([state]) => counts[state]).map(([state, meta]) =>
      node("li", {}, node("i", { class: "tile", "data-tone": state, "aria-hidden": "true" }), `${counts[state]} ${meta.count}`),
    ),
  );
  const card = node("section", { class: "card freshness" }, title);
  if (!features.length) {
    card.append(notice("No features in this view."));
    return card;
  }
  if (!expanded) {
    card.append(legend);
    if (open) card.append(node("div", { class: "actions" }, button("Open map", open, { class: "primary" })));
    return card;
  }

  const detail = node("div", { id: "selected-feature", role: "status" });
  const grid = node("div", { class: "freshness-grid", role: "group", "aria-label": "Features" });
  const priority = node("div", { class: "freshness-priority" });
  let selected = -1;
  const cells = features.map((feature, index) => button("", () => select(index), {
    class: "tile", "data-tone": feature.state, tabindex: "-1", title: feature.feature,
    "aria-label": `${feature.feature} · ${states[feature.state].label}`, "aria-controls": "selected-feature",
  }));

  function select(index, focus = false) {
    if (selected >= 0) {
      cells[selected].tabIndex = -1;
      cells[selected].setAttribute("aria-pressed", "false");
    }
    selected = index;
    const cell = cells[index];
    cell.tabIndex = 0;
    cell.setAttribute("aria-pressed", "true");
    detail.replaceChildren(featureRow(features[index], true));
    priority.replaceChildren(...features
      .filter((feature, position) => position !== index && ["stale", "failed", "blocked"].includes(feature.state))
      .slice(0, 2).map((feature) => featureRow(feature)));
    if (focus) cell.focus();
  }

  grid.append(...cells);
  for (const cell of cells) cell.setAttribute("aria-pressed", "false");
  grid.addEventListener("keydown", (event) => {
    if (event.target !== cells[selected]) return;
    const columns = getComputedStyle(grid).gridTemplateColumns.split(" ").length;
    const positions = {
      ArrowLeft: selected - 1, ArrowRight: selected + 1, ArrowUp: selected - columns, ArrowDown: selected + columns,
      Home: 0, End: cells.length - 1,
    };
    const next = positions[event.key];
    if (typeof next !== "number") return;
    event.preventDefault();
    select(Math.max(0, Math.min(cells.length - 1, next)), true);
  });
  select(Math.max(0, features.findIndex(({ state }) => state === "stale")));
  title.append(node("span", { class: "sr-only" }, ` · ${features.length} features`));
  card.append(node("div", { class: "freshness-summary" },
    node("strong", { "aria-hidden": "true" }, `${features.length} features`), legend),
  grid, detail, priority);
  return card;
}
