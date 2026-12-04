import { Button as SdkButton } from "@ui-sdk/react/button";
import type { ComponentProps } from "react";

type FlightButtonProps = ComponentProps<typeof SdkButton> & { primary?: boolean };

export function Button({ primary, ...props }: FlightButtonProps) {
  return <SdkButton {...props} data-variant={primary ? "primary" : undefined} />;
}
