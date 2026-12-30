import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import type { LocalChoices, ToolViewRow } from "../../src/display/row.ts";

export function clickControl(row: ToolViewRow, part: "call" | "result" | "result-body" | "source", choice: keyof LocalChoices, width = 80) {
  const component = part === "call" ? row.callComponent : part === "result" ? row.resultComponent
    : part === "source" ? row.parts.source : row.parts.result;
  const lines = component.render(width);
  const button = row.render(part, width).buttons.find(button => button.choice === choice);
  assert.ok(button, `missing control: ${choice}`);
  const { x, y } = button;
  assert.ok(visibleWidth(stripTerminalSequences(lines[y]!).trimEnd()) > x);
  const click: TuiMouseEvent = { type: "click", button: "left", x, y, screenX: x, screenY: y,
    width, height: lines.length, shift: false, ctrl: false, alt: false };
  assert.ok(component.handleMouse?.(click)?.handled);
  return click;
}
