// 設定 > AI会議（12/12〜）：幹部などが全員そろう会議の日時を探して、確定したら全員の社用予定に「会議・ミーティング」を入れる
//   ① 調査設定（対象年月・対象の人・会議時間・会議にしてよい時間帯）
//   ② 予約の取り込み（Claude が予約表から作った「名前 日付 開始-終了」。お客様の情報は入れない）
//   ③ 候補（シフト・休憩・社用の予定・予約から、アプリが計算。最大5件）
//   ④ 確定（確認のあと、全員の社用予定に登録。同じ予定は重ねて入れない）と履歴
//   保存先は meetingPlans（管理者だけ。Firestore のルールでも管理者以外は読めない）
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;
  const el = U.el;

  const view = { month: null, picked: null, paste: '', parsed: null };

  function nextMonth() {
    const t = K.requests && K.requests.todayJst ? K.requests.todayJst() : U.todayStr();
    const [y, m] = t.slice(0, 7).split('-').map(Number);
    const d = new Date(Date.UTC(y, m, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  function shiftMonth(month, n) {
    const [y, m] = month.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + n, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  const monthLabel = (month) => `${month.slice(0, 4)}年${Number(month.slice(5))}月`;
  const md = (date) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${U.WEEKDAYS[K.calc.weekdayOf(date)]}）`;
  const fmtAt = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  function who() {
    const u = K.app.cloudUser && K.app.cloudUser();
    return (u && u.email) || 'この端末';
  }

  // 対象の人を選ぶ：店舗ごと。幹部には印。最初は幹部（名簿にいる人）を選んでおく
  function people() {
    const mgrStaff = new Set((K.storage.getManagers ? K.storage.getManagers() : []).map((m) => m.staffId).filter(Boolean));
    return K.storage.getStores().map((s) => ({ store: s, staff: K.storage.getStaff({ storeId: s.id }).map((m) => ({ ...m, mgr: mgrStaff.has(m.id) })) }));
  }

  function settingsCard(plan) {
    const groups = people();
    const defaults = groups.flatMap((g) => g.staff.filter((m) => m.mgr).map((m) => m.id));
    const chosen = new Set(plan ? plan.staffIds : defaults);
    const dur = el(
      'select',
      { id: 'meet-dur', class: 'field__input' },
      [['', '選んでください'], ['30', '30分'], ['60', '1時間'], ['90', '1時間30分'], ['120', '2時間'], ['180', '3時間']].map(([v, t]) => el('option', { value: v, selected: String((plan && plan.durationMin) || '') === v }, t))
    );
    const ws = U.timeSelect({ id: 'meet-ws', value: (plan && plan.windowStart) || '10:00', from: 6 * 60, to: 23 * 60 + 30, step: 30 });
    const we = U.timeSelect({ id: 'meet-we', value: (plan && plan.windowEnd) || '19:00', from: 6 * 60 + 30, to: 24 * 60, step: 30 });
    const msg = el('p', { class: 'form-error', role: 'alert', hidden: true });
    const save = () => {
      const ids = [...document.querySelectorAll('.meet-people input:checked')].map((x) => x.value);
      try {
        K.storage.saveMeetingSettings(view.month, { staffIds: ids, durationMin: dur.value ? Number(dur.value) : null, windowStart: ws.value, windowEnd: we.value });
      } catch (err) {
        msg.textContent = err.message;
        msg.hidden = false;
        return;
      }
      view.picked = null;
      K.app.toast('調査設定を保存しました。');
      K.app.rerender();
    };
    return el(
      'section',
      { class: 'card meet-card' },
      el('h2', { class: 'card__title' }, '① 調査設定'),
      el(
        'div',
        { class: 'meet-month' },
        el('button', { type: 'button', class: 'month-nav__btn', 'aria-label': '前の月', onclick: () => { view.month = shiftMonth(view.month, -1); view.picked = null; view.parsed = null; K.app.rerender(); } }, '◀'),
        el('b', null, monthLabel(view.month)),
        el('button', { type: 'button', class: 'month-nav__btn', 'aria-label': '次の月', onclick: () => { view.month = shiftMonth(view.month, 1); view.picked = null; view.parsed = null; K.app.rerender(); } }, '▶')
      ),
      el('p', { class: 'meet-label' }, '対象の人（幹部に印）'),
      el(
        'div',
        { class: 'meet-people' },
        groups.filter((g) => g.staff.length).map((g) =>
          el(
            'fieldset',
            { class: 'meet-store' },
            el('legend', null, g.store.name),
            g.staff.map((m) => el('label', { class: 'meet-person' }, el('input', { type: 'checkbox', value: m.id, checked: chosen.has(m.id) }), m.name, m.mgr ? el('small', { class: 'lp-badge is-mgr' }, '幹部') : null))
          )
        )
      ),
      el(
        'div',
        { class: 'meet-fields' },
        el('label', { class: 'field' }, el('span', { class: 'field__label' }, '会議時間'), dur),
        el('div', { class: 'field' }, el('span', { class: 'field__label' }, '会議にしてよい時間帯'), el('div', { class: 'meet-window' }, ws, el('span', null, '〜'), we))
      ),
      msg,
      el('button', { type: 'button', class: 'btn btn--primary', onclick: save }, plan ? '調査設定を保存' : 'この設定で始める')
    );
  }

  function importCard(plan) {
    const staff = plan.staffIds.map((id) => K.storage.getStaffMember(id)).filter(Boolean);
    const box = el('textarea', { id: 'meet-paste', class: 'field__input meet-paste', rows: '6', placeholder: '長野ゆ 1/6 10:00-11:30\n長野み 1/6 11:00-13:00\n…' }, view.paste);
    const check = () => {
      view.paste = box.value;
      view.parsed = K.meeting.parseBusy(box.value, { month: view.month, staff });
      K.app.rerender();
    };
    const doImport = () => {
      if (!view.parsed || !view.parsed.items.length) return;
      try {
        K.storage.importMeetingBusy(view.month, view.parsed.items);
      } catch (err) {
        K.app.toast(err.message);
        return;
      }
      K.app.toast(`予約のふさがっている時間を ${view.parsed.items.length}件 取り込みました。`);
      view.paste = '';
      view.parsed = null;
      view.picked = null;
      K.app.rerender();
    };
    const p = view.parsed;
    return el(
      'section',
      { class: 'card meet-card' },
      el('h2', { class: 'card__title' }, '② 予約の取り込み'),
      el('p', { class: 'hint hint--left' }, `予約表のスクショを Claude に渡すと、「名前 日付 開始-終了」の形に直してくれます。それをここに貼り付けます。お客様の名前・電話番号は入れないでください（入れても取り込みません）。`),
      el(
        'p',
        { class: `meet-status${plan.importedAt ? ' is-ok' : ''}` },
        plan.importedAt ? `取り込み済み：${plan.importedCount}件（${fmtAt(plan.importedAt)}）` : 'まだ取り込んでいません（予約がない月として計算します）'
      ),
      box,
      el('div', { class: 'meet-actions' }, el('button', { type: 'button', class: 'btn btn--ghost', onclick: check }, '中身を確かめる'), el('button', { type: 'button', class: 'btn btn--primary', disabled: !(p && p.items.length), onclick: doImport }, p && p.items.length ? `${p.items.length}件を取り込む（前の分と入れ替え）` : '取り込む')),
      p
        ? el(
            'div',
            { class: 'meet-parse' },
            el('p', null, `読めた行：${p.items.length}件　読めなかった行：${p.errors.length}件`),
            p.errors.length ? el('ul', { class: 'meet-errors' }, p.errors.slice(0, 10).map((e) => el('li', null, `${e.line ? `${e.line}行目：` : ''}${e.why}`))) : null
          )
        : null
    );
  }

  // ③ 候補：「おすすめを探す」（会議時間から最大5件）／「時間を決めて探す」（12/12〜 希望の時間帯で空いている日）
  function candidateCard(plan) {
    const names = (ids) => ids.map((id) => (K.storage.getStaffMember(id) || { name: '?' }).name).join('・');
    const n = plan.staffIds.length;
    const slotMode = view.mode === 'slot';
    const modes = el(
      'div',
      { class: 'segment segment--compact meet-modes', role: 'tablist', 'aria-label': '探し方' },
      [['auto', 'おすすめを探す'], ['slot', '時間を決めて探す']].map(([k, t]) => el('button', { type: 'button', role: 'tab', class: `segment__btn${(view.mode || 'auto') === k ? ' is-selected' : ''}`, 'aria-selected': String((view.mode || 'auto') === k), onclick: () => { view.mode = k; view.picked = null; K.app.rerender(); } }, t))
    );
    let slotBox = null;
    if (slotMode) {
      if (!view.slot) view.slot = { start: plan.windowStart || '13:00', end: U.fromMinutes(Math.min(24 * 60, U.toMinutes(plan.windowStart || '13:00') + (plan.durationMin || 60))) };
      const ss = U.timeSelect({ id: 'meet-ss', value: view.slot.start, from: 6 * 60, to: 23 * 60 + 30, step: 30, onchange: (e) => { view.slot.start = e.target.value; view.picked = null; K.app.rerender(); } });
      const se = U.timeSelect({ id: 'meet-se', value: view.slot.end, from: 6 * 60 + 30, to: 24 * 60, step: 30, onchange: (e) => { view.slot.end = e.target.value; view.picked = null; K.app.rerender(); } });
      slotBox = el('div', { class: 'field' }, el('span', { class: 'field__label' }, '希望の時間帯'), el('div', { class: 'meet-window' }, ss, el('span', null, '〜'), se));
    }
    let body;
    if (n < 2) body = el('p', { class: 'meet-empty' }, '対象の人を2人以上選んでください。');
    else if (!slotMode && !plan.durationMin) body = el('p', { class: 'meet-empty' }, '会議時間が選ばれていません。①で会議時間を選んで保存してください（「時間を決めて探す」なら、会議時間がなくても探せます）。');
    else if (slotMode && !(view.slot.start < view.slot.end)) body = el('p', { class: 'meet-empty' }, '終わりの時刻は、始まりより後にしてください。');
    else {
      const stores = K.storage.getStores();
      const isClosed = (date) => plan.staffIds.every((id) => {
        const m = K.storage.getStaffMember(id);
        const s = m && stores.find((x) => x.id === m.storeId);
        return s ? K.calc.isStoreClosed(s, date) : false;
      });
      const common = { month: view.month, staffIds: plan.staffIds, busy: plan.busy || [], dayOf: K.meeting.dayOfFromShifts(), isClosed };
      const list = slotMode
        ? K.meeting.daysForSlot({ ...common, start: view.slot.start, end: view.slot.end })
        : K.meeting.candidates({ ...common, durationMin: plan.durationMin, window: { start: plan.windowStart, end: plan.windowEnd } });
      const full = list.filter((c) => c.all);
      const same = (a, b) => a && b && a.date === b.date && a.start === b.start && a.end === b.end;
      if (!list.length) body = el('p', { class: 'meet-empty' }, `${n}人全員が参加できる${slotMode ? '日' : '候補'}はありません。（${monthLabel(view.month)}のシフトに、全員が通常勤務の日があるかも確かめてください）`);
      else {
        if (!view.picked || !list.some((c) => same(c, view.picked))) view.picked = full[0] || null;
        const confirm = () => {
          const c = view.picked;
          if (!c) return;
          const ids = c.all ? plan.staffIds : plan.staffIds.filter((id) => !c.missing.includes(id));
          if (!window.confirm(`次の内容で、社用予定「会議・ミーティング」を登録します。\n\n日時：${md(c.date)} ${U.formatTime(c.start)}〜${U.formatTime(c.end)}\n対象：${names(ids)}（${ids.length}人）\n\nよろしいですか？`)) return;
          try {
            const r = K.storage.confirmMeeting(view.month, { date: c.date, start: c.start, end: c.end, staffIds: ids }, who());
            K.app.toast(r.skipped.length ? `${r.added.length}人に登録しました（${names(r.skipped)}はもう入っていたので、そのまま）。` : `${r.added.length}人の社用予定に「会議・ミーティング」を登録しました。`);
          } catch (err) {
            K.app.toast(err.message);
            return;
          }
          K.app.rerender();
        };
        const head = slotMode ? ['', '日付', '時間', '参加', '全員'] : ['', '順位', '日付', '時間', '参加', '全員'];
        body = el(
          'div',
          null,
          full.length ? (slotMode ? el('p', { class: 'meet-status is-ok' }, `この時間帯に${n}人全員が空いている日：${full.length}日`) : null) : el('p', { class: 'meet-empty' }, `${n}人全員が参加できる${slotMode ? '日' : '候補'}はありません。1人欠ける${slotMode ? '日' : '候補'}を出します。`),
          el(
            'div',
            { class: 'meet-scroll' },
            el(
              'table',
              { class: 'meet-table' },
              el('thead', null, el('tr', null, head.map((h) => el('th', null, h)))),
              el(
                'tbody',
                null,
                list.map((c) =>
                  el(
                    'tr',
                    { class: `${!slotMode && c.rank === 1 && c.all ? 'is-best' : ''}${same(c, view.picked) ? ' is-picked' : ''}` },
                    el('td', null, el('input', { type: 'radio', name: 'meet-pick', 'aria-label': `${md(c.date)} ${c.start}`, checked: Boolean(same(c, view.picked)), onchange: () => { view.picked = c; K.app.rerender(); } })),
                    slotMode ? null : el('td', null, `${c.rank}${c.rank === 1 && c.all ? ' おすすめ' : ''}`),
                    el('td', null, md(c.date)),
                    el('td', { class: 'tnum' }, `${U.formatTime(c.start)}〜${U.formatTime(c.end)}`),
                    el('td', null, `${c.count}人`),
                    el('td', null, c.all ? el('span', { class: 'meet-ok' }, 'そろう') : el('span', { class: 'meet-ng' }, `${names(c.missing)}さんが不在`))
                  )
                )
              )
            )
          ),
          el('p', { class: 'hint hint--left' }, slotMode ? '選んだ時間帯に、全員が通常勤務で、休憩・社用の予定・取り込んだ予約が入っていない日を出します（全員そろう日 → 日付順）。' : '順位：全員そろう → 前後の空きが長い（余裕がある）→ 日付が早い。シフト（通常勤務の日だけ）・休憩・社用の予定・取り込んだ予約・会議にしてよい時間帯から計算しています。'),
          el('div', { class: 'meet-actions' }, el('button', { type: 'button', class: 'btn btn--ghost', onclick: () => { K.storage.markMeetingRun(view.month); K.app.toast('調べ直しました。'); K.app.rerender(); } }, '再調査'), el('button', { type: 'button', class: 'btn btn--primary', disabled: !view.picked, onclick: confirm }, view.picked ? `${md(view.picked.date)} ${U.formatTime(view.picked.start)}で確定する` : '候補を選んでください')),
          // 12/13〜 代表（決める人）に送る：出ている候補をそのまま送る。代表が幹部の画面で決める
          plan.deciderEmail ? el('div', { class: 'meet-actions' }, el('button', { type: 'button', class: 'btn btn--primary meet-send', onclick: () => sendOffer(plan, list) }, `この候補（${Math.min(list.length, 10)}件）を代表に送る`)) : null
        );
      }
    }
    return el('section', { class: 'card meet-card' }, el('h2', { class: 'card__title' }, '③ 会議の候補'), modes, slotBox, body);
  }

  // 12/13〜 代表（決める人）に送る
  function deciderName(email) {
    const m = (K.storage.getManagers ? K.storage.getManagers() : []).find((x) => x.email === email);
    return m ? m.name || m.email : email;
  }
  function sendOffer(plan, list) {
    const items = list.map((c) => ({ ...c, staffIds: c.all ? plan.staffIds : plan.staffIds.filter((id) => !(c.missing || []).includes(id)) }));
    const name = deciderName(plan.deciderEmail);
    if (!window.confirm(`次の候補${Math.min(items.length, 10)}件を、代表（${name}さん）に送ります。\n代表が幹部の画面で日を決めると、この画面を開いたときに全員の社用予定に登録されます。\n\nよろしいですか？`)) return;
    let saved;
    try {
      saved = K.storage.sendMeetingOffer(view.month, items, who());
    } catch (err) {
      K.app.toast(err.message);
      return;
    }
    // 代表にお知らせ（共有モードのとき。届かなくても、候補は送ってある）
    if (K.notify && K.notify.make && K.storage.isCloud()) {
      const first = saved.offer.items[0];
      K.notify.send([
        K.notify.make(K.notify.noticeId('meet', `${saved.id}|${saved.offer.sentAt}`, plan.deciderEmail), {
          to: plan.deciderEmail,
          storeId: '',
          kind: 'announcement',
          title: `会議の候補が届きました（${Number(view.month.slice(5))}月）`,
          body: `${saved.offer.items.length}件の候補から、会議の日を決めてください（幹部の画面のいちばん上）。いちばんの候補：${md(first.date)} ${U.formatTime(first.start)}〜${U.formatTime(first.end)}`,
        }),
      ]);
    }
    K.app.toast(`代表（${name}さん）に候補を送りました。`);
    K.app.rerender();
  }
  function deciderCard(plan) {
    const managers = K.storage.getManagers ? K.storage.getManagers() : [];
    const sel = el(
      'select',
      { id: 'meet-decider', class: 'field__input', onchange: () => { try { K.storage.setMeetingDecider(view.month, sel.value); K.app.toast(sel.value ? `決める人を${deciderName(sel.value)}さんにしました。` : '決める人を外しました。'); } catch (err) { K.app.toast(err.message); } K.app.rerender(); } },
      el('option', { value: '' }, '選んでください（管理者が確定する）'),
      managers.map((m) => el('option', { value: m.email, selected: plan.deciderEmail === m.email }, m.name || m.email))
    );
    const offer = plan.offer;
    const decision = K.storage.getMeetingDecision(view.month);
    const applied = plan.applied;
    const names = (ids) => ids.map((id) => (K.storage.getStaffMember(id) || { name: '?' }).name).join('・');
    let status = null;
    if (applied && applied.ok) status = el('p', { class: 'meet-status is-ok' }, `代表が ${md(applied.date)} ${U.formatTime(applied.start)}〜${U.formatTime(applied.end)} に決めました → ${applied.added}人の社用予定に登録済み${applied.skipped ? `（${applied.skipped}人はもう入っていた）` : ''}`);
    else if (applied && !applied.ok)
      status = el(
        'div',
        { class: 'meet-status-box' },
        el('p', { class: 'form-error' }, `代表が ${md(applied.date)} ${U.formatTime(applied.start)}〜${U.formatTime(applied.end)} に決めましたが、登録できませんでした：${applied.error}`),
        el('button', { type: 'button', class: 'btn btn--ghost', onclick: () => { const r = K.storage.retryMeetingDecision(view.month); K.app.toast(r && r.ok ? '登録しました。' : `登録できませんでした：${r ? r.error : ''}`); K.app.rerender(); } }, 'もう一度登録する')
      );
    else if (decision && offer) status = el('p', { class: 'meet-status' }, `代表が ${md(decision.date)} ${U.formatTime(decision.start)} に決めました（登録しています）`);
    else if (offer) status = el('p', { class: 'meet-status is-wait' }, `代表の返事待ち（${fmtAt(offer.sentAt)} に送った・${offer.items.length}件）`);
    return el(
      'section',
      { class: 'card meet-card' },
      el('h2', { class: 'card__title' }, '決める人（代表）'),
      el('p', { class: 'hint hint--left' }, '選んだ幹部の画面のいちばん上に、送った候補が出ます。代表が日を決めると、この画面を開いたときに全員の社用予定に登録されます。選ばないときは、③で管理者が確定します。'),
      managers.length ? sel : el('p', { class: 'meet-empty' }, '幹部が登録されていません（設定 › スタッフ で幹部を登録できます）。'),
      status,
      offer ? el('details', { class: 'meet-offer' }, el('summary', null, '送った候補を見る'), el('ul', { class: 'meet-history' }, offer.items.map((c) => el('li', null, `${md(c.date)} ${U.formatTime(c.start)}〜${U.formatTime(c.end)}　${c.count}人（${names(c.staffIds)}）`)))) : null
    );
  }

  function historyCard(plan) {
    const names = (ids) => ids.map((id) => (K.storage.getStaffMember(id) || { name: '?' }).name).join('・');
    return el(
      'section',
      { class: 'card meet-card' },
      el('h2', { class: 'card__title' }, '④ 履歴'),
      el('p', { class: 'meet-status' }, `最後に調べた日時：${fmtAt(plan.runAt)}　予約を取り込んだ日時：${fmtAt(plan.importedAt)}`),
      plan.history && plan.history.length
        ? el('ul', { class: 'meet-history' }, plan.history.map((h) => el('li', null, `${fmtAt(h.at)}　${md(h.date)} ${U.formatTime(h.start)}〜${U.formatTime(h.end)}　${names(h.staffIds)}（登録 ${h.added}人）`)))
        : el('p', { class: 'meet-empty' }, 'まだ確定した会議はありません。')
    );
  }

  function render(container) {
    if (!view.month) view.month = nextMonth();
    const plan = K.storage.getMeetingPlan(view.month);
    container.append(el('p', { class: 'hint hint--left' }, '幹部などが全員そろう会議の日時を探します。確定すると、全員のシフトに社用予定「会議・ミーティング」が入ります（その時間は予約可能な人数に数えません）。'), settingsCard(plan));
    if (!plan) return;
    container.append(importCard(plan), candidateCard(plan), deciderCard(plan), historyCard(plan));
  }

  K.settingsViews = K.settingsViews || {};
  K.settingsViews.meeting = { render };
})();
