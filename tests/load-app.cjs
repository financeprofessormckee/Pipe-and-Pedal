"use strict";

// Loads the app's own scripts into a fake browser window. There is no page,
// so nothing is drawn: scores are parsed and sequenced, but never engraved.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SCRIPTS = [
  "vendor/abcjs-basic-min.js", "data/composers.js", "data/pieces.js", "data/stops.js",
  "registration.js", "score-layout.js", "playback.js", "full-playback.js", "console.js",
];

// A clock the tests move by hand, with just enough Web Audio for the player.
class FakeAudioContext {
  constructor() { this.currentTime = 0; this.started = []; this.destination = {}; }
  async resume() {}
  createGain() {
    const gain = { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} };
    return { gain, connect() {}, disconnect() {} };
  }
  createBufferSource() {
    const context = this;
    return { connect() {}, disconnect() {}, stop() {}, start(at, offset) { context.started.push({ at, offset }); } };
  }
}

// Stands in for abcjs's synth, which would download instrument samples.
class FakeSynth {
  async init({ sequence }) { this.seconds = sequence.totalDuration * 4; return {}; }
  async prime() {}
  getAudioBuffer() {
    const samples = new Float32Array(64).fill(0.5);
    return { duration: this.seconds, length: 64, numberOfChannels: 1, sampleRate: 1000, getChannelData: () => samples };
  }
}

function loadApp() {
  const window = {};
  const context = vm.createContext({
    window, self: window, console, performance, setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval() {}, // the tests call the player's tick() themselves
  });
  SCRIPTS.forEach((file) => {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context, { filename: file });
  });
  const ABCJS = window.ABCJS = context.ABCJS || window.ABCJS;
  ABCJS.synth.CreateSynth = FakeSynth;

  // The same steps app.js takes to turn a piece's ABC into something playable.
  function score(abc, piece = {}) {
    const tune = ABCJS.parseOnly(window.ScoreLayout.alignSystems(abc))[0];
    window.ScoreLayout.applyDefaultTempo(tune, piece);
    window.Playback.normalizeTies(tune, piece);
    return window.Playback.prepare(tune, piece);
  }

  function player(abc) {
    const tune = score(abc);
    tune.setTiming = () => []; // needs an engraved page; the audio events don't
    const audio = new FakeAudioContext();
    return { audio, player: new window.FullPlayback.Player(tune, ["principal8"], audio, "") };
  }

  return { window, ABCJS, score, player };
}

module.exports = { loadApp };
