# Spec Delta

## ADDED Requirements

### Requirement: Inspection list summaries

Each numbered entry in `/tool-views inspect` SHALL show the current Tool Views
title, respecting the title settings. General cards SHALL also show their
bounded argument preview. The entry SHALL fit one terminal line and SHALL NOT
include a result excerpt.

#### Scenario: Several calls use the same tool

- **WHEN** two read titles have different file targets and both fit
- **THEN** the list shows each target next to its own number
- **AND** opening either entry inspects that card even if the titles later coincide

#### Scenario: Shell command previews are disabled

- **WHEN** the list contains a recognized shell launch and a general card with a JSON `command` field
- **THEN** the shell title omits the command
- **AND** the general card still shows its ordinary JSON preview as space permits

#### Scenario: A card changes while the list stays open

- **WHEN** a listed card updates or loses access to its contents
- **THEN** the next redraw uses its current summary or marks it inactive without showing its previous contents
