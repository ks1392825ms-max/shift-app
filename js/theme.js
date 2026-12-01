// 表示の明るさ（12/2〜）：自動（端末の設定に合わせる）／ライト固定／ダーク固定。この端末だけ覚える（localStorage）
// css/style.css の暗い表示は、すべて @media (prefers-color-scheme: dark) の中にある。
// ライト固定ならその @media を「not all」（使わない）に、ダーク固定なら「all」（いつも使う）に書き換える。CSS の中身は変えない
// css/style.css の <link> のすぐ後で読む（defer なし）。CSS を読み終わってから動くので、最初の表示から切り替わる
// データには何も触れない
(function () {
  'use strict';
  const K = (window.ShiftApp = window.ShiftApp || {});
  const KEY = 'shift-theme';
  const MODES = ['auto', 'light', 'dark'];
  const DARK = 'prefers-color-scheme: dark';
  const originals = new Map(); // CSSMediaRule → 元の条件

  function load() {
    try {
      const v = localStorage.getItem(KEY);
      return MODES.includes(v) ? v : 'auto';
    } catch (e) {
      return 'auto';
    }
  }

  function darkRules() {
    const list = [];
    for (const sheet of document.styleSheets) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch (e) {
        continue; // ほかのサイトの CSS は読めない（このアプリでは使っていない）
      }
      for (const r of rules) {
        if (r instanceof CSSMediaRule) {
          const text = originals.has(r) ? originals.get(r) : r.media.mediaText;
          if (text.includes(DARK)) list.push(r);
        }
      }
    }
    return list;
  }

  function apply(mode) {
    for (const r of darkRules()) {
      if (!originals.has(r)) originals.set(r, r.media.mediaText);
      const text = mode === 'light' ? 'not all' : mode === 'dark' ? 'all' : originals.get(r);
      if (r.media.mediaText !== text) r.media.mediaText = text;
    }
    // 画面の上の帯（iPhone のステータスバーなど）の色
    const metas = document.querySelectorAll('meta[name="theme-color"]');
    metas.forEach((m) => {
      if (!m.dataset.media) m.dataset.media = m.getAttribute('media') || '';
      const isDarkMeta = m.dataset.media.includes('dark');
      if (mode === 'auto') m.setAttribute('media', m.dataset.media);
      else m.setAttribute('media', (mode === 'dark') === isDarkMeta ? 'all' : 'not all');
    });
    document.documentElement.dataset.themeMode = mode;
  }

  let mode = load();
  apply(mode);

  K.theme = {
    MODES,
    get: () => mode,
    set(next) {
      if (!MODES.includes(next)) return;
      mode = next;
      try {
        localStorage.setItem(KEY, next);
      } catch (e) {
        /* 覚えられなくても、今の表示は切り替える */
      }
      apply(next);
    },
  };
})();
