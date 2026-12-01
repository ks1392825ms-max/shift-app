// どの画面からも使う、小さな便利関数をまとめたファイル
(function () {
  'use strict';
  const K = (window.ShiftApp = window.ShiftApp || {});

  const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

  // 役割の表示名
  const ROLE_LABELS = { stylist: 'スタイリスト', assistant: 'アシスタント' };
  const ROLE_SHORT = { stylist: 'St', assistant: 'As' };

  // 職種（表示はこの名前のまま）と、St／As のどちらで数えるか
  const POSITION_LABELS = {
    stylist: 'スタイリスト',
    junior_stylist: 'ジュニアスタイリスト',
    junior_assistant: 'ジュニアスタイリスト兼アシスタント',
    assistant: 'アシスタント',
  };
  const POSITION_ROLE = { stylist: 'stylist', junior_stylist: 'stylist', junior_assistant: 'assistant', assistant: 'assistant' };
  // 職種のない以前の記録は、役割（スタイリスト／アシスタント）を職種として表示する
  function positionLabel(member) {
    return POSITION_LABELS[member.position] || ROLE_LABELS[member.role] || '';
  }

  const EMPLOYMENT_LABELS = { full: '正社員', part: 'パート' };
  const PATTERN_DAY_LABELS = { weekday: '平日用', holiday: '土日祝用' };
  const PATTERN_SLOT_LABELS = { early: '早番', late: '遅番' };

  // その月の第何週の曜日か（1日〜7日は第1、8日〜14日は第2…）
  function nthWeekOf(dateStr) {
    return Math.ceil(Number(dateStr.slice(8, 10)) / 7);
  }

  // 重ならないID（UUID）を作る
  function uuid() {
    if (window.crypto && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function nowIso() {
    return new Date().toISOString();
  }

  // ---- 日付 ----

  // Date → "2026-10-01"
  function toDateStr(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function todayStr() {
    return toDateStr(new Date());
  }

  // "2026-10-01" が実在する日付か
  function isValidDate(text) {
    if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
    const [y, m, d] = text.split('-').map(Number);
    return toDateStr(new Date(y, m - 1, d)) === text;
  }

  // "2026-10-01" → "2026/10/1(木)"
  function formatDateLabel(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const w = WEEKDAYS[new Date(y, m - 1, d).getDay()];
    return `${y}/${m}/${d}(${w})`;
  }

  // ---- 時刻（"09:30" の形。30分刻み） ----

  // "09:30" → 570（0時からの分）
  function toMinutes(time) {
    const [h, m] = time.split(':').map(Number);
    return h * 60 + m;
  }

  // 570 → "09:30"
  function fromMinutes(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  // "09:00" → "9:00"（表示用）
  function formatTime(time) {
    const [h, m] = time.split(':');
    return `${Number(h)}:${m}`;
  }

  // "09:00" → "9"、"09:30" → "9:30"（勤務パターンの短い表示名用）
  function shortTime(time) {
    const [h, m] = time.split(':');
    return m === '00' ? String(Number(h)) : `${Number(h)}:${m}`;
  }

  // 480 → "8時間"、450 → "7.5時間"
  function formatHours(minutes) {
    return `${Number((minutes / 60).toFixed(2))}時間`;
  }

  // from〜to の時刻を step 分刻みで並べる（"00:00" 〜 "24:00"）
  function timeOptions(from = 0, to = 24 * 60, step = 30) {
    const list = [];
    for (let m = from; m <= to; m += step) list.push(fromMinutes(m));
    return list;
  }

  // "HH:MM" の形で、step 分刻み・0:00〜24:00 の範囲か
  function isValidTime(text, step = 30) {
    if (typeof text !== 'string' || !/^\d{2}:\d{2}$/.test(text)) return false;
    const minutes = toMinutes(text);
    return minutes >= 0 && minutes <= 24 * 60 && minutes % step === 0;
  }

  // ---- 画面の部品 ----

  // HTML要素を作る関数。文字は textContent として入れるので、名前に記号が入っても安全
  const PROPS = ['value', 'checked', 'disabled', 'hidden', 'selected'];
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value === null || value === undefined || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'style' && typeof value === 'object') {
          for (const [name, v] of Object.entries(value)) node.style.setProperty(name, v);
        } else if (key.startsWith('on') && typeof value === 'function') {
          node.addEventListener(key.slice(2), value);
        } else if (PROPS.includes(key)) node[key] = value;
        else node.setAttribute(key, value === true ? '' : value);
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : String(child));
    }
    return node;
  }

  // 時刻を選ぶ <select> を作る
  // 並び替えの「↑」「↓」ボタン（一番上の↑・一番下の↓は押せない）。onMove(-1 か +1)
  function moveButtons({ name, index, count, onMove }) {
    return el(
      'span',
      { class: 'move-btns' },
      el('button', { type: 'button', class: 'icon-btn move-btn', 'aria-label': `${name}を上へ`, disabled: index === 0, onclick: () => onMove(-1) }, '↑'),
      el('button', { type: 'button', class: 'icon-btn move-btn', 'aria-label': `${name}を下へ`, disabled: index === count - 1, onclick: () => onMove(1) }, '↓')
    );
  }

  function timeSelect({ id, value, from, to, step, onchange }) {
    return el(
      'select',
      { id, class: 'field__input field__input--time', onchange },
      timeOptions(from, to, step).map((t) => el('option', { value: t, selected: t === value }, formatTime(t)))
    );
  }

  // ---- 勤務の色の決め方（12/2〜・この端末だけ）：勤務パターンの色／出勤する時刻で自動 ----
  // 自動のとき：6時間未満＝緑、それ以外は出勤する時刻で 〜8時台＝オレンジ・9時台＝水色・10時以降＝紫（色は勤務パターンの色の候補と同じ）
  const COLOR_MODE_KEY = 'shift-color-mode';
  const TIME_COLOR_RULES = [
    { label: '6時間未満の短い勤務', color: '#22c55e' },
    { label: '8時台までに出勤', color: '#f97316' },
    { label: '9時台に出勤', color: '#0ea5e9' },
    { label: '10時以降に出勤', color: '#8b5cf6' },
  ];
  let colorMode = null;

  function patternColorMode() {
    if (colorMode) return colorMode;
    try {
      colorMode = localStorage.getItem(COLOR_MODE_KEY) === 'time' ? 'time' : 'pattern';
    } catch (e) {
      colorMode = 'pattern';
    }
    return colorMode;
  }

  function setPatternColorMode(mode) {
    colorMode = mode === 'time' ? 'time' : 'pattern';
    try {
      localStorage.setItem(COLOR_MODE_KEY, colorMode);
    } catch (e) {
      /* 覚えられなくても、今の表示は切り替える */
    }
  }

  // 画面に出す勤務の色（p は勤務パターン。その日だけの時間 custom も start・end を持つ）
  function patternColor(p) {
    if (!p) return null;
    if (patternColorMode() !== 'time' || !isValidTime(p.start, 1) || !isValidTime(p.end, 1)) return p.color;
    const start = toMinutes(p.start);
    let end = toMinutes(p.end);
    if (end <= start) end += 24 * 60;
    if (end - start < 6 * 60) return TIME_COLOR_RULES[0].color;
    if (start < 9 * 60) return TIME_COLOR_RULES[1].color;
    if (start < 10 * 60) return TIME_COLOR_RULES[2].color;
    return TIME_COLOR_RULES[3].color;
  }

  K.utils = {
    TIME_COLOR_RULES,
    patternColorMode,
    setPatternColorMode,
    patternColor,
    WEEKDAYS,
    ROLE_LABELS,
    ROLE_SHORT,
    POSITION_LABELS,
    POSITION_ROLE,
    positionLabel,
    EMPLOYMENT_LABELS,
    PATTERN_DAY_LABELS,
    PATTERN_SLOT_LABELS,
    nthWeekOf,
    uuid,
    nowIso,
    toDateStr,
    todayStr,
    isValidDate,
    formatDateLabel,
    toMinutes,
    fromMinutes,
    formatTime,
    shortTime,
    formatHours,
    timeOptions,
    isValidTime,
    el,
    timeSelect,
    moveButtons,
  };
})();
