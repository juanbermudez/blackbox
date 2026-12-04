import type { CoverageFeature } from "./coverage-shape.js";
import { sha256, canonical } from "./model.js";
import type { Feature } from "./model.js";
import { fileDigest, parseFeatureFile, repoPath } from "./feature-map.js";
import type { EvidenceReader } from "./reader.js";
import { readFileSync } from "node:fs";

export function coverage(reader: EvidenceReader, mapped: Feature[], target?: string): CoverageFeature[] {
  const features = mapped.length ? mapped : reader.all("SELECT DISTINCT feature_path FROM feature_ref ORDER BY feature_path")
    .flatMap(({ feature_path }) => {
      const path = String(feature_path);
      if (fileDigest(reader.root, path) === null) return [];
      return parseFeatureFile(path, readFileSync(repoPath(reader.root, path)));
    });
  return features.filter(({ id }) => target === undefined || id === target || id.split("#")[0] === target).map((feature) => {
    const rows = reader.coverageRows(feature.id);
    const recipeDigest = sha256(canonical(feature.recipe));
    const ways = feature.ways.map((way): CoverageFeature["ways"][number] => {
      const row = rows.find((row) => row.way === way.id);
      if (!row) return { ...way, state: "unproven" };
      if (row.state === "blocked" || row.state === "verified-unreachable") return { ...way, state: "unreachable" };
      if (row.state !== "verified-live" || row.runStatus !== "sealed" || row.failedWay) return { ...way, state: "unproven" };
      const stale = row.recipe !== recipeDigest || row.file !== feature.fileDigest ||
        Object.entries(row.sources).some(([path, digest]) => fileDigest(reader.root, path) !== digest);
      return { ...way, state: stale ? "stale" : "proven" };
    });
    return { feature: feature.id, ways, checks: feature.outcomeChecks };
  });
}
