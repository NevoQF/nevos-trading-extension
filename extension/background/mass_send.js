const mass_send_owners_api_url =
  "https://nevos-extension.com/api/mass-send/owners";
const mass_send_send_url = "https://trades.roblox.com/v2/trades/send";
// Time between trades the user can pick, in seconds. Each wait varies up to 15% either way.
const ms_gap_choices = [3, 15, 30, 60, 120];
const mass_send_rate_limit_wait_ms = 61000;
const ms_totp_secret_key = "roblox_totp_secret_b32";
const ms_totp_mode_key = "roblox_totp_storage_mode";
const ms_totp_enc_key = "roblox_totp_encrypted_blob";
const ms_totp_enc_version = 1;
const ms_totp_pbkdf2_iters = 210000;

const ms_2fa_notification_id = "nte_ms_2fa_prompt";
const ms_2fa_focus_key = "nte_ms_focus_2fa";

// ms run: idle -> preparing -> sending/awaiting_2fa/rate-limited -> done | stopped | error; Stop bumps ms_run_seq, but a send already in flight is still recorded
let ms_state = {
  running: false,
  phase: "",
  sent: 0,
  skipped: 0,
  failed: 0,
  remaining: 0,
  total: 0,
  error: "",
  last_failure: "",
  wait_until: 0,
  status: "",
  prompt: null,
  // When the next trade goes out (the wait between trades).
  next_at: 0,
  skip_reasons: {},
  // A test run checks who would get the trade and sends nothing; preview lists them.
  test: false,
  preview: [],
  // Test run: what Roblox said when it blamed our own account. Only a real send can tell if it's true.
  sender_doubt: "",
};
let ms_abort = false;
// Bumped on every run start and stop so a stale loop can never keep sending.
let ms_run_seq = 0;
// Send still in flight from a stopped run; a restart waits for it.
let ms_pending_send = null;
let ms_2fa_timeout_error = "";
const ms_2fa_wait_timeout_ms = 5 * 60 * 1000;
const ms_max_consecutive_failures = 5;
let ms_wake = null;
// ms unlock: locked -> unlocking (re-prompt with error on wrong password) -> unlocked (memory) | manual-only; cleared on run end and Stop
let ms_session_secret = null;
let ms_last_used_totp = null;
let ms_2fa_waiters = [];
let ms_2fa_click_bound = false;

// A stopped or replaced run must never send, prompt, or write ms_state.
function ms_run_live(run_id) {
  return !ms_abort && run_id === ms_run_seq;
}

function ms_default_state() {
  return {
    running: false,
    phase: "",
    sent: 0,
    skipped: 0,
    failed: 0,
    remaining: 0,
    total: 0,
    error: "",
    last_failure: "",
    wait_until: 0,
    status: "",
    prompt: null,
    next_at: 0,
    skip_reasons: {},
    test: false,
    preview: [],
    sender_doubt: "",
  };
}

let ms_keep_alive_timer = 0;

function ms_keep_alive_tick() {
  if (!ms_state.running) return;
  try {
    chrome.runtime.getPlatformInfo(() => {
      chrome.runtime.lastError;
    });
  } catch {}
  clearTimeout(ms_keep_alive_timer);
  ms_keep_alive_timer = setTimeout(ms_keep_alive_tick, 15000);
}

function ms_stop_keep_alive() {
  clearTimeout(ms_keep_alive_timer);
  ms_keep_alive_timer = 0;
}

function ms_sleep(ms) {
  return new Promise((resolve) => {
    let done = false;
    let timer = setTimeout(() => {
      if (done) return;
      done = true;
      ms_wake = null;
      resolve();
    }, Math.max(0, ms));
    ms_wake = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ms_wake = null;
      resolve();
    };
    if (ms_abort) {
      if (ms_wake) ms_wake();
    }
  });
}

function ms_stop_now() {
  ms_abort = true;
  ms_run_seq++;
  if (ms_state.running) {
    ms_state.wait_until = 0;
    ms_state.error = "Cancelled by user";
    ms_state.running = false;
    ms_state.status = "Stopped";
    ms_state.phase = "stopped";
  }
  ms_session_secret = null;
  ms_stop_keep_alive();
  if (ms_wake) {
    ms_wake();
    ms_wake = null;
  }
  ms_finish_2fa_wait(null);
}

function ms_normalize_asset_ids(slots) {
  return (Array.isArray(slots) ? slots : [])
    .map((x) => Number(x))
    .filter((n) => Number.isFinite(n) && n > 0)
    .slice(0, 4);
}

function ms_instances_match_assets(asset_ids, instances) {
  let want = (asset_ids || []).length;
  if (!want || !Array.isArray(instances) || instances.length !== want)
    return false;
  let seen = new Set();
  for (let id of instances) {
    let s = String(id || "").trim();
    if (!s || s === "0" || seen.has(s)) return false;
    seen.add(s);
  }
  return seen.size === want;
}

function ms_copy_instance_ids(instances) {
  return Array.isArray(instances) ? instances.slice() : [];
}

const ms_online_hours_max = 8760; // 1 year; 0 = filter off

function ms_clamp_hours(value) {
  let n = Math.floor(Number(value));
  if (!Number.isFinite(n)) n = 24;
  return Math.max(0, Math.min(ms_online_hours_max, n));
}

function ms_clamp_max_trades(value) {
  let n = Math.floor(Number(value));
  if (!Number.isFinite(n)) n = 25;
  return Math.max(1, Math.min(100, n));
}

const ms_trade_daily_limit_max = 100;
const ms_trade_daily_limit_window_ms = 24 * 60 * 60 * 1000;
const ms_trade_daily_limit_api_max_pages = 15;
const ms_trade_daily_limit_counter_key =
  "nte_trade_daily_limit_counter_trade_ids";
const ms_trade_daily_limit_sent_key = "nte_trade_daily_limit_sent_trade_ids";
const ms_trade_daily_limit_snapshot_key = "nte_trade_daily_limit_snapshot";
const ms_trade_daily_limit_snapshot_ttl_ms = 10 * 60 * 1000;
const ms_trade_daily_limit_record_max_age_ms =
  ms_trade_daily_limit_window_ms + 3600000;

// Roblox's 100/24h limit is per account, so its records are kept per signed-in user.
// Not the 5-minute user cache: right after switching accounts it still names the old one.
let ms_daily_limit_uid_memo = { uid: 0, at: 0 };
async function ms_trade_daily_limit_key(base) {
  if (Date.now() - ms_daily_limit_uid_memo.at > 15000) {
    let uid = 0;
    try {
      uid = Number((await fetch_authenticated_user())?.id) || 0;
    } catch {}
    ms_daily_limit_uid_memo = { uid, at: Date.now() };
  }
  let uid = ms_daily_limit_uid_memo.uid;
  return uid > 0 ? `${base}:${uid}` : base;
}

function ms_prune_trade_daily_limit_records(records, now = Date.now()) {
  let out = {};
  for (let [id, ts] of Object.entries(records || {})) {
    let key = String(id || "").trim();
    let n = Number(ts);
    if (!key || !Number.isFinite(n) || now - n > ms_trade_daily_limit_record_max_age_ms)
      continue;
    out[key] = n;
  }
  return out;
}

function ms_parse_trade_created_ms(trade) {
  let raw =
    trade?.created ||
    trade?.createdAt ||
    trade?.createdDate ||
    trade?.createdUtc ||
    trade?.createdOn;
  let parsed = raw ? new Date(raw).getTime() : NaN;
  return Number.isFinite(parsed) ? parsed : NaN;
}

function ms_trade_daily_limit_trade_id(trade) {
  let id = trade?.id ?? trade?.tradeId;
  return id != null && String(id).trim() ? String(id).trim() : "";
}

async function ms_load_trade_daily_limit_records() {
  let counter_key = await ms_trade_daily_limit_key(ms_trade_daily_limit_counter_key);
  let sent_key = await ms_trade_daily_limit_key(ms_trade_daily_limit_sent_key);
  let raw =
    typeof get_local_values === "function"
      ? await get_local_values([counter_key, sent_key])
      : {};
  return {
    counter: ms_prune_trade_daily_limit_records(raw?.[counter_key]),
    sent: ms_prune_trade_daily_limit_records(raw?.[sent_key]),
  };
}

async function ms_record_trade_daily_limit_send(trade_id) {
  let id = String(trade_id ?? "").trim();
  if (!id || typeof get_local_value !== "function") return;
  let sent_key = await ms_trade_daily_limit_key(ms_trade_daily_limit_sent_key);
  let records = ms_prune_trade_daily_limit_records(
    (await get_local_value(sent_key)) || {},
  );
  if (records[id]) return;
  records[id] = Date.now();
  if (typeof set_local_value === "function") {
    await set_local_value(sent_key, records);
  }
}

async function ms_trade_api_fetch(url, init) {
  if (typeof fetch_trade_api === "function") {
    return fetch_trade_api(url, init);
  }
  return fetch_with_timeout(url, init);
}

async function ms_fetch_outbound_trades_for_daily_limit(cutoff) {
  let trades = [];
  let cursor = "";
  for (let page = 0; page < ms_trade_daily_limit_api_max_pages; page++) {
    let url =
      "https://trades.roblox.com/v1/trades/outbound?limit=100&sortOrder=Desc";
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    let resp = await ms_trade_api_fetch(url, { credentials: "include" });
    if (!resp.ok) {
      throw new Error(`Outbound trades returned ${resp.status}.`);
    }
    let json = await resp.json().catch(() => null);
    let page_trades = Array.isArray(json?.data) ? json.data : [];
    if (!page_trades.length) break;
    let reached_cutoff = false;
    for (let trade of page_trades) {
      let created = ms_parse_trade_created_ms(trade);
      if (Number.isFinite(created) && created < cutoff) {
        reached_cutoff = true;
        break;
      }
      trades.push(trade);
    }
    if (reached_cutoff || !json?.nextPageCursor) break;
    cursor = json.nextPageCursor;
  }
  return trades;
}

async function ms_read_trade_daily_limit_snapshot() {
  if (typeof get_local_value !== "function") return null;
  let snap = await get_local_value(
    await ms_trade_daily_limit_key(ms_trade_daily_limit_snapshot_key),
  );
  if (!snap || typeof snap !== "object") return null;
  let fetched_at = Number(snap.fetched_at) || 0;
  if (
    !fetched_at ||
    Date.now() - fetched_at > ms_trade_daily_limit_snapshot_ttl_ms
  ) {
    return null;
  }
  let max = Math.max(1, Number(snap.max) || ms_trade_daily_limit_max);
  let count = Math.min(max, Math.max(0, Number(snap.count) || 0));
  let remaining = Math.max(
    0,
    Number.isFinite(Number(snap.remaining))
      ? Number(snap.remaining)
      : max - count,
  );
  return {
    ok: true,
    count,
    remaining,
    max,
    at_limit: remaining <= 0 || !!snap.at_limit,
    reset_at: snap.reset_at ?? null,
    source: "snapshot",
  };
}

async function ms_write_trade_daily_limit_snapshot(state) {
  if (typeof set_local_value !== "function" || !state) return;
  try {
    await set_local_value(await ms_trade_daily_limit_key(ms_trade_daily_limit_snapshot_key), {
      count: state.count,
      remaining: state.remaining,
      max: state.max,
      at_limit: state.at_limit,
      reset_at: state.reset_at ?? null,
      fetched_at: Date.now(),
    });
  } catch {}
}

function ms_tab_message(tab_id, message, timeout_ms = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = setTimeout(() => finish(null), timeout_ms);
    function finish(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }
    try {
      chrome.tabs.sendMessage(tab_id, message, (res) => {
        if (chrome.runtime.lastError) finish(null);
        else finish(res ?? null);
      });
    } catch {
      finish(null);
    }
  });
}

async function ms_ask_roblox_tab_trade_daily_limit() {
  if (!chrome?.tabs?.query || !chrome?.tabs?.sendMessage) return null;
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ["*://*.roblox.com/*"] });
  } catch {
    return null;
  }
  tabs = tabs.filter((tab) => tab.active && tab.id != null);
  for (let tab of tabs) {
    if (tab?.id == null) continue;
    try {
      let res = await ms_tab_message(tab.id, {
        type: "nte_get_trade_daily_limit",
      });
      if (!res || res.ok === false) continue;
      let max = Math.max(1, Number(res.max) || ms_trade_daily_limit_max);
      let count = Math.min(max, Math.max(0, Number(res.count) || 0));
      let remaining = Math.max(
        0,
        Number.isFinite(Number(res.remaining))
          ? Number(res.remaining)
          : max - count,
      );
      let state = {
        ok: true,
        count,
        remaining,
        max,
        at_limit: remaining <= 0 || !!res.at_limit,
        reset_at: res.reset_at ?? null,
        source: "tab",
      };
      await ms_write_trade_daily_limit_snapshot(state);
      return state;
    } catch {}
  }
  return null;
}

async function ms_compute_trade_daily_limit() {
  let now = Date.now();
  let cutoff = now - ms_trade_daily_limit_window_ms;
  let { counter, sent } = await ms_load_trade_daily_limit_records();
  let excluded = new Set(Object.keys(counter || {}));
  let created_by_id = new Map();
  let outbound = await ms_fetch_outbound_trades_for_daily_limit(cutoff);
  for (let trade of outbound) {
    let id = ms_trade_daily_limit_trade_id(trade);
    if (!id || excluded.has(id)) continue;
    let created = ms_parse_trade_created_ms(trade);
    if (!Number.isFinite(created) || created < cutoff) continue;
    let existing = created_by_id.get(id);
    if (!existing || created < existing) created_by_id.set(id, created);
  }
  for (let [id, ts] of Object.entries(sent || {})) {
    let key = String(id || "").trim();
    let created = Number(ts);
    if (
      !key ||
      !Number.isFinite(created) ||
      created < cutoff ||
      excluded.has(key) ||
      created_by_id.has(key)
    )
      continue;
    created_by_id.set(key, created);
  }
  let timestamps = [...created_by_id.values()].sort((a, b) => a - b);
  let count = Math.min(ms_trade_daily_limit_max, timestamps.length);
  let remaining = Math.max(0, ms_trade_daily_limit_max - count);
  let at_limit = remaining <= 0;
  let reset_at =
    at_limit && timestamps.length
      ? timestamps[0] + ms_trade_daily_limit_window_ms
      : null;
  return {
    ok: true,
    count,
    remaining,
    max: ms_trade_daily_limit_max,
    at_limit,
    reset_at,
    source: "api",
  };
}

async function ms_get_trade_daily_limit() {
  let from_tab = await ms_ask_roblox_tab_trade_daily_limit();
  if (from_tab) return from_tab;

  let snapshot = await ms_read_trade_daily_limit_snapshot();
  if (snapshot) return snapshot;

  try {
    let computed = await ms_compute_trade_daily_limit();
    await ms_write_trade_daily_limit_snapshot(computed);
    return computed;
  } catch (err) {
    let stale = null;
    if (typeof get_local_value === "function") {
      let snap = await get_local_value(
        await ms_trade_daily_limit_key(ms_trade_daily_limit_snapshot_key),
      );
      if (snap && typeof snap === "object") {
        let max = Math.max(1, Number(snap.max) || ms_trade_daily_limit_max);
        let count = Math.min(max, Math.max(0, Number(snap.count) || 0));
        let remaining = Math.max(0, max - count);
        stale = {
          ok: true,
          count,
          remaining,
          max,
          at_limit: remaining <= 0,
          reset_at: snap.reset_at ?? null,
          source: "stale_snapshot",
        };
      }
    }
    if (stale) return stale;
    return {
      ok: false,
      count: 0,
      remaining: ms_trade_daily_limit_max,
      max: ms_trade_daily_limit_max,
      at_limit: false,
      reset_at: null,
      error: err?.message || String(err),
    };
  }
}

function ms_tradable_target_id(item) {
  return (
    parseInt(
      item?.itemTarget?.targetId ??
        item?.itemTarget?.id ??
        item?.itemTarget?.itemId ??
        item?.itemTarget?.assetId ??
        item?.assetId ??
        item?.targetId ??
        item?.itemId ??
        item?.asset?.id ??
        item?.asset?.assetId ??
        item?.item?.id ??
        0,
      10,
    ) || 0
  );
}

function ms_instance_id_from_row(row) {
  if (!row || typeof row !== "object") return "";
  let id =
    row.collectibleItemInstanceId ??
    row.collectibleItemInstance?.collectibleItemInstanceId ??
    row.collectibleItemInstance?.id ??
    row.instanceId ??
    row.userAssetId ??
    row.userAsset?.id ??
    row.userAsset?.userAssetId ??
    "";
  return id == null ? "" : String(id).trim();
}

function ms_collect_instance_ids(item) {
  let out = [];
  let seen = new Set();
  let push = (row) => {
    if (!row || row.isOnHold === true) return;
    let id = ms_instance_id_from_row(row);
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  let instances = Array.isArray(item?.instances) ? item.instances : [];
  if (instances.length) {
    for (let inst of instances) push(inst);
  }
  // Some responses only put the instance id on the parent row.
  push(item);
  return out;
}

function ms_item_has_on_hold(item) {
  return ms_item_hold_count(item) > 0;
}

function ms_item_instance_rows(item) {
  return Array.isArray(item?.instances) && item.instances.length
    ? item.instances
    : [item];
}

function ms_item_hold_count(item) {
  let held = 0;
  for (let row of ms_item_instance_rows(item)) {
    if (row && row.isOnHold === true) held += 1;
  }
  return held;
}

function ms_item_copy_count(item) {
  let total = 0;
  for (let row of ms_item_instance_rows(item)) {
    if (row) total += 1;
  }
  return total;
}

function ms_item_display_name(item, asset_id, item_data) {
  let name =
    item?.itemName || item?.name || item?.itemTarget?.name || "";
  let roli =
    typeof get_rolimons_item === "function"
      ? get_rolimons_item(item_data, asset_id, name)
      : null;
  let acronym = Array.isArray(roli) ? String(roli[1] || "").trim() : "";
  if (acronym) return acronym;
  if (name) return String(name).trim();
  if (Array.isArray(roli) && roli[0]) return String(roli[0]).trim();
  return `#${asset_id}`;
}

function ms_item_search_terms(asset_id, item_data) {
  let terms = [];
  let push = (value) => {
    let term = String(value || "").trim();
    if (!term || terms.includes(term)) return;
    terms.push(term);
  };
  let roli =
    typeof get_rolimons_item === "function"
      ? get_rolimons_item(item_data, asset_id, "")
      : null;
  if (Array.isArray(roli)) {
    push(roli[1]);
    push(roli[0]);
    let full = String(roli[0] || "").trim();
    if (full) {
      let word = full
        .split(/\s+/)
        .map((part) => part.trim())
        .find((part) => part.length > 2 && !/^(the|and|for|of)$/i.test(part));
      push(word);
    }
  }
  return terms;
}

async function ms_fetch_tradable_items(user_id, options = {}) {
  let id = String(user_id || "").trim();
  if (!/^\d+$/.test(id)) return [];
  let search = String(options.search || "").trim();
  let max_pages = search ? 8 : 120;
  let items = [];
  let cursor = "";
  // Roblox often breaks tradableItems pagination at higher limits.
  let limit = "25";
  let status_source = options.statusSource || "ms";
  let report_status = options.reportStatus === true;
  // Picker loads are read-only; a stale Stop flag must not empty them.
  let ignore_abort = options.ignoreAbort === true;
  let wait_prev_status = null,
    wait_owner = ms_state;
  if (report_status && typeof nte_inventory_load_status === "function") {
    nte_inventory_load_status(status_source, "Loading your items…");
  }
  for (let page = 0; page < max_pages; page++) {
    if (ms_abort && !ignore_abort) break;
    let params = new URLSearchParams({
      limit,
      sortOrder: "Desc",
    });
    if (!search) params.set("sortBy", "CreationTime");
    if (search) params.set("search", search);
    if (cursor) params.set("cursor", cursor);
    let url = `https://trades.roblox.com/v2/users/${id}/tradableitems?${params.toString()}`;
    let res = null;
    if (typeof nte_fetch_inventory_with_retries === "function") {
      res = await nte_fetch_inventory_with_retries(
        url,
        { credentials: "include" },
        {
          source: status_source,
          silent: !report_status,
          // A run used to sit on "Resolving your offer items…" through these waits.
          // "" ends a wait and puts the run's own status back.
          // Only this run's state: a stopped run still waiting must not write into a newer one.
          on_wait: (text) => {
            if (ms_state !== wait_owner || !wait_owner.running || report_status) return;
            if (text) {
              wait_prev_status ??= wait_owner.status;
              wait_owner.status = `Roblox is slowing item loading. ${text}`;
            } else if (wait_prev_status != null) {
              wait_owner.status = wait_prev_status;
              wait_prev_status = null;
            }
          },
        },
      );
    } else {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (ms_abort && !ignore_abort) break;
        try {
          res = await fetch_with_timeout(url, { credentials: "include" });
        } catch {
          res = null;
        }
        if (res && res.status !== 429 && res.status < 500) break;
        if (attempt < 2) await ms_sleep(350 * (attempt + 1));
      }
    }
    if (!res || (ms_abort && !ignore_abort)) break;
    if (res.status === 401 || res.status === 403) return items;
    if (!res.ok) {
      if (res.status === 429 && !items.length) {
        throw new Error(
          "Rate limited (429). Wait a bit, then open the picker again.",
        );
      }
      break;
    }
    let data = await res.json().catch(() => null);
    if (!data) break;
    let page_items = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.data)
        ? data.data
        : [];
    items = items.concat(page_items);
    cursor = data.nextPageCursor || "";
    if (!cursor) break;
  }
  return items;
}

function ms_resolve_instances_for_assets(items, asset_ids, options = {}) {
  let needed = {};
  for (let id of asset_ids) {
    let key = String(id);
    needed[key] = (needed[key] || 0) + 1;
  }
  let collected = [];
  let matched_rows = {};
  let used_ids = new Set(
    [...(options.used_ids || [])].map((id) => String(id || "").trim()).filter(Boolean),
  );
  for (let item of items || []) {
    let target = String(ms_tradable_target_id(item) || "");
    if (!target || !needed[target]) continue;
    if (!matched_rows[target]) matched_rows[target] = item;
    let instances = ms_collect_instance_ids(item).filter(
      (id) => !used_ids.has(String(id)),
    );
    while (needed[target] > 0 && instances.length) {
      let inst = instances.shift();
      used_ids.add(String(inst));
      collected.push(inst);
      needed[target]--;
    }
  }
  let missing = Object.keys(needed).filter((key) => needed[key] > 0);
  if (
    !missing.length &&
    ms_instances_match_assets(asset_ids, collected)
  )
    return { ok: true, instances: collected.slice(), missing: [] };
  if (!missing.length) {
    return {
      ok: false,
      missing: asset_ids.map(String),
      error: "Could not resolve a unique copy for every requested item.",
    };
  }

  let item_data = options.item_data || null;
  let on_hold_labels = [];
  let missing_labels = [];
  for (let key of missing) {
    let row = matched_rows[key] || null;
    let label = ms_item_display_name(row, key, item_data);
    if (row && ms_item_has_on_hold(row) && !ms_collect_instance_ids(row).length) {
      on_hold_labels.push(label);
    } else {
      missing_labels.push(label);
    }
  }
  if (on_hold_labels.length) {
    return {
      ok: false,
      missing,
      error:
        on_hold_labels.length === 1
          ? `${on_hold_labels[0]} is on hold.`
          : `These items are on hold: ${on_hold_labels.join(", ")}.`,
    };
  }
  return {
    ok: false,
    missing,
    error:
      missing_labels.length === 1
        ? `${missing_labels[0]} is not available to trade.`
        : `These items are not available to trade: ${missing_labels.join(", ")}.`,
  };
}

async function ms_resolve_instances_for_user(user_id, asset_ids, options = {}) {
  let item_data = options.item_data || null;
  let items = await ms_fetch_tradable_items(user_id);
  let resolved = ms_resolve_instances_for_assets(items, asset_ids, { item_data });
  if (resolved.ok || ms_abort) return resolved;

  let missing = Array.isArray(resolved.missing) ? resolved.missing : [];
  if (!missing.length) return resolved;

  let searched = new Set();
  for (let asset_id of missing) {
    if (ms_abort) break;
    for (let term of ms_item_search_terms(asset_id, item_data)) {
      let key = term.toLowerCase();
      if (!key || searched.has(key)) continue;
      searched.add(key);
      let extra = await ms_fetch_tradable_items(user_id, { search: term });
      if (extra.length) items = items.concat(extra);
    }
  }
  return ms_resolve_instances_for_assets(items, asset_ids, { item_data });
}

async function ms_fetch_outbound_user_ids() {
  let ids = new Set();
  let cursor = "";
  for (let page = 0; page < 50; page++) {
    if (ms_abort) break;
    let url =
      "https://trades.roblox.com/v1/trades/outbound?limit=100&sortOrder=Desc";
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    let resp = await fetch_with_timeout(url, { credentials: "include" });
    if (!resp.ok || ms_abort) break;
    let json = await resp.json().catch(() => null);
    if (!json) break;
    for (let trade of json.data || []) {
      let uid =
        Number(
          trade?.user?.id ??
            trade?.opponent?.id ??
            trade?.player?.id ??
            trade?.userId ??
            0,
        ) || 0;
      if (uid > 0) ids.add(uid);
    }
    cursor = json.nextPageCursor || "";
    if (!cursor) break;
  }
  return ids;
}

// Rolimons sometimes fails one lookup (about 1 in 20); a short wait usually fixes it.
const ms_owners_retry_waits_ms = [4000, 10000];

async function ms_fetch_owners(asset_ids) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ms_fetch_owners_once(asset_ids);
    } catch (err) {
      if (!err?.retryable || ms_abort) throw err;
      // Our server can't reach Rolimons: load the owner lists from this browser instead.
      if (attempt === 0) {
        ms_state.status = "Loading owners from Rolimons…";
        let owners = await ms_fetch_owners_from_rolimons(asset_ids).catch(() => null);
        if (owners) return owners;
      }
      let wait = ms_owners_retry_waits_ms[attempt];
      if (wait == null || ms_abort) throw err;
      ms_state.status = "Loading owners… (retrying)";
      await ms_sleep(wait);
      if (ms_abort) throw err;
    }
  }
}

// One item's owner rows from its Rolimons page (assets at /item, bundles such as dynamic heads at /bundle).
async function ms_fetch_rolimons_owner_rows(asset_id) {
  for (let kind of ["item", "bundle"]) {
    let res = await fetch_with_timeout(`https://www.rolimons.com/${kind}/${asset_id}`, { credentials: "omit" }, 60000);
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`Rolimons returned ${res.status}.`);
    let match = (await res.text()).match(/var bc_copies_data = ({.*?});/s);
    let copies = match ? JSON.parse(match[1]) : null;
    if (!Array.isArray(copies?.owner_ids)) throw new Error("Rolimons owner data missing.");
    let rows = new Map();
    copies.owner_ids.forEach((id, i) => {
      let user_id = Number(id) || 0;
      if (!(user_id > 0)) return;
      let last_online = ms_parse_last_online(copies.bc_last_online?.[i]);
      let owned_since = ms_parse_owned_since(copies.bc_updated?.[i]);
      let prev = rows.get(user_id);
      rows.set(user_id, ms_merge_owner_row(prev, { user_id, last_online, owned_since }));
    });
    return rows;
  }
  throw new Error("Item not found on Rolimons.");
}

// Same merge as the server: latest last online, earliest owned since (longest hold).
function ms_merge_owner_row(prev, cur) {
  if (!prev) return cur;
  let pick = (a, b, fn) => (a == null ? b : b == null ? a : fn(a, b));
  return {
    user_id: cur.user_id,
    last_online: pick(prev.last_online, cur.last_online, Math.max),
    owned_since: pick(prev.owned_since, cur.owned_since, Math.min),
  };
}

// Owners of every requested item (people who own all of them).
async function ms_fetch_owners_from_rolimons(asset_ids) {
  let common = null;
  for (let asset_id of asset_ids) {
    if (ms_abort) return null;
    let rows = await ms_fetch_rolimons_owner_rows(asset_id);
    if (!common) {
      common = rows;
      continue;
    }
    let next = new Map();
    for (let [user_id, row] of common) {
      if (rows.has(user_id)) next.set(user_id, ms_merge_owner_row(row, rows.get(user_id)));
    }
    common = next;
  }
  return common ? [...common.values()] : [];
}

async function ms_fetch_owners_once(asset_ids) {
  let res = await fetch_with_timeout(mass_send_owners_api_url, {
    method: "POST",
    headers:
      typeof nte_api_headers === "function"
        ? nte_api_headers({ "Content-Type": "application/json" })
        : {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-NTE-Client": "nte-x7Km2Qp9Wv4s",
            "From-Extension": "1",
          },
    body: JSON.stringify({ asset_ids: asset_ids.map(String) }),
    cache: "no-store",
    credentials: "omit",
  }, 180000).catch((err) => {
    // Unreachable (no status at all): same advice as a 502. A timeout keeps its own message.
    if (/abort|timed? ?out/i.test(String(err?.message || err))) throw err;
    throw Object.assign(
      new Error("Our server seems to be down. Let Nevo know in the Discord server and try again later."),
      { retryable: true },
    );
  }); // server scrapes through proxies and retries
  let payload = await res.json().catch(() => null);
  if (
    !res.ok ||
    !payload?.ok ||
    !Array.isArray(payload.owners) ||
    (typeof is_nte_api_decoy_response === "function" &&
      is_nte_api_decoy_response(payload))
  ) {
    let server_error = [502, 503, 504, 520, 521, 522, 523, 524].includes(res.status);
    // Our server's own 502 means Rolimons didn't answer; a bare 5xx means the server itself is unreachable.
    throw Object.assign(
      new Error(
        payload?.error
          ? `${payload.error} Try again in a minute.`
          : server_error
            ? `Our server seems to be down (error ${res.status}). Let Nevo know in the Discord server and try again later.`
            : `Owners API returned ${res.status || 0}.`,
      ),
      { retryable: server_error },
    );
  }
  return payload.owners;
}

function ms_parse_last_online(ts) {
  if (ts == null || ts === "") return null;
  let n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Rolimons uses unix seconds; tolerate ms just in case.
  if (n > 1e12) n = Math.floor(n / 1000);
  return n;
}

function ms_parse_owned_since(ts) {
  return ms_parse_last_online(ts);
}

function ms_clamp_max_owned_days(value) {
  let n = Math.floor(Number(value));
  if (!Number.isFinite(n)) n = 0;
  return Math.max(0, Math.min(3650, n));
}

function ms_filter_owners_by_hours(owners, hours, self_id) {
  let hours_n = ms_clamp_hours(hours);
  let now = Math.floor(Date.now() / 1000);
  let max_age = hours_n * 3600;
  let out = [];
  for (let row of owners || []) {
    let user_id = Number(row?.user_id) || 0;
    if (!(user_id > 0) || user_id === self_id) continue;
    let last_online = ms_parse_last_online(row?.last_online);
    // 0 hours = filter off (still skip self / invalid ids).
    if (hours_n > 0) {
      if (last_online == null || now - last_online > max_age) continue;
    }
    out.push({
      user_id,
      last_online,
      owned_since: ms_parse_owned_since(row?.owned_since),
    });
  }
  return out;
}

// Rolimons stopped dating face owners, so an item whose newest date is this old has no usable recent dates.
const ms_owned_dates_stale_days = 30;

function ms_filter_owners_by_owned_days(candidates, max_owned_days, all_owners = candidates) {
  let days = ms_clamp_max_owned_days(max_owned_days);
  if (!(days > 0) || !Array.isArray(candidates) || !candidates.length) {
    return candidates || [];
  }
  let now = Math.floor(Date.now() / 1000);
  let max_age = days * 86400;
  // Undated owners are dropped when the item's dates are current. When most are undated, or the
  // newest date is stale (faces), anyone who got the item lately is undated, so keep those.
  let dated = candidates.filter((row) => ms_parse_owned_since(row?.owned_since) != null).length;
  let newest = 0;
  for (let row of all_owners || []) newest = Math.max(newest, ms_parse_owned_since(row?.owned_since) || 0);
  let keep_undated =
    dated < candidates.length * 0.5 || now - newest > ms_owned_dates_stale_days * 86400;
  let out = [];
  for (let row of candidates) {
    let owned_since = ms_parse_owned_since(row?.owned_since);
    if (owned_since == null) {
      if (keep_undated) out.push(row);
      continue;
    }
    if (now - owned_since > max_age) continue;
    out.push(row);
  }
  return out;
}

// "Skip richest": owners in the top N of Rolimons' value leaderboard are left out.
// The leaderboard is a plain page of 50 players; the ids are kept for a day.
const ms_richest_max = 1000;
const ms_richest_page_size = 50;
const ms_richest_cache_key = "mass_send_richest_ids";
const ms_richest_cache_ms = 24 * 60 * 60 * 1000;
const ms_richest_page_gap_ms = 1200;

function ms_clamp_skip_richest(value) {
  let n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(ms_richest_max, n);
}

// Player ids on one leaderboard page, in rank order.
function ms_parse_richest_page(html) {
  let ids = [];
  for (let match of String(html || "").matchAll(/href="\/player\/(\d+)"/g)) {
    let id = Number(match[1]);
    if (id > 0 && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

async function ms_fetch_richest_ids(top_n, on_status) {
  let want = ms_clamp_skip_richest(top_n);
  if (!want) return [];
  let cached = await get_local_value(ms_richest_cache_key);
  let cached_ids = Array.isArray(cached?.ids) ? cached.ids : [];
  let cache_covers = cached_ids.length >= want;
  if (cache_covers && Date.now() - (Number(cached?.at) || 0) < ms_richest_cache_ms)
    return cached_ids.slice(0, want);
  let ids = [];
  let pages = Math.ceil(want / ms_richest_page_size);
  try {
    for (let page = 1; page <= pages; page++) {
      if (ms_abort) return [];
      on_status?.(`Loading Rolimons' richest players (${page}/${pages})…`);
      let res = await fetch_with_timeout(
        `https://www.rolimons.com/leaderboard/${page}`,
        { credentials: "omit" },
        60000,
      );
      if (!res.ok) throw new Error(`Rolimons returned ${res.status}`);
      let page_ids = ms_parse_richest_page(await res.text());
      // A full page has 50 players; far fewer means the page is not the leaderboard we know.
      if (page_ids.length < ms_richest_page_size / 2) throw new Error("the page could not be read");
      for (let id of page_ids) if (!ids.includes(id)) ids.push(id);
      if (page < pages) await ms_sleep(ms_richest_page_gap_ms);
    }
  } catch (err) {
    // An older saved list still beats sending to people the user asked to skip.
    if (cache_covers) return cached_ids.slice(0, want);
    throw new Error(
      `Couldn't load Rolimons' richest players list (${err?.message || err}). Set Skip richest to 0, or try again later.`,
    );
  }
  await set_local_value(ms_richest_cache_key, { at: Date.now(), ids });
  return ids.slice(0, want);
}

function ms_filter_richest_users(candidates, richest_ids) {
  let richest = new Set((richest_ids || []).map(Number));
  if (!richest.size) return candidates || [];
  return (candidates || []).filter((row) => !richest.has(Number(row?.user_id) || 0));
}

// Everyone on the account's friends list, 50 a page (Roblox allows 1,000 friends).
async function ms_fetch_friend_ids(self_id) {
  let ids = new Set();
  let cursor = "";
  try {
    for (let page = 0; page < 40; page++) {
      if (ms_abort) return ids;
      let url = `https://friends.roblox.com/v1/users/${self_id}/friends/find?limit=50`;
      if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
      let resp = await fetch_with_timeout(url, { credentials: "include" });
      for (let tries = 0; resp.status === 429 && tries < 3 && !ms_abort; tries++) {
        await ms_sleep(10000);
        resp = await fetch_with_timeout(url, { credentials: "include" });
      }
      if (!resp.ok) throw new Error(`Roblox returned ${resp.status}`);
      let data = await resp.json();
      if (!Array.isArray(data?.PageItems)) throw new Error("the list could not be read");
      for (let row of data.PageItems) if (Number(row?.id) > 0) ids.add(Number(row.id));
      cursor = data.NextCursor || "";
      if (!cursor) break;
    }
  } catch (err) {
    // Sending to friends the user asked to skip would be worse than not sending.
    throw new Error(`Couldn't load your friends list (${err?.message || err}). Turn off Skip friends, or try again later.`);
  }
  return ids;
}

function ms_filter_blocked_users(candidates, blocked_users) {
  if (!Array.isArray(candidates) || !candidates.length) return candidates || [];
  let blocked = new Set();
  for (let row of blocked_users || []) {
    let id = Number(row?.user_id) || 0;
    if (id > 0) blocked.add(id);
  }
  if (!blocked.size) return candidates;
  return candidates.filter((row) => !blocked.has(Number(row?.user_id) || 0));
}

const mass_send_recent_key = "mass_send_recent";
const mass_send_recent_max = 25;
const mass_send_history_key = "mass_send_sent_history";
const mass_send_history_max = 5000;

async function ms_load_recent_sends() {
  if (typeof get_local_value !== "function") return [];
  let raw = await get_local_value(mass_send_recent_key);
  return Array.isArray(raw) ? raw : [];
}

async function ms_load_sent_history() {
  if (typeof get_local_value !== "function") return [];
  let raw = await get_local_value(mass_send_history_key);
  return Array.isArray(raw) ? raw : [];
}

async function ms_remember_sent_user(user_id, at = Date.now()) {
  if (typeof set_local_value !== "function") return;
  let id = Number(user_id) || 0;
  if (!(id > 0)) return;
  let stamp = Number(at) || Date.now();
  let list = await ms_load_sent_history();
  let out = [{ user_id: id, at: stamp }];
  let seen = new Set([id]);
  for (let row of list) {
    let uid = Number(row?.user_id) || 0;
    if (!(uid > 0) || seen.has(uid)) continue;
    seen.add(uid);
    out.push({
      user_id: uid,
      at: Number(row?.at) || 0,
    });
    if (out.length >= mass_send_history_max) break;
  }
  await set_local_value(mass_send_history_key, out);
}

function ms_filter_avoid_recent_recipients(candidates, history, days) {
  let n = Math.floor(Number(days));
  if (!(n > 0) || !Array.isArray(candidates) || !candidates.length) {
    return candidates || [];
  }
  let cutoff = Date.now() - n * 86400000;
  let blocked = new Set();
  for (let row of history || []) {
    let uid = Number(row?.user_id) || 0;
    let at = Number(row?.at) || 0;
    if (uid > 0 && at >= cutoff) blocked.add(uid);
  }
  if (!blocked.size) return candidates;
  return candidates.filter((row) => !blocked.has(Number(row?.user_id) || 0));
}

// People who couldn't get a trade are skipped for a week: "<user id>" when they can't trade with us,
// "<user id>:<asset id>" when they no longer have an item we asked for.
const mass_send_couldnt_key = "mass_send_couldnt_send";
const ms_couldnt_ms = 7 * 86400000;
// A skipped person costs a few quick requests; this pause keeps a run of skips gentle on Roblox.
const ms_skip_pause_ms = 600;
// Roblox now and then says our own account can't trade when it can, so only the send itself is believed.
// This many sends in a row refused because of our account, this far apart, stop the run.
const ms_max_sender_refusals = 3;
const ms_sender_refusal_pause_ms = 5000;

async function ms_load_couldnt() {
  let raw = typeof get_local_value === "function" ? await get_local_value(mass_send_couldnt_key) : null;
  let cutoff = Date.now() - ms_couldnt_ms;
  return Object.fromEntries(Object.entries(raw && typeof raw === "object" ? raw : {}).filter(([, at]) => Number(at) >= cutoff));
}

async function ms_remember_couldnt(keys) {
  if (typeof set_local_value !== "function" || !keys.length) return;
  let list = await ms_load_couldnt();
  for (let key of keys) list[key] = Date.now();
  await set_local_value(mass_send_couldnt_key, list);
}

function ms_filter_couldnt(candidates, couldnt, asset_ids) {
  return candidates.filter((row) => {
    let uid = Number(row?.user_id) || 0;
    return !couldnt[uid] && !asset_ids.some((id) => couldnt[`${uid}:${id}`]);
  });
}

// Roblox answers { canTrade, status }, e.g. CanTrade or ReceiverCannotTrade. An error or a 429 gives null,
// and the send itself finds out.
async function ms_can_trade_with(user_id) {
  try {
    let resp = await fetch_with_timeout(`https://trades.roblox.com/v1/users/${user_id}/can-trade-with`, { credentials: "include" });
    let data = resp.ok ? await resp.json() : null;
    return typeof data?.canTrade === "boolean" ? data : null;
  } catch {
    return null;
  }
}

// Roblox names the side that can't trade in `field` (7 can't trade, 10 invalid partner, 22 privacy too strict).
function ms_is_sender_refusal(data) {
  let err = data?.errors?.[0];
  return [7, 10, 22].includes(Number(err?.code)) && /sender/i.test(String(err?.field || ""));
}

function ms_sender_cannot_trade_error(status) {
  return `Roblox won't let your account trade with these people (${status}). Check that your account can trade, and that Roblox Settings → Privacy lets everyone trade with you.`;
}

// Owner lists lag behind real trades. Roblox's inventory says quickly whether they still have an item;
// only a clear "fewer copies than asked for" counts, anything else leaves it to the full check.
async function ms_lacks_asset(user_id, asset_id, need, item_data) {
  if (item_data?.bundleIds?.[String(asset_id)]) return false;
  try {
    let resp = await fetch_with_timeout(`https://inventory.roblox.com/v1/users/${user_id}/items/Asset/${asset_id}?limit=10`, { credentials: "include" });
    let data = resp.ok ? await resp.json() : null;
    return Array.isArray(data?.data) && data.data.length < need;
  } catch {
    return false;
  }
}

// Reasons: cant_trade (their settings or account), gone (they no longer have an item), no_copy (no free copy).
function ms_skip(state, reason) {
  state.skipped++;
  state.skip_reasons = { ...state.skip_reasons, [reason]: (state.skip_reasons?.[reason] || 0) + 1 };
}

function ms_gap_ms(seconds) {
  let s = ms_gap_choices.includes(Number(seconds)) ? Number(seconds) : ms_gap_choices[0];
  return Math.round(s * 1000 * (0.85 + Math.random() * 0.3));
}

async function ms_record_recent_send(entry) {
  if (typeof set_local_value !== "function") return;
  let list = await ms_load_recent_sends();
  let offer_items = Array.isArray(entry?.offer_items)
    ? entry.offer_items.slice(0, 4)
    : [];
  let request_items = Array.isArray(entry?.request_items)
    ? entry.request_items.slice(0, 4)
    : [];
  let user_id = Number(entry?.user_id) || 0;
  let at = Number(entry?.at) || Date.now();
  list.unshift({
    user_id,
    name: String(entry?.name || "").trim().slice(0, 40),
    last_online: ms_parse_last_online(entry?.last_online),
    at,
    offer_items,
    request_items,
    offer_robux: ms_clamp_robux(entry?.offer_robux),
    request_robux: ms_clamp_robux(entry?.request_robux),
  });
  if (list.length > mass_send_recent_max) list = list.slice(0, mass_send_recent_max);
  await set_local_value(mass_send_recent_key, list);
  await ms_remember_sent_user(user_id, at);
}

function ms_item_summaries_for_assets(asset_ids, item_data) {
  if (typeof trade_ads_item_summaries === "function") {
    return trade_ads_item_summaries(asset_ids, item_data);
  }
  return (asset_ids || []).slice(0, 4).map((id) => ({
    id: Number(id),
    name: null,
    value: null,
    rap: null,
  }));
}

async function ms_fetch_username(user_id) {
  let id = Number(user_id) || 0;
  if (!(id > 0)) return "";
  try {
    let res = await fetch_with_timeout(`https://users.roblox.com/v1/users/${id}`, {
      credentials: "include",
    });
    if (!res.ok) return "";
    let data = await res.json().catch(() => null);
    return String(data?.name || data?.displayName || "").trim();
  } catch {
    return "";
  }
}

async function ms_inventory_for_picker() {
  let me = await (typeof get_authenticated_user_cached === "function"
    ? get_authenticated_user_cached()
    : null);
  if (!me?.id) {
    let auth_res = await fetch_with_timeout(
      "https://users.roblox.com/v1/users/authenticated",
      { credentials: "include" },
    );
    if (!auth_res.ok) throw new Error("Sign in to Roblox first.");
    me = await auth_res.json();
  }
  let self_id = Number(me?.id) || 0;
  if (!(self_id > 0)) throw new Error("Sign in to Roblox first.");

  let raw = await ms_fetch_tradable_items(self_id, {
    reportStatus: true,
    statusSource: "ms",
    ignoreAbort: true,
  });
  let item_data =
    typeof get_cached_item_data === "function" ? await get_cached_item_data() : null;
  let enriched = [];
  let by_asset = new Map();
  for (let row of raw || []) {
    let asset_id = ms_tradable_target_id(row);
    if (!(asset_id > 0)) continue;
    let free_ids = ms_collect_instance_ids(row);
    let on_hold_count = ms_item_hold_count(row);
    let copy_count = ms_item_copy_count(row);
    let prev = by_asset.get(asset_id);
    if (prev) {
      let seen_free = new Set(prev.free_ids);
      for (let id of free_ids) {
        if (!seen_free.has(id)) prev.free_ids.push(id);
      }
      prev.on_hold_count += on_hold_count;
      prev.copy_count += copy_count;
      continue;
    }
    by_asset.set(asset_id, {
      row,
      free_ids,
      on_hold_count,
      copy_count,
    });
  }
  for (let [asset_id, entry] of by_asset) {
    let { row, free_ids, on_hold_count, copy_count } = entry;
    // Keep fully held copies visible with a hold badge, but not selectable.
    if (!free_ids.length && !on_hold_count) continue;
    let name =
      row?.itemName ||
      row?.name ||
      row?.itemTarget?.name ||
      `#${asset_id}`;
    let roli =
      typeof get_rolimons_item === "function"
        ? get_rolimons_item(item_data, asset_id, name)
        : null;
    let acronym = Array.isArray(roli) ? String(roli[1] || "") : "";
    let value =
      typeof trade_ads_effective_value === "function" && roli
        ? trade_ads_effective_value(roli)
        : 0;
    let ui =
      typeof trade_ads_row_ui_metrics === "function"
        ? trade_ads_row_ui_metrics(roli)
        : { valueLine: value, rap: 0, projected: false };
    enriched.push({
      assetId: asset_id,
      name: name || "",
      value,
      valueLine: ui.valueLine,
      rap: ui.rap,
      projected: ui.projected,
      acronym,
      onHoldCount: on_hold_count,
      copyCount: copy_count,
      isOnHold: on_hold_count > 0,
      tradable: free_ids.length > 0,
      thumbType:
        item_data?.bundleIds?.[String(asset_id)] ? "Bundle" : "Asset",
    });
  }
  enriched.sort((a, b) => b.value - a.value);
  return { items: enriched, userId: self_id };
}

async function ms_get_csrf() {
  if (typeof ta_get_csrf === "function") return ta_get_csrf();
  let resp = await fetch_with_timeout("https://auth.roblox.com/v2/logout", {
    method: "POST",
    credentials: "include",
  });
  return resp.headers.get("x-csrf-token") || "";
}

// Roblox's per-minute send limit clears after one wait. A 429 that outlasts five waits is its
// 24-hour cap, which our own count can only estimate, so the run stops instead of waiting forever.
const ms_max_rate_limit_waits = 5;
const ms_rate_limit_stuck_error =
  "Roblox kept rate limiting trade sends for 5 minutes. Its limit of 100 trades in 24 hours is probably used up: trades sent from another device or tool count too, even ones already declined. Try again in a few hours.";
// When our own count already said 0 left, the first 429 confirms it: no waiting.
const ms_daily_limit_used_error =
  "Roblox turned down the first trade: its limit of 100 trades in 24 hours is used up. Trades sent from another device or tool count too, even ones already declined. Try again in a few hours.";

async function ms_wait_rate_limit(run_id, attempt = 1) {
  if (!ms_run_live(run_id)) return;
  let ends = Date.now() + mass_send_rate_limit_wait_ms;
  ms_state.wait_until = ends;
  while (ms_run_live(run_id) && Date.now() < ends) {
    let left = Math.max(0, Math.ceil((ends - Date.now()) / 1000));
    ms_state.status = `Rate limited by Roblox. Waiting ${left}s (try ${attempt} of ${ms_max_rate_limit_waits})`;
    let slice = Math.min(1000, Math.max(0, ends - Date.now()));
    if (slice <= 0) break;
    await ms_sleep(slice);
  }
  if (run_id === ms_run_seq) ms_state.wait_until = 0;
}

const ms_send_unknown_error =
  "Roblox didn't answer in time, so the last trade may or may not have been sent. Check your outbound trades, then start again.";

function ms_clamp_robux(value) {
  let n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(1_000_000_000, n);
}

async function ms_send_trade_with_rate_limit(
  run_id,
  csrf,
  self_id,
  recipient_id,
  offer_instances,
  their_instances,
  offer_robux = 0,
  request_robux = 0,
  max_waits = ms_max_rate_limit_waits,
) {
  let send = async () => {
    try {
      return await ms_send_trade(
        csrf,
        self_id,
        recipient_id,
        offer_instances,
        their_instances,
        offer_robux,
        request_robux,
        true,
        run_id,
      );
    } catch (err) {
      if (err?.ms_send_unknown)
        return {
          resp: { ok: false, status: 0 },
          data: {},
          csrf,
          error: ms_send_unknown_error,
        };
      throw err;
    }
  };
  let result = await send();
  csrf = result.csrf || csrf;
  for (let attempt = 1; ms_run_live(run_id) && result?.resp?.status === 429; attempt++) {
    if (attempt > max_waits)
      return {
        ...result,
        csrf,
        error: max_waits ? ms_rate_limit_stuck_error : ms_daily_limit_used_error,
      };
    await ms_wait_rate_limit(run_id, attempt);
    if (!ms_run_live(run_id)) break;
    result = await send();
    csrf = result.csrf || csrf;
  }
  return { ...result, csrf };
}

function ms_is_challenge_response(resp, data) {
  if (!resp) return false;
  if (
    resp.headers?.get?.("rblx-challenge-id") ||
    resp.headers?.get?.("rblx-challenge-type")
  ) {
    return true;
  }
  let msg = String(data?.errors?.[0]?.message || "").toLowerCase();
  return (
    msg.includes("challenge is required") ||
    msg.includes("two step verification") ||
    msg.includes("2-step verification")
  );
}

function ms_is_skip_recipient_error(message) {
  let msg = String(message || "").toLowerCase();
  if (!msg) return false;
  return (
    msg.includes("privacy settings") ||
    msg.includes("too strict to allow trading") ||
    msg.includes("cannot trade with") ||
    msg.includes("unable to trade with") ||
    msg.includes("does not accept trades") ||
    msg.includes("not accepting trades") ||
    msg.includes("invalid challenge id")
  );
}

function ms_has_invalid_challenge_id(data) {
  let msg = ms_trade_error_message(data).toLowerCase();
  if (msg.includes("invalid challenge id")) return true;
  try {
    return JSON.stringify(data || {})
      .toLowerCase()
      .includes("invalid challenge id");
  } catch {
    return false;
  }
}

function ms_trade_error_message(data) {
  let err = data?.errors?.[0];
  if (!err || typeof err !== "object") return "";
  return String(err.message || err.friendlyMessage || "").trim();
}

function ms_2fa_required_error() {
  return "Could not solve 2FA. Enter the code in Mass Sending, or set up Roblox 2FA Autofill.";
}

function ms_is_network_error(text) {
  return /failed to fetch|networkerror|load failed/i.test(String(text || ""));
}

function ms_2fa_failed_error(detail) {
  let extra = String(detail || "").trim();
  if (!extra) return "Could not solve 2FA.";
  if (/2fa|two step|verification|authenticator|challenge/i.test(extra)) {
    return extra.length > 160 ? `${extra.slice(0, 157)}…` : extra;
  }
  // The 2-step request never got an answer (connection, VPN or a blocker), even after retrying.
  if (ms_is_network_error(extra))
    return `Couldn't reach Roblox's 2-step check (${extra.slice(0, 60)}). Check your connection, turn off any VPN or blocker for roblox.com, and try again. If it keeps happening, press "Report a problem" in settings right after.`;
  // Roblox often returns item/asset errors after an incomplete challenge continue.
  return `Could not solve 2FA (${extra.slice(0, 100)}).`;
}

function ms_b64_json(obj) {
  return btoa(JSON.stringify(obj));
}

function ms_base32_to_bytes(b32) {
  let alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (let char of String(b32 || "")
    .toUpperCase()
    .replace(/\s/g, "")
    .replace(/=+$/, "")) {
    let val = alphabet.indexOf(char);
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, "0");
  }
  let bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return new Uint8Array(bytes);
}

// Codes come from the clock, so a PC clock a minute off fails every code. Roblox's Date
// header is the reference, checked once per worker; only big gaps are corrected.
let ms_clock_offset_ms = 0;
let ms_clock_checked = false;
async function ms_sync_clock() {
  if (ms_clock_checked) return;
  ms_clock_checked = true;
  try {
    let sent = Date.now();
    let resp = await fetch_with_timeout(
      "https://www.roblox.com/robots.txt",
      { method: "HEAD", cache: "no-store", credentials: "omit" },
      5000,
    );
    // The header has 1 s resolution: +500 ms is its midpoint.
    let offset =
      Date.parse(resp.headers.get("date") || "") + 500 - (sent + Date.now()) / 2;
    if (Math.abs(offset) > 5000) ms_clock_offset_ms = offset;
  } catch {}
}
const ms_now = () => Date.now() + ms_clock_offset_ms;

async function ms_make_totp(secret_b32, digits = 6, step_sec = 30) {
  let key_bytes = ms_base32_to_bytes(secret_b32);
  if (!key_bytes.length) return null;
  let crypto_key = await crypto.subtle.importKey(
    "raw",
    key_bytes,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  let counter = Math.floor(ms_now() / 1000 / step_sec);
  let buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, BigInt(counter), false);
  let sig = await crypto.subtle.sign("HMAC", crypto_key, buf);
  let hmac = new Uint8Array(sig);
  let offset = hmac[hmac.length - 1] & 0xf;
  let code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  let mod = 10 ** digits;
  return (code % mod).toString().padStart(digits, "0");
}

function ms_totp_seconds_left(step_sec = 30) {
  let rem = step_sec - (Math.floor(ms_now() / 1000) % step_sec);
  return rem === 0 ? step_sec : rem;
}

function ms_is_totp_already_used_error(err) {
  let msg = String(err?.message || err || "").toLowerCase();
  return (
    msg.includes("already used") ||
    msg.includes('"code":18') ||
    msg.includes("code\":18") ||
    msg.includes("code:18")
  );
}

function ms_is_totp_invalid_code_error(err) {
  let msg = String(err?.message || err || "").toLowerCase();
  return (
    msg.includes("challenge code is invalid") ||
    msg.includes("code is invalid") ||
    msg.includes('"code":10') ||
    msg.includes("code\":10") ||
    msg.includes("code:10")
  );
}

function ms_is_totp_retryable_code_error(err) {
  return (
    ms_is_totp_already_used_error(err) || ms_is_totp_invalid_code_error(err)
  );
}

function ms_is_stale_challenge_error(err) {
  return /invalid challenge id/i.test(String(err?.message || err || ""));
}

async function ms_wait_for_fresh_totp(secret, avoid_code, step_sec = 30) {
  let avoid = String(avoid_code || "").replace(/\D/g, "");
  while (!ms_abort) {
    let code = await ms_make_totp(secret, 6, step_sec);
    if (code && code !== avoid) return code;
    let left = ms_totp_seconds_left(step_sec);
    ms_state.phase = "awaiting_2fa";
    ms_state.status = `Waiting for new 2FA code… ${left}s`;
    await ms_sleep(Math.min(1000, Math.max(250, left * 1000)));
  }
  return null;
}

function ms_b64_to_bytes(s) {
  let bin = atob(String(s || "").replace(/\s/g, ""));
  let out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function ms_decrypt_totp_secret(blob, password) {
  if (
    !blob ||
    blob.v !== ms_totp_enc_version ||
    !blob.saltB64 ||
    !blob.ivB64 ||
    !blob.ctB64
  ) {
    throw new Error("Invalid encrypted 2FA secret.");
  }
  let enc = new TextEncoder();
  let key_material = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  let aes_key = await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: ms_b64_to_bytes(blob.saltB64),
      iterations: ms_totp_pbkdf2_iters,
      hash: "SHA-256",
    },
    key_material,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  let pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: ms_b64_to_bytes(blob.ivB64) },
    aes_key,
    ms_b64_to_bytes(blob.ctB64),
  );
  return new TextDecoder().decode(pt).trim();
}

function ms_clear_2fa_badge() {
  try {
    chrome.action?.setBadgeText?.({ text: "" });
  } catch {}
}

function ms_resolve_2fa_waiters(value) {
  let waiters = ms_2fa_waiters;
  ms_2fa_waiters = [];
  for (let w of waiters) {
    try {
      w(value);
    } catch {}
  }
}

function ms_clear_2fa_prompt() {
  ms_state.prompt = null;
  try {
    chrome.notifications?.clear?.(ms_2fa_notification_id);
  } catch {}
  ms_clear_2fa_badge();
}

function ms_finish_2fa_wait(value) {
  ms_resolve_2fa_waiters(value);
  if (value == null) ms_clear_2fa_prompt();
}

function ms_wait_for_popup_value() {
  return new Promise((resolve) => {
    if (ms_abort) {
      resolve(null);
      return;
    }
    let finish = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    // Null counts as cancel for every caller; the timeout error is kept for the run loop.
    let timer = setTimeout(() => {
      ms_2fa_waiters = ms_2fa_waiters.filter((w) => w !== finish);
      // The run loop turns this into ms_state.error only if the run stops.
      ms_2fa_timeout_error = "2FA code timed out. Start mass send again.";
      ms_clear_2fa_prompt();
      resolve(null);
    }, ms_2fa_wait_timeout_ms);
    ms_2fa_waiters.push(finish);
  });
}

function ms_ensure_2fa_click_handler() {
  if (ms_2fa_click_bound) return;
  ms_2fa_click_bound = true;
  try {
    chrome.notifications?.onClicked?.addListener((id) => {
      if (String(id || "") !== ms_2fa_notification_id) return;
      try {
        chrome.storage.local.set({ [ms_2fa_focus_key]: true });
      } catch {}
      // Phones and tablets open the settings as a tab (no toolbar popup there).
      Promise.resolve(chrome.action?.getPopup?.({}))
        .then((popup) =>
          popup === "" ? chrome.runtime.openOptionsPage?.() : chrome.action?.openPopup?.(),
        )
        .catch(() => {});
    });
  } catch {}
}

// Must register at top level so a click still works after the worker restarted.
ms_ensure_2fa_click_handler();

async function ms_notify_2fa(kind) {
  ms_ensure_2fa_click_handler();
  let unlock = kind === "unlock";
  try {
    chrome.storage.local.set({ [ms_2fa_focus_key]: true });
  } catch {}
  try {
    chrome.action?.setBadgeText?.({ text: "2FA" });
    chrome.action?.setBadgeBackgroundColor?.({ color: "#6c5ce7" });
  } catch {}
  try {
    await chrome.action?.openPopup?.();
  } catch {}
  try {
    chrome.runtime.sendMessage({ type: "ms_2fa_needed" }, () => {
      chrome.runtime.lastError;
    });
  } catch {}
  if (!chrome.notifications?.create) return;
  let iconUrl =
    typeof extension_notification_icon_url === "function"
      ? extension_notification_icon_url("assets/icons/logo128.png")
      : chrome.runtime.getURL("assets/icons/logo128.png");
  let notification_opts = {
    type: "basic",
    iconUrl,
    title: unlock
      ? "Mass send needs 2FA unlock"
      : "Mass send needs a 2FA code",
    message: unlock
      ? "Open the extension → Actions → Mass Sending and enter your 2FA lock password."
      : "Open the extension → Actions → Mass Sending and enter your authenticator code.",
    contextMessage: "Tap to open the extension",
    priority: 2,
  };
  if (!/firefox/i.test(navigator.userAgent || "")) {
    notification_opts.requireInteraction = true;
  }
  await new Promise((resolve) => {
    try {
      chrome.notifications.create(
        ms_2fa_notification_id,
        notification_opts,
        () => {
          chrome.runtime.lastError;
          resolve();
        },
      );
    } catch {
      resolve();
    }
  });
}

async function ms_prompt_2fa_code(opts = {}) {
  if (!ms_run_live(opts.run_id)) return null;
  let error = String(opts.error || "");
  ms_state.status = error || "Waiting for 2FA code…";
  ms_state.phase = "awaiting_2fa";
  ms_state.prompt = { kind: "code", error, busy: false };
  if (!opts.quiet) await ms_notify_2fa("code");
  else {
    try {
      chrome.runtime.sendMessage({ type: "ms_2fa_needed" }, () => {
        chrome.runtime.lastError;
      });
    } catch {}
  }
  let value = await ms_wait_for_popup_value();
  if (!value) return null;
  return String(value).replace(/\D/g, "");
}

async function ms_prompt_unlock_password(run_id, error = "") {
  if (!ms_run_live(run_id)) return null;
  ms_state.status = error || "Unlock 2FA secret…";
  ms_state.phase = "awaiting_2fa";
  ms_state.prompt = { kind: "unlock", error };
  if (!error) await ms_notify_2fa("unlock");
  let value = await ms_wait_for_popup_value();
  if (!value) return null;
  return String(value);
}

async function ms_resolve_session_secret(run_id) {
  if (ms_session_secret) return ms_session_secret;
  let st = await chrome.storage.local.get([
    ms_totp_secret_key,
    ms_totp_mode_key,
    ms_totp_enc_key,
  ]);
  let plain =
    typeof st[ms_totp_secret_key] === "string"
      ? st[ms_totp_secret_key].trim()
      : "";
  let enc = st[ms_totp_enc_key];
  let encrypted =
    st[ms_totp_mode_key] === "encrypted" ||
    !!(
      enc &&
      enc.v === ms_totp_enc_version &&
      enc.saltB64 &&
      enc.ivB64 &&
      enc.ctB64
    );

  if (encrypted && enc) {
    // Up to 3 password attempts; then null falls back to the manual 2FA code prompt.
    let error = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      let password = await ms_prompt_unlock_password(run_id, error);
      if (!password) return null;
      try {
        ms_session_secret = await ms_decrypt_totp_secret(enc, password);
        return ms_session_secret || null;
      } catch {
        error = "Wrong password. Try again.";
      }
    }
    return null;
  }

  if (plain) {
    ms_session_secret = plain;
    return ms_session_secret;
  }
  return null;
}

async function ms_get_2fa_code(avoid_code = null, run_id) {
  if (!ms_run_live(run_id)) return null;
  let secret = null;
  try {
    secret = await ms_resolve_session_secret(run_id);
  } catch {
    secret = null;
  }
  // Unlock prompt timed out: don't start a second 5-minute manual prompt.
  if (!secret && ms_2fa_timeout_error) return null;
  if (!ms_run_live(run_id)) return null;
  let avoid = String(avoid_code || ms_last_used_totp || "").replace(/\D/g, "");
  if (secret) {
    await ms_sync_clock();
    let code = await ms_make_totp(secret);
    if (code && avoid && code === avoid) {
      code = await ms_wait_for_fresh_totp(secret, avoid);
    }
    if (code) return { code, source: "secret", secret };
  }
  let manual = await ms_prompt_2fa_code({ run_id });
  if (!manual) return null;
  if (avoid && manual === avoid) {
    manual = await ms_prompt_2fa_code({
      run_id,
      quiet: true,
      error: "That 2FA code was already used. Enter the next one.",
    });
    if (!manual) return null;
  }
  return { code: manual, source: "manual", secret: null };
}

// Mass send answers Roblox's trade 2FA with authenticator codes only. Roblox lets an account pick one
// 2-step option in Settings → Security (None, Email, Authenticator App, or Hardware Security Keys &
// Authenticator App), and Enhanced protection (passkeys or security keys) sits on top of those.
//   ok: Authenticator App, the one option the extension can answer
//   security_key: security keys, passkeys or Enhanced protection; Roblox blocks those trades and emails you
//   email: email (or text) codes, which can't be filled in automatically
//   none: 2-step verification is off; trades may still go through, but a code Roblox asks for can't be filled
//   unknown: the setting couldn't be read
const ms_two_step_fix = "In Roblox, open Settings → Security and pick Authenticator App (Very Secure).";
// Why a setting won't work. The panel's notice shows it under its own title; when Start stops, it gets a
// lead sentence instead.
const ms_two_step_reasons = {
  security_key: "Security keys, passkeys and Enhanced protection can't be answered from the extension: Roblox blocks those trades and emails you. Turn Enhanced protection off too.",
  email: "Email codes can't be filled in automatically.",
  none: "2-step verification is off. If Roblox asks for a code while sending, only an Authenticator App code can be filled in.",
};

function ms_two_step_message(state, with_lead) {
  let reason = ms_two_step_reasons[state];
  if (!reason) return "";
  return `${with_lead ? "Mass Sending needs Roblox's Authenticator App 2-step option. " : ""}${reason} ${ms_two_step_fix}`;
}

async function ms_two_step_state(user_id) {
  try {
    let res = await fetch_with_timeout(
      `https://twostepverification.roblox.com/v1/users/${user_id}/configuration`,
      { credentials: "include" },
    );
    if (!res.ok) return "unknown";
    let config = await res.json();
    let enabled = new Set(
      (Array.isArray(config?.methods) ? config.methods : [])
        .filter((m) => m?.enabled)
        .map((m) => String(m.mediaType || "").toLowerCase()),
    );
    if (enabled.has("securitykey") || enabled.has("passkey")) return "security_key";
    if (enabled.has("authenticator")) return "ok";
    // Only code-by-message methods count as "email"; other entries (recovery codes and the like) are not a 2-step option.
    return enabled.has("email") || enabled.has("sms") ? "email" : "none";
  } catch {
    return "unknown";
  }
}

// A message to stop with before any send, or "" when the setting can work (or can't be read).
async function ms_unsupported_2fa_reason(user_id) {
  let state = await ms_two_step_state(user_id);
  return state === "security_key" || state === "email" ? ms_two_step_message(state, true) : "";
}

function ms_extract_challenge_info(resp) {
  let metadata_header = resp?.headers?.get?.("rblx-challenge-metadata") || "";
  let continue_challenge_id =
    resp?.headers?.get?.("rblx-challenge-id") || "";
  let challenge_id = "";
  let action_type = "Generic";
  if (metadata_header) {
    try {
      // Roblox may send base64url (- and _, no padding), which atob rejects.
      let b64 = metadata_header.replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/=]/g, "");
      while (b64.length % 4) b64 += "=";
      let decoded = JSON.parse(atob(b64));
      challenge_id = String(decoded?.challengeId || "");
      if (decoded?.actionType) action_type = String(decoded.actionType);
    } catch {
      return null;
    }
  }
  if (!challenge_id || !continue_challenge_id) return null;
  return {
    challenge_id,
    continue_challenge_id,
    action_type,
  };
}

async function ms_verify_2fa({
  user_id,
  challenge_id,
  continue_challenge_id,
  csrf,
  code,
  action_type,
}) {
  let verify_resp = await fetch_with_timeout(
    `https://twostepverification.roblox.com/v1/users/${user_id}/challenges/authenticator/verify`,
    {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json, text/plain, */*",
        "Content-Type": "application/json;charset=UTF-8",
        "x-csrf-token": csrf || "",
      },
      body: JSON.stringify({
        challengeId: challenge_id,
        actionType: action_type || "Generic",
        code: String(code || ""),
      }),
    },
  );
  if (verify_resp.status === 403) {
    let next = verify_resp.headers.get("x-csrf-token");
    if (next) {
      csrf = next;
      verify_resp = await fetch_with_timeout(
        `https://twostepverification.roblox.com/v1/users/${user_id}/challenges/authenticator/verify`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            Accept: "application/json, text/plain, */*",
            "Content-Type": "application/json;charset=UTF-8",
            "x-csrf-token": csrf || "",
          },
          body: JSON.stringify({
            challengeId: challenge_id,
            actionType: action_type || "Generic",
            code: String(code || ""),
          }),
        },
      );
    }
  }
  if (!verify_resp.ok) {
    let err_text = await verify_resp.text().catch(() => "");
    let parsed = null;
    try {
      parsed = JSON.parse(err_text);
    } catch {}
    let api_msg = String(parsed?.errors?.[0]?.message || "").trim();
    let api_code = Number(parsed?.errors?.[0]?.code);
    if (
      api_code === 10 ||
      /challenge code is invalid/i.test(api_msg)
    ) {
      throw new Error("The two step verification challenge code is invalid.");
    }
    if (api_code === 18 || /already used/i.test(api_msg)) {
      throw new Error("This 2FA code was already used.");
    }
    throw new Error(
      api_msg
        ? `2FA verify failed (${verify_resp.status}): ${api_msg}`
        : `2FA verify failed (${verify_resp.status})${err_text ? `: ${err_text.slice(0, 120)}` : ""}`,
    );
  }
  let verify_data = await verify_resp.json().catch(() => ({}));
  let verification_token = verify_data?.verificationToken;
  if (!verification_token) throw new Error("2FA verify returned no token.");

  let meta_obj = {
    verificationToken: verification_token,
    rememberDevice: true,
    challengeId: challenge_id,
    actionType: action_type || "Generic",
  };

  let continue_resp = await fetch_with_timeout(
    "https://apis.roblox.com/challenge/v1/continue",
    {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json, text/plain, */*",
        "Content-Type": "application/json;charset=UTF-8",
        "x-csrf-token": csrf || "",
      },
      body: JSON.stringify({
        challengeId: continue_challenge_id,
        challengeType: "twostepverification",
        challengeMetadata: JSON.stringify(meta_obj),
      }),
    },
  );
  // Roblox sometimes 404s "continue" for a challenge it already accepted;
  // the verified token in the send headers is still worth one try.
  if (!continue_resp.ok && continue_resp.status !== 404) {
    let err_text = await continue_resp.text().catch(() => "");
    throw new Error(
      `2FA continue failed (${continue_resp.status})${err_text ? `: ${err_text.slice(0, 120)}` : ""}`,
    );
  }

  return {
    csrf,
    metadata: ms_b64_json(meta_obj),
    continue_challenge_id,
  };
}

async function ms_send_trade(
  csrf,
  self_id,
  recipient_id,
  offer_ids,
  request_ids,
  offer_robux = 0,
  request_robux = 0,
  allow_stale_retry = true,
  run_id = ms_run_seq,
) {
  let offer_payload = ms_copy_instance_ids(offer_ids);
  let request_payload = ms_copy_instance_ids(request_ids);
  if (!offer_payload.length || !request_payload.length) {
    return {
      resp: { ok: false, status: 0 },
      data: {},
      csrf,
      error: "Incomplete trade payload.",
    };
  }
  if (
    offer_payload.length !== (Array.isArray(offer_ids) ? offer_ids.length : 0) ||
    request_payload.length !==
      (Array.isArray(request_ids) ? request_ids.length : 0)
  ) {
    return {
      resp: { ok: false, status: 0 },
      data: {},
      csrf,
      error: "Trade item count mismatch. Send blocked.",
    };
  }
  let body = {
    senderOffer: {
      userId: self_id,
      robux: ms_clamp_robux(offer_robux),
      collectibleItemInstanceIds: offer_payload.slice(),
    },
    recipientOffer: {
      userId: recipient_id,
      robux: ms_clamp_robux(request_robux),
      collectibleItemInstanceIds: request_payload.slice(),
    },
  };
  let do_send = async (token, challenge_headers = null) => {
    if (!ms_run_live(run_id)) throw new Error("Cancelled by user");
    let headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "x-csrf-token": token || "",
    };
    if (challenge_headers?.continue_challenge_id && challenge_headers?.metadata) {
      headers["rblx-challenge-id"] = challenge_headers.continue_challenge_id;
      headers["rblx-challenge-metadata"] = challenge_headers.metadata;
      headers["rblx-challenge-type"] = "twostepverification";
      headers["x-retry-attempt"] = "1";
    }
    try {
      return await fetch_with_timeout(
        mass_send_send_url,
        {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify(body),
        },
        60000,
      );
    } catch (err) {
      // The trade may have gone through; the caller reports it as unknown.
      if (err?.name === "TimeoutError") err.ms_send_unknown = true;
      throw err;
    }
  };

  let resp = await do_send(csrf, null);
  let data = await resp.json().catch(() => ({}));
  // Challenge responses are also 403. Parse body first so a body-only
  // challenge is not mistaken for a CSRF refresh.
  if (
    resp.status === 403 &&
    !ms_is_challenge_response(resp, data)
  ) {
    let next = resp.headers.get("x-csrf-token");
    if (next) {
      csrf = next;
      resp = await do_send(csrf, null);
      data = await resp.json().catch(() => ({}));
    }
  }

  if (ms_is_challenge_response(resp, data)) {
    let info = ms_extract_challenge_info(resp);
    let challenge_csrf = resp.headers.get("x-csrf-token") || csrf;
    let challenge_type = String(resp.headers.get("rblx-challenge-type") || "")
      .replace(/-/g, "")
      .toLowerCase();
    if (challenge_type && challenge_type !== "twostepverification") {
      // Captcha / proof-of-work / device checks can't be solved from here.
      // Must stay a string: an Error reaches the popup as "[object Object]".
      return {
        resp,
        data,
        csrf: challenge_csrf,
        error: `Roblox asked for a security check (${challenge_type}) instead of 2FA, which mass send can't do. Send one trade by hand on roblox.com, then start again. If it keeps happening, Roblox's Enhanced Protection setting may be on.`,
      };
    }
    if (!info) {
      return {
        resp,
        data,
        csrf: challenge_csrf,
        error: ms_2fa_failed_error("missing challenge data"),
      };
    }
    if (!ms_run_live(run_id)) throw new Error("Cancelled by user");
    ms_state.status = "Solving 2FA…";
    let code_info = null;
    try {
      code_info = await ms_get_2fa_code(null, run_id);
    } catch (err) {
      return {
        resp,
        data,
        csrf: challenge_csrf,
        error: ms_2fa_failed_error(err?.message || "2FA failed."),
      };
    }
    if (!code_info?.code) {
      return {
        resp,
        data,
        csrf: challenge_csrf,
        error: ms_2fa_required_error(),
      };
    }
    let verified = null;
    let code = String(code_info.code || "").replace(/\D/g, "");
    let secret = code_info.secret || ms_session_secret || null;
    let network_retries = 0;
    while (!verified) {
      if (!ms_run_live(run_id)) {
        return {
          resp,
          data,
          csrf: challenge_csrf,
          error: ms_2fa_required_error(),
        };
      }
      try {
        ms_state.status = "Checking 2FA…";
        ms_last_used_totp = code;
        verified = await ms_verify_2fa({
          user_id: self_id,
          challenge_id: info.challenge_id,
          continue_challenge_id: info.continue_challenge_id,
          csrf: challenge_csrf,
          code,
          action_type: info.action_type,
        });
        break;
      } catch (err) {
        // Challenge expired before verify: re-send once to get a fresh challenge.
        if (allow_stale_retry && ms_run_live(run_id) && ms_is_stale_challenge_error(err)) {
          return ms_send_trade(
            challenge_csrf,
            self_id,
            recipient_id,
            offer_ids,
            request_ids,
            offer_robux,
            request_robux,
            false,
            run_id,
          );
        }
        // A request that never got an answer is usually a brief network drop: try twice more.
        if (ms_is_network_error(err?.message) && network_retries < 2 && ms_run_live(run_id)) {
          network_retries++;
          ms_state.status = "Retrying 2FA…";
          await new Promise((resolve) => setTimeout(resolve, 2000));
          continue;
        }
        if (!ms_is_totp_retryable_code_error(err)) {
          return {
            resp,
            data,
            csrf: challenge_csrf,
            error: ms_2fa_failed_error(err?.message || "2FA verification failed."),
          };
        }
        let invalid = ms_is_totp_invalid_code_error(err);
        if (secret && ms_is_totp_already_used_error(err)) {
          code = await ms_wait_for_fresh_totp(secret, code);
          if (!code) {
            return {
              resp,
              data,
              csrf: challenge_csrf,
              error: ms_2fa_required_error(),
            };
          }
          continue;
        }
        secret = null;
        let next = await ms_prompt_2fa_code({
          run_id,
          quiet: true,
          error: invalid
            ? "That 2FA code is invalid. Enter a new one."
            : "That 2FA code was already used. Enter the next one.",
        });
        if (!next) {
          return {
            resp,
            data,
            csrf: challenge_csrf,
            error: ms_2fa_required_error(),
          };
        }
        code = String(next).replace(/\D/g, "");
      }
    }
    if (!verified) {
      return {
        resp,
        data,
        csrf: challenge_csrf,
        error: ms_2fa_failed_error("verification failed"),
      };
    }
    if (!ms_run_live(run_id)) throw new Error("Cancelled by user");
    ms_clear_2fa_prompt();
    ms_state.phase = "sending";
    csrf = verified.csrf || challenge_csrf;
    // Challenge headers only on the immediate retry of this request (Essentials-style).
    resp = await do_send(csrf, {
      continue_challenge_id: verified.continue_challenge_id,
      metadata: verified.metadata,
    });
    data = await resp.json().catch(() => ({}));
    if (
      resp.status === 403 &&
      !ms_is_challenge_response(resp, data)
    ) {
      let next = resp.headers.get("x-csrf-token");
      if (next) {
        csrf = next;
        resp = await do_send(csrf, {
          continue_challenge_id: verified.continue_challenge_id,
          metadata: verified.metadata,
        });
        data = await resp.json().catch(() => ({}));
      }
    }

    // Stale challenge IDs: retry once without challenge headers, then soft-fail.
    if (!resp.ok && ms_has_invalid_challenge_id(data)) {
      resp = await do_send(csrf, null);
      data = await resp.json().catch(() => ({}));
      if (
        resp.status === 403 &&
        !ms_is_challenge_response(resp, data)
      ) {
        let next = resp.headers.get("x-csrf-token");
        if (next) {
          csrf = next;
          resp = await do_send(csrf, null);
          data = await resp.json().catch(() => ({}));
        }
      }
      return { resp, data, csrf };
    }

    // Incomplete/invalid 2FA retries often come back as another challenge.
    // Other trade rejections (privacy, inventory, etc.) are normal failures.
    if (!resp.ok) {
      if (ms_has_invalid_challenge_id(data)) {
        return { resp, data, csrf };
      }
      if (ms_is_challenge_response(resp, data)) {
        return {
          resp,
          data,
          csrf,
          error: ms_2fa_failed_error(),
        };
      }
      return { resp, data, csrf };
    }
  }

  return { resp, data, csrf };
}

async function ms_run(config) {
  if (ms_state.running) return;
  let run_id = ++ms_run_seq;
  let is_stale = () => run_id !== ms_run_seq;
  let test = config?.test === true;
  let run_at = Date.now();
  ms_abort = false;
  ms_2fa_timeout_error = "";
  ms_session_secret = null;
  ms_state = {
    ...ms_default_state(),
    running: true,
    phase: "preparing",
    status: test ? "Preparing a test run…" : "Preparing…",
    test,
  };
  // This run's own state object: a stopped run's late success must not count in a newer run.
  let run_state = ms_state;

  ms_keep_alive_tick();
  try {
    let offer_assets = ms_normalize_asset_ids(config?.offer_slots);
    let request_assets = ms_normalize_asset_ids(config?.request_slots);
    let hours = ms_clamp_hours(config?.online_hours);
    let max_trades = ms_clamp_max_trades(config?.max_trades);
    // A test run sends nothing, so the daily limit doesn't cap it.
    let limit = test ? null : await ms_get_trade_daily_limit();
    let remaining = Math.max(0, Number(limit?.remaining) || 0);
    // Our count is an estimate (open trades sent in 24h plus our own sends), and users saw
    // "0 left" while Roblox still took their trades. At 0, the first send asks Roblox instead.
    let limit_unsure = remaining <= 0;
    if (!test && !limit_unsure && max_trades > remaining) max_trades = remaining;
    let offer_robux = ms_clamp_robux(config?.offer_robux);
    let request_robux = ms_clamp_robux(config?.request_robux);
    let max_owned_days = ms_clamp_max_owned_days(config?.max_owned_days);
    let skip_richest = ms_clamp_skip_richest(config?.skip_richest);
    let blocked_users = Array.isArray(config?.blocked_users)
      ? config.blocked_users
      : [];

    if (!offer_assets.length) {
      throw new Error("Add at least one offer item.");
    }
    if (!request_assets.length) {
      throw new Error("Add at least one request item.");
    }

    let me = await (typeof get_authenticated_user_cached === "function"
      ? get_authenticated_user_cached()
      : null);
    if (!me?.id) {
      let auth_res = await fetch_with_timeout(
        "https://users.roblox.com/v1/users/authenticated",
        { credentials: "include" },
      );
      if (!auth_res.ok) throw new Error("Sign in to Roblox first.");
      me = await auth_res.json();
    }
    let self_id = Number(me?.id) || 0;
    if (!(self_id > 0)) throw new Error("Sign in to Roblox first.");
    // Stop before any send when Roblox will ask for a 2FA method the extension can't answer.
    let unsupported_2fa = test ? "" : await ms_unsupported_2fa_reason(self_id);
    if (unsupported_2fa) throw new Error(unsupported_2fa);

    ms_state.phase = "resolving_offer";
    ms_state.status = "Resolving your offer items…";
    let item_data =
      typeof get_cached_item_data === "function"
        ? await get_cached_item_data()
        : null;
    let offer_resolved = await ms_resolve_instances_for_user(
      self_id,
      offer_assets,
      { item_data },
    );
    if (ms_abort || is_stale()) throw new Error("Cancelled by user");
    if (!offer_resolved?.ok) {
      throw new Error(
        offer_resolved?.error || "One or more offer items are not available to trade.",
      );
    }
    let offer_instances = ms_copy_instance_ids(offer_resolved.instances);
    if (!ms_instances_match_assets(offer_assets, offer_instances)) {
      throw new Error("Could not resolve a unique copy for every offer item.");
    }

    ms_state.phase = "owners";
    ms_state.status = "Loading owners…";
    let owners = await ms_fetch_owners(request_assets);
    if (ms_abort || is_stale()) throw new Error("Cancelled by user");

    ms_state.phase = "filtering";
    ms_state.status = "Filtering recipients…";
    // Pool size after each filter, so an empty pool can say which filter emptied it.
    let pool_steps = [`${owners.length} owners`];
    let note_pool = (label, list) => {
      let last = pool_steps.at(-1);
      if (!last.startsWith(`${list.length} `)) pool_steps.push(`${list.length} ${label}`);
    };
    let candidates = ms_filter_owners_by_hours(owners, hours, self_id);
    let online_hours = ms_clamp_hours(hours);
    note_pool(online_hours ? `online in the last ${online_hours}h` : "other users", candidates);
    candidates = ms_filter_owners_by_owned_days(candidates, max_owned_days, owners);
    note_pool(`within max owned days`, candidates);
    candidates = ms_filter_blocked_users(candidates, blocked_users);
    note_pool("not blocked", candidates);
    if (config?.skip_friends === true && candidates.length) {
      ms_state.status = "Loading your friends list…";
      let friends = await ms_fetch_friend_ids(self_id);
      if (ms_abort || is_stale()) throw new Error("Cancelled by user");
      candidates = candidates.filter((row) => !friends.has(Number(row.user_id)));
      note_pool("not your friends", candidates);
      ms_state.status = "Filtering recipients…";
    }
    if (skip_richest > 0 && candidates.length) {
      let richest = await ms_fetch_richest_ids(skip_richest, (text) => {
        if (!is_stale()) ms_state.status = text;
      });
      if (ms_abort || is_stale()) throw new Error("Cancelled by user");
      candidates = ms_filter_richest_users(candidates, richest);
      note_pool(`outside the ${skip_richest} richest`, candidates);
      ms_state.status = "Filtering recipients…";
    }
    if (ms_pending_send) {
      await Promise.race([
        ms_pending_send,
        new Promise((r) => setTimeout(r, 65000)),
      ]);
      ms_pending_send = null;
    }
    let outbound = await ms_fetch_outbound_user_ids();
    if (ms_abort || is_stale()) throw new Error("Cancelled by user");
    candidates = candidates.filter((row) => !outbound.has(row.user_id));
    note_pool("without an open trade", candidates);

    let avoid_days = Math.max(
      0,
      Math.min(365, Math.floor(Number(config?.avoid_recent_days))),
    );
    if (!Number.isFinite(avoid_days)) avoid_days = 2;
    if (avoid_days > 0) {
      let history = await ms_load_sent_history();
      candidates = ms_filter_avoid_recent_recipients(
        candidates,
        history,
        avoid_days,
      );
      note_pool(`not sent to in ${avoid_days} days`, candidates);
    }
    candidates = ms_filter_couldnt(candidates, await ms_load_couldnt(), request_assets);
    note_pool("not skipped this week", candidates);

    // Keep the full filtered pool. We'll stop once we successfully send
    // `max_trades` (privacy / failed recipients just consume extras).
    let target_sends = max_trades;
    ms_state.total = target_sends;
    ms_state.remaining = target_sends;
    // An empty pool used to end as "Done — 0 sent" with the reason hidden.
    if (!candidates.length)
      throw new Error(
        owners.length
          ? `No one left to send to: ${pool_steps.join(" → ")}. Loosen the filter that reached 0 and try again.`
          : "No owners found for the items you asked for.",
      );

    let csrf = test ? "" : await ms_get_csrf();
    if (!test && !csrf) throw new Error("Could not get Roblox CSRF token.");

    ms_state.phase = "sending";
    let used_offer_ids = new Set();
    let consecutive_failures = 0;
    let sender_refusals = 0;
    let request_counts = new Map();
    for (let id of request_assets) request_counts.set(id, (request_counts.get(id) || 0) + 1);
    for (let i = 0; i < candidates.length; i++) {
      if (is_stale()) return;
      if (ms_abort) {
        ms_state.error = "Cancelled by user";
        break;
      }
      if (ms_state.sent >= target_sends) break;
      if (used_offer_ids.size) {
        let next_offer = await ms_resolve_instances_for_user(
          self_id,
          offer_assets,
          { item_data, used_ids: used_offer_ids },
        );
        if (is_stale()) return;
        if (ms_abort) {
          ms_state.error = "Cancelled by user";
          break;
        }
        if (!next_offer?.ok) {
          let so_far = test ? `Test run: ${ms_state.sent} would get it.` : `Sent ${ms_state.sent}.`;
          throw new Error(
            next_offer?.error
              ? `${so_far} ${next_offer.error}`
              : `${so_far} No more free copies of your offer items.`,
          );
        }
        offer_instances = ms_copy_instance_ids(next_offer.instances);
      }

      let target = candidates[i];
      let recipient_id = target.user_id;
      ms_state.status = `${test ? "Checking" : "Sending"} ${ms_state.sent + 1}/${target_sends}…`;
      ms_state.remaining = Math.max(0, target_sends - ms_state.sent);

      // Before paging through their items: can they get a trade at all, and do they still have the items?
      let can = await ms_can_trade_with(recipient_id);
      if (is_stale()) return;
      // An answer about our own side is often wrong: try the send and let Roblox refuse it for real.
      let sender_doubt = can?.canTrade === false && /^sender/i.test(String(can.status || ""));
      if (can && !can.canTrade && !sender_doubt) {
        ms_skip(ms_state, "cant_trade");
        if (!test) await ms_remember_couldnt([String(recipient_id)]);
        await ms_sleep(ms_skip_pause_ms);
        continue;
      }
      let gone = [];
      for (let [asset_id, need] of request_counts) {
        if (await ms_lacks_asset(recipient_id, asset_id, need, item_data)) gone.push(`${recipient_id}:${asset_id}`);
      }
      if (is_stale()) return;
      if (gone.length) {
        ms_skip(ms_state, "gone");
        if (!test) await ms_remember_couldnt(gone);
        await ms_sleep(ms_skip_pause_ms);
        continue;
      }

      let their_instances_result = await ms_resolve_instances_for_user(
        recipient_id,
        request_assets,
        { item_data },
      );
      if (is_stale()) return;
      if (ms_abort) {
        ms_state.error = "Cancelled by user";
        break;
      }
      if (!their_instances_result?.ok) {
        ms_skip(ms_state, "no_copy");
        continue;
      }
      let their_instances = ms_copy_instance_ids(
        their_instances_result.instances,
      );
      if (!ms_instances_match_assets(request_assets, their_instances)) {
        ms_skip(ms_state, "no_copy");
        continue;
      }
      if (!ms_instances_match_assets(offer_assets, offer_instances)) {
        throw new Error("Offer items changed while sending. Stopped to avoid a bad trade.");
      }
      if (test) {
        // Counts for the test and uses up offer copies the way a real send would.
        run_state.sent++;
        if (sender_doubt) ms_state.sender_doubt = String(can.status);
        for (let id of offer_instances) used_offer_ids.add(String(id));
        let name = await ms_fetch_username(recipient_id);
        if (is_stale()) return;
        ms_state.preview = [...ms_state.preview, { user_id: recipient_id, name: name || `User ${recipient_id}` }];
        ms_state.remaining = Math.max(0, target_sends - ms_state.sent);
        continue;
      }

      let send_promise = ms_send_trade_with_rate_limit(
        run_id,
        csrf,
        self_id,
        recipient_id,
        ms_copy_instance_ids(offer_instances),
        ms_copy_instance_ids(their_instances),
        offer_robux,
        request_robux,
        limit_unsure && !run_state.sent ? 0 : ms_max_rate_limit_waits,
      );
      ms_pending_send = send_promise.catch(() => {});
      let result = await send_promise;
      csrf = result.csrf || csrf;
      // A send that succeeded after Stop still happened on Roblox: record it below, then stop.
      if (is_stale() && !result.resp?.ok) return;
      if (ms_abort && !result.resp?.ok) {
        ms_state.error = "Cancelled by user";
        break;
      }

      if (result.error) {
        ms_state.error =
          ms_2fa_timeout_error ||
          (typeof result.error === "string"
            ? result.error
            : result.error?.message || String(result.error));
        ms_state.failed++;
        break;
      }

      if (ms_is_challenge_response(result.resp, result.data)) {
        ms_state.error = ms_2fa_failed_error();
        ms_state.failed++;
        break;
      }

      if (result.resp.ok) {
        run_state.sent++;
        for (let id of offer_instances) used_offer_ids.add(String(id));
        let trade_id =
          result.data?.id ?? result.data?.tradeId ?? result.data?.trade_id;
        if (trade_id != null) {
          try {
            await ms_record_trade_daily_limit_send(trade_id);
          } catch {}
          await ms_record_run_trade(run_at, self_id, trade_id).catch(() => {});
        }
        let name = await ms_fetch_username(recipient_id);
        await ms_record_recent_send({
          user_id: recipient_id,
          name: name || `User ${recipient_id}`,
          last_online: target.last_online,
          at: Date.now(),
          offer_items: ms_item_summaries_for_assets(offer_assets, item_data),
          request_items: ms_item_summaries_for_assets(
            request_assets,
            item_data,
          ),
          offer_robux,
          request_robux,
        });
        consecutive_failures = 0;
        sender_refusals = 0;
        if (is_stale()) return;
      } else {
        let roblox_msg = ms_trade_error_message(result.data);
        let is_skip = ms_is_skip_recipient_error(roblox_msg);
        let is_challenge_hiccup = /challenge/i.test(roblox_msg);
        if (ms_is_sender_refusal(result.data) || (sender_doubt && is_skip && !is_challenge_hiccup)) {
          if (++sender_refusals >= ms_max_sender_refusals)
            throw new Error(ms_sender_cannot_trade_error(sender_doubt ? can.status : roblox_msg));
          ms_skip(ms_state, "cant_trade");
          await ms_sleep(ms_sender_refusal_pause_ms);
          continue;
        }
        if (is_skip) {
          sender_refusals = 0;
          ms_skip(ms_state, "cant_trade");
          // "Invalid challenge id" is a 2-step hiccup, not something about them.
          if (!is_challenge_hiccup) await ms_remember_couldnt([String(recipient_id)]);
          continue;
        }
        ms_state.failed++;
        consecutive_failures++;
        ms_state.last_failure =
          roblox_msg || `Roblox error ${result.resp.status}`;
        if (result.resp.status === 401) {
          ms_state.error = "Sign in to Roblox again, then restart.";
          break;
        }
        if (consecutive_failures >= ms_max_consecutive_failures) {
          ms_state.error = `Stopped after ${ms_max_consecutive_failures} failed sends: ${ms_state.last_failure}`;
          break;
        }
      }
      ms_state.remaining = Math.max(0, target_sends - ms_state.sent);

      if (ms_state.sent >= target_sends) break;
      if (i < candidates.length - 1 && !ms_abort) {
        let gap = ms_gap_ms(config?.gap_seconds);
        ms_state.next_at = Date.now() + gap;
        await ms_sleep(gap);
        ms_state.next_at = 0;
      }
    }

    if (is_stale()) return;
    if (!ms_state.error) {
      ms_state.status = "Done";
      ms_state.phase = "done";
    } else {
      ms_state.phase = "stopped";
      ms_state.status = ms_state.error;
    }
  } catch (err) {
    if (is_stale()) return;
    ms_state.error = err?.message || String(err);
    ms_state.status = ms_state.error;
    ms_state.phase = "error";
  }

  if (is_stale()) return;
  ms_session_secret = null;
  ms_state.running = false;
  ms_stop_keep_alive();
  ms_state.wait_until = 0;
  ms_state.next_at = 0;
  ms_state.remaining = 0;
  ms_finish_2fa_wait(null);
}

// Each run's trade ids (per Roblox account), for its results and for cancelling trades nobody answered.
const mass_send_runs_key = "mass_send_runs";
const mass_send_cancelled_key = "mass_send_cancelled";
const ms_runs_keep_ms = 14 * 86400000;
const ms_runs_max = 20;
const ms_cancel_alarm = "nte_mass_send_cancel";
const ms_cancel_choices = [0, 1, 2, 3];
// Results stay this long before Roblox's trade lists are read again (the settings window redraws often).
const ms_results_fresh_ms = 60000;
let ms_results_cache = null;

async function ms_load_runs() {
  let raw = typeof get_local_value === "function" ? await get_local_value(mass_send_runs_key) : null;
  let cutoff = Date.now() - ms_runs_keep_ms;
  return (Array.isArray(raw) ? raw : []).filter((run) => Number(run?.at) >= cutoff && Array.isArray(run?.ids));
}

async function ms_record_run_trade(run_at, user_id, trade_id) {
  if (typeof set_local_value !== "function") return;
  let runs = await ms_load_runs();
  let run = runs.find((row) => row.at === run_at && row.user_id === user_id);
  if (!run) runs.unshift((run = { at: run_at, user_id, ids: [] }));
  run.ids.push(String(trade_id));
  await set_local_value(mass_send_runs_key, runs.slice(0, ms_runs_max));
  ms_results_cache = null;
}

async function ms_load_cancelled() {
  let raw = typeof get_local_value === "function" ? await get_local_value(mass_send_cancelled_key) : null;
  let cutoff = Date.now() - ms_runs_keep_ms;
  return Object.fromEntries(Object.entries(raw && typeof raw === "object" ? raw : {}).filter(([, at]) => Number(at) >= cutoff));
}

async function ms_signed_in_id() {
  let me = typeof get_authenticated_user_cached === "function" ? await get_authenticated_user_cached().catch(() => null) : null;
  return Number(me?.id) || 0;
}

// Roblox lists trades newest first, each with a status: Open, Completed, Declined, Countered or Expired.
// Reads each list back to `since`; returns trade id -> { status, created }.
async function ms_trade_statuses(ids, since, kinds = ["outbound", "completed", "inactive"]) {
  let found = new Map();
  for (let kind of kinds) {
    let cursor = "";
    for (let page = 0; page < 10 && found.size < ids.size; page++) {
      let url = `https://trades.roblox.com/v1/trades/${kind}?limit=100&sortOrder=Desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      let resp = await fetch_with_timeout(url, { credentials: "include" });
      if (!resp.ok) throw new Error(`Roblox didn't list your ${kind} trades (${resp.status}).`);
      let json = await resp.json();
      let rows = Array.isArray(json?.data) ? json.data : [];
      for (let row of rows) {
        let id = String(row?.id ?? "");
        if (ids.has(id)) found.set(id, { status: String(row.status || ""), created: Date.parse(row.created) || 0 });
      }
      cursor = json?.nextPageCursor || "";
      if (!cursor || (Date.parse(rows.at(-1)?.created) || 0) < since - 120000) break;
    }
  }
  return found;
}

// The newest run from the signed-in account: how many it sent and what became of them.
async function ms_last_run_results(force) {
  let me = await ms_signed_in_id();
  let run = (await ms_load_runs()).find((row) => row.user_id === me);
  if (!run) return { ok: true, run: null };
  let cached = ms_results_cache;
  if (!force && cached?.at === run.at && cached.count === run.ids.length && Date.now() - cached.read_at < ms_results_fresh_ms) return cached.data;
  let ids = new Set(run.ids);
  let statuses = await ms_trade_statuses(ids, run.at);
  let cancelled = await ms_load_cancelled();
  let counts = { waiting: 0, accepted: 0, countered: 0, declined: 0, expired: 0, cancelled: 0 };
  for (let id of ids) {
    let status = statuses.get(id)?.status;
    if (status === "Open") counts.waiting++;
    else if (status === "Completed") counts.accepted++;
    else if (status === "Countered") counts.countered++;
    // Roblox lists a trade we cancelled as declined.
    else if (cancelled[id]) counts.cancelled++;
    else if (status === "Declined") counts.declined++;
    else if (status === "Expired") counts.expired++;
  }
  let data = { ok: true, run: { at: run.at, sent: ids.size, ...counts } };
  ms_results_cache = { at: run.at, count: run.ids.length, read_at: Date.now(), data };
  return data;
}

async function ms_decline_trade(trade_id, csrf) {
  let post = (token) =>
    fetch_with_timeout(`https://trades.roblox.com/v1/trades/${trade_id}/decline`, {
      method: "POST",
      credentials: "include",
      headers: { "x-csrf-token": token },
    });
  let resp = await post(csrf);
  let fresh = resp.status === 403 ? resp.headers.get("x-csrf-token") : "";
  if (fresh) resp = await post((csrf = fresh));
  for (let tries = 1; resp.status === 429 && tries <= 3; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 5000 * tries));
    resp = await post(csrf);
  }
  return { ok: resp.ok, csrf };
}

// Cancels this account's mass-sent trades from these runs that are still open and at least min_age_ms old.
async function ms_cancel_open_trades(runs, min_age_ms) {
  let me = await ms_signed_in_id();
  let mine = runs.filter((row) => me > 0 && row.user_id === me);
  let ids = new Set(mine.flatMap((row) => row.ids));
  if (!ids.size) return { ok: true, cancelled: 0, failed: 0 };
  let open = await ms_trade_statuses(ids, Math.min(...mine.map((row) => row.at)), ["outbound"]);
  let cutoff = Date.now() - min_age_ms;
  // An unreadable created time never counts as old enough.
  let due = [...open]
    .filter(([, row]) => row.status === "Open" && (!min_age_ms || (row.created > 0 && row.created <= cutoff)))
    .map(([id]) => id);
  let csrf = due.length ? await ms_get_csrf() : "";
  let cancelled = 0;
  let failed = 0;
  for (let id of due) {
    let res = await ms_decline_trade(id, csrf).catch(() => ({ ok: false, csrf }));
    csrf = res.csrf || csrf;
    if (res.ok) {
      cancelled++;
      await set_local_value(mass_send_cancelled_key, { ...(await ms_load_cancelled()), [id]: Date.now() });
      // Like every other decline here: no "Trade declined" notification for a trade we cancelled.
      if (typeof mark_self_declined_trade === "function") await mark_self_declined_trade(id).catch(() => {});
    } else failed++;
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  ms_results_cache = null;
  return { ok: true, cancelled, failed };
}

// Reads storage itself: on Firefox this file runs before background.js and its helpers.
function ms_cancel_days() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["mass_send_config"], (result) => {
      let days = Math.floor(Number(result?.mass_send_config?.cancel_after_days));
      resolve(ms_cancel_choices.includes(days) ? days : 0);
    });
  });
}

// While "Unanswered trades" is set, an alarm checks every 30 minutes, also with Roblox closed.
async function ms_sync_cancel_alarm() {
  try {
    if (!((await ms_cancel_days()) > 0)) return void (await chrome.alarms.clear(ms_cancel_alarm));
    // Creating it again on every wake would push its next check back.
    if (!(await chrome.alarms.get(ms_cancel_alarm))) await chrome.alarms.create(ms_cancel_alarm, { delayInMinutes: 1, periodInMinutes: 30 });
  } catch {}
}

async function ms_auto_cancel() {
  let days = await ms_cancel_days();
  if (!days) return ms_sync_cancel_alarm();
  // A run in progress has its own Roblox requests going; the next check picks these up.
  if (ms_state.running) return;
  await ms_cancel_open_trades(await ms_load_runs(), days * 86400000).catch(() => {});
}

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === ms_cancel_alarm) void ms_auto_cancel();
});
void ms_sync_cancel_alarm();

function mass_send_handle_message(message, respond) {
  if (!message || typeof message !== "object") return false;
  if (message.type === "ms_start") {
    if (typeof nte_is_lite === "function" && nte_is_lite()) {
      respond({ ok: false, error: "Mass Sending is Full-only." });
      return false;
    }
    (async () => {
      try {
        // Another settings window may have started one; saying ok would look like this one is running.
        if (ms_state.running) {
          respond({ ok: false, error: "A mass send is already running. Stop it first." });
          return;
        }
        ms_run(message.config || {});
        respond({ ok: true });
      } catch (err) {
        respond({
          ok: false,
          error: err?.message || String(err),
        });
      }
    })();
    return true;
  }
  if (message.type === "ms_2fa_submit") {
    let kind = message.kind === "unlock" ? "unlock" : "code";
    let value = String(message.value || "");
    if (kind === "code") value = value.replace(/\D/g, "");
    else value = value.trim();
    if (!ms_state.running || ms_state.phase !== "awaiting_2fa") {
      respond({ ok: false, error: "Not waiting for 2FA." });
      return false;
    }
    if (ms_state.prompt?.kind && ms_state.prompt.kind !== kind) {
      respond({ ok: false, error: "Wrong 2FA step." });
      return false;
    }
    if (ms_state.prompt?.busy) {
      respond({ ok: false, error: "Checking that code…" });
      return false;
    }
    if (kind === "code" && value.length !== 6) {
      respond({ ok: false, error: "Enter the 6-digit authenticator code." });
      return false;
    }
    if (kind === "unlock" && !value) {
      respond({ ok: false, error: "Enter your password." });
      return false;
    }
    ms_state.status = "Checking 2FA…";
    if (ms_state.prompt) {
      ms_state.prompt = {
        ...ms_state.prompt,
        busy: true,
        error: "",
      };
    }
    ms_resolve_2fa_waiters(value);
    respond({ ok: true });
    return false;
  }
  if (message.type === "ms_progress") {
    respond({ ...ms_state });
    return false;
  }
  if (message.type === "ms_trade_limit") {
    (async () => {
      try {
        respond(await ms_get_trade_daily_limit());
      } catch (err) {
        respond({
          ok: false,
          count: 0,
          remaining: ms_trade_daily_limit_max,
          max: ms_trade_daily_limit_max,
          at_limit: false,
          reset_at: null,
          error: err?.message || String(err),
        });
      }
    })();
    return true;
  }
  if (message.type === "ms_stop") {
    ms_stop_now();
    respond({ ok: true });
    return false;
  }
  // The settings window asks when Mass Sending opens, so the user hears about a 2-step option that
  // won't work before they set anything up.
  if (message.type === "ms_two_step_check") {
    (async () => {
      let me = await (typeof get_authenticated_user_cached === "function" ? get_authenticated_user_cached() : null).catch(() => null);
      let state = Number(me?.id) > 0 ? await ms_two_step_state(Number(me.id)) : "unknown";
      respond({ ok: true, state, message: ms_two_step_message(state, false), blocks: state === "security_key" || state === "email" });
    })();
    return true;
  }
  if (message.type === "ms_results") {
    ms_last_run_results(message.force === true).then(respond, (err) => respond({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  // The trades still waiting from the run the Last run card shows (by its start time), cancelled now.
  if (message.type === "ms_cancel_waiting") {
    (async () => {
      let me = await ms_signed_in_id();
      let run = (await ms_load_runs()).find((row) => row.at === Number(message.at) && row.user_id === me);
      return ms_cancel_open_trades(run ? [run] : [], 0);
    })().then(respond, (err) => respond({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  // "Forget": Skip recent and this week's can't-send list start over.
  if (message.type === "ms_forget_sent") {
    Promise.all([set_local_value(mass_send_history_key, []), set_local_value(mass_send_couldnt_key, {})]).then(
      () => respond({ ok: true }),
      () => respond({ ok: false }),
    );
    return true;
  }
  if (message.type === "ms_sync_cancel") {
    ms_sync_cancel_alarm().then(() => respond({ ok: true }));
    return true;
  }
  if (message.type === "ms_recent") {
    (async () => {
      try {
        respond({ ok: true, sends: await ms_load_recent_sends() });
      } catch (err) {
        respond({
          ok: false,
          sends: [],
          error: err?.message || String(err),
        });
      }
    })();
    return true;
  }
  if (message.type === "ms_inventory") {
    if (typeof nte_is_lite === "function" && nte_is_lite()) {
      respond({
        ok: false,
        error: "Mass Sending is Full-only.",
        items: [],
      });
      return false;
    }
    (async () => {
      try {
        let data = await ms_inventory_for_picker();
        respond({ ok: true, items: data.items, userId: data.userId });
      } catch (err) {
        respond({
          ok: false,
          error: err?.message || String(err),
          items: [],
        });
      }
    })();
    return true;
  }
  if (message.type === "ms_item_metrics") {
    (async () => {
      try {
        let item_data =
          typeof get_cached_item_data === "function"
            ? await get_cached_item_data()
            : null;
        let metrics = {};
        let ids = Array.isArray(message.asset_ids) ? message.asset_ids : [];
        for (let raw of ids) {
          let aid = Number(raw);
          if (!(aid > 0)) continue;
          let row =
            typeof get_rolimons_item === "function"
              ? get_rolimons_item(item_data, aid)
              : null;
          metrics[String(aid)] =
            typeof trade_ads_row_ui_metrics === "function"
              ? trade_ads_row_ui_metrics(row)
              : { valueLine: 0, rap: 0, projected: false, name: "" };
        }
        respond({ ok: true, metrics });
      } catch (err) {
        respond({
          ok: false,
          metrics: {},
          error: err?.message || String(err),
        });
      }
    })();
    return true;
  }
  return false;
}
