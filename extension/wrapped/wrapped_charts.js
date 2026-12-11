// Trading Wrapped: the drawings. Each builder returns { node, play() }; play() runs the entrance once
// the drawing is on screen (and does nothing with reduced motion, where everything is simply drawn).
const NteWrappedCharts = (() => {
  "use strict";

  const D = NteWrappedDom;
  const { el, svg_el, MONTHS, WEEKDAYS, EASE_OUT } = D;
  let next_id = 0;
  const uid = (prefix) => `${prefix}-${++next_id}`;

  function animate(node, frames, options) {
    if (D.reduced_motion()) return;
    node.animate(frames, { easing: EASE_OUT, fill: "backwards", ...options });
  }

  // "Jan … Dec" under a chart that spans the year, each label as wide as its month.
  function month_row(year) {
    let row = el("div", "w-months-row");
    for (let month = 0; month < 12; month++) {
      let label = el("span", "", MONTHS[month].slice(0, 3));
      label.style.flexGrow = String(new Date(year, month + 1, 0).getDate());
      row.append(label);
    }
    return row;
  }

  // A left-to-right colour sweep in the slide's own hues.
  function hue_gradient(id, width) {
    let stop = (offset, name) => {
      let node = svg_el("stop", { offset });
      node.style.stopColor = `var(${name})`;
      return node;
    };
    return svg_el("linearGradient", { id, gradientUnits: "userSpaceOnUse", x1: 0, x2: width, y1: 0, y2: 0 }, [
      stop("0", "--w-a"),
      stop("0.55", "--w-b"),
      stop("1", "--w-c"),
    ]);
  }

  // ---- wave: one bar per day of the year, as tall as the day was busy ------------------------------
  const WAVE = { width: 1200, height: 300, min: 1.6, max: 132, fill: 0.62, sweep_ms: 1100 };

  function wave(stats, year) {
    let days = D.days_in_year(year);
    let counts = new Array(days).fill(0);
    for (let [date, count] of Object.entries(stats.days.by_date)) {
      let day = D.day_of_year(D.iso_date(date), year);
      if (day >= 0 && day < days) counts[day] = count;
    }
    let most = Math.max(1, ...counts);
    let step = WAVE.width / days;
    let gradient_id = uid("w-wave");
    let bars = counts.map((count, day) => {
      let half = count ? 6 + Math.sqrt(count / most) * (WAVE.max - 6) : WAVE.min;
      let rect = svg_el("rect", {
        class: count ? "w-wave-bar" : "w-wave-bar is-empty",
        x: (day * step + (step * (1 - WAVE.fill)) / 2).toFixed(2),
        y: (WAVE.height / 2 - half).toFixed(2),
        width: (step * WAVE.fill).toFixed(2),
        height: (half * 2).toFixed(2),
        rx: ((step * WAVE.fill) / 2).toFixed(2),
      });
      if (count) rect.setAttribute("fill", `url(#${gradient_id})`);
      return rect;
    });
    let svg = svg_el(
      "svg",
      { viewBox: `0 0 ${WAVE.width} ${WAVE.height}`, class: "w-wave", preserveAspectRatio: "none", "aria-hidden": "true" },
      [svg_el("defs", {}, [hue_gradient(gradient_id, WAVE.width)]), ...bars],
    );
    let node = el("div", "w-chart w-chart-wave", [svg, month_row(year)]);
    let play = (delay = 0) => {
      bars.forEach((bar, day) => {
        animate(bar, [{ transform: "scaleY(0.02)", opacity: 0 }, { transform: "none", opacity: 1 }], {
          duration: 700,
          delay: delay + (day / days) * WAVE.sweep_ms,
        });
      });
    };
    return { node, play };
  }

  // ---- calendar: the year as weeks, each day lit by how many trades it had -------------------------
  const CAL = { cell: 15, gap: 4, top: 22, min_glow: 0.3 };

  function calendar_month_labels(year, offset) {
    let step = CAL.cell + CAL.gap;
    let labels = [];
    for (let month = 0; month < 12; month++) {
      let column = Math.floor((offset + D.day_of_year(new Date(year, month, 1), year)) / 7);
      let text = svg_el("text", { class: "w-cal-month", x: column * step, y: 12 });
      text.textContent = MONTHS[month].slice(0, 3);
      labels.push(text);
    }
    return labels;
  }

  function calendar(stats, year) {
    let days = D.days_in_year(year);
    let step = CAL.cell + CAL.gap;
    let offset = new Date(year, 0, 1).getDay();
    let columns = Math.ceil((offset + days) / 7);
    let most = Math.max(1, stats.days.busiest.count);
    let streak = stats.days.streak;
    let streak_from = streak.days >= 2 ? D.day_of_year(D.iso_date(streak.from), year) : -1;
    let streak_to = streak.days >= 2 ? D.day_of_year(D.iso_date(streak.to), year) : -1;
    let top_day = stats.days.busiest.count ? D.day_of_year(D.iso_date(stats.days.busiest.date), year) : -1;
    let by_day = new Map(Object.entries(stats.days.by_date).map(([date, count]) => [D.day_of_year(D.iso_date(date), year), count]));
    let cells = [];
    for (let day = 0; day < days; day++) {
      let column = Math.floor((offset + day) / 7);
      let count = by_day.get(day) || 0;
      let rect = svg_el("rect", {
        class: `w-cal-day${count ? " is-on" : ""}${day >= streak_from && day <= streak_to ? " is-streak" : ""}${day === top_day ? " is-top" : ""}`,
        x: column * step,
        y: CAL.top + ((offset + day) % 7) * step,
        width: CAL.cell,
        height: CAL.cell,
        rx: 4,
      });
      if (count) rect.style.fillOpacity = (CAL.min_glow + (1 - CAL.min_glow) * Math.sqrt(count / most)).toFixed(3);
      rect.dataset.column = String(column);
      cells.push(rect);
    }
    let svg = svg_el(
      "svg",
      { viewBox: `-2 0 ${columns * step + 2} ${CAL.top + 7 * step}`, class: "w-cal", "aria-hidden": "true" },
      [...calendar_month_labels(year, offset), ...cells],
    );
    let play = (delay = 0) => {
      for (let cell of cells) {
        animate(cell, [{ opacity: 0, transform: "scale(0.4)" }, { opacity: 1, transform: "none" }], {
          duration: 520,
          delay: delay + Number(cell.dataset.column) * 16,
        });
      }
    };
    return { node: el("div", "w-chart w-chart-cal", svg), play };
  }

  // ---- clock: trades by hour of the day, around a dial ----------------------------------------------
  const CLOCK = { size: 400, inner: 84, reach: 96, width: 9 };

  function clock_labels() {
    let middle = CLOCK.size / 2;
    let radius = CLOCK.inner + CLOCK.reach + 22;
    return [
      [0, "12 AM"],
      [6, "6 AM"],
      [12, "12 PM"],
      [18, "6 PM"],
    ].map(([hour, label]) => {
      let angle = ((hour / 24) * 360 - 90) * (Math.PI / 180);
      let text = svg_el("text", {
        class: "w-clock-label",
        x: (middle + Math.cos(angle) * radius).toFixed(1),
        y: (middle + Math.sin(angle) * radius + 4).toFixed(1),
        "text-anchor": "middle",
      });
      text.textContent = label;
      return text;
    });
  }

  function clock(stats) {
    let { hours, top_hour } = stats.clock;
    let most = Math.max(1, ...hours);
    let middle = CLOCK.size / 2;
    let spokes = hours.map((count, hour) => {
      let angle = ((hour / 24) * 360 - 90) * (Math.PI / 180);
      let from = CLOCK.inner + 8;
      let to = from + 3 + (count / most) * CLOCK.reach;
      let line = svg_el("line", {
        class: `w-clock-spoke${hour === top_hour ? " is-top" : ""}${count ? "" : " is-empty"}`,
        x1: (middle + Math.cos(angle) * from).toFixed(2),
        y1: (middle + Math.sin(angle) * from).toFixed(2),
        x2: (middle + Math.cos(angle) * to).toFixed(2),
        y2: (middle + Math.sin(angle) * to).toFixed(2),
        "stroke-width": CLOCK.width,
        pathLength: 1,
      });
      if (count) line.style.strokeOpacity = (0.35 + 0.65 * (count / most)).toFixed(3);
      return line;
    });
    let svg = svg_el("svg", { viewBox: `-30 -30 ${CLOCK.size + 60} ${CLOCK.size + 60}`, class: "w-clock", "aria-hidden": "true" }, [
      svg_el("circle", { class: "w-clock-ring", cx: middle, cy: middle, r: CLOCK.inner }),
      ...spokes,
      ...clock_labels(),
    ]);
    let centre = el("div", "w-clock-centre", [el("span", "w-clock-hour", D.hour_label(top_hour)), el("span", "w-clock-day", D.plural(most, "trade"))]);
    let play = (delay = 0) => {
      spokes.forEach((spoke, hour) => {
        animate(spoke, [{ strokeDasharray: "1", strokeDashoffset: "1" }, { strokeDasharray: "1", strokeDashoffset: "0" }], {
          duration: 640,
          delay: delay + hour * 26,
        });
      });
      D.fade(centre, { delay: delay + 500 });
    };
    return { node: el("div", "w-chart w-chart-clock", [svg, centre]), play };
  }

  // Monday to Sunday as seven small columns.
  function weekdays(stats) {
    let totals = stats.clock.weekdays;
    let most = Math.max(1, ...totals);
    let top = stats.clock.top_weekday;
    let fills = [];
    let columns = [1, 2, 3, 4, 5, 6, 0].map((weekday) => {
      let fill = el("span", "w-weekday-fill");
      fill.style.height = `${Math.max(4, (totals[weekday] / most) * 100)}%`;
      fills.push(fill);
      let column = el("div", `w-weekday${weekday === top ? " is-top" : ""}`, [el("span", "w-weekday-track", fill), el("span", "w-weekday-name", WEEKDAYS[weekday].slice(0, 3))]);
      column.title = `${WEEKDAYS[weekday]}: ${D.plural(totals[weekday], "trade")}`;
      return column;
    });
    let play = (delay = 0) => {
      fills.forEach((fill, index) => {
        animate(fill, [{ transform: "scaleY(0)" }, { transform: "none" }], { duration: 700, delay: delay + index * 60 });
      });
    };
    return { node: el("div", "w-weekdays", columns), play };
  }

  // ---- value: the user's Rolimons value over the year -----------------------------------------------
  const VALUE = { width: 1200, height: 420, top: 34, bottom: 18 };

  function value_scale(journey, year) {
    let start_s = Date.UTC(year, 0, 1) / 1000;
    let end_s = Date.UTC(year + 1, 0, 1) / 1000;
    let low = Infinity;
    let high = -Infinity;
    for (let point of journey.points) {
      low = Math.min(low, point.value, point.rap || point.value);
      high = Math.max(high, point.value, point.rap || point.value);
    }
    let pad = Math.max(1, (high - low) * 0.12);
    let floor = Math.max(0, low - pad);
    let ceiling = high + pad;
    let inner = VALUE.height - VALUE.top - VALUE.bottom;
    return {
      x: (t) => Math.min(1, Math.max(0, (t - start_s) / (end_s - start_s))) * VALUE.width,
      y: (value) => VALUE.top + (1 - (value - floor) / (ceiling - floor)) * inner,
    };
  }

  function value_path(points, scale, key) {
    return points.map((point, index) => `${index ? "L" : "M"}${scale.x(point.t).toFixed(1)} ${scale.y(point[key] || point.value).toFixed(1)}`).join(" ");
  }

  // A labelled point on the chart, placed in percent so the text stays crisp at any size.
  function value_marker(scale, point, class_name, label) {
    let marker = el("div", `w-value-marker ${class_name}`, [el("span", "w-value-dot"), el("span", "w-value-tag", label)]);
    let x = (scale.x(point.t) / VALUE.width) * 100;
    marker.style.left = `${x.toFixed(2)}%`;
    marker.style.top = `${((scale.y(point.value) / VALUE.height) * 100).toFixed(2)}%`;
    if (x > 78) marker.classList.add("is-right");
    else if (x < 12) marker.classList.add("is-left");
    return marker;
  }

  function value_hover(host, journey, scale) {
    let tip = el("div", "w-value-tip");
    tip.hidden = true;
    let dot = el("span", "w-value-dot w-value-hover-dot");
    dot.hidden = true;
    host.append(dot, tip);
    let hide = () => {
      tip.hidden = true;
      dot.hidden = true;
    };
    host.addEventListener("pointerleave", hide);
    host.addEventListener("pointermove", (event) => {
      let box = host.getBoundingClientRect();
      let x = ((event.clientX - box.left) / box.width) * VALUE.width;
      let nearest = journey.points.reduce((best, point) => (Math.abs(scale.x(point.t) - x) < Math.abs(scale.x(best.t) - x) ? point : best));
      let left = (scale.x(nearest.t) / VALUE.width) * 100;
      dot.style.left = `${left}%`;
      dot.style.top = `${(scale.y(nearest.value) / VALUE.height) * 100}%`;
      tip.replaceChildren(el("b", "", D.short(nearest.value)), el("span", "", `${D.utc_day_label(nearest.t)} · RAP ${D.short(nearest.rap)}`));
      tip.style.left = `${Math.min(86, Math.max(14, left))}%`;
      tip.hidden = false;
      dot.hidden = false;
    });
  }

  function value_chart(journey, year, options = {}) {
    let scale = value_scale(journey, year);
    let line_d = value_path(journey.points, scale, "value");
    let first_x = scale.x(journey.points[0].t).toFixed(1);
    let last_x = scale.x(journey.end.t).toFixed(1);
    let gradient_id = uid("w-value");
    let fade_stop = (offset, opacity) => {
      let stop = svg_el("stop", { offset, "stop-opacity": opacity });
      stop.style.stopColor = "var(--w-a)";
      return stop;
    };
    let area = svg_el("path", { class: "w-value-area", d: `${line_d} L${last_x} ${VALUE.height} L${first_x} ${VALUE.height} Z`, fill: `url(#${gradient_id})` });
    let rap = svg_el("path", { class: "w-value-rap", d: value_path(journey.points, scale, "rap") });
    let line = svg_el("path", { class: "w-value-line", d: line_d });
    let svg = svg_el("svg", { viewBox: `0 0 ${VALUE.width} ${VALUE.height}`, class: "w-value", preserveAspectRatio: "none", "aria-hidden": "true" }, [
      svg_el("defs", {}, [svg_el("linearGradient", { id: gradient_id, x1: 0, x2: 0, y1: 0, y2: 1 }, [fade_stop("0", 0.38), fade_stop("1", 0)])]),
      area,
      rap,
      line,
    ]);
    let markers = [
      value_marker(scale, journey.start, "is-start", `${D.utc_day_label(journey.start.t)} · ${D.short(journey.start.value)}`),
      journey.peak.t !== journey.end.t && value_marker(scale, journey.peak, "is-peak", `Peak ${D.short(journey.peak.value)} · ${D.utc_day_label(journey.peak.t)}`),
      value_marker(scale, journey.end, "is-end", `${D.utc_day_label(journey.end.t)} · ${D.short(journey.end.value)}`),
    ].filter(Boolean);
    // The drawing is uncovered from left to right, like a pen crossing the year.
    let wipe = el("div", "w-value-wipe", svg);
    let plot = el("div", "w-value-plot", [wipe, ...markers]);
    if (options.interactive) value_hover(plot, journey, scale);
    let play = (delay = 0) => {
      animate(wipe, [{ clipPath: "inset(-20% 100% -20% 0)" }, { clipPath: "inset(-20% 0 -20% 0)" }], { duration: 1700, delay, easing: D.EASE_IN_OUT });
      markers.forEach((marker, index) => animate(marker, [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { duration: 500, delay: delay + 500 + index * 600 }));
    };
    return { node: el("div", "w-chart w-chart-value", [plot, month_row(year)]), play };
  }

  // ---- skyline: one bar per trade on the day it was sent. Wins rise, losses hang below -------------
  const SKY = { width: 1200, up: 190, down: 120, bar_width: 2.6, gap: 1, min_bar: 5, max_bar: 96, flat_bar: 3 };

  function skyline_layout(bars, year) {
    let total_days = D.days_in_year(year);
    let max_diff = Math.max(1, ...bars.map((bar) => Math.abs(bar.diff)));
    let stacks = new Map();
    let specs = bars.map((bar) => {
      let day = Math.min(total_days - 1, Math.max(0, D.day_of_year(bar.at, year)));
      let stack = stacks.get(day) || { up: 0, down: 0 };
      stacks.set(day, stack);
      let decided = bar.outcome === "win" || bar.outcome === "loss";
      let height = decided ? SKY.min_bar + Math.sqrt(Math.abs(bar.diff) / max_diff) * (SKY.max_bar - SKY.min_bar) : SKY.flat_bar;
      let side = bar.outcome === "loss" ? "down" : "up";
      let offset = stack[side];
      stack[side] += height + SKY.gap;
      return { bar, day, side, offset, height, x: ((day + 0.5) / total_days) * SKY.width - SKY.bar_width / 2 };
    });
    let tallest = { up: 1, down: 1 };
    for (let stack of stacks.values()) {
      tallest.up = Math.max(tallest.up, stack.up);
      tallest.down = Math.max(tallest.down, stack.down);
    }
    // A very busy day must still fit.
    let scale = Math.min(1, SKY.up / tallest.up, SKY.down / tallest.down);
    for (let spec of specs) {
      spec.height *= scale;
      spec.y = spec.side === "up" ? SKY.up - (spec.offset * scale + spec.height) : SKY.up + SKY.gap + spec.offset * scale;
    }
    return specs;
  }

  function skyline_tip_text(bar) {
    if (bar.outcome === "win" || bar.outcome === "loss") return `${D.signed(bar.diff)} today`;
    return bar.outcome === "even" ? "Even today" : "Not priced";
  }

  function skyline_hover(host, svg, specs_by_id) {
    let tip = el("div", "w-sky-tip");
    tip.hidden = true;
    host.append(tip);
    let show = (event) => {
      let spec = specs_by_id.get(event.target?.dataset?.id);
      tip.hidden = !spec;
      if (!spec) return;
      let { bar } = spec;
      tip.replaceChildren(
        el("span", "w-sky-tip-date", D.day_label(bar.at)),
        el("span", "", bar.partner ? `with ${bar.partner}` : ""),
        el("b", bar.outcome === "win" ? "is-win" : bar.outcome === "loss" ? "is-loss" : "", skyline_tip_text(bar)),
      );
      let box = host.getBoundingClientRect();
      let left = Math.min(box.width - tip.offsetWidth - 4, Math.max(4, event.clientX - box.left - tip.offsetWidth / 2));
      tip.style.left = `${left}px`;
      tip.style.top = `${Math.max(0, event.clientY - box.top - tip.offsetHeight - 14)}px`;
    };
    svg.addEventListener("pointermove", show);
    svg.addEventListener("pointerdown", show);
    svg.addEventListener("pointerleave", () => {
      tip.hidden = true;
    });
  }

  function skyline(bars, year, options = {}) {
    let specs = skyline_layout(bars, year);
    let total_days = D.days_in_year(year);
    let specs_by_id = new Map();
    let rects = specs.map((spec) => {
      let tone = spec.bar.outcome === "win" ? "is-win" : spec.bar.outcome === "loss" ? "is-loss" : "is-flat";
      let rect = svg_el("rect", {
        class: `w-sky-bar ${tone} is-${spec.side}`,
        x: spec.x.toFixed(2),
        y: spec.y.toFixed(2),
        width: SKY.bar_width,
        height: Math.max(1, spec.height).toFixed(2),
        rx: 0.6,
      });
      rect.dataset.id = spec.bar.id;
      specs_by_id.set(spec.bar.id, spec);
      return rect;
    });
    let svg = svg_el("svg", { viewBox: `0 0 ${SKY.width} ${SKY.up + SKY.down}`, class: "w-sky", preserveAspectRatio: "none", "aria-hidden": "true" }, [
      svg_el("line", { class: "w-sky-base", x1: 0, x2: SKY.width, y1: SKY.up, y2: SKY.up }),
      ...rects,
    ]);
    let plot = el("div", "w-sky-plot", svg);
    if (options.interactive) skyline_hover(plot, svg, specs_by_id);
    let play = (delay = 0) => {
      specs.forEach((spec, index) => {
        animate(rects[index], [{ transform: "scaleY(0)", opacity: 0 }, { transform: "none", opacity: 1 }], {
          duration: 520,
          delay: delay + (spec.day / total_days) * 1200,
        });
      });
    };
    return { node: el("div", "w-chart w-chart-sky", [plot, month_row(year)]), play };
  }

  // ---- timeline: when in the year each badge was earned ---------------------------------------------
  function timeline(milestones, year) {
    let days = D.days_in_year(year);
    let track = el("div", "w-timeline-track");
    let dots = milestones.map((badge) => {
      let dot = el("span", "w-timeline-dot");
      dot.style.left = `${((D.day_of_year(badge.at, year) + 0.5) / days) * 100}%`;
      dot.title = `${badge.label} · ${D.day_label(badge.at)}`;
      track.append(dot);
      return dot;
    });
    let play = (delay = 0) => {
      dots.forEach((dot, index) => {
        animate(dot, [{ opacity: 0, transform: "translate(-50%, -50%) scale(0.3)" }, { opacity: 1, transform: "translate(-50%, -50%) scale(1)" }], { duration: 520, delay: delay + index * 110 });
      });
    };
    return { node: el("div", "w-chart w-chart-timeline", [track, month_row(year)]), play };
  }

  // ---- signature: six axes of how the user trades, as one shape -------------------------------------
  const RADAR = { size: 420, radius: 150, rings: 4, label_gap: 30, min_share: 0.06 };

  function radar_point(index, count, radius) {
    let middle = RADAR.size / 2;
    let angle = ((index / count) * 360 - 90) * (Math.PI / 180);
    return [middle + Math.cos(angle) * radius, middle + Math.sin(angle) * radius];
  }

  const radar_points = (points) => points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");

  // The shape's corners for a set of axes (shared with the pictures, which draw it on a canvas).
  function radar_shape(axes, radius = RADAR.radius) {
    return axes.map((axis, i) => {
      let angle = ((i / axes.length) * 360 - 90) * (Math.PI / 180);
      let reach = radius * Math.max(RADAR.min_share, axis.score);
      return [Math.cos(angle) * reach, Math.sin(angle) * reach];
    });
  }

  // axes: [{ key, label, score (0..1), text }].
  function radar(axes) {
    let middle = RADAR.size / 2;
    let count = axes.length;
    let ring = (share) => radar_points(axes.map((_, i) => radar_point(i, count, RADAR.radius * share)));
    let rings = Array.from({ length: RADAR.rings }, (_, i) => svg_el("polygon", { class: "w-radar-ring", points: ring((i + 1) / RADAR.rings) }));
    let spokes = axes.map((_, i) => {
      let [x, y] = radar_point(i, count, RADAR.radius);
      return svg_el("line", { class: "w-radar-spoke", x1: middle, y1: middle, x2: x.toFixed(1), y2: y.toFixed(1) });
    });
    let corners = radar_shape(axes).map(([x, y]) => [middle + x, middle + y]);
    let fill_id = uid("radar");
    let shape = svg_el("polygon", { class: "w-radar-shape", points: radar_points(corners), fill: `url(#${fill_id})` });
    let dots = corners.map(([x, y]) => svg_el("circle", { class: "w-radar-dot", cx: x.toFixed(1), cy: y.toFixed(1), r: 5 }));
    let labels = axes.flatMap((axis, i) => {
      let [x, y] = radar_point(i, count, RADAR.radius + RADAR.label_gap);
      let anchor = Math.abs(x - middle) < 8 ? "middle" : x > middle ? "start" : "end";
      // The top and bottom labels sit clear of the shape; the side ones are centred on their spoke.
      let shift = Math.abs(x - middle) < 8 ? (y < middle ? -14 : 12) : 0;
      let name = svg_el("text", { class: "w-radar-label", x: x.toFixed(1), y: (y + shift - 4).toFixed(1), "text-anchor": anchor });
      name.textContent = axis.label;
      let value = svg_el("text", { class: "w-radar-value", x: x.toFixed(1), y: (y + shift + 16).toFixed(1), "text-anchor": anchor });
      value.textContent = axis.text;
      return [name, value];
    });
    let svg = svg_el("svg", { viewBox: `-110 -46 ${RADAR.size + 220} ${RADAR.size + 92}`, class: "w-radar", role: "img", "aria-label": axes.map((axis) => `${axis.label}: ${axis.text}`).join(", ") }, [
      svg_el("defs", {}, [hue_gradient(fill_id, RADAR.size)]),
      ...rings,
      ...spokes,
      shape,
      ...dots,
      ...labels,
    ]);
    shape.style.transformOrigin = `${middle}px ${middle}px`;
    let play = (delay = 0) => {
      animate(shape, [{ transform: "scale(0.2)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 1100, delay });
      dots.forEach((dot, i) => animate(dot, [{ opacity: 0 }, { opacity: 1 }], { duration: 400, delay: delay + 700 + i * 60 }));
      labels.forEach((label, i) => animate(label, [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: delay + 300 + Math.floor(i / 2) * 80 }));
    };
    return { node: el("div", "w-chart w-chart-radar", svg), play };
  }

  // ---- versus: last year against this one, a pair of bars per measure ---------------------------------
  // rows: [{ label, before, now, format(n) }]; years: [last year, this year].
  function versus(rows, years) {
    let fills = [];
    let lines = rows.map((row) => {
      let most = Math.max(1, row.before, row.now);
      let bar = (n, side) => {
        let fill = el("span", `w-vs-fill is-${side}`);
        fill.style.width = `${Math.max(1.5, (Math.max(0, n) / most) * 100)}%`;
        fills.push(fill);
        return el("div", `w-vs-bar is-${side}`, [el("span", "w-vs-track", fill), el("span", "w-vs-num", row.format(n))]);
      };
      return el("div", "w-vs-row", [el("span", "w-vs-label", row.label), bar(row.before, "before"), bar(row.now, "now")]);
    });
    let legend = el("div", "w-vs-legend", [el("span", "is-before", String(years[0])), el("span", "is-now", String(years[1]))]);
    let play = (delay = 0) => {
      fills.forEach((fill, i) => animate(fill, [{ transform: "scaleX(0)" }, { transform: "none" }], { duration: 820, delay: delay + i * 70 }));
    };
    return { node: el("div", "w-chart w-vs", [legend, ...lines]), play };
  }

  // ---- taste: Rolimons demand of what came in and what went out ----------------------------------------
  const TASTE_PARTS = [
    ["high", "High demand"],
    ["normal", "Normal"],
    ["low", "Low or none"],
  ];

  function taste_bars(taste) {
    let segments = [];
    let row = (label, side) => {
      let parts = TASTE_PARTS.map(([key]) => {
        let part = el("span", `w-taste-part is-${key}`);
        part.style.flexGrow = String(side[key]);
        segments.push(part);
        return part;
      });
      let share = side.known ? Math.round((side.high / side.known) * 100) : 0;
      return el("div", "w-taste-row", [el("span", "w-taste-label", label), el("div", "w-taste-bar", parts), el("span", "w-taste-share", `${share}% high`)]);
    };
    let legend = el("div", "w-taste-legend", TASTE_PARTS.map(([key, label]) => el("span", `is-${key}`, label)));
    let play = (delay = 0) => {
      segments.forEach((part, i) => animate(part, [{ transform: "scaleX(0)" }, { transform: "none" }], { duration: 760, delay: delay + i * 60 }));
    };
    return { node: el("div", "w-chart w-taste", [row("Came in", taste.in), row("Went out", taste.out), legend]), play };
  }

  return { wave, calendar, clock, weekdays, value_chart, skyline, skyline_layout, timeline, radar, radar_shape, versus, taste_bars, SKY, RADAR };
})();
