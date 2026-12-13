// AI会議日程調整（12/12〜）：幹部4人などが全員そろう会議の日時の候補を出す（計算だけ。画面は screens/settings-meeting.js）
//   予約の「ふさがっている時間」（Claude が予約表から作った、お客様の情報を含まない形）を取り込み、
//   シフト（勤務時間・休憩・社用の予定）と、会議にしてよい時間帯の中で、全員が空いている時間を探す
//   取り込みの形（1行に1件）：「名前 日付 開始-終了」 例）長野ゆ 1/6 10:00-11:30　（日付は 2027-01-06 も可。区切りは空白・タブ・カンマ）
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;

  const MAX_ITEMS = 3000; // 取り込める件数（1か月・数人分には十分）
  const MAX_CANDIDATES = 5;
  const STEP = 30; // 開始時刻のきざみ（分）。社用予定が30分きざみのため

  const toMin = (t) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  // 全角の数字・記号を半角に（スクショから写した文字にも強くする）
  const half = (s) =>
    String(s || '')
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/[：]/g, ':')
      .replace(/[／]/g, '/')
      .replace(/[－−〜～~]/g, '-')
      .replace(/[，、]/g, ',')
      .replace(/　/g, ' ');

  // 日付の文字 → 「2027-01-06」（対象の月の年を使う。対象の月でなければ null）
  function dateOf(text, month) {
    const t = text.trim();
    let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t) || /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(t);
    let y, mo, d;
    if (m) [, y, mo, d] = m.map(Number);
    else if ((m = /^(\d{1,2})\/(\d{1,2})$/.exec(t))) {
      [, mo, d] = m.map(Number);
      y = Number(month.slice(0, 4));
    } else return null;
    const s = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return U.isValidDate(s) && s.slice(0, 7) === month ? s : null;
  }

  // 取り込み：text → { items: [{ staffId, date, start, end }], errors: [{ line, text, why }] }
  //   staff：[{ id, name }]（対象の人。名前は前方一致でも合わせる：「長野ゆ」→「長野ゆうき」）
  function parseBusy(text, { month, staff }) {
    const items = [];
    const errors = [];
    const names = (staff || []).map((s) => ({ id: s.id, name: String(s.name || '').replace(/\s/g, '') }));
    const findStaff = (n) => {
      const key = n.replace(/\s/g, '');
      const exact = names.filter((s) => s.name === key);
      if (exact.length === 1) return exact[0].id;
      const pre = names.filter((s) => s.name.startsWith(key) || key.startsWith(s.name));
      return pre.length === 1 ? pre[0].id : null;
    };
    const lines = half(text).split(/\r?\n/);
    lines.forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      const m = /^(.+?)[\s,\t]+(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\/\d{1,2})[\s,\t]+(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/.exec(line);
      if (!m) return void errors.push({ line: i + 1, text: line, why: '形が違います（例：長野ゆ 1/6 10:00-11:30）' });
      const staffId = findStaff(m[1]);
      if (!staffId) return void errors.push({ line: i + 1, text: line, why: '名前が対象の人にいません（お客様の情報などは取り込みません）' });
      const date = dateOf(m[2], month);
      if (!date) return void errors.push({ line: i + 1, text: line, why: '対象の月の日付ではありません' });
      const s = toMin(m[3]);
      const e = toMin(m[4]);
      if (s == null || e == null || s >= e || e > 24 * 60) return void errors.push({ line: i + 1, text: line, why: '時刻が正しくありません' });
      items.push({ staffId, date, start: hhmm(s), end: hhmm(e) });
    });
    if (items.length > MAX_ITEMS) {
      errors.push({ line: 0, text: '', why: `件数が多すぎます（${MAX_ITEMS}件まで）` });
      items.length = MAX_ITEMS;
    }
    // 同じものは1件に
    const seen = new Set();
    const uniq = items.filter((x) => {
      const k = `${x.staffId}|${x.date}|${x.start}|${x.end}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return { items: uniq.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start)), errors };
  }

  // 区間の引き算：free（[[s,e]]）から busy（[[s,e]]）を引く
  function subtract(free, busy) {
    let out = free.slice();
    for (const [bs, be] of busy) {
      const next = [];
      for (const [s, e] of out) {
        if (be <= s || bs >= e) next.push([s, e]);
        else {
          if (bs > s) next.push([s, bs]);
          if (be < e) next.push([be, e]);
        }
      }
      out = next;
    }
    return out.filter(([s, e]) => e > s);
  }
  function intersect(a, b) {
    const out = [];
    for (const [s1, e1] of a) for (const [s2, e2] of b) {
      const s = Math.max(s1, s2);
      const e = Math.min(e1, e2);
      if (e > s) out.push([s, e]);
    }
    return out.sort((x, y) => x[0] - y[0]);
  }

  // 1人の1日の空き：{ works, free: [[s,e]] }。dayOf(staffId, date) → { start, end, breaks: [[s,e]], business: [[s,e]] } か null（勤務でない）
  function freeOf(staffId, date, { dayOf, busy, window }) {
    const d = dayOf(staffId, date);
    if (!d) return { works: false, free: [] };
    let free = intersect([[d.start, d.end]], [window]);
    free = subtract(free, d.breaks || []);
    free = subtract(free, d.business || []);
    free = subtract(free, busy.filter((b) => b.staffId === staffId && b.date === date).map((b) => [toMin(b.start), toMin(b.end)]));
    return { works: true, free };
  }

  // 候補：最大5件。全員そろう日を先に（1日に1件）。足りなければ、1人だけ欠ける時間も「全員ではない」として出す
  //   優先順位：全員そろう → 空きの長さ（前後の余裕）が長い → 日付が早い
  //   opts：{ month, staffIds, durationMin, window: { start, end }（"10:00"）, busy, dayOf, isClosed(date) }
  function candidates({ month, staffIds, durationMin, window, busy, dayOf, isClosed }) {
    if (!durationMin || !staffIds || !staffIds.length) return [];
    const win = [toMin(window && window.start), toMin(window && window.end)];
    if (win[0] == null || win[1] == null || win[0] >= win[1]) return [];
    const list = [];
    for (const date of K.calc.monthDates(month)) {
      if (isClosed && isClosed(date)) continue;
      const each = staffIds.map((id) => ({ id, ...freeOf(id, date, { dayOf, busy: busy || [], window: win }) }));
      const tryGroup = (group) => {
        if (!group.length || group.some((x) => !x.works)) return null;
        let free = group[0].free;
        for (const x of group.slice(1)) free = intersect(free, x.free);
        let best = null;
        for (const [s, e] of free) {
          const start = Math.ceil(s / STEP) * STEP;
          if (start + durationMin > e) continue;
          const room = e - s;
          if (!best || room > best.room) best = { start, end: start + durationMin, room };
        }
        return best;
      };
      const all = tryGroup(each);
      if (all) {
        list.push({ date, start: hhmm(all.start), end: hhmm(all.end), room: all.room, count: staffIds.length, all: true, missing: [] });
        continue;
      }
      // 1人だけ欠ける組み合わせ（4人のうち3人など）。いちばん空きが長いもの
      if (staffIds.length >= 3) {
        let pick = null;
        for (const x of each) {
          const r = tryGroup(each.filter((y) => y !== x));
          if (r && (!pick || r.room > pick.r.room)) pick = { r, missing: x.id };
        }
        if (pick) list.push({ date, start: hhmm(pick.r.start), end: hhmm(pick.r.end), room: pick.r.room, count: staffIds.length - 1, all: false, missing: [pick.missing] });
      }
    }
    list.sort((a, b) => Number(b.all) - Number(a.all) || b.room - a.room || a.date.localeCompare(b.date));
    return list.slice(0, MAX_CANDIDATES).map((c, i) => ({ ...c, rank: i + 1 }));
  }

  // 12/12〜 希望の時間帯（例 14:00〜15:00）で探す：その時間に全員が空いている日（全員の日を先に、日付順）。1人だけ欠ける日も出す
  function daysForSlot({ month, staffIds, start, end, busy, dayOf, isClosed }) {
    const s = toMin(start);
    const e = toMin(end);
    if (s == null || e == null || s >= e || !staffIds || !staffIds.length) return [];
    const out = [];
    for (const date of K.calc.monthDates(month)) {
      if (isClosed && isClosed(date)) continue;
      const missing = staffIds.filter((id) => {
        const f = freeOf(id, date, { dayOf, busy: busy || [], window: [s, e] });
        return !f.works || !f.free.some(([a, b]) => a <= s && b >= e);
      });
      if (missing.length === 0 || (staffIds.length >= 3 && missing.length === 1)) out.push({ date, start: hhmm(s), end: hhmm(e), count: staffIds.length - missing.length, all: missing.length === 0, missing });
    }
    return out.sort((x, y) => Number(y.all) - Number(x.all) || x.date.localeCompare(y.date));
  }

  // アプリのシフトから dayOf を作る（勤務・社用の日。休憩と社用の予定はふさがっている時間）
  function dayOfFromShifts() {
    return (staffId, date) => {
      const member = K.storage.getStaffMember ? K.storage.getStaffMember(staffId) : null;
      const shift = K.storage.getShift(staffId, date);
      if (!member || !shift || shift.kind !== 'work') return null;
      const d = K.calc.staffDay(member, shift, date);
      if (!d) return null;
      return { start: d.start, end: d.end, breaks: d.breaks.map((b) => [b.start, b.end]), business: d.business.filter((b) => !b.skipped).map((b) => [b.start, b.end]) };
    };
  }

  K.meeting = { parseBusy, candidates, daysForSlot, dayOfFromShifts, subtract, intersect, MAX_CANDIDATES };
})();
