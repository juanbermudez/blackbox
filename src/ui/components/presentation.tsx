import type { ReactNode } from "react";
import { featureTitle, verdictDisplay } from "../../human.js";

type Tone = "fresh" | "stale" | "source" | "blocked" | "failed";

export function FeatureTitle({ id, heading = false }: { id: string; heading?: boolean }) {
  const Tag = heading ? "h1" : "strong";
  return <Tag className="feature">{featureTitle(id)}</Tag>;
}

export function Badge({ children, tone, verdict }: { children: ReactNode; tone: Tone; verdict?: string }) {
  return <span className="badge" data-tone={tone} data-verdict={verdict}>{children}</span>;
}

export function Notice({ children, id }: { children?: ReactNode; id?: string }) {
  return <p id={id} className="notice" role="status">{children}</p>;
}

export function afterShellPaint<T>(load: () => Promise<T>) {
  if (document.visibilityState !== "visible") return load();
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }).then(load);
}

export function recorded(value: unknown) {
  return String(value).slice(0, 4096);
}

export function ms(value: number) {
  return value >= 1000 ? seconds(value) : `${value.toFixed(1)} ms`;
}

export function seconds(value: number) {
  return `${(value / 1000).toFixed(1)} s`;
}

export function bytes(value: number) {
  return new Intl.NumberFormat("en", {
    style: "unit",
    unit: value >= 1e6 ? "megabyte" : value >= 1e3 ? "kilobyte" : "byte",
    maximumFractionDigits: 1,
  }).format(value / (value >= 1e6 ? 1e6 : value >= 1e3 ? 1e3 : 1));
}

export function ProofHeader({ proof }: { proof: Parameters<typeof verdictDisplay>[0] & { feature: string } }) {
  const { label, tone } = verdictDisplay(proof);
  return (
    <header className="proof-heading">
      <svg className="flight-case-mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
        <path fill="currentColor" fillRule="evenodd"
          d="M7 5h18v3h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3v3H7v-3H4a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2h3Zm0 9v4h18v-4Z" />
      </svg>
      <FeatureTitle id={proof.feature} heading />
      <Badge tone={tone} verdict={proof.verdict}>{label}</Badge>
    </header>
  );
}
