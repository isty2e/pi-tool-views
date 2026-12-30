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

const moves = ["up", "down", "home", "end", "space", "b", "pageUp", "pageDown"] as const;
type Move = typeof moves[number];

function move(position: number, key: Move, page: number, last: number, wrap: boolean): number {
  switch (key) {
    case "home": return 0;
    case "end": return last;
    case "space": case "pageDown": return Math.min(last, position + page);
    case "b": case "pageUp": return Math.max(0, position - page);
    case "up": return position ? position - 1 : wrap ? last : 0;
    case "down": return position < last ? position + 1 : wrap ? 0 : last;
  }
}

const pageSize = (height: number) => Math.max(1, Math.floor(height) - 7);

export class InspectionMenu implements Component {
  private readonly items: readonly InspectionItem[];
  private readonly theme: Theme;
  private readonly redraw: () => void;
  private readonly done: () => void;
  private readonly height: () => number;
  private selected = 0;
  private readonly pendingSelection: Move[] = [];
  private detail: { readonly view: InspectionView; offset: number; readonly pendingScroll: Move[] } | undefined;

  constructor(items: readonly InspectionItem[], theme: Theme, redraw: () => void, done: () => void, height: () => number) {
    this.items = items;
    this.theme = theme;
    this.redraw = redraw;
    this.done = done;
    this.height = height;
  }

  invalidate(): void {}

  private select(count: number): void {
    for (const key of this.pendingSelection) this.selected = move(this.selected, key, count, this.items.length - 1, true);
    this.pendingSelection.length = 0;
  }

  render(width: number): string[] {
    const height = this.height();
    const available = Math.max(1, Math.floor(height) - 5);
    const count = pageSize(height);
    this.select(count);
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
      for (const key of detail.pendingScroll) offset = move(offset, key, count, maximum, false);
      detail.pendingScroll.length = 0;
      detail.offset = offset;

      title = `Inspect ${this.selected + 1}. ${item.name} · ${detail.view} · ${offset + 1}/${Math.max(1, body.length)}`;
      body = body.slice(offset, offset + count);
      help = "↑/↓ scroll · Space/b page · Home/End · ←/→ view · Esc back";
    } else {
      title = "Inspect tool";
      const start = Math.max(0, Math.min(this.items.length - count, this.selected - Math.floor(count / 2)));
      body = this.items.length ? this.items.slice(start, start + count).map((row, index) => {
        const position = start + index;
        const prefix = `${position === this.selected ? "›" : " "} ${position + 1}. `;
        const remaining = width - visibleWidth(prefix);
        return remaining > 0 ? prefix + row.inspectionSummary(remaining) : prefix;
      }) : ["No tool cards are available in this runtime."];
      help = "↑/↓ select · Space/b page · Home/End · Enter inspect · Esc close";
    }
    if (available < 3) return [body[0] ?? title, help].slice(0, available).map(fit);
    return [this.theme.bold(fit(title)), ...body.map(fit), fit(help)];
  }

  private openView(view: InspectionView): void {
    this.detail = { view, offset: 0, pendingScroll: [] };
  }

  handleInput(data: string): void {
    const key = moves.find(key => matchesKey(data, key));
    if (matchesKey(data, "escape")) {
      if (this.detail) this.detail = undefined;
      else this.done();
    } else if (this.detail) {
      if (key) this.detail.pendingScroll.push(key);
      else if (matchesKey(data, "left") || matchesKey(data, "right")) {
        const step = matchesKey(data, "left") ? -1 : 1;
        this.openView(views[(views.indexOf(this.detail.view) + step + views.length) % views.length]!);
      }
    } else if (this.items.length) {
      if (key) this.pendingSelection.push(key);
      else if (matchesKey(data, "enter")) {
        this.select(pageSize(this.height()));
        this.openView("arguments");
      }
    }
    this.redraw();
  }
}
