// Full only. RoUtility trade ads: their own saved ad (same shape as the Rolimons one), their own
// auto-post schedule and history. Uses the user's own routility.io sign-in; the extension never
// signs in there. RoUtility ads don't expire, so our previous ad is removed after a new one posts.
const routility_ads_api = "https://routility.io/api";
// RoUtility's own "Sign in with Roblox" start: straight to Roblox's authorize screen, then back to trade ads.
const routility_ads_signin_url = "https://routility.io/api/auth/roblox?go=1&next=%2Ftrade-ads";
const routility_ads_mine_url = "https://routility.io/trade-ads";
const routility_ads_status_key = "routility_ads_status";
const routility_ads_last_ad_key = "routility_ads_last_ad_id";
const routility_ads_tags = new Set([
  "any",
  "demand",
  "rares",
  "rap",
  "wishlist",
  "robux",
  "upgrade",
  "downgrade",
  "adds",
  "projecteds",
]);
const routility_ads_max_side = 4;

function routility_ads_fetch(path, init = {}) {
  return fetch_with_timeout(
    `${routility_ads_api}${path}`,
    {
      credentials: "include",
      cache: "no-store",
      ...init,
      headers: { Accept: "application/json", ...(init.headers || {}) },
    },
    30000,
  );
}

async function routility_ads_mine() {
  let res = await routility_ads_fetch("/ads/mine");
  if (res.status === 401 || res.status === 403) return { signed_out: true };
  let data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(`RoUtility didn't answer (${res.status}).`);
  return data;
}

// Same ad as Rolimons: limiteds by asset id, request tags, offered Robux. Max 4 per side.
// RoUtility cuts comments at 400 characters and replaces links itself.
const routility_ads_note_max = 400;

function routility_ads_body({ offer_ids, request_ids, request_tags, robux, note }) {
  let offering = (offer_ids || [])
    .slice(0, routility_ads_max_side)
    .map((id) => ({ asset_id: String(id) }));
  let amount = Math.min(1e9, Math.floor(Number(robux) || 0));
  if (amount > 0) offering.push({ asset_id: `robux-${Date.now()}`, robux: amount });
  let looking_for = [];
  for (let tag of request_tags || []) {
    if (routility_ads_tags.has(tag) && looking_for.length < routility_ads_max_side)
      looking_for.push({ type: "tag", tag });
  }
  for (let id of request_ids || []) {
    if (looking_for.length < routility_ads_max_side) looking_for.push({ asset_id: String(id) });
  }
  let text = String(note || "").replace(/\s+/g, " ").trim().slice(0, routility_ads_note_max);
  return { offering, looking_for, note: text, show_as: "roblox" };
}

async function routility_ads_create(body) {
  let init = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  let res = await routility_ads_fetch("/ads/", init);
  if (res.status === 403) {
    // The site retries once with a fresh token when the server asks for one.
    let err = await res.clone().json().catch(() => null);
    if (err?.code === "csrf") {
      let csrf = await routility_ads_fetch("/auth/csrf")
        .then((r) => r.json())
        .catch(() => null);
      let token = csrf?.token || csrf?.csrf || csrf?.csrf_token || csrf?.csrfToken;
      if (token)
        res = await routility_ads_fetch("/ads/", {
          ...init,
          headers: { ...init.headers, "X-CSRF-Token": String(token) },
        });
    }
  }
  let data = await res.json().catch(() => ({}));
  if (res.status === 401) throw Object.assign(new Error("Sign in on RoUtility to post there."), { signin: true });
  if (!res.ok)
    throw new Error(
      data?.error ? `RoUtility: ${String(data.error).slice(0, 160)}` : `RoUtility post failed (${res.status}).`,
    );
  return data;
}

async function routility_ads_post(ad) {
  let status = { at: Date.now(), ok: false, error: "", signin: false, next_post_at: 0 };
  try {
    let mine = await routility_ads_mine();
    if (mine.signed_out)
      throw Object.assign(new Error("Sign in on RoUtility to post there."), { signin: true });
    let now_s = Date.now() / 1000;
    if (Number(mine.next_post_at) > now_s) {
      status.next_post_at = Number(mine.next_post_at) * 1000;
      throw new Error(
        `RoUtility cooldown: next post in ${Math.ceil((Number(mine.next_post_at) - now_s) / 60)} min.`,
      );
    }
    if (Number(mine.daily_limit) > 0 && Number(mine.posted_24h) >= Number(mine.daily_limit))
      throw new Error(`RoUtility daily limit reached (${mine.daily_limit} ads).`);
    let body = routility_ads_body(ad);
    if (!body.offering.length || !body.looking_for.length)
      throw new Error("RoUtility needs at least one item on each side.");
    let previous = String((await get_local_value(routility_ads_last_ad_key)) || "");
    let known = new Set((mine.ads || []).map((a) => String(a?.id ?? "")));
    let data = await routility_ads_create(body);
    // The site doesn't use the reply body; fall back to our newest ad for the id.
    let new_id = String(data?.id ?? data?.ad?.id ?? "");
    if (!new_id) {
      let after = await routility_ads_mine().catch(() => null);
      new_id = String((after?.ads || []).find((a) => !known.has(String(a?.id ?? "")))?.id ?? "");
    }
    // An untracked new ad would never be replaced, so forget the old id rather than keep a stale one.
    await set_local_value(routility_ads_last_ad_key, new_id || null);
    if (previous && previous !== new_id && known.has(previous))
      await routility_ads_fetch(`/ads/${encodeURIComponent(previous)}`, { method: "DELETE" }).catch(() => {});
    status.ok = true;
  } catch (e) {
    status.error = String(e?.message || e || "RoUtility post failed.");
    status.signin = e?.signin === true;
  }
  await set_local_value(routility_ads_status_key, status);
  return status;
}

// Signed-in RoUtility account, or null. /api/auth/me answers null when signed out.
async function routility_ads_session() {
  let res = await routility_ads_fetch("/auth/me");
  // 401/403 means signed out; anything else (outage, Cloudflare) is unknown, so no sign-in prompt.
  if (!res.ok) return { signed_in: false, checked: res.status === 401 || res.status === 403 };
  let me = await res.json().catch(() => null);
  if (!me || typeof me !== "object") return { signed_in: false, checked: true };
  let name = me.roblox_username || me.username || me.name || me.discord_username || "";
  return { signed_in: true, checked: true, name: String(name).slice(0, 40) };
}

// Own saved ad and schedule. Keys mirror the Rolimons ones with a routility_ads_ prefix.
const routility_ads_config_key = "routility_ads_config";
const routility_ads_alarm_name = "routilityAdsAutoPost";
const routility_ads_last_post_key = "routility_ads_last_auto_post_at";
const routility_ads_last_error_key = "routility_ads_last_auto_error";
const routility_ads_anchor_key = "routility_ads_schedule_anchor_at";
const routility_ads_retry_after_key = "routility_ads_auto_retry_after";
const routility_ads_fail_count_key = "routility_ads_auto_fail_count";
const routility_ads_recent_key = "routility_ads_recent_posts";
// Busy lock: a timestamp, stale after 5 minutes.
let routility_ads_in_flight = 0;

async function routility_ads_get_config() {
  let cfg = trade_ads_normalize_config(await get_local_value(routility_ads_config_key));
  // Preset rotation and post notifications are Rolimons-only for now.
  cfg.preset_rotation_enabled = false;
  return cfg;
}

async function routility_ads_clear_failure() {
  await set_local_values({
    [routility_ads_last_error_key]: null,
    [routility_ads_fail_count_key]: 0,
    [routility_ads_retry_after_key]: 0,
  });
}

// Builds the ad with the same pipeline as Rolimons (inventory, ownership, random picks), then posts it.
async function routility_ads_post_now() {
  if (routility_ads_in_flight && Date.now() - routility_ads_in_flight < 5 * 60 * 1000)
    throw new Error("A RoUtility ad is already being posted. Try again in a moment.");
  let started = Date.now();
  routility_ads_in_flight = started;
  try {
    let session = await routility_ads_session();
    if (!session.signed_in)
      throw Object.assign(new Error("Sign in on RoUtility first."), { signin: true });
    let auth = await fetch_with_timeout("https://users.roblox.com/v1/users/authenticated", {
      credentials: "include",
    });
    let me = auth.ok ? await auth.json().catch(() => null) : null;
    if (me?.id == null) throw new Error("Sign in to Roblox in this browser first.");
    let inv = await trade_ads_fetch_inventory_collectibles(me.id);
    let owned_counts = {};
    for (let row of inv || []) {
      let id = Number(row?.assetId);
      if (Number.isFinite(id) && id > 0)
        owned_counts[id] = (owned_counts[id] || 0) + Math.max(1, Number(row?.copyCount) || 1);
    }
    let config = await routility_ads_get_config();
    config.runtime_user_id = me.id;
    config.site = "routility";
    let item_data = await get_cached_item_data();
    if (!item_data?.items)
      throw new Error("Item values are still loading. Open the extension again in a few seconds.");
    let body = await trade_ads_build_post_body(config, item_data, owned_counts, inv);
    // RoUtility lists dynamic heads under the face ids Rolimons posts, never the bundle id.
    let ids = { offer: body.offer_item_ids, request: body.request_item_ids };
    let status = await routility_ads_post({
      offer_ids: ids.offer,
      request_ids: ids.request,
      request_tags: body.request_tags,
      robux: body.offer_robux || 0,
      note: config.note,
    });
    if (!status.ok) throw Object.assign(new Error(status.error), { signin: status.signin });
    if (config.request_random)
      await set_local_value(trade_ads_last_random_request_ids_key, (ids.request || []).map(Number));
    let face_map = await trade_ads_face_bundle_map().catch(() => ({}));
    let recent = (await get_local_value(routility_ads_recent_key)) || [];
    recent.unshift({
      at: Date.now(),
      offers: trade_ads_item_summaries(ids.offer, item_data, face_map),
      requests: trade_ads_item_summaries(ids.request, item_data, face_map),
    });
    await set_local_values({
      [routility_ads_recent_key]: recent.slice(0, 5),
      [routility_ads_last_post_key]: Date.now(),
      [routility_ads_anchor_key]: null,
    });
    await routility_ads_clear_failure();
    return { ok: true, body };
  } finally {
    if (routility_ads_in_flight === started) routility_ads_in_flight = 0;
  }
}

async function routility_ads_next_due() {
  let cfg = await routility_ads_get_config();
  if (cfg.posting_paused) return null;
  let need = cfg.auto_interval_minutes * 60 * 1000;
  let values = await get_local_values([routility_ads_last_post_key, routility_ads_anchor_key, routility_ads_retry_after_key]);
  let last = Number(values[routility_ads_last_post_key]) || 0;
  let anchor = Number(values[routility_ads_anchor_key]) || 0;
  let due = last ? last + need : anchor ? anchor + need : Date.now() + need;
  return Math.max(due, Number(values[routility_ads_retry_after_key]) || 0);
}

async function routility_ads_tick() {
  if (routility_ads_in_flight && Date.now() - routility_ads_in_flight < 5 * 60 * 1000) return;
  let cfg = await routility_ads_get_config();
  if (cfg.posting_paused) return;
  let due = await routility_ads_next_due();
  if (due == null || Date.now() < due) return;
  try {
    await routility_ads_post_now();
  } catch (e) {
    let fails = (Number(await get_local_value(routility_ads_fail_count_key)) || 0) + 1;
    // Signed out waits for the user; other failures back off like Rolimons does.
    let wait_min = e?.signin
      ? 30
      : trade_ads_retry_backoff_minutes[Math.min(fails, trade_ads_retry_backoff_minutes.length) - 1];
    await set_local_values({
      [routility_ads_last_error_key]: String(e?.message || e),
      [routility_ads_fail_count_key]: fails,
      [routility_ads_retry_after_key]: Date.now() + wait_min * 60 * 1000,
    });
  }
}

async function routility_ads_sync_alarm() {
  let cfg = await routility_ads_get_config();
  if (cfg.posting_paused) {
    await chrome.alarms.clear(routility_ads_alarm_name);
    await routility_ads_clear_failure();
    return;
  }
  let values = await get_local_values([routility_ads_last_post_key, routility_ads_anchor_key]);
  if (!values[routility_ads_last_post_key] && !values[routility_ads_anchor_key])
    await set_local_value(routility_ads_anchor_key, Date.now());
  await nte_ensure_alarm(routility_ads_alarm_name, { delayInMinutes: 1, periodInMinutes: 1 });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === routility_ads_alarm_name) routility_ads_tick().catch(() => {});
});

// Alarms can be lost on browser restart or update; re-arm from the saved config, like Rolimons does.
chrome.runtime.onStartup.addListener(() => routility_ads_sync_alarm().catch(() => {}));
chrome.runtime.onInstalled.addListener(() => routility_ads_sync_alarm().catch(() => {}));
setTimeout(() => routility_ads_sync_alarm().catch(() => {}), 0);
// A settings import writes the config directly; follow it.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[routility_ads_config_key]) routility_ads_sync_alarm().catch(() => {});
});

async function routility_ads_status() {
  let [session, auth] = await Promise.all([
    routility_ads_session().catch(() => ({ signed_in: false, checked: false })),
    fetch("https://users.roblox.com/v1/users/authenticated", { credentials: "include" }).catch(() => null),
  ]);
  let me = auth?.ok ? await auth.json().catch(() => ({})) : {};
  let config = await routility_ads_get_config();
  let item_data = await get_cached_item_data();
  let slot_item_metrics = {};
  let slots = [...(config.offer_slots || []), ...(config.request_slots || [])];
  for (let preset of config.presets || []) {
    if (preset) slots.push(...(preset.offer_slots || []), ...(preset.request_slots || []));
  }
  slots.push(...(Array.isArray(config.random_blocked_ids) ? config.random_blocked_ids : []));
  for (let slot of slots) {
    if (slot == null || !Number.isFinite(Number(slot))) continue;
    let row = get_rolimons_item(item_data, Number(slot));
    if (Array.isArray(row)) slot_item_metrics[String(Number(slot))] = trade_ads_row_ui_metrics(row);
  }
  let values = await get_local_values([routility_ads_last_error_key, routility_ads_last_post_key, routility_ads_recent_key]);
  return {
    site: "routility",
    roblox: me?.id != null ? { id: me.id, name: me.name || "" } : null,
    // The settings window shows the ad builder once this is true (Rolimons uses it for verification).
    verified: session.signed_in === true || session.checked === false,
    routility: session,
    config,
    slot_item_metrics,
    last_auto_error: values[routility_ads_last_error_key],
    last_auto_post_at: values[routility_ads_last_post_key],
    next_auto_post_due_at: await routility_ads_next_due(),
    recent_posts: values[routility_ads_recent_key] || [],
  };
}

function routility_ads_handle_message(message, respond) {
  if (message?.type === "routility_ads_get_status") {
    routility_ads_status().then(respond).catch(() => respond(null));
    return true;
  }
  if (message?.type === "routility_ads_get_next_due") {
    routility_ads_next_due()
      .then((due) => respond({ next_auto_post_due_at: due }))
      .catch(() => respond({ next_auto_post_due_at: null }));
    return true;
  }
  if (message?.type === "routility_ads_save_config" && message.config && typeof message.config === "object") {
    (async () => {
      let prev = await routility_ads_get_config();
      let next = trade_ads_normalize_config(message.config);
      await set_local_value(routility_ads_config_key, next);
      let fields = (c) =>
        JSON.stringify([c.offer_slots, c.request_slots, c.offer_random, c.request_random, c.request_demand_min, c.offer_robux, c.posting_paused, c.auto_interval_minutes]);
      if (fields(prev) !== fields(next)) await routility_ads_clear_failure();
      await routility_ads_sync_alarm();
      respond({ ok: true });
    })().catch((e) => respond({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  if (message?.type === "routility_ads_post") {
    routility_ads_post_now()
      .then((result) => respond({ ok: true, ...result }))
      .catch((e) => respond({ ok: false, error: e?.message || String(e), signin: e?.signin === true }));
    return true;
  }
  if (message?.type === "routility_ads_open_mine") {
    Promise.resolve(chrome.tabs.create({ url: routility_ads_mine_url }))
      .then(() => respond({ ok: true }))
      .catch(() => respond({ ok: false }));
    return true;
  }
  if (message?.type === "routility_ads_session") {
    routility_ads_session()
      .then(respond)
      .catch(() => respond({ signed_in: false, checked: false }));
    return true;
  }
  if (message?.type !== "routility_ads_open_signin") return false;
  Promise.resolve(chrome.tabs.create({ url: routility_ads_signin_url }))
    .then(() => respond({ ok: true }))
    .catch(() => respond({ ok: false }));
  return true;
}
