"use strict";

/* ==========================================================================
 * Pipe & Pedal — an organ explorer.
 *
 * Shows one randomly chosen public-domain organ piece: its opening bars
 * (rendered + played by abcjs), a metadata/info block, Wikipedia links, and a
 * "more by this composer" list you can click through. Notes highlight in sync
 * with playback via abcjs's native TimingCallbacks.
 * ========================================================================== */

/* ---- Data ---------------------------------------------------------------- */

const PIECES = Array.isArray(window.ORGAN_PIECES) ? window.ORGAN_PIECES : [];
const COMPOSERS = window.ORGAN_COMPOSERS || {};

// pieces grouped by composerId → enables "more by this composer"
const BY_COMPOSER = PIECES.reduce((map, p) => {
  (map[p.composerId] = map[p.composerId] || []).push(p);
  return map;
}, {});

// movements grouped by workId, in score order → enables "movements of this work".
// Only entries carrying a workId take part: a single-movement piece has none, and
// a work whose other movements have not been imported yet has only one, so the
// chip row below stays hidden in both cases.
const BY_WORK = PIECES.reduce((map, p) => {
  if (p.workId) (map[p.workId] = map[p.workId] || []).push(p);
  return map;
}, {});
Object.values(BY_WORK).forEach((ms) => ms.sort((a, b) => a.movement - b.movement));

const byId = (id) => PIECES.find((p) => p.id === id) || null;
const composerOf = (piece) => COMPOSERS[piece.composerId] || null;

// unique genres present, alphabetical — powers the Browse form filter
const GENRES = Array.from(new Set(PIECES.map((p) => p.genre).filter(Boolean))).sort();

/* ---- Elements ------------------------------------------------------------ */

const scoreEl = document.getElementById("score");
const consoleEl = document.getElementById("console-view");
const titleEl = document.getElementById("piece-title");
const bylineEl = document.getElementById("piece-byline");
const metaEl = document.getElementById("piece-meta");
const factEl = document.getElementById("fact");
const linksEl = document.getElementById("links");
const moreByEl = document.getElementById("more-by");
const moreByNameEl = document.getElementById("more-by-name");
const moreByChipsEl = document.getElementById("more-by-chips");
const movementsEl = document.getElementById("movements");
const movementsWorkEl = document.getElementById("movements-work");
const movementsChipsEl = document.getElementById("movements-chips");
const sourceEl = document.getElementById("source-note");
const scoreCreditEl = document.getElementById("score-credit");
const nextBtn = document.getElementById("next-btn");
const backBtn = document.getElementById("back-btn");
const playBtn = document.getElementById("play-btn");
const playNote = document.getElementById("play-note");
const modeToggle = document.getElementById("mode-toggle");
const audioControlEl = document.getElementById("audio-control");
const stopsBtn = document.getElementById("stops-btn");
const stopsPanel = document.getElementById("stops-panel");
const stopsHintEl = document.getElementById("stops-hint");
const stopsResetBtn = document.getElementById("stops-reset");
const stopsRowEls = {
  flue: stopsPanel.querySelector('.stops-row[data-family="flue"]'),
  reed: stopsPanel.querySelector('.stops-row[data-family="reed"]'),
  string: stopsPanel.querySelector('.stops-row[data-family="string"]'),
};

const chantHeadEl = document.querySelector(".chant-head");
const scoreCardEl = document.querySelector(".score-card");
const infoEl = document.getElementById("info");
const actionsEl = document.querySelector(".actions");
const browseBtn = document.getElementById("browse-btn");
const browseEl = document.getElementById("browse");
const browseSearchEl = document.getElementById("browse-search");
const browseComposerEl = document.getElementById("browse-composer");
const browseGenreEl = document.getElementById("browse-genre");
const browseListEl = document.getElementById("browse-list");
const browseCountEl = document.getElementById("browse-count");
const browseCloseBtn = document.getElementById("browse-close-btn");

/* ---- Round state --------------------------------------------------------- */

let current = null;      // the piece on screen
let visualObj = null;    // abcjs render result, reused for playback + timing
let synth = null;        // active CreateSynth instance, if any (incipit mode)
let synthControl = null; // rolling full-piece player, if any
let audioCtx = null;     // shared AudioContext, created on first play
let timer = null;        // abcjs TimingCallbacks, drives the note highlight
let mode = "incipit";    // "incipit" (opening bars) | "full" (whole piece, if abcFull)
let followLine = -1;     // score system the whole-piece view last scrolled to
let renderedWidth = 620;
let playGeneration = 0;  // obsolete incipit preparations must never start
const backStack = [];    // ids the user has visited (powers ← Back)

let activeStops = [];    // stop ids currently drawn
let suggestedStops = []; // the style-based default for the current piece
let stopsDirty = false;  // has the user deviated from the suggestion?
let stopsDebounce = null;

// Full General MIDI soundfont — includes the church organ (program 19). abcjs's
// built-in default soundfont is piano-only, so the organ voicing needs this one.
const SOUND_FONT_URL = "https://paulrosen.github.io/midi-js-soundfonts/FluidR3_GM/";

/* ---- Wikipedia helper ---------------------------------------------------- */

// Curated URL when present, otherwise a Wikipedia search link (never a dead end).
function wikiLink(url, query) {
  return url || `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(query)}`;
}
function anchor(href, text) {
  const a = document.createElement("a");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = text;
  return a;
}

/* ---- Notation render (abcjs) --------------------------------------------- */

// Playback tempo. Few scores carry a numeric Q:, so abcjs would fall back to 180
// beats a minute for most of them. piece.qpm (quarter notes a minute) is set on
// the rendered tune AFTER engraving, so the printed score is unchanged; abcjs
// converts it to the meter's beat for the synth, the note highlight and the
// transport's warp control. REGISTRATION.makeAudioTune shares this metaText.
const { alignSystems, applyDefaultTempo } = window.ScoreLayout;

function renderScore(piece) {
  if (mode === "incipit") { stopPlayback(); playNote.textContent = ""; }
  scoreEl.innerHTML = "";
  followLine = -1;
  // Full-piece mode uses abcFull (whole score) when present; otherwise the incipit.
  const full = mode === "full" && piece.abcFull;
  const staffWidth = window.innerWidth >= 900 ? Math.max(620, scoreEl.clientWidth - 30) : 620;
  renderedWidth = staffWidth;
  const source = alignSystems(full ? piece.abcFull : piece.abc, staffWidth);
  // The whole score is many systems tall, so let it scroll inside the card.
  scoreEl.classList.toggle("score--scroll", !!full);
  // Inject a church-organ MIDI voicing (GM program 19) for playback, after the
  // K: line. The directive doesn't render visually — it only changes the sound.
  // It's a fallback baseline: REGISTRATION.makeAudioTune() overrides the actual
  // instrument/pitch per stop at play time, but if that wrapper ever throws,
  // playback still degrades to this single organ voicing rather than silence.
  const abc = source.replace(/(K:[^\n]*\n)/, "$1%%MIDI program 19\n");
  // Engrave at desktop panel width; retain the established mobile viewBox scale.
  const rendered = window.ABCJS.renderAbc(scoreEl, abc, {
    staffwidth: staffWidth,
    afterParsing: (tune) => window.Playback.normalizeTies(tune, piece),
    add_classes: true,   // notes get classes so TimingCallbacks can highlight them
    selectTypes: false,  // playback owns highlighting; suppress abcjs's red selection
    paddingtop: 6,
    paddingbottom: 6,
  });
  visualObj = rendered && rendered[0] ? rendered[0] : null;
  applyDefaultTempo(visualObj, piece);
  visualObj = window.Playback.prepare(visualObj, piece);
  if (visualObj) window.Playback.noteStarts(visualObj).forEach(({ el, seconds }) => {
    (el.abselem && el.abselem.elemset || []).forEach((group) => {
      if (!group || !group.classList || !group.classList.contains("abcjs-note")) return;
      group.classList.add("score-clickable");
      group.dataset.playSeconds = seconds;
      group.dataset.startChar = el.startChar;
    });
  });

  // abcjs emits a fixed-pixel width with no viewBox; convert to a fluid,
  // aspect-preserving SVG so it scales to the panel (and on tablets).
  const svg = scoreEl.querySelector("svg");
  if (svg) {
    const w = parseFloat(svg.getAttribute("width"));
    const h = parseFloat(svg.getAttribute("height"));
    if (w && h) {
      svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
      svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
      svg.setAttribute("width", "100%");
      svg.removeAttribute("height");
      // abcjs pins the container to a fixed height with overflow hidden; clear it
      // so the stylesheet sizes the card (and .score--scroll can scroll).
      scoreEl.style.height = "";
      scoreEl.style.overflow = "";
    }
    // Replace abcjs's generic "Sheet Music" label with one naming the piece.
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", `${full ? "Score of" : "Opening bars of"} ${piece.title}`);
  }
  // The whole score scrolls inside the card; make the scroller focusable so it
  // can be scrolled from the keyboard in every browser.
  if (full) {
    scoreEl.setAttribute("tabindex", "0");
    scoreEl.setAttribute("role", "region");
    scoreEl.setAttribute("aria-label", `Whole score of ${piece.title}, scrollable`);
  } else {
    scoreEl.removeAttribute("tabindex");
    scoreEl.removeAttribute("role");
    scoreEl.setAttribute("aria-label", "Opening bars of the current organ piece");
  }

  // The console reads the same `abc` we just rendered, so the %%score it parses
  // is exactly the one abcjs laid these staves out from.
  window.CONSOLE.render(consoleEl, piece, abc, visualObj);
}

/* ---- Info block ---------------------------------------------------------- */

function metaRow(label, value) {
  const li = document.createElement("li");
  li.innerHTML = `<span class="meta-label"></span><span class="meta-value"></span>`;
  li.querySelector(".meta-label").textContent = label;
  li.querySelector(".meta-value").textContent = value;
  return li;
}

function renderInfo(piece) {
  const c = composerOf(piece);

  titleEl.textContent = piece.title;
  bylineEl.textContent = c ? c.name : piece.composerId;

  // metadata rows (skip empties)
  metaEl.innerHTML = "";
  const rows = [
    ["Composer", c ? `${c.name}${c.born ? ` (${c.born}–${c.died})` : ""}` : piece.composerId],
    ["Catalogue", piece.catalog],
    ["Key", piece.key],
    ["Year", piece.year],
    ["Form", piece.genre],
  ];
  rows.forEach(([label, value]) => { if (value) metaEl.appendChild(metaRow(label, value)); });
  if (c && c.blurb) metaEl.appendChild(metaRow("Composer note", c.blurb));

  factEl.textContent = piece.fact || "";

  // Wikipedia links: piece + composer
  linksEl.innerHTML = "";
  linksEl.appendChild(document.createTextNode("📖 "));
  linksEl.appendChild(anchor(wikiLink(piece.wikipedia, `${piece.title} ${c ? c.name : ""}`), "This piece"));
  linksEl.appendChild(document.createTextNode("  ·  "));
  linksEl.appendChild(anchor(wikiLink(c && c.wikipedia, c ? c.name : piece.composerId), c ? c.name : "Composer"));

  // "Movements of this work" — a table of contents for a multi-movement work,
  // so the current movement is shown too, marked rather than omitted.
  const movements = BY_WORK[piece.workId] || [];
  if (movements.length > 1) {
    movementsWorkEl.textContent = piece.workTitle || "";
    movementsChipsEl.innerHTML = "";
    movements.forEach((p) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = p.id === piece.id ? "chip current" : "chip";
      chip.textContent = p.title;
      if (p.id === piece.id) {
        chip.setAttribute("aria-current", "true");
        chip.disabled = true;
      } else {
        chip.addEventListener("click", () => show(p, { pushHistory: true, focusTitle: true }));
      }
      movementsChipsEl.appendChild(chip);
    });
    movementsEl.hidden = false;
  } else {
    movementsEl.hidden = true;
  }

  // "More by this composer" — minus anything the movements row above already
  // offers, so a sibling movement is never listed twice on one card.
  const shown = new Set(movements.length > 1 ? movements.map((p) => p.id) : []);
  const siblings = (BY_COMPOSER[piece.composerId] || [])
    .filter((p) => p.id !== piece.id && !shown.has(p.id));
  if (siblings.length && c) {
    moreByNameEl.textContent = c.name;
    moreByChipsEl.innerHTML = "";
    siblings.forEach((p) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip";
      chip.textContent = p.title;
      chip.addEventListener("click", () => show(p, { pushHistory: true, focusTitle: true }));
      moreByChipsEl.appendChild(chip);
    });
    moreByEl.hidden = false;
  } else {
    moreByEl.hidden = true;
  }

  sourceEl.textContent = piece.source ? `Notation source: ${piece.source}` : "";
  scoreCreditEl.replaceChildren();
  if (piece.scoreCredit) {
    const credit = piece.scoreCredit;
    const sourceLink = document.createElement("a");
    sourceLink.href = credit.sourceUrl;
    sourceLink.textContent = credit.sourceLabel;
    const licenseLink = document.createElement("a");
    licenseLink.href = credit.licenseUrl;
    licenseLink.textContent = credit.licenseLabel;
    scoreCreditEl.append(
      document.createTextNode(`“${piece.title}” ${credit.attribution}. `),
      sourceLink,
      document.createTextNode(`. ${credit.conversion} Adapted ABC notation: `),
      licenseLink,
      document.createTextNode(".")
    );
    scoreCreditEl.hidden = false;
  } else {
    scoreCreditEl.hidden = true;
  }
}

/* ---- Registration (stops) -------------------------------------------------
 * abcjs's synth has no native drawbar model, so "stops" are approximated at
 * playback time: REGISTRATION.makeAudioTune() wraps visualObj so its audio
 * track list is expanded into one cloned, pitch-shifted, re-timbred track per
 * active stop rank. Notation rendering and note-highlight timing are
 * untouched — they keep using the original visualObj. See registration.js.
 * ---------------------------------------------------------------------- */

function buildStopsUI() {
  (window.ORGAN_STOPS || []).forEach((stop) => {
    const row = stopsRowEls[stop.family];
    if (!row) return;
    const input = document.createElement("input");
    input.type = "checkbox";
    input.id = `stop-${stop.id}`;
    input.className = "stop-chip-input";
    input.dataset.stopId = stop.id;
    const label = document.createElement("label");
    label.className = "stop-chip";
    label.htmlFor = input.id;
    label.textContent = stop.name;
    label.title = stop.blurb;
    row.appendChild(input);
    row.appendChild(label);
    input.addEventListener("change", onStopsChanged);
  });
}

function applySuggestedStops(piece) {
  clearTimeout(stopsDebounce);
  const { stopIds, label } = window.REGISTRATION.defaultStopsFor(piece, composerOf(piece));
  suggestedStops = stopIds;
  activeStops = stopIds.slice();
  stopsDirty = false;
  syncStopCheckboxes();
  stopsHintEl.textContent = `Suggested: ${label} — change any stop below.`;
  stopsResetBtn.disabled = true;
  stopsPanel.hidden = true;
  stopsBtn.setAttribute("aria-expanded", "false");
}

function syncStopCheckboxes() {
  stopsPanel.querySelectorAll(".stop-chip-input").forEach((input) => {
    input.checked = activeStops.includes(input.dataset.stopId);
  });
  window.CONSOLE.setStops(activeStops);
}

// Both control surfaces and reset use this one state/audio update path.
function setRegistration(stopIds) {
  const selected = (window.ORGAN_STOPS || []).filter((stop) => stopIds.includes(stop.id)).map((stop) => stop.id);
  if (!selected.length) {
    syncStopCheckboxes();
    stopsHintEl.textContent = "At least one stop must be drawn.";
    playNote.textContent = "At least one stop must be drawn.";
    return;
  }
  activeStops = selected;
  if (playNote.textContent === "At least one stop must be drawn.") playNote.textContent = "";
  stopsDirty = JSON.stringify(activeStops.slice().sort()) !== JSON.stringify(suggestedStops.slice().sort());
  stopsResetBtn.disabled = !stopsDirty;
  syncStopCheckboxes();
  const label = window.REGISTRATION.defaultStopsFor(current, composerOf(current)).label;
  stopsHintEl.textContent = `Suggested: ${label} — change any stop below.`;
  clearTimeout(stopsDebounce);
  stopsDebounce = setTimeout(async () => {
    const wasIncipitPlaying = !!synth;
    const wasFullLoaded = mode === "full" && !!synthControl;
    if (mode === "full") {
      if (wasFullLoaded) {
        const position = synthControl.currentTime, playing = synthControl.running || synthControl.loading, warp = synthControl.warp;
        const marks = synthControl.marks;
        synthControl.destroy();
        await buildSynthControl();
        synthControl.position = Math.min(position, synthControl.duration);
        synthControl.setMarks(marks);
        await synthControl.setWarp(warp);
        if (playing) await synthControl.play();
      }
    } else {
      stopPlayback();
      if (wasIncipitPlaying) await play();
    }
  }, 250);
}

function onStopsChanged() {
  setRegistration(Array.from(stopsPanel.querySelectorAll(".stop-chip-input:checked"))
    .map((input) => input.dataset.stopId));
}

document.getElementById("console-view").addEventListener("organ-stop-toggle", (event) => {
  const id = event.detail.stopId;
  setRegistration(activeStops.includes(id) ? activeStops.filter((stop) => stop !== id) : activeStops.concat(id));
});

stopsBtn.addEventListener("click", () => {
  const open = stopsPanel.hidden;
  stopsPanel.hidden = !open;
  stopsBtn.setAttribute("aria-expanded", String(open));
});

stopsResetBtn.addEventListener("click", () => {
  setRegistration(suggestedStops);
});

/* ---- Show a piece -------------------------------------------------------- */

// focusTitle: the control that called show() is re-rendered or hidden by it (chips,
// Browse rows, the last ← Back), so move focus to the new title instead of <body>.
function show(piece, { pushHistory = false, replaceUrl = true, focusTitle = false } = {}) {
  if (!piece) return;
  clearTimeout(stopsDebounce);
  if (pushHistory && current) backStack.push(current.id);
  backBtn.hidden = backStack.length === 0;

  stopPlayback();
  if (synthControl) synthControl.destroy();
  current = piece;

  // Every piece opens on its incipit; tear down any full-piece audio widget first.
  mode = "incipit";
  synthControl = null;
  audioControlEl.hidden = true;
  audioControlEl.innerHTML = "";

  renderScore(piece);
  renderInfo(piece);
  applySuggestedStops(piece);

  // The "Whole piece" toggle only appears for pieces that have a full score.
  modeToggle.hidden = !piece.abcFull;
  modeToggle.setAttribute("aria-pressed", "false");
  modeToggle.textContent = "🎹 Whole piece";
  playBtn.hidden = false;
  playBtn.disabled = false;
  playNote.textContent = "";

  if (replaceUrl) {
    const url = `${location.pathname}?piece=${encodeURIComponent(piece.id)}`;
    backStack.length ? window.history.pushState({ id: piece.id }, "", url)
                     : window.history.replaceState({ id: piece.id }, "", url);
  }
  if (focusTitle) titleEl.focus();
}

function pickRandom() {
  if (!PIECES.length) return;
  let next = current;
  while (next === current && PIECES.length > 1) {
    next = PIECES[Math.floor(Math.random() * PIECES.length)];
  }
  show(next, { pushHistory: true });
}

function goBack() {
  const prevId = backStack.pop();
  backBtn.hidden = backStack.length === 0;
  const piece = byId(prevId);
  if (piece) show(piece, { pushHistory: false, focusTitle: backBtn.hidden });
}

/* ---- Browse / filter ------------------------------------------------------ */

function populateBrowseFilters() {
  const composerIds = Object.keys(COMPOSERS)
    .filter((id) => BY_COMPOSER[id] && BY_COMPOSER[id].length)
    .sort((a, b) => COMPOSERS[a].name.localeCompare(COMPOSERS[b].name));
  composerIds.forEach((id) => {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = COMPOSERS[id].name;
    browseComposerEl.appendChild(opt);
  });
  GENRES.forEach((genre) => {
    const opt = document.createElement("option");
    opt.value = genre;
    opt.textContent = genre;
    browseGenreEl.appendChild(opt);
  });
}

function renderBrowseList() {
  const query = browseSearchEl.value.trim().toLowerCase();
  const composerId = browseComposerEl.value;
  const genre = browseGenreEl.value;

  const results = PIECES.filter((p) => {
    if (composerId && p.composerId !== composerId) return false;
    if (genre && p.genre !== genre) return false;
    if (query) {
      const c = composerOf(p);
      const haystack = `${p.title} ${c ? c.name : p.composerId}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });

  browseCountEl.textContent = results.length === PIECES.length
    ? `${results.length} pieces`
    : `${results.length} of ${PIECES.length} pieces`;

  browseListEl.innerHTML = "";
  results.forEach((p) => {
    const c = composerOf(p);
    const li = document.createElement("li");
    const row = document.createElement("button");
    row.type = "button";
    row.className = "browse-row";
    row.innerHTML = `<span class="browse-row-title"></span><span class="browse-row-meta"></span>`;
    row.querySelector(".browse-row-title").textContent = p.title;
    row.querySelector(".browse-row-meta").textContent =
      [c ? c.name : p.composerId, p.genre].filter(Boolean).join(" · ");
    row.addEventListener("click", () => {
      closeBrowse({ returnFocus: false });
      show(p, { pushHistory: true, focusTitle: true });
    });
    li.appendChild(row);
    browseListEl.appendChild(li);
  });
}

function openBrowse() {
  stopsPanel.hidden = true;
  stopsBtn.setAttribute("aria-expanded", "false");
  chantHeadEl.hidden = true;
  scoreCardEl.hidden = true;
  infoEl.hidden = true;
  actionsEl.hidden = true;
  browseEl.hidden = false;
  renderBrowseList();
  browseSearchEl.focus();
}

function closeBrowse({ returnFocus = true } = {}) {
  browseEl.hidden = true;
  chantHeadEl.hidden = false;
  scoreCardEl.hidden = false;
  infoEl.hidden = false;
  actionsEl.hidden = false;
  if (returnFocus) browseBtn.focus();
}

/* ---- Playback + follow-along highlight ----------------------------------- */

function clearScoreHighlight() {
  scoreEl.querySelectorAll(".note-playing")
    .forEach((el) => el.classList.remove("note-playing"));
}

// Full reset — score and console both dark. For starting and stopping, not for
// stepping: the console holds per-voice state between events so a sustained
// pedal note stays lit, and wiping it every event would kill that.
function clearHighlight() {
  clearScoreHighlight();
  window.CONSOLE.clear();
  followLine = -1;
}

// Whole-piece view: when playback moves to a new system, scroll the card so that
// system sits at the top. Only on a system change, so the user can still scroll
// by hand between them; a repeat or a seek-bar jump scrolls back as it should.
function followSystem(ev) {
  if (mode !== "full" || !ev || ev.line === followLine) return;
  const parts = scoreEl.querySelectorAll(`.abcjs-staff.abcjs-l${ev.line}`);
  const first = (ev.elements && ev.elements[0] && ev.elements[0][0]) || null;
  const rects = parts.length ? Array.from(parts, (el) => el.getBoundingClientRect())
    : first ? [first.getBoundingClientRect()] : [];
  if (!rects.length) return;
  followLine = ev.line;
  const top = Math.min(...rects.map((r) => r.top))
    - scoreEl.getBoundingClientRect().top + scoreEl.scrollTop - 24;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  scoreEl.scrollTo({ top: Math.max(0, top), behavior: still ? "auto" : "smooth" });
}

// The one follow-along step, shared by both playback paths: light the notes on
// the score and the keys on the console. `ev` is null at the end of the tune.
function highlightEvent(ev) {
  clearScoreHighlight();
  window.CONSOLE.onEvent(ev);
  if (!ev) return;
  (ev.elements || []).forEach((set) =>
    (set || []).forEach((el) => el.classList && el.classList.add("note-playing")));
  followSystem(ev);
}

function stopPlayback() {
  ++playGeneration;
  playBtn.disabled = false;
  if (timer) { try { timer.stop(); } catch (_) {} timer = null; }
  if (synth) { try { synth.stop(); } catch (_) {} synth = null; }
  if (synthControl) { try { synthControl.pause(); } catch (_) {} }
  clearHighlight();
}

async function play(startSeconds = 0) {
  if (!visualObj) return;
  if (!window.ABCJS.synth.supportsAudio()) {
    playNote.textContent = "Audio isn't supported in this browser.";
    return;
  }
  stopPlayback();
  const generation = playGeneration;
  const tune = visualObj, stops = activeStops.slice();
  startSeconds = Math.max(0, Number(startSeconds) || 0);
  playBtn.disabled = true;
  playNote.textContent = "loading sound…";
  try {
    // Create/resume the audio context inside the click gesture (autoplay policy).
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") await audioCtx.resume();
    if (generation !== playGeneration) return;

    const audioTune = window.REGISTRATION.makeAudioTune(tune, stops);
    const prepared = new window.ABCJS.synth.CreateSynth();
    const status = await prepared.init({ audioContext: audioCtx, visualObj: audioTune, options: { soundFontUrl: SOUND_FONT_URL } });
    if (generation !== playGeneration) return;
    if (status.error && status.error.length) throw new Error("An instrument sample could not be loaded. Check your connection and try again.");
    await prepared.prime();
    if (generation !== playGeneration) return;
    if (!window.FullPlayback.hasSignal(prepared.getAudioBuffer())) throw new Error("The instrument sounds are unavailable or silent. Reload and try again.");
    await window.FullPlayback.repairMix(prepared.getAudioBuffer(), tune, stops, audioCtx, SOUND_FONT_URL,
      () => generation === playGeneration);
    if (generation !== playGeneration) return;
    synth = prepared;

    // Drive the note highlight off the same visualObj, started with the audio so
    // the two stay aligned. eventCallback fires per note; null fires at the end.
    timer = new window.ABCJS.TimingCallbacks(tune, {
      eventCallback: highlightEvent,   // null at end of tune clears both views
    });
    const events = window.FullPlayback.timing(tune, audioTune.setUpAudio({}).tempo);
    synth.seek(startSeconds, "seconds");
    synth.start();
    timer.start(startSeconds, "seconds");
    highlightEvent(events.filter((ev) => ev.milliseconds <= startSeconds * 1000 + 0.001).at(-1));
    const stopNames = activeStops
      .map((id) => (window.ORGAN_STOPS.find((s) => s.id === id) || {}).name)
      .filter(Boolean).join(" · ");
    playNote.textContent = `playing — ${stopNames || "Principal 8′"}`;
  } catch (err) {
    if (generation !== playGeneration) return;
    console.error("Playback failed:", err);
    const detail = err && (err.message || err.status) ? (err.message || err.status) : String(err);
    playNote.textContent = `Couldn't play: ${detail}`;
    stopPlayback();
  } finally {
    if (generation === playGeneration) playBtn.disabled = false;
  }
}

/* ---- Full-piece mode ----------------------------------------------------- */

// Switch between the opening-bars incipit and the whole-score view. Re-renders the
// score, then swaps "Hear it" for the rolling player's full-score transport.
async function setMode(next) {
  if (!current) return;
  clearTimeout(stopsDebounce);
  stopPlayback();
  if (synthControl) synthControl.destroy();
  mode = next === "full" && current.abcFull ? "full" : "incipit";
  const full = mode === "full";

  renderScore(current);

  modeToggle.setAttribute("aria-pressed", full ? "true" : "false");
  modeToggle.textContent = full ? "🎼 Opening bars" : "🎹 Whole piece";
  playBtn.hidden = full;
  playNote.textContent = "";
  audioControlEl.hidden = !full;
  audioControlEl.innerHTML = "";
  synthControl = null;

  if (full) await buildSynthControl();
}

async function buildSynthControl() {
  if (!visualObj) return;
  if (!window.ABCJS.synth.supportsAudio()) {
    audioControlEl.textContent = "Audio isn't supported in this browser.";
    return;
  }
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    synthControl = new window.FullPlayback.Player(visualObj, activeStops, audioCtx, SOUND_FONT_URL, {
      onEvent: highlightEvent,
      onFinished: clearHighlight,
    });
    window.FullPlayback.mount(audioControlEl, synthControl);
  } catch (err) {
    console.error("Full-piece audio failed:", err);
    const detail = err && (err.message || err.status) ? (err.message || err.status) : String(err);
    audioControlEl.textContent = `Couldn't load audio: ${detail}`;
  }
}

/* ---- Events -------------------------------------------------------------- */

playBtn.addEventListener("click", () => play());
scoreEl.addEventListener("click", (event) => {
  const group = event.target.closest(".score-clickable");
  if (!group || !scoreEl.contains(group)) return;
  const seconds = Number(group.dataset.playSeconds);
  if (mode === "full") { if (synthControl) synthControl.playFrom(seconds); }
  else play(seconds);
});
modeToggle.addEventListener("click", () => setMode(mode === "full" ? "incipit" : "full"));

// Rebind engraved DOM geometry while retaining the audio clock and scheduled
// sources. Opening playback is short: defer its redraw until it has stopped.
let resizeDebounce = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeDebounce);
  resizeDebounce = setTimeout(function redraw() {
    if (!current || scoreCardEl.hidden) return;
    const width = window.innerWidth >= 900 ? Math.max(620, scoreEl.clientWidth - 30) : 620;
    if (Math.abs(width - renderedWidth) < 2) return;
    if (synth && synth.isRunning) { resizeDebounce = setTimeout(redraw, 250); return; }
    const top = scoreEl.scrollTop;
    renderScore(current);
    if (synthControl) synthControl.rebind(visualObj, activeStops);
    else scoreEl.scrollTop = top;
  }, 180);
});
nextBtn.addEventListener("click", pickRandom);
backBtn.addEventListener("click", goBack);
browseBtn.addEventListener("click", openBrowse);
browseCloseBtn.addEventListener("click", () => closeBrowse());
browseSearchEl.addEventListener("input", renderBrowseList);
browseComposerEl.addEventListener("change", renderBrowseList);
browseGenreEl.addEventListener("change", renderBrowseList);

document.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
  if (e.key === "Escape" && !browseEl.hidden) { closeBrowse(); return; }
  if (e.key === "Escape" && !stopsPanel.hidden) {
    const focusWasInside = stopsPanel.contains(document.activeElement);
    stopsPanel.hidden = true;
    stopsBtn.setAttribute("aria-expanded", "false");
    if (focusWasInside) stopsBtn.focus();
    return;
  }
  if (typing) return;
  // Space belongs to a focused stop knob (or any other native button).
  if (e.key === " " && document.activeElement.closest("button, [role='button']")) return;
  // In full-piece mode the rolling transport owns playback (its own play/pause
  // button); Space only drives the lightweight incipit player.
  if (e.key === " ") { e.preventDefault(); if (mode !== "full") play(); }
  else if (e.key === "n" || e.key === "N") { pickRandom(); }
});

window.addEventListener("popstate", (e) => {
  const id = e.state && e.state.id;
  const piece = id ? byId(id) : null;
  if (piece) show(piece, { replaceUrl: false });
});

/* ---- Boot ---------------------------------------------------------------- */

populateBrowseFilters();
buildStopsUI();

if (PIECES.length === 0) {
  scoreEl.textContent = "Add pieces in data/pieces.js to explore.";
} else {
  const wanted = new URLSearchParams(location.search).get("piece");
  const start = (wanted && byId(wanted)) || PIECES[Math.floor(Math.random() * PIECES.length)];
  show(start, { pushHistory: false });
}
