(() => {
  function nte_extension_alive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }
  function nte_send_message(msg, callback) {
    let done = false;
    let finish = function (value) {
      if (done) return;
      done = true;
      callback(value);
    };
    if (!nte_extension_alive()) return finish(undefined);
    try {
      let result = chrome.runtime.sendMessage(msg, function (response) {
        finish(response);
      });
      if (result && typeof result.then === "function") {
        result.then(
          function (r) {
            finish(r);
          },
          function () {
            finish(undefined);
          },
        );
      }
    } catch (e) {
      finish(undefined);
    }
  }
  document.addEventListener("nru_trade_self_declined", (event) => {
    let detail = null;
    try {
      detail =
        typeof event.detail === "string" ? JSON.parse(event.detail) : event.detail;
    } catch {}
    let trade_id = detail?.trade_id || detail?.tradeId;
    trade_id &&
      nte_send_message(
        { type: "mark_self_declined_trade", trade_id },
        function () {},
      );
  });
  const TRADE_API_RATE_LIMIT_BUFFER = 10;
  const TRADE_API_RATE_LIMIT_RESET_PAD_MS = 1000;
  const TRADE_API_RATE_LIMIT_DEFAULT_PAUSE_MS = 60000;
  const TRADE_API_RATE_LIMIT_RESUME_KEY = "tradeApiRateLimitResumeAt";
  const TRADE_API_FETCH_TIMEOUT_MS = 15000;
  let trade_api_rate_limit_resume_at = 0;
  let trade_api_rate_limit_queue = Promise.resolve();

  function trade_api_delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function fetch_trade_api_with_timeout(url, init) {
    if (typeof AbortController === "undefined") return fetch(url, init);
    let controller = new AbortController();
    let timeout_id = setTimeout(
      () => controller.abort(),
      TRADE_API_FETCH_TIMEOUT_MS,
    );
    try {
      return await fetch(url, { ...(init || {}), signal: controller.signal });
    } finally {
      clearTimeout(timeout_id);
    }
  }

  function get_shared_trade_api_resume_at() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(
          [TRADE_API_RATE_LIMIT_RESUME_KEY],
          (result) => {
            let value = Number(result?.[TRADE_API_RATE_LIMIT_RESUME_KEY]) || 0;
            resolve(Number.isFinite(value) ? value : 0);
          },
        );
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
        Math.max(0, reset * 1000 - Date.now()) +
        TRADE_API_RATE_LIMIT_RESET_PAD_MS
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
          oldest +
          TRADE_API_WINDOW_MS +
          TRADE_API_RATE_LIMIT_RESET_PAD_MS -
          now;
        if (window_wait > 0) await trade_api_delay(window_wait);
        prune_trade_api_times(Date.now());
      }

      trade_api_request_times.push(Date.now());
      prune_trade_api_times(Date.now());
      set_shared_trade_api_times(
        trade_api_request_times.slice(-TRADE_API_WINDOW_LIMIT * 2),
      );

      let response = await fetch_trade_api_with_timeout(url, init);
      void note_trade_daily_limit_trade_api_from_fetch([url, init], response);
      update_trade_api_rate_limit(response);
      return response;
    });
    trade_api_rate_limit_queue = run.catch(() => {});
    return run;
  }
  let e, t;
  function r(e, t, r, n) {
    Object.defineProperty(e, t, {
      get: r,
      set: n,
      enumerable: !0,
      configurable: !0,
    });
  }
  var n,
    a,
    o = globalThis,
    i = {},
    l = {},
    s = o.parcelRequire94c2;
  null == s &&
    (((s = function (e) {
      if (e in i) return i[e].exports;
      if (e in l) {
        var t = l[e];
        delete l[e];
        var r = { id: e, exports: {} };
        return (i[e] = r), t.call(r.exports, r, r.exports), r.exports;
      }
      var n = Error("Cannot find module '" + e + "'");
      throw ((n.code = "MODULE_NOT_FOUND"), n);
    }).register = function (e, t) {
      l[e] = t;
    }),
    (o.parcelRequire94c2 = s));
  var d = s.register;
  d("eFyFE", function (e, t) {
    // rolimons data: loading (retry 2 s steps, max 30 s apart) -> ready (re-poll every 60 s); one chain, stops when the extension context dies
    let n, q, rt, rolimons_refresh_callback = null, rolimons_refresh_failures = 0;
    // Callers read .items straight off this, and it is requested before the
    // first fetch resolves, so never hand back undefined.
    const empty_rolimons_data = { items: {} };
    function a() {
      return n || empty_rolimons_data;
    }
    function get_routility_data() {
      return rt;
    }
    function normalize_routility_label(value) {
      return String(value || "")
        .toLowerCase()
        .replace(/[#,()\-:'`"]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    }
    function ensure_routility_name_index() {
      if (!rt?.items) return null;
      if (rt.__nte_by_name) return rt.__nte_by_name;
      let map = Object.create(null);
      let entries = Object.values(rt.items);
      // Prefer primary names over acronyms so "Bling" face is not
      // overwritten by the necklace acronym "Bling".
      for (let item of entries) {
        if (!item || "number" != typeof item.usd || !(item.usd > 0)) continue;
        let key = normalize_routility_label(item.name);
        if (key && null == map[key]) map[key] = item.usd;
      }
      for (let item of entries) {
        if (!item || "number" != typeof item.usd || !(item.usd > 0)) continue;
        let key = normalize_routility_label(item.acr);
        if (key && null == map[key]) map[key] = item.usd;
      }
      rt.__nte_by_name = map;
      return map;
    }
    function ensure_routility_value_name_index() {
      if (!rt?.items) return null;
      if (rt.__nte_by_value_name) return rt.__nte_by_value_name;
      let map = Object.create(null);
      let entries = Object.values(rt.items);
      for (let item of entries) {
        if (!item || "number" != typeof item.value || !(item.value > 0))
          continue;
        let key = normalize_routility_label(item.name);
        if (key && null == map[key]) map[key] = item.value;
      }
      for (let item of entries) {
        if (!item || "number" != typeof item.value || !(item.value > 0))
          continue;
        let key = normalize_routility_label(item.acr);
        if (key && null == map[key]) map[key] = item.value;
      }
      rt.__nte_by_value_name = map;
      return map;
    }
    function get_usd(e, name) {
      let t = rt?.items?.[String(e)];
      // Known Routility id: never name-fallback to a different item
      // (e.g. Bling face vs Bling $$ Necklace acronym).
      if (t) return "number" == typeof t.usd ? t.usd : 0;
      let labels = [];
      let from_name = normalize_routility_label(name);
      if (from_name) labels.push(from_name);
      let row = n?.items?.[String(e)];
      if (Array.isArray(row)) {
        let row_name = normalize_routility_label(row[0]);
        let row_acr = normalize_routility_label(row[1]);
        if (row_name) labels.push(row_name);
        if (row_acr) labels.push(row_acr);
      }
      if (!labels.length) return 0;
      let index = ensure_routility_name_index();
      if (!index) return 0;
      for (let label of labels) {
        if (null != index[label]) return index[label];
      }
      return 0;
    }
    function get_routility_value(e, name) {
      let t = rt?.items?.[String(e)];
      // Known id with no Routility value → 0, do not steal another item's value.
      if (t) return "number" == typeof t.value && t.value > 0 ? t.value : 0;
      let labels = [];
      let from_name = normalize_routility_label(name);
      if (from_name) labels.push(from_name);
      let row = n?.items?.[String(e)];
      if (Array.isArray(row)) {
        let row_name = normalize_routility_label(row[0]);
        let row_acr = normalize_routility_label(row[1]);
        if (row_name) labels.push(row_name);
        if (row_acr) labels.push(row_acr);
      }
      if (!labels.length) return 0;
      let index = ensure_routility_value_name_index();
      if (!index) return 0;
      for (let label of labels) {
        if (null != index[label]) return index[label];
      }
      return 0;
    }
    function o(e) {
      if (window.__NTE_ICONS && window.__NTE_ICONS[e]) {
        let d = window.__NTE_ICONS[e];
        if (window.__NTE_resolveInlineIcon)
          d = window.__NTE_resolveInlineIcon(e, d);
        return d;
      }
      return chrome.runtime.getURL(e);
    }
    function i(e, t) {
      return new Promise((r) => {
        let n = document;
        function a() {
          let t = n.querySelector(e);
          t && (r(t), o.disconnect(), clearTimeout(l));
        }
        void 0 !== t && (n = t);
        let o = new MutationObserver(a);
        o.observe(void 0 === t ? document.body : n, {
          childList: !0,
          subtree: !0,
        }),
          a();
        let l = setTimeout(() => {
          o.disconnect();
          r(null);
        }, 5000);
      });
    }
    function l(e, t, r) {
      for (
        var n = e.length, a = -1;
        r-- && a++ < n && !((a = e.indexOf(t, a)) < 0);

      );
      return a;
    }
    function d(e) {
      return e.toString().replace(/\B(?<!\.\d*)(?=(\d{3})+(?!\d))/g, ",");
    }
    function c(e) {
      return new Promise((t) => {
        chrome.storage.local.get([e], function (r) {
          chrome.runtime.lastError && console.info(chrome.runtime.lastError),
            t(r[e]);
        });
      });
    }
    function is_roblox_new_ui() {
      try {
        if (window.__nte_roblox_new_ui_disabled) return false;
        if (/[?&]nl=true\b/i.test(location.search)) return true;
        // New layout may omit nl=true; rows without Angular scopes still need compat.
        if (
          document.querySelector(".trades-container .trade-row") &&
          !document.querySelector(".trade-row.ng-scope")
        )
          return true;
        if (
          document.querySelector(".trade-request-window") &&
          !document.querySelector(".trade-row.ng-scope")
        )
          return true;
        if (/\/trades\/\d+\/counter/i.test(location.pathname || "")) return true;
      } catch {}
      return false;
    }
    // Setting check (default on). Resolve once and cache.
    (async function nte_load_roblox_new_ui_setting() {
      try {
        let v = await new Promise((resolve) =>
          chrome.storage.local.get(
            ["roblox-new-ui-compatible"],
            (r) => resolve(r?.["roblox-new-ui-compatible"]),
          ),
        );
        // Default to compatible (on) unless explicitly disabled.
        window.__nte_roblox_new_ui_disabled = v === false;
      } catch {
        window.__nte_roblox_new_ui_disabled = false;
      }
    })();
    function is_trade_send_or_counter_view() {
      let path = location.pathname || "";
      if (
        /\/users\/\d+\/trade/i.test(path) ||
        /\/trades\/\d+\/counter/i.test(path)
      )
        return true;
      if (/\/trades(\/|$)/i.test(path) && !/\/trades\/\d+\//i.test(path))
        return false;
      if (document.querySelector(".trade-inventory-panel")) return true;
      let win = document.querySelector(".trade-request-window");
      return !!(win && !win.classList.contains("ng-hide"));
    }
    function u() {
      if (is_trade_send_or_counter_view()) return "sendOrCounter";
      if (is_roblox_new_ui()) {
        let t = location.pathname || "";
        if (
          document.querySelector(".trades-container") ||
          /\/trades(\/|$|\?)/i.test(t) ||
          /\/users\/\d+\/trade/i.test(t)
        ) {
          return "details";
        }
      }
      let e = document.querySelector(
        '[ng-show="layout.view === tradesConstants.views.tradeRequest"]',
      );
      if (e)
        return e.classList.contains("ng-hide") ? "details" : "sendOrCounter";
      let t = location.pathname || "";
      if (
        document.querySelector(".trades-container") ||
        /\/trades(\/|$|\?)/i.test(t) ||
        /\/users\/\d+\/trade/i.test(t)
      ) {
        return is_trade_send_or_counter_view() ? "sendOrCounter" : "details";
      }
      return document.querySelector(".results-container")
        ? "catalog"
        : document
              .querySelector("[data-internal-page-name]")
              ?.getAttribute("data-internal-page-name") === "CatalogItem"
          ? "itemProfile"
          : document.querySelector("[data-profileuserid]")
            ? "userProfile"
            : document.querySelector(
                  'meta[data-internal-page-name="Inventory"]',
                )
              ? "userInventory"
              : void 0;
    }
    function is_unsupported_bundle() {
      return false;
    }
    function get_unsupported_bundle_value(e, t, r) {
      if (!is_unsupported_bundle(e, t)) return null;
      let n = parseInt(r, 10);
      return isNaN(n) ? 0 : n;
    }
    function get_value_from_row(row) {
      if (
        typeof RolimonsItemDetails !== "undefined" &&
        RolimonsItemDetails.get_item_value
      ) {
        return RolimonsItemDetails.get_item_value(row);
      }
      let value = Number(row[3]);
      if (Number.isFinite(value) && value > 0) return value;
      let fallback = Number(row[4]);
      if (Number.isFinite(fallback) && fallback > 0) return fallback;
      let rap = Number(row[2]);
      return Number.isFinite(rap) && rap > 0 ? rap : 0;
    }
    function has_rolimons_items(data) {
      return !!(data?.items && Object.keys(data.items).length);
    }
    const values_to_use_key = "values_to_use";
    let values_to_use_cache = "rolimons";
    // "both" counts as Rolimons for every calculation; the trade window adds Routility rows.
    let values_to_use_both = !1;
    function normalize_values_to_use(value) {
      return String(value || "").toLowerCase() === "routility"
        ? "routility"
        : "rolimons";
    }
    function sync_values_to_use_cache(value) {
      values_to_use_cache = normalize_values_to_use(value);
      // LITE has no Routility icon and no Both choice, so a stored "both" stays plain Rolimons there.
      values_to_use_both =
        "both" === String(value || "").toLowerCase() &&
        !(typeof nte_is_lite === "function" && nte_is_lite());
    }
    try {
      chrome.storage.local.get([values_to_use_key], (result) => {
        sync_values_to_use_cache(result?.[values_to_use_key]);
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes[values_to_use_key]) return;
        sync_values_to_use_cache(changes[values_to_use_key].newValue);
      });
    } catch {}
    function get_rolimons_value_or_rap(e, t, r) {
      let row = D(e, t);
      if (Array.isArray(row)) return get_value_from_row(row);
      let a = get_unsupported_bundle_value(e, t, r);
      return null !== a ? a : 0;
    }
    function m(e, t, r) {
      if (values_to_use_cache === "routility") {
        let rout = get_routility_value(e, t);
        if (rout > 0) return rout;
        let rap = p(e, t, r);
        return rap > 0 ? rap : 0;
      }
      return get_rolimons_value_or_rap(e, t, r);
    }
    function p(e, t, r) {
      let n = D(e, t);
      if (Array.isArray(n) && "number" == typeof n[2]) return n[2];
      let a = get_unsupported_bundle_value(e, t, r);
      return null !== a ? a : 0;
    }
    function f(e) {
      return e
        ? chrome.runtime.getManifest().name
        : chrome.runtime.getManifest().short_name;
    }
    function g() {
      return document
        .getElementById("rbx-body")
        .classList.contains("light-theme")
        ? "light"
        : "dark";
    }
    async function y(e) {
      let t;
      let r = !1,
        n = [];
      for (; !r; ) {
        let a = `https://inventory.roblox.com/v1/users/${e}/assets/collectibles?sortOrder=Desc&limit=100${t ? "&cursor=" + t : ""}`,
          o = await fetch(a, { credentials: "include" });
        if (200 !== o.status) return !1;
        {
          let e = await o.json();
          (n = n.concat(e.data)), null === (t = e.nextPageCursor) && (r = !0);
        }
      }
      return n;
    }
    async function h() {
      return parseInt(
        document
          .querySelector('meta[name="user-data"]')
          .getAttribute("data-userid"),
      );
    }
    function v(e, t) {
      set_attr_if_changed(e, "data-toggle", "tooltip");
      set_attr_if_changed(e, "title", String(t));
    }
    function x(e) {
      for (let element of document.querySelectorAll(`.${e}`))
        element.removeAttribute("data-toggle"),
          element.removeAttribute("data-original-title");
    }
    function b() {
      if (document.getElementById("nruInitTooltipsScript"))
        document.dispatchEvent(new CustomEvent("nru_init_tooltips"));
      else {
        let e = document.createElement("script");
        (e.id = "nruInitTooltipsScript"),
          (e.src = o("scripts/init_tooltips.js")),
          (e.onload = function () {
            document.dispatchEvent(new CustomEvent("nru_init_tooltips"));
          }),
          (document.head || document.documentElement).appendChild(e);
      }
    }
    function destroy_tooltips(root) {
      if (!(root instanceof Element)) return;
      let token = `nte${Date.now()}${Math.random().toString(36).slice(2)}`;
      root.setAttribute("data-nte-tooltip-cleanup", token);
      document.dispatchEvent(
        new CustomEvent("nru_destroy_tooltips", {
          detail: `[data-nte-tooltip-cleanup="${token}"],[data-nte-tooltip-cleanup="${token}"] [data-toggle="tooltip"]`,
        }),
      );
      root.removeAttribute("data-nte-tooltip-cleanup");
    }
    function w(e) {
      return (
        -1 !==
        [
          8, 17, 18, 19, 27, 28, 29, 30, 31, 41, 42, 43, 44, 45, 46, 47, 48, 49,
          50, 51, 52, 53, 54, 55, 56, 61, 64, 65, 66, 67, 68, 69, 70, 71, 72,
          76, 77, 78, 79,
        ].indexOf(e)
      );
    }
    function E(e) {
      return e
        .split("/")
        .filter((e) => 2 !== e.length)
        .join("/");
    }
    function M(e) {
      if (
        typeof RolimonsItemDetails !== "undefined" &&
        RolimonsItemDetails.normalize_item_name
      ) {
        return RolimonsItemDetails.normalize_item_name(e);
      }
      return String(e || "")
        .replace(/\s*#\d+\s*$/g, "")
        .toLowerCase()
        .replace(/[#,()\-:'`"]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    }
    function O(e) {
      if (!e) return null;
      let t = String(e).match(/\/(?:catalog|bundles)\/(\d+)/);
      return t ? parseInt(t[1], 10) : null;
    }
    function I(e) {
      if (!(e instanceof Element)) return null;
      let t = [
          "data-asset-id",
          "data-assetid",
          "data-item-id",
          "data-itemid",
          "data-id",
          "data-target-id",
          "thumbnail-target-id",
        ],
        r = [
          e,
          ...e.querySelectorAll(
            "[data-asset-id], [data-assetid], [data-item-id], [data-itemid], [data-id], [data-target-id], [thumbnail-target-id], .thumbnail-2d-container",
          ),
        ];
      for (let e of r)
        for (let r of t) {
          let t = e.getAttribute?.(r);
          if (t && /\d+/.test(t)) return parseInt(t.match(/\d+/)[0], 10);
        }
      let n = e.querySelector('a[href*="/catalog/"], a[href*="/bundles/"]');
      let a = n ? O(n.getAttribute("href") || n.pathname) : null;
      return a || get_trade_el_value_ctx(e).targetId;
    }
    function R(e) {
      if (!(e instanceof Element)) return null;
      let t = e.querySelector(
          ".item-card-name, .item-card-name-link, .item-name, .text-overflow, .text-name, h3, h4",
        ),
        r = t?.textContent?.trim();
      if (r) return r;
      let n = e.querySelector("img[alt]");
      return n?.getAttribute("alt")?.trim() || get_trade_el_value_ctx(e).name;
    }
    function parse_displayed_trade_number(text) {
      let raw = String(text || "")
        .replace(/\u00a0/g, " ")
        .trim();
      if (!raw) return NaN;
      let match = raw.match(/[+-]?\d[\d.,'\s]*/);
      if (!match) return NaN;
      let s = match[0].replace(/[\s']/g, "");
      let last_comma = s.lastIndexOf(",");
      let last_dot = s.lastIndexOf(".");
      if (last_comma >= 0 && last_dot >= 0) {
        if (last_dot > last_comma) s = s.replace(/,/g, "");
        else s = s.replace(/\./g, "").replace(",", ".");
      } else {
        let sep = last_comma >= 0 ? "," : last_dot >= 0 ? "." : "";
        if (sep) {
          let parts = s.split(sep);
          let frac = parts[parts.length - 1] || "";
          if (parts.length > 2 || frac.length === 3) s = parts.join("");
          else s = parts.join(".");
        }
      }
      let n = Number(s);
      return Number.isFinite(n) ? Math.round(n) : NaN;
    }
    function extract_displayed_rap(e) {
      if (!(e instanceof Element)) return 0;
      let t = e.cloneNode(!0);
      for (let e of t.querySelectorAll(
        ".valueSpan, .icon-rolimons, .icon-link, br, .nte-routility-usd-row, .nte-routility-usd-inline",
      ))
        e.remove();
      let r = parse_displayed_trade_number(t.textContent || "");
      if (Number.isFinite(r)) return r;
      return (
        get_trade_el_value_ctx(
          e.closest?.(".trade-request-item, .item-card-container") || e,
        ).rap || 0
      );
    }
    function D(e, t, skip_roblox_id_lookup) {
      if (!skip_roblox_id_lookup) {
        let r = n?.items?.[String(e)];
        if (r) return r;
      }
      if (!t) return null;
      q || (q = {});
      if (!q.__ready) {
        for (let [e, t] of Object.entries(n?.items || {})) {
          if (!Array.isArray(t) || "string" != typeof t[0]) continue;
          let r = M(t[0]);
          if (!r) continue;
          let is_bundle = !!(n?.bundleIds && n.bundleIds[e]);
          if (void 0 === q[r]) q[r] = { id: parseInt(e, 10), item: t };
          else if (n?.bundleIds?.[String(q[r].id)] && !is_bundle)
            q[r] = { id: parseInt(e, 10), item: t };
        }
        q.__ready = !0;
      }
      return q[M(t)]?.item || null;
    }
    function P(e, t, r) {
      if (
        typeof RolimonsItemDetails !== "undefined" &&
        RolimonsItemDetails.resolve_item_id
      ) {
        let resolved = RolimonsItemDetails.resolve_item_id(n, e, t, {
          isBundle: !!r,
        });
        if (resolved) return resolved;
      }
      let key = String(e ?? "").trim();
      if (key) {
        if (n?.bundleIds?.[key]) return key;
        if (n?.items?.[key]) return key;
      }
      let bundle_id = null;
      if (r && n?.bundleIds && n?.items && t) {
        let labels = new Set();
        let norm = M(t);
        if (norm) labels.add(norm);
        if (labels.size) {
          for (let rid of Object.keys(n.bundleIds)) {
            let row = n.items[rid];
            if (!Array.isArray(row) || typeof row[0] !== "string") continue;
            let row_name = M(row[0]);
            let row_acr = M(row[1]);
            if (labels.has(row_name) || labels.has(row_acr)) {
              bundle_id = rid;
              break;
            }
          }
        }
      }
      if (bundle_id) return bundle_id;
      if (!t) return null;
      D(e, t);
      return q?.[M(t)]?.id ?? null;
    }
    function get_rolimons_profile_url(id, options) {
      if (
        typeof RolimonsItemDetails !== "undefined" &&
        RolimonsItemDetails.profile_url
      ) {
        return RolimonsItemDetails.profile_url(id, n, options);
      }
      let key = String(id ?? "").trim();
      if (!key) return "https://www.rolimons.com/";
      let is_bundle =
        options?.isBundle === true ||
        !!(n?.bundleIds && n.bundleIds[key]);
      let segment = is_bundle ? "bundle" : "item";
      return `https://www.rolimons.com/${segment}/${encodeURIComponent(key)}`;
    }
    async function S(e, t) {
      // Scope waits to this offer. A Robux-only offer has no cards at call time:
      // don't wait (and leave no 5s observer behind), just read the Robux line.
      let r = e.querySelectorAll(".item-card-container");
      if (r.length) await i(".item-card-price", e);
      let n = 0;
      for (let item of r) {
        let e = I(item),
          t = R(item),
          r = extract_displayed_rap(item.querySelector(".item-card-price"));
        n += m(e, t, r);
      }
      let a = n,
        o_el = e.querySelector(".text-label.robux-line-value"),
        o_text = o_el?.innerText || o_el?.textContent || "",
        o = Math.round((parse_trade_summary_number(o_text) || 0) / 0.7);
      return ((n += o), t) ? [a, o] : n;
    }
    // Angular rendered slots; the React trades UI renders .trade-request-item
    // plus empty placeholder tiles that carry no item. Empty offers are valid
    // (total 0), so never waitForElm here — that used to hang for 5s.
    const OFFER_SLOT_SELECTOR =
      '[ng-repeat="slot in offer.slots"], .trade-request-item:not(.blank-item):not(.draggable-border)';
    async function k(e, t) {
      let r = e.querySelectorAll(OFFER_SLOT_SELECTOR),
        n = 0;
      for (let item of r) {
        let e = I(item),
          t = R(item),
          r = extract_displayed_rap(
            item.querySelector(".item-card-price, .item-value"),
          );
        n += m(e, t, r);
      }
      let a = n,
        o = e.querySelector('[name="robux"]'),
        l = parseInt(o?.value, 10) || 0;
      return (o?.parentElement?.classList.contains("form-has-error") && (l = 0),
      (n += l),
      t)
        ? [a, l]
        : n;
    }
    function apply_total_trade_difference(
      items_total,
      robux_total,
      use_post_tax = !1,
    ) {
      let item_value = parseInt(items_total, 10) || 0,
        robux_value = parseInt(robux_total, 10) || 0;
      return (
        item_value +
        (use_post_tax ? Math.round(0.7 * robux_value) : robux_value)
      );
    }
    function apply_trade_difference_total(
      items_total,
      robux_total,
      use_post_tax = !1,
    ) {
      return apply_total_trade_difference(
        items_total,
        robux_total,
        use_post_tax,
      );
    }
    function T(e, t) {
      function r(e, t) {
        let r = t.querySelector(".icon-link");
        r ? t.insertBefore(e, r.parentElement) : t.appendChild(e);
      }
      (e.style.height = "44px"),
        t?.inline || r(document.createElement("br"), e);
      let n = document.createElement("span");
      (n.className = "icon icon-rolimons"),
        (n.style.backgroundImage = `url(${JSON.stringify(o("assets/rolimons.png"))})`),
        (n.style.display = "inline-block"),
        (n.style.backgroundSize = "cover"),
        (n.style.width = t?.large ? "21px" : "19px"),
        (n.style.height = n.style.width),
        (n.style.marginTop = t?.inline ? "-4px" : "0px"),
        (n.style.marginRight = t?.inline ? "3px" : "6px"),
        (n.style.marginLeft = t?.inline ? "5px" : "0px"),
        (n.style.verticalAlign = t?.inline && "middle"),
        (n.style.transform = t?.large ? "translateY(4px)" : "translateY(2px)"),
        (n.style.backgroundColor = "transparent"),
        r(n, e);
      let a = document.createElement("span");
      (a.className = `valueSpan ${t?.large ? "text-robux-lg" : "text-robux"}`),
        (a.innerHTML = ""),
        r(a, e);
    }
    let username_id_cache = {},
      username_id_pending = {};
    const username_id_cache_prefix = "nte_username_lookup:",
      username_id_hit_ttl_ms = 6 * 60 * 60 * 1000,
      username_id_miss_ttl_ms = 5 * 60 * 1000,
      username_id_pending_ttl_ms = 60 * 1000;
    function get_username_id_cache(key) {
      let now = Date.now(),
        cached = username_id_cache[key];
      if (cached && cached.expires_at > now) return cached.value;
      if (cached) delete username_id_cache[key];
      try {
        cached = JSON.parse(
          sessionStorage.getItem(username_id_cache_prefix + key) || "null",
        );
        if (cached && cached.expires_at > now) {
          username_id_cache[key] = cached;
          return cached.value;
        }
        sessionStorage.removeItem(username_id_cache_prefix + key);
      } catch {}
      return undefined;
    }
    function set_username_id_cache(key, value, ttl_ms) {
      let cached = { value: value || null, expires_at: Date.now() + ttl_ms };
      username_id_cache[key] = cached;
      try {
        sessionStorage.setItem(
          username_id_cache_prefix + key,
          JSON.stringify(cached),
        );
      } catch {}
      return cached.value;
    }
    async function C(e) {
      let username = String(e || "").trim(),
        key = username.toLowerCase();
      if (!key) return null;
      let cached = get_username_id_cache(key);
      if (cached !== undefined) return cached;
      if (username_id_pending[key]) return username_id_pending[key];
      return (username_id_pending[key] = (async () => {
        try {
          let t = await fetch("https://users.roblox.com/v1/usernames/users", {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              usernames: [username],
              excludeBannedUsers: !1,
            }),
          });
          // 429/network errors are not "not found": return null without caching.
          if (!t.ok) return null;
          let id = ((await t.json()).data || [])[0]?.id || null;
          return set_username_id_cache(
            key,
            id,
            id ? username_id_hit_ttl_ms : username_id_miss_ttl_ms,
          );
        } catch {
          return null;
        } finally {
          delete username_id_pending[key];
        }
      })());
    }
    function apply_rolimons_data(data, on_ready) {
      q = void 0;
      if (has_rolimons_items(data)) {
        n = data;
        rolimons_refresh_failures = 0;
        on_ready?.();
        return true;
      }
      if (has_rolimons_items(n)) {
        on_ready?.();
        return false;
      }
      return false;
    }
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes.data) return;
        let data = changes.data.newValue;
        if (!has_rolimons_items(data)) return;
        n = data;
        q = void 0;
        rolimons_refresh_failures = 0;
        rolimons_refresh_callback?.();
      });
    } catch {}
    r(
      e.exports,
      "refreshData",
      () =>
        function e(t) {
          // A dead extension context answers undefined forever; with no data
          // loaded that kept the 2-30 s retry going for the life of the tab.
          if (!nte_extension_alive()) return;
          rolimons_refresh_callback = t;
          let r = "getData";
          void 0 !== n && (r = "getDataPeriodic");
          let rm =
            void 0 !== rt ? "getRoutilityDataPeriodic" : "getRoutilityData";
          nte_send_message(rm, function (d) {
            if (!d) return;
            let first = void 0 === rt;
            rt = d;
            // Prices that arrive after the page was drawn: draw it again with them.
            if (first && has_rolimons_items(n)) rolimons_refresh_callback?.();
          });
          nte_send_message(r, function (data) {
            if (apply_rolimons_data(data, t)) {
              setTimeout(() => e(t), 6e4);
              return;
            }
            if (!has_rolimons_items(n)) {
              rolimons_refresh_failures += 1;
              let delay = Math.min(30000, 2000 * rolimons_refresh_failures);
              setTimeout(() => e(t), delay);
              return;
            }
            setTimeout(() => e(t), 6e4);
          });
        },
    ),
      r(e.exports, "getRolimonsData", () => a),
      r(e.exports, "isRolimonsDataReady", () => () => has_rolimons_items(n)),
      r(e.exports, "getURL", () => o),
      r(e.exports, "waitForElm", () => i),
      r(e.exports, "nthIndex", () => l),
      r(e.exports, "commafy", () => d),
      r(e.exports, "getOption", () => c),
      r(e.exports, "getPageType", () => u),
      r(e.exports, "is_roblox_new_ui", () => is_roblox_new_ui),
      r(e.exports, "getValueOrRAP", () => m),
      r(e.exports, "getRolimonsValueOrRAP", () => get_rolimons_value_or_rap),
      r(e.exports, "getRAP", () => p),
      r(e.exports, "getUSD", () => get_usd),
      r(e.exports, "getRoutilityValue", () => get_routility_value),
      r(e.exports, "getRoutilityData", () => get_routility_data),
      r(e.exports, "showsBothValues", () => () => values_to_use_both),
      r(e.exports, "getExtensionTitle", () => f),
      r(e.exports, "getColorMode", () => g),
      r(e.exports, "getUserInventory", () => y),
      r(e.exports, "getAuthenticatedUserId", () => h),
      r(e.exports, "addTooltip", () => v),
      r(e.exports, "removeTooltipsFromClass", () => x),
      r(e.exports, "initTooltips", () => b),
      r(e.exports, "destroyTooltips", () => destroy_tooltips),
      r(e.exports, "checkIfAssetTypeIsOnRolimons", () => w),
      r(e.exports, "removeTwoLetterPath", () => E),
      r(e.exports, "getItemIdFromElement", () => I),
      r(e.exports, "getItemNameFromElement", () => R),
      r(e.exports, "extractDisplayedRap", () => extract_displayed_rap),
      r(e.exports, "resolveRolimonsItemId", () => P),
      r(e.exports, "getRolimonsProfileUrl", () => get_rolimons_profile_url),
      r(e.exports, "isUnsupportedBundle", () => is_unsupported_bundle),
      r(
        e.exports,
        "apply_total_trade_difference",
        () => apply_total_trade_difference,
      ),
      r(
        e.exports,
        "apply_trade_difference_total",
        () => apply_trade_difference_total,
      ),
      r(e.exports, "calculateValueTotalDetails", () => S),
      r(e.exports, "calculateValueTotalSendOrCounter", () => k),
      r(e.exports, "createValuesSpans", () => T),
      r(e.exports, "fetchIDFromName", () => C),
      s("8kQ1K");
  }),
    d("8kQ1K", function (e, t) {
      e.exports = JSON.parse(
        '["Values",{"name":"Values on Trading Window","enabledByDefault":true,"path":"values-on-trading-window"},{"name":"Values on Trade Lists","enabledByDefault":true,"path":"values-on-trade-lists"},{"name":"Partner Value on Trade Lists","enabledByDefault":true,"path":"partner-value-on-trade-lists"},{"name":"Values on Catalog Pages","enabledByDefault":true,"path":"values-on-catalog-pages"},{"name":"Values on User Pages","enabledByDefault":true,"path":"values-on-user-pages"},{"name":"Show Routility USD Values","enabledByDefault":false,"path":"show-usd-values"},"Trading",{"name":"Trade Win/Loss Stats","enabledByDefault":true,"path":"trade-win-loss-stats"},{"name":"Colorblind Mode","enabledByDefault":false,"path":"colorblind-profit-mode"},{"name":"Trade Window Search","enabledByDefault":true,"path":"trade-window-search"},{"name":"Show Quick Decline Button","enabledByDefault":true,"path":"show-quick-decline-button"},{"name":"Show Trade Lock Button","enabledByDefault":false,"path":"show-trade-lock-button"},{"name":"Analyze Trade","enabledByDefault":true,"path":"analyze-trade"},{"name":"Quick Proof","enabledByDefault":true,"path":"quick-proof"},"Trade Notifications",{"name":"Inbound Trade Notifications","enabledByDefault":false,"path":"inbound-trade-notifications"},{"name":"Declined Trade Notifications","enabledByDefault":false,"path":"declined-trade-notifications"},{"name":"Completed Trade Notifications","enabledByDefault":false,"path":"completed-trade-notifications"},"Item Flags",{"name":"Flag Rare Items","enabledByDefault":true,"path":"flag-rare-items"},{"name":"Flag Projected Items","enabledByDefault":true,"path":"flag-projected-items"},{"name":"Show Demand Score","enabledByDefault":false,"path":"show-demand-score"},"Links",{"name":"Add Item Profile Links","enabledByDefault":true,"path":"add-item-profile-links"},{"name":"Add Item Ownership Buttons","enabledByDefault":true,"path":"add-uaid-links"},{"name":"Add User Profile Links","enabledByDefault":true,"path":"add-user-profile-links"},"Other",{"name":"Show User RoliBadges","enabledByDefault":true,"path":"show-user-roli-badges"},{"name":"Post-Tax Trade Values","enabledByDefault":true,"path":"post-tax-trade-values"},{"name":"Mobile Trade Items Button","enabledByDefault":true,"path":"mobile-trade-items-button"},{"name":"Disable Win/Loss Stats RAP","enabledByDefault":false,"path":"disable-win-loss-stats-rap"}]',
      );
    }),
    d("92Pqq", function (e, t) {
      let n;
      r(e.exports, "default", () => u);
      var a = s("eFyFE");
      // Item links open Rolimons, or RoUtility when the "item_link_provider" setting says so.
      let item_link_provider = "rolimons";
      function item_profile_url(id, options) {
        return item_link_provider === "routility"
          ? `https://routility.io/catalog/${encodeURIComponent(String(id))}`
          : a.getRolimonsProfileUrl(id, options);
      }
      function item_link_label() {
        return item_link_provider === "routility" ? "RoUtility" : "Rolimons";
      }
      async function o() {
        let provider =
          String((await a.getOption("item_link_provider")) || "").toLowerCase() === "routility"
            ? "routility"
            : "rolimons";
        if (provider !== item_link_provider) {
          item_link_provider = provider;
          // Links made for the other site are rebuilt below.
          for (let old_link of document.querySelectorAll("a.nte-rolimons-thumb-link")) old_link.remove();
        }
        if (!(await a.getOption("Add Item Profile Links")))
          return void (document.querySelectorAll(".icon-link").forEach((e) => {
            e.parentElement.remove();
          }),
          document.querySelectorAll(".hasAssetLink").forEach((e) => {
            e.classList.remove("hasAssetLink");
          }));
        "itemProfile" === a.getPageType() && i(),
          -1 !==
            ["details", "sendOrCounter", "catalog", "userInventory"].indexOf(
              a.getPageType(),
            ) && c();
      }
      async function i() {
        await a.waitForElm(".item-name-container");
        let e = document
          .querySelector(".item-name-container")
          .getElementsByTagName("h1")[0];
        if (null === e.querySelector(".icon-link")) {
          e.style.overflow = "visible";
          let path = window.location.pathname,
            bundle_match = path.match(/\/bundles\/(\d+)(?:\/|$)/i),
            catalog_match = path.match(/\/catalog\/(\d+)(?:\/|$)/i),
            r = bundle_match?.[1] || catalog_match?.[1],
            is_bundle = !!bundle_match,
            t = document.getElementById("asset-resale-data-container");
          if (!r) return;
          let allow = is_bundle;
          if (!is_bundle) {
            let n = parseInt(t?.getAttribute("data-asset-type"));
            allow = a.checkIfAssetTypeIsOnRolimons(n);
          }
          if (allow) {
            let t = document.createElement("a");
            (t.href = item_profile_url(r, { isBundle: is_bundle })),
              (t.target = "_blank"),
              (t.style.display = "inline-block"),
              (t.style.width = "28px"),
              (t.style.height = "28px"),
              (t.style.transform = "translateY(4px)"),
              a.addTooltip(t, "Open item data page");
            let n = document.createElement("span"),
              o =
                "dark" === a.getColorMode()
                  ? "rolimonsLink.svg"
                  : "rolimonsLinkDark.svg";
            (n.style.backgroundImage = `url(${JSON.stringify(a.getURL(`assets/${o}`))})`),
              (n.className = "icon icon-link"),
              (n.style.display = "inline-block"),
              (n.style.backgroundSize = "cover"),
              (n.style.width = "30px"),
              (n.style.height = "30px"),
              (n.style.cursor = "pointer"),
              (n.style.transition = "filter 0.2s"),
              (n.style.backgroundColor = "transparent"),
              (n.style.marginLeft = "4px"),
              (n.onmouseover = () => {
                n.style.filter = "brightness(50%)";
              }),
              (n.onmouseout = () => {
                n.style.filter = "";
              }),
              t.appendChild(n),
              e.appendChild(t),
              a.initTooltips();
          }
        }
      }
      // item-type lookup: idle -> in-flight (d, released in finally) -> idle; a 403 CSRF retries once, a failed call waits 30 s and keeps ids pending
      let l = {},
        d = !1,
        lookup_retry_at = 0;
      function is_roblox_bundle_card(e) {
        return !!(
          e &&
          (e.querySelector('a[href*="/bundles/"]') ||
            e.querySelector('[thumbnail-type="BundleThumbnail"]'))
        );
      }
      function f(e) {
        if (!e) return null;
        if (e.classList?.contains("trade-request-item")) return e;
        // Keep overlays outside nested React <a.item-card-link> so clicks work.
        if (e.classList?.contains("item-card-container")) {
          let host = e.querySelector(":scope > .nte-thumb-overlay-host");
          if (!host) {
            host = document.createElement("div");
            host.className = "nte-thumb-overlay-host";
            host.setAttribute("data-nte-overlay-host", "1");
            e.insertBefore(host, e.firstChild);
          }
          sync_trade_card_overlay_host(e, host);
          return host;
        }
        return (
          e.querySelector(".item-card-thumb-container") ||
          e.querySelector(".item-card-thumb-container-inner") ||
          e.querySelector(".item-card-link") ||
          e.querySelector("thumbnail-2d") ||
          e.querySelector(".thumbnail-2d-container") ||
          e.querySelector(".item-card-thumb")
        );
      }
      function y(e) {
        if (!e?.querySelectorAll) return false;
        for (let t of e.querySelectorAll('a[href*="rolimons.com/"]')) {
          if (
            t.classList?.contains("nte-rolimons-thumb-link") ||
            t.classList?.contains("nte-uaid-thumb-link")
          )
            continue;
          return true;
        }
        return false;
      }
      function remove_our_rolimons_links(e, t = null) {
        if (!e?.querySelectorAll) return;
        for (let r of e.querySelectorAll("a.nte-rolimons-thumb-link"))
          r !== t && r.remove();
      }
      function p(e, t) {
        let r = e.querySelector(".icon-link");
        if (!r) return;
        let host_card =
          t?.closest(".item-card-container, .trade-request-item") || t;
        if (y(host_card)) {
          e.remove();
          return;
        }
        e.removeAttribute("data-nte-inline-link"),
          remove_our_rolimons_links(host_card, e);
        if ("static" === getComputedStyle(t).position)
          t.style.position = "relative";
        let n =
          "dark" === a.getColorMode()
            ? "rolimonsLink.svg"
            : "rolimonsLinkDark.svg";
        (r.style.backgroundImage = `url(${JSON.stringify(a.getURL(`assets/${n}`))})`),
          (r.className = "icon icon-link"),
          (r.style.display = "block"),
          (r.style.backgroundSize = "cover"),
          (r.style.width = "18px"),
          (r.style.height = "18px"),
          (r.style.cursor = "pointer"),
          (r.style.backgroundColor = "transparent"),
          (r.style.pointerEvents = "none"),
          (r.style.verticalAlign = ""),
          (r.style.transition = "filter 0.2s ease"),
          (e.style.position = "absolute"),
          (e.style.inset = "auto"),
          (e.style.top = "auto"),
          (e.style.left = "auto"),
          (e.style.bottom = "6px"),
          (e.style.right = "6px"),
          (e.style.zIndex = "5"),
          (e.style.display = "flex"),
          (e.style.alignItems = "center"),
          (e.style.justifyContent = "center"),
          (e.style.width = "24px"),
          (e.style.height = "24px"),
          (e.style.textDecoration = "none"),
          (e.style.background = "transparent"),
          (e.style.border = "none"),
          (e.style.boxShadow = "none"),
          (e.style.float = ""),
          (e.style.paddingLeft = ""),
          (e.style.marginTop = ""),
          (e.style.transform = ""),
          (e.style.transition = "transform 0.2s cubic-bezier(0.4, 0, 0.2, 1)"),
          e.addEventListener("mouseenter", () => {
            (e.style.transform = "scale(1.12)"),
              (r.style.filter = "brightness(1.22)");
          }),
          e.addEventListener("mouseleave", () => {
            (e.style.transform = "scale(1)"), (r.style.filter = "");
          }),
          e.addEventListener(
            "pointerdown",
            (ev) => ev.stopPropagation(),
            true,
          ),
          e.addEventListener("click", (ev) => ev.stopPropagation(), true),
          e.addEventListener("mousedown", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
          }),
          t.appendChild(e);
      }
      function h() {
        for (let e of document.querySelectorAll(
          ".item-card-container, .trade-request-item",
        )) {
          if (e.closest(".trade-request-window-offer")) continue;
          let t = e.querySelector("a.nte-rolimons-thumb-link");
          if (!t?.isConnected) continue;
          if (y(e)) {
            t.remove();
            continue;
          }
          let r = f(e);
          if (!r || t.parentElement === r) continue;
          let n = t.cloneNode(!0);
          t.remove(), n.removeAttribute("style");
          let o = n.querySelector(".icon-link");
          o && o.removeAttribute("style"), p(n, r);
        }
      }
      async function c(csrf_left = 1) {
        for (let text_div of document.querySelectorAll(
          ".item-card-price, .item-value",
        )) {
          let card = text_div.closest(
            ".item-card-container, .trade-request-item",
          );
          // Remount if hasAssetLink was left behind after the link was removed.
          if (card?.querySelector?.("a.nte-rolimons-thumb-link")) {
            add_class_if_missing(text_div, "hasAssetLink");
            continue;
          }
          remove_class_if_present(text_div, "hasAssetLink");
          for (let old_link of text_div.querySelectorAll(
            "a.nte-rolimons-thumb-link",
          ))
            old_link.remove();
          let item_id_raw = a.getItemIdFromElement(card),
            item_name = a.getItemNameFromElement(card),
            card_bundle = is_roblox_bundle_card(card),
            is_trade_offer_item = !!card?.closest(
              ".trade-request-window-offer",
            );
          remove_our_rolimons_links(card);
          if (a.isUnsupportedBundle(item_id_raw, item_name)) continue;
          let n = a.resolveRolimonsItemId(item_id_raw, item_name, card_bundle);
          if (!n) continue;
          let roli_row = a.getRolimonsData()?.items?.[n],
            o = l[n],
            is_bundle_item = !!a.getRolimonsData()?.bundleIds?.[String(n)];
          if ("failed" === o && !roli_row) continue;
          let asset_type_ok =
            is_bundle_item || (o && a.checkIfAssetTypeIsOnRolimons(o));
          if (!(asset_type_ok || roli_row)) {
            void 0 === o && (l[n] = !1);
            continue;
          }
          if (y(card)) continue;
          let link_el = document.createElement("a");
          (link_el.href = item_profile_url(n, {
            isBundle: card_bundle || is_bundle_item,
          })),
            (link_el.target = "_blank"),
            (link_el.rel = "noopener noreferrer"),
            (link_el.className = "nte-rolimons-thumb-link"),
            link_el.setAttribute("aria-label", item_link_label());
          let icon_span = document.createElement("span"),
            svg_asset =
              "dark" === a.getColorMode()
                ? "rolimonsLink.svg"
                : "rolimonsLinkDark.svg";
          (icon_span.style.backgroundImage = `url(${JSON.stringify(a.getURL(`assets/${svg_asset}`))})`),
            (icon_span.className = "icon icon-link"),
            (icon_span.style.display = "block"),
            (icon_span.style.backgroundSize = "cover"),
            (icon_span.style.width = "18px"),
            (icon_span.style.height = "18px"),
            (icon_span.style.cursor = "pointer"),
            (icon_span.style.backgroundColor = "transparent"),
            (icon_span.style.pointerEvents = "none");
          link_el.appendChild(icon_span);
          let thumb_wrap = f(card);
          let name_el = is_trade_offer_item
            ? card?.querySelector(".item-name, .text-lead.item-name")
            : null;
          let name_anchor =
            name_el?.querySelector("a[href*='/catalog/'], a[href*='/bundles/']") ||
            name_el?.querySelector("a") ||
            name_el?.querySelector("span") ||
            name_el;
          if (name_el && name_anchor) {
            link_el.dataset.nteInlineLink = "1";
            link_el.dataset.nteNameLink = "1";
            (link_el.style.display = "inline-flex"),
              (link_el.style.alignItems = "center"),
              (link_el.style.justifyContent = "center"),
              (link_el.style.flex = "0 0 16px"),
              (link_el.style.width = "16px"),
              (link_el.style.height = "16px"),
              (link_el.style.verticalAlign = "middle"),
              (link_el.style.marginLeft = "0"),
              (link_el.style.paddingLeft = "0"),
              (link_el.style.transform = "none"),
              (link_el.style.transition =
                "transform 0.2s cubic-bezier(0.4, 0, 0.2, 1)"),
              (icon_span.className = "nte-offer-name-link-icon"),
              (icon_span.style.display = "block"),
              (icon_span.style.backgroundPosition = "center"),
              (icon_span.style.backgroundRepeat = "no-repeat"),
              (icon_span.style.backgroundSize = "16px 16px"),
              (icon_span.style.width = "16px"),
              (icon_span.style.height = "16px"),
              (icon_span.style.pointerEvents = "auto"),
              (icon_span.style.transition = "filter 0.2s ease"),
              link_el.addEventListener("mouseenter", () => {
                link_el.style.transform = "scale(1.1)";
                icon_span.style.filter = "brightness(1.18)";
              }),
              link_el.addEventListener("mouseleave", () => {
                link_el.style.transform = "none";
                icon_span.style.filter = "";
              }),
              name_anchor.insertAdjacentElement("afterend", link_el);
          } else if (thumb_wrap && !is_trade_offer_item) {
            p(link_el, thumb_wrap);
          } else if (text_div) {
            link_el.dataset.nteInlineLink = "1";
            (link_el.style.display = "inline-block"),
              (link_el.style.paddingLeft = "2px"),
              (link_el.style.transform = "translateY(-2px)"),
              (link_el.style.transition =
                "transform 0.2s cubic-bezier(0.4, 0, 0.2, 1)"),
              (icon_span.style.display = "inline-block"),
              (icon_span.style.verticalAlign = "bottom"),
              (icon_span.style.width = "18px"),
              (icon_span.style.height = "18px"),
              (icon_span.style.pointerEvents = "auto"),
              (icon_span.style.transition = "filter 0.2s ease"),
              link_el.addEventListener("mouseenter", () => {
                link_el.style.transform = "translateY(-2px) scale(1.1)";
                icon_span.style.filter = "brightness(1.18)";
              }),
              link_el.addEventListener("mouseleave", () => {
                link_el.style.transform = "translateY(-2px)";
                icon_span.style.filter = "";
              }),
              text_div.appendChild(link_el),
              (text_div.style.overflow = "visible"),
              text_div.querySelector('[ng-bind="item.priceStatus"]') &&
                (text_div.parentElement.querySelector(".creator-name")
                  ? ((link_el.style.float = "left"),
                    (link_el.style.marginTop = "-7px"))
                  : ((link_el.style.position = "absolute"),
                    (link_el.style.bottom = "18px"),
                    (link_el.style.right = "50px")));
          }
          text_div.classList.add("hasAssetLink");
        }
        for (let card of document.querySelectorAll(
          ".trade-request-item, .item-card-container",
        )) {
          if (card.querySelector(".nte-rolimons-thumb-link")) continue;
          if (card.querySelector(".item-card-price, .item-value")) continue;
          if (card.closest(".trade-request-window-offer")) continue;
          let item_id_raw = a.getItemIdFromElement(card),
            item_name = a.getItemNameFromElement(card),
            card_bundle = is_roblox_bundle_card(card);
          remove_our_rolimons_links(card);
          if (a.isUnsupportedBundle(item_id_raw, item_name)) continue;
          let n = a.resolveRolimonsItemId(item_id_raw, item_name, card_bundle);
          if (!n) continue;
          let roli_row = a.getRolimonsData()?.items?.[n],
            o = l[n],
            is_bundle_item = !!a.getRolimonsData()?.bundleIds?.[String(n)];
          if ("failed" === o && !roli_row) continue;
          let asset_type_ok =
            is_bundle_item || (o && a.checkIfAssetTypeIsOnRolimons(o));
          if (!(asset_type_ok || roli_row)) {
            void 0 === o && (l[n] = !1);
            continue;
          }
          if (y(card)) continue;
          let thumb_wrap = f(card);
          if (!thumb_wrap) continue;
          let link_el = document.createElement("a");
          (link_el.href = item_profile_url(n, {
            isBundle: card_bundle || is_bundle_item,
          })),
            (link_el.target = "_blank"),
            (link_el.rel = "noopener noreferrer"),
            (link_el.className = "nte-rolimons-thumb-link"),
            link_el.setAttribute("aria-label", item_link_label());
          let icon_span = document.createElement("span"),
            svg_asset =
              "dark" === a.getColorMode()
                ? "rolimonsLink.svg"
                : "rolimonsLinkDark.svg";
          (icon_span.style.backgroundImage = `url(${JSON.stringify(a.getURL(`assets/${svg_asset}`))})`),
            (icon_span.className = "icon icon-link"),
            (icon_span.style.display = "block"),
            (icon_span.style.backgroundSize = "cover"),
            (icon_span.style.width = "18px"),
            (icon_span.style.height = "18px"),
            (icon_span.style.cursor = "pointer"),
            (icon_span.style.backgroundColor = "transparent"),
            (icon_span.style.pointerEvents = "none");
          link_el.appendChild(icon_span);
          p(link_el, thumb_wrap);
        }
        h(),
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              h();
            });
          });
        if (
          (a.initTooltips(),
          -1 !== Object.values(l).indexOf(!1) &&
            !d &&
            Date.now() >= lookup_retry_at)
        ) {
          d = !0;
          let e = Object.keys(l)
              .filter((e) => !1 === l[e])
              .map((e) => parseInt(e)),
            t = { items: [] };
          e.forEach((e) => {
            if (t.items.length >= 100) return;
            let item_data = a.getRolimonsData();
            let is_bundle = !!item_data?.bundleIds?.[String(e)];
            t.items.push({ itemType: is_bundle ? 2 : 1, id: e });
          });
          // Reset the busy flag even if the request throws. rerun: null = done,
          // 0 = CSRF retry (no more after it), 1 = next 100-id batch.
          let rerun = null;
          try {
            void 0 === n &&
              (n = document
                .querySelector('meta[name="csrf-token"]')
                .getAttribute("data-token"));
            let r = await fetch(
              "https://catalog.roblox.com/v1/catalog/items/details",
              {
                method: "POST",
                headers: { "X-CSRF-TOKEN": n },
                body: JSON.stringify(t),
                credentials: "include",
              },
            );
            if (403 === r.status && 0 === (await r.json()).code) {
              n = r.headers.get("X-CSRF-TOKEN");
              csrf_left > 0
                ? (rerun = 0)
                : (lookup_retry_at = Date.now() + 30000);
            } else {
              if (200 === r.status) {
                (await r.json()).data.forEach((e) => {
                  l[e.id] = e?.assetType || "failed";
                });
                // Ids missing from a 200 response would otherwise be retried every pass.
                t.items.forEach(({ id }) => {
                  !1 === l[id] && (l[id] = "failed");
                });
              } else {
                // 429/5xx is not "no asset type": keep ids pending and retry
                // after a pause instead of hiding their links for good.
                lookup_retry_at = Date.now() + 30000;
              }
              await o();
              if (e.length > 100) rerun = 1;
            }
          } catch {
            lookup_retry_at = Date.now() + 30000;
          } finally {
            d = !1;
          }
          if (null !== rerun) return c(rerun);
        }
      }
      var u = o;
    }),
    d("98F8t", function (e, t) {
      r(e.exports, "default", () => l);
      var n = s("eFyFE");
      async function a() {
        await n.waitForElm(".profile-header-title-container");
        let e = document.querySelector(".profile-header-title-container"),
          t = parseInt(
            document
              .querySelector("[data-profileuserid]")
              .getAttribute("data-profileuserid"),
          ),
          r = document.createElement("a");
        (r.href = `https://www.rolimons.com/player/${t}`),
          (r.target = "_blank"),
          (r.style.display = "inline-block"),
          (r.style.order = 1);
        let a = document.createElement("span"),
          o =
            "dark" === n.getColorMode()
              ? "rolimonsLink.svg"
              : "rolimonsLinkDark.svg";
        (a.style.backgroundImage = `url(${JSON.stringify(n.getURL(`assets/${o}`))})`),
          (a.className = "icon icon-link user-profile-link"),
          (a.style.display = "inline-block"),
          (a.style.backgroundSize = "cover"),
          screen.width > 767
            ? ((a.style.width = "32px"), (a.style.height = "32px"))
            : ((a.style.width = "20px"), (a.style.height = "20px")),
          (a.style.cursor = "pointer"),
          (a.style.transition = "filter 0.2s"),
          (a.style.backgroundColor = "transparent"),
          (a.onmouseover = () => {
            a.style.filter = "brightness(50%)";
          }),
          (a.onmouseout = () => {
            a.style.filter = "";
          }),
          r.appendChild(a),
          i(),
          e.appendChild(r);
      }
      function find_trade_header_paired_name() {
        return (
          document.querySelector(
            ".trade-request-window .trades-header-nowrap .paired-name",
          ) ||
          document.querySelector(".trade-request-window h1 .paired-name") ||
          document.querySelector(".trade-request-window .paired-name") ||
          [...document.getElementsByClassName("trades-header-nowrap")]
            .at(-1)
            ?.querySelector(".paired-name") ||
          null
        );
      }
      function partner_id_from_href(href) {
        return parseInt((String(href || "").match(/\/users\/(\d+)/) || [])[1], 10) || null;
      }
      function ensure_header_roli_style() {
        if (document.getElementById("nte-header-roli-style")) return;
        let s = document.createElement("style");
        s.id = "nte-header-roli-style";
        s.textContent = `
.nte-header-with-roli{display:flex!important;align-items:center!important;min-width:0!important;max-width:100%!important;flex-wrap:nowrap!important}
.nte-header-with-roli>.paired-name{min-width:0!important;flex:0 1 auto!important;max-width:calc(100% - 32px)!important;width:auto!important;overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important}
.nte-header-with-roli>.nte-profile-rolimons-link{flex:0 0 28px!important;width:28px!important;height:28px!important;margin-left:4px!important;padding:0!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;transform:none!important;position:relative!important}
.nte-header-with-roli>.nte-profile-rolimons-link .user-profile-link{position:static!important;width:28px!important;height:28px!important}
`;
        (document.head || document.documentElement).appendChild(s);
      }
      async function o() {
        let t = find_trade_header_paired_name();
        if (!t) {
          await n.waitForElm(
            ".trade-request-window .paired-name, .trades-header-nowrap .paired-name",
          );
          t = find_trade_header_paired_name();
        }
        if (!t) return;
        let container = t.parentElement || t;
        let e =
            parseInt(
              (window.location.pathname.match(/\/users\/(\d+)\/trade/) ||
                [])[1],
              10,
            ) ||
            partner_id_from_href(t.getAttribute("href") || t.href) ||
            partner_id_from_href(
              t.closest("a[href*='/users/']")?.getAttribute("href"),
            ) ||
            null,
          existing =
            container.querySelector(":scope > .nte-profile-rolimons-link") ||
            container.querySelector(".user-profile-link")?.parentElement,
          username = "";
        if (!e) {
          username =
            t.querySelector(".connector + .element")?.textContent?.trim() ||
            t.querySelector(".paired-name")?.children?.[2]?.innerText?.trim() ||
            t.children?.[2]?.innerText?.trim() ||
            "";
          if (!username) return;
          e = await n.fetchIDFromName(username);
        }
        if (!e) return;
        let href = `https://www.rolimons.com/player/${e}`;
        if (existing?.href === href || existing?.getAttribute("href") === href) {
          ensure_header_roli_style();
          // Runs every N pass; classList.add of a present class still queues a record.
          add_class_if_missing(container, "nte-header-with-roli");
          return;
        }
        ensure_header_roli_style();
        container.classList.add("nte-header-with-roli");
        let a = document.createElement("a");
        username && a.setAttribute("data-nte-profile-name", username),
          (a.className = "nte-profile-rolimons-link"),
          (a.href = href),
          (a.target = "_blank"),
          a.setAttribute("aria-label", "Open Rolimons profile"),
          (a.style.display = "inline-flex"),
          (a.style.width = "28px"),
          (a.style.height = "28px");
        let o = document.createElement("span"),
          l =
            "dark" === n.getColorMode()
              ? "rolimonsLink.svg"
              : "rolimonsLinkDark.svg";
        (o.style.backgroundImage = `url(${JSON.stringify(n.getURL(`assets/${l}`))})`),
          (o.className = "icon icon-link user-profile-link"),
          (o.style.display = "inline-block"),
          (o.style.backgroundSize = "cover"),
          (o.style.width = "28px"),
          (o.style.height = "28px"),
          (o.style.cursor = "pointer"),
          (o.style.transition = "filter 0.2s"),
          (o.style.backgroundColor = "transparent"),
          (o.onmouseover = () => {
            o.style.filter = "brightness(50%)";
          }),
          (o.onmouseout = () => {
            o.style.filter = "";
          }),
          a.appendChild(o),
          i(),
          t.insertAdjacentElement("afterend", a);
      }
      function i() {
        document
          .querySelector(
            ".trade-request-window .nte-profile-rolimons-link, .trades-header-nowrap .nte-profile-rolimons-link",
          )
          ?.remove();
      }
      var l = async function () {
        if (!(await n.getOption("Add User Profile Links"))) return i();
        let pt = n.getPageType();
        if (
          "details" === pt ||
          "sendOrCounter" === pt ||
          document.querySelector(".trade-request-window") ||
          /\/trades\/\d+\/counter/i.test(location.pathname)
        )
          o();
        "userProfile" === pt && a();
      };
    }),
    d("fgypU", function (e, t) {
      r(e.exports, "default", () => c);
      var n = s("eFyFE");
      async function a() {
        let e = await n.getOption("Flag Rare Items"),
          t = await n.getOption("Flag Projected Items"),
          show_demand = await n.getOption("Show Demand Score");
        function s(e, t) {
          if (!e?.classList) return;
          let r = null;
          if ("string" === typeof t) r = t;
          else if (t?.children?.length) r = t?.dataset?.nteSide || null;
          e.classList.toggle("nte-has-flag", !!r),
            e.classList.toggle("nte-flag-side-left", "left" === r),
            e.classList.toggle("nte-flag-side-right", "right" === r);
        }
        function m(e) {
          let t = e?.querySelector?.(".item-card-link") || e;
          if (!t) return null;
          let r = t.getBoundingClientRect(),
            a = [
              e?.querySelector?.(".ropro-projected-badge"),
              e?.querySelector?.(".ropro-icon"),
              ...Array.from(
                e?.querySelectorAll?.(".flagBox:not([data-nte-side])") || [],
              ),
            ];
          for (let e of a) {
            if (!(e instanceof Element) || e.classList?.contains("ng-hide"))
              continue;
            let t = getComputedStyle(e);
            if (
              "none" === t.display ||
              "hidden" === t.visibility ||
              Number(t.opacity || "1") < 0.05
            )
              continue;
            let a = e.getBoundingClientRect();
            if (a.width < 8 || a.height < 8) continue;
            return a.left + a.width / 2 <= r.left + r.width / 2
              ? "left"
              : "right";
          }
          return null;
        }
        function r(r) {
          let a = n.getItemIdFromElement(r),
            o = n.getItemNameFromElement(r),
            is_bundle_card = !!(
              r.querySelector('a[href*="/bundles/"]') ||
              r.querySelector('[thumbnail-type="BundleThumbnail"]')
            ),
            l = n.resolveRolimonsItemId(a, o, is_bundle_card);
          // Offer/request slots (.trade-request-item) have no .item-card-link,
          // so the flag box mounts on the slot itself.
          let f = r.querySelector(".item-card-link") || r,
            u = m(r);
          if (u) {
            let old_box = f?.querySelector(".flagBox[data-nte-side]");
            old_box && (n.destroyTooltips(old_box), old_box.remove());
            f && s(f, u);
            return;
          }
          if (void 0 === r.getElementsByClassName("flagBox")[0]) {
            let e = r.querySelector(".item-card-link") || r;
            (e.style.position = "relative"), i(e);
          }
          let c = r.getElementsByClassName("flagBox")[0];
          f = c.parentElement;
          let g = null != l ? n.getRolimonsData().items[l] : null,
            want_rare = !!(
              e &&
              g &&
              (typeof RolimonsItemDetails !== "undefined"
                ? RolimonsItemDetails.is_item_rare(g)
                : 1 === g[9])
            ),
            want_projected = !!(t && g && 1 === g[7]),
            // Rolimons demand runs 0 (terrible) to 4 (amazing); shown as 1-5, nothing when unrated.
            want_demand = show_demand && g && Number(g[5]) >= 0 ? Math.min(5, Number(g[5]) + 1) : 0,
            has_demand = Number(c.querySelector(".demand-flag")?.dataset.score) || 0,
            has_rare = !!c.querySelector(".rare-flag"),
            has_projected = !!c.querySelector(".projected-flag"),
            projected_el = c.querySelector(".projected-flag"),
            tip_ok =
              !want_projected ||
              !!projected_el?.classList?.contains("nte-flag-tip");
          // Skip remount when already correct — Bootstrap tooltips used to
          // inject .tooltip nodes on hover, which retriggered refresh and
          // rebuild (icon flicker loop).
          if (
            has_rare === want_rare &&
            has_projected === want_projected &&
            has_demand === want_demand &&
            tip_ok
          ) {
            s(f, c);
            return;
          }
          n.destroyTooltips(c);
          c.replaceChildren();
          if (want_rare) d(c, "rare");
          if (want_projected) d(c, "projected");
          if (want_demand) add_demand_flag(c, want_demand);
          for (let hlist of document.getElementsByClassName("hlist"))
            (hlist.style.getPropertyValue("overflow") === "visible" &&
              hlist.style.getPropertyPriority("overflow") === "important") ||
              hlist.style.setProperty("overflow", "visible", "important");
          s(f, c);
        }
        if ("details" === n.getPageType()) {
          let e = await n.waitForElm(".trades-list-detail");
          if (e)
            for (let offer of (await n.waitForElm(".trade-list-detail-offer"),
            e.getElementsByClassName("trade-list-detail-offer")))
              for (let item of (await n.waitForElm(".item-card-container"),
              offer.querySelectorAll(".item-card-container")))
                r(item);
        }
        if ("sendOrCounter" === n.getPageType()) {
          await n.waitForElm(".inventory-panel-holder");
          // Scan every inventory panel: the other trader's grid needs flags
          // too, not just your own. Late-loading cards are picked up by the
          // next refresh pass.
          for (let panel of document.querySelectorAll(
            ".inventory-panel-holder",
          ))
            for (let inventory of panel.querySelectorAll(".hlist"))
              for (let item of inventory.querySelectorAll(
                ".item-card-container",
              ))
                r(item);
          // Flags must also land on the offer/request summary slots while
          // sending a trade, not just on the inventory grid.
          for (let item of document.querySelectorAll(
            ".trade-request-window .trade-request-item",
          )) {
            let filled =
              !item.classList.contains("blank-item") &&
              !item.classList.contains("draggable-border") &&
              !!item.querySelector("img");
            if (filled) {
              r(item);
              continue;
            }
            item.querySelector(".flagBox")?.remove();
            item.classList.remove(
              "nte-has-flag",
              "nte-flag-side-left",
              "nte-flag-side-right",
            );
          }
        }
        if ("catalog" === n.getPageType())
          for (let item of (await n.waitForElm(".item-card-container"),
          await n.waitForElm(".item-card-price"),
          document.querySelectorAll(".item-card-container")))
            r(item);
        n.initTooltips();
      }
      let o = {
        rare: n.getURL("assets/rare.png"),
        projected: n.getURL("assets/projected.png"),
      };
      function ensure_projected_flag_tip_styles() {
        if (document.getElementById("nte-projected-flag-tip-style")) return;
        let style = document.createElement("style");
        style.id = "nte-projected-flag-tip-style";
        style.textContent = `
          .projected-flag.nte-flag-tip{position:relative;pointer-events:auto;cursor:help}
          .projected-flag.nte-flag-tip .nte-flag-tip-text{
            position:absolute;bottom:calc(100% + 4px);left:50%;transform:translateX(-50%);
            width:max-content;max-width:180px;padding:5px 7px;border-radius:6px;
            font-size:11px;font-weight:600;line-height:1.3;text-align:center;
            color:#f3f4f6;background:#1f2937;border:1px solid rgba(255,255,255,.14);
            box-shadow:0 6px 18px rgba(0,0,0,.35);display:none;
            pointer-events:none;z-index:50;white-space:nowrap
          }
          .projected-flag.nte-flag-tip:hover .nte-flag-tip-text{display:block}
        `;
        document.head.appendChild(style);
      }
      async function i(e) {
        var t = document.createElement("div");
        // STRICT corners: sales top-left, projected/rare flags top-right.
        let r = "right";
        (t.style.display = "flex"),
          (t.style.alignItems = "center"),
          (t.style.gap = "2px"),
          (t.style.position = "absolute"),
          (t.style.pointerEvents = "none"),
          (t.style.top = "2px"),
          (t.style.left = "auto"),
          (t.style.right = "2px"),
          (t.style.zIndex = "8"),
          (t.dataset.nteSide = r),
          (t.className = "flagBox"),
          e.appendChild(t);
      }
      const demand_names = ["", "Terrible", "Low", "Normal", "High", "Amazing"];
      const demand_colors = ["", "#f87171", "#fb923c", "#e5e7eb", "#4ade80", "#22d3ee"];
      function add_demand_flag(box, score) {
        let chip = document.createElement("div");
        chip.className = "demand-flag";
        chip.dataset.score = String(score);
        chip.textContent = `${score}/5`;
        chip.title = `Demand: ${demand_names[score]} (${score} of 5)`;
        chip.style.cssText = `padding:1px 5px;border-radius:999px;font-size:11px;font-weight:700;line-height:16px;background:rgba(17,24,39,.82);color:${demand_colors[score]};pointer-events:auto;cursor:help`;
        box.appendChild(chip);
      }
      function d(e, t) {
        let r = document.createElement("div");
        (r.style.display = "inline-flex"),
          (r.style.alignItems = "center"),
          (r.className = `${t}-flag`);
        let a = document.createElement("img");
        (a.src = o[t]),
          (a.style.height = "27px"),
          (a.style.width = "27px"),
          (a.style.display = "block"),
          (a.style.padding = "0px"),
          r.appendChild(a);
        if ("projected" === t) {
          // CSS tip only — Bootstrap tooltips mutate DOM and flicker the icon.
          ensure_projected_flag_tip_styles();
          r.classList.add("nte-flag-tip");
          r.style.pointerEvents = "auto";
          r.style.cursor = "help";
          let tip = document.createElement("span");
          tip.className = "nte-flag-tip-text";
          tip.textContent = "This item is projected.";
          tip.setAttribute("role", "tooltip");
          r.appendChild(tip);
        }
        e.appendChild(r);
      }
      var c = a;
    });
  var c = s("eFyFE"),
    u = s("92Pqq");
  function clear_uaid_link_targets() {
    // Legacy overlay button — never remount; strip leftovers.
    for (let e of document.querySelectorAll(".nte-uaid-thumb-link")) e.remove();
    for (let e of document.querySelectorAll('[data-nte-uaid-link="1"]')) {
      c.destroyTooltips(e);
      e.style.removeProperty("cursor");
      e.removeAttribute("data-nte-uaid-link");
      e.removeAttribute("data-nte-uaid-instance-id");
      e.removeAttribute("data-nte-ownership-bound");
      e.removeAttribute("aria-label");
      e.removeAttribute("role");
      if ("0" === e.getAttribute("tabindex")) e.removeAttribute("tabindex");
      e.removeAttribute("data-toggle");
      e.removeAttribute("data-original-title");
      e.removeAttribute("title");
    }
  }
  const ownership_link_provider_key = "ownership_link_provider";
  let ownership_link_provider_cache = "rolimons";
  function normalize_ownership_link_provider(value) {
    return String(value || "").toLowerCase() === "routility"
      ? "routility"
      : "rolimons";
  }
  function ownership_link_url(instance_id) {
    let raw = String(instance_id || "").trim();
    if (!raw) return "";
    let kind = /^\d+$/.test(raw) ? "uaid" : "ciiid";
    let path = `${kind}/${encodeURIComponent(raw)}`;
    return ownership_link_provider_cache === "routility"
      ? `https://routility.io/${path}`
      : `https://www.rolimons.com/${path}`;
  }
  function ownership_link_label() {
    return "Open this copy's ownership page";
  }
  async function refresh_ownership_link_provider() {
    ownership_link_provider_cache = normalize_ownership_link_provider(
      await c.getOption(ownership_link_provider_key),
    );
    return ownership_link_provider_cache;
  }
  function parse_positive_uaid(value) {
    let n = parseInt(value ?? 0, 10);
    return Number.isFinite(n) && n > 0 ? String(n) : "";
  }
  function resolve_ownership_id_from_selected_trade(card) {
    if (!(card instanceof Element)) return null;
    let selected = document.querySelector(".trade-row-list .trade-row.selected");
    let trade_id =
      (typeof get_selected_trade_id_sync === "function" &&
        get_selected_trade_id_sync(selected)) ||
      "";
    let trade =
      (trade_id &&
        (typeof get_trade_row_raw_cache_entry === "function"
          ? get_trade_row_raw_cache_entry(trade_id)
          : null)) ||
      (trade_id && row_trade_raw_cache?.[String(trade_id)]) ||
      null;
    if (!trade || "object" != typeof trade) return null;
    let card_key = (el) => ({
      name: (
        el.querySelector(".item-card-name, .item-card-name-link, .item-name, .text-overflow")
          ?.textContent || ""
      )
        .trim()
        .toLowerCase(),
      asset:
        el
          .querySelector("thumbnail-2d, .thumbnail-2d-container")
          ?.getAttribute("thumbnail-target-id") ||
        el.querySelector('a[href*="/catalog/"], a[href*="/bundles/"]')?.href?.match(
          /\/(?:catalog|bundles)\/(\d+)/,
        )?.[1] ||
        "",
    });
    let { name: want_name, asset: want_asset } = card_key(card);
    // Two copies of one item look identical, so the Nth such card takes the Nth matching item.
    let same_cards = [
      ...(card.closest(".trades-list-detail, .trade-list-detail-offer, main") || document)
        .querySelectorAll(card.matches(".item-card-container") ? ".item-card-container" : card.tagName),
    ].filter((el) => {
      let key = card_key(el);
      return (want_asset && key.asset === want_asset) || (want_name && key.name === want_name);
    });
    let ordinal = Math.max(0, same_cards.indexOf(card));
    let matches = [];
    let items = [];
    if (Array.isArray(trade.offers)) {
      for (let offer of trade.offers) {
        if (Array.isArray(offer?.userAssets)) items.push(...offer.userAssets);
        if (Array.isArray(offer?.items)) items.push(...offer.items);
      }
    }
    for (let side of [trade.participantAOffer, trade.participantBOffer]) {
      if (Array.isArray(side?.items)) items.push(...side.items);
      if (Array.isArray(side?.userAssets)) items.push(...side.userAssets);
    }
    for (let item of items) {
      let ciiid =
        item?.collectibleItemInstanceId ||
        item?.collectibleItemInstance?.collectibleItemInstanceId ||
        "";
      let uaid = parse_positive_uaid(
        item?.userAssetId || item?.userAsset?.userAssetId || item?.id,
      );
      let asset = String(
        item?.assetId ||
          item?.itemTarget?.targetId ||
          item?.targetId ||
          item?.id ||
          "",
      );
      let name = String(item?.name || item?.itemName || "")
        .trim()
        .toLowerCase();
      let hit =
        (want_asset && asset && want_asset === asset) ||
        (want_name && name && want_name === name);
      if (hit && (uaid || ciiid)) matches.push(uaid || ciiid);
    }
    return matches[ordinal] || matches[0] || null;
  }
  function read_card_react_trade_item(card) {
    if (!(card instanceof Element)) return null;
    if (card.__nte_react_item?.collectibleItemInstanceId)
      return card.__nte_react_item;
    try {
      let key = Object.keys(card).find((k) => k.startsWith("__reactFiber$"));
      let fiber = key ? card[key] : null;
      for (let i = 0; i < 12 && fiber; i++) {
        let item = fiber.memoizedProps?.item;
        if (item?.collectibleItemInstanceId) {
          card.__nte_react_item = item;
          return item;
        }
        fiber = fiber.return;
      }
    } catch {}
    return null;
  }
  function get_ownership_instance_id(card) {
    if (!(card instanceof Element)) return null;
    let react = read_card_react_trade_item(card) || card.__nte_react_item || null;
    let cached =
      "function" == typeof get_cached_search_item_from_el
        ? get_cached_search_item_from_el(card)
        : null;
    let ciiid =
      card.getAttribute("data-collectibleiteminstanceid") ||
      react?.collectibleItemInstanceId ||
      find_collectible_item_instance_id(card) ||
      "";
    if (ciiid) return String(ciiid);
    let uaid =
      parse_positive_uaid(react?.userAssetId) ||
      parse_positive_uaid(react?.userAsset?.userAssetId) ||
      parse_positive_uaid(react?.userAsset?.id) ||
      parse_positive_uaid(card.getAttribute("data-userassetid")) ||
      parse_positive_uaid(cached?.userAssetId) ||
      parse_positive_uaid(cached?.userAsset?.userAssetId);
    if (uaid) return uaid;
    return resolve_ownership_id_from_selected_trade(card) || null;
  }

  function sync_ownership_bridge_flags() {
    let root = document.documentElement;
    set_attr_if_changed(root, "data-nte-ownership-provider", String(ownership_link_provider_cache));
    set_attr_if_changed(root, "data-nte-ownership-links", "1");
  }
  function open_ownership_link(instance_id, event) {
    let href = ownership_link_url(instance_id);
    if (!href) return false;
    event?.preventDefault?.();
    event?.stopPropagation?.();
    event?.stopImmediatePropagation?.();
    window.open(href, "_blank", "noopener,noreferrer");
    return true;
  }
  function get_ownership_badge(card) {
    if (!(card instanceof Element)) return null;
    return (
      card.querySelector(
        ".limited-icon-container:not(.infocardbutton):not(.tooltip-pastnames):not(.hide-button)",
      ) ||
      card.querySelector(".limited-hover-target") ||
      card.querySelector(".icon-shop-limited")?.closest?.(
        ".limited-icon-container:not(.hide-button), .limited-hover-target",
      ) ||
      card.querySelector(".icon-shop-limited") ||
      null
    );
  }
  function sync_ownership_badge(card, instance_id) {
    if (!(card instanceof Element) || !instance_id) return null;
    let badge = get_ownership_badge(card);
    if (!(badge instanceof Element)) return null;
    badge.style.cursor = "pointer";
    // Skip no-op writes so the refresh observer does not re-trigger itself.
    let set_attr = (name, value) => {
      value = String(value);
      badge.getAttribute(name) !== value && badge.setAttribute(name, value);
    };
    set_attr("data-nte-uaid-link", "1");
    set_attr("data-nte-uaid-instance-id", instance_id);
    set_attr("data-nte-ownership-bound", "1");
    set_attr("role", "link");
    set_attr("tabindex", "0");
    let label = ownership_link_label();
    set_attr("aria-label", label);
    c.addTooltip(badge, label);
    return badge;
  }
  let ownership_badge_click_bound = !1;
  function bind_ownership_badge_clicks() {
    if (ownership_badge_click_bound) return;
    ownership_badge_click_bound = !0;
    // Opening + blocking React select happens in trade_bridge (page world).
    // Content-script stopPropagation cannot cancel page listeners.
  }
  let uaid_link_refresh_timer = 0;
  let uaid_link_refresh_retry_timer = 0;
  let uaid_tooltip_init_timer = 0;
  function schedule_uaid_link_refresh(delay = 0, retry = !1) {
    clearTimeout(uaid_link_refresh_timer);
    uaid_link_refresh_timer = setTimeout(() => {
      uaid_link_refresh_timer = 0;
      m().catch(() => {});
    }, delay);
    retry &&
      (clearTimeout(uaid_link_refresh_retry_timer),
      (uaid_link_refresh_retry_timer = setTimeout(() => {
        uaid_link_refresh_retry_timer = 0;
        m().catch(() => {});
      }, delay + 220)));
  }
  // uaid detail observer: unbound -> binding (flag) -> bound(root) -> unbound again when the root detaches or no root was found
  let trade_detail_uaid_observer_started = !1,
    trade_detail_uaid_observer = null,
    trade_detail_uaid_observer_root = null;
  async function bind_trade_detail_uaid_refresh() {
    // React can replace the observed root; the old observer then only saw a
    // detached node and the flag blocked binding the new one.
    if (
      trade_detail_uaid_observer_root &&
      !trade_detail_uaid_observer_root.isConnected
    ) {
      trade_detail_uaid_observer?.disconnect();
      trade_detail_uaid_observer = trade_detail_uaid_observer_root = null;
      trade_detail_uaid_observer_started = !1;
    }
    if (trade_detail_uaid_observer_started) return;
    let page_type = c.getPageType();
    if ("details" !== page_type && "sendOrCounter" !== page_type) return;
    trade_detail_uaid_observer_started = !0;
    let detail_root =
      document.querySelector(".trades-list-detail") ||
      document.querySelector(".trade-request-window") ||
      document.querySelector(".trades-container") ||
      document.body;
    if (!(detail_root instanceof Element)) {
      detail_root = await c
        .waitForElm(
          ".trades-list-detail, .trade-request-window, .trades-container",
        )
        .catch(() => null);
    }
    // waitForElm resolves null after 5 s; let the next refresh pass retry.
    if (!(detail_root instanceof Element))
      return void (trade_detail_uaid_observer_started = !1);
    let queue = () => schedule_uaid_link_refresh(80, !0);
    trade_detail_uaid_observer_root = detail_root;
    trade_detail_uaid_observer = new MutationObserver((records) => {
      for (let record of records) {
        if ("attributes" === record.type) {
          let node = record.target;
          if (
            node?.matches?.(
              ".trade-list-detail-offer,.item-card-container,.item-card-price,.limited-icon-container,[data-collectibleiteminstanceid],[data-nte-uaid-instance-id],thumbnail-2d",
            )
          ) {
            queue();
            return;
          }
          continue;
        }
        if (record.addedNodes?.length || record.removedNodes?.length) {
          queue();
          return;
        }
      }
    });
    trade_detail_uaid_observer.observe(detail_root, {
      childList: !0,
      subtree: !0,
      attributes: !0,
      attributeFilter: [
        "class",
        "data-collectibleiteminstanceid",
        "data-nte-uaid-instance-id",
      ],
    });
    queue();
  }
  async function m() {
    if (!(await c.getOption("Add Item Ownership Buttons")))
      return (function () {
        document.documentElement.dataset.nteOwnershipLinks = "0";
        clear_uaid_link_targets();
        for (let item_card of document.querySelectorAll(".item-cards"))
          item_card.style.setProperty("overflow", "hidden");
      })();
    await refresh_ownership_link_provider();
    sync_ownership_bridge_flags();
    bind_ownership_badge_clicks();
    // Strip any leftover overlay UAID buttons before marking limited badges.
    for (let e of document.querySelectorAll(".nte-uaid-thumb-link")) e.remove();
    let e = new Set(),
      t = !1;
    let cards = document.querySelectorAll(
      [
        ".trade-list-detail-offer .item-card-container",
        ".trade-list-detail-offer .trade-request-item",
        ".trades-list-detail .item-card-container",
        ".trade-inventory-panel .item-card-container",
        ".trade-request-window .item-card-container",
        ".trade-request-window .trade-request-item:not(.blank-item):not(.draggable-border)",
        ".trade-request-item:not(.blank-item):not(.draggable-border)",
      ].join(", "),
    );
    for (let card of cards) {
      let badge = get_ownership_badge(card);
      let r =
        (badge instanceof Element &&
          badge.getAttribute("data-nte-uaid-instance-id")) ||
        get_ownership_instance_id(card);
      if (!r) continue;
      let o = sync_ownership_badge(card, r);
      o && (e.add(o), (t = !0));
    }
    for (let el of document.querySelectorAll('[data-nte-uaid-link="1"]')) {
      if (e.has(el)) continue;
      c.destroyTooltips(el);
      el.style.removeProperty("cursor");
      el.removeAttribute("data-nte-uaid-link");
      el.removeAttribute("data-nte-uaid-instance-id");
      el.removeAttribute("aria-label");
      el.removeAttribute("role");
      if ("0" === el.getAttribute("tabindex")) el.removeAttribute("tabindex");
      el.removeAttribute("data-toggle");
      el.removeAttribute("data-original-title");
      el.removeAttribute("title");
    }
    t &&
      (clearTimeout(uaid_tooltip_init_timer),
      (uaid_tooltip_init_timer = setTimeout(() => {
        (uaid_tooltip_init_timer = 0), c.initTooltips();
      }, 0)));
    for (let item_card of document.querySelectorAll(".item-cards"))
      (item_card.style.getPropertyValue("overflow") === "visible" &&
        item_card.style.getPropertyPriority("overflow") === "important") ||
        item_card.style.setProperty("overflow", "visible", "important");
  }
  let trade_win_loss_retry_timer = null,
    trade_win_loss_retry_count = 0,
    trade_win_loss_last_trade_id = "",
    trade_win_loss_rendered_trade_id = null,
    // win/loss run: newest p() wins; a run whose trade changed while it awaited draws nothing and retries
    trade_win_loss_run = 0;
  // Inline display:flex beats the hidden attribute, so hide via style.
  function hide_trade_win_loss_stale() {
    let row = document.getElementById("winLossStatsContainer");
    row && (row.style.display = "none");
  }
  function clear_trade_win_loss_detail_mount() {
    for (let divider of document.querySelectorAll(
      '.rbx-divider[data-nte-trade-win-loss-detail-mount="1"]',
    )) {
      divider.style.removeProperty("padding-top");
      divider.style.removeProperty("border-top");
      divider.style.removeProperty("overflow");
      divider.style.removeProperty("background-color");
      divider.removeAttribute("data-nte-trade-win-loss-detail-mount");
      if (divider.dataset.nteTradeWinLossDetailPositioned === "1") {
        divider.style.removeProperty("position");
        delete divider.dataset.nteTradeWinLossDetailPositioned;
      }
    }
    sync_trade_detail_usd_action_spacing(false);
  }
  function sync_trade_detail_usd_action_spacing(show_usd) {
    let buttons = document.querySelector(
      ".trades-list-detail .trade-buttons, .trade-list-detail .trade-buttons",
    );
    if (buttons instanceof Element) {
      if (show_usd) buttons.style.marginTop = "10px";
      else buttons.style.removeProperty("margin-top");
    }
    for (let amount of document.querySelectorAll(
      ".trade-list-detail-offer .robux-line-amount, .trades-list-detail .robux-line-amount",
    )) {
      if (!(amount instanceof Element)) continue;
      if (show_usd) amount.style.marginTop = "4px";
      else amount.style.removeProperty("margin-top");
    }
    sync_trade_offer_total_usd_clearance();
  }
  function clear_offer_total_usd_clearance(wrap) {
    if (!(wrap instanceof Element)) return;
    wrap.style.removeProperty("margin-top");
    wrap.style.removeProperty("padding-top");
    wrap.removeAttribute("data-nte-usd-total-clearance");
  }
  function sync_trade_offer_total_usd_clearance() {
    for (let offer of document.querySelectorAll(".trade-list-detail-offer")) {
      // With Robux in the offer, "Robux Offered" sits above Total Value: clear whichever comes first.
      let total_line =
        [...offer.querySelectorAll(".robux-line")].find(
          (line) => line.getBoundingClientRect().height > 0,
        ) || find_trade_offer_total_line(offer);
      if (!(total_line instanceof Element)) continue;
      let wrap =
        total_line.parentElement instanceof Element &&
        total_line.parentElement !== offer &&
        !total_line.parentElement.classList?.contains(
          "trade-list-detail-offer",
        )
          ? total_line.parentElement
          : total_line;
      // Left over from a trade whose first line was the other one.
      for (let old of offer.querySelectorAll("[data-nte-usd-total-clearance]"))
        if (old !== wrap) clear_offer_total_usd_clearance(old);
      // Measured with the current margin in place and written only when it changes:
      // clearing and re-setting it on every stats pass flipped two attributes while idle.
      let current = wrap.hasAttribute("data-nte-usd-total-clearance")
        ? parseFloat(wrap.style.marginTop) || 0
        : 0;
      let usd_rows = offer.querySelectorAll(
        ".item-card-price .nte-routility-usd-row",
      );
      if (!usd_rows.length) {
        current && clear_offer_total_usd_clearance(wrap);
        continue;
      }
      let total_rect = total_line.getBoundingClientRect();
      if (!(total_rect.width || total_rect.height)) continue;
      let worst_overlap = 0;
      for (let row of usd_rows) {
        let rect = row.getBoundingClientRect();
        if (!(rect.width || rect.height)) continue;
        let overlap = rect.bottom + 8 - total_rect.top + current;
        if (overlap > worst_overlap) worst_overlap = overlap;
      }
      let next = worst_overlap > 0 ? Math.ceil(worst_overlap) : 0;
      if (next === current) continue;
      if (!next) {
        clear_offer_total_usd_clearance(wrap);
        continue;
      }
      wrap.style.marginTop = `${next}px`;
      wrap.setAttribute("data-nte-usd-total-clearance", "1");
    }
  }
  function clear_trade_win_loss_send_mount() {
    for (let panel of document.querySelectorAll(
      '.trade-inventory-panel[data-nte-trade-win-loss-send-mount="1"]',
    )) {
      panel.style.removeProperty("padding-top");
      panel.style.removeProperty("border-top");
      panel.removeAttribute("data-nte-trade-win-loss-send-mount");
      if (panel.dataset.nteTradeWinLossPositioned === "1") {
        panel.style.removeProperty("position");
        delete panel.dataset.nteTradeWinLossPositioned;
      }
    }
  }
  function trade_button_plain_text(el) {
    return (el?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();
  }
  function find_trade_request_send_button(root) {
    if (!root) return null;
    let el = root.querySelector(
      '[ng-click="sendTrade()"], [ng-click="counterTrade()"], button.btn-cta-md.btn-full-width, button.btn-full-width',
    );
    if (
      el &&
      !el.classList.contains("ng-hide") &&
      el.offsetParent !== null &&
      !el.classList.contains("nte-analyze-trade-btn")
    )
      return el;
    return (
      [...root.querySelectorAll("button")].find((btn) => {
        if (btn.classList.contains("ng-hide")) return false;
        if (btn.classList.contains("nte-analyze-trade-btn")) return false;
        if (btn.offsetParent === null) return false;
        return /^(make offer|send trade|counter)$/i.test(
          trade_button_plain_text(btn),
        );
      }) || null
    );
  }
  // Send page, "Between inventories" (the 3.10.54 spot): under your inventory, above theirs.
  function get_trade_win_loss_inventory_mount() {
    let inventory_holder = document.querySelector(".inventory-panel-holder");
    if (!(inventory_holder instanceof Element)) return null;
    let second_panel = inventory_holder.querySelectorAll(
      ".trade-inventory-panel",
    )[1];
    let second_panel_host =
      second_panel instanceof Element
        ? Array.from(inventory_holder.children).find((child) =>
            child.contains(second_panel),
          )
        : null;
    return {
      parent: inventory_holder,
      before: second_panel_host instanceof Element ? second_panel_host : null,
      mode: "send_holder",
    };
  }
  function get_trade_win_loss_mount_point(between_inventories = !0) {
    if ("details" === c.getPageType()) {
      let detail_offer = document.querySelectorAll(
        ".trade-list-detail-offer",
      )[1];
      let divider = detail_offer?.querySelector(".rbx-divider");
      if (divider instanceof Element)
        return { parent: divider, before: null, mode: "detail_divider" };
    }
    if ("sendOrCounter" === c.getPageType()) {
      if (between_inventories) {
        let mount = get_trade_win_loss_inventory_mount();
        if (mount) return mount;
      }
      // Between "Your Offer" and "Your Request", the way the details page shows it between the two
      // offers. Roblox's send page has one offers column per offer, and the first ends in a gap.
      let offer_columns = document.querySelectorAll(".trade-request-window-offers");
      if (offer_columns.length >= 2) {
        let first_offer = offer_columns[0].querySelector(
          ":scope > .trade-request-window-offer",
        );
        // Still rendering: no mount yet, the caller retries. (Appending now would fight the tax warning.)
        if (!first_offer) return null;
        // nextSibling is this row once mounted; ensure_trade_win_loss_container allows for that.
        return { parent: offer_columns[0], before: first_offer.nextSibling };
      }
      // A single offers column (older layout): next to the totals, above the send button.
      for (let offers_column of offer_columns) {
        let send_button = find_trade_request_send_button(offers_column);
        if (send_button?.parentElement)
          return { parent: send_button.parentElement, before: send_button };
      }
      let inventory_mount = get_trade_win_loss_inventory_mount();
      if (inventory_mount) return inventory_mount;
      let offers = document.querySelector(".trade-request-window-offers");
      if (offers instanceof Element) {
        let action_button = find_trade_request_send_button(offers);
        if (action_button instanceof Element)
          return { parent: offers, before: action_button };
        return { parent: offers, before: null };
      }
      let inventory_panel = document.querySelectorAll(
        ".trade-inventory-panel",
      )[1];
      if (inventory_panel instanceof Element)
        return { parent: inventory_panel, before: null, mode: "send_panel" };
    }
    let detail_offers = document.querySelectorAll(".trade-list-detail-offer");
    if (detail_offers.length >= 2 && detail_offers[0]?.parentElement)
      return {
        parent: detail_offers[0].parentElement,
        before: detail_offers[0].nextSibling,
      };
    let buttons = document.querySelector(".trade-buttons");
    if (buttons?.parentElement)
      return { parent: buttons.parentElement, before: buttons };
    let offers = document.querySelector(".trade-request-window-offers");
    if (offers?.parentElement)
      return { parent: offers.parentElement, before: offers.nextSibling };
    let trade_window = document.querySelector(
      ".trade-request-window, .trades-container",
    );
    return trade_window?.parentElement
      ? { parent: trade_window.parentElement, before: trade_window.nextSibling }
      : null;
  }
  function ensure_trade_win_loss_container(mount, show_usd) {
    let is_send_panel = mount?.mode === "send_panel",
      is_detail_divider = mount?.mode === "detail_divider";
    let row = document.getElementById("winLossStatsContainer");
    row ||
      ((row = document.createElement("div")),
      (row.id = "winLossStatsContainer"));
    clear_trade_win_loss_detail_mount();
    clear_trade_win_loss_send_mount();
    row.style.width = "100%";
    row.style.maxWidth = "100%";
    row.style.display = "flex";
    row.style.alignItems = "center";
    row.style.justifyContent = "center";
    row.style.gap = "8px";
    row.style.boxSizing = "border-box";
    // transform is owned by align_trade_win_loss_container, which p() always
    // runs right after this; clearing it here flipped it on every pass.
    row.style.marginBottom = "0";
    row.style.zIndex = "4";
    if (is_send_panel && mount?.parent instanceof Element) {
      let parent = mount.parent;
      parent.setAttribute("data-nte-trade-win-loss-send-mount", "1");
      if (getComputedStyle(parent).position === "static") {
        parent.style.position = "relative";
        parent.dataset.nteTradeWinLossPositioned = "1";
      }
      parent.style.borderTop = "0px";
      row.style.position = "absolute";
      row.style.top = "0";
      row.style.left = "0";
      row.style.right = "0";
      row.style.clear = "none";
      row.style.flexBasis = "auto";
      row.style.alignSelf = "auto";
      row.style.justifySelf = "auto";
      row.style.gridColumn = "auto";
      row.style.padding = show_usd ? "3px 6px 0" : "2px 6px 0";
      row.style.margin = "0";
      row.style.marginTop = "0";
      row.style.marginLeft = "0";
      row.style.marginRight = "0";
      if (row.parentElement !== parent || row !== parent.lastChild)
        parent.appendChild(row);
    } else if (is_detail_divider && mount?.parent instanceof Element) {
      let parent = mount.parent;
      parent.setAttribute("data-nte-trade-win-loss-detail-mount", "1");
      if (getComputedStyle(parent).position === "static") {
        parent.style.position = "relative";
        parent.dataset.nteTradeWinLossDetailPositioned = "1";
      }
      parent.style.overflow = "visible";
      parent.style.setProperty("background-color", "transparent", "important");
      parent.style.borderTop = "0px";
      parent.style.paddingTop = "38px";
      row.style.setProperty("position", "absolute", "important");
      row.style.top = "0";
      row.style.bottom = "0";
      row.style.left = "0";
      row.style.right = "0";
      row.style.clear = "none";
      row.style.flexBasis = "auto";
      row.style.alignSelf = "auto";
      row.style.justifySelf = "auto";
      row.style.gridColumn = "auto";
      row.style.padding = "0 6px";
      row.style.margin = "0";
      row.style.marginTop = "0";
      row.style.marginLeft = "0";
      row.style.marginRight = "0";
      if (row.parentElement !== parent || row !== parent.lastChild)
        parent.appendChild(row);
      sync_trade_detail_usd_action_spacing(show_usd);
    } else {
      row.style.position = "relative";
      row.style.clear = "both";
      row.style.flexBasis = "100%";
      row.style.alignSelf = "stretch";
      row.style.justifySelf = "stretch";
      row.style.gridColumn = "1 / -1";
      row.style.left = "0";
      row.style.right = "0";
      row.style.padding = show_usd ? "6px 6px 2px" : "4px 6px 0";
      row.style.margin = "0 auto";
      row.style.marginTop = "0";
      row.style.marginLeft = "auto";
      row.style.marginRight = "auto";
      // The tax warning mounts right after this row (mount_send_value_warning); the pair is one
      // block, or "between inventories" moved the row under the warning and back every pass.
      let tail =
        row.nextElementSibling?.id === "valueWarningRow"
          ? row.nextElementSibling
          : row;
      if (mount?.parent && row.parentElement !== mount.parent)
        mount.parent.insertBefore(row, mount.before || null);
      else if (
        mount?.parent &&
        mount.before &&
        // The resolver uses offer.nextSibling, which is this row once mounted.
        mount.before !== row &&
        mount.before !== tail &&
        tail.nextSibling !== mount.before
      )
        mount.parent.insertBefore(row, mount.before);
      else if (
        mount?.parent &&
        !mount.before &&
        row.parentElement === mount.parent &&
        tail !== mount.parent.lastChild
      )
        mount.parent.appendChild(row);
    }
    row.hidden = !1;
    return row;
  }
  function sync_trade_win_loss_send_mount(row) {
    if (!(row instanceof Element)) return;
    let parent = row.parentElement;
    if (
      !(parent instanceof Element) ||
      parent.getAttribute("data-nte-trade-win-loss-send-mount") !== "1"
    )
      return;
    let row_rect = row.getBoundingClientRect();
    if (!(row_rect.height > 0)) return;
    parent.style.paddingTop = `${Math.ceil(row_rect.height + 4)}px`;
  }
  function sync_trade_win_loss_detail_mount(row) {
    if (!(row instanceof Element)) return;
    let parent = row.parentElement;
    if (
      !(parent instanceof Element) ||
      parent.getAttribute("data-nte-trade-win-loss-detail-mount") !== "1"
    )
      return;
    row.style.setProperty("position", "absolute", "important");
    row.style.top = "0";
    row.style.bottom = "0";
    row.style.left = "0";
    row.style.right = "0";
    row.style.transform = "none";
    let content =
      row.firstElementChild instanceof Element ? row.firstElementChild : row;
    let height = content.getBoundingClientRect().height;
    if (!(height > 0)) return;
    // Cards (and stacked pills) are taller and need more room off the totals above.
    parent.style.paddingTop = `${Math.max(38, Math.ceil(height + (height > 40 ? 30 : 16)))}px`;
  }
  function align_trade_win_loss_container(row) {
    if (!(row instanceof Element)) return;
    // Measure around our own translate instead of clearing it first: the
    // clear + re-apply flipped the style twice per call while idle. A
    // positive y also pulls the next offer up by margin, so that case resets.
    let shift = /^translate\((-?[\d.]+)px(?:, (-?[\d.]+)px)?\)$/.exec(
        row.style.transform,
      ),
      shift_x = shift ? Number(shift[1]) : 0,
      shift_y = shift?.[2] ? Number(shift[2]) : 0;
    let reset = () => {
      row.style.transform = "none";
      row.style.marginBottom = "0";
    };
    if (!shift || shift_y > 0) {
      reset();
      shift_x = shift_y = 0;
    }
    if (
      row.parentElement?.getAttribute(
        "data-nte-trade-win-loss-detail-mount",
      ) === "1"
    )
      return reset();
    if ("details" !== c.getPageType()) return reset();
    let offers = document.querySelectorAll(".trade-list-detail-offer"),
      first_offer = offers[0],
      second_offer = offers[1];
    if (!(first_offer instanceof Element)) return reset();
    let is_compact = window.matchMedia(
      "(max-width: 820px), (pointer: coarse)",
    ).matches;
    let card_rects = Array.from(
      first_offer.querySelectorAll(
        ".trade-item-card, .item-card.trade-item-card",
      ),
    )
      .map((el) => el.getBoundingClientRect())
      .filter((rect) => rect.width > 0 && rect.height > 0);
    let target_center = NaN;
    if (card_rects.length) {
      let min_left = Math.min(...card_rects.map((rect) => rect.left)),
        max_right = Math.max(...card_rects.map((rect) => rect.right));
      target_center = (min_left + max_right) / 2;
    } else {
      let fallback =
        first_offer.querySelector(".robux-line") ||
        first_offer.querySelector(".trade-list-detail-offer-header");
      if (fallback instanceof Element) {
        let rect = fallback.getBoundingClientRect();
        rect.width > 0 && (target_center = rect.left + rect.width / 2);
      }
    }
    let row_rect = row.getBoundingClientRect();
    if (!(row_rect.width > 0) || !Number.isFinite(target_center))
      return reset();
    let x_offset =
      target_center - (row_rect.left - shift_x + row_rect.width / 2);
    if (!Number.isFinite(x_offset)) return reset();
    x_offset = is_compact
      ? 0
      : Math.max(-80, Math.min(80, Math.round(x_offset)));
    let y_offset = 0,
      divider =
        second_offer instanceof Element
          ? second_offer.querySelector(".rbx-divider")
          : null,
      content =
        row.firstElementChild instanceof Element ? row.firstElementChild : row;
    if (divider instanceof Element) {
      let divider_rect = divider.getBoundingClientRect(),
        content_rect = content.getBoundingClientRect();
      if (divider_rect.width > 0 && content_rect.height > 0)
        y_offset = Math.round(
          divider_rect.top +
            divider_rect.height / 2 -
            (content_rect.top - shift_y + content_rect.height / 2),
        );
    }
    row.style.marginBottom = y_offset > 0 ? `-${y_offset}px` : "0";
    row.style.transform =
      Math.abs(x_offset) > 1 || Math.abs(y_offset) > 1
        ? `translate(${x_offset}px, ${y_offset}px)`
        : "none";
  }
  function clear_trade_win_loss_retry() {
    trade_win_loss_retry_timer && clearTimeout(trade_win_loss_retry_timer),
      (trade_win_loss_retry_timer = null),
      (trade_win_loss_retry_count = 0);
  }
  function schedule_trade_win_loss_retry() {
    if (trade_win_loss_retry_timer || trade_win_loss_retry_count >= 20) return;
    trade_win_loss_retry_timer = setTimeout(() => {
      (trade_win_loss_retry_timer = null),
        trade_win_loss_retry_count++,
        p().catch((e) => {
          console.debug("NTE trade stats retry failed", e);
        });
    }, 80);
  }
  // UI tab settings: "Win/Loss Stats Style" (cards | pills), "Show Win/Loss Percentages" and,
  // on the send page, "Win/Loss Stats Position" (inventories | offer). Cards, percentages
  // and between-inventories are the defaults.
  function get_win_loss_layout() {
    return new Promise((resolve) => {
      chrome.storage.local.get(
        [
          "Win/Loss Stats Style",
          "Win/Loss Stats Position",
          "Show Win/Loss Percentages",
        ],
        (result) => {
          chrome.runtime.lastError;
          resolve({
            cards: result?.["Win/Loss Stats Style"] !== "pills",
            middle: result?.["Win/Loss Stats Position"] !== "offer",
            pct: result?.["Show Win/Loss Percentages"] !== false,
          });
        },
      );
    });
  }
  async function p() {
    let run = ++trade_win_loss_run;
    let layout = await get_win_loss_layout();
    // A newer p() started while this one read the settings; it owns the chip.
    if (run !== trade_win_loss_run) return;
    let mount = get_trade_win_loss_mount_point(layout.middle);
    let win_loss_trade_id = get_selected_list_trade_id();
    if (win_loss_trade_id !== trade_win_loss_last_trade_id) {
      trade_win_loss_last_trade_id = win_loss_trade_id;
      trade_win_loss_retry_count = 0;
      hide_trade_win_loss_stale();
    }
    if (
      !(await c.getOption("Trade Win/Loss Stats")) ||
      !c.isRolimonsDataReady()
    )
      return clear_trade_win_loss_retry(), h();
    let t = !(await c.getOption("Disable Win/Loss Stats RAP"));
    let show_usd = !!(await c.getOption("Show Routility USD Values"));
    // "Both" in Values to use shows both win/loss chips too.
    let value_source = c.showsBothValues() ? "both" : await get_trade_value_source();
    // A superseded run must not hide the chip the newest run just drew.
    if (run !== trade_win_loss_run) return;
    let show_roli_value = value_source === "rolimons" || value_source === "both";
    let show_rout_value =
      value_source === "routility" || value_source === "both";
    // Not-ready retries for the same trade keep the chip; only another trade's chip is stale.
    let hide_if_other_trade = () => {
      if (trade_win_loss_rendered_trade_id !== win_loss_trade_id)
        hide_trade_win_loss_stale();
    };
    if (!mount) return hide_if_other_trade(), schedule_trade_win_loss_retry();
    let n = !1,
      a = 0,
      o = !1,
      i = NaN,
      rout_pct = !1,
      rout_amt = NaN,
      u_pct = !1,
      u_amt = NaN,
      u_has_robux = !1;
    try {
      [n, a] = await f();
    } catch (e) {
      console.debug("NTE trade RAP stats failed", e);
    }
    if (show_roli_value)
      try {
        [o, i] = await g();
      } catch (e) {
        console.debug("NTE trade value stats failed", e);
      }
    if (show_rout_value)
      try {
        [rout_pct, rout_amt] = await routility_value_totals();
      } catch (e) {
        console.debug("NTE trade Routility value stats failed", e);
      }
    if (show_usd)
      try {
        [u_pct, u_amt, u_has_robux] = await usd_totals();
      } catch (e) {
        console.debug("NTE trade USD stats failed", e);
      }
    // A newer p() owns the chip; and if the trade changed while this run
    // awaited, its totals may mix two trades' offers, so draw nothing.
    if (run !== trade_win_loss_run) return;
    if (get_selected_list_trade_id() !== win_loss_trade_id)
      return schedule_trade_win_loss_retry();
    let rap_ready = Number.isFinite(a),
      value_ready = show_roli_value && Number.isFinite(i),
      rout_ready = show_rout_value && Number.isFinite(rout_amt),
      usd_ready = show_usd && Number.isFinite(u_amt);
    if (
      (show_roli_value && !value_ready) ||
      (show_rout_value && !rout_ready) ||
      (!show_roli_value && !show_rout_value)
    )
      return hide_if_other_trade(), schedule_trade_win_loss_retry();
    clear_trade_win_loss_retry();
    trade_win_loss_rendered_trade_id = win_loss_trade_id;
    u_amt = usd_ready ? Math.round(u_amt * 100) / 100 : 0;
    rout_amt = rout_ready ? Math.round(rout_amt) : 0;
    let stacked = show_usd || (show_roli_value && show_rout_value);
    let r = ensure_trade_win_loss_container(mount, stacked);
    function l(e, t, r, l, prefix) {
      prefix = prefix || "";
      let s, d;
      "value" === e && ((s = i), (d = o)),
        "Routility value" === e && ((s = rout_amt), (d = rout_pct)),
        "Rolimons value" === e && ((s = i), (d = o)),
        "RAP" === e && ((s = a), (d = n)),
        "USD" === e && ((s = u_amt), (d = u_pct));
      let pretty = (v) =>
        "$" === prefix
          ? `$${format_trade_usd_amount(v)}`
          : `${prefix}${c.commafy(Math.abs(Math.round(v)))}`;
      let pct_text = format_trade_percent(Math.abs(d));
      let u = {
        win: {
          start: `You are gaining ${pretty(s)} ${e} on this trade`,
          endFinite: `, and winning in ${e} by ${pct_text}%.`,
          endInfinite: ".",
        },
        loss: {
          start: `You are losing ${pretty(s)} ${e} on this trade`,
          endFinite: `, and losing in ${e} by ${pct_text}%.`,
          endInfinite: ".",
        },
        equal: {
          start: `This trade is equal in ${e}`,
          endFinite: "",
          endInfinite: "",
        },
      };
      return 0 === l
        ? u.equal.start
        : t
          ? r
            ? u.win.start + u.win.endFinite
            : u.win.start + u.win.endInfinite
          : r
            ? u.loss.start + u.loss.endFinite
            : u.loss.start + u.loss.endInfinite;
    }
    let s = rap_ready && "number" === typeof n && Number.isFinite(n),
      d = "number" === typeof o && Number.isFinite(o),
      rout_show_pct =
        rout_ready &&
        "number" === typeof rout_pct &&
        Number.isFinite(rout_pct),
      u_show_pct =
        usd_ready && "number" === typeof u_pct && Number.isFinite(u_pct);
    if (value_ready || rout_ready) {
      let g = a > 0,
        h = i > 0,
        rout_win = rout_amt > 0,
        u_win = u_amt > 0;
      let e = y(
        t && rap_ready,
        a,
        n,
        s && layout.pct,
        value_ready,
        value_ready ? i : 0,
        o,
        d && layout.pct,
        rout_ready,
        rout_amt,
        rout_pct,
        rout_show_pct && layout.pct,
        usd_ready,
        u_amt,
        u_pct,
        u_show_pct && layout.pct,
        layout.cards,
      );
      let both_values = value_ready && rout_ready;
      let tooltip = `${t && rap_ready ? l("RAP", g, s, a) + " " : ""}`;
      if (value_ready)
        tooltip += `${l(both_values ? "Rolimons value" : "value", h, d, i)}`;
      if (rout_ready)
        tooltip += `${value_ready ? " " : ""}${l(both_values ? "Routility value" : "value", rout_win, rout_show_pct, rout_amt)}`;
      if (usd_ready) tooltip += ` ${l("USD", u_win, u_show_pct, u_amt, "$")}`;
      if (usd_ready && u_has_robux)
        tooltip += ` Robux is counted at $${robux_usd_per_1k} per 1,000.`;
      let stats_key = `${value_source}|${show_usd ? "1" : "0"}|${tooltip}|${e.innerHTML}`;
      if (r.dataset.nteStatsKey === stats_key && r.firstElementChild) {
        let current = r.firstElementChild;
        current.removeAttribute("data-toggle");
        current.removeAttribute("data-original-title");
        set_attr_if_changed(current, "title", tooltip);
        set_attr_if_changed(current, "aria-label", tooltip);
        sync_trade_win_loss_send_mount(r);
        sync_trade_win_loss_detail_mount(r);
        align_trade_win_loss_container(r);
        requestAnimationFrame(() => {
          sync_trade_win_loss_send_mount(r),
            sync_trade_win_loss_detail_mount(r),
            align_trade_win_loss_container(r);
        });
        return;
      }
      c.destroyTooltips(r),
        r.replaceChildren(),
        (r.dataset.nteStatsKey = stats_key),
        e.setAttribute("title", tooltip),
        e.setAttribute("aria-label", tooltip),
        r.appendChild(e),
        sync_trade_win_loss_send_mount(r),
        sync_trade_win_loss_detail_mount(r),
        align_trade_win_loss_container(r),
        requestAnimationFrame(() => {
          sync_trade_win_loss_send_mount(r),
            sync_trade_win_loss_detail_mount(r),
            align_trade_win_loss_container(r);
        });
    }
  }
  function get_trade_percent(diff, total) {
    if (!(total > 0)) return !1;
    let pct = (diff / total) * 100;
    return Number.isFinite(pct) ? (Object.is(pct, -0) ? 0 : pct) : !1;
  }
  function format_trade_percent(value, signed = !1) {
    if (!Number.isFinite(value)) return "";
    let abs = Math.abs(value),
      rounded =
        abs >= 10
          ? Math.round(value)
          : abs >= 1
            ? Math.round(10 * value) / 10
            : Math.round(100 * value) / 100;
    Object.is(rounded, -0) && (rounded = 0);
    let rounded_abs = Math.abs(rounded),
      text = (
        rounded_abs >= 10
          ? rounded_abs.toFixed(0)
          : rounded_abs >= 1
            ? rounded_abs.toFixed(1)
            : rounded_abs.toFixed(2)
      )
        .replace(/\.0+$/, "")
        .replace(/(\.\d*[1-9])0+$/, "$1");
    return signed
      ? `${rounded > 0 ? "+" : rounded < 0 ? "-" : ""}${text}`
      : text;
  }
  const colorblind_mode_option_name = "Colorblind Mode";
  const legacy_colorblind_mode_option_name = "Colorblind Profit Mode";
  const post_tax_trade_values_option_name = "Post-Tax Trade Values";
  const legacy_post_tax_trade_value_option_name = "Post-Tax Trade Value";
  const colorblind_mode_profile_key = "colorblind_mode_profile";
  const colorblind_mode_profile_default = "deuteranopia";
  const colorblind_mode_profiles = [
    "deuteranopia",
    "protanopia",
    "tritanopia",
    "achromatopsia",
  ];
  const trade_value_source_key = "trade_value_source";
  const partner_value_on_trade_lists_option_name =
    "Partner Value on Trade Lists";
  function normalize_trade_value_source(value) {
    let mode = String(value || "")
      .trim()
      .toLowerCase();
    if (mode === "routility" || mode === "both") return mode;
    return "rolimons";
  }
  async function get_trade_value_source() {
    return normalize_trade_value_source(
      await c.getOption(trade_value_source_key),
    );
  }
  const colorblind_trade_refresh_messages = [
    colorblind_mode_option_name,
    legacy_colorblind_mode_option_name,
    colorblind_mode_profile_key,
  ];
  const trade_ui_refresh_messages = [
    "Values",
    "Values on Trading Window",
    "Values on Trade Lists",
    partner_value_on_trade_lists_option_name,
    "Trade Win/Loss Stats",
    "Values to use",
    post_tax_trade_values_option_name,
    legacy_post_tax_trade_value_option_name,
    "Disable Win/Loss Stats RAP",
    "Show Routility USD Values",
    trade_value_source_key,
    "values_to_use",
    "Quick Proof",
    "Relative Trade Times",
    "Win/Loss Stats Style",
    "Win/Loss Stats Position",
    "Show Win/Loss Percentages",
    "Show Demand Score",
    "item_link_provider",
  ];
  let trade_profit_colorblind_mode = !1;
  let trade_profit_colorblind_profile = colorblind_mode_profile_default;
  function normalize_colorblind_mode_profile(value) {
    let normalized = String(value || "")
      .trim()
      .toLowerCase();
    return colorblind_mode_profiles.includes(normalized)
      ? normalized
      : colorblind_mode_profile_default;
  }
  function get_trade_colorblind_mode_settings() {
    return new Promise((resolve) => {
      chrome.storage.local.get(
        [
          colorblind_mode_option_name,
          legacy_colorblind_mode_option_name,
          colorblind_mode_profile_key,
        ],
        (result) => {
          chrome.runtime.lastError && console.info(chrome.runtime.lastError);
          let enabled =
            result?.[colorblind_mode_option_name] !== undefined
              ? !!result[colorblind_mode_option_name]
              : !!result?.[legacy_colorblind_mode_option_name];
          resolve({
            enabled,
            profile: normalize_colorblind_mode_profile(
              result?.[colorblind_mode_profile_key],
            ),
          });
        },
      );
    });
  }
  function get_trade_profit_palette() {
    if (!trade_profit_colorblind_mode)
      return {
        chip_gain_bg: "rgba(71, 180, 109, 0.48)",
        chip_gain_border: "rgba(181, 243, 200, 0.34)",
        chip_loss_bg: "rgba(204, 86, 82, 0.46)",
        chip_loss_border: "rgba(255, 190, 186, 0.32)",
        chip_text: "rgba(255, 255, 255, 0.96)",
        history_up_bg: "rgba(34, 197, 94, 0.16)",
        history_up_border: "rgba(34, 197, 94, 0.26)",
        history_up_color: "#86efac",
        history_up_light: "#166534",
        history_down_bg: "rgba(248, 113, 113, 0.16)",
        history_down_border: "rgba(248, 113, 113, 0.28)",
        history_down_color: "#fecaca",
        history_down_light: "#b91c1c",
        list_gain_color: "#20d742",
        list_loss_color: "#d72020",
        list_even_color: "rgb(79, 81, 82)",
        list_gain_fill: "none",
        list_loss_fill: "none",
        list_even_fill: "none",
        list_gain_label: "rgba(255, 255, 255, 0.82)",
        list_loss_label: "rgba(255, 255, 255, 0.82)",
        list_even_label: "rgba(255, 255, 255, 0.82)",
      };

    switch (trade_profit_colorblind_profile) {
      case "protanopia":
        return {
          chip_gain_bg: "rgba(13, 148, 136, 0.48)",
          chip_gain_border: "rgba(153, 246, 228, 0.34)",
          chip_loss_bg: "rgba(225, 29, 72, 0.46)",
          chip_loss_border: "rgba(251, 113, 133, 0.32)",
          chip_text: "rgba(255, 255, 255, 0.96)",
          history_up_bg: "rgba(20, 184, 166, 0.16)",
          history_up_border: "rgba(45, 212, 191, 0.26)",
          history_up_color: "#99f6e4",
          history_up_light: "#115e59",
          history_down_bg: "rgba(244, 63, 94, 0.16)",
          history_down_border: "rgba(251, 113, 133, 0.28)",
          history_down_color: "#fecdd3",
          history_down_light: "#9f1239",
          list_gain_color: "#0f766e",
          list_loss_color: "#e11d48",
          list_even_color: "rgb(79, 81, 82)",
          list_gain_fill: "linear-gradient(180deg, #5eead4 0%, #0f766e 100%)",
          list_loss_fill:
            "repeating-linear-gradient(135deg, #fda4af 0 6px, #e11d48 6px 12px)",
          list_even_fill:
            "linear-gradient(180deg, rgba(148, 163, 184, 0.64) 0%, rgba(71, 85, 105, 0.95) 100%)",
          list_gain_label: "#ccfbf1",
          list_loss_label: "#ffe4e6",
          list_even_label: "rgba(255, 255, 255, 0.82)",
        };
      case "tritanopia":
        return {
          chip_gain_bg: "rgba(22, 163, 74, 0.48)",
          chip_gain_border: "rgba(187, 247, 208, 0.34)",
          chip_loss_bg: "rgba(147, 51, 234, 0.46)",
          chip_loss_border: "rgba(216, 180, 254, 0.32)",
          chip_text: "rgba(255, 255, 255, 0.96)",
          history_up_bg: "rgba(34, 197, 94, 0.16)",
          history_up_border: "rgba(74, 222, 128, 0.26)",
          history_up_color: "#bbf7d0",
          history_up_light: "#166534",
          history_down_bg: "rgba(168, 85, 247, 0.16)",
          history_down_border: "rgba(192, 132, 252, 0.28)",
          history_down_color: "#f3e8ff",
          history_down_light: "#6b21a8",
          list_gain_color: "#16a34a",
          list_loss_color: "#9333ea",
          list_even_color: "rgb(79, 81, 82)",
          list_gain_fill: "linear-gradient(180deg, #86efac 0%, #16a34a 100%)",
          list_loss_fill:
            "repeating-linear-gradient(135deg, #d8b4fe 0 6px, #9333ea 6px 12px)",
          list_even_fill:
            "linear-gradient(180deg, rgba(148, 163, 184, 0.64) 0%, rgba(71, 85, 105, 0.95) 100%)",
          list_gain_label: "#dcfce7",
          list_loss_label: "#f3e8ff",
          list_even_label: "rgba(255, 255, 255, 0.82)",
        };
      case "achromatopsia":
        return {
          chip_gain_bg: "rgba(100, 116, 139, 0.55)",
          chip_gain_border: "rgba(226, 232, 240, 0.34)",
          chip_loss_bg: "rgba(17, 24, 39, 0.62)",
          chip_loss_border: "rgba(156, 163, 175, 0.36)",
          chip_text: "rgba(255, 255, 255, 0.96)",
          history_up_bg: "rgba(203, 213, 225, 0.16)",
          history_up_border: "rgba(226, 232, 240, 0.28)",
          history_up_color: "#f8fafc",
          history_up_light: "#475569",
          history_down_bg: "rgba(17, 24, 39, 0.26)",
          history_down_border: "rgba(156, 163, 175, 0.32)",
          history_down_color: "#d1d5db",
          history_down_light: "#111827",
          list_gain_color: "#cbd5e1",
          list_loss_color: "#94a3b8",
          list_even_color: "rgb(79, 81, 82)",
          list_gain_fill: "linear-gradient(180deg, #cbd5e1 0%, #64748b 100%)",
          list_loss_fill:
            "repeating-linear-gradient(135deg, #111827 0 6px, #6b7280 6px 12px)",
          list_even_fill:
            "linear-gradient(180deg, rgba(148, 163, 184, 0.64) 0%, rgba(71, 85, 105, 0.95) 100%)",
          list_gain_label: "rgba(255, 255, 255, 0.82)",
          list_loss_label: "rgba(255, 255, 255, 0.82)",
          list_even_label: "rgba(255, 255, 255, 0.82)",
        };
      default:
        return {
          chip_gain_bg: "rgba(37, 99, 235, 0.5)",
          chip_gain_border: "rgba(147, 197, 253, 0.34)",
          chip_loss_bg: "rgba(249, 115, 22, 0.5)",
          chip_loss_border: "rgba(253, 186, 116, 0.34)",
          chip_text: "rgba(255, 255, 255, 0.96)",
          history_up_bg: "rgba(59, 130, 246, 0.16)",
          history_up_border: "rgba(96, 165, 250, 0.26)",
          history_up_color: "#bfdbfe",
          history_up_light: "#1d4ed8",
          history_down_bg: "rgba(249, 115, 22, 0.18)",
          history_down_border: "rgba(251, 146, 60, 0.28)",
          history_down_color: "#fed7aa",
          history_down_light: "#c2410c",
          list_gain_color: "#2563eb",
          list_loss_color: "#ea580c",
          list_even_color: "rgb(79, 81, 82)",
          list_gain_fill: "linear-gradient(180deg, #60a5fa 0%, #2563eb 100%)",
          list_loss_fill:
            "repeating-linear-gradient(135deg, #fdba74 0 6px, #f97316 6px 12px)",
          list_even_fill:
            "linear-gradient(180deg, rgba(148, 163, 184, 0.64) 0%, rgba(71, 85, 105, 0.95) 100%)",
          list_gain_label: "#dbeafe",
          list_loss_label: "#ffedd5",
          list_even_label: "rgba(255, 255, 255, 0.82)",
        };
    }
  }
  function get_trade_profit_state_meta(amount) {
    let equal = 0 === amount,
      win = amount > 0;
    return {
      equal,
      win,
      key: equal ? "even" : win ? "gain" : "loss",
      label: equal ? "Even" : win ? "Gain" : "Loss",
    };
  }
  function apply_trade_profit_theme_vars() {
    let palette = get_trade_profit_palette(),
      root = document.documentElement;
    root.style.setProperty("--nte-history-profit-up-bg", palette.history_up_bg);
    root.style.setProperty(
      "--nte-history-profit-up-border",
      palette.history_up_border,
    );
    root.style.setProperty(
      "--nte-history-profit-up-color",
      palette.history_up_color,
    );
    root.style.setProperty(
      "--nte-history-profit-up-light",
      palette.history_up_light,
    );
    root.style.setProperty(
      "--nte-history-profit-down-bg",
      palette.history_down_bg,
    );
    root.style.setProperty(
      "--nte-history-profit-down-border",
      palette.history_down_border,
    );
    root.style.setProperty(
      "--nte-history-profit-down-color",
      palette.history_down_color,
    );
    root.style.setProperty(
      "--nte-history-profit-down-light",
      palette.history_down_light,
    );
  }
  async function sync_trade_profit_mode() {
    try {
      let settings = await get_trade_colorblind_mode_settings();
      trade_profit_colorblind_mode = settings.enabled;
      trade_profit_colorblind_profile = settings.profile;
    } catch {
      trade_profit_colorblind_mode = !1;
      trade_profit_colorblind_profile = colorblind_mode_profile_default;
    }
    apply_trade_profit_theme_vars();
    return trade_profit_colorblind_mode;
  }
  async function f() {
    if ("sendOrCounter" === c.getPageType()) {
      let offers = document.querySelectorAll(".trade-request-window-offer");
      if (offers[0] && offers[1]) {
        let left = get_trade_offer_rendered_totals(offers[0]),
          right = get_trade_offer_rendered_totals(offers[1]);
        if (
          Number.isFinite(left?.rap_total) &&
          Number.isFinite(right?.rap_total)
        ) {
          let diff = right.rap_total - left.rap_total,
            pct = get_trade_percent(diff, left.rap_total);
          return [pct, diff];
        }
      }
      // Do not fall back to random .text-robux-lg nodes on send/counter.
      // Locale RAP like 60.073 used to parse as 60 and show a ~29 RAP gap.
      return [!1, NaN];
    }
    let e = document.querySelectorAll(".text-robux-lg:not(.valueSpan)");
    if (e.length >= 2) {
      let t = parse_trade_summary_number(e[e.length - 2].innerText),
        r = parse_trade_summary_number(e[e.length - 1].innerText);
      if (Number.isFinite(t) && Number.isFinite(r)) {
        let n = r - t,
          a = get_trade_percent(n, t);
        return [a, n];
      }
    }
    let offers = await get_trade_offer_elements();
    if (offers?.[0] && offers?.[1]) {
      let left = get_trade_offer_rendered_totals(offers[0]),
        right = get_trade_offer_rendered_totals(offers[1]);
      if (
        Number.isFinite(left?.rap_total) &&
        Number.isFinite(right?.rap_total)
      ) {
        let diff = right.rap_total - left.rap_total,
          pct = get_trade_percent(diff, left.rap_total);
        return [pct, diff];
      }
    }
    return [!1, 0];
  }
  async function get_trade_offer_elements() {
    if ("details" === c.getPageType()) {
      let e = document.getElementsByClassName("trade-list-detail-offer");
      if (e[0] && e[1]) return e;
      return null;
    }
    let t = document.getElementsByClassName("trade-request-window-offer");
    return t[0] && t[1] ? t : null;
  }
  function parse_trade_summary_number(text) {
    let raw = String(text || "")
      .replace(/\u00a0/g, " ")
      .trim();
    if (!raw) return NaN;
    let match = raw.match(/[+-]?\d[\d.,'\s]*/);
    if (!match) return NaN;
    let s = match[0].replace(/[\s']/g, "");
    let last_comma = s.lastIndexOf(",");
    let last_dot = s.lastIndexOf(".");
    if (last_comma >= 0 && last_dot >= 0) {
      if (last_dot > last_comma) s = s.replace(/,/g, "");
      else s = s.replace(/\./g, "").replace(",", ".");
    } else {
      let sep = last_comma >= 0 ? "," : last_dot >= 0 ? "." : "";
      if (sep) {
        let parts = s.split(sep);
        let frac = parts[parts.length - 1] || "";
        if (parts.length > 2 || frac.length === 3) s = parts.join("");
        else s = parts.join(".");
      }
    }
    let n = Number(s);
    return Number.isFinite(n) ? Math.round(n) : NaN;
  }
  function get_trade_offer_robux_total(offer) {
    if (!(offer instanceof Element)) return 0;
    let input = offer.querySelector('[name="robux"]');
    if (input) return parseInt(input.value, 10) || 0;
    let details_value_el = offer.querySelector(".text-label.robux-line-value"),
      details_value = parse_trade_summary_number(
        details_value_el?.textContent || "",
      );
    return Number.isFinite(details_value) ? Math.round(details_value / 0.7) : 0;
  }
  function get_trade_offer_rendered_totals(offer, use_post_tax = !1) {
    let total_line =
      offer?.querySelector(
        ".robux-line:not(.ng-hide) .robux-line-amount .text-robux-lg",
      )?.parentElement ||
      offer?.querySelector(".robux-line .robux-line-amount .text-robux-lg")
        ?.parentElement ||
      offer?.querySelector(".robux-line-amount");
    if (!(total_line instanceof Element)) return null;
    let value_total = parse_trade_summary_number(
        total_line.querySelector(".valueSpan")?.textContent || "",
      ),
      clone = total_line.cloneNode(!0),
      robux_total = get_trade_offer_robux_total(offer);
    for (let el of clone.querySelectorAll(
      ".valueSpan, .icon-rolimons, .nte-routility-usd-row, .nte-routility-usd-inline, img, br",
    ))
      el.remove();
    let rap_total = parse_trade_summary_number(clone.textContent || "");
    if (Number.isFinite(value_total) && use_post_tax)
      value_total = value_total - robux_total + Math.round(0.7 * robux_total);
    return {
      rap_total,
      value_total,
      robux_total,
    };
  }
  async function get_post_tax_trade_values_enabled() {
    let value = await c.getOption(post_tax_trade_values_option_name);
    if (value !== undefined) return !!value;
    let legacy_value = await c.getOption(
      legacy_post_tax_trade_value_option_name,
    );
    return legacy_value !== undefined ? !!legacy_value : true;
  }
  // Sync mirror of the option for the list filter metrics (default on).
  let post_tax_filter_enabled = true,
    post_tax_filter_synced = false,
    post_tax_filter_ready = Promise.resolve();
  // Received Robux as the list filter and row value box both count it.
  function get_received_robux_for_list(robux) {
    robux = robux || 0;
    return post_tax_filter_enabled ? Math.round(0.7 * robux) : robux;
  }
  function ensure_post_tax_filter_sync() {
    if (post_tax_filter_synced) return;
    post_tax_filter_synced = true;
    let refresh = () =>
      get_post_tax_trade_values_enabled()
        .then((v) => {
          let changed = v !== post_tax_filter_enabled;
          post_tax_filter_enabled = v;
          if (changed) L();
        })
        .catch(() => {});
    post_tax_filter_ready = refresh();
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (
          area === "local" &&
          (changes[post_tax_trade_values_option_name] ||
            changes[legacy_post_tax_trade_value_option_name])
        )
          refresh();
      });
    } catch {}
  }
  ensure_post_tax_filter_sync();
  async function g() {
    let use_post_tax = await get_post_tax_trade_values_enabled();
    let offers = await get_trade_offer_elements();
    if (!offers?.[0] || !offers?.[1]) {
      if ("sendOrCounter" === c.getPageType()) {
        offers = document.querySelectorAll(".trade-request-window-offer");
      }
    }
    if (!offers?.[0] || !offers?.[1]) return [!1, NaN];
    let left = await roli_value_side(offers[0], false);
    let right = await roli_value_side(offers[1], use_post_tax);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return [!1, NaN];
    let diff = right - left;
    let pct = get_trade_percent(diff, left);
    return [pct, diff];
  }
  async function roli_value_side(offer, use_post_tax = !1) {
    let pt = c.getPageType();
    let total = 0;
    if ("details" === pt) {
      for (let item of offer.querySelectorAll(".item-card-container"))
        total += get_trade_context_rolimons_value(
          item,
          item.querySelector(".item-card-price"),
        );
    } else {
      let slots = offer.querySelectorAll(
        '[ng-repeat="slot in offer.slots"], .trade-request-item:not(.blank-item):not(.draggable-border)',
      );
      for (let item of slots)
        total += get_trade_context_rolimons_value(
          item,
          item.querySelector(".item-card-price, .item-value"),
        );
    }
    let robux = get_trade_offer_robux_total(offer);
    if (use_post_tax) robux = Math.round(0.7 * robux);
    return total + (Number.isFinite(robux) ? robux : 0);
  }
  function get_trade_context_usd_value(item_el, price_el) {
    let item_id = c.getItemIdFromElement(item_el),
      item_name = c.getItemNameFromElement(item_el),
      rap = 0;
    if (price_el instanceof Element) {
      let copy = price_el.cloneNode(!0);
      for (let el of copy.querySelectorAll(
        ".valueSpan, .icon-rolimons, .icon-link, .nte-routility-usd-row, .nte-routility-usd-inline, br",
      ))
        el.remove();
      rap = parse_trade_summary_number(copy.textContent || "") || 0;
    }
    let ctx = get_trade_el_value_ctx(item_el, item_id, item_name, rap),
      resolved_id = c.resolveRolimonsItemId(
        ctx.targetId,
        ctx.name,
        "Bundle" === ctx.itemType,
      ),
      items = c.getRoutilityData()?.items;
    if (items?.[String(ctx.targetId)])
      return Number(c.getUSD(ctx.targetId, ctx.name) || 0);
    if (resolved_id && items?.[String(resolved_id)])
      return Number(c.getUSD(resolved_id, ctx.name) || 0);
    return Number(
      c.getUSD(ctx.targetId, ctx.name) || c.getUSD(resolved_id, ctx.name) || 0,
    );
  }
  function get_trade_context_rolimons_value(item_el, price_el) {
    let item_id = c.getItemIdFromElement(item_el),
      item_name = c.getItemNameFromElement(item_el),
      rap = 0;
    if (price_el instanceof Element) {
      let copy = price_el.cloneNode(!0);
      for (let el of copy.querySelectorAll(
        ".valueSpan, .icon-rolimons, .icon-link, .nte-routility-usd-row, .nte-routility-usd-inline, br",
      ))
        el.remove();
      rap = parse_trade_summary_number(copy.textContent || "") || 0;
    }
    let ctx = get_trade_el_value_ctx(item_el, item_id, item_name, rap),
      resolved_id = c.resolveRolimonsItemId(
        ctx.targetId,
        ctx.name,
        "Bundle" === ctx.itemType,
      );
    return Number(
      c.getRolimonsValueOrRAP(ctx.targetId, ctx.name, rap) ||
        c.getRolimonsValueOrRAP(resolved_id, ctx.name, rap) ||
        0,
    );
  }
  function get_trade_context_routility_value(item_el, price_el) {
    let item_id = c.getItemIdFromElement(item_el),
      item_name = c.getItemNameFromElement(item_el),
      rap = 0;
    if (price_el instanceof Element) {
      let copy = price_el.cloneNode(!0);
      for (let el of copy.querySelectorAll(
        ".valueSpan, .icon-rolimons, .icon-link, .nte-routility-usd-row, .nte-routility-usd-inline, br",
      ))
        el.remove();
      rap = parse_trade_summary_number(copy.textContent || "") || 0;
    }
    let ctx = get_trade_el_value_ctx(item_el, item_id, item_name, rap),
      resolved_id = c.resolveRolimonsItemId(
        ctx.targetId,
        ctx.name,
        "Bundle" === ctx.itemType,
      ),
      routility = c.getRoutilityData(),
      items = routility?.items,
      target_key = String(ctx.targetId ?? ""),
      resolved_key = String(resolved_id ?? ""),
      value = 0;
    if (items?.[target_key])
      value = Number(c.getRoutilityValue(ctx.targetId, ctx.name) || 0);
    else if (resolved_key && items?.[resolved_key])
      value = Number(c.getRoutilityValue(resolved_id, ctx.name) || 0);
    else
      value = Number(
        c.getRoutilityValue(ctx.targetId, ctx.name) ||
          c.getRoutilityValue(resolved_id, ctx.name) ||
          0,
      );
    return value > 0 ? value : rap;
  }
  function get_trade_sales_hover_routility_usd(ctx) {
    let target_id = Number(ctx?.target_id || 0),
      target_name = String(ctx?.name || ""),
      item_type = String(ctx?.item_type || "Asset"),
      resolved_id = c.resolveRolimonsItemId(
        target_id,
        target_name,
        "Bundle" === item_type,
      ),
      items = c.getRoutilityData()?.items;
    if (items?.[String(target_id)])
      return Number(c.getUSD(target_id, target_name) || 0);
    if (ctx?.rolimons_id && items?.[String(ctx.rolimons_id)])
      return Number(c.getUSD(ctx.rolimons_id, target_name) || 0);
    if (resolved_id && items?.[String(resolved_id)])
      return Number(c.getUSD(resolved_id, target_name) || 0);
    return Number(
      c.getUSD(target_id, target_name) ||
        c.getUSD(ctx?.rolimons_id, target_name) ||
        c.getUSD(resolved_id, target_name) ||
        0,
    );
  }
  async function usd_side(offer) {
    let pt = c.getPageType();
    if ("details" === pt) {
      let containers = offer.querySelectorAll(".item-card-container");
      let total = 0;
      for (let item of containers)
        total += get_trade_context_usd_value(
          item,
          item.querySelector(".item-card-price"),
        );
      return total;
    }
    // An empty offer is valid, and the React UI dropped the Angular slots, so
    // never waitForElm here — that blocks the whole refresh pass.
    let slots = offer.querySelectorAll(
      '[ng-repeat="slot in offer.slots"], .trade-request-item:not(.blank-item):not(.draggable-border)',
    );
    let total = 0;
    for (let item of slots)
      total += get_trade_context_usd_value(
        item,
        item.querySelector(".item-card-price, .item-value"),
      );
    return total;
  }
  // Robux has no Routility price; same rate as the sales panel's USD estimate.
  const robux_usd_per_1k = 3;
  // [percent, amount, has Robux]
  async function usd_totals() {
    // Until Routility prices load, items count as $0: show no USD yet.
    if (!c.getRoutilityData()?.items) return [!1, NaN, !1];
    let use_post_tax = await get_post_tax_trade_values_enabled();
    let offers = await get_trade_offer_elements();
    if (!offers?.[0] || !offers?.[1]) return [!1, NaN, !1];
    let give_robux = get_trade_offer_robux_total(offers[0]);
    let get_robux = get_trade_offer_robux_total(offers[1]);
    if (use_post_tax) get_robux = Math.round(0.7 * get_robux);
    let left = (await usd_side(offers[0])) + (give_robux / 1000) * robux_usd_per_1k;
    let right = (await usd_side(offers[1])) + (get_robux / 1000) * robux_usd_per_1k;
    if (!Number.isFinite(left) || !Number.isFinite(right)) return [!1, NaN, !1];
    let diff = right - left;
    let pct = get_trade_percent(diff, left);
    return [pct, diff, give_robux > 0 || get_robux > 0];
  }
  // Routility value of an offer's items, without Robux.
  function routility_items_total(offer) {
    let total = 0;
    if ("details" === c.getPageType()) {
      for (let item of offer.querySelectorAll(".item-card-container"))
        total += get_trade_context_routility_value(
          item,
          item.querySelector(".item-card-price"),
        );
      return total;
    }
    let slots = offer.querySelectorAll(
      '[ng-repeat="slot in offer.slots"], .trade-request-item:not(.blank-item):not(.draggable-border)',
    );
    for (let item of slots)
      total += get_trade_context_routility_value(
        item,
        item.querySelector(".item-card-price, .item-value"),
      );
    return total;
  }
  async function routility_value_side(offer, use_post_tax = !1) {
    let total = routility_items_total(offer);
    let robux = get_trade_offer_robux_total(offer);
    if (use_post_tax) robux = Math.round(0.7 * robux);
    return total + (Number.isFinite(robux) ? robux : 0);
  }
  async function routility_value_totals() {
    let use_post_tax = await get_post_tax_trade_values_enabled();
    let offers = await get_trade_offer_elements();
    if (!offers?.[0] || !offers?.[1]) return [!1, NaN];
    let left = await routility_value_side(offers[0], false);
    let right = await routility_value_side(offers[1], use_post_tax);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return [!1, NaN];
    let diff = right - left;
    let pct = get_trade_percent(diff, left);
    return [pct, diff];
  }
  function format_trade_usd_amount(value) {
    return Math.abs(value).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }
  // "Cards" win/loss style (UI tab, the default): a labeled tile per stat with an
  // arrow, on an opaque base so trade page themes can't wash it out. USD is a
  // short pill centered under the tiles. Tones are [gain, loss] per colorblind profile.
  const trade_card_tones = {
    off: [[34, 197, 94], [239, 68, 68]],
    deuteranopia: [[37, 99, 235], [234, 88, 12]],
    protanopia: [[13, 148, 136], [225, 29, 72]],
    tritanopia: [[22, 163, 74], [147, 51, 234]],
    achromatopsia: [[100, 116, 139], [31, 41, 55]],
  };
  function build_trade_win_loss_cards(stats, usd) {
    let dark = "dark" === c.getColorMode(),
      [gain_rgb, loss_rgb] =
        trade_card_tones[
          trade_profit_colorblind_mode ? trade_profit_colorblind_profile : "off"
        ] || trade_card_tones.off,
      mix = (rgb, to, t) =>
        rgb.map((v) => Math.round(v + (to - v) * t)).join(",");
    let tile = ([label, amount, percent, show_percent], wide) => {
      let state = get_trade_profit_state_meta(amount),
        rgb = state.equal ? [100, 116, 139] : state.win ? gain_rgb : loss_rgb,
        tint = rgb.join(","),
        abs =
          "USD" === label
            ? `$${format_trade_usd_amount(amount)}`
            : c.commafy(Math.abs(amount)),
        text = state.equal ? "Even" : `${state.win ? "+" : "-"}${abs}`,
        pct =
          !state.equal && show_percent
            ? ` (${format_trade_percent(percent, !0)}%)`
            : "",
        icon = state.equal
          ? '<path fill="currentColor" d="M2.5 4.8h11V7h-11zm0 4.2h11v2.2h-11z"/>'
          : `<path fill="currentColor" d="M8 1.6 14.4 8.3H10.1v6.1H5.9V8.3H1.6Z"${state.win ? "" : ' transform="rotate(180 8 8)"'}/>`,
        size = wide ? 13 : 15;
      return `<span style="flex:${wide ? "0 0 auto" : "1 1 128px"};min-width:0;box-sizing:border-box;display:flex;flex-direction:${wide ? "row;justify-content:center;padding:6px 14px" : "column;justify-content:center;padding:10px 12px 11px"};align-items:center;gap:${wide ? 9 : 6}px;border-radius:${wide ? 999 : 10}px;border:1px solid rgba(${tint},${dark ? 0.4 : 0.32});background:linear-gradient(180deg,rgba(${tint},${dark ? 0.1 : 0.05}),rgba(${tint},${dark ? 0.2 : 0.12})),${dark ? "#26282b" : "#fff"};color:rgb(${dark ? mix(rgb, 255, 0.42) : mix(rgb, 0, 0.3)});box-shadow:0 1px 2px rgba(0,0,0,${dark ? 0.24 : 0.05});line-height:1;"><span style="font-size:11px;font-weight:700;letter-spacing:.11em;text-transform:uppercase;opacity:.74;">${label}</span><span style="display:inline-flex;align-items:center;gap:6px;font-size:${wide ? 14 : 16}px;font-weight:700;line-height:1.15;white-space:nowrap;font-variant-numeric:tabular-nums;"><svg width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true" style="display:block;flex:0 0 auto;">${icon}</svg><span>${text}${pct}</span></span></span>`;
    };
    let e = document.createElement("div");
    e.style.cssText =
      "display:flex;flex-wrap:wrap;justify-content:center;gap:8px;width:100%;max-width:560px;margin:10px auto 6px;box-sizing:border-box;cursor:default;";
    e.innerHTML =
      stats.map((stat) => tile(stat)).join("") +
      // USD sits on its own line as a short centered pill (full width read as a long bar).
      (usd ? `<span style="flex-basis:100%;height:0;"></span>${tile(usd, !0)}` : "");
    return e;
  }
  function y(
    show_rap,
    rap_amount,
    rap_percent,
    show_rap_percent,
    show_roli_value,
    value_amount,
    value_percent,
    show_value_percent,
    show_rout_value,
    rout_amount,
    rout_percent,
    show_rout_percent,
    show_usd,
    usd_amount,
    usd_percent,
    show_usd_percent,
    cards,
  ) {
    if (cards) {
      let both = show_roli_value && show_rout_value;
      return build_trade_win_loss_cards(
        [
          show_rap && [
            "RAP",
            rap_amount,
            rap_percent,
            show_rap_percent,
          ],
          show_roli_value && [
            both ? "Rolimons" : "Value",
            value_amount,
            value_percent,
            show_value_percent,
          ],
          show_rout_value && [
            both ? "Routility" : "Value",
            rout_amount,
            rout_percent,
            show_rout_percent,
          ],
        ].filter(Boolean),
        show_usd && ["USD", usd_amount, usd_percent, show_usd_percent],
      );
    }
    let dark = "dark" === c.getColorMode(),
      neutral_bg = dark
        ? "rgba(255, 255, 255, 0.12)"
        : "rgba(37, 45, 55, 0.09)",
      neutral_border = dark
        ? "rgba(255, 255, 255, 0.16)"
        : "rgba(37, 45, 55, 0.12)",
      neutral_color = dark
        ? "rgba(248, 250, 252, 0.88)"
        : "rgba(35, 43, 52, 0.82)";
    let palette = get_trade_profit_palette();
    // Chip fills are translucent and tuned for dark pages. On light pages, lay them
    // over a dark base so the white text stays readable.
    let chip_fill = (bg) =>
      dark ? bg : `linear-gradient(${bg},${bg}),#1c1e22`;
    let pack_asset_url = (path) => chrome.runtime.getURL(path),
      rap_icon_url = pack_asset_url("elements/robux.png"),
      roli_icon_url = pack_asset_url("assets/rolimons.png"),
      rout_icon_url = pack_asset_url("assets/routility.png"),
      chip_icon_style =
        "display:block;width:17px;height:17px;object-fit:contain;object-position:center;flex:0 0 auto;filter:drop-shadow(0 1px 2px rgba(0,0,0,0.22));",
      rap_icon = `<img src="${rap_icon_url}" alt="" aria-hidden="true" decoding="async" style="${chip_icon_style}">`,
      roli_icon = `<img src="${roli_icon_url}" alt="" aria-hidden="true" decoding="async" style="${chip_icon_style}">`,
      rout_value_icon = `<img src="${rout_icon_url}" alt="" aria-hidden="true" decoding="async" style="${chip_icon_style}">`,
      usd_icon = `<img src="${rout_icon_url}" alt="" aria-hidden="true" decoding="async" style="display:block;width:16px;height:16px;object-fit:contain;object-position:center;flex:0 0 auto;filter:drop-shadow(0 1px 2px rgba(0,0,0,0.22));">`;
    function chip(
      label,
      amount,
      percent,
      show_percent,
      icon_html,
      prefix,
      source_label,
    ) {
      prefix = prefix || "";
      let format_amount = (v) =>
        "$" === prefix ? format_trade_usd_amount(v) : c.commafy(Math.abs(v));
      let state = get_trade_profit_state_meta(amount),
        equal = state.equal,
        win = state.win,
        background = equal
          ? neutral_bg
          : chip_fill(win ? palette.chip_gain_bg : palette.chip_loss_bg),
        border = equal
          ? neutral_border
          : win
            ? palette.chip_gain_border
            : palette.chip_loss_border,
        color = equal ? neutral_color : palette.chip_text,
        amount_text = equal
          ? "Even"
          : trade_profit_colorblind_mode
            ? `${win ? "Gain" : "Loss"} ${amount > 0 ? "+" : "-"}${prefix}${format_amount(amount)}`
            : `${amount > 0 ? "+" : "-"}${prefix}${format_amount(amount)}`,
        percent_text =
          !equal && show_percent
            ? `(${format_trade_percent(percent, !0)}%)`
            : "",
        value_row = `<span style="display:inline-flex;align-items:center;justify-content:center;gap:5px;line-height:1;height:16px;min-width:0;"><span style="display:inline-flex;align-items:center;height:16px;font-size:15px;font-weight:800;color:${color};line-height:16px;">${amount_text}</span>${percent_text ? `<span style="display:inline-flex;align-items:center;height:16px;font-size:12px;font-weight:800;color:${color};opacity:0.88;line-height:16px;">${percent_text}</span>` : ""}</span>`,
        source_html = source_label
          ? `<span style="display:inline-flex;align-items:center;height:10px;font-size:10px;font-weight:800;color:${equal ? neutral_color : "rgba(255, 255, 255, 0.84)"};letter-spacing:.55px;line-height:10px;text-transform:uppercase;">${source_label}</span>`
          : "";
      return `<span aria-label="${label}" style="min-height:29px;display:inline-flex;align-items:center;justify-content:center;gap:7px;padding:${source_label ? "6px 13px" : "0 12px"};border-radius:8px;background:${background};border:1px solid ${border};box-shadow:inset 0 1px 0 rgba(255,255,255,0.14),0 2px 8px rgba(0,0,0,0.10);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);box-sizing:border-box;color:${color};line-height:1;white-space:nowrap;"><span style="width:17px;height:17px;display:inline-flex;align-items:center;justify-content:center;flex:0 0 17px;">${icon_html}</span><span style="display:inline-flex;${source_label ? "flex-direction:column;align-items:flex-start;justify-content:center;gap:2px;" : "align-items:center;justify-content:center;"}line-height:1;min-width:0;">${source_html}${value_row}</span></span>`;
    }
    let stacked = show_usd || (show_roli_value && show_rout_value);
    let e = document.createElement("div");
    (e.style.minHeight = "30px"),
      (e.style.width = "auto"),
      (e.style.maxWidth = "100%"),
      (e.style.margin = "0 auto"),
      (e.style.boxSizing = "border-box"),
      (e.style.background = "transparent"),
      (e.style.border = "0"),
      (e.style.borderRadius = "0"),
      (e.style.boxShadow = "none"),
      (e.style.alignItems = "center"),
      (e.style.padding = "0"),
      (e.style.cursor = "default"),
      (e.style.display = "inline-flex"),
      (e.style.justifyContent = "center"),
      (e.style.flexDirection = stacked ? "column" : "row"),
      (e.style.gap = stacked ? "6px" : "8px"),
      (e.style.letterSpacing = "0"),
      (e.style.whiteSpace = stacked ? "normal" : "nowrap"),
      (e.style.flexWrap = "nowrap");
    let both_values = show_roli_value && show_rout_value;
    let value_chips = `${show_roli_value ? chip(both_values ? "Rolimons Value" : "Value", value_amount, value_percent, show_value_percent, roli_icon) : ""}${show_rout_value ? chip(both_values ? "Routility Value" : "Value", rout_amount, rout_percent, show_rout_percent, rout_value_icon) : ""}`;
    let top_row = `${show_rap ? chip("RAP", rap_amount, rap_percent, show_rap_percent, rap_icon) : ""}${value_chips}`;
    return (
      (e.innerHTML = show_usd
        ? `<span style="display:inline-flex;align-items:center;justify-content:center;gap:8px;white-space:nowrap;flex-wrap:wrap;">${top_row}</span><span style="display:inline-flex;align-items:center;justify-content:center;">${chip("USD", usd_amount, usd_percent, show_usd_percent, usd_icon, "$")}</span>`
        : both_values
          ? `<span style="display:inline-flex;align-items:center;justify-content:center;gap:8px;white-space:nowrap;flex-wrap:wrap;">${top_row}</span>`
          : top_row),
      e
    );
  }
  function h() {
    clear_trade_win_loss_detail_mount();
    clear_trade_win_loss_send_mount();
    let row = document.getElementById("winLossStatsContainer");
    row && (c.destroyTooltips(row), row.remove());
  }
  async function get_trade_offer_value_totals(e) {
    if (!(e instanceof Element)) return null;
    if (
      e.classList.contains("trade-list-detail-offer") ||
      e.querySelector(".item-card-container")
    )
      return await c.calculateValueTotalDetails(e, !0);
    if (
      e.classList.contains("trade-request-window-offer") ||
      e.querySelector('[ng-repeat="slot in offer.slots"], [name="robux"]')
    )
      return await c.calculateValueTotalSendOrCounter(e, !0);
    return null;
  }
  async function v(e, use_post_tax = !1) {
    let totals = await get_trade_offer_value_totals(e);
    return Array.isArray(totals)
      ? c.apply_trade_difference_total(totals[0], totals[1], use_post_tax)
      : void 0;
  }
  var c = (s("eFyFE"), s("eFyFE"), s("eFyFE")),
    x = {};
  (n = x),
    (a = (e) => {
      var t,
        r,
        n,
        a,
        o = (e, t) => {
          if (e === C) return C;
          var r = e.target,
            n = r.length,
            a = e._indexes;
          a = a.slice(0, a.len).sort((e, t) => e - t);
          for (var o = "", i = 0, l = 0, s = !1, e = [], d = 0; d < n; ++d) {
            var c = r[d];
            if (a[l] === d) {
              if ((++l, s || ((s = !0), e.push(o), (o = "")), l === a.length)) {
                (o += c), e.push(t(o, i++)), (o = ""), e.push(r.substr(d + 1));
                break;
              }
            } else s && ((s = !1), e.push(t(o, i++)), (o = ""));
            o += c;
          }
          return e;
        },
        i = (e) => {
          "string" != typeof e && (e = "");
          var t = p(e);
          return {
            target: e,
            _targetLower: t._lower,
            _targetLowerCodes: t.lowerCodes,
            _nextBeginningIndexes: C,
            _bitflags: t.bitflags,
            score: C,
            _indexes: [0],
            obj: C,
          };
        },
        l = (e) => {
          "string" != typeof e && (e = "");
          var t = p((e = e.trim())),
            r = [];
          if (t.containsSpace) {
            var n = e.split(/\s+/);
            n = [...new Set(n)];
            for (var a = 0; a < n.length; a++)
              if ("" !== n[a]) {
                var o = p(n[a]);
                r.push({
                  lowerCodes: o.lowerCodes,
                  _lower: n[a].toLowerCase(),
                  containsSpace: !1,
                });
              }
          }
          return {
            lowerCodes: t.lowerCodes,
            bitflags: t.bitflags,
            containsSpace: t.containsSpace,
            _lower: t._lower,
            spaceSearches: r,
          };
        },
        s = (e) => {
          if (e.length > 999) return i(e);
          var t = y.get(e);
          return void 0 !== t || ((t = i(e)), y.set(e, t)), t;
        },
        d = (e) => {
          if (e.length > 999) return l(e);
          var t = h.get(e);
          return void 0 !== t || ((t = l(e)), h.set(e, t)), t;
        },
        c = (e, t, r) => {
          var n = [];
          n.total = t.length;
          var a = (r && r.limit) || S;
          if (r && r.key)
            for (var o = 0; o < t.length; o++) {
              var i = t[o],
                l = w(i, r.key);
              if (l) {
                E(l) || (l = s(l)), (l.score = k), (l._indexes.len = 0);
                var d = l;
                if (
                  ((d = {
                    target: d.target,
                    _targetLower: "",
                    _targetLowerCodes: C,
                    _nextBeginningIndexes: C,
                    _bitflags: 0,
                    score: l.score,
                    _indexes: C,
                    obj: i,
                  }),
                  n.push(d),
                  n.length >= a)
                )
                  break;
              }
            }
          else if (r && r.keys)
            for (var o = 0; o < t.length; o++) {
              for (
                var i = t[o], c = Array(r.keys.length), u = r.keys.length - 1;
                u >= 0;
                --u
              ) {
                var l = w(i, r.keys[u]);
                if (!l) {
                  c[u] = C;
                  continue;
                }
                E(l) || (l = s(l)),
                  (l.score = k),
                  (l._indexes.len = 0),
                  (c[u] = l);
              }
              if (((c.obj = i), (c.score = k), n.push(c), n.length >= a)) break;
            }
          else
            for (var o = 0; o < t.length; o++) {
              var l = t[o];
              if (
                l &&
                (E(l) || (l = s(l)),
                (l.score = k),
                (l._indexes.len = 0),
                n.push(l),
                n.length >= a)
              )
                break;
            }
          return n;
        },
        u = (e, t, r = !1) => {
          if (!1 === r && e.containsSpace) return m(e, t);
          for (
            var n = e._lower,
              a = e.lowerCodes,
              o = a[0],
              i = t._targetLowerCodes,
              l = a.length,
              s = i.length,
              d = 0,
              c = 0,
              u = 0;
            ;

          ) {
            var p = o === i[c];
            if (p) {
              if (((v[u++] = c), ++d === l)) break;
              o = a[d];
            }
            if (++c >= s) return C;
          }
          var d = 0,
            f = !1,
            y = 0,
            h = t._nextBeginningIndexes;
          h === C && (h = t._nextBeginningIndexes = g(t.target));
          var b = 0;
          if ((c = 0 === v[0] ? 0 : h[v[0] - 1]) !== s)
            for (;;)
              if (c >= s) {
                if (d <= 0 || ++b > 200) break;
                --d, (c = h[x[--y]]);
              } else {
                var p = a[d] === i[c];
                if (p) {
                  if (((x[y++] = c), ++d === l)) {
                    f = !0;
                    break;
                  }
                  ++c;
                } else c = h[c];
              }
          var w = t._targetLower.indexOf(n, v[0]),
            E = ~w;
          if (E && !f) for (var S = 0; S < u; ++S) v[S] = w + S;
          var k = !1;
          if ((E && (k = t._nextBeginningIndexes[w - 1] === w), f))
            var T = x,
              I = y;
          else
            var T = v,
              I = u;
          for (var q = 0, B = 0, S = 1; S < l; ++S)
            T[S] - T[S - 1] != 1 && ((q -= T[S]), ++B);
          if (
            ((q -= (12 + (T[l - 1] - T[0] - (l - 1))) * B),
            0 !== T[0] && (q -= T[0] * T[0] * 0.2),
            f)
          ) {
            for (var A = 1, S = h[0]; S < s; S = h[S]) ++A;
            A > 24 && (q *= (A - 24) * 10);
          } else q *= 1e3;
          E && (q /= 1 + l * l * 1),
            k && (q /= 1 + l * l * 1),
            (q -= s - l),
            (t.score = q);
          for (var S = 0; S < I; ++S) t._indexes[S] = T[S];
          return (t._indexes.len = I), t;
        },
        m = (e, t) => {
          for (
            var r = new Set(), n = 0, a = C, o = 0, i = e.spaceSearches, l = 0;
            l < i.length;
            ++l
          ) {
            if ((a = u(i[l], t)) === C) return C;
            (n += a.score),
              a._indexes[0] < o && (n -= o - a._indexes[0]),
              (o = a._indexes[0]);
            for (var s = 0; s < a._indexes.len; ++s) r.add(a._indexes[s]);
          }
          var d = u(e, t, !0);
          if (d !== C && d.score > n) return d;
          a.score = n;
          var l = 0;
          for (let e of r) a._indexes[l++] = e;
          return (a._indexes.len = l), a;
        },
        p = (e) => {
          for (
            var t = e.length, r = e.toLowerCase(), n = [], a = 0, o = !1, i = 0;
            i < t;
            ++i
          ) {
            var l = (n[i] = r.charCodeAt(i));
            if (32 === l) {
              o = !0;
              continue;
            }
            a |=
              1 <<
              (l >= 97 && l <= 122
                ? l - 97
                : l >= 48 && l <= 57
                  ? 26
                  : l <= 127
                    ? 30
                    : 31);
          }
          return { lowerCodes: n, bitflags: a, containsSpace: o, _lower: r };
        },
        f = (e) => {
          for (
            var t = e.length, r = [], n = 0, a = !1, o = !1, i = 0;
            i < t;
            ++i
          ) {
            var l = e.charCodeAt(i),
              s = l >= 65 && l <= 90,
              d = s || (l >= 97 && l <= 122) || (l >= 48 && l <= 57),
              c = (s && !a) || !o || !d;
            (a = s), (o = d), c && (r[n++] = i);
          }
          return r;
        },
        g = (e) => {
          for (
            var t = e.length, r = f(e), n = [], a = r[0], o = 0, i = 0;
            i < t;
            ++i
          )
            a > i ? (n[i] = a) : ((a = r[++o]), (n[i] = void 0 === a ? t : a));
          return n;
        },
        y = new Map(),
        h = new Map(),
        v = [],
        x = [],
        b = (e) => {
          for (var t = k, r = e.length, n = 0; n < r; ++n) {
            var a = e[n];
            if (a !== C) {
              var o = a.score;
              o > t && (t = o);
            }
          }
          return t === k ? C : t;
        },
        w = (e, t) => {
          var r = e[t];
          if (void 0 !== r) return r;
          var n = t;
          Array.isArray(t) || (n = t.split("."));
          for (var a = n.length, o = -1; e && ++o < a; ) e = e[n[o]];
          return e;
        },
        E = (e) => "object" == typeof e,
        S = 1 / 0,
        k = -1 / 0,
        T = [];
      T.total = 0;
      var C = null,
        I =
          ((t = []),
          (r = 0),
          (n = {}),
          (a = (e) => {
            for (var n = 0, a = t[n], o = 1; o < r; ) {
              var i = o + 1;
              (n = o),
                i < r && t[i].score < t[o].score && (n = i),
                (t[(n - 1) >> 1] = t[n]),
                (o = 1 + (n << 1));
            }
            for (
              var l = (n - 1) >> 1;
              n > 0 && a.score < t[l].score;
              l = ((n = l) - 1) >> 1
            )
              t[n] = t[l];
            t[n] = a;
          }),
          (n.add = (e) => {
            var n = r;
            t[r++] = e;
            for (
              var a = (n - 1) >> 1;
              n > 0 && e.score < t[a].score;
              a = ((n = a) - 1) >> 1
            )
              t[n] = t[a];
            t[n] = e;
          }),
          (n.poll = (e) => {
            if (0 !== r) {
              var n = t[0];
              return (t[0] = t[--r]), a(), n;
            }
          }),
          (n.peek = (e) => {
            if (0 !== r) return t[0];
          }),
          (n.replaceTop = (e) => {
            (t[0] = e), a();
          }),
          n);
      return {
        single: (e, t) => {
          if ("farzher" == e)
            return {
              target: "farzher was here (^-^*)/",
              score: 0,
              _indexes: [0],
            };
          if (!e || !t) return C;
          var r = d(e);
          E(t) || (t = s(t));
          var n = r.bitflags;
          return (n & t._bitflags) !== n ? C : u(r, t);
        },
        go: (e, t, r) => {
          if ("farzher" == e)
            return [
              {
                target: "farzher was here (^-^*)/",
                score: 0,
                _indexes: [0],
                obj: t ? t[0] : C,
              },
            ];
          if (!e) return r && r.all ? c(e, t, r) : T;
          var n = d(e),
            a = n.bitflags;
          n.containsSpace;
          var o = (r && r.threshold) || k,
            i = (r && r.limit) || S,
            l = 0,
            m = 0,
            p = t.length;
          if (r && r.key)
            for (var f = r.key, g = 0; g < p; ++g) {
              var y = t[g],
                h = w(y, f);
              if (h && (E(h) || (h = s(h)), (a & h._bitflags) === a)) {
                var v = u(n, h);
                v !== C &&
                  !(v.score < o) &&
                  ((v = {
                    target: v.target,
                    _targetLower: "",
                    _targetLowerCodes: C,
                    _nextBeginningIndexes: C,
                    _bitflags: 0,
                    score: v.score,
                    _indexes: v._indexes,
                    obj: y,
                  }),
                  l < i
                    ? (I.add(v), ++l)
                    : (++m, v.score > I.peek().score && I.replaceTop(v)));
              }
            }
          else if (r && r.keys)
            for (
              var x = r.scoreFn || b, q = r.keys, B = q.length, g = 0;
              g < p;
              ++g
            ) {
              for (var y = t[g], A = Array(B), L = 0; L < B; ++L) {
                var f = q[L],
                  h = w(y, f);
                if (!h) {
                  A[L] = C;
                  continue;
                }
                E(h) || (h = s(h)),
                  (a & h._bitflags) !== a ? (A[L] = C) : (A[L] = u(n, h));
              }
              A.obj = y;
              var N = x(A);
              N !== C &&
                !(N < o) &&
                ((A.score = N),
                l < i
                  ? (I.add(A), ++l)
                  : (++m, N > I.peek().score && I.replaceTop(A)));
            }
          else
            for (var g = 0; g < p; ++g) {
              var h = t[g];
              if (h && (E(h) || (h = s(h)), (a & h._bitflags) === a)) {
                var v = u(n, h);
                v !== C &&
                  !(v.score < o) &&
                  (l < i
                    ? (I.add(v), ++l)
                    : (++m, v.score > I.peek().score && I.replaceTop(v)));
              }
            }
          if (0 === l) return T;
          for (var F = Array(l), g = l - 1; g >= 0; --g) F[g] = I.poll();
          return (F.total = l + m), F;
        },
        highlight: (e, t, r) => {
          if ("function" == typeof t) return o(e, t);
          if (e === C) return C;
          void 0 === t && (t = "<b>"), void 0 === r && (r = "</b>");
          var n = "",
            a = 0,
            i = !1,
            l = e.target,
            s = l.length,
            d = e._indexes;
          d = d.slice(0, d.len).sort((e, t) => e - t);
          for (var c = 0; c < s; ++c) {
            var u = l[c];
            if (d[a] === c) {
              if ((++a, i || ((i = !0), (n += t)), a === d.length)) {
                n += u + r + l.substr(c + 1);
                break;
              }
            } else i && ((i = !1), (n += r));
            n += u;
          }
          return n;
        },
        prepare: i,
        indexes: (e) =>
          e._indexes.slice(0, e._indexes.len).sort((e, t) => e - t),
        cleanup: () => {
          y.clear(), h.clear(), (v = []), (x = []);
        },
      };
    }),
    "function" == typeof define && define.amd
      ? define([], a)
      : x
        ? (x = a())
        : (n.fuzzysort = a());
  let b = {};
  // search inventory per user: absent -> loading -> fresh (5 min) | partial (30 s) -> expired (next search refetches); a reload bumps the generation
  let search_inv_cache = {};
  let search_inv_cache_at = {};
  let search_inv_cache_gen = 0;
  const search_inv_cache_ttl_ms = 5 * 60 * 1000;
  // Incomplete scans (429/5xx) are cached back-dated so they expire after this short ttl.
  const search_inv_partial_ttl_ms = 30 * 1000;
  let search_inst_cache = {};
  let search_thumb_cache = {};
  const search_inv_cache_max_users = 4;
  const search_inst_cache_max_entries = 3000;
  const search_inst_cache_trim_count = 400;
  const search_thumb_cache_max_entries = 2500;
  const search_thumb_cache_trim_count = 400;

  function trim_cache_object(cache, max_entries, trim_count = 200) {
    let keys = Object.keys(cache);
    if (keys.length <= max_entries) return;
    let remove = Math.min(trim_count, keys.length - max_entries);
    for (let i = 0; i < remove; i++) delete cache[keys[i]];
  }

  function trim_search_inv_cache() {
    let user_keys = Object.keys(search_inv_cache).filter(
      (key) => !key.endsWith("_loading"),
    );
    while (user_keys.length > search_inv_cache_max_users) {
      let oldest = user_keys.shift();
      delete search_inv_cache[oldest];
      delete search_inv_cache[oldest + "_loading"];
      user_keys = Object.keys(search_inv_cache).filter(
        (key) => !key.endsWith("_loading"),
      );
    }
  }

  function clear_trade_search_caches() {
    search_inv_cache_gen++;
    for (let key of Object.keys(search_inv_cache)) delete search_inv_cache[key];
    search_inv_cache_at = {};
    for (let key of Object.keys(search_inst_cache)) delete search_inst_cache[key];
    for (let key of Object.keys(search_thumb_cache)) delete search_thumb_cache[key];
  }

  function normalize_trade_search_text(value) {
    return String(value ?? "")
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[#,()\-:'"`._/\\]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  function compact_trade_search_text(value) {
    return normalize_trade_search_text(value).replace(/\s+/g, "");
  }
  function is_trade_search_subsequence(query, text) {
    let e = compact_trade_search_text(query),
      t = compact_trade_search_text(text);
    if (!e || !t) return !1;
    let r = 0;
    for (let n = 0; n < t.length && r < e.length; n++) t[n] === e[r] && r++;
    return r === e.length;
  }
  function parse_trade_search_demand_filter(value) {
    let e = compact_trade_search_text(value);
    if (!e) return null;
    if (/^-?\d+$/.test(e)) {
      let t = parseInt(e, 10);
      return { min: t, max: t, label: t < 0 ? "No Demand" : `Demand ${t}` };
    }
    switch (e) {
      case "none":
      case "nodemand":
      case "na":
        return { min: -1, max: -1, label: "No Demand" };
      case "terrible":
      case "worst":
        return { min: 0, max: 0, label: "Terrible Demand" };
      case "low":
        return { min: 1, max: 1, label: "Low Demand" };
      case "normal":
      case "medium":
      case "mid":
      case "good":
      case "decent":
        return { min: 2, max: 2, label: "Normal Demand" };
      case "high":
        return { min: 3, max: 3, label: "High Demand" };
      case "highplus":
      case "strong":
        return { min: 3, max: 4, label: "High+ Demand" };
      case "amazing":
        return { min: 4, max: 4, label: "Amazing Demand" };
      default:
        return null;
    }
  }
  function parse_trade_search_number_value(value) {
    let e = String(value ?? "")
      .toLowerCase()
      .trim()
      .replace(/,/g, "")
      .replace(/^#+/, "");
    if (!e) return NaN;
    let t = 1;
    if (e.endsWith("k")) (t = 1e3), (e = e.slice(0, -1));
    else if (e.endsWith("m")) (t = 1e6), (e = e.slice(0, -1));
    else if (e.endsWith("b")) (t = 1e9), (e = e.slice(0, -1));
    if (!/^-?\d+(?:\.\d+)?$/.test(e)) return NaN;
    let r = Math.round(parseFloat(e) * t);
    return Number.isFinite(r) ? r : NaN;
  }
  function parse_trade_search_numeric_range(op, value) {
    let e = parse_trade_search_number_value(value);
    if (!Number.isFinite(e)) return null;
    switch (op) {
      case ">":
        return { min: e + 1, max: Infinity };
      case ">=":
        return { min: e, max: Infinity };
      case "<":
        return { min: -Infinity, max: e - 1 };
      case "<=":
        return { min: -Infinity, max: e };
      default:
        return { min: e, max: e };
    }
  }
  function parse_trade_search_spaced_operator_value(tokens, idx) {
    let next = String(tokens?.[idx + 1] ?? "").trim(),
      after = String(tokens?.[idx + 2] ?? "").trim();
    if (!next) return null;
    let combined = next.match(/^(<=|>=|=|:|<|>)(.+)$/);
    if (combined && combined[2])
      return { op: combined[1], value: combined[2], consumed: 1 };
    if (/^(<=|>=|=|:|<|>)$/.test(next) && after)
      return { op: next, value: after, consumed: 2 };
    return null;
  }
  function parse_trade_search_spaced_filter_value(tokens, idx) {
    let next = String(tokens?.[idx + 1] ?? "").trim(),
      after = String(tokens?.[idx + 2] ?? "").trim();
    if (!next) return null;
    let prefixed = next.match(/^(?:=|:)(.+)$/);
    if (prefixed && prefixed[1]) return { value: prefixed[1], consumed: 1 };
    if (/^(?:=|:)$/.test(next) && after) return { value: after, consumed: 2 };
    return { value: next, consumed: 1 };
  }
  function parse_trade_search_spaced_numeric_filter(tokens, idx) {
    let parsed = parse_trade_search_spaced_operator_value(tokens, idx);
    if (!parsed) return null;
    let range = parse_trade_search_numeric_range(parsed.op, parsed.value);
    return range ? { range, consumed: parsed.consumed } : null;
  }
  function is_trade_search_number_in_range(value, range) {
    let e = Number(value);
    return (
      !!range &&
      Number.isFinite(e) &&
      e >= (range.min ?? -Infinity) &&
      e <= (range.max ?? Infinity)
    );
  }
  function get_trade_search_demand_label(value) {
    switch (Number(value)) {
      case 0:
        return "Terrible";
      case 1:
        return "Low";
      case 2:
        return "Normal";
      case 3:
        return "High";
      case 4:
        return "Amazing";
      default:
        return "No";
    }
  }
  function trade_sales_hover_demand_value_class(label) {
    switch (String(label || "").toLowerCase()) {
      case "terrible":
        return "is-terrible";
      case "low":
        return "is-low";
      case "normal":
        return "is-normal";
      case "good":
        return "is-good";
      case "high":
        return "is-high";
      case "amazing":
        return "is-amazing";
      default:
        return "is-none";
    }
  }
  function get_trade_search_item_meta(item) {
    let tid =
      item?.targetId ??
      item?.itemTarget?.targetId ??
      item?.assetId ??
      item?.itemId ??
      0;
    let e = `${item?.collectibleItemInstanceId || ""}:${tid}:${item?.name || item?.itemName || ""}:${item?.rap || item?.recentAveragePrice || 0}`;
    if (item?.__nteSearchMeta && item.__nteSearchMetaKey === e)
      return item.__nteSearchMeta;
    let item_name = item?.name || item?.itemName || "",
      is_bundle_item =
        item?.itemType === "Bundle" || item?.itemTarget?.itemType === "Bundle",
      items_data = c.getRolimonsData(),
      t = c.resolveRolimonsItemId(tid, item_name, is_bundle_item),
      r =
        typeof RolimonsItemDetails !== "undefined" &&
        RolimonsItemDetails.find_item_row
          ? RolimonsItemDetails.find_item_row(items_data, {
              rolimonsId: t,
              robloxId: tid,
              name: item_name,
              isBundle: is_bundle_item,
            })
          : null != t
            ? items_data?.items?.[String(t)]
            : null,
      n = normalize_trade_search_text(item_name),
      a = n.split(" ").filter(Boolean),
      o = a.join(""),
      i = a.map((e) => e[0] || "").join(""),
      l = compact_trade_search_text(Array.isArray(r) ? r[1] : ""),
      s = Array.isArray(r) && Number(r[3]) >= 0,
      d =
        typeof RolimonsItemDetails !== "undefined" &&
        RolimonsItemDetails.get_item_demand
          ? RolimonsItemDetails.get_item_demand(r)
          : Array.isArray(r)
            ? Number(r[5])
            : -1,
      u = Array.isArray(r) ? Number(r[6]) : -1,
      m = {
        rolimonsId: t,
        rolData: r,
        normalizedName: n,
        compactName: o,
        words: a,
        initials: i,
        acronym: l,
        hasValue: s,
        demand: d,
        demandLabel: get_trade_search_demand_label(d),
        trend: u,
        isProjected: 1 === r?.[7],
        isHyped:
          typeof RolimonsItemDetails !== "undefined" &&
          RolimonsItemDetails.is_item_hyped
            ? RolimonsItemDetails.is_item_hyped(r)
            : 1 === r?.[8] && 1 !== r?.[9],
        isRare:
          typeof RolimonsItemDetails !== "undefined" &&
          RolimonsItemDetails.is_item_rare
            ? RolimonsItemDetails.is_item_rare(r)
            : 1 === r?.[9] || (1 === r?.[8] && r && r.length < 11),
        value: c.getValueOrRAP(
          tid,
          item?.name || item?.itemName,
          item?.rap ?? item?.recentAveragePrice,
        ),
      };
    return (
      item &&
        ((item.__nteSearchMetaKey = e),
        (item.__nteSearchMeta = m),
        (item.rolimonsId = t)),
      m
    );
  }
  const trade_rap_signal_value_ladder = (() => {
    let steps = [4e3, 4500];
    for (let value = 5e3; value <= 16e3; value += 1e3) steps.push(value);
    for (let value = 18e3; value <= 32e3; value += 2e3) steps.push(value);
    steps.push(35e3, 38e3, 4e4, 42e3, 45e3, 48e3, 5e4);
    for (let value = 55e3; value <= 1e5; value += 5e3) steps.push(value);
    let next = Object.create(null),
      prev = Object.create(null),
      index = Object.create(null);
    for (let i = 0; i < steps.length; i++) {
      let value = steps[i];
      index[value] = i;
      i > 0 && (prev[value] = steps[i - 1]);
      i < steps.length - 1 && (next[value] = steps[i + 1]);
    }
    return { steps, next, prev, index };
  })();
  function get_trade_rap_signal_supported_value(rap) {
    let value = parseInt(rap ?? 0, 10),
      steps = trade_rap_signal_value_ladder.steps;
    if (!Number.isFinite(value) || value < 1 || !steps.length) return 0;
    if (value < steps[0]) return steps[0];
    for (let i = steps.length - 1; i >= 0; i--)
      if (value >= steps[i])
        return trade_rap_signal_value_ladder.next[steps[i]] || steps[i];
    return steps[0];
  }
  function get_trade_rap_signal_info(ctx) {
    let rap = parseInt(ctx?.rap ?? 0, 10),
      value = parseInt(ctx?.value ?? 0, 10),
      demand_label = String(ctx?.demand_label || ctx?.demandLabel || "")
        .trim()
        .toLowerCase(),
      hold_floor = trade_rap_signal_value_ladder.prev[value] || 0;
    if (
      !ctx?.has_value ||
      !Number.isFinite(rap) ||
      rap < 1 ||
      !Number.isFinite(value) ||
      value < 4e3 ||
      value >= 1e5 ||
      (!trade_rap_signal_value_ladder.next[value] && !hold_floor)
    )
      return null;
    if (ctx?.is_projected || ctx?.isProjected) return null;
    if ("terrible" === demand_label) return null;
    let target_value = get_trade_rap_signal_supported_value(rap),
      value_tier = trade_rap_signal_value_ladder.index[value],
      target_tier = trade_rap_signal_value_ladder.index[target_value];
    if (
      !Number.isFinite(value_tier) ||
      !Number.isFinite(target_tier) ||
      value_tier === target_tier
    )
      return null;
    let tier_delta = target_tier - value_tier;
    if (Math.abs(tier_delta) > 4) return null;
    if (target_value > value)
      return {
        is_over: !0,
        label: "Might Raise",
        badge_class: "good",
        hold_floor,
        target_value,
        over_by: Math.max(rap - value, 0),
        tier_delta,
      };
    if (target_value < value && hold_floor && rap >= hold_floor * 0.98)
      return null;
    if (target_value < value && hold_floor)
      return {
        is_over: !1,
        label: "Might Drop",
        badge_class: "danger",
        hold_floor,
        target_value,
        below_floor_by: Math.max(hold_floor - rap, 0),
        tier_delta,
      };
    return null;
  }
  function get_trade_search_sort_price(item) {
    let meta = get_trade_search_item_meta(item);
    if (meta.hasValue && Number(meta.value) > 0) return Number(meta.value);
    return Number(item?.rap ?? item?.recentAveragePrice ?? 0) || 0;
  }
  function build_trade_search_syntax_help_html(open = !1) {
    let row = (label, chips) =>
      `<div class="nte-sr-syntax-row"><span class="nte-sr-syntax-label">${label}</span><span class="nte-sr-syntax-cmds">${chips}</span></div>`;
    let chip = (text) => `<code>${text}</code>`;
    return `<div class="nte-sr-syntax-panel${open ? " is-open" : ""}">
      <div class="nte-sr-syntax-rows">
        ${row("Everything", chip("all"))}
        ${row("Name", '<span class="nte-sr-syntax-plain">any text</span>')}
        ${row("Value", [chip("value&gt;50k"), chip("value&lt;100k"), chip("value"), chip("valued")].join(""))}
        ${row("RAP", [chip("rap&gt;10k"), chip("rap&lt;50k"), chip("rap")].join(""))}
        ${row("Flags", [chip("rare"), chip("proj"), chip("hold"), chip("offhold")].join(""))}
        ${row("Demand", chip("demand:high"))}
        ${row("More", [chip("id:12345"), chip("bundle")].join(""))}
      </div>
    </div>`;
  }
  function parse_trade_search_query(query) {
    let raw = String(query || "").trim();
    if (/^all$/i.test(raw)) {
      return {
        rawQuery: raw,
        textTerms: [],
        showAll: !0,
        filters: {
          rare: !1,
          projected: !1,
          rapOnly: !1,
          valued: !1,
          onHold: !1,
          offHold: !1,
          serial: !1,
          serialNumber: null,
          hyped: !1,
          itemType: null,
          demand: null,
          valueRange: null,
          rapRange: null,
          targetId: null,
        },
      };
    }
    let e = {
      rawQuery: raw,
      textTerms: [],
      filters: {
        rare: !1,
        projected: !1,
        rapOnly: !1,
        valued: !1,
        onHold: !1,
        offHold: !1,
        serial: !1,
        serialNumber: null,
        hyped: !1,
        itemType: null,
        demand: null,
        valueRange: null,
        rapRange: null,
        targetId: null,
      },
    };
    let tokens = raw.split(/\s+/).filter(Boolean);
    for (let idx = 0; idx < tokens.length; idx++) {
      let t = tokens[idx];
      let r = String(t || "")
          .toLowerCase()
          .trim(),
        n = compact_trade_search_text(t),
        a = r.match(/^demand(?:=|:)(.+)$/),
        i = r.match(/^serial(?:=|:)(.+)$/),
        l = r.match(/^#(\d+)$/),
        s = r.match(/^(?:value|values|val|v)(<=|>=|=|:|<|>)(.+)$/),
        d = r.match(/^(?:rap)(<=|>=|=|:|<|>)(.+)$/),
        u = r.match(/^(?:id|itemid|assetid|targetid)(?:=|:)(.+)$/),
        o = !1;
      if (["value", "values", "val", "v"].includes(n)) {
        let parsed = parse_trade_search_spaced_numeric_filter(tokens, idx);
        if (parsed) {
          e.filters.valueRange = parsed.range;
          idx += parsed.consumed;
          continue;
        }
      } else if (["rap"].includes(n)) {
        let parsed = parse_trade_search_spaced_numeric_filter(tokens, idx);
        if (parsed) {
          e.filters.rapRange = parsed.range;
          idx += parsed.consumed;
          continue;
        }
      } else if (["id", "itemid", "assetid", "targetid"].includes(n)) {
        let parsed = parse_trade_search_spaced_filter_value(tokens, idx),
          value = parse_trade_search_number_value(parsed?.value);
        if (parsed && Number.isFinite(value)) {
          e.filters.targetId = value;
          idx += parsed.consumed;
          continue;
        }
      } else if (["serial", "serials"].includes(n)) {
        let parsed = parse_trade_search_spaced_filter_value(tokens, idx),
          value = parse_trade_search_number_value(parsed?.value);
        if (parsed && Number.isFinite(value)) {
          e.filters.serial = !0;
          e.filters.serialNumber = value;
          idx += parsed.consumed;
          continue;
        }
      } else if (["demand"].includes(n)) {
        let parsed = parse_trade_search_spaced_filter_value(tokens, idx),
          demand = parse_trade_search_demand_filter(parsed?.value);
        if (parsed && demand) {
          e.filters.demand = demand;
          idx += parsed.consumed;
          continue;
        }
      }
      if (l) {
        let m = parse_trade_search_number_value(l[1]);
        Number.isFinite(m) &&
          ((e.filters.serial = !0), (e.filters.serialNumber = m), (o = !0));
      } else if (i) {
        let t = parse_trade_search_number_value(i[1]);
        Number.isFinite(t) &&
          ((e.filters.serial = !0), (e.filters.serialNumber = t), (o = !0));
      } else if (s) {
        let r = parse_trade_search_numeric_range(s[1], s[2]);
        r && ((e.filters.valueRange = r), (o = !0));
      } else if (d) {
        let n = parse_trade_search_numeric_range(d[1], d[2]);
        n && ((e.filters.rapRange = n), (o = !0));
      } else if (u) {
        let a = parse_trade_search_number_value(u[1]);
        Number.isFinite(a) && ((e.filters.targetId = a), (o = !0));
      } else if (a) {
        (e.filters.demand = parse_trade_search_demand_filter(a[1])),
          (o = !!e.filters.demand);
      } else
        ["rare", "rares"].includes(n)
          ? ((e.filters.rare = !0), (o = !0))
          : ["proj", "projs", "projected", "projecteds"].includes(n)
            ? ((e.filters.projected = !0), (o = !0))
            : ["rap", "raps", "raponly", "raponlyitems", "rapitems"].includes(n)
              ? ((e.filters.rapOnly = !0), (o = !0))
              : [
                    "value",
                    "values",
                    "valued",
                    "valueonly",
                    "valuedonly",
                  ].includes(n)
                ? ((e.filters.valued = !0), (o = !0))
                : ["hold", "holds", "onhold", "onholds"].includes(n)
                  ? ((e.filters.onHold = !0), (o = !0))
                  : ["offhold", "offholds"].includes(n)
                    ? ((e.filters.offHold = !0), (o = !0))
                    : ["serial", "serials", "numbered", "numberedonly"].includes(
                        n,
                      )
                    ? ((e.filters.serial = !0), (o = !0))
                    : ["hyped", "hype"].includes(n)
                      ? ((e.filters.hyped = !0), (o = !0))
                      : ["bundle", "bundles"].includes(n)
                        ? ((e.filters.itemType = "Bundle"), (o = !0))
                        : ["asset", "assets"].includes(n) &&
                          ((e.filters.itemType = "Asset"), (o = !0));
      o || (n && e.textTerms.push(n));
    }
    return e;
  }
  function get_trade_search_term_score(meta, term) {
    return !term
      ? 0
      : meta.acronym === term ||
          meta.initials === term ||
          meta.compactName === term
        ? 0
        : meta.acronym && meta.acronym.startsWith(term)
          ? 1
          : meta.initials && meta.initials.startsWith(term)
            ? 1
            : meta.words.some((e) => e.startsWith(term))
              ? 2
              : meta.normalizedName.includes(term)
                ? 3
                : meta.compactName.includes(term)
                  ? 4
                  : term.length <= 4 &&
                      (is_trade_search_subsequence(term, meta.acronym) ||
                        is_trade_search_subsequence(term, meta.initials) ||
                        is_trade_search_subsequence(term, meta.compactName))
                    ? 5
                    : 99;
  }
  function does_trade_search_item_match(item, parsed) {
    if (parsed?.showAll) return !0;
    let e = get_trade_search_item_meta(item),
      t = parsed?.filters || {},
      r = Number(
        item?.targetId ??
          item?.itemTarget?.targetId ??
          item?.assetId ??
          item?.itemId ??
          0,
      ),
      n = Number(item?.rap ?? item?.recentAveragePrice ?? 0),
      a = e.hasValue ? e.value : NaN,
      o = Number(item?.serialNumber);
    if (t.rare && !e.isRare) return !1;
    if (t.projected && !e.isProjected) return !1;
    if (t.rapOnly && e.hasValue) return !1;
    if (t.valued && !e.hasValue) return !1;
    if (t.onHold && !item.isOnHold) return !1;
    if (t.offHold && item.isOnHold) return !1;
    if (t.serial && null == item.serialNumber) return !1;
    if (null != t.serialNumber && o !== t.serialNumber) return !1;
    if (t.hyped && !e.isHyped) return !1;
    if (t.itemType && item.itemType !== t.itemType) return !1;
    if (
      t.demand &&
      !(
        Number.isFinite(e.demand) &&
        e.demand >= t.demand.min &&
        e.demand <= t.demand.max
      )
    )
      return !1;
    if (t.valueRange && !is_trade_search_number_in_range(a, t.valueRange))
      return !1;
    if (t.rapRange && !is_trade_search_number_in_range(n, t.rapRange))
      return !1;
    if (
      null != t.targetId &&
      r !== t.targetId &&
      Number(e.rolimonsId) !== t.targetId
    )
      return !1;
    return parsed.textTerms.every(
      (t) => get_trade_search_term_score(e, t) < 99,
    );
  }
  function get_trade_search_rank(item, parsed) {
    let e = get_trade_search_item_meta(item);
    return parsed.textTerms.length
      ? parsed.textTerms.reduce(
          (t, r) => t + get_trade_search_term_score(e, r),
          0,
        )
      : 50;
  }
  function cache_search_item(item) {
    let inst_id = item?.collectibleItemInstanceId;
    if (inst_id) {
      search_inst_cache[String(inst_id)] = item;
      trim_cache_object(
        search_inst_cache,
        search_inst_cache_max_entries,
        search_inst_cache_trim_count,
      );
    }
    return item;
  }
  function get_cached_search_item_by_inst(inst_id) {
    return inst_id ? search_inst_cache[String(inst_id)] || null : null;
  }
  function get_cached_search_item_from_el(element) {
    if (
      !(element instanceof Element) ||
      "function" != typeof find_collectible_item_instance_id
    )
      return null;
    return get_cached_search_item_by_inst(
      find_collectible_item_instance_id(element),
    );
  }
  function get_trade_el_value_ctx(
    element,
    fallback_target_id = null,
    fallback_name = null,
    fallback_rap = 0,
  ) {
    let cached = get_cached_search_item_from_el(element);
    return {
      targetId: fallback_target_id || cached?.targetId || null,
      name: fallback_name || cached?.name || null,
      rap: fallback_rap || cached?.rap || 0,
      itemType: cached?.itemType || null,
      collectibleItemId: cached?.collectibleItemId || null,
      collectibleItemInstanceId: cached?.collectibleItemInstanceId || null,
    };
  }
  async function fetch_tradable_items(user_id) {
    if (
      search_inv_cache[user_id] &&
      Date.now() - (search_inv_cache_at[user_id] || 0) < search_inv_cache_ttl_ms
    )
      return search_inv_cache[user_id];
    if (search_inv_cache[user_id + "_loading"])
      return search_inv_cache[user_id + "_loading"];
    search_inv_cache[user_id + "_loading"] = (async () => {
      let gen = search_inv_cache_gen;
      let all = [],
        cursor = "",
        is_complete = !1;
      try {
        do {
          let params = new URLSearchParams({
            sortBy: "CreationTime",
            cursor,
            limit: "50",
            sortOrder: "Desc",
          });
          let resp = await fetch(
            `https://trades.roblox.com/v2/users/${user_id}/tradableitems?${params.toString()}`,
            { credentials: "include" },
          );
          if (429 === resp.status || resp.status >= 500) break;
          if (!resp.ok) break;
          let data = await resp.json();
          // A reload discarded this fetch: stop paging and refilling search_inst_cache.
          if (gen !== search_inv_cache_gen) break;
          let page_items = Array.isArray(data?.items)
            ? data.items
            : Array.isArray(data?.data)
              ? data.data
              : [];
          for (let item of page_items) {
            let { instances: _ignored_instances, ...item_base } = item || {};
            let instances =
              Array.isArray(item.instances) && item.instances.length
                ? item.instances
                : [item];
            for (let inst of instances) {
              let target = inst?.itemTarget || item_base.itemTarget || {};
              let norm_item = {
                ...item_base,
                ...(inst || {}),
                itemTarget: {
                  ...(item_base.itemTarget || {}),
                  ...(inst?.itemTarget || {}),
                },
                name:
                  inst?.name ||
                  inst?.itemName ||
                  item_base.name ||
                  item_base.itemName ||
                  "Unknown",
                itemName:
                  inst?.itemName ||
                  inst?.name ||
                  item_base.itemName ||
                  item_base.name ||
                  "Unknown",
                targetId:
                  parseInt(
                    target.targetId ??
                      inst?.targetId ??
                      item_base.targetId ??
                      inst?.assetId ??
                      item_base.assetId ??
                      0,
                    10,
                  ) || 0,
                itemType:
                  target.itemType ||
                  inst?.itemType ||
                  item_base.itemType ||
                  "Asset",
                rap:
                  parseInt(
                    inst?.rap ??
                      inst?.recentAveragePrice ??
                      item_base.rap ??
                      item_base.recentAveragePrice ??
                      0,
                    10,
                  ) || 0,
                recentAveragePrice:
                  parseInt(
                    inst?.recentAveragePrice ??
                      inst?.rap ??
                      item_base.recentAveragePrice ??
                      item_base.rap ??
                      0,
                    10,
                  ) || 0,
                collectibleItemId:
                  item_base.collectibleItemId ||
                  inst?.collectibleItemId ||
                  null,
                collectibleItemInstanceId:
                  inst?.collectibleItemInstanceId ||
                  item_base.collectibleItemInstanceId ||
                  null,
                serialNumber:
                  inst?.serialNumber ?? item_base.serialNumber ?? null,
                originalPrice:
                  inst?.originalPrice ?? item_base.originalPrice ?? null,
                assetStock:
                  parseInt(inst?.assetStock ?? item_base.assetStock ?? 0, 10) ||
                  0,
                isOnHold: !!(inst?.isOnHold ?? item_base.isOnHold),
                userAssetId:
                  parseInt(
                    inst?.userAssetId ??
                      inst?.userAsset?.id ??
                      inst?.userAsset?.userAssetId ??
                      inst?.id ??
                      item_base.userAssetId ??
                      item_base.userAsset?.id ??
                      item_base.userAsset?.userAssetId ??
                      item_base.id ??
                      0,
                    10,
                  ) || 0,
              };
              all.push(norm_item), cache_search_item(norm_item);
            }
          }
          cursor = data.nextPageCursor || "";
          if (!cursor) is_complete = !0;
        } while (cursor);
      } catch (err) {
        console.error("[NRU] Failed to fetch tradable items", err);
      }
      // Readers only look at search_inv_cache, so partial results go there too,
      // back-dated to expire after search_inv_partial_ttl_ms instead of the full ttl.
      // A reload during this fetch cleared the cache: don't cache pre-reload
      // data (or drop a newer fetch's key); its waiters get a post-reload fetch
      // instead of the list it stopped paging.
      if (gen === search_inv_cache_gen) {
        search_inv_cache[user_id] = all;
        search_inv_cache_at[user_id] = is_complete
          ? Date.now()
          : Date.now() - search_inv_cache_ttl_ms + search_inv_partial_ttl_ms;
        trim_search_inv_cache();
        delete search_inv_cache[user_id + "_loading"];
      } else return fetch_tradable_items(user_id);
      "function" == typeof N &&
        c?.getPageType &&
        -1 !== ["details", "sendOrCounter"].indexOf(c.getPageType()) &&
        setTimeout(() => {
          try {
            N();
          } catch {}
        }, 0);
      return all;
    })();
    return search_inv_cache[user_id + "_loading"];
  }
  async function fetch_search_thumbs(items) {
    let needed = items
      .filter((i) => !((i.itemType + ":" + i.targetId) in search_thumb_cache))
      .slice(0, 50);
    if (!needed.length) return !1;
    let asset_ids = needed
      .filter((i) => i.itemType === "Asset")
      .map((i) => i.targetId);
    let bundle_ids = needed
      .filter((i) => i.itemType === "Bundle")
      .map((i) => i.targetId);
    let fetches = [];
    if (asset_ids.length) {
      fetches.push(
        fetch(
          `https://thumbnails.roblox.com/v1/assets?assetIds=${asset_ids.join(",")}&size=110x110&format=Png&isCircular=false`,
          {
            credentials: "include",
          },
        )
          .then((r) => {
            if (!r.ok) throw new Error(`thumbnails ${r.status}`);
            return r.json();
          })
          .then((j) => {
            for (let d of j.data || [])
              search_thumb_cache["Asset:" + d.targetId] = d.imageUrl || "";
            // Ids the API omitted are cached as missing so they are not refetched.
            for (let id of asset_ids)
              ("Asset:" + id) in search_thumb_cache ||
                (search_thumb_cache["Asset:" + id] = "");
          })
          .catch(() => {}),
      );
    }
    if (bundle_ids.length) {
      fetches.push(
        fetch(
          `https://thumbnails.roblox.com/v1/bundles/thumbnails?bundleIds=${bundle_ids.join(",")}&size=150x150&format=Png&isCircular=false`,
          {
            credentials: "include",
          },
        )
          .then((r) => {
            if (!r.ok) throw new Error(`thumbnails ${r.status}`);
            return r.json();
          })
          .then((j) => {
            for (let d of j.data || [])
              search_thumb_cache["Bundle:" + d.targetId] = d.imageUrl || "";
            for (let id of bundle_ids)
              ("Bundle:" + id) in search_thumb_cache ||
                (search_thumb_cache["Bundle:" + id] = "");
          })
          .catch(() => {}),
      );
    }
    await Promise.all(fetches);
    trim_cache_object(
      search_thumb_cache,
      search_thumb_cache_max_entries,
      search_thumb_cache_trim_count,
    );
    return !0;
  }
  function ensure_demand_styles() {
    document.getElementById("nteDemandTierStyles")?.remove();
    document.getElementById("nteDemandTierStylesV2")?.remove();
    document.getElementById("nteDemandTierStylesV3")?.remove();
    document.getElementById("nteDemandTierStylesV4")?.remove();
    if (document.getElementById("nteDemandTierStylesV5")) return;
    let style = document.createElement("style");
    style.id = "nteDemandTierStylesV5";
    style.textContent = `
      .nte-demand-tier{font-weight:800;letter-spacing:.02em;line-height:inherit;display:inline;vertical-align:baseline}
      .nte-demand-tier.is-none{font-weight:700;opacity:.72}
      .nte-demand-tier.is-terrible{color:#fb7185}
      .nte-demand-tier.is-low{color:#f97316}
      .nte-demand-tier.is-normal{color:#fbbf24}
      .nte-demand-tier.is-good{color:#d4f34a}
      .nte-demand-tier.is-high{color:#c5f167;text-shadow:0 0 10px rgba(190,230,90,.28)}
      .nte-demand-tier.is-amazing{color:#34d399;text-shadow:0 0 16px rgba(52,211,153,.4)}
      .light-theme .nte-demand-tier.is-terrible{color:#be123c}
      .light-theme .nte-demand-tier.is-low{color:#c2410c}
      .light-theme .nte-demand-tier.is-normal{color:#a16207}
      .light-theme .nte-demand-tier.is-good{color:#4d7c0f}
      .light-theme .nte-demand-tier.is-high{color:#15803d}
      .light-theme .nte-demand-tier.is-amazing{color:#047857}
      .light-theme .nte-demand-tier.is-none{opacity:1;color:#64748b}
      .light-theme .nte-demand-tier.is-high,.light-theme .nte-demand-tier.is-amazing{text-shadow:none}
      .dark-theme .nte-search-overlay .nte-sr-stats strong.nte-demand-tier.is-terrible{color:#fb7185}
      .dark-theme .nte-search-overlay .nte-sr-stats strong.nte-demand-tier.is-low{color:#f97316}
      .dark-theme .nte-search-overlay .nte-sr-stats strong.nte-demand-tier.is-normal{color:#fbbf24}
      .dark-theme .nte-search-overlay .nte-sr-stats strong.nte-demand-tier.is-good{color:#d4f34a}
      .dark-theme .nte-search-overlay .nte-sr-stats strong.nte-demand-tier.is-high{color:#c5f167}
      .dark-theme .nte-search-overlay .nte-sr-stats strong.nte-demand-tier.is-amazing{color:#34d399}
      .dark-theme .nte-search-overlay .nte-sr-stats strong.nte-demand-tier.is-high{text-shadow:0 0 10px rgba(190,230,90,.24)}
      .dark-theme .nte-search-overlay .nte-sr-stats strong.nte-demand-tier.is-amazing{text-shadow:0 0 12px rgba(52,211,153,.32)}
    `;
    document.head.appendChild(style);
  }
  function ensure_search_styles() {
    ensure_demand_styles();
    let style = document.getElementById("nteSearchOverlayStyle");
    if (!style) {
      style = document.createElement("style");
      style.id = "nteSearchOverlayStyle";
      document.head.appendChild(style);
    }
    if (style.dataset.nteVer === "search-multi-6") return;
    style.dataset.nteVer = "search-multi-6";
    style.textContent = `
      .nte-search-overlay {
        margin-top: 10px; border-radius: 8px; border: 1px solid rgba(0,0,0,0.08);
        background: var(--nte-search-bg, #fff); overflow-y: auto; padding: 6px;
        max-height: 540px; position: relative; z-index: 20;
      }
      .dark-theme .nte-search-overlay { --nte-search-bg: #232527; }
      .light-theme .nte-search-overlay { --nte-search-bg: #fff; }
      .nte-search-overlay .nte-sr-card {
        display: flex; align-items: center; gap: 10px; padding: 8px 10px;
        border-radius: 8px; cursor: pointer; transition: background 100ms;
      }
      .nte-search-overlay .nte-sr-card:hover,
      .nte-search-overlay .nte-sr-card.is-active { background: rgba(59,130,246,0.16); box-shadow: inset 0 0 0 1px rgba(96,165,250,0.45); }
      .nte-search-overlay .nte-sr-card.is-hold,
      .nte-search-overlay .nte-sr-card.is-in-offer,
      .nte-search-overlay .nte-sr-card.is-offer-full { opacity: 0.5; cursor: default; }
      .nte-search-overlay .nte-sr-card.is-hold:hover,
      .nte-search-overlay .nte-sr-card.is-in-offer:hover,
      .nte-search-overlay .nte-sr-card.is-offer-full:hover { background: transparent; }
      .nte-search-overlay .nte-sr-header {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        padding: 6px 8px 10px; border-bottom: 1px solid rgba(128,128,128,0.12); margin-bottom: 4px;
      }
      .nte-search-overlay .nte-sr-summary { font-size: 12px; color: #646a73; }
      .nte-search-overlay .nte-sr-summary strong { color: inherit; font-weight: 800; }
      .nte-search-overlay .nte-sr-header-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}
      .nte-search-overlay .nte-sr-keep-open-btn,
      .nte-search-overlay .nte-sr-syntax-btn{
        flex:0 0 auto;padding:4px 10px;border-radius:999px;border:1px solid rgba(128,128,128,.28);
        background:rgba(128,128,128,.1);color:inherit;font:inherit;font-size:11px;font-weight:700;
        line-height:1.2;cursor:pointer;transition:background .15s,border-color .15s,transform .15s;
      }
      .nte-search-overlay .nte-sr-keep-open-btn:hover{background:rgba(16,185,129,.16);border-color:rgba(16,185,129,.42);transform:translateY(-1px)}
      .nte-search-overlay .nte-sr-keep-open-btn.is-on{background:rgba(16,185,129,.22);border-color:rgba(16,185,129,.55)}
      .nte-search-overlay .nte-sr-syntax-btn:hover{background:rgba(99,102,241,.18);border-color:rgba(99,102,241,.45);transform:translateY(-1px)}
      .nte-search-overlay .nte-sr-syntax-btn.is-open{background:rgba(99,102,241,.22);border-color:rgba(99,102,241,.5)}
      .nte-search-overlay .nte-sr-syntax-panel{
        margin:0 8px 8px;padding:8px 10px;border-radius:8px;
        background:rgba(128,128,128,.06);border:1px solid rgba(128,128,128,.12);
      }
      .nte-search-overlay .nte-sr-syntax-panel:not(.is-open){display:none!important}
      .nte-search-overlay .nte-sr-syntax-panel.is-open{display:block!important}
      .nte-search-overlay .nte-sr-syntax-rows{display:flex;flex-direction:column;gap:5px}
      .nte-search-overlay .nte-sr-syntax-row{
        display:flex;align-items:center;gap:10px;min-height:22px;
      }
      .nte-search-overlay .nte-sr-syntax-label{
        flex:0 0 68px;font-size:10px;font-weight:700;color:#9ca3af;letter-spacing:.02em;
      }
      .nte-search-overlay .nte-sr-syntax-cmds{
        flex:1;min-width:0;display:flex;flex-wrap:wrap;align-items:center;gap:4px;
      }
      .nte-search-overlay .nte-sr-syntax-cmds code{
        padding:2px 7px;border-radius:5px;background:rgba(255,255,255,.08);
        font-size:10px;font-weight:600;line-height:1.3;color:#e8eaed;white-space:nowrap;
      }
      .light-theme .nte-search-overlay .nte-sr-syntax-cmds code{
        background:rgba(0,0,0,.06);color:#1f2937;
      }
      .nte-search-overlay .nte-sr-syntax-plain{font-size:10px;color:#9ca3af}
      .nte-search-overlay .nte-sr-thumb {
        width: 56px; height: 56px; border-radius: 8px; background: rgba(128,128,128,0.12);
        flex-shrink: 0; overflow: hidden; display: flex; align-items: center; justify-content: center;
      }
      .nte-search-overlay .nte-sr-thumb img { width: 100%; height: 100%; object-fit: cover; }
      .nte-search-overlay .nte-sr-info { flex: 1; min-width: 0; }
      .nte-search-overlay .nte-sr-name {
        font-size: 13px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .nte-search-overlay .nte-sr-stats { font-size: 11px; color: #666; margin-top: 2px; }
      .nte-search-overlay .nte-sr-stats strong { color: inherit; font-weight: 800; }
      .dark-theme .nte-search-overlay .nte-sr-name { color: #e8e8e8; }
      .dark-theme .nte-search-overlay .nte-sr-stats { color: #a8a8a8; }
      .dark-theme .nte-search-overlay .nte-sr-stats strong { color: #ccc; }
      .dark-theme .nte-search-overlay .nte-sr-summary { color: #a7abb2; }
      .nte-search-overlay .nte-sr-badge {
        display: inline-block; padding: 2px 6px; border-radius: 4px; font-size: 10px; font-weight: 700;
        margin-left: 6px;
      }
      .nte-search-overlay .nte-sr-badge.hold { background: rgba(255,80,80,0.15); color: #e55; }
      .nte-search-overlay .nte-sr-badge.in-offer { background: rgba(59,130,246,0.15); color: #60a5fa; }
      .nte-search-overlay .nte-sr-badge.offer-full { background: rgba(148,163,184,0.18); color: #94a3b8; }
      .nte-search-overlay .nte-sr-badge.rare { background: rgba(160,80,255,0.15); color: #a050ff; }
      .nte-search-overlay .nte-sr-badge.projected { background: rgba(255,208,91,0.15); color: #d69b00; }
      .nte-search-overlay .nte-sr-badge.rap { background: rgba(67,156,255,0.15); color: #4a9dff; }
      .nte-search-overlay .nte-sr-loading, .nte-search-overlay .nte-sr-empty {
        padding: 18px 12px; text-align: center; color: #888; font-size: 13px;
      }
      .nte-search-overlay .nte-sr-loading strong { color: inherit; font-weight: 800; }
      /* Right-side stack: native filter on top, search under it (same width).
         Do not resize Roblox's foundation combobox - only place our search. */
      .trade-inventory-panel .inventory-panel-header.nte-trade-inv-header{
        display:grid!important;
        grid-template-columns:minmax(0,1fr) 220px;
        grid-template-areas:
          "label dd"
          "label search"
          "label reload";
        align-items:start;
        column-gap:12px;
        row-gap:6px;
      }
      .trade-inventory-panel .inventory-panel-header.nte-trade-inv-header > .inventory-label{
        grid-area:label;
      }
      .trade-inventory-panel .inventory-panel-header.nte-trade-inv-header > .inventory-type-dropdown{
        grid-area:dd;
        width:220px;
        max-width:220px;
        box-sizing:border-box;
      }
      .trade-inventory-panel .inventory-panel-header.nte-trade-inv-header > .nte-trade-search-wrap{
        grid-area:search;
        width:220px;
        min-width:0;
        max-width:220px;
        box-sizing:border-box;
      }
      .trade-inventory-panel .inventory-panel-header.nte-trade-inv-header > .nte-inv-reload-wrap{
        grid-area:reload;
        width:220px;
        margin:0!important;
        padding:0!important;
        justify-content:flex-end;
      }
      .nte-trade-search-wrap{
        position:relative;box-sizing:border-box;
      }
      .nte-trade-search-wrap > div{
        position:relative;display:flex;align-items:center;margin:0;width:100%;box-sizing:border-box;
      }
      .nte-trade-search-wrap .rolimons-search{
        flex:1 1 auto;min-width:0;width:100%;height:40px;margin:0!important;
        padding-right:34px;box-sizing:border-box;
      }
      .nte-trade-search-wrap .rolimons-search-x-button{
        position:absolute!important;right:4px;top:50%;transform:translateY(-50%);
        width:28px!important;height:28px!important;min-width:28px;padding:0!important;margin:0!important;
        border:0!important;background:transparent!important;box-shadow:none!important;
        display:none!important;align-items:center;justify-content:center;flex:0 0 auto!important;
        cursor:pointer;line-height:0;
      }
      .nte-trade-search-wrap .rolimons-search-x-button.is-visible{
        display:flex!important;
      }
      .nte-trade-search-wrap .nte-search-x-icon{
        position:static!important;width:16px!important;height:16px!important;
        display:flex;align-items:center;justify-content:center;pointer-events:none;
      }
      .nte-trade-search-wrap .nte-search-x-icon svg{
        width:16px;height:16px;display:block;
      }
      .nte-trade-search-wrap .rolimons-search-x-button > svg{
        display:none!important;
      }
      .nte-trade-search-wrap .rolimons-search-x-button .nte-search-x-icon svg{
        display:block!important;
      }
      .item-card-container > .nte-thumb-overlay-host {
        position: absolute !important;
        margin: 0 !important;
        padding: 0 !important;
        border: 0 !important;
        box-sizing: border-box !important;
        z-index: 20 !important;
        pointer-events: none !important;
        overflow: visible !important;
        max-width: 160px !important;
        max-height: 160px !important;
      }
      .nte-thumb-overlay-host > .nte-sales-hover-btn,
      .nte-thumb-overlay-host > .nte-rap-signal-btn,
      .nte-thumb-overlay-host > .nte-rolimons-thumb-link {
        pointer-events: auto !important;
      }
      .nte-thumb-overlay-host > .nte-sales-hover-btn,
      .item-card-container .nte-sales-hover-btn,
      .trade-request-item .nte-sales-hover-btn {
        inset: auto !important;
        top: 6px !important;
        left: 6px !important;
        right: auto !important;
        bottom: auto !important;
      }
      .nte-thumb-overlay-host > .nte-rolimons-thumb-link,
      .item-card-container .nte-rolimons-thumb-link:not([data-nte-inline-link="1"]),
      .trade-request-item .nte-rolimons-thumb-link:not([data-nte-inline-link="1"]) {
        inset: auto !important;
        top: auto !important;
        right: 6px !important;
        bottom: 6px !important;
        left: auto !important;
        width: 24px !important;
        height: 24px !important;
      }
      .limited-icon-container[data-nte-uaid-link="1"],
      .limited-hover-target[data-nte-uaid-link="1"],
      .icon-shop-limited[data-nte-uaid-link="1"] {
        cursor: pointer !important;
      }
    `;
  }
  async function w() {
    let r = document
      .querySelector(".trade-row.selected")
      ?.querySelector(".avatar-card-link")?.pathname;
    if (r) {
      let t = parseInt(
        (r = c.removeTwoLetterPath(r)).substring(
          c.nthIndex(r, "/", 2) + 1,
          c.nthIndex(r, "/", 3),
        ),
      );
      t && (e = t);
    }
    if (!(await c.getOption("Trade Window Search")))
      return (
        Array.from(document.getElementsByClassName("rolimons-search")).forEach(
          (e) => {
            (e.closest(".nte-trade-search-wrap") || e.parentElement)?.remove();
          },
        ),
        Array.from(
          document.querySelectorAll(
            ".inventory-type-dropdown, .trade-inventory-panel",
          ),
        ).forEach((e) => {
          delete e.dataset.nteTradeSearchMounted,
            delete e.dataset.nteTradeSearchMounting;
          e.parentElement?.classList?.remove(
            "nte-trade-inv-header-controls",
            "nte-trade-inv-header",
          );
        }),
        Array.from(
          document.querySelectorAll(
            ".nte-trade-inv-header-controls, .nte-trade-inv-header",
          ),
        ).forEach((e) => {
          e.classList.remove(
            "nte-trade-inv-header-controls",
            "nte-trade-inv-header",
          );
        }),
        Array.from(
          document.getElementsByClassName("nte-search-overlay"),
        ).forEach((e) => e.remove()),
        Array.from(
          document.querySelectorAll(
            ".trade-inventory-panel .item-cards, .trade-inventory-panel .pager-holder, .trade-inventory-panel .pager",
          ),
        ).forEach((e) => {
          e.style.removeProperty("display");
        }),
        void 0
      );
  let trade_search_keep_open = !1;
  let trade_search_keep_open_loaded = !1;
  const trade_search_keep_open_key = "trade_search_keep_open";
  async function load_trade_search_keep_open() {
    if (trade_search_keep_open_loaded) return trade_search_keep_open;
    trade_search_keep_open_loaded = !0;
    try {
      let data = await chrome.storage.local.get(trade_search_keep_open_key);
      trade_search_keep_open = !!data?.[trade_search_keep_open_key];
    } catch {}
    return trade_search_keep_open;
  }
  function set_trade_search_keep_open(on) {
    trade_search_keep_open = !!on;
    try {
      chrome.storage.local.set({
        [trade_search_keep_open_key]: trade_search_keep_open,
      });
    } catch {}
    return trade_search_keep_open;
  }

  function find_ready_native_inventory_search_host(panel_el) {
    let host =
      panel_el?.querySelector(".inventory-search input")?.closest(
        ".inventory-search, .inventory-filter-row, .inventory-panel-header",
      ) || null;
    if (host?.querySelector("input")) return host;
    return null;
  }

  async function n(r) {
      let a = r - 1,
        s = "dark" === c.getColorMode() ? "xDark.svg" : "x.svg",
        panel_el = document.getElementsByClassName("trade-inventory-panel")[a],
        u =
          panel_el?.querySelector(".inventory-type-dropdown") ||
          panel_el?.querySelector(
            "button.filter-dropdown-chip[aria-haspopup], .inventory-filter-row > button[aria-haspopup]",
          ),
        native_search_host = find_ready_native_inventory_search_host(panel_el);
      if (!panel_el) return;
      if (!u && !native_search_host) {
        if (panel_el.dataset.nteTradeSearchWaiting === "1") return;
        panel_el.dataset.nteTradeSearchWaiting = "1";
        new MutationObserver((_, obs) => {
          if (
            panel_el.querySelector(
              ".inventory-search input, .inventory-type-dropdown, .inventory-search-toggle, button.filter-dropdown-chip, .inventory-filter-row > button[aria-haspopup]",
            )
          ) {
            delete panel_el.dataset.nteTradeSearchWaiting;
            obs.disconnect();
            n(r);
          }
        }).observe(panel_el, { childList: true, subtree: true });
        return;
      }
      delete panel_el.dataset.nteTradeSearchWaiting;
      if (
        "true" === panel_el.dataset.nteTradeSearchMounted ||
        "true" === panel_el.dataset.nteTradeSearchMounting ||
        "true" === u?.dataset?.nteTradeSearchMounted ||
        "true" === u?.dataset?.nteTradeSearchMounting
      )
        return;
      panel_el.dataset.nteTradeSearchMounting = "true";
      if (u) u.dataset.nteTradeSearchMounting = "true";
      let search_root = panel_el.querySelector(".nte-trade-search-wrap");
      let m =
        search_root?.querySelector(".rolimons-search") ||
        panel_el.querySelector(
          'input[name="inventory-search"], .inventory-search input, .inventory-filter-row input[type="search"]',
        );
      if (m && !search_root)
        search_root = m.closest(".inventory-search") || m.parentElement;
      let d = E();
      let overlay_el = null;
      let search_timer = null;
      let search_syntax_panel_open = !1;
      // chrome.storage rejects once the extension reloads; release the
      // "mounting" flag first or search never mounts on this panel again.
      let release_mount = (err) => {
        mark_search_failed();
        throw err;
      };
      await load_trade_search_keep_open().catch(release_mount);
      let show_values = await c
        .getOption("Values on Trading Window")
        .catch(release_mount);
      let show_rare = await c.getOption("Flag Rare Items").catch(release_mount);
      let show_projected = await c
        .getOption("Flag Projected Items")
        .catch(release_mount);
      let search_pending = !1;
      let search_token = 0;
      let active_bridge_id = "";
      // Last direct toggleItem; cancel can't stop it, so the next add waits.
      let search_toggle_inflight = null;
      let active_status_cleanup = null;
      let search_offer_watch_bound = !1;
      let search_offer_refresh_timer = 0;
      let last_search_q = "";
      let overlay_interact_at = 0;
      let overlay_dismiss_guard_bound = !1;
      function mark_overlay_interact() {
        overlay_interact_at = Date.now();
      }
      function overlay_was_just_used() {
        return Date.now() - overlay_interact_at < 800;
      }
      function bind_overlay_dismiss_guard() {
        if (overlay_dismiss_guard_bound) return;
        overlay_dismiss_guard_bound = !0;
        let mark = (ev) => {
          if (overlay_el?.contains?.(ev.target)) mark_overlay_interact();
        };
        window.addEventListener("pointerdown", mark, true);
        window.addEventListener("mousedown", mark, true);
      }
      function bind_overlay_focus_guard() {
        if (!overlay_el || overlay_el.dataset.nteFocusGuard === "1") return;
        overlay_el.dataset.nteFocusGuard = "1";
        overlay_el.addEventListener("mousedown", (ev) => {
          mark_overlay_interact();
          ev.preventDefault();
          ev.stopPropagation();
        });
      }
      let search_last_offer_sig = "";
      function refresh_search_for_offer_change() {
        if (search_pending) return;
        if (!overlay_el || !document.contains(overlay_el)) return;
        let q = m?.value || last_search_q || "";
        if (!q.trim()) return;
        let user_id = get_side_user_id();
        let items = Array.isArray(search_inv_cache[user_id])
          ? search_inv_cache[user_id]
          : null;
        if (!items) return;
        let sig =
          typeof get_trade_offer_signature === "function"
            ? get_trade_offer_signature()
            : "";
        if (sig && sig === search_last_offer_sig) return;
        search_last_offer_sig = sig;
        render_results(items, q);
      }
      function bind_search_offer_watch() {
        if (search_offer_watch_bound) return;
        let root =
          document.querySelector(".trade-request-window-offers-parent") ||
          document.querySelector(".trade-request-window");
        if (!(root instanceof Element)) return;
        search_offer_watch_bound = !0;
        new MutationObserver((muts) => {
          if (
            overlay_el &&
            muts.every((m) => {
              let t = m.target;
              return (
                t instanceof Node &&
                (overlay_el === t || overlay_el.contains(t))
              );
            })
          )
            return;
          clearTimeout(search_offer_refresh_timer);
          search_offer_refresh_timer = setTimeout(
            refresh_search_for_offer_change,
            80,
          );
        }).observe(root, { childList: !0, subtree: !0 });
      }
      function esc_search(value) {
        return String(value ?? "").replace(
          /[&<>"']/g,
          (e) =>
            ({
              "&": "&amp;",
              "<": "&lt;",
              ">": "&gt;",
              '"': "&quot;",
              "'": "&#39;",
            })[e],
        );
      }
      function get_panel() {
        return document.getElementsByClassName("trade-inventory-panel")[a];
      }
      function get_item_list() {
        let panel = get_panel();
        if (!panel) return null;
        return (
          panel.querySelector(".item-cards") ||
          panel.querySelector(".item-cards-stackable") ||
          panel.querySelector(".item-list") ||
          panel.querySelector(".hlist") ||
          null
        );
      }
      function get_overlay_host() {
        let panel = get_panel(),
          list_el = get_item_list();
        if (!panel) return null;
        return list_el?.parentElement || panel;
      }
      function get_side_user_id() {
        if (1 === r)
          return (
            t ||
            ((t = parseInt(
              document
                .querySelector('meta[name="user-data"]')
                ?.getAttribute("data-userid"),
            )),
            t)
          );
        if (get_side_user_id.memo_path !== window.location.pathname) {
          get_side_user_id.memo_path = window.location.pathname;
          // Only a /users/<id>/ path is authoritative; /trades/<id>/... must never yield the trade id.
          let path_user_id = parseInt(window.location.pathname.match(/users\/(\d+)\//)?.[1]);
          if (path_user_id) e = path_user_id;
        }
        return e || parseInt(get_selected_trade_partner_id(null)) || 0;
      }
      function hide_native_inventory_list() {
        let panel = get_panel();
        if (!panel) return;
        let list_el = get_item_list();
        let pager_el = panel.querySelector(
          ".pager-holder, .trade-inventory-pager",
        );
        if (list_el) list_el.style.display = "none";
        if (pager_el) pager_el.style.display = "none";
        for (let empty of panel.querySelectorAll(".container-empty"))
          empty.style.setProperty("display", "none", "important");
      }
      function show_native_inventory_list() {
        let panel = get_panel();
        if (!panel) return;
        let list_el = get_item_list();
        let pager_el = panel.querySelector(
          ".pager-holder, .trade-inventory-pager",
        );
        if (list_el) list_el.style.removeProperty("display");
        if (pager_el) pager_el.style.removeProperty("display");
        for (let empty of panel.querySelectorAll(".container-empty"))
          empty.style.removeProperty("display");
      }
      function show_overlay(html) {
        ensure_search_styles();
        let panel = get_panel(),
          list_el = get_item_list(),
          overlay_host = get_overlay_host();
        if (!panel || !overlay_host) return;
        if (!overlay_el) {
          overlay_el = document.createElement("div");
          overlay_el.className = "nte-search-overlay";
        }
        if (overlay_el.parentElement !== overlay_host) {
          overlay_el.remove();
          list_el
            ? overlay_host.insertBefore(overlay_el, list_el)
            : overlay_host.appendChild(overlay_el);
        }
        overlay_el.innerHTML = html;
        bind_overlay_focus_guard();
        hide_native_inventory_list();
      }
      function hide_overlay() {
        if (overlay_el) overlay_el.remove();
        overlay_el = null;
        get_panel()
          ?.querySelectorAll(".nte-search-overlay")
          .forEach((el) => el.remove());
        show_native_inventory_list();
      }
      function set_search_busy(is_busy) {
        if (!m) return;
        m.readOnly = !!is_busy;
        m.style.opacity = is_busy ? "0.75" : "";
      }
      function stop_search_status() {
        if ("function" != typeof active_status_cleanup) return;
        try {
          active_status_cleanup();
        } catch {}
        active_status_cleanup = null;
      }
      function is_search_active(token) {
        return !!search_pending && token === search_token;
      }
      function ensure_search_active(token) {
        if (!is_search_active(token)) throw Error("Search cancelled");
      }
      function get_search_per_page() {
        let visible_count = get_visible_cards().length;
        if (12 === visible_count || 10 === visible_count) return visible_count;
        try {
          return window.innerWidth <= 700 ||
            !!window.matchMedia("(hover:none), (pointer:coarse)").matches
            ? 12
            : 10;
        } catch {
          return window.innerWidth <= 700 ? 12 : 10;
        }
      }
      function cancel_search(clear_input = !1) {
        search_pending = !1;
        search_token++;
        stop_search_status();
        let request_id = active_bridge_id;
        active_bridge_id = "";
        request_id &&
          dispatch_custom_trade_bridge_action("cancelRequest", {
            cancel_request_id: request_id,
          }).catch(() => {});
        set_search_busy(!1);
        if (clear_input && m) {
          let desc = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            "value",
          );
          if (desc?.set) desc.set.call(m, "");
          else m.value = "";
        }
      }
      function show_search_status(message) {
        show_overlay(`<div class="nte-sr-loading">${message}</div>`);
      }
      function get_pager_btn(direction) {
        let panel = get_panel();
        if (!panel) return null;
        let react_pager = panel.querySelector(".trade-inventory-pager");
        if (react_pager) {
          return "next" === direction
            ? react_pager.querySelector(
                'button[aria-label="Next"]:not([disabled])',
              ) ||
                react_pager.querySelector(
                  ".btn-generic-right-sm:not([disabled])",
                )
            : react_pager.querySelector(
                'button[aria-label="Back"]:not([disabled]), button[aria-label="Previous"]:not([disabled])',
              ) ||
                react_pager.querySelector(
                  ".btn-generic-left-sm:not([disabled])",
                );
        }
        return panel.querySelector(
          "next" === direction
            ? ".pager-next button, .pager-next .btn-generic-right-sm"
            : ".pager-prev button, .pager-prev .btn-generic-left-sm",
        );
      }
      function get_visible_cards() {
        let panel = get_panel();
        if (!panel) return [];
        let stamped = Array.from(
          panel.querySelectorAll(
            ".item-card-container[data-collectibleiteminstanceid]",
          ),
        );
        if (stamped.length) return stamped;
        return Array.from(panel.querySelectorAll(".item-card-container"));
      }
      function get_page_sig() {
        let cards = get_visible_cards();
        if (!cards.length) return "";
        let first =
            cards[0]?.getAttribute("data-collectibleiteminstanceid") || "",
          last =
            cards[cards.length - 1]?.getAttribute(
              "data-collectibleiteminstanceid",
            ) || "";
        return `${first}|${last}|${cards.length}`;
      }
      function get_page_est() {
        let user_id = get_side_user_id(),
          items = Array.isArray(search_inv_cache[user_id])
            ? search_inv_cache[user_id]
            : [],
          cards = get_visible_cards(),
          per_page = get_search_per_page();
        for (let card of cards) {
          let inst_id = card.getAttribute("data-collectibleiteminstanceid"),
            item_i = items.findIndex(
              (e) =>
                e.collectibleItemInstanceId &&
                e.collectibleItemInstanceId === inst_id,
            );
          if (item_i >= 0) return Math.floor(item_i / per_page) + 1;
        }
        let text =
            get_panel()?.querySelector(
              ".trade-inventory-pager-label, .pager span",
            )?.textContent || "",
          match = text.match(/(\d+)/);
        return match ? parseInt(match[1], 10) || 1 : 1;
      }
      function get_search_page_data(item) {
        let user_id = get_side_user_id(),
          items = Array.isArray(search_inv_cache[user_id])
            ? search_inv_cache[user_id]
            : [],
          item_i = items.findIndex(
            (e) =>
              e.collectibleItemInstanceId &&
              e.collectibleItemInstanceId === item.collectibleItemInstanceId,
          ),
          per_page = get_search_per_page();
        if (item_i < 0) return null;
        let dup_group = items.filter(
            (e) =>
              e.itemType === item.itemType &&
              e.targetId === item.targetId &&
              e.name === item.name,
          ),
          dup_ord =
            dup_group.findIndex(
              (e) =>
                e.collectibleItemInstanceId === item.collectibleItemInstanceId,
            ) + 1;
        return {
          index: item_i,
          targetPage: Math.floor(item_i / per_page) + 1,
          totalPages: Math.max(1, Math.ceil(items.length / per_page)),
          duplicateCount: dup_group.length,
          duplicateOrdinal: dup_ord,
        };
      }
      function build_search_bridge_item(item) {
        return build_custom_trade_bridge_item({
          collectible_item_id: item.collectibleItemId || null,
          collectible_item_instance_id: item.collectibleItemInstanceId || null,
          item_type: item.itemType || "Asset",
          target_id: item.targetId || 0,
          item_name: item.name || "Unknown",
          serial_number: item.serialNumber ?? null,
          original_price: item.originalPrice ?? null,
          recent_average_price: item.rap ?? 0,
          asset_stock: item.assetStock ?? 0,
          is_on_hold: !!item.isOnHold,
        });
      }
      function build_direct_search_item(item) {
        let direct_item = build_search_bridge_item(item),
          user_id = get_side_user_id();
        return {
          ...item,
          ...direct_item,
          id:
            item.id ||
            item.collectibleItemInstanceId ||
            direct_item.collectibleItemInstanceId,
          userId: user_id,
          itemName:
            item.itemName || item.name || direct_item.itemName || "Unknown",
          name:
            item.name ||
            item.itemName ||
            direct_item.name ||
            direct_item.itemName ||
            "Unknown",
          itemType:
            item.itemType ||
            item.itemTarget?.itemType ||
            direct_item.itemType ||
            "Asset",
          targetId:
            parseInt(
              item.targetId ??
                item.itemTarget?.targetId ??
                direct_item.targetId ??
                0,
              10,
            ) || 0,
          recentAveragePrice:
            parseInt(
              item.recentAveragePrice ??
                item.rap ??
                direct_item.recentAveragePrice ??
                0,
              10,
            ) || 0,
          rap:
            parseInt(
              item.rap ?? item.recentAveragePrice ?? direct_item.rap ?? 0,
              10,
            ) || 0,
          isOnHold: !!item.isOnHold,
          userAssetId:
            parseInt(
              item.userAssetId ??
                item.userAsset?.id ??
                item.userAsset?.userAssetId ??
                item.id ??
                direct_item.userAssetId ??
                direct_item.userAsset?.id ??
                direct_item.userAsset?.userAssetId ??
                direct_item.id ??
                0,
              10,
            ) || 0,
        };
      }
      let rendered_results = [],
        active_result_idx = -1;
      let side_offer_instance_ids = new Set();
      function item_offer_key(item) {
        let tid = String(item?.targetId || "").trim();
        if (tid) {
          let type =
            String(item?.itemType || "Asset").toLowerCase() === "bundle"
              ? "bundles"
              : "catalog";
          return type + ":" + tid;
        }
        let name = String(item?.name || "")
          .trim()
          .toLowerCase();
        return name ? "name:" + name : "";
      }
      function count_side_offer_items() {
        let offers = document.querySelectorAll(".trade-request-window-offer");
        let offer = offers[a];
        if (!(offer instanceof Element)) return 0;
        let n = 0;
        for (let el of offer.querySelectorAll(".trade-request-item")) {
          if (
            el.classList.contains("blank-item") ||
            el.classList.contains("draggable-border")
          )
            continue;
          if (
            el.querySelector(
              'a[href*="/catalog/"], a[href*="/bundles/"], .item-name, .thumbnail-2d-container img',
            )
          )
            n++;
        }
        return n;
      }
      function is_side_offer_full() {
        return count_side_offer_items() >= 4;
      }
      function get_side_offer_asset_keys() {
        let keys = [];
        let offers = document.querySelectorAll(".trade-request-window-offer");
        let offer = offers[a];
        if (!(offer instanceof Element)) return keys;
        for (let el of offer.querySelectorAll(".trade-request-item")) {
          if (el.classList.contains("blank-item")) continue;
          let href =
            el.querySelector('a[href*="/catalog/"], a[href*="/bundles/"]')
              ?.getAttribute("href") || "";
          let match = href.match(/\/(catalog|bundles)\/(\d+)/i);
          if (match) {
            keys.push(match[1].toLowerCase() + ":" + match[2]);
            continue;
          }
          let name = (
            el.querySelector(".item-name, .item-card-name, .text-overflow")
              ?.textContent || ""
          )
            .trim()
            .toLowerCase();
          if (name) keys.push("name:" + name);
        }
        return keys;
      }
      function reconcile_side_offer_instance_ids() {
        let offer_keys = get_side_offer_asset_keys();
        let user_id = get_side_user_id();
        let items = Array.isArray(search_inv_cache[user_id])
          ? search_inv_cache[user_id]
          : [];
        let by_key = new Map();
        for (let item of items) {
          let id = String(item?.collectibleItemInstanceId || "").trim();
          let key = item_offer_key(item);
          if (!id || !key) continue;
          if (!by_key.has(key)) by_key.set(key, []);
          by_key.get(key).push(id);
        }
        let used = new Set();
        let next = new Set();
        let remaining = offer_keys.slice();
        for (let id of side_offer_instance_ids) {
          let item = items.find(
            (entry) => String(entry?.collectibleItemInstanceId || "") === id,
          );
          if (!item) continue;
          let key = item_offer_key(item);
          let idx = remaining.indexOf(key);
          if (idx < 0) continue;
          remaining.splice(idx, 1);
          next.add(id);
          used.add(id);
        }
        for (let key of remaining) {
          let candidates = (by_key.get(key) || []).filter((id) => !used.has(id));
          if (!candidates.length) continue;
          let id = candidates[0];
          used.add(id);
          next.add(id);
        }
        side_offer_instance_ids = next;
        return side_offer_instance_ids;
      }
      function get_side_offer_instance_ids() {
        return reconcile_side_offer_instance_ids();
      }
      function is_search_item_in_offer(item, offer_ids = null) {
        let id = String(item?.collectibleItemInstanceId || "").trim();
        if (!id) return !1;
        let set = offer_ids || get_side_offer_instance_ids();
        return set.has(id);
      }
      function get_selectable_indices() {
        let indices = [],
          offer_ids = get_side_offer_instance_ids(),
          offer_full = is_side_offer_full();
        for (let idx = 0; idx < rendered_results.length; idx++) {
          let item = rendered_results[idx];
          if (!item || item.isOnHold || is_search_item_in_offer(item, offer_ids))
            continue;
          if (offer_full) continue;
          indices.push(idx);
        }
        return indices;
      }
      function set_active_result(idx, scroll_into_view = true) {
        active_result_idx = Number.isFinite(idx) ? idx : -1;
        if (!overlay_el) return;
        for (let card of overlay_el.querySelectorAll(".nte-sr-card")) {
          let card_idx = parseInt(card.getAttribute("data-sr-idx") || "-1", 10);
          card.classList.toggle("is-active", card_idx === active_result_idx);
          if (card_idx === active_result_idx && scroll_into_view) {
            try {
              card.scrollIntoView({ block: "nearest", inline: "nearest" });
            } catch {}
          }
        }
      }
      function activate_result(idx) {
        let item = rendered_results[idx];
        if (!item || item.isOnHold || is_search_item_in_offer(item)) return;
        if (is_side_offer_full()) return;
        add_search_item_to_trade(item, a);
      }
      function get_thumb_by_inst(inst_id) {
        if (!inst_id) return null;
        let safe_inst_id = String(inst_id)
          .replace(/\\/g, "\\\\")
          .replace(/"/g, '\\"');
        let card = get_panel()?.querySelector(
          `[data-collectibleiteminstanceid="${safe_inst_id}"]`,
        );
        if (!card) return null;
        return (
          card.querySelector(".item-card-thumb-container") ||
          card.querySelector(".item-card-thumb-container-inner") ||
          card.querySelector('[role="button"]') ||
          card
        );
      }
      function wait_inventory_change(current_sig, timeout = 1600) {
        let container = get_item_list() || get_panel();
        return new Promise((resolve) => {
          let finished = !1,
            observer = null,
            interval = null,
            timer = null,
            finish = (changed) => {
              finished ||
                ((finished = !0),
                observer?.disconnect(),
                interval && clearInterval(interval),
                timer && clearTimeout(timer),
                resolve(changed));
            },
            check = () => {
              get_page_sig() !== current_sig && finish(!0);
            };
          container &&
            window.MutationObserver &&
            ((observer = new MutationObserver(check)),
            observer.observe(container, {
              childList: !0,
              subtree: !0,
              attributes: !0,
            }));
          interval = setInterval(check, 30);
          timer = setTimeout(() => finish(!1), timeout);
          check();
        });
      }
      async function wait_visible_item(
        inst_id,
        timeout = 1200,
        action_token = null,
      ) {
        let started = Date.now();
        for (; Date.now() - started < timeout; ) {
          null != action_token && ensure_search_active(action_token);
          let thumb = get_thumb_by_inst(inst_id);
          if (thumb) return thumb;
          await U(30);
        }
        return null;
      }
      async function wait_pager_btn(
        direction,
        timeout = 1800,
        action_token = null,
      ) {
        let started = Date.now();
        for (; Date.now() - started < timeout; ) {
          null != action_token && ensure_search_active(action_token);
          let button = get_pager_btn(direction);
          if (button && !button.disabled) return button;
          await U(30);
        }
        return null;
      }
      async function step_trade_page(direction, action_token = null) {
        null != action_token && ensure_search_active(action_token);
        let current_sig = get_page_sig(),
          button = await wait_pager_btn(direction, 1800, action_token);
        if (!button) return !1;
        button.click();
        null != action_token && ensure_search_active(action_token);
        return await wait_inventory_change(current_sig);
      }
      async function click_visible_item(
        item,
        before_sig = null,
        action_token = null,
      ) {
        let visible_thumb = await wait_visible_item(
          item.collectibleItemInstanceId,
          1200,
          action_token,
        );
        if (!visible_thumb) return !1;
        try {
          visible_thumb.scrollIntoView({
            block: "center",
            inline: "center",
            behavior: "instant",
          });
        } catch {}
        await U(180);
        null != action_token && ensure_search_active(action_token);
        try {
          let toggle = run_custom_trade_bridge_action("toggleItem", {
            side_index: a,
            collectible_item_instance_id: item.collectibleItemInstanceId,
            tradable_item: build_direct_search_item(item),
            timeout_ms: 4e3,
          });
          search_toggle_inflight = toggle.catch(() => {});
          await toggle;
          return !0;
        } catch {
          visible_thumb.click();
          return await U(120), !0;
        }
      }
      async function go_to_search_page(
        item,
        page_data,
        before_sig = null,
        action_token = null,
      ) {
        null != action_token && ensure_search_active(action_token);
        if (await click_visible_item(item, before_sig, action_token)) return !0;
        let page_i = get_page_est(),
          target_page = page_data.targetPage,
          main_dir = page_i < target_page ? "next" : "prev",
          status_label = esc_search(item.name),
          dup_label =
            page_data.duplicateCount > 1
              ? ` copy ${page_data.duplicateOrdinal}/${page_data.duplicateCount}`
              : "";
        if (page_i !== target_page)
          for (let e = 0; e < Math.abs(target_page - page_i); e++) {
            null != action_token && ensure_search_active(action_token);
            let page = page_i + ("next" === main_dir ? e + 1 : -(e + 1));
            show_search_status(
              `Going to page <strong>${page}/${page_data.totalPages}</strong> to click <strong>${status_label}</strong>${dup_label}.`,
            );
            if (!(await step_trade_page(main_dir, action_token))) return !1;
          }
        await U(180);
        null != action_token && ensure_search_active(action_token);
        show_search_status(
          `Clicking <strong>${status_label}</strong> on page <strong>${target_page}/${page_data.totalPages}</strong>${dup_label}.`,
        );
        if (await click_visible_item(item, before_sig, action_token)) return !0;
        for (let direction of ["next", "prev"])
          for (let e = 1; e <= 1; e++) {
            null != action_token && ensure_search_active(action_token);
            let page = target_page + ("next" === direction ? e : -e);
            if (page < 1) break;
            show_search_status(
              `Checking nearby page <strong>${page}/${page_data.totalPages}</strong> for <strong>${status_label}</strong>${dup_label}.`,
            );
            if (!(await step_trade_page(direction, action_token))) break;
            await U(180);
            if (await click_visible_item(item, before_sig, action_token))
              return !0;
          }
        return !1;
      }
      function refresh_search_result_thumbs() {
        if (!overlay_el) return;
        for (let card of overlay_el.querySelectorAll(".nte-sr-card")) {
          let idx = parseInt(card.getAttribute("data-sr-idx") || "-1", 10),
            item = rendered_results[idx];
          if (!item) continue;
          let thumb =
            search_thumb_cache[item.itemType + ":" + item.targetId] || "";
          if (!thumb) continue;
          let wrap = card.querySelector(".nte-sr-thumb");
          if (!wrap) continue;
          let img = wrap.querySelector("img");
          if (img) img.src = thumb;
          else
            wrap.innerHTML = `<img src="${thumb.replace(/"/g, "&quot;")}" alt="">`;
        }
      }
      function render_results(items, query) {
        if (!query.trim()) {
          rendered_results = [];
          active_result_idx = -1;
          search_syntax_panel_open = !1;
          hide_overlay();
          return;
        }
        last_search_q = query;
        let q = query.trim().toLowerCase(),
          parsed_query = parse_trade_search_query(query);
        let matches = items.filter((i) =>
          does_trade_search_item_match(i, parsed_query),
        );
        if (!matches.length) {
          show_overlay(
            '<div class="nte-sr-empty">No items matching "' +
              q.replace(/[<>"'&]/g, "") +
              '"</div>',
          );
          return;
        }
        matches.sort((a, b) => {
          let a_rank = get_trade_search_rank(a, parsed_query),
            b_rank = get_trade_search_rank(b, parsed_query);
          if (a_rank !== b_rank) return a_rank - b_rank;
          let price_diff =
            get_trade_search_sort_price(b) - get_trade_search_sort_price(a);
          if (price_diff) return price_diff;
          return String(a.name || "").localeCompare(String(b.name || ""));
        });
        let visible_results = matches;
        rendered_results = visible_results;
        let prev_active = active_result_idx;
        let hover_idx = -1;
        if (overlay_el) {
          let hovered = overlay_el.querySelector(".nte-sr-card:hover");
          if (hovered)
            hover_idx = parseInt(hovered.getAttribute("data-sr-idx") || "-1", 10);
        }
        active_result_idx = -1;
        let dup_counts = new Map(),
          dup_seen = new Map();
        for (let item of matches) {
          let key = `${item.itemType}:${item.targetId}:${item.name}`;
          dup_counts.set(key, (dup_counts.get(key) || 0) + 1);
        }
        let summary_label = parsed_query.showAll
          ? `<strong>${matches.length}</strong> item${matches.length === 1 ? "" : "s"}`
          : `<strong>${matches.length}</strong> match${matches.length === 1 ? "" : "es"}`;
        let syntax_open = search_syntax_panel_open;
        let keep_open = trade_search_keep_open;
        let offer_ids = get_side_offer_instance_ids();
        let offer_full = is_side_offer_full();
        let html = `<div class="nte-sr-header">
          <div class="nte-sr-summary">${summary_label}</div>
          <div class="nte-sr-header-actions">
            <button type="button" class="nte-sr-keep-open-btn${keep_open ? " is-on" : ""}" aria-pressed="${keep_open ? "true" : "false"}" title="Keep search open to add multiple items">Multi</button>
            <button type="button" class="nte-sr-syntax-btn${syntax_open ? " is-open" : ""}" aria-label="Show search syntax" aria-expanded="${syntax_open ? "true" : "false"}">Syntax</button>
          </div>
        </div>${build_trade_search_syntax_help_html(syntax_open)}${visible_results
          .map((item, idx) => {
            let thumb =
              search_thumb_cache[item.itemType + ":" + item.targetId] || "";
            let meta = get_trade_search_item_meta(item),
              val = meta.value;
            let in_offer = is_search_item_in_offer(item, offer_ids);
            let blocked = offer_full && !in_offer;
            let state_class = item.isOnHold
              ? " is-hold"
              : in_offer
                ? " is-in-offer"
                : blocked
                  ? " is-offer-full"
                  : "";
            let badges = "";
            if (item.isOnHold)
              badges += '<span class="nte-sr-badge hold">Hold</span>';
            if (in_offer)
              badges += '<span class="nte-sr-badge in-offer">In trade</span>';
            else if (blocked)
              badges += '<span class="nte-sr-badge offer-full">Offer full</span>';
            let dup_key = `${item.itemType}:${item.targetId}:${item.name}`,
              dup_count = dup_counts.get(dup_key) || 1,
              dup_ord = (dup_seen.get(dup_key) || 0) + 1;
            dup_seen.set(dup_key, dup_ord);
            (show_rare || parsed_query.filters.rare || meta.isRare) &&
              meta.isRare &&
              (badges += '<span class="nte-sr-badge rare">Rare</span>');
            (show_projected ||
              parsed_query.filters.projected ||
              meta.isProjected) &&
              meta.isProjected &&
              (badges +=
                '<span class="nte-sr-badge projected">Projected</span>');
            parsed_query.filters.rapOnly &&
              !meta.hasValue &&
              (badges += '<span class="nte-sr-badge rap">RAP</span>');
            if (dup_count > 1 && null == item.serialNumber)
              badges += `<span class="nte-sr-badge">${dup_ord}/${dup_count}</span>`;
            return `<div class="nte-sr-card${state_class}" data-sr-idx="${idx}">
            <div class="nte-sr-thumb">${thumb ? `<img src="${thumb.replace(/"/g, "&quot;")}" alt="">` : ""}</div>
            <div class="nte-sr-info">
              <div class="nte-sr-name">${item.name.replace(/[<>]/g, "")}${badges}</div>
              <div class="nte-sr-stats">
                RAP <strong>${c.commafy(item.rap)}</strong>
                ${show_values ? `&nbsp;&middot;&nbsp;Value <strong>${c.commafy(val)}</strong>` : ""}
                ${meta.acronym ? `&nbsp;&middot;&nbsp;ACR <strong>${meta.acronym.toUpperCase()}</strong>` : ""}
                ${meta.demand >= 0 ? `&nbsp;&middot;&nbsp;Demand <strong class="nte-demand-tier ${trade_sales_hover_demand_value_class(meta.demandLabel)}">${String(meta.demandLabel).replace(/[<>]/g, "")}</strong>` : ""}
                ${item.serialNumber != null ? `&nbsp;&middot;&nbsp;<span class="nte-trade-serial">#${item.serialNumber}</span>` : ""}
              </div>
            </div>
          </div>`;
          })
          .join("")}`;
        show_overlay(html);
        for (let card of overlay_el.querySelectorAll(".nte-sr-card")) {
          let idx = parseInt(card.getAttribute("data-sr-idx") || "-1", 10);
          card.__nte_sales_item = visible_results[idx] || null;
          card.addEventListener("mouseenter", () => {
            let item = visible_results[idx];
            if (!item || item.isOnHold || is_search_item_in_offer(item, offer_ids))
              return;
            if (offer_full) return;
            set_active_result(idx, false);
          });
        }
        let selectable_indices = get_selectable_indices();
        if (selectable_indices.includes(hover_idx))
          set_active_result(hover_idx, false);
        else if (selectable_indices.includes(prev_active))
          set_active_result(prev_active, false);
        else if (prev_active < 0 && selectable_indices.length)
          set_active_result(selectable_indices[0], false);
        if (typeof get_trade_offer_signature === "function")
          search_last_offer_sig = get_trade_offer_signature();
        if (typeof mount_trade_sales_hover_targets === "function")
          mount_trade_sales_hover_targets(overlay_el);
        overlay_el.onclick = (ev) => {
          let keep_btn = ev.target.closest(".nte-sr-keep-open-btn");
          if (keep_btn) {
            ev.preventDefault();
            ev.stopPropagation();
            mark_overlay_interact();
            let on = set_trade_search_keep_open(!trade_search_keep_open);
            keep_btn.classList.toggle("is-on", on);
            keep_btn.setAttribute("aria-pressed", on ? "true" : "false");
            return;
          }
          let syntax_btn = ev.target.closest(".nte-sr-syntax-btn");
          if (syntax_btn) {
            ev.preventDefault();
            ev.stopPropagation();
            let panel = overlay_el.querySelector(".nte-sr-syntax-panel");
            if (panel) {
              search_syntax_panel_open = !search_syntax_panel_open;
              panel.classList.toggle("is-open", search_syntax_panel_open);
              syntax_btn.classList.toggle("is-open", search_syntax_panel_open);
              syntax_btn.setAttribute(
                "aria-expanded",
                search_syntax_panel_open ? "true" : "false",
              );
            }
            return;
          }
          let card = ev.target.closest("[data-sr-idx]");
          if (!card) return;
          let item = visible_results[parseInt(card.dataset.srIdx)];
          if (!item || item.isOnHold || is_search_item_in_offer(item)) return;
          if (is_side_offer_full()) return;
          add_search_item_to_trade(item, a);
        };
        fetch_search_thumbs(visible_results)
          .then((did_fetch) => {
            if (!did_fetch || !overlay_el || m.value.trim().toLowerCase() !== q)
              return;
            refresh_search_result_thumbs();
          })
          .catch(() => {});
      }
      function finish_search_add_success(item) {
        stop_search_status();
        search_pending = !1;
        let id = String(item?.collectibleItemInstanceId || "").trim();
        if (id) side_offer_instance_ids.add(id);
        reconcile_side_offer_instance_ids();
        if (!trade_search_keep_open) {
          clear_search();
          return;
        }
        let q = String(m?.value || last_search_q || "").trim();
        let user_id = get_side_user_id();
        let items = Array.isArray(search_inv_cache[user_id])
          ? search_inv_cache[user_id]
          : [];
        if (q) render_results(items, q);
        try {
          m?.focus();
        } catch {}
      }
      async function add_search_item_to_trade(item, side_idx) {
        if (search_pending) return;
        if (is_side_offer_full()) {
          show_search_status("Offer already has <strong>4</strong> items.");
          return;
        }
        search_pending = !0;
        let action_token = ++search_token;
        active_bridge_id = "";
        set_search_busy(!0);
        let status_timer = null,
          add_failed = !1;
        active_status_cleanup = () => {
          status_timer && clearInterval(status_timer);
          status_timer = null;
        };
        try {
          ensure_search_active(action_token);
          let page_data = get_search_page_data(item);
          if (!page_data) {
            add_failed = !0;
            return void console.warn(
              "[NRU] Could not resolve a page for the searched trade item.",
              item,
            );
          }
          let status_label = esc_search(item.name),
            dup_label =
              page_data.duplicateCount > 1
                ? ` copy ${page_data.duplicateOrdinal}/${page_data.duplicateCount}`
                : "",
            status_state = {
              phase: "seeking",
              currentPage: get_page_est(),
              startedAt: Date.now(),
            },
            render_bridge_status = () => {
              if (!is_search_active(action_token)) return;
              let elapsed = (
                  (Date.now() - status_state.startedAt) /
                  1e3
                ).toFixed(1),
                page_i =
                  Number.isFinite(Number(status_state.currentPage)) &&
                  Number(status_state.currentPage) > 0
                    ? Number(status_state.currentPage)
                    : "?";
              show_search_status(
                "clicking" === status_state.phase
                  ? `Clicking <strong>${status_label}</strong>${dup_label} on page <strong>${page_data.targetPage}/${page_data.totalPages} (${page_i})</strong>.<div style="margin-top:6px;font-size:12px;opacity:.72;">Elapsed: ${elapsed}s</div>`
                  : "direct" === status_state.phase
                    ? `Adding <strong>${status_label}</strong>${dup_label} directly.<div style="margin-top:6px;font-size:12px;opacity:.72;">Elapsed: ${elapsed}s</div>`
                    : `Going to page <strong>${page_data.targetPage}/${page_data.totalPages} (${page_i})</strong> for <strong>${status_label}</strong>${dup_label}.<div style="margin-top:6px;font-size:12px;opacity:.72;">Elapsed: ${elapsed}s</div>`,
              );
            };
          render_bridge_status(),
            (status_timer = setInterval(() => {
              if (!is_search_active(action_token)) return;
              render_bridge_status();
            }, 250));
          try {
            // An add cancelled mid-toggle still lands; wait for that toggle,
            // and never toggle an item already in the offer (it removed it).
            await search_toggle_inflight;
            ensure_search_active(action_token);
            let before_snap = get_native_offer_snapshot(),
              before_sig = before_snap
                ? get_offer_signature(before_snap)
                : null,
              before_offer_sig = get_native_offer_dom_fingerprint(),
              before_membership = is_native_offer_item_present(
                item.collectibleItemInstanceId,
                before_snap,
              );
            if (before_membership) return void finish_search_add_success(item);
            ensure_search_active(action_token);
            status_state.phase = "direct";
            render_bridge_status();
            try {
              let toggle = run_custom_trade_bridge_action("toggleItem", {
                side_index: side_idx,
                collectible_item_instance_id: item.collectibleItemInstanceId,
                tradable_item: build_direct_search_item(item),
                timeout_ms: 4e3,
              });
              search_toggle_inflight = toggle.catch(() => {});
              await toggle;
            } catch (e) {
              console.warn(
                "[NRU] Direct synthetic add dispatch failed, trying native page selection.",
                e,
              );
            }
            let direct_wait_ms = 1e4,
              direct_added = await Promise.race([
                wait_for_native_offer_dom_change(
                  before_offer_sig,
                  direct_wait_ms,
                ),
                wait_for_native_offer_item_membership_change(
                  item.collectibleItemInstanceId,
                  before_membership,
                  direct_wait_ms,
                ),
                before_sig
                  ? wait_for_custom_trade_signature_change(
                      before_sig,
                      direct_wait_ms,
                    ).then(Boolean)
                  : new Promise((e) => setTimeout(() => e(!1), direct_wait_ms)),
                new Promise((e) =>
                  setTimeout(() => e(!1), direct_wait_ms + 50),
                ),
              ]);
            ensure_search_active(action_token);
            if (direct_added) {
              return void finish_search_add_success(item);
            }
          } catch (direct_err) {
            if (!is_search_active(action_token)) return;
            console.warn(
              "[NRU] Direct synthetic add failed, trying native page selection.",
              direct_err,
            );
          }
          try {
            ensure_search_active(action_token);
            status_state.phase = "seeking";
            render_bridge_status();
            active_bridge_id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            await run_custom_trade_bridge_action("selectItemByInstanceId", {
              request_id: active_bridge_id,
              side_index: side_idx,
              collectible_item_instance_id: item.collectibleItemInstanceId,
              target_page: page_data.targetPage,
              timeout_ms: Math.max(
                1e4,
                Math.abs(page_data.targetPage - get_page_est()) * 550 + 5e3,
              ),
              on_progress: (e) => {
                if (!is_search_active(action_token)) return;
                Number.isFinite(Number(e?.current_page)) &&
                  (status_state.currentPage = Number(e.current_page)),
                  e?.phase && (status_state.phase = e.phase),
                  render_bridge_status();
              },
            });
            active_bridge_id = "";
            ensure_search_active(action_token);
            return void finish_search_add_success(item);
          } catch (bridge_err) {
            active_bridge_id = "";
            if (!is_search_active(action_token)) return;
            stop_search_status();
            console.warn(
              "[NRU] Direct trade bridge add failed, falling back to page navigation.",
              bridge_err,
            );
          }
          ensure_search_active(action_token);
          show_search_status(
            `Going to page <strong>${page_data.targetPage}/${page_data.totalPages}</strong> for <strong>${status_label}</strong>${dup_label}.`,
          );
          let before_snap = get_native_offer_snapshot(),
            before_sig = before_snap ? get_offer_signature(before_snap) : null;
          if (
            await go_to_search_page(item, page_data, before_sig, action_token)
          )
            return void finish_search_add_success(item);
          ensure_search_active(action_token);
          console.warn(
            "[NRU] Could not find the searched item on its predicted trade pages.",
            item,
          );
          add_failed = !0;
        } catch (err) {
          if (
            !is_search_active(action_token) &&
            "Search cancelled" === err?.message
          )
            return;
          console.warn("[NRU] Could not add searched trade item", err);
          add_failed = !0;
        } finally {
          stop_search_status();
          if (action_token === search_token) {
            search_pending = !1;
            active_bridge_id = "";
            set_search_busy(!1);
          }
          // Every add path failing used to be console-only (or left a stale
          // "Going to page..." line); say so above the results so a retry is one click.
          if (add_failed && action_token === search_token) {
            let msg = `Couldn't add <strong>${esc_search(item?.name)}</strong>. Try again.`,
              items = search_inv_cache[get_side_user_id()];
            if (m.value.trim() && Array.isArray(items) && items.length) {
              render_results(items, m.value);
              overlay_el?.insertAdjacentHTML(
                "afterbegin",
                `<div class="nte-sr-loading">${msg}</div>`,
              );
            } else show_search_status(msg);
          } else if (
            !trade_search_keep_open &&
            overlay_el?.querySelector?.(".nte-sr-loading")
          )
            hide_overlay();
        }
      }
      function is_native_inventory_search() {
        if (m?.closest?.(".nte-trade-search-wrap")) return false;
        return !!(m?.closest?.(".inventory-search") || native_search_host);
      }
      function get_search_x_btn() {
        if (is_native_inventory_search())
          return (
            search_root?.querySelector(
              ".inventory-search-clear, [aria-label='Close']",
            ) || null
          );
        return search_root?.querySelector(".rolimons-search-x-button") || null;
      }
      function mark_search_mounted() {
        panel_el.dataset.nteTradeSearchMounted = "true";
        delete panel_el.dataset.nteTradeSearchMounting;
        if (u) {
          u.dataset.nteTradeSearchMounted = "true";
          delete u.dataset.nteTradeSearchMounting;
        }
      }
      function mark_search_failed() {
        delete panel_el.dataset.nteTradeSearchMounting;
        if (u) delete u.dataset.nteTradeSearchMounting;
      }
      function clear_search() {
        last_search_q = "";
        cancel_search(!0);
        hide_overlay();
        if (is_native_inventory_search()) {
          let close_btn = search_root?.querySelector(
            ".inventory-search-clear, [aria-label='Close'], [aria-label='Close search']",
          );
          try {
            close_btn?.click();
          } catch {}
          search_root?.classList.remove("is-open");
          return;
        }
        let x_btn = get_search_x_btn();
        if (x_btn) {
          x_btn.classList.remove("is-visible");
          x_btn.style.display = "none";
        }
      }
      function mount_trade_search_ui(html) {
        // Place search under the native inventory filter on the right.
        // Do not restyle Roblox's foundation combobox.
        if (!u) return null;
        ensure_search_styles();
        let holder = document.createElement("div");
        holder.innerHTML = String(html || "").trim();
        let root = holder.firstElementChild;
        if (!root) return null;
        let parent = u.parentElement;
        if (parent) {
          if (parent.classList.contains("inventory-panel-header")) {
            parent.classList.remove("nte-trade-inv-header-controls");
            parent.classList.add("nte-trade-inv-header");
          }
          if (parent.classList.contains("inventory-filter-row"))
            parent.classList.add("nte-has-custom-search");
          u.insertAdjacentElement("afterend", root);
        } else {
          u.appendChild(root);
        }
        return root;
      }
      function bind_search_input_events() {
        if (!m || m.dataset.nteTradeSearchBound === "1") return;
        m.dataset.nteTradeSearchBound = "1";
        if (!is_native_inventory_search()) {
          let loading_svg = search_root?.getElementsByTagName?.("svg")?.[0];
          if (loading_svg) loading_svg.style.display = "none";
          let x_btn_el = get_search_x_btn();
          let x_icon_el =
            x_btn_el && x_btn_el.querySelector(".nte-search-x-icon");
          if (x_icon_el)
            nte_append_trade_search_clear_icon(x_icon_el, "xDark.svg" === s);
          x_btn_el?.addEventListener("click", clear_search);
        } else {
          search_root
            ?.querySelector?.(".inventory-search-clear, [aria-label='Close']")
            ?.addEventListener("click", () => {
              cancel_search(!1);
              hide_overlay();
            });
        }
        bind_search_offer_watch();
        let user_id = get_side_user_id();
        user_id &&
          (fetch_tradable_items(user_id),
          dispatch_custom_trade_bridge_action("primeVisibleItems", {
            side_index: a,
          }).catch(() => {}));
        function handle_search_keydown(ev) {
          if (!m.value.trim()) {
            if ("Escape" === ev.key) {
              ev.preventDefault();
              clear_search();
            }
            return;
          }
          let selectable_indices = get_selectable_indices();
          if (!selectable_indices.length) {
            if ("Escape" === ev.key) {
              ev.preventDefault();
              clear_search();
            }
            return;
          }
          if ("ArrowDown" === ev.key || "ArrowUp" === ev.key) {
            ev.preventDefault();
            let current_list_index =
              selectable_indices.indexOf(active_result_idx);
            current_list_index < 0 && (current_list_index = 0);
            current_list_index += "ArrowDown" === ev.key ? 1 : -1;
            current_list_index < 0 &&
              (current_list_index = selectable_indices.length - 1);
            current_list_index >= selectable_indices.length &&
              (current_list_index = 0);
            set_active_result(selectable_indices[current_list_index]);
          } else if ("Enter" === ev.key) {
            ev.preventDefault();
            activate_result(
              active_result_idx >= 0
                ? active_result_idx
                : selectable_indices[0],
            );
          } else if ("Escape" === ev.key) {
            ev.preventDefault();
            clear_search();
          }
        }
        function handle_search_input() {
          let q = m.value;
          if (!is_native_inventory_search()) {
            let x_btn = get_search_x_btn();
            if (q.trim()) {
              if (x_btn) {
                x_btn.classList.add("is-visible");
                x_btn.style.removeProperty("display");
              }
            } else {
              if (x_btn) {
                x_btn.classList.remove("is-visible");
                x_btn.style.display = "none";
              }
              hide_overlay();
              return;
            }
          } else if (!q.trim()) {
            if (overlay_was_just_used()) return;
            last_search_q = "";
            hide_overlay();
            return;
          }
          last_search_q = q;
          clearTimeout(search_timer),
            (search_timer = setTimeout(async () => {
              let user_id = get_side_user_id();
              if (!user_id) return;
              let items = search_inv_cache[user_id];
              // The ttl was only checked inside the fetch, so a page left
              // open kept searching items that were already traded away.
              let fresh =
                Date.now() - (search_inv_cache_at[user_id] || 0) <
                search_inv_cache_ttl_ms;
              if (!items || !fresh) {
                show_overlay(
                  '<div class="nte-sr-loading">Loading inventory...</div>',
                );
                items = await fetch_tradable_items(user_id);
              }
              m.value === q && render_results(items, q);
            }, 150));
        }
        function suppress_native_search_event(ev) {
          if (ev.target !== m) return;
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          if ("keydown" === ev.type) handle_search_keydown(ev);
          else if ("input" === ev.type) handle_search_input();
        }
        if (is_native_inventory_search()) {
          bind_overlay_dismiss_guard();
          window.addEventListener("input", suppress_native_search_event, true);
          window.addEventListener("keydown", suppress_native_search_event, true);
          window.addEventListener("keyup", suppress_native_search_event, true);
          window.addEventListener("change", suppress_native_search_event, true);
          window.addEventListener("search", suppress_native_search_event, true);
        } else {
          m.addEventListener("keydown", handle_search_keydown, true);
          m.addEventListener("input", handle_search_input, true);
        }
        mark_search_mounted();
        if (m.value.trim()) handle_search_input();
      }
      function bind_native_search_if_ready() {
        let input = panel_el.querySelector(
          'input[name="inventory-search"], .inventory-search input, .inventory-filter-row input[type="search"]',
        );
        if (!input) return false;
        m = input;
        search_root =
          input.closest(".inventory-search") || native_search_host;
        bind_search_input_events();
        return true;
      }
      function bind_native_search_host() {
        if (!native_search_host) return;
        if (native_search_host.dataset.nteTradeSearchHostBound === "1") {
          bind_native_search_if_ready();
          return;
        }
        native_search_host.dataset.nteTradeSearchHostBound = "1";
        native_search_host.addEventListener(
          "click",
          () => {
            bind_native_search_if_ready();
          },
          true,
        );
        native_search_host.addEventListener(
          "input",
          (ev) => {
            let input = ev.target;
            if (!(input instanceof HTMLInputElement)) return;
            if (input !== m) {
              m = input;
              search_root =
                input.closest(".inventory-search") || native_search_host;
            }
            bind_search_input_events();
          },
          true,
        );
        if (!bind_native_search_if_ready()) {
          new MutationObserver(() => {
            bind_native_search_if_ready();
          }).observe(native_search_host, { childList: true, subtree: true });
        }
        mark_search_mounted();
      }
      // search mount: mounting (flag) -> mounted | failed; a throw used to skip both and leave the flag set for good
      // Only a throw releases the flag here: an already-bound input returns
      // without marking, and releasing then re-ran n() on every N pass.
      let mount_threw = true;
      try {
        if (native_search_host) {
          bind_native_search_host();
        } else if (!m) {
          search_root = mount_trade_search_ui(d);
          if (!search_root) {
            mark_search_failed();
            return;
          }
          m = search_root.querySelector(".rolimons-search");
          if (!m) {
            search_root.remove();
            mark_search_failed();
            return;
          }
          bind_search_input_events();
        } else {
          bind_search_input_events();
        }
        mount_threw = false;
      } finally {
        if (mount_threw && panel_el.dataset.nteTradeSearchMounted !== "true")
          mark_search_failed();
      }
    }
    "sendOrCounter" === c.getPageType() &&
      (await c.waitForElm(
        ".trade-inventory-panel, .inventory-search, .inventory-search-toggle, .inventory-filter-row, button.filter-dropdown-chip",
      ),
      n(1),
      n(2));
  }
  function decode_data_uri_text(data_url) {
    let comma = data_url.indexOf(",");
    if (comma < 0) return "";
    let meta = data_url.substring(0, comma);
    let body = data_url.substring(comma + 1);
    if (/;base64/i.test(meta)) return atob(body);
    return decodeURIComponent(body);
  }
  function nte_append_trade_search_clear_icon(container_el, is_dark) {
    if (!container_el) return;
    let NS = "http://www.w3.org/2000/svg",
      svg = document.createElementNS(NS, "svg");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("aria-hidden", "true");
    svg.style.pointerEvents = "none";
    svg.style.display = "block";
    let path = document.createElementNS(NS, "path");
    path.setAttribute("d", "M18 6 6 18M6 6l12 12");
    path.setAttribute("stroke", is_dark ? "#BDBEBE" : "#606162");
    path.setAttribute("stroke-width", "2");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
    container_el.replaceChildren(svg);
  }
  function E() {
    let load_raw =
      window.__NTE_ICONS && window.__NTE_ICONS["assets/loading.svg"];
    let t =
      "string" == typeof load_raw && 0 === load_raw.indexOf("data:")
        ? decode_data_uri_text(load_raw)
        : "";
    return `
        <div class="nte-trade-search-wrap">
        <div>
            <input
            type="text"
            placeholder="Search items"
            class="rolimons-search form-control input-field"
            />
            <button
            type="button"
            class="rolimons-search-x-button"
            style="display:none"
            aria-label="Clear search"
            >
            ${t}
            <span class="nte-search-x-icon"></span>
            </button>
        </div>
        </div>`;
  }
  function inject_trade_inventory_reload_styles() {
    let style = document.getElementById("nte-inv-reload-style");
    if (!style) {
      style = document.createElement("style");
      style.id = "nte-inv-reload-style";
      document.head.appendChild(style);
    }
    if (style.dataset.nteVer === "filter-row-4") return;
    style.dataset.nteVer = "filter-row-4";
    style.textContent = `
      .trade-inventory-panel .inventory-filter-row{
        display:grid!important;
        grid-template-columns:max-content max-content minmax(0,1fr);
        grid-template-areas:"chip reload search";
        align-items:center;
        column-gap:8px;
        row-gap:0;
      }
      .trade-inventory-panel .inventory-filter-row > button[aria-haspopup]{
        grid-area:chip;
        justify-self:start;
      }
      .trade-inventory-panel .inventory-filter-row > .inventory-search{
        grid-area:search;
        justify-self:end;
        margin-left:auto!important;
        flex:0 0 auto!important;
        width:auto!important;
        max-width:100%;
      }
      .trade-inventory-panel .inventory-filter-row.nte-has-custom-search > .inventory-search,
      .trade-inventory-panel .inventory-filter-row.nte-has-custom-search > .inventory-search-toggle{
        display:none!important;
      }
      .trade-inventory-panel .inventory-filter-row > .inventory-search.is-open{
        width:min(280px,100%)!important;
      }
      .trade-inventory-panel .inventory-filter-row > .nte-trade-search-wrap{
        grid-area:search;
        justify-self:stretch;
        width:auto;
        min-width:0;
        max-width:100%;
      }
      .nte-inv-reload-wrap {
        display: flex;
        align-items: center;
        justify-content: flex-start;
        gap: 8px;
        margin: 0;
        padding: 0;
        width: auto;
        box-sizing: border-box;
      }
      .trade-inventory-panel .inventory-filter-row > .nte-inv-reload-wrap{
        grid-area:reload;
        justify-self:start;
        width:auto!important;
        max-width:none;
        margin:0!important;
        padding:0!important;
      }
      .nte-inv-reload-btn {
        min-width: 0;
        white-space: nowrap;
      }
      .nte-inv-reload-btn.nte-inv-reload-icon{
        flex:0 0 auto;
        width:32px;
        height:32px;
        min-width:32px;
        padding:0;
        border:0;
        box-shadow:none;
      }
      .nte-inv-reload-btn .nte-refresh-icon{
        display:block;
        width:20px;
        height:20px;
        background-image:none!important;
        background-color:currentColor;
        -webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z'/%3E%3C/svg%3E") center/100% 100% no-repeat;
        mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z'/%3E%3C/svg%3E") center/100% 100% no-repeat;
      }
      .nte-inv-reload-btn.is-busy .nte-refresh-icon{
        animation:nte-inv-reload-spin .7s linear infinite;
      }
      @keyframes nte-inv-reload-spin{to{transform:rotate(360deg)}}
      .nte-inv-reload-btn[disabled] {
        opacity: 0.65;
        cursor: wait;
      }
      .nte-inv-reload-error-wrap {
        display: flex;
        justify-content: center;
        margin: 10px 0 4px;
        width: 100%;
      }
      .nte-inv-reload-error-wrap .nte-inv-reload-btn {
        min-width: 140px;
      }
    `;
  }
  function is_trade_inventory_load_failed(panel) {
    return Array.from(panel.querySelectorAll(".container-empty")).some((el) => {
      if (el.classList.contains("ng-hide")) return false;
      return /unknown error|error occurred/i.test((el.textContent || "").trim());
    });
  }
  async function reload_trade_inventory_side(side_index, btn) {
    if (btn?.disabled) return;
    let is_icon = btn?.classList.contains("nte-inv-reload-icon");
    let label = is_icon ? "" : btn?.textContent || "Reload items";
    if (btn) {
      btn.disabled = true;
      btn.classList.add("is-busy");
      if (!is_icon) btn.textContent = "Reloading...";
    }
    try {
      clear_trade_search_caches();
      await run_custom_trade_bridge_action("reloadInventory", {
        side_index,
      });
    } catch (e) {
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.classList.remove("is-busy");
        if (!is_icon) btn.textContent = label;
      }
      setTimeout(() => {
        try {
          mount_trade_inventory_reload_buttons();
        } catch (e) {}
      }, 450);
    }
  }
  function create_trade_inventory_reload_icon_button(side_index) {
    let btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "foundation-web-icon-button relative clip group/interactable focus-visible:outline-focus disabled:outline-none cursor-pointer relative flex items-center justify-center padding-none stroke-none select-none size-800 radius-medium bg-action-link nte-inv-reload-btn nte-inv-reload-icon";
    btn.setAttribute("aria-label", "Reload items");
    btn.title = "Reload items";
    let layer = document.createElement("div");
    layer.setAttribute("aria-hidden", "true");
    layer.setAttribute("data-testid", "foundation-web-state-layer");
    layer.className =
      "absolute inset-[0] transition-colors group-hover/interactable:bg-[var(--color-state-hover)] group-active/interactable:bg-[var(--color-state-press)] group-disabled/interactable:bg-none";
    let icon = document.createElement("span");
    icon.className = "icon size-500 content-emphasis nte-refresh-icon";
    icon.setAttribute("aria-hidden", "true");
    btn.append(layer, icon);
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      reload_trade_inventory_side(side_index, btn);
    });
    return btn;
  }
  function create_trade_inventory_reload_button(side_index, label, class_name) {
    let btn = document.createElement("button");
    btn.type = "button";
    btn.className = class_name;
    btn.textContent = label;
    btn.title = "Retry loading this inventory";
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      reload_trade_inventory_side(side_index, btn);
    });
    return btn;
  }
  function mount_trade_inventory_reload_buttons() {
    if ("sendOrCounter" !== c.getPageType()) {
      document
        .querySelectorAll(".nte-inv-reload-wrap, .nte-inv-reload-error-wrap")
        .forEach((el) => el.remove());
      return;
    }

    inject_trade_inventory_reload_styles();
    let panels = document.querySelectorAll(".trade-inventory-panel");
    panels.forEach((panel, side_index) => {
      let dropdown = panel.querySelector(".inventory-type-dropdown");
      let row =
        dropdown?.closest(".row") ||
        panel.querySelector(".inventory-filter-row") ||
        panel.querySelector(".inventory-panel-header");
      if (row) {
        let wrap = row.querySelector(".nte-inv-reload-wrap");
        if (wrap && !wrap.querySelector(".nte-inv-reload-icon")) {
          wrap.remove();
          wrap = null;
        }
        if (!wrap) {
          wrap = document.createElement("div");
          wrap.className = "nte-inv-reload-wrap";
          wrap.appendChild(create_trade_inventory_reload_icon_button(side_index));
        }
        let chip = row.querySelector(
          ':scope > button[aria-haspopup], :scope > button.filter-dropdown-chip',
        );
        if (chip) chip.insertAdjacentElement("afterend", wrap);
        else if (wrap.parentElement !== row) row.appendChild(wrap);
      }

      let error_el = Array.from(panel.querySelectorAll(".container-empty")).find(
        (el) =>
          !el.classList.contains("ng-hide") &&
          /unknown error|error occurred/i.test((el.textContent || "").trim()),
      );
      let err_wrap = panel.querySelector(".nte-inv-reload-error-wrap");
      if (error_el || is_trade_inventory_load_failed(panel)) {
        if (!err_wrap) {
          err_wrap = document.createElement("div");
          err_wrap.className = "nte-inv-reload-error-wrap";
          err_wrap.appendChild(
            create_trade_inventory_reload_button(
              side_index,
              "Try again",
              "btn-control-md nte-inv-reload-btn",
            ),
          );
          (error_el || panel).insertAdjacentElement(
            error_el ? "afterend" : "beforeend",
            err_wrap,
          );
        } else if (error_el && err_wrap.previousElementSibling !== error_el) {
          error_el.insertAdjacentElement("afterend", err_wrap);
        }
      } else {
        err_wrap?.remove();
      }
    });
  }
  // An offer can also render a "Robux Offered" line, so match the totals row.
  function find_trade_offer_total_line(offer) {
    let lines = [
      ...offer.querySelectorAll(".robux-line:not(.ng-hide):not([ng-show])"),
    ];
    return (
      lines.find((line) =>
        line.querySelector(".robux-line-amount .robux-line-value.text-robux-lg"),
      ) || lines[0]
    );
  }
  async function S() {
    if (!(await c.getOption("Values on Trading Window")))
      return (function () {
        for (let element of document.querySelectorAll(".valueSpan"))
          element.parentElement.getElementsByTagName("br")[0]?.remove(),
            element.parentElement
              .getElementsByClassName("icon-rolimons")[0]
              ?.remove(),
            element.remove();
      })();
    // Without item data every value is 0; wait for it instead of painting zeros.
    if (!c.isRolimonsDataReady()) return;
    k();
    if ("details" === c.getPageType()) {
      let e = document.querySelector(".trades-container");
      if (!e) e = await c.waitForElm(".trades-container");
      if (e)
        for (let offer of e.getElementsByClassName("trade-list-detail-offer")) {
          let robux_line = find_trade_offer_total_line(offer);
          if (robux_line)
            set_trade_offer_totals(
              offer,
              robux_line.querySelector(".robux-line-amount"),
              await c.calculateValueTotalDetails(offer, !0),
            );
        }
    }
    if ("sendOrCounter" === c.getPageType())
      for (let offer of document.getElementsByClassName(
        "trade-request-window-offer",
      )) {
        let robux_line = find_trade_offer_total_line(offer);
        if (robux_line)
          set_trade_offer_totals(
            offer,
            robux_line.querySelector(".robux-line-amount"),
            await c.calculateValueTotalSendOrCounter(offer, !0),
          );
      }
  }
  // [items, robux] from the total calculators; "Both" adds the Routility total with the same Robux.
  function set_trade_offer_totals(offer, amount_el, [items_value, robux_value]) {
    T(amount_el, items_value + robux_value);
    set_trade_total_routility_row(
      amount_el,
      c.showsBothValues() ? routility_items_total(offer) + robux_value : 0,
    );
  }
  function format_trade_item_routility_usd(value) {
    let numeric = Number(value) || 0,
      whole = Math.abs(numeric - Math.round(numeric)) < 0.005;
    return `$${numeric.toLocaleString(undefined, {
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: 2,
    })}`;
  }
  // Routility rows under an item's value: the Routility value ("Both" in Values to use) and the
  // Routility USD price. Both carry the USD row classes, so layout, the totals clearance and the
  // thumbnail filters treat them alike.
  function build_trade_item_routility_row(kind, amount, inline) {
    let row = document.createElement("span"),
      icon = document.createElement("img"),
      text = document.createElement("span"),
      dark = "dark" === c.getColorMode();
    row.className =
      (inline
        ? "valueSpan nte-routility-usd-inline"
        : "valueSpan nte-routility-usd-row") +
      ("value" === kind ? " nte-routility-value-row" : "");
    row.title =
      "value" === kind
        ? "Routility value (RAP when Routility has none)"
        : "Routility USD price";
    row.style.display = "inline-flex";
    row.style.alignItems = "center";
    row.style.gap = inline ? "4px" : "6px";
    row.style.marginLeft = inline ? "8px" : "2px";
    if (!inline) row.style.marginTop = "4px";
    row.style.minHeight = inline ? "18px" : "20px";
    row.style.lineHeight = inline ? "18px" : "20px";
    row.style.whiteSpace = "nowrap";
    row.style.verticalAlign = "middle";
    icon.className = "nte-routility-usd-logo";
    icon.src = c.getURL("assets/routility.png");
    icon.alt = "";
    icon.decoding = "async";
    icon.width = 16;
    icon.height = 16;
    icon.style.display = "block";
    icon.style.width = "16px";
    icon.style.height = "16px";
    icon.style.objectFit = "contain";
    icon.style.flex = "0 0 16px";
    text.className = "valueSpan text-robux";
    if ("usd" === kind)
      text.style.color = dark ? "rgba(125, 211, 252, 0.96)" : "#0369a1";
    text.style.display = "inline-flex";
    text.style.alignItems = "center";
    text.style.minHeight = inline ? "18px" : "20px";
    text.style.lineHeight = inline ? "18px" : "20px";
    text.textContent =
      "value" === kind
        ? c.commafy(Math.round(amount))
        : format_trade_item_routility_usd(amount);
    row.appendChild(icon);
    row.appendChild(text);
    return row;
  }
  function set_trade_item_routility_rows(price_el, rout_value, usd_value) {
    if (!(price_el instanceof Element)) return;
    let inline = !!price_el.closest(
      ".trade-request-window-offer .trade-request-item, .trade-request-window-offer .item-value",
    );
    let rows = [];
    if (rout_value > 0) rows.push(["value", rout_value]);
    if (usd_value > 0) rows.push(["usd", usd_value]);
    // Rebuild only when the amounts, theme or row count changed.
    let key = `${rows.map((r) => r.join(":")).join("|")}|${c.getColorMode()}`;
    let present = price_el.querySelectorAll(
      ".nte-routility-usd-row, .nte-routility-usd-inline",
    ).length;
    if (price_el.dataset.nteRoutilityRows === key && present === rows.length)
      return;
    price_el.dataset.nteRoutilityRows = key;
    for (let old of price_el.querySelectorAll(
      ".nte-routility-usd-row, .nte-routility-usd-break, .nte-routility-usd-inline",
    ))
      old.remove();
    if (inline) {
      price_el.style.removeProperty("height");
      price_el.style.removeProperty("min-height");
      price_el.style.removeProperty("overflow");
    } else if (!rows.length) {
      price_el.style.height = "44px";
      price_el.style.removeProperty("min-height");
      price_el.style.removeProperty("overflow");
    }
    if (!rows.length) return;
    if (inline) {
      let anchor = null;
      let roli_icon = price_el.querySelector(".icon-rolimons");
      if (roli_icon) {
        let node = roli_icon.nextElementSibling;
        while (node) {
          if (
            node.classList?.contains("valueSpan") &&
            !node.classList.contains("nte-routility-usd-inline") &&
            !node.classList.contains("nte-routility-usd-row")
          ) {
            anchor = node;
            break;
          }
          node = node.nextElementSibling;
        }
      }
      if (!anchor) {
        anchor = [
          ...price_el.querySelectorAll(
            ".valueSpan:not(.nte-routility-usd-inline):not(.nte-routility-usd-row)",
          ),
        ].pop();
      }
      for (let [kind, amount] of rows) {
        let row = build_trade_item_routility_row(kind, amount, !0);
        if (anchor) anchor.insertAdjacentElement("afterend", row);
        else price_el.appendChild(row);
        anchor = row;
      }
      price_el.style.overflow = "visible";
      return;
    }
    for (let [kind, amount] of rows) {
      let br = document.createElement("br");
      br.className = "nte-routility-usd-break";
      price_el.appendChild(br);
      price_el.appendChild(build_trade_item_routility_row(kind, amount, !1));
    }
    price_el.style.height = "auto";
    price_el.style.minHeight = rows.length > 1 ? "92px" : "72px";
    price_el.style.overflow = "visible";
  }
  // "Both" in Values to use: the offer's Routility total under its Rolimons total. The row has the
  // valueSpan class so the RAP-total parser and the "values off" cleanup both skip or remove it.
  function set_trade_total_routility_row(amount_el, amount) {
    if (!(amount_el instanceof Element)) return;
    let row = amount_el.querySelector(".nte-routility-total-row");
    // createValuesSpans fixes this cell at 44px; a third line has to grow it, or it covers the buttons.
    if (!(amount > 0)) {
      if (row) {
        row.remove();
        if ("auto" === amount_el.style.height) amount_el.style.height = "44px";
      }
      return;
    }
    if ("auto" !== amount_el.style.height) amount_el.style.height = "auto";
    if (!row) {
      row = document.createElement("span");
      row.className = "valueSpan nte-routility-total-row";
      row.title = "Routility total (RAP for items Routility has no value for)";
      let icon = document.createElement("img");
      icon.className = "nte-routility-usd-logo";
      icon.src = c.getURL("assets/routility.png");
      icon.alt = "";
      icon.decoding = "async";
      icon.width = 18;
      icon.height = 18;
      // valueSpan keeps it out of the details-page RAP reader (last two .text-robux-lg:not(.valueSpan)).
      let text = document.createElement("span");
      text.className = "valueSpan text-robux-lg";
      row.appendChild(icon);
      row.appendChild(text);
      amount_el.appendChild(row);
    }
    set_text_if_changed(row.lastChild, c.commafy(Math.round(amount)));
  }
  async function k() {
    let show_routility_usd = !!(await c.getOption("Show Routility USD Values"));
    let show_routility_value = c.showsBothValues();
    sync_trade_routility_usd_layout(show_routility_usd, show_routility_value);
    for (let item of document.querySelectorAll(".item-card-container")) {
      let e = item.querySelector(".item-card-price");
      if (!e) continue;
      let t = c.getItemIdFromElement(item),
        r = c.getItemNameFromElement(item),
        n = (function (e) {
          if (!(e instanceof Element)) return 0;
          let t = e.cloneNode(!0);
          for (let e of t.querySelectorAll(
            ".valueSpan, .icon-rolimons, .icon-link, br",
          ))
            e.remove();
          return parse_trade_summary_number(t.textContent || "") || 0;
        })(e),
        a = get_trade_el_value_ctx(item, t, r, n);
      e.querySelector(".valueSpan") || c.createValuesSpans(e);
      let o = c.getValueOrRAP(a.targetId, a.name, a.rap);
      set_text_if_changed(e.querySelector(".valueSpan"), c.commafy(o));
      set_trade_item_routility_rows(
        e,
        show_routility_value ? get_trade_context_routility_value(item, e) : 0,
        show_routility_usd
          ? Number(
              c.getUSD(a.targetId, a.name) ||
                c.getUSD(
                  c.resolveRolimonsItemId(
                    a.targetId,
                    a.name,
                    "Bundle" === a.itemType ||
                      !!item.querySelector('a[href*="/bundles/"]'),
                  ),
                  a.name,
                ) ||
                0,
            )
          : 0,
      );
      item.parentElement.parentElement.style.marginBottom = "0px";
    }
    for (let item of document.querySelectorAll(".trade-request-item")) {
      let e = item.querySelector(".item-value");
      if (!e) continue;
      let t = c.getItemIdFromElement(item),
        r = c.getItemNameFromElement(item),
        n = (function (e) {
          if (!(e instanceof Element)) return 0;
          let t = e.cloneNode(!0);
          for (let e of t.querySelectorAll(
            ".valueSpan, .icon-rolimons, .icon-link, br",
          ))
            e.remove();
          return parse_trade_summary_number(t.textContent || "") || 0;
        })(e),
        a = get_trade_el_value_ctx(item, t, r, n);
      e.querySelector(".valueSpan") || c.createValuesSpans(e, { inline: !0 });
      let o = c.getValueOrRAP(a.targetId, a.name, a.rap);
      let value_span = e.querySelector(".valueSpan");
      let value_text = c.commafy(o);
      if (value_span && value_span.innerText !== value_text)
        value_span.innerText = value_text;
      set_trade_item_routility_rows(
        e,
        show_routility_value ? get_trade_context_routility_value(item, e) : 0,
        show_routility_usd
          ? Number(
              c.getUSD(a.targetId, a.name) ||
                c.getUSD(
                  c.resolveRolimonsItemId(
                    a.targetId,
                    a.name,
                    "Bundle" === a.itemType ||
                      !!item.querySelector('a[href*="/bundles/"]'),
                  ),
                  a.name,
                ) ||
                0,
            )
          : 0,
      );
    }
    nte_tag_trade_page_serial_spans();
    // Item USD rows can overflow into Total Value; push totals down when needed.
    requestAnimationFrame(() => {
      sync_trade_offer_total_usd_clearance();
      requestAnimationFrame(sync_trade_offer_total_usd_clearance);
    });
  }
  function T(e, t) {
    void 0 === e.getElementsByClassName("valueSpan")[0] &&
      c.createValuesSpans(e, { large: !0 }),
      set_text_if_changed(e.getElementsByClassName("valueSpan")[0], c.commafy(t));
  }
  function find_send_request_offer_column() {
    let offers = [
      ...document.querySelectorAll(
        ".trade-request-window .trade-request-window-offer, .trade-request-window-offer",
      ),
    ];
    return (
      offers.find((el) =>
        /your request/i.test(el.querySelector("h2")?.textContent || ""),
      ) ||
      offers[1] ||
      null
    );
  }
  function mount_send_value_warning(warning) {
    if (!(warning instanceof Element)) return;
    warning.style.width = "100%";
    warning.style.display = "flex";
    warning.style.justifyContent = "center";
    warning.style.marginTop = "8px";
    warning.style.gridColumn = "1 / -1";
    warning.style.flexBasis = "100%";
    warning.style.alignSelf = "stretch";
    warning.style.justifySelf = "stretch";
    warning.style.position = "relative";
    warning.style.zIndex = "4";
    warning.dataset.nteTaxMount = "1";
    let stats = document.getElementById("winLossStatsContainer");
    if (stats?.parentElement) {
      if (warning.previousElementSibling !== stats)
        stats.insertAdjacentElement("afterend", warning);
      return;
    }
    let wrap = document.querySelector(".trade-request-window-offers");
    if (wrap && warning.parentElement !== wrap) wrap.appendChild(warning);
  }
  async function C() {
    if (!(await get_post_tax_trade_values_enabled())) return I();
    function build_info_svg() {
      let svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "infoSVG");
      svg.setAttribute("width", "32");
      svg.setAttribute("height", "32");
      svg.setAttribute("viewBox", "0 0 32 32");
      svg.style.height = "20px";
      let path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("fill", "currentColor");
      path.setAttribute(
        "d",
        "M16 1.466C7.973 1.466 1.466 7.973 1.466 16c0 8.027 6.507 14.534 14.534 14.534c8.027 0 14.534-6.507 14.534-14.534c0-8.027-6.507-14.534-14.534-14.534zM14.757 8h2.42v2.574h-2.42V8zm4.005 15.622H16.1c-1.034 0-1.475-.44-1.475-1.496V15.26c0-.33-.176-.483-.484-.483h-.88V12.4h2.663c1.035 0 1.474.462 1.474 1.496v6.887c0 .31.176.484.484.484h.88v2.355z",
      );
      svg.appendChild(path);
      return svg;
    }
    function build_value_warning(value, robux, font_size) {
      let outer = document.createElement("div");
      outer.id = "valueWarningRow";
      let inner = document.createElement("div");
      inner.id = "valueWarning";
      inner.style.marginTop = "10px";
      inner.style.backgroundColor =
        "dark" === c.getColorMode() ? "#191b1d" : "#dee1e3";
      inner.style.padding = "3px";
      inner.style.display = "inline-flex";
      inner.style.cursor = "default";
      let span = document.createElement("span");
      span.style.fontSize = font_size;
      span.textContent = `Value received after Robux tax: ${c.commafy(Math.round(value + 0.7 * robux))}`;
      inner.appendChild(span);
      inner.appendChild(build_info_svg());
      outer.appendChild(inner);
      return outer;
    }
    if ("details" === c.getPageType()) {
      let host = document.querySelector(".trades-container");
      if (!host) return I();
      let r = host.getElementsByClassName("trade-list-detail-offer");
      if (!r[1]) return;
      let [n, a] = await c.calculateValueTotalDetails(r[1], !0);
      // Update a warning that already sits where a rebuild would put it; the
      // remove + re-add queued records on every values pass.
      let target = document.querySelector(".trade-buttons"),
        rows = document.querySelectorAll("#valueWarningRow"),
        span = rows.length === 1 && rows[0].querySelector("#valueWarning span");
      if (
        a > 1 &&
        span &&
        (target
          ? target.lastElementChild === rows[0]
          : r[1].nextElementSibling === rows[0])
      ) {
        set_text_if_changed(
          span,
          `Value received after Robux tax: ${c.commafy(Math.round(n + 0.7 * a))}`,
        );
        // Follow a theme flip like a rebuild would (same-value style writes queue nothing).
        rows[0].querySelector("#valueWarning").style.backgroundColor =
          "dark" === c.getColorMode() ? "#191b1d" : "#dee1e3";
      } else {
        I();
        if (a > 1) {
          if (target) target.appendChild(build_value_warning(n, a, "18px"));
          else
            r[1].insertAdjacentElement(
              "afterend",
              build_value_warning(n, a, "18px"),
            );
        }
      }
    }
    if ("sendOrCounter" === c.getPageType()) {
      let request_col = find_send_request_offer_column();
      if (!request_col) return;
      let [r, n] = await c.calculateValueTotalSendOrCounter(request_col, !0);
      if (!(n > 1)) return I();
      let text = `Value received after Robux tax: ${c.commafy(Math.round(r + 0.7 * n))}`;
      let warning = document.getElementById("valueWarningRow");
      if (warning) {
        let span = warning.querySelector("#valueWarning span");
        if (span && span.textContent !== text) span.textContent = text;
      } else {
        warning = build_value_warning(r, n, "15px");
      }
      mount_send_value_warning(warning);
    }
    let warn_svg = document.getElementById("valueWarning")?.querySelector("svg");
    if (warn_svg && !warn_svg.dataset.nteTaxTip) {
      warn_svg.dataset.nteTaxTip = "1";
      c.addTooltip(
        warn_svg,
        "Reminder: you will not receive the full amount of Robux present on the trade because Roblox takes a 30% Robux fee. To disable this reminder, turn off Post-Tax Trade Values in the extension options.",
      );
      c.initTooltips();
    }
  }
  function I() {
    document
      .querySelectorAll("#valueWarningRow, #valueWarning")
      .forEach((el) => el.remove());
  }
  var c = (s("eFyFE"), s("eFyFE"), s("eFyFE"));
  var nte_serial_blur_style_injected = !1;
  function inject_nte_serial_blur_styles() {
    if (nte_serial_blur_style_injected) return;
    nte_serial_blur_style_injected = !0;
    let e = document.createElement("style");
    (e.id = "nte-serial-blur-style"),
      (e.textContent = `
      .light-theme .nte-serial-hide-host .hide-button {
        background-color: #424141;
      }
      .nte-serial-hide-host .hide-button {
        transition: transform .16s ease, filter .16s ease;
      }
      .nte-serial-hide-host:not(.inactive) .hide-button {
        filter: brightness(1.12) saturate(1.08);
      }
      .nte-serial-hide-host:not(.inactive):hover .hide-button {
        filter: brightness(1.18) saturate(1.1);
      }
      .nte-serial-hide-host.nte-serial-hide-pop .hide-button {
        animation: nteSerialHidePop .24s ease-out;
      }
      .nte-serial-masked {
        user-select: none !important;
        letter-spacing: .04em;
      }
      .nte-serial-hide-host {
        margin-left: 8px;
        vertical-align: middle;
      }
      .text-label:has(> .nte-serial-hide-host),
      .nte-trade-action-host {
        display: inline-flex !important;
        align-items: center;
        gap: 8px;
        vertical-align: middle;
      }
      .text-label:has(> .nte-serial-hide-host) > .nte-serial-hide-host,
      .nte-trade-action-host > .nte-serial-hide-host {
        margin-left: 0;
      }
      .text-label:has(> .nte-proof-btn) > .nte-proof-btn,
      .nte-trade-action-host > .nte-proof-btn {
        margin-left: 0;
        transform: none;
        vertical-align: middle;
      }
      .nte-trade-action-host {
        margin-left: 8px;
      }
      .nte-trade-action-host--below {
        display: flex !important;
        align-items: center;
        justify-content: flex-start;
        flex-wrap: wrap;
        gap: 8px;
        width: 100%;
        max-width: 100%;
        box-sizing: border-box;
        margin: 4px 0 8px;
        margin-left: 0 !important;
        padding: 0;
        clear: both;
      }
      .nte-trade-action-host--below > .nte-serial-hide-host {
        margin-left: 0;
        margin-top: 1px;
      }
      .nte-trade-action-host--below > .nte-proof-btn {
        margin-left: 0;
        transform: none;
      }
      .nte-trade-action-host--below > .nte-proof-btn:hover {
        transform: translateY(-1px);
      }
      .nte-serial-hide-host.buttontooltip {
        position: relative;
        display: inline-block;
      }
      .nte-serial-hide-host.buttontooltip .tooltiptext {
        visibility: hidden;
        width: 260px;
        background-color: #000;
        color: #fff;
        text-align: center;
        padding: 5px 0;
        border-radius: 6px;
        position: absolute;
        z-index: 10001;
      }
      .nte-serial-hide-host.buttontooltip:hover .tooltiptext {
        visibility: visible;
      }
      @keyframes nteSerialHidePop {
        0% { transform: scale(1); }
        48% { transform: scale(.88); }
        100% { transform: scale(1); }
      }
      .nte-proof-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-height: 25px;
        min-width: 58px;
        margin-left: 8px;
        padding: 0 13px;
        border: 1px solid rgba(129, 140, 248, 0.36);
        border-radius: 999px;
        background: linear-gradient(180deg, rgba(99, 102, 241, 0.95), rgba(79, 70, 229, 0.96));
        color: #fff;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18), 0 8px 20px rgba(79, 70, 229, 0.22);
        cursor: pointer;
        font: inherit;
        font-size: 12px;
        font-weight: 800;
        line-height: 1;
        letter-spacing: .01em;
        vertical-align: top;
        transform: translateY(-2px);
        transition: transform .16s ease, box-shadow .16s ease, filter .16s ease;
      }
      .nte-proof-btn:hover {
        filter: brightness(1.06);
        transform: translateY(-3px);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 11px 24px rgba(79, 70, 229, 0.3);
      }
      .nte-proof-btn[disabled] {
        cursor: wait;
        opacity: .72;
        transform: translateY(-2px);
      }
      .nte-proof-btn.is-copying::before {
        content: "";
        width: 11px;
        height: 11px;
        border-radius: 999px;
        border: 2px solid rgba(255, 255, 255, .42);
        border-top-color: #fff;
        box-sizing: border-box;
        animation: nte-proof-spin .72s linear infinite;
      }
      @keyframes nte-proof-spin {
        to {
          transform: rotate(360deg);
        }
      }
      .light-theme .nte-proof-btn {
        border-color: rgba(79, 70, 229, 0.22);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.5), 0 8px 18px rgba(79, 70, 229, 0.18);
      }
      .nte-proof-toast {
        position: fixed;
        right: 22px;
        bottom: 22px;
        z-index: 2147483641;
        width: min(320px, calc(100vw - 32px));
        padding: 13px 42px 13px 15px;
        border-radius: 14px;
        background: linear-gradient(160deg, rgba(15, 23, 42, .96), rgba(17, 24, 39, .96));
        border: 1px solid rgba(148, 163, 184, .2);
        box-shadow: 0 20px 52px rgba(2, 6, 23, .4);
        color: #e5edf9;
        font-family: 'Inter', 'Segoe UI', Roboto, system-ui, sans-serif;
        opacity: 0;
        transform: translateY(10px);
        transition: opacity .18s ease, transform .18s ease;
      }
      .nte-proof-toast.is-visible {
        opacity: 1;
        transform: translateY(0);
      }
      .nte-proof-toast-title {
        font-size: 13px;
        font-weight: 850;
        line-height: 1.1;
      }
      .nte-proof-toast-close {
        position: absolute;
        top: 8px;
        right: 8px;
        width: 25px;
        height: 25px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 1px solid rgba(148, 163, 184, .2);
        border-radius: 999px;
        background: rgba(255, 255, 255, .07);
        color: inherit;
        cursor: pointer;
        font: 900 13px/1 'Inter', 'Segoe UI', Roboto, system-ui, sans-serif;
      }
      .nte-proof-toast-close:hover {
        background: rgba(255, 255, 255, .13);
      }
      .nte-proof-toast-sub {
        margin-top: 4px;
        font-size: 12px;
        font-weight: 650;
        line-height: 1.35;
        color: rgba(226, 232, 240, .75);
      }
      .nte-proof-toast--permission {
        width: min(380px, calc(100vw - 32px));
      }
      .nte-proof-toast--text {
        width: min(360px, calc(100vw - 32px));
      }
      .nte-proof-toast--proof {
        width: min(390px, calc(100vw - 32px));
        padding: 38px 15px 14px;
      }
      .nte-proof-toast-proof {
        margin: 10px 0 12px;
        padding: 10px 11px;
        border-radius: 10px;
        background: rgba(255, 255, 255, .06);
        border: 1px solid rgba(148, 163, 184, .16);
        color: inherit;
        font: 800 12px/1.45 'Inter', 'Segoe UI', Roboto, system-ui, sans-serif;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .nte-proof-toast--proof .nte-proof-toast-proof {
        margin: 0 0 12px;
        text-align: center;
      }
      .nte-proof-toast-preview {
        display: block;
        width: 100%;
        max-height: 230px;
        margin-top: 12px;
        border-radius: 11px;
        object-fit: contain;
        background: rgba(0, 0, 0, .34);
        border: 1px solid rgba(148, 163, 184, .18);
      }
      .nte-proof-toast-actions {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        margin-top: 11px;
      }
      .nte-proof-toast-copy {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-height: 29px;
        padding: 0 13px;
        border-radius: 999px;
        border: 1px solid rgba(129, 140, 248, .38);
        background: rgba(99, 102, 241, .92);
        color: #fff;
        cursor: pointer;
        font: 800 12px/1 'Inter', 'Segoe UI', Roboto, system-ui, sans-serif;
      }
      .nte-proof-toast-copy[disabled] {
        opacity: .72;
        cursor: wait;
      }
      .nte-proof-toast-copy:hover {
        filter: brightness(1.06);
      }
      .nte-proof-toast-actions .nte-proof-toast-copy {
        min-width: 112px;
      }
      .light-theme .nte-proof-toast {
        background: linear-gradient(180deg, rgba(255, 255, 255, .98), rgba(248, 250, 252, .98));
        border-color: rgba(15, 23, 42, .12);
        box-shadow: 0 18px 42px rgba(15, 23, 42, .14);
        color: #111827;
      }
      .light-theme .nte-proof-toast-sub {
        color: rgba(71, 85, 105, .82);
      }
      .light-theme .nte-proof-toast-close {
        background: rgba(15, 23, 42, .05);
        border-color: rgba(15, 23, 42, .1);
      }
      .light-theme .nte-proof-toast-close:hover {
        background: rgba(15, 23, 42, .09);
      }
      .light-theme .nte-proof-toast-proof {
        background: rgba(15, 23, 42, .045);
        border-color: rgba(15, 23, 42, .1);
      }
      .light-theme .nte-proof-toast-preview {
        background: rgba(15, 23, 42, .06);
        border-color: rgba(15, 23, 42, .1);
      }
    `),
      document.head.appendChild(e);
  }
  function nte_serial_hide_icon_url() {
    return document.querySelector(".light-theme")
      ? c.getURL("assets/serials_on_lightmode.svg")
      : c.getURL("assets/serials_on.svg");
  }
  function nte_serials_currently_blurred() {
    return !!document.querySelector("[data-nte-serial-blurred='1']");
  }
  function nte_tag_trade_page_serial_spans() {
    let scopes = [];
    let a = document.querySelector(".trades-container");
    a && scopes.push(a);
    let b = document.querySelector(".trade-request-window");
    b && !scopes.includes(b) && scopes.push(b);
    for (let scope of scopes) {
      for (let root of scope.querySelectorAll(
        ".item-card-container, .trade-item-card",
      )) {
        if (root.closest(".tradeListValuesBox")) continue;
        for (let el of root.querySelectorAll("span, div, button, a, p")) {
          if (el.closest(".tradeListValuesBox")) continue;
          if (
            el.classList.contains("valueSpan") ||
            el.classList.contains("icon-rolimons") ||
            el.classList.contains("icon-link")
          )
            continue;
          if (el.classList.contains("nte-trade-serial")) continue;
          if (el.childElementCount !== 0) continue;
          let text = (el.textContent || "").replace(/\s/g, "").trim();
          if (!/^#\d[\d,]*$/.test(text) || text.length > 24) continue;
          el.classList.add("nte-trade-serial");
        }
      }
    }
  }
  function nte_serial_mask(text) {
    return String(text || "")
      .trim()
      .startsWith("#")
      ? "#\u2022\u2022\u2022\u2022"
      : "\u2022\u2022\u2022\u2022";
  }
  function nte_set_serial_target_blur(el, blurred) {
    if (!el) return;
    let original =
      el.getAttribute("data-nte-serial-text") || el.textContent || "";
    if (!el.hasAttribute("data-nte-serial-text"))
      el.setAttribute("data-nte-serial-text", original);
    el.textContent = blurred ? nte_serial_mask(original) : original;
    el.classList.toggle("nte-serial-masked", blurred);
    if (blurred) el.setAttribute("data-nte-serial-blurred", "1");
    else el.removeAttribute("data-nte-serial-blurred");
  }
  function nte_collect_serial_targets() {
    let seen = new Set();
    let targets = [];
    function add(el) {
      if (!el || seen.has(el)) return;
      seen.add(el), targets.push(el);
    }
    for (let c of document.getElementsByClassName("limited-number-container")) {
      for (let el of c.querySelectorAll(".limited-number, span")) {
        let text = (
          el.getAttribute("data-nte-serial-text") ||
          el.textContent ||
          ""
        ).trim();
        if (/^\d[\d,]*$/.test(text)) add(el);
      }
    }
    for (let el of document.querySelectorAll(".nte-trade-serial")) add(el);
    return targets;
  }
  function set_nte_serial_text_blur(blurred) {
    nte_tag_trade_page_serial_spans();
    for (let el of nte_collect_serial_targets())
      nte_set_serial_target_blur(el, blurred);
  }
  function toggle_nte_serial_text_blur() {
    set_nte_serial_text_blur(!nte_serials_currently_blurred());
  }
  // serial blur: unblurred <-> blurred (host click); every N pass re-syncs the host icon and label, writing only on change
  function update_nte_serial_hide_controls() {
    let e = nte_serials_currently_blurred(),
      t = nte_serial_hide_icon_url();
    for (let r of document.querySelectorAll(".nte-serial-hide-host")) {
      r.classList.toggle("inactive", !e);
      r.classList.toggle("is-active", e);
      let img = r.querySelector("img");
      img && set_attr_if_changed(img, "src", t);
      let tip = r.querySelector(".tooltiptext");
      if (tip) set_text_if_changed(tip, e ? "Unblur Serials" : "Blur Serials");
    }
  }
  function nte_paired_name_visible(e) {
    if (!e || !e.isConnected) return !1;
    if (e.classList.contains("ng-hide")) return !1;
    let t = e.getBoundingClientRect();
    return !(t.width < 2 || t.height < 2);
  }
  function nte_place_trade_action_host_below(header, host) {
    if (!header || !host) return host;
    add_class_if_missing(host, "nte-trade-action-host--below");
    remove_class_if_present(host, "text-label");
    if (host.tagName === "SPAN") {
      let next = document.createElement("div");
      next.className = host.className;
      for (let attr of host.attributes)
        if (attr.name !== "class") next.setAttribute(attr.name, attr.value);
      while (host.firstChild) next.appendChild(host.firstChild);
      host.replaceWith(next);
      host = next;
    }
    if (
      host.parentElement !== header.parentElement ||
      host.previousElementSibling !== header
    )
      header.insertAdjacentElement("afterend", host);
    return host;
  }
  function nte_is_robux_offered_action_label(label) {
    if (!label) return !1;
    if (label.closest?.(".robux-line")) return !0;
    if (label.classList?.contains?.("robux-line-value")) return !0;
    let text = String(label.childNodes?.[0]?.textContent || label.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    return text.includes("robux offered");
  }
  function nte_is_serial_action_label(label) {
    if (!label || !label.isConnected) return !1;
    if (label.classList.contains("nte-trade-action-host")) return !0;
    if (label.classList.contains("ng-hide")) return !1;
    if (!label.classList.contains("text-label")) return !1;
    if (nte_is_robux_offered_action_label(label)) return !1;
    if (label.closest(".trade-list-detail-offer")) return !1;
    return !0;
  }
  function nte_trade_action_header(paired_name) {
    return (
      paired_name?.closest?.(".trades-header-nowrap") ||
      paired_name?.parentElement ||
      null
    );
  }
  function nte_ensure_trade_action_host(paired_name, detail) {
    let header = nte_trade_action_header(paired_name);
    if (!header) return null;
    let scope =
      detail ||
      paired_name?.closest?.(".trades-list-detail") ||
      paired_name?.closest?.(".trades-container") ||
      header.parentElement;
    let host =
      scope?.querySelector?.(".nte-trade-action-host") ||
      header.parentElement?.querySelector?.(".nte-trade-action-host") ||
      header.querySelector(".nte-trade-action-host");
    if (host) return nte_place_trade_action_host_below(header, host);
    host = document.createElement("div");
    host.className = "nte-trade-action-host nte-trade-action-host--below";
    host.setAttribute("data-nte-trade-action-host", "1");
    header.insertAdjacentElement("afterend", host);
    return host;
  }
  function nte_find_serial_hide_mount(paired_name) {
    if (!paired_name) return null;
    let detail =
      paired_name.closest(".trades-list-detail") ||
      paired_name.closest(".trades-container") ||
      (paired_name.parentNode && paired_name.parentNode.parentNode);
    if (!detail) return null;
    for (let label of detail.querySelectorAll(
      ".text-label.ng-binding:not(.ng-hide), .text-label:not(.ng-hide)",
    )) {
      if (
        !label.classList.contains("nte-trade-action-host") &&
        nte_is_serial_action_label(label)
      )
        return label;
    }
    return nte_ensure_trade_action_host(paired_name, detail);
  }
  function nte_relocate_misplaced_trade_actions(paired_name, detail) {
    let existing =
      detail?.querySelector?.(".nte-serial-hide-host") ||
      document.querySelector(".nte-serial-hide-host");
    if (!existing?.isConnected) return null;
    let parent = existing.parentElement;
    let needs_move =
      !parent ||
      nte_is_robux_offered_action_label(parent) ||
      parent.closest?.(".robux-line") ||
      parent.closest?.(".trade-list-detail-offer");
    if (!needs_move) return parent;
    let mount = nte_ensure_trade_action_host(paired_name, detail);
    if (!mount || mount === parent) return parent;
    let proof = parent.querySelector?.(".nte-proof-btn");
    mount.appendChild(existing);
    if (proof) mount.appendChild(proof);
    return mount;
  }
  function nte_insert_serial_hide_button(e) {
    if (!e || !nte_paired_name_visible(e)) return !1;
    if (e.closest(".trade-request-window")) return !1;
    let detail =
      e.closest(".trades-list-detail") ||
      e.closest(".trades-container") ||
      (e.parentNode && e.parentNode.parentNode);
    if (detail?.querySelector?.(".nte-serial-hide-host")) {
      e.classList.add("hide-button-inserted");
      return !1;
    }
    if (
      e.classList.contains("hide-button-inserted") &&
      !detail?.querySelector?.(".nte-serial-hide-host")
    )
      e.classList.remove("hide-button-inserted");
    if (e.classList.contains("hide-button-inserted")) return !1;
    let r = nte_find_serial_hide_mount(e);
    if (!r) return !1;
    if (r.querySelector(".nte-serial-hide-host")) return !1;
    let n = document.createElement("div");
    (n.className = "inactive buttontooltip nte-serial-hide-host"),
      (n.style.display = "inline-block"),
      n.setAttribute("data-nevos-serial-hider", "1");
    let a = document.createElement("img");
    (a.className = "hide-button limited-icon-container tooltip-pastnames"),
      (a.style.width = "25px"),
      (a.style.marginTop = "-3px"),
      (a.style.cursor = "pointer"),
      (a.alt = ""),
      (a.src = nte_serial_hide_icon_url());
    let o = document.createElement("span");
    (o.className = "tooltiptext"),
      (o.style.marginTop = "-5.5px"),
      (o.style.marginLeft = "3px"),
      (o.style.pointerEvents = "none"),
      (o.style.width = "130px"),
      (o.textContent = "Blur Serials"),
      n.appendChild(a),
      n.appendChild(o),
      (n.onclick = (e) => {
        e.preventDefault(),
          e.stopPropagation(),
          n.classList.remove("nte-serial-hide-pop"),
          void n.offsetWidth,
          n.classList.add("nte-serial-hide-pop"),
          toggle_nte_serial_text_blur(),
          update_nte_serial_hide_controls();
      }),
      r.appendChild(n),
      e.classList.add("hide-button-inserted");
    return !0;
  }
  function ensure_nte_serial_hash_button() {
    inject_nte_serial_blur_styles();
    let e = c.getPageType(),
      t = !!document.querySelector(
        ".trades-container, .trade-request-window, .trade-row, .trades-list-detail",
      );
    if (!t && "details" !== e && "sendOrCounter" !== e) return;
    let was_blurred = nte_serials_currently_blurred();
    nte_tag_trade_page_serial_spans();
    if (was_blurred) set_nte_serial_text_blur(!0);
    let detail = document.querySelector(
      ".trades-list-detail, .trades-container",
    );
    let paired =
      [...document.getElementsByClassName("trades-header-nowrap")]
        .at(-1)
        ?.querySelector(".paired-name") ||
      detail?.querySelector?.(".paired-name");
    let existing = detail?.querySelector?.(".nte-serial-hide-host");
    if (existing && existing.isConnected) {
      nte_relocate_misplaced_trade_actions(paired, detail);
      let action_host = existing.closest(".nte-trade-action-host");
      let header = nte_trade_action_header(paired);
      if (action_host && header) nte_place_trade_action_host_below(header, action_host);
      return void update_nte_serial_hide_controls();
    }
    for (let paired of document.querySelectorAll(
      ".hide-button-inserted",
    )) {
      let scope =
        paired.closest(".trades-list-detail") ||
        paired.closest(".trades-container");
      if (!scope?.querySelector?.(".nte-serial-hide-host"))
        paired.classList.remove("hide-button-inserted");
    }
    let r = [...document.getElementsByClassName("trades-header-nowrap")]
      .at(-1)
      ?.querySelector(".paired-name");
    if (nte_insert_serial_hide_button(r))
      return void update_nte_serial_hide_controls();
    for (let e of document.querySelectorAll(
      ".trades-list-detail .paired-name, .trades-container .paired-name",
    ))
      if (nte_insert_serial_hide_button(e))
        return void update_nte_serial_hide_controls();
    update_nte_serial_hide_controls();
  }
  const nte_quick_proof_option_name = "Quick Proof";
  var nte_quick_proof_asset_cache = {};
  var nte_quick_proof_logo_cache = null;

  function remove_nte_quick_proof_buttons() {
    for (let btn of document.querySelectorAll(".nte-proof-btn")) btn.remove();
  }

  async function ensure_nte_quick_proof_button() {
    inject_nte_serial_blur_styles();
    let tab = get_current_trade_tab();
    if (
      c.getPageType() !== "details" ||
      (tab !== "completed" && tab !== "inactive")
    )
      return remove_nte_quick_proof_buttons();
    if (false === (await c.getOption(nte_quick_proof_option_name)))
      return remove_nte_quick_proof_buttons();
    ensure_nte_serial_hash_button();
    let detail = document.querySelector(
      ".trades-list-detail, .trades-container",
    );
    let paired =
      [...document.getElementsByClassName("trades-header-nowrap")]
        .at(-1)
        ?.querySelector(".paired-name") ||
      detail?.querySelector?.(".paired-name");
    nte_relocate_misplaced_trade_actions(paired, detail);
    let serial =
      detail?.querySelector?.(".nte-serial-hide-host") ||
      document.querySelector(".nte-serial-hide-host");
    let host = serial?.parentElement;
    if (!host || !nte_is_serial_action_label(host)) {
      host =
        detail?.querySelector?.(".nte-trade-action-host") ||
        nte_ensure_trade_action_host(paired, detail);
    }
    if (!host) return remove_nte_quick_proof_buttons();
    for (let btn of document.querySelectorAll(".nte-proof-btn"))
      if (btn.parentElement !== host) btn.remove();
    let btn = host.querySelector(".nte-proof-btn");
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nte-proof-btn";
      btn.textContent = "Proof";
      btn.setAttribute("aria-label", "Copy trade proof");
      btn.title = "Copy trade proof";
      btn.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        run_nte_quick_proof(btn).catch((err) => {
          console.debug("NTE quick proof failed", err);
          if (nte_quick_proof_capture_denied(err?.message)) return;
          nte_quick_proof_toast(
            "Proof failed",
            err?.message || "Could not copy the proof.",
            true,
          );
        });
      };
    }
    if (serial && serial.parentElement === host) {
      if (serial.nextSibling !== btn)
        host.insertBefore(btn, serial.nextSibling);
    } else if (btn.parentElement !== host) {
      host.appendChild(btn);
    }
  }

  function nte_quick_proof_toast(title, sub, error = false) {
    let old = document.querySelector(".nte-proof-toast");
    old?.__nte_proof_cleanup?.();
    old?.remove();
    let toast = document.createElement("div");
    toast.className = "nte-proof-toast";
    toast.innerHTML = `<button type="button" class="nte-proof-toast-close" aria-label="Close">x</button><div class="nte-proof-toast-title">${nte_quick_proof_esc(title)}</div><div class="nte-proof-toast-sub">${nte_quick_proof_esc(sub || "")}</div>`;
    if (error) toast.style.borderColor = "rgba(248, 113, 113, .34)";
    nte_quick_proof_bind_toast_close(toast);
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add("is-visible"));
  }

  function nte_quick_proof_capture_denied(message) {
    return /permission|activeTab|<all_urls>|not allowed to/i.test(
      String(message || ""),
    );
  }

  function nte_quick_proof_text_toast(proof_text, title = "Proof text ready") {
    let old = document.querySelector(".nte-proof-toast");
    old?.__nte_proof_cleanup?.();
    old?.remove();
    let toast = document.createElement("div");
    toast.className = "nte-proof-toast nte-proof-toast--text";
    toast.innerHTML = `
      <button type="button" class="nte-proof-toast-close" aria-label="Close">x</button>
      <div class="nte-proof-toast-title">${nte_quick_proof_esc(title)}</div>
      <pre class="nte-proof-toast-proof">${nte_quick_proof_esc(proof_text)}</pre>
      <button type="button" class="nte-proof-toast-copy">Copy Text</button>
    `;
    nte_quick_proof_bind_toast_close(toast);
    let btn = toast.querySelector(".nte-proof-toast-copy");
    btn.onclick = async (event) => {
      event.preventDefault();
      event.stopPropagation();
      try {
        await navigator.clipboard.writeText(proof_text);
        btn.textContent = "Copied";
      } catch {
        btn.textContent = "Copy Failed";
      }
    };
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add("is-visible"));
  }

  function nte_quick_proof_close_toast(toast) {
    toast?.classList.remove("is-visible");
    setTimeout(() => {
      toast?.__nte_proof_cleanup?.();
      toast?.remove();
    }, 220);
  }

  function nte_quick_proof_bind_toast_close(toast) {
    let close = toast?.querySelector(".nte-proof-toast-close");
    if (!close) return;
    close.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      nte_quick_proof_close_toast(toast);
    };
  }

  function nte_quick_proof_set_copy_state(btn, text, delay = 1200) {
    btn.textContent = text;
    if (delay > 0)
      setTimeout(() => {
        if (btn?.isConnected)
          btn.textContent =
            btn.getAttribute("data-nte-label") || btn.textContent;
      }, delay);
  }

  async function nte_quick_proof_preview_toast(proof_text, blob) {
    let old = document.querySelector(".nte-proof-toast");
    old?.__nte_proof_cleanup?.();
    old?.remove();
    let url = URL.createObjectURL(blob),
      toast = document.createElement("div");
    toast.className = "nte-proof-toast nte-proof-toast--proof";
    toast.__nte_proof_cleanup = () => URL.revokeObjectURL(url);
    toast.innerHTML = `
      <button type="button" class="nte-proof-toast-close" aria-label="Close">x</button>
      <pre class="nte-proof-toast-proof">${nte_quick_proof_esc(proof_text)}</pre>
      <img class="nte-proof-toast-preview" alt="Trade proof preview" src="${nte_quick_proof_esc(url)}">
      <div class="nte-proof-toast-actions">
        <button type="button" class="nte-proof-toast-copy nte-proof-toast-copy-text" data-nte-label="Copy Text">Copy Text</button>
        <button type="button" class="nte-proof-toast-copy nte-proof-toast-copy-image" data-nte-label="Copy Image">Copy Image</button>
      </div>
    `;
    nte_quick_proof_bind_toast_close(toast);
    let text_btn = toast.querySelector(".nte-proof-toast-copy-text"),
      image_btn = toast.querySelector(".nte-proof-toast-copy-image");
    text_btn.onclick = async (event) => {
      event.preventDefault();
      event.stopPropagation();
      try {
        await navigator.clipboard.writeText(proof_text);
        nte_quick_proof_set_copy_state(text_btn, "Copied");
      } catch {
        nte_quick_proof_set_copy_state(text_btn, "Failed");
      }
    };
    image_btn.onclick = async (event) => {
      event.preventDefault();
      event.stopPropagation();
      image_btn.disabled = true;
      image_btn.textContent = "Copying...";
      try {
        await nte_quick_proof_copy_image(blob);
        nte_quick_proof_set_copy_state(image_btn, "Copied");
      } catch {
        nte_quick_proof_set_copy_state(image_btn, "Failed");
      } finally {
        setTimeout(() => {
          if (image_btn?.isConnected) image_btn.disabled = false;
        }, 500);
      }
    };
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add("is-visible"));
  }

  function nte_quick_proof_esc(value) {
    return String(value || "").replace(
      /[&<>"']/g,
      (ch) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[ch],
    );
  }

  function nte_quick_proof_timeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error(message));
      }, ms);
      Promise.resolve(promise).then(
        (value) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  function nte_quick_proof_message(message, ms = 7000) {
    return nte_quick_proof_timeout(
      new Promise((resolve) => nte_send_message(message, resolve)),
      ms,
      "Proof request timed out.",
    );
  }

  function nte_quick_proof_number(text) {
    let match = String(text || "").match(/-?\d[\d,]*/);
    return match ? parseInt(match[0].replace(/,/g, ""), 10) || 0 : 0;
  }

  function nte_quick_proof_compact(value) {
    let n = Math.round(Number(value) || 0),
      abs = Math.abs(n),
      sign = n < 0 ? "-" : "";
    function trim(v) {
      return v.replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1");
    }
    if (abs >= 1000000)
      return `${sign}${trim((abs / 1000000).toFixed(abs >= 10000000 ? 1 : 2))}m`;
    if (abs >= 1000)
      return `${sign}${trim((abs / 1000).toFixed(abs >= 100000 ? 0 : 1))}k`;
    return `${n}`;
  }

  function nte_quick_proof_parse_time(value) {
    if (value === undefined || value === null || value === "") return 0;
    let numeric =
      typeof value === "number" ||
      (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim()));
    let time = numeric ? Number(value) : new Date(value).getTime();
    if (numeric && time > 0 && time < 10000000000) time *= 1000;
    return Number.isFinite(time) && time > 0 ? time : 0;
  }

  function nte_quick_proof_format_date(time) {
    if (!(Number(time) > 0)) return "";
    try {
      return new Date(time).toLocaleDateString("en-US", {
        month: "numeric",
        day: "numeric",
        year: "numeric",
      });
    } catch {
      return "";
    }
  }

  function nte_quick_proof_row_date(row) {
    let row_time = nte_quick_proof_parse_time(
      row?.getAttribute("data-nte-trade-time"),
    );
    if (row_time > 0) return nte_quick_proof_format_date(row_time);
    let text =
      trade_row_date_text(row) ||
      row?.querySelector(".text-date-hint, .trade-sent-date")?.textContent ||
      row?.textContent ||
      "";
    let match = text.match(/\b\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}\b/);
    if (match) return match[0].replaceAll("-", "/").replaceAll(".", "/");
    let parsed = nte_quick_proof_parse_time(
      text.replace(/completed|accepted|declined|inactive/gi, "").trim(),
    );
    return nte_quick_proof_format_date(parsed);
  }

  function nte_quick_proof_obj_time(obj, depth = 0) {
    if (!obj || "object" !== typeof obj || depth > 2) return 0;
    let candidates = [
      obj.completed,
      obj.completedAt,
      obj.completedTime,
      obj.completedUtc,
      obj.completedDate,
      obj.completedOn,
      obj.dateCompleted,
      obj.updated,
      obj.updatedAt,
      obj.updatedTime,
      obj.updatedUtc,
      obj.modified,
      obj.modifiedAt,
      obj.created,
      obj.createdAt,
      obj.createdTime,
      obj.createdUtc,
      obj.createdDate,
      obj.createdOn,
      obj.date,
      obj.dateCreated,
      obj.timestamp,
      obj.tradeStatusDate,
      obj.__nte_trade_time,
    ];
    for (let value of candidates) {
      let time = nte_quick_proof_parse_time(value);
      if (time > 0) return time;
    }
    for (let value of Object.values(obj)) {
      if (value && "object" === typeof value) {
        let time = nte_quick_proof_obj_time(value, depth + 1);
        if (time > 0) return time;
      }
    }
    return 0;
  }

  function nte_quick_proof_trade_time(list_raw, detail_raw, row) {
    let list_time = nte_quick_proof_obj_time(list_raw);
    if (list_time > 0) return list_time;
    let detail_time = nte_quick_proof_obj_time(detail_raw);
    if (detail_time > 0) return detail_time;
    let row_date = nte_quick_proof_row_date(row);
    return nte_quick_proof_parse_time(row_date);
  }

  async function nte_quick_proof_self_name() {
    let meta = document.querySelector('meta[name="user-data"]');
    let direct =
      meta?.getAttribute("data-name") ||
      meta?.getAttribute("data-displayname") ||
      "";
    if (direct) return direct;
    let id = meta?.getAttribute("data-userid") || "";
    if (/^\d+$/.test(id)) {
      try {
        let resp = await nte_quick_proof_timeout(
          fetch(`https://users.roblox.com/v1/users/${id}`, {
            credentials: "include",
          }),
          5000,
          "User lookup timed out.",
        );
        let json = resp.ok ? await resp.json() : null;
        if (json?.name) return json.name;
      } catch {}
    }
    return "You";
  }

  function nte_quick_proof_title() {
    let paired = [...document.getElementsByClassName("trades-header-nowrap")]
      .at(-1)
      ?.querySelector(".paired-name");
    let text = paired?.textContent?.replace(/\s+/g, " ").trim() || "";
    return text || "Completed trade";
  }

  function nte_quick_proof_item_value(card) {
    let value = nte_quick_proof_number(
      card.querySelector(".valueSpan")?.textContent || "",
    );
    if (value > 0) return value;
    return (
      c.getValueOrRAP(
        c.getItemIdFromElement(card),
        c.getItemNameFromElement(card),
        nte_quick_proof_item_rap(card),
      ) || 0
    );
  }

  function nte_quick_proof_item_rap(card) {
    let price = card.querySelector(
      ".item-card-price, .item-value, .robux-line-amount",
    );
    if (!price) return 0;
    let copy = price.cloneNode(true);
    for (let el of copy.querySelectorAll(
      ".valueSpan, .icon-rolimons, .icon-link, .nte-routility-usd-row, .nte-routility-usd-inline, img, br",
    ))
      el.remove();
    return nte_quick_proof_number(copy.textContent || "");
  }

  function nte_quick_proof_serial(card) {
    let text =
      card.querySelector(
        ".limited-number-container:not(.ng-hide) .limited-number",
      )?.textContent ||
      card.querySelector(".nte-trade-serial")?.textContent ||
      "";
    text = String(text || "")
      .replace(/\s+/g, "")
      .trim();
    return /^#?\d[\d,]*$/.test(text)
      ? text.startsWith("#")
        ? text
        : `#${text}`
      : "";
  }

  function nte_quick_proof_offer_items(offer) {
    let cards = Array.from(
      offer?.querySelectorAll(".item-card-container") || [],
    );
    return cards.map((card) => {
      let name =
        card.querySelector(".item-card-name span")?.textContent?.trim() ||
        card.querySelector(".item-card-name-link")?.textContent?.trim() ||
        card.querySelector(".item-card-name")?.textContent?.trim() ||
        c.getItemNameFromElement(card) ||
        "Unknown Item";
      return {
        name,
        value: nte_quick_proof_item_value(card),
        rap: nte_quick_proof_item_rap(card),
        serial: nte_quick_proof_serial(card),
        target_id:
          card
            .querySelector("thumbnail-2d")
            ?.getAttribute("thumbnail-target-id") ||
          card
            .querySelector(".thumbnail-2d-container")
            ?.getAttribute("thumbnail-target-id") ||
          card
            .querySelector('a[href*="/catalog/"]')
            ?.href?.match(/\/catalog\/(\d+)/)?.[1] ||
          c.getItemIdFromElement(card) ||
          "",
        target_type:
          card
            .querySelector(".thumbnail-2d-container")
            ?.getAttribute("thumbnail-type") ||
          (card.querySelector('a[href*="/bundles/"]') ? "Bundle" : "") ||
          card.querySelector("thumbnail-2d")?.getAttribute("thumbnail-type") ||
          "",
        thumb: get_card_item_thumb_url(card),
        flags: Array.from(
          card.querySelectorAll(
            ".flagBox img, .rare-flag img, .projected-flag img",
          ),
        )
          .map((img) => img.src)
          .filter(Boolean),
      };
    });
  }

  function nte_quick_proof_offer_total(offer, items) {
    let rendered = get_trade_offer_rendered_totals(offer, false);
    if (Number.isFinite(rendered?.value_total)) return rendered.value_total;
    return items.reduce(
      (sum, item) => sum + (Number(item.value) || Number(item.rap) || 0),
      0,
    );
  }

  function nte_quick_proof_key(text) {
    return String(text || "")
      .toLowerCase()
      .replace(/[#,()\-:'`"]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function nte_quick_proof_item_acronym(item) {
    let data = c.getRolimonsData?.(),
      id =
        c.resolveRolimonsItemId?.(
          item?.target_id,
          item?.name,
          /bundle/i.test(String(item?.target_type || "")),
        ) || item?.target_id,
      row =
        data?.items?.[String(id)] ||
        data?.items?.[String(item?.target_id || "")],
      acronym = Array.isArray(row) ? String(row[1] || "").trim() : "";
    if (!acronym || acronym === "-" || /^n\/?a$/i.test(acronym)) return "";
    if (nte_quick_proof_key(acronym) === nte_quick_proof_key(item?.name))
      return "";
    return acronym;
  }

  function nte_quick_proof_item_label(item) {
    if (!item?.name) return "";
    let acronym = nte_quick_proof_item_acronym(item);
    return acronym ? `${item.name} (${acronym})` : item.name;
  }

  async function nte_quick_proof_raw_trade(trade_id) {
    if (!trade_id) return null;
    let cached = get_trade_row_raw_cache_entry(trade_id);
    if (cached) return cached;
    let from_bg = await nte_quick_proof_message(
      { type: "getCachedTrade", tradeId: trade_id },
      2500,
    ).catch(() => null);
    if (from_bg) return from_bg;
    try {
      let resp = await nte_quick_proof_timeout(
        fetch_trade_api(`https://trades.roblox.com/v2/trades/${trade_id}`, {
          credentials: "include",
        }),
        7000,
        "Trade lookup timed out.",
      );
      if (resp.ok) return await resp.json();
    } catch {}
    return null;
  }

  async function nte_quick_proof_list_trade(trade_id) {
    trade_id = String(trade_id || "").trim();
    if (!trade_id) return null;
    let cached = get_trade_row_raw_cache_entry(trade_id);
    if (cached && nte_quick_proof_obj_time(cached) > 0) return cached;
    let from_bg = await nte_quick_proof_message(
      { type: "getCachedTrade", tradeId: trade_id },
      2500,
    ).catch(() => null);
    if (from_bg && nte_quick_proof_obj_time(from_bg) > 0) return from_bg;
    try {
      let cursor = "";
      for (let page = 0; page < 3; page++) {
        let url = `https://trades.roblox.com/v1/trades/completed?limit=100&sortOrder=Desc`;
        if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
        let resp = await nte_quick_proof_timeout(
          fetch_trade_api(url, { credentials: "include" }),
          7000,
          "Trade date lookup timed out.",
        );
        if (!resp.ok) break;
        let json = await resp.json();
        let match = (json?.data || []).find(
          (trade) => String(trade?.id ?? trade?.tradeId ?? "") === trade_id,
        );
        if (match) {
          nte_send_message(
            { type: "cacheTrade", tradeId: trade_id, trade: match },
            function () {},
          );
          return match;
        }
        cursor = json?.nextPageCursor || "";
        if (!cursor) break;
      }
    } catch {}
    return null;
  }

  async function nte_quick_proof_data() {
    let row = document.querySelector(".trade-row.selected");
    let trade_id =
      (await get_history_trade_id().catch(() => "")) ||
      get_selected_trade_id_sync(row) ||
      "";
    let list_raw_promise = nte_quick_proof_list_trade(trade_id),
      raw_promise = nte_quick_proof_raw_trade(trade_id),
      self_name_promise = nte_quick_proof_self_name();
    let gave_offer = get_self_offer_element();
    let received_offer = get_partner_offer_element();
    let gave_items = nte_quick_proof_offer_items(gave_offer);
    let received_items = nte_quick_proof_offer_items(received_offer);
    if (!gave_items.length && !received_items.length)
      throw new Error("No trade items found.");
    let gave_total = nte_quick_proof_offer_total(gave_offer, gave_items);
    let received_total = nte_quick_proof_offer_total(
      received_offer,
      received_items,
    );
    let partner_name = get_history_trade_partner_name(row);
    let [list_raw, raw, self_name] = await Promise.all([
      list_raw_promise,
      raw_promise,
      self_name_promise,
    ]);
    let date_text =
      nte_quick_proof_format_date(
        nte_quick_proof_trade_time(list_raw, raw, row),
      ) ||
      nte_quick_proof_row_date(row) ||
      "Unknown";
    let gave_top_item = [...gave_items].sort(
      (a, b) => (b.value || b.rap || 0) - (a.value || a.rap || 0),
    )[0];
    let received_top_item = [...received_items].sort(
      (a, b) => (b.value || b.rap || 0) - (a.value || a.rap || 0),
    )[0];
    let gave_top = nte_quick_proof_item_label(gave_top_item) || "No items";
    let received_top =
      nte_quick_proof_item_label(received_top_item) || "No items";
    let proof_text = `${gave_top} / ${received_top}\n${nte_quick_proof_compact(gave_total)} vs ${nte_quick_proof_compact(received_total)}\nS: ${partner_name}\nR: ${self_name}\nD: ${date_text}`;
    return {
      trade_id,
      title: nte_quick_proof_title(),
      proof_text,
      sender_name: partner_name,
      receiver_name: self_name,
      date_text,
      gave_items,
      received_items,
      gave_total,
      received_total,
      gave_top,
      received_top,
    };
  }

  function nte_quick_proof_load_image(src) {
    if (!src) return Promise.resolve(null);
    return new Promise((resolve) => {
      let img = new Image();
      let timer = setTimeout(() => resolve(null), 9000);
      img.onload = () => {
        clearTimeout(timer);
        resolve(img);
      };
      img.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
      img.src = src;
    });
  }

  function nte_quick_proof_blob_url(blob) {
    return new Promise((resolve, reject) => {
      let reader = new FileReader();
      reader.onload = () => resolve(reader.result || "");
      reader.onerror = () =>
        reject(reader.error || new Error("Could not read proof asset."));
      reader.readAsDataURL(blob);
    });
  }

  async function nte_quick_proof_asset_url(src) {
    src = String(src || "").trim();
    if (!src || src.startsWith("data:")) return src;
    if (nte_quick_proof_asset_cache[src])
      return nte_quick_proof_asset_cache[src];
    try {
      if (src.startsWith("blob:")) {
        let resp = await fetch(src);
        if (resp.ok)
          return (nte_quick_proof_asset_cache[src] =
            await nte_quick_proof_blob_url(await resp.blob()));
      }
    } catch {}
    try {
      let result = await nte_quick_proof_message(
        { type: "quickProofFetchImage", url: src },
        7000,
      );
      if (result?.ok && result.dataUrl)
        return (nte_quick_proof_asset_cache[src] = result.dataUrl);
    } catch {}
    return src;
  }

  function nte_quick_proof_canvas_blob(canvas) {
    return new Promise((resolve, reject) => {
      let timer = setTimeout(
        () => reject(new Error("Proof screenshot export timed out.")),
        9000,
      );
      try {
        canvas.toBlob((blob) => {
          clearTimeout(timer);
          blob
            ? resolve(blob)
            : reject(new Error("Could not create proof screenshot."));
        }, "image/png");
      } catch (err) {
        clearTimeout(timer);
        reject(
          new Error(
            `Could not create proof screenshot: ${err?.message || err || "canvas export failed"}`,
          ),
        );
      }
    });
  }

  function nte_quick_proof_round(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function nte_quick_proof_draw_mark(ctx, icon, x, y, size) {
    if (!icon) return;
    if (typeof icon !== "string") {
      ctx.drawImage(icon, x, y, size, size);
      return;
    }
    if (icon !== "logo") return;
    ctx.save();
    nte_quick_proof_round(ctx, x, y, size, size, size * 0.2);
    ctx.fillStyle = "#eef2ff";
    ctx.fill();
    ctx.strokeStyle = "rgba(59,130,246,.45)";
    ctx.lineWidth = Math.max(1, size * 0.08);
    ctx.stroke();
    ctx.fillStyle = "#315db8";
    ctx.font = `900 ${Math.round(size * 0.58)}px Inter, Segoe UI, Arial, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("N", x + size / 2, y + size / 2 + size * 0.03);
    ctx.restore();
  }

  async function nte_quick_proof_add_watermark(canvas, no_logo = false) {
    let ctx = canvas.getContext("2d");
    if (!ctx) return canvas;
    let scale = Math.max(1, Math.min(2, canvas.width / 850));
    let pad = Math.round(12 * scale);
    let size = Math.round(20 * scale);
    let gap = Math.round(7 * scale);
    let title = "nevos trading extension";
    let site = "nevos-extension.com";
    let title_size = Math.round(12 * scale);
    let site_size = Math.round(10 * scale);
    let line_gap = Math.round(3 * scale);

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.font = `900 ${title_size}px Inter, Segoe UI, Arial, sans-serif`;
    let title_w = Math.ceil(ctx.measureText(title).width);
    ctx.font = `600 ${site_size}px Inter, Segoe UI, Arial, sans-serif`;
    let site_w = Math.ceil(ctx.measureText(site).width);
    let text_w = Math.max(title_w, site_w);
    let text_h = title_size + line_gap + site_size;
    let block_h = Math.max(no_logo ? text_h : size, text_h);
    let block_w = (no_logo ? 0 : size + gap) + text_w;
    let x = Math.max(pad, canvas.width - block_w - pad);
    let y = Math.max(pad, canvas.height - block_h - pad);
    let text_x = x + (no_logo ? 0 : size + gap);
    let title_y = y + (block_h - text_h) / 2 + title_size / 2;
    let site_y = title_y + title_size / 2 + line_gap + site_size / 2;

    let logo = null;
    if (!no_logo) {
      if (nte_quick_proof_logo_cache === null)
        nte_quick_proof_logo_cache =
          (await nte_quick_proof_safe_image(
            c.getURL("assets/icons/logo32.png"),
          )) || false;
      logo = nte_quick_proof_logo_cache || null;
    }

    ctx.shadowColor = "rgba(0, 0, 0, .65)";
    ctx.shadowBlur = Math.round(3 * scale);
    ctx.shadowOffsetY = Math.round(1 * scale);
    if (!no_logo) {
      let logo_y = y + (block_h - size) / 2;
      nte_quick_proof_draw_mark(ctx, logo || "logo", x, logo_y, size);
    }

    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = `900 ${title_size}px Inter, Segoe UI, Arial, sans-serif`;
    ctx.fillStyle = "rgba(255, 255, 255, .95)";
    ctx.fillText(title, text_x, title_y);
    ctx.font = `600 ${site_size}px Inter, Segoe UI, Arial, sans-serif`;
    ctx.fillStyle = "rgba(255, 255, 255, .72)";
    ctx.fillText(site, text_x, site_y);
    ctx.restore();
    return canvas;
  }

  function nte_quick_proof_after_paint() {
    return new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  }

  function nte_quick_proof_target() {
    let panels = Array.from(document.querySelectorAll(".trades-list-detail"));
    return panels.find((panel) => {
      let rect = panel.getBoundingClientRect();
      return (
        rect.width > 80 &&
        rect.height > 80 &&
        getComputedStyle(panel).display !== "none" &&
        !panel.classList.contains("ng-hide")
      );
    });
  }

  function nte_quick_proof_hide_capture_ui() {
    document.querySelectorAll(".nte-proof-toast").forEach((toast) => {
      toast.__nte_proof_cleanup?.();
      toast.remove();
    });
    let nodes = Array.from(
      document.querySelectorAll(".nte-proof-btn, .nte-proof-toast"),
    );
    let old = nodes.map((node) => [node, node.style.visibility]);
    for (let node of nodes) node.style.visibility = "hidden";
    return () => {
      for (let [node, value] of old)
        if (node?.isConnected) node.style.visibility = value;
    };
  }

  async function nte_quick_proof_capture_view() {
    let result = await nte_quick_proof_message(
      { type: "quickProofCaptureTab" },
      10000,
    );
    if (!result?.ok || !result.dataUrl)
      throw new Error(
        result?.error || "Could not capture the trade screenshot.",
      );
    let img = await nte_quick_proof_load_image(result.dataUrl);
    if (!img) throw new Error("Could not load the trade screenshot.");
    return img;
  }

  // proof capture: idle -> capturing -> idle (done | failed | cancelled when its timeout fires); one scroll loop at a time
  let nte_quick_proof_capture_run = 0,
    nte_quick_proof_capture_busy = false;
  async function nte_quick_proof_trade_screenshot_blob() {
    let probe = await nte_quick_proof_message(
      { type: "quickProofCaptureTab" },
      10000,
    );
    if (!probe?.ok || !probe.dataUrl)
      throw new Error(
        probe?.error || "Could not capture the trade screenshot.",
      );
    let target = nte_quick_proof_target();
    if (!target) throw new Error("Could not find the selected trade.");
    // A timed-out capture can still be finishing its current step; two loops
    // would fight over the scroll and leave the proof UI hidden.
    if (nte_quick_proof_capture_busy)
      throw new Error("The last proof capture is still finishing.");
    let run = ++nte_quick_proof_capture_run;
    let restore_ui = nte_quick_proof_hide_capture_ui();
    let old_x = window.scrollX,
      old_y = window.scrollY,
      last_y = old_y,
      old_behavior = document.documentElement.style.scrollBehavior;
    document.documentElement.style.scrollBehavior = "auto";
    try {
      nte_quick_proof_capture_busy = true;
      let rect = target.getBoundingClientRect(),
        doc_left = rect.left + window.scrollX,
        doc_top = rect.top + window.scrollY,
        width = Math.ceil(rect.width),
        height = Math.ceil(rect.height),
        max_scroll = Math.max(
          0,
          document.documentElement.scrollHeight - window.innerHeight,
        ),
        top_pad = 84,
        bottom_pad = 24,
        y = doc_top,
        canvas,
        ctx,
        scale_x = 1,
        scale_y = 1,
        output_width = width,
        output_height = height,
        out_y = 0;
      if (width < 40 || height < 40)
        throw new Error("The selected trade is too small to capture.");
      await nte_quick_proof_after_paint();
      while (y < doc_top + height - 1) {
        if (run !== nte_quick_proof_capture_run)
          throw new Error("Proof screenshot cancelled.");
        let next_scroll_y = Math.max(
          0,
          Math.min(max_scroll, Math.floor(y - top_pad)),
        );
        if (
          Math.abs(window.scrollY - next_scroll_y) > 1 ||
          Math.abs(window.scrollX - old_x) > 1
        ) {
          window.scrollTo(old_x, next_scroll_y);
          last_y = window.scrollY;
          await nte_quick_proof_after_paint();
        }
        let img = await nte_quick_proof_capture_view();
        scale_x = img.naturalWidth / window.innerWidth || 1;
        scale_y = img.naturalHeight / window.innerHeight || 1;
        let source_x = Math.max(0, doc_left - window.scrollX),
          source_y = Math.max(0, y - window.scrollY),
          css_w = Math.min(width, window.innerWidth - source_x),
          css_h = Math.min(
            doc_top + height - y,
            window.innerHeight - source_y - bottom_pad,
          );
        if (css_w < 20 || css_h < 20)
          throw new Error("Could not line up the trade screenshot.");
        if (!canvas) {
          output_width = Math.round(css_w * scale_x);
          output_height = Math.round(height * scale_y);
          canvas = document.createElement("canvas");
          canvas.width = output_width;
          canvas.height = output_height;
          ctx = canvas.getContext("2d");
        }
        let draw_h = Math.min(
          Math.round(css_h * scale_y),
          output_height - out_y,
        );
        ctx.drawImage(
          img,
          Math.round(source_x * scale_x),
          Math.round(source_y * scale_y),
          Math.round(css_w * scale_x),
          draw_h,
          0,
          out_y,
          output_width,
          draw_h,
        );
        y += draw_h / scale_y;
        out_y += draw_h;
      }
      // Watermark removed — keep canvas as captured.
      return await nte_quick_proof_canvas_blob(canvas);
    } finally {
      nte_quick_proof_capture_busy = false;
      restore_ui();
      document.documentElement.style.scrollBehavior = old_behavior;
      // A cancelled capture still restores the scroll, unless the user
      // scrolled since its last step (then a late jump would yank the page).
      if (
        run === nte_quick_proof_capture_run ||
        Math.abs(window.scrollY - last_y) <= 1
      )
        window.scrollTo(old_x, old_y);
    }
  }

  async function nte_quick_proof_safe_image(src) {
    let url = await nte_quick_proof_asset_url(src);
    if (!/^data:image\/(?:png|jpe?g|webp|gif);/i.test(String(url || "")))
      return null;
    try {
      let image = null;
      if (typeof createImageBitmap === "function") {
        try {
          let blob = await (await fetch(url)).blob();
          image = await createImageBitmap(blob);
        } catch {}
      }
      if (!image) image = await nte_quick_proof_load_image(url);
      if (!image) return null;
      let test = document.createElement("canvas"),
        ctx = test.getContext("2d"),
        width = image.naturalWidth || image.width || 1,
        height = image.naturalHeight || image.height || 1;
      test.width = 2;
      test.height = 2;
      ctx.drawImage(image, 0, 0, width, height, 0, 0, 2, 2);
      test.toDataURL("image/png");
      return image;
    } catch {
      return null;
    }
  }

  async function nte_quick_proof_copy_image(blob) {
    if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": blob }),
      ]);
      return;
    }
    let data_url = await nte_quick_proof_blob_url(blob),
      wrap = document.createElement("div"),
      img = document.createElement("img"),
      range = document.createRange(),
      sel = getSelection();
    wrap.contentEditable = "true";
    wrap.style.cssText =
      "position:fixed;left:-99999px;top:0;width:1px;height:1px;overflow:hidden;";
    img.src = data_url;
    img.alt = "";
    wrap.appendChild(img);
    document.body.appendChild(wrap);
    try {
      await nte_quick_proof_load_image(data_url);
      range.selectNode(img);
      sel?.removeAllRanges();
      sel?.addRange(range);
      if (!document.execCommand("copy"))
        throw new Error("Clipboard image copy is not supported here.");
    } finally {
      sel?.removeAllRanges();
      wrap.remove();
    }
  }

  async function run_nte_quick_proof(btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    let old_text = btn.textContent;
    btn.classList.add("is-copying");
    btn.textContent = "Preparing...";
    try {
      let data = await nte_quick_proof_timeout(
        nte_quick_proof_data(),
        15000,
        "Proof data timed out.",
      );
      btn.textContent = "Capturing...";
      let blob;
      try {
        blob = await nte_quick_proof_timeout(
          nte_quick_proof_trade_screenshot_blob(),
          30000,
          "Proof screenshot timed out.",
        );
      } catch (err) {
        // Cancel a capture that outlived its timeout (checked each step).
        nte_quick_proof_capture_run++;
        console.debug("NTE quick proof screenshot skipped", err);
        blob = null;
      }
      if (!blob) {
        nte_quick_proof_text_toast(data.proof_text);
        return;
      }
      await nte_quick_proof_preview_toast(data.proof_text, blob);
    } finally {
      btn.disabled = false;
      btn.classList.remove("is-copying");
      btn.textContent = old_text || "Proof";
    }
  }
  var B = s("98F8t"),
    A = s("fgypU"),
    c = s("eFyFE");
  let row_trade_cache = {},
    row_trade_cache_order = [],
    row_trade_pending = {},
    row_trade_raw_cache =
      window.__nte_trade_row_raw_cache &&
      "object" == typeof window.__nte_trade_row_raw_cache
        ? window.__nte_trade_row_raw_cache
        : ((window.__nte_trade_row_raw_cache = {}),
          window.__nte_trade_row_raw_cache),
    row_script_promise,
    row_fetch_q = [],
    row_fetch_fast_q = [],
    // row fetch slots: taken on dequeue -> released once per task (finally, or a 60 s watchdog); soft mode bumps the generation, never the count
    row_active_requests = 0,
    // slow (prewarm) tasks among them: capped at 2 so visible rows always get a slot
    row_active_slow = 0,
    row_next_request_at = 0,
    row_fetch_generation = 0,
    roblox_owned_detail_until = {},
    page_detail_inflight = {};
  const row_trade_cache_max_entries = 120;

  function mark_roblox_owned_detail(trade_id, ms = 1200) {
    let key = String(trade_id || "").trim();
    if (!key) return;
    roblox_owned_detail_until[key] = Date.now() + ms;
  }

  // Roblox's own request may fail without a result event; stale keys expire.
  const PAGE_DETAIL_INFLIGHT_MAX_AGE_MS = 5000;
  function is_page_detail_inflight(trade_id) {
    let started = page_detail_inflight[trade_id];
    if (!started) return false;
    if (Date.now() - started < PAGE_DETAIL_INFLIGHT_MAX_AGE_MS) return true;
    delete page_detail_inflight[trade_id];
    return false;
  }

  function is_roblox_owned_detail(trade_id) {
    let key = String(trade_id || "").trim();
    if (!key) return false;
    let until = roblox_owned_detail_until[key] || 0;
    if (until < Date.now()) {
      delete roblox_owned_detail_until[key];
      return false;
    }
    return true;
  }

  function get_selected_list_trade_id() {
    let row = document.querySelector(".trade-row-list .trade-row.selected");
    return row ? String(get_selected_trade_id_sync(row) || "").trim() : "";
  }

  function wait_for_trade_detail_cache(trade_id, timeout_ms = 900) {
    let key = String(trade_id || "").trim();
    if (!key) return Promise.resolve(null);
    let cached = get_trade_row_cached_trade(key) || get_trade_row_raw_cache_entry(key);
    if (cached) return Promise.resolve(cached);
    return new Promise((resolve) => {
      let started = Date.now();
      let timer = setInterval(() => {
        let hit =
          get_trade_row_cached_trade(key) || get_trade_row_raw_cache_entry(key);
        if (hit || Date.now() - started >= timeout_ms) {
          clearInterval(timer);
          resolve(hit || null);
        }
      }, 40);
    });
  }

  try {
    document.addEventListener("nru_trade_detail_network_result", (event) => {
      let detail = event?.detail;
      if ("string" == typeof detail) {
        try {
          detail = JSON.parse(detail);
        } catch {
          detail = null;
        }
      }
      let trade_id = String(detail?.trade_id || "").trim();
      let trade = detail?.trade;
      if (!trade_id || !trade || "object" != typeof trade) return;
      set_trade_row_cached_trade(trade_id, trade);
      delete page_detail_inflight[trade_id];
      // Roblox often loads the selected trade before our queue finishes —
      // mount that row's value summary immediately from the page response.
      schedule_value_summary_for_trade_id(trade_id);
    });
    document.addEventListener("nru_trade_detail_network_start", (event) => {
      let detail = event?.detail;
      if ("string" == typeof detail) {
        try {
          detail = JSON.parse(detail);
        } catch {
          detail = null;
        }
      }
      let trade_id = String(detail?.trade_id || "").trim();
      if (trade_id) page_detail_inflight[trade_id] = Date.now();
    });
  } catch {}

  let value_summary_trade_timers = new Map();
  let value_summary_from_detail_timer = 0;
  function schedule_value_summary_for_trade_id(trade_id, delay = 40) {
    let id = String(trade_id || "").trim();
    if (!id) return;
    // During category remount, never kick a full L() pass — that + lock
    // reattach is what hard-froze Inbound after Completed.
    if (trade_row_mut_observer_paused()) return;
    let prev = value_summary_trade_timers.get(id);
    if (prev) clearTimeout(prev);
    value_summary_trade_timers.set(
      id,
      setTimeout(() => {
        value_summary_trade_timers.delete(id);
        if (document.hidden || trade_row_mut_observer_paused()) return;
        let row = document.querySelector(
          `.trade-row-list .trade-row[nruTradeId="${id}"], .trade-row-list .trade-row[data-nte-trade-id="${id}"]`,
        );
        if (row?.isConnected && try_mount_trade_row_value_box_from_cache(row))
          return;
        // Debounce a single list refresh instead of one L() per detail.
        clearTimeout(value_summary_from_detail_timer);
        value_summary_from_detail_timer = setTimeout(() => {
          value_summary_from_detail_timer = 0;
          if (document.hidden || trade_row_mut_observer_paused()) return;
          if (count_visible_rows_missing_value_summaries() > 0) L();
        }, 350);
      }, Math.max(0, delay)),
    );
  }

  function try_mount_trade_row_value_box_from_cache(row) {
    if (!(row instanceof HTMLElement) || !row.isConnected) return false;
    if (row.querySelector(".tradeListValuesBox")) return true;
    let trade_id =
      row.getAttribute("nruTradeId") ||
      row.getAttribute("data-nte-trade-id") ||
      "";
    if (!trade_id) return false;
    let l = row_trade_cache[trade_id];
    if (!l?.offers?.[0] || !l?.offers?.[1]) return false;
    // Reuse the same paint path as L by queuing a narrow refresh.
    schedule_missing_value_summaries_retry(50);
    return false;
  }

  function trim_row_trade_cache() {
    while (row_trade_cache_order.length > row_trade_cache_max_entries) {
      let id = row_trade_cache_order.shift();
      delete row_trade_cache[id];
      delete row_trade_raw_cache[id];
    }
  }

  function touch_row_trade_cache_order(id) {
    let idx = row_trade_cache_order.indexOf(id);
    if (idx >= 0) row_trade_cache_order.splice(idx, 1);
    row_trade_cache_order.push(id);
  }

  let TRADE_LIST_FILTER_OPTIONS = [
      { value: "all", label: "All trades" },
      { value: "overpay", label: "Overpay" },
      { value: "equal", label: "Equal" },
      { value: "underpay", label: "Underpay" },
      { value: "upgrade", label: "Upgrade" },
      { value: "downgrade", label: "Downgrade" },
      { value: "robux", label: "Robux" },
      { value: "rejected", label: "Rejected", inactive_only: true },
      { value: "item_search", label: "Item search" },
    ],
    trade_filter_state = { value: "all" },
    trade_filter_bound = !1,
    trade_focus_selected_only = !1,
    trade_focus_selected_observer = null,
    trade_focus_selected_observer_root = null,
    trade_search_q = "",
    TRADE_TAB_CHIP_OPTIONS = [
      { value: "inbound", label: "Inbound", chip: "Inbounds" },
      { value: "outbound", label: "Outbound", chip: "Outbounds" },
      { value: "completed", label: "Completed", chip: "Completed" },
      { value: "inactive", label: "Inactive", chip: "Closed" },
    ];
  function make_item_acronym(name) {
    if (!name) return "";
    return name
      .split(/[\s\-_:]+/)
      .filter(Boolean)
      .map((w) => w[0])
      .join("")
      .toUpperCase();
  }
  let _search_cache = { query: "", lq: "", qwords: null };
  function _prep_search_query(query) {
    if (_search_cache.query === query) return _search_cache;
    let lq = query.toLowerCase().trim();
    let qwords = lq.includes(" ") ? lq.split(/\s+/).filter(Boolean) : null;
    _search_cache = { query, lq, qwords };
    return _search_cache;
  }
  function does_item_name_match_search_fast(item_name, sc) {
    if (!item_name) return false;
    let lower_name = item_name.toLowerCase();
    if (lower_name.includes(sc.lq)) return true;
    let acronym = make_item_acronym(item_name).toLowerCase();
    if (acronym === sc.lq || acronym.startsWith(sc.lq)) return true;
    if (sc.qwords) {
      let words = lower_name.split(/[\s\-_:]+/);
      return sc.qwords.every((qw) => words.some((w) => w.startsWith(qw)));
    }
    return false;
  }
  // An unloaded row is hidden only while its detail is plausibly still loading; after
  // this long it counts as unknown (shown) so a failed fetch cannot hide it forever.
  const trade_row_load_grace_ms = 10000;
  const trade_row_unloaded_since = new WeakMap();
  let trade_row_load_grace_timer = 0;
  function is_trade_row_load_pending(row) {
    let id = row.getAttribute("nruTradeId") || "";
    let entry = trade_row_unloaded_since.get(row);
    if (!entry || entry.id !== id) {
      entry = { id, since: Date.now() };
      trade_row_unloaded_since.set(row, entry);
    }
    let left = trade_row_load_grace_ms - (Date.now() - entry.since);
    if (left > 0 && !trade_row_load_grace_timer)
      trade_row_load_grace_timer = setTimeout(() => {
        trade_row_load_grace_timer = 0;
        apply_trade_list_filter();
      }, left + 50);
    return left > 0;
  }
  // list re-scan budget per row: unready -> L() re-runs (free while its detail fetch is in flight, else 5 per row id, 5 more once its detail lands) -> stops asking
  // A dead row (404, failed or missing detail) used to re-run L() and
  // re-fetch its detail every ~0.5 s for as long as the list stayed open.
  const trade_row_rescan_tries = new WeakMap();
  function trade_row_rescan_wanted(row) {
    let id = row.getAttribute("nruTradeId") || "";
    if (id && row_trade_pending[id]) return true;
    let entry = trade_row_rescan_tries.get(row);
    if (!entry || entry.id !== id)
      trade_row_rescan_tries.set(row, (entry = { id, tries: 0, landed: false }));
    // A slow detail can land after the budget ran out; give its mount a fresh one.
    if (!entry.landed && row_trade_cache[id]?.offers?.[1])
      (entry.landed = true), (entry.tries = 0);
    return entry.tries++ < 5;
  }
  function does_trade_row_match_search(row, query) {
    if (!query || !query.trim()) return true;
    let names = row.dataset.nteTradeItemNames;
    if (names === undefined) return !is_trade_row_load_pending(row);
    let sc = _prep_search_query(query);
    if (!sc.lq) return true;
    let start = 0,
      len = names.length;
    while (start < len) {
      let end = names.indexOf("|", start);
      if (end === -1) end = len;
      let item_name = names.substring(start, end);
      if (item_name && does_item_name_match_search_fast(item_name, sc))
        return true;
      start = end + 1;
    }
    return false;
  }
  function U(e) {
    return new Promise((t) => setTimeout(t, e));
  }
  function V(e, t = 0) {
    if (!e || t > 3) return null;
    if ("string" == typeof e) return e.trim() || null;
    let r = [
      e?.name,
      e?.assetName,
      e?.displayName,
      e?.userAsset?.name,
      e?.userAsset?.assetName,
      e?.asset?.name,
      e?.item?.name,
      e?.collectibleItem?.name,
      e?.details?.name,
      e?.collectibleItemDetails?.name,
      e?.collectibleDetails?.name,
    ];
    for (let e of r) if ("string" == typeof e && e.trim()) return e.trim();
    if ("object" != typeof e) return null;
    for (let [r, n] of Object.entries(e)) {
      if ("string" == typeof n && /name$/i.test(r) && n.trim()) return n.trim();
      if (n && "object" == typeof n) {
        let e = V(n, t + 1);
        if (e) return e;
      }
    }
    return null;
  }
  function X(e) {
    let t =
      e?.userAssets ||
      e?.assets ||
      e?.userItems ||
      e?.items ||
      e?.userCollectibles ||
      e?.collectibles ||
      [];
    return Array.isArray(t) ? t : [];
  }
  function Z(e) {
    return (
      e.querySelector(".trade-row-details") ||
      e.querySelector(".trade-row-info") ||
      e.querySelector(".trade-row-summary") ||
      e
    );
  }
  function get_trade_row_item_id(e) {
    let t =
      e?.assetId ??
      e?.itemTarget?.targetId ??
      e?.targetId ??
      e?.itemId ??
      e?.asset?.id ??
      e?.item?.id ??
      e?.collectibleItemId ??
      e?.id;
    if (null == t) return void 0;
    let r = parseInt(t, 10);
    return isNaN(r) ? void 0 : r;
  }
  function get_trade_offer_user_id(offer) {
    return (
      Number(
        offer?.user?.id ||
          offer?.userId ||
          offer?.user?.userId ||
          offer?.playerId ||
          0,
      ) || 0
    );
  }

  function order_trade_offers_self_first(offers, self_user_id) {
    if (!Array.isArray(offers) || offers.length < 2) return offers || [];
    let self_id = Number(self_user_id) || 0;
    if (!self_id) return offers;
    let mine = offers.find((offer) => get_trade_offer_user_id(offer) === self_id);
    let theirs = offers.find((offer) => {
      let id = get_trade_offer_user_id(offer);
      return id && id !== self_id;
    });
    if (mine && theirs) return [mine, theirs];
    return offers;
  }

  function normalize_trade_row(e, self_user_id = 0) {
    if (!e) return null;
    let self_id =
      Number(self_user_id) || Number(get_authenticated_user_id?.() || 0) || 0;
    let raw_offers = null;
    if (Array.isArray(e.offers) && e.offers.length >= 2) raw_offers = e.offers;
    else if (e.participantAOffer || e.participantBOffer)
      raw_offers = [
        e.participantAOffer || {},
        e.participantBOffer || {},
      ];
    if (!raw_offers || raw_offers.length < 2) return null;
    // Roblox offer order flips with initiator (common after counters). Always
    // put the authenticated user's offer first = give, partner second = get.
    let ordered = order_trade_offers_self_first(raw_offers, self_id);
    return {
      offers: [
        {
          robux: ordered[0]?.robux || 0,
          items: X(ordered[0]),
          userId: get_trade_offer_user_id(ordered[0]) || undefined,
        },
        {
          robux: ordered[1]?.robux || 0,
          items: X(ordered[1]),
          userId: get_trade_offer_user_id(ordered[1]) || undefined,
        },
      ],
    };
  }
  function get_trade_row_raw_cache_entry(e) {
    let t = String(e || "");
    if (!t) return null;
    let r = row_trade_raw_cache?.[t];
    return r && "object" == typeof r ? r : null;
  }
  function set_trade_row_raw_cache_entry(e, t) {
    let r = String(e || "");
    if (!r || !t || "object" != typeof t) return null;
    return (row_trade_raw_cache[r] = t);
  }
  function set_trade_row_cached_trade(e, t) {
    let r = String(e || "");
    if (!r) return null;
    let n =
        t && "object" == typeof t ? set_trade_row_raw_cache_entry(r, t) : null,
      a = normalize_trade_row(n || t);
    if (a) {
      row_trade_cache[r] = a;
      touch_row_trade_cache_order(r);
      trim_row_trade_cache();
    }
    return a || null;
  }
  function process_row_fetch_q() {
    let completed_tab = get_current_trade_tab() === "completed";
    let max_parallel = completed_tab ? 1 : 4;
    if (row_active_requests >= max_parallel) return;
    // Slow tasks wait out the shared rate-limit pause inside fetch_trade_api; with all four
    // slots theirs, visible rows sat empty for the whole pause.
    let q = completed_tab
      ? row_fetch_q
      : row_fetch_fast_q.length
        ? row_fetch_fast_q
        : row_active_slow < 2
          ? row_fetch_q
          : [];
    if (0 === q.length) return;
    let next_item = null;
    if (completed_tab) {
      let visible_idx = -1;
      let visible_row_order = Number.POSITIVE_INFINITY;
      for (let i = 0; i < q.length; i++) {
        let row = q[i]?.row;
        if (!row?.isConnected) continue;
        let row_order = get_trade_row_index(row);
        if (row_order < 0) continue;
        if (!is_trade_row_visible_in_scroll_view(row)) continue;
        if (row_order < visible_row_order) {
          visible_row_order = row_order;
          visible_idx = i;
        }
      }
      next_item = visible_idx >= 0 ? q.splice(visible_idx, 1)[0] : q.shift();
    } else {
      next_item = q.shift();
    }
    if (!next_item) return;
    let { tradeId: e, resolve: t, row: queued_row = null } = next_item,
      r = Math.max(0, row_next_request_at - Date.now()),
      slow = !completed_tab && !next_item.fast;
    row_active_requests++;
    slow && row_active_slow++;
    let pace_ms = completed_tab ? 100 : 50;
    if (completed_tab) {
      let is_visible = is_trade_row_visible_in_scroll_view(queued_row);
      pace_ms = is_visible ? 80 : 1500;
    }
    row_next_request_at = Date.now() + r + pace_ms;
    let fetch_gen = row_fetch_generation;
    setTimeout(async () => {
      // Always free the slot and continue the queue exactly once, even on throw.
      let released = !1,
        watchdog = 0;
      let release = () => {
        if (released) return;
        released = !0;
        clearTimeout(watchdog);
        row_active_requests--;
        slow && row_active_slow--;
        process_row_fetch_q();
      };
      // await t.json() has no time limit; a stalled body must not hold the slot.
      watchdog = setTimeout(release, 60000);
      try {
        if (fetch_gen !== row_fetch_generation) {
          release();
          t(null);
          return;
        }
        // Let Roblox own the auto-selected detail load on tab/select races.
        if (is_roblox_owned_detail(e) || is_page_detail_inflight(e)) {
          let waited = await wait_for_trade_detail_cache(e, 450);
          if (fetch_gen !== row_fetch_generation) {
            release();
            t(waited || null);
            return;
          }
          if (waited) {
            release();
            t(waited);
            return;
          }
        }
        let r = null;
        try {
          let fetch_detail = async (url) => {
            // Visible list values use the urgent path so a stale rate-limit
            // resume timer cannot block first-paint summaries.
            let use_urgent = !completed_tab && !!next_item?.fast;
            return use_urgent
              ? await fetch_trade_api_with_timeout(url, {
                  credentials: "include",
                })
              : await fetch_trade_api(url, { credentials: "include" });
          };
          let t = await fetch_detail(`https://trades.roblox.com/v2/trades/${e}`);
          200 === t.status
            ? ((r = await t.json()), (r.__nte_fetched_at = Date.now()))
            : 429 === t.status
              ? (row_next_request_at = Math.max(
                  row_next_request_at,
                  Date.now() + 10000,
                ))
              : 404 !== t.status &&
                ((t = await fetch_detail(
                  `https://trades.roblox.com/v1/trades/${e}`,
                )),
                200 === t.status && (r = await t.json()));
          // Page-context fallback when the content-script fetch is blocked.
          // Skip during remount pause / when already busy — prevents freeze.
          if (
            !r &&
            !completed_tab &&
            !trade_row_mut_observer_paused() &&
            trade_detail_page_inflight < TRADE_DETAIL_PAGE_MAX_PARALLEL
          ) {
            r = await request_trade_detail_via_page(e, 1800);
          }
        } catch {}
        if (r) {
          if (fetch_gen !== row_fetch_generation) {
            release();
            t(null);
          return;
          }
          let _tab =
            new URLSearchParams(window.location.search).get("tab") || "inbound";
          let _type =
            {
              inbound: "inbound",
              outbound: "outbound",
              completed: "completed",
              inactive: "inactive",
            }[_tab.toLowerCase()] || "inbound";
          if (!r.status)
            r.status =
              {
                inbound: "Open",
                outbound: "Open",
                completed: "Completed",
                inactive: "Inactive",
              }[_type] || "Open";
          if (!r.tradeType) r.tradeType = _type;
          nte_send_message(
            { type: "cacheTrade", tradeId: e, trade: r },
            function () {},
          );
        }
        let n = set_trade_row_cached_trade(e, r);
        t(n);
        release();
      } catch (err) {
        console.debug("NTE trade detail queue task failed", err);
        t(null);
      } finally {
        release();
      }
    }, r);
  }
  function is_trade_row_visible_in_scroll_view(row) {
    if (!row?.isConnected) return false;
    let scroll = get_trade_list_scroll_element();
    if (!scroll) return true;
    let list = document.querySelector(".trade-row-list");
    let list_offset = 0;
    if (list) {
      let el = list;
      while (el && el !== scroll) {
        list_offset += el.offsetTop;
        el = el.offsetParent;
      }
    }
    let row_top = list_offset + row.offsetTop;
    let row_bottom = row_top + row.offsetHeight;
    let view_top = scroll.scrollTop;
    let view_bottom = view_top + scroll.clientHeight;
    return row_bottom >= view_top && row_top <= view_bottom;
  }
  function queue_row_fetch(e, fast = !1, row = null) {
    return new Promise((t) => {
      if (get_current_trade_tab() === "completed") {
        row_fetch_q.push({ tradeId: e, resolve: t, row, fast: false });
      } else {
        (fast ? row_fetch_fast_q : row_fetch_q).push({
          tradeId: e,
          resolve: t,
          row,
          fast: !!fast,
        });
      }
      process_row_fetch_q();
    });
  }

  let trade_detail_page_request_seq = 0;
  let trade_detail_page_inflight = 0;
  const TRADE_DETAIL_PAGE_MAX_PARALLEL = 2;
  function request_trade_detail_via_page(trade_id, timeout_ms = 2500) {
    let id = String(trade_id || "").trim();
    if (!id) return Promise.resolve(null);
    // Never stampede page fetches during category remount — that froze Inbound.
    if (trade_row_mut_observer_paused()) return Promise.resolve(null);
    if (trade_detail_page_inflight >= TRADE_DETAIL_PAGE_MAX_PARALLEL)
      return Promise.resolve(null);
    trade_detail_page_inflight++;
    return new Promise((resolve) => {
      let request_id = `nte-detail-${Date.now()}-${++trade_detail_page_request_seq}`;
      let done = false;
      let finish = (trade) => {
        if (done) return;
        done = true;
        trade_detail_page_inflight = Math.max(0, trade_detail_page_inflight - 1);
        clearTimeout(timer);
        document.removeEventListener(
          "nru_trade_detail_fetch_response",
          on_response,
        );
        resolve(trade && "object" == typeof trade ? trade : null);
      };
      let on_response = (event) => {
        let detail = event?.detail;
        if ("string" == typeof detail) {
          try {
            detail = JSON.parse(detail);
          } catch {
            detail = null;
          }
        }
        if (detail?.request_id !== request_id) return;
        finish(detail.trade || null);
      };
      let timer = setTimeout(() => finish(null), Math.max(500, timeout_ms));
      document.addEventListener("nru_trade_detail_fetch_response", on_response);
      try {
        document.dispatchEvent(
          new CustomEvent("nru_trade_detail_fetch_request", {
            detail: JSON.stringify({ request_id, trade_id: id }),
          }),
        );
      } catch {
        finish(null);
      }
    });
  }
  async function Y() {
    if (row_script_promise) return row_script_promise;
    let e = document.getElementById("nruAddTradeIdToRowScript");
    return e
      ? (row_script_promise = Promise.resolve())
      : (row_script_promise = new Promise((e) => {
          let t = document.createElement("script");
          (t.id = "nruAddTradeIdToRowScript"),
            (t.src = c.getURL("scripts/add_trade_id_to_row.js")),
            (t.onload = () => e()),
            // A failed load never fires onload: without this, H() and the
            // L() pass awaiting it hung and L_running stayed true for good.
            (t.onerror = () => {
              t.remove();
              row_script_promise = null;
              e();
            }),
            (document.head || document.documentElement).appendChild(t);
        }));
  }
  async function H(e, t) {
    let r = `${Date.now()}-${t}-${Math.random().toString(36).slice(2, 8)}`;
    return (
      e.setAttribute("data-nru-row-token", r),
      await Y(),
      document.dispatchEvent(
        new CustomEvent("nru_add_trade_id_to_row", {
          detail: JSON.stringify({ index: t, token: r }),
        }),
      ),
      r
    );
  }
  async function J(e, t = 20) {
    let waits = t;
    try {
      // New UI is slower to stamp IDs on first paint — 3*100ms was too short
      // and left inbound rows without value summaries until a tab switch.
      if (c.is_roblox_new_ui?.()) waits = Math.min(Math.max(waits, 10), 12);
    } catch {}
    for (let r = 0; r < waits; r++) {
      if (!e?.isConnected) return null;
      let t = e.getAttribute("nruTradeId");
      if (t) return t;
      await U(100);
    }
    return null;
  }
  async function fetch_priced_cached_trade(trade_id) {
    return nte_quick_proof_message(
      { type: "getCachedTrade", tradeId: trade_id },
      2500,
    ).catch(() => null);
  }
  async function K(e, t, fast = !1, row = null) {
    if (!(e = String(e || ""))) return null;
    // Prefer re-normalizing from raw so offer sides stay self/partner-correct
    // even if an older cache entry was stored with Roblox's raw offer order.
    let raw = get_trade_row_raw_cache_entry(e);
    if (raw) return set_trade_row_cached_trade(e, raw);
    if (row_trade_cache[e]) return row_trade_cache[e];
    if (t?.[e] || t?.[Number(e)]) {
      let priced = await fetch_priced_cached_trade(e);
      if (priced) return set_trade_row_cached_trade(e, priced);
      let r = t?.[e] || t?.[Number(e)];
      if (r) return set_trade_row_cached_trade(e, r);
    }
    if (row_trade_pending[e]) {
      // A visible row wants a trade a prewarm queued as slow: move it to the fast queue.
      let i = fast ? row_fetch_q.findIndex((item) => item.tradeId === e) : -1;
      if (i >= 0 && get_current_trade_tab() !== "completed") {
        let item = row_fetch_q.splice(i, 1)[0];
        item.fast = true;
        row_fetch_fast_q.push(item);
        process_row_fetch_q();
      }
      return row_trade_pending[e];
    }
    return (row_trade_pending[e] = queue_row_fetch(e, fast, row)
      .then((t) => {
        return t || row_trade_cache[e] || null;
      })
      .finally(() => {
        delete row_trade_pending[e];
      }));
  }
  function get_trade_list_filter_option(e) {
    return (
      TRADE_LIST_FILTER_OPTIONS.find((t) => t.value === e) ||
      TRADE_LIST_FILTER_OPTIONS[0]
    );
  }
  function get_trade_list_filter_anchor() {
    let list = document.querySelector(".trade-row-list");
    if (!list) return null;
    return (
      list.querySelector(".trade-filter-chips") ||
      list.querySelector(".trades-header") ||
      [...list.querySelectorAll(".trade-quality")].find(
        (el) => el.id !== "nteTradeListFilter",
      ) ||
      list.firstElementChild ||
      list
    );
  }
  function get_active_trade_tab_link() {
    let tab = get_current_trade_tab();
    let chip = find_trade_tab_chip(tab);
    if (chip) return chip;
    let id_map = {
      inbound: "tab-Inbound",
      outbound: "tab-Outbound",
      completed: "tab-Completed",
      inactive: "tab-Inactive",
    };
    let by_id = document.querySelector(`#${id_map[tab]} a`);
    if (by_id) return by_id;
    let label = {
      inbound: "Inbound",
      outbound: "Outbound",
      completed: "Completed",
      inactive: "Inactive",
    }[tab];
    if (!label) return null;
    for (let link of document.querySelectorAll(
      ".trades-header .trade-list-dropdown .dropdown-menu a",
    )) {
      if ((link.textContent || "").trim() === label) return link;
    }
    return null;
  }
  function place_trade_focus_bar(focus_bar) {
    if (!focus_bar) return;
    let scroll_container = document.getElementById(
      "trade-row-scroll-container",
    );
    let scroll = get_trade_list_scroll_element();
    let filter = document.getElementById("nteTradeListFilter");
    let rows = [
      ...document.querySelectorAll(".trade-row-list .trade-row"),
    ].filter((row) => {
      if (!(row instanceof HTMLElement)) return false;
      if (row.style.display === "none") return false;
      return getComputedStyle(row).display !== "none";
    });
    let last_row = rows[rows.length - 1] || null;

    focus_bar.style.width = "100%";
    focus_bar.style.marginTop = "6px";
    focus_bar.style.marginBottom = "0";

    // Few trades (empty space under last row in the list viewport):
    // sit directly under the last row. Many trades / list fills the
    // viewport: keep the fixed spot under the scroll container.
    let use_inline = false;
    if (last_row && scroll) {
      let scroll_rect = scroll.getBoundingClientRect();
      let last_rect = last_row.getBoundingClientRect();
      let room_below = scroll_rect.bottom - last_rect.bottom;
      use_inline = room_below > 56;
    } else if (last_row) {
      use_inline = rows.length <= 8;
    }

    if (use_inline && last_row?.parentElement) {
      focus_bar.style.marginBottom = "8px";
      if (focus_bar.previousElementSibling !== last_row)
        last_row.insertAdjacentElement("afterend", focus_bar);
      return;
    }

    if (scroll_container?.parentElement) {
      if (focus_bar.previousElementSibling !== scroll_container)
        scroll_container.insertAdjacentElement("afterend", focus_bar);
      return;
    }
    if (filter?.parentElement) {
      if (focus_bar.previousElementSibling !== filter)
        filter.insertAdjacentElement("afterend", focus_bar);
    }
  }
  async function refresh_trade_list_via_active_tab() {
    try {
      await run_custom_trade_bridge_action("reloadTradeList", {
        timeout_ms: 5000,
      });
      schedule_trade_ui_refresh?.(0, true);
      return true;
    } catch {}

    let link = get_active_trade_tab_link();
    if (link instanceof Element) {
      try {
        link.click();
        schedule_trade_ui_refresh?.(0, true);
        return true;
      } catch {}
    }
    return false;
  }
  function mount_trade_header_refresh_button() {
    ensure_trade_list_filter_menu_style();
    document
      .querySelector("#nteTradeFocusSelectedBar #nteTradeListRefreshBtn")
      ?.remove();
    let gear = document.querySelector(
      '.trades-header [aria-label="Trade Quality Filter"]',
    );
    let actions = gear?.closest(".trades-header-actions");
    if (!gear || !actions) return;
    let btn = document.getElementById("nteTradeHeaderRefreshBtn");
    if (btn) {
      if (btn.nextElementSibling !== gear)
        gear.insertAdjacentElement("beforebegin", btn);
      mount_trade_header_search_button(gear, btn);
      return;
    }
    btn = document.createElement("button");
    btn.type = "button";
    btn.id = "nteTradeHeaderRefreshBtn";
    btn.className = gear.className;
    btn.setAttribute("aria-label", "Refresh trades");
    btn.title = "Refresh trades";
    let layer = document.createElement("div");
    layer.setAttribute("aria-hidden", "true");
    layer.setAttribute("data-testid", "foundation-web-state-layer");
    layer.className =
      "absolute inset-[0] transition-colors group-hover/interactable:bg-[var(--color-state-hover)] group-active/interactable:bg-[var(--color-state-press)] group-disabled/interactable:bg-none";
    let icon = document.createElement("span");
    icon.className = "icon size-600 content-emphasis nte-refresh-icon";
    icon.setAttribute("aria-hidden", "true");
    btn.append(layer, icon);
    btn.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (btn.disabled) return;
      btn.disabled = true;
      btn.classList.add("is-busy");
      try {
        await refresh_trade_list_via_active_tab();
      } finally {
        setTimeout(() => {
          btn.disabled = false;
          btn.classList.remove("is-busy");
        }, 450);
      }
    });
    gear.insertAdjacentElement("beforebegin", btn);
    mount_trade_header_search_button(gear, btn);
  }
  // Search icon beside refresh: opens/closes the item search above the rows.
  function mount_trade_header_search_button(gear, refresh_btn) {
    let btn = document.getElementById("nteTradeHeaderSearchBtn");
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.id = "nteTradeHeaderSearchBtn";
      btn.className = gear.className;
      btn.setAttribute("aria-label", "Search trades by item");
      btn.title = "Search trades by item";
      let layer = document.createElement("div");
      layer.setAttribute("aria-hidden", "true");
      layer.className =
        "absolute inset-[0] transition-colors group-hover/interactable:bg-[var(--color-state-hover)] group-active/interactable:bg-[var(--color-state-press)] group-disabled/interactable:bg-none";
      let icon = document.createElement("span");
      icon.className =
        "icon icon-regular-magnifying-glass size-600 content-emphasis";
      icon.setAttribute("aria-hidden", "true");
      btn.append(layer, icon);
      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!document.getElementById("nteTradeListSearchInput"))
          return show_trade_list_search_input();
        hide_trade_list_search_input();
        trade_filter_state.value = "all";
        sync_trade_list_filter_ui_state();
        apply_trade_list_filter();
        L();
      });
    }
    if (btn.nextElementSibling !== refresh_btn)
      refresh_btn.insertAdjacentElement("beforebegin", btn);
  }
  function get_trade_list_scroll_element() {
    return (
      document.querySelector(
        "#trade-row-scroll-container .simplebar-content-wrapper",
      ) ||
      document.getElementById("trade-row-scroll-container") ||
      document.querySelector(".trade-row-list")
    );
  }
  function query_trade_list_rows() {
    let list = document.querySelector(".trade-row-list");
    if (list?.querySelector?.(".trade-row"))
      return list.querySelectorAll(".trade-row");
    let scroll = document.getElementById("trade-row-scroll-container");
    if (scroll?.querySelector?.(".trade-row"))
      return scroll.querySelectorAll(".trade-row");
    return document.querySelectorAll(".trades-container .trade-row");
  }
  function get_trade_list_viewport_context() {
    let scroll = get_trade_list_scroll_element();
    let list = document.querySelector(".trade-row-list");
    let listOffset = 0;
    if (scroll && list) {
      let el = list;
      while (el && el !== scroll) {
        listOffset += el.offsetTop;
        el = el.offsetParent;
      }
    }
    let scrollTop = scroll?.scrollTop || 0;
    let scrollBottom = scrollTop + (scroll?.clientHeight || 0);
    let viewCenter = scrollTop + (scroll?.clientHeight || 0) / 2;
    return { scroll, listOffset, scrollTop, scrollBottom, viewCenter };
  }
  function filter_trade_rows_in_viewport(rows, top_pad = 140, bottom_pad = 220) {
    let ctx = get_trade_list_viewport_context();
    if (!ctx.scroll) return rows.length ? rows.slice(0, 14) : rows;
    let min_top = ctx.scrollTop - top_pad;
    let max_bottom = ctx.scrollBottom + bottom_pad;
    let visible = rows.filter((row) => {
      if (row.classList?.contains("selected")) return !0;
      let row_top = ctx.listOffset + row.offsetTop;
      let row_bottom = row_top + row.offsetHeight;
      return row_bottom >= min_top && row_top <= max_bottom;
    });
    return visible.length ? visible : rows.slice(0, 14);
  }
  function merge_trade_rows_unique(...groups) {
    let seen = new Set();
    let out = [];
    for (let group of groups) {
      for (let row of group) {
        if (!row || seen.has(row)) continue;
        seen.add(row);
        out.push(row);
      }
    }
    return out;
  }
  const TRADE_FILTER_UNREADY_BATCH = 36;
  function get_trade_rows_for_processing() {
    let e = [...query_trade_list_rows()];
    if (!e.length) return e;
    let fv = trade_filter_state.value;
    if (fv === "item_search") {
      let need_names = e.filter((r) => !r.dataset.nteTradeItemNames);
      return need_names.length ? need_names : e.slice(0, 0);
    }
    if (fv === "rejected") return e.slice(0, 0);
    let viewport_rows = filter_trade_rows_in_viewport(e);
    if ("all" !== fv) {
      let unready = e.filter((row) => row.dataset.nteTradeReady !== "1");
      let unready_batch = [];
      if (unready.length) {
        let viewport_set = new Set(viewport_rows);
        for (let row of unready) {
          if (viewport_set.has(row)) continue;
          unready_batch.push(row);
          if (unready_batch.length >= TRADE_FILTER_UNREADY_BATCH) break;
        }
      }
      return merge_trade_rows_unique(viewport_rows, unready_batch);
    }
    return viewport_rows;
  }
  function sort_trade_rows_by_viewport_priority(rows) {
    let ctx = get_trade_list_viewport_context();
    if (!ctx.scroll) return rows;
    return [...rows].sort((a, b) => {
      let ca = ctx.listOffset + a.offsetTop + a.offsetHeight / 2;
      let cb = ctx.listOffset + b.offsetTop + b.offsetHeight / 2;
      return Math.abs(ca - ctx.viewCenter) - Math.abs(cb - ctx.viewCenter);
    });
  }
  let L_filter_backfill_timer = 0;
  function schedule_trade_list_filter_backfill() {
    if (
      "all" === trade_filter_state.value ||
      trade_search_q ||
      "rejected" === trade_filter_state.value
    )
      return;
    clearTimeout(L_filter_backfill_timer);
    L_filter_backfill_timer = setTimeout(() => {
      L_filter_backfill_timer = 0;
      for (let row of document.querySelectorAll(
        '.trade-row-list .trade-row:not([data-nte-trade-ready="1"]), #trade-row-scroll-container .trade-row:not([data-nte-trade-ready="1"])',
      ))
        if (trade_row_rescan_wanted(row)) return void L();
    }, 450);
  }
  function bind_trade_list_scroll_refresh() {
    let els = [
      document.querySelector(
        "#trade-row-scroll-container .simplebar-content-wrapper",
      ),
      document.getElementById("trade-row-scroll-container"),
      document.querySelector(".trade-row-list"),
    ].filter(Boolean);
    for (let e of els) {
      if ("1" === e.dataset.nteValueScrollBound) continue;
      e.dataset.nteValueScrollBound = "1";
      let t = 0;
      e.addEventListener(
        "scroll",
        () => {
          apply_trade_list_filter();
          clearTimeout(t);
          let row_count = query_trade_list_rows().length;
          let delay = row_count > 80 ? 260 : row_count > 40 ? 180 : 120;
          t = setTimeout(() => {
            L();
          }, delay);
        },
        { passive: !0 },
      );
    }
    if (!document.documentElement.dataset.nteTradeListCountScroll) {
      document.documentElement.dataset.nteTradeListCountScroll = "1";
      let t = 0;
      document.addEventListener(
        "scroll",
        (ev) => {
          let target = ev.target;
          if (!(target instanceof Element)) return;
          if (
            !target.closest?.(
              "#trade-row-scroll-container, .trade-row-list, .trades-container",
            )
          )
            return;
          apply_trade_list_filter();
          clearTimeout(t);
          t = setTimeout(() => L(), 180);
        },
        { capture: !0, passive: !0 },
      );
    }
  }
  function clear_trade_list_filter_ui() {
    document.getElementById("nteTradeListFilter")?.remove(),
      document.getElementById("nteTradeFocusSelectedBar")?.remove(),
      document.getElementById("nteTradeListFilterEmpty")?.remove();
    for (let e of document.querySelectorAll(
      ".trade-row-list .trade-row, #trade-row-scroll-container .trade-row",
    ))
      e.style.display = "";
    trade_focus_selected_only = !1;
    trade_search_q = "";
  }
  function close_trade_list_filter_menu() {
    let menu = document.getElementById("nteTradeListFilterMenu"),
      btn = document.getElementById("nteTradeListFilterButton"),
      dd = menu?.closest?.(".input-group-btn") || menu?.parentElement;
    if (menu) {
      menu.style.setProperty("display", "none", "important");
      menu.classList.remove("nte-filter-open");
    }
    dd?.classList.remove("open", "nte-filter-open");
    btn?.setAttribute("aria-expanded", "false");
  }
  function is_trade_list_filter_menu_open() {
    let btn = document.getElementById("nteTradeListFilterButton");
    return btn?.getAttribute("aria-expanded") === "true";
  }
  function open_trade_list_filter_menu() {
    let menu = document.getElementById("nteTradeListFilterMenu"),
      btn = document.getElementById("nteTradeListFilterButton"),
      dd = menu?.closest?.(".input-group-btn") || menu?.parentElement;
    if (!menu || !btn) return;
    menu.style.setProperty("display", "block", "important");
    menu.classList.add("nte-filter-open");
    dd?.classList.add("open", "nte-filter-open");
    btn.setAttribute("aria-expanded", "true");
  }
  function toggle_trade_list_filter_menu(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    event?.stopImmediatePropagation?.();
    if (is_trade_list_filter_menu_open()) close_trade_list_filter_menu();
    else open_trade_list_filter_menu();
  }
  function ensure_trade_list_filter_menu_style() {
    let style = document.getElementById("nteTradeListFilterStyle");
    if (!style) {
      style = document.createElement("style");
      style.id = "nteTradeListFilterStyle";
      (document.head || document.documentElement).appendChild(style);
    }
    if (style.dataset.nteVer === "21") return;
    style.dataset.nteVer = "21";
    style.textContent = `
      .trades-header a[href*="help.roblox.com"],
      .trades-header a[href*="articles/203313310"],
      .trade-row-list > a[href*="articles/203313310"],
      a.text-link.text-secondary[href*="help.roblox.com/hc/articles/203313310"],
      .trades-header [aria-label="How to trade"]{
        display:none!important
      }
      .trade-row-list > .trade-filter-chips{
        margin:0 0 8px!important
      }
      #nteTradeTabDropdown,
      #nteTradeQualityFilter{display:none!important}
      .trade-row-list #nteTradeListFilter,
      #nteTradeListFilter{
        display:flex!important;
        flex-direction:row!important;
        align-items:center!important;
        justify-content:flex-start!important;
        flex-wrap:wrap!important;
        width:100%!important;
        max-width:100%!important;
        height:auto!important;
        max-height:none!important;
        min-height:0!important;
        margin:0 0 10px!important;
        padding:0!important;
        gap:6px 8px!important;
        float:none!important;
        overflow:visible!important;
        box-sizing:border-box!important
      }
      #nteTradeListFilter .nte-trade-filter-right,
      #nteTradeListFilter .nte-trade-list-control-label,
      #nteTradeListFilterButton,
      #nteTradeListFilterMenu{
        display:none!important
      }
      #nteTradeListFilter .input-group-btn{
        display:none!important
      }
      #nteTradeSheetSort{
        margin-top:20px!important;
        padding-top:16px!important;
        border-top:1px solid rgba(128,128,128,.22)!important
      }
      #nteTradeSheetSort .nte-trade-sheet-sort-title{
        margin:0 0 10px!important
      }
      #nteTradeSheetSearch{
        margin-top:8px!important
      }
      #nteTradeListSearchInput{
        flex:1 1 100%!important;
        width:100%!important;
        position:relative!important
      }
      #nteTradeSheetSearchInput,
      #nteTradeListSearchInput input{
        width:100%!important;
        box-sizing:border-box!important
      }
      #nteTradeListFilter .nte-trade-filter-meta{
        display:flex!important;
        align-items:center!important;
        justify-content:space-between!important;
        gap:10px!important;
        flex:1 1 100%!important;
        width:100%!important;
        max-width:100%!important;
        margin:0!important;
        min-width:0!important;
        white-space:nowrap!important;
        overflow:visible!important
      }
      #nteTradeListFilterCount,
      #nteTradeDailyLimitCount{
        width:auto!important;
        max-width:none!important;
        margin:0!important;
        padding:0!important;
        text-align:left!important;
        white-space:nowrap!important;
        font-size:11px!important;
        line-height:1.2!important
      }
      #nteTradeListFilterCount,
      #nteTradeDailyLimitCountLabel{
        opacity:.78!important
      }
      #nteTradeDailyLimitCount{
        display:flex!important;
        align-items:center!important;
        margin-left:auto!important;
        position:relative!important;
        z-index:2!important;
        overflow:visible!important;
        opacity:1!important
      }
      #nteTradeDailyLimitCount:has(.nte-trade-limit-help:hover),
      #nteTradeDailyLimitCount:has(.nte-trade-limit-help.is-open){
        z-index:10050!important
      }
      #nteTradeFocusSelectedBar{
        display:flex!important;
        clear:both!important;
        margin-top:2px!important;
        gap:6px!important
      }
      #nteTradeFocusSelectedBtn{
        margin-top:0!important;
        margin-left:0!important;
        border-radius:8px!important
      }
      #nteTradeFocusSelectedBar #nteTradeListRefreshBtn{
        display:none!important
      }
      #nteTradeHeaderRefreshBtn .nte-refresh-icon{
        display:block;
        width:24px;
        height:24px;
        background-image:none!important;
        background-color:currentColor;
        -webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z'/%3E%3C/svg%3E") center/100% 100% no-repeat;
        mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z'/%3E%3C/svg%3E") center/100% 100% no-repeat
      }
      #nteTradeHeaderRefreshBtn.is-busy .nte-refresh-icon{
        animation:nte-refresh-spin .7s linear infinite
      }
      @keyframes nte-refresh-spin{to{transform:rotate(360deg)}}
    `;
  }
  function hide_trade_help_links() {
    for (let link of document.querySelectorAll(
      'a[href*="help.roblox.com"], a[href*="articles/203313310"]',
    )) {
      if (!/how do i trade/i.test(link.textContent || "") &&
          !/203313310/.test(link.getAttribute("href") || ""))
        continue;
      link.style.setProperty("display", "none", "important");
      link.setAttribute("aria-hidden", "true");
    }
    for (let btn of document.querySelectorAll(
      '.trades-header [aria-label="How to trade"]',
    )) {
      btn.style.setProperty("display", "none", "important");
      set_attr_if_changed(btn, "aria-hidden", "true");
    }
    mount_trade_header_refresh_button();
  }
  function trade_chip_label(btn) {
    return String(btn?.innerText || btn?.textContent || "").trim();
  }
  function tab_from_chip_label(label) {
    let t = String(label || "").trim().toLowerCase();
    if (t === "received" || t === "inbound" || t === "inbounds")
      return "inbound";
    if (t === "sent" || t === "outbound" || t === "outbounds")
      return "outbound";
    if (t === "completed") return "completed";
    if (t === "closed" || t === "inactive") return "inactive";
    return "";
  }
  function get_trade_filter_chip_buttons() {
    return [
      ...document.querySelectorAll(
        ".trade-filter-chips-scroll button, .trade-filter-chips button",
      ),
    ];
  }
  function find_trade_tab_chip(tab) {
    let opt = TRADE_TAB_CHIP_OPTIONS.find((o) => o.value === tab);
    let want = String(opt?.chip || tab || "").toLowerCase();
    return (
      get_trade_filter_chip_buttons().find((btn) => {
        let text = trade_chip_label(btn).toLowerCase();
        return text === want || tab_from_chip_label(text) === tab;
      }) || null
    );
  }
  function relabel_trade_tab_chips() {
    let map = {
      received: "Inbounds",
      inbound: "Inbounds",
      inbounds: "Inbounds",
      sent: "Outbounds",
      outbound: "Outbounds",
      outbounds: "Outbounds",
    };
    for (let btn of get_trade_filter_chip_buttons()) {
      let span =
        btn.querySelector(".text-no-wrap, .text-truncate-end") || btn;
      let cur = (span.textContent || "").trim();
      let want = map[cur.toLowerCase()];
      if (!want || cur === want) continue;
      span.textContent = want;
    }
  }
  function bind_trade_chip_relabel() {
    let host = document.querySelector(".trade-filter-chips");
    relabel_trade_tab_chips();
    if (!host || host.dataset.nteChipRelabel === "1") return;
    host.dataset.nteChipRelabel = "1";
    new MutationObserver(() => relabel_trade_tab_chips()).observe(host, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  }
  function apply_trade_list_sort_value(value) {
    if (value === "item_search") {
      trade_filter_state.value = "item_search";
      show_trade_list_search_input();
      sync_trade_list_filter_ui_state();
      return;
    }
    hide_trade_list_search_input();
    trade_filter_state.value = value;
    trade_search_q = "";
    sync_trade_list_filter_ui_state();
    L();
  }
  function get_trade_settings_sheet() {
    return document.querySelector(".trades-sheet");
  }
  function make_trade_sheet_sort_radio(opt, checked) {
    let row = document.createElement("div");
    row.className = "flex gap-medium cursor-pointer flex-row-reverse";
    row.dataset.nteSortValue = opt.value;
    let btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", checked ? "true" : "false");
    btn.setAttribute("data-state", checked ? "checked" : "unchecked");
    btn.value = opt.value;
    btn.className =
      "foundation-web-radio relative clip group/interactable focus-visible:outline-focus disabled:outline-none cursor-pointer padding-none shrink-0 grow-0 basis-auto flex items-center justify-center bg-none data-[state=checked]:bg-action-sub-emphasis radius-circle stroke-contrast-alpha stroke-standard gap-medium size-600";
    let layer = document.createElement("div");
    layer.setAttribute("aria-hidden", "true");
    layer.dataset.testid = "foundation-web-state-layer";
    layer.className =
      "absolute inset-[0] transition-colors group-hover/interactable:bg-[var(--color-state-hover)] group-active/interactable:bg-[var(--color-state-press)] group-disabled/interactable:bg-none";
    btn.appendChild(layer);
    if (checked) {
      let dot = document.createElement("span");
      dot.dataset.state = "checked";
      dot.className =
        "radius-circle bg-inverse-action-sub-emphasis size-250";
      btn.appendChild(dot);
    }
    let lab_wrap = document.createElement("div");
    lab_wrap.className =
      "flex fill flex-col width-full gap-none padding-top-xxsmall";
    let lab = document.createElement("label");
    lab.className = "text-body-medium content-emphasis cursor-pointer";
    lab.textContent = opt.label;
    lab_wrap.appendChild(lab);
    row.append(btn, lab_wrap);
    row.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      apply_trade_list_sort_value(opt.value);
    });
    return row;
  }
  function sync_trade_sheet_sort_state() {
    let host = document.getElementById("nteTradeSheetSort");
    if (!host) return;
    let inactive_tab = get_current_trade_tab() === "inactive";
    let current = trade_filter_state.value;
    for (let row of host.querySelectorAll("[data-nte-sort-value]")) {
      let value = row.getAttribute("data-nte-sort-value");
      if (value === "rejected")
        row.style.display = inactive_tab ? "" : "none";
      let checked = value === current;
      let btn = row.querySelector('button[role="radio"]');
      if (!btn) continue;
      btn.setAttribute("aria-checked", checked ? "true" : "false");
      btn.setAttribute("data-state", checked ? "checked" : "unchecked");
      let dot = btn.querySelector("span[data-state='checked'], span.radius-circle");
      if (checked && !dot) {
        let next = document.createElement("span");
        next.dataset.state = "checked";
        next.className =
          "radius-circle bg-inverse-action-sub-emphasis size-250";
        btn.appendChild(next);
      } else if (!checked && dot) {
        dot.remove();
      }
    }
    let search = document.getElementById("nteTradeSheetSearch");
    if (search)
      search.style.display = current === "item_search" ? "" : "none";
    let sheet_input = document.getElementById("nteTradeSheetSearchInput");
    let list_input = document.querySelector("#nteTradeListSearchInput input");
    if (sheet_input && list_input && document.activeElement !== sheet_input)
      sheet_input.value = list_input.value;
  }
  function bind_trade_sheet_search_input(input) {
    if (!input || input.dataset.nteSheetSearchBound === "1") return;
    input.dataset.nteSheetSearchBound = "1";
    let search_timer = 0;
    input.addEventListener("input", () => {
      clearTimeout(search_timer);
      search_timer = setTimeout(() => {
        trade_search_q = input.value;
        trade_filter_state.value = "item_search";
        let list_input = document.querySelector(
          "#nteTradeListSearchInput input",
        );
        if (list_input && list_input !== input) list_input.value = input.value;
        apply_trade_list_search_fast();
      }, 250);
    });
  }
  function ensure_trade_sort_in_settings_sheet() {
    let sheet = get_trade_settings_sheet();
    if (!sheet) return false;
    let body = sheet.querySelector(".scroll-y") || sheet;
    let host = document.getElementById("nteTradeSheetSort");
    if (host && !sheet.contains(host)) {
      host.remove();
      host = null;
    }
    if (!host) {
      host = document.createElement("div");
      host.id = "nteTradeSheetSort";
      let title = document.createElement("h3");
      title.className = "text-heading-small margin-none nte-trade-sheet-sort-title";
      title.textContent = "Sort";
      let group = document.createElement("div");
      group.className = "foundation-web-radio-group flex flex-col gap-medium";
      group.setAttribute("role", "radiogroup");
      group.setAttribute("aria-label", "Sort trades");
      for (let opt of TRADE_LIST_FILTER_OPTIONS)
        group.appendChild(make_trade_sheet_sort_radio(opt, false));
      let search = document.createElement("div");
      search.id = "nteTradeSheetSearch";
      search.style.display = "none";
      let input = document.createElement("input");
      input.type = "text";
      input.id = "nteTradeSheetSearchInput";
      input.placeholder = "Item name or acronym...";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.style.cssText =
        "height:36px;padding:0 12px;font-size:13px;border:1px solid rgba(128,128,128,0.3);border-radius:8px;background:transparent;color:inherit;outline:none;font-family:inherit;";
      bind_trade_sheet_search_input(input);
      search.appendChild(input);
      host.append(title, group, search);
    }
    if (host.parentElement !== body) body.appendChild(host);
    bind_trade_sheet_search_input(
      document.getElementById("nteTradeSheetSearchInput"),
    );
    if (sheet.dataset.nteSortObs !== "1") {
      sheet.dataset.nteSortObs = "1";
      new MutationObserver(() => {
        let live = get_trade_settings_sheet();
        if (live && !live.querySelector("#nteTradeSheetSort"))
          ensure_trade_sort_in_settings_sheet();
      }).observe(sheet, { childList: true, subtree: true });
    }
    sync_trade_sheet_sort_state();
    return true;
  }
  function bind_trade_settings_sheet_watch() {
    if (window.__nteTradeSheetWatch) return;
    window.__nteTradeSheetWatch = 1;
    document.addEventListener(
      "click",
      (event) => {
        if (
          !event.target?.closest?.(
            '[aria-label="Trade Quality Filter"], .trades-header .icon-regular-gear',
          )
        )
          return;
        let tries = 0;
        let tick = () => {
          if (ensure_trade_sort_in_settings_sheet() || ++tries > 24) return;
          setTimeout(tick, 50);
        };
        setTimeout(tick, 0);
      },
      true,
    );
    new MutationObserver(() => {
      if (document.querySelector(".trades-sheet"))
        ensure_trade_sort_in_settings_sheet();
    }).observe(document.body, { childList: true });
  }
  function teardown_legacy_header_restore() {
    document.getElementById("nteTradeTabDropdown")?.remove();
    document.getElementById("nteTradeQualityFilter")?.remove();
    document.getElementById("nteTradeTabLabel")?.remove();
    remove_class_if_present(document.body, "nte-quality-probe");
  }
  function unwrap_trade_category_wrap(header) {
    let wrap = header?.querySelector?.("#nteTradeCategoryWrap");
    if (!wrap) return;
    // Reparenting React's Category dropdown into a wrap left stuck Radix
    // select layers (scroll works, clicks die) — put nodes back.
    let parent = wrap.parentElement;
    if (parent) {
      while (wrap.firstChild) parent.insertBefore(wrap.firstChild, wrap);
    }
    wrap.remove();
  }
  function trade_category_select_is_open() {
    // Only trust a real open listbox/portal. Combobox data-state can stick
    // on "open" after category remount while body pointer-events stays none.
    return !!document.querySelector(
      '[data-radix-select-content][data-state="open"],' +
        '[role="listbox"][data-state="open"]',
    );
  }
  // Real Radix dialogs (decline/send confirmations) legitimately lock the page.
  function trade_page_dialog_is_open() {
    return [
      ...document.querySelectorAll(
        '[role="dialog"][data-state="open"], [role="alertdialog"]:not([data-state="closed"])',
      ),
    ].some((el) => el.getClientRects().length > 0);
  }
  function unlock_trade_page_pointer_trap() {
    // Radix Select sets body pointer-events:none + data-scroll-locked.
    // Category remount can leave that trap after the listbox is gone
    // (scroll works, clicks die).
    if (trade_page_dialog_is_open()) return;
    try {
      document.body?.removeAttribute?.("aria-hidden");
      document.body?.removeAttribute?.("data-scroll-locked");
      document.body?.style?.removeProperty?.("pointer-events");
      document.body?.style?.removeProperty?.("overflow");
      document.documentElement?.removeAttribute?.("aria-hidden");
      document.documentElement?.style?.removeProperty?.("pointer-events");
      document.documentElement?.style?.removeProperty?.("overflow");
      if (document.body?.style?.pointerEvents === "none")
        document.body.style.pointerEvents = "";
    } catch {}
    for (let el of [
      ...document.querySelectorAll("[inert], [data-aria-hidden='true']"),
    ]) {
      try {
        if (el.id === "nteTradeListFilterMenu") continue;
        if (el.getAttribute?.("aria-hidden") === "true" &&
            /how do i trade/i.test(el.textContent || ""))
          continue;
        el.removeAttribute("inert");
        if (el.getAttribute("data-aria-hidden") === "true")
          el.removeAttribute("data-aria-hidden");
      } catch {}
    }
  }
  function dismiss_stuck_trade_select_layers(force) {
    // Never tear down a live Category select from routine UI work — removing
    // Radix portals mid-open freezes the renderer. Only unlock the body trap
    // unless force=true after a finished tab switch.
    let open = trade_category_select_is_open();
    if (open && !force) return;
    if (open && force) {
      try {
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            code: "Escape",
            keyCode: 27,
            which: 27,
            bubbles: true,
            cancelable: true,
          }),
        );
      } catch {}
    }
    unlock_trade_page_pointer_trap();
    if (!force && open) return;
    // Only after forced dismiss (tab switch): remove orphaned select portals.
    if (!force) return;
    for (let el of [
      ...document.querySelectorAll(
        '[data-radix-select-content][data-state="open"], [role="listbox"][data-state="open"]',
      ),
    ]) {
      try {
        let portal = el.closest?.("[data-radix-portal]") || el;
        // Prefer leaving React-owned wrappers; only drop the select content host.
        if (portal !== document.body) portal.remove?.();
      } catch {}
    }
    unlock_trade_page_pointer_trap();
  }
  function ensure_trade_pointer_trap_watchdog() {
    if (window.__nteTradePointerTrapWatch) return;
    window.__nteTradePointerTrapWatch = 1;
    setInterval(() => {
      try {
        let pe = getComputedStyle(document.body).pointerEvents;
        let locked = document.body?.getAttribute?.("data-scroll-locked");
        if (pe !== "none" && !locked) return;
        if (trade_category_select_is_open() || trade_page_dialog_is_open())
          return;
        unlock_trade_page_pointer_trap();
      } catch {}
    }, 500);
    // Category option click remounts the list while Radix may still hold the
    // body pointer trap — unlock only; do not delete portals here.
    document.addEventListener(
      "pointerdown",
      (event) => {
        let opt = event.target?.closest?.(
          '[role="option"], [data-radix-select-item]',
        );
        if (!opt) return;
        // Pause before React remounts the list for the new category.
        begin_trade_category_soft_mode();
        setTimeout(unlock_trade_page_pointer_trap, 0);
        setTimeout(unlock_trade_page_pointer_trap, 150);
        setTimeout(unlock_trade_page_pointer_trap, 400);
        setTimeout(unlock_trade_page_pointer_trap, 900);
      },
      true,
    );
    window.addEventListener("popstate", () => {
      setTimeout(unlock_trade_page_pointer_trap, 0);
      setTimeout(unlock_trade_page_pointer_trap, 250);
    });
  }
  function ensure_trade_tab_category_label() {
    let header = document.querySelector(
      ".trade-row-list .trades-header, .trades-header",
    );
    if (header) unwrap_trade_category_wrap(header);
    header?.querySelector?.("#nteTradeTabLabel")?.remove?.();
    hide_trade_help_links();
    teardown_legacy_header_restore();
  }
  function place_trade_filter_meta(sort_el) {
    let host = sort_el || document.getElementById("nteTradeListFilter");
    if (!host) return null;
    let meta = host.querySelector(".nte-trade-filter-meta");
    if (!meta) {
      meta = document.createElement("div");
      meta.className = "nte-trade-filter-meta";
    }
    if (meta.parentElement !== host) host.appendChild(meta);
    let count = host.querySelector("#nteTradeListFilterCount");
    if (count && count.parentElement !== meta) meta.appendChild(count);
    if (count) {
      count.style.width = "auto";
      count.style.marginTop = "0";
      count.style.maxWidth = "none";
    }
    let limit =
      document.getElementById("nteTradeDailyLimitCount") ||
      create_trade_daily_limit_counter(meta);
    if (!limit) return null;
    limit.style.width = "auto";
    limit.style.maxWidth = "none";
    limit.style.marginTop = "0";
    limit.style.paddingLeft = "0";
    limit.style.opacity = "1";
    if (limit.parentElement !== meta) meta.appendChild(limit);
    return limit;
  }
  function place_trade_daily_limit_under_quality(quality_el) {
    return place_trade_filter_meta(
      document.getElementById("nteTradeListFilter") || quality_el,
    );
  }
  function bind_trade_list_filter_controls(root) {
    let btn = root?.querySelector?.("#nteTradeListFilterButton"),
      menu = root?.querySelector?.("#nteTradeListFilterMenu");
    if (!btn || !menu || btn.dataset.nteFilterBound === "1") return;
    btn.dataset.nteFilterBound = "1";
    btn.addEventListener("click", toggle_trade_list_filter_menu, true);
    btn.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
    }, true);
    menu.addEventListener(
      "click",
      (event) => {
        let value = event.target
          ?.closest?.("[data-value]")
          ?.getAttribute("data-value");
        if (!value) return;
        event.preventDefault();
        event.stopPropagation();
        close_trade_list_filter_menu();
        apply_trade_list_sort_value(value);
      },
      true,
    );
    if (!trade_filter_bound) {
      document.addEventListener(
        "click",
        (event) => {
          event.target?.closest?.(".trade-row-list .trade-row") &&
            setTimeout(() => {
              sync_trade_focus_button();
              trade_focus_selected_only && apply_trade_list_filter();
            }, 0);
          document
            .getElementById("nteTradeListFilter")
            ?.contains?.(event.target) || close_trade_list_filter_menu();
        },
        true,
      );
      trade_filter_bound = !0;
    }
  }
  function sync_trade_list_filter_ui_state() {
    let inactive_tab = get_current_trade_tab() === "inactive",
      rejected_li = document.querySelector(
        '#nteTradeListFilterMenu li[data-value="rejected"]',
      );
    rejected_li &&
      (rejected_li.style.display = inactive_tab ? "" : "none");
    trade_filter_state.value === "rejected" &&
      !inactive_tab &&
      (trade_filter_state.value = "all");
    let e = get_trade_list_filter_option(trade_filter_state.value),
      t = document.getElementById("nteTradeListFilterLabel");
    t && set_text_if_changed(t, e.label);
    for (let t of document.querySelectorAll("#nteTradeListFilterMenu li"))
      t.classList.toggle(
        "active",
        t.getAttribute("data-value") === trade_filter_state.value,
      );
    sync_trade_sheet_sort_state();
    sync_trade_focus_button();
  }
  function has_selected_trade_row() {
    return !!document.querySelector(".trade-row-list .trade-row.selected");
  }
  function should_show_trade_row(row, base_match) {
    return trade_focus_selected_only
      ? row.classList.contains("selected")
      : base_match;
  }
  function sync_trade_focus_button() {
    let btn = document.getElementById("nteTradeFocusSelectedBtn");
    if (!btn) return;
    let has_selected = has_selected_trade_row();
    // "Show all" stays clickable with no selected row: otherwise a cleared
    // selection left every row hidden and the only way out disabled.
    let can_click = has_selected || trade_focus_selected_only;
    let focus_label = trade_focus_selected_only ? "Show all" : "Hide others";
    if (btn.textContent !== focus_label) btn.textContent = focus_label;
    if (btn.disabled !== !can_click) btn.disabled = !can_click;
    set_attr_if_changed(
      btn,
      "aria-pressed",
      trade_focus_selected_only ? "true" : "false",
    );
    btn.style.opacity = can_click
      ? trade_focus_selected_only
        ? "1"
        : "0.88"
      : "0.45";
    btn.style.cursor = can_click ? "pointer" : "default";
  }
  function bind_trade_focus_selected_observer() {
    let list =
      document.querySelector(".trade-row-list") ||
      document.getElementById("trade-row-scroll-container");
    if (!list) return;
    if (
      trade_focus_selected_observer &&
      trade_focus_selected_observer_root === list
    )
      return;
    trade_focus_selected_observer?.disconnect();
    trade_focus_selected_observer = null;
    trade_focus_selected_observer_root = list;
    let timer = 0;
    let schedule_place = (refresh_filter) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        let focus_bar = document.getElementById("nteTradeFocusSelectedBar");
        focus_bar && place_trade_focus_bar(focus_bar);
        sync_trade_focus_button();
        if (refresh_filter || trade_focus_selected_only)
          apply_trade_list_filter();
      }, 30);
    };
    trade_focus_selected_observer = new MutationObserver((mutations) => {
      let row_list_changed = false;
      let class_changed = false;
      for (let mutation of mutations) {
        if (mutation.attributeName === "class") {
          // Hover/focus class flips must not schedule work; only `selected` does.
          let target = mutation.target;
          if (
            target?.classList?.contains("trade-row") &&
            /(^|\s)selected(\s|$)/.test(mutation.oldValue || "") !==
              target.classList.contains("selected")
          )
            class_changed = true;
        }
        if (mutation.type !== "childList") continue;
        for (let node of [...mutation.addedNodes, ...mutation.removedNodes]) {
          if (!(node instanceof Element)) continue;
          if (
            node.classList?.contains("trade-row") ||
            node.querySelector?.(".trade-row")
          )
            row_list_changed = true;
        }
      }
      if (!row_list_changed && !class_changed) return;
      schedule_place(row_list_changed);
    });
    trade_focus_selected_observer.observe(list, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ["class"],
    });
    let scroll = get_trade_list_scroll_element();
    if (scroll && typeof ResizeObserver === "function") {
      let ro = new ResizeObserver(() => schedule_place(true));
      ro.observe(scroll);
      let container = document.getElementById("trade-row-scroll-container");
      container && ro.observe(container);
    }
  }
  function show_trade_list_search_input() {
    let host = document.getElementById("nteTradeListFilter");
    if (!host) return;
    close_trade_list_filter_menu();
    let existing = document.getElementById("nteTradeListSearchInput");
    if (existing) {
      existing.querySelector("input")?.focus();
      return;
    }
    let wrap = document.createElement("div");
    wrap.id = "nteTradeListSearchInput";
    wrap.style.cssText = "position:relative;width:100%;";
    let icon = document.createElement("span");
    icon.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.35"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
    icon.style.cssText =
      "position:absolute;left:10px;top:50%;transform:translateY(-50%);pointer-events:none;display:flex;align-items:center;";
    let input = document.createElement("input");
    input.type = "text";
    input.placeholder = "Item name or acronym...";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.style.cssText =
      "width:100%;height:36px;padding:0 30px 0 32px;box-sizing:border-box;font-size:13px;text-overflow:ellipsis;border:1px solid rgba(128,128,128,0.3);border-radius:4px;background:transparent;color:inherit;outline:none;cursor:text;font-family:inherit;";
    input.addEventListener("focus", () => {
      input.style.borderColor = "rgba(128,128,128,0.55)";
    });
    input.addEventListener("blur", () => {
      input.style.borderColor = "rgba(128,128,128,0.3)";
    });
    let clear = document.createElement("span");
    clear.innerHTML =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    clear.style.cssText =
      "position:absolute;right:9px;top:50%;transform:translateY(-50%);cursor:pointer;display:flex;align-items:center;padding:3px;border-radius:3px;opacity:0.4;transition:opacity 0.15s;";
    clear.title = "Clear search";
    clear.addEventListener("mouseenter", () => {
      clear.style.opacity = "0.7";
    });
    clear.addEventListener("mouseleave", () => {
      clear.style.opacity = "0.4";
    });
    clear.addEventListener("click", (ev) => {
      ev.stopPropagation();
      hide_trade_list_search_input();
      trade_filter_state.value = "all";
      trade_search_q = "";
      sync_trade_list_filter_ui_state();
      apply_trade_list_filter();
      L();
    });
    let search_timer = 0;
    input.addEventListener("input", () => {
      clearTimeout(search_timer);
      search_timer = setTimeout(() => {
        trade_search_q = input.value;
        trade_filter_state.value = "item_search";
        let sheet_input = document.getElementById("nteTradeSheetSearchInput");
        if (sheet_input && sheet_input !== input)
          sheet_input.value = input.value;
        apply_trade_list_search_fast();
      }, 250);
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        hide_trade_list_search_input();
        trade_filter_state.value = "all";
        trade_search_q = "";
        sync_trade_list_filter_ui_state();
        apply_trade_list_filter();
        L();
      }
    });
    wrap.append(icon, input, clear);
    host.insertBefore(wrap, host.firstChild);
    trade_filter_state.value = "item_search";
    input.focus();
  }
  function hide_trade_list_search_input() {
    let wrap = document.getElementById("nteTradeListSearchInput");
    if (wrap) wrap.remove();
    let sheet_input = document.getElementById("nteTradeSheetSearchInput");
    if (sheet_input) sheet_input.value = "";
    trade_search_q = "";
  }
  function ensure_trade_list_filter_ui() {
    ensure_trade_list_filter_menu_style();
    ensure_trade_tab_category_label();
    ensure_trade_pointer_trap_watchdog();
    bind_trade_chip_relabel();
    bind_trade_settings_sheet_watch();
    ensure_trade_sort_in_settings_sheet();
    // Never Escape/remove an open Category select from routine refresh.
    if (!trade_category_select_is_open()) unlock_trade_page_pointer_trap();
    hide_trade_help_links();
    let e = get_trade_list_filter_anchor();
    if (!e) return clear_trade_list_filter_ui(), null;
    let t = document.querySelector(".trade-row-list"),
      r = document.getElementById("nteTradeListFilter");
    if (
      !r &&
      ((r = document.createElement("div")),
      (r.id = "nteTradeListFilter"),
      (r.className = "trade-quality"),
      (function () {
        let col = document.createElement("div");
        col.className = "nte-trade-filter-right";
        let lbl = document.createElement("div");
        lbl.className = "trade-quality-label nte-trade-list-control-label";
        lbl.style.paddingTop = "0";
        lbl.textContent = "Sort";
        let focus_btn = document.createElement("button");
        focus_btn.type = "button";
        focus_btn.id = "nteTradeFocusSelectedBtn";
        focus_btn.textContent = "Hide others";
        focus_btn.setAttribute("aria-pressed", "false");
        focus_btn.style.cssText =
          "margin-top:0;height:23px;padding:0 9px;border-radius:8px;border:1px solid rgba(128,128,128,0.24);background:rgba(128,128,128,0.10);color:inherit;font:inherit;font-size:11px;font-weight:700;line-height:22px;white-space:nowrap;transition:background .14s,border-color .14s,opacity .14s;";
        focus_btn.addEventListener("mouseenter", () => {
          focus_btn.style.background = "rgba(128,128,128,0.18)";
          focus_btn.style.borderColor = "rgba(128,128,128,0.34)";
        });
        focus_btn.addEventListener("mouseleave", () => {
          focus_btn.style.background = "rgba(128,128,128,0.10)";
          focus_btn.style.borderColor = "rgba(128,128,128,0.24)";
        });
        focus_btn.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!trade_focus_selected_only && !has_selected_trade_row())
            return sync_trade_focus_button();
          trade_focus_selected_only = !trade_focus_selected_only;
          sync_trade_focus_button();
          apply_trade_list_filter();
          // Hiding the other rows shrinks the list under the current scroll
          // offset, which can leave the kept row above the viewport.
          if (trade_focus_selected_only)
            document
              .querySelector(".trade-row-list .trade-row.selected")
              ?.scrollIntoView({ block: "nearest" });
        });
        let focus_bar = document.createElement("div");
        focus_bar.id = "nteTradeFocusSelectedBar";
        focus_bar.style.cssText =
          "width:100%;display:flex;align-items:center;justify-content:flex-start;flex-wrap:wrap;gap:6px;box-sizing:border-box;margin:6px 0 0;padding:0;position:relative;z-index:1;clear:both;";
        focus_bar.append(focus_btn);
        r._nte_focus_bar = focus_bar;
        let dd = document.createElement("div");
        dd.className = "input-group-btn group-dropdown trade-list-dropdown";
        dd.style.position = "relative";
        dd.style.overflow = "visible";
        dd.style.zIndex = "30";
        let btn = document.createElement("button");
        btn.type = "button";
        btn.id = "nteTradeListFilterButton";
        btn.className = "input-dropdown-btn";
        btn.setAttribute("aria-expanded", "false");
        btn.style.width = "100%";
        btn.style.display = "flex";
        btn.style.alignItems = "center";
        btn.style.justifyContent = "space-between";
        btn.style.gap = "8px";
        let sel_label = document.createElement("span");
        sel_label.className = "rbx-selection-label";
        sel_label.id = "nteTradeListFilterLabel";
        sel_label.style.overflow = "hidden";
        sel_label.style.textOverflow = "ellipsis";
        sel_label.textContent = "All trades";
        let arrow = document.createElement("span");
        arrow.className = "icon-down-16x16";
        btn.append(sel_label, arrow);
        let ul = document.createElement("ul");
        ul.id = "nteTradeListFilterMenu";
        ul.className = "dropdown-menu";
        ul.setAttribute("role", "menu");
        ul.style.setProperty("display", "none", "important");
        ul.style.minWidth = "100%";
        ul.style.width = "100%";
        TRADE_LIST_FILTER_OPTIONS.forEach(function (opt) {
          let li = document.createElement("li");
          li.setAttribute("data-value", opt.value);
          let a = document.createElement("a");
          a.href = "#";
          a.setAttribute("data-value", opt.value);
          a.style.display = "block";
          a.style.color = "inherit";
          let sp = document.createElement("span");
          sp.textContent = opt.label;
          a.appendChild(sp);
          li.appendChild(a);
          ul.appendChild(li);
        });
        dd.append(btn, ul);
        let cnt = document.createElement("div");
        cnt.id = "nteTradeListFilterCount";
        cnt.className = "text-date-hint";
        cnt.textContent = "";
        let meta = document.createElement("div");
        meta.className = "nte-trade-filter-meta";
        meta.appendChild(cnt);
        col.append(lbl, dd);
        r.append(col, meta);
      })(),
      e.parentElement)
    ) {
      bind_trade_list_filter_controls(r);
      e.insertAdjacentElement("afterend", r);
    }
    if (!r || !t) return r;
    // cssText writes a style record even when it is already empty.
    if (r.getAttribute("style")) r.style.cssText = "";
    let existing_lbl = r.querySelector(".trade-quality-label");
    if (existing_lbl) {
      add_class_if_missing(existing_lbl, "nte-trade-list-control-label");
      existing_lbl.style.paddingTop = "0";
      if (/^sort by$/i.test((existing_lbl.textContent || "").trim()))
        existing_lbl.textContent = "Sort";
    }
    let right_col =
      r.querySelector("#nteTradeListFilterButton")?.closest?.(
        ".input-group-btn",
      )?.parentElement || r;
    if (right_col && right_col !== r) {
      add_class_if_missing(right_col, "nte-trade-filter-right");
      right_col.style.width = "";
      if (existing_lbl && existing_lbl.parentElement !== right_col)
        right_col.insertBefore(existing_lbl, right_col.firstChild);
    }
    for (let left of [...r.querySelectorAll(".nte-trade-filter-left")]) {
      if (left === right_col) continue;
      if (!left.querySelector("#nteTradeListFilterButton")) left.remove();
    }
    let menu = r.querySelector("#nteTradeListFilterMenu");
    if (menu) menu.style.width = "100%";
    bind_trade_list_filter_controls(r);
    if (r !== e && r.previousElementSibling !== e && e.parentElement)
      e.insertAdjacentElement("afterend", r);
    teardown_legacy_header_restore();
    hide_trade_help_links();
    place_trade_filter_meta(r);
    let focus_bar =
      document.getElementById("nteTradeFocusSelectedBar") || r._nte_focus_bar;
    if (!focus_bar) {
      focus_bar = document.createElement("div");
      focus_bar.id = "nteTradeFocusSelectedBar";
      focus_bar.style.cssText =
        "width:100%;display:flex;align-items:center;justify-content:flex-start;flex-wrap:wrap;gap:6px;box-sizing:border-box;margin:6px 0 0;padding:0;position:relative;z-index:1;clear:both;";
    }
    place_trade_focus_bar(focus_bar);
    bind_trade_focus_selected_observer();
    place_trade_filter_meta(r);
    schedule_trade_daily_limit_refresh(0);
    return sync_trade_list_filter_ui_state(), r;
  }
  function get_trade_row_filter_metrics(e) {
    if (!e?.offers?.[0] || !e?.offers?.[1]) return null;
    ensure_post_tax_filter_sync();
    let t = X(e.offers[0]),
      r = X(e.offers[1]),
      n = 0,
      a = 0,
      o = !1,
      i = !1,
      l = !1;
    function s(e) {
      let t = 0;
      for (let r = 0; r < e.length; r++) {
        let n = e[r],
          a = get_trade_row_item_id(n),
          s = V(n),
          d = n?.recentAveragePrice,
          u = get_trade_search_item_meta({ targetId: a, name: s, rap: d });
        (t += c.getValueOrRAP(a, s, d)),
          (o = o || !!u?.isProjected),
          (i = i || !!u?.isRare);
      }
      return t;
    }
    (n += s(t)),
      (a += s(r)),
      (n += e.offers[0]?.robux || 0),
      (a += get_received_robux_for_list(e.offers[1]?.robux)),
      (l = (e.offers[0]?.robux || 0) > 0 || (e.offers[1]?.robux || 0) > 0);
    let d = a - n,
      u = n > 0 ? Math.round((d / n) * 100) : null;
    return {
      giveValue: n,
      receiveValue: a,
      giveItemCount: t.length,
      receiveItemCount: r.length,
      delta: d,
      percent: u,
      hasProjected: o,
      hasRare: i,
      hasRobux: l,
    };
  }
  function set_trade_row_filter_metrics(e, t) {
    t
      ? (set_attr_if_changed(e, "data-nte-trade-ready", "1"),
        set_attr_if_changed(e, "data-nte-trade-delta", String(t.delta || 0)),
        set_attr_if_changed(
          e,
          "data-nte-trade-pct",
          null == t.percent || !isFinite(t.percent) ? "" : String(t.percent),
        ),
        set_attr_if_changed(e, "data-nte-trade-give-count", String(t.giveItemCount || 0)),
        set_attr_if_changed(e, "data-nte-trade-receive-count", String(t.receiveItemCount || 0)),
        set_attr_if_changed(e, "data-nte-trade-projected", t.hasProjected ? "1" : "0"),
        set_attr_if_changed(e, "data-nte-trade-rare", t.hasRare ? "1" : "0"),
        set_attr_if_changed(e, "data-nte-trade-robux", t.hasRobux ? "1" : "0"))
      : (delete e.dataset.nteTradeReady,
        delete e.dataset.nteTradeDelta,
        delete e.dataset.nteTradePct,
        delete e.dataset.nteTradeGiveCount,
        delete e.dataset.nteTradeReceiveCount,
        delete e.dataset.nteTradeProjected,
        delete e.dataset.nteTradeRare,
        delete e.dataset.nteTradeRobux);
  }
  function is_trade_row_rejected(row) {
    if (!row?.querySelector) return false;
    let status_line = row.querySelector(".nte-trade-row-status-line");
    if (status_line && /\brejected\b/i.test(status_line.textContent || ""))
      return true;
    let status_hint = row.querySelector(
      ".text-date-hint:not(.trade-sent-date)",
    );
    return !!(
      status_hint && /\brejected\b/i.test(status_hint.textContent || "")
    );
  }
  function does_trade_row_match_filter(e, t) {
    let filter_pass = true;
    if (e && t && "all" !== t) {
      if ("rejected" === t) filter_pass = is_trade_row_rejected(e);
      else {
        if ("1" !== e.dataset.nteTradeReady) return !is_trade_row_load_pending(e);
        let r = Number(e.dataset.nteTradeDelta || 0),
          n = Number(e.dataset.nteTradeGiveCount || 0),
          a = Number(e.dataset.nteTradeReceiveCount || 0);
        switch (t) {
          case "overpay":
            filter_pass = r > 0;
            break;
          case "equal":
            filter_pass = 0 === r;
            break;
          case "underpay":
            filter_pass = r < 0;
            break;
          case "upgrade":
            filter_pass = n > 1 && 1 === a;
            break;
          case "downgrade":
            filter_pass = 1 === n && a > 1;
            break;
          case "robux":
            filter_pass = "1" === e.dataset.nteTradeRobux;
            break;
        }
      }
    }
    if (filter_pass && trade_search_q) {
      filter_pass = does_trade_row_match_search(e, trade_search_q);
    }
    return filter_pass;
  }
  // Rows whose values/names haven't loaded can't be matched yet.
  function count_trade_rows_loading(rows) {
    let fv = trade_filter_state.value,
      needs_metrics = fv && "all" !== fv && "rejected" !== fv,
      has_search = !!(trade_search_q && trade_search_q.trim());
    if (!needs_metrics && !has_search) return 0;
    let loading = 0;
    for (let row of rows)
      if (
        ((needs_metrics && "1" !== row.dataset.nteTradeReady) ||
          (has_search && row.dataset.nteTradeItemNames === undefined)) &&
        is_trade_row_load_pending(row)
      )
        loading++;
    return loading;
  }
  // "400 trades" when nothing is filtered, "Showing 79 of 100" when something is.
  function format_trade_list_count(shown, total, loading) {
    if (!total) return "";
    let text =
      shown === total
        ? `${total} trade${total === 1 ? "" : "s"}`
        : `Showing ${shown} of ${total}`;
    return loading
      ? `${text} · Loading trade values (${total - loading}/${total})…`
      : text;
  }
  function sync_trade_list_empty_state(e, t, loading = 0) {
    // Runs for every list state, including an empty tab, so the count never
    // keeps the previous tab's numbers.
    let cnt = document.getElementById("nteTradeListFilterCount");
    if (cnt) set_text_if_changed(cnt, format_trade_list_count(t, e, loading));
    // Nothing to hide without trades; keep "Show all" reachable while it's on.
    let focus_btn = document.getElementById("nteTradeFocusSelectedBtn");
    if (focus_btn) {
      let display = e > 0 || trade_focus_selected_only ? "" : "none";
      if (focus_btn.style.display !== display) focus_btn.style.display = display;
    }
    let r =
      document.querySelector(
        "#trade-row-scroll-container .simplebar-content",
      ) || document.getElementById("trade-row-scroll-container");
    if (!r) return;
    let n = document.getElementById("nteTradeListFilterEmpty");
    n ||
      ((n = document.createElement("div")),
      (n.id = "nteTradeListFilterEmpty"),
      (n.className = "text-date-hint"),
      (n.style.padding = "12px 4px"),
      (n.style.textAlign = "center"),
      (n.style.display = "none"),
      r.appendChild(n));
    let a = get_trade_list_filter_option(trade_filter_state.value);
    if (0 === t && loading > 0) {
      set_text_if_changed(n, `Loading trade values (${e - loading}/${e})…`);
    } else if (trade_search_q && trade_search_q.trim()) {
      let q = trade_search_q.trim();
      set_text_if_changed(n, `No trades contain "${q}".`);
    } else if (trade_focus_selected_only) {
      set_text_if_changed(n, "Select a trade to focus it.");
    } else {
      set_text_if_changed(n, `No trades match ${a.label.toLowerCase()}.`);
    }
    let o = e > 0 && 0 === t;
    n.style.display = o ? "block" : "none";
  }
  function apply_trade_list_search_fast() {
    let rows = query_trade_list_rows();
    if (!rows.length) return;
    let q = trade_search_q;
    let shown = 0,
      total = rows.length;
    let displays = new Array(total);
    for (let i = 0; i < total; i++) {
      let match = does_trade_row_match_search(rows[i], q);
      displays[i] = should_show_trade_row(rows[i], match);
      if (displays[i]) shown++;
    }
    for (let i = 0; i < total; i++) {
      let next_display = displays[i] ? "" : "none";
      if (rows[i].style.display !== next_display)
        rows[i].style.display = next_display;
    }
    let loading = count_trade_rows_loading(rows);
    sync_trade_list_empty_state(total, shown, loading);
  }
  function apply_trade_list_filter() {
    let e =
      document.getElementById("nteTradeListFilter") ||
      ensure_trade_list_filter_ui();
    let t = query_trade_list_rows();
    if (!e || !t.length) return sync_trade_list_empty_state(0, 0), void 0;
    let fv = trade_filter_state.value;
    let r = 0,
      total = t.length;
    for (let i = 0; i < total; i++) {
      let row = t[i];
      let n = does_trade_row_match_filter(row, fv);
      let visible = should_show_trade_row(row, n);
      let next_display = visible ? "" : "none";
      if (row.style.display !== next_display) row.style.display = next_display;
      if (visible) r++;
    }
    let loading = count_trade_rows_loading(t);
    sync_trade_list_empty_state(total, r, loading);
    let focus_bar = document.getElementById("nteTradeFocusSelectedBar");
    if (focus_bar) {
      requestAnimationFrame(() => place_trade_focus_bar(focus_bar));
    }
  }
  function reset_trade_row_status_hint_flex(el) {
    if (!el) return;
    if (el.querySelector(".nte-trade-row-decline-wrap"))
      return void apply_trade_row_status_hint_row_flex(el);
    let line = el.querySelector(".nte-trade-row-status-line");
    if (line?.parentNode === el) {
      while (line.firstChild) el.insertBefore(line.firstChild, line);
      line.remove();
    }
    el.style.removeProperty("display"),
      el.style.removeProperty("align-items"),
      el.style.removeProperty("flex-direction"),
      el.style.removeProperty("flex-wrap"),
      el.style.removeProperty("gap");
  }
  function apply_trade_row_status_hint_row_flex(el) {
    if (!el) return null;
    let line = el.querySelector(".nte-trade-row-status-line");
    if (!line) {
      line = document.createElement("span");
      line.className = "nte-trade-row-status-line";
      let decline_wrap = el.querySelector(".nte-trade-row-decline-wrap");
      for (let node of [...el.childNodes]) {
        if (node === line || node === decline_wrap) continue;
        line.appendChild(node);
      }
      decline_wrap ? el.insertBefore(line, decline_wrap) : el.appendChild(line);
    } else {
      let decline_wrap = el.querySelector(".nte-trade-row-decline-wrap");
      for (let node of [...el.childNodes]) {
        if (node === line || node === decline_wrap) continue;
        line.appendChild(node);
      }
      decline_wrap &&
        line.nextSibling !== decline_wrap &&
        el.insertBefore(line, decline_wrap);
    }
    (el.style.display = "inline-flex"),
      (el.style.alignItems = "flex-start"),
      (el.style.flexDirection = "column"),
      (el.style.flexWrap = "nowrap"),
      (el.style.gap = "1px"),
      (line.style.display = "inline-flex"),
      (line.style.alignItems = "center"),
      (line.style.flexDirection = "row"),
      (line.style.flexWrap = "nowrap"),
      (line.style.gap = "4px");
    return line;
  }
  function remove_trade_row_rolimons_links() {
    for (let link of [
      ...document.querySelectorAll("a.nte-trade-row-rolimons-link"),
    ]) {
      let parent = link.parentElement;
      link.remove();
      parent?.classList.contains("text-date-hint") &&
        reset_trade_row_status_hint_flex(parent);
    }
    for (let wrap of [
      ...document.querySelectorAll(".nte-trade-row-name-inline"),
    ])
      if (1 === wrap.childElementCount && wrap.querySelector(".text-lead")) {
        let name_el = wrap.querySelector(".text-lead");
        wrap.parentNode.insertBefore(name_el, wrap);
        wrap.remove();
      }
  }
  function unwrap_trade_row_name_inline(row) {
    let stale = row.querySelector(".nte-trade-row-name-inline");
    if (!stale?.parentNode) return;
    let nl = stale.querySelector(".text-lead");
    nl && stale.parentNode.insertBefore(nl, stale);
    stale.querySelector("a.nte-trade-row-rolimons-link")?.remove();
    stale.remove();
  }
  var trade_row_partner_value_cache = new Map();
  var trade_row_partner_value_inflight = new Map();
  const trade_row_partner_value_ok_ttl_ms = 15 * 60 * 1000;
  const trade_row_partner_value_miss_ttl_ms = 20 * 1000;
  var trade_row_partner_value_style_injected = !1;

  function inject_trade_row_partner_value_styles() {
    if (trade_row_partner_value_style_injected) return;
    trade_row_partner_value_style_injected = !0;
    let style = document.createElement("style");
    style.textContent = `
      .trade-row-details.nte-trade-row-partner-value-host{position:relative;overflow:visible}
      .nte-trade-row-partner-value{
        display:block;position:static;left:auto;top:auto;transform:none;z-index:1;
        margin:2px 0 0;padding:0;border:0;background:none;box-shadow:none;
        font-size:11px;font-weight:600;line-height:1.1;letter-spacing:.01em;
        color:#d4a72c;font-variant-numeric:tabular-nums;white-space:nowrap;
        pointer-events:none;text-shadow:0 1px 1px rgba(0,0,0,.35);
      }
      .nte-trade-row-partner-value.is-muted{color:#9aa3ad;font-weight:500;text-shadow:none}
      .nte-trade-row-partner-value.is-private{color:#9aa3ad;font-weight:500;font-style:italic;text-shadow:none}
      .light-theme .nte-trade-row-partner-value{color:#92650a;text-shadow:none}
      .light-theme .nte-trade-row-partner-value.is-muted,
      .light-theme .nte-trade-row-partner-value.is-private{color:#787774}`;
    document.head.appendChild(style);
  }

  function remove_trade_row_partner_values(scope) {
    let root = scope && scope.querySelectorAll ? scope : document;
    root
      .querySelectorAll(".nte-trade-row-partner-value")
      .forEach((el) => el.remove());
    root
      .querySelectorAll(".nte-trade-row-partner-value-host")
      .forEach((el) => el.classList.remove("nte-trade-row-partner-value-host"));
  }

  function fetch_trade_row_partner_value(user_id) {
    let id = String(user_id || "").trim();
    if (!/^\d+$/.test(id)) return Promise.resolve({ ok: false });
    let cached = trade_row_partner_value_cache.get(id);
    if (cached) {
      let ttl = cached.ok
        ? trade_row_partner_value_ok_ttl_ms
        : trade_row_partner_value_miss_ttl_ms;
      if (Date.now() - cached.at < ttl) return Promise.resolve(cached);
    }
    if (trade_row_partner_value_inflight.has(id))
      return trade_row_partner_value_inflight.get(id);
    let job = new Promise((resolve) => {
      nte_send_message({ type: "rolimons_player_info", user_id: id }, (res) => {
        if (!res?.ok) {
          let miss = { ok: false, at: Date.now() };
          trade_row_partner_value_cache.set(id, miss);
          resolve(miss);
          return;
        }
        let rec = {
          ok: true,
          value: Number(res.value) || 0,
          rap: Number(res.rap) || 0,
          privacy_enabled: !!res.privacy_enabled,
          terminated: !!res.terminated,
          at: Date.now(),
        };
        trade_row_partner_value_cache.set(id, rec);
        resolve(rec);
      });
    }).finally(() => {
      trade_row_partner_value_inflight.delete(id);
    });
    trade_row_partner_value_inflight.set(id, job);
    return job;
  }

  function get_trade_row_partner_value_host(row) {
    return row?.querySelector?.(".trade-row-details") || null;
  }

  function format_trade_row_partner_value_label(stats) {
    if (!stats?.ok)
      return { text: "", muted: true, is_private: false, sig: "err" };
    if (stats.terminated)
      return { text: "Term", muted: true, is_private: false, sig: "term" };
    let value = Number(stats.value) || 0;
    let rap = Number(stats.rap) || 0;
    if (stats.privacy_enabled && value <= 0 && rap <= 0)
      return { text: "Priv", muted: true, is_private: true, sig: "priv" };
    let amount = value > 0 ? value : rap;
    if (amount <= 0)
      return { text: "—", muted: true, is_private: false, sig: "empty" };
    return {
      text: c.commafy(amount),
      muted: false,
      is_private: false,
      sig: `${value > 0 ? "v" : "r"}:${amount}`,
    };
  }

  function mount_trade_row_partner_value_chip(row, stats) {
    if (!row?.isConnected) return;
    inject_trade_row_partner_value_styles();
    let label = format_trade_row_partner_value_label(stats);
    let host = get_trade_row_partner_value_host(row);
    if (!label.text || !host) {
      row.querySelector(".nte-trade-row-partner-value")?.remove();
      host?.classList.remove("nte-trade-row-partner-value-host");
      return;
    }
    let chip = row.querySelector(".nte-trade-row-partner-value");
    if (!chip) {
      chip = document.createElement("span");
      chip.className = "nte-trade-row-partner-value";
      let text = document.createElement("span");
      text.className = "nte-trade-row-partner-value-text";
      chip.append(text);
    }
    chip.querySelector(".nte-trade-row-partner-value-icon")?.remove();
    chip.classList.toggle("is-muted", !!label.muted);
    chip.classList.toggle("is-private", !!label.is_private);
    set_attr_if_changed(chip, "data-nte-partner-value-sig", String(label.sig));
    set_attr_if_changed(chip, "aria-label", `Rolimons value ${label.text}`);
    let chip_text = chip.querySelector(".nte-trade-row-partner-value-text");
    if (chip_text.textContent !== label.text) chip_text.textContent = label.text;
    row
      .querySelector(".tradeListValuesBox .nte-trade-row-partner-value")
      ?.remove();
    add_class_if_missing(host, "nte-trade-row-partner-value-host");
    let name = host.querySelector(".text-lead, .paired-name, .trade-row-name");
    if (name ? name.nextElementSibling !== chip : chip.parentElement !== host) {
      if (name) name.insertAdjacentElement("afterend", chip);
      else host.appendChild(chip);
    }
  }

  async function sync_trade_row_partner_value(row, enabled) {
    if (!row?.isConnected) return;
    if (!enabled) {
      remove_trade_row_partner_values(row);
      return;
    }
    let user_id = get_trade_row_partner_user_id(row);
    if (!user_id) return;
    let chip = row.querySelector(".nte-trade-row-partner-value");
    if (chip && !chip.dataset.ntePartnerValueSig)
      chip.dataset.ntePartnerValueSig = "loading";
    if (chip && chip.dataset.ntePartnerValueSig === "loading") {
      let loading_el = chip.querySelector(".nte-trade-row-partner-value-text");
      if (loading_el) loading_el.textContent = "…";
    }
    let stats = await fetch_trade_row_partner_value(user_id);
    if (!row.isConnected) return;
    mount_trade_row_partner_value_chip(row, stats);
  }

  async function prefetch_trade_row_partner_values(rows, enabled) {
    if (!enabled || !rows?.length) return;
    let ids = [
      ...new Set(
        rows.map((row) => get_trade_row_partner_user_id(row)).filter(Boolean),
      ),
    ];
    if (!ids.length) return;
    await Promise.all(ids.map((id) => fetch_trade_row_partner_value(id)));
  }

  function ensure_trade_row_rolimons_link(row) {
    if (!row?.querySelector) return;
    let href =
        row.querySelector(".avatar-card-link")?.getAttribute("href") || "",
      m = href.match(/\/users\/(\d+)\//);
    if (!m) return;
    let user_id = m[1];
    unwrap_trade_row_name_inline(row);
    let status_hint =
      row.querySelector(".text-date-hint:not(.trade-sent-date)") ||
      row.querySelector(".text-date-hint");
    if (!status_hint) return;
    let existing_hint = status_hint.querySelector(
      "a.nte-trade-row-rolimons-link",
    );
    if (
      existing_hint &&
      existing_hint.getAttribute("data-nte-user-id") === user_id
    ) {
      for (let link of row.querySelectorAll("a.nte-trade-row-rolimons-link"))
        if (link !== existing_hint) {
          let parent = link.parentElement;
          link.remove();
          parent?.classList.contains("text-date-hint") &&
            reset_trade_row_status_hint_flex(parent);
        }
      existing_hint.removeAttribute("data-toggle"),
        existing_hint.removeAttribute("title"),
        existing_hint.removeAttribute("data-original-title"),
        set_attr_if_changed(existing_hint, "aria-label", "Open Rolimons profile");
      let status_line = apply_trade_row_status_hint_row_flex(status_hint);
      (existing_hint.style.width = "18px"),
        (existing_hint.style.height = "18px"),
        (existing_hint.style.transform = "translateY(1px)"),
        (existing_hint.style.flexShrink = "0");
      let ic = existing_hint.querySelector(".icon-link");
      ic && ((ic.style.width = "16px"), (ic.style.height = "16px"));
      return;
    }
    for (let link of row.querySelectorAll("a.nte-trade-row-rolimons-link")) {
      let parent = link.parentElement;
      link.remove();
      parent?.classList.contains("text-date-hint") &&
        reset_trade_row_status_hint_flex(parent);
    }
    let a = document.createElement("a");
    (a.className = "nte-trade-row-rolimons-link"),
      (a.href = "https://www.rolimons.com/player/" + user_id),
      (a.target = "_blank"),
      (a.rel = "noopener noreferrer"),
      a.setAttribute("data-nte-user-id", user_id),
      a.setAttribute("aria-label", "Open Rolimons profile"),
      (a.style.display = "inline-block"),
      (a.style.width = "18px"),
      (a.style.height = "18px"),
      (a.style.transform = "translateY(1px)"),
      (a.style.textDecoration = "none"),
      (a.style.flexShrink = "0");
    let icon = document.createElement("span"),
      svg_asset =
        "dark" === c.getColorMode()
          ? "rolimonsLink.svg"
          : "rolimonsLinkDark.svg";
    (icon.style.backgroundImage =
      "url(" + JSON.stringify(c.getURL(`assets/${svg_asset}`)) + ")"),
      (icon.className = "icon icon-link"),
      (icon.style.display = "inline-block"),
      (icon.style.backgroundSize = "cover"),
      (icon.style.width = "16px"),
      (icon.style.height = "16px"),
      (icon.style.cursor = "pointer"),
      (icon.style.transition = "filter 0.2s"),
      (icon.style.backgroundColor = "transparent"),
      (icon.style.pointerEvents = "none"),
      (a.onmouseenter = () => {
        icon.style.filter = "brightness(50%)";
      }),
      (a.onmouseleave = () => {
        icon.style.filter = "";
      }),
      a.appendChild(icon);
    let status_line = apply_trade_row_status_hint_row_flex(status_hint);
    (status_line || status_hint).appendChild(a);
  }
  function remove_trade_row_decline_buttons(scope = document) {
    let rows = new Set();
    for (let wrap of query_all_trade_row_controls(
      ".nte-trade-row-decline-wrap",
      scope,
    )) {
      let row = trade_row_from_control(wrap);
      let status_hint = wrap.closest?.(".text-date-hint");
      row?.classList.remove("nte-trade-row-has-decline");
      wrap.remove();
      status_hint && reset_trade_row_status_hint_flex(status_hint);
      row && rows.add(row);
    }
    for (let row of rows) sync_trade_row_lock_position(row);
  }
  function remove_trade_row_decline_button(row) {
    if (!row?.querySelector) return;
    let wrap = query_trade_row_control(row, ".nte-trade-row-decline-wrap");
    let status_hint = wrap?.closest?.(".text-date-hint");
    row.classList.remove("nte-trade-row-has-decline");
    wrap?.remove();
    status_hint && reset_trade_row_status_hint_flex(status_hint);
    sync_trade_row_lock_position(row);
  }
  function is_trade_row_decline_tab() {
    let tab = get_current_trade_tab();
    return tab === "inbound" || tab === "outbound";
  }
  const locked_trade_ids_key = "nteLockedTradeIds";
  let trade_row_decline_enabled = true;
  let trade_row_lock_enabled = true;
  let trade_row_decline_prime_started = false;
  let locked_trade_ids_loaded = false,
    locked_trade_ids = new Set();
  let trade_row_controls_sheet = null;
  const trade_row_controls_css = `
:host{position:relative}
.nte-trade-row-lock-wrap{
  position:absolute;top:auto;left:auto;right:1px;bottom:6px;z-index:2;width:24px;height:24px;
  display:flex;align-items:center;justify-content:center;box-sizing:border-box;
  pointer-events:auto;isolation:isolate;cursor:pointer;
}
.nte-trade-row-lock{
  position:relative;top:auto;left:auto;
  width:18px;height:18px;padding:0;border-radius:6px;border:1px solid rgba(148,163,184,.18);
  display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;cursor:pointer;
  appearance:none;-webkit-appearance:none;background:rgba(148,163,184,.08);color:#94a3b8;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.05),0 2px 6px rgba(0,0,0,.18);
  transition:background .14s ease,border-color .14s ease,color .14s ease,box-shadow .14s ease;
}
.nte-trade-row-lock svg{width:12px;height:12px;display:block;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
.nte-trade-row-lock:hover{background:rgba(148,163,184,.14);border-color:rgba(148,163,184,.28);color:#e2e8f0}
.nte-trade-row-lock.is-locked{background:rgba(245,158,11,.15);border-color:rgba(245,158,11,.34);color:#f6c453;box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 0 0 1px rgba(245,158,11,.08),0 2px 6px rgba(0,0,0,.18)}
.nte-trade-row-lock.is-locked:hover{background:rgba(245,158,11,.22);border-color:rgba(245,158,11,.46);color:#ffe08a}
:host-context(.light-theme) .nte-trade-row-lock{background:rgba(15,23,42,.04);border-color:rgba(100,116,139,.18);color:#64748b;box-shadow:inset 0 1px 0 rgba(255,255,255,.82)}
:host-context(.light-theme) .nte-trade-row-lock:hover{background:rgba(15,23,42,.07);border-color:rgba(100,116,139,.26);color:#334155}
:host-context(.light-theme) .nte-trade-row-lock.is-locked{background:rgba(245,158,11,.14);border-color:rgba(217,119,6,.28);color:#b7791f}
.nte-trade-row-decline-wrap{
  position:absolute;top:auto;right:8px;bottom:6px;left:auto;transform:none;
  display:inline-flex;align-items:center;justify-content:flex-end;width:auto;max-width:100%;margin-top:0;line-height:1;z-index:2;
}
.nte-trade-row-decline{
  min-width:0;min-height:20px;padding:0 9px;border-radius:999px;border:1px solid rgba(148,163,184,.18);
  background:rgba(148,163,184,.08);color:#cbd5e1;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.05),0 2px 6px rgba(0,0,0,.18);
  display:inline-flex;align-items:center;justify-content:center;cursor:pointer;text-decoration:none;
  appearance:none;-webkit-appearance:none;font:inherit;font-size:10px;font-weight:700;letter-spacing:.01em;line-height:1;
  transition:background .14s ease, border-color .14s ease, box-shadow .14s ease, color .14s ease, opacity .14s ease;
}
.nte-trade-row-decline:hover{
  background:linear-gradient(180deg,rgba(127,29,29,.24),rgba(69,10,10,.18));
  border-color:rgba(248,113,113,.28);color:#ffe4e6;box-shadow:inset 0 1px 0 rgba(255,255,255,.07),0 2px 8px rgba(2,6,23,.12);
}
.nte-trade-row-decline:disabled{cursor:wait}
.nte-trade-row-decline.is-locked,
.nte-trade-row-decline.is-locked:hover,
.nte-trade-row-decline.is-locked:disabled{cursor:not-allowed;opacity:.42}
.nte-trade-row-decline.is-pending{
  background:linear-gradient(180deg,rgba(71,85,105,.3),rgba(51,65,85,.24));border-color:rgba(148,163,184,.24);color:#e2e8f0;
}
.nte-trade-row-decline.is-success{
  background:linear-gradient(180deg,rgba(21,128,61,.24),rgba(20,83,45,.18));border-color:rgba(134,239,172,.26);color:#dcfce7;
}
.nte-trade-row-decline.is-error{
  background:linear-gradient(180deg,rgba(180,83,9,.24),rgba(120,53,15,.18));border-color:rgba(253,186,116,.26);color:#ffedd5;
}
:host-context(.light-theme) .nte-trade-row-decline{
  background:rgba(15,23,42,.04);border-color:rgba(100,116,139,.18);color:#64748b;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.82);
}
:host-context(.light-theme) .nte-trade-row-decline:hover{
  background:linear-gradient(180deg,rgba(255,250,250,.98),rgba(254,242,242,.96));border-color:rgba(239,68,68,.22);color:#b91c1c;box-shadow:inset 0 1px 0 rgba(255,255,255,.96),0 2px 6px rgba(15,23,42,.05);
}
:host-context(.light-theme) .nte-trade-row-decline.is-pending{
  background:linear-gradient(180deg,rgba(241,245,249,.98),rgba(226,232,240,.96));border-color:rgba(148,163,184,.24);color:#334155;
}
:host-context(.light-theme) .nte-trade-row-decline.is-success{
  background:linear-gradient(180deg,rgba(240,253,244,.98),rgba(220,252,231,.96));border-color:rgba(34,197,94,.22);color:#166534;
}
:host-context(.light-theme) .nte-trade-row-decline.is-error{
  background:linear-gradient(180deg,rgba(255,247,237,.98),rgba(254,215,170,.96));border-color:rgba(249,115,22,.22);color:#9a3412;
}
:host-context(html.nte-trade-ui-backoff) .nte-trade-row-lock-wrap,
:host-context(html.nte-trade-ui-backoff) .nte-trade-row-decline-wrap{
  opacity:0!important;visibility:hidden!important;pointer-events:none!important;
}
`;
  function get_trade_row_controls_sheet() {
    if (trade_row_controls_sheet) return trade_row_controls_sheet;
    if (typeof CSSStyleSheet === "undefined") return null;
    try {
      trade_row_controls_sheet = new CSSStyleSheet();
      trade_row_controls_sheet.replaceSync(trade_row_controls_css);
      return trade_row_controls_sheet;
    } catch {
      trade_row_controls_sheet = null;
      return null;
    }
  }
  function ensure_trade_row_control_mount(row) {
    if (!(row instanceof HTMLElement)) return row;
    if (row.dataset.nteCtrlShadow === "0") return row;
    try {
      let shadow = row.shadowRoot;
      if (!shadow) {
        shadow = row.attachShadow({ mode: "open" });
        shadow.appendChild(document.createElement("slot"));
        // ":scope > slot" never matches on a ShadowRoot, so every pass added
        // another first slot: each row re-slotted and forced a layout.
      } else if (!shadow.querySelector("slot")) {
        shadow.insertBefore(document.createElement("slot"), shadow.firstChild);
      }
      let sheet = get_trade_row_controls_sheet();
      if (sheet) {
        let sheets = shadow.adoptedStyleSheets || [];
        if (![...sheets].includes(sheet))
          shadow.adoptedStyleSheets = [...sheets, sheet];
      } else if (!shadow.querySelector("style[data-nte-row-ctrl]")) {
        let style = document.createElement("style");
        style.dataset.nteRowCtrl = "1";
        style.textContent = trade_row_controls_css;
        shadow.appendChild(style);
      }
      for (let wrap of [
        ...row.querySelectorAll(
          ":scope > .nte-trade-row-lock-wrap, :scope > .nte-trade-row-decline-wrap",
        ),
      ]) {
        shadow.appendChild(wrap);
      }
      set_attr_if_changed(row, "data-nte-ctrl-shadow", "1");
      add_class_if_missing(row, "nte-trade-row-lock-host");
      return shadow;
    } catch {
      row.dataset.nteCtrlShadow = "0";
      return row;
    }
  }
  function query_trade_row_control(row, sel) {
    if (!row) return null;
    return (
      row.shadowRoot?.querySelector(sel) || row.querySelector?.(sel) || null
    );
  }
  function query_all_trade_row_controls(sel, scope = document) {
    let out = [];
    let rows;
    if (scope instanceof Element && scope.classList?.contains("trade-row"))
      rows = [scope];
    else {
      let root = scope && scope.querySelectorAll ? scope : document;
      rows = [
        ...root.querySelectorAll(".trade-row-list .trade-row, .trade-row"),
      ];
    }
    for (let row of rows) {
      if (row.shadowRoot) out.push(...row.shadowRoot.querySelectorAll(sel));
      out.push(...row.querySelectorAll(sel));
    }
    return out;
  }
  function append_trade_row_control(row, wrap) {
    if (!row || !wrap) return false;
    let owner = trade_row_from_control(wrap);
    // Never steal a live button from another connected row (fp/id collisions
    // were leaving olivxr-style rows permanently without controls).
    if (owner && owner !== row && owner.isConnected) return false;
    let mount = ensure_trade_row_control_mount(row);
    if (wrap.parentNode !== mount) mount.appendChild(wrap);
    return true;
  }
  function trade_row_from_control(el) {
    let root = el?.getRootNode?.();
    if (
      root instanceof ShadowRoot &&
      root.host?.classList?.contains("trade-row")
    )
      return root.host;
    return el?.closest?.(".trade-row") || null;
  }
  function normalize_locked_trade_ids(ids) {
    return (Array.isArray(ids) ? ids : [])
      .map((id) => String(id || "").trim())
      .filter((id, index, arr) => id && /^\d+$/.test(id) && arr.indexOf(id) === index)
      .slice(-500);
  }
  function get_locked_trade_ids_local() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([locked_trade_ids_key], (res) => {
          resolve(normalize_locked_trade_ids(res?.[locked_trade_ids_key]));
        });
      } catch {
        resolve([]);
      }
    });
  }
  async function load_locked_trade_ids() {
    if (locked_trade_ids_loaded) return locked_trade_ids;
    locked_trade_ids = new Set(await get_locked_trade_ids_local());
    locked_trade_ids_loaded = true;
    return locked_trade_ids;
  }
  function save_locked_trade_ids() {
    let ids = normalize_locked_trade_ids([...locked_trade_ids]);
    locked_trade_ids = new Set(ids);
    try {
      chrome.storage.local.set({ [locked_trade_ids_key]: ids }, () => {});
    } catch {}
  }
  function is_trade_row_locked(trade_id) {
    return locked_trade_ids.has(String(trade_id || "").trim());
  }
  function update_trade_row_lock_button(btn, locked) {
    if (!btn) return;
    let state = locked ? "1" : "0";
    btn.classList.toggle("is-locked", !!locked);
    btn.setAttribute("aria-pressed", locked ? "true" : "false");
    btn.title = locked
      ? "Locked: quick decline and bulk decline skip this trade"
      : "Lock: keep this trade from quick decline and bulk decline";
    if (btn.dataset.nteLockedState === state) return;
    btn.dataset.nteLockedState = state;
    btn.innerHTML = locked
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 10V7.6a4.5 4.5 0 0 1 9 0V10"/><rect x="5.4" y="10" width="13.2" height="9.3" rx="2.4"/><path d="M12 14.1v2.1"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 10V7.7a4.2 4.2 0 0 1 7.7-2.3"/><rect x="5.4" y="10" width="13.2" height="9.3" rx="2.4"/><path d="M12 14.1v2.1"/></svg>';
  }
  async function toggle_trade_row_lock(row, btn) {
    if (btn?.dataset.nteLockBusy === "1") return;
    if (btn) btn.dataset.nteLockBusy = "1";
    let trade_id = get_selected_trade_id_sync(row);
    if (!trade_id) {
      prime_trade_row_id(row);
      trade_id = await J(row, 8);
    }
    try {
      if (!trade_id) return;
      await load_locked_trade_ids();
      let key = String(trade_id);
      if (locked_trade_ids.has(key)) locked_trade_ids.delete(key);
      else locked_trade_ids.add(key);
      save_locked_trade_ids();
      update_trade_row_lock_button(btn, is_trade_row_locked(key));
      sync_trade_row_lock_buttons_for_id(key);
      sync_trade_row_decline_lock(row, key);
    } finally {
      if (btn) delete btn.dataset.nteLockBusy;
    }
  }
  function sync_trade_row_lock_buttons_for_id(trade_id) {
    let key = String(trade_id || "");
    for (let row of document.querySelectorAll(".trade-row-list .trade-row")) {
      if (String(get_selected_trade_id_sync(row) || "") !== key) continue;
      let btn = query_trade_row_control(row, ".nte-trade-row-lock");
      update_trade_row_lock_button(btn, is_trade_row_locked(key));
    }
  }
  function sync_trade_row_lock_position(row) {
    if (!row?.querySelector) return;
    let lock_wrap = query_trade_row_control(row, ".nte-trade-row-lock-wrap");
    if (!lock_wrap) return;
    let box = row.querySelector(".tradeListValuesBox");
    let summary_width = box
      ? Math.ceil(box.getBoundingClientRect().width || box.offsetWidth || 0)
      : 0;
    let values_gap = summary_width > 0 ? 6 : 8;
    let right = summary_width > 0 ? summary_width + values_gap : values_gap;
    let decline_wrap = query_trade_row_control(row, ".nte-trade-row-decline-wrap");
    if (trade_row_decline_enabled && decline_wrap) {
      let decline_width = Math.ceil(
        decline_wrap.getBoundingClientRect().width ||
          decline_wrap.offsetWidth ||
          0,
      );
      if (decline_width > 0) right += decline_width + 2;
      if (lock_wrap.style.bottom !== "4px") lock_wrap.style.bottom = "4px";
    } else {
      if (!trade_row_decline_enabled && summary_width > 0) right = summary_width + 1;
      if (lock_wrap.style.bottom !== "6px") lock_wrap.style.bottom = "6px";
    }
    if (lock_wrap.style.right !== `${right}px`) lock_wrap.style.right = `${right}px`;
  }
  async function ensure_trade_row_lock_button(row) {
    if (!trade_row_lock_enabled) return;
    if (!row?.querySelector || !is_trade_row_decline_tab()) return;
    if (!locked_trade_ids_loaded) await load_locked_trade_ids();
    let trade_id = get_selected_trade_id_sync(row);
    if (!trade_id) {
      prime_trade_row_id(row);
      trade_id = await J(row, 3);
    }
    if (!trade_id || !row.isConnected) return;
    mount_trade_row_lock_button_sync(row, trade_id);
  }
  function mount_trade_row_lock_button_sync(row, trade_id) {
    if (!trade_row_lock_enabled) return;
    if (!row?.querySelector || !is_trade_row_decline_tab() || !trade_id) return;
    remember_trade_row_id(row, trade_id);
    add_class_if_missing(row, "nte-trade-row-lock-host");
    for (let avatar of row.querySelectorAll(".avatar.nte-trade-row-lock-host")) {
      avatar.classList.remove("nte-trade-row-lock-host");
    }
    let wrap = query_trade_row_control(row, ".nte-trade-row-lock-wrap");
    let legacy_btn =
      query_trade_row_control(row, ".nte-trade-row-lock") ||
      row.querySelector(":scope > .nte-trade-row-lock") ||
      row.querySelector(".avatar .nte-trade-row-lock");
    if (legacy_btn && legacy_btn.parentElement !== wrap) {
      legacy_btn.parentElement?.classList.remove("nte-trade-row-lock-host");
    }
    // Rebuild wrappers from older binds that ignored real mouse clicks
    // (event.detail !== 0 early-return) or over-stopped pointer events.
    if (wrap && wrap.dataset.nteLockBound !== "3") {
      wrap.remove();
      wrap = null;
    }
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.className = "nte-trade-row-lock-wrap";
      wrap.dataset.nteLockBound = "3";
      for (let ev of [
        "mousedown",
        "mouseup",
        "pointerdown",
        "pointerup",
        "touchstart",
        "touchend",
        "dblclick",
      ]) {
        wrap.addEventListener(ev, (event) => {
          event.stopPropagation();
        });
      }
      wrap.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        let current_row = trade_row_from_control(wrap);
        let current_btn = wrap.querySelector(".nte-trade-row-lock");
        if (!current_row?.isConnected || !current_btn) return;
        await toggle_trade_row_lock(current_row, current_btn);
      });
    }
    wrap.dataset.nteTradeId = String(trade_id);
    let btn = wrap.querySelector(".nte-trade-row-lock") || legacy_btn;
    if (btn && btn.dataset.nteLockBound !== "3") {
      btn.remove();
      btn = null;
    }
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nte-trade-row-lock";
      btn.dataset.nteLockBound = "3";
      btn.setAttribute("aria-label", "Lock trade");
    }
    if (btn.parentElement !== wrap) wrap.appendChild(btn);
    append_trade_row_control(row, wrap);
    park_trade_row_control_node(wrap, trade_id);
    sync_trade_row_lock_position(row);
    update_trade_row_lock_button(btn, is_trade_row_locked(trade_id));
  }
  let trade_row_id_by_fp = new Map();
  let trade_row_fp_collisions = new Set();
  let trade_row_control_park = new Map();
  function get_trade_row_fingerprint(row) {
    if (!(row instanceof Element)) return "";
    let user_id = 0;
    try {
      user_id = get_trade_row_partner_user_id(row) || 0;
    } catch {
      user_id = 0;
    }
    let date = trade_row_date_text(row).replace(/\s+/g, " ").trim();
    let name =
      row
        .querySelector(".text-lead")
        ?.textContent?.replace(/\s+/g, " ")
        .trim() || "";
    // Disambiguate same user/date (olivxr×2 same day) via value sig / items.
    let sig =
      row.querySelector(".tradeListValuesBox")?.dataset?.nteListSig ||
      row.dataset?.nteTradeItemNames ||
      "";
    if (!user_id && !date && !name) return "";
    return `${user_id}|${date}|${name}|${sig}`;
  }
  function is_weak_trade_row_fingerprint(fp) {
    // No value/item signature → many same-day counters with one partner collide.
    return !fp || String(fp).endsWith("|");
  }
  // setAttribute and classList.add/remove queue a MutationRecord even when the
  // value is unchanged, and the list observers react to those records. Row
  // passes that rewrote the same values kept the trades page busy while idle.
  function set_attr_if_changed(el, name, value) {
    if (el.getAttribute(name) !== value) el.setAttribute(name, value);
  }
  function add_class_if_missing(el, ...names) {
    for (let name of names)
      if (!el.classList.contains(name)) el.classList.add(name);
  }
  function remove_class_if_present(el, ...names) {
    for (let name of names)
      if (el.classList.contains(name)) el.classList.remove(name);
  }
  // Same for text: assigning textContent always swaps the child text node.
  function set_text_if_changed(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }
  function remember_trade_row_id(row, trade_id) {
    let id = String(trade_id || "").trim();
    if (!(row instanceof Element) || !id) return;
    set_attr_if_changed(row, "nruTradeId", id);
    set_attr_if_changed(row, "data-nte-trade-id", id);
    let fp = get_trade_row_fingerprint(row);
    if (!fp || is_weak_trade_row_fingerprint(fp) || trade_row_fp_collisions.has(fp))
      return;
    let prev = trade_row_id_by_fp.get(fp);
    if (prev && prev !== id) {
      trade_row_id_by_fp.delete(fp);
      trade_row_fp_collisions.add(fp);
      return;
    }
    trade_row_id_by_fp.set(fp, id);
  }
  function restore_trade_row_id_from_fp(row) {
    let existing = get_selected_trade_id_sync(row);
    if (existing) {
      remember_trade_row_id(row, existing);
      return existing;
    }
    let fp = get_trade_row_fingerprint(row);
    // Never restore from weak fingerprints — after counters, a new inbound from
    // the same partner on the same day would reuse the previous trade's id/cache.
    if (!fp || is_weak_trade_row_fingerprint(fp) || trade_row_fp_collisions.has(fp))
      return "";
    let id = trade_row_id_by_fp.get(fp) || "";
    if (!id) return "";
    // Don't restore onto a live row that would collide with another owner.
    let safe =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(id)
        : id;
    let owner = document.querySelector(
      `.trade-row-list .trade-row[nruTradeId="${safe}"], .trade-row-list .trade-row[data-nte-trade-id="${safe}"]`,
    );
    if (owner && owner !== row && owner.isConnected) return "";
    remember_trade_row_id(row, id);
    return id;
  }
  function park_trade_row_control_node(node, trade_id_hint) {
    if (!(node instanceof Element)) return;
    let wraps = [];
    if (node.matches?.(".nte-trade-row-lock-wrap,.nte-trade-row-decline-wrap"))
      wraps.push(node);
    else
      wraps.push(
        ...(node.querySelectorAll?.(
          ".nte-trade-row-lock-wrap,.nte-trade-row-decline-wrap",
        ) || []),
      );
    let hint =
      String(trade_id_hint || "").trim() ||
      (node.classList?.contains("trade-row")
        ? get_selected_trade_id_sync(node)
        : "") ||
      "";
    if (node.classList?.contains("trade-row")) {
      let fp = get_trade_row_fingerprint(node);
      let id = hint || get_selected_trade_id_sync(node);
      if (fp && id && !is_weak_trade_row_fingerprint(fp))
        trade_row_id_by_fp.set(fp, String(id));
    }
    for (let wrap of wraps) {
      let tid =
        String(wrap.dataset.nteTradeId || "").trim() ||
        hint ||
        get_selected_trade_id_sync(trade_row_from_control(wrap)) ||
        "";
      if (!tid) continue;
      wrap.dataset.nteTradeId = tid;
      let parked = trade_row_control_park.get(tid) || {};
      if (wrap.classList.contains("nte-trade-row-lock-wrap")) parked.lock = wrap;
      if (wrap.classList.contains("nte-trade-row-decline-wrap"))
        parked.decline = wrap;
      trade_row_control_park.set(tid, parked);
    }
  }
  function reattach_parked_trade_row_controls(row) {
    if (!(row instanceof Element) || !row.isConnected) return false;
    let trade_id =
      restore_trade_row_id_from_fp(row) || get_selected_trade_id_sync(row);
    if (!trade_id) return false;
    let parked = trade_row_control_park.get(String(trade_id));
    if (!parked) return false;
    let did = false;
    if (parked.lock instanceof Element) {
      add_class_if_missing(row, "nte-trade-row-lock-host");
      if (trade_row_from_control(parked.lock) !== row) {
        if (append_trade_row_control(row, parked.lock)) did = true;
      }
      if (query_trade_row_control(row, ".nte-trade-row-lock-wrap"))
        sync_trade_row_lock_position(row);
    }
    if (parked.decline instanceof Element) {
      add_class_if_missing(row, "nte-trade-row-has-decline");
      if (trade_row_from_control(parked.decline) !== row) {
        if (append_trade_row_control(row, parked.decline)) did = true;
      }
      if (query_trade_row_control(row, ".nte-trade-row-decline-wrap"))
        sync_trade_row_decline_position(row);
    }
    return did;
  }
  function find_live_trade_row_for_id_or_fp(trade_id, fingerprint) {
    let id = String(trade_id || "").trim();
    let fp = String(fingerprint || "").trim();
    let rows = [...document.querySelectorAll(".trade-row-list .trade-row")];
    if (id) {
      let by_id = rows.find(
        (r) => String(get_selected_trade_id_sync(r) || "") === id,
      );
      if (by_id) return by_id;
    }
    if (fp) {
      let by_fp = rows.find((r) => get_trade_row_fingerprint(r) === fp);
      if (by_fp) {
        if (id) remember_trade_row_id(by_fp, id);
        return by_fp;
      }
    }
    return null;
  }
  function ensure_trade_row_list_controls(scope_rows = null) {
    if (!is_trade_row_decline_tab()) return;
    // Full-list / remount lock work freezes Completed→Inbound. Soft mode
    // defers everything until React finishes swapping the list.
    if (trade_category_soft_mode()) return;
    if (!scope_rows && trade_row_mut_observer_paused()) return;
    let rows = scope_rows
      ? [...scope_rows]
      : [...document.querySelectorAll(".trade-row-list .trade-row")];
    // Cap unscoped work if the list is huge mid-hydrate.
    if (!scope_rows && rows.length > 24) rows = rows.slice(0, 24);
    for (let row of rows) {
      if (!row?.isConnected || row.style.display === "none") continue;
      restore_trade_row_id_from_fp(row);
      reattach_parked_trade_row_controls(row);
      // Only (re)mount missing controls — never remove existing ones here.
      if (!trade_row_lock_enabled) {
        query_trade_row_control(row, ".nte-trade-row-lock-wrap")?.remove();
      } else if (!query_trade_row_control(row, ".nte-trade-row-lock-wrap")) {
        let trade_id = get_selected_trade_id_sync(row);
        if (trade_id && locked_trade_ids_loaded)
          mount_trade_row_lock_button_sync(row, trade_id);
        else ensure_trade_row_lock_button(row);
      } else sync_trade_row_lock_position(row);
      if (!trade_row_decline_enabled) continue;
      if (!query_trade_row_control(row, ".nte-trade-row-decline-wrap"))
        ensure_trade_row_decline_button(row);
      else sync_trade_row_decline_position(row);
    }
  }
  let deferred_controls_ensure_timer = 0;
  let deferred_controls_ensure_rows = new Set();
  let deferred_controls_reattach_rows = new Set();
  let deferred_controls_reattach_raf = 0;
  let trade_row_control_storm_hits = 0;
  let trade_row_control_storm_window_start = 0;
  function note_trade_row_control_storm(count) {
    let now = Date.now();
    if (now - trade_row_control_storm_window_start > 800) {
      trade_row_control_storm_window_start = now;
      trade_row_control_storm_hits = 0;
    }
    trade_row_control_storm_hits += Math.max(1, count | 0);
    // Sync reattach during React remount freezes Inbound — soft-pause instead.
    // Keep threshold high so one noisy selected row cannot suppress controls.
    if (trade_row_control_storm_hits >= 120) {
      trade_row_control_storm_hits = 0;
      begin_trade_category_soft_mode(2500);
    }
  }
  function flush_deferred_trade_row_controls_reattach() {
    deferred_controls_reattach_raf = 0;
    if (trade_category_soft_mode() || trade_row_mut_observer_paused()) {
      deferred_controls_reattach_rows.clear();
      return;
    }
    let batch = [...deferred_controls_reattach_rows];
    deferred_controls_reattach_rows.clear();
    let need_ensure = [];
    for (let row of batch) {
      if (!row?.isConnected) continue;
      restore_trade_row_id_from_fp(row);
      reattach_parked_trade_row_controls(row);
      if (
        (trade_row_lock_enabled &&
          !query_trade_row_control(row, ".nte-trade-row-lock-wrap")) ||
        (trade_row_decline_enabled &&
          !query_trade_row_control(row, ".nte-trade-row-decline-wrap"))
      ) {
        need_ensure.push(row);
        deferred_controls_ensure_rows.add(row);
      }
    }
    if (!need_ensure.length && !deferred_controls_ensure_rows.size) return;
    clearTimeout(deferred_controls_ensure_timer);
    deferred_controls_ensure_timer = setTimeout(() => {
      deferred_controls_ensure_timer = 0;
      if (trade_category_soft_mode() || trade_row_mut_observer_paused()) {
        deferred_controls_ensure_rows.clear();
        return;
      }
      let ensure_batch = [...deferred_controls_ensure_rows];
      deferred_controls_ensure_rows.clear();
      if (!ensure_batch.length) return;
      ensure_trade_row_list_controls(ensure_batch.slice(0, 30));
    }, 280);
  }
  function schedule_deferred_trade_row_controls_reattach(rows) {
    // Never reattach inside the MutationObserver turn — that fought React and
    // hard-froze Inbound. Park synchronously; reattach next animation frame.
    let queued = 0;
    for (let row of rows || []) {
      if (!row?.isConnected) continue;
      deferred_controls_reattach_rows.add(row);
      queued++;
    }
    if (!queued && !deferred_controls_reattach_rows.size) return;
    note_trade_row_control_storm(queued);
    if (trade_category_soft_mode() || trade_row_mut_observer_paused()) {
      // Keep the queue — flush after soft/pause ends (dropping it caused flicker).
      return;
    }
    if (deferred_controls_reattach_raf) return;
    deferred_controls_reattach_raf = requestAnimationFrame(() => {
      // One extra frame so React can finish the current remount commit.
      deferred_controls_reattach_raf = requestAnimationFrame(
        flush_deferred_trade_row_controls_reattach,
      );
    });
  }
  function collect_stripped_trade_row_controls(mutations) {
    let rows = new Set();
    for (let mutation of mutations || []) {
      if ("childList" !== mutation.type) continue;
      let target = mutation.target;
      let in_list =
        target instanceof Element &&
        !!(
          target.classList?.contains("trade-row") ||
          target.closest?.(".trade-row-list .trade-row, .trade-row-list")
        );
      if (!in_list) continue;
      let row =
        target instanceof Element && target.classList?.contains("trade-row")
          ? target
          : target?.closest?.(".trade-row");
      for (let node of mutation.removedNodes || []) {
        if (!(node instanceof Element)) continue;
        let had_controls =
          node.matches?.(
            ".nte-trade-row-lock-wrap,.nte-trade-row-decline-wrap,.nte-trade-row-lock,.nte-trade-row-decline",
          ) ||
          !!node.querySelector?.(
            ".nte-trade-row-lock-wrap,.nte-trade-row-decline-wrap",
          );
        if (!had_controls && !node.classList?.contains("trade-row")) continue;
        let hint =
          (node.classList?.contains("trade-row") &&
            get_selected_trade_id_sync(node)) ||
          node.dataset?.nteTradeId ||
          (row && get_selected_trade_id_sync(row)) ||
          "";
        let fp = node.classList?.contains("trade-row")
          ? get_trade_row_fingerprint(node)
          : row
            ? get_trade_row_fingerprint(row)
            : "";
        park_trade_row_control_node(node, hint);
        if (row?.isConnected) rows.add(row);
        let live = find_live_trade_row_for_id_or_fp(hint, fp);
        if (live) rows.add(live);
      }
      for (let node of mutation.addedNodes || []) {
        if (!(node instanceof Element)) continue;
        // Queue only — never sync-reattach here (Inbound remount freeze).
        if (node.classList?.contains("trade-row")) {
          restore_trade_row_id_from_fp(node);
          rows.add(node);
        } else if (node.querySelector?.(".trade-row")) {
          for (let child of node.querySelectorAll(".trade-row")) {
            restore_trade_row_id_from_fp(child);
            rows.add(child);
          }
        }
      }
    }
    return rows;
  }
  function mutation_stripped_trade_row_controls(mutations) {
    return collect_stripped_trade_row_controls(mutations).size > 0;
  }
  function remove_trade_row_lock_buttons(scope = document) {
    for (let wrap of query_all_trade_row_controls(
      ".nte-trade-row-lock-wrap",
      scope,
    )) {
      wrap.remove();
    }
    for (let btn of query_all_trade_row_controls(".nte-trade-row-lock", scope)) {
      btn.remove();
    }
    for (let row of [...scope.querySelectorAll(".trade-row.nte-trade-row-lock-host")]) {
      // The class also marks the shared control mount. Stripping it while a
      // decline button still lives there made every list pass flip it back.
      if (!query_trade_row_control(row, ".nte-trade-row-decline-wrap"))
        row.classList.remove("nte-trade-row-lock-host");
    }
  }
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes[locked_trade_ids_key]) return;
      locked_trade_ids = new Set(
        normalize_locked_trade_ids(changes[locked_trade_ids_key].newValue),
      );
      locked_trade_ids_loaded = true;
      for (let row of document.querySelectorAll(".trade-row-list .trade-row")) {
        let trade_id = get_selected_trade_id_sync(row);
        if (!trade_id) continue;
        update_trade_row_lock_button(
          query_trade_row_control(row, ".nte-trade-row-lock"),
          is_trade_row_locked(trade_id),
        );
        sync_trade_row_decline_lock(row, trade_id);
      }
    });
  } catch {}
  load_locked_trade_ids()
    .then(() => {
      for (let row of document.querySelectorAll(".trade-row-list .trade-row")) {
        let trade_id = get_selected_trade_id_sync(row);
        if (trade_id) sync_trade_row_decline_lock(row, trade_id);
      }
    })
    .catch(() => {});
  let trade_row_mut_observer_paused_until = 0;
  let trade_category_soft_until = 0;
  let trade_category_soft_end_timer = 0;
  let trade_category_soft_settle_obs = null;
  let trade_category_soft_settle_timer = 0;
  let trade_category_soft_tab_poll = 0;
  function pause_trade_row_mut_observer(ms = 1200) {
    trade_row_mut_observer_paused_until = Math.max(
      trade_row_mut_observer_paused_until,
      Date.now() + Math.max(0, ms),
    );
  }
  function trade_row_mut_observer_paused() {
    return Date.now() < trade_row_mut_observer_paused_until;
  }
  function trade_category_soft_mode() {
    return Date.now() < trade_category_soft_until;
  }
  function stop_trade_list_settle_watch() {
    if (trade_category_soft_settle_obs) {
      try {
        trade_category_soft_settle_obs.disconnect();
      } catch {}
      trade_category_soft_settle_obs = null;
    }
    if (trade_category_soft_settle_timer) {
      clearTimeout(trade_category_soft_settle_timer);
      trade_category_soft_settle_timer = 0;
    }
    if (trade_category_soft_tab_poll) {
      clearInterval(trade_category_soft_tab_poll);
      trade_category_soft_tab_poll = 0;
    }
  }
  function finish_trade_category_soft_mode() {
    if (!trade_ui_refresh_muted && !trade_category_soft_until) return;
    trade_category_soft_until = 0;
    trade_row_mut_observer_paused_until = 0;
    stop_trade_list_settle_watch();
    clearTimeout(trade_category_soft_end_timer);
    trade_category_soft_end_timer = 0;
    trade_ui_refresh_muted = false;
    flush_deferred_trade_row_controls_reattach();
    if (L_queued) {
      L_queued = false;
      L();
    }
    schedule_trade_ui_refresh(0, false);
  }
  function start_trade_list_settle_watch() {
    stop_trade_list_settle_watch();
    let start_tab = get_current_trade_tab();
    let start_count = document.querySelectorAll(
      ".trade-row-list .trade-row",
    ).length;
    let seen_swap = false;
    function row_count() {
      return document.querySelectorAll(".trade-row-list .trade-row").length;
    }
    function note_maybe_swapped() {
      if (get_current_trade_tab() !== start_tab || row_count() !== start_count)
        seen_swap = true;
    }
    function try_finish() {
      if (!trade_category_soft_mode()) {
        stop_trade_list_settle_watch();
        return;
      }
      note_maybe_swapped();
      if (!seen_swap) return;
      if (row_count() > 0) {
        finish_trade_category_soft_mode();
        return;
      }
      // Empty tab: URL changed, list stayed empty after a short extra quiet.
      if (get_current_trade_tab() === start_tab) return;
      clearTimeout(trade_category_soft_settle_timer);
      trade_category_soft_settle_timer = setTimeout(() => {
        if (!trade_category_soft_mode()) return;
        finish_trade_category_soft_mode();
      }, 280);
    }
    function bump_quiet(from_mut) {
      if (from_mut) seen_swap = true;
      note_maybe_swapped();
      clearTimeout(trade_category_soft_settle_timer);
      trade_category_soft_settle_timer = setTimeout(try_finish, 160);
    }
    let host =
      document.querySelector(".trade-row-list") ||
      document.getElementById("trade-row-scroll-container") ||
      document.querySelector(".trades-container");
    if (host) {
      trade_category_soft_settle_obs = new MutationObserver(() =>
        bump_quiet(true),
      );
      trade_category_soft_settle_obs.observe(host, {
        childList: true,
        subtree: true,
      });
    }
    trade_category_soft_tab_poll = setInterval(() => {
      if (!trade_category_soft_mode()) {
        stop_trade_list_settle_watch();
        return;
      }
      if (get_current_trade_tab() !== start_tab) {
        clearInterval(trade_category_soft_tab_poll);
        trade_category_soft_tab_poll = 0;
        bump_quiet(true);
      }
    }, 50);
    bump_quiet(false);
  }
  function begin_trade_category_soft_mode(ms = 900) {
    // Already paused for this remount — do not extend the 5s-style hold.
    if (trade_category_soft_mode()) return;
    let hold = Math.max(700, Math.min(1200, Number(ms) || 900));
    trade_category_soft_until = Date.now() + hold;
    pause_trade_row_mut_observer(hold);
    // Suppress full UI refresh loops while React remounts the list.
    trade_ui_refresh_muted = true;
    trade_ui_refresh_pending = false;
    clearTimeout(trade_ui_refresh_timer);
    trade_ui_refresh_timer = 0;
    clearTimeout(trade_ui_refresh_retry_timer);
    trade_ui_refresh_retry_timer = 0;
    clearTimeout(L_missing_values_timer);
    L_missing_values_timer = 0;
    clearTimeout(deferred_controls_ensure_timer);
    deferred_controls_ensure_timer = 0;
    deferred_controls_ensure_rows.clear();
    if (deferred_controls_reattach_raf) {
      try {
        cancelAnimationFrame(deferred_controls_reattach_raf);
      } catch {}
      deferred_controls_reattach_raf = 0;
    }
    // Keep deferred_controls_reattach_rows for flush after soft ends.
    row_fetch_generation++;
    try {
      while (row_fetch_q.length) {
        let item = row_fetch_q.shift();
        try {
          item?.resolve?.(null);
        } catch {}
      }
      while (row_fetch_fast_q.length) {
        let item = row_fetch_fast_q.shift();
        try {
          item?.resolve?.(null);
        } catch {}
      }
      // No row_active_requests reset: in-flight tasks still hold their slots
      // and each releases exactly once, so zeroing here drove it negative.
    } catch {}
    clearTimeout(trade_category_soft_end_timer);
    trade_category_soft_end_timer = setTimeout(() => {
      trade_category_soft_end_timer = 0;
      finish_trade_category_soft_mode();
    }, hold);
    start_trade_list_settle_watch();
  }
  function prime_trade_row_decline() {
    if (trade_row_decline_prime_started) return;
    trade_row_decline_prime_started = true;
    nte_send_message({ type: "trade_row_prepare_decline" }, function () {});
  }
  function prime_trade_row_id(row) {
    if (!row?.isConnected) return;
    if (
      get_selected_trade_id_sync(row) ||
      row.getAttribute("data-nru-row-token")
    )
      return;
    let index = get_trade_row_index(row);
    if (index < 0) return;
    H(row, index).catch(() => {});
  }
  function get_trade_row_index(row) {
    return [...document.querySelectorAll(".trade-row-list .trade-row")].indexOf(
      row,
    );
  }
  function get_trade_row_cached_trade(trade_id, saved_trades = null) {
    let key = String(trade_id || "");
    if (!key) return null;
    let raw =
      get_trade_row_raw_cache_entry(key) ||
      saved_trades?.[key] ||
      saved_trades?.[trade_id];
    if (raw) return set_trade_row_cached_trade(key, raw);
    return row_trade_cache[key] || null;
  }
  async function prewarm_trade_row_detail(row) {
    if (!row?.isConnected) return;
    let trade_id = get_selected_trade_id_sync(row);
    if (!trade_id) {
      prime_trade_row_id(row);
      trade_id = await J(row, 3);
    }
    if (!trade_id) return;
    if (get_trade_row_cached_trade(trade_id) || row_trade_pending[trade_id]) return;
    // During a shared rate-limit pause a slow fetch only holds a slot until the pause ends,
    // and a visible row that wanted the same trade waited with it.
    if ((await get_shared_trade_api_resume_at()) > Date.now()) return;
    await K(trade_id, null, !1, row).catch(() => null);
  }
  let trade_row_detail_prewarm_bound = false;
  function bind_trade_row_detail_prewarm() {
    if (trade_row_detail_prewarm_bound) return;
    trade_row_detail_prewarm_bound = true;
    let handler = (event) => {
      let row =
        event.target instanceof Element
          ? event.target.closest(".trade-row-list .trade-row")
          : null;
      row && prewarm_trade_row_detail(row);
    };
    document.addEventListener("pointerover", handler, true);
    document.addEventListener("mousedown", handler, true);
    document.addEventListener("focusin", handler, true);
  }
  let trade_row_view_prewarm_bound = false;
  let trade_row_view_prewarm_timer = 0;
  let trade_row_view_prewarm_running = false;
  // view prewarm: scheduled -> running -> id-less rows retry at 350 ms (10 per outside trigger) -> idle
  let trade_row_view_prewarm_tries = 0;
  function schedule_trade_row_view_prewarm(delay = 0, retry = false) {
    // A row the page script never stamps used to retry every 350 ms forever.
    if (!retry) trade_row_view_prewarm_tries = 0;
    else if (++trade_row_view_prewarm_tries > 10) return;
    clearTimeout(trade_row_view_prewarm_timer);
    trade_row_view_prewarm_timer = setTimeout(
      run_trade_row_view_prewarm,
      delay,
    );
  }
  async function run_trade_row_view_prewarm() {
    if (trade_row_view_prewarm_running) return;
    trade_row_view_prewarm_running = true;
    try {
      let retry = false;
      let rows = document.querySelectorAll(".trade-row-list .trade-row");
      for (let i = 0; i < rows.length && i < 14; i++) {
        let row = rows[i];
        get_selected_trade_id_sync(row) ||
          ((retry = true), prime_trade_row_id(row));
        prewarm_trade_row_detail(row).catch(() => {});
      }
      retry && schedule_trade_row_view_prewarm(350, true);
    } catch {}
    trade_row_view_prewarm_running = false;
  }
  function bind_trade_row_view_prewarm() {
    if (trade_row_view_prewarm_bound) return;
    trade_row_view_prewarm_bound = true;
    let schedule = () => schedule_trade_row_view_prewarm(80);
    let list = document.querySelector(".trade-row-list");
    let scroll_el = get_trade_list_scroll_element();
    scroll_el?.addEventListener("scroll", schedule, { passive: true });
    list &&
      new MutationObserver(schedule).observe(list, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "nrutradeid"],
      });
    schedule_trade_row_view_prewarm(0);
  }
  async function sync_trade_row_decline_button(row, saved_trades = null) {
    if (!row?.querySelector) return;
    if (!trade_row_decline_enabled || !is_trade_row_decline_tab())
      return void remove_trade_row_decline_button(row);
    prime_trade_row_decline();
    let trade_id = get_selected_trade_id_sync(row);
    if (!trade_id) {
      prime_trade_row_id(row);
      trade_id = await J(row, 3);
    }
    // Keep an existing decline button across refresh/selection — mount once
    // we have a trade id (click path still requires detail cache).
    if (!trade_id) return;
    ensure_trade_row_decline_button(row);
  }
  // One request per trade id; kept until the real response so a retry after
  // the UI timeout cannot send a duplicate decline.
  const trade_row_decline_inflight = new Map();
  async function request_trade_row_decline(trade_id) {
    if (!locked_trade_ids_loaded) await load_locked_trade_ids();
    if (is_trade_row_locked(trade_id)) {
      return {
        ok: false,
        status: 0,
        error: "This trade is locked.",
      };
    }
    let key = String(trade_id || "").trim();
    // The map holds the network promise; each caller races its own UI timeout so a
    // retry while the request is still pending reuses it instead of re-sending.
    let request = trade_row_decline_inflight.get(key);
    if (!request) {
      request = new Promise((resolve) => {
        let settled = false;
        let timer = 0;
        let finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result || { ok: false, status: 0, error: "No response." });
        };
        // Safety net if the background never answers.
        timer = setTimeout(
          () => finish({ ok: false, status: 0, error: "No response." }),
          60000,
        );
        nte_send_message(
          { type: "trade_row_decline", trade_id },
          function (result) {
            finish(result);
          },
        );
      });
      trade_row_decline_inflight.set(key, request);
      request.then(() => {
        if (trade_row_decline_inflight.get(key) === request)
          trade_row_decline_inflight.delete(key);
      });
    }
    let ui_timer = 0;
    let ui_timeout = new Promise((resolve) => {
      ui_timer = setTimeout(
        () =>
          resolve({
            ok: false,
            status: 0,
            error: "Decline timed out. Try again.",
          }),
        15000,
      );
    });
    try {
      return await Promise.race([request, ui_timeout]);
    } finally {
      clearTimeout(ui_timer);
    }
  }
  function sync_trade_row_decline_lock(row, trade_id) {
    let btn = query_trade_row_control(row, ".nte-trade-row-decline");
    if (!btn) return;
    if (btn.dataset.nteState === "pending" || btn.dataset.nteState === "success")
      return;
    let locked = is_trade_row_locked(trade_id);
    btn.classList.toggle("is-locked", locked);
    btn.disabled = locked;
    if (locked) btn.title = "Locked trade";
    else if (btn.dataset.nteState !== "error") btn.removeAttribute("title");
  }
  function set_trade_row_decline_button_state(btn, state, detail = "") {
    if (!btn) return;
    let label = "Decline";
    btn.dataset.nteState = state || "idle";
    btn.classList.remove("is-pending", "is-success", "is-error");
    btn.disabled = false;
    detail ? btn.setAttribute("title", detail) : btn.removeAttribute("title");
    switch (state) {
      case "pending":
        btn.classList.add("is-pending");
        btn.disabled = true;
        label = "...";
        break;
      case "success":
        btn.classList.add("is-success");
        label = "Done";
        break;
      case "error":
        btn.classList.add("is-error");
        label = "Retry";
        break;
    }
    btn.textContent = label;
    if (state === "pending" || state === "success") return;
    let trade_id = btn.parentElement?.dataset?.nteTradeId;
    if (trade_id && is_trade_row_locked(trade_id)) {
      btn.classList.add("is-locked");
      btn.disabled = true;
      btn.title = "Locked trade";
    }
  }
  function get_adjacent_trade_row(row) {
    let next = row?.nextElementSibling;
    while (next) {
      if (
        next.classList?.contains("trade-row") &&
        "none" !== next.style.display
      )
        return next;
      next = next.nextElementSibling;
    }
    let prev = row?.previousElementSibling;
    while (prev) {
      if (
        prev.classList?.contains("trade-row") &&
        "none" !== prev.style.display
      )
        return prev;
      prev = prev.previousElementSibling;
    }
    return null;
  }
  function remove_trade_row_after_decline(row, trade_id) {
    if (!row) return;
    let next_row = row.classList.contains("selected")
      ? get_adjacent_trade_row(row)
      : null;
    if (trade_id) {
      delete row_trade_cache[trade_id];
      delete row_trade_pending[trade_id];
    }
    row.classList.remove("selected", "nte-trade-row-has-decline");
    row.dataset.nteDeclinedHidden = "1";
    row.style.pointerEvents = "none";
    row.style.transition = "opacity .12s ease";
    row.style.opacity = "0";
    row.style.transform = "";
    row.style.overflow = "hidden";
    row.style.height = "0";
    row.style.minHeight = "0";
    row.style.margin = "0";
    row.style.paddingTop = "0";
    row.style.paddingBottom = "0";
    row.style.border = "0";
    row.style.display = "none";
    // Don't row.remove() — React owns the list and throws removeChild if we
    // detach nodes it still expects. Hide only; Roblox refresh cleans up.
    setTimeout(() => {
      if (next_row?.isConnected) {
        try {
          next_row.click();
        } catch {}
      }
      apply_trade_list_filter();
      L();
    }, 30);
  }
  function sync_trade_row_decline_position(row) {
    if (!row?.querySelector) return;
    let wrap = query_trade_row_control(row, ".nte-trade-row-decline-wrap");
    if (!wrap) return;
    let box = row.querySelector(".tradeListValuesBox");
    let summary_width = box
      ? Math.ceil(box.getBoundingClientRect().width || box.offsetWidth || 0)
      : 0;
    let gap = summary_width > 0 ? 6 : 8;
    let right = summary_width > 0 ? `${summary_width + gap}px` : `${gap}px`;
    if (wrap.style.right !== right) wrap.style.right = right;
    if (wrap.style.bottom !== "6px") wrap.style.bottom = "6px";
    sync_trade_row_lock_position(row);
  }
  function ensure_trade_row_decline_button(row) {
    if (!row?.querySelector) return;
    let trade_id =
      restore_trade_row_id_from_fp(row) || get_selected_trade_id_sync(row);
    let wrap = query_trade_row_control(row, ".nte-trade-row-decline-wrap");
    // One button per row: a second wrap (left in the row's light DOM) showed as a
    // "Decline" stuck behind the value box.
    if (row.classList?.contains("trade-row"))
      for (let extra of query_all_trade_row_controls(".nte-trade-row-decline-wrap", row)) {
        if (extra === wrap) continue;
        // The row observer parks and re-attaches removed wraps (collect_stripped_trade_row_controls):
        // unmark this one and drop its park slot first, or it comes straight back.
        let parked = trade_row_control_park.get(String(extra.dataset.nteTradeId || ""));
        if (parked?.decline === extra) delete parked.decline;
        extra.className = "";
        extra.remove();
      }
    if (!trade_row_decline_enabled || !is_trade_row_decline_tab()) {
      remove_trade_row_decline_button(row);
      return;
    }
    if (!trade_id) return;
    let parked = trade_row_control_park.get(String(trade_id));
    // Always restore a parked/existing button even if detail cache is briefly
    // missing — requiring cache here left a visible flicker gap on some rows.
    if (!wrap && parked?.decline instanceof Element) {
      wrap = parked.decline;
      if (!append_trade_row_control(row, wrap)) wrap = null;
    }
    if (wrap) {
      remember_trade_row_id(row, trade_id);
      add_class_if_missing(row, "nte-trade-row-has-decline");
      append_trade_row_control(row, wrap);
      wrap.dataset.nteTradeId = String(trade_id);
      park_trade_row_control_node(wrap, trade_id);
      sync_trade_row_decline_lock(row, trade_id);
      sync_trade_row_decline_position(row);
      return;
    }
    // Create as soon as we have a trade id. Click handler still guards on cache.
    remember_trade_row_id(row, trade_id);
    prime_trade_row_decline();
    add_class_if_missing(row, "nte-trade-row-has-decline");
    wrap = document.createElement("div");
    wrap.className = "nte-trade-row-decline-wrap";
    append_trade_row_control(row, wrap);
    wrap.dataset.nteTradeId = String(trade_id);
    park_trade_row_control_node(wrap, trade_id);
    let btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nte-trade-row-decline";
    for (let ev of [
      "click",
      "mousedown",
      "mouseup",
      "pointerdown",
      "pointerup",
      "touchstart",
      "touchend",
      "dblclick",
    ]) {
      btn.addEventListener(ev, (event) => {
        event.stopPropagation();
      });
    }
    btn.addEventListener("click", async (event) => {
      event.preventDefault();
      let current_row = trade_row_from_control(btn);
      let locked_id =
        wrap.dataset.nteTradeId || get_selected_trade_id_sync(current_row);
      if (!locked_trade_ids_loaded) await load_locked_trade_ids();
      if (is_trade_row_locked(locked_id)) {
        sync_trade_row_decline_lock(current_row, locked_id);
        return;
      }
      if (!current_row?.isConnected || btn.disabled) return;
      set_trade_row_decline_button_state(btn, "pending");
      let trade_id = get_selected_trade_id_sync(current_row);
      if (!trade_id || !get_trade_row_cached_trade(trade_id)) {
        set_trade_row_decline_button_state(
          btn,
          "error",
          "Trade data is not ready yet.",
        );
        setTimeout(() => {
          btn.isConnected && set_trade_row_decline_button_state(btn, "idle");
        }, 1800);
        return;
      }
      let result = await request_trade_row_decline(trade_id);
      if (result?.ok) {
        set_trade_row_decline_button_state(btn, "success");
        remove_trade_row_after_decline(current_row, trade_id);
        return;
      }
      set_trade_row_decline_button_state(
        btn,
        "error",
        result?.error || "Decline failed.",
      );
      setTimeout(() => {
        btn.isConnected && set_trade_row_decline_button_state(btn, "idle");
      }, 1800);
    });
    wrap.appendChild(btn);
    set_trade_row_decline_button_state(btn, "idle");
    sync_trade_row_decline_lock(row, trade_id);
    sync_trade_row_decline_position(row);
  }
  let L_running = false,
    L_queued = false,
    L_missing_values_timer = 0,
    // Whether the last L pass could show value boxes at all; with values
    // off no row ever gets one, so "missing" rows must not re-run L.
    L_values_shown = true;
  function count_visible_rows_missing_value_summaries() {
    if (!L_values_shown) return 0;
    let rows = filter_trade_rows_in_viewport(
      [...document.querySelectorAll(".trade-row-list .trade-row")],
    );
    let missing = 0;
    for (let row of rows) {
      if (!(row instanceof HTMLElement)) continue;
      if (row.style.display === "none") continue;
      if (
        !row.querySelector(".tradeListValuesBox") &&
        trade_row_rescan_wanted(row)
      )
        missing++;
    }
    return missing;
  }
  function schedule_missing_value_summaries_retry(delay = 700) {
    clearTimeout(L_missing_values_timer);
    L_missing_values_timer = setTimeout(() => {
      L_missing_values_timer = 0;
      if (document.hidden) return;
      if (trade_row_mut_observer_paused()) {
        schedule_missing_value_summaries_retry(400);
        return;
      }
      if (count_visible_rows_missing_value_summaries() > 0) L();
    }, Math.max(150, delay));
  }
  function read_boot_trade_list_payload() {
    try {
      let el = document.getElementById("nru-trade-list-boot");
      if (!el) return null;
      let raw = el.textContent || "";
      if (!raw) return null;
      let data = JSON.parse(raw);
      if (!data || !Array.isArray(data.trades)) return null;
      return data;
    } catch {
      return null;
    }
  }
  function ingest_trade_list_payload(type, raw_trades) {
    if (!type || !Array.isArray(raw_trades) || !raw_trades.length) return 0;
    let tab = String(type || "").toLowerCase();
    let mapped = [];
    for (let t of raw_trades) {
      let id = t?.id ?? t?.tradeId;
      if (null == id || "" === id) continue;
      mapped.push({ id: String(id), status: t.status, listTrade: t });
      remember_trade_created_at(id, t?.created);
    }
    if (!mapped.length) return 0;
    let now = Date.now();
    if (
      trade_list_id_cache.tab === tab &&
      trade_list_id_cache.trades.length &&
      now - trade_list_id_cache.at < 20000
    ) {
      let seen = new Set(trade_list_id_cache.trades.map((t) => String(t.id)));
      for (let t of mapped) {
        if (seen.has(String(t.id))) continue;
        trade_list_id_cache.trades.push(t);
        seen.add(String(t.id));
      }
      trade_list_id_cache.at = now;
    } else {
      trade_list_id_cache = { tab, at: now, trades: mapped };
    }
    return apply_trade_list_ids_to_rows(trade_list_id_cache.trades);
  }
  function apply_trade_list_ids_to_rows(trades) {
    if (!Array.isArray(trades) || !trades.length) return 0;
    let rows = [
      ...document.querySelectorAll(".trade-row-list .trade-row, .trade-row"),
    ];
    if (!rows.length) return 0;
    let unused = trades.slice();
    let assigned = 0;
    for (let row of rows) {
      let existing = row.getAttribute("nruTradeId");
      let provisional = row.getAttribute("data-nru-index-assigned") === "1";
      let user_id = get_trade_row_partner_user_id(row);
      // Re-resolve provisional index stamps once partner links hydrate.
      if (existing && provisional && user_id > 0) {
        row.removeAttribute("nruTradeId");
        row.removeAttribute("data-nte-trade-id");
        row.removeAttribute("data-nru-index-assigned");
        existing = "";
      }
      if (existing) {
        let keep = String(existing);
        remember_trade_row_id(row, keep);
        unused = unused.filter((t) => String(t.id) !== keep);
        continue;
      }
      restore_trade_row_id_from_fp(row);
      if (row.getAttribute("nruTradeId")) {
        assigned++;
        let keep = String(row.getAttribute("nruTradeId"));
        unused = unused.filter((t) => String(t.id) !== keep);
        continue;
      }
      if (!(user_id > 0)) continue;
      let idx = unused.findIndex(
        (t) => trade_list_entry_user_id(t) === user_id,
      );
      if (idx < 0) continue;
      let hit = unused.splice(idx, 1)[0];
      remember_trade_row_id(row, hit.id);
      row.removeAttribute("data-nru-index-assigned");
      let created = hit.listTrade?.created || hit.created;
      let time = created ? Date.parse(created) : 0;
      if (Number.isFinite(time) && time > 0)
        row.setAttribute("data-nte-trade-time", String(time));
      row.removeAttribute("data-nru-row-token");
      assigned++;
    }
    // First paint sometimes has rows before /users/ links hydrate. When the
    // list order still matches DOM order, stamp provisional IDs by index so
    // values can mount immediately; later passes re-check via user id.
    let still_missing = rows.filter((row) => !row.getAttribute("nruTradeId"));
    if (
      still_missing.length &&
      unused.length &&
      still_missing.every((row) => !(get_trade_row_partner_user_id(row) > 0))
    ) {
      let n = Math.min(still_missing.length, unused.length);
      for (let i = 0; i < n; i++) {
        let hit = unused[i];
        let row = still_missing[i];
        remember_trade_row_id(row, hit.id);
        row.setAttribute("data-nru-index-assigned", "1");
        let created = hit.listTrade?.created || hit.created;
        let time = created ? Date.parse(created) : 0;
        if (Number.isFinite(time) && time > 0)
          row.setAttribute("data-nte-trade-time", String(time));
        row.removeAttribute("data-nru-row-token");
        assigned++;
      }
    }
    return assigned;
  }
  function get_trade_list_data_fast(timeout_ms = 700) {
    return new Promise((resolve) => {
      let done = false;
      let finish = (value) => {
        if (done) return;
        done = true;
        resolve(value || {});
      };
      try {
        nte_send_message("getTradeListData", (data) => finish(data || {}));
      } catch {
        finish({});
        return;
      }
      setTimeout(() => finish({}), Math.max(200, timeout_ms));
    });
  }
  // Trade row dates: Roblox's "11/11/2026" reads "8 hours ago" for trades under 30 days old,
  // with the exact time in the tooltip. Only the existing text node's value changes, so Roblox's
  // own re-render just puts the date back until the next pass.
  const relative_trade_times_option_name = "Relative Trade Times";
  const trade_row_relative_max_days = 30;
  let trade_created_at_by_id = new Map();
  let trade_row_age_timer = 0;
  function remember_trade_created_at(id, created) {
    let time = Date.parse(created || "");
    if (!(time > 0)) return;
    trade_created_at_by_id.set(String(id), time);
    if (trade_created_at_by_id.size > 2000)
      trade_created_at_by_id.delete(trade_created_at_by_id.keys().next().value);
  }
  // Roblox's own date for a row, also while it reads "8 hours ago" (row fingerprints, Quick Proof).
  function trade_row_date_text(row) {
    let el = row?.querySelector?.(".trade-sent-date");
    if (!el) return "";
    let text = el.textContent || "";
    return el.hasAttribute("data-nte-date") && text === el.getAttribute("data-nte-shown")
      ? el.getAttribute("data-nte-date") || ""
      : text;
  }
  function format_trade_row_age(ms) {
    let minutes = Math.floor(Math.max(0, ms) / 60000);
    if (minutes < 1) return "Just now";
    if (minutes < 60) return `${minutes} min ago`;
    let hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} ${1 === hours ? "hour" : "hours"} ago`;
    let days = Math.floor(hours / 24);
    return `${days} ${1 === days ? "day" : "days"} ago`;
  }
  async function sync_trade_row_relative_times() {
    let on;
    try {
      on = false !== (await c.getOption(relative_trade_times_option_name));
    } catch {
      return;
    }
    let now = Date.now();
    for (let row of document.querySelectorAll(".trade-row")) {
      let date_el = row.querySelector(".trade-sent-date");
      let text = date_el?.firstChild;
      if (!text || 3 !== text.nodeType) continue;
      // By trade id first: a reused row can keep an older trade's time attribute.
      let time =
        trade_created_at_by_id.get(row.getAttribute("nruTradeId") || "") ||
        Number(row.getAttribute("data-nte-trade-time")) ||
        0;
      let relative =
        on && time > 0 && now - time < trade_row_relative_max_days * 86400000;
      // Roblox may have put its date back; remember whatever it shows now.
      if (!date_el.hasAttribute("data-nte-date") || text.nodeValue !== date_el.getAttribute("data-nte-shown"))
        date_el.setAttribute("data-nte-date", text.nodeValue);
      let next = relative ? format_trade_row_age(now - time) : date_el.getAttribute("data-nte-date");
      if (text.nodeValue !== next) text.nodeValue = next;
      set_attr_if_changed(date_el, "data-nte-shown", next);
      // Keep any tooltip another extension put there; put it back when the date returns.
      if (relative) {
        if (!date_el.hasAttribute("data-nte-title"))
          date_el.setAttribute("data-nte-title", date_el.getAttribute("title") || "");
        set_attr_if_changed(date_el, "title", new Date(time).toLocaleString());
      } else if (date_el.hasAttribute("data-nte-title")) {
        let previous = date_el.getAttribute("data-nte-title");
        if (previous) date_el.setAttribute("title", previous);
        else date_el.removeAttribute("title");
        date_el.removeAttribute("data-nte-title");
      }
    }
    let keep_ticking = on && !!document.querySelector(".trade-row");
    if (keep_ticking && !trade_row_age_timer)
      trade_row_age_timer = setInterval(() => {
        // A reloaded extension leaves this page's copy behind; stop instead of failing every minute.
        if (!nte_extension_alive()) {
          clearInterval(trade_row_age_timer);
          trade_row_age_timer = 0;
          return;
        }
        if (!document.hidden) void sync_trade_row_relative_times();
      }, 60000);
    else if (!keep_ticking && trade_row_age_timer) {
      clearInterval(trade_row_age_timer);
      trade_row_age_timer = 0;
    }
  }
  async function L() {
    if (trade_page_should_skip_hidden()) return;
    if (trade_category_soft_mode()) {
      L_queued = true;
      return;
    }
    if (L_running) {
      L_queued = true;
      return;
    }
    L_running = true;
    try {
      await L_inner();
    } finally {
      void sync_trade_row_relative_times();
      L_running = false;
      if (L_queued) {
        L_queued = false;
        if (!trade_category_soft_mode()) L();
        else L_queued = true;
      }
    }
  }
  async function L_inner() {
    await post_tax_filter_ready;
    // Rows painted before item data loads would keep "0 0" boxes for good.
    let e =
      c.isRolimonsDataReady() && (await c.getOption("Values on Trade Lists"));
    L_values_shown = !!e;
    let show_partner_value = await c.getOption(
      partner_value_on_trade_lists_option_name,
    );
    trade_row_decline_enabled =
      false !== (await c.getOption("Show Quick Decline Button"));
    trade_row_lock_enabled =
      false !== (await c.getOption("Show Trade Lock Button"));
    let quick_decline_tab =
      trade_row_decline_enabled && is_trade_row_decline_tab();
    quick_decline_tab && prime_trade_row_decline();
    if (!is_trade_row_decline_tab()) remove_trade_row_lock_buttons();
    else {
      if (!trade_row_lock_enabled) remove_trade_row_lock_buttons();
      ensure_trade_row_list_controls();
    }
    document.getElementById("nteTradeListFilter") ||
      ensure_trade_list_filter_ui() ||
      document.getElementById("nteTradeListFilterEmpty")?.remove();
    bind_trade_list_scroll_refresh();
    bind_trade_focus_selected_observer();
    bind_trade_row_detail_prewarm();
    bind_trade_row_view_prewarm();
    schedule_trade_row_view_prewarm(0);
    apply_trade_list_filter();
    if (!query_trade_list_rows().length) {
      schedule_missing_value_summaries_retry(180);
      return;
    }
    if (!show_partner_value) remove_trade_row_partner_values();
    e ||
      (function () {
        for (let e of document.querySelectorAll(".tradeListValuesBox"))
          e.parentElement.parentElement.parentElement.removeAttribute(
            "nruTradeId",
          ),
            e.remove();
      })();
    if (!e && !show_partner_value && "all" === trade_filter_state.value && !trade_search_q) {
      let saved_trades = quick_decline_tab
        ? (await get_trade_list_data_fast(900)) || {}
        : null;
      let pl = await c.getOption("Add User Profile Links");
      let rows = get_trade_rows_for_processing();
      if (pl) {
        for (let row of rows) ensure_trade_row_rolimons_link(row);
        c.initTooltips();
      } else remove_trade_row_rolimons_links();
      if (quick_decline_tab) {
        await Promise.all(
          rows.map((row) => sync_trade_row_decline_button(row, saved_trades)),
        );
      } else remove_trade_row_decline_buttons();
      if (is_trade_row_decline_tab()) {
        await Promise.all(rows.map((row) => ensure_trade_row_lock_button(row)));
      }
      apply_trade_list_filter();
      schedule_trade_list_filter_backfill();
      return;
    }

    // Prefer IDs from Roblox's own list fetch (MAIN-world patch) — no extra
    // trades API call and no rate-limit queue stall on first paint.
    let boot_list = read_boot_trade_list_payload();
    if (boot_list?.type) ingest_trade_list_payload(boot_list.type, boot_list.trades);

    // Fast path: mount visible values immediately. Do not await list ID
    // assignment first — rate-limit waits / extra list GETs were delaying
    // first paint until a tab switch re-ran L.
    let id_fast = ensure_trade_row_ids_from_api({
      max_extra_pages: 0,
      urgent: true,
    });
    let r = await get_trade_list_data_fast(500);
    // Give ID assign a brief head start, then mount whether or not it finished.
    await Promise.race([id_fast, U(200)]);

    let show_profile_links = await c.getOption("Add User Profile Links");
    if (!show_profile_links) remove_trade_row_rolimons_links();
    if (!quick_decline_tab) remove_trade_row_decline_buttons();

    async function mount_row_values(t, n) {
      if (!t?.isConnected) return;
      show_profile_links && ensure_trade_row_rolimons_link(t);
      let a =
        t.getAttribute("nruTradeId") ||
        restore_trade_row_id_from_fp(t) ||
        "";
      if (!a) {
        await H(t, n);
        a = (await J(t, 6)) || "";
      }
      if (!a) {
        await Promise.race([
          ensure_trade_row_ids_from_api({ max_extra_pages: 0, urgent: true }),
          U(900),
        ]);
        a = t.getAttribute("nruTradeId") || "";
      }
      if (!a) {
        if (show_partner_value) void sync_trade_row_partner_value(t, true);
        return;
      }
      if (is_trade_row_decline_tab()) mount_trade_row_lock_button_sync(t, a);
      if (quick_decline_tab) ensure_trade_row_decline_button(t);
      // Cap wait so one stalled detail fetch cannot block the whole list pass.
      let l = await Promise.race([
        K(a, r, !0, t),
        U(4500).then(() => row_trade_cache[a] || null),
      ]);
      // Re-ensure after detail resolves (id/fp may have corrected).
      if (is_trade_row_decline_tab()) mount_trade_row_lock_button_sync(t, a);
      if (quick_decline_tab) ensure_trade_row_decline_button(t);
      if (!l?.offers?.[0] || !l?.offers?.[1] || !t.isConnected) {
        if (show_partner_value && t.isConnected)
          void sync_trade_row_partner_value(t, true);
        return;
      }
      let s = get_trade_row_filter_metrics(l);
      set_trade_row_filter_metrics(t, s);
      let all_trade_items = [...X(l.offers[0]), ...X(l.offers[1])];
      let item_names_arr = all_trade_items
        .map((it) => V(it))
        .filter(Boolean);
      set_attr_if_changed(t, "data-nte-trade-item-names", item_names_arr.join("|"));
      let d = X(l.offers[0]),
        u = X(l.offers[1]);
      let o = 0,
        i = 0;
      for (let e = 0; e < d.length; e++) {
        let t = d[e];
        o += c.getValueOrRAP(
          get_trade_row_item_id(t),
          V(t),
          t?.recentAveragePrice,
        );
      }
      o += l.offers[0]?.robux || 0;
      for (let e = 0; e < u.length; e++) {
        let t = u[e];
        i += c.getValueOrRAP(
          get_trade_row_item_id(t),
          V(t),
          t?.recentAveragePrice,
        );
      }
      if (((i += get_received_robux_for_list(l.offers[1]?.robux)), !e)) {
        t.querySelector(".tradeListValuesBox")?.remove();
        if (quick_decline_tab) sync_trade_row_decline_position(t);
        else if (is_trade_row_decline_tab()) sync_trade_row_lock_position(t);
        if (show_partner_value) void sync_trade_row_partner_value(t, true);
        return;
      }
      let trade_delta = i - o,
        list_sig = `${o}|${i}|${trade_profit_colorblind_mode ? 1 : 0}|${post_tax_filter_enabled ? 1 : 0}`;
      let existing_box = t.querySelector(".tradeListValuesBox");
      if (existing_box?.dataset?.nteListSig === list_sig) {
        if (is_trade_row_decline_tab())
          mount_trade_row_lock_button_sync(t, a);
        if (quick_decline_tab) ensure_trade_row_decline_button(t);
        else if (is_trade_row_decline_tab()) sync_trade_row_lock_position(t);
        if (show_partner_value) void sync_trade_row_partner_value(t, true);
        return;
      }
      existing_box?.remove();
      let state = get_trade_profit_state_meta(trade_delta),
        palette = get_trade_profit_palette(),
        glow_color = state.equal
          ? palette.list_even_color
          : state.win
            ? palette.list_gain_color
            : palette.list_loss_color,
        glow_fill = state.equal
          ? palette.list_even_fill
          : state.win
            ? palette.list_gain_fill
            : palette.list_loss_fill;
      let box = document.createElement("div");
      box.className = "tradeListValuesBox";
      box.dataset.nteListSig = list_sig;
      box.style.height = "60%";
      box.style.padding = "2px";
      box.style.zIndex = "0";
      box.style.borderTopLeftRadius = "8px";
      box.style.overflow = "visible";
      box.style.position = "absolute";
      box.style.bottom = "0";
      box.style.right = "0";
      let glow = document.createElement("div");
      glow.className = "glowBar";
      glow.style.marginTop = "2%";
      glow.style.marginLeft = "3%";
      glow.style.height = "90%";
      glow.style.width = "15px";
      glow.style.cssFloat = "left";
      glow.style.backgroundColor = glow_color;
      glow.style.backgroundImage = glow_fill;
      glow.style.borderTopLeftRadius = "8px";
      let rap = document.createElement("div");
      rap.className = "rapElement";
      rap.style.fontFamily =
        "HCo Gotham SSm, Helvetica Neue, Helvetica, Arial, Lucida Grande, sans-serif";
      rap.style.fontWeight = "bold";
      rap.style.fontSize = "15px";
      rap.style.lineHeight = trade_profit_colorblind_mode ? "1.3" : "1.5";
      rap.style.color = "rgb(255, 255, 255)";
      rap.style.zIndex = "1001";
      rap.style.marginLeft = "25px";
      rap.style.paddingRight = "3px";
      rap.style.fontVariantNumeric = "tabular-nums";
      rap.style.textShadow = "0 1px 2px rgba(0,0,0,0.35)";
      let span1 = document.createElement("span");
      span1.className = "amount-1 text-robux";
      span1.textContent = c.commafy(o);
      let hr = document.createElement("hr");
      hr.style.cssFloat = "right";
      hr.style.width = "80%";
      // Visible on dark and light rows; separates your side from theirs.
      hr.style.backgroundColor = "rgba(128, 128, 128, 0.5)";
      hr.style.height = "2px";
      hr.style.border = "0px";
      hr.style.margin = "0px";
      hr.style.borderRadius = "1px";
      let span2 = document.createElement("span");
      span2.className = "amount-2 text-robux";
      span2.textContent = c.commafy(i);
      if (trade_profit_colorblind_mode) {
        let status = document.createElement("div");
        status.className = "tradeListState";
        status.textContent = state.label.toUpperCase();
        status.style.fontSize = "10px";
        status.style.fontWeight = "800";
        status.style.letterSpacing = "0.08em";
        status.style.lineHeight = "1";
        status.style.marginBottom = "2px";
        status.style.color = state.equal
          ? palette.list_even_label
          : state.win
            ? palette.list_gain_label
            : palette.list_loss_label;
        rap.append(status);
      }
      rap.append(span1, document.createElement("br"), hr, span2);
      box.append(glow, rap);
      let m = Z(t);
      m &&
        !t.querySelector(".tradeListValuesBox") &&
        (m === t &&
          !m.dataset.ntePositionFixed &&
          ((m.dataset.ntePositionFixed = "1"),
          (m.style.position = "relative")),
        m.appendChild(box));
      // Values sig updates fingerprint — re-ensure so this row keeps its own
      // controls instead of sharing a collided park slot with another trade.
      remember_trade_row_id(t, a);
      if (is_trade_row_decline_tab()) mount_trade_row_lock_button_sync(t, a);
      if (quick_decline_tab) ensure_trade_row_decline_button(t);
      else if (is_trade_row_decline_tab()) sync_trade_row_lock_position(t);
      if (show_partner_value) void sync_trade_row_partner_value(t, true);
    }

    async function mount_rows(rows) {
      let list = sort_trade_rows_by_viewport_priority(rows || []);
      if (!list.length) return;
      let cursor = 0;
      let workers = Math.min(4, list.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (cursor < list.length) {
            let idx = cursor++;
            try {
              await mount_row_values(list[idx], idx);
            } catch {}
          }
        }),
      );
    }

    r || (r = {});
    let rows_to_mount = get_trade_rows_for_processing();
    if (show_partner_value)
      prefetch_trade_row_partner_values(rows_to_mount, true);
    // Prefetch after first paint so it does not starve visible value mounts.
    await mount_rows(rows_to_mount);
    get_current_trade_tab() !== "completed" && prefetch_uncached_trades(r);
    apply_trade_list_filter();
    schedule_trade_list_filter_backfill();
    show_profile_links && c.initTooltips();
    schedule_missing_value_summaries_retry(500);

    // Backfill IDs beyond the first page without blocking first paint.
    ensure_trade_row_ids_from_api({ max_extra_pages: 5 }).then(() => {
      if (trade_row_mut_observer_paused()) return;
      if (count_visible_rows_missing_value_summaries() > 0) L();
    });
  }
  let prefetch_running = false,
    prefetch_last_tab = null,
    prefetch_last_time = 0,
    prefetch_list_signature = null,
    prefetch_full_scan_clear = false,
    bg_fetch_running = false,
    bg_fetch_abort = false,
    bg_fetch_token = 0;
  const bg_fetch_max = 2000,
    bg_fetch_pages = 20;

  function get_current_trade_tab() {
    let path = window.location.pathname || "";
    if (/\/trades\/\d+\/counter/i.test(path)) return "counter";
    if (/\/users\/\d+\/trade/i.test(path)) return "send";
    let tab = new URLSearchParams(window.location.search).get("tab") || "";
    let mapped = {
      inbound: "inbound",
      outbound: "outbound",
      completed: "completed",
      inactive: "inactive",
    }[tab.toLowerCase()];
    if (mapped) return mapped;
    let pressed = get_trade_filter_chip_buttons().find(
      (btn) => btn.getAttribute("aria-pressed") === "true",
    );
    return tab_from_chip_label(trade_chip_label(pressed)) || "inbound";
  }

  let trade_list_id_cache = { tab: null, at: 0, trades: [] };
  let ensure_trade_row_ids_inflight = null;
  let ensure_trade_row_ids_inflight_extra = 0;
  let ensure_trade_row_ids_want_urgent = false;

  try {
    document.addEventListener("nru_trade_list_network_result", (event) => {
      let raw = event?.detail;
      let detail = raw;
      if (typeof raw === "string") {
        try {
          detail = JSON.parse(raw);
        } catch {
          detail = null;
        }
      }
      if (!detail || !Array.isArray(detail.trades)) return;
      let type = String(detail.type || "").toLowerCase();
      if (!type) return;
      let assigned = ingest_trade_list_payload(type, detail.trades);
      apply_trade_list_filter();
      if (assigned > 0 && count_visible_rows_missing_value_summaries() > 0) {
        schedule_missing_value_summaries_retry(120);
      }
    });
  } catch {}

  function get_trade_row_partner_user_id(row) {
    if (!row?.querySelector) return 0;
    let href =
      row.querySelector(".avatar-card-link")?.getAttribute("href") ||
      row.querySelector('a[href*="/users/"]')?.getAttribute("href") ||
      "";
    let m = String(href).match(/\/users\/(\d+)/);
    return m ? Number(m[1]) || 0 : 0;
  }

  function trade_list_entry_user_id(entry) {
    let user =
      entry?.listTrade?.user ||
      entry?.listTrade?.userPresence ||
      entry?.user ||
      null;
    return Number(user?.id || user?.userId || 0) || 0;
  }

  async function ensure_trade_row_ids_from_api(opts = {}) {
    let max_extra_pages = Math.max(
      0,
      Number(opts.max_extra_pages ?? 5) || 0,
    );
    let urgent = !!opts.urgent;
    if (ensure_trade_row_ids_inflight) {
      ensure_trade_row_ids_inflight_extra = Math.max(
        ensure_trade_row_ids_inflight_extra,
        max_extra_pages,
      );
      if (urgent) ensure_trade_row_ids_want_urgent = true;
      return ensure_trade_row_ids_inflight;
    }
    ensure_trade_row_ids_inflight_extra = max_extra_pages;
    ensure_trade_row_ids_want_urgent = urgent;
    ensure_trade_row_ids_inflight = (async () => {
      try {
        await ensure_trade_row_ids_from_api_inner({
          max_extra_pages: ensure_trade_row_ids_inflight_extra,
          urgent: ensure_trade_row_ids_want_urgent,
        });
      } finally {
        ensure_trade_row_ids_inflight = null;
        ensure_trade_row_ids_inflight_extra = 0;
        ensure_trade_row_ids_want_urgent = false;
      }
    })();
    return ensure_trade_row_ids_inflight;
  }

  async function ensure_trade_row_ids_from_api_inner(opts = {}) {
    try {
      let max_extra_pages = Math.max(
        0,
        Number(opts.max_extra_pages ?? 5) || 0,
      );
      let urgent = !!opts.urgent;
      let rows = [
        ...document.querySelectorAll(".trade-row-list .trade-row, .trade-row"),
      ];
      if (!rows.length) return;
      let missing = rows.filter((row) => !row.getAttribute("nruTradeId"));
      if (!missing.length) return;

      let tab = get_current_trade_tab();
      let now = Date.now();
      if (
        trade_list_id_cache.tab !== tab ||
        now - trade_list_id_cache.at > 20000 ||
        !trade_list_id_cache.trades.length
      ) {
        let all = [];
        let page = await fetch_trade_list_page(tab, "", {
          urgent: urgent || ensure_trade_row_ids_want_urgent,
        });
        if (page?.trades?.length) all = page.trades.slice();
        let cursor = page?.nextCursor || "";
        // Pull extra pages while visible rows still outnumber known IDs.
        for (
          let i = 0;
          i < max_extra_pages &&
          cursor &&
          all.length < Math.max(100, rows.length + 20);
          i++
        ) {
          let next = await fetch_trade_list_page(tab, cursor, { urgent: false });
          if (!next?.trades?.length) break;
          all = all.concat(next.trades);
          cursor = next.nextCursor || "";
          if (!cursor) break;
        }
        trade_list_id_cache = { tab, at: now, trades: all };
      }

      apply_trade_list_ids_to_rows(trade_list_id_cache.trades);
    } catch (err) {
      console.debug("NTE trade row id assign failed", err);
    }
  }

  function is_trade_list_page() {
    let path = window.location.pathname.toLowerCase().replace(/\/+$/, "");
    return (
      path === "/trades" || /^\/[a-z]{2}(?:-[a-z]{2})?\/trades$/.test(path)
    );
  }

  function build_trade_list_signature(type, trades) {
    if (!trades.length) return `${type}|empty`;
    return `${type}|${trades[0].id}|${trades.length}|${trades[trades.length - 1].id}`;
  }

  function trade_ids_all_cached(trades, cached) {
    return trades.every((t) => t.id in cached || row_trade_cache[t.id]);
  }

  async function fetch_trade_list_page(type, cursor = "", opts = {}) {
    if (!is_trade_list_page() || get_current_trade_tab() !== type) return null;
    let url = `https://trades.roblox.com/v1/trades/${type}?limit=100&sortOrder=Desc`;
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    let init = { credentials: "include" };
    // Urgent path skips the shared rate-limit queue so first-paint ID assign
    // is not blocked by an old resume timer from earlier browsing.
    let resp = opts.urgent
      ? await fetch_trade_api_with_timeout(url, init)
      : await fetch_trade_api(url, init);
    if (!resp.ok) return null;
    let data = await resp.json();
    let trades = [];
    for (let t of data.data || []) {
      trades.push({ id: String(t.id), status: t.status, listTrade: t });
    }
    return { trades, nextCursor: data.nextPageCursor || "" };
  }

  async function fetch_all_trade_ids(type, initial_page = null) {
    let all = initial_page ? initial_page.trades.slice() : [];
    let cursor = initial_page?.nextCursor || "";
    if (!initial_page) {
      let first = await fetch_trade_list_page(type);
      if (!first) return all;
      all = first.trades.slice();
      cursor = first.nextCursor;
    }
    for (
      let page = 1;
      page < bg_fetch_pages && all.length < bg_fetch_max && cursor;
      page++
    ) {
      if (get_current_trade_tab() !== type) break;
      await new Promise((r) => setTimeout(r, 200));
      let next = await fetch_trade_list_page(type, cursor);
      if (!next) break;
      for (let t of next.trades) {
        all.push(t);
        if (all.length >= bg_fetch_max) break;
      }
      cursor = next.nextCursor;
      if (!cursor) break;
    }
    return all;
  }

  async function prefetch_uncached_trades(cached) {
    if (!is_trade_list_page() || prefetch_running || document.hidden) return;
    if (!(await c.getOption("Fast Trade Loading"))) return;
    let type = get_current_trade_tab();
    if (type === prefetch_last_tab && Date.now() - prefetch_last_time < 120000)
      return;
    prefetch_running = true;
    try {
      let first_page = await fetch_trade_list_page(type);
      if (!first_page) return;
      let signature = build_trade_list_signature(type, first_page.trades);
      let page_cached = trade_ids_all_cached(first_page.trades, cached);

      if (bg_fetch_running) {
        if (signature !== prefetch_list_signature) {
          cancel_background_trade_fetch();
        } else {
          prefetch_last_tab = type;
          prefetch_last_time = Date.now();
          prefetch_list_signature = signature;
          return;
        }
      }

      if (
        signature === prefetch_list_signature &&
        prefetch_full_scan_clear &&
        page_cached
      ) {
        prefetch_last_tab = type;
        prefetch_last_time = Date.now();
        return;
      }

      let needs_full_scan =
        signature !== prefetch_list_signature ||
        !prefetch_full_scan_clear ||
        !page_cached;
      let all_trades = needs_full_scan
        ? await fetch_all_trade_ids(type, first_page)
        : first_page.trades;
      prefetch_last_tab = type;
      prefetch_last_time = Date.now();
      prefetch_list_signature = signature;
      let uncached = all_trades.filter(
        (t) => !(t.id in cached) && !row_trade_cache[t.id],
      );
      prefetch_full_scan_clear = uncached.length === 0;
      if (uncached.length) {
        start_background_trade_fetch(uncached, type);
      }
    } catch {
    } finally {
      prefetch_running = false;
    }
  }

  function cancel_background_trade_fetch() {
    bg_fetch_abort = true;
    bg_fetch_token++;
    bg_fetch_running = false;
  }

  function start_background_trade_fetch(trades, type) {
    if (bg_fetch_running || document.hidden) return;
    trades = (Array.isArray(trades) ? trades : []).slice(0, bg_fetch_max);
    if (!trades.length) return;
    bg_fetch_running = true;
    bg_fetch_abort = false;
    let fetch_token = ++bg_fetch_token;
    (async () => {
      let skipped = 0;
      try {
        let status_map = trades.reduce((m, t) => {
          m[t.id] = t.status;
          return m;
        }, {});
        let list_map = trades.reduce((m, t) => {
          if (t.listTrade) m[t.id] = t.listTrade;
          return m;
        }, {});
        let cached =
          (await new Promise((r) => nte_send_message("getTradeListData", r))) ||
          {};
        if (bg_fetch_abort || fetch_token !== bg_fetch_token) return;
        let rate_limit_retries = {};
        for (let ti = 0; ti < trades.length; ti++) {
          let t = trades[ti];
          if (bg_fetch_abort || fetch_token !== bg_fetch_token) break;
          if (get_current_trade_tab() !== type) break;
          if (row_trade_cache[t.id]) continue;
          if (t.id in cached) {
            set_trade_row_cached_trade(t.id, cached[t.id]);
            skipped++;
            continue;
          }
          try {
            let resp = await fetch_trade_api(
              `https://trades.roblox.com/v2/trades/${t.id}`,
              { credentials: "include" },
            );
            if (bg_fetch_abort || fetch_token !== bg_fetch_token) break;
            if (200 === resp.status) {
              let trade = await resp.json();
              trade.__nte_fetched_at = Date.now();
              if (list_map[t.id])
                trade = {
                  ...list_map[t.id],
                  ...trade,
                  __nte_list_trade: list_map[t.id],
                };
              if (status_map[t.id]) trade.status = status_map[t.id];
              if (type) trade.tradeType = type;
              nte_send_message(
                { type: "cacheTrade", tradeId: t.id, trade },
                function () {},
              );
              set_trade_row_cached_trade(t.id, trade);
            } else if (429 === resp.status) {
              // Retry the same trade a few times instead of dropping it.
              rate_limit_retries[t.id] = (rate_limit_retries[t.id] || 0) + 1;
              if (rate_limit_retries[t.id] <= 3) ti--;
              await new Promise((r) => setTimeout(r, 15000));
              continue;
            }
          } catch {}
          await new Promise((r) => setTimeout(r, 1500));
        }
      } finally {
        if (fetch_token === bg_fetch_token) {
          bg_fetch_running = false;
          if (
            !bg_fetch_abort &&
            get_current_trade_tab() === type &&
            (skipped > 0 || trades.length > 0)
          )
            L();
        }
      }
    })();
  }

  let custom_trade_bridge_promise;
  async function ensure_custom_trade_bridge() {
    if (custom_trade_bridge_promise) return custom_trade_bridge_promise;
    return (custom_trade_bridge_promise = new Promise((e, t) => {
      let r = document.getElementById("nruTradeBridgeScript"),
        n = !1,
        a = () => {
          o && clearTimeout(o),
            document.removeEventListener("nruTradeBridgeReady", i),
            r?.removeEventListener("load", l),
            r?.removeEventListener("error", d);
        },
        o = setTimeout(() => {
          (window.__nru_trade_bridge_loaded ||
            "true" === r?.dataset?.nruReady) &&
            i();
          n ||
            ((custom_trade_bridge_promise = null),
            (n = !0),
            a(),
            t(Error("Timed out while attaching the Roblox trade bridge.")));
        }, 2600),
        i = () => {
          n || ((n = !0), a(), e());
        },
        l = () => {
          (window.__nru_trade_bridge_loaded ||
            "true" === r?.dataset?.nruReady) &&
            i();
        },
        d = () => {
          n ||
            ((custom_trade_bridge_promise = null),
            (n = !0),
            a(),
            // The failed tag never fires load/error again; drop it so the
            // next call injects a fresh one instead of timing out forever.
            r?.remove(),
            t(Error("Failed to load the Roblox trade bridge script.")));
        };
      if (
        (document.addEventListener("nruTradeBridgeReady", i),
        r ||
          ((r = document.createElement("script")),
          (r.id = "nruTradeBridgeScript"),
          (r.src = c.getURL("scripts/trade_bridge.js")),
          (document.head || document.documentElement).appendChild(r)),
        window.__nru_trade_bridge_loaded || "true" === r?.dataset?.nruReady)
      )
        return i();
      r.addEventListener("load", l), r.addEventListener("error", d);
    }));
  }
  async function run_custom_trade_bridge_action(e, t = {}) {
    await ensure_custom_trade_bridge();
    let r = String(
        t?.request_id ||
          `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ),
      timeout_ms = Math.max(2200, Number(t?.timeout_ms) || 0),
      on_progress = "function" == typeof t?.on_progress ? t.on_progress : null,
      payload = { ...t };
    delete payload.on_progress, delete payload.request_id;
    return new Promise((n, a) => {
      let o = setTimeout(() => {
          document.removeEventListener("nruTradeBridgeResult", i),
            document.removeEventListener("nruTradeBridgeProgress", l),
            a(Error("Timed out while syncing Roblox trade state"));
        }, timeout_ms),
        i = (event) => {
          if (event.detail?.request_id !== r) return;
          clearTimeout(o),
            document.removeEventListener("nruTradeBridgeResult", i),
            document.removeEventListener("nruTradeBridgeProgress", l),
            event.detail?.ok
              ? n(event.detail)
              : a(Error(event.detail?.error || "Bridge action failed"));
        },
        l = (e) => {
          e.detail?.request_id === r && on_progress?.(e.detail);
        };
      document.addEventListener("nruTradeBridgeResult", i),
        document.addEventListener("nruTradeBridgeProgress", l),
        document.dispatchEvent(
          new CustomEvent("nruTradeBridgeAction", {
            detail: JSON.stringify({ request_id: r, action: e, ...payload }),
          }),
        );
    });
  }
  async function dispatch_custom_trade_bridge_action(e, t = {}) {
    await ensure_custom_trade_bridge();
    document.dispatchEvent(
      new CustomEvent("nruTradeBridgeAction", {
        detail: JSON.stringify({
          request_id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          action: e,
          ...t,
        }),
      }),
    );
  }
  function find_collectible_item_instance_id(e) {
    if (!(e instanceof Element)) return null;
    let t = [
      e,
      ...e.querySelectorAll(
        "[data-collectibleiteminstanceid], .item-card-container, .trade-request-item",
      ),
    ];
    for (let el of t) {
      let id =
        el.getAttribute?.("data-collectibleiteminstanceid") ||
        el.__nte_react_item?.collectibleItemInstanceId ||
        null;
      if (id) return id;
    }
    for (let cur = e; cur; cur = cur.parentElement) {
      let id =
        cur.getAttribute?.("data-collectibleiteminstanceid") ||
        cur.__nte_react_item?.collectibleItemInstanceId ||
        null;
      if (id) return id;
    }
    return null;
  }
  function parse_native_offer_items(e) {
    let t = [],
      r = new Set();
    for (let n of e.querySelectorAll(".trade-request-item")) {
      let e = n.querySelector(".item-value, .item-card-price"),
        a = c.getItemIdFromElement(n),
        o = c.getItemNameFromElement(n),
        i = find_collectible_item_instance_id(n),
        l = e ? c.extractDisplayedRap(e) : 0,
        s = get_trade_el_value_ctx(n, a, o, l),
        d = i || `${s.targetId || "0"}:${s.name || "item"}:${t.length}`;
      if (!e && !s.targetId && !s.name) continue;
      if (r.has(d)) continue;
      r.add(d);
      t.push({
        collectible_item_instance_id: i,
        target_id: s.targetId,
        item_name: s.name || "Item",
        recent_average_price: s.rap,
        value: c.getValueOrRAP(s.targetId, s.name, s.rap),
        rap: c.getRAP(s.targetId, s.name, s.rap),
        rolimons_id: c.resolveRolimonsItemId(
          s.targetId,
          s.name,
          s.itemType === "Bundle",
        ),
      });
    }
    return {
      items: t,
      robux: parseInt(e.querySelector('[name="robux"]')?.value || "0", 10) || 0,
    };
  }
  function get_native_offer_snapshot() {
    let e = document.querySelectorAll(".trade-request-window-offer");
    return e[0] && e[1]
      ? {
          mine: parse_native_offer_items(e[0]),
          theirs: parse_native_offer_items(e[1]),
        }
      : null;
  }
  function get_offer_signature(e) {
    return [
      ...e.mine.items.map(
        (e) =>
          e.collectible_item_instance_id || `${e.target_id}:${e.item_name}`,
      ),
      `r${e.mine.robux}`,
      "|",
      ...e.theirs.items.map(
        (e) =>
          e.collectible_item_instance_id || `${e.target_id}:${e.item_name}`,
      ),
      `r${e.theirs.robux}`,
    ].join("~");
  }
  function is_native_offer_item_present(e, t = get_native_offer_snapshot()) {
    if (!e || !t) return !1;
    let r = String(e);
    return [...t.mine.items, ...t.theirs.items].some(
      (e) => String(e.collectible_item_instance_id || "") === r,
    );
  }
  function get_native_offer_dom_fingerprint() {
    let e = document.querySelectorAll(".trade-request-window-offer");
    return e[0] && e[1]
      ? Array.from(e)
          .map((e) => {
            let t = Array.from(e.querySelectorAll(".trade-request-item"))
                .map((e, t) => {
                  let r = find_collectible_item_instance_id(e),
                    n = c.getItemIdFromElement(e),
                    a = c.getItemNameFromElement(e) || "";
                  return `${r || n || t}:${a}`;
                })
                .join("|"),
              r =
                parseInt(e.querySelector('[name="robux"]')?.value || "0", 10) ||
                0;
            return `${t}~r${r}`;
          })
          .join("||")
      : "";
  }
  function wait_for_custom_trade_signature_change(e, t = 3e3) {
    let r = Date.now();
    return new Promise((n) => {
      (async function a() {
        let o = get_native_offer_snapshot();
        if (o) {
          let t = get_offer_signature(o);
          if (t && t !== e) return n(t);
        }
        Date.now() - r >= t ? n(null) : (await U(70), a());
      })();
    });
  }
  function wait_for_native_offer_item_membership_change(e, t, r = 3e3) {
    let n = Date.now();
    return new Promise((a) => {
      (async function o() {
        if (is_native_offer_item_present(e) !== t) return a(!0);
        Date.now() - n >= r ? a(!1) : (await U(70), o());
      })();
    });
  }
  function wait_for_native_offer_dom_change(e, t = 3e3) {
    let r = document.querySelector(".trade-request-window-offers-parent");
    return new Promise((n) => {
      let a = !1,
        o = null,
        i = null,
        l = null,
        s = () => {
          let t = get_native_offer_dom_fingerprint();
          t && t !== e && d(!0);
        },
        d = (e) => {
          a ||
            ((a = !0),
            o?.disconnect(),
            i && clearInterval(i),
            l && clearTimeout(l),
            n(e));
        };
      r &&
        window.MutationObserver &&
        ((o = new MutationObserver(s)),
        o.observe(r, {
          childList: !0,
          subtree: !0,
          attributes: !0,
          characterData: !0,
        }));
      i = setInterval(s, 70);
      l = setTimeout(() => d(!1), t);
      s();
    });
  }
  function build_custom_trade_bridge_item(e) {
    let target_id =
        parseInt(
          e.target_id ?? e.targetId ?? e.assetId ?? e.bundleId ?? 0,
          10,
        ) || 0,
      item_type = e.item_type || e.itemType || "Asset",
      collectible_item_id =
        e.collectible_item_id ?? e.collectibleItemId ?? null,
      collectible_item_instance_id =
        e.collectible_item_instance_id ?? e.collectibleItemInstanceId ?? null,
      item_name = e.item_name || e.itemName || e.name || "Unknown",
      serial_number = e.serial_number ?? e.serialNumber ?? null,
      original_price = e.original_price ?? e.originalPrice ?? null,
      recent_average_price =
        parseInt(
          e.recent_average_price ?? e.recentAveragePrice ?? e.rap ?? 0,
          10,
        ) || 0,
      asset_stock = parseInt(e.asset_stock ?? e.assetStock ?? 0, 10) || 0,
      user_asset_id =
        parseInt(
          e.user_asset_id ??
            e.userAssetId ??
            e.userAsset?.id ??
            e.userAsset?.userAssetId ??
            e.id ??
            0,
          10,
        ) || 0,
      user_id = parseInt(e.user_id ?? e.userId ?? 0, 10) || 0;
    return {
      collectibleItemId: collectible_item_id,
      collectibleItemInstanceId: collectible_item_instance_id,
      collectibleItemInstance: collectible_item_instance_id
        ? { collectibleItemInstanceId: collectible_item_instance_id }
        : void 0,
      itemTarget: { itemType: item_type, targetId: String(target_id) },
      itemType: item_type,
      targetId: target_id,
      assetId: "Asset" === item_type ? target_id : e.assetId,
      bundleId: "Bundle" === item_type ? target_id : e.bundleId,
      itemName: item_name,
      name: item_name,
      serialNumber: serial_number,
      originalPrice: original_price,
      recentAveragePrice: recent_average_price,
      rap: recent_average_price,
      assetStock: asset_stock,
      isOnHold: !!e.is_on_hold,
      userAssetId: user_asset_id,
      userId: user_id || void 0,
      id: e.id ?? collectible_item_instance_id ?? user_asset_id ?? target_id,
      itemRestrictions: Array.isArray(e.item_restrictions)
        ? e.item_restrictions
        : Array.isArray(e.itemRestrictions)
          ? e.itemRestrictions
          : [],
      layoutOptions: {
        ...(e.layoutOptions || {}),
        isUnique: null != serial_number,
        limitedNumber: serial_number,
        isLimitedNumberShown: null != serial_number,
        isIconDisabled: !1,
      },
    };
  }
  var nte_trade_sales_hover_style_injected = false;
  var nte_trade_sales_hover_panel = null;
  var nte_trade_sales_hover_show_timer = 0;
  var nte_trade_sales_hover_hide_timer = 0;
  var nte_trade_sales_hover_active_el = null;
  var nte_trade_sales_hover_request_token = 0;
  function nte_make_lru(max, ttl_ms) {
    let m = new Map();
    return {
      get(k) {
        let e = m.get(k);
        if (!e) return undefined;
        if (Date.now() - e.t > ttl_ms) {
          m.delete(k);
          return undefined;
        }
        m.delete(k);
        m.set(k, e);
        return e.v;
      },
      set(k, v) {
        if (m.has(k)) m.delete(k);
        m.set(k, { v, t: Date.now() });
        while (m.size > max) m.delete(m.keys().next().value);
      },
      clear() {
        m.clear();
      },
    };
  }
  var nte_trade_sales_hover_data_cache = nte_make_lru(300, 3e5);
  var nte_trade_economy_v2_detail_cache = nte_make_lru(500, 18e5);
  var nte_trade_economy_v1_resale_cache = nte_make_lru(500, 18e5);
  var nte_trade_bundle_detail_cache = nte_make_lru(500, 18e5);
  function inject_trade_sales_hover_styles() {
    if (nte_trade_sales_hover_style_injected) return;
    ensure_demand_styles();
    nte_trade_sales_hover_style_injected = true;
    let style = document.createElement("style");
    style.id = "nteTradeSalesHoverStyle";
    style.textContent = `
      .nte-sales-hover-panel{
        position:fixed; z-index:100000; width:320px; max-width:calc(100vw - 16px); padding:12px;
        border-radius:8px; border:1px solid rgba(255,255,255,0.12); background:rgba(24,26,30,0.98);
        box-shadow:0 18px 40px rgba(0,0,0,0.42); color:#eceef1; pointer-events:none; opacity:0; visibility:hidden;
        transform:translateY(4px) scale(.98); transition:opacity .12s ease, transform .12s ease, visibility 0s linear .12s;
      }
      .nte-sales-hover-panel.is-visible{opacity:1;visibility:visible;transform:translateY(0) scale(1);pointer-events:auto;transition-delay:0s}
      .light-theme .nte-sales-hover-panel{background:rgba(255,255,255,0.985);color:#1f2937;border-color:rgba(15,23,42,0.12);box-shadow:0 18px 40px rgba(15,23,42,0.15)}
      .nte-sales-hover-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
      .nte-sales-hover-title{font-size:13px;font-weight:800;line-height:1.25}
      .nte-sales-hover-serial{font-size:12px;font-weight:800;opacity:.72;white-space:nowrap}
      .light-theme .nte-sales-hover-serial{opacity:.68}
      .nte-sales-hover-sub{
        display:flex;flex-wrap:wrap;align-items:baseline;gap:.35ch .5ch;
        margin-top:3px;font-size:11px;font-weight:500;line-height:1.35;opacity:.78
      }
      .nte-sales-hover-sub-line{display:inline-flex;align-items:baseline;gap:.25ch;flex-wrap:nowrap}
      .nte-sales-hover-demand-prelude{font-weight:inherit;white-space:pre}
      .nte-sales-hover-sub-sep{opacity:.55;font-weight:inherit}
      .nte-sales-hover-price-status{font-weight:inherit}
      .nte-sales-hover-badges{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
      .nte-sales-hover-badge{padding:2px 7px;border-radius:999px;font-size:10px;font-weight:800;background:rgba(255,255,255,.08)}
      .light-theme .nte-sales-hover-badge{background:rgba(15,23,42,.07)}
      .nte-sales-hover-badge.warn{background:rgba(245,158,11,.18);color:#fbbf24}
      .nte-sales-hover-badge.danger{background:rgba(239,68,68,.18);color:#fca5a5}
      .nte-sales-hover-badge.good{background:rgba(34,197,94,.18);color:#86efac}
      .nte-sales-hover-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:10px}
      .nte-sales-hover-stat{padding:8px 9px;border-radius:8px;background:rgba(255,255,255,.05)}
      .light-theme .nte-sales-hover-stat{background:rgba(15,23,42,.045)}
      .nte-sales-hover-label{font-size:10px;font-weight:700;opacity:.72;text-transform:uppercase;letter-spacing:.04em}
      .nte-sales-hover-value{margin-top:3px;font-size:14px;font-weight:800}
      .nte-sales-hover-note{margin-top:10px;font-size:11px;line-height:1.45;opacity:.82}
      .nte-sales-hover-sales{margin-top:10px}
      .nte-sales-hover-sales-title{font-size:11px;font-weight:800;opacity:.8;margin-bottom:6px}
      .nte-sales-hover-sales-list.is-expanded{max-height:168px;overflow:auto;padding-right:4px}
      .nte-sales-hover-sale{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 0;font-size:11px;border-top:1px solid rgba(255,255,255,.06)}
      .light-theme .nte-sales-hover-sale{border-top-color:rgba(15,23,42,.06)}
      .nte-sales-hover-sale:first-of-type{border-top:0}
      .nte-sales-hover-sale-date{opacity:.72}
      .nte-sales-hover-sale-price{font-weight:800}
      .nte-sales-hover-sale-volume{opacity:.5;font-weight:600;margin-left:4px}
      .light-theme .nte-sales-hover-sub,.light-theme .nte-sales-hover-note{opacity:1;color:#475569}
      .light-theme .nte-sales-hover-sale-volume{opacity:1;color:#64748b}
      .nte-sales-hover-more{margin-top:8px}
      .nte-sales-hover-more-btn{
        appearance:none;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.06);color:inherit;
        border-radius:999px;padding:6px 10px;font:inherit;font-size:11px;font-weight:700;cursor:pointer;
      }
      .light-theme .nte-sales-hover-more-btn{border-color:rgba(15,23,42,.12);background:rgba(15,23,42,.05)}
      .nte-sales-hover-loading,.nte-sales-hover-empty{font-size:12px;opacity:.82;line-height:1.45}
      .nte-sales-hover-chart-wrap{margin-top:10px}
      .nte-sales-hover-chart-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;margin-bottom:6px}
      .nte-sales-hover-chart-head .nte-sales-hover-sales-title{margin-bottom:0;padding-top:3px}
      .nte-sales-hover-chart-filters{display:flex;align-items:center;justify-content:flex-end;gap:4px;flex-wrap:wrap;margin-left:auto}
      .nte-sales-hover-chart-filter{
        appearance:none;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.06);color:inherit;
        border-radius:999px;padding:4px 7px;font:inherit;font-size:10px;font-weight:800;line-height:1;cursor:pointer;opacity:.8;
      }
      .nte-sales-hover-chart-filter:hover{opacity:1}
      .nte-sales-hover-chart-filter.is-active{background:rgba(108,92,231,.24);border-color:rgba(108,92,231,.5);color:#ece8ff;opacity:1}
      .light-theme .nte-sales-hover-chart-filter{border-color:rgba(15,23,42,.12);background:rgba(15,23,42,.05)}
      .light-theme .nte-sales-hover-chart-filter.is-active{background:rgba(91,76,219,.14);border-color:rgba(91,76,219,.34);color:#4c1d95}
      .nte-sales-hover-chart{width:100%;height:84px;display:block;border-radius:8px;background:rgba(255,255,255,.04)}
      .light-theme .nte-sales-hover-chart{background:rgba(15,23,42,.04)}
      .nte-sales-hover-chart-empty{
        width:100%;height:84px;display:flex;align-items:center;justify-content:center;border-radius:8px;
        background:rgba(255,255,255,.04);font-size:11px;font-weight:700;opacity:.72;text-align:center;
      }
      .light-theme .nte-sales-hover-chart-empty{background:rgba(15,23,42,.04)}
      .nte-sales-hover-chart-grid{stroke:rgba(255,255,255,.08);stroke-width:1}
      .light-theme .nte-sales-hover-chart-grid{stroke:rgba(15,23,42,.08)}
      .nte-sales-hover-chart-line{fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;stroke:#6c5ce7}
      .nte-sales-hover-chart-line.is-sparse{stroke-width:1.7}
      .nte-sales-hover-chart-area{fill:rgba(108,92,231,.22);stroke:none}
      .light-theme .nte-sales-hover-chart-line{stroke:#5b4cdb}
      .light-theme .nte-sales-hover-chart-area{fill:rgba(91,76,219,.18)}
      .nte-sales-hover-chart-single-guide{stroke:rgba(255,255,255,.1);stroke-width:1}
      .light-theme .nte-sales-hover-chart-single-guide{stroke:rgba(15,23,42,.12)}
      .nte-sales-hover-chart-single-halo{fill:rgba(108,92,231,.16)}
      .light-theme .nte-sales-hover-chart-single-halo{fill:rgba(91,76,219,.12)}
      .nte-sales-hover-chart-single-dot{fill:#6c5ce7;stroke:rgba(255,255,255,.92);stroke-width:1.6}
      .light-theme .nte-sales-hover-chart-single-dot{fill:#5b4cdb;stroke:rgba(255,255,255,.8)}
      .nte-sales-hover-chart-single-value{fill:currentColor;opacity:.86;font-size:11px;font-weight:800}
      .nte-sales-hover-chart-single-date{fill:currentColor;opacity:.62;font-size:9px;font-weight:700}
      .nte-sales-hover-chart-sparse-guide{stroke:rgba(255,255,255,.09);stroke-width:1}
      .light-theme .nte-sales-hover-chart-sparse-guide{stroke:rgba(15,23,42,.1)}
      .nte-sales-hover-chart-sparse-dot{fill:#6c5ce7;stroke:rgba(255,255,255,.92);stroke-width:1.4}
      .light-theme .nte-sales-hover-chart-sparse-dot{fill:#5b4cdb;stroke:rgba(255,255,255,.8)}
      .nte-sales-hover-chart-sparse-date{fill:currentColor;opacity:.62;font-size:9px;font-weight:700}
      .nte-sales-hover-chart-hover-dot{pointer-events:none}
      .nte-sales-hover-chart-hover-dot-halo{
        fill:rgba(52,211,153,.32);
        transform-box:fill-box;
        transform-origin:50% 50%;
        animation:nte_sales_chart_hover_pulse 2.1s ease-out infinite;
      }
      .nte-sales-hover-chart-hover-dot-core{
        fill:#34d399;
        stroke:rgba(255,255,255,.92);
        stroke-width:1.2;
        filter:drop-shadow(0 0 5px rgba(16,185,129,.55));
      }
      .light-theme .nte-sales-hover-chart-hover-dot-core{fill:#059669;stroke:rgba(255,255,255,.75)}
      .light-theme .nte-sales-hover-chart-hover-dot-halo{fill:rgba(5,150,105,.28)}
      @keyframes nte_sales_chart_hover_pulse{
        0%{transform:scale(.5);opacity:1}
        60%{transform:scale(1.35);opacity:.06}
        100%{transform:scale(1.35);opacity:0}
      }
      .nte-sales-hover-chart-hit{cursor:default;pointer-events:all;fill:transparent}
      .nte-sales-chart-point-tooltip{
        position:fixed; z-index:100001; display:none; padding:5px 9px; border-radius:6px;
        font-size:12px; font-weight:800; pointer-events:none; white-space:nowrap;
        border:1px solid rgba(255,255,255,.12); box-shadow:0 6px 18px rgba(0,0,0,.38);
      }
      .nte-sales-chart-point-tooltip.is-dark{background:rgba(24,26,30,.97); color:#eceef1}
      .nte-sales-chart-point-tooltip.is-light{background:rgba(255,255,255,.97); color:#1f2937; border-color:rgba(15,23,42,.12)}
      .nte-sales-hover-btn{
        position:absolute; top:6px; left:6px; z-index:7; width:22px; height:22px; padding:0; border-radius:6px;
        display:flex; align-items:center; justify-content:center; cursor:pointer; box-sizing:border-box;
        appearance:none; -webkit-appearance:none; font:inherit; touch-action:manipulation; -webkit-tap-highlight-color:transparent;
        background:linear-gradient(180deg,rgba(58,61,68,.9),rgba(42,44,50,.92));
        border:1px solid rgba(255,255,255,.1);
        box-shadow:0 2px 7px rgba(0,0,0,.32), inset 0 1px 0 rgba(255,255,255,.07);
        backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px);
        color:#f0c456;
        transition:transform .12s ease, background .12s ease, border-color .12s ease, box-shadow .12s ease, color .12s ease;
      }
      .nte-sales-hover-btn:hover{
        transform:scale(1.07);
        background:linear-gradient(180deg,rgba(70,73,80,.94),rgba(50,52,58,.95));
        border-color:rgba(240,196,86,.28);
        box-shadow:0 3px 9px rgba(0,0,0,.36), inset 0 1px 0 rgba(255,255,255,.09);
        color:#ffe08a;
      }
      .nte-sales-hover-btn.is-pressed,.nte-rap-signal-btn.is-pressed{transform:scale(.9)!important}
      .nte-sales-hover-btn.nte-sales-btn-pop{animation:nteSalesBtnPop .22s ease-out}
      @keyframes nteSalesBtnPop{
        0%{transform:scale(1)}
        40%{transform:scale(.86)}
        100%{transform:scale(1)}
      }
      .nte-sales-hover-btn svg{width:13px;height:13px;display:block;overflow:visible}
      .nte-sales-hover-btn-glyph{
        fill:none;stroke:currentColor;stroke-width:2.15;stroke-linecap:round;stroke-linejoin:round;
      }
      .light-theme .nte-sales-hover-btn{
        background:linear-gradient(180deg,rgba(72,76,84,.84),rgba(56,59,66,.88));
        border:1px solid rgba(255,255,255,.12);
        box-shadow:0 2px 7px rgba(15,23,42,.18), inset 0 1px 0 rgba(255,255,255,.08);
        color:#f5c84a;
        backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px);
      }
      .light-theme .nte-sales-hover-btn:hover{
        background:linear-gradient(180deg,rgba(82,86,94,.9),rgba(62,65,72,.92));
        border-color:rgba(245,200,74,.3);
        color:#ffe08a;
        box-shadow:0 3px 9px rgba(15,23,42,.2), inset 0 1px 0 rgba(255,255,255,.1);
      }
      .nte-rap-signal-btn{
        position:absolute; top:4px; right:4px; z-index:8; width:30px; height:30px;
        display:flex; align-items:center; justify-content:center; cursor:pointer; box-sizing:border-box;
        padding:0; appearance:none; -webkit-appearance:none; font:inherit; touch-action:manipulation; -webkit-tap-highlight-color:transparent;
        background:transparent; border:0; color:#9f4956;
        transition:transform .12s ease, filter .12s ease, color .12s ease;
      }
      .nte-rap-signal-btn:hover{
        transform:scale(1.08);
      }
      .nte-rap-signal-btn svg{width:100%;height:100%;display:block;overflow:visible}
      .nte-rap-signal-btn.is-over{color:#2e8068}
      .nte-rap-signal-btn.is-under{color:#9f4956}
      .nte-rap-signal-btn.is-over svg{filter:drop-shadow(0 7px 14px rgba(31,76,61,.34))}
      .nte-rap-signal-btn.is-under svg{filter:drop-shadow(0 7px 14px rgba(94,40,50,.32))}
      .nte-rap-signal-shell{fill:currentColor}
      .nte-rap-signal-chevron-over,.nte-rap-signal-chevron-under{display:none;fill:none;stroke:#f8fafc;stroke-width:2.1;stroke-linecap:round;stroke-linejoin:round}
      .nte-rap-signal-btn.is-over .nte-rap-signal-chevron-over{display:block}
      .nte-rap-signal-btn.is-under .nte-rap-signal-chevron-under{display:block}
      .light-theme .nte-rap-signal-btn.is-over svg{filter:drop-shadow(0 5px 11px rgba(31,76,61,.18))}
      .light-theme .nte-rap-signal-btn.is-under svg{filter:drop-shadow(0 5px 11px rgba(94,40,50,.18))}
      .nte-sales-hover-close{
        flex:none; width:32px; height:32px; border-radius:10px; border:1px solid rgba(255,255,255,.12);
        background:rgba(255,255,255,.06); color:inherit; display:inline-flex; align-items:center; justify-content:center;
        appearance:none; -webkit-appearance:none; font:inherit; cursor:pointer; touch-action:manipulation; -webkit-tap-highlight-color:transparent;
        transition:background .12s ease, border-color .12s ease, transform .12s ease;
      }
      .nte-sales-hover-close:hover{background:rgba(255,255,255,.1);border-color:rgba(255,255,255,.18);transform:scale(1.03)}
      .nte-sales-hover-close svg{width:14px;height:14px;display:block}
      .light-theme .nte-sales-hover-close{background:rgba(15,23,42,.05);border-color:rgba(15,23,42,.1)}
      .light-theme .nte-sales-hover-close:hover{background:rgba(15,23,42,.09);border-color:rgba(15,23,42,.16)}
      .nte-sales-hover-usd{color:#f4cc66;font-weight:800}
      .light-theme .nte-sales-hover-usd{color:#a16207}
      .nte-trade-row-status-line{display:inline-flex;align-items:center;flex-wrap:nowrap;gap:4px}
      .trade-row.nte-trade-row-lock-host{position:relative}
      .nte-trade-row-lock-wrap{
        position:absolute;top:auto;left:auto;right:1px;bottom:6px;z-index:2;width:24px;height:24px;
        display:flex;align-items:center;justify-content:center;box-sizing:border-box;
        pointer-events:auto;isolation:isolate;cursor:pointer;
      }
      .nte-trade-row-lock{
        position:relative;top:auto;left:auto;
        width:18px;height:18px;padding:0;border-radius:6px;border:1px solid rgba(148,163,184,.18);
        display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;cursor:pointer;
        appearance:none;-webkit-appearance:none;background:rgba(148,163,184,.08);color:#94a3b8;
        box-shadow:inset 0 1px 0 rgba(255,255,255,.05),0 2px 6px rgba(0,0,0,.18);
        transition:background .14s ease,border-color .14s ease,color .14s ease,box-shadow .14s ease;
      }
      .nte-trade-row-lock svg{width:12px;height:12px;display:block;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
      .nte-trade-row-lock:hover{background:rgba(148,163,184,.14);border-color:rgba(148,163,184,.28);color:#e2e8f0}
      .nte-trade-row-lock.is-locked{background:rgba(245,158,11,.15);border-color:rgba(245,158,11,.34);color:#f6c453;box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 0 0 1px rgba(245,158,11,.08),0 2px 6px rgba(0,0,0,.18)}
      .nte-trade-row-lock.is-locked:hover{background:rgba(245,158,11,.22);border-color:rgba(245,158,11,.46);color:#ffe08a}
      .light-theme .nte-trade-row-lock{background:rgba(15,23,42,.04);border-color:rgba(100,116,139,.18);color:#64748b;box-shadow:inset 0 1px 0 rgba(255,255,255,.82)}
      .light-theme .nte-trade-row-lock:hover{background:rgba(15,23,42,.07);border-color:rgba(100,116,139,.26);color:#334155}
      .light-theme .nte-trade-row-lock.is-locked{background:rgba(245,158,11,.14);border-color:rgba(217,119,6,.28);color:#b7791f}
      .trade-row.nte-trade-row-has-decline{position:relative}
      .nte-trade-row-decline-wrap{
        position:absolute;top:auto;right:8px;bottom:6px;left:auto;transform:none;
        display:inline-flex;align-items:center;justify-content:flex-end;width:auto;max-width:100%;margin-top:0;line-height:1;z-index:2;
      }
      .nte-trade-row-decline{
        min-width:0;min-height:20px;padding:0 9px;border-radius:999px;border:1px solid rgba(148,163,184,.18);
        background:rgba(148,163,184,.08);color:#cbd5e1;
        box-shadow:inset 0 1px 0 rgba(255,255,255,.05),0 2px 6px rgba(0,0,0,.18);
        display:inline-flex;align-items:center;justify-content:center;cursor:pointer;text-decoration:none;
        appearance:none;-webkit-appearance:none;font:inherit;font-size:10px;font-weight:700;letter-spacing:.01em;line-height:1;
        transition:background .14s ease, border-color .14s ease, box-shadow .14s ease, color .14s ease, opacity .14s ease;
      }
      .nte-trade-row-decline:hover{
        background:linear-gradient(180deg,rgba(127,29,29,.24),rgba(69,10,10,.18));
        border-color:rgba(248,113,113,.28);color:#ffe4e6;box-shadow:inset 0 1px 0 rgba(255,255,255,.07),0 2px 8px rgba(2,6,23,.12);
      }
      .nte-trade-row-decline:disabled{cursor:wait}
      .nte-trade-row-decline.is-locked,
      .nte-trade-row-decline.is-locked:hover,
      .nte-trade-row-decline.is-locked:disabled{cursor:not-allowed;opacity:.42}
      .nte-trade-row-decline.is-pending{
        background:linear-gradient(180deg,rgba(71,85,105,.3),rgba(51,65,85,.24));border-color:rgba(148,163,184,.24);color:#e2e8f0;
      }
      .nte-trade-row-decline.is-success{
        background:linear-gradient(180deg,rgba(21,128,61,.24),rgba(20,83,45,.18));border-color:rgba(134,239,172,.26);color:#dcfce7;
      }
      .nte-trade-row-decline.is-error{
        background:linear-gradient(180deg,rgba(180,83,9,.24),rgba(120,53,15,.18));border-color:rgba(253,186,116,.26);color:#ffedd5;
      }
      .light-theme .nte-trade-row-decline{
        background:rgba(15,23,42,.04);border-color:rgba(100,116,139,.18);color:#64748b;
        box-shadow:inset 0 1px 0 rgba(255,255,255,.82);
      }
      .light-theme .nte-trade-row-decline:hover{
        background:linear-gradient(180deg,rgba(255,250,250,.98),rgba(254,242,242,.96));border-color:rgba(239,68,68,.22);color:#b91c1c;box-shadow:inset 0 1px 0 rgba(255,255,255,.96),0 2px 6px rgba(15,23,42,.05);
      }
      .light-theme .nte-trade-row-decline.is-pending{
        background:linear-gradient(180deg,rgba(241,245,249,.98),rgba(226,232,240,.96));border-color:rgba(148,163,184,.24);color:#334155;
      }
      .light-theme .nte-trade-row-decline.is-success{
        background:linear-gradient(180deg,rgba(240,253,244,.98),rgba(220,252,231,.96));border-color:rgba(34,197,94,.22);color:#166534;
      }
      .light-theme .nte-trade-row-decline.is-error{
        background:linear-gradient(180deg,rgba(255,247,237,.98),rgba(254,215,170,.96));border-color:rgba(249,115,22,.22);color:#9a3412;
      }
      /* STRICT: sales top-left; projected/rare flags top-right. */
      .item-card-container .item-card-link .flagBox,
      .trade-request-item .flagBox{
        left:auto!important;right:2px!important;top:2px!important;
      }
      .item-card-container:has(.item-card-link.nte-has-flag.nte-flag-side-right) > .nte-thumb-overlay-host > .nte-rap-signal-btn{
        right:6px;top:36px;
      }
      .item-card-container > .nte-thumb-overlay-host > .nte-sales-hover-btn{
        left:6px;right:auto;top:6px;
      }
      .nte-sales-hover-panel.is-mobile{
        width:min(420px, calc(100vw - 12px)); max-width:min(420px, calc(100vw - 12px));
        max-height:calc(100vh - 16px - env(safe-area-inset-top,0px) - env(safe-area-inset-bottom,0px));
        overflow-y:auto; overscroll-behavior:contain; border-radius:16px;
        padding:14px 14px calc(14px + env(safe-area-inset-bottom,0px));
      }
      @media (hover:none), (pointer:coarse), (max-width: 700px) {
        .nte-sales-hover-btn { width:24px; height:24px; top:3px; left:3px; border-radius:6px; }
        .nte-sales-hover-btn svg{width:14px;height:14px}
        .nte-rap-signal-btn { width:32px; height:32px; top:2px; right:2px; }
        .item-card-container .item-card-link .flagBox,
        .trade-request-item .flagBox{left:auto!important;right:2px!important;top:2px!important}
        .item-card-container:has(.item-card-link.nte-has-flag.nte-flag-side-right) > .nte-thumb-overlay-host > .nte-rap-signal-btn{right:2px;top:33px}
        .item-card-container:has(.item-card-link.nte-has-flag) > .nte-thumb-overlay-host > .nte-sales-hover-btn{left:3px;right:auto;top:3px}
        .nte-sales-hover-panel { max-width:calc(100vw - 12px); }
        .nte-sales-hover-close{width:36px;height:36px;border-radius:11px}
      }
    `;
    document.head.appendChild(style);
  }
  function trade_sales_hover_use_mobile_layout() {
    try {
      return (
        window.innerWidth <= 700 ||
        !!window.matchMedia("(hover:none), (pointer:coarse)").matches
      );
    } catch {
      return window.innerWidth <= 700;
    }
  }
  function trade_sales_hover_close_markup() {
    return '<button type="button" class="nte-sales-hover-close" aria-label="Close item panel"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>';
  }
  function wire_trade_sales_hover_panel_controls(panel) {
    let close_btn = panel?.querySelector(".nte-sales-hover-close");
    if (close_btn && !close_btn.__nte_trade_sales_bound) {
      close_btn.__nte_trade_sales_bound = !0;
      close_btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        hide_trade_sales_hover_panel();
      });
    }
    let toggle_btn = panel?.querySelector("[data-nte-sales-toggle]");
    if (toggle_btn && !toggle_btn.__nte_trade_sales_more_bound) {
      toggle_btn.__nte_trade_sales_more_bound = !0;
      toggle_btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        panel.dataset.nteSalesExpanded =
          panel.dataset.nteSalesExpanded === "1" ? "0" : "1";
        if (!panel.__nte_sales_data) return;
        rerender_trade_sales_hover_panel(panel);
        nte_trade_sales_hover_active_el &&
          position_trade_sales_hover_panel(nte_trade_sales_hover_active_el);
      });
    }
    for (let filter_btn of panel?.querySelectorAll(
      "[data-nte-sales-chart-filter]",
    ) || []) {
      if (filter_btn.__nte_trade_sales_chart_filter_bound) continue;
      filter_btn.__nte_trade_sales_chart_filter_bound = !0;
      filter_btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        let next_filter = get_trade_sales_chart_filter_key(
          filter_btn.getAttribute("data-nte-sales-chart-filter"),
        );
        if (panel.dataset.nteSalesChartFilter === next_filter) return;
        panel.dataset.nteSalesChartFilter = next_filter;
        rerender_trade_sales_hover_panel(panel);
        nte_trade_sales_hover_active_el &&
          position_trade_sales_hover_panel(nte_trade_sales_hover_active_el);
      });
    }
  }
  function ensure_trade_sales_hover_panel() {
    if (nte_trade_sales_hover_panel?.isConnected)
      return nte_trade_sales_hover_panel;
    inject_trade_sales_hover_styles();
    let panel = document.createElement("div");
    panel.className = "nte-sales-hover-panel";
    panel.addEventListener("mouseenter", () => {
      clearTimeout(nte_trade_sales_hover_hide_timer);
    });
    window.addEventListener(
      "scroll",
      (ev) => {
        if (!nte_trade_sales_hover_panel?.classList.contains("is-visible"))
          return;
        let t = ev.target;
        if (
          t === document ||
          t === document.documentElement ||
          t === document.body
        )
          hide_trade_sales_hover_panel();
      },
      { capture: !1, passive: !0 },
    );
    window.addEventListener("resize", hide_trade_sales_hover_panel);
    let handle_trade_sales_hover_press_away = (ev) => {
      if (!nte_trade_sales_hover_panel?.classList.contains("is-visible"))
        return;
      if (nte_trade_sales_hover_panel.contains(ev.target)) return;
      if (
        ev.target?.closest &&
        ev.target.closest(".nte-sales-hover-btn,.nte-rap-signal-btn")
      )
        return;
      hide_trade_sales_hover_panel();
    };
    document.addEventListener(
      "mousedown",
      handle_trade_sales_hover_press_away,
      true,
    );
    document.addEventListener(
      "touchstart",
      handle_trade_sales_hover_press_away,
      true,
    );
    document.addEventListener("keydown", (ev) => {
      if (
        ev.key === "Escape" &&
        nte_trade_sales_hover_panel?.classList.contains("is-visible")
      )
        hide_trade_sales_hover_panel();
    });
    document.body.appendChild(panel);
    nte_trade_sales_hover_panel = panel;
    return panel;
  }
  function schedule_trade_sales_hover_hide(delay = 120) {
    clearTimeout(nte_trade_sales_hover_show_timer);
    clearTimeout(nte_trade_sales_hover_hide_timer);
    nte_trade_sales_hover_hide_timer = setTimeout(
      hide_trade_sales_hover_panel,
      delay,
    );
  }
  var nte_chart_point_tooltip_el = null;
  function hide_chart_point_sale_tooltip() {
    try {
      document
        .querySelectorAll(".nte-sales-hover-chart-hover-dot")
        .forEach((g) => g.setAttribute("visibility", "hidden"));
    } catch {}
    nte_chart_point_tooltip_el &&
      (nte_chart_point_tooltip_el.style.display = "none");
  }
  function ensure_chart_point_sale_tooltip() {
    if (nte_chart_point_tooltip_el?.isConnected)
      return nte_chart_point_tooltip_el;
    let el = document.getElementById("nte-sales-chart-point-tooltip");
    if (!el) {
      (el = document.createElement("div")).id = "nte-sales-chart-point-tooltip";
      el.className = "nte-sales-chart-point-tooltip is-dark";
      document.body.appendChild(el);
    }
    return (nte_chart_point_tooltip_el = el);
  }
  function get_trade_sales_pointer_point(ev) {
    let point = ev?.touches?.[0] || ev?.changedTouches?.[0] || ev;
    let x = Number(point?.clientX),
      y = Number(point?.clientY);
    return Number.isFinite(x) && Number.isFinite(y)
      ? { clientX: x, clientY: y }
      : null;
  }
  function position_chart_point_sale_tooltip(point, tip_el) {
    if (!point) return;
    let pad = 10,
      x = point.clientX + pad,
      y = point.clientY + pad;
    tip_el.style.display = "block";
    let r = tip_el.getBoundingClientRect();
    x > window.innerWidth - r.width - 6 &&
      (x = window.innerWidth - r.width - 6);
    y > window.innerHeight - r.height - 6 &&
      (y = window.innerHeight - r.height - 6);
    x < 6 && (x = 6);
    y < 6 && (y = 6);
    tip_el.style.left = `${Math.round(x)}px`;
    tip_el.style.top = `${Math.round(y)}px`;
  }
  function wire_trade_sales_chart_hovers(panel) {
    let svg = panel.querySelector("svg.nte-sales-hover-chart");
    if (!svg) return;
    let tip = ensure_chart_point_sale_tooltip(),
      hover_dot_g = svg.querySelector(".nte-sales-hover-chart-hover-dot");
    for (let node of svg.querySelectorAll(".nte-sales-hover-chart-hit")) {
      if (node.__nte_chart_point_wired) continue;
      node.__nte_chart_point_wired = !0;
      let move = (ev) => {
          let point = get_trade_sales_pointer_point(ev);
          if (!point) return;
          let raw = node.getAttribute("data-nte-price"),
            price = parseInt(raw, 10);
          if (!Number.isFinite(price)) return;
          if (hover_dot_g) {
            let cx = parseFloat(node.getAttribute("cx")),
              cy = parseFloat(node.getAttribute("cy"));
            Number.isFinite(cx) &&
              Number.isFinite(cy) &&
              (hover_dot_g.setAttribute("transform", `translate(${cx} ${cy})`),
              hover_dot_g.setAttribute("visibility", "visible"));
          }
          let date = node.getAttribute("data-nte-date") || "";
          tip.textContent = date
            ? `${c.commafy(price)} - ${date}`
            : c.commafy(price);
          document.documentElement.classList.contains("light-theme")
            ? (tip.classList.add("is-light"), tip.classList.remove("is-dark"))
            : (tip.classList.add("is-dark"), tip.classList.remove("is-light"));
          position_chart_point_sale_tooltip(point, tip);
        },
        leave = () => hide_chart_point_sale_tooltip();
      node.addEventListener("mouseenter", move);
      node.addEventListener("mousemove", move);
      node.addEventListener("click", move);
      node.addEventListener("touchstart", move, { passive: !0 });
      node.addEventListener("mouseleave", leave);
    }
  }
  function hide_trade_sales_hover_panel() {
    clearTimeout(nte_trade_sales_hover_show_timer);
    clearTimeout(nte_trade_sales_hover_hide_timer);
    nte_trade_sales_hover_active_el = null;
    hide_chart_point_sale_tooltip();
    nte_trade_sales_hover_panel?.classList.remove("is-visible");
    if (nte_trade_sales_hover_panel) {
      nte_trade_sales_hover_panel.dataset.nteSalesExpanded = "0";
      nte_trade_sales_hover_panel.dataset.nteSalesChartFilter = "all";
      nte_trade_sales_hover_panel.__nte_sales_data = null;
      nte_trade_sales_hover_panel.__nte_sales_mode = "";
      nte_trade_sales_hover_panel.__nte_sales_load_failed = !1;
      nte_trade_sales_hover_panel.classList.remove("is-mobile");
      nte_trade_sales_hover_panel.style.left = "-9999px";
      nte_trade_sales_hover_panel.style.top = "-9999px";
    }
  }
  function position_trade_sales_hover_panel(anchor) {
    let panel = ensure_trade_sales_hover_panel();
    if (!anchor || !panel) return;
    let position_anchor =
        anchor.classList?.contains("nte-sales-hover-btn") ||
        anchor.classList?.contains("nte-rap-signal-btn")
          ? anchor.__nte_sales_source ||
            anchor.closest(".item-card-container") ||
            anchor.closest(".nte-sr-card") ||
            anchor.closest(".item-card-link") ||
            anchor.closest(".item-card-thumb-container") ||
            anchor.parentElement ||
            anchor
          : anchor,
      rect = position_anchor.getBoundingClientRect();
    if (!rect.width && !rect.height && anchor.__nte_last_rect)
      rect = anchor.__nte_last_rect;
    let mobile_layout = trade_sales_hover_use_mobile_layout(),
      panel_width = mobile_layout
        ? Math.min(420, window.innerWidth - 12)
        : Math.min(320, window.innerWidth - 16);
    panel.classList.toggle("is-mobile", mobile_layout);
    panel.style.width = `${panel_width}px`;
    panel.style.left = "-9999px";
    panel.style.top = "-9999px";
    panel.classList.add("is-visible");
    let panel_rect = panel.getBoundingClientRect(),
      left,
      top;
    if (mobile_layout) {
      left = Math.max(
        6,
        Math.round((window.innerWidth - panel_rect.width) / 2),
      );
      top = Math.max(8, window.innerHeight - panel_rect.height - 8);
    } else {
      let gap = 10,
        top_candidate = rect.top;
      left = rect.right + gap;
      left + panel_rect.width > window.innerWidth - 8 &&
        (left = rect.left - panel_rect.width - gap);
      left < 8 &&
        (left = Math.max(8, window.innerWidth - panel_rect.width - 8));
      top =
        top_candidate + panel_rect.height > window.innerHeight - 8
          ? Math.max(8, rect.bottom - panel_rect.height)
          : top_candidate;
    }
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }
  // Sales math lives in shared/nte_sales_core.js (also used by the background).
  const parse_trade_sales_time = NteSalesCore.parse_time;
  const format_trade_sales_date = NteSalesCore.format_date;
  const trade_sales_average = NteSalesCore.average;
  const trade_sales_median = NteSalesCore.median;
  const normalize_trade_sales_points = NteSalesCore.normalize_points;
  const compute_trade_sales_summary = NteSalesCore.compute_summary;
  function format_trade_sales_hover_usd(value) {
    let numeric = Number(value) || 0;
    return `$${((numeric * 3) / 1e3).toFixed(2)}`;
  }
  function format_trade_sales_hover_currency(value) {
    return `$${Number(value || 0).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  const trade_sales_recent_preview_count = 4;
  // Some items have 1,000+ sales; rendering them all froze the panel for a frame or two.
  // The chart's "All" range still covers the full history.
  const trade_sales_recent_expanded_max = 250;
  function build_trade_sales_recent_sales_html(summary, expanded = !1) {
    let recent_sales = Array.isArray(summary?.recent_sales)
      ? summary.recent_sales
      : [];
    if (!recent_sales.length)
      return '<div class="nte-sales-hover-note">Sale history unavailable right now.</div>';
    let visible_sales = expanded
        ? recent_sales.slice(0, trade_sales_recent_expanded_max)
        : recent_sales.slice(0, trade_sales_recent_preview_count),
      toggle_html =
        recent_sales.length > trade_sales_recent_preview_count
          ? `<div class="nte-sales-hover-more"><button type="button" class="nte-sales-hover-more-btn" data-nte-sales-toggle="1">${expanded ? "Show fewer sales" : "Show more sales"}</button></div>`
          : "";
    return `<div class="nte-sales-hover-sales"><div class="nte-sales-hover-sales-title">Recent sales</div><div class="nte-sales-hover-sales-list${expanded ? " is-expanded" : ""}">${visible_sales
      .map(
        (sale) => `<div class="nte-sales-hover-sale">
            <span class="nte-sales-hover-sale-date">${String(sale.date_text || "").replace(/[<>]/g, "")}</span>
            <span class="nte-sales-hover-sale-price">${c.commafy(sale.value)}${
              Number(sale.volume) > 1
                ? `<span class="nte-sales-hover-sale-volume">×${Number(sale.volume)}</span>`
                : ""
            }</span>
          </div>`,
      )
      .join("")}</div>${toggle_html}</div>`;
  }
  function sanitize_trade_sales_price_status(value) {
    let status = String(value || "").trim();
    if (!status) return "";
    let normalized = status.toLowerCase().replace(/[^a-z]/g, "");
    return ["invalid", "unknown", "undefined", "null", "none"].includes(
      normalized,
    )
      ? ""
      : status;
  }
  async function fetch_trade_sales_payload(collectible_item_id) {
    if (
      null == collectible_item_id ||
      "" === String(collectible_item_id).trim()
    )
      return null;
    let cid = encodeURIComponent(String(collectible_item_id).trim());
    try {
      let resp = await fetch(
        `https://apis.roblox.com/marketplace-sales/v1/item/${cid}/resale-data`,
        {
          credentials: "include",
        },
      );
      if (resp.ok) return await resp.json().catch(() => null);
    } catch {}
    return null;
  }
  async function fetch_trade_economy_v1_asset_resale(asset_id) {
    let key = `econ1:${asset_id}`;
    let cached = nte_trade_economy_v1_resale_cache.get(key);
    if (cached) return cached;
    let out = null;
    try {
      let resp = await fetch(
        `https://economy.roblox.com/v1/assets/${encodeURIComponent(String(asset_id))}/resale-data`,
        {
          credentials: "include",
        },
      );
      if (resp.ok) out = await resp.json().catch(() => null);
    } catch {}
    nte_trade_economy_v1_resale_cache.set(key, out);
    return out;
  }
  async function fetch_trade_economy_v2_asset_details(asset_id) {
    if (!asset_id) return null;
    let key = `econ2:${asset_id}`;
    let cached = nte_trade_economy_v2_detail_cache.get(key);
    if (cached) return cached;
    let out = null;
    try {
      let resp = await fetch(
        `https://economy.roblox.com/v2/assets/${encodeURIComponent(String(asset_id))}/details`,
        {
          credentials: "include",
        },
      );
      if (resp.ok) out = await resp.json().catch(() => null);
    } catch {}
    nte_trade_economy_v2_detail_cache.set(key, out);
    return out;
  }
  async function fetch_trade_bundle_details(bundle_id) {
    if (!bundle_id) return null;
    let key = `bundle:${bundle_id}`;
    let cached = nte_trade_bundle_detail_cache.get(key);
    if (cached) return cached;
    let out = null;
    try {
      let resp = await fetch(
        `https://catalog.roblox.com/v1/bundles/${encodeURIComponent(String(bundle_id))}/details`,
        {
          credentials: "include",
        },
      );
      if (resp.ok) out = await resp.json().catch(() => null);
    } catch {}
    nte_trade_bundle_detail_cache.set(key, out);
    return out;
  }
  const parse_lowest_resale_price_from_economy_v2 = NteSalesCore.asset_lowest_price;
  const parse_lowest_resale_price_from_bundle_detail = NteSalesCore.bundle_lowest_price;
  const extract_collectible_item_id_from_economy_v2 = NteSalesCore.asset_collectible_id;
  const extract_collectible_item_id_from_bundle_detail = NteSalesCore.bundle_collectible_id;
  function escape_html_attr(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;");
  }
  function trade_sales_chart_hover_dot_markup() {
    return `<g class="nte-sales-hover-chart-hover-dot" visibility="hidden" pointer-events="none"><circle class="nte-sales-hover-chart-hover-dot-halo" cx="0" cy="0" r="10"/><circle class="nte-sales-hover-chart-hover-dot-core" cx="0" cy="0" r="3.75"/></g>`;
  }
  const trade_sales_chart_timeframes = [
    { key: "8h", label: "8H", window_ms: 8 * 36e5 },
    { key: "1d", label: "1D", window_ms: 24 * 36e5 },
    { key: "7d", label: "7D", window_ms: 7 * 864e5 },
    { key: "1m", label: "1M", window_ms: 30 * 864e5 },
    { key: "all", label: "All", window_ms: 0 },
  ];
  function get_trade_sales_chart_filter_key(value) {
    let key = String(value || "").toLowerCase();
    return trade_sales_chart_timeframes.some((option) => option.key === key)
      ? key
      : "all";
  }
  function build_trade_sales_chart_filter_buttons(active_key) {
    let current = get_trade_sales_chart_filter_key(active_key);
    return `<div class="nte-sales-hover-chart-filters">${trade_sales_chart_timeframes
      .map(
        (option) =>
          `<button type="button" class="nte-sales-hover-chart-filter${option.key === current ? " is-active" : ""}" data-nte-sales-chart-filter="${option.key}">${option.label}</button>`,
      )
      .join("")}</div>`;
  }
  function filter_trade_sales_chart_points(points, filter_key) {
    let sorted = Array.isArray(points)
      ? points.slice().sort((a, b) => a.time_ms - b.time_ms)
      : [];
    let current = get_trade_sales_chart_filter_key(filter_key);
    if (!sorted.length || current === "all") return sorted;
    let option = trade_sales_chart_timeframes.find(
      (entry) => entry.key === current,
    );
    if (!option?.window_ms) return sorted;
    let filtered = sorted.filter(
      (point) => Number(point?.time_ms) >= Date.now() - option.window_ms,
    );
    if (filtered.length) return filtered;
    let latest_time = Number(sorted[sorted.length - 1]?.time_ms) || 0;
    if (latest_time <= 0) return [];
    filtered = sorted.filter(
      (point) => Number(point?.time_ms) >= latest_time - option.window_ms,
    );
    return filtered.length ? filtered : sorted.slice(-1);
  }
  function build_trade_sales_chart_header(filter_key) {
    return `<div class="nte-sales-hover-chart-head"><div class="nte-sales-hover-sales-title">Sales history</div>${build_trade_sales_chart_filter_buttons(filter_key)}</div>`;
  }
  function build_trade_sales_chart_empty_state(filter_key) {
    return `<div class="nte-sales-hover-chart-wrap">${build_trade_sales_chart_header(filter_key)}<div class="nte-sales-hover-chart-empty">No sales in range.</div></div>`;
  }
  function build_trade_sales_single_chart_svg(point, chart_head) {
    let W = 280,
      H = 84,
      cx = Math.round(W / 2),
      y = 34,
      base_y = H - 16,
      dtxt = escape_html_attr(format_trade_sales_date(point.time_ms));
    return `<div class="nte-sales-hover-chart-wrap">${chart_head}<svg class="nte-sales-hover-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <line class="nte-sales-hover-chart-grid" x1="22" y1="${base_y}" x2="${W - 22}" y2="${base_y}" />
      <line class="nte-sales-hover-chart-single-guide" x1="${cx}" y1="20" x2="${cx}" y2="${base_y}" />
      <text class="nte-sales-hover-chart-single-value" x="${cx}" y="17" text-anchor="middle">${c.commafy(point.value)}</text>
      <circle class="nte-sales-hover-chart-single-halo" cx="${cx}" cy="${y}" r="11"></circle>
      <circle class="nte-sales-hover-chart-single-dot" cx="${cx}" cy="${y}" r="5"></circle>
      <text class="nte-sales-hover-chart-single-date" x="${cx}" y="${H - 4}" text-anchor="middle">${dtxt}</text>
      <circle class="nte-sales-hover-chart-hit" cx="${cx}" cy="${y}" r="14" data-nte-price="${point.value}" data-nte-date="${dtxt}"></circle>
      ${trade_sales_chart_hover_dot_markup()}
    </svg></div>`;
  }
  function build_trade_sales_sparse_chart_svg(sorted, chart_head) {
    let W = 280,
      H = 84,
      pad_x = 18,
      pad_top = 12,
      pad_bottom = 18,
      inner_w = W - 2 * pad_x,
      inner_h = H - pad_top - pad_bottom;
    let vals = sorted.map((p) => p.value),
      vmin = Math.min(...vals),
      vmax = Math.max(...vals);
    vmax <= vmin && (vmax = vmin + 1);
    let step = sorted.length > 1 ? inner_w / (sorted.length - 1) : 0,
      x_at = (index) => pad_x + step * index,
      y_at = (value) =>
        pad_top + (1 - (value - vmin) / (vmax - vmin)) * inner_h;
    let guides = sorted
        .map((p, index) => {
          let x = x_at(index).toFixed(1),
            y = y_at(p.value).toFixed(1);
          return `<line class="nte-sales-hover-chart-sparse-guide" x1="${x}" y1="${y}" x2="${x}" y2="${H - pad_bottom + 2}" />`;
        })
        .join(""),
      pts = sorted
        .map(
          (p, index) => `${x_at(index).toFixed(1)},${y_at(p.value).toFixed(1)}`,
        )
        .join(" "),
      dates = sorted
        .map((p, index) => {
          let x = x_at(index).toFixed(1),
            d = String(format_trade_sales_date(p.time_ms) || "").replace(
              /[<>]/g,
              "",
            );
          return `<text class="nte-sales-hover-chart-sparse-date" x="${x}" y="${H - 4}" text-anchor="middle">${d}</text>`;
        })
        .join(""),
      visible_dots = sorted
        .map((p, index) => {
          let x = x_at(index).toFixed(1),
            y = y_at(p.value).toFixed(1);
          return `<circle class="nte-sales-hover-chart-sparse-dot" cx="${x}" cy="${y}" r="4.1"></circle>`;
        })
        .join(""),
      hit_layer = sorted
        .map((p, index) => {
          let x = x_at(index).toFixed(1),
            y = y_at(p.value).toFixed(1),
            d = escape_html_attr(format_trade_sales_date(p.time_ms));
          return `<circle class="nte-sales-hover-chart-hit" cx="${x}" cy="${y}" r="12" data-nte-price="${p.value}" data-nte-date="${d}"></circle>`;
        })
        .join("");
    return `<div class="nte-sales-hover-chart-wrap">${chart_head}<svg class="nte-sales-hover-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <line class="nte-sales-hover-chart-grid" x1="${pad_x}" y1="${H - pad_bottom + 2}" x2="${W - pad_x}" y2="${H - pad_bottom + 2}" />
      ${guides}
      <polyline class="nte-sales-hover-chart-line is-sparse" points="${pts}" pointer-events="none" />
      ${visible_dots}
      ${hit_layer}
      ${dates}
      ${trade_sales_chart_hover_dot_markup()}
    </svg></div>`;
  }
  function rerender_trade_sales_hover_panel(panel) {
    if (!panel?.__nte_sales_data) return;
    panel.__nte_sales_mode === "rap_signal"
      ? render_trade_rap_signal_data(
          panel.__nte_sales_data,
          !!panel.__nte_sales_load_failed,
        )
      : render_trade_sales_hover_data(panel.__nte_sales_data);
  }
  function build_trade_sales_chart_svg(points, filter_key = "all") {
    let active_filter = get_trade_sales_chart_filter_key(filter_key),
      sorted = filter_trade_sales_chart_points(points, active_filter),
      chart_head = build_trade_sales_chart_header(active_filter);
    if (Array.isArray(points) && points.length && !sorted.length)
      return build_trade_sales_chart_empty_state(active_filter);
    if (sorted.length === 1)
      return build_trade_sales_single_chart_svg(sorted[0], chart_head);
    if (sorted.length < 2) return "";
    if (sorted.length < 5)
      return build_trade_sales_sparse_chart_svg(sorted, chart_head);
    let W = 280,
      H = 84,
      pad = 6,
      inner_w = W - 2 * pad,
      inner_h = H - 2 * pad;
    let vals = sorted.map((p) => p.value),
      t0 = sorted[0].time_ms,
      t1 = sorted[sorted.length - 1].time_ms,
      vmin = Math.min(...vals),
      vmax = Math.max(...vals);
    t1 <= t0 && (t1 = t0 + 1);
    vmax <= vmin && (vmax = vmin + 1);
    let x_at = (t) => pad + ((t - t0) / (t1 - t0)) * inner_w,
      y_at = (v) => pad + (1 - (v - vmin) / (vmax - vmin)) * inner_h;
    let pts = sorted
      .map((p) => `${x_at(p.time_ms).toFixed(1)},${y_at(p.value).toFixed(1)}`)
      .join(" ");
    let area =
      `M ${x_at(sorted[0].time_ms).toFixed(1)} ${H - pad} L ` +
      sorted
        .map((p) => `${x_at(p.time_ms).toFixed(1)},${y_at(p.value).toFixed(1)}`)
        .join(" L ") +
      ` L ${x_at(sorted[sorted.length - 1].time_ms).toFixed(1)} ${H - pad} Z`;
    let hit_layer = sorted
      .map((p) => {
        let x = x_at(p.time_ms).toFixed(1),
          y = y_at(p.value).toFixed(1),
          d = escape_html_attr(format_trade_sales_date(p.time_ms));
        return `<circle class="nte-sales-hover-chart-hit" cx="${x}" cy="${y}" r="12" data-nte-price="${p.value}" data-nte-date="${d}"></circle>`;
      })
      .join("");
    return `<div class="nte-sales-hover-chart-wrap">${chart_head}<svg class="nte-sales-hover-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <line class="nte-sales-hover-chart-grid" x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" />
      <path class="nte-sales-hover-chart-area" d="${area}" />
      <polyline class="nte-sales-hover-chart-line" points="${pts}" pointer-events="none" />
      ${hit_layer}
      ${trade_sales_chart_hover_dot_markup()}
    </svg></div>`;
  }
  function get_trade_sales_hover_context_from_element(el) {
    let source_el = el?.__nte_sales_source || el;
    let data_el =
      source_el?.closest?.(
        ".item-card-container,.trade-request-item,.nte-sr-card",
      ) ||
      el?.closest?.(".item-card-container,.trade-request-item,.nte-sr-card") ||
      source_el;
    let item =
      el?.__nte_sales_item ||
      source_el?.__nte_sales_item ||
      data_el?.__nte_sales_item ||
      null;
    let fallback_target_id =
        c.getItemIdFromElement(data_el) ||
        c.getItemIdFromElement(source_el) ||
        0,
      fallback_name =
        c.getItemNameFromElement(data_el) ||
        c.getItemNameFromElement(source_el) ||
        "Item",
      fallback_price_el =
        data_el?.querySelector?.(".item-card-price, .item-value") ||
        source_el?.querySelector?.(".item-card-price, .item-value"),
      fallback_rap = (() => {
        if (!fallback_price_el) return 0;
        let t = fallback_price_el.cloneNode(true);
        for (let e of t.querySelectorAll(
          ".valueSpan,.icon-rolimons,.icon-link,br",
        ))
          e.remove();
        let r = (t.textContent || "").match(/\d[\d,]*/);
        return r ? parseInt(r[0].replace(/,/g, ""), 10) || 0 : 0;
      })();
    if (item) {
      let normalized = {
        ...item,
        targetId:
          item.targetId ||
          item.itemTarget?.targetId ||
          item.assetId ||
          item.itemId ||
          fallback_target_id ||
          0,
        itemType: item.itemType || item.itemTarget?.itemType || "Asset",
        name: item.name || item.itemName || fallback_name || "Item",
        rap: item.rap ?? item.recentAveragePrice ?? fallback_rap ?? 0,
      };
      let meta = get_trade_search_item_meta(normalized);
      return {
        name: normalized.name || "Item",
        target_id: normalized.targetId || 0,
        item_type: normalized.itemType || "Asset",
        rap: normalized.rap || 0,
        has_value: !!meta.hasValue,
        value: meta.value,
        rolimons_id: meta.rolimonsId,
        collectible_item_id:
          item.collectibleItemId || normalized.collectibleItemId || null,
        serial_number: item.serialNumber ?? null,
        is_on_hold: !!item.isOnHold,
        is_projected: !!meta.isProjected,
        demand: Number.isFinite(meta.demand) ? meta.demand : -1,
        demand_label:
          Number.isFinite(meta.demand) && meta.demand >= 0
            ? meta.demandLabel
            : "No",
      };
    }
    let target_id = fallback_target_id,
      name = fallback_name,
      price_el = fallback_price_el,
      rap = (() => {
        if (!price_el) return 0;
        let t = price_el.cloneNode(true);
        for (let e of t.querySelectorAll(
          ".valueSpan,.icon-rolimons,.icon-link,br",
        ))
          e.remove();
        let r = (t.textContent || "").match(/\d[\d,]*/);
        return r ? parseInt(r[0].replace(/,/g, ""), 10) || 0 : 0;
      })(),
      base = get_trade_el_value_ctx(data_el, target_id, name, rap),
      item_type =
        base.itemType ||
        (data_el.querySelector('a[href*="/bundles/"]') ||
        data_el.querySelector('[thumbnail-type="BundleThumbnail"]')
          ? "Bundle"
          : "Asset"),
      serial_text = data_el.querySelector(".limited-number")?.textContent || "",
      serial_number = parseInt(serial_text.replace(/[^\d]/g, ""), 10);
    Number.isFinite(serial_number) || (serial_number = null);
    let meta = get_trade_search_item_meta({
      targetId: base.targetId || target_id || 0,
      name: base.name || name || "Item",
      rap: base.rap || rap || 0,
      itemType: item_type,
    });
    return base.targetId || target_id
      ? {
          name: base.name || name || "Item",
          target_id: base.targetId || target_id || 0,
          item_type,
          rap: base.rap || rap || 0,
          has_value: !!meta.hasValue,
          value: meta.value,
          rolimons_id: meta.rolimonsId,
          collectible_item_id: base.collectibleItemId || null,
          serial_number,
          is_on_hold: !1,
          is_projected: !!meta.isProjected,
          demand: Number.isFinite(meta.demand) ? meta.demand : -1,
          demand_label: meta.demand >= 0 ? meta.demandLabel : "No",
        }
      : null;
  }
  async function fetch_trade_sales_hover_data(ctx) {
    let cache_key = `${ctx.collectible_item_id || ""}:${ctx.item_type}:${ctx.target_id}:${ctx.rap}:${ctx.value}`;
    let cache_entry = nte_trade_sales_hover_data_cache.get(cache_key);
    if (cache_entry) return cache_entry;
    let bundle_detail =
      "Bundle" === ctx.item_type && ctx.target_id
        ? await fetch_trade_bundle_details(ctx.target_id)
        : null;
    let econ_v2 =
      !bundle_detail && ctx.target_id
        ? await fetch_trade_economy_v2_asset_details(ctx.target_id)
        : null;
    let collectible_item_id =
      ctx.collectible_item_id ||
      extract_collectible_item_id_from_bundle_detail(bundle_detail) ||
      extract_collectible_item_id_from_economy_v2(econ_v2) ||
      null;
    let sales_payload = collectible_item_id
      ? await fetch_trade_sales_payload(collectible_item_id)
      : null;
    let pts = normalize_trade_sales_points(sales_payload);
    if (
      (!pts.length || !sales_payload) &&
      ctx.target_id &&
      ctx.item_type !== "Bundle"
    ) {
      let eco1 = await fetch_trade_economy_v1_asset_resale(ctx.target_id);
      if (eco1 && normalize_trade_sales_points(eco1).length)
        sales_payload = eco1;
    }
    let summary = compute_trade_sales_summary(
      sales_payload || {},
      ctx.rap || 0,
    );
    let lowest_price =
      parse_lowest_resale_price_from_bundle_detail(bundle_detail) ||
      parse_lowest_resale_price_from_economy_v2(econ_v2);
    let chart_points = normalize_trade_sales_points(sales_payload || {});
    let price_status = "",
      is_off_sale = !1;
    if (bundle_detail) {
      let sale_status = sanitize_trade_sales_price_status(
        bundle_detail?.collectibleItemDetail?.saleStatus ||
          bundle_detail?.CollectibleItemDetail?.SaleStatus ||
          "",
      );
      let normalized_sale_status = sale_status
        .toLowerCase()
        .replace(/[^a-z]/g, "");
      if (sale_status) {
        price_status = sale_status;
        if (["offsale", "notforsale"].includes(normalized_sale_status))
          is_off_sale = !0;
      } else if (bundle_detail?.product?.isForSale === !1) {
        is_off_sale = !0;
        price_status = "Offsale";
      }
    } else if (econ_v2) {
      if (econ_v2.IsForSale === !1 || econ_v2.isForSale === !1)
        (is_off_sale = !0), (price_status = "Not for sale");
      else if (econ_v2.IsLimited === !0 || econ_v2.isLimited === !0)
        price_status = price_status || "Limited";
    }
    let resale_active =
      (Number.isFinite(lowest_price) && lowest_price > 0) ||
      (Array.isArray(chart_points) && chart_points.length > 0) ||
      (Array.isArray(summary?.recent_sales) && summary.recent_sales.length > 0);
    let normalized_price_status = String(price_status)
      .toLowerCase()
      .replace(/[^a-z]/g, "");
    if (resale_active) {
      is_off_sale = !1;
      if (["notforsale", "offsale"].includes(normalized_price_status))
        price_status = "";
    }
    price_status = sanitize_trade_sales_price_status(price_status);
    let routility_usd = get_trade_sales_hover_routility_usd(ctx);
    let data = {
      ...ctx,
      collectible_item_id,
      sales_payload,
      summary,
      chart_points,
      lowest_price,
      price_status,
      is_off_sale,
      routility_usd,
    };
    // A failed sales fetch (429/5xx/network) was cached as "no sales" for 5
    // minutes; keep only real answers so the next open tries again.
    if (sales_payload) nte_trade_sales_hover_data_cache.set(cache_key, data);
    return data;
  }
  function render_trade_sales_hover_loading(ctx) {
    hide_chart_point_sale_tooltip();
    let panel = ensure_trade_sales_hover_panel();
    panel.dataset.nteSalesExpanded = "0";
    panel.dataset.nteSalesChartFilter = "all";
    panel.__nte_sales_data = null;
    panel.__nte_sales_mode = "";
    panel.__nte_sales_load_failed = !1;
    panel.innerHTML = `<div class="nte-sales-hover-head"><div class="nte-sales-hover-title">${String(ctx?.name || "Item").replace(/[<>]/g, "")}${
      ctx?.serial_number != null
        ? ` <span class="nte-sales-hover-serial">#${ctx.serial_number}</span>`
        : ""
    }</div>${trade_sales_hover_close_markup()}</div><div class="nte-sales-hover-loading"><div style="margin-top:6px;">RAP: ${c.commafy(ctx?.rap || 0)}${
      ctx?.value ? ` - Value: ${c.commafy(ctx.value)}` : ""
    }</div><div style="margin-top:6px;">Loading sale data...</div></div>`;
    wire_trade_sales_hover_panel_controls(panel);
  }
  function render_trade_sales_hover_data(data) {
    let panel = ensure_trade_sales_hover_panel();
    panel.__nte_sales_data = data;
    panel.__nte_sales_mode = "sales";
    panel.__nte_sales_load_failed = !1;
    let badges = "";
    data.is_projected &&
      (badges += '<span class="nte-sales-hover-badge warn">Projected</span>');
    data.summary?.is_probably_projected &&
      (badges += '<span class="nte-sales-hover-badge danger">RAP Spike</span>');
    data.is_on_hold &&
      (badges += '<span class="nte-sales-hover-badge warn">On Hold</span>');
    data.is_off_sale &&
      (badges += '<span class="nte-sales-hover-badge">Offsale</span>');
    data.item_type === "Bundle" &&
      (badges += '<span class="nte-sales-hover-badge">Bundle</span>');
    let recent_sales_html = build_trade_sales_recent_sales_html(
      data.summary,
      panel.dataset.nteSalesExpanded === "1",
    );
    let demand_esc = String(data.demand_label || "").replace(/[<>]/g, ""),
      demand_cls = trade_sales_hover_demand_value_class(data.demand_label),
      demand_block =
        "No" === data.demand_label
          ? `<span class="nte-sales-hover-sub-line"><span class="nte-sales-hover-demand-prelude">Rolimons demand: </span><span class="nte-demand-tier is-none">none</span></span>`
          : `<span class="nte-sales-hover-sub-line"><span class="nte-sales-hover-demand-prelude">Rolimons demand: </span><strong class="nte-demand-tier ${demand_cls}">${demand_esc}</strong></span>`,
      price_tail = data.price_status
        ? `<span class="nte-sales-hover-sub-sep" aria-hidden="true">-</span><span class="nte-sales-hover-price-status">${String(data.price_status).replace(/[<>]/g, "")}</span>`
        : "";
    let usd_basis = Number(
        data.value ||
          data.summary?.avg_30 ||
          data.summary?.rap ||
          data.rap ||
          0,
      ),
      usd_note =
        data.routility_usd > 0
          ? `<div class="nte-sales-hover-note">Routility USD: <strong class="nte-sales-hover-usd">${format_trade_sales_hover_currency(data.routility_usd)}</strong></div>`
          : `<div class="nte-sales-hover-note">Est. USD @ $3/1k: <strong class="nte-sales-hover-usd">${format_trade_sales_hover_usd(usd_basis)}</strong></div>`,
      chart_filter = get_trade_sales_chart_filter_key(
        panel.dataset.nteSalesChartFilter,
      ),
      chart_html = build_trade_sales_chart_svg(
        Array.isArray(data.chart_points) ? data.chart_points : [],
        chart_filter,
      );
    panel.innerHTML = `
      <div class="nte-sales-hover-head">
        <div>
          <div class="nte-sales-hover-title">${String(data.name || "Item").replace(/[<>]/g, "")}${
            data.serial_number != null
              ? ` <span class="nte-sales-hover-serial">#${data.serial_number}</span>`
              : ""
          }</div>
          <div class="nte-sales-hover-sub">
            ${demand_block}${price_tail}
          </div>
        </div>
        ${trade_sales_hover_close_markup()}
      </div>
      ${badges ? `<div class="nte-sales-hover-badges">${badges}</div>` : ""}
      <div class="nte-sales-hover-grid">
        <div class="nte-sales-hover-stat"><div class="nte-sales-hover-label">RAP</div><div class="nte-sales-hover-value">${c.commafy(data.summary?.rap || data.rap || 0)}</div></div>
        <div class="nte-sales-hover-stat"><div class="nte-sales-hover-label">Value</div><div class="nte-sales-hover-value">${c.commafy(data.value || data.rap || 0)}</div></div>
        <div class="nte-sales-hover-stat"><div class="nte-sales-hover-label">7D Avg</div><div class="nte-sales-hover-value">${c.commafy(data.summary?.avg_7 || data.rap || 0)}</div></div>
        <div class="nte-sales-hover-stat"><div class="nte-sales-hover-label">30D Avg</div><div class="nte-sales-hover-value">${c.commafy(data.summary?.avg_30 || data.rap || 0)}</div></div>
      </div>
      ${Number.isFinite(data.lowest_price) && data.lowest_price > 0 ? `<div class="nte-sales-hover-note">Lowest price: <strong>${c.commafy(data.lowest_price)}</strong></div>` : `<div class="nte-sales-hover-note">Lowest price: <strong>-</strong> <span style="opacity:.75">(sign in / not reselling)</span></div>`}
      ${usd_note}
      ${chart_html}
      ${recent_sales_html}
    `;
    wire_trade_sales_hover_panel_controls(panel);
    wire_trade_sales_chart_hovers(panel);
  }
  function get_trade_rap_signal_context_from_element(el) {
    let cached = el?.__nte_rap_signal_ctx;
    if (cached?.rap_signal) return cached;
    let ctx = get_trade_sales_hover_context_from_element(el);
    if (!ctx) return null;
    let rap_signal = get_trade_rap_signal_info(ctx);
    return rap_signal ? { ...ctx, rap_signal } : null;
  }
  function render_trade_rap_signal_loading(ctx) {
    hide_chart_point_sale_tooltip();
    let panel = ensure_trade_sales_hover_panel(),
      signal = ctx?.rap_signal || get_trade_rap_signal_info(ctx),
      badge = signal
        ? `<div class="nte-sales-hover-badges"><span class="nte-sales-hover-badge ${signal.badge_class}">${signal.label}</span></div>`
        : "";
    panel.dataset.nteSalesExpanded = "0";
    panel.dataset.nteSalesChartFilter = "all";
    panel.__nte_sales_data = null;
    panel.__nte_sales_mode = "";
    panel.__nte_sales_load_failed = !1;
    panel.innerHTML = `<div class="nte-sales-hover-head"><div class="nte-sales-hover-title">${String(ctx?.name || "Item").replace(/[<>]/g, "")}${
      ctx?.serial_number != null
        ? ` <span class="nte-sales-hover-serial">#${ctx.serial_number}</span>`
        : ""
    }</div>${trade_sales_hover_close_markup()}</div>${badge}<div class="nte-sales-hover-loading"><div style="margin-top:6px;">RAP: ${c.commafy(ctx?.rap || 0)}${
      ctx?.value ? ` - Value: ${c.commafy(ctx.value)}` : ""
    }</div><div style="margin-top:6px;">Loading lowest price and sales chart...</div></div>`;
    wire_trade_sales_hover_panel_controls(panel);
  }
  function render_trade_rap_signal_data(data, load_failed = !1) {
    let panel = ensure_trade_sales_hover_panel(),
      signal = data?.rap_signal || get_trade_rap_signal_info(data);
    if (!signal) {
      panel.__nte_sales_data = null;
      panel.__nte_sales_mode = "";
      panel.__nte_sales_load_failed = !!load_failed;
      panel.innerHTML = `<div class="nte-sales-hover-head"><div class="nte-sales-hover-title">RAP signal</div>${trade_sales_hover_close_markup()}</div><div class="nte-sales-hover-empty">This item no longer qualifies for a RAP signal.</div>`;
      wire_trade_sales_hover_panel_controls(panel);
      return;
    }
    panel.__nte_sales_data = data;
    panel.__nte_sales_mode = "rap_signal";
    panel.__nte_sales_load_failed = !!load_failed;
    let demand_esc = String(data.demand_label || "").replace(/[<>]/g, ""),
      demand_cls = trade_sales_hover_demand_value_class(data.demand_label),
      demand_block =
        "No" === data.demand_label
          ? `<span class="nte-sales-hover-sub-line"><span class="nte-sales-hover-demand-prelude">Rolimons demand: </span><span class="nte-demand-tier is-none">none</span></span>`
          : `<span class="nte-sales-hover-sub-line"><span class="nte-sales-hover-demand-prelude">Rolimons demand: </span><strong class="nte-demand-tier ${demand_cls}">${demand_esc}</strong></span>`,
      badges = `<span class="nte-sales-hover-badge ${signal.badge_class}">${signal.label}</span>`,
      current_rap = data.summary?.rap || data.rap || 0;
    let status_note = signal.is_over
        ? `This item might raise to <strong>${c.commafy(signal.target_value)}</strong> since it's at <strong>${c.commafy(current_rap)}</strong> RAP.`
        : `This item might drop to <strong>${c.commafy(signal.target_value)}</strong> since it's at <strong>${c.commafy(current_rap)}</strong> RAP.`,
      chart_filter = get_trade_sales_chart_filter_key(
        panel.dataset.nteSalesChartFilter,
      ),
      chart_html = build_trade_sales_chart_svg(
        Array.isArray(data.chart_points) ? data.chart_points : [],
        chart_filter,
      ),
      lowest_price_html =
        Number.isFinite(data.lowest_price) && data.lowest_price > 0
          ? `<div class="nte-sales-hover-note">Lowest price: <strong>${c.commafy(data.lowest_price)}</strong></div>`
          : load_failed
            ? `<div class="nte-sales-hover-note">Lowest price and sales history could not be loaded right now.</div>`
            : `<div class="nte-sales-hover-note">Lowest price: <strong>-</strong> <span style="opacity:.75">(sign in / not reselling)</span></div>`,
      chart_or_note =
        chart_html ||
        (load_failed
          ? ""
          : '<div class="nte-sales-hover-note">Sales history unavailable right now.</div>');
    panel.innerHTML = `
      <div class="nte-sales-hover-head">
        <div>
          <div class="nte-sales-hover-title">${String(data.name || "Item").replace(/[<>]/g, "")}${
            data.serial_number != null
              ? ` <span class="nte-sales-hover-serial">#${data.serial_number}</span>`
              : ""
          }</div>
          <div class="nte-sales-hover-sub">
            ${demand_block}
          </div>
        </div>
        ${trade_sales_hover_close_markup()}
      </div>
      <div class="nte-sales-hover-badges">${badges}</div>
      <div class="nte-sales-hover-note">${status_note}</div>
      <div class="nte-sales-hover-grid">
        <div class="nte-sales-hover-stat"><div class="nte-sales-hover-label">RAP</div><div class="nte-sales-hover-value">${c.commafy(current_rap)}</div></div>
        <div class="nte-sales-hover-stat"><div class="nte-sales-hover-label">Value</div><div class="nte-sales-hover-value">${c.commafy(data.value || data.rap || 0)}</div></div>
      </div>
      ${lowest_price_html}
      ${chart_or_note}
      <div class="nte-sales-hover-note"><span style="opacity:.86">This may be wrong. Some sub-100k items are still proof based, and we cannot know for certain.</span></div>
    `;
    wire_trade_sales_hover_panel_controls(panel);
    wire_trade_sales_chart_hovers(panel);
  }
  function show_trade_rap_signal_hover_from_element(el) {
    let ctx =
      el?.__nte_rap_signal_ctx || get_trade_rap_signal_context_from_element(el);
    if (!ctx) return;
    clearTimeout(nte_trade_sales_hover_hide_timer);
    nte_trade_sales_hover_active_el = el;
    render_trade_rap_signal_loading(ctx);
    position_trade_sales_hover_panel(el);
    let request_token = ++nte_trade_sales_hover_request_token;
    fetch_trade_sales_hover_data(ctx)
      .then((data) => {
        if (
          request_token !== nte_trade_sales_hover_request_token ||
          nte_trade_sales_hover_active_el !== el
        )
          return;
        render_trade_rap_signal_data(data);
        position_trade_sales_hover_panel(el);
      })
      .catch(() => {
        if (
          request_token !== nte_trade_sales_hover_request_token ||
          nte_trade_sales_hover_active_el !== el
        )
          return;
        render_trade_rap_signal_data(
          { ...ctx, chart_points: [], lowest_price: null },
          !0,
        );
        position_trade_sales_hover_panel(el);
      });
  }
  function show_trade_sales_hover_from_element(el) {
    let ctx = get_trade_sales_hover_context_from_element(el);
    if (!ctx) {
      console.warn("[NTE] Sales hover: no context for", el);
      return;
    }
    clearTimeout(nte_trade_sales_hover_hide_timer);
    nte_trade_sales_hover_active_el = el;
    render_trade_sales_hover_loading(ctx);
    position_trade_sales_hover_panel(el);
    let request_token = ++nte_trade_sales_hover_request_token;
    fetch_trade_sales_hover_data(ctx)
      .then((data) => {
        if (
          request_token !== nte_trade_sales_hover_request_token ||
          nte_trade_sales_hover_active_el !== el
        )
          return;
        render_trade_sales_hover_data(data);
        position_trade_sales_hover_panel(el);
      })
      .catch(() => {
        if (
          request_token !== nte_trade_sales_hover_request_token ||
          nte_trade_sales_hover_active_el !== el
        )
          return;
        hide_chart_point_sale_tooltip();
        let panel = ensure_trade_sales_hover_panel();
        panel.__nte_sales_data = null;
        panel.__nte_sales_mode = "";
        panel.__nte_sales_load_failed = !1;
        panel.innerHTML = `<div class="nte-sales-hover-head"><div class="nte-sales-hover-title">Sale data</div>${trade_sales_hover_close_markup()}</div><div class="nte-sales-hover-empty">Sale data could not be loaded.</div>`;
        wire_trade_sales_hover_panel_controls(panel);
        position_trade_sales_hover_panel(el);
      });
  }
  function create_trade_sales_hover_button() {
    let btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nte-sales-hover-btn";
    btn.setAttribute("aria-label", "Sale data - click to view");
    btn.setAttribute("title", "Sale data");
    btn.tabIndex = 0;
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path class="nte-sales-hover-btn-glyph" d="M12 5.2v13.6"/><path class="nte-sales-hover-btn-glyph" d="M15.1 8.5c0-1.6-1.2-2.5-3.1-2.5-2 0-3.4 1.1-3.4 2.7 0 2 1.6 2.5 3.4 2.8 1.9.3 3.4.9 3.4 2.9 0 1.7-1.4 2.8-3.5 2.8-2.1 0-3.5-1.1-3.5-2.8"/></svg>';
    wire_trade_thumb_button_press(btn);
    let activate = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      btn.classList.remove("nte-sales-btn-pop");
      void btn.offsetWidth;
      btn.classList.add("nte-sales-btn-pop");
      btn.__nte_last_rect = btn.getBoundingClientRect();
      clearTimeout(nte_trade_sales_hover_hide_timer);
      clearTimeout(nte_trade_sales_hover_show_timer);
      if (
        nte_trade_sales_hover_active_el === btn &&
        nte_trade_sales_hover_panel?.classList.contains("is-visible")
      ) {
        hide_trade_sales_hover_panel();
        return;
      }
      show_trade_sales_hover_from_element(btn);
    };
    btn.addEventListener(
      "pointerdown",
      (ev) => {
        if ("mouse" === ev.pointerType && 0 !== ev.button) return;
        ev.stopPropagation();
      },
      true,
    );
    btn.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    btn.addEventListener("click", activate, true);
    return btn;
  }
  function wire_trade_thumb_button_press(btn) {
    if (!btn || btn.__nte_trade_thumb_press_bound) return;
    btn.__nte_trade_thumb_press_bound = !0;
    let clear = () => {
      clearTimeout(btn.__nte_press_clear_timer);
      btn.__nte_press_clear_timer = 0;
      btn.classList.remove("is-pressed");
    };
    let arm = () => {
      btn.classList.add("is-pressed");
      clearTimeout(btn.__nte_press_clear_timer);
      // Keep the press frame visible long enough to read as a click.
      btn.__nte_press_clear_timer = setTimeout(clear, 160);
    };
    btn.addEventListener(
      "pointerdown",
      (ev) => {
        if ("mouse" === ev.pointerType && 0 !== ev.button) return;
        arm();
      },
      true,
    );
    btn.addEventListener("pointerup", () => {
      clearTimeout(btn.__nte_press_clear_timer);
      btn.__nte_press_clear_timer = setTimeout(clear, 80);
    });
    btn.addEventListener("pointercancel", clear);
    btn.addEventListener("blur", clear);
    btn.addEventListener("dragstart", clear);
  }
  function create_trade_rap_signal_button() {
    let btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nte-rap-signal-btn";
    btn.tabIndex = 0;
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle class="nte-rap-signal-shell" cx="12" cy="12" r="9.15"/><path class="nte-rap-signal-chevron-over" d="M8.95 14.2 12 9.7l3.05 4.5"/><path class="nte-rap-signal-chevron-under" d="M8.95 9.8 12 14.3l3.05-4.5"/></svg>';
    wire_trade_thumb_button_press(btn);
    let activate = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      btn.__nte_last_rect = btn.getBoundingClientRect();
      clearTimeout(nte_trade_sales_hover_hide_timer);
      clearTimeout(nte_trade_sales_hover_show_timer);
      if (
        nte_trade_sales_hover_active_el === btn &&
        nte_trade_sales_hover_panel?.classList.contains("is-visible")
      ) {
        hide_trade_sales_hover_panel();
        return;
      }
      show_trade_rap_signal_hover_from_element(btn);
    };
    btn.addEventListener(
      "pointerdown",
      (ev) => {
        if ("mouse" === ev.pointerType && 0 !== ev.button) return;
        ev.stopPropagation();
      },
      true,
    );
    btn.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    btn.addEventListener("click", activate, true);
    return btn;
  }
  function update_trade_rap_signal_button(btn, ctx) {
    let signal = ctx?.rap_signal;
    if (!btn || !signal) return;
    btn.classList.toggle("is-over", !!signal.is_over);
    btn.classList.toggle("is-under", !signal.is_over);
    btn.setAttribute(
      "aria-label",
      `${signal.label} indicator - click to view details`,
    );
    btn.setAttribute("title", `${signal.label} - click for details`);
    btn.__nte_rap_signal_ctx = ctx;
  }
  function sync_trade_card_overlay_host(card, host) {
    if (!(card instanceof Element) || !(host instanceof Element)) return;
    if ("static" === getComputedStyle(card).position)
      card.style.position = "relative";
    // Must stay out of document flow or it pushes captions down.
    host.style.setProperty("position", "absolute", "important");
    host.style.setProperty("pointer-events", "none", "important");
    host.style.setProperty("z-index", "20", "important");
    host.style.setProperty("overflow", "visible", "important");
    host.style.setProperty("margin", "0", "important");
    host.style.setProperty("padding", "0", "important");
    host.style.setProperty("border", "0", "important");
    host.style.boxSizing = "border-box";
    host.style.aspectRatio = "";
    host.style.maxWidth = "160px";
    host.style.maxHeight = "160px";
    let thumb =
      card.querySelector(".item-card-thumb-container") ||
      card.querySelector(".item-card-thumb-container-inner") ||
      card.querySelector(".thumbnail-2d-container") ||
      null;
    if (!thumb) {
      // Keep last good size if React briefly empties the thumb — zeroing /
      // hiding every sync made the sales button flicker.
      if (!host.__nte_overlay_sized) {
        host.style.setProperty("left", "0", "important");
        host.style.setProperty("top", "0", "important");
        host.style.width = "0";
        host.style.height = "0";
        host.style.visibility = "hidden";
      }
      return;
    }
    let cr = card.getBoundingClientRect(),
      tr = thumb.getBoundingClientRect();
    let left = Math.round(tr.left - cr.left),
      top = Math.round(tr.top - cr.top),
      width = Math.round(tr.width),
      height = Math.round(tr.height);
    // Mid-swap measurements can be bad — keep the last good rect instead of
    // flashing the host to hidden/0x0 (that flickered sales/RAP buttons).
    if (
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < 8 ||
      height < 8 ||
      width > 220 ||
      height > 220 ||
      left < -4 ||
      top < -4 ||
      left > cr.width + 4 ||
      top > cr.height + 4
    ) {
      if (!host.__nte_overlay_sized) {
        host.style.setProperty("left", "0", "important");
        host.style.setProperty("top", "0", "important");
        host.style.width = "0";
        host.style.height = "0";
        host.style.visibility = "hidden";
      }
      return;
    }
    host.style.visibility = "";
    host.__nte_overlay_sized = !0;
    let rect_key = `${Math.max(0, left)}|${Math.max(0, top)}|${width}|${height}`;
    if (host.__nte_overlay_rect === rect_key) return;
    host.__nte_overlay_rect = rect_key;
    host.style.setProperty("left", `${Math.max(0, left)}px`, "important");
    host.style.setProperty("top", `${Math.max(0, top)}px`, "important");
    host.style.width = `${width}px`;
    host.style.height = `${height}px`;
  }
  function ensure_trade_card_overlay_host(card) {
    if (!(card instanceof Element)) return null;
    if (card.classList?.contains("trade-request-item")) {
      if ("static" === getComputedStyle(card).position)
        card.style.position = "relative";
      return card;
    }
    let host = card.querySelector(":scope > .nte-thumb-overlay-host");
    if (!host) {
      host = document.createElement("div");
      host.className = "nte-thumb-overlay-host";
      host.setAttribute("data-nte-overlay-host", "1");
      card.insertBefore(host, card.firstChild);
    }
    sync_trade_card_overlay_host(card, host);
    return host;
  }
  function get_trade_card_overlay_thumb(card) {
    return (
      card?.querySelector?.(".item-card-thumb-container") ||
      card?.querySelector?.(".item-card-thumb-container-inner") ||
      card?.querySelector?.(".thumbnail-2d-container") ||
      card
    );
  }
  // React empty offer tiles keep .trade-request-item and often .draggable-border
  // / .blank-item with no asset content. Sales must not mount on those.
  function is_trade_request_slot_filled(card) {
    if (!(card instanceof Element)) return false;
    if (!card.classList?.contains("trade-request-item")) return true;
    if (
      card.classList.contains("blank-item") ||
      card.classList.contains("draggable-border")
    )
      return false;
    return !!(
      card.__nte_react_item?.collectibleItemInstanceId ||
      card.getAttribute("data-collectibleiteminstanceid") ||
      card.querySelector(
        'a[href*="/catalog/"], a[href*="/bundles/"], .item-name, .item-card-name, .item-card-name-link, .item-card-thumb-container, .item-card-thumb-container-inner, thumbnail-2d, .thumbnail-2d-container',
      )
    );
  }
  function is_trade_request_offer_card(card) {
    return !!(
      card instanceof Element &&
      card.closest?.(".trade-request-window-offer")
    );
  }
  function remove_trade_rap_signal_button(card) {
    if (!card) return;
    let btn = card.querySelector(".nte-rap-signal-btn");
    let flag_host = card.querySelector(".item-card-link") || card;
    flag_host && remove_class_if_present(flag_host, "nte-has-rap-signal");
    if (!btn) return;
    nte_trade_sales_hover_active_el === btn && hide_trade_sales_hover_panel();
    btn.remove();
  }
  function remove_trade_sales_hover_button(card) {
    if (!card) return;
    let btn = card.querySelector(".nte-sales-hover-btn");
    if (!btn) {
      delete card.__nte_sales_item;
      return;
    }
    nte_trade_sales_hover_active_el === btn && hide_trade_sales_hover_panel();
    btn.remove();
    delete card.__nte_sales_item;
  }
  function ensure_trade_sales_hover_button(card) {
    if (!card) return;
    if (is_trade_request_offer_card(card)) {
      remove_trade_sales_hover_button(card);
      remove_trade_rap_signal_button(card);
      return;
    }
    if (
      card.classList?.contains("trade-request-item") &&
      !is_trade_request_slot_filled(card)
    ) {
      remove_trade_sales_hover_button(card);
      remove_trade_rap_signal_button(card);
      return;
    }
    let cached_item =
      get_cached_search_item_from_el(card) || card.__nte_sales_item || null;
    cached_item && (card.__nte_sales_item = cached_item);
    let host = ensure_trade_card_overlay_host(card);
    let thumb = get_trade_card_overlay_thumb(card);
    if (!host || !thumb) return;
    let existing =
      host.querySelector(":scope > .nte-sales-hover-btn") ||
      card.querySelector(".nte-sales-hover-btn");
    if (existing) {
      cached_item
        ? (existing.__nte_sales_item = cached_item)
        : delete existing.__nte_sales_item;
      existing.__nte_sales_source = thumb;
      if (existing.parentElement !== host) host.appendChild(existing);
      return;
    }
    let btn = create_trade_sales_hover_button();
    cached_item && (btn.__nte_sales_item = cached_item);
    btn.__nte_sales_source = thumb;
    host.appendChild(btn);
  }
  function sync_trade_rap_signal_button(card) {
    if (!card) return;
    if (
      is_trade_request_offer_card(card) ||
      (card.classList?.contains("trade-request-item") &&
        !is_trade_request_slot_filled(card))
    ) {
      remove_trade_rap_signal_button(card);
      return;
    }
    let cached_item =
      get_cached_search_item_from_el(card) || card.__nte_sales_item || null;
    cached_item && (card.__nte_sales_item = cached_item);
    let flag_host = card.querySelector(".item-card-link") || card;
    let host = ensure_trade_card_overlay_host(card);
    let thumb = get_trade_card_overlay_thumb(card);
    if (!host || !thumb) return;
    let btn =
        host.querySelector(":scope > .nte-rap-signal-btn") ||
        card.querySelector(".nte-rap-signal-btn"),
      ctx = get_trade_rap_signal_context_from_element(card);
    if (!ctx) {
      flag_host && remove_class_if_present(flag_host, "nte-has-rap-signal");
      if (btn) {
        nte_trade_sales_hover_active_el === btn &&
          hide_trade_sales_hover_panel();
        btn.remove();
      }
      return;
    }
    flag_host && add_class_if_missing(flag_host, "nte-has-rap-signal");
    btn || (btn = create_trade_rap_signal_button());
    cached_item
      ? (btn.__nte_sales_item = cached_item)
      : delete btn.__nte_sales_item;
    btn.__nte_sales_source = thumb;
    update_trade_rap_signal_button(btn, ctx);
    if (btn.parentElement !== host) host.appendChild(btn);
  }
  function sync_trade_flag_sides_for_sales(root = document) {
    // STRICT: projected/rare flags stay top-right (sales owns top-left).
    for (let card of root.querySelectorAll(
      ".item-card-container, .trade-request-item",
    )) {
      let link = card.querySelector(".item-card-link") || card,
        box = link.querySelector(".flagBox");
      if (!box) continue;
      set_attr_if_changed(box, "data-nte-side", "right");
      box.style.left = "auto";
      box.style.right = "2px";
      box.style.top = "2px";
      // Match the flag module: an empty box is no flag. Disagreeing here flipped
      // the class on every refresh, which woke the page observers in a loop.
      if (box.children.length)
        add_class_if_missing(link, "nte-has-flag", "nte-flag-side-right");
      else remove_class_if_present(link, "nte-has-flag", "nte-flag-side-right");
      remove_class_if_present(link, "nte-flag-side-left");
    }
  }
  function mount_trade_sales_hover_targets(root = document) {
    ensure_trade_sales_hover_panel();
    // Counter/send offer slots never get sales or RAP signal buttons.
    for (let el of root.querySelectorAll(
      ".trade-request-window-offer .trade-request-item, .trade-request-window-offer .item-card-container",
    )) {
      remove_trade_sales_hover_button(el);
      remove_trade_rap_signal_button(el);
    }
    // Offer tiles are reused in place; clear orphaned sales btns when emptied.
    for (let el of root.querySelectorAll(".trade-request-item")) {
      if (!is_trade_request_slot_filled(el)) {
        remove_trade_sales_hover_button(el);
        remove_trade_rap_signal_button(el);
      }
    }
    for (let el of root.querySelectorAll(
      ".trade-list-detail-offer .item-card-container, .trades-list-detail .item-card-container, .trade-inventory-panel .item-card-container, .trade-request-window .trade-inventory-panel .item-card-container",
    )) {
      if (is_trade_request_offer_card(el)) continue;
      ensure_trade_sales_hover_button(el);
      sync_trade_rap_signal_button(el);
    }
    sync_trade_flag_sides_for_sales(root);
  }
  function sync_mobile_trade_inventory_scroll() {
    if ("sendOrCounter" !== c.getPageType()) return;
    let mobile_layout = trade_sales_hover_use_mobile_layout(),
      scroll_hosts =
        ".trade-inventory-panel .item-cards, .trade-inventory-panel .item-cards-stackable, .trade-inventory-panel .item-list, .inventory-panel-holder .hlist",
      scroll_wrappers = ".trade-inventory-panel, .inventory-panel-holder";
    for (let el of document.querySelectorAll(scroll_wrappers))
      mobile_layout
        ? (el.style.setProperty("overscroll-behavior", "contain"),
          el.style.setProperty("touch-action", "pan-y"),
          el.style.setProperty("-webkit-overflow-scrolling", "touch"))
        : (el.style.removeProperty("overscroll-behavior"),
          el.style.removeProperty("touch-action"),
          el.style.removeProperty("-webkit-overflow-scrolling"));
    for (let el of document.querySelectorAll(scroll_hosts))
      mobile_layout
        ? (el.style.setProperty("overflow-y", "auto", "important"),
          el.style.setProperty("overflow-x", "hidden", "important"),
          el.style.setProperty("overscroll-behavior", "contain"),
          el.style.setProperty("touch-action", "pan-y"),
          el.style.setProperty("-webkit-overflow-scrolling", "touch"))
        : (el.style.removeProperty("overflow-y"),
          el.style.removeProperty("overflow-x"),
          el.style.removeProperty("overscroll-behavior"),
          el.style.removeProperty("touch-action"),
          el.style.removeProperty("-webkit-overflow-scrolling"));
  }
  let nte_trade_dominance_frame = 0;
  let nte_trade_dominance_trailing_timer = 0;
  let nte_trade_dominance_last_run = 0;
  let trade_dominance_last_back_off = null;
  let trade_dominance_last_fight = null;
  const NTE_TRADE_DOMINANCE_THROTTLE_MS = 500;
  let trade_interference_cache = null;
  let trade_interference_cache_time = 0;
  const TRADE_INTERFERENCE_CACHE_MS = 1000;
  function is_trade_element_visible_cheap(el) {
    if (
      !(el instanceof Element) ||
      !el.isConnected ||
      el.hidden ||
      "true" === el.getAttribute("aria-hidden") ||
      el.classList?.contains("ng-hide")
    )
      return false;
    if ("none" === el.style.display || "hidden" === el.style.visibility)
      return false;
    return true;
  }
  function read_trade_element_rect(el) {
    if (!is_trade_element_visible_cheap(el)) return null;
    let style = getComputedStyle(el);
    if (
      "none" === style.display ||
      "hidden" === style.visibility ||
      Number(style.opacity || "1") < 0.05
    )
      return null;
    let rect = el.getBoundingClientRect();
    return rect.width < 4 || rect.height < 4 ? null : rect;
  }
  function is_trade_overlay_visible(el) {
    if (!is_trade_element_visible_cheap(el)) return false;
    let style = getComputedStyle(el);
    if (
      "none" === style.display ||
      "hidden" === style.visibility ||
      Number(style.opacity || "1") < 0.05
    )
      return false;
    let w = el.offsetWidth,
      h = el.offsetHeight;
    return w >= 90 && h >= 90;
  }
  function is_trade_modal_like(el) {
    if (!is_trade_overlay_visible(el)) return false;
    if (
      el.matches?.(
        "dialog[open], #nte-totp-unlock-dialog[open], [role='dialog'][aria-modal='true'], [aria-modal='true']",
      )
    )
      return true;
    let style = getComputedStyle(el),
      z_index = parseInt(style.zIndex || "0", 10);
    if ("fixed" !== style.position && "sticky" !== style.position) return false;
    return !isNaN(z_index) && z_index >= 100;
  }
  function has_active_trade_modal() {
    if (
      document.querySelector(
        '.account-switcher-modal[data-state="open"], .foundation-web-dialog-overlay[data-state="open"]',
      )
    )
      return true;
    let selectors = [
      "dialog[open]",
      "#nte-totp-unlock-dialog[open]",
      "[role='dialog'][aria-modal='true']",
      "[aria-modal='true']",
      "[role='dialog'][data-state='open']",
      ".modal-dialog",
      ".rbx-modal",
      ".ReactModal__Content",
      ".two-step-verification",
      ".two-step-verification-container",
      ".verification-modal",
      ".challenge-dialog",
    ];
    for (let el of document.querySelectorAll(selectors.join(",")))
      if (is_trade_modal_like(el)) return true;
    return false;
  }
  function trade_rects_overlap(a, b, padding = 2) {
    if (!(a instanceof Element) || !(b instanceof Element)) return false;
    let r1 = read_trade_element_rect(a),
      r2 = read_trade_element_rect(b);
    return !!(r1 && r2 && trade_rects_overlap_values(r1, r2, padding));
  }
  function trade_rects_overlap_values(r1, r2, padding = 2) {
    return !(
      r1.right <= r2.left + padding ||
      r1.left >= r2.right - padding ||
      r1.bottom <= r2.top + padding ||
      r1.top >= r2.bottom - padding
    );
  }
  function get_trade_interference_search_roots() {
    let roots = [];
    let detail = document.querySelector(".trades-list-detail");
    if (detail) roots.push(detail);
    let counter = document.querySelector(".trade-request-window");
    if (counter) roots.push(counter);
    let selected = document.querySelector(".trade-row-list .trade-row.selected");
    if (selected) roots.push(selected);
    if (!roots.length && is_trade_list_page()) {
      let rows = [
        ...document.querySelectorAll(".trade-row-list .trade-row"),
      ];
      roots = filter_trade_rows_in_viewport(rows, 180, 280).slice(0, 24);
      if (!roots.length && rows.length) roots = [rows[0]];
    }
    return roots.length ? roots : [document];
  }
  function get_trade_interference_targets() {
    let selectors = [
      ".ropro-trade-thumb-rolimons-link",
      ".ropro-projected-badge",
      ".ropro-trade-panel-launch",
      ".ropro-trade-refresh-launch",
      ".ropro-quick-decline-row",
      ".ropro-quick-cancel-row",
      ".trade-flag-div",
      ".trade-flag",
      ".rovalk-toolbar-link",
      ".rovalk-sr-card",
      ".rovalk-sr-badge",
      "#rovalkTradeListFilterButton",
      ".flagBox:not([data-nte-side])",
      "a[href*='rolimons.com/']:not(.nte-rolimons-thumb-link)",
      ".ropro-trade-infocard-overlay",
      ".ropro-upgrade-modal",
      "#tradePanelModal",
      "#rovalk-custom-trade-window",
      ".rovalk-search-overlay",
    ];
    let targets = [];
    for (let root of get_trade_interference_search_roots()) {
      for (let el of root.querySelectorAll(selectors.join(","))) {
        if (!is_trade_element_visible_cheap(el)) continue;
        if (el.closest?.(".nte-history-panel,.nte-sales-hover-panel")) continue;
        targets.push(el);
      }
    }
    return targets;
  }
  function has_trade_interference() {
    let now = Date.now();
    let cache_ms = TRADE_INTERFERENCE_CACHE_MS;
    if (
      document.querySelectorAll(".trade-row-list .trade-row").length > 120
    )
      cache_ms = 3500;
    if (
      trade_interference_cache !== null &&
      now - trade_interference_cache_time < cache_ms
    )
      return trade_interference_cache;
    let targets = get_trade_interference_targets();
    if (!targets.length) {
      trade_interference_cache = false;
      trade_interference_cache_time = now;
      return false;
    }
    let target_rects = [];
    for (let target of targets) {
      let rect = read_trade_element_rect(target);
      if (rect) target_rects.push(rect);
    }
    if (!target_rects.length) {
      trade_interference_cache = false;
      trade_interference_cache_time = now;
      return false;
    }
    let ours = [];
    for (let root of get_trade_interference_search_roots()) {
      for (let el of root.querySelectorAll(
        ".nte-history-btn,.nte-analyze-trade-btn,.nte-poison-btn,.nte-sales-hover-btn,.nte-rap-signal-btn,.nte-rolimons-thumb-link,.nte-uaid-thumb-link,.nte-history-panel,.nte-sales-hover-panel,.nte-sales-chart-point-tooltip",
      ))
        ours.push(el);
    }
    for (let own of ours) {
      let r1 = read_trade_element_rect(own);
      if (!r1) continue;
      for (let r2 of target_rects) {
        if (trade_rects_overlap_values(r1, r2)) {
          trade_interference_cache = true;
          trade_interference_cache_time = now;
          return true;
        }
      }
    }
    trade_interference_cache = false;
    trade_interference_cache_time = now;
    return false;
  }
  function should_back_off_trade_thumb_ui() {
    return has_active_trade_modal();
  }
  // Keep native Roblox robux sprite sizing. Nudge RAP digits only so they
  // share Rolimons .valueSpan column (roli 19px + 6px mr ≈ 25px; native robux
  // sprite ~20px with mr -2px ≈ 18px → +5..+7 on text; +9 overshot right).
  function ensure_trade_item_price_styles() {
    let style = document.getElementById("nte-trade-item-price-style");
    if (!style) {
      style = document.createElement("style");
      style.id = "nte-trade-item-price-style";
      document.head.appendChild(style);
    }
    if (style.dataset.nteVer === "usd-send-3") return;
    style.dataset.nteVer = "usd-send-3";
    let scopes = [
      ".trade-list-detail-offer",
      ".trade-request-window-offer",
      ".trade-inventory-panel",
    ];
    let sel = (theme, part) =>
      scopes
        .map((scope) => `${theme}${scope} .item-card-price ${part}`)
        .join(",");
    style.textContent = `
      ${sel("", ".text-robux-tile")}{margin-left:5px!important;padding-left:0!important}
      ${sel(".light-theme ", ".text-robux-tile")}{color:rgb(32,34,39)}
      ${sel(".dark-theme ", ".text-robux-tile")}{color:rgb(247,247,248)}
      /* Roblox overlaps inventory rows by 20px, which fits its one-line price. Our value line under a
         two-line name ran into the next row, so cards that show a value keep their full height.
         (With Routility rows the cards already grow, and their spacing is tuned for the overlap.) */
      .trade-inventory-panel:not(.nte-has-routility-usd) li.trade-item-card:has(.item-card-price .valueSpan){
        margin-bottom:0!important;
      }
      /* Routility USD adds a 3rd price row — grow inventory tiles so it isn't clipped */
      .trade-inventory-panel.nte-has-routility-usd .item-cards,
      .trade-inventory-panel.nte-has-routility-usd .item-cards-stackable{
        height:auto!important;
        min-height:520px!important;
        max-height:none!important;
        overflow:visible!important;
      }
      .trade-inventory-panel.nte-has-routility-usd .trade-inventory-card,
      .trade-inventory-panel.nte-has-routility-usd .list-item.item-card,
      .trade-inventory-panel.nte-has-routility-usd .list-item.grid-item-container,
      .trade-inventory-panel.nte-has-routility-usd .item-card-container{
        height:auto!important;
        min-height:262px!important;
        max-height:none!important;
        overflow:visible!important;
      }
      .trade-inventory-panel.nte-has-routility-usd .item-card-price,
      .trade-list-detail-offer.nte-has-routility-usd .item-card-price,
      .trade-request-window-offer .item-card-price:has(.nte-routility-usd-row){
        height:auto!important;
        min-height:72px!important;
        max-height:none!important;
        overflow:visible!important;
      }
      /* Routility value and USD together ("Both" + USD): a 4th row */
      .trade-inventory-panel.nte-has-two-routility-rows .trade-inventory-card,
      .trade-inventory-panel.nte-has-two-routility-rows .list-item.item-card,
      .trade-inventory-panel.nte-has-two-routility-rows .list-item.grid-item-container,
      .trade-inventory-panel.nte-has-two-routility-rows .item-card-container{
        min-height:284px!important;
      }
      .trade-inventory-panel.nte-has-two-routility-rows .item-card-price,
      .trade-list-detail-offer.nte-has-two-routility-rows .item-card-price,
      .trade-request-window-offer .item-card-price:has(.nte-routility-value-row):has(.nte-routility-usd-row:not(.nte-routility-value-row)){
        min-height:92px!important;
      }
      .robux-line-amount .nte-routility-total-row{
        display:flex!important;
        align-items:center!important;
        justify-content:flex-end!important;
        gap:6px!important;
        margin:2px 0 8px!important;
        white-space:nowrap!important;
      }
      .robux-line-amount .nte-routility-total-row img{
        display:block!important;
        width:18px!important;
        height:18px!important;
        object-fit:contain!important;
        flex:0 0 18px!important;
      }
      .item-card-price .nte-routility-usd-row{
        display:inline-flex!important;
        align-items:center!important;
        gap:6px!important;
        margin-top:2px!important;
        min-height:20px!important;
        line-height:20px!important;
        white-space:nowrap!important;
      }
      .trade-request-window-offer .trade-request-item .item-value{
        overflow:visible!important;
        max-width:100%!important;
      }
      /* Routility rows wrap beside the thumbnail (a flex box keeps clear of the float) and the tile grows to fit. */
      .trade-request-window-offer .trade-request-item:has(.nte-routility-usd-inline){
        height:auto!important;
        min-height:70px!important;
      }
      .trade-request-window-offer .trade-request-item .item-value:has(.nte-routility-usd-inline){
        display:flex!important;
        flex-wrap:wrap!important;
        align-items:center!important;
        row-gap:2px!important;
      }
      /* On the value line next to RAP and Rolimons: a full-width row drops under the thumbnail and out of the tile. */
      .trade-request-window-offer .trade-request-item .item-value .nte-routility-usd-inline{
        display:inline-flex!important;
        width:auto!important;
        vertical-align:middle!important;
        align-items:center!important;
        gap:4px!important;
        margin:0 0 0 8px!important;
        min-height:18px!important;
        line-height:18px!important;
        white-space:nowrap!important;
      }
    `;
  }
  function sync_trade_routility_usd_layout(show_usd, show_value = !1) {
    ensure_trade_item_price_styles();
    for (let el of document.querySelectorAll(
      ".trade-inventory-panel, .trade-list-detail-offer",
    )) {
      el.classList.toggle("nte-has-routility-usd", !!show_usd || !!show_value);
      el.classList.toggle("nte-has-two-routility-rows", !!show_usd && !!show_value);
    }
  }
  function ensure_trade_page_dominance_styles() {
    let style = document.getElementById("nte-trade-dominance-style");
    if (!style) {
      style = document.createElement("style");
      style.id = "nte-trade-dominance-style";
      document.head.appendChild(style);
    }
    let css = `
      .trade-buttons,.nte-history-fallback-row,.nte-poison-fallback-row,.nte-trade-request-analyze-row{overflow:visible!important}
      /* Do not force flex/gap/margins on .trade-buttons — Roblox floats that row.
         Extension buttons already use btn-control-md so native spacing applies. */
      .trade-buttons .nte-history-btn,
      .trade-buttons .nte-analyze-trade-btn,
      .trade-buttons .nte-poison-btn,
      .trade-buttons .nte-counter-send-btn,
      .nte-history-fallback-row .nte-history-btn,
      .nte-history-fallback-row .nte-analyze-trade-btn,
      .nte-poison-fallback-row .nte-analyze-trade-btn,
      .nte-poison-fallback-row .nte-poison-btn,
      .nte-trade-request-analyze-row .nte-analyze-trade-btn{position:static!important;pointer-events:auto!important;isolation:auto!important;z-index:0!important}
      .trade-buttons .foundation-web-button.nte-history-btn,
      .trade-buttons .foundation-web-button.nte-analyze-trade-btn,
      .trade-buttons .foundation-web-button.nte-counter-send-btn,
      .nte-trade-request-analyze-row .foundation-web-button.nte-analyze-trade-btn{position:relative!important}
      .nte-trade-row-lock-wrap,.nte-trade-row-lock{pointer-events:auto!important;isolation:isolate!important}
      .nte-history-fallback-row,.nte-poison-fallback-row,.nte-trade-request-analyze-row{position:relative!important;isolation:auto!important;z-index:0!important}
      /* Offer text/totals must paint over History/Analyze if USD rows overflow into the button row. */
      .trades-list-detail .item-card-name,
      .trades-list-detail .item-card-price,
      .trades-list-detail .robux-line,
      .trade-request-window .item-card-name,
      .trade-request-window .item-card-price,
      .trade-request-window .robux-line,
      .nte-duplicate-trade-warning,
      .nte-miss-send-warning,
      .nte-ownership-banner{position:relative!important;z-index:2!important}
      .rbx-divider[data-nte-trade-win-loss-detail-mount="1"] #winLossStatsContainer,
      .rbx-divider[data-nte-trade-win-loss-detail-mount="1"] .winLossStatsContainer{position:absolute!important;z-index:4!important;top:0!important;bottom:0!important;left:0!important;right:0!important;transform:none!important;margin:0!important}
      .trade-request-window-offers > #valueWarningRow{grid-column:1 / -1!important;flex-basis:100%!important;width:100%!important;display:flex!important;justify-content:center!important;align-self:stretch!important;justify-self:stretch!important;position:relative!important;z-index:4!important}
      .nte-history-panel,.nte-sales-hover-panel,.nte-sales-chart-point-tooltip{pointer-events:auto!important;isolation:isolate!important}
      .nte-history-panel{position:relative!important}
      .item-card-container,.item-card-link,.trade-request-item{overflow:visible!important}
      .trade-request-window-offer .trade-request-item .item-name,.trade-request-window-offer .trade-request-item .text-lead.item-name{overflow:visible!important;max-width:100%!important;min-width:0!important}
      .trade-request-window-offer .trade-request-item .item-name>span,.trade-request-window-offer .trade-request-item .text-lead.item-name>span{display:flex!important;align-items:center!important;min-width:0!important;max-width:100%!important;overflow:visible!important;gap:4px!important}
      .trade-request-window-offer .trade-request-item .item-name a[href*="/catalog/"],.trade-request-window-offer .trade-request-item .item-name a[href*="/bundles/"],.trade-request-window-offer .trade-request-item .text-lead.item-name a[href*="/catalog/"],.trade-request-window-offer .trade-request-item .text-lead.item-name a[href*="/bundles/"]{overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important;min-width:0!important;flex:1 1 auto!important}
      .trade-request-window-offer .trade-request-item .item-name .nte-rolimons-thumb-link[data-nte-name-link="1"],.trade-request-window-offer .trade-request-item .text-lead.item-name .nte-rolimons-thumb-link[data-nte-name-link="1"]{flex:0 0 16px!important;width:16px!important;height:16px!important;margin-left:0!important;padding:0!important;transform:none!important;overflow:visible!important;position:static!important;inset:auto!important}
      .trade-request-window-offer .trade-request-item .nte-offer-name-link-icon{display:block!important;width:16px!important;height:16px!important;background-position:center!important;background-repeat:no-repeat!important;background-size:16px 16px!important;background-color:transparent!important}
      .item-card-link,.item-card-container,.trade-request-item{position:relative!important}
      .item-card-container > .nte-thumb-overlay-host{position:absolute!important;margin:0!important;padding:0!important;border:0!important;box-sizing:border-box!important;pointer-events:none!important;z-index:20!important;overflow:visible!important;max-width:160px!important;max-height:160px!important}
      .item-card-thumb-container,.trade-request-item .item-card-thumb-container{position:relative!important;overflow:hidden!important;z-index:0!important}
      .item-card-thumb-container thumbnail-2d,.item-card-thumb-container .thumbnail-2d-container,.item-card-link thumbnail-2d,.item-card-container thumbnail-2d,.trade-request-item thumbnail-2d{z-index:0!important}
      /* Keep Roblox absolute thumb img sizing — position:static stretches item art */
      /* Match Roblox StyleGuide: .limited-icon-container { bottom:8px; left:8px } */
      .item-card-container .limited-icon-container:not(.tooltip-pastnames):not(.hide-button),.item-card-link .limited-icon-container:not(.tooltip-pastnames):not(.hide-button),.item-card-thumb-container .limited-icon-container:not(.tooltip-pastnames):not(.hide-button),.trade-request-item .limited-icon-container:not(.tooltip-pastnames):not(.hide-button){z-index:35!important;pointer-events:auto!important;position:absolute!important;inset:auto!important;left:8px!important;bottom:8px!important;right:auto!important;top:auto!important}
      /* Roblox's hover clone hides #serial; keep the original and ignore the overlay. */
      .item-card-container .limited-hover-target,.item-card-link .limited-hover-target,.item-card-thumb-container .limited-hover-target,.trade-request-item .limited-hover-target{display:none!important;pointer-events:none!important}
      .item-card-container .limited-icon-container>.limited-number-container:not(.ng-hide),.item-card-link .limited-icon-container>.limited-number-container:not(.ng-hide),.item-card-thumb-container .limited-icon-container>.limited-number-container:not(.ng-hide),.trade-request-item .limited-icon-container>.limited-number-container:not(.ng-hide){display:inline-block!important;opacity:1!important;visibility:visible!important}
      .item-card-container .limited-number-container,.item-card-link .limited-number-container,.item-card-thumb-container .limited-number-container,.trade-request-item .limited-number-container,.trades-list-detail .limited-number-container,.item-card-container .item-card-holding,.item-card-link .item-card-holding,.item-card-thumb-container .item-card-holding,.trade-request-item .item-card-holding,.trades-list-detail .item-card-holding,.item-card-container .item-card-equipped,.item-card-link .item-card-equipped,.item-card-thumb-container .item-card-equipped,.trade-request-item .item-card-equipped,.trades-list-detail .item-card-equipped{z-index:6!important}
      .item-card-container .nte-sales-hover-btn,.item-card-link .nte-sales-hover-btn,.item-card-thumb-container .nte-sales-hover-btn,.trade-request-item .nte-sales-hover-btn,
      .item-card-container .nte-rap-signal-btn,.item-card-link .nte-rap-signal-btn,.item-card-thumb-container .nte-rap-signal-btn,.trade-request-item .nte-rap-signal-btn,
      .item-card-container .nte-rolimons-thumb-link,.item-card-link .nte-rolimons-thumb-link,.item-card-thumb-container .nte-rolimons-thumb-link,.trade-request-item .nte-rolimons-thumb-link:not([data-nte-inline-link="1"]){position:absolute!important;pointer-events:auto!important;isolation:isolate!important}
      /* Sales: top-left */
      .item-card-container .nte-sales-hover-btn,.item-card-link .nte-sales-hover-btn,.item-card-thumb-container .nte-sales-hover-btn,.trade-request-item .nte-sales-hover-btn{inset:auto!important;top:6px!important;left:6px!important;right:auto!important;bottom:auto!important;width:24px!important;height:24px!important}
      /* RAP signal: top-right (flag CSS may push down) */
      .item-card-container .nte-rap-signal-btn,.item-card-link .nte-rap-signal-btn,.item-card-thumb-container .nte-rap-signal-btn,.trade-request-item .nte-rap-signal-btn{inset:auto!important;top:4px!important;right:4px!important;left:auto!important;bottom:auto!important;width:30px!important;height:30px!important}
      /* Rolimons item page: bottom-right */
      .item-card-container .nte-rolimons-thumb-link,.item-card-link .nte-rolimons-thumb-link,.item-card-thumb-container .nte-rolimons-thumb-link,.trade-request-item .nte-rolimons-thumb-link:not([data-nte-inline-link="1"]){inset:auto!important;top:auto!important;right:6px!important;bottom:6px!important;left:auto!important;width:24px!important;height:24px!important}
      /* Limited badge opens ownership (no separate UAID icon button) */
      .limited-icon-container[data-nte-uaid-link="1"],.limited-hover-target[data-nte-uaid-link="1"],.icon-shop-limited[data-nte-uaid-link="1"]{cursor:pointer!important}
      /* Projected/rare flags: top-right */
      .item-card-container .item-card-link .flagBox,.trade-request-item .flagBox{left:auto!important;right:2px!important;top:2px!important}
      /* The RAP signal keeps the corner, so the flags (rare, projected, demand score) sit to its left. */
      .item-card-container .item-card-link.nte-has-rap-signal .flagBox,.trade-request-item.nte-has-rap-signal .flagBox{right:36px!important}
      /* Fight mode: only elevate floating panels, not the inline action buttons.
         Mega z-index on History/Analyze was covering the robux/value row above. */
      html.nte-trade-ui-fight .nte-history-panel{z-index:1200!important}
      html.nte-trade-ui-fight .nte-sales-hover-panel{z-index:1210!important}
      html.nte-trade-ui-fight .nte-sales-chart-point-tooltip{z-index:1220!important}
      html.nte-trade-ui-fight .nte-history-fallback-row,html.nte-trade-ui-fight .nte-poison-fallback-row,html.nte-trade-ui-fight .nte-trade-request-analyze-row{z-index:0!important}
      html.nte-trade-ui-fight .nte-trade-row-lock-wrap{z-index:6!important}
      .item-card-container .nte-sales-hover-btn,.item-card-link .nte-sales-hover-btn,.item-card-thumb-container .nte-sales-hover-btn,.trade-request-item .nte-sales-hover-btn,
      .item-card-container .nte-rap-signal-btn,.item-card-link .nte-rap-signal-btn,.item-card-thumb-container .nte-rap-signal-btn,.trade-request-item .nte-rap-signal-btn,
      .item-card-container .nte-rolimons-thumb-link,.item-card-link .nte-rolimons-thumb-link,.item-card-thumb-container .nte-rolimons-thumb-link,.trade-request-item .nte-rolimons-thumb-link:not([data-nte-inline-link="1"]){z-index:40!important}
      html.nte-trade-ui-backoff .item-card-container .nte-sales-hover-btn,html.nte-trade-ui-backoff .item-card-link .nte-sales-hover-btn,html.nte-trade-ui-backoff .item-card-thumb-container .nte-sales-hover-btn,html.nte-trade-ui-backoff .trade-request-item .nte-sales-hover-btn,
      html.nte-trade-ui-backoff .item-card-container .nte-rap-signal-btn,html.nte-trade-ui-backoff .item-card-link .nte-rap-signal-btn,html.nte-trade-ui-backoff .item-card-thumb-container .nte-rap-signal-btn,html.nte-trade-ui-backoff .trade-request-item .nte-rap-signal-btn,
      html.nte-trade-ui-backoff .item-card-container .nte-rolimons-thumb-link,html.nte-trade-ui-backoff .item-card-link .nte-rolimons-thumb-link,html.nte-trade-ui-backoff .item-card-thumb-container .nte-rolimons-thumb-link,html.nte-trade-ui-backoff .trade-request-item .nte-rolimons-thumb-link:not([data-nte-inline-link="1"]){opacity:0!important;visibility:hidden!important;pointer-events:none!important;transform:none!important}
      html.nte-trade-ui-backoff .nte-sales-hover-panel,html.nte-trade-ui-backoff .nte-sales-chart-point-tooltip{display:none!important;opacity:0!important;visibility:hidden!important;pointer-events:none!important}
      html.nte-trade-ui-backoff .trade-buttons .nte-history-btn,html.nte-trade-ui-backoff .trade-buttons .nte-analyze-trade-btn,html.nte-trade-ui-backoff .trade-buttons .nte-poison-btn,html.nte-trade-ui-backoff .nte-history-fallback-row .nte-history-btn,html.nte-trade-ui-backoff .nte-history-fallback-row .nte-analyze-trade-btn,html.nte-trade-ui-backoff .nte-poison-fallback-row .nte-analyze-trade-btn,html.nte-trade-ui-backoff .nte-trade-request-analyze-row .nte-analyze-trade-btn,html.nte-trade-ui-backoff .nte-poison-fallback-row .nte-poison-btn{z-index:auto!important;opacity:0!important;visibility:hidden!important;pointer-events:none!important;filter:none!important}
      html.nte-trade-ui-backoff .nte-history-fallback-row,html.nte-trade-ui-backoff .nte-poison-fallback-row,html.nte-trade-ui-backoff .nte-trade-request-analyze-row{z-index:auto!important;opacity:0!important;visibility:hidden!important;pointer-events:none!important}
      html.nte-trade-ui-backoff .nte-trade-row-lock-wrap,html.nte-trade-ui-backoff .nte-trade-row-decline-wrap{z-index:auto!important;opacity:0!important;visibility:hidden!important;pointer-events:none!important}
      html.nte-trade-ui-backoff #winLossStatsContainer{z-index:auto!important;opacity:0!important;visibility:hidden!important;pointer-events:none!important}
      /* Switching trades re-renders the offers after the stats row for about a second, until the next pass moves it back. */
      #winLossStatsContainer:has(~ .trade-list-detail-offer ~ .trade-list-detail-offer){display:none!important}
      html.nte-trade-ui-backoff .nte-history-panel{display:none!important;opacity:0!important;visibility:hidden!important;pointer-events:none!important}
    `;
    // Rewriting the text or re-appending in place queued head/style records
    // on every dominance pass; move it only when another sheet landed after it.
    if (style.textContent !== css) style.textContent = css;
    if (document.head.lastElementChild !== style) document.head.appendChild(style);
    ensure_trade_modal_watch();
  }
  let nte_trade_modal_watch_bound = false;
  function ensure_trade_modal_watch() {
    if (nte_trade_modal_watch_bound) return;
    nte_trade_modal_watch_bound = true;
    let modal_selector =
      '.account-switcher-modal, .foundation-web-dialog-overlay, [role="dialog"]';
    let schedule_modal_dominance = () => assert_trade_page_dominance();
    new MutationObserver((records) => {
      for (let record of records) {
        if (
          "attributes" === record.type &&
          ("data-state" === record.attributeName ||
            "open" === record.attributeName ||
            "aria-hidden" === record.attributeName)
        ) {
          if (record.target?.matches?.(modal_selector)) {
            schedule_modal_dominance();
            return;
          }
          continue;
        }
        if ("childList" !== record.type) continue;
        for (let node of record.addedNodes) {
          if (1 !== node.nodeType) continue;
          if (
            node.matches?.(modal_selector) ||
            node.querySelector?.(modal_selector)
          ) {
            schedule_modal_dominance();
            return;
          }
        }
        for (let node of record.removedNodes) {
          if (1 !== node.nodeType) continue;
          if (
            node.matches?.(modal_selector) ||
            node.querySelector?.(modal_selector)
          ) {
            schedule_modal_dominance();
            return;
          }
        }
      }
    }).observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "open", "aria-hidden"],
    });
  }
  function set_trade_style(el, property, value, priority = "") {
    if (!el?.style) return;
    if (
      el.style.getPropertyValue(property) === value &&
      el.style.getPropertyPriority(property) === priority
    )
      return;
    el.style.setProperty(property, value, priority);
  }
  function remove_trade_style(el, property) {
    if (!el?.style || !el.style.getPropertyValue(property)) return;
    el.style.removeProperty(property);
  }
  function mark_trade_dominant(el, z_index) {
    if (!el?.style) return;
    let position = getComputedStyle(el).position;
    if (!position || "static" === position)
      set_trade_style(el, "position", "relative", "important");
    set_trade_style(el, "z-index", String(z_index), "important");
    set_trade_style(el, "pointer-events", "auto", "important");
    set_trade_style(el, "isolation", "isolate", "important");
  }
  function clear_trade_dominant(el) {
    remove_trade_style(el, "z-index");
  }
  // Order inside the trade actions row, left to right.
  let trade_button_order = [
    "nte-counter-send-btn",
    "nte-history-btn",
    "nte-analyze-trade-btn",
    "nte-poison-btn",
  ];
  function is_nte_trade_button(el) {
    return trade_button_order.some((name) => el?.classList?.contains(name));
  }
  function is_trade_action_button(el) {
    if (!el?.matches || el.classList.contains("ng-hide")) return false;
    if (is_nte_trade_button(el)) return false;
    if (
      el.matches(
        'button[ng-click*="acceptTrade"],button[ng-click*="counterTrade"],button[ng-click*="declineTrade"],button.btn-cta-md,button.btn-control-md',
      )
    )
      return true;
    if (!el.closest(".trade-buttons")) return false;
    return /^(accept|counter|decline)$/i.test(trade_button_plain_text(el));
  }
  function is_counter_action_button(el) {
    if (!is_trade_action_button(el)) return false;
    return (
      !!el.matches('button[ng-click*="counterTrade"]') ||
      /^counter$/i.test((el.textContent || "").trim())
    );
  }
  function sync_trade_button_position(btn) {
    let container = btn?.parentElement;
    if (!container) return;
    let children = [...container.children].filter((child) => child !== btn);
    let last = (test) => children.filter(test).pop() || null;

    // Send anchors to Counter; the rest queue up after everything before them.
    let rank = trade_button_order.findIndex((name) =>
      btn.classList.contains(name),
    );
    if (rank < 0) return;
    let after =
      rank === 0
        ? children.find(is_counter_action_button)
        : last(
            (child) =>
              is_trade_action_button(child) ||
              trade_button_order
                .slice(0, rank)
                .some((name) => child.classList?.contains(name)),
          );
    if (!after) after = last(is_trade_action_button);

    let desired_next = after ? after.nextSibling : container.firstChild;
    if (
      (after && btn.previousSibling === after) ||
      (!after && container.firstChild === btn)
    )
      return;
    container.insertBefore(btn, desired_next);
  }
  function get_trade_dominance_card_hosts() {
    let hosts = [];
    let detail = document.querySelector(".trades-list-detail");
    if (detail) hosts.push(detail);
    let counter = document.querySelector(".trade-request-window");
    if (counter) hosts.push(counter);
    if (!hosts.length && is_trade_list_page()) {
      let selected = document.querySelector(".trade-row-list .trade-row.selected");
      if (selected) hosts.push(selected);
    }
    if (!hosts.length) {
      return [
        ...document.querySelectorAll(
          ".item-card-container,.item-card-link,.item-card-thumb-container,.trade-request-item",
        ),
      ];
    }
    let out = [];
    for (let host of hosts) {
      for (let el of host.querySelectorAll(
        ".item-card-container,.item-card-link,.item-card-thumb-container,.trade-request-item",
      ))
        out.push(el);
    }
    return out;
  }
  function get_trade_dominance_thumb_buttons() {
    let roots = get_trade_interference_search_roots();
    let out = [];
    for (let root of roots) {
      for (let el of root.querySelectorAll(
        ".nte-sales-hover-btn,.nte-rap-signal-btn,.nte-rolimons-thumb-link,.nte-uaid-thumb-link",
      ))
        out.push(el);
    }
    return out;
  }
  function assert_trade_page_dominance() {
    nte_trade_dominance_frame &&
      cancelAnimationFrame(nte_trade_dominance_frame);
    nte_trade_dominance_frame = requestAnimationFrame(() => {
      nte_trade_dominance_frame = 0;
      if (document.hidden) return;
      let now = Date.now();
      if (now - nte_trade_dominance_last_run < NTE_TRADE_DOMINANCE_THROTTLE_MS) {
        // Don't drop the call: run once more when the throttle window ends.
        clearTimeout(nte_trade_dominance_trailing_timer);
        nte_trade_dominance_trailing_timer = setTimeout(
          assert_trade_page_dominance,
          NTE_TRADE_DOMINANCE_THROTTLE_MS -
            (now - nte_trade_dominance_last_run) +
            20,
        );
        return;
      }
      clearTimeout(nte_trade_dominance_trailing_timer);
      nte_trade_dominance_last_run = now;
      ensure_trade_page_dominance_styles();
      let back_off_thumb_ui = should_back_off_trade_thumb_ui();
      let fight_mode = !back_off_thumb_ui && has_trade_interference();
      document.documentElement.classList.toggle(
        "nte-trade-ui-backoff",
        back_off_thumb_ui,
      );
      document.documentElement.classList.toggle(
        "nte-trade-ui-fight",
        fight_mode,
      );
      if (
        fight_mode === trade_dominance_last_fight &&
        back_off_thumb_ui === trade_dominance_last_back_off
      )
        return;
      trade_dominance_last_fight = fight_mode;
      trade_dominance_last_back_off = back_off_thumb_ui;
      if (back_off_thumb_ui) {
        clearTimeout(nte_trade_sales_hover_hide_timer);
        clearTimeout(nte_trade_sales_hover_show_timer);
        nte_trade_sales_hover_active_el = null;
        schedule_trade_sales_hover_hide(0);
      }
      for (let el of document.querySelectorAll(
        ".trade-buttons,.nte-history-fallback-row,.nte-poison-fallback-row,.nte-trade-request-analyze-row",
      ))
        set_trade_style(el, "overflow", "visible", "important");
      for (let el of get_trade_dominance_card_hosts()) {
        // Never force overflow:visible on thumb boxes — it breaks Roblox
        // image clipping / aspect and can stretch item art.
        if (el.classList?.contains("item-card-thumb-container")) continue;
        // Offer tiles are React-owned. Inline overflow/position writes fight
        // reconciliation and make /trade + /counter items flicker.
        if (
          el.classList?.contains("trade-request-item") ||
          el.classList?.contains("blank-item") ||
          el.classList?.contains("draggable-border")
        )
          continue;
        set_trade_style(el, "overflow", "visible", "important");
        if (!el.dataset.ntePositionFixed) {
          el.dataset.ntePositionFixed = "1";
          let position = getComputedStyle(el).position;
          if (!position || "static" === position)
            set_trade_style(el, "position", "relative", "important");
        }
      }
      for (let el of document.querySelectorAll(
        ".nte-history-btn,.nte-analyze-trade-btn,.nte-poison-btn,.nte-counter-send-btn",
      )) {
        // Keep inline trade-row buttons in normal stacking so they don't cover
        // nearby Roblox/value UI (robux line, Rolimons totals, etc.).
        clear_trade_dominant(el);
        remove_trade_style(el, "position");
        remove_trade_style(el, "pointer-events");
        remove_trade_style(el, "isolation");
        sync_trade_button_position(el);
      }
      for (let el of query_all_trade_row_controls(".nte-trade-row-lock-wrap")) {
        fight_mode
          ? mark_trade_dominant(el, 6)
          : clear_trade_dominant(el);
      }
      for (let el of get_trade_dominance_thumb_buttons()) {
        // Never elevate thumb overlays into the 2e9 z-index fight band — if a
        // host is briefly mis-sized while switching trades, that blocked the
        // whole trade pane while the rest of the page still scrolled.
        clear_trade_dominant(el);
        // Do not relocate overlay nodes — moving React-owned children causes
        // removeChild crashes on trade list reload / quick decline.
      }
      for (let el of document.querySelectorAll(
        ".nte-history-fallback-row,.nte-poison-fallback-row",
      ))
        fight_mode
          ? mark_trade_dominant(el, 5)
          : clear_trade_dominant(el);
      for (let el of document.querySelectorAll(".nte-history-panel"))
        fight_mode
          ? mark_trade_dominant(el, 1200)
          : clear_trade_dominant(el);
      if (!back_off_thumb_ui && fight_mode) {
        for (let el of document.querySelectorAll(".nte-sales-hover-panel"))
          mark_trade_dominant(el, 1210);
        for (let el of document.querySelectorAll(
          ".nte-sales-chart-point-tooltip",
        ))
          mark_trade_dominant(el, 1220);
      } else {
        for (let el of document.querySelectorAll(
          ".nte-sales-hover-panel,.nte-sales-chart-point-tooltip",
        ))
          clear_trade_dominant(el);
      }
    });
  }
  let trade_ui_refresh_timer = 0,
    trade_ui_refresh_retry_timer = 0,
    trade_ui_refresh_running = null,
    trade_ui_refresh_pending = !1,
    trade_ui_refresh_muted = !1,
    trade_ui_refresh_pass_budget = 0;
  function is_nte_owned_mutation_node(node) {
    if (!(node instanceof Element)) return !node;
    if (
      node.matches?.(
        ".nte-thumb-overlay-host,.nte-sales-hover-btn,.nte-rap-signal-btn,.nte-rolimons-thumb-link,.nte-uaid-thumb-link,.nte-history-btn,.nte-analyze-trade-btn,.nte-poison-btn,.nte-counter-send-btn,.nte-trade-row-decline,.nte-trade-row-decline-wrap,.nte-trade-row-lock-wrap,.nte-trade-row-partner-value,.nte-history-panel,.nte-sales-hover-panel,.nte-sales-chart-point-tooltip,.tradeListValuesBox,.glowBar,.nte-trade-search-wrap,.rolimons-search,.nte-serial-hide-host,.winLossStatsContainer,#winLossStatsContainer,#valueWarningRow,#valueWarning,.valueSpan,.icon-rolimons,.nte-history-fallback-row,.nte-poison-fallback-row,.nte-trade-request-analyze-row,.flagBox,.projected-flag,.rare-flag,.nte-flag-tip,.nte-flag-tip-text,.nte-profile-rolimons-link,.tooltip,.tooltip-inner,.tooltip-arrow",
      )
    )
      return true;
    return !!node.closest?.(
      ".nte-thumb-overlay-host,.nte-trade-row-partner-value,.nte-history-panel,.nte-sales-hover-panel,.nte-trade-search-wrap,.tradeListValuesBox,.nte-history-fallback-row,.nte-poison-fallback-row,.nte-trade-request-analyze-row,.flagBox,.projected-flag,.tooltip,#valueWarningRow,#winLossStatsContainer",
    );
  }
  function mutation_is_extension_only(mutations) {
    for (let mutation of mutations || []) {
      if ("attributes" === mutation.type) {
        let target = mutation.target;
        if (target instanceof Element && !is_nte_owned_mutation_node(target))
          return false;
        continue;
      }
      let nodes = [
        ...(mutation.addedNodes || []),
        ...(mutation.removedNodes || []),
      ];
      if (!nodes.length) continue;
      for (let node of nodes) {
        if (node.nodeType !== 1) continue;
        if (!is_nte_owned_mutation_node(node)) return false;
      }
    }
    return true;
  }
  function trade_ui_missing_chrome() {
    try {
      let page_type = c.getPageType();
      // LITE never creates the history button (inject_trade_history_button).
      if (
        page_type === "details" &&
        !(typeof nte_is_lite === "function" && nte_is_lite()) &&
        document.querySelector(".trade-buttons") &&
        !document.querySelector(".nte-history-btn")
      )
        return true;
      if (
        page_type === "sendOrCounter" &&
        document.querySelector(".trade-inventory-panel") &&
        !document.querySelector(".nte-inv-reload-wrap")
      )
        return true;
    } catch {}
    return false;
  }
  function trade_page_should_skip_hidden() {
    return document.hidden && !trade_ui_missing_chrome();
  }
  async function run_trade_ui_refresh_now() {
    if (trade_page_should_skip_hidden() || !nte_extension_alive()) return;
    if (trade_ui_refresh_running)
      return (trade_ui_refresh_pending = !0), trade_ui_refresh_running;
    trade_ui_refresh_running = (async () => {
      // One trailing pass max — observers used to set pending during N() and
      // spin forever (page frozen, CSS animations still running).
      trade_ui_refresh_pass_budget = 2;
      while (trade_ui_refresh_pass_budget-- > 0) {
        trade_ui_refresh_pending = !1;
        trade_ui_refresh_muted = !0;
        try {
          await N();
        } finally {
          queueMicrotask(() => {
            trade_ui_refresh_muted = !1;
          });
        }
        if (!trade_ui_refresh_pending) break;
      }
      trade_ui_refresh_pending = !1;
    })();
    return trade_ui_refresh_running.finally(() => {
      trade_ui_refresh_running = null;
    });
  }
  function schedule_trade_ui_refresh(delay = 0, retry = !1) {
    if (!nte_extension_alive()) return;
    if (trade_category_soft_mode()) {
      trade_ui_refresh_pending = !0;
      return;
    }
    if (trade_ui_refresh_muted) {
      trade_ui_refresh_pending = !0;
      return;
    }
    clearTimeout(trade_ui_refresh_timer);
    trade_ui_refresh_timer = setTimeout(() => {
      trade_ui_refresh_timer = 0;
      run_trade_ui_refresh_now().catch(() => {});
    }, Math.max(0, delay));
    if (retry) {
      clearTimeout(trade_ui_refresh_retry_timer);
      trade_ui_refresh_retry_timer = setTimeout(() => {
        trade_ui_refresh_retry_timer = 0;
        run_trade_ui_refresh_now().catch(() => {});
      }, Math.max(0, delay) + 220);
    }
  }
  // The React trades UI mutates offer tiles in place, so watching for added
  // nodes misses item add/remove. Compare a signature instead, which also
  // keeps our own value spans from retriggering the refresh.
  let trade_offer_signature = null;
  function mutation_touches_trade_offers(mutation) {
    let node =
      1 === mutation.target?.nodeType
        ? mutation.target
        : mutation.target?.parentElement;
    return !!node?.closest?.(".trade-request-window-offers");
  }
  function get_trade_offer_signature() {
    let offers = [];
    for (let offer of document.querySelectorAll(
      ".trade-request-window-offer",
    )) {
      let items = [
        ...offer.querySelectorAll(
          ".trade-request-item:not(.blank-item):not(.draggable-border)",
        ),
      ].map(
        (item) =>
          item.querySelector('a[href*="/catalog/"], a[href*="/bundles/"]')
            ?.getAttribute("href") ||
          item.querySelector(".item-name")?.textContent?.trim() ||
          "?",
      );
      offers.push(items.join(","));
    }
    return offers.join("|");
  }
  function sync_trade_offer_changes() {
    let signature = get_trade_offer_signature();
    if (signature === trade_offer_signature) return;
    trade_offer_signature = signature;
    schedule_trade_ui_refresh(0, !0);
  }
  async function N() {
    try {
      if (trade_page_should_skip_hidden() || !nte_extension_alive()) return;
      ensure_trade_item_price_styles();
      await sync_trade_profit_mode();
      ensure_trade_list_filter_ui();
      try {
        (0, u.default)();
      } catch (err) {
        console.debug("NTE trade links refresh failed", err);
      }
      bind_trade_detail_uaid_refresh();
      if (typeof schedule_ownership_check === "function")
        schedule_ownership_check();
      // p() reads the offer totals that S() writes, so running them together
      // let the win/loss chips render the previous pass's numbers.
      await Promise.allSettled([Promise.resolve(m()), S()]);
      try {
        await p();
      } catch (err) {
        console.debug("NTE trade stats refresh failed", err);
      }
      try {
        await C();
      } catch (err) {
        console.debug("NTE post-tax warning refresh failed", err);
      }
      // Mount sales before flags so projected/rare land on the right, not under $.
      try {
        mount_trade_sales_hover_targets();
      } catch (err) {
        console.debug("NTE trade sales hover mount failed", err);
      }
      try {
        w();
      } catch (err) {
        console.debug("NTE trade flags refresh failed", err);
      }
      try {
        sync_trade_flag_sides_for_sales();
      } catch (err) {
        console.debug("NTE trade flag side sync failed", err);
      }
      try {
        mount_trade_inventory_reload_buttons();
      } catch (err) {
        console.debug("NTE inventory reload buttons failed", err);
      }
      try {
        (0, B.default)();
      } catch (err) {
        console.debug("NTE trade module B failed", err);
      }
      try {
        (0, A.default)();
      } catch (err) {
        console.debug("NTE trade module A failed", err);
      }
      try {
        ensure_nte_serial_hash_button();
      } catch (err) {
        console.debug("NTE serial hash button failed", err);
      }
      ensure_nte_quick_proof_button().catch(() => {});
      L();
      F();
      sync_mobile_trade_inventory_scroll();
      if (typeof nte_is_lite !== "function" || !nte_is_lite()) {
        if (typeof inject_trade_history_button === "function")
          inject_trade_history_button();
      }
      if (typeof inject_trade_request_analyze_button === "function")
        inject_trade_request_analyze_button();
      if (typeof schedule_ownership_check === "function")
        schedule_ownership_check();
      assert_trade_page_dominance();
    } catch (err) {
      console.error("NTE trade UI refresh failed", err);
    }
  }
  async function F() {
    let refresh_timer = 0;
    async function run_refresh() {
      await S();
      await p();
      await C();
    }
    // Debounce per keystroke; the three passes are heavy.
    function e() {
      clearTimeout(refresh_timer);
      refresh_timer = setTimeout(() => {
        run_refresh().catch(() => {});
      }, 120);
    }
    let t = document.querySelectorAll('[name="robux"]');
    if (t[0])
      for (let robux_input of t)
        robux_input.dataset.nteTradeRefreshBound ||
          ((robux_input.dataset.nteTradeRefreshBound = "1"),
          robux_input.addEventListener("input", e));
  }
  let trade_ad_offer_robux_autofill_done = false,
    trade_ad_offer_robux_autofill_attempts = 0,
    trade_ad_offer_robux_autofill_timer = 0;
  function get_trade_ad_offer_robux_param() {
    try {
      let amount = Math.max(
        0,
        Math.floor(
          Number(new URLSearchParams(location.search).get("nte_offer_robux")) ||
            0,
        ),
      );
      return Number.isFinite(amount) ? amount : 0;
    } catch {
      return 0;
    }
  }
  function dispatch_trade_ad_robux_input_events(input) {
    for (let type of ["input", "change", "blur"]) {
      try {
        input.dispatchEvent(new Event(type, { bubbles: true }));
      } catch {}
    }
  }
  function set_trade_ad_robux_input_value(input, amount) {
    let value = String(Math.max(0, Math.floor(Number(amount) || 0)));
    try {
      let setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter ? setter.call(input, value) : (input.value = value);
    } catch {
      input.value = value;
    }
    dispatch_trade_ad_robux_input_events(input);
  }
  function get_trade_ad_offer_robux_input() {
    let offers = document.querySelectorAll(".trade-request-window-offer");
    if (offers[1]) {
      let input = offers[1].querySelector('[name="robux"]');
      if (input) return input;
    }
    let inputs = document.querySelectorAll(
      '.trade-request-window [name="robux"], [name="robux"]',
    );
    return inputs.length ? inputs[inputs.length - 1] : null;
  }
  function apply_trade_ad_offer_robux_param() {
    if (trade_ad_offer_robux_autofill_done) return;
    let amount = get_trade_ad_offer_robux_param();
    if (!(amount > 0)) {
      trade_ad_offer_robux_autofill_done = true;
      return;
    }
    let input = get_trade_ad_offer_robux_input();
    if (!input) {
      if (++trade_ad_offer_robux_autofill_attempts <= 30) {
        clearTimeout(trade_ad_offer_robux_autofill_timer);
        trade_ad_offer_robux_autofill_timer = setTimeout(
          apply_trade_ad_offer_robux_param,
          250,
        );
      }
      return;
    }
    set_trade_ad_robux_input_value(input, amount);
    trade_ad_offer_robux_autofill_done = true;
    try {
      let url = new URL(location.href);
      url.searchParams.delete("nte_offer_robux");
      history.replaceState(history.state, "", url.toString());
    } catch {}
  }
  console.info(
    `%c${c.getExtensionTitle()} v${chrome.runtime.getManifest().version} has started!`,
    "color: #0084DD",
  );
  console.info(
    "%cJoin our Discord: discord.gg/4XWE7yy2uE",
    "color: #5865F2; font-weight: bold",
  );
  apply_trade_ad_offer_robux_param();
  c.refreshData(N);
  // Don't wait on Rolimons or React mount — list features need an early kick.
  // Inbound/Outbound first paint remounts rows a lot; pause control mut work
  // briefly so we don't fight React (without soft-mode killing value fetches).
  try {
    let boot_tab = get_current_trade_tab();
    if (boot_tab === "inbound" || boot_tab === "outbound") {
      pause_trade_row_mut_observer(2800);
      setTimeout(() => {
        if (trade_category_soft_mode() || trade_row_mut_observer_paused())
          return;
        flush_deferred_trade_row_controls_reattach();
        ensure_trade_row_list_controls();
      }, 3000);
    }
  } catch {}
  schedule_trade_ui_refresh(0, true);
  // Own timers: the scheduler keeps only its latest call. The watchers above are paused for the
  // first 2.8 s, so item cards that mount in that gap get their values from these passes.
  for (let delay of [1500, 3000, 4000])
    setTimeout(() => schedule_trade_ui_refresh(0), delay);
  // missing-chrome watch: present -> missing (1 refresh/s, 5 tries per page + selected trade) -> gave up; chrome back or a new key re-arms
  let trade_ui_missing_chrome_key = "",
    trade_ui_missing_chrome_tries = 0;
  setInterval(() => {
    if (trade_category_soft_mode()) return;
    if (!trade_ui_missing_chrome()) {
      trade_ui_missing_chrome_tries = 0;
      return;
    }
    // Some trades have no row for the chrome; passes that could not add it
    // will not add it on the sixth try either.
    let key =
      location.href +
      "|" +
      get_selected_trade_id_sync(document.querySelector(".trade-row.selected"));
    if (key !== trade_ui_missing_chrome_key) {
      trade_ui_missing_chrome_key = key;
      trade_ui_missing_chrome_tries = 0;
    }
    if (trade_ui_refresh_running || ++trade_ui_missing_chrome_tries > 5) return;
    schedule_trade_ui_refresh(0, false);
  }, 1000);
  // list init: waiting for .trades-container (5 s observer, 30 s fast poll, ~10 min slow poll) -> bound | abandoned
  (async () => {
    let e = document.querySelector(".trades-container");
    if (!e) e = await c.waitForElm(".trades-container");
    // React trades UI can mount after the default 5s waitForElm timeout, or
    // much later after in-app navigation; keep a slow capped poll for that.
    if (!e) {
      for (let i = 0; i < 360 && !e && nte_extension_alive(); i++) {
        await new Promise((r) => setTimeout(r, i < 60 ? 500 : 2000));
        e = document.querySelector(".trades-container");
      }
    }
    if (!e) return;
    let _obs_L_timer = 0;
    function schedule_list_ui_refresh() {
      if (trade_ui_refresh_muted || trade_category_soft_mode()) return;
      if (trade_row_mut_observer_paused() || !nte_extension_alive()) return;
      clearTimeout(_obs_L_timer);
      _obs_L_timer = setTimeout(() => {
        _obs_L_timer = 0;
        if (trade_category_soft_mode() || trade_row_mut_observer_paused())
          return;
        schedule_trade_ui_refresh(0, !1);
      }, 180);
    }
    let last_selected_trade_overlay_key = "";
    function reset_trade_detail_overlays() {
      try {
        if (typeof hide_trade_sales_hover_panel === "function")
          hide_trade_sales_hover_panel();
        // Drop stale thumb overlays for the previous trade. Also clear
        // hasAssetLink — otherwise Rolimons links never remount (c() skips
        // .hasAssetLink price rows and the fallback skips cards with prices).
        document
          .querySelectorAll(
            ".trades-list-detail .nte-thumb-overlay-host, .trades-list-detail .nte-uaid-thumb-link, .trades-list-detail .nte-rolimons-thumb-link, .trades-list-detail .nte-sales-hover-btn, .trades-list-detail .nte-rap-signal-btn",
          )
          .forEach((node) => {
            try {
              node.remove();
            } catch {}
          });
        document
          .querySelectorAll(".trades-list-detail .hasAssetLink")
          .forEach((node) => {
            node.classList.remove("hasAssetLink");
          });
      } catch {}
    }
    function on_trade_row_selected(node) {
      if (!(node instanceof Element)) return;
      if (trade_category_soft_mode() || trade_row_mut_observer_paused()) return;
      let key =
        (typeof get_selected_trade_id_sync === "function" &&
          get_selected_trade_id_sync(node)) ||
        node.getAttribute("data-tradeid") ||
        node.getAttribute("data-trade-id") ||
        node.id ||
        node.querySelector?.(".trade-row-container")?.id ||
        "";
      key = String(key || "").trim();
      // React re-stamps class on the same selected row — do not tear down
      // overlays unless the trade actually changed (that caused sales flicker).
      if (key && key === last_selected_trade_overlay_key) return;
      if (key) last_selected_trade_overlay_key = key;
      if (key) mark_roblox_owned_detail(key, 1500);
      reset_trade_detail_overlays();
      reset_ownership_check_state_for_row(node);
      if (typeof prewarm_ownership_for_row === "function")
        prewarm_ownership_for_row(node);
      if (typeof schedule_ownership_check === "function")
        schedule_ownership_check(0);
      // React re-renders the list on select and strips our injected controls.
      // Reattach via debounce — sync ensure here fought React and froze Inbound.
      restore_trade_row_id_from_fp(node);
      schedule_deferred_trade_row_controls_reattach([node]);
      schedule_list_ui_refresh();
    }
    new MutationObserver((mutations) => {
      if (
        trade_ui_refresh_muted ||
        trade_category_soft_mode() ||
        trade_row_mut_observer_paused()
      )
        return;
      let stripped = collect_stripped_trade_row_controls(mutations);
      if (stripped.size) {
        // Park only here. Sync reattach+ensure on every React strip caused a
        // Completed→Inbound main-thread freeze (lock mount → strip → remount).
        for (let row of stripped) restore_trade_row_id_from_fp(row);
        schedule_deferred_trade_row_controls_reattach(stripped);
      }
      if (mutation_is_extension_only(mutations)) return;
      if (mutations.some(mutation_touches_trade_offers))
        sync_trade_offer_changes();
      // Collect instead of returning so later mutations (e.g. a `selected`
      // class change) are still processed.
      let needs_list_refresh = !1;
      for (let t of mutations) {
        if ("attributes" === t.type) {
          let node = t.target;
          if (
            node?.classList?.contains("trade-row") &&
            node.classList.contains("selected")
          ) {
            on_trade_row_selected(node);
            continue;
          }
        }
        if ("childList" !== t.type || !t.addedNodes) continue;
        for (let node of t.addedNodes) {
          if (!(node instanceof Element) || is_nte_owned_mutation_node(node))
            continue;
          if (node.classList?.contains("trade-item-card")) {
            if (typeof schedule_ownership_check === "function")
              schedule_ownership_check(0);
            needs_list_refresh = !0;
            continue;
          }
          if (
            node.matches?.(
              ".item-card-container[data-collectibleiteminstanceid], .trade-item-card[data-collectibleiteminstanceid]",
            ) ||
            node.querySelector?.(
              ".item-card-container[data-collectibleiteminstanceid], .trade-item-card[data-collectibleiteminstanceid]",
            )
          ) {
            if (typeof schedule_ownership_check === "function")
              schedule_ownership_check(0);
            needs_list_refresh = !0;
            continue;
          }
          if (
            node.classList?.contains("trade-row") ||
            node.querySelector?.(".trade-row") ||
            node.classList?.contains("loading") ||
            node.classList?.contains("trade-request-item")
          )
            needs_list_refresh = !0;
        }
      }
      needs_list_refresh && schedule_list_ui_refresh();
    }).observe(e, {
      attributes: !0,
      attributeFilter: ["class"],
      childList: !0,
      subtree: !0,
    });
    e.addEventListener(
      "pointerdown",
      (event) => {
        let row = event.target?.closest?.(".trade-row");
        if (!row || !e.contains(row)) return;
        reset_ownership_check_state_for_row(row);
        prewarm_ownership_for_row(row);
        schedule_ownership_check(0);
      },
      true,
    );
    e.addEventListener(
      "click",
      (event) => {
        let row = event.target?.closest?.(".trade-row");
        if (!row || !e.contains(row)) return;
        reset_ownership_check_state_for_row(row);
        prewarm_ownership_for_row(row);
        schedule_ownership_check(0);
      },
      true,
    );
    schedule_trade_ui_refresh(0, !0);
    let _last_observed_tab = get_current_trade_tab();
    let _last_observed_path = location.pathname || "";
    function check_tab_switch() {
      try {
      let current = get_current_trade_tab();
      let path = location.pathname || "";
      if (current === _last_observed_tab && path === _last_observed_path) return;
      let previous = _last_observed_tab;
      _last_observed_tab = current;
      _last_observed_path = path;
      unlock_trade_page_pointer_trap();
      if (
        current === "counter" ||
        current === "send" ||
        previous === "counter" ||
        previous === "send"
      ) {
        if (typeof finish_trade_category_soft_mode === "function")
          finish_trade_category_soft_mode();
        cancel_background_trade_fetch();
        schedule_trade_ui_refresh(0, true);
        setTimeout(() => schedule_trade_ui_refresh(0, true), 400);
        setTimeout(() => schedule_trade_ui_refresh(0, true), 1500);
        setTimeout(() => schedule_trade_ui_refresh(0, true), 3500);
        if (current === "inbound" || current === "outbound") {
          if (trade_row_decline_enabled) prime_trade_row_decline();
        } else {
          remove_trade_row_decline_buttons();
          trade_row_decline_prime_started = false;
        }
        return;
      }
      // Soft mode: no lock reattach / L / mut-observer work until React
      // finishes remounting Inbound (that storm hard-froze the page).
      begin_trade_category_soft_mode();
      cancel_background_trade_fetch();
      setTimeout(unlock_trade_page_pointer_trap, 0);
      setTimeout(unlock_trade_page_pointer_trap, 300);
      setTimeout(() => {
        unlock_trade_page_pointer_trap();
        reset_ownership_check_state();
        if (current !== "inbound" && current !== "outbound") {
          remove_trade_row_decline_buttons();
          trade_row_decline_prime_started = false;
        } else if (trade_row_decline_enabled) {
          prime_trade_row_decline();
        }
        schedule_trade_daily_limit_refresh(0, true);
        // Refresh is scheduled by soft-mode end — do not kick N()/L() early.
      }, 500);
      } catch (err) {
        console.debug("NTE tab switch check failed", err);
      }
    }
    // New trades UI uses a Category <select>, not .trade-tab-group. Observing
    // the whole trades tree (attributes+subtree) for tab switches thrashed the
    // main thread on Inbound remount. Poll URL + popstate only.
    setInterval(check_tab_switch, 500);
    window.addEventListener("popstate", () => setTimeout(check_tab_switch, 0));
    let trade_page_visibility_last = document.hidden;
    document.addEventListener("visibilitychange", () => {
      let hidden = document.hidden;
      if (hidden === trade_page_visibility_last) return;
      trade_page_visibility_last = hidden;
      if (hidden) {
        cancel_background_trade_fetch();
      } else {
        schedule_trade_ui_refresh(0, !1);
      }
    });
    // Roblox new UI (nl=true) hydrates the trades page React-style, so the
    // initial mount can fire before rows/detail exist. Watch the container
    // for changes and re-run the UI refresh (value summaries, devline, lock,
    // decline, etc.) when new elements appear. Toggle via the setting.
    (function bind_roblox_new_ui_refresh_observer() {
      let debounce = 0;
      function on_mut(mutations) {
        if (
          trade_ui_refresh_muted ||
          trade_category_soft_mode() ||
          trade_row_mut_observer_paused() ||
          mutation_is_extension_only(mutations)
        )
          return;
        clearTimeout(debounce);
        debounce = setTimeout(() => {
          if (trade_category_soft_mode() || trade_row_mut_observer_paused())
            return;
          schedule_trade_ui_refresh(0, false);
        }, 180);
      }
      let bound = false;
      function ensure() {
        if (bound) return;
        let host =
          document.getElementById("trade-row-scroll-container") ||
          document.querySelector(".trades-container") ||
          document.querySelector(".trade-row-list");
        if (!host) return;
        bound = true;
        let observer = new MutationObserver(on_mut);
        observer.observe(host, { childList: true, subtree: true });
        // Also watch the detail pane area when it shows up.
        let detail_observer_bound = false;
        let detail_check = setInterval(() => {
          let detail = document.querySelector(
            ".trade-list-detail, .trade-list-detail-offer, .trade-request-window",
          );
          if (!detail || detail_observer_bound) return;
          detail_observer_bound = true;
          let dob = new MutationObserver(on_mut);
          dob.observe(detail, { childList: true, subtree: true });
        }, 1500);
        setTimeout(() => clearInterval(detail_check), 30000);
      }
      // Send/counter pages have no trade row list, so the request window has
      // its own watcher that always runs. Offer changes compare signatures —
      // a blanket refresh on every React mutation froze the page.
      let request_obs = null;
      let request_host = null;
      setInterval(() => {
        let request = document.querySelector(".trade-request-window");
        if (request === request_host && request_host?.isConnected) return;
        if (request_obs) {
          try {
            request_obs.disconnect();
          } catch {}
          request_obs = null;
        }
        request_host = request || null;
        if (!request) return;
        request_obs = new MutationObserver((mutations) => {
          if (
            trade_ui_refresh_muted ||
            trade_category_soft_mode() ||
            trade_row_mut_observer_paused() ||
            mutation_is_extension_only(mutations)
          )
            return;
          if (mutations.some(mutation_touches_trade_offers))
            sync_trade_offer_changes();
        });
        request_obs.observe(request, { childList: true, subtree: true });
        schedule_trade_ui_refresh(0, true);
      }, 500);
      // Wait briefly for the page to mount before binding.
      let try_bind = setInterval(() => {
        if (bound) {
          clearInterval(try_bind);
          return;
        }
        if (
          c.is_roblox_new_ui?.() &&
          (document.getElementById("trade-row-scroll-container") ||
            document.querySelector(".trades-container") ||
            document.querySelector(".trade-row-list"))
        ) {
          ensure();
        }
      }, 1000);
      setTimeout(() => clearInterval(try_bind), 20000);
    })();
  })();
  async function rerender_open_trade_history_panel() {
    let btn = document.querySelector(".nte-history-btn--active");
    if (!btn || !document.querySelector(".nte-history-panel")) return;
    await run_trade_history(btn, {
      close_if_same: false,
      mode: btn.__nte_history_mode || "uaid",
      item_side: btn.__nte_history_item_side || "partner",
    });
  }
  chrome.runtime.onMessage.addListener(function (e, t) {
    if (colorblind_trade_refresh_messages.includes(e)) {
      (async () => {
        await N();
        await rerender_open_trade_history_panel();
      })();
      return;
    }
    if (trade_ui_refresh_messages.includes(e)) N();
    if (e === "Show Quick Decline Button") L();
    if (e === "Show Trade Lock Button") L();
    if (e === "Fast Trade Loading") {
      (async () => {
        if (await c.getOption("Fast Trade Loading"))
          schedule_trade_ui_refresh(0, !1);
        else cancel_background_trade_fetch();
      })();
    }
    if (e === partner_value_on_trade_lists_option_name) L();
    if (e === "Analyze Trade") {
      if (typeof nte_is_lite !== "function" || !nte_is_lite()) {
        inject_trade_history_button();
        inject_trade_request_analyze_button();
      }
    }
    if (
      e === "Add Item Ownership Buttons" ||
      e === ownership_link_provider_key
    ) {
      schedule_uaid_link_refresh(0, !0);
    }
    if (e === "Duplicate Trade Warning")
      schedule_duplicate_trade_warning_update(0);
    if (e === "Miss Send Warning") schedule_miss_send_warning_update(0);
  });
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (
        changes["Add Item Ownership Buttons"] ||
        changes[ownership_link_provider_key]
      )
        schedule_uaid_link_refresh(0, !0);
      if (
        changes[trade_value_source_key] ||
        changes["Trade Win/Loss Stats"] ||
        changes.values_to_use ||
        changes["Values to use"]
      )
        N();
    });
  } catch {}
  try {
    let keepalive_port = null,
      keepalive_timer = 0;
    function stop_keepalive() {
      clearInterval(keepalive_timer);
      keepalive_timer = 0;
      try {
        keepalive_port?.disconnect?.();
      } catch {}
      keepalive_port = null;
    }
    function start_keepalive() {
      if (!nte_extension_alive()) return stop_keepalive();
      try {
        keepalive_port = chrome.runtime.connect({ name: "nte-keepalive" });
        keepalive_port.onDisconnect.addListener(() => {
          if (!nte_extension_alive()) stop_keepalive();
        });
      } catch {
        return stop_keepalive();
      }
      clearInterval(keepalive_timer);
      keepalive_timer = setInterval(() => {
        if (!nte_extension_alive()) return stop_keepalive();
        try {
          keepalive_port.postMessage({ type: "ping" });
        } catch {
          try {
            if (!nte_extension_alive()) return stop_keepalive();
            keepalive_port = chrome.runtime.connect({ name: "nte-keepalive" });
          } catch {
            stop_keepalive();
          }
        }
      }, 25000);
    }
    start_keepalive();
  } catch {}

  const trade_daily_limit_max = 100;
  const trade_daily_limit_window_ms = 24 * 60 * 60 * 1000;
  const trade_daily_limit_cache_ttl_ms = 45000;
  const trade_daily_limit_api_max_pages = 15;
  let trade_daily_limit_styles_injected = false;
  let trade_daily_limit_refresh_timer = 0;
  let trade_daily_limit_countdown_timer = 0;
  let trade_daily_limit_request_token = 0;
  let trade_daily_limit_cache = null;
  // trade id -> created ms behind the last shown count, so partial scans merge by id.
  let trade_daily_limit_by_id = new Map();
  let trade_daily_limit_inflight = null;
  // Failed/partial scans back off so N() passes don't each start another scan.
  let trade_daily_limit_retry_at = 0;
  const trade_daily_limit_retry_delay_ms = 15000;
  // daily limit: not loaded -> fetching -> loaded (cached 45 s) | partial/failed (15 s back-off, up to 4 timed retries, then on the next refresh call)
  let trade_daily_limit_retry_timer = 0,
    trade_daily_limit_retry_count = 0;
  let trade_daily_limit_state = { count: 0, at_limit: false, reset_at: null };
  // False until one API fetch succeeds, so a failure never shows a fake 0/100.
  let trade_daily_limit_loaded = false;
  // Roblox's 100/24h limit is per account, so its records are kept per signed-in user.
  function trade_daily_limit_user_key(base) {
    let uid = document.querySelector('meta[name="user-data"]')?.getAttribute("data-userid");
    return /^\d+$/.test(uid || "") ? `${base}:${uid}` : base;
  }
  const trade_daily_limit_counter_storage_key = () =>
    trade_daily_limit_user_key("nte_trade_daily_limit_counter_trade_ids");
  const trade_daily_limit_sent_storage_key = () =>
    trade_daily_limit_user_key("nte_trade_daily_limit_sent_trade_ids");
  const trade_daily_limit_record_max_age_ms =
    trade_daily_limit_window_ms + 3600000;
  let trade_daily_limit_counter_trade_ids_memory = null;
  let trade_daily_limit_sent_trade_ids_memory = null;

  function prune_trade_daily_limit_id_records(records, now = Date.now()) {
    if (!records || typeof records !== "object") return {};
    let pruned = {};
    for (let [id, at] of Object.entries(records)) {
      let ts = Number(at);
      if (
        !id ||
        !Number.isFinite(ts) ||
        now - ts > trade_daily_limit_record_max_age_ms
      )
        continue;
      pruned[String(id)] = ts;
    }
    return pruned;
  }

  function get_trade_daily_limit_counter_records_sync() {
    return trade_daily_limit_counter_trade_ids_memory || {};
  }

  function get_trade_daily_limit_sent_records_sync() {
    return trade_daily_limit_sent_trade_ids_memory || {};
  }

  async function load_trade_daily_limit_counter_records() {
    let records = {};
    try {
      records = await new Promise((resolve) => {
        chrome.storage.local.get(
          [trade_daily_limit_counter_storage_key()],
          (result) => {
            resolve(result?.[trade_daily_limit_counter_storage_key()] || {});
          },
        );
      });
    } catch {}
    records = prune_trade_daily_limit_id_records(records);
    trade_daily_limit_counter_trade_ids_memory = records;
    return records;
  }

  async function load_trade_daily_limit_sent_records() {
    let records = {};
    try {
      records = await new Promise((resolve) => {
        chrome.storage.local.get(
          [trade_daily_limit_sent_storage_key()],
          (result) => {
            resolve(result?.[trade_daily_limit_sent_storage_key()] || {});
          },
        );
      });
    } catch {}
    records = prune_trade_daily_limit_id_records(records);
    trade_daily_limit_sent_trade_ids_memory = records;
    return records;
  }

  function invalidate_trade_daily_limit_cache() {
    trade_daily_limit_cache = null;
  }

  async function record_trade_daily_limit_counter_trade_id(trade_id) {
    let id = String(trade_id ?? "").trim();
    if (!id) return;
    let records = { ...get_trade_daily_limit_counter_records_sync() };
    records[id] = Date.now();
    records = prune_trade_daily_limit_id_records(records);
    trade_daily_limit_counter_trade_ids_memory = records;
    invalidate_trade_daily_limit_cache();
    try {
      chrome.storage.local.set(
        { [trade_daily_limit_counter_storage_key()]: records },
        () => {},
      );
    } catch {}
    schedule_trade_daily_limit_refresh(800, true);
  }

  async function record_trade_daily_limit_send_trade_id(trade_id) {
    let id = String(trade_id ?? "").trim();
    if (!id) return;
    if (get_trade_daily_limit_counter_records_sync()[id]) return;
    let records = { ...get_trade_daily_limit_sent_records_sync() };
    records[id] = Date.now();
    records = prune_trade_daily_limit_id_records(records);
    trade_daily_limit_sent_trade_ids_memory = records;
    invalidate_trade_daily_limit_cache();
    try {
      chrome.storage.local.set(
        { [trade_daily_limit_sent_storage_key()]: records },
        () => {},
      );
    } catch {}
    schedule_trade_daily_limit_refresh(800, true);
  }

  // Covers sends made through the extension's own fetch_trade_api.
  async function note_trade_daily_limit_trade_api_from_fetch(args, response) {
    if (!response?.ok) return;
    let input = args[0];
    let init = args[1];
    let url = typeof input === "string" ? input : input?.url || "";
    let method = String(
      init?.method || (typeof input !== "string" ? input?.method : "") || "GET",
    ).toUpperCase();
    if (method !== "POST") return;
    let json = await response.clone().json().catch(() => null);
    let id = json?.id ?? json?.tradeId;
    if (!id) return;
    if (
      /trades\.roblox\.com\/v[12]\/trades\/\d+\/counter(?:\?|$)/i.test(url)
    ) {
      await record_trade_daily_limit_counter_trade_id(id);
      return;
    }
    if (/trades\.roblox\.com\/v[12]\/trades\/send(?:\?|$)/i.test(url))
      await record_trade_daily_limit_send_trade_id(id);
  }

  // trade_list_request_patch.js (MAIN world) sees Roblox's own send/counter
  // POSTs; this isolated world's fetch never does.
  let trade_daily_limit_sent_listener_bound = false;
  function bind_trade_daily_limit_sent_listener() {
    if (trade_daily_limit_sent_listener_bound) return;
    trade_daily_limit_sent_listener_bound = true;
    document.addEventListener("nru_trade_sent", (event) => {
      let detail = event?.detail;
      if ("string" == typeof detail) {
        try {
          detail = JSON.parse(detail);
        } catch {
          detail = null;
        }
      }
      let trade_id = String(detail?.trade_id || "").trim();
      if (!trade_id) return;
      if (detail.kind === "counter")
        void record_trade_daily_limit_counter_trade_id(trade_id);
      else if (detail.kind === "send")
        void record_trade_daily_limit_send_trade_id(trade_id);
    });
  }

  function is_trade_daily_limit_excluded_trade_id(trade_id, excluded_set) {
    return excluded_set.has(String(trade_id ?? "").trim());
  }

  function build_trade_daily_limit_excluded_trade_ids(stored_counter_records) {
    return new Set(
      Object.keys(stored_counter_records || {})
        .map((id) => String(id).trim())
        .filter(Boolean),
    );
  }

  async function paginate_trades_list_for_daily_limit(
    list_type,
    cutoff,
    max_pages,
  ) {
    let trades = [];
    let cursor = "";
    for (let page = 0; page < max_pages; page++) {
      let url = `https://trades.roblox.com/v1/trades/${list_type}?limit=100&sortOrder=Desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      let resp = await fetch_trade_api(url, { credentials: "include" });
      if (!resp.ok) {
        trades.partial = true;
        return trades;
      }
      let json = await resp.json().catch(() => null);
      let page_trades = Array.isArray(json?.data) ? json.data : [];
      if (!page_trades.length) break;
      let reached_cutoff = false;
      for (let trade of page_trades) {
        let created = parse_duplicate_trade_warning_created(trade);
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

  function merge_trade_daily_limit_created_map(
    created_by_trade_id,
    trade,
    excluded,
  ) {
    let trade_id = get_trade_daily_limit_trade_id(trade);
    if (!trade_id || is_trade_daily_limit_excluded_trade_id(trade_id, excluded))
      return;
    let created = parse_duplicate_trade_warning_created(trade);
    if (!Number.isFinite(created)) return;
    let existing = created_by_trade_id.get(trade_id);
    if (!existing || created < existing) created_by_trade_id.set(trade_id, created);
  }

  function build_trade_daily_limit_timestamps(
    outbound_trades,
    local_sent_records,
    excluded,
    cutoff,
  ) {
    let created_by_trade_id = new Map();
    for (let trade of outbound_trades)
      merge_trade_daily_limit_created_map(created_by_trade_id, trade, excluded);
    for (let [trade_id, sent_at] of Object.entries(local_sent_records || {})) {
      let id = String(trade_id).trim();
      let created = Number(sent_at);
      if (
        !id ||
        !Number.isFinite(created) ||
        created < cutoff ||
        is_trade_daily_limit_excluded_trade_id(id, excluded) ||
        created_by_trade_id.has(id)
      )
        continue;
      created_by_trade_id.set(id, created);
    }
    return {
      by_id: created_by_trade_id,
      timestamps: [...created_by_trade_id.values()].sort((a, b) => a - b),
    };
  }

  function ensure_trade_daily_limit_styles() {
    if (trade_daily_limit_styles_injected) return;
    trade_daily_limit_styles_injected = true;
    let style = document.createElement("style");
    style.textContent = `
      #nteTradeDailyLimitCount .nte-trade-limit-help{position:relative;display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;margin-left:5px;padding:0;border:0;border-radius:50%;background:rgba(128,128,128,.22);color:inherit;font:inherit;font-size:10px;font-weight:700;line-height:1;cursor:pointer;vertical-align:middle;z-index:1;overflow:visible}
      #nteTradeDailyLimitCount .nte-trade-limit-help:hover,#nteTradeDailyLimitCount .nte-trade-limit-help.is-open{background:rgba(128,128,128,.32);z-index:2}
      #nteTradeDailyLimitCount:has(.nte-trade-limit-help:hover),
      #nteTradeDailyLimitCount:has(.nte-trade-limit-help.is-open){z-index:10050}
      #nteTradeDailyLimitCount .nte-trade-limit-tooltip{position:absolute;bottom:calc(100% + 6px);right:0;width:max-content;max-width:min(240px,calc(100vw - 24px));padding:7px 9px;font-size:11px;font-weight:500;line-height:1.4;text-align:center;color:#f3f4f6;background:#1f2937;border:1px solid rgba(255,255,255,.14);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.35);opacity:0;visibility:hidden;pointer-events:none;z-index:1;white-space:normal;isolation:isolate}
      #nteTradeDailyLimitCount .nte-trade-limit-tooltip::after{content:"";position:absolute;top:100%;right:2px;border:5px solid transparent;border-top-color:rgba(255,255,255,.14)}
      @media (hover:hover) and (pointer:fine){
        #nteTradeDailyLimitCount .nte-trade-limit-help:hover .nte-trade-limit-tooltip{opacity:1;visibility:visible}
      }
    `;
    document.head.appendChild(style);
  }

  function create_trade_daily_limit_counter(parent) {
    if (!parent) return null;
    ensure_trade_daily_limit_styles();
    let existing = document.getElementById("nteTradeDailyLimitCount");
    if (existing) return existing;
    let row = document.createElement("div");
    row.id = "nteTradeDailyLimitCount";
    row.className = "text-date-hint";
    row.style.width = "100%";
    row.style.marginTop = "6px";
    row.style.paddingLeft = "4px";
    row.style.textAlign = "left";
    row.style.whiteSpace = "nowrap";
    row.style.opacity = "1";
    row.style.display = "flex";
    row.style.alignItems = "center";
    let label = document.createElement("span");
    label.id = "nteTradeDailyLimitCountLabel";
    label.textContent = `—/${trade_daily_limit_max}`;
    let help = document.createElement("button");
    help.type = "button";
    help.className = "nte-trade-limit-help";
    help.id = "nteTradeDailyLimitHelp";
    help.textContent = "?";
    help.setAttribute("aria-label", "24-hour outbound trade limit info");
    let tip = document.createElement("span");
    tip.className = "nte-trade-limit-tooltip";
    tip.setAttribute("role", "tooltip");
    tip.textContent = "Loading trade limit…";
    help.append(tip);
    row.append(label, help);
    parent.append(row);
    if (typeof init_tap_tooltips === "function") init_tap_tooltips(help);
    return row;
  }

  function ensure_trade_daily_limit_counter(parent) {
    return (
      document.getElementById("nteTradeDailyLimitCount") ||
      create_trade_daily_limit_counter(parent)
    );
  }

  function build_trade_daily_limit_tooltip(state) {
    let count = Math.max(0, Number(state?.count) || 0);
    let remaining = Math.max(0, trade_daily_limit_max - count);
    let text = `Roblox only allows ${trade_daily_limit_max} trades to be sent in 24 hours. You have ${remaining} left.`;
    if (remaining <= 0 && Number.isFinite(state?.reset_at)) {
      let minutes = Math.max(1, Math.ceil((state.reset_at - Date.now()) / 60000));
      let hours = Math.floor(minutes / 60);
      text += ` Next slot frees in ${hours ? `${hours}h ` : ""}${minutes % 60}m.`;
    }
    return text;
  }

  function prune_trade_daily_limit_timestamps(timestamps, now = Date.now()) {
    let cutoff = now - trade_daily_limit_window_ms;
    return (Array.isArray(timestamps) ? timestamps : [])
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value >= cutoff)
      .sort((a, b) => a - b);
  }

  function compute_trade_daily_limit_state(timestamps, now = Date.now()) {
    let in_window = prune_trade_daily_limit_timestamps(timestamps, now);
    let count = in_window.length;
    let at_limit = count >= trade_daily_limit_max;
    let reset_at =
      at_limit && in_window.length
        ? in_window[0] + trade_daily_limit_window_ms
        : null;
    return { count, at_limit, reset_at, timestamps: in_window };
  }

  function get_trade_daily_limit_trade_id(trade) {
    let id = trade?.id ?? trade?.tradeId;
    return id != null && String(id).trim() ? String(id).trim() : "";
  }

  async function fetch_trade_daily_limit_timestamps_from_api() {
    let cutoff = Date.now() - trade_daily_limit_window_ms;
    let [stored_counter_records, stored_sent_records] = await Promise.all([
      load_trade_daily_limit_counter_records(),
      load_trade_daily_limit_sent_records(),
    ]);
    let excluded = build_trade_daily_limit_excluded_trade_ids(
      stored_counter_records,
    );
    let outbound = await paginate_trades_list_for_daily_limit(
      "outbound",
      cutoff,
      trade_daily_limit_api_max_pages,
    );
    let { timestamps, by_id } = build_trade_daily_limit_timestamps(
      outbound,
      stored_sent_records,
      excluded,
      cutoff,
    );
    if (!outbound.partial) return { timestamps, by_id, partial: false };
    // Partial scan: keep trades we already knew by id (never by time: server and
    // local send times differ for one trade) so the count never shrinks or doubles.
    let merged = new Map(by_id);
    for (let [id, created] of trade_daily_limit_by_id) {
      if (created < cutoff || is_trade_daily_limit_excluded_trade_id(id, excluded))
        continue;
      let fresh = merged.get(id);
      if (fresh == null || created < fresh) merged.set(id, created);
    }
    if (!merged.size && !trade_daily_limit_loaded) return null;
    return {
      timestamps: [...merged.values()].sort((a, b) => a - b),
      by_id: merged,
      partial: true,
    };
  }

  const trade_daily_limit_snapshot_key = () =>
    trade_daily_limit_user_key("nte_trade_daily_limit_snapshot");

  function persist_trade_daily_limit_snapshot(count) {
    let used = Math.min(
      trade_daily_limit_max,
      Math.max(0, Number(count) || 0),
    );
    let remaining = Math.max(0, trade_daily_limit_max - used);
    let snapshot = {
      count: used,
      remaining,
      max: trade_daily_limit_max,
      at_limit: remaining <= 0,
      reset_at: trade_daily_limit_state?.reset_at ?? null,
      fetched_at: Date.now(),
    };
    try {
      chrome.storage.local.set(
        { [trade_daily_limit_snapshot_key()]: snapshot },
        () => {},
      );
    } catch {}
  }

  function sync_trade_daily_limit_ui() {
    let label = document.getElementById("nteTradeDailyLimitCountLabel");
    let help = document.getElementById("nteTradeDailyLimitHelp");
    if (!label || !trade_daily_limit_loaded) return;
    let count = Math.min(
      trade_daily_limit_max,
      Math.max(0, Number(trade_daily_limit_state?.count) || 0),
    );
    set_text_if_changed(label, `${count}/${trade_daily_limit_max}`);
    persist_trade_daily_limit_snapshot(count);
    if (help) {
      let tip_text = build_trade_daily_limit_tooltip({
        ...trade_daily_limit_state,
        count,
      });
      let tip = help.querySelector(".nte-trade-limit-tooltip");
      if (!tip) {
        tip = document.createElement("span");
        tip.className = "nte-trade-limit-tooltip";
        tip.setAttribute("role", "tooltip");
        help.append(tip);
      }
      set_text_if_changed(tip, tip_text);
      if (typeof init_tap_tooltips === "function") init_tap_tooltips(help);
    }
  }

  async function refresh_trade_daily_limit_state(force = false) {
    if (
      !force &&
      trade_daily_limit_cache &&
      Date.now() - trade_daily_limit_cache.fetched_at <
        trade_daily_limit_cache_ttl_ms
    ) {
      trade_daily_limit_state = compute_trade_daily_limit_state(
        trade_daily_limit_cache.timestamps,
      );
      sync_trade_daily_limit_ui();
      return trade_daily_limit_state;
    }

    if (!force) {
      if (trade_daily_limit_inflight) return trade_daily_limit_inflight;
      if (Date.now() < trade_daily_limit_retry_at) {
        sync_trade_daily_limit_ui();
        return trade_daily_limit_state;
      }
    }

    let request_token = ++trade_daily_limit_request_token;
    let run = (async () => {
      let result = null;
      try {
        result = await fetch_trade_daily_limit_timestamps_from_api();
      } catch {}
      if (request_token !== trade_daily_limit_request_token) return trade_daily_limit_state;
      // Failed fetch: keep the previous state, do not cache it, back off before retrying.
      if (!result) {
        trade_daily_limit_retry_at = Date.now() + trade_daily_limit_retry_delay_ms;
        schedule_trade_daily_limit_retry();
        // Before the first good load, say it failed instead of "Loading…" forever.
        let tip = document.querySelector(
          "#nteTradeDailyLimitHelp .nte-trade-limit-tooltip",
        );
        if (tip && !trade_daily_limit_loaded)
          set_text_if_changed(
            tip,
            trade_daily_limit_retry_timer
              ? "Couldn't load your 24-hour trade limit yet. Retrying…"
              : "Couldn't load your 24-hour trade limit. Refresh the page to try again.",
          );
        return trade_daily_limit_state;
      }
      let api_ts = result.timestamps;

      trade_daily_limit_loaded = true;
      trade_daily_limit_by_id = result.by_id;
      // Partial results show now but are not cached; retry after the back-off.
      trade_daily_limit_cache = result.partial
        ? null
        : { fetched_at: Date.now(), timestamps: api_ts };
      trade_daily_limit_retry_at = result.partial
        ? Date.now() + trade_daily_limit_retry_delay_ms
        : 0;
      if (result.partial) schedule_trade_daily_limit_retry();
      else trade_daily_limit_retry_count = 0;
      trade_daily_limit_state = compute_trade_daily_limit_state(api_ts);
      sync_trade_daily_limit_ui();
      return trade_daily_limit_state;
    })();
    trade_daily_limit_inflight = run;
    try {
      return await run;
    } finally {
      if (trade_daily_limit_inflight === run) trade_daily_limit_inflight = null;
    }
  }

  function schedule_trade_daily_limit_refresh(delay = 0, force = false) {
    clearTimeout(trade_daily_limit_refresh_timer);
    trade_daily_limit_refresh_timer = setTimeout(() => {
      trade_daily_limit_refresh_timer = 0;
      refresh_trade_daily_limit_state(force).catch(() => {
        sync_trade_daily_limit_ui();
      });
    }, delay);
  }

  // A quiet page may never call refresh again, so a failed or partial scan
  // retries on its own timer (a refresh call can't cancel it), 4 times max.
  function schedule_trade_daily_limit_retry() {
    if (trade_daily_limit_retry_timer || trade_daily_limit_retry_count >= 4)
      return;
    trade_daily_limit_retry_count++;
    trade_daily_limit_retry_timer = setTimeout(() => {
      trade_daily_limit_retry_timer = 0;
      if (!nte_extension_alive()) return;
      refresh_trade_daily_limit_state().catch(() => {});
    }, trade_daily_limit_retry_delay_ms + 100);
  }

  try {
    chrome.runtime.onMessage.addListener((message, _sender, respond) => {
      if (message?.type !== "nte_get_trade_daily_limit") return;
      let replied = false;
      let timer = setTimeout(() => {
        reply_trade_daily_limit(
          trade_daily_limit_loaded ? trade_daily_limit_state : null,
        );
      }, 1200);
      function reply_trade_daily_limit(state) {
        if (replied) return;
        replied = true;
        clearTimeout(timer);
        if (!state) {
          respond({ ok: false, error: "Trade limit is still loading." });
          return;
        }
        let count = Math.min(
          trade_daily_limit_max,
          Math.max(0, Number(state.count) || 0),
        );
        let remaining = Math.max(0, trade_daily_limit_max - count);
        respond({
          ok: true,
          count,
          remaining,
          max: trade_daily_limit_max,
          at_limit: remaining <= 0 || !!state.at_limit,
          reset_at: state.reset_at ?? null,
        });
      }
      refresh_trade_daily_limit_state(!!message.force)
        .then((state) =>
          reply_trade_daily_limit(trade_daily_limit_loaded ? state : null),
        )
        .catch((err) => {
          if (replied) return;
          replied = true;
          clearTimeout(timer);
          respond({
            ok: false,
            error: err?.message || String(err),
          });
        });
      return true;
    });
  } catch {}

  function ensure_trade_daily_limit_countdown() {
    if (trade_daily_limit_countdown_timer) return;
    trade_daily_limit_countdown_timer = setInterval(() => {
      if (!document.getElementById("nteTradeDailyLimitCountLabel")) return;
      if (!trade_daily_limit_state?.at_limit || !trade_daily_limit_cache) return;
      // Old sends age out of the 24h window; recompute from cached timestamps.
      trade_daily_limit_state = compute_trade_daily_limit_state(
        trade_daily_limit_cache.timestamps,
      );
      sync_trade_daily_limit_ui();
    }, 30000);
  }

  function ensure_trade_daily_limit_observer() {
    bind_trade_daily_limit_sent_listener();
    void load_trade_daily_limit_counter_records();
    void load_trade_daily_limit_sent_records();
    ensure_trade_daily_limit_countdown();
    schedule_trade_daily_limit_refresh(0);
  }

  ensure_trade_daily_limit_observer();

  const duplicate_trade_warning_option_name = "Duplicate Trade Warning";
  const duplicate_trade_warning_hours_key = "duplicate_trade_warning_hours";
  const duplicate_trade_warning_hours_default = 24;
  const duplicate_trade_warning_cache_ttl_ms = 60000;
  const duplicate_trade_warning_max_pages = 10;
  const duplicate_trade_warning_max_age_ms = 7 * 24 * 60 * 60 * 1000;
  let duplicate_trade_warning_styles_injected = false;
  let duplicate_trade_warning_refresh_timer = 0;
  let duplicate_trade_warning_observer_started = false;
  let duplicate_trade_warning_request_token = 0;
  // dup-warning data: empty -> cached (60 s) | failed (15 s back-off, last good cache answers) -> refetch on the next dialog change
  let duplicate_trade_warning_cache = null;
  let duplicate_trade_warning_retry_at = 0;
  let duplicate_trade_warning_local_sent = {};

  function normalize_duplicate_trade_warning_hours(value) {
    let parsed = Number(
      String(value ?? "")
        .replace(/h/gi, "")
        .trim(),
    );
    if (!Number.isFinite(parsed))
      parsed = duplicate_trade_warning_hours_default;
    parsed = Math.round(parsed);
    return Math.max(1, Math.min(168, parsed));
  }

  function prune_duplicate_trade_warning_local_sent(now = Date.now()) {
    for (let [user_id, timestamp] of Object.entries(
      duplicate_trade_warning_local_sent,
    )) {
      if (
        !Number.isFinite(timestamp) ||
        now - timestamp > duplicate_trade_warning_max_age_ms
      )
        delete duplicate_trade_warning_local_sent[user_id];
    }
  }

  function is_send_offer_confirm_heading(el) {
    for (let node of el.querySelectorAll?.("h1, h2, h3") || []) {
      if (/^send offer$/i.test((node.textContent || "").trim())) return true;
    }
    return false;
  }
  function is_duplicate_trade_warning_modal(el) {
    if (!(el instanceof Element) || el.classList.contains("ng-hide"))
      return false;
    if (!el.getClientRects().length) return false;
    if (el.getAttribute?.("aria-hidden") === "true") return false;
    if (el.dataset?.state === "closed") return false;
    if (is_send_offer_confirm_heading(el)) return true;
    let text = el.textContent || "";
    return (
      /send a trade request/i.test(text) ||
      (/send request/i.test(text) && /review|trade|offer/i.test(text)) ||
      (/send offer/i.test(text) && /trades are final/i.test(text))
    );
  }

  function find_duplicate_trade_warning_modal() {
    let selectors = [
      ".foundation-web-dialog-content[data-state='open']",
      ".foundation-web-dialog-content",
      '[role="dialog"][data-state="open"]',
      '[role="dialog"][aria-modal="true"]',
      ".modal-dialog",
      ".modal-content",
      ".modal-body",
      '[role="dialog"]',
      ".rbx-overlay",
      ".rbx-modal",
      ".modal-container",
    ];
    let candidates = [];
    for (let selector of selectors)
      candidates.push(...document.querySelectorAll(selector));
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (is_duplicate_trade_warning_modal(candidates[i])) return candidates[i];
    }
    return null;
  }

  function find_duplicate_trade_warning_body(modal) {
    return modal.matches(
      ".modal-body, .foundation-web-dialog-content, [role='dialog']",
    )
      ? modal
      : modal.querySelector(
          ".modal-body, .foundation-web-dialog-content, [class*='dialog-body']",
        ) || modal;
  }

  function find_duplicate_trade_warning_insert_target(modal) {
    let miss = modal.querySelector(".nte-miss-send-warning");
    if (miss) return { node: miss, place: "before" };
    let body = find_duplicate_trade_warning_body(modal);
    let footer =
      body?.querySelector(
        ".modal-buttons, [class*='dialog-footer'], [class*='DialogFooter']",
      ) || null;
    if (footer) return { node: footer, place: "before" };
    let send_btn = [...(body?.querySelectorAll("button") || [])].find((btn) =>
      /^\s*send(\s+request)?\s*$/i.test(btn.textContent || ""),
    );
    if (send_btn?.parentElement)
      return { node: send_btn.parentElement, place: "before" };
    let candidates = Array.from(
      body?.querySelectorAll("div, p, span, h4, h5") || [],
    );
    let title = candidates.find(
      (el) =>
        (/send a trade request/i.test(el.textContent || "") ||
          /send request/i.test(el.textContent || "") ||
          /^send offer$/i.test((el.textContent || "").trim())) &&
        el.children.length <= 3,
    );
    if (title) return { node: title, place: "after" };
    return { node: body?.firstElementChild || body || modal, place: "after" };
  }

  function is_duplicate_trade_warning_relevant_page() {
    let page_type = c.getPageType();
    return (
      page_type === "details" ||
      page_type === "sendOrCounter" ||
      /\/users\/\d+\/trade/i.test(window.location.pathname) ||
      !!document.querySelector(".trade-request-window, .trades-container")
    );
  }

  function get_duplicate_trade_warning_partner_id() {
    let path_match = window.location.pathname.match(/\/users\/(\d+)\/trade/i);
    if (path_match) return String(path_match[1]);
    let header_link = [
      ...document.querySelectorAll(
        ".trades-header-nowrap .paired-name a[href*='/users/'], .paired-name a[href*='/users/']",
      ),
    ].at(-1);
    let href = header_link?.getAttribute("href") || header_link?.href || "";
    let href_match = href.match(/\/users\/(\d+)/i);
    if (href_match) return String(href_match[1]);
    return (
      get_selected_trade_partner_id(
        document.querySelector(".trade-row.selected"),
      ) || ""
    );
  }

  function ensure_duplicate_trade_warning_styles() {
    if (duplicate_trade_warning_styles_injected) return;
    duplicate_trade_warning_styles_injected = true;
    let style = document.createElement("style");
    style.textContent = `
      .nte-duplicate-trade-warning{margin:12px 0 0;padding:10px 12px;border-radius:8px;display:flex;align-items:flex-start;gap:10px;width:100%;box-sizing:border-box;background:rgba(245,158,11,.12);border:1px solid rgba(245,158,11,.34);color:#fbbf24;font-size:13px;font-weight:600;line-height:1.4}
      .nte-duplicate-trade-warning-icon{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;margin-top:1px;line-height:1;font-size:15px}
      .nte-duplicate-trade-warning-icon img{width:16px;height:16px;display:block}
      .nte-duplicate-trade-warning-copy{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 auto}
      .nte-duplicate-trade-warning-lead{font-weight:700}
      .nte-duplicate-trade-warning-ask{font-size:12px;font-weight:500;opacity:.88;line-height:1.35}
      .nte-duplicate-trade-warning strong{color:inherit;font-weight:800}
      .nte-duplicate-trade-warning+.nte-miss-send-warning{margin-top:10px}
      .foundation-web-dialog-content .nte-duplicate-trade-warning,[role="dialog"] .nte-duplicate-trade-warning{margin:12px 0}
      .light-theme .nte-duplicate-trade-warning{background:rgba(254,243,199,.96);border-color:rgba(217,119,6,.28);color:#92400e}
      .light-theme .nte-duplicate-trade-warning-ask{opacity:.82}
    `;
    document.head.appendChild(style);
  }

  function format_duplicate_trade_warning_age(timestamp) {
    let diff = Math.max(0, Date.now() - Number(timestamp || 0));
    if (diff < 60000) return "just now";
    if (diff < 3600000) return `${Math.max(1, Math.floor(diff / 60000))}m ago`;
    if (diff < 86400000)
      return `${Math.max(1, Math.floor(diff / 3600000))}h ago`;
    let days = Math.max(1, Math.floor(diff / 86400000));
    return `${days} day${days === 1 ? "" : "s"} ago`;
  }

  function build_duplicate_trade_warning(created_at) {
    let warning = document.createElement("div");
    warning.className = "nte-duplicate-trade-warning";
    warning.dataset.createdAt = String(created_at || 0);
    warning.innerHTML = `<span class="nte-duplicate-trade-warning-icon" aria-hidden="true">&#9888;</span><span class="nte-duplicate-trade-warning-copy"><span class="nte-duplicate-trade-warning-lead">You already sent this person a trade <strong>${format_duplicate_trade_warning_age(created_at)}</strong>.</span><span class="nte-duplicate-trade-warning-ask">Are you sure you want to send another?</span></span>`;
    return warning;
  }

  function remove_duplicate_trade_warning() {
    document
      .querySelectorAll(".nte-duplicate-trade-warning")
      .forEach((el) => el.remove());
  }

  function parse_duplicate_trade_warning_created(trade) {
    let raw =
      trade?.created ||
      trade?.createdAt ||
      trade?.createdDate ||
      trade?.createdUtc ||
      trade?.createdOn;
    let parsed = raw ? new Date(raw).getTime() : NaN;
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  function get_duplicate_trade_warning_trade_user_id(trade) {
    return String(
      trade?.user?.id || trade?.partner?.id || trade?.counterparty?.id || "",
    );
  }

  async function get_duplicate_trade_warning_recent_by_user(hours) {
    let normalized_hours = normalize_duplicate_trade_warning_hours(hours),
      cutoff = Date.now() - normalized_hours * 3600000;
    prune_duplicate_trade_warning_local_sent();

    if (
      duplicate_trade_warning_cache &&
      Date.now() - duplicate_trade_warning_cache.fetched_at <
        duplicate_trade_warning_cache_ttl_ms &&
      duplicate_trade_warning_cache.cutoff <= cutoff
    ) {
      let merged = {};
      for (let [user_id, timestamp] of Object.entries(
        duplicate_trade_warning_cache.latest_by_user,
      ))
        if (timestamp >= cutoff) merged[user_id] = timestamp;
      for (let [user_id, timestamp] of Object.entries(
        duplicate_trade_warning_local_sent,
      )) {
        if (
          timestamp >= cutoff &&
          (!merged[user_id] || timestamp > merged[user_id])
        )
          merged[user_id] = timestamp;
      }
      return merged;
    }

    let latest_by_user = {};
    let cursor = "";
    // A failed fetch backs off 15 s instead of refetching on every dialog
    // re-render; the merge below still answers from the last good cache.
    let fetch_failed = Date.now() < duplicate_trade_warning_retry_at;
    try {
      for (
        let page = 0;
        !fetch_failed && page < duplicate_trade_warning_max_pages;
        page++
      ) {
        let url = `https://trades.roblox.com/v1/trades/outbound?limit=100&sortOrder=Desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
        let resp = await fetch_trade_api(url, { credentials: "include" });
        if (!resp.ok) {
          fetch_failed = true;
          duplicate_trade_warning_retry_at = Date.now() + 15000;
          break;
        }
        let json = await resp.json().catch(() => null);
        let trades = Array.isArray(json?.data) ? json.data : [];
        if (!trades.length) break;
        let reached_cutoff = false;
        for (let trade of trades) {
          let created = parse_duplicate_trade_warning_created(trade);
          if (!Number.isFinite(created)) continue;
          if (created < cutoff) {
            reached_cutoff = true;
            break;
          }
          let user_id = get_duplicate_trade_warning_trade_user_id(trade);
          if (user_id && latest_by_user[user_id] === undefined)
            latest_by_user[user_id] = created;
        }
        if (reached_cutoff || !json?.nextPageCursor) break;
        cursor = json.nextPageCursor;
      }
    } catch {
      fetch_failed = true;
      duplicate_trade_warning_retry_at = Date.now() + 15000;
    }

    // Partial pages (429/error) are not cached; merge them into the last good cache
    // (within the current window) so a failure never forgets a known send.
    if (fetch_failed) {
      for (let [user_id, timestamp] of Object.entries(
        duplicate_trade_warning_cache?.latest_by_user || {},
      ))
        if (timestamp >= cutoff && !(latest_by_user[user_id] >= timestamp))
          latest_by_user[user_id] = timestamp;
    } else
      duplicate_trade_warning_cache = {
        fetched_at: Date.now(),
        cutoff,
        latest_by_user,
      };

    for (let [user_id, timestamp] of Object.entries(
      duplicate_trade_warning_local_sent,
    )) {
      if (
        timestamp >= cutoff &&
        (!latest_by_user[user_id] || timestamp > latest_by_user[user_id])
      )
        latest_by_user[user_id] = timestamp;
    }
    return latest_by_user;
  }

  async function update_duplicate_trade_warning() {
    if (!is_duplicate_trade_warning_relevant_page()) {
      remove_duplicate_trade_warning();
      return;
    }
    let modal = find_duplicate_trade_warning_modal();
    if (!modal) {
      remove_duplicate_trade_warning();
      return;
    }
    if (!(await c.getOption(duplicate_trade_warning_option_name))) {
      remove_duplicate_trade_warning();
      return;
    }
    let partner_id = get_duplicate_trade_warning_partner_id();
    if (!partner_id) {
      remove_duplicate_trade_warning();
      return;
    }
    let request_token = ++duplicate_trade_warning_request_token;
    let hours = normalize_duplicate_trade_warning_hours(
      await c.getOption(duplicate_trade_warning_hours_key),
    );
    let recent_by_user = await get_duplicate_trade_warning_recent_by_user(
      hours,
    ).catch(() => ({}));
    if (request_token !== duplicate_trade_warning_request_token) return;
    modal = find_duplicate_trade_warning_modal();
    if (!modal) return;

    let existing = modal.querySelector(".nte-duplicate-trade-warning");
    let recent_trade = recent_by_user[String(partner_id)] || 0;
    if (!recent_trade) {
      existing?.remove();
      return;
    }

    ensure_duplicate_trade_warning_styles();
    if (existing?.dataset.createdAt === String(recent_trade)) return;
    let warning = build_duplicate_trade_warning(recent_trade);
    if (existing) existing.replaceWith(warning);
    else {
      let target = find_duplicate_trade_warning_insert_target(modal);
      let node = target?.node;
      if (node?.parentElement && target.place === "before")
        node.parentElement.insertBefore(warning, node);
      else if (node?.parentElement && target.place === "after")
        node.insertAdjacentElement("afterend", warning);
      else if (node instanceof Element)
        node.insertAdjacentElement("afterbegin", warning);
      else modal.insertBefore(warning, modal.firstChild);
    }
  }

  function schedule_duplicate_trade_warning_update(delay = 50) {
    clearTimeout(duplicate_trade_warning_refresh_timer);
    duplicate_trade_warning_refresh_timer = setTimeout(() => {
      duplicate_trade_warning_refresh_timer = 0;
      update_duplicate_trade_warning().catch(() => {});
    }, delay);
  }

  function note_duplicate_trade_warning_send(event) {
    let btn = event.target?.closest?.("button");
    if (!(btn instanceof Element)) return;
    let modal = btn.closest(
      ".foundation-web-dialog-content, .modal-dialog, .modal-content, .modal-body, [role='dialog'], .rbx-overlay, .rbx-modal, .modal-container",
    );
    if (!is_duplicate_trade_warning_modal(modal)) return;
    let label = String(btn.textContent || "")
      .trim()
      .toLowerCase();
    if (
      !/send|submit|confirm/.test(label) &&
      !btn.classList.contains("btn-primary-md") &&
      !btn.classList.contains("btn-cta-md")
    )
      return;
    duplicate_trade_warning_cache = null;
    schedule_duplicate_trade_warning_update(2500);
    schedule_trade_daily_limit_refresh(4000, true);
  }

  function ensure_duplicate_trade_warning_observer() {
    if (duplicate_trade_warning_observer_started || !document.body) return;
    duplicate_trade_warning_observer_started = true;
    document.addEventListener("click", note_duplicate_trade_warning_send, true);
    ensure_trade_confirm_modal_observer();
    schedule_duplicate_trade_warning_update(0);
  }

  function trade_confirm_modal_node_relevant(node) {
    if (!(node instanceof Element)) return false;
    return !!(
      node.matches?.(
        '.foundation-web-dialog-content, .modal-dialog, .modal-content, .modal-body, [role="dialog"], .rbx-overlay, .rbx-modal, .modal-container',
      ) ||
      node.querySelector?.(
        '.foundation-web-dialog-content, .modal-dialog, .modal-content, .modal-body, [role="dialog"], .rbx-overlay, .rbx-modal, .modal-container',
      )
    );
  }

  function trade_confirm_modal_mutations_relevant(mutations) {
    for (let mutation of mutations || []) {
      for (let node of mutation.addedNodes || []) {
        if (trade_confirm_modal_node_relevant(node)) return true;
      }
      for (let node of mutation.removedNodes || []) {
        if (trade_confirm_modal_node_relevant(node)) return true;
      }
    }
    return false;
  }

  let trade_confirm_modal_observer_started = false;
  function ensure_trade_confirm_modal_observer() {
    if (trade_confirm_modal_observer_started || !document.body) return;
    trade_confirm_modal_observer_started = true;
    new MutationObserver((mutations) => {
      if (!trade_confirm_modal_mutations_relevant(mutations)) return;
      let relevant = is_duplicate_trade_warning_relevant_page();
      if (!relevant) {
        remove_duplicate_trade_warning();
        remove_miss_send_warning();
        return;
      }
      let modal = find_duplicate_trade_warning_modal();
      if (!modal) {
        remove_duplicate_trade_warning();
        remove_miss_send_warning();
        return;
      }
      schedule_duplicate_trade_warning_update();
      schedule_miss_send_warning_update();
    }).observe(document.body, { childList: true, subtree: true });
  }

  ensure_duplicate_trade_warning_observer();

  const miss_send_warning_option_name = "Miss Send Warning";
  const miss_send_warning_review_min_pct = 50;
  let miss_send_warning_styles_injected = false;
  let miss_send_warning_refresh_timer = 0;
  let miss_send_warning_observer_started = false;
  let miss_send_warning_request_token = 0;

  function is_miss_send_warning_relevant_page() {
    return is_duplicate_trade_warning_relevant_page();
  }

  function find_miss_send_warning_modal() {
    return find_duplicate_trade_warning_modal();
  }

  function miss_send_format_amount(value) {
    if (!Number.isFinite(value)) return "—";
    return Math.round(value).toLocaleString();
  }

  function get_miss_send_warning_modal_root(modal) {
    return (
      modal?.closest?.(
        ".foundation-web-dialog-content, [role='dialog'], .modal-dialog, .modal-content, .rbx-modal, .modal-container",
      ) || modal
    );
  }

  function get_miss_send_warning_send_button(modal) {
    let root = get_miss_send_warning_modal_root(modal);
    if (!root) return null;
    let direct = root.querySelector(
      '#modal-action-button, .modal-buttons button.btn-growth-md, .modal-buttons button[type="submit"]',
    );
    if (direct) return direct;
    return (
      [...root.querySelectorAll("button")].find((btn) =>
        /^\s*send(\s+request)?\s*$/i.test(btn.textContent || ""),
      ) || null
    );
  }

  function find_miss_send_warning_insert_point(modal) {
    let root = get_miss_send_warning_modal_root(modal);
    let body =
      root?.querySelector(
        ".modal-body, [class*='dialog-body'], .foundation-web-dialog-content",
      ) || modal;
    let footer =
      body?.querySelector(
        ".modal-buttons, [class*='dialog-footer'], [class*='DialogFooter']",
      ) || null;
    if (footer) return footer;
    let send_btn = get_miss_send_warning_send_button(root);
    return send_btn?.parentElement || body;
  }

  function ensure_miss_send_warning_styles() {
    if (miss_send_warning_styles_injected) return;
    miss_send_warning_styles_injected = true;
    let style = document.createElement("style");
    style.textContent = `
      .nte-miss-send-warning{margin-top:12px;padding:10px 12px;border-radius:8px;border:1px solid rgba(128,128,128,.28);background:rgba(128,128,128,.08);font-size:13px;line-height:1.35}
      .nte-miss-send-warning:has(.nte-miss-send-warning-confirm){margin-bottom:12px}
      .nte-miss-send-warning-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px}
      .nte-miss-send-warning-side{min-width:0;padding:8px 9px;border-radius:7px;background:rgba(0,0,0,.14);border:1px solid rgba(255,255,255,.06)}
      .nte-miss-send-warning-side-label{font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.04em;opacity:.78;margin-bottom:6px}
      .nte-miss-send-warning-row{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12px}
      .nte-miss-send-warning-row+.nte-miss-send-warning-row{margin-top:4px}
      .nte-miss-send-warning-row strong{font-weight:800;font-variant-numeric:tabular-nums}
      .nte-miss-send-warning-delta{margin-bottom:10px;padding:8px 10px;border-radius:7px;font-size:12px;font-weight:800}
      .nte-miss-send-warning-delta.is-overpay{background:rgba(239,68,68,.14);border:1px solid rgba(239,68,68,.34);color:#f87171}
      .nte-miss-send-warning-delta.is-gain{background:rgba(34,197,94,.12);border:1px solid rgba(34,197,94,.28);color:#4ade80}
      .nte-miss-send-warning-delta.is-even{background:rgba(148,163,184,.12);border:1px solid rgba(148,163,184,.24);color:#cbd5e1}
      .nte-miss-send-warning-confirm{display:flex;align-items:flex-start;gap:8px;cursor:pointer;user-select:none;font-size:12px;font-weight:700}
      .nte-miss-send-warning-check{margin-top:2px;flex:0 0 auto;width:14px;height:14px;accent-color:#6c5ce7}
      .nte-miss-send-send-disabled,.nte-miss-send-send-disabled:hover{opacity:.45!important;cursor:not-allowed!important}
      .light-theme .nte-miss-send-warning{background:rgba(15,23,42,.04);border-color:rgba(15,23,42,.12)}
      .light-theme .nte-miss-send-warning-side{background:rgba(255,255,255,.82);border-color:rgba(15,23,42,.08)}
      .light-theme .nte-miss-send-warning-delta.is-overpay{background:rgba(254,226,226,.95);border-color:rgba(239,68,68,.28);color:#b91c1c}
      .light-theme .nte-miss-send-warning-delta.is-gain{background:rgba(220,252,231,.95);border-color:rgba(34,197,94,.24);color:#15803d}
      .light-theme .nte-miss-send-warning-delta.is-even{background:rgba(241,245,249,.95);border-color:rgba(148,163,184,.24);color:#475569}
    `;
    document.head.appendChild(style);
  }

  function append_miss_send_warning_stat(side, label, value) {
    let row = document.createElement("div");
    row.className = "nte-miss-send-warning-row";
    let key = document.createElement("span");
    key.textContent = label;
    let val = document.createElement("strong");
    val.textContent = miss_send_format_amount(value);
    row.append(key, val);
    side.append(row);
  }

  function build_miss_send_warning_side(label, totals) {
    let side = document.createElement("div");
    side.className = "nte-miss-send-warning-side";
    let title = document.createElement("div");
    title.className = "nte-miss-send-warning-side-label";
    title.textContent = label;
    side.append(title);
    append_miss_send_warning_stat(side, "Value", totals?.value_total);
    append_miss_send_warning_stat(side, "RAP", totals?.rap_total);
    if (Number(totals?.robux_total) > 0)
      append_miss_send_warning_stat(side, "Robux", totals.robux_total);
    return side;
  }

  function build_miss_send_warning_delta(summary) {
    let delta = document.createElement("div");
    delta.className = "nte-miss-send-warning-delta";
    if (summary.unreadable) {
      delta.classList.add("is-even");
      delta.textContent =
        "Could not read trade totals. Review items before sending.";
      return delta;
    }
    if (summary.overpay) {
      delta.classList.add("is-overpay");
      let pct =
        Number.isFinite(summary.overpay_pct)
          ? ` (${format_trade_percent(summary.overpay_pct, true)}%)`
          : "";
      delta.textContent = `You're overpaying by ${miss_send_format_amount(summary.overpay_amount)}${pct}`;
    } else if (summary.value_diff < 0) {
      delta.classList.add("is-gain");
      delta.textContent = `You're gaining ${miss_send_format_amount(Math.abs(summary.value_diff))} value`;
    } else {
      delta.classList.add("is-even");
      delta.textContent = "Even value trade";
    }
    return delta;
  }

  function build_miss_send_warning_panel(summary) {
    let panel = document.createElement("div");
    panel.className = "nte-miss-send-warning";
    panel.dataset.signature = summary.signature;
    let grid = document.createElement("div");
    grid.className = "nte-miss-send-warning-grid";
    grid.append(
      build_miss_send_warning_side("You give", summary.give),
      build_miss_send_warning_side("You receive", summary.receive),
    );
    panel.append(grid, build_miss_send_warning_delta(summary));
    if (summary.needs_review_confirm) {
      let label = document.createElement("label");
      label.className = "nte-miss-send-warning-confirm";
      let checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "nte-miss-send-warning-check";
      let copy = document.createElement("span");
      copy.textContent = "I've reviewed this trade";
      label.append(checkbox, copy);
      panel.append(label);
    }
    return panel;
  }

  function sync_miss_send_warning_send_button(panel, modal) {
    let checkbox = panel.querySelector(".nte-miss-send-warning-check");
    let send_btn = get_miss_send_warning_send_button(modal);
    if (!send_btn) return;
    if (!checkbox) {
      unlock_miss_send_button(send_btn);
      return;
    }
    if (send_btn.dataset.nteMissSendLocked !== "1") lock_miss_send_button(send_btn, true);
    let sync = () => {
      let on = checkbox.checked === true;
      set_miss_send_blocked(send_btn, !on);
    };
    if (panel.dataset.nteBound !== "1") {
      panel.dataset.nteBound = "1";
      checkbox.addEventListener("change", sync);
    }
    sync();
  }

  // Sync copy of the option so the lock can happen before any await (null until loaded = on).
  let miss_send_option_cache = null;
  try {
    c.getOption(miss_send_warning_option_name)
      .then((v) => {
        miss_send_option_cache = !!v;
      })
      .catch(() => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[miss_send_warning_option_name])
        miss_send_option_cache = changes[miss_send_warning_option_name].newValue !== false;
    });
  } catch {}

  // Never touch `disabled`: React will not rewrite a prop it thinks is unchanged, so a
  // stale restore would leave Send dead. A capture-phase blocker stops activation instead.
  function block_miss_send_activation(event) {
    if (event.type === "keydown" && event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function set_miss_send_blocked(send_btn, blocked) {
    if (blocked) {
      add_class_if_missing(send_btn, "nte-miss-send-send-disabled");
      if (!send_btn.hasAttribute("aria-disabled")) {
        set_attr_if_changed(send_btn, "aria-disabled", "true");
        send_btn.dataset.nteMissSendAria = "1";
      }
      send_btn.addEventListener("click", block_miss_send_activation, true);
      send_btn.addEventListener("keydown", block_miss_send_activation, true);
      return;
    }
    remove_class_if_present(send_btn, "nte-miss-send-send-disabled");
    if (send_btn.dataset.nteMissSendAria === "1") {
      send_btn.removeAttribute("aria-disabled");
      delete send_btn.dataset.nteMissSendAria;
    }
    send_btn.removeEventListener("click", block_miss_send_activation, true);
    send_btn.removeEventListener("keydown", block_miss_send_activation, true);
  }

  function lock_miss_send_button(send_btn, force = false) {
    if (!send_btn || (!force && miss_send_option_cache === false)) return;
    send_btn.dataset.nteMissSendLocked = "1";
    set_miss_send_blocked(send_btn, true);
  }

  function unlock_miss_send_button(send_btn) {
    if (send_btn?.dataset.nteMissSendLocked !== "1") return;
    set_miss_send_blocked(send_btn, false);
    delete send_btn.dataset.nteMissSendLocked;
  }

  function remove_miss_send_warning() {
    for (let panel of document.querySelectorAll(".nte-miss-send-warning")) {
      let modal = panel.closest(
        ".foundation-web-dialog-content, .modal-dialog, .modal-content, .modal-body, [role='dialog'], .rbx-overlay, .rbx-modal, .modal-container",
      );
      let send_btn = get_miss_send_warning_send_button(modal);
      panel.remove();
      unlock_miss_send_button(send_btn);
    }
  }

  async function get_miss_send_trade_summary() {
    let self_offer = get_self_offer_element();
    let partner_offer = get_partner_offer_element();
    if (!self_offer || !partner_offer) return null;
    let use_post_tax = await get_post_tax_trade_values_enabled();
    let give = get_trade_offer_rendered_totals(self_offer, use_post_tax);
    let receive = get_trade_offer_rendered_totals(partner_offer, use_post_tax);
    if (!give || !receive) return null;
    if (
      !Number.isFinite(give.value_total) ||
      !Number.isFinite(receive.value_total)
    )
      return null;
    let value_diff = give.value_total - receive.value_total;
    let overpay = value_diff > 0;
    let overpay_amount = overpay ? value_diff : 0;
    let overpay_pct =
      overpay && give.value_total > 0
        ? get_trade_percent(value_diff, give.value_total)
        : !1;
    let needs_review_confirm =
      overpay &&
      Number.isFinite(overpay_pct) &&
      overpay_pct > miss_send_warning_review_min_pct;
    return {
      give,
      receive,
      value_diff,
      overpay,
      overpay_amount,
      overpay_pct,
      needs_review_confirm,
      signature: [
        give.value_total,
        give.rap_total,
        give.robux_total,
        receive.value_total,
        receive.rap_total,
        receive.robux_total,
        needs_review_confirm ? "review" : "open",
      ].join("|"),
    };
  }

  async function update_miss_send_warning() {
    if (!is_miss_send_warning_relevant_page()) {
      remove_miss_send_warning();
      return;
    }
    let modal = find_miss_send_warning_modal();
    if (!modal) {
      remove_miss_send_warning();
      return;
    }
    // Lock Send before the first await so it cannot be clicked while the async
    // checks run; the finally below always settles it.
    let locked_btn = get_miss_send_warning_send_button(modal);
    lock_miss_send_button(locked_btn);
    let request_token = 0;
    let settled = false;
    try {
      if (!(await c.getOption(miss_send_warning_option_name))) {
        remove_miss_send_warning();
        return;
      }
      request_token = ++miss_send_warning_request_token;
      let summary = await get_miss_send_trade_summary().catch(() => null);
      if (request_token !== miss_send_warning_request_token) {
        settled = true; // a newer run owns the button now
        return;
      }
      modal = find_miss_send_warning_modal();
      if (!modal) return;

      ensure_miss_send_warning_styles();
      let existing = modal.querySelector(".nte-miss-send-warning");
      if (!summary) {
        summary = {
          give: { value_total: NaN, rap_total: NaN, robux_total: 0 },
          receive: { value_total: NaN, rap_total: NaN, robux_total: 0 },
          value_diff: 0,
          overpay: false,
          overpay_amount: 0,
          overpay_pct: !1,
          needs_review_confirm: false,
          unreadable: true,
          signature: "unreadable",
        };
      }
      if (existing?.dataset.signature === summary.signature) {
        sync_miss_send_warning_send_button(existing, modal);
        settled = true;
        return;
      }
      let panel = build_miss_send_warning_panel(summary);
      if (existing) existing.replaceWith(panel);
      else {
        let anchor = find_miss_send_warning_insert_point(modal);
        if (anchor?.parentElement)
          anchor.parentElement.insertBefore(panel, anchor);
        else modal.append(panel);
      }
      sync_miss_send_warning_send_button(panel, modal);
      settled = true;
    } finally {
      if (!settled) {
        unlock_miss_send_button(locked_btn);
        unlock_miss_send_button(
          get_miss_send_warning_send_button(find_miss_send_warning_modal()),
        );
      }
    }
  }

  function schedule_miss_send_warning_update(delay = 50) {
    clearTimeout(miss_send_warning_refresh_timer);
    miss_send_warning_refresh_timer = setTimeout(() => {
      miss_send_warning_refresh_timer = 0;
      update_miss_send_warning().catch(() => {});
    }, delay);
  }

  function ensure_miss_send_warning_observer() {
    if (miss_send_warning_observer_started || !document.body) return;
    miss_send_warning_observer_started = true;
    ensure_trade_confirm_modal_observer();
    schedule_miss_send_warning_update(0);
  }

  ensure_miss_send_warning_observer();

  var nte_ownership_style_injected = false;
  function inject_ownership_styles() {
    if (nte_ownership_style_injected) return;
    nte_ownership_style_injected = true;
    let style = document.createElement("style");
    style.textContent = `
      .nte-ownership-banner{display:flex;position:relative;z-index:1;isolation:isolate;visibility:visible;opacity:1;align-items:center;gap:9px;margin:8px 0 10px;padding:9px 12px;border-radius:8px;background:linear-gradient(135deg,rgba(220,38,38,.16),rgba(220,38,38,.06));border:1px solid rgba(248,113,113,.35);box-shadow:inset 0 1px 0 rgba(255,255,255,.08);color:#fca5a5;font-size:12px;font-weight:700;line-height:1.35}
      .nte-ownership-banner-text{min-width:0}
      .nte-ownership-banner a{color:inherit;text-decoration:underline;text-underline-offset:2px}
      .nte-ownership-banner a:hover{opacity:.82}
      .nte-ownership-banner:before{content:"";width:9px;height:9px;border-radius:99px;background:#ef4444;box-shadow:0 0 0 4px rgba(239,68,68,.18),0 0 12px rgba(239,68,68,.55);flex:0 0 auto}
      .nte-ownership-banner.nte-ownership-unknown{background:linear-gradient(135deg,rgba(245,158,11,.14),rgba(245,158,11,.05));border-color:rgba(245,158,11,.32);color:#fbbf24}
      .nte-ownership-banner.nte-ownership-unknown:before{background:#f59e0b;box-shadow:0 0 0 4px rgba(245,158,11,.16),0 0 12px rgba(245,158,11,.42)}
      .light-theme .nte-ownership-banner{color:#b91c1c;background:linear-gradient(135deg,rgba(254,226,226,.98),rgba(255,255,255,.92));border-color:rgba(220,38,38,.28)}
      .light-theme .nte-ownership-banner.nte-ownership-unknown{color:#92400e;background:linear-gradient(135deg,rgba(254,243,199,.96),rgba(255,255,255,.92));border-color:rgba(245,158,11,.28)}
    `;
    document.head.appendChild(style);
  }

  var ownership_cache = {};
  var ownership_pending = {};
  var ownership_check_timer = 0;
  var ownership_check_due = 0;
  var ownership_last_trade_id = null;
  var ownership_run_token = 0;
  var ownership_selected_row_key = "";
  var ownership_fetch_backoff = {};
  var ownership_cache_max_entries = 40;

  function prune_ts_cache(cache, max_entries) {
    let keys = Object.keys(cache || {});
    if (keys.length <= max_entries) return;
    keys
      .sort((a, b) => (cache[a]?.ts || 0) - (cache[b]?.ts || 0))
      .slice(0, keys.length - max_entries)
      .forEach((key) => {
        delete cache[key];
      });
  }

  function set_ownership_cache_entry(user_id, entry) {
    ownership_cache[String(user_id)] = entry;
    prune_ts_cache(ownership_cache, ownership_cache_max_entries);
  }

  function is_ownership_check_allowed() {
    if (!/\/trades\b/i.test(location.pathname)) return false;
    let tab = (
      new URLSearchParams(location.search).get("tab") || ""
    ).toLowerCase();
    if (!tab)
      tab = String(
        document.querySelector(".trades-header .rbx-selection-label")
          ?.textContent || "",
      ).toLowerCase();
    return !(tab.includes("completed") || tab.includes("inactive"));
  }

  function is_ownership_fetch_backed_off(user_id) {
    return (ownership_fetch_backoff[String(user_id)] || 0) > Date.now();
  }

  function backoff_ownership_fetch(user_id) {
    ownership_fetch_backoff[String(user_id)] = Date.now() + 60000;
  }

  function reset_ownership_check_state() {
    ownership_selected_row_key = "";
    ownership_last_trade_id = null;
    ownership_retry_key = "";
    ownership_run_token += 1;
  }

  function reset_ownership_check_state_for_row(row) {
    let row_key = get_ownership_row_key(row);
    if (row_key && row_key === ownership_selected_row_key) return false;
    ownership_selected_row_key = row_key;
    ownership_last_trade_id = null;
    ownership_retry_key = "";
    ownership_run_token += 1;
    clear_ownership_ui();
    return true;
  }

  function create_owned_item_state() {
    return {
      instance_ids: new Set(),
      target_counts: new Map(),
      name_counts: new Map(),
      is_complete: false,
    };
  }

  function normalize_ownership_name(name) {
    return String(name || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  function add_ownership_count(map, key) {
    if (key) map.set(key, (map.get(key) || 0) + 1);
  }

  function get_owned_item_instances(item) {
    return [
      item,
      ...(Array.isArray(item?.instances) ? item.instances : []),
      ...(Array.isArray(item?.collectibleItemInstances)
        ? item.collectibleItemInstances
        : []),
      ...(Array.isArray(item?.userAssetInstances)
        ? item.userAssetInstances
        : []),
      ...(Array.isArray(item?.assetInstances) ? item.assetInstances : []),
    ].filter(Boolean);
  }

  function get_owned_item_instance_id(item, inst = item) {
    return (
      inst?.collectibleItemInstanceId ||
      inst?.collectibleItemInstance?.collectibleItemInstanceId ||
      inst?.collectibleItemInstance?.id ||
      inst?.instanceId ||
      item?.collectibleItemInstanceId ||
      item?.collectibleItemInstance?.collectibleItemInstanceId ||
      item?.collectibleItemInstance?.id ||
      item?.instanceId ||
      ""
    );
  }

  function get_owned_item_target_id(item, inst = item) {
    let target = inst?.itemTarget || item?.itemTarget || {};
    return (
      target?.targetId ||
      target?.id ||
      inst?.assetId ||
      item?.assetId ||
      inst?.targetId ||
      item?.targetId ||
      inst?.asset?.id ||
      item?.asset?.id ||
      inst?.asset?.assetId ||
      item?.asset?.assetId ||
      inst?.item?.id ||
      item?.item?.id ||
      inst?.collectibleItem?.assetId ||
      item?.collectibleItem?.assetId ||
      ""
    );
  }

  function get_owned_item_name(item, inst = item) {
    return normalize_ownership_name(
      inst?.itemName ||
        item?.itemName ||
        inst?.name ||
        item?.name ||
        inst?.asset?.name ||
        item?.asset?.name ||
        inst?.item?.name ||
        item?.item?.name ||
        inst?.collectibleItem?.name ||
        item?.collectibleItem?.name,
    );
  }

  function add_owned_item_state(state, item, inst = item) {
    let instance_id = get_owned_item_instance_id(item, inst);
    if (instance_id) state.instance_ids.add(String(instance_id).toLowerCase());

    let target_id = get_owned_item_target_id(item, inst);
    if (target_id) add_ownership_count(state.target_counts, String(target_id));

    let name = get_owned_item_name(item, inst);
    if (name) add_ownership_count(state.name_counts, name);
  }

  function merge_owned_item_state(base, extra) {
    let had_base = !!base,
      merged = base || create_owned_item_state();
    if (!extra) {
      merged.is_complete = false;
      return merged;
    }
    for (let value of extra.instance_ids || []) merged.instance_ids.add(value);
    for (let [key, value] of extra.target_counts || [])
      merged.target_counts.set(
        key,
        (merged.target_counts.get(key) || 0) + value,
      );
    for (let [key, value] of extra.name_counts || [])
      merged.name_counts.set(key, (merged.name_counts.get(key) || 0) + value);
    merged.is_complete = had_base
      ? !!merged.is_complete && !!extra.is_complete
      : !!extra.is_complete;
    return merged;
  }

  function has_owned_item_state(state) {
    return !!(
      state &&
      (state.instance_ids.size ||
        state.target_counts.size ||
        state.name_counts.size)
    );
  }

  // Fallback scan is capped; the tradable scan is the primary source.
  const inventory_owned_fallback_max_pages = 15;
  async function fetch_inventory_owned_items(user_id, wanted_offers = null) {
    if (is_ownership_fetch_backed_off(user_id)) return null;
    let owned = create_owned_item_state();
    let cursor = "";
    for (let page = 0; page < inventory_owned_fallback_max_pages; page++) {
      let url = `https://inventory.roblox.com/v1/users/${user_id}/assets/collectibles?limit=100&sortOrder=Asc`;
      if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
      let resp;
      try {
        resp = await fetch(url, {
          credentials: "include",
          signal: AbortSignal.timeout(20000),
        });
      } catch {
        return null;
      }
      if (resp.status === 429) backoff_ownership_fetch(user_id);
      if (!resp.ok) return null;
      let json = await resp.json().catch(() => null);
      if (!json) return null;
      if (json.data)
        for (let item of json.data) {
          for (let inst of get_owned_item_instances(item))
            add_owned_item_state(owned, item, inst);
        }
      if (wanted_ownership_met(owned, wanted_offers)) return owned;
      cursor = json.nextPageCursor;
      if (!cursor) {
        owned.is_complete = true;
        break;
      }
    }
    return owned;
  }

  async function fetch_tradable_owned_items(user_id, wanted_offers = null) {
    if (is_ownership_fetch_backed_off(user_id)) return null;
    let owned = create_owned_item_state();
    let cursor = "";
    for (let page = 0; page < 40; page++) {
      let params = new URLSearchParams({
        sortBy: "CreationTime",
        cursor,
        limit: "100",
        sortOrder: "Desc",
      });
      let resp;
      try {
        resp = await fetch(
          `https://trades.roblox.com/v2/users/${user_id}/tradableitems?${params.toString()}`,
          { credentials: "include", signal: AbortSignal.timeout(20000) },
        );
      } catch {
        return null;
      }
      if (resp.status === 429) backoff_ownership_fetch(user_id);
      if (!resp.ok) return null;
      let json = await resp.json().catch(() => null);
      if (!json) return null;
      let page_items = Array.isArray(json?.items)
        ? json.items
        : Array.isArray(json?.data)
          ? json.data
          : [];
      for (let item of page_items) {
        for (let inst of get_owned_item_instances(item)) {
          add_owned_item_state(owned, item, inst);
        }
      }
      if (wanted_ownership_met(owned, wanted_offers)) return owned;
      cursor = json.nextPageCursor || "";
      if (!cursor) {
        owned.is_complete = true;
        break;
      }
    }
    // Hitting the page cap leaves is_complete false: absence proves nothing.
    return owned;
  }

  async function fetch_asset_owned_items(user_id, wanted_offers = null) {
    let owned = create_owned_item_state();
    let wanted = Array.isArray(wanted_offers)
      ? wanted_offers.filter((offer) => offer?.target_id)
      : [];
    if (!wanted.length) {
      owned.is_complete = true;
      return owned;
    }
    let target_counts = new Map();
    for (let offer of wanted)
      target_counts.set(
        offer.target_id,
        (target_counts.get(offer.target_id) || 0) + 1,
      );
    let failed = false;
    for (let offer of wanted) {
      if ((target_counts.get(offer.target_id) || 0) > 1) {
        failed = true;
        continue;
      }
      // Respect the per-user 429 back-off here too (set by any ownership call).
      if (is_ownership_fetch_backed_off(user_id)) {
        failed = true;
        break;
      }
      let is_owned = null;
      try {
        let resp = await fetch(
          `https://inventory.roblox.com/v1/users/${user_id}/items/Asset/${offer.target_id}/is-owned`,
          { credentials: "include", signal: AbortSignal.timeout(20000) },
        );
        if (resp.status === 429) backoff_ownership_fetch(user_id);
        if (!resp.ok) {
          failed = true;
          continue;
        }
        let value = await resp.json().catch(() => null);
        is_owned =
          typeof value === "boolean"
            ? value
            : !!(value?.isOwned ?? value?.owned);
      } catch {
        failed = true;
      }
      if (is_owned) {
        add_ownership_count(owned.target_counts, offer.target_id);
        add_ownership_count(owned.name_counts, offer.name);
      }
    }
    owned.is_complete = !failed;
    return owned;
  }

  function ownership_wanted_key(wanted_offers) {
    if (!Array.isArray(wanted_offers) || !wanted_offers.length) return "all";
    return wanted_offers
      .map(
        (offer) =>
          `${offer.instance_id || ""}:${offer.target_id || ""}:${offer.name || ""}`,
      )
      .join("|");
  }

  async function prewarm_user_ownership(user_id) {
    if (!is_ownership_check_allowed()) return null;
    let id = String(user_id || "").trim();
    if (!/^\d+$/.test(id)) return null;
    if (is_ownership_fetch_backed_off(id)) return null;
    let cache = ownership_cache[id];
    if (cache && cache.ts > Date.now() - 600000 && cache.complete)
      return cache.ids;
    let pending_key = `${id}:prewarm`;
    if (ownership_pending[pending_key]) return ownership_pending[pending_key];
    ownership_pending[pending_key] = (async () => {
      let owned = create_owned_item_state();
      let params = new URLSearchParams({
        sortBy: "CreationTime",
        cursor: "",
        limit: "100",
        sortOrder: "Desc",
      });
      let resp = await fetch(
        `https://trades.roblox.com/v2/users/${id}/tradableitems?${params.toString()}`,
        { credentials: "include", signal: AbortSignal.timeout(20000) },
      ).catch(() => null);
      if (resp?.status === 429) backoff_ownership_fetch(id);
      if (!resp?.ok) return null;
      let json = await resp.json().catch(() => null);
      if (!json) return null;
      let page_items = Array.isArray(json?.items)
        ? json.items
        : Array.isArray(json?.data)
          ? json.data
          : [];
      for (let item of page_items) {
        for (let inst of get_owned_item_instances(item))
          add_owned_item_state(owned, item, inst);
      }
      owned.is_complete = !json?.nextPageCursor;
      if (!has_owned_item_state(owned)) {
        set_ownership_cache_entry(id, {
          ids: owned,
          ts: Date.now(),
          complete: owned.is_complete,
        });
        return owned;
      }
      let merged = cache?.ids || create_owned_item_state();
      for (let value of owned.instance_ids) merged.instance_ids.add(value);
      for (let [key, value] of owned.target_counts)
        merged.target_counts.set(
          key,
          Math.max(merged.target_counts.get(key) || 0, value),
        );
      for (let [key, value] of owned.name_counts)
        merged.name_counts.set(
          key,
          Math.max(merged.name_counts.get(key) || 0, value),
        );
      merged.is_complete = !!owned.is_complete || !!cache?.complete;
      set_ownership_cache_entry(id, {
        ids: merged,
        ts: Date.now(),
        complete: merged.is_complete,
      });
      return merged;
    })().finally(() => {
      delete ownership_pending[pending_key];
    });
    return ownership_pending[pending_key];
  }

  async function fetch_user_collectible_ids(user_id, wanted_offers = null) {
    if (!is_ownership_check_allowed()) return null;
    let prewarm_key = `${user_id}:prewarm`;
    if (ownership_pending[prewarm_key])
      await ownership_pending[prewarm_key].catch(() => null);
    let cache = ownership_cache[user_id];
    if (cache && cache.ts > Date.now() - 600000) {
      if (cache.complete || wanted_ownership_met(cache.ids, wanted_offers))
        return cache.ids;
    }
    let pending_key = `${user_id}:${ownership_wanted_key(wanted_offers)}`;
    if (ownership_pending[pending_key]) return ownership_pending[pending_key];
    ownership_pending[pending_key] = (async () => {
      let owned = await fetch_tradable_owned_items(user_id, wanted_offers);
      if (!owned?.is_complete && !wanted_ownership_met(owned, wanted_offers))
        owned = merge_owned_item_state(
          owned,
          await fetch_inventory_owned_items(user_id, wanted_offers),
        );
      if (!wanted_ownership_met(owned, wanted_offers))
        owned = merge_owned_item_state(
          owned,
          await fetch_asset_owned_items(user_id, wanted_offers),
        );
      if (owned)
        set_ownership_cache_entry(user_id, {
          ids: owned,
          ts: Date.now(),
          complete: !!owned.is_complete,
        });
      return owned;
    })().finally(() => {
      delete ownership_pending[pending_key];
    });
    return ownership_pending[pending_key];
  }

  function get_selected_trade_id_sync(row) {
    return (
      row?.getAttribute("nruTradeId") ||
      row?.getAttribute("nrutradeid") ||
      row?.getAttribute("data-nte-trade-id") ||
      ""
    );
  }

  function get_selected_trade_partner_id(row) {
    let href =
      row?.querySelector('a[href*="/users/"]')?.getAttribute("href") ||
      [...document.getElementsByClassName("trades-header-nowrap")]
        .at(-1)
        ?.querySelector(".paired-name")
        ?.getAttribute("href") ||
      "";
    let match = href.match(/\/users\/(\d+)\//);
    return match ? match[1] : "";
  }

  function get_ownership_row_key(row) {
    let trade_id = get_selected_trade_id_sync(row);
    if (trade_id) return `trade:${trade_id}`;
    let partner_id = get_selected_trade_partner_id(row);
    let text =
      row?.textContent?.replace(/\s+/g, " ").trim().slice(0, 160) || "";
    return partner_id || text ? `row:${partner_id}:${text}` : "";
  }

  function prewarm_ownership_for_row(row) {
    if (!is_ownership_check_allowed()) return;
    let partner_id = get_selected_trade_partner_id(row);
    let self_id = get_authenticated_user_id();
    if (partner_id) prewarm_user_ownership(partner_id).catch(() => {});
    if (self_id && self_id !== partner_id)
      prewarm_user_ownership(self_id).catch(() => {});
  }

  function get_selected_trade_partner_name(row) {
    let paired = [...document.getElementsByClassName("trades-header-nowrap")]
      .at(-1)
      ?.querySelector(".paired-name");
    let username = paired?.children?.[2]?.textContent?.trim() || "";
    if (username) return username.replace(/^@+/, "");
    let name_el =
      row?.querySelector(".text-lead") ||
      row?.querySelector("[ng-bind*='nameForDisplay']");
    return name_el?.textContent?.trim() || "Unknown";
  }

  function get_trade_offer_elements() {
    let detail = Array.from(
      document.querySelectorAll(".trade-list-detail-offer"),
    );
    if (detail.length >= 2) return detail;
    let request = Array.from(
      document.querySelectorAll(".trade-request-window-offer"),
    );
    if (request.length >= 2) return request;
    return detail.length ? detail : request;
  }

  function get_trade_offer_header_text(offer_el) {
    return String(
      offer_el?.querySelector(".trade-list-detail-offer-header")?.textContent ||
        offer_el?.querySelector("h2")?.textContent ||
        "",
    );
  }

  function get_partner_offer_element() {
    let offers = get_trade_offer_elements();
    if (!offers.length) return null;
    return (
      offers.find((offer) =>
        /your request|would have received|would receive|will receive|received/i.test(
          get_trade_offer_header_text(offer),
        ),
      ) ||
      offers[1] ||
      null
    );
  }

  function get_self_offer_element() {
    let offers = get_trade_offer_elements();
    if (!offers.length) return null;
    let partner_offer = get_partner_offer_element();
    return (
      offers.find((offer) =>
        /your offer|would have given|would give|will give|gave|sent|offered/i.test(
          get_trade_offer_header_text(offer),
        ),
      ) ||
      offers.find((offer) => offer !== partner_offer) ||
      offers[0] ||
      null
    );
  }

  function get_history_offer_element(item_side = "partner") {
    return item_side === "self"
      ? get_self_offer_element()
      : get_partner_offer_element();
  }

  function get_authenticated_user_id() {
    let meta = document.querySelector('meta[name="user-data"]');
    return String(parseInt(meta?.getAttribute("data-userid") || 0, 10) || "");
  }

  function get_offer_collectible_cards(offer_el) {
    if (!(offer_el instanceof Element)) return [];
    // Prefer Roblox/native attrs when present; otherwise use bridge-stamped
    // JS props / filled item nodes (we no longer write data-* onto React cards).
    let with_attr = Array.from(
      offer_el.querySelectorAll(
        ".item-card-container[data-collectibleiteminstanceid], .trade-request-item[data-collectibleiteminstanceid]",
      ),
    );
    if (with_attr.length) return with_attr;
    return Array.from(
      offer_el.querySelectorAll(
        ".trade-request-item:not(.blank-item):not(.draggable-border), .item-card-container",
      ),
    ).filter(
      (card) =>
        !!card.__nte_react_item?.collectibleItemInstanceId ||
        !!card.querySelector(
          'a[href*="/catalog/"], a[href*="/bundles/"], .item-name, .item-card-name',
        ),
    );
  }

  function get_offer_card_ownership_data(card) {
    let name_el =
      card.querySelector(".item-card-name span") ||
      card.querySelector(".item-card-name-link") ||
      card.querySelector(".item-card-name") ||
      card.querySelector(".item-name a") ||
      card.querySelector(".item-name");
    return {
      instance_id: (
        card.getAttribute("data-collectibleiteminstanceid") ||
        card.__nte_react_item?.collectibleItemInstanceId ||
        ""
      ).toLowerCase(),
      target_id: String(
        c.getItemIdFromElement(card) ||
          card
            .querySelector("thumbnail-2d")
            ?.getAttribute("thumbnail-target-id") ||
          card
            .querySelector(".thumbnail-2d-container")
            ?.getAttribute("thumbnail-target-id") ||
          "",
      ),
      name: normalize_ownership_name(name_el?.textContent),
      display_name: name_el?.textContent?.trim() || "Unknown item",
    };
  }

  function consume_ownership_count(map, key) {
    let count = key ? map.get(key) || 0 : 0;
    if (count <= 0) return false;
    if (count === 1) map.delete(key);
    else map.set(key, count - 1);
    return true;
  }

  function consume_owned_item(owned, offer) {
    if (offer.instance_id && owned.instance_ids.has(offer.instance_id)) {
      owned.instance_ids.delete(offer.instance_id);
      consume_ownership_count(owned.target_counts, offer.target_id);
      consume_ownership_count(owned.name_counts, offer.name);
      return true;
    }
    if (consume_ownership_count(owned.target_counts, offer.target_id))
      return true;
    return consume_ownership_count(owned.name_counts, offer.name);
  }

  function wanted_ownership_met(owned, wanted_offers) {
    if (
      !Array.isArray(wanted_offers) ||
      !wanted_offers.length ||
      !has_owned_item_state(owned)
    )
      return false;
    let remaining_owned = {
      instance_ids: new Set(owned.instance_ids),
      target_counts: new Map(owned.target_counts),
      name_counts: new Map(owned.name_counts),
    };
    return wanted_offers.every((offer) =>
      consume_owned_item(remaining_owned, offer),
    );
  }

  function clear_ownership_ui() {
    document
      .querySelectorAll(".nte-unowned-badge, .nte-ownership-banner")
      .forEach((el) => el.remove());
    document
      .querySelectorAll(".nte-unowned-card")
      .forEach((el) => el.classList.remove("nte-unowned-card"));
  }

  function show_ownership_banner(offer_el, unowned_items, banner_prefix) {
    offer_el
      .querySelectorAll(".nte-ownership-banner")
      .forEach((el) => el.remove());
    let banner = document.createElement("div");
    banner.className = "nte-ownership-banner";
    let text = document.createElement("span");
    text.className = "nte-ownership-banner-text";
    text.append(
      document.createTextNode(`${banner_prefix || "They no longer own:"} `),
    );
    unowned_items.forEach((item, i) => {
      if (i) text.append(document.createTextNode(", "));
      let name = item.display_name || "Unknown item";
      let href = ownership_link_url(item.instance_id);
      if (href) {
        let a = document.createElement("a");
        a.href = href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = name;
        text.append(a);
      } else {
        text.append(document.createTextNode(name));
      }
    });
    banner.append(text);
    let header = offer_el.querySelector(".trade-list-detail-offer-header");
    if (header) header.insertAdjacentElement("afterend", banner);
    else offer_el.insertAdjacentElement("afterbegin", banner);
  }

  function compute_unowned_items(wanted_offers, owned) {
    if (!has_owned_item_state(owned)) return null;
    let unowned_items = [];
    let remaining_owned = {
      instance_ids: new Set(owned.instance_ids),
      target_counts: new Map(owned.target_counts),
      name_counts: new Map(owned.name_counts),
    };
    for (let offer_data of wanted_offers) {
      if (!consume_owned_item(remaining_owned, offer_data)) {
        unowned_items.push(offer_data);
      }
    }
    if (unowned_items.length > 0 && !owned.is_complete) return null;
    return unowned_items;
  }

  // ownership check: idle -> fetching -> shown | failed (retry at 15/30/60 s, 3 per key; N passes wait for the due time) -> gave up until the row or cards change
  let ownership_retry_key = "",
    ownership_retry_count = 0,
    ownership_retry_due = 0;
  async function run_ownership_check() {
    if (!is_ownership_check_allowed()) return;
    inject_ownership_styles();

    let row = document.querySelector(".trade-row.selected");
    let trade_id = get_selected_trade_id_sync(row);
    let partner_id = get_selected_trade_partner_id(row);
    let self_id = get_authenticated_user_id();
    let partner_offer = get_partner_offer_element();
    let self_offer = get_self_offer_element();
    let partner_cards = get_offer_collectible_cards(partner_offer);
    let self_cards = get_offer_collectible_cards(self_offer);
    let partner_wanted = partner_cards.map((card) =>
      get_offer_card_ownership_data(card),
    );
    let self_wanted = self_cards.map((card) =>
      get_offer_card_ownership_data(card),
    );
    let has_partner_check = !!(
      partner_id &&
      partner_offer &&
      partner_wanted.length
    );
    let has_self_check = !!(self_id && self_offer && self_wanted.length);
    if (!has_partner_check && !has_self_check) return;

    let card_signature = [
      partner_wanted
        .map((offer) => offer.instance_id || offer.target_id || offer.name)
        .join(","),
      self_wanted
        .map((offer) => offer.instance_id || offer.target_id || offer.name)
        .join(","),
    ].join("|");
    let check_key = `${trade_id || "detail"}:${partner_id}:${self_id}:${card_signature}`;
    // N passes schedule a 120 ms check; don't let them spend the back-off.
    if (check_key === ownership_retry_key && Date.now() < ownership_retry_due)
      return schedule_ownership_check(ownership_retry_due - Date.now());
    if (check_key === ownership_last_trade_id) return;
    ownership_last_trade_id = check_key;
    // Drop the previous trade's banner while this one is being fetched.
    clear_ownership_ui();
    let run_token = ++ownership_run_token;

    let partner_owned_promise = has_partner_check
      ? fetch_user_collectible_ids(partner_id, partner_wanted)
      : Promise.resolve(null);
    let self_owned_promise = has_self_check
      ? fetch_user_collectible_ids(self_id, self_wanted)
      : Promise.resolve(null);
    let [partner_owned, self_owned] = await Promise.all([
      partner_owned_promise,
      self_owned_promise,
    ]);
    if (
      run_token !== ownership_run_token ||
      ownership_last_trade_id !== check_key
    )
      return;
    // Failed fetches come back as empty incomplete state (not null); retry a
    // few times with back-off, then stop until the row or cards change.
    let is_usable = (state) => has_owned_item_state(state) || !!state?.is_complete;
    if (!is_usable(partner_owned) && !is_usable(self_owned)) {
      if (ownership_retry_key !== check_key) {
        ownership_retry_key = check_key;
        ownership_retry_count = 0;
      }
      if (ownership_retry_count < 3) {
        ownership_last_trade_id = null;
        let delay = 15000 * 2 ** ownership_retry_count++;
        ownership_retry_due = Date.now() + delay;
        schedule_ownership_check(delay);
      }
      return;
    }

    clear_ownership_ui();

    if (has_partner_check && partner_owned) {
      let partner_unowned = compute_unowned_items(
        partner_wanted,
        partner_owned,
      );
      if (partner_unowned?.length)
        show_ownership_banner(
          partner_offer,
          partner_unowned,
          "They no longer own:",
        );
    }

    if (has_self_check && self_owned) {
      let self_unowned = compute_unowned_items(
        self_wanted,
        self_owned,
      );
      if (self_unowned?.length)
        show_ownership_banner(self_offer, self_unowned, "You no longer own:");
    }
  }

  function schedule_ownership_check(delay = 120) {
    if (!is_ownership_check_allowed()) return;
    let due = Date.now() + Math.max(0, Number(delay) || 0);
    if (ownership_check_timer && due >= ownership_check_due) return;
    clearTimeout(ownership_check_timer);
    ownership_check_due = due;
    ownership_check_timer = setTimeout(
      () => {
        ownership_check_timer = 0;
        ownership_check_due = 0;
        run_ownership_check().catch(() => {});
      },
      Math.max(0, due - Date.now()),
    );
  }

  var nte_history_style_injected = false;
  var nte_history_last_key = "";
  var nte_send_analyze_last_key = "";
  var nte_history_request_token = 0;
  var nte_analyze_trade_feature = null;
  var nte_history_owner_asset_cache = {};
  var nte_history_owner_asset_cache_max = 30;

  function inject_trade_history_styles() {
    if (nte_history_style_injected) return;
    nte_history_style_injected = true;
    let style = document.createElement("style");
    style.textContent = `
      .nte-history-fallback-row{display:flex;flex-direction:row;align-items:center;flex-wrap:wrap;gap:10px;margin-top:14px;margin-bottom:6px;min-height:36px}
      .trade-request-window-offers>button.foundation-web-button,
      .trade-request-window-offers>button.btn-full-width,
      .trade-request-window-offers>.nte-trade-request-analyze-row{width:100%!important;max-width:none!important;flex:1 1 100%!important;align-self:stretch!important;box-sizing:border-box!important}
      .nte-trade-request-analyze-row{display:flex;flex-direction:column;gap:0;margin:8px 0 0!important;padding:0!important;width:100%}
      .trade-request-window-offers .nte-trade-request-analyze-row .nte-analyze-trade-btn{display:flex!important;align-items:center!important;justify-content:center!important;width:100%!important;max-width:none!important;box-sizing:border-box!important;position:relative!important;box-shadow:none!important;background:rgba(255,255,255,.06)!important;color:inherit!important;border:1px solid rgba(255,255,255,.16)!important}
      .light-theme .trade-request-window-offers .nte-trade-request-analyze-row .nte-analyze-trade-btn{background:rgba(27,37,58,.04)!important;border-color:rgba(27,37,58,.14)!important;color:inherit!important}
      .trade-request-window-offers .nte-trade-request-analyze-row .nte-analyze-trade-btn:hover{background:rgba(255,255,255,.1)!important}
      .light-theme .trade-request-window-offers .nte-trade-request-analyze-row .nte-analyze-trade-btn:hover{background:rgba(27,37,58,.07)!important}
      .nte-trade-request-analyze-row .nte-analyze-trade-btn{width:100%;min-height:0;margin:0!important}
      .nte-history-btn:not(.foundation-web-button),.nte-analyze-trade-btn:not(.foundation-web-button){position:static;display:inline-flex;align-items:center;justify-content:center;gap:8px}
      .nte-history-btn:not(.foundation-web-button) .nte-history-btn-inner,.nte-analyze-trade-btn:not(.foundation-web-button) .nte-history-btn-inner{display:inline-flex;align-items:center;justify-content:center;gap:8px}
      .nte-history-btn.nte-history-btn--loading,.nte-analyze-trade-btn.nte-analyze-trade-btn--loading{pointer-events:none}
      .nte-history-btn.nte-history-btn--active{box-shadow:0 0 0 1px rgba(96,165,250,.38) inset}
      .nte-analyze-trade-btn.nte-analyze-trade-btn--active{box-shadow:0 0 0 1px rgba(45,212,191,.42) inset}
      .nte-history-btn-spinner{width:14px;height:14px;border:2px solid currentColor;border-right-color:transparent;border-radius:999px;animation:nteHistorySpin .72s linear infinite;flex:0 0 auto}
      @keyframes nteHistorySpin{to{transform:rotate(360deg)}}
      .nte-history-panel{position:relative;margin-top:12px;border-radius:14px;padding:16px;background:#131722;border:1px solid rgba(148,163,184,.16);box-shadow:0 18px 40px rgba(2,6,23,.35);color:#e6ebf5;overflow:hidden;font-variant-numeric:tabular-nums}
      .light-theme .nte-history-panel{background:#fff;border-color:rgba(15,23,42,.1);box-shadow:0 14px 32px rgba(15,23,42,.08);color:#16202e}
      .nte-history-panel.nte-history-panel--error{background:linear-gradient(160deg,rgba(69,10,10,.92),rgba(31,17,17,.96));border-color:rgba(248,113,113,.28);color:#fecaca}
      .light-theme .nte-history-panel.nte-history-panel--error{background:linear-gradient(180deg,rgba(254,242,242,.98),rgba(255,255,255,.98));border-color:rgba(239,68,68,.22);color:#991b1b}
      .nte-history-head{display:flex;flex-direction:column;align-items:stretch;gap:12px;margin-bottom:12px;padding-right:40px}
      .nte-history-head-actions{display:flex;min-width:0}
      .nte-history-title{font-size:15px;font-weight:800;letter-spacing:-.01em;line-height:1.3}
      .nte-history-sub{margin-top:3px;font-size:12px;line-height:1.45;opacity:.7}
      .nte-history-switches{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
      .nte-history-switch-group{display:flex}
      .nte-history-switch-label{align-self:center;margin-right:6px;font-size:12px;font-weight:600;opacity:.7}
      .nte-history-mode-switch{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:10px;background:rgba(148,163,184,.1);border:1px solid rgba(148,163,184,.12)}
      .light-theme .nte-history-mode-switch{background:rgba(15,23,42,.05);border-color:rgba(15,23,42,.06)}
      .nte-history-mode-btn{display:inline-flex;align-items:center;justify-content:center;min-height:28px;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;font-weight:700;line-height:1;padding:0 12px;border-radius:8px;cursor:pointer;opacity:.62;white-space:nowrap;transition:background-color .15s ease,opacity .15s ease,box-shadow .15s ease}
      .nte-history-mode-btn:hover{opacity:1}
      .nte-history-mode-btn.is-active{opacity:1;background:#2a3142;box-shadow:0 1px 2px rgba(0,0,0,.3)}
      .light-theme .nte-history-mode-btn.is-active{background:#fff;color:inherit;box-shadow:0 1px 2px rgba(15,23,42,.12)}
      .nte-history-close{position:absolute;top:12px;right:12px;display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border-radius:8px;border:0;background:transparent;color:inherit;opacity:.6;cursor:pointer;transition:background-color .15s ease,opacity .15s ease;z-index:1}
      .nte-history-close:hover{opacity:1;background:rgba(148,163,184,.14)}
      .nte-history-grid,.nte-history-loading-grid{display:grid;gap:0;border-radius:12px;border:1px solid rgba(148,163,184,.14);overflow:hidden}
      .nte-history-foot{margin-top:14px;display:flex;align-items:center;justify-content:center}
      .nte-history-more-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:8px 14px;border-radius:999px;border:1px solid rgba(148,163,184,.2);background:rgba(148,163,184,.1);color:inherit;font:inherit;font-size:12px;font-weight:800;cursor:pointer;transition:background-color .18s ease,border-color .18s ease,opacity .18s ease}
      .nte-history-more-btn:hover{background:rgba(148,163,184,.16);border-color:rgba(148,163,184,.28)}
      .nte-history-more-btn[disabled]{opacity:.62;cursor:wait}
      .nte-history-item{padding:12px;background:transparent;border:0}
      .nte-history-item+.nte-history-item{border-top:1px solid rgba(148,163,184,.12)}
      .nte-history-item.is-open{background:rgba(148,163,184,.05)}
      .light-theme .nte-history-item+.nte-history-item{border-top-color:rgba(15,23,42,.08)}
      .light-theme .nte-history-item.is-open{background:rgba(15,23,42,.025)}
      .nte-history-item-top{display:flex;align-items:center;gap:12px}
      .nte-history-thumb{width:40px;height:40px;border-radius:10px;object-fit:cover;flex:0 0 auto;background:rgba(148,163,184,.12);outline:1px solid rgba(255,255,255,.1);outline-offset:-1px}
      .light-theme .nte-history-thumb{background:rgba(226,232,240,.9);outline-color:rgba(0,0,0,.1)}
      .nte-history-thumb--empty{display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;color:rgba(148,163,184,.85)}
      .nte-history-item-copy{min-width:0;flex:1}
      .nte-history-item-name-row{display:flex;align-items:center;gap:6px;min-width:0}
      .nte-history-item-name{font-size:13px;font-weight:800;line-height:1.3;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .nte-history-proof-btn{display:inline-flex;align-items:center;justify-content:center;min-height:28px;padding:0 10px;border-radius:8px;border:1px solid rgba(148,163,184,.2);background:transparent;color:inherit;font:inherit;font-size:11px;font-weight:700;line-height:1;cursor:pointer;transition:background-color .15s ease,border-color .15s ease;flex:0 0 auto;white-space:nowrap}
      .light-theme .nte-history-proof-btn{border-color:rgba(15,23,42,.14)}
      .nte-history-proof-btn:hover{background:rgba(148,163,184,.12)}
      .nte-history-proof-btn.is-open{background:rgba(96,165,250,.14);border-color:rgba(96,165,250,.35);color:#bfdbfe}
      .light-theme .nte-history-proof-btn.is-open{color:#1d4ed8}
      .nte-history-proof-btn[disabled]{opacity:.72;cursor:wait}
      .nte-history-item-meta{margin-top:3px;display:flex;flex-wrap:wrap;align-items:center;gap:4px 7px;font-size:12px;line-height:1.35;opacity:.75}
      .nte-history-count{font-weight:700}
      .nte-history-item:not(.is-empty) .nte-history-count{color:#93c5fd;opacity:1}
      .light-theme .nte-history-item:not(.is-empty) .nte-history-count{color:#1d4ed8}
      .nte-history-dot{width:3px;height:3px;border-radius:50%;background:currentColor;opacity:.6}
      .nte-history-item-ext{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:20px;height:20px;border-radius:6px;color:inherit;opacity:.5;transition:opacity .15s ease,background-color .15s ease}
      .nte-history-item-ext:hover{opacity:1;background:rgba(148,163,184,.14)}
      .nte-history-item-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}
      .nte-history-pill{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:999px;font-size:11px;font-weight:700;background:rgba(148,163,184,.14);border:1px solid rgba(148,163,184,.18);color:inherit}
      .nte-history-pill.is-good{background:rgba(34,197,94,.16);border-color:rgba(34,197,94,.26);color:#86efac}
      .light-theme .nte-history-pill.is-good{color:#166534}
      .nte-history-pill.is-note{background:rgba(96,165,250,.14);border-color:rgba(96,165,250,.24);color:#bfdbfe}
      .light-theme .nte-history-pill.is-note{color:#1d4ed8}
      .nte-history-pill.is-up{background:var(--nte-history-profit-up-bg, rgba(34,197,94,.16));border-color:var(--nte-history-profit-up-border, rgba(34,197,94,.26));color:var(--nte-history-profit-up-color, #86efac)}
      .light-theme .nte-history-pill.is-up{color:var(--nte-history-profit-up-light, #166534)}
      .nte-history-pill.is-down{background:var(--nte-history-profit-down-bg, rgba(248,113,113,.16));border-color:var(--nte-history-profit-down-border, rgba(248,113,113,.28));color:var(--nte-history-profit-down-color, #fecaca)}
      .light-theme .nte-history-pill.is-down{color:var(--nte-history-profit-down-light, #b91c1c)}
      .nte-history-pill.is-muted{opacity:.82}
      .nte-history-item-held{margin-top:5px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;line-height:1.4;opacity:.8}
      .nte-history-item-held:before{content:"";width:6px;height:6px;border-radius:999px;background:#60a5fa;flex:0 0 auto}
      .light-theme .nte-history-item-held{color:#475569}
      .nte-history-item-held-copy{font-weight:700}
      .nte-history-item-held-age{display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;background:rgba(96,165,250,.14);border:1px solid rgba(96,165,250,.22);color:#bfdbfe;font-size:10px;font-weight:800;line-height:1}
      .light-theme .nte-history-item-held-age{color:#1d4ed8}
      .nte-history-link{color:inherit;text-decoration:underline;text-decoration-style:dotted}
      .nte-history-item-toggle{display:inline-flex;align-items:center;gap:4px;min-height:28px;padding:0 8px 0 10px;border-radius:8px;border:0;background:rgba(148,163,184,.12);color:inherit;font:inherit;font-size:11px;font-weight:700;line-height:1;cursor:pointer;white-space:nowrap;transition:background-color .15s ease}
      .nte-history-item-toggle:hover{background:rgba(148,163,184,.2)}
      .nte-history-item-toggle-chevron{display:inline-flex;transition:transform .18s ease}
      .nte-history-item.is-open .nte-history-item-toggle-chevron{transform:rotate(90deg)}
      .nte-history-item-body[hidden]{display:none!important}
      .nte-history-proof-slot[hidden]{display:none!important}
      .nte-history-proofs{margin-top:10px;padding:12px;border-radius:12px;background:rgba(148,163,184,.05);border:1px solid rgba(148,163,184,.12)}
      .light-theme .nte-history-proofs{background:rgba(15,23,42,.025);border-color:rgba(15,23,42,.08)}
      .nte-history-proofs-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}
      .nte-history-proofs-title{font-size:13px;font-weight:800}
      .nte-history-proofs-for{font-weight:600;opacity:.6}
      .nte-history-proofs-sub{margin-top:2px;font-size:12px;line-height:1.45;opacity:.68}
      .nte-history-proofs-grid{margin-top:10px;display:grid;gap:8px}
      .nte-history-proof-skel{display:grid;gap:8px;padding:14px 12px}
      .nte-history-proof-skel .nte-history-skel{display:block}
      ${window.__nte_history_proof_styles()}
      .nte-history-list{margin-top:10px;display:flex;flex-direction:column;border-radius:12px;background:rgba(2,6,23,.22);box-shadow:inset 0 0 0 1px rgba(148,163,184,.1);overflow:hidden}
      .light-theme .nte-history-list{background:rgba(15,23,42,.025);box-shadow:inset 0 0 0 1px rgba(15,23,42,.07)}
      .nte-history-entry{padding:10px 12px;transition:background-color .15s ease}
      .nte-history-entry+.nte-history-entry{border-top:1px solid rgba(148,163,184,.1)}
      .light-theme .nte-history-entry+.nte-history-entry{border-top-color:rgba(15,23,42,.07)}
      .nte-history-entry.is-open{background:rgba(148,163,184,.05)}
      .light-theme .nte-history-entry.is-open{background:rgba(15,23,42,.03)}
      .nte-history-entry-top{display:flex;align-items:center;justify-content:space-between;gap:12px}
      .nte-history-entry-main{min-width:0;flex:1}
      .nte-history-entry-flow{font-size:13px;font-weight:700;line-height:1.35;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .nte-history-user-chip{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;max-width:100%;vertical-align:top}
      .nte-history-user-name{min-width:0}
      .nte-history-user-badge{display:inline-flex;align-items:center;padding:2px 6px;border-radius:999px;font-size:10px;font-weight:800;line-height:1;background:rgba(96,165,250,.18);border:1px solid rgba(96,165,250,.28);color:#bfdbfe}
      .light-theme .nte-history-user-badge{color:#1d4ed8}
      .nte-history-entry-side{flex:0 0 auto;display:flex;align-items:center;gap:10px}
      .nte-history-entry-time{flex:0 0 auto;font-size:12px;line-height:1.3;opacity:.62;white-space:nowrap;cursor:default}
      .nte-history-entry-meta{margin-top:4px;display:flex;flex-wrap:wrap;align-items:center;gap:4px 7px;font-size:12px;line-height:1.35;opacity:.75}
      .nte-history-entry-toggle{display:inline-flex;align-items:center;gap:4px;min-height:28px;padding:0 8px 0 10px;border-radius:8px;border:0;background:rgba(148,163,184,.12);color:inherit;font:inherit;font-size:11px;font-weight:700;line-height:1;cursor:pointer;white-space:nowrap;transition:background-color .15s ease}
      .nte-history-entry-toggle:hover{background:rgba(148,163,184,.2)}
      .light-theme .nte-history-entry-toggle{background:rgba(15,23,42,.06)}
      .light-theme .nte-history-entry-toggle:hover{background:rgba(15,23,42,.1)}
      .nte-history-entry-toggle:active,.nte-history-item-toggle:active,.nte-history-proof-btn:active{transform:scale(.96)}
      .nte-history-entry-toggle-chevron{display:inline-flex;transition:transform .18s ease}
      .nte-history-entry.is-open .nte-history-entry-toggle-chevron{transform:rotate(90deg)}
      .nte-history-arrow{opacity:.45;padding:0 5px;font-weight:600}
      .nte-history-entry-expand{margin-top:10px}
      .nte-history-trade-card{display:grid;grid-template-columns:minmax(0,1fr) 22px minmax(0,1fr);gap:6px;align-items:start}
      .nte-history-trade-sep{display:flex;align-items:center;justify-content:center;align-self:stretch;opacity:.45}
      .nte-history-trade-side{min-width:0;padding:8px;border-radius:10px;background:rgba(148,163,184,.06)}
      .nte-history-trade-side{container-type:inline-size}@container (max-width:250px){.nte-history-trade-side-count{display:none}}
      .light-theme .nte-history-trade-side{background:rgba(15,23,42,.035)}
      .nte-history-trade-side-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:2px 4px 8px}
      .nte-history-trade-side-label{display:flex;align-items:baseline;gap:5px;min-width:0;font-size:12px;font-weight:700;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .nte-history-trade-side-label>*{flex:0 0 auto}.nte-history-trade-side-label>:first-child{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
      .nte-history-trade-side-verb{opacity:.6;font-weight:600}
      .nte-history-trade-side-total{flex:0 0 auto;font-size:13px;font-weight:800;line-height:1.35}
      .nte-history-trade-side-count{flex:0 0 auto;font-size:11px;font-weight:600;opacity:.55}
      .nte-history-trade-grid{display:flex;flex-direction:column;gap:2px}
      .nte-history-trade-slot{display:flex;align-items:center;gap:8px;min-width:0;padding:5px 6px 5px 4px;border-radius:7px}
      .nte-history-trade-slot.is-focus{background:rgba(96,165,250,.13);box-shadow:inset 0 0 0 1px rgba(96,165,250,.3)}
      .light-theme .nte-history-trade-slot.is-focus{background:rgba(59,130,246,.08);box-shadow:inset 0 0 0 1px rgba(59,130,246,.28)}
      .nte-history-trade-slot-thumb{width:28px;height:28px;border-radius:6px;object-fit:cover;flex:0 0 auto;background:rgba(15,23,42,.5);outline:1px solid rgba(255,255,255,.1);outline-offset:-1px}
      .light-theme .nte-history-trade-slot-thumb{background:rgba(226,232,240,.9);outline-color:rgba(0,0,0,.1)}
      .nte-history-trade-slot-thumb--empty{display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:800;color:rgba(148,163,184,.8)}
      .nte-history-trade-slot-copy{min-width:0;flex:1}
      .nte-history-trade-slot-name{font-size:12px;font-weight:600;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .nte-history-trade-slot-meta{flex:0 0 auto;font-size:12px;font-weight:700;line-height:1.35;opacity:.8}
      .nte-history-trade-more{padding:4px 4px 0;font-size:11px;font-weight:600;line-height:1.4;opacity:.6}
      .nte-history-empty{margin-top:10px;padding:10px 12px;border-radius:10px;background:rgba(148,163,184,.07);font-size:12px;line-height:1.5;opacity:.8}
      .light-theme .nte-history-empty{background:rgba(15,23,42,.035)}
      .nte-history-loading-card{padding:12px}
      .nte-history-loading-card+.nte-history-loading-card{border-top:1px solid rgba(148,163,184,.12)}
      .nte-history-skel{border-radius:999px;background:linear-gradient(90deg,rgba(148,163,184,.14),rgba(148,163,184,.3),rgba(148,163,184,.14));background-size:220% 100%;animation:nteHistoryPulse 1.15s linear infinite}
      .nte-history-skel-thumb{width:40px;height:40px;border-radius:10px}
      .nte-history-skel-line{height:10px}
      .nte-history-skel-line.is-wide{width:68%}
      .nte-history-skel-line.is-mid{width:44%;margin-top:8px}
      @media (max-width:700px){
        .nte-history-head{flex-direction:column;align-items:stretch}
        .nte-history-head-actions{align-items:stretch;min-width:0}
        .nte-history-switches{width:100%}
        .nte-history-trade-card{grid-template-columns:minmax(0,1fr)}
        .nte-history-trade-sep{transform:rotate(90deg);height:18px}
        .nte-history-item-top{flex-wrap:wrap}
        .nte-history-item-actions{width:100%;justify-content:flex-end}
      }
      @keyframes nteHistoryPulse{to{background-position:-220% 0}}
    `;
    document.head.appendChild(style);
  }

  function nte_history_esc(text) {
    let div = document.createElement("div");
    div.textContent = text == null ? "" : String(text);
    return div.innerHTML;
  }

  function nte_history_attr_esc(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function nte_history_multiline_html(text) {
    return nte_history_esc(text).replace(/\n/g, "<br>");
  }

  function nte_history_is_current_partner(user_id, current_partner_id) {
    return !!(
      current_partner_id &&
      user_id &&
      String(current_partner_id) === String(user_id)
    );
  }

  function nte_history_profile_html(
    user_id,
    user_name,
    current_partner_id = "",
  ) {
    let id = String(user_id || "").trim();
    let name = String(user_name || "").trim();
    let label = nte_history_esc(
      name || (/^\d+$/.test(id) ? `User ${id}` : id) || "Unknown",
    );
    let name_html = /^\d+$/.test(id)
      ? `<a class="nte-history-link" href="https://www.rolimons.com/player/${id}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label;
    let badge_html = nte_history_is_current_partner(id, current_partner_id)
      ? ' <span class="nte-history-user-badge">Current trader</span>'
      : "";
    return `<span class="nte-history-user-chip"><span class="nte-history-user-name">${name_html}</span>${badge_html}</span>`;
  }

  function nte_history_format_number(value) {
    let numeric = Math.max(0, Number(value) || 0);
    return numeric.toLocaleString();
  }

  function normalize_trade_history_item_side(value) {
    return value === "self" ? "self" : "partner";
  }

  function get_trade_history_side_copy(item_side = "partner") {
    return normalize_trade_history_item_side(item_side) === "self"
      ? {
          button_label: "Your items",
          scope_label: "your side",
          panel_label: "your items",
        }
      : {
          button_label: "Their items",
          scope_label: "their side",
          panel_label: "their items",
        };
  }

  function render_trade_history_mode_switch(mode) {
    return `
      <div class="nte-history-switch-group">
        <div class="nte-history-mode-switch" role="tablist" aria-label="History scope">
          <button type="button" class="nte-history-mode-btn${mode === "uaid" ? " is-active" : ""}" data-mode="uaid">This copy</button>
          <button type="button" class="nte-history-mode-btn${mode === "asset" ? " is-active" : ""}" data-mode="asset">All copies</button>
        </div>
      </div>
    `;
  }

  function render_trade_history_side_switch(item_side = "partner") {
    item_side = normalize_trade_history_item_side(item_side);
    let partner_copy = get_trade_history_side_copy("partner");
    let self_copy = get_trade_history_side_copy("self");
    return `
      <div class="nte-history-switch-group">
        <div class="nte-history-mode-switch" role="tablist" aria-label="Trade side">
          <button type="button" class="nte-history-mode-btn${item_side === "partner" ? " is-active" : ""}" data-item-side="partner">${nte_history_esc(partner_copy.button_label)}</button>
          <button type="button" class="nte-history-mode-btn${item_side === "self" ? " is-active" : ""}" data-item-side="self">${nte_history_esc(self_copy.button_label)}</button>
        </div>
      </div>
    `;
  }

  function render_trade_history_values_switch(value_source) {
    if (!value_source) return "";
    return `
      <div class="nte-history-switch-group">
        <span class="nte-history-switch-label">Values</span>
        <div class="nte-history-mode-switch" role="group" aria-label="Value source">
          <button type="button" class="nte-history-mode-btn${value_source === "rolimons" ? " is-active" : ""}" data-value-source="rolimons" aria-pressed="${value_source === "rolimons"}" title="Today's Rolimons values">Rolimons</button>
          <button type="button" class="nte-history-mode-btn${value_source === "routility" ? " is-active" : ""}" data-value-source="routility" aria-pressed="${value_source === "routility"}" title="RoUtility's values at the time of each trade">RoUtility</button>
        </div>
      </div>
    `;
  }

  function render_trade_history_controls(mode, item_side, value_source = "") {
    return `<div class="nte-history-switches">${render_trade_history_side_switch(item_side)}${render_trade_history_mode_switch(mode)}${render_trade_history_values_switch(value_source)}</div>`;
  }

  function render_trade_history_close_button() {
    return '<button type="button" class="nte-history-close" aria-label="Close history" title="Close"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>';
  }

  function render_trade_history_head_actions(mode, item_side, value_source = "") {
    return `
      <div class="nte-history-head-actions">
        ${render_trade_history_controls(mode, item_side, value_source)}
      </div>
    `;
  }

  function get_trade_history_more_state(items) {
    let max_loaded = 0;
    let has_more = false;
    for (let item of Array.isArray(items) ? items : []) {
      let loaded = Array.isArray(item?.history) ? item.history.length : 0;
      let total = Math.max(0, Number(item?.tradeCount || 0));
      if (loaded > max_loaded) max_loaded = loaded;
      if (total > loaded) has_more = true;
    }
    return { hasMore: has_more, loadedCount: max_loaded };
  }

  function render_trade_history_more_button(items, mode, use_item_toggle) {
    let state = get_trade_history_more_state(items);
    if (!state.hasMore) return "";
    let next_count = Math.min(20, Math.max(6, state.loadedCount + 6));
    if (!(next_count > state.loadedCount)) return "";
    let hide_until_item_open = use_item_toggle ? " hidden" : "";
    return `
      <div class="nte-history-foot"${hide_until_item_open}>
        <button type="button" class="nte-history-more-btn" data-next-limit="${next_count}">Show more trades</button>
      </div>
    `;
  }

  function nte_history_sync_more_foot_visibility(panel) {
    let foot = panel.querySelector(".nte-history-foot");
    if (!foot) return;
    if (panel.dataset.nteHistoryMultiItem !== "1") {
      foot.hidden = false;
      return;
    }
    foot.hidden = !panel.querySelector(".nte-history-item.is-open");
  }

  function get_trade_history_market_snapshot(entry) {
    let trade = entry?.trade || null;
    let side = String(entry?.side || "");
    if (!trade || (side !== "offer" && side !== "request")) return null;
    let focus_total =
      side === "offer"
        ? Number(trade?.offerTotal || 0)
        : Number(trade?.requestTotal || 0);
    let other_total =
      side === "offer"
        ? Number(trade?.requestTotal || 0)
        : Number(trade?.offerTotal || 0);
    return {
      focusTotal: focus_total,
      otherTotal: other_total,
      delta: other_total - focus_total,
    };
  }

  function render_trade_history_entry_pills(entry, mode) {
    let pills = [];
    if (mode === "asset") {
      let market = get_trade_history_market_snapshot(entry);
      if (market) {
        if (market.delta > 0)
          pills.push(
            `<span class="nte-history-pill is-up">${trade_profit_colorblind_mode ? "Gain" : "OP"} +${nte_history_format_number(market.delta)}</span>`,
          );
        else if (market.delta < 0)
          pills.push(
            `<span class="nte-history-pill is-down">${trade_profit_colorblind_mode ? "Loss" : "LB"} -${nte_history_format_number(Math.abs(market.delta))}</span>`,
          );
        else pills.push('<span class="nte-history-pill is-note">Even</span>');
      }
      let copy_count = Math.max(0, Number(entry?.copyCount || 0));
      if (copy_count > 1)
        pills.push(
          `<span class="nte-history-pill is-note">${copy_count} copies</span>`,
        );
    }
    return pills.join("");
  }

  function is_trade_history_focus_item(item, focus_item, mode) {
    if (!focus_item) return false;
    if (mode === "asset") {
      return !!(
        focus_item.assetId &&
        item?.assetId &&
        String(focus_item.assetId) === String(item.assetId)
      );
    }
    return !!(
      focus_item.uaid &&
      item?.uaid &&
      String(focus_item.uaid) === String(item.uaid)
    );
  }

  function render_trade_history_trade_slot(item, focus_item, mode) {
    let thumb_html = item?.thumb
      ? `<img class="nte-history-trade-slot-thumb" src="${nte_history_esc(item.thumb)}" alt="">`
      : `<div class="nte-history-trade-slot-thumb nte-history-trade-slot-thumb--empty">?</div>`;
    let stat_text =
      Number(item?.value || 0) > 0
        ? nte_history_format_number(item.value)
        : Number(item?.rap || 0) > 0
          ? `RAP ${nte_history_format_number(item.rap)}`
          : "";
    let is_focus = is_trade_history_focus_item(item, focus_item, mode);
    return `
      <div class="nte-history-trade-slot${is_focus ? " is-focus" : ""}">
        ${thumb_html}
        <div class="nte-history-trade-slot-copy">
          <div class="nte-history-trade-slot-name" title="${nte_history_attr_esc(item?.name || "")}">${nte_history_esc(item?.name || `Asset ${item?.assetId || ""}`)}</div>
        </div>
        ${stat_text ? `<div class="nte-history-trade-slot-meta">${stat_text}</div>` : ""}
      </div>
    `;
  }

  function render_trade_history_trade_side(
    user_id,
    user_name,
    items,
    total,
    focus_item,
    current_partner_id,
    mode,
  ) {
    let list = Array.isArray(items) ? items : [];
    let visible = list.slice(0, 4);
    let slots_html = visible
      .map((item) => render_trade_history_trade_slot(item, focus_item, mode))
      .join("");
    let more_html =
      list.length > 4
        ? `<div class="nte-history-trade-more">+${list.length - 4} more item${list.length - 4 === 1 ? "" : "s"}</div>`
        : "";
    let user_html = nte_history_profile_html(
      user_id,
      user_name,
      current_partner_id,
    );
    return `
      <div class="nte-history-trade-side">
        <div class="nte-history-trade-side-head">
          <div class="nte-history-trade-side-label">${user_html}<span class="nte-history-trade-side-verb">gave</span><span class="nte-history-trade-side-count">${list.length} item${list.length === 1 ? "" : "s"}</span></div>
          <div class="nte-history-trade-side-total">${nte_history_format_number(total)}</div>
        </div>
        <div class="nte-history-trade-grid">${slots_html}</div>
        ${more_html}
      </div>
    `;
  }

  function render_trade_history_trade_card(
    trade,
    entry,
    focus_item,
    current_partner_id,
    mode,
  ) {
    let offer = Array.isArray(trade?.offer) ? trade.offer : [];
    let request = Array.isArray(trade?.request) ? trade.request : [];
    let offerer_id = String(entry?.offererId || entry?.offerer_id || "").trim();
    let requester_id = String(
      entry?.requesterId || entry?.requester_id || "",
    ).trim();
    let offerer_name =
      String(
        entry?.offererName ||
          entry?.offerer_name ||
          entry?.ownerBeforeName ||
          entry?.owner_before_name ||
          "",
      ).trim() ||
      (/^\d+$/.test(offerer_id) ? `User ${offerer_id}` : offerer_id) ||
      "Unknown";
    let requester_name =
      String(
        entry?.requesterName ||
          entry?.requester_name ||
          entry?.ownerAfterName ||
          entry?.owner_after_name ||
          "",
      ).trim() ||
      (/^\d+$/.test(requester_id) ? `User ${requester_id}` : requester_id) ||
      "Unknown";
    // The side that gave the tracked item goes first, matching the row's "A → B" and "gave → got".
    let focus_in_request = request.some((x) => is_trade_history_focus_item(x, focus_item, mode));
    let offer_html = render_trade_history_trade_side(offerer_id, offerer_name, offer, Number(trade?.offerTotal || 0), focus_item, current_partner_id, mode);
    let request_html = render_trade_history_trade_side(requester_id, requester_name, request, Number(trade?.requestTotal || 0), focus_item, current_partner_id, mode);
    return `
      <div class="nte-history-entry-expand" hidden>
        <div class="nte-history-trade-card">
          ${focus_in_request ? request_html : offer_html}
          <div class="nte-history-trade-sep" aria-label="for"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 7h11l-3-3M17 17H6l3 3"/></svg></div>
          ${focus_in_request ? offer_html : request_html}
        </div>
      </div>
    `;
  }

  function attach_trade_history_controls(
    panel,
    btn,
    row,
    offer_items,
    mode,
    item_side,
  ) {
    for (let mode_btn of panel.querySelectorAll(
      ".nte-history-mode-btn[data-mode]",
    )) {
      mode_btn.onclick = () => {
        let next_mode = String(mode_btn.getAttribute("data-mode") || "");
        if (!next_mode || next_mode === mode) return;
        run_trade_history(btn, {
          mode: next_mode,
          item_side,
          close_if_same: false,
          row,
          offer_items,
        });
      };
    }

    for (let side_btn of panel.querySelectorAll(
      ".nte-history-mode-btn[data-item-side]",
    )) {
      side_btn.onclick = () => {
        let next_side = normalize_trade_history_item_side(
          side_btn.getAttribute("data-item-side") || "",
        );
        if (!next_side || next_side === item_side) return;
        run_trade_history(btn, {
          mode,
          item_side: next_side,
          close_if_same: false,
          row,
          offer_items:
            btn.__nte_history_cache?.offer_items_by_side?.[next_side] || null,
        });
      };
    }

    for (let value_btn of panel.querySelectorAll(
      ".nte-history-mode-btn[data-value-source]",
    )) {
      value_btn.onclick = () => {
        if (value_btn.classList.contains("is-active")) return;
        chrome.storage.local.set(
          { trade_history_value_source: value_btn.getAttribute("data-value-source") },
          () => {
            // Loaded rows carry the old values; ask again (the background keeps the server answer).
            if (btn.__nte_history_cache) btn.__nte_history_cache.data_by_key = {};
            run_trade_history(btn, { mode, item_side, close_if_same: false, row, offer_items });
          },
        );
      };
    }
  }

  function attach_trade_history_more_button(
    panel,
    btn,
    row,
    offer_items,
    mode,
    item_side,
    limit,
  ) {
    let more_btn = panel.querySelector(".nte-history-more-btn");
    if (!more_btn) return;
    more_btn.onclick = () => {
      let next_limit = Math.max(
        Number(limit) || 6,
        Number(more_btn.getAttribute("data-next-limit")) || 0,
      );
      if (!(next_limit > (Number(limit) || 0))) return;
      more_btn.disabled = true;
      more_btn.textContent = "Loading more";
      run_trade_history(btn, {
        mode,
        item_side,
        limit: next_limit,
        close_if_same: false,
        row,
        offer_items,
      });
    };
  }

  function attach_trade_history_item_toggles(panel) {
    function sync_more_foot() {
      nte_history_sync_more_foot_visibility(panel);
    }
    function set_item_open_state(item, should_open) {
      let body = item?.querySelector(".nte-history-item-body");
      if (!item || !body) return;
      item.classList.toggle("is-open", should_open);
      body.hidden = !should_open;
      let toggle_btn = item.querySelector(".nte-history-item-toggle");
      if (toggle_btn) {
        toggle_btn.setAttribute(
          "aria-expanded",
          should_open ? "true" : "false",
        );
        let label = toggle_btn.querySelector(".nte-history-item-toggle-label");
        if (label)
          label.textContent = should_open ? "Hide" : "History";
      }
      sync_more_foot();
    }
    for (let btn of panel.querySelectorAll(".nte-history-item-toggle")) {
      btn.onclick = () => {
        let item = btn.closest(".nte-history-item");
        if (!item) return;
        set_item_open_state(item, !item.classList.contains("is-open"));
      };
    }
    panel.__nte_set_history_item_open_state = set_item_open_state;
    sync_more_foot();
  }

  function render_trade_history_proof_loading() {
    return `
      <div class="nte-history-proofs" aria-busy="true">
        <div class="nte-history-proofs-title">Proofs</div>
        <div class="nte-history-proofs-sub">Searching proof posts for this item.</div>
        <div class="nte-history-proofs-grid"><div class="nte-history-proof-card nte-history-proof-skel"><span class="nte-history-skel nte-history-skel-line is-wide"></span><span class="nte-history-skel nte-history-skel-line is-mid"></span></div></div>
      </div>
    `;
  }

  function render_trade_history_proof_image_loading() {
    return `
      <div class="nte-history-proof-attachments" aria-busy="true"><span class="nte-history-proof-thumb nte-history-skel"></span><span class="nte-history-proof-thumb nte-history-skel"></span><span class="nte-history-proof-thumb nte-history-skel"></span></div>
    `;
  }

  function render_trade_history_proof_image_error(message) {
    return `<div class="nte-history-proof-empty-copy">${nte_history_esc(message || "Could not load proof images right now.")}</div>`;
  }

  function get_trade_history_proof_image_button_label(state, count) {
    let image_count = Math.max(0, Number(count || 0));
    if (state === "loading") return "Loading…";
    if (state === "open") return image_count === 1 ? "Hide image" : "Hide images";
    return image_count <= 1 ? "Show image" : `Show ${image_count} images`;
  }

  function close_trade_history_proof_lightbox() {
    let el = document.getElementById("nte-history-proof-lightbox");
    if (!el) return;
    el.hidden = true;
    let img = el.querySelector(".nte-history-proof-lightbox-img");
    if (img) img.removeAttribute("src");
  }

  function ensure_trade_history_proof_lightbox() {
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
    el
      .querySelector(".nte-history-proof-lightbox-backdrop")
      ?.addEventListener("click", close_trade_history_proof_lightbox);
    el
      .querySelector(".nte-history-proof-lightbox-close")
      ?.addEventListener("click", close_trade_history_proof_lightbox);
    if (!document.documentElement.__nte_proof_lightbox_esc) {
      document.documentElement.__nte_proof_lightbox_esc = true;
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape") close_trade_history_proof_lightbox();
      });
    }
    return el;
  }

  function open_trade_history_proof_lightbox(data_url) {
    let raw = String(data_url || "").trim();
    if (!raw) return false;
    let el = ensure_trade_history_proof_lightbox();
    let img = el.querySelector(".nte-history-proof-lightbox-img");
    if (!img) return false;
    img.src = raw;
    el.hidden = false;
    return true;
  }

  function attach_trade_history_proof_open_handlers(scope) {
    if (!scope) return;
    for (let link of scope.querySelectorAll(".nte-history-proof-thumb-link")) {
      if (link.__nte_proof_open_bound) continue;
      link.__nte_proof_open_bound = true;
      link.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        let img = link.querySelector("img.nte-history-proof-thumb");
        let data_url = String(img?.currentSrc || img?.src || "").trim();
        open_trade_history_proof_lightbox(data_url);
      });
    }
  }

  function render_trade_history_proof_images(images) {
    let entries = Array.isArray(images) ? images : [];
    if (!entries.length) {
      return '<div class="nte-history-proof-empty-copy">No image attachments on this proof.</div>';
    }
    let thumbs_html = entries
      .map((entry, index) => {
        let data_url = String(entry?.dataUrl || "").trim();
        if (!data_url) {
          return `<div class="nte-history-proof-image-fail">${nte_history_esc(entry?.error || `Could not load image ${index + 1}.`)}</div>`;
        }
        // Never put data: URLs in href — Chrome tabs often fail until refresh.
        // Thumb uses data URL; click opens an in-page lightbox.
        return `
          <a class="nte-history-proof-thumb-link" href="#" role="button" aria-label="View proof image ${index + 1}">
            <img class="nte-history-proof-thumb" src="${nte_history_attr_esc(data_url)}" alt="Proof image ${index + 1}" loading="lazy" decoding="async">
          </a>
        `;
      })
      .join("");
    return `<div class="nte-history-proof-attachments">${thumbs_html}</div>`;
  }

  function render_trade_history_proof_attachments(entry, index) {
    let attachments = Array.isArray(entry?.attachments)
      ? entry.attachments
      : [];
    let attachment_count = Math.max(
      Number(entry?.attachmentCount || 0),
      attachments.length,
    );
    if (!attachments.length) {
      return '<div class="nte-history-proof-empty-copy">No image attachments on this proof.</div>';
    }
    let more_html =
      attachment_count > attachments.length
        ? `<span class="nte-history-proof-image-note">+${attachment_count - attachments.length} more not shown</span>`
        : "";
    return `
      <div class="nte-history-proof-actions">
        <button type="button" class="nte-history-proof-images-btn" data-proof-index="${index}" data-attachment-count="${attachments.length}" aria-expanded="false">
          <span class="nte-history-proof-images-btn-label">${nte_history_esc(get_trade_history_proof_image_button_label("idle", attachments.length))}</span>
        </button>
        ${more_html}
      </div>
      <div class="nte-history-proof-image-shell" hidden></div>
    `;
  }

  function render_trade_history_proofs(response, request) {
    let results = Array.isArray(response?.results) ? response.results : [];
    let visible = results.slice(0, 6);
    let item_name =
      String(response?.itemName || "").trim() ||
      String(request?.itemName || "").trim() ||
      (request?.assetId ? `Asset ${request.assetId}` : "this item");
    let count = Math.max(Number(response?.count || 0), results.length);
    let sub_text = count
      ? `${count} proof post${count === 1 ? "" : "s"} matched by ${response?.searchMode === "asset" ? "asset id" : "item name"}${visible.length < count ? `, latest ${visible.length} shown` : ""}.`
      : "Nobody has posted a proof for this item yet.";
    let cards_html = visible
      .map((entry, index) => {
        let attachment_count = Math.max(
          Number(entry?.attachmentCount || 0),
          Array.isArray(entry?.attachments) ? entry.attachments.length : 0,
        );
        let meta_parts = [];
        let proof_age = nte_history_format_age(entry?.timestamp);
        if (proof_age) meta_parts.push(proof_age);
        if (attachment_count)
          meta_parts.push(`${attachment_count} image${attachment_count === 1 ? "" : "s"}`);
        let meta_title =
          Number(entry?.timestamp) > 0
            ? nte_history_format_date(entry.timestamp)
            : "";
        return `
          <article class="nte-history-proof-card">
            <div class="nte-history-proof-card-head">
              <div class="nte-history-proof-card-title">Proof ${index + 1}</div>
              <div class="nte-history-proof-card-meta"${meta_title ? ` title="${nte_history_attr_esc(meta_title)}"` : ""}>${nte_history_esc(meta_parts.join(" · "))}</div>
            </div>
            <div class="nte-history-proof-card-text">${nte_history_multiline_html(entry?.content || "No proof text.")}</div>
            ${render_trade_history_proof_attachments(entry, index)}
          </article>
        `;
      })
      .join("");
    return `
      <div class="nte-history-proofs">
        <div class="nte-history-proofs-head">
          <div>
            <div class="nte-history-proofs-title">Proofs<span class="nte-history-proofs-for"> for ${nte_history_esc(item_name)}</span></div>
            <div class="nte-history-proofs-sub">${nte_history_esc(sub_text)}</div>
          </div>
        </div>
        ${visible.length ? `<div class="nte-history-proofs-grid">${cards_html}</div>` : ""}
      </div>
    `;
  }

  function render_trade_history_proof_error(message) {
    return `
      <div class="nte-history-proofs">
        <div class="nte-history-empty">${nte_history_esc(message || "Could not load proofs right now.")}</div>
      </div>
    `;
  }

  function set_trade_history_proof_button_state(btn, state) {
    if (!btn) return;
    let label = btn.querySelector(".nte-history-proof-btn-label");
    btn.classList.toggle("is-open", state === "open");
    btn.disabled = state === "loading";
    btn.setAttribute("aria-expanded", state === "open" ? "true" : "false");
    btn.setAttribute("aria-busy", state === "loading" ? "true" : "false");
    if (label)
      label.textContent =
        state === "loading"
          ? "Loading…"
          : state === "open"
            ? "Hide proofs"
            : "Proofs";
  }

  function set_trade_history_proof_images_button_state(btn, state) {
    if (!btn) return;
    let label = btn.querySelector(".nte-history-proof-images-btn-label");
    let count = Math.max(
      0,
      Number(btn.getAttribute("data-attachment-count") || 0),
    );
    btn.classList.toggle("is-open", state === "open");
    btn.disabled = state === "loading";
    btn.setAttribute("aria-expanded", state === "open" ? "true" : "false");
    btn.setAttribute("aria-busy", state === "loading" ? "true" : "false");
    if (label)
      label.textContent = get_trade_history_proof_image_button_label(
        state,
        count,
      );
  }

  function attach_trade_history_proof_image_buttons(scope) {
    if (!scope) return;
    for (let btn of scope.querySelectorAll(".nte-history-proof-images-btn")) {
      set_trade_history_proof_images_button_state(btn, "idle");
      btn.onclick = async () => {
        let item = btn.closest(".nte-history-item");
        let card = btn.closest(".nte-history-proof-card");
        let shell = card?.querySelector(".nte-history-proof-image-shell");
        if (!item || !card || !shell) return;

        if (!shell.hidden) {
          shell.hidden = true;
          set_trade_history_proof_images_button_state(btn, "idle");
          return;
        }

        let proof_index = Number(btn.getAttribute("data-proof-index") || -1);
        let proofs = Array.isArray(item.__nte_history_proofs_response?.results)
          ? item.__nte_history_proofs_response.results
          : [];
        let entry = proof_index >= 0 ? proofs[proof_index] : null;
        let attachments = Array.isArray(entry?.attachments)
          ? entry.attachments
          : [];
        if (!attachments.length) {
          shell.innerHTML = render_trade_history_proof_image_error(
            "No image attachments on this proof.",
          );
          shell.hidden = false;
          set_trade_history_proof_images_button_state(btn, "open");
          return;
        }

        if (card.__nte_history_proof_images_loaded) {
          if (!String(shell.innerHTML || "").trim()) {
            shell.innerHTML = card.__nte_history_proof_images_loaded;
          }
          attach_trade_history_proof_open_handlers(shell);
          shell.hidden = false;
          set_trade_history_proof_images_button_state(btn, "open");
          return;
        }

        set_trade_history_proof_images_button_state(btn, "loading");
        shell.innerHTML = render_trade_history_proof_image_loading();
        shell.hidden = false;

        let response = await new Promise((resolve) => {
          nte_send_message(
            { type: "getItemProofImages", attachments },
            (value) => resolve(value),
          );
        });

        if (response?.success) {
          card.__nte_history_proof_images_loaded =
            render_trade_history_proof_images(response.images);
          shell.innerHTML = card.__nte_history_proof_images_loaded;
          attach_trade_history_proof_open_handlers(shell);
          set_trade_history_proof_images_button_state(btn, "open");
          return;
        }

        card.__nte_history_proof_images_loaded = "";
        shell.innerHTML = render_trade_history_proof_image_error(
          response?.error || "Could not load proof images right now.",
        );
        set_trade_history_proof_images_button_state(btn, "open");
      };
    }
  }

  function attach_trade_history_proof_buttons(panel) {
    for (let btn of panel.querySelectorAll(".nte-history-proof-btn")) {
      btn.onclick = async () => {
        let item = btn.closest(".nte-history-item");
        let body = item?.querySelector(".nte-history-item-body");
        let slot = item?.querySelector(".nte-history-proof-slot");
        if (!item || !body || !slot) return;

        if (!slot.hidden) {
          slot.hidden = true;
          set_trade_history_proof_button_state(btn, "idle");
          if (!item.querySelector(".nte-history-item-toggle"))
            panel.__nte_set_history_item_open_state?.(item, false);
          return;
        }

        if (typeof panel.__nte_set_history_item_open_state === "function") {
          panel.__nte_set_history_item_open_state(item, true);
        } else {
          item.classList.add("is-open");
          body.hidden = false;
        }

        let request = {
          type: "getItemProofs",
          itemName: String(btn.getAttribute("data-proof-name") || "").trim(),
          assetId: String(btn.getAttribute("data-proof-asset-id") || "").trim(),
        };

        if (item.__nte_history_proofs_loaded) {
          if (!String(slot.innerHTML || "").trim()) {
            slot.innerHTML = item.__nte_history_proofs_loaded;
            attach_trade_history_proof_image_buttons(slot);
          }
          slot.hidden = false;
          set_trade_history_proof_button_state(btn, "open");
          return;
        }

        set_trade_history_proof_button_state(btn, "loading");
        slot.innerHTML = render_trade_history_proof_loading();
        slot.hidden = false;

        let response = await new Promise((resolve) => {
          nte_send_message(request, (value) => resolve(value));
        });

        if (response?.success) {
          item.__nte_history_proofs_response = response;
          item.__nte_history_proofs_loaded = render_trade_history_proofs(
            response,
            request,
          );
          slot.innerHTML = item.__nte_history_proofs_loaded;
          attach_trade_history_proof_image_buttons(slot);
          set_trade_history_proof_button_state(btn, "open");
          return;
        }

        item.__nte_history_proofs_response = null;
        item.__nte_history_proofs_loaded = "";
        slot.innerHTML = render_trade_history_proof_error(
          response?.error || "Could not load proofs right now.",
        );
        set_trade_history_proof_button_state(btn, "open");
      };
    }
  }

  function attach_trade_history_entry_toggles(panel) {
    for (let btn of panel.querySelectorAll(".nte-history-entry-toggle")) {
      btn.setAttribute("aria-expanded", "false");
      let label = btn.querySelector(".nte-history-entry-toggle-label");
      if (label) label.textContent = "Trade";
    }
    if (panel.dataset.nteHistoryTradeBound === "1") return;
    panel.dataset.nteHistoryTradeBound = "1";
    panel.addEventListener("click", (event) => {
      let btn = event.target?.closest?.(".nte-history-entry-toggle");
      if (!btn || !panel.contains(btn)) return;
      event.preventDefault();
      event.stopPropagation();
      let entry = btn.closest(".nte-history-entry");
      let expand = entry?.querySelector(".nte-history-entry-expand");
      if (!entry || !expand) return;
      let should_open = !entry.classList.contains("is-open");
      entry.classList.toggle("is-open", should_open);
      expand.hidden = !should_open;
      btn.setAttribute("aria-expanded", should_open ? "true" : "false");
      let label = btn.querySelector(".nte-history-entry-toggle-label");
      if (label) label.textContent = should_open ? "Hide" : "Trade";
    });
  }

  function nte_history_format_date(timestamp) {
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

  function nte_history_format_age(timestamp) {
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

  function nte_history_parse_timestamp_value(value) {
    if (null == value || "" === value) return 0;
    let numeric_string =
      "string" === typeof value && /^\d+(\.\d+)?$/.test(value.trim());
    let timestamp =
      "number" === typeof value || numeric_string
        ? Number(value)
        : new Date(value).getTime();
    if (
      ("number" === typeof value || numeric_string) &&
      timestamp > 0 &&
      timestamp < 10000000000
    )
      timestamp *= 1000;
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
  }

  function nte_history_extract_hold_since(raw) {
    if (!raw || "object" !== typeof raw) return 0;
    let candidates = [
      raw.heldSince,
      raw.holdingSince,
      raw.ownerSince,
      raw.ownedSince,
      raw.acquiredAt,
      raw.acquiredTime,
      raw.acquisitionTime,
      raw.obtainedAt,
      raw.createdAt,
      raw.createdTime,
      raw.createdUtc,
      raw.created,
      raw.collectibleItemInstance?.createdAt,
      raw.collectibleItemInstance?.createdTime,
      raw.collectibleItemInstance?.createdUtc,
      raw.collectibleItemInstance?.created,
      raw.userAsset?.createdAt,
      raw.userAsset?.createdTime,
      raw.userAsset?.createdUtc,
      raw.userAsset?.created,
    ];
    for (let value of candidates) {
      let timestamp = nte_history_parse_timestamp_value(value);
      if (timestamp > 0) return timestamp;
    }
    return 0;
  }

  function nte_history_format_hold_date(timestamp) {
    let time = Number(timestamp) || 0;
    if (!(time > 0)) return "";
    try {
      let now = new Date();
      let value = new Date(time);
      let options = { month: "short", day: "numeric" };
      if (value.getFullYear() !== now.getFullYear()) options.year = "numeric";
      return value.toLocaleDateString([], options);
    } catch {
      return "";
    }
  }

  function nte_history_format_full_date(timestamp) {
    let time = Number(timestamp) || 0;
    if (!(time > 0)) return "";
    try {
      return new Date(time).toLocaleString([], {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
    } catch {
      return "";
    }
  }

  function nte_history_owner_name_key(name) {
    return String(name || "")
      .trim()
      .toLowerCase();
  }

  function get_history_authenticated_owner_context() {
    let meta = document.querySelector('meta[name="user-data"]');
    return {
      id: String(parseInt(meta?.getAttribute("data-userid") || 0, 10) || ""),
      name:
        meta?.getAttribute("data-displayname")?.trim() ||
        meta?.getAttribute("data-name")?.trim() ||
        "You",
      allowHistoryFallback: false,
    };
  }

  function get_history_blank_owner_context() {
    return {
      id: "",
      name: "",
      allowHistoryFallback: false,
    };
  }

  function get_history_partner_owner_context(row) {
    return {
      id: String(get_selected_trade_partner_id(row) || ""),
      name: get_history_trade_partner_name(row),
      allowHistoryFallback: true,
    };
  }

  function get_history_current_item_owner_context(row, item_side = "partner") {
    let tab = get_current_trade_tab();
    if (tab === "inactive") return get_history_blank_owner_context();
    if (normalize_trade_history_item_side(item_side) === "self") {
      if (tab === "completed") return get_history_partner_owner_context(row);
      return {
        ...get_history_authenticated_owner_context(),
        allowHistoryFallback: true,
      };
    }
    if (tab === "completed") return get_history_authenticated_owner_context();
    return get_history_partner_owner_context(row);
  }

  function get_trade_history_item_hold_meta(item, current_owner, mode) {
    if (mode === "asset") return null;

    let owner_id = String(current_owner?.id || "").trim();
    let owner_name = String(current_owner?.name || "").trim();
    let verified_hold_since = !!item?.holdVerified
      ? Number(item?.heldSince || 0)
      : 0;
    if (verified_hold_since > 0 && (owner_id || owner_name)) {
      let age = nte_history_format_age(verified_hold_since);
      let since = nte_history_format_hold_date(verified_hold_since);
      if (age || since) {
        let owner = owner_name || "current owner";
        let full_date = nte_history_format_full_date(verified_hold_since);
        let title = full_date
          ? `Held by ${owner} since ${full_date}`
          : `Held by ${owner}`;
        return { owner, age, since, title };
      }
    }

    let history = Array.isArray(item?.history)
      ? item.history
          .filter((entry) => Number(entry?.timestamp || 0) > 0)
          .slice()
          .sort((a, b) => Number(b?.timestamp || 0) - Number(a?.timestamp || 0))
      : [];
    let latest = history[0] || null;
    let latest_owner_id = String(latest?.ownerAfterId || "").trim();
    let latest_owner_name = String(latest?.ownerAfterName || "").trim();
    let owner_matches =
      !!latest &&
      ((owner_id && latest_owner_id === owner_id) ||
        (!owner_id &&
          owner_name &&
          latest_owner_name &&
          nte_history_owner_name_key(latest_owner_name) ===
            nte_history_owner_name_key(owner_name)));
    let hold_since =
      current_owner?.allowHistoryFallback && owner_matches
        ? Number(latest?.timestamp || 0)
        : 0;
    if (!(hold_since > 0)) return null;

    let age = nte_history_format_age(hold_since);
    let since = nte_history_format_hold_date(hold_since);
    if (!age && !since) return null;

    let owner = owner_name || latest_owner_name || "current owner";
    let full_date = nte_history_format_full_date(hold_since);
    let title = full_date
      ? `Held by ${owner} since ${full_date}`
      : `Held by ${owner}`;
    return { owner, age, since, title };
  }

  function build_trade_history_offer_item_lookup(offer_items) {
    let lookup = { by_ciiid: {}, by_uaid: {}, by_asset: {} };
    for (let item of Array.isArray(offer_items) ? offer_items : []) {
      let ciiid = normalize_history_instance_id(item?.ciiid);
      let uaid = String(item?.userAssetId || item?.uaid || "").trim();
      let asset_id = String(item?.assetId || "").trim();
      if (ciiid && !lookup.by_ciiid[ciiid]) lookup.by_ciiid[ciiid] = item;
      if (uaid && !lookup.by_uaid[uaid]) lookup.by_uaid[uaid] = item;
      if (asset_id && !lookup.by_asset[asset_id])
        lookup.by_asset[asset_id] = item;
    }
    return lookup;
  }

  function merge_trade_history_offer_item_state(items, offer_items) {
    let lookup = build_trade_history_offer_item_lookup(offer_items);
    return (Array.isArray(items) ? items : []).map((item) => {
      let ciiid = normalize_history_instance_id(item?.ciiid);
      let uaid = String(item?.uaid || "").trim();
      let asset_id = String(item?.assetId || "").trim();
      let source =
        (ciiid && lookup.by_ciiid[ciiid]) ||
        (uaid && lookup.by_uaid[uaid]) ||
        (asset_id && lookup.by_asset[asset_id]) ||
        null;
      let held_since =
        nte_history_extract_hold_since(item) ||
        nte_history_extract_hold_since(source);
      let hold_verified = !!(item?.holdVerified || source?.holdVerified);
      if (held_since > 0 || hold_verified) {
        return { ...item, heldSince: held_since, holdVerified: hold_verified };
      }
      return item;
    });
  }

  function get_history_trade_partner_name(row) {
    return get_selected_trade_partner_name(row);
  }

  function normalize_history_instance_id(value) {
    return String(value || "")
      .trim()
      .toLowerCase();
  }

  function get_history_item_asset_id(card, cached_item = null) {
    let item_href =
      card
        ?.querySelector(
          'a[href*="/catalog/"], a[href*="/bundles/"], .item-card-caption a',
        )
        ?.getAttribute("href") || "";
    let href_asset_id =
      parseInt(
        String(item_href).match(/\/(?:catalog|bundles)\/(\d+)/i)?.[1] || 0,
        10,
      ) || 0;
    if (href_asset_id > 0) {
      let item_name =
        cached_item?.name ||
        cached_item?.itemName ||
        card?.querySelector(".item-card-name")?.textContent?.trim() ||
        card?.querySelector(".item-name")?.textContent?.trim() ||
        "";
      let is_bundle =
        cached_item?.itemType === "Bundle" ||
        cached_item?.itemTarget?.itemType === "Bundle" ||
        /\/bundles\//i.test(item_href) ||
        !!card?.querySelector('[thumbnail-type="BundleThumbnail"]');
      if (typeof c?.resolveRolimonsItemId === "function") {
        let resolved_id =
          parseInt(
            c.resolveRolimonsItemId(href_asset_id, item_name, is_bundle) || 0,
            10,
          ) || 0;
        if (resolved_id > 0) return resolved_id;
      }
      return href_asset_id;
    }

    let from_el = parseInt(c?.getItemIdFromElement?.(card) || 0, 10) || 0;
    if (from_el > 0) return from_el;

    let target_id =
      parseInt(
        cached_item?.targetId ??
          cached_item?.itemTarget?.targetId ??
          cached_item?.assetId ??
          cached_item?.itemId ??
          cached_item?.item?.id ??
          cached_item?.asset?.id ??
          card
            ?.querySelector("thumbnail-2d")
            ?.getAttribute("thumbnail-target-id") ??
          card
            ?.querySelector("[thumbnail-target-id]")
            ?.getAttribute("thumbnail-target-id") ??
          0,
        10,
      ) || 0;
    let item_name =
      cached_item?.name ||
      cached_item?.itemName ||
      card?.querySelector(".item-card-name")?.textContent?.trim() ||
      card?.querySelector(".item-name")?.textContent?.trim() ||
      "";
    let is_bundle =
      cached_item?.itemType === "Bundle" ||
      cached_item?.itemTarget?.itemType === "Bundle" ||
      !!(
        card?.querySelector('a[href*="/bundles/"]') ||
        card?.querySelector('[thumbnail-type="BundleThumbnail"]')
      );
    if (target_id > 0 && typeof c?.resolveRolimonsItemId === "function") {
      let resolved_id =
        parseInt(
          c.resolveRolimonsItemId(target_id, item_name, is_bundle) || 0,
          10,
        ) || 0;
      if (resolved_id > 0) return resolved_id;
    }

    let direct_value =
      cached_item?.assetId ??
      cached_item?.itemId ??
      cached_item?.item?.id ??
      cached_item?.asset?.id ??
      target_id;
    let asset_id = parseInt(direct_value || 0, 10) || 0;
    if (asset_id > 0) return asset_id;
    return 0;
  }

  function is_valid_item_thumb_url(url) {
    let src = String(url || "").trim();
    if (!src) return false;
    if (/^(?:chrome|moz|safari)-extension:/i.test(src)) return false;
    if (/routility\.png/i.test(src)) return false;
    if (/\/assets\/(?:icons\/|rolimons\.png)/i.test(src)) return false;
    if (/elements\/robux\.png/i.test(src)) return false;
    if (/nte-routility-usd-logo/i.test(src)) return false;
    return true;
  }

  function get_card_item_thumb_url(card) {
    if (!card) return "";
    let preferred = card.querySelector(
      "thumbnail-2d img, .item-card-thumb img, .thumbnail-2d-container img, .item-card-thumb-container img",
    );
    if (preferred?.src && is_valid_item_thumb_url(preferred.src)) {
      return preferred.src;
    }

    for (let img of card.querySelectorAll("img")) {
      if (
        img.classList.contains("nte-routility-usd-logo") ||
        img.closest(
          ".item-card-price, .nte-routility-usd-row, .nte-routility-usd-inline, .flagBox, .projected-flag, .rare-flag",
        )
      ) {
        continue;
      }
      if (is_valid_item_thumb_url(img.src)) return img.src;
    }
    return "";
  }

  function get_history_offer_items(item_side = "partner") {
    let items = [];
    let offer_el = get_history_offer_element(item_side);
    let cards = get_offer_collectible_cards(offer_el);
    // A slot can match twice (wrapper + inner card); keep the outer one.
    cards = cards.filter(
      (card) => !cards.some((other) => other !== card && other.contains(card)),
    );
    let seen = new Set();
    let hold_verified =
      get_current_trade_tab() === "inbound" ||
      get_current_trade_tab() === "outbound";

    for (let card of cards) {
      let ciiid = normalize_history_instance_id(
        card.getAttribute("data-collectibleiteminstanceid") ||
          card.__nte_react_item?.collectibleItemInstanceId ||
          card
            .querySelector("[data-nte-uaid-instance-id]")
            ?.getAttribute("data-nte-uaid-instance-id"),
      );
      let cached_item =
        get_cached_search_item_from_el(card) || card.__nte_sales_item || null;
      let name_el =
        card.querySelector(".item-card-name span") ||
        card.querySelector(".item-card-name-link") ||
        card.querySelector(".item-card-name") ||
        card.querySelector(".item-name a") ||
        card.querySelector(".item-name") ||
        card.querySelector(".text-lead.item-name") ||
        card.querySelector(".text-overflow");
      let name = name_el?.textContent?.trim() || "Unknown Item";
      let thumb = get_card_item_thumb_url(card);
      // Two copies of one item share name/thumb, so only dedupe by instance.
      if (ciiid) {
        if (seen.has(ciiid)) continue;
        seen.add(ciiid);
      }
      let held_since = hold_verified
        ? nte_history_extract_hold_since(cached_item)
        : 0;
      let is_bundle =
        cached_item?.itemType === "Bundle" ||
        cached_item?.itemTarget?.itemType === "Bundle" ||
        !!(
          card.querySelector('a[href*="/bundles/"]') ||
          card.querySelector('[thumbnail-type="BundleThumbnail"]')
        );
      items.push({
        name,
        thumb,
        ciiid,
        assetId: get_history_item_asset_id(card, cached_item),
        isBundle: is_bundle,
        heldSince: held_since,
        holdVerified: !!(hold_verified && held_since > 0),
        userAssetId:
          parseInt(
            cached_item?.userAssetId ??
              cached_item?.userAsset?.id ??
              cached_item?.userAsset?.userAssetId ??
              cached_item?.id ??
              0,
            10,
          ) || 0,
      });
    }

    return items;
  }

  function resolve_history_asset_id_from_trade_item(
    raw_item,
    fallback_name = "",
  ) {
    let item = raw_item?.item || raw_item?.tradableItem || raw_item || null;
    if (!item || "object" !== typeof item) return 0;

    let item_type =
      item?.itemType ||
      item?.itemTarget?.itemType ||
      raw_item?.itemType ||
      raw_item?.itemTarget?.itemType ||
      "Asset";
    let target_id =
      parseInt(
        item?.assetId ??
          item?.targetId ??
          item?.itemTarget?.targetId ??
          item?.bundleId ??
          raw_item?.assetId ??
          raw_item?.targetId ??
          raw_item?.itemTarget?.targetId ??
          raw_item?.bundleId ??
          0,
        10,
      ) || 0;
    let item_name =
      item?.itemName ||
      item?.name ||
      raw_item?.itemName ||
      raw_item?.name ||
      fallback_name ||
      "";

    if (target_id > 0 && typeof c?.resolveRolimonsItemId === "function") {
      let resolved_id =
        parseInt(
          c.resolveRolimonsItemId(
            target_id,
            item_name,
            item_type === "Bundle",
          ) || 0,
          10,
        ) || 0;
      if (resolved_id > 0) return resolved_id;
    }

    if (item_type !== "Bundle" && target_id > 0) return target_id;
    return 0;
  }

  async function fetch_history_user_asset_map_from_tradable(
    user_id,
    wanted_instance_ids,
  ) {
    let wanted = new Set(
      (wanted_instance_ids || [])
        .map(normalize_history_instance_id)
        .filter(Boolean),
    );
    let found = {};
    if (!(Number(user_id) > 0) || !wanted.size) return found;

    let cursor = "";
    for (let page = 0; page < 40; page++) {
      let params = new URLSearchParams({
        sortBy: "CreationTime",
        cursor,
        limit: "100",
        sortOrder: "Desc",
      });
      let resp;
      try {
        resp = await fetch(
          `https://trades.roblox.com/v2/users/${user_id}/tradableitems?${params.toString()}`,
          { credentials: "include" },
        );
      } catch {
        break;
      }
      if (!resp.ok) break;

      let json = await resp.json().catch(() => null);
      if (!json) break;

      let page_items = Array.isArray(json?.items)
        ? json.items
        : Array.isArray(json?.data)
          ? json.data
          : [];
      for (let item of page_items) {
        let instances =
          Array.isArray(item?.instances) && item.instances.length
            ? item.instances
            : [item];
        for (let inst of instances) {
          let instance_id = normalize_history_instance_id(
            inst?.collectibleItemInstanceId ||
              item?.collectibleItemInstanceId ||
              inst?.collectibleItemInstance?.collectibleItemInstanceId ||
              item?.collectibleItemInstance?.collectibleItemInstanceId,
          );
          if (!instance_id || !wanted.has(instance_id)) continue;
          let user_asset_id =
            parseInt(inst?.userAssetId ?? item?.userAssetId ?? 0, 10) ||
            parseInt(inst?.userAsset?.id ?? item?.userAsset?.id ?? 0, 10) ||
            parseInt(
              inst?.userAsset?.userAssetId ?? item?.userAsset?.userAssetId ?? 0,
              10,
            ) ||
            parseInt(inst?.id ?? item?.id ?? 0, 10) ||
            0;
          let held_since =
            nte_history_extract_hold_since(inst) ||
            nte_history_extract_hold_since(item);
          if (user_asset_id > 0 || held_since > 0)
            found[instance_id] = {
              userAssetId: user_asset_id,
              heldSince: held_since,
              holdVerified: held_since > 0,
            };
        }
      }

      if (wanted.size === Object.keys(found).length) break;
      cursor = json?.nextPageCursor || "";
      if (!cursor) break;
    }

    return found;
  }

  async function fetch_history_bridge_maps(wanted_instance_ids) {
    let wanted = new Set(
      (wanted_instance_ids || [])
        .map(normalize_history_instance_id)
        .filter(Boolean),
    );
    let asset_map = {};
    let item_map = {};
    if (!wanted.size) return { asset_map, item_map };

    let result = await run_custom_trade_bridge_action("getDetailTradeItems", {
      timeout_ms: 2200,
    }).catch(() => null);

    for (let entry of Array.isArray(result?.items) ? result.items : []) {
      let instance_id = normalize_history_instance_id(
        entry?.collectibleItemInstanceId ||
          entry?.item?.collectibleItemInstanceId ||
          entry?.item?.collectibleItemInstance?.collectibleItemInstanceId,
      );
      if (!instance_id || !wanted.has(instance_id)) continue;

      let user_asset_id =
        parseInt(entry?.userAssetId ?? 0, 10) ||
        parseInt(entry?.item?.userAssetId ?? 0, 10) ||
        parseInt(entry?.item?.userAsset?.id ?? 0, 10) ||
        parseInt(entry?.item?.userAsset?.userAssetId ?? 0, 10) ||
        parseInt(entry?.id ?? 0, 10) ||
        parseInt(entry?.item?.id ?? 0, 10) ||
        0;
      if (user_asset_id > 0) asset_map[instance_id] = user_asset_id;

      item_map[instance_id] = {
        userAssetId: user_asset_id,
        assetId: resolve_history_asset_id_from_trade_item(
          entry,
          entry?.item?.itemName || entry?.item?.name || "",
        ),
        heldSince:
          nte_history_extract_hold_since(entry) ||
          nte_history_extract_hold_since(entry?.item),
        holdVerified:
          get_current_trade_tab() === "inbound" ||
          get_current_trade_tab() === "outbound",
      };
    }

    return { asset_map, item_map };
  }

  async function fetch_history_bridge_asset_map(wanted_instance_ids) {
    let maps = await fetch_history_bridge_maps(wanted_instance_ids);
    return maps.asset_map;
  }

  async function fetch_history_bridge_item_map(wanted_instance_ids) {
    let maps = await fetch_history_bridge_maps(wanted_instance_ids);
    return maps.item_map;
  }

  async function fetch_history_user_asset_map_from_inventory(
    user_id,
    wanted_instance_ids,
  ) {
    let wanted = new Set(
      (wanted_instance_ids || [])
        .map(normalize_history_instance_id)
        .filter(Boolean),
    );
    let found = {};
    if (!(Number(user_id) > 0) || !wanted.size) return found;

    let cursor = "";
    for (let page = 0; page < 40; page++) {
      let url = `https://inventory.roblox.com/v1/users/${user_id}/assets/collectibles?limit=100&sortOrder=Asc`;
      if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
      let resp;
      try {
        resp = await fetch(url, { credentials: "include" });
      } catch {
        break;
      }
      if (!resp.ok) break;

      let json = await resp.json().catch(() => null);
      if (!json) break;

      for (let item of Array.isArray(json?.data) ? json.data : []) {
        let instance_id = normalize_history_instance_id(
          item?.collectibleItemInstanceId ||
            item?.collectibleItemInstance?.collectibleItemInstanceId ||
            item?.collectibleItemInstance?.id,
        );
        if (!instance_id || !wanted.has(instance_id)) continue;
        let user_asset_id =
          parseInt(item?.userAssetId ?? 0, 10) ||
          parseInt(item?.userAsset?.id ?? 0, 10) ||
          parseInt(item?.userAsset?.userAssetId ?? 0, 10) ||
          parseInt(item?.id ?? 0, 10) ||
          0;
        let held_since = nte_history_extract_hold_since(item);
        if (user_asset_id > 0 || held_since > 0)
          found[instance_id] = {
            userAssetId: user_asset_id,
            heldSince: held_since,
            holdVerified: held_since > 0,
          };
      }

      if (wanted.size === Object.keys(found).length) break;
      cursor = json?.nextPageCursor || "";
      if (!cursor) break;
    }

    return found;
  }

  async function fetch_history_owner_asset_map(user_id, instance_ids) {
    let owner_id = String(user_id || "").trim();
    let wanted = [
      ...new Set(
        (instance_ids || []).map(normalize_history_instance_id).filter(Boolean),
      ),
    ];
    if (!/^\d+$/.test(owner_id) || !wanted.length) return {};

    let cache = nte_history_owner_asset_cache[owner_id];
    if (cache && cache.ts > Date.now() - 120000) {
      let cached_hits = {};
      for (let instance_id of wanted) {
        if (cache.map?.[instance_id])
          cached_hits[instance_id] = cache.map[instance_id];
      }
      // Only a full hit counts: an earlier request being complete says
      // nothing about ids it never asked for.
      if (Object.keys(cached_hits).length === wanted.length) return cached_hits;
    }

    let merged = { ...(cache?.map || {}) };
    Object.assign(
      merged,
      await fetch_history_user_asset_map_from_tradable(owner_id, wanted),
    );

    let missing = wanted.filter((instance_id) => !merged[instance_id]);
    if (missing.length) {
      Object.assign(
        merged,
        await fetch_history_user_asset_map_from_inventory(owner_id, missing),
      );
    }

    nte_history_owner_asset_cache[owner_id] = {
      ts: Date.now(),
      map: merged,
    };
    prune_ts_cache(
      nte_history_owner_asset_cache,
      nte_history_owner_asset_cache_max,
    );

    let out = {};
    for (let instance_id of wanted) {
      if (merged[instance_id]) out[instance_id] = merged[instance_id];
    }
    return out;
  }

  async function get_history_trade_id() {
    let row = document.querySelector(".trade-row.selected");
    if (!row) return "";
    let trade_id = get_selected_trade_id_sync(row);
    if (!trade_id) prime_trade_row_id(row);
    if (trade_id) return trade_id;
    return (await J(row, 40)) || "";
  }

  async function get_history_offer_items_enriched(
    row = document.querySelector(".trade-row.selected"),
    item_side = "partner",
  ) {
    let items = get_history_offer_items(item_side);
    if (!items.length) return items;

    let instance_ids = items.map((item) => item.ciiid).filter(Boolean);
    if (instance_ids.length) {
      let bridge_maps = await fetch_history_bridge_maps(instance_ids).catch(
        () => ({ asset_map: {}, item_map: {} }),
      );
      let bridge_item_map = bridge_maps.item_map || {};
      let bridge_asset_map = bridge_maps.asset_map || {};
      items = items.map((item) => ({
        ...item,
        heldSince:
          item.heldSince ||
          bridge_item_map[normalize_history_instance_id(item.ciiid)]
            ?.heldSince ||
          0,
        holdVerified:
          item.holdVerified ||
          bridge_item_map[normalize_history_instance_id(item.ciiid)]
            ?.holdVerified ||
          false,
      }));
      items = items.map((item) => ({
        ...item,
        userAssetId:
          item.userAssetId ||
          bridge_item_map[normalize_history_instance_id(item.ciiid)]
            ?.userAssetId ||
          bridge_asset_map[normalize_history_instance_id(item.ciiid)] ||
          0,
        assetId:
          item.assetId ||
          bridge_item_map[normalize_history_instance_id(item.ciiid)]?.assetId ||
          0,
      }));
      if (
        items.every(
          (item) =>
            !item.ciiid ||
            (Number(item.userAssetId) > 0 && Number(item.assetId) > 0),
        )
      )
        return items;
    }

    let owner_id = get_history_current_item_owner_context(row, item_side).id;
    if (owner_id && instance_ids.length) {
      let owner_asset_map = await fetch_history_owner_asset_map(
        owner_id,
        instance_ids,
      ).catch(() => ({}));
      items = items.map((item) => ({
        ...item,
        heldSince:
          item.heldSince ||
          owner_asset_map[normalize_history_instance_id(item.ciiid)]
            ?.heldSince ||
          0,
        holdVerified:
          item.holdVerified ||
          owner_asset_map[normalize_history_instance_id(item.ciiid)]
            ?.holdVerified ||
          false,
        userAssetId:
          item.userAssetId ||
          owner_asset_map[normalize_history_instance_id(item.ciiid)]
            ?.userAssetId ||
          0,
      }));
      if (items.every((item) => !item.ciiid || Number(item.userAssetId) > 0))
        return items;
    }

    let trade_id = await get_history_trade_id();
    if (!trade_id) return items;

    let flat = [];
    let detail = await K(trade_id).catch(() => null);
    if (Array.isArray(detail?.offers)) {
      for (let offer of detail.offers) {
        flat.push(...(Array.isArray(offer?.items) ? offer.items : []));
      }
    }

    if (!flat.length) {
      let raw = null;
      try {
        let resp = await fetch_trade_api(
          `https://trades.roblox.com/v2/trades/${trade_id}`,
          { credentials: "include" },
        );
        if (resp.ok) raw = await resp.json();
        if (!raw) {
          let fallback = await fetch_trade_api(
            `https://trades.roblox.com/v1/trades/${trade_id}`,
            { credentials: "include" },
          );
          if (fallback.ok) raw = await fallback.json();
        }
      } catch {}

      if (Array.isArray(raw?.offers)) {
        for (let offer of raw.offers) flat.push(...X(offer));
      } else {
        if (raw?.participantAOffer) flat.push(...X(raw.participantAOffer));
        if (raw?.participantBOffer) flat.push(...X(raw.participantBOffer));
      }
    }

    let by_ciiid = new Map();
    let by_asset_counts = new Map();
    let by_asset_uaid = new Map();
    for (let entry of flat) {
      let ciiid = normalize_history_instance_id(
        entry.collectibleItemInstanceId ||
          entry.collectibleItemInstance?.collectibleItemInstanceId,
      );
      let user_asset_id =
        parseInt(entry.userAssetId, 10) ||
        parseInt(entry.userAsset?.id, 10) ||
        parseInt(entry.userAsset?.userAssetId, 10) ||
        parseInt(entry.id, 10) ||
        0;
      let current = ciiid ? by_ciiid.get(String(ciiid)) || {} : {};
      let asset_id = resolve_history_asset_id_from_trade_item(
        entry,
        entry?.itemName || entry?.name || "",
      );
      let item_type =
        entry?.itemType ||
        entry?.itemTarget?.itemType ||
        entry?.item?.itemType ||
        entry?.item?.itemTarget?.itemType ||
        "";
      let is_bundle = item_type === "Bundle" || current.isBundle === true;
      if (ciiid && (user_asset_id > 0 || asset_id > 0 || is_bundle)) {
        by_ciiid.set(String(ciiid), {
          userAssetId: user_asset_id || current.userAssetId || 0,
          assetId: asset_id || current.assetId || 0,
          isBundle: is_bundle,
        });
      }
      if (asset_id > 0) {
        by_asset_counts.set(
          String(asset_id),
          (by_asset_counts.get(String(asset_id)) || 0) + 1,
        );
        if (user_asset_id > 0 && !by_asset_uaid.has(String(asset_id)))
          by_asset_uaid.set(String(asset_id), user_asset_id);
      }
    }

    return items.map((item) => {
      let bridge = item.ciiid
        ? by_ciiid.get(normalize_history_instance_id(item.ciiid))
        : null;
      let asset_key = String(item.assetId || bridge?.assetId || "");
      let asset_uaid =
        asset_key && by_asset_counts.get(asset_key) === 1
          ? by_asset_uaid.get(asset_key) || 0
          : 0;
      return {
        ...item,
        userAssetId:
          item.userAssetId || bridge?.userAssetId || asset_uaid || 0,
        assetId: item.assetId || bridge?.assetId || 0,
        isBundle: item.isBundle === true || bridge?.isBundle === true,
      };
    });
  }

  function nte_history_state_key() {
    let row = document.querySelector(".trade-row.selected");
    let trade_id = get_selected_trade_id_sync(row) || "";
    let partner_id =
      get_selected_trade_partner_id(row) ||
      (typeof get_duplicate_trade_warning_partner_id === "function"
        ? get_duplicate_trade_warning_partner_id()
        : "") ||
      String(
        typeof get_trade_partner_id === "function"
          ? get_trade_partner_id() || ""
          : "",
      );
    let their_card_signature = get_offer_collectible_cards(
      get_history_offer_element("partner"),
    )
      .map(
        (card) =>
          card.getAttribute("data-collectibleiteminstanceid") ||
          card.__nte_react_item?.collectibleItemInstanceId ||
          card.querySelector("a")?.getAttribute("href") ||
          card.querySelector(".item-name, .item-card-name")?.textContent?.trim() ||
          "?",
      )
      .join("|");
    let your_card_signature = get_offer_collectible_cards(
      get_history_offer_element("self"),
    )
      .map(
        (card) =>
          card.getAttribute("data-collectibleiteminstanceid") ||
          card.__nte_react_item?.collectibleItemInstanceId ||
          card.querySelector("a")?.getAttribute("href") ||
          card.querySelector(".item-name, .item-card-name")?.textContent?.trim() ||
          "?",
      )
      .join("|");
    let trade_tab =
      typeof get_trade_tab === "function"
        ? get_trade_tab() || "trade"
        : "trade";
    return `${trade_tab}:${trade_id}:${partner_id}:${their_card_signature}:${your_card_signature}`;
  }

  function nte_history_action_visible(el) {
    return el && !el.classList.contains("ng-hide") && el.offsetParent !== null;
  }

  function find_trade_actions_row() {
    for (let sel of [
      '[ng-click="acceptTrade(data.trade)"]',
      '[ng-click="counterTrade(data.trade)"]',
      '[ng-click="declineTrade(data.trade)"]',
    ]) {
      let el = document.querySelector(sel);
      if (nte_history_action_visible(el)) {
        let row = el.closest(".trade-buttons");
        if (row) return row;
      }
    }
    // The new Roblox UI drops the ng-click bindings, so match the row itself.
    for (let row of document.querySelectorAll(".trade-buttons")) {
      let action = [...row.querySelectorAll("button")].find(
        (btn) =>
          !btn.classList.contains("nte-history-btn") &&
          !btn.classList.contains("nte-analyze-trade-btn") &&
          nte_history_action_visible(btn) &&
          is_trade_action_button(btn),
      );
      if (action) return row;
    }
    return null;
  }

  function ensure_trade_history_container() {
    let actions_row = find_trade_actions_row();
    if (actions_row) return { el: actions_row, synthetic: false };

    let shared_poison_row = document.querySelector(
      ".trades-container .nte-poison-fallback-row",
    );
    if (shared_poison_row) {
      return { el: shared_poison_row, synthetic: true };
    }

    if (!document.querySelector(".trade-row.selected")) return null;
    let offers = document.querySelectorAll(
      ".trades-container .trade-list-detail-offer",
    );
    if (offers.length < 2)
      offers = document.querySelectorAll(".trade-list-detail-offer");
    if (offers.length < 2) return null;

    let last = offers[offers.length - 1];
    let existing = document.querySelector(
      ".trades-container .nte-history-fallback-row",
    );
    if (existing) {
      if (last.nextElementSibling !== existing)
        last.insertAdjacentElement("afterend", existing);
      return { el: existing, synthetic: true };
    }

    let row = document.createElement("div");
    row.className = "nte-history-fallback-row";
    row.setAttribute("data-nte-history-fallback", "1");
    last.insertAdjacentElement("afterend", row);
    return { el: row, synthetic: true };
  }

  function find_trade_history_reference_button(container) {
    let buttons = [
      ...(container?.querySelectorAll("button") || []),
      ...document.querySelectorAll(".trade-buttons button"),
    ];
    let visible = buttons.filter(
      (btn) =>
        btn &&
        !btn.classList.contains("ng-hide") &&
        !is_nte_trade_button(btn) &&
        nte_history_action_visible(btn),
    );
    return (
      visible.find((btn) => /^decline$/i.test(trade_button_plain_text(btn))) ||
      visible.find((btn) =>
        btn.matches(
          'button.btn-control-md[ng-click*="declineTrade"], button.btn-control-md',
        ),
      ) ||
      visible.find((btn) => !/^accept$/i.test(trade_button_plain_text(btn))) ||
      visible[0] ||
      null
    );
  }

  function create_trade_history_button(reference) {
    let btn = reference
      ? reference.cloneNode(true)
      : document.createElement("button");
    btn.type = "button";
    btn.removeAttribute("ng-bind");
    btn.removeAttribute("ng-click");
    btn.removeAttribute("ng-show");
    btn.removeAttribute("ng-disabled");
    btn.removeAttribute("disabled");
    btn.className = String(btn.className || "")
      .replace(/\bng-hide\b/g, "")
      .trim();
    btn.classList.remove("btn-cta-md");
    if (!/\bfoundation-web-button\b/.test(btn.className))
      btn.classList.add("btn-control-md");
    btn.classList.add("nte-history-btn");
    btn.onclick = () => run_trade_history(btn);
    nte_history_set_btn_idle(btn);
    return btn;
  }

  function set_trade_action_button_label(btn, label, with_spinner) {
    if (!(btn instanceof HTMLElement)) return;
    if (!btn.classList.contains("foundation-web-button")) {
      btn.innerHTML = with_spinner
        ? `<span class="nte-history-btn-inner"><span class="nte-history-btn-spinner"></span><span class="nte-history-btn-label">${label}</span></span>`
        : `<span class="nte-history-btn-inner"><span class="nte-history-btn-label">${label}</span></span>`;
      return;
    }
    let layer = btn.querySelector(
      ":scope > [data-testid='foundation-web-state-layer']",
    );
    if (!layer) {
      layer = document.createElement("div");
      layer.setAttribute("aria-hidden", "true");
      layer.dataset.testid = "foundation-web-state-layer";
      layer.className =
        "absolute inset-[0] transition-colors group-hover/interactable:bg-[var(--color-state-hover)] group-active/interactable:bg-[var(--color-state-press)] group-disabled/interactable:bg-none";
      btn.prepend(layer);
    }
    let row = [...btn.children].find(
      (el) => el !== layer && el.tagName === "SPAN",
    );
    if (!row) {
      row = document.createElement("span");
      btn.appendChild(row);
    }
    row.className = "flex items-center min-width-0 gap-small";
    row.replaceChildren();
    if (with_spinner) {
      let spin = document.createElement("span");
      spin.className = "nte-history-btn-spinner";
      row.appendChild(spin);
    }
    let text = document.createElement("span");
    text.className =
      "padding-y-xsmall text-truncate-end text-no-wrap nte-history-btn-label";
    text.textContent = label;
    row.appendChild(text);
  }

  function nte_history_set_btn_idle(btn) {
    btn.disabled = false;
    btn.__nte_history_open = false;
    btn.classList.remove("nte-history-btn--loading", "nte-history-btn--active");
    set_trade_action_button_label(btn, "History", false);
    btn.setAttribute("aria-label", "View item trade history");
    btn.title = "View item trade history";
  }

  function nte_history_set_btn_loading(btn) {
    btn.disabled = true;
    btn.classList.remove("nte-history-btn--active");
    btn.classList.add("nte-history-btn--loading");
    set_trade_action_button_label(btn, "Loading", true);
    btn.setAttribute("aria-label", "Loading item trade history");
    btn.title = "Loading item trade history";
  }

  function nte_history_set_btn_active(btn) {
    btn.disabled = false;
    btn.__nte_history_open = true;
    btn.classList.remove("nte-history-btn--loading");
    btn.classList.add("nte-history-btn--active");
    set_trade_action_button_label(btn, "History", false);
    btn.setAttribute("aria-label", "Hide item trade history");
    btn.title = "Hide item trade history";
  }

  function get_analyze_trade_feature() {
    if (nte_analyze_trade_feature) return nte_analyze_trade_feature;
    if (typeof window.nte_create_analyze_trade_feature !== "function")
      return null;
    nte_analyze_trade_feature = window.nte_create_analyze_trade_feature({
      esc: nte_history_esc,
      attr_esc: nte_history_attr_esc,
      send_message: nte_send_message,
      assert_dominance: assert_trade_page_dominance,
      set_history_btn_idle: nte_history_set_btn_idle,
      set_action_label: set_trade_action_button_label,
      inject_history_styles: inject_trade_history_styles,
      get_container_from_button: get_trade_history_container_from_button,
      get_state_key: nte_history_state_key,
      get_offer_items_enriched: get_history_offer_items_enriched,
      get_offer_items: get_history_offer_items,
      get_offer_element: get_history_offer_element,
      get_robux_total: get_trade_offer_robux_total,
      get_direction: get_current_trade_tab,
    });
    return nte_analyze_trade_feature;
  }

  function create_analyze_trade_button(reference) {
    let feature = get_analyze_trade_feature();
    return feature ? feature.create_button(reference) : null;
  }

  function close_analyze_trade_modal(btn) {
    let feature = get_analyze_trade_feature();
    if (feature) feature.close(btn);
  }

  function clear_trade_history_ui(remove_buttons = true) {
    close_analyze_trade_modal(null);
    document
      .querySelectorAll(".nte-history-panel")
      .forEach((el) => el.remove());
    if (remove_buttons) {
      document
        .querySelectorAll(".nte-history-btn")
        .forEach((el) => el.remove());
      document
        .querySelectorAll(".nte-analyze-trade-btn")
        .forEach((el) => {
          if (el.closest(".nte-trade-request-analyze-row")) return;
          el.remove();
        });
      document
        .querySelectorAll(".nte-history-fallback-row")
        .forEach((el) => el.remove());
    }
  }

  function get_trade_history_container_from_button(btn) {
    let container = btn?.closest?.(
      ".trade-buttons, .nte-history-fallback-row, .nte-poison-fallback-row, .nte-trade-request-analyze-row",
    );
    if (!container) return ensure_trade_history_container();
    return {
      el: container,
      synthetic: !container.classList.contains("trade-buttons"),
    };
  }

  function get_trade_history_panel(container_info) {
    close_analyze_trade_modal(null);
    document
      .querySelectorAll(".nte-history-panel")
      .forEach((el) => el.remove());
    let panel = document.createElement("div");
    panel.className = "nte-history-panel";
    container_info.el.insertAdjacentElement("afterend", panel);
    assert_trade_page_dominance();
    return panel;
  }

  function get_trade_history_loading_copy(mode, item_side = "partner") {
    let side_copy = get_trade_history_side_copy(item_side);
    return mode === "asset"
      ? `Scanning recent trades across all copies of the items on ${side_copy.scope_label} of this deal.`
      : `Pulling recorded trades for each specific copy on ${side_copy.scope_label} of this deal.`;
  }

  function get_trade_history_panel_title(row, item_side = "partner") {
    if (normalize_trade_history_item_side(item_side) === "self")
      return "History for your items";
    return `History for ${get_history_trade_partner_name(row)}`;
  }

  function get_trade_history_result_copy(
    mode,
    item_side,
    found_count,
    total_count,
  ) {
    let total = total_count || 0;
    if (!total) return "";
    let lead = !found_count
      ? `No recorded trades for ${total === 1 ? "this item" : `these ${total} items`}`
      : `${found_count} of ${total} item${total === 1 ? "" : "s"} ${found_count === 1 ? "has" : "have"} recorded trades`;
    return mode === "asset" ? `${lead}, counting every copy.` : `${lead}, for these exact copies.`;
  }

  function render_trade_history_loading(
    panel,
    items,
    mode = "uaid",
    item_side = "partner",
  ) {
    let cards = (items || []).slice(0, 3);
    if (!cards.length) cards = [{}];
    panel.className = "nte-history-panel";
    panel.innerHTML = `
      <div class="nte-history-head">
        <div>
          <div class="nte-history-title">Item history</div>
          <div class="nte-history-sub">${get_trade_history_loading_copy(mode, item_side)}</div>
        </div>
        ${render_trade_history_head_actions(mode, item_side)}
      </div>
      <div class="nte-history-loading-grid">
        ${cards
          .map(
            () => `
            <div class="nte-history-loading-card">
              <div class="nte-history-item-top">
                <div class="nte-history-skel nte-history-skel-thumb"></div>
                <div class="nte-history-item-copy">
                  <div class="nte-history-skel nte-history-skel-line is-wide"></div>
                  <div class="nte-history-skel nte-history-skel-line is-mid"></div>
                </div>
              </div>
            </div>`,
          )
          .join("")}
      </div>
    `;
  }

  function render_trade_history_error(panel, btn, message) {
    panel.className = "nte-history-panel nte-history-panel--error";
    panel.innerHTML = `
      <div class="nte-history-head">
        <div>
          <div class="nte-history-title">History unavailable</div>
          <div class="nte-history-sub">${nte_history_esc(message || "Could not load trade history right now.")}</div>
        </div>
      </div>
      ${render_trade_history_close_button()}
    `;
    let close_btn = panel.querySelector(".nte-history-close");
    if (close_btn) {
      close_btn.onclick = () => {
        panel.remove();
        nte_history_set_btn_idle(btn);
      };
    }
    nte_history_set_btn_active(btn);
  }

  function render_trade_history_entry(
    entry,
    focus_item,
    current_partner_id,
    mode,
  ) {
    let flow = `${nte_history_profile_html(entry.ownerBeforeId || entry.owner_before_id, entry.ownerBeforeName || entry.owner_before_name || entry.offererName || entry.offerer_name, current_partner_id)}<span class="nte-history-arrow">&rarr;</span>${nte_history_profile_html(entry.ownerAfterId || entry.owner_after_id, entry.ownerAfterName || entry.owner_after_name || entry.requesterName || entry.requester_name, current_partner_id)}`;
    let kind = String(entry?.kind || "").trim();
    let trade = entry?.trade || null;
    let has_trade = !!(
      trade &&
      (Array.isArray(trade.offer) || Array.isArray(trade.request))
    );
    // Gain or loss for whoever gave this item: what they got minus what they gave.
    let side = String(entry?.side || "");
    if (has_trade && focus_item) {
      if ((trade.offer || []).some((x) => is_trade_history_focus_item(x, focus_item, mode))) side = "offer";
      else if ((trade.request || []).some((x) => is_trade_history_focus_item(x, focus_item, mode))) side = "request";
    }
    let meta_bits = [];
    if (has_trade && (side === "offer" || side === "request")) {
      let gave = Number((side === "offer" ? trade.offerTotal : trade.requestTotal) || 0);
      let got = Number((side === "offer" ? trade.requestTotal : trade.offerTotal) || 0);
      let delta = got - gave;
      meta_bits.push(
        delta > 0
          ? `<span class="nte-history-pill is-up">+${nte_history_format_number(delta)}</span>`
          : delta < 0
            ? `<span class="nte-history-pill is-down">-${nte_history_format_number(Math.abs(delta))}</span>`
            : '<span class="nte-history-pill">Even</span>',
      );
      if (kind) meta_bits.push(`<span>${nte_history_esc(kind.charAt(0).toUpperCase() + kind.slice(1))}</span>`);
      meta_bits.push(`<span>${nte_history_format_number(gave)} &rarr; ${nte_history_format_number(got)}</span>`);
    } else {
      let pills_html = render_trade_history_entry_pills(entry, mode);
      if (pills_html) meta_bits.push(pills_html);
      if (kind) meta_bits.push(`<span>${nte_history_esc(kind.charAt(0).toUpperCase() + kind.slice(1))}</span>`);
      else if (entry?.tradeId) meta_bits.push(`<span>Trade #${nte_history_esc(entry.tradeId)}</span>`);
    }
    let meta = meta_bits.join('<span class="nte-history-dot" aria-hidden="true"></span>');
    let age = nte_history_format_age(entry.timestamp) || nte_history_format_date(entry.timestamp);
    let toggle_html = has_trade
      ? `<button type="button" class="nte-history-entry-toggle" aria-expanded="false"><span class="nte-history-entry-toggle-label">Trade</span><span class="nte-history-entry-toggle-chevron"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></span></button>`
      : "";
    return `
      <div class="nte-history-entry">
        <div class="nte-history-entry-top">
          <div class="nte-history-entry-main">
            <div class="nte-history-entry-flow">${flow}</div>
            ${meta ? `<div class="nte-history-entry-meta">${meta}</div>` : ""}
          </div>
          <div class="nte-history-entry-side">
            <div class="nte-history-entry-time" title="${nte_history_attr_esc(nte_history_format_date(entry.timestamp))}">${nte_history_esc(age)}</div>
            ${toggle_html}
          </div>
        </div>
        ${has_trade ? render_trade_history_trade_card(entry.trade, entry, focus_item, current_partner_id, mode) : ""}
      </div>
    `;
  }

  function render_trade_history_item(
    item,
    current_partner_id,
    current_owner,
    use_item_toggle,
    mode,
  ) {
    let proof_name = String(item?.name || "").trim();
    let proof_asset_id = String(item?.assetId || "").trim();
    let can_view_proofs = !!(proof_name || /^\d+$/.test(proof_asset_id));
    let hold_meta = get_trade_history_item_hold_meta(item, current_owner, mode);
    let thumb_html = item.thumb
      ? `<img class="nte-history-thumb" src="${nte_history_attr_esc(item.thumb)}" alt="">`
      : `<div class="nte-history-thumb nte-history-thumb--empty">?</div>`;
    let trade_count = Number(item.tradeCount || 0);
    // One quiet status line instead of a row of pills.
    let status_bits = [
      trade_count
        ? `<span class="nte-history-count">${trade_count} trade${trade_count === 1 ? "" : "s"}</span>`
        : '<span class="nte-history-count is-zero">No recorded trades</span>',
    ];
    if (mode === "asset" && Number(item.tradeItemCount || 0) > 1)
      status_bits.push(`<span>${nte_history_esc(item.tradeItemCount)} in this trade</span>`);
    if (mode === "asset" && item.missingAssetId)
      status_bits.push('<span title="Roblox did not return this item\'s asset id">Item not identified</span>');
    if (mode !== "asset" && item.missingUaid)
      status_bits.push('<span title="Roblox did not return this copy\'s UAID, so results cover the item">Copy not identified</span>');
    let link_href =
      mode === "asset"
        ? item.assetId
          ? c.getRolimonsProfileUrl(item.assetId)
          : ""
        : item.uaid || item.ciiid
          ? ownership_link_url(item.uaid || item.ciiid)
          : "";
    let link_html = link_href
      ? `<a class="nte-history-item-ext" href="${nte_history_attr_esc(link_href)}" target="_blank" rel="noopener noreferrer" title="${mode === "asset" ? "Open item on Rolimons" : "Open this copy on Rolimons"}" aria-label="${mode === "asset" ? "Open item on Rolimons" : "Open this copy on Rolimons"}"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg></a>`
      : "";
    let body_html = "";
    if (mode === "asset" && item.missingAssetId) {
      body_html =
        '<div class="nte-history-empty">Could not resolve this item asset id from Roblox trade data yet, so all-copy history cannot be searched.</div>';
    } else if (mode !== "asset" && item.missingUaid && !(trade_count > 0)) {
      // Only block when we truly have nothing. History is fetched at asset
      // level now, so UAID-less rows can still have usable match lists.
      body_html =
        '<div class="nte-history-empty">Roblox did not identify this exact copy, so it has no copy history. Switch to All copies to see trades of this item.</div>';
    } else if (!trade_count) {
      body_html = `<div class="nte-history-empty">${mode === "asset" ? "No recent trade history found for this item yet." : "No recent trade history found for this item yet."}</div>`;
    } else {
      body_html = `<div class="nte-history-list">${(item.history || []).map((entry) => render_trade_history_entry(entry, item, current_partner_id, mode)).join("")}</div>`;
    }
    // Nothing to expand on an item with no trades; its proofs button still opens the body.
    let toggle_html =
      use_item_toggle && trade_count > 0
        ? `<button type="button" class="nte-history-item-toggle" aria-expanded="false"><span class="nte-history-item-toggle-label">History</span><span class="nte-history-item-toggle-chevron" aria-hidden="true"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg></span></button>`
        : "";
    return `
      <section class="nte-history-item${trade_count ? "" : " is-empty"}">
        <div class="nte-history-item-top">
          ${thumb_html}
          <div class="nte-history-item-copy">
            <div class="nte-history-item-name-row">
              <div class="nte-history-item-name">${nte_history_esc(item.name || "Unknown Item")}</div>
              ${link_html}
            </div>
            <div class="nte-history-item-meta">${status_bits.join('<span class="nte-history-dot" aria-hidden="true"></span>')}</div>
            ${
              hold_meta
                ? `<div class="nte-history-item-held" title="${nte_history_attr_esc(hold_meta.title)}"><span class="nte-history-item-held-copy">Held by ${nte_history_esc(hold_meta.owner)}${hold_meta.since ? ` since ${nte_history_esc(hold_meta.since)}` : ""}</span>${hold_meta.age ? `<span class="nte-history-item-held-age">${nte_history_esc(hold_meta.age)}</span>` : ""}</div>`
                : ""
            }
          </div>
          <div class="nte-history-item-actions">
            ${
              can_view_proofs
                ? `<button type="button" class="nte-history-proof-btn" data-proof-name="${nte_history_attr_esc(proof_name)}" data-proof-asset-id="${nte_history_attr_esc(proof_asset_id)}" aria-expanded="false"><span class="nte-history-proof-btn-label">Proofs</span></button>`
                : ""
            }
            ${toggle_html}
          </div>
        </div>
        <div class="nte-history-item-body"${use_item_toggle ? " hidden" : ""}>
          ${can_view_proofs ? '<div class="nte-history-proof-slot" hidden></div>' : ""}
          ${body_html}
        </div>
      </section>
    `;
  }

  function render_trade_history_panel(
    panel,
    btn,
    data,
    row,
    mode,
    item_side,
    offer_items,
    limit,
  ) {
    // Items with recorded trades first (stable sort keeps offer order otherwise).
    let items = merge_trade_history_offer_item_state(data?.items, offer_items)
      .map((item, index) => [item, index])
      .sort((a, b) => (Number(b[0].tradeCount || 0) > 0) - (Number(a[0].tradeCount || 0) > 0) || a[1] - b[1])
      .map(([item]) => item);
    let current_partner_id = get_selected_trade_partner_id(row) || "";
    let current_owner = get_history_current_item_owner_context(row, item_side);
    let side_copy = get_trade_history_side_copy(item_side);
    let use_item_toggle = items.length > 1;
    let found_count = items.filter(
      (item) => Number(item.tradeCount || 0) > 0,
    ).length;
    let sub_text = get_trade_history_result_copy(
      mode,
      item_side,
      found_count,
      items.length,
    );
    let empty_text = `No collectible items found on ${side_copy.scope_label} of this trade.`;
    panel.className = "nte-history-panel";
    panel.dataset.nteHistoryMultiItem = use_item_toggle ? "1" : "0";
    panel.innerHTML = `
      ${render_trade_history_close_button()}
      <div class="nte-history-head">
        <div>
          <div class="nte-history-title">${nte_history_esc(get_trade_history_panel_title(row, item_side))}</div>
          ${sub_text ? `<div class="nte-history-sub">${sub_text}</div>` : ""}
        </div>
        ${render_trade_history_head_actions(mode, item_side, String(data?.valueSource || ""))}
      </div>
      <div class="nte-history-grid">
        ${items.length ? items.map((item) => render_trade_history_item(item, current_partner_id, current_owner, use_item_toggle, mode)).join("") : `<div class="nte-history-empty">${empty_text}</div>`}
      </div>
      ${render_trade_history_more_button(items, mode, use_item_toggle)}
    `;
    let close_btn = panel.querySelector(".nte-history-close");
    if (close_btn) {
      close_btn.onclick = () => {
        panel.remove();
        nte_history_set_btn_idle(btn);
      };
    }
    attach_trade_history_controls(
      panel,
      btn,
      row,
      offer_items,
      mode,
      item_side,
    );
    attach_trade_history_more_button(
      panel,
      btn,
      row,
      offer_items,
      mode,
      item_side,
      limit,
    );
    attach_trade_history_item_toggles(panel);
    attach_trade_history_proof_buttons(panel);
    attach_trade_history_entry_toggles(panel);
    nte_history_set_btn_active(btn);
  }

  async function run_trade_history(btn, options = {}) {
    await sync_trade_profit_mode();
    inject_trade_history_styles();
    let container_info = get_trade_history_container_from_button(btn);
    if (!container_info) return;

    let requested_row =
      options?.row || document.querySelector(".trade-row.selected");
    let state_key = nte_history_state_key();
    let cache = btn.__nte_history_cache;
    if (!cache || cache.key !== state_key) {
      cache = {
        key: state_key,
        offer_items_by_side: {},
        data_by_key: {},
        limit_by_key: {
          "partner:uaid": 6,
          "partner:asset": 6,
          "self:uaid": 6,
          "self:asset": 6,
        },
      };
      btn.__nte_history_cache = cache;
      btn.__nte_history_mode = "uaid";
      btn.__nte_history_item_side = "partner";
    }

    let item_side = normalize_trade_history_item_side(
      options?.item_side || btn.__nte_history_item_side || "partner",
    );
    let mode =
      options?.mode === "asset"
        ? "asset"
        : options?.mode === "uaid"
          ? "uaid"
          : btn.__nte_history_mode || "uaid";
    let limit_key = `${item_side}:${mode}`;
    let limit = Math.max(
      1,
      Math.min(
        20,
        Number(options?.limit) || Number(cache.limit_by_key?.[limit_key]) || 6,
      ),
    );
    let current_panel = document.querySelector(".nte-history-panel");
    if (
      (options?.close_if_same ?? true) &&
      btn.__nte_history_open &&
      current_panel &&
      btn.__nte_history_key === state_key &&
      btn.__nte_history_mode === mode &&
      btn.__nte_history_item_side === item_side
    ) {
      current_panel.remove();
      nte_history_set_btn_idle(btn);
      return;
    }

    let panel = get_trade_history_panel(container_info);
    btn.__nte_history_key = state_key;
    btn.__nte_history_mode = mode;
    btn.__nte_history_item_side = item_side;
    cache.limit_by_key[limit_key] = limit;
    nte_history_set_btn_loading(btn);
    render_trade_history_loading(panel, [], mode, item_side);

    let request_token = ++nte_history_request_token;

    try {
      let row = requested_row || document.querySelector(".trade-row.selected");
      let offer_items = Array.isArray(options?.offer_items)
        ? options.offer_items
        : cache.offer_items_by_side?.[item_side];
      if (Array.isArray(options?.offer_items))
        cache.offer_items_by_side[item_side] = options.offer_items;
      if (!offer_items) {
        offer_items = await get_history_offer_items_enriched(
          row,
          item_side,
        ).catch(() => get_history_offer_items(item_side));
        cache.offer_items_by_side[item_side] = offer_items;
      }
      if (request_token !== nte_history_request_token) return;
      render_trade_history_loading(panel, offer_items, mode, item_side);
      let cache_key = `${item_side}:${mode}:${limit}`;
      let data = cache.data_by_key?.[cache_key];
      if (!data) {
        data = await new Promise((resolve) => {
          nte_send_message(
            {
              type: "getTradeHistory",
              offerItems: offer_items,
              limit,
              scope: mode,
              ...(options?.ciiid ? { ciiid: options.ciiid } : {}),
            },
            resolve,
          );
        });
        if (data?.success) cache.data_by_key[cache_key] = data;
      }
      if (request_token !== nte_history_request_token) return;
      if (!data || !data.success) {
        render_trade_history_error(
          panel,
          btn,
          data?.error || "Could not load trade history right now.",
        );
        return;
      }
      render_trade_history_panel(
        panel,
        btn,
        data,
        row,
        mode,
        item_side,
        offer_items,
        limit,
      );
    } catch (err) {
      if (request_token !== nte_history_request_token) return;
      render_trade_history_error(
        panel,
        btn,
        err?.message || "Could not load trade history right now.",
      );
    }
  }

  async function inject_trade_history_button() {
    if (typeof nte_is_lite === "function" && nte_is_lite()) {
      document
        .querySelectorAll(
          ".nte-history-panel, .nte-history-btn, .nte-history-fallback-row, .nte-analyze-trade-btn",
        )
        .forEach((el) => el.remove());
      return;
    }
    if ("details" !== c.getPageType()) {
      document
        .querySelectorAll(".nte-history-panel")
        .forEach((el) => el.remove());
      document
        .querySelectorAll(".nte-history-btn")
        .forEach((el) => el.remove());
      document
        .querySelectorAll(".nte-history-fallback-row")
        .forEach((el) => el.remove());
      document
        .querySelectorAll(
          ".trade-buttons .nte-analyze-trade-btn, .nte-history-fallback-row .nte-analyze-trade-btn, .nte-poison-fallback-row .nte-analyze-trade-btn",
        )
        .forEach((el) => el.remove());
      return;
    }

    inject_trade_history_styles();

    // The new UI drops the collectible instance id from item cards; the bridge
    // stamps it back on from React props, so it has to be up before a read.
    ensure_custom_trade_bridge().catch(() => {});

    let container_info = ensure_trade_history_container();
    if (!container_info) {
      clear_trade_history_ui();
      return;
    }

    if (!container_info.synthetic) {
      document
        .querySelectorAll(".nte-history-fallback-row")
        .forEach((el) => el.remove());
    }

    let key = nte_history_state_key();
    if (key !== nte_history_last_key) {
      nte_history_last_key = key;
      document
        .querySelectorAll(".nte-history-btn")
        .forEach((el) => el.remove());
      document
        .querySelectorAll(".nte-analyze-trade-btn")
        .forEach((el) => el.remove());
      document
        .querySelectorAll(".nte-history-panel")
        .forEach((el) => el.remove());
      close_analyze_trade_modal(null);
    }

    let container = container_info.el;
    let reference = find_trade_history_reference_button(container);
    if (!container.querySelector(".nte-history-btn")) {
      let btn = create_trade_history_button(reference);
      container.appendChild(btn);
      sync_trade_button_position(btn);
    }

    let analyze_enabled = false !== (await c.getOption("Analyze Trade"));
    if (!analyze_enabled) {
      container
        .querySelectorAll(".nte-analyze-trade-btn")
        .forEach((el) => el.remove());
      close_analyze_trade_modal(null);
      assert_trade_page_dominance();
      if (typeof sync_counter_send_buttons_fn === "function")
        sync_counter_send_buttons_fn().catch(() => {});
      return;
    }

    if (!container.querySelector(".nte-analyze-trade-btn")) {
      let btn = create_analyze_trade_button(reference);
      if (btn) {
        container.appendChild(btn);
        sync_trade_button_position(btn);
      }
    }
    container
      .querySelectorAll(
        ".nte-history-btn,.nte-analyze-trade-btn,.nte-poison-btn,.nte-counter-send-btn",
      )
      .forEach((btn) => sync_trade_button_position(btn));
    assert_trade_page_dominance();
    if (typeof sync_counter_send_buttons_fn === "function")
      sync_counter_send_buttons_fn().catch(() => {});
  }

  function tune_trade_request_analyze_button(btn) {
    if (!btn) return;
    for (let name of [
      "bg-action-emphasis",
      "content-action-emphasis",
      "btn-full-width",
      "btn-cta-md",
      "btn-control-md",
      "btn-primary-md",
    ])
      btn.classList.remove(name);
    btn.classList.add("foundation-web-button", "width-full", "radius-medium");
    btn.style.removeProperty("margin-top");
    btn.style.removeProperty("margin-bottom");
    btn.style.removeProperty("text-decoration");
  }
  function sync_trade_request_analyze_spacing(make_offer_btn, row) {
    if (!make_offer_btn || !row) return;
    make_offer_btn.style.removeProperty("margin-bottom");
    row.style.removeProperty("margin-top");
    row.style.removeProperty("margin-bottom");
    row.style.removeProperty("padding-top");
    tune_trade_request_analyze_button(
      row.querySelector(".nte-analyze-trade-btn"),
    );
  }

  async function inject_trade_request_analyze_button() {
    if ("sendOrCounter" !== c.getPageType()) {
      document
        .querySelectorAll(".nte-trade-request-analyze-row")
        .forEach((el) => el.remove());
      nte_send_analyze_last_key = "";
      return;
    }

    let offers_parents = [
      ...document.querySelectorAll(".trade-request-window-offers"),
    ];
    if (!offers_parents.length) return;

    let offers_parent = null;
    let make_offer_btn = null;
    for (let parent of offers_parents) {
      let btn = find_trade_request_send_button(parent);
      if (btn) {
        offers_parent = parent;
        make_offer_btn = btn;
        break;
      }
    }
    if (!make_offer_btn || make_offer_btn.classList.contains("ng-hide")) return;

    let analyze_enabled = false !== (await c.getOption("Analyze Trade"));
    let row = offers_parent.querySelector(".nte-trade-request-analyze-row");
    if (!analyze_enabled) {
      row?.remove();
      close_analyze_trade_modal(null);
      nte_send_analyze_last_key = "";
      return;
    }

    let key = nte_history_state_key();
    if (key !== nte_send_analyze_last_key) {
      nte_send_analyze_last_key = key;
      close_analyze_trade_modal(null);
    }

    let btn = row?.querySelector(".nte-analyze-trade-btn");
    if (
      row &&
      btn &&
      make_offer_btn.nextElementSibling === row
    ) {
      sync_trade_request_analyze_spacing(make_offer_btn, row);
      return;
    }

    inject_trade_history_styles();

    if (!row) {
      row = document.createElement("div");
      row.className = "nte-trade-request-analyze-row";
      make_offer_btn.insertAdjacentElement("afterend", row);
    } else if (make_offer_btn.nextElementSibling !== row) {
      make_offer_btn.insertAdjacentElement("afterend", row);
    }

    if (!row.querySelector(".nte-analyze-trade-btn")) {
      btn = create_analyze_trade_button(make_offer_btn);
      if (btn) {
        tune_trade_request_analyze_button(btn);
        row.appendChild(btn);
        assert_trade_page_dominance();
      }
    }
    sync_trade_request_analyze_spacing(make_offer_btn, row);
  }

  let sync_counter_send_buttons_fn = null;

  (function init_counter_prompt() {
    let style_injected = false;
    let modal_el = null;
    let escape_handler = null;
    const counter_trade_choices_option_name = "Counter Trade Choices";
    const legacy_counter_trade_prompt_option_name = "Counter Trade Prompt";
    const counter_trade_choice_mode_key = "counter_trade_choice_mode";
    let counter_choice_mode_cache = "prompt";
    let counter_choices_enabled_cache = true;

    function normalize_counter_trade_choice_mode(value) {
      return String(value || "").toLowerCase() === "buttons"
        ? "buttons"
        : "prompt";
    }

    async function get_counter_choices_enabled() {
      let value = await c.getOption(counter_trade_choices_option_name);
      if (value === undefined)
        value = await c.getOption(legacy_counter_trade_prompt_option_name);
      return false !== value;
    }

    async function refresh_counter_choice_state() {
      counter_choices_enabled_cache = await get_counter_choices_enabled();
      counter_choice_mode_cache = normalize_counter_trade_choice_mode(
        await c.getOption(counter_trade_choice_mode_key),
      );
      return {
        enabled: counter_choices_enabled_cache,
        mode: counter_choice_mode_cache,
      };
    }

    function inject_styles() {
      if (style_injected) return;
      style_injected = true;
      let style = document.createElement("style");
      style.id = "nte-counter-prompt-style";
      style.textContent = `
        html.nte-counter-prompt-open{overflow:hidden!important}
        .nte-counter-prompt-modal{position:fixed!important;inset:0!important;z-index:2147483640!important;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(8,10,14,.7);backdrop-filter:blur(14px) saturate(120%);-webkit-backdrop-filter:blur(14px) saturate(120%);animation:ntePromptIn .15s ease}
        .nte-counter-prompt-card{position:relative;width:min(360px,calc(100vw - 36px));border-radius:16px;background:#181b24;border:1px solid rgba(255,255,255,.08);box-shadow:0 24px 70px rgba(0,0,0,.55);color:#e8eaed;font-family:'Inter','Segoe UI',Roboto,system-ui,sans-serif;overflow:hidden;animation:ntePromptCardIn .2s cubic-bezier(.2,.8,.2,1)}
        .nte-counter-prompt-head{display:flex;align-items:center;gap:11px;padding:14px 16px;border-bottom:1px solid rgba(255,255,255,.06)}
        .nte-counter-prompt-mark{flex:0 0 auto;width:34px;height:34px;border-radius:9px;display:grid;place-items:center;background:linear-gradient(135deg,rgba(99,102,241,.18),rgba(16,185,129,.12));overflow:hidden;box-shadow:0 0 0 1px rgba(255,255,255,.05) inset}
        .nte-counter-prompt-mark img{width:24px;height:24px;object-fit:contain}
        .nte-counter-prompt-mark span{font-size:13px;font-weight:800;color:#9ca3af}
        .nte-counter-prompt-titles{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
        .nte-counter-prompt-title{font-size:13px;font-weight:700;color:#f3f4f6;line-height:1;letter-spacing:-.005em}
        .nte-counter-prompt-sub{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.12em;color:#6b7280;line-height:1}
        .nte-counter-prompt-close{flex:0 0 auto;width:28px;height:28px;border-radius:7px;border:0;background:transparent;color:#9ca3af;cursor:pointer;font:inherit;font-size:18px;line-height:1;transition:background-color .15s,color .15s}
        .nte-counter-prompt-close:hover{background:rgba(255,255,255,.06);color:#f3f4f6}
        .nte-counter-prompt-body{padding:16px 18px 18px}
        .nte-counter-prompt-question{font-size:13.5px;font-weight:500;line-height:1.5;color:#cbd5e1;margin-bottom:14px}
        .nte-counter-prompt-actions{display:grid;grid-template-columns:1fr 1fr;gap:8px}
        .nte-counter-prompt-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:11px 12px;border-radius:9px;border:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.04);color:#e8eaed;font:inherit;font-size:13px;font-weight:600;letter-spacing:-.005em;line-height:1;cursor:pointer;transition:transform .15s ease,background .15s ease,border-color .15s ease,box-shadow .15s ease}
        .nte-counter-prompt-btn:hover{transform:translateY(-1px);background:rgba(255,255,255,.07);border-color:rgba(255,255,255,.14)}
        .nte-counter-prompt-btn.is-primary{background:linear-gradient(180deg,#8576f9,#6c5ce7);border-color:transparent;color:#fff;box-shadow:0 6px 18px rgba(108,92,231,.22)}
        .nte-counter-prompt-btn.is-primary:hover{box-shadow:0 10px 26px rgba(108,92,231,.32)}
        @keyframes ntePromptIn{from{opacity:0}to{opacity:1}}
        @keyframes ntePromptCardIn{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}
      `;
      document.head.appendChild(style);
    }

    function get_logo_url() {
      try {
        return chrome.runtime.getURL("assets/icons/logo.png");
      } catch {
        return "";
      }
    }

    function close_modal() {
      if (modal_el) {
        modal_el.remove();
        modal_el = null;
      }
      document.documentElement.classList.remove("nte-counter-prompt-open");
      if (escape_handler) {
        document.removeEventListener("keydown", escape_handler, true);
        escape_handler = null;
      }
    }

    function navigate_to_partner_trade() {
      let row = document.querySelector(".trade-row.selected");
      let partner_id = get_selected_trade_partner_id(row);
      if (partner_id) location.href = `/users/${partner_id}/trade`;
    }

    function clear_counter_send_buttons() {
      for (let btn of document.querySelectorAll(".nte-counter-send-btn"))
        btn.remove();
    }

    function create_counter_send_button(reference) {
      let btn = reference
        ? reference.cloneNode(true)
        : document.createElement("button");
      btn.type = "button";
      btn.removeAttribute("ng-bind");
      btn.removeAttribute("ng-click");
      btn.removeAttribute("ng-show");
      btn.removeAttribute("ng-disabled");
      btn.removeAttribute("disabled");
      btn.className = String(btn.className || "")
        .replace(/\bng-hide\b/g, "")
        .trim();
      btn.classList.remove("btn-cta-md", "ng-hide");
      if (!/\bfoundation-web-button\b/.test(btn.className))
        btn.classList.add("btn-control-md");
      btn.classList.add("nte-counter-send-btn");
      set_trade_action_button_label(btn, "Send", false);
      btn.setAttribute("aria-label", "Send a new trade to this user");
      btn.title = "Send a new trade to this user";
      btn.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        navigate_to_partner_trade();
      };
      return btn;
    }

    function find_visible_counter_buttons() {
      return [...document.querySelectorAll(".trade-buttons button")].filter(
        (btn) => btn.isConnected && is_counter_action_button(btn),
      );
    }

    async function sync_counter_send_buttons() {
      inject_styles();
      await refresh_counter_choice_state();
      if (
        !counter_choices_enabled_cache ||
        counter_choice_mode_cache !== "buttons"
      ) {
        clear_counter_send_buttons();
        return;
      }
      let counter_btns = find_visible_counter_buttons();
      let keep = new Set();
      for (let counter_btn of counter_btns) {
        let parent = counter_btn.parentElement;
        if (!parent) continue;
        let existing = parent.querySelector(":scope > .nte-counter-send-btn");
        if (!(existing instanceof HTMLElement)) {
          existing = create_counter_send_button(counter_btn);
          parent.insertBefore(existing, counter_btn.nextSibling);
        }
        sync_trade_button_position(existing);
        keep.add(existing);
      }
      for (let btn of document.querySelectorAll(".nte-counter-send-btn"))
        keep.has(btn) || btn.remove();
      if (keep.size) assert_trade_page_dominance();
    }

    sync_counter_send_buttons_fn = sync_counter_send_buttons;

    function show_prompt(counter_btn) {
      inject_styles();
      close_modal();
      let logo = get_logo_url();
      let modal = document.createElement("div");
      modal.className = "nte-counter-prompt-modal";
      modal.innerHTML = `
        <div class="nte-counter-prompt-card" role="dialog" aria-modal="true" aria-label="Counter or send trade">
          <div class="nte-counter-prompt-head">
            <div class="nte-counter-prompt-mark">
              ${logo ? `<img src="${nte_history_attr_esc(logo)}" alt="">` : "<span>E</span>"}
            </div>
            <div class="nte-counter-prompt-titles">
              <div class="nte-counter-prompt-title">Nevos Trading Extension</div>
              <div class="nte-counter-prompt-sub">Trade action</div>
            </div>
            <button type="button" class="nte-counter-prompt-close" aria-label="Cancel">&times;</button>
          </div>
          <div class="nte-counter-prompt-body">
            <div class="nte-counter-prompt-question">Counter this trade or send a new one to this user?</div>
            <div class="nte-counter-prompt-actions">
              <button type="button" class="nte-counter-prompt-btn" data-action="send">Send trade</button>
              <button type="button" class="nte-counter-prompt-btn is-primary" data-action="counter">Counter</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(modal);
      modal_el = modal;
      document.documentElement.classList.add("nte-counter-prompt-open");

      modal.querySelector(".nte-counter-prompt-close").onclick = close_modal;
      modal.addEventListener("mousedown", (event) => {
        if (event.target === modal) close_modal();
      });

      modal.querySelector('[data-action="counter"]').onclick = () => {
        close_modal();
        counter_btn.__nte_counter_bypass = true;
        try {
          counter_btn.click();
        } catch {}
      };
      modal.querySelector('[data-action="send"]').onclick = () => {
        close_modal();
        navigate_to_partner_trade();
      };

      escape_handler = (event) => {
        if (event.key === "Escape") close_modal();
      };
      document.addEventListener("keydown", escape_handler, true);
    }

    function on_doc_click(event) {
      let btn = event.target?.closest?.("button");
      if (!btn || !btn.closest?.(".trade-buttons")) return;
      if (!is_counter_action_button(btn)) return;
      if (btn.__nte_counter_bypass) {
        btn.__nte_counter_bypass = false;
        return;
      }
      if (btn.classList.contains("ng-hide") || btn.disabled) return;
      if (
        !counter_choices_enabled_cache ||
        counter_choice_mode_cache === "buttons"
      )
        return;
      event.stopImmediatePropagation();
      event.preventDefault();
      show_prompt(btn);
    }

    document.addEventListener("click", on_doc_click, true);

    chrome.runtime.onMessage.addListener(function (msg) {
      if (
        msg === counter_trade_choices_option_name ||
        msg === legacy_counter_trade_prompt_option_name ||
        msg === counter_trade_choice_mode_key
      ) {
        sync_counter_send_buttons().catch(() => {});
      }
    });
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if (
          changes[counter_trade_choices_option_name] ||
          changes[legacy_counter_trade_prompt_option_name] ||
          changes[counter_trade_choice_mode_key]
        )
          sync_counter_send_buttons().catch(() => {});
      });
    } catch {}

    let counter_sync_timer = 0;
    function schedule_counter_send_sync() {
      clearTimeout(counter_sync_timer);
      counter_sync_timer = setTimeout(() => {
        counter_sync_timer = 0;
        sync_counter_send_buttons().catch(() => {});
      }, 80);
    }
    // Counter visibility toggles via class (ng-hide), not childList.
    // Scope to trade chrome only — watching all of document.body for every
    // React class tweak was enough to starve the main thread on trades pages.
    let counter_observe_root =
      document.querySelector(".trades-container") || document.body;
    new MutationObserver(schedule_counter_send_sync).observe(
      counter_observe_root,
      {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class"],
      },
    );
    schedule_counter_send_sync();
    refresh_counter_choice_state().catch(() => {});
  })();
})();
