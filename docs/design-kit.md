# CoryHelpsYouMove design kit

The site's visual and motion system. Every page, overlay, form and print sheet is built from
these pieces. Source CSS lives in `css/*.css` and is concatenated and minified into `styles.css`
by `node scripts/build-css.js` (run it after editing any partial; never edit `styles.css` by hand;
`--pretty` writes an unminified build for reading, but ship the minified one).
Motion lives in `motion.js`.

Look: calm, orderly, minimal friction (the "Stillo" meditation app feel), with the ease of
Zillow and the physical, interruptible motion of Apple's iOS. Green-charcoal dark theme by
default, warm paper light theme, champagne gold used sparingly.

## 1. Principles

1. Information first. Price, address, the key facts and the restrictions answer come before
   anything else. Tools (calculators, forms) come after the information.
2. One accent. Gold means selected, saved, new or live. Nothing else is gold.
3. Every press answers instantly (scale on pointer down). Every surface enters and leaves
   along the same path. Every gesture can be grabbed mid-flight.
4. Describe the property, never the people (Fair Housing). No em or en dashes in UI copy.
5. Keep what the big portals do well: map plus list search, save and compare, sticky key
   facts, full screen photos, payment estimate, tour booking, saved searches, alerts.

## 2. Tokens

All colors are CSS custom properties on `:root` (dark, the default) and
`[data-theme="light"]`. Never hardcode a hex value in a component; use the token.

| Token | Dark | Light | Use |
|---|---|---|---|
| `--bg` | #121410 | #F8F6F1 | page background |
| `--surface` | #1A1D18 | #FFFFFF | cards, inputs, chips off |
| `--surface-2` | #262A23 | #EEEAE0 | secondary buttons, raised fills |
| `--surface-3` | #1E211C | #F2EFE8 | subtle raised areas, table stripes |
| `--map-ground` | #161915 | #ECE8DE | map and image placeholders |
| `--text` | #EEEBE0 | #1A1815 | primary text |
| `--text-2` | #C9C6B9 | #4A463F | secondary text, body copy |
| `--muted` | #A3A698 | #5C5850 | supporting text |
| `--dim` | #8E9284 | #716D64 | labels, captions (still 4.5:1) |
| `--line` | rgba(236,233,220,0.08) | rgba(26,24,21,0.08) | hairlines |
| `--line-2` | rgba(236,233,220,0.16) | rgba(26,24,21,0.16) | input borders, stronger lines |
| `--gold` | #C4B08C | #806D3F | accent fill, rings, dots |
| `--gold-text` | #DCCBA6 | #6B5A30 | gold text on gold tint |
| `--gold-tint` | rgba(196,176,140,0.16) | rgba(128,109,63,0.12) | selected chip fill |
| `--gold-ring` | rgba(196,176,140,0.6) | rgba(128,109,63,0.55) | selected outline |
| `--primary-bg` | #EEEBE0 | #1A1815 | primary button |
| `--primary-text` | #121410 | #F8F6F1 | primary button text |
| `--scrim` | rgba(8,9,7,0.62) | rgba(26,24,21,0.38) | behind modals and sheets |
| `--material` | rgba(18,20,16,0.72) | rgba(248,246,241,0.78) | translucent bars (with blur) |
| `--danger` | #E0907A | #A4452E | errors only |
| `--ok` | #9DBA8E | #4E7A3E | success only |

Type: Jost (Google Fonts, weights 300, 400, 500, 600, `display=swap`), one family for the
whole site. Tracking tightens as size grows; body stays at 0.

| Role | Size / line height | Weight | Tracking |
|---|---|---|---|
| Display (hero) | clamp(40px, 6vw, 72px) / 1.04 | 300 | -0.025em |
| H1 | clamp(32px, 4.2vw, 52px) / 1.08 | 300 | -0.02em |
| H2 | clamp(24px, 2.6vw, 34px) / 1.15 | 400 | -0.015em |
| H3 | 20px / 1.3 | 500 | -0.005em |
| Price (listing) | clamp(40px, 5vw, 56px) / 1 | 300 | -0.02em |
| Body | 17px / 1.6 (16px on phones) | 400 | 0 |
| UI | 15px / 1.4 | 400 or 500 | 0 |
| Label | 13px / 1.3 | 500 | 0.01em |
| Caption | 12px / 1.35 | 400 | 0.02em |
| Eyebrow | 12px / 1 | 500 | 0.12em, uppercase (sparingly) |

Numbers use `font-variant-numeric: tabular-nums` in stats, prices in lists, tables and
calculators.

Spacing: 4px base. Scale 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80, 120. Page gutters 20px
(phone), 32px (tablet), 48px (desktop). Content max width 1240px; reading column 68ch.

Radius: 8 (small inputs, tags), 14 (photos in lists, tiles), 20 (cards, sheets corners),
28 (large panels), 999 (pills: buttons, chips, search bars, toggles). Icon buttons are 44px
circles (40px minimum inside dense toolbars).

Elevation: shadows only on floating things. `--shadow-1` 0 1px 2px rgba(0,0,0,.24),
0 4px 14px rgba(0,0,0,.18) (dark) for popovers and pins; `--shadow-2`
0 10px 40px rgba(0,0,0,.45) for sheets and modals. Light theme uses the same shapes at
roughly one third the opacity.

Materials: small fixed bars only (header on scroll, mobile tab bar, photo viewer toolbar) use
`--material` + `backdrop-filter: blur(20px) saturate(160%)`. Never stack two translucent
surfaces. Under `prefers-reduced-transparency: reduce` materials become solid `--bg`.
Scroll edges get a soft gradient mask, not a border line.

Breakpoints: phone < 768, tablet 768 to 1099, desktop >= 1100. Build phone first.

## 3. Motion

Cory, 2026-12-20: "This site must be very fast and responsive. that includes all animations."
These rules are borrowed from the DuesIQ (westwood-6) design kit, section 3, where they came
from measuring real frames after Cory found animations "laggy and slow" once live. A page
author never writes an animation: the kit's classes and `motion.js` own all of it.

### 3.1 The Apple model, in one line

The press frame only starts the motion; anything heavy is prepared before or done after; the
motion itself runs on the compositor (`transform` and `opacity`), so a busy page cannot stall it
once it has started.

### 3.2 Tokens (no literal duration or curve anywhere else)

```
--ease-out:     cubic-bezier(0.23, 1, 0.32, 1)   default: enter, exit, move, press
--ease-drawer:  cubic-bezier(0.32, 0.72, 0, 1)   sheets, drawers, the photo viewer flight
--ease-spring:  linear(...)                      critically damped spring shape (Apple damping 1);
                                                 values at the top of css/kit.css
--ease-settle:  cubic-bezier(0.34, 1.3, 0.5, 1)  small overshoot, ONLY after a gesture or the save heart
--ease-fade:    ease                             colour/background/opacity on a resting element
--d-press:  120ms   press in and out
--d-fast:   160ms   small fades, colour changes, page fade, scrims
--d-exit:   140ms   popovers, modals, toasts leaving (exits are faster than entrances)
--d-ui:     240ms   popovers, modals, toasts entering; tab indicator; card moves
--d-flight: 300ms   shared-element flights: photo to full screen, card to listing
--d-sheet:  360ms   phone sheets entering; never above 400ms
--d-reveal: 360ms   below-the-fold reveals on content pages only
--toast-life: 4800ms
```

`motion.js` mirrors these as `Motion.t` so scripts never type a number.

### 3.3 Rules every piece enforces

1. Only `transform` and `opacity` move (plus `clip-path` on the card-to-listing flight).
   Never animate width, height, margin, top, left, box-shadow, filter, backdrop-filter or
   border-radius. Colour may fade on an element that is not moving. No `transition: all`.
2. The press frame only starts the motion. No HTML building, no layout reads
   (`getBoundingClientRect`, `offsetWidth`, `getComputedStyle`), no image decode in that
   frame. Rects are measured on `pointerdown` (before the click lands) or cached; overlay
   content is built in the frame after the flight starts, while the compositor runs it.
3. Durations: press 120ms at scale .97 (cards .985); anything a person waits on settles in
   300ms or less; sheets 360ms; exits faster than entrances; no `transition-delay` on
   awaited content.
4. No entrance animation on page load and no stagger in the app (search, listing, saved,
   account). Content that arrives later swaps from a skeleton. Content pages (home, towns,
   blog, landing pages) may reveal below-the-fold sections once, 360ms, by one shared
   IntersectionObserver, stagger 30ms capped at 120ms. Never on above-the-fold content.
5. Keyboard actions do not animate: Escape closes instantly, arrow keys swap photos
   instantly, Enter opens.
6. Everything can be interrupted. A moving sheet, photo or card can be grabbed and follows
   the finger from where it is on screen (read the live transform, then cancel). No input
   is locked while something moves.
7. Gestures decide on release velocity and position only. Velocity is from the last 80ms of
   movement and is zero if the newest movement is older than 100ms. 10px slop and a
   direction lock; `touch-action: pan-y` on surfaces that swipe sideways; follow the first
   touch only; pointer capture; rubber-band past limits; the release continues at the
   finger's speed. Swipe gestures are touch and pen only; a mouse uses buttons and keys.
8. Press feedback is instant where a scroll cannot start (fixed header, tab bar, sheet and
   modal buttons, sticky action bars) and waits 100ms inside anything that scrolls, so a
   scroll never flashes a pressed state. `motion.js` sets `data-pressed`; CSS draws the
   pressed look from it.
9. Hover only under `(hover: hover) and (pointer: fine)`. `touch-action: manipulation` on
   pressables, no tap highlight, 16px inputs on touch, `overscroll-behavior: contain` on
   sheets and inner scrollers, controls not text-selectable, `100dvh` never `100vh`.
10. Nothing endless while hidden or off screen (skeleton shimmer pauses when not visible).
11. Blur (`backdrop-filter`) only on small fixed bars (header, phone tab bar, photo viewer
    toolbar), never animated, never on cards or list rows, never behind forms or amounts.
12. Money and counts never count up or grow. A changed figure simply changes.
13. Prepare ahead, open by attribute. Overlays, sheets and menus are in the DOM before they
    are needed; opening flips attributes (`data-state`, `inert`, `aria-hidden`). `inert` is
    never toggled in the press frame.
14. No universal-subject sibling selectors (`* + *`, `> * + *`). Use `gap`. Append new nodes
    after siblings, never insert before a big sibling.
15. `prefers-reduced-motion`: movement becomes a short opacity change; gestures still work.
    `prefers-reduced-transparency`: bars become opaque. `prefers-contrast: more`: solid
    surfaces with real borders. `forced-colors`: system colours.

### 3.4 Recipe for each interaction

| Interaction | Recipe |
|---|---|
| Button, chip, icon press | `scale(.97)`, `--d-press`, `--ease-out`, via `data-pressed` |
| Card press | `scale(.985)`, same timing |
| List row press | background to a pressed well, no scale |
| Hover (fine pointers) | colour only; card photo may scale 1.03 over `--d-ui` |
| Open a photo | the photo flies from its thumbnail rect to full screen (FLIP, transform only, `--d-flight`, `--ease-drawer`); backdrop opacity `--d-fast`; thumbnail hidden during the flight |
| Photo viewer | swipe sideways 1:1, snap by projected position (`x + v*260`) past 30% or speed over 0.25px/ms; drag down to dismiss (photo scales toward 0.85 and backdrop fades with the finger; dismiss at speed over 0.25px/ms or projected 45% of the height); double tap toggles 2.5x zoom; pinch zoom; arrow keys and Escape are instant; close flies back into the current thumbnail, or fades if that thumbnail is off screen |
| Card to listing | the card's frame and photo expand to the listing view (`clip-path` from the card rect + photo FLIP), `--d-flight`; content fades in 160ms once the flight ends; close reverses into the card if it is still on screen, else slides down `--d-exit` |
| Phone sheet open | scrim starts in the press frame; next frame the sheet slides up over `--d-sheet` on `--ease-drawer` |
| Phone sheet drag | from the handle or anywhere when content is scrolled to top; 6px direction lock; rubber-band above full height; scrim follows |
| Phone sheet release | dismiss if speed over 0.25px/ms or projected position (`offset + v*260`) passes 45% of the travel, otherwise snap back; a flick closes over distance / speed clamped 160 to 360ms starting at the finger's speed |
| Modal (desktop) | centred `scale(.96)` to 1 over `--d-ui`, opacity `--d-fast`; scrim `--d-fast`; close `--d-exit` |
| Popover / menu | `scale(.96)` to 1 from the trigger edge over `--d-ui`, opacity `--d-fast`; exit `--d-exit` to `.97` |
| Tabs, segmented, jump bar | indicator slides (`translateX` + `scaleX`) over `--d-ui` on `--ease-spring`; instant from the keyboard |
| Save heart | press `scale(.85)`; release springs to 1 over `--d-ui` on `--ease-settle`; fill colour fades `--d-fast` |
| Toast | in 16px rise + fade over `--d-ui`; out `--d-exit`; stays `--toast-life`; pauses on hover, focus and hidden tab; swipe to dismiss |
| Page to page | View Transitions: header stays; content crossfade with a 6px rise over `--d-fast` |
| Theme switch | View Transition crossfade over `--d-ui` |
| Accordion | chevron rotates over `--d-ui`; content appears with opacity `--d-fast` (no height animation) |
| Skeleton to content | skeleton fades out `--d-fast` as content fades in; no entrance motion on the content |
| Reduced motion | flights, sheets and slides become a `--d-fast` crossfade; press scale off |

### 3.5 Targets and measuring

| Profile | Target |
|---|---|
| Phone (390x844, dpr 3, CPU slowed 4x) | no frame over 50ms on any interaction; longest task at load 200ms or less |
| Desktop (1700x870, real graphics chip) | no late frame on a flight, sheet, modal or page change |
| Both | settle times as in 3.3 rule 3; first moving frame within 2 frames (desktop) or 3 (phone) |
| Idle | no script work while nothing is touched |

Method: Playwright driving installed Chrome (`channel: 'chrome'`, `--enable-gpu
--ignore-gpu-blocklist --use-angle=d3d11`); software rendering numbers mean nothing. Check the
machine is quiet first (other sessions inflate numbers; median frame interval above 9ms on
desktop means the run is not evidence). Script: `scripts/verify-motion.js`. A screenshot is
not proof of motion.

## 4. Components

Buttons: primary (cream pill, dark text, 48px), secondary (surface-2 pill), ghost (text
only, underline on hover), icon (44px circle). Disabled at 40% opacity, no press motion.
One primary per view.

Chips: 40px pill, 13px/500. Off: surface + text-2. On: gold-tint + gold-text + inset 1px
gold-ring.

Inputs and selects: 52px tall, radius 14, surface background, 1px line-2 border; focus
ring 2px gold-ring offset 2px. Labels sit above in Label style. Errors inline under the
field in `--danger` with the reason. Search bars are pills with a leading icon.

Cards (listing): photo 4:3 radius 14 with a soft bottom shade for badges, then price
(22px/400 tabular), address (15px text-2), facts line (beds, baths, sq ft, acres with
dot separators), restriction line, and the IDX attribution line (12px dim). Save heart
floats top right on a solid translucent circle (no blur on cards). Badges (New, Open house, Price cut, Under
contract) are small solid pills (rgba of `--bg` at 0.78, no blur) top left; only "New" gets the gold dot.

Fact block (listing header): the big stat row (Beds, Baths, Sq ft, Acres; plus Elevation
when known) then, under one hairline, three facts with the same rhythm: Restrictions,
HOA, HOA fee. Values:
- Restrictions: "Yes" | "No" (second line "Verify with deed") | "Not stated" (second
  line "Ask Cory").
- HOA: "Yes" | "No" | "Not stated".
- HOA fee: amount and period as billed, e.g. "$135 / quarter", second line the monthly
  equivalent "$45/mo"; "None" when there is no HOA; "Not stated" when unknown.
No card, no icons, no header. It must be visible on first load on phones and desktop.

Jump bar: sticky under the header on the listing view (Overview, Details, Location,
History, Schools, Cost). Active item has a sliding underline indicator (transform only). Cost is always
last: information first, tools after.

Sheets and modals: radius 28 top corners on phones (sheet), 28 all corners on desktop
(modal), grab handle 36x5 on sheets, close button top right (44px). Scrim `--scrim`.

Tables: hairline rows, 15px, label column in text-2, values in text, tabular numbers.

Accordions: full width rows 56px, chevron rotates 180deg over `--d-ui`; content appears
with an opacity fade (never a height animation).

Toasts: solid pill (surface-2, hairline border, no blur because it moves) bottom center (above the phone tab bar), 15px, optional Undo.

Header (desktop): translucent material bar 72px, logo + wordmark left, nav center
(Search homes, Areas, Home value, Blog, Events, About), right: theme toggle, Sign in,
primary "Chat bot" (opens the AI chat). Transparent over the home hero, material after 8px of scroll.

Phone navigation: compact top bar (logo, search pill, menu) and a bottom tab bar on
the home/search app (Home, Search, Saved, Ask Cory, Account). Content pages keep the top
bar and a menu sheet.

Footer: Equal Housing Opportunity mark and words, "Cory Coleman, Keller Williams Great
Smokies, 96 W Sylva Shopping Area, Sylva, NC 28779, (828) 506-6413", the MLS/IDX
disclaimer, privacy and data deletion links, town links.

## 5. Copy and compliance

- Fair Housing: describe the property, not who it suits. No "safe", "quiet", "family
  friendly", school ratings, demographics. Schools link to GreatSchools and the district.
- Equal Housing Opportunity statement on every page; blog disclaimers on every post.
- IDX attribution on every listing card, detail view and printed sheet.
- Payment math is labeled as a sample with "Your lender sets the real numbers."
- No em or en dashes in any new UI copy.

## 6. SEO rules for any layout change

Never change a URL, title, meta description, canonical, Open Graph/Twitter tag, JSON-LD
block, H1 text, heading order, body copy or internal link targets as a side effect of a
redesign. The LCP image stays eager with `fetchpriority="high"`; below-fold images stay
`loading="lazy"`. Reveal animations never hide above-the-fold content and content must be
visible with JavaScript off. Bump `app.js?v=` and `styles.css?v=` on every page together.

## 7. Print

Printed sheets (client copy, agent copy, comparison) are always light, ink-friendly and
letter size: white paper, `--text` light-theme ink, Jost, hairline rules, the listing
photo, price, address, fact block (including Restrictions, HOA, HOA fee), details, Cory's
notes, a lined notes area, and the footer with name, brokerage, phone, site and the IDX
attribution. No backgrounds, no shadows, no gold fills (gold-text color for small accents
only), page breaks between sections never split a table row.
