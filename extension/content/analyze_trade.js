(function () {
  "use strict";

  window.nte_create_analyze_trade_feature = function nte_create_analyze_trade_feature(deps) {
    // analyze run: idle -> loading -> active (result | error) -> idle (close); a new run or close retires the old one; no reply in 30 s is an error
    const ANALYZE_TIMEOUT_MS = 30000;
    let request_token = 0;
    let escape_handler = null;
    let style_injected = false;

    function esc(text) {
      return deps.esc(text);
    }

    function attr_esc(text) {
      return deps.attr_esc(text);
    }

    function inject_styles() {
      if (style_injected) return;
      style_injected = true;
      let style = document.createElement("style");
      style.textContent = `
        html.nte-analyze-trade-open{overflow:hidden!important}
        .nte-analyze-trade-modal{position:fixed!important;inset:0!important;z-index:2147483630!important;display:grid!important;place-items:center!important;padding:24px!important;background:rgba(6,8,12,.72)!important;backdrop-filter:blur(10px);animation:nteAnalyzeModalIn .16s ease;pointer-events:auto!important}
        .nte-analyze-trade-window{position:relative!important;display:flex;flex-direction:column;width:min(940px,100%);max-height:min(92vh,940px);overflow:hidden;border-radius:16px;background:#131722;border:1px solid rgba(148,163,184,.16);box-shadow:0 30px 80px rgba(0,0,0,.55);color:#e6ebf5;font-family:'Builder Sans','Inter','Segoe UI',Roboto,system-ui,sans-serif;font-variant-numeric:tabular-nums;animation:nteAnalyzeWindowIn .2s cubic-bezier(.2,.8,.2,1)}
        .nte-analyze-trade-window:focus{outline:none}
        .light-theme .nte-analyze-trade-window{background:#fff;border-color:rgba(15,23,42,.1);box-shadow:0 28px 70px rgba(15,23,42,.18);color:#16202e}
        .nte-analyze-trade-topbar{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 16px 14px 20px;border-bottom:1px solid rgba(148,163,184,.12);flex:0 0 auto}
        .light-theme .nte-analyze-trade-topbar{border-bottom-color:rgba(15,23,42,.08)}
        .nte-analyze-trade-brand{display:flex;align-items:center;gap:10px;min-width:0}
        .nte-analyze-trade-brand-mark{display:flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:8px;overflow:hidden;flex:0 0 auto;background:#100b2a}
        .nte-analyze-trade-brand-mark img{width:100%;height:100%;object-fit:cover}
        .nte-analyze-trade-brand-text{min-width:0;display:flex;flex-direction:column;gap:2px}
        .nte-analyze-trade-brand-title{font-size:15px;font-weight:800;letter-spacing:-.01em;line-height:1.2}
        .nte-analyze-trade-close{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:8px;border:0;background:transparent;color:inherit;opacity:.6;cursor:pointer;font:inherit;font-size:20px;line-height:1;transition:background-color .15s,opacity .15s}
        .nte-analyze-trade-close:hover{opacity:1;background:rgba(148,163,184,.14)}
        .nte-analyze-trade-body{flex:1 1 auto;min-height:0;overflow:auto;padding:18px 20px 16px;display:flex;flex-direction:column;gap:14px;scrollbar-width:thin}
        .nte-analyze-trade-body>*{flex-shrink:0}
        .nte-analyze-trade-verdict{display:flex;align-items:center;gap:14px;padding:16px 18px;border-radius:12px;background:rgba(148,163,184,.07);border:1px solid rgba(148,163,184,.14)}
        .light-theme .nte-analyze-trade-verdict{background:rgba(15,23,42,.03);border-color:rgba(15,23,42,.08)}
        .nte-analyze-trade-verdict.is-good{background:rgba(34,197,94,.1);border-color:rgba(34,197,94,.28)}
        .nte-analyze-trade-verdict.is-bad{background:rgba(239,68,68,.1);border-color:rgba(239,68,68,.28)}
        .nte-analyze-trade-verdict.is-warn{background:rgba(245,158,11,.1);border-color:rgba(245,158,11,.28)}
        .light-theme .nte-analyze-trade-verdict.is-good{background:rgba(22,163,74,.07);border-color:rgba(22,163,74,.25)}
        .light-theme .nte-analyze-trade-verdict.is-bad{background:rgba(220,38,38,.06);border-color:rgba(220,38,38,.22)}
        .light-theme .nte-analyze-trade-verdict.is-warn{background:rgba(217,119,6,.07);border-color:rgba(217,119,6,.24)}
        .nte-analyze-trade-verdict-icon{flex:0 0 auto;display:grid;place-items:center;width:38px;height:38px;border-radius:50%;background:rgba(148,163,184,.14);color:inherit}
        .nte-analyze-trade-verdict-icon svg{width:20px;height:20px}
        .nte-analyze-trade-verdict.is-good .nte-analyze-trade-verdict-icon{background:#22c55e;color:#04210f}
        .nte-analyze-trade-verdict.is-bad .nte-analyze-trade-verdict-icon{background:#ef4444;color:#2a0606}
        .nte-analyze-trade-verdict.is-warn .nte-analyze-trade-verdict-icon{background:#f59e0b;color:#2a1a02}
        .nte-analyze-trade-panel.is-loading .nte-analyze-trade-verdict-icon svg{animation:nteAnalyzeSpin 1.2s linear infinite}
        .nte-analyze-trade-verdict-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
        .nte-analyze-trade-verdict-title{font-size:17px;font-weight:800;letter-spacing:-.01em;line-height:1.3}
        .nte-analyze-trade-verdict-action{font-size:13px;line-height:1.45;opacity:.78}
        .nte-analyze-trade-caution{display:flex;align-items:flex-start;gap:12px;padding:14px 16px;border-radius:12px;background:rgba(245,158,11,.14);border:1px solid rgba(245,158,11,.5);color:#fcd34d}
        .light-theme .nte-analyze-trade-caution{background:rgba(217,119,6,.1);border-color:rgba(217,119,6,.45);color:#92400e}
        .nte-analyze-trade-caution svg{flex:0 0 auto;width:26px;height:26px;margin-top:1px}
        .nte-analyze-trade-caution strong{display:block;font-size:17px;font-weight:800;letter-spacing:-.01em;line-height:1.25}
        .nte-analyze-trade-caution span{display:block;margin-top:3px;font-size:13px;line-height:1.45;opacity:.9}
        .nte-analyze-trade-summary{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-radius:12px;border:1px solid rgba(148,163,184,.14);overflow:hidden}
        .light-theme .nte-analyze-trade-summary{border-color:rgba(15,23,42,.09)}
        .nte-analyze-trade-stat{display:flex;flex-direction:column;gap:3px;padding:12px 14px;min-width:0}
        .nte-analyze-trade-stat+.nte-analyze-trade-stat{border-left:1px solid rgba(148,163,184,.12)}
        .light-theme .nte-analyze-trade-stat+.nte-analyze-trade-stat{border-left-color:rgba(15,23,42,.08)}
        .nte-analyze-trade-stat-label{font-size:10.5px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;opacity:.55}
        .nte-analyze-trade-stat-value{font-size:18px;font-weight:800;letter-spacing:-.01em;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .nte-analyze-trade-stat-value small{margin-left:4px;font-size:12px;font-weight:700;opacity:.8}
        .nte-analyze-trade-stat-sub{font-size:11.5px;opacity:.62}
        .nte-analyze-trade-stat.is-up .nte-analyze-trade-stat-value{color:#4ade80}
        .nte-analyze-trade-stat.is-down .nte-analyze-trade-stat-value{color:#f87171}
        .light-theme .nte-analyze-trade-stat.is-up .nte-analyze-trade-stat-value{color:#15803d}
        .light-theme .nte-analyze-trade-stat.is-down .nte-analyze-trade-stat-value{color:#b91c1c}
        .nte-analyze-trade-reasons{padding:14px 16px;border-radius:12px;background:rgba(148,163,184,.05);border:1px solid rgba(148,163,184,.12)}
        .light-theme .nte-analyze-trade-reasons{background:rgba(15,23,42,.025);border-color:rgba(15,23,42,.08)}
        .nte-analyze-trade-reasons-title{font-size:10.5px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;opacity:.55;margin-bottom:10px}
        .nte-analyze-trade-reason-list{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}
        .nte-analyze-trade-reason{position:relative;padding-left:16px;font-size:13px;line-height:1.55;opacity:.88}
        .nte-analyze-trade-reason:before{content:"";position:absolute;left:2px;top:8px;width:6px;height:6px;border-radius:50%;background:#94a3b8}
        .nte-analyze-trade-reasons.is-bad .nte-analyze-trade-reason:before{background:#ef4444}
        .nte-analyze-trade-reasons.is-good .nte-analyze-trade-reason:before{background:#22c55e}
        .nte-analyze-trade-reasons.is-warn .nte-analyze-trade-reason:before{background:#f59e0b}
        .nte-analyze-trade-reason strong{font-weight:800}
        .nte-analyze-trade-sides{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}
        .nte-analyze-trade-side{display:flex;flex-direction:column;min-width:0;padding:12px;border-radius:12px;background:rgba(148,163,184,.05);border:1px solid rgba(148,163,184,.12);box-shadow:inset 0 3px 0 var(--nte-side-accent,transparent)}
        .light-theme .nte-analyze-trade-side{background:rgba(15,23,42,.025);border-color:rgba(15,23,42,.08)}
        .nte-analyze-trade-side.is-give{--nte-side-accent:rgba(239,68,68,.75)}
        .nte-analyze-trade-side.is-receive{--nte-side-accent:rgba(34,197,94,.75)}
        .nte-analyze-trade-side-head{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin:2px 2px 10px}
        .nte-analyze-trade-side-kicker{font-size:10.5px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;opacity:.55}
        .nte-analyze-trade-side-title{margin-top:3px;font-size:13px;font-weight:700;opacity:.85}
        .nte-analyze-trade-side-totals{text-align:right}
        .nte-analyze-trade-side-total{font-size:17px;font-weight:800;letter-spacing:-.01em;line-height:1.1}
        .nte-analyze-trade-side-rap{margin-top:3px;font-size:11.5px;opacity:.6}
        .nte-analyze-trade-items{display:grid;gap:6px;max-height:340px;overflow:auto;scrollbar-width:thin}
        .nte-analyze-trade-item{display:grid;grid-template-columns:40px minmax(0,1fr);gap:10px;align-items:center;padding:8px;border-radius:10px;background:rgba(148,163,184,.06)}
        .light-theme .nte-analyze-trade-item{background:#fff;box-shadow:inset 0 0 0 1px rgba(15,23,42,.06)}
        .nte-analyze-trade-thumb{width:40px;height:40px;border-radius:8px;object-fit:contain;background:rgba(148,163,184,.12)}
        .nte-analyze-trade-thumb.nte-history-thumb--empty{display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;opacity:.6}
        .nte-analyze-trade-robux-mark{display:flex;align-items:center;justify-content:center;background:rgba(245,158,11,.12);font-size:12px;font-weight:800;color:#f59e0b}
        .nte-analyze-trade-item-copy{min-width:0}
        .nte-analyze-trade-item-line{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
        .nte-analyze-trade-item-name{min-width:0;font-size:13px;font-weight:700;line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .nte-analyze-trade-item-main{font-size:13px;font-weight:800;line-height:1.3;white-space:nowrap}
        .nte-analyze-trade-item-meta{margin-top:3px;display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;font-size:11.5px;line-height:1.3}
        .nte-analyze-trade-item-meta>span:first-child:not(.nte-analyze-trade-chip){opacity:.62}
        .nte-analyze-trade-chip{display:inline-flex;align-items:center;padding:1px 6px;border-radius:5px;font-size:10.5px;font-weight:700;line-height:1.4;background:rgba(148,163,184,.14)}
        .nte-analyze-trade-chip[data-level="3"],.nte-analyze-trade-chip[data-level="4"]{background:rgba(34,197,94,.14);color:#4ade80}
        .nte-analyze-trade-chip[data-level="0"],.nte-analyze-trade-chip[data-level="1"]{background:rgba(239,68,68,.14);color:#f87171}
        .light-theme .nte-analyze-trade-chip[data-level="3"],.light-theme .nte-analyze-trade-chip[data-level="4"]{color:#15803d}
        .light-theme .nte-analyze-trade-chip[data-level="0"],.light-theme .nte-analyze-trade-chip[data-level="1"]{color:#b91c1c}
        .nte-analyze-trade-chip.is-warn{background:rgba(245,158,11,.16);color:#fbbf24}
        .light-theme .nte-analyze-trade-chip.is-warn{color:#b45309}
        .nte-analyze-trade-chip.is-note{background:rgba(96,165,250,.16);color:#93c5fd}
        .light-theme .nte-analyze-trade-chip.is-note{color:#1d4ed8}
        .nte-analyze-trade-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:12px;border-top:1px solid rgba(148,163,184,.12);flex-wrap:wrap}
        .light-theme .nte-analyze-trade-foot{border-top-color:rgba(15,23,42,.08)}
        .nte-analyze-trade-disclaimer{display:inline-flex;align-items:center;gap:7px;font-size:11.5px;line-height:1.45;opacity:.6;flex:1;min-width:0}
        .nte-analyze-trade-disclaimer svg{flex:0 0 auto;width:13px;height:13px}
        .nte-analyze-trade-credit a{display:inline-flex;align-items:center;gap:7px;min-height:28px;padding:0 10px;border-radius:999px;background:rgba(148,163,184,.1);color:inherit;text-decoration:none;font-size:11.5px;font-weight:700;opacity:.8;transition:opacity .15s,background-color .15s}
        .nte-analyze-trade-credit a:hover{opacity:1;background:rgba(148,163,184,.18)}
        .nte-analyze-trade-credit img{width:16px;height:16px;border-radius:4px;object-fit:contain}
        .nte-analyze-trade-loader{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
        .nte-analyze-trade-loader .nte-analyze-trade-side{gap:10px;padding:14px}
        .nte-analyze-trade-skel{display:block;height:40px;border-radius:10px;background:linear-gradient(90deg,rgba(148,163,184,.1),rgba(148,163,184,.22),rgba(148,163,184,.1));background-size:220% 100%;animation:nteAnalyzePulse 1.15s linear infinite}
        .nte-analyze-trade-skel.is-head{height:14px;width:45%;border-radius:999px}
        @keyframes nteAnalyzePulse{to{background-position:-220% 0}}
        @keyframes nteAnalyzeSpin{to{transform:rotate(360deg)}}
        @keyframes nteAnalyzeModalIn{from{opacity:0}to{opacity:1}}
        @keyframes nteAnalyzeWindowIn{from{opacity:0;transform:translateY(10px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}
        @media (prefers-reduced-motion:reduce){.nte-analyze-trade-modal,.nte-analyze-trade-window,.nte-analyze-trade-skel,.nte-analyze-trade-verdict-icon svg{animation:none!important}}
        @media (max-width:700px){
          .nte-analyze-trade-modal{padding:max(8px,env(safe-area-inset-top,0px)) max(8px,env(safe-area-inset-right,0px)) max(8px,env(safe-area-inset-bottom,0px)) max(8px,env(safe-area-inset-left,0px))!important;place-items:end center!important}
          .nte-analyze-trade-window{max-height:calc(100dvh - 16px - env(safe-area-inset-top,0px) - env(safe-area-inset-bottom,0px));border-radius:16px}
          .nte-analyze-trade-topbar{padding:12px 12px 12px 14px}
          .nte-analyze-trade-body{gap:12px;padding:14px;overscroll-behavior:contain}
          .nte-analyze-trade-sides,.nte-analyze-trade-loader{grid-template-columns:minmax(0,1fr)}
          .nte-analyze-trade-verdict{align-items:flex-start;gap:12px;padding:14px}
          .nte-analyze-trade-verdict-icon{width:32px;height:32px}
          .nte-analyze-trade-verdict-icon svg{width:17px;height:17px}
          .nte-analyze-trade-verdict-title{font-size:15px}
          .nte-analyze-trade-verdict-action{font-size:12px}
          .nte-analyze-trade-stat{padding:10px}
          .nte-analyze-trade-stat-value{font-size:14px;white-space:normal;overflow-wrap:anywhere}
          .nte-analyze-trade-stat-value small{display:block;margin:2px 0 0;font-size:11px}
          .nte-analyze-trade-items{max-height:none;overflow:visible}
          .nte-analyze-trade-foot{flex-direction:column;align-items:flex-start;gap:8px}
        }
      `;
      document.head.appendChild(style);
    }

    function create_button(reference) {
      let btn = reference ? reference.cloneNode(true) : document.createElement("button");
      btn.type = "button";
      btn.removeAttribute("ng-bind");
      btn.removeAttribute("ng-click");
      btn.removeAttribute("ng-show");
      btn.removeAttribute("ng-disabled");
      btn.removeAttribute("disabled");
      btn.className = String(btn.className || "")
        .replace(/\bng-hide\b/g, "")
        .trim();
      btn.classList.remove("btn-cta-md");
      if (!/\bfoundation-web-button\b/.test(btn.className))
        btn.classList.add("btn-control-md");
      btn.classList.add("nte-analyze-trade-btn");
      btn.onclick = () => run(btn);
      set_btn_idle(btn);
      return btn;
    }

    function paint_action_label(btn, label, with_spinner) {
      if (typeof deps.set_action_label === "function") {
        deps.set_action_label(btn, label, with_spinner);
        return;
      }
      btn.innerHTML = with_spinner
        ? `<span class="nte-history-btn-inner"><span class="nte-history-btn-spinner"></span><span class="nte-history-btn-label">${label}</span></span>`
        : `<span class="nte-history-btn-inner"><span class="nte-history-btn-label">${label}</span></span>`;
    }

    function set_btn_idle(btn) {
      btn.disabled = false;
      btn.__nte_analyze_trade_open = false;
      btn.classList.remove("nte-analyze-trade-btn--loading", "nte-analyze-trade-btn--active");
      paint_action_label(btn, "Analyze Trade", false);
      btn.setAttribute("aria-label", "Analyze this trade");
      btn.title = "Analyze this trade";
    }

    function set_btn_loading(btn) {
      btn.disabled = true;
      btn.classList.remove("nte-analyze-trade-btn--active");
      btn.classList.add("nte-analyze-trade-btn--loading");
      paint_action_label(btn, "Analyzing", true);
      btn.setAttribute("aria-label", "Analyzing this trade");
      btn.title = "Analyzing this trade";
    }

    function set_btn_active(btn) {
      btn.disabled = false;
      btn.__nte_analyze_trade_open = true;
      btn.classList.remove("nte-analyze-trade-btn--loading");
      btn.classList.add("nte-analyze-trade-btn--active");
      paint_action_label(btn, "Analyze Trade", false);
      btn.setAttribute("aria-label", "Hide trade analysis");
      btn.title = "Hide trade analysis";
    }

    function format_number(value) {
      let number = Number(value);
      if (!Number.isFinite(number)) return "N/A";
      return Math.round(number).toLocaleString();
    }

    function format_value(value) {
      if (value === null || value === undefined || value === "") return "N/A";
      return format_number(value);
    }

    function get_runtime_url(path) {
      try {
        return chrome.runtime.getURL(path);
      } catch {
        return "";
      }
    }

    function reason_html(reason) {
      return esc(clean_display_text(reason || "")).replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
    }

    function clean_display_text(value) {
      let text = String(value || "")
        .replace(/[–—]/g, " - ")
        .replace(/\s+/g, " ")
        .trim();
      text = text.replace(/^DECLINE\s+\(([^)]+)\)\s*-\s*/i, "Decline $1 - ");
      text = text.replace(/^ACCEPT\s+\(([^)]+)\)\s*-\s*/i, "Accept $1 - ");
      text = text.replace(/^TAKE\s+\(([^)]+)\)\s*-\s*/i, "Take $1 - ");
      text = text.replace(
        /\bthe economics don't justify accepting as-is\.?/i,
        "the values and risk do not justify accepting this as-is.",
      );
      return text.replace(/\b(DECLINE|ACCEPT|TAKE|COUNTER|HOLD)\b/g, (match) => {
        return match.charAt(0) + match.slice(1).toLowerCase();
      });
    }

    function normalize_copy_key(value) {
      return clean_display_text(value)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
    }

    function get_reasons(result, verdict) {
      let raw = [];
      if (Array.isArray(verdict?.reasons) && verdict.reasons.length) raw = verdict.reasons;
      else if (Array.isArray(result?.reasons) && result.reasons.length) raw = result.reasons;
      else if (typeof verdict?.reasoning === "string" && verdict.reasoning.trim()) raw = [verdict.reasoning];
      else if (typeof result?.reasoning === "string" && result.reasoning.trim()) raw = [result.reasoning];
      let action_key = normalize_copy_key(verdict?.recommended_action || verdict?.recommendation || verdict?.action || "");
      let seen = new Set();
      let out = [];
      raw.forEach((reason) => {
        let text = clean_display_text(reason);
        let key = normalize_copy_key(text);
        // Void's own "(+2 more reason(s) not shown)" line isn't a reason.
        if (!text || !key || key === action_key || seen.has(key) || /^\(\+\d+ more reasons?/i.test(text)) return;
        seen.add(key);
        out.push(text);
      });
      if (out.length) return out.slice(0, 4);
      return [];
    }

    function render_close_button() {
      return '<button type="button" class="nte-analyze-trade-close" aria-label="Close trade analysis">&times;</button>';
    }

    function render_topbar() {
      let logo_url = get_runtime_url("assets/icons/logo.png");
      return `
        <div class="nte-analyze-trade-topbar">
          <div class="nte-analyze-trade-brand">
            ${logo_url ? `<div class="nte-analyze-trade-brand-mark"><img src="${attr_esc(logo_url)}" alt=""></div>` : ""}
            <div class="nte-analyze-trade-brand-text">
              <div class="nte-analyze-trade-brand-title">Trade Analysis</div>
            </div>
          </div>
          ${render_close_button()}
        </div>
      `;
    }

    function remove_modal() {
      document.querySelectorAll(".nte-analyze-trade-modal").forEach((el) => el.remove());
      document.documentElement.classList.remove("nte-analyze-trade-open");
      if (escape_handler) {
        document.removeEventListener("keydown", escape_handler, true);
        escape_handler = null;
      }
    }

    function close(btn) {
      let was_open = !!document.querySelector(".nte-analyze-trade-modal");
      request_token++;
      remove_modal();
      if (btn) set_btn_idle(btn);
      else document.querySelectorAll(".nte-analyze-trade-btn--active,.nte-analyze-trade-btn--loading").forEach((el) => set_btn_idle(el));
      deps.assert_dominance();
      // Only hand focus back if the modal was open; routine refreshes must not steal it.
      if (was_open && btn?.isConnected) {
        try {
          btn.focus({ preventScroll: true });
        } catch {}
      }
    }

    function get_panel(btn) {
      remove_modal();
      document.querySelectorAll(".nte-history-panel").forEach((el) => el.remove());
      document.querySelectorAll(".nte-history-btn--active").forEach((el) => deps.set_history_btn_idle(el));
      document.querySelectorAll(".nte-analyze-trade-btn--active,.nte-analyze-trade-btn--loading").forEach((el) => set_btn_idle(el));
      let modal = document.createElement("div");
      modal.className = "nte-analyze-trade-modal";
      let panel = document.createElement("div");
      panel.className = "nte-analyze-trade-window nte-analyze-trade-panel";
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
      panel.setAttribute("aria-label", "Trade analysis");
      panel.tabIndex = -1;
      modal.appendChild(panel);
      document.body.appendChild(modal);
      document.documentElement.classList.add("nte-analyze-trade-open");
      escape_handler = (event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          event.preventDefault();
          close(btn);
          return;
        }
        if (event.key !== "Tab") return;
        // Simple focus trap: wrap Tab / Shift+Tab inside the panel.
        let focusables = [
          ...panel.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'),
        ].filter((el) => el.getClientRects().length);
        if (!focusables.length) {
          event.preventDefault();
          panel.focus({ preventScroll: true });
          return;
        }
        let first = focusables[0];
        let last = focusables[focusables.length - 1];
        let active = document.activeElement;
        if (event.shiftKey && (active === first || active === panel || !panel.contains(active))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
          event.preventDefault();
          first.focus();
        }
      };
      document.addEventListener("keydown", escape_handler, true);
      setTimeout(() => panel.focus({ preventScroll: true }), 0);
      deps.assert_dominance();
      return panel;
    }

    function attach_close(panel, btn) {
      let modal = panel.closest(".nte-analyze-trade-modal");
      let close_btn = panel.querySelector(".nte-analyze-trade-close");
      if (close_btn) close_btn.onclick = () => close(btn);
      panel.querySelectorAll(".nte-analyze-trade-brand-mark img").forEach((img) => {
        img.addEventListener("error", () => img.parentElement?.remove(), { once: true });
      });
      if (modal) {
        modal.onmousedown = (event) => {
          if (event.target === modal) close(btn);
        };
      }
    }

    function text_value(value) {
      return String(value ?? "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
    }

    function verdict_texts(result, verdict) {
      return [
        verdict?.tone,
        verdict?.status,
        verdict?.label,
        verdict?.action,
        verdict?.decision,
        verdict?.recommended_action,
        verdict?.recommendation,
        verdict?.message,
        verdict?.summary,
        verdict?.advice,
        result?.tone,
        result?.status,
        result?.label,
        result?.action,
        result?.decision,
        result?.recommended_action,
        result?.recommendation,
        result?.message,
        result?.summary,
        result?.advice,
      ]
        .map(text_value)
        .filter(Boolean);
    }

    function get_tone(result, verdict) {
      let texts = verdict_texts(result, verdict);
      let combined = texts.join(" ").toLowerCase();
      // Explicit booleans win over anything in the free text.
      if (verdict?.ok === true || verdict?.take === true || verdict?.accept === true) return "is-good";
      if (verdict?.ok === false || verdict?.take === false || verdict?.accept === false) return "is-bad";
      // "even"/"fair"/"risk" in a long message is not a verdict; only trust tone/status/label fields.
      let status_text = [verdict?.tone, verdict?.status, verdict?.label, result?.tone, result?.status, result?.label]
        .map(text_value)
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (/\b(risky|risk|caution|careful|warning)\b/.test(status_text)) return "is-warn";
      if (/\b(equal|even|neutral|fair|balanced|break ?even|roughly even)\b/.test(status_text)) return "is-warn";
      if (/\b(do not take|don't take|avoid|decline|reject|bad|loss|lose|losing|negative|underpay|lowball|not worth)\b/.test(combined)) return "is-bad";
      if (/\b(take|accept|good|profit|win|winning|positive|worth|favorable|recommended|green)\b/.test(combined)) return "is-good";
      return "is-warn";
    }

    function get_verdict_message(result, verdict, tone) {
      let message = verdict_texts(result, verdict).find((text) => /\s/.test(text) && !/^(good|bad|warn|warning|neutral|equal|even|take|accept|decline|reject)$/i.test(text));
      if (message) {
        let cleaned = clean_display_text(message);
        if (/^risky accept$/i.test(cleaned)) return "Risky to accept";
        if (/^safe accept$/i.test(cleaned)) return "Looks safe to accept";
        if (/^strong accept$/i.test(cleaned)) return "Strong accept";
        return cleaned;
      }
      if (tone === "is-bad") return "Decline trade";
      if (tone === "is-good") return "Worth accepting";
      return "Roughly even";
    }

    function get_verdict_action(verdict, tone) {
      let action = clean_display_text(verdict?.recommended_action || verdict?.recommendation || verdict?.action || verdict?.advice || "");
      if (action) return action;
      if (tone === "is-bad") return "Decline or counter unless the items have a reason you value.";
      if (tone === "is-good") return "Accept looks reasonable based on the current data.";
      return "Close enough that item preference and demand should decide it.";
    }

    function render_verdict_message(title, action) {
      // The service can send one sentence as both the verdict and the action; show it once.
      let same = String(action || "").trim().toLowerCase() === String(title || "").trim().toLowerCase();
      return `
        <div class="nte-analyze-trade-verdict-copy">
          <div class="nte-analyze-trade-verdict-title">${esc(title)}</div>
          ${action && !same ? `<div class="nte-analyze-trade-verdict-action">${esc(action)}</div>` : ""}
        </div>
      `;
    }

    function get_verdict_icon(tone) {
      if (tone === "is-bad") {
        return '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l8 8M14 6l-8 8"/></svg>';
      }
      if (tone === "is-good") {
        return '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 10.5l3.2 3.2L15 7"/></svg>';
      }
      return '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M5 10h10"/></svg>';
    }

    // Shown above every result: the service's verdicts are unreliable.
    function render_caution() {
      return `
        <div class="nte-analyze-trade-caution" role="note">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
          <div>
            <strong>This analysis is often very wrong.</strong>
            <span>It comes from an outside AI service. Check the values yourself before you accept or decline.</span>
          </div>
        </div>
      `;
    }

    function render_credit() {
      let void_logo = get_runtime_url("assets/void-logo.png");
      return `
        <div class="nte-analyze-trade-foot">
          <div class="nte-analyze-trade-disclaimer">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.5"/><path d="M8 5v3.5"/><circle cx="8" cy="11" r=".6" fill="currentColor"/></svg>
            <span>Analysis is from a third-party service. Use as guidance, not a final answer.</span>
          </div>
          <div class="nte-analyze-trade-credit">
            <a href="https://discord.gg/zH22s6dm3D" target="_blank" rel="noopener noreferrer" title="Analyzed by Void">
              ${void_logo ? `<img src="${attr_esc(void_logo)}" alt="">` : ""}
              <span>Analyzed by Void</span>
            </a>
          </div>
        </div>
      `;
    }

    function render_reasons(reasons, tone) {
      if (!reasons.length) return "";
      return `
        <div class="nte-analyze-trade-reasons ${tone}">
          <div class="nte-analyze-trade-reasons-title">Key factors</div>
          <ul class="nte-analyze-trade-reason-list">
            ${reasons.map((r) => `<li class="nte-analyze-trade-reason">${reason_html(r)}</li>`).join("")}
          </ul>
        </div>
      `;
    }

    function render_loading(panel, btn) {
      panel.className = "nte-analyze-trade-window nte-analyze-trade-panel is-loading";
      panel.innerHTML = `
        ${render_topbar()}
        <div class="nte-analyze-trade-body">
          <div class="nte-analyze-trade-verdict is-warn">
            <div class="nte-analyze-trade-verdict-icon"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M10 3v3M10 14v3M3 10h3M14 10h3M5 5l2 2M13 13l2 2M5 15l2-2M13 7l2-2"/></svg></div>
            <div class="nte-analyze-trade-verdict-copy">
              <div class="nte-analyze-trade-verdict-title">Analyzing trade</div>
              <div class="nte-analyze-trade-verdict-action">Checking value, demand, risk, and item quality.</div>
            </div>
          </div>
          <div class="nte-analyze-trade-loader" aria-hidden="true">
            ${'<div class="nte-analyze-trade-side"><span class="nte-analyze-trade-skel is-head"></span><span class="nte-analyze-trade-skel"></span><span class="nte-analyze-trade-skel"></span></div>'.repeat(2)}
          </div>
          ${render_credit()}
        </div>
      `;
      attach_close(panel, btn);
    }

    function render_error(panel, btn, message) {
      panel.className = "nte-analyze-trade-window nte-analyze-trade-panel is-error";
      panel.innerHTML = `
        ${render_topbar()}
        <div class="nte-analyze-trade-body">
          <div class="nte-analyze-trade-verdict is-bad">
            <div class="nte-analyze-trade-verdict-icon">${get_verdict_icon("is-bad")}</div>
            <div class="nte-analyze-trade-verdict-copy">
              <div class="nte-analyze-trade-verdict-title">Analysis failed</div>
              <div class="nte-analyze-trade-verdict-action">${esc(message || "Could not analyze this trade right now.")}</div>
            </div>
          </div>
          ${render_credit()}
        </div>
      `;
      attach_close(panel, btn);
      set_btn_active(btn);
    }

    function render_item(item, local_item) {
      let item_id = item?.id || local_item?.assetId || "";
      let raw_name = String(item?.name || "").trim();
      let name = raw_name && !/^\d+$/.test(raw_name) ? raw_name : local_item?.name || (item_id ? `Item ${item_id}` : "Unknown item");
      let primary = item?.value !== null && item?.value !== undefined ? format_value(item.value) : "N/A";
      let meta = "";
      if (item?.rap !== null && item?.rap !== undefined) meta = `RAP ${format_value(item.rap)}`;
      // Rolimons scales: demand 0-4, plus projected / rare flags when the service sends them.
      let demand_names = ["Terrible", "Low", "Normal", "High", "Amazing"];
      let chips = [];
      if (Number.isInteger(item?.demand) && demand_names[item.demand])
        chips.push(`<span class="nte-analyze-trade-chip" data-level="${item.demand}">${demand_names[item.demand]} demand</span>`);
      if (item?.projected) chips.push('<span class="nte-analyze-trade-chip is-warn">Projected</span>');
      if (item?.rare) chips.push('<span class="nte-analyze-trade-chip is-note">Rare</span>');
      let thumb_url = local_item?.thumb || item?.thumb || item?.thumbnail || item?.image_url || "";
      let thumb_html = thumb_url
        ? `<img class="nte-analyze-trade-thumb" src="${attr_esc(thumb_url)}" alt="">`
        : `<div class="nte-analyze-trade-thumb nte-history-thumb--empty">?</div>`;
      return `
        <div class="nte-analyze-trade-item">
          ${thumb_html}
          <div class="nte-analyze-trade-item-copy">
            <div class="nte-analyze-trade-item-line">
              <div class="nte-analyze-trade-item-name">${esc(name)}</div>
              <div class="nte-analyze-trade-item-main">${esc(primary)}</div>
            </div>
            ${meta || chips.length ? `<div class="nte-analyze-trade-item-meta">${meta ? `<span>${esc(meta)}</span>` : ""}${chips.join("")}</div>` : ""}
          </div>
        </div>
      `;
    }

    function render_robux_item(amount) {
      let robux = Number(amount || 0);
      if (!(robux > 0)) return "";
      return `
        <div class="nte-analyze-trade-item">
          <div class="nte-analyze-trade-thumb nte-analyze-trade-robux-mark">R$</div>
          <div class="nte-analyze-trade-item-copy">
            <div class="nte-analyze-trade-item-line">
              <div class="nte-analyze-trade-item-name">Robux</div>
              <div class="nte-analyze-trade-item-main">${esc(format_number(robux))}</div>
            </div>
          </div>
        </div>
      `;
    }

    function render_side(title, side, local_items, class_name) {
      let items = Array.isArray(side?.items) ? side.items : [];
      let robux = Number(side?.robux || 0);
      let item_html = items.map((item, index) => render_item(item, local_items?.[index] || null)).join("") + render_robux_item(robux);
      let total_value = side?.total_value;
      let total_rap = side?.total_rap;
      let count = items.length + (robux > 0 ? 1 : 0);
      return `
        <section class="nte-analyze-trade-side ${class_name}">
          <div class="nte-analyze-trade-side-head">
            <div>
              <div class="nte-analyze-trade-side-kicker">${esc(title)}</div>
              <div class="nte-analyze-trade-side-title">${count} item${count === 1 ? "" : "s"}</div>
            </div>
            <div class="nte-analyze-trade-side-totals">
              <div class="nte-analyze-trade-side-total">${esc(format_value(total_value))}</div>
              ${total_rap !== null && total_rap !== undefined ? `<div class="nte-analyze-trade-side-rap">RAP ${esc(format_value(total_rap))}</div>` : ""}
            </div>
          </div>
          <div class="nte-analyze-trade-items">
            ${item_html || '<div class="nte-history-empty">No items.</div>'}
          </div>
        </section>
      `;
    }

    // You give / you get / difference (get - give), from the service's side totals. Null means unknown.
    function render_summary(trade) {
      let num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
      let give = num(trade?.give?.total_value);
      let get = num(trade?.receive?.total_value);
      if (!Number.isFinite(give) || !Number.isFinite(get)) return "";
      let diff = get - give;
      let pct = give > 0 ? (diff / give) * 100 : null;
      let tone = diff > 0 ? "is-up" : diff < 0 ? "is-down" : "";
      let sign = diff > 0 ? "+" : diff < 0 ? "-" : "";
      let pct_text = pct === null || !diff ? "" : Math.abs(pct) < 0.05 ? " (<0.1%)" : ` (${sign}${Math.abs(pct) >= 10 ? Math.round(Math.abs(pct)) : Math.abs(pct).toFixed(1)}%)`;
      let rap_diff = num(trade?.receive?.total_rap) - num(trade?.give?.total_rap);
      let rap_text = Number.isFinite(rap_diff) && rap_diff ? `RAP ${rap_diff > 0 ? "+" : "-"}${format_number(Math.abs(rap_diff))}` : "";
      return `
        <div class="nte-analyze-trade-summary">
          <div class="nte-analyze-trade-stat"><span class="nte-analyze-trade-stat-label">You give</span><span class="nte-analyze-trade-stat-value">${esc(format_number(give))}</span></div>
          <div class="nte-analyze-trade-stat"><span class="nte-analyze-trade-stat-label">You get</span><span class="nte-analyze-trade-stat-value">${esc(format_number(get))}</span></div>
          <div class="nte-analyze-trade-stat ${tone}"><span class="nte-analyze-trade-stat-label">Difference</span><span class="nte-analyze-trade-stat-value">${diff ? `${sign}${esc(format_number(Math.abs(diff)))}` : "Even"}<small>${esc(pct_text)}</small></span>${rap_text ? `<span class="nte-analyze-trade-stat-sub">${esc(rap_text)}</span>` : ""}</div>
        </div>
      `;
    }

    function render_result(panel, btn, response, local_items) {
      let result = response?.result || response?.data || {};
      let verdict = result?.verdict || {};
      let trade = result?.trade || {};
      let tone = get_tone(result, verdict);
      let message = get_verdict_message(result, verdict, tone);
      let action = get_verdict_action(verdict, tone);
      let icon = get_verdict_icon(tone);
      let reasons = get_reasons(result, verdict);
      panel.className = "nte-analyze-trade-window nte-analyze-trade-panel";
      panel.innerHTML = `
        ${render_topbar()}
        <div class="nte-analyze-trade-body">
          ${render_caution()}
          <div class="nte-analyze-trade-verdict ${tone}">
            <div class="nte-analyze-trade-verdict-icon">${icon}</div>
            ${render_verdict_message(message, action)}
          </div>
          ${render_summary(trade)}
          ${render_reasons(reasons, tone)}
          <div class="nte-analyze-trade-sides">
            ${render_side("You give", trade?.give || {}, local_items?.give || [], "is-give")}
            ${render_side("You get", trade?.receive || {}, local_items?.receive || [], "is-receive")}
          </div>
          ${render_credit()}
        </div>
      `;
      attach_close(panel, btn);
      set_btn_active(btn);
    }

    function get_asset_ids(items) {
      return (items || [])
        .map((item) => parseInt(item?.assetId ?? item?.asset_id ?? item?.id ?? 0, 10) || 0)
        .filter((id) => id > 0)
        .slice(0, 4);
    }

    async function get_payload(row) {
      let give_items = await deps.get_offer_items_enriched(row, "self").catch(() => deps.get_offer_items("self"));
      let receive_items = await deps.get_offer_items_enriched(row, "partner").catch(() => deps.get_offer_items("partner"));
      let give_robux = deps.get_robux_total(deps.get_offer_element("self"));
      let receive_robux = deps.get_robux_total(deps.get_offer_element("partner"));
      let raw_direction = String(deps.get_direction?.() || "").toLowerCase();
      let direction = ["inbound", "outbound"].includes(raw_direction)
        ? raw_direction
        : "";
      let payload = {
        give_item_ids: get_asset_ids(give_items),
        receive_item_ids: get_asset_ids(receive_items),
        give_robux,
        receive_robux,
      };
      if (direction) payload.direction = direction;
      return {
        payload,
        local_items: {
          give: give_items,
          receive: receive_items,
        },
      };
    }

    async function run(btn) {
      deps.inject_history_styles();
      inject_styles();
      let container_info = deps.get_container_from_button(btn);
      if (!container_info) return;

      let state_key = deps.get_state_key();
      let current_panel = document.querySelector(".nte-analyze-trade-panel");
      if (btn.__nte_analyze_trade_open && current_panel && btn.__nte_analyze_trade_key === state_key) {
        close(btn);
        return;
      }

      let panel = get_panel(btn);
      let current_token = ++request_token;
      btn.__nte_analyze_trade_key = state_key;

      set_btn_loading(btn);
      render_loading(panel, btn);

      try {
        let row = document.querySelector(".trade-row.selected");
        let trade_data = await get_payload(row);
        if (current_token !== request_token) return;
        let payload = trade_data.payload;
        // While composing, an empty side just means nothing was added yet.
        // The older Angular page keeps this window in the DOM, hidden, on the list view.
        let request_window = document.querySelector(".trade-request-window");
        let composing =
          !!request_window &&
          !request_window.classList.contains("ng-hide") &&
          request_window.getClientRects().length > 0;
        if (!payload.give_item_ids.length && payload.give_robux <= 0)
          throw new Error(composing ? "Add the items you're offering first." : "Could not read what you give from this trade.");
        if (!payload.receive_item_ids.length && payload.receive_robux <= 0)
          throw new Error(composing ? "Add the items you're asking for first." : "Could not read what you receive from this trade.");

        let data = await new Promise((resolve) => {
          let timer = setTimeout(() => resolve(null), ANALYZE_TIMEOUT_MS);
          deps.send_message({ type: "analyzeTrade", ...payload }, (response) => {
            clearTimeout(timer);
            resolve(response);
          });
        });
        if (current_token !== request_token) return;
        if (!data?.success) {
          render_error(panel, btn, data?.error || "Could not analyze this trade right now.");
          return;
        }
        render_result(panel, btn, data, trade_data.local_items);
      } catch (err) {
        if (current_token !== request_token) return;
        render_error(panel, btn, err?.message || "Could not analyze this trade right now.");
      }
    }

    return {
      close,
      create_button,
      inject_styles,
    };
  };
})();
