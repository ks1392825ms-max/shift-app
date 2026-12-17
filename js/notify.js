// 通知（11/29〜 段階1：アプリ内の通知センター。共有モードだけ）
// データは Firestore の notifications/{id}（1件＝受け取る人1人分）。この端末には保存しない。
//   { to（受け取る人のメール・小文字）, storeId, kind, title, body, link: { to: 'roster'|'requests', storeId, month },
//     createdAt（サーバーの時刻）, createdBy（作った人のメール）, readAt（既読にした時刻。未読は null）, expireAt（保存期限・180日） }
//   読めるのは宛先の本人だけ（退職・停止した人は読めない）。本人が変えられるのは「既読」だけ。作れるのはオーナーと、担当店舗のスタッフ宛ての幹部だけ。
//   どれも Firestore のルール（firebase/firestore.rules）で決めている。画面の出し分けは、それに合わせているだけ。
// 二重にならないように：通知の id は「元の出来事＋受け取る人」から決まった形で作る。同じ id はルールで作り直せない（2回目は断られて、何も増えない）。
// 通知の書き込みは、判断・確定の書き込みとは別に行う（通知が失敗しても、判断・確定は今までどおり成功する）。
// 読み書きは backend（K.cloud。テストでは偽物）を通す。backend に通知の関数がないとき（以前の偽物など）は、何もしない。
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;

  const KEEP_DAYS = 180; // 通知を残す日数（過ぎたものはオーナーの端末が片付ける）
  const MAX_TITLE = 60;
  const MAX_BODY = 1000;
  const MAX_ANN_TITLE = 40;
  const KINDS = {
    roster_confirmed: { label: 'シフト確定', group: 'roster' },
    roster_changed: { label: 'シフト変更', group: 'roster' },
    wish: { label: '希望休', group: 'requests' },
    paid_approved: { label: '有給 承認', group: 'requests' },
    paid_rejected: { label: '有給 却下', group: 'requests' },
    paid: { label: '有給', group: 'requests' },
    change: { label: '変更申請', group: 'requests' },
    announcement: { label: 'お知らせ', group: 'news' },
    important: { label: '重要', group: 'news' },
  };

  const state = { email: '', role: '', list: [], loaded: false, stop: null, error: null, listeners: new Set(), directory: null, directoryStores: null };

  function backend() {
    return K.app && K.app.cloudBackend ? K.app.cloudBackend() : null;
  }

  function canUse(name) {
    const b = backend();
    return Boolean(b && typeof b[name] === 'function');
  }

  // ---- 受け取る（ログインした本人の分） ----

  // role：'admin' / 'manager' / 'staff'（店舗の iPad では呼ばない）
  function start(email, role) {
    const mail = String(email || '').toLowerCase();
    if (state.stop && state.email === mail && state.role === role) return;
    stop();
    if (!mail || !canUse('watchNotifications')) return;
    state.email = mail;
    state.role = role;
    state.stop = backend().watchNotifications(
      mail,
      (list) => {
        state.list = list.slice().sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0) || String(b.id).localeCompare(String(a.id)));
        state.loaded = true;
        state.error = null;
        changed();
      },
      (err) => {
        state.error = err;
        console.warn('通知を受け取れませんでした', err && (err.code || err.message));
        changed();
      }
    );
    if (role === 'admin') cleanupSoon();
  }

  function stop() {
    if (state.stop) state.stop();
    Object.assign(state, { email: '', role: '', list: [], loaded: false, stop: null, error: null, directory: null, directoryStores: null, wishInfo: null, reminding: false });
    changed();
  }

  function enabled() {
    return Boolean(state.stop);
  }

  function onChange(fn) {
    state.listeners.add(fn);
    return () => state.listeners.delete(fn);
  }

  function changed() {
    for (const fn of state.listeners) {
      try {
        fn();
      } catch (err) {
        console.error(err);
      }
    }
    updateAppBadge();
  }

  function list() {
    return state.list.slice();
  }

  function unread(group) {
    return state.list.filter((n) => !n.readAt && (!group || groupOf(n) === group));
  }

  function unreadCount(group) {
    return unread(group).length;
  }

  // 未読の数の表示：0件は出さない・99件以上は「99+」
  function badgeText(n) {
    const c = Number(n) || 0;
    if (c <= 0) return '';
    return c >= 99 ? '99+' : String(c);
  }

  function groupOf(n) {
    return (KINDS[n.kind] || {}).group || 'news';
  }

  function kindLabel(kind) {
    return (KINDS[kind] || {}).label || 'お知らせ';
  }

  // ホーム画面のアイコンの数字（対応している端末で、通知が許可されているときだけ。できなくてもアプリの中の数字は出る）
  // 12/1〜 v62 対応待ちの数（管理者：判断待ちの希望休・有給・変更申請／幹部：判断待ちの有給・変更申請）
  //   スタッフが申請すると、管理者・幹部のアプリに届くデータから数える（ルールの変更・保存するデータはなし）。アイコンの数字に足す
  let todo = 0;
  function setTodoCount(n) {
    const v = Math.max(0, Number(n) || 0);
    if (v === todo) return;
    todo = v;
    updateAppBadge();
  }
  function todoCount() {
    return todo;
  }

  function updateAppBadge() {
    try {
      if (typeof navigator === 'undefined' || !('setAppBadge' in navigator)) return;
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      const n = unreadCount() + todo;
      const p = n ? navigator.setAppBadge(n) : navigator.clearAppBadge();
      if (p && p.catch) p.catch(() => {});
    } catch (err) {
      // 数字を出せない端末では何もしない
    }
  }

  // 11/30〜 ホーム画面のアイコンの数字を出せるか
  //   'need-home'：ホーム画面に追加したアプリで開いていない（iPhone は Safari のタブでは使えない）
  //   'unsupported'：この端末では使えない（iPhone は iOS 16.4 以降）
  //   'default'：まだ許可を聞いていない／'granted'：出している／'denied'：許可されなかった
  function iconBadgeState() {
    try {
      const standalone = (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || (typeof navigator !== 'undefined' && navigator.standalone === true);
      if (!standalone) return 'need-home';
      if (typeof navigator === 'undefined' || !('setAppBadge' in navigator) || typeof Notification === 'undefined') return 'unsupported';
      const p = Notification.permission;
      return p === 'granted' || p === 'denied' ? p : 'default';
    } catch (err) {
      return 'unsupported';
    }
  }

  // アイコンに数字を出すため、通知の許可を聞く（ボタンを押したときだけ呼ぶ。勝手には聞かない）
  // 通知そのもの（プッシュ通知）は、まだ送らない。許可されたら、今の未読の数をアイコンに出す
  async function enableIconBadge() {
    if (iconBadgeState() !== 'default') return iconBadgeState();
    let result = 'default';
    try {
      result = await Notification.requestPermission();
    } catch (err) {
      result = Notification.permission || 'default';
    }
    updateAppBadge();
    changed();
    return result;
  }

  // ---- 既読にする ----

  async function markRead(ids) {
    const target = ids.filter((id) => state.list.some((n) => n.id === id && !n.readAt));
    if (!target.length || !canUse('markNotificationsRead')) return 0;
    // 先に画面の数字を減らす（届くのを待たない）
    const now = Date.now();
    state.list = state.list.map((n) => (target.includes(n.id) ? { ...n, readAt: n.readAt || now } : n));
    changed();
    await backend().markNotificationsRead(target);
    return target.length;
  }

  function markAllRead() {
    return markRead(unread().map((n) => n.id));
  }

  // タブを開いたときに、そのタブの通知（確定シフト・申請の結果）を既読にする
  function markGroupRead(group) {
    const ids = unread(group).map((n) => n.id);
    if (!ids.length) return Promise.resolve(0);
    return markRead(ids).catch((err) => {
      console.warn('既読にできませんでした', err && (err.code || err.message));
      return 0;
    });
  }

  // ---- 通知を作る ----

  // 短い目印（二重にしないための id に使う）。同じ文字からは、いつも同じ目印
  function hash(text) {
    let a = 0x811c9dc5;
    let b = 0x01000193 ^ 0x5bd1e995;
    const s = String(text);
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193) >>> 0;
      b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
      b ^= b >>> 15;
    }
    return a.toString(36) + b.toString(36);
  }

  function noticeId(prefix, source, email) {
    return `${prefix}_${hash(source)}_${hash(String(email).toLowerCase())}`;
  }

  function cut(text, max) {
    const s = String(text || '').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  function make(id, { to, storeId, kind, title, body, link }) {
    return {
      id,
      data: {
        to: String(to).toLowerCase(),
        storeId: storeId || '',
        kind,
        title: cut(title, MAX_TITLE),
        body: cut(body, MAX_BODY),
        link: link || {},
        createdBy: state.email || String((K.app.cloudUser && K.app.cloudUser() && K.app.cloudUser().email) || '').toLowerCase(),
      },
    };
  }

  // 書き込む（待たずに進める。失敗しても、元の操作は成功したまま）
  function send(notices) {
    const items = notices.filter((n) => n && n.data && n.data.to);
    if (!items.length || !canUse('addNotifications')) return Promise.resolve({ sent: 0, denied: 0, failed: 0 });
    return backend()
      .addNotifications(items, { keepDays: KEEP_DAYS })
      .then((r) => {
        if (r && r.failed) console.warn(`通知を ${r.failed} 件送れませんでした`);
        return r;
      })
      .catch((err) => {
        console.warn('通知を送れませんでした', err && (err.code || err.message));
        return { sent: 0, denied: 0, failed: items.length };
      });
  }

  // 幹部の画面：担当店舗のスタッフ（メールアドレスを含む）を覚える（判断の通知の宛先に使う）
  function setDirectory(staff, stores) {
    state.directoryStores = (stores || []).map((x) => ({ id: x.id, name: x.name || '', color: x.color || '' }));
    state.directory = (staff || []).map((m) => ({ id: m.id, email: m.email || '', storeId: m.storeId, active: m.active !== false, deleted: Boolean(m.deleted), name: m.name || '' }));
  }

  // スタッフの記録 → ログイン用のメール（オーナーは名簿から、幹部は担当店舗の名簿から）。退職・未登録は空
  function emailOfStaff(staffId) {
    let m = null;
    if (state.directory) m = state.directory.find((x) => x.id === staffId) || null;
    if (!m && state.role === 'admin' && K.storage.isCloud()) m = K.storage.getStaffMember(staffId);
    if (!m || m.deleted || m.active === false || !m.email) return '';
    return String(m.email).toLowerCase();
  }

  function dateText(date) {
    if (!date || date.length < 10) return '';
    return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${U.WEEKDAYS[K.calc.weekdayOf(date)]}）`;
  }

  function monthText(month) {
    return `${Number(String(month).slice(5, 7))}月`;
  }

  // 判断（承認・却下・申請中に戻す）のあと：申請した本人に知らせる
  // kind：'wish' / 'paid' / 'change'、record：判断する前の記録（id・staffId・storeId・month・date を含む）、patch：書き込んだ内容
  function decisionNotice(kind, record, { status, reason }, patch) {
    const to = emailOfStaff(record.staffId);
    if (!to) return null;
    const when = (patch && (patch.lastActionAt || patch.updatedAt)) || U.nowIso();
    const day = dateText(record.date);
    const why = status === 'rejected' && reason ? `\n理由：${reason}` : '';
    const link = { to: 'requests', storeId: record.storeId, month: record.month };
    let n;
    if (kind === 'paid') {
      n = {
        approved: { kind: 'paid_approved', title: '有給が承認されました', body: `${day}の有給が承認されました。` },
        rejected: { kind: 'paid_rejected', title: '有給が却下されました', body: `${day}の有給は却下されました。${why}` },
        pending: { kind: 'paid', title: '有給が申請中に戻りました', body: `${day}の有給は、申請中に戻りました（あらためて判断されます）。` },
      }[status];
    } else if (kind === 'wish') {
      n = {
        approved: { kind: 'wish', title: '希望休が承認されました', body: `${day}の希望休が承認されました。` },
        rejected: { kind: 'wish', title: '希望休が却下されました', body: `${day}の希望休は却下されました。${why}` },
        pending: { kind: 'wish', title: '希望休が申請中に戻りました', body: `${day}の希望休は、申請中に戻りました（あらためて判断されます）。` },
      }[status];
    } else if (kind === 'change') {
      const what = K.requests && K.requests.changeText ? K.requests.changeText(record) : '変更申請';
      n = {
        approved: { kind: 'change', title: '変更申請が承認されました', body: `${what}が承認されました。シフト表への反映をお待ちください。` },
        rejected: { kind: 'change', title: '変更申請が却下されました', body: `${what}は却下されました。${why}` },
        pending: { kind: 'change', title: '変更申請が申請中に戻りました', body: `${what}は、申請中に戻りました。` },
      }[status];
    }
    if (!n) return null;
    return make(noticeId('d', `${kind}|${record.id}|${status}|${when}`, to), { ...n, to, storeId: record.storeId, link });
  }

  function afterDecision(kind, record, decision, patch) {
    try {
      return send([decisionNotice(kind, record, decision, patch)]);
    } catch (err) {
      console.warn('通知を作れませんでした', err);
      return Promise.resolve(null);
    }
  }

  // 変更申請をシフト表に反映したあと（オーナー）
  function afterReflect(change, when) {
    try {
      const to = emailOfStaff(change.staffId);
      if (!to) return Promise.resolve(null);
      const what = K.requests && K.requests.changeText ? K.requests.changeText(change) : '変更申請';
      const n = make(noticeId('r', `${change.id}|${when || ''}`, to), {
        to,
        storeId: change.storeId,
        kind: 'change',
        title: '変更申請がシフト表に反映されました',
        body: `${what}を、シフト表に反映しました。`,
        link: { to: 'requests', storeId: change.storeId, month: change.month },
      });
      return send([n]);
    } catch (err) {
      console.warn('通知を作れませんでした', err);
      return Promise.resolve(null);
    }
  }

  // 確定シフト（公開用の写し）の1人分の中身
  function rowOf(snap, staffId) {
    return (snap.days || []).map((d) => JSON.stringify((d.cells || {})[staffId] || null)).join('|');
  }

  function changedDates(before, after, staffId) {
    const old = new Map((before.days || []).map((d) => [d.date, JSON.stringify((d.cells || {})[staffId] || null)]));
    return (after.days || []).filter((d) => old.get(d.date) !== JSON.stringify((d.cells || {})[staffId] || null)).map((d) => d.date);
  }

  // シフトを確定・作り直したあと（オーナー）：before は前の写し（なければ null）、after は新しい写し
  //   前の写しがない → 店舗のスタッフ全員と担当の幹部に「確定しました」
  //   前の写しがある → 勤務が変わった人だけに「変更されました」（担当の幹部には、変わった人数のまとめ）
  function rosterNotices(before, after) {
    const storeId = after.storeId;
    const month = after.month;
    const m = monthText(month);
    const link = { to: 'roster', storeId, month };
    const notices = [];
    const seen = new Set();
    const managers = K.storage.getManagers ? K.storage.getManagers().filter((x) => (x.storeIds || []).includes(storeId)) : [];
    if (!before) {
      const title = `${m}のシフトが確定しました`;
      const body = `${after.storeName}の${m}のシフトが確定しました。「確定シフト」で確認できます。`;
      const recipients = [...(after.staff || []).map((s) => emailOfStaff(s.id)), ...managers.map((x) => String(x.email || x.id).toLowerCase())];
      for (const to of recipients) {
        if (!to || seen.has(to)) continue;
        seen.add(to);
        notices.push(make(noticeId('rf', `${storeId}|${month}|${after.confirmedAt}`, to), { to, storeId, kind: 'roster_confirmed', title, body, link }));
      }
      return notices;
    }
    let changedPeople = 0;
    for (const s of after.staff || []) {
      const was = rowOf(before, s.id);
      const now = rowOf(after, s.id);
      if (was === now && (before.staff || []).some((x) => x.id === s.id)) continue;
      changedPeople += 1;
      const to = emailOfStaff(s.id);
      if (!to || seen.has(to)) continue;
      seen.add(to);
      const dates = changedDates(before, after, s.id);
      const shown = dates.slice(0, 5).map(dateText).join('・');
      const more = dates.length > 5 ? ` ほか${dates.length - 5}日` : '';
      notices.push(
        make(noticeId('rc', `${storeId}|${month}|${was}|${now}`, to), {
          to,
          storeId,
          kind: 'roster_changed',
          title: `${m}のシフトが変更されました`,
          body: dates.length ? `${after.storeName}：${shown}${more}の勤務が変わりました。` : `${after.storeName}の${m}のシフトが変わりました。`,
          link,
        })
      );
    }
    if (changedPeople) {
      for (const x of managers) {
        const to = String(x.email || x.id).toLowerCase();
        if (!to || seen.has(to)) continue;
        seen.add(to);
        notices.push(
          make(noticeId('rc', `${storeId}|${month}|mgr|${hash(JSON.stringify(after.days))}`, to), {
            to,
            storeId,
            kind: 'roster_changed',
            title: `${m}のシフトが変更されました`,
            body: `${after.storeName}の${m}の確定シフトで、${changedPeople}人の勤務が変わりました。`,
            link,
          })
        );
      }
    }
    return notices;
  }

  function afterPublish(before, after) {
    try {
      return send(rosterNotices(before, after));
    } catch (err) {
      console.warn('通知を作れませんでした', err);
      return Promise.resolve(null);
    }
  }

  // ---- 管理者・幹部のお知らせ ----

  // 送る相手の候補：オーナーは全店舗のスタッフと幹部、幹部は担当店舗のスタッフだけ
  function audience() {
    if (state.role === 'admin') {
      const staff = K.storage.getStaff().filter((m) => m.email && m.active !== false && !m.deleted); // 11/30〜 退職した人は除く
      const managers = K.storage.getManagers ? K.storage.getManagers() : [];
      return { stores: K.storage.getStores(), staff, managers, all: true };
    }
    if (state.role === 'manager' && state.directory) {
      return { stores: state.directoryStores || [], staff: state.directory.filter((m) => m.email && m.active && !m.deleted), managers: [], all: false };
    }
    return { stores: [], staff: [], managers: [], all: false };
  }

  function canAnnounce() {
    return enabled() && (state.role === 'admin' || (state.role === 'manager' && Boolean(state.directory))) && canUse('addAnnouncement');
  }

  // ---- 11/30〜 希望休の未提出の人・締め切りの自動のお知らせ ----

  // 幹部の画面：その月に希望休（「希望なし」を含む）を送ったスタッフを覚える（担当店舗の分だけ読める）
  function setWishStatus(month, wishCounts, wishRequests) {
    const ids = new Set([...(wishCounts || []), ...(wishRequests || [])].map((x) => x.staffId));
    state.wishInfo = { month, ids };
  }

  // その月の希望休を送ったか（分からないときは null：オーナーは申請のデータを受け取る前、幹部は読み込む前）
  function submittedFn(month) {
    if (state.role === 'admin') return K.requests.adminLoaded() ? (id) => K.requests.adminHasWish(id, month) : null;
    if (state.role === 'manager' && state.wishInfo && state.wishInfo.month === month) return (id) => state.wishInfo.ids.has(id);
    return null;
  }

  // 未提出の人：その月の希望休も「希望なし」も送っていない・在籍・ログイン用のメールがある（幹部は担当店舗の人だけ）
  function unsubmittedStaff(month) {
    const has = submittedFn(month);
    if (!has) return null;
    return audience().staff.filter((m) => m.email && m.active !== false && !m.deleted && !has(m.id));
  }

  // 締め切りのお知らせの文面
  function remindText(month, left, auto) {
    const R = K.requests;
    const w = R.requestWindow();
    const md = `${Number(w.closesOn.slice(5, 7))}/${Number(w.closesOn.slice(8, 10))}（${U.WEEKDAYS[K.calc.weekdayOf(w.closesOn)]}）`;
    const head = left === 0 ? `${R.monthLabel(month)}分の希望休の締め切りは本日です` : `${R.monthLabel(month)}分の希望休の締め切りまで、${R.leftLabel(left)}です`;
    return {
      title: `${auto ? '【自動】' : ''}${head}`,
      body: `${R.monthLabel(month)}分の希望休の受付は${md}までです。まだ送っていない方は、申請の画面から送ってください。休みの希望がない方は「希望なしで送信」を押してください。`,
    };
  }

  const remindKey = (month, left) => `shift-remind-${state.email}-${month}-${left}`;

  // 締め切りの自動のお知らせ（準自動）：オーナーか幹部がアプリを開いたとき、設定した日（3日前・前日など）なら、未提出の人に送る
  // 同じ日に何人が何回開いても、1人に届くのは1回だけ（お知らせの番号を「月・何日前・相手」で決める。2回目はルールが断る）
  async function autoRemind(settings) {
    if (!enabled() || state.reminding || !['admin', 'manager'].includes(state.role) || !canUse('addNotifications')) return null;
    const R = K.requests;
    const w = R.requestWindow();
    const left = R.daysLeft(w);
    const rm = R.remindOf(settings);
    if (left === null || !rm.on || !rm.days.includes(left)) return null;
    try {
      if (localStorage.getItem(remindKey(w.month, left))) return null;
    } catch (err) {
      // 覚えられない端末でも、二重にはならない（ルールが断る）
    }
    const list = unsubmittedStaff(w.month);
    if (!list) return null; // まだ読み込んでいない
    state.reminding = true;
    try {
      const { title, body } = remindText(w.month, left, true);
      const notices = list.map((m) =>
        make(noticeId('rm', `${w.month}|${left}`, m.email), { to: m.email, storeId: m.storeId, kind: 'important', title, body, link: { to: 'requests', storeId: m.storeId, month: w.month } })
      );
      const r = notices.length ? await send(notices) : { sent: 0, denied: 0, failed: 0 };
      if (!r.failed) {
        try {
          localStorage.setItem(remindKey(w.month, left), String(Date.now()));
        } catch (err) {
          // 覚えられなくてもよい
        }
      }
      if (r.sent && K.app && K.app.toast) K.app.toast(`未提出の${r.sent}人に、${R.monthLabel(w.month)}分の希望休の締め切りのお知らせを自動で送りました。`);
      return r;
    } finally {
      state.reminding = false;
    }
  }

  // お知らせのテンプレート（選ぶと題名と本文が入る。送る前に直せる）
  function templates() {
    const R = K.requests;
    const w = R.requestWindow();
    const left = R.daysLeft(w);
    const list = [];
    if (left !== null) list.push({ id: 'deadline', label: '希望休の締め切り', target: 'unsubmitted', important: true, ...remindText(w.month, left, false) });
    const m = R.monthLabel(w.month);
    list.push(
      { id: 'paid', label: '有給の申請のお願い', title: `${m}分の有給希望の申請について`, body: `${m}分の有給希望は、受付期間（${R.untilText(w)}）の間に、申請の画面から申請してください。` },
      { id: 'roster', label: 'シフト確定の予定', title: `${m}のシフトの確定について`, body: `${m}のシフトは、○月○日に確定する予定です。確定したら、申請の画面の「確定シフト」で確認できます。` },
      { id: 'meeting', label: '会議・研修', title: '会議のお知らせ', body: '○月○日（○）○時から、○○で会議を行います。参加をお願いします。' },
      { id: 'hours', label: '営業日の変更', title: '営業日の変更のお知らせ', body: '○月○日〜○月○日の営業は、次のとおりです。\n・' },
      { id: 'submit', label: '提出物のお願い', title: '提出物のお願い', body: '○○の提出を、○月○日までにお願いします。' }
    );
    return list;
  }

  // target：'all'（オーナーだけ）/ 'stores'（storeIds）/ 'staff'（staffIds）/ 'unsubmitted'（11/30〜 受付中の月の希望休をまだ送っていない人）
  function recipientsOf({ target, storeIds = [], staffIds = [] }) {
    const a = audience();
    const byEmail = new Map();
    const add = (email, storeId) => {
      const to = String(email || '').toLowerCase();
      if (to && !byEmail.has(to)) byEmail.set(to, storeId || '');
    };
    if (target === 'all') {
      if (!a.all) return [];
      for (const m of a.staff) add(m.email, m.storeId);
      for (const x of a.managers) add(x.email || x.id, (x.storeIds || [])[0]);
    } else if (target === 'stores') {
      const allowed = new Set(a.stores.map((s) => s.id));
      for (const id of storeIds) {
        if (!allowed.has(id)) continue;
        for (const m of a.staff.filter((s) => s.storeId === id)) add(m.email, id);
        for (const x of a.managers.filter((g) => (g.storeIds || []).includes(id))) add(x.email || x.id, id);
      }
    } else if (target === 'staff') {
      for (const m of a.staff.filter((s) => staffIds.includes(s.id))) add(m.email, m.storeId);
    } else if (target === 'unsubmitted') {
      for (const m of unsubmittedStaff(K.requests.requestWindow().month) || []) add(m.email, m.storeId);
    }
    return [...byEmail].map(([to, storeId]) => ({ to, storeId }));
  }

  async function sendAnnouncement({ target, storeIds = [], staffIds = [], title, body, important = false }) {
    if (!canAnnounce()) throw new Error('お知らせを送れません（共有モードで、管理者か幹部としてログインしてください）。');
    const t = String(title || '').trim();
    const b = String(body || '').trim();
    if (!t) throw new Error('タイトルを入れてください。');
    if (t.length > MAX_ANN_TITLE) throw new Error(`タイトルは${MAX_ANN_TITLE}文字以内にしてください。`);
    if (!b) throw new Error('内容を入れてください。');
    if (b.length > MAX_BODY) throw new Error(`内容は${MAX_BODY}文字以内にしてください。`);
    if (target === 'all' && state.role !== 'admin') throw new Error('全員に送れるのは管理者だけです。');
    const to = recipientsOf({ target, storeIds, staffIds });
    if (!to.length) throw new Error('送る相手がいません（ログイン用のメールを登録したスタッフを選んでください）。');
    const usedStores = target === 'stores' ? storeIds : [...new Set(to.map((r) => r.storeId).filter(Boolean))];
    const annId = `a_${Date.now().toString(36)}_${hash(state.email)}`;
    // 「未提出の人」は、記録の上では「スタッフを選んで送った」と同じ（ルールの決まりは変えない）
    const ann = { id: annId, data: { title: t, body: b, important: Boolean(important), target: target === 'unsubmitted' ? 'staff' : target, storeIds: usedStores.slice(0, 20), count: to.length } };
    const notices = to.map((r) =>
      make(noticeId('an', annId, r.to), { to: r.to, storeId: r.storeId, kind: important ? 'important' : 'announcement', title: t, body: b, link: {} })
    );
    return backend().addAnnouncement(ann, notices, { keepDays: KEEP_DAYS });
  }

  // ---- 古い通知の片付け（オーナーの端末で1日1回まで。保存期限を過ぎたもの） ----
  const CLEAN_KEY = 'shift-notice-cleanup';
  function cleanupSoon() {
    if (!canUse('cleanupNotifications')) return;
    let last = 0;
    try {
      last = Number(localStorage.getItem(CLEAN_KEY) || 0);
    } catch (err) {
      last = 0;
    }
    if (Date.now() - last < 24 * 60 * 60 * 1000) return;
    setTimeout(() => {
      Promise.resolve(backend().cleanupNotifications())
        .then(() => {
          try {
            localStorage.setItem(CLEAN_KEY, String(Date.now()));
          } catch (err) {
            /* 次に開いたときにもう一度片付けるだけ */
          }
        })
        .catch((err) => console.warn('古い通知を片付けられませんでした', err && (err.code || err.message)));
    }, 3000);
  }

  // ---- 通知から関連する画面へ ----
  function open(n) {
    const link = (n && n.link) || {};
    if (!link.to) return false;
    const screen = K.app.state.screen;
    if (screen === 'request' && K.screens.request && K.screens.request.openFromNotice) return K.screens.request.openFromNotice(link);
    if (screen === 'manager' && K.screens.manager && K.screens.manager.openFromNotice) return K.screens.manager.openFromNotice(link);
    if (state.role === 'admin') {
      if (link.to === 'roster') {
        if (link.month) K.app.state.month = link.month;
        K.app.navigate('roster', link.storeId ? { storeId: link.storeId } : {});
        return true;
      }
      if (link.to === 'requests') {
        if (link.month) K.app.state.month = link.month;
        K.app.navigate('requests', link.storeId ? { storeId: link.storeId } : {});
        return true;
      }
    }
    return false;
  }

  K.notify = {
    KINDS,
    KEEP_DAYS,
    MAX_ANN_TITLE,
    MAX_BODY,
    start,
    stop,
    enabled,
    role: () => state.role,
    email: () => state.email,
    loaded: () => state.loaded,
    error: () => state.error,
    onChange,
    list,
    unread,
    unreadCount,
    setTodoCount,
    todoCount,
    badgeText,
    iconBadgeState,
    enableIconBadge,
    groupOf,
    kindLabel,
    markRead,
    markAllRead,
    markGroupRead,
    hash,
    noticeId,
    make,
    send,
    setDirectory,
    setWishStatus,
    unsubmittedStaff,
    autoRemind,
    remindText,
    templates,
    emailOfStaff,
    decisionNotice,
    afterDecision,
    afterReflect,
    rosterNotices,
    afterPublish,
    audience,
    canAnnounce,
    recipientsOf,
    sendAnnouncement,
    open,
  };
})();
