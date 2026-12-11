// Trading Wrapped: reads the signed-in user's completed trades, and their Rolimons history, for the
// recap page (wrapped/wrapped.html). Each message makes at most one Roblox request, so the page sets the pace.
//
// Roblox serves trade details from two endpoints with separate budgets:
//   v1/trades/{id}: 500 a minute, but refuses any trade that holds a bundle (403, code 28)
//   v2/trades/{id}: 50 a minute, serves every trade; the trades page and the rest of the extension use it
// The page reads through v1 and sends only what v1 cannot serve to v2.
const wrapped_list_url = "https://trades.roblox.com/v1/trades/completed?limit=100&sortOrder=Desc";
// Slots of the shared v2 minute left alone for the trades page: few while the recap is on screen,
// more while it reads in a background tab.
const wrapped_reserve_seen = 3;
const wrapped_reserve_hidden = 12;
const wrapped_busy_min_ms = 250;
const wrapped_busy_max_ms = 15000;
const wrapped_rolimons_timeout_ms = 20000;
// The chart goes back to 2018; the page needs the year and the last point before it.
const wrapped_chart_lead_s = 45 * 24 * 60 * 60;
// Rolimons' numbers are a third party's: they are bounded before they are kept or drawn.
const wrapped_chart_max_points = 800;
const wrapped_chart_max_value = 1e12;
// Kinds of items a player can hold at most this many of in the answer (the biggest inventories have a few thousand).
const wrapped_max_holdings = 6000;
// Copies of one item looked at for "held since" (some players hold hundreds of one item).
const wrapped_max_copies_per_item = 500;
const wrapped_year_s = 365 * 24 * 60 * 60;
// Rolimons' value leaderboard: 50 players a page, read a page at a time and kept for a few days.
const wrapped_richest_pages = 20;
const wrapped_richest_key = "wrapped_richest";
const wrapped_richest_fresh_ms = 3 * 24 * 60 * 60 * 1000;
const wrapped_richest_gap_ms = 1200;
// Fields of Roblox's yearly transaction totals the recap shows, all Robux amounts.
const wrapped_robux_fields = [
  "purchasesTotal",
  "salesTotal",
  "currencyPurchasesTotal",
  "premiumStipendsTotal",
  "tradeSystemEarningsTotal",
  "tradeSystemCostsTotal",
  "groupPayoutsTotal",
  "affiliateSalesTotal",
  "premiumPayoutsTotal",
  "outgoingRobuxTotal",
  "incomingRobuxTotal",
];
const wrapped_robux_max = 1e11;

// Only the recap page talks to this reader. Content scripts on Roblox and Rolimons pages, and the
// extension's other pages, have no use for it.
function wrapped_sender_allowed(sender) {
  return sender?.id === chrome.runtime.id && String(sender.url || "").startsWith(chrome.runtime.getURL("wrapped/"));
}

// The copy of an item that changed hands, so it can be followed from trade to trade: v1 details name it by
// its user asset id, v2 details by its collectible instance id. The two never match each other.
function wrapped_copy_id(raw) {
  let text = String(raw ?? "");
  if (/^\d{1,20}$/.test(text)) return `u${text}`;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) return `c${text.toLowerCase()}`;
  return "";
}

function wrapped_compact_item(id, type, name, rap, serial, copy) {
  return {
    id: String(id ?? ""),
    type: type === "Bundle" ? "Bundle" : "Asset",
    name: String(name || "").trim(),
    rap: Number(rap) || 0,
    serial: serial ?? null,
    copy: wrapped_copy_id(copy),
  };
}

// Both detail shapes as [{ user, robux, items }, { user, robux, items }].
function wrapped_offers(detail) {
  if (Array.isArray(detail?.offers)) {
    return detail.offers.map((offer) => ({
      user: offer?.user,
      robux: offer?.robux,
      items: (Array.isArray(offer?.userAssets) ? offer.userAssets : []).map((asset) =>
        wrapped_compact_item(asset?.assetId, "Asset", asset?.name, asset?.recentAveragePrice, asset?.serialNumber, asset?.id),
      ),
    }));
  }
  return [detail?.participantAOffer, detail?.participantBOffer].map(
    (offer) =>
      offer && {
        user: offer.user,
        robux: offer.robux,
        items: (Array.isArray(offer.items) ? offer.items : []).map((item) =>
          wrapped_compact_item(
            item?.itemTarget?.targetId,
            item?.itemTarget?.itemType,
            item?.itemName,
            item?.recentAveragePrice,
            item?.serialNumber,
            item?.collectibleItemInstanceId,
          ),
        ),
      },
  );
}

// A trade detail reduced to what the recap keeps: what the user gave and what they got.
function wrapped_compact_trade(detail, self_id) {
  let offers = wrapped_offers(detail);
  if (offers.length !== 2 || !offers[0] || !offers[1]) return null;
  let mine = offers.find((offer) => String(offer.user?.id) === String(self_id));
  if (!mine) return null;
  let theirs = offers[0] === mine ? offers[1] : offers[0];
  let valid = (items) => items.filter((item) => /^\d+$/.test(item.id));
  return {
    gave: valid(mine.items),
    got: valid(theirs.items),
    gave_robux: Math.max(0, Number(mine.robux) || 0),
    got_robux: Math.max(0, Number(theirs.robux) || 0),
  };
}

async function wrapped_self_id() {
  let me = await get_authenticated_user_cached().catch(() => null);
  return Number(me?.id) || 0;
}

// What Roblox says is left of the endpoint's minute, so the page can stop before the limit.
function wrapped_rate(res) {
  return {
    remaining: parse_trade_api_header_number(res, "x-ratelimit-remaining"),
    reset_ms: get_trade_api_reset_delay_ms(res),
  };
}

async function wrapped_list_page(cursor) {
  let url = wrapped_list_url + (cursor ? `&cursor=${encodeURIComponent(String(cursor))}` : "");
  let res = await fetch_trade_api(url, { credentials: "include" });
  if (res.status === 401) return { ok: false, signed_out: true };
  if (res.status !== 200) return { ok: false, status: res.status };
  let body = await res.json().catch(() => null);
  if (!Array.isArray(body?.data)) return { ok: false, status: 0 };
  let rows = body.data
    .map((row) => ({
      id: String(row?.id ?? ""),
      at: Date.parse(row?.created) || 0,
      partner: { id: Number(row?.user?.id) || 0, name: String(row?.user?.name || "") },
    }))
    .filter((row) => /^\d+$/.test(row.id) && row.at > 0);
  return { ok: true, rows, next: body.nextPageCursor || "" };
}

// Trades the extension already holds (opened or polled in the last days) need no request.
async function wrapped_cached_trades(ids) {
  let self_id = await wrapped_self_id();
  let cached = (await get_local_value(cached_trades_key)) || {};
  let trades = {};
  for (let id of Array.isArray(ids) ? ids : []) {
    let trade = wrapped_compact_trade(cached[String(id)], self_id);
    if (trade) trades[String(id)] = trade;
  }
  return { ok: true, trades };
}

// The fast read. It never decides a trade is gone: whatever v1 cannot serve (bundles, or the whole
// endpoint if Roblox retires it) goes to v2, which has the last word.
async function wrapped_trade_fast(id) {
  if (!/^\d+$/.test(String(id))) return { ok: false, use_slow: true };
  let self_id = await wrapped_self_id();
  if (!self_id) return { ok: false, signed_out: true };
  let res = await fetch_with_timeout(`https://trades.roblox.com/v1/trades/${id}`, { credentials: "include" });
  let rate = wrapped_rate(res);
  if (res.status === 401) return { ok: false, signed_out: true };
  if (res.status === 429 || res.status >= 500) return { ok: false, status: res.status, rate };
  if (res.status !== 200) return { ok: false, use_slow: true, rate };
  let detail = await res.json().catch(() => null);
  // An answer cut off in transit: the page asks again.
  if (!detail) return { ok: false, status: 0, rate };
  let trade = wrapped_compact_trade(detail, self_id);
  return trade ? { ok: true, trade, rate } : { ok: false, use_slow: true, rate };
}

// How long until the shared v2 minute has room again for a recap read, or 0 if it has room now.
// The trades page counts its own requests, and Roblox's pauses, in storage; both are read here,
// because the worker's memory only knows the requests it made itself.
async function wrapped_slow_wait_ms(eager) {
  let [shared_resume_at, shared_times] = await Promise.all([get_shared_trade_api_resume_at(), get_shared_trade_api_times()]);
  let now = Date.now();
  let paused_ms = Math.max(trade_api_rate_limit_resume_at, shared_resume_at) - now;
  if (paused_ms > 0) return paused_ms;
  let recent = [...new Set(trade_api_request_times.concat(shared_times))]
    .filter((at) => now - at < TRADE_API_WINDOW_MS)
    .sort((a, b) => a - b);
  let room = TRADE_API_WINDOW_LIMIT - (eager ? wrapped_reserve_seen : wrapped_reserve_hidden);
  let over = recent.length - room;
  if (over < 0) return 0;
  return recent[over] + TRADE_API_WINDOW_MS - now;
}

async function wrapped_trade(id, eager) {
  if (!/^\d+$/.test(String(id))) return { ok: false, status: 400, gone: true };
  let self_id = await wrapped_self_id();
  if (!self_id) return { ok: false, signed_out: true };
  let wait_ms = await wrapped_slow_wait_ms(eager === true);
  if (wait_ms > 0) {
    return { ok: false, busy: true, wait_ms: Math.min(wrapped_busy_max_ms, Math.max(wrapped_busy_min_ms, wait_ms)) };
  }
  let res = await fetch_trade_api(`https://trades.roblox.com/v2/trades/${id}`, { credentials: "include" });
  if (res.status === 401) return { ok: false, signed_out: true };
  // 400/403/404: Roblox no longer serves this trade. The recap goes on without it.
  if (res.status !== 200) return { ok: false, status: res.status, gone: [400, 403, 404].includes(res.status) };
  let detail = await res.json().catch(() => null);
  // An answer cut off in transit: the page asks again.
  if (!detail) return { ok: false, status: 0 };
  let trade = wrapped_compact_trade(detail, self_id);
  // A detail without both offers, or without the user in it, can never be used.
  return trade ? { ok: true, trade } : { ok: false, status: 0, gone: true };
}

// The JSON value a Rolimons page assigns to `var name = ...`, or null.
function wrapped_page_json(html, name) {
  let match = new RegExp(`var\\s+${name}\\s*=\\s*`).exec(html);
  if (!match) return null;
  let start = match.index + match[0].length;
  let depth = 0;
  let in_string = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    let c = html[i];
    if (in_string) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') in_string = false;
      continue;
    }
    if (c === '"') in_string = true;
    else if (c === "{" || c === "[") depth += 1;
    else if (c === "}" || c === "]") {
      depth -= 1;
      if (depth > 0) continue;
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return null;
      }
    } else if (depth === 0 && !/\s/.test(c)) return null;
  }
  return null;
}

function wrapped_chart_number(value) {
  let n = Number(value);
  return Number.isFinite(n) ? Math.min(wrapped_chart_max_value, Math.max(0, n)) : 0;
}

// Rolimons' daily scans as [{ t (seconds), value, rap, count }], from since_s on: the newest
// wrapped_chart_max_points of them, every number finite and in range.
function wrapped_chart_points(chart, since_s) {
  let times = Array.isArray(chart?.nominal_scan_time) ? chart.nominal_scan_time : [];
  let points = [];
  for (let i = 0; i < times.length; i++) {
    let t = Number(times[i]);
    if (!Number.isFinite(t) || t < since_s) continue;
    points.push({
      t,
      value: wrapped_chart_number(chart.value?.[i]),
      rap: wrapped_chart_number(chart.rap?.[i]),
      count: wrapped_chart_number(chart.num_limiteds?.[i]),
    });
  }
  return points.slice(-wrapped_chart_max_points);
}

async function wrapped_rolimons_fetch(url, read) {
  let task = rolimons_queue(async () => {
    let res = await fetch_with_timeout(url, { credentials: "omit" }, wrapped_rolimons_timeout_ms);
    // A 403 here is Rolimons' firewall refusing this one page, not a rate limit: it must not put
    // the rest of the extension's Rolimons requests on hold.
    if (res.status !== 403) rolimons_note(res.status);
    return res.status === 200 ? read(res) : null;
  });
  return task.catch(() => null);
}

// The user's public Rolimons history: value over time (back to the year before, for "you vs last year"),
// rank, trade ads posted, badge dates, what they hold now and since when. Every part is optional; a private
// or unscanned player just has less to show. options.lite: only the chart and rank (someone else's page).
async function wrapped_rolimons(user_id, since_s, options = {}) {
  if (!/^\d+$/.test(String(user_id))) return { ok: false };
  let from = Math.max(0, (Number(since_s) || 0) - wrapped_year_s - wrapped_chart_lead_s);
  let html = await wrapped_rolimons_fetch(`https://www.rolimons.com/player/${user_id}`, (res) => res.text());
  let details = html ? wrapped_page_json(html, "player_details_data") : null;
  let points = html ? wrapped_chart_points(wrapped_page_json(html, "chart_data"), from) : [];
  if (options.lite) return { ok: points.length > 0, points, rank: Number(details?.rank) || 0 };
  let held = html ? await wrapped_held(wrapped_page_json(html, "scanned_player_assets"), since_s) : null;
  let assets = await wrapped_rolimons_fetch(`https://api.rolimons.com/players/v1/playerassets/${user_id}`, (res) =>
    res.json(),
  );
  let badges = {};
  for (let [key, at] of Object.entries(assets?.badges || {})) {
    if (/^[a-z0-9_]{1,60}$/.test(key) && !(key in Object.prototype) && Number(at) > 0) badges[key] = Number(at);
  }
  return {
    ok: points.length > 0 || Object.keys(badges).length > 0,
    points,
    rank: Number(details?.rank) || 0,
    trade_ads: Number(details?.trade_ad_count) || 0,
    badges,
    // A private inventory reads as empty; say nothing rather than "you own 0".
    holdings: assets?.playerPrivacyEnabled === true ? null : await wrapped_holdings(assets?.playerAssets),
    held,
  };
}

// Rolimons dynamic heads are listed by face: the key trades use for an item Rolimons names by id.
function wrapped_item_key(id, faces) {
  let bundle = faces?.[id];
  return /^\d+$/.test(String(bundle ?? "")) ? `Bundle:${bundle}` : `Asset:${id}`;
}

// How long the player has held what they hold now, from Rolimons' "owned since" for each copy:
// { longest: up to 3 copies held longest [{ key, since_ms, serial }], before_year: copies held since before
// the year began, copies: copies looked at }. Null when Rolimons has no scan.
async function wrapped_held(scanned, since_s) {
  if (!scanned || typeof scanned !== "object") return null;
  let faces = await fetch_rolimons_player_face_map().catch(() => ({}));
  let now = Date.now();
  let copies = [];
  for (let [id, rows] of Object.entries(scanned).slice(0, wrapped_max_holdings)) {
    if (!/^\d+$/.test(id) || !Array.isArray(rows)) continue;
    let key = wrapped_item_key(id, faces);
    for (let row of rows.slice(0, wrapped_max_copies_per_item)) {
      let since_ms = Number(Array.isArray(row) ? row[3] : 0);
      // Rolimons began in 2017; anything earlier or in the future is not a date.
      if (!(since_ms > 1.48e12 && since_ms <= now)) continue;
      let serial = Number(row[1]);
      copies.push({ key, since_ms, serial: serial > 0 ? serial : null });
    }
  }
  if (!copies.length) return null;
  copies.sort((a, b) => a.since_ms - b.since_ms);
  let year_start_ms = (Number(since_s) || 0) * 1000;
  return { longest: copies.slice(0, 3), before_year: copies.filter((copy) => copy.since_ms < year_start_ms).length, copies: copies.length };
}

// One leaderboard page as [id, rank, value, name] rows.
function wrapped_richest_rows(html) {
  let rows = [];
  for (let cell of String(html || "").split("item_cell").slice(1)) {
    let id = /href="\/player\/(\d{1,15})"/.exec(cell)?.[1];
    let rank = /#([\d,]{1,9})<\/span>/.exec(cell)?.[1];
    let value = />Value<\/small>[\s\S]{0,300}?R\$ ([\d,]{1,20})/.exec(cell)?.[1];
    let name = /title="([A-Za-z0-9_]{1,20})"/.exec(cell)?.[1] || "";
    if (!id || !rank) continue;
    rows.push([Number(id), Number(rank.replace(/,/g, "")), wrapped_chart_number(String(value || "0").replace(/,/g, "")), name]);
  }
  return rows;
}

// Rolimons' richest players ([id, rank, value, name], best first), for "Big fish". Kept for a few days; a
// read cut short is returned but not kept, so the next visit tries again.
let wrapped_richest_job = null;
async function wrapped_richest() {
  let saved = await get_local_value(wrapped_richest_key);
  let saved_rows = Array.isArray(saved?.rows) ? saved.rows : [];
  if (saved_rows.length && Date.now() - (Number(saved.at) || 0) < wrapped_richest_fresh_ms) return { ok: true, rows: saved_rows };
  if (wrapped_richest_job) return wrapped_richest_job;
  wrapped_richest_job = (async () => {
    let rows = [];
    for (let page = 1; page <= wrapped_richest_pages; page++) {
      let page_rows = wrapped_richest_rows(await wrapped_rolimons_fetch(`https://www.rolimons.com/leaderboard/${page}`, (res) => res.text()));
      // A page far short of 50 players is not the leaderboard we know (or Rolimons stopped answering).
      if (page_rows.length < 25) break;
      rows.push(...page_rows);
      if (page < wrapped_richest_pages) await new Promise((resolve) => setTimeout(resolve, wrapped_richest_gap_ms));
    }
    if (rows.length >= wrapped_richest_pages * 45) await set_local_value(wrapped_richest_key, { at: Date.now(), rows });
    let best = rows.length >= saved_rows.length ? rows : saved_rows;
    return { ok: best.length > 0, rows: best };
  })().finally(() => {
    wrapped_richest_job = null;
  });
  return wrapped_richest_job;
}

// Someone to compare with: a username (or user id) turned into their public Rolimons chart and rank.
async function wrapped_friend(query, since_s) {
  let text = String(query || "").trim().replace(/^@/, "");
  let user = null;
  try {
    if (/^\d{1,15}$/.test(text)) {
      let res = await fetch_with_timeout(`https://users.roblox.com/v1/users/${text}`, { credentials: "omit" });
      let body = res.ok ? await res.json().catch(() => null) : null;
      if (body?.id) user = { id: Number(body.id), name: String(body.name || ""), display: String(body.displayName || "") };
    } else if (/^[A-Za-z0-9_]{3,20}$/.test(text)) {
      let res = await fetch_with_timeout("https://users.roblox.com/v1/usernames/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usernames: [text], excludeBannedUsers: true }),
        credentials: "omit",
      });
      let row = res.ok ? (await res.json().catch(() => null))?.data?.[0] : null;
      if (row?.id) user = { id: Number(row.id), name: String(row.name || ""), display: String(row.displayName || "") };
    } else return { ok: false, error: "bad_name" };
  } catch {
    return { ok: false, error: "network" };
  }
  if (!user || !(user.id > 0)) return { ok: false, error: "not_found" };
  let rolimons = await wrapped_rolimons(user.id, since_s, { lite: true });
  return { ok: true, user, rolimons: { points: rolimons.points || [], rank: rolimons.rank || 0 } };
}

// Robux in and out over the last 12 months, from Roblox's own transaction totals for the signed-in user.
async function wrapped_robux() {
  let self_id = await wrapped_self_id();
  if (!self_id) return { ok: false, signed_out: true };
  let res = await fetch_with_timeout(
    `https://economy.roblox.com/v2/users/${self_id}/transaction-totals?timeFrame=Year&transactionType=summary`,
    { credentials: "include" },
  ).catch(() => null);
  if (res?.status === 401) return { ok: false, signed_out: true };
  if (!res?.ok) return { ok: false, status: res?.status || 0 };
  let body = await res.json().catch(() => null);
  if (!body || typeof body !== "object") return { ok: false, status: 0 };
  let totals = {};
  for (let field of wrapped_robux_fields) {
    let n = Math.abs(Number(body[field]));
    if (Number.isFinite(n)) totals[field] = Math.min(wrapped_robux_max, Math.round(n));
  }
  return { ok: true, totals };
}

// How many copies of each item the player holds now, as { "Asset:id" | "Bundle:id": count }. Rolimons
// lists dynamic heads by their face, so faces are turned into their bundles (how trades name them).
async function wrapped_holdings(player_assets) {
  if (!player_assets || typeof player_assets !== "object") return null;
  let entries = Object.entries(player_assets).filter(([id, uaids]) => /^\d+$/.test(id) && Array.isArray(uaids) && uaids.length > 0);
  if (!entries.length) return null;
  let faces = await fetch_rolimons_player_face_map().catch(() => ({}));
  let holdings = {};
  for (let [id, uaids] of entries.slice(0, wrapped_max_holdings)) {
    let key = wrapped_item_key(id, faces);
    holdings[key] = (holdings[key] || 0) + uaids.length;
  }
  return holdings;
}

// Next year's goal from Wrapped's goal slide, and how far along it is, for the settings window: value from
// Rolimons (the same lookup as people search, cached a few minutes), or trades completed since the goal's
// year began, counted from the trade list and kept for a few hours.
const wrapped_goals_key = "nte_wrapped_goals";
const wrapped_goal_trades_key = "wrapped_goal_trades";
const wrapped_goal_trades_fresh_ms = 6 * 60 * 60 * 1000;
const wrapped_goal_max_pages = 60;
// A trade can complete up to 5 days after it was sent, so a recount looks a week back from the newest counted.
const wrapped_goal_overlap_ms = 7 * 24 * 60 * 60 * 1000;
const wrapped_goal_overlap_ids_max = 1500;

function wrapped_goal_of(raw) {
  let target = Number(raw?.target);
  if (!raw || !["value", "trades"].includes(raw.kind) || !Number.isInteger(raw.year) || !(target > 0 && target < 1e13)) return null;
  return { year: raw.year, kind: raw.kind, target, user_id: Number(raw.user_id) || 0 };
}

// Completed trades sent since the goal's year began. The first count reads the year's list; after that only
// what is new since the newest counted trade (plus a week, matched by id) is read. One count at a time.
let wrapped_goal_trades_job = null;
function wrapped_goal_trades(self_id, year) {
  if (wrapped_goal_trades_job) return wrapped_goal_trades_job;
  wrapped_goal_trades_job = (async () => {
    let saved = await get_local_value(wrapped_goal_trades_key);
    let same = saved?.user_id === self_id && saved?.year === year;
    if (same && Date.now() - (Number(saved.at) || 0) < wrapped_goal_trades_fresh_ms) return Number(saved.count) || 0;
    let start = new Date(year, 0, 1).getTime();
    let stop_before = same ? Math.max(start, (Number(saved.newest_at) || 0) - wrapped_goal_overlap_ms) : start;
    let known = new Set(same && Array.isArray(saved.recent_ids) ? saved.recent_ids : []);
    let count = same ? Number(saved.count) || 0 : 0;
    let newest_at = same ? Number(saved.newest_at) || 0 : 0;
    let recent = [];
    let cursor = "";
    for (let page = 0; page < wrapped_goal_max_pages; page++) {
      let res = await wrapped_list_page(cursor);
      if (!res.ok) return same ? Number(saved.count) || 0 : null;
      let older = false;
      for (let row of res.rows) {
        if (row.at < stop_before) {
          older = true;
          break;
        }
        if (!known.has(row.id)) count += 1;
        newest_at = Math.max(newest_at, row.at);
        recent.push(row.id);
      }
      if (older || !res.next) break;
      cursor = res.next;
    }
    await set_local_value(wrapped_goal_trades_key, { user_id: self_id, year, count, newest_at, recent_ids: recent.slice(0, wrapped_goal_overlap_ids_max), at: Date.now() });
    return count;
  })().finally(() => {
    wrapped_goal_trades_job = null;
  });
  return wrapped_goal_trades_job;
}

// The signed-in account's goal to show: this year's, else next year's (set in December), else last year's.
// { ok, goal, now, upcoming (a trade goal whose year hasn't started), over (last year's: Wrapped tells) }
async function wrapped_goal_progress() {
  let self_id = await wrapped_self_id();
  if (!self_id) return { ok: false, signed_out: true };
  let map = (await get_local_value(wrapped_goals_key)) || {};
  let mine = new Map();
  for (let raw of typeof map === "object" ? Object.values(map) : []) {
    let goal = wrapped_goal_of(raw);
    if (goal && goal.user_id === self_id) mine.set(goal.year, goal);
  }
  let this_year = new Date().getFullYear();
  let goal = mine.get(this_year) || mine.get(this_year + 1) || mine.get(this_year - 1) || null;
  if (!goal) return { ok: true, goal: null };
  if (goal.year < this_year) return { ok: true, goal, now: null, over: true };
  if (goal.kind === "value") {
    let info = await fetch_rolimons_player_info(self_id).catch(() => null);
    return { ok: true, goal, now: info?.ok ? Math.max(0, Number(info.value) || 0) : null };
  }
  if (goal.year > this_year) return { ok: true, goal, now: 0, upcoming: true };
  return { ok: true, goal, now: await wrapped_goal_trades(self_id, goal.year) };
}

// Messages from the settings window (not the recap page): only the goal's progress.
function wrapped_settings_message(message, sender, respond) {
  if (message?.type !== "wrapped_goal_progress") return false;
  if (sender?.id !== chrome.runtime.id || !String(sender.url || "").startsWith(chrome.runtime.getURL("popup/"))) return false;
  wrapped_goal_progress().then(respond, () => respond({ ok: false }));
  return true;
}

const wrapped_max_sleep_ms = 60000;

function wrapped_handle_message(message, respond) {
  let type = message?.type;
  // The recap page times its pauses here: timers in a hidden tab are slowed down, the worker's are not.
  if (type === "wrapped_sleep") {
    let ms = Math.min(wrapped_max_sleep_ms, Math.max(0, Number(message.ms) || 0));
    setTimeout(() => respond({ ok: true }), ms);
    return true;
  }
  let job = null;
  if (type === "wrapped_me")
    job = get_authenticated_user_cached().then(
      (user) => (user?.id ? { ok: true, user: { id: user.id, name: user.name } } : { ok: false, signed_out: true }),
      () => ({ ok: false, signed_out: true }),
    );
  else if (type === "wrapped_list_page") job = wrapped_list_page(message.cursor);
  else if (type === "wrapped_cached_trades") job = wrapped_cached_trades(message.ids);
  else if (type === "wrapped_trade_fast") job = wrapped_trade_fast(message.id);
  else if (type === "wrapped_trade") job = wrapped_trade(message.id, message.eager);
  else if (type === "wrapped_rolimons") job = wrapped_rolimons(message.user_id, message.since_s);
  else if (type === "wrapped_richest") job = wrapped_richest();
  else if (type === "wrapped_friend") job = wrapped_friend(message.query, message.since_s);
  else if (type === "wrapped_robux") job = wrapped_robux();
  if (!job) return false;
  job.then(respond, (err) => respond({ ok: false, status: 0, error: err?.message || String(err) }));
  return true;
}
