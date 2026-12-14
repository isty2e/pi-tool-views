# Design

## Context

In Pi, `/reload` can keep imported JavaScript modules alive. In a local
trial, changing only the top-level filename left a nested renderer on the
old build.
Pi discovers `src/index.ts` through `package.json`; consumers can also
import the [composition API](../../specs/card-composition/spec.md) directly.

## Goals / Non-Goals

Keep both paths and the current Pi, settings and session contracts. Only
the npm release needs to avoid transforming the implementation at startup.
Git installs still run the checkout directly. Editing built files in place
under the same npm version is out of scope: npm versions are immutable.

## Decisions

1. **Package identity.** Use the release manifest's version for the entire
   implementation directory. Emit ESM and declarations with the locked
   TypeScript compiler, rewriting relative imports to JavaScript. Generate
   two small TypeScript entry points in the staging tree. Each release
   resolves its own nested modules, while the host still owns Pi imports.
   Bundling or clearing the host's module cache is unnecessary.
2. **Release boundary.** Use a fresh staging directory and the existing
   package metadata and file allowlist. Compile only source modules. Keep
   compilation out of install hooks and out of the publishing job. Tests
   should exercise the archive, not a checkout with extra source files.
3. **Delivery.** The check job uploads the tested tarball. The publishing
   job downloads that artifact by ID and passes the file directly to npm.
   It retains the existing tag selection and exclusive OIDC permission.
   Repacking the checkout here would publish TypeScript instead.

## Risks / Trade-offs

- A missing import or stale file can be masked by a developer checkout.
  Load the packed card and composition helper together, and test a version
  change in a running Pi host with a changed nested renderer.
- Type declarations add package bytes but preserve the typed composition
  API without including another executable copy of the implementation.
- If packaging or transfer fails, stop before publication. After npm accepts
  a version, recovery follows the [release procedure](../../../docs/releasing.md#failures-and-retries).
