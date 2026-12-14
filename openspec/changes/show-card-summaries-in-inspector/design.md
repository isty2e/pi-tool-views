# Design

## Context

The inspector already keeps the selected card while it is open. That card
can receive new arguments, lose its source temporarily or retire. See
[the proposal](proposal.md) for why the list needs more than a tool name.

## Goals / Non-Goals

Keep list and detail views tied to the same placement. A number denotes a list
position, not transcript order. This change does not regroup, reorder or merge
cards, infer missing inputs or introduce a dependency on another extension.

## Decisions

- Give the menu read-only access to the selected rows’ names, summaries and
  detail views. Keep the rows chosen at open, but ask only visible rows for a
  summary on each redraw. A stored label could keep showing a withdrawn path.
  A row without a visible frame returns an inactive marker.
- Share title formatting and the bounded argument preview with the card.
  Rendering a whole card to extract its first line could invoke a native
  renderer or return a horizontal rule. Reading argument fields directly
  would give the inspector its own rules for recognizing tools.
- Reserve space for the selection marker and number before fitting the title.
  Keep the short tool name in the detail header so the view and scroll
  position remain visible.
- Fit the JSON preview in the space left after the title. Shorten an
  overflowing string inside its quotes, before any later fields. Keeping
  the end of the whole object instead could show a trailing option rather
  than the filename. Sample bounded ends of the string so a redraw does
  not serialize a large argument in full. Keep the card’s prefix preview.

## Risks / Trade-offs

- General arguments can contain a command even when shell title previews are
  off. Document this distinction and test both kinds of card together.
- Identical or clipped summaries can look alike. Keep independent entries
  selectable by position and leave full arguments and results in the detail views.
