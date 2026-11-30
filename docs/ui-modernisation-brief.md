# UI modernisation: design brief for mock-ups (rf#105)

## Purpose

Prin wants the Mimir dashboard to look more modern and higher resolution than
its current retro, early-2000s style. This brief describes what each page
shows today, the limits any new design must respect, and a direction to
explore. It ends with a prompt to paste into claude.ai to get visual HTML
mock-ups. Once Prin picks a direction, `pm` turns it into a proposal with
build cards (rf#106), as with the earlier UI review in
`docs/ui-overhaul-proposal.md`.

Nothing here is decided yet. The direction section lists ideas, not choices.

## How to use this brief

1. Copy the whole "Prompt for claude.ai" section below into a new claude.ai
   chat.
2. Ask for the mock-ups as standalone HTML, and look at them there.
3. Pick a direction, or mix parts of several.
4. Bring screenshots, or the HTML, back to a `pm` session and say which one
   you chose.

## The current look

From `dashboard/frontend/src/theme/cyberpunk.css` and
`dashboard/frontend/index.html`:

- Colours (main tokens; the file also has a darker `--bg-deep`, a
  waterfall colour ramp and some legacy aliases):
  - backgrounds: page `#080F14`, panel `#0A1520`, header `#050C11`
  - border `#1A3040`
  - neon accents: cyan `#00FFFF`, green `#00FF88`, amber `#FFCC00`, magenta
    `#FF66FF`, red `#FF4444`
  - text `#C8D8E0`, dim text `#5A8CA2`, bright text `#aaddff`
- Type: every heading, label and number uses one font, Share Tech Mono. The
  MIMIR logo uses the pixel font Press Start 2P. Both load from Google
  Fonts. Sizes: labels 11px, body 13px, titles 14px, with the page body
  set to 14px.
- Effects: neon colour and glow on many elements, and a faint scanline
  overlay drawn over the whole page.
- Resolution: the waterfall and spectrum canvases are sized in CSS pixels
  with no allowance for high-resolution screens, so on a high-DPI display
  they render at a lower resolution and are stretched
  (`dashboard/frontend/src/hooks/useCanvasSize.js`).

## What each page shows

Every page has the same navigation bar at the top: the MIMIR logo, the links
DASHBOARD, RADAR, VECTOR SPACE and REPLAY with the current page highlighted,
and a clock.

### Dashboard (`/`)

- Band bar: buttons grouped as BROADCAST (FM), AVIATION BAND (AVIATION,
  ACARS, ADS-B), MARITIME (AIS) and DATA / IoT (APRS, ISM), each showing its
  frequency. Bands the connected radio cannot receive are greyed out. On the
  right: a custom MHz box with TUNE, then CAPTURE NOW and RECORD.
- Waterfall: a live scrolling picture of signal strength over time for the
  tuned band, newest row at the top.
- Spectrometer: the current signal strength across the band as a line.
- AI REASONING: the latest classification, its confidence, its AU legal
  status and the reasoning text.
- A row of three decoded-signal panels: SIGNAL INTERCEPT (for example the
  ADS-B aircraft table), RAW DECODE (raw message bytes) and FRAME INSPECTOR
  (decoded fields of one message).
- Right column:
  - SIGNAL DETAILS: device, frequency, classification, confidence bar,
    power, SNR, threshold, SNR margin, bandwidth, spectral flatness, chroma
    distance, AU legal, first seen, last seen, and an operator state badge.
  - CAPTURE RESULT.
  - SYSTEM STATUS tiles: SDR status, active frequency, scan count, backlog,
    queue, LLM inference time, classified count.
  - SIGNAL HISTORY: a time-stamped list of recent classifications.

### Radar (`/radar`)

- Title row with live counts: contacts within range ("CONTACTS · 40NM"), and
  aircraft heard but without a position ("HEARD · NO POSITION").
- A circular radar scope (north at the top, range rings) with aircraft as
  blips, short trails and a selection ring.
- Beside it: a list of in-range aircraft (callsign, altitude, track, speed)
  and a pinned detail card for the selected aircraft (callsign, ICAO,
  squawk, bearing and range, altitude, track, groundspeed, vertical rate).
- Below: a prediction strip for the selected aircraft with a direction
  glyph, anomaly flags (emergency squawk, rapid climb or descent, high turn
  rate, or NO ANOMALIES) and the local AI's reasoning text.

### Replay (`/replay`)

- A help line explaining that replay recomputes a saved capture's
  fingerprint and compares it with the saved values. No radio is used.
- A list of saved captures with column headings (frequency, device, date,
  chunks, mode), grouped by band with a count per group.
- A results view: field-by-field rows showing the saved value, the replayed
  value and the difference, plus a grid of cells for multi-chunk
  recordings, each marked matched or mismatched.

### Vector space (`/vectordb`)

- Header stats: RECORDS, METHOD (for example TSNE) and STATUS.
- A 3D point cloud of stored signal fingerprints, coloured by band, that can
  be rotated and hovered.
- A band legend with each band's name and point count.

## Limits any design must respect

- Same app: React 18 with Vite, plain JavaScript and plain CSS using CSS
  custom properties. No Tailwind, no TypeScript, no `<form>` tags. A mock-up
  may use any web font, but a later build must load it in plain CSS.
- Same content: every panel, field and value above stays. Only the look
  changes. The data the server sends is not renamed or merged.
- Receive-only: Mimir only listens. A design must never include a transmit
  button, transmit settings or anything that suggests sending a signal.
- Australian frequencies only, as listed above: FM 87.5 to 108 MHz,
  aviation 118 to 136 MHz, ACARS 129.125 and 130.025 MHz, APRS 145.175 MHz,
  AIS 161.975 and 162.025 MHz, ISM 915 MHz, ADS-B 1090 MHz. Never 868 MHz or
  144.390 MHz.
- Dark theme stays. Text must stay readable: dim text at least 4.5:1
  contrast against its panel.

## Direction to explore (ideas, not decisions)

- Type:
  - a clean sans-serif (for example Inter or IBM Plex Sans) for labels and
    text;
  - a modern monospace with even-width digits (for example JetBrains Mono or
    IBM Plex Mono) only for numbers and frequencies, so values do not jiggle
    as they update;
  - a larger scale, roughly labels 12 to 13px, body 14 to 15px, page titles
    20 to 24px;
  - upper-case, letter-spaced text only for small section labels.
- Colour and surfaces:
  - layered dark surfaces (several close shades) for depth instead of flat
    panels, with soft 1px borders and a small corner radius;
  - one main accent, cyan; green, amber and red kept for meaning (OK or
    legal, warning, alert);
  - glow and scanlines removed, or kept as an optional "classic" theme.
- Layout: a consistent spacing scale (4, 8, 12, 16, 24px), panels as cards
  with clear headers, fewer competing borders, more breathing room.
- Data views:
  - waterfall and spectrum drawn at full screen resolution;
  - the spectrum as a smooth line with a soft gradient fill and a light
    frequency axis;
  - a cleaner radar scope with thin rings and readable range labels;
  - the 3D point cloud with softer points and a tidy legend card.
- Logo: keep the MIMIR name. The pixel-font logo can stay as a brand mark or
  be replaced, as one of the options.

## Prompt for claude.ai

> I am redesigning the web dashboard of Mimir, a receive-only radio scanner
> that listens to Australian radio bands (FM broadcast, aviation, ACARS,
> ADS-B aircraft positions at 1090 MHz, AIS ships at 162 MHz, APRS at
> 145.175 MHz and ISM at 915 MHz) and classifies signals with a local AI.
> It never transmits.
>
> Please make two or three distinct visual directions as standalone HTML
> mock-ups (one file each, inline CSS, no frameworks) with realistic sample
> data. Start with the Dashboard page and the Radar page, described in the
> brief below. Keep every panel and field listed, keep a dark theme, and
> make it feel modern and high resolution: clean sans-serif text, a modern
> monospace for numbers, larger type (labels about 12 to 13px, body 14 to
> 15px), layered dark surfaces, subtle borders, one main accent colour with
> green, amber and red only for status. Do not add any transmit controls and
> use only the Australian frequencies listed. One direction may keep a hint
> of the current cyberpunk style; the others should move further from it.
>
> For each direction, say in two or three lines what makes it different.
>
> [Paste the sections "The current look", "What each page shows", "Limits
> any design must respect" and "Direction to explore" from
> docs/ui-modernisation-brief.md here.]

## Next

rf#106: Prin makes the mock-ups and picks a direction. `pm` then writes a
proposal with small build cards, each with its own browser check, like
`docs/ui-overhaul-proposal.md`.
