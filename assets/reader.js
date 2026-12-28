/*!
 * Generated Books — shared listening player.
 * Adds a bottom bar that reads the page aloud with the browser's Web Speech API,
 * with seeking, paragraph/section skipping, speed and voice choice, and a
 * remembered position (localStorage, per book path). No dependencies.
 */
(function () {
  "use strict";

  if (window.__gbReaderLoaded) return;
  window.__gbReaderLoaded = true;

  var synth = window.speechSynthesis;
  var supported = !!(synth && typeof window.SpeechSynthesisUtterance === "function");

  var UNIT_SELECTOR = "h1, h2, h3, h4, h5, h6, p, li, dt, dd, blockquote, figcaption, pre, td, th, summary";
  var BLOCK_INSIDE = "p, li, h1, h2, h3, h4, h5, h6, blockquote, ul, ol, table, div, section, pre";
  var SKIP_INSIDE = ".gb-reader, .gb-from-here, nav, [data-reader-skip], [hidden], script, style, noscript";
  var RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
  var WORDS_PER_MINUTE = 165; // rough average for speechSynthesis at rate 1

  // ---------------------------------------------------------------- units

  var units = []; // { el, text, chunks: [..], words, section }

  function cleanText(s) {
    return s.replace(/\s+/g, " ").trim();
  }

  function spokenText(s) {
    // Don't read out raw URLs (e.g. in a sources list).
    s = s.replace(/https?:\/\/\S+/g, "");
    s = s.replace(/\s+([.,;:])/g, "$1").replace(/:\s*\.?$/, ".");
    return cleanText(s);
  }

  function isHeading(el) {
    return /^H[1-6]$/.test(el.tagName);
  }

  function collectUnits() {
    var root = document.querySelector("main") || document.querySelector("article") || document.body;
    var nodes = root.querySelectorAll(UNIT_SELECTOR);
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.closest(SKIP_INSIDE)) continue;
      // Only leaf blocks: a blockquote/li/td that contains paragraphs is read via those paragraphs.
      if (!isHeading(el) && el.tagName !== "P" && el.querySelector(BLOCK_INSIDE)) continue;
      // A paragraph inside a list item is read as part of the list item only if... keep both? p inside li: read p.
      var text = spokenText(el.textContent || "");
      if (!text || !/[\p{L}\p{N}]/u.test(text)) continue;
      out.push({ el: el, text: text });
    }
    // Sections: nearest preceding h2 (or h1 before the first h2).
    var section = "";
    var h1 = document.querySelector("h1");
    var fallback = cleanText(h1 ? h1.textContent : document.title);
    for (var j = 0; j < out.length; j++) {
      var u = out[j];
      if (u.el.tagName === "H2" || (u.el.tagName === "H1" && !section)) section = cleanText(u.el.textContent);
      u.section = section || fallback;
      u.words = u.text.split(" ").length;
      u.index = j;
      u.el.setAttribute("data-gb-unit", String(j));
    }
    return out;
  }

  function maxChunkLength() {
    // Chrome cuts off utterances longer than ~15 s. Keep chunks short, and shorter still at slow speeds.
    var base = 220;
    return Math.max(90, Math.floor(base * Math.min(1, state.rate)));
  }

  function splitLong(sentence, max) {
    var pieces = [];
    var rest = sentence;
    while (rest.length > max) {
      var window_ = rest.slice(0, max);
      var cut = -1;
      var m;
      var re = /[,;:—–)]\s/g;
      while ((m = re.exec(window_))) cut = m.index + m[0].length;
      if (cut < max * 0.4) {
        cut = window_.lastIndexOf(" ");
        if (cut < max * 0.4) cut = max;
      }
      pieces.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) pieces.push(rest);
    return pieces;
  }

  function chunkText(text, max) {
    var sentences = [];
    if (typeof Intl !== "undefined" && Intl.Segmenter) {
      try {
        var seg = new Intl.Segmenter(document.documentElement.lang || "en", { granularity: "sentence" });
        var it = seg.segment(text);
        var r = it.next();
        while (!r.done) { sentences.push(r.value.segment.trim()); r = it.next(); }
      } catch (e) { sentences = []; }
    }
    if (!sentences.length) {
      sentences = text.match(/[^.!?]+(?:[.!?]+["'”’)]*|$)/g) || [text];
      sentences = sentences.map(function (s) { return s.trim(); });
    }
    var chunks = [];
    var cur = "";
    sentences.forEach(function (s) {
      if (!s) return;
      if (s.length > max) {
        if (cur) { chunks.push(cur); cur = ""; }
        splitLong(s, max).forEach(function (p) { chunks.push(p); });
        return;
      }
      if (!cur) cur = s;
      else if ((cur + " " + s).length <= max) cur += " " + s;
      else { chunks.push(cur); cur = s; }
    });
    if (cur) chunks.push(cur);
    return chunks.length ? chunks : [text];
  }

  function buildChunks() {
    var max = maxChunkLength();
    units.forEach(function (u) {
      var text = u.text;
      // Give headings a final stop so the voice pauses after them.
      if (isHeading(u.el) && !/[.!?:;]$/.test(text)) text += ".";
      u.chunks = chunkText(text, max);
    });
  }

  function fingerprint(text) {
    var h = 5381;
    var s = text.slice(0, 120);
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  // ---------------------------------------------------------------- state

  var state = {
    unit: 0,
    chunk: 0,
    playing: false,
    ended: false,
    rate: 1,
    voiceName: null,
    follow: true,
    hasSaved: false,
    started: false
  };

  var storageKey = (function () {
    var p = location.pathname.replace(/index\.html?$/, "");
    if (!/\/$/.test(p)) p += "/";
    return "gb-reader:" + p;
  })();

  function loadSaved() {
    try {
      var raw = localStorage.getItem(storageKey);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function save() {
    try {
      var u = units[state.unit];
      localStorage.setItem(storageKey, JSON.stringify({
        unit: state.unit,
        chunk: state.chunk,
        fp: u ? fingerprint(u.text) : null,
        rate: state.rate,
        voice: state.voiceName,
        follow: state.follow,
        ended: state.ended,
        t: Date.now()
      }));
    } catch (e) { /* storage unavailable (private mode etc.) */ }
  }

  function resolveSaved(saved) {
    if (!saved || typeof saved.unit !== "number") return null;
    var idx = Math.max(0, Math.min(units.length - 1, saved.unit | 0));
    if (saved.fp) {
      if (units[idx] && fingerprint(units[idx].text) === saved.fp) return { unit: idx, chunk: saved.chunk | 0 };
      // Content shifted: look for the same paragraph nearby, then anywhere.
      for (var d = 1; d < units.length; d++) {
        var a = idx - d, b = idx + d;
        if (a >= 0 && fingerprint(units[a].text) === saved.fp) return { unit: a, chunk: saved.chunk | 0 };
        if (b < units.length && fingerprint(units[b].text) === saved.fp) return { unit: b, chunk: saved.chunk | 0 };
      }
    }
    return { unit: idx, chunk: saved.chunk | 0 };
  }

  // ---------------------------------------------------------------- UI

  var ICON = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
    prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>',
    next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z"/></svg>',
    prevSection: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h2v14H4zm14 1v12L9 12zm-7 0v12L2.5 12z" transform="translate(1.5 0)"/></svg>',
    nextSection: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 5h2v14h-2zM6 6v12l9-6zm7 0v12l9-6z" transform="translate(-1.5 0)"/></svg>',
    follow: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm8.94 3A9 9 0 0 0 13 3.06V1h-2v2.06A9 9 0 0 0 3.06 11H1v2h2.06A9 9 0 0 0 11 20.94V23h2v-2.06A9 9 0 0 0 20.94 13H23v-2zM12 19a7 7 0 1 1 0-14 7 7 0 0 1 0 14z"/></svg>'
  };

  var bar, ui = {}, fromHere, fromHereUnit = -1;

  function el(tag, attrs, html) {
    var e = document.createElement(tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (html != null) e.innerHTML = html;
    return e;
  }

  function buildUI() {
    bar = el("div", { "class": "gb-reader", "role": "region", "aria-label": "Listening player", "data-reader-skip": "" });
    var inner = el("div", { "class": "gb-reader-inner" });

    var status = el("div", { "class": "gb-reader-status" });
    ui.section = el("span", { "class": "gb-reader-section" });
    ui.time = el("span", { "class": "gb-reader-time" });
    ui.note = el("span", { "class": "gb-reader-note", "role": "status" });
    status.appendChild(ui.section); status.appendChild(ui.time); status.appendChild(ui.note);
    inner.appendChild(status);

    if (!supported) {
      ui.note.textContent = "This browser does not support speech playback (Web Speech API), so the listening player is unavailable. You can still use your browser's built-in read aloud.";
      bar.appendChild(inner);
      document.body.appendChild(bar);
      reserveSpace();
      return;
    }

    var controls = el("div", { "class": "gb-reader-row gb-reader-controls" });
    function button(cls, label, icon, title) {
      var b = el("button", { "type": "button", "class": cls, "aria-label": label, "title": title || label }, icon);
      return b;
    }
    ui.prevSection = button("gb-prev-section", "Previous section", ICON.prevSection, "Previous section (Shift+Left)");
    ui.prev = button("gb-prev", "Previous paragraph", ICON.prev, "Previous paragraph (Left arrow)");
    ui.play = button("gb-play", "Play", ICON.play, "Play / pause (Space)");
    ui.next = button("gb-next", "Next paragraph", ICON.next, "Next paragraph (Right arrow)");
    ui.nextSection = button("gb-next-section", "Next section", ICON.nextSection, "Next section (Shift+Right)");
    ui.slider = el("input", { "type": "range", "class": "gb-slider", "min": "0", "max": String(Math.max(0, units.length - 1)), "step": "1", "value": "0", "aria-label": "Reading position" });
    ui.follow = button("gb-follow", "Follow the text while reading", ICON.follow, "Follow the text while reading (auto-scroll)");
    ui.follow.setAttribute("aria-pressed", "true");
    [ui.prevSection, ui.prev, ui.play, ui.next, ui.nextSection, ui.slider, ui.follow].forEach(function (c) { controls.appendChild(c); });
    inner.appendChild(controls);

    var options = el("div", { "class": "gb-reader-row gb-reader-options" });
    var speedLabel = el("label", {}, "<span>Speed</span>");
    ui.speed = el("select", { "class": "gb-speed", "aria-label": "Reading speed" });
    RATES.forEach(function (r) {
      var o = el("option", { "value": String(r) });
      o.textContent = r + "×";
      ui.speed.appendChild(o);
    });
    speedLabel.appendChild(ui.speed);
    var voiceLabel = el("label", { "class": "gb-voice-label" }, "<span>Voice</span>");
    ui.voice = el("select", { "class": "gb-voice", "aria-label": "Voice" });
    voiceLabel.appendChild(ui.voice);
    options.appendChild(speedLabel); options.appendChild(voiceLabel);
    inner.appendChild(options);

    bar.appendChild(inner);
    document.body.appendChild(bar);

    fromHere = el("button", { "type": "button", "class": "gb-from-here", "aria-label": "Read aloud from this paragraph", "title": "Read aloud from here", "data-reader-skip": "" }, ICON.play);
    document.body.appendChild(fromHere);

    reserveSpace();
    if (window.ResizeObserver) new ResizeObserver(reserveSpace).observe(bar);
    window.addEventListener("resize", reserveSpace);
  }

  function reserveSpace() {
    if (!bar) return;
    var h = bar.getBoundingClientRect().height;
    document.body.style.paddingBottom = Math.ceil(h + 24) + "px";
  }

  function formatDuration(seconds) {
    seconds = Math.max(0, Math.round(seconds));
    if (seconds < 60) return "less than a minute";
    var m = Math.round(seconds / 60);
    if (m < 60) return "about " + m + " min";
    var h = Math.floor(m / 60), mm = m % 60;
    return "about " + h + " h" + (mm ? " " + mm + " min" : "");
  }

  function remainingSeconds() {
    var words = 0;
    for (var i = state.unit; i < units.length; i++) {
      var u = units[i];
      if (i === state.unit && u.chunks.length) {
        var total = 0, before = 0;
        for (var c = 0; c < u.chunks.length; c++) {
          var w = u.chunks[c].split(" ").length;
          total += w;
          if (c < state.chunk) before += w;
        }
        words += u.words * (1 - before / Math.max(1, total));
      } else words += u.words;
    }
    return (words / (WORDS_PER_MINUTE * state.rate)) * 60;
  }

  var highlighted = null;
  var suspended = false; // auto-scroll paused because the user scrolled manually

  function updateHighlight(scroll) {
    if (highlighted) highlighted.classList.remove("gb-reading", "gb-saved");
    var u = units[state.unit];
    if (!u) return;
    highlighted = u.el;
    var savedOnly = state.hasSaved && !state.started;
    u.el.classList.add(savedOnly ? "gb-saved" : "gb-reading");
    if (scroll) scrollToUnit(u.el, savedOnly);
  }

  function barHeight() {
    return bar ? bar.getBoundingClientRect().height : 0;
  }

  function scrollToUnit(target, force) {
    if ((!state.follow || suspended) && !force) return;
    var r = target.getBoundingClientRect();
    var top = 12, bottom = window.innerHeight - barHeight() - 12;
    var fullyVisible = r.top >= top && r.bottom <= bottom;
    var partlyVisible = r.top < bottom && r.bottom > top;
    if (fullyVisible || (partlyVisible && r.height > bottom - top)) return;
    var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "center" });
  }

  function updateUI(scroll) {
    if (!supported) return;
    var u = units[state.unit];
    ui.section.textContent = u ? u.section : "";
    ui.section.title = u ? u.section : "";
    if (state.ended) ui.time.textContent = "Finished";
    else ui.time.textContent = formatDuration(remainingSeconds()) + " left";
    ui.slider.value = String(state.unit);
    ui.slider.setAttribute("aria-valuetext", (u ? u.section + ", " : "") + "paragraph " + (state.unit + 1) + " of " + units.length);
    ui.play.innerHTML = state.playing ? ICON.pause : ICON.play;
    ui.play.setAttribute("aria-label", state.playing ? "Pause" : "Play");
    ui.follow.setAttribute("aria-pressed", state.follow ? "true" : "false");
    updateHighlight(scroll);
    updateMediaSession();
  }

  function setNote(text) {
    if (ui.note) ui.note.textContent = text || "";
  }

  // ---------------------------------------------------------------- voices

  var voices = [];

  function voiceScore(v) {
    var lang = (v.lang || "").replace("_", "-").toLowerCase();
    if (lang.indexOf("en") !== 0) return -1;
    var n = (v.name || "").toLowerCase();
    var s = 0;
    if (/natural|neural|premium|enhanced/.test(n)) s += 50;
    if (n.indexOf("google") !== -1) s += 40;
    if (lang === "en-us" || lang === "en-gb") s += 5;
    if (v.default) s += 2;
    return s;
  }

  function refreshVoices() {
    var all = [];
    try { all = synth.getVoices() || []; } catch (e) { all = []; }
    var english = all.filter(function (v) { return /^en/i.test((v.lang || "").replace("_", "-")); });
    voices = english.length ? english : all.slice();
    voices.sort(function (a, b) { return voiceScore(b) - voiceScore(a); });
    ui.voice.innerHTML = "";
    if (!voices.length) {
      var o = el("option", { "value": "" });
      o.textContent = "Default voice";
      ui.voice.appendChild(o);
      return;
    }
    voices.forEach(function (v) {
      var o = el("option", { "value": v.name });
      o.textContent = v.name + (v.lang ? " (" + v.lang + ")" : "");
      ui.voice.appendChild(o);
    });
    var chosen = null;
    if (state.voiceName) chosen = voices.filter(function (v) { return v.name === state.voiceName; })[0];
    if (!chosen) chosen = voices[0]; // sorted: best natural/Google English voice first
    state.voiceName = chosen.name;
    ui.voice.value = chosen.name;
  }

  function currentVoice() {
    for (var i = 0; i < voices.length; i++) if (voices[i].name === state.voiceName) return voices[i];
    return null;
  }

  // ---------------------------------------------------------------- speech engine

  var token = 0;          // increments on every cancel/new utterance; stale events are ignored
  var currentUtterance = null;
  var watchdog = null;
  var keepAlive = null;

  function cancelSpeech() {
    token++;
    currentUtterance = null;
    clearTimeout(watchdog);
    try { synth.cancel(); } catch (e) {}
  }

  function speakCurrent() {
    var u = units[state.unit];
    if (!u) return;
    if (state.chunk >= u.chunks.length) state.chunk = 0;
    var text = u.chunks[state.chunk];
    var myToken = ++token;
    clearTimeout(watchdog);
    var utter = new SpeechSynthesisUtterance(text);
    utter.rate = state.rate;
    var v = currentVoice();
    if (v) { utter.voice = v; utter.lang = v.lang; }
    else utter.lang = document.documentElement.lang || "en";
    currentUtterance = utter;
    var finished = false;

    function done(failed) {
      if (finished || myToken !== token || !state.playing) return;
      finished = true;
      clearTimeout(watchdog);
      advanceChunk();
    }
    utter.onend = function () { done(false); };
    utter.onerror = function (ev) {
      var err = ev && ev.error;
      if (myToken !== token) return;
      if (err === "interrupted" || err === "canceled") return; // caused by our own cancel()
      if (err === "not-allowed") {
        state.playing = false;
        setNote("The browser blocked speech. Press play again.");
        updateUI(false);
        return;
      }
      done(true);
    };
    try { synth.speak(utter); } catch (e) { done(true); return; }

    // Watchdog: if the engine silently drops an utterance (no onend), move on.
    var estMs = (text.split(" ").length / (WORDS_PER_MINUTE * state.rate)) * 60000;
    watchdog = setTimeout(function check() {
      if (myToken !== token || !state.playing || finished) return;
      var busy = false;
      try { busy = synth.speaking || synth.pending; } catch (e) {}
      if (busy) { watchdog = setTimeout(check, 4000); return; }
      done(true);
    }, Math.max(8000, estMs * 2.5 + 5000));
  }

  function advanceChunk() {
    var u = units[state.unit];
    if (state.chunk + 1 < u.chunks.length) {
      state.chunk++;
      save();
      updateUI(false);
      speakCurrent();
      return;
    }
    if (state.unit + 1 < units.length) {
      state.unit++;
      state.chunk = 0;
      save();
      updateUI(true);
      speakCurrent();
      return;
    }
    // End of book.
    state.playing = false;
    state.ended = true;
    stopKeepAlive();
    save();
    updateUI(false);
  }

  function startKeepAlive() {
    stopKeepAlive();
    // Some Chrome versions pause network voices after a while; nudge them if paused
    // without us having paused (we implement pause as cancel, so paused == stuck).
    keepAlive = setInterval(function () {
      if (!state.playing) return;
      try { if (synth.paused) synth.resume(); } catch (e) {}
    }, 5000);
  }
  function stopKeepAlive() { clearInterval(keepAlive); keepAlive = null; }

  // ---------------------------------------------------------------- actions

  function play() {
    if (!supported || !units.length) return;
    if (state.playing) return;
    if (state.ended) { state.unit = 0; state.chunk = 0; state.ended = false; }
    state.playing = true;
    state.started = true;
    suspended = false;
    setNote("");
    hideFromHere();
    cancelSpeech();
    updateUI(true);
    save();
    startKeepAlive();
    // Small delay: Chrome can drop an utterance spoken immediately after cancel().
    var t = token;
    setTimeout(function () { if (state.playing && t === token) speakCurrent(); }, 60);
  }

  function pause() {
    if (!state.playing) return;
    state.playing = false;
    cancelSpeech();
    stopKeepAlive();
    save();
    updateUI(false);
  }

  function toggle() { if (state.playing) pause(); else play(); }

  function goTo(unit, chunk, opts) {
    if (!units.length) return;
    unit = Math.max(0, Math.min(units.length - 1, unit));
    var wasPlaying = state.playing;
    cancelSpeech();
    state.unit = unit;
    state.chunk = Math.max(0, Math.min((units[unit].chunks.length - 1), chunk || 0));
    state.ended = false;
    state.started = true;
    suspended = false;
    setNote("");
    save();
    updateUI(!(opts && opts.noScroll));
    if (wasPlaying) {
      var t = token;
      setTimeout(function () { if (state.playing && t === token) speakCurrent(); }, 60);
    }
  }

  function nextParagraph() { if (state.unit + 1 < units.length) goTo(state.unit + 1, 0); else if (state.playing) { pause(); state.ended = true; updateUI(false); } }
  function prevParagraph() {
    // If we're partway into a paragraph, go back to its start first.
    if (state.chunk > 0) goTo(state.unit, 0);
    else goTo(state.unit - 1, 0);
  }

  function sectionStart(i) {
    var name = units[i].section;
    while (i > 0 && units[i - 1].section === name) i--;
    return i;
  }
  function nextSection() {
    var name = units[state.unit].section;
    for (var i = state.unit + 1; i < units.length; i++) if (units[i].section !== name) { goTo(i, 0); return; }
  }
  function prevSection() {
    var start = sectionStart(state.unit);
    if (state.unit !== start || state.chunk > 0) { goTo(start, 0); return; }
    if (start > 0) goTo(sectionStart(start - 1), 0);
  }

  // ---------------------------------------------------------------- media session

  function updateMediaSession() {
    if (!("mediaSession" in navigator)) return;
    try {
      var u = units[state.unit];
      if (typeof MediaMetadata === "function") {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: document.title,
          artist: u ? u.section : "",
          album: "Generated Books"
        });
      }
      navigator.mediaSession.playbackState = state.playing ? "playing" : "paused";
    } catch (e) {}
  }

  function setupMediaSession() {
    if (!("mediaSession" in navigator) || !navigator.mediaSession.setActionHandler) return;
    var handlers = {
      play: function () { play(); },
      pause: function () { pause(); },
      stop: function () { pause(); },
      previoustrack: function () { prevParagraph(); },
      nexttrack: function () { nextParagraph(); },
      seekbackward: function () { prevParagraph(); },
      seekforward: function () { nextParagraph(); }
    };
    Object.keys(handlers).forEach(function (k) {
      try { navigator.mediaSession.setActionHandler(k, handlers[k]); } catch (e) {}
    });
  }

  // ---------------------------------------------------------------- "play from here" affordance

  var hideTimer = null;

  function unitIndexOf(node) {
    if (!node || node.nodeType !== 1) node = node && node.parentElement;
    var host = node && node.closest ? node.closest("[data-gb-unit]") : null;
    return host ? parseInt(host.getAttribute("data-gb-unit"), 10) : -1;
  }

  function showFromHere(idx) {
    if (idx < 0 || !fromHere) return;
    clearTimeout(hideTimer);
    fromHereUnit = idx;
    var r = units[idx].el.getBoundingClientRect();
    var size = 30;
    var left = r.left + window.scrollX - size - 6;
    if (left < 2) left = Math.max(2, r.right + window.scrollX - size); // narrow screens: tuck into the right edge
    var top = r.top + window.scrollY + Math.min(6, Math.max(0, r.height / 2 - size / 2));
    if (left < 2 || r.left < size + 8) {
      // place just above the paragraph's right corner when there is no left margin
      left = Math.max(2, r.right + window.scrollX - size);
      top = r.top + window.scrollY - size + 4;
    }
    fromHere.style.left = left + "px";
    fromHere.style.top = top + "px";
    fromHere.classList.add("gb-visible");
  }

  function hideFromHere() {
    if (fromHere) fromHere.classList.remove("gb-visible");
    fromHereUnit = -1;
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideFromHere, 400);
  }

  function setupFromHere() {
    var root = document.body;
    root.addEventListener("mouseover", function (e) {
      if (e.target === fromHere || fromHere.contains(e.target)) { clearTimeout(hideTimer); return; }
      var idx = unitIndexOf(e.target);
      if (idx >= 0) showFromHere(idx); else scheduleHide();
    });
    fromHere.addEventListener("mouseleave", scheduleHide);
    fromHere.addEventListener("click", function () {
      if (fromHereUnit < 0) return;
      var idx = fromHereUnit;
      hideFromHere();
      if (state.playing) goTo(idx, 0); else { goTo(idx, 0); play(); }
    });
    // Touch: a tap (no drag, no text selection) on a paragraph shows the button next to it.
    var touchStart = null;
    root.addEventListener("touchstart", function (e) {
      if (e.touches.length === 1) touchStart = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
    }, { passive: true });
    root.addEventListener("touchend", function (e) {
      if (!touchStart) return;
      var t = e.changedTouches[0];
      var moved = Math.abs(t.clientX - touchStart.x) > 10 || Math.abs(t.clientY - touchStart.y) > 10;
      var long = Date.now() - touchStart.t > 500;
      touchStart = null;
      if (fromHere.contains(e.target)) return;
      var sel = window.getSelection && window.getSelection();
      if (moved || long || (sel && !sel.isCollapsed)) return;
      var idx = unitIndexOf(e.target);
      if (idx >= 0) showFromHere(idx); else hideFromHere();
    }, { passive: true });
    window.addEventListener("scroll", function () { if (fromHereUnit >= 0 && fromHere.classList.contains("gb-visible")) hideFromHere(); }, { passive: true });

    // Double-click / double-tap on a paragraph also starts from there (a double-click selects a word, which is harmless).
    root.addEventListener("dblclick", function (e) {
      if (bar.contains(e.target) || fromHere.contains(e.target)) return;
      var idx = unitIndexOf(e.target);
      if (idx < 0) return;
      hideFromHere();
      if (state.playing) goTo(idx, 0); else { goTo(idx, 0); play(); }
    });
  }

  // ---------------------------------------------------------------- keyboard

  function isFormControl(t) {
    if (!t || t.nodeType !== 1) return false;
    return !!t.closest("input, select, textarea, button, a, [contenteditable=''], [contenteditable='true']");
  }

  function setupKeyboard() {
    document.addEventListener("keydown", function (e) {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      var t = e.target;
      if (e.key === " " || e.code === "Space") {
        if (isFormControl(t)) return;
        e.preventDefault();
        toggle();
      } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        if (t && t.nodeType === 1 && t.closest("input, select, textarea, [contenteditable=''], [contenteditable='true']")) return;
        e.preventDefault();
        var fwd = e.key === "ArrowRight";
        if (e.shiftKey) { if (fwd) nextSection(); else prevSection(); }
        else { if (fwd) nextParagraph(); else prevParagraph(); }
      }
    });
  }

  // ---------------------------------------------------------------- init

  function init() {
    units = collectUnits();
    buildUI();
    if (!supported) return;
    if (!units.length) {
      setNote("No readable text found on this page.");
      return;
    }

    var saved = loadSaved();
    if (saved) {
      if (typeof saved.rate === "number" && RATES.indexOf(saved.rate) !== -1) state.rate = saved.rate;
      if (typeof saved.voice === "string") state.voiceName = saved.voice;
      if (typeof saved.follow === "boolean") state.follow = saved.follow;
    }
    buildChunks();

    var pos = resolveSaved(saved);
    if (pos) {
      state.unit = pos.unit;
      state.chunk = Math.max(0, Math.min(units[pos.unit].chunks.length - 1, pos.chunk || 0));
      if (saved.ended && state.unit === units.length - 1) state.ended = true;
      if (state.unit > 0 || state.chunk > 0) {
        state.hasSaved = true;
        setNote("Resume from: " + units[state.unit].section);
      }
    }
    ui.speed.value = String(state.rate);

    refreshVoices();
    if (typeof synth.addEventListener === "function") synth.addEventListener("voiceschanged", refreshVoices);
    else synth.onvoiceschanged = refreshVoices;

    bar.addEventListener("click", function (e) {
      var b = e.target.closest("button");
      if (b && e.detail > 0) b.blur(); // mouse/touch click: don't leave focus on the button
    });
    ui.play.addEventListener("click", function () { toggle(); });
    ui.next.addEventListener("click", function () { nextParagraph(); });
    ui.prev.addEventListener("click", function () { prevParagraph(); });
    ui.nextSection.addEventListener("click", function () { nextSection(); });
    ui.prevSection.addEventListener("click", function () { prevSection(); });
    ui.follow.addEventListener("click", function () {
      state.follow = !state.follow;
      suspended = false;
      save();
      updateUI(state.follow);
    });
    ui.slider.addEventListener("input", function () {
      goTo(parseInt(ui.slider.value, 10) || 0, 0);
    });
    ui.speed.addEventListener("change", function () {
      var r = parseFloat(ui.speed.value);
      if (RATES.indexOf(r) === -1) return;
      var wasPlaying = state.playing;
      state.rate = r;
      // Re-chunk for the new speed, keeping roughly the same place in the paragraph.
      var frac = units[state.unit].chunks.length > 1 ? state.chunk / units[state.unit].chunks.length : 0;
      buildChunks();
      state.chunk = Math.floor(frac * units[state.unit].chunks.length);
      save();
      updateUI(false);
      if (wasPlaying) { cancelSpeech(); var t = token; setTimeout(function () { if (state.playing && t === token) speakCurrent(); }, 60); }
    });
    ui.voice.addEventListener("change", function () {
      state.voiceName = ui.voice.value || null;
      save();
      if (state.playing) { cancelSpeech(); var t = token; setTimeout(function () { if (state.playing && t === token) speakCurrent(); }, 60); }
    });

    setupFromHere();
    setupKeyboard();
    setupMediaSession();

    // If the listener scrolls by hand, stop auto-scrolling so the player doesn't fight them.
    // Using the player again (play, skip, seek) turns following back on.
    function userScrolled() {
      suspended = true; // temporary: until the listener uses the player again
    }
    window.addEventListener("wheel", userScrolled, { passive: true });
    window.addEventListener("touchmove", userScrolled, { passive: true });
    window.addEventListener("keydown", function (e) {
      if (["PageUp", "PageDown", "Home", "End"].indexOf(e.key) !== -1 && !(e.target && e.target.closest && e.target.closest("input, select, textarea"))) userScrolled();
    });

    window.addEventListener("pagehide", function () { save(); if (state.playing) { try { synth.cancel(); } catch (e) {} } });
    window.addEventListener("beforeunload", function () { try { synth.cancel(); } catch (e) {} });

    updateUI(false);
    if (state.hasSaved) {
      // Bring the saved paragraph into view on load.
      var target = units[state.unit].el;
      setTimeout(function () { scrollToUnit(target, true); }, 0);
    }

    // Expose a tiny API for testing/debugging.
    window.GBReader = {
      units: units,
      state: state,
      play: play, pause: pause, goTo: goTo,
      nextParagraph: nextParagraph, prevParagraph: prevParagraph,
      nextSection: nextSection, prevSection: prevSection,
      storageKey: storageKey
    };
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
