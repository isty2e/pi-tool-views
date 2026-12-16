# Design

## Context

On a replay with 400 cards, the result body cache served all 400 cards on redraw, but 200 cell parents rebuilt their activity and captions. The host can change the outer layout without changing any card choices.

## Goals / Non-Goals

Reduce repeated CPU work without changing terminal lines, disclosure, controls or timing. Keep storage proportional to the current painted cards, not the number of redraws. Pi owns its mouse regions and container layouts; this change does not alter them.

## Decisions

- Keep the clipped activity lines with the current result layout, using the same facts, width and palette invalidation. Only activity depends on title mode and command visibility. Reuse it across output window changes and keep the body when only the titles change. Activity precedes the result window but does not count toward its limit or button totals.
- Reuse only finished paint, before applying the backdrop. Continue to draw the live parent title, controls and native delegates. Never key by tool name or cell ID: successive waits have different activity.
- Normalize newlines first. Skip host truncation only when the raw length bounds the number of columns, accounting for wide characters and excluding tabs. Leave close fits and clipping to Pi rather than equating the width of a stripped string with that of separately styled runs. Apply Pi foreground colors directly to already fitted single-line controls, JSON previews and width-sized rules; styling adds no columns.

## Risks / Trade-offs

- Stale labels or misplaced controls: exercise resize, settings, palette, disclosure and result replacement on the same placement.
- More retained strings: keep just the current layout and compare post-GC heap and disposal separately from process RSS.
- Host versions differ in text handling: compare raw lines including ANSI and benchmark identical replay inputs on both sides.
