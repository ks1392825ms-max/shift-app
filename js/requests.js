// 希望休・有給希望（共有モードだけで使う）
// データは Firestore に置く（この端末には保存しない）。記録の形は js/records.js：
//   settings/requests              { defaultLimit（希望休の初期の上限）, openDay（受付の開始日 1〜28・初期値25）, closeDay（受付の終了日 開始日〜28、31＝月末・初期値31）,
//                                    remindOn・remindDays（11/30〜 締め切りの自動のお知らせ：オン／オフと、何日前に送るか [3, 1] など） }  オーナーだけが変える
//   requestQuotas/{スタッフID_月}   { staffId, storeId, month, limit, note }  スタッフ別・月別の上限（夏休みなど）
//   wishRequests/{スタッフID_日付}  希望休（1日ごと）：status＝pending（申請中）/ approved（承認）/ rejected（却下・理由つき）
//   wishCounts/{スタッフID_月}      希望休の日数（月の上限を Firestore のルールで確かめるため）
//   paidRequests/{スタッフID_日付_回数} 有給希望：status と判断の項目。同じ日は3回まで（2回目・3回目は前の回が却下のときだけ）
//   changeRequests/{種類_記録_回数}  変更申請（承認済みの希望休・有給の取り消し・日付の変更）。承認されたら、オーナーがシフト表に反映する
//   decisionLogs/…                  判断の履歴（誰が・いつ・どう変えたか）。追加するだけ
// 受付は日本時間の毎月「開始日〜終了日」に、翌月分（オーナーが選ぶ。初めは25日〜月末）。Firestore のルールでも同じ期間・上限で止めている。
// 希望休も有給も、承認されたものだけが AIシフト作成で休み（有給）になる。承認済みの申請は、スタッフは消せない（変更申請）。
// 読み書きは backend（K.cloud。テストでは偽物）を通す。
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;

  const DEFAULTS = { defaultLimit: 2, openDay: 25, closeDay: 31 }; // closeDay 31＝月末
  const MONTH_END = 31;
  let periodSettings = null; // 受付期間の設定（settings/requests）。読み込むまでは初期値（25日〜月末）
  const MAX_LIMIT = 31;
  const STATUS_LABELS = { pending: '申請中', approved: '承認済み', rejected: '却下', cancelled: '取り消し済み' };
  const CHANGE_TYPE_LABELS = { cancel: '取り消し', move: '日付の変更' };
  const MAX_PAID_ATTEMPTS = 3; // 同じ日の有給希望は3回まで（却下のあとに出し直す分を含む）

  let backend = null;
  let clock = () => new Date(); // テストでは日付を固定する

  // 管理者が受け取っている申請データ（シフト表の「希」の印などに使う）
  const admin = { settings: null, wishRequests: [], wishCounts: [], paidRequests: [], changeRequests: [], quotas: [], logs: [], businessDays: [] };

  function attach(b) {
    backend = b;
  }

  function setClock(fn) {
    clock = fn || (() => new Date());
  }

  const pad = (n) => String(n).padStart(2, '0');

  // 日本時間の今日（"2026-10-07"）
  function todayJst() {
    const t = new Date(clock().getTime() + 9 * 60 * 60 * 1000);
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }

  function nextMonthOf(month) {
    const [y, m] = month.split('-').map(Number);
    return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
  }

  function monthLabel(month) {
    const [y, m] = month.split('-').map(Number);
    return `${y}年${m}月`;
  }

  // 受付期間の設定（開始日・終了日）。ない項目は初期値。どちらかがおかしな値なら、両方とも初期値（25日〜月末）にする
  // （Firestore のルールの requestPeriod と同じ決まり）
  function periodOf(settings) {
    const s = settings || {};
    const o = s.openDay === undefined ? DEFAULTS.openDay : s.openDay;
    const c = s.closeDay === undefined ? DEFAULTS.closeDay : s.closeDay;
    const ok = Number.isInteger(o) && Number.isInteger(c) && o >= 1 && o <= 28 && c >= o && c <= MONTH_END;
    // 11/24〜 受け付ける月：1＝翌月分（初め）／2＝翌々月分（例：11月25日〜月末に、1月分を受け付ける）
    const monthsAhead = s.monthsAhead === 2 ? 2 : 1;
    return ok ? { openDay: o, closeDay: c, monthsAhead } : { openDay: DEFAULTS.openDay, closeDay: DEFAULTS.closeDay, monthsAhead };
  }

  // 画面で使う受付期間の設定を覚える（設定を読み込んだとき。スタッフ・幹部・オーナー）
  function usePeriodSettings(settings) {
    periodSettings = settings || null;
  }

  function daysIn(month) {
    const [y, m] = month.split('-').map(Number);
    return new Date(y, m, 0).getDate();
  }

  // 「翌月分」「翌々月分」
  function aheadLabel(p = periodOf(periodSettings)) {
    return p.monthsAhead === 2 ? '翌々月分' : '翌月分';
  }

  // 「25日〜月末」「15日〜25日」
  function periodLabel(p = periodOf(periodSettings)) {
    return `${p.openDay}日〜${p.closeDay >= 29 ? '月末' : `${p.closeDay}日`}`;
  }

  // 受付期間：{ open, month（申請する月）, opensOn（次に受付が始まる日）, opensFor（その日に受け付け始める月）,
  //            closesOn（今の受付が終わる日）, after（今月の受付が終わったあと）, openDay, closeDay, today }
  // month は、受付が終わったあとも同じ月のまま（その月の申請の状況を見るため）
  // 11/24〜 受け付ける月は、設定の monthsAhead（1＝翌月・2＝翌々月）。ルールの windowOpenAt と同じ決まり
  function requestWindow() {
    const today = todayJst();
    const ym = today.slice(0, 7);
    const { openDay, closeDay, monthsAhead } = periodOf(periodSettings);
    const month = monthsAhead === 2 ? nextMonthOf(nextMonthOf(ym)) : nextMonthOf(ym);
    const day = Number(today.slice(8, 10));
    const open = day >= openDay && day <= closeDay;
    const after = day > closeDay;
    const opensOn = open ? null : after ? `${nextMonthOf(ym)}-${pad(openDay)}` : `${ym}-${pad(openDay)}`;
    const opensFor = after ? nextMonthOf(month) : month;
    const closesOn = `${ym}-${pad(Math.min(closeDay, daysIn(ym)))}`;
    return { open, month, opensOn, opensFor, closesOn, after, openDay, closeDay, monthsAhead, today };
  }

  // 「11月25日」の形
  function mdLabel(date) {
    return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
  }

  // 受付中の終わり：「11月末まで」「11月25日まで」
  function untilText(w = requestWindow()) {
    return w.closeDay >= 29 ? `${Number(w.today.slice(5, 7))}月末まで` : `${mdLabel(w.closesOn)}まで`;
  }

  // 受付期間外の説明：「2026年12月分は11月25日から受け付けます。」／終わったあとは「…の受付は11月25日で終わりました。2027年1月分は12月15日から受け付けます。」
  function closedText(w = requestWindow()) {
    if (w.open) return '';
    const next = `${monthLabel(w.opensFor)}分は${mdLabel(w.opensOn)}から受け付けます。`;
    return w.after ? `${monthLabel(w.month)}分の受付は${mdLabel(w.closesOn)}で終わりました。${next}` : next;
  }

  // 11/30〜 締め切りまでの日数（受付中だけ。最終日は0。受付期間の外は null）
  function daysLeft(w = requestWindow()) {
    if (!w.open) return null;
    const ms = (d) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
    return Math.max(0, Math.round((ms(w.closesOn) - ms(w.today)) / 86400000));
  }

  // 「あと3日」「あと1日（明日まで）」「本日まで」
  function leftLabel(left) {
    if (left === 0) return '本日まで';
    if (left === 1) return 'あと1日（明日まで）';
    return `あと${left}日`;
  }

  // 11/30〜 締め切りの自動のお知らせ（オーナーだけが変える）。初めはオフ・3日前と前日
  const REMIND_CHOICES = [3, 2, 1, 0]; // 3日前・2日前・前日・当日
  const REMIND_DEFAULT_DAYS = [3, 1];
  function remindOf(settings) {
    const s = settings || {};
    const days = Array.isArray(s.remindDays) ? [...new Set(s.remindDays.filter((d) => REMIND_CHOICES.includes(d)))].sort((a, b) => b - a) : REMIND_DEFAULT_DAYS.slice();
    return { on: s.remindOn === true, days };
  }

  // 設定を保存し直すときに、自動のお知らせの設定を消さない（settings/requests は丸ごと書き換えるため）
  function remindFields(settings) {
    const r = remindOf(settings);
    return { remindOn: r.on, remindDays: r.days };
  }

  function settingsOf(settings) {
    const s = settings || {};
    const defaultLimit = Number.isInteger(s.defaultLimit) && s.defaultLimit >= 0 && s.defaultLimit <= MAX_LIMIT ? s.defaultLimit : DEFAULTS.defaultLimit;
    return { defaultLimit, ...periodOf(s) };
  }

  // 希望休の上限（スタッフ別・月別の上限があればそれ、なければ全体の初期値）
  function limitFor(settings, quota) {
    if (quota && Number.isInteger(quota.limit)) return quota.limit;
    return settingsOf(settings).defaultLimit;
  }

  function limitMessage(limit) {
    return `通常の希望休は${limit}日までです。${limit + 1}日以上の休みが必要な場合は有給希望または管理者へ相談してください。`;
  }

  // 希望休の日付を押したとき：{ dates, error }
  function toggleWish(dates, date, limit) {
    const set = new Set(dates);
    if (set.has(date)) {
      set.delete(date);
      return { dates: [...set].sort(), error: null };
    }
    if (set.size >= limit) return { dates: [...set].sort(), error: limitMessage(limit) };
    set.add(date);
    return { dates: [...set].sort(), error: null };
  }

  // 定休日・臨時休業の日を選んだときの案内
  function closedMessage(store, date) {
    return K.calc.closedPeriodOf(store, date) ? '臨時休業の日は選べません。' : '定休日は選べません。';
  }

  // 申請できる日か（申請する月の日付で、店舗の定休日・臨時休業の日でない）
  function checkDate(store, month, date) {
    if (!U.isValidDate(date) || date.slice(0, 7) !== month) return `${monthLabel(month)}の日付を選んでください。`;
    if (store && K.calc.isStoreClosed(store, date)) return closedMessage(store, date);
    return null;
  }

  function requireBackend() {
    if (!backend) throw new Error('共有モードでログインしてから使ってください。');
    return backend;
  }

  function requireOpen(month) {
    const w = requestWindow();
    if (!w.open) throw new Error(`今は受付期間外です。${closedText(w)}`);
    if (month !== w.month) throw new Error(`今受け付けているのは${monthLabel(w.month)}分です。`);
  }

  // ---- スタッフ ----

  // 希望休を送る：選んだ日（draft）と、送信済みの希望休（saved：1日ごとの記録）を比べて、足す日・消す日を決める
  // 承認済みの日は外せない（変更申請）。却下の日は draft に入れず、removeWish で消してから出し直す
  // 上限は、送信済みの日数（却下を含む）で数える（Firestore のルールの wishCounts と同じ）
  async function saveWishes({ staffId, storeId, month, draft, saved, limit, store, email }) {
    requireOpen(month);
    const savedList = saved || [];
    const want = new Set(draft);
    const missingApproved = savedList.filter((w) => w.status === 'approved' && !isAutoWish(w) && !want.has(w.date));
    if (missingApproved.length) throw new Error(`承認済みの希望休（${missingApproved.map((w) => shortMd(w.date)).join('・')}）は、ここでは外せません。変更が必要なときは変更申請をしてください。`);
    const has = new Map(savedList.map((w) => [w.date, w]));
    // 申請中（以前の分）と、そのまま確定した希望休は、受付期間の間は外せる
    const toRemove = savedList.filter((w) => (w.status === 'pending' || isAutoWish(w)) && !want.has(w.date));
    const toAdd = [...want].filter((d) => !has.has(d)).sort();
    if (savedList.length - toRemove.length + toAdd.length > limit) throw new Error(limitMessage(limit));
    for (const d of toAdd) {
      const err = checkDate(store, month, d);
      if (err) throw new Error(err);
    }
    const b = requireBackend();
    for (const w of toRemove) await b.removeWishRequest({ staffId, storeId, date: w.date, email });
    for (const d of toAdd) await b.addWishRequest({ staffId, storeId, date: d, email });
    if (!savedList.length && !toAdd.length) await b.submitNoWish({ staffId, storeId, month, email }); // 「希望なし」で送信
    return { added: toAdd.length, removed: toRemove.length };
  }

  // ---- 幹部が自分で登録する（承認なしで、その場で確定） ----
  // 休み：決まりはスタッフの希望休と同じ（受付期間・翌月分・月の上限まで・定休日は不可）。選んだ日を、承認済みで足す
  async function saveSelfWishes({ staffId, storeId, month, draft, saved, limit, store, email }) {
    requireOpen(month);
    const savedList = saved || [];
    const has = new Set(savedList.map((w) => w.date));
    const toAdd = [...new Set(draft)].filter((d) => !has.has(d)).sort();
    if (!toAdd.length) throw new Error('登録する日を選んでください。');
    if (savedList.length + toAdd.length > limit) throw new Error(limitMessage(limit));
    for (const d of toAdd) {
      const err = checkDate(store, month, d);
      if (err) throw new Error(err);
    }
    const b = requireBackend();
    for (const d of toAdd) await b.addSelfWish({ staffId, storeId, date: d, email });
    return { added: toAdd.length };
  }

  // 自分で登録した休みを取り消す（受付期間だけ）
  async function removeSelfWish(wish, { email }) {
    requireOpen(wish.month);
    if (!isSelfWish(wish, email)) throw new Error('自分で登録した休みだけを取り消せます。');
    await requireBackend().removeSelfWish({ staffId: wish.staffId, storeId: wish.storeId, date: wish.date, email });
  }

  // 幹部が自分で登録した休みか（承認した人が本人・役割が幹部）
  // スタッフが申請して、そのまま確定した希望休（11/8〜）
  function isAutoWish(wish) {
    return Boolean(wish) && wish.status === 'approved' && wish.decidedRole === 'auto';
  }

  // 画面に出す状態の名前（そのまま確定した希望休・幹部が自分で登録した休みは「確定」）
  function statusText(r) {
    if (r && r.status === 'approved' && (r.decidedRole === 'auto' || r.decidedRole === 'manager' && r.createdBy && r.decidedBy === r.createdBy)) return '確定';
    return STATUS_LABELS[r && r.status] || (r && r.status) || '';
  }

  function isSelfWish(wish, email) {
    return wish.status === 'approved' && wish.decidedRole === 'manager' && Boolean(email) && wish.decidedBy === email && wish.createdBy === email;
  }

  // 社用で不在の日：受付期間・翌月分・定休日は不可・休み（希望休・有給）と同じ日は不可
  async function registerBusinessDay({ staffId, storeId, date, what, detail, store, email, existing, wishes, paid, start, end }) {
    const month = date.slice(0, 7);
    requireOpen(month);
    const err = checkDate(store, month, date);
    if (err) throw new Error(err);
    if ((existing || []).some((x) => x.date === date)) throw new Error('この日は、すでに社用で不在を登録しています。');
    if ((wishes || []).some((w) => w.date === date && (w.status === 'pending' || w.status === 'approved'))) throw new Error('この日は休み（希望休）にしています。');
    if ((paid || []).some((r) => r.date === date && r.status !== 'rejected')) throw new Error('この日は有給希望を出しています。');
    const rec = K.records.newBusinessDay({ staffId, storeId, date, what, detail, email, now: new Date().toISOString(), start, end });
    await requireBackend().addBusinessDay(rec);
    return rec;
  }

  async function removeBusinessDay(rec) {
    requireOpen(rec.month);
    await requireBackend().removeBusinessDay(rec.id);
  }

  // 申請中・却下の希望休を1日消す（却下のあと、ほかの日を出し直すため）。承認済みは消せない
  async function removeWish(wish, { email }) {
    requireOpen(wish.month);
    if (wish.status === 'approved' && !isAutoWish(wish)) throw new Error('承認済みの希望休は消せません。変更が必要なときは変更申請をしてください。');
    await requireBackend().removeWishRequest({ staffId: wish.staffId, storeId: wish.storeId, date: wish.date, email });
  }

  // ---- 変更申請（承認済みの希望休・有給の取り消し・日付の変更） ----
  // existing：その人のその月の変更申請。同じ対象に、申請中・承認済み（反映前）のものがあれば出せない
  async function requestChange({ kind, target, type, newDate, note, store, email, existing }) {
    if (!target || target.status !== 'approved') throw new Error('変更申請は、承認済みの希望休・有給にだけ出せます。');
    if (type === 'move') {
      if (!U.isValidDate(newDate) || newDate.slice(0, 7) !== target.month) throw new Error(`${monthLabel(target.month)}の日付を選んでください。`);
      if (newDate === target.date) throw new Error('今と同じ日付です。');
      if (store && K.calc.isStoreClosed(store, newDate)) throw new Error(closedMessage(store, newDate));
    }
    const mine = (existing || []).filter((c) => c.kind === kind && c.targetId === target.id);
    if (mine.some((c) => c.status === 'pending' || (c.status === 'approved' && !c.reflectedAt))) throw new Error('この申請には、すでに変更申請を出しています。');
    const used = new Set(mine.map((c) => c.id));
    let attempt = 1;
    while (used.has(K.records.changeId(kind, target.id, attempt))) attempt += 1;
    if (attempt > K.records.MAX_CHANGE_ATTEMPTS) throw new Error(`同じ申請への変更申請は${K.records.MAX_CHANGE_ATTEMPTS}回までです。オーナーに相談してください。`);
    const change = K.records.newChange({ kind, target, type, newDate, note, email, now: U.nowIso(), attempt });
    await requireBackend().addChangeRequest(change);
    return change.id;
  }

  async function withdrawChange(change) {
    if (change.status !== 'pending') throw new Error('申請中の変更申請だけ取り下げられます。');
    await requireBackend().withdrawChangeRequest(change.id);
  }

  function changeText(c) {
    const what = c.kind === 'wish' ? '希望休' : '有給';
    return c.type === 'move' ? `${what} ${shortMd(c.date)} → ${shortMd(c.newDate)} に日付の変更` : `${what} ${shortMd(c.date)} の取り消し`;
  }

  function shortMd(date) {
    return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  }

  async function requestPaid({ staffId, storeId, month, date, note, store, email, existing }) {
    requireOpen(month);
    const err = checkDate(store, month, date);
    if (err) throw new Error(err);
    if ((existing || []).some((r) => r.date === date && r.status !== 'rejected')) throw new Error('この日は、すでに有給希望を出しています。');
    // 記録の名前は「スタッフID_日付_回数」。使われていない一番小さい回数で出す
    const used = new Set((existing || []).map((r) => r.id));
    let attempt = 1;
    while (used.has(`${staffId}_${date}_${attempt}`)) attempt += 1;
    if (attempt > MAX_PAID_ATTEMPTS) throw new Error(`同じ日の有給希望は${MAX_PAID_ATTEMPTS}回までです。管理者に相談してください。`);
    const cleanNote = String(note || '').trim().slice(0, 50);
    return requireBackend().addPaidRequest({ staffId, storeId, month, date, note: cleanNote, email, attempt });
  }

  async function withdrawPaid(request) {
    if (request.status !== 'pending') throw new Error('申請中のものだけ取り下げられます。');
    await requireBackend().withdrawPaidRequest(request.id);
  }

  // ---- 管理者 ----

  function setAdminData(d) {
    admin.settings = d.settings || null;
    admin.wishRequests = d.wishRequests || [];
    admin.wishCounts = d.wishCounts || [];
    admin.paidRequests = d.paidRequests || [];
    admin.changeRequests = d.changeRequests || [];
    admin.quotas = d.quotas || [];
    admin.logs = d.logs || [];
    admin.businessDays = d.businessDays || [];
    admin.loaded = Boolean(d.wishCounts); // 11/30〜 申請のデータを受け取ったか（未提出の人を数えられるか）
    usePeriodSettings(admin.settings); // 受付期間も、オーナーが選んだ設定で判断する
  }

  function clearAdminData() {
    setAdminData({});
  }

  const byDate = (a, b) => a.date.localeCompare(b.date) || (a.createdAt || '').localeCompare(b.createdAt || '');

  // 希望休（1日ごと）の一覧
  function adminWishes({ month, storeId, staffId } = {}) {
    return admin.wishRequests
      .filter((w) => (!month || w.month === month) && (!storeId || w.storeId === storeId) && (!staffId || w.staffId === staffId))
      .sort(byDate);
  }

  // 承認済みの希望休の日付（AIシフト作成で休みにする日）
  function adminWishDates(staffId, month) {
    return adminWishes({ month, staffId }).filter((w) => w.status === 'approved').map((w) => w.date);
  }

  // その日の希望休の状態（なければ null）。シフト表の印に使う
  function adminWishStatus(staffId, date) {
    const w = admin.wishRequests.find((x) => x.staffId === staffId && x.date === date);
    return w ? w.status : null;
  }

  // 希望休を一度でも送信したか（0日で送信した「希望なし」も含む）
  function adminHasWish(staffId, month) {
    return admin.wishCounts.some((c) => c.staffId === staffId && c.month === month) || admin.wishRequests.some((w) => w.staffId === staffId && w.month === month);
  }

  function adminSettings() {
    return admin.settings;
  }

  function adminLoaded() {
    return Boolean(admin.loaded);
  }

  function adminQuota(staffId, month) {
    return admin.quotas.find((q) => q.staffId === staffId && q.month === month) || null;
  }

  function adminLimit(staffId, month) {
    return limitFor(admin.settings, adminQuota(staffId, month));
  }

  function adminPaid({ month, storeId } = {}) {
    return admin.paidRequests.filter((r) => (!month || r.month === month) && (!storeId || r.storeId === storeId)).sort(byDate);
  }

  // 社用で不在の日（幹部が自分で登録）：シフト表の印と、AIシフト作成で「社用」を入れる日
  function adminBusinessDay(staffId, date) {
    return (admin.businessDays || []).find((x) => x.staffId === staffId && x.date === date && x.status === 'approved') || null;
  }

  function adminBusinessDays({ month, storeId } = {}) {
    return (admin.businessDays || []).filter((x) => (!month || x.month === month) && (!storeId || x.storeId === storeId)).sort(byDate);
  }

  // 1日まるごとの社用の日（AIシフト作成で「社用」を入れる日）。時間の社用（start・end あり）は、その日は勤務（11/8〜）
  function adminBusinessDates(staffId, month) {
    return (admin.businessDays || []).filter((x) => x.staffId === staffId && x.month === month && x.status === 'approved' && !x.start).map((x) => x.date);
  }

  // 承認済みの有給の日付（AIシフト作成で「有給」を入れる日）
  function adminApprovedPaidDates(staffId, month) {
    return admin.paidRequests.filter((r) => r.staffId === staffId && r.month === month && r.status === 'approved').map((r) => r.date);
  }

  // 変更申請の一覧（対象の月で絞る）
  function adminChanges({ month, storeId } = {}) {
    return admin.changeRequests.filter((c) => (!month || c.month === month) && (!storeId || c.storeId === storeId)).sort(byDate);
  }

  // 承認された変更申請を、シフト表に反映する（オーナーだけ）
  //   シフト表：元の日の「休み／有給」を空欄に戻す（取り消し・日付の変更）。日付の変更なら、新しい日に「休み／有給」を入れる
  //   申請の記録：元の申請を「取り消し済み」にし、日付の変更なら新しい日の承認済みの記録を作る。変更申請に反映の印（どれも履歴が残る）
  // 確定済みの月は、先に「確定を取り消す」が必要（シフト表を変えるため）
  async function reflectChange(change, { email, confirmOverwrite }) {
    if (change.status !== 'approved') throw new Error('承認された変更申請だけ反映できます。');
    if (change.reflectedAt) throw new Error('この変更申請は、すでに反映しています。');
    const list = change.kind === 'wish' ? admin.wishRequests : admin.paidRequests;
    const target = list.find((x) => x.id === change.targetId);
    if (!target || target.status !== 'approved') throw new Error('対象の申請が承認済みではないため、反映できません（すでに変えられた可能性があります）。');
    const { staffId, storeId, date } = change;
    if (K.storage.getPublication(storeId, change.month)) {
      throw new Error(`${Number(change.month.slice(5))}月のシフトは確定済みです。反映するときは、シフト表の「確定を取り消す」を押してから行ってください。`);
    }
    const cellKind = change.kind === 'wish' ? 'off' : 'paid';
    let newTarget = null;
    if (change.type === 'move') {
      const ex = K.storage.getShift(staffId, change.newDate, storeId);
      if (ex && ex.kind !== cellKind) {
        const kinds = { work: '通常勤務', off: '通常休', paid: '有給', business: '社用' };
        if (!confirmOverwrite(`${shortMd(change.newDate)}には「${kinds[ex.kind] || ex.kind}」が入っています。${cellKind === 'off' ? '休み' : '有給'}に変えますか？`)) return false;
      }
      if (change.kind === 'wish') {
        const id = K.records.wishId(staffId, change.newDate);
        if (admin.wishRequests.some((w) => w.id === id)) throw new Error(`${shortMd(change.newDate)}の希望休の記録がすでにあります。先にその記録を確かめてください。`);
        newTarget = { id, data: { ...K.records.newWish({ staffId, storeId, date: change.newDate, email, now: U.nowIso() }), status: 'approved', reason: '', fromChange: change.id } };
      } else {
        let attempt = 1;
        while (admin.paidRequests.some((p) => p.id === `${staffId}_${change.newDate}_${attempt}`)) attempt += 1;
        newTarget = {
          id: `${staffId}_${change.newDate}_${attempt}`,
          data: { staffId, storeId, month: change.month, date: change.newDate, status: 'approved', note: target.note || '', reason: '', originalDate: date, createdAt: U.nowIso(), updatedAt: U.nowIso(), createdBy: email, fromChange: change.id },
        };
      }
    }
    // シフト表（確定済みでないことは上で確かめた）
    const old = K.storage.getShift(staffId, date, storeId);
    if (old && (old.kind === 'off' || old.kind === 'paid')) K.storage.clearShift(staffId, date);
    if (change.type === 'move') K.storage.setShift(staffId, change.newDate, { kind: cellKind, storeId });
    await requireBackend().reflectChangeRequest({ change, target, newTarget, email });
    // 11/29〜 申請した本人に通知（待たずに進める。失敗しても反映は成功したまま）
    if (K.notify) K.notify.afterReflect(change, U.nowIso());
    return true;
  }

  // 申請中の件数（AIシフト作成のお知らせ・確定の前の確認に使う）
  function pendingCounts(storeId, month) {
    return {
      wishes: adminWishes({ month, storeId }).filter((w) => w.status === 'pending').length,
      paid: adminPaid({ month, storeId }).filter((r) => r.status === 'pending').length,
      changes: adminChanges({ month, storeId }).filter((c) => c.status === 'pending').length,
    };
  }

  // 12/1〜 v62 管理者の対応待ち（全店舗・今月から先の月）：判断待ちの希望休・有給・変更申請の数
  function adminTodoCount(today = U.todayStr()) {
    const month = today.slice(0, 7);
    const pend = (list) => list.filter((x) => x.status === 'pending' && (!x.month || x.month >= month)).length;
    return pend(admin.wishRequests) + pend(admin.paidRequests) + pend(admin.changeRequests);
  }

  // 判断の履歴（新しい順）
  function adminLogs({ month, storeId } = {}) {
    return admin.logs.filter((l) => (!month || l.month === month) && (!storeId || l.storeId === storeId)).sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  }

  async function setDefaultLimit(value, email) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0 || n > MAX_LIMIT) throw new Error(`希望休の上限は0〜${MAX_LIMIT}日で入れてください。`);
    const p = periodOf(admin.settings);
    await requireBackend().adminSet('settings', 'requests', { defaultLimit: n, openDay: p.openDay, closeDay: p.closeDay, monthsAhead: p.monthsAhead, ...remindFields(admin.settings), updatedAt: U.nowIso(), updatedBy: email || '' });
  }

  // 受付期間（オーナーだけ）：開始日 1〜28、終了日は開始日〜28 か 31（月末）。希望休の初期の上限は今のまま
  async function setRequestPeriod(openValue, closeValue, email, aheadValue) {
    const openDay = Number(openValue);
    const closeDay = Number(closeValue);
    const monthsAhead = aheadValue === undefined ? periodOf(admin.settings).monthsAhead : Number(aheadValue);
    if (monthsAhead !== 1 && monthsAhead !== 2) throw new Error('受け付ける月は「翌月分」か「翌々月分」から選んでください。');
    if (!Number.isInteger(openDay) || openDay < 1 || openDay > 28) throw new Error('受付の開始日は1〜28日から選んでください。');
    if (!Number.isInteger(closeDay) || !((closeDay >= 1 && closeDay <= 28) || closeDay === MONTH_END)) throw new Error('受付の終了日は1〜28日か「月末」から選んでください。');
    if (closeDay < openDay) throw new Error('受付の終了日は、開始日と同じ日か、あとの日にしてください。');
    const limit = settingsOf(admin.settings).defaultLimit;
    await requireBackend().adminSet('settings', 'requests', { defaultLimit: limit, openDay, closeDay, monthsAhead, ...remindFields(admin.settings), updatedAt: U.nowIso(), updatedBy: email || '' });
  }

  // 11/30〜 締め切りの自動のお知らせ（オーナーだけ）：on＝オン／オフ、days＝何日前に送るか（3・2・1・0）
  async function setRemind({ on, days }, email) {
    const list = [...new Set((days || []).map(Number).filter((d) => REMIND_CHOICES.includes(d)))].sort((a, b) => b - a);
    if (on && !list.length) throw new Error('お知らせを送る日を、1つ以上選んでください。');
    const cur = settingsOf(admin.settings);
    await requireBackend().adminSet('settings', 'requests', { defaultLimit: cur.defaultLimit, openDay: cur.openDay, closeDay: cur.closeDay, monthsAhead: cur.monthsAhead, remindOn: Boolean(on), remindDays: list.length ? list : REMIND_DEFAULT_DAYS.slice(), updatedAt: U.nowIso(), updatedBy: email || '' });
  }

  // スタッフ別・月別の上限（value が空なら、初期値に戻す）
  async function setQuota({ staffId, storeId, month, value, note, email }) {
    const id = `${staffId}_${month}`;
    if (value === '' || value === null || value === undefined) {
      await requireBackend().adminDelete('requestQuotas', id);
      return;
    }
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0 || n > MAX_LIMIT) throw new Error(`上限は0〜${MAX_LIMIT}日で入れてください。`);
    await requireBackend().adminSet('requestQuotas', id, {
      staffId,
      storeId,
      month,
      limit: n,
      note: String(note || '').trim().slice(0, 50),
      updatedAt: U.nowIso(),
      updatedBy: email || '',
    });
  }

  // 判断する（承認・却下・申請中に戻す）。kind は 'wish'（希望休）か 'paid'（有給）。却下は理由が必須（50文字以内）
  // シフト表は変えない（承認済みの分は、AIシフト作成で空いているマスに入る。確定の前にオーナーが確かめる）
  // role：'owner'（全店舗・いつでも）/ 'manager'（段階③。担当店舗・受付期間だけ）
  async function decide(kind, record, { status, reason, email, role = 'owner' }) {
    if (role === 'manager') {
      const w = requestWindow();
      if (!w.open || record.month !== w.month) throw new Error(`幹部が判断できるのは、受付期間（${periodLabel()}）の${aheadLabel()}だけです。`);
    }
    K.records.cleanReason(status, reason); // 理由の確認（画面にすぐ知らせるため。ルールでも確かめる）
    const patch = await requireBackend().decideRequest(kind, record, { status, reason, email, role });
    // 11/29〜 申請した本人に通知（判断とは別に書く。通知が失敗しても判断は成功したまま。待たずに進める）
    if (K.notify) K.notify.afterDecision(kind, record, { status, reason: patch && patch.reason !== undefined ? patch.reason : reason }, patch);
    return patch;
  }

  // 有給の日付を変える（オーナーだけ・申請中のものだけ。元の日付も残し、履歴を残す）
  async function changePaidDate(request, newDate, { email, store }) {
    if (request.status !== 'pending') throw new Error('申請中のものだけ日付を変えられます。');
    if (!U.isValidDate(newDate)) throw new Error('日付が正しくありません。');
    if (store && K.calc.isStoreClosed(store, newDate)) throw new Error(closedMessage(store, newDate));
    if (newDate === request.date) return false;
    await requireBackend().changePaidDateLogged(request, newDate, email || '');
    return true;
  }

  // 確定の前に確かめること：申請中のまま・承認済みなのにシフト表が違う
  function unresolved(storeId, month) {
    const wishes = adminWishes({ month, storeId });
    const paid = adminPaid({ month, storeId });
    const shiftOf = (r) => K.storage.getShift(r.staffId, r.date, storeId);
    return {
      pendingWishes: wishes.filter((w) => w.status === 'pending'),
      pendingPaid: paid.filter((r) => r.status === 'pending'),
      wishConflicts: wishes.filter((w) => w.status === 'approved' && shiftOf(w) && ['work', 'business'].includes(shiftOf(w).kind)),
      paidConflicts: paid.filter((r) => r.status === 'approved' && (!shiftOf(r) || shiftOf(r).kind !== 'paid')),
      pendingChanges: adminChanges({ month, storeId }).filter((c) => c.status === 'pending'),
      unreflectedChanges: adminChanges({ month, storeId }).filter((c) => c.status === 'approved' && !c.reflectedAt),
    };
  }

  // 土日祝か（スタッフの画面の案内に使う）
  function needsApproval(date) {
    const w = K.calc.weekdayOf(date);
    return w === 0 || w === 6 || Boolean(K.holidays.holidayName(date));
  }

  K.requests = {
    STATUS_LABELS,
    isAutoWish,
    statusText,
    CHANGE_TYPE_LABELS,
    attach,
    setClock,
    todayJst,
    nextMonthOf,
    monthLabel,
    requestWindow,
    periodOf,
    periodLabel,
    aheadLabel,
    usePeriodSettings,
    daysLeft,
    leftLabel,
    remindOf,
    setRemind,
    adminLoaded,
    REMIND_CHOICES,
    untilText,
    closedText,
    setRequestPeriod,
    settingsOf,
    limitFor,
    limitMessage,
    toggleWish,
    checkDate,
    saveWishes,
    removeWish,
    requestPaid,
    withdrawPaid,
    requestChange,
    withdrawChange,
    changeText,
    adminChanges,
    reflectChange,
    setAdminData,
    adminTodoCount,
    clearAdminData,
    adminWishes,
    adminWishDates,
    adminWishStatus,
    adminHasWish,
    adminSettings,
    adminQuota,
    adminLimit,
    adminPaid,
    adminApprovedPaidDates,
    adminBusinessDay,
    adminBusinessDates,
    adminBusinessDays,
    saveSelfWishes,
    removeSelfWish,
    isSelfWish,
    registerBusinessDay,
    removeBusinessDay,
    pendingCounts,
    adminLogs,
    setDefaultLimit,
    setQuota,
    decide,
    changePaidDate,
    unresolved,
    needsApproval,
  };
})();
