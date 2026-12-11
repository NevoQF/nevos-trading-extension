// Trading Wrapped: turns a year of completed trades into the numbers the recap page shows.
// Pure functions, no network and no storage, so the same code runs in the page and in tests.
(function (root) {
  "use strict";

  // Roblox keeps 30% of Robux moved in a trade.
  const ROBUX_KEEP_RATE = 0.7;
  // Sides within 1% of each other count as an even trade.
  const EVEN_MARGIN = 0.01;
  const NIGHT_END_HOUR = 5;
  const TOP_LIST_SIZE = 5;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const DAY_S = 24 * 60 * 60;
  // Rolimons scans once a day; a jump across a longer gap is not one day's change.
  const JOURNEY_MAX_DAY_GAP_S = 3 * DAY_S;
  const HOUR_MS = 60 * 60 * 1000;
  // Rolimons demand: -1 none, 0 terrible, 1 low, 2 normal, 3 high, 4 amazing.
  const DEMAND_HIGH_MIN = 3;
  const DEMAND_LOW_MAX = 1;
  // Item values the taste slide sorts pickups into.
  const VALUE_BANDS = [1e4, 1e5, 1e6];
  const BIG_FISH_SHOWN = 3;
  // The signature's scales: where each axis is empty and where it is full.
  const SIGNATURE = {
    trades_full: 2000,
    items_full: 1000,
    size_empty: 1e3,
    size_full: 1e7,
    risky_share_full: 0.4,
    hold_full_ms: HOUR_MS,
    hold_empty_ms: 90 * DAY_MS,
    per_day_full: 10,
  };
  const SIGNATURE_WORDS = {
    volume: "High volume",
    variety: "Wide range",
    size: "Big ticket",
    risk: "Risk taker",
    wins: "Sharp eye",
    speed: "Fast hands",
  };

  const ARCHETYPE_RULES = {
    selective_max_trades: 10,
    sharp_min_win_rate: 0.7,
    sharp_min_decided: 10,
    shape_min_share: 0.5,
    // Read trades needed before the trade shapes say anything (fewer if the year has fewer).
    shape_min_read: 20,
    regular_min_share: 0.2,
    regular_min_trades: 5,
    night_min_share: 0.35,
    marathon_min_days: 7,
    flipper_min_trades: 150,
  };

  // Wrapped covers the year that just ended until November, then the running year.
  function wrapped_year(now = new Date()) {
    return now.getMonth() >= 10 ? now.getFullYear() : now.getFullYear() - 1;
  }

  function format_short(n) {
    let value = Number(n) || 0;
    let abs = Math.abs(value);
    let sign = value < 0 ? "-" : "";
    let trim = (x, digits) => String(Number(x.toFixed(digits)));
    if (abs >= 1e9) return `${sign}${trim(abs / 1e9, 1)}B`;
    if (abs >= 1e6) return `${sign}${trim(abs / 1e6, abs >= 1e8 ? 0 : 1)}M`;
    if (abs >= 1e3) return `${sign}${trim(abs / 1e3, abs >= 1e5 ? 0 : 1)}K`;
    return `${sign}${Math.round(abs)}`;
  }

  function percent(share) {
    return `${Math.round(share * 100)}%`;
  }

  // "9 minutes", "3 hours", "2 days", "5 weeks", "4 months".
  function format_duration(ms) {
    let minutes = Math.max(0, Math.round((Number(ms) || 0) / 60000));
    let unit = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    if (minutes < 60) return unit(Math.max(1, minutes), "minute");
    let hours = Math.round(minutes / 60);
    if (hours < 48) return unit(hours, "hour");
    let days = Math.round(hours / 24);
    if (days < 21) return unit(days, "day");
    if (days < 90) return unit(Math.round(days / 7), "week");
    return unit(Math.round(days / 30), "month");
  }

  const clamp01 = (n) => Math.min(1, Math.max(0, Number(n) || 0));

  // Local date parts of a timestamp; offset_min is minutes east of UTC (tests pass a fixed one).
  function local_parts(at, offset_min) {
    let offset = Number.isFinite(offset_min) ? offset_min : -new Date(at).getTimezoneOffset();
    let d = new Date(at + offset * 60000);
    let pad = (n) => String(n).padStart(2, "0");
    return {
      month: d.getUTCMonth(),
      weekday: d.getUTCDay(),
      hour: d.getUTCHours(),
      date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
      day_number: Math.floor(d.getTime() / DAY_MS),
    };
  }

  function side_total(items, robux, value_of) {
    let total = Math.max(0, Number(robux) || 0);
    for (let item of items || []) total += Math.max(0, Number(value_of(item)) || 0);
    return total;
  }

  // One trade with both sides priced. diff > 0 means the user came out ahead at today's values.
  // A trade that is listed but not read yet (no gave/got) keeps its date and partner; read is false.
  function price_trade(trade, value_of) {
    let read = Array.isArray(trade.gave) && Array.isArray(trade.got);
    let gave_total = read ? side_total(trade.gave, trade.gave_robux, value_of) : 0;
    let got_robux = Math.round((Number(trade.got_robux) || 0) * ROBUX_KEEP_RATE);
    let got_total = read ? side_total(trade.got, got_robux, value_of) : 0;
    let diff = got_total - gave_total;
    let priced = gave_total > 0 && got_total > 0;
    let outcome = "unknown";
    if (priced) {
      let margin = EVEN_MARGIN * Math.max(gave_total, got_total);
      outcome = Math.abs(diff) < margin ? "even" : diff > 0 ? "win" : "loss";
    }
    return {
      id: String(trade.id),
      at: Number(trade.at) || 0,
      partner: trade.partner || null,
      read,
      gave: trade.gave || [],
      got: trade.got || [],
      gave_robux: Number(trade.gave_robux) || 0,
      got_robux,
      gave_total,
      got_total,
      diff,
      outcome,
    };
  }

  function longest_streak(day_numbers, date_by_day) {
    let days = [...day_numbers].sort((a, b) => a - b);
    let best = { days: 0, from: "", to: "" };
    let run_start = 0;
    for (let i = 0; i < days.length; i++) {
      if (i > 0 && days[i] !== days[i - 1] + 1) run_start = i;
      let length = i - run_start + 1;
      if (length > best.days)
        best = { days: length, from: date_by_day.get(days[run_start]), to: date_by_day.get(days[i]) };
    }
    return best;
  }

  function pick_archetype(stats) {
    let rules = ARCHETYPE_RULES;
    let count = stats.count;
    // Shares of trade shapes only make sense over the trades that have been read, and over enough of them.
    let read = Math.max(1, stats.read.done);
    let shapes_known = stats.read.done >= Math.min(count, rules.shape_min_read);
    let decided = stats.outcomes.wins + stats.outcomes.losses;
    let top = stats.partners.top[0];
    let plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    if (count < rules.selective_max_trades)
      return {
        key: "selective",
        title: "The Selective",
        reason: `Only ${plural(count, "trade")} all year. You pick your moments.`,
      };
    if (decided >= rules.sharp_min_decided && stats.outcomes.win_rate >= rules.sharp_min_win_rate)
      return {
        key: "sharp",
        title: "The Sharp",
        reason: `${percent(stats.outcomes.win_rate)} of your trades look like wins at today's values.`,
      };
    if (shapes_known && stats.shape.upgrades / read >= rules.shape_min_share)
      return {
        key: "upgrader",
        title: "The Upgrader",
        reason: `In ${percent(stats.shape.upgrades / read)} of your trades you gave more items than you got back.`,
      };
    if (shapes_known && stats.shape.downgrades / read >= rules.shape_min_share)
      return {
        key: "downgrader",
        title: "The Downgrader",
        reason: `In ${percent(stats.shape.downgrades / read)} of your trades you took more items than you gave.`,
      };
    if (top && top.trades >= rules.regular_min_trades && top.trades / count >= rules.regular_min_share)
      return {
        key: "regular",
        title: "The Regular",
        reason: `${top.trades} of your ${count} trades were with ${top.name || `User ${top.id}`}.`,
      };
    if (stats.clock.night_share >= rules.night_min_share)
      return {
        key: "night_owl",
        title: "The Night Owl",
        reason: `${percent(stats.clock.night_share)} of your trades were sent between midnight and 5 AM.`,
      };
    if (stats.days.streak.days >= rules.marathon_min_days)
      return {
        key: "marathoner",
        title: "The Marathoner",
        reason: `You completed trades ${stats.days.streak.days} days in a row.`,
      };
    if (count >= rules.flipper_min_trades)
      return {
        key: "flipper",
        title: "The Flipper",
        reason: `${count} trades. Items rarely stay with you for long.`,
      };
    return {
      key: "steady",
      title: "The Steady Hand",
      reason: `${count} trades on ${plural(stats.days.active, "day")}, and no single habit took over.`,
    };
  }

  function new_tally() {
    return {
      partner_rows: new Map(),
      item_rows: new Map(),
      months: Array.from({ length: 12 }, () => ({ count: 0, moved: 0, net: 0 })),
      grid: Array.from({ length: 7 }, () => new Array(24).fill(0)),
      day_counts: new Map(),
      date_by_day: new Map(),
      outcomes: { wins: 0, losses: 0, even: 0, unknown: 0, win_rate: 0 },
      shape: { upgrades: 0, downgrades: 0, swaps: 0 },
      value: { gave: 0, got: 0, net: 0, robux_gave: 0, robux_got: 0, biggest: null },
      items: { gave_count: 0, got_count: 0, unique: 0, top: [], priciest_got: null, best_serial: null },
      // copy id -> [{ side, at, item, partner }], for how long each copy stayed
      copies: new Map(),
      taste: new_taste(),
      best: null,
      worst: null,
      night: 0,
      read: 0,
    };
  }

  function tally_partner(tally, partner) {
    if (partner?.id == null) return;
    let key = String(partner.id);
    let row = tally.partner_rows.get(key);
    if (!row) {
      row = { id: partner.id, name: partner.name || "", trades: 0 };
      tally.partner_rows.set(key, row);
    }
    row.trades += 1;
    // The newest name wins: people rename.
    if (partner.name) row.name = partner.name;
  }

  function new_side_taste() {
    return { known: 0, high: 0, normal: 0, low: 0, projected: 0, rare: 0, risky: 0 };
  }

  function new_taste() {
    return { in: new_side_taste(), out: new_side_taste(), bands: new Array(VALUE_BANDS.length + 1).fill(0) };
  }

  // What kind of items moved: Rolimons demand, projected and rare flags (info_of may know nothing).
  function tally_taste(tally, item, side, value_of, info_of) {
    let info = info_of ? info_of(item) : null;
    let row = tally.taste[side];
    if (info) {
      let demand = Number(info.demand);
      if (Number.isFinite(demand) && demand >= 0) {
        row.known += 1;
        if (demand >= DEMAND_HIGH_MIN) row.high += 1;
        else if (demand <= DEMAND_LOW_MAX) row.low += 1;
        else row.normal += 1;
        // Risky, counted once, among items whose demand is known: low demand, or projected.
        if (demand <= DEMAND_LOW_MAX || info.projected) row.risky += 1;
      }
      if (info.projected) row.projected += 1;
      if (info.rare) row.rare += 1;
    }
    if (side !== "in") return;
    let value = Math.max(0, Number(value_of(item)) || 0);
    if (value <= 0) return;
    let band = VALUE_BANDS.findIndex((edge) => value < edge);
    tally.taste.bands[band === -1 ? VALUE_BANDS.length : band] += 1;
  }

  // A serialized copy is known by its item and serial, which both trade endpoints report; otherwise by its
  // copy id (v1 and v2 ids never match each other).
  function tally_copy(tally, item, side, trade) {
    let serial = Number(item.serial);
    let key = serial > 0 ? `s:${item.type || "Asset"}:${item.id}#${serial}` : item.copy;
    if (!key) return;
    let events = tally.copies.get(key);
    if (!events) tally.copies.set(key, (events = []));
    events.push({ side, at: trade.at, item, partner: trade.partner || null });
  }

  // side is "in" (the user got it) or "out" (the user gave it).
  function tally_item(tally, item, side, trade, value_of) {
    let key = `${item.type || "Asset"}:${item.id}`;
    let row = tally.item_rows.get(key);
    if (!row) {
      row = { id: String(item.id), type: item.type || "Asset", name: item.name || "", times: 0, in: 0, out: 0 };
      tally.item_rows.set(key, row);
    }
    row.times += 1;
    row[side] += 1;
    if (side !== "in") return;
    let item_value = Math.max(0, Number(value_of(item)) || 0);
    if (!tally.items.priciest_got || item_value > tally.items.priciest_got.value)
      tally.items.priciest_got = { item, value: item_value, trade_id: trade.id, at: trade.at };
    let serial = Number(item.serial);
    if (item.serial != null && serial > 0 && (!tally.items.best_serial || serial < tally.items.best_serial.serial))
      tally.items.best_serial = { item, serial, trade_id: trade.id, at: trade.at };
  }

  function tally_outcome(tally, trade) {
    let { outcomes } = tally;
    if (trade.outcome === "win") outcomes.wins += 1;
    else if (trade.outcome === "loss") outcomes.losses += 1;
    else if (trade.outcome === "even") outcomes.even += 1;
    else outcomes.unknown += 1;
    if (trade.outcome === "win" && (!tally.best || trade.diff > tally.best.diff)) tally.best = trade;
    if (trade.outcome === "loss" && (!tally.worst || trade.diff < tally.worst.diff)) tally.worst = trade;
    if (trade.gave.length > trade.got.length) tally.shape.upgrades += 1;
    else if (trade.gave.length < trade.got.length) tally.shape.downgrades += 1;
    else tally.shape.swaps += 1;
  }

  function tally_time(tally, trade, size, offset_min) {
    let parts = local_parts(trade.at, offset_min);
    let month = tally.months[parts.month];
    month.count += 1;
    month.moved += size;
    month.net += trade.outcome === "unknown" ? 0 : trade.diff;
    tally.grid[parts.weekday][parts.hour] += 1;
    if (parts.hour < NIGHT_END_HOUR) tally.night += 1;
    tally.day_counts.set(parts.day_number, (tally.day_counts.get(parts.day_number) || 0) + 1);
    tally.date_by_day.set(parts.day_number, parts.date);
  }

  // Items, values and results of one trade that has been read.
  function tally_detail(tally, trade, value_of, info_of) {
    let { value, items } = tally;
    let size = Math.max(trade.gave_total, trade.got_total);
    for (let item of trade.gave) {
      tally_item(tally, item, "out", trade, value_of);
      tally_taste(tally, item, "out", value_of, info_of);
      tally_copy(tally, item, "out", trade);
    }
    for (let item of trade.got) {
      tally_item(tally, item, "in", trade, value_of);
      tally_taste(tally, item, "in", value_of, info_of);
      tally_copy(tally, item, "in", trade);
    }
    items.gave_count += trade.gave.length;
    items.got_count += trade.got.length;
    value.gave += trade.gave_total;
    value.got += trade.got_total;
    value.robux_gave += trade.gave_robux;
    value.robux_got += trade.got_robux;
    if (!value.biggest || size > Math.max(value.biggest.gave_total, value.biggest.got_total)) value.biggest = trade;
    tally_outcome(tally, trade);
    tally.read += 1;
    return size;
  }

  function tally_trade(tally, trade, value_of, options) {
    tally_partner(tally, trade.partner);
    let size = trade.read ? tally_detail(tally, trade, value_of, options.info_of) : 0;
    tally_time(tally, trade, size, options.offset_min);
  }

  // How long copies stayed: each time a copy came in and later went out is one hold.
  // { count, fastest: { item, hold_ms, at, from, to }, median_ms, within_day }, or null with no holds.
  function flips_of(copies) {
    let holds = [];
    for (let events of copies.values()) {
      let came = null;
      for (let event of events) {
        if (event.side === "in") came = event;
        else if (came && event.at >= came.at) {
          holds.push({ item: came.item, hold_ms: event.at - came.at, at: event.at, from: came.partner, to: event.partner });
          came = null;
        }
      }
    }
    if (!holds.length) return null;
    holds.sort((a, b) => a.hold_ms - b.hold_ms);
    let middle = holds[Math.floor((holds.length - 1) / 2)];
    return { count: holds.length, fastest: holds[0], median_ms: middle.hold_ms, within_day: holds.filter((hold) => hold.hold_ms < DAY_MS).length };
  }

  // Partners on Rolimons' value leaderboard (richest: Map of id -> { rank, value, name }), highest first.
  function big_fish_of(partner_rows, richest) {
    if (!richest || !richest.size) return null;
    let fish = [];
    for (let row of partner_rows.values()) {
      let hit = richest.get(String(row.id));
      if (hit) fish.push({ id: row.id, name: row.name || hit.name || "", trades: row.trades, rank: hit.rank, value: hit.value });
    }
    fish.sort((a, b) => a.rank - b.rank);
    return { count: fish.length, top: fish.slice(0, BIG_FISH_SHOWN), board: richest.size };
  }

  function busiest_day(tally) {
    let best = { date: "", count: 0 };
    for (let [day_number, count] of tally.day_counts) {
      if (count > best.count) best = { date: tally.date_by_day.get(day_number), count };
    }
    return best;
  }

  function peak_hour(grid) {
    let peak = { weekday: 0, hour: 0, count: 0 };
    for (let weekday = 0; weekday < 7; weekday++) {
      for (let hour = 0; hour < 24; hour++) {
        if (grid[weekday][hour] > peak.count) peak = { weekday, hour, count: grid[weekday][hour] };
      }
    }
    return peak;
  }

  // Totals per weekday and per hour of the day, and the busiest of each (the earliest one on a tie).
  function clock_totals(grid) {
    let weekdays = grid.map((hours) => hours.reduce((sum, count) => sum + count, 0));
    let hours = Array.from({ length: 24 }, (_, hour) => grid.reduce((sum, weekday) => sum + weekday[hour], 0));
    return { weekdays, hours, top_weekday: weekdays.indexOf(Math.max(...weekdays)), top_hour: hours.indexOf(Math.max(...hours)) };
  }

  function skyline_bar(trade) {
    return {
      id: trade.id,
      at: trade.at,
      size: Math.max(trade.gave_total, trade.got_total),
      diff: trade.outcome === "unknown" ? 0 : trade.diff,
      outcome: trade.outcome,
      partner: trade.partner?.name || "",
    };
  }

  // trades: every listed trade of the year; the ones already read carry gave/got.
  function compute(trades, value_of, options = {}) {
    let priced = (Array.isArray(trades) ? trades : [])
      .map((trade) => price_trade(trade, value_of))
      .sort((a, b) => a.at - b.at);
    let tally = new_tally();
    for (let trade of priced) tally_trade(tally, trade, value_of, options);

    let count = priced.length;
    let { outcomes, value, items, months } = tally;
    let decided = outcomes.wins + outcomes.losses;
    outcomes.win_rate = decided ? outcomes.wins / decided : 0;
    value.net = value.got - value.gave;
    items.unique = tally.item_rows.size;
    items.top = [...tally.item_rows.values()].sort((a, b) => b.times - a.times).slice(0, TOP_LIST_SIZE);
    let busiest_month = 0;
    for (let i = 1; i < 12; i++) if (months[i].count > months[busiest_month].count) busiest_month = i;
    let by_date = {};
    for (let [day_number, day_count] of tally.day_counts) by_date[tally.date_by_day.get(day_number)] = day_count;

    let stats = {
      count,
      read: { done: tally.read, total: count },
      first_at: count ? priced[0].at : 0,
      last_at: count ? priced[count - 1].at : 0,
      partners: {
        count: tally.partner_rows.size,
        top: [...tally.partner_rows.values()].sort((a, b) => b.trades - a.trades).slice(0, TOP_LIST_SIZE),
      },
      items,
      value,
      outcomes,
      best: tally.best,
      worst: tally.worst,
      months,
      busiest_month,
      days: {
        busiest: busiest_day(tally),
        active: tally.day_counts.size,
        streak: longest_streak(tally.day_counts.keys(), tally.date_by_day),
        by_date,
      },
      clock: { grid: tally.grid, peak: peak_hour(tally.grid), night_share: count ? tally.night / count : 0, ...clock_totals(tally.grid) },
      shape: tally.shape,
      bars: priced.filter((trade) => trade.read).map(skyline_bar),
      flips: flips_of(tally.copies),
      taste: tally.taste,
      big_fish: big_fish_of(tally.partner_rows, options.richest),
      archetype: null,
    };
    stats.archetype = count ? pick_archetype(stats) : null;
    return stats;
  }

  // The year's trading signature: six axes from 0 to 1, each with the number behind it.
  // [{ key, label, score, text }] in a fixed order, so two shapes can be compared side by side.
  function signature(stats) {
    let moved = stats.items.gave_count + stats.items.got_count;
    let average = moved ? (stats.value.gave + stats.value.got) / moved : 0;
    let taste_in = stats.taste?.in;
    let risky = taste_in && taste_in.known ? Math.min(1, (Number(taste_in.risky) || 0) / taste_in.known) : null;
    let decided = stats.outcomes.wins + stats.outcomes.losses;
    let log_share = (n, full_at) => clamp01(Math.log10(Math.max(0, n) + 1) / Math.log10(full_at + 1));
    let per_day = stats.days.active ? stats.count / stats.days.active : 0;
    let speed = stats.flips
      ? {
          score: clamp01(1 - Math.log10(Math.max(SIGNATURE.hold_full_ms, stats.flips.median_ms) / SIGNATURE.hold_full_ms) / Math.log10(SIGNATURE.hold_empty_ms / SIGNATURE.hold_full_ms)),
          text: `${format_duration(stats.flips.median_ms)} held`,
        }
      : { score: log_share(per_day, SIGNATURE.per_day_full), text: `${per_day.toFixed(1)} a day` };
    return [
      { key: "volume", label: "Volume", score: log_share(stats.count, SIGNATURE.trades_full), text: `${stats.count.toLocaleString("en-US")} trades` },
      { key: "variety", label: "Variety", score: log_share(stats.items.unique, SIGNATURE.items_full), text: `${stats.items.unique.toLocaleString("en-US")} items` },
      {
        key: "size",
        label: "Item size",
        score: average > 0 ? clamp01((Math.log10(average) - Math.log10(SIGNATURE.size_empty)) / (Math.log10(SIGNATURE.size_full) - Math.log10(SIGNATURE.size_empty))) : 0,
        text: `${format_short(average)} average`,
      },
      { key: "risk", label: "Risk", score: risky === null ? 0.5 : clamp01(risky / SIGNATURE.risky_share_full), text: risky === null ? "Unknown" : `${percent(risky)} risky` },
      { key: "wins", label: "Win rate", score: decided ? stats.outcomes.win_rate : 0.5, text: decided ? percent(stats.outcomes.win_rate) : "Unknown" },
      { key: "speed", label: "Speed", score: speed.score, text: speed.text },
    ];
  }

  // Two words for a signature: its two strongest axes.
  function signature_words(axes) {
    let [first, second] = [...axes].sort((a, b) => b.score - a.score);
    return [first, second].filter(Boolean).map((axis) => SIGNATURE_WORDS[axis.key]);
  }

  // The largest one-scan rise and fall of the value, each as { t, delta }, or null.
  function journey_day_moves(series) {
    let best_day = null;
    let worst_day = null;
    for (let i = 1; i < series.length; i++) {
      if (series[i].t - series[i - 1].t > JOURNEY_MAX_DAY_GAP_S) continue;
      let delta = series[i].value - series[i - 1].value;
      if (delta > 0 && (!best_day || delta > best_day.delta)) best_day = { t: series[i].t, delta };
      if (delta < 0 && (!worst_day || delta < worst_day.delta)) worst_day = { t: series[i].t, delta };
    }
    return { best_day, worst_day };
  }

  // points: Rolimons' daily scans, [{ t (seconds, UTC midnight), value, rap, count }].
  // Returns how the user's value moved over the year, starting from the last scan before it.
  function journey(points, year) {
    let start_s = Date.UTC(year, 0, 1) / 1000;
    let end_s = Date.UTC(year + 1, 0, 1) / 1000;
    let sorted = (Array.isArray(points) ? points : [])
      .filter((point) => Number.isFinite(point?.t) && Number.isFinite(point?.value))
      .sort((a, b) => a.t - b.t);
    let inside = sorted.filter((point) => point.t >= start_s && point.t < end_s);
    if (inside.length < 2) return null;
    let before = sorted.filter((point) => point.t < start_s).pop();
    let series = before ? [before, ...inside] : inside;
    let start = series[0];
    let end = series[series.length - 1];
    let peak = inside[0];
    let low = inside[0];
    for (let point of inside) {
      if (point.value > peak.value) peak = point;
      if (point.value < low.value) low = point;
    }
    let delta = end.value - start.value;
    return {
      points: series,
      start,
      end,
      delta,
      pct: start.value > 0 ? delta / start.value : null,
      peak,
      low,
      ...journey_day_moves(series),
    };
  }

  const BADGE_WORDS = { uaid: "UAID", kotn: "KOTN", ugc: "UGC", rap: "RAP" };
  const BADGE_SMALL_WORDS = new Set(["of", "to", "the", "and", "a", "an", "item", "items", "valued"]);

  function badge_words(text) {
    return text
      .split("_")
      .filter(Boolean)
      .map((word) => BADGE_WORDS[word] || (BADGE_SMALL_WORDS.has(word) ? word : word[0].toUpperCase() + word.slice(1)))
      .join(" ");
  }

  function badge_amount(digits, unit) {
    return `${Number(digits).toLocaleString("en-US")}${(unit || "").toUpperCase()}`;
  }

  function badge_owned_thing(count, thing) {
    let name = badge_words(thing);
    if (count > 1) return `Owned ${count} ${name}${/s$/.test(name) ? "" : " items"}`;
    return `Owned ${/^[aeiou]/i.test(name) ? "an" : "a"} ${name}`;
  }

  // A readable line for a Rolimons badge key such as value_5m or create_1000_trade_ads.
  function badge_label(key) {
    let k = String(key || "");
    let m;
    if (k === "verified") return "Verified on Rolimons";
    if (k === "own_all_asset_types") return "Owned every type of limited";
    if (k === "own_1_serial_1") return "Owned a serial #1";
    if (k === "own_1_serial_1_to_9") return "Owned a single-digit serial";
    if ((m = /^value_(\d+)([kmb]?)$/.exec(k))) return `Reached ${badge_amount(m[1], m[2])} value`;
    if ((m = /^rap_(\d+)([kmb]?)$/.exec(k))) return `Reached ${badge_amount(m[1], m[2])} RAP`;
    if ((m = /^create_(\d+)_trade_ads?$/.exec(k))) return `Posted ${badge_amount(m[1])} trade ads`;
    if ((m = /^own_(\d+)_items$/.exec(k))) return `Held ${badge_amount(m[1])} limiteds at once`;
    if ((m = /^own_(\d+)_of_1_item$/.exec(k))) return `Held ${badge_amount(m[1])} copies of one item`;
    if ((m = /^own_(\d+)_rares?$/.exec(k))) return Number(m[1]) === 1 ? "Owned a rare" : `Owned ${m[1]} rares at once`;
    if ((m = /^own_(\d+)_(.+)$/.exec(k))) return badge_owned_thing(Number(m[1]), m[2]);
    if ((m = /^own_(.+)$/.exec(k))) return `Owned ${badge_words(m[1])}`;
    let words = k.split("_").filter(Boolean).join(" ");
    return words ? words[0].toUpperCase() + words.slice(1) : "";
  }

  // badges: { key: unix seconds earned }. The ones earned in the year, oldest first.
  function milestones(badges, year) {
    let start = new Date(year, 0, 1).getTime();
    let end = new Date(year + 1, 0, 1).getTime();
    return Object.entries(badges || {})
      .map(([key, earned_s]) => ({ key, at: Number(earned_s) * 1000, label: badge_label(key) }))
      .filter((badge) => badge.at >= start && badge.at < end && badge.label)
      .sort((a, b) => a.at - b.at);
  }

  root.NteWrappedStats = {
    compute,
    price_trade,
    journey,
    milestones,
    badge_label,
    format_short,
    format_duration,
    signature,
    signature_words,
    wrapped_year,
    ROBUX_KEEP_RATE,
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
