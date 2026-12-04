import type { ReactNode } from "react";

type Cell = {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  tone?: "signal";
};

export function StatRow({ cells, accent = false }: {
  cells: readonly Cell[];
  accent?: boolean;
}) {
  return (
    <dl className="stats" data-count={cells.length} data-accent={accent || undefined}>
      {cells.map(({ label, value, note, tone }) => (
        <div className="stat" key={label} data-over={tone === "signal" || undefined}>
          <dt>{label}</dt>
          <dd>{value}</dd>
          {note != null && <dd className="stat-note">{note}</dd>}
        </div>
      ))}
    </dl>
  );
}
