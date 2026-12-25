"use strict";

// Full-score sequencing is cheap; a minutes-long stereo mix is not. Keep the
// reviewed abcjs sequence/timing, but synthesize/cache individual notes only
// within a rolling eight-second window. Native sources share one audio clock.
window.FullPlayback = (function () {
  const LOOKAHEAD = 8, RELEASE = 0.2, CACHE_LIMIT = 32 * 1024 * 1024;
  const CUT = 0.02; // fade over the last 20 ms of a repeated passage, so the cut doesn't click
  const sampleFallbacks = new Map(); // some FluidR3 organ MP3s are entirely silent

  function secondsPerWhole(tune, audio) {
    const meter = tune.getMeterFraction();
    return tune.millisecondsPerMeasure(audio.tempo) / 1000 / (meter.num / meter.den);
  }

  function sequence(tune, stops) {
    const audio = window.REGISTRATION.makeAudioTune(tune, stops).setUpAudio({});
    const unit = secondsPerWhole(tune, audio);
    const notes = [];
    audio.tracks.forEach((track) => {
      let instrument = 0;
      track.forEach((n) => {
        if (n.cmd === "program") instrument = n.instrument;
        if (n.cmd !== "note" || n.duration <= 0) return;
        const gap = Math.min(n.gap || 0, n.duration * 2 / 3);
        notes.push({ ...n, instrument: n.instrument === undefined ? instrument : n.instrument,
          start: Math.round(n.start * 1e6) / 1e6 * unit,
          length: (Math.round((n.start + n.duration - gap) * 1e6) / 1e6 - Math.round(n.start * 1e6) / 1e6) * unit });
      });
    });
    notes.sort((a, b) => a.start - b.start);
    return { notes, duration: audio.totalDuration * unit, tempo: audio.tempo };
  }

  // What to light at each moment, in both playback modes. abcjs's own callbacks won't do:
  // they let go of a tied note where its second half is printed, and they run on the drawn
  // score's clock, which can drift from the audio. So take every time from the audio
  // events. Those don't say which printed note a trill, mordent or grace note belongs to,
  // so follow each voice: what it is sounding belongs to the last printed note it reached.
  // Each event is a complete snapshot, so seeking and held keys work without replaying
  // the previous history. Registration does not change key pitches.
  function timing(tune, tempo) {
    const base = tune.setTiming(tempo, 0);
    if (tune.playbackProfile === "bwv565") return base;
    const raw = tune.setUpAudio({}), unit = secondsPerWhole(tune, raw);
    const drawn = new Map(), moments = new Map(), voices = [];
    base.forEach((e) => (e.startCharArray || []).forEach((sc, i) =>
      drawn.set(sc, { ...e, elements: [e.elements[i] || []] })));
    function at(seconds) {
      const key = Math.round(seconds * 1e6);
      if (!moments.has(key)) moments.set(key, { seconds, printed: [], starts: [], ends: [] });
      return moments.get(key);
    }
    (tune.lines || []).forEach((line, li) => {
      let track = 0; // abcjs makes one audio track per voice, in this order
      (line.staff || []).forEach((staff, si) => (staff.voices || []).forEach((music, vi) => {
        const voice = voices[track] = voices[track] || { key: si + ":" + vi, staff: si, el: null, sounding: new Set() };
        track++;
        music.forEach((el) => {
          if (el.el_type !== "note" || el.currentTrackWholeNotes === undefined) return;
          // A repeated bar carries one position for each time through.
          [].concat(el.currentTrackWholeNotes).forEach((whole) => at(whole * unit).printed.push({ voice, el, line: li }));
        });
      }));
    });
    raw.tracks.forEach((track, ti) => track.forEach((n) => {
      if (n.cmd !== "note" || n.duration <= 0 || !voices[ti]) return;
      // Slurred notes run a hair into the next one (a negative gap); let go as it starts.
      const gap = Math.max(0, Math.min(n.gap || 0, n.duration * 2 / 3));
      const start = at(n.start * unit), end = at((n.start + n.duration - gap) * unit);
      if (start === end) return;
      const note = { voice: voices[ti], pitch: n.pitch };
      start.starts.push(note); end.ends.push(note);
    }));
    let last = {}, line = 0;
    const result = [...moments.values()].sort((a, b) => a.seconds - b.seconds).map((m) => {
      m.ends.forEach((note) => note.voice.sounding.delete(note));
      m.starts.forEach((note) => note.voice.sounding.add(note));
      m.printed.forEach((p) => {
        if (p.el.pitches) p.voice.el = p.el;
        if (p.voice === voices[0]) line = p.line; // the page follows the top voice
      });
      const first = m.printed[0], lit = voices.filter((voice) => voice.el && voice.sounding.size);
      if (first) last = drawn.get(first.el.startChar) || {};
      return { ...last, type: "event", line, milliseconds: m.seconds * 1000,
        measureStart: !!(first && last.measureStart),
        startCharArray: lit.map(({ el }) => el.startChar), endCharArray: lit.map(({ el }) => el.endChar),
        // In a silence, show the rests.
        elements: (lit.length ? lit : m.printed).flatMap(({ el }) => (drawn.get(el.startChar) || {}).elements || []),
        performedVoices: lit.map(({ key, staff, sounding }) => ({ key, staff, pitches: Array.from(sounding, (note) => note.pitch) })) };
    });
    result.push({ type: "end", milliseconds: raw.totalDuration * unit * 1000 });
    return result;
  }

  // "Hear it" runs on abcjs's timer. Give it the events above in place of its own.
  function follow(tune, events, eventCallback) {
    const target = Object.assign(Object.create(tune), { noteTimings: events, setTiming: () => events });
    return new window.ABCJS.TimingCallbacks(target, { eventCallback });
  }

  // Where each bar begins, in seconds on the audio clock. abcjs's own measureStart
  // flags are unusable for this: after a tie or rest they land mid-bar. One voice
  // can also run off the others' bar lines, so keep a line only if at least half
  // of the voices in play there agree on it.
  function barLines(tune) {
    const unit = secondsPerWhole(tune, tune.setUpAudio({}));
    const voices = new Map(), lines = [0];
    // Tuplets leave voices a fraction of a millisecond apart: count those as one line.
    function lineAt(at) {
      const known = lines.find((line) => Math.abs(line - at) < 0.005);
      if (known === undefined) lines.push(at);
      return known === undefined ? at : known;
    }
    (tune.lines || []).forEach((line) => (line.staff || []).forEach((staff, si) =>
      (staff.voices || []).forEach((voice, vi) => {
        const key = si + ":" + vi;
        if (!voices.has(key)) voices.set(key, { opening: true, starts: new Set() });
        const track = voices.get(key);
        voice.forEach((el) => {
          if (el.el_type === "bar") track.opening = true;
          else if (el.el_type === "note" && el.duration && track.opening && el.currentTrackWholeNotes !== undefined) {
            track.opening = false;
            // A repeated bar carries one position for each time through.
            (tune.noteStartSeconds ? [tune.noteStartSeconds(el)] : [].concat(el.currentTrackWholeNotes).map((at) => at * unit))
              .forEach((at) => track.starts.add(lineAt(at)));
          }
        });
      })));
    const tracks = [...voices.values()].filter((v) => v.starts.size)
      .map(({ starts }) => ({ starts, first: Math.min(...starts), last: Math.max(...starts) }));
    return lines.filter((at) => {
      const playing = tracks.filter((v) => v.first <= at && v.last >= at);
      return at === 0 || playing.filter((v) => v.starts.has(at)).length * 2 >= playing.length;
    }).sort((a, b) => a - b);
  }

  function hasSignal(buffer) {
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const samples = buffer.getChannelData(c);
      for (let i = 0; i < samples.length; i += 32) if (Math.abs(samples[i]) > 1e-6) return true;
    }
    return false;
  }

  // FluidR3 MP3s have finite duration and abcjs does not loop them. Only repair
  // an organ sustain whose sound actually dies before its scheduled release.
  // Preserve the attack, loop a steady interior section with crossfaded seams,
  // then apply the same 200 ms release. Other instruments remain untouched.
  function sustainOrgan(buffer, seconds, instrument, forceLoop = false) {
    if (instrument !== 19 || seconds < 0.6) return buffer;
    const rate = buffer.sampleRate, data = buffer.getChannelData(0), step = Math.max(1, Math.floor(rate * 0.02));
    const energies = [];
    for (let i = 0; i < Math.min(data.length, seconds * rate); i += step) {
      let sum = 0;
      for (let j = i; j < Math.min(i + step, data.length); j++) sum += data[j] * data[j];
      energies.push(Math.sqrt(sum / step));
    }
    const peak = energies.reduce((maximum, value) => Math.max(maximum, value), 0);
    if (!peak) return buffer;
    let last = energies.length - 1;
    while (last > 0 && energies[last] < peak * 0.02) last--;
    const audibleEnd = (last + 1) * step / rate;
    if ((!forceLoop && audibleEnd >= seconds - 0.1) || audibleEnd < 0.3) return buffer;
    const loopEnd = Math.floor(audibleEnd * 0.65 * rate);
    const loopStart = Math.floor(audibleEnd * 0.35 * rate);
    const cross = Math.min(Math.floor(rate * 0.02), Math.floor((loopEnd - loopStart) / 4));
    const period = loopEnd - loopStart - cross;
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const channel = buffer.getChannelData(c), original = channel.slice(loopStart, loopEnd);
      for (let i = loopEnd - cross; i < channel.length; i++) {
        const phase = (i - (loopEnd - cross)) % period;
        let sample = original[phase];
        if (phase < cross) {
          const mix = phase / cross;
          sample = original[period + phase] * (1 - mix) + original[phase] * mix;
        }
        const time = i / rate;
        channel[i] = sample * (time <= seconds ? 1 : Math.max(0, 1 - (time - seconds) / RELEASE));
      }
    }
    buffer.organSustainRepaired = true;
    buffer.sustainLoopStart = (loopEnd - cross) / rate;
    buffer.sustainLoopEnd = (loopEnd - cross + period) / rate;
    return buffer;
  }

  async function renderNote(context, soundFontUrl, note, warp, onRepair) {
    const requestedLength = note.length * 100 / warp;
    // A pedal point can span minutes. Render at most eight seconds and loop its
    // steady section in the source, rather than allocating a full-length note.
    const length = onRepair ? requestedLength : Math.min(LOOKAHEAD, requestedLength);
    const sampleKey = soundFontUrl + ":" + note.instrument + ":" + note.pitch;
    const pitches = [sampleFallbacks.get(sampleKey) || note.pitch];
    if (note.instrument === 19) for (let octaves = 1; octaves <= 3; octaves++) {
      const pitch = note.pitch + (note.pitch >= 84 ? -12 : 12) * octaves;
      if (pitch >= 21 && pitch <= 108 && !pitches.includes(pitch)) pitches.push(pitch);
    }
    let buffer, status, sampledPitch;
    for (const pitch of pitches) {
      const synth = new window.ABCJS.synth.CreateSynth();
      status = await synth.init({ audioContext: context, millisecondsPerMeasure: 4000,
        sequence: { tempo: 60, totalDuration: length / 4, tracks: [[
          { cmd: "program", instrument: note.instrument, channel: 0 },
          { ...note, pitch, cents: (note.cents || 0) + (note.pitch - pitch) * 100,
            cmd: "note", start: 0, duration: length / 4, gap: 0 },
        ]] }, options: { soundFontUrl } });
      if (status.error && status.error.length) throw new Error("An instrument sample could not be loaded. Reload after checking your connection.");
      await synth.prime(); buffer = synth.getAudioBuffer();
      if (buffer && hasSignal(buffer)) { sampledPitch = pitch; break; }
    }
    if (sampledPitch === undefined) {
      const error = new Error("An instrument sample is unavailable or silent. Reload and try again.");
      error.sample = { pitch: note.pitch, instrument: note.instrument, seconds: length, status };
      throw error;
    }
    const fallback = sampledPitch !== note.pitch;
    if (fallback) { sampleFallbacks.set(sampleKey, sampledPitch); buffer.organSampleFallback = sampledPitch; }
    const original = onRepair && note.instrument === 19 && (length >= 0.6 || fallback)
      ? Array.from({ length: buffer.numberOfChannels }, (_, c) => fallback ? new Float32Array(buffer.length) : buffer.getChannelData(c).slice()) : null;
    sustainOrgan(buffer, length, note.instrument, requestedLength > length);
    if (original && (buffer.organSustainRepaired || fallback)) onRepair(buffer, original);
    return buffer;
  }

  // Opening bars retain abcjs's mixed-buffer path. Add only the difference for
  // genuinely expired organ samples; ordinary note attacks and mixing stay intact.
  async function repairMix(mix, tune, stops, context, soundFontUrl, valid) {
    const notes = sequence(tune, stops).notes.filter((n) => n.instrument === 19 && (n.length >= 0.6 || n.pitch >= 96 || n.pitch < 36));
    const groups = new Map();
    notes.forEach((n) => {
      const key = [n.pitch, n.volume, n.cents || 0, n.length].join(":");
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(n);
    });
    const jobs = [...groups.values()]; let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
      while (index < jobs.length && valid()) {
        const group = jobs[index++];
        await renderNote(context, soundFontUrl, group[0], 100, (buffer, original) => {
          if (!valid()) return;
          for (let c = 0; c < mix.numberOfChannels; c++) {
            const target = mix.getChannelData(c), repaired = buffer.getChannelData(c);
            group.forEach((n) => {
              const start = Math.floor(n.start * mix.sampleRate);
              for (let i = 0; i < repaired.length && start + i < target.length; i++) target[start + i] += repaired[i] - original[c][i];
            });
          }
        });
      }
    }));
  }

  class Player {
    constructor(tune, stops, context, soundFontUrl, callbacks = {}) {
      this.context = context; this.soundFontUrl = soundFontUrl; this.callbacks = callbacks;
      this.warp = 100; this.position = 0; this.running = false; this.loading = false; this.destroyed = false;
      this.generation = 0; this.sources = new Set(); this.scheduled = new Set(); this.cache = new Map();
      this.preparedUntil = 0; this.preparing = null; this.lastEvent = -1;
      this.marks = { start: null, end: null }; // repeat marks, in score seconds (independent of speed)
      this.notice = ""; // the last repeat message, for the transport to announce
      this.stats = { rendered: 0, peakBytes: 0, bytes: 0, firstReadyMs: 0 };
      this.setScore(tune, stops);
    }
    setScore(tune, stops) {
      const seq = sequence(tune, stops);
      this.notes = seq.notes; this.duration = seq.duration;
      this.events = timing(tune, seq.tempo);
      this.barLines = [...barLines(tune).filter((at) => at < this.duration - 1e-3), this.duration];
      this.lastEvent = -1;
    }
    // Both marks set means the passage repeats; there is no separate switch.
    get repeating() { return this.marks.start !== null && this.marks.end !== null; }
    get limit() { return this.repeating ? this.marks.end : this.duration; }
    outsidePassage(position) { return this.repeating && (position < this.marks.start || position >= this.marks.end); }
    // The seek bar has 1000 steps, so a drag to a bar line can land half a step to
    // either side of it. Count that as being on the line.
    get snapSlack() { return this.duration / 2000 + 1e-4; }
    markStart() {
      const position = this.currentTime + this.snapSlack;
      const start = this.barLines.filter((at) => at <= position && at < this.duration).at(-1) || 0;
      const dropped = this.marks.end !== null && this.marks.end <= start;
      this.setMarks({ start, end: dropped ? null : this.marks.end },
        dropped ? "Repeat start set. The old end was before it, so set a new end." :
          this.marks.end === null ? "Repeat start set. Now set the end." : "Repeat start set.");
    }
    markEnd() {
      const position = this.currentTime - this.snapSlack;
      const end = this.barLines.find((at) => at >= position);
      if (this.marks.start === null) { this.notice = "Set the start of the passage first."; this.notify(); return; }
      if (end <= this.marks.start) { this.notice = "The end must come after the start."; this.notify(); return; }
      this.setMarks({ start: this.marks.start, end }, "This passage will repeat.");
    }
    clearMarks() { this.setMarks({ start: null, end: null }, "Repeat cleared."); }
    setMarks({ start, end }, notice = "") {
      this.marks = { start, end }; this.notice = notice;
      if ((this.running || this.loading) && this.outsidePassage(this.currentTime)) { this.restart(); return; }
      this.scheduleCut(); this.notify();
    }
    // Everything sounding goes through one gain per run, so one fade cuts held
    // notes (and any already scheduled past the mark) and is easy to take back.
    scheduleCut() {
      if (!this.running) return;
      const gain = this.output.gain, now = this.context.currentTime;
      gain.cancelScheduledValues(0); gain.setValueAtTime(1, now);
      if (!this.repeating) return;
      const end = this.anchor + (this.marks.end - this.position) * 100 / this.warp;
      gain.setValueAtTime(1, Math.max(now, end - CUT));
      gain.linearRampToValueAtTime(0, Math.max(now, end));
    }
    enterPassage(position) {
      if (!this.outsidePassage(position)) return position;
      this.notice = "Started from the repeated passage. Clear the repeat to play elsewhere.";
      return this.marks.start;
    }
    // Go round again. Stay quiet when the opening is ready, so the button label and
    // the live status don't change on every pass.
    restart() {
      const start = this.marks.start;
      const quiet = this.windowNotes(start, Math.min(this.limit, start + LOOKAHEAD * this.warp / 100))
        .every((n) => (this.cache.get(this.key(n)) || {}).buffer);
      return this.playFrom(start, quiet);
    }
    get currentTime() {
      return Math.min(this.duration, this.running ? this.position + Math.max(0, this.context.currentTime - this.anchor) * this.warp / 100 : this.position);
    }
    key(n) { return [n.instrument, n.pitch, n.volume, n.cents || 0, n.length, this.warp].join(":"); }
    windowNotes(position, end) { return this.notes.filter((n) => n.start < end && n.start + n.length + RELEASE * this.warp / 100 > position); }
    notify(status = "") { if (!this.destroyed && this.callbacks.onState) this.callbacks.onState(this, status); }
    async prepare(position, token) {
      const end = Math.min(this.limit, position + LOOKAHEAD * this.warp / 100);
      const needed = this.windowNotes(position, end);
      const jobs = [...new Map(needed.map((n) => [this.key(n), n])).entries()];
      let index = 0;
      // Bound concurrent offline renderers. Cancelled generations launch no more work.
      await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
        while (index < jobs.length && token === this.generation && !this.destroyed) {
          const [key, note] = jobs[index++];
          if (!this.cache.has(key)) {
            const entry = { buffer: null };
            entry.promise = renderNote(this.context, this.soundFontUrl, note, this.warp).then((buffer) => {
              if (token !== this.generation || this.destroyed) {
                if (this.cache.get(key) === entry) this.cache.delete(key);
                return null;
              }
              entry.buffer = buffer;
              this.stats.rendered++;
              this.stats.bytes += buffer.length * buffer.numberOfChannels * 4;
              this.stats.peakBytes = Math.max(this.stats.peakBytes, this.stats.bytes);
              return buffer;
            }).catch((error) => { if (this.cache.get(key) === entry) this.cache.delete(key); throw error; });
            this.cache.set(key, entry);
          }
          await this.cache.get(key).promise;
        }
      }));
      if (token === this.generation && !this.destroyed) this.preparedUntil = Math.max(this.preparedUntil, end);
    }
    prune(position) {
      const ahead = LOOKAHEAD * this.warp / 100, wanted = this.windowNotes(position, position + ahead);
      // Hold on to the opening of a repeated passage so each pass starts at once.
      const opening = this.repeating ? this.windowNotes(this.marks.start, Math.min(this.marks.end, this.marks.start + ahead)) : [];
      const keep = new Set([...wanted, ...opening].map((n) => this.key(n)));
      this.cache.forEach((entry, key) => {
        if (entry.buffer && !keep.has(key)) {
          this.stats.bytes -= entry.buffer.length * entry.buffer.numberOfChannels * 4;
          this.cache.delete(key);
        }
      });
      // Active/scheduled buffers are retained by sources; limit only reusable extras.
      if (this.stats.bytes > CACHE_LIMIT) this.cache.forEach((entry, key) => {
        if (this.stats.bytes > CACHE_LIMIT && entry.buffer && ![...opening, ...this.windowNotes(position, position + 2 * this.warp / 100)].some((n) => this.key(n) === key)) {
          this.stats.bytes -= entry.buffer.length * entry.buffer.numberOfChannels * 4; this.cache.delete(key);
        }
      });
    }
    schedule() {
      const position = this.currentTime, speed = this.warp / 100;
      this.notes.forEach((n, i) => {
        if (this.scheduled.has(i) || n.start >= Math.min(this.preparedUntil, this.limit) || n.start + n.length + RELEASE * speed <= position) return;
        const entry = this.cache.get(this.key(n));
        if (!entry || !entry.buffer) return;
        const source = this.context.createBufferSource(); source.buffer = entry.buffer;
        const at = this.anchor + (n.start - this.position) / speed;
        const now = this.context.currentTime;
        let offset = Math.max(0, now - at);
        if (n.instrument === 19 && n.length / speed > LOOKAHEAD && entry.buffer.sustainLoopEnd) {
          source.loop = true;
          source.loopStart = entry.buffer.sustainLoopStart; source.loopEnd = entry.buffer.sustainLoopEnd;
          if (offset >= source.loopEnd) offset = source.loopStart + (offset - source.loopStart) % (source.loopEnd - source.loopStart);
          const gain = this.context.createGain(); gain.connect(this.output); source.connect(gain);
          const end = at + n.length / speed;
          gain.gain.setValueAtTime(Math.max(0, Math.min(1, (end + RELEASE - now) / RELEASE)), Math.max(now, end));
          gain.gain.linearRampToValueAtTime(0, Math.max(now, end + RELEASE));
          source.releaseGain = gain;
          source.releaseAt = Math.max(now, end + RELEASE);
        } else {
          if (offset >= entry.buffer.duration) { this.scheduled.add(i); return; }
          source.connect(this.output);
        }
        source.onended = () => { this.sources.delete(source); source.disconnect(); if (source.releaseGain) source.releaseGain.disconnect(); };
        this.sources.add(source); this.scheduled.add(i);
        source.start(Math.max(now, at), offset);
        if (source.releaseAt !== undefined) source.stop(source.releaseAt);
      });
    }
    eventAt(position) {
      let low = 0, high = this.events.length;
      while (low < high) { const mid = (low + high) >> 1; if (this.events[mid].milliseconds <= position * 1000 + 0.001) low = mid + 1; else high = mid; }
      return low - 1;
    }
    highlight(position) {
      const index = this.eventAt(position);
      if (index === this.lastEvent) return;
      this.lastEvent = index;
      if (this.callbacks.onEvent) this.callbacks.onEvent(index < 0 || this.events[index].type === "end" ? null : this.events[index]);
    }
    fail(error) {
      this.lastError = error;
      this.pause(); this.notify("Couldn't play: " + error.message);
    }
    async play(quiet = false) {
      if (this.destroyed || this.running) return;
      const token = ++this.generation, began = performance.now();
      if (this.position >= this.duration) this.position = 0;
      if (this.outsidePassage(this.position)) this.position = this.marks.start;
      this.preparedUntil = this.position; this.lastEvent = -1;
      this.loading = true; if (!quiet) this.notify("Loading sound…");
      try {
        await this.context.resume();
        // Let abandoned renderers settle before using shared cache entries.
        if (this.preparing) await this.preparing.catch(() => {});
        if (token !== this.generation || this.destroyed) return;
        this.prune(this.position);
        this.preparing = this.prepare(this.position, token);
        await this.preparing;
        if (token !== this.generation || this.destroyed) return;
        this.preparing = null;
        this.stats.firstReadyMs = performance.now() - began;
        this.anchor = this.context.currentTime + 0.03; this.running = true; this.loading = false;
        this.output = this.context.createGain(); this.output.connect(this.context.destination);
        this.scheduleCut();
        this.schedule(); this.highlight(this.position); this.notify();
        this.interval = setInterval(() => this.tick(), 40);
      } catch (error) { if (token === this.generation && !this.destroyed) this.fail(error); }
    }
    tick() {
      if (!this.running) return;
      const position = this.currentTime;
      // Before highlighting, or the bar after the passage would flash.
      if (this.repeating && position >= this.marks.end) { this.restart(); return; }
      this.highlight(position); this.notify();
      if (position >= this.duration) {
        if (this.context.currentTime < this.anchor + (this.duration - this.position) * 100 / this.warp + RELEASE) return;
        this.pause(); this.position = this.duration; this.notify();
        if (this.callbacks.onFinished) this.callbacks.onFinished();
        return;
      }
      if (!this.preparing && this.preparedUntil - position < 4 * this.warp / 100 && this.preparedUntil < this.limit) {
        const token = this.generation;
        this.prune(position);
        const work = this.prepare(position, token);
        this.preparing = work;
        work.then(() => {
          if (token === this.generation && this.running) { this.preparing = null; this.schedule(); }
        }).catch((error) => { if (token === this.generation && !this.destroyed) this.fail(error); });
      }
      if (position >= this.preparedUntil - 0.05 && this.preparedUntil < this.limit) {
        this.pause(); this.play(); // stop the clock while a slow connection buffers
      }
    }
    pause(quiet = false) {
      this.position = this.currentTime; this.running = false; this.loading = false; ++this.generation;
      clearInterval(this.interval);
      this.sources.forEach((source) => { try { source.stop(); source.disconnect(); if (source.releaseGain) source.releaseGain.disconnect(); } catch (_) {} });
      this.sources.clear(); this.scheduled.clear();
      if (this.output) { this.output.disconnect(); this.output = null; }
      if (!quiet) this.notify();
    }
    async seek(fraction) {
      const playing = this.running || this.loading;
      this.pause(); this.position = this.enterPassage(Math.max(0, Math.min(this.duration, fraction * this.duration)));
      this.preparedUntil = this.position; this.lastEvent = -1;
      this.highlight(this.position); this.prune(this.position); this.notify();
      if (playing) await this.play();
    }
    async playFrom(seconds, quiet = false) {
      if (this.destroyed || !Number.isFinite(seconds)) return;
      // No await between cancellation and the new play generation: a later
      // click must supersede this request even while samples are preparing.
      this.pause(quiet);
      this.position = this.enterPassage(Math.max(0, Math.min(this.duration, seconds)));
      this.preparedUntil = this.position; this.lastEvent = -1;
      this.highlight(this.position); this.prune(this.position); if (!quiet) this.notify();
      await this.play(quiet);
    }
    async setWarp(warp) {
      const playing = this.running || this.loading;
      this.pause(); this.warp = Math.max(25, Math.min(300, Number(warp) || 100));
      this.cache.clear(); this.stats.bytes = 0; this.preparedUntil = this.position;
      this.notify(); if (playing) await this.play();
    }
    // Responsive re-engraving changes DOM/source references, not audio position.
    rebind(tune, stops) { this.setScore(tune, stops); this.highlight(this.currentTime); }
    destroy() { this.pause(); this.destroyed = true; this.cache.clear(); this.stats.bytes = 0; }
  }

  function mount(container, player) {
    container.innerHTML = `<div class="full-transport">
      <button type="button" class="ghost full-play">▶ Play</button>
      <input class="full-seek" type="range" min="0" max="1000" value="0" aria-label="Playback position">
      <span class="full-clock"></span>
      <label>Speed <input class="full-speed" type="number" min="25" max="300" step="5" value="100" aria-label="Playback speed percent">%</label>
      <span class="full-status" role="status" aria-live="polite"></span>
    </div>
    <div class="full-repeat" role="group" aria-label="Repeat a passage">
      <button type="button" class="ghost full-mark-start">Set start</button>
      <button type="button" class="ghost full-mark-end">Set end</button>
      <button type="button" class="ghost full-mark-clear" disabled>Clear repeat</button>
      <span class="full-marks"></span>
      <span class="full-notice" role="status" aria-live="polite"></span>
    </div>`;
    const play = container.querySelector(".full-play"), seek = container.querySelector(".full-seek");
    const speed = container.querySelector(".full-speed"), status = container.querySelector(".full-status");
    const clock = container.querySelector(".full-clock");
    const markStart = container.querySelector(".full-mark-start"), markEnd = container.querySelector(".full-mark-end");
    const markClear = container.querySelector(".full-mark-clear");
    const marks = container.querySelector(".full-marks"), notice = container.querySelector(".full-notice");
    const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
    function format(seconds) { const s = Math.floor(seconds); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }
    player.callbacks.onState = (p, message) => {
      play.textContent = p.loading ? "■ Cancel" : p.running ? "❚❚ Pause" : "▶ Play";
      play.setAttribute("aria-label", p.loading ? "Cancel loading" : p.running ? "Pause whole piece" : "Play whole piece");
      if (document.activeElement !== seek) seek.value = Math.round(p.currentTime / p.duration * 1000) || 0;
      seek.setAttribute("aria-valuetext", format(p.currentTime * 100 / p.warp) + " of " + format(p.duration * 100 / p.warp));
      clock.textContent = format(p.currentTime * 100 / p.warp) + " / " + format(p.duration * 100 / p.warp);
      speed.value = p.warp; status.textContent = message;
      const { start, end } = p.marks, at = (seconds) => seconds === null ? "not set" : format(seconds * 100 / p.warp);
      setText(marks, start === null && end === null ? "Repeat a passage: no marks set" : "Start " + at(start) + ", end " + at(end));
      markClear.disabled = start === null && end === null;
      setText(notice, p.notice);
    };
    play.addEventListener("click", () => player.running || player.loading ? player.pause() : player.play());
    seek.addEventListener("change", () => {
      player.seek(Number(seek.value) / 1000);
      seek.value = Math.round(player.position / player.duration * 1000) || 0; // a repeat may have moved it
    });
    markStart.addEventListener("click", () => player.markStart());
    markEnd.addEventListener("click", () => player.markEnd());
    markClear.addEventListener("click", () => { player.clearMarks(); markStart.focus(); }); // it disables itself
    speed.addEventListener("change", () => player.setWarp(speed.value));
    player.notify();
  }
  return { Player, mount, sequence, timing, follow, barLines, hasSignal, sustainOrgan, renderNote, repairMix };
})();
