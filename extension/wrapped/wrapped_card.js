// Trading Wrapped: the trader card and the pictures to share. One set of facts feeds the card on the
// page (which tilts and catches light under the pointer), the pictures drawn on a canvas (a wide one for
// Discord and X, a tall card for stories) and the text version.
const NteWrappedCard = (() => {
  "use strict";

  const D = NteWrappedDom;
  const { el, svg_el, full, short, signed, signed_percent } = D;
  const FONT = '"Mona Sans", "Plus Jakarta Sans", "Segoe UI", sans-serif';
  const PICTURE = { width: 1200, height: 1500, inset: 44, radius: 64, pad: 96 };
  // 16:9: the shape Discord and X show largest in a chat or a feed.
  const WIDE = { width: 1600, height: 900, inset: 28, radius: 52, pad: 92 };
  const SITE = "nevos-extension.com";
  const INK = "#f5f3ff";
  const SOFT = "rgba(245, 243, 255, 0.66)";
  const WIN = "#36e3a2";
  const LOSS = "#ff5a7d";
  const TILT_MAX_DEG = 9;
  // Share of the gap to the target the card covers each frame: a soft spring without the wobble.
  const TILT_FOLLOW = 0.14;
  // One hue pair per trader type, shared by the card, its picture and the reveal slide.
  const TONES = {
    selective: ["#ffc24d", "#ff8a5c"],
    sharp: ["#36e3a2", "#4db5ff"],
    upgrader: ["#4db5ff", "#8f7bff"],
    downgrader: ["#d16bff", "#ff5a7d"],
    regular: ["#ff8a5c", "#d16bff"],
    night_owl: ["#6a7dff", "#d16bff"],
    marathoner: ["#36e3a2", "#ffc24d"],
    flipper: ["#ff5a7d", "#ffc24d"],
    steady: ["#8f7bff", "#4db5ff"],
  };
  const MIN_DECIDED_FOR_RATE = 5;

  function tone_of(stats) {
    return TONES[stats.archetype?.key] || TONES.steady;
  }

  // The four numbers on the card. Value growth comes from Rolimons when the user has a history there.
  function card_facts(snapshot) {
    let { stats, journey } = snapshot;
    let decided = stats.outcomes.wins + stats.outcomes.losses;
    let value_fact = journey
      ? { label: "Value this year", text: journey.pct === null ? signed(journey.delta) : signed_percent(journey.pct), tone: journey.delta >= 0 ? "up" : "down" }
      : { label: `Net ${D.at_values(stats)}`, text: signed(stats.value.net), tone: stats.value.net >= 0 ? "up" : "down" };
    let rate_fact =
      decided >= MIN_DECIDED_FOR_RATE
        ? { label: "Win rate", text: `${Math.round(stats.outcomes.win_rate * 100)}%` }
        : { label: "Days trading", text: full(stats.days.active) };
    return [{ label: "Trades", text: full(stats.count) }, { label: "People", text: full(stats.partners.count) }, value_fact, rate_fact];
  }

  // Guilloché: the woven line pattern of banknotes and certificates. Each line is a circle whose
  // radius swells and shrinks a few times around; shifting the phase weaves them.
  function rosette_points(radius, swell, lobes, phase, steps) {
    let points = [];
    for (let i = 0; i <= steps; i++) {
      let angle = (i / steps) * Math.PI * 2;
      let r = radius + swell * Math.sin(lobes * angle + phase);
      points.push([Math.cos(angle) * r, Math.sin(angle) * r]);
    }
    return points;
  }

  const ROSETTE = { radius: 150, steps: 240 };
  // The year's signature drawn the same way: the six-sided shape of how the user trades, repeated smaller
  // and slightly turned, as fine lines. inner: the smallest copy; floor: how far in a zero score reaches.
  const SIG = { radius: 150, lines: 14, inner: 0.3, floor: 0.28, twist: 0.35, steps: 20 };
  // 9:16, the shape of a phone screen: Instagram and TikTok stories, Discord on a phone.
  const STORY = { width: 1080, height: 1920, inset: 36, radius: 64, pad: 84 };

  // The rosette is drawn from the year's own numbers (people, active days, win rate, user id), so two
  // traders almost never share one.
  function rosette_shape(snapshot, ctx) {
    let { stats } = snapshot;
    return {
      lines: 10 + (stats.partners.count % 7),
      lobes: 5 + (stats.days.active % 8),
      swell: 16 + Math.round((stats.outcomes.win_rate || 0.5) * 22),
      turn: (((Number(ctx.me.id) || 0) % 360) * Math.PI) / 180,
    };
  }

  function rosette_lines(shape) {
    return Array.from({ length: shape.lines }, (_, i) =>
      rosette_points(ROSETTE.radius, shape.swell, shape.lobes, (i / shape.lines) * Math.PI * 2 + shape.turn, ROSETTE.steps),
    );
  }

  // Points along a closed curve through the corners (Catmull-Rom), so the shape reads as a woven line.
  function smooth_closed(corners, steps) {
    let points = [];
    let n = corners.length;
    for (let i = 0; i < n; i++) {
      let [p0, p1, p2, p3] = [corners[(i - 1 + n) % n], corners[i], corners[(i + 1) % n], corners[(i + 2) % n]];
      for (let s = 0; s < steps; s++) {
        let t = s / steps;
        let t2 = t * t;
        let t3 = t2 * t;
        let at = (k) => 0.5 * (2 * p1[k] + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3);
        points.push([at(0), at(1)]);
      }
    }
    points.push(points[0]);
    return points;
  }

  function signature_lines(axes) {
    let list = Array.isArray(axes) && axes.length >= 3 ? axes : [];
    return Array.from({ length: list.length ? SIG.lines : 0 }, (_, k) => {
      let scale = SIG.inner + (1 - SIG.inner) * ((k + 1) / SIG.lines);
      let turn = ((k / SIG.lines) - 0.5) * SIG.twist;
      let corners = list.map((axis, i) => {
        let angle = (i / list.length) * Math.PI * 2 - Math.PI / 2 + turn;
        let reach = SIG.radius * scale * (SIG.floor + (1 - SIG.floor) * Math.min(1, Math.max(0, Number(axis.score) || 0)));
        return [Math.cos(angle) * reach, Math.sin(angle) * reach];
      });
      return smooth_closed(corners, SIG.steps);
    });
  }

  function lines_svg(lines, half) {
    let paths = lines.map((points) => svg_el("path", { d: points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ") + "Z" }));
    return svg_el("svg", { class: "w-rosette", viewBox: `${-half} ${-half} ${half * 2} ${half * 2}`, "aria-hidden": "true" }, paths);
  }

  function signature_svg(axes) {
    return lines_svg(signature_lines(axes), SIG.radius + 8);
  }

  function rosette_svg(shape) {
    let size = (ROSETTE.radius + shape.swell + 4) * 2;
    let paths = rosette_lines(shape).map((points) =>
      svg_el("path", { d: points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ") + "Z" }),
    );
    return svg_el("svg", { class: "w-rosette", viewBox: `${-size / 2} ${-size / 2} ${size} ${size}`, "aria-hidden": "true" }, paths);
  }

  function fact_cell(fact) {
    return el("div", "w-card-fact", [el("dt", "", fact.label), el("dd", fact.tone ? `is-${fact.tone}` : "", fact.text)]);
  }

  function item_strip(stats) {
    let top = stats.items.top[0];
    if (!top) return null;
    return el("div", "w-card-item", [
      el("span", "w-card-item-art", D.item_thumb(top)),
      el("span", "w-card-item-copy", [el("span", "w-card-label", "Item of the year"), el("span", "w-card-item-name", top.name || "Item")]),
      el("span", "w-card-item-times", `×${full(top.times)}`),
    ]);
  }

  function front_face(snapshot, ctx) {
    let { stats } = snapshot;
    let rank = snapshot.rolimons?.rank;
    return el("div", "w-card-face w-card-front", [
      el("div", "w-card-top", [el("span", "", "Trading Wrapped"), el("span", "", String(ctx.year))]),
      el("div", "w-card-hero", [signature_svg(snapshot.signature), D.thumb("Bust", ctx.me.id, "w-card-avatar w-bust")]),
      el("div", "w-card-id", [el("p", "w-card-name", ctx.me.name), el("p", "w-card-type", stats.archetype?.title || "")]),
      el("dl", "w-card-facts", card_facts(snapshot).map(fact_cell)),
      item_strip(stats),
      el("div", "w-card-foot", [el("span", "", SITE), rank > 0 ? el("span", "", `Rolimons rank #${full(rank)}`) : null]),
      el("div", "w-card-foil"),
    ]);
  }

  function back_face(ctx, shape) {
    return el("div", "w-card-face w-card-back", [rosette_svg(shape), el("span", "w-card-back-year", String(ctx.year)), el("span", "w-card-back-name", "Trading Wrapped")]);
  }

  // Leans the card towards the pointer and moves the foil with it.
  function attach_tilt(wrap, tilt) {
    if (D.reduced_motion()) return;
    let target = { x: 0, y: 0 };
    let now = { x: 0, y: 0 };
    let frame = 0;
    let step = () => {
      now.x += (target.x - now.x) * TILT_FOLLOW;
      now.y += (target.y - now.y) * TILT_FOLLOW;
      tilt.style.transform = `rotateX(${(-now.y * TILT_MAX_DEG).toFixed(2)}deg) rotateY(${(now.x * TILT_MAX_DEG).toFixed(2)}deg)`;
      tilt.style.setProperty("--foil-x", `${(50 + now.x * 40).toFixed(1)}%`);
      tilt.style.setProperty("--foil-y", `${(50 + now.y * 40).toFixed(1)}%`);
      let settled = Math.abs(target.x - now.x) < 0.002 && Math.abs(target.y - now.y) < 0.002;
      frame = settled || !tilt.isConnected ? 0 : requestAnimationFrame(step);
    };
    let aim = (x, y) => {
      target = { x, y };
      if (!frame) frame = requestAnimationFrame(step);
    };
    wrap.addEventListener("pointermove", (event) => {
      let box = wrap.getBoundingClientRect();
      aim(((event.clientX - box.left) / box.width - 0.5) * 2, ((event.clientY - box.top) / box.height - 0.5) * 2);
    });
    wrap.addEventListener("pointerleave", () => aim(0, 0));
  }

  // options.face_down: the card starts on its back; reveal() turns it over.
  function build(snapshot, ctx, options = {}) {
    let [hue_a, hue_b] = tone_of(snapshot.stats);
    let shape = rosette_shape(snapshot, ctx);
    let card = el("div", `w-card${options.face_down ? " is-back" : ""}`, [front_face(snapshot, ctx), back_face(ctx, shape)]);
    let tilt = el("div", "w-card-tilt", card);
    let wrap = el("div", "w-card-wrap", tilt);
    wrap.style.setProperty("--card-a", hue_a);
    wrap.style.setProperty("--card-b", hue_b);
    wrap.setAttribute("role", "img");
    wrap.setAttribute("aria-label", `Trader card for ${ctx.me.name}: ${full(snapshot.stats.count)} trades in ${ctx.year}, ${snapshot.stats.archetype?.title || ""}.`);
    attach_tilt(wrap, tilt);
    return { node: wrap, reveal: () => card.classList.remove("is-back") };
  }

  // ---- the picture ----------------------------------------------------------------------------------
  function set_font(g, size, weight, stretch) {
    g.font = `${weight} ${stretch || "normal"} ${size}px ${FONT}`;
  }

  // Cuts text with an ellipsis so it fits max_width in the current font.
  function fit_text(g, text, max_width) {
    let value = String(text || "");
    if (g.measureText(value).width <= max_width) return value;
    while (value.length > 1 && g.measureText(`${value}…`).width > max_width) value = value.slice(0, -1);
    return `${value.trimEnd()}…`;
  }

  function load_image(url) {
    return new Promise((resolve) => {
      if (!url) return resolve(null);
      let img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }

  function round_rect(g, x, y, width, height, radius) {
    g.beginPath();
    g.roundRect(x, y, width, height, radius);
  }

  function glow(g, x, y, radius, colour, alpha) {
    let gradient = g.createRadialGradient(x, y, 0, x, y, radius);
    gradient.addColorStop(0, colour);
    gradient.addColorStop(1, "rgba(0, 0, 0, 0)");
    g.globalAlpha = alpha;
    g.fillStyle = gradient;
    g.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    g.globalAlpha = 1;
  }

  // The bust ends in a flat cut at the chest: fade its lower edge out, as the card on the page does.
  function faded_bust(image, size) {
    let canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    let g = canvas.getContext("2d");
    g.drawImage(image, 0, 0, size, size);
    let fade = g.createLinearGradient(0, size * 0.72, 0, size * 0.98);
    fade.addColorStop(0, "rgba(0, 0, 0, 1)");
    fade.addColorStop(1, "rgba(0, 0, 0, 0)");
    // Keeps the picture where the gradient is solid (everything above the fade) and thins it out below.
    g.globalCompositeOperation = "destination-in";
    g.fillStyle = fade;
    g.fillRect(0, 0, size, size);
    return canvas;
  }

  function draw_backdrop(g, hues) {
    let { width, height, inset, radius } = PICTURE;
    g.fillStyle = "#06060b";
    g.fillRect(0, 0, width, height);
    glow(g, 180, 200, 760, hues[0], 0.5);
    glow(g, width - 120, height - 260, 820, hues[1], 0.42);
    round_rect(g, inset, inset, width - inset * 2, height - inset * 2, radius);
    g.fillStyle = "rgba(9, 8, 16, 0.82)";
    g.fill();
    let edge = g.createLinearGradient(inset, inset, width - inset, height - inset);
    edge.addColorStop(0, hues[0]);
    edge.addColorStop(0.5, "rgba(255, 255, 255, 0.55)");
    edge.addColorStop(1, hues[1]);
    g.lineWidth = 3;
    g.strokeStyle = edge;
    g.stroke();
  }

  function draw_lines(g, cx, cy, scale, colour, lines, alpha = 0.34) {
    g.save();
    g.translate(cx, cy);
    g.scale(scale, scale);
    g.lineWidth = 1 / scale;
    g.strokeStyle = colour;
    g.globalAlpha = alpha;
    for (let points of lines) {
      g.beginPath();
      points.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.closePath();
      g.stroke();
    }
    g.restore();
  }

  function draw_signature(g, cx, cy, scale, colour, axes) {
    draw_lines(g, cx, cy, scale, colour, signature_lines(axes), 0.42);
  }

  function draw_header(g, ctx) {
    let { width, pad } = PICTURE;
    set_font(g, 30, 650, "condensed");
    g.letterSpacing = "5px";
    g.fillStyle = "rgba(245, 243, 255, 0.72)";
    g.fillText("TRADING WRAPPED", pad, 142);
    g.textAlign = "right";
    g.fillText(String(ctx.year), width - pad, 142);
    g.textAlign = "left";
    g.letterSpacing = "0px";
  }

  function draw_identity(g, snapshot, ctx, hues) {
    let { width, pad } = PICTURE;
    g.textAlign = "center";
    set_font(g, 92, 800, "expanded");
    g.fillStyle = "#f5f3ff";
    g.fillText(fit_text(g, ctx.me.name, width - pad * 2), width / 2, 800);
    let title = snapshot.stats.archetype?.title || "";
    set_font(g, 50, 700, "normal");
    let title_width = g.measureText(title).width;
    let foil = g.createLinearGradient(width / 2 - title_width / 2, 0, width / 2 + title_width / 2, 0);
    foil.addColorStop(0, hues[0]);
    foil.addColorStop(1, hues[1]);
    g.fillStyle = foil;
    g.fillText(title, width / 2, 872);
    g.textAlign = "left";
  }

  function draw_facts(g, snapshot) {
    let { width, pad } = PICTURE;
    let column = (width - pad * 2) / 2;
    card_facts(snapshot).forEach((fact, index) => {
      let x = pad + (index % 2) * column;
      let y = 968 + Math.floor(index / 2) * 168;
      g.fillStyle = "rgba(255, 255, 255, 0.12)";
      g.fillRect(x, y - 44, column - 36, 2);
      set_font(g, 26, 650, "condensed");
      g.letterSpacing = "3px";
      g.fillStyle = "rgba(245, 243, 255, 0.6)";
      g.fillText(fact.label.toUpperCase(), x, y);
      g.letterSpacing = "0px";
      set_font(g, 84, 800, "expanded");
      g.fillStyle = fact.tone === "up" ? "#36e3a2" : fact.tone === "down" ? "#ff5a7d" : "#f5f3ff";
      g.fillText(fit_text(g, fact.text, column - 40), x - 3, y + 88);
    });
  }

  function draw_footer(g, snapshot, ctx, item_image, logo) {
    let { width, height, pad } = PICTURE;
    let top = snapshot.stats.items.top[0];
    let y = height - 196;
    if (top) {
      if (item_image) g.drawImage(item_image, pad - 8, y - 44, 96, 96);
      let text_x = pad + (item_image ? 108 : 0);
      set_font(g, 24, 650, "condensed");
      g.letterSpacing = "3px";
      g.fillStyle = "rgba(245, 243, 255, 0.6)";
      g.fillText("ITEM OF THE YEAR", text_x, y - 4);
      g.letterSpacing = "0px";
      set_font(g, 38, 700, "normal");
      g.fillStyle = "#f5f3ff";
      g.fillText(fit_text(g, `${top.name || "Item"} ×${full(top.times)}`, width - pad - text_x), text_x, y + 42);
    }
    draw_watermark(g, ctx, logo, { left: pad, right: width - pad, baseline: height - 90, size: 26 });
  }

  // The mark every picture carries: the extension's logo and name on the left, where to get it on the right.
  function draw_watermark(g, ctx, logo, at) {
    let logo_size = Math.round(at.size * 1.35);
    let text_x = at.left;
    if (logo) {
      g.drawImage(logo, at.left, at.baseline - logo_size + Math.round(at.size * 0.22), logo_size, logo_size);
      text_x += logo_size + Math.round(at.size * 0.5);
    }
    set_font(g, at.size, 680, "normal");
    g.fillStyle = "rgba(245, 243, 255, 0.82)";
    g.fillText(ctx.product_name, text_x, at.baseline);
    set_font(g, at.size, 560, "normal");
    g.fillStyle = "rgba(245, 243, 255, 0.52)";
    g.textAlign = "right";
    g.fillText(`Get yours at ${SITE}`, at.right, at.baseline);
    g.textAlign = "left";
  }

  // A fixed streak of light across the picture, where the card on the page has a moving one.
  function draw_foil(g) {
    let { width, height, inset, radius } = PICTURE;
    let streak = g.createLinearGradient(0, height * 0.15, width, height * 0.7);
    streak.addColorStop(0.3, "rgba(255, 255, 255, 0)");
    streak.addColorStop(0.42, "rgba(120, 255, 214, 0.1)");
    streak.addColorStop(0.5, "rgba(150, 170, 255, 0.14)");
    streak.addColorStop(0.58, "rgba(255, 130, 220, 0.1)");
    streak.addColorStop(0.7, "rgba(255, 255, 255, 0)");
    g.save();
    round_rect(g, inset, inset, width - inset * 2, height - inset * 2, radius);
    g.clip();
    g.globalCompositeOperation = "lighter";
    g.fillStyle = streak;
    g.fillRect(0, 0, width, height);
    g.restore();
  }

  function load_fonts() {
    return Promise.all(
      [`850 expanded 200px ${FONT}`, `800 expanded 84px ${FONT}`, `650 condensed 26px ${FONT}`, `700 normal 38px ${FONT}`].map((font) =>
        document.fonts.load(font).catch(() => {}),
      ),
    );
  }

  // The tall card: the trader card on the page, drawn flat.
  async function draw_tall(canvas, snapshot, ctx) {
    canvas.width = PICTURE.width;
    canvas.height = PICTURE.height;
    let g = canvas.getContext("2d");
    let hues = tone_of(snapshot.stats);
    let top = snapshot.stats.items.top[0];
    let [avatar, item_image, logo] = await Promise.all([
      load_image(ctx.images.url("Bust", ctx.me.id)),
      load_image(top ? ctx.images.url(top.type === "Bundle" ? "Bundle" : "Asset", top.id) : ""),
      load_image(ctx.logo_url),
      load_fonts(),
    ]);
    g.textBaseline = "alphabetic";
    draw_backdrop(g, hues);
    draw_header(g, ctx);
    draw_signature(g, PICTURE.width / 2, 440, 1.5, hues[0], snapshot.signature);
    if (avatar) g.drawImage(faded_bust(avatar, 500), PICTURE.width / 2 - 250, 190);
    draw_identity(g, snapshot, ctx, hues);
    draw_facts(g, snapshot);
    draw_footer(g, snapshot, ctx, item_image, logo);
    draw_foil(g);
  }

  // ---- the wide picture ------------------------------------------------------------------------------
  function with_alpha(hex, alpha) {
    let n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }

  // The number the picture leads with: value gained this year by Rolimons, or, without a Rolimons history,
  // what the year's trades come to at today's values.
  function headline(snapshot, ctx) {
    let { stats, journey } = snapshot;
    if (journey) {
      let change = journey.pct === null ? "" : `${signed_percent(journey.pct)} · `;
      return {
        label: journey.delta >= 0 ? `Value gained in ${ctx.year}` : `Value change in ${ctx.year}`,
        value: journey.delta === 0 ? "±0" : signed(journey.delta),
        sub: `${change}${short(journey.start.value)} → ${short(journey.end.value)}`,
        tone: journey.delta > 0 ? "up" : journey.delta < 0 ? "down" : "",
      };
    }
    return {
      label: `Net from trades in ${ctx.year}`,
      value: signed(stats.value.net),
      sub: `${D.at_values(stats)} · ${full(stats.outcomes.wins)} W · ${full(stats.outcomes.losses)} L`,
      tone: stats.value.net > 0 ? "up" : stats.value.net < 0 ? "down" : "",
    };
  }

  function wide_facts(snapshot) {
    let { stats } = snapshot;
    let facts = card_facts(snapshot).filter((fact) => fact.label !== "Value this year" && !fact.label.startsWith("Net at"));
    let best = stats.best;
    facts.push(best ? { label: "Best trade", text: signed(best.diff), tone: "up" } : { label: "Items traded", text: full(stats.items.gave_count + stats.items.got_count) });
    return facts;
  }

  // The value line across the year; without one, the year's trades as bars (wins up, losses down).
  function draw_wide_graph(g, snapshot, ctx, box, colour) {
    let points = snapshot.journey?.points || [];
    if (points.length >= 2) {
      let t0 = points[0].t;
      let t1 = points[points.length - 1].t;
      let low = Infinity;
      let high = -Infinity;
      for (let point of points) {
        low = Math.min(low, point.value);
        high = Math.max(high, point.value);
      }
      let pad = (high - low) * 0.12 || 1;
      let x = (t) => box.x + ((t - t0) / Math.max(1, t1 - t0)) * box.w;
      let y = (v) => box.y + box.h - ((v - (low - pad)) / (high - low + pad * 2)) * box.h;
      let trace = () => {
        g.beginPath();
        points.forEach((point, i) => (i ? g.lineTo(x(point.t), y(point.value)) : g.moveTo(x(point.t), y(point.value))));
      };
      trace();
      g.lineTo(x(t1), box.y + box.h);
      g.lineTo(x(t0), box.y + box.h);
      g.closePath();
      let fill = g.createLinearGradient(0, box.y, 0, box.y + box.h);
      fill.addColorStop(0, with_alpha(colour, 0.34));
      fill.addColorStop(1, with_alpha(colour, 0));
      g.fillStyle = fill;
      g.fill();
      g.save();
      g.shadowColor = colour;
      g.shadowBlur = 16;
      g.lineWidth = 4;
      g.lineJoin = "round";
      g.lineCap = "round";
      g.strokeStyle = INK;
      trace();
      g.stroke();
      g.restore();
      let end = points[points.length - 1];
      g.fillStyle = INK;
      g.beginPath();
      g.arc(x(end.t), y(end.value), 8, 0, Math.PI * 2);
      g.fill();
      return;
    }
    let C = typeof NteWrappedCharts === "object" ? NteWrappedCharts : null;
    if (!C || !snapshot.stats.bars.length) return;
    let sky = C.SKY;
    let scale_x = box.w / sky.width;
    let scale_y = box.h / (sky.up + sky.down);
    for (let spec of C.skyline_layout(snapshot.stats.bars, ctx.year)) {
      g.fillStyle = spec.bar.outcome === "win" ? WIN : spec.bar.outcome === "loss" ? LOSS : "rgba(255, 255, 255, 0.3)";
      g.fillRect(box.x + spec.x * scale_x, box.y + spec.y * scale_y, Math.max(2, sky.bar_width * scale_x), Math.max(2, spec.height * scale_y));
    }
  }

  function draw_wide_backdrop(g, hues) {
    let { width, height, inset, radius } = WIDE;
    g.fillStyle = "#06060b";
    g.fillRect(0, 0, width, height);
    glow(g, 220, 120, 880, hues[0], 0.48);
    glow(g, width - 160, height - 60, 900, hues[1], 0.4);
    round_rect(g, inset, inset, width - inset * 2, height - inset * 2, radius);
    g.fillStyle = "rgba(9, 8, 16, 0.84)";
    g.fill();
    let edge = g.createLinearGradient(inset, inset, width - inset, height - inset);
    edge.addColorStop(0, hues[0]);
    edge.addColorStop(0.5, "rgba(255, 255, 255, 0.5)");
    edge.addColorStop(1, hues[1]);
    g.lineWidth = 3;
    g.strokeStyle = edge;
    g.stroke();
  }

  function draw_wide_identity(g, snapshot, ctx, hues, avatar) {
    let cx = WIDE.width - 312;
    // The signature ends just above the name.
    draw_signature(g, cx, 278, 1.0, hues[0], snapshot.signature);
    if (avatar) g.drawImage(faded_bust(avatar, 316), cx - 158, 112);
    g.textAlign = "center";
    set_font(g, 58, 800, "expanded");
    g.fillStyle = INK;
    g.fillText(fit_text(g, ctx.me.name, 500), cx, 512);
    let title = snapshot.stats.archetype?.title || "";
    if (title) {
      set_font(g, 36, 700, "normal");
      let half = g.measureText(title).width / 2;
      let foil = g.createLinearGradient(cx - half, 0, cx + half, 0);
      foil.addColorStop(0, hues[0]);
      foil.addColorStop(1, hues[1]);
      g.fillStyle = foil;
      g.fillText(title, cx, 560);
    }
    let rank = snapshot.rolimons?.rank;
    if (rank > 0) {
      set_font(g, 24, 600, "normal");
      g.fillStyle = SOFT;
      g.fillText(`Rolimons rank #${full(rank)}`, cx, 598);
    }
    g.textAlign = "left";
  }

  function draw_wide_headline(g, snapshot, ctx) {
    let { pad } = WIDE;
    let head = headline(snapshot, ctx);
    let colour = head.tone === "down" ? LOSS : head.tone === "up" ? WIN : INK;
    set_font(g, 26, 650, "condensed");
    g.letterSpacing = "4px";
    g.fillStyle = SOFT;
    g.fillText(head.label.toUpperCase(), pad, 196);
    g.letterSpacing = "0px";
    set_font(g, 188, 850, "expanded");
    let value = fit_text(g, head.value, 860);
    let fill = g.createLinearGradient(0, 230, 0, 390);
    fill.addColorStop(0, "#ffffff");
    fill.addColorStop(1, colour);
    g.fillStyle = head.tone ? fill : INK;
    g.fillText(value, pad - 6, 372);
    set_font(g, 40, 650, "normal");
    g.fillStyle = "rgba(245, 243, 255, 0.86)";
    g.fillText(fit_text(g, head.sub, 860), pad, 432);
    draw_wide_graph(g, snapshot, ctx, { x: pad, y: 468, w: 860, h: 124 }, colour === INK ? tone_of(snapshot.stats)[0] : colour);
  }

  function draw_wide_facts(g, snapshot) {
    let { width, pad } = WIDE;
    let facts = wide_facts(snapshot);
    let column = (width - pad * 2) / facts.length;
    facts.forEach((fact, index) => {
      let x = pad + index * column;
      g.fillStyle = "rgba(255, 255, 255, 0.12)";
      g.fillRect(x, 632, column - 32, 2);
      set_font(g, 22, 650, "condensed");
      g.letterSpacing = "3px";
      g.fillStyle = SOFT;
      g.fillText(fact.label.toUpperCase(), x, 668);
      g.letterSpacing = "0px";
      set_font(g, 64, 800, "expanded");
      g.fillStyle = fact.tone === "up" ? WIN : fact.tone === "down" ? LOSS : INK;
      g.fillText(fit_text(g, fact.text, column - 40), x - 2, 734);
    });
  }

  async function draw_wide(canvas, snapshot, ctx) {
    let { width, height, pad } = WIDE;
    canvas.width = width;
    canvas.height = height;
    let g = canvas.getContext("2d");
    let hues = tone_of(snapshot.stats);
    let [avatar, logo] = await Promise.all([load_image(ctx.images.url("Bust", ctx.me.id)), load_image(ctx.logo_url), load_fonts()]);
    g.textBaseline = "alphabetic";
    draw_wide_backdrop(g, hues);
    set_font(g, 26, 650, "condensed");
    g.letterSpacing = "5px";
    g.fillStyle = SOFT;
    g.fillText(`TRADING WRAPPED · ${ctx.year}`, pad, 108);
    g.letterSpacing = "0px";
    draw_wide_identity(g, snapshot, ctx, hues, avatar);
    draw_wide_headline(g, snapshot, ctx);
    draw_wide_facts(g, snapshot);
    // The mark sits on its own strip under a hairline, clear of the numbers above it.
    g.fillStyle = "rgba(255, 255, 255, 0.08)";
    g.fillRect(pad, 782, width - pad * 2, 2);
    draw_watermark(g, ctx, logo, { left: pad, right: width - pad, baseline: 836, size: 24 });
  }

  // ---- the story picture (9:16) ---------------------------------------------------------------------
  function draw_story_backdrop(g, hues, size = STORY) {
    let { width, height, inset, radius } = size;
    g.fillStyle = "#06060b";
    g.fillRect(0, 0, width, height);
    glow(g, 160, 220, 900, hues[0], 0.5);
    glow(g, width - 120, height - 300, 1000, hues[1], 0.42);
    round_rect(g, inset, inset, width - inset * 2, height - inset * 2, radius);
    g.fillStyle = "rgba(9, 8, 16, 0.84)";
    g.fill();
    let edge = g.createLinearGradient(inset, inset, width - inset, height - inset);
    edge.addColorStop(0, hues[0]);
    edge.addColorStop(0.5, "rgba(255, 255, 255, 0.5)");
    edge.addColorStop(1, hues[1]);
    g.lineWidth = 3;
    g.strokeStyle = edge;
    g.stroke();
  }

  function draw_kicker(g, text, x, y, size, align = "left") {
    set_font(g, size, 650, "condensed");
    g.letterSpacing = `${Math.round(size / 5)}px`;
    g.fillStyle = SOFT;
    g.textAlign = align;
    g.fillText(text.toUpperCase(), x, y);
    g.letterSpacing = "0px";
    g.textAlign = "left";
  }

  async function draw_story(canvas, snapshot, ctx) {
    let { width, height, pad } = STORY;
    canvas.width = width;
    canvas.height = height;
    let g = canvas.getContext("2d");
    let hues = tone_of(snapshot.stats);
    let [avatar, logo] = await Promise.all([load_image(ctx.images.url("Bust", ctx.me.id)), load_image(ctx.logo_url), load_fonts()]);
    g.textBaseline = "alphabetic";
    draw_story_backdrop(g, hues);
    draw_kicker(g, "Trading Wrapped", pad, 150, 30);
    draw_kicker(g, String(ctx.year), width - pad, 150, 30, "right");
    draw_signature(g, width / 2, 560, 2.1, hues[0], snapshot.signature);
    if (avatar) g.drawImage(faded_bust(avatar, 480), width / 2 - 240, 300);
    g.textAlign = "center";
    set_font(g, 84, 800, "expanded");
    g.fillStyle = INK;
    g.fillText(fit_text(g, ctx.me.name, width - pad * 2), width / 2, 930);
    let title = snapshot.stats.archetype?.title || "";
    if (title) {
      set_font(g, 46, 700, "normal");
      let half = g.measureText(title).width / 2;
      let foil = g.createLinearGradient(width / 2 - half, 0, width / 2 + half, 0);
      foil.addColorStop(0, hues[0]);
      foil.addColorStop(1, hues[1]);
      g.fillStyle = foil;
      g.fillText(title, width / 2, 998);
    }
    let words = NteWrappedStats.signature_words(snapshot.signature).join(" · ");
    g.textAlign = "left";
    draw_kicker(g, words, width / 2, 1050, 24, "center");
    let head = headline(snapshot, ctx);
    let colour = head.tone === "down" ? LOSS : head.tone === "up" ? WIN : INK;
    draw_kicker(g, head.label, pad, 1170, 26);
    set_font(g, 150, 850, "expanded");
    let fill = g.createLinearGradient(0, 1180, 0, 1320);
    fill.addColorStop(0, "#ffffff");
    fill.addColorStop(1, colour);
    g.fillStyle = head.tone ? fill : INK;
    g.fillText(fit_text(g, head.value, width - pad * 2), pad - 4, 1320);
    set_font(g, 38, 650, "normal");
    g.fillStyle = "rgba(245, 243, 255, 0.86)";
    g.fillText(fit_text(g, head.sub, width - pad * 2), pad, 1378);
    draw_wide_graph(g, snapshot, ctx, { x: pad, y: 1400, w: width - pad * 2, h: 138 }, colour === INK ? hues[0] : colour);
    // Two rows of facts, clear of the graph above and of the hairline over the watermark (y 1806).
    wide_facts(snapshot).forEach((fact, index) => {
      let column = (width - pad * 2) / 2;
      let x = pad + (index % 2) * column;
      let y = 1598 + Math.floor(index / 2) * 112;
      g.fillStyle = "rgba(255, 255, 255, 0.12)";
      g.fillRect(x, y - 40, column - 32, 2);
      set_font(g, 22, 650, "condensed");
      g.letterSpacing = "3px";
      g.fillStyle = SOFT;
      g.fillText(fact.label.toUpperCase(), x, y);
      g.letterSpacing = "0px";
      set_font(g, 56, 800, "expanded");
      g.fillStyle = fact.tone === "up" ? WIN : fact.tone === "down" ? LOSS : INK;
      g.fillText(fit_text(g, fact.text, column - 40), x - 2, y + 60);
    });
    g.fillStyle = "rgba(255, 255, 255, 0.08)";
    g.fillRect(pad, 1806, width - pad * 2, 2);
    draw_watermark(g, ctx, logo, { left: pad, right: width - pad, baseline: 1858, size: 24 });
  }

  const DRAWERS = { wide: draw_wide, tall: draw_tall, story: draw_story };

  function to_blob(canvas) {
    return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  }

  // format: "wide" (1600×900), "tall" (1200×1500) or "story" (1080×1920).
  async function picture_blob(snapshot, ctx, format = "wide") {
    let canvas = document.createElement("canvas");
    await (DRAWERS[format] || draw_wide)(canvas, snapshot, ctx);
    let blob = await to_blob(canvas);
    if (!blob) throw new Error("no image");
    return blob;
  }

  // The same year as a few lines of text, for chats that take text better than pictures.
  function share_text(snapshot, ctx) {
    let { stats, journey } = snapshot;
    let decided = stats.outcomes.wins + stats.outcomes.losses;
    let top = stats.items.top[0];
    let lines = [`📈 My ${ctx.year} Trading Wrapped${stats.archetype ? `: ${stats.archetype.title}` : ""}`];
    if (journey) {
      let pct = journey.pct === null ? "" : `, ${signed_percent(journey.pct)}`;
      lines.push(`Value ${short(journey.start.value)} → ${short(journey.end.value)} (${signed(journey.delta)}${pct})`);
    } else lines.push(`${signed(stats.value.net)} from trades ${D.at_values(stats)}`);
    lines.push(
      [`${full(stats.count)} trades`, `${full(stats.partners.count)} people`, decided >= MIN_DECIDED_FOR_RATE && `${Math.round(stats.outcomes.win_rate * 100)}% win rate`]
        .filter(Boolean)
        .join(" · "),
    );
    let extras = [stats.best && `Best trade ${signed(stats.best.diff)}`, top && `Item of the year: ${top.name || "an item"} ×${full(top.times)}`].filter(Boolean);
    if (extras.length) lines.push(extras.join(" · "));
    lines.push(`Made with ${ctx.product_name} · ${SITE}`);
    return lines.join("\n");
  }

  // The drawing kit, shared with the slide and comparison pictures (wrapped_pictures.js).
  const paint = {
    FONT,
    INK,
    SOFT,
    WIN,
    LOSS,
    SITE,
    WIDE,
    STORY,
    set_font,
    fit_text,
    load_image,
    load_fonts,
    round_rect,
    glow,
    with_alpha,
    faded_bust,
    to_blob,
    draw_watermark,
    draw_wide_backdrop,
    draw_story_backdrop,
    draw_kicker,
    draw_signature,
    draw_wide_graph,
  };

  return { build, picture_blob, share_text, headline, card_facts, rosette_shape, signature_lines, tone_of, paint, TONES, PICTURE, WIDE, STORY };
})();
