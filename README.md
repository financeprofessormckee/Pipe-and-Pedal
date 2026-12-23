# Pipe & Pedal

An organ explorer. The page picks a famous, public-domain organ (or organ-adjacent)
work at random and shows its opening bars as engraved notation. You can hear the passage
played in a church-organ voicing (the notes highlight as they sound), read the facts and
metadata, follow Wikipedia links for the piece and its composer, and click through to
other pieces by the same person.

No accounts, no sign-in, nothing leaves your browser.

## How to use it

- A piece loads on open (or from a `?piece=<id>` link). Read the opening bars, title,
  composer, and metadata.
- **▶ Hear it** (or <kbd>Space</kbd>) plays the passage with a follow-along highlight; it
  needs an internet connection the first time, to fetch the instrument sounds.
- Click or tap a note to start all voices from that point, in either score mode.
  Repeated notes start at their first playback occurrence; tied continuations
  start at the clicked note's printed position. **Hear it** starts from the beginning.
- Under the score, a **console view** shows two manuals and a pedalboard, with the keys
  lighting as the notes sound. Which staff is the pedal comes from the piece's own
  engraving (its ABC `%%score` grouping); a piece with no pedal part shows the
  pedalboard greyed out.
- **Whole piece** opens a scrolling score with play/pause, seeking, and speed controls.
  Audio prepares eight seconds ahead instead of mixing the entire piece before
  playback. Changing registration preserves the current position and speed.
- To repeat a passage in **Whole piece**, press **Set start** in its first bar and
  **Set end** in its last bar. The marks move out to the bar lines, and the passage
  repeats at any speed until you press **Clear repeat**, change pieces, or return to
  the opening bars.
- Desktop scores use up to 1200 pixels of page width; mobile keeps its compact
  layout. Resizing during whole-piece playback preserves the current position.
- **🎲 Another piece** (or <kbd>N</kbd>) picks a new random work.
- **More by this composer** chips jump to a related piece; **← Back** retraces your path.

## Editing the repertoire

Content lives in two files:

- [`data/composers.js`](data/composers.js): one record per composer (`window.ORGAN_COMPOSERS`),
  keyed by `composerId`: name, dates, nationality, Wikipedia URL, and a one-line blurb.
- [`data/pieces.js`](data/pieces.js): one block per piece (`window.ORGAN_PIECES`): title,
  `composerId`, catalogue number, key, year, form, tags, a Wikipedia URL (or `null` to fall
  back to a generated search link), a fun fact, and the opening bars in **ABC notation**.
  There's a cheat sheet at the top of the file.

> The opening bars shipped here are a **first-pass draft encoded from memory.** Replacing
> them with verified incipits imported from public-domain scores is Phase 5 of
> [`ROADMAP.md`](ROADMAP.md). Read that first before extending the app.

## Tests

Run `node tests/playback-tests.cjs` from the repository root. The tests check note timing,
repeats, speed, stops and the console layout against hand-worked examples, and that every
score in `data/pieces.js` loads. They use only Node.js built-ins.

## What's bundled

- [`vendor/abcjs-basic-min.js`](vendor/abcjs-basic-min.js): the [abcjs](https://abcjs.net)
  library (v6.4.4) that renders the notation, synthesizes playback, and drives the
  follow-along note highlight (`ABCJS.TimingCallbacks`). One vendored file, so the page is
  fully self-contained (no build step, no backend). abcjs is **MIT-licensed**; the notice
  ships in [`vendor/abcjs.LICENSE`](vendor/abcjs.LICENSE).

## Roadmap

The plan lives in [`ROADMAP.md`](ROADMAP.md). Phases 0–4 (the explorer shell, playback +
highlight, composer entities, Wikipedia links, and cross-navigation) are done, as is
Phase 9 (the console view); Phase 5 (a large, verified public-domain repertoire) and
Phase 6 (browse/filter + deploy) are next.
