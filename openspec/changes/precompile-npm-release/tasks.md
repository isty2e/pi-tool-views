# Tasks

## 1. npm release

- [x] 1.1 Build in isolation and exercise a card and the composition API from the packed archive. Check that the consumer types resolve and Git installs still load the checkout.
- [x] 1.2 Publish the checked archive without rebuilding. Document and run the local commands, check the workflow and exercise a dry run without registry access.

## 2. Host integration

- [x] 2.1 Compare startup with source and check `/reload` with different packaged versions and a changed nested renderer. Run the repository checks.

## Review notes

- Plan: changing just the entry filename left an old nested renderer in
  memory. Version the whole module tree, retain both public paths, and
  avoid a second pack from the source checkout in the publishing job.
- Diff: Pi 1.4.0 and 1.10.0 loaded the packaged card and composition helper.
  A typed consumer resolved the declarations. On Pi 1.10.0 (Pi-Bolt 1.4.9),
  replacing either a source install or a compiled install with a test release
  and running `/reload` showed only the new diff heading. A compilation error
  stopped packaging, and a clean retry worked. Offline npm dry runs for both
  tags used the tested archive. GitHub Actions and live publishing were not run.
- On the same offline Pi-Bolt host, with an empty extension cache, the median
  time to echo input fell from 1,051 to 68 ms on launch (five trials) and
  from 998 to 87 ms after selecting a 2,400-call session (three trials).
  With warm caches those pairs were 51 to 44 ms and 93 to 79 ms. Sessions
  with 9,600 calls resumed and compacted with 400 checkpoints, half or all
  converted to context edits, and after restoration. Compaction times with
  a local summary provider did not consistently improve.
