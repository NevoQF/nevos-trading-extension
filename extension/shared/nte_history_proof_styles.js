(function () {
  window.__nte_history_proof_styles = function () {
    return `
      .nte-history-proof-card{padding:12px;border-radius:12px;background:rgba(148,163,184,.06);border:1px solid rgba(148,163,184,.12)}
      .light-theme .nte-history-proof-card{background:rgba(15,23,42,.03);border-color:rgba(15,23,42,.08)}
      .nte-history-proof-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px}
      .nte-history-proof-card-title{font-size:12px;font-weight:800}
      .nte-history-proof-card-meta{font-size:11px;opacity:.62;font-variant-numeric:tabular-nums}
      .nte-history-proof-card-text{font-size:12.5px;line-height:1.55;overflow-wrap:anywhere;opacity:.92}
      .nte-history-proof-actions{margin-top:10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .nte-history-proof-images-btn{display:inline-flex;align-items:center;justify-content:center;min-height:28px;padding:0 10px;border-radius:8px;border:0;background:rgba(148,163,184,.12);color:inherit;font:inherit;font-size:11px;font-weight:700;line-height:1;cursor:pointer;white-space:nowrap;transition:background-color .15s ease}
      .nte-history-proof-images-btn:hover{background:rgba(148,163,184,.2)}
      .nte-history-proof-images-btn.is-open{background:rgba(96,165,250,.16);color:#bfdbfe}
      .light-theme .nte-history-proof-images-btn.is-open{background:rgba(37,99,235,.1);color:#1d4ed8}
      .nte-history-proof-images-btn[disabled]{opacity:.7;cursor:wait}
      .nte-history-proof-image-note{font-size:11px;opacity:.62}
      .nte-history-proof-image-shell{margin-top:10px}
      .nte-history-proof-image-shell[hidden]{display:none!important}
      .nte-history-proof-empty-copy{margin-top:8px;font-size:12px;opacity:.65}
      .nte-history-proof-attachments{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px}
      .nte-history-proof-thumb-link{display:block;border-radius:10px;cursor:zoom-in;text-decoration:none;transition:transform .15s ease,box-shadow .15s ease}
      .nte-history-proof-thumb-link:hover{transform:translateY(-1px);box-shadow:0 6px 16px rgba(2,6,23,.35)}
      .nte-history-proof-thumb{display:block;width:100%;aspect-ratio:1;height:auto;border-radius:10px;object-fit:cover;background:rgba(148,163,184,.14);border:1px solid rgba(148,163,184,.14);box-sizing:border-box}
      .nte-history-proof-attachments:has(>.nte-history-proof-thumb-link:only-child){grid-template-columns:minmax(0,300px)}
      .nte-history-proof-thumb-link:only-child .nte-history-proof-thumb{aspect-ratio:16/10;object-fit:contain;background:rgba(2,6,23,.55)}
      .light-theme .nte-history-proof-thumb-link:only-child .nte-history-proof-thumb{background:#0f172a}
      .nte-history-proof-thumb.nte-history-skel{height:auto;border:0;border-radius:10px;background:linear-gradient(90deg,rgba(148,163,184,.12),rgba(148,163,184,.26),rgba(148,163,184,.12));background-size:220% 100%;animation:nteProofPulse 1.15s linear infinite}
      @keyframes nteProofPulse{to{background-position:-220% 0}}
      .nte-history-proof-image-fail{display:flex;align-items:center;justify-content:center;aspect-ratio:1;padding:8px;border-radius:10px;background:rgba(248,113,113,.08);border:1px dashed rgba(248,113,113,.3);font-size:10.5px;font-weight:700;line-height:1.35;text-align:center;box-sizing:border-box}
      .nte-history-proof-lightbox{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}
      .nte-history-proof-lightbox[hidden]{display:none!important}
      .nte-history-proof-lightbox-backdrop{position:absolute;inset:0;border:0;padding:0;margin:0;background:rgba(2,6,23,.82);cursor:zoom-out}
      .nte-history-proof-lightbox-panel{position:relative;z-index:1;max-width:min(96vw,1200px);max-height:92vh;display:flex;align-items:center;justify-content:center}
      .nte-history-proof-lightbox-img{display:block;max-width:min(96vw,1200px);max-height:92vh;width:auto;height:auto;object-fit:contain;border-radius:12px;box-shadow:0 18px 48px rgba(0,0,0,.5);background:rgba(15,23,42,.35)}
      .nte-history-proof-lightbox-close{position:absolute;top:-14px;right:-14px;display:flex;align-items:center;justify-content:center;width:32px;height:32px;border:0;border-radius:999px;background:#131722;color:#e6ebf5;font:700 20px/1 system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.4)}
      .nte-history-proof-lightbox-close:hover{background:#2a3142}
      .light-theme .nte-history-proof-lightbox-close{background:#fff;color:#16202e}
    `;
  };
})();
