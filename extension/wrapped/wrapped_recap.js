// Trading Wrapped: the full recap, every number of the story on one page. Built from the same snapshot
// and the same drawings as the slides, here with hover details and links out to Roblox.
const NteWrappedRecap = (() => {
  "use strict";

  const D = NteWrappedDom;
  const C = NteWrappedCharts;
  const { el, full, short, signed, plural, people, WEEKDAYS } = D;

  const tone_of = (n) => (n > 0 ? "win" : n < 0 ? "loss" : "");

  // One tile: a shell with a hairline, and the core that holds the content.
  function tile(key, span, heading, title, body) {
    let core = el("div", "w-box-core", [el("header", "w-box-head", [el("p", "w-eyebrow", heading), title ? el("h3", "w-box-title", title) : null]), ...[body].flat().filter(Boolean)]);
    let node = el("section", `w-box w-box-${key} is-span-${span}`, core);
    node.dataset.tile = key;
    return node;
  }

  function reading_note(stats) {
    if (stats.read.done >= stats.read.total) return null;
    let refresh = D.button("w-link", "Refresh the numbers");
    refresh.id = "w-recap-refresh";
    return el("p", "w-recap-reading", [`Still reading your trades: ${full(stats.read.done)} of ${full(stats.read.total)} so far. `, refresh]);
  }

  function hero_tile(snapshot, ctx) {
    let { stats } = snapshot;
    let card = NteWrappedCard.build(snapshot, ctx);
    let share = D.button("w-btn", "Share your year");
    share.addEventListener("click", () => ctx.open_share());
    let play = D.button("w-btn w-btn-quiet", "Play the story");
    play.addEventListener("click", ctx.replay);
    let copy = el("div", "w-hero-copy", [
      el("p", "w-eyebrow", `${ctx.me.name} · ${ctx.year}`),
      el("h2", "w-big is-lg", full(stats.count)),
      el("p", "w-line", [stats.count === 1 ? "completed trade with " : "completed trades with ", el("b", "", people(stats.partners.count)), ", on ", el("b", "", plural(stats.days.active, "day")), "."]),
      el("div", "w-actions", [share, play]),
      reading_note(stats),
      snapshot.list_capped ? el("p", "w-recap-reading", `Roblox's list was cut off, so this covers your newest ${full(stats.count)} trades of the year.`) : null,
      stats.by_rap ? el("p", "w-recap-reading", NteWrappedSlides.RAP_NOTE) : null,
    ]);
    let node = el("section", "w-box w-box-hero is-span-12", el("div", "w-box-core", [copy, card.node]));
    node.dataset.tile = "hero";
    return node;
  }

  function value_tile(snapshot, ctx, plays) {
    let { journey } = snapshot;
    if (!journey) return null;
    let chart = C.value_chart(journey, ctx.year, { interactive: true });
    plays.set("value", chart.play);
    let change = journey.pct === null ? signed(journey.delta) : `${signed(journey.delta)} (${D.signed_percent(journey.pct)})`;
    let title = [`${short(journey.start.value)} → ${short(journey.end.value)} `, el("b", `is-${tone_of(journey.delta)}`, change)];
    let held = journey.start.count && journey.end.count ? ` You went from ${full(journey.start.count)} to ${full(journey.end.count)} limiteds.` : "";
    return tile("value", 12, "Your value, by Rolimons", title, [chart.node, el("p", "w-caption", `The line is your Rolimons value, the dashes your RAP, scanned once a day.${held}`)]);
  }

  function volume_tile(snapshot, ctx, plays) {
    let { stats } = snapshot;
    let chart = C.wave(stats, ctx.year);
    plays.set("volume", chart.play);
    let busiest = stats.months[stats.busiest_month];
    return tile("volume", 7, "Trades per day", `${D.MONTHS[stats.busiest_month]} was your busiest month`, [
      chart.node,
      el("p", "w-caption", `${plural(busiest.count, "trade")} that month. Each bar is one day; taller means more trades.`),
    ]);
  }

  function clock_tile(snapshot, ctx, plays) {
    let { peak, top_weekday, top_hour } = snapshot.stats.clock;
    if (!peak.count) return null;
    let dial = C.clock(snapshot.stats);
    let week = C.weekdays(snapshot.stats);
    plays.set("clock", (delay) => {
      dial.play(delay);
      week.play(delay + 300);
    });
    return tile("clock", 5, "When you trade", `${WEEKDAYS[top_weekday]}s, ${D.hour_label(top_hour)}`, [
      el("div", "w-clock-pair", [dial.node, week.node]),
      el("p", "w-caption", "Your busiest day of the week and your busiest hour, by when a trade was sent, in your local time."),
    ]);
  }

  function record_tile(snapshot, ctx, plays) {
    let { stats } = snapshot;
    let { wins, losses, even, unknown } = stats.outcomes;
    if (!stats.bars.length) return null;
    let chart = C.skyline(stats.bars, ctx.year, { interactive: true });
    plays.set("record", chart.play);
    let title = [el("b", "is-win", `${full(wins)} W`), " · ", el("b", "is-loss", `${full(losses)} L`), " · ", el("b", `is-${tone_of(stats.value.net)}`, signed(stats.value.net))];
    let notes = [even ? `${full(even)} even` : "", unknown ? `${full(unknown)} not priced` : ""].filter(Boolean).join(", ");
    return tile("record", 12, `Wins and losses ${D.at_values(stats)}`, title, [
      chart.node,
      el("p", "w-caption", `One bar per trade on the day it was sent: wins rise, losses hang below. Point at a bar to see the trade.${notes ? ` Also ${notes}.` : ""}`),
    ]);
  }

  function trade_tile(key, heading, trade, ctx) {
    if (!trade) return null;
    let partner = D.link("w-inline-link", trade.partner?.name || "someone", D.profile_url(trade.partner?.id));
    let card = NteWrappedSlides.trade_card(trade, ctx, { links: true });
    return tile(key, 6, heading, [el("b", `is-${tone_of(trade.diff)}`, signed(trade.diff)), ` · ${D.day_label(trade.at)} with `, partner], card.node);
  }

  function item_tile(snapshot, ctx) {
    let [top, ...others] = snapshot.stats.items.top;
    if (!top) return null;
    let row = (item) =>
      D.link("w-rank-row", [el("span", "w-rank-art", D.item_thumb(item)), el("span", "w-rank-name", item.name || "Item"), el("span", "w-rank-count", `×${full(item.times)}`)], D.item_url(item));
    return tile("item", 4, "Item of the year", top.name || "Your most traded item", [
      NteWrappedSlides.item_facts(top, snapshot, ctx),
      el("div", "w-rank", [top, ...others].map(row)),
    ]);
  }

  function people_tile(snapshot) {
    let { partners } = snapshot.stats;
    if (!partners.top.length) return null;
    let row = (partner) =>
      D.link(
        "w-rank-row",
        [D.avatar(partner, "w-rank-art"), el("span", "w-rank-name", partner.name || `User ${partner.id}`), el("span", "w-rank-count", full(partner.trades))],
        D.profile_url(partner.id),
      );
    return tile("people", 4, "Top partners", people(partners.count), [el("p", "w-caption", "Everyone you completed a trade with this year."), el("div", "w-rank", partners.top.map(row))]);
  }

  function milestones_tile(snapshot) {
    let badges = snapshot.milestones;
    if (!badges.length) return null;
    let rows = badges.map((badge) => el("li", "w-badge", [el("span", "w-badge-gem"), el("span", "w-badge-name", badge.label), el("span", "w-badge-date", D.day_label(badge.at))]));
    return tile("milestones", 4, "Rolimons badges earned", `${full(badges.length)} this year`, el("ol", "w-badges", rows));
  }

  function calendar_tile(snapshot, ctx, plays) {
    let { busiest, streak, active } = snapshot.stats.days;
    if (!busiest.count) return null;
    let chart = C.calendar(snapshot.stats, ctx.year);
    plays.set("calendar", chart.play);
    let streak_text = streak.days >= 2 ? ` Longest streak: ${full(streak.days)} days, ${D.iso_day_label(streak.from)} to ${D.iso_day_label(streak.to)}.` : "";
    return tile("calendar", 12, "Your year, day by day", `${plural(active, "day")} with a trade`, [
      chart.node,
      el("p", "w-caption", `Busiest: ${D.iso_day_label(busiest.date)} with ${plural(busiest.count, "trade")}.${streak_text}`),
    ]);
  }

  function signature_tile(snapshot, ctx, plays) {
    let { stats, signature } = snapshot;
    if (stats.read.done < 10) return null;
    let chart = C.radar(signature);
    plays.set("signature", chart.play);
    return tile("signature", 6, "Your trading signature", NteWrappedStats.signature_words(signature).join(" · "), [
      chart.node,
      el("p", "w-caption", "Each side is scored from empty to full: how much, how varied, how big, how risky, how often you win, how fast items move on."),
    ]);
  }

  function versus_tile(snapshot, ctx, plays) {
    let { last_year: last, stats, journey, last_journey } = snapshot;
    if (!last) return null;
    let chart = C.versus(
      [
        { label: "Trades", before: last.count, now: stats.count, format: full },
        { label: "People", before: last.partners, now: stats.partners.count, format: full },
        { label: "Days trading", before: last.days, now: stats.days.active, format: full },
      ],
      [ctx.year - 1, ctx.year],
    );
    plays.set("versus", chart.play);
    let change = last.count > 0 ? `${D.signed_percent((stats.count - last.count) / last.count)} trades` : "Your first year";
    let value_note = journey && last_journey ? ` Value: ${signed(last_journey.delta)} in ${ctx.year - 1}, ${signed(journey.delta)} in ${ctx.year}.` : "";
    return tile("versus", 6, `You vs ${ctx.year - 1}`, change, [chart.node, el("p", "w-caption", `From each year's list of completed trades.${value_note}`)]);
  }

  function taste_tile(snapshot, ctx, plays) {
    let taste = snapshot.stats.taste;
    if (!taste || taste.in.known < 10) return null;
    let chart = C.taste_bars(taste);
    plays.set("taste", chart.play);
    let high = (side) => (side.known ? Math.round((side.high / side.known) * 100) : 0);
    return tile("taste", 6, "Your taste", `${high(taste.in)}% high demand in, ${high(taste.out)}% out`, [
      chart.node,
      el("p", "w-caption", `By Rolimons demand today. Projecteds: ${full(taste.in.projected)} came in, ${full(taste.out.projected)} went out. Rares picked up: ${full(taste.in.rare)}.`),
    ]);
  }

  function fish_tile(snapshot) {
    let found = snapshot.stats.big_fish;
    if (!found?.count) return null;
    let row = (person) =>
      D.link(
        "w-rank-row",
        [D.avatar(person, "w-rank-art"), el("span", "w-rank-name", [person.name || `User ${person.id}`, el("small", "", ` · ${short(person.value)}`)]), el("span", "w-rank-count", `#${full(person.rank)}`)],
        D.profile_url(person.id),
      );
    return tile("fish", 6, "Big fish", `${full(found.count)} of Rolimons' ${full(found.board)} richest`, [
      el("p", "w-caption", "Partners on Rolimons' value leaderboard, highest first."),
      el("div", "w-rank", found.top.map(row)),
    ]);
  }

  function hands_tile(snapshot, ctx) {
    let { flips } = snapshot.stats;
    let longest = snapshot.held?.longest || [];
    if (!flips && !longest.length) return null;
    let rows = [];
    if (flips) {
      let fast = flips.fastest;
      rows.push(
        D.link("w-rank-row", [el("span", "w-rank-art", D.item_thumb(fast.item)), el("span", "w-rank-name", [fast.item.name || "Item", el("small", "", ` · ${fast.from?.name || "?"} → ${fast.to?.name || "?"}`)]), el("span", "w-rank-count", NteWrappedStats.format_duration(fast.hold_ms))], D.item_url(fast.item)),
      );
    }
    for (let copy of longest) {
      let item = ctx.item_from_key(copy.key);
      rows.push(D.link("w-rank-row", [el("span", "w-rank-art", D.item_thumb(item)), el("span", "w-rank-name", item.name || "Item"), el("span", "w-rank-count", `since ${D.month_year_label(copy.since_ms)}`)], D.item_url(item)));
    }
    let title = flips ? `Half your flips gone within ${NteWrappedStats.format_duration(flips.median_ms)}` : "Diamond hands";
    let caption = [flips ? `${full(flips.count)} items came in and went out again this year; the fastest is first.` : "", longest.length ? "Held longest, by Rolimons' owned-since dates." : ""].filter(Boolean).join(" ");
    return tile("hands", 6, "Quick hands", title, [el("p", "w-caption", caption), el("div", "w-rank", rows)]);
  }

  function fact_rows(snapshot) {
    let { stats, journey, rolimons } = snapshot;
    let { items, value } = stats;
    let priciest = items.priciest_got;
    return [
      ["Items out", full(items.gave_count)],
      ["Items in", full(items.got_count)],
      ["Different items", full(items.unique)],
      value.biggest && ["Biggest trade", short(Math.max(value.biggest.gave_total, value.biggest.got_total))],
      priciest?.value > 0 && ["Priciest pickup", `${priciest.item.name || "Item"} · ${short(priciest.value)}`],
      items.best_serial && ["Lowest serial picked up", `#${full(items.best_serial.serial)} · ${items.best_serial.item.name || "Item"}`],
      value.robux_gave > 0 && ["Robux paid in trades", short(value.robux_gave)],
      value.robux_got > 0 && ["Robux received, after the fee", short(value.robux_got)],
      journey && journey.start.count > 0 && ["Limiteds held", `${full(journey.start.count)} → ${full(journey.end.count)}`],
      rolimons?.rank > 0 && ["Rolimons rank", `#${full(rolimons.rank)}`],
      rolimons?.trade_ads > 0 && ["Trade ads posted, all time", full(rolimons.trade_ads)],
      snapshot.robux?.purchasesTotal > 0 && ["Robux spent, last 12 months", `R$ ${short(snapshot.robux.purchasesTotal)}`],
      snapshot.robux?.currencyPurchasesTotal > 0 && ["Robux bought, last 12 months", `R$ ${short(snapshot.robux.currencyPurchasesTotal)}`],
      snapshot.robux?.salesTotal > 0 && ["Robux from sales, last 12 months", `R$ ${short(snapshot.robux.salesTotal)}`],
      snapshot.held?.before_year > 0 && ["Items held since before the year", full(snapshot.held.before_year)],
    ].filter(Boolean);
  }

  function facts_tile(snapshot) {
    let cells = fact_rows(snapshot).map(([label, text]) => el("div", "w-fact", [el("dt", "", label), el("dd", "", text)]));
    return tile("facts", 12, "Also this year", null, el("dl", "w-facts", cells));
  }

  // Tiles below the fold rise in as they are reached, and their drawings play then. A tile is only
  // ever hidden while an observer is watching it, so nothing stays invisible if the observer never fires.
  function reveal_on_scroll(tiles, plays) {
    if (D.reduced_motion() || typeof IntersectionObserver !== "function") return;
    let observer = new IntersectionObserver(
      (entries) => {
        for (let entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.remove("is-waiting");
          plays.get(entry.target.dataset.tile)?.(150);
          observer.unobserve(entry.target);
        }
      },
      { threshold: 0.15 },
    );
    for (let node of tiles) {
      node.classList.add("is-waiting");
      observer.observe(node);
    }
  }

  // options.instant: the recap is being rebuilt under the reader, so tiles appear as they are.
  function render(host, snapshot, ctx, options = {}) {
    let plays = new Map();
    let { stats } = snapshot;
    let tiles = [
      hero_tile(snapshot, ctx),
      value_tile(snapshot, ctx, plays),
      volume_tile(snapshot, ctx, plays),
      clock_tile(snapshot, ctx, plays),
      record_tile(snapshot, ctx, plays),
      trade_tile("best", "Best trade", stats.best, ctx),
      trade_tile("worst", "The one that got away", stats.worst, ctx),
      signature_tile(snapshot, ctx, plays),
      versus_tile(snapshot, ctx, plays),
      item_tile(snapshot, ctx),
      people_tile(snapshot),
      milestones_tile(snapshot),
      fish_tile(snapshot),
      taste_tile(snapshot, ctx, plays),
      hands_tile(snapshot, ctx),
      calendar_tile(snapshot, ctx, plays),
      facts_tile(snapshot),
    ].filter(Boolean);
    host.replaceChildren(...tiles);
    ctx.images.fill(host);
    if (!options.instant) reveal_on_scroll(tiles, plays);
  }

  return { render, fact_rows };
})();
