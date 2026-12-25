// 勤怠の画面（11/9〜）：管理者（下のタブ「勤怠」）と幹部（幹部の画面のタブ「勤怠」）で共通
//   今日：今日の予定の人の様子（出勤中・休憩中・未出勤（予定から10分すぎ）・退勤）と、今日の休みの人
//   月の表：1人ずつ、日ごとの予定と実際（出勤・退勤・休憩・外出・労働・残業）。日を押すと「直す」（理由は必須・修正の記録を残す）
//   集計表：パスワードで開く。「全体」（全員の集計。名前を押すと個人へ）と「個人」（会社の勤怠集計表の形。‹ › でほかの人へ）。
//           PDF（印刷）・Excel は、全員なら1枚目に全体の集計表、そのあと1人1枚（A4 縦）。1人だけでも出せる
// 幹部（11/12〜）：3店舗とも見る・出力できる。直せるのは担当店舗だけ。毎月最終日の20時に締めたあとは、幹部は見るだけ（直せるのは管理者）。
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;
  const el = U.el;
  const A = () => K.attendance;

  const states = {}; // 役割ごとの画面の状態（管理者と幹部で別）

  function stateFor(key, ctx) {
    if (!states[key] || states[key].email !== ctx.email) {
      const { month } = A().nowJst();
      states[key] = { email: ctx.email, sub: ctx.calendar ? 'cal' : 'today', calDate: null, calFilter: null, backTo: null, storeId: null, month, data: null, plan: null, loading: false, error: '', staffId: null, editing: null, msg: null, settings: null, pass: '', sumView: 'all', personId: null };
    }
    const st = states[key];
    if (!st.storeId || !ctx.stores.some((s) => s.id === st.storeId)) st.storeId = ctx.stores.length ? ctx.stores[0].id : null;
    return st;
  }

  async function loadData(st, ctx) {
    if (!st.storeId) return;
    st.loading = true;
    st.error = '';
    const key = `${st.storeId}|${st.month}`;
    st.loadingKey = key;
    st.others = {}; // 2店舗の合計用に読んだ、ほかの店舗の記録（店舗・月を変えたら読み直す）
    try {
      const [data, plan, settings] = await Promise.all([A().backend().loadAttendance(st.storeId, st.month), ctx.planSource(st.storeId, st.month), st.settings ? Promise.resolve(st.settings) : A().backend().loadAttendanceSettings()]);
      if (st.loadingKey !== key) return;
      st.data = data;
      st.plan = plan;
      st.settings = settings || {};
      st.dataKey = key;
    } catch (err) {
      st.error = `読み込めませんでした（${err.message}）`;
    }
    st.loading = false;
    K.app.rerender();
  }

  function ensure(st, ctx) {
    const key = `${st.storeId}|${st.month}`;
    if (st.dataKey !== key && st.loadingKey !== key) loadData(st, ctx);
  }

  function md(date) {
    return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${U.WEEKDAYS[K.calc.weekdayOf(date)]}）`;
  }

  // 12/4〜 削除した人・在籍中を外した人の印（名前は変えない。集計表・出力は今までどおりの名前）
  const formerTag = (m) => (m && m.former ? el('small', { class: 'att-tag att-tag--former' }, m.former === 'deleted' ? '削除済み' : '在籍外') : null);

  function table(st, ctx) {
    return A().monthTable({ month: st.month, staff: ctx.staffOf(st.storeId), planOf: st.plan, punches: st.data.punches, edits: st.data.edits, checks: st.data.checks || [], patterns: ctx.patternsOf ? ctx.patternsOf(st.storeId) : [] });
  }

  // ---- 2店舗の合計（12/1〜 v60） ----
  // 今の店舗の人のうち、ほかの店舗にも記録がある人（「ほかの店舗の同じ人」でつないだ personId が同じ）
  //   → Map（今の店舗のスタッフID → [{ store, staff }]）。名前やメールでは合わせない
  function linksOf(st, ctx) {
    const mine = ctx.staffOf(st.storeId).filter((m) => m.personId);
    const out = new Map();
    if (!mine.length) return out;
    for (const s of ctx.stores) {
      if (s.id === st.storeId) continue;
      for (const o of ctx.staffOf(s.id, { links: true })) {
        const m = o.personId ? mine.find((x) => x.personId === o.personId) : null;
        if (m) out.set(m.id, (out.get(m.id) || []).concat({ store: s, staff: o }));
      }
    }
    return out;
  }
  // ほかの店舗の、その月の打刻と予定（読むだけ。読み終わったら画面を作り直す）
  function otherData(st, ctx, storeId) {
    st.others = st.others || {};
    const key = `${storeId}|${st.month}`;
    if (!st.others[key]) {
      const o = (st.others[key] = { data: null, plan: null, error: '' });
      Promise.all([A().backend().loadAttendance(storeId, st.month), ctx.planSource(storeId, st.month)])
        .then(([data, plan]) => Object.assign(o, { data, plan }))
        .catch((err) => (o.error = (err && err.message) || '読み込めませんでした'))
        .then(() => K.app.rerender());
    }
    return st.others[key];
  }
  // 集計表の行に、2店舗の合計（row.combined）と印（row.linked）を付ける。戻り値：{ count（2店舗の人数）, loading, error }
  function attachCombined(st, ctx, rows) {
    const links = linksOf(st, ctx);
    const res = { count: 0, loading: false, error: '' };
    if (!links.size) return res;
    const here = ctx.stores.find((s) => s.id === st.storeId) || { name: '' };
    for (const r of rows) {
      const list = links.get(r.staff.id);
      if (!list) continue;
      res.count += 1;
      r.linked = true;
      const parts = [{ storeName: here.name, row: r }];
      let ready = true;
      for (const { store, staff } of list) {
        const o = otherData(st, ctx, store.id);
        if (o.error) res.error = o.error;
        if (!o.data) {
          ready = false;
          continue;
        }
        const [row] = A().monthTable({ month: st.month, staff: [staff], planOf: o.plan, punches: o.data.punches, edits: o.data.edits, checks: o.data.checks || [], patterns: ctx.patternsOf ? ctx.patternsOf(store.id) : [] });
        parts.push({ storeName: store.name, row });
      }
      if (ready) r.combined = A().combine(parts);
      else if (!res.error) res.loading = true;
    }
    return res;
  }
  // 「2店舗の合計」のタブの中身
  function combinedView(rows, res) {
    const linked = rows.filter((r) => r.combined);
    const notes = [];
    if (res.loading) notes.push(el('p', { class: 'att-note' }, 'ほかの店舗の記録を読み込んでいます…'));
    if (res.error) notes.push(el('p', { class: 'att-note att-bad' }, `ほかの店舗の記録を読み込めませんでした（${res.error}）`));
    if (!linked.length) return el('div', null, notes);
    return el(
      'div',
      { class: 'att-combined' },
      notes,
      el(
        'div',
        { class: 'att-scroll' },
        el(
          'table',
          { class: 'att-table att-table--sum att-table--combined' },
          el('thead', null, el('tr', null, A().COMBINED_HEAD.map((h) => el('th', null, h)))),
          linked.map((r) =>
            el(
              'tbody',
              null,
              A().combinedRows(r.staff.name, r.combined).map((cells, i, all) => el('tr', { class: i === all.length - 1 ? 'is-total' : '' }, cells.map((c, j) => (j > 0 ? el('td', null, c) : i ? null : el('th', { scope: 'rowgroup', rowspan: all.length }, c)))))
            )
          )
        )
      ),
      linked.flatMap((r) => {
        const lines = A().combinedLines(r.combined).slice(1);
        return lines.length ? [el('p', { class: `att-note${r.combined.over8.length ? ' att-combined__warn' : ''}` }, `${r.staff.name}：${lines.join('')}`)] : [];
      }),
      el('p', { class: 'att-note' }, '出勤日数は、同じ日に2店舗で働いても1日と数えます。時間は2店舗の分を足します。法律の残業（1日8時間を超えた分）は2店舗の時間を足して数えるので、8時間を超えた日は給与の計算で確かめてください。2店舗の人は、設定 › スタッフの「ほかの店舗の同じ人」でつないだ人です。')
    );
  }

  // 直せるか：管理者はいつでも。幹部は担当店舗を、締めの前まで（ほかの店舗は見る・出力だけ）
  function canEdit(st, ctx) {
    if (ctx.canEditStore && !ctx.canEditStore(st.storeId)) return false;
    return ctx.role === 'owner' || !A().isClosed(st.month);
  }
  // 時間（分）→「1.5」（0 は空欄）
  const hrs = (min) => (min ? A().hours(min) : '');

  // ---- スマホの例外の打刻（お店の外・位置が取れない）の確認（11/14〜） ----
  // 管理者はいつでも、幹部は担当店舗を締めの前まで。どちらか1人が認めれば確定（ユーザー A）
  function nameIn(st, ctx, id) {
    const m = ctx.staffOf(st.storeId).find((x) => x.id === id);
    return m ? m.name : '（いない人）';
  }
  // 認める・認めない（確認待ちの一覧と、カレンダーの日で共通）
  async function decideUI(st, ctx, p, status, btn) {
    btn.disabled = true;
    try {
      const c = await A().decidePunch(p, status, { email: ctx.email, role: ctx.role === 'owner' ? 'owner' : 'manager' });
      st.data.checks = (st.data.checks || []).filter((x) => x.punchId !== c.punchId).concat([c]);
      st.msg = { ok: true, text: `${nameIn(st, ctx, p.staffId)}さんの${A().TYPES[p.type]}（${md(p.date)} ${A().timeOf(A().punchAt(p))}）を${status === 'ok' ? '認めました' : '認めませんでした（計算に入れません）'}。` };
    } catch (err) {
      st.msg = { ok: false, text: `保存できませんでした（${err.message}）` };
    }
    K.app.rerender();
  }
  function pendingCard(st, ctx) {
    const list = A().pendingExceptions(st.data.punches, st.data.checks);
    if (!list.length) return null;
    const can = canEdit(st, ctx);
    const nameOf = (id) => nameIn(st, ctx, id);
    const decide = (p, status, btn) => decideUI(st, ctx, p, status, btn);
    return el(
      'section',
      { class: 'att-pending' },
      el('h3', null, '確認待ち ', el('span', { class: 'att-pending__n' }, `${list.length}件`)),
      el('p', { class: 'att-note' }, 'スマホで、お店の範囲の外・位置が取れなかった打刻です。認めるまでは、月の表と集計表に「確認待ち」と出ます。'),
      el(
        'ul',
        { class: 'att-pending__list' },
        list.map((p) =>
          el(
            'li',
            { class: 'att-pending__item' },
            el('div', { class: 'att-pending__head' }, el('b', null, `${nameOf(p.staffId)}・${A().TYPES[p.type]}`), el('span', null, `${md(p.date)} ${A().timeOf(A().punchAt(p))}`)),
            el('p', { class: 'att-pending__why' }, `${A().REASONS[p.reason] || '理由なし'}${p.note ? `「${p.note}」` : ''}`, el('br'), p.geo && p.geo.dist != null ? `お店から約 ${p.geo.dist}m` : '位置の情報なし'),
            can
              ? el(
                  'div',
                  { class: 'att-pending__btns' },
                  el('button', { type: 'button', class: 'btn btn--ghost', onclick: (ev) => decide(p, 'ng', ev.currentTarget) }, '認めない'),
                  el('button', { type: 'button', class: 'btn btn--primary', onclick: (ev) => decide(p, 'ok', ev.currentTarget) }, '認める')
                )
              : el('p', { class: 'att-note' }, ctx.canEditStore && !ctx.canEditStore(st.storeId) ? '担当していない店舗なので、見るだけです。' : '締めたあとは、管理者だけが確認できます。')
          )
        )
      )
    );
  }

  // ---- 今日 ----
  const atMs = (p) => (Number.isFinite(p.atMs) ? p.atMs : Date.parse(p.at));
  function todayView(st, ctx) {
    const { date } = A().nowJst();
    if (st.month !== date.slice(0, 7)) return el('p', { class: 'att-empty' }, '「今日」は今月の表示のときに出ます。');
    const staff = ctx.staffOf(st.storeId);
    const punches = st.data.punches.filter((p) => p.date === date);
    const edits = st.data.edits.filter((e) => e.date === date);
    const rows = [];
    const off = [];
    for (const m of staff) {
      const plan = st.plan ? st.plan(m.id, date) : null;
      const mine = punches.filter((p) => p.staffId === m.id);
      const edit = edits.find((e) => e.staffId === m.id) || null;
      const working = plan && (plan.kind === 'work' || plan.kind === 'business');
      if (!working && !mine.length && !edit) {
        if (plan && (plan.kind === 'off' || plan.kind === 'paid')) off.push({ m, plan });
        continue;
      }
      // 12/3〜 時刻は確定したものだけ（認めていないスマホの例外の打刻は時刻に入れず「確認待ち」の印。認めないものは外す）
      const checked = A().withChecks(mine, st.data.checks || []);
      const editedAt = edit ? Date.parse(edit.at) || 0 : 0;
      const pend = checked.filter((p) => p.pending && (!edit || atMs(p) > editedAt));
      const d = A().dayOf(checked.filter((p) => !p.pending), edit, { today: date, date });
      let state = A().stateOf(checked); // 認めない打刻は、状態にも数えない
      if (edit) state = d.out ? 'out' : d.in ? 'in' : 'wait';
      const late = A().isLate(plan, state);
      rows.push({ m, plan, d, pend, state: late ? 'late' : state, extra: !working });
    }
    const order = { late: 0, br: 1, in: 2, wait: 3, out: 4 };
    rows.sort((a, b) => order[a.state] - order[b.state]);
    const count = (k) => rows.filter((r) => r.state === k).length;
    const label = { late: '未出勤', wait: 'これから', in: '出勤中', br: '休憩中', out: '退勤' };
    const T = (x) => A().shortTime(x);
    // 状態のあとの説明（PCのカードだけ。スマホは状態の言葉だけ）
    const since = (r) => {
      const d = r.d;
      const start = r.plan && r.plan.start ? T(r.plan.start) : '';
      if (r.state === 'late') return start ? ` ${start} 予定` : '';
      if (r.state === 'wait') return start ? ` ${start}〜` : '';
      const t = r.state === 'in' ? d.in : r.state === 'br' ? d.openBreak : d.out;
      if (!t) return r.pend.length ? '（確認待ち）' : '';
      return r.state === 'out' ? ` ${T(t)}` : ` ${T(t)}〜`;
    };
    // 出勤・休憩開始・休憩戻り・退勤（休憩が2回以上の日は「／」で並べる）
    const cells = (r) => {
      const d = r.d;
      return {
        in: T(d.in),
        bs: d.breaks.map((b) => T(b.s)).concat(d.openBreak ? [T(d.openBreak)] : []),
        be: d.breaks.map((b) => T(b.e)),
        out: T(d.out),
      };
    };
    const cell = (r, vals, k) => {
      const v = vals[k];
      // 休憩が2回以上：PC は「／」で並べる。スマホは最後の1回と「+1」（高さを詰める）
      if (Array.isArray(v) && v.length) return el('dd', { 'aria-label': v.join('、') }, v.map((t, i) => el('span', { class: 'att-t' }, i ? el('span', { class: 'att-sep' }, '／') : null, t)), v.length > 1 ? el('small', { class: 'att-tmore', 'aria-hidden': 'true' }, `+${v.length - 1}`) : null);
      if (v && !Array.isArray(v)) return el('dd', null, v);
      const p = r.pend.filter((x) => x.type === k).sort((a, b) => atMs(a) - atMs(b))[0];
      if (p) return el('dd', { class: 'is-pend' }, el('span', { class: 'att-pendtag' }, '確認待ち'), el('small', null, T(A().timeOf(A().punchAt(p)))));
      return el('dd', { class: 'is-none', 'aria-label': 'なし' }, '—');
    };
    return el(
      'div',
      { class: 'att-today' },
      pendingCard(st, ctx),
      el(
        'div',
        { class: 'att-counts' },
        ['in', 'br', 'late', 'wait', 'out'].map((k) => el('div', { class: `att-count is-${k}${count(k) ? ' has' : ''}`, title: k === 'late' ? '予定の時刻から10分すぎても出勤していない人' : null }, el('span', null, el('i', { class: 'att-dot', 'aria-hidden': 'true' }), label[k]), el('b', null, String(count(k)), el('small', null, '人'))))
      ),
      rows.length
        ? el(
            'ul',
            { class: 'att-list att-cards' },
            rows.map((r) => {
              const vals = cells(r);
              return el(
                'li',
                { class: `att-row is-${r.state}` },
                el('i', { class: 'att-dot', 'aria-hidden': 'true' }),
                el('span', { class: 'att-name' }, r.m.name, r.extra ? el('small', { class: 'att-tag' }, '予定外') : null, formerTag(r.m)),
                el('span', { class: 'att-st' }, el('span', { class: `att-state is-${r.state}` }, label[r.state]), el('span', { class: 'att-since' }, since(r))),
                el('dl', { class: 'att-times4' }, [['in', '出勤'], ['bs', '休憩開始'], ['be', '休憩戻り'], ['out', '退勤']].flatMap(([k, t]) => [el('dt', null, t), cell(r, vals, k)])),
                el(
                  'div',
                  { class: 'att-cardfoot' },
                  el('span', { class: 'att-plan' }, r.plan && r.plan.kind === 'work' ? `予定 ${T(r.plan.start)}〜${T(r.plan.end)}` : r.plan ? A().planLabel(r.plan) : '予定なし'),
                  canEdit(st, ctx) ? el('button', { type: 'button', class: 'btn btn--ghost btn--small', onclick: () => startEdit(st, r.m.id, date) }, '直す') : null
                )
              );
            })
          )
        : el('p', { class: 'att-empty' }, '今日シフトがある人はいません。'),
      off.length ? el('p', { class: 'att-off' }, el('b', null, '今日の休み　'), off.map((x) => `${x.m.name}${x.plan.kind === 'paid' ? '（有給）' : ''}`).join('・')) : null
    );
  }

  // ---- カレンダー（12/1〜 v61 幹部の画面）：月のカレンダーに、打刻漏れ・確認待ち・修正済み・済（人数） ----
  //   今日までの日だけ。日を押すと、その日の人（確認待ちは 認める／認めない、打刻漏れは 直す）
  //   打刻漏れ：退勤の打刻がない日と、予定（出勤・社用）があるのに出勤の打刻がない日（今日より前）
  const CAL_ORDER = { miss: 0, pend: 1, ok: 2, work: 3 };
  function calItems(st, ctx) {
    const today = A().nowJst().date;
    const pend = A().pendingExceptions(st.data.punches, st.data.checks);
    const byDate = new Map();
    for (const r of table(st, ctx)) {
      for (const d of r.days) {
        if (d.date > today) continue;
        const mine = pend.filter((p) => p.staffId === r.staff.id && p.date === d.date);
        const working = d.plan && (d.plan.kind === 'work' || d.plan.kind === 'business');
        const times = `出勤 ${A().shortTime(d.in) || '—'} ／ 退勤 ${A().shortTime(d.out) || '—'}`;
        let x = null;
        if (mine.length) x = { kind: 'pend', text: times };
        else if (d.missingOut) x = { kind: 'miss', text: `出勤 ${A().shortTime(d.in)}・退勤の打刻がありません` };
        else if (!d.in && working && d.date < today) x = { kind: 'miss', text: `出勤の打刻がありません（予定 ${A().planLabel(d.plan)}）` };
        else if (d.edited) x = { kind: 'ok', text: `${times}（修正済み）` };
        else if (d.in) x = { kind: 'work', text: times };
        if (!x) continue;
        byDate.set(d.date, (byDate.get(d.date) || []).concat({ ...x, staff: r.staff, punches: mine }));
      }
    }
    return { byDate, pend };
  }
  function calView(st, ctx) {
    const C = K.mgrCalendar;
    const { date: today, month: curMonth } = A().nowJst();
    const { byDate, pend } = calItems(st, ctx);
    const all = [...byDate.values()].flat();
    const n = (k) => all.filter((x) => x.kind === k).length;
    const closed = A().isClosed(st.month);
    const endDate = `${st.month}-${String(K.calc.monthDates(st.month).length).padStart(2, '0')}`;
    const due = !closed && st.month <= curMonth ? { label: '勤怠の修正・確認の期限', date: C.untilLabel(endDate).replace(/まで$/, '20時まで'), left: Math.max(0, Math.round((Date.parse(endDate) - Date.parse(today)) / 86400000)) } : null;
    const viewOnly = ctx.canEditStore && !ctx.canEditStore(st.storeId);
    const top = C.topCard({
      stores: ctx.stores,
      storeSub: '店舗', // 担当していない「見るだけ」の店舗も入るため
      storeId: st.storeId,
      onStore: (id) => { st.storeId = id; st.calDate = null; st.editing = null; K.app.rerender(); },
      due,
      counters: [
        { key: 'miss', label: '打刻漏れ', value: `${n('miss')}件` },
        { key: 'pend', label: '確認待ち', value: `${pend.length}件` },
        { key: 'ok', label: '修正済み', value: `${n('ok')}件` },
      ],
      filter: st.calFilter,
      onFilter: (key) => { st.calFilter = key; K.app.rerender(); },
      extra: viewOnly ? el('p', { class: 'mgr-top__note' }, '担当していない店舗なので、見るだけです。') : closed ? el('p', { class: 'mgr-top__note' }, `${Number(st.month.slice(5))}月は締めました。直せるのは管理者だけです。`) : null,
    });
    const cal = C.calendar({
      month: st.month,
      closed: () => '',
      chipsOf: (date) => {
        const list = byDate.get(date) || [];
        const out = [];
        for (const [k, t] of [['miss', '漏れ'], ['pend', '確認'], ['ok', '修正']]) {
          const c = list.filter((x) => x.kind === k).length;
          if (c) out.push({ key: k, text: `${t} ${c}` });
        }
        if (!out.length && list.length) out.push({ key: 'work', text: `済 ${list.length}` });
        return out;
      },
      selected: st.calDate,
      onSelect: (date) => { st.calDate = date; K.app.rerender(); },
      filter: st.calFilter,
      legend: [['miss', '漏れ＝打刻漏れ'], ['pend', '確認＝お店の外などの打刻・確認待ち'], ['ok', '修正済み'], ['work', '済＝問題なし（人数）']],
    });
    return el('div', { class: 'att-cal' }, top, cal, calDay(st, ctx, byDate, today));
  }
  function calDay(st, ctx, byDate, today) {
    const date = st.calDate;
    const C = K.mgrCalendar;
    if (!date) return el('section', { class: 'mgr-day' }, el('p', { class: 'hint hint--left' }, '日にちを押すと、その日の打刻と、直すもの・確かめるものが出ます。'));
    const head = el('h3', { class: 'mgr-day__title' }, C.dayTitle(date));
    if (date > today) return el('section', { class: 'mgr-day' }, head, el('p', { class: 'mgr-empty' }, 'まだ先の日です。'));
    const can = canEdit(st, ctx);
    const list = (byDate.get(date) || []).slice().sort((a, b) => CAL_ORDER[a.kind] - CAL_ORDER[b.kind]);
    const chip = (key, t) => el('span', { class: `mgr-chip2 mgr-chip2--${key}` }, t);
    const rows = list.map((x) => {
      let acts;
      let sub = x.text;
      if (x.kind === 'pend') {
        sub = [x.text, ...x.punches.map((p) => `${A().TYPES[p.type]} ${A().timeOf(A().punchAt(p))}：${A().REASONS[p.reason] || '理由なし'}${p.note ? `「${p.note}」` : ''}${p.geo && p.geo.dist != null ? `（お店から約 ${p.geo.dist}m）` : ''}`)].join('\n');
        acts = can ? x.punches.map((p) => el('span', { class: 'mgr-day__acts' }, el('button', { type: 'button', class: 'btn btn--ghost btn--small', onclick: (ev) => decideUI(st, ctx, p, 'ng', ev.currentTarget) }, '認めない'), el('button', { type: 'button', class: 'btn btn--primary btn--small', onclick: (ev) => decideUI(st, ctx, p, 'ok', ev.currentTarget) }, '認める'))) : chip('pend', '確認待ち');
      } else if (x.kind === 'miss') {
        acts = can ? el('button', { type: 'button', class: 'btn btn--primary btn--small', onclick: () => startEdit(st, x.staff.id, date, 'cal') }, '直す') : chip('miss', '打刻漏れ');
      } else acts = x.kind === 'ok' ? chip('ok', '修正済み') : chip('work', '済');
      return el('li', { class: `mgr-day__row att-cal__row is-${x.kind}` }, el('span', { class: 'mgr-day__name' }, x.staff.name, el('span', { class: 'mgr-day__sub' }, sub)), acts);
    });
    return el('section', { class: 'mgr-day' }, head, rows.length ? el('ul', { class: 'mgr-day__list' }, rows) : el('p', { class: 'mgr-empty' }, 'この日の打刻はありません。'));
  }

  // ---- 月の表 ----
  function monthView(st, ctx) {
    const rows = table(st, ctx);
    if (!rows.length) return el('p', { class: 'att-empty' }, 'スタッフがいません。');
    if (!st.staffId || !rows.some((r) => r.staff.id === st.staffId)) st.staffId = rows[0].staff.id;
    const row = rows.find((r) => r.staff.id === st.staffId);
    const editable = canEdit(st, ctx);
    const logs = st.data.logs.filter((l) => l.staffId === st.staffId).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return el(
      'div',
      { class: 'att-month' },
      el(
        'div',
        { class: 'att-people', role: 'group', 'aria-label': 'スタッフを選ぶ' },
        rows.map((r) => el('button', { type: 'button', class: `att-chip${r.staff.id === st.staffId ? ' is-selected' : ''}`, 'aria-pressed': String(r.staff.id === st.staffId), onclick: () => { st.staffId = r.staff.id; st.editing = null; K.app.rerender(); } }, r.staff.name, formerTag(r.staff), r.total.shortDays || r.total.missingOut ? el('i', { class: 'att-warn-dot', 'aria-label': '確認が必要な日あり' }) : null))
      ),
      st.editing ? editForm(st, ctx, rows) : null,
      el(
        'div',
        { class: 'att-scroll' },
        el(
          'table',
          { class: 'att-table' },
          el('thead', null, el('tr', null, ['日付', '予定', '開始', '終了', '休憩', '外出', '労働', '残業', ''].map((h) => el('th', null, h)))),
          el(
            'tbody',
            null,
            row.days.map((d) => {
              const wd = K.calc.weekdayOf(d.date);
              const plan = d.plan;
              const blank = !d.in && !d.out && plan && plan.kind !== 'work' && plan.kind !== 'business';
              const marks = A().marksOf(d).filter((m) => m !== '修正' && m !== '有給');
              return el(
                'tr',
                { class: `${wd === 0 ? 'is-sun' : wd === 6 ? 'is-sat' : ''}${d.short || d.missingOut ? ' is-warn' : ''}` },
                el('th', { scope: 'row' }, md(d.date), marks.length ? el('small', { class: 'att-marks' }, marks.join('・')) : null),
                el('td', null, A().planLabel(plan)),
                blank ? el('td', { colspan: '6', class: 'att-muted' }, A().planLabel(plan)) : [
                  el('td', null, A().shortTime(d.in) || '—', d.edited ? el('small', { class: 'att-fixed' }, '修正') : null),
                  el('td', { class: d.missingOut ? 'att-bad' : '' }, d.out ? A().shortTime(d.out) : d.missingOut ? '未入力' : '—'),
                  el('td', { class: d.short ? 'att-bad' : '' }, hrs(d.breakMin)),
                  el('td', null, hrs(d.outMin)),
                  el('td', null, d.workMin != null ? A().hours(d.workMin) : '—'),
                  el('td', null, hrs(d.overMin)),
                ],
                el('td', null, editable ? el('button', { type: 'button', class: 'btn btn--ghost btn--small', 'aria-label': `${md(d.date)}を直す`, onclick: () => startEdit(st, row.staff.id, d.date) }, '直す') : null)
              );
            })
          ),
          el('tfoot', null, el('tr', null, el('th', { scope: 'row' }, '合計'), el('td', null, ''), el('td', { colspan: '2' }, `出勤 ${row.total.workDays}日${row.total.paidDays ? `・有給 ${row.total.paidDays}日` : ''}`), el('td', null, A().hours(row.total.breakMin)), el('td', null, A().hours(row.total.outMin)), el('td', null, A().hours(row.total.workMin)), el('td', null, A().hours(row.total.overMin)), el('td', null, '')))
        )
      ),
      el('p', { class: 'att-note' }, '時間は「時間」の単位（1.5＝1時間30分）。労働＝終了−開始−休憩−外出。残業＝労働−予定の労働（予定の時間−勤務パターンの休憩）。0時を過ぎた退勤は「25:30」のように出します。'),
      el('p', { class: 'att-note' }, editable ? '赤は休憩不足（6時間をこえる日は45分・8時間をこえる日は60分）と退勤の打ち忘れ。日付の「直す」で直せます。' : ctx.canEditStore && !ctx.canEditStore(st.storeId) ? '担当していない店舗なので、見る・出力だけです。' : `${Number(st.month.slice(5))}月は締めました。直せるのは管理者だけです。`),
      logs.length
        ? el('details', { class: 'att-logs' }, el('summary', null, `修正の記録（${logs.length}件）`), el('ul', null, logs.map((l) => el('li', null, `${md(l.date)}　${l.from ? `${A().shortTime(l.from.in) || '—'}〜${A().shortTime(l.from.out) || '—'}` : '（打刻のまま）'} → ${A().shortTime(l.to.in) || '—'}〜${A().shortTime(l.to.out) || '—'}　理由：${l.reason}　（${l.role === 'owner' ? '管理者' : '幹部'} ${l.by === ctx.email ? 'あなた' : l.by}・${stamp(l.at)}）`))))
        : null
    );
  }

  function stamp(iso) {
    const d = new Date(iso);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  // from：'cal' ならカレンダーから（保存・やめるのあと、カレンダーに戻る）
  function startEdit(st, staffId, date, from) {
    st.backTo = from || null;
    st.sub = 'month';
    st.staffId = staffId;
    st.editing = { staffId, date, msg: '', vals: {} };
    K.app.rerender();
    setTimeout(() => {
      const f = document.getElementById('att-in');
      if (f) f.focus();
    }, 0);
  }

  function editForm(st, ctx, rows) {
    const e = st.editing;
    const row = rows.find((r) => r.staff.id === e.staffId);
    const d = row && row.days.find((x) => x.date === e.date);
    if (!d) return null;
    // 入れた値は、保存できなかったとき（理由がない など）も消さない
    const keep = (id, value) => (Object.prototype.hasOwnProperty.call(e.vals, id) ? e.vals[id] : value || '');
    const remember = (ev) => (e.vals[ev.currentTarget.id] = ev.currentTarget.value);
    // 「25:30」（翌日）は、時刻の欄では「01:30」と出す（保存するときに翌日に戻す）
    const clock = (t) => {
      const m = A().toMinX(t);
      return m == null ? '' : A().fromMin(m % (24 * 60));
    };
    const timeInput = (id, value, label) => el('label', { class: 'att-field' }, el('span', null, label), el('input', { type: 'time', id, class: 'field__input', value: keep(id, clock(value)), step: '60', oninput: remember, onchange: remember }));
    const br = d.breaks.length ? d.breaks : [{ s: '', e: '' }];
    const breakRows = [...br, { s: '', e: '' }].slice(0, 3);
    const outRows = [...(d.outs || []), { s: '', e: '' }, { s: '', e: '' }].slice(0, Math.min(6, Math.max(2, (d.outs || []).length + 1)));
    return el(
      'section',
      { class: 'att-edit', role: 'region', 'aria-label': '時刻を直す' },
      el('h3', null, `${md(e.date)}　${row.staff.name} の時刻を直す`),
      el('p', { class: 'att-note' }, `予定：${A().planLabel(d.plan)}　／　今：${d.in ? `${A().shortTime(d.in)}〜${A().shortTime(d.out) || '未入力'}` : '打刻なし'}${d.edited ? '（修正済み）' : ''}`),
      el('div', { class: 'att-grid' }, timeInput('att-in', d.in, '出勤'), timeInput('att-out', d.out, '退勤')),
      el('p', { class: 'att-sub' }, '休憩（開始・戻り）'),
      breakRows.map((b, i) => el('div', { class: 'att-grid' }, timeInput(`att-bs-${i}`, b.s, `休憩${i + 1} 開始`), timeInput(`att-be-${i}`, b.e, `休憩${i + 1} 戻り`))),
      el('p', { class: 'att-sub' }, '外出（出・戻り）　労働時間から引きます'),
      outRows.map((b, i) => el('div', { class: 'att-grid' }, timeInput(`att-os-${i}`, b.s, `外出${i + 1} 出`), timeInput(`att-oe-${i}`, b.e, `外出${i + 1} 戻り`))),
      el('p', { class: 'att-note' }, '0時を過ぎて退勤したときは、そのまま「1:30」のように入れてください（翌朝5時までは、翌日の時刻として数えます）。'),
      el('label', { class: 'att-field att-field--wide' }, el('span', null, '直す理由（必ず・50文字まで）'), el('input', { type: 'text', id: 'att-reason', class: 'field__input', maxlength: '50', placeholder: '例：打ち忘れのため・タブレットが動かなかった', value: keep('att-reason', ''), oninput: remember })),
      e.msg ? el('p', { class: 'form-error', role: 'alert' }, e.msg) : null,
      el(
        'div',
        { class: 'att-actions' },
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn--primary',
            onclick: async () => {
              const v = (id) => {
                const x = document.getElementById(id);
                if (x) e.vals[id] = x.value;
                return (x && x.value) || '';
              };
              const breaks = breakRows.map((_, i) => ({ s: v(`att-bs-${i}`), e: v(`att-be-${i}`) }));
              const outs = outRows.map((_, i) => ({ s: v(`att-os-${i}`), e: v(`att-oe-${i}`) }));
              try {
                const staff = ctx.staffOf(st.storeId).find((m) => m.id === e.staffId);
                const rec = await A().saveEdit({ staffId: e.staffId, storeId: st.storeId, date: e.date, in: v('att-in'), out: v('att-out'), breaks, outs, reason: v('att-reason'), email: ctx.email, role: ctx.role, before: d.in || d.out ? d : null });
                st.data.edits = st.data.edits.filter((x) => !(x.staffId === rec.staffId && x.date === rec.date)).concat(rec);
                st.data.logs = st.data.logs.concat({ targetId: rec.id, staffId: rec.staffId, storeId: rec.storeId, date: rec.date, month: rec.month, from: d.in || d.out ? { in: d.in, out: d.out } : null, to: { in: rec.in, out: rec.out, outs: rec.outs }, reason: rec.reason, by: rec.by, role: rec.role, at: rec.at });
                st.editing = null;
                if (st.backTo) { st.sub = st.backTo; st.backTo = null; }
                st.msg = { ok: true, text: `${md(e.date)}の${staff ? staff.name : ''}の時刻を直しました。` };
              } catch (err) {
                e.msg = err.message;
              }
              K.app.rerender();
            },
          },
          '保存'
        ),
        el('button', { type: 'button', class: 'btn btn--ghost', onclick: () => { st.editing = null; if (st.backTo) { st.sub = st.backTo; st.backTo = null; } K.app.rerender(); } }, 'やめる')
      )
    );
  }

  // ---- 集計表 ----
  function summaryView(st, ctx) {
    const closed = A().isClosed(st.month);
    if (!A().isSummaryUnlocked()) {
      const input = el('input', { type: 'password', id: 'att-pass', class: 'field__input', autocomplete: 'off', placeholder: '集計表のパスワード' });
      const open = async () => {
        try {
          await A().unlockSummary(input.value, st.settings);
          st.msg = null;
        } catch (err) {
          st.msg = { ok: false, text: err.message };
        }
        K.app.rerender();
      };
      input.addEventListener('keydown', (ev) => ev.key === 'Enter' && open());
      return el(
        'div',
        { class: 'att-lock' },
        el('p', { class: 'att-lock__icon', 'aria-hidden': 'true' }, '🔒'),
        el('h3', null, '集計表のパスワード'),
        el('p', { class: 'att-note' }, st.settings && st.settings.summaryHash ? '給与に関わる内容なので、パスワードを入れて開きます。' : 'パスワードがまだ決まっていません。管理者が 設定 › 勤怠 で決めてください。'),
        el('div', { class: 'att-lock__row' }, input, el('button', { type: 'button', class: 'btn btn--primary', onclick: open }, '開く'))
      );
    }
    const rows = table(st, ctx);
    const combinedRes = attachCombined(st, ctx, rows);
    const store = ctx.stores.find((s) => s.id === st.storeId);
    // 出力する人：全員（1人1枚）か、1人だけ（11/12〜）
    if (st.outStaff && !rows.some((r) => r.staff.id === st.outStaff)) st.outStaff = '';
    const picked = st.outStaff ? rows.filter((r) => r.staff.id === st.outStaff) : rows;
    const args = { store, month: st.month, rows: picked };
    const who = el(
      'label',
      { class: 'att-field att-field--wide att-out-who' },
      el('span', null, '出力する人'),
      el(
        'select',
        { id: 'att-out-staff', class: 'field__input', onchange: (ev) => { st.outStaff = ev.currentTarget.value; K.app.rerender(); } },
        el('option', { value: '', selected: !st.outStaff }, `全員（${rows.length}人・1人1枚）`),
        rows.map((r) => el('option', { value: r.staff.id, selected: st.outStaff === r.staff.id }, r.staff.name))
      )
    );
    // 見かた（11/13〜）：全体（全員の集計）か、個人（会社の勤怠集計表の形。‹ › でほかの人へ）
    const view = st.sumView === 'person' && rows.length ? 'person' : st.sumView === 'both' && combinedRes.count ? 'both' : 'all';
    const openPerson = (id) => {
      st.sumView = 'person';
      st.personId = id;
      K.app.rerender();
    };
    const tabs = el(
      'div',
      { class: 'segment att-sumtabs', role: 'tablist', 'aria-label': '集計表の見かた' },
      [['all', '全体'], ['person', '個人'], ...(combinedRes.count ? [['both', '2店舗の合計']] : [])].map(([k, t]) => el('button', { type: 'button', role: 'tab', class: `segment__btn${view === k ? ' is-selected' : ''}`, 'aria-selected': String(view === k), disabled: k === 'person' && !rows.length, onclick: () => { st.sumView = k; K.app.rerender(); } }, t))
    );
    let body;
    if (view === 'all') {
      body = el(
        'div',
        { class: 'att-scroll' },
        el(
          'table',
          { class: 'att-table att-table--sum' },
          el('thead', null, el('tr', null, A().SUMMARY_HEAD.map((h) => el('th', null, h)))),
          el('tbody', null, rows.map((r) => el('tr', null, A().summaryRow(r).map((c, i) => (i ? el('td', { class: (i === 8 && r.total.shortDays) || (i === 9 && r.total.missingOut) ? 'att-bad' : '' }, c) : el('th', { scope: 'row' }, el('button', { type: 'button', class: 'att-sum-name', title: `${c}の勤怠集計表を見る`, onclick: () => openPerson(r.staff.id) }, c, r.linked ? el('span', { class: 'att-two' }, '2店舗') : null))))))),
          el('tfoot', null, el('tr', null, A().totalRow(rows).map((c, i) => (i ? el('td', null, c) : el('th', { scope: 'row' }, c)))))
        )
      );
    } else if (view === 'both') {
      body = combinedView(rows, combinedRes);
    } else {
      if (!st.personId || !rows.some((r) => r.staff.id === st.personId)) st.personId = rows[0].staff.id;
      const i = rows.findIndex((r) => r.staff.id === st.personId);
      const go = (n) => {
        st.personId = rows[(i + n + rows.length) % rows.length].staff.id;
        K.app.rerender();
      };
      const one = rows.length < 2;
      body = el(
        'div',
        { class: 'att-person' },
        el(
          'div',
          { class: 'att-person__nav' },
          el('button', { type: 'button', class: 'att-person__arrow', 'aria-label': '前の人', disabled: one, onclick: () => go(-1) }, '‹'),
          el('p', { class: 'att-person__who', 'aria-live': 'polite' }, el('b', null, rows[i].staff.name, formerTag(rows[i].staff)), el('span', null, `${i + 1} / ${rows.length}`)),
          el('button', { type: 'button', class: 'att-person__arrow', 'aria-label': '次の人', disabled: one, onclick: () => go(1) }, '›')
        ),
        el('div', { class: 'att-paper' }, A().sheetPage(rows[i], { store, month: st.month }))
      );
    }
    return el(
      'div',
      { class: 'att-summary' },
      el('p', { class: 'att-note' }, closed ? `締め済み（${Number(st.month.slice(5))}月の最終日 20:00）` : `締めの前です（${Number(st.month.slice(5))}月の最終日 20:00 に締めます）。数字は今の時点のものです。`),
      tabs,
      view === 'all' ? el('p', { class: 'att-note' }, '名前を押すと、その人の勤怠集計表を見られます。') : null,
      body,
      who,
      el(
        'div',
        { class: 'att-actions' },
        el('button', { type: 'button', class: 'btn btn--primary', onclick: () => saveOut(args, 'pdf') }, 'PDF'),
        el('button', { type: 'button', class: 'btn btn--primary', onclick: () => saveOut(args, 'excel') }, 'Excel'),
        el('button', { type: 'button', class: 'btn btn--ghost', onclick: () => { A().lockSummary(); K.app.rerender(); } }, '閉じる（鍵をかける）')
      ),
      el('p', { class: 'att-note' }, 'PDF・Excel は、会社の勤怠集計表の形（1人1枚・A4 縦）です。全員のときは、1枚目が全体の集計表、2枚目から1人1枚です。スマホでは共有メニューが開くので、「プリント」「ファイルに保存」などを選びます。'),
      sendBox(st, args),
      el('p', { class: 'att-note' }, '時間は小数第1位（四捨五入）。月の合計は、分のまま足してから四捨五入します。')
    );
  }

  // ---- 出力と送信（11/14〜）：PDF もファイルを作る（ホーム画面のアプリでは印刷の画面が開かないことがあるため） ----
  const MAIL_KEY = 'shift-app.attendance.mailTo';
  function savedMailTo() {
    try {
      return localStorage.getItem(MAIL_KEY) || '';
    } catch (e) {
      return '';
    }
  }
  function rememberMailTo(v) {
    try {
      localStorage.setItem(MAIL_KEY, v);
    } catch (e) {
      /* 覚えられなくても送れる */
    }
  }
  function outFile(args, kind) {
    return kind === 'pdf' ? A().pdfFile(args) : A().excelFile(args);
  }
  async function saveOut(args, kind) {
    let file;
    try {
      file = outFile(args, kind);
    } catch (err) {
      K.app.toast(`ファイルを作れませんでした（${err.message}）`);
      return;
    }
    const r = await K.exporter.saveFiles([file]);
    if (r === 'downloaded') K.app.toast(`${kind === 'pdf' ? 'PDF' : 'Excel'} のファイルを保存しました`);
  }
  const MAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  async function sendOut(st, args, kind) {
    const to = (st.mailTo || '').trim();
    if (!MAIL_RE.test(to)) {
      st.mailError = '送り先のメールアドレスを、正しく入れてください（半角）。';
      K.app.rerender();
      return;
    }
    if (st.mailError) {
      st.mailError = '';
      K.app.rerender();
    }
    rememberMailTo(to);
    let file;
    try {
      file = outFile(args, kind);
    } catch (err) {
      K.app.toast(`ファイルを作れませんでした（${err.message}）`);
      return;
    }
    const subject = file.name.replace(/\.(pdf|xlsx)$/, '');
    const r = await K.exporter.sendFiles([file], { to, subject });
    if (r === 'mail') K.app.toast('ファイルを保存して、メールの画面を開きました。保存したファイルを添付してください');
    else if (r === 'failed') K.app.toast('共有メニューを開けませんでした。上の「PDF」「Excel」で保存してから、メールに添付してください');
  }
  // 送り先のアドレスと「PDF を送る」「Excel を送る」
  function sendBox(st, args) {
    if (st.mailTo == null) st.mailTo = savedMailTo();
    return el(
      'div',
      { class: 'att-send' },
      el('label', { class: 'att-field att-field--wide' }, el('span', null, '送り先のメールアドレス'), el('input', { id: 'att-mail-to', class: 'field__input', type: 'email', inputmode: 'email', autocomplete: 'email', placeholder: '例：jimu@example.com', value: st.mailTo, oninput: (ev) => { st.mailTo = ev.currentTarget.value; } })),
      st.mailError ? el('p', { class: 'att-send__error', role: 'alert' }, st.mailError) : null,
      el(
        'div',
        { class: 'att-actions' },
        el('button', { type: 'button', class: 'btn btn--primary', id: 'att-send-pdf', onclick: () => sendOut(st, args, 'pdf') }, 'PDF を送る'),
        el('button', { type: 'button', class: 'btn btn--primary', id: 'att-send-excel', onclick: () => sendOut(st, args, 'excel') }, 'Excel を送る')
      ),
      el('p', { class: 'att-note' }, 'スマホでは、アドレスをコピーしてから共有メニューが開きます。「メール」を選び、宛先の欄に貼り付けて送ってください。パソコンでは、ファイルを保存してからメールの画面が開くので、ファイルを添付してください。アドレスは、この端末に覚えておきます。')
    );
  }

  function closedBanner() {
    const n = A().closedNotice();
    return n ? el('p', { class: 'att-banner', role: 'status' }, `🔔 ${Number(n.month.slice(5))}月の勤怠を締めました（最終日 20:00）。集計表ができました。`) : null;
  }

  // 管理者・幹部で共通の中身。ctx = { key, role（owner/manager）, email, stores, staffOf(storeId), planSource(storeId, month) → planOf }
  function panel(ctx) {
    const st = stateFor(ctx.key, ctx);
    if (!st.storeId) return el('p', { class: 'att-empty' }, '店舗がありません。');
    ensure(st, ctx);
    const monthNav = el(
      'div',
      { class: 'month-nav att-monthnav' },
      el('button', { type: 'button', class: 'month-nav__btn', 'aria-label': '前の月', onclick: () => { st.month = shift(st.month, -1); st.editing = null; st.calDate = null; K.app.rerender(); } }, '◀'),
      el('span', { class: 'month-nav__label' }, K.requests.monthLabel(st.month)),
      el('button', { type: 'button', class: 'month-nav__btn', 'aria-label': '次の月', onclick: () => { st.month = shift(st.month, 1); st.editing = null; st.calDate = null; K.app.rerender(); } }, '▶')
    );
    const subs = el(
      'div',
      { class: 'segment segment--compact att-subs', role: 'tablist', 'aria-label': '勤怠の表示' },
      [...(ctx.calendar ? [['cal', 'カレンダー']] : []), ['today', '今日'], ['month', '月の表'], ['summary', '集計表']].map(([k, t]) => el('button', { type: 'button', role: 'tab', class: `segment__btn${st.sub === k ? ' is-selected' : ''}`, 'aria-selected': String(st.sub === k), onclick: () => { st.sub = k; st.msg = null; st.backTo = null; if (k === 'today') st.month = A().nowJst().month; K.app.rerender(); } }, t))
    );
    const storeChips =
      ctx.stores.length > 1 && ctx.showStoreChips !== false && st.sub !== 'cal'
        ? el('div', { class: 'att-stores' }, ctx.stores.map((s) => el('button', { type: 'button', class: `req-choice${s.id === st.storeId ? ' is-selected' : ''}`, onclick: () => { st.storeId = s.id; st.editing = null; K.app.rerender(); } }, s.name, ctx.canEditStore && !ctx.canEditStore(s.id) ? el('small', { class: 'att-viewonly' }, '見るだけ') : null)))
        : null;
    let body;
    if (st.error) body = el('p', { class: 'form-error' }, st.error);
    else if (!st.data || st.dataKey !== `${st.storeId}|${st.month}`) body = el('p', { class: 'att-empty' }, '読み込んでいます…');
    else body = st.sub === 'cal' ? calView(st, ctx) : st.sub === 'today' ? todayView(st, ctx) : st.sub === 'month' ? monthView(st, ctx) : summaryView(st, ctx);
    return el(
      'div',
      { class: 'att' },
      closedBanner(),
      subs,
      storeChips,
      st.sub !== 'today' ? monthNav : null,
      st.msg && st.msg.text ? el('p', { class: st.msg.ok ? 'sync__result' : 'form-error', role: 'status' }, st.msg.text) : null,
      body
    );
  }

  function shift(month, n) {
    const [y, m] = month.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + n, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  // ---- 管理者の画面（下のタブ「勤怠」） ----

  // 管理者の予定：作成中を含むシフト表（storage）から
  function adminPlan(storeId, month) {
    const store = K.storage.getStore(storeId);
    const map = K.calc.shiftMap(month, storeId);
    return (staffId, date) => {
      const s = map.get(`${staffId}|${date}`);
      if (!s) return store && K.calc.isStoreClosed(store, date) ? { kind: 'closed', t: '定休' } : null;
      if (s.kind === 'work' || s.kind === 'business') {
        const p = K.storage.shiftPattern(s);
        return { kind: s.kind, start: p ? p.start : '', end: p ? p.end : '', t: p ? `${U.formatTime(p.start)}〜${U.formatTime(p.end)}` : '' };
      }
      if (s.kind === 'paid') return { kind: 'paid', t: '有給' };
      return { kind: 'off', t: '休み' };
    };
  }

  // 集計表に出すスタッフの情報（表示名・従業員番号・氏名・職種）
  function staffInfo(m) {
    // personId：「ほかの店舗の同じ人」のつながり（12/1〜 2店舗の合計に使う。幹部は名簿から読む）
    return { id: m.id, name: m.name, fullName: m.fullName || '', employeeNo: m.employeeNo || '', position: m.position || m.role || '', personId: m.personId || null };
  }
  // その店舗で使える勤務パターンの開始・終了・休憩（残業の計算の「予定の労働」に使う）
  function storePatterns(storeId) {
    return K.storage
      .getPatterns({ storeId })
      .map((p) => ({ start: p.start, end: p.end, breakMinutes: p.breakMinutes }));
  }
  // 幹部が担当していない店舗の集計表のための、前の2か月〜次の月
  function nearMonths() {
    const { month } = A().nowJst();
    const [y, m] = month.split('-').map(Number);
    return [-2, -1, 0, 1].map((n) => {
      const d = new Date(Date.UTC(y, m - 1 + n, 1));
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    });
  }
  // 有給の日（「有給」の印のため）
  function paidDays(storeId) {
    const out = [];
    for (const mo of nearMonths()) for (const [key, sh] of K.calc.shiftMap(mo, storeId)) if (sh && sh.kind === 'paid') out.push(key);
    return out;
  }
  // 確定した月の予定（確定シフトの写しと同じマス。作成中の月は入れない＝幹部は担当店舗の確定シフトしか見られない決まりのまま）
  function confirmedRosters(storeId) {
    const out = [];
    for (const mo of nearMonths()) {
      if (!K.storage.getPublication(storeId, mo) || !K.published) continue;
      try {
        out.push({ month: mo, days: K.published.build(storeId, mo).days.map((d) => ({ date: d.date, cells: d.cells })) });
      } catch (err) {
        console.warn('確定シフトを名簿に入れられませんでした', err && err.message);
      }
    }
    return out;
  }

  let directorySynced = false;
  // iPad に出す名前の一覧（名前と ID だけ）と、集計表用の名簿（11/12〜）を、管理者のデータから作り直す（画面を開いたとき・スタッフを直したとき）
  async function syncDirectories({ force } = {}) {
    if ((directorySynced && !force) || !A().backend() || !A().backend().saveKioskDirectory) return;
    directorySynced = true;
    const now = new Date().toISOString();
    try {
      for (const store of K.storage.getStores()) {
        const list = K.storage.getStaff({ storeId: store.id });
        await A().backend().saveKioskDirectory(store.id, { storeId: store.id, staff: list.map((m) => ({ id: m.id, name: m.name })), updatedAt: now });
      }
    } catch (err) {
      directorySynced = false;
      console.warn('タブレットの名前の一覧を更新できませんでした', err && err.message);
      return;
    }
    if (!A().backend().saveAttendanceDirectory) return;
    try {
      for (const store of K.storage.getStores()) {
        await A().backend().saveAttendanceDirectory(store.id, {
          storeId: store.id,
          storeName: store.name,
          order: Number.isFinite(store.order) ? store.order : 0,
          staff: K.storage.getStaff({ storeId: store.id }).map(staffInfo),
          patterns: storePatterns(store.id),
          paid: paidDays(store.id),
          rosters: confirmedRosters(store.id),
          updatedAt: now,
        });
      }
    } catch (err) {
      // ルールをまだ公開していないときなど（iPad の名前の一覧には関係しない）
      console.warn('集計表用の名簿を更新できませんでした', err && err.message);
    }
  }

  function render(container) {
    if (!K.storage.isCloud() || !A().backend()) {
      container.append(el('section', { class: 'card' }, el('h2', { class: 'card__title' }, '勤怠'), el('p', { class: 'hint hint--left' }, '勤怠は共有モード（ログインして使うとき）で使えます。')));
      return;
    }
    syncDirectories();
    const user = K.app.cloudUser();
    const stores = K.storage.getStores();
    const cur = K.app.currentStore();
    const ctx = {
      key: 'owner',
      role: 'owner',
      email: String((user && user.email) || '').toLowerCase(),
      stores,
      showStoreChips: false, // 管理者は画面上の店舗の切り替えを使う
      // 12/4〜 削除した人・在籍中を外した人も、その月にその店舗の打刻・修正がある人は出す（月の途中で辞めた・店舗を移った人の勤怠が消えないように）
      //   2店舗の合計（links）では、今もほかの店舗にいる人と「同じ人」でつながっている人も出す
      staffOf: (storeId, opts) => K.storage.getStaff({ storeId }).map(staffInfo).concat(formerOf(storeId, opts)),
      patternsOf: storePatterns,
      planSource: async (storeId, month) => adminPlan(storeId, month),
    };
    const st = stateFor('owner', ctx);
    function formerOf(storeId, opts) {
      const list = K.storage.getFormerStaff ? K.storage.getFormerStaff(storeId) : [];
      if (!list.length) return [];
      const d = st.data && st.dataKey === `${storeId}|${st.month}` ? st.data : st.others && st.others[`${storeId}|${st.month}`] ? st.others[`${storeId}|${st.month}`].data : null;
      const used = new Set(d ? [...(d.punches || []), ...(d.edits || [])].filter((x) => x.storeId === storeId).map((x) => x.staffId) : []);
      const nowPeople = new Set(opts && opts.links ? ctx.stores.flatMap((s) => K.storage.getStaff({ storeId: s.id })).map((m) => m.personId).filter(Boolean) : []);
      return list.filter((m) => used.has(m.id) || (m.personId && nowPeople.has(m.personId))).map((m) => ({ ...staffInfo(m), former: m.former }));
    }
    if (cur && st.storeId !== cur.id && stores.some((s) => s.id === cur.id)) {
      st.storeId = cur.id;
      st.editing = null;
    }
    // 12/1〜 オーナー自身もスタッフとして登録されている（ログイン用のメールが同じ）ときは、上に自分の「打刻」のカード（スマホの打刻・GPS）
    //   選んでいる店舗の自分の記録で打つ（2店舗に登録があれば、上の店舗の切り替えで選ぶ）。ルールはスタッフ本人の打刻と同じ決まり
    const me = cur && ctx.email ? K.storage.getStaff({ storeId: cur.id }).find((m) => String(m.email || '').toLowerCase() === ctx.email && m.active !== false && !m.deleted) : null;
    if (me && K.phonePunch) {
      const c = K.phonePunch.card(me);
      if (c) container.append(c);
    }
    container.append(el('section', { class: 'card att-card' }, panel(ctx)));
  }

  // スタッフ・幹部の「勤怠の番号（PIN）」：4けたを2回入れて決める（2店舗に登録がある人は、両方の記録に同じ番号）
  const pinMsg = {};
  function pinCard(staffIds, email) {
    if (!K.attendance || !A().backend() || !staffIds || !staffIds.length) return null;
    const key = staffIds.join(',');
    const a = el('input', { type: 'password', inputmode: 'numeric', pattern: '[0-9]*', maxlength: '4', id: 'pin-new', class: 'field__input pin-input', autocomplete: 'off', placeholder: '4けた' });
    const b = el('input', { type: 'password', inputmode: 'numeric', pattern: '[0-9]*', maxlength: '4', id: 'pin-again', class: 'field__input pin-input', autocomplete: 'off', placeholder: 'もう一度' });
    const m = pinMsg[key];
    return el(
      'div',
      { class: 'pin-card' },
      el('p', { class: 'pin-card__title' }, '勤怠の番号（PIN）'),
      el('p', { class: 'hint hint--left' }, 'お店のタブレットで出勤・退勤を打つときに使う4けたの番号です。人に教えないでください。決め直すこともできます。'),
      el('div', { class: 'pin-card__row' }, a, b),
      m ? el('p', { class: m.ok ? 'sync__result' : 'form-error', role: 'status' }, m.text) : null,
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn--primary btn--block',
          onclick: async () => {
            if (!A().validPin(a.value)) pinMsg[key] = { ok: false, text: '番号は4けたの数字にしてください。' };
            else if (a.value !== b.value) pinMsg[key] = { ok: false, text: '2回入れた番号が違います。' };
            else {
              try {
                for (const id of staffIds) await A().setPin(id, a.value, { email });
                pinMsg[key] = { ok: true, text: '番号を決めました。お店のタブレットで使えます。' };
              } catch (err) {
                pinMsg[key] = { ok: false, text: `決められませんでした（${err.message}）` };
              }
            }
            K.app.rerender();
            // 結果が見えるように、アカウントの欄を開いたままにする
            setTimeout(() => {
              const d = document.querySelector('#screen .req-account');
              if (d) d.open = true;
              const c = document.querySelector('#screen .pin-card');
              if (c && c.scrollIntoView) c.scrollIntoView({ block: 'center' });
            }, 0);
          },
        },
        '番号を決める'
      )
    );
  }

  K.attendanceView = { panel, adminPlan, syncDirectories, staffInfo, storePatterns, pinCard, reset: () => { for (const k of Object.keys(states)) delete states[k]; directorySynced = false; } };
  K.screens = K.screens || {};
  K.screens.attendance = { render };
})();
