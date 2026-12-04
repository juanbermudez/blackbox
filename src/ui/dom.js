export function node(tag, attributes, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value != null) element.setAttribute(key, value);
  }
  element.append(...children.filter((child) => child != null));
  return element;
}

export function button(label, activate, attributes = {}) {
  const element = node("button", { type: "button", ...attributes }, label);
  element.addEventListener("click", activate);
  return element;
}

export function featureTitle(id, tag = "strong") {
  return node(tag, { class: "feature", title: id, "aria-label": id }, id.replace("#", " · "));
}

export function badge(label, tone) {
  return node("span", { class: "badge", "data-tone": tone }, label);
}

export function notice(message) {
  return node("p", { class: "notice", role: "status" }, message);
}

export function recorded(value) {
  return String(value).slice(0, 4096);
}

export function ms(value) {
  return `${new Intl.NumberFormat("en", { maximumFractionDigits: 2 }).format(value)} ms`;
}

export function seconds(value) {
  return `${(value / 1000).toFixed(1)} s`;
}

export function bytes(value) {
  return new Intl.NumberFormat("en", {
    style: "unit",
    unit: value >= 1e6 ? "megabyte" : value >= 1e3 ? "kilobyte" : "byte",
    maximumFractionDigits: 1,
  }).format(value / (value >= 1e6 ? 1e6 : value >= 1e3 ? 1e3 : 1));
}

const verdicts = {
  "verified-live": ["Verified live", "fresh"],
  failed: ["Failed", "failed"],
  "source-only": ["Source only", "source"],
  blocked: ["Blocked", "blocked"],
  "verified-unreachable": ["Verified unreachable", "blocked"],
  "skipped-not-verified": ["Skipped", "source"],
};

export function proofHeader(proof) {
  const [label, tone] = verdicts[proof.verdict] ?? ["Unverified", "source"];
  const status = badge(label, tone);
  status.dataset.verdict = proof.verdict;
  return node("header", { class: "proof-heading" }, featureTitle(proof.feature, "h1"), status);
}
