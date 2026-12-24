# ADR 0028 — A visual system: tokens, a switchboard, live captions

- Status: accepted
- Date: 2026-12-24

## Context

The web app worked and passed axe, but an audit (desktop and mobile, light and dark, every state) found
the weak spots:

- No sense of "what is happening now": three equal cards competed with a yellow banner.
- On phones, the mission card came last, under two long transcripts that scrolled inside the page.
- Errors were one red line with no way forward, and a wrong conversation link said "Connecting…"
  forever.
- Emoji as icons, which render differently on every system.
- No type scale: nine sizes between 0.7 and 0.95 rem.
- State changes snapped, with no press feedback.

The people Hablo is for are often older, or reading in a second language. The presenter view is what
the demo video shows.

## Decision

- **Tokens first** (`styles.css` `:root`): semantic colors for light and dark, a 1.2 type scale on an
  18px body, 4px spacing steps, shape and motion tokens. Rules use tokens, not raw values.
- **Type**: Atkinson Hyperlegible, a typeface made for low vision, for reading. It is self-hosted
  (`@fontsource`, so the CSP stays `'self'`). Headings keep the brand serif.
- **Three directions, each where it fits:**
  - **Plain and large**, for the app. A navy "now" panel says what is happening and holds the call's
    lamps. Your turn is a large yellow box.
  - **Switchboard**, for the lines. One board, each line with its cable color, and a lamp per phone line
    that breathes while it is live. On phones the plan comes right after your own line.
  - **Live captions**, for the presenter view. A dark stage, and the latest words, large, with who said
    them and in which language.
- **States**: a bad link or a call that cannot be shown explains why and links home. Insights show
  skeleton tiles while loading. The alert texts did not change.
- **Icons**: one inline SVG set (`components/Icon.tsx`) replaces the emoji.
- **Motion**: press scale on buttons, cards and keys; short, strong ease-out entrances (lines rise,
  banners drop, captions only fade); hover effects only on devices that hover. Reduced motion keeps the
  fades and drops movement.

## Consequences

- No behavior changed: same routes, API calls, roles and accessible names. The outcome heading now reads
  "Achieved" instead of "✅ Achieved" (the icon is an SVG), and the E2E tests follow.
- The axe check waits for finite animations to end before judging contrast, as a person sees the page.
  Looping lamps are excluded.
- The README gallery (`pnpm screenshots`) was regenerated.
