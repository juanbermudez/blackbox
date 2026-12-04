import { z } from "zod";

export const coverageWay = z.object({
  id: z.string(), label: z.string(),
  state: z.enum(["proven", "stale", "unreachable", "unproven"]),
});
export const coverageFeature = z.object({
  feature: z.string(),
  ways: z.array(coverageWay),
  checks: z.array(z.object({ id: z.string(), label: z.string() })),
});
export type CoverageFeature = z.infer<typeof coverageFeature>;
