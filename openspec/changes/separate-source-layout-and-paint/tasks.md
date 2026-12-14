# Tasks

## 1. Source layout

- [x] 1.1 Derive the guarded ends from `PreviewEdges` and implement full and compact result source layouts in `text.ts`. Compare styled rows and skipped counts with full layout and `clipRows` for every window, empty and overlapping ends, wrapped edges, a wrapped middle, multiline syntax, tabs, Unicode and hidden wide labels. Test both sides of the line-number threshold.
- [x] 1.2 Keep the ends, reflow metadata and compact syntax paint for eligible blocks. Restore styled rows without a second syntax pass. Test a long read across multiple widths: reflow within the valid range uses the same preparation, the first miss prepares the full block, and subsequent resizes and disclosure reuse it. Check that a failed highlight is retried.

## 2. Card lifetime

- [x] 2.1 Integrate the layout with the result cache in `row.ts`. Compare with fresh full renders after joins, receipt changes, expansion, collapse, budget and window changes, including several source parts mixed with other content. Verify the omission marker, control positions and raw inspection.
- [x] 2.2 Exercise palette and host invalidation, correction, suspension, withdrawal, retirement and independent placements through the renderer and parts API. Verify that no cache miss exposes an earlier result. Reconcile the proposed LikeC4 sequence and model with the implemented paths and validate the model.

## 3. Integration

- [x] 3.1 Compare with the current full preparation on identical mixed and long-read histories. Check actual bodies and search hits on `/resume` and `/reload`, alone and with Transcript UI 0.7.4 in both orders. Include many checkpoints, partial and complete conversion to `context_edit`, omission and restoration, a short visible tail and branch switches.
- [x] 3.2 Measure cold and warm startup separately from in-session switching, first and repeat search, the first narrower resize, repeated resize and full disclosure. Compare retained heap after collection and after leaving the session. Check whether retained output strings still hold the highlighted middle.
- [x] 3.3 Run `npm run check` and `npm test` with Pi 1.4.0 and 1.10.0. Exercise standalone Pi-Bolt and PiG with the offline integration fixtures and run strict OpenSpec and LikeC4 validation.
