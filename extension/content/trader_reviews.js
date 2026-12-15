// Full only: the reviews pill next to a profile's stats, and the reviews window it opens.
// user_profile_page.js calls nte_show_trader_reviews(user_id) on load and after every page change.
(() => {
  const option_name = "Trader Reviews";
  const pill_id = "nte-reviews-pill";
  const modal_id = "nte-reviews-modal";
  const max_text = 100;
  const retry_ms = 60 * 1000;
  const logo_url = chrome.runtime.getURL("assets/icons/logo48.png");
  const mark_url = chrome.runtime.getURL("assets/icons/logo128.png");
  // Only Roblox's image server is trusted for avatars (the worker checks too).
  const avatar_re = /^https:\/\/[a-z0-9-]+\.rbxcdn\.com\//;
  // user id -> { data, at } | { pending }
  const loaded = new Map();
  // author id -> { name, display_name, avatar }
  const people = new Map();
  let modal = null;

  function ask(action, extra = {}) {
    return new Promise((resolve) => {
      let failed = () => resolve({ ok: false, error: "Reload the page and try again." });
      try {
        chrome.runtime.sendMessage({ type: "nte_reviews", action, ...extra }, (answer) => {
          if (chrome.runtime.lastError || !answer) return failed();
          resolve(answer);
        });
      } catch {
        failed();
      }
    });
  }

  function el(tag, class_name, text) {
    let node = document.createElement(tag);
    if (class_name) node.className = class_name;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(class_name, text, on_click) {
    let node = el("button", class_name, text);
    node.type = "button";
    node.addEventListener("click", on_click);
    return node;
  }

  function add_styles() {
    if (document.getElementById("nte-reviews-style")) return;
    let style = el("style");
    style.id = "nte-reviews-style";
    style.textContent = `
      #${pill_id}{display:inline-flex;align-items:center;gap:7px;flex-shrink:0;height:32px;padding:0 12px 0 8px;border:0;border-radius:999px;background:rgba(208,217,251,.12);color:inherit;font:inherit;font-size:14px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;position:relative;z-index:2147483600}
      #${pill_id}:hover{background:rgba(208,217,251,.2)}
      #${pill_id} img{width:18px;height:18px;border-radius:5px}
      .light-theme #${pill_id}{background:rgba(27,37,75,.08)}
      .light-theme #${pill_id}:hover{background:rgba(27,37,75,.14)}
      #${modal_id}{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(6,8,12,.72)}
      .nte-rv{--line:rgba(148,163,184,.16);--soft:#9aa7bd;--field:#0d111a;--card:rgba(255,255,255,.035);--accent:#7c5cff;position:relative;isolation:isolate;display:flex;flex-direction:column;width:min(520px,100%);max-height:min(720px,calc(100dvh - 32px));border:1px solid var(--line);border-radius:16px;background:#131722;color:#e6ebf5;font-size:14px;line-height:1.45;overflow:hidden}
      .nte-rv::after{content:"";position:absolute;right:-34px;bottom:-30px;width:230px;height:230px;background:currentColor;-webkit-mask:url(${JSON.stringify(mark_url)}) center/contain no-repeat;mask:url(${JSON.stringify(mark_url)}) center/contain no-repeat;mask-mode:luminance;opacity:.07;pointer-events:none;z-index:-1}
      .light-theme .nte-rv{--line:rgba(15,23,42,.12);--soft:#55627a;--field:#f4f6fa;--card:rgba(15,23,42,.035);--accent:#5b3df0;background:#fff;color:#16202e}
      .nte-rv button,.nte-rv textarea{font:inherit;color:inherit}
      .nte-rv :focus-visible,#${pill_id}:focus-visible{outline:2px solid #9d86ff;outline-offset:2px}
      .nte-rv-head{display:flex;flex-shrink:0;align-items:flex-start;gap:12px;padding:14px 12px 14px 20px;border-bottom:1px solid var(--line)}
      .nte-rv-brand{display:flex;flex-shrink:0;align-items:center;justify-content:center;gap:7px;padding:10px 20px;border-top:1px solid var(--line);background:var(--card);color:var(--soft);font-size:12px;font-weight:700;letter-spacing:.02em}
      .nte-rv-brand img{width:18px;height:18px;border-radius:5px}
      .nte-rv-head h2{margin:0;font-size:17px;font-weight:800;line-height:1.25;color:inherit;overflow-wrap:anywhere}
      .nte-rv-sum{color:var(--soft);font-size:13px}
      .nte-rv-close{margin-left:auto;flex-shrink:0;width:36px;height:36px;border:0;border-radius:8px;background:none;font-size:22px!important;line-height:1;cursor:pointer}
      .nte-rv-close:hover{background:var(--line)}
      .nte-rv-body{overflow-y:auto;padding:16px 20px 20px}
      .nte-rv-form{display:grid;gap:10px;margin-bottom:16px;padding-bottom:16px;border-bottom:1px solid var(--line)}
      .nte-rv-form textarea{width:100%;min-height:64px;box-sizing:border-box;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--field);resize:vertical}
      .nte-rv-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
      .nte-rv-row .count{margin-left:auto;color:var(--soft);font-size:12px}
      .nte-rv-main{min-height:36px;padding:0 16px;border:0;border-radius:10px;background:var(--accent);color:#fff!important;font-weight:700!important;cursor:pointer}
      .nte-rv-main:disabled{opacity:.5;cursor:default}
      .nte-rv-link{min-height:28px;padding:0 4px;border:0;background:none;color:var(--soft)!important;font-size:12px!important;cursor:pointer}
      .nte-rv-link:hover{text-decoration:underline}
      .nte-rv-error{margin:0;color:#ff8a8a}
      .light-theme .nte-rv-error{color:#c02626}
      .nte-rv-note{margin:0;color:var(--soft)}
      .nte-rv-list{display:grid;gap:10px;margin:0;padding:0;list-style:none}
      .nte-rv-item{display:flex;gap:12px;padding:12px 12px 12px 14px;border:1px solid var(--line);border-radius:12px;background:var(--card)}
      .nte-rv-item.mine{border-color:color-mix(in srgb,var(--accent) 45%,transparent)}
      .nte-rv-av{flex-shrink:0;width:40px;height:40px;border-radius:50%;background:var(--line);overflow:hidden}
      .nte-rv-av img{display:block;width:100%;height:100%}
      .nte-rv-col{flex:1;min-width:0}
      .nte-rv-who{display:flex;align-items:baseline;gap:6px;min-width:0}
      .nte-rv-who a{display:flex;align-items:baseline;gap:5px;min-width:0;color:inherit!important;text-decoration:none}
      .nte-rv-who a:hover .dn{text-decoration:underline}
      .nte-rv-who .dn{font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;unicode-bidi:isolate}
      .nte-rv-who .un{color:var(--soft);font-size:13px;white-space:nowrap;unicode-bidi:isolate}
      .nte-rv-who .when{flex-shrink:0;color:var(--soft);font-size:12px}
      .nte-rv-who .when::before{content:"·";margin-right:6px}
      .nte-rv-who .nte-rv-link{margin-left:auto;flex-shrink:0}
      .nte-rv-text{margin:3px 0 0;font-size:14.5px;line-height:1.45;overflow-wrap:anywhere;overflow:hidden;unicode-bidi:plaintext}
      .nte-rv-account{margin-top:14px;font-size:12px}
      .nte-rv-code{padding:9px 12px;border:1px solid var(--line);border-radius:10px;background:var(--field);font:600 14px/1.3 ui-monospace,Consolas,monospace;user-select:all;overflow-wrap:anywhere}
      a.nte-rv-link{display:inline-flex;align-items:center;text-decoration:none}
      .nte-rv-account .nte-rv-note{font-size:12px}
      .nte-rv-foot{margin-top:18px;padding-top:12px;border-top:1px solid var(--line)}
      @media(max-width:640px){#${modal_id}{align-items:flex-end;padding:8px}}
    `;
    document.head.append(style);
  }

  function days_ago(seconds) {
    let days = Math.floor((Date.now() / 1000 - seconds) / 86400);
    if (days < 1) return "today";
    if (days < 30) return days === 1 ? "yesterday" : `${days} days ago`;
    return new Date(seconds * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  async function load(user_id, force) {
    let entry = loaded.get(user_id);
    if (entry?.pending) return entry.pending;
    // A good answer lasts until the window is opened; a failed one is retried after a minute.
    if (!force && entry && (entry.data.ok || Date.now() - entry.at < retry_ms)) return entry.data;
    let pending = ask("get", { user_id }).then((data) => {
      loaded.set(user_id, { data, at: Date.now() });
      return data;
    });
    loaded.set(user_id, { pending });
    return pending;
  }

  function page_user_id() {
    return Number(location.pathname.match(/\/users\/(\d+)\/profile/)?.[1]) || 0;
  }

  function paint_pill(user_id, data) {
    let row = document.querySelector(".user-profile-header .flex-nowrap.gap-small.flex");
    let pill = document.getElementById(pill_id);
    if (!row || !data?.ok || !data.enabled) return pill?.remove();
    if (pill && pill.parentElement !== row) {
      pill.remove();
      pill = null;
    }
    if (!pill) {
      add_styles();
      pill = button("", "", () => open_modal(Number(pill.dataset.user)));
      pill.id = pill_id;
      row.append(pill);
    }
    let text = data.count ? `${data.count} review${data.count === 1 ? "" : "s"}` : "No reviews";
    if (pill.dataset.user === String(user_id) && pill.dataset.text === text) return;
    pill.dataset.user = String(user_id);
    pill.dataset.text = text;
    let logo = el("img");
    logo.src = logo_url;
    logo.alt = "";
    pill.replaceChildren(logo, el("span", "", text));
    pill.setAttribute("aria-label", `Trader reviews: ${text}`);
  }

  function close_modal() {
    if (!modal) return;
    document.removeEventListener("keydown", on_key, true);
    modal.root.remove();
    modal = null;
    document.getElementById(pill_id)?.focus();
  }

  function on_key(event) {
    if (event.key === "Escape") {
      event.stopPropagation();
      return close_modal();
    }
    if (event.key !== "Tab" || !modal) return;
    let items = [...modal.root.querySelectorAll("button,textarea,input,a[href]:not([tabindex=\"-1\"])")].filter((node) => !node.disabled);
    let edge = event.shiftKey ? items[0] : items[items.length - 1];
    if (document.activeElement !== edge && modal.root.contains(document.activeElement)) return;
    event.preventDefault();
    (event.shiftKey ? items[items.length - 1] : items[0])?.focus();
  }

  async function open_modal(user_id) {
    close_modal();
    let name = document.getElementById("profile-header-title-container-name")?.textContent.trim() || "this trader";
    let root = el("div");
    root.id = modal_id;
    let box = el("div", "nte-rv");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-label", `Reviews of ${name}`);
    let titles = el("div");
    let title = el("h2", "", `Reviews of ${name}`);
    let sum = el("div", "nte-rv-sum");
    let brand = el("div", "nte-rv-brand");
    let logo = el("img");
    logo.src = logo_url;
    logo.alt = "";
    brand.append(logo, el("span", "", "Nevos Trading Extension"));
    titles.append(title, sum);
    let close = button("nte-rv-close", "×", close_modal);
    close.setAttribute("aria-label", "Close");
    let head = el("div", "nte-rv-head");
    head.append(titles, close);
    let body = el("div", "nte-rv-body");
    body.append(el("p", "nte-rv-note", "Loading reviews..."));
    box.append(head, body, brand);
    root.append(box);
    root.addEventListener("pointerdown", (event) => event.target === root && close_modal());
    document.body.append(root);
    document.addEventListener("keydown", on_key, true);
    // What's typed lives here, so a repaint never loses it.
    modal = { root, body, sum, title, user_id, data: null, draft: null, error: "", note: "", busy: false };
    close.focus();
    await refresh(true);
  }

  async function refresh(force) {
    let current = modal;
    if (!current) return;
    let data = await load(current.user_id, force);
    if (modal !== current) return;
    use(data);
  }

  // A fresh answer from the server replaces what's on screen; an error keeps it and says why.
  function use(answer) {
    if (answer.ok) {
      modal.data = answer;
      modal.error = "";
      loaded.set(modal.user_id, { data: answer, at: Date.now() });
      if (page_user_id() === modal.user_id) paint_pill(modal.user_id, answer);
      load_people([modal.user_id, ...(answer.reviews || []).map((review) => review.author_id)]);
    } else {
      modal.error = answer.error || "";
      if (answer.signed_out && modal.data) modal.data = { ...modal.data, me: null };
    }
    paint_modal();
  }

  // Fills in display names and avatars, then repaints once they arrive.
  async function load_people(raw_ids) {
    let ids = [...new Set(raw_ids.map(Number))].filter((id) => Number.isSafeInteger(id) && id > 0 && !people.has(id));
    if (!ids.length) return;
    ids.forEach((id) => people.set(id, null));
    let answer = await ask("people", { ids });
    for (let id of ids) {
      let person = answer.ok ? answer.people?.[id] : null;
      if (person) people.set(id, person);
      else people.delete(id);
    }
    if (modal?.data) paint_modal();
  }

  async function act(action, extra) {
    if (!modal || modal.busy) return;
    let current = modal;
    current.busy = true;
    current.error = current.note = "";
    paint_modal();
    let answer = await ask(action, extra);
    if (modal !== current) {
      loaded.delete(current.user_id);
      return;
    }
    current.busy = false;
    if (answer.ok) current.draft = null;
    use(answer);
  }

  // ---- Outfit sign-in, offered while Roblox limits our sign-in app to 10 people ----
  // Roblox's own pages call these APIs from www.roblox.com; Firefox needs content.fetch to send them as the page.
  const page_fetch = globalThis.content?.fetch ? globalThis.content.fetch.bind(globalThis.content) : fetch;

  async function roblox_call(url, body) {
    let send = (token) =>
      page_fetch(url, {
        method: body ? "POST" : "GET",
        credentials: "include",
        headers: { "content-type": "application/json", ...(token ? { "x-csrf-token": token } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    let res = await send(document.querySelector('meta[name="csrf-token"]')?.dataset.token || "");
    if (res.status === 403 && res.headers.get("x-csrf-token")) res = await send(res.headers.get("x-csrf-token"));
    if (!res.ok) throw new Error(`Roblox answered ${res.status}`);
    return res.json();
  }

  // Saves the current avatar as an outfit named `name`; returns its id.
  async function save_outfit(name) {
    let avatar = await roblox_call("https://avatar.roblox.com/v2/avatar/avatar");
    let made = await roblox_call("https://avatar.roblox.com/v3/outfits/create", {
      name,
      bodyColor3s: avatar.bodyColor3s,
      assets: (avatar.assets || []).map((asset) => ({ id: asset.id, meta: asset.meta })),
      scale: avatar.scales,
      playerAvatarType: avatar.playerAvatarType,
      outfitType: "Avatar",
    });
    return Number(made?.id) || 0;
  }

  async function verify_outfit() {
    let current = modal;
    current.busy = current.outfit_busy = true;
    current.error = "";
    paint_modal();
    let finish = (answer) => {
      if (modal !== current) return;
      current.busy = current.outfit_busy = false;
      if (answer.ok) {
        current.outfit = null;
        current.draft = null;
        return refresh(true);
      }
      use(answer);
    };
    let start = await ask("outfit_start");
    if (!start.ok) return finish(start);
    current.outfit = { code: start.code, manual: false };
    let outfit_id = await save_outfit(start.code).catch(() => 0);
    if (!outfit_id) {
      current.outfit.manual = true;
      return finish({ ok: false, error: "Couldn't save the outfit for you. Save it yourself, then press Check." });
    }
    let answer = { ok: false };
    // Roblox's outfit list can take a moment to show a new outfit.
    for (let i = 0; i < 4; i++) {
      answer = await ask("outfit_check");
      if (answer.ok || !/No outfit/.test(answer.error || "")) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    await roblox_call(`https://avatar.roblox.com/v1/outfits/${outfit_id}/delete`, {}).catch(() => {});
    if (!answer.ok && current.outfit) current.outfit.manual = /No outfit/.test(answer.error || "");
    finish(answer);
  }

  async function check_outfit() {
    let current = modal;
    current.busy = current.outfit_busy = true;
    current.error = "";
    paint_modal();
    let answer = await ask("outfit_check");
    if (modal !== current) return;
    current.busy = current.outfit_busy = false;
    if (answer.ok) {
      current.outfit = null;
      current.draft = null;
      return refresh(true);
    }
    use(answer);
  }

  function build_outfit_box(roblox_too) {
    let { busy, outfit } = modal;
    let box = el("div", "nte-rv-form");
    if (outfit?.manual) {
      box.append(el("p", "nte-rv-note", "In the Avatar editor, save an outfit with exactly this name, then press Check. You can delete it afterwards."));
      let code = el("div", "nte-rv-code", outfit.code);
      let row = el("div", "nte-rv-row");
      let copy = button("nte-rv-link", "Copy name", async () => {
        await navigator.clipboard.writeText(outfit.code).catch(() => {});
        copy.textContent = "Copied";
      });
      let editor = el("a", "nte-rv-link", "Open Avatar editor");
      editor.href = "https://www.roblox.com/my/avatar";
      editor.target = "_blank";
      editor.rel = "noopener";
      let check = button("nte-rv-main", modal.outfit_busy ? "Checking..." : "Check", check_outfit);
      check.disabled = busy;
      let again = button("nte-rv-link", "Start over", () => {
        modal.outfit = null;
        modal.error = "";
        paint_modal();
      });
      row.append(check, copy, editor, again);
      box.append(code, row);
      return box;
    }
    box.append(el("p", "nte-rv-note", "Prove it's your account: we save a temporary outfit named with a code on your Roblox account, check it, then delete it. We only keep your username and user ID."));
    let go = button("nte-rv-main", modal.outfit_busy ? "Checking..." : "Verify with an outfit", verify_outfit);
    go.disabled = busy;
    box.append(go);
    if (roblox_too) {
      let other = button("nte-rv-link", busy && !modal.outfit_busy ? "Waiting for Roblox..." : "Or sign in with Roblox", sign_in);
      other.disabled = busy;
      other.style.justifySelf = "start";
      box.append(other);
    }
    return box;
  }

  async function sign_in() {
    modal.busy = true;
    modal.error = "";
    paint_modal();
    let current = modal;
    let answer = await ask("login", { client_id: current.data.client_id });
    // Success continues in the new tab; the worker reports back with nte_reviews_login.
    if (answer.ok || modal !== current) return;
    current.busy = false;
    use(answer);
  }

  function build_form(mine) {
    let { draft } = modal;
    let form = el("form", "nte-rv-form");
    let post = el("button", "nte-rv-main", modal.busy ? "Saving..." : mine ? "Update review" : "Post review");
    post.type = "submit";
    let ready = () => (post.disabled = modal?.busy || !draft.text.trim());
    let text = el("textarea");
    text.maxLength = max_text;
    text.placeholder = "How was trading with them?";
    text.setAttribute("aria-label", "Your review");
    text.value = draft.text;
    let count = el("span", "count", `${draft.text.length}/${max_text}`);
    text.addEventListener("input", () => {
      draft.text = text.value;
      count.textContent = `${text.value.length}/${max_text}`;
      ready();
    });
    // Roblox listens for single-key shortcuts on the page.
    text.addEventListener("keydown", (event) => event.key !== "Escape" && event.key !== "Tab" && event.stopPropagation());
    let row = el("div", "nte-rv-row");
    row.append(post);
    if (mine) {
      let remove = button("nte-rv-link", "Delete my review", () => confirm_click(remove, "Delete it?", () => act("delete", { id: mine.id })));
      row.append(remove);
    }
    row.append(count);
    form.append(text, row);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (draft.text.trim()) act("save", { user_id: modal.user_id, text: draft.text });
    });
    ready();
    return form;
  }

  function confirm_click(node, question, run) {
    if (node.dataset.sure) return run();
    let before = node.textContent;
    node.dataset.sure = "1";
    node.textContent = question;
    setTimeout(() => {
      delete node.dataset.sure;
      node.textContent = before;
    }, 4000);
  }

  function build_item(review, data) {
    let author_id = Number(review.author_id);
    let person = people.get(author_id);
    let username = String(person?.name || review.author || "");
    let display_name = String(person?.display_name || username);
    let profile = Number.isSafeInteger(author_id) && author_id > 0 ? `https://www.roblox.com/users/${author_id}/profile` : "";
    let item = el("li", "nte-rv-item");
    if (data.me && author_id === data.me.id) item.classList.add("mine");
    let av = el(profile ? "a" : "span", "nte-rv-av");
    if (profile) {
      av.href = profile;
      av.tabIndex = -1;
      av.setAttribute("aria-hidden", "true");
    }
    if (person?.avatar && avatar_re.test(person.avatar)) {
      let img = el("img");
      img.src = person.avatar;
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      av.append(img);
    }
    let who = el("div", "nte-rv-who");
    let names = el(profile ? "a" : "span");
    if (profile) names.href = profile;
    names.append(el("span", "dn", display_name));
    if (username && username !== display_name) names.append(el("span", "un", `(@${username})`));
    else if (username) names.append(el("span", "un", `@${username}`));
    who.append(names, el("span", "when", days_ago(review.at)));
    if (data.me && author_id !== data.me.id) {
      let report = button("nte-rv-link", "Report", () => confirm_click(report, "Report this?", () => act_report(review.id)));
      who.append(report);
    }
    let col = el("div", "nte-rv-col");
    col.append(who);
    if (review.text) {
      let text = el("p", "nte-rv-text", review.text);
      text.dir = "auto";
      col.append(text);
    }
    if (review.hidden) col.append(el("p", "nte-rv-note", "Hidden after reports. Only you can see this."));
    item.append(av, col);
    return item;
  }

  async function act_report(id) {
    let current = modal;
    await act("report", { id });
    if (modal !== current || current.error) return;
    current.note = "Thanks, we'll take a look.";
    paint_modal();
  }

  function paint_modal() {
    let { body, sum, title, data, error, note, busy, user_id } = modal;
    let owner = people.get(user_id);
    if (owner?.display_name) {
      title.textContent = `Reviews of ${owner.display_name}`;
      if (owner.name && owner.name !== owner.display_name) title.append(el("span", "nte-rv-sum", ` (@${owner.name})`));
    }
    let top = body.scrollTop;
    let parts = [];
    if (data) {
      let mine = data.me && data.reviews.find((review) => review.author_id === data.me.id);
      let own_profile = data.viewer_id === user_id;
      sum.textContent = data.count ? `${data.count} review${data.count === 1 ? "" : "s"}` : "No reviews yet";
      modal.draft ||= { text: mine?.text || "" };
      let sign = (text) => {
        let node = button("nte-rv-main", busy ? "Waiting for Roblox..." : text, sign_in);
        node.disabled = busy;
        return node;
      };
      if (!data.viewer_id) parts.push(el("p", "nte-rv-note", "Log in to Roblox to write a review."));
      else if (own_profile) {
        let foot = el("div", "nte-rv-form");
        foot.append(el("p", "nte-rv-note", "Other traders can review you here."));
        parts.push(foot);
      } else if (!data.me) {
        let methods = Array.isArray(data.sign_in) ? data.sign_in : ["roblox"];
        if (methods[0] === "outfit") parts.push(build_outfit_box(methods.includes("roblox")));
        else {
          let box = el("div", "nte-rv-form");
          box.append(el("p", "nte-rv-note", "Sign in so people know the review is really from you. We only keep your username and user ID."), sign("Sign in with Roblox"));
          parts.push(box);
        }
      } else if (!mine?.hidden) parts.push(build_form(mine));
      let list = el("ul", "nte-rv-list");
      list.append(...data.reviews.map((review) => build_item(review, data)));
      parts.push(list);
      if (data.me) {
        let account = el("div", "nte-rv-row nte-rv-account");
        let out = button("nte-rv-link", "Sign out", () => act("logout", { user_id: modal.user_id }));
        out.disabled = busy;
        account.append(el("span", "nte-rv-note", `Signed in as @${data.me.name}`), out);
        parts.push(account);
      }
    }
    if (error || note) {
      let line = el("p", error ? "nte-rv-error" : "nte-rv-note", error || note);
      line.setAttribute("role", "status");
      line.style.marginBottom = "12px";
      parts.unshift(line);
    }
    body.replaceChildren(...parts);
    body.scrollTop = top;
  }

  function option_on() {
    return new Promise((resolve) => chrome.storage.local.get([option_name], (saved) => resolve(saved?.[option_name] !== false)));
  }

  window.nte_show_trader_reviews = async (user_id) => {
    try {
      if (modal && modal.user_id !== user_id) close_modal();
      let data = (await option_on()) ? await load(user_id) : null;
      if (page_user_id() === user_id) paint_pill(user_id, data);
    } catch {}
  };

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== "nte_reviews_login" || !modal) return;
    modal.busy = false;
    if (message.ok) {
      modal.draft = null;
      refresh(true);
    } else {
      modal.error = String(message.error || "");
      paint_modal();
    }
  });
})();
