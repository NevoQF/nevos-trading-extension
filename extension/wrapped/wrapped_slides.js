// Trading Wrapped: the story, one builder per slide. A builder gets a snapshot of the numbers
// ({ stats, journey, milestones, rolimons }) and returns { node, enter() }, or null when the user has
// nothing for that slide. enter() runs the slide's entrance once it is on screen.
const NteWrappedSlides = (() => {
  "use strict";

  const D = NteWrappedDom;
  const C = NteWrappedCharts;
  const { el, full, short, signed, plural, people, WEEKDAYS } = D;
  const MAX_BADGES_SHOWN = 6;
  const NIGHT_SHARE_WORTH_SAYING = 0.2;
  const MIN_STREAK_WORTH_SAYING = 3;
  const REEL_MS = 2100;
  // The item quiz offers the top item and the next ones down; it needs this many to choose from.
  const QUIZ_CHOICES = 3;
  // Long enough to read how the three choices compare before the answer takes over.
  const QUIZ_REVEAL_MS = 2000;
  // A serial up to this counts as a rare pickup worth its own moment.
  const RARE_SERIAL_MAX = 1000;
  // Items with Rolimons demand needed before the taste slide says anything.
  const TASTE_MIN_KNOWN = 10;
  // A shift in high-demand share this big between what came in and what went out is a habit.
  const TASTE_SHIFT = 0.1;
  const TASTE_BANDS = ["under 10K", "10K to 100K", "100K to 1M", "over 1M"];
  // Trades read before the signature is drawn.
  const SIGNATURE_MIN_READ = 10;
  // Next year's goal: value targets this much above today's value, and the trade target.
  const GOAL_VALUE_STEPS = [1.25, 1.5];
  const GOAL_TRADE_STEPS = [1.1, 1.5, 2];
  const GOAL_MIN_TRADES = 10;
  const S = NteWrappedStats;

  const eyebrow = (text) => el("p", "w-eyebrow", text);
  const big = (content, size) => el("h2", `w-big${size ? ` is-${size}` : ""}`, content);
  const line = (parts) => el("p", "w-line", parts);
  const em = (text, tone) => el("b", tone ? `is-${tone}` : "", text);
  const tone_of = (n) => (n > 0 ? "win" : n < 0 ? "loss" : "");

  // The inner box holds the layout; the story scales it down when the window is too small for it.
  function slide(key, layout, copy_nodes, art_nodes) {
    let copy = el("div", "w-slide-copy", copy_nodes);
    let art = art_nodes ? el("div", "w-slide-art", art_nodes) : null;
    let node = el("article", `w-slide w-slide-${key} is-${layout}`, el("div", "w-slide-inner", [copy, art]));
    node.dataset.slide = key;
    return { node, copy, art };
  }

  const RAP_NOTE = "Item values haven't loaded, so items count at their RAP.";

  // Slides built from trade details say so while some trades are still being read, and while the item
  // values are missing.
  function partial_note(stats) {
    let notes = [];
    if (stats.read.done < stats.read.total) notes.push(`From the ${full(stats.read.done)} of ${full(stats.read.total)} trades read so far. The rest is still loading.`);
    if (stats.by_rap) notes.push(RAP_NOTE);
    return notes.length ? el("p", "w-partial", notes.join(" ")) : null;
  }

  function copy_rise(parts, delay = 0) {
    D.rise([...parts.copy.children], { delay });
  }

  // ---- intro ------------------------------------------------------------------------------------------
  function intro(snapshot, ctx) {
    let year = big(String(ctx.year), "xl");
    let avatar = el("div", "w-intro-avatar", [el("span", "w-intro-halo"), D.thumb("Bust", ctx.me.id, "w-intro-img w-bust")]);
    let parts = slide("intro", "center", [eyebrow("Trading Wrapped"), year, line([em(ctx.me.name), ", this was your year."])], avatar);
    return {
      node: parts.node,
      enter() {
        D.fade(parts.art, { duration: 900 });
        copy_rise(parts, 150);
        D.widen(year, { delay: 150, duration: 1500 });
      },
    };
  }

  // ---- volume -----------------------------------------------------------------------------------------
  function volume(snapshot, ctx) {
    let { stats } = snapshot;
    // Built with its final text, so the slide is laid out (and fitted) at its real size.
    let number = big(full(stats.count), "xl");
    let wave = C.wave(stats, ctx.year);
    let parts = slide(
      "volume",
      "stack",
      [eyebrow("You completed"), number, line([stats.count === 1 ? "trade with " : "trades with ", em(people(stats.partners.count)), ", on ", em(plural(stats.days.active, "day")), "."])],
      wave.node,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        D.count_to(number, stats.count, { delay: 120 });
        D.widen(number, { delay: 120 });
        wave.play(350);
      },
    };
  }

  // ---- calendar ---------------------------------------------------------------------------------------
  function calendar(snapshot, ctx) {
    let { busiest, streak } = snapshot.stats.days;
    if (!busiest.count) return null;
    let chart = C.calendar(snapshot.stats, ctx.year);
    let parts = slide(
      "calendar",
      "stack",
      [
        eyebrow("Your busiest day"),
        big(D.iso_long_day_label(busiest.date), "md"),
        line([em(plural(busiest.count, "trade")), busiest.count === 1 ? " that day." : " sent in a single day."]),
        streak.days >= MIN_STREAK_WORTH_SAYING &&
          line(["Longest streak: ", em(`${full(streak.days)} days`), ` in a row, ${D.iso_day_label(streak.from)} to ${D.iso_day_label(streak.to)}.`]),
      ],
      chart.node,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        chart.play(300);
      },
    };
  }

  // ---- clock ------------------------------------------------------------------------------------------
  function clock(snapshot) {
    let { peak, night_share, top_weekday, top_hour } = snapshot.stats.clock;
    if (!peak.count) return null;
    let dial = C.clock(snapshot.stats);
    let week = C.weekdays(snapshot.stats);
    let parts = slide(
      "clock",
      "split",
      [
        eyebrow("When you trade"),
        big(`${WEEKDAYS[top_weekday]}s, ${D.hour_label(top_hour)}`, "name"),
        line([em(`${WEEKDAYS[top_weekday]}`), " is your busiest day of the week, and ", em(D.hour_label(top_hour)), " your busiest hour of the day."]),
        night_share >= NIGHT_SHARE_WORTH_SAYING && line([em(`${Math.round(night_share * 100)}%`), " were sent between midnight and 5 AM."]),
        week.node,
      ],
      dial.node,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        dial.play(250);
        week.play(600);
      },
    };
  }

  // ---- value (Rolimons) -------------------------------------------------------------------------------
  function value(snapshot, ctx) {
    let { journey } = snapshot;
    if (!journey) return null;
    let tone = tone_of(journey.delta);
    let number = big(journey.delta === 0 ? "No change" : signed(journey.delta), `md${tone ? ` is-${tone}` : ""}`);
    let chart = C.value_chart(journey, ctx.year);
    let parts = slide(
      "value",
      "stack",
      [
        eyebrow("Your value, by Rolimons"),
        number,
        line([
          "From ",
          em(short(journey.start.value)),
          " to ",
          em(short(journey.end.value)),
          journey.pct !== null && journey.delta !== 0 ? [", ", em(D.signed_percent(journey.pct), tone), " since the year began."] : ".",
        ].flat()),
        journey.best_day && line(["Biggest one-day jump: ", em(signed(journey.best_day.delta), "win"), ` on ${D.utc_day_label(journey.best_day.t)}.`]),
      ],
      chart.node,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        chart.play(350);
      },
    };
  }

  // ---- milestones (Rolimons badges) -------------------------------------------------------------------
  function milestones(snapshot, ctx) {
    let badges = snapshot.milestones;
    if (!badges.length) return null;
    let shown = badges.slice(-MAX_BADGES_SHOWN);
    let rows = shown.map((badge) => el("li", "w-badge", [el("span", "w-badge-gem"), el("span", "w-badge-name", badge.label), el("span", "w-badge-date", D.day_label(badge.at))]));
    let chart = C.timeline(badges, ctx.year);
    let earlier = badges.length - shown.length;
    let parts = slide(
      "milestones",
      "split",
      [
        eyebrow("Milestones"),
        big(`${full(badges.length)} new ${badges.length === 1 ? "badge" : "badges"}`, "md"),
        line("Earned on Rolimons this year."),
        chart.node,
      ],
      [el("ol", "w-badges", rows), earlier > 0 ? el("p", "w-caption", `And ${full(earlier)} earlier in the year.`) : null],
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        chart.play(500);
        D.rise(rows, { delay: 350, step: 110, distance: 18 });
      },
    };
  }

  // ---- people -----------------------------------------------------------------------------------------
  function person_chip(partner) {
    return el("li", "w-person", [
      D.avatar(partner, "w-person-img"),
      el("span", "w-person-name", partner.name || `User ${partner.id}`),
      el("span", "w-person-count", plural(partner.trades, "trade")),
    ]);
  }

  function people_slide(snapshot) {
    let { partners } = snapshot.stats;
    let [top, ...others] = partners.top;
    if (!top) return null;
    let loyal = top.trades > 1;
    let hero = el("div", "w-person-hero", [el("span", "w-person-ring"), D.avatar(top, "w-person-hero-img")]);
    let chips = others.map(person_chip);
    let parts = slide(
      "people",
      "split",
      loyal
        ? [eyebrow("Your most traded-with"), big(top.name || `User ${top.id}`, "name"), line([em(plural(top.trades, "trade")), " together. ", em(people(partners.count)), " in total this year."])]
        : [eyebrow("Your people"), big(people(partners.count), "md"), line("You never traded with the same person twice.")],
      [hero, chips.length ? el("ol", "w-people", chips) : null],
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        D.rise([hero], { delay: 200, distance: 40 });
        D.rise(chips, { delay: 500, step: 90, distance: 18 });
      },
    };
  }

  // ---- item of the year -------------------------------------------------------------------------------
  // A slot reel that spins through the runner-ups and settles on the winner.
  function item_reel(items) {
    let [winner, ...rest] = items;
    let order = [...rest, ...rest].reverse().concat(winner);
    let strip = el("div", "w-reel-strip", order.map((item) => el("span", "w-reel-cell", D.item_thumb(item, "w-reel-img"))));
    // The strip rests on its last cell, the winner; the spin starts from the first.
    let resting = `translateY(-${((order.length - 1) / order.length) * 100}%)`;
    strip.style.transform = resting;
    let node = el("div", "w-reel", [el("span", "w-reel-glow"), el("div", "w-reel-window", strip)]);
    let play = (delay = 0) => {
      if (D.reduced_motion() || order.length < 2) return;
      strip.animate([{ transform: "translateY(0)", filter: "blur(5px)" }, { filter: "blur(0)", offset: 0.82 }, { transform: resting, filter: "blur(0)" }], {
        duration: REEL_MS,
        delay,
        easing: "cubic-bezier(0.12, 0.84, 0.18, 1)",
        fill: "backwards",
      });
      node.animate([{ transform: "scale(1)" }, { transform: "scale(1.05)" }, { transform: "scale(1)" }], { duration: 620, delay: delay + REEL_MS - 80, easing: D.EASE_OUT });
    };
    return { node, play };
  }

  function runner_up(item) {
    return el("li", "w-runner", [el("span", "w-runner-art", D.item_thumb(item)), el("span", "w-runner-name", item.name || "Item"), el("span", "w-runner-times", `×${full(item.times)}`)]);
  }

  // "Which item did you trade the most?" with the top item and the next ones down as choices, in an
  // order that does not give the answer away. The choices are lettered so they don't read as a ranking.
  // Answering (a click, or A-C or 1-3 on the keyboard) calls on_answer once.
  function item_quiz(choices, winner, on_answer) {
    let hint = el("p", "w-quiz-hint", "Pick one to see the answer.");
    let verdict = el("p", "w-quiz-verdict");
    verdict.setAttribute("aria-live", "polite");
    let answered = false;
    let nudged = false;
    let letter = (i) => String.fromCharCode(65 + i);
    let buttons = choices.map((item, i) => {
      let button = D.button("w-quiz-choice", [el("span", "w-quiz-key", letter(i)), el("span", "w-quiz-art", D.item_thumb(item)), el("span", "w-quiz-name", item.name || "Item")]);
      button.addEventListener("click", () => pick(i));
      return button;
    });
    let list = el("ol", "w-quiz is-asking", buttons.map((button) => el("li", "", button)));
    function pick(i) {
      if (answered) return;
      answered = true;
      let right = choices[i] === winner;
      // Like a poll's results: each choice shows its count and fills to its share of the top one.
      let most = Math.max(1, ...choices.map((item) => item.times));
      buttons.forEach((button, j) => {
        button.disabled = true;
        button.classList.toggle("is-right", choices[j] === winner);
        button.classList.toggle("is-wrong", j === i && !right);
        button.style.setProperty("--share", String(Math.round((choices[j].times / most) * 1000) / 1000));
        button.append(el("span", "w-quiz-count", `×${full(choices[j].times)}`));
      });
      list.classList.replace("is-asking", "is-answered");
      hint.classList.add("is-done");
      verdict.textContent = right ? "You got it." : `Not quite. It was ${winner.name || "another item"}.`;
      on_answer(right);
    }
    return {
      nodes: [el("h2", "w-big is-ask", "Which item did you trade the most?"), hint, list, verdict],
      buttons,
      on_key(event) {
        let i = buttons.findIndex((_, j) => event.key.toUpperCase() === letter(j) || event.key === String(j + 1));
        if (answered || i < 0) return false;
        pick(i);
        return true;
      },
      // The first tap past the slide before an answer shakes the choices instead; the next one moves on.
      nudge(pointer_type) {
        if (answered || nudged) return false;
        nudged = true;
        hint.textContent = `Pick one first, or ${pointer_type === "mouse" ? "click" : "tap"} again to skip.`;
        hint.classList.add("is-nudged");
        list.classList.add("is-nudged");
        return true;
      },
    };
  }

  // The item of the year in numbers: how often it was in your trades, which way it went, what that
  // moved at today's value, and how many you hold now (from Rolimons, when it has your inventory).
  function item_facts(item, snapshot, ctx) {
    let kind = item.type === "Bundle" ? "Bundle" : "Asset";
    let owned = snapshot.holdings ? snapshot.holdings[`${kind}:${item.id}`] || 0 : null;
    let moved = item.times * Math.max(0, Number(ctx.value_of(item)) || 0);
    let fact = (number, label) => el("div", "w-fact-chip", [el("b", "", number), el("span", "", label)]);
    return el("div", "w-fact-chips", [
      fact(full(item.times), item.times === 1 ? "time in your trades" : "times in your trades"),
      fact(`${full(item.in)} / ${full(item.out)}`, "in / out"),
      moved > 0 && fact(short(moved), "worth traded"),
      owned !== null && fact(full(owned), owned === 1 ? "copy you own now" : "copies you own now"),
    ]);
  }

  // The quiz needs one clear winner: with a tie at the top, any of the tied items would be right.
  function quiz_order(top_items, seed) {
    let picks = top_items.slice(0, QUIZ_CHOICES);
    if (picks.length < QUIZ_CHOICES || !(picks[0].times > picks[1].times)) return null;
    let shift = Math.abs(seed) % picks.length;
    return [...picks.slice(shift), ...picks.slice(0, shift)];
  }

  function items(snapshot, ctx) {
    let { stats } = snapshot;
    let [top, ...others] = stats.items.top;
    if (!top) return null;
    let reel = item_reel(stats.items.top);
    let runners = others.map(runner_up);
    let head = eyebrow("Item of the year");
    let answer = [
      big(top.name || "Your most traded item", "name"),
      item_facts(top, snapshot, ctx),
      line([em(full(stats.items.gave_count)), " items left your inventory this year. ", em(full(stats.items.got_count)), " came in."]),
      partial_note(stats),
    ].filter(Boolean);
    // The quiz is asked once a visit; a replay goes straight to the answer.
    let choices = ctx.quiz_done ? null : quiz_order(stats.items.top, (Number(ctx.me.id) || 0) + ctx.year);
    let start_clock = null;
    let quiz = null;
    let runner_list = runners.length ? el("ol", "w-runners", runners) : null;
    let parts = slide("items", "split", [head], [reel.node, runner_list]);
    let reveal = () => {
      // A keyboard user who answered keeps their place: focus moves to the answer.
      let had_focus = parts.copy.contains(document.activeElement);
      parts.copy.replaceChildren(head, ...answer);
      if (had_focus) {
        answer[0].tabIndex = -1;
        answer[0].focus({ preventScroll: true });
      }
      parts.art.classList.remove("is-veiled");
      reel.play(0);
      // The name lands with the reel.
      D.rise(answer, { delay: D.reduced_motion() ? 0 : REEL_MS - 250 });
      D.rise(runners, { delay: REEL_MS + 100, step: 80, distance: 16 });
      start_clock?.();
    };
    if (choices) {
      quiz = item_quiz(choices, top, () => {
        ctx.quiz_done = true;
        setTimeout(() => parts.node.isConnected && reveal(), QUIZ_REVEAL_MS);
      });
      parts.copy.append(...quiz.nodes);
      parts.art.classList.add("is-veiled");
      reel.node.append(el("span", "w-reel-ask", "?"));
    } else parts.copy.append(...answer);
    return {
      node: parts.node,
      waits: quiz ? (go) => (start_clock = go) : null,
      on_key: (event) => quiz?.on_key(event) || false,
      on_tap: (event) => quiz?.nudge(event.pointerType) || false,
      enter() {
        if (quiz) {
          D.rise([head, ...quiz.nodes.slice(0, 2)]);
          D.rise(quiz.buttons, { delay: 250, step: 90, distance: 18 });
          D.fade(reel.node, { delay: 200 });
          return;
        }
        D.rise([head]);
        reel.play(200);
        D.rise(answer, { delay: REEL_MS - 250 });
        D.rise(runners, { delay: REEL_MS + 100, step: 80, distance: 16 });
      },
    };
  }

  // ---- biggest catches ---------------------------------------------------------------------------------
  function catch_tile(item, badge, caption, tone) {
    return el("figure", `w-catch is-${tone}`, [
      el("span", "w-catch-art", D.item_thumb(item, "w-catch-img")),
      el("span", "w-catch-badge", badge),
      el("figcaption", "w-catch-caption", [el("b", "", item.name || "Item"), el("span", "", caption)]),
    ]);
  }

  function catches(snapshot) {
    let { stats } = snapshot;
    let rare = stats.items.best_serial;
    let pricey = stats.items.priciest_got;
    let has_rare = !!rare && rare.serial <= RARE_SERIAL_MAX;
    let has_pricey = !!pricey && pricey.value > 0;
    if (!has_rare && !has_pricey) return null;
    let same = has_rare && has_pricey && rare.item.id === pricey.item.id && rare.item.type === pricey.item.type;
    let tiles = [
      has_rare && catch_tile(rare.item, `#${full(rare.serial)}`, `Rarest pickup · ${D.day_label(rare.at)}`, "rare"),
      has_pricey && !same && catch_tile(pricey.item, short(pricey.value), `Priciest pickup · ${D.day_label(pricey.at)}`, "pricey"),
    ].filter(Boolean);
    let parts = slide(
      "catches",
      "split",
      [
        eyebrow("Biggest catches"),
        big(has_rare ? `Serial #${full(rare.serial)}` : short(pricey.value), "md"),
        has_rare && line(["Your rarest pickup: ", em(rare.item.name || "an item"), ", serial ", em(`#${full(rare.serial)}`), "."]),
        has_pricey && line(["Your priciest pickup: ", em(pricey.item.name || "an item"), ", worth ", em(short(pricey.value)), " today."]),
        partial_note(stats),
      ],
      el("div", `w-catches${tiles.length === 1 ? " is-single" : ""}`, tiles),
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        D.rise(tiles, { delay: 250, step: 180, distance: 40 });
      },
    };
  }

  // ---- quick hands: how long items stayed --------------------------------------------------------------
  function hands(snapshot, ctx) {
    let { stats, held } = snapshot;
    let { flips } = stats;
    let longest = held?.longest?.[0] || null;
    if (!flips && !longest) return null;
    let kept = longest ? ctx.item_from_key(longest.key) : null;
    let since = longest ? D.month_year_label(longest.since_ms) : "";
    let tiles = [
      flips && catch_tile(flips.fastest.item, S.format_duration(flips.fastest.hold_ms), `Fastest flip · ${D.day_label(flips.fastest.at)}`, "fast"),
      longest && catch_tile(kept, `Since ${since}`, "Held the longest", "long"),
    ].filter(Boolean);
    let fastest = flips?.fastest;
    let copy = flips
      ? [
          eyebrow("Quick hands"),
          big(S.format_duration(fastest.hold_ms), "md"),
          line([
            "Your fastest flip: ",
            em(fastest.item.name || "an item"),
            fastest.from?.name ? [", in from ", em(fastest.from.name)] : ", in",
            fastest.to?.name ? [" and out to ", em(fastest.to.name)] : " and out again",
            `, ${S.format_duration(fastest.hold_ms)} later.`,
          ].flat()),
          line(["Half of the ", em(full(flips.count)), " items you flipped were gone within ", em(S.format_duration(flips.median_ms)), "."]),
          longest && line(["Diamond hands: you've held ", em(kept.name || "one item"), " since ", em(since), "."]),
          partial_note(stats),
        ]
      : [
          eyebrow("Diamond hands"),
          big(`Since ${since}`, "md"),
          line(["You've held ", em(kept.name || "one item"), " longer than anything else you own."]),
          held.before_year > 0 && line([em(full(held.before_year)), ` of your items have been with you since before ${ctx.year}.`]),
        ];
    let parts = slide("hands", "split", copy, el("div", `w-catches${tiles.length === 1 ? " is-single" : ""}`, tiles));
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        D.rise(tiles, { delay: 250, step: 180, distance: 40 });
      },
    };
  }

  // ---- taste: what kind of items moved ------------------------------------------------------------------
  function taste(snapshot) {
    let { stats } = snapshot;
    let t = stats.taste;
    if (!t || t.in.known < TASTE_MIN_KNOWN) return null;
    let share = (side) => (side.known ? side.high / side.known : 0);
    let high_in = share(t.in);
    let high_out = share(t.out);
    let headline =
      high_in - high_out >= TASTE_SHIFT
        ? "You trade up in demand"
        : high_out - high_in >= TASTE_SHIFT
          ? "You trade demand for value"
          : high_in >= 0.5
            ? "You only take what sells"
            : "You keep your demand steady";
    let band_total = t.bands.reduce((sum, n) => sum + n, 0);
    let top_band = t.bands.indexOf(Math.max(...t.bands));
    let chart = C.taste_bars(t);
    let parts = slide(
      "taste",
      "split",
      [
        eyebrow("Your taste"),
        big(headline, "name"),
        line([em(`${Math.round(high_in * 100)}%`), " of what came in had high demand on Rolimons, against ", em(`${Math.round(high_out * 100)}%`), " of what went out."]),
        band_total > 0 && line(["Your sweet spot: items worth ", em(TASTE_BANDS[top_band]), `, ${Math.round((t.bands[top_band] / band_total) * 100)}% of your pickups.`]),
        (t.in.projected > 0 || t.out.projected > 0) && line(["Projecteds: ", em(full(t.in.projected)), " came in, ", em(full(t.out.projected)), " went out."]),
        partial_note(stats),
      ],
      chart.node,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        chart.play(300);
      },
    };
  }

  // ---- big fish: partners among Rolimons' richest --------------------------------------------------------
  function fish(snapshot) {
    let found = snapshot.stats.big_fish;
    if (!found?.count) return null;
    let [top] = found.top;
    let rows = found.top.map((person) =>
      el("li", "w-fish", [
        D.avatar(person, "w-fish-img"),
        el("span", "w-fish-rank", `#${full(person.rank)}`),
        el("span", "w-fish-name", person.name || `User ${person.id}`),
        el("span", "w-fish-value", `${short(person.value)} value`),
      ]),
    );
    let parts = slide(
      "fish",
      "split",
      [
        eyebrow("Big fish"),
        big(full(found.count), "lg"),
        line([found.count === 1 ? "player" : "players", " from Rolimons' ", em(`top ${full(found.board)}`), " richest traded with you this year."]),
        line(["The biggest: ", em(top.name || `User ${top.id}`), `, #${full(top.rank)} on Rolimons, worth ${short(top.value)}. `, plural(top.trades, "trade"), " together."]),
        partial_note(snapshot.stats),
      ],
      el("ol", "w-fish-list", rows),
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        D.rise(rows, { delay: 300, step: 140, distance: 30 });
      },
    };
  }

  // ---- you vs last year ----------------------------------------------------------------------------------
  function versus(snapshot, ctx) {
    let last = snapshot.last_year;
    if (!last) return null;
    let { stats, journey, last_journey } = snapshot;
    let before = last.count;
    let now = stats.count;
    let change = before > 0 ? (now - before) / before : null;
    let chart = C.versus(
      [
        { label: "Trades", before, now, format: full },
        { label: "People", before: last.partners, now: stats.partners.count, format: full },
        { label: "Days trading", before: last.days, now: stats.days.active, format: full },
      ],
      [ctx.year - 1, ctx.year],
    );
    let tone = journey ? tone_of(journey.delta) : "";
    let parts = slide(
      "versus",
      "split",
      [
        eyebrow(`You vs ${ctx.year - 1}`),
        big(growth_text(before, now), "lg"),
        change === null
          ? line([`No completed trades in ${ctx.year - 1}. This year: `, em(full(now)), "."])
          : line([em(full(now)), " trades, ", now >= before ? "up" : "down", " from ", em(full(before)), ` in ${ctx.year - 1}.`]),
        journey && last_journey && line(["Value: ", em(signed(last_journey.delta), tone_of(last_journey.delta)), ` in ${ctx.year - 1}, `, em(signed(journey.delta), tone), ` in ${ctx.year}.`]),
      ],
      chart.node,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        chart.play(300);
      },
    };
  }

  // A change in trade count: "+58%", or "71×" once it is 3 times or more (a percentage that long stops reading).
  const GROWTH_RATIO_SHOWN = 3;
  function growth_text(before, now) {
    if (!(before > 0)) return "First year";
    if (now / before >= GROWTH_RATIO_SHOWN) return `${full(Math.round(now / before))}×`;
    return D.signed_percent((now - before) / before);
  }

  const growth_title = (growth) => (growth.endsWith("×") ? `${growth} the trades` : `${growth} trades`);

  // ---- signature: the year as one shape -----------------------------------------------------------------
  function signature_slide(snapshot) {
    let { stats, signature } = snapshot;
    if (stats.read.done < SIGNATURE_MIN_READ) return null;
    let chart = C.radar(signature);
    let parts = slide(
      "signature",
      "split",
      [
        eyebrow("Your trading signature"),
        big(S.signature_words(signature).join(" · "), "name"),
        line("How much you trade, how many different items, how big they are, how risky, how often you win and how fast items move on, each scored from empty to full."),
        partial_note(stats),
      ],
      chart.node,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        chart.play(250);
      },
    };
  }

  // ---- robux: Roblox's own totals for the last 12 months ------------------------------------------------
  function robux(snapshot) {
    let totals = snapshot.robux;
    let spent = Number(totals?.purchasesTotal) || 0;
    if (!(spent > 0)) return null;
    let { value } = snapshot.stats;
    let fact = (number, label) => el("div", "w-fact-chip", [el("b", "", number), el("span", "", label)]);
    let chips = el("div", "w-fact-chips", [
      fact(`R$ ${short(spent)}`, "spent"),
      totals.currencyPurchasesTotal > 0 && fact(`R$ ${short(totals.currencyPurchasesTotal)}`, "bought"),
      totals.salesTotal > 0 && fact(`R$ ${short(totals.salesTotal)}`, "from sales"),
      totals.premiumStipendsTotal > 0 && fact(`R$ ${short(totals.premiumStipendsTotal)}`, "from Premium"),
    ]);
    let parts = slide(
      "robux",
      "split",
      [
        eyebrow("Robux"),
        big(`R$ ${short(spent)}`, "lg"),
        line("spent on Roblox in the last 12 months, by Roblox's own count."),
        (value.robux_gave > 0 || value.robux_got > 0) && line(["In trades: ", em(`R$ ${short(value.robux_gave)}`), " paid, ", em(`R$ ${short(value.robux_got)}`), " received after the fee."]),
      ],
      [el("div", "w-robux-coin", el("span", "", "R$")), chips],
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        D.rise([parts.art.firstChild], { delay: 200, distance: 30 });
        D.rise([...chips.children], { delay: 450, step: 90, distance: 16 });
      },
    };
  }

  // ---- next year's goal ----------------------------------------------------------------------------------
  // Rounds to two significant figures, upwards, so a goal reads as a round number.
  function round_goal(n) {
    let value = Math.max(1, Number(n) || 0);
    let step = 10 ** Math.max(0, Math.floor(Math.log10(value)) - 1);
    // The small allowance keeps 100 × 1.1 (= 110.00000000000001) at 110.
    return Math.ceil(value / step - 1e-9) * step;
  }

  function goal_options(snapshot) {
    let { journey, stats } = snapshot;
    let trades = Math.max(GOAL_MIN_TRADES, stats.count);
    let trade_goal = (step) => ({ kind: "trades", target: round_goal(trades * step), from: stats.count });
    if (journey && journey.end.value > 0) {
      return [
        ...GOAL_VALUE_STEPS.map((step) => ({ kind: "value", target: round_goal(journey.end.value * step), from: journey.end.value })),
        trade_goal(GOAL_TRADE_STEPS[0]),
      ];
    }
    return GOAL_TRADE_STEPS.map(trade_goal);
  }

  const goal_label = (goal) => (goal.kind === "value" ? `Reach ${short(goal.target)} value` : `Complete ${full(goal.target)} trades`);

  function goal(snapshot, ctx) {
    if (!ctx.goal_can_set) return null;
    let next = ctx.year + 1;
    let options = goal_options(snapshot);
    let chosen = ctx.goal_for(next);
    let verdict = el("p", "w-quiz-verdict");
    verdict.setAttribute("aria-live", "polite");
    let buttons = options.map((option, i) => {
      let sub = option.kind === "value" ? `From ${short(option.from)} today` : `${full(option.from)} this year`;
      let button = D.button("w-quiz-choice w-goal-choice", [el("span", "w-quiz-key", String(i + 1)), el("span", "w-goal-copy", [el("b", "", goal_label(option)), el("span", "", sub)])]);
      button.addEventListener("click", () => pick(i));
      return button;
    });
    let mark = () =>
      buttons.forEach((button, i) => {
        let on = !!chosen && chosen.kind === options[i].kind && chosen.target === options[i].target;
        button.classList.toggle("is-right", on);
        button.setAttribute("aria-pressed", String(on));
      });
    let say = () => {
      verdict.textContent = chosen ? `Goal set: ${goal_label(chosen).toLowerCase()} by the end of ${next}. Settings shows how close you are.` : "";
    };
    // The target, drawn as an empty ring waiting to be filled.
    let target = el("span", "");
    let ring = el("div", "w-goal-ring is-target", target);
    let show_target = () => {
      target.textContent = chosen ? (chosen.kind === "value" ? short(chosen.target) : full(chosen.target)) : String(next);
    };
    function pick(i) {
      chosen = { year: next, kind: options[i].kind, target: options[i].target, from: options[i].from, set_at: Date.now() };
      void ctx.set_goal(chosen);
      mark();
      say();
      show_target();
    }
    mark();
    say();
    show_target();
    let parts = slide(
      "goal",
      "split",
      [
        eyebrow(String(next)),
        big(chosen ? `Your ${next} goal` : `Set a goal for ${next}`, "name"),
        el("ol", "w-quiz w-goals", buttons.map((button) => el("li", "", button))),
        verdict,
        line(`Pick one, or skip it. Next December's Wrapped tells you if you made it.`),
      ],
      ring,
    );
    return {
      node: parts.node,
      on_key(event) {
        let n = Number(event.key);
        if (!(n >= 1 && n <= buttons.length)) return false;
        pick(n - 1);
        return true;
      },
      enter() {
        copy_rise(parts);
        D.rise(buttons, { delay: 250, step: 90, distance: 18 });
        D.rise([ring], { delay: 200, distance: 30 });
      },
    };
  }

  // ---- last year's goal, a year later --------------------------------------------------------------------
  function goal_check(snapshot, ctx) {
    let set = ctx.goal_for(ctx.year);
    if (!set) return null;
    let now = set.kind === "value" ? snapshot.journey?.end.value : snapshot.stats.count;
    if (!(Number(now) >= 0) || !(set.target > 0)) return null;
    let share = now / set.target;
    let hit = share >= 1;
    let shown = set.kind === "value" ? short : full;
    let ring = el("div", `w-goal-ring${hit ? " is-hit" : ""}`, el("span", "", hit ? "✓" : `${Math.floor(Math.min(0.99, share) * 100)}%`));
    ring.style.setProperty("--share", String(Math.min(1, share)));
    let parts = slide(
      "goal_check",
      "split",
      [
        eyebrow(`Your ${ctx.year} goal`),
        big(hit ? "Goal hit" : `${Math.floor(Math.min(0.99, share) * 100)}% of the way`, "name"),
        line([set.kind === "value" ? "You set out to reach " : "You set out to complete ", em(set.kind === "value" ? `${shown(set.target)} value` : `${shown(set.target)} trades`), ". You got to ", em(shown(now)), "."]),
      ],
      ring,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        D.rise([ring], { delay: 250, distance: 30 });
      },
    };
  }

  // ---- scoreboard -------------------------------------------------------------------------------------
  function record(snapshot, ctx) {
    let { stats } = snapshot;
    let { wins, losses, even } = stats.outcomes;
    if (wins + losses === 0) return null;
    let win_number = el("span", "is-win", full(wins));
    let loss_number = el("span", "is-loss", full(losses));
    let chart = C.skyline(stats.bars, ctx.year);
    let parts = slide(
      "record",
      "stack",
      [
        eyebrow("The scoreboard"),
        big([win_number, el("span", "w-big-dash", "–"), loss_number], "lg"),
        line([
          em(plural(wins, "win")),
          " and ",
          em(`${full(losses)} ${losses === 1 ? "loss" : "losses"}`),
          ". ",
          em(signed(stats.value.net), tone_of(stats.value.net)),
          ` overall ${D.at_values(stats)}.`,
          even ? ` ${full(even)} came out even.` : "",
        ]),
        partial_note(stats),
      ],
      chart.node,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        D.count_to(win_number, wins, { delay: 150 });
        D.count_to(loss_number, losses, { delay: 150 });
        chart.play(350);
      },
    };
  }

  // ---- best and worst trade ---------------------------------------------------------------------------
  function item_tile(item, ctx, with_links) {
    let value = ctx.value_of(item);
    let children = [el("span", "w-tile-art", D.item_thumb(item)), el("span", "w-tile-name", item.name || "Item"), el("span", "w-tile-value", value > 0 ? short(value) : "No value")];
    let tile = with_links ? D.link("w-tile", children, D.item_url(item)) : el("div", "w-tile", children);
    tile.title = item.name || "";
    return tile;
  }

  function robux_tile(amount) {
    return el("div", "w-tile is-robux", [el("span", "w-tile-art", el("span", "w-robux-mark", "R$")), el("span", "w-tile-name", "Robux"), el("span", "w-tile-value", short(amount))]);
  }

  function trade_side(label, side_items, robux, total, ctx, with_links) {
    let tiles = side_items.map((item) => item_tile(item, ctx, with_links));
    if (robux > 0) tiles.push(robux_tile(robux));
    return el("div", "w-trade-side", [el("p", "w-trade-head", [el("span", "", label), el("b", "", short(total))]), el("div", "w-trade-tiles", tiles)]);
  }

  // options.links: item tiles open the catalog (the recap). In the story a click moves on instead.
  function trade_card(trade, ctx, options = {}) {
    let gave = trade_side("You gave", trade.gave, trade.gave_robux, trade.gave_total, ctx, options.links);
    let got = trade_side("You got", trade.got, trade.got_robux, trade.got_total, ctx, options.links);
    let node = el("div", "w-trade", [gave, el("span", "w-trade-arrow", "→"), got]);
    return { node, gave, got };
  }

  function trade_slide(key, heading, trade, closing, ctx, stats) {
    if (!trade) return null;
    let card = trade_card(trade, ctx);
    let tone = tone_of(trade.diff);
    let parts = slide(
      key,
      "split",
      [
        eyebrow(heading),
        big(signed(trade.diff), `md is-${tone}`),
        line([`${D.long_day_label(trade.at)}, with `, em(trade.partner?.name || "someone"), `. ${closing}`]),
        partial_note(stats),
      ],
      card.node,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        D.rise([card.gave], { delay: 250, distance: 34 });
        D.rise([card.got], { delay: 480, distance: 34 });
      },
    };
  }

  const best = (snapshot, ctx) =>
    trade_slide("best", "Best trade", snapshot.stats.best, "What you got is worth that much more today than what you gave.", ctx, snapshot.stats);
  const worst = (snapshot, ctx) =>
    trade_slide("worst", "The one that got away", snapshot.stats.worst, "What you gave is worth that much more today. It happens to everyone.", ctx, snapshot.stats);

  // ---- trader type ------------------------------------------------------------------------------------
  function type(snapshot, ctx) {
    let { archetype } = snapshot.stats;
    if (!archetype) return null;
    let card = NteWrappedCard.build(snapshot, ctx, { face_down: true });
    let parts = slide("type", "split", [eyebrow("Your trader type"), big(archetype.title, "name is-foil"), line(archetype.reason), partial_note(snapshot.stats)], card.node);
    return {
      node: parts.node,
      enter() {
        D.rise([parts.copy.children[0]]);
        D.rise([card.node], { delay: 100, distance: 40 });
        setTimeout(card.reveal, D.reduced_motion() ? 0 : 700);
        D.rise([...parts.copy.children].slice(1), { delay: 1300 });
      },
    };
  }

  // ---- outro ------------------------------------------------------------------------------------------
  function outro(snapshot, ctx) {
    let card = NteWrappedCard.build(snapshot, ctx);
    let share_btn = D.button("w-btn", "Share your year");
    share_btn.addEventListener("click", () => ctx.open_share());
    let recap_btn = D.button("w-btn w-btn-quiet", "Full recap");
    recap_btn.addEventListener("click", ctx.open_recap);
    let again_btn = D.button("w-btn w-btn-quiet", "Watch again");
    again_btn.addEventListener("click", ctx.replay);
    let actions = el("div", "w-actions", [share_btn, recap_btn, again_btn]);
    let parts = slide(
      "outro",
      "split",
      [eyebrow(`${ctx.year}, wrapped`), big("That's your year.", "name"), line("Share your card in Discord or anywhere else, or open the full recap for every number behind it."), partial_note(snapshot.stats), actions],
      card.node,
    );
    return {
      node: parts.node,
      enter() {
        copy_rise(parts);
        D.rise([card.node], { delay: 150, distance: 40 });
      },
    };
  }

  // ---- pictures: each slide as a picture to share (drawn by NteWrappedPictures) -------------------------
  // A spec is { eyebrow, title, lines, art: { kind, ... } }, or null when the slide has nothing to show.
  const tile_of = (item, badge, caption) => ({ item, badge, caption });
  const PICTURES = {
    volume: (s, ctx) => ({
      eyebrow: `My ${ctx.year} in trades`,
      title: `${full(s.stats.count)} trades`,
      lines: [`With ${people(s.stats.partners.count)}, on ${plural(s.stats.days.active, "day")}.`],
      art: { kind: "signature" },
    }),
    value: (s, ctx) =>
      s.journey && {
        eyebrow: `My value in ${ctx.year}`,
        title: s.journey.delta === 0 ? "No change" : signed(s.journey.delta),
        lines: [`${short(s.journey.start.value)} → ${short(s.journey.end.value)}${s.journey.pct !== null && s.journey.delta !== 0 ? ` (${D.signed_percent(s.journey.pct)})` : ""}, by Rolimons.`],
        art: { kind: "value", colour: s.journey.delta >= 0 ? "#36e3a2" : "#ff5a7d" },
      },
    people: (s, ctx) => {
      let [top] = s.stats.partners.top;
      if (!top) return null;
      return {
        eyebrow: `My people in ${ctx.year}`,
        title: top.name || `User ${top.id}`,
        lines: [`${plural(top.trades, "trade")} together, ${people(s.stats.partners.count)} in total this year.`],
        art: { kind: "people", people: s.stats.partners.top.map((p) => ({ id: p.id, name: p.name, sub: plural(p.trades, "trade") })) },
      };
    },
    fish: (s) => {
      let found = s.stats.big_fish;
      if (!found?.count) return null;
      return {
        eyebrow: "Big fish",
        title: `${full(found.count)} of Rolimons' top ${full(found.board)}`,
        lines: ["The richest players I traded with this year."],
        art: { kind: "people", people: found.top.map((p) => ({ id: p.id, name: p.name, sub: `#${full(p.rank)} · ${short(p.value)}` })) },
      };
    },
    items: (s, ctx) => {
      let [top, ...rest] = s.stats.items.top;
      if (!top) return null;
      return {
        eyebrow: `My item of ${ctx.year}`,
        title: top.name || "Item",
        lines: [`In my trades ${plural(top.times, "time")}: ${full(top.in)} in, ${full(top.out)} out.`],
        art: { kind: "items", items: [top, ...rest].slice(0, 4).map((item, i) => tile_of(item, `×${full(item.times)}`, i ? "" : "Most traded")) },
      };
    },
    catches: (s) => {
      let rare = s.stats.items.best_serial;
      let pricey = s.stats.items.priciest_got;
      let has_rare = !!rare && rare.serial <= RARE_SERIAL_MAX;
      let has_pricey = !!pricey && pricey.value > 0;
      if (!has_rare && !has_pricey) return null;
      return {
        eyebrow: "My biggest catches",
        title: has_rare ? `Serial #${full(rare.serial)}` : short(pricey.value),
        lines: [has_rare && `Rarest pickup: ${rare.item.name || "an item"}.`, has_pricey && `Priciest pickup: ${pricey.item.name || "an item"}, worth ${short(pricey.value)}.`].filter(Boolean),
        art: { kind: "items", items: [has_rare && tile_of(rare.item, `#${full(rare.serial)}`, "Rarest pickup"), has_pricey && tile_of(pricey.item, short(pricey.value), "Priciest pickup")].filter(Boolean) },
      };
    },
    taste: (s) => {
      let t = s.stats.taste;
      if (!t || t.in.known < TASTE_MIN_KNOWN) return null;
      let parts = (side) => [
        [side.known ? side.high / side.known : 0, "#36e3a2"],
        [side.known ? side.normal / side.known : 0, "rgba(77, 181, 255, 0.75)"],
        [side.known ? side.low / side.known : 0, "rgba(255, 255, 255, 0.22)"],
      ];
      let high = (side) => `${side.known ? Math.round((side.high / side.known) * 100) : 0}% high`;
      return {
        eyebrow: "My trading taste",
        title: `${high(t.in)} demand in`,
        lines: [`${high(t.out)} on what went out. Projecteds: ${full(t.in.projected)} in, ${full(t.out.projected)} out.`],
        art: { kind: "bars", stacks: [{ label: "Came in", parts: parts(t.in), note: high(t.in) }, { label: "Went out", parts: parts(t.out), note: high(t.out) }] },
      };
    },
    hands: (s, ctx) => {
      let { flips } = s.stats;
      let longest = s.held?.longest?.[0];
      if (!flips && !longest) return null;
      let kept = longest ? ctx.item_from_key(longest.key) : null;
      return {
        eyebrow: flips ? "Quick hands" : "Diamond hands",
        title: flips ? S.format_duration(flips.fastest.hold_ms) : `Since ${D.month_year_label(longest.since_ms)}`,
        lines: [flips && `My fastest flip: ${flips.fastest.item.name || "an item"}, in and out that fast.`, longest && `Held longest: ${kept.name || "an item"}, since ${D.month_year_label(longest.since_ms)}.`].filter(Boolean),
        art: { kind: "items", items: [flips && tile_of(flips.fastest.item, S.format_duration(flips.fastest.hold_ms), "Fastest flip"), longest && tile_of(kept, D.month_year_label(longest.since_ms), "Held the longest")].filter(Boolean) },
      };
    },
    record: (s, ctx) => {
      let { wins, losses } = s.stats.outcomes;
      if (wins + losses === 0) return null;
      return { eyebrow: `My ${ctx.year} scoreboard`, title: `${full(wins)}–${full(losses)}`, lines: [`${signed(s.stats.value.net)} overall ${D.at_values(s.stats)}.`], art: { kind: "signature" } };
    },
    best: (s, ctx) =>
      s.stats.best && {
        eyebrow: `My best trade of ${ctx.year}`,
        title: signed(s.stats.best.diff),
        lines: [`${D.long_day_label(s.stats.best.at)}, with ${s.stats.best.partner?.name || "someone"}.`],
        art: { kind: "trade", trade: s.stats.best },
      },
    worst: (s) =>
      s.stats.worst && {
        eyebrow: "The one that got away",
        title: signed(s.stats.worst.diff),
        lines: [`${D.long_day_label(s.stats.worst.at)}, with ${s.stats.worst.partner?.name || "someone"}. It happens to everyone.`],
        art: { kind: "trade", trade: s.stats.worst },
      },
    robux: (s) => {
      let spent = Number(s.robux?.purchasesTotal) || 0;
      if (!(spent > 0)) return null;
      return {
        eyebrow: "Robux, last 12 months",
        title: `R$ ${short(spent)} spent`,
        lines: [s.robux.salesTotal > 0 && `R$ ${short(s.robux.salesTotal)} came in from sales.`, "By Roblox's own count."].filter(Boolean),
        art: { kind: "coin" },
      };
    },
    versus: (s, ctx) => {
      let last = s.last_year;
      if (!last) return null;
      let change = last.count > 0 ? (s.stats.count - last.count) / last.count : null;
      let row = (label, before, now) => ({ label, before, now, text_before: full(before), text_now: full(now) });
      return {
        eyebrow: `Me vs ${ctx.year - 1}`,
        title: change === null ? "First year trading" : growth_title(growth_text(last.count, s.stats.count)),
        lines: [`${full(s.stats.count)} trades in ${ctx.year}, ${full(last.count)} in ${ctx.year - 1}.`],
        art: { kind: "bars", legend: [ctx.year - 1, ctx.year], rows: [row("Trades", last.count, s.stats.count), row("People", last.partners, s.stats.partners.count), row("Days trading", last.days, s.stats.days.active)] },
      };
    },
    signature: (s) =>
      s.stats.read.done >= SIGNATURE_MIN_READ && {
        eyebrow: "My trading signature",
        title: S.signature_words(s.signature).join(" · "),
        lines: ["How I trade, on six measures."],
        art: { kind: "radar", axes: s.signature },
      },
  };

  // In story order. title: the name of the slide's bar in the top bar. hues: the three colours of the
  // backdrop while the slide is up. needs_details: built from trade details, so worth rebuilding once
  // more trades are read.
  // needs_details also covers slides whose data arrives after the story starts (the leaderboard, last year,
  // Robux); may_show(ctx) says whether such a slide can show at all.
  const LIST = [
    { key: "intro", title: "Intro", ms: 5200, hues: ["#8f7bff", "#d16bff", "#4db5ff"], build: intro },
    { key: "volume", title: "Trades", ms: 7000, hues: ["#8f7bff", "#4db5ff", "#36e3a2"], build: volume, picture: PICTURES.volume },
    { key: "calendar", title: "Busiest day", ms: 7500, hues: ["#36e3a2", "#4db5ff", "#8f7bff"], build: calendar },
    { key: "clock", title: "When you trade", ms: 7500, hues: ["#ffc24d", "#ff5a7d", "#d16bff"], build: clock },
    { key: "value", title: "Your value", ms: 9000, hues: ["#4db5ff", "#36e3a2", "#8f7bff"], build: value, picture: PICTURES.value },
    { key: "goal_check", title: "Your goal", ms: 8000, hues: ["#36e3a2", "#ffc24d", "#4db5ff"], build: goal_check, needs_details: true, may_show: (ctx) => !!ctx.goal_for(ctx.year) },
    { key: "milestones", title: "Milestones", ms: 8000, hues: ["#ffc24d", "#ff8a5c", "#8f7bff"], build: milestones },
    { key: "people", title: "Your people", ms: 7500, hues: ["#d16bff", "#ff5a7d", "#ffc24d"], build: people_slide, picture: PICTURES.people },
    { key: "fish", title: "Big fish", ms: 8000, hues: ["#4db5ff", "#36e3a2", "#ffc24d"], build: fish, needs_details: true, picture: PICTURES.fish },
    { key: "items", title: "Item of the year", ms: 9000, hues: ["#4db5ff", "#8f7bff", "#d16bff"], build: items, needs_details: true, picture: PICTURES.items },
    { key: "catches", title: "Biggest catches", ms: 8000, hues: ["#ffc24d", "#d16bff", "#4db5ff"], build: catches, needs_details: true, picture: PICTURES.catches },
    { key: "taste", title: "Your taste", ms: 8500, hues: ["#36e3a2", "#4db5ff", "#d16bff"], build: taste, needs_details: true, picture: PICTURES.taste },
    { key: "hands", title: "Quick hands", ms: 8500, hues: ["#ff8a5c", "#ffc24d", "#8f7bff"], build: hands, needs_details: true, picture: PICTURES.hands },
    { key: "record", title: "Scoreboard", ms: 9000, hues: ["#36e3a2", "#ff5a7d", "#8f7bff"], build: record, needs_details: true, picture: PICTURES.record },
    { key: "best", title: "Best trade", ms: 8500, hues: ["#36e3a2", "#ffc24d", "#4db5ff"], build: best, needs_details: true, picture: PICTURES.best },
    { key: "worst", title: "The one that got away", ms: 8500, hues: ["#ff5a7d", "#8f7bff", "#d16bff"], build: worst, needs_details: true, picture: PICTURES.worst },
    { key: "robux", title: "Robux", ms: 7500, hues: ["#36e3a2", "#ffc24d", "#8f7bff"], build: robux, needs_details: true, may_show: (ctx) => ctx.year === new Date().getFullYear(), picture: PICTURES.robux },
    { key: "versus", title: "You vs last year", ms: 8500, hues: ["#8f7bff", "#4db5ff", "#ffc24d"], build: versus, needs_details: true, picture: PICTURES.versus },
    { key: "signature", title: "Your signature", ms: 9500, hues: ["#d16bff", "#4db5ff", "#36e3a2"], build: signature_slide, needs_details: true, picture: PICTURES.signature },
    { key: "type", title: "Trader type", ms: 9000, hues: ["#8f7bff", "#36e3a2", "#ffc24d"], build: type, needs_details: true },
    { key: "goal", title: "Next year", ms: 12000, hues: ["#ffc24d", "#8f7bff", "#36e3a2"], build: goal },
    { key: "outro", title: "Your card", ms: 0, hues: ["#8f7bff", "#ffc24d", "#d16bff"], build: outro, needs_details: true },
  ];

  return { LIST, RAP_NOTE, trade_card, item_tile, item_facts, quiz_order, goal_options, round_goal };
})();
