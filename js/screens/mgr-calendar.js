// 幹部の画面の「月のカレンダー」と「上のカード」（12/1〜 v59。確定シフト・有給のタブで共通。勤怠は次の版）
// ・マスには名前ではなく「種類と人数」（例：申請中 1・承認 1）。名前と操作は、日を押したときに下に出す
// ・色の意味はタブをまたいで同じ：黄＝あなたの判断が必要、青・緑＝決まったもの、灰＝非承認・定休
// ・上のカード：店舗名（担当が2店舗以上なら切り替え）・判断の期限と残り日数・3つの数字（押すと、その種類がある日だけ濃く）
// 見た目は css/style.css の「幹部の画面：月のカレンダー」。データの読み書きはしない（manager.js から渡されたものを出すだけ）
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;
  const el = U.el;

  // 上のカード
  //   stores：[{ id, name }]（2つ以上なら切り替えの一覧）・storeId・onStore(id)・storeSub（店舗名の下の字。ふだんは「担当店舗」）
  //   due：{ label: '有給の判断の期限', date: '11月30日（月）まで', left: 2 } か null
  //   counters：[{ key: 'pend', label: '申請中', value: 3 }]・filter（選んでいる key）・onFilter(key)
  //   extra：カードのいちばん下に足すもの（未提出の人など）
  function topCard({ stores, storeId, onStore, due, counters, filter, onFilter, extra, storeSub = '担当店舗' }) {
    const store = stores.find((s) => s.id === storeId) || stores[0] || {};
    const head =
      stores.length > 1
        ? el(
            'div',
            { class: 'mgr-top__store' },
            el(
              'select',
              { class: 'mgr-top__select', 'aria-label': '店舗を選ぶ', onchange: (ev) => onStore(ev.currentTarget.value) },
              stores.map((s) => el('option', { value: s.id, selected: s.id === store.id }, s.name))
            ),
            el('span', { class: 'mgr-top__sub' }, `${storeSub}（${stores.length}店舗）`)
          )
        : el('div', { class: 'mgr-top__store' }, el('span', { class: 'mgr-top__name' }, store.name || ''), el('span', { class: 'mgr-top__sub' }, storeSub));
    const dueRow = due
      ? el(
          'div',
          { class: `mgr-top__due${due.left <= 1 ? ' is-urgent' : due.left > 7 ? ' is-calm' : ''}` },
          el('div', { class: 'mgr-top__due-text' }, el('span', { class: 'mgr-top__due-label' }, due.label), el('strong', null, ...dueParts(due.date))),
          el('div', { class: 'mgr-top__left' }, el('span', null, '期限まで'), el('b', null, due.left === 0 ? '本日' : `あと${due.left}日`))
        )
      : null;
    const nums = el(
      'div',
      { class: 'mgr-top__nums', role: 'group', 'aria-label': '今月の数（押すと、その日に印）' },
      counters.map((c) =>
        el(
          'button',
          {
            type: 'button',
            class: `mgr-top__num mgr-top__num--${c.key}${filter === c.key ? ' is-on' : ''}`,
            'aria-pressed': String(filter === c.key),
            'data-key': c.key,
            onclick: () => onFilter(filter === c.key ? null : c.key),
          },
          el('span', null, c.label),
          el('strong', null, String(c.value))
        )
      )
    );
    return el('section', { class: 'mgr-top' }, head, dueRow, nums, extra || null);
  }

  // 「12月31日（木）20時まで」→「12月31日（木）」と「20時まで」（後ろは途中で切らない）
  function dueParts(text) {
    const i = text.indexOf('）');
    if (i < 0 || i === text.length - 1 || text.slice(i + 1) === 'まで') return [text];
    return [el('span', { class: 'mgr-top__due-day' }, text.slice(0, i + 1)), el('span', { class: 'mgr-top__due-time' }, text.slice(i + 1))];
  }

  // 月のカレンダー
  //   month：'2026-12'・closed(date)：定休・休業なら文字（'定休' など）・chipsOf(date)：[{ key, text }]
  //   selected：選んでいる日・onSelect(date)・filter：上の数字で選んだ key（その key の印がない日はうすく）
  function calendar({ month, closed, chipsOf, selected, onSelect, filter, legend }) {
    const dates = K.calc.monthDates(month);
    const first = K.calc.weekdayOf(dates[0]);
    const today = U.todayStr();
    const cells = [];
    for (let i = 0; i < first; i += 1) cells.push(el('span', { class: 'mgr-cal__cell is-empty', 'aria-hidden': 'true' }));
    for (const date of dates) {
      const w = K.calc.weekdayOf(date);
      const holiday = K.holidays.holidayName(date);
      const closedText = closed(date);
      const chips = closedText ? [] : chipsOf(date);
      const dim = filter && !chips.some((c) => c.key === filter);
      const label = `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日${holiday ? `（${holiday}）` : ''}：${closedText || (chips.length ? chips.map((c) => c.text).join('、') : '予定なし')}`;
      cells.push(
        el(
          'button',
          {
            type: 'button',
            class: ['mgr-cal__cell', closedText ? 'is-closed' : '', date === today ? 'is-today' : '', date === selected ? 'is-selected' : '', dim ? 'is-dim' : ''].filter(Boolean).join(' '),
            'data-date': date,
            'aria-label': label,
            'aria-pressed': String(date === selected),
            onclick: () => onSelect(date === selected ? null : date),
          },
          el('span', { class: `mgr-cal__day${w === 0 || holiday ? ' is-sun' : w === 6 ? ' is-sat' : ''}` }, String(Number(date.slice(8, 10)))),
          closedText ? el('span', { class: 'mgr-cal__note' }, closedText) : null,
          chips.map((c) => el('span', { class: `mgr-chip2 mgr-chip2--${c.key}` }, c.text))
        )
      );
    }
    return el(
      'div',
      { class: 'mgr-cal' },
      el('div', { class: 'mgr-cal__wk', 'aria-hidden': 'true' }, U.WEEKDAYS.map((d, i) => el('span', { class: i === 0 ? 'is-sun' : i === 6 ? 'is-sat' : '' }, d))),
      el('div', { class: 'mgr-cal__grid' }, cells),
      legend && legend.length ? el('div', { class: 'mgr-cal__legend' }, legend.map(([key, text]) => el('span', null, el('span', { class: `mgr-chip2 mgr-chip2--${key}`, 'aria-hidden': 'true' }, '　'), text))) : null
    );
  }

  // 「12月18日（金）」
  function dayTitle(date) {
    const holiday = K.holidays.holidayName(date);
    return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日（${holiday ? '祝' : U.WEEKDAYS[K.calc.weekdayOf(date)]}）${holiday ? ` ${holiday}` : ''}`;
  }

  // 「11月30日（月）まで」
  function untilLabel(date) {
    return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日（${U.WEEKDAYS[K.calc.weekdayOf(date)]}）まで`;
  }

  K.mgrCalendar = { topCard, calendar, dayTitle, untilLabel };
})();
