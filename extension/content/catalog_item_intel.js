(()=>{
  let root_id = "nte-item-intel-root";
  let sync_timer = 0;
  let last_url = location.href;
  let styles_injected = false;
  let item_check_cache = {};
  let bundle_detail_cache = {};
  const bundle_detail_cache_max_entries = 250;
  const bundle_detail_cache_trim_count = 50;
  const item_check_cache_max_entries = 4000;
  const item_check_cache_trim_count = 400;

  function trim_catalog_cache_object(cache, max_entries, trim_count) {
    let keys = Object.keys(cache);
    if (keys.length <= max_entries) return;
    let remove = Math.min(trim_count, keys.length - max_entries);
    for (let i = 0; i < remove; i++) delete cache[keys[i]];
  }

  let rolimons_item_data_promise = null;
  let rolimons_item_data_cached = null;

  function rolimons_profile_href(id, options) {
    if (
      typeof RolimonsItemDetails !== "undefined" &&
      RolimonsItemDetails.profile_url
    ) {
      return RolimonsItemDetails.profile_url(
        id,
        rolimons_item_data_cached,
        options,
      );
    }
    let key = String(id ?? "").trim();
    if (!key) return "https://www.rolimons.com/";
    let is_bundle =
      options?.isBundle === true ||
      !!(rolimons_item_data_cached?.bundleIds && rolimons_item_data_cached.bundleIds[key]);
    let segment = is_bundle ? "bundle" : "item";
    return `https://www.rolimons.com/${segment}/${encodeURIComponent(key)}`;
  }
  let state = {
    asset_id: "",
    active_view: "",
    epoch: 0,
    history_loading: false,
    proofs_loading: false,
    history_error: "",
    proofs_error: "",
    history_response: null,
    proofs_response: null,
  };

  function send_message(message, callback) {
    try {
      let settled = false;
      let finish = (value) => {
        if (settled) return;
        settled = true;
        callback(value);
      };
      let result = chrome.runtime.sendMessage(message, (value) => {
        if (chrome.runtime.lastError) finish(undefined);
        else finish(value);
      });
      if (result && typeof result.then === "function") {
        result.then(finish, () => finish(undefined));
      }
    } catch {
      callback(undefined);
    }
  }

  function esc(text) {
    let div = document.createElement("div");
    div.textContent = text == null ? "" : String(text);
    return div.innerHTML;
  }

  function attr_esc(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/\"/g, "&quot;")
      .replace(/'/g, "&#39;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function multiline_html(text) {
    return esc(text).replace(/\n/g, "<br>");
  }

  function format_number(value) {
    return Math.max(0, Number(value) || 0).toLocaleString();
  }

  function format_date(timestamp) {
    let time = Number(timestamp) || 0;
    if (!(time > 0)) return "Unknown time";
    if (time < 10000000000) time *= 1000;
    try {
      return new Date(time).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
    } catch {
      return "Unknown time";
    }
  }

  function format_age(timestamp) {
    let time = Number(timestamp) || 0;
    if (!(time > 0)) return "";
    if (time > 0 && time < 10000000000) time *= 1000;
    let diff = Date.now() - time;
    if (!(diff >= 0)) return "";
    if (diff < 60000) return "just now";
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
    return `${Math.floor(diff / 86400000)}d ago`;
  }

  function profile_html(user_id, user_name) {
    let id = String(user_id || "").trim();
    let name = String(user_name || "").trim();
    let label = esc(name || (/^\d+$/.test(id) ? `User ${id}` : id) || "Unknown");
    if (/^\d+$/.test(id)) {
      return `<a class="nte-history-link" href="https://www.rolimons.com/player/${id}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    }
    return name || id ? `<span class="nte-history-user-name">${label}</span>` : label;
  }

  function history_entry_name(entry, ...keys) {
    for (let key of keys) {
      let value = String(entry?.[key] || "").trim();
      if (value && value !== "Unknown") return value;
    }
    return "";
  }

  function clean_name(name) {
    return String(name || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  // lookup gate: unknown -> checking -> known | backing-off (15 s, 30 s, 60 s) -> retry every 3 min (never given up)
  // After a failed lookup, don't refetch for a while; one timer re-syncs so a quiet page recovers.
  const FAIL_BACKOFF_MS = 15000;
  const FAIL_MAX = 4;
  const FAIL_SLOW_RETRY_MS = 3 * 60 * 1000;
  const fail_at = {};
  const fail_count = {};
  let fail_retry_timer = 0;
  // Delays 15s, 30s, 60s, then retry every 3 min.
  function in_backoff(key) {
    let n = fail_count[key] || 0;
    if (n >= FAIL_MAX) return Date.now() - (fail_at[key] || 0) < FAIL_SLOW_RETRY_MS;
    return Date.now() - (fail_at[key] || 0) < FAIL_BACKOFF_MS * 2 ** Math.max(0, n - 1);
  }
  function is_definitive_miss(status) {
    return status >= 400 && status < 500 && status !== 429 && status !== 408;
  }
  function note_failure(key) {
    fail_at[key] = Date.now();
    let n = (fail_count[key] = (fail_count[key] || 0) + 1);
    clearTimeout(fail_retry_timer);
    fail_retry_timer = setTimeout(() => {
      fail_retry_timer = 0;
      queue_sync();
    }, (n >= FAIL_MAX ? FAIL_SLOW_RETRY_MS : FAIL_BACKOFF_MS * 2 ** (n - 1)) + 50);
  }

  const item_check_inflight = {};
  const bundle_detail_inflight = {};

  // Only successful lookups are cached; concurrent callers share one request.
  async function is_roblox_limited(asset_id) {
    let id = String(asset_id || "").trim();
    if (!/^\d+$/.test(id)) return false;
    if (id in item_check_cache) return item_check_cache[id];
    if (item_check_inflight[id]) return item_check_inflight[id];
    if (in_backoff("a" + id)) return false;
    item_check_inflight[id] = (async () => {
      try {
        let response = await fetch(`https://economy.roblox.com/v2/assets/${id}/details`, { credentials: "include" });
        if (!response.ok) {
          if (is_definitive_miss(response.status)) item_check_cache[id] = false;
          else note_failure("a" + id);
          return false;
        }
        let item = await response.json();
        let creator_id = Number(item?.Creator?.Id || item?.creator?.id || 0);
        let is_limited = creator_id === 1 && !!(item?.IsLimited || item?.IsLimitedUnique);
        item_check_cache[id] = is_limited;
        trim_catalog_cache_object(
          item_check_cache,
          item_check_cache_max_entries,
          item_check_cache_trim_count,
        );
        return is_limited;
      } catch {
        note_failure("a" + id);
        return false;
      } finally {
        delete item_check_inflight[id];
      }
    })();
    return item_check_inflight[id];
  }

  async function get_bundle_detail(bundle_id) {
    let id = String(bundle_id || "").trim();
    if (!/^\d+$/.test(id)) return null;
    if (id in bundle_detail_cache) return bundle_detail_cache[id];
    if (bundle_detail_inflight[id]) return bundle_detail_inflight[id];
    if (in_backoff("b" + id)) return null;
    bundle_detail_inflight[id] = (async () => {
      try {
        let response = await fetch(`https://catalog.roblox.com/v1/bundles/${id}/details`, { credentials: "include" });
        if (!response.ok) {
          if (is_definitive_miss(response.status)) bundle_detail_cache[id] = null;
          else note_failure("b" + id);
          return null;
        }
        let detail = await response.json();
        bundle_detail_cache[id] = detail;
        trim_catalog_cache_object(
          bundle_detail_cache,
          bundle_detail_cache_max_entries,
          bundle_detail_cache_trim_count,
        );
        return detail;
      } catch {
        note_failure("b" + id);
        return null;
      } finally {
        delete bundle_detail_inflight[id];
      }
    })();
    return bundle_detail_inflight[id];
  }

  function is_roblox_limited_bundle(detail) {
    let creator_id = Number(detail?.creator?.id || detail?.Creator?.Id || 0);
    let creator_name = clean_name(detail?.creator?.name || detail?.Creator?.Name || "");
    let restrictions = Array.isArray(detail?.itemRestrictions) ? detail.itemRestrictions.map((x) => String(x || "").toLowerCase()) : [];
    let collectible_type = String(detail?.collectibleItemDetail?.collectibleItemType || "").toLowerCase();
    let is_limited =
      restrictions.includes("limited") ||
      restrictions.includes("limitedunique") ||
      collectible_type === "limited" ||
      collectible_type === "limitedunique";
    return is_limited && (creator_id === 1 || creator_name === "roblox");
  }

  function get_rolimons_item_data() {
    if (!rolimons_item_data_promise) {
      rolimons_item_data_promise = new Promise((resolve) =>
        send_message("getDataPeriodic", (data) => {
          rolimons_item_data_cached = data || null;
          // No data yet (fresh install): ask again in 30 s instead of keeping null forever.
          if (!rolimons_item_data_cached)
            setTimeout(() => {
              rolimons_item_data_promise = null;
            }, 30000);
          resolve(rolimons_item_data_cached);
        }),
      );
    }
    return rolimons_item_data_promise;
  }

  function find_rolimons_bundle_id(item_data, page_id, item_name) {
    let pid = String(page_id || "").trim();
    if (pid && item_data?.items?.[pid]) return pid;
    if (pid && item_data?.bundleIds?.[pid]) return pid;
    let name = clean_name(item_name);
    if (!name || !item_data?.items) return pid;
    let bundle_id = "";
    for (let [id, row] of Object.entries(item_data.items)) {
      if (clean_name(row?.[0]) !== name || !/^\d+$/.test(id)) continue;
      if (item_data.bundleIds?.[id]) return id;
      if (!bundle_id) bundle_id = id;
    }
    return bundle_id || pid;
  }

  function is_rolimons_host() {
    return /(^|\.)rolimons\.com$/i.test(location.hostname);
  }

  function find_rolimons_action_row() {
    let links = [...document.querySelectorAll("a.btn")].filter((a) =>
      /Trade Ads|Sales|Value Changes/i.test(a.textContent || ""),
    );
    return (
      links[0]?.closest(".d-flex.justify-content-between") ||
      links[0]?.parentElement ||
      null
    );
  }

  function get_dom_context() {
    if (is_rolimons_host()) {
      let match = location.pathname.match(/\/(item|bundle)\/(\d+)(?:\/|$)/i);
      if (!match) return null;
      let row = find_rolimons_action_row();
      let title = document.querySelector("h1");
      if (!row || !title) return null;
      let item_name = String(title.textContent || "").trim();
      if (!item_name) return null;
      let thumb =
        String(document.querySelector('meta[property="og:image"]')?.getAttribute("content") || "").trim() ||
        String(document.querySelector("img[src*='rbxcdn']")?.src || "").trim();
      let is_bundle = String(match[1] || "").toLowerCase() === "bundle";
      return {
        kind: is_bundle ? "bundles" : "catalog",
        page_id: match[2],
        page_key: `rolimons:${match[1]}:${match[2]}`,
        asset_id: match[2],
        item_name,
        thumb,
        section: row.parentElement,
        price_row: row,
        is_rolimons: true,
        is_bundle,
      };
    }
    let match = location.pathname.match(/\/(catalog|bundles)\/(\d+)(?:\/|$)/i);
    if (!match) return null;
    let price_row =
      document.querySelector(".item-details-section .price-row-container") ||
      document.querySelector(".price-row-container") ||
      document.querySelector(".price-container-text")?.closest(".price-row-container") ||
      document.querySelector(".price-container-text");
    let section =
      price_row?.parentElement ||
      document.querySelector(".item-details-section") ||
      price_row?.closest(".item-details-section, section, .container-main, .content");
    let title = document.querySelector(".item-name-container h1, h1");
    if (!section || !price_row || !title) return null;
    let clone = title.cloneNode(true);
    for (let node of clone.querySelectorAll("a,button,span")) node.remove();
    let item_name = String(clone.textContent || title.textContent || "").trim();
    if (!item_name) return null;
    let thumb =
      String(document.querySelector('meta[property="og:image"]')?.getAttribute("content") || "").trim() ||
      String(document.querySelector(".item-thumbnail-container img, .thumbnail-span img")?.src || "").trim();
    let kind = String(match[1] || "").toLowerCase();
    return {
      kind,
      page_id: match[2],
      page_key: `${kind}:${match[2]}`,
      asset_id: match[2],
      item_name,
      thumb,
      section,
      price_row,
    };
  }

  async function get_context() {
    let context = get_dom_context();
    if (!context) return null;
    if (context.is_rolimons) return context;
    if (context.kind !== "bundles") return (await is_roblox_limited(context.asset_id)) ? context : null;
    let detail = await get_bundle_detail(context.page_id);
    if (!is_roblox_limited_bundle(detail)) return null;
    let item_data = await get_rolimons_item_data().catch(() => null);
    let asset_id = find_rolimons_bundle_id(
      item_data,
      context.page_id,
      context.item_name,
    );
    if (!asset_id) return null;
    return { ...context, asset_id, is_bundle: true };
  }

  function reset_state(context) {
    if (state.asset_id === context.asset_id) return;
    state.asset_id = context.asset_id;
    state.active_view = "";
    state.epoch += 1;
    state.history_loading = false;
    state.proofs_loading = false;
    state.history_error = "";
    state.proofs_error = "";
    state.history_response = null;
    state.proofs_response = null;
  }

  function get_root(context) {
    let root = document.getElementById(root_id);
    if (!context) {
      root?.remove();
      return null;
    }
    if (!root || root.parentElement !== context.section || root.previousElementSibling !== context.price_row) {
      root?.remove();
      root = document.createElement("div");
      root.id = root_id;
      root.className = "nte-item-intel-root";
      context.price_row.insertAdjacentElement("afterend", root);
    }
    // Write only on change: this runs on every sync and each write wakes page observers.
    if (context.is_rolimons && !root.classList.contains("mx-3")) root.classList.add("mx-3");
    if (root.dataset.assetId !== String(context.asset_id)) root.dataset.assetId = context.asset_id;
    return root;
  }

  function get_history_item(context) {
    let item = Array.isArray(state.history_response?.items) ? state.history_response.items[0] || null : null;
    return {
      name: String(item?.name || context.item_name || "Unknown Item").trim(),
      thumb: String(item?.thumb || context.thumb || "").trim(),
      assetId: String(item?.assetId || context.asset_id || "").trim(),
      tradeCount: Number(item?.tradeCount || 0),
      history: Array.isArray(item?.history) ? item.history : [],
    };
  }

  function get_history_count() {
    return Math.max(0, Number((state.history_response?.items || [])[0]?.tradeCount || 0));
  }

  function get_proofs_count() {
    let results = Array.isArray(state.proofs_response?.results) ? state.proofs_response.results.length : 0;
    return Math.max(Number(state.proofs_response?.count || 0), results);
  }

  function get_button_label(view) {
    if (view === "history") return state.history_response ? `History (${format_number(get_history_count())})` : "History";
    return state.proofs_response ? `Proofs (${format_number(get_proofs_count())})` : "Proofs";
  }

  function render_toolbar() {
    if (get_dom_context()?.is_rolimons) return "";
    return `
      <div class="nte-item-intel-bar">
        <div class="nte-item-intel-controls">
          <button type="button" class="nte-item-intel-btn${state.active_view === "history" ? " is-active" : ""}" data-view="history" aria-pressed="${state.active_view === "history" ? "true" : "false"}">${esc(get_button_label("history"))}</button>
          <button type="button" class="nte-item-intel-btn${state.active_view === "proofs" ? " is-active" : ""}" data-view="proofs" aria-pressed="${state.active_view === "proofs" ? "true" : "false"}">${esc(get_button_label("proofs"))}</button>
        </div>
      </div>
    `;
  }

  function render_panel_shell(title, sub, body, error = false, head_link = "") {
    return `
      <section class="nte-history-panel${error ? " nte-history-panel--error" : ""}">
        <button type="button" class="nte-history-close" aria-label="Close" title="Close"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
        <div class="nte-history-head">
          <div class="nte-history-title-row">
            <div class="nte-history-title">${esc(title)}</div>
            ${head_link}
          </div>
          <div class="nte-history-sub">${esc(sub)}</div>
        </div>
        ${body}
      </section>
    `;
  }

  function render_loading_panel(context, view) {
    return render_panel_shell(
      view === "history" ? "Trade history" : "Proofs",
      view === "history"
        ? "Checking recorded trades across every copy."
        : "Searching recent proof posts for this item.",
      `<div class="nte-history-list nte-history-skel-list" aria-busy="true">${'<div class="nte-history-entry nte-history-skel-row"><span class="nte-history-skel is-wide"></span><span class="nte-history-skel is-mid"></span></div>'.repeat(3)}</div>`,
    );
  }

  function render_error_panel(context, view, message) {
    return render_panel_shell(
      view === "history" ? "Trade history" : "Proofs",
      view === "history" ? "Trade history didn't load." : "Proofs didn't load.",
      `<div class="nte-history-empty">${esc(message || "Could not load item intel right now.")}</div>`,
      true,
    );
  }

  function is_focus_trade_item(item, asset_id) {
    return !!(asset_id && item?.assetId && String(item.assetId) === String(asset_id));
  }

  function render_history_trade_item(item, asset_id) {
    let thumb_html = item?.thumb
      ? `<img class="nte-history-trade-thumb" src="${attr_esc(item.thumb)}" alt="">`
      : '<div class="nte-history-trade-thumb nte-history-trade-thumb--empty">?</div>';
    let stat_text =
      Number(item?.value || 0) > 0
        ? format_number(item.value)
        : Number(item?.rap || 0) > 0
          ? `RAP ${format_number(item.rap)}`
          : "";
    return `
      <div class="nte-history-trade-item${is_focus_trade_item(item, asset_id) ? " is-focus" : ""}">
        ${thumb_html}
        <div class="nte-history-trade-copy">
          <div class="nte-history-trade-name" title="${attr_esc(item?.name || "")}">${esc(item?.name || `Asset ${item?.assetId || ""}`)}</div>
        </div>
        ${stat_text ? `<div class="nte-history-trade-meta">${stat_text}</div>` : ""}
      </div>
    `;
  }

  function render_history_trade_side(user_id, user_name, items, total, asset_id) {
    let list = Array.isArray(items) ? items : [];
    let visible = list.slice(0, 4);
    let items_html = visible.map((item) => render_history_trade_item(item, asset_id)).join("");
    let more_html =
      list.length > 4
        ? `<div class="nte-history-trade-more">+${list.length - 4} more item${list.length - 4 === 1 ? "" : "s"}</div>`
        : "";
    return `
      <div class="nte-history-trade-side">
        <div class="nte-history-trade-side-head">
          <div class="nte-history-trade-side-user">${profile_html(user_id, user_name)}<span class="nte-history-trade-side-verb">gave</span><span class="nte-history-trade-side-count">${list.length} item${list.length === 1 ? "" : "s"}</span></div>
          <div class="nte-history-trade-side-total">${format_number(total)}</div>
        </div>
        <div class="nte-history-trade-items">${items_html || '<div class="nte-history-trade-empty">No items recorded.</div>'}</div>
        ${more_html}
      </div>
    `;
  }

  function render_history_trade(entry, asset_id) {
    let trade = entry?.trade || null;
    let offer = Array.isArray(trade?.offer) ? trade.offer : [];
    let request = Array.isArray(trade?.request) ? trade.request : [];
    if (!offer.length && !request.length) return '<div class="nte-history-trade-empty-card">Trade details are not recorded for this row.</div>';
    let offerer_name = history_entry_name(
      entry,
      "offererName",
      "offerer_name",
      "ownerBeforeName",
      "owner_before_name",
    );
    let requester_name = history_entry_name(
      entry,
      "requesterName",
      "requester_name",
      "ownerAfterName",
      "owner_after_name",
    );
    // The side that gave this item goes first, matching the row's "A → B" and "gave → got".
    let offer_html = render_history_trade_side(entry?.offererId || entry?.offerer_id, offerer_name, offer, Number(trade?.offerTotal || 0), asset_id);
    let request_html = render_history_trade_side(entry?.requesterId || entry?.requester_id, requester_name, request, Number(trade?.requestTotal || 0), asset_id);
    let request_first = String(entry?.side || "") === "request" || request.some((x) => is_focus_trade_item(x, asset_id));
    return `
      <div class="nte-history-trade-card">
        ${request_first ? request_html : offer_html}
        <div class="nte-history-trade-sep" aria-label="for"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 7h11l-3-3M17 17H6l3 3"/></svg></div>
        ${request_first ? offer_html : request_html}
      </div>
    `;
  }

  function render_history_entry(entry, index, context) {
    let trade = entry?.trade || null;
    let side = String(entry?.side || "");
    let focus_total = side === "offer" ? Number(trade?.offerTotal || 0) : Number(trade?.requestTotal || 0);
    let other_total = side === "offer" ? Number(trade?.requestTotal || 0) : Number(trade?.offerTotal || 0);
    let delta = other_total - focus_total;
    let pills = [];
    if (trade && (side === "offer" || side === "request")) {
      if (delta > 0) pills.push(`<span class="nte-history-pill is-up">+${format_number(delta)}</span>`);
      else if (delta < 0) pills.push(`<span class="nte-history-pill is-down">-${format_number(Math.abs(delta))}</span>`);
      else pills.push('<span class="nte-history-pill">Even</span>');
    }
    let copy_count = Math.max(0, Number(entry?.copyCount || entry?.copy_count || 0));
    if (copy_count > 1) pills.push(`<span class="nte-history-pill">${copy_count} copies</span>`);
    let kind = history_entry_name(entry, "kind");
    let meta_bits = [];
    if (kind) meta_bits.push(esc(kind.charAt(0).toUpperCase() + kind.slice(1)));
    else if (entry?.tradeId) meta_bits.push(`Trade #${esc(entry.tradeId)}`);
    if (trade) meta_bits.push(`${format_number(focus_total)} &rarr; ${format_number(other_total)}`);
    let has_trade = !!(entry?.tradeId || (trade && ((Array.isArray(trade.offer) && trade.offer.length) || (Array.isArray(trade.request) && trade.request.length))));
    let asset_id = String(context?.asset_id || "").trim();
    let before_name = history_entry_name(
      entry,
      "ownerBeforeName",
      "owner_before_name",
      "offererName",
      "offerer_name",
    );
    let after_name = history_entry_name(
      entry,
      "ownerAfterName",
      "owner_after_name",
      "requesterName",
      "requester_name",
    );
    return `
      <article class="nte-history-entry" data-history-index="${index}">
        <div class="nte-history-entry-top">
          <div class="nte-history-entry-main">
            <div class="nte-history-entry-flow">${profile_html(entry?.ownerBeforeId || entry?.owner_before_id, before_name)}<span class="nte-history-arrow" aria-label="to">&rarr;</span>${profile_html(entry?.ownerAfterId || entry?.owner_after_id, after_name)}</div>
            <div class="nte-history-entry-meta">${pills.join("")}${meta_bits.length ? `<span>${meta_bits.join('</span><span class="nte-history-dot" aria-hidden="true"></span><span>')}</span>` : ""}</div>
          </div>
          <div class="nte-history-entry-side">
            <div class="nte-history-entry-time" title="${attr_esc(format_date(entry?.timestamp))}">${esc(format_age(entry?.timestamp) || format_date(entry?.timestamp))}</div>
            ${
              has_trade
                ? `<button type="button" class="nte-history-trade-btn" aria-expanded="false"><span class="nte-history-trade-btn-label">Trade</span><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button>`
                : ""
            }
          </div>
        </div>
        ${has_trade ? `<div class="nte-history-trade-shell" hidden>${render_history_trade(entry, asset_id)}</div>` : ""}
      </article>
    `;
  }

  function render_history_panel(context) {
    let item = get_history_item(context);
    let trade_count = Math.max(0, Number(item.tradeCount || 0));
    let shown = Math.min(trade_count, item.history.length);
    // The page already shows the item, so the panel goes straight to the trades.
    let head_link = context.is_rolimons
      ? ""
      : `<a class="nte-history-head-link" href="${attr_esc(rolimons_profile_href(item.assetId || context.asset_id, { isBundle: context.is_bundle === true || context.kind === "bundles" }))}" target="_blank" rel="noopener noreferrer">Rolimons<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg></a>`;
    let value_source = String(state.history_response?.valueSource || "");
    if (value_source)
      head_link += `<div class="nte-history-values" role="group" aria-label="Value source"><span class="nte-history-values-label">Values</span><button type="button" class="nte-history-values-btn${value_source === "rolimons" ? " is-active" : ""}" data-value-source="rolimons" aria-pressed="${value_source === "rolimons"}" title="Today's Rolimons values">Rolimons</button><button type="button" class="nte-history-values-btn${value_source === "routility" ? " is-active" : ""}" data-value-source="routility" aria-pressed="${value_source === "routility"}" title="RoUtility's values at the time of each trade">RoUtility</button></div>`;
    return render_panel_shell(
      "Trade history",
      trade_count
        ? `${format_number(trade_count)} recorded trade${trade_count === 1 ? "" : "s"} across every copy${shown < trade_count ? `, latest ${shown} shown` : ""}.`
        : "No recorded trades for this item yet.",
      trade_count
        ? `<div class="nte-history-list">${item.history.map((entry, index) => render_history_entry(entry, index, context)).join("")}</div>`
        : '<div class="nte-history-empty">Trades show up here once someone trades a copy of this item.</div>',
      false,
      head_link,
    );
  }

  function get_proof_image_button_label(button_state, count) {
    let image_count = Math.max(0, Number(count || 0));
    if (button_state === "loading") return "Loading…";
    if (button_state === "open") return image_count === 1 ? "Hide image" : "Hide images";
    return image_count <= 1 ? "Show image" : `Show ${image_count} images`;
  }

  function close_proof_lightbox() {
    let el = document.getElementById("nte-history-proof-lightbox");
    if (!el) return;
    el.hidden = true;
    let img = el.querySelector(".nte-history-proof-lightbox-img");
    if (img) img.removeAttribute("src");
  }

  function ensure_proof_lightbox() {
    let el = document.getElementById("nte-history-proof-lightbox");
    if (el) return el;
    el = document.createElement("div");
    el.id = "nte-history-proof-lightbox";
    el.className = "nte-history-proof-lightbox";
    el.hidden = true;
    el.innerHTML = `
      <button type="button" class="nte-history-proof-lightbox-backdrop" aria-label="Close image"></button>
      <div class="nte-history-proof-lightbox-panel" role="dialog" aria-modal="true" aria-label="Proof image">
        <button type="button" class="nte-history-proof-lightbox-close" aria-label="Close image">&times;</button>
        <img class="nte-history-proof-lightbox-img" alt="Proof image">
      </div>
    `;
    (document.body || document.documentElement).appendChild(el);
    el.querySelector(".nte-history-proof-lightbox-backdrop")?.addEventListener("click", close_proof_lightbox);
    el.querySelector(".nte-history-proof-lightbox-close")?.addEventListener("click", close_proof_lightbox);
    if (!document.documentElement.__nte_proof_lightbox_esc) {
      document.documentElement.__nte_proof_lightbox_esc = true;
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape") close_proof_lightbox();
      });
    }
    return el;
  }

  function open_proof_lightbox(data_url) {
    let raw = String(data_url || "").trim();
    if (!raw) return false;
    let el = ensure_proof_lightbox();
    let img = el.querySelector(".nte-history-proof-lightbox-img");
    if (!img) return false;
    img.src = raw;
    el.hidden = false;
    return true;
  }

  function attach_proof_open_handlers(scope) {
    if (!scope) return;
    for (let link of scope.querySelectorAll(".nte-history-proof-thumb-link")) {
      if (link.__nte_proof_open_bound) continue;
      link.__nte_proof_open_bound = true;
      link.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        let img = link.querySelector("img.nte-history-proof-thumb");
        let data_url = String(img?.currentSrc || img?.src || "").trim();
        open_proof_lightbox(data_url);
      });
    }
  }

  function render_proof_images(images) {
    let entries = Array.isArray(images) ? images : [];
    if (!entries.length) return '<div class="nte-history-proof-empty-copy">No image attachments on this proof.</div>';
    return `<div class="nte-history-proof-attachments">${entries
      .map((entry, index) => {
        let data_url = String(entry?.dataUrl || "").trim();
        if (!data_url) return `<div class="nte-history-proof-image-fail">${esc(entry?.error || `Could not load image ${index + 1}.`)}</div>`;
        return `<a class="nte-history-proof-thumb-link" href="#" role="button" aria-label="View proof image ${index + 1}"><img class="nte-history-proof-thumb" src="${attr_esc(data_url)}" alt="Proof image ${index + 1}" loading="lazy" decoding="async"></a>`;
      })
      .join("")}</div>`;
  }

  function render_proof_attachments(entry, index) {
    let attachments = Array.isArray(entry?.attachments) ? entry.attachments : [];
    let attachment_count = Math.max(Number(entry?.attachmentCount || 0), attachments.length);
    if (!attachments.length) return '<div class="nte-history-proof-empty-copy">No image attachments on this proof.</div>';
    return `
      <div class="nte-history-proof-actions">
        <button type="button" class="nte-history-proof-images-btn" data-proof-index="${index}" data-attachment-count="${attachments.length}" aria-expanded="false"><span class="nte-history-proof-images-btn-label">${esc(get_proof_image_button_label("idle", attachments.length))}</span></button>
        ${attachment_count > attachments.length ? `<span class="nte-history-proof-image-note">+${attachment_count - attachments.length} more not shown</span>` : ""}
      </div>
      <div class="nte-history-proof-image-shell" hidden></div>
    `;
  }

  function render_proofs_panel(context) {
    let response = state.proofs_response || {};
    let results = Array.isArray(response.results) ? response.results : [];
    let visible = results.slice(0, 6);
    let count = Math.max(Number(response.count || 0), results.length);
    return render_panel_shell(
      "Proofs",
      count ? `${format_number(count)} proof post${count === 1 ? "" : "s"} matched by ${response.searchMode === "asset" ? "asset id" : "item name"}${visible.length < count ? `, latest ${visible.length} shown` : ""}.` : "No proof posts found for this item.",
      visible.length
        ? `<div class="nte-history-proofs-grid">${visible
            .map((entry, index) => {
              let attachment_count = Math.max(Number(entry?.attachmentCount || 0), Array.isArray(entry?.attachments) ? entry.attachments.length : 0);
              let meta = [];
              let age = format_age(entry?.timestamp);
              if (age) meta.push(age);
              if (attachment_count) meta.push(`${attachment_count} image${attachment_count === 1 ? "" : "s"}`);
              let meta_title = Number(entry?.timestamp) > 0 ? format_date(entry.timestamp) : "";
              return `
                <article class="nte-history-proof-card">
                  <div class="nte-history-proof-card-head">
                    <div class="nte-history-proof-card-title">Proof ${index + 1}</div>
                    <div class="nte-history-proof-card-meta"${meta_title ? ` title="${attr_esc(meta_title)}"` : ""}>${esc(meta.join(" · "))}</div>
                  </div>
                  <div class="nte-history-proof-card-text">${multiline_html(entry?.content || "No proof text.")}</div>
                  ${render_proof_attachments(entry, index)}
                </article>
              `;
            })
            .join("")}</div>`
        : '<div class="nte-history-empty">Nobody has posted a proof for this item yet.</div>',
    );
  }

  function set_proof_button_state(button, button_state) {
    if (!button) return;
    let label = button.querySelector(".nte-history-proof-images-btn-label");
    let count = Math.max(0, Number(button.getAttribute("data-attachment-count") || 0));
    button.classList.toggle("is-open", button_state === "open");
    button.disabled = button_state === "loading";
    button.setAttribute("aria-expanded", button_state === "open" ? "true" : "false");
    button.setAttribute("aria-busy", button_state === "loading" ? "true" : "false");
    if (label) label.textContent = get_proof_image_button_label(button_state, count);
  }

  function attach_proof_buttons(root) {
    for (let button of root.querySelectorAll(".nte-history-proof-images-btn")) {
      set_proof_button_state(button, "idle");
      button.onclick = async () => {
        let card = button.closest(".nte-history-proof-card");
        let shell = card?.querySelector(".nte-history-proof-image-shell");
        if (!card || !shell) return;
        if (!shell.hidden) {
          shell.hidden = true;
          set_proof_button_state(button, "idle");
          return;
        }
        let proof_index = Number(button.getAttribute("data-proof-index") || -1);
        let proofs = Array.isArray(state.proofs_response?.results) ? state.proofs_response.results : [];
        let entry = proof_index >= 0 ? proofs[proof_index] : null;
        let attachments = Array.isArray(entry?.attachments) ? entry.attachments : [];
        if (!attachments.length) {
          shell.innerHTML = '<div class="nte-history-proof-empty-copy">No image attachments on this proof.</div>';
          shell.hidden = false;
          set_proof_button_state(button, "open");
          return;
        }
        if (card.__nte_item_intel_images_loaded) {
          shell.innerHTML = card.__nte_item_intel_images_loaded;
          attach_proof_open_handlers(shell);
          shell.hidden = false;
          set_proof_button_state(button, "open");
          return;
        }
        set_proof_button_state(button, "loading");
        shell.innerHTML = '<div class="nte-history-proof-attachments" aria-busy="true"><span class="nte-history-proof-thumb nte-history-skel"></span><span class="nte-history-proof-thumb nte-history-skel"></span><span class="nte-history-proof-thumb nte-history-skel"></span></div>';
        shell.hidden = false;
        let response = await new Promise((resolve) => send_message({ type: "getItemProofImages", attachments }, (value) => resolve(value)));
        if (response?.success) {
          card.__nte_item_intel_images_loaded = render_proof_images(response.images);
          shell.innerHTML = card.__nte_item_intel_images_loaded;
          attach_proof_open_handlers(shell);
          set_proof_button_state(button, "open");
          return;
        }
        card.__nte_item_intel_images_loaded = "";
        shell.innerHTML = `<div class="nte-history-proof-empty-copy">${esc(response?.error || "Could not load proof images right now.")}</div>`;
        set_proof_button_state(button, "open");
      };
    }
  }

  function set_history_trade_button_state(button, is_open) {
    if (!button) return;
    let label = button.querySelector(".nte-history-trade-btn-label");
    button.classList.toggle("is-open", is_open);
    button.setAttribute("aria-expanded", is_open ? "true" : "false");
    if (label) label.textContent = is_open ? "Hide" : "Trade";
  }

  function attach_history_trade_buttons(root) {
    for (let button of root.querySelectorAll(".nte-history-trade-btn")) {
      set_history_trade_button_state(button, false);
    }
    if (root.dataset.nteHistoryTradeBound === "1") return;
    root.dataset.nteHistoryTradeBound = "1";
    root.addEventListener("click", (event) => {
      let button = event.target?.closest?.(".nte-history-trade-btn");
      if (!button || !root.contains(button)) return;
      event.preventDefault();
      event.stopPropagation();
      let entry = button.closest(".nte-history-entry");
      let shell = entry?.querySelector(".nte-history-trade-shell");
      if (!entry || !shell) return;
      let is_open = shell.hidden;
      entry.classList.toggle("is-open", is_open);
      shell.hidden = !is_open;
      set_history_trade_button_state(button, is_open);
    });
  }

  function sync_rolimons_history_button() {
    let btn = document.querySelector(".nte-ih-btn");
    if (!btn) return;
    let open = state.active_view === "history";
    btn.classList.toggle("is-active", open);
    btn.classList.toggle("is-busy", !!state.history_loading);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    btn.setAttribute("aria-busy", state.history_loading ? "true" : "false");
  }

  function render_root(context) {
    if (context?.is_rolimons && !state.active_view) {
      document.getElementById(root_id)?.remove();
      sync_rolimons_history_button();
      return;
    }
    let root = get_root(context);
    if (!root) return;
    let panel = "";
    if (state.active_view === "history") {
      if (state.history_loading) panel = render_loading_panel(context, "history");
      else if (state.history_error) panel = render_error_panel(context, "history", state.history_error);
      else if (state.history_response) panel = render_history_panel(context);
    } else if (state.active_view === "proofs") {
      if (state.proofs_loading) panel = render_loading_panel(context, "proofs");
      else if (state.proofs_error) panel = render_error_panel(context, "proofs", state.proofs_error);
      else if (state.proofs_response) panel = render_proofs_panel(context);
    }
    root.innerHTML = `${render_toolbar()}${panel}`;
    for (let button of root.querySelectorAll(".nte-item-intel-btn[data-view]")) {
      button.onclick = () => toggle_view(String(button.getAttribute("data-view") || ""));
    }
    let close_button = root.querySelector(".nte-history-close");
    if (close_button) {
      close_button.onclick = () => {
        state.active_view = "";
        render_root(context);
      };
    }
    if (state.active_view === "history") attach_history_trade_buttons(root);
    for (let value_btn of root.querySelectorAll(".nte-history-values-btn")) {
      value_btn.onclick = () => {
        if (value_btn.classList.contains("is-active")) return;
        chrome.storage.local.set(
          { trade_history_value_source: value_btn.getAttribute("data-value-source") },
          () => {
            state.history_response = null;
            load_history(context);
          },
        );
      };
    }
    if (state.active_view === "proofs") attach_proof_buttons(root);
    root.dataset.nteRendered = "1";
    sync_rolimons_history_button();
  }

  async function load_history(context) {
    if (state.history_loading || state.history_response) {
      render_root(context);
      return;
    }
    state.history_loading = true;
    state.history_error = "";
    let epoch = state.epoch;
    render_root(context);
    let response = await new Promise((resolve) =>
      send_message(
        {
          type: "getTradeHistory",
          scope: "asset",
          offerItems: [{ name: context.item_name, assetId: context.asset_id, thumb: context.thumb }],
          limit: 8,
        },
        (value) => resolve(value),
      ),
    );
    if (state.epoch !== epoch || state.asset_id !== context.asset_id) return;
    state.history_loading = false;
    if (response?.success) {
      state.history_response = response;
      state.history_error = "";
    } else {
      state.history_response = null;
      state.history_error = response?.error || "Could not load item history right now.";
    }
    render_root(context);
  }

  async function load_proofs(context) {
    if (state.proofs_loading || state.proofs_response) {
      render_root(context);
      return;
    }
    state.proofs_loading = true;
    state.proofs_error = "";
    let epoch = state.epoch;
    render_root(context);
    let response = await new Promise((resolve) =>
      send_message(
        {
          type: "getItemProofs",
          itemName: context.item_name,
          assetId: context.asset_id,
        },
        (value) => resolve(value),
      ),
    );
    if (state.epoch !== epoch || state.asset_id !== context.asset_id) return;
    state.proofs_loading = false;
    if (response?.success) {
      state.proofs_response = response;
      state.proofs_error = "";
    } else {
      state.proofs_response = null;
      state.proofs_error = response?.error || "Could not load item proofs right now.";
    }
    render_root(context);
  }

  async function toggle_view(view) {
    if (view !== "history" && view !== "proofs") return;
    let context = await get_context();
    if (!context) return;
    reset_state(context);
    if (state.active_view === view && !state[`${view}_loading`]) {
      state.active_view = "";
      render_root(context);
      return;
    }
    state.active_view = view;
    render_root(context);
    if (view === "history") await load_history(context);
    else await load_proofs(context);
  }

  function inject_styles() {
    if (styles_injected) return;
    styles_injected = true;
    let style = document.createElement("style");
    style.textContent = `
      .nte-item-intel-root{margin-top:14px}
      .nte-item-intel-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .nte-item-intel-controls{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:10px;background:rgba(148,163,184,.1);border:1px solid rgba(148,163,184,.12)}
      .light-theme .nte-item-intel-controls{background:rgba(15,23,42,.05);border-color:rgba(15,23,42,.06)}
      .nte-item-intel-btn{display:inline-flex;align-items:center;justify-content:center;min-height:30px;padding:0 14px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:12px;font-weight:700;line-height:1;cursor:pointer;opacity:.65;white-space:nowrap;font-variant-numeric:tabular-nums;transition:background-color .15s ease,opacity .15s ease,box-shadow .15s ease}
      .nte-item-intel-btn:hover{opacity:1}
      .nte-item-intel-btn.is-active{opacity:1;background:#2a3142;box-shadow:0 1px 2px rgba(0,0,0,.3)}
      .light-theme .nte-item-intel-btn.is-active{background:#fff;box-shadow:0 1px 2px rgba(15,23,42,.12)}
      .nte-history-panel{position:relative;margin-top:12px;border-radius:14px;padding:16px;background:#131722;border:1px solid rgba(148,163,184,.16);box-shadow:0 18px 40px rgba(2,6,23,.3);color:#e6ebf5;overflow:hidden;font-variant-numeric:tabular-nums}
      .light-theme .nte-history-panel{background:#fff;border-color:rgba(15,23,42,.1);box-shadow:0 14px 32px rgba(15,23,42,.08);color:#16202e}
      .nte-history-panel.nte-history-panel--error{background:#1c1416;border-color:rgba(248,113,113,.3);color:#fecaca}
      .light-theme .nte-history-panel.nte-history-panel--error{background:#fff7f7;border-color:rgba(239,68,68,.25);color:#991b1b}
      .nte-history-close{position:absolute;top:12px;right:12px;display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border-radius:8px;border:0;background:transparent;color:inherit;opacity:.6;cursor:pointer;transition:background-color .15s ease,opacity .15s ease;z-index:1}
      .nte-history-close:hover{opacity:1;background:rgba(148,163,184,.14)}
      .nte-history-head{display:flex;flex-direction:column;gap:3px;margin-bottom:12px;padding-right:40px}
      .nte-history-title-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
      .nte-history-title{font-size:15px;font-weight:800;letter-spacing:-.01em;line-height:1.3}
      .nte-history-sub{font-size:12px;line-height:1.45;opacity:.7}
      .nte-history-head-link{display:inline-flex;align-items:center;gap:4px;min-height:22px;padding:0 8px;border-radius:999px;background:rgba(148,163,184,.12);color:inherit;font-size:11px;font-weight:700;line-height:1;text-decoration:none;opacity:.85;transition:background-color .15s ease,opacity .15s ease}
      .nte-history-head-link:hover{opacity:1;background:rgba(148,163,184,.2);text-decoration:none}
      .nte-history-values{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:999px;background:rgba(148,163,184,.12);font-size:11px;font-weight:700;line-height:1}
      .nte-history-values-label{padding:0 4px 0 8px;font-weight:600;opacity:.7}
      .nte-history-values-btn{min-height:20px;padding:0 8px;border:0;border-radius:999px;background:transparent;color:inherit;font:inherit;opacity:.7;cursor:pointer}
      .nte-history-values-btn:hover{opacity:1}
      .nte-history-values-btn.is-active{opacity:1;background:#2a3142;box-shadow:0 1px 2px rgba(0,0,0,.3)}
      .light-theme .nte-history-values-btn.is-active{background:#fff;box-shadow:0 1px 2px rgba(15,23,42,.12)}
      .nte-history-list{display:flex;flex-direction:column;border-radius:12px;background:rgba(2,6,23,.22);box-shadow:inset 0 0 0 1px rgba(148,163,184,.1);overflow:hidden}
      .light-theme .nte-history-list{background:rgba(15,23,42,.025);box-shadow:inset 0 0 0 1px rgba(15,23,42,.07)}
      .nte-history-entry{padding:10px 12px;transition:background-color .15s ease}
      .nte-history-entry+.nte-history-entry{border-top:1px solid rgba(148,163,184,.12)}
      .light-theme .nte-history-entry+.nte-history-entry{border-top-color:rgba(15,23,42,.08)}
      .nte-history-entry.is-open{background:rgba(148,163,184,.05)}
      .light-theme .nte-history-entry.is-open{background:rgba(15,23,42,.025)}
      .nte-history-entry-top{display:flex;align-items:center;justify-content:space-between;gap:12px}
      .nte-history-entry-main{min-width:0;flex:1}
      .nte-history-entry-flow{font-size:13px;font-weight:700;line-height:1.35;overflow-wrap:anywhere}
      .nte-history-link{color:inherit;text-decoration:none;border-bottom:1px dotted rgba(148,163,184,.55)}
      .nte-history-link:hover{color:#93c5fd;border-bottom-color:currentColor;text-decoration:none}
      .light-theme .nte-history-link:hover{color:#1d4ed8}
      .nte-history-arrow{opacity:.45;padding:0 6px}
      .nte-history-entry-meta{margin-top:4px;display:flex;flex-wrap:wrap;align-items:center;gap:4px 7px;font-size:12px;line-height:1.35}
      .nte-history-entry-meta>span:not(.nte-history-pill){opacity:.7}
      .nte-history-dot{width:3px;height:3px;border-radius:50%;background:currentColor}
      .nte-history-entry-meta>.nte-history-dot{opacity:.45}
      .nte-history-pill{display:inline-flex;align-items:center;padding:2px 7px;border-radius:6px;font-size:11px;font-weight:800;line-height:1.3;background:rgba(148,163,184,.14);white-space:nowrap}
      .nte-history-pill.is-up{background:rgba(34,197,94,.14);color:#4ade80}
      .light-theme .nte-history-pill.is-up{background:rgba(22,163,74,.1);color:#15803d}
      .nte-history-pill.is-down{background:rgba(248,113,113,.14);color:#f87171}
      .light-theme .nte-history-pill.is-down{background:rgba(220,38,38,.08);color:#b91c1c}
      .nte-history-entry-side{flex:0 0 auto;display:flex;align-items:center;gap:10px}
      .nte-history-entry-time{font-size:12px;opacity:.62;white-space:nowrap}
      .nte-history-trade-btn{display:inline-flex;align-items:center;gap:4px;min-height:28px;padding:0 8px 0 10px;border-radius:8px;border:0;background:rgba(148,163,184,.12);color:inherit;font:inherit;font-size:11px;font-weight:700;line-height:1;cursor:pointer;white-space:nowrap;transition:background-color .15s ease}
      .nte-history-trade-btn:hover{background:rgba(148,163,184,.2)}
      .light-theme .nte-history-trade-btn{background:rgba(15,23,42,.06)}
      .light-theme .nte-history-trade-btn:hover{background:rgba(15,23,42,.1)}
      .nte-history-trade-btn:active,.nte-item-intel-btn:active{transform:scale(.96)}
      .nte-history-trade-btn svg{transition:transform .18s ease}
      .nte-history-trade-btn.is-open svg{transform:rotate(90deg)}
      .nte-history-trade-shell{margin-top:10px}
      .nte-history-trade-shell[hidden]{display:none!important}
      .nte-history-trade-card{display:grid;grid-template-columns:minmax(0,1fr) 22px minmax(0,1fr);gap:6px;align-items:start}
      .nte-history-trade-sep{display:flex;align-items:center;justify-content:center;align-self:stretch;opacity:.45}
      .nte-history-trade-side{min-width:0;padding:8px;border-radius:10px;background:rgba(148,163,184,.06)}
      .nte-history-trade-side{container-type:inline-size}@container (max-width:250px){.nte-history-trade-side-count{display:none}}
      .light-theme .nte-history-trade-side{background:rgba(15,23,42,.035)}
      .nte-history-trade-side-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:2px 4px 8px}
      .nte-history-trade-side-verb{opacity:.6;font-weight:600}
      .nte-history-trade-side-count{font-size:11px;font-weight:600;opacity:.55}
      .nte-history-trade-side-user{display:flex;align-items:baseline;gap:5px;min-width:0;font-size:12px;font-weight:700;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .nte-history-trade-side-user>*{flex:0 0 auto}.nte-history-trade-side-user>:first-child{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
      .nte-history-trade-side-total{flex:0 0 auto;font-size:13px;font-weight:800;line-height:1.35;white-space:nowrap}
      .nte-history-trade-items{display:flex;flex-direction:column;gap:2px}
      .nte-history-trade-item{display:flex;align-items:center;gap:8px;min-width:0;padding:5px 6px 5px 4px;border-radius:7px}
      .nte-history-trade-item.is-focus{background:rgba(96,165,250,.12);box-shadow:inset 0 0 0 1px rgba(96,165,250,.35)}
      .light-theme .nte-history-trade-item.is-focus{background:rgba(37,99,235,.07);box-shadow:inset 0 0 0 1px rgba(37,99,235,.28)}
      .nte-history-trade-thumb{width:28px;height:28px;border-radius:6px;object-fit:cover;flex:0 0 auto;background:rgba(148,163,184,.14);outline:1px solid rgba(255,255,255,.1);outline-offset:-1px}
      .light-theme .nte-history-trade-thumb{outline-color:rgba(0,0,0,.1)}
      .nte-history-trade-thumb--empty{display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:800;opacity:.6}
      .nte-history-trade-copy{min-width:0;flex:1}
      .nte-history-trade-name{font-size:12px;font-weight:600;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .nte-history-trade-meta{flex:0 0 auto;font-size:12px;font-weight:700;line-height:1.35;opacity:.8}
      .nte-history-trade-more,.nte-history-trade-empty{font-size:11px;font-weight:600;line-height:1.4;opacity:.6}
      .nte-history-trade-more{padding:4px 4px 0}
      .nte-history-trade-empty-card{padding:10px 12px;border-radius:10px;background:rgba(148,163,184,.07);font-size:12px;line-height:1.4;opacity:.75}
      .nte-history-empty{padding:16px;border-radius:12px;background:rgba(148,163,184,.07);font-size:12px;line-height:1.5;opacity:.8;text-align:center}
      .light-theme .nte-history-empty{background:rgba(15,23,42,.035)}
      .nte-history-skel{display:block;height:10px;border-radius:999px;background:linear-gradient(90deg,rgba(148,163,184,.12),rgba(148,163,184,.26),rgba(148,163,184,.12));background-size:220% 100%;animation:nteItemIntelPulse 1.15s linear infinite}
      .nte-history-skel-row{display:grid;gap:8px;padding:14px 12px}
      .nte-history-skel.is-wide{width:55%}
      .nte-history-skel.is-mid{width:32%}
      @keyframes nteItemIntelPulse{to{background-position:-220% 0}}
      .nte-history-proofs-grid{display:grid;gap:10px}
      ${typeof window.__nte_history_proof_styles === "function" ? window.__nte_history_proof_styles() : ""}
      @media (max-width:700px){
        .nte-item-intel-controls{width:100%}
        .nte-item-intel-btn{flex:1}
        .nte-history-entry-top{flex-wrap:wrap}
        .nte-history-entry-side{width:100%;justify-content:space-between}
        .nte-history-trade-card{grid-template-columns:minmax(0,1fr)}
        .nte-history-trade-sep{transform:rotate(90deg);height:18px}
      }
    `;
    document.head.appendChild(style);
  }

  async function sync(force = false) {
    let context = await get_context();
    if (!context) {
      document.getElementById(root_id)?.remove();
      return;
    }
    if (context.page_key !== get_dom_context()?.page_key) {
      document.getElementById(root_id)?.remove();
      return;
    }
    reset_state(context);
    inject_styles();
    if (context.is_rolimons && !state.active_view) return;
    let root = get_root(context);
    if (!root) return;
    if (force || root.dataset.nteRendered !== "1" || root.dataset.assetId !== context.asset_id) render_root(context);
  }

  function queue_sync(force = false) {
    clearTimeout(sync_timer);
    sync_timer = setTimeout(() => sync(force), force ? 0 : 80);
  }

  let page_observer = null;

  function should_watch_page() {
    if (is_rolimons_host()) {
      if (typeof nte_is_lite === "function" && nte_is_lite()) return false;
      return /\/(?:item|bundle)\/\d+(?:\/|$)/i.test(location.pathname);
    }
    return /\/(?:catalog|bundles)\/\d+(?:\/|$)/i.test(location.pathname);
  }

  function sync_observer() {
    if (!should_watch_page()) {
      page_observer?.disconnect();
      page_observer = null;
      document.getElementById(root_id)?.remove();
      return;
    }
    if (!page_observer) {
      page_observer = new MutationObserver(() => queue_sync());
      page_observer.observe(document.documentElement || document.body, { childList: true, subtree: true });
    }
    queue_sync(true);
  }

  window.addEventListener("nte-item-intel-toggle", (event) => {
    let view = String(event?.detail?.view || "history");
    toggle_view(view).catch(() => {});
  });

  sync_observer();
  setInterval(() => {
    if (location.href !== last_url) {
      last_url = location.href;
      sync_observer();
    }
  }, 700);
})();
