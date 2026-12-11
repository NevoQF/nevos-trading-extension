// Trading Wrapped: gets a year of completed trades from the background worker and keeps them in IndexedDB,
// so a second visit only asks Roblox for what is new.
// The page (wrapped.js) holds the state; a failed step throws and the page shows why.
//
// Trade details come through two lanes that run side by side:
//   fast: Roblox's v1 endpoint, 500 reads a minute, several at once. It cannot serve trades with bundles.
//   slow: the v2 endpoint the trades page uses, 50 a minute and shared. It reads what the fast lane hands over.
const NteWrappedLoader = (() => {
  "use strict";

  const DB_NAME = "nte_wrapped";
  const DB_STORE = "years";
  const FAST_LANES = 6;
  // Fast reads left in Roblox's minute for its own pages before the lane rests until the minute resets.
  const FAST_RESERVE = 60;
  const FAST_REST_MAX_MS = 65000;
  // Failed answers for one trade on the fast lane before the slow lane takes it.
  const FAST_RETRY_LIMIT = 4;
  // A failed fast read (server error, answer cut off, no answer) rests the lane: 1 s, then twice as
  // long for every round of failures in a row, so an outage is waited out instead of hammered.
  const FAST_FAIL_REST_MS = 1000;
  const FAST_FAIL_REST_MAX_MS = 30000;
  // Long waits are taken in slices, so a cancelled read is noticed within seconds.
  const WAIT_SLICE_MS = 5000;
  const RATE_LIMIT_WAIT_MS = 30000;
  const MAX_RATE_LIMIT_WAITS = 8;
  const SAVE_EVERY_MS = 4000;
  // Measured pace, for the time estimate. Each lane spends its minute's allowance in one burst
  // (FAST_BURST reads at FAST_PER_S, SLOW_BURST at SLOW_PER_S) and then waits for the next minute.
  const FAST_BURST = 440;
  const FAST_PER_S = 26;
  const SLOW_BURST = 34;
  const SLOW_PER_S = 3.4;
  const MINUTE_MS = 60000;
  // 20,000 trades; a year cut off by this is marked as not complete and the page says so.
  const MAX_LIST_PAGES = 200;
  // A trade can complete up to 5 days after it was sent, so a refresh re-lists that window (plus a day).
  const RELIST_WINDOW_MS = 6 * 24 * 60 * 60 * 1000;
  const ROLIMONS_FRESH_MS = 12 * 60 * 60 * 1000;
  const ROBUX_FRESH_MS = 12 * 60 * 60 * 1000;
  // Last year's list is read after this year's details, a page at a time: its pages share Roblox's minute
  // with the trades page.
  const LAST_YEAR_PAGE_GAP_MS = 3000;
  // Version 2 trades carry each item's copy id (for "quick hands"); a version 1 record keeps its list and
  // reads its trades again.
  const RECORD_VERSION = 2;

  function send(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (res) => {
          resolve(chrome.runtime.lastError ? null : res);
        });
      } catch {
        resolve(null);
      }
    });
  }

  // Browsers slow timers down in a hidden tab, but not in the worker, so waits are timed there.
  // The local timer covers whatever is left if the worker answers early or not at all.
  async function sleep(ms) {
    let started = Date.now();
    await send({ type: "wrapped_sleep", ms });
    let left = ms - (Date.now() - started);
    if (left > 50) await new Promise((resolve) => setTimeout(resolve, left));
  }

  function open_db() {
    return new Promise((resolve, reject) => {
      let req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function db_request(mode, run) {
    let db = await open_db();
    try {
      return await new Promise((resolve, reject) => {
        let req = run(db.transaction(DB_STORE, mode).objectStore(DB_STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }

  function empty_record() {
    return { version: RECORD_VERSION, list: [], list_at: 0, list_complete: false, list_capped: false, trades: {}, gone: [], rolimons: null, last_year: null, robux: null };
  }

  // A browser that refuses IndexedDB still gets a recap; it just starts over next time.
  async function read_record(key) {
    let saved = await db_request("readonly", (store) => store.get(key)).catch(() => null);
    if (saved?.version === RECORD_VERSION) return { ...empty_record(), ...saved };
    if (saved?.version === 1) return { ...empty_record(), ...saved, version: RECORD_VERSION, trades: {} };
    return empty_record();
  }

  // A saved record for another year (last year's, for the comparison), or null. Never written to.
  async function peek_record(key) {
    let saved = await db_request("readonly", (store) => store.get(key)).catch(() => null);
    return saved && Array.isArray(saved.list) ? saved : null;
  }

  // Keys the user asked to forget: a read that is still running must not save them again.
  let forgotten = new Set();

  async function write_record(key, record) {
    if (forgotten.has(key)) return;
    await db_request("readwrite", (store) => store.put(record, key)).catch(() => {});
  }

  async function delete_record(key) {
    forgotten.add(key);
    await db_request("readwrite", (store) => store.delete(key)).catch(() => {});
  }

  function year_range(year) {
    return { start: new Date(year, 0, 1).getTime(), end: new Date(year + 1, 0, 1).getTime() };
  }

  function signed_out_error() {
    return Object.assign(new Error("signed out"), { signed_out: true });
  }

  // Completed trades sent inside the year, newest first. Merges with the saved list.
  async function load_list(year, record, hooks) {
    let { start, end } = year_range(year);
    // A trade sent on Dec 30 can complete in January, so a finished year is only final a week into the next.
    if (record.list_complete && record.list_at >= end + RELIST_WINDOW_MS) return record.list;
    let known = new Map(record.list.map((row) => [row.id, row]));
    // With a finished earlier pass (or one that stopped at the page cap), only the tail that can
    // still change is listed again.
    let listed_before = record.list_complete || record.list_capped === true;
    let stop_before = listed_before ? Math.max(start, record.list_at - RELIST_WINDOW_MS) : start;
    let cursor = "";
    let waits = 0;
    let reached_start = false;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      let res = await send({ type: "wrapped_list_page", cursor });
      if (res?.signed_out) throw signed_out_error();
      if (!res?.ok) {
        if (res?.status === 429 && waits < MAX_RATE_LIMIT_WAITS) {
          waits += 1;
          hooks.on_wait?.(RATE_LIMIT_WAIT_MS);
          await sleep(RATE_LIMIT_WAIT_MS);
          page -= 1;
          continue;
        }
        throw new Error(`Roblox returned ${res?.status || "no answer"} for the trade list.`);
      }
      for (let row of res.rows) {
        if (row.at < stop_before) {
          reached_start = true;
          break;
        }
        if (row.at >= start && row.at < end) known.set(row.id, row);
      }
      hooks.on_list?.(known.size);
      if (reached_start || !res.next) {
        reached_start = true;
        break;
      }
      cursor = res.next;
    }
    record.list = [...known.values()].sort((a, b) => b.at - a.at);
    // Only the first full pass decides whether the year was listed to its start or cut off.
    if (!listed_before) {
      record.list_complete = reached_start;
      record.list_capped = !reached_start;
    }
    record.list_at = Date.now();
    return record.list;
  }

  // The state both lanes share while one load_details call runs.
  function new_job(key, record, hooks, missing) {
    let wake_slow = () => {};
    let job = {
      key,
      record,
      hooks,
      fast: missing,
      slow: [],
      gone: new Set(record.gone),
      fast_fails: new Map(),
      fast_fail_rounds: 0,
      fast_rest_until: 0,
      fast_running: FAST_LANES,
      fast_done: 0,
      slow_found: 0,
      error: null,
      saved_at: Date.now(),
      saving: null,
      stopped: () => job.error !== null || hooks.is_cancelled?.() === true,
      // Resolves when the slow lane has something new to look at.
      slow_news: () => new Promise((resolve) => (wake_slow = resolve)),
      tell_slow: () => wake_slow(),
    };
    return job;
  }

  function job_state(job) {
    return { fast_left: job.fast.length, slow_left: job.slow.length, fast_done: job.fast_done, slow_found: job.slow_found };
  }

  // Not awaited by the lanes: a write that is still running is simply not started twice.
  function save_soon(job) {
    if (job.saving || Date.now() - job.saved_at < SAVE_EVERY_MS) return;
    job.saved_at = Date.now();
    job.saving = write_record(job.key, job.record).finally(() => {
      job.saving = null;
    });
  }

  function store_trade(job, row, trade) {
    job.record.trades[row.id] = trade;
    job.hooks.on_trade?.(row.id, job_state(job));
    save_soon(job);
  }

  function hand_to_slow(job, row) {
    job.slow.push(row);
    job.slow_found += 1;
    job.tell_slow();
  }

  function rest_fast(job, ms) {
    let wait = Math.min(FAST_REST_MAX_MS, Math.max(0, Number(ms) || 0));
    job.fast_rest_until = Math.max(job.fast_rest_until, Date.now() + wait);
  }

  // A fast read that failed (rate limit, server error, answer cut off, no answer at all): the whole
  // lane rests, the trade is asked for again, and the slow lane takes it if it keeps failing.
  function fast_failed(job, row, res) {
    let fails = (job.fast_fails.get(row.id) || 0) + 1;
    job.fast_fails.set(row.id, fails);
    // The reads that were in flight together fail together: they count as one round.
    if (Date.now() >= job.fast_rest_until) job.fast_fail_rounds += 1;
    let rest_ms = Math.min(FAST_FAIL_REST_MAX_MS, FAST_FAIL_REST_MS * 2 ** (job.fast_fail_rounds - 1));
    rest_fast(job, res?.status === 429 ? res.rate?.reset_ms || RATE_LIMIT_WAIT_MS : rest_ms);
    if (fails >= FAST_RETRY_LIMIT) hand_to_slow(job, row);
    else job.fast.unshift(row);
  }

  // Waits ms, or until the read is stopped.
  async function wait(job, ms) {
    let until = Date.now() + ms;
    while (!job.stopped()) {
      let left = until - Date.now();
      if (left <= 0) return;
      await sleep(Math.min(left, WAIT_SLICE_MS));
    }
  }

  async function fast_lane(job) {
    while (job.fast.length && !job.stopped()) {
      let rest = job.fast_rest_until - Date.now();
      if (rest > 0) {
        await sleep(Math.min(rest, WAIT_SLICE_MS));
        continue;
      }
      let row = job.fast.shift();
      let res = await send({ type: "wrapped_trade_fast", id: row.id });
      if (res?.signed_out) throw signed_out_error();
      job.fast_done += 1;
      let left = res?.rate?.remaining;
      if (Number.isFinite(left) && left <= FAST_RESERVE) rest_fast(job, res.rate.reset_ms);
      if (res?.ok || res?.use_slow) job.fast_fail_rounds = 0;
      if (res?.ok) store_trade(job, row, res.trade);
      else if (res?.use_slow) hand_to_slow(job, row);
      else fast_failed(job, row, res);
    }
  }

  async function slow_lane(job) {
    let waits = 0;
    while (!job.stopped()) {
      let row = job.slow.shift();
      if (!row) {
        if (job.fast_running === 0) return;
        await job.slow_news();
        continue;
      }
      let res = await send({ type: "wrapped_trade", id: row.id, eager: job.hooks.is_seen?.() === true });
      if (res?.signed_out) throw signed_out_error();
      if (res?.ok) {
        store_trade(job, row, res.trade);
        waits = 0;
      } else if (res?.gone) {
        job.gone.add(row.id);
        job.record.gone = [...job.gone];
        job.hooks.on_trade?.(row.id, job_state(job));
      } else {
        job.slow.unshift(row);
        // The shared minute is in use by the trades page: not a failure, just not our turn.
        if (res?.busy) {
          await wait(job, Number(res.wait_ms) || 1000);
          continue;
        }
        if (waits >= MAX_RATE_LIMIT_WAITS) throw new Error("Roblox keeps refusing. Try again in a few minutes.");
        waits += 1;
        job.hooks.on_wait?.(RATE_LIMIT_WAIT_MS);
        await wait(job, RATE_LIMIT_WAIT_MS);
      }
    }
  }

  // Runs a lane so that the first failure stops the others.
  function run_lane(job, lane, on_end) {
    return lane(job)
      .catch((err) => {
        job.error = job.error || err;
      })
      .finally(() => {
        on_end?.();
        job.tell_slow();
      });
  }

  // The rows in an order that covers the whole year early: first and middle, then the quarters, then the
  // eighths, and so on (the bit-reversed index). Any first part of the read is then a fair sample of the
  // year, so slides shown before the read ends already look like the final ones.
  function spread(rows) {
    let bits = Math.max(1, Math.ceil(Math.log2(Math.max(2, rows.length))));
    let out = [];
    for (let i = 0; i < 1 << bits; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      if (r < rows.length) out.push(rows[r]);
    }
    return out;
  }

  // Fills record.trades for every listed trade, spread over the year. Returns true when nothing is left.
  async function load_details(key, record, hooks) {
    let gone = new Set(record.gone);
    let missing = spread(record.list.filter((row) => !record.trades[row.id] && !gone.has(row.id)).reverse());
    if (!missing.length) {
      // Nothing to read, but the list may be newer than the saved copy.
      await write_record(key, record);
      return true;
    }
    let cached = await send({ type: "wrapped_cached_trades", ids: missing.map((row) => row.id) });
    for (let [id, trade] of Object.entries(cached?.trades || {})) record.trades[id] = trade;
    missing = missing.filter((row) => !record.trades[row.id]);
    hooks.on_trade?.("", { fast_left: missing.length, slow_left: 0, fast_done: 0, slow_found: 0 });

    let job = new_job(key, record, hooks, missing);
    let lanes = Array.from({ length: FAST_LANES }, () =>
      run_lane(job, fast_lane, () => {
        job.fast_running -= 1;
      }),
    );
    lanes.push(run_lane(job, slow_lane));
    await Promise.all(lanes);
    await job.saving;
    await write_record(key, record);
    if (job.error) throw job.error;
    return job.fast.length === 0 && job.slow.length === 0;
  }

  // Time for a lane to read count trades: full minutes for each burst it uses up, then the rest at speed.
  function lane_ms(count, burst, per_second) {
    if (count <= 0) return 0;
    let full_minutes = Math.floor((count - 1) / burst);
    return full_minutes * MINUTE_MS + ((count - full_minutes * burst) / per_second) * 1000;
  }

  // Rough time left. The fast lane cannot know which unread trades hold bundles, so the share found
  // so far is assumed for the rest. state: { fast_left, slow_left, fast_done, slow_found }.
  function eta_ms(state) {
    let fast_left = Math.max(0, Number(state?.fast_left) || 0);
    let slow_share = state?.fast_done > 0 ? Math.min(1, (Number(state.slow_found) || 0) / state.fast_done) : 0;
    let slow_left = Math.max(0, Number(state?.slow_left) || 0) + fast_left * slow_share;
    return Math.round(Math.max(lane_ms(fast_left, FAST_BURST, FAST_PER_S), lane_ms(slow_left, SLOW_BURST, SLOW_PER_S)));
  }

  // The user's public Rolimons history (value over time, rank, badges). Kept in the record and
  // refreshed twice a day; a failed refresh keeps the saved copy. Returns null if there is none.
  async function load_rolimons(record, user_id, year) {
    let saved = record.rolimons;
    // A copy saved before "held since" was read counts as old.
    if (saved && saved.held !== undefined && Date.now() - saved.at < ROLIMONS_FRESH_MS) return saved;
    let res = await send({ type: "wrapped_rolimons", user_id, since_s: Date.UTC(year, 0, 1) / 1000 });
    if (!res?.ok) return saved || null;
    record.rolimons = {
      at: Date.now(),
      points: Array.isArray(res.points) ? res.points : [],
      rank: Number(res.rank) || 0,
      trade_ads: Number(res.trade_ads) || 0,
      badges: res.badges || {},
      holdings: res.holdings && typeof res.holdings === "object" ? res.holdings : null,
      held: res.held && typeof res.held === "object" ? res.held : null,
    };
    return record.rolimons;
  }

  // Robux in and out over the last 12 months (Roblox's own totals), refreshed twice a day.
  async function load_robux(record) {
    if (record.robux && Date.now() - record.robux.at < ROBUX_FRESH_MS) return record.robux;
    let res = await send({ type: "wrapped_robux" });
    if (!res?.ok) return record.robux || null;
    record.robux = { at: Date.now(), totals: res.totals || {} };
    return record.robux;
  }

  // Rolimons' richest players as a Map of id -> { rank, value, name }. Not saved in the record: the worker keeps it.
  async function load_richest() {
    let res = await send({ type: "wrapped_richest" });
    let map = new Map();
    for (let row of Array.isArray(res?.rows) ? res.rows : []) {
      if (!Array.isArray(row) || !(Number(row[0]) > 0)) continue;
      map.set(String(row[0]), { rank: Number(row[1]) || 0, value: Number(row[2]) || 0, name: String(row[3] || "") });
    }
    return map;
  }

  // Last year from its trade list alone (no details): how many trades, with how many people, on how many
  // days, per month. Taken from last year's saved record when it was listed in full, else read from Roblox.
  function summarize_last_year(rows, year) {
    let { start, end } = year_range(year);
    let partners = new Set();
    let days = new Set();
    let months = new Array(12).fill(0);
    let count = 0;
    for (let row of rows) {
      if (!(row.at >= start && row.at < end)) continue;
      count += 1;
      if (row.partner?.id) partners.add(String(row.partner.id));
      let date = new Date(row.at);
      days.add(`${date.getMonth()}-${date.getDate()}`);
      months[date.getMonth()] += 1;
    }
    return { year, count, partners: partners.size, days: days.size, months, complete: true, at: Date.now() };
  }

  async function load_last_year(record, year, user_id, hooks = {}) {
    if (record.last_year?.year === year - 1 && record.last_year.complete) return record.last_year;
    // Last year's saved record counts only if it was listed after that year was final (as load_list decides).
    let earlier = await peek_record(`${user_id}:${year - 1}`);
    if (earlier?.list_complete && earlier.list_at >= year_range(year - 1).end + RELIST_WINDOW_MS) {
      record.last_year = summarize_last_year(earlier.list, year - 1);
      return record.last_year;
    }
    let { start: from } = year_range(year - 1);
    let rows = [];
    let cursor = "";
    let waits = 0;
    for (let page = 0; page < MAX_LIST_PAGES * 2; page++) {
      if (hooks.is_cancelled?.()) return null;
      let res = await send({ type: "wrapped_list_page", cursor });
      if (res?.signed_out) return null;
      if (!res?.ok) {
        if (res?.status === 429 && waits < MAX_RATE_LIMIT_WAITS) {
          waits += 1;
          await sleep(RATE_LIMIT_WAIT_MS);
          page -= 1;
          continue;
        }
        return null;
      }
      let older = false;
      for (let row of res.rows) {
        if (row.at < from) {
          older = true;
          break;
        }
        rows.push(row);
      }
      hooks.on_page?.(rows.length);
      if (older || !res.next) {
        record.last_year = summarize_last_year(rows, year - 1);
        return record.last_year;
      }
      cursor = res.next;
      await sleep(LAST_YEAR_PAGE_GAP_MS);
    }
    return null;
  }

  // Every listed trade in the shape NteWrappedStats.compute takes; the ones already read carry gave/got.
  function loaded_trades(record) {
    let gone = new Set(record.gone);
    let out = [];
    for (let row of record.list) {
      if (gone.has(row.id)) continue;
      out.push({ id: row.id, at: row.at, partner: row.partner, ...(record.trades[row.id] || null) });
    }
    return out;
  }

  function progress(record) {
    let gone = new Set(record.gone);
    let total = record.list.filter((row) => !gone.has(row.id)).length;
    let done = record.list.filter((row) => record.trades[row.id]).length;
    return { total, done };
  }

  return {
    send,
    sleep,
    read_record,
    write_record,
    delete_record,
    year_range,
    load_list,
    load_details,
    load_rolimons,
    load_robux,
    load_richest,
    load_last_year,
    summarize_last_year,
    loaded_trades,
    progress,
    eta_ms,
    spread,
    FAST_LANES,
    FAST_RETRY_LIMIT,
    MAX_LIST_PAGES,
  };
})();
