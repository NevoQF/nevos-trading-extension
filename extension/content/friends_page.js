// Friends, followers and friend requests: every card shows that person's value under their name, without
// a click. The numbers are Rolimons', so they never spend the account's trade budget. Cards on screen (or
// just below it) are asked for together: one call to our server, which looks a page of players up through
// its proxy pool and keeps the answers for everyone. Players the server can't answer fall back to the
// worker's own Rolimons lookup, which runs one at a time with back-off.
//
// Roblox reuses the cards when the list changes page, so each value row remembers whose value it shows:
// a row on a card that now shows someone else starts over, and an answer that arrives after the card
// changed hands is dropped.
(() => {
  const style_id = "nte-friends-value-style";
  const option_name = "Values on User Pages";
  // Rolimons asked the extension to slow down: ask again this much later, a few times, then give up.
  const BUSY_RETRY_MS = 20000;
  const BUSY_RETRIES = 6;
  // As long as the worker keeps a player lookup.
  const RESULT_TTL_MS = 15 * 60 * 1000;
  // Cards this far below the window are looked up before they scroll in.
  const LOOKAHEAD = "300px";
  // The most players one server call takes, and how long cards gather before it goes out.
  const BATCH_MAX = 30;
  const BATCH_DELAY_MS = 120;
  // The server answers what it finished within its deadline; the rest is asked again this much later,
  // a few times, before the worker's own lookup takes over.
  const SERVER_RETRY_MS = 1500;
  const SERVER_RETRIES = 2;
  const LABELS = {
    loading: "Loading value",
    busy: "Waiting for Rolimons",
    none: "No limiteds",
    private: "Inventory private",
    terminated: "Account terminated",
    error: "Value unavailable",
  };

  // user id -> { kind: "value" | "none" | "private" | "terminated", value, at }. Only final answers.
  const results = new Map();
  // user id -> { promise, resolve, tries }: a value asked for and not answered yet
  const waiting = new Map();
  // user ids for the next server call
  const queue = new Set();
  let flush_timer = 0;
  let enabled = false;
  let sync_timer = null;
  let watcher = null;

  function send_message(msg) {
    return new Promise((resolve) => {
      try {
        const result = chrome.runtime.sendMessage(msg, (response) => {
          // Read, so a message nobody answers (LITE has no server lookup) isn't logged as unchecked.
          resolve(chrome.runtime.lastError ? null : response);
        });
        if (result && typeof result.then === "function") {
          result.then(resolve, () => resolve(null));
        }
      } catch {
        resolve(null);
      }
    });
  }

  function get_option(name) {
    return new Promise((resolve) => {
      chrome.storage.local.get([name], (result) => {
        resolve(result?.[name]);
      });
    });
  }

  function commafy(num) {
    return Math.round(Number(num) || 0)
      .toString()
      .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function is_friends_value_view() {
    const hash = String(location.hash || "").toLowerCase();
    const path = String(location.pathname || "").toLowerCase();
    if (!/\/users(?:\/\d+)?\/friends\/?$/i.test(path)) return false;
    if (/^#!\/?(friends|following|followers|trusted-friends)$/i.test(hash))
      return true;
    if (/friend-requests/i.test(hash)) return true;
    return (
      /\/users\/friends\/?$/i.test(path) &&
      (!hash || hash === "#" || hash === "#!")
    );
  }

  // The worker's answer as what the card shows. "busy" (Rolimons is pacing us) and "error" are asked again.
  function read_answer(res) {
    const at = Date.now();
    if (!res?.ok) return { kind: res?.error === "rate_limited" ? "busy" : "error", at };
    if (res.terminated) return { kind: "terminated", at };
    if (res.privacy_enabled) return { kind: "private", at };
    const value = Math.max(0, Number(res.value) || 0);
    return { kind: value > 0 ? "value" : "none", value, at };
  }

  // A server answer for one player, or null when the server has none for them (yet).
  function read_server_answer(res, user_id) {
    const key = String(user_id);
    const at = Date.now();
    const flag = res?.flags?.[key];
    if (flag === "terminated" || flag === "private") return { kind: flag, at };
    if (res?.players?.[key] == null) return null;
    const value = Math.max(0, Number(res.values?.[key]) || 0);
    return { kind: value > 0 ? "value" : "none", value, at };
  }

  function settle(user_id, result) {
    if (result.kind !== "busy" && result.kind !== "error") results.set(user_id, result);
    const entry = waiting.get(user_id);
    if (!entry) return;
    waiting.delete(user_id);
    entry.resolve(result);
  }

  // The worker's own lookup, for players the server could not answer.
  function ask_worker(user_id) {
    send_message({ type: "rolimons_player_info", user_id: String(user_id) })
      .then(read_answer, () => ({ kind: "error" }))
      .then((result) => settle(user_id, result));
  }

  function enqueue(user_id) {
    queue.add(user_id);
    if (!flush_timer) flush_timer = setTimeout(flush, BATCH_DELAY_MS);
  }

  async function flush() {
    flush_timer = 0;
    const ids = [...queue].slice(0, BATCH_MAX);
    for (const id of ids) queue.delete(id);
    if (queue.size) flush_timer = setTimeout(flush, BATCH_DELAY_MS);
    const res = await send_message({ type: "getPlayerAdTiers", ids: ids.map(String) });
    // No usable answer (server down, blocked, the extension was reloaded, or the call gave up part way): the
    // players it didn't answer go to the worker's Rolimons lookup at once instead of waiting on the server again.
    const usable = !!res?.ok;
    const server_failed = !usable || res.partial === true;
    for (const id of ids) {
      const entry = waiting.get(id);
      if (!entry) continue;
      // Answers the server did give (from its cache) are used even when the rest of the call gave up.
      const answer = usable ? read_server_answer(res, id) : null;
      if (answer) {
        settle(id, answer);
        continue;
      }
      // Answered with no value (the server's Rolimons lookup failed): no point asking it again soon.
      const gave_up = server_failed || res.players?.[String(id)] === null;
      entry.tries += 1;
      if (gave_up || entry.tries > SERVER_RETRIES) ask_worker(id);
      else setTimeout(() => waiting.has(id) && enqueue(id), SERVER_RETRY_MS);
    }
  }

  // The value for one player: saved, or asked for with the next server call.
  function lookup(user_id) {
    const saved = results.get(user_id);
    if (saved && Date.now() - saved.at < RESULT_TTL_MS) return Promise.resolve(saved);
    const asked = waiting.get(user_id);
    if (asked) return asked.promise;
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    waiting.set(user_id, { promise, resolve, tries: 0 });
    enqueue(user_id);
    return promise;
  }

  function paint(row, result) {
    const label = row.firstElementChild;
    row.dataset.state = result.kind;
    label.replaceChildren();
    if (result.kind === "loading" || result.kind === "busy") {
      const spinner = document.createElement("span");
      spinner.className = "nte-friend-value-spinner";
      spinner.setAttribute("aria-hidden", "true");
      label.append(spinner);
    }
    label.append(result.kind === "value" ? `Value ${commafy(result.value)}` : LABELS[result.kind]);
  }

  function owner_of(row) {
    return Number(row.dataset.userId) || 0;
  }

  // Asks for the value of the user the row belongs to, and paints the answer only if the row still
  // belongs to them when it arrives.
  async function load(row, tries = 0) {
    const user_id = owner_of(row);
    if (!user_id) return;
    row.dataset.asked = "1";
    const saved = results.get(user_id);
    if (!saved || Date.now() - saved.at >= RESULT_TTL_MS) paint(row, { kind: tries ? "busy" : "loading" });
    const result = await lookup(user_id).catch(() => ({ kind: "error" }));
    if (!row.isConnected || owner_of(row) !== user_id) return;
    if (result.kind === "busy" && tries >= BUSY_RETRIES) return paint(row, { kind: "error" });
    paint(row, result);
    if (result.kind !== "busy") return;
    setTimeout(() => {
      if (row.isConnected && owner_of(row) === user_id) void load(row, tries + 1);
    }, BUSY_RETRY_MS);
  }

  function inject_styles() {
    if (document.getElementById(style_id)) return;
    const style = document.createElement("style");
    style.id = style_id;
    style.textContent = `
      /* Roblox floats the cards, which only line up at equal heights. The value makes some cards taller,
         so a card could catch on its neighbour and leave a hole; flex rows keep them in order. */
      .friends-content > ul.avatar-cards:has(.nte-friend-value-row){display:flex;flex-wrap:wrap}
      .friends-content > ul.avatar-cards:has(.nte-friend-value-row)::before,
      .friends-content > ul.avatar-cards:has(.nte-friend-value-row)::after{display:none}
      .nte-friend-value-row{margin-top:4px}
      .nte-friend-value{
        display:inline-flex;align-items:center;gap:6px;max-width:100%;
        padding:3px 9px;border-radius:999px;border:1px solid rgba(160,160,160,.35);
        font-size:12px;line-height:1.25;white-space:normal;text-align:left
      }
      .nte-friend-value-row[data-state="value"] .nte-friend-value{font-weight:600;color:#67e8f9;border-color:rgba(103,232,249,.45)}
      .light-theme .nte-friend-value-row[data-state="value"] .nte-friend-value{color:#0891b2;border-color:rgba(8,145,178,.4)}
      .nte-friend-value-row:is([data-state="none"],[data-state="private"],[data-state="terminated"],[data-state="error"]) .nte-friend-value{opacity:.72}
      .nte-friend-value-spinner{
        display:inline-block;width:12px;height:12px;flex:0 0 12px;border-radius:50%;
        border:2px solid rgba(160,160,160,.45);border-top-color:#67e8f9;
        animation:nte-friend-value-spin .7s linear infinite
      }
      .light-theme .nte-friend-value-spinner{border-color:rgba(80,80,80,.25);border-top-color:#0891b2}
      @keyframes nte-friend-value-spin{to{transform:rotate(360deg)}}
      @media (prefers-reduced-motion:reduce){.nte-friend-value-spinner{animation-duration:2.4s}}
    `;
    document.head.appendChild(style);
  }

  function get_friend_request_cards() {
    // Friend requests has two sections now (trusted requests first), so take cards from both.
    return [...document.querySelectorAll(".friends-content > ul.avatar-cards > li.avatar-card")];
  }

  // Roblox dropped the card's "..." menu, so the value sits under the name.
  function find_card_caption(card) {
    return card.querySelector(".avatar-card-caption");
  }

  // The value row for the user the card shows now: kept if it is theirs, made fresh otherwise.
  // Returns [row, made].
  function card_row(card) {
    const user_id = parseInt(card.id, 10);
    const caption = find_card_caption(card);
    if (!user_id || !caption) return [null, false];
    let row = caption.querySelector(".nte-friend-value-row");
    if (row && owner_of(row) === user_id) return [row, false];
    row?.remove();
    row = document.createElement("div");
    row.className = "nte-friend-value-row";
    row.dataset.userId = String(user_id);
    const label = document.createElement("span");
    label.className = "nte-friend-value";
    label.title = "Total value of their limiteds, from Rolimons";
    row.appendChild(label);
    caption.appendChild(row);
    paint(row, results.get(user_id) || { kind: "loading" });
    return [row, true];
  }

  // Looks a card up once it comes near the window. Watching a card again reports where it is right
  // away, which is how a card that changed hands on screen gets its new value.
  function watch(card) {
    if (!watcher) {
      watcher = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const row = entry.target.querySelector(".nte-friend-value-row");
            if (row && !row.dataset.asked) void load(row);
          }
        },
        { rootMargin: LOOKAHEAD },
      );
    }
    watcher.unobserve(card);
    watcher.observe(card);
  }

  function cleanup() {
    watcher?.disconnect();
    watcher = null;
    for (const item of document.querySelectorAll(".nte-friend-value-row")) {
      item.remove();
    }
  }

  function sync_cards() {
    if (!enabled || !is_friends_value_view()) {
      cleanup();
      return;
    }
    inject_styles();
    for (const card of get_friend_request_cards()) {
      const [row, made] = card_row(card);
      if (row && made) watch(card);
    }
  }

  function schedule_sync() {
    clearTimeout(sync_timer);
    sync_timer = setTimeout(sync_cards, 80);
  }

  async function refresh_enabled() {
    enabled = !!(await get_option(option_name));
    schedule_sync();
  }

  function boot() {
    void refresh_enabled();
    schedule_sync();

    const observer = new MutationObserver(schedule_sync);
    observer.observe(document.body, { childList: true, subtree: true });

    window.addEventListener("hashchange", schedule_sync);
    window.addEventListener("popstate", schedule_sync);

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && option_name in changes) void refresh_enabled();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
