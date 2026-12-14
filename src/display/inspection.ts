import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { safeText } from "./text.ts";

export type InspectionView = "arguments" | "source" | "result";

export interface InspectionItem {
  readonly name: string;
  inspectionSummary(width: number): string;
  inspectionLines(view: InspectionView, width: number): readonly string[];
}

const views: readonly InspectionView[] = ["arguments", "source", "result"];

export class InspectionMenu implements Component {
  private readonly items: readonly InspectionItem[];
  private readonly theme: Theme;
  private readonly redraw: () => void;
  private readonly done: () => void;
  private readonly height: () => number;
  private selected = 0;
  private detail: { readonly view: InspectionView; offset: number; readonly pendingScroll: (-1 | 1)[] } | undefined;

  constructor(items: readonly InspectionItem[], theme: Theme, redraw: () => void, done: () => void, height: () => number) {
    this.items = items;
    this.theme = theme;
    this.redraw = redraw;
    this.done = done;
    this.height = height;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const available = Math.max(1, Math.floor(this.height()) - 5);
    const count = Math.max(1, available - 2);
    const item = this.items[this.selected];
    const fit = (line: string) => truncateToWidth(safeText(line).replace(/\n/g, " "), Math.max(1, width));
    let body: readonly string[];
    let title: string;
    let help: string;
    const detail = this.detail;
    if (detail && item) {
      body = item.inspectionLines(detail.view, width);
      const maximum = Math.max(0, body.length - count);
      let offset = Math.min(detail.offset, maximum);

      // Pi can deliver several keys before painting this view. Reversing at an edge makes their order matter.
      for (const step of detail.pendingScroll) offset = Math.max(0, Math.min(maximum, offset + step));
      detail.pendingScroll.length = 0;
      detail.offset = offset;

      title = `Inspect ${this.selected + 1}. ${item.name} · ${detail.view} · ${offset + 1}/${Math.max(1, body.length)}`;
      body = body.slice(offset, offset + count);
      help = "↑/↓ scroll · ←/→ arguments/source/result · Esc back";
    } else {
      title = "Inspect tool";
      const start = Math.max(0, Math.min(this.items.length - count, this.selected - Math.floor(count / 2)));
      body = this.items.length ? this.items.slice(start, start + count).map((row, index) => {
        const position = start + index;
        const prefix = `${position === this.selected ? "›" : " "} ${position + 1}. `;
        const remaining = width - visibleWidth(prefix);
        return remaining > 0 ? prefix + row.inspectionSummary(remaining) : prefix;
      }) : ["No tool cards are available in this runtime."];
      help = "↑/↓ select · Enter inspect · Esc close";
    }
    if (available < 3) return [body[0] ?? title, help].slice(0, available).map(fit);
    return [this.theme.bold(fit(title)), ...body.map(fit), fit(help)];
  }

  private openView(view: InspectionView): void {
    this.detail = { view, offset: 0, pendingScroll: [] };
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      if (this.detail) this.detail = undefined;
      else this.done();
    } else if (this.detail) {
      if (matchesKey(data, "up")) this.detail.pendingScroll.push(-1);
      else if (matchesKey(data, "down")) this.detail.pendingScroll.push(1);
      else if (matchesKey(data, "left") || matchesKey(data, "right")) {
        const step = matchesKey(data, "left") ? -1 : 1;
        this.openView(views[(views.indexOf(this.detail.view) + step + views.length) % views.length]!);
      }
    } else if (this.items.length) {
      if (matchesKey(data, "up") || matchesKey(data, "down")) {
        this.selected = (this.selected + (matchesKey(data, "up") ? -1 : 1) + this.items.length) % this.items.length;
      } else if (matchesKey(data, "enter")) {
        this.openView("arguments");
      }
    }
    this.redraw();
  }
}
