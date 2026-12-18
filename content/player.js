/* global browser, chrome */
// Leanback for Dropout — player script, every frame on embed.vhx.tv.
// The Dropout player is a cross-origin iframe wrapping Vimeo's runtime, so
// keys pressed while it has focus arrive here, not on the page. This script
// registers with the background (player:hello), finds the <video>, handles
// keys while the frame has focus, executes player:command messages and
// reports state changes back to the page through the background relay.
// While the page shows an episode's details page it holds the video: nothing
// plays until the page says Watch (player:hold).
// Idempotent: html[data-tenfoot-player] marks a document already wired.

(function () {
  const API = typeof browser !== "undefined" ? browser : chrome;
  const LOG = "[leanback-for-dropout]";
  const MARK = "tenfootPlayer";
  const MUTATION_DEBOUNCE_MS = 100;
  const MUTE_ENFORCE_MS = 15000;
  const UNMUTE_CHECK_MS = 250;
  const UNMUTE_SETTLE_MS = 100; // let the autoplay establish itself first
  const TRANSPORT_CLASS = "tenfoot-transport";
  const SAVE_EVERY_MS = 15000; // how often the watch history hears from a playing video
  const RESUME_SLACK_S = 5; // already this close to the saved point: leave it
  const TITLE_MS = 4000; // the title when a video starts
  const SEEK_SHOW_MS = 1000; // the skip feedback, counted from the last skip
  const BAR_IDLE_MS = 3000; // the open bar over a playing video, from the last key
  const UP_NEXT_LEAD_S = 8; // Dropout's card comes this long before the end (OTTData.up_next.offset_seconds)
  const HOLD_ASK_MS = 250; // asking the page whether its details page holds the video…
  const HOLD_ASK_TRIES = 20; // …until it answers, or for this many tries
  const PLAY_RETRY_MS = 300; // the player stopping a start the page asked for: start it again…
  const PLAY_RETRIES = 5; // …this many times at most
  const PLAY_SETTLED_MS = 1500; // playing this long, the start has held
  const ENTER_GUARD_MS = 400; // OK this soon after the keys came here is the press that sent them
  const DEFAULT_RULES = { video: "video" };
  const VISIBLE = (el) => Boolean(el) && Boolean(el.getClientRects && el.getClientRects().length);

  const root = document.documentElement;
  if (!root || root.dataset[MARK]) return;

  // embed.vhx.tv loads more than one frame, and the ones that are not the
  // player are short-lived. Registering from them means a runtime query in
  // flight when the frame goes away, which is what logs "Actor 'Conduits'
  // destroyed before query 'RuntimeMessage' was resolved" on every page load.
  function looksLikePlayer() {
    try {
      const w = window.wrappedJSObject || window;
      if (w.OTTData) return true;
    } catch (_err) { /* fall through to the DOM checks */ }
    return Boolean(document.querySelector("video, #app"));
  }
  if (!looksLikePlayer()) return;

  root.dataset[MARK] = "init";

  const Settings = globalThis.TenfootSettings;
  const Keymap = globalThis.TenfootKeymap;
  const Repeat = globalThis.TenfootRepeat;
  const Rules = globalThis.TenfootSiteRules;
  const Transport = globalThis.TenfootTransport;
  const History = globalThis.TenfootHistory;
  const Themes = globalThis.TenfootThemes;

  const state = {
    settings: Settings.normalize(null),
    rules: DEFAULT_RULES,
    video: null,
    panelStep: false, // the settings panel stands on a step of its own in the history
    droppingPanelStep: false,
    observer: null,
    mutationTimer: 0,
    barIdleTimer: 0,
    registered: false,
    upNextShowing: false,
    leaving: false,
    transport: false,
    adjusted: new WeakSet(),
    enforceMuteUntil: 0,
    bar: null,
    userPaused: false,
    autoplayBlocked: false,
    gesture: false,
    unmuteWhenPlaying: false,
    offerFromPage: false,
    lastSave: 0,
    // What the page says about this video (show, season, episode, title), and
    // the video whose start has shown the title.
    info: null,
    infoLoad: null,
    titleShownFor: null,
    // The up-next card: on screen, hidden for this episode by the viewer, and
    // whether Dropout's own card has been told to stand down (autoplay off).
    upNext: { shown: false, dismissed: false, siteHidden: false },
    // Picking up where the viewer left off: the point, whether it is still to
    // be applied, and whether it was (which is what offers Start Over);
    // `looked`, whether the history has been asked.
    resume: { video: null, at: null, pending: false, resumed: false, told: false, looked: false },
    // The video that has played here since its resume point was looked up:
    // only its position is the viewer's, and only it is reported.
    playedHere: null,
    // The details page: holding the video (true), letting it play (false), or
    // not known yet (null), which holds it too, so nothing is heard first.
    // `holdSeq`: the page's latest word, so an older one arriving late is
    // ignored. `blocked`: a start was held back before the page answered;
    // `playWanted`: the page said Watch and the video is to play until it has
    // been playing a moment (`playingSince`, `playTries`); `restart`: from
    // the beginning, even before the video is there.
    hold: null,
    holdSeq: 0,
    blocked: false,
    playWanted: false,
    playTries: 0,
    playingSince: 0,
    restart: false,
    // When the keys last came to this frame.
    focusedAt: -Infinity
  };

  const { qs, qsa, matches, send } = globalThis.TenfootCommon;

  // What the site's embed shell knows about this video (window.OTTData in the
  // page world). Read through the Xray wrapper; copy only plain fields.
  function ottData() {
    try {
      const w = window.wrappedJSObject || window;
      const d = w.OTTData;
      if (!d || typeof d !== "object") return null;
      const v = d.video && typeof d.video === "object" ? d.video : null;
      return {
        video: v ? {
          id: v.id == null ? null : String(v.id),
          title: typeof v.title === "string" ? v.title : "",
          duration: typeof v.duration === "number" ? v.duration : 0,
          url: typeof v.url === "string" ? v.url : null,
          trailer: v.is_trailer === true || v.is_trailer === "true",
          live: Boolean(v.is_live_video)
        } : null,
        upNext: normalizeUpNext(d.up_next)
      };
    } catch (_err) {
      return null;
    }
  }

  function normalizeUpNext(u) {
    if (!u) return null;
    if (typeof u === "string") return { url: u, title: null };
    if (typeof u !== "object") return null;
    const inner = u.video && typeof u.video === "object" ? u.video : null;
    const url = [u.url, u.href, inner && inner.url].find((x) => typeof x === "string" && x);
    const title = [u.title, inner && inner.title].find((x) => typeof x === "string" && x);
    if (!url) return null;
    const out = { url, title: title || null };
    if (typeof u.thumbnail_url === "string" && /^https:\/\//.test(u.thumbnail_url)) out.thumbnail = u.thumbnail_url;
    if (typeof u.offset_seconds === "number" && u.offset_seconds > 0 && u.offset_seconds < 120) out.offset = u.offset_seconds;
    return out;
  }

  // The site's own up-next overlay, if it is on screen. Its markup is not
  // verified (site-notes U7), so everything here degrades to "not found".
  // ".ott-up-next" matches several elements, only one of which is on screen.
  function upNextOverlay() {
    return qsa(state.rules.upNextOverlay).find(VISIBLE) || null;
  }

  // The offer may be rendered by the page rather than inside this frame; the
  // page tells us when it sees it.
  function offerShowing() {
    if (state.upNext.dismissed) return state.offerFromPage;
    return state.upNext.shown || Boolean(upNextControl()) || state.offerFromPage;
  }

  // Something inside the overlay that starts the next episode: Dropout's play
  // link, else any link. Never a button: the first button on Dropout's card
  // is Hide.
  function upNextControl() {
    const overlay = upNextOverlay();
    if (!overlay) return null;
    if (state.rules.upNextButton) {
      const b = qs(state.rules.upNextButton, overlay);
      if (VISIBLE(b)) return b;
    }
    return qsa("a[href]", overlay).find(VISIBLE) || null;
  }

  // Dropout's own Hide, on its card.
  function pressSiteHide() {
    const overlay = upNextOverlay();
    const hide = overlay ? qs(state.rules.upNextHide, overlay) : null;
    if (!hide) return false;
    try {
      hide.click();
      return true;
    } catch (_err) {
      return false;
    }
  }

  // "E4, S9 - Game Changer" → "S9 · E4" and "Game Changer". Anything else is
  // shown as it is.
  function upNextWords(title) {
    const m = /^\s*E(\d+)\s*,\s*S(\d+)\s*(?:-\s*(.+))?$/i.exec(String(title || ""));
    if (!m) return { line: title || "", show: "" };
    return { line: `S${m[2]} · E${m[1]}`, show: (m[3] || "").trim() };
  }

  // The up-next card: from Dropout's lead time before the end (or as soon as
  // Dropout's own card is up) until the episode is left, unless the viewer
  // hid it. With "Play next episode" off it counts nothing down, and Dropout's
  // own card is told to stand down (its Hide).
  function syncUpNext() {
    holdSiteCountdown();
    const v = state.video;
    const d = ottData();
    const u = d && d.upNext;
    const ours = ownChrome() && state.settings.enabled;
    let show = false;
    let left = 0;
    const lead = (u && u.offset) || UP_NEXT_LEAD_S;
    if (ours && v && u && u.url && !state.upNext.dismissed) {
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      left = dur ? Math.max(0, dur - (Number(v.currentTime) || 0)) : 0;
      show = Boolean(dur) && (left <= lead || v.ended);
      // Dropout's own card being up counts too, whatever the clock says.
      if (!show && upNextControl()) show = true;
    }
    const card = show ? bar() : state.bar;
    if (card) {
      if (show) {
        const words = upNextWords(u.title);
        const autoplay = Boolean(state.settings.autoplayNext);
        card.showUpNext({
          image: u.thumbnail || "",
          line: words.line,
          show: words.show,
          seconds: autoplay ? Math.ceil(left) : null,
          fraction: autoplay ? left / lead : 1
        });
        if (!autoplay && !state.upNext.siteHidden && pressSiteHide()) state.upNext.siteHidden = true;
      } else card.showUpNext(null);
    }
    if (show !== state.upNext.shown) {
      state.upNext.shown = show;
      reportOffer();
    }
  }

  // Dropout's own countdown to the next episode. Its card reads
  // OTTData.up_next.disable_autoplay at every tick and when the video ends;
  // set, the card is shown but never counts down or moves on. So whenever
  // nothing should start by itself (Autoplay Next Episode off, or the card
  // dismissed) it is set, with either player controls; otherwise it goes back
  // to what Dropout sent. Pressing Hide (pressSiteHide) stays the back-up.
  let siteDisable = null; // Dropout's own value, read the first time
  function holdSiteCountdown() {
    try {
      const w = window.wrappedJSObject || window;
      const u = w.OTTData && w.OTTData.up_next;
      if (!u || typeof u !== "object") return;
      if (siteDisable === null) siteDisable = u.disable_autoplay === true;
      const hold = Boolean(state.settings.enabled) && (!state.settings.autoplayNext || state.upNext.dismissed);
      const want = hold || siteDisable;
      if (u.disable_autoplay !== want) u.disable_autoplay = want;
    } catch (_err) {
      // The page's object out of reach: the Hide press still stands.
    }
  }

  // ◀ (or Escape) on the card: gone for this episode, and nothing plays next
  // by itself when it ends.
  function dismissUpNext() {
    state.upNext.dismissed = true;
    pressSiteHide();
    syncUpNext();
    report();
    return true;
  }

  // Start the next episode now: click the site's overlay when it is showing
  // (it resumes correctly and cancels its own countdown), otherwise ask the
  // page to navigate using the up-next URL or the episode order it captured.
  function playNext() {
    const control = upNextControl();
    if (control) {
      control.click();
      return true;
    }
    send({ type: "page:episode", delta: 1 });
    return true;
  }

  // The player's own control bar. Vimeo hides it when the pointer is idle and
  // shows it again on mouse movement, so wake it before looking. This is a
  // pointer event, not a key event — we never synthesise keys into a page.
  function wakeControls() {
    const root = qs(state.rules.transport) || document.body;
    if (!root) return;
    for (const type of ["mousemove", "mouseover"]) {
      try {
        root.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      } catch (_err) { /* the controls may already be showing */ }
    }
  }

  // Stamp the controls that must never be seen, so CSS can remove them without
  // the stylesheet needing to know a single site selector. Scoped to inside
  // the control bar, and never the bar itself: a broad selector that matched
  // an ancestor would hide every control and make ▼ look like a dead key.
  // Everything in the bar that is not on the keep list goes. A list of things
  // to hide would miss any button it does not know, and the transcript button
  // has no class to know it by.
  function hideUnwantedControls(container) {
    const items = qsa(state.rules.transportItems || "button", container);
    const keep = Rules.selector(state.rules.transportKeep);
    const menu = Rules.selector(state.rules.transportMenu);
    // The gear's popover lives *inside* the control bar, so its entries look
    // like control-bar buttons to a keep list. They are never hidden, or the
    // settings panel would read the menu empty.
    const inMenu = (el) => {
      if (el.getAttribute("role") === "menuitem") return true;
      if (!menu) return false;
      try {
        return Boolean(el.closest(menu));
      } catch (_err) {
        return false;
      }
    };
    const kept = [];
    for (const el of items) {
      if (el === container || el.contains(container) || inMenu(el)) continue;
      // Vimeo's gear button carries no label of its own — the label is on a
      // child — so a button counts as wanted if it or anything inside it
      // matches; otherwise the gear itself would be hidden.
      const wanted = keep ? (matches(el, keep) || Boolean(qs(keep, el))) : true;
      if (wanted) kept.push(el);
    }
    // A keep list that matches nothing is a keep list that is wrong about this
    // player; leaving the bar alone beats emptying it.
    if (keep && !kept.length) return;
    for (const el of items) {
      if (el === container || el.contains(container) || inMenu(el)) continue;
      if (kept.includes(el)) el.removeAttribute("data-tenfoot-hide");
      else el.setAttribute("data-tenfoot-hide", "");
    }
    // Anything explicitly listed goes too, keep list or not.
    for (const sel of Rules.selectorList(state.rules.transportHide)) {
      for (const el of qsa(sel, container)) {
        if (el !== container && !el.contains(container) && !inMenu(el)) el.setAttribute("data-tenfoot-hide", "");
      }
    }
  }

  // The controls are tidied the moment the bar first appears, not only once ▼
  // has been pressed, so volume and picture-in-picture never show.
  // "site" hands the player its own controls back: nothing of ours is drawn and
  // nothing of theirs is hidden. It is how you reach a part of the player's UI
  // that Leanback has no equivalent for — and the way out if our bar ever
  // breaks on a player redesign.
  function ownChrome() {
    return state.settings.playerChrome !== "site";
  }

  function tidyControls() {
    if (!state.settings.enabled || !ownChrome()) return;
    // Every piece of player chrome that should only show while the row is in
    // use — the control bar, and the overlay play button, which sits outside
    // the bar and would stay on screen if only the bar were hidden.
    for (const sel of Rules.selectorList(state.rules.chrome)) {
      for (const el of qsa(sel)) el.setAttribute("data-tenfoot-bar", "");
    }
    const container = qs(state.rules.transport);
    if (!container) return;
    hideUnwantedControls(container);
  }

  // ---------------------------------------------------------------------------
  // the transport bar
  //
  // Ours, not the player's. content/transport.js draws it and drives the
  // <video>; this file owns when it is open and what Back means while it is.
  // ---------------------------------------------------------------------------

  // Remembering who paused: the viewer, or Firefox taking the sound away. A
  // pause of the viewer's also ends a start the page asked for.
  function notePlayback(paused) {
    state.userPaused = Boolean(paused);
    if (paused) state.playWanted = false;
  }

  function bar() {
    if (state.bar) return state.bar;
    if (!Transport) return null;
    state.bar = Transport.createTransport(document, {
      rules: state.rules,
      video: () => state.video,
      wake: wakeControls,
      onPlayback: notePlayback,
      settings: () => state.settings,
      nextEpisode: () => {
        // ottData() hands back an already-normalised upNext; there is no
        // up_next on it to normalise a second time.
        const d = ottData();
        const u = d && d.upNext;
        return u && u.url ? u : null;
      },
      onNext: () => playNext(),
      onSetting: (patch) => {
        // Optimistic, so the panel redraws at once; the background broadcast
        // that follows is what makes it stick.
        state.settings = Object.assign({}, state.settings, patch);
        send({ type: "settings:set", patch });
      },
      // A look tried while choosing it (the video's Color Filter): shown on
      // the picture at once; null puts back what is saved.
      onPreview: (patch) => {
        if (Themes) Themes.applyPlayer(document.documentElement, patch ? Object.assign({}, state.settings, patch) : state.settings);
      },
      // Leanback Settings → Clear Continue Watching, confirmed.
      onAction: (id) => {
        if (id === "forget") send({ type: "history:clear" });
      },
      onClose: () => leaveTransport(),
      onPanel: (open) => syncPanelStep(open)
    });
    state.bar.setStyle(state.settings);
    state.bar.setInfo(state.info);
    return state.bar;
  }

  // The remote's Back is Firefox's own: it goes back in the tab's history
  // whatever this frame does with the key, which would leave the video. So
  // while the settings panel is open it stands on a step of its own in the
  // history (this frame's, at the same address). Firefox's Back takes that
  // step off and the panel goes up a level, as Escape does; at its top it
  // closes and the video plays on. Closed any other way, the step is taken
  // back off.
  const PANEL_STATE = "tenfootPanel";

  function onPanelStep() {
    const s = history.state;
    return Boolean(s && typeof s === "object" && s[PANEL_STATE] === true);
  }

  function syncPanelStep(open) {
    if (open) {
      if (state.panelStep || onPanelStep()) return;
      try {
        const s = history.state && typeof history.state === "object" ? history.state : {};
        history.pushState(Object.assign({}, s, { [PANEL_STATE]: true }), "", location.href);
        state.panelStep = true;
      } catch (_err) { /* no step: Back leaves the video, as it would anyway */ }
      return;
    }
    if (!state.panelStep) return;
    state.panelStep = false;
    if (!onPanelStep()) return;
    state.droppingPanelStep = true;
    history.back();
  }

  function onPopState() {
    if (state.droppingPanelStep) {
      state.droppingPanelStep = false;
      return;
    }
    if (!state.panelStep || onPanelStep()) return;
    state.panelStep = false;
    const b = state.bar;
    if (!b || !b.panelOpen) return;
    b.dispatch("back");
    // Still open, a level up: a step again for the next Back.
    if (b.panelOpen) syncPanelStep(true);
  }

  // Accessibility in the player: Leanback's caption style and the video's
  // colour filter (lib/themes.js).
  function applyLook() {
    if (Themes) Themes.applyPlayer(document.documentElement, state.settings);
  }

  // ▼ on a playing video opens the row; ◀ ▶ then walk it, OK takes a control,
  // back closes it and gives ◀ ▶ back to seeking. Escape on the page asks
  // this frame first (player:back), so Back closes the row before anything
  // else.
  function enterTransport() {
    const live = state.video && state.video.isConnected ? state.video : findVideo();
    const b = live && ownChrome() ? bar() : null;
    if (!b) {
      // Nothing to drive: ▼ hands off to the page.
      send({ type: "page:focus", hint: "below" });
      return true;
    }
    state.transport = true;
    document.documentElement.classList.add(TRANSPORT_CLASS);
    b.open();
    armBarIdle();
    report();
    return true;
  }

  // The options button during playback: the bar opens with the settings
  // panel on it.
  function openSettingsPanel() {
    const live = state.video && state.video.isConnected ? state.video : findVideo();
    const b = live && ownChrome() ? bar() : null;
    if (!b) return false;
    if (!state.transport) {
      state.transport = true;
      document.documentElement.classList.add(TRANSPORT_CLASS);
    }
    b.openSettings();
    report();
    return true;
  }

  function backLayer() {
    if (!state.transport) return false;
    const b = state.bar;
    if (b && b.dispatch("back")) return true;
    return leaveTransport();
  }

  function leaveTransport() {
    clearBarIdle();
    if (!state.transport) return false;
    state.transport = false;
    document.documentElement.classList.remove(TRANSPORT_CLASS);
    if (state.bar) state.bar.close();
    const v = state.video;
    if (v) {
      try {
        v.focus({ preventScroll: true });
      } catch (_err) { /* focus stays in the frame either way */ }
    }
    report();
    return true;
  }

  function currentState() {
    const v = state.video;
    const d = ottData();
    const dv = d && d.video;
    const dur = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : dv ? dv.duration : 0;
    return {
      present: Boolean(v),
      paused: v ? Boolean(v.paused) : true,
      ended: v ? Boolean(v.ended) : false,
      muted: v ? Boolean(v.muted) : false,
      currentTime: v ? Number(v.currentTime) || 0 : 0,
      duration: dur,
      title: dv && dv.title ? dv.title : document.title || "",
      url: dv ? dv.url : null,
      upNext: d ? d.upNext : null,
      upNextShowing: offerShowing(),
      upNextCard: state.upNext.shown,
      transport: state.transport,
      resumed: state.resume.resumed,
      held: held(),
      h264: canDecodeH264(),
      focused: typeof document.hasFocus === "function" ? document.hasFocus() : false
    };
  }

  function play(v) {
    let p;
    try {
      p = v.play();
    } catch (err) {
      console.warn(LOG, "play() threw:", err && err.message);
      return;
    }
    if (p && typeof p.catch === "function") p.catch((err) => console.warn(LOG, "play() refused:", err && err.name));
  }

  function execute(cmd, arg) {
    const v = state.video;
    const noVideo = () => ({ ok: false, error: "No video element", state: currentState() });
    switch (cmd) {
      case "state":
        return { ok: true, state: currentState() };
      case "toggle":
        if (!v) return noVideo();
        notePlayback(!v.paused);
        if (v.paused) play(v);
        else v.pause();
        break;
      case "play":
        if (!v) return noVideo();
        notePlayback(false);
        play(v);
        break;
      case "pause":
        if (!v) return noVideo();
        notePlayback(true);
        v.pause();
        break;
      case "seek": {
        if (!v) return noVideo();
        const by = Number(arg);
        if (!Number.isFinite(by)) return { ok: false, error: "seek needs a number", state: currentState() };
        const max = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity;
        v.currentTime = Math.max(0, Math.min(max, (Number(v.currentTime) || 0) + by));
        seekFeedback(by);
        break;
      }
      case "stop":
        if (!v) return noVideo();
        v.pause();
        v.currentTime = 0;
        send({ type: "page:focus", hint: "back" });
        break;
      case "captions": {
        // Captions on or off: the player's own CC button (a taught button's
        // job). Setting a TextTrack's mode draws nothing in this player.
        const cc = state.rules.captionsButton ? qs(state.rules.captionsButton) : null;
        if (!cc) return { ok: false, error: "No captions button", state: currentState() };
        cc.click();
        break;
      }
      default:
        return { ok: false, error: "Unknown command" };
    }
    return { ok: true, state: currentState() };
  }

  function dispatch(action) {
    const step = state.settings.seekStep;
    if (state.transport) {
      // The bar answers everything it understands: ◀ ▶ along the row, OK on a
      // control, ▲ and back to close, and all four inside an open panel. ▲ is
      // handled there too because the remote's back button is a browser-level
      // key Firefox may act on before this frame can cancel it; ▲ is ours for
      // certain.
      const b = state.bar;
      if (b && b.dispatch(action)) return true;
      switch (action) {
        case "down":
          // The row sits at the bottom of the video: nothing below it.
          return true;
        case "back":
        case "up":
          return leaveTransport();
        default:
          break; // media keys and the menu button still work
      }
    }
    // The up-next card: ◀ (and Escape) hide it for this episode.
    if (state.upNext.shown && (action === "left" || action === "back")) return dismissUpNext();
    switch (action) {
      case "select":
        // While the site is offering the next episode — or once the video has
        // simply ended — OK takes the offer rather than toggling a finished
        // video, which is the convention every TV app uses.
        if (offerShowing() || (state.video && state.video.ended)) return playNext();
        execute("toggle");
        return true;
      case "play_pause":
        execute("toggle");
        return true;
      case "left":
        execute("seek", -step);
        return true;
      case "right":
        execute("seek", step);
        return true;
      case "rewind":
        execute("seek", -3 * step);
        return true;
      case "fast_forward":
        execute("seek", 3 * step);
        return true;
      case "seek_forward":
        execute("seek", step);
        return true;
      case "seek_back":
        execute("seek", -step);
        return true;
      case "captions":
        execute("captions");
        return true;
      case "accessibility":
        if (openSettingsPanel()) return true;
        send({ type: "page:action", action });
        return true;
      case "mylist":
      case "home":
        send({ type: "page:action", action });
        return true;
      case "stop":
        execute("stop");
        return true;
      case "down":
        // Into the player's own transport row; it falls back to leaving for
        // the page when there is no control bar to be found.
        return enterTransport();
      case "back":
        dropBar();
        send({ type: "page:focus", hint: "back" });
        return true;
      case "next":
        return playNext();
      case "previous":
        send({ type: "page:episode", delta: -1 });
        return true;
      case "menu":
        // The options button is the way into the settings panel during
        // playback. With the site's own controls in use there is no panel of
        // ours to open, so it goes to the page.
        if (openSettingsPanel()) return true;
        send({ type: "page:action", action });
        return true;
      case "search":
        send({ type: "page:action", action });
        return true;
      case "up":
        // Arrows navigate and nothing else. Starting the next episode early is
        // the menu button's job (or OK while the site offers it).
        return true;
      default:
        return false;
    }
  }

  function onKeyDown(e) {
    if (!state.settings.enabled) return;
    // Remote Buttons waiting for a press in the playback panel.
    if (state.bar && state.bar.learnKey(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const action = Keymap.actionFor(e, { inPlayer: true, editable: Keymap.isEditable(e.target) }, state.settings.buttons);
    if (!action) return;
    state.gesture = true;
    unmuteOnGesture();
    // One press of OK is one: a held button repeats, and the press of Watch
    // that brought the keys here must not arrive a second time and pause
    // what it started.
    if ((action === "select" || action === "play_pause") && (e.repeat || performance.now() - state.focusedAt < ENTER_GUARD_MS)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    // Firefox goes back on the remote's BrowserBack whatever this frame does
    // with it (T2). The page decides whether that needs any help.
    if (action === "back" && e.key === "BrowserBack") {
      // The settings panel on its step: Firefox's Back takes the step off
      // and the panel goes up a level (onPopState).
      if (state.bar && state.bar.panelOpen && state.panelStep && onPanelStep()) return;
      dropBar();
      send({ type: "page:action", action: "browser-back" });
      return;
    }
    // A held ◀ ▶ (seeking) or ▲ ▼: as Accessibility → Remote says, once any of
    // its settings is changed; until then as the system repeats, as before.
    if (state.repeat && Repeat.isCustom(state.settings) && state.repeat.keydown(e, action) === "skip") {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (!dispatch(action)) return;
    if (state.transport) armBarIdle();
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onContextMenu(e) {
    if (state.settings.enabled && e.button !== 2) e.preventDefault();
  }

  function focusPlayer() {
    leaveTransport();
    const el = state.video || qs("#app") || document.body;
    if (!el) return false;
    if (el !== document.body && !el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
    try {
      el.focus({ preventScroll: true });
    } catch (_err) {
      return false;
    }
    return true;
  }

  // Take our marks off the player's own chrome. Turning Leanback off has to
  // give the control bar straight back: the CSS is gated on the enabled state,
  // and the attributes go too so nothing of ours is left on the site's DOM.
  function clearStamps() {
    for (const attr of ["data-tenfoot-bar", "data-tenfoot-hide", "data-tenfoot-transport"]) {
      for (const el of document.querySelectorAll(`[${attr}]`)) el.removeAttribute(attr);
    }
  }

  function applyEnabled(on) {
    const enabled = Boolean(on);
    root.dataset[MARK] = enabled ? "on" : "off";
    if (enabled) {
      findVideo();
      tidyControls();
      return;
    }
    leaveTransport();
    clearStamps();
  }

  // ---------------------------------------------------------------------------
  // watch history
  //
  // The background keeps it (lib/history.js); this frame reports where the
  // video is, and on the way in asks where it was left.
  // ---------------------------------------------------------------------------

  // The video's history key and the details kept with it, or null for what is
  // not worth remembering: a trailer, a live stream.
  // `next` is the episode Dropout plays after this one, or null at the end of
  // a show: the show's page offers it once this one is finished.
  function watchTarget() {
    const d = ottData();
    const v = d && d.video;
    if (!v || v.trailer || v.live || !History) return null;
    const key = History.keyOf(v.url);
    const u = d.upNext;
    return key ? { key, url: v.url, title: v.title, next: u && u.url ? { url: u.url, title: u.title || "" } : null } : null;
  }

  // The position is the viewer's once the video has played here, not held
  // behind the details page, after its resume point was looked up. Until then
  // it is wherever Dropout's player put it — its own start point, the pause
  // that holds it — which would overwrite where the viewer really stopped.
  function notePlayedHere() {
    const v = state.video;
    if (v && state.resume.video === v && state.resume.looked && !v.paused && !held()) state.playedHere = v;
  }

  function saveProgress(ended) {
    const v = state.video;
    if (!v || state.leaving || !state.settings.enabled || state.playedHere !== v) return;
    const t = watchTarget();
    const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    if (!t || !duration) return;
    state.lastSave = Date.now();
    send({
      type: "history:progress",
      key: t.key,
      url: t.url,
      title: t.title,
      position: Number(v.currentTime) || 0,
      duration,
      ended: Boolean(ended),
      next: t.next
    });
  }

  function onTimeUpdate() {
    syncUpNext();
    const v = state.video;
    if (v && state.playWanted && !v.paused) {
      if (!state.playingSince) state.playingSince = Date.now();
      else if (Date.now() - state.playingSince >= PLAY_SETTLED_MS) state.playWanted = false;
    }
    if (!v || v.paused || Date.now() - state.lastSave < SAVE_EVERY_MS) return;
    saveProgress(false);
  }

  // A pause the viewer made brings up the title and the bar until the video
  // plays again, without taking the arrows from playback. Firefox stopping an
  // unmute, and the settings panel holding the picture, are not the viewer's
  // pauses.
  function onPause() {
    report();
    saveProgress(false);
    clearBarIdle();
    const b = state.bar;
    const v = state.video;
    if (b && v && state.userPaused && !v.ended && !b.panelOpen && ownChrome() && state.settings.enabled) b.peek(0, true, "pause");
    // A start the page asked for, stopped by the player itself (Dropout's own
    // autoplay giving up as it is held back, say), not by the viewer: again.
    if (v && state.playWanted && !state.userPaused && !held() && !v.ended && !(b && b.panelOpen) && state.playTries < PLAY_RETRIES) {
      state.playTries += 1;
      setTimeout(playIfWanted, PLAY_RETRY_MS);
    }
  }

  // A skip from the remote: ⏪ / ⏩ with the new time, and the bar, for a
  // second after the last one. On a paused video the bar stays, as it does
  // for the pause itself.
  function seekFeedback(by) {
    const v = state.video;
    if (!v || !ownChrome() || !state.settings.enabled) return;
    const b = bar();
    if (!b || b.panelOpen) return;
    const paused = v.paused && !v.ended;
    b.seekFeedback(by, Number(v.currentTime) || 0, SEEK_SHOW_MS, paused ? "pause" : "seek", paused ? 0 : SEEK_SHOW_MS);
  }

  // The bar opened over a playing video closes by itself after BAR_IDLE_MS
  // without a key; each key starts the count again. Paused, or with the
  // settings panel open, it stays.
  function armBarIdle() {
    clearBarIdle();
    const v = state.video;
    if (!state.transport || !v || v.paused || v.ended) return;
    state.barIdleTimer = setTimeout(() => {
      state.barIdleTimer = 0;
      const live = state.video;
      if (!state.transport || !live || live.paused || live.ended || (state.bar && state.bar.panelOpen)) return;
      leaveTransport();
    }, BAR_IDLE_MS);
  }

  function clearBarIdle() {
    if (state.barIdleTimer) clearTimeout(state.barIdleTimer);
    state.barIdleTimer = 0;
  }

  // Back, whichever key: the bar and the title go at once.
  function dropBar() {
    clearBarIdle();
    if (state.transport) leaveTransport();
    if (state.bar) state.bar.endPeek();
  }

  // The show, season, episode and title, from the page (page:info). Without
  // an answer, the player's own title.
  function loadInfo(v) {
    const d = ottData();
    const fallback = { title: d && d.video ? d.video.title : "" };
    state.info = fallback;
    state.infoLoad = send({ type: "page:info" }).then((r) => {
      if (r && r.ok && state.hold === null) setHold({ on: r.hold === true });
      if (state.video !== v) return;
      const has = (n) => typeof n === "number" && Number.isFinite(n);
      state.info = r && r.ok ? {
        series: typeof r.series === "string" ? r.series : "",
        season: has(r.season) ? r.season : null,
        episode: has(r.episode) ? r.episode : null,
        title: (typeof r.title === "string" && r.title) || fallback.title
      } : fallback;
      if (state.bar) state.bar.setInfo(state.info);
    });
    if (state.bar) state.bar.setInfo(state.info);
  }

  // The first time a video plays, its title shows for a moment.
  function titleOnStart(v) {
    if (state.titleShownFor === v || !ownChrome() || !state.settings.enabled) return;
    state.titleShownFor = v;
    const show = () => {
      const b = bar();
      if (b && state.video === v && !v.paused) b.flashTitle(TITLE_MS);
    };
    if (state.infoLoad) state.infoLoad.then(show);
    else show();
  }

  function onSeeked() {
    syncUpNext();
    saveProgress(false);
  }

  // Look up where this video was left, then go there once the player can seek.
  // Start Over pressed before the video was there wins.
  async function prepareResume(v) {
    state.resume = { video: v, at: null, pending: false, resumed: false, told: false, looked: false };
    const looked = () => {
      state.resume.looked = true;
      notePlayedHere();
    };
    if (state.restart) {
      state.restart = false;
      return looked();
    }
    const t = watchTarget();
    if (!t || !History) return looked();
    // The history of the profile watching in this tab, as the page told the
    // background.
    const who = await send({ type: "profile:get" });
    const store = await History.load(API, who && who.ok ? who.profile : 0);
    if (state.video !== v || state.resume.video !== v) return;
    const at = History.resumePoint(store, t.key);
    if (at) {
      state.resume.at = at;
      state.resume.pending = true;
      applyResume();
    }
    looked();
  }

  // Runs on the metadata and once more when playback starts: the player may
  // put the video back to its own start point in between. It never touches
  // paused or muted, so the autoplay and the sound are left as they were.
  function applyResume() {
    const r = state.resume;
    const v = state.video;
    if (!r.pending || !v || r.video !== v || !state.settings.enabled) return;
    const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    if (!duration) return; // not seekable yet; the metadata will call again
    if (r.at >= duration - RESUME_SLACK_S) {
      r.pending = false;
      return;
    }
    if ((Number(v.currentTime) || 0) < r.at - RESUME_SLACK_S) {
      try {
        v.currentTime = r.at;
      } catch (_err) {
        return;
      }
      r.resumed = true;
      if (!r.told) {
        r.told = true;
        send({ type: "player:resumed", at: r.at });
      }
    }
    if (!v.paused) r.pending = false;
  }

  // "Start Over" in the playback panel, and on the details page.
  function startOver() {
    const v = state.video;
    state.resume.pending = false;
    state.resume.resumed = false;
    state.restart = !v;
    if (v) {
      try {
        v.currentTime = 0;
      } catch (_err) { /* nothing to rewind */ }
    }
    leaveTransport();
    report();
    return true;
  }

  // ---------------------------------------------------------------------------
  // the details page
  //
  // The page draws an episode's details page over Dropout's, and the player
  // is loaded underneath: held, so nothing plays (or is heard) until Watch.
  // ---------------------------------------------------------------------------

  function held() {
    return Boolean(state.settings.enabled) && state.hold !== false;
  }

  // A start while held — Dropout's autoplay — is taken straight back.
  function holdBack(v) {
    if (state.hold === null) state.blocked = true;
    state.userPaused = false; // not the viewer's pause: no title, no bar
    try {
      v.pause();
    } catch (_err) { /* it will be paused on the next start */ }
  }

  // The page's word (player:hold, or its answer to page:info):
  //   on       — hold the video (the details page is up);
  //   play     — Watch: play it, from the beginning with `restart`;
  //   gesture  — that was a press of the remote, so the sound may come on.
  // Off without play (a page that does not hold) lets a start that was held
  // back while asking go on.
  function setHold(msg) {
    const m = msg || {};
    if (typeof m.seq === "number") {
      if (m.seq < state.holdSeq) return true; // an older word, arriving late
      state.holdSeq = m.seq;
    }
    const was = state.hold;
    const v = state.video;
    state.hold = Boolean(m.on);
    if (state.hold) {
      state.playWanted = false;
      leaveTransport();
      if (v && !v.paused) holdBack(v);
      report();
      return true;
    }
    if (m.gesture) state.gesture = true;
    if (m.restart) startOver();
    if (m.play || (was === null && state.blocked)) {
      state.playWanted = true;
      state.playTries = 0;
      state.playingSince = 0;
    }
    state.blocked = false;
    playIfWanted();
    report();
    return true;
  }

  // Start what the page asked for. Firefox refusing it with the sound on:
  // muted, then, and the next press turns the sound on.
  function playIfWanted() {
    const v = state.video;
    if (!v || !state.playWanted || held() || !v.paused) return;
    notePlayback(false);
    let p;
    try {
      p = v.play();
    } catch (err) {
      console.warn(LOG, "play() threw:", err && err.message);
      return;
    }
    if (!p || typeof p.catch !== "function") return;
    p.catch((err) => {
      if (!err || err.name !== "NotAllowedError" || v.muted || state.video !== v) return;
      state.autoplayBlocked = true;
      state.unmuteWhenPlaying = true;
      v.muted = true;
      play(v);
    });
  }

  // Whether the page holds the video, asked as soon as this frame is up. The
  // page may not be listening yet, so ask again until it answers; a page that
  // never does (no Leanback there) holds nothing. Once the page has said so
  // itself (player:hold), its word stands.
  function askHold(tries) {
    if (state.hold !== null || !state.settings.enabled) return;
    send({ type: "page:info" }).then((r) => {
      if (state.hold !== null) return;
      if (r && r.ok) setHold({ on: r.hold === true });
      else if ((r && r.error === "Not an episode page") || tries >= HOLD_ASK_TRIES) setHold({ on: false });
      else setTimeout(() => askHold(tries + 1), HOLD_ASK_MS);
    });
  }

  function report() {
    if (state.leaving) return;
    send({ type: "player:state", state: currentState() });
  }

  // Playback has started, which is the first moment turning the sound on can
  // work without costing the autoplay that just succeeded. Held behind the
  // details page, it is stopped instead.
  function onPlay(e) {
    const v = state.video;
    if (v && held()) {
      holdBack(v);
      return;
    }
    if (e && e.type === "playing" && state.playWanted) state.playingSince = Date.now();
    applyResume();
    notePlayedHere();
    if (v && e && e.type === "play") {
      titleOnStart(v);
      if (state.bar) state.bar.endPeek("pause");
      if (state.transport) armBarIdle();
    }
    if (v && state.unmuteWhenPlaying && !state.autoplayBlocked) {
      // A beat after playback starts, so the autoplay is established before we
      // touch the sound; unmuting in the same tick can still be refused.
      setTimeout(() => {
        const cur = state.video;
        if (cur === v && !cur.paused && !cur.ended) applyMutePreference(cur, true);
      }, UNMUTE_SETTLE_MS);
    }
    report();
  }

  // The site may set muted while it is still setting the video up, so apply
  // the preference again once the metadata is in.
  function onLoadedMetadata() {
    applyResume();
    const v = state.video;
    if (v) {
      state.enforceMuteUntil = Date.now() + MUTE_ENFORCE_MS;
      // Only re-asserts a mute, or arms the unmute; it will not unmute a video
      // that has not started, which would stop the autoplay.
      applyMutePreference(v, true);
    }
    playIfWanted();
    report();
  }

  // `dismissed`: the viewer hid the up-next card, so nothing plays next.
  function onEnded() {
    saveProgress(true);
    syncUpNext();
    const d = ottData();
    send({ type: "player:ended", upNext: d ? d.upNext : null, dismissed: state.upNext.dismissed });
    report();
  }

  // Dropout starts videos muted because that is the only way Firefox lets them
  // autoplay. Unmuting therefore has to be done carefully: an unmute without
  // user activation makes Firefox stop the video, and if we simply insist we
  // trade "starts muted" for "does not play at all".
  //
  // So: try it once, and if playback stops as a result, put it straight back
  // and wait for a keypress — by then there is user activation and it sticks.
  // Where the profile allows autoplay with sound (the kiosk case, see
  // docs/targets.md) nothing stops and the sound is on from the first frame.
  function applyMutePreference(v, force) {
    if (!v) return;
    const want = Boolean(state.settings.startMuted);
    if (v.muted === want) return;
    if (want) {
      // Muting is always safe.
      v.muted = true;
      return;
    }
    // **Never unmute without a user gesture.** The site sets muted precisely
    // so Firefox will autoplay; turning the sound on before the page has been
    // interacted with makes Firefox stop the video, and no amount of play()
    // gets it back. So the rule is simple: wait for a keypress. On a remote
    // that is the first button press, and in a profile that allows autoplay
    // with sound (docs/targets.md) hasBeenActive is irrelevant anyway.
    if (!hasUserGesture()) {
      state.unmuteWhenPlaying = true;
      return;
    }
    if (v.paused || v.ended) {
      state.unmuteWhenPlaying = true;
      return;
    }
    if (state.autoplayBlocked && !force) return;
    if (!force && state.adjusted.has(v)) return;
    state.adjusted.add(v);
    state.unmuteWhenPlaying = false;
    v.muted = false;
    // Only worth rescuing if it was actually running when we touched the sound.
    setTimeout(() => revertIfStopped(v), UNMUTE_CHECK_MS);
  }

  // Our own keypresses count, and so does anything the browser has already
  // seen; navigator.userActivation is not in every build, hence the fallback.
  // Firefox tells us outright whether this profile will allow sound without a
  // gesture. When it will, there is nothing to wait for.
  function autoplayWithSoundAllowed() {
    try {
      if (typeof navigator.getAutoplayPolicy !== "function") return false;
      return navigator.getAutoplayPolicy("mediaelement") === "allowed";
    } catch (_err) {
      return false;
    }
  }

  function hasUserGesture() {
    if (state.gesture) return true;
    if (autoplayWithSoundAllowed()) return true;
    try {
      return Boolean(navigator.userActivation && navigator.userActivation.hasBeenActive);
    } catch (_err) {
      return false;
    }
  }

  // Firefox stops a video that unmutes without user activation. This puts it
  // back — and nothing else. A video the *viewer* paused is not a video Firefox
  // stopped, and resuming that one made every button press restart playback.
  function revertIfStopped(v) {
    if (!v.isConnected || !v.paused || v.ended || v.muted) return;
    if (state.userPaused || held()) return;
    // Firefox stopped it because we turned the sound on without a gesture.
    const resume = v.play();
    if (resume && typeof resume.then === "function") {
      resume.catch(() => {
        state.autoplayBlocked = true;
        state.unmuteWhenPlaying = true; // try again on the next keypress
        v.muted = true;
        const muted = v.play();
        if (muted && typeof muted.catch === "function") muted.catch(() => { /* the user's OK will start it */ });
      });
    }
  }

  // Any handled key is a user gesture, which is the moment an unmute will
  // stick. Cheap to attempt, and does nothing once the sound is already on.
  function unmuteOnGesture() {
    const v = state.video;
    if (!v || Boolean(state.settings.startMuted) || !v.muted) return;
    if (v.paused || v.ended) {
      state.unmuteWhenPlaying = true; // nothing to unmute yet; when it plays
      return;
    }
    state.autoplayBlocked = false;
    applyMutePreference(v, true);
  }

  // A click anywhere is a gesture too, and costs nothing to notice.
  function onPointerDown() {
    state.gesture = true;
    unmuteOnGesture();
  }

  // A video you have watched before comes back muted: the site restores its
  // own remembered preference, sometimes well after the metadata has loaded.
  // Hold the setting for a few seconds after the video appears, then stop:
  // anything after that is the user's doing and is left alone.
  function onVolumeChange() {
    const v = state.video;
    if (!v) return;
    // Re-apply while the site is still setting up (it restores a remembered
    // mute for a video you have seen before), but never while Firefox has
    // shown us it will stop playback for it.
    if (!state.autoplayBlocked && Date.now() < state.enforceMuteUntil) applyMutePreference(v, true);
    report();
  }

  // ----- a video that cannot play --------------------------------------------
  //
  // Leanback hides the player's own controls, and with them the player's own
  // word on a video that will not play, so on a TV a failure looked like
  // nothing happening. This frame says so on the picture instead: Firefox's
  // own reason (the media element's error), and, when this Firefox has no
  // H.264 decoder at all (Dropout's videos are H.264), that, which is a
  // matter for the TV's Firefox and not for Dropout. It goes once the video
  // plays.
  const MEDIA_ERRORS = { 2: "MEDIA_ERR_NETWORK", 3: "MEDIA_ERR_DECODE", 4: "MEDIA_ERR_SRC_NOT_SUPPORTED" };
  const H264 = 'video/mp4; codecs="avc1.640028"';

  // Asking Firefox isn't enough: with Fedora's patent-free FFmpeg and its
  // empty OpenH264 stand-in, Firefox says yes to H.264 every way it can be
  // asked and then decodes nothing. So the answer is checked by decoding one
  // real frame: a black 16×16 H.264 High-profile picture, made with
  // `ffmpeg -f lavfi -i color=c=black:s=16x16 -frames:v 1 -c:v libx264
  // -profile:v high -level 1.0 -bsf:v filter_units=remove_types=6`, its
  // setup (SPS and PPS, as an avcC record) and its one frame.
  const H264_SAMPLE = {
    codec: "avc1.64100a",
    setup: "AWQQCv/hABJnZBAKrLvYCIAAAAMAgAAAGQIBAAVo7g8siw==",
    frame: "AAAADmWIhAS//vet34FNwys9"
  };
  const H264_DECODE_MS = 3000;
  let h264Answer = null;  // true, false, or null while not known
  let h264Asked = null;   // the one check, once started

  function bytes(b64) {
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  }

  // What Firefox says when asked: true, false, or null when it can't be asked.
  function saysH264() {
    try {
      const MS = window.MediaSource;
      if (MS && typeof MS.isTypeSupported === "function") return Boolean(MS.isTypeSupported(H264));
    } catch (_err) { /* not asked */ }
    return null;
  }

  // Decodes the sample frame: true when a picture comes out, false when the
  // decoder fails or gives nothing, null when this Firefox has no WebCodecs
  // or the decoder doesn't answer in time.
  function decodesH264() {
    const VD = window.VideoDecoder;
    const Chunk = window.EncodedVideoChunk;
    if (typeof VD !== "function" || typeof Chunk !== "function") return Promise.resolve(null);
    return new Promise((resolve) => {
      let pictures = 0;
      let failed = false;
      let dec = null;
      const done = (answer) => {
        clearTimeout(timer);
        try { if (dec && dec.state !== "closed") dec.close(); } catch (_err) { /* already gone */ }
        resolve(answer);
      };
      const timer = setTimeout(() => done(null), H264_DECODE_MS);
      try {
        dec = new VD({
          output: (picture) => {
            pictures += 1;
            try { picture.close(); } catch (_err) { /* nothing to free */ }
          },
          error: () => { failed = true; }
        });
        dec.configure({ codec: H264_SAMPLE.codec, description: bytes(H264_SAMPLE.setup), codedWidth: 16, codedHeight: 16 });
        dec.decode(new Chunk({ type: "key", timestamp: 0, data: bytes(H264_SAMPLE.frame) }));
        dec.flush().then(
          () => done(!failed && pictures > 0),
          () => done(pictures > 0)
        );
      } catch (_err) {
        done(false);
      }
    });
  }

  // The check, run once per frame. A "no" from Firefox is believed at once;
  // a "yes" is believed only once a frame decodes. With no answer either
  // way, it is asked again next time.
  function checkH264() {
    if (!h264Asked) {
      const said = saysH264();
      h264Asked = (said === false ? Promise.resolve(false) : decodesH264().then((decoded) => (decoded === null ? said : decoded)))
        .then((answer) => answer, () => null)
        .then((answer) => {
          h264Answer = answer;
          if (answer === null) h264Asked = null;
          return answer;
        });
    }
    return h264Asked;
  }

  // The answer so far: true, false, or null while it is not known.
  function canDecodeH264() {
    return h264Answer;
  }

  function errorBox() {
    let box = document.querySelector(".tenfoot-play-error");
    if (box) return box;
    box = document.createElement("div");
    box.className = "tenfoot-play-error";
    box.setAttribute("role", "alert");
    for (const cls of ["tenfoot-play-error-title", "tenfoot-play-error-text", "tenfoot-play-error-said"]) {
      const p = document.createElement("p");
      p.className = cls;
      box.appendChild(p);
    }
    box.hidden = true;
    document.documentElement.appendChild(box);
    return box;
  }

  // `said`: Firefox's own reason, or "" when there is none (no decoder found
  // before anything was tried).
  function showPlayError(said) {
    if (!state.settings.enabled) return;
    const h264 = canDecodeH264();
    const box = errorBox();
    box.querySelector(".tenfoot-play-error-title").textContent = "This video can't play here.";
    box.querySelector(".tenfoot-play-error-text").textContent = h264 === false
      ? "This Firefox has no H.264 video decoder, and Dropout's videos are H.264. Install the video codecs for this computer's Firefox (on Fedora, the full FFmpeg), then try again."
      : "Try again in a moment. If no video plays at all, this computer's Firefox may be missing the video codecs Dropout's videos need.";
    const line = box.querySelector(".tenfoot-play-error-said");
    line.textContent = said ? `Firefox says: ${said}` : "";
    line.hidden = !said;
    box.hidden = false;
  }

  function hidePlayError() {
    const box = document.querySelector(".tenfoot-play-error");
    if (box) box.hidden = true;
  }

  function onMediaError(e) {
    const err = e && e.target && e.target.error;
    if (!err || !MEDIA_ERRORS[err.code]) return; // aborted on purpose, or no error after all
    const said = `${MEDIA_ERRORS[err.code]}${err.message ? ` (${err.message})` : ""}`;
    console.warn(LOG, "the video cannot play:", said, "H.264 decoder:", canDecodeH264());
    showPlayError(said);
    // Shown at once; the words about the decoder follow when the check ends.
    const v = e.target;
    checkH264().then(() => {
      const box = document.querySelector(".tenfoot-play-error");
      if (box && !box.hidden && !playedVideos.has(v)) showPlayError(said);
    });
  }

  // Videos that have played: once one has, the decoder check never puts the
  // box up for it.
  const playedVideos = new WeakSet();
  function onPlayedOnce(e) {
    if (e && e.target) playedVideos.add(e.target);
    hidePlayError();
  }

  function attach(v) {
    if (state.video === v) return;
    if (state.video) detach(state.video);
    state.video = v;
    state.enforceMuteUntil = Date.now() + MUTE_ENFORCE_MS;
    applyMutePreference(v);
    v.addEventListener("play", onPlay);
    v.addEventListener("playing", onPlay);
    v.addEventListener("pause", onPause);
    v.addEventListener("loadedmetadata", onLoadedMetadata);
    v.addEventListener("volumechange", onVolumeChange);
    v.addEventListener("durationchange", report);
    v.addEventListener("ended", onEnded);
    v.addEventListener("timeupdate", onTimeUpdate);
    v.addEventListener("seeked", onSeeked);
    v.addEventListener("error", onMediaError);
    v.addEventListener("playing", onPlayedOnce);
    // No H.264 decoder: nothing Dropout sends will play, so it is said as
    // soon as the check knows, unless the video has played meanwhile.
    checkH264().then((answer) => {
      if (answer !== false || state.video !== v || playedVideos.has(v)) return;
      console.warn(LOG, "this Firefox has no working H.264 video decoder; Dropout's videos will not play");
      showPlayError("");
    });
    state.lastSave = Date.now();
    state.playedHere = null;
    state.titleShownFor = null;
    state.upNext = { shown: false, dismissed: false, siteHidden: false };
    if (state.bar) state.bar.showUpNext(null);
    loadInfo(v);
    prepareResume(v);
    if (held() && !v.paused) holdBack(v);
    playIfWanted();
    report();
  }

  function detach(v) {
    v.removeEventListener("play", onPlay);
    v.removeEventListener("playing", onPlay);
    v.removeEventListener("pause", onPause);
    v.removeEventListener("loadedmetadata", onLoadedMetadata);
    v.removeEventListener("volumechange", onVolumeChange);
    v.removeEventListener("durationchange", report);
    v.removeEventListener("ended", onEnded);
    v.removeEventListener("timeupdate", onTimeUpdate);
    v.removeEventListener("seeked", onSeeked);
    v.removeEventListener("error", onMediaError);
    v.removeEventListener("playing", onPlayedOnce);
    if (state.video === v) state.video = null;
  }

  function checkUpNext() {
    syncUpNext();
    reportOffer();
  }

  // Tell the page when the offer comes or goes (its hints say what OK does).
  function reportOffer() {
    const showing = offerShowing();
    if (showing === state.upNextShowing) return;
    state.upNextShowing = showing;
    report();
  }

  function findVideo() {
    if (state.video && state.video.isConnected) return;
    if (state.video) detach(state.video);
    const v = qs(state.rules.video || "video");
    if (v) attach(v);
  }

  function onMessage(msg, _sender, sendResponse) {
    if (!msg || typeof msg.type !== "string") {
      sendResponse({ ok: false, error: "Invalid message" });
      return false;
    }
    switch (msg.type) {
      case "player:settings":
        sendResponse({ ok: state.settings.enabled ? openSettingsPanel() : false, state: currentState() });
        return false;
      case "player:back":
        // The page's guard caught the remote's back button. Whatever the row or
        // the panel can close, it closes; otherwise the page acts on it.
        sendResponse({ ok: true, consumed: state.settings.enabled ? backLayer() : false, state: currentState() });
        return false;
      case "player:command":
        sendResponse(execute(msg.cmd, msg.by));
        return false;
      case "player:focus":
        sendResponse({ ok: focusPlayer(), state: currentState() });
        return false;
      case "player:hold":
        sendResponse({ ok: setHold(msg), state: currentState() });
        return false;
      case "player:offer":
        state.offerFromPage = Boolean(msg.showing);
        sendResponse({ ok: true, state: currentState() });
        return false;
      default:
        sendResponse({ ok: false, error: "Unknown message" });
        return false;
    }
  }

  async function hello() {
    const d = ottData();
    const r = await send({
      type: "player:hello",
      videoId: d && d.video ? d.video.id : null,
      title: d && d.video ? d.video.title : document.title || "",
      duration: d && d.video ? d.video.duration : 0,
      hasVideo: Boolean(state.video)
    });
    state.registered = Boolean(r && r.ok);
    if (!state.registered) console.warn(LOG, "player frame could not register:", r && r.error);
  }

  async function init() {
    const [settings, rulesReply] = await Promise.all([Settings.load(API), send({ type: "rules:get" })]);
    state.settings = settings;
    applyLook();
    const player = rulesReply && rulesReply.ok && rulesReply.rules && rulesReply.rules.player;
    if (player && typeof player === "object") state.rules = Object.assign({}, DEFAULT_RULES, player);
    Settings.watch(API, (s) => {
      const was = state.settings.enabled;
      const prevOwn = ownChrome();
      state.settings = s;
      applyLook();
      if (prevOwn !== ownChrome()) {
        // Swapping between our chrome and the player's takes effect at once.
        if (ownChrome()) tidyControls();
        else {
          leaveTransport();
          clearStamps();
        }
      }
      if (state.bar) {
        state.bar.setStyle(s);
        state.bar.refresh();
      }
      syncUpNext();
      if (s.enabled !== was) applyEnabled(s.enabled);
      if (s.enabled && !was) askHold(0);
    });
    API.runtime.onMessage.addListener(onMessage);
    window.addEventListener("keydown", onKeyDown, true);
    // A held move's own repeats (nav/repeat.js), used once Accessibility →
    // Remote is changed from its defaults.
    state.repeat = Repeat.createRepeater({
      settings: () => state.settings,
      move: (action) => {
        if (!state.settings.enabled || !Repeat.isCustom(state.settings)) return false;
        const done = dispatch(action);
        if (done && state.transport) armBarIdle();
        return done;
      }
    });
    window.addEventListener("keyup", (e) => state.repeat.keyup(e), true);
    window.addEventListener("popstate", onPopState);
    // The remote's menu button arrives as a ContextMenu key here too; without
    // this, Firefox's own menu would open over the video.
    window.addEventListener("contextmenu", onContextMenu, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("focus", () => { state.focusedAt = performance.now(); });
    // No message on pagehide: a query from a context that is being destroyed
    // is what logs "Actor 'Conduits' destroyed before query 'RuntimeMessage'
    // was resolved" in the parent process. The registry heals itself — the
    // background drops a frame id the first time a relay to it fails, and
    // clears the tab's entry on tabs.onRemoved.
    window.addEventListener("pagehide", () => {
      state.leaving = true;
      leaveTransport();
    });
    // Back to a page Firefox kept in memory: this frame is live again.
    window.addEventListener("pageshow", (e) => {
      if (e.persisted) state.leaving = false;
    });
    // If focus leaves this frame for any reason the row is no longer being
    // driven, and the player's bar must be allowed to hide itself again.
    // Losing the focus is also the moment to note where the video is: the
    // first Back on a video takes the focus to the page, and nothing can be
    // sent once the page is going away.
    window.addEventListener("blur", () => {
      if (state.transport) leaveTransport();
      saveProgress(false);
      state.repeat.end();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        saveProgress(false);
        state.repeat.end();
      }
    });
    applyEnabled(settings.enabled);
    state.observer = new MutationObserver(() => {
      if (state.mutationTimer) return;
      state.mutationTimer = setTimeout(() => {
        state.mutationTimer = 0;
        if (!state.settings.enabled) return;
        findVideo();
        tidyControls();
        checkUpNext();
      }, MUTATION_DEBOUNCE_MS);
    });
    state.observer.observe(root, { childList: true, subtree: true });
    askHold(0);
    await hello();
  }

  init().catch((err) => console.error(LOG, "player script failed to start:", err));
})();
