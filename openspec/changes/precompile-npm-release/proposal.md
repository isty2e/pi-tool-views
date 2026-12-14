# Proposal

## Why

Pi spends much of a cold launch transforming Tool Views from TypeScript. Doing
that work once per npm release can shorten startup, provided a reload still
picks up changes below the extension entry point.

## What Changes

- Compile the npm implementation before packaging. Keep Git installs build-free.
- Preserve both Pi's extension path and the optional composition import.
- Test the release archive and publish that archive from the existing separate job.

## Capabilities

No spec changes. This is release tooling; the [card](../../specs/tool-cards/spec.md)
and [composition](../../specs/card-composition/spec.md) contracts stay the same.

## Impact

The release workflow, packaging command, archive checks and maintainer
instructions change. Users need no new configuration, tools or install steps.
