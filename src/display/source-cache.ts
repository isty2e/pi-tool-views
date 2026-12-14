import type { Theme } from "@earendil-works/pi-coding-agent";
import type { SourceText } from "../presentation.ts";
import { layoutSource, prepareSource } from "./text.ts";
import type { PreparedSource } from "./text.ts";

type OwnedSource = Pick<SourceText, "text" | "language" | "firstLine1">;
type SourceSlot = "source" | "arguments";
interface PaintTheme {
  readonly theme: Theme;
  readonly colors: Theme["colors"] | undefined;
  readonly mode: ReturnType<Theme["getColorMode"]> | undefined;
  readonly gutter: string;
}
interface SourcePaint {
  readonly text: string;
  readonly language: string | undefined;
  readonly firstLine1: number | undefined;
  readonly path: string | undefined;
  readonly width: number;
  readonly lineNumbers: boolean;
  readonly prepared: PreparedSource;
  readonly lines: readonly string[];
}

export class SourcePaintCache {
  private entries: Partial<Record<SourceSlot, SourcePaint>> | undefined;
  private readonly prepare: typeof prepareSource;
  private paintTheme: PaintTheme | undefined;
  constructor(prepare: typeof prepareSource = prepareSource) { this.prepare = prepare; }

  /** SDK 1.4 keeps a stable theme proxy while replacing its immutable resolved palette. */
  observeTheme(theme: Theme): boolean {
    let next: PaintTheme;
    try {
      next = { theme, colors: theme.colors, mode: typeof theme.getColorMode === "function" ? theme.getColorMode() : undefined,
        gutter: theme.fg("dim", "") };
    } catch {
      this.paintTheme = undefined;
      this.clear();
      return true;
    }
    const previous = this.paintTheme;
    if (previous?.theme === theme && previous.colors === next.colors && previous.mode === next.mode && previous.gutter === next.gutter) return false;
    this.entries = undefined;
    this.paintTheme = next;
    return true;
  }

  paint(slot: SourceSlot, source: OwnedSource, path: string | undefined, width: number, lineNumbers: boolean, theme: Theme): readonly string[] {
    this.observeTheme(theme);
    const cached = this.entries?.[slot];
    const previous = cached?.text === source.text && cached.language === source.language
      && cached.firstLine1 === source.firstLine1 && cached.path === path && cached.lineNumbers === lineNumbers
      ? cached : undefined;
    if (previous && (previous.width === width || Math.min(previous.width, width) >= previous.prepared.minimumWidth)) {
      return previous.lines;
    }

    const prepared = previous?.prepared ?? this.prepare(source, path, lineNumbers, theme);
    const lines = layoutSource(prepared, width, theme);
    if (this.paintTheme && !prepared.fallback) {
      const { text, language, firstLine1 } = source;
      (this.entries ??= {})[slot] = { text, language, firstLine1, path, width, lineNumbers, prepared, lines };
    }
    return lines;
  }

  // Keep the palette stamp so the next render does not invalidate Native delegates a second time.
  clear(): void { this.entries = undefined; }
}
