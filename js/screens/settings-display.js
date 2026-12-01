// 設定 > 表示（12/2〜）：表示の明るさと、勤務の色の決め方。どちらも「この端末だけ」の設定（データ・ほかの端末は変えない）
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;
  const el = U.el;

  function segment(label, items, current, onPick) {
    return el(
      'div',
      { class: 'segment segment--compact', role: 'group', 'aria-label': label },
      items.map(([key, text]) =>
        el(
          'button',
          {
            type: 'button',
            class: `segment__btn${current === key ? ' is-selected' : ''}`,
            'aria-pressed': String(current === key),
            onclick: () => {
              if (current === key) return;
              onPick(key);
              K.app.rerender();
            },
          },
          text
        )
      )
    );
  }

  function render(container) {
    const rules = U.TIME_COLOR_RULES.map((r) => el('li', { class: 'display-rule' }, el('span', { class: 'display-rule__chip', style: { '--pattern-color': r.color } }), r.label));
    container.append(
      el('p', { class: 'hint hint--left' }, 'ここの設定は、この端末（このブラウザ）だけに使われます。ほかの人の画面や、保存してあるデータは変わりません。'),
      el(
        'section',
        { class: 'card' },
        el('h2', { class: 'card__title' }, '明るさ'),
        segment('明るさ', [['auto', '自動'], ['light', 'ライト'], ['dark', 'ダーク']], K.theme ? K.theme.get() : 'auto', (k) => K.theme && K.theme.set(k)),
        el('p', { class: 'hint hint--left' }, '「自動」は、パソコン・スマホのライト／ダークの設定に合わせます。')
      ),
      el(
        'section',
        { class: 'card' },
        el('h2', { class: 'card__title' }, '勤務の色の決め方'),
        segment('勤務の色の決め方', [['pattern', '勤務パターンの色'], ['time', '出勤する時刻で自動']], U.patternColorMode(), (k) => U.setPatternColorMode(k)),
        el('p', { class: 'hint hint--left' }, '「出勤する時刻で自動」にすると、シフト表・スタッフ別・1日の詳細・出力の色が、勤務の時間から次のように決まります（勤務パターンの名前は関係ありません）。'),
        el('ul', { class: 'display-rules' }, rules)
      )
    );
  }

  K.settingsViews = K.settingsViews || {};
  K.settingsViews.display = { render };
})();
