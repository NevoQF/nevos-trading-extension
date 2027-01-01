// Runs in the Rolimons /trades page world: adds an "Offer Robux" filter and a
// "fewest trade ads first" sort next to Rolimons' own value filter. Rolimons' filter_control_handler() calls
// filter_request_tag() right after its value filters, so we narrow
// displayable_trade_ads there and its pagination counts stay correct.
(() => {
  if (window.__nte_robux_filter) return;
  if (
    typeof window.filter_control_handler !== "function" ||
    typeof window.filter_request_tag !== "function" ||
    !document.getElementById("trade_ads_offer_value_filter_button")
  )
    return;
  let filter = { min: null, max: null };
  window.__nte_robux_filter = filter;

  const SORT_KEY = "nte_trade_ads_fewest_first";
  // Rolimons lists 2,000 ads from as many traders: looking everyone up would take minutes.
  const SORT_MAX = 200;
  // counts: trade ads per trader, null when Rolimons couldn't say (those go last).
  let sort = { on: false, waiting: false, capped: false, counts: {}, left: 0, total: 0 };
  let ad_count = (ad) => sort.counts[ad.player_id] ?? Number.MAX_SAFE_INTEGER;

  // Sorts the newest ads that pass the filters, once every count is in. The list only moves that one time.
  function fewest_first(ads) {
    let head = ads.slice(0, SORT_MAX);
    sort.capped = ads.length > SORT_MAX;
    let ids = [...new Set(head.map((ad) => String(ad.player_id)))].filter((id) => /^\d+$/.test(id));
    sort.waiting = ids.some((id) => !(id in sort.counts));
    if (sort.waiting) {
      setTimeout(request_counts, 0, ids);
      return ads;
    }
    head.sort((a, b) => ad_count(a) - ad_count(b) || b.ad_id - a.ad_id);
    return head.concat(ads.slice(SORT_MAX));
  }

  // The content script answers right away with what it knows, then again after each lookup.
  function request_counts(ids) {
    document.dispatchEvent(new CustomEvent("nte-ad-sort-request", { detail: JSON.stringify(ids) }));
  }

  let active = () => filter.min !== null || filter.max !== null;
  let original_tag_filter = window.filter_request_tag;
  window.filter_request_tag = function (name, ...rest) {
    if (name === "demand" && active()) {
      window.displayable_trade_ads = window.displayable_trade_ads.filter((ad) => {
        let robux = Number(ad.offer_robux) || 0;
        return (
          robux > 0 &&
          (filter.min === null || robux >= filter.min) &&
          (filter.max === null || robux <= filter.max)
        );
      });
    }
    let result = original_tag_filter.call(this, name, ...rest);
    // "adds" is the last tag Rolimons filters by, so this is the list it is about to show.
    if (name === "adds" && sort.on) window.displayable_trade_ads = fewest_first(window.displayable_trade_ads);
    return result;
  };

  function rerun() {
    window.repagination_required = true;
    window.filter_control_handler();
    sync_chips();
  }

  // Modal cloned from Rolimons' "Offer Value Filter" so it looks native.
  let value_modal = document.getElementById("offer_value_filter_modal");
  let modal = value_modal.cloneNode(true);
  modal.id = "nte_offer_robux_filter_modal";
  modal.querySelector(".modal-title").textContent = "Offer Robux Filter";
  let inputs = [...modal.querySelectorAll("input")];
  let labels = [...modal.querySelectorAll("label")];
  let clears = [...modal.querySelectorAll("button.text-light")];
  ["min", "max"].forEach((key, i) => {
    inputs[i].id = `nte_filter_offer_robux_${key}`;
    inputs[i].value = "";
    labels[i].setAttribute("for", inputs[i].id);
    labels[i].textContent = i ? "Maximum Robux" : "Minimum Robux";
    clears[i].id = `nte_clear_offer_robux_${key}`;
    let timer = 0;
    inputs[i].addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        let n = parseInt(inputs[i].value, 10);
        filter[key] = Number.isFinite(n) && n >= 0 ? n : null;
        rerun();
      }, 300);
    });
    clears[i].addEventListener("click", () => {
      inputs[i].value = "";
      filter[key] = null;
      rerun();
    });
  });
  document.body.appendChild(modal);

  let value_btn = document.getElementById("trade_ads_offer_value_filter_button");
  let btn = value_btn.cloneNode(false);
  btn.id = "nte_trade_ads_offer_robux_filter_button";
  btn.classList.add("ml-2");
  btn.setAttribute("aria-label", "Robux filter");
  btn.innerHTML =
    '<div data-toggle="tooltip" title="Robux Filter"><svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="1.75em" height="1.75em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 2.5 20.5 7.4v9.2L12 21.5 3.5 16.6V7.4z"/><rect x="8.5" y="8.5" width="7" height="7" rx="1"/></svg></div>';
  btn.addEventListener("click", () => window.$(modal).modal("show"));
  value_btn.after(btn);
  try {
    window.$(btn.firstChild).tooltip();
  } catch {}

  // "Min Robux 1,000 ×" chips beside Rolimons' own value chips.
  let grid = value_btn
    .closest(".trade_ads_filter_button_row")
    ?.parentElement?.querySelector(".enabled_filter_display_grid");
  let template = document.getElementById(
    "enabled_filter_offer_value_min_container",
  );
  let chips = {};
  ["min", "max"].forEach((key) => {
    let chip = template.cloneNode(true);
    chip.id = `nte_enabled_filter_offer_robux_${key}`;
    chip.querySelector(".small").textContent =
      key === "min" ? "Min Robux" : "Max Robux";
    let remove = chip.querySelector("button");
    remove.removeAttribute("onclick");
    remove.removeAttribute("id");
    remove.addEventListener("click", () => {
      filter[key] = null;
      modal.querySelector(`#nte_filter_offer_robux_${key}`).value = "";
      rerun();
    });
    grid?.appendChild(chip);
    chips[key] = chip;
  });
  function sync_chips() {
    for (let key of ["min", "max"]) {
      let chip = chips[key];
      chip.classList.toggle("d-none", filter[key] === null);
      chip.querySelector(".enabled_value_filter_text").textContent =
        filter[key] === null ? "" : filter[key].toLocaleString();
    }
  }

  if (!document.getElementById("nte-roli-trade-ads-patch")?.dataset.adSort) return;

  // Fewest trade ads first. The content script looks the counts up and sends them back.
  let sort_btn = btn.cloneNode(false);
  sort_btn.id = "nte_trade_ads_sort_button";
  sort_btn.setAttribute("aria-label", "Fewest trade ads first");
  sort_btn.innerHTML =
    '<div data-toggle="tooltip" title="Fewest Trade Ads First"><svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="1.75em" height="1.75em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h6M4 12h9M4 18h12M19 4v10M16 11l3 3 3-3"/></svg></div>';
  btn.after(sort_btn);
  try {
    window.$(sort_btn.firstChild).tooltip();
  } catch {}

  let sort_chip = template.cloneNode(true);
  sort_chip.id = "nte_enabled_sort_fewest_ads";
  sort_chip.querySelector(".small").textContent = "Sort";
  let sort_remove = sort_chip.querySelector("button");
  sort_remove.removeAttribute("onclick");
  sort_remove.removeAttribute("id");
  grid?.appendChild(sort_chip);

  function sync_sort() {
    sort_btn.setAttribute("aria-pressed", String(sort.on));
    sort_chip.classList.toggle("d-none", !sort.on);
    sort_chip.querySelector(".enabled_value_filter_text").textContent = sort.waiting
      ? `Checking ads ${sort.total - sort.left}/${sort.total || SORT_MAX}`
      : `Fewest ads first${sort.capped ? ` (newest ${SORT_MAX})` : ""}`;
  }

  function set_sort(on) {
    sort.on = on;
    sort.left = sort.total = 0;
    try {
      if (on) localStorage.setItem(SORT_KEY, "1");
      else localStorage.removeItem(SORT_KEY);
    } catch {}
    if (!on) request_counts([]);
    rerun();
    sync_sort();
  }

  document.addEventListener("nte-ad-sort-counts", (event) => {
    if (!sort.on || !sort.waiting) return;
    let { counts, left, total } = JSON.parse(event.detail);
    sort = { ...sort, counts: { ...sort.counts, ...counts }, left, total };
    // Not rerun(): that would jump back to page 1.
    if (!left) window.filter_control_handler();
    sync_sort();
  });
  sort_btn.addEventListener("click", () => set_sort(!sort.on));
  sort_remove.addEventListener("click", () => set_sort(false));
  let keep_on = false;
  try {
    keep_on = localStorage.getItem(SORT_KEY) === "1";
  } catch {}
  if (keep_on) set_sort(true);
})();
