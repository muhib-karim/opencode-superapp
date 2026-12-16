---
version: alpha
name: OpenCode SuperApp Architectural Sheet
description: Swiss blueprint architectural sheet for OpenCode SuperApp — cool drafting paper, 1px hairline grids, IBM Plex Sans paired with IBM Plex Mono, and a single technical cyan-teal accent for the 55-server MCP registry and 7 curated stacks.
---

# OpenCode SuperApp Design System

## Overview

OpenCode SuperApp is a schema-validated registry of 55 MCP servers and 7 one-command stacks backed by a zero-dependency Node.js installer CLI and an optional `superapp-fast` Rust N-API engine. Its documentation surface adopts a Swiss architectural specification sheet: flat drafting paper, sharp `1px` rules, an interactive stack-to-server dependency matrix, and tabular benchmarks.

## Colors

- **Drafting Paper (`#f7f7f5`)**: Cool architectural sheet background.
- **Matrix Cell (`#ffffff`)**: Pure white surface for registry rows, stack inspector, and benchmark tables.
- **Inset Sheet (`#efefea`)**: Subtle off-white for inactive stack tabs and header bands.
- **Code Well (`#111417`)**: High-contrast dark ink container for CLI commands.
- **Hairline (`#dfdfd9`)** and **Hairline Strong (`#c6c6be`)**: 1 px architectural grid lines.
- **Ink (`#141618`)**, **Body (`#464a50`)**, **Muted (`#64686e`)**: Three-step neutral text hierarchy.
- **Technical Teal (`#0b6e7d` / `#e8f4f6` soft fill)**: Single functional accent for active stack selection, primary action, and `local`/`remote` transport tags.

```yaml
colors:
  primary: "#0b6e7d"
  on-primary: "#ffffff"
  primary-soft: "#e8f4f6"
  canvas: "#f7f7f5"
  surface: "#ffffff"
  surface-inset: "#efefea"
  surface-code: "#111417"
  hairline: "#dfdfd9"
  hairline-strong: "#c6c6be"
  ink: "#141618"
  body: "#464a50"
  muted: "#64686e"
  emerald-ink: "#146c43"
  emerald-soft: "#eaf5ef"
```

## Typography

**IBM Plex Sans** (`400`, `500`, `600`) carries headings and structural descriptions; **IBM Plex Mono** (`400`, `500`) carries server IDs, stack names, CLI arguments, transport labels, and tabular timings (`tnum`).

```yaml
typography:
  display-lg:
    fontFamily: "'IBM Plex Sans', system-ui, sans-serif"
    fontSize: 40px
    fontWeight: 600
    lineHeight: 1.1
    letterSpacing: -0.025em
  heading-md:
    fontFamily: "'IBM Plex Sans', system-ui, sans-serif"
    fontSize: 20px
    fontWeight: 600
    lineHeight: 1.25
  body-md:
    fontFamily: "'IBM Plex Sans', system-ui, sans-serif"
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.55
  mono-sm:
    fontFamily: "'IBM Plex Mono', ui-monospace, monospace"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
    fontFeature: "tnum"
```

## Layout

- **Max Width**: 1160 px centered container with 24 px desktop padding, 16 px mobile padding, 4 px grid.
- **Registry Header + KPI Strip**: Editorial title block paired with a 4-column hairline specification strip (`55 MCP servers`, `36 local / 19 remote`, `7 curated stacks`, `0 runtime npm deps`).
- **Interactive Stack Matrix**: Left stack selector (`superapp`, `web-dev`, `data-analysis`, `devops`, `ai-search`, `productivity`, `testing`) paired with right server manifest and one-command installer.

```yaml
spacing:
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
  section: 56px
```

## Elevation & Depth

Strictly zero drop shadows and zero blurs. Hierarchy is expressed via `1px` hairline grids (`gap: 1px; background: var(--hairline)`) and clean white-on-paper surface steps.

## Shapes

Architectural crisp corners: `4px` for stack tabs and transport badges, `6px` for matrix frames and buttons.

```yaml
rounded:
  xs: 4px
  sm: 6px
```

## Motion & Micro-interaction

Fast `120ms cubic-bezier(0.22, 1, 0.36, 1)` color and border transitions on stack tabs and copy controls; zero looping animations.

```yaml
motion:
  state-change:
    duration: 120ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
```

## Voice & Content Strategy

- Declarative technical registry prose; zero beige 3-card hype, zero inline `shields.io` badge strips, zero emojis.
- Every server count (`55` total, `36` local, `19` remote, `7` stacks) is verified directly against `registry.json` and `stacks/*.json`.

## Components

```yaml
components:
  stack-tab-active:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.mono-sm}"
    rounded: "{rounded.xs}"
    padding: "8px 12px"
  matrix-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.sm}"
    padding: "{spacing.lg}"
```

## Do's and Don'ts

- **Do** keep registry counts synchronized with `registry.json` (`55`) and `stacks/` (`7`).
- **Do** preserve `IBM Plex Mono` for server identifiers, env placeholders (`{env:VAR}`), and CLI commands.
- **Don't** include inline `img.shields.io` badge rows or generic `#F6F4EE` 3-card blocks.
