// Trading Wrapped: pictures of single slides, and of a head-to-head with a friend, in the share sheet's
// shapes (wide 16:9 and story 9:16). Each picture is a title, a few lines and one drawing (the "art"),
// framed and watermarked like the year card. Slides describe their picture; this file draws it.
const NteWrappedPictures = (() => {
  "use strict";

  const P = NteWrappedCard.paint;
  const D = NteWrappedDom;
  const { full, short, signed, signed_percent } = D;
  const TITLE_LINES = 3;
  const LINE_LINES = 2;
  const MAX_LINES = 3;
  const MAX_ITEMS = 4;
  const MAX_PEOPLE = 5;
  const RADAR_RINGS = 4;

  // Where the words go and the box the art is drawn in, per shape.
  const LAYOUTS = {
    wide: { size: P.WIDE, head_y: 108, text: { x: 92, y: 196, w: 640 }, art: { x: 790, y: 150, w: 718, h: 590 }, title_px: 88, line_px: 32, rule: 782, mark: 836 },
    story: { size: P.STORY, head_y: 150, text: { x: 84, y: 262, w: 912 }, art: { x: 84, y: 930, w: 912, h: 820 }, title_px: 100, line_px: 38, rule: 1806, mark: 1858 },
  };

  // Words that wrap onto at most max_lines lines; the last one is cut with an ellipsis if need be.
  function wrap_lines(g, text, max_width, max_lines) {
    let words = String(text || "").split(/\s+/).filter(Boolean);
    let lines = [];
    let current = "";
    for (let i = 0; i < words.length; i++) {
      let next = current ? `${current} ${words[i]}` : words[i];
      if (g.measureText(next).width <= max_width || !current) {
        current = next;
        continue;
      }
      lines.push(current);
      current = words[i];
      if (lines.length === max_lines - 1) {
        current = words.slice(i).join(" ");
        break;
      }
    }
    if (current) lines.push(current);
    return lines.slice(0, max_lines).map((line, i, all) => (i === all.length - 1 ? P.fit_text(g, line, max_width) : line));
  }

  function draw_text_block(g, spec, layout) {
    let { x, y, w } = layout.text;
    P.draw_kicker(g, spec.eyebrow || "", x, y, 26);
    let cursor = y + 26;
    P.set_font(g, layout.title_px, 850, "expanded");
    g.fillStyle = P.INK;
    for (let line of wrap_lines(g, spec.title, w, TITLE_LINES)) {
      cursor += layout.title_px * 1.02;
      g.fillText(line, x - 3, cursor);
    }
    cursor += layout.line_px * 0.6;
    P.set_font(g, layout.line_px, 600, "normal");
    g.fillStyle = "rgba(245, 243, 255, 0.84)";
    for (let text of (spec.lines || []).filter(Boolean).slice(0, MAX_LINES)) {
      for (let line of wrap_lines(g, text, w, LINE_LINES)) {
        cursor += layout.line_px * 1.32;
        g.fillText(line, x, cursor);
      }
      cursor += layout.line_px * 0.35;
    }
  }

  async function images_for(ctx, keys) {
    let wanted = keys.filter(Boolean);
    await ctx.images.ensure?.(wanted);
    let loaded = await Promise.all(wanted.map((key) => P.load_image(ctx.images.url(...key.split(":")))));
    return new Map(wanted.map((key, i) => [key, loaded[i]]));
  }

  const item_key = (item) => `${item.type === "Bundle" ? "Bundle" : "Asset"}:${item.id}`;

  // ---- art -----------------------------------------------------------------------------------------
  // Item tiles in a grid: { items: [{ item, badge, caption }] }.
  async function art_items(g, box, art, ctx, hues) {
    let list = (art.items || []).slice(0, MAX_ITEMS);
    if (!list.length) return;
    let images = await images_for(ctx, list.map((entry) => item_key(entry.item)));
    let columns = list.length === 1 ? 1 : 2;
    let rows = Math.ceil(list.length / columns);
    let gap = 24;
    let tile_w = (box.w - gap * (columns - 1)) / columns;
    let tile_h = Math.min((box.h - gap * (rows - 1)) / rows, tile_w * 1.15);
    let top = box.y + (box.h - (tile_h * rows + gap * (rows - 1))) / 2;
    list.forEach((entry, i) => {
      let x = box.x + (i % columns) * (tile_w + gap);
      let y = top + Math.floor(i / columns) * (tile_h + gap);
      P.round_rect(g, x, y, tile_w, tile_h, 28);
      g.fillStyle = "rgba(255, 255, 255, 0.05)";
      g.fill();
      g.strokeStyle = "rgba(255, 255, 255, 0.1)";
      g.lineWidth = 2;
      g.stroke();
      let art_size = Math.min(tile_w * 0.62, tile_h - 130);
      P.glow(g, x + tile_w / 2, y + 24 + art_size / 2, art_size * 0.7, hues[i % 2], 0.35);
      let image = images.get(item_key(entry.item));
      if (image) g.drawImage(image, x + (tile_w - art_size) / 2, y + 24, art_size, art_size);
      g.textAlign = "center";
      P.set_font(g, 30, 750, "normal");
      g.fillStyle = P.INK;
      g.fillText(P.fit_text(g, entry.item.name || "Item", tile_w - 40), x + tile_w / 2, y + tile_h - 62);
      P.set_font(g, 24, 550, "normal");
      g.fillStyle = P.SOFT;
      g.fillText(P.fit_text(g, entry.caption || "", tile_w - 40), x + tile_w / 2, y + tile_h - 26);
      if (entry.badge) {
        P.set_font(g, 30, 850, "expanded");
        let w = g.measureText(entry.badge).width + 36;
        P.round_rect(g, x + tile_w - w - 16, y + 16, w, 50, 25);
        g.fillStyle = "#f5f3ff";
        g.fill();
        g.fillStyle = "#120a33";
        g.fillText(entry.badge, x + tile_w - w / 2 - 16, y + 52);
      }
      g.textAlign = "left";
    });
  }

  // A trade, side by side: { trade } with gave/got (priced).
  async function art_trade(g, box, art, ctx, hues) {
    let trade = art.trade;
    if (!trade) return;
    let sides = [
      ["You gave", trade.gave.slice(0, MAX_ITEMS), trade.gave_total],
      ["You got", trade.got.slice(0, MAX_ITEMS), trade.got_total],
    ];
    let images = await images_for(ctx, sides.flatMap(([, items]) => items.map(item_key)));
    let gap = 70;
    let column = (box.w - gap) / 2;
    // One tile size for both sides, as big as the fuller side allows, and the whole block centred.
    let most = Math.max(1, ...sides.map(([, items]) => items.length));
    // Up to two a side stack in one column, so the tiles can be bigger.
    let columns = most <= 2 ? 1 : 2;
    let rows = Math.ceil(most / columns);
    let cell = Math.min((column - 20 * (columns - 1)) / columns, (box.h - 150 - 20 * (rows - 1)) / rows, 240);
    let top = box.y + (box.h - (130 + rows * cell + (rows - 1) * 20)) / 2;
    sides.forEach(([label, items, total], s) => {
      let x = box.x + s * (column + gap);
      P.draw_kicker(g, label, x, top + 30, 24);
      P.set_font(g, 54, 850, "expanded");
      g.fillStyle = s ? P.WIN : P.INK;
      g.fillText(short(total), x, top + 96);
      items.forEach((item, i) => {
        let cx = x + (i % columns) * (cell + 20);
        let cy = top + 130 + Math.floor(i / columns) * (cell + 20);
        P.round_rect(g, cx, cy, cell, cell, 22);
        g.fillStyle = "rgba(255, 255, 255, 0.05)";
        g.fill();
        let image = images.get(item_key(item));
        if (image) g.drawImage(image, cx + cell * 0.1, cy + cell * 0.06, cell * 0.8, cell * 0.8);
      });
    });
    P.set_font(g, 64, 800, "normal");
    g.fillStyle = P.with_alpha(hues[0], 0.9);
    g.textAlign = "center";
    g.fillText("→", box.x + column + gap / 2, top + 130 + (rows * cell + (rows - 1) * 20) / 2 + 20);
    g.textAlign = "left";
  }

  // People in a column: { people: [{ id, name, sub }] }.
  async function art_people(g, box, art, ctx) {
    let list = (art.people || []).slice(0, MAX_PEOPLE);
    if (!list.length) return;
    let images = await images_for(ctx, list.map((person) => `Avatar:${person.id}`));
    let row = Math.min(124, box.h / list.length);
    let top = box.y + (box.h - row * list.length) / 2;
    list.forEach((person, i) => {
      let y = top + i * row;
      let size = row - 24;
      P.round_rect(g, box.x, y, box.w, row - 12, (row - 12) / 2);
      g.fillStyle = i === 0 ? "rgba(255, 255, 255, 0.09)" : "rgba(255, 255, 255, 0.04)";
      g.fill();
      let image = images.get(`Avatar:${person.id}`);
      g.save();
      g.beginPath();
      g.arc(box.x + 6 + size / 2, y + (row - 12) / 2, size / 2, 0, Math.PI * 2);
      g.clip();
      g.fillStyle = "rgba(255, 255, 255, 0.08)";
      g.fillRect(box.x + 6, y + 6, size, size);
      if (image) g.drawImage(image, box.x + 6, y + (row - 12) / 2 - size / 2, size, size);
      g.restore();
      P.set_font(g, 34, 750, "normal");
      g.fillStyle = P.INK;
      g.fillText(P.fit_text(g, person.name || `User ${person.id}`, box.w - size - 260), box.x + size + 30, y + (row - 12) / 2 + 12);
      P.set_font(g, 28, 700, "normal");
      g.fillStyle = P.SOFT;
      g.textAlign = "right";
      g.fillText(P.fit_text(g, person.sub || "", 220), box.x + box.w - 30, y + (row - 12) / 2 + 10);
      g.textAlign = "left";
    });
  }

  // The six-sided signature with its labels: { axes }.
  function art_radar(g, box, art, ctx, hues) {
    let axes = art.axes || [];
    if (axes.length < 3) return;
    let cx = box.x + box.w / 2;
    let cy = box.y + box.h / 2 + 10;
    let radius = Math.min(box.w / 2 - 150, box.h / 2 - 80);
    let corner = (i, share) => {
      let angle = (i / axes.length) * Math.PI * 2 - Math.PI / 2;
      return [cx + Math.cos(angle) * radius * share, cy + Math.sin(angle) * radius * share];
    };
    g.strokeStyle = "rgba(255, 255, 255, 0.13)";
    g.lineWidth = 2;
    for (let ring = 1; ring <= RADAR_RINGS; ring++) {
      g.beginPath();
      axes.forEach((_, i) => {
        let [x, y] = corner(i, ring / RADAR_RINGS);
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      });
      g.closePath();
      g.stroke();
    }
    let fill = g.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
    fill.addColorStop(0, P.with_alpha(hues[0], 0.7));
    fill.addColorStop(1, P.with_alpha(hues[1], 0.7));
    g.beginPath();
    axes.forEach((axis, i) => {
      let [x, y] = corner(i, Math.max(0.06, axis.score));
      i ? g.lineTo(x, y) : g.moveTo(x, y);
    });
    g.closePath();
    g.fillStyle = fill;
    g.fill();
    g.save();
    g.shadowColor = hues[0];
    g.shadowBlur = 18;
    g.lineWidth = 4;
    g.lineJoin = "round";
    g.strokeStyle = P.INK;
    g.stroke();
    g.restore();
    axes.forEach((axis, i) => {
      let [x, y] = corner(i, 1.22);
      let align = Math.abs(x - cx) < 10 ? "center" : x > cx ? "left" : "right";
      let shift = Math.abs(x - cx) < 10 ? (y < cy ? -18 : 22) : 0;
      g.textAlign = align;
      P.set_font(g, 28, 750, "normal");
      g.fillStyle = P.INK;
      g.fillText(axis.label, x, y + shift);
      P.set_font(g, 24, 550, "normal");
      g.fillStyle = P.SOFT;
      g.fillText(axis.text, x, y + shift + 32);
    });
    g.textAlign = "left";
  }

  // Paired bars: { rows: [{ label, before, now, text_before, text_now }], legend: [a, b] } (last year vs this),
  // or { stacks: [{ label, parts: [[share, colour]], note }] } (taste).
  function art_bars(g, box, art, ctx, hues) {
    if (art.stacks) {
      let row = Math.min(150, box.h / (art.stacks.length + 0.5));
      art.stacks.forEach((stack, i) => {
        let y = box.y + 60 + i * row;
        P.draw_kicker(g, stack.label, box.x, y, 24);
        let x = box.x;
        let w = box.w - 170;
        P.round_rect(g, box.x, y + 20, w, 56, 16);
        g.fillStyle = "rgba(255, 255, 255, 0.06)";
        g.fill();
        g.save();
        P.round_rect(g, box.x, y + 20, w, 56, 16);
        g.clip();
        for (let [share, colour] of stack.parts) {
          g.fillStyle = colour;
          g.fillRect(x, y + 20, w * share, 56);
          x += w * share;
        }
        g.restore();
        P.set_font(g, 32, 800, "normal");
        g.fillStyle = P.INK;
        g.textAlign = "right";
        g.fillText(stack.note || "", box.x + box.w, y + 60);
        g.textAlign = "left";
      });
      return;
    }
    let rows = art.rows || [];
    let row = Math.min(170, (box.h - 60) / Math.max(1, rows.length));
    let legend_y = box.y + 30;
    (art.legend || []).forEach((name, i) => {
      g.fillStyle = i ? hues[0] : "rgba(255, 255, 255, 0.35)";
      g.fillRect(box.x + i * 170, legend_y - 18, 20, 20);
      P.set_font(g, 26, 650, "normal");
      g.fillStyle = P.SOFT;
      g.fillText(String(name), box.x + i * 170 + 32, legend_y);
    });
    rows.forEach((entry, i) => {
      let y = box.y + 80 + i * row;
      P.draw_kicker(g, entry.label, box.x, y, 24);
      let most = Math.max(1, entry.before, entry.now);
      [
        [entry.before, entry.text_before, "rgba(255, 255, 255, 0.35)"],
        [entry.now, entry.text_now, hues[0]],
      ].forEach(([n, text, colour], k) => {
        let bar_y = y + 18 + k * 50;
        let w = box.w - 190;
        P.round_rect(g, box.x, bar_y, w, 34, 17);
        g.fillStyle = "rgba(255, 255, 255, 0.06)";
        g.fill();
        P.round_rect(g, box.x, bar_y, Math.max(14, (Math.max(0, n) / most) * w), 34, 17);
        g.fillStyle = colour;
        g.fill();
        P.set_font(g, 30, k ? 800 : 600, "normal");
        g.fillStyle = k ? P.INK : P.SOFT;
        g.textAlign = "right";
        g.fillText(text, box.x + box.w, bar_y + 28);
        g.textAlign = "left";
      });
    });
  }

  // A Robux coin: { text }.
  function art_coin(g, box, art) {
    let cx = box.x + box.w / 2;
    let cy = box.y + box.h / 2;
    let radius = Math.min(box.w, box.h) * 0.34;
    P.glow(g, cx, cy, radius * 1.8, "#ffc24d", 0.4);
    let fill = g.createRadialGradient(cx - radius * 0.3, cy - radius * 0.4, radius * 0.1, cx, cy, radius);
    fill.addColorStop(0, "#fff4cf");
    fill.addColorStop(0.45, "#ffc24d");
    fill.addColorStop(1, "#9c6a0c");
    g.beginPath();
    g.arc(cx, cy, radius, 0, Math.PI * 2);
    g.fillStyle = fill;
    g.fill();
    g.textAlign = "center";
    P.set_font(g, radius * 0.62, 900, "expanded");
    g.fillStyle = "#3a2600";
    g.fillText("R$", cx, cy + radius * 0.22);
    if (art.text) {
      P.set_font(g, 40, 800, "normal");
      g.fillStyle = P.INK;
      g.fillText(art.text, cx, box.y + box.h - 10);
    }
    g.textAlign = "left";
  }

  // The value line across the year: { } (drawn from the snapshot's journey).
  function art_value(g, box, art, ctx, hues, snapshot) {
    P.draw_wide_graph(g, snapshot, ctx, { x: box.x, y: box.y + box.h * 0.2, w: box.w, h: box.h * 0.6 }, art.colour || hues[0]);
  }

  // The signature as fine lines, for slides that have no drawing of their own.
  function art_signature(g, box, art, ctx, hues, snapshot) {
    P.draw_signature(g, box.x + box.w / 2, box.y + box.h / 2, Math.min(box.w, box.h) / 340, hues[0], snapshot.signature);
  }

  const ART = { items: art_items, trade: art_trade, people: art_people, radar: art_radar, bars: art_bars, coin: art_coin, value: art_value, signature: art_signature };

  function draw_frame(g, layout, hues, ctx, logo) {
    let { size } = layout;
    if (size === P.STORY) P.draw_story_backdrop(g, hues);
    else P.draw_wide_backdrop(g, hues);
    let pad = layout.text.x;
    P.draw_kicker(g, `Trading Wrapped · ${ctx.year}`, pad, layout.head_y, 26);
    P.set_font(g, 28, 700, "normal");
    g.fillStyle = "rgba(245, 243, 255, 0.86)";
    g.textAlign = "right";
    g.fillText(P.fit_text(g, ctx.me.name, 420), size.width - pad, layout.head_y);
    g.textAlign = "left";
    g.fillStyle = "rgba(255, 255, 255, 0.08)";
    g.fillRect(pad, layout.rule, size.width - pad * 2, 2);
    P.draw_watermark(g, ctx, logo, { left: pad, right: size.width - pad, baseline: layout.mark, size: 24 });
  }

  // spec: { eyebrow, title, lines: [text], hues: [a, b], art: { kind, ... } }; format: "wide" | "story".
  async function slide_blob(spec, snapshot, ctx, format = "wide") {
    let layout = LAYOUTS[format] || LAYOUTS.wide;
    let canvas = document.createElement("canvas");
    canvas.width = layout.size.width;
    canvas.height = layout.size.height;
    let g = canvas.getContext("2d");
    let hues = spec.hues || NteWrappedCard.tone_of(snapshot.stats);
    let [logo] = await Promise.all([P.load_image(ctx.logo_url), P.load_fonts()]);
    g.textBaseline = "alphabetic";
    draw_frame(g, layout, hues, ctx, logo);
    draw_text_block(g, spec, layout);
    let draw = ART[spec.art?.kind];
    if (draw) await draw(g, layout.art, spec.art, ctx, hues, snapshot);
    let blob = await P.to_blob(canvas);
    if (!blob) throw new Error("no image");
    return blob;
  }

  function slide_text(spec, ctx) {
    return [`📈 ${spec.eyebrow}: ${spec.title}`, ...(spec.lines || []).filter(Boolean), `Made with ${ctx.product_name} · ${P.SITE}`].join("\n");
  }

  // ---- head to head --------------------------------------------------------------------------------
  // A value line as change since its first point, so two very different inventories share one scale.
  function relative(journey) {
    let base = journey?.start?.value;
    if (!(base > 0)) return [];
    return journey.points.map((point) => ({ t: point.t, v: point.value / base - 1 }));
  }

  function draw_two_lines(g, box, series, colours) {
    let all = series.flat();
    if (all.length < 2) return;
    let t0 = Math.min(...all.map((p) => p.t));
    let t1 = Math.max(...all.map((p) => p.t));
    let low = Math.min(0, ...all.map((p) => p.v));
    let high = Math.max(0, ...all.map((p) => p.v));
    let pad = (high - low) * 0.1 || 0.1;
    let x = (t) => box.x + ((t - t0) / Math.max(1, t1 - t0)) * box.w;
    let y = (v) => box.y + box.h - ((v - (low - pad)) / (high - low + pad * 2)) * box.h;
    g.strokeStyle = "rgba(255, 255, 255, 0.14)";
    g.lineWidth = 2;
    g.setLineDash([8, 10]);
    g.beginPath();
    g.moveTo(box.x, y(0));
    g.lineTo(box.x + box.w, y(0));
    g.stroke();
    g.setLineDash([]);
    series.forEach((points, i) => {
      if (points.length < 2) return;
      g.save();
      g.shadowColor = colours[i];
      g.shadowBlur = 14;
      g.lineWidth = 5;
      g.lineJoin = "round";
      g.strokeStyle = colours[i];
      g.beginPath();
      points.forEach((point, k) => (k ? g.lineTo(x(point.t), y(point.v)) : g.moveTo(x(point.t), y(point.v))));
      g.stroke();
      g.restore();
    });
  }

  function person_block(g, at, person, colour, avatar) {
    let size = at.avatar;
    g.save();
    g.beginPath();
    g.arc(at.x + size / 2, at.y + size / 2, size / 2, 0, Math.PI * 2);
    g.clip();
    g.fillStyle = "rgba(255, 255, 255, 0.08)";
    g.fillRect(at.x, at.y, size, size);
    if (avatar) g.drawImage(avatar, at.x, at.y, size, size);
    g.restore();
    g.strokeStyle = colour;
    g.lineWidth = 5;
    g.beginPath();
    g.arc(at.x + size / 2, at.y + size / 2, size / 2 + 4, 0, Math.PI * 2);
    g.stroke();
    let text_x = at.x + size + 34;
    P.set_font(g, at.name_px, 800, "expanded");
    g.fillStyle = P.INK;
    g.fillText(P.fit_text(g, person.name, at.w - size - 40), text_x, at.y + at.name_px * 0.9);
    let j = person.journey;
    let change = j ? (j.pct === null ? signed(j.delta) : signed_percent(j.pct)) : "No Rolimons history";
    P.set_font(g, j ? at.value_px : 32, 850, "expanded");
    g.fillStyle = !j ? P.SOFT : j.delta >= 0 ? P.WIN : P.LOSS;
    g.fillText(P.fit_text(g, change, at.w - size - 40), text_x - 2, at.y + at.name_px + at.value_px * 0.98);
    P.set_font(g, 28, 600, "normal");
    g.fillStyle = P.SOFT;
    let sub = [j ? `${short(j.start.value)} → ${short(j.end.value)}` : "", person.rank > 0 ? `Rolimons #${full(person.rank)}` : ""].filter(Boolean).join(" · ");
    g.fillText(P.fit_text(g, sub, at.w - size - 40), text_x, at.y + at.name_px + at.value_px + 44);
  }

  // The bigger year by value change: { name, by } or null when it can't be told.
  function verdict(me, friend) {
    let mine = me.journey?.pct;
    let theirs = friend.journey?.pct;
    if (mine == null || theirs == null) return null;
    if (Math.abs(mine - theirs) < 0.005) return { text: "Dead even this year" };
    let winner = mine > theirs ? me : friend;
    return { text: `Bigger year: ${winner.name}` };
  }

  // me / friend: { id, name, journey, rank }; format: "wide" | "story".
  async function compare_blob(me, friend, ctx, format = "wide") {
    let story = format === "story";
    let size = story ? P.STORY : P.WIDE;
    let canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    let g = canvas.getContext("2d");
    let hues = ["#8f7bff", "#36e3a2"];
    await ctx.images.ensure?.([`Avatar:${me.id}`, `Avatar:${friend.id}`]);
    let [logo, mine, theirs] = await Promise.all([
      P.load_image(ctx.logo_url),
      P.load_image(ctx.images.url("Avatar", me.id)),
      P.load_image(ctx.images.url("Avatar", friend.id)),
      P.load_fonts(),
    ]);
    g.textBaseline = "alphabetic";
    let layout = LAYOUTS[story ? "story" : "wide"];
    if (story) P.draw_story_backdrop(g, hues);
    else P.draw_wide_backdrop(g, hues);
    let pad = layout.text.x;
    P.draw_kicker(g, `Trading Wrapped · ${ctx.year} · Head to head`, pad, layout.head_y, 26);
    let colours = [hues[0], hues[1]];
    let blocks = story
      ? [
          { x: pad, y: 230, w: size.width - pad * 2, avatar: 190, name_px: 64, value_px: 110 },
          { x: pad, y: 620, w: size.width - pad * 2, avatar: 190, name_px: 64, value_px: 110 },
        ]
      : [
          { x: pad, y: 160, w: 680, avatar: 150, name_px: 52, value_px: 96 },
          { x: 830, y: 160, w: 680, avatar: 150, name_px: 52, value_px: 96 },
        ];
    person_block(g, blocks[0], me, colours[0], mine);
    person_block(g, blocks[1], friend, colours[1], theirs);
    let vs_x = story ? size.width / 2 : 790;
    let vs_y = story ? 560 : 240;
    g.beginPath();
    g.arc(vs_x, vs_y, story ? 44 : 40, 0, Math.PI * 2);
    g.fillStyle = "rgba(255, 255, 255, 0.92)";
    g.fill();
    g.textAlign = "center";
    P.set_font(g, story ? 36 : 32, 900, "expanded");
    g.fillStyle = "#120a33";
    g.fillText("VS", vs_x, vs_y + 12);
    g.textAlign = "left";
    let chart = story ? { x: pad, y: 1060, w: size.width - pad * 2, h: 470 } : { x: pad, y: 430, w: size.width - pad * 2, h: 230 };
    draw_two_lines(g, chart, [relative(me.journey), relative(friend.journey)], colours);
    let said = verdict(me, friend);
    let verdict_y = story ? 1640 : 718;
    P.set_font(g, story ? 52 : 40, 800, "normal");
    g.fillStyle = P.INK;
    if (said) g.fillText(P.fit_text(g, said.text, size.width - pad * 2), pad, verdict_y);
    P.set_font(g, 24, 550, "normal");
    g.fillStyle = P.SOFT;
    g.fillText("Value change since the year began, by Rolimons.", pad, verdict_y + (story ? 56 : 42));
    g.fillStyle = "rgba(255, 255, 255, 0.08)";
    g.fillRect(pad, layout.rule, size.width - pad * 2, 2);
    P.draw_watermark(g, ctx, logo, { left: pad, right: size.width - pad, baseline: layout.mark, size: 24 });
    let blob = await P.to_blob(canvas);
    if (!blob) throw new Error("no image");
    return blob;
  }

  function compare_text(me, friend, ctx) {
    let part = (person) => `${person.name} ${person.journey ? (person.journey.pct === null ? signed(person.journey.delta) : signed_percent(person.journey.pct)) : "?"}`;
    return [`📈 ${ctx.year} head to head: ${part(me)} vs ${part(friend)}`, `Made with ${ctx.product_name} · ${P.SITE}`].join("\n");
  }

  return { slide_blob, slide_text, compare_blob, compare_text, wrap_lines, relative, verdict };
})();
