// Trading Wrapped: small DOM, text and motion helpers shared by the story, the recap and the card.
// Names and item titles come from Roblox, so text only ever goes in through textContent.
const NteWrappedDom = (() => {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const DAY_MS = 24 * 60 * 60 * 1000;
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const BLANK_IMG = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
  // Strong ease-out: quick start, long settle.
  const EASE_OUT = "cubic-bezier(0.16, 1, 0.3, 1)";
  const EASE_IN_OUT = "cubic-bezier(0.77, 0, 0.175, 1)";
  const RISE_MS = 820;
  const RISE_STEP_MS = 70;
  const COUNT_MS = 1400;

  const short = (n) => NteWrappedStats.format_short(n);
  const full = (n) => Math.round(Number(n) || 0).toLocaleString("en-US");
  const signed = (n) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${short(Math.abs(n))}`;
  const signed_percent = (share) => `${share > 0 ? "+" : share < 0 ? "−" : ""}${Math.round(Math.abs(share) * 100)}%`;
  const plural = (n, word) => `${full(n)} ${word}${n === 1 ? "" : "s"}`;
  const people = (n) => `${full(n)} ${n === 1 ? "person" : "people"}`;
  // How the year's items are priced: today's Rolimons values, or their RAP while those haven't loaded.
  const at_values = (stats) => (stats?.by_rap ? "at RAP" : "at today's values");
  const reduced_motion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  function el(tag, class_name, content) {
    let node = document.createElement(tag);
    if (class_name) node.className = class_name;
    if (content == null) return node;
    for (let child of Array.isArray(content) ? content : [content]) {
      if (child == null || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function svg_el(tag, attrs, children) {
    let node = document.createElementNS(SVG_NS, tag);
    for (let [name, value] of Object.entries(attrs || {})) node.setAttribute(name, String(value));
    for (let child of children || []) if (child) node.append(child);
    return node;
  }

  function button(class_name, label) {
    let node = el("button", class_name, label);
    node.type = "button";
    return node;
  }

  function link(class_name, label, href) {
    let node = el("a", class_name, label);
    node.href = href;
    node.target = "_blank";
    node.rel = "noopener noreferrer";
    return node;
  }

  const day_label = (at) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const long_day_label = (at) => new Date(at).toLocaleDateString("en-US", { month: "long", day: "numeric" });
  // Rolimons scans are stamped at UTC midnight; shown as that calendar day everywhere.
  const utc_day_label = (seconds) =>
    new Date(seconds * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  // "2026-03-10" from the stats (already local) -> a local Date.
  function iso_date(iso) {
    let [year, month, day] = String(iso).split("-").map(Number);
    return new Date(year, month - 1, day);
  }
  const iso_day_label = (iso) => day_label(iso_date(iso));
  const iso_long_day_label = (iso) => long_day_label(iso_date(iso));
  const hour_label = (hour) => `${hour % 12 || 12} ${hour < 12 ? "AM" : "PM"}`;
  const month_year_label = (at) => new Date(at).toLocaleDateString("en-US", { month: "short", year: "numeric" });

  // Days since Jan 1 of the year on the local calendar. Rounded, because a day with a clock change is
  // 23 or 25 hours long.
  function day_of_year(at, year) {
    let date = new Date(at);
    return Math.round((new Date(date.getFullYear(), date.getMonth(), date.getDate()) - new Date(year, 0, 1)) / DAY_MS);
  }

  function days_in_year(year) {
    return Math.round((new Date(year + 1, 0, 1) - new Date(year, 0, 1)) / DAY_MS);
  }

  function item_url(item) {
    return `https://www.roblox.com/${item.type === "Bundle" ? "bundles" : "catalog"}/${encodeURIComponent(item.id)}`;
  }

  function profile_url(user_id) {
    return `https://www.roblox.com/users/${encodeURIComponent(user_id || 0)}/profile`;
  }

  // An <img> the page fills in later from Roblox's thumbnail service. kind: Asset | Bundle | Avatar | Bust.
  function thumb(kind, id, class_name) {
    let img = el("img", class_name || "");
    img.src = BLANK_IMG;
    img.alt = "";
    img.decoding = "async";
    img.draggable = false;
    img.dataset.thumb = `${kind}:${id}`;
    // The placeholder is one pixel; anything larger is the real picture.
    img.addEventListener("load", () => img.classList.toggle("is-loaded", img.naturalWidth > 1));
    return img;
  }

  // A round picture of a person. Banned and deleted accounts have none: the initial shows through.
  function avatar(person, class_name) {
    let node = el("span", `w-avatar${class_name ? ` ${class_name}` : ""}`, thumb("Avatar", person.id));
    node.dataset.initial = String(person.name || "?").slice(0, 1).toUpperCase();
    return node;
  }

  const item_thumb = (item, class_name) => thumb(item.type === "Bundle" ? "Bundle" : "Asset", item.id, class_name);

  // Fades and lifts nodes into place one after another. With reduced motion they are simply there.
  function rise(nodes, options = {}) {
    let list = (Array.isArray(nodes) ? nodes : [nodes]).filter(Boolean);
    if (reduced_motion()) return;
    let delay = options.delay || 0;
    let step = options.step ?? RISE_STEP_MS;
    let distance = options.distance ?? 26;
    list.forEach((node, index) => {
      node.animate(
        [
          { opacity: 0, transform: `translateY(${distance}px)`, filter: "blur(6px)" },
          { opacity: 1, transform: "none", filter: "blur(0)" },
        ],
        { duration: options.duration || RISE_MS, delay: delay + index * step, easing: EASE_OUT, fill: "backwards" },
      );
    });
  }

  function fade(node, options = {}) {
    if (!node || reduced_motion()) return;
    node.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: options.duration || 600,
      delay: options.delay || 0,
      easing: "ease-out",
      fill: "backwards",
    });
  }

  // Counts a number up in place. format turns the running value into text.
  function count_to(node, to, options = {}) {
    let format = options.format || full;
    let final_text = format(to);
    if (reduced_motion() || !Number.isFinite(to) || to === 0) {
      node.textContent = final_text;
      return;
    }
    let duration = options.duration || COUNT_MS;
    let started = performance.now() + (options.delay || 0);
    // Shorter numbers on the way up must not shrink the box (the slide was fitted to the final one).
    node.textContent = final_text;
    let keep = node.getBoundingClientRect().height;
    if (keep > 0) node.style.minHeight = `${keep}px`;
    node.textContent = format(0);
    let step = (now) => {
      if (!node.isConnected) return;
      let t = Math.min(1, Math.max(0, (now - started) / duration));
      // Ease-out-expo: fast through the small numbers, slow into the real one.
      let eased = t === 1 ? 1 : 1 - Math.pow(2, -10 * t);
      node.textContent = t === 1 ? final_text : format(to * eased);
      if (t < 1) requestAnimationFrame(step);
      else node.style.minHeight = "";
    };
    requestAnimationFrame(step);
  }

  // The display numerals open from condensed to wide as they land.
  function widen(node, options = {}) {
    if (!node || reduced_motion()) return;
    node.animate([{ fontStretch: "75%", letterSpacing: "0.02em" }, { fontStretch: "125%", letterSpacing: "-0.035em" }], {
      duration: options.duration || COUNT_MS,
      delay: options.delay || 0,
      easing: EASE_OUT,
      fill: "backwards",
    });
  }

  return {
    SVG_NS,
    DAY_MS,
    MONTHS,
    WEEKDAYS,
    BLANK_IMG,
    EASE_OUT,
    EASE_IN_OUT,
    short,
    full,
    signed,
    signed_percent,
    plural,
    people,
    at_values,
    reduced_motion,
    el,
    svg_el,
    button,
    link,
    day_label,
    long_day_label,
    utc_day_label,
    iso_date,
    iso_day_label,
    iso_long_day_label,
    hour_label,
    month_year_label,
    day_of_year,
    days_in_year,
    item_url,
    profile_url,
    thumb,
    avatar,
    item_thumb,
    rise,
    fade,
    count_to,
    widen,
  };
})();
