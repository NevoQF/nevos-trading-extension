const trade_ads_notification_prefix = "nte_trade_ads_post_";
const trade_ads_config_key = "trade_ads_config";
const trade_ads_last_random_request_ids_key =
  "trade_ads_last_random_request_ids";
const trade_ads_roli_key = "trade_ads_roli_verification";
const trade_ads_verify_ui_key = "trade_ads_verify_ui";
const trade_ads_popup_tab_key = "nte_popup_last_tab";
const trade_ads_alarm_name = "tradeAdsAutoPost";
const trade_ads_auto_fail_count_key = "trade_ads_auto_fail_count";
const trade_ads_auto_retry_after_key = "trade_ads_auto_retry_after";
const trade_ads_retry_backoff_minutes = [2, 4, 8, 15];
// Timestamp (0 = idle); a hung fetch must not block posting forever.
let trade_ads_post_in_flight = 0;
// Inventory pages can retry 429s for minutes before the 60s createad.
const trade_ads_post_stale_ms = 15 * 60 * 1000;
function trade_ads_post_is_busy() {
  return (
    trade_ads_post_in_flight > 0 &&
    Date.now() - trade_ads_post_in_flight < trade_ads_post_stale_ms
  );
}
const trade_ads_schedule_anchor_key = "trade_ads_schedule_anchor_at";
const trade_ads_recent_posts_key = "trade_ads_recent_posts";
const trade_ads_legacy_item_cache_key = "trade_ads_legacy_item_id_cache";
const trade_ads_legacy_item_details_url =
  "https://api.rolimons.com/items/v2/itemdetails";
const trade_ads_interval_min = 15;
const trade_ads_interval_max = 43200;
const trade_ads_preset_count = 4;

function trade_ads_default_config() {
  return {
    offer_slots: [null, null, null, null],
    request_slots: [null, null, null, null],
    offer_random: false,
    request_random: true,
    request_demand_min: 2,
    offer_robux: 0,
    notify_on_post: true,
    posting_paused: true,
    auto_interval_minutes: 15,
    request_tags: [],
    presets: [null, null, null, null],
    preset_rotation_enabled: false,
    preset_rotation_index: 0,
    preset_editor_index: 0,
  };
}

function trade_ads_normalize_slots(slots) {
  let out = Array.isArray(slots) ? slots.slice(0, 4) : [];
  while (out.length < 4) out.push(null);
  return out.map((x) => {
    if (typeof x === "string" && x.startsWith("tag:")) return x;
    let n = Number(x);
    return Number.isFinite(n) && n > 0 ? n : null;
  });
}

function trade_ads_normalize_preset(raw, index) {
  if (!raw || typeof raw !== "object") return null;
  let name = String(raw.name || `Preset ${index + 1}`).trim();
  let p = {
    name: name.slice(0, 28) || `Preset ${index + 1}`,
    offer_slots: trade_ads_normalize_slots(raw.offer_slots),
    request_slots: trade_ads_normalize_slots(raw.request_slots),
    offer_random: raw.offer_random === true,
    request_random: raw.request_random !== false,
    request_demand_min: Math.max(0, Math.min(4, Number(raw.request_demand_min) || 0)),
    offer_robux: Math.max(0, Math.floor(Number(raw.offer_robux) || 0)),
    request_tags: Array.isArray(raw.request_tags)
      ? raw.request_tags.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 4)
      : [],
  };
  let has_offer =
    p.offer_random || p.offer_robux > 0 || p.offer_slots.some((x) => x != null);
  let has_request =
    p.request_random ||
    p.request_slots.some((x) => x != null) ||
    p.request_tags.length > 0;
  return has_offer || has_request ? p : null;
}

function trade_ads_normalize_presets(input) {
  let raw = Array.isArray(input) ? input : [];
  let out = [];
  for (let i = 0; i < trade_ads_preset_count; i++) {
    out.push(trade_ads_normalize_preset(raw[i], i));
  }
  return out;
}

function trade_ads_normalize_config(raw) {
  let o = {
    ...trade_ads_default_config(),
    ...(raw && typeof raw === "object" ? raw : {}),
  };
  if (
    raw &&
    typeof raw === "object" &&
    Object.prototype.hasOwnProperty.call(raw, "auto_post") &&
    !Object.prototype.hasOwnProperty.call(raw, "posting_paused")
  ) {
    o.posting_paused = raw.auto_post !== true;
  }
  delete o.auto_post;
  if (typeof o.posting_paused !== "boolean") o.posting_paused = true;
  if (typeof o.offer_random !== "boolean")
    o.offer_random = trade_ads_default_config().offer_random;
  if (typeof o.request_random !== "boolean")
    o.request_random = trade_ads_default_config().request_random;
  if (typeof o.notify_on_post !== "boolean")
    o.notify_on_post = trade_ads_default_config().notify_on_post;
  o.notify_on_post = o.notify_on_post !== false;
  o.offer_slots = trade_ads_normalize_slots(o.offer_slots);
  o.request_slots = trade_ads_normalize_slots(o.request_slots);
  o.presets = trade_ads_normalize_presets(o.presets);
  o.preset_rotation_enabled = o.preset_rotation_enabled === true;
  o.preset_rotation_index = Math.max(
    0,
    Math.min(trade_ads_preset_count - 1, Math.floor(Number(o.preset_rotation_index)) || 0),
  );
  o.preset_editor_index = Math.max(
    0,
    Math.min(trade_ads_preset_count - 1, Math.floor(Number(o.preset_editor_index)) || 0),
  );
  let mins = Math.floor(Number(o.auto_interval_minutes));
  if (!Number.isFinite(mins))
    mins = trade_ads_default_config().auto_interval_minutes;
  o.auto_interval_minutes = Math.max(
    trade_ads_interval_min,
    Math.min(trade_ads_interval_max, mins),
  );
  return o;
}

async function trade_ads_get_config_merged() {
  let raw = await get_local_value(trade_ads_config_key);
  let normalized = trade_ads_normalize_config(raw);
  if (
    raw &&
    typeof raw === "object" &&
    Object.prototype.hasOwnProperty.call(raw, "auto_post")
  ) {
    await set_local_value(trade_ads_config_key, normalized);
    await trade_ads_sync_alarm();
  }
  return normalized;
}

function trade_ads_effective_value(row) {
  if (!Array.isArray(row)) return 0;
  let rap = Number(row[2]) || 0;
  let v = Number(row[3]);
  let raw = Number.isFinite(v) ? v : 0;
  return raw > 0 ? raw : rap;
}

function trade_ads_row_ui_metrics(row) {
  if (!Array.isArray(row))
    return { valueLine: 0, rap: 0, projected: false, name: "" };
  let rap = Number(row[2]) || 0;
  let v = Number(row[3]);
  let raw = Number.isFinite(v) ? v : 0;
  let valueLine = raw > 0 ? raw : rap;
  return {
    valueLine,
    rap,
    projected: Number(row[7]) === 1,
    name: String(row[0] || ""),
  };
}

function trade_ads_item_summaries(ids, item_data, face_map) {
  return (ids || []).slice(0, 4).map((id) => {
    let row = trade_ads_post_id_row(item_data, face_map, id);
    if (!Array.isArray(row))
      return {
        id: Number(id),
        name: null,
        value: null,
        rap: null,
        projected: false,
      };
    let rap = Number(row[2]) || 0;
    let v = Number(row[3]);
    let value = Number.isFinite(v) && v > 0 ? v : rap > 0 ? rap : 0;
    return {
      id: Number(id),
      name: String(row[0] || ""),
      value,
      rap,
      projected: Number(row[7]) === 1,
    };
  });
}

function trade_ads_random_int_below(n) {
  if (n <= 0) return 0;
  try {
    if (globalThis.crypto?.getRandomValues) {
      let buf = new Uint32Array(1);
      globalThis.crypto.getRandomValues(buf);
      return buf[0] % n;
    }
  } catch {}
  return Math.floor(Math.random() * n);
}

function trade_ads_shuffle(arr) {
  if (!Array.isArray(arr) || arr.length < 2) return arr;
  for (let i = arr.length - 1; i > 0; i--) {
    let j = trade_ads_random_int_below(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Rolimons rejects an ad whose requested items are worth more than 5x the offered items (error 7111),
// counting each item at its value, or RAP when unvalued. Random requests aim well inside that.
const trade_ads_request_limit_ratio = 5;
const trade_ads_request_safe_ratio = 4.5;
const trade_ads_random_request_band = [0.85, 1.35];
const trade_ads_random_blocked_max = 40;

// The user's rules for random picks (all off by default): skip held items in offers, skip faces
// in requests, never pick blocked items, and how much random requests ask for next to the offer.
function trade_ads_random_rules(config, faces) {
  let pct = (value, fallback) => {
    let n = Math.round(Number(value));
    return Number.isFinite(n) && n > 0 ? Math.max(10, Math.min(450, n)) / 100 : fallback;
  };
  let low = pct(config?.random_request_min_pct, trade_ads_random_request_band[0]);
  let ids = Array.isArray(config?.random_blocked_ids) ? config.random_blocked_ids : [];
  return {
    skip_hold: config?.random_skip_hold === true,
    skip_faces: config?.random_skip_faces === true,
    blocked: new Set(ids.slice(0, trade_ads_random_blocked_max).map(String)),
    faces: faces || new Set(),
    low,
    high: Math.max(low, pct(config?.random_request_max_pct, trade_ads_random_request_band[1])),
  };
}

// Every id that is a face: dynamic-head bundles and the classic face ids Rolimons posts them as.
function trade_ads_face_id_set(item_data, face_map) {
  return new Set([
    ...Object.keys(item_data?.bundleIds || {}),
    ...Object.keys(face_map || {}),
    ...Object.values(face_map || {}).map(String),
  ]);
}

// Picks 1-3 random wanted items worth about 0.85x-1.35x the offer by default (never projected items).
// offer_value is what Rolimons will count for the posted offer.
function trade_ads_pick_random_requests(
  offer_ids,
  item_data,
  demand_min,
  exclude_extra,
  offer_value,
  rules = trade_ads_random_rules(null),
) {
  let items = item_data?.items || {};
  let offer_set = new Set((offer_ids || []).map((x) => String(x)));
  let exclude = new Set((exclude_extra || []).map((x) => String(x)));
  let worth = Math.max(0, Number(offer_value) || 0);
  if (!(worth > 0)) return { requestItemIds: [], request_tags: [] };
  let high = Math.min(worth * rules.high, worth * trade_ads_request_safe_ratio);
  let low = Math.min(worth * rules.low, high);

  let pool = Object.entries(items)
    .map(([id, row]) => ({
      id: Number(id),
      // Counted at the higher of value and RAP, so an ad never asks for an item whose RAP is above the range.
      value: Math.max(trade_ads_effective_value(row), Array.isArray(row) ? Number(row[2]) || 0 : 0),
      demand: Array.isArray(row) ? Number(row[5]) : -1,
      projected: Array.isArray(row) && Number(row[7]) === 1,
    }))
    .filter((x) => Number.isFinite(x.id) && x.id > 0 && x.value > 0 && x.value <= high)
    .filter((x) => !x.projected)
    .filter((x) => !rules.blocked.has(String(x.id)) && !(rules.skip_faces && rules.faces.has(String(x.id))))
    .filter((x) => !offer_set.has(String(x.id)) && !exclude.has(String(x.id)));
  // Rolimons only rates demand on valued items, so cheap offers have nothing at the minimum demand:
  // use rated items when any fit, else items of similar value without a rating.
  let rated = pool.filter(
    (x) => demand_min <= 0 || (Number.isFinite(x.demand) && x.demand >= demand_min),
  );
  let pick = trade_ads_pick_request_draws(rated, low, high);
  if (!pick && rated.length !== pool.length) pick = trade_ads_pick_request_draws(pool, low, high);
  // "any" (as before) tells traders other offers are welcome; tags don't count toward the limit.
  return pick ? { requestItemIds: pick, request_tags: ["any"] } : { requestItemIds: [], request_tags: [] };
}

// Random draws of 1-3 items under high; the first that reaches low wins, else the closest under it.
function trade_ads_pick_request_draws(pool, low, high) {
  if (!pool.length) return null;
  let best = null;
  for (let attempt = 0; attempt < 600; attempt++) {
    let count = 1 + trade_ads_random_int_below(3);
    let picked = [];
    let used = new Set();
    let total = 0;
    for (let i = 0; i < count * 4 && picked.length < count; i++) {
      let p = pool[trade_ads_random_int_below(pool.length)];
      if (used.has(p.id) || total + p.value > high) continue;
      used.add(p.id);
      picked.push(p.id);
      total += p.value;
    }
    if (!picked.length) continue;
    if (total >= low) return picked;
    if (!best || total > best.total) best = { ids: picked, total };
  }
  return best ? best.ids : null;
}

function trade_ads_clamp_requests(offer_ids, request_ids, item_data) {
  let ids = (request_ids || [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0)
    .slice(0, 4);
  // Manual requests: never invent tags and never silently drop the user's picks.
  // Rolimons decides what it accepts; a local value cap blocked ads it allows.
  return { ids, tags: [] };
}

let trade_ads_legacy_item_cache_mem;

function trade_ads_norm_item_label(value) {
  if (
    typeof RolimonsItemDetails !== "undefined" &&
    RolimonsItemDetails.normalize_item_name
  ) {
    return RolimonsItemDetails.normalize_item_name(value);
  }
  return String(value || "")
    .toLowerCase()
    .replace(/[#,()\-:'`"]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function trade_ads_get_legacy_item_cache() {
  if (trade_ads_legacy_item_cache_mem) return trade_ads_legacy_item_cache_mem;
  let stored = await get_local_value(trade_ads_legacy_item_cache_key);
  if (stored?.byName && stored?.byAcronym) {
    trade_ads_legacy_item_cache_mem = stored;
    return stored;
  }
  let res = await fetch_with_timeout(trade_ads_legacy_item_details_url, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Rolimons v2 itemdetails failed (${res.status})`);
  let raw = await res.json().catch(() => ({}));
  let normalized =
    typeof RolimonsItemDetails !== "undefined" &&
    RolimonsItemDetails.normalize_rolimons_item_details_payload
      ? RolimonsItemDetails.normalize_rolimons_item_details_payload(raw)
      : raw;
  let byName = {};
  let byAcronym = {};
  for (let [id, row] of Object.entries(normalized?.items || {})) {
    if (!Array.isArray(row)) continue;
    let n = trade_ads_norm_item_label(row[0]);
    let a = trade_ads_norm_item_label(row[1]);
    if (n && !byName[n]) byName[n] = Number(id);
    if (a && !byAcronym[a]) byAcronym[a] = Number(id);
  }
  trade_ads_legacy_item_cache_mem = {
    byName,
    byAcronym,
    fetchedAt: Date.now(),
  };
  await set_local_value(
    trade_ads_legacy_item_cache_key,
    trade_ads_legacy_item_cache_mem,
  );
  return trade_ads_legacy_item_cache_mem;
}

async function trade_ads_face_bundle_map() {
  // Rolimons maps classic face ids to dynamic-head bundle ids
  // ({ face_asset_id: bundle_id }); background.js owns the fetch + cache.
  try {
    if (typeof fetch_rolimons_player_face_map === "function")
      return (await fetch_rolimons_player_face_map()) || {};
  } catch {}
  return {};
}

async function trade_ads_face_id_for_bundle(bundle_id) {
  let want = String(bundle_id);
  let map = await trade_ads_face_bundle_map();
  for (let [face_id, bundle] of Object.entries(map || {})) {
    if (String(bundle) === want) return Number(face_id);
  }
  return null;
}

function trade_ads_post_id_row(item_data, face_map, id) {
  // Trade-ad ids for dynamic heads are classic face ids; the matching
  // Rolimons row lives under the bundle id.
  let row = get_rolimons_item(item_data, Number(id));
  if (Array.isArray(row)) return row;
  let bundle = face_map?.[String(id)];
  if (bundle != null && bundle !== "")
    return get_rolimons_item(item_data, Number(bundle));
  return null;
}

async function trade_ads_resolve_legacy_trade_ad_id(id, item_data) {
  let n = Number(id);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (!item_data?.bundleIds?.[String(n)]) return n;
  // Dynamic heads post to Rolimons trade ads as their classic face id.
  let face_id = await trade_ads_face_id_for_bundle(n);
  if (Number.isFinite(face_id) && face_id > 0) return face_id;
  let row = get_rolimons_item(item_data, n);
  if (!Array.isArray(row)) return n;
  let cache = await trade_ads_get_legacy_item_cache();
  let by_name = cache.byName?.[trade_ads_norm_item_label(row[0])];
  if (Number.isFinite(by_name) && by_name > 0) return by_name;
  let by_acr = cache.byAcronym?.[trade_ads_norm_item_label(row[1])];
  return Number.isFinite(by_acr) && by_acr > 0 ? by_acr : n;
}

async function trade_ads_resolve_legacy_trade_ad_ids(ids, item_data, options = {}) {
  let allow_duplicates = options.allow_duplicates === true;
  let out = [];
  let seen = new Set();
  for (let id of ids || []) {
    let n = await trade_ads_resolve_legacy_trade_ad_id(id, item_data);
    if (!Number.isFinite(n) || n <= 0) continue;
    let key = String(n);
    if (!allow_duplicates) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(n);
  }
  return out.slice(0, 4);
}

function trade_ads_normalize_cookie_header(cookie_header) {
  let s = String(cookie_header || "").trim();
  if (!s) return null;
  return s.startsWith("_RoliVerification=")
    ? s
    : `_RoliVerification=${s}`;
}

function trade_ads_is_stored_verified(stored, user_id) {
  if (!stored || stored.userId == null || user_id == null) return false;
  if (Number(stored.userId) !== Number(user_id)) return false;
  return !!(stored.cookieHeader || stored.verified);
}

function trade_ads_session_from_stored(stored) {
  if (!stored || !(stored.cookieHeader || stored.verified)) return null;
  return {
    cookie_header: trade_ads_normalize_cookie_header(stored.cookieHeader),
    credentials: "include",
  };
}

function trade_ads_extract_verification_cookie_from_response(response) {
  try {
    let get_set = response.headers.getSetCookie;
    if (typeof get_set === "function") {
      for (let c of get_set.call(response.headers) || []) {
        let m = String(c).match(/^(_RoliVerification=[^;]+)/);
        if (m) return m[1];
      }
    }
  } catch {}
  let raw = response.headers.get("set-cookie");
  if (raw) {
    let m = String(raw).match(/(_RoliVerification=[^;]+)/);
    if (m) return m[1];
  }
  return null;
}

async function trade_ads_fetch_phrase(user_id) {
  let response = await fetch(
    `https://api.rolimons.com/auth/v1/getphrase/${user_id}`,
    {
      headers: {
        accept: "*/*",
        Referer: "https://www.rolimons.com/",
      },
    },
  );
  let data = await response.json().catch(() => ({}));
  if (!data.success || !data.phrase) {
    throw new Error(data.error || "Could not get verification phrase");
  }
  return data.phrase;
}

// Never ask Rolimons for the phrase here: every getphrase call makes a new one, and the pasted one stops working.
async function trade_ads_phrase_in_about(user_id, phrase) {
  if (!phrase) return false;
  try {
    return (await trade_ads_get_roblox_bio(user_id)).includes(phrase);
  } catch {
    return false;
  }
}

// `phrase` is the one the user was shown, if known; it is only used to explain a failed check.
async function trade_ads_verify_via_api(user_id, phrase = "") {
  let response = await fetch(
    `https://api.rolimons.com/auth/v1/verifyphrase/${user_id}`,
    {
      method: "POST",
      credentials: "include",
      headers: {
        accept: "*/*",
        "accept-language": "en-US,en;q=0.9",
        "content-type": "application/json",
        Referer: "https://www.rolimons.com/",
      },
    },
  );
  let data = await response.json().catch(() => ({}));
  if (!data.success) {
    // A 5xx with no JSON is Rolimons' own checker failing, not a missing phrase.
    if (response.status >= 500 && !data.error && !data.message)
      throw new Error(
        `Rolimons couldn't run the check (HTTP ${response.status}). That's on Rolimons' side. Try again later.`,
      );
    let reason = data.error || data.message || "";
    // Rolimons says the phrase is missing, but the signed-in user can read it: their bio is hidden from others.
    if (/phrase/i.test(reason) && (await trade_ads_phrase_in_about(user_id, phrase)))
      throw new Error(
        "Your About has the phrase, but Rolimons can't see it. On Roblox, open Settings → Privacy → Visibility & private servers and set Bio to Everyone, then check again. If it's already on Everyone, wait a few minutes and retry.",
      );
    throw new Error(
      reason || "Verification failed. Add the phrase to your Roblox profile About, save, wait a few seconds, then try again.",
    );
  }

  let cookie_header = trade_ads_normalize_cookie_header(
    trade_ads_extract_verification_cookie_from_response(response),
  );
  await set_local_value(trade_ads_roli_key, {
    userId: user_id,
    verified: true,
    cookieHeader: cookie_header,
    at: Date.now(),
  });
  return { ok: true, cookieHeader: cookie_header };
}

// Roblox stopped returning the About text from users.roblox.com; only the signed-in profile API has it.
// Throws when the text can't be read, so auto-verify never overwrites an About it has not seen.
async function trade_ads_get_roblox_bio(user_id) {
  let request = (csrf) =>
    fetch("https://apis.roblox.com/profile-platform-api/v1/profiles/get", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", ...(csrf ? { "x-csrf-token": csrf } : {}) },
      body: JSON.stringify({
        profileType: "User",
        profileId: String(user_id),
        components: [{ component: "About" }],
        includeComponentOrdering: false,
      }),
    });
  let res = await request("");
  if (res.status === 403) {
    let csrf = res.headers.get("x-csrf-token");
    if (csrf) res = await request(csrf);
  }
  let data = await res.json().catch(() => null);
  let description = data?.components?.About?.description;
  if (!res.ok || typeof description !== "string")
    throw new Error(
      "Couldn't read your Roblox About text, so nothing was changed. Add the phrase yourself, then check.",
    );
  return description;
}

async function trade_ads_update_roblox_bio(description) {
  let body = new URLSearchParams({ description });
  let res = await fetch("https://users.roblox.com/v1/description", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (res.status === 403) {
    let csrf = res.headers.get("x-csrf-token");
    if (!csrf) throw new Error("Could not get CSRF token");
    res = await fetch("https://users.roblox.com/v1/description", {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-csrf-token": csrf,
      },
      body: body.toString(),
    });
  }
  if (!res.ok) {
    let data = await res.json().catch(() => ({}));
    throw new Error(
      data?.message || data?.error || `Bio update failed (${res.status})`,
    );
  }
}

// ta verify: unverified -> phrase-added -> verified -> restored; any failure after the phrase is added removes it (best effort)
async function trade_ads_auto_verify(user_id) {
  let phrase = await trade_ads_fetch_phrase(user_id);
  let original_bio = "";
  let added_by_us = false;
  try {
    original_bio = await trade_ads_get_roblox_bio(user_id);
    let already = original_bio.includes(phrase);
    if (!already) {
      added_by_us = true;
      await trade_ads_update_roblox_bio(
        original_bio ? `${original_bio}\n${phrase}` : phrase,
      );
    }
    await trade_ads_verify_via_api(user_id, phrase);
    let restored = already
      ? original_bio.split(phrase).join("").replace(/\n{2,}/g, "\n").trimEnd()
      : original_bio;
    await trade_ads_update_roblox_bio(restored);
  } catch (err) {
    // Best effort: remove the phrase this run added so the public About text is not left dirty.
    if (added_by_us) {
      try {
        let current = await trade_ads_get_roblox_bio(user_id);
        if (current.includes(phrase)) {
          // Remove only the text this run appended; the user's own About text is left as is.
          await trade_ads_update_roblox_bio(
            current.split(`\n${phrase}`).join("").split(phrase).join(""),
          );
        }
      } catch {}
    }
    let e = err instanceof Error ? err : new Error(String(err));
    e.phrase = phrase;
    throw e;
  }
}

async function trade_ads_fetch_tradable_snapshot(user_id) {
  // Roblox's collectibles index keeps legacy entries the account can no longer
  // trade (classic faces after the dynamic-head migration), so tradeability is
  // decided here: every id tradableitems lists is offerable; everything else
  // is not. Bundles (dynamic heads) only exist here, not in collectibles.
  // Best effort: an incomplete walk must not filter the inventory.
  let bundles = [];
  let assets = [];
  let tradable_ids = new Set();
  let cursor = "";
  let limit = "100";
  let complete = false;
  for (let page = 0; page < 40; page++) {
    let params = new URLSearchParams({
      sortBy: "CreationTime",
      limit,
      sortOrder: "Desc",
    });
    if (cursor) params.set("cursor", cursor);
    let url = `https://trades.roblox.com/v2/users/${user_id}/tradableitems?${params.toString()}`;
    let res =
      typeof nte_fetch_inventory_with_retries === "function"
        ? await nte_fetch_inventory_with_retries(
            url,
            { credentials: "include" },
            { source: "trade_ads", silent: true },
          )
        : await fetch(url, { credentials: "include" }).catch(() => null);
    if (!res) break;
    if (res.status === 500 && limit === "100") {
      limit = "50";
      page -= 1;
      continue;
    }
    if (!res.ok) break;
    let data = await res.json().catch(() => null);
    if (!data) break;
    let rows = Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.data)
        ? data.data
        : [];
    for (let row of rows) {
      let target = Number(row?.itemTarget?.targetId);
      if (!Number.isFinite(target) || target <= 0) continue;
      tradable_ids.add(String(target));
      let instances = Array.isArray(row?.instances) ? row.instances : [row];
      let is_bundle = String(row?.itemTarget?.itemType || "") === "Bundle";
      (is_bundle ? bundles : assets).push({
        assetId: target,
        name: String(row?.itemName || "").trim(),
        copyCount: Math.max(1, instances.length),
        onHoldCount: instances.filter((it) => it?.isOnHold === true).length,
      });
    }
    cursor = data?.nextPageCursor || "";
    if (!cursor) {
      complete = true;
      break;
    }
  }
  return { bundles, assets, tradableIds: tradable_ids, complete };
}

async function trade_ads_fetch_inventory_collectibles(user_id) {
  let rows = [];
  let cursor = "";
  if (typeof nte_inventory_load_status === "function") {
    nte_inventory_load_status("trade_ads", "Loading your items…");
  }
  for (let page = 0; page < 40; page++) {
    let url = `https://inventory.roblox.com/v1/users/${user_id}/assets/collectibles?limit=100&sortOrder=Asc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    let res =
      typeof nte_fetch_inventory_with_retries === "function"
        ? await nte_fetch_inventory_with_retries(
            url,
            { credentials: "include" },
            { source: "trade_ads" },
          )
        : await fetch(url, { credentials: "include" });
    if (!res) throw new Error("Could not load inventory.");
    if (!res.ok) {
      if (res.status === 403)
        throw new Error(
          "Inventory is private or unavailable. Open your Roblox privacy settings.",
        );
      if (res.status === 429)
        throw new Error(
          "Rate limited (429). Wait a bit, then open the picker again.",
        );
      throw new Error(`Inventory request failed (${res.status})`);
    }
    let data = await res.json();
    let chunk = Array.isArray(data?.data) ? data.data : [];
    rows = rows.concat(chunk);
    cursor = data?.nextPageCursor || "";
    if (!cursor) break;
  }
  // Group copies per asset so the picker can show copy / on-hold counts.
  let by_id = new Map();
  for (let row of rows) {
    let id = Number(row?.assetId);
    if (!Number.isFinite(id) || id <= 0) continue;
    let entry = by_id.get(id);
    if (!entry) {
      entry = {
        assetId: id,
        name: row?.name || "",
        copyCount: 0,
        onHoldCount: 0,
      };
      by_id.set(id, entry);
    }
    entry.copyCount += 1;
    if (row?.isOnHold === true) entry.onHoldCount += 1;
  }
  let tradable = await trade_ads_fetch_tradable_snapshot(user_id);
  for (let bundle of tradable.bundles) {
    by_id.set(Number(bundle.assetId), bundle);
  }
  // New limiteds can be tradable before the collectibles index lists them.
  for (let asset of tradable.assets) {
    if (!by_id.has(Number(asset.assetId)))
      by_id.set(Number(asset.assetId), asset);
  }
  // The collectibles index can keep items the account can no longer trade
  // (classic faces after the dynamic-head migration). Only offer what
  // tradableitems confirms — but never filter on a partial or failed walk.
  if (tradable.complete && tradable.tradableIds.size) {
    for (let id of [...by_id.keys()]) {
      if (!tradable.tradableIds.has(String(id))) by_id.delete(id);
    }
  }
  return [...by_id.values()];
}

const trade_ads_roblox_catalog_item_asset = 1;
const trade_ads_random_offer_asset_types = new Set([
  8, 17, 18, 19, 27, 28, 29, 30, 31, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51,
  52, 53, 54, 55, 56, 57, 58, 61, 64, 65, 66, 67, 68, 69, 70, 71, 72, 76, 77, 78,
  79, 80,
]);

const trade_ads_catalog_detail_cache_key =
  "trade_ads_catalog_item_detail_cache";
let trade_ads_catalog_detail_mem;
let trade_ads_catalog_csrf = "";
// ta catalog lock: unlocked -> locked(holder) -> released in finally; every call inside is bounded by fetch_with_timeout
let trade_ads_catalog_mutex = Promise.resolve();

async function trade_ads_catalog_locked(fn) {
  let release;
  let next = new Promise((r) => {
    release = r;
  });
  let prev = trade_ads_catalog_mutex;
  trade_ads_catalog_mutex = next;
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function trade_ads_catalog_cache_ensure() {
  if (trade_ads_catalog_detail_mem !== undefined) return;
  let raw = await get_local_value(trade_ads_catalog_detail_cache_key);
  trade_ads_catalog_detail_mem =
    raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
}

function trade_ads_catalog_row_to_detail(item) {
  if (!item || item.id == null) return null;
  let at = Number(item.assetType);
  if (Number.isFinite(at)) return { kind: "asset", assetType: at };
  return null;
}

function trade_ads_random_offer_detail_eligible(d) {
  if (!d || d.kind !== "asset") return false;
  return trade_ads_random_offer_asset_types.has(d.assetType);
}

async function trade_ads_roblox_catalog_items_details(items) {
  let url = "https://catalog.roblox.com/v1/catalog/items/details";
  let do_fetch = async (csrf) => {
    let headers = { "content-type": "application/json" };
    if (csrf) headers["x-csrf-token"] = csrf;
    return fetch_with_timeout(
      url,
      {
        method: "POST",
        headers,
        credentials: "include",
        body: JSON.stringify({ items }),
      },
      20000,
    );
  };
  let res = await do_fetch(trade_ads_catalog_csrf);
  if (res.status === 403) {
    let t = res.headers.get("x-csrf-token");
    if (t) {
      trade_ads_catalog_csrf = t;
      await res.text().catch(() => "");
      res = await do_fetch(trade_ads_catalog_csrf);
    }
  }
  if (!res.ok) {
    let err_body = await res.text().catch(() => "");
    throw new Error(`Roblox catalog ${res.status}: ${err_body.slice(0, 160)}`);
  }
  let json = await res.json().catch(() => ({}));
  return json;
}

async function trade_ads_resolve_catalog_details_for_ids(numeric_ids) {
  return trade_ads_catalog_locked(async () => {
    await trade_ads_catalog_cache_ensure();
    let ids = [
      ...new Set(
        (numeric_ids || [])
          .map(Number)
          .filter((n) => Number.isFinite(n) && n > 0),
      ),
    ];
    let out = {};
    let need_asset = [];
    let cache_dirty = false;
    for (let id of ids) {
      let s = String(id);
      let row = trade_ads_catalog_detail_mem[s];
      if (row && row.kind === "bundle") {
        delete trade_ads_catalog_detail_mem[s];
        cache_dirty = true;
        need_asset.push(id);
        continue;
      }
      if (row && row.kind === "asset") {
        out[s] = row;
      } else {
        need_asset.push(id);
      }
    }
    let flush = async () => {
      await set_local_value(
        trade_ads_catalog_detail_cache_key,
        trade_ads_catalog_detail_mem,
      );
    };
    if (cache_dirty) await flush();
    async function run_batch(id_chunk, item_type) {
      if (!id_chunk.length) return;
      let items = id_chunk.map((id) => ({ id, itemType: item_type }));
      let json = await trade_ads_roblox_catalog_items_details(items);
      let wrote = false;
      for (let item of json.data || []) {
        let d = trade_ads_catalog_row_to_detail(item);
        if (!d) continue;
        let s = String(item.id);
        trade_ads_catalog_detail_mem[s] = d;
        out[s] = d;
        wrote = true;
      }
      if (wrote) await flush();
    }
    for (let i = 0; i < need_asset.length; i += 100) {
      await run_batch(
        need_asset.slice(i, i + 100),
        trade_ads_roblox_catalog_item_asset,
      );
    }
    return out;
  });
}

async function trade_ads_pick_random_offer_ids(inv_raw, item_data, owned_set, rules = trade_ads_random_rules(null)) {
  let seen = new Set();
  let candidates = [];
  for (let row of inv_raw || []) {
    let id = row?.assetId;
    if (!Number.isFinite(id) || seen.has(id)) continue;
    seen.add(id);
    if (!owned_set.has(id)) continue;
    if (rules.blocked.has(String(id))) continue;
    // On hold = every copy is held; one free copy is enough to offer it.
    if (rules.skip_hold && (Number(row?.onHoldCount) || 0) >= Math.max(1, Number(row?.copyCount) || 1)) continue;
    let rol = get_rolimons_item(item_data, id);
    if (!rol || trade_ads_effective_value(rol) <= 0) continue;
    candidates.push(id);
  }
  if (!candidates.length) {
    throw new Error(
      rules.skip_hold || rules.blocked.size
        ? "Random offers have nothing to pick: your items are on hold or blocked from random picks."
        : "No valued tradable items in your inventory for random offers.",
    );
  }
  // Bundles (dynamic heads) are tradeable as-is; only assets need the
  // catalog type whitelist.
  let bundle_lookup = item_data?.bundleIds || {};
  let bundle_pool = candidates.filter((id) => bundle_lookup[String(id)]);
  let asset_candidates = candidates.filter((id) => !bundle_lookup[String(id)]);
  let details = await trade_ads_resolve_catalog_details_for_ids(asset_candidates);
  let pool = [
    ...bundle_pool,
    ...asset_candidates.filter((id) =>
      trade_ads_random_offer_detail_eligible(details[String(id)]),
    ),
  ];
  if (!pool.length) {
    throw new Error(
      "Random offers only pick tradable limited items from your inventory. Add some or turn random offers off.",
    );
  }
  trade_ads_shuffle(pool);
  let max_pick = Math.min(4, pool.length);
  let pick_count = trade_ads_random_int_below(max_pick) + 1;
  return pool.slice(0, pick_count);
}

async function trade_ads_thumb_bundle_lookup() {
  try {
    let item_data = await get_cached_item_data();
    return item_data?.bundleIds && typeof item_data.bundleIds === "object"
      ? item_data.bundleIds
      : null;
  } catch {
    return null;
  }
}

function trade_ads_normalize_thumb_requests(input) {
  let out = [];
  let seen = new Set();
  for (let row of Array.isArray(input) ? input : []) {
    let id = Number(row?.thumbId ?? row?.id ?? row?.assetId);
    if (!Number.isFinite(id) || id <= 0) continue;
    let key = String(id);
    if (seen.has(key)) continue;
    seen.add(key);
    let kind = row?.thumbType ?? row?.thumbKind ?? row?.kind ?? "Asset";
    if (kind === "bundle") kind = "Bundle";
    out.push({
      id,
      thumbType: kind === "Bundle" ? "Bundle" : "Asset",
    });
  }
  return out;
}

async function trade_ads_fetch_batch_thumbs(requests) {
  let out = {};
  if (!requests.length) return out;

  let run = async (reqs, flip) => {
    for (let i = 0; i < reqs.length; i += 100) {
      let chunk = reqs.slice(i, i + 100);
      let body = chunk.map((row, idx) => {
        let roblox_type =
          row.thumbType === "Bundle" ? "BundleThumbnail" : "Asset";
        let type = flip
          ? roblox_type === "BundleThumbnail"
            ? "Asset"
            : "BundleThumbnail"
          : roblox_type;
        return {
          requestId: `${flip ? "r" : "p"}:${type}:${row.id}:${idx}`,
          type,
          targetId: row.id,
          token: "",
          format: "webp",
          size: "150x150",
          version: "",
        };
      });
      let res = await fetch_with_timeout(
        "https://thumbnails.roblox.com/v1/batch",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(body),
        },
        20000,
      ).catch(() => null);
      if (!res?.ok) continue;
      let data = await res.json().catch(() => ({}));
      for (let row of data.data || []) {
        let tid = Number(row?.targetId);
        let url = String(row?.imageUrl || "").trim();
        if (tid > 0 && url && row?.state === "Completed") {
          out[String(tid)] = url;
        }
      }
    }
  };

  await run(requests, false);
  let missing = requests.filter((row) => !out[String(row.id)]);
  if (missing.length) await run(missing, true);
  return out;
}

async function trade_ads_fetch_roblox_thumb_urls(ids, endpoint_prefix) {
  let out = {};
  if (!ids.length) return out;
  for (let i = 0; i < ids.length; i += 100) {
    let chunk = ids.slice(i, i + 100);
    let url = `${endpoint_prefix}${chunk.join(",")}&size=150x150&format=Png&isCircular=false`;
    let res = await fetch_with_timeout(url, {}, 20000).catch(() => null);
    if (!res?.ok) continue;
    let data = await res.json().catch(() => ({}));
    for (let row of data.data || []) {
      let tid = row?.targetId;
      if (tid == null) continue;
      let image_url = String(row?.imageUrl || "").trim();
      if (image_url) out[String(tid)] = image_url;
    }
  }
  return out;
}

function trade_ads_thumb_type_for_id(id, bundle_lookup, type_by_id) {
  let key = String(id);
  let hinted = type_by_id?.[key];
  if (hinted === "Bundle" || hinted === "bundle") return "Bundle";
  if (bundle_lookup?.[key] && hinted !== "Asset" && hinted !== "asset") {
    return "Bundle";
  }
  if (hinted === "Asset" || hinted === "asset") return "Asset";
  if (bundle_lookup?.[key]) return "Bundle";
  return "Asset";
}

async function trade_ads_resolve_thumb_image_urls(
  asset_ids,
  bundle_lookup,
  type_by_id,
) {
  let ids = [
    ...new Set(
      (asset_ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0),
    ),
  ];
  if (!ids.length) return {};

  let requests = ids.map((id) => ({
    id,
    thumbType: trade_ads_thumb_type_for_id(id, bundle_lookup, type_by_id),
  }));
  let out = await trade_ads_fetch_batch_thumbs(requests);

  let missing = ids.filter((id) => !out[String(id)]);
  if (missing.length) {
    Object.assign(
      out,
      await trade_ads_fetch_roblox_thumb_urls(
        missing,
        "https://thumbnails.roblox.com/v1/assets?assetIds=",
      ),
    );
  }
  missing = ids.filter((id) => !out[String(id)]);
  if (missing.length) {
    Object.assign(
      out,
      await trade_ads_fetch_roblox_thumb_urls(
        missing,
        "https://thumbnails.roblox.com/v1/bundles/thumbnails?bundleIds=",
      ),
    );
  }
  return out;
}

const trade_ads_thumb_cache_storage_key = "trade_ads_thumb_url_cache";
let trade_ads_thumb_cache_mem;
let trade_ads_thumb_cache_mutex = Promise.resolve();

async function trade_ads_thumb_cache_locked(fn) {
  let release;
  let next = new Promise((r) => {
    release = r;
  });
  let prev = trade_ads_thumb_cache_mutex;
  trade_ads_thumb_cache_mutex = next;
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function trade_ads_thumb_cache_ensure_loaded() {
  if (trade_ads_thumb_cache_mem !== undefined) return;
  let raw = await get_local_value(trade_ads_thumb_cache_storage_key);
  trade_ads_thumb_cache_mem =
    raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
}

async function trade_ads_thumb_cache_persist() {
  await set_local_value(
    trade_ads_thumb_cache_storage_key,
    trade_ads_thumb_cache_mem,
  );
}

async function trade_ads_thumb_resolve_with_cache(asset_ids, type_by_id) {
  return trade_ads_thumb_cache_locked(async () => {
    await trade_ads_thumb_cache_ensure_loaded();
    let ids = [
      ...new Set(
        (asset_ids || [])
          .map(Number)
          .filter((n) => Number.isFinite(n) && n > 0),
      ),
    ];
    if (!ids.length) return {};
    let need_fetch = [];
    let out = {};
    for (let id of ids) {
      let s = String(id);
      let hit = trade_ads_thumb_cache_mem[s];
      if (typeof hit === "string" && hit.length > 0) out[s] = hit;
      else need_fetch.push(id);
    }
    if (need_fetch.length) {
      let bundle_lookup = await trade_ads_thumb_bundle_lookup();
      let fetch_types = type_by_id || null;
      let fresh = await trade_ads_resolve_thumb_image_urls(
        need_fetch,
        bundle_lookup,
        fetch_types,
      );
      let wrote = false;
      for (let [k, v] of Object.entries(fresh)) {
        if (typeof v === "string" && v.length > 0) {
          trade_ads_thumb_cache_mem[k] = v;
          wrote = true;
        }
      }
      if (wrote) await trade_ads_thumb_cache_persist();
      for (let id of ids) {
        let s = String(id);
        let u = trade_ads_thumb_cache_mem[s];
        if (typeof u === "string" && u.length > 0) out[s] = u;
      }
    }
    return out;
  });
}

async function trade_ads_thumb_refetch_one(asset_id, thumb_kind) {
  let id = Number(asset_id);
  if (!Number.isFinite(id) || id <= 0) return "";
  return trade_ads_thumb_cache_locked(async () => {
    await trade_ads_thumb_cache_ensure_loaded();
    let s = String(id);
    delete trade_ads_thumb_cache_mem[s];
    await trade_ads_thumb_cache_persist();
    let kind =
      thumb_kind === "bundle" || thumb_kind === "Bundle" ? "Bundle" : "Asset";
    let bundle_lookup = await trade_ads_thumb_bundle_lookup();
    let fresh = await trade_ads_resolve_thumb_image_urls(
      [id],
      bundle_lookup,
      { [s]: kind },
    );
    let url = fresh[s] || "";
    if (url) trade_ads_thumb_cache_mem[s] = url;
    await trade_ads_thumb_cache_persist();
    return url;
  });
}

function trade_ads_match_item_query(row, q) {
  if (!q) return true;
  let nameLower = String(row[0] || "").toLowerCase();
  let acronym = String(row[1] || "").toLowerCase();
  let hay = `${nameLower} ${acronym}`;
  let tokens = q.split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  return tokens.every((t) => hay.includes(t));
}

async function trade_ads_search_items(
  item_data,
  query,
  limit,
  offset,
  options = {},
) {
  limit = Math.max(1, Math.min(200, Number(limit) || 100));
  offset = Math.max(0, Number(offset) || 0);
  let q = String(query || "")
    .trim()
    .toLowerCase();
  let min = Number(options.min);
  let max = Number(options.max);
  let sort_low = String(options.sort || "") === "low";
  let items = item_data?.items || {};
  let rows = [];
  for (let [id, row] of Object.entries(items)) {
    if (!Array.isArray(row)) continue;
    let v = trade_ads_effective_value(row);
    if (v <= 0) continue;
    if (Number.isFinite(min) && min > 0 && v < min) continue;
    if (Number.isFinite(max) && max > 0 && v > max) continue;
    if (!trade_ads_match_item_query(row, q)) continue;
    let ui = trade_ads_row_ui_metrics(row);
    rows.push({
      id: Number(id),
      name: String(row[0] || ""),
      acronym: String(row[1] || ""),
      value: v,
      valueLine: ui.valueLine,
      rap: ui.rap,
      projected: ui.projected,
      thumbType: item_data?.bundleIds?.[String(id)] ? "Bundle" : "Asset",
    });
  }
  rows.sort((a, b) => (sort_low ? a.value - b.value : b.value - a.value));
  let total = rows.length;
  let slice = rows.slice(offset, offset + limit);
  return {
    items: slice,
    hasMore: offset + slice.length < total,
    total,
  };
}

function trade_ads_config_with_preset(config, preset) {
  if (!preset) return config;
  return {
    ...config,
    offer_slots: trade_ads_normalize_slots(preset.offer_slots),
    request_slots: trade_ads_normalize_slots(preset.request_slots),
    offer_random: preset.offer_random === true,
    request_random: preset.request_random !== false,
    request_demand_min: Math.max(0, Math.min(4, Number(preset.request_demand_min) || 0)),
    offer_robux: Math.max(0, Math.floor(Number(preset.offer_robux) || 0)),
    request_tags: Array.isArray(preset.request_tags)
      ? preset.request_tags.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 4)
      : [],
  };
}

function trade_ads_pick_rotation_preset(config) {
  let presets = trade_ads_normalize_presets(config.presets);
  let filled = presets
    .map((preset, index) => ({ preset, index }))
    .filter((row) => row.preset);
  if (!config.preset_rotation_enabled || !filled.length) return null;
  let start = Math.max(0, Math.floor(Number(config.preset_rotation_index)) || 0);
  let hit = filled.find((row) => row.index >= start) || filled[0];
  return hit;
}

// ta auto: rotation index advances after a post; re-reads config so a pause or edit made during the post is kept
async function trade_ads_advance_rotation_preset(used_index) {
  // Re-read the latest config so a pause or edit made during the post is kept; write only the index.
  let latest = await trade_ads_get_config_merged();
  let presets = trade_ads_normalize_presets(latest.presets);
  let filled = presets
    .map((preset, index) => ({ preset, index }))
    .filter((row) => row.preset);
  if (!filled.length || !Number.isFinite(Number(used_index))) return;
  let pos = filled.findIndex((row) => row.index === Number(used_index));
  let next = filled[(pos + 1 + filled.length) % filled.length]?.index || 0;
  await set_local_value(trade_ads_config_key, {
    ...latest,
    preset_rotation_index: next,
  });
}

async function trade_ads_build_post_body(
  config,
  item_data,
  owned_counts,
  inv_raw,
) {
  let offer_ids;
  let face_map = await trade_ads_face_bundle_map();
  let rules = trade_ads_random_rules(config, trade_ads_face_id_set(item_data, face_map));
  if (config.offer_random) {
    let owned_set = new Set(
      Object.keys(owned_counts || {})
        .map(Number)
        .filter((n) => Number.isFinite(n) && n > 0 && (owned_counts[n] || 0) > 0),
    );
    offer_ids = await trade_ads_pick_random_offer_ids(
      inv_raw || [],
      item_data,
      owned_set,
      rules,
    );
    if (!offer_ids.length) {
      throw new Error(
        "Random offers could not pick any items. Add accessories or turn random offers off.",
      );
    }
  } else {
    let offer_slots = (config.offer_slots || []).map((x) =>
      x != null ? Number(x) : null,
    );
    offer_ids = [];
    let used = {};
    for (let id of offer_slots) {
      if (id == null || !Number.isFinite(id) || id <= 0) continue;
      let taken = used[id] || 0;
      if ((owned_counts?.[id] || 0) <= taken) continue;
      used[id] = taken + 1;
      offer_ids.push(id);
      if (offer_ids.length >= 4) break;
    }
    if (!offer_ids.length) {
      throw new Error("Pick at least one item you own in the offering row.");
    }
  }

  let post_offer_ids = await trade_ads_resolve_legacy_trade_ad_ids(
    offer_ids,
    item_data,
    { allow_duplicates: true },
  );
  // Rolimons prices the ids actually posted (dynamic heads go out as classic face ids).
  let side_value = (ids) => trade_ads_sum_side_roli_value(ids, item_data, face_map);
  let offer_value = side_value(post_offer_ids);

  let request_item_ids;
  let request_tags;
  let post_request_ids;
  if (config.request_random) {
    if (!(offer_value > 0))
      throw new Error(
        "Rolimons has no value for the items in this offer, so random requests can't be priced. Pick valued items or turn random offers off.",
      );
    let exclude = [];
    let prev = await get_local_value(trade_ads_last_random_request_ids_key);
    if (Array.isArray(prev) && prev.length) {
      exclude = prev.map(Number).filter((n) => Number.isFinite(n) && n > 0);
      // Last time's ids are the posted ones: a dynamic head is posted by face id but picked by bundle id.
      exclude = exclude.concat(exclude.map((id) => Number(face_map?.[String(id)])).filter((n) => n > 0));
    }
    let demand_min = Number(config.request_demand_min) || 0;
    // Re-roll until the posted request fits Rolimons' limit; a repeat of last time's picks is fine as a last resort.
    for (let tries = 0; tries < 5; tries++) {
      let roll = trade_ads_pick_random_requests(offer_ids, item_data, demand_min, tries < 3 ? exclude : [], offer_value, rules);
      if (!roll.requestItemIds.length) continue;
      let ids = await trade_ads_resolve_legacy_trade_ad_ids(roll.requestItemIds, item_data, { allow_duplicates: false });
      if (!ids.length || side_value(ids) > offer_value * trade_ads_request_safe_ratio) continue;
      request_item_ids = roll.requestItemIds;
      request_tags = roll.request_tags;
      post_request_ids = ids;
      break;
    }
    if (!post_request_ids)
      throw new Error(
        "Couldn't find random requests that Rolimons allows for this offer. Lower the minimum demand, loosen your random pick rules, or offer more value.",
      );
  } else {
    let manual = (config.request_slots || [])
      .map((x) => (x != null ? x : null))
      .filter((x) => x !== null);
    let manual_ids = manual
      .filter((x) => typeof x !== "string" || !x.startsWith("tag:"))
      .map(Number)
      .filter((n) => Number.isFinite(n) && n > 0);
    let manual_tags = [];
    let seen_manual_tags = new Set();
    for (let x of manual) {
      if (typeof x !== "string" || !x.startsWith("tag:")) continue;
      let tag = x.slice(4);
      if (!tag || seen_manual_tags.has(tag)) continue;
      seen_manual_tags.add(tag);
      manual_tags.push(tag);
    }
    if (!manual_ids.length && !manual_tags.length) {
      throw new Error(
        'Choose wanted items, or turn on "Randomize requests each ad".',
      );
    }
    let clamped = trade_ads_clamp_requests(offer_ids, manual_ids, item_data);
    request_item_ids = clamped.ids;
    // Tags only come from slots the user filled (tag:any, tag:robux, …).
    // Never fall back to stale config.request_tags — that re-injected "any"
    // onto manual ads and looked like it replaced request items.
    request_tags = manual_tags;
  }

  if (!post_request_ids) {
    post_request_ids = await trade_ads_resolve_legacy_trade_ad_ids(
      request_item_ids || [],
      item_data,
      { allow_duplicates: true },
    );
    // Manual requests: say what Rolimons will say, before posting (Rolimons' rule only).
    if (config.site !== "routility" && offer_value > 0 && side_value(post_request_ids) > offer_value * trade_ads_request_limit_ratio)
      throw new Error(
        "Rolimons only allows requests worth up to 5x what you offer. Remove a requested item or offer more.",
      );
  }

  let body = {
    player_id: Number(config.runtime_user_id),
    offer_item_ids: post_offer_ids,
    request_item_ids: post_request_ids,
    request_tags: Array.isArray(request_tags) ? request_tags : [],
  };
  let robux = Math.floor(Number(config.offer_robux) || 0);
  if (robux > 0) body.offer_robux = robux;
  return body;
}

function trade_ads_sum_side_roli_value(asset_ids, item_data, face_map) {
  let s = 0;
  for (let id of asset_ids || []) {
    let row = trade_ads_post_id_row(item_data, face_map, id);
    if (row) s += trade_ads_effective_value(row);
  }
  return s;
}

// Rolimons' v2 createad takes typed items (1 = asset, 2 = bundle). Our body holds faces by classic face id.
function trade_ads_rolimons_v2_body(body, item_data, face_map) {
  let typed_items = (ids) =>
    (ids || []).map((id) => {
      let bundle = face_map?.[String(id)] || (item_data?.bundleIds?.[String(id)] ? id : null);
      return bundle ? { item_id: Number(bundle), item_type: 2 } : { item_id: Number(id), item_type: 1 };
    });
  let offer = { items: typed_items(body.offer_item_ids) };
  if (body.offer_robux > 0) offer.robux = body.offer_robux;
  return {
    player_id: body.player_id,
    offer,
    request: { items: typed_items(body.request_item_ids), tags: body.request_tags || [] },
  };
}

async function trade_ads_notify_post_success(_config, body, item_data) {
  let prefs = await trade_ads_get_config_merged();
  if (prefs.notify_on_post === false) return;
  ensure_notification_click_handler();
  if (!chrome.notifications?.create) return;

  let face_map = await trade_ads_face_bundle_map();
  let offerItemsVal = trade_ads_sum_side_roli_value(
    body?.offer_item_ids,
    item_data,
    face_map,
  );
  let requestVal = trade_ads_sum_side_roli_value(
    body?.request_item_ids,
    item_data,
    face_map,
  );
  let robux = Math.floor(Number(body?.offer_robux) || 0);
  let offerPart = format_number(offerItemsVal);
  if (robux > 0) offerPart = `${offerPart} + ${format_number(robux)} Robux`;
  let message = `Offering ${offerPart}\nRequesting ${format_number(requestVal)}`;

  let playerId = Math.floor(Number(body?.player_id));
  let nid =
    Number.isFinite(playerId) && playerId > 0
      ? `${trade_ads_notification_prefix}u${playerId}_${Date.now()}`
      : `${trade_ads_notification_prefix}_${Date.now()}`;

  let iconUrl = extension_notification_icon_url("assets/icons/logo128.png");
  await new Promise((resolve) => {
    chrome.notifications.create(
      nid,
      {
        type: "basic",
        iconUrl,
        title: "Posted a trade ad",
        message,
        contextMessage: "Tap to open on Rolimons",
        priority: 2,
      },
      () => {
        let err = chrome.runtime.lastError;
        if (err)
          console.info(
            "Nevos Trading Extension: trade ad notification failed:",
            err.message || err,
          );
        resolve();
      },
    );
  });
}

async function trade_ads_post_now(options) {
  if (trade_ads_post_is_busy())
    throw new Error("A trade ad is already being posted. Try again in a moment.");
  let started_at = Date.now();
  trade_ads_post_in_flight = started_at;
  try {
    return await trade_ads_post_now_inner(options);
  } finally {
    if (trade_ads_post_in_flight === started_at) trade_ads_post_in_flight = 0;
  }
}

async function trade_ads_post_now_inner(options) {
  let auth_res = await fetch_with_timeout(
    "https://users.roblox.com/v1/users/authenticated",
    { credentials: "include" },
  );
  if (!auth_res.ok) throw new Error("Sign in to Roblox in this browser first.");
  let me = await auth_res.json();
  if (me.id == null)
    throw new Error("Sign in to Roblox in this browser first.");

  let stored = await get_local_value(trade_ads_roli_key);
  if (!trade_ads_is_stored_verified(stored, me.id)) {
    throw new Error(
      "Rolimons is not connected yet. Finish verification in the Trade ads tab.",
    );
  }
  let session = trade_ads_session_from_stored(stored);
  if (!session) {
    throw new Error(
      "Rolimons is not connected yet. Finish verification in the Trade ads tab.",
    );
  }

  let inv = await trade_ads_fetch_inventory_collectibles(me.id);
  let owned_counts = {};
  for (let row of inv || []) {
    let id = Number(row?.assetId);
    if (!Number.isFinite(id) || id <= 0) continue;
    owned_counts[id] =
      (owned_counts[id] || 0) + Math.max(1, Number(row?.copyCount) || 1);
  }

  let stored_config = await trade_ads_get_config_merged();
  let rotation_hit =
    options?.source === "auto" ? trade_ads_pick_rotation_preset(stored_config) : null;
  let config = rotation_hit
    ? trade_ads_config_with_preset(stored_config, rotation_hit.preset)
    : stored_config;
  config.runtime_user_id = me.id;

  let item_data = await get_cached_item_data();
  if (!item_data?.items)
    throw new Error(
      "Item values are still loading. Open the extension again in a few seconds.",
    );

  let body = await trade_ads_build_post_body(config, item_data, owned_counts, inv);
  let v2_body = trade_ads_rolimons_v2_body(body, item_data, await trade_ads_face_bundle_map());

  let roli_headers = {
    accept: "application/json",
    "content-type": "application/json",
    Referer: "https://www.rolimons.com/",
  };
  if (session.cookie_header) roli_headers.cookie = session.cookie_header;
  let response;
  try {
    response = await fetch_with_timeout(
      "https://api.rolimons.com/tradeads/v2/createad",
      {
        method: "POST",
        credentials: session.credentials,
        headers: roli_headers,
        body: JSON.stringify(v2_body),
      },
      60000,
    );
  } catch (e) {
    if (e?.name === "TimeoutError") {
      let err = new Error(
        "Rolimons didn't answer in time. The ad may still have posted; check your trade ads before retrying.",
      );
      err.possibly_posted = true;
      throw err;
    }
    throw e;
  }
  let data = await response.json().catch(() => ({}));
  if (!response.ok) {
    let reason = String(data?.error || data?.message || "");
    if (Number(data?.code) === 7111 || /exceeds limit based on offered value/i.test(reason))
      reason = "Rolimons only allows requests worth up to 5x what you offer. Remove a requested item or offer more.";
    throw new Error(reason || `Post failed (${response.status})`);
  }
  if (
    config.request_random &&
    Array.isArray(body.request_item_ids) &&
    body.request_item_ids.length
  ) {
    await set_local_value(
      trade_ads_last_random_request_ids_key,
      body.request_item_ids
        .map((x) => Number(x))
        .filter((n) => Number.isFinite(n) && n > 0),
    );
  } else {
    await set_local_value(trade_ads_last_random_request_ids_key, null);
  }
  await set_local_value("trade_ads_last_auto_post_at", Date.now());
  await set_local_value(trade_ads_schedule_anchor_key, null);
  if (rotation_hit) {
    await trade_ads_advance_rotation_preset(rotation_hit.index);
  }
  await trade_ads_clear_auto_failure();
  let out = { ok: true, data, body, player_id: body.player_id };
  try {
    let recent = (await get_local_value(trade_ads_recent_posts_key)) || [];
    let face_map = await trade_ads_face_bundle_map();
    let offer_summaries = trade_ads_item_summaries(
      body.offer_item_ids,
      item_data,
      face_map,
    );
    let request_summaries = trade_ads_item_summaries(
      body.request_item_ids,
      item_data,
      face_map,
    );
    console.log("NTE recent post saving:", {
      offer_ids: body.offer_item_ids?.slice(0, 4),
      request_ids: body.request_item_ids?.slice(0, 4),
      offer_summaries: offer_summaries?.slice(0, 4),
      request_summaries: request_summaries?.slice(0, 4),
    });
    recent.unshift({
      at: Date.now(),
      player_id: body.player_id,
      offers: offer_summaries,
      requests: request_summaries,
    });
    if (recent.length > 5) recent = recent.slice(0, 5);
    await set_local_value(trade_ads_recent_posts_key, recent);
  } catch (e) {
    console.error("NTE recent post save failed:", e);
  }
  await trade_ads_notify_post_success(config, body, item_data);
  return out;
}

// The auto-post error stays visible until the next success, a settings change,
// or the feature being turned off.
async function trade_ads_clear_auto_failure() {
  await set_local_values({
    trade_ads_last_auto_error: null,
    [trade_ads_auto_fail_count_key]: 0,
    [trade_ads_auto_retry_after_key]: 0,
  });
}

async function trade_ads_auto_post_tick() {
  if (trade_ads_post_is_busy()) return;
  let cfg = await trade_ads_get_config_merged();
  if (cfg.posting_paused) return;
  let retry_after = Number(await get_local_value(trade_ads_auto_retry_after_key)) || 0;
  if (retry_after > Date.now()) return;
  let need = cfg.auto_interval_minutes * 60 * 1000;
  let now = Date.now();
  let last = await get_local_value("trade_ads_last_auto_post_at");
  let lastN = typeof last === "number" && Number.isFinite(last) ? last : null;
  if (lastN != null) {
    if (now - lastN < need) return;
  } else {
    let anc = await get_local_value(trade_ads_schedule_anchor_key);
    let ancN = typeof anc === "number" && Number.isFinite(anc) ? anc : null;
    if (ancN == null) {
      await set_local_value(trade_ads_schedule_anchor_key, now);
      return;
    }
    if (now - ancN < need) return;
  }
  try {
    await trade_ads_post_now({ source: "auto" });
  } catch (e) {
    let fails = (Number(await get_local_value(trade_ads_auto_fail_count_key)) || 0) + 1;
    let wait_ms = e?.possibly_posted
      ? need
      : trade_ads_retry_backoff_minutes[
          Math.min(fails, trade_ads_retry_backoff_minutes.length) - 1
        ] *
        60 *
        1000;
    await set_local_values({
      trade_ads_last_auto_error: String(e?.message || e),
      [trade_ads_auto_fail_count_key]: fails,
      [trade_ads_auto_retry_after_key]: Date.now() + wait_ms,
    });
  }
}

async function trade_ads_compute_next_auto_post_due_at() {
  let cfg = await trade_ads_get_config_merged();
  if (cfg.posting_paused) return null;
  let need = cfg.auto_interval_minutes * 60 * 1000;
  let retry_after =
    Number(await get_local_value(trade_ads_auto_retry_after_key)) || 0;
  let last = await get_local_value("trade_ads_last_auto_post_at");
  let lastN = typeof last === "number" && Number.isFinite(last) ? last : null;
  let anc = await get_local_value(trade_ads_schedule_anchor_key);
  let ancN = typeof anc === "number" && Number.isFinite(anc) ? anc : null;
  let due = lastN != null ? lastN + need : ancN != null ? ancN + need : Date.now() + need;
  return Math.max(due, retry_after);
}

async function trade_ads_sync_alarm() {
  let raw = await get_local_value(trade_ads_config_key);
  let cfg = trade_ads_normalize_config(raw);
  if (cfg.posting_paused) {
    await new Promise((resolve) =>
      chrome.alarms.clear(trade_ads_alarm_name, resolve),
    );
    await trade_ads_clear_auto_failure();
    return;
  }
  let last = await get_local_value("trade_ads_last_auto_post_at");
  let lastN = typeof last === "number" && Number.isFinite(last) ? last : null;
  if (lastN == null) {
    let anc = await get_local_value(trade_ads_schedule_anchor_key);
    let ancN = typeof anc === "number" && Number.isFinite(anc) ? anc : null;
    if (ancN == null) {
      await set_local_value(trade_ads_schedule_anchor_key, Date.now());
    }
  }
  await nte_ensure_alarm(trade_ads_alarm_name, {
    delayInMinutes: 1,
    periodInMinutes: 1,
  });
}

// Message handlers
// trade_ad_notifications_* messages are dispatched once, from background.js.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === "trade_ads_get_status") {
    (async () => {
      let auth_res = await fetch(
        "https://users.roblox.com/v1/users/authenticated",
        { credentials: "include" },
      );
      let me = auth_res.ok ? await auth_res.json().catch(() => ({})) : {};
      let roli = await get_local_value(trade_ads_roli_key);
      let verify_ui = (await get_local_value(trade_ads_verify_ui_key)) || {};
      let config = await trade_ads_get_config_merged();
      let verified = trade_ads_is_stored_verified(roli, me?.id);
      let item_data = await get_cached_item_data();
      let slot_item_metrics = {};
      let metric_slots = [
        ...(config.offer_slots || []),
        ...(config.request_slots || []),
      ];
      for (let preset of config.presets || []) {
        if (!preset) continue;
        metric_slots.push(
          ...(preset.offer_slots || []),
          ...(preset.request_slots || []),
        );
      }
      metric_slots.push(...(Array.isArray(config.random_blocked_ids) ? config.random_blocked_ids : []));
      for (let slot of metric_slots) {
        if (slot == null || !Number.isFinite(Number(slot))) continue;
        let aid = Number(slot);
        let row = get_rolimons_item(item_data, aid);
        if (Array.isArray(row))
          slot_item_metrics[String(aid)] = trade_ads_row_ui_metrics(row);
      }
      respond({
        roblox: me?.id != null ? { id: me.id, name: me.name || "" } : null,
        verified,
        roliStored: !!(roli?.cookieHeader || roli?.verified),
        verify_ui,
        config,
        slot_item_metrics,
        last_auto_error: await get_local_value("trade_ads_last_auto_error"),
        last_auto_post_at: await get_local_value("trade_ads_last_auto_post_at"),
        next_auto_post_due_at: await trade_ads_compute_next_auto_post_due_at(),
        recent_posts: (await get_local_value(trade_ads_recent_posts_key)) || [],
      });
    })().catch(() => respond(null)); // popup treats null as "extension unreachable" + Retry
    return true;
  }

  if (message?.type === "trade_ads_get_next_due") {
    (async () => {
      respond({
        next_auto_post_due_at: await trade_ads_compute_next_auto_post_due_at(),
      });
    })().catch((e) => respond({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (
    message?.type === "trade_ads_save_config" &&
    message.config &&
    typeof message.config === "object"
  ) {
    (async () => {
      let next = trade_ads_normalize_config(message.config);
      let prev = await trade_ads_get_config_merged();
      await set_local_value(trade_ads_config_key, next);
      // Only posting-relevant changes (or re-enabling) drop the old failure; UI-only saves keep the backoff.
      let posting_fields = (c) =>
        JSON.stringify([
          c.offer_slots,
          c.request_slots,
          c.offer_random,
          c.request_random,
          c.request_demand_min,
          c.offer_robux,
          c.posting_paused,
          c.auto_interval_minutes,
          c.request_tags,
          c.presets,
          c.preset_rotation_enabled,
        ]);
      if (posting_fields(prev) !== posting_fields(next))
        await trade_ads_clear_auto_failure();
      await trade_ads_sync_alarm();
      respond({ ok: true });
    })().catch((e) => respond({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (message?.type === "trade_ads_get_phrase") {
    (async () => {
      try {
        let auth_res = await fetch(
          "https://users.roblox.com/v1/users/authenticated",
          { credentials: "include" },
        );
        if (!auth_res.ok)
          return respond({ ok: false, error: "Sign in to Roblox first." });
        let me = await auth_res.json();
        if (me.id == null)
          return respond({ ok: false, error: "Sign in to Roblox first." });
        let phrase = await trade_ads_fetch_phrase(me.id);
        respond({ ok: true, phrase, userId: me.id });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message?.type === "trade_ads_verify_now") {
    (async () => {
      try {
        let auth_res = await fetch(
          "https://users.roblox.com/v1/users/authenticated",
          { credentials: "include" },
        );
        if (!auth_res.ok)
          return respond({ ok: false, error: "Sign in to Roblox first." });
        let me = await auth_res.json();
        if (me.id == null)
          return respond({ ok: false, error: "Sign in to Roblox first." });
        await trade_ads_verify_via_api(me.id, String(message.phrase || "").slice(0, 200));
        respond({ ok: true });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message?.type === "trade_ads_auto_verify") {
    (async () => {
      try {
        let auth_res = await fetch(
          "https://users.roblox.com/v1/users/authenticated",
          { credentials: "include" },
        );
        if (!auth_res.ok)
          return respond({ ok: false, error: "Sign in to Roblox first." });
        let me = await auth_res.json();
        if (me.id == null)
          return respond({ ok: false, error: "Sign in to Roblox first." });
        await trade_ads_auto_verify(me.id);
        respond({ ok: true });
      } catch (err) {
        respond({
          ok: false,
          error: err?.message || String(err),
          phrase: String(err?.phrase || ""),
        });
      }
    })();
    return true;
  }

  if (message?.type === "trade_ads_disconnect") {
    (async () => {
      await set_local_value(trade_ads_roli_key, null);
      respond({ ok: true });
    })().catch((e) => respond({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (message?.type === "trade_ads_inventory") {
    (async () => {
      try {
        let auth_res = await fetch(
          "https://users.roblox.com/v1/users/authenticated",
          { credentials: "include" },
        );
        if (!auth_res.ok)
          return respond({
            ok: false,
            error: "Sign in to Roblox first.",
            items: [],
          });
        let me = await auth_res.json();
        if (me.id == null)
          return respond({
            ok: false,
            error: "Sign in to Roblox first.",
            items: [],
          });
        let raw = await trade_ads_fetch_inventory_collectibles(me.id);
        let item_data = await get_cached_item_data();
        let enriched = raw.map((x) => {
          let row = get_rolimons_item(item_data, x.assetId, x.name);
          let acronym = Array.isArray(row) ? String(row[1] || "") : "";
          let v = row ? trade_ads_effective_value(row) : 0;
          let ui = trade_ads_row_ui_metrics(row);
          let copy_count = Math.max(0, Number(x.copyCount) || 0);
          let hold_count = Math.max(0, Number(x.onHoldCount) || 0);
          return {
            assetId: x.assetId,
            name: x.name || "",
            value: v,
            valueLine: ui.valueLine,
            rap: ui.rap,
            projected: ui.projected,
            acronym,
            thumbType: item_data?.bundleIds?.[String(x.assetId)]
              ? "Bundle"
              : "Asset",
            copyCount: copy_count,
            onHoldCount: hold_count,
            // Every copy on hold — the picker disables the cell.
            tradable: !(copy_count > 0 && hold_count >= copy_count),
          };
        });
        enriched.sort((a, b) => b.value - a.value);
        let seen_ids = new Set();
        let deduped = [];
        for (let x of enriched) {
          let aid = x.assetId;
          if (!Number.isFinite(aid)) continue;
          if (seen_ids.has(aid)) continue;
          seen_ids.add(aid);
          deduped.push(x);
        }
        respond({ ok: true, items: deduped, userId: me.id });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err), items: [] });
      }
    })();
    return true;
  }

  if (message?.type === "trade_ads_resolve_thumbs") {
    (async () => {
      try {
        let thumb_requests = trade_ads_normalize_thumb_requests(
          message.thumbRequests,
        );
        if (thumb_requests.length) {
          let type_by_id = {};
          for (let row of thumb_requests) {
            type_by_id[String(row.id)] = row.thumbType;
          }
          let ids = thumb_requests.map((row) => row.id);
          let urls = await trade_ads_thumb_resolve_with_cache(ids, type_by_id);
          respond({ ok: true, urls });
          return;
        }
        let ids = Array.isArray(message.assetIds) ? message.assetIds : [];
        let urls = await trade_ads_thumb_resolve_with_cache(ids);
        respond({ ok: true, urls });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err), urls: {} });
      }
    })();
    return true;
  }

  if (message?.type === "trade_ads_refetch_thumb") {
    (async () => {
      try {
        let url = await trade_ads_thumb_refetch_one(
          message.assetId,
          message.thumbKind,
        );
        respond({ ok: !!url, url: url || "" });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err), url: "" });
      }
    })();
    return true;
  }

  if (message?.type === "trade_ads_search_items") {
    (async () => {
      try {
        let item_data = await get_cached_item_data();
        if (!item_data?.items) {
          respond({
            ok: false,
            error: "Item catalog not loaded yet. Wait a moment and try again.",
            items: [],
            hasMore: false,
            total: 0,
          });
          return;
        }
        let limit = Math.min(200, Math.max(16, Number(message.limit) || 100));
        let offset = Math.max(0, Number(message.offset) || 0);
        let result = await trade_ads_search_items(
          item_data,
          message.query,
          limit,
          offset,
          {
            sort: message.sort,
            min: message.min,
            max: message.max,
          },
        );
        respond({
          ok: true,
          items: result.items,
          hasMore: result.hasMore,
          total: result.total,
        });
      } catch (err) {
        respond({
          ok: false,
          error: err?.message || String(err),
          items: [],
          hasMore: false,
          total: 0,
        });
      }
    })();
    return true;
  }

  if (message?.type === "trade_ads_post") {
    (async () => {
      try {
        let result = await trade_ads_post_now();
        respond({ ok: true, ...result });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (
    message?.type === "trade_ads_save_popup_tab" &&
    typeof message.tab === "string"
  ) {
    set_local_value(trade_ads_popup_tab_key, message.tab).then(() =>
      respond({ ok: true }),
    );
    return true;
  }

  if (message?.type === "trade_ads_get_popup_tab") {
    get_local_value(trade_ads_popup_tab_key).then((tab) =>
      respond({ tab: tab || "options" }),
    );
    return true;
  }

  return false;
});

// Alarm handlers
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === trade_ads_alarm_name) {
    await trade_ads_auto_post_tick();
    return;
  }
});

// Storage listener
chrome.storage.onChanged.addListener((changes, area_name) => {
  if (area_name !== "local") return;
  if (changes[trade_ads_config_key]) {
    trade_ads_sync_alarm();
  }
});

// Init
chrome.runtime.onInstalled.addListener(async () => {
  await trade_ads_sync_alarm();
});
chrome.runtime.onStartup?.addListener(async () => {
  await trade_ads_sync_alarm();
});
// Initial alarm sync runs from the end of background.js (Firefox loads it last).
