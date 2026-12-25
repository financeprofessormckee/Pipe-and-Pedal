"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { loadApp } = require("./load-app.cjs");

const { window, score, player } = loadApp();
const { FullPlayback, Playback, ScoreLayout, REGISTRATION, CONSOLE } = window;

// One beat a second in 4/4, so a full bar lasts four seconds.
const HEAD = "X:1\nM:4/4\nL:1/4\nQ:1/4=60\nK:C\n";
const voices = (...parts) => HEAD + parts.map((music, i) => `V:${i + 1}\n${music}\n`).join("");

// Arrays made inside the app's window have a different Array type, so compare copies.
const plain = (value) => JSON.parse(JSON.stringify(value));
const same = (actual, expected) => assert.deepEqual(plain(actual), expected);
const rounded = (values) => Array.from(values, (value) => Math.round(value * 1000) / 1000);

const barLines = (abc) => rounded(FullPlayback.barLines(score(abc)));
const starts = (abc) => rounded(Playback.noteStarts(score(abc)).map((note) => note.seconds));
const sounds = (abc) => FullPlayback.sequence(score(abc), ["principal8"]);

/* ---- Bar lines and note starts ------------------------------------------- */

test("bar lines fall every four seconds at one beat a second in 4/4", () => {
  same(barLines(HEAD + "C4|D4|E4|]"), [0, 4, 8]);
});

test("a pickup makes the first bar line come early", () => {
  same(barLines(HEAD + "C|D4|E4|]"), [0, 1, 5]);
});

test("a repeated bar has a bar line each time through", () => {
  same(barLines(HEAD + "|:C4|D4:|E4|]"), [0, 4, 8, 12, 16]);
});

test("a tempo change in one voice moves every voice's bar lines", () => {
  same(barLines(voices("C4|[Q:1/4=30]C4|C4|]", "E4|E4|E4|]")), [0, 4, 12]);
});

test("one voice out of step doesn't add bar lines of its own", () => {
  same(barLines(voices("C4|C4|C4|]", "E4|E4|E4|]", "G3|G4|G4|]")), [0, 4, 8]);
});

test("clicking a repeated note starts from its first time through", () => {
  same(starts(HEAD + "|:C2D2:|E4|]"), [0, 2, 8]);
});

test("clicking the far end of a tie starts there, though nothing new sounds", () => {
  const abc = HEAD + "C2D2-|D2E2|]";
  same(starts(abc), [0, 2, 4, 6]);
  const { notes } = sounds(abc);
  same(notes.map((note) => note.pitch), [60, 62, 64]);
  same(rounded(notes.map((note) => note.start)), [0, 2, 6]);
  assert.ok(notes[1].length > 3.5, "the tied D should be held across the bar line");
});

test("rests can't be clicked", () => {
  same(starts(HEAD + "C z D2|]"), [0, 2]);
});

test("ordinary triplets share their beats evenly", () => {
  same(starts(HEAD + "(3CDE F2|G4|]"), [0, 0.667, 1.333, 2, 4]);
});

/* ---- Tempo and voice alignment ------------------------------------------- */

test("the piece's tempo applies only when the score has none", () => {
  const untimed = "X:1\nM:4/4\nL:1/4\nK:C\nC4|D4|]";
  const seconds = (abc, piece) => FullPlayback.sequence(score(abc, piece), ["principal8"]).duration;
  assert.equal(Math.round(seconds(untimed, { qpm: 120 })), 4);
  assert.equal(Math.round(seconds(HEAD + "C4|D4|]", { qpm: 120 })), 8);
});

test("voices wrapped at different bars are broken into the same systems", () => {
  const abc = HEAD + "V:1\nC4|D4|\nE4|F4|]\nV:2\nG4|\nA4|B4|c4|]\n";
  const systems = (name) => {
    const lines = ScoreLayout.alignSystems(abc).split("\n");
    const from = lines.indexOf(name) + 1, next = lines.findIndex((line, i) => i > from && /^V:/.test(line));
    return lines.slice(from, next < 0 ? undefined : next).map((line) => (line.match(/[A-Ga-g]4/g) || []).join(" "));
  };
  const first = systems("V:1"), second = systems("V:2");
  assert.equal(first.join(" "), "C4 D4 E4 F4");
  assert.equal(second.join(" "), "G4 A4 B4 c4");
  same(first.map((line) => line.length), second.map((line) => line.length));
});

test("a bar line inside a label or an inline field doesn't split the bar", () => {
  const abc = HEAD + 'V:1\n"a|b"C4|\n[I:x|y]D4|]\nV:2\nE4|F4|]\n';
  const aligned = ScoreLayout.alignSystems(abc);
  assert.notEqual(aligned, abc, "both voices have two bars, so they should be aligned");
  assert.ok(aligned.includes('"a|b"C4|') && aligned.includes("[I:x|y]D4|]"));
});

test("one voice, or voices with different bar counts, keep their line breaks", (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const single = HEAD + "C4|\nD4|]";
  assert.equal(ScoreLayout.alignSystems(single), single);
  assert.equal(warned.mock.callCount(), 0);
  const uneven = voices("C4|D4|]", "E4|]");
  assert.equal(ScoreLayout.alignSystems(uneven), uneven);
  assert.equal(warned.mock.callCount(), 1);
});

/* ---- Whole piece: seeking, speed and repeats ----------------------------- */

// Four bars, with lines at 0, 4, 8 and 12 seconds and the end at 16.
const FOUR_BARS = HEAD + "CDEF|GABc|cBAG|FEDC|]";
const marks = (p) => rounded([p.marks.start, p.marks.end]);

test("repeat marks move out to the bar lines around them", async () => {
  const { player: p } = player(FOUR_BARS);
  assert.equal(p.duration, 16);
  await p.seek(5.5 / 16); p.markStart();
  assert.equal(p.repeating, false, "one mark alone shouldn't repeat");
  await p.seek(9 / 16); p.markEnd();
  same(marks(p), [4, 12]);
  assert.equal(p.repeating, true);
});

test("a mark set on a bar line stays on it", async () => {
  const { player: p } = player(FOUR_BARS);
  await p.seek(4 / 16); p.markStart();
  await p.seek(8 / 16); p.markEnd();
  same(marks(p), [4, 8]);
});

test("an end mark needs a start before it", async () => {
  const { player: p } = player(FOUR_BARS);
  await p.seek(6 / 16); p.markEnd();
  same([p.marks.start, p.marks.end], [null, null]);
  p.markStart(); // bar 2, from 4 seconds
  await p.seek(2 / 16); p.markEnd();
  same([p.marks.start, p.marks.end], [4, null]);
});

test("a new start after the old end drops the old end", async () => {
  const { player: p } = player(FOUR_BARS);
  p.markStart(); await p.seek(3 / 16); p.markEnd();
  same(marks(p), [0, 4]);
  p.setMarks({ start: null, end: p.marks.end });
  await p.seek(9 / 16); p.markStart();
  same([p.marks.start, p.marks.end], [8, null]);
});

test("seeking outside a repeated passage goes to its start", async () => {
  const { player: p } = player(FOUR_BARS);
  p.setMarks({ start: 4, end: 12 });
  await p.seek(14 / 16);
  assert.equal(p.currentTime, 4);
  await p.seek(2 / 16);
  assert.equal(p.currentTime, 4);
  await p.seek(10 / 16);
  assert.equal(p.currentTime, 10);
  p.clearMarks(); await p.seek(14 / 16);
  assert.equal(p.currentTime, 14);
});

test("seeking stays within the piece", async () => {
  const { player: p } = player(FOUR_BARS);
  await p.seek(2); assert.equal(p.currentTime, 16);
  await p.seek(-1); assert.equal(p.currentTime, 0);
});

test("speed changes how fast the position moves, not where it is", async () => {
  const { player: p, audio } = player(FOUR_BARS);
  await p.playFrom(4);
  audio.currentTime = p.anchor + 2;
  assert.equal(p.currentTime, 6);
  await p.setWarp(50);
  assert.equal(p.currentTime, 6);
  audio.currentTime = p.anchor + 2;
  assert.equal(p.currentTime, 7);
  p.destroy();
});

test("speed is kept between 25 and 300 percent", async () => {
  const { player: p } = player(FOUR_BARS);
  for (const [asked, used] of [[10, 25], [1000, 300], ["", 100], ["80", 80]]) {
    await p.setWarp(asked);
    assert.equal(p.warp, used);
  }
});

test("notes are scheduled at their written times, stretched by the speed", async () => {
  const { player: p, audio } = player(FOUR_BARS);
  await p.setWarp(50);
  await p.playFrom(12);
  same(rounded(audio.started.filter((s) => s.offset === 0).map((s) => s.at - p.anchor)), [0, 2, 4, 6]);
  p.destroy();
});

test("a repeated passage starts again when it reaches the end mark", async () => {
  const { player: p, audio } = player(FOUR_BARS);
  p.setMarks({ start: 4, end: 8 });
  await p.playFrom(4);
  audio.currentTime = p.anchor + 3.9; p.tick();
  assert.equal(rounded([p.currentTime])[0], 7.9);
  audio.currentTime = p.anchor + 4; p.tick();
  assert.equal(p.currentTime, 4);
  p.destroy();
});

test("the highlight finds what is sounding at any position", () => {
  const { player: p } = player(FOUR_BARS);
  const pitches = (seconds) => p.events[p.eventAt(seconds)].performedVoices.flatMap((voice) => voice.pitches);
  same(pitches(0), [60]);
  same(pitches(5.2), [69]);
  assert.equal(p.events[p.eventAt(16)].type, "end");
});

/* ---- Stops --------------------------------------------------------------- */

const pitchesFor = (stops, abc = HEAD + "C4|]") =>
  FullPlayback.sequence(score(abc), stops).notes.map((note) => note.pitch).sort((a, b) => a - b);

test("each stop sounds at its own pitch", () => {
  same(pitchesFor(["principal8"]), [60]);
  same(pitchesFor(["bourdon16"]), [48]);
  same(pitchesFor(["octave4"]), [72]);
  same(pitchesFor(["superoctave2"]), [84]);
  same(pitchesFor(["bourdon16", "principal8", "octave4", "superoctave2"]), [48, 60, 72, 84]);
});

test("no stops, or an unknown one, falls back to the Principal", () => {
  same(pitchesFor([]), [60]);
  same(pitchesFor(["nonesuch"]), [60]);
});

test("ranks outside the samples' range are left out", () => {
  const high = HEAD + "c''4|]"; // C7, MIDI 96
  same(pitchesFor(["principal8", "octave4", "superoctave2"], high), [96, 108]);
});

test("adding stops makes each one quieter, so the mix doesn't clip", () => {
  const track = [{ cmd: "note", pitch: 60, volume: 100, start: 0, duration: 1 }];
  const volumes = (stops) => REGISTRATION.expandForStops({ tracks: [track] }, stops).tracks
    .map((events) => events.find((event) => event.cmd === "note").volume);
  same(volumes(["principal8"]), [100]);
  // Gains 0.55 + 1 + 0.7 + 0.45 = 2.7, so each is divided by its square root, 1.643.
  same(volumes(["bourdon16", "principal8", "octave4", "superoctave2"]), [33, 61, 43, 27]);
});

test("the suggested registration follows the composer's school and the kind of piece", () => {
  const suggested = (nationality, born, genre) =>
    REGISTRATION.defaultStopsFor({ genre }, { nationality, born }).stopIds;
  const plenum = ["bourdon16", "principal8", "octave4", "superoctave2"];
  same(suggested("German", "1685", "Toccata and Fugue"), plenum);
  same(suggested("German", "1685", "Chorale prelude"), ["principal8", "octave4"]);
  same(suggested("French", "1672", "Hymn verset"), ["bourdon8"]);
  same(suggested("French", "1844", "Toccata"), ["principal8", "octave4", "trumpet8"]);
  same(suggested("German", "1809", "Sonata"), ["bourdon16", "principal8", "bourdon8"]);
  same(suggested("Italian", "1583", "Toccata"), plenum);
});

/* ---- Manuals and pedals -------------------------------------------------- */

test("the console reads its manuals and pedal from the score's staff grouping", () => {
  const layout = (spec) => {
    const { manualStaves, pedalStaves } = CONSOLE.parseScoreLayout(`X:1\n%%score ${spec}\nK:C\n`);
    return [manualStaves, pedalStaves];
  };
  same(layout("{ 1 | 2 } 3"), [2, 1]);
  same(layout("{ ( 1 2 ) | ( 3 4 ) } 5"), [2, 1]);
  same(layout("{ 1 | 2 | 3 }"), [2, 1]);
  same(layout("{ ( 1 2 ) | 3 }"), [2, 0]);
  same(layout("1 2"), [2, 0]);
  assert.equal(CONSOLE.parseScoreLayout("X:1\nK:C\n").staves, 0);
});

test("a piece can override its console, but not claim more staves than it has", () => {
  const abc = "X:1\n%%score { 1 | 2 }\nK:C\n";
  const layout = (console) => {
    const { manualStaves, pedalStaves } = CONSOLE.layoutFor({ console }, abc);
    return [manualStaves, pedalStaves];
  };
  same(layout({ manualStaves: 1, pedalStaves: 1 }), [1, 1]);
  same(layout({ manualStaves: 2, pedalStaves: 1 }), [2, 0]);
});

/* ---- The repertoire ------------------------------------------------------ */

const scores = window.ORGAN_PIECES.flatMap((piece) =>
  ["abc", "abcFull"].filter((field) => piece[field]).map((field) => ({ piece, abc: piece[field], name: `${piece.id} ${field}` })));

test("every piece has its own id, a known composer and an opening", () => {
  const ids = window.ORGAN_PIECES.map((piece) => piece.id);
  same(ids.filter((id, i) => ids.indexOf(id) !== i), []);
  window.ORGAN_PIECES.forEach((piece) => {
    assert.ok(window.ORGAN_COMPOSERS[piece.composerId], `${piece.id}: no composer "${piece.composerId}"`);
    assert.ok(piece.abc, `${piece.id}: no opening bars`);
  });
});

test("every score loads, sounds and has the same number of bars in each voice", (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  scores.forEach(({ piece, abc, name }) => {
    const { notes, duration } = FullPlayback.sequence(score(abc, piece), ["principal8"]);
    assert.ok(notes.length > 0 && duration > 0, `${name}: nothing to play`);
    assert.equal(warned.mock.callCount(), 0, `${name}: voices have different bar counts`);
  });
});

/* ---- Known faults: remove `todo` when each is fixed ---------------------- */

test("voices stay together after a tuplet with one note", { todo: "issue #7" }, () => {
  same(starts(HEAD + "(3:2:1C3 D2|E4|]"), [0, 2, 4]);
});

test("voices stay together after a tuplet with uneven notes", { todo: "issue #7" }, () => {
  same(starts(HEAD + "(3C3D2E|F4|]"), [0, 2, 3.333, 4]);
});

test("a voice with triplets still follows another voice's tempo change", { todo: "issue #7" }, () => {
  const triplets = "(3C/C/C/ (3C/C/C/ (3C/C/C/ (3C/C/C/|";
  const abc = voices(triplets + triplets + "C4|C4|]", "E4|E4|[Q:1/4=30]E4|E4|]");
  // The slower tempo starts at 8 seconds, so both last bars start at 16.
  same(starts(abc).filter((seconds) => seconds >= 8), [8, 16, 8, 16]);
});

test("abcjs can read every note and tempo in the scores", { todo: "issue #8" }, () => {
  const unread = scores.filter(({ abc }) =>
    (window.ABCJS.parseOnly(abc)[0].warnings || []).some((warning) => /Unknown character ignored|Unknown character '!'/.test(warning)));
  same(unread.map(({ name }) => name), []);
});
