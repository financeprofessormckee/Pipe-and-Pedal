"use strict";

// Checks that what lights up, and where a clicked note starts, match the notes the app
// plays. Run `node tests/highlight-tests.cjs` from the repository root; it uses only
// Node.js built-ins. Nothing is drawn: scores are parsed and sequenced, never engraved.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

/* ---- The app's own scripts, in a bare window with a hand-moved clock ------ */

const clock = { now: 1000, frames: [] };
const window = {};
const context = vm.createContext({
  window, self: window, console, setTimeout: () => 0, clearTimeout() {},
  performance: { now: () => clock.now }, requestAnimationFrame: (frame) => clock.frames.push(frame),
});
["vendor/abcjs-basic-min.js", "data/pieces.js", "data/stops.js", "registration.js",
  "score-layout.js", "playback.js", "full-playback.js"].forEach((file) =>
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context, { filename: file }));
const ABCJS = window.ABCJS = context.ABCJS || window.ABCJS;
const { FullPlayback, Playback, ScoreLayout } = window;

// The steps app.js takes to turn a piece's ABC into something playable.
function score(abc, piece = {}) {
  const text = ScoreLayout.alignSystems(abc);
  const parsed = ABCJS.parseOnly(text)[0];
  ScoreLayout.applyDefaultTempo(parsed, piece);
  Playback.normalizeTies(parsed, piece);
  const tune = Playback.prepare(parsed, piece);
  tune.text = text;
  tune.setTiming = () => []; // abcjs can only do this for an engraved page
  return tune;
}

// Arrays made inside the app's window have a different Array type, so these copy them.
const eventsFor = (tune) => Array.from(FullPlayback.timing(tune, tune.setUpAudio({}).tempo));
const NOTHING = { performedVoices: [], startCharArray: [], endCharArray: [] };
const eventAt = (events, seconds) => events.filter((event) => event.milliseconds <= seconds * 1000 + 0.001).at(-1) || NOTHING;
const keysIn = (event) => Array.from(event.performedVoices || []).flatMap((voice) => Array.from(voice.pitches)).sort((a, b) => a - b);
const notesIn = (tune, event) => Array.from(event.startCharArray, (from, i) => tune.text.slice(from, event.endCharArray[i]).trim());

// What a listener sees at one moment: the keys down, then the printed notes lit.
function seen(abc) {
  const tune = score(abc), events = eventsFor(tune);
  return (seconds) => {
    const event = eventAt(events, seconds);
    return [keysIn(event), notesIn(tune, event)];
  };
}

// One beat a second in 4/4, so a full bar lasts four seconds. Middle C is key 60.
const HEAD = "X:1\nM:4/4\nL:1/4\nQ:1/4=60\nK:C\n";
const voices = (...parts) => HEAD + parts.map((music, i) => `V:${i + 1}\n${music}\n`).join("");
const rounded = (values) => Array.from(values, (value) => Math.round(value * 1000) / 1000);

/* ---- Held notes ----------------------------------------------------------- */

test("a tied note keeps its key down, and the light moves on to its second half", () => {
  const at = seen(HEAD + "C4-|C2E2|]");
  assert.deepEqual(at(1), [[60], ["C4-"]]);
  assert.deepEqual(at(5), [[60], ["C2"]]);
  assert.deepEqual(at(7), [[64], ["E2"]]);
});

test("a pedal point stays down while other voices move", () => {
  const at = seen(voices("CDEF|GABc|cBAG|]", "C,4-|C,4-|C,4|]"));
  for (let second = 0; second < 12; second++) assert.ok(at(second + 0.5)[0].includes(48), `the pedal is up at ${second}.5 s`);
  assert.deepEqual(at(9.5), [[48, 71], ["B", "C,4"]]);
});

test("in a chord, only the tied note is held", () => {
  const at = seen(HEAD + "[C-E]4|[CG]4|]");
  assert.deepEqual(at(1), [[60, 64], ["[C-E]4"]]);
  assert.deepEqual(at(5), [[60, 67], ["[CG]4"]]);
});

test("a slurred note lets go as the next one starts", () => {
  assert.deepEqual(seen(HEAD + "(CD)E2|]")(1), [[62], ["D)"]]);
});

test("rests light no keys, and a repeated bar lights again", () => {
  const at = seen(HEAD + "|:C2z2:|E4|]");
  assert.deepEqual([1, 3, 5, 7, 9].map(at), [[[60], ["C2"]], [[], []], [[60], ["C2"]], [[], []], [[64], ["E4"]]]);
});

/* ---- Ornaments and grace notes -------------------------------------------- */

for (const [name, mark] of Object.entries({ trill: "T", mordent: "M", "lower mordent": "!lowermordent!", turn: "!turn!" })) {
  test(`a ${name} lights its printed note until it ends`, () => {
    const at = seen(HEAD + mark + "C4|D4|]");
    for (const seconds of [0, 0.1, 0.2, 1, 2, 3, 3.9]) {
      const [keys, notes] = at(seconds);
      assert.deepEqual(notes, [mark + "C4"], `at ${seconds} s`);
      assert.ok(keys.length === 1 && Math.abs(keys[0] - 60) <= 2, `at ${seconds} s: C or a neighbour, not ${keys}`);
    }
    assert.deepEqual(at(4), [[62], ["D4"]]);
  });
}

test("a grace note lights the note it leads into", () => {
  const at = seen(HEAD + "{/B,}C4|D4|]"); // abcjs gives the grace note half the time
  assert.deepEqual(at(1), [[59], ["{/B,}C4"]]);
  assert.deepEqual(at(3), [[60], ["{/B,}C4"]]);
});

/* ---- Following the sound -------------------------------------------------- */

test("the page turns with the sound, even if the drawn score's clock runs early", () => {
  const tune = score(HEAD + "C4|D4|\nE4|F4|]");
  const printed = tune.lines.flatMap((system, line) => system.staff[0].voices[0]
    .filter((el) => el.el_type === "note").map((el) => ({ el, line })));
  tune.setTiming = () => printed.map(({ el, line }, i) => ({ type: "event", milliseconds: i * 3000, line,
    startCharArray: [el.startChar], endCharArray: [el.endChar], elements: [[]] })); // bars of 3 s, not 4
  const events = eventsFor(tune);
  assert.deepEqual([1, 5, 7, 9, 13].map((seconds) => eventAt(events, seconds).line), [0, 0, 0, 1, 1]);
});

test("Hear it follows these events, so a tied note's key stays down there too", () => {
  const tune = score(HEAD + "C4-|C2E2|]"), shown = [];
  const timer = FullPlayback.follow(tune, eventsFor(tune), (event) => shown.push(event));
  const from = clock.now, at = {};
  timer.start(0, "seconds");
  for (let second = 0.5; second <= 9; second += 0.5) {
    clock.now = from + second * 1000;
    clock.frames.splice(0).forEach((frame) => frame(clock.now));
    at[second] = shown.at(-1) && keysIn(shown.at(-1));
  }
  assert.deepEqual([at[1.5], at[5], at[7], at[9]], [[60], [60], [64], null]); // null clears the page at the end
});

/* ---- Clicking a note ------------------------------------------------------ */

const clicks = (abc) => rounded(Playback.noteStarts(score(abc)).map((note) => note.seconds));

test("a clicked note starts at its own time in 6/4", () => {
  assert.deepEqual(clicks("X:1\nM:6/4\nL:1/4\nQ:1/4=60\nK:C\nC6|D6|E6|]"), [0, 6, 12]);
});

test("a clicked note starts at its own time after the meter changes", () => {
  assert.deepEqual(clicks(HEAD + "C4|[M:3/2]D6|E6|[M:4/4]F4|G4|]"), [0, 4, 10, 16, 20]);
  assert.deepEqual(clicks(HEAD + "C4|[M:12/8]D6|E6|]"), [0, 4, 10]);
});

/* ---- The repertoire ------------------------------------------------------- */

// BWV 565 is left out: it has a timing profile of its own, which needs the engraved page.
const scores = Array.from(window.ORGAN_PIECES).filter((piece) => piece.playbackProfile !== "bwv565")
  .flatMap((piece) => ["abc", "abcFull"].filter((field) => piece[field])
    .map((field) => ({ piece, abc: piece[field], name: `${piece.id} ${field}` })));
// Every note the player schedules, in seconds, with one stop drawn at written pitch.
const played = (tune) => Array.from(FullPlayback.sequence(tune, ["principal8"]).notes);

test("in every score, the keys down are the notes sounding, each with its printed note lit", () => {
  scores.forEach(({ piece, abc, name }) => {
    const tune = score(abc, piece), notes = played(tune), events = eventsFor(tune);
    // A grace note delays its main note, and by then a tie may have moved the light on.
    const graced = new Set(Playback.noteStarts(tune).filter(({ el }) => el.gracenotes).map(({ el }) => el.startChar));
    let next = 0, sounding = [];
    events.slice(0, -1).forEach((event, i) => {
      const from = event.milliseconds / 1000, to = events[i + 1].milliseconds / 1000;
      if (to - from < 0.02) return; // too short to see
      const middle = (from + to) / 2;
      while (next < notes.length && notes[next].start <= middle) sounding.push(notes[next++]);
      sounding = sounding.filter((note) => note.start + note.length > middle);
      const expected = [...new Set(sounding.map((note) => note.pitch))].sort((a, b) => a - b);
      const down = [...new Set(keysIn(event))].filter((key) => key >= 21); // the samples stop there
      assert.deepEqual(down, expected, `${name}: wrong keys at ${middle.toFixed(2)} s`);
      sounding.filter((note) => note.startChar !== undefined && !graced.has(note.startChar) && from - note.start < 0.02).forEach((note) =>
        assert.ok(event.startCharArray.includes(note.startChar), `${name}: a note starts unlit at ${from.toFixed(2)} s`));
    });
  });
});

test("in every score without repeats, the page only turns forwards", () => {
  scores.filter(({ abc }) => !/:\||::/.test(abc)).forEach(({ piece, abc, name }) => {
    const lines = eventsFor(score(abc, piece)).slice(0, -1).map((event) => event.line);
    assert.ok(lines.every((line, i) => i === 0 || line >= lines[i - 1]), `${name}: the page turns back`);
  });
});

test("in every score, a clicked note starts where the app plays it", () => {
  scores.forEach(({ piece, abc, name }) => {
    const tune = score(abc, piece), first = new Map();
    played(tune).forEach((note) => { if (!first.has(note.startChar)) first.set(note.startChar, note.start); });
    Playback.noteStarts(tune).forEach(({ el, seconds }) => {
      // Not tied-over notes (nothing new sounds), repeated ones, or grace notes (they come first).
      if (!first.has(el.startChar) || el.gracenotes || Array.isArray(el.currentTrackWholeNotes)) return;
      assert.ok(Math.abs(seconds - first.get(el.startChar)) < 1e-3,
        `${name}: a note played at ${first.get(el.startChar).toFixed(2)} s starts at ${seconds.toFixed(2)} s when clicked`);
    });
  });
});
