# pi-tool-views

Readable tool output for Pi, with compact action titles, syntax-highlighted source
previews, and unified or side-by-side diffs. Tool Views changes how tool calls and
results look, not how tools execute or what they return.

- **Read and search:** highlighted source, file locations, line numbers and matching
  rows marked with `›`.
- **Review changes:** unified or side-by-side diffs with inline change emphasis.
  Auto chooses between them; Native can use the original renderer. Patch batches
  keep their file operations together in one card.
- **Keep output short:** bounded result previews, expandable command/source, and
  full results when you need them. Shell previews can show the head, tail, or both.
- **Inspect from the keyboard:** browse full arguments, source/diffs and results
  without changing the card's expansion state.

[Install](#install) · [Tool examples](#supported-tools) · [Use](#use) · [Customize](#customize)

## Install

Tool Views requires Node.js 22.18 or newer and a host that supports Pi’s
renderer API. Check the host’s Node.js requirement too: Pi 1.4.0 and 1.10.0
both require at least 22.19.0.

Live diff previews can read local target files before the editing tool's approval;
see [file context and read limits](docs/tools.md#live-file-context).

Install from npm:

```sh
pi install npm:pi-tool-views
```

Or install from GitHub:

```sh
pi install git:github.com/isty2e/pi-tool-views
```

Pi saves the package in personal settings; add `-l` for the current project only.

## Supported tools

Tool Views formats Pi’s built-in tools and compatible third-party tools.
Install and configure third-party tools separately.

Each group below has a light/dark pair. Open an image at full size to inspect the
text. The captures replay saved calls with illustrative paths, URLs and labels,
without rerunning the underlying tools or remote services. Command and
program source are expanded, and the edit example compares Unified and Split
layouts. Other display settings use their defaults.

### File and source reads

Pi `read`, Hashline `read`, and Lens `read_symbol` / `read_enclosing`: syntax colors,
line identifiers and known source ranges. This example shows a text read and its
returned line range, with a separate continuation notice.

| Light | Dark |
| --- | --- |
| ![File read in the light theme](docs/images/read-light.png) | ![File read in the dark theme](docs/images/read-dark.png) |

### Search and file listings

Pi `grep` / `find` / `ls`, FFF search tools, and Lens symbol/AST search. This FFF
example marks matching rows with `›` and keeps context and file annotations.
File discovery and directory results use path lists.

| Light | Dark |
| --- | --- |
| ![FFF search in the light theme](docs/images/search-light.png) | ![FFF search in the dark theme](docs/images/search-dark.png) |

### File changes

Pi `write` / `edit`, `apply_patch` tools, Hashline edits and Mitsupi replacements.
The same edit is shown in Unified and Split layouts with inline change emphasis.
See [live file context](docs/tools.md#live-file-context) for how Tool Views
fills in line numbers and surrounding text during execution.

| Layout | Light | Dark |
| --- | --- | --- |
| Unified | ![Unified diff in the light theme](docs/images/changes-unified-light.png) | ![Unified diff in the dark theme](docs/images/changes-unified-dark.png) |
| Split | ![Split diff in the light theme](docs/images/changes-light.png) | ![Split diff in the dark theme](docs/images/changes-dark.png) |

### Commands and sessions

Pi `bash`, `exec_command`, `shell_command` and `write_stdin`: command source,
bounded output and returned status. This example shows a completed command with
its source expanded; session launch, poll and input tools use the same family.

| Light | Dark |
| --- | --- |
| ![Expanded shell command in the light theme](docs/images/shell-light.png) | ![Expanded shell command in the dark theme](docs/images/shell-dark.png) |

### Codemode and program execution

Native Codemode and `@boozedog/pi-codemode`, alongside compatible JavaScript and
TypeScript execution tools: expandable source and result previews. This Codemode
example shows the submitted program above its returned output, with the source
expanded and the result preview still bounded.

| Light | Dark |
| --- | --- |
| ![Expanded Codemode source in the light theme](docs/images/program-light.png) | ![Expanded Codemode source in the dark theme](docs/images/program-dark.png) |

### Code insight

Lens outlines, source/navigation, hover, diagnostics and module/project reports.
This syntax outline groups files, nested symbols and supplied locations.

| Light | Dark |
| --- | --- |
| ![Lens outline in the light theme](docs/images/code-light.png) | ![Lens outline in the dark theme](docs/images/code-dark.png) |

### Web tools

Web Access, Web Search and Codex-style web tools: queries, browsing actions,
fetches, source checks and stored-result slices. This two-target fetch retains one
returned page, one missing page and the provider's result text, including the
partial failure.

| Light | Dark |
| --- | --- |
| ![Partial web fetch in the light theme](docs/images/web-light.png) | ![Partial web fetch in the dark theme](docs/images/web-dark.png) |

### Image tools

`view_image` and image-generation requests, including supplied prompts/settings.
Pi handles image pixels. This crop shows the image-view card and its returned text
summary, not the native image itself. Tool Views does not re-encode images or make
thumbnails.

| Light | Dark |
| --- | --- |
| ![Image tool card in the light theme](docs/images/images-light.png) | ![Image tool card in the dark theme](docs/images/images-dark.png) |

See [tool coverage](docs/tools.md) for full package names, example releases and the
limits of specialized views.

## Use

Once loaded, Tool Views formats tool cards automatically. In Pi's terminal UI,
click the bracketed controls to open the parts you want to see:

- **Show command** or **Show source** opens a shell command or
  JavaScript/TypeScript source. Both start collapsed by default.
- **Show full result** and **Collapse result** switch between a preview and the
  full formatted result. Multi-operation cards use **Show full results** and
  **Collapse results**.
- **Show full arguments** opens the complete arguments on cards with a general
  argument preview; **Collapse arguments** returns to the preview.
- **Show reported changes**, when present, opens a matching change report that was
  collapsed to avoid repeating the preview. **Hide reported changes** closes it.

Type `/tool-views` followed by a space to see `inspect` and `help` suggestions.
Run `/tool-views help` for usage.

Opening a Pi card leaves its command and source controls unchanged.
See [card expansion](docs/settings.md#card-expansion) for when your choices reset.

For keyboard access, run `/tool-views inspect`. Each entry shows the current
Tool Views title. If Tool Views can’t interpret a request, the list also
previews its JSON arguments. Long strings show both ends when space permits,
so you can still see a filename at the end of a long path. This preview can
include commands even with `commandPreview` off.

Numbers indicate list positions, which can differ from transcript order.
You may see repeated entries when Tool Views can’t confirm that two cards
represent the same call.

Select a call with ↑/↓ and press Enter. Use ←/→ to switch between arguments,
source/diff and result. In the list or an open view, use ↑/↓ for one line,
Space or Page Down for the next page, and `b` or Page Up for the previous page.
Home and End jump to the top and bottom. Press Esc to return to the list and
again to close it.

For the original text, details and structured content supplied to a card, open
its result in the inspector. Inspection is read-only. Native images stay in the
transcript. Neither inspection nor expansion can recover text the tool cut off.

**Patch request** shows what the caller asked to change. **Applied patch**
means the tool confirmed the change. A preview can show the same diff without
changing a file. Check individual file reports for partial failures.

## Customize

Run `/tool-views` to preview diff layouts, adjust result length or toggle line
numbers. Initial source visibility applies to new cards after **Save**.
See [settings](docs/settings.md) for defaults, configuration files and save behavior.

## Compatibility

Tool Views runs on its own. You don’t need a separate transcript extension.

- When Pi reopens a session without a tool declaration, Tool Views can still
  format a recognizable request or result. A copy of a call can use its own
  arguments and output without borrowing a stored result.
- A script can show a child command’s exit code even if Pi omitted the command
  text. If another extension displays its own saved preview instead of mounting
  a tool card, that extension controls what appears there.
- When calls share an ID, the host can send output to the wrong card. Tool
  Views omits disputed output and timing. If Pi saves a unique result for a
  confirmed direct call, the card picks it up even if the host missed the
  result callback.
- After a parent revises a nested call, the card may show just the confirmed
  request. Repainting an earlier result doesn’t restore it.
- For cards with images, see [rule placement](docs/settings.md#rules-and-images).
- On PiG, use `/tool-views inspect` instead of mouse controls. PiG doesn’t
  provide Native renderers. When it copies arguments and reuses an ID, even the
  request can be ambiguous. A card hidden during execution may become readable
  when you reopen the session. PiG may briefly show its own transcript first,
  including results that Tool Views omits because it can’t tell which call
  they belong to.

## For maintainers

In a repository checkout, `openspec/specs/` covers card attribution, inspection
and optional composition. `openspec/changes/` holds proposals. Run
`openspec validate --all --strict` to check both.

The LikeC4 model in `architecture/` opens on standalone rendering. The
composition view shows how an extension can mount or arrange a card.
Run `likec4 start architecture` to browse the model or
`likec4 diff list architecture` to see proposed changes.
Neither CLI is required to use Tool Views.

See [releasing](docs/releasing.md) for publishing setup, version tags and retries.

## License

[MIT](LICENSE).
