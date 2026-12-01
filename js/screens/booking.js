// シフト転記アシスタント（11/20〜「予約サイトへの入力」・12/1〜 v63 で名前を変えて、サイトごとの転記の画面を追加。シフト表 › 予約サイト）
//   確定したシフトを見ながら、coming-soon・SALON BOARD（ホットペッパービューティー）に1人ずつ休みと出勤時間を入れる
// 12/1〜 v63：見かたを3つ（この端末が覚える）
//   ・スタッフごと：今までのカード（両方のサイトのチェック・設定なし）
//   ・SALON BOARD：SALON BOARD と同じ「スタイリスト×日」の表（1〜15日・16〜31日）。マスには SALON BOARD の短縮名（佐・96 など）。1人（1行）ずつ「入力済み」
//   ・coming-soon：1人ずつ、時間ごとのまとまり（③で選ぶもの）と、日曜はじまりのカレンダー（④でチェックする日）
//   ・予約サイトの勤務パターン（bookingPatterns：名前・短縮名・時間）を登録すると、時間が同じものを出す。ないときは「⚠」
//   ・入力漏れ・確かめること（アプリのデータだけで数える。予約サイトの中は読まない）
// 外のサイトへの自動ログイン・自動入力・送信はしない（人がコピー・選択して入れる）
// ・確定した月の、1人ずつの予定（休み・出勤時間）を、月のカレンダーの形で見る
// ・予約サイトごとに「入力した」のチェック（だれが・いつ）。入力のあとにシフトが変わったら「変更あり」で知らせる
// ・予定を文字でコピーできる（予約サイトに入れるときの手元のメモ用）
// ・「設定なし」：予約サイトに載せない人（アシスタントなど）。月ごとではなく、その人に付ける
// チェックは共有のデータ（bookingChecks・管理者だけ）に残す。シフトのデータは見るだけで変えない
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;
  const el = U.el;

  const SITES = [
    ['coming', 'coming-soon', '#7c5cff'],
    ['hpb', 'SALON BOARD', '#e8508c'],
  ];
  let filter = 'all';
  // 12/1〜 v63 見かた（'list'＝スタッフごと・'hpb'・'coming'）。この端末が覚える
  const VIEW_KEY = 'shift-booking-view';
  let mode = (() => {
    try {
      const v = localStorage.getItem(VIEW_KEY);
      return v === 'hpb' || v === 'coming' ? v : 'list';
    } catch (e) {
      return 'list';
    }
  })();
  function setMode(v) {
    mode = v;
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch (e) {
      /* 覚えられなくても使える */
    }
    K.app.rerender();
  }
  let pick = null; // SALON BOARD の表で押したマス { staffId, date }
  let csStaff = null; // coming-soon で見ている人
  let csGroup = null; // coming-soon で選んでいるまとまり
  let showIssues = false;

  // 1人分の月の予定：[{ date, kind: 'work'|'off'|'paid'|'closed'|'none', text }]
  function scheduleOf(member, view) {
    return view.dates.map((date) => {
      const s = view.map.get(`${member.id}|${date}`);
      if (!s) return view.closed.has(date) ? { date, kind: 'closed', text: '定休' } : { date, kind: 'none', text: '' };
      if (s.kind === 'work' || s.kind === 'business') {
        const p = K.storage.shiftPattern(s);
        const t = p ? `${U.formatTime(p.start)}-${U.formatTime(p.end)}` : '';
        // 社用（予約は受けられない日）は、出勤と分けて出す
        if (s.kind === 'business') return { date, kind: 'biz', text: `社用 ${t}`.trim(), short: '社用', start: p ? p.start : '', end: p ? p.end : '' };
        return { date, kind: 'work', text: t, short: p ? `${String(p.start).replace(/^0/, '').replace(/:00$/, '')}-${String(p.end).replace(/^0/, '').replace(/:00$/, '')}` : '', start: p ? p.start : '', end: p ? p.end : '' };
      }
      if (s.kind === 'paid') return { date, kind: 'paid', text: '有給' };
      return { date, kind: 'off', text: '休み' };
    });
  }
  // 予定の「しるし」：チェックのあとに変わったかを見分ける
  function signOf(list) {
    let h = 5381;
    for (const c of list.map((d) => `${d.date}${d.kind}${d.text}`).join('|')) h = ((h * 33) ^ c.codePointAt(0)) >>> 0;
    return h.toString(16);
  }
  const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}（${U.WEEKDAYS[K.calc.weekdayOf(d)]}）`;
  const stamp = (iso) => { const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };

  // 文字でコピー：休みの日と、出勤の日の時間（同じ時間の日はまとめる）
  function scheduleText(member, list, store, month) {
    const offs = list.filter((d) => d.kind === 'off' || d.kind === 'paid' || d.kind === 'closed');
    const byTime = new Map();
    for (const d of list.filter((x) => x.kind === 'work')) byTime.set(d.text, [...(byTime.get(d.text) || []), d.date]);
    const lines = [`【${store.name}】${member.name}さん ${Number(month.slice(5))}月の予定`, `休み：${offs.map((d) => `${Number(d.date.slice(8))}日${d.kind === 'paid' ? '(有給)' : d.kind === 'closed' ? '(定休)' : ''}`).join('・') || 'なし'}`];
    for (const [t, ds] of byTime) lines.push(`${t}：${ds.map((d) => `${Number(d.slice(8))}日`).join('・')}`);
    const biz = list.filter((x) => x.kind === 'biz');
    if (biz.length) lines.push(`社用（予約は受けない）：${biz.map((d) => `${Number(d.date.slice(8))}日`).join('・')}`);
    return lines.join('\n');
  }

  function render(container) {
    const store = K.app.currentStore();
    const month = K.app.state.month;
    const dates = K.calc.monthDates(month);
    const view = { dates, map: K.calc.shiftMap(month, store.id), closed: new Set(dates.filter((d) => K.calc.isStoreClosed(store, d))) };
    const pub = K.storage.getPublication(store.id, month);
    const staff = K.calc.rosterStaff(store.id, month).sort(K.storage.compareRosterStaff(store.id)).filter((m) => m.active !== false);
    // チェックの記録：「店舗|スタッフ|予約サイト」→ 記録（「設定なし」は site='none'）
    const checks = {};
    for (const c of K.storage.getBookingChecks({ storeId: store.id, month })) checks[`${c.staffId}|${c.site}`] = c;
    const key = (id, site) => `${id}|${site}`;
    const me = (K.app.cloudUser && K.app.cloudUser() && K.app.cloudUser().email) || '';
    const save = (fn) => { try { fn(); } catch (err) { K.app.toast(err.message, 3500); } K.app.rerender(); };

    const shift = (delta) => { const [y, m] = month.split('-').map(Number); const d = new Date(y, m - 1 + delta, 1); K.app.setMonth(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`); };
    const head = el(
      'div',
      { class: 'bk-head' },
      el('button', { type: 'button', class: 'text-btn bk-back', onclick: () => K.app.navigate('roster') }, '‹ シフト表'),
      el('div', { class: 'month-nav' }, el('button', { type: 'button', class: 'icon-btn icon-btn--round', 'aria-label': '前の月', onclick: () => shift(-1) }, '◀'), el('h2', { class: 'month-nav__label' }, `${Number(month.slice(0, 4))}年${Number(month.slice(5))}月`), el('button', { type: 'button', class: 'icon-btn icon-btn--round', 'aria-label': '次の月', onclick: () => shift(1) }, '▶')),
      el('span', { class: 'bk-store', style: { '--store-color': store.color } }, store.name)
    );
    if (!pub) {
      container.append(head, el('section', { class: 'card bk-empty' }, el('p', null, `${Number(month.slice(5))}月のシフトは、まだ確定していません。`), el('p', { class: 'hint' }, '確定すると、ここで1人ずつの予定を見て、予約サイトへの入力をチェックできます。')));
      return;
    }

    const rows = staff.map((m) => {
      const list = scheduleOf(m, view);
      const sig = signOf(list);
      const st = Object.fromEntries(SITES.map(([k]) => { const c = checks[key(m.id, k)]; return [k, !c ? 'todo' : c.sig === sig ? 'done' : 'changed']; }));
      // 11/20〜「設定なし」：予約サイトに載せない人（アシスタントなど）。月ごとではなく、その人に付ける（次の月もそのまま）
      const none = Boolean(checks[key(m.id, 'none')]);
      return { m, list, sig, st, none };
    });
    const targets = rows.filter((r) => !r.none);
    const count = (k, s) => targets.filter((r) => r.st[k] === s).length;
    const progress = el(
      'section',
      { class: 'bk-progress' },
      SITES.map(([k, label, color]) =>
        el(
          'div',
          { class: 'bk-prog', style: { '--site-color': color } },
          el('p', { class: 'bk-prog__head' }, el('b', null, label), el('span', null, `${count(k, 'done')}／${targets.length}人 入力済み`)),
          el('div', { class: 'bk-bar' }, el('i', { style: { width: `${targets.length ? Math.round((count(k, 'done') / targets.length) * 100) : 0}%` } })),
          count(k, 'changed') ? el('p', { class: 'bk-prog__warn' }, `⚠ 入力のあとにシフトが変わった人：${count(k, 'changed')}人`) : null,
          rows.length - targets.length ? el('p', { class: 'bk-prog__none' }, `設定なしの人（${rows.length - targets.length}人）は数えていません`) : null
        )
      )
    );
    const todo = (r) => !r.none && SITES.some(([k]) => r.st[k] !== 'done');
    const filters = [['all', '全員', rows.length], ['todo', 'まだの人', rows.filter(todo).length], ['done', '両方入力済み', targets.filter((r) => !todo(r)).length], ['none', '設定なし', rows.length - targets.length]];
    const shown = rows.filter((r) => (filter === 'todo' ? todo(r) : filter === 'done' ? !r.none && !todo(r) : filter === 'none' ? r.none : true));
    const filterBar = el('div', { class: 'bk-filters' }, filters.map(([k, label, n]) => el('button', { type: 'button', class: `pp-tab${filter === k ? ' is-on' : ''}`, onclick: () => { filter = k; K.app.rerender(); } }, el('span', { class: 'pp-tab__label' }, label), el('span', { class: 'pp-tab__num' }, String(n)))));

    const card = (r) => {
      const { m, list } = r;
      const work = list.filter((d) => d.kind === 'work').length;
      const off = list.filter((d) => d.kind === 'off' || d.kind === 'paid').length;
      const biz = list.filter((d) => d.kind === 'biz').length;
      const lead = K.calc.weekdayOf(list[0].date);
      const cells = [...Array(lead).fill(null), ...list];
      const cal = el(
        'div',
        { class: 'bk-cal' },
        ['日', '月', '火', '水', '木', '金', '土'].map((w, i) => el('span', { class: `bk-wd${i === 0 ? ' is-sun' : i === 6 ? ' is-sat' : ''}` }, w)),
        cells.map((d) => (d ? el('span', { class: `bk-day is-${d.kind}`, title: `${md(d.date)} ${d.text || '未入力'}` }, el('b', null, String(Number(d.date.slice(8)))), el('small', null, d.kind === 'work' || d.kind === 'biz' ? d.short : d.kind === 'paid' ? '有給' : d.kind === 'off' ? '休み' : d.kind === 'closed' ? '定休' : '')) : el('span', { class: 'bk-day is-blank' })))
      );
      const siteRow = ([k, label, color]) => {
        const c = checks[key(m.id, k)];
        const st = r.st[k];
        return el(
          'button',
          {
            type: 'button',
            class: `bk-check is-${st}`,
            style: { '--site-color': color },
            'aria-pressed': String(st === 'done'),
            onclick: () => {
              if (st === 'done' && !confirm(`${m.name}さんの「${label}」のチェックを外しますか？`)) return;
              save(() => (st === 'done' ? K.storage.clearBookingCheck({ storeId: store.id, staffId: m.id, site: k, month }) : K.storage.setBookingCheck({ storeId: store.id, staffId: m.id, site: k, month, sig: r.sig, by: me })));
            },
          },
          el('span', { class: 'bk-check__box', 'aria-hidden': 'true' }, st === 'done' ? '✓' : st === 'changed' ? '!' : ''),
          el('span', { class: 'bk-check__text' }, el('b', null, label), el('small', null, st === 'done' ? `入力済み ${stamp(c.checkedAt)}` : st === 'changed' ? `シフトが変わりました（${stamp(c.checkedAt)} に入力）。もう一度入れて、押し直す` : 'まだ（入れたら押す）'))
        );
      };
      return el(
        'article',
        { class: `bk-card${r.none ? ' is-none' : todo(r) ? '' : ' is-alldone'}` },
        el('div', { class: 'bk-card__head' }, el('b', { class: 'bk-name' }, m.name), el('span', { class: 'bk-sum' }, `出勤 ${work}日・休み ${off}日${biz ? `・社用 ${biz}日` : ''}`), el('button', { type: 'button', class: 'btn btn--ghost btn--small', onclick: async () => { try { await navigator.clipboard.writeText(scheduleText(m, list, store, month)); K.app.toast(`${m.name}さんの予定をコピーしました`); } catch (e) { K.app.toast('コピーできませんでした'); } } }, '予定をコピー')),
        el(
          'div',
          { class: 'bk-card__body' },
          cal,
          el(
            'div',
            { class: 'bk-checks' },
            r.none ? el('div', { class: 'bk-none-note' }, el('b', null, '設定なし'), el('small', null, '予約サイトには載せない人です（次の月もこのまま）。進み具合にも数えません。')) : SITES.map(siteRow),
            el('button', { type: 'button', class: `bk-none-btn${r.none ? ' is-on' : ''}`, 'aria-pressed': String(r.none), onclick: () => { if (!r.none && !confirm(`${m.name}さんを「設定なし」（予約サイトに載せない人）にしますか？`)) return; save(() => (r.none ? K.storage.clearBookingCheck({ storeId: store.id, staffId: m.id, site: 'none' }) : K.storage.setBookingCheck({ storeId: store.id, staffId: m.id, site: 'none', by: me }))); } }, r.none ? '予約サイトに載せる人に戻す' : '設定なし（予約サイトに載せない）')
          )
        )
      );
    };

    const ctx = { store, month, rows, targets, checks, key, save, me, view, siteRow: (siteKey, r) => { const site = SITES.find(([k]) => k === siteKey); return siteRowFor(r, site); } };
    // siteRow はカードの中で作るので、同じ形のボタンを外からも作れるようにする
    function siteRowFor(r, site) {
      const [k, label, color] = site;
      const c = checks[key(r.m.id, k)];
      const st = r.st[k];
      return el(
        'button',
        {
          type: 'button',
          class: `bk-check bk-check--slim is-${st}`,
          style: { '--site-color': color },
          'aria-pressed': String(st === 'done'),
          onclick: () => {
            if (st === 'done' && !confirm(`${r.m.name}さんの「${label}」のチェックを外しますか？`)) return;
            save(() => (st === 'done' ? K.storage.clearBookingCheck({ storeId: store.id, staffId: r.m.id, site: k, month }) : K.storage.setBookingCheck({ storeId: store.id, staffId: r.m.id, site: k, month, sig: r.sig, by: me })));
          },
        },
        el('span', { class: 'bk-check__box', 'aria-hidden': 'true' }, st === 'done' ? '✓' : st === 'changed' ? '!' : ''),
        el('span', { class: 'bk-check__text' }, el('b', null, st === 'done' ? '入力済み' : st === 'changed' ? 'シフトが変わりました' : '入れたら押す'), el('small', null, st === 'done' ? stamp(c.checkedAt) : st === 'changed' ? `${stamp(c.checkedAt)} に入力。入れ直して押す` : `${label}：まだ`))
      );
    }
    const modes = el(
      'div',
      { class: 'segment segment--compact bk-modes', role: 'group', 'aria-label': '見かた' },
      [['list', 'スタッフごと'], ['hpb', 'SALON BOARD'], ['coming', 'coming-soon']].map(([k, t]) => el('button', { type: 'button', class: `segment__btn${mode === k ? ' is-selected' : ''}`, 'aria-pressed': String(mode === k), 'data-mode': k, onclick: () => setMode(k) }, t))
    );
    const body =
      mode === 'hpb'
        ? sbView(ctx)
        : mode === 'coming'
          ? csView(ctx)
          : [el('p', { class: 'hint hint--left bk-lead' }, '確定したシフトを見ながら、予約サイトに1人ずつ休みと出勤時間を入れて、入れたらチェックを押します。入れたあとにシフトが変わると「!」で知らせます。'), progress, filterBar, el('div', { class: 'bk-list' }, shown.length ? shown.map(card) : el('p', { class: 'sb-empty' }, '当てはまる人はいません'))];
    container.append(head, modes, issuesBox(ctx), ...(Array.isArray(body) ? body : [body]));
  }

  // ---- 12/1〜 v63 予約サイトの勤務パターン（時間が同じものを探す） ----
  function patternsOf(storeId, site) {
    return K.storage.getBookingPatterns({ storeId, site });
  }
  function matchOf(pats, d) {
    return d.start && d.end ? pats.find((p) => p.start === d.start && p.end === d.end) || null : null;
  }
  // coming-soon のプルダウンの見え方：「佐々木(09:30-17:00)」
  function csLabel(p) {
    return `${p.name}(${p.start}-${p.end})`;
  }
  const hm = (t) => (t ? U.formatTime(t) : '');
  const range = (d) => `${hm(d.start)}〜${hm(d.end)}`;
  // 日の並びを短く：「2〜9・11・13〜16日」
  function daysText(dates) {
    const n = dates.map((d) => Number(d.slice(8))).sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < n.length; ) {
      let j = i;
      while (j + 1 < n.length && n[j + 1] === n[j] + 1) j += 1;
      out.push(j - i >= 2 ? `${n[i]}〜${n[j]}` : n.slice(i, j + 1).join('・'));
      i = j + 1;
    }
    return `${out.join('・')}日`;
  }

  // ---- 入力漏れ・確かめること（アプリのデータだけで数える） ----
  function issueList(ctx) {
    const { store, month, rows, targets } = ctx;
    const out = [];
    const hpb = patternsOf(store.id, 'hpb');
    const cs = patternsOf(store.id, 'coming');
    for (const r of targets) {
      const noTime = r.list.filter((d) => (d.kind === 'work' || d.kind === 'biz') && (!d.start || !d.end));
      if (noTime.length) out.push({ k: 'bad', tag: '時間なし', text: `${r.m.name}：${noTime.map((d) => md(d.date)).join('・')} 出勤なのに時間がない（勤務パターンを確かめる）` });
      const empty = r.list.filter((d) => d.kind === 'none');
      if (empty.length) out.push({ k: 'bad', tag: '未入力の日', text: `${r.m.name}：${empty.map((d) => md(d.date)).join('・')} シフト表のマスが空` });
    }
    for (const [k, label] of SITES) {
      const changed = targets.filter((r) => r.st[k] === 'changed');
      if (changed.length) out.push({ k: 'bad', tag: '変更あり', text: `${label}：${changed.map((r) => r.m.name).join('・')}（入れたあとにシフトが変わった）`, go: k });
      const todo = targets.filter((r) => r.st[k] === 'todo');
      if (todo.length) out.push({ k: 'todo', tag: 'まだ', text: `${label}：${todo.map((r) => r.m.name).join('・')}（${todo.length}人）`, go: k });
    }
    const diff = targets.filter((r) => (r.st.hpb === 'done') !== (r.st.coming === 'done'));
    if (diff.length) out.push({ k: 'todo', tag: 'サイトの差', text: `片方のサイトだけ済んでいる人：${diff.map((r) => `${r.m.name}（${r.st.hpb === 'done' ? 'SALON BOARD だけ' : 'coming-soon だけ'}）`).join('・')}` });
    for (const [site, pats, label] of [['hpb', hpb, 'SALON BOARD'], ['coming', cs, 'coming-soon']]) {
      if (!pats.length) {
        out.push({ k: 'info', tag: '未登録', text: `${label} の勤務パターンが、まだ登録されていません（登録すると、選ぶ名前を出します。下の「勤務パターン」から）`, go: site });
        continue;
      }
      const miss = new Set();
      for (const r of targets) for (const d of r.list) if (d.kind === 'work' && d.start && d.end && !matchOf(pats, d)) miss.add(range(d));
      if (miss.size) out.push({ k: 'todo', tag: '名前なし', text: `${label} に同じ時間の勤務パターンがない：${[...miss].join('・')}`, go: site });
    }
    const [y, m] = month.split('-').map(Number);
    const d = new Date(y, m, 1);
    const next = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (!K.storage.getPublication(store.id, next)) out.push({ k: 'info', tag: '未確定', text: `${Number(next.slice(5))}月のシフトは、まだ確定していません（確定すると転記できます）` });
    void rows;
    return out;
  }
  function issuesBox(ctx) {
    const list = issueList(ctx);
    const bad = list.filter((x) => x.k !== 'info').length;
    return el(
      'details',
      { class: `bk-issues${bad ? ' has-bad' : ''}`, open: showIssues || null, ontoggle: (ev) => { showIssues = ev.currentTarget.open; } },
      el('summary', null, bad ? `⚠ 入力漏れ・確かめること ${bad}件` : '✓ 入力漏れはありません', list.length - bad ? el('small', null, `（お知らせ ${list.length - bad}件）`) : null),
      el(
        'ul',
        { class: 'bk-issues__list' },
        list.map((x) => el('li', { class: `is-${x.k}` }, el('span', { class: 'bk-issues__tag' }, x.tag), el('span', null, x.text), x.go && x.go !== mode ? el('button', { type: 'button', class: 'btn btn--ghost btn--small', onclick: () => setMode(x.go) }, x.go === 'hpb' ? 'SALON BOARD へ' : 'coming-soon へ') : null))
      )
    );
  }

  // ---- SALON BOARD：SALON BOARD と同じ「スタイリスト×日」の表 ----
  function sbCell(d, pats) {
    if (d.kind === 'work') {
      const p = matchOf(pats, d);
      return p ? { cls: 'is-work', text: p.short || p.name, p } : { cls: 'is-warn', text: d.start ? `⚠${hm(d.start)}` : '⚠' };
    }
    if (d.kind === 'biz') return { cls: 'is-biz', text: '社' };
    if (d.kind === 'off' || d.kind === 'paid') return { cls: 'is-off', text: '休' };
    if (d.kind === 'closed') return { cls: 'is-closed', text: '定' };
    return { cls: 'is-none', text: '未' };
  }
  function sbDetail(r, d, pats) {
    const who = `${r.m.name}　${md(d.date)}`;
    let what;
    if (d.kind === 'work') {
      const p = matchOf(pats, d);
      what = p ? ['「出勤」→ プルダウンで ', el('b', null, p.name), ` を選ぶ（${range(d)}${p.short ? `・表には「${p.short}」` : ''}）`] : [`「出勤」${range(d)} → SALON BOARD に同じ時間の勤務パターンがありません（勤務パターンを足すか、ほかのもので入れる）`];
    } else if (d.kind === 'off') what = ['「休日」を選ぶ'];
    else if (d.kind === 'paid') what = ['「休日」を選ぶ（有給）'];
    else if (d.kind === 'biz') what = [`社用 ${range(d)}（予約は受けない日。お店の決まりに合わせて、休日・予定の追加などで入れる）`];
    else if (d.kind === 'closed') what = ['定休日（SALON BOARD では休業日なので、入れなくてよい）'];
    else what = ['シフト表のマスが空です（先にシフト表で入れる）'];
    return el('p', { class: 'bk-pick', role: 'status' }, el('b', null, who), '：', ...what);
  }
  function sbView(ctx) {
    const { store, rows, targets } = ctx;
    const pats = patternsOf(store.id, 'hpb');
    if (!targets.length) return el('p', { class: 'sb-empty' }, '予約サイトに載せる人がいません（「スタッフごと」で「設定なし」を外す）');
    const cur = targets.find((r) => r.st.hpb !== 'done') || null;
    const done = targets.filter((r) => r.st.hpb === 'done').length;
    const pr = pick && targets.find((r) => r.m.id === pick.staffId);
    const pd = pr && pr.list.find((d) => d.date === pick.date);
    const half = (from, to) => {
      const days = ctx.view.dates.filter((d) => Number(d.slice(8)) >= from && Number(d.slice(8)) <= to);
      return el(
        'div',
        { class: 'bk-scroll' },
        el(
          'table',
          { class: 'bk-grid' },
          el('thead', null, el('tr', null, el('th', { class: 'bk-grid__name', scope: 'col' }, 'スタイリスト'), el('th', { scope: 'col' }, '入力'), days.map((d) => { const w = K.calc.weekdayOf(d); return el('th', { scope: 'col', class: w === 0 || K.holidays.holidayName(d) ? 'is-sun' : w === 6 ? 'is-sat' : '' }, `${Number(d.slice(8))}（${U.WEEKDAYS[w]}）`); }))),
          el(
            'tbody',
            null,
            targets.map((r) =>
              el(
                'tr',
                { class: `${r === cur ? 'is-current' : ''}${r.st.hpb === 'done' ? ' is-done' : ''}${r.st.hpb === 'changed' ? ' is-changed' : ''}` },
                el('th', { scope: 'row', class: 'bk-grid__name' }, r.m.name),
                el('td', { class: 'bk-grid__check' }, from === 1 ? ctx.siteRow('hpb', r) : el('span', { class: `bk-mini is-${r.st.hpb}` }, r.st.hpb === 'done' ? '✓' : r.st.hpb === 'changed' ? '!' : '—')),
                days.map((date) => {
                  const d = r.list.find((x) => x.date === date);
                  const c = sbCell(d, pats);
                  const on = pick && pick.staffId === r.m.id && pick.date === date;
                  return el('td', { class: `bk-cell ${c.cls}${on ? ' is-picked' : ''}` }, el('button', { type: 'button', 'aria-label': `${r.m.name} ${md(date)} ${c.text}`, onclick: () => { pick = on ? null : { staffId: r.m.id, date }; K.app.rerender(); } }, c.text));
                })
              )
            )
          )
        )
      );
    };
    const last = ctx.view.dates.length;
    return el(
      'section',
      { class: 'bk-sb' },
      el('div', { class: 'bk-sb__top' }, el('b', null, 'SALON BOARD'), el('span', { class: 'bk-bar bk-bar--inline', style: { '--site-color': '#e8508c' } }, el('i', { style: { width: `${Math.round((done / targets.length) * 100)}%` } })), el('span', null, `入力済み ${done}／${targets.length}人`), rows.length - targets.length ? el('small', null, `（設定なし ${rows.length - targets.length}人は出しません）`) : null),
      el('p', { class: 'hint hint--left' }, cur ? `黄色の行（${cur.m.name}）から。SALON BOARD の同じ行のマスを押して、アプリのマスと同じもの（短縮名・休）を選んで「入力する」→ その人の「設定」→ ここで「入れたら押す」。マスを押すと、選ぶ名前が出ます。` : '全員の入力が済みました。'),
      pd ? sbDetail(pr, pd, pats) : null,
      el('p', { class: 'bk-half' }, '1日〜15日'),
      half(1, 15),
      el('p', { class: 'bk-half' }, `16日〜${last}日`),
      half(16, last),
      el('p', { class: 'bk-legend' }, '短縮名（佐・96 など）＝SALON BOARD の勤務パターン／休＝休日／定＝定休日（入れなくてよい）／社＝社用／⚠＝同じ時間の勤務パターンがない／未＝シフト表のマスが空'),
      patternEditor(ctx, 'hpb', pats)
    );
  }

  // ---- coming-soon：1人ずつ、時間ごとのまとまり ＋ 日曜はじまりのカレンダー ----
  function csGroups(list, pats) {
    const map = new Map();
    const add = (key, g, date) => { if (!map.has(key)) map.set(key, { key, ...g, dates: [] }); map.get(key).dates.push(date); };
    for (const d of list) {
      if (d.kind === 'off' || d.kind === 'paid') add('off', { order: 0, label: '休暇', sub: 'プルダウンの「休暇」', cls: 'is-off' }, d.date);
      else if (d.kind === 'work') {
        const p = matchOf(pats, d);
        if (!d.start) add('notime', { order: 4, label: '時間なし', sub: 'シフト表で勤務パターンを確かめる', cls: 'is-warn' }, d.date);
        else add(`w|${d.start}|${d.end}`, { order: 1, sortKey: d.start + d.end, label: range(d), sub: p ? ['プルダウンの「', el('b', null, csLabel(p)), '」'] : ['同じ時間の名前がありません →「>>>>>>>>微調整あり」で ', el('b', null, range(d)), ' を入れる'], cls: p ? 'is-work' : 'is-warn' }, d.date);
      } else if (d.kind === 'biz') add(`b|${d.start}|${d.end}`, { order: 2, sortKey: d.start || '', label: `社用 ${range(d)}`, sub: '予約は受けない日（お店の決まりに合わせて、微調整の「対応選択」などで）', cls: 'is-biz' }, d.date);
      else if (d.kind === 'closed') add('closed', { order: 3, label: '定休', sub: '入れなくてよい（未設定のまま）', cls: 'is-closed' }, d.date);
      else add('none', { order: 5, label: '未入力', sub: 'シフト表のマスが空（先にシフト表で入れる）', cls: 'is-warn' }, d.date);
    }
    return [...map.values()].sort((a, b) => a.order - b.order || String(a.sortKey || '').localeCompare(String(b.sortKey || '')));
  }
  function csView(ctx) {
    const { store, month, targets } = ctx;
    const pats = patternsOf(store.id, 'coming');
    if (!targets.length) return el('p', { class: 'sb-empty' }, '予約サイトに載せる人がいません（「スタッフごと」で「設定なし」を外す）');
    let i = targets.findIndex((r) => r.m.id === csStaff);
    if (i < 0) {
      i = Math.max(0, targets.findIndex((r) => r.st.coming !== 'done'));
      csStaff = targets[i].m.id;
    }
    const r = targets[i];
    const groups = csGroups(r.list, pats);
    if (!groups.some((g) => g.key === csGroup)) csGroup = groups.length ? groups[0].key : null;
    const g = groups.find((x) => x.key === csGroup);
    const go = (n) => { csStaff = targets[(i + n + targets.length) % targets.length].m.id; csGroup = null; K.app.rerender(); };
    const done = targets.filter((x) => x.st.coming === 'done').length;
    const lead = K.calc.weekdayOf(r.list[0].date);
    const cal = el(
      'div',
      { class: 'bk-cscal' },
      U.WEEKDAYS.map((w, j) => el('span', { class: `bk-cscal__wd${j === 0 ? ' is-sun' : j === 6 ? ' is-sat' : ''}` }, w)),
      Array.from({ length: lead }, () => el('span', { class: 'bk-cscal__cell is-blank' })),
      r.list.map((d) => {
        const mine = groups.find((x) => x.dates.includes(d.date));
        const on = g && mine === g;
        return el('span', { class: `bk-cscal__cell ${mine ? mine.cls : ''}${on ? ' is-on' : g ? ' is-dim' : ''}` }, el('b', null, String(Number(d.date.slice(8)))), el('span', { class: 'bk-cscal__tick', 'aria-hidden': 'true' }, on ? '✓' : ''), el('small', null, mine ? (mine.key.startsWith('w|') ? `${hm(d.start)}-${hm(d.end)}` : mine.label.replace(/^社用 .*/, '社用')) : ''));
      })
    );
    return el(
      'section',
      { class: 'bk-cs' },
      el('div', { class: 'bk-sb__top' }, el('b', null, 'coming-soon'), el('span', { class: 'bk-bar bk-bar--inline', style: { '--site-color': '#7c5cff' } }, el('i', { style: { width: `${Math.round((done / targets.length) * 100)}%` } })), el('span', null, `入力済み ${done}／${targets.length}人`)),
      el(
        'div',
        { class: 'bk-cs__who' },
        el('button', { type: 'button', class: 'bk-cs__arrow', 'aria-label': '前の人', onclick: () => go(-1) }, '‹'),
        el('div', { class: 'bk-cs__name' }, el('b', null, r.m.name), el('small', null, `${i + 1}／${targets.length}人目`)),
        el('button', { type: 'button', class: 'bk-cs__arrow', 'aria-label': '次の人', onclick: () => go(1) }, '›'),
        el('button', { type: 'button', class: 'btn btn--ghost btn--small', onclick: async () => { try { await navigator.clipboard.writeText(scheduleText(r.m, r.list, store, month)); K.app.toast(`${r.m.name}さんの予定をコピーしました`); } catch (e) { K.app.toast('コピーできませんでした'); } } }, '予定をコピー')
      ),
      el('p', { class: 'hint hint--left' }, 'coming-soon で ① この人 → ② この月 → ③ 下のまとまりを上から1つずつ選び → ④ カレンダーの太枠の日にチェック →「シフト設定をする」。全部のまとまりが済んだら「入れたら押す」。'),
      el(
        'div',
        { class: 'bk-cs__body' },
        el(
          'div',
          { class: 'bk-cs__groups', role: 'list' },
          groups.map((x) =>
            el(
              'button',
              { type: 'button', role: 'listitem', class: `bk-grp ${x.cls}${x === g ? ' is-on' : ''}`, 'aria-pressed': String(x === g), onclick: () => { csGroup = x.key; K.app.rerender(); } },
              el('b', null, x.label),
              el('small', null, ...(Array.isArray(x.sub) ? x.sub : [x.sub])),
              el('span', { class: 'bk-grp__days' }, `${daysText(x.dates)}（${x.dates.length}日）`)
            )
          ),
          ctx.siteRow('coming', r)
        ),
        cal
      ),
      patternEditor(ctx, 'coming', pats)
    );
  }

  // ---- 予約サイトの勤務パターンの登録（最初に1回） ----
  function patternEditor(ctx, site, pats) {
    const hpb = site === 'hpb';
    const name = el('input', { class: 'field__input', placeholder: hpb ? '佐2' : '佐々木', 'aria-label': 'パターン名', maxlength: 30 });
    const short = hpb ? el('input', { class: 'field__input bk-pat__short', placeholder: '佐', 'aria-label': '短縮名', maxlength: 6 }) : null;
    const start = el('input', { class: 'field__input bk-pat__time', type: 'time', step: 300, 'aria-label': '開始' });
    const end = el('input', { class: 'field__input bk-pat__time', type: 'time', step: 300, 'aria-label': '終了' });
    const add = () => ctx.save(() => K.storage.addBookingPattern({ storeId: ctx.store.id, site, name: name.value, short: short ? short.value : '', start: start.value, end: end.value }));
    // coming-soon：プルダウンの文字を貼り付けて、まとめて登録（「佐々木(09:30-17:00)」の形の行だけ）
    const paste = hpb ? null : el('textarea', { class: 'field__input bk-pat__paste', rows: 4, placeholder: '例：\n佐々木(09:30-17:00)\n通常(8:30-19:00)(08:30-19:00)' });
    const addPaste = () => {
      const lines = String(paste.value || '').split(/\n/).map((x) => x.trim()).filter(Boolean);
      let n = 0;
      const errs = [];
      for (const line of lines) {
        const m = line.match(/^(.*)\((\d{1,2}:\d{2})-(\d{1,2}:\d{2})\)$/);
        if (!m || !m[1].trim()) continue;
        try {
          K.storage.addBookingPattern({ storeId: ctx.store.id, site, name: m[1].trim(), start: m[2], end: m[3] });
          n += 1;
        } catch (err) {
          errs.push(err.message);
        }
      }
      K.app.toast(n ? `${n}件を登録しました${errs.length ? `（${errs.length}件は登録できませんでした）` : ''}` : '登録できる行がありませんでした（「名前(09:30-17:00)」の形）', 3500);
      K.app.rerender();
    };
    return el(
      'details',
      { class: 'bk-pat', open: pats.length ? null : true },
      el('summary', null, `${hpb ? 'SALON BOARD' : 'coming-soon'} の勤務パターン（${pats.length}件）`, el('small', null, pats.length ? '　時間が同じものを、マス・まとまりに出します' : '　最初に1回、登録してください')),
      el('p', { class: 'hint hint--left' }, hpb ? 'SALON BOARD の「勤務パターン登録」にある、パターン名（プルダウンの名前 例：佐2）・短縮名（表に出る名前 例：佐）・時間を入れます。この店舗だけの登録です。' : 'coming-soon の「シフト時間選択」のプルダウンにある名前と時間を入れます。プルダウンの文字をコピーして、下に貼り付けてまとめて登録もできます。この店舗だけの登録です。'),
      pats.length
        ? el('table', { class: 'bk-pat__table' }, el('thead', null, el('tr', null, el('th', null, 'パターン名'), hpb ? el('th', null, '短縮名') : null, el('th', null, '時間'), el('th', null, ''))), el('tbody', null, pats.map((p) => el('tr', null, el('td', null, hpb ? p.name : csLabel(p)), hpb ? el('td', null, p.short || '—') : null, el('td', null, `${hm(p.start)}〜${hm(p.end)}`), el('td', null, el('button', { type: 'button', class: 'btn btn--ghost btn--small', onclick: () => { if (confirm(`「${p.name}」を消しますか？`)) ctx.save(() => K.storage.deleteBookingPattern(p.id)); } }, '消す'))))))
        : null,
      el('div', { class: 'bk-pat__add' }, name, short, start, el('span', null, '〜'), end, el('button', { type: 'button', class: 'btn btn--primary btn--small', onclick: add }, '追加')),
      paste ? el('div', { class: 'bk-pat__pastebox' }, paste, el('button', { type: 'button', class: 'btn btn--ghost btn--small', onclick: addPaste }, '貼り付けたものを登録')) : null
    );
  }

  K.screens = K.screens || {};
  K.screens.booking = { render };
})();
