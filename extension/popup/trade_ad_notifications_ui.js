(function () {
  "use strict";
  const trade_ad_notif_poll_ms = 60000;
  const trade_ad_notif_scroll_load_threshold_px = 48;
  let trade_ad_notif_rolimons_item_data = null;

  function trade_ad_notif_ensure_rolimons_item_data() {
    if (trade_ad_notif_rolimons_item_data) {
      return Promise.resolve(trade_ad_notif_rolimons_item_data);
    }
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage("getDataPeriodic", (data) => {
          trade_ad_notif_rolimons_item_data = data || null;
          resolve(trade_ad_notif_rolimons_item_data);
        });
      } catch {
        resolve(null);
      }
    });
  }

  function trade_ad_notif_rolimons_item_url(item_id) {
    if (
      typeof RolimonsItemDetails !== "undefined" &&
      RolimonsItemDetails.profile_url
    ) {
      return RolimonsItemDetails.profile_url(
        item_id,
        trade_ad_notif_rolimons_item_data,
      );
    }
    let key = String(item_id ?? "").trim();
    if (!key) return "https://www.rolimons.com/";
    let is_bundle = !!(
      trade_ad_notif_rolimons_item_data?.bundleIds &&
      trade_ad_notif_rolimons_item_data.bundleIds[key]
    );
    let segment = is_bundle ? "bundle" : "item";
    return `https://www.rolimons.com/${segment}/${encodeURIComponent(key)}`;
  }

  function trade_ad_notif_normalize_label(value) {
    if (
      typeof RolimonsItemDetails !== "undefined" &&
      RolimonsItemDetails.normalize_item_name
    ) {
      return RolimonsItemDetails.normalize_item_name(value);
    }
    return String(value || "")
      .replace(/\s*#\d+\s*$/g, "")
      .toLowerCase()
      .replace(/[#,()\-:'`"]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function trade_ad_notif_find_bundle_thumb_id(asset_id, name, acronym) {
    let item_data = trade_ad_notif_rolimons_item_data;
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

  function trade_ad_notif_resolve_item_thumb(item_id, item) {
    let num = Number(item_id);
    if (!Number.isFinite(num) || num <= 0) {
      return { thumbId: 0, thumbType: "Asset" };
    }
    if (Number(item?.thumbId) > 0) {
      return {
        thumbId: Number(item.thumbId),
        thumbType: item.thumbType === "Bundle" ? "Bundle" : "Asset",
      };
    }
    let name = String(item?.name || "").trim();
    let acronym = String(item?.acronym || "").trim();
    let bundle_key = trade_ad_notif_find_bundle_thumb_id(num, name, acronym);
    if (bundle_key) {
      return { thumbId: Number(bundle_key), thumbType: "Bundle" };
    }
    if (trade_ad_notif_rolimons_item_data?.bundleIds?.[String(num)]) {
      return { thumbId: num, thumbType: "Bundle" };
    }
    return { thumbId: num, thumbType: "Asset" };
  }

  const trade_ad_notif_tag_slug_by_code = {
    1: "demand",
    2: "rares",
    3: "robux",
    4: "any",
    5: "upgrade",
    6: "downgrade",
    7: "rap",
    9: "wishlist",
    10: "adds",
  };

  function trade_ad_notif_send(type, payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type, ...(payload || {}) }, (r) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(r || { ok: false });
        });
      } catch (err) {
        resolve({ ok: false, error: err?.message || String(err) });
      }
    });
  }

  function trade_ad_notif_format_number(n) {
    let v = Number(n);
    if (!Number.isFinite(v)) return "—";
    if (typeof format_number === "function") return format_number(v);
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
    return String(Math.round(v));
  }

  function trade_ad_notif_normalize_thresholds(state) {
    let amount = Math.max(0, Number(state?.minOverpayAmount));
    let percent = Math.max(0, Number(state?.minOverpayPercent));
    if (!Number.isFinite(amount)) amount = 2000;
    if (!Number.isFinite(percent)) percent = 2.5;
    return { amount, percent };
  }

  function trade_ad_notif_threshold_badge(state) {
    let thresholds = trade_ad_notif_normalize_thresholds(state);
    let parts = [];
    if (thresholds.percent > 0) {
      let pct = thresholds.percent;
      parts.push(`${Number(pct % 1 ? pct.toFixed(1) : pct)}%`);
    }
    if (thresholds.amount > 0) {
      parts.push(`${trade_ad_notif_format_number(thresholds.amount)}+`);
    }
    return parts.length ? parts.join(" · ") : "Any";
  }

  function trade_ad_notif_threshold_label(state) {
    let thresholds = trade_ad_notif_normalize_thresholds(state);
    let parts = [];
    if (thresholds.percent > 0) {
      parts.push(`${Number(thresholds.percent.toFixed(2))}%`);
    }
    if (thresholds.amount > 0) {
      parts.push(`${trade_ad_notif_format_number(thresholds.amount)}+`);
    }
    return parts.length ? parts.join(" + ") : "Any profit";
  }

  function trade_ad_notif_format_relative(ms) {
    if (typeof format_relative_time === "function") {
      return format_relative_time(Number(ms));
    }
    let diff = Date.now() - Number(ms);
    if (!Number.isFinite(diff) || diff < 0) return "just now";
    let m = Math.floor(diff / 60000);
    if (m < 1) return "just now";
    if (m < 60) return `${m}m ago`;
    let h = Math.floor(m / 60);
    if (h < 48) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  }

  function trade_ad_notif_asset_id_from_tradable_row(row) {
    let target_id = parseInt(
      row?.itemTarget?.targetId ?? row?.assetId ?? row?.id ?? 0,
      10,
    );
    return Number.isFinite(target_id) && target_id > 0 ? target_id : 0;
  }

  function trade_ad_notif_collect_uaids_from_tradable_row(row) {
    let out = [];
    let seen = new Set();
    let push_id = (raw) => {
      let value = String(raw || "").trim();
      if (!value || seen.has(value)) return;
      seen.add(value);
      out.push(value);
    };

    // Legacy/single-instance shapes.
    push_id(row?.collectibleItemInstanceId);
    push_id(row?.collectibleItemInstance?.collectibleItemInstanceId);

    // Current tradableitems response shape: item -> instances[].
    let instances = Array.isArray(row?.instances) ? row.instances : [];
    for (let inst of instances) {
      if (inst?.isOnHold === true) continue;
      push_id(inst?.collectibleItemInstanceId);
    }
    return out;
  }

  async function trade_ad_notif_fetch_tradable_uaids(user_id, wanted_asset_ids) {
    let wanted_list = Array.from(wanted_asset_ids || [])
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id) && id > 0)
      .map((id) => String(id));
    let need_counts = new Map();
    for (let key of wanted_list) {
      need_counts.set(key, (need_counts.get(key) || 0) + 1);
    }
    let need = new Set(
      Array.from(wanted_asset_ids || [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0)
        .map((id) => String(id)),
    );
    let by_asset = new Map(); // assetId -> string[] of ciiids
    if (!need.size) return by_asset;

    let cursor = "";
    let limit = "100";
    for (let page = 0; page < 120; page++) {
      let params = new URLSearchParams({
        sortBy: "CreationTime",
        sortOrder: "Desc",
        limit,
      });
      if (cursor) params.set("cursor", cursor);
      let url = `https://trades.roblox.com/v2/users/${user_id}/tradableitems?${params.toString()}`;
      let res = await fetch(url, { credentials: "include" }).catch(() => null);
      if (!res) break;
      if (res.status === 500 && limit === "100") {
        limit = "50";
        continue;
      }
      if (!res.ok) break;
      let body = await res.json().catch(() => null);
      let rows = Array.isArray(body?.items) ? body.items : [];
      for (let row of rows) {
        let asset_id = trade_ad_notif_asset_id_from_tradable_row(row);
        if (!(asset_id > 0)) continue;
        let key = String(asset_id);
        if (!need.has(key)) continue;
        let bucket = by_asset.get(key) || [];
        let need_count = Number(need_counts.get(key) || 0);
        if (bucket.length >= need_count) continue;
        let uaids = trade_ad_notif_collect_uaids_from_tradable_row(row);
        if (!uaids.length) continue;
        for (let uaid of uaids) {
          if (bucket.length >= need_count) break;
          if (!bucket.includes(uaid)) bucket.push(uaid);
        }
        by_asset.set(key, bucket);
      }
      cursor = body?.nextPageCursor || "";
      let complete = true;
      for (let [key, count] of need_counts.entries()) {
        let bucket = by_asset.get(key) || [];
        if (bucket.length < count) {
          complete = false;
          break;
        }
      }
      if (complete) return by_asset;
      if (!cursor) break;
    }
    return by_asset;
  }

  async function trade_ad_notif_get_authenticated_user_id() {
    let res = await fetch("https://users.roblox.com/v1/users/authenticated", {
      credentials: "include",
    }).catch(() => null);
    if (!res?.ok) return 0;
    let body = await res.json().catch(() => null);
    let user_id = Number(body?.id);
    return Number.isFinite(user_id) && user_id > 0 ? user_id : 0;
  }

  async function trade_ad_notif_build_send_trade_url(
    partner_id,
    wanted_id,
    offer_ids,
    offer_robux = 0,
  ) {
    let pid = Number(partner_id);
    let wid = Number(wanted_id);
    let robux = Math.max(0, Math.floor(Number(offer_robux) || 0));
    let offers = Array.from(offer_ids || [])
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id) && id > 0);
    let base = `https://www.roblox.com/users/${encodeURIComponent(String(pid || ""))}/trade`;
    let add_robux_param = (url) => {
      if (!(robux > 0)) return url;
      try {
        let u = new URL(url);
        u.searchParams.set("nte_offer_robux", String(robux));
        return u.toString();
      } catch {
        return url;
      }
    };
    if (!(pid > 0) || !(wid > 0) || !offers.length)
      return add_robux_param(base);

    let my_user_id = await trade_ad_notif_get_authenticated_user_id();
    if (!(my_user_id > 0)) return base;

    let my_map = await trade_ad_notif_fetch_tradable_uaids(my_user_id, [wid]);
    let partner_map = await trade_ad_notif_fetch_tradable_uaids(pid, offers);

    let my_bucket = my_map.get(String(wid)) || [];
    let my_uaid = my_bucket[0];
    if (!my_uaid) return add_robux_param(base);
    let offer_uaids = [];
    for (let id of offers) {
      let key = String(id);
      let bucket = (partner_map.get(key) || []).slice();
      let uaid = bucket.shift();
      if (!uaid) return add_robux_param(base);
      partner_map.set(key, bucket);
      offer_uaids.push(uaid);
    }
    // Roblox trade URL expects your offered UAIDs in oitems, requested UAIDs in ritems.
    return add_robux_param(
      `${base}?oitems=${String(my_uaid)}&ritems=${offer_uaids.join(",")}`,
    );
  }

  function trade_ad_notif_slot_html(item, extra_class) {
    let cls = extra_class ? ` ${extra_class}` : "";
    if (!item) {
      return `<div class="ta-notif-slot ta-notif-slot-empty${cls}">
        <div class="ta-notif-thumb ta-notif-thumb-empty" aria-hidden="true"></div>
      </div>`;
    }
    let item_id = Number(item.id);
    if (!Number.isFinite(item_id) || item_id <= 0) {
      return `<div class="ta-notif-slot ta-notif-slot-empty${cls}">
        <div class="ta-notif-thumb ta-notif-thumb-empty" aria-hidden="true"></div>
      </div>`;
    }
    let item_url = trade_ad_notif_rolimons_item_url(item_id);
    let thumb = trade_ad_notif_resolve_item_thumb(item_id, item);
    return `<a class="ta-notif-slot${cls}" href="${item_url}" target="_blank" rel="noopener noreferrer" title="Open item on Rolimons">
      ${trade_ad_notif_thumb_html(item_id, "", thumb.thumbType, thumb.thumbId)}
    </a>`;
  }

  function trade_ad_notif_robux_slot_html(amount) {
    let robux = Math.max(0, Math.floor(Number(amount) || 0));
    if (!(robux > 0)) return "";
    let label = trade_ad_notif_format_number(robux);
    let icon_url = "";
    try {
      icon_url = chrome.runtime.getURL("elements/robux.png");
    } catch {}
    return `<div class="ta-notif-slot ta-notif-slot-robux" title="${escape_html(`${label} Robux`)}">
      ${icon_url ? `<img class="ta-notif-robux-icon" src="${escape_html(icon_url)}" alt="" decoding="async" />` : ""}
      <span class="ta-notif-robux-text">${escape_html(label)}</span>
    </div>`;
  }

  function trade_ad_notif_tag_slot_html(tag_slug, extra_class) {
    let cls = extra_class ? ` ${extra_class}` : "";
    if (!tag_slug) return trade_ad_notif_slot_html(null, cls);
    let src = `https://www.rolimons.com/images/tradetag${tag_slug}-420.png`;
    return `<div class="ta-notif-slot ta-notif-slot-tag${cls}">
      <img class="ta-notif-thumb ta-notif-thumb-tag" src="${src}" alt="${escape_html(tag_slug)}" loading="lazy" decoding="async" />
    </div>`;
  }

  function trade_ad_notif_item_row(item_id) {
    let key = String(item_id ?? "").trim();
    if (!key) return null;
    return trade_ad_notif_rolimons_item_data?.items?.[key] || null;
  }

  function trade_ad_notif_item_is_rare(item_id) {
    let row = trade_ad_notif_item_row(item_id);
    if (!row) return false;
    if (
      typeof RolimonsItemDetails !== "undefined" &&
      RolimonsItemDetails.is_item_rare
    ) {
      return RolimonsItemDetails.is_item_rare(row);
    }
    return (
      Array.isArray(row) &&
      (Number(row[9]) === 1 || (Number(row[8]) === 1 && row.length < 11))
    );
  }

  function trade_ad_notif_item_is_projected(item_id) {
    let row = trade_ad_notif_item_row(item_id);
    return Array.isArray(row) && Number(row[7]) === 1;
  }

  function trade_ad_notif_thumb_flag_urls() {
    try {
      return {
        rare: chrome.runtime.getURL("assets/rare.png"),
        projected: chrome.runtime.getURL("assets/projected.png"),
      };
    } catch {
      return { rare: "", projected: "" };
    }
  }

  function trade_ad_notif_thumb_flags_html(item_id) {
    let rare = trade_ad_notif_item_is_rare(item_id);
    let projected = trade_ad_notif_item_is_projected(item_id);
    if (!rare && !projected) return "";
    let urls = trade_ad_notif_thumb_flag_urls();
    let parts = [];
    if (rare && urls.rare) {
      parts.push(
        `<img class="ta-notif-thumb-flag ta-notif-thumb-flag-rare" src="${escape_html(urls.rare)}" alt="" title="Rare" decoding="async" />`,
      );
    }
    if (projected && urls.projected) {
      parts.push(
        `<img class="ta-notif-thumb-flag ta-notif-thumb-flag-projected" src="${escape_html(urls.projected)}" alt="" title="Projected" decoding="async" />`,
      );
    }
    if (!parts.length) return "";
    return `<span class="ta-notif-thumb-flags" aria-hidden="true">${parts.join("")}</span>`;
  }

  function trade_ad_notif_thumb_kind_for_id(item_id, thumb_type) {
    if (thumb_type === "Bundle") return "bundle";
    let key = String(item_id ?? "").trim();
    if (
      key &&
      trade_ad_notif_rolimons_item_data?.bundleIds &&
      trade_ad_notif_rolimons_item_data.bundleIds[key]
    ) {
      return "bundle";
    }
    return "asset";
  }

  function trade_ad_notif_thumb_html(
    asset_id,
    extra_class,
    thumb_type,
    thumb_id,
  ) {
    let cls = extra_class ? ` ${extra_class}` : "";
    let tid = Number(thumb_id ?? asset_id);
    let kind =
      thumb_type === "Bundle"
        ? "bundle"
        : trade_ad_notif_thumb_kind_for_id(tid, thumb_type);
    let img = `<img class="ta-notif-thumb${cls}" src="${escape_html(trade_ads_thumb_placeholder_src)}" alt="" data-thumb-aid="${tid}" data-thumb-kind="${kind}" data-thumb-pending="1" decoding="async" />`;
    let flags = trade_ad_notif_thumb_flags_html(tid);
    if (!flags) return img;
    return `<span class="ta-notif-thumb-wrap">${img}${flags}</span>`;
  }

  function trade_ad_notif_prefetch_watch_items() {
    if (globalThis.__taNotifWatchPrefetching) return;
    globalThis.__taNotifWatchPrefetching = true;
    trade_ad_notif_send("trade_ad_notifications_get_watch_items")
      .then((res) => {
        if (res?.ok && Array.isArray(res.items)) {
          globalThis.__taNotifWatchItemsCache = res;
        }
      })
      .catch(() => {})
      .finally(() => {
        globalThis.__taNotifWatchPrefetching = false;
      });
  }

  async function trade_ad_notif_resolve_thumbs(root) {
    if (!root || typeof trade_ads_fill_thumbnails !== "function") return;
    await trade_ads_fill_thumbnails(root);
  }

  function trade_ad_notif_card_html(match) {
    let user = escape_html(match.username || "Trader");
    let partner_id = Number(match.userId);
    let profile_url = `https://www.roblox.com/users/${encodeURIComponent(String(match.userId || ""))}/profile`;
    let roli = `https://www.rolimons.com/player/${encodeURIComponent(String(match.userId))}`;
    let trades = `https://www.rolimons.com/playertrades/${encodeURIComponent(String(match.userId))}`;
    let wanted = match.wantedItem || {};
    let offers = Array.isArray(match.offerItems) ? match.offerItems : [];
    let want_tags = [
      ...(Array.isArray(match.wantTags) ? match.wantTags : []),
      ...(Array.isArray(match.requestTags) ? match.requestTags : []),
    ];
    let seen_tags = new Set();
    let want_tag_slots = want_tags
      .map((tag) => Number(tag))
      .filter((tag) => Number.isFinite(tag))
      .filter((tag) => {
        if (seen_tags.has(tag)) return false;
        seen_tags.add(tag);
        return true;
      })
      .map((tag) => trade_ad_notif_tag_slug_by_code[tag] || "")
      .filter((slug) => slug && slug !== "any")
      // Adds goes first: an ad that asks for adds must always say so.
      .sort((a, b) => (b === "adds") - (a === "adds"))
      .slice(0, 3)
      .map((slug) => trade_ad_notif_tag_slot_html(slug));
    let offered_ids = offers
      .map((it) => Number(it?.id))
      .filter((id) => Number.isFinite(id) && id > 0)
      .join(",");
    let wanted_id = Number(wanted?.id);
    let send_trade_fallback_url = `https://www.roblox.com/users/${encodeURIComponent(String(match.userId || ""))}/trade`;
    let have_robux = Math.max(0, Math.floor(Number(match.haveRobux) || 0));
    let offer_item_cap = have_robux > 0 ? 3 : 4;
    let offer_slot_parts = offers
      .slice(0, offer_item_cap)
      .map((it) => trade_ad_notif_slot_html(it));
    if (have_robux > 0)
      offer_slot_parts.push(trade_ad_notif_robux_slot_html(have_robux));
    while (offer_slot_parts.length < 4) {
      offer_slot_parts.push(trade_ad_notif_slot_html(null));
    }
    offer_slot_parts = offer_slot_parts.slice(0, 4);
    let offer_slots = offer_slot_parts.join("");
    let want_slots = [
      trade_ad_notif_slot_html(wanted || null, wanted ? "ta-notif-slot-wanted" : ""),
      ...want_tag_slots,
    ]
      .concat([
        trade_ad_notif_slot_html(null),
        trade_ad_notif_slot_html(null),
        trade_ad_notif_slot_html(null),
        trade_ad_notif_slot_html(null),
      ])
      .slice(0, 4)
      .join("");
    let offer_total = trade_ad_notif_format_number(match.haveTotal);
    let want_total = trade_ad_notif_format_number(match.wantTotal);
    let overpay = trade_ad_notif_format_number(match.overpayAmount);
    let created_ms =
      Number(match.createdAt) > 1e12
        ? Number(match.createdAt)
        : Number(match.createdAt) * 1000;
    let when = trade_ad_notif_format_relative(created_ms);

    return `<article class="ta-notif-card" data-ad-id="${escape_html(String(match.adId))}">
      <div class="ta-notif-card-top">
        <div class="ta-notif-user">
          <a class="ta-notif-username" href="${escape_html(profile_url)}" target="_blank" rel="noopener noreferrer">${user}</a>
          <span class="ta-notif-time">${escape_html(when)}</span>
        </div>
        <div class="ta-notif-overpay-badge" title="Offer total vs your item value">
          <span class="ta-notif-overpay-v">+${escape_html(overpay)}</span>
        </div>
      </div>
      <div class="ta-notif-trade-grid">
        <div class="ta-notif-side-head ta-notif-side-head-offer">
          <span class="ta-notif-side-label">They offer</span>
          <span class="ta-notif-side-value">${escape_html(offer_total)}</span>
        </div>
        <div class="ta-notif-side-head ta-notif-side-head-want">
          <span class="ta-notif-side-label">For your</span>
          <span class="ta-notif-side-value">${escape_html(want_total)}</span>
        </div>
        <div class="ta-notif-slot-row ta-notif-slot-row-offer">${offer_slots}</div>
        <div class="ta-notif-arrow" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>
        </div>
        <div class="ta-notif-slot-row ta-notif-slot-row-want">
          ${want_slots}
        </div>
      </div>
      <div class="ta-notif-card-foot">
        <button
          type="button"
          class="ta-notif-send-trade ta-notif-link"
          data-partner-id="${escape_html(String(Number.isFinite(partner_id) ? partner_id : 0))}"
          data-wanted-id="${escape_html(String(Number.isFinite(wanted_id) ? wanted_id : 0))}"
          data-offer-ids="${escape_html(offered_ids)}"
          data-offer-robux="${escape_html(String(have_robux))}"
          data-fallback-url="${escape_html(send_trade_fallback_url)}"
        >Send Trade</button>
        <a class="ta-notif-link ta-notif-link-muted" href="${roli}" target="_blank" rel="noopener noreferrer">Rolimons Profile</a>
        <button
          type="button"
          class="ta-notif-dismiss-btn"
          data-ad-id="${escape_html(String(match.adId))}"
          title="Hide this trade alert"
        >Don't see again</button>
      </div>
    </article>`;
  }

  function trade_ad_notif_countdown_label(state) {
    if (state?.enabled !== true) return "Auto refresh: off";
    if (state?.__taNotifScanning === true) return "Scanning feed...";
    let last = Number(state?.lastPollAt || 0);
    if (!Number.isFinite(last) || last <= 0) return "Next refresh: 01:00";
    let next = last + trade_ad_notif_poll_ms;
    let now = Date.now();
    let remain = Math.max(0, next - now);
    const overdue_ms = 30000;
    if (next + overdue_ms < now) return "Waiting for the next check";
    if (remain <= 1200) return "Refreshing soon...";
    let sec = Math.ceil(remain / 1000);
    let mm = Math.floor(sec / 60);
    let ss = sec % 60;
    return `Next refresh: ${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  }

  function trade_ad_notif_normalize_ignore_names(list) {
    let out = [];
    let seen = new Set();
    for (let raw of Array.isArray(list) ? list : []) {
      let value = String(raw || "").trim();
      if (!value) continue;
      let key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
    return out.slice(0, 1000);
  }

  // Reads this panel's export, a plain list of names (JSON array or one per line) and Mass Sending block lists.
  function trade_ad_notif_parse_ignore_import(text) {
    let raw = String(text || "").trim();
    let rows;
    if (/^[\[{]/.test(raw)) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error("That file is not valid JSON.");
      }
      rows = Array.isArray(parsed)
        ? parsed
        : parsed?.users || parsed?.ignoredUsers || parsed?.blocked_users || parsed?.blocklist;
      if (!Array.isArray(rows)) throw new Error("No usernames found in that file.");
    } else {
      rows = raw.split(/[\r\n,]+/g);
    }
    let names = [];
    for (let row of rows) {
      let name = String(typeof row === "string" ? row : row?.name || row?.username || "").trim();
      // Roblox usernames only, which also drops the "User 123" placeholders of id-only block lists.
      if (/^[A-Za-z0-9_]{3,20}$/.test(name)) names.push(name);
    }
    return names;
  }

  function trade_ad_notif_download_ignore_list(names) {
    let payload = {
      type: "extension-trade-ad-ignore-list",
      version: 1,
      exported_at: new Date().toISOString(),
      users: names,
    };
    let url = URL.createObjectURL(
      new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }),
    );
    let link = document.createElement("a");
    link.href = url;
    link.download = `trade-ad-ignore-list-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function trade_ad_notif_watch_badge_label(state) {
    let total = Math.max(0, Number(state?.watchableItemCount) || 0);
    let disabled = Array.isArray(state?.disabledWantItemIds)
      ? state.disabledWantItemIds.length
      : 0;
    if (total > 0) {
      let enabled = Math.max(0, total - disabled);
      return `${enabled}/${total}`;
    }
    if (disabled > 0) return `−${disabled}`;
    return "All";
  }

  function trade_ad_notif_update_threshold_badge(root, state) {
    let badge = root?.querySelector("#ta-notif-threshold-badge");
    if (!badge) return;
    badge.textContent = trade_ad_notif_threshold_badge(state);
  }

  function trade_ad_notif_update_watch_badge(root, state) {
    let badge = root?.querySelector("#ta-notif-watch-badge");
    if (!badge) return;
    badge.textContent = trade_ad_notif_watch_badge_label(state);
    let total = Math.max(0, Number(state?.watchableItemCount) || 0);
    let disabled = Array.isArray(state?.disabledWantItemIds)
      ? state.disabledWantItemIds.length
      : 0;
    badge.classList.toggle("is-partial", total > 0 && disabled > 0);
    badge.classList.toggle("is-all", total > 0 && disabled === 0);
  }

  function trade_ad_notif_watch_loading_html() {
    return `<div class="ta-notif-watch-loading">
      <span class="ta-notif-watch-loading-dot"></span>
      <span>Loading your items…</span>
    </div>`;
  }

  async function trade_ad_notif_open_watch_modal() {
    return new Promise((resolve) => {
      let existing = document.getElementById("ta-notif-watch-overlay");
      if (existing) existing.remove();

      let overlay = document.createElement("div");
      overlay.id = "ta-notif-watch-overlay";
      overlay.className = "ta-notif-watch-overlay";
      overlay.innerHTML = `
        <div class="ta-notif-watch-card" role="dialog" aria-modal="true" aria-labelledby="ta-notif-watch-title">
          <div class="ta-notif-watch-head">
            <div>
              <h3 id="ta-notif-watch-title" class="ta-notif-watch-title">Items</h3>
              <p class="ta-notif-watch-subtitle">Pick which of your items can trigger overpay alerts.</p>
            </div>
            <button type="button" class="ta-notif-watch-close" aria-label="Close watch items">✕</button>
          </div>
          <div class="ta-notif-watch-toolbar">
            <input type="search" id="ta-notif-watch-search" class="ta-notif-watch-search" placeholder="Search items..." spellcheck="false" />
            <div class="ta-notif-watch-quick">
              <button type="button" class="ta-notif-watch-quick-btn" data-role="all">Select all</button>
              <button type="button" class="ta-notif-watch-quick-btn" data-role="none">Deselect all</button>
            </div>
          </div>
          <div class="ta-notif-watch-body">
            <div class="ta-notif-watch-grid" id="ta-notif-watch-grid">${trade_ad_notif_watch_loading_html()}</div>
          </div>
          <div class="ta-notif-watch-foot">
            <span class="ta-notif-watch-count" id="ta-notif-watch-count"></span>
            <div class="ta-notif-watch-actions">
              <button type="button" class="ta-notif-watch-btn ta-notif-watch-btn-cancel" data-role="cancel">Cancel</button>
              <button type="button" class="ta-notif-watch-btn ta-notif-watch-btn-save" data-role="save">Save</button>
            </div>
          </div>
        </div>
      `;
      document.body.append(overlay);

      let card = overlay.querySelector(".ta-notif-watch-card");
      let grid = overlay.querySelector("#ta-notif-watch-grid");
      let search = overlay.querySelector("#ta-notif-watch-search");
      let count_el = overlay.querySelector("#ta-notif-watch-count");
      let close_btn = overlay.querySelector(".ta-notif-watch-close");
      let cancel_btn = overlay.querySelector('[data-role="cancel"]');
      let save_btn = overlay.querySelector('[data-role="save"]');
      let all_btn = overlay.querySelector('[data-role="all"]');
      let none_btn = overlay.querySelector('[data-role="none"]');

      let items = [];
      let enabled_by_id = new Map();
      let load_failed = false;

      let finish = (result) => {
        overlay.remove();
        resolve(result);
      };

      let update_count = () => {
        let enabled = 0;
        for (let row of items) {
          if (enabled_by_id.get(String(row.id)) === true) enabled++;
        }
        if (count_el) {
          count_el.textContent = `${enabled} of ${items.length} items watched`;
        }
      };

      let render_grid = () => {
        if (!grid) return;
        let query = String(search?.value || "")
          .trim()
          .toLowerCase();
        let visible = items.filter((row) => {
          if (!query) return true;
          let hay = `${row.name || ""} ${row.acronym || ""} ${row.id}`.toLowerCase();
          return hay.includes(query);
        });
        if (!visible.length) {
          grid.innerHTML = `<div class="ta-notif-watch-empty">No items match your search.</div>`;
          return;
        }
        grid.innerHTML = visible
          .map((row) => {
            let id = Number(row.id);
            let enabled = enabled_by_id.get(String(row.id)) === true;
            let label = escape_html(
              String(row.acronym || row.name || `Item ${id}`).trim(),
            );
            let value = trade_ad_notif_format_number(row.value);
            return `<button type="button" class="ta-notif-watch-item${enabled ? " is-on" : ""}" data-item-id="${escape_html(String(id))}" aria-pressed="${enabled ? "true" : "false"}" title="${label}">
              ${trade_ad_notif_thumb_html(id, "ta-notif-watch-thumb", row.thumbType, row.thumbId)}
              <span class="ta-notif-watch-item-meta">
                <span class="ta-notif-watch-item-name">${label}</span>
                <span class="ta-notif-watch-item-value">${escape_html(value)}</span>
              </span>
              <span class="ta-notif-watch-item-check" aria-hidden="true"></span>
            </button>`;
          })
          .join("");
        void trade_ad_notif_resolve_thumbs(grid);
      };

      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) finish(null);
      });
      card.addEventListener("click", (event) => event.stopPropagation());
      close_btn.addEventListener("click", () => finish(null));
      cancel_btn.addEventListener("click", () => finish(null));
      overlay.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          finish(null);
        }
      });

      search?.addEventListener("input", () => {
        render_grid();
      });

      all_btn?.addEventListener("click", () => {
        for (let row of items) enabled_by_id.set(String(row.id), true);
        render_grid();
        update_count();
      });
      none_btn?.addEventListener("click", () => {
        for (let row of items) enabled_by_id.set(String(row.id), false);
        render_grid();
        update_count();
      });

      grid?.addEventListener("click", (event) => {
        let btn = event.target.closest(".ta-notif-watch-item");
        if (!btn) return;
        let key = String(btn.dataset.itemId || "");
        if (!key) return;
        let next = enabled_by_id.get(key) !== true;
        enabled_by_id.set(key, next);
        btn.classList.toggle("is-on", next);
        btn.setAttribute("aria-pressed", next ? "true" : "false");
        update_count();
      });

      save_btn.addEventListener("click", () => {
        if (load_failed) return;
        // Still loading (or nothing to choose from): saving now would store an empty list and re-enable every item.
        if (!items.length) return finish(null);
        let disabled = [];
        for (let row of items) {
          if (enabled_by_id.get(String(row.id)) === true) continue;
          disabled.push(String(row.id));
        }
        finish(disabled);
      });

      let hydrate_items = (payload, keep_choices = false) => {
        let previous = enabled_by_id;
        items = Array.isArray(payload?.items) ? payload.items.slice() : [];
        enabled_by_id = new Map();
        load_failed = false;
        save_btn.disabled = false;
        for (let row of items) {
          let key = String(row.id);
          let keep = keep_choices && previous.has(key);
          enabled_by_id.set(key, keep ? previous.get(key) : row.enabled !== false);
        }
        render_grid();
        update_count();
      };

      let load_items = async () => {
        let cached = globalThis.__taNotifWatchItemsCache;
        if (cached?.items?.length) {
          hydrate_items(cached);
          trade_ad_notif_send("trade_ad_notifications_get_watch_items")
            .then((fresh) => {
              if (fresh?.ok && Array.isArray(fresh.items)) {
                globalThis.__taNotifWatchItemsCache = fresh;
                if (!overlay.isConnected) return;
                hydrate_items(fresh, true);
              }
            })
            .catch(() => {});
          return;
        }
        try {
          let payload = await trade_ad_notif_send(
            "trade_ad_notifications_get_watch_items",
          );
          if (!payload?.ok) {
            throw new Error(payload?.error || "Could not load your tradable items.");
          }
          globalThis.__taNotifWatchItemsCache = payload;
          if (!overlay.isConnected) return;
          hydrate_items(payload);
        } catch (err) {
          load_failed = true;
          save_btn.disabled = true;
          if (!grid) return;
          grid.innerHTML = `<div class="ta-notif-watch-empty">${escape_html(err?.message || String(err))}</div>`;
        }
      };

      setTimeout(() => search?.focus(), 0);
      void load_items();
    });
  }

  function trade_ad_notif_open_ignore_modal(current_names) {
    return new Promise((resolve) => {
      let existing = document.getElementById("ta-notif-ignore-overlay");
      if (existing) existing.remove();

      let overlay = document.createElement("div");
      overlay.id = "ta-notif-ignore-overlay";
      overlay.className = "ta-notif-ignore-overlay";
      let initial_value = trade_ad_notif_normalize_ignore_names(current_names).join("\n");
      overlay.innerHTML = `
        <div class="ta-notif-ignore-card" role="dialog" aria-modal="true" aria-labelledby="ta-notif-ignore-title">
          <div class="ta-notif-ignore-head">
            <div>
              <h3 id="ta-notif-ignore-title" class="ta-notif-ignore-title">Ignore List</h3>
              <p class="ta-notif-ignore-subtitle">One username per line. Ignored users ads will not show up.</p>
            </div>
            <button type="button" class="ta-notif-ignore-close" aria-label="Close ignore list">✕</button>
          </div>
          <div class="ta-notif-ignore-body">
            <textarea id="ta-notif-ignore-input" class="ta-notif-ignore-input" spellcheck="false" placeholder="TraderOne&#10;TraderTwo">${escape_html(initial_value)}</textarea>
            <div class="ta-notif-ignore-hint">Case-insensitive. Duplicates are removed automatically.</div>
          </div>
          <div class="ta-notif-ignore-actions">
            <button type="button" class="ta-notif-ignore-btn ta-notif-ignore-btn-cancel" data-role="cancel">Cancel</button>
            <button type="button" class="ta-notif-ignore-btn ta-notif-ignore-btn-save" data-role="save">Save List</button>
          </div>
        </div>
      `;
      document.body.append(overlay);

      let card = overlay.querySelector(".ta-notif-ignore-card");
      let input = overlay.querySelector("#ta-notif-ignore-input");
      let close_btn = overlay.querySelector(".ta-notif-ignore-close");
      let cancel_btn = overlay.querySelector('[data-role="cancel"]');
      let save_btn = overlay.querySelector('[data-role="save"]');

      let finish = (result) => {
        overlay.remove();
        resolve(result);
      };

      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) finish(null);
      });
      card.addEventListener("click", (event) => event.stopPropagation());
      close_btn.addEventListener("click", () => finish(null));
      cancel_btn.addEventListener("click", () => finish(null));
      overlay.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          finish(null);
        }
      });

      save_btn.addEventListener("click", () => {
        let lines = String(input.value || "")
          .split(/\r?\n/g)
          .map((s) => s.trim())
          .filter(Boolean);
        finish(trade_ad_notif_normalize_ignore_names(lines));
      });

      setTimeout(() => input.focus(), 0);
    });
  }

  function trade_ad_notif_open_threshold_modal(state) {
    return new Promise((resolve) => {
      let existing = document.getElementById("ta-notif-threshold-overlay");
      if (existing) existing.remove();

      let thresholds = trade_ad_notif_normalize_thresholds(state);
      let overlay = document.createElement("div");
      overlay.id = "ta-notif-threshold-overlay";
      overlay.className = "ta-notif-threshold-overlay";
      overlay.innerHTML = `
        <div class="ta-notif-threshold-card" role="dialog" aria-modal="true" aria-labelledby="ta-notif-threshold-title">
          <div class="ta-notif-threshold-head">
            <div>
              <h3 id="ta-notif-threshold-title" class="ta-notif-threshold-title">Profit Filter</h3>
              <p class="ta-notif-threshold-subtitle">Set the minimum overpay needed before an ad appears.</p>
            </div>
            <button type="button" class="ta-notif-threshold-close" aria-label="Close profit filter">✕</button>
          </div>
          <div class="ta-notif-threshold-body">
            <label class="ta-notif-threshold-field">
              <span>Minimum profit amount</span>
              <input type="number" min="0" step="100" id="ta-notif-min-amount" value="${escape_html(String(Math.round(thresholds.amount)))}" />
            </label>
            <label class="ta-notif-threshold-field">
              <span>Minimum profit percent</span>
              <input type="number" min="0" step="0.1" id="ta-notif-min-percent" value="${escape_html(String(Number(thresholds.percent.toFixed(2))))}" />
            </label>
            <p class="ta-notif-threshold-hint">Both enabled filters must pass. Set one to 0 to use only the other.</p>
          </div>
          <div class="ta-notif-threshold-actions">
            <button type="button" class="ta-notif-threshold-btn ta-notif-threshold-btn-cancel" data-role="cancel">Cancel</button>
            <button type="button" class="ta-notif-threshold-btn ta-notif-threshold-btn-save" data-role="save">Save Filter</button>
          </div>
        </div>
      `;
      document.body.append(overlay);

      let card = overlay.querySelector(".ta-notif-threshold-card");
      let amount_input = overlay.querySelector("#ta-notif-min-amount");
      let percent_input = overlay.querySelector("#ta-notif-min-percent");
      let close_btn = overlay.querySelector(".ta-notif-threshold-close");
      let cancel_btn = overlay.querySelector('[data-role="cancel"]');
      let save_btn = overlay.querySelector('[data-role="save"]');

      let finish = (result) => {
        overlay.remove();
        resolve(result);
      };

      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) finish(null);
      });
      card.addEventListener("click", (event) => event.stopPropagation());
      close_btn.addEventListener("click", () => finish(null));
      cancel_btn.addEventListener("click", () => finish(null));
      overlay.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          finish(null);
        }
      });

      save_btn.addEventListener("click", () => {
        finish({
          minOverpayAmount: Math.max(0, Number(amount_input.value) || 0),
          minOverpayPercent: Math.max(0, Number(percent_input.value) || 0),
        });
      });

      setTimeout(() => amount_input.focus(), 0);
    });
  }

  function trade_ad_notif_dismissed_row_html(row) {
    let name = escape_html(row?.username || "Trader");
    let wanted = escape_html(row?.wantedName || "item");
    let overpay = trade_ad_notif_format_number(row?.overpayAmount || 0);
    let ad_id = escape_html(String(row?.adId || ""));
    return `<div class="ta-notif-settings-dismissed-row" data-ad-id="${ad_id}">
      <div class="ta-notif-settings-dismissed-copy">
        <strong>${name}</strong>
        <span>+${overpay} for ${wanted}</span>
      </div>
      <button type="button" class="ta-notif-settings-restore-btn" data-ad-id="${ad_id}">Restore</button>
    </div>`;
  }

  function trade_ad_notif_open_settings_modal(state) {
    return new Promise((resolve) => {
      let existing = document.getElementById("ta-notif-settings-overlay");
      if (existing) existing.remove();

      let thresholds = trade_ad_notif_normalize_thresholds(state);
      let ignored = trade_ad_notif_normalize_ignore_names(state?.ignoredUsers || []);
      let dismissed = Array.isArray(state?.dismissedTrades)
        ? state.dismissedTrades.slice()
        : [];
      let ignore_projecteds = state?.ignoreProjecteds === true;
      let watch_label = trade_ad_notif_watch_badge_label(state);

      let overlay = document.createElement("div");
      overlay.id = "ta-notif-settings-overlay";
      overlay.className = "ta-notif-settings-overlay";
      overlay.innerHTML = `
        <div class="ta-notif-settings-card" role="dialog" aria-modal="true" aria-labelledby="ta-notif-settings-title">
          <div class="ta-notif-settings-head">
            <div>
              <h3 id="ta-notif-settings-title" class="ta-notif-settings-title">Alert Settings</h3>
              <p class="ta-notif-settings-subtitle">Profit, items, ignore list, and hidden trades.</p>
            </div>
            <button type="button" class="ta-notif-settings-close" aria-label="Close settings">✕</button>
          </div>
          <div class="ta-notif-settings-body">
            <section class="ta-notif-settings-section">
              <div class="ta-notif-settings-section-title">Profit filter</div>
              <div class="ta-notif-settings-grid">
                <label class="ta-notif-settings-field">
                  <span>Minimum profit amount</span>
                  <input type="number" min="0" step="100" id="ta-notif-settings-min-amount" value="${escape_html(String(Math.round(thresholds.amount)))}" />
                </label>
                <label class="ta-notif-settings-field">
                  <span>Minimum profit percent</span>
                  <input type="number" min="0" step="0.1" id="ta-notif-settings-min-percent" value="${escape_html(String(Number(thresholds.percent.toFixed(2))))}" />
                </label>
              </div>
              <p class="ta-notif-settings-hint">Both enabled filters must pass. Set one to 0 to use only the other.</p>
            </section>

            <section class="ta-notif-settings-section">
              <div class="ta-notif-settings-section-title">Offer filters</div>
              <label class="ta-notif-settings-toggle-row">
                <span>
                  <strong>Ignore projecteds</strong>
                  <em>Skip offers that include a projected item</em>
                </span>
                <input type="checkbox" id="ta-notif-settings-ignore-projecteds" ${ignore_projecteds ? "checked" : ""} />
              </label>
              <label class="ta-notif-settings-toggle-row">
                <span>
                  <strong>Hide repeat ads</strong>
                  <em>Show a trader's same ad once, not every repost</em>
                </span>
                <input type="checkbox" id="ta-notif-settings-hide-repeats" ${state?.hideRepeatAds === true ? "checked" : ""} />
              </label>
              <label class="ta-notif-settings-toggle-row">
                <span>
                  <strong>Include ads asking for adds</strong>
                  <em>Show ads with the Adds tag. The profit shown assumes you add nothing.</em>
                </span>
                <input type="checkbox" id="ta-notif-settings-include-adds" ${state?.includeAddsAds === true ? "checked" : ""} />
              </label>
              <div class="ta-notif-settings-row">
                <div>
                  <strong>Hide traders with many ads</strong>
                  <em>By trade ads posted. Also hides them on Rolimons' trade ads page.</em>
                </div>
                <select id="ta-notif-settings-hide-ad-tier" aria-label="Hide traders with many ads">
                  ${[
                    [0, "Off"],
                    [100, "100+ ads"],
                    [1000, "1,000+ ads"],
                    [10000, "10,000+ ads"],
                  ]
                    .map(
                      ([tier, label]) =>
                        `<option value="${tier}" ${Number(state?.hideAdTier) === tier ? "selected" : ""}>${label}</option>`,
                    )
                    .join("")}
                </select>
              </div>
              <div class="ta-notif-settings-row">
                <div>
                  <strong>Items</strong>
                  <em>Choose which items can trigger alerts</em>
                </div>
                <button type="button" class="ta-notif-settings-secondary-btn" id="ta-notif-settings-items-btn">
                  Manage <span id="ta-notif-settings-items-badge">${escape_html(watch_label)}</span>
                </button>
              </div>
            </section>

            <section class="ta-notif-settings-section"${chrome.notifications?.create ? "" : " hidden"}>
              <div class="ta-notif-settings-section-title">Browser</div>
              <label class="ta-notif-settings-toggle-row">
                <span>
                  <strong>Browser notifications</strong>
                  <em>Pops up when a new trade ad matches, even with this window closed. Several at once come as one.</em>
                </span>
                <input type="checkbox" id="ta-notif-settings-browser" ${state?.browserNotify === true ? "checked" : ""} />
              </label>
            </section>

            <section class="ta-notif-settings-section">
              <div class="ta-notif-settings-section-title">Discord</div>
              <label class="ta-notif-settings-toggle-row">
                <span>
                  <strong>Send alerts to Discord</strong>
                  <em>Each new trade ad goes to your webhook, with the trader's name, value and links</em>
                </span>
                <input type="checkbox" id="ta-notif-settings-webhook-enabled" ${state?.webhookEnabled === true ? "checked" : ""} />
              </label>
              <label class="ta-notif-settings-field">
                <span>Webhook link</span>
                <input type="url" id="ta-notif-settings-webhook-url" placeholder="https://discord.com/api/webhooks/..." spellcheck="false" autocomplete="off" value="${escape_html(state?.webhookUrl || "")}" />
              </label>
              <label class="ta-notif-settings-toggle-row">
                <span>
                  <strong>Ping me</strong>
                  <em>Mentions you, so Discord notifies you</em>
                </span>
                <input type="checkbox" id="ta-notif-settings-webhook-ping" ${state?.webhookPing === true ? "checked" : ""} />
              </label>
              <label class="ta-notif-settings-field">
                <span>Your Discord user ID</span>
                <input type="text" inputmode="numeric" id="ta-notif-settings-webhook-discord-id" placeholder="123456789012345678" spellcheck="false" autocomplete="off" value="${escape_html(state?.webhookDiscordId || "")}" />
              </label>
              <div class="ta-notif-settings-row">
                <div>
                  <strong>Test it</strong>
                  <em id="ta-notif-settings-webhook-status" role="status">${escape_html(state?.webhookLastError ? `Last send failed: ${state.webhookLastError}` : "Sends one alert to the webhook above.")}</em>
                </div>
                <button type="button" class="ta-notif-settings-secondary-btn" id="ta-notif-settings-webhook-test">Send a test</button>
              </div>
              <p class="ta-notif-settings-hint">Webhook: Server Settings → Integrations → Webhooks → Copy Webhook URL. User ID: turn on Developer Mode in Discord, then right-click your name → Copy User ID.</p>
            </section>

            <section class="ta-notif-settings-section">
              <div class="ta-notif-settings-section-head">
                <div class="ta-notif-settings-section-title">Ignore users</div>
                <div class="ta-notif-settings-io">
                  <button type="button" class="ta-notif-settings-text-btn" id="ta-notif-settings-ignore-import" title="Add usernames from a file">Import</button>
                  <button type="button" class="ta-notif-settings-text-btn" id="ta-notif-settings-ignore-export" title="Save this list as a file">Export</button>
                  <input type="file" id="ta-notif-settings-ignore-file" accept="application/json,.json,text/plain,.txt" hidden />
                </div>
              </div>
              <textarea id="ta-notif-settings-ignore-input" class="ta-notif-settings-textarea" spellcheck="false" placeholder="TraderOne&#10;TraderTwo">${escape_html(ignored.join("\n"))}</textarea>
              <p class="ta-notif-settings-hint" id="ta-notif-settings-ignore-hint">One username per line. Their ads will never show.</p>
            </section>

            <section class="ta-notif-settings-section">
              <div class="ta-notif-settings-section-head">
                <div class="ta-notif-settings-section-title">Hidden trades</div>
                <button type="button" class="ta-notif-settings-text-btn" id="ta-notif-settings-clear-dismissed" ${dismissed.length ? "" : "hidden"}>Clear all</button>
              </div>
              <div class="ta-notif-settings-dismissed-list" id="ta-notif-settings-dismissed-list">
                ${
                  dismissed.length
                    ? dismissed.map(trade_ad_notif_dismissed_row_html).join("")
                    : `<p class="ta-notif-settings-empty">No hidden trades yet. Use Don't see again on a card.</p>`
                }
              </div>
            </section>
          </div>
          <div class="ta-notif-settings-actions">
            <button type="button" class="ta-notif-settings-btn ta-notif-settings-btn-cancel" data-role="cancel">Cancel</button>
            <button type="button" class="ta-notif-settings-btn ta-notif-settings-btn-save" data-role="save">Save</button>
          </div>
        </div>
      `;
      document.body.append(overlay);

      let card = overlay.querySelector(".ta-notif-settings-card");
      let amount_input = overlay.querySelector("#ta-notif-settings-min-amount");
      let percent_input = overlay.querySelector("#ta-notif-settings-min-percent");
      let projected_input = overlay.querySelector(
        "#ta-notif-settings-ignore-projecteds",
      );
      let ignore_input = overlay.querySelector("#ta-notif-settings-ignore-input");
      let dismissed_list = overlay.querySelector(
        "#ta-notif-settings-dismissed-list",
      );
      let clear_dismissed_btn = overlay.querySelector(
        "#ta-notif-settings-clear-dismissed",
      );
      let items_btn = overlay.querySelector("#ta-notif-settings-items-btn");
      let items_badge = overlay.querySelector("#ta-notif-settings-items-badge");
      let close_btn = overlay.querySelector(".ta-notif-settings-close");
      let cancel_btn = overlay.querySelector('[data-role="cancel"]');
      let save_btn = overlay.querySelector('[data-role="save"]');
      let webhook_enabled_input = overlay.querySelector("#ta-notif-settings-webhook-enabled");
      let webhook_url_input = overlay.querySelector("#ta-notif-settings-webhook-url");
      let webhook_ping_input = overlay.querySelector("#ta-notif-settings-webhook-ping");
      let webhook_id_input = overlay.querySelector("#ta-notif-settings-webhook-discord-id");
      let webhook_status = overlay.querySelector("#ta-notif-settings-webhook-status");
      let webhook_test_btn = overlay.querySelector("#ta-notif-settings-webhook-test");

      let finish = (result) => {
        overlay.remove();
        resolve(result);
      };

      let is_webhook_link = (value) =>
        typeof normalize_inbound_trade_notification_webhook_url === "function"
          ? !!normalize_inbound_trade_notification_webhook_url(value)
          : /^https:\/\/(www\.)?discord\.com\/api\/webhooks\//i.test(String(value || "").trim());
      let discord_id_of = () => String(webhook_id_input?.value || "").replace(/[<@!>\s]/g, "");
      // Settings that can't work are caught here, next to the field to fix, instead of failing later.
      let webhook_problem = () => {
        if (!webhook_enabled_input?.checked) return null;
        if (!is_webhook_link(webhook_url_input.value))
          return { text: "That isn't a Discord webhook link. It starts with https://discord.com/api/webhooks/", field: webhook_url_input };
        if (webhook_ping_input?.checked && !/^\d{5,30}$/.test(discord_id_of()))
          return { text: "Enter your Discord user ID (numbers only) to be pinged, or turn Ping me off.", field: webhook_id_input };
        return null;
      };

      webhook_test_btn?.addEventListener("click", async () => {
        webhook_test_btn.disabled = true;
        webhook_status.textContent = "Sending…";
        let res = await trade_ad_notif_send("trade_ad_notifications_test_webhook", {
          webhookUrl: webhook_url_input.value,
          webhookPing: webhook_ping_input.checked,
          webhookDiscordId: discord_id_of(),
        });
        webhook_test_btn.disabled = false;
        webhook_status.textContent = res?.ok ? "Sent. Check your Discord channel." : res?.error || "Couldn't send the test.";
      });

      let refresh_dismissed_list = () => {
        if (!dismissed_list) return;
        if (!dismissed.length) {
          dismissed_list.innerHTML = `<p class="ta-notif-settings-empty">No hidden trades yet. Use Don't see again on a card.</p>`;
          if (clear_dismissed_btn) clear_dismissed_btn.hidden = true;
          return;
        }
        dismissed_list.innerHTML = dismissed
          .map(trade_ad_notif_dismissed_row_html)
          .join("");
        if (clear_dismissed_btn) clear_dismissed_btn.hidden = false;
        dismissed_list
          .querySelectorAll(".ta-notif-settings-restore-btn")
          .forEach((btn) => {
            btn.addEventListener("click", () => {
              let ad_id = String(btn.dataset.adId || "");
              dismissed = dismissed.filter((row) => String(row.adId) !== ad_id);
              refresh_dismissed_list();
            });
          });
      };

      refresh_dismissed_list();

      let ignore_hint = overlay.querySelector("#ta-notif-settings-ignore-hint");
      let ignore_file = overlay.querySelector("#ta-notif-settings-ignore-file");
      let ignore_import_btn = overlay.querySelector("#ta-notif-settings-ignore-import");
      let set_ignore_hint = (text) => {
        if (ignore_hint) ignore_hint.textContent = text;
      };
      let ignore_names_now = () =>
        trade_ad_notif_normalize_ignore_names(String(ignore_input.value || "").split(/\r?\n/g));
      let count_names = (n) => `${n} name${n === 1 ? "" : "s"}`;

      overlay.querySelector("#ta-notif-settings-ignore-export")?.addEventListener("click", () => {
        let names = ignore_names_now();
        trade_ad_notif_download_ignore_list(names);
        set_ignore_hint(names.length ? `Exported ${count_names(names.length)}.` : "Exported an empty list.");
      });
      ignore_import_btn?.addEventListener("click", async () => {
        // A file picker closes the toolbar window, so the import moves to a full tab first.
        if (typeof open_import_in_tab === "function" && (await open_import_in_tab("alerts-import"))) return;
        ignore_file.value = "";
        ignore_file.click();
      });
      ignore_file?.addEventListener("change", async () => {
        let file = ignore_file.files?.[0];
        if (!file) return;
        try {
          let incoming = trade_ad_notif_parse_ignore_import(await file.text());
          if (!incoming.length) throw new Error("No usernames found in that file.");
          let before = ignore_names_now();
          let merged = trade_ad_notif_normalize_ignore_names([...before, ...incoming]);
          ignore_input.value = merged.join("\n");
          let added = merged.length - before.length;
          set_ignore_hint(
            added
              ? `Added ${count_names(added)}. Save to apply.`
              : "Every name in that file is already on the list.",
          );
        } catch (err) {
          set_ignore_hint(err?.message || "Could not read that file.");
        }
      });
      // Opened in a tab for an import (see open_import_in_tab): point at the button.
      if (globalThis.__nte_import_hint === "alerts") {
        globalThis.__nte_import_hint = "";
        set_ignore_hint("Click Import again to pick your file.");
        setTimeout(() => ignore_import_btn?.scrollIntoView({ block: "center" }), 0);
      }

      clear_dismissed_btn?.addEventListener("click", () => {
        dismissed = [];
        refresh_dismissed_list();
      });

      items_btn?.addEventListener("click", async () => {
        let disabled = await trade_ad_notif_open_watch_modal();
        if (disabled === null) return;
        globalThis.__taNotifWatchItemsCache = null;
        let res = await trade_ad_notif_send(
          "trade_ad_notifications_set_disabled_want_items",
          { disabledWantItemIds: disabled },
        );
        if (res?.ok && res.state) {
          globalThis.__taNotifLastState = res.state;
          if (items_badge) {
            items_badge.textContent = trade_ad_notif_watch_badge_label(res.state);
          }
        }
      });

      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) finish(null);
      });
      card.addEventListener("click", (event) => event.stopPropagation());
      close_btn.addEventListener("click", () => finish(null));
      cancel_btn.addEventListener("click", () => finish(null));
      overlay.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          finish(null);
        }
      });

      save_btn.addEventListener("click", () => {
        let problem = webhook_problem();
        if (problem) {
          webhook_status.textContent = problem.text;
          problem.field?.focus();
          return;
        }
        let lines = String(ignore_input.value || "")
          .split(/\r?\n/g)
          .map((s) => s.trim())
          .filter(Boolean);
        finish({
          minOverpayAmount: Math.max(0, Number(amount_input.value) || 0),
          minOverpayPercent: Math.max(0, Number(percent_input.value) || 0),
          ignoreProjecteds: projected_input?.checked === true,
          hideRepeatAds: overlay.querySelector("#ta-notif-settings-hide-repeats")?.checked === true,
          includeAddsAds: overlay.querySelector("#ta-notif-settings-include-adds")?.checked === true,
          hideAdTier: Number(overlay.querySelector("#ta-notif-settings-hide-ad-tier")?.value) || 0,
          ignoredUsers: trade_ad_notif_normalize_ignore_names(lines),
          dismissedTrades: dismissed,
          browserNotify: overlay.querySelector("#ta-notif-settings-browser")?.checked === true,
          webhookEnabled: webhook_enabled_input?.checked === true,
          webhookUrl: String(webhook_url_input?.value || "").trim(),
          webhookPing: webhook_ping_input?.checked === true,
          webhookDiscordId: discord_id_of(),
        });
      });

      setTimeout(() => amount_input.focus(), 0);
    });
  }

  function trade_ad_notif_start_countdown(root, state) {
    if (!root) return;
    if (root.__taNotifCountdownTimer) {
      clearInterval(root.__taNotifCountdownTimer);
      root.__taNotifCountdownTimer = null;
    }
    let el = root.querySelector("#ta-notif-next");
    if (!el) return;
    let update = () => {
      let live = globalThis.__taNotifLastState || state;
      el.textContent = trade_ad_notif_countdown_label(live);
    };
    update();
    if (state?.enabled !== true) return;
    root.__taNotifCountdownTimer = setInterval(update, 1000);
  }

  async function trade_ad_notif_fetch_state() {
    let res = await trade_ad_notif_send("trade_ad_notifications_get_state");
    if (!res?.ok) throw new Error(res?.error || "Could not load alerts.");
    return res.state || {};
  }

  function trade_ad_notif_dedupe_matches(matches) {
    let seen = new Set();
    let out = [];
    for (let row of Array.isArray(matches) ? matches : []) {
      let id = row?.adId != null ? String(row.adId) : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(row);
    }
    return out;
  }

  function trade_ad_notif_feed_progress_label(state) {
    if (state?.enabled !== true) return "";
    let total = Math.max(0, Number(state?.feedAdCount) || 0);
    let checked = Math.max(
      Number(state?.feedAdsChecked) || 0,
      Number(state?.feedScanOffset) || 0,
    );
    if (total > 0) checked = Math.min(total, checked);
    let total_label = total > 0 ? String(total) : "?";
    if (state?.feedExhausted === true && total > 0 && checked >= total) {
      return `Checked all ${total_label} ads`;
    }
    return `Checked ${checked} of ${total_label} ads`;
  }

  function trade_ad_notif_update_status(root, state, loading = false) {
    let status = root?.querySelector("#ta-notif-status");
    if (!status) return;
    if (state?.enabled !== true) {
      status.hidden = true;
      return;
    }
    status.hidden = false;
    let text_el = status.querySelector(".ta-notif-status-text");
    let btn = status.querySelector("#ta-notif-load-more-btn");
    let label = trade_ad_notif_feed_progress_label(state);
    if (text_el) text_el.textContent = label;
    if (btn) {
      let show_btn =
        state?.enabled === true &&
        state?.feedExhausted !== true &&
        !loading;
      btn.hidden = !show_btn;
      btn.disabled = !!root?.__taNotifLoadMoreInFlight;
    }
    if (state?.lastError && text_el) {
      text_el.textContent = `${label} · ${String(state.lastError)}`;
    }
  }

  function trade_ad_notif_bind_dismiss_buttons(scope, root) {
    if (!scope) return;
    scope.querySelectorAll(".ta-notif-dismiss-btn").forEach((btn) => {
      if (btn.dataset.taDismissBound === "1") return;
      btn.dataset.taDismissBound = "1";
      btn.addEventListener("click", async () => {
        let ad_id = String(btn.dataset.adId || "").trim();
        if (!ad_id) return;
        let card = btn.closest(".ta-notif-card");
        let state = globalThis.__taNotifLastState || {};
        let match =
          (Array.isArray(state.matches) ? state.matches : []).find(
            (row) => String(row?.adId) === ad_id,
          ) || null;
        btn.disabled = true;
        let res = await trade_ad_notif_send(
          "trade_ad_notifications_dismiss_ad",
          { adId: ad_id, match },
        );
        if (res?.ok && res.state) {
          globalThis.__taNotifLastState = res.state;
          if (card) card.remove();
          if (root) {
            let list = root.querySelector("#ta-notif-list");
            let remaining = list?.querySelectorAll(".ta-notif-card").length || 0;
            root.__taNotifRenderedCount = remaining;
            if (!remaining) {
              trade_ad_notif_render_shell(root, res.state);
            } else {
              trade_ad_notif_update_status(root, res.state, false);
            }
          }
        } else {
          btn.disabled = false;
        }
      });
    });
  }

  function trade_ad_notif_bind_send_trade_buttons(scope) {
    if (!scope) return;
    scope.querySelectorAll(".ta-notif-send-trade").forEach((btn) => {
      if (btn.dataset.taSendBound === "1") return;
      btn.dataset.taSendBound = "1";
      btn.addEventListener("click", async () => {
        let partner_id = Number(btn.dataset.partnerId || 0);
        let wanted_id = Number(btn.dataset.wantedId || 0);
        let offer_ids = String(btn.dataset.offerIds || "")
          .split(",")
          .map((v) => Number(v.trim()))
          .filter((v) => Number.isFinite(v) && v > 0);
        let offer_robux = Math.max(
          0,
          Math.floor(Number(btn.dataset.offerRobux || 0) || 0),
        );
        let fallback_url = String(btn.dataset.fallbackUrl || "").trim();
        let open_url =
          fallback_url ||
          `https://www.roblox.com/users/${encodeURIComponent(String(partner_id || ""))}/trade`;
        let prev = btn.textContent || "Send Trade";
        btn.disabled = true;
        btn.textContent = "Opening...";
        try {
          let resolved = await trade_ad_notif_build_send_trade_url(
            partner_id,
            wanted_id,
            offer_ids,
            offer_robux,
          );
          if (resolved) open_url = resolved;
        } catch {}
        try {
          window.open(open_url, "_blank", "noopener,noreferrer");
        } catch {}
        setTimeout(() => {
          btn.disabled = false;
          btn.textContent = prev;
        }, 700);
      });
    });
  }

  function trade_ad_notif_list_is_near_bottom(list) {
    if (!list) return false;
    return (
      list.scrollTop + list.clientHeight >=
      list.scrollHeight - trade_ad_notif_scroll_load_threshold_px
    );
  }

  function trade_ad_notif_restore_list_scroll(list, at_bottom, previous_top = 0) {
    if (!list) return;
    let can_scroll = list.scrollHeight > list.clientHeight + 1;
    if (at_bottom && can_scroll) {
      list.scrollTop = Math.max(0, list.scrollHeight - list.clientHeight);
      return;
    }
    if (!at_bottom) {
      list.scrollTop = Math.max(0, previous_top);
    }
  }

  function trade_ad_notif_update_list_footer(root, state, loading = false) {
    trade_ad_notif_update_status(root, state, loading);
  }

  async function trade_ad_notif_ensure_feed_scanned(root) {
    if (!root || root.__taNotifScanAllInFlight) return;
    let state = globalThis.__taNotifLastState;
    if (!state?.enabled || state.feedExhausted === true) return;
    root.__taNotifScanAllInFlight = true;
    try {
      await trade_ad_notif_try_load_more(root);
    } finally {
      root.__taNotifScanAllInFlight = false;
    }
  }

  function trade_ad_notif_append_matches(root, state) {
    let list = root?.querySelector("#ta-notif-list");
    if (!list) return 0;
    let matches = trade_ad_notif_dedupe_matches(state?.matches);
    let shown = new Set(
      Array.from(list.querySelectorAll(".ta-notif-card")).map((card) =>
        String(card.dataset.adId || ""),
      ),
    );
    let first_shown = matches.findIndex((row) => shown.has(String(row.adId)));
    let newer = [];
    let older = [];
    matches.forEach((row, index) => {
      if (shown.has(String(row.adId))) return;
      if (first_shown >= 0 && index < first_shown) newer.push(row);
      else older.push(row);
    });
    if (!newer.length && !older.length) return matches.length;
    let at_bottom = trade_ad_notif_list_is_near_bottom(list);
    let previous_top = list.scrollTop;
    list.querySelector(".ta-notifs-empty-card")?.remove();
    // Only cards inserted at the top move the visible content down.
    let shift = 0;
    if (newer.length) {
      let height_before = list.scrollHeight;
      list.insertAdjacentHTML(
        "afterbegin",
        newer.map(trade_ad_notif_card_html).join(""),
      );
      shift = list.scrollHeight - height_before;
    }
    if (older.length) {
      list.insertAdjacentHTML(
        "beforeend",
        older.map(trade_ad_notif_card_html).join(""),
      );
    }
    trade_ad_notif_bind_send_trade_buttons(list);
    trade_ad_notif_bind_dismiss_buttons(list, root);
    void trade_ad_notif_resolve_thumbs(list);
    trade_ad_notif_restore_list_scroll(list, at_bottom, previous_top + shift);
    return matches.length;
  }

  function trade_ad_notif_sync_open_panel(mount, state) {
    let panel = mount?.querySelector(".ta-notif-panel");
    if (!panel) return false;
    globalThis.__taNotifLastState = state;

    let err = state?.lastError ? String(state.lastError) : "";
    let err_el = mount.querySelector(".ta-notif-error");
    if (err) {
      if (!err_el) {
        let list = mount.querySelector("#ta-notif-list");
        if (list) {
          list.insertAdjacentHTML(
            "beforebegin",
            `<p class="ta-notif-error">${escape_html(err)}</p>`,
          );
        }
      } else {
        err_el.textContent = err;
      }
    } else {
      err_el?.remove();
    }

    let enabled_input = mount.querySelector("#ta-notif-enabled");
    if (enabled_input) enabled_input.checked = state?.enabled === true;
    let threshold_btn = mount.querySelector("#ta-notif-threshold-btn");
    if (threshold_btn) {
      threshold_btn.title = `Profit filter: ${trade_ad_notif_threshold_label(state)}`;
    }
    trade_ad_notif_update_threshold_badge(mount, state);
    trade_ad_notif_update_watch_badge(mount, state);
    trade_ad_notif_start_countdown(mount, state);
    return true;
  }

  async function trade_ad_notif_try_load_more(root, chain_depth = 0) {
    if (!root || root.__taNotifLoadMoreInFlight) return;
    let state = globalThis.__taNotifLastState;
    if (!state || state.enabled !== true) return;
    if (state.feedExhausted === true) return;

    root.__taNotifLoadMoreInFlight = true;
    root.__taNotifSuppressStorageRefresh = true;
    state.__taNotifScanning = true;
    globalThis.__taNotifLastState = state;
    trade_ad_notif_start_countdown(root, state);
    trade_ad_notif_update_list_footer(root, state, true);
    try {
      let res = await trade_ad_notif_send("trade_ad_notifications_load_more");
      if (!res?.ok) throw new Error(res?.error || "Could not load more ads.");
      state = res.state || state;
      delete state.__taNotifScanning;
      globalThis.__taNotifLastState = state;
      trade_ad_notif_start_countdown(root, state);
      let prev_count = Number(root.__taNotifRenderedCount) || 0;
      let next_count = trade_ad_notif_append_matches(root, state);
      root.__taNotifRenderedCount = next_count;
      trade_ad_notif_update_list_footer(root, state, false);

      let added = next_count - prev_count;
      if (
        !state.feedExhausted &&
        added === 0 &&
        chain_depth < 24 &&
        state.enabled === true
      ) {
        await trade_ad_notif_try_load_more(root, chain_depth + 1);
      }
    } catch (err) {
      state = globalThis.__taNotifLastState || state;
      state.lastError = err?.message || "Could not load more ads.";
      globalThis.__taNotifLastState = state;
      trade_ad_notif_update_list_footer(root, state, false);
    } finally {
      let live = globalThis.__taNotifLastState;
      if (live) delete live.__taNotifScanning;
      root.__taNotifLoadMoreInFlight = false;
      trade_ad_notif_update_list_footer(root, live || state, false);
      trade_ad_notif_start_countdown(root, live || state);
      setTimeout(() => {
        root.__taNotifSuppressStorageRefresh = false;
      }, 100);
    }
  }

  function trade_ad_notif_bind_list_scroll(root) {
    let list = root?.querySelector("#ta-notif-list");
    if (!list) return;
    if (!list.__taNotifScrollBound) {
      list.__taNotifScrollBound = true;
      let scroll_timer = null;
      list.addEventListener(
        "scroll",
        () => {
          if (scroll_timer) clearTimeout(scroll_timer);
          scroll_timer = setTimeout(() => {
            if (root.__taNotifLoadMoreInFlight) return;
            let state = globalThis.__taNotifLastState;
            if (!state || state.enabled !== true || state.feedExhausted === true) {
              return;
            }
            if (!trade_ad_notif_list_is_near_bottom(list)) return;
            trade_ad_notif_try_load_more(root).catch(() => {});
          }, 100);
        },
        { passive: true },
      );
    }
    let load_btn = root.querySelector("#ta-notif-load-more-btn");
    if (load_btn && load_btn.dataset.taLoadBound !== "1") {
      load_btn.dataset.taLoadBound = "1";
      load_btn.addEventListener("click", () => {
        trade_ad_notif_try_load_more(root).catch(() => {});
      });
    }
  }

  function trade_ad_notif_render_shell(root, state) {
    let matches = trade_ad_notif_dedupe_matches(state?.matches);
    let err = state?.lastError ? String(state.lastError) : "";
    let enabled = state?.enabled === true;
    let list =
      !enabled
        ? `<div class="ta-notifs-empty-card"><p class="ta-notifs-empty-title">Notifications are off</p><p class="ta-notifs-empty-copy">Enable alerts to start scanning trade ads.</p></div>`
        : matches.length > 0
        ? matches.map(trade_ad_notif_card_html).join("")
        : `<div class="ta-notifs-empty-card"><p class="ta-notifs-empty-title">Nothing yet</p><p class="ta-notifs-empty-copy">Shows ads that want one of your items and pass your ${escape_html(trade_ad_notif_threshold_label(state))} profit filter. ${state?.includeAddsAds === true ? "Multi-item wants and the Any tag are skipped." : "Multi-item wants and Any/Adds tags are skipped."}</p></div>`;
    root.__taNotifRenderedCount = matches.length;
    root.innerHTML = `
      <div class="ta-notif-panel">
        <div class="ta-notif-head">
          <div class="ta-notif-head-main">
            <div class="ta-notif-head-copy">
              <div class="ta-notif-title">Overpay alerts</div>
              <span class="ta-notif-next" id="ta-notif-next"></span>
            </div>
            <label class="ta-notif-toggle" title="Enable trade ad notifications">
              <input type="checkbox" id="ta-notif-enabled" aria-label="Trade ad notifications" ${enabled ? "checked" : ""} />
              <span class="ta-notif-toggle-track"><span class="ta-notif-toggle-knob"></span></span>
            </label>
          </div>
          <div class="ta-notif-head-toolbar">
            <button type="button" class="ta-notif-settings-btn-head" id="ta-notif-settings-btn" title="Alert settings">
              Settings
            </button>
          </div>
        </div>
        ${err ? `<p class="ta-notif-error">${escape_html(err)}</p>` : ""}
        <div class="ta-notif-list" id="ta-notif-list">${list}</div>
        <div class="ta-notif-status" id="ta-notif-status">
          <span class="ta-notif-status-text"></span>
          <button type="button" class="ta-notif-load-more-btn" id="ta-notif-load-more-btn" hidden>Load more</button>
        </div>
      </div>`;

    root.querySelector("#ta-notif-enabled")?.addEventListener("change", async (ev) => {
      let on = ev.currentTarget?.checked === true;
      let res = await trade_ad_notif_send("trade_ad_notifications_set_enabled", {
        enabled: on,
      });
      if (res?.ok && res.state) {
        trade_ad_notif_render_shell(root, res.state);
      } else {
        trade_ad_notif_refresh_ui(root).catch(() => {});
      }
    });

    root.querySelector("#ta-notif-settings-btn")?.addEventListener("click", async () => {
      let next = await trade_ad_notif_open_settings_modal(
        globalThis.__taNotifLastState || state,
      );
      if (!next) return;
      let res = await trade_ad_notif_send(
        "trade_ad_notifications_set_settings",
        next,
      );
      if (res?.ok && res.state) {
        root.__taNotifRenderedCount = 0;
        trade_ad_notif_render_shell(root, res.state);
      } else {
        trade_ad_notif_refresh_ui(root).catch(() => {});
      }
    });

    trade_ad_notif_bind_send_trade_buttons(root);
    trade_ad_notif_bind_dismiss_buttons(root, root);
    trade_ad_notif_bind_list_scroll(root);
    trade_ad_notif_update_status(root, state, false);
    trade_ad_notif_start_countdown(root, state);
    globalThis.__taNotifLastState = state;
    void trade_ad_notif_resolve_thumbs(root);
    if (globalThis.__nte_import_hint === "alerts") root.querySelector("#ta-notif-settings-btn")?.click();
    if (enabled) {
      trade_ad_notif_prefetch_watch_items();
      if (state.feedExhausted !== true) {
        trade_ad_notif_ensure_feed_scanned(root).catch(() => {});
      }
    }
  }

  async function trade_ad_notif_refresh_ui(mount) {
    if (!mount) return;
    if (mount.__taNotifLoadMoreInFlight || mount.__taNotifSuppressStorageRefresh) {
      return;
    }
    // notif refresh: idle -> fetching -> rendered | error ; a newer refresh retires the older one
    let run = (Number(mount.__taNotifRefreshRun) || 0) + 1;
    mount.__taNotifRefreshRun = run;
    try {
      await trade_ad_notif_ensure_rolimons_item_data();
      if (run !== mount.__taNotifRefreshRun) return;
      let state = await trade_ad_notif_fetch_state();
      if (run !== mount.__taNotifRefreshRun) return;
      if (state?.enabled === true && !(Number(state.lastPollAt) > 0)) {
        let polled = await trade_ad_notif_send("trade_ad_notifications_poll_now", {
          force: true,
        });
        if (run !== mount.__taNotifRefreshRun) return;
        if (polled?.ok && polled.state) state = polled.state;
      }
      globalThis.__taNotifLastState = state;
      let list = mount.querySelector("#ta-notif-list");
      if (list && !mount.querySelector("#ta-notif-status")) {
        trade_ad_notif_render_shell(mount, state);
        return;
      }
      if (list && Number(state?.hideAdTier) > 0) {
        let live = new Set((state.matches || []).map((row) => String(row?.adId)));
        let removed = 0;
        for (let card of list.querySelectorAll(".ta-notif-card")) {
          if (live.has(String(card.dataset.adId || ""))) continue;
          card.remove();
          removed += 1;
        }
        mount.__taNotifRenderedCount = list.querySelectorAll(".ta-notif-card").length;
        // The last card went: show the empty state instead of a blank list.
        if (removed && !mount.__taNotifRenderedCount) {
          trade_ad_notif_render_shell(mount, state);
          return;
        }
      }
      if (list) {
        let prev_rendered = Number(mount.__taNotifRenderedCount) || 0;
        let match_count = Array.isArray(state?.matches) ? state.matches.length : 0;
        if (match_count > prev_rendered) {
          mount.__taNotifRenderedCount = trade_ad_notif_append_matches(
            mount,
            state,
          );
        }
        trade_ad_notif_update_list_footer(mount, state, false);
        trade_ad_notif_sync_open_panel(mount, state);
        trade_ad_notif_bind_list_scroll(mount);
        return;
      }
      trade_ad_notif_render_shell(mount, state);
    } catch (err) {
      if (run !== mount.__taNotifRefreshRun) return;
      mount.innerHTML = `<div class="ta-notifs-empty-card"><p class="ta-notifs-empty-title">Could not load alerts</p><p class="ta-notifs-empty-copy">${escape_html(err?.message || String(err))}</p><button type="button" class="ta-btn ta-btn-secondary ta-notif-retry-btn" style="width:100%;">Retry</button></div>`;
      mount.querySelector(".ta-notif-retry-btn")?.addEventListener("click", () => {
        trade_ad_notif_refresh_ui(mount).catch(() => {});
      });
    }
  }

  async function trade_ad_notif_render_into(mount) {
    if (!mount) return;
    if (mount.__taNotifRendering) return;
    mount.__taNotifRendering = true;
    try {
      await trade_ad_notif_ensure_rolimons_item_data();
      let cached_state = globalThis.__taNotifLastState;
      if (cached_state && typeof cached_state === "object") {
        trade_ad_notif_render_shell(mount, cached_state);
      } else {
        mount.innerHTML = `<div class="ta-notif-loading">Loading alerts…</div>`;
      }
      await trade_ad_notif_refresh_ui(mount);
    } finally {
      mount.__taNotifRendering = false;
    }
  }

  function trade_ad_notif_bind_storage_refresh(mount) {
    if (!mount || mount.__taNotifStorageBound) return;
    mount.__taNotifStorageBound = true;
    const on_changed = (changes, area) => {
      if (!mount.isConnected) {
        chrome.storage.onChanged.removeListener(on_changed);
        return;
      }
      if (area !== "local") return;
      if (!changes.trade_ad_notifications_state) return;
      if (mount.closest("[data-ta-category-panel='notifs']")?.hidden) return;
      if (mount.__taNotifLoadMoreInFlight || mount.__taNotifSuppressStorageRefresh) {
        return;
      }
      trade_ad_notif_refresh_ui(mount).catch(() => {});
    };
    chrome.storage.onChanged.addListener(on_changed);
  }

  globalThis.trade_ad_notif_render_into = trade_ad_notif_render_into;
  globalThis.trade_ad_notif_refresh_ui = trade_ad_notif_refresh_ui;
  globalThis.trade_ad_notif_bind_storage_refresh =
    trade_ad_notif_bind_storage_refresh;
})();
