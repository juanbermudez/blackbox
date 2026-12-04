import { Tabs, TabsIndicator, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";

export type ProofSection = "timeline" | "steps";

export function ProofTabs({ section, onSectionChange, timeline, steps, focusOnOpen, stepCount }: {
  section: ProofSection;
  onSectionChange: (section: ProofSection) => void;
  timeline: ReactNode;
  steps: ReactNode;
  focusOnOpen: boolean;
  stepCount: number;
}) {
  const tab = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (focusOnOpen) tab.current?.focus();
  }, [focusOnOpen]);

  return (
    <Tabs value={section} activation="manual" onValueChange={(next) => {
      if (next !== null) onSectionChange(next);
    }}>
      <TabsList className="section-buttons" aria-label="Proof views">
        <TabsTab value="timeline" ref={section === "timeline" ? tab : undefined}>Timeline</TabsTab>
        <TabsTab value="steps" ref={section === "steps" ? tab : undefined} aria-description={`${stepCount} recorded steps`}>
          Steps <span className="tab-count" aria-hidden="true">{stepCount}</span>
        </TabsTab>
        <TabsIndicator className="section-indicator" aria-hidden="true" />
      </TabsList>
      <TabsPanel className="timeline-body" value="timeline">{timeline}</TabsPanel>
      <TabsPanel className="timeline-body" value="steps">{steps}</TabsPanel>
    </Tabs>
  );
}
