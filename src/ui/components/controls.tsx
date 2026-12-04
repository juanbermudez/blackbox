import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/react/popover";
import { Slider, SliderControl, SliderThumb, SliderTrack } from "@ui-sdk/react/slider";
import { useState } from "react";
import type { ReactNode, Ref } from "react";
import { ChoiceChip } from "./choice.js";

export function EventDisclosure({ open, onOpenChange, triggerRef, eventCount, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: Ref<HTMLButtonElement>;
  eventCount?: number;
  children: ReactNode;
}) {
  return (
    <Collapsible className="event-disclosure" open={open} onOpenChange={onOpenChange}>
      <h2>
        <CollapsibleTrigger ref={triggerRef} aria-label={open ? "Hide events" : "Show events"}>
          <span className="event-chevron" aria-hidden="true" />Events
          {eventCount !== undefined && <span className="event-count muted">{eventCount}</span>}
        </CollapsibleTrigger>
      </h2>
      <CollapsiblePanel className="event-panel">{children}</CollapsiblePanel>
    </Collapsible>
  );
}

export function DetailPopover({ label, title, children }: { label: string; title: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger className="detail-trigger">{label}</PopoverTrigger>
      <PopoverContent className="detail-popover" align="end" initialFocus="content">
        <PopoverTitle>{title}</PopoverTitle>
        {children}
      </PopoverContent>
    </Popover>
  );
}

export function FrameDialog({ src, alt, pixelWidth }: { src: string; alt: string; pixelWidth: number }) {
  const [actualSize, setActualSize] = useState(false);
  const nativeWidth = `${pixelWidth}px`;

  return (
    <Dialog onOpenChange={(open) => { if (open) setActualSize(false); }}>
      <DialogTrigger>Open frame</DialogTrigger>
      <DialogBackdrop className="frame-dialog-backdrop" />
      <DialogContent className="frame-dialog">
        <header className="frame-dialog-heading">
          <DialogTitle>Recorded frame</DialogTitle>
          <div className="frame-dialog-actions">
            <ChoiceChip pressed={actualSize} onPressedChange={setActualSize}>Actual size</ChoiceChip>
            <DialogClose>Close</DialogClose>
          </div>
        </header>
        <div className="frame-dialog-scroll" role="region" aria-label="Recorded frame preview" tabIndex={0}>
          <img src={src} alt={alt} style={{ inlineSize: actualSize ? nativeWidth : `min(100%, ${nativeWidth})`, blockSize: "auto" }} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function FrameTimeSlider({ index, count, format, onSelect }: {
  index: number;
  count: number;
  format: (index: number) => string;
  onSelect: (index: number) => void;
}) {
  return (
    <Slider
      className="frame-time-slider sr-only"
      aria-label="Frame samples"
      value={index}
      min={0}
      max={Math.max(1, count - 1)}
      readOnly={count === 1}
      format={format}
      onValueChange={onSelect}
    >
      <SliderControl>
        <SliderTrack>
          <SliderThumb aria-label="Frame time" />
        </SliderTrack>
      </SliderControl>
    </Slider>
  );
}
