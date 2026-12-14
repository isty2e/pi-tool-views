import { highlightCode } from "@earendil-works/pi-coding-agent";

export interface DiffSyntax {
  highlight(source: readonly string[], language: string): readonly string[];
  clear(): void;
}

type Flows = Map<string, readonly string[]>;

/** Only the row owns its text. The runtime can evict its syntax without keeping the row alive. */
export class DiffSyntaxPool {
  private readonly recent = new Map<WeakRef<Flows>, number>();
  private retained = 0;
  private swept = false;
  private readonly budget: number;
  private readonly paint: typeof highlightCode;

  constructor(budget = 2 * 1024 * 1024, paint = highlightCode) {
    this.budget = budget;
    this.paint = paint;
  }

  clear(): void {
    for (const ref of this.recent.keys()) ref.deref()?.clear();
    this.recent.clear();
    this.retained = 0;
  }

  forRow(): DiffSyntax {
    const flows: Flows = new Map();
    const ref = new WeakRef(flows);
    return {
      clear: () => {
        this.remove(ref);
        flows.clear();
      },
      highlight: (source, language) => {
        const code = source.join("\n");
        const key = language + "\n" + code;
        const cached = flows.get(key);
        if (cached && cached.length === source.length) {
          this.touch(ref, 0);
          return cached;
        }

        const lines = this.paint(code, language);
        // Pi can silently fall back to plain text. Retry it on the next layout.
        if (lines.length !== source.length || !lines.some(line => line.includes("\x1b"))) return lines;

        // Charge UTF-16 payload plus an allowance for each map entry and line.
        let bytes = 128 + 2 * key.length;
        for (const line of lines) bytes += 32 + 2 * line.length;
        if (bytes + (this.recent.get(ref) ?? 0) <= this.budget) {
          this.touch(ref, bytes);
          flows.set(key, lines);
        }
        return lines;
      },
    };
  }

  private touch(ref: WeakRef<Flows>, added: number): void {
    const bytes = this.remove(ref) + added;
    this.recent.set(ref, bytes);
    this.retained += bytes;

    // A successful deref keeps the target alive for this job. One sweep suffices
    // even when a resize puts hundreds of rows under pressure at once.
    if (this.retained > this.budget && !this.swept) {
      this.swept = true;
      queueMicrotask(() => { this.swept = false; });
      for (const row of this.recent.keys()) {
        if (!row.deref()) this.remove(row);
      }
    }
    while (this.retained > this.budget) {
      const oldest = this.recent.keys().next().value!;
      this.remove(oldest);
      oldest.deref()?.clear();
    }
  }

  private remove(ref: WeakRef<Flows>): number {
    const bytes = this.recent.get(ref) ?? 0;
    this.recent.delete(ref);
    this.retained -= bytes;
    return bytes;
  }
}
