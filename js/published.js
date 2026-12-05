// 確定したシフトの「公開用の写し」（スタッフが見る用）
// 管理者が「シフトを確定」したときに作り、Firestore の publishedRosters/{店舗ID_月} に保存する。
// 「確定を取り消す」と消す。スタッフは自分の所属店舗の写しだけを読める（Firestore のルール）。
//
// 写しに入れるのは表示に必要なものだけ：店舗名・月・確定日時・スタッフの表示名と肩書きと St／As・日ごとの勤務時間／休／社用。
// 入れないもの：メールアドレス・備考・勤務条件（週休・固定休など）・新人や戦力外の印・希望休や有給の申請。
// 有給は、ほかの人に分からないよう「休」として入れる（本人の画面では、本人の承認済みの有給を「有」と表示する）。
// 当日の欠勤・休暇（急な休み）：確定したものだけを「休」として入れる（種類・理由は入れない）。対応中のあいだは、もとのマスのまま。
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;

  function build(storeId, month) {
    const store = K.storage.getStore(storeId);
    if (!store) throw new Error('店舗が見つかりませんでした。');
    const pub = K.storage.getPublication(storeId, month);
    const staff = K.calc.rosterStaff(storeId, month);
    const map = K.calc.shiftMap(month, storeId);
    const days = K.calc.monthDates(month).map((date) => {
      const closed = K.calc.isStoreClosed(store, date);
      const cells = {};
      for (const m of staff) {
        let s = map.get(`${m.id}|${date}`);
        // 対応中の欠勤・休暇は、もとのマス（勤務・休み。もともと空欄なら空欄）で入れる
        if (s && s.absence && s.absence.status !== 'settled') s = s.absence.planned ? { kind: s.absence.planned.kind, patternId: s.absence.planned.patternId, start: s.absence.planned.start, end: s.absence.planned.end } : null;
        if (!s) {
          // 臨時休業の日は t に「休業」を入れる（定休日は今までどおり t なし）
          if (closed) cells[m.id] = K.calc.closedPeriodOf(store, date) ? { k: 'closed', t: '休業' } : { k: 'closed' };
          continue;
        }
        if (s.kind === 'work' || s.kind === 'business') {
          const p = K.storage.shiftPattern(s); // その日だけ変えた勤務時間も、そのまま出す
          cells[m.id] = { k: s.kind, t: p ? `${U.formatTime(p.start)}〜${U.formatTime(p.end)}` : '' };
          // 12/5〜 イベント（その日だけ）：内容を e に入れる（時間が未定なら、その旨も）
          if (s.kind === 'work' && s.event) cells[m.id].e = s.eventTbd ? `${s.event}（時間未定）` : s.event;
        } else {
          // 通常休・有給は、どちらも「休」
          cells[m.id] = { k: 'off' };
        }
      }
      // 特別営業時間の日は、時間とメモを入れる（スタッフ・幹部の確定シフトに出す）
      const h = K.calc.hoursOf(store, date);
      const special = !closed && h.special ? { hours: `${U.formatTime(h.open)}〜${U.formatTime(h.close)}${h.note ? ` ${h.note}` : ''}` } : {};
      return { date, closed, holiday: K.holidays.holidayName(date) || '', ...special, cells };
    });
    return {
      id: `${storeId}_${month}`,
      storeId,
      month,
      storeName: store.name,
      storeColor: store.color,
      confirmedAt: pub ? pub.confirmedAt : U.nowIso(),
      staff: staff.map((m) => ({ id: m.id, name: m.name, title: m.title || '', role: U.ROLE_SHORT[m.role] })),
      days,
      version: 1,
    };
  }

  // 共有モードのときだけ、写しを保存・削除する（この端末だけのモードでは何もしない）
  async function publish(storeId, month) {
    if (!K.storage.isCloud()) return false;
    const backend = K.app.cloudBackend();
    const snapshot = build(storeId, month);
    // 11/29〜 通知のために、前の写しを読んでおく（読めなかったときは、通知だけ出さない。確定はそのまま進める）
    let before;
    if (K.notify && typeof backend.loadPublishedRoster === 'function') {
      before = await backend.loadPublishedRoster(snapshot.id).catch((err) => {
        console.warn('前の確定シフトを読めなかったので、通知は出しません', err && (err.code || err.message));
        return undefined;
      });
    }
    await backend.publishRoster(snapshot);
    // 確定（前の写しなし）→ 店舗の全員に「確定しました」／作り直し → 勤務が変わった人だけに「変更されました」。待たずに進める
    if (K.notify && before !== undefined) K.notify.afterPublish(before, snapshot);
    return true;
  }

  async function unpublish(storeId, month) {
    if (!K.storage.isCloud()) return false;
    await K.app.cloudBackend().unpublishRoster(`${storeId}_${month}`);
    return true;
  }

  K.published = { build, publish, unpublish };
})();
