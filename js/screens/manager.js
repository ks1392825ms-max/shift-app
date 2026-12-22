// 幹部の画面（共有モードで、幹部として登録された人＝managers/{メール} があるとき）
// ・担当店舗の希望休・有給の申請を一覧で見て、受付期間（オーナーが選ぶ。初めは25日〜月末・翌月分）だけ、承認・却下・申請中に戻すことができる
//   変えられるのは「申請中」のものと、自分が判断したものだけ（自分の申請・ほかの幹部やオーナーが判断したものは変えられない）
// ・担当店舗の判断の履歴を見る
// ・担当店舗の確定・公開済みのシフト（公開用の写し）を見る（作成中のシフト・担当外の店舗は読めない）
// 読み書きの決まりは Firestore のルールでも強制している（画面のボタンは、その決まりに合わせて出し分けるだけ）
// 11/16〜 形を管理者の画面とそろえた：切り替えは下のタブ、開いたときは確定シフト。
// 12/1〜 v59：確定シフト・有給を「月のカレンダー」に（js/screens/mgr-calendar.js）。下のタブは 確定シフト／有給／勤怠／自分の休み／設定（「カレンダー」のタブの中身は確定シフトへ）
//   確定シフトは、月全体を1画面に収めて表示し、2本指で広げて大きくできる。できること・中身は前と同じ
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;
  const el = U.el;
  const R = () => K.requests;
  const N = () => K.notify;
  const C = () => K.mgrCalendar;

  const ROLE_LABELS = { owner: 'オーナー', manager: '幹部' };
  const STATUS_SHORT = { pending: '申請中', approved: '承認', rejected: '却下', cancelled: '取り消し済み', '': '（新規）' };
  const KIND_LABELS = { wish: '希望休', paid: '有給', change: '変更申請' };

  let view = null;

  function reset(params) {
    view = {
      email: params.email,
      manager: params.manager,
      account: params.account || null,
      loading: true,
      ctx: null, // { stores（担当店舗）, staff（担当店舗のスタッフ）, settings }
      storeId: null,
      month: R().requestWindow().month,
      tab: 'roster', // roster / calendar / attendance / paid / self / settings（11/8〜 幹部が承認するのは有給だけ。希望休は申請したらそのまま確定）（11/16〜 最初は確定シフト）
      self: { mode: 'off', draft: [], bizDate: null, bizKind: 'day', start: '13:00', end: '15:00', what: '', detail: '' },
      data: null, // { wishRequests, wishCounts, paidRequests, quotas, logs }
      message: null,
      pub: null, // { loading, rosters, month, storeId, error }
      att: null, // 11/12〜 集計表用の名簿 { loading, list, error }
      fitState: { mode: 'all', zoom: null, fitZoom: 1 }, // 11/16〜 確定シフトの表の大きさ：all（月全体を1画面）/ width（横幅に合わせる）・広げた倍率
      cal: { date: null, filter: null }, // 12/1〜 カレンダーで選んだ日・上の数字で選んだ種類
      rosterMode: 'cal', // 12/1〜 確定シフトの見せ方：cal（月のカレンダー）/ table（今までの表）
    };
    load();
  }

  function backend() {
    return K.app.cloudBackend();
  }

  function show(ok, text) {
    view.message = { ok, text };
    K.app.rerender();
  }

  async function load() {
    try {
      view.ctx = await backend().loadManagerContext(view.manager);
      if (K.notify) K.notify.setDirectory(view.ctx.staff, view.ctx.stores); // 11/29〜 判断の通知の宛先・お知らせを送る相手
      R().usePeriodSettings(view.ctx.settings); // オーナーが選んだ受付期間
      // 11/24〜 受け付ける月（翌月分／翌々月分）は、設定を読んでから決まる。最初に開く月を、受付中の月にそろえる
      view.month = R().requestWindow().month;
      view.storeId = view.ctx.stores.length ? view.ctx.stores[0].id : null;
      await loadRequests();
      if (K.notify) K.notify.autoRemind(view.ctx.settings); // 11/30〜 締め切りの自動のお知らせ（設定した日だけ・1日1回）
    } catch (err) {
      view.message = { ok: false, text: `読み込めませんでした（${err.message}）` };
    }
    view.loading = false;
    K.app.rerender();
  }

  async function loadRequests() {
    view.data = await backend().loadManagerRequests(view.ctx.stores.map((s) => s.id), view.month);
    // 11/30〜 担当店舗の未提出の人（お知らせの「未提出の人」・締め切りの自動のお知らせに使う）
    if (K.notify) K.notify.setWishStatus(view.month, view.data.wishCounts, view.data.wishRequests);
  }

  async function reload(text) {
    try {
      await loadRequests();
      show(true, text);
    } catch (err) {
      show(false, `読み込めませんでした（${err.message}）`);
    }
  }

  function shortDate(date) {
    return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${U.WEEKDAYS[K.calc.weekdayOf(date)]}）`;
  }

  function stamp(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function staffName(id) {
    const m = view.ctx.staff.find((s) => s.id === id);
    return m ? m.name : '（不明なスタッフ）';
  }

  function decidedText(r) {
    if (!r.decidedBy) return null;
    const who = r.decidedBy === view.email ? 'あなた' : r.decidedBy;
    return `判断：${ROLE_LABELS[r.decidedRole] || ''} ${who} ${stamp(r.decidedAt)}`.trim();
  }

  // この申請を幹部（自分）が変えられるか：{ ok, why }
  function canChange(r) {
    if (r.status === 'cancelled') return { ok: false, why: '取り消し済み' };
    if (r.reflectedAt) return { ok: false, why: 'シフト表に反映済み' };
    if (view.account && view.account.staffIds.includes(r.staffId)) return { ok: false, why: R().isSelfWish(r, view.email) ? '自分で登録（確定）' : '自分の申請（オーナーが判断します）' };
    const w = R().requestWindow();
    if (!w.open || r.month !== w.month) return { ok: false, why: '受付期間外のため、変更はオーナーだけです' };
    if (r.status === 'pending') return { ok: true };
    if (r.decidedRole === 'manager' && r.decidedBy === view.email) return { ok: true };
    return { ok: false, why: r.decidedRole === 'owner' ? 'オーナーが判断済み（変更できません）' : 'ほかの幹部が判断済み（変更できません）' };
  }

  function decideButtons(kind, r) {
    const c = canChange(r);
    if (!c.ok) return [el('span', { class: 'req-decision__by' }, c.why)];
    const act = (status, label) =>
      el(
        'button',
        {
          type: 'button',
          class: `btn ${status === 'approved' ? 'btn--primary' : status === 'rejected' ? 'btn--ghost' : 'text-btn'} mgr-decide mgr-decide--${status}`,
          onclick: async () => {
            let reason = '';
            if (status === 'rejected') {
              reason = window.prompt('非承認の理由を入れてください（50文字以内・スタッフにも表示されます）', '');
              if (reason === null) return;
            }
            try {
              await R().decide(kind, r, { status, reason, email: view.email, role: 'manager' });
              const done = { approved: '承認しました。', rejected: '非承認にしました。', pending: '申請中に戻しました。' }[status];
              await reload(`${staffName(r.staffId)}さんの${shortDate(r.date)}を${done}`);
            } catch (err) {
              show(false, err.code === 'permission-denied' ? 'この申請は変更できません（担当外・自分の申請・ほかの人の判断・受付期間外のいずれか）。画面を読み込み直してください。' : err.message);
            }
          },
        },
        label
      );
    return [
      r.status !== 'approved' ? act('approved', '承認') : null,
      r.status !== 'rejected' ? act('rejected', '非承認') : null,
      r.status !== 'pending' ? act('pending', '判断を戻す') : null,
    ].filter(Boolean);
  }

  function decisionItem(kind, r) {
    return el(
      'li',
      { class: 'req-holiday-item req-decision', 'data-id': r.id },
      el('span', null, shortDate(r.date)),
      r.originalDate ? el('span', { class: 'detail-item__note' }, `（${shortDate(r.originalDate)}から変更）`) : null,
      el('span', { class: `req-status req-status--${r.status}` }, R().STATUS_LABELS[r.status] || r.status),
      decidedText(r) ? el('span', { class: 'req-decision__by' }, decidedText(r)) : null,
      ...decideButtons(kind, r),
      r.note ? el('span', { class: 'detail-item__note' }, `備考：${r.note}`) : null,
      r.status === 'rejected' && r.reason ? el('span', { class: 'req-reason' }, `却下の理由：${r.reason}`) : null
    );
  }

  // ---- 部品 ----
  function monthNav() {
    const move = async (delta) => {
      const [y, m] = view.month.split('-').map(Number);
      const d = new Date(y, m - 1 + delta, 1);
      view.month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      view.message = null;
      view.cal = { date: null, filter: null };
      await reload('');
      view.message = null;
      K.app.rerender();
    };
    return el(
      'div',
      { class: 'month-nav' },
      el('button', { type: 'button', class: 'icon-btn icon-btn--round', 'aria-label': '前の月', onclick: () => move(-1) }, '◀'),
      el('h2', { class: 'month-nav__label' }, R().monthLabel(view.month)),
      el('button', { type: 'button', class: 'icon-btn icon-btn--round', 'aria-label': '次の月', onclick: () => move(1) }, '▶')
    );
  }

  // 下のタブ（11/16〜 管理者の画面と同じ形・同じ場所）。有給の判断待ちは、タブに件数
  // 12/1〜 「カレンダー」のタブはなくした（休み・社用は、確定シフトのカレンダーで日を押すと出る）
  const TABS = [
    ['roster', '▦', '確定シフト'],
    ['paid', '✉', '有給'],
    ['attendance', '◷', '勤怠'],
    ['self', '☖', '自分の休み'],
    ['settings', '⚙', '設定'],
  ];

  function go(key) {
    if (K.notify && (key === 'roster' || key === 'self')) K.notify.markGroupRead(key === 'roster' ? 'roster' : 'requests'); // 11/29〜 開いたタブの通知は既読に
    view.tab = key;
    view.message = null;
    view.cal = { date: null, filter: null };
    if (key === 'roster' && !view.pub) loadPublished();
    K.app.rerender();
    window.scrollTo(0, 0);
  }

  function nav() {
    const pend = (list) => (list || []).filter((r) => r.status === 'pending').length;
    const n = pend(view.data.paidRequests) + pend(view.data.changeRequests);
    if (K.notify && K.notify.setTodoCount) K.notify.setTodoCount(n); // 12/1〜 v62 判断待ちの数を、アイコンの数字にも
    return el(
      'nav',
      { class: 'bottom-nav mgr-nav', 'aria-label': '幹部の画面の切り替え' },
      el(
        'div',
        { class: 'bottom-nav__inner' },
        TABS.filter(([key]) => key !== 'self' || view.account).map(([key, icon, label]) =>
          el(
            'button',
            {
              type: 'button',
              class: `bottom-nav__btn${view.tab === key ? ' is-active' : ''}`,
              'data-tab': key,
              'data-notify-group': key === 'roster' ? 'roster' : key === 'self' ? 'requests' : null, // 11/29〜 未読の通知の赤い点
              'aria-current': view.tab === key ? 'page' : null,
              onclick: () => go(key),
            },
            el('span', { class: 'bottom-nav__icon', 'aria-hidden': 'true' }, icon),
            label,
            key === 'paid' && n ? el('span', { class: 'mgr-nav__badge', 'aria-label': `判断待ち${n}件` }, String(n)) : null
          )
        )
      )
    );
  }

  // ---- 希望休（スタッフ別） ----
  function wishView() {
    const staff = view.ctx.staff.filter((m) => m.storeId === view.storeId && m.active !== false);
    if (!staff.length) return el('p', { class: 'empty-row' }, 'この店舗のスタッフがいません。');
    const rows = staff.map((m) => {
      const list = view.data.wishRequests.filter((w) => w.staffId === m.id).sort((a, b) => a.date.localeCompare(b.date));
      const counted = view.data.wishCounts.some((c) => c.staffId === m.id);
      const quota = view.data.quotas.find((q) => q.staffId === m.id);
      const limit = R().limitFor(view.ctx.settings, quota);
      return el(
        'tr',
        null,
        el('th', { scope: 'row', class: 'is-left' }, m.name, m.title ? el('span', { class: 'title-badge' }, ` ${m.title}`) : null),
        el(
          'td',
          { class: 'is-left' },
          list.length ? el('ul', { class: 'req-holiday-list' }, list.map((w) => decisionItem('wish', w))) : counted ? '希望なし' : el('span', { class: 'req-unsent' }, '未提出')
        ),
        el('td', null, `${list.length}／${limit}日`)
      );
    });
    return el(
      'div',
      { class: 'table-wrap' },
      el(
        'table',
        { class: 'data-table req-table' },
        el('thead', null, el('tr', null, el('th', { scope: 'col', class: 'is-left' }, 'スタッフ'), el('th', { scope: 'col', class: 'is-left' }, '希望休と判断'), el('th', { scope: 'col' }, '日数／上限'))),
        el('tbody', null, rows)
      )
    );
  }

  // ---- 日付ごと（見るだけ）：縦に日付、横にスタッフ名と状態 ----
  function daysView() {
    const mine = (list) => (list || []).filter((r) => r.storeId === view.storeId && r.month === view.month);
    return K.dayList.render({
      month: view.month,
      store: view.ctx.stores.find((s) => s.id === view.storeId),
      staff: view.ctx.staff.filter((m) => m.storeId === view.storeId),
      nameOf: staffName,
      wishes: mine(view.data.wishRequests),
      paid: mine(view.data.paidRequests),
      bdays: mine(view.data.businessDays),
    });
  }

  // ---- 有給 ----

  // 「？ 使い方」：押したときだけ、短い説明を出す
  function help(text) {
    return el('details', { class: 'mgr-help' }, el('summary', null, el('span', { class: 'mgr-help__q', 'aria-hidden': 'true' }, '？'), '使い方'), el('p', null, text));
  }

  // 有給のカード：名前・日付・状態・ボタン
  function paidCard(kind, r) {
    return el(
      'li',
      { class: `mgr-card mgr-card--${r.status}`, 'data-id': r.id },
      el(
        'div',
        { class: 'mgr-card__main' },
        el('span', { class: 'mgr-card__name' }, staffName(r.staffId)),
        el('span', { class: 'mgr-card__date' }, kind === 'change' ? R().changeText(r) : shortDate(r.date)),
        el('span', { class: `mgr-chip mgr-chip--${r.status}` }, r.status === 'rejected' ? '非承認' : R().statusText(r))
      ),
      r.note ? el('p', { class: 'mgr-card__note' }, `${kind === 'change' ? '理由' : '備考'}：${r.note}`) : null,
      r.status === 'rejected' && r.reason ? el('p', { class: 'mgr-card__note' }, `非承認の理由：${r.reason}`) : null,
      kind === 'change' && r.status === 'approved' ? el('p', { class: 'mgr-card__note' }, r.reflectedAt ? 'オーナーがシフト表に反映しました。' : 'オーナーの反映待ち') : null,
      el('div', { class: 'mgr-card__actions' }, ...decideButtons(kind, r))
    );
  }

  // 12/1〜 店舗を変える（上のカードの切り替え）：有給・確定シフトの両方
  function setStore(id) {
    view.storeId = id;
    if (view.pub) view.pub.storeId = id;
    view.cal = { date: null, filter: null };
    view.message = null;
    K.app.rerender();
  }

  function storeList() {
    return view.ctx.stores.map((s) => ({ id: s.id, name: s.name }));
  }

  function closedText(store, date) {
    if (!store || !K.calc.isStoreClosed(store, date)) return '';
    return K.calc.closedPeriodOf(store, date) ? '休業' : '定休';
  }

  const PAID_KEYS = { pending: 'pend', approved: 'ok', rejected: 'ng' };
  const PAID_TEXT = { pend: '申請中', ok: '承認', ng: '非承認' };

  function myPaid() {
    return (view.data.paidRequests || []).filter((r) => r.storeId === view.storeId && r.month === view.month && PAID_KEYS[r.status]).sort((a, b) => a.date.localeCompare(b.date));
  }

  // 有給のタブの上のカード：店舗・判断の期限（受付中の月だけ）・申請中／承認済み／非承認の数・希望休の未提出の人
  function paidTop() {
    const w = R().requestWindow();
    const paid = myPaid();
    const count = (st) => paid.filter((r) => r.status === st).length;
    const due = w.open && view.month === w.month ? { label: `有給の判断の期限（${R().monthLabel(w.month)}分）`, date: C().untilLabel(w.closesOn), left: R().daysLeft(w) } : null;
    const closedNote = !w.open ? el('p', { class: 'mgr-top__note' }, `受付期間外です（次の受付：${Number(w.opensOn.slice(5, 7))}月${Number(w.opensOn.slice(8, 10))}日から・${R().monthLabel(w.opensFor)}分）`) : view.month !== w.month ? el('p', { class: 'mgr-top__note' }, `判断できるのは、受付中の${R().monthLabel(w.month)}分だけです`) : null;
    return C().topCard({
      stores: storeList(),
      storeId: view.storeId,
      onStore: setStore,
      due,
      counters: [
        { key: 'pend', label: '申請中', value: count('pending') },
        { key: 'ok', label: '承認済み', value: count('approved') },
        { key: 'ng', label: '非承認', value: count('rejected') },
      ],
      filter: view.cal.filter,
      onFilter: (key) => {
        view.cal.filter = key;
        K.app.rerender();
      },
      extra: el('div', null, closedNote, deadlineLine(w)),
    });
  }

  // その日の希望休（休み）・社用の人（見るだけ）
  function dayOthers(date, wishes, bdays) {
    const rows = [];
    const row = (name, sub, key, label) => rows.push(el('li', { class: 'mgr-day__row' }, el('span', { class: 'mgr-day__name' }, name, sub ? el('span', { class: 'mgr-day__sub' }, sub) : null), el('span', { class: `mgr-chip2 mgr-chip2--${key}` }, label)));
    for (const w of wishes.filter((x) => x.date === date)) row(staffName(w.staffId), '希望休（確定）', 'off', '休み');
    for (const b of bdays.filter((x) => x.date === date)) row(staffName(b.staffId), [b.start && b.end ? `${U.formatTime(b.start)}〜${U.formatTime(b.end)}` : '1日', `${b.what}${b.detail ? ` ${b.detail}` : ''}`].join('・'), 'biz', '社用');
    return rows.length ? el('div', null, el('h4', { class: 'mgr-day__sub-title' }, '休み・社用'), el('ul', { class: 'mgr-day__list' }, rows)) : null;
  }

  function paidView() {
    const store = view.ctx.stores.find((s) => s.id === view.storeId);
    const paid = myPaid();
    const changes = (view.data.changeRequests || []).filter((r) => r.storeId === view.storeId).sort((a, b) => a.date.localeCompare(b.date));
    const waitingChanges = changes.filter((c) => c.status === 'pending');
    const sel = view.cal.date;
    const inMonth = (list) => (list || []).filter((x) => x.storeId === view.storeId && x.month === view.month);
    const wishes = inMonth(view.data.wishRequests).filter((x) => x.status === 'approved');
    const bdays = inMonth(view.data.businessDays).filter((x) => x.status === 'approved');
    const cal = C().calendar({
      month: view.month,
      closed: (date) => closedText(store, date),
      chipsOf: (date) => {
        const out = [];
        for (const key of ['pend', 'ok', 'ng']) {
          const n = paid.filter((r) => r.date === date && PAID_KEYS[r.status] === key).length;
          if (n) out.push({ key, text: `${PAID_TEXT[key]} ${n}` });
        }
        // 前の「カレンダー」のタブと同じく、希望休（休み）と社用も出す（シフトが確定する前でも見られる）
        const off = wishes.filter((x) => x.date === date).length;
        if (off) out.push({ key: 'off', text: `休み ${off}` });
        const biz = bdays.filter((x) => x.date === date).length;
        if (biz) out.push({ key: 'biz', text: `社用 ${biz}` });
        return out;
      },
      selected: sel,
      onSelect: (date) => {
        view.cal.date = date;
        K.app.rerender();
      },
      filter: view.cal.filter,
      legend: [['pend', '有給の申請中＝判断が必要'], ['ok', '有給の承認'], ['ng', '有給の非承認'], ['off', '希望休（休み）'], ['biz', '社用']],
    });
    // 日を押したら、その日の申請（名前・備考・承認／非承認）。押していないときは、判断待ちの一覧
    let detail;
    if (sel) {
      const list = paid.filter((r) => r.date === sel);
      detail = el(
        'section',
        { class: 'mgr-day' },
        el('h3', { class: 'mgr-day__title' }, C().dayTitle(sel)),
        closedText(store, sel) ? el('p', { class: 'mgr-empty' }, `${closedText(store, sel)}の日です。`) : null,
        list.length ? el('ul', { class: 'mgr-cards' }, list.map((r) => paidCard('paid', r))) : el('p', { class: 'mgr-empty' }, 'この日の有給の申請はありません。'),
        dayOthers(sel, wishes, bdays)
      );
    } else {
      const waiting = paid.filter((r) => r.status === 'pending');
      const done = paid.filter((r) => r.status !== 'pending');
      detail = el(
        'section',
        { class: 'mgr-day' },
        el('h3', { class: 'mgr-sec' }, '判断待ち', el('span', { class: 'mgr-sec__n' }, `${waiting.length}件`)),
        waiting.length ? el('ul', { class: 'mgr-cards' }, waiting.map((r) => paidCard('paid', r))) : el('p', { class: 'mgr-empty' }, '✓ 判断待ちの有給はありません'),
        done.length ? el('div', null, el('h3', { class: 'mgr-sec mgr-sec--sub' }, '判断済み', el('span', { class: 'mgr-sec__n' }, `${done.length}件`)), el('ul', { class: 'mgr-cards' }, done.map((r) => paidCard('paid', r)))) : null,
        el('p', { class: 'hint hint--left' }, '日にちを押すと、その日の申請だけが出ます。')
      );
    }
    return el(
      'div',
      { class: 'mgr-paid' },
      cal,
      detail,
      changes.length
        ? el('div', null, el('h3', { class: 'mgr-sec' }, '変更申請', el('span', { class: 'mgr-sec__n' }, `${waitingChanges.length}件 判断待ち`)), el('ul', { class: 'mgr-cards' }, changes.map((c) => paidCard('change', c))))
        : null,
      el('details', { class: 'mgr-log' }, el('summary', null, '判断の履歴を見る'), logView()),
      help(`カレンダーのマスに、その日の有給の申請の数と、希望休（休み）・社用の人数が出ます（黄色の「申請中」が、判断が必要なもの）。日にちを押すと、名前と備考が出て、「承認」か「非承認」にできます（非承認は理由が必要で、スタッフにも表示されます）。上の数字を押すと、その種類がある日だけが濃くなります。判断できるのは受付期間の間・${R().aheadLabel()}（受付中の月）だけです。期間の外の変更はオーナーだけです。希望休は、スタッフが申請したらそのまま確定するので、判断はいりません。`)
    );
  }

  // ---- 自分の休み・社用（幹部がスタッフとしても登録されているとき） ----
  function selfMember() {
    if (!view.account || !view.account.staffIds.length) return null;
    return view.ctx.staff.find((m) => view.account.staffIds.includes(m.id)) || null;
  }

  function selfView() {
    const me = selfMember();
    const w = R().requestWindow();
    if (!me) return el('p', { class: 'mgr-empty' }, 'スタッフとしての登録が見つかりません。オーナーに確認してください。');
    const month = w.month;
    if (view.month !== month) {
      return el('div', { class: 'mgr-self' }, el('p', { class: 'mgr-empty' }, `自分の休み・社用は、受付中の月（${R().monthLabel(month)}）に入れます。`), el('button', { type: 'button', class: 'btn btn--primary btn--block', onclick: async () => { view.month = month; await reload(''); view.message = null; K.app.rerender(); } }, `${R().monthLabel(month)}に切り替える`));
    }
    const store = view.ctx.stores.find((s) => s.id === me.storeId) || view.ctx.stores[0];
    const st = view.self;
    const wishes = (view.data.wishRequests || []).filter((x) => x.staffId === me.id && x.month === month);
    const bdays = (view.data.businessDays || []).filter((x) => x.staffId === me.id && x.month === month);
    const paid = (view.data.paidRequests || []).filter((x) => x.staffId === me.id && x.month === month && x.status !== 'rejected');
    const quota = (view.data.quotas || []).find((q) => q.staffId === me.id && q.month === month);
    const limit = R().limitFor(view.ctx.settings, quota);
    const used = wishes.length;
    const left = Math.max(0, limit - used - st.draft.length);
    const editable = w.open;
    const say = (ok, text) => { view.message = { ok, text }; K.app.rerender(); };
    const onDay = (date) => {
      if (!editable) return say(false, `今は受付期間外です。${R().closedText(w)}`);
      const err = R().checkDate(store, month, date);
      if (err) return say(false, err);
      if (wishes.some((x) => x.date === date)) return say(false, 'この日は休みを登録済みです（取り消すときは、下の一覧の「取り消す」）。');
      if (bdays.some((x) => x.date === date)) return say(false, 'この日は社用を登録済みです（取り消すときは、下の一覧の「取り消す」）。');
      if (paid.some((x) => x.date === date)) return say(false, 'この日は有給を申請しています。');
      view.message = null;
      if (st.mode === 'off') {
        if (st.draft.includes(date)) st.draft = st.draft.filter((d) => d !== date);
        else if (left <= 0) return say(false, R().limitMessage(limit));
        else st.draft = [...st.draft, date].sort();
      } else {
        st.bizDate = st.bizDate === date ? null : date;
      }
      K.app.rerender();
    };
    // 自分のカレンダー
    const dates = K.calc.monthDates(month);
    const lead = K.calc.weekdayOf(dates[0]);
    const cells = [];
    for (let i = 0; i < lead; i++) cells.push(el('div', { class: 'cal__cell is-empty', 'aria-hidden': 'true' }));
    for (const date of dates) {
      const wd = K.calc.weekdayOf(date);
      const closed = K.calc.isStoreClosed(store, date);
      const b = bdays.find((x) => x.date === date);
      const mark = wishes.some((x) => x.date === date)
        ? ['off', '休み']
        : b
          ? ['biz', b.start ? `社 ${Number(b.start.slice(0, 2))}-${Number(b.end.slice(0, 2))}` : '社用']
          : paid.some((x) => x.date === date)
            ? ['paid', '有給']
            : st.draft.includes(date)
              ? ['draft', '選択']
              : st.bizDate === date
                ? ['draft', '社用?']
                : null;
      cells.push(
        el(
          'button',
          { type: 'button', class: `cal__cell self-cell${wd === 6 ? ' is-sat' : ''}${wd === 0 || K.holidays.holidayName(date) ? ' is-sun' : ''}${closed ? ' is-closed' : ''}${mark ? ` has-${mark[0]}` : ''}${editable ? '' : ' is-locked'}`, 'data-date': date, onclick: () => onDay(date) },
          el('span', { class: 'cal__day' }, String(Number(date.slice(8, 10)))),
          closed ? el('span', { class: 'cal__closed' }, '定休') : mark ? el('span', { class: `self-mark self-mark--${mark[0]}` }, mark[1]) : null
        )
      );
    }
    const run = async (fn, done) => {
      try {
        await fn();
        st.draft = [];
        st.bizDate = null;
        await reload(done);
      } catch (err) {
        say(false, err.message);
      }
    };
    // 社用の入力（日を選んだとき）
    let bizForm = null;
    if (st.mode === 'biz' && st.bizDate) {
      const whatSel = el('select', { class: 'field__input', id: 'self-what', onchange: (e) => (st.what = e.currentTarget.value) }, el('option', { value: '' }, '内容を選ぶ'), K.records.BUSINESS_WHATS.map((x) => el('option', { value: x, selected: st.what === x }, x)));
      const detail = el('input', { class: 'field__input', id: 'self-detail', maxlength: '30', placeholder: '詳細（なくてもよい）', value: st.detail, oninput: (e) => (st.detail = e.currentTarget.value) });
      const kind = el(
        'div',
        { class: 'segment segment--compact self-kind', role: 'group', 'aria-label': '社用の長さ' },
        [['day', '1日まるごと'], ['time', '時間で入れる']].map(([k, t]) => el('button', { type: 'button', class: `segment__btn${st.bizKind === k ? ' is-selected' : ''}`, 'aria-pressed': String(st.bizKind === k), onclick: () => { st.bizKind = k; K.app.rerender(); } }, t))
      );
      bizForm = el(
        'div',
        { class: 'self-form' },
        el('p', { class: 'self-form__head' }, `${shortDate(st.bizDate)}の社用`),
        kind,
        st.bizKind === 'time'
          ? el('div', { class: 'self-times' }, K.wheel.button({ value: st.start, from: '06:00', to: '23:30', step: 30, label: '開始', onchange: (v) => (st.start = v) }), el('span', null, '〜'), K.wheel.button({ value: st.end, from: '06:30', to: '23:30', step: 30, label: '終了', onchange: (v) => (st.end = v) }))
          : null,
        whatSel,
        detail,
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn--primary btn--block',
            onclick: () => {
              if (!st.what) return say(false, '社用の内容を選んでください。');
              const timed = st.bizKind === 'time';
              return run(() => R().registerBusinessDay({ staffId: me.id, storeId: me.storeId, date: st.bizDate, what: st.what, detail: st.detail, store, email: view.email, existing: bdays, wishes, paid, start: timed ? st.start : undefined, end: timed ? st.end : undefined }), `${shortDate(st.bizDate)}に社用を登録しました（確定）。`);
            },
          },
          '社用を登録（その場で確定）'
        )
      );
    }
    // 登録済みの一覧（取り消せる）
    const items = [
      ...wishes.map((x) => ({ date: x.date, text: '休み', fn: () => R().removeSelfWish(x, { email: view.email }), can: R().isSelfWish(x, view.email) })),
      ...bdays.map((x) => ({ date: x.date, text: `社用${x.start ? `（${U.formatTime(x.start)}〜${U.formatTime(x.end)}）` : '（1日）'} ${x.what}${x.detail ? ` ${x.detail}` : ''}`, fn: () => R().removeBusinessDay(x), can: true })),
      ...paid.map((x) => ({ date: x.date, text: `有給（${R().statusText(x)}・オーナーが承認）`, fn: null, can: false })),
    ].sort((a, b) => a.date.localeCompare(b.date));
    return el(
      'div',
      { class: 'mgr-self' },
      el('div', { class: 'segment self-mode', role: 'group', 'aria-label': '入れるもの' }, [['off', '休み'], ['biz', '社用']].map(([k, t]) => el('button', { type: 'button', class: `segment__btn${st.mode === k ? ' is-selected' : ''}`, 'aria-pressed': String(st.mode === k), onclick: () => { st.mode = k; st.draft = []; st.bizDate = null; view.message = null; K.app.rerender(); } }, t))),
      el('p', { class: 'self-guide' }, editable ? (st.mode === 'off' ? `休みにする日を押す（あと${left}日）` : '社用の日を押す') : `受付期間外です（${R().closedText(w)}）`),
      el('div', { class: `cal self-cal${editable ? '' : ' is-locked'}` }, ['日', '月', '火', '水', '木', '金', '土'].map((d, i) => el('div', { class: `cal__wd${i === 0 ? ' is-sun' : i === 6 ? ' is-sat' : ''}`, 'aria-hidden': 'true' }, d)), cells),
      st.mode === 'off' && editable
        ? el('button', { type: 'button', class: 'btn btn--primary btn--block self-send', disabled: !st.draft.length, onclick: () => run(() => R().saveSelfWishes({ staffId: me.id, storeId: me.storeId, month, draft: st.draft, saved: wishes, limit, store, email: view.email }), `休みを${st.draft.length}日登録しました（確定）。`) }, st.draft.length ? `休みを登録（${st.draft.length}日・その場で確定）` : '日を選んでください')
        : null,
      bizForm,
      el('h3', { class: 'mgr-sec' }, `${R().monthLabel(month)}の自分の予定`),
      items.length
        ? el('ul', { class: 'mgr-cards' }, items.map((x) => el('li', { class: 'mgr-card' }, el('div', { class: 'mgr-card__main' }, el('span', { class: 'mgr-card__date' }, shortDate(x.date)), el('span', { class: 'mgr-card__name' }, x.text)), x.can && editable ? el('div', { class: 'mgr-card__actions' }, el('button', { type: 'button', class: 'text-btn', onclick: () => run(x.fn, `${shortDate(x.date)}を取り消しました。`) }, '取り消す')) : null)))
        : el('p', { class: 'mgr-empty' }, 'まだ登録していません'),
      help('「休み」は日を押して「休みを登録」。「社用」は日を押して、1日まるごとか時間（開始・終了を押すと、くるくる回して選べます）を選び、内容を選んで「社用を登録」。どちらも、入れるとその場で確定します。受付期間の間は「取り消す」で取り消せます。有給はオーナーが承認します。')
    );
  }

  // ---- 変更申請（担当店舗。判断だけ。シフト表への反映はオーナー） ----
  function changeView() {
    const list = (view.data.changeRequests || []).filter((c) => c.storeId === view.storeId).sort((a, b) => a.date.localeCompare(b.date));
    const head = el('p', { class: 'hint hint--left' }, '承認済みの希望休・有給の取り消し・日付の変更の申請です。承認すると、オーナーがシフト表に反映します。');
    if (!list.length) return el('div', null, head, el('p', { class: 'empty-row' }, `${R().monthLabel(view.month)}の変更申請はありません。`));
    return el(
      'div',
      null,
      head,
      el(
        'ul',
        { class: 'req-log-list' },
        list.map((c) =>
          el(
            'li',
            { class: 'req-log-item' },
            el('strong', null, staffName(c.staffId)),
            el(
              'ul',
              { class: 'req-holiday-list' },
              el(
                'li',
                { class: 'req-holiday-item req-decision', 'data-id': c.id },
                el('span', null, R().changeText(c)),
                el('span', { class: `req-status req-status--${c.status}` }, R().STATUS_LABELS[c.status] || c.status),
                decidedText(c) ? el('span', { class: 'req-decision__by' }, decidedText(c)) : null,
                ...decideButtons('change', c),
                c.note ? el('span', { class: 'detail-item__note' }, `理由：${c.note}`) : null,
                c.status === 'rejected' && c.reason ? el('span', { class: 'req-reason' }, `却下の理由：${c.reason}`) : null,
                c.status === 'approved' ? el('span', { class: 'req-reason' }, c.reflectedAt ? 'オーナーがシフト表に反映しました。' : 'オーナーの反映待ち') : null
              )
            )
          )
        )
      )
    );
  }

  // ---- 判断の履歴 ----
  function logView() {
    const logs = view.data.logs.filter((l) => l.storeId === view.storeId).sort((a, b) => (b.at || '').localeCompare(a.at || ''));
    if (!logs.length) return el('p', { class: 'empty-row' }, `${R().monthLabel(view.month)}の判断の履歴はありません。`);
    return el(
      'ul',
      { class: 'req-log-list' },
      logs.map((l) =>
        el(
          'li',
          { class: 'req-log-item' },
          el('span', { class: 'req-log-item__time' }, stamp(l.at)),
          ' ',
          `${staffName(l.staffId)}　${KIND_LABELS[l.kind] || ''} ${l.date ? shortDate(l.date) : ''}　${l.from === l.to ? l.note || '変更' : `${STATUS_SHORT[l.from] || l.from} → ${STATUS_SHORT[l.to] || l.to}`}`,
          el('span', { class: 'req-decision__by' }, `　${ROLE_LABELS[l.role] || ''} ${l.by === view.email ? 'あなた' : l.by}`),
          l.reason ? el('span', { class: 'req-reason' }, `理由：${l.reason}`) : null
        )
      )
    );
  }

  // ---- 確定シフト（担当店舗・確定済みの写しだけ） ----
  function rosterMonths() {
    const thisMonth = R().todayJst().slice(0, 7);
    return [thisMonth, R().nextMonthOf(thisMonth)];
  }

  async function loadPublished() {
    view.pub = { loading: true, rosters: [], month: null, storeId: null, error: null };
    K.app.rerender();
    try {
      const months = rosterMonths();
      const rosters = await backend().loadManagerPublishedRosters(view.ctx.stores.map((s) => s.id), months);
      let first = months.find((m) => rosters.some((r) => r.month === m)) || months[0];
      let firstStore = (rosters.find((r) => r.month === first) || {}).storeId || null;
      // 11/29〜 通知から開いたときは、その店舗・月を出す
      const want = view.wantPub;
      view.wantPub = null;
      if (want && rosters.some((r) => r.month === want.month && (!want.storeId || r.storeId === want.storeId))) {
        first = want.month;
        firstStore = want.storeId || (rosters.find((r) => r.month === first) || {}).storeId || null;
      }
      view.pub = { loading: false, rosters, month: first, storeId: firstStore, error: null };
    } catch (err) {
      view.pub = { loading: false, rosters: [], month: null, storeId: null, error: `確定シフトを読み込めませんでした（${err.message}）` };
    }
    K.app.rerender();
  }

  // 確定シフトの表：管理者のシフト表と同じ見た目（見るだけ・押しても何も変わらない）
  // 中身は公開用の写しだけ（勤務パターンの色は写しにないので、勤務のマスは1色）
  const PUB_WORK_COLOR = '#64748b';
  // 「9:00〜18:00」→「9-18」（分があるときは「9:30-18」）。管理者のシフト表のマスと同じくらいの幅にする
  function shortRange(t) {
    return String(t || '').replace(/:00/g, '').replace('〜', '-');
  }

  function pubCell(cell, closed) {
    if (!cell) return closed ? { cls: 'cell--closed', text: '定休', label: '定休日' } : { cls: 'cell--blank', text: '', label: '空欄' };
    if (cell.k === 'work') return { cls: `cell--work${cell.e ? ' has-event' : ''}`, text: cell.e ? [el('span', { class: 'cell__main' }, shortRange(cell.t)), el('span', { class: 'cell__event', 'aria-hidden': 'true' }, cell.e)] : shortRange(cell.t), label: `勤務 ${cell.t}${cell.e ? `（${cell.e}）` : ''}` };
    if (cell.k === 'business') return { cls: 'cell--business', text: [el('span', { class: 'cell__tag' }, '社'), shortRange(cell.t)], label: `社用 ${cell.t}` };
    if (cell.k === 'closed') return { cls: 'cell--closed', text: cell.t || '定休', label: cell.t === '休業' ? '臨時休業' : '定休日' };
    if (cell.k === 'off') return { cls: 'cell--off', text: '休', label: '休み' };
    return { cls: 'cell--blank', text: '', label: '空欄' };
  }

  function pubRoster(roster) {
    const today = U.todayStr();
    const head = el(
      'thead',
      null,
      el(
        'tr',
        null,
        el('th', { class: 'roster__corner', scope: 'col' }, '日付'),
        roster.staff.map((m) =>
          el(
            'th',
            { class: 'roster__staff', scope: 'col' },
            el('span', { class: 'roster__staff-name' }, m.name),
            el(
              'span',
              { class: 'roster__staff-meta' },
              m.role ? el('span', { class: `role-badge role-badge--${m.role === 'St' ? 'stylist' : 'assistant'}` }, m.role) : null,
              m.title ? el('span', { class: 'roster__staff-title' }, m.title) : null
            )
          )
        ),
        el('th', { class: 'roster__count roster__count--st roster__count-head', scope: 'col', title: 'スタイリスト' }, 'St'),
        el('th', { class: 'roster__count roster__count--as roster__count-head', scope: 'col', title: 'アシスタント' }, 'As'),
        el('th', { class: 'roster__count roster__count--total roster__count-head', scope: 'col', title: '合計' }, '計')
      )
    );
    const rows = roster.days.map((d) => {
      const w = K.calc.weekdayOf(d.date);
      const closedAll = Boolean(d.closed);
      const classes = ['roster__row'];
      if (w === 0 || d.holiday) classes.push('is-sun');
      if (w === 6 && !d.holiday) classes.push('is-sat');
      if (closedAll) classes.push('is-closed');
      if (d.date === today) classes.push('is-today');
      // 出勤の人数（勤務のマスだけ。社用・休みは数えない）
      let st = 0;
      let as = 0;
      for (const m of roster.staff) {
        const c = d.cells[m.id];
        if (!c || c.k !== 'work') continue;
        if (m.role === 'St') st++;
        else if (m.role === 'As') as++;
      }
      const closedTag = closedAll ? Object.values(d.cells).find((c) => c && c.k === 'closed' && c.t) : null;
      return el(
        'tr',
        { class: classes.join(' '), 'data-date': d.date },
        el(
          'th',
          { class: 'roster__date', scope: 'row' },
          el(
            'span',
            { class: 'roster__date-btn roster__date-btn--static' },
            el('span', { class: 'roster__day' }, String(Number(d.date.slice(8)))),
            el('span', { class: 'roster__wd' }, d.holiday ? '祝' : U.WEEKDAYS[w]),
            d.holiday ? el('span', { class: 'roster__closed-tag roster__holiday-tag' }, d.holiday) : null,
            closedAll ? el('span', { class: 'roster__closed-tag' }, closedTag ? closedTag.t : '定休') : null,
            d.hours ? el('span', { class: 'roster__closed-tag roster__special-tag', title: `特別営業時間 ${d.hours}` }, '特別') : null
          )
        ),
        roster.staff.map((m) => {
          const c = pubCell(d.cells[m.id], closedAll);
          return el(
            'td',
            { class: 'roster__cell' },
            el('span', { class: `cell cell--static ${c.cls}`, style: { '--pattern-color': PUB_WORK_COLOR }, role: 'img', 'aria-label': `${shortDate(d.date)} ${m.name}：${c.label}`, title: c.label }, c.text)
          );
        }),
        el('td', { class: 'roster__count roster__count--st' }, String(st)),
        el('td', { class: 'roster__count roster__count--as' }, String(as)),
        el('td', { class: 'roster__count roster__count--total' }, String(st + as))
      );
    });
    return el(
      'div',
      { class: 'roster-wrap manager-roster' },
      el(
        'table',
        { class: 'roster req-pub-table', style: { '--store-color': roster.storeColor || 'var(--border)' } },
        el('caption', { class: 'visually-hidden' }, `${roster.storeName} ${R().monthLabel(roster.month)} の確定シフト`),
        head,
        el('tbody', null, rows)
      )
    );
  }

  function rosterView() {
    const p = view.pub;
    if (!p || p.loading) return el('p', { class: 'hint' }, '読み込んでいます…');
    if (p.error) return el('p', { class: 'form-error' }, p.error);
    const months = rosterMonths();
    const inMonth = p.rosters.filter((r) => r.month === p.month).sort((a, b) => (a.storeName || '').localeCompare(b.storeName || ''));
    const roster = inMonth.find((r) => r.storeId === p.storeId) || inMonth[0] || null;
    const parts = [
      el(
        'div',
        { class: 'segment segment--compact req-mode', role: 'group', 'aria-label': '表示する月' },
        months.map((m) =>
          el(
            'button',
            {
              type: 'button',
              class: `segment__btn${p.month === m ? ' is-selected' : ''}`,
              'aria-pressed': String(p.month === m),
              onclick: () => {
                p.month = m;
                p.storeId = (p.rosters.find((r) => r.month === m) || {}).storeId || null;
                K.app.rerender();
              },
            },
            R().monthLabel(m)
          )
        )
      ),
    ];
    // 12/1〜 上のカード（店舗・今日の出勤・休み・有給の申請中）と、カレンダー／表の切り替え
    const sid = view.storeId && view.ctx.stores.some((x) => x.id === view.storeId) ? view.storeId : (roster || {}).storeId;
    const mineRoster = inMonth.find((r) => r.storeId === sid) || null;
    // 「表」のときは、表を大きく見せるため上のカードは出さない（担当が2店舗以上なら、店舗の切り替えだけ）
    if (view.rosterMode !== 'table' || !mineRoster) parts.unshift(rosterTop(mineRoster, sid));
    else if (view.ctx.stores.length > 1) {
      parts.unshift(
        el('div', { class: 'mgr-top mgr-top--slim' }, el('select', { class: 'mgr-top__select', 'aria-label': '店舗を選ぶ', onchange: (ev) => setStore(ev.currentTarget.value) }, view.ctx.stores.map((x) => el('option', { value: x.id, selected: x.id === sid }, x.name))))
      );
    }
    if (!mineRoster) {
      parts.push(el('p', { class: 'empty-row' }, `${R().monthLabel(p.month)}に確定したシフトは、まだありません。`), pubNote());
      return el('div', null, parts);
    }
    parts.push(
      el(
        'div',
        { class: 'segment segment--compact mgr-roster-mode', role: 'group', 'aria-label': '見せ方' },
        [['cal', 'カレンダー'], ['table', '表']].map(([key, label]) =>
          el('button', { type: 'button', class: `segment__btn${view.rosterMode === key ? ' is-selected' : ''}`, 'aria-pressed': String(view.rosterMode === key), onclick: () => { view.rosterMode = key; view.cal = { date: null, filter: null }; K.app.rerender(); } }, label)
        )
      )
    );
    if (view.rosterMode === 'table') {
      parts.push(fitBar(), pubRoster(mineRoster), pubNote());
      setTimeout(fitRoster, 0);
      return el('div', null, parts);
    }
    parts.push(rosterCalendar(mineRoster), rosterDay(mineRoster), pubNote());
    return el('div', null, parts);
  }

  // その日の確定シフトの数：出勤・休み・社用
  function dayCounts(roster, d) {
    const c = { work: 0, off: 0, biz: 0 };
    for (const m of roster.staff) {
      const cell = d.cells[m.id];
      if (!cell) continue;
      if (cell.k === 'work') c.work += 1;
      else if (cell.k === 'off') c.off += 1;
      else if (cell.k === 'business') c.biz += 1;
    }
    return c;
  }

  // 申請中の有給（申請のデータを読んでいる月だけ）
  function pendingPaidOn(storeId, date) {
    return ((view.data && view.data.paidRequests) || []).filter((r) => r.storeId === storeId && r.date === date && r.status === 'pending');
  }

  function rosterTop(roster, storeId) {
    const today = U.todayStr();
    const d = roster ? roster.days.find((x) => x.date === today) : null;
    const offDays = roster ? roster.days.reduce((n, x) => n + dayCounts(roster, x).off, 0) : 0;
    const pend = ((view.data && view.data.paidRequests) || []).filter((r) => r.storeId === storeId && r.status === 'pending' && (!roster || r.month === roster.month)).length;
    return C().topCard({
      stores: storeList(),
      storeId,
      onStore: setStore,
      due: null,
      counters: [
        { key: 'work', label: '今日の出勤', value: d && !d.closed ? `${dayCounts(roster, d).work}人` : '—' },
        { key: 'off', label: 'この月の休み', value: `${offDays}日` },
        { key: 'pend', label: '有給の申請中', value: `${pend}件` },
      ],
      filter: view.cal.filter,
      onFilter: (key) => {
        view.cal.filter = key;
        K.app.rerender();
      },
    });
  }

  function rosterCalendar(roster) {
    const byDate = new Map(roster.days.map((d) => [d.date, d]));
    return C().calendar({
      month: roster.month,
      closed: (date) => {
        const d = byDate.get(date);
        if (!d || !d.closed) return '';
        const tag = Object.values(d.cells).find((c) => c && c.k === 'closed' && c.t);
        return tag ? tag.t : '定休';
      },
      chipsOf: (date) => {
        const d = byDate.get(date);
        if (!d) return [];
        const c = dayCounts(roster, d);
        const out = [{ key: 'work', text: `出勤 ${c.work}` }];
        if (c.off) out.push({ key: 'off', text: `休み ${c.off}` });
        if (c.biz) out.push({ key: 'biz', text: `社用 ${c.biz}` });
        const pend = pendingPaidOn(roster.storeId, date).length;
        if (pend) out.push({ key: 'pend', text: `申請中 ${pend}` });
        return out;
      },
      selected: view.cal.date,
      onSelect: (date) => {
        view.cal.date = date;
        K.app.rerender();
      },
      filter: view.cal.filter === 'work' ? null : view.cal.filter,
      legend: [['work', '出勤の人数'], ['off', '休み（有給を含む）'], ['biz', '社用'], ['pend', '有給の申請中']],
    });
  }

  // 日を押したとき：その日の出勤（時間）・社用・休み・有給の申請中
  function rosterDay(roster) {
    const date = view.cal.date;
    if (!date) return el('section', { class: 'mgr-day' }, el('p', { class: 'hint hint--left' }, '日にちを押すと、その日に出勤する人・休みの人が出ます。'));
    const d = roster.days.find((x) => x.date === date);
    const rows = [];
    const row = (name, sub, key, label) => rows.push(el('li', { class: 'mgr-day__row' }, el('span', { class: 'mgr-day__name' }, name, sub ? el('span', { class: 'mgr-day__sub' }, sub) : null), el('span', { class: `mgr-chip2 mgr-chip2--${key}` }, label)));
    if (d && !d.closed) {
      const bdays = ((view.data && view.data.businessDays) || []).filter((b) => b.storeId === roster.storeId && b.date === date);
      for (const m of roster.staff) {
        const c = d.cells[m.id];
        if (c && c.k === 'work') row(m.name, c.t, 'work', '出勤');
      }
      for (const m of roster.staff) {
        const c = d.cells[m.id];
        if (c && c.k === 'business') {
          const b = bdays.find((x) => x.staffId === m.id);
          row(m.name, [c.t, b ? `${b.what}${b.detail ? ` ${b.detail}` : ''}` : ''].filter(Boolean).join('・'), 'biz', '社用');
        }
      }
      for (const m of roster.staff) {
        const c = d.cells[m.id];
        if (c && c.k === 'off') row(m.name, '', 'off', '休み');
      }
      for (const r of pendingPaidOn(roster.storeId, date)) row(staffName(r.staffId), '有給を申請中（判断は「有給」のタブ）', 'pend', '申請中');
    }
    return el(
      'section',
      { class: 'mgr-day' },
      el('h3', { class: 'mgr-day__title' }, C().dayTitle(date)),
      d && d.hours ? el('p', { class: 'mgr-day__note' }, `特別営業時間：${d.hours}`) : null,
      !d || d.closed ? el('p', { class: 'mgr-empty' }, '定休日・休業の日です。') : rows.length ? el('ul', { class: 'mgr-day__list' }, rows) : el('p', { class: 'mgr-empty' }, 'この日のシフトはありません。')
    );
  }

  function pubNote() {
    return el('p', { class: 'hint hint--left fit-bar__note' }, '確定・公開済みのシフトだけを表示します（作成中のシフトは表示されません）。');
  }

  // 表の大きさ：月全体を1画面（最初）／横幅に合わせる。広げたあとは「全体に戻す」
  function fitBar() {
    const fs = view.fitState;
    return el(
      'div',
      { class: 'fit-bar' },
      el(
        'div',
        { class: 'segment segment--compact fit-bar__seg', role: 'group', 'aria-label': '表の大きさ' },
        [['all', '月全体を1画面'], ['width', '横幅に合わせる']].map(([key, label]) =>
          el('button', { type: 'button', class: `segment__btn${fs.mode === key ? ' is-selected' : ''}`, 'aria-pressed': String(fs.mode === key), onclick: () => { fs.mode = key; fs.zoom = null; K.app.rerender(); } }, label)
        )
      ),
      el('button', { type: 'button', class: 'fit-bar__reset', hidden: true, onclick: () => { fs.zoom = null; fitRoster(); } }, '全体に戻す'),
      el('p', { class: 'fit-bar__hint' }, '2本の指で広げると大きくなります')
    );
  }

  // 表を画面に合わせて縮める・2本指で広げる（管理者のシフト表と共通：js/fit-table.js）
  function fitRoster() {
    if (!view || !K.fitTable) return;
    K.fitTable.fit(document.querySelector('#screen .manager-roster'), view.fitState, { bar: () => document.querySelector('#screen .mgr-nav'), reset: () => document.querySelector('#screen .fit-bar__reset') });
  }
  // 向きを変えたら、合わせ直す
  window.addEventListener('orientationchange', () => setTimeout(fitRoster, 300));

  // 申請中の件数（選んでいる店舗・表示している月）：判断が必要なもの
  function pendingCount() {
    if (!view.data) return 0;
    const pend = (list) => (list || []).filter((r) => r.storeId === view.storeId && r.status === 'pending').length;
    return pend(view.data.wishRequests) + pend(view.data.paidRequests) + pend(view.data.changeRequests);
  }

  // 勤怠の締めのお知らせ（毎月最終日の20時から7日間）
  function attendanceNotice() {
    const n = K.attendance && K.attendance.closedNotice();
    if (!n) return null;
    return el('button', { type: 'button', class: 'mgr-todo__notice', onclick: () => { view.tab = 'attendance'; view.message = null; K.app.rerender(); } }, `🔔 ${Number(n.month.slice(5))}月の勤怠を締めました。集計表ができました`, el('span', { class: 'mgr-todo__arrow', 'aria-hidden': 'true' }, '›'));
  }

  // いちばん上の「あいさつ」：幹部の画面・担当店舗・受付の状況・申請中の件数（スタッフも兼ねる人は「自分の申請へ」）
  // 11/30〜 受付中の月を見ているとき：締め切りまでの日数と、担当店舗の未提出の人（希望休も「希望なし」も送っていない在籍の人）
  function deadlineLine(w) {
    if (!w.open || !view.data || view.month !== w.month) return null;
    const sent = new Set([...(view.data.wishCounts || []), ...(view.data.wishRequests || [])].map((x) => x.staffId));
    const unsent = view.ctx.staff.filter((m) => m.active !== false && !m.deleted && !sent.has(m.id));
    return el(
      'p',
      { class: `req-deadline mgr-deadline${unsent.length ? '' : ' is-done'}` },
      el('span', { class: 'req-deadline__main' }, `締め切りまで ${R().leftLabel(R().daysLeft(w))}・`, unsent.length ? el('b', null, `希望休の未提出 ${unsent.length}人`) : '全員が希望休を提出済みです'),
      unsent.length ? el('span', { class: 'req-deadline__sub' }, `${unsent.map((m) => m.name).join('、')}${N() && N().canAnnounce() ? '（🔔の「＋ お知らせを送る」から、未提出の人だけに送れます）' : ''}`) : null
    );
  }

  function hero() {
    const w = R().requestWindow();
    const stores = view.ctx ? view.ctx.stores : [];
    const pend = view.data ? (view.data.paidRequests || []).filter((r) => r.status === 'pending').length + (view.data.changeRequests || []).filter((r) => r.status === 'pending').length : 0;
    let main;
    if (!view.data) main = el('p', { class: 'mgr-todo__done' }, '読み込んでいます…');
    else if (!w.open) main = el('div', { class: 'mgr-todo__closed' }, el('span', { class: 'mgr-todo__badge' }, '受付期間外'), el('span', { class: 'mgr-todo__big' }, `次の受付：${Number(w.opensOn.slice(5, 7))}月${Number(w.opensOn.slice(8, 10))}日から`), el('span', { class: 'mgr-todo__small' }, `${R().monthLabel(w.opensFor)}分`));
    else if (pend) main = el('button', { type: 'button', class: 'mgr-todo__go', onclick: () => { view.tab = 'paid'; view.message = null; K.app.rerender(); } }, el('span', { class: 'mgr-todo__n' }, String(pend)), el('span', null, '件　判断待ち'), el('span', { class: 'mgr-todo__arrow', 'aria-hidden': 'true' }, '›'));
    else main = el('p', { class: 'mgr-todo__done' }, '✓ 今やることはありません');
    return el(
      'section',
      { class: 'mgr-todo' },
      el('p', { class: 'mgr-todo__who' }, `幹部${stores.length ? `｜担当：${stores.map((x) => x.name).join('・')}` : ''}`),
      main,
      w.open && view.data ? el('p', { class: 'mgr-todo__small' }, `受付中：${R().monthLabel(w.month)}分・${R().untilText(w)}`) : null,
      deadlineLine(w),
      attendanceNotice()
    );
  }

  // ---- 勤怠（11/9〜）：今日・月の表・集計表（共通の画面 js/screens/attendance.js） ----
  // 11/12〜 3店舗とも見る・出力できる（集計表用の名簿 attendanceDirectory から）。直せるのは担当店舗だけ
  // 予定は、確定シフトの写しと、承認済みの有給。担当店舗は写しと申請から、ほかの店舗は名簿（確定した月の予定・有給の日）から
  // （幹部が読める確定シフトの写しは担当店舗だけ、の決まりは変えない）
  async function managerPlan(storeId, month) {
    const mine = view.ctx.stores.some((s) => s.id === storeId);
    const dir = attDir(storeId);
    const [rosters, req] = mine
      ? await Promise.all([backend().loadManagerPublishedRosters([storeId], [month]), backend().loadManagerRequests([storeId], month)])
      : [((dir && dir.rosters) || []).filter((r) => r.month === month).map((r) => ({ ...r, storeId })), null];
    const roster = rosters.find((r) => r.storeId === storeId && r.month === month);
    const days = new Map(((roster && roster.days) || []).map((d) => [d.date, d]));
    const paid = mine
      ? new Set(((req && req.paidRequests) || []).filter((p) => p.status === 'approved').map((p) => `${p.staffId}|${p.date}`))
      : new Set((dir && dir.paid) || []);
    return (staffId, date) => {
      const day = days.get(date);
      const plan = day ? K.attendance.planFromCell((day.cells || {})[staffId]) : null;
      if (plan && plan.kind === 'off' && paid.has(`${staffId}|${date}`)) return { kind: 'paid', t: '有給' };
      return plan;
    };
  }

  // 集計表用の名簿（管理者が作る）。読めないとき（ルールの公開前など）は、担当店舗だけ
  function attDir(storeId) {
    return ((view.att && view.att.list) || []).find((d) => d.storeId === storeId) || null;
  }
  function loadAttDir() {
    if (view.att) return;
    view.att = { loading: true, list: [] };
    const v = view;
    backend()
      .loadAttendanceDirectory()
      .then((list) => {
        if (view !== v) return;
        view.att = { loading: false, list: list || [] };
        K.app.rerender();
      })
      .catch((err) => {
        if (view !== v) return;
        view.att = { loading: false, list: [], error: err && err.message };
        K.app.rerender();
      });
  }

  function attendanceView() {
    if (backend().loadAttendanceDirectory) loadAttDir();
    const mine = new Set(view.ctx.stores.map((s) => s.id));
    const others = ((view.att && view.att.list) || [])
      .filter((d) => d.storeId && !mine.has(d.storeId))
      .sort((a, b) => (a.order || 0) - (b.order || 0))
      .map((d) => ({ id: d.storeId, name: d.storeName || '店舗' }));
    const info = K.attendanceView.staffInfo;
    return K.attendanceView.panel({
      key: 'manager',
      role: 'manager',
      calendar: true, // 12/1〜 v61 最初は月のカレンダー
      email: String(view.email || '').toLowerCase(),
      stores: [...view.ctx.stores, ...others],
      // 担当店舗は、スタッフの記録（最新）から。ほかの店舗は名簿から
      staffOf: (storeId) => (mine.has(storeId) ? view.ctx.staff.filter((m) => m.storeId === storeId).map(info) : ((attDir(storeId) || {}).staff || []).map(info)),
      patternsOf: (storeId) => (attDir(storeId) || {}).patterns || [],
      canEditStore: (storeId) => mine.has(storeId),
      planSource: managerPlan,
    });
  }

  // 「アカウント・この端末の設定」：読み込み中・担当店舗がないときは、いちばん下に閉じて置く。ふだんは「設定」のタブ（11/16〜）
  function accountSection() {
    return el(
      'details',
      { class: 'req-account' },
      el('summary', { class: 'req-account__summary' }, el('span', { class: 'req-account__title' }, 'アカウント・この端末の設定'), el('span', { class: 'req-account__hint' }, '勤怠の番号・簡単ログイン・パスワード・ログアウト')),
      accountBody()
    );
  }

  function settingsView() {
    return el('div', { class: 'mgr-settings' }, el('h3', { class: 'mgr-sec' }, 'アカウント・この端末の設定'), accountBody());
  }

  function accountBody() {
    const user = K.app.cloudUser();
    return el(
        'div',
        { class: 'req-account__body' },
        el('p', { class: 'hint hint--left req-account__who' }, `幹部としてログインしています。担当店舗の申請を、受付期間（${R().periodLabel()}）に判断できます。`),
        // 簡単ログイン（この端末のロック）の設定
        K.quickLock && user ? K.quickLock.card(user, K.app.rerender) : null,
        K.loginUI && user ? K.loginUI.passwordCard(user) : null,
        // 勤怠の番号（PIN）（11/9〜。スタッフとしても登録されている幹部だけ）
        K.attendanceView && view.account ? K.attendanceView.pinCard(view.account.staffIds, view.email) : null,
        el('button', { type: 'button', class: 'btn btn--ghost btn--block', onclick: () => K.app.cloudActions.signOut() }, 'ログアウト')
      );
  }

  // ---- 12/13〜 AI会議：決める人（代表）に選ばれた幹部の画面のいちばん上に、送られた候補。選んで「この日に決める」 ----
  //   読むのは2分に1回まで（読む量を増やさない）。決めた日は、管理者の画面が開いたときに全員の社用予定に登録される
  const meet = { at: 0, loading: false, list: [], picked: {}, busy: false };
  function loadMeeting(force) {
    const b = backend();
    if (!b || !b.loadMeetingOffers || meet.loading || (!force && Date.now() - meet.at < 2 * 60 * 1000)) return;
    meet.loading = true;
    b.loadMeetingOffers()
      .then((list) => { meet.list = list || []; })
      .catch(() => { meet.list = []; })
      .finally(() => { meet.loading = false; meet.at = Date.now(); K.app.rerender(); });
  }
  function meetingCard() {
    loadMeeting(false);
    const today = U.todayStr();
    const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}（${U.WEEKDAYS[K.calc.weekdayOf(d)]}）`;
    const key = (c) => `${c.date} ${c.start}-${c.end}`;
    const open = meet.list.filter((p) => !(p.applied && p.applied.ok) && p.offer.items.some((c) => c.date >= today));
    if (!open.length) return null;
    return open.map((p) => {
      const items = p.offer.items;
      const decided = p.decision && items.some((c) => key(c) === key(p.decision)) ? p.decision : null;
      const pick = meet.picked[p.id] || (decided ? key(decided) : key(items[0]));
      const chosen = items.find((c) => key(c) === pick) || items[0];
      const decide = () => {
        if (meet.busy) return;
        if (!window.confirm(`会議を次の日時に決めます。\n\n${md(chosen.date)} ${U.formatTime(chosen.start)}〜${U.formatTime(chosen.end)}\n参加：${(chosen.names || []).join('・')}（${chosen.count}人）\n\n決めると、オーナーの画面が開いたときに、全員の社用予定「会議・ミーティング」に入ります。よろしいですか？`)) return;
        meet.busy = true;
        backend()
          .saveMeetingDecision({ id: p.id, month: p.month, date: chosen.date, start: chosen.start, end: chosen.end })
          .then(() => { view.message = { ok: true, text: `会議を ${md(chosen.date)} ${U.formatTime(chosen.start)} に決めました。` }; })
          .catch((err) => { view.message = { ok: false, text: `決めた日を保存できませんでした（${err.message}）` }; })
          .finally(() => { meet.busy = false; loadMeeting(true); K.app.rerender(); });
      };
      return el(
        'section',
        { class: 'card mgr-meet' },
        el('h2', { class: 'mgr-meet__title' }, `会議の日を決めてください（${Number(p.month.slice(5))}月）`),
        decided ? el('p', { class: 'mgr-meet__done' }, `${md(decided.date)} ${U.formatTime(decided.start)}〜${U.formatTime(decided.end)} に決めました。オーナーの画面で登録されるまで、決め直せます。`) : null,
        el(
          'div',
          { class: 'mgr-meet__list', role: 'radiogroup', 'aria-label': '会議の候補' },
          items.map((c, i) =>
            el(
              'label',
              { class: `mgr-meet__opt${key(c) === key(chosen) ? ' is-on' : ''}` },
              el('input', { type: 'radio', name: `meet-${p.id}`, checked: key(c) === key(chosen), onchange: () => { meet.picked[p.id] = key(c); K.app.rerender(); } }),
              el('span', { class: 'mgr-meet__when' }, `${i + 1}　${md(c.date)} ${U.formatTime(c.start)}〜${U.formatTime(c.end)}`),
              el('span', { class: `mgr-meet__n${c.all ? '' : ' is-part'}` }, `${c.count}人`)
            )
          )
        ),
        el('button', { type: 'button', class: 'btn btn--primary btn--block', disabled: meet.busy, onclick: decide }, `${md(chosen.date)} ${U.formatTime(chosen.start)} に決める`)
      );
    });
  }

  function render(container, params) {
    if (!view || view.email !== params.email) reset(params);
    if (view.loading) {
      container.append(hero(), el('p', { class: 'hint' }, '読み込んでいます…'), accountSection());
      return;
    }
    if (!view.ctx || !view.ctx.stores.length || !view.data) {
      container.append(hero(), el('p', { class: 'form-error' }, (view.message && view.message.text) || '担当店舗が見つかりませんでした。オーナーに連絡してください。'), accountSection());
      return;
    }
    if (view.tab === 'calendar') view.tab = 'roster'; // 12/1〜 カレンダーのタブはなくした
    if (view.tab === 'self' && !view.account) view.tab = 'paid';
    if (view.tab === 'roster' && !view.pub) setTimeout(loadPublished, 0);
    // 上の見出しに、今のタブの名前（管理者の画面と同じ）
    const title = document.getElementById('screen-title');
    if (title) title.textContent = (TABS.find(([key]) => key === view.tab) || [])[2] || '幹部の画面';
    container.dataset.mgrTab = view.tab;
    const me = selfMember();
    const parts = [];
    // parts.push(...(meetingCard() || [])); // 12/13〜 決める人に選ばれたときだけ出る。12/21〜 AI会議を隠したので出さない（読み取りもしない）
    // 有給のタブ：上に「あいさつ」（担当店舗・判断待ちの件数・受付の状況）。確定シフトのタブ：勤怠の締めのお知らせ
    if (view.tab === 'paid') parts.push(attendanceNotice(), paidTop());
    if (view.tab === 'roster') parts.push(attendanceNotice());
    // 11/14〜 スマホの打刻（GPS）：幹部がスタッフとしても登録されているときは、勤怠のタブの上に「打刻」のカード
    if (view.tab === 'attendance' && me && K.phonePunch) parts.push(K.phonePunch.card(me));
    if (view.tab === 'paid') {
      // 月の切り替え（店舗は上のカードで選ぶ）
      parts.push(el('div', { class: 'mgr-bar mgr-bar--slim' }, monthNav()));
    }
    if (view.message && view.message.text) parts.push(el('p', { class: view.message.ok ? 'sync__result' : 'form-error', role: 'status' }, view.message.text));
    const body = view.tab === 'paid' ? paidView() : view.tab === 'self' ? selfView() : view.tab === 'attendance' ? attendanceView() : view.tab === 'settings' ? settingsView() : rosterView();
    parts.push(el('section', { class: `card req-card mgr-body mgr-body--${view.tab}` }, body));
    parts.push(nav());
    container.append(...parts.filter(Boolean));
  }

  // 11/29〜 通知から開く：link＝{ to: 'roster'（確定シフト）| 'requests'（自分の申請の結果）, storeId, month }
  function openFromNotice(link) {
    if (!view || !view.ctx) return false;
    view.message = null;
    if (link.to === 'requests') {
      // 自分の申請（スタッフとしても登録されている幹部）は、自分の申請の画面で見る
      if (view.account) K.app.navigate('request', { email: view.email, manager: view.manager, account: view.account });
      else go('paid');
      return true;
    }
    view.tab = 'roster';
    view.wantPub = { storeId: link.storeId || null, month: link.month || null };
    loadPublished();
    window.scrollTo(0, 0);
    return true;
  }

  K.screens = K.screens || {};
  K.screens.manager = { render, reset: () => (view = null), openFromNotice };
})();
