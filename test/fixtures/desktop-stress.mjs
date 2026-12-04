const workloads = {
  empty: { steps: 0, samples: 0, features: 0, frames: 0 },
  one: { steps: 1, samples: 1, features: 1, frames: 1 },
  many: { steps: 137, samples: 250, features: 87, frames: 1 },
  worst: { steps: 137, samples: 4000, features: 600, frames: 1 },
};

export function stressViews(timeline, freshness, scenario) {
  const { steps, samples, features, frames } = workloads[scenario];
  const duration = steps * 80;
  const feature = "settings-billing-and-usage#enterprise-seat-reassignment-confirmation-dialog-dark";
  const longIntent = "Review the captured interactions and verify the recorded outcome. ".repeat(4).trim();
  const recordedSteps = Array.from({ length: steps }, (_, index) => ({
    ...timeline.steps[index % timeline.steps.length],
    step: index + 1,
    fromMs: index * 80,
    toMs: index * 80 + (index === 0 ? 0 : 80),
    intent: scenario === "worst" && index === Math.floor(steps / 2) ? longIntent
      : ["再読み込みして結果を確認する", "https://example.invalid/fixture", "Review the long recorded step. ".repeat(6), ""][index % 4],
    result: ["pass", "fail", "skip", null][index % 4],
  }));
  const passed = recordedSteps.filter((step) => step.result === "pass").length;
  const verdict = steps === 0 ? "source-only" : passed === steps ? "verified-live" : "failed";
  return {
    timeline: {
      ...timeline,
      frameCount: frames,
      frameBytes: frames ? timeline.frameBytes : 0,
      proof: {
        ...timeline.proof,
        feature,
        verdict,
        runState: recordedSteps.some((step) => step.result === null) ? "incomplete" : "sealed",
        passed,
        steps,
        slowestFrameMs: samples ? 2340 : null,
        frameBudgetMs: scenario === "worst" ? 16.7 : 50,
      },
      steps: recordedSteps,
      samples: Array.from({ length: samples }, (_, index) => ({
        atMs: samples <= 1 ? 0 : index * duration / (samples - 1),
        frameMs: index === Math.floor(samples / 2) ? 2340 : 8 + index % 37,
      })),
      moments: [{ ...timeline.moments[0], step: null, machineLine: "load 11.0244140625 · swap 7893.00M" }],
    },
    freshness: {
      ...freshness,
      features: Array.from({ length: features }, (_, index) => ({
        ...freshness.features[index % freshness.features.length],
        feature: index === 0 ? feature : `synthetic#feature-${index}`,
        changedFiles: index === 1
          ? Array.from({ length: 14 }, (_, file) => `synthetic/change-${file}.ts`)
          : [],
      })),
    },
  };
}
