import { type ClassValue, clsx } from "clsx";
export function cn(...inputs: ClassValue[]) {
  // The retained Bklit parts compose their defaults with Blackbox classes,
  // which supply no conflicting Tailwind utilities.
  return clsx(inputs);
}
