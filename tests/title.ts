import type { RequestView, ResultView } from "../src/presentation.ts";
import { toolView, viewTitle } from "../src/tool-view.ts";

export function titleFacts(name: string, request: RequestView, report: ResultView | undefined,
  started: boolean, complete: boolean, isError: boolean, actualName: boolean, commandPreview: boolean) {
  const phase = complete ? isError ? "failed" : "returned" : started ? "running" : "pending";
  return viewTitle(toolView({ name, request, report, phase }), { titleMode: actualName ? "tool" : "action", commandPreview });
}
