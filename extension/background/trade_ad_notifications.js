const trade_ad_notif_state_key = "trade_ad_notifications_state";
const trade_ad_notif_api_url = "https://nevos-extension.com/api/tradeads/recent";
const trade_ad_notif_alarm_name = "tradeAdNotifPollAlarm";
const trade_ad_notif_poll_ms = 60000;
const trade_ad_notif_min_poll_ms = 60000;
const trade_ad_notif_inventory_ttl_ms = 900000;
const trade_ad_notif_max_matches = 120;
const trade_ad_notif_max_seen = 2500;
const trade_ad_notif_load_more_batch = 60;
const trade_ad_notif_catchup_limit = 1000;
const trade_ad_notif_since_overlap_seconds = 300;
const trade_ad_notif_max_catchup_pages = 10;
const trade_ad_notif_page_gap_ms = 3200;
const trade_ad_notif_want_ids_query_max = 150;
const trade_ad_notif_feed_429_retries = 4;
const trade_ad_notif_feed_retry_min_ms = 60000;
const trade_ad_notif_feed_retry_max_ms = 300000;

let trade_ad_notif_poll_in_flight = false;
let trade_ad_notif_inventory_cache = {
  userId: null,
  owned: null,
  itemMeta: null,
  slotCount: 0,
  fetchedAt: 0,
};

function trade_ad_notif_default_state() {
  return {
    enabled: false,
    matches: [],
    seenAdIds: [],
    lastPollAt: 0,
    lastFeedFetchedAt: 0,
    lastError: "",
    viewerUserId: null,
    ownedCount: 0,
    ignoredUsers: [],
    dismissedTrades: [],
    ignoreProjecteds: false,
    hideRepeatAds: false,
    includeAddsAds: false,
    // 0 = off; otherwise traders with this many trade ads or more are hidden (100, 1000 or 10000).
    hideAdTier: 0,
    posterAdTiers: {},
    disabledWantItemIds: [],
    watchableItemCount: 0,
    feedScanOffset: 0,
    feedScanFetchedAt: 0,
    feedExhausted: false,
    // Bumped by Clear and scan resets; an in-flight poll from an older generation must not write scan results.
    scanGeneration: 0,
    feedAdCount: 0,
    feedAdsChecked: 0,
    lastScannedCreatedAt: 0,
    minOverpayAmount: TradeAdNotificationsCore.OVERPAY_DEFAULT_MIN_DIFF,
    minOverpayPercent: TradeAdNotificationsCore.OVERPAY_DEFAULT_MIN_PERCENT,
    // Browser notifications for new alerts; browserSentAdIds keeps each ad to one.
    browserNotify: false,
    browserSentAdIds: [],
    // Discord: new alerts also go to this webhook, with an optional ping. webhookSentAdIds keeps each ad
    // to one message; webhookLastError is shown in Alert Settings.
    webhookEnabled: false,
    webhookUrl: "",
    webhookPing: false,
    webhookDiscordId: "",
    webhookSentAdIds: [],
    webhookLastError: "",
  };
}

function trade_ad_notif_cap_feed_checked(state) {
  let total = Math.max(0, Number(state?.feedAdCount) || 0);
  let checked = Math.max(
    Number(state?.feedAdsChecked) || 0,
    Number(state?.feedScanOffset) || 0,
  );
  state.feedAdsChecked = total > 0 ? Math.min(total, checked) : checked;
}

function trade_ad_notif_mark_feed_checked(state, count) {
  let add = Math.max(0, Number(count) || 0);
  if (!add) return;
  state.feedAdsChecked = (Number(state.feedAdsChecked) || 0) + add;
  trade_ad_notif_cap_feed_checked(state);
}

function trade_ad_notif_sync_feed_scan_complete(state, total_count) {
  let total = Math.max(0, Number(total_count) || 0);
  if (total <= 0) return;
  if ((Number(state.feedAdsChecked) || 0) >= total) {
    state.feedScanOffset = total;
    state.feedExhausted = true;
    trade_ad_notif_cap_feed_checked(state);
  }
}

async function trade_ad_notif_get_item_data_for_scan() {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await sync_item_data_from_server();
    } catch {}
    let item_data = await get_cached_item_data(trade_ad_item_data_max_age_ms);
    if (item_data?.items && Object.keys(item_data.items).length > 0) {
      return item_data;
    }
    try {
      let fresh = await fetch_item_data();
      if (fresh?.items && Object.keys(fresh.items).length > 0) {
        return await cache_item_data(fresh);
      }
    } catch {}
    await sleep_for(500);
  }
  throw new Error(
    "Rolimons item values are not loaded yet. Wait a few seconds, then toggle alerts off and on.",
  );
}

async function trade_ad_notif_get_scan_context(force_inventory) {
  let viewer = await trade_ad_notif_get_viewer_inventory(force_inventory);
  if (!viewer.owned?.size) {
    throw new Error(
      "No tradable items found. Check that you are signed into Roblox and your inventory is visible for trading.",
    );
  }
  let item_data = await trade_ad_notif_get_item_data_for_scan();
  return {
    viewer,
    item_data,
    get_row: (id) => {
      let meta = viewer.itemMeta?.[String(id)];
      return get_rolimons_item(item_data, id, meta?.name);
    },
  };
}

function trade_ad_notif_apply_scan_results(
  state,
  total_count,
  batch,
  viewer,
  get_row,
  ignored_users,
) {
  state.watchableItemCount = viewer.owned.size;
  let { disabled, owned } = trade_ad_notif_match_owned(
    viewer.owned,
    state.disabledWantItemIds,
    viewer,
  );

  state.matches = trade_ad_notif_filter_matches_by_dismissed(
    trade_ad_notif_filter_matches_by_ignored_users(
      trade_ad_notif_rescore_matches(state, owned, get_row, viewer.userId),
      ignored_users,
    ),
    state.dismissedTrades,
  );

  let new_matches = TradeAdNotificationsCore.scan_ads_for_matches(
    batch,
    owned,
    get_row,
    viewer.userId,
    trade_ad_notif_match_options(state),
  );
  new_matches = trade_ad_notif_filter_matches_by_disabled_items(
    trade_ad_notif_filter_matches_by_dismissed(
      trade_ad_notif_filter_matches_by_ignored_users(new_matches, ignored_users),
      state.dismissedTrades,
    ),
    disabled,
  );
  if (new_matches.length) {
    state.matches = trade_ad_notif_filter_matches_by_dismissed(
      trade_ad_notif_filter_matches_by_ignored_users(
        trade_ad_notif_merge_matches(state.matches, new_matches),
        ignored_users,
      ),
      state.dismissedTrades,
    );
  }

  trade_ad_notif_mark_feed_checked(state, batch.length);
  trade_ad_notif_sync_feed_scan_complete(state, total_count);
}

// A Clear/dismiss/settings reset bumps scanGeneration while a scan awaits the
// network; a scan from an older generation must not overwrite that. Otherwise
// merge only the scan's own fields onto fresh storage, so a dismiss, ignore or
// alert toggle made during the awaits survives (and enabled is never flipped on).
// tan state blob: one object in storage; scan and want-item writes merge only the fields they own onto fresh storage
const trade_ad_notif_scan_owned_fields = [
  "lastPollAt",
  "lastError",
  "viewerUserId",
  "ownedCount",
  "watchableItemCount",
  "feedScanOffset",
  "feedExhausted",
  "feedAdCount",
  "feedAdsChecked",
  "feedScanFetchedAt",
  "feedRetryAt",
  "feedRetryCount",
];

async function trade_ad_notif_save_if_current(state) {
  let fresh = await trade_ad_notif_load_state();
  if ((Number(fresh.scanGeneration) || 0) !== (Number(state.scanGeneration) || 0))
    return fresh;
  if (!fresh.enabled) return fresh;
  for (let key of trade_ad_notif_scan_owned_fields) fresh[key] = state[key];
  fresh.lastPollAt = Math.max(Number(fresh.lastPollAt) || 0, Number(state.lastPollAt) || 0);
  fresh.matches = trade_ad_notif_filter_matches_by_dismissed(
    trade_ad_notif_filter_matches_by_ignored_users(
      state.matches,
      fresh.ignoredUsers,
    ),
    fresh.dismissedTrades,
  );
  await trade_ad_notif_save_state(fresh);
  return fresh;
}

// Feed 429 backoff: 60 s, then 120 s, 240 s, capped at 5 min.
function trade_ad_notif_feed_retry_delay_ms(retry_count) {
  return Math.min(
    trade_ad_notif_feed_retry_min_ms * 2 ** retry_count,
    trade_ad_notif_feed_retry_max_ms,
  );
}

// tan backfill: idle -> batching -> busy (429: feedRetryAt, poll_once retries with backoff) | exhausted | error; a Clear, reset or disable retires it via scanGeneration/enabled
async function trade_ad_notif_backfill_feed(state, max_batches = 30) {
  let generation = Number(state.scanGeneration) || 0;
  for (let i = 0; i < max_batches; i++) {
    if (!state.enabled || state.feedExhausted) break;
    state = await trade_ad_notif_load_more_once();
    if ((Number(state.scanGeneration) || 0) !== generation) return state;
    if (state.lastError) {
      // Keep progress and retry later with backoff (see poll_once); a due retry that fails again moves further out,
      // so the regular poll keeps running in between.
      let retry_count = Number(state.feedRetryCount) || 0;
      if (/429|rate limit|busy/i.test(String(state.lastError)))
        state.lastError = "Trade ads feed is busy. Retrying soon…";
      state.feedRetryAt =
        Date.now() + trade_ad_notif_feed_retry_delay_ms(retry_count);
      state.feedRetryCount = retry_count + 1;
      break;
    }
    state.feedRetryAt = 0;
    state.feedRetryCount = 0;
    if (i + 1 < max_batches && !state.feedExhausted) {
      await new Promise((r) => setTimeout(r, trade_ad_notif_page_gap_ms));
    }
  }
  if (state.enabled) {
    state.lastPollAt = Date.now();
    state = await trade_ad_notif_save_if_current(state);
  }
  return state;
}

async function trade_ad_notif_load_state() {
  let raw = await get_local_value(trade_ad_notif_state_key);
  if (!raw || typeof raw !== "object") return trade_ad_notif_default_state();
  let state = trade_ad_notif_normalize_thresholds_on_state({
    ...trade_ad_notif_default_state(),
    ...raw,
    matches: Array.isArray(raw.matches) ? raw.matches : [],
    seenAdIds: Array.isArray(raw.seenAdIds) ? raw.seenAdIds : [],
    lastScannedCreatedAt: Math.max(0, Number(raw.lastScannedCreatedAt) || 0),
  });
  state.ignoredUsers = trade_ad_notif_normalize_ignored_users(state.ignoredUsers);
  state.dismissedTrades = trade_ad_notif_normalize_dismissed_trades(
    state.dismissedTrades,
  );
  state.disabledWantItemIds = trade_ad_notif_normalize_disabled_want_items(
    state.disabledWantItemIds,
  );
  state.ignoreProjecteds = state.ignoreProjecteds === true;
  state.hideRepeatAds = state.hideRepeatAds === true;
  state.includeAddsAds = state.includeAddsAds === true;
  state.hideAdTier = trade_ad_notif_normalize_hide_ad_tier(state.hideAdTier);
  if (!state.posterAdTiers || typeof state.posterAdTiers !== "object") state.posterAdTiers = {};
  return state;
}

async function trade_ad_notif_save_state(state) {
  await set_local_value(trade_ad_notif_state_key, state);
}

function trade_ad_notif_normalize_thresholds(input) {
  return TradeAdNotificationsCore.normalize_thresholds({
    minOverpayAmount: input?.minOverpayAmount,
    minOverpayPercent: input?.minOverpayPercent,
  });
}

function trade_ad_notif_normalize_thresholds_on_state(state) {
  let thresholds = trade_ad_notif_normalize_thresholds(state);
  state.minOverpayAmount = thresholds.minOverpayAmount;
  state.minOverpayPercent = thresholds.minOverpayPercent;
  return state;
}

function trade_ad_notif_match_options(state) {
  return {
    ...trade_ad_notif_normalize_thresholds(state),
    ignoreProjecteds: state?.ignoreProjecteds === true,
    includeAdds: state?.includeAddsAds === true,
  };
}

// Imported ignore lists run longer than hand-typed ones.
const trade_ad_notif_max_ignored_users = 1000;

function trade_ad_notif_normalize_ignored_users(input) {
  let out = [];
  let seen = new Set();
  let list = Array.isArray(input) ? input : [];
  for (let raw of list) {
    let value = String(raw || "").trim();
    if (!value) continue;
    let key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out.slice(0, trade_ad_notif_max_ignored_users);
}

function trade_ad_notif_ignored_user_set(ignored_users) {
  return new Set(
    trade_ad_notif_normalize_ignored_users(ignored_users).map((name) =>
      name.toLowerCase(),
    ),
  );
}

function trade_ad_notif_filter_matches_by_ignored_users(matches, ignored_users) {
  let blocked = trade_ad_notif_ignored_user_set(ignored_users);
  if (!blocked.size) return Array.isArray(matches) ? matches : [];
  return (Array.isArray(matches) ? matches : []).filter((match) => {
    let username = String(match?.username || "")
      .trim()
      .toLowerCase();
    return username ? !blocked.has(username) : true;
  });
}

function trade_ad_notif_normalize_dismissed_trades(input) {
  let out = [];
  let seen = new Set();
  for (let raw of Array.isArray(input) ? input : []) {
    let ad_id =
      raw && typeof raw === "object"
        ? String(raw.adId ?? "").trim()
        : String(raw || "").trim();
    if (!ad_id || seen.has(ad_id)) continue;
    seen.add(ad_id);
    out.push({
      adId: ad_id,
      username: String(raw?.username || "").trim(),
      userId: raw?.userId ?? null,
      overpayAmount: Math.max(0, Number(raw?.overpayAmount) || 0),
      wantedName: String(
        raw?.wantedName || raw?.wantedItem?.name || "",
      ).trim(),
      dismissedAt: Number(raw?.dismissedAt) || Date.now(),
    });
  }
  return out.slice(0, 200);
}

function trade_ad_notif_dismissed_ad_set(dismissed_trades) {
  return new Set(
    trade_ad_notif_normalize_dismissed_trades(dismissed_trades).map(
      (row) => row.adId,
    ),
  );
}

function trade_ad_notif_filter_matches_by_dismissed(matches, dismissed_trades) {
  let blocked = trade_ad_notif_dismissed_ad_set(dismissed_trades);
  if (!blocked.size) return Array.isArray(matches) ? matches : [];
  return (Array.isArray(matches) ? matches : []).filter((match) => {
    let id = match?.adId != null ? String(match.adId) : "";
    return id ? !blocked.has(id) : true;
  });
}

function trade_ad_notif_snapshot_dismissed_trade(match) {
  if (!match || match.adId == null) return null;
  return {
    adId: String(match.adId),
    username: String(match.username || "").trim(),
    userId: match.userId ?? null,
    overpayAmount: Math.max(0, Number(match.overpayAmount) || 0),
    wantedName: String(match.wantedItem?.name || "").trim(),
    dismissedAt: Date.now(),
  };
}

function trade_ad_notif_normalize_disabled_want_items(input) {
  let out = [];
  let seen = new Set();
  for (let raw of Array.isArray(input) ? input : []) {
    let num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) continue;
    let key = String(num);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out.slice(0, 500);
}

function trade_ad_notif_disabled_want_set(disabled_want_items) {
  return new Set(trade_ad_notif_normalize_disabled_want_items(disabled_want_items));
}

function trade_ad_notif_owned_for_scan(owned_ids, disabled_want_items) {
  let disabled = trade_ad_notif_disabled_want_set(disabled_want_items);
  if (!disabled.size || !(owned_ids instanceof Set)) return owned_ids;
  let out = new Set();
  for (let id of owned_ids) {
    if (!disabled.has(String(id))) out.add(String(id));
  }
  return out;
}

function trade_ad_notif_with_face_keys(owned_ids, viewer) {
  // Adds the classic face ids of owned dynamic heads, so ads that reference
  // the face id (what Rolimons trade ads use) match the bundle we own.
  let out =
    owned_ids instanceof Set ? new Set(owned_ids) : new Set(owned_ids || []);
  let face_keys = viewer?.faceKeys;
  if (!face_keys) return out;
  for (let bundle_id of [...out]) {
    let face_id = face_keys[String(bundle_id)];
    if (face_id) out.add(String(face_id));
  }
  return out;
}

function trade_ad_notif_expand_disabled_with_face_keys(
  disabled_want_items,
  viewer,
) {
  // Disabling a dynamic head should also disable its classic face id, since
  // face-want ads reference that id.
  let disabled = trade_ad_notif_disabled_want_set(disabled_want_items);
  if (!disabled.size) return disabled_want_items;
  let face_keys = viewer?.faceKeys;
  if (!face_keys) return disabled_want_items;
  let out = new Set(disabled);
  for (let [bundle_id, face_id] of Object.entries(face_keys)) {
    if (disabled.has(String(bundle_id))) out.add(String(face_id));
  }
  return Array.from(out);
}

function trade_ad_notif_match_owned(owned_ids, disabled_want_items, viewer) {
  let disabled = trade_ad_notif_expand_disabled_with_face_keys(
    disabled_want_items,
    viewer,
  );
  let owned = trade_ad_notif_with_face_keys(
    trade_ad_notif_owned_for_scan(owned_ids, disabled),
    viewer,
  );
  return { disabled, owned };
}

function trade_ad_notif_filter_matches_by_disabled_items(
  matches,
  disabled_want_items,
) {
  let blocked = trade_ad_notif_disabled_want_set(disabled_want_items);
  if (!blocked.size) return Array.isArray(matches) ? matches : [];
  return (Array.isArray(matches) ? matches : []).filter((match) => {
    let wanted_id = match?.wantedItemId ?? match?.wantedItem?.id;
    if (wanted_id == null) return true;
    return !blocked.has(String(wanted_id));
  });
}

// The same trader posting the same ad again and again: show only the newest one (matches are newest first).
function trade_ad_notif_filter_repeat_ads(matches) {
  let seen = new Set();
  return (Array.isArray(matches) ? matches : []).filter((match) => {
    let who = String(match?.userId ?? match?.username ?? "").toLowerCase();
    if (!who) return true;
    let offer = (match?.offerItems || [])
      .map((item) => String(item?.id ?? ""))
      .sort()
      .join(",");
    let key = `${who}|${offer}|${Number(match?.haveRobux) || 0}|${match?.wantedItemId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const trade_ad_notif_ad_tiers = [100, 1000, 10000];
const trade_ad_notif_tier_batch = 30;
const trade_ad_notif_tier_retry_ms = 60 * 1000;
// Trader id -> when its tier was last asked for, so an id the server had no answer for waits before the next ask.
let trade_ad_notif_tier_asked_at = new Map();

function trade_ad_notif_normalize_hide_ad_tier(value) {
  let tier = Number(value);
  return trade_ad_notif_ad_tiers.includes(tier) ? tier : 0;
}

// Hides traders whose RoliBadges show the chosen number of trade ads or more. A trader with no known tier stays.
function trade_ad_notif_filter_matches_by_ad_tier(matches, state) {
  let list = Array.isArray(matches) ? matches : [];
  let min_tier = trade_ad_notif_normalize_hide_ad_tier(state?.hideAdTier);
  if (!min_tier) return list;
  let tiers = state?.posterAdTiers || {};
  return list.filter((match) => !(Number(tiers[String(match?.userId)]) >= min_tier));
}

// Puts tiers onto a state, keeping only traders still in its list, so the map stays as small as the list.
function trade_ad_notif_merge_poster_tiers(state, tiers) {
  let live = new Set((state.matches || []).map((match) => String(match?.userId ?? "")));
  let merged = { ...(state.posterAdTiers || {}), ...(tiers || {}) };
  state.posterAdTiers = Object.fromEntries(Object.entries(merged).filter(([id]) => live.has(id)));
}

// Looks up missing tiers for `state`, then writes only the tiers onto fresh storage. The lookup takes
// seconds, and nothing saved meanwhile (alerts switched off, a poll, a Clear) may be overwritten.
async function trade_ad_notif_save_new_poster_tiers(state, max_batches) {
  if (!(await trade_ad_notif_load_poster_tiers(state, max_batches).catch(() => false))) return state;
  let fresh = await trade_ad_notif_load_state();
  trade_ad_notif_merge_poster_tiers(fresh, state.posterAdTiers);
  await trade_ad_notif_save_state(fresh);
  return fresh;
}

// Fills state.posterAdTiers for shown traders that have no tier yet. Returns true when something was added.
async function trade_ad_notif_load_poster_tiers(state, max_batches = 1) {
  if (!trade_ad_notif_normalize_hide_ad_tier(state?.hideAdTier)) return false;
  if (typeof fetch_player_ad_tiers !== "function") return false;
  let shown = trade_ad_notif_filter_shown_matches(state);
  let tiers = { ...(state.posterAdTiers || {}) };
  let added = false;
  for (let batch = 0; batch < max_batches; batch++) {
    let now = Date.now();
    let ids = [];
    for (let match of shown) {
      let id = String(match?.userId ?? "");
      if (!/^\d+$/.test(id) || tiers[id] != null || ids.includes(id)) continue;
      if (now - (trade_ad_notif_tier_asked_at.get(id) || 0) < trade_ad_notif_tier_retry_ms) continue;
      ids.push(id);
      if (ids.length >= trade_ad_notif_tier_batch) break;
    }
    if (!ids.length) break;
    if (trade_ad_notif_tier_asked_at.size > 2000) trade_ad_notif_tier_asked_at.clear();
    for (let id of ids) trade_ad_notif_tier_asked_at.set(id, now);
    let res = await fetch_player_ad_tiers(ids).catch(() => null);
    let answered = 0;
    for (let id of ids) {
      let tier = res?.players?.[id];
      if (tier == null) continue;
      tiers[id] = Number(tier) || 0;
      answered += 1;
    }
    if (!answered) break;
    added = true;
  }
  if (added) trade_ad_notif_merge_poster_tiers(state, tiers);
  return added;
}

function trade_ad_notif_filter_matches(state) {
  let matches = trade_ad_notif_filter_matches_by_ad_tier(
    trade_ad_notif_filter_shown_matches(state),
    state,
  );
  return state?.hideRepeatAds === true ? trade_ad_notif_filter_repeat_ads(matches) : matches;
}

function trade_ad_notif_filter_shown_matches(state) {
  return trade_ad_notif_filter_matches_by_disabled_items(
    trade_ad_notif_filter_matches_by_dismissed(
      trade_ad_notif_filter_matches_by_ignored_users(
        state.matches,
        state.ignoredUsers,
      ),
      state.dismissedTrades,
    ),
    state.disabledWantItemIds,
  );
}

function trade_ad_notif_state_for_ui(state) {
  if (!state || typeof state !== "object") return state;
  trade_ad_notif_normalize_thresholds_on_state(state);
  return {
    ...state,
    matches: trade_ad_notif_filter_matches(state),
    webhookSentAdIds: undefined,
    browserSentAdIds: undefined,
  };
}

function trade_ad_notif_reset_scan_progress(state) {
  state.scanGeneration = (Number(state.scanGeneration) || 0) + 1;
  state.feedScanOffset = 0;
  state.feedExhausted = false;
  state.feedAdsChecked = 0;
  state.feedScanFetchedAt = 0;
  state.seenAdIds = [];
  state.matches = [];
  state.lastScannedCreatedAt = 0;
  state.lastError = "";
  state.feedRetryAt = 0;
  state.feedRetryCount = 0;
}

function trade_ad_notif_rescore_matches(state, owned_ids, get_row, viewer_user_id) {
  let owned = owned_ids instanceof Set ? owned_ids : new Set();
  return TradeAdNotificationsCore.rescore_stored_matches(
    state.matches,
    owned,
    get_row,
    viewer_user_id,
    trade_ad_notif_match_options(state),
  );
}

async function trade_ad_notif_rescan_feed_for_want_items(
  state,
  want_item_ids,
  viewer,
  get_row,
  ignored_users,
) {
  let targets = (Array.isArray(want_item_ids) ? want_item_ids : [])
    .map((id) => String(id))
    .filter((id) => id && id !== "0");
  if (!targets.length) return;

  let feed;
  try {
    feed = await trade_ad_notif_fetch_feed({
      since: 0,
      limit: 10000,
      wantIds: targets,
    });
  } catch {
    return;
  }

  let want_set = new Set(targets);
  let ads = (Array.isArray(feed.ads) ? feed.ads : []).filter((ad) => {
    let wanted_id = ad?.want?.itemIds?.[0];
    return wanted_id != null && want_set.has(String(wanted_id));
  });
  if (!ads.length) return;

  let { owned } = trade_ad_notif_match_owned(
    viewer.owned,
    state.disabledWantItemIds,
    viewer,
  );
  let found = TradeAdNotificationsCore.scan_ads_for_matches(
    ads,
    owned,
    get_row,
    viewer.userId,
    trade_ad_notif_match_options(state),
  );
  found = trade_ad_notif_filter_matches_by_dismissed(
    trade_ad_notif_filter_matches_by_ignored_users(found, ignored_users),
    state.dismissedTrades,
  );
  if (!found.length) return;

  let seen = new Set((state.seenAdIds || []).map((id) => String(id)));
  for (let ad of ads) {
    if (ad?.id != null) seen.delete(String(ad.id));
  }
  state.seenAdIds = trade_ad_notif_trim_seen(Array.from(seen));
  state.matches = trade_ad_notif_merge_matches(state.matches, found);
}

function trade_ad_notif_normalize_label(value) {
  return String(value || "")
    .replace(/\s*#\d+\s*$/g, "")
    .toLowerCase()
    .replace(/[#,()\-:'`"]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function trade_ad_notif_find_bundle_thumb_id(
  item_data,
  asset_id,
  name,
  acronym,
) {
  if (!item_data?.bundleIds || !item_data?.items) return null;
  let key = String(asset_id);
  if (item_data.bundleIds[key]) return key;

  let labels = new Set();
  for (let raw of [acronym, name]) {
    let norm = trade_ad_notif_normalize_label(raw);
    if (norm) labels.add(norm);
  }
  if (!labels.size) return null;

  for (let rid of Object.keys(item_data.bundleIds)) {
    let row = item_data.items[rid];
    if (!Array.isArray(row)) continue;
    let row_name = trade_ad_notif_normalize_label(row[0]);
    let row_acr = trade_ad_notif_normalize_label(row[1]);
    if (labels.has(row_name) || labels.has(row_acr)) return rid;
  }
  return null;
}

function trade_ad_notif_resolve_thumb_fields(
  asset_id,
  item_data,
  item_meta,
  summary,
) {
  let key = String(asset_id);
  let meta = item_meta?.[key] || {};
  let name = String(summary?.name || meta.name || "").trim();
  let acronym = String(summary?.acronym || "").trim();
  let bundle_key = trade_ad_notif_find_bundle_thumb_id(
    item_data,
    asset_id,
    name,
    acronym,
  );
  if (bundle_key) {
    return { thumbId: Number(bundle_key), thumbType: "Bundle" };
  }
  if (meta.itemType === "Bundle" || item_data?.bundleIds?.[key]) {
    return { thumbId: Number(asset_id), thumbType: "Bundle" };
  }
  return { thumbId: Number(asset_id), thumbType: "Asset" };
}

async function trade_ad_notif_get_watch_items_payload() {
  let state = await trade_ad_notif_load_state();
  let disabled = trade_ad_notif_disabled_want_set(state.disabledWantItemIds);
  let ctx = await trade_ad_notif_get_scan_context(false);
  let get_row = ctx.get_row;
  let item_data = ctx.item_data;
  let items = [];
  for (let id of ctx.viewer.owned) {
    let num = Number(id);
    if (!Number.isFinite(num) || num <= 0) continue;
    let summary = TradeAdNotificationsCore.item_summary_from_row(
      num,
      get_row(num),
    );
    let label = String(summary.acronym || summary.name || `Item ${num}`).trim();
    let thumb = trade_ad_notif_resolve_thumb_fields(
      num,
      item_data,
      ctx.viewer.itemMeta,
      summary,
    );
    items.push({
      id: num,
      name: String(summary.name || label),
      acronym: String(summary.acronym || ""),
      value: Number(summary.value) || 0,
      thumbId: thumb.thumbId,
      thumbType: thumb.thumbType,
      enabled: !disabled.has(String(num)),
    });
  }
  items.sort((a, b) => {
    if (b.value !== a.value) return b.value - a.value;
    return String(a.name).localeCompare(String(b.name));
  });
  let enabled_count = items.filter((row) => row.enabled).length;
  return {
    items,
    enabledCount: enabled_count,
    totalCount: items.length,
    disabledWantItemIds: Array.from(disabled),
  };
}

function trade_ad_notif_trim_seen(seen) {
  let list = Array.isArray(seen) ? seen.slice() : [];
  if (list.length <= trade_ad_notif_max_seen) return list;
  return list.slice(list.length - trade_ad_notif_max_seen);
}

function trade_ad_notif_merge_matches(existing, incoming) {
  let by_id = new Map();
  for (let row of Array.isArray(existing) ? existing : []) {
    if (row?.adId != null) by_id.set(String(row.adId), row);
  }
  for (let row of Array.isArray(incoming) ? incoming : []) {
    if (row?.adId == null) continue;
    let key = String(row.adId);
    let prev = by_id.get(key);
    if (!prev || Number(row.matchedAt) >= Number(prev.matchedAt)) {
      by_id.set(key, row);
    }
  }
  // Newest ad first; matchedAt alone puts old ads from a rescan on top.
  return Array.from(by_id.values())
    .sort(
      (a, b) =>
        trade_ad_notif_ad_created_at_seconds(b) -
          trade_ad_notif_ad_created_at_seconds(a) ||
        Number(b.matchedAt) - Number(a.matchedAt),
    )
    .slice(0, trade_ad_notif_max_matches);
}

function trade_ad_notif_asset_id_from_tradable_row(row) {
  let target_id = parseInt(
    row?.itemTarget?.targetId ?? row?.assetId ?? row?.id ?? 0,
    10,
  );
  return Number.isFinite(target_id) && target_id > 0 ? target_id : 0;
}

function trade_ad_notif_thumb_type_from_row(row) {
  let kind = String(
    row?.itemTarget?.itemType || row?.itemType || "Asset",
  ).trim();
  return kind === "Bundle" ? "Bundle" : "Asset";
}

async function trade_ad_notif_fetch_tradable_inventory(user_id) {
  let items = [];
  let cursor = "";
  let limit = "100";

  for (let page = 0; page < 100; page++) {
    let params = new URLSearchParams({
      sortBy: "CreationTime",
      limit,
      sortOrder: "Desc",
    });
    if (cursor) params.set("cursor", cursor);

    let url = `https://trades.roblox.com/v2/users/${user_id}/tradableitems?${params.toString()}`;
    let res = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch_with_timeout(url, { credentials: "include" }, 30000);
      } catch {
        res = null;
      }
      if (res && res.status !== 429 && res.status < 500) break;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
      }
    }

    if (!res) {
      if (items.length) {
        throw new Error(
          "Tradable inventory fetch incomplete (network). Retrying next scan.",
        );
      }
      throw new Error("Could not load your tradable inventory.");
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        "Tradable inventory is private. Allow inventory visibility in Roblox privacy settings.",
      );
    }
    if (res.status === 500 && limit === "100") {
      limit = "50";
      page -= 1;
      continue;
    }
    if (!res.ok) {
      if (items.length) {
        throw new Error(
          `Tradable inventory fetch incomplete (${res.status}). Retrying next scan.`,
        );
      }
      throw new Error(`Tradable inventory unavailable (${res.status}).`);
    }

    let data = await res.json().catch(() => null);
    if (!data) {
      if (items.length) {
        throw new Error(
          "Tradable inventory fetch incomplete (parse). Retrying next scan.",
        );
      }
      throw new Error("Tradable inventory returned invalid data.");
    }

    items = items.concat(Array.isArray(data?.items) ? data.items : []);
    cursor = data?.nextPageCursor || "";
    if (!cursor) break;
  }

  let owned = new Set();
  let item_meta = {};
  for (let row of items) {
    let asset_id = trade_ad_notif_asset_id_from_tradable_row(row);
    if (asset_id > 0) {
      let key = String(asset_id);
      owned.add(key);
      item_meta[key] = {
        itemType: trade_ad_notif_thumb_type_from_row(row),
        name: String(row.itemName || row.name || "").trim(),
      };
    }
  }
  // Trade ads reference dynamic heads by their classic face id; map owned
  // bundles to those ids so face-want ads can match. UI lists stay bundle-only.
  let face_keys = {};
  try {
    if (typeof fetch_rolimons_player_face_map === "function") {
      let map = (await fetch_rolimons_player_face_map()) || {};
      for (let [face_id, bundle] of Object.entries(map)) {
        let bundle_key = String(bundle);
        if (!owned.has(bundle_key)) continue;
        face_keys[bundle_key] = String(face_id);
        let meta = item_meta[bundle_key] || {};
        item_meta[String(face_id)] = {
          itemType: "Bundle",
          name: String(meta.name || ""),
        };
      }
    }
  } catch {}
  return {
    owned,
    itemMeta: item_meta,
    slotCount: items.length,
    faceKeys: face_keys,
  };
}

async function trade_ad_notif_get_viewer_inventory(force_refresh) {
  let auth_res = await fetch_with_timeout("https://users.roblox.com/v1/users/authenticated", {
    credentials: "include",
  });
  if (!auth_res.ok) throw new Error("Sign in to Roblox to scan trade ads.");
  let me = await auth_res.json();
  if (me?.id == null) throw new Error("Sign in to Roblox to scan trade ads.");

  let cache = trade_ad_notif_inventory_cache;
  let cache_fresh =
    !force_refresh &&
    cache.userId === me.id &&
    cache.owned instanceof Set &&
    cache.owned.size > 0 &&
    Number(cache.slotCount) > 0 &&
    Date.now() - Number(cache.fetchedAt) < trade_ad_notif_inventory_ttl_ms;
  if (cache_fresh) {
    return {
      userId: me.id,
      owned: cache.owned,
      itemMeta: cache.itemMeta || {},
      slotCount: Number(cache.slotCount) || cache.owned.size,
      faceKeys: cache.faceKeys || {},
    };
  }

  let inv = await trade_ad_notif_fetch_tradable_inventory(me.id);
  let owned = inv.owned;
  let item_meta = inv.itemMeta || {};
  let slot_count = inv.slotCount;
  let face_keys = inv.faceKeys || {};

  trade_ad_notif_inventory_cache = {
    userId: me.id,
    owned,
    itemMeta: item_meta,
    slotCount: slot_count,
    faceKeys: face_keys,
    fetchedAt: Date.now(),
  };
  return {
    userId: me.id,
    owned,
    itemMeta: item_meta,
    slotCount: slot_count,
    faceKeys: face_keys,
  };
}

function trade_ad_notif_feed_total(feed, ads) {
  let total = Number(feed?.total);
  if (Number.isFinite(total) && total >= 0) return total;
  return Array.isArray(ads) ? ads.length : 0;
}

function trade_ad_notif_ad_created_at_seconds(ad) {
  let raw = Number(ad?.createdAt) || 0;
  if (raw > 1e12) return Math.floor(raw / 1000);
  if (raw > 1e10) return Math.floor(raw / 1000);
  return Math.max(0, Math.floor(raw));
}

function trade_ad_notif_max_created_at(ads) {
  let max_created = 0;
  for (let ad of Array.isArray(ads) ? ads : []) {
    max_created = Math.max(max_created, trade_ad_notif_ad_created_at_seconds(ad));
  }
  return max_created;
}

function trade_ad_notif_want_ids_for_feed(owned_ids, disabled_want_items) {
  let disabled = trade_ad_notif_disabled_want_set(disabled_want_items);
  let out = [];
  for (let id of owned_ids instanceof Set ? owned_ids : []) {
    let key = String(id || "").trim();
    if (key && !disabled.has(key)) out.push(key);
  }
  // Huge want_ids query strings make unique URLs and trip rate limits.
  // Omit them and filter matches client-side instead.
  if (out.length > trade_ad_notif_want_ids_query_max) return [];
  return out;
}

function trade_ad_notif_sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

function trade_ad_notif_retry_after_ms(res, attempt) {
  let header = Number(res?.headers?.get?.("Retry-After"));
  if (Number.isFinite(header) && header > 0) {
    return Math.min(60000, Math.max(1000, Math.ceil(header * 1000)));
  }
  return Math.min(30000, 1200 * Math.pow(2, Math.max(0, attempt)));
}

async function trade_ad_notif_fetch_feed(options) {
  let params = new URLSearchParams();
  let limit = Math.max(1, Number(options?.limit) || trade_ad_notif_catchup_limit);
  params.set("limit", String(Math.min(10000, Math.floor(limit))));
  let offset = Math.max(0, Number(options?.offset) || 0);
  if (offset > 0) params.set("offset", String(Math.floor(offset)));
  let since = Math.max(0, Number(options?.since) || 0);
  if (since > 0) params.set("since", String(Math.floor(since)));
  let want_ids = Array.isArray(options?.wantIds) ? options.wantIds : [];
  if (want_ids.length) params.set("want_ids", want_ids.join(","));

  let url = `${trade_ad_notif_api_url}?${params.toString()}`;
  let headers =
    typeof nte_api_headers === "function"
      ? nte_api_headers()
      : {
          Accept: "application/json",
          "X-NTE-Client": "nte-x7Km2Qp9Wv4s",
          "From-Extension": "1",
        };

  let res = null;
  for (let attempt = 0; attempt <= trade_ad_notif_feed_429_retries; attempt++) {
    let controller =
      typeof AbortController === "function" ? new AbortController() : null;
    let abort_timer = 0;
    if (controller) {
      abort_timer = setTimeout(() => {
        try {
          controller.abort();
        } catch {}
      }, 12000);
    }
    try {
      res = await fetch(url, {
        headers,
        cache: "no-store",
        signal: controller?.signal,
      });
    } catch {
      res = null;
    } finally {
      if (abort_timer) clearTimeout(abort_timer);
    }
    if (res && res.status !== 429 && res.status < 500) break;
    if (attempt >= trade_ad_notif_feed_429_retries) break;
    await trade_ad_notif_sleep(trade_ad_notif_retry_after_ms(res, attempt));
  }

  if (!res) {
    throw new Error("Trade ads feed unavailable (network).");
  }
  if (!res.ok) {
    if (res.status === 429) {
      throw new Error("Trade ads feed is busy. Retrying soon…");
    }
    throw new Error(`Trade ads feed unavailable (${res.status})`);
  }
  let body = await res.json();
  if (!body || body.ok === false) {
    throw new Error(body?.error || "Trade ads feed returned an error.");
  }
  // Nginx scraper decoy is `{ok:true, source:"edge-cache", items:[]}` with no ads.
  if (
    !Array.isArray(body.ads) ||
    (typeof is_nte_api_decoy_response === "function" &&
      is_nte_api_decoy_response(body))
  ) {
    throw new Error("Trade ads feed unavailable (bad response).");
  }
  return body;
}

async function trade_ad_notif_load_more_once() {
  let state = await trade_ad_notif_load_state();
  if (!state.enabled) return state;

  let viewer;
  let get_row;
  try {
    let ctx = await trade_ad_notif_get_scan_context(false);
    viewer = ctx.viewer;
    get_row = ctx.get_row;
    state.viewerUserId = viewer.userId;
    state.ownedCount = Number(viewer.slotCount) || viewer.owned.size;
    state.lastError = "";
  } catch (err) {
    state.lastError = err?.message || String(err);
    return await trade_ad_notif_save_if_current(state);
  }

  let offset = Math.max(0, Number(state.feedScanOffset) || 0);
  let { disabled, owned: match_owned } = trade_ad_notif_match_owned(
    viewer.owned,
    state.disabledWantItemIds,
    viewer,
  );
  let want_ids = trade_ad_notif_want_ids_for_feed(match_owned, disabled);
  let feed;
  try {
    feed = await trade_ad_notif_fetch_feed({
      since: 0,
      offset,
      limit: trade_ad_notif_load_more_batch,
      wantIds: want_ids,
    });
    state.lastError = "";
  } catch (err) {
    state.lastError = err?.message || String(err);
    return await trade_ad_notif_save_if_current(state);
  }

  let batch = Array.isArray(feed.ads) ? feed.ads : [];
  let total = trade_ad_notif_feed_total(feed, batch);
  state.feedAdCount = total;
  // Track server refresh time for UI only. Do NOT reset offset on every
  // cache refresh — that rewound backfill every ~2 minutes and never finished.
  state.feedScanFetchedAt = Number(feed.fetchedAt) || Date.now();

  if (!batch.length) {
    state.feedExhausted = true;
    return await trade_ad_notif_save_if_current(state);
  }

  let ignored_users = trade_ad_notif_normalize_ignored_users(state.ignoredUsers);
  state.ignoredUsers = ignored_users;
  trade_ad_notif_apply_scan_results(
    state,
    total,
    batch,
    viewer,
    get_row,
    ignored_users,
  );

  state.feedScanOffset = offset + batch.length;
  state.feedExhausted = state.feedScanOffset >= total || feed.hasMore === false;
  trade_ad_notif_cap_feed_checked(state);

  return await trade_ad_notif_save_if_current(state);
}

const trade_ad_notif_poll_owned_fields = [
  "seenAdIds",
  "lastScannedCreatedAt",
  "lastPollAt",
  "lastError",
  "lastFeedFetchedAt",
  "feedScanFetchedAt",
  "feedAdCount",
  "feedAdsChecked",
  "feedScanOffset",
  "feedExhausted",
  "viewerUserId",
  "ownedCount",
  "watchableItemCount",
];

// The poll awaits the network for seconds; merge only its own fields onto
// fresh storage so concurrent toggles, dismisses and settings edits survive.
async function trade_ad_notif_commit_poll(
  state,
  fields = trade_ad_notif_poll_owned_fields,
) {
  let fresh = await trade_ad_notif_load_state();
  if (!fresh.enabled) return fresh;
  if ((Number(fresh.scanGeneration) || 0) !== (Number(state.scanGeneration) || 0))
    fields = fields.filter((key) => key === "lastPollAt" || key === "lastError");
  for (let key of fields) fresh[key] = state[key];
  if (fields.includes("seenAdIds")) {
    fresh.matches = trade_ad_notif_filter_matches_by_dismissed(
      trade_ad_notif_filter_matches_by_ignored_users(
        state.matches,
        fresh.ignoredUsers,
      ),
      fresh.dismissedTrades,
    );
  }
  // Tiers another path saved while this poll ran are kept; the poll only adds its own.
  trade_ad_notif_merge_poster_tiers(fresh, state.posterAdTiers);
  await trade_ad_notif_save_state(fresh);
  return fresh;
}

async function trade_ad_notif_poll_once(options) {
  let force = !!(options && options.force);
  if (trade_ad_notif_poll_in_flight) return trade_ad_notif_load_state();
  let existing = await trade_ad_notif_load_state();
  if (!existing.enabled) {
    if (existing.lastError) {
      existing.lastError = "";
      await trade_ad_notif_save_state(existing);
    }
    return existing;
  }
  // A feed 429 backfill schedules its own retry; run it here on the alarm tick.
  if (
    Number(existing.feedRetryAt) > 0 &&
    Date.now() >= Number(existing.feedRetryAt) &&
    !existing.feedExhausted
  ) {
    trade_ad_notif_poll_in_flight = true;
    try {
      return await trade_ad_notif_backfill_feed(existing);
    } finally {
      trade_ad_notif_poll_in_flight = false;
    }
  }
  if (!force) {
    let since = Date.now() - Number(existing.lastPollAt || 0);
    if (since >= 0 && since < trade_ad_notif_min_poll_ms) {
      return existing;
    }
  }
  trade_ad_notif_poll_in_flight = true;
  try {
    let state = await trade_ad_notif_load_state();
    let seen = new Set((state.seenAdIds || []).map((id) => String(id)));

    let viewer;
    let get_row;
    try {
      let ctx = await trade_ad_notif_get_scan_context(force);
      viewer = ctx.viewer;
      get_row = ctx.get_row;
      state.viewerUserId = viewer.userId;
      state.ownedCount = Number(viewer.slotCount) || viewer.owned.size;
      state.lastError = "";
    } catch (err) {
      state.lastError = err?.message || String(err);
      state.lastPollAt = Date.now();
      return await trade_ad_notif_commit_poll(state, ["lastError", "lastPollAt"]);
    }

    let ignored_users = trade_ad_notif_normalize_ignored_users(state.ignoredUsers);
    state.ignoredUsers = ignored_users;
    let { disabled, owned: match_owned } = trade_ad_notif_match_owned(
      viewer.owned,
      state.disabledWantItemIds,
      viewer,
    );
    let want_ids = trade_ad_notif_want_ids_for_feed(match_owned, disabled);
    let since_created = Math.max(
      0,
      Math.floor(Number(state.lastScannedCreatedAt) || 0) -
        trade_ad_notif_since_overlap_seconds,
    );
    let offset = 0;
    let max_created = Math.max(0, Number(state.lastScannedCreatedAt) || 0);
    let had_fresh = false;
    let scanned_any = false;

    for (let page = 0; page < trade_ad_notif_max_catchup_pages; page++) {
      let feed;
      try {
        feed = await trade_ad_notif_fetch_feed({
          since: since_created,
          offset,
          limit: trade_ad_notif_catchup_limit,
          wantIds: want_ids,
        });
        state.lastError = "";
      } catch (err) {
        state.lastError = err?.message || String(err);
        state.lastPollAt = Date.now();
        return await trade_ad_notif_commit_poll(state);
      }

      let ads = Array.isArray(feed.ads) ? feed.ads : [];
      let total = trade_ad_notif_feed_total(feed, ads);
      state.feedAdCount = total;
      state.lastFeedFetchedAt = Number(feed.fetchedAt) || Date.now();
      state.feedScanFetchedAt = Number(state.lastFeedFetchedAt);

      if (ads.length) scanned_any = true;
      max_created = Math.max(max_created, trade_ad_notif_max_created_at(ads));
      let fresh_ads = ads.filter(
        (ad) => ad?.id != null && !seen.has(String(ad.id)),
      );
      if (fresh_ads.length) {
        had_fresh = true;
        trade_ad_notif_apply_scan_results(
          state,
          total,
          fresh_ads,
          viewer,
          get_row,
          ignored_users,
        );
        for (let ad of fresh_ads) {
          if (ad?.id != null) seen.add(String(ad.id));
        }
        state.seenAdIds = trade_ad_notif_trim_seen(Array.from(seen));
      }

      if (!feed.hasMore || !ads.length) break;
      offset += ads.length;
      if (page + 1 < trade_ad_notif_max_catchup_pages) {
        await trade_ad_notif_sleep(trade_ad_notif_page_gap_ms);
      }
    }

    if (!had_fresh) {
      state.watchableItemCount = viewer.owned.size;
      let { owned: match_owned } = trade_ad_notif_match_owned(
        viewer.owned,
        state.disabledWantItemIds,
        viewer,
      );
      state.matches = trade_ad_notif_filter_matches_by_dismissed(
        trade_ad_notif_filter_matches_by_ignored_users(
          trade_ad_notif_rescore_matches(
            state,
            match_owned,
            get_row,
            viewer.userId,
          ),
          ignored_users,
        ),
        state.dismissedTrades,
      );
    }
    // Feed is newest-first. Always advance the watermark after a successful
    // scan so the next poll uses `since` instead of re-walking the whole feed.
    // (Previously required full catch-up, which never happened on large feeds.)
    if (scanned_any && max_created > Number(state.lastScannedCreatedAt || 0)) {
      state.lastScannedCreatedAt = max_created;
    }
    await trade_ad_notif_load_poster_tiers(state, 2).catch(() => {});
    state.lastPollAt = Date.now();
    let saved = await trade_ad_notif_commit_poll(state);
    await trade_ad_notif_send_browser(saved).catch(() => {});
    await trade_ad_notif_send_webhook(saved).catch(() => {});
    return saved;
  } finally {
    trade_ad_notif_poll_in_flight = false;
  }
}

// ---- Browser notifications -------------------------------------------------------------------------
const trade_ad_alert_notification_prefix = "nte_trade_ad_alert_";

function trade_ad_notif_profit_text(match) {
  return `+${trade_ad_notif_short(match.overpayAmount)} (+${Math.round(Number(match.overpayPercent) || 0)}%) for your ${trade_ad_notif_plain_text(match.wantedItem?.name || match.wantedItem?.acronym || "item", 60)}`;
}

// One notification per check: the ad itself, or the best few when several came at once.
async function trade_ad_notif_send_browser(state) {
  if (!state?.enabled || state.browserNotify !== true || !chrome.notifications?.create) return;
  let fresh = trade_ad_notif_unsent(state, state.browserSentAdIds);
  if (!fresh.length) return;
  let latest = await trade_ad_notif_load_state();
  latest.browserSentAdIds = [...new Set([...(latest.browserSentAdIds || []).map(String), ...fresh.map((m) => String(m.adId))])].slice(-trade_ad_notif_webhook_sent_max);
  await trade_ad_notif_save_state(latest);
  let best = fresh.sort((a, b) => (Number(b.overpayAmount) || 0) - (Number(a.overpayAmount) || 0));
  let [ad] = best;
  let single = best.length === 1;
  let offer = (Array.isArray(ad.offerItems) ? ad.offerItems : []).slice(0, 4).map((item) => trade_ad_notif_plain_text(item.name || item.acronym || "Item", 40));
  if (Number(ad.haveRobux) > 0) offer.push(`${trade_ad_notif_short(ad.haveRobux)} Robux`);
  let user_id = Number(ad.userId) || 0;
  let options = {
    type: "basic",
    iconUrl: extension_notification_icon_url("assets/icons/logo128.png"),
    title: single ? trade_ad_notif_profit_text(ad) : `${best.length} new trade ads for your items`,
    message: single
      ? `${trade_ad_notif_plain_text(ad.username || `User ${user_id}`, 40)} offers ${offer.join(", ") || "items"}`
      : best.slice(0, 3).map(trade_ad_notif_profit_text).join("\n"),
    contextMessage: single ? "Click to open a trade with them" : "Click to see them all",
    priority: 2,
  };
  await new Promise((resolve) => {
    chrome.notifications.create(`${trade_ad_alert_notification_prefix}${single && user_id ? `u${user_id}_` : ""}${Date.now()}`, options, () => {
      if (chrome.runtime.lastError) console.info("Nevos Trading Extension: trade ad alert failed:", chrome.runtime.lastError.message);
      resolve();
    });
  });
}

// Where a click on an alert goes: a trade with that trader, or the alerts list.
function trade_ad_alert_notification_url(notification_id) {
  let user_id = /^u(\d+)_/.exec(notification_id.slice(trade_ad_alert_notification_prefix.length))?.[1];
  return user_id ? `https://www.roblox.com/users/${user_id}/trade` : chrome.runtime.getURL("popup/popup.html#alerts");
}

chrome.notifications?.onClicked?.addListener((notification_id) => {
  if (!notification_id.startsWith(trade_ad_alert_notification_prefix)) return;
  chrome.notifications.clear(notification_id);
  chrome.tabs.create({ url: trade_ad_alert_notification_url(notification_id) });
});

// ---- Discord webhook ------------------------------------------------------------------------------
// New alerts go to the user's webhook a few at a time, each ad once. Only ads posted in the last
// trade_ad_notif_webhook_fresh_ms count: a rescan after a settings change finds older ads, and those must
// not flood the channel. Text from ads (names, items) is escaped, and only the user's own ID can be pinged.
const trade_ad_notif_webhook_fresh_ms = 20 * 60 * 1000;
const trade_ad_notif_webhook_per_message = 5;
const trade_ad_notif_webhook_messages_per_poll = 2;
const trade_ad_notif_webhook_sent_max = 3000;
const trade_ad_notif_webhook_retry_max_ms = 10000;
const trade_ad_notif_webhook_name = "Nevos Trading Extension";
const trade_ad_notif_webhook_avatar = "https://nevos-extension.com/assets/logo-thumb.png?v=2";
const trade_ad_notif_webhook_colour = 5763719;

// A posting time that can be trusted: between 2015 and a day from now, else 0.
function trade_ad_notif_created_ms(match) {
  let ms = trade_ad_notif_ad_created_at_seconds(match) * 1000;
  return ms > 1.42e12 && ms < Date.now() + 86400000 ? ms : 0;
}

function trade_ad_notif_short(n) {
  let value = Math.max(0, Number(n) || 0);
  let trim = (x, digits) => String(Number(x.toFixed(digits)));
  if (value >= 1e9) return `${trim(value / 1e9, 1)}B`;
  if (value >= 1e6) return `${trim(value / 1e6, value >= 1e8 ? 0 : 1)}M`;
  if (value >= 1e3) return `${trim(value / 1e3, value >= 1e5 ? 0 : 1)}K`;
  return String(Math.round(value));
}

// Text from Roblox or Rolimons, safe in Discord markdown: no control or direction characters, markdown and
// link brackets escaped, and @ broken so nothing reads as a mention.
function trade_ad_notif_discord_text(value, max = 120) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .slice(0, max)
    .replace(/([\\*_~`|>#\[\]()<:-])/g, "\\$1")
    .replace(/@/g, "@\u200b");
}

function trade_ad_notif_webhook_settings(state) {
  let url = normalize_inbound_trade_notification_webhook_url(state?.webhookUrl);
  if (!state?.webhookEnabled || !url) return null;
  let discord_id = normalize_inbound_trade_notification_discord_id(state.webhookDiscordId);
  return { url, ping: state.webhookPing === true && !!discord_id, discord_id };
}

// Avatars, values and ad counts of the traders in a batch; every part is optional.
async function trade_ad_notif_webhook_people(matches) {
  let ids = [...new Set(matches.map((m) => String(Number(m.userId) || "")).filter((id) => /^\d+$/.test(id)))];
  let avatars = {};
  let tiers = { players: {}, values: {} };
  await Promise.all([
    fetch_with_timeout(
      `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${ids.join(",")}&size=150x150&format=Png&isCircular=false`,
      { credentials: "omit" },
      8000,
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        for (let row of body?.data || []) {
          let url = String(row?.imageUrl || "");
          if (row?.state === "Completed" && /^https:\/\/[a-z0-9.-]+\.rbxcdn\.com\//i.test(url)) avatars[String(row.targetId)] = url;
        }
      })
      .catch(() => {}),
    typeof fetch_player_ad_tiers === "function"
      ? fetch_player_ad_tiers(ids).then((res) => (tiers = res || tiers)).catch(() => {})
      : null,
  ]);
  return { avatars, tiers };
}

// Embed titles take no links or mentions: they only lose control characters, so no escape marks show.
function trade_ad_notif_plain_text(value, max) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function trade_ad_notif_webhook_embed(match, people) {
  let user_id = Number(match.userId) || 0;
  let raw_name = match.username || `User ${user_id}`;
  let raw_wanted = match.wantedItem?.name || match.wantedItem?.acronym || "your item";
  let name = trade_ad_notif_discord_text(raw_name, 40);
  let wanted = trade_ad_notif_discord_text(raw_wanted, 80);
  let offer = (Array.isArray(match.offerItems) ? match.offerItems : [])
    .slice(0, 8)
    .map((item) => `${trade_ad_notif_discord_text(item.name || item.acronym || "Item", 60)} (${trade_ad_notif_short(item.value)})`);
  if (Number(match.haveRobux) > 0) offer.push(`R$ ${trade_ad_notif_short(match.haveRobux)}`);
  let value = Number(people.tiers?.values?.[String(user_id)]);
  let tier = Number(people.tiers?.players?.[String(user_id)]) || 0;
  let ad_count = people.tiers?.counts?.[String(user_id)];
  let ads_text =
    Number.isSafeInteger(ad_count) && ad_count > 0
      ? `${ad_count.toLocaleString("en-US")} ad${ad_count === 1 ? "" : "s"}`
      : tier > 0
        ? `${tier.toLocaleString("en-US")}+ ads`
        : "";
  let created_s = Math.floor(trade_ad_notif_created_ms(match) / 1000);
  let trader = [
    `[${name}](https://www.roblox.com/users/${user_id}/profile)`,
    Number.isFinite(value) && value > 0 ? `value ${trade_ad_notif_short(value)}` : "",
    ads_text,
    `[Rolimons](https://www.rolimons.com/player/${user_id})`,
  ].filter(Boolean);
  let lines = [
    `**+${trade_ad_notif_short(match.overpayAmount)} (+${Math.round(Number(match.overpayPercent) || 0)}%)** for your **${wanted}** (${trade_ad_notif_short(match.wantTotal)})`,
    `**They offer:** ${offer.join(", ") || "items"} = **${trade_ad_notif_short(match.haveTotal)}**`,
    `**Trader:** ${trader.join(" · ")}`,
    `[Send a trade](https://www.roblox.com/users/${user_id}/trade)${created_s ? ` · posted <t:${created_s}:R>` : ""}`,
  ];
  let embed = {
    title: `${trade_ad_notif_plain_text(raw_name, 40)} wants your ${trade_ad_notif_plain_text(raw_wanted, 80)}`.slice(0, 250),
    url: `https://www.roblox.com/users/${user_id}/trade`,
    description: lines.join("\n").slice(0, 3800),
    color: trade_ad_notif_webhook_colour,
    footer: { text: "Trade ad alert" },
  };
  if (created_s) embed.timestamp = new Date(created_s * 1000).toISOString();
  let avatar = people.avatars?.[String(user_id)];
  if (avatar) embed.thumbnail = { url: avatar };
  return embed;
}

function trade_ad_notif_webhook_payload(matches, people, settings, lead) {
  let count = matches.length;
  let text = lead || `**${count} new trade ad${count === 1 ? "" : "s"}** for your items`;
  return {
    username: trade_ad_notif_webhook_name,
    avatar_url: trade_ad_notif_webhook_avatar,
    content: settings.ping ? `<@${settings.discord_id}> ${text}` : text,
    allowed_mentions: settings.ping ? { parse: [], users: [settings.discord_id] } : { parse: [] },
    embeds: matches.map((match) => trade_ad_notif_webhook_embed(match, people)),
  };
}

function trade_ad_notif_webhook_error(status, timed_out) {
  if (timed_out) return "Discord didn't answer in time.";
  if (status === 429) return "Discord is rate limiting this webhook. Alerts will go out on the next check.";
  if (status === 401 || status === 403 || status === 404) return `Discord rejected the webhook (HTTP ${status}). Paste a new webhook link in Alert Settings.`;
  if (status) return `Discord returned HTTP ${status}.`;
  return "Couldn't reach Discord.";
}

async function trade_ad_notif_post_webhook(url, payload) {
  let timed_out = false;
  let send = () =>
    fetch_with_timeout(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }, 20000).catch((err) => {
      timed_out = err?.name === "TimeoutError";
      return null;
    });
  let res = await send();
  if (res?.status === 429) {
    let wait = typeof get_discord_retry_delay_ms === "function" ? await get_discord_retry_delay_ms(res) : 2000;
    if (wait <= trade_ad_notif_webhook_retry_max_ms) {
      await trade_ad_notif_sleep(wait);
      res = await send();
    }
  }
  if (res?.ok) return { ok: true };
  let status = res?.status || 0;
  return { ok: false, status, error: trade_ad_notif_webhook_error(status, timed_out) };
}

// Shown alerts that are new enough and not in sent_ids, oldest first.
function trade_ad_notif_unsent(state, sent_ids) {
  let sent = new Set((sent_ids || []).map(String));
  // "Now" by the feed's own clock (the server stamps it), so a computer clock that is off doesn't stop sending.
  let now = Number(state.lastFeedFetchedAt) || Date.now();
  return trade_ad_notif_filter_matches(state)
    .filter((m) => m?.adId != null && !sent.has(String(m.adId)) && trade_ad_notif_created_ms(m) > 0 && now - trade_ad_notif_created_ms(m) <= trade_ad_notif_webhook_fresh_ms)
    .sort((a, b) => trade_ad_notif_created_ms(a) - trade_ad_notif_created_ms(b));
}

// Sends what is new since the last check. Only the webhook's own fields are written back, onto a fresh
// copy of the state, so a dismiss or settings change made meanwhile is kept. A webhook Discord says is
// gone (401, 403, 404) is turned off.
async function trade_ad_notif_send_webhook(state) {
  let settings = trade_ad_notif_webhook_settings(state);
  if (!state?.enabled || !settings) return;
  let fresh = trade_ad_notif_unsent(state, state.webhookSentAdIds)
    .slice(0, trade_ad_notif_webhook_per_message * trade_ad_notif_webhook_messages_per_poll);
  if (!fresh.length) return;
  let people = await trade_ad_notif_webhook_people(fresh);
  let delivered = [];
  let failure = null;
  for (let i = 0; i < fresh.length; i += trade_ad_notif_webhook_per_message) {
    let batch = fresh.slice(i, i + trade_ad_notif_webhook_per_message);
    let res = await trade_ad_notif_post_webhook(settings.url, trade_ad_notif_webhook_payload(batch, people, settings));
    if (!res.ok) {
      failure = res;
      break;
    }
    delivered.push(...batch.map((m) => String(m.adId)));
  }
  let latest = await trade_ad_notif_load_state();
  latest.webhookSentAdIds = [...new Set([...(latest.webhookSentAdIds || []).map(String), ...delivered])].slice(-trade_ad_notif_webhook_sent_max);
  // The user may have saved a new link while this send was out: the old link's failure is not about it.
  if (normalize_inbound_trade_notification_webhook_url(latest.webhookUrl) === settings.url) {
    latest.webhookLastError = failure ? failure.error : "";
    if ([401, 403, 404].includes(failure?.status)) latest.webhookEnabled = false;
  }
  await trade_ad_notif_save_state(latest);
}

// The Test button in Alert Settings: the newest alert (or a sample) sent with the settings on screen.
async function trade_ad_notif_test_webhook(message) {
  let settings = trade_ad_notif_webhook_settings({
    webhookEnabled: true,
    webhookUrl: message?.webhookUrl,
    webhookPing: message?.webhookPing === true,
    webhookDiscordId: message?.webhookDiscordId,
  });
  if (!settings) return { ok: false, error: "Paste a Discord webhook link first (Server Settings → Integrations → Webhooks)." };
  if (message?.webhookPing === true && !settings.ping) return { ok: false, error: "Enter your Discord user ID to be pinged, or turn Ping me off." };
  let state = await trade_ad_notif_load_state();
  let match = trade_ad_notif_filter_matches(state)[0] || {
    adId: 0,
    createdAt: Math.floor(Date.now() / 1000),
    username: "Roblox",
    userId: 1,
    wantedItem: { name: "Dominus Empyreus", value: 70000000 },
    offerItems: [{ name: "Dominus Frigidus", value: 60000000 }, { name: "Valkyrie Helm", value: 12000000 }],
    haveRobux: 0,
    haveTotal: 72000000,
    wantTotal: 70000000,
    overpayAmount: 2000000,
    overpayPercent: 3,
  };
  let people = await trade_ad_notif_webhook_people([match]);
  let res = await trade_ad_notif_post_webhook(settings.url, trade_ad_notif_webhook_payload([match], people, settings, "**Test alert** from your trade ad notifications"));
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

async function trade_ad_notif_ensure_alarm() {
  try {
    if (!(await trade_ad_notif_load_state()).enabled) {
      await chrome.alarms.clear(trade_ad_notif_alarm_name);
      return;
    }
    await nte_ensure_alarm(trade_ad_notif_alarm_name, {
      delayInMinutes: 0.1,
      periodInMinutes: 1,
    });
  } catch {}
}

function trade_ad_notif_init_monitor() {
  if (globalThis.__trade_ad_notif_monitor_started) return;
  globalThis.__trade_ad_notif_monitor_started = true;
  trade_ad_notif_ensure_alarm().catch(() => {});
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name !== trade_ad_notif_alarm_name) return;
    trade_ad_notif_poll_once().catch(() => {});
  });
  setTimeout(() => {
    trade_ad_notif_poll_once().catch(() => {});
  }, 4000);
}

function trade_ad_notif_handle_message(message, respond) {
  if (message?.type === "trade_ad_notifications_get_state") {
    (async () => {
      let state = await trade_ad_notif_load_state();
      state.ignoredUsers = trade_ad_notif_normalize_ignored_users(
        state.ignoredUsers,
      );
      state.disabledWantItemIds = trade_ad_notif_normalize_disabled_want_items(
        state.disabledWantItemIds,
      );
      // New traders get their ad tier here.
      state = await trade_ad_notif_save_new_poster_tiers(state, 1);
      respond({ ok: true, state: trade_ad_notif_state_for_ui(state) });
    })().catch((err) => {
      respond({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }

  if (message?.type === "trade_ad_notifications_poll_now") {
    (async () => {
      try {
        let state = await trade_ad_notif_poll_once({
          force: message.force === true,
        });
        respond({
          ok: true,
          state: trade_ad_notif_state_for_ui(state),
        });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message?.type === "trade_ad_notifications_clear") {
    (async () => {
      let prev = await trade_ad_notif_load_state();
      let state = trade_ad_notif_default_state();
      state.enabled = prev.enabled === true;
      state.scanGeneration = (Number(prev.scanGeneration) || 0) + 1;
      state.minOverpayAmount = prev.minOverpayAmount;
      state.minOverpayPercent = prev.minOverpayPercent;
      state.ignoredUsers = trade_ad_notif_normalize_ignored_users(
        prev.ignoredUsers,
      );
      state.dismissedTrades = trade_ad_notif_normalize_dismissed_trades(
        prev.dismissedTrades,
      );
      state.ignoreProjecteds = prev.ignoreProjecteds === true;
      state.hideRepeatAds = prev.hideRepeatAds === true;
      state.includeAddsAds = prev.includeAddsAds === true;
      state.hideAdTier = trade_ad_notif_normalize_hide_ad_tier(prev.hideAdTier);
      state.disabledWantItemIds = trade_ad_notif_normalize_disabled_want_items(
        prev.disabledWantItemIds,
      );
      // Clearing the list keeps the notification settings, and what was already sent stays sent.
      for (let key of ["browserNotify", "browserSentAdIds", "webhookEnabled", "webhookUrl", "webhookPing", "webhookDiscordId", "webhookSentAdIds"]) state[key] = prev[key];
      await trade_ad_notif_save_state(state);
      respond({ ok: true, state: trade_ad_notif_state_for_ui(state) });
    })();
    return true;
  }

  if (message?.type === "trade_ad_notifications_set_enabled") {
    (async () => {
      let prev = await trade_ad_notif_load_state();
      let next_enabled = message.enabled === true;
      let next = {
        ...prev,
        enabled: next_enabled,
      };
      if (!next_enabled) {
        next.lastError = "";
      } else {
        trade_ad_notif_reset_scan_progress(next);
      }
      if (next_enabled) {
        next.lastPollAt = Date.now();
      }
      await trade_ad_notif_save_state(next);
      if (next_enabled) {
        trade_ad_notif_ensure_alarm().catch(() => {});
        let state = await trade_ad_notif_backfill_feed(next);
        respond({ ok: true, state: trade_ad_notif_state_for_ui(state) });
        return;
      }
      try {
        await chrome.alarms.clear(trade_ad_notif_alarm_name);
      } catch {}
      respond({ ok: true, state: trade_ad_notif_state_for_ui(next) });
    })().catch((err) => {
      respond({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }

  if (message?.type === "trade_ad_notifications_set_thresholds") {
    (async () => {
      let prev = await trade_ad_notif_load_state();
      let thresholds = trade_ad_notif_normalize_thresholds(message);
      let next = {
        ...prev,
        minOverpayAmount: thresholds.minOverpayAmount,
        minOverpayPercent: thresholds.minOverpayPercent,
      };
      trade_ad_notif_reset_scan_progress(next);
      if (next.enabled) next.lastPollAt = Date.now();
      await trade_ad_notif_save_state(next);
      if (next.enabled) {
        let state = await trade_ad_notif_backfill_feed(next);
        respond({ ok: true, state: trade_ad_notif_state_for_ui(state) });
        return;
      }
      respond({ ok: true, state: trade_ad_notif_state_for_ui(next) });
    })().catch((err) => {
      respond({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }

  if (message?.type === "trade_ad_notifications_load_more") {
    (async () => {
      try {
        let state = await trade_ad_notif_load_more_once();
        respond({ ok: true, state: trade_ad_notif_state_for_ui(state) });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message?.type === "trade_ad_notifications_set_ignored_users") {
    (async () => {
      let prev = await trade_ad_notif_load_state();
      let ignored_users = trade_ad_notif_normalize_ignored_users(
        message.ignoredUsers,
      );
      let next = {
        ...prev,
        ignoredUsers: ignored_users,
        matches: trade_ad_notif_filter_matches_by_ignored_users(
          prev.matches,
          ignored_users,
        ),
      };
      await trade_ad_notif_save_state(next);
      respond({ ok: true, state: trade_ad_notif_state_for_ui(next) });
    })().catch((err) => {
      respond({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }

  if (message?.type === "trade_ad_notifications_dismiss_ad") {
    (async () => {
      let prev = await trade_ad_notif_load_state();
      let ad_id = String(message.adId ?? "").trim();
      if (!ad_id) {
        respond({ ok: false, error: "Missing ad id." });
        return;
      }
      let match =
        (Array.isArray(prev.matches) ? prev.matches : []).find(
          (row) => String(row?.adId) === ad_id,
        ) || null;
      let snapshot =
        trade_ad_notif_snapshot_dismissed_trade(
          message.match && typeof message.match === "object"
            ? { ...message.match, adId: ad_id }
            : match || { adId: ad_id },
        ) || { adId: ad_id, dismissedAt: Date.now() };
      let dismissed = trade_ad_notif_normalize_dismissed_trades([
        snapshot,
        ...(Array.isArray(prev.dismissedTrades) ? prev.dismissedTrades : []),
      ]);
      let next = {
        ...prev,
        dismissedTrades: dismissed,
        matches: trade_ad_notif_filter_matches_by_dismissed(
          prev.matches,
          dismissed,
        ),
      };
      await trade_ad_notif_save_state(next);
      respond({ ok: true, state: trade_ad_notif_state_for_ui(next) });
    })().catch((err) => {
      respond({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }

  if (message?.type === "trade_ad_notifications_restore_dismissed_ad") {
    (async () => {
      let prev = await trade_ad_notif_load_state();
      let ad_id = String(message.adId ?? "").trim();
      let dismissed = trade_ad_notif_normalize_dismissed_trades(
        prev.dismissedTrades,
      ).filter((row) => row.adId !== ad_id);
      let next = { ...prev, dismissedTrades: dismissed };
      await trade_ad_notif_save_state(next);
      respond({ ok: true, state: trade_ad_notif_state_for_ui(next) });
    })().catch((err) => {
      respond({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }

  if (message?.type === "trade_ad_notifications_clear_dismissed") {
    (async () => {
      let prev = await trade_ad_notif_load_state();
      let next = { ...prev, dismissedTrades: [] };
      await trade_ad_notif_save_state(next);
      respond({ ok: true, state: trade_ad_notif_state_for_ui(next) });
    })().catch((err) => {
      respond({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }

  if (message?.type === "trade_ad_notifications_test_webhook") {
    trade_ad_notif_test_webhook(message)
      .then(respond, (err) => respond({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "trade_ad_notifications_set_settings") {
    (async () => {
      let prev = await trade_ad_notif_load_state();
      let thresholds = trade_ad_notif_normalize_thresholds(message);
      let ignored_users = trade_ad_notif_normalize_ignored_users(
        message.ignoredUsers,
      );
      let dismissed = trade_ad_notif_normalize_dismissed_trades(
        message.dismissedTrades != null
          ? message.dismissedTrades
          : prev.dismissedTrades,
      );
      let ignore_projecteds = message.ignoreProjecteds === true;
      let next = {
        ...prev,
        minOverpayAmount: thresholds.minOverpayAmount,
        minOverpayPercent: thresholds.minOverpayPercent,
        ignoredUsers: ignored_users,
        dismissedTrades: dismissed,
        ignoreProjecteds: ignore_projecteds,
        hideRepeatAds: message.hideRepeatAds != null ? message.hideRepeatAds === true : prev.hideRepeatAds === true,
        includeAddsAds: message.includeAddsAds != null ? message.includeAddsAds === true : prev.includeAddsAds === true,
        hideAdTier: trade_ad_notif_normalize_hide_ad_tier(
          message.hideAdTier != null ? message.hideAdTier : prev.hideAdTier,
        ),
      };
      next.browserNotify = message.browserNotify != null ? message.browserNotify === true : prev.browserNotify === true;
      // Turned on: start from now, like the webhook below.
      if (next.browserNotify && !prev.browserNotify)
        next.browserSentAdIds = trade_ad_notif_filter_matches(prev).map((m) => String(m.adId)).slice(-trade_ad_notif_webhook_sent_max);
      // Discord: a link that isn't a Discord webhook turns it off; a ping needs a valid user ID.
      let webhook_url = normalize_inbound_trade_notification_webhook_url(message.webhookUrl != null ? message.webhookUrl : prev.webhookUrl);
      let discord_id = normalize_inbound_trade_notification_discord_id(message.webhookDiscordId != null ? message.webhookDiscordId : prev.webhookDiscordId);
      next.webhookUrl = webhook_url;
      next.webhookDiscordId = discord_id;
      next.webhookEnabled = (message.webhookEnabled != null ? message.webhookEnabled === true : prev.webhookEnabled === true) && !!webhook_url;
      next.webhookPing = (message.webhookPing != null ? message.webhookPing === true : prev.webhookPing === true) && !!discord_id;
      // Turned on, or pointed somewhere new: start from now. Ads already in the list are not sent.
      if (next.webhookEnabled && (!prev.webhookEnabled || prev.webhookUrl !== webhook_url)) {
        next.webhookSentAdIds = trade_ad_notif_filter_matches(prev).map((m) => String(m.adId)).slice(-trade_ad_notif_webhook_sent_max);
        next.webhookLastError = "";
      }
      // Each of these changes which ads match, so the feed is scanned again.
      let thresholds_changed =
        prev.minOverpayAmount !== next.minOverpayAmount ||
        prev.minOverpayPercent !== next.minOverpayPercent ||
        prev.ignoreProjecteds !== next.ignoreProjecteds ||
        prev.includeAddsAds !== next.includeAddsAds;
      if (thresholds_changed) {
        trade_ad_notif_reset_scan_progress(next);
        if (next.enabled) next.lastPollAt = Date.now();
      } else {
        next.matches = trade_ad_notif_filter_matches_by_dismissed(
          trade_ad_notif_filter_matches_by_ignored_users(
            prev.matches,
            ignored_users,
          ),
          dismissed,
        );
      }
      await trade_ad_notif_save_state(next);
      if (thresholds_changed && next.enabled) {
        let state = await trade_ad_notif_backfill_feed(next);
        respond({ ok: true, state: trade_ad_notif_state_for_ui(state) });
        return;
      }
      // After the save: the lookup is slow and must not hold a stale copy of the state.
      let saved = await trade_ad_notif_save_new_poster_tiers(next, 2);
      respond({ ok: true, state: trade_ad_notif_state_for_ui(saved) });
    })().catch((err) => {
      respond({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }

  if (message?.type === "trade_ad_notifications_get_watch_items") {
    (async () => {
      try {
        let payload = await trade_ad_notif_get_watch_items_payload();
        respond({ ok: true, ...payload });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message?.type === "trade_ad_notifications_set_disabled_want_items") {
    (async () => {
      let prev = await trade_ad_notif_load_state();
      let start_gen = Number(prev.scanGeneration) || 0;
      let prev_disabled = trade_ad_notif_normalize_disabled_want_items(
        prev.disabledWantItemIds,
      );
      let next_disabled = trade_ad_notif_normalize_disabled_want_items(
        message.disabledWantItemIds,
      );
      let prev_set = new Set(prev_disabled);
      let next_set = new Set(next_disabled);
      let re_enabled = prev_disabled.filter((id) => !next_set.has(id));
      let ignored_users = trade_ad_notif_normalize_ignored_users(prev.ignoredUsers);

      let next = {
        ...prev,
        ignoredUsers: ignored_users,
        disabledWantItemIds: next_disabled,
        // Makes an in-flight poll skip its commit instead of overwriting the rescan.
        scanGeneration: (Number(prev.scanGeneration) || 0) + 1,
      };

      let rescanned = false;
      let rescan_failed = false;
      if (re_enabled.length && next.enabled === true) {
        rescanned = true;
        try {
          let ctx = await trade_ad_notif_get_scan_context(false);
          next.watchableItemCount = ctx.viewer.owned.size;
          await trade_ad_notif_rescan_feed_for_want_items(
            next,
            re_enabled,
            ctx.viewer,
            ctx.get_row,
            ignored_users,
          );
          let { owned: match_owned } = trade_ad_notif_match_owned(
            ctx.viewer.owned,
            next.disabledWantItemIds,
            ctx.viewer,
          );
          next.matches = trade_ad_notif_filter_matches_by_dismissed(
            trade_ad_notif_filter_matches_by_ignored_users(
              trade_ad_notif_rescore_matches(
                next,
                match_owned,
                ctx.get_row,
                ctx.viewer.userId,
              ),
              ignored_users,
            ),
            next.dismissedTrades,
          );
          next.lastError = "";
        } catch (err) {
          rescan_failed = true;
          next.lastError = err?.message || String(err);
        }
      }

      // Merge onto fresh storage so dismisses, ignores and toggles made during
      // the awaits above survive; only the fields this handler computed are written.
      let fresh = await trade_ad_notif_load_state();
      let is_current_gen = (Number(fresh.scanGeneration) || 0) === start_gen;
      fresh.disabledWantItemIds = next.disabledWantItemIds;
      fresh.scanGeneration = (Number(fresh.scanGeneration) || 0) + 1;
      if (rescanned && is_current_gen) {
        if (rescan_failed) {
          fresh.lastError = next.lastError;
        } else {
          fresh.watchableItemCount = next.watchableItemCount;
          fresh.seenAdIds = next.seenAdIds;
          fresh.lastError = next.lastError;
          fresh.matches = trade_ad_notif_filter_matches_by_dismissed(
            trade_ad_notif_filter_matches_by_ignored_users(
              next.matches,
              fresh.ignoredUsers,
            ),
            fresh.dismissedTrades,
          );
        }
      }
      await trade_ad_notif_save_state(fresh);
      respond({ ok: true, state: trade_ad_notif_state_for_ui(fresh) });
    })().catch((err) => {
      respond({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }

  return false;
}

