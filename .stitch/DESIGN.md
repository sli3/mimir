---
name: Mimir Dashboard
description: >-
  Cyberpunk operator-console design system for Mimir, a passive RF
  spectrum scanner: dark CRT terminal surfaces, neon accent colours,
  and an all-monospace type system across three routes.
colors:
  primary: "{colors.accent}"
  bg: "#0C1218"
  surface-1: "#121A22"
  surface-2: "#18222C"
  surface-3: "#212D39"
  surface-frame: "#0F161D"
  line: "rgba(160,190,220,.10)"
  line-strong: "rgba(160,190,220,.18)"
  text: "#E6EDF3"
  text-dim: "#8FA1B3"
  accent: "#49D3E8"
  accent-ink: "#06222B"
  ok: "#3DDC97"
  warn: "#F2B544"
  alert: "#F2706B"
  bg-root: "{colors.bg}"
  bg-panel: "{colors.surface-1}"
  bg-header: "{colors.surface-frame}"
  bg-deep: "#0A0F14"
  border: "{colors.line}"
  border-active: "{colors.accent}"
  border-alert: "{colors.alert}"
  neon-cyan: "{colors.accent}"
  neon-green: "{colors.ok}"
  neon-amber: "{colors.warn}"
  neon-magenta: "{colors.accent}"
  neon-red: "{colors.alert}"
  text-primary: "{colors.text}"
  text-bright: "#FFFFFF"
  wf-noise: "#0C1218"
  wf-weak: "#0E2734"
  wf-low: "#105A70"
  wf-mid: "#2A97AD"
  wf-signal: "#49D3E8"
  wf-strong: "#9BE9F4"
  wf-peak: "#D6F7FC"
  wf-hot: "#FFFFFF"
  neon-white: "#FFFFFF"
  panel: "{colors.bg-panel}"
  panel-header: "{colors.bg-header}"
typography:
  font-sans:
    fontFamily: Instrument Sans Variable
    fallback: system-ui, sans-serif
  font-mono:
    fontFamily: JetBrains Mono Variable
    fallback: ui-monospace, monospace
  font-display: "{typography.font-sans}"
  font-data: "{typography.font-mono}"
  fs-label: 12px
  fs-body: 14px
  fs-title: 22px
  body:
    fontFamily: Instrument Sans Variable
    fontSize: 14px
    fontWeight: 400
  mimir-logo:
    fontFamily: Press Start 2P
    fontSize: 14px
    fontWeight: 700
    letterSpacing: 3px
  page-h1:
    fontFamily: Instrument Sans Variable
    fontSize: 22px
    fontWeight: 400
    letterSpacing: 2px
  data-mono:
    fontFamily: JetBrains Mono Variable
    fontSize: 14px
    fontWeight: 400
  details-value:
    fontFamily: JetBrains Mono Variable
    fontSize: 14px
    fontWeight: 700
  section-header:
    fontFamily: Instrument Sans Variable
    fontSize: 12px
    fontWeight: 400
    letterSpacing: 2px
  label-caps:
    fontFamily: Instrument Sans Variable
    fontSize: 12px
    fontWeight: 400
    letterSpacing: 1px
  micro-label:
    fontFamily: Instrument Sans Variable
    fontSize: 12px
    fontWeight: 400
    letterSpacing: 1px
rounded:
  none: 0px
  sm: 2px
  full: 9999px
spacing:
  xs: 2px
  sm: 4px
  md: 8px
  lg: 12px
  xl: 16px
  2xl: 20px
  3xl: 24px
  4xl: 32px
components:
  section-header:
    backgroundColor: "{colors.bg-header}"
    textColor: "{colors.neon-cyan}"
    typography: "{typography.section-header}"
    height: 28px
  status-badge:
    textColor: "{colors.neon-green}"
    typography: "{typography.label-caps}"
    padding: 2px 8px
  status-badge-tuned:
    textColor: "{colors.neon-green}"
    typography: "{typography.label-caps}"
    padding: 2px 8px
  status-badge-active:
    textColor: "{colors.neon-red}"
    typography: "{typography.label-caps}"
    padding: 2px 8px
  band-button:
    textColor: "{colors.text-dim}"
    typography: "{typography.data-mono}"
    padding: 2px 6px
  band-button-active:
    textColor: "{colors.neon-cyan}"
    typography: "{typography.data-mono}"
    padding: 2px 6px
  tune-button:
    textColor: "{colors.neon-cyan}"
    typography: "{typography.data-mono}"
    padding: 3px 8px
  input-field:
    backgroundColor: "{colors.bg-header}"
    textColor: "{colors.neon-cyan}"
    typography: "{typography.data-mono}"
    padding: 3px 8px
  stat-tile:
    textColor: "{colors.text-dim}"
    typography: "{typography.micro-label}"
    rounded: "{rounded.sm}"
    padding: 2px 6px
  op-badge:
    textColor: "{colors.neon-cyan}"
    typography: "{typography.micro-label}"
    size: 28px
  details-row:
    textColor: "{colors.text-primary}"
    typography: "{typography.details-value}"
  vector-message:
    backgroundColor: "{colors.bg-panel}"
    padding: 24px 32px
    width: 520px
  legend-panel:
    backgroundColor: "{colors.bg-header}"
    padding: 12px
    width: 150px
---

## Overview

Mimir's dashboard is an operator console, not a web app. Every
surface is a dark instrument panel: near-black backgrounds layered
in three depths, hairline blue-grey borders, and neon accents that
read like phosphor on a CRT. A global scanline overlay sweeps the
main route, reinforcing the feeling of watching live hardware
telemetry rather than browsing a page. Nothing is decorative for
its own sake; colour is always load-bearing, encoding signal state,
device health, or legal status at a glance.

The mood is disciplined density. Monospace type everywhere, sharp
corners, tight 2px-8px gutters, and fixed-height chrome (28px
section headers, 36px top bar, 56px band nav) give the interface
the rhythm of a terminal. Motion is restrained to a single blink
keyframe reserved for states that genuinely demand attention, and
glow is confined to thin box-shadows on active borders.

## Colors

The glass cockpit mock-up supplies the tokens in
`dashboard/frontend/src/theme/glass-cockpit.css`, declared on `:root`.
The previous `cyberpunk.css` stays unimported for switching back.

Background layers:

- **bg (#0C1218):** Page background.
- **surface-1 (#121A22):** First panel surface.
- **surface-2 (#18222C):** Raised working surface.
- **surface-3 (#212D39):** Highest working surface.
- **surface-frame (#0F161D):** Header and frame chrome.

Borders:

- **line (rgba(160,190,220,.10)):** Default hairline.
- **line-strong (rgba(160,190,220,.18)):** Stronger separator.

Text and semantic colours:

- **text (#E6EDF3):** Default text.
- **text-dim (#8FA1B3):** Secondary text, targeting at least 4.5:1
  contrast on bg, surface-1, surface-2 and surface-3.
- **accent (#49D3E8):** Single cyan accent for controls and AI markers.
- **accent-ink (#06222B):** Dark text for accent fills.
- **ok (#3DDC97):** Healthy or confirmed states.
- **warn (#F2B544):** Caution states.
- **alert (#F2706B):** Alerts and errors.

Waterfall ramp tokens, from noise to peak: **wf-noise (#0C1218)**,
**wf-weak (#0E2734)**, **wf-low (#105A70)**, **wf-mid (#2A97AD)**,
**wf-signal (#49D3E8)**, **wf-strong (#9BE9F4)**,
**wf-peak (#D6F7FC)** and **wf-hot (#FFFFFF)**. The canvas currently
uses hard-coded stops in `src/utils/colourmap.js`; part 3 will connect
these variables to the waterfall.

Legacy aliases preserve existing component styles:

- `bg-root` maps to `bg`, `bg-panel` to `surface-1`, and `bg-header`
  to `surface-frame`; `bg-deep` remains a separate **#0A0F14** layer.
- `border` maps to `line`, `border-active` to `accent`, and
  `border-alert` to `alert`.
- `neon-cyan` and `neon-magenta` both map to `accent`. Places using
  magenta, including low AI confidence and chroma distance, now use cyan.
- `neon-green`, `neon-amber` and `neon-red` map to `ok`, `warn` and `alert`.
- `text-primary` maps to `text`; `text-bright` and `neon-white` are **#FFFFFF**.
- `panel` maps to `bg-panel`, and `panel-header` maps to `bg-header`.

Shape and spacing tokens are available for part 2: `radius` is 12px,
`radius-sm` is 8px, and `space-1`, `space-2`, `space-3`, `space-4`
and `space-6` are 4px, 8px, 12px, 16px and 24px respectively.
They do not apply new layout or corner rules in part 1.

## Typography

Dashboard fonts are self-hosted through Fontsource and imported before
the theme so they work offline. `--font-sans` is **Instrument Sans Variable**
with `system-ui, sans-serif` fallbacks; `--font-mono` is
**JetBrains Mono Variable** with `ui-monospace, monospace` fallbacks.
The legacy `--font-display` alias resolves to `--font-sans`, and
`--font-data` resolves to `--font-mono`.

The type tokens are `--fs-label` at **12px**, `--fs-body` at **14px**,
and `--fs-title` at **22px**. The body uses the sans family and body
size token. Existing component size overrides remain until part 2;
the front-matter typography entries describe the new token scale.
The `.num` utility supplies the mono family with tabular numerals
and slashed zero for numeric readouts, ready for part 2.

The MIMIR logo continues to use **Press Start 2P**, 14px bold with
3px letter-spacing, through the remaining Google Fonts link until
part 2. Share Tech Mono is no longer requested remotely; its page
stylesheet fallbacks are superseded by the defined data-font alias.

## Layout

The layout, shapes and components sections still describe the old layout until part 2 of the glass cockpit redesign.

Every route is a fixed 100vw x 100vh shell with `overflow: hidden`;
nothing scrolls at the page level, only panel interiors. The main
route (`/`) is a vertical flex column: a 36px top header (brand,
subtitle, RADAR link, clock), then a content row split between a
flexible left stack and a fixed 380px right column. The left stack
holds a 42vh block containing the 56px band nav bar, the main
waterfall, and the spectrometer strip, followed by the AI REASONING
panel (min-height 220px) and a three-column decoded-signals row
(SIGNAL INTERCEPT, RAW DECODE, FRAME INSPECTOR) separated by 1px
borders. The right column stacks SIGNAL DETAILS, SYSTEM STATUS,
and SIGNAL HISTORY full-height.

The /vectordb and /radar routes use a simpler two-row grid: an
auto-height page header (12px 20px padding, bottom border) over a
1fr content area that hosts the 3D scatter or the PPI scope. Both
suppress the global scanline overlay while mounted. Section chrome
is consistent everywhere: 28px headers on bg-header with a bottom
border, 10px horizontal padding, and 2px-8px internal gutters.

## Shapes

The design is deliberately angular. The default corner radius is
zero everywhere: panels, buttons, inputs, badges, and message cards
are all sharp rectangles, reinforcing the instrument-panel
character. Only two exceptions exist in the entire codebase.

System stat tiles (SDR STATUS, ACTIVE FREQ, SCAN COUNT, and peers
in the SYSTEM STATUS grid) use a 2px border-radius, the smallest
possible softening. Vector legend swatches on /vectordb are full
circles via `border-radius: 50%`, a functional choice for a scatter
plot legend rather than a stylistic one. Nothing else rounds.

## Components

**Section header.** A 28px strip on bg-header with a 1px bottom
border and 10px horizontal padding. Its label is 11px Share Tech
Mono, letter-spacing 2px, colour-keyed by domain: neon-cyan for
system sections, neon-amber for decoders, neon-magenta for AI,
neon-green for history. Optional right-aligned dim metadata text
shares the strip.

**Status badge.** An inline-flex pill-less rectangle: 1px solid
border in the state colour, 2px 8px padding, 10px letter-spaced
text, and a leading diamond glyph. Active alert states add a tinted
background, a soft glow via box-shadow, and the 1.2s blink
animation; the TUNED variant is neon-green and static; IDLE is
dim and borderless-subtle.

**Band button.** The band nav unit: 12px monospace label over an
11px MHz sub-label, 2px 6px padding, 1px border. Active state is a
neon-cyan border and text over a faint cyan fill; unsupported bands
fall to dim text at 0.35 opacity with the default border. Buttons
within a group sit 4px apart; groups are separated by a 1px
vertical divider.

**Tune button and input field.** The custom-frequency pair in the
band nav. The input is bg-header with a translucent cyan border,
neon-cyan 12px monospace text, and 3px 8px padding. The TUNE button
is a neon-cyan outline on a faint cyan fill, same padding and type,
with a play-glyph suffix.

**Stat tile.** The SYSTEM STATUS unit: 1px border, faint cyan
background tint, 2px border-radius, 2px 6px padding. A 9px
uppercase dim label sits over an 11px colour-keyed value (green for
status, cyan for frequency, amber for counters, magenta for LLM
stats). Tiles are spaced 4px apart in their grid rows.

**OP badge.** A 28px square with a 1px border in the current
operator-state colour, centring a 9px "OP" label. It anchors the
operator status row in SIGNAL DETAILS and exposes a 320px tooltip
(bg-header, bordered, line-height 1.4) on hover or focus.

**Details row.** The SIGNAL DETAILS pattern: a baseline-aligned
flex row with a 10px uppercase dim label on the left and a 13px
bold colour-keyed value on the right, separated from the next row
by a 1px dark divider and 5px vertical padding. The CONFIDENCE row
appends a 3px progress bar under the text.

**Vector message.** The /vectordb overlay card: max-width 520px,
24px 32px padding, bg-panel with a 1px border and a 3px neon-cyan
left accent, 16px text at line-height 1.5. The error variant swaps
the accent and text to neon-red; a blink variant animates at 1.5s.

**Legend panel and tooltip.** Floating /vectordb chrome: translucent
bg-header fill with backdrop blur, 1px border, and a 2px neon-cyan
left accent. The legend is 150px wide with 12px padding; the tooltip
is 220px wide with 10px 12px padding, 11px text, and a faint cyan
glow shadow.

## Do's and Don'ts

**Do** keep every text element in Share Tech Mono. The only
proportional-feeling exception in the codebase is the Press Start 2P
MIMIR logo, and it is deliberately confined to the header brand mark.

**Do** colour-key data values by meaning, not by preference. Green
means healthy or legal, amber means caution or counters, magenta
means AI subsystem, red means alert. The SIGNAL DETAILS panel and
SYSTEM STATUS tiles both follow this mapping.

**Don't** introduce border-radius above 2px. The design is
deliberately angular; the only rounded elements are the 2px stat
tiles and the circular legend swatches.

**Don't** add a third typeface or any proportional font. Both
`--font-display` and `--font-data` resolve to the same monospace
stack, and that uniformity is the voice of the interface.

**Don't** reach for drop shadows or elevation to separate layers.
Depth comes from the three background tones and hairline borders;
the only shadows in the codebase are small neon glows on active
states and tooltips.

**Don't** let the page scroll. All three routes are fixed 100vw x
100vh shells with overflow hidden; scrolling belongs inside panels,
never at the viewport.
