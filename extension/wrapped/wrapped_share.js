// Trading Wrapped: the share sheet. Three things to share: the year (the trader card), the slide on
// screen, or a head-to-head with a friend. Each comes in a few shapes; the picture (or a text version) is
// copied in one click, ready to paste into Discord or anywhere else. Ctrl+C (⌘C) copies too.
const NteWrappedShare = (() => {
  "use strict";

  const D = NteWrappedDom;
  const { el } = D;
  const FORMATS = {
    wide: { label: "Wide", hint: "Discord, X" },
    tall: { label: "Card", hint: "Posts" },
    story: { label: "Story", hint: "Instagram, TikTok" },
  };
  const SUBJECT_FORMATS = { year: ["wide", "tall", "story"], slide: ["wide", "story"], compare: ["wide", "story"] };
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.userAgentData?.platform || navigator.platform || "");
  const COPY_KEYS = IS_MAC ? "⌘C" : "Ctrl+C";
  const PASTE_KEYS = IS_MAC ? "⌘V" : "Ctrl+V";
  const COMPARE_ERRORS = {
    bad_name: "Type a Roblox username: 3 to 20 letters, numbers or _.",
    not_found: "No Roblox user goes by that name.",
    network: "Couldn't reach Roblox. Try again in a moment.",
  };

  let sheet = null;

  const can_copy_image = () => typeof ClipboardItem === "function" && !!navigator.clipboard?.write;

  function say(text) {
    sheet.status.textContent = text;
  }

  function build_sheet() {
    let dialog = el("dialog", "w-share");
    dialog.setAttribute("aria-labelledby", "w-share-title");
    let title = el("h2", "w-share-title", "Share your year");
    title.id = "w-share-title";
    let close = D.button("w-share-close", "×");
    close.setAttribute("aria-label", "Close");
    let subjects = ["year", "slide", "compare"].map((key) => {
      let button = D.button("w-share-subject", key === "year" ? "Your year" : key === "slide" ? "This slide" : "Compare");
      button.dataset.subject = key;
      return button;
    });
    let formats = Object.entries(FORMATS).map(([key, format]) => {
      let button = D.button("w-share-format", [el("b", "", format.label), el("span", "", format.hint)]);
      button.dataset.format = key;
      return button;
    });
    let friend_input = el("input", "w-share-input");
    friend_input.type = "text";
    friend_input.placeholder = "Their Roblox username";
    friend_input.autocomplete = "off";
    friend_input.spellcheck = false;
    friend_input.maxLength = 20;
    friend_input.setAttribute("aria-label", "Roblox username to compare with");
    let friend_go = D.button("w-btn", "Compare");
    // A submit button, so a click and Enter in the box both look the name up.
    friend_go.type = "submit";
    let friend_row = el("form", "w-share-friend", [friend_input, friend_go]);
    friend_row.hidden = true;
    let img = el("img", "w-share-img");
    img.alt = "";
    img.draggable = false;
    let wait = el("span", "w-share-wait", "Drawing your picture…");
    let frame = el("div", "w-share-frame", [img, wait]);
    let copy_btn = D.button("w-btn", "Copy image");
    let save_btn = D.button("w-btn w-btn-quiet", "Save");
    let text_btn = D.button("w-btn w-btn-quiet", "Copy text");
    let status = el("p", "w-share-status");
    status.setAttribute("aria-live", "polite");
    let note = el("p", "w-share-note");
    note.hidden = true;
    let tip = el("p", "w-share-tip", can_copy_image() ? `${COPY_KEYS} copies the picture too. Paste it into Discord with ${PASTE_KEYS}.` : "This browser can't copy pictures: save it, then drop it into Discord.");
    copy_btn.hidden = !can_copy_image();
    dialog.append(
      el("div", "w-share-panel", [
        el("header", "w-share-head", [title, close]),
        el("div", "w-share-subjects", subjects),
        friend_row,
        el("div", "w-share-formats", formats),
        note,
        frame,
        el("div", "w-share-actions", [copy_btn, save_btn, text_btn]),
        status,
        tip,
      ]),
    );
    document.body.append(dialog);
    let made = {
      dialog,
      title,
      img,
      wait,
      frame,
      subjects,
      formats,
      friend_row,
      friend_input,
      friend_go,
      status,
      note,
      copy_btn,
      subject: "year",
      slide: null,
      friend: null,
      format: { year: "wide", slide: "wide", compare: "wide" },
      blob: null,
      pending: null,
      failed: false,
      url: "",
      token: 0,
      ctx: null,
      on_close: null,
      press_on_backdrop: false,
    };
    close.addEventListener("click", () => dialog.close());
    // A click on the dimmed backdrop (the dialog element itself, outside the panel) closes it, but only
    // when the press started there too: a drag out of the panel is not a click outside.
    dialog.addEventListener("pointerdown", (event) => (made.press_on_backdrop = event.target === dialog));
    dialog.addEventListener("click", (event) => event.target === dialog && made.press_on_backdrop && dialog.close());
    dialog.addEventListener("close", () => made.on_close?.());
    dialog.addEventListener("keydown", on_key);
    for (let button of subjects) button.addEventListener("click", () => pick_subject(button.dataset.subject));
    for (let button of formats) button.addEventListener("click", () => pick_format(button.dataset.format));
    friend_row.addEventListener("submit", (event) => {
      event.preventDefault();
      void load_friend();
    });
    copy_btn.addEventListener("click", copy_image);
    save_btn.addEventListener("click", save_image);
    text_btn.addEventListener("click", copy_text);
    return made;
  }

  function on_key(event) {
    let copy_combo = (event.ctrlKey || event.metaKey) && !event.altKey && (event.key === "c" || event.key === "C");
    // Text selected inside the sheet, or typing in the username box, copies as text; anything else, the picture.
    let selection = window.getSelection?.();
    let text_selected = !!selection && String(selection) !== "" && sheet.dialog.contains(selection.anchorNode);
    let typing = event.target === sheet.friend_input && sheet.friend_input.selectionStart !== sheet.friend_input.selectionEnd;
    if (!copy_combo || text_selected || typing || !can_copy_image() || !sheet.blob) return;
    event.preventDefault();
    copy_image();
  }

  const subject_group = () => (sheet.subject === "year" || sheet.subject === "compare" ? sheet.subject : "slide");

  function paint_controls() {
    let group = subject_group();
    sheet.title.textContent = group === "year" ? "Share your year" : group === "compare" ? "Compare with a friend" : `Share: ${sheet.slide?.title || "this slide"}`;
    for (let button of sheet.subjects) {
      let key = button.dataset.subject;
      button.hidden = key === "slide" && !sheet.slide;
      button.setAttribute("aria-pressed", String(key === group));
    }
    let allowed = SUBJECT_FORMATS[group];
    if (!allowed.includes(sheet.format[group])) sheet.format[group] = allowed[0];
    for (let button of sheet.formats) {
      button.hidden = !allowed.includes(button.dataset.format);
      button.setAttribute("aria-pressed", String(button.dataset.format === sheet.format[group]));
    }
    sheet.frame.dataset.format = sheet.format[group];
    sheet.friend_row.hidden = group !== "compare";
  }

  function pick_subject(key) {
    sheet.subject = key === "slide" ? sheet.slide?.key || "year" : key;
    paint_controls();
    render();
    if (key === "compare" && !sheet.friend) sheet.friend_input.focus({ preventScroll: true });
  }

  function pick_format(key) {
    sheet.format[subject_group()] = key;
    paint_controls();
    render();
  }

  // While trades are still being read, or the item values haven't loaded, the numbers are not final yet;
  // the sheet says so and draws the picture again when they are.
  function paint_note(snapshot) {
    let { done, total } = snapshot.stats.read;
    let notes = [];
    if (subject_group() !== "compare") {
      if (done < total) notes.push(`Still reading your trades: ${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}. Some numbers will change; the picture updates itself when it's done.`);
      if (snapshot.stats.by_rap) notes.push(`${NteWrappedSlides.RAP_NOTE} The picture updates itself when they load.`);
    }
    sheet.note.hidden = !notes.length;
    if (notes.length) sheet.note.textContent = notes.join(" ");
  }

  // The picture for the subject and shape picked, or null when there is nothing to draw yet.
  function make_picture(snapshot) {
    let ctx = sheet.ctx;
    let group = subject_group();
    let format = sheet.format[group];
    if (group === "year") return NteWrappedCard.picture_blob(snapshot, ctx, format);
    if (group === "compare") return sheet.friend ? NteWrappedPictures.compare_blob(ctx.me_person(), sheet.friend, ctx, format) : null;
    let spec = sheet.slide?.picture?.(snapshot, ctx);
    if (!spec) return null;
    return NteWrappedPictures.slide_blob({ ...spec, hues: spec.hues || sheet.slide.hues.slice(0, 2) }, snapshot, ctx, format);
  }

  // Draws the picture. A newer draw wins over one still running.
  function render() {
    let token = ++sheet.token;
    sheet.blob = null;
    sheet.failed = false;
    say("");
    let snapshot = sheet.ctx.snapshot();
    paint_note(snapshot);
    let job = null;
    try {
      job = make_picture(snapshot);
    } catch {
      job = Promise.reject(new Error("no picture"));
    }
    sheet.pending = job;
    sheet.frame.classList.toggle("is-empty", !job);
    sheet.frame.classList.toggle("is-drawing", !!job);
    sheet.wait.textContent = job ? "Drawing your picture…" : "Type a username above to compare your year with theirs.";
    if (!job) {
      sheet.img.removeAttribute("src");
      return;
    }
    job.then(
      (blob) => {
        if (token !== sheet.token) return;
        sheet.blob = blob;
        if (sheet.url) URL.revokeObjectURL(sheet.url);
        sheet.url = URL.createObjectURL(blob);
        sheet.img.src = sheet.url;
        sheet.frame.classList.remove("is-drawing");
      },
      () => {
        if (token !== sheet.token) return;
        sheet.failed = true;
        sheet.frame.classList.remove("is-drawing");
        sheet.img.removeAttribute("src");
        say("The picture could not be drawn in this browser.");
      },
    );
  }

  async function load_friend() {
    let query = sheet.friend_input.value.trim().replace(/^@/, "");
    if (!/^(\d{1,15}|[A-Za-z0-9_]{3,20})$/.test(query)) return say(COMPARE_ERRORS.bad_name);
    sheet.friend_go.disabled = true;
    say(`Looking up ${query}…`);
    let res = await sheet.ctx.compare(query).catch(() => ({ ok: false, error: "network" }));
    sheet.friend_go.disabled = false;
    if (!res?.ok) return say(COMPARE_ERRORS[res?.error] || COMPARE_ERRORS.network);
    if (res.person.id === sheet.ctx.me.id) return say("That's you. Pick someone else.");
    sheet.friend = res.person;
    if (subject_group() === "compare") render();
    if (!res.person.journey) say(`${res.person.name} has no Rolimons history for ${sheet.ctx.year}, so only you have a line.`);
  }

  function file_name() {
    let group = subject_group();
    let format = sheet.format[group];
    let parts = ["trading-wrapped", String(sheet.ctx.year)];
    if (group === "compare") parts.push("vs", String(sheet.friend?.name || "friend").replace(/[^A-Za-z0-9_]/g, ""));
    else if (group === "slide") parts.push(sheet.slide.key);
    if (format !== "wide") parts.push(format === "tall" ? "card" : format);
    return `${parts.join("-")}.png`;
  }

  async function copy_image() {
    if (!sheet.pending) return say(subject_group() === "compare" ? "Pick someone to compare with first." : "There's nothing to copy yet.");
    if (sheet.failed) return say("The picture could not be drawn in this browser.");
    try {
      // The picture or its promise goes in straight away, inside the click, as some browsers insist.
      await navigator.clipboard.write([new ClipboardItem({ "image/png": sheet.blob || sheet.pending })]);
      say(`Copied. Paste it into Discord with ${PASTE_KEYS}.`);
    } catch {
      say("Copying wasn't allowed here. Use Save instead.");
    }
  }

  async function save_image() {
    if (!sheet.pending) return say(subject_group() === "compare" ? "Pick someone to compare with first." : "There's nothing to save yet.");
    // The name is taken now: the shape may change while the picture is still being drawn.
    let name = file_name();
    try {
      let blob = sheet.blob || (await sheet.pending);
      let url = URL.createObjectURL(blob);
      let link = el("a");
      link.href = url;
      link.download = name;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      say("Saved to your downloads.");
    } catch {
      say("The picture could not be saved.");
    }
  }

  function share_text() {
    let ctx = sheet.ctx;
    let snapshot = ctx.snapshot();
    let group = subject_group();
    if (group === "year") return NteWrappedCard.share_text(snapshot, ctx);
    if (group === "compare") return sheet.friend ? NteWrappedPictures.compare_text(ctx.me_person(), sheet.friend, ctx) : "";
    let spec = sheet.slide?.picture?.(snapshot, ctx);
    return spec ? NteWrappedPictures.slide_text(spec, ctx) : "";
  }

  async function copy_text() {
    let text = share_text();
    if (!text) return say("Pick someone to compare with first.");
    try {
      await navigator.clipboard.writeText(text);
      say("Text copied. Paste it anywhere.");
    } catch {
      say("Copying wasn't allowed here.");
    }
  }

  // options: { subject: "year" | slide key | "compare", slide: the slide's definition (for "This slide"),
  // on_close }. on_close runs when the sheet is closed, however that happens.
  function open(ctx, options = {}) {
    sheet = sheet || build_sheet();
    sheet.ctx = ctx;
    sheet.on_close = options.on_close || null;
    sheet.slide = options.slide?.picture ? options.slide : null;
    sheet.subject = options.subject === "compare" || (sheet.slide && options.subject === sheet.slide.key) ? options.subject : "year";
    if (!sheet.dialog.open) sheet.dialog.showModal();
    paint_controls();
    render();
    sheet.copy_btn.focus({ preventScroll: true });
  }

  // Draws the open sheet's picture again (the read finished while it was open).
  function refresh() {
    if (sheet?.dialog.open) render();
  }

  return { open, refresh, FORMATS };
})();
