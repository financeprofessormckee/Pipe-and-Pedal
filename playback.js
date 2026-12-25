"use strict";

// Opt-in performance timing, separate from the engraved ABC. Times in the
// profile are whole-note positions in the reviewed, repeat-expanded score.
window.Playback = (function () {
  const EPS = 1e-6;
  const REALIZED = new Set(["pralltriller", "trill", "trill(", "trill)", "arpeggio"]);
  const TEMPOS = [
    [0, 60], [3, 120], [21.5, 120], [30, 96],
    [126.53125, 72], [129, 42], [132.53125, 120],
    [135.75, 60], [140, 48],
  ];

  function scoreNotes(tune) {
    const result = [];
    (tune.lines || []).forEach((line) => (line.staff || []).forEach((staff, si) =>
      (staff.voices || []).forEach((voice, vi) => voice.forEach((el) => {
        if (el.el_type === "note") result.push({ el, staff: si, voice: vi, key: si + ":" + vi });
      }))));
    return result;
  }

  function plainAudio(tune, notes, options) {
    // abcjs realizes a short flourish for T. Remove only the ornaments this
    // profile replaces, and restore every decoration even if sequencing fails.
    const saved = notes.filter((n) => n.el.decoration).map((n) => [n.el, n.el.decoration]);
    const voices = new Map();
    notes.forEach((n) => {
      if (!voices.has(n.key)) voices.set(n.key, []);
      voices.get(n.key).push(n.el);
    });
    const savedPitches = [];
    const originalPitches = new Map(notes.map((n) => [n.el, n.el.pitches]));
    try {
      saved.forEach(([el, decoration]) => { el.decoration = decoration.filter((d) => !REALIZED.has(d)); });
      voices.forEach((voice) => voice.forEach((el, i) => {
        if (!el.pitches) return;
        savedPitches.push([el, el.pitches]);
        // ABC's chord-wide '-' can contain a pitch that does not continue in
        // the next note (m.22 E/G -> E). abcjs leaves that pitch's tie open,
        // then swallows the unrelated G trill at m.87. Sequence only ties
        // whose other endpoint is the adjacent note in the same voice.
        const previous = voice[i - 1], next = voice[i + 1];
        const previousPitches = originalPitches.get(previous);
        el.pitches = el.pitches.map((pitch) => {
          const copy = { ...pitch };
          if (copy.startTie && !(next && next.pitches || []).some((p) => p.pitch === pitch.pitch && p.endTie)) delete copy.startTie;
          if (copy.endTie && !(previousPitches || []).some((p) => p.pitch === pitch.pitch && p.startTie)) delete copy.endTie;
          return copy;
        });
      }));
      return tune.setUpAudio(options);
    } finally {
      saved.forEach(([el, decoration]) => { el.decoration = decoration; });
      savedPitches.forEach(([el, pitches]) => { el.pitches = pitches; });
    }
  }

  // Remove unmatched pitch ties before engraving as well as sequencing. Work
  // on the parsed tune, leaving the reviewed ABC/source bytes untouched.
  function normalizeTies(tune, piece) {
    if (!tune || piece.playbackProfile !== "bwv565") return;
    const voices = new Map();
    scoreNotes(tune).forEach(({ el, key }) => {
      if (!voices.has(key)) voices.set(key, []);
      voices.get(key).push(el);
    });
    voices.forEach((voice) => {
      const originals = voice.map((el) => el.pitches || []);
      voice.forEach((el, i) => {
        if (!el.pitches) return;
        el.pitches = originals[i].map((pitch) => {
          const copy = { ...pitch };
          if (copy.startTie && !(originals[i + 1] || []).some((p) => p.pitch === pitch.pitch && p.endTie)) delete copy.startTie;
          if (copy.endTie && !(originals[i - 1] || []).some((p) => p.pitch === pitch.pitch && p.startTie)) delete copy.endTie;
          return copy;
        });
      });
    });
  }

  function timeline(notes, length) {
    const tempos = TEMPOS.filter(([at]) => at < length);
    function metered(at) {
      let seconds = 0;
      for (let i = 0; i < tempos.length; i++) {
        const [start, qpm] = tempos[i];
        const end = Math.min(at, tempos[i + 1] ? tempos[i + 1][0] : at);
        if (end > start) seconds += (end - start) * 240 / qpm;
      }
      return seconds;
    }
    const holdsByEnd = new Map();
    notes.forEach(({ el }) => {
      if (!(el.decoration || []).includes("fermata")) return;
      const start = el.currentTrackWholeNotes;
      const end = start + el.duration;
      const extra = Math.max(0.5, Math.min(2, 2 * (metered(end) - metered(start))));
      const key = Math.round(end * 1e6);
      // A fermata shared by several voices is one global hold.
      const previous = holdsByEnd.get(key);
      if (!previous || extra > previous.extra) holdsByEnd.set(key, { end, extra });
    });
    const holds = Array.from(holdsByEnd.values()).sort((a, b) => a.end - b.end);
    function seconds(at) {
      return metered(at) + holds.reduce((sum, h) => sum + (h.end <= at + EPS ? h.extra : 0), 0);
    }
    return { seconds, holds, tempos, duration: seconds(length) };
  }

  function buildPerformance(raw, notes) {
    if (![4, 143].includes(raw.totalDuration)) throw new Error("BWV 565 playback profile expects 4 or 143 reviewed bars");
    const expectedWords = [[0, "Adagio"], [3, "Prestissimo"],
      [21.5, "Prestissimo"], [126.53125, "Recitativo"], [129, "Adagissimo"],
      [132.53125, "Presto"], [135.75, "Adagio Vivave"], [140, "Molto Adagio"]];
    expectedWords.filter(([at]) => at < raw.totalDuration).forEach(([at, word]) => {
      if (!notes.some(({ el }) => Math.abs(el.currentTrackWholeNotes - at) < EPS &&
        (el.chord || []).some((c) => c.name === word))) {
        throw new Error("BWV 565 playback profile no longer matches the score's " + word + " marking");
      }
    });
    const clock = timeline(notes, raw.totalDuration);
    const byChar = new Map(notes.map((n) => [n.el.startChar, n]));
    const spans = [];
    const openTrills = new Map();
    const rolls = new Map();
    notes.forEach((owner) => {
      const { el, key } = owner;
      const ds = el.decoration || [], at = el.currentTrackWholeNotes;
      if (ds.includes("trill(")) openTrills.set(key, { start: at, owner });
      else if (ds.includes("trill")) spans.push({ start: at, end: at + el.duration, owner });
      if (ds.includes("trill)") && openTrills.has(key)) {
        spans.push({ ...openTrills.get(key), end: at + el.duration });
        openTrills.delete(key);
      }
      if (ds.includes("arpeggio")) {
        const pitches = (el.midiPitches || []).map((n) => n.pitch);
        const group = rolls.get(at) || [];
        group.push(...pitches);
        rolls.set(at, group);
      }
    });
    if (openTrills.size) throw new Error("BWV 565 has an unclosed trill span");
    rolls.forEach((pitches, at) => rolls.set(at, Array.from(new Set(pitches)).sort((a, b) => a - b)));

    // All realized neighbors here are unaltered diatonic steps in D minor:
    // opening A -> B-flat, standalone F -> G, and the two G -> A trills.
    function neighbor(pitch) {
      const steps = { 9: 1, 5: 2, 7: 2 };
      if (!steps[pitch % 12]) throw new Error("Unexpected BWV 565 ornament pitch: " + pitch);
      return pitch + steps[pitch % 12];
    }
    const performed = [];
    const tracks = raw.tracks.map((track, ti) => {
      const output = [];
      function emit(note, start, end, pitch, owner) {
        if (end - start < EPS) return;
        const event = { ...note, pitch, start: start / 4, duration: (end - start) / 4,
          gap: 0, startChar: owner.el.startChar, endChar: owner.el.endChar };
        output.push(event);
        performed.push({ start, end, pitch, owner, track: ti });
      }
      track.forEach((note) => {
        if (note.cmd !== "note") { output.push({ ...note }); return; }
        const owner = byChar.get(note.startChar);
        if (!owner) throw new Error("BWV 565 audio note has no score reference");
        const scoreEnd = note.start + note.duration;
        // Preserve abcjs's source articulation (notably m.34 staccato), and
        // make release callbacks describe the audible duration as well.
        const start = clock.seconds(note.start), end = clock.seconds(scoreEnd - (note.gap || 0));
        const ds = owner.el.decoration || [];
        const roll = ds.includes("arpeggio") && rolls.get(note.start);
        if (roll) {
          emit(note, start + roll.indexOf(note.pitch) * 0.16, end, note.pitch, owner);
        } else if (ds.includes("pralltriller")) {
          emit(note, start, start + 0.08, note.pitch, owner);
          emit(note, start + 0.08, start + 0.16, neighbor(note.pitch), owner);
          emit(note, start + 0.16, end, note.pitch, owner);
        } else {
          const trill = spans.find((s) => s.owner.key === owner.key &&
            s.start >= note.start - EPS && s.end <= scoreEnd + EPS);
          if (!trill) { emit(note, start, end, note.pitch, owner); return; }
          const trillStart = clock.seconds(trill.start), trillEnd = clock.seconds(trill.end);
          emit(note, start, trillStart, note.pitch, owner);
          let index = 0;
          for (let at = trillStart; at < trillEnd - EPS; at += 0.08) {
            emit(note, at, Math.min(at + 0.08, trillEnd),
              index++ % 2 === 0 ? neighbor(note.pitch) : note.pitch, trill.owner);
          }
          emit(note, trillEnd, end, note.pitch, owner);
        }
      });
      return output.sort((a, b) => (a.cmd === "note" ? a.start : -1) - (b.cmd === "note" ? b.start : -1));
    });
    return { clock, performed, byChar, audio: { ...raw, tempo: 60, tracks, totalDuration: clock.duration / 4 } };
  }

  function performedTiming(performance, baseline, qpm, extraMeasures) {
    const { clock, performed, byChar } = performance;
    const scale = 60 / (qpm || 60);
    const offset = (extraMeasures || 0) * 4 * scale;
    const moments = new Map(), geometry = new Map();
    const keyFor = (seconds) => Math.round(seconds * 1e6);
    function moment(seconds) {
      const key = keyFor(seconds);
      if (!moments.has(key)) moments.set(key, { seconds, starts: [], ends: [], source: null });
      return moments.get(key);
    }
    baseline.filter((ev) => ev.type !== "end").forEach((ev) => {
      const owner = byChar.get(ev.startCharArray && ev.startCharArray[0]);
      const at = owner ? owner.el.currentTrackWholeNotes : ev.milliseconds / 4000;
      moment(clock.seconds(at)).source = ev;
      (ev.startCharArray || []).forEach((sc, i) => geometry.set(sc,
        { ...ev, elements: ev.elements[i] ? [ev.elements[i]] : [] }));
    });
    performed.forEach((n) => { moment(n.start).starts.push(n); moment(n.end).ends.push(n); });
    const active = new Set(), result = [];
    let lastGeometry = baseline[0] || {};
    Array.from(moments.values()).sort((a, b) => a.seconds - b.seconds).forEach((m) => {
      m.ends.forEach((n) => active.delete(n));
      m.starts.forEach((n) => active.add(n));
      if (m.source) lastGeometry = m.source;
      const owners = Array.from(new Set(Array.from(active, (n) => n.owner)));
      const voices = new Map();
      active.forEach((n) => {
        if (!voices.has(n.owner.key)) voices.set(n.owner.key,
          { key: n.owner.key, staff: n.owner.staff, pitches: [] });
        voices.get(n.owner.key).pitches.push(n.pitch);
      });
      const elements = owners.flatMap((n) => (geometry.get(n.el.startChar) || {}).elements || []);
      result.push({ ...lastGeometry, type: "event", milliseconds: (m.seconds * scale + offset) * 1000,
        measureStart: !!(m.source && m.source.measureStart),
        elements: elements.length ? elements : (m.source ? m.source.elements : []),
        startCharArray: owners.map((n) => n.el.startChar),
        endCharArray: owners.map((n) => n.el.endChar),
        performedVoices: Array.from(voices.values()),
      });
    });
    result.push({ type: "end", milliseconds: (clock.duration * scale + offset) * 1000 });
    return result;
  }

  // abcjs mistimes three kinds of tuplet when it builds the audio: one holding
  // a single note stretches every note after it, one with uneven notes ends
  // with the wrong length, and rounding can leave a voice a hair off the beat,
  // where it misses tempo changes. Give it each note's sounding length instead
  // of the tuplet, on a grid that adds up exactly, then restore the score.
  function exactTuplets(tune) {
    const GRID = 1 << 20;
    const sequence = tune.setUpAudio;
    tune.setUpAudio = function (options) {
      const saved = [], voices = new Map();
      try {
        scoreNotes(tune).forEach(({ el, key }) => {
          if (el.rest && el.rest.type === "spacer") return;
          const voice = voices.get(key) || { at: 0, scale: 1 };
          voices.set(key, voice);
          const { startTriplet, endTriplet, duration } = el;
          if (startTriplet) voice.scale = el.tripletMultiplier;
          const end = voice.at + duration * voice.scale;
          if (voice.scale !== 1) {
            saved.push([el, { startTriplet, endTriplet, duration }]);
            el.duration = (Math.round(end * GRID) - Math.round(voice.at * GRID)) / GRID;
            delete el.startTriplet;
            delete el.endTriplet;
          }
          voice.at = end;
          if (endTriplet) voice.scale = 1;
        });
        return sequence.call(this, options);
      } finally {
        saved.forEach(([el, values]) => Object.entries(values).forEach(([name, value]) => {
          if (value !== undefined) el[name] = value;
        }));
      }
    };
    return tune;
  }

  function prepare(tune, piece) {
    if (!tune) return tune;
    if (piece.playbackProfile !== "bwv565") return exactTuplets(tune);
    if (tune.playbackProfile === "bwv565") return tune;
    const notes = scoreNotes(tune);
    let performance = buildPerformance(plainAudio(tune, notes, {}), notes);
    const adapted = Object.assign(Object.create(Object.getPrototypeOf(tune)), tune);
    adapted.playbackProfile = "bwv565";
    adapted.setUpAudio = function (options) {
      // Re-sequence from the original every time; registration and repeated
      // plays never feed already-performed events back into the transformation.
      performance = buildPerformance(plainAudio(tune, notes, options || {}), notes);
      return performance.audio;
    };
    adapted.setTiming = function (qpm, extraMeasures) {
      const baseline = tune.setTiming(60, 0);
      this.noteTimings = performedTiming(performance, baseline, qpm, extraMeasures);
      this.totalTime = this.noteTimings[this.noteTimings.length - 1].milliseconds / 1000;
      this.totalBeats = this.totalTime * (qpm || 60) / 60;
      return this.noteTimings;
    };
    adapted.noteStartSeconds = (el) => performance.clock.seconds(
      Math.min(...[].concat(el.currentTrackWholeNotes)));
    return adapted;
  }

  // Sequencing annotates every printed note, including tied continuations and
  // each repeat occurrence. Highlight snapshots instead describe held sounds,
  // so they cannot tell us where an individual printed note starts.
  function noteStarts(tune) {
    const audio = tune.setUpAudio({});
    const meter = tune.getMeterFraction();
    const unit = tune.millisecondsPerMeasure(audio.tempo) / 1000 / (meter.num / meter.den);
    const attacks = new Map();
    audio.tracks.forEach((track) => track.forEach((n) => {
      if (n.cmd !== "note") return;
      const seconds = n.start * unit;
      attacks.set(n.startChar, Math.min(attacks.get(n.startChar) ?? Infinity, seconds));
    }));
    return scoreNotes(tune).filter(({ el }) => el.pitches && el.pitches.length)
      .map(({ el }) => {
        // Not currentTrackMilliseconds: abcjs works that out from the beat of the meter in
        // force, so it is wrong throughout 6/4 and after a change such as 4/4 to 3/2.
        const printed = tune.noteStartSeconds ? tune.noteStartSeconds(el)
          : Math.min(...[].concat(el.currentTrackWholeNotes)) * unit;
        // Grace notes belong to their main note's group; start the ornament too.
        const seconds = el.gracenotes && !tune.noteStartSeconds
          ? Math.min(printed, attacks.get(el.startChar) ?? printed) : printed;
        return { el, seconds };
      }).filter(({ seconds }) => Number.isFinite(seconds));
  }
  return { prepare, normalizeTies, noteStarts };
})();
