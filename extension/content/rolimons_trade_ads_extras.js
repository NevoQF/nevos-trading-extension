// Rolimons trade-ad pages: Offer Robux filter and fewest-ads sort (page-world patch), a badge
// with each poster's trade-ad count, and a "$" sales panel per item.
// Item pages: the same count and value badges in the owner lists.
(() => {
  const OPTION_NAME = "Fix Rolimons Pages";
  const EXACT_OPTION = "Exact Trade Ad Counts";
  // LITE has no server to ask for ad counts.
  const IS_LITE = typeof nte_is_lite === "function" && nte_is_lite();
  const PATCH_PATH = "scripts/rolimons_trade_ads_patch.js";
  const OWNER_LISTS = "#owner_list_tabsContent";
  const OWNER_LINKS = `${OWNER_LISTS} a.owner-name-text[href*="/player/"]`;
  const TIER_LABELS = { 0: "<10 ads", 10: "10+ ads", 100: "100+ ads", 1000: "1k+ ads", 10000: "10k+ ads" };
  // ad tiers: active -> backing-off (3 s, 6 s, 12 s, then every 3 min) -> active; a success resets
  let tiers = {};
  // Rolimons inventory value and exact trade-ad count per player, from the same lookup.
  let player_values = {};
  let ad_counts = {};
  let pending = new Set();
  let paint_timer = 0;
  let tier_failures = 0;
  let tier_retry_at = 0;
  let tier_retry_timer = 0;
  let tier_skip_until = {};
  const TIER_MAX_FAILURES = 4;
  const TIER_RETRY_BASE_MS = 3000;
  const TIER_SKIP_RETRY_MS = 5 * 60 * 1000;
  const TIER_SLOW_RETRY_MS = 3 * 60 * 1000;
  // New ads trickle in every second: wait between lookups so they go out in batches.
  const TIER_MIN_GAP_MS = 3000;
  // Sorting needs more traders than this page shows, so it asks a little faster.
  const SORT_MIN_GAP_MS = 1000;
  let sort_ids = [];
  let exact_counts = true;
  // "Hide traders with many ads" from the alert settings: 0 = off, else the lowest tier that is hidden.
  const ALERTS_STATE_KEY = "trade_ad_notifications_state";
  let hide_tier = 0;

  function send_message(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) =>
          resolve(chrome.runtime.lastError ? null : res),
        );
      } catch {
        resolve(null);
      }
    });
  }

  function is_enabled() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([OPTION_NAME], (r) =>
          resolve(r?.[OPTION_NAME] !== false),
        );
      } catch {
        resolve(true);
      }
    });
  }

  function inject_robux_filter() {
    if (!/^\/trades\/?$/i.test(location.pathname)) return;
    if (document.getElementById("nte-roli-trade-ads-patch")) return;
    let script = document.createElement("script");
    script.id = "nte-roli-trade-ads-patch";
    script.src = chrome.runtime.getURL(PATCH_PATH);
    if (!IS_LITE) script.dataset.adSort = "1";
    (document.head || document.documentElement).appendChild(script);
  }

  function ensure_styles() {
    if (document.getElementById("nte-ad-tier-style")) return;
    let style = document.createElement("style");
    style.id = "nte-ad-tier-style";
    style.textContent = `
.nte-ad-tier{display:inline-block;margin-left:8px;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;line-height:16px;vertical-align:middle;color:rgba(255,255,255,.75);background:rgba(255,255,255,.08)}
.nte-ad-tier.is-heavy{color:#e8c36a;background:rgba(232,195,106,.14)}
.mix_item.nte-ad-hidden{display:none!important}
.nte-ad-hidden-note{margin:8px 0;padding:6px 10px;border-radius:8px;font-size:12px;color:rgba(255,255,255,.7);background:rgba(255,255,255,.06)}
.nte-ad-value{display:inline-block;margin-left:6px;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;line-height:16px;vertical-align:middle;color:#7cc4ff;background:rgba(124,196,255,.12);font-variant-numeric:tabular-nums}
.nte-ad-pills{display:inline-block;white-space:nowrap}
.nte-ad-pills .nte-ad-tier{margin-left:6px}
.nte-ad-pills .nte-ad-value{margin-left:4px}
.nte-sp-btn{position:absolute;top:4px;left:4px;z-index:3;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:rgba(20,22,26,.82);color:#e8c36a;font-weight:700;font-size:12px;line-height:22px;cursor:pointer;opacity:0;transition:opacity .15s}
.position-relative:hover>.nte-sp-btn,.nte-sp-btn:focus-visible{opacity:1}
@media (hover:none){.nte-sp-btn{opacity:1}}
.nte-sp-panel{position:absolute;z-index:2000;width:290px;padding:12px;border-radius:12px;background:#24262a;border:1px solid rgba(255,255,255,.1);box-shadow:0 14px 40px rgba(0,0,0,.5);color:#eee;font-size:13px}
.nte-sp-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.nte-sp-name{font-size:15px;font-weight:700;line-height:1.25}
.nte-sp-close{border:0;background:rgba(255,255,255,.08);color:#ddd;width:26px;height:26px;border-radius:8px;cursor:pointer;flex:0 0 auto;line-height:26px;padding:0}
.nte-sp-tags{margin-top:4px;font-size:12px;color:rgba(255,255,255,.6)}
.nte-sp-tags b{color:#eee;font-weight:600}
.nte-sp-tags .nte-sp-warn{color:#f0ad4e}
.nte-sp-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:10px}
.nte-sp-stat{padding:7px 9px;border-radius:8px;background:rgba(255,255,255,.05)}
.nte-sp-stat div{font-size:11px;color:rgba(255,255,255,.55)}
.nte-sp-stat b{font-size:14px;font-variant-numeric:tabular-nums}
.nte-sp-usd{color:#e8c36a}
.nte-sp-chart-head,.nte-sp-sales-head{display:flex;justify-content:space-between;margin-top:12px;font-size:11px;color:rgba(255,255,255,.55)}
.nte-sp-chart{display:block;width:100%;height:58px;margin-top:4px}
.nte-sp-sale{display:flex;justify-content:space-between;padding:3px 0;font-variant-numeric:tabular-nums}
.nte-sp-sale i{color:rgba(255,255,255,.5);font-style:normal}
.nte-sp-empty{margin-top:10px;color:rgba(255,255,255,.6);font-size:12px}
.nte-sp-link{display:inline-block;margin-top:10px;font-size:12px;color:#5bc0de}
`;
    (document.head || document.documentElement).appendChild(style);
  }

  const link_player_id = (link) => link?.getAttribute("href")?.match(/\/player\/(\d+)/)?.[1];

  function card_player(card) {
    let link = card.querySelector("a.ad_creator_name");
    let id = link_player_id(link);
    return id ? { id, link } : null;
  }

  // Everyone who gets badges: each ad's poster, and each row of the owner list that is showing.
  function badge_spots() {
    let spots = [];
    for (let box of document.querySelectorAll(".mix_item")) {
      let player = card_player(box);
      if (player) spots.push({ box, ...player });
    }
    for (let name of document.querySelectorAll(OWNER_LINKS)) {
      let box = name.closest("td");
      let id = link_player_id(name);
      if (box?.offsetParent && id) spots.push({ box, id, link: name.closest(".owner-name-wrap") || name, compact: true });
    }
    return spots;
  }

  function read_exact_option() {
    try {
      chrome.storage.local.get([EXACT_OPTION], (r) => {
        if (chrome.runtime.lastError) return;
        exact_counts = r?.[EXACT_OPTION] !== false;
        paint();
      });
    } catch {}
  }

  function read_hide_tier() {
    try {
      chrome.storage.local.get([ALERTS_STATE_KEY], (r) => {
        if (chrome.runtime.lastError) return;
        let next = Number(r?.[ALERTS_STATE_KEY]?.hideAdTier) || 0;
        if (next === hide_tier) return;
        hide_tier = next;
        paint();
      });
    } catch {}
  }

  // Says how many ads are hidden, so a short page is not a mystery.
  function paint_hidden_note(hidden) {
    let note = document.getElementById("nte-ad-hidden-note");
    if (!hidden) {
      note?.remove();
      return;
    }
    let first = document.querySelector(".mix_item");
    if (!note && first?.parentElement) {
      note = document.createElement("div");
      note.id = "nte-ad-hidden-note";
      note.className = "nte-ad-hidden-note";
      first.parentElement.before(note);
    }
    if (!note) return;
    let text = `Nevos Trading Extension is hiding ${hidden} ad${hidden === 1 ? "" : "s"} from traders with ${TIER_LABELS[hide_tier] || "many ads"}. Change it in the extension's alert settings.`;
    if (note.textContent !== text) note.textContent = text;
  }

  function paint() {
    let hidden = 0;
    for (let card of document.querySelectorAll(".mix_item")) {
      let player = card_player(card);
      let hide = hide_tier > 0 && !!player && Number(tiers[player.id]) >= hide_tier;
      if (card.classList.contains("nte-ad-hidden") !== hide) card.classList.toggle("nte-ad-hidden", hide);
      if (hide) hidden += 1;
    }
    paint_hidden_note(hidden);
    for (let { box: card, ...player } of badge_spots()) {
      let tier = tiers[player.id];
      let badge = card.querySelector(".nte-ad-tier");
      if (tier === undefined || tier === null) {
        (badge?.closest(".nte-ad-pills") || badge)?.remove();
        card.querySelector(".nte-ad-value")?.remove();
        continue;
      }
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "nte-ad-tier";
        if (player.compact) {
          // The name column is narrow: both badges stay together and move under a long name.
          let pills = document.createElement("span");
          pills.className = "nte-ad-pills";
          pills.append(badge);
          player.link.after(pills);
        } else player.link.after(badge);
      }
      let count = exact_counts ? ad_counts[player.id] : null;
      let label = count != null ? `${count.toLocaleString("en-US")} ad${count === 1 ? "" : "s"}` : TIER_LABELS[tier] || "";
      if (badge.textContent !== label) badge.textContent = label;
      let title = "Trade ads this player has created on Rolimons";
      if (badge.title !== title) badge.title = title;
      badge.classList.toggle("is-heavy", tier >= 1000);
      paint_value(card, player.id, badge, player.compact);
    }
  }

  function format_short(n) {
    if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)}M`;
    if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
    return String(n);
  }

  function paint_value(card, id, after, compact) {
    let value = player_values[id];
    let pill = card.querySelector(".nte-ad-value");
    if (!(value >= 0)) {
      pill?.remove();
      return;
    }
    if (!pill) {
      pill = document.createElement("span");
      pill.className = "nte-ad-value";
      after.after(pill);
    }
    let label = `${format_short(value)}${compact ? "" : " value"}`;
    if (pill.textContent !== label) pill.textContent = label;
    let title = `Inventory value on Rolimons: ${value.toLocaleString()}`;
    if (pill.title !== title) pill.title = title;
  }

  async function load_missing() {
    if (IS_LITE) return;
    if (Date.now() < tier_retry_at) return paint();
    let ids = [];
    for (let id of [...badge_spots().map((spot) => spot.id), ...sort_ids]) {
      if (
        (!(id in tiers) || (tiers[id] === null && Date.now() > (tier_skip_until[id] || 0))) &&
        !pending.has(id) &&
        !ids.includes(id)
      )
        ids.push(id);
    }
    if (!ids.length) {
      send_sort_counts();
      return paint();
    }
    ids = ids.slice(0, 30);
    ids.forEach((id) => pending.add(id));
    tier_retry_at = Date.now() + (sort_ids.length ? SORT_MIN_GAP_MS : TIER_MIN_GAP_MS);
    let res = await send_message({ type: "getPlayerAdTiers", ids });
    let players = res?.players || {};
    // ok with nothing usable is a decoy/non-2xx answer: count it as a failure.
    let usable = ids.some((id) => id in players);
    // Transient failure: back off, then retry slowly for as long as the page lives.
    if (res?.ok && usable) {
      tier_failures = 0;
    } else {
      tier_failures += 1;
      tier_retry_at =
        Date.now() +
        (tier_failures >= TIER_MAX_FAILURES
          ? TIER_SLOW_RETRY_MS
          : TIER_RETRY_BASE_MS * 2 ** (tier_failures - 1));
      // Static page: no DOM change will call schedule(), so retry on a timer.
      clearTimeout(tier_retry_timer);
      tier_retry_timer = setTimeout(schedule, tier_retry_at - Date.now() + 50);
    }
    for (let id of ids) {
      pending.delete(id);
      if (res?.values?.[id] != null && Number.isFinite(Number(res.values[id]))) player_values[id] = Number(res.values[id]);
      if (Number.isSafeInteger(res?.counts?.[id])) ad_counts[id] = res.counts[id];
      // Anyone left out was over the server's limit for one call, so the next round asks again.
      if (!(id in players)) continue;
      tiers[id] = players[id];
      // Rolimons couldn't say: hide it and don't re-ask every second.
      if (players[id] == null) tier_skip_until[id] = Date.now() + TIER_SKIP_RETRY_MS;
    }
    paint();
    send_sort_counts();
    // The server answers a capped batch; ask again for the rest after the gap.
    if (usable) {
      clearTimeout(tier_retry_timer);
      tier_retry_timer = setTimeout(schedule, Math.max(0, tier_retry_at - Date.now()) + 50);
    }
  }

  // Tells the page script what is known so far (null: Rolimons couldn't say); it sorts once nobody is left.
  function send_sort_counts() {
    if (!sort_ids.length) return;
    let counts = {};
    let left = 0;
    for (let id of sort_ids) {
      if (id in tiers) counts[id] = ad_counts[id] ?? tiers[id];
      else left += 1;
    }
    let total = sort_ids.length;
    if (!left) sort_ids = [];
    document.dispatchEvent(new CustomEvent("nte-ad-sort-counts", { detail: JSON.stringify({ counts, left, total }) }));
  }

  // The page script sends the traders it wants to sort, and an empty list when the sort is turned off.
  function on_sort_request(event) {
    try {
      sort_ids = [...new Set(JSON.parse(event.detail).map(String))].filter((id) => /^\d+$/.test(id));
    } catch {
      sort_ids = [];
    }
    send_sort_counts();
    schedule();
  }

  // Rolimons rewrites ad headers every second ("x seconds ago"), so throttle
  // (not debounce) the mount/repaint/lookup work.
  function schedule() {
    if (paint_timer) return;
    paint_timer = setTimeout(() => {
      paint_timer = 0;
      mount_sales_buttons();
      load_missing().catch(() => {});
    }, 300);
  }

  // ---- Sales panel ($ on each ad item) ----
  const DEMAND = ["Terrible", "Low", "Normal", "High", "Amazing"];
  const TREND = ["Lowering", "Unstable", "Stable", "Raising", "Fluctuating"];
  let item_data = null;
  let routility = null;
  let face_to_bundle = null;
  let face_map_retry_at = 0;
  let face_map_promise = null;
  let panel = null;

  const fmt = (n) =>
    Number.isFinite(Number(n)) && Number(n) > 0
      ? Math.round(Number(n)).toLocaleString()
      : "-";
  const esc = (text) => {
    let div = document.createElement("div");
    div.textContent = text == null ? "" : String(text);
    return div.innerHTML;
  };

  async function ensure_sales_sources() {
    if (!item_data) {
      let data = await send_message("getData");
      if (data?.items) item_data = data;
    }
    // Only cache real data so a transient failure retries on the next open.
    if (!routility) {
      let data = await send_message("getRoutilityData");
      if (data?.items) routility = data;
    }
    if (!face_to_bundle && !face_map_promise && Date.now() >= face_map_retry_at) {
      face_map_retry_at = Date.now() + 60000;
      face_map_promise = refresh_face_map()
        .catch(() => {})
        .finally(() => {
          face_map_promise = null;
        });
    }
    // Dynamic heads only resolve to their bundle through this map, so give the
    // first panel a short wait for it instead of looking up the wrong id.
    if (!face_to_bundle && face_map_promise)
      await Promise.race([face_map_promise, new Promise((r) => setTimeout(r, 2500))]);
  }

  async function refresh_face_map() {
    let res = await send_message({ type: "rolimons_player_face_map" });
    if (res?.ok && res.map && Object.keys(res.map).length)
      face_to_bundle = res.map;
  }

  function sparkline(points) {
    let day = 864e5;
    let recent = points.filter(([t]) => Date.now() - t <= 90 * day).reverse();
    if (recent.length < 2) return "";
    let values = recent.map(([, v]) => v);
    let min = Math.min(...values);
    let max = Math.max(...values);
    let t0 = recent[0][0];
    let t1 = recent[recent.length - 1][0];
    let path = recent
      .map(([t, v], i) => {
        let x = ((t - t0) / Math.max(1, t1 - t0)) * 300;
        let y = 54 - ((v - min) / Math.max(1, max - min)) * 50;
        return `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join("");
    return `<div class="nte-sp-chart-head">Sales · 90 days<span>${fmt(min)} – ${fmt(max)}</span></div>
      <svg class="nte-sp-chart" viewBox="0 0 300 58" preserveAspectRatio="none"><path d="${path}" fill="none" stroke="#5bc0de" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`;
  }

  function render_panel(item, row, sales) {
    let summary = sales?.summary || {};
    let usd = Number(routility?.items?.[item.id]?.usd) || 0;
    let value = Number(row?.[3]) > 0 ? row[3] : row?.[2];
    let tags = [];
    if (DEMAND[row?.[5]]) tags.push(`Demand <b>${DEMAND[row[5]]}</b>`);
    if (TREND[row?.[6]]) tags.push(`Trend <b>${TREND[row[6]]}</b>`);
    if (Number(row?.[7]) === 1) tags.push(`<b class="nte-sp-warn">Projected</b>`);
    let stats = [
      ["RAP", row?.[2]],
      ["Value", value],
      ["7D avg", summary.avg_7],
      ["30D avg", summary.avg_30],
      ["Best price", sales?.lowest_price],
    ];
    let sales_rows = (summary.recent_sales || [])
      .slice(0, 6)
      .map(
        (sale) =>
          `<div class="nte-sp-sale"><span>${esc(sale.date_text)}</span><span>${fmt(sale.value)}${sale.volume > 1 ? ` <i>×${sale.volume}</i>` : ""}</span></div>`,
      )
      .join("");
    panel.innerHTML = `
      <div class="nte-sp-head"><div class="nte-sp-name">${esc(item.name || row?.[0] || "Item")}</div><button type="button" class="nte-sp-close" aria-label="Close">×</button></div>
      ${tags.length ? `<div class="nte-sp-tags">${tags.join(" · ")}</div>` : ""}
      <div class="nte-sp-grid">${stats.map(([label, n]) => `<div class="nte-sp-stat"><div>${label}</div><b>${fmt(n)}</b></div>`).join("")}${usd > 0 ? `<div class="nte-sp-stat"><div>USD</div><b class="nte-sp-usd">$${usd.toFixed(2)}</b></div>` : ""}</div>
      ${sales ? sparkline(sales.points || []) : `<div class="nte-sp-empty">Loading sales…</div>`}
      ${sales && sales_rows ? `<div class="nte-sp-sales-head">Recent sales</div>${sales_rows}` : ""}
      ${sales && !sales.ok ? `<div class="nte-sp-empty">No Roblox sales data for this item.</div>` : ""}
      <a class="nte-sp-link" href="https://www.roblox.com/${item.bundle ? "bundles" : "catalog"}/${item.roblox_id}" target="_blank" rel="noopener">Open on Roblox</a>`;
    panel.querySelector(".nte-sp-close").onclick = close_panel;
  }

  function close_panel() {
    panel?.remove();
    panel = null;
  }

  function place_panel(anchor) {
    let rect = anchor.getBoundingClientRect();
    let left = Math.min(
      window.scrollX + document.documentElement.clientWidth - 298,
      Math.max(8, rect.left + window.scrollX),
    );
    panel.style.left = `${left}px`;
    panel.style.top = `${rect.bottom + window.scrollY + 6}px`;
  }

  let panel_seq = 0;

  async function open_sales_panel(anchor, id, name) {
    close_panel();
    let seq = ++panel_seq;
    await ensure_sales_sources();
    if (seq !== panel_seq) return;
    let bundle_id = face_to_bundle?.[id];
    let item = {
      id,
      name,
      bundle: !!bundle_id || !!item_data?.bundleIds?.[id],
      roblox_id: bundle_id || id,
    };
    let row = item_data?.items?.[id] || item_data?.items?.[bundle_id];
    panel = document.createElement("div");
    panel.className = "nte-sp-panel";
    document.body.appendChild(panel);
    place_panel(anchor);
    render_panel(item, row, null);
    let sales = await send_message({
      type: "getItemSalesData",
      targetId: item.roblox_id,
      itemType: item.bundle ? "Bundle" : "Asset",
    });
    if (seq !== panel_seq || !panel) return;
    render_panel(item, row, sales || { ok: false });
  }

  function mount_sales_buttons() {
    for (let img of document.querySelectorAll(".mix_item img.ad_item_img")) {
      let host = img.parentElement;
      if (!host || host.querySelector(".nte-sp-btn")) continue;
      let id = (img.getAttribute("onclick") || "").match(
        /item_select_handler\s*\(\s*['"]?(?:\d+:)?(\d+)/,
      )?.[1];
      if (!id) continue;
      let name = (img.getAttribute("data-original-title") || "")
        .split(/<br\s*\/?>/i)[0]
        .replace(/<[^>]+>/g, "")
        .trim();
      let btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nte-sp-btn";
      btn.title = "Sales data";
      btn.textContent = "$";
      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        open_sales_panel(btn, id, name).catch(close_panel);
      });
      host.appendChild(btn);
    }
  }

  async function boot() {
    if (!(await is_enabled())) return;
    document.addEventListener("click", (event) => {
      if (event.target.closest(".nte-sp-panel, .nte-sp-btn")) return;
      panel_seq += 1; // abandon a sales panel still loading
      if (panel) close_panel();
    });
    let tries = 0;
    let wait = setInterval(() => {
      tries += 1;
      if (!document.querySelector(`.mix_item, ${OWNER_LINKS}`) && tries < 60) return;
      clearInterval(wait);
      document.addEventListener("nte-ad-sort-request", on_sort_request);
      inject_robux_filter();
      ensure_styles();
      read_hide_tier();
      read_exact_option();
      try {
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area !== "local") return;
          if (changes[ALERTS_STATE_KEY]) read_hide_tier();
          if (changes[EXACT_OPTION]) read_exact_option();
        });
      } catch {}
      // Switching between the owner lists shows rows that were already there.
      document.getElementById("owner_list_tabs")?.addEventListener("click", schedule);
      mount_sales_buttons();
      schedule();
      let root =
        document.querySelector(".mix_container") ||
        document.querySelector(".trade_ads_container") ||
        document.querySelector(OWNER_LISTS) ||
        document.body;
      new MutationObserver(schedule).observe(root, {
        childList: true,
        subtree: true,
      });
    }, 300);
  }

  boot().catch(() => {});
})();
