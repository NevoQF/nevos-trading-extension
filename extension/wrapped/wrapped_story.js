// Trading Wrapped: plays the slides. One slide is on screen at a time; its bar on top fills while it
// plays and moves the story on when it is full. A click or → moves on, the left quarter or ← goes back,
// holding the pointer down (or P) pauses, and every bar jumps to its slide. With reduced motion nothing
// moves on by itself.
//
// Each slide is scaled down to fit the window when it needs more room than the window has (the --fit
// variable on the slide), so no part of it is ever cut off or hidden under the top bar.
const NteWrappedStory = (() => {
  "use strict";

  const D = NteWrappedDom;
  const { el } = D;
  // A press longer than this is a hold (pause), not a click.
  const HOLD_MS = 240;
  const EXIT_MS = 240;
  const BACK_ZONE = 0.25;
  // Below this the words get too small to read: the slide scrolls instead of shrinking further.
  const MIN_FIT = 0.55;

  // A slide built to fit: returns the scale the slide's inner box needs to fit its room.
  function fit(node) {
    let inner = node?.firstElementChild;
    if (!inner) return 1;
    node.classList.remove("is-scroll");
    let style = getComputedStyle(node);
    let room_h = node.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    let room_w = node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    let content_w = Math.max(inner.offsetWidth, inner.scrollWidth);
    let scale = Math.min(1, room_h / Math.max(1, inner.offsetHeight), room_w / Math.max(1, content_w));
    if (scale < MIN_FIT) {
      node.classList.add("is-scroll");
      scale = 1;
    }
    // Scaled from the left edge, then moved right by half of what is left, so the content (overflow
    // included) is centred in the room.
    node.style.setProperty("--fit", scale < 0.999 ? scale.toFixed(4) : "1");
    node.style.setProperty("--fit-dx", `${scale < 0.999 ? ((room_w - scale * content_w) / 2).toFixed(1) : 0}px`);
    return scale;
  }

  const SHARE_ICON = ["M12 3v12", "m7 8 5-5 5 5", "M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"];

  // A small button in the slide's corner that opens the share sheet on this slide's picture. Only slides
  // that describe a picture (def.picture) and have one to show get it.
  function share_button(def, snapshot, ctx, on_share) {
    let spec = null;
    try {
      spec = def.picture?.(snapshot, ctx) || null;
    } catch {
      spec = null;
    }
    if (!spec || !on_share) return null;
    let icon = D.svg_el("svg", { class: "w-icon", width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2.2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" }, SHARE_ICON.map((d) => D.svg_el("path", { d })));
    let button = el("button", "w-slide-share", [icon, el("span", "", "Share")]);
    button.type = "button";
    button.setAttribute("aria-label", `Share this slide: ${def.title}`);
    button.addEventListener("click", () => on_share(def.key));
    return button;
  }

  // options: { host, segments, slides, ctx, nav: { prev, next }, on_slide(key, index), on_pause(paused), on_share(key) }
  function create(options) {
    let { host, segments, ctx, nav } = options;
    // Slides the user has nothing for are left out up front; ones that depend on trades still being
    // read stay in and are skipped when their turn comes with nothing to show. may_show(ctx) leaves out a
    // late slide that can't show at all (Robux for a past year).
    let first = ctx.snapshot();
    let defs = options.slides.filter((def) => (def.needs_details ? def.may_show?.(ctx) !== false : build(def, first)));
    let index = -1;
    let current = null;
    let timer = null;
    let paused_by = new Set();
    let active = false;
    let press = null;

    // A slide that throws while it is built is left out like one with nothing to show; the error is
    // thrown again on its own, so it is still reported but cannot stop the story.
    function build(def, snapshot) {
      try {
        return def.build(snapshot, ctx);
      } catch (err) {
        setTimeout(() => {
          throw err;
        });
        return null;
      }
    }

    let fills = [];
    let bars = defs.map((def, i) => {
      let fill = el("span", "w-seg-fill");
      fills.push(fill);
      let bar = el("button", "w-seg", el("span", "w-seg-track", fill));
      bar.type = "button";
      bar.title = def.title;
      bar.setAttribute("aria-label", `${def.title}, slide ${i + 1} of ${defs.length}`);
      bar.addEventListener("click", () => go_to(i));
      return bar;
    });
    segments.replaceChildren(...bars);

    // Refits the slide on screen when the window or the slide's own content changes size.
    let observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => current && fit(current.node)) : null;
    let bar = document.getElementById("w-chrome");
    observer?.observe(host);
    document.fonts?.ready.then(() => current && fit(current.node));

    // The window, the top bar (its height is the slide's top padding) and the slide's own content.
    function watch(node) {
      if (!observer) return;
      observer.disconnect();
      observer.observe(host);
      if (bar) observer.observe(bar);
      observer.observe(node.firstElementChild);
    }

    function apply_pause() {
      let paused = paused_by.size > 0;
      if (timer) paused ? timer.pause() : timer.play();
      host.classList.toggle("is-paused", paused);
      options.on_pause?.(paused_by.has("user"));
    }

    function set_pause(reason, on) {
      if (on) paused_by.add(reason);
      else paused_by.delete(reason);
      apply_pause();
    }

    function stop_timer() {
      if (!timer) return;
      timer.onfinish = null;
      timer.cancel();
      timer = null;
    }

    function mark_bars() {
      bars.forEach((bar, i) => {
        bar.classList.toggle("is-done", i < index);
        bar.classList.toggle("is-now", i === index);
        if (i === index) bar.setAttribute("aria-current", "step");
        else bar.removeAttribute("aria-current");
      });
      if (nav) {
        // A focused arrow that is about to disappear hands the focus to the other one.
        let lost = (nav.prev.contains(document.activeElement) && index <= 0) || (nav.next.contains(document.activeElement) && index >= defs.length - 1);
        nav.prev.hidden = index <= 0;
        nav.next.hidden = index >= defs.length - 1;
        if (lost) (nav.prev.hidden ? nav.next : nav.prev).focus({ preventScroll: true });
      }
    }

    function start_timer(ms) {
      stop_timer();
      // The last slide waits for the reader; so does every slide when motion is reduced.
      if (!(ms > 0) || D.reduced_motion()) return;
      timer = fills[index].animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], { duration: ms, easing: "linear", fill: "forwards" });
      timer.onfinish = () => go(1);
      if (paused_by.size) timer.pause();
    }

    function leave(old) {
      if (!old) return;
      if (D.reduced_motion()) return old.node.remove();
      old.node.classList.add("is-leaving");
      let exit = old.node.animate([{ opacity: 1, transform: "none", filter: "blur(0)" }, { opacity: 0, transform: "translateY(-14px)", filter: "blur(6px)" }], {
        duration: EXIT_MS,
        easing: "ease-in",
        fill: "forwards",
      });
      exit.onfinish = () => old.node.remove();
    }

    function set_hues(hues) {
      let style = document.body.style;
      style.setProperty("--w-a", hues[0]);
      style.setProperty("--w-b", hues[1]);
      style.setProperty("--w-c", hues[2]);
    }

    // Shows slide i, or the nearest one after it in the given direction that has something to show.
    // A slide that asks the reader something first (made.waits) starts its clock once it is answered.
    function show(i, direction) {
      let snapshot = ctx.snapshot();
      let made = null;
      while (i >= 0 && i < defs.length && !(made = build(defs[i], snapshot))) i += direction;
      if (!made) return false;
      stop_timer();
      leave(current);
      index = i;
      current = made;
      let share = share_button(defs[i], snapshot, ctx, options.on_share);
      if (share) made.node.append(share);
      host.append(made.node);
      fit(made.node);
      watch(made.node);
      ctx.images.fill(made.node);
      set_hues(defs[i].hues);
      mark_bars();
      made.enter();
      let ms = defs[i].ms;
      if (made.waits) {
        made.waiting = true;
        made.waits(() => {
          made.waiting = false;
          if (current === made) start_timer(ms);
        });
      } else start_timer(ms);
      options.on_slide?.(defs[i].key, i, defs.length);
      return true;
    }

    function go(direction) {
      if (!active) return;
      show(index + direction, direction);
    }

    function go_to(i) {
      if (!active || i === index) return;
      show(i, i > index ? 1 : -1);
    }

    // The slide on screen was built from trades still being read: build it again with all of them.
    // A slide still waiting for the reader's answer is left alone.
    function refresh() {
      if (!active || index < 0 || !defs[index].needs_details || current?.waiting) return;
      show(index, 1);
    }

    function on_pointer_down(event) {
      // One pointer at a time: a second finger is ignored.
      if (event.button > 0 || !event.isPrimary || press || event.target.closest("button, a")) return;
      press = { at: performance.now(), x: event.clientX, held: false };
      press.hold = setTimeout(() => {
        press.held = true;
        set_pause("hold", true);
      }, HOLD_MS);
    }

    function on_pointer_up(event) {
      if (!press) return;
      clearTimeout(press.hold);
      let was = press;
      press = null;
      if (was.held) return set_pause("hold", false);
      if (event.type !== "pointerup") return;
      let box = host.getBoundingClientRect();
      let direction = (event.clientX - box.left) / box.width < BACK_ZONE ? -1 : 1;
      // A slide can keep a forward tap for itself (the item quiz points at its choices first).
      if (direction > 0 && current?.on_tap?.(event)) return;
      go(direction);
    }

    function on_key(event) {
      if (!active || event.altKey || event.ctrlKey || event.metaKey) return;
      // A dialog over the story (the share sheet) has the keyboard.
      if (document.querySelector("dialog[open]")) return;
      // Space and Enter belong to a focused button; the arrows always move the story.
      let on_control = !!event.target.closest?.("button, a, input");
      if (event.key === "ArrowRight") go(1);
      else if (event.key === "ArrowLeft") go(-1);
      else if (event.key === "p" || event.key === "P") toggle_pause();
      else if (current?.on_key?.(event)) {
        // The slide used the key (a quiz answer).
      } else if (on_control) return;
      else if (event.key === " " || event.key === "Enter") go(1);
      else return;
      event.preventDefault();
    }

    function on_visibility() {
      set_pause("hidden", document.hidden);
    }

    function toggle_pause() {
      set_pause("user", !paused_by.has("user"));
    }

    // Away from the story (the recap is up): the slide stays, the clock stops, keys go elsewhere.
    function set_active(on) {
      active = on;
      set_pause("away", !on);
    }

    function start(at = 0) {
      active = true;
      paused_by.clear();
      if (document.hidden) paused_by.add("hidden");
      if (!show(at, 1)) show(at, -1);
      apply_pause();
    }

    function destroy() {
      active = false;
      stop_timer();
      clearTimeout(press?.hold);
      observer?.disconnect();
      host.removeEventListener("pointerdown", on_pointer_down);
      host.removeEventListener("pointerup", on_pointer_up);
      host.removeEventListener("pointercancel", on_pointer_up);
      host.removeEventListener("pointerleave", on_pointer_up);
      document.removeEventListener("keydown", on_key);
      document.removeEventListener("visibilitychange", on_visibility);
      host.replaceChildren();
      segments.replaceChildren();
    }

    host.addEventListener("pointerdown", on_pointer_down);
    host.addEventListener("pointerup", on_pointer_up);
    host.addEventListener("pointercancel", on_pointer_up);
    host.addEventListener("pointerleave", on_pointer_up);
    document.addEventListener("keydown", on_key);
    document.addEventListener("visibilitychange", on_visibility);

    return {
      start,
      next: () => go(1),
      prev: () => go(-1),
      go_to,
      refresh,
      toggle_pause,
      hold: set_pause,
      set_active,
      destroy,
      key: () => (index >= 0 ? defs[index].key : ""),
      def: () => (index >= 0 ? defs[index] : null),
      keys: () => defs.map((def) => def.key),
    };
  }

  return { create, fit };
})();
