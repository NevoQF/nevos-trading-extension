// Trading Wrapped page: a loading screen until everything about the year is in, then the story, then the
// full recap. "Skip the wait" starts the story early: the rest keeps loading behind it, and slides and the
// recap are built from whatever has been read when they are shown.
(() => {
  "use strict";

  const L = NteWrappedLoader;
  const D = NteWrappedDom;
  const { full } = D;
  const THUMB_BATCH = 100;
  // Pictures are only ever loaded from Roblox's own image CDN.
  const THUMB_URL = /^https:\/\/[a-z0-9.-]+\.rbxcdn\.com\//i;
  const THUMB_PATHS = {
    Asset: "assets?assetIds=",
    Bundle: "bundles/thumbnails?bundleIds=",
    Avatar: "users/avatar-headshot?userIds=",
    Bust: "users/avatar-bust?userIds=",
  };
  // Roblox answers "Pending" for a picture it has not rendered yet; it is asked once more.
  const THUMB_RETRY_MS = 1500;
  // The loading screen stays at least this long, so it never just flashes by.
  const LOADER_MIN_MS = 2400;
  // A load still going after this long offers "Skip the wait".
  const LOADER_SKIP_AFTER_MS = 5000;
  const LOADER_LEAVE_MS = 620;
  // What the loading screen waits for, listed in this order, with each part's share of the year's fill:
  // the trades (the list, then every trade's details), Rolimons' item values, then what single slides need.
  // Pictures are waited for but not listed.
  const PARTS = [
    { key: "trades", label: "Trades", weight: 0.7 },
    { key: "values", label: "Item values", weight: 0.04 },
    { key: "rolimons", label: "Value history", weight: 0.06 },
    { key: "richest", label: "Top traders", weight: 0.08 },
    { key: "robux", label: "Robux", weight: 0.03 },
    { key: "last_year", label: "Last year", weight: 0.08 },
    { key: "pictures", label: "", weight: 0.05 },
  ];
  const PART_SAYS = { waiting: "waiting", busy: "loading", done: "done", none: "not available" };
  // The list's share of the trades' part of the fill; the details are the rest.
  const LIST_SHARE = 0.3;
  // Pictures are worth a short wait, not a long one.
  const PICTURES_MAX_MS = 4000;
  // Item values the worker could not get are asked for again this often while the page is open.
  const VALUES_RETRY_MS = 10000;
  const PAINT_EVERY_MS = 400;
  const READ_DONE_NOTE_MS = 5000;
  const ETA_WORTH_SAYING_MS = 20000;
  // Goals set on the story's goal slide, by account and year ("<user id>:<year>"); settings shows the
  // running year's progress. A few years are kept, so setting next year's goal never drops this year's.
  const GOALS_KEY = "nte_wrapped_goals";
  const GOALS_KEPT = 6;
  const GOAL_KINDS = new Set(["value", "trades"]);

  const $ = (id) => document.getElementById(id);
  // booting → loading (the loading screen) → story ⇄ recap.
  // Ends: signed_out | empty | failed (nothing could be listed) | forgotten (saved copy deleted).
  let page_state = "";
  // The background read of trade details: idle → reading → done | failed. Shown in the top bar.
  let read_state = "";
  let year = 0;
  let me = null;
  let key = "";
  let record = null;
  // Until Rolimons' item values are in (read_values), every item counts at the RAP Roblox sent with it.
  let value_of = make_value_of(null);
  let info_of = () => null;
  let values_ready = false;
  // Rolimons' richest players (id -> { rank, value, name }), for Big fish; empty until read.
  let richest = new Map();
  let story = null;
  let version = 0;
  let cached_snapshot = { version: -1, value: null };
  let last_pace = null;
  let read_error = "";
  let paint_timer = 0;
  // listed: trades found so far; last_year_rows: last year's trades found so far.
  let gate = { started: 0, list_ready: false, opened: false, timer: 0, listed: 0, last_year_rows: 0 };
  // Each part of the load (PARTS): waiting → busy → done | none (it could not be read). Robux is a part
  // only for the year that is running.
  let parts = new Map();
  let thumb_cache = new Map();
  // year -> goal, for the signed-in account
  let goals = new Map();

  function set_text(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function show_view(name) {
    for (let view of ["loader", "story", "recap", "message"]) $(`w-${view}`).hidden = view !== name;
  }

  function set_page_state(next) {
    if (page_state === next) return;
    page_state = next;
    document.body.dataset.state = next;
    $("w-pause").hidden = next !== "story" || D.reduced_motion();
    $("w-open-recap").hidden = next !== "story";
    $("w-open-story").hidden = next !== "recap";
    $("w-share-open").hidden = next !== "story" && next !== "recap";
    paint_read();
  }

  function set_read_state(next) {
    if (read_state === next) return;
    let was = read_state;
    read_state = next;
    document.body.dataset.read = next;
    paint_read();
    let said = next === "done" && was === "reading" ? `All ${full(L.progress(record).total)} trades read.` : next === "failed" ? "Reading your trades stopped." : "";
    if (said) $("w-read-live").textContent = said;
    if (next === "done" && was === "reading") setTimeout(paint_read, READ_DONE_NOTE_MS, true);
  }

  function eta_text(ms) {
    let minutes = Math.ceil(ms / 60000);
    return minutes <= 1 ? "under a minute left" : `about ${minutes} minutes left`;
  }

  // The top bar line about the background read, with a short form for narrow windows.
  // clear_done hides the "all read" note again.
  function paint_read(clear_done) {
    let chip = $("w-read");
    let on_screen = page_state === "story" || page_state === "recap";
    let text = "";
    let short_text = "";
    if (read_state === "reading") {
      let state = L.progress(record);
      let eta = L.eta_ms(last_pace);
      text = `Reading trades · ${full(state.done)} of ${full(state.total)}${eta > ETA_WORTH_SAYING_MS ? ` · ${eta_text(eta)}` : ""}`;
      short_text = `${full(state.done)}/${full(state.total)}`;
    } else if (read_state === "done" && !chip.hidden && clear_done !== true) {
      text = `All ${full(L.progress(record).total)} trades read`;
      short_text = "All read";
    } else if (read_state === "failed") {
      text = `Reading stopped. ${read_error} Reload to continue.`;
      short_text = "Stopped";
    }
    set_text($("w-read-text"), text);
    chip.title = text;
    if (chip.dataset.short !== short_text) chip.dataset.short = short_text;
    chip.hidden = !text || !on_screen;
  }

  // ---- pictures ---------------------------------------------------------------------------------------
  async function fetch_thumb_urls(kind, ids) {
    for (let i = 0; i < ids.length; i += THUMB_BATCH) {
      let url = `https://thumbnails.roblox.com/v1/${THUMB_PATHS[kind]}${ids.slice(i, i + THUMB_BATCH).join(",")}&size=420x420&format=Png&isCircular=false`;
      let res = await fetch(url, { credentials: "omit" }).catch(() => null);
      let body = res?.ok ? await res.json().catch(() => null) : null;
      for (let row of body?.data || []) {
        // "Blocked" (a banned account) comes with a stand-in address that does not load: no picture,
        // and no point asking again. Any other state is temporary and is asked for once more.
        if (row?.state === "Completed" && THUMB_URL.test(row.imageUrl || "")) thumb_cache.set(`${kind}:${row.targetId}`, row.imageUrl);
        else if (row?.state === "Blocked") thumb_cache.set(`${kind}:${row.targetId}`, "");
      }
    }
  }

  async function fetch_missing_thumbs(keys) {
    let wanted = {};
    for (let thumb_key of keys) {
      let [kind, id] = String(thumb_key).split(":");
      if (!THUMB_PATHS[kind] || !/^\d+$/.test(id) || thumb_cache.has(thumb_key)) continue;
      (wanted[kind] = wanted[kind] || new Set()).add(id);
    }
    await Promise.all(Object.entries(wanted).map(([kind, ids]) => fetch_thumb_urls(kind, [...ids])));
  }

  // Images are marked by the builders (data-thumb="Kind:id"); this finds their addresses and fills them.
  async function fill_images(root) {
    let imgs = [...root.querySelectorAll("img[data-thumb]")];
    let apply = () => {
      for (let img of imgs) {
        let url = thumb_cache.get(img.dataset.thumb);
        if (url && img.getAttribute("src") !== url) img.src = url;
      }
    };
    apply();
    let keys = imgs.map((img) => img.dataset.thumb);
    await fetch_missing_thumbs(keys);
    apply();
    if (keys.every((thumb_key) => thumb_cache.has(thumb_key))) return;
    await new Promise((resolve) => setTimeout(resolve, THUMB_RETRY_MS));
    await fetch_missing_thumbs(keys);
    apply();
  }

  // Fetches the pictures the story will need before their slides come up.
  async function warm_images() {
    let { stats } = snapshot();
    let item_key = (item) => `${item.type === "Bundle" ? "Bundle" : "Asset"}:${item.id}`;
    let trades = [stats.best, stats.worst].filter(Boolean);
    let keys = [
      `Bust:${me.id}`,
      ...stats.partners.top.map((partner) => `Avatar:${partner.id}`),
      ...stats.items.top.map(item_key),
      ...trades.flatMap((trade) => [...trade.gave, ...trade.got].map(item_key)),
    ];
    await fetch_missing_thumbs(keys);
    let urls = [...new Set(keys.map((thumb_key) => thumb_cache.get(thumb_key)).filter(Boolean))];
    await Promise.all(
      urls.map(
        (url) =>
          new Promise((resolve) => {
            let img = new Image();
            img.onload = img.onerror = resolve;
            img.src = url;
          }),
      ),
    );
  }

  const images = {
    fill: (root) => void fill_images(root),
    url: (kind, id) => thumb_cache.get(`${kind}:${id}`) || "",
    // Fetches the addresses of pictures a drawing needs ("Kind:id" keys) that are not known yet.
    ensure: (keys) => fetch_missing_thumbs(keys),
  };

  // ---- numbers ----------------------------------------------------------------------------------------
  // Today's value of a traded item: Rolimons value, else its RAP, else the RAP Roblox sent with the trade.
  function make_value_of(data) {
    let rows = data?.items || {};
    let bundle_ids = data?.bundleIds || null;
    return (item) => {
      let row = rows[item.id];
      // A bundle and an asset can share a number: only use the row when the kinds agree.
      if (row && bundle_ids && !!bundle_ids[item.id] !== (item.type === "Bundle")) row = null;
      let value = Array.isArray(row) ? (Number(row[3]) > 0 ? Number(row[3]) : Number(row[2]) || 0) : 0;
      return value > 0 ? value : Number(item.rap) || 0;
    };
  }

  // A year's value line only when Rolimons' history reaches back to its start (within a week); a line
  // that begins in October would make the year look like its last few months.
  const JOURNEY_START_SLACK_S = 7 * 24 * 60 * 60;
  function whole_journey(points, of_year) {
    let journey = NteWrappedStats.journey(points, of_year);
    return journey && journey.start.t <= Date.UTC(of_year, 0, 1) / 1000 + JOURNEY_START_SLACK_S ? journey : null;
  }

  // What Rolimons says about a traded item: name, demand (-1 none … 4 amazing), projected, hyped, rare.
  function make_info_of(data) {
    let rows = data?.items || {};
    let bundle_ids = data?.bundleIds || null;
    return (item) => {
      let row = rows[item.id];
      if (row && bundle_ids && !!bundle_ids[item.id] !== (item.type === "Bundle")) row = null;
      if (!Array.isArray(row)) return null;
      return { name: String(row[0] || ""), demand: Number(row[5]), projected: Number(row[7]) === 1, hyped: Number(row[8]) === 1, rare: Number(row[9]) === 1 };
    };
  }

  // Everything the slides and the recap show, worked out from what has been read so far.
  function snapshot() {
    if (cached_snapshot.version === version) return cached_snapshot.value;
    let rolimons = record.rolimons;
    // by_rap: the item values are not in, so every item counts at its RAP and the slides say so.
    let stats = { ...NteWrappedStats.compute(L.loaded_trades(record), value_of, { info_of, richest }), by_rap: !values_ready };
    let value = {
      stats,
      journey: NteWrappedStats.journey(rolimons?.points, year),
      milestones: NteWrappedStats.milestones(rolimons?.badges, year),
      rolimons,
      // Copies held now by item ("Asset:id" or "Bundle:id"), from Rolimons; null when it was not read.
      holdings: rolimons?.holdings || null,
      // The copies held longest and since when (Rolimons), or null.
      held: rolimons?.held || null,
      // Last year from its trade list, and its value line; null until read.
      last_year: record.last_year?.year === year - 1 ? record.last_year : null,
      last_journey: whole_journey(rolimons?.points, year - 1),
      // Robux in and out over the last 12 months; only for the year that is running now.
      robux: year === new Date().getFullYear() ? record.robux?.totals || null : null,
      signature: NteWrappedStats.signature(stats),
      list_capped: record.list_capped === true,
    };
    cached_snapshot = { version, value };
    return value;
  }

  // ---- views ------------------------------------------------------------------------------------------
  function show_message(state, title, copy, action) {
    set_page_state(state);
    story?.destroy();
    story = null;
    clearInterval(gate.timer);
    $("w-message-title").textContent = title;
    $("w-message-copy").textContent = copy;
    let link = $("w-message-action");
    link.hidden = !action;
    if (action) {
      link.textContent = action.label;
      link.href = action.href;
      if (action.new_tab) {
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
    }
    show_view("message");
  }

  function show_signed_out() {
    show_message("signed_out", "You're signed out of Roblox", "Sign in to Roblox in this browser, then reload this page.", {
      label: "Open Roblox",
      href: "https://www.roblox.com/login",
      new_tab: true,
    });
  }

  function start_story() {
    story?.destroy();
    story = NteWrappedStory.create({
      host: $("w-slides"),
      segments: $("w-segments"),
      slides: NteWrappedSlides.LIST,
      ctx,
      nav: { prev: $("w-nav-prev"), next: $("w-nav-next") },
      on_pause: (paused) => {
        let button = $("w-pause");
        set_text(button.querySelector(".w-ctl-label"), paused ? "Play" : "Pause");
        button.dataset.paused = String(paused);
      },
      on_slide: (slide_key, index) => {
        document.body.dataset.slide = slide_key;
        if (index > 0) $("w-hint").classList.add("is-used");
      },
      on_share: (slide_key) => open_share({ subject: slide_key }),
    });
    set_page_state("story");
    show_view("story");
    story.start(0);
  }

  // Also called while the recap is up (the read ended, or "Refresh the numbers"): then the tiles are
  // swapped in place, without the entrance, and keyboard focus stays in the tile it was in.
  function open_recap() {
    let grid = $("w-recap-grid");
    let rebuilding = page_state === "recap";
    let focused_tile = rebuilding ? document.activeElement?.closest?.(".w-box")?.dataset.tile : "";
    story?.set_active(false);
    NteWrappedRecap.render(grid, snapshot(), ctx, { instant: rebuilding });
    $("w-recap-refresh")?.addEventListener("click", open_recap);
    if (!rebuilding) window.scrollTo(0, 0);
    set_page_state("recap");
    show_view("recap");
    if (focused_tile) grid.querySelector(`.w-box[data-tile="${focused_tile}"] :is(a, button)`)?.focus({ preventScroll: true });
  }

  // A goal as saved, or null when what is stored is not one.
  function read_goal(raw) {
    if (!raw || typeof raw !== "object") return null;
    let year_ok = Number.isInteger(raw.year) && raw.year >= 2020 && raw.year <= 2100;
    let target = Number(raw.target);
    if (!year_ok || !GOAL_KINDS.has(raw.kind) || !(target > 0 && target < 1e13) || !(Number(raw.user_id) > 0)) return null;
    return { year: raw.year, kind: raw.kind, target, from: Math.max(0, Number(raw.from) || 0), set_at: Number(raw.set_at) || 0, user_id: Number(raw.user_id) };
  }

  async function saved_goals() {
    let saved = await chrome.storage.local.get(GOALS_KEY).catch(() => ({}));
    let map = saved?.[GOALS_KEY];
    return map && typeof map === "object" && !Array.isArray(map) ? map : {};
  }

  async function load_goals() {
    goals = new Map();
    for (let raw of Object.values(await saved_goals())) {
      let one = read_goal(raw);
      if (one && one.user_id === Number(me.id)) goals.set(one.year, one);
    }
  }

  // The share sheet pauses the story while it is open. subject: "year" (the card), a slide key, or
  // "compare"; from the top bar it starts on the year and offers the slide on screen as well.
  function open_share(options = {}) {
    story?.hold("share", true);
    let on_screen = page_state === "story" ? story?.def() : null;
    NteWrappedShare.open(ctx, {
      subject: options.subject || "year",
      slide: options.subject && options.subject !== "year" && options.subject !== "compare" ? NteWrappedSlides.LIST.find((def) => def.key === options.subject) : on_screen?.picture ? on_screen : null,
      on_close: () => story?.hold("share", false),
    });
  }

  const ctx = {
    get year() {
      return year;
    },
    get me() {
      return me;
    },
    product_name: typeof nte_product_name === "function" ? nte_product_name() : "Nevos Trading Extension",
    logo_url: chrome.runtime.getURL("assets/icons/logo128.png"),
    // Set by the item slide once its quiz is answered, so a replay does not ask again.
    quiz_done: false,
    // A goal for next year is offered on the latest recap only.
    get goal_can_set() {
      return year === NteWrappedStats.wrapped_year();
    },
    goal_for: (goal_year) => goals.get(goal_year) || null,
    async set_goal(next) {
      let one = read_goal({ ...next, user_id: Number(me.id) });
      if (!one) return;
      goals.set(one.year, one);
      let map = await saved_goals();
      map[`${one.user_id}:${one.year}`] = one;
      let kept = Object.entries(map)
        .sort((a, b) => (Number(b[1]?.year) || 0) - (Number(a[1]?.year) || 0))
        .slice(0, GOALS_KEPT);
      await chrome.storage.local.set({ [GOALS_KEY]: Object.fromEntries(kept) }).catch(() => {});
    },
    value_of: (item) => value_of(item),
    info_of: (item) => info_of(item),
    // An item's name from Rolimons by its key ("Asset:id" | "Bundle:id"), for items not in any trade.
    item_from_key(key) {
      let [type, id] = String(key || "").split(":");
      let item = { id: String(id || ""), type: type === "Bundle" ? "Bundle" : "Asset", name: "" };
      item.name = info_of(item)?.name || "";
      return item;
    },
    snapshot,
    images,
    // You, and someone to compare with, as the head-to-head picture draws them.
    me_person() {
      let shot = snapshot();
      return { id: me.id, name: me.name, journey: shot.journey, rank: shot.rolimons?.rank || 0 };
    },
    async compare(query) {
      let res = await L.send({ type: "wrapped_friend", query, since_s: Date.UTC(year, 0, 1) / 1000 });
      if (!res?.ok) return { ok: false, error: res?.error || "network" };
      return { ok: true, person: { id: res.user.id, name: res.user.name, journey: NteWrappedStats.journey(res.rolimons?.points, year), rank: Number(res.rolimons?.rank) || 0 } };
    },
    open_recap,
    open_share,
    replay: start_story,
  };

  // ---- loading screen ---------------------------------------------------------------------------------
  function loader_say(step, detail) {
    set_text($("w-loader-step"), step);
    set_text($("w-loader-detail"), detail || "");
  }

  function loader_fill(share) {
    $("w-loader-fill").style.setProperty("--fill", `${Math.round(Math.min(1, Math.max(0, share)) * 100)}%`);
  }

  function setup_parts() {
    let list = $("w-loader-parts");
    for (let part of PARTS) {
      if (part.key === "robux" && year !== new Date().getFullYear()) continue;
      parts.set(part.key, "waiting");
      if (!part.label) continue;
      let item = D.el("li", "w-loader-part", [D.el("span", "w-loader-mark"), part.label, D.el("span", "w-sr", `: ${PART_SAYS.waiting}`)]);
      item.dataset.part = part.key;
      item.dataset.state = "waiting";
      list.append(item);
    }
  }

  function part_open(name) {
    let state = parts.get(name);
    return state === "waiting" || state === "busy";
  }

  function set_part(name, state) {
    if (!parts.has(name) || parts.get(name) === state) return;
    parts.set(name, state);
    let item = $("w-loader-parts").querySelector(`[data-part="${name}"]`);
    if (item) {
      item.dataset.state = state;
      set_text(item.querySelector(".w-sr"), `: ${PART_SAYS[state]}`);
    }
    if (page_state === "loading") paint_loader();
    check_gate();
  }

  function trades_share() {
    if (!gate.list_ready) return Math.min(LIST_SHARE, 0.04 + gate.listed / 6000);
    let read = L.progress(record);
    return LIST_SHARE + (1 - LIST_SHARE) * (read.total ? read.done / read.total : 1);
  }

  // How far the whole load is, 0..1: each part by its weight, the trades by how many are found and read.
  function loader_share() {
    let total = 0;
    let done = 0;
    for (let part of PARTS) {
      if (!parts.has(part.key)) continue;
      total += part.weight;
      done += part.weight * (!part_open(part.key) ? 1 : part.key === "trades" ? trades_share() : 0);
    }
    return total ? done / total : 0;
  }

  // Once the list is in, the line under the year names the first part still loading.
  function loader_status() {
    if (part_open("trades")) {
      let read = L.progress(record);
      let eta = L.eta_ms(last_pace);
      return ["Reading your trades", `${full(read.done)} of ${full(read.total)}${eta > ETA_WORTH_SAYING_MS ? ` · ${eta_text(eta)}` : ""}`];
    }
    if (part_open("values")) return ["Getting item values", "From Rolimons"];
    if (part_open("rolimons")) return ["Getting your value history", "From your Rolimons profile"];
    if (part_open("richest")) return ["Finding the top traders", "Rolimons' top 1,000"];
    if (part_open("robux")) return ["Adding up your Robux", ""];
    if (part_open("last_year")) return ["Looking back at last year", gate.last_year_rows ? `${full(gate.last_year_rows)} trades so far` : ""];
    if (part_open("pictures")) return ["Loading pictures", ""];
    return ["Ready", ""];
  }

  function paint_loader() {
    loader_fill(loader_share());
    if (gate.list_ready) loader_say(...loader_status());
  }

  function leave_loader() {
    gate.opened = true;
    clearInterval(gate.timer);
    loader_fill(1);
    void warm_images();
    // The page may have reached an end state (signed out) while the loading screen was leaving.
    let begin = () => {
      if (page_state !== "loading") return;
      if (location.hash === "#recap") open_recap();
      else start_story();
    };
    if (D.reduced_motion()) return begin();
    $("w-loader").classList.add("is-leaving");
    setTimeout(begin, LOADER_LEAVE_MS);
  }

  // Opens the story once every part is in and the loading screen has been up a moment. A load still
  // going after a few seconds offers to start without the rest.
  function check_gate() {
    if (gate.opened || page_state !== "loading" || !gate.list_ready) return;
    let waited = Date.now() - gate.started;
    if ([...parts.keys()].some(part_open)) {
      if (waited >= LOADER_SKIP_AFTER_MS) $("w-loader-skip").hidden = false;
      return;
    }
    if (waited >= LOADER_MIN_MS) leave_loader();
  }

  function skip_wait() {
    if (!gate.opened && page_state === "loading" && gate.list_ready) leave_loader();
  }

  // ---- loading ----------------------------------------------------------------------------------------
  function schedule_paint() {
    if (paint_timer) return;
    paint_timer = setTimeout(() => {
      paint_timer = 0;
      paint_read();
      if (page_state === "loading") paint_loader();
    }, PAINT_EVERY_MS);
  }

  async function read_details() {
    set_read_state("reading");
    try {
      let complete = await L.load_details(key, record, {
        is_seen: () => !document.hidden,
        is_cancelled: () => page_state === "forgotten",
        on_trade: (id, pace) => {
          version += 1;
          last_pace = pace;
          schedule_paint();
        },
      });
      version += 1;
      set_read_state(complete ? "done" : "idle");
      // A slide on screen, or a picture in the share sheet, built from part of the year is built again
      // with all of it.
      if (complete && page_state === "story") story?.refresh();
      if (complete) NteWrappedShare.refresh();
    } catch (err) {
      if (err?.signed_out) return show_signed_out();
      read_error = err?.message || "Roblox did not answer.";
      set_read_state("failed");
    }
    // Whoever is reading the recap gets the final numbers without asking.
    if (page_state === "recap") open_recap();
  }

  // Each part says it is done only once its data is in place, so a story it opens has that data. After
  // "Skip the wait" each one shows up on its slide when it lands.
  // The worker tries for a while before it answers without item values. The page then keeps asking, and
  // what is on screen is built again with the values when they come.
  async function read_values() {
    set_part("values", "busy");
    while (["loading", "story", "recap"].includes(page_state)) {
      let data = await L.send("getData");
      if (data?.items && Object.keys(data.items).length) {
        value_of = make_value_of(data);
        info_of = make_info_of(data);
        values_ready = true;
        version += 1;
        set_part("values", "done");
        if (page_state === "story") story?.refresh();
        if (page_state === "recap") open_recap();
        NteWrappedShare.refresh();
        return;
      }
      set_part("values", "none");
      await L.sleep(VALUES_RETRY_MS);
    }
  }

  async function read_rolimons() {
    set_part("rolimons", "busy");
    let had = record.rolimons?.at || 0;
    await L.load_rolimons(record, me.id, year).catch(() => null);
    version += 1;
    // A fresh copy is saved now: the trade read may already be over, or may have nothing to do.
    if ((record.rolimons?.at || 0) !== had) void L.write_record(key, record);
    set_part("rolimons", record.rolimons ? "done" : "none");
  }

  // Roblox's totals cover the last 12 months, which only line up with the year that is running.
  async function read_robux() {
    if (!parts.has("robux")) return;
    set_part("robux", "busy");
    let had = record.robux?.at || 0;
    await L.load_robux(record).catch(() => null);
    version += 1;
    if ((record.robux?.at || 0) !== had) void L.write_record(key, record);
    set_part("robux", record.robux ? "done" : "none");
  }

  async function read_richest() {
    set_part("richest", "busy");
    richest = await L.load_richest().catch(() => richest);
    version += 1;
    set_part("richest", richest.size ? "done" : "none");
  }

  // Last year's list shares Roblox's minute with the trades page, so it waits for this year's details.
  async function read_last_year() {
    set_part("last_year", "busy");
    let had = record.last_year;
    await L.load_last_year(record, year, me.id, {
      is_cancelled: () => page_state === "forgotten",
      on_page: (count) => {
        gate.last_year_rows = count;
        schedule_paint();
      },
    }).catch(() => null);
    if (record.last_year !== had) {
      version += 1;
      void L.write_record(key, record);
    }
    set_part("last_year", record.last_year?.year === year - 1 ? "done" : "none");
  }

  // The pictures the story opens with, loaded behind the loading screen but never waited on for long.
  async function read_pictures() {
    set_part("pictures", "busy");
    await Promise.race([warm_images().catch(() => null), new Promise((resolve) => setTimeout(resolve, PICTURES_MAX_MS))]);
    set_part("pictures", "done");
  }

  async function read_list() {
    loader_say("Finding your trades", "");
    await L.load_list(year, record, {
      on_list: (count) => {
        gate.listed = count;
        loader_say("Finding your trades", `${full(count)} so far`);
        loader_fill(loader_share());
      },
      on_wait: (ms) => loader_say("Roblox asked for a pause", `Continuing in ${Math.round(ms / 1000)} seconds`),
    }).catch((err) => {
      // Roblox did not answer: the list saved on an earlier visit still makes a recap.
      if (err?.signed_out || !record.list.length) throw err;
    });
    version += 1;
  }

  function selected_year() {
    let this_year = new Date().getFullYear();
    let asked = Number(new URLSearchParams(location.search).get("year"));
    return asked === this_year || asked === this_year - 1 ? asked : NteWrappedStats.wrapped_year();
  }

  function render_years() {
    let now = new Date();
    let this_year = now.getFullYear();
    for (let option of [this_year - 1, this_year]) {
      // Before November the running year is far from over; say so.
      let label = option === this_year && now.getMonth() < 10 ? `${option} so far` : String(option);
      let link = D.el("a", `w-year${option === year ? " is-active" : ""}`, label);
      link.href = `?year=${option}`;
      if (option === year) link.setAttribute("aria-current", "page");
      $("w-years").append(link);
    }
  }

  // A fine film grain over the backdrop, drawn once.
  function paint_grain() {
    let canvas = document.createElement("canvas");
    canvas.width = canvas.height = 160;
    let g = canvas.getContext("2d");
    let pixels = g.createImageData(160, 160);
    for (let i = 0; i < pixels.data.length; i += 4) {
      let shade = Math.floor(Math.random() * 255);
      pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = shade;
      pixels.data[i + 3] = 22;
    }
    g.putImageData(pixels, 0, 0);
    $("w-grain").style.backgroundImage = `url(${canvas.toDataURL("image/png")})`;
  }

  function setup_page() {
    year = selected_year();
    document.title = `Trading Wrapped ${year}`;
    $("w-logo").src = chrome.runtime.getURL("assets/icons/logo64.png");
    set_text($("w-brand-year"), String(year));
    set_text($("w-loader-ghost"), String(year));
    set_text($("w-loader-fill"), String(year));
    render_years();
    setup_parts();
    paint_grain();
    $("w-loader-skip-btn").addEventListener("click", skip_wait);
    $("w-pause").addEventListener("click", () => story?.toggle_pause());
    $("w-open-recap").addEventListener("click", open_recap);
    $("w-open-story").addEventListener("click", start_story);
    $("w-share-open").addEventListener("click", open_share);
    $("w-nav-prev").addEventListener("click", () => story?.prev());
    $("w-nav-next").addEventListener("click", () => story?.next());
    // The slides and the recap keep clear of the top bar, whatever height it wraps to.
    let chrome_bar = $("w-chrome");
    let measure_bar = () => document.documentElement.style.setProperty("--chrome-h", `${Math.ceil(chrome_bar.getBoundingClientRect().height)}px`);
    measure_bar();
    if (typeof ResizeObserver === "function") new ResizeObserver(measure_bar).observe(chrome_bar);
    document.addEventListener("keydown", (event) => {
      // With the share sheet open, Escape belongs to it.
      if (event.key === "Escape" && page_state === "story" && !document.querySelector("dialog[open]")) open_recap();
    });
    $("w-forget").addEventListener("click", async () => {
      await L.delete_record(key);
      show_message("forgotten", "Saved copy deleted", `Your ${year} trades are no longer stored by this page. Reload it to read them from Roblox again.`, {
        label: "Reload",
        href: location.href,
      });
    });
  }

  async function main() {
    setup_page();
    set_page_state("loading");
    show_view("loader");
    gate.started = Date.now();
    loader_say("Getting ready", "");
    me = (await L.send({ type: "wrapped_me" }))?.user;
    if (!me?.id) return show_signed_out();
    key = `${me.id}:${year}`;
    record = await L.read_record(key);
    await load_goals();
    set_part("trades", "busy");
    void read_values();
    void read_rolimons();
    void read_robux();
    void read_richest();
    try {
      await read_list();
    } catch (err) {
      if (err?.signed_out) return show_signed_out();
      return show_message("failed", "Couldn't read your trades", `${err?.message || "Roblox did not answer."} Reload this page to try again.`, {
        label: "Reload",
        href: location.href,
      });
    }
    if (!L.progress(record).total) {
      return show_message("empty", `No completed trades in ${year}`, "Trades you complete show up here once they are done.");
    }
    gate.list_ready = true;
    paint_loader();
    gate.timer = setInterval(check_gate, 200);
    await read_details();
    if (page_state === "signed_out") return;
    set_part("trades", read_state === "failed" ? "none" : "done");
    void read_pictures();
    await read_last_year();
  }

  main();
})();
