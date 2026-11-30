---
name: Mimir Dashboard
description: >-
  Glass cockpit design system for Mimir, a passive RF spectrum scanner:
  layered dark surfaces, rounded instrument cards, semantic accents,
  sans labels and monospace numeric readouts across four routes.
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
    fontSize: 12px
    fontWeight: 600
  section-header:
    fontFamily: Instrument Sans Variable
    fontSize: 12px
    fontWeight: 600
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
  sm: 8px
  md: 12px
  group: 16px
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
    backgroundColor: "{colors.surface-1}"
    textColor: "{colors.text}"
    typography: "{typography.section-header}"
    minHeight: 44px
  status-badge:
    textColor: "{colors.neon-green}"
    typography: "{typography.label-caps}"
    rounded: "{rounded.full}"
    padding: 4px 8px
  status-badge-tuned:
    textColor: "{colors.neon-green}"
    typography: "{typography.label-caps}"
    rounded: "{rounded.full}"
    padding: 4px 8px
  status-badge-active:
    textColor: "{colors.neon-red}"
    typography: "{typography.label-caps}"
    rounded: "{rounded.full}"
    padding: 4px 8px
  band-button:
    textColor: "{colors.text}"
    typography: "{typography.section-header}"
    rounded: "{rounded.sm}"
    padding: 8px
  band-button-active:
    textColor: "{colors.neon-cyan}"
    typography: "{typography.section-header}"
    rounded: "{rounded.sm}"
    padding: 8px
  tune-button:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.accent-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: 8px 16px
  input-field:
    backgroundColor: "{colors.surface-2}"
    textColor: "{colors.text}"
    typography: "{typography.data-mono}"
    rounded: "{rounded.sm}"
    padding: 8px
  stat-tile:
    textColor: "{colors.text-dim}"
    typography: "{typography.micro-label}"
    rounded: "{rounded.sm}"
    backgroundColor: "{colors.surface-2}"
    padding: 12px
  op-badge:
    textColor: "{colors.neon-cyan}"
    typography: "{typography.micro-label}"
    size: 28px
    rounded: "{rounded.sm}"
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

Mimir's glass cockpit groups passive receive telemetry into framed working
areas. Layered dark surfaces and blue-grey hairlines separate instruments;
cyan identifies controls, green indicates healthy states, amber signals
caution and red indicates alerts. Sans titles and labels establish hierarchy,
while monospace numeric readouts keep measurements easy to compare.

The dashboard scrolls vertically through its live instruments, signal record,
decoded messages and system information. Rounded cards, pill navigation and
spacing from the theme tokens give each area a clear boundary. The shared
header links Dashboard, Radar, Vector space and Replay and carries a Receive
only badge. Motion stays limited to existing attention and reasoning fades.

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

Shape and spacing tokens drive the dashboard layout: `radius` is 12px,
`radius-sm` is 8px, and `space-1`, `space-2`, `space-3`, `space-4`
and `space-6` are 4px, 8px, 12px, 16px and 24px respectively.

## Typography

Dashboard fonts are self-hosted through Fontsource and imported before
the theme so they work offline. `--font-sans` is **Instrument Sans Variable**
with `system-ui, sans-serif` fallbacks; `--font-mono` is
**JetBrains Mono Variable** with `ui-monospace, monospace` fallbacks.
The legacy `--font-display` alias resolves to `--font-sans`, and
`--font-data` resolves to `--font-mono`.

The type tokens are `--fs-label` at **12px**, `--fs-body` at **14px**,
and `--fs-title` at **22px**. The body uses the sans family and body
size token. Dashboard labels and titles use the sans family and stay at
or above the label-size token. The `.num` utility supplies the mono family
with tabular numerals and slashed zero for numeric readouts. Canvas and
legacy decoder interiors retain their current typography.

The MIMIR logo continues to use **Press Start 2P**, 14px bold with
3px letter-spacing, set by the shared header's wordmark class and inline
font family. Share Tech Mono is no longer requested remotely; its page
stylesheet fallbacks are superseded by the defined data-font alias.

## Layout

The dashboard uses `.gc-page`, a 100vh shell with `overflow-y: auto`.
The page scrolls independently of the body's existing overflow rule. The
shared navigation sits above a padded vertical content stack with 24px gaps.

The band bar is the first card. Below it, the main grid places **Live signal**
beside a 380px **Signal record** group. Live signal holds separate waterfall,
spectrometer and AI reasoning cards. Signal record stacks signal details
and capture result. Every flex or grid ancestor of the waterfall has an
explicit height or `min-height: 0`; the waterfall slot is a non-shrinking,
360px-high flex container with hidden overflow. The spectrometer card does
not shrink its existing fixed-height instrument.

**Decoded messages** spans the page beneath the main grid. Its three equal
cards hold Signal intercept, Raw decode and Frame inspector, retaining
their independent scrolling and tuned-band gates. **System** follows with
system status tiles beside the signal history log in a two-to-three ratio.
History keeps its scrolling, pinning and newest-first order.

Below 1100px the record column narrows to 340px. Below 800px the main,
decoded and system grids become single columns; band controls and shared
navigation wrap. The fixed waterfall height remains measurable at each size.

Radar, Replay and Vector space use the shared glass cockpit navigation.
Their page-specific layouts remain for part 4. Canvas colours and drawing
remain for part 3.

## Shapes

Cards use the 12px radius token; inputs, buttons, stat tiles and band chips
use the 8px small radius. Framed groups use 16px corners, derived from the
radius and smallest spacing token. Navigation pills and semantic badges
use larger rounded corners. Hairline borders and the existing surface
layers separate cards from their frames without decorative glow.

## Components

**Navigation.** A wrapping bar with the Press Start 2P MIMIR wordmark,
Receive only badge, title-case page pills and numeric clock. The current
page pill uses surface-3 and bright text. Every shared selector uses the
`gc-` prefix to coexist with the other pages' styles.

**Group and card headers.** Sans group titles identify the four working
areas. Card headers use sans titles at the label size, 12px by 16px padding,
a minimum 44px height and optional dim metadata aligned to the right.

**Status badge.** A rounded, bordered label using semantic ok, warn, alert
or accent colours. State-dependent colours and borders remain inline where
component behaviour assertions inspect them. Existing operator status text
and the PINNED interaction retain their meanings.

**Band chip.** A sans band label above a monospace frequency, with 8px
padding and a small radius. Active chips use the accent border and a tinted
surface. Unsupported chips stay dim at 0.6 opacity with `aria-disabled`,
a native reason tooltip and no click handler. They do not use the HTML
`disabled` attribute, which would suppress that tooltip.

**Controls.** Tune is a filled accent button with accent-ink text. The
frequency input uses surface-2 and monospace text. Capture now switches to
Capturing… while pending. Record retains inline state colours and borders,
a pulsing recording dot and a numeric elapsed duration with warning colour.

**Stat tile.** A surface-2 card with 12px padding, an 8px radius, a dim sans
label and a 22px numeric value. System status preserves its connection
colours and original counter and inference formatting.

**Details row.** A baseline-aligned key/value pair with a dim sans label,
a right-aligned numeric value and a hairline divider. Confidence retains its
measurement provenance colour and progress width. The operator row keeps
its focusable marker, state label and reasoning tooltip.

**Capture result.** A separate card in Signal record. The idle placeholder
is NO CAPTURE YET; saved results announce the verdict, measurements and
path politely, while failures retain their alert role.

**AI reasoning.** Sans explanatory text accompanies numeric frequencies,
confidence and timestamps. Pinning and the existing opacity fade keep the
same state behaviour and wrapper nesting. The empty state remains
`AWAITING SIGNAL...`.

**History.** Sans signal names and numeric timestamps, bracketed frequencies
and confidence values share each row. The pinned row retains its amber
marker and click behaviour; burst tags remain data-driven.

The following Vector space components retain their existing page styling
until part 4.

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

**Do** use Instrument Sans for dashboard titles, labels and prose, and the
`.num` utility for numeric readouts. Reserve Press Start 2P for the MIMIR logo.

**Do** use existing semantic colour and spacing tokens. Preserve state
colours, measurement formatting and operator text when changing presentation.

**Do** keep the dashboard scrollable and the waterfall slot at a definite
height. Keep the spectrometer's fixed-height wrapper from shrinking.

**Don't** add new theme tokens, global page overflow overrides or selectors
that interfere with Radar, Replay or Vector space.

**Don't** change canvas drawing, SocketIO contracts or radio behaviour as
part of layout work. Decoder interiors retain their existing data controls.
