if (
  "undefined" === typeof globalThis.chrome &&
  "undefined" !== typeof globalThis.browser
) {
  globalThis.chrome = globalThis.browser;
}

// Roblox request marking and problem-report diagnostics. Firefox loads this from the manifest.
if (typeof importScripts === "function") importScripts("../shared/browser_compat.js");

// Problem reports: every context's errors and failed requests end up here, in session
// storage so a worker restart keeps them and a browser restart forgets them.
const nte_diag_key = "nte_diag_v1";
const nte_diag_limits = { errors: 50, requests: 30 };
let nte_diag_save_timer = 0;
function nte_diag_keep(list, entry) {
  let items = nte_diag[list];
  items.push(entry);
  if (items.length > nte_diag_limits[list]) items.splice(0, items.length - nte_diag_limits[list]);
  clearTimeout(nte_diag_save_timer);
  nte_diag_save_timer = setTimeout(() => {
    let saved = { errors: nte_diag.errors, requests: nte_diag.requests };
    chrome.storage.session?.set({ [nte_diag_key]: saved })?.catch?.(() => {});
  }, 1000);
}
nte_diag.sink = nte_diag_keep;
let nte_diag_ready = Promise.resolve(chrome.storage.session?.get(nte_diag_key))
  .then((saved) => {
    let old = saved?.[nte_diag_key];
    for (let list of ["errors", "requests"]) {
      if (Array.isArray(old?.[list]))
        nte_diag[list] = [...old[list], ...nte_diag[list]].slice(-nte_diag_limits[list]);
    }
  })
  .catch(() => {});

// One hung socket must not block the shared trade queue or leave poll flags set.
function fetch_with_timeout(url, init = {}, ms = 20000) {
  if (init?.signal || typeof AbortSignal?.timeout !== "function")
    return fetch(url, init);
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
}

// Some mobile browsers (Quetta, Orion and other Chromium forks) never show the toolbar popup.
// On phones and tablets the toolbar button opens the settings page in a tab instead.
// Firefox for Android and the Safari build show the popup fine, so they keep it.
(() => {
  let ua = navigator.userAgent || "";
  if (!/android|iphone|ipad|ipod|mobile/i.test(ua) || /firefox\//i.test(ua)) return;
  if (location.protocol === "safari-web-extension:") return;
  if (!chrome.action?.setPopup || !chrome.action?.onClicked) return;
  try {
    Promise.resolve(chrome.action.setPopup({ popup: "" })).catch(() => {});
    chrome.action.onClicked.addListener(() => {
      Promise.resolve(chrome.runtime.openOptionsPage?.()).catch(() => {});
    });
  } catch {}
})();

// Re-creating an alarm on every worker wake pushes its next fire time back.
async function nte_ensure_alarm(name, info) {
  try {
    let existing = await chrome.alarms.get(name);
    if (existing && existing.periodInMinutes === info.periodInMinutes) return;
    await chrome.alarms.create(name, info);
  } catch {}
}

const nte_api_client_token = "nte-x7Km2Qp9Wv4s";
function nte_api_headers(extra) {
  let headers = {
    Accept: "application/json",
    "X-NTE-Client": nte_api_client_token,
    "From-Extension": "1",
  };
  if (extra && typeof extra === "object") {
    for (let key of Object.keys(extra)) headers[key] = extra[key];
  }
  return headers;
}

function is_nte_api_decoy_response(body) {
  return !!(
    body &&
    typeof body === "object" &&
    String(body.source || "").trim() === "edge-cache"
  );
}

if (typeof importScripts === "function") {
  importScripts("../shared/build_variant.js");
  importScripts("../shared/rolimons_item_details.js");
  importScripts("../shared/nte_sales_core.js");
  importScripts("trade_notification_card.js");
  importScripts("trade_ads.js");
  importScripts("wrapped.js");
  if (typeof nte_is_lite !== "function" || !nte_is_lite()) {
    importScripts("../shared/trade_ad_notifications_core.js");
    importScripts("trade_ad_notifications.js");
    importScripts("inbound_trade_webhook_preview.js");
    importScripts("mass_send.js");
    importScripts("problem_report.js");
    importScripts("routility_ads.js");
    importScripts("trader_reviews.js");
  }
}

const option_groups = nte_filter_option_groups(
  JSON.parse(
    '["Values",{"name":"Values on Trading Window","enabledByDefault":true,"path":"values-on-trading-window"},{"name":"Values on Trade Lists","enabledByDefault":true,"path":"values-on-trade-lists"},{"name":"Partner Value on Trade Lists","enabledByDefault":true,"path":"partner-value-on-trade-lists"},{"name":"Values on Catalog Pages","enabledByDefault":true,"path":"values-on-catalog-pages"},{"name":"Values on User Pages","enabledByDefault":true,"path":"values-on-user-pages"},{"name":"Show Routility USD Values","enabledByDefault":false,"path":"show-usd-values"},{"name":"USD on Rolimons Pages","enabledByDefault":true,"path":"rolimons-usd-values"},"Trading",{"name":"Trade Win/Loss Stats","enabledByDefault":true,"path":"trade-win-loss-stats"},{"name":"Show Win/Loss Percentages","enabledByDefault":true,"path":"show-win-loss-percentages"},{"name":"Fast Trade Loading","enabledByDefault":true,"path":"fast-trade-loading"},{"name":"Colorblind Mode","enabledByDefault":false,"path":"colorblind-profit-mode"},{"name":"Trade Window Search","enabledByDefault":true,"path":"trade-window-search"},{"name":"Duplicate Trade Warning","enabledByDefault":true,"path":"duplicate-trade-warning"},{"name":"Miss Send Warning","enabledByDefault":true,"path":"miss-send-warning"},{"name":"Show Quick Decline Button","enabledByDefault":true,"path":"show-quick-decline-button"},{"name":"Show Trade Lock Button","enabledByDefault":false,"path":"show-trade-lock-button"},{"name":"Relative Trade Times","enabledByDefault":true,"path":"relative-trade-times"},{"name":"Analyze Trade","enabledByDefault":true,"path":"analyze-trade"},{"name":"Counter Trade Choices","enabledByDefault":true,"path":"counter-trade-choices"},{"name":"Quick Proof","enabledByDefault":true,"path":"quick-proof"},{"name":"Reseller Trade Button","enabledByDefault":true,"path":"reseller-trade-button"},"Trade Notifications",{"name":"Inbound Trade Notifications","enabledByDefault":false,"path":"inbound-trade-notifications"},{"name":"Declined Trade Notifications","enabledByDefault":false,"path":"declined-trade-notifications"},{"name":"Completed Trade Notifications","enabledByDefault":false,"path":"completed-trade-notifications"},"Item Flags",{"name":"Flag Rare Items","enabledByDefault":true,"path":"flag-rare-items"},{"name":"Flag Projected Items","enabledByDefault":true,"path":"flag-projected-items"},{"name":"Show Demand Score","enabledByDefault":false,"path":"show-demand-score"},"Links",{"name":"Add Item Profile Links","enabledByDefault":true,"path":"add-item-profile-links"},{"name":"Add Item Ownership Buttons","enabledByDefault":true,"path":"add-uaid-links"},{"name":"Add User Profile Links","enabledByDefault":true,"path":"add-user-profile-links"},"Other",{"name":"Post-Tax Trade Values","enabledByDefault":true,"path":"post-tax-trade-values"},{"name":"Mobile Trade Items Button","enabledByDefault":true,"path":"mobile-trade-items-button"},{"name":"Disable Win/Loss Stats RAP","enabledByDefault":false,"path":"disable-win-loss-stats-rap"},{"name":"Quick Item Search","enabledByDefault":true,"path":"quick-item-search"},{"name":"Quick User Search","enabledByDefault":true,"path":"quick-user-search"},{"name":"Trader Reviews","enabledByDefault":true,"path":"trader-reviews"},{"name":"Fix Rolimons Pages","enabledByDefault":true,"path":"fix-rolimons-pages"},{"name":"Exact Trade Ad Counts","enabledByDefault":true,"path":"exact-trade-ad-counts"}]',
  ),
);
const legacy_show_usd_values_option_name = "Show USD Values";
const show_routility_usd_values_option_name = "Show Routility USD Values";
const colorblind_mode_option_name = "Colorblind Mode";
const legacy_colorblind_mode_option_name = "Colorblind Profit Mode";
const post_tax_trade_values_option_name = "Post-Tax Trade Values";
const legacy_post_tax_trade_value_option_name = "Post-Tax Trade Value";
const add_item_ownership_buttons_option_name = "Add Item Ownership Buttons";
const legacy_add_item_ownership_uaid_links_option_name =
  "Add Item Ownership History (UAID) Links";
const ownership_link_provider_key = "ownership_link_provider";
const ownership_link_provider_default = "rolimons";
const trade_value_source_key = "trade_value_source";
const trade_value_source_default = "rolimons";
const values_to_use_key = "values_to_use";
const values_to_use_default = "rolimons";
const counter_trade_choices_option_name = "Counter Trade Choices";
const legacy_counter_trade_prompt_option_name = "Counter Trade Prompt";
const counter_trade_choice_mode_key = "counter_trade_choice_mode";
const counter_trade_choice_mode_default = "prompt";
const colorblind_mode_profile_key = "colorblind_mode_profile";
const colorblind_mode_profile_default = "deuteranopia";
const colorblind_mode_profiles = [
  "deuteranopia",
  "protanopia",
  "tritanopia",
  "achromatopsia",
];

function normalize_ownership_link_provider(value) {
  return String(value || "").toLowerCase() === "routility"
    ? "routility"
    : "rolimons";
}

function normalize_trade_value_source(value) {
  let mode = String(value || "")
    .trim()
    .toLowerCase();
  if (mode === "routility" || mode === "both") return mode;
  return "rolimons";
}

function normalize_values_to_use(value) {
  let mode = String(value || "").toLowerCase();
  // "both": Rolimons drives every calculation; the trade window also shows Routility values.
  return mode === "routility" || mode === "both" ? mode : "rolimons";
}

function normalize_counter_trade_choice_mode(value) {
  return String(value || "").toLowerCase() === "buttons" ? "buttons" : "prompt";
}

const trade_cache_alarm_name = "cachingSystem";
const trade_notification_prefix = "nru_trade_notification_";
const cached_trades_key = "cachedTrades";
const item_data_key = "data";
const item_data_time_key = "lastRequestForData";
const item_data_attempt_key = "lastItemDataAttempt";
const item_data_server_fails_key = "itemDataServerFails";
const item_data_max_age_ms = 60000;
const item_data_server_fail_fallback = 5;
const item_data_url = RolimonsItemDetails.ROLIMONS_ITEM_DETAILS_URL;
const server_item_data_url = "https://nevos-extension.com/api/rolimons/items";
const trade_ad_item_data_max_age_ms = 180000;
const routility_data_key = "routilityData";
const routility_data_time_key = "lastRoutilityRequest";
const routility_data_url = "https://routility.io/api/public/items";
const extension_update_state_key = "nte_extension_update_state";
const nte_roblox_tab_url_query_patterns = [
  "https://www.roblox.com/*",
  "https://roblox.com/*",
];
const inbound_trade_notification_min_gain_key =
  "inbound_trade_notification_min_gain_percent";
const inbound_trade_notification_min_gain_default = 0;
// Upgrade alerts: trades asking for 2+ of your items for one of theirs can alert below the minimum gain.
const inbound_trade_notification_upgrade_enabled_key =
  "inbound_trade_notification_upgrade_enabled";
const inbound_trade_notification_upgrade_min_key =
  "inbound_trade_notification_upgrade_min_percent";
const inbound_trade_notification_upgrade_min_default = -5;
const inbound_trade_notification_webhook_enabled_key =
  "inbound_trade_notification_webhook_enabled";
const inbound_trade_notification_webhook_url_key =
  "inbound_trade_notification_webhook_url";
const inbound_trade_notification_webhook_ping_enabled_key =
  "inbound_trade_notification_webhook_ping_enabled";
const inbound_trade_notification_webhook_discord_id_key =
  "inbound_trade_notification_webhook_discord_id";
const duplicate_trade_warning_hours_key = "duplicate_trade_warning_hours";
const duplicate_trade_warning_hours_default = 24;
const trade_cache_ttl_ms = 5 * 24 * 60 * 60 * 1000;
const trade_cache_max_entries = 2000;
const trade_rap_fresh_ms = 30 * 60 * 1000;
const trade_notification_sent_key = "nte_trade_notification_sent_ids";
const trade_notification_sent_ttl_ms = 7 * 24 * 60 * 60 * 1000;
const trade_notification_sent_max_entries = 1000;

let notification_click_handler_registered = false;
let trade_notification_sent_memory = null;
let trade_notification_pending_keys = new Set();

function normalize_colorblind_mode_profile(value) {
  let normalized = String(value || "")
    .trim()
    .toLowerCase();
  return colorblind_mode_profiles.includes(normalized)
    ? normalized
    : colorblind_mode_profile_default;
}

function extension_notification_icon_url(icon_url) {
  if (!icon_url) return chrome.runtime.getURL("assets/icons/logo128.png");
  if (/^(https?:\/\/|data:image\/)/i.test(icon_url)) return icon_url;
  return chrome.runtime.getURL(String(icon_url).replace(/^\//, ""));
}

const TRADE_API_RATE_LIMIT_BUFFER = 10;
const TRADE_API_RATE_LIMIT_RESET_PAD_MS = 1000;
const TRADE_API_RATE_LIMIT_DEFAULT_PAUSE_MS = 60000;
const TRADE_API_RATE_LIMIT_RESUME_KEY = "tradeApiRateLimitResumeAt";
let trade_api_rate_limit_resume_at = 0;
let trade_api_rate_limit_queue = Promise.resolve();

function trade_api_delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function get_shared_trade_api_resume_at() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([TRADE_API_RATE_LIMIT_RESUME_KEY], (result) => {
        let value = Number(result?.[TRADE_API_RATE_LIMIT_RESUME_KEY]) || 0;
        resolve(Number.isFinite(value) ? value : 0);
      });
    } catch {
      resolve(0);
    }
  });
}

function set_shared_trade_api_resume_at(value) {
  try {
    chrome.storage.local.set(
      { [TRADE_API_RATE_LIMIT_RESUME_KEY]: value },
      () => {},
    );
  } catch {}
}

const TRADE_API_WINDOW_MS = 60000;
const TRADE_API_WINDOW_LIMIT = 40;
const TRADE_API_TIMES_KEY = "tradeApiRequestTimes";
let trade_api_request_times = [];

function prune_trade_api_times(now) {
  let cutoff = now - TRADE_API_WINDOW_MS;
  while (
    trade_api_request_times.length &&
    trade_api_request_times[0] < cutoff
  ) {
    trade_api_request_times.shift();
  }
}

function get_shared_trade_api_times() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([TRADE_API_TIMES_KEY], (result) => {
        let value = result?.[TRADE_API_TIMES_KEY];
        resolve(Array.isArray(value) ? value.filter(Number.isFinite) : []);
      });
    } catch {
      resolve([]);
    }
  });
}

function set_shared_trade_api_times(times) {
  try {
    chrome.storage.local.set({ [TRADE_API_TIMES_KEY]: times }, () => {});
  } catch {}
}

function parse_trade_api_header_number(response, name) {
  let value = response?.headers?.get?.(name);
  if (value === null || value === undefined || value === "") return null;
  let parsed = Number.parseFloat(String(value).split(",")[0].trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function get_trade_api_reset_delay_ms(response) {
  let reset = parse_trade_api_header_number(response, "x-ratelimit-reset");
  if (reset === null)
    reset = parse_trade_api_header_number(response, "retry-after");
  if (reset === null) return TRADE_API_RATE_LIMIT_DEFAULT_PAUSE_MS;
  if (reset > 1000000000)
    return (
      Math.max(0, reset * 1000 - Date.now()) + TRADE_API_RATE_LIMIT_RESET_PAD_MS
    );
  return Math.max(0, reset * 1000) + TRADE_API_RATE_LIMIT_RESET_PAD_MS;
}

function update_trade_api_rate_limit(response) {
  let pause = response?.status === 429;
  let remaining = parse_trade_api_header_number(
    response,
    "x-ratelimit-remaining",
  );
  if (remaining !== null && remaining <= TRADE_API_RATE_LIMIT_BUFFER)
    pause = true;
  if (!pause) return;

  trade_api_rate_limit_resume_at = Math.max(
    trade_api_rate_limit_resume_at,
    Date.now() + get_trade_api_reset_delay_ms(response),
  );
  set_shared_trade_api_resume_at(trade_api_rate_limit_resume_at);
}

async function fetch_trade_api(url, init) {
  let run = trade_api_rate_limit_queue.then(async () => {
    trade_api_rate_limit_resume_at = Math.max(
      trade_api_rate_limit_resume_at,
      await get_shared_trade_api_resume_at(),
    );
    let wait_ms = trade_api_rate_limit_resume_at - Date.now();
    if (wait_ms > 0) await trade_api_delay(wait_ms);

    let shared = await get_shared_trade_api_times();
    let now = Date.now();
    let merged = trade_api_request_times.concat(shared);
    let seen = new Set();
    trade_api_request_times = merged
      .filter((t) => !seen.has(t) && seen.add(t))
      .sort((a, b) => a - b);
    prune_trade_api_times(now);
    if (trade_api_request_times.length >= TRADE_API_WINDOW_LIMIT) {
      let oldest = trade_api_request_times[0];
      let window_wait =
        oldest + TRADE_API_WINDOW_MS + TRADE_API_RATE_LIMIT_RESET_PAD_MS - now;
      if (window_wait > 0) await trade_api_delay(window_wait);
      prune_trade_api_times(Date.now());
    }

    trade_api_request_times.push(Date.now());
    prune_trade_api_times(Date.now());
    set_shared_trade_api_times(
      trade_api_request_times.slice(-TRADE_API_WINDOW_LIMIT * 2),
    );

    let response = await fetch_with_timeout(url, init);
    update_trade_api_rate_limit(response);
    return response;
  });
  trade_api_rate_limit_queue = run.catch(() => {});
  return run;
}

const NTE_INVENTORY_RATE_LIMIT_FALLBACK_MS = 15000;
const NTE_INVENTORY_RATE_LIMIT_MAX_WAIT_MS = 120000;
const NTE_INVENTORY_RATE_LIMIT_ATTEMPTS = 8;

function nte_inventory_load_status(source, text, extra) {
  try {
    chrome.runtime.sendMessage(
      {
        type: "nte_inventory_load_status",
        source: source || "",
        text: String(text || ""),
        ...(extra && typeof extra === "object" ? extra : {}),
      },
      () => {
        void chrome.runtime.lastError;
      },
    );
  } catch {}
}

function nte_inventory_rate_limit_wait_ms(response) {
  let ms = get_trade_api_reset_delay_ms(response);
  if (!Number.isFinite(ms) || ms <= 0) ms = NTE_INVENTORY_RATE_LIMIT_FALLBACK_MS;
  return Math.min(
    Math.max(ms, 1000),
    NTE_INVENTORY_RATE_LIMIT_MAX_WAIT_MS,
  );
}

async function nte_fetch_inventory_with_retries(url, init, options = {}) {
  let source = String(options.source || "inventory");
  let silent = options.silent === true;
  let max_attempts = Math.max(
    1,
    Number(options.maxAttempts) || NTE_INVENTORY_RATE_LIMIT_ATTEMPTS,
  );
  let res = null;
  for (let attempt = 0; attempt < max_attempts; attempt++) {
    try {
      res = await fetch_with_timeout(url, init);
    } catch {
      res = null;
    }
    if (!res) {
      if (attempt >= max_attempts - 1) return null;
      if (!silent) nte_inventory_load_status(source, "Network error. Retrying…");
      await trade_api_delay(400 * (attempt + 1));
      continue;
    }
    let retryable = res.status === 429 || (res.status >= 500 && res.status < 600);
    if (!retryable) return res;
    if (attempt >= max_attempts - 1) return res;
    let wait_ms =
      res.status === 429
        ? nte_inventory_rate_limit_wait_ms(res)
        : Math.min(1500 * (attempt + 1), 20000);
    let until = Date.now() + wait_ms;
    while (Date.now() < until) {
      let left = Math.max(1, Math.ceil((until - Date.now()) / 1000));
      let text =
        res.status === 429
          ? `Rate limited (429). Retrying in ${left}s…`
          : `Server error (${res.status}). Retrying in ${left}s…`;
      // Silent callers (a mass send run) still show the wait in their own status line.
      options.on_wait?.(text);
      if (!silent) {
        nte_inventory_load_status(source, text, {
          status: res.status,
          retryAfterMs: Math.max(0, until - Date.now()),
        });
      }
      await trade_api_delay(Math.min(1000, Math.max(0, until - Date.now())));
    }
    options.on_wait?.("");
    if (!silent) nte_inventory_load_status(source, "Loading your items…");
  }
  return res;
}

async function fetch_trade_api_priority(url, init) {
  let response = await fetch_with_timeout(url, init);
  update_trade_api_rate_limit(response);
  return response;
}

function get_local_value(key) {
  return new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => {
      if (chrome.runtime.lastError) console.info(chrome.runtime.lastError);
      resolve(result[key]);
    });
  });
}

function get_local_values(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, (result) => {
      if (chrome.runtime.lastError) console.info(chrome.runtime.lastError);
      resolve(result || {});
    });
  });
}

// Resolves true on success, false when storage rejected the write.
let last_local_set_error = "";

function set_local_value(key, value) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [key]: value }, () => {
      if (chrome.runtime.lastError) {
        last_local_set_error = String(chrome.runtime.lastError.message || "");
        console.info(chrome.runtime.lastError);
        return resolve(false);
      }
      resolve(true);
    });
  });
}

function set_local_values(values) {
  return new Promise((resolve) => {
    chrome.storage.local.set(values, () => {
      if (chrome.runtime.lastError) {
        console.info(chrome.runtime.lastError);
        return resolve(false);
      }
      resolve(true);
    });
  });
}

function parse_trade_cache_time(value) {
  if (value === undefined || value === null || value === "") return 0;
  let numeric =
    typeof value === "number" ||
    (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim()));
  let time = numeric ? Number(value) : new Date(value).getTime();
  if (numeric && time > 0 && time < 10000000000) time *= 1000;
  return Number.isFinite(time) ? time : 0;
}

function get_trade_cache_expire_at(trade) {
  if (!trade || typeof trade !== "object") return 0;
  let actual_expire_at = parse_trade_cache_time(
    trade.expiration || trade.expires || trade.expiresAt,
  );
  let stored_expire_at = parse_trade_cache_time(trade.__nte_expires_at);
  if (actual_expire_at && stored_expire_at)
    return Math.min(actual_expire_at, stored_expire_at);
  if (actual_expire_at) return actual_expire_at;
  if (stored_expire_at) return stored_expire_at;

  let created_at = parse_trade_cache_time(trade.created || trade.createdAt);
  if (created_at) return created_at + trade_cache_ttl_ms;

  let cached_at = parse_trade_cache_time(trade.__nte_cached_at);
  if (cached_at) return cached_at + trade_cache_ttl_ms;

  return 0;
}

function normalize_cached_trade_value(
  trade,
  now = Date.now(),
  previous_trade = null,
) {
  if (!trade || typeof trade !== "object") return null;

  let cached_at =
    parse_trade_cache_time(previous_trade?.__nte_cached_at) ||
    parse_trade_cache_time(trade.__nte_cached_at) ||
    now;

  let normalized_trade = {
    ...trade,
    __nte_cached_at: cached_at,
  };

  normalized_trade.__nte_expires_at =
    get_trade_cache_expire_at(normalized_trade) ||
    cached_at + trade_cache_ttl_ms;

  return normalized_trade;
}

function prune_cached_trades(cached_trades, now = Date.now()) {
  let next_cached_trades = {};
  let dirty = false;

  for (let [trade_id, trade] of Object.entries(cached_trades || {})) {
    let normalized_trade = normalize_cached_trade_value(trade, now, trade);
    if (!normalized_trade) {
      dirty = true;
      continue;
    }

    if ((Number(normalized_trade.__nte_expires_at) || 0) <= now) {
      dirty = true;
      continue;
    }

    let normalized_trade_id = String(trade_id);
    next_cached_trades[normalized_trade_id] = normalized_trade;
    if (normalized_trade_id !== trade_id) dirty = true;
    if (trade?.__nte_cached_at !== normalized_trade.__nte_cached_at)
      dirty = true;
    if (trade?.__nte_expires_at !== normalized_trade.__nte_expires_at)
      dirty = true;
  }

  return { cached_trades: next_cached_trades, dirty };
}

async function get_pruned_cached_trades() {
  let cached_trades = (await get_local_value(cached_trades_key)) || {};
  let result = prune_cached_trades(cached_trades);
  if (result.dirty)
    await set_local_value(cached_trades_key, result.cached_trades);
  return result.cached_trades;
}

// Finished trades go first; still-pending ones are what decline detection needs.
function is_finished_cached_trade(trade) {
  return (
    trade?.tradeType === "completed" ||
    trade?.tradeType === "inactive" ||
    ["Completed", "Declined", "Expired", "Countered", "Inactive"].includes(
      trade?.status,
    )
  );
}

function get_oldest_cached_trade_ids(cached_trades, count) {
  return Object.entries(cached_trades)
    .map(([id, trade]) => [
      id,
      parse_trade_cache_time(trade?.__nte_cached_at),
      is_finished_cached_trade(trade) ? 0 : 1,
    ])
    .sort((a, b) => a[2] - b[2] || a[1] - b[1])
    .slice(0, count)
    .map(([id]) => id);
}

async function save_cached_trades(cached_trades) {
  let pruned_cached_trades = prune_cached_trades(cached_trades).cached_trades;
  let saved = await set_local_value(cached_trades_key, pruned_cached_trades);
  if (!saved && /quota/i.test(last_local_set_error)) {
    // Drop the oldest half and retry once.
    let trimmed = { ...pruned_cached_trades };
    let drop_count = Math.ceil(Object.keys(trimmed).length / 2);
    for (let id of get_oldest_cached_trade_ids(trimmed, drop_count))
      delete trimmed[id];
    pruned_cached_trades = trimmed;
    await set_local_value(cached_trades_key, pruned_cached_trades);
  }
  return pruned_cached_trades;
}

function cache_trade_detail(cached_trades, trade_id, trade, now = Date.now()) {
  let normalized_trade_id = String(trade_id || "").trim();
  if (!normalized_trade_id || !trade || typeof trade !== "object") return false;

  if (
    !(normalized_trade_id in cached_trades) &&
    Object.keys(cached_trades).length >= trade_cache_max_entries
  ) {
    // Evict the oldest finished entry so new trades keep caching instead of refetching every poll.
    let [oldest_id] = get_oldest_cached_trade_ids(cached_trades, 1);
    if (oldest_id === undefined) return false;
    delete cached_trades[oldest_id];
  }

  let previous_trade = cached_trades[normalized_trade_id];
  let merged_trade =
    previous_trade && typeof previous_trade === "object"
      ? { ...previous_trade, ...trade }
      : trade;
  cached_trades[normalized_trade_id] = normalize_cached_trade_value(
    merged_trade,
    now,
    previous_trade,
  );
  return true;
}

function compare_extension_versions(a, b) {
  let a_parts = String(a || "").split(".");
  let b_parts = String(b || "").split(".");
  let part_count = Math.max(a_parts.length, b_parts.length);

  for (let i = 0; i < part_count; i++) {
    let a_part = String(a_parts[i] ?? "");
    let b_part = String(b_parts[i] ?? "");
    let a_num = Number.parseInt(a_part, 10);
    let b_num = Number.parseInt(b_part, 10);
    let a_has_num = Number.isFinite(a_num);
    let b_has_num = Number.isFinite(b_num);

    if (a_has_num && b_has_num) {
      if (a_num !== b_num) return a_num - b_num;
      continue;
    }

    let cmp = a_part.localeCompare(b_part, undefined, {
      numeric: true,
      sensitivity: "base",
    });
    if (cmp !== 0) return cmp;
  }

  return 0;
}

function normalize_extension_update_state(raw) {
  if (!raw || typeof raw !== "object") return null;
  let version = String(raw.version || "").trim();
  if (!version) return null;
  let detected_at = Number(raw.detected_at) || 0;
  return { version, detected_at };
}

function clear_extension_update_state_bg() {
  return new Promise((resolve) => {
    chrome.storage.local.remove([extension_update_state_key], () => {
      if (chrome.runtime.lastError) console.info(chrome.runtime.lastError);
      resolve();
    });
  });
}

async function remember_extension_update(version) {
  let next_version = String(version || "").trim();
  if (!next_version) return;
  await set_local_value(extension_update_state_key, {
    version: next_version,
    detected_at: Date.now(),
  });
}

async function clear_stale_extension_update_state() {
  let current_version = String(chrome.runtime.getManifest()?.version || "");
  let stored = normalize_extension_update_state(
    (await get_local_values([extension_update_state_key]))[
      extension_update_state_key
    ],
  );
  if (!stored) return;
  if (
    !current_version ||
    compare_extension_versions(stored.version, current_version) <= 0
  ) {
    await clear_extension_update_state_bg();
  }
}

function format_number(value) {
  return Number(value || 0).toLocaleString();
}

function normalize_inbound_trade_notification_min_gain(value) {
  let parsed = Number(value);
  if (!Number.isFinite(parsed))
    parsed = inbound_trade_notification_min_gain_default;
  parsed = Math.max(0, parsed);
  return Math.round(parsed * 100) / 100;
}

function normalize_inbound_trade_notification_upgrade_min(value) {
  let parsed = value == null || value === "" ? NaN : Number(value);
  if (!Number.isFinite(parsed))
    parsed = inbound_trade_notification_upgrade_min_default;
  return Math.round(Math.max(-100, Math.min(1000, parsed)) * 100) / 100;
}

function normalize_inbound_trade_notification_webhook_url(value) {
  let raw = String(value || "").trim();
  if (!raw) return "";
  try {
    let parsed = new URL(raw);
    let host = String(parsed.hostname || "").toLowerCase();
    let valid_host =
      host === "discord.com" ||
      host === "www.discord.com";
    if (!valid_host) return "";
    if (parsed.protocol !== "https:") return "";
    if (!String(parsed.pathname || "").startsWith("/api/webhooks/")) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function normalize_inbound_trade_notification_discord_id(value) {
  let normalized = String(value || "")
    .trim()
    .replace(/[<@!>\s]/g, "");
  return /^\d{5,30}$/.test(normalized) ? normalized : "";
}

async function parse_json_response_safe(response, label) {
  let text;
  try {
    text = await response.text();
  } catch {
    return null;
  }

  if (!response.ok) return null;

  let body = String(text || "").trim();
  if (!body) return null;

  let content_type = response.headers.get("content-type") || "";
  if (!/json|javascript/i.test(content_type) && body.startsWith("<")) {
    console.warn(
      `Nevos Trading Extension: ${label} returned HTML instead of JSON.`,
    );
    return null;
  }

  try {
    return JSON.parse(body);
  } catch {
    console.warn(`Nevos Trading Extension: ${label} returned invalid JSON.`);
    return null;
  }
}

async function fetch_item_data() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      let response = await fetch_with_timeout(item_data_url, {
        headers: { "From-Extension": true },
        cache: "no-store",
      });
      if (response.status !== 200) continue;
      let parsed = await parse_json_response_safe(response, "Rolimons item data");
      if (!parsed) continue;
      let data =
        RolimonsItemDetails.normalize_rolimons_item_details_payload(parsed);
      if (has_item_data(data)) return data;
    } catch {}
    if (attempt < 2) await sleep_for(750 * (attempt + 1));
  }
  return null;
}

let item_data_retry_promise = null;
const ITEM_DATA_RETRY_MIN_MS = 1000;
const ITEM_DATA_RETRY_MAX_MS = 30000;
const UI_ITEM_DATA_MAX_WAIT_MS = 20000;
let trade_row_decline_csrf = "";
let trade_row_decline_csrf_promise = null;

function sleep_for(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function has_item_data(data) {
  return !!(data?.items && Object.keys(data.items).length);
}

function item_data_has_bundle_ids(data) {
  return !!(data?.bundleIds && Object.keys(data.bundleIds).length);
}

function coerce_item_data(data) {
  if (!data || typeof data !== "object") return null;
  if (
    typeof RolimonsItemDetails !== "undefined" &&
    RolimonsItemDetails.normalize_rolimons_item_details_payload
  ) {
    let normalized =
      RolimonsItemDetails.normalize_rolimons_item_details_payload(data);
    if (has_item_data(normalized)) return normalized;
  }
  if (!has_item_data(data)) return null;
  return {
    success: data.success !== false,
    items: data.items,
    bundleIds:
      data.bundleIds && typeof data.bundleIds === "object"
        ? data.bundleIds
        : {},
  };
}

async function cache_item_data(data) {
  let normalized = coerce_item_data(data);
  if (!has_item_data(normalized)) return null;
  await set_local_values({
    [item_data_key]: normalized,
    [item_data_time_key]: Date.now(),
    [item_data_attempt_key]: Date.now(),
    [item_data_server_fails_key]: 0,
  });
  return normalized;
}

function retry_item_data_until_success() {
  if (item_data_retry_promise) return item_data_retry_promise;
  item_data_retry_promise = (async () => {
    try {
      let backoff_ms = ITEM_DATA_RETRY_MIN_MS;
      for (;;) {
        if (typeof nte_is_lite !== "function" || !nte_is_lite()) {
          let server_data = await sync_item_data_from_server();
          if (has_item_data(server_data)) {
            await set_local_value(item_data_server_fails_key, 0);
            return server_data;
          }
        }
        let data = null;
        try {
          data = await fetch_item_data();
        } catch {}
        if (has_item_data(data)) {
          return await cache_item_data(data);
        }
        await sleep_for(backoff_ms);
        backoff_ms = Math.min(backoff_ms * 2, ITEM_DATA_RETRY_MAX_MS);
      }
    } finally {
      item_data_retry_promise = null;
    }
  })();
  return item_data_retry_promise;
}

async function fetch_routility_data() {
  if (typeof nte_is_lite === "function" && nte_is_lite()) return null;
  let response;
  try {
    response = await fetch_with_timeout(routility_data_url, {
      headers: { "From-Extension": true },
    });
  } catch {
    return null;
  }
  if (response.status !== 200) return null;
  let parsed = await parse_json_response_safe(response, "Routility item data");
  if (!parsed) return null;
  let list = Array.isArray(parsed.items) ? parsed.items : [];
  let items = {};
  for (let item of list) {
    if (item && item.id !== undefined && item.id !== null)
      items[String(item.id)] = item;
  }
  return { items };
}

async function sync_item_data_from_server() {
  if (typeof nte_is_lite === "function" && nte_is_lite()) return null;
  try {
    let response = await fetch_with_timeout(server_item_data_url, {
      headers: nte_api_headers(),
      cache: "no-store",
    });
    if (!response.ok) return null;
    let body = await parse_json_response_safe(response, "Server Rolimons items");
    if (!body?.ok || is_nte_api_decoy_response(body)) return null;

    let server_at = Number(body.fetchedAt) || 0;
    let payload = coerce_item_data(body);
    if (!has_item_data(payload)) return null;
    // Flattened item lists without bundleIds break catalog/bundle links
    // (e.g. Tattletale → /catalog/{bundleId} 404). Prefer Rolimons v3 then.
    if (!item_data_has_bundle_ids(payload)) return null;

    let { [item_data_time_key]: local_at } = await get_local_values([
      item_data_time_key,
    ]);
    if (server_at > 0 && server_at < Number(local_at || 0)) return null;

    await set_local_values({
      [item_data_key]: payload,
      [item_data_time_key]: server_at > 0 ? server_at : Date.now(),
      [item_data_attempt_key]: Date.now(),
      [item_data_server_fails_key]: 0,
    });
    return payload;
  } catch {
    return null;
  }
}

let item_data_refresh_promise = null;

async function get_cached_item_data(max_age_ms = item_data_max_age_ms) {
  if (item_data_refresh_promise) return item_data_refresh_promise;

  let stored = await get_local_values([
    item_data_key,
    item_data_time_key,
    item_data_attempt_key,
    item_data_server_fails_key,
  ]);
  let data = coerce_item_data(stored[item_data_key]);
  let last_attempt =
    Number(stored[item_data_attempt_key] || stored[item_data_time_key] || 0) ||
    0;
  let has_good = has_item_data(data) && item_data_has_bundle_ids(data);
  if (has_good && last_attempt && Date.now() - last_attempt < max_age_ms) {
    return data;
  }

  if (item_data_refresh_promise) return item_data_refresh_promise;

  item_data_refresh_promise = (async () => {
    await set_local_value(item_data_attempt_key, Date.now());
    let fresh_data = null;
    let is_lite = typeof nte_is_lite === "function" && nte_is_lite();
    if (!is_lite) {
      fresh_data = await sync_item_data_from_server();
    }
    if (has_item_data(fresh_data) && item_data_has_bundle_ids(fresh_data)) {
      return fresh_data;
    }

    let fails = (Number(stored[item_data_server_fails_key]) || 0) + 1;
    await set_local_value(item_data_server_fails_key, fails);

    if (is_lite || fails >= item_data_server_fail_fallback || !has_good) {
      try {
        fresh_data = await fetch_item_data();
      } catch {}
      if (fresh_data && !item_data_has_bundle_ids(fresh_data)) {
        try {
          let roli = await fetch_item_data();
          if (has_item_data(roli) && item_data_has_bundle_ids(roli))
            fresh_data = roli;
        } catch {}
      }
      if (has_item_data(fresh_data)) {
        return cache_item_data(fresh_data);
      }
    }

    if (has_good) return data;
    start_item_data_retry();
    return data || null;
  })().finally(() => {
    item_data_refresh_promise = null;
  });

  return item_data_refresh_promise;
}

async function get_trade_ad_notification_item_data() {
  if (typeof nte_is_lite !== "function" || !nte_is_lite()) {
    await sync_item_data_from_server();
  }
  return get_cached_item_data(trade_ad_item_data_max_age_ms);
}

async function get_ui_item_data(max_age_ms = item_data_max_age_ms) {
  let data = await get_cached_item_data(max_age_ms);
  if (has_item_data(data)) return data;
  // The retry keeps running in the background; the UI gets null instead of waiting forever.
  let timeout_promise = new Promise((resolve) =>
    setTimeout(() => resolve(data || null), UI_ITEM_DATA_MAX_WAIT_MS),
  );
  return Promise.race([retry_item_data_until_success(), timeout_promise]);
}

async function trade_row_get_csrf(force_refresh = false) {
  if (trade_row_decline_csrf && !force_refresh) return trade_row_decline_csrf;
  if (trade_row_decline_csrf_promise && !force_refresh)
    return trade_row_decline_csrf_promise;
  trade_row_decline_csrf_promise = fetch_with_timeout("https://auth.roblox.com/v2/logout", {
    method: "POST",
    credentials: "include",
  })
    .then((resp) => {
      trade_row_decline_csrf = resp.headers.get("x-csrf-token") || "";
      return trade_row_decline_csrf;
    })
    .catch(() => "")
    .finally(() => {
      trade_row_decline_csrf_promise = null;
    });
  return trade_row_decline_csrf_promise;
}

async function trade_row_decline_trade(trade_id) {
  let numeric_trade_id = parseInt(trade_id, 10);
  if (!(numeric_trade_id > 0)) {
    return { ok: false, status: 0, error: "Invalid trade." };
  }

  try {
    let csrf = await trade_row_get_csrf();
    if (!csrf) {
      return { ok: false, status: 0, error: "Could not get Roblox token." };
    }

    let do_decline = (token) =>
      fetch_trade_api_priority(
        `https://trades.roblox.com/v1/trades/${numeric_trade_id}/decline`,
        {
          method: "POST",
          credentials: "include",
          headers: { "x-csrf-token": token },
        },
      );

    let resp = await do_decline(csrf);
    if (resp.status === 403) {
      let next_csrf = resp.headers.get("x-csrf-token");
      if (next_csrf) {
        trade_row_decline_csrf = next_csrf;
        resp = await do_decline(next_csrf);
      }
    }
    if (resp.status === 429) {
      resp = await do_decline(trade_row_decline_csrf || csrf);
    }

    if (!resp.ok) {
      let body = await resp.text().catch(() => "");
      return {
        ok: false,
        status: resp.status,
        error: body?.slice(0, 160) || `Trade decline failed (${resp.status}).`,
      };
    }

    let cached_trades = await get_pruned_cached_trades();
    delete cached_trades[numeric_trade_id];
    delete cached_trades[String(numeric_trade_id)];
    await save_cached_trades(cached_trades);
    await mark_self_declined_trade(numeric_trade_id);
    return { ok: true, status: resp.status };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || String(err) };
  }
}

function start_item_data_retry() {
  retry_item_data_until_success().catch(() => {});
}

function normalize_rolimons_item_name(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[#,()\-:'`"]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function get_rolimons_item(item_data, asset_id, item_name) {
  let item =
    item_data?.items?.[String(asset_id)] ||
    item_data?.items?.[asset_id] ||
    null;
  if (item) return item;

  let normalized_name = normalize_rolimons_item_name(item_name);
  if (!normalized_name || !item_data?.items) return null;

  if (!item_data.__nte_name_cache) {
    let cache = {};
    for (let [id, row] of Object.entries(item_data.items)) {
      if (!Array.isArray(row) || typeof row[0] !== "string") continue;
      let normalized = normalize_rolimons_item_name(row[0]);
      if (normalized && cache[normalized] === undefined)
        cache[normalized] = row;
    }
    Object.defineProperty(item_data, "__nte_name_cache", {
      value: cache,
      enumerable: false,
    });
  }

  return item_data.__nte_name_cache[normalized_name] || null;
}

function ensure_notification_click_handler() {
  if (notification_click_handler_registered) return;
  try {
    let api = chrome.notifications;
    if (!api) return;
    let on_clicked = api.onClicked;
    if (!on_clicked || typeof on_clicked.addListener !== "function") return;

    on_clicked.addListener((notification_id) => {
      if (notification_id.startsWith(trade_notification_prefix)) {
        chrome.tabs.create({ url: trade_notification_tab_url(notification_id) });
        chrome.notifications.clear(notification_id);
        return;
      }
      if (notification_id.startsWith(trade_ads_notification_prefix)) {
        chrome.notifications.clear(notification_id);
        let rest = notification_id.slice(trade_ads_notification_prefix.length);
        let m = /^u(\d+)_/.exec(rest);
        if (m) {
          chrome.tabs.create({
            url: `https://www.rolimons.com/playertrades/${m[1]}`,
          });
        } else {
          chrome.tabs.create({ url: "https://www.rolimons.com/tradeads" });
        }
        return;
      }
    });

    api.onButtonClicked?.addListener(async (notification_id, index) => {
      if (!notification_id.startsWith(trade_notification_prefix)) return;
      chrome.notifications.clear(notification_id);
      if (index === 0) {
        chrome.tabs.create({ url: trade_notification_tab_url(notification_id) });
        return;
      }
      let area = chrome.storage.session || chrome.storage.local;
      let saved = (await area.get(trade_notification_users_key))[
        trade_notification_users_key
      ];
      let user_id = Number(saved?.[notification_id]) || 0;
      chrome.tabs.create({
        url: user_id
          ? `https://www.roblox.com/users/${user_id}/profile`
          : trade_notification_tab_url(notification_id),
      });
    });

    notification_click_handler_registered = true;
  } catch (e) {
    console.info("Nevos Trading Extension: notifications API unavailable", e);
  }
}

async function can_use_notifications() {
  if (!chrome.notifications?.create) return false;
  let manifest_permissions = chrome.runtime?.getManifest?.()?.permissions;
  if (
    Array.isArray(manifest_permissions) &&
    manifest_permissions.includes("notifications")
  )
    return true;
  if (!chrome.permissions?.contains) return true;
  return new Promise((resolve) => {
    try {
      chrome.permissions.contains(
        { permissions: ["notifications"] },
        (enabled) => {
          if (chrome.runtime.lastError) {
            console.info(
              "Nevos Trading Extension: notifications permission check failed",
              chrome.runtime.lastError,
            );
            resolve(false);
            return;
          }
          resolve(!!enabled);
        },
      );
    } catch (error) {
      console.info(
        "Nevos Trading Extension: notifications permission API unavailable",
        error,
      );
      resolve(true);
    }
  });
}

function get_trade_item_name(item) {
  return (
    item?.name ||
    item?.itemName ||
    item?.assetName ||
    item?.collectibleItemName ||
    item?.itemTarget?.name ||
    item?.itemTarget?.targetName ||
    item?.asset?.name ||
    item?.item?.name ||
    item?.collectibleItem?.name ||
    ""
  );
}

const TRADE_OFFER_ITEM_KEYS = [
  "userAssets",
  "assets",
  "userItems",
  "items",
  "userCollectibles",
  "collectibles",
];

function read_positive_asset_id(id) {
  if (typeof id === "number")
    return Number.isFinite(id) && id > 0 ? Math.floor(id) : null;
  if (typeof id !== "string" || !/^\d+$/.test(id.trim())) return null;
  let parsed = parseInt(id, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function get_trade_asset_id(item) {
  let candidates = [
    item?.assetId,
    item?.itemTarget?.targetId,
    item?.targetId,
    item?.itemId,
    item?.asset?.id,
    item?.item?.id,
    item?.collectibleItem?.assetId,
    item?.collectibleItem?.itemTarget?.targetId,
    item?.id,
  ];
  for (let id of candidates) {
    let parsed = read_positive_asset_id(id);
    if (parsed) return parsed;
  }
  return null;
}

function patch_trade_asset_pricing(item, item_data) {
  if (!item || typeof item !== "object" || !item_data) return item;

  let asset_id = get_trade_asset_id(item);
  let entry = get_rolimons_item(
    item_data,
    asset_id,
    get_trade_item_name(item),
  );
  if (!Array.isArray(entry)) return item;

  let rap =
    typeof entry[2] === "number" && Number.isFinite(entry[2]) ? entry[2] : null;
  if (rap === null) return item;

  let next = {
    ...item,
    recentAveragePrice: rap,
    rap,
  };
  for (let key of ["item", "asset", "collectibleItem"]) {
    if (!next[key] || typeof next[key] !== "object" || Array.isArray(next[key]))
      continue;
    next[key] = { ...next[key], recentAveragePrice: rap, rap };
  }
  if (Array.isArray(next.instances)) {
    let parent_id = get_trade_asset_id(item);
    next.instances = next.instances.map((inst) => {
      if (!inst || typeof inst !== "object") return inst;
      let inst_id = get_trade_asset_id(inst);
      if (inst_id && parent_id && inst_id !== parent_id) return inst;
      return { ...inst, recentAveragePrice: rap, rap };
    });
  }
  return next;
}

function patch_trade_offer_pricing(offer, item_data) {
  if (!offer || typeof offer !== "object") return offer;
  let next = { ...offer };

  for (let key of TRADE_OFFER_ITEM_KEYS) {
    if (!Array.isArray(next[key])) continue;
    next[key] = next[key].map((item) =>
      patch_trade_asset_pricing(item, item_data),
    );
  }

  if (Array.isArray(next.items)) {
    next.items = next.items.map((item) =>
      patch_trade_asset_pricing(item, item_data),
    );
  }

  return next;
}

function apply_fresh_pricing_to_trade(trade, item_data) {
  if (!trade || typeof trade !== "object") return trade;
  if (!item_data?.items) return trade;
  // Rolimons RAP can lag Roblox by hours, so a recent payload keeps its own.
  let fetched_at = Number(trade.__nte_fetched_at) || 0;
  if (fetched_at && Date.now() - fetched_at < trade_rap_fresh_ms) return trade;

  let next = { ...trade };

  if (Array.isArray(next.offers)) {
    next.offers = next.offers.map((offer) =>
      patch_trade_offer_pricing(offer, item_data),
    );
  }
  if (next.participantAOffer) {
    next.participantAOffer = patch_trade_offer_pricing(
      next.participantAOffer,
      item_data,
    );
  }
  if (next.participantBOffer) {
    next.participantBOffer = patch_trade_offer_pricing(
      next.participantBOffer,
      item_data,
    );
  }

  return next;
}

async function get_item_data_for_trade_pricing() {
  let stored = await get_local_values([
    item_data_key,
    item_data_time_key,
    item_data_attempt_key,
  ]);
  let data = coerce_item_data(stored[item_data_key]);
  let has_good = has_item_data(data) && item_data_has_bundle_ids(data);
  let last_attempt =
    Number(stored[item_data_attempt_key] || stored[item_data_time_key] || 0) ||
    0;
  let fresh =
    has_good &&
    last_attempt &&
    Date.now() - last_attempt < item_data_max_age_ms;
  if (fresh) return data;
  if (has_good) {
    get_cached_item_data().catch(() => {});
    return data;
  }
  return get_cached_item_data();
}

async function get_priced_cached_trade(trade) {
  if (!trade) return trade;
  let item_data = await get_item_data_for_trade_pricing();
  return apply_fresh_pricing_to_trade(trade, item_data);
}

function get_item_value_from_data(item_data, asset_id, rap, item_name) {
  let entry = get_rolimons_item(item_data, asset_id, item_name);
  if (Array.isArray(entry)) {
    if (RolimonsItemDetails?.get_item_value) {
      let value = RolimonsItemDetails.get_item_value(entry);
      if (value > 0) return value;
    } else if (typeof entry[4] === "number" && entry[4] > 0) {
      return entry[4];
    } else if (typeof entry[3] === "number" && entry[3] > 0) {
      return entry[3];
    }
  }
  return parseInt(rap, 10) || 0;
}

function compute_offer_value(offer, item_data, use_post_tax_robux = false) {
  let robux_total = Number(offer?.robux) || 0;
  let total = use_post_tax_robux ? Math.round(robux_total * 0.7) : robux_total;
  let items =
    offer?.userAssets ||
    offer?.assets ||
    offer?.userItems ||
    offer?.items ||
    offer?.userCollectibles ||
    offer?.collectibles ||
    [];
  if (!Array.isArray(items)) items = [];
  for (let item of items) {
    let id =
      item?.assetId ??
      item?.itemTarget?.targetId ??
      item?.targetId ??
      item?.itemId ??
      item?.asset?.id ??
      item?.item?.id ??
      item?.id;
    let rap = item?.recentAveragePrice ?? 0;
    total += get_item_value_from_data(
      item_data,
      id,
      rap,
      get_trade_item_name(item),
    );
  }
  return total;
}

function count_offer_items(offer) {
  let items =
    offer?.userAssets ||
    offer?.assets ||
    offer?.userItems ||
    offer?.items ||
    offer?.userCollectibles ||
    offer?.collectibles ||
    [];
  return Array.isArray(items) ? items.length : 0;
}

function get_trade_detail_offers(trade_detail) {
  let offers = trade_detail?.offers;
  if (
    !Array.isArray(offers) &&
    (trade_detail?.participantAOffer || trade_detail?.participantBOffer)
  ) {
    offers = [
      trade_detail.participantAOffer || {},
      trade_detail.participantBOffer || {},
    ];
  }
  return Array.isArray(offers) ? offers : null;
}

const authenticated_user_cache_ttl_ms = 5 * 60 * 1000;
let authenticated_user_cache = {
  value: null,
  expires_at: 0,
  pending: null,
};

async function get_authenticated_user_cached() {
  let now = Date.now();
  if (
    authenticated_user_cache.value &&
    authenticated_user_cache.expires_at > now
  ) {
    return authenticated_user_cache.value;
  }
  if (authenticated_user_cache.pending) return authenticated_user_cache.pending;
  authenticated_user_cache.pending = fetch_authenticated_user()
    .then((user) => {
      authenticated_user_cache.value = user;
      authenticated_user_cache.expires_at =
        Date.now() + authenticated_user_cache_ttl_ms;
      authenticated_user_cache.pending = null;
      return user;
    })
    .catch((error) => {
      authenticated_user_cache.pending = null;
      throw error;
    });
  return authenticated_user_cache.pending;
}

function get_trade_notification_offer_pair(trade_detail, my_user_id = 0) {
  let offers = get_trade_detail_offers(trade_detail);
  if (!offers || offers.length < 2) return null;
  if (my_user_id > 0) {
    let your_offer = offers.find(
      (offer) => Number(offer?.user?.id) === my_user_id,
    );
    let their_offer = offers.find(
      (offer) => Number(offer?.user?.id) !== my_user_id,
    );
    if (your_offer && their_offer) {
      return {
        your_offer,
        their_offer,
      };
    }
  }
  return {
    your_offer: offers[0],
    their_offer: offers[1],
  };
}

async function get_post_tax_trade_values_enabled() {
  let saved = await get_local_values([
    post_tax_trade_values_option_name,
    legacy_post_tax_trade_value_option_name,
  ]);
  if (saved[post_tax_trade_values_option_name] !== undefined)
    return !!saved[post_tax_trade_values_option_name];
  if (saved[legacy_post_tax_trade_value_option_name] !== undefined)
    return !!saved[legacy_post_tax_trade_value_option_name];
  return true;
}

async function get_trade_notification_value_stats(
  trade_detail,
  my_user_id = 0,
) {
  let offer_pair = get_trade_notification_offer_pair(trade_detail, my_user_id);
  if (!offer_pair) return null;
  let item_data = await get_cached_item_data(600000);
  let use_post_tax_robux = await get_post_tax_trade_values_enabled();
  let your_value = compute_offer_value(
    offer_pair.your_offer,
    item_data,
    false,
  );
  let their_value = compute_offer_value(
    offer_pair.their_offer,
    item_data,
    use_post_tax_robux,
  );
  let diff = their_value - your_value;
  let diff_pct_raw =
    your_value > 0
      ? (diff / your_value) * 100
      : diff > 0
        ? Number.POSITIVE_INFINITY
        : 0;

  return {
    your_value,
    their_value,
    your_count: count_offer_items(offer_pair.your_offer),
    their_count: count_offer_items(offer_pair.their_offer),
    diff,
    diff_pct_raw,
    diff_pct_display: Number.isFinite(diff_pct_raw)
      ? Math.round(diff_pct_raw)
      : null,
  };
}

const TRADE_NOTIFICATION_MAX_AGE_MS = 5 * 60 * 1000;
const TRADE_NOTIFICATION_CLOCK_SKEW_MS = 5000;

function get_trade_timestamp_ms(trade, trade_type = "") {
  let candidates =
    trade_type === "inbound"
      ? [
          trade?.created,
          trade?.createdAt,
          trade?.createdTime,
          trade?.timestamp,
        ]
      : trade_type === "outbound"
        ? [
            trade?.created,
            trade?.createdAt,
            trade?.createdTime,
            trade?.timestamp,
            trade?.updated,
            trade?.updatedAt,
            trade?.updatedTime,
          ]
        : [
            trade?.completed,
            trade?.completedAt,
            trade?.completedTime,
            trade?.timestamp,
            trade?.updated,
            trade?.updatedAt,
            trade?.updatedTime,
            trade?.created,
            trade?.createdAt,
            trade?.createdTime,
          ];
  for (let value of candidates) {
    if (value === undefined || value === null || value === "") continue;
    let numeric_string =
      typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim());
    let timestamp =
      typeof value === "number" || numeric_string
        ? Number(value)
        : new Date(value).getTime();
    if (
      (typeof value === "number" || numeric_string) &&
      timestamp > 0 &&
      timestamp < 10000000000
    )
      timestamp *= 1000;
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return null;
}

function is_trade_recent_for_notification(
  trade,
  now = Date.now(),
  trade_type = "",
) {
  let timestamp = get_trade_timestamp_ms(trade, trade_type);
  return (
    timestamp !== null &&
    timestamp <= now + TRADE_NOTIFICATION_CLOCK_SKEW_MS &&
    now - timestamp <= TRADE_NOTIFICATION_MAX_AGE_MS
  );
}

function trade_notification_sent_id(trade, trade_type) {
  let id = String(trade?.id || "").trim();
  if (!id) return "";
  return `${String(trade_type || "trade").toLowerCase()}:${id}`;
}

function prune_trade_notification_sent_map(raw, now = Date.now()) {
  let out = {};
  if (raw && typeof raw === "object") {
    for (let [key, timestamp] of Object.entries(raw)) {
      let ts = Number(timestamp) || 0;
      if (!key || ts <= 0) continue;
      if (now - ts <= trade_notification_sent_ttl_ms) out[key] = ts;
    }
  }
  let entries = Object.entries(out).sort((a, b) => Number(a[1]) - Number(b[1]));
  if (entries.length > trade_notification_sent_max_entries) {
    out = Object.fromEntries(entries.slice(-trade_notification_sent_max_entries));
  }
  return out;
}

async function get_trade_notification_sent_map() {
  if (trade_notification_sent_memory) return trade_notification_sent_memory;
  trade_notification_sent_memory = prune_trade_notification_sent_map(
    await get_local_value(trade_notification_sent_key),
  );
  return trade_notification_sent_memory;
}

async function save_trade_notification_sent_map(map) {
  trade_notification_sent_memory = prune_trade_notification_sent_map(map);
  await set_local_value(trade_notification_sent_key, trade_notification_sent_memory);
}

async function reserve_trade_notification(trade, trade_type) {
  let key = trade_notification_sent_id(trade, trade_type);
  if (!key) return false;
  if (trade_notification_pending_keys.has(key)) return false;
  trade_notification_pending_keys.add(key);
  try {
    let sent = await get_trade_notification_sent_map();
    if (sent[key]) return false;
    sent[key] = Date.now();
    await save_trade_notification_sent_map(sent);
    return true;
  } finally {
    trade_notification_pending_keys.delete(key);
  }
}

async function show_trade_notification(
  trade,
  trade_type,
  trade_detail,
  trade_stats = null,
  my_user_id = 0,
) {
  let title = null;

  switch (trade_type) {
    case "inbound":
      if (!(await get_local_value("Inbound Trade Notifications"))) return false;
      title = `Trade from ${trade.user.displayName}`;
      break;
    case "inactive":
      if (!(await get_local_value("Declined Trade Notifications"))) return false;
      title = `Trade to ${trade.user.displayName} declined`;
      break;
    case "completed":
      if (!(await get_local_value("Completed Trade Notifications"))) return false;
      title = `Trade with ${trade.user.displayName} accepted`;
      break;
    default:
      return false;
  }

  // Returns true when the trade is new (reserved), even if no desktop
  // notification could be shown, so callers can still send the webhook.
  if (!(await reserve_trade_notification(trade, trade_type))) return false;
  if (!chrome.notifications?.create) return true;
  if (!(await can_use_notifications())) return true;

  let icon_url = "assets/icons/logo128.png";

  try {
    let thumbnail_response = await fetch_with_timeout(
      `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${trade.user.id}&size=150x150&format=Png&isCircular=true`,
      { credentials: "include" },
      5000,
    );
    let thumbnail_data = await thumbnail_response.json();
    let remote = thumbnail_data?.data?.[0]?.imageUrl;
    // Inline the avatar: notification icons from rbxcdn don't always load.
    if (remote) icon_url = (await nte_fetch_data_url(remote)) || remote;
  } catch {}
  let card_url = null;

  let message = title;

  if (trade_detail) {
    if (!my_user_id) {
      try {
        my_user_id = Number((await get_authenticated_user_cached())?.id) || 0;
      } catch {}
    }
    trade_stats =
      trade_stats ||
      (await get_trade_notification_value_stats(trade_detail, my_user_id));
    if (trade_stats) {
      let {
        your_value,
        their_value,
        your_count,
        their_count,
        diff,
        diff_pct_raw,
        diff_pct_display,
      } = trade_stats;
      let indicator = diff > 0 ? "W" : diff < 0 ? "L" : "=";
      let diff_str = diff > 0 ? `+${format_number(diff)}` : format_number(diff);
      let diff_pct_str = Number.isFinite(diff_pct_raw)
        ? `${diff_pct_display > 0 ? "+" : ""}${diff_pct_display}%`
        : diff > 0
          ? "+INF%"
          : "0%";

      message =
        `${indicator} ${diff_str} (${diff_pct_str})\n` +
        `Yours: ${format_number(your_value)} (${your_count} item${your_count !== 1 ? "s" : ""})\n` +
        `Theirs: ${format_number(their_value)} (${their_count} item${their_count !== 1 ? "s" : ""})`;
      if (nte_rich_notifications_supported()) {
        card_url = await build_trade_notification_card(
          get_trade_notification_offer_pair(trade_detail, my_user_id),
          trade_stats,
        );
        // The card already shows both sides; keep the text to the verdict.
        if (card_url) message = `${indicator} ${diff_str} (${diff_pct_str})`;
      }
    }
  }

  let notification_id = `${trade_notification_prefix}${trade_type}_${trade.id}`;
  let basic = {
    type: "basic",
    iconUrl: extension_notification_icon_url(icon_url),
    title: title,
    message: message,
    priority: 2,
  };
  let rich = nte_rich_notifications_supported()
    ? {
        ...basic,
        ...(card_url ? { type: "image", imageUrl: card_url } : {}),
        buttons: [{ title: "View trade" }, { title: "View profile" }],
      }
    : null;
  if (rich) await remember_trade_notification_user(notification_id, trade);
  let create = (opts) =>
    new Promise((resolve) =>
      chrome.notifications.create(notification_id, opts, () => {
        let err = chrome.runtime.lastError;
        if (err)
          console.info("Nevos Trading Extension: notification create failed", err);
        resolve(!err);
      }),
    );
  // Image/buttons unsupported here: fall back to the plain text version.
  let created = await create(rich || basic);
  // The remote avatar can be what failed, so the fallback uses the bundled icon.
  if (!created && rich)
    created = await create({
      ...basic,
      iconUrl: extension_notification_icon_url("assets/icons/logo128.png"),
    });
  return true;
}

const trade_notification_users_key = "nte_trade_notification_users";

// Button clicks can arrive after the service worker restarted, so keep the
// partner id per notification in session storage.
async function remember_trade_notification_user(notification_id, trade) {
  try {
    let area = chrome.storage.session || chrome.storage.local;
    let saved = (await area.get(trade_notification_users_key))[
      trade_notification_users_key
    ] || {};
    saved[notification_id] = Number(trade?.user?.id) || 0;
    let keys = Object.keys(saved);
    if (keys.length > 50) delete saved[keys[0]];
    await area.set({ [trade_notification_users_key]: saved });
  } catch {}
}

function trade_notification_tab_url(notification_id) {
  let type = notification_id.slice(trade_notification_prefix.length).split("_")[0];
  let tab = { inbound: "Inbound", completed: "Completed", inactive: "Inactive" }[type];
  return `https://www.roblox.com/trades${tab ? `?tab=${tab}` : ""}`;
}

async function get_inbound_trade_webhook_settings() {
  let saved = await get_local_values([
    inbound_trade_notification_webhook_enabled_key,
    inbound_trade_notification_webhook_url_key,
    inbound_trade_notification_webhook_ping_enabled_key,
    inbound_trade_notification_webhook_discord_id_key,
  ]);
  let enabled = !!saved[inbound_trade_notification_webhook_enabled_key];
  let webhook_url = normalize_inbound_trade_notification_webhook_url(
    saved[inbound_trade_notification_webhook_url_key],
  );
  let ping_enabled =
    enabled && !!saved[inbound_trade_notification_webhook_ping_enabled_key];
  let discord_id = normalize_inbound_trade_notification_discord_id(
    saved[inbound_trade_notification_webhook_discord_id_key],
  );
  if (!enabled || !webhook_url) return null;
  if (ping_enabled && !discord_id) ping_enabled = false;
  return {
    webhook_url,
    ping_enabled,
    discord_id,
  };
}

// inbound poll: idle -> running -> idle (finally always clears the flag); cursor saved only after the whole batch
let inbound_poll_running = false;
const INBOUND_POLL_INTERVAL_MS = 3000;
const INBOUND_POLL_MAX_NOTIFIED = 200;
const TRADE_STATUS_SEED_MAX_IDS = 200;
const TRADE_STATUS_POLL_INTERVAL_MS = 15000;
const TRADE_STATUS_DETAIL_DELAY_MS = 500;
const TRADE_CACHE_ALARM_DELAY_MINUTES = 0.1;
const TRADE_CACHE_ALARM_PERIOD_MINUTES = 0.5;
const inbound_poll_alarm_name = "inboundPollAlarm";
const inbound_poll_state_key = "inboundPollState";
const trade_status_seed_key = "tradeStatusNotificationSeed";
const trade_status_last_poll_key = "tradeStatusLastPollAt";
const self_declined_trade_ids_key = "selfDeclinedTradeIds";
const locked_trade_ids_key = "nteLockedTradeIds";
const INBOUND_POLL_STALE_GAP_MS = 15 * 60 * 1000;
const SELF_DECLINED_TRADE_ID_TTL_MS = 24 * 60 * 60 * 1000;
const SELF_DECLINED_TRADE_ID_MAX = 300;

async function get_inbound_poll_state() {
  let state = await get_local_value(inbound_poll_state_key);
  if (!state || typeof state !== "object")
    return { last_seen_time: 0, last_checked_at: 0, notified_ids: [] };
  return {
    last_seen_time: state.last_seen_time || 0,
    last_checked_at: state.last_checked_at || 0,
    notified_ids: Array.isArray(state.notified_ids) ? state.notified_ids : [],
  };
}

async function save_inbound_poll_state(
  last_seen_time,
  notified_ids_arr,
  last_checked_at = Date.now(),
) {
  if (notified_ids_arr.length > INBOUND_POLL_MAX_NOTIFIED)
    notified_ids_arr = notified_ids_arr.slice(notified_ids_arr.length - 100);
  await set_local_value(inbound_poll_state_key, {
    last_seen_time,
    last_checked_at,
    notified_ids: notified_ids_arr,
  });
}

async function get_self_declined_trade_ids() {
  let raw = await get_local_value(self_declined_trade_ids_key);
  let now = Date.now();
  let out = {};
  if (Array.isArray(raw)) {
    for (let id of raw) out[String(id)] = now;
  } else if (raw && typeof raw === "object") {
    for (let [id, time] of Object.entries(raw)) {
      let ts = Number(time) || 0;
      if (ts > 0 && now - ts <= SELF_DECLINED_TRADE_ID_TTL_MS)
        out[String(id)] = ts;
    }
  }
  let entries = Object.entries(out).sort((a, b) => Number(a[1]) - Number(b[1]));
  if (entries.length > SELF_DECLINED_TRADE_ID_MAX)
    out = Object.fromEntries(entries.slice(-SELF_DECLINED_TRADE_ID_MAX));
  return out;
}

async function save_self_declined_trade_ids(ids) {
  await set_local_value(self_declined_trade_ids_key, ids || {});
}

async function mark_self_declined_trade(trade_id) {
  let id = String(trade_id || "").trim();
  if (!id) return;
  let ids = await get_self_declined_trade_ids();
  ids[id] = Date.now();
  await save_self_declined_trade_ids(ids);
}

async function consume_self_declined_trade(trade_id) {
  let id = String(trade_id || "").trim();
  if (!id) return false;
  let ids = await get_self_declined_trade_ids();
  if (!ids[id]) return false;
  delete ids[id];
  await save_self_declined_trade_ids(ids);
  return true;
}

async function get_locked_trade_ids() {
  let raw = await get_local_value(locked_trade_ids_key);
  let ids = Array.isArray(raw) ? raw : [];
  return new Set(
    ids
      .map((id) => String(id || "").trim())
      .filter((id) => id && /^\d+$/.test(id)),
  );
}

async function get_trade_status_seed_state() {
  let state = await get_local_value(trade_status_seed_key);
  if (!state || typeof state !== "object")
    return { inactive: [], completed: [] };
  return {
    inactive: Array.isArray(state.inactive) ? state.inactive.map(String) : [],
    completed: Array.isArray(state.completed)
      ? state.completed.map(String)
      : [],
  };
}

async function save_trade_status_seed_state(state) {
  await set_local_value(trade_status_seed_key, {
    inactive: Array.isArray(state?.inactive)
      ? state.inactive.slice(-TRADE_STATUS_SEED_MAX_IDS).map(String)
      : [],
    completed: Array.isArray(state?.completed)
      ? state.completed.slice(-TRADE_STATUS_SEED_MAX_IDS).map(String)
      : [],
  });
}

let trade_status_seed_running = false;
async function prime_trade_status_seed(trade_types) {
  if (trade_status_seed_running) return;
  trade_status_seed_running = true;
  try {
    let next_state = await get_trade_status_seed_state();
    let dirty = false;
    for (let trade_type of Array.isArray(trade_types) ? trade_types : []) {
      if (trade_type !== "inactive" && trade_type !== "completed") continue;
      try {
        let response = await fetch_trade_api(
          `https://trades.roblox.com/v1/trades/${trade_type}?limit=100&sortOrder=Desc`,
          { credentials: "include" },
        );
        if (!response.ok) continue;
        let payload = await response.json();
        next_state[trade_type] = (payload?.data || [])
          .map((trade) => String(trade?.id || ""))
          .filter(Boolean)
          .slice(-TRADE_STATUS_SEED_MAX_IDS);
        dirty = true;
      } catch (error) {
        console.info(
          "Nevos Trading Extension: trade status seed failed",
          trade_type,
          error,
        );
      }
    }
    if (dirty) await save_trade_status_seed_state(next_state);
  } finally {
    trade_status_seed_running = false;
  }
}

async function poll_inbound_trades() {
  if (inbound_poll_running) return;
  if (!(await get_local_value("Inbound Trade Notifications"))) return;

  inbound_poll_running = true;
  try {
    let min_gain_pct = normalize_inbound_trade_notification_min_gain(
      await get_local_value(inbound_trade_notification_min_gain_key),
    );
    let upgrade_alerts =
      (await get_local_value(inbound_trade_notification_upgrade_enabled_key)) === true;
    let upgrade_min_pct = normalize_inbound_trade_notification_upgrade_min(
      await get_local_value(inbound_trade_notification_upgrade_min_key),
    );
    let resp = await fetch_trade_api(
      "https://trades.roblox.com/v1/trades/inbound?limit=10&sortOrder=Desc",
      {
        credentials: "include",
      },
    );
    if (!resp.ok) return;

    let data = await resp.json();
    let trades = data?.data || [];
    if (!trades.length) return;

    let state = await get_inbound_poll_state();
    let last_seen_time = state.last_seen_time;
    let last_checked_at = state.last_checked_at || 0;
    let notified_ids = new Set(state.notified_ids);
    let now = Date.now();
    let stale_poll =
      last_seen_time > 0 &&
      (last_checked_at
        ? now - last_checked_at > INBOUND_POLL_STALE_GAP_MS
        : now - last_seen_time > INBOUND_POLL_STALE_GAP_MS);

    if (last_seen_time === 0) {
      let first_time = get_trade_timestamp_ms(trades[0], "inbound");
      let newest =
        first_time && first_time <= now + TRADE_NOTIFICATION_CLOCK_SKEW_MS
          ? first_time
          : now;
      for (let t of trades) notified_ids.add(String(t.id));
      await save_inbound_poll_state(newest, [...notified_ids], now);
      return;
    }

    let newest_time = last_seen_time;
    for (let t of trades) {
      let ct = get_trade_timestamp_ms(t, "inbound");
      if (
        ct !== null &&
        ct <= now + TRADE_NOTIFICATION_CLOCK_SKEW_MS &&
        ct > newest_time
      )
        newest_time = ct;
    }

    let new_trades = trades.filter((t) => {
      let created = get_trade_timestamp_ms(t, "inbound");
      return (
        created !== null &&
        created > last_seen_time &&
        is_trade_recent_for_notification(t, now, "inbound") &&
        !notified_ids.has(String(t.id))
      );
    });

    if (stale_poll) {
      for (let t of trades) notified_ids.add(String(t.id));
      new_trades = new_trades.slice(0, 1);
    }

    if (!new_trades.length) {
      await save_inbound_poll_state(
        Math.max(newest_time, last_seen_time),
        [...notified_ids],
        now,
      );
      return;
    }

    let cached_trades = await get_pruned_cached_trades();
    let my_user_id = 0;
    let webhook_settings =
      typeof nte_is_lite === "function" && nte_is_lite()
        ? null
        : await get_inbound_trade_webhook_settings();
    try {
      my_user_id = Number((await get_authenticated_user_cached())?.id) || 0;
    } catch {}

    for (let trade of new_trades) {
      try {
        notified_ids.add(String(trade.id));

        let detail =
          cached_trades[trade.id] || cached_trades[String(trade.id)] || null;
        let trade_stats = null;

        let has_offers =
          detail &&
          (Array.isArray(detail.offers) ||
            detail.participantAOffer ||
            detail.participantBOffer);
        if (!has_offers) {
          try {
            let detail_resp = await fetch_trade_api(
              `https://trades.roblox.com/v2/trades/${trade.id}`,
              {
                credentials: "include",
              },
            );
            if (detail_resp.ok) {
              detail = await detail_resp.json();
              detail.__nte_fetched_at = Date.now();
              detail.status = trade.status || "Open";
              detail.tradeType = "inbound";
              cache_trade_detail(cached_trades, trade.id, detail);
            } else {
              console.info(
                "NTE inbound poll: detail fetch failed",
                trade.id,
                detail_resp.status,
              );
            }
          } catch (fe) {
            console.info("NTE inbound poll: detail fetch error", trade.id, fe);
          }
        }

        if (detail) {
          detail = await get_priced_cached_trade(detail);
          trade_stats = await get_trade_notification_value_stats(
            detail,
            my_user_id,
          );
          // An upgrade for you: they ask for two or more of your items and offer one.
          let is_upgrade =
            upgrade_alerts &&
            trade_stats &&
            trade_stats.your_count >= 2 &&
            trade_stats.their_count === 1 &&
            trade_stats.diff_pct_raw >= upgrade_min_pct;
          if (
            min_gain_pct > 0 &&
            trade_stats &&
            trade_stats.diff_pct_raw < min_gain_pct &&
            !is_upgrade
          )
            continue;
        }

        let is_new_trade = await show_trade_notification(
          trade,
          "inbound",
          detail,
          trade_stats,
          my_user_id,
        );
        if (is_new_trade && webhook_settings) {
          await send_inbound_trade_webhook_notification(
            trade,
            detail,
            trade_stats,
            my_user_id,
            webhook_settings,
          );
        }
      } catch (e) {
        console.warn("NTE inbound poll: trade failed", trade?.id, e);
      }
    }

    await save_cached_trades(cached_trades);
    await save_inbound_poll_state(newest_time, [...notified_ids], now);
  } catch (e) {
    console.info("Nevos Trading Extension: inbound poll error", e);
  } finally {
    inbound_poll_running = false;
  }
}

let inbound_poll_timer = null;
function ensure_inbound_poll_timer() {
  if (inbound_poll_timer) return;
  inbound_poll_timer = setInterval(
    poll_inbound_trades,
    INBOUND_POLL_INTERVAL_MS,
  );
  poll_inbound_trades();
}

nte_ensure_alarm(inbound_poll_alarm_name, {
  delayInMinutes: 0.1,
  periodInMinutes: 0.5,
});

// keepalive: timers run while at least one nte-keepalive port is open.
let keepalive_ports = new Set();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "nte-keepalive") {
    keepalive_ports.add(port);
    ensure_inbound_poll_timer();
    ensure_trade_status_poll_timer();
    port.onDisconnect.addListener(() => {
      keepalive_ports.delete(port);
      if (keepalive_ports.size) return;
      if (inbound_poll_timer) {
        clearInterval(inbound_poll_timer);
        inbound_poll_timer = null;
      }
      if (trade_status_poll_timer) {
        clearInterval(trade_status_poll_timer);
        trade_status_poll_timer = null;
      }
    });
  }
});

async function fetch_trade_page(
  trade_type,
  cached_trades,
  sent_notifications,
  trade_status_seed_state,
  suppress_declined = false,
) {
  let response = await fetch_trade_api(
    `https://trades.roblox.com/v1/trades/${trade_type}?limit=100&sortOrder=Desc`,
    { credentials: "include" },
  );
  if (response.status !== 200) return false;

  let payload = await response.json();
  let dirty = false;
  for (let trade of payload.data || []) {
    if (sent_notifications.count >= 20) break;

    let existing = cached_trades[trade.id];
    let previous_type = existing?.tradeType;
    let known_status = existing?.status;
    let should_refresh =
      !existing ||
      (known_status !== undefined && trade.status !== known_status);
    if (!should_refresh) {
      if (!existing.status) {
        existing.status = trade.status;
        dirty = true;
      }
      if (!existing.tradeType) {
        existing.tradeType = trade_type;
        dirty = true;
      }
      continue;
    }

    // While suppressing old declines, still record the new status so a failed
    // detail fetch can't leave the trade "outbound" to fire on the next poll.
    let cache_list_row = () => {
      if (!suppress_declined || trade_type !== "inactive" || !existing) return;
      // Keep the old status so the next poll still fetches details (silently).
      cache_trade_detail(cached_trades, trade.id, {
        ...existing,
        tradeType: trade_type,
      });
      dirty = true;
    };
    let notification_checked_at = Date.now();
    await new Promise((r) => setTimeout(r, TRADE_STATUS_DETAIL_DELAY_MS));
    // v2 like Roblox's own page: a cached v1 body can't be served to it, and
    // v1 rejects trades that contain bundles.
    let full_response = await fetch_trade_api(
      `https://trades.roblox.com/v2/trades/${trade.id}`,
      {
        credentials: "include",
      },
    );
    if (full_response.status === 429) {
      cache_list_row();
      await new Promise((r) => setTimeout(r, 15000));
      continue;
    }
    if (full_response.status !== 200) {
      cache_list_row();
      continue;
    }

    // v2 has no id/user/created; keep the list row's copy of those.
    let full_trade = {
      ...trade,
      ...(await full_response.json()),
      __nte_list_trade: trade,
      __nte_fetched_at: Date.now(),
    };
    full_trade.tradeType = trade_type;
    cache_trade_detail(cached_trades, trade.id, full_trade);
    dirty = true;

    if (trade_type === "inbound") continue;

    let self_declined =
      trade_type === "inactive" && (await consume_self_declined_trade(trade.id));
    let should_notify =
      trade_type === "inactive"
        ? previous_type === "outbound" && !self_declined && !suppress_declined
        : (previous_type && previous_type !== trade_type) ||
          trade_type !== "inactive";

    if (
      should_notify &&
      Array.isArray(trade_status_seed_state?.[trade_type]) &&
      trade_status_seed_state[trade_type].includes(String(trade.id))
    ) {
      should_notify = false;
      trade_status_seed_state[trade_type] = trade_status_seed_state[
        trade_type
      ].filter((id) => id !== String(trade.id));
      trade_status_seed_state.__dirty = true;
    }

    if (
      trade_type === "completed" &&
      !is_trade_recent_for_notification(
        { ...full_trade, ...trade },
        notification_checked_at,
        "completed",
      )
    ) {
      should_notify = false;
    }

    if (should_notify) {
      let detail_v2 = null;
      if (full_trade.offers && Array.isArray(full_trade.offers)) {
        detail_v2 = full_trade;
      } else if (full_trade.participantAOffer || full_trade.participantBOffer) {
        detail_v2 = {
          offers: [
            full_trade.participantAOffer || {},
            full_trade.participantBOffer || {},
          ],
        };
      }
      if (await show_trade_notification(trade, trade_type, detail_v2)) {
        sent_notifications.count++;
      }
    }
  }

  if (dirty) await save_cached_trades(cached_trades);
  return true;
}

async function refresh_trade_cache() {
  if (trade_status_poll_running || trade_status_seed_running) return;
  trade_status_poll_running = true;
  try {
    let declined_notifs = await get_local_value("Declined Trade Notifications");
    let completed_notifs = await get_local_value(
      "Completed Trade Notifications",
    );

    if (!declined_notifs && !completed_notifs) return;

    let cached_trades = await get_pruned_cached_trades();
    let trade_status_seed_state = await get_trade_status_seed_state();
    let sent_notifications = { count: 0 };
    let trade_types = [];
    if (completed_notifs) trade_types.push("completed");
    if (declined_notifs) trade_types.push("inactive");

    // After a long gap (browser closed) old declines would fire as new; cache them silently.
    // Tracked per trade type so one failing page can't freeze the others.
    let saved_poll_times = await get_local_value(trade_status_last_poll_key);
    let last_poll_times =
      saved_poll_times && typeof saved_poll_times === "object"
        ? { ...saved_poll_times }
        : typeof saved_poll_times === "number"
          ? { inactive: saved_poll_times } // pre-per-type format
          : {};
    let last_poll_at = Number(last_poll_times.inactive) || 0;
    let suppress_declined =
      last_poll_at > 0 && Date.now() - last_poll_at > INBOUND_POLL_STALE_GAP_MS;
    for (let trade_type of trade_types) {
      if (sent_notifications.count >= 20) break;
      let page_ok = await fetch_trade_page(
        trade_type,
        cached_trades,
        sent_notifications,
        trade_status_seed_state,
        suppress_declined,
      ).catch(() => false);
      if (page_ok) last_poll_times[trade_type] = Date.now();
    }
    await set_local_value(trade_status_last_poll_key, last_poll_times);
    if (trade_status_seed_state.__dirty) {
      delete trade_status_seed_state.__dirty;
      await save_trade_status_seed_state(trade_status_seed_state);
    }
  } finally {
    trade_status_poll_running = false;
  }
}

let trade_status_poll_running = false;
let trade_status_poll_timer = null;
function ensure_trade_status_poll_timer() {
  if (trade_status_poll_timer) return;
  trade_status_poll_timer = setInterval(
    refresh_trade_cache,
    TRADE_STATUS_POLL_INTERVAL_MS,
  );
  refresh_trade_cache();
}

function ensure_default_options() {
  let option_names = option_groups
    .filter((entry) => typeof entry !== "string")
    .map((entry) => entry.name);
  option_names.push(legacy_show_usd_values_option_name);
  option_names.push(legacy_colorblind_mode_option_name);
  option_names.push(legacy_post_tax_trade_value_option_name);
  option_names.push(legacy_add_item_ownership_uaid_links_option_name);
  option_names.push(legacy_counter_trade_prompt_option_name);
  option_names.push(ownership_link_provider_key);
  option_names.push(trade_value_source_key);
  option_names.push(values_to_use_key);
  option_names.push(counter_trade_choice_mode_key);
  option_names.push(colorblind_mode_profile_key);
  option_names.push(inbound_trade_notification_min_gain_key);
  option_names.push(inbound_trade_notification_webhook_enabled_key);
  option_names.push(inbound_trade_notification_webhook_url_key);
  option_names.push(inbound_trade_notification_webhook_ping_enabled_key);
  option_names.push(inbound_trade_notification_webhook_discord_id_key);
  option_names.push(duplicate_trade_warning_hours_key);

  chrome.storage.local.get(option_names, (saved_values) => {
    let colorblind_enabled =
      saved_values[colorblind_mode_option_name] !== undefined
        ? !!saved_values[colorblind_mode_option_name]
        : !!saved_values[legacy_colorblind_mode_option_name];

    option_groups.forEach((entry) => {
      if (typeof entry === "string") return;
      if (saved_values[entry.name] !== undefined) return;
      if (
        entry.name === show_routility_usd_values_option_name &&
        saved_values[legacy_show_usd_values_option_name] !== undefined
      ) {
        chrome.storage.local.set({
          [entry.name]: saved_values[legacy_show_usd_values_option_name],
        });
        return;
      }
      if (
        entry.name === colorblind_mode_option_name &&
        saved_values[legacy_colorblind_mode_option_name] !== undefined
      ) {
        chrome.storage.local.set({ [entry.name]: colorblind_enabled });
        return;
      }
      if (
        entry.name === post_tax_trade_values_option_name &&
        saved_values[legacy_post_tax_trade_value_option_name] !== undefined
      ) {
        chrome.storage.local.set({
          [entry.name]: saved_values[legacy_post_tax_trade_value_option_name],
        });
        return;
      }
      if (
        entry.name === add_item_ownership_buttons_option_name &&
        saved_values[legacy_add_item_ownership_uaid_links_option_name] !==
          undefined
      ) {
        chrome.storage.local.set({
          [entry.name]:
            saved_values[legacy_add_item_ownership_uaid_links_option_name],
        });
        return;
      }
      if (
        entry.name === counter_trade_choices_option_name &&
        saved_values[legacy_counter_trade_prompt_option_name] !== undefined
      ) {
        chrome.storage.local.set({
          [entry.name]: !!saved_values[legacy_counter_trade_prompt_option_name],
        });
        return;
      }
      chrome.storage.local.set({ [entry.name]: entry.enabledByDefault });
    });
    if (
      saved_values[legacy_colorblind_mode_option_name] !== colorblind_enabled
    ) {
      chrome.storage.local.set({
        [legacy_colorblind_mode_option_name]: colorblind_enabled,
      });
    }
    let ownership_provider = normalize_ownership_link_provider(
      saved_values[ownership_link_provider_key],
    );
    if (saved_values[ownership_link_provider_key] !== ownership_provider) {
      chrome.storage.local.set({
        [ownership_link_provider_key]: ownership_provider,
      });
    }
    let value_source = normalize_trade_value_source(
      saved_values[trade_value_source_key],
    );
    if (saved_values[trade_value_source_key] !== value_source) {
      chrome.storage.local.set({
        [trade_value_source_key]: value_source,
      });
    }
    let values_to_use = normalize_values_to_use(
      saved_values[values_to_use_key],
    );
    if (saved_values[values_to_use_key] !== values_to_use) {
      chrome.storage.local.set({
        [values_to_use_key]: values_to_use,
      });
    }
    let counter_mode = normalize_counter_trade_choice_mode(
      saved_values[counter_trade_choice_mode_key],
    );
    if (saved_values[counter_trade_choice_mode_key] !== counter_mode) {
      chrome.storage.local.set({
        [counter_trade_choice_mode_key]: counter_mode,
      });
    }
    let colorblind_profile = normalize_colorblind_mode_profile(
      saved_values[colorblind_mode_profile_key],
    );
    if (saved_values[colorblind_mode_profile_key] !== colorblind_profile) {
      chrome.storage.local.set({
        [colorblind_mode_profile_key]: colorblind_profile,
      });
    }
    if (saved_values[inbound_trade_notification_min_gain_key] === undefined) {
      chrome.storage.local.set({
        [inbound_trade_notification_min_gain_key]:
          inbound_trade_notification_min_gain_default,
      });
    }
    if (saved_values[inbound_trade_notification_webhook_enabled_key] === undefined) {
      chrome.storage.local.set({
        [inbound_trade_notification_webhook_enabled_key]: false,
      });
    }
    if (saved_values[inbound_trade_notification_webhook_url_key] === undefined) {
      chrome.storage.local.set({
        [inbound_trade_notification_webhook_url_key]: "",
      });
    }
    if (
      saved_values[inbound_trade_notification_webhook_ping_enabled_key] ===
      undefined
    ) {
      chrome.storage.local.set({
        [inbound_trade_notification_webhook_ping_enabled_key]: false,
      });
    }
    if (
      saved_values[inbound_trade_notification_webhook_discord_id_key] ===
      undefined
    ) {
      chrome.storage.local.set({
        [inbound_trade_notification_webhook_discord_id_key]: "",
      });
    }
    if (saved_values[duplicate_trade_warning_hours_key] === undefined) {
      chrome.storage.local.set({
        [duplicate_trade_warning_hours_key]:
          duplicate_trade_warning_hours_default,
      });
    }
  });
}

const ROLIMONS_HTML_FETCH_INIT = {
  credentials: "omit",
  cache: "no-store",
  redirect: "follow",
  headers: {
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  },
};

async function fetch_rolimons_html(url) {
  return fetch_with_timeout(url, ROLIMONS_HTML_FETCH_INIT);
}

async function fetch_authenticated_user() {
  let response = await fetch_with_timeout(
    "https://users.roblox.com/v1/users/authenticated",
    {
      credentials: "include",
    },
  );
  if (!response.ok)
    throw new Error("Could not determine the authenticated Roblox user.");
  let data = await response.json();
  return {
    id: Number(data?.id) || 0,
    name: String(data?.name || data?.displayName || "You"),
  };
}

const trade_history_api_url = "https://nevos-extension.com/api/trades/history";
const trade_history_value_source_key = "trade_history_value_source";
const trade_analysis_api_url =
  "https://nevos-extension.com/api/tradecheck/evaluate";
const trade_history_cache_ttl_ms = 120000;
const trade_history_user_cache_ttl_ms = 6 * 60 * 60 * 1000;
const trade_history_ciiid_cache_ttl_ms = 6 * 60 * 60 * 1000;
const trade_history_thumb_cache_ttl_ms = 6 * 60 * 60 * 1000;
const trade_history_cache_max_entries = 256;
const trade_history_user_cache_max_entries = 512;
const trade_history_ciiid_cache_max_entries = 1024;
const trade_history_thumb_cache_max_entries = 2048;
const item_proofs_api_url = "https://nevos-extension.com/api/proofs/search";
const player_ad_tiers_api_url =
  "https://nevos-extension.com/api/rolimons/player-ad-tiers";

// Trade proofs where the player was sender or receiver (newest first).
async function fetch_player_proofs(name) {
  let player = String(name || "").trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(player)) {
    return { success: false, error: "Could not read this player's name." };
  }
  let cache_key = `player:${player.toLowerCase()}`;
  let cached = get_trade_history_cached_value(item_proofs_cache, cache_key);
  if (cached !== null) return cached;
  let res = await fetch_with_timeout(
    `https://nevos-extension.com/api/proofs/player/${encodeURIComponent(player)}`,
    { method: "POST", headers: nte_api_headers() },
  );
  if (!res.ok) throw new Error(`Trade lookup failed (${res.status}).`);
  let body = await parse_json_response_safe(res, "Player proofs");
  if (!body || is_nte_api_decoy_response(body))
    throw new Error("Trade lookup failed.");
  return set_trade_history_cached_value(
    item_proofs_cache,
    cache_key,
    {
      success: true,
      results: Array.isArray(body.results) ? body.results : [],
    },
    item_proofs_cache_ttl_ms,
    item_proofs_cache_max_entries,
  );
}

const player_trades_cache = new Map();
const player_trades_page_size = 20;

// RoUtility serves pictures through its own proxy; use the Roblox CDN address inside it.
function routility_picture_url(value) {
  try {
    let url = new URL(String(value || ""), "https://routility.io");
    let inner = new URL(url.searchParams.get("url") || url.href);
    return inner.protocol === "https:" && inner.hostname.endsWith(".rbxcdn.com") ? inner.href : "";
  } catch {
    return "";
  }
}

// A player's confirmed trades from RoUtility's public trade tracker, newest first, as "gave" and "got".
async function fetch_player_trades(user_id, page = 1) {
  let id = String(user_id || "").trim();
  if (!/^\d{1,15}$/.test(id)) return { success: false, error: "Could not read this player's id." };
  page = Math.max(1, Math.min(50, parseInt(page, 10) || 1));
  let use_routility = await new Promise((resolve) =>
    chrome.storage.local.get([trade_history_value_source_key], (result) =>
      resolve(result?.[trade_history_value_source_key] === "routility"),
    ),
  );
  let cache_key = `${id}:${page}:${use_routility}`;
  let cached = get_trade_history_cached_value(player_trades_cache, cache_key);
  if (cached !== null) return cached;

  let res = await fetch_with_timeout(
    `https://routility.io/web/player-trades/${id}?range=all&lopsided=show&limit=${player_trades_page_size}&page=${page}`,
    { headers: { Accept: "application/json" }, credentials: "omit" },
  );
  if (res.status === 429) throw new Error("RoUtility is busy right now. Try again in a minute.");
  if (!res.ok) throw new Error(`RoUtility answered ${res.status}.`);
  let body = await parse_json_response_safe(res, "Player trades");
  if (!Array.isArray(body?.trades)) throw new Error("RoUtility sent an answer we couldn't read.");

  let item_data = use_routility ? null : await get_cached_item_data(600000).catch(() => null);
  let side = (items) =>
    (Array.isArray(items) ? items : []).map((item) => {
      let name = String(item?.name || "").trim();
      let asset_id = normalize_trade_history_asset_id(item?.asset_id);
      let row = item_data ? get_rolimons_item(item_data, asset_id, name) : null;
      let known = Array.isArray(row);
      return {
        assetId: asset_id,
        name: name || (known ? String(row[0] || "") : ""),
        thumb: routility_picture_url(item?.thumb),
        value: Math.max(0, Number(known ? row[3] : item?.value_then) || 0),
        rap: Math.max(0, Number(known ? row[2] : item?.rap) || 0),
      };
    });
  let trades = body.trades.map((trade) => {
    let gave = side(trade?.gave);
    let got = side(trade?.got);
    return {
      timestamp: (Number(trade?.ts) || 0) * 1000,
      partner: {
        id: normalize_trade_history_asset_id(trade?.partner?.id),
        name: String(trade?.partner?.name || "").trim(),
        avatar: routility_picture_url(trade?.partner?.avatar),
      },
      gave,
      got,
      gaveTotal: get_trade_history_trade_total(gave),
      gotTotal: get_trade_history_trade_total(got),
      lopsided: trade?.lopsided === true,
    };
  });
  return set_trade_history_cached_value(
    player_trades_cache,
    cache_key,
    {
      success: true,
      trades,
      page,
      pages: Math.max(1, Number(body.meta?.pages) || 1),
      total: Math.max(trades.length, Number(body.meta?.total_range) || 0),
      isPrivate: body.meta?.private === true,
      values: use_routility || !item_data ? "routility" : "rolimons",
    },
    item_proofs_cache_ttl_ms,
    64,
  );
}

const player_ad_tiers_cache_ttl_ms = 30 * 60 * 1000;
const player_ad_tiers_cache_max_entries = 2000;
let player_ad_tiers_cache = new Map();

// Trade-ad count tier per player (0/10/100/1000/10000), the exact count when Rolimons gives one, plus inventory value.
async function fetch_player_ad_tiers(ids) {
  let list = [...new Set((ids || []).map(String))]
    .filter((id) => /^\d+$/.test(id))
    .slice(0, 30);
  // Shared by every Rolimons tab, so reloads and repeat posters don't ask the server again.
  let players = {};
  let values = {};
  // flags: "private" or "terminated" for players whose value can't be read (friends lists say so).
  let flags = {};
  let counts = {};
  let missing = [];
  for (let id of list) {
    let hit = get_trade_history_cached_value(player_ad_tiers_cache, id);
    if (!hit) {
      missing.push(id);
      continue;
    }
    players[id] = hit.tier;
    if (hit.value != null) values[id] = hit.value;
    if (hit.flag) flags[id] = hit.flag;
    if (hit.count != null) counts[id] = hit.count;
  }
  if (!missing.length) return { players, values, flags, counts };
  let res = await fetch_with_timeout(`${player_ad_tiers_api_url}?ids=${missing.join(",")}`, {
    headers: nte_api_headers(),
    cache: "no-store",
  }).catch(() => null);
  // partial: the cached players are good, the rest were not answered and should be asked again.
  if (!res?.ok) return { players, values, flags, counts, partial: true };
  let body = await parse_json_response_safe(res, "Player ad tiers").catch(() => null);
  if (!body?.ok || is_nte_api_decoy_response(body)) return { players, values, flags, counts, partial: true };
  // values: Rolimons inventory value per player (same lookup as the tier).
  for (let [id, tier] of Object.entries(body.players || {})) {
    if (!list.includes(id)) continue;
    players[id] = tier;
    let value = Number(body.values?.[id]);
    value = Number.isFinite(value) && value >= 0 ? value : null;
    if (value != null) values[id] = value;
    let flag = ["private", "terminated"].includes(body.flags?.[id]) ? body.flags[id] : "";
    if (flag) flags[id] = flag;
    let count = Number(body.counts?.[id]);
    count = Number.isSafeInteger(count) && count >= 0 ? count : null;
    if (count != null) counts[id] = count;
    if (tier == null) continue;
    set_trade_history_cached_value(
      player_ad_tiers_cache,
      id,
      { tier, value, flag, count },
      player_ad_tiers_cache_ttl_ms,
      player_ad_tiers_cache_max_entries,
    );
  }
  return { players, values, flags, counts };
}
const item_proofs_cache_ttl_ms = 10 * 60 * 1000;
const item_proofs_cache_max_entries = 256;
const item_proofs_max_results = 12;
const item_proofs_max_attachments = 4;
const item_proof_image_cache_ttl_ms = 30 * 60 * 1000;
const item_proof_image_cache_max_entries = 128;
const discord_snowflake_epoch_ms = 1420070400000;
let trade_history_api_cache = new Map();
let trade_history_user_cache = new Map();
// trade history uaid (ciiid): miss -> cached (uaid, or a clean no-uaid answer) | network error (not cached)
let trade_history_ciiid_cache = new Map();
let trade_history_thumb_cache = new Map();
let item_proofs_cache = new Map();
let item_proof_image_cache = new Map();

function trim_trade_history_cache(map, max_entries) {
  while (map.size > max_entries) {
    let first = map.keys().next();
    if (first.done) break;
    map.delete(first.value);
  }
}

function get_trade_history_cached_value(map, key) {
  let hit = map.get(key);
  if (!hit) return null;
  if ((Number(hit.expires_at) || 0) <= Date.now()) {
    map.delete(key);
    return null;
  }
  map.delete(key);
  map.set(key, hit);
  return hit.value;
}

function set_trade_history_cached_value(map, key, value, ttl_ms, max_entries) {
  map.set(key, { value, expires_at: Date.now() + ttl_ms });
  trim_trade_history_cache(map, max_entries);
  return value;
}

function normalize_trade_history_uaid(value) {
  let uaid = String(value || "").trim();
  return /^\d+$/.test(uaid) ? uaid : "";
}

function normalize_trade_history_asset_id(value) {
  let asset_id = String(value || "").trim();
  return /^\d+$/.test(asset_id) ? asset_id : "";
}

function normalize_trade_history_ciiid(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function normalize_item_proofs_search_term(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 160);
}

function parse_item_proof_timestamp_from_id(value) {
  let id = String(value || "").trim();
  if (!/^\d{17,20}$/.test(id)) return 0;
  try {
    let timestamp = Number(
      (BigInt(id) >> 22n) + BigInt(discord_snowflake_epoch_ms),
    );
    return timestamp > 1451606400000 && timestamp < 4102444800000
      ? timestamp
      : 0;
  } catch {
    return 0;
  }
}

function parse_item_proof_timestamp_from_content(content) {
  let text = String(content || "");
  let match = text.match(
    /(?:^|\n)\s*d(?:ate)?\s*:\s*([0-9]{1,2}[\/.-][0-9]{1,2}[\/.-][0-9]{2,4})(?:\s|$)/i,
  );
  if (!match) return 0;
  let parts = match[1].split(/[\/.-]/).map((part) => Number(part));
  if (
    parts.length !== 3 ||
    parts.some((part) => !Number.isFinite(part) || part <= 0)
  )
    return 0;
  let [first, second, year] = parts;
  if (year < 100) year += year < 70 ? 2000 : 1900;
  let month = first;
  let day = second;
  if (first > 12 && second <= 12) {
    month = second;
    day = first;
  } else if (second > 12 && first <= 12) {
    month = first;
    day = second;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) return 0;
  let timestamp = new Date(year, month - 1, day, 12, 0, 0, 0).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function normalize_item_proof_result(raw) {
  let attachments = Array.isArray(raw?.attachments)
    ? raw.attachments
        .map((entry) => String(entry || "").trim())
        .filter((entry) => /^https:\/\/[^ ]+/i.test(entry))
    : [];
  let api_timestamp = Number(raw?.timestamp || 0);
  let timestamp =
    (Number.isFinite(api_timestamp) && api_timestamp > 0 ? api_timestamp : 0) ||
    parse_item_proof_timestamp_from_id(raw?.id) ||
    parse_item_proof_timestamp_from_content(raw?.content);
  return {
    id: String(raw?.id || ""),
    content: String(raw?.content || "").trim(),
    attachments: attachments.slice(0, item_proofs_max_attachments),
    attachmentCount: attachments.length,
    timestamp,
  };
}

function normalize_item_proof_image_url(value) {
  let url = String(value || "").trim();
  return /^https:\/\/nevos-extension\.com\/api\/proofs\/images\/[0-9]{5,32}$/i.test(
    url,
  )
    ? url
    : "";
}

function base64_from_uint8(bytes) {
  let chunk_size = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk_size) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + chunk_size),
    );
  }
  return btoa(binary);
}

async function fetch_item_proofs_api(search_term) {
  let normalized_term = normalize_item_proofs_search_term(search_term);
  if (!normalized_term) {
    return {
      searchTerm: "",
      itemId: "",
      itemName: "",
      acronym: "",
      count: 0,
      results: [],
    };
  }

  let cache_key = normalized_term.toLowerCase();
  let cached = get_trade_history_cached_value(item_proofs_cache, cache_key);
  if (cached !== null) return cached;

  let response = await fetch_with_timeout(
    `${item_proofs_api_url}/${encodeURIComponent(normalized_term)}`,
    {
      method: "POST",
      headers: nte_api_headers({ "Content-Type": "application/json" }),
    },
  );

  let normalized = {
    searchTerm: normalized_term,
    itemId: "",
    itemName: "",
    acronym: "",
    count: 0,
    results: [],
  };

  if (response.status === 404) {
    return set_trade_history_cached_value(
      item_proofs_cache,
      cache_key,
      normalized,
      item_proofs_cache_ttl_ms,
      item_proofs_cache_max_entries,
    );
  }

  if (!response.ok) {
    throw new Error(`Proof search failed (${response.status}).`);
  }

  let data = await response.json().catch(() => null);
  if (!data || typeof data !== "object") {
    throw new Error("Proof search returned invalid data.");
  }
  if (is_nte_api_decoy_response(data)) {
    throw new Error("Proof search returned an invalid response.");
  }

  let results = Array.isArray(data.results)
    ? data.results.map(normalize_item_proof_result)
    : [];
  results.sort(
    (a, b) =>
      (Number(b?.timestamp) || 0) - (Number(a?.timestamp) || 0) ||
      String(b?.id || "").localeCompare(String(a?.id || "")),
  );
  normalized = {
    searchTerm: String(data.search_term || normalized_term),
    itemId: normalize_trade_history_asset_id(data.item_id),
    itemName: normalize_item_proofs_search_term(data.item_name),
    acronym: normalize_item_proofs_search_term(data.acronym),
    count: Math.max(Number(data.count || 0), results.length),
    results: results.slice(0, item_proofs_max_results),
  };

  return set_trade_history_cached_value(
    item_proofs_cache,
    cache_key,
    normalized,
    item_proofs_cache_ttl_ms,
    item_proofs_cache_max_entries,
  );
}

async function get_item_proofs(message) {
  let item_name = normalize_item_proofs_search_term(message?.itemName);
  let asset_id = normalize_trade_history_asset_id(message?.assetId);
  let candidates = [];

  // Prefer asset id so Rolimons meta resolves to the canonical name + acronym.
  if (asset_id) candidates.push({ term: asset_id, mode: "asset" });
  if (item_name && item_name !== asset_id)
    candidates.push({ term: item_name, mode: "name" });
  if (!candidates.length) {
    return {
      success: false,
      error: "Missing item name or asset id.",
    };
  }

  let best_empty = null;
  let last_error = "";

  for (let candidate of candidates) {
    try {
      let data = await fetch_item_proofs_api(candidate.term);
      let response = {
        success: true,
        source: "nevos-extension",
        searchMode: candidate.mode,
        searchTerm: data.searchTerm || candidate.term,
        itemId: data.itemId || asset_id,
        itemName: data.itemName || item_name,
        acronym: data.acronym || "",
        count: Number(data.count || 0),
        results: Array.isArray(data.results) ? data.results : [],
      };
      if (response.results.length > 0) return response;
      if (!best_empty) best_empty = response;
      // Asset id already resolved to the same name/acronym tokens — don't
      // burn another search request for an identical empty result.
      if (
        candidate.mode === "asset" &&
        (data.itemName || data.acronym || data.itemId)
      )
        break;
    } catch (err) {
      last_error = err?.message || "Proofs could not be loaded right now.";
    }
  }

  return (
    best_empty || {
      success: false,
      error: last_error || "Proofs could not be loaded right now.",
    }
  );
}

function sniff_image_mime(bytes) {
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    return "image/gif";
  }
  return "";
}

async function fetch_item_proof_image_data(url) {
  let normalized_url = normalize_item_proof_image_url(url);
  if (!normalized_url) {
    throw new Error("Invalid proof image url.");
  }

  let cached = get_trade_history_cached_value(
    item_proof_image_cache,
    normalized_url,
  );
  if (cached !== null) return cached;

  let response = await fetch_with_timeout(normalized_url, {
    headers: nte_api_headers({
      Accept: "image/*,*/*;q=0.8",
    }),
  });

  if (!response.ok) {
    throw new Error(`Proof image failed (${response.status}).`);
  }

  let bytes = new Uint8Array(await response.arrayBuffer());
  let content_type = String(response.headers.get("content-type") || "")
    .split(";")[0]
    .trim();
  let sniffed = sniff_image_mime(bytes);
  if (!/^image\//i.test(content_type)) {
    content_type = sniffed || "image/jpeg";
  } else if (sniffed && content_type !== sniffed) {
    // Prefer magic-byte type when the CDN lies (e.g. octet-stream / wrong jpeg).
    content_type = sniffed;
  }
  let data_url = `data:${content_type};base64,${base64_from_uint8(bytes)}`;
  return set_trade_history_cached_value(
    item_proof_image_cache,
    normalized_url,
    data_url,
    item_proof_image_cache_ttl_ms,
    item_proof_image_cache_max_entries,
  );
}

async function get_item_proof_images(message) {
  let attachments = Array.isArray(message?.attachments)
    ? message.attachments
        .map(normalize_item_proof_image_url)
        .filter(Boolean)
        .slice(0, item_proofs_max_attachments)
    : [];

  if (!attachments.length) {
    return {
      success: false,
      error: "Missing proof image urls.",
    };
  }

  let images = await Promise.all(
    attachments.map(async (source_url) => {
      try {
        return {
          sourceUrl: source_url,
          dataUrl: await fetch_item_proof_image_data(source_url),
        };
      } catch (err) {
        return {
          sourceUrl: source_url,
          dataUrl: "",
          error: err?.message || "Could not load proof image.",
        };
      }
    }),
  );

  return {
    success: true,
    images,
  };
}

function resolve_trade_history_item_asset_id(raw_item) {
  return normalize_trade_history_asset_id(
    raw_item?.assetId ??
      raw_item?.asset_id ??
      raw_item?.targetId ??
      raw_item?.itemTarget?.targetId ??
      raw_item?.asset?.id ??
      raw_item?.item?.id,
  );
}

function extract_trade_history_uaid_from_url(value) {
  let match = String(value || "").match(/\/uaid\/(\d+)(?:[/?#]|$)/i);
  return normalize_trade_history_uaid(match?.[1] || "");
}

async function resolve_trade_history_uaid_from_ciiid(ciiid) {
  let key = normalize_trade_history_ciiid(ciiid);
  if (!key) return "";

  let cached = get_trade_history_cached_value(trade_history_ciiid_cache, key);
  if (cached !== null) return cached;

  let url = `https://www.rolimons.com/ciiid/${encodeURIComponent(key)}`;
  let uaid = "";
  let failed = false;

  if (rolimons_backing_off()) return "";
  let ran = await rolimons_queue(async () => {
    try {
      let response = await fetch_with_timeout(url, {
        ...ROLIMONS_HTML_FETCH_INIT,
        redirect: "manual",
      });
      uaid =
        extract_trade_history_uaid_from_url(
          response.headers.get("location") || "",
        ) || extract_trade_history_uaid_from_url(response.url || "");
    } catch {
      failed = true;
    }

    if (!uaid && !rolimons_backing_off()) {
      try {
        let response = await fetch_rolimons_html(url);
        // A blocked or failed page is not a "no uaid" answer; don't cache it.
        if (response.status === 403 || response.status === 429 || response.status >= 500)
          failed = true;
        uaid =
          extract_trade_history_uaid_from_url(response.url || "") ||
          extract_trade_history_uaid_from_url(
            response.headers.get("location") || "",
          );
        // The redirect lands on /uaid/…, which Rolimons keeps behind a Cloudflare challenge (403).
        // With the UAID already in that URL the lookup worked, so it is not a reason to back off.
        if (!uaid || response.status !== 403) rolimons_note(response.status);
      } catch {
        failed = true;
      }
    }
    return true;
  });

  // Not run (a back-off started while queued) or failed: not a "no uaid" answer.
  if (ran === null || (!uaid && failed)) return "";
  if (!uaid && rolimons_backing_off()) return "";
  return set_trade_history_cached_value(
    trade_history_ciiid_cache,
    key,
    uaid,
    trade_history_ciiid_cache_ttl_ms,
    trade_history_ciiid_cache_max_entries,
  );
}

function normalize_trade_history_items(raw_items) {
  let items = [];
  let seen = new Set();
  for (let item of Array.isArray(raw_items) ? raw_items : []) {
    let uaid =
      normalize_trade_history_uaid(item?.userAssetId) ||
      normalize_trade_history_uaid(item?.uaid) ||
      normalize_trade_history_uaid(item?.userAsset?.userAssetId) ||
      normalize_trade_history_uaid(item?.userAsset?.id);
    let ciiid = normalize_trade_history_ciiid(item?.ciiid);
    let asset_id = resolve_trade_history_item_asset_id(item);
    let dedupe_key = ciiid
      ? `ciiid:${ciiid}`
      : uaid
        ? `uaid:${uaid}`
        : `missing:${String(item?.name || "")}`;
    if (seen.has(dedupe_key)) continue;
    seen.add(dedupe_key);
    items.push({
      name: String(item?.name || "Unknown Item"),
      thumb: String(item?.thumb || ""),
      ciiid,
      uaid,
      assetId: asset_id,
    });
  }
  return items;
}

function merge_trade_history_items_by_asset(items) {
  let out = [];
  let by_key = new Map();

  for (let item of Array.isArray(items) ? items : []) {
    let asset_id = normalize_trade_history_asset_id(item?.assetId);
    let key =
      asset_id ||
      `missing:${String(item?.name || "")}|${String(item?.thumb || "")}`;
    let existing = by_key.get(key);
    if (existing) {
      existing.tradeItemCount += 1;
      if (!existing.assetId) existing.assetId = asset_id;
      if (!existing.uaid && item?.uaid)
        existing.uaid = normalize_trade_history_uaid(item.uaid);
      if (!existing.ciiid && item?.ciiid)
        existing.ciiid = normalize_trade_history_ciiid(item.ciiid);
      continue;
    }
    let next = {
      ...item,
      assetId: asset_id,
      tradeItemCount: 1,
    };
    by_key.set(key, next);
    out.push(next);
  }

  return out;
}

async function resolve_trade_history_items_uaids(items) {
  return Promise.all(
    (Array.isArray(items) ? items : []).map(async (item) => {
      if (item?.uaid) return item;
      if (!item?.ciiid) return item;
      let resolved_uaid = await resolve_trade_history_uaid_from_ciiid(
        item.ciiid,
      ).catch(() => "");
      return resolved_uaid ? { ...item, uaid: resolved_uaid } : item;
    }),
  );
}

function normalize_trade_history_trade_items(raw_items, use_routility = false) {
  let items = [];
  for (let item of Array.isArray(raw_items) ? raw_items : []) {
    let asset_id = normalize_trade_history_asset_id(
      item?.asset_id ?? item?.assetId,
    );
    if (!asset_id) continue;
    items.push({
      assetId: asset_id,
      uaid: normalize_trade_history_uaid(item?.uaid),
      value: Math.max(0, parseInt((use_routility ? item?.value_routility : item?.value) ?? 0, 10) || 0),
      rap: Math.max(0, parseInt((use_routility ? item?.rap_routility : item?.rap) ?? 0, 10) || 0),
    });
  }
  return items;
}

function get_trade_history_item_name(item_data, asset_id) {
  let row = get_rolimons_item(item_data, asset_id, "");
  return Array.isArray(row) && row[0] ? String(row[0]) : `Asset ${asset_id}`;
}

function is_usable_trade_history_thumb_url(url) {
  let image_url = String(url || "").trim();
  return (
    !!image_url && !/\/(BrokenImage|UnknownImage)\//i.test(image_url)
  );
}

function classify_trade_history_thumb_id(asset_id, item_data, face_map) {
  let key = String(asset_id || "").trim();
  let target =
    typeof RolimonsItemDetails !== "undefined" &&
    RolimonsItemDetails.resolve_roblox_catalog_target
      ? RolimonsItemDetails.resolve_roblox_catalog_target(
          item_data,
          key,
          face_map,
        )
      : null;
  if (target?.isBundle && target.id)
    return { original: key, fetchId: String(target.id), isBundle: true };
  if (item_data?.bundleIds?.[key])
    return { original: key, fetchId: key, isBundle: true };
  return { original: key, fetchId: key, isBundle: false };
}

async function fetch_trade_history_thumb_chunk(ids, is_bundle) {
  let out = {};
  let chunk = [
    ...new Set((ids || []).map(normalize_trade_history_asset_id).filter(Boolean)),
  ];
  if (!chunk.length) return out;
  try {
    let response = await fetch_with_timeout(
      is_bundle
        ? `https://thumbnails.roblox.com/v1/bundles/thumbnails?bundleIds=${chunk.join(",")}&size=150x150&format=Png&isCircular=false`
        : `https://thumbnails.roblox.com/v1/assets?assetIds=${chunk.join(",")}&size=150x150&format=Png&isCircular=false`,
      {
        cache: "no-store",
        credentials: "omit",
      },
    );
    let payload = await parse_json_response_safe(
      response,
      is_bundle ? "Roblox bundle thumbnails" : "Roblox asset thumbnails",
    );
    for (let row of payload?.data || []) {
      let target_id = normalize_trade_history_asset_id(row?.targetId);
      let image_url = String(row?.imageUrl || "").trim();
      if (!target_id || !is_usable_trade_history_thumb_url(image_url)) continue;
      out[target_id] = image_url;
    }
  } catch {}
  return out;
}

async function fetch_trade_history_asset_thumbnails(asset_ids) {
  let out = {};
  let wanted = [
    ...new Set(
      (asset_ids || []).map(normalize_trade_history_asset_id).filter(Boolean),
    ),
  ];
  let missing = [];

  for (let asset_id of wanted) {
    let cached = get_trade_history_cached_value(
      trade_history_thumb_cache,
      asset_id,
    );
    if (is_usable_trade_history_thumb_url(cached)) out[asset_id] = cached;
    else missing.push(asset_id);
  }
  if (!missing.length) return out;

  let item_data = await get_cached_item_data(600000).catch(() => null);
  let face_map = await fetch_rolimons_player_face_map().catch(() => ({}));
  let classified = missing.map((id) =>
    classify_trade_history_thumb_id(id, item_data, face_map),
  );
  let fetch_to_originals = {};
  let asset_fetch_ids = [];
  let bundle_fetch_ids = [];
  for (let row of classified) {
    (row.isBundle ? bundle_fetch_ids : asset_fetch_ids).push(row.fetchId);
    if (!fetch_to_originals[row.fetchId]) fetch_to_originals[row.fetchId] = [];
    if (!fetch_to_originals[row.fetchId].includes(row.original))
      fetch_to_originals[row.fetchId].push(row.original);
  }

  function remember_thumb(original, image_url) {
    if (!original || !is_usable_trade_history_thumb_url(image_url)) return;
    if (out[original]) return;
    out[original] = image_url;
    set_trade_history_cached_value(
      trade_history_thumb_cache,
      original,
      image_url,
      trade_history_thumb_cache_ttl_ms,
      trade_history_thumb_cache_max_entries,
    );
  }

  async function apply_fetched(fetched) {
    for (let [fetch_id, image_url] of Object.entries(fetched || {})) {
      let originals = fetch_to_originals[fetch_id] || [fetch_id];
      for (let original of originals) remember_thumb(original, image_url);
    }
  }

  async function fetch_kind(ids, is_bundle) {
    let list = [
      ...new Set((ids || []).map(normalize_trade_history_asset_id).filter(Boolean)),
    ];
    for (let i = 0; i < list.length; i += 50) {
      await apply_fetched(
        await fetch_trade_history_thumb_chunk(list.slice(i, i + 50), is_bundle),
      );
    }
  }

  await Promise.all([
    fetch_kind(asset_fetch_ids, false),
    fetch_kind(bundle_fetch_ids, true),
  ]);

  let leftover = missing.filter(
    (id) => !is_usable_trade_history_thumb_url(out[id]),
  );
  if (leftover.length) {
    let retry_assets = [];
    let retry_bundles = [];
    for (let id of leftover) {
      let row = classified.find((entry) => entry.original === id);
      let fetch_id = row?.fetchId || id;
      if (!fetch_to_originals[id]) fetch_to_originals[id] = [];
      if (!fetch_to_originals[id].includes(id)) fetch_to_originals[id].push(id);
      if (row?.isBundle) retry_assets.push(id);
      else retry_bundles.push(fetch_id === id ? id : fetch_id);
      if (fetch_id !== id) {
        if (!fetch_to_originals[fetch_id]) fetch_to_originals[fetch_id] = [];
        if (!fetch_to_originals[fetch_id].includes(id))
          fetch_to_originals[fetch_id].push(id);
      }
    }
    await Promise.all([
      fetch_kind(retry_assets, false),
      fetch_kind(retry_bundles, true),
    ]);
  }

  return out;
}

function enrich_trade_history_trade_item(item, item_data, thumb_map) {
  let asset_id = normalize_trade_history_asset_id(item?.assetId);
  let value = Math.max(0, parseInt(item?.value ?? 0, 10) || 0);
  let rap = Math.max(0, parseInt(item?.rap ?? 0, 10) || 0);
  return {
    assetId: asset_id,
    uaid: normalize_trade_history_uaid(item?.uaid),
    name: get_trade_history_item_name(item_data, asset_id),
    thumb: String(thumb_map?.[asset_id] || ""),
    value,
    rap,
  };
}

function get_trade_history_trade_total(items) {
  let total = 0;
  for (let item of Array.isArray(items) ? items : []) {
    total += Math.max(0, Number(item?.value) || Number(item?.rap) || 0);
  }
  return total;
}

async function resolve_trade_history_trade_map(raw_trades, use_routility = false) {
  let trades = {};
  let asset_ids = [];

  for (let [trade_id, trade] of Object.entries(raw_trades || {})) {
    let offer = normalize_trade_history_trade_items(trade?.offer, use_routility);
    let request = normalize_trade_history_trade_items(trade?.request, use_routility);
    trades[String(trade_id)] = {
      tradeId: Number(trade?.trade_id || trade_id) || 0,
      offer,
      request,
    };
    for (let item of offer) asset_ids.push(item.assetId);
    for (let item of request) asset_ids.push(item.assetId);
  }

  if (!Object.keys(trades).length) return {};

  let [item_data, thumb_map] = await Promise.all([
    get_cached_item_data(600000).catch(() => null),
    fetch_trade_history_asset_thumbnails(asset_ids).catch(() => ({})),
  ]);

  let out = {};
  for (let [trade_id, trade] of Object.entries(trades)) {
    let offer = trade.offer.map((item) =>
      enrich_trade_history_trade_item(item, item_data, thumb_map),
    );
    let request = trade.request.map((item) =>
      enrich_trade_history_trade_item(item, item_data, thumb_map),
    );
    out[trade_id] = {
      tradeId: trade.tradeId,
      offer,
      request,
      offerTotal: get_trade_history_trade_total(offer),
      requestTotal: get_trade_history_trade_total(request),
    };
  }

  return out;
}

async function fetch_trade_history_api(query, limit = 6) {
  let mode = query?.mode === "asset" ? "asset" : "uaid";
  let normalizer =
    mode === "asset"
      ? normalize_trade_history_asset_id
      : normalize_trade_history_uaid;
  let values =
    mode === "asset" ? (query?.assetIds ?? query?.asset_ids) : query?.uaids;
  let normalized_values = [
    ...new Set((values || []).map(normalizer).filter(Boolean)),
  ].slice(0, 8);
  if (!normalized_values.length)
    return { ok: true, items: [], generated_at: Date.now(), trades: {} };

  let safe_limit = Math.max(1, Math.min(20, Number(limit) || 6));
  let ciiid = mode === "asset" ? normalize_trade_history_ciiid(query?.ciiid || "") : "";
  let cache_key = `${mode}:${normalized_values.join(",")}|${safe_limit}${ciiid ? `|ciiid:${ciiid}` : ""}`;
  let cached = get_trade_history_cached_value(
    trade_history_api_cache,
    cache_key,
  );
  if (cached) return cached;

  let url = new URL(trade_history_api_url);
  url.searchParams.set(
    mode === "asset" ? "asset_ids" : "uaids",
    normalized_values.join(","),
  );
  url.searchParams.set("limit", String(safe_limit));
  if (ciiid) url.searchParams.set("ciiid", ciiid);

  let response = await fetch_with_timeout(url.toString(), {
    headers: nte_api_headers(),
    cache: "no-store",
    credentials: "omit",
  });
  let payload = await parse_json_response_safe(response, "NTE trade history");

  if (response.status === 429) {
    let retry_after = parse_trade_api_header_number(response, "retry-after");
    let wait_seconds =
      retry_after !== null ? Math.max(1, Math.ceil(retry_after)) : 60;
    throw new Error(
      `Trade history is rate limited right now. Try again in about ${wait_seconds}s.`,
    );
  }
  if (is_nte_api_decoy_response(payload) || !payload?.ok) {
    throw new Error(
      payload?.error && !is_nte_api_decoy_response(payload)
        ? payload.error
        : response.ok
          ? "Could not load trade history right now."
          : `Trade history API returned ${response.status}.`,
    );
  }

  return set_trade_history_cached_value(
    trade_history_api_cache,
    cache_key,
    payload,
    trade_history_cache_ttl_ms,
    trade_history_cache_max_entries,
  );
}

function normalize_trade_analysis_item_ids(raw_items) {
  return (Array.isArray(raw_items) ? raw_items : [])
    .map(
      (item) =>
        parseInt(item?.asset_id ?? item?.assetId ?? item?.id ?? item, 10) || 0,
    )
    .filter((id) => id > 0)
    .slice(0, 4);
}

function normalize_trade_analysis_robux(value) {
  let parsed = parseInt(value, 10) || 0;
  return Math.max(0, Math.min(1000000000, parsed));
}

function normalize_trade_analysis_direction(value) {
  let direction = String(value || "").toLowerCase();
  return ["inbound", "outbound"].includes(direction) ? direction : "";
}

async function evaluate_trade_analysis(message) {
  let direction = normalize_trade_analysis_direction(message?.direction);
  let body = {
    give_item_ids: normalize_trade_analysis_item_ids(message?.give_item_ids),
    receive_item_ids: normalize_trade_analysis_item_ids(
      message?.receive_item_ids,
    ),
    give_robux: normalize_trade_analysis_robux(message?.give_robux),
    receive_robux: normalize_trade_analysis_robux(message?.receive_robux),
    engine: "v5",
  };
  if (direction) body.direction = direction;
  if (!body.give_item_ids.length && body.give_robux <= 0)
    throw new Error("Could not read what you give from this trade.");
  if (!body.receive_item_ids.length && body.receive_robux <= 0)
    throw new Error("Could not read what you receive from this trade.");

  let response;
  try {
    response = await fetch_with_timeout(
      trade_analysis_api_url,
      {
        method: "POST",
        headers: nte_api_headers({ "Content-Type": "application/json" }),
        body: JSON.stringify(body),
        cache: "no-store",
        credentials: "omit",
      },
      35000,
    );
  } catch (err) {
    if (err?.name === "TimeoutError")
      throw new Error("Trade analysis took too long. Try again.");
    throw err;
  }
  let text = await response.text().catch(() => "");
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {}

  if (response.status === 429) {
    let retry_after = parse_trade_api_header_number(response, "retry-after");
    let wait_seconds =
      retry_after !== null ? Math.max(1, Math.ceil(retry_after)) : 60;
    throw new Error(
      `Trade analysis is rate limited right now. Try again in about ${wait_seconds}s.`,
    );
  }
  if (
    is_nte_api_decoy_response(payload) ||
    (payload?.ok && !payload?.result)
  ) {
    throw new Error("Trade analysis is down for a bit and will be back soon.");
  }
  if (!response.ok || !payload?.ok) {
    let api_error = String(payload?.error || "").trim();
    if (
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504 ||
      /unavailable|returned an error|returned \d+/i.test(api_error)
    ) {
      throw new Error(
        "Trade analysis is down for a bit and will be back soon.",
      );
    }
    throw new Error(
      api_error || "Trade analysis is down for a bit and will be back soon.",
    );
  }

  return { success: true, ...payload };
}

function get_cached_trade_history_user(user_id) {
  let key = String(user_id || "");
  return key
    ? get_trade_history_cached_value(trade_history_user_cache, key)
    : null;
}

function set_cached_trade_history_user(user) {
  let id = String(user?.id || "");
  if (!id) return;
  set_trade_history_cached_value(
    trade_history_user_cache,
    id,
    user,
    trade_history_user_cache_ttl_ms,
    trade_history_user_cache_max_entries,
  );
}

async function resolve_trade_history_users(user_ids) {
  let out = {};
  let missing = [];

  for (let id of [
    ...new Set(
      (user_ids || []).map((x) => String(x || "").trim()).filter(Boolean),
    ),
  ]) {
    let numeric_id = Number(id);
    if (!(numeric_id > 0)) continue;
    let cached = get_cached_trade_history_user(id);
    if (cached) {
      out[id] = cached;
    } else {
      missing.push(numeric_id);
    }
  }

  if (missing.length) {
    let response = await fetch_with_timeout("https://users.roblox.com/v1/users", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userIds: missing,
        excludeBannedUsers: false,
      }),
      credentials: "omit",
    });
    let payload = await parse_json_response_safe(response, "Roblox user batch");
    for (let row of payload?.data || []) {
      let user = {
        id: String(row?.id || ""),
        name: String(row?.name || ""),
        display_name: String(row?.displayName || row?.name || ""),
      };
      if (!user.id) continue;
      set_cached_trade_history_user(user);
      out[user.id] = user;
    }
  }

  return out;
}

function get_trade_history_display_name(user_map, user_id, fallback_name = "") {
  let named = String(fallback_name || "").trim();
  if (named) return named;
  let key = String(user_id || "").trim();
  if (!key) return "";
  let user = user_map?.[key];
  return String(user?.name || user?.display_name || "").trim() || (/^\d+$/.test(key) ? `User ${key}` : key);
}

async function get_trade_history(message) {
  let scope = message?.scope === "asset" ? "asset" : "uaid";
  let items = normalize_trade_history_items(message?.offerItems);
  if (!items.length) {
    throw new Error("Could not read the trade items for this row.");
  }

  if (scope === "asset") {
    items = merge_trade_history_items_by_asset(items);
  } else {
    items = await resolve_trade_history_items_uaids(items);
  }

  // Recent item history now comes from Void itemtrades (asset-level).
  let asset_ids = [
    ...new Set(items.map((item) => item.assetId).filter(Boolean)),
  ];
  let ciiid = normalize_trade_history_ciiid(message?.ciiid || "");
  if (scope === "uaid" && !ciiid) {
    ciiid = [...new Set(items.map((item) => item.ciiid).filter(Boolean))]
      .join(",")
      .toLowerCase();
  }
  // Void keys dynamic heads by their classic face id, not the bundle id.
  let face_map = await fetch_rolimons_player_face_map().catch(() => ({}));
  let bundle_by_face = {};
  let query_ids = asset_ids.map((id) => {
    let face = Object.keys(face_map).find(
      (key) => String(face_map[key]) === String(id),
    );
    if (!face) return id;
    bundle_by_face[face] = id;
    return face;
  });
  let payload = query_ids.length
    ? await fetch_trade_history_api(
        { mode: "asset", asset_ids: query_ids, ciiid },
        message?.limit || 6,
      )
    : { ok: true, items: [], trades: {} };
  let by_asset = {};

  for (let item of payload?.items || []) {
    let asset_id = normalize_trade_history_asset_id(
      item?.asset_id ?? item?.assetId,
    );
    if (!asset_id) continue;
    by_asset[bundle_by_face[asset_id] || asset_id] = item;
  }

  let user_ids = [];
  for (let item of payload?.items || []) {
    for (let entry of item?.history || []) {
      user_ids.push(
        entry?.offerer_id,
        entry?.requester_id,
        entry?.owner_before_id,
        entry?.owner_after_id,
      );
    }
  }

  let user_map = await resolve_trade_history_users(user_ids).catch(() => ({}));
  // The server sends today's Rolimons values plus RoUtility's values from the time of each trade.
  let has_value_choice = String(payload?.values || "") === "rolimons";
  let stored_source = has_value_choice
    ? await new Promise((resolve) =>
        chrome.storage.local.get([trade_history_value_source_key], (result) =>
          resolve(result?.[trade_history_value_source_key]),
        ),
      )
    : "";
  let use_routility = stored_source === "routility";
  let trade_map = await resolve_trade_history_trade_map(
    payload?.trades || {},
    use_routility,
  ).catch(() => ({}));

  function map_history_rows(history_item) {
    let history_rows = Array.isArray(history_item?.history)
      ? history_item.history
      : [];
    return history_rows.map((entry) => {
      let offerer_name = String(
        entry?.offerer_name || entry?.offererName || "",
      ).trim();
      let requester_name = String(
        entry?.requester_name || entry?.requesterName || "",
      ).trim();
      let owner_before_name = String(
        entry?.owner_before_name || entry?.ownerBeforeName || "",
      ).trim();
      let owner_after_name = String(
        entry?.owner_after_name || entry?.ownerAfterName || "",
      ).trim();
      let offerer_id = String(entry?.offerer_id || entry?.offererId || "").trim();
      let requester_id = String(
        entry?.requester_id || entry?.requesterId || "",
      ).trim();
      let owner_before_id = String(
        entry?.owner_before_id || entry?.ownerBeforeId || "",
      ).trim();
      let owner_after_id = String(
        entry?.owner_after_id || entry?.ownerAfterId || "",
      ).trim();
      let offerer_label = get_trade_history_display_name(
        user_map,
        offerer_id,
        offerer_name,
      );
      let requester_label = get_trade_history_display_name(
        user_map,
        requester_id,
        requester_name,
      );
      let owner_before_label = get_trade_history_display_name(
        user_map,
        owner_before_id,
        owner_before_name || offerer_name,
      );
      let owner_after_label = get_trade_history_display_name(
        user_map,
        owner_after_id,
        owner_after_name || requester_name,
      );
      return {
        tradeId: Number(entry?.trade_id || 0),
        timestamp: Number(entry?.timestamp || 0),
        side: String(entry?.side || ""),
        kind: String(entry?.kind || ""),
        // Void only returns usernames (no Roblox ids). Keep numeric ids when
        // present; otherwise stash the username so older UI still has a label.
        offererId: offerer_id || offerer_label,
        requesterId: requester_id || requester_label,
        ownerBeforeId: owner_before_id || owner_before_label,
        ownerAfterId: owner_after_id || owner_after_label,
        copyCount: Math.max(1, Number(entry?.copy_count || 0)),
        offererName: offerer_label || "Unknown",
        requesterName: requester_label || "Unknown",
        ownerBeforeName: owner_before_label || "Unknown",
        ownerAfterName: owner_after_label || "Unknown",
        trade: trade_map[String(entry?.trade_id || "")] || null,
      };
    });
  }

  return {
    success: true,
    scope,
    generatedAt: Number(payload?.generated_at) || Date.now(),
    source: String(payload?.source || ""),
    valueSource: has_value_choice ? (use_routility ? "routility" : "rolimons") : "",
    items: items.map((item) => {
      let history_item = item.assetId ? by_asset[item.assetId] : null;
      return {
        name: item.name,
        thumb: item.thumb,
        ciiid: item.ciiid,
        uaid: item.uaid,
        assetId: item.assetId,
        tradeItemCount: Number(item.tradeItemCount || 1),
        missingAssetId: !item.assetId,
        // The server matches copies by ciiid, so a copy without a UAID is still identified.
        missingUaid: scope !== "asset" && !item.uaid && !item.ciiid,
        known: scope !== "asset" ? !!(item.uaid || item.ciiid) : undefined,
        tradeCount: Number(history_item?.trade_count || 0),
        history: map_history_rows(history_item),
      };
    }),
  };
}

async function send_test_webhook_notification(webhook_override = null) {
  let settings = webhook_override || (await get_inbound_trade_webhook_settings());
  if (!settings?.webhook_url) {
    return {
      ok: false,
      error: "No webhook URL configured. Enter your Discord webhook URL first.",
    };
  }

  let my_user_id = 0;
  let my_name = "You";
  try {
    let user = await get_authenticated_user_cached();
    my_user_id = Number(user?.id) || 0;
    my_name = String(user?.name || "You").trim() || "You";
  } catch {}

  let demo_detail = {
    id: 999999,
    user: {
      id: 12345,
      name: "TestUser",
      displayName: "Test User",
    },
    status: "Open",
    tradeType: "inbound",
    offers: [
      {
        user: {
          id: my_user_id,
          name: my_name,
          displayName: my_name,
        },
        robux: 10000,
        userAssets: [
          {
            assetId: 250394771,
            name: "Green Sidewinder",
            itemType: "Asset",
            recentAveragePrice: 2333,
          },
          {
            assetId: 250394771,
            name: "Green Sidewinder",
            itemType: "Asset",
            recentAveragePrice: 2333,
          },
          {
            assetId: 250394771,
            name: "Green Sidewinder",
            itemType: "Asset",
            recentAveragePrice: 2333,
          },
        ],
      },
      {
        user: {
          id: 12345,
          name: "TestUser",
          displayName: "Test User",
        },
        robux: 10000,
        userAssets: [
          {
            assetId: 250394771,
            name: "Green Sidewinder",
            itemType: "Asset",
            recentAveragePrice: 2333,
            serialNumber: 42,
          },
          {
            assetId: 250394771,
            name: "Green Sidewinder",
            itemType: "Asset",
            recentAveragePrice: 2333,
            serialNumber: 187,
          },
          {
            assetId: 250394771,
            name: "Green Sidewinder",
            itemType: "Asset",
            recentAveragePrice: 2333,
          },
        ],
      },
    ],
  };

  let trade = {
    id: demo_detail.id,
    user: demo_detail.user,
    status: demo_detail.status,
    created: Date.now(),
  };

  try {
    demo_detail = await get_priced_cached_trade(demo_detail);
  } catch {}

  let trade_stats = null;
  try {
    trade_stats = await get_trade_notification_value_stats(
      demo_detail,
      my_user_id,
    );
  } catch {}

  let sent;
  try {
    sent = await send_inbound_trade_webhook_notification(
      trade,
      demo_detail,
      trade_stats,
      my_user_id,
      settings,
    );
  } catch (error) {
    return {
      ok: false,
      error: `Send failed: ${error?.message || String(error)}`,
    };
  }
  if (sent && !sent.ok) {
    let status = Number(sent.status) || 0;
    let error = sent.timed_out
      ? "Discord didn't answer in time. The test message may still arrive."
      : status === 429
        ? "Discord is rate limiting this webhook. Try again in a minute."
        : status === 401 || status === 403 || status === 404
          ? `Discord rejected the webhook (HTTP ${status}). Check the webhook URL.`
          : status
            ? `Discord returned HTTP ${status}.`
            : "Couldn't reach Discord. Check your connection and try again.";
    return { ok: false, error };
  }

  return { ok: true };
}

// rolimons lane: open -> backing off after Rolimons answers 429/403 (60 s, doubling to 10 min) -> open.
// Player and UAID lookups run one at a time, >= 300 ms apart: a 400-row trade list used to fire them
// all at once and get the user's IP banned by Rolimons (Cloudflare 1015).
let rolimons_lane = Promise.resolve();
let rolimons_lane_last_at = 0;
let rolimons_backoff_until = 0;
let rolimons_backoff_ms = 0;
const rolimons_lane_gap_ms = 300;

function rolimons_backing_off() {
  return Date.now() < rolimons_backoff_until;
}

function rolimons_note(status) {
  if (status === 429 || status === 403) {
    rolimons_backoff_ms = Math.min(10 * 60 * 1000, rolimons_backoff_ms ? rolimons_backoff_ms * 2 : 60 * 1000);
    rolimons_backoff_until = Date.now() + rolimons_backoff_ms;
  } else if (status >= 200 && status < 400) {
    rolimons_backoff_ms = 0;
  }
}

// Runs fn in the lane; resolves null without calling it if a back-off started while it waited.
function rolimons_queue(fn) {
  let task = rolimons_lane.then(async () => {
    if (rolimons_backing_off()) return null;
    let wait = rolimons_lane_last_at + rolimons_lane_gap_ms - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    rolimons_lane_last_at = Date.now();
    return fn();
  });
  rolimons_lane = task.catch(() => {});
  return task;
}

// Rolimons' firewall answers playerinfo with a 403 block page for some users while the rest of its
// API works. That is not a rate limit: skip the endpoint for a while and add the totals up from
// playerassets and our item values, which gives the same numbers.
let rolimons_playerinfo_blocked_until = 0;
const rolimons_playerinfo_blocked_ms = 30 * 60 * 1000;

async function fetch_rolimons_player_totals_from_assets(id) {
  let res = await fetch_with_timeout(
    `https://api.rolimons.com/players/v1/playerassets/${id}`,
    { cache: "no-store" },
  );
  rolimons_note(res.status);
  if (!res.ok) return null;
  let d = await res.json().catch(() => null);
  if (d?.success !== true || !d.playerAssets || typeof d.playerAssets !== "object") return null;
  let item_data = await get_cached_item_data().catch(() => null);
  if (!item_data?.items) return null;
  // Rolimons lists dynamic heads by face id; our item values have them under the bundle id.
  let face_map = await fetch_rolimons_player_face_map().catch(() => ({}));
  let value = 0;
  let rap = 0;
  for (let [asset_id, copies] of Object.entries(d.playerAssets)) {
    let row = get_rolimons_item(item_data, Number(asset_id));
    if (!Array.isArray(row) && face_map[asset_id] != null)
      row = get_rolimons_item(item_data, Number(face_map[asset_id]));
    if (!Array.isArray(row)) continue;
    let count = Array.isArray(copies) ? copies.length : 1;
    let item_rap = Number(row[2]) || 0;
    rap += count * item_rap;
    value += count * (Number(row[3]) > 0 ? Number(row[3]) : item_rap);
  }
  let privacy_enabled = !!d.playerPrivacyEnabled;
  let terminated = !!d.playerTerminated;
  return {
    ok: true,
    value,
    rap,
    rank: 0,
    privacy_enabled,
    terminated,
    premium: !!d.premium,
    name: "",
    data: { success: true, value, rap, name: "", terminated, privacy_enabled },
    at: Date.now(),
  };
}

let rolimons_player_info_cache = new Map();
// rolimons player info: miss -> inflight (rolimons lane) -> cached (ok) | error (not cached); inflight entry removed in finally
let rolimons_player_info_inflight = new Map();
const rolimons_player_info_ttl_ms = 15 * 60 * 1000;
const rolimons_player_info_cache_max = 1000;

function prune_rolimons_player_info_cache() {
  if (rolimons_player_info_cache.size <= rolimons_player_info_cache_max) return;
  let drop = rolimons_player_info_cache.size - rolimons_player_info_cache_max;
  for (let key of rolimons_player_info_cache.keys()) {
    rolimons_player_info_cache.delete(key);
    drop -= 1;
    if (drop <= 0) break;
  }
}

async function fetch_rolimons_player_info(user_id) {
  let id = String(user_id || "").trim();
  if (!/^\d+$/.test(id)) return { ok: false, error: "bad_id" };

  let cached = rolimons_player_info_cache.get(id);
  if (cached && Date.now() - cached.at < rolimons_player_info_ttl_ms) {
    return { ok: true, ...cached };
  }
  if (rolimons_player_info_inflight.has(id)) {
    return rolimons_player_info_inflight.get(id);
  }
  if (rolimons_backing_off()) return { ok: false, error: "rate_limited" };

  let lookup = async () => {
    try {
      try {
        if (Date.now() < rolimons_playerinfo_blocked_until) throw new Error("playerinfo blocked");
        let api_res = await fetch_with_timeout(
          `https://api.rolimons.com/players/v1/playerinfo/${id}`,
          { cache: "no-store" },
        );
        if (api_res.status === 403) rolimons_playerinfo_blocked_until = Date.now() + rolimons_playerinfo_blocked_ms;
        else rolimons_note(api_res.status);
        // Rate limited: don't double the load by loading the www page instead.
        if (api_res.status === 429) return { ok: false, error: "rate_limited" };
        if (api_res.ok) {
          let d = await api_res.json().catch(() => null);
          if (d && d.success === true) {
            let value = Number(d.value) || 0;
            let rap = Number(d.rap) || 0;
            let name = String(d.name || d.username || "").trim();
            let privacy_enabled = !!d.privacy_enabled;
            let terminated = !!d.terminated;
            let rec = {
              ok: true,
              value,
              rap,
              rank: Number(d.rank) || 0,
              privacy_enabled,
              terminated,
              premium: !!d.premium,
              name,
              data: {
                success: true,
                value,
                rap,
                name,
                terminated,
                privacy_enabled,
              },
              at: Date.now(),
            };
            rolimons_player_info_cache.set(id, rec);
            prune_rolimons_player_info_cache();
            return rec;
          }
        }
      } catch {}
      if (rolimons_backing_off()) return { ok: false, error: "rate_limited" };
      let from_assets = await fetch_rolimons_player_totals_from_assets(id).catch(() => null);
      if (from_assets) {
        rolimons_player_info_cache.set(id, from_assets);
        prune_rolimons_player_info_cache();
        return from_assets;
      }
      if (rolimons_backing_off()) return { ok: false, error: "rate_limited" };
      let res = await fetch_with_timeout(`https://www.rolimons.com/player/${id}`, {
        cache: "no-store",
        credentials: "omit",
        headers: {
          "From-Extension": true,
          Accept: "text/html",
        },
      });
      rolimons_note(res.status);
      if (!res.ok) return { ok: false, error: `http_${res.status}` };
      let html = await res.text();
      let m = html.match(
        /"num_points":\d+,"nominal_scan_time":\[[\d,]+\],"value":\[([\d,]+)\],"rap":\[([\d,]+)\]/,
      );
      if (!m) return { ok: false, error: "bad_payload" };
      let values = m[1].split(",");
      let raps = m[2].split(",");
      let value = Number(values[values.length - 1]) || 0;
      let rap = Number(raps[raps.length - 1]) || 0;
      let name_m = html.match(/"player_name":"([^"]*)"/);
      let name = name_m ? name_m[1] : "";
      let terminated = /terminated/i.test(html.slice(0, 8000));
      let rec = {
        ok: true,
        value,
        rap,
        rank: 0,
        privacy_enabled: false,
        terminated,
        premium: false,
        name,
        data: {
          success: true,
          value,
          rap,
          name,
          terminated,
          privacy_enabled: false,
        },
        at: Date.now(),
      };
      rolimons_player_info_cache.set(id, rec);
      prune_rolimons_player_info_cache();
      return rec;
    } catch {
      return { ok: false, error: "exception" };
    }
  };

  let job = rolimons_queue(lookup)
    .then((res) => res || { ok: false, error: "rate_limited" })
    .catch(() => ({ ok: false, error: "exception" }))
    .finally(() => rolimons_player_info_inflight.delete(id));
  rolimons_player_info_inflight.set(id, job);
  return job;
}

// friends list: empty -> inflight -> cached (only when every page hydrated) | failed (not cached); inflight cleared in finally
let roblox_friends_cache = null;
let roblox_friends_cache_at = 0;
let roblox_friends_inflight = null;
const roblox_friends_ttl_ms = 30 * 60 * 1000;

async function hydrate_roblox_friend_names(friends, status = {}) {
  let list = Array.isArray(friends) ? friends.slice() : [];
  let need = list.filter((row) => row.userId > 0 && !String(row.name || "").trim());
  if (!need.length) {
    return list.filter((row) => row.userId > 0 && String(row.name || "").trim());
  }

  let by_id = new Map(list.map((row) => [row.userId, { ...row, isFriend: true }]));
  // Friends currently return blank names; hydrate via profile API only.
  // Do not fall back to users.roblox.com/v1/users (shared account rate limit).
  for (let i = 0; i < need.length; i += 100) {
    let ids = need.slice(i, i + 100).map((row) => row.userId);
    try {
      let res = await fetch_with_timeout(
        "https://apis.roblox.com/user-profile-api/v1/user/profiles/get-profiles",
        {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            userIds: ids,
            fields: ["names.username", "names.displayName"],
          }),
        },
      );
      if (!res.ok) {
        status.failed = true;
        continue;
      }
      let json = await res.json().catch(() => null);
      for (let profile of json?.profileDetails || []) {
        let id = Number(profile.userId) || 0;
        let prev = by_id.get(id);
        if (!prev) continue;
        let name = String(profile.names?.username || "");
        if (!name) continue;
        by_id.set(id, {
          ...prev,
          name,
          displayName: String(profile.names?.displayName || name),
          isFriend: true,
        });
      }
    } catch {
      status.failed = true;
    }
  }

  return [...by_id.values()].filter(
    (row) => row.userId > 0 && String(row.name || "").trim(),
  );
}

async function fetch_roblox_friends_list() {
  if (
    roblox_friends_cache?.length &&
    roblox_friends_cache.every((row) => row.userId > 0 && String(row.name || "").trim()) &&
    Date.now() - roblox_friends_cache_at < roblox_friends_ttl_ms
  ) {
    return { ok: true, friends: roblox_friends_cache };
  }
  if (roblox_friends_inflight) return roblox_friends_inflight;

  roblox_friends_inflight = (async () => {
    try {
      let me = await fetch_with_timeout("https://users.roblox.com/v1/users/authenticated", {
        credentials: "include",
        cache: "no-store",
      });
      if (!me.ok) return { ok: false, friends: [], error: `me_${me.status}` };
      let me_json = await me.json().catch(() => null);
      let my_id = Number(me_json?.id) || 0;
      if (!my_id) return { ok: false, friends: [], error: "no_user" };

      let res = await fetch_with_timeout(
        `https://friends.roblox.com/v1/users/${my_id}/friends`,
        { credentials: "include", cache: "no-store" },
      );
      if (!res.ok) {
        return { ok: false, friends: [], error: `friends_${res.status}` };
      }
      let json = await res.json().catch(() => null);
      let hydrate_status = {};
      let friends = await hydrate_roblox_friend_names(
        (Array.isArray(json?.data) ? json.data : [])
          .map((row) => ({
            userId: Number(row.id) || 0,
            name: String(row.name || ""),
            displayName: String(row.displayName || row.name || ""),
            isFriend: true,
          }))
          .filter((row) => row.userId > 0),
        hydrate_status,
      );
      // Names failed to load and every friend was dropped: report that, not an empty list.
      if (hydrate_status.failed && !friends.length)
        return { ok: false, friends: [], error: "names_unavailable" };
      if (!hydrate_status.failed) {
        roblox_friends_cache = friends;
        roblox_friends_cache_at = Date.now();
      }
      return { ok: true, friends };
    } catch {
      return { ok: false, friends: [], error: "exception" };
    } finally {
      roblox_friends_inflight = null;
    }
  })();

  return roblox_friends_inflight;
}

async function fetch_rolimons_player_tradable(user_id) {
  let id = String(user_id || "").trim();
  if (!/^\d+$/.test(id)) {
    return { ok: false, complete: false, items: [], error: "invalid_user" };
  }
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
    let url = `https://trades.roblox.com/v2/users/${id}/tradableitems?${params.toString()}`;
    let res = await nte_fetch_inventory_with_retries(
      url,
      { credentials: "include" },
      {
        source: "rolimons_player_tradable",
        silent: true,
        maxAttempts: NTE_INVENTORY_RATE_LIMIT_ATTEMPTS,
      },
    );
    if (!res) {
      return {
        ok: false,
        complete: false,
        items,
        error: "network",
        page,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        complete: false,
        items,
        error: "auth",
        status: res.status,
      };
    }
    if (res.status === 500 && limit === "100") {
      limit = "50";
      page -= 1;
      continue;
    }
    if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
      return {
        ok: false,
        complete: false,
        items,
        error: "rate_limited",
        status: res.status,
        page,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        complete: false,
        items,
        error: "http",
        status: res.status,
        page,
      };
    }
    let data = await res.json().catch(() => null);
    if (!data) {
      return {
        ok: false,
        complete: false,
        items,
        error: "parse",
        page,
      };
    }
    items = items.concat(Array.isArray(data.items) ? data.items : []);
    cursor = data.nextPageCursor || "";
    if (!cursor) {
      return { ok: true, complete: true, items };
    }
  }
  // Hit page safety cap with a cursor still pending — treat as incomplete.
  return {
    ok: false,
    complete: false,
    items,
    error: "truncated",
  };
}

// DynamicHead inventory (type 79). Rolimons has no UAID timestamps for
// collectible face bundles; these created/updated times fill Owner Since.
async function fetch_rolimons_player_heads(user_id) {
  let id = String(user_id || "").trim();
  if (!/^\d+$/.test(id)) {
    return { ok: false, complete: false, items: [], error: "invalid_user" };
  }
  let items = [];
  let cursor = "";
  for (let page = 0; page < 100; page++) {
    let params = new URLSearchParams({
      limit: "100",
      sortOrder: "Desc",
    });
    if (cursor) params.set("cursor", cursor);
    let url = `https://inventory.roblox.com/v2/users/${id}/inventory/79?${params.toString()}`;
    let res = await nte_fetch_inventory_with_retries(
      url,
      { credentials: "include" },
      {
        source: "rolimons_player_heads",
        silent: true,
        maxAttempts: NTE_INVENTORY_RATE_LIMIT_ATTEMPTS,
      },
    );
    if (!res) {
      return {
        ok: false,
        complete: false,
        items,
        error: "network",
        page,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        complete: false,
        items,
        error: "auth",
        status: res.status,
      };
    }
    if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
      return {
        ok: false,
        complete: false,
        items,
        error: "rate_limited",
        status: res.status,
        page,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        complete: false,
        items,
        error: "http",
        status: res.status,
        page,
      };
    }
    let data = await res.json().catch(() => null);
    if (!data) {
      return {
        ok: false,
        complete: false,
        items,
        error: "parse",
        page,
      };
    }
    let rows = Array.isArray(data.data) ? data.data : [];
    for (let row of rows) {
      items.push({
        assetId: row?.assetId,
        assetName: row?.assetName,
        created: row?.created,
        updated: row?.updated,
      });
    }
    cursor = data.nextPageCursor || "";
    if (!cursor) {
      return { ok: true, complete: true, items };
    }
  }
  return {
    ok: false,
    complete: false,
    items,
    error: "truncated",
  };
}

// Roblox resale data for one item, for pages that can't call Roblox (Rolimons).
let item_sales_cache = new Map();

async function get_item_sales_data(message) {
  let id = String(message?.targetId || "").trim();
  let is_bundle = message?.itemType === "Bundle";
  if (!/^\d+$/.test(id)) return { ok: false };
  let key = `${is_bundle ? "b" : "a"}:${id}`;
  let hit = item_sales_cache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.data;

  let get_json = async (url) => {
    let res = await fetch_with_timeout(url, { credentials: "include" }).catch(() => null);
    return res?.ok ? res.json().catch(() => null) : null;
  };
  let detail = await get_json(
    is_bundle
      ? `https://catalog.roblox.com/v1/bundles/${id}/details`
      : `https://economy.roblox.com/v2/assets/${id}/details`,
  );
  let core = NteSalesCore;
  let collectible_id = is_bundle
    ? core.bundle_collectible_id(detail)
    : core.asset_collectible_id(detail);
  let payload = collectible_id
    ? await get_json(
        `https://apis.roblox.com/marketplace-sales/v1/item/${encodeURIComponent(collectible_id)}/resale-data`,
      )
    : null;
  if (!is_bundle && !core.normalize_points(payload).length) {
    let legacy = await get_json(
      `https://economy.roblox.com/v1/assets/${id}/resale-data`,
    );
    if (core.normalize_points(legacy).length) payload = legacy;
  }
  let summary = core.compute_summary(payload || {}, 0);
  let data = {
    ok: !!payload,
    lowest_price: is_bundle
      ? core.bundle_lowest_price(detail)
      : core.asset_lowest_price(detail),
    summary: { ...summary, recent_sales: summary.recent_sales.slice(0, 8) },
    points: core
      .normalize_points(payload)
      .slice(0, 180)
      .map((p) => [p.time_ms, p.value]),
  };
  item_sales_cache.set(key, { at: Date.now(), data });
  if (item_sales_cache.size > 300)
    item_sales_cache.delete(item_sales_cache.keys().next().value);
  return data;
}

let rolimons_player_face_map_cache = null;
let rolimons_player_face_map_at = 0;

async function fetch_rolimons_player_face_map() {
  let now = Date.now();
  if (
    rolimons_player_face_map_cache &&
    now - rolimons_player_face_map_at < 30 * 60 * 1000
  ) {
    return rolimons_player_face_map_cache;
  }
  let res = await fetch_with_timeout(
    "https://api.rolimons.com/items/v1/faceassetbundlemap",
    { cache: "no-store" },
  );
  if (!res.ok) return rolimons_player_face_map_cache || {};
  let data = await res.json().catch(() => null);
  let map =
    data?.face_asset_bundle_map && typeof data.face_asset_bundle_map === "object"
      ? data.face_asset_bundle_map
      : {};
  rolimons_player_face_map_cache = map;
  rolimons_player_face_map_at = now;
  return map;
}

async function fetch_rolimons_player_thumbs(ids, is_bundles) {
  let list = [
    ...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((id) => String(id || "").trim())
        .filter((id) => /^\d+$/.test(id)),
    ),
  ];
  let out = {};
  if (!list.length) return out;
  for (let i = 0; i < list.length; i += 100) {
    let chunk = list.slice(i, i + 100);
    let url = is_bundles
      ? `https://thumbnails.roblox.com/v1/bundles/thumbnails?bundleIds=${chunk.join(",")}&size=150x150&format=Png&isCircular=false`
      : `https://thumbnails.roblox.com/v1/assets?assetIds=${chunk.join(",")}&size=150x150&format=Png&isCircular=false`;
    let res = await fetch_with_timeout(url).catch(() => null);
    if (!res?.ok) continue;
    let data = await res.json().catch(() => ({}));
    for (let row of data.data || []) {
      let tid = String(row?.targetId || "");
      let image_url = String(row?.imageUrl || "").trim();
      if (tid && image_url) out[tid] = image_url;
    }
  }
  return out;
}

// Report prompt: the first extension error on a page each browser session puts "!" on the
// toolbar icon for that tab; the popup then offers to report it. Off when the user unticks it.
let nte_report_prompting = false;
async function nte_report_maybe_prompt(tab_id) {
  let area = chrome.storage.session;
  if (!area || nte_report_prompting) return;
  nte_report_prompting = true;
  try {
    let [session, local] = await Promise.all([
      area.get("nte_report_prompted"),
      chrome.storage.local.get("nte_report_prompt_off"),
    ]);
    if (session?.nte_report_prompted || local?.nte_report_prompt_off) return;
    await area.set({ nte_report_prompted: true, nte_report_prompt: { tab_id, at: Date.now() } });
    await chrome.action?.setBadgeBackgroundColor?.({ tabId: tab_id, color: "#d93025" });
    await chrome.action?.setBadgeText?.({ tabId: tab_id, text: "!" });
  } catch {
  } finally {
    nte_report_prompting = false;
  }
}

// What "Diagnostics" adds to a report besides the popup's own settings and version info.
function nte_report_diag() {
  let ms = typeof ms_state === "object" && ms_state ? ms_state : null;
  return {
    errors: nte_diag.errors.slice(),
    requests: nte_diag.requests.slice(),
    state: {
      trade_actions: ta_state.action
        ? {
            running: ta_state.running,
            action: ta_state.action,
            phase: ta_state.phase,
            done: ta_state.done,
            total: ta_state.total,
            skipped: ta_state.skipped,
            unchecked: ta_state.unchecked,
            error: String(ta_state.error || "").slice(0, 200),
          }
        : null,
      mass_send:
        ms && (ms.running || ms.total)
          ? {
              running: ms.running,
              phase: ms.phase,
              sent: ms.sent,
              skipped: ms.skipped,
              failed: ms.failed,
              total: ms.total,
              error: String(ms.error || "").slice(0, 200),
            }
          : null,
      rolimons_wait_s: rolimons_backing_off()
        ? Math.ceil((rolimons_backoff_until - Date.now()) / 1000)
        : 0,
    },
  };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (typeof trade_ad_notif_handle_message === "function") {
    let handled = trade_ad_notif_handle_message(message, respond);
    if (handled) return handled;
  }
  if (typeof mass_send_handle_message === "function") {
    let handled = mass_send_handle_message(message, respond);
    if (handled) return handled;
  }
  if (
    typeof routility_ads_handle_message === "function" &&
    routility_ads_handle_message(message, respond)
  )
    return true;
  if (typeof problem_report_handle_message === "function") {
    let handled = problem_report_handle_message(message, respond);
    if (handled) return handled;
  }
  if (typeof reviews_handle_message === "function" && reviews_handle_message(message, sender, respond)) return true;
  if (typeof wrapped_handle_message === "function" && wrapped_sender_allowed(sender) && wrapped_handle_message(message, respond))
    return true;
  if (typeof wrapped_settings_message === "function" && wrapped_settings_message(message, sender, respond)) return true;

  if (message?.type === "nte_diag") {
    let list = message.list === "errors" || message.list === "requests" ? message.list : "";
    let entry = message.entry;
    // Incognito tabs share this worker; their traces must not end up in normal-window reports.
    if (!list || !entry || typeof entry !== "object" || sender?.tab?.incognito) return false;
    let text = (value, max) => String(value ?? "").slice(0, max);
    let at = Number(entry.at) || Date.now();
    nte_diag_keep(
      list,
      list === "errors"
        ? { at, kind: text(entry.kind, 20), where: text(entry.where, 200), message: text(entry.message, 300), stack: text(entry.stack, 900) }
        : {
            at,
            where: text(entry.where, 200),
            url: text(entry.url, 200),
            status: typeof entry.status === "number" ? entry.status : text(entry.status, 12),
            ms: Number(entry.ms) || 0,
          },
    );
    if (list === "errors" && sender?.tab?.id >= 0) void nte_report_maybe_prompt(sender.tab.id);
    return false;
  }

  if (message?.type === "nte_report_diag") {
    nte_diag_ready.then(() => respond(nte_report_diag()));
    return true;
  }

  if (message === "getTradeListData") {
    (async () => respond(await get_pruned_cached_trades()))().catch(() =>
      respond({}),
    );
    return true;
  }

  if (message?.type === "getCachedTrade") {
    (async () => {
      let id = String(message.tradeId || "").trim();
      if (!id) return respond(null);
      let cached = await get_pruned_cached_trades();
      let trade = cached[id] || null;
      respond(trade ? await get_priced_cached_trade(trade) : null);
    })().catch(() => respond(null));
    return true;
  }

  if (message?.type === "priceTrade") {
    (async () => {
      let trade = message.trade;
      if (!trade || typeof trade !== "object") return respond(null);
      respond(await get_priced_cached_trade(trade));
    })().catch(() => respond(null));
    return true;
  }

  if (message?.type === "quickProofFetchImage") {
    (async () => {
      try {
        let url = String(message.url || "");
        let ext_base = chrome.runtime.getURL("");
        if (
          !url.startsWith(ext_base) &&
          !/^https:\/\/(tr\.rbxcdn\.com|[^/]+\.rbxcdn\.com|[^/]+\.roblox\.com)\//i.test(
            url,
          )
        )
          return respond({ ok: false });
        let response = await fetch_with_timeout(url, { credentials: "omit" });
        if (!response.ok) return respond({ ok: false });
        let blob = await response.blob();
        try {
          if (
            typeof createImageBitmap === "function" &&
            typeof OffscreenCanvas !== "undefined" &&
            /^image\//i.test(blob.type || "")
          ) {
            let image = await createImageBitmap(blob),
              canvas = new OffscreenCanvas(
                Math.max(1, image.width),
                Math.max(1, image.height),
              ),
              ctx = canvas.getContext("2d");
            ctx.drawImage(image, 0, 0);
            image.close?.();
            blob = await canvas.convertToBlob({ type: "image/png" });
          }
        } catch {}
        let content_type =
          blob.type || response.headers.get("content-type") || "image/png";
        let bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 8192)
          binary += String.fromCharCode(...bytes.slice(i, i + 8192));
        respond({
          ok: true,
          dataUrl: `data:${content_type};base64,${btoa(binary)}`,
        });
      } catch {
        respond({ ok: false });
      }
    })();
    return true;
  }

  if (message?.type === "quickProofCaptureTab") {
    (async () => {
      try {
        let window_id = sender?.tab?.windowId;
        let tab_id = sender?.tab?.id;
        if (
          (!chrome.tabs?.captureVisibleTab &&
            !globalThis.browser?.tabs?.captureTab) ||
          window_id === undefined
        )
          return respond({ ok: false, error: "Screenshot API unavailable." });
        let capture_tab = () =>
          new Promise((resolve) => {
            let sent = false;
            let timer = setTimeout(
              () => done("", "Screenshot request timed out."),
              10000,
            );
            let done = (dataUrl, error_message = "") => {
              if (sent) return;
              sent = true;
              clearTimeout(timer);
              let err = chrome.runtime.lastError;
              if (err || !dataUrl)
                return resolve({
                  ok: false,
                  error:
                    error_message ||
                    err?.message ||
                    "Could not capture the current tab.",
                });
              resolve({ ok: true, dataUrl });
            };
            try {
              let capture =
                globalThis.browser?.tabs?.captureTab && tab_id !== undefined
                  ? globalThis.browser.tabs.captureTab(tab_id, {
                      format: "png",
                    })
                  : chrome.tabs.captureVisibleTab(
                      window_id,
                      { format: "png" },
                      done,
                    );
              if (capture?.then)
                capture
                  .then(done)
                  .catch((err) =>
                    done(
                      "",
                      err?.message || "Could not capture the current tab.",
                    ),
                  );
            } catch (err) {
              done("", err?.message || "Could not capture the current tab.");
            }
          });
        respond(await capture_tab());
      } catch (err) {
        respond({
          ok: false,
          error: err?.message || "Could not capture the current tab.",
        });
      }
    })();
    return true;
  }

  if (message === "getData" || message === "getDataPeriodic") {
    let max_age = message === "getDataPeriodic" ? 300000 : 59000;
    get_ui_item_data(max_age)
      .then((data) => respond(data))
      .catch(() => respond(null));
    return true;
  }

  if (
    message === "getRoutilityData" ||
    message === "getRoutilityDataPeriodic"
  ) {
    if (typeof nte_is_lite === "function" && nte_is_lite()) {
      respond(null);
      return true;
    }
    chrome.storage.local.get(
      [routility_data_key, routility_data_time_key],
      async (result) => {
        let max_age = message === "getRoutilityDataPeriodic" ? 300000 : 59000;
        if (
          result[routility_data_key] !== undefined &&
          Date.now() - result[routility_data_time_key] < max_age
        ) {
          respond(result[routility_data_key]);
          return;
        }
        await set_local_value(routility_data_time_key, Date.now());
        let data = await fetch_routility_data();
        if (data !== null) {
          chrome.storage.local.set({ [routility_data_key]: data }, () =>
            respond(data),
          );
        } else {
          respond(result[routility_data_key] ?? null);
        }
      },
    );
    return true;
  }

  if (message?.title === "getUserProfileData") {
    (async () => {
      try {
        let info = await fetch_rolimons_player_info(message.userId);
        respond(info?.ok ? info.data : {});
      } catch {
        respond({});
      }
    })();
    return true;
  }

  if (message?.type === "cacheTrade") {
    (async () => {
      let id = String(message.tradeId);
      let trade = message.trade;
      if (!id || !trade) return respond({ ok: false });
      let cached = await get_pruned_cached_trades();
      let ok = cache_trade_detail(cached, id, trade);
      if (ok) await save_cached_trades(cached);
      respond({ ok });
    })();
    return true;
  }

  if (message?.type === "prefetchTrades") {
    (async () => {
      let ids = message.tradeIds;
      let trade_type = message.tradeType;
      let status_map = message.statusMap || {};
      if (!Array.isArray(ids) || !ids.length)
        return respond({ ok: true, fetched: 0 });
      let cached = await get_pruned_cached_trades();
      let missing = ids.map(String).filter((id) => !(id in cached));
      if (!missing.length) return respond({ ok: true, fetched: 0 });
      let fetched = 0;
      let dirty = false;
      for (let id of missing) {
        try {
          let resp = await fetch_trade_api(
            `https://trades.roblox.com/v2/trades/${id}`,
            { credentials: "include" },
          );
          if (200 === resp.status) {
            let trade = await resp.json();
            trade.__nte_fetched_at = Date.now();
            if (status_map[id]) trade.status = status_map[id];
            if (trade_type) trade.tradeType = trade_type;
            if (cache_trade_detail(cached, id, trade)) {
              dirty = true;
              fetched++;
            }
          } else if (429 === resp.status) {
            await new Promise((r) => setTimeout(r, 15000));
            continue;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 2500));
      }
      if (dirty) await save_cached_trades(cached);
      respond({ ok: true, fetched });
    })();
    return true;
  }

  if (message?.type === "getTradeHistory") {
    if (typeof nte_is_lite === "function" && nte_is_lite()) {
      respond({
        success: false,
        error: "Trade history is not available in LITE.",
      });
      return true;
    }
    (async () => {
      try {
        respond(await get_trade_history(message));
      } catch (err) {
        respond({
          success: false,
          error: err?.message || "Trade history could not be loaded right now.",
        });
      }
    })();
    return true;
  }

  if (message?.type === "analyzeTrade") {
    if (typeof nte_is_lite === "function" && nte_is_lite()) {
      respond({
        success: false,
        error: "Trade analysis is not available in LITE.",
      });
      return true;
    }
    (async () => {
      try {
        respond(await evaluate_trade_analysis(message));
      } catch (err) {
        respond({
          success: false,
          error:
            err?.message || "Trade analysis could not be loaded right now.",
        });
      }
    })();
    return true;
  }

  if (message?.type === "getItemSalesData") {
    get_item_sales_data(message)
      .then(respond)
      .catch(() => respond({ ok: false }));
    return true;
  }

  if (message?.type === "getPlayerProofs") {
    fetch_player_proofs(message.name)
      .then(respond)
      .catch((err) =>
        respond({
          success: false,
          error: err?.message || "Trades could not be loaded right now.",
        }),
      );
    return true;
  }

  if (message?.type === "getPlayerTrades") {
    fetch_player_trades(message.userId, message.page)
      .then(respond)
      .catch((err) =>
        respond({ success: false, error: err?.message || "Trades could not be loaded right now." }),
      );
    return true;
  }

  if (message?.type === "getPlayerAdTiers") {
    fetch_player_ad_tiers(message.ids)
      .then((result) => respond({ ok: true, ...result }))
      .catch(() => respond({ ok: false, players: {}, values: {} }));
    return true;
  }

  if (message?.type === "getItemProofs") {
    if (typeof nte_is_lite === "function" && nte_is_lite()) {
      respond({
        success: false,
        error: "Item proofs are not available in LITE.",
      });
      return true;
    }
    (async () => {
      try {
        respond(await get_item_proofs(message));
      } catch (err) {
        respond({
          success: false,
          error: err?.message || "Proofs could not be loaded right now.",
        });
      }
    })();
    return true;
  }

  if (message?.type === "getItemProofImages") {
    if (typeof nte_is_lite === "function" && nte_is_lite()) {
      respond({
        success: false,
        error: "Item proofs are not available in LITE.",
      });
      return true;
    }
    (async () => {
      try {
        respond(await get_item_proof_images(message));
      } catch (err) {
        respond({
          success: false,
          error: err?.message || "Proof images could not be loaded right now.",
        });
      }
    })();
    return true;
  }

  if (message?.type === "ta_start") {
    ta_run_action(
      message.action,
      message.min_overpay_pct || 0,
      message.max_trade_age_ms || 0,
      message.item_filter || null,
    );
    respond({ ok: true });
    return false;
  }

  if (message?.type === "ta_progress") {
    respond({ ...ta_state });
    return false;
  }

  // The popup showed this finished result; the next popup opens without it.
  if (message?.type === "ta_result_seen") {
    if (!ta_state.running && ta_state.finished_at === message.finished_at) ta_state.seen = true;
    return false;
  }

  if (message?.type === "ta_stop") {
    ta_stop_now();
    respond({ ok: true });
    return false;
  }

  if (message?.type === "check_host_permissions") {
    check_host_permissions().then((granted) => respond({ granted }));
    return true;
  }

  if (message?.type === "request_host_permissions") {
    request_host_permissions().then((granted) => respond({ granted }));
    return true;
  }

  if (message?.type === "mark_self_declined_trade") {
    mark_self_declined_trade(message.trade_id || message.tradeId).then(() =>
      respond({ ok: true }),
    );
    return true;
  }

  if (message?.type === "open_extension_settings") {
    (async () => {
      try {
        if (chrome.runtime?.openOptionsPage) {
          await chrome.runtime.openOptionsPage();
          respond({ ok: true });
          return;
        }
      } catch (err) {
        respond({
          ok: false,
          error: err?.message || "Could not open extension settings.",
        });
        return;
      }
      respond({ ok: false, error: "openOptionsPage unavailable." });
    })();
    return true;
  }

  if (message?.type === "open_first_roblox_popup") {
    open_first_roblox_popup(sender).then((ok) => respond({ ok }));
    return true;
  }

  if (message?.type === "trade_row_prepare_decline") {
    trade_row_get_csrf().then((csrf) => respond({ ok: !!csrf }));
    return true;
  }

  if (message?.type === "trade_row_decline") {
    trade_row_decline_trade(message.trade_id || message.tradeId).then(
      (result) => respond(result),
    );
    return true;
  }

  if (message?.type === "send_test_webhook") {
    if (typeof nte_is_lite === "function" && nte_is_lite()) {
      respond({ ok: false, error: "Discord webhooks are not available in LITE." });
      return true;
    }
    (async () => {
      try {
        let override = null;
        let webhook_url = normalize_inbound_trade_notification_webhook_url(
          message.webhook_url,
        );
        if (webhook_url) {
          override = {
            webhook_url,
            ping_enabled: !!message.ping_enabled,
            discord_id: normalize_inbound_trade_notification_discord_id(
              message.discord_id,
            ),
          };
        }
        respond(await send_test_webhook_notification(override));
      } catch (error) {
        respond({
          ok: false,
          error: error?.message || String(error),
        });
      }
    })();
    return true;
  }

  if (message?.type === "rolimons_player_info") {
    (async () => {
      try {
        respond(await fetch_rolimons_player_info(message.user_id));
      } catch (error) {
        respond({
          ok: false,
          error: error?.message || String(error),
        });
      }
    })();
    return true;
  }

  if (message?.type === "roblox_friends_list") {
    (async () => {
      try {
        respond(await fetch_roblox_friends_list());
      } catch (error) {
        respond({
          ok: false,
          friends: [],
          error: error?.message || String(error),
        });
      }
    })();
    return true;
  }

  if (message?.type === "rolimons_player_auth_user") {
    (async () => {
      try {
        let user = await get_authenticated_user_cached();
        respond({ ok: true, id: user?.id ? String(user.id) : "" });
      } catch {
        respond({ ok: false, id: "" });
      }
    })();
    return true;
  }

  if (message?.type === "rolimons_player_tradable") {
    (async () => {
      try {
        let result = await fetch_rolimons_player_tradable(message.user_id);
        respond({
          ok: !!result?.ok,
          complete: !!result?.complete,
          items: Array.isArray(result?.items) ? result.items : [],
          error: result?.error || null,
          status: result?.status || null,
        });
      } catch (error) {
        respond({
          ok: false,
          complete: false,
          items: [],
          error: error?.message || String(error),
        });
      }
    })();
    return true;
  }

  if (message?.type === "rolimons_player_heads") {
    (async () => {
      try {
        let result = await fetch_rolimons_player_heads(message.user_id);
        respond({
          ok: !!result?.ok,
          complete: !!result?.complete,
          items: Array.isArray(result?.items) ? result.items : [],
          error: result?.error || null,
          status: result?.status || null,
        });
      } catch (error) {
        respond({
          ok: false,
          complete: false,
          items: [],
          error: error?.message || String(error),
        });
      }
    })();
    return true;
  }

  if (message?.type === "rolimons_player_face_map") {
    (async () => {
      try {
        respond({ ok: true, map: await fetch_rolimons_player_face_map() });
      } catch {
        respond({ ok: false, map: {} });
      }
    })();
    return true;
  }

  if (message?.type === "rolimons_player_thumbs") {
    (async () => {
      try {
        respond({
          ok: true,
          thumbs: await fetch_rolimons_player_thumbs(
            message.ids,
            !!message.is_bundles,
          ),
        });
      } catch {
        respond({ ok: false, thumbs: {} });
      }
    })();
    return true;
  }

  return false;
});

nte_ensure_alarm(trade_cache_alarm_name, {
  delayInMinutes: TRADE_CACHE_ALARM_DELAY_MINUTES,
  periodInMinutes: TRADE_CACHE_ALARM_PERIOD_MINUTES,
});
ensure_notification_click_handler();
ensure_inbound_poll_timer();
ensure_trade_status_poll_timer();

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === trade_cache_alarm_name) {
    try {
      await get_pruned_cached_trades();
    } catch {}

    try {
      await get_cached_item_data();
    } catch {}

    refresh_trade_cache();
    chrome.tabs.query(
      { url: nte_roblox_tab_url_query_patterns },
      (tabs_result) => {
        tabs_result.forEach((tab) => {
          chrome.tabs.sendMessage(tab.id, "Values", {}, () => {
            chrome.runtime.lastError;
          });
        });
      },
    );
    return;
  }

  if (alarm.name === inbound_poll_alarm_name) {
    poll_inbound_trades();
    return;
  }
});

chrome.storage.onChanged.addListener((changes, area_name) => {
  if (area_name !== "local") return;

  if (changes["Inbound Trade Notifications"]?.newValue === true) {
    (async () => {
      await set_local_value(inbound_poll_state_key, {
        last_seen_time: 0,
        notified_ids: [],
      });
      await poll_inbound_trades();
    })();
  }

  let trade_types_to_prime = [];
  if (changes["Declined Trade Notifications"]?.newValue === true)
    trade_types_to_prime.push("inactive");
  if (changes["Completed Trade Notifications"]?.newValue === true)
    trade_types_to_prime.push("completed");
  if (trade_types_to_prime.length) {
    (async () => {
      await prime_trade_status_seed(trade_types_to_prime);
      await refresh_trade_cache();
    })();
  }
});

const required_host_origins = (() => {
  let quick_proof = ["https://www.roblox.com/*", "https://roblox.com/*"];
  let manifest_origins = chrome.runtime?.getManifest?.()?.host_permissions;
  if (!Array.isArray(manifest_origins) || !manifest_origins.length)
    return quick_proof;
  let granted_set = new Set(manifest_origins.map((x) => String(x || "").trim()));
  let filtered = quick_proof.filter((x) => granted_set.has(x));
  return filtered.length ? filtered : quick_proof;
})();

async function open_first_roblox_popup(sender) {
  if (
    /firefox/i.test(navigator.userAgent || "") ||
    !chrome.action?.openPopup
  )
    return false;
  try {
    let options =
      sender?.tab?.windowId === undefined
        ? undefined
        : { windowId: sender.tab.windowId };
    await chrome.action.openPopup(options);
    return true;
  } catch {
    return false;
  }
}

async function check_host_permissions() {
  if (!chrome.permissions?.contains) return true;
  return new Promise((resolve) => {
    try {
      chrome.permissions.contains(
        { origins: required_host_origins },
        (granted) => {
          if (chrome.runtime.lastError) {
            console.info(
              "Nevos Trading Extension: host permission check failed",
              chrome.runtime.lastError,
            );
            resolve(false);
            return;
          }
          resolve(!!granted);
        },
      );
    } catch (error) {
      console.info(
        "Nevos Trading Extension: host permission API unavailable",
        error,
      );
      resolve(true);
    }
  });
}

async function request_host_permissions() {
  if (!chrome.permissions?.request) return false;
  return new Promise((resolve) => {
    try {
      chrome.permissions.request(
        { origins: required_host_origins },
        (granted) => {
          if (chrome.runtime.lastError) {
            console.info(
              "Nevos Trading Extension: host permission request failed",
              chrome.runtime.lastError,
            );
            resolve(false);
            return;
          }
          resolve(!!granted);
        },
      );
    } catch (error) {
      console.info(
        "Nevos Trading Extension: host permission API unavailable",
        error,
      );
      resolve(false);
    }
  });
}

// ta run: idle -> fetching -> checking -> declining -> idle (done | cancelled | failed); Stop or a new run retires the old one
let ta_state = {
  running: false,
  action: "",
  phase: "",
  done: 0,
  total: 0,
  checked: 0,
  skipped: 0,
  fetched_pages: 0,
  error: "",
  wait_until: 0,
};
let ta_abort = false;
let ta_run_id = 0;
// Helpers take ta_run_id when they start; Stop or a newer run retires that id, so an old request never acts again.
let ta_gone = (id) => ta_abort || id !== ta_run_id;
let ta_wake = null;
const TA_RATE_LIMIT_BUFFER = 2;
const TA_RATE_LIMIT_RESET_PAD_MS = 1000;
const TA_RATE_LIMIT_FALLBACK_WAIT_MS = 15000;

function ta_sleep(ms) {
  return new Promise((resolve) => {
    let done = false;
    let finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (ta_wake === finish) ta_wake = null;
      resolve();
    };
    let timer = setTimeout(finish, ms);
    ta_wake = finish;
    if (ta_abort) finish();
  });
}

function ta_stop_now() {
  ta_abort = true;
  ta_run_id++;
  if (ta_state.running) {
    ta_state.wait_until = 0;
    ta_state.error = "Cancelled by user";
    ta_state.running = false;
    ta_state.finished_at = Date.now();
  }
  if (ta_wake) {
    ta_wake();
    ta_wake = null;
  }
}

async function ta_wait_for_rate_limit(resp) {
  if (!resp || ta_abort) return;
  let remaining = parse_trade_api_header_number(resp, "x-ratelimit-remaining");
  if (
    resp.status !== 429 &&
    (remaining === null || remaining > TA_RATE_LIMIT_BUFFER)
  )
    return;

  let reset = parse_trade_api_header_number(resp, "x-ratelimit-reset");
  let wait_ms = TA_RATE_LIMIT_FALLBACK_WAIT_MS;
  if (reset !== null) {
    wait_ms =
      reset > 1000000000
        ? Math.max(0, reset * 1000 - Date.now())
        : Math.max(0, reset * 1000);
    wait_ms += TA_RATE_LIMIT_RESET_PAD_MS;
  }
  ta_state.wait_until = Date.now() + wait_ms;
  await ta_sleep(wait_ms);
  ta_state.wait_until = 0;
}

async function ta_get_csrf() {
  let resp = await fetch_with_timeout("https://auth.roblox.com/v2/logout", {
    method: "POST",
    credentials: "include",
  });
  return resp.headers.get("x-csrf-token") || "";
}

async function ta_fetch(url, init) {
  let id = ta_run_id;
  if (ta_gone(id)) return { ok: false, status: 0, headers: { get: () => null } };
  let resp = await fetch_with_timeout(url, init);
  if (resp.status === 429 && !ta_gone(id)) {
    await ta_wait_for_rate_limit(resp);
    if (ta_gone(id)) return resp;
    resp = await fetch_with_timeout(url, init);
  }
  await ta_wait_for_rate_limit(resp);
  return resp;
}

// v2 details, like the poller caches: v1 rejects any trade that contains a bundle, and only v2
// names each copy (collectibleItemInstanceId). Cached list rows have no offers, so they are refetched.
async function ta_get_trade_detail(trade_id, cache) {
  let cached = cache[trade_id] || cache[String(trade_id)];
  if (cached?.participantAOffer && cached?.participantBOffer) return cached;
  let id = ta_run_id;
  let resp = await ta_fetch(`https://trades.roblox.com/v2/trades/${trade_id}`, {
    credentials: "include",
  });
  if (ta_gone(id)) return null;
  if (!resp.ok) return null;
  let trade = await resp.json();
  cache_trade_detail(cache, trade_id, trade);
  return trade;
}

async function ta_decline_trade(trade_id, csrf) {
  let id = ta_run_id;
  let do_decline = async (token) => {
    if (ta_gone(id)) return { ok: false, status: 0, headers: { get: () => null } };
    return fetch_with_timeout(`https://trades.roblox.com/v1/trades/${trade_id}/decline`, {
      method: "POST",
      credentials: "include",
      headers: { "x-csrf-token": token },
    });
  };
  let resp = await do_decline(csrf);
  if (resp.status === 403) {
    let new_csrf = resp.headers.get("x-csrf-token");
    if (new_csrf) {
      await ta_wait_for_rate_limit(resp);
      if (ta_gone(id)) return { ok: false, csrf, status: 0 };
      csrf = new_csrf;
      resp = await do_decline(csrf);
    }
  }
  if (resp.status === 429 && !ta_gone(id)) {
    await ta_wait_for_rate_limit(resp);
    if (ta_gone(id)) return { ok: false, csrf, status: 0 };
    resp = await do_decline(csrf);
  }
  await ta_wait_for_rate_limit(resp);
  // The decline may have landed even after Stop, so record it before the gone check.
  if (resp.ok) await mark_self_declined_trade(trade_id);
  if (ta_gone(id)) return { ok: false, csrf, status: 0 };
  return { ok: resp.ok, csrf, status: resp.status };
}

// Does user_id still hold every one of these copies? true | false (one is gone for sure) | null (unknown).
// Uses the tradable-items list the trade window and the trade page's "no longer own" banner use: it
// has each copy's id and covers bundles. (It answers 403 for a user who made their inventory private,
// about 1 in 300 traders; that stays unknown.) `listings` keeps one list per user for the run, paged
// only until the copies are found (Roblox allows 40 pages a minute).
//
// A wrong "gone" declines a good trade, so a copy only counts as gone when the user's whole list,
// read from the start in this call, is not empty and does not have it:
//  - pages read for an earlier trade may be minutes old, so the list is read again first;
//  - an empty list proves nothing (a Roblox hiccup looks the same; the trade page's banner agrees).
const TA_TRADABLE_MAX_PAGES = 40;
const ta_new_listing = () => ({ ids: new Set(), cursor: "", complete: false, pages: 0 });
async function ta_user_owns_copies(listings, user_id, copy_ids) {
  if (!user_id || !copy_ids.length || !copy_ids.every(Boolean)) return null;
  let id = ta_run_id;
  let listing = (listings[user_id] ||= { ...ta_new_listing(), gone: new Set() });
  // A private inventory stays private for the run: one 403 answers every trade with this user.
  if (listing.private) return null;
  // One sold item is often in many trades: copies already shown gone need no second look.
  if (copy_ids.some((copy_id) => listing.gone.has(copy_id))) return false;
  let all_found = () => copy_ids.every((copy_id) => listing.ids.has(copy_id));
  // Reads pages until the copies are found or the list ends; false when a page can't be read.
  let read = async () => {
    while (!all_found() && !listing.complete && listing.pages < TA_TRADABLE_MAX_PAGES) {
      let url = `https://trades.roblox.com/v2/users/${user_id}/tradableitems?sortBy=CreationTime&cursor=${encodeURIComponent(listing.cursor)}&limit=100&sortOrder=Desc`;
      let resp = await ta_fetch(url, { credentials: "include" });
      // ta_fetch waits out one 429. Pages open on Roblox share this 40-a-minute budget and
      // can cause another, so wait once more before the trade counts as unchecked.
      if (resp.status === 429 && !ta_gone(id))
        resp = await ta_fetch(url, { credentials: "include" });
      if (ta_gone(id)) return false;
      if (resp.status === 403) listing.private = true;
      let json = resp.ok ? await resp.json().catch(() => null) : null;
      // Not latched: the next trade with this user tries again from the same page.
      if (!Array.isArray(json?.items)) return false;
      for (let item of json.items)
        for (let instance of item?.instances || [])
          if (instance?.collectibleItemInstanceId)
            listing.ids.add(String(instance.collectibleItemInstanceId).toLowerCase());
      listing.pages++;
      listing.cursor = json.nextPageCursor || "";
      if (!listing.cursor) listing.complete = true;
    }
    return true;
  };
  let resumed = listing.pages > 0;
  if (!(await read())) return null;
  if (!all_found() && listing.complete && resumed) {
    Object.assign(listing, ta_new_listing());
    if (!(await read())) return null;
  }
  if (all_found()) return true;
  if (!listing.complete || !listing.ids.size) return null;
  for (let copy_id of copy_ids) if (!listing.ids.has(copy_id)) listing.gone.add(copy_id);
  return false;
}

function ta_get_trade_item_target_id(item) {
  return (
    parseInt(
      item?.assetId ??
        item?.itemTarget?.targetId ??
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

function ta_trade_is_older_than(trade, max_age_ms, list_trade_type) {
  if (!(max_age_ms > 0)) return true;
  let ts = get_trade_timestamp_ms(trade, list_trade_type);
  if (!ts) return false;
  return ts <= Date.now() - max_age_ms;
}

// Splits a trade detail into my/their offers (v1 offers[] or v2 participants).
function ta_split_offers(detail, my_user_id) {
  // v2 offers first: a cache entry merged from both shapes must not fall back to v1, which has no copy ids.
  let a = detail?.participantAOffer;
  let b = detail?.participantBOffer;
  if (a?.user?.id === my_user_id) return { my_offer: a, their_offer: b };
  if (b?.user?.id === my_user_id) return { my_offer: b, their_offer: a };
  if (detail?.offers) {
    return {
      my_offer: detail.offers.find((o) => o.user?.id === my_user_id),
      their_offer: detail.offers.find((o) => o.user?.id !== my_user_id),
    };
  }
  return {};
}

function ta_offer_items(offer) {
  return (
    offer?.userAssets ||
    offer?.assets ||
    offer?.userItems ||
    offer?.items ||
    offer?.userCollectibles ||
    offer?.collectibles ||
    []
  );
}

async function ta_run_action(
  action,
  min_overpay_pct = 0,
  max_trade_age_ms = 0,
  item_filter = null,
) {
  if (ta_state.running) return;
  let run = ++ta_run_id;
  let stopped = () => ta_abort || run !== ta_run_id;
  ta_state = {
    running: true,
    action,
    phase: "fetching",
    done: 0,
    total: 0,
    checked: 0,
    skipped: 0,
    unchecked: 0,
    fetched_pages: 0,
    error: "",
    wait_until: 0,
    finished_at: 0,
    min_overpay_pct,
    max_trade_age_ms,
  };
  ta_abort = false;

  try {
    let is_inbound = action.startsWith("cancel_inbound");
    let overpaying_only = action.endsWith("_overpaying");
    let unowned_check = action.endsWith("_unowned");
    let age_filter = action === "cancel_outbound_older_than";
    let with_item = action.endsWith("_with_item");
    let trade_type = is_inbound ? "inbound" : "outbound";
    let list_trade_type = is_inbound ? "inbound" : "outbound";

    let csrf = await ta_get_csrf();

    let trades = [];
    let cursor = "";
    for (let page = 0; page < 50; page++) {
      if (stopped()) break;
      let url = `https://trades.roblox.com/v1/trades/${trade_type}?limit=100&sortOrder=Desc`;
      if (cursor) url += `&cursor=${cursor}`;
      let resp = await ta_fetch(url, { credentials: "include" });
      if (stopped()) break;
      if (!resp.ok) {
        if (!trades.length)
          throw new Error(`Couldn't load your trades (HTTP ${resp.status}). Try again.`);
        break;
      }
      let json = await resp.json();
      if (json.data) trades.push(...json.data);
      ta_state.fetched_pages++;
      ta_state.total = trades.length;
      cursor = json.nextPageCursor;
      if (!cursor) break;
    }

    if (stopped()) {
      if (run === ta_run_id) {
        ta_state.error = "Cancelled by user";
        ta_state.running = false;
      }
      return;
    }

    ta_state.total = trades.length;
    let trade_cache = await get_pruned_cached_trades();
    let locked_trade_ids = await get_locked_trade_ids();
    let is_locked_trade = (trade) =>
      locked_trade_ids.has(String(trade?.id || "").trim());

    if (overpaying_only) {
      ta_state.phase = "checking";
      let item_data = await get_cached_item_data();
      if (!has_item_data(item_data))
        throw new Error("Couldn't load item values from Rolimons. Try again in a minute.");
      let auth_resp = await fetch_with_timeout(
        "https://users.roblox.com/v1/users/authenticated",
        { credentials: "include" },
      );
      let auth_json = auth_resp.ok ? await auth_resp.json() : {};
      let my_user_id = auth_json.id;

      for (let trade of trades) {
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        ta_state.checked++;
        if (is_locked_trade(trade)) {
          ta_state.skipped++;
          continue;
        }

        let detail = await ta_get_trade_detail(trade.id, trade_cache);
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        if (!detail) {
          ta_state.skipped++;
          continue;
        }
        let { my_offer, their_offer } = ta_split_offers(detail, my_user_id);
        if (!my_offer || !their_offer) {
          ta_state.skipped++;
          continue;
        }
        let my_val = compute_offer_value(my_offer, item_data);
        let their_val = compute_offer_value(their_offer, item_data);
        if (my_val <= their_val) {
          ta_state.skipped++;
          continue;
        }
        if (
          min_overpay_pct > 0 &&
          their_val > 0 &&
          ((my_val - their_val) / their_val) * 100 < min_overpay_pct
        ) {
          ta_state.skipped++;
          continue;
        }
        if (min_overpay_pct > 0 && their_val === 0 && my_val === 0) {
          ta_state.skipped++;
          continue;
        }

        let result = await ta_decline_trade(trade.id, csrf);
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        if (result.csrf) csrf = result.csrf;
        ta_state.done++;
      }
    } else if (unowned_check) {
      ta_state.phase = "checking";
      let auth_resp = await fetch_with_timeout(
        "https://users.roblox.com/v1/users/authenticated",
        { credentials: "include" },
      );
      let auth_json = auth_resp.ok ? await auth_resp.json() : {};
      let my_user_id = auth_json.id;
      // user id -> that user's tradable copies read so far this run.
      let listings = {};

      for (let trade of trades) {
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        ta_state.checked++;
        if (is_locked_trade(trade)) {
          ta_state.skipped++;
          continue;
        }

        let detail = await ta_get_trade_detail(trade.id, trade_cache);
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        // Details that didn't load mean the trade wasn't checked; count it as such.
        if (!detail) {
          ta_state.skipped++;
          ta_state.unchecked++;
          continue;
        }

        let { my_offer, their_offer } = ta_split_offers(detail, my_user_id);
        if (!my_offer || !their_offer) {
          ta_state.skipped++;
          ta_state.unchecked++;
          continue;
        }

        let has_unowned = false;
        let unknown = false;
        for (let offer of [my_offer, their_offer]) {
          let copy_ids = ta_offer_items(offer).map((item) =>
            String(item?.collectibleItemInstanceId || "").toLowerCase(),
          );
          if (!copy_ids.length) continue;
          let owned = await ta_user_owns_copies(listings, offer.user?.id, copy_ids);
          if (stopped()) break;
          if (owned === false) {
            has_unowned = true;
            break;
          }
          if (owned === null) unknown = true;
        }

        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        if (!has_unowned) {
          ta_state.skipped++;
          if (unknown) ta_state.unchecked++;
          continue;
        }

        let result = await ta_decline_trade(trade.id, csrf);
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        if (result.csrf) csrf = result.csrf;
        ta_state.done++;
      }
    } else if (with_item) {
      ta_state.phase = "checking";
      let item_id = Number(item_filter?.id) || 0;
      let side = item_filter?.side || "any";
      if (!item_id) throw new Error("Pick an item first.");
      let auth_resp = await fetch_with_timeout(
        "https://users.roblox.com/v1/users/authenticated",
        { credentials: "include" },
      );
      let my_user_id = (auth_resp.ok ? await auth_resp.json() : {}).id;
      let has_item = (offer) =>
        ta_offer_items(offer).some(
          (item) => ta_get_trade_item_target_id(item) === item_id,
        );

      for (let trade of trades) {
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        ta_state.checked++;
        if (is_locked_trade(trade)) {
          ta_state.skipped++;
          continue;
        }
        let detail = await ta_get_trade_detail(trade.id, trade_cache);
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        let { my_offer, their_offer } = ta_split_offers(detail, my_user_id);
        let match =
          (side !== "theirs" && has_item(my_offer)) ||
          (side !== "mine" && has_item(their_offer));
        if (!match) {
          ta_state.skipped++;
          continue;
        }
        let result = await ta_decline_trade(trade.id, csrf);
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        if (result.csrf) csrf = result.csrf;
        ta_state.done++;
      }
    } else if (age_filter) {
      ta_state.phase = "checking";
      for (let trade of trades) {
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        ta_state.checked++;
        if (is_locked_trade(trade)) {
          ta_state.skipped++;
          continue;
        }
        if (!ta_trade_is_older_than(trade, max_trade_age_ms, list_trade_type)) {
          ta_state.skipped++;
          continue;
        }
        let result = await ta_decline_trade(trade.id, csrf);
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        if (result.csrf) csrf = result.csrf;
        ta_state.done++;
      }
    } else {
      ta_state.phase = "declining";
      for (let trade of trades) {
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        if (is_locked_trade(trade)) {
          ta_state.skipped++;
          continue;
        }
        let result = await ta_decline_trade(trade.id, csrf);
        if (stopped()) {
          if (run === ta_run_id) ta_state.error = "Cancelled by user";
          break;
        }
        if (result.csrf) csrf = result.csrf;
        ta_state.done++;
      }
    }
  } catch (err) {
    if (run === ta_run_id)
      ta_state.error =
        err?.name === "TimeoutError"
          ? "Roblox didn't answer in time. Try again."
          : err?.message || String(err);
  }

  if (run === ta_run_id) {
    ta_state.running = false;
    ta_state.finished_at = Date.now();
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  ensure_default_options();
  await clear_stale_extension_update_state();
});

chrome.runtime.onUpdateAvailable?.addListener((details) => {
  remember_extension_update(details?.version);
});

(async () => {
  ensure_default_options();
  await clear_stale_extension_update_state();
})();

// Run last so every helper exists in both importScripts (Chrome) and manifest-order (Firefox) loading.
if (typeof trade_ad_notif_init_monitor === "function")
  trade_ad_notif_init_monitor();
trade_ads_sync_alarm().catch(() => {});
