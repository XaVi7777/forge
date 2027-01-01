---
roles: [planner, executor, verifier, look-verifier, epic-verifier, design-reviewer]
---
# Layout of web interfaces

These rules hold for everything people see in a browser; ignore them for other code. The project's own
rules (`AGENTS.md`) add to them. The mockups decide how it looks, these rules how it is built. Only where
a rule says "even if the mockup differs" does it win over the mockup; name each such place in the report.

## One source of style

- Colours, font sizes, line heights, spacing, sizes, radii, shadows, layers (`z-index`) and durations are
  design tokens: CSS custom properties in one place. A component uses tokens, never a literal value.
- Name a token by its purpose (`--color-text-muted`), not by its value (`--grey-500`). A theme changes
  only the values of tokens; no component knows which theme is on.
- Spacing comes from one scale of 4 px steps (0.25rem). A value of the mockup that is off the scale gets
  a token of its own, not a literal.
- Before writing an element look for it in the project's component library. Extend it there; never build a
  second button, field or table. A screen is put together from components and has no styles of its own.
- Keep the way of styling the repository already has. In a new repository: CSS Modules next to the
  component and one global file with the tokens and the reset. No second way beside the first.

## Units

- `rem` for font sizes, spacing, heights, widths and radii, so that the page grows with the font size set
  in the browser. 1rem = 16 px: a mockup value of 14 px is 0.875rem. Never set a font size in px on `html`.
- `px` only for borders, outlines, shadows and hairlines. Unitless `line-height`. `em` only for what
  follows the text it stands in, such as an icon inside a label. `ch` for the width of running text.
- `dvh` instead of `vh` for full-height screens. No fixed height for anything with text: `min-height`.
- An existing project whose tokens are in px: use its tokens as they are, and do not mix units inside
  one scale. Converting the tokens is a ticket of its own.

## Layout

- Grid for two dimensions, flex for one, `gap` for distances between siblings. A component has no outer
  margin; its parent places it.
- Logical properties (`padding-inline`, `margin-block`, `inset-inline-start`) in new code.
- Absolute positioning only for what floats over the page. Overlays use the `dialog` or popover of the
  library and are attached to the viewport, not to the nearest container.
- Children that may hold long content get `min-width: 0`. Every text can be three times as long and may
  contain one long word: it wraps, or it is cut with an ellipsis on purpose and can be read in full.
- Images and media have a set aspect ratio, so that nothing jumps while they load.
- No `!important`, no selectors by id, no styles by tag outside the reset, nesting at most two deep.

## Every screen size

- It works from 320 px to 2560 px without horizontal scrolling of the page. Only a wide table, a diagram
  or code scrolls, inside its own box.
- Write the narrow layout first and add to it with `min-width`. If the project already does it the other
  way, follow the project.
- Breakpoints are one short list of the project, taken from the mockups; without mockups 40rem, 64rem and
  80rem. No others for a single element: use `auto-fit`, `minmax()`, `clamp()` and wrapping instead.
- A component adapts to the place it is in (`@container`), the frame of a page to the window (`@media`).
- On wide screens content has a maximum width; lines of text are at most about 75 characters.
- What a phone does not show in full is moved, not removed: every action stays reachable.
- Respect `env(safe-area-inset-*)` at the edges of phones.
- Text fields are at least 16 px on phones, even if the mockup differs: Safari zooms the page otherwise.

## For everyone

- The right element: `button` for an action, `a` for a place to go, `label` for a field, headings in
  order, lists and tables as such. ARIA only for what HTML cannot say.
- Everything works by keyboard, in the order of reading, with a visible `:focus-visible`. A dialog keeps
  the focus inside, closes with Escape and returns the focus.
- Contrast at least 4.5:1 for text and 3:1 for large text, icons and borders of controls, even if the
  mockup differs. Colour is never the only sign of a state.
- Targets for a finger are at least 44 × 44 px. If the mockup draws the element smaller, keep the size that
  is seen and enlarge only the area, for example with an invisible `::after`. Nothing works by hover alone.
- Animate only `transform` and `opacity`, and respect `prefers-reduced-motion`.

## States

- Every interactive element has its states: normal, hover, focus, pressed, disabled, and with an error
  where it can have one.
- Everything that loads data has four: loading (a skeleton in the size of the content), empty, error with
  a way to repeat, and full. A mockup that lacks one is no reason to leave it out.

## How to check

- By pictures at 320, 390, 768, 1024, 1440 and 2560 px, and 1 px below and above each breakpoint: no
  horizontal scrolling, nothing cut or overlapping.
- With the font size of the browser at 200 % (`html { font-size: 200% }` in a script) at 1440 px: text
  grows, nothing is cut.
- With long text, no data and an error; by keyboard alone; in every theme.
- A breach of these rules in the changed code is a finding. It is blocking if somebody cannot read or use
  something because of it.
