import { z } from "zod";

export class ToolError extends Error {
  constructor(message: string, readonly fix: string) {
    super(message);
  }
}

export function actionable(error: unknown, fallback: string) {
  const what = error instanceof z.ZodError
    ? error.issues.map(({ path, message }) => [path.join("."), message].filter(Boolean).join(" ")).join("; ")
    : error instanceof Error ? error.message : String(error);
  return { error: what.replace(/\s+/gu, " "), fix: error instanceof ToolError ? error.fix : fallback };
}

export function errorText({ error, fix }: ReturnType<typeof actionable>) {
  return `error: ${error}; fix: ${fix}`;
}

export function shellArg(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
