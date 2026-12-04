import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger } from "@ui-sdk/react/accordion";
import { Fragment, useMemo } from "react";
import type { TimelineViewModel } from "../app.js";
import { Button } from "./button.js";
import { Badge, ms, Notice, recorded, seconds } from "./presentation.js";

type Step = TimelineViewModel["steps"][number];
type Sample = TimelineViewModel["samples"][number];

const outcomes = {
  pass: { label: "Passed", tone: "fresh" },
  fail: { label: "Failed", tone: "failed" },
  skip: { label: "Skipped", tone: "source" },
  incomplete: { label: "Incomplete", tone: "source" },
} as const;

function peakBetween(samples: readonly Sample[], start: number, end: number) {
  let first = 0;
  let limit = samples.length;
  while (first < limit) {
    const middle = Math.floor((first + limit) / 2);
    if (samples[middle].atMs < start) first = middle + 1;
    else limit = middle;
  }
  let peak: number | undefined;
  for (let index = first; index < samples.length && samples[index].atMs <= end; index++) {
    const { frameMs } = samples[index];
    peak = peak === undefined ? frameMs : Math.max(peak, frameMs);
  }
  return peak;
}

export function Steps({ steps, samples, selectedStep, budget, onSeeStep }: {
  steps: readonly Step[];
  samples: readonly Sample[];
  selectedStep: number | undefined;
  budget: number;
  onSeeStep: (step: Step) => void;
}) {
  const rows = useMemo(() => {
    const orderedSteps = steps.toSorted((left, right) => left.fromMs - right.fromMs);
    const orderedSamples = samples.toSorted((left, right) => left.atMs - right.atMs);
    return orderedSteps.map((step, index) => ({
      step,
      peak: peakBetween(orderedSamples, step.fromMs, step.toMs ?? orderedSteps[index + 1]?.fromMs ?? Infinity),
    }));
  }, [samples, steps]);

  return (
    <section id="steps" className="steps-view">
      <h2>Steps</h2>
      {rows.length === 0 ? <Notice>No steps were recorded.</Notice> : (
        <>
          <Accordion className="steps-accordion">
            {rows.map(({ step, peak }) => {
              const outcome = outcomes[step.result ?? "incomplete"];
              const selected = step.step === selectedStep;
              const intent = step.intent.trim() ? recorded(step.intent) : "No recorded intent";
              const details = [
                ["Expected", step.expected],
                ["Observed", step.observed],
              ];
              return (
                <AccordionItem key={step.step} value={String(step.step)}>
                  <AccordionHeader aria-label={`${step.step}. ${intent}`}>
                    <AccordionTrigger className="steps-trigger" aria-current={selected ? "step" : undefined}>
                      <span className="steps-number">{step.step}</span>
                      <span className="steps-intent" title={intent}>{intent}</span>
                      <span className="steps-peak" data-over={peak !== undefined && peak > budget || undefined}>
                        {peak !== undefined && <><span className="sr-only">Slowest frame </span>{ms(peak)}{peak > budget && " · Over budget"}</>}
                      </span>
                      <Badge tone={outcome.tone}>{outcome.label}</Badge>
                    </AccordionTrigger>
                  </AccordionHeader>
                  <AccordionPanel className="steps-panel">
                    <p className="muted">{seconds(step.fromMs)} into the session</p>
                    {details.some(([, value]) => value) && <dl>
                      {details.map(([label, value]) => value && (
                        <Fragment key={label}><dt>{label}</dt><dd className="capture">{recorded(value)}</dd></Fragment>
                      ))}
                    </dl>}
                    <Button onClick={() => onSeeStep(step)}>See step proof</Button>
                  </AccordionPanel>
                </AccordionItem>
              );
            })}
          </Accordion>
        </>
      )}
    </section>
  );
}
