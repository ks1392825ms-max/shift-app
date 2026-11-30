// 通知センターの画面（11/29〜 段階1。共有モードで、ログインしている管理者・幹部・スタッフ）
// ・画面の上の🔔：未読があるときだけ赤い丸に数字（99件以上は「99+」）。押すと、下から通知の一覧が出る
// ・一覧：新しい順。押すと既読になり、関連する画面（確定シフト・申請の状況）へ。お知らせは詳しい内容を開く。「すべて既読」
// ・関連するタブ（data-notify-group を付けたボタン）に、未読の赤い点
// ・管理者・幹部：「＋ お知らせを送る」（管理者は全員・店舗・スタッフ、幹部は担当店舗とそのスタッフだけ）
// データの読み書きは js/notify.js（ルールで、本人宛ての通知しか読めない・既読以外は変えられない）
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;
  const el = U.el;
  const N = () => K.notify;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  let layer = null; // 開いている通知のシート
  let mode = 'list'; // list / detail / compose
  let detailId = null;
  let draft = null; // お知らせの入力中の内容
  let unwatch = null;

  // ---- 🔔（画面の上） ----

  function bellIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'notify-bell__icon');
    for (const d of ['M6 10a6 6 0 0 1 12 0c0 4.5 1.5 6.2 2.2 7H3.8C4.5 16.2 6 14.5 6 10Z', 'M10 20a2 2 0 0 0 4 0']) {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }

  function bell() {
    let b = document.getElementById('notify-bell');
    if (b) return b;
    const inner = document.querySelector('.app-header__inner');
    const store = document.getElementById('store-switch');
    if (!inner && !store) return null;
    b = el('button', { type: 'button', id: 'notify-bell', class: 'notify-bell', 'aria-label': '通知', hidden: true, onclick: () => openCenter() }, bellIcon(), el('span', { class: 'notify-bell__badge', hidden: true }));
    if (store && store.parentNode) store.parentNode.insertBefore(b, store);
    else inner.append(b);
    return b;
  }

  // 画面を作り直したあと・通知が届いたときに呼ぶ
  function sync() {
    const screen = K.app.state.screen;
    const on = N().enabled() && screen !== 'login' && screen !== 'kiosk';
    const b = bell();
    if (b) {
      b.hidden = !on;
      const n = on ? N().unreadCount() : 0;
      const badge = b.querySelector('.notify-bell__badge');
      badge.hidden = !n;
      badge.textContent = N().badgeText(n);
      b.classList.toggle('has-unread', Boolean(n));
      b.setAttribute('aria-label', n ? `通知（未読 ${n}件）` : '通知');
    }
    document.body.classList.toggle('has-notify', on);
    // 関連するタブの赤い点
    for (const t of document.querySelectorAll('[data-notify-group]')) {
      const count = on ? N().unreadCount(t.dataset.notifyGroup) : 0;
      let dot = t.querySelector(':scope > .notify-dot');
      if (count && !dot) {
        dot = el('span', { class: 'notify-dot', 'aria-hidden': 'true' });
        t.append(dot);
      } else if (!count && dot) dot.remove();
      if (count) t.setAttribute('data-notify-unread', String(count));
      else t.removeAttribute('data-notify-unread');
    }
    if (!on && layer) close();
    if (layer) paint();
  }

  // ---- シート（一覧・詳しい内容・お知らせを送る） ----

  function openCenter(nextMode = 'list') {
    if (!N().enabled()) return;
    mode = nextMode;
    if (!layer) {
      layer = el('div', { class: 'sheet-layer notify-layer' }, el('div', { class: 'sheet-backdrop', onclick: () => close() }), el('div', { class: 'sheet notify-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'notify-title' }));
      document.body.append(layer);
      document.addEventListener('keydown', onKey);
    }
    paint();
    const first = layer.querySelector('.sheet__close');
    if (first) first.focus({ preventScroll: true });
  }

  function close() {
    if (!layer) return;
    layer.remove();
    layer = null;
    mode = 'list';
    detailId = null;
    document.removeEventListener('keydown', onKey);
    const b = document.getElementById('notify-bell');
    if (b && !b.hidden) b.focus({ preventScroll: true });
  }

  function onKey(event) {
    if (event.key === 'Escape') close();
  }

  function head(title, extra) {
    return el(
      'div',
      { class: 'sheet__head notify-head' },
      el('h2', { class: 'sheet__title', id: 'notify-title' }, title),
      el('div', { class: 'notify-head__actions' }, extra || null, el('button', { type: 'button', class: 'sheet__close', 'aria-label': '閉じる', onclick: () => close() }, '×'))
    );
  }

  function paint() {
    if (!layer) return;
    const sheet = layer.querySelector('.notify-sheet');
    const keepScroll = sheet.scrollTop;
    const body = mode === 'compose' ? composeView() : mode === 'detail' ? detailView() : listView();
    sheet.replaceChildren(...body);
    if (mode === 'list') sheet.scrollTop = keepScroll;
  }

  // 日時：今日 14:05／昨日 14:05／11/28（金）14:05（年が違えば 2025/11/28）
  function whenText(ms) {
    if (!ms) return '送信中…';
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    const time = `${d.getHours()}:${pad(d.getMinutes())}`;
    const now = new Date();
    const day = (x) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (day(d) === day(now)) return `今日 ${time}`;
    if (day(d) === day(y)) return `昨日 ${time}`;
    const md = `${d.getMonth() + 1}/${d.getDate()}（${U.WEEKDAYS[d.getDay()]}）`;
    return d.getFullYear() === now.getFullYear() ? `${md} ${time}` : `${d.getFullYear()}/${md} ${time}`;
  }

  function kindChip(n) {
    return el('span', { class: `notify-kind notify-kind--${N().groupOf(n)}${n.kind === 'important' ? ' notify-kind--important' : ''}${n.kind === 'paid_rejected' ? ' notify-kind--ng' : ''}` }, N().kindLabel(n.kind));
  }

  // 11/30〜 ホーム画面のアイコンに未読の数を出す欄（許可は、ボタンを押したときだけ聞く）
  function iconBadgeBox() {
    const st = N().iconBadgeState();
    const text = {
      'need-home': 'ホーム画面に追加したアプリで開くと、アイコンに未読の数を出せます。',
      unsupported: 'この端末では、アイコンに未読の数を出せません（iPhone は iOS 16.4 以降で使えます）。',
      default: 'ホーム画面のアイコンに、未読の数を出せます。数は、アプリを開いたときに新しくなります。',
      granted: '✓ ホーム画面のアイコンに、未読の数を出しています。数は、アプリを開いたときに新しくなります。',
      denied: '通知が許可されていないため、アイコンに数を出せません。iPhone の「設定」→「通知」→ このアプリの名前 で「通知を許可」をオンにすると出せます。',
    }[st];
    return el(
      'div',
      { class: `notify-icon-badge is-${st}` },
      el('p', { class: 'notify-icon-badge__text' }, text),
      st === 'default'
        ? el(
            'button',
            {
              type: 'button',
              class: 'btn btn--ghost btn--block notify-icon-badge__btn',
              onclick: async () => {
                const r = await N().enableIconBadge();
                if (r === 'granted') K.app.toast('アイコンに未読の数を出します。');
                paint();
              },
            },
            'アイコンに未読の数を出す'
          )
        : null
    );
  }

  function listView() {
    const items = N().list();
    const unreadN = N().unreadCount();
    const parts = [
      head(
        '通知',
        unreadN
          ? el(
              'button',
              {
                type: 'button',
                class: 'text-btn notify-allread',
                onclick: () => N().markAllRead().catch((err) => K.app.toast(`既読にできませんでした（${err.message}）`)),
              },
              'すべて既読'
            )
          : null
      ),
    ];
    parts.push(el('p', { class: 'notify-summary' }, unreadN ? `未読 ${unreadN}件` : '未読はありません'));
    if (N().canAnnounce()) {
      parts.push(
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn--ghost btn--block notify-compose-btn',
            onclick: () => {
              draft = null;
              mode = 'compose';
              paint();
            },
          },
          '＋ お知らせを送る'
        )
      );
    }
    if (N().error() && !N().loaded()) {
      parts.push(el('p', { class: 'form-error' }, '通知を読み込めませんでした。電波の状態を確認してください。'));
      parts.push(iconBadgeBox());
      return parts;
    }
    if (!N().loaded()) {
      parts.push(el('p', { class: 'hint' }, '読み込んでいます…'));
      parts.push(iconBadgeBox());
      return parts;
    }
    if (!items.length) {
      parts.push(el('p', { class: 'empty-row notify-empty' }, '通知はありません'));
      parts.push(iconBadgeBox());
      return parts;
    }
    parts.push(
      el(
        'ul',
        { class: 'notify-list', 'aria-label': '通知の一覧（新しい順）' },
        items.map((n) =>
          el(
            'li',
            null,
            el(
              'button',
              { type: 'button', class: `notify-item${n.readAt ? '' : ' is-unread'}`, 'data-id': n.id, onclick: () => choose(n) },
              el('span', { class: 'notify-item__top' }, kindChip(n), el('span', { class: 'notify-item__when' }, whenText(n.createdAtMs)), n.readAt ? null : el('span', { class: 'notify-item__dot', 'aria-label': '未読' })),
              el('span', { class: 'notify-item__title' }, n.title),
              el('span', { class: 'notify-item__body' }, n.body),
              n.link && n.link.to ? el('span', { class: 'notify-item__go', 'aria-hidden': 'true' }, '›') : null
            )
          )
        )
      )
    );
    parts.push(el('p', { class: 'hint hint--left notify-keep' }, `通知は${N().KEEP_DAYS}日たつと消えます。`));
    parts.push(iconBadgeBox());
    return parts;
  }

  // 1件を押したとき：既読にして、関連する画面へ（お知らせ・移動先がないものは、詳しい内容を出す）
  function choose(n) {
    if (!n.readAt) N().markRead([n.id]).catch((err) => console.warn('既読にできませんでした', err && (err.code || err.message)));
    if (n.link && n.link.to) {
      close();
      if (!N().open(n)) K.app.toast('この通知の画面を開けませんでした。');
      return;
    }
    detailId = n.id;
    mode = 'detail';
    paint();
  }

  function linkLabel(link) {
    return link.to === 'roster' ? '確定シフトを見る' : link.to === 'requests' ? '申請の状況を見る' : '開く';
  }

  function detailView() {
    const n = N().list().find((x) => x.id === detailId);
    const back = el(
      'button',
      {
        type: 'button',
        class: 'text-btn notify-back',
        onclick: () => {
          mode = 'list';
          paint();
        },
      },
      '‹ 一覧'
    );
    if (!n) return [head('通知'), back, el('p', { class: 'empty-row' }, 'この通知は見つかりませんでした（保存期限を過ぎた可能性があります）。')];
    return [
      head('通知'),
      back,
      el(
        'article',
        { class: 'notify-detail' },
        el('div', { class: 'notify-item__top' }, kindChip(n), el('span', { class: 'notify-item__when' }, whenText(n.createdAtMs))),
        el('h3', { class: 'notify-detail__title' }, n.title),
        el('p', { class: 'notify-detail__body' }, n.body)
      ),
      n.link && n.link.to
        ? el(
            'button',
            {
              type: 'button',
              class: 'btn btn--primary btn--block',
              onclick: () => {
                close();
                N().open(n);
              },
            },
            linkLabel(n.link)
          )
        : null,
    ];
  }

  // ---- お知らせを送る（管理者・幹部） ----

  function newDraft() {
    const a = N().audience();
    return { target: a.all ? 'all' : 'stores', storeIds: a.stores.length === 1 ? [a.stores[0].id] : [], staffStore: (a.stores[0] || {}).id || '', staffIds: [], title: '', body: '', important: false, busy: false, message: null };
  }

  function composeView() {
    if (!draft) draft = newDraft();
    const a = N().audience();
    const recipients = N().recipientsOf(draft);
    const set = (patch) => {
      Object.assign(draft, patch, { message: null });
      paint();
    };
    // 11/30〜 受付中なら「未提出の人」（受付中の月の希望休も「希望なし」も、まだ送っていない人）
    const w = K.requests.requestWindow();
    const unsent = w.open ? N().unsubmittedStaff(w.month) : null;
    const targets = [a.all ? ['all', '全員'] : null, ['stores', '店舗'], ['staff', 'スタッフ'], unsent ? ['unsubmitted', '未提出の人'] : null].filter(Boolean);
    if (draft.target === 'unsubmitted' && !unsent) draft.target = 'staff';
    const tpls = N().templates();
    const tplSelect = el(
      'select',
      {
        class: 'field__input notify-template',
        'aria-label': 'テンプレートから選ぶ',
        onchange: (ev) => {
          const t = tpls.find((x) => x.id === ev.currentTarget.value);
          if (!t) return;
          if (draft.title.trim() || draft.body.trim()) {
            if (!window.confirm('入力中のタイトルと内容を、テンプレートに置き換えますか？')) {
              ev.currentTarget.value = '';
              return;
            }
          }
          set({ title: t.title.slice(0, N().MAX_ANN_TITLE), body: t.body, important: Boolean(t.important), ...(t.target && (t.target !== 'unsubmitted' || unsent) ? { target: t.target } : {}) });
        },
      },
      el('option', { value: '' }, 'テンプレートから選ぶ（任意）'),
      tpls.map((t) => el('option', { value: t.id }, t.label))
    );
    const parts = [
      head('お知らせを送る'),
      el(
        'button',
        {
          type: 'button',
          class: 'text-btn notify-back',
          onclick: () => {
            mode = 'list';
            paint();
          },
        },
        '‹ 一覧'
      ),
      tplSelect,
      el('p', { class: 'sheet__label' }, '送る相手'),
      el(
        'div',
        { class: 'segment notify-target', role: 'group', 'aria-label': '送る相手' },
        targets.map(([key, label]) =>
          el('button', { type: 'button', class: `segment__btn${draft.target === key ? ' is-selected' : ''}`, 'aria-pressed': String(draft.target === key), onclick: () => set({ target: key }) }, label)
        )
      ),
    ];
    if (draft.target === 'all') parts.push(el('p', { class: 'sheet__note' }, 'ログイン用のメールを登録した、全店舗のスタッフと幹部に送ります。'));
    if (draft.target === 'unsubmitted') {
      parts.push(
        el(
          'p',
          { class: 'sheet__note notify-unsent' },
          unsent.length
            ? `${K.requests.monthLabel(w.month)}分の希望休を、まだ送っていない人（${a.all ? '全店舗' : '担当店舗'}・ログイン用のメールを登録した人）：${unsent.map((m) => m.name).join('、')}`
            : `${K.requests.monthLabel(w.month)}分の希望休は、全員が送信済みです。`
        )
      );
    }
    if (draft.target === 'stores') {
      parts.push(
        el(
          'div',
          { class: 'notify-checks' },
          a.stores.map((s) =>
            el(
              'label',
              { class: 'check-line' },
              el('input', {
                type: 'checkbox',
                checked: draft.storeIds.includes(s.id),
                onchange: (ev) => set({ storeIds: ev.currentTarget.checked ? [...draft.storeIds, s.id] : draft.storeIds.filter((x) => x !== s.id) }),
              }),
              s.name
            )
          )
        )
      );
    }
    if (draft.target === 'staff') {
      if (a.stores.length > 1) {
        parts.push(
          el(
            'select',
            { class: 'field__input notify-store-select', 'aria-label': '店舗', onchange: (ev) => set({ staffStore: ev.currentTarget.value }) },
            a.stores.map((s) => el('option', { value: s.id, selected: s.id === draft.staffStore }, s.name))
          )
        );
      }
      const members = a.staff.filter((m) => m.storeId === draft.staffStore);
      parts.push(
        members.length
          ? el(
              'div',
              { class: 'notify-checks notify-checks--staff' },
              members.map((m) =>
                el(
                  'label',
                  { class: 'check-line' },
                  el('input', {
                    type: 'checkbox',
                    checked: draft.staffIds.includes(m.id),
                    onchange: (ev) => set({ staffIds: ev.currentTarget.checked ? [...draft.staffIds, m.id] : draft.staffIds.filter((x) => x !== m.id) }),
                  }),
                  m.name
                )
              )
            )
          : el('p', { class: 'sheet__note' }, 'この店舗には、ログイン用のメールを登録したスタッフがいません。')
      );
    }
    const titleInput = el('input', {
      type: 'text',
      id: 'notify-ann-title',
      class: 'field__input',
      maxlength: String(N().MAX_ANN_TITLE),
      value: draft.title,
      placeholder: '例：年末年始の営業について',
      oninput: (ev) => {
        draft.title = ev.currentTarget.value;
      },
    });
    const counter = el('span', { class: 'notify-counter' }, `${draft.body.length}/${N().MAX_BODY}`);
    const bodyInput = el('textarea', {
      id: 'notify-ann-body',
      class: 'field__input notify-textarea',
      rows: '5',
      maxlength: String(N().MAX_BODY),
      placeholder: 'スタッフに伝えたい内容',
      oninput: (ev) => {
        draft.body = ev.currentTarget.value;
        counter.textContent = `${draft.body.length}/${N().MAX_BODY}`;
      },
    });
    bodyInput.value = draft.body;
    parts.push(
      el('label', { class: 'sheet__label', for: 'notify-ann-title' }, 'タイトル'),
      titleInput,
      el('label', { class: 'sheet__label', for: 'notify-ann-body' }, '内容', counter),
      bodyInput,
      el(
        'label',
        { class: 'check-line notify-important' },
        el('input', {
          type: 'checkbox',
          checked: draft.important,
          onchange: (ev) => {
            draft.important = ev.currentTarget.checked;
          },
        }),
        '重要なお知らせにする（赤い「重要」の印が付きます）'
      ),
      el('p', { class: 'notify-recipients' }, `送る相手：${recipients.length}人`)
    );
    if (draft.message) parts.push(el('p', { class: draft.message.ok ? 'sync__result' : 'form-error', role: 'status' }, draft.message.text));
    parts.push(el('button', { type: 'button', class: 'btn btn--primary btn--block', disabled: draft.busy || !recipients.length, onclick: sendDraft }, draft.busy ? '送信中…' : 'お知らせを送る'));
    return parts;
  }

  async function sendDraft() {
    const count = N().recipientsOf(draft).length;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      draft.message = { ok: false, text: '電波がないため送れません。つながってから送ってください。' };
      paint();
      return;
    }
    if (!window.confirm(`${count}人に「${String(draft.title).trim() || '（タイトルなし）'}」を送ります。よろしいですか？`)) return;
    draft.busy = true;
    draft.message = null;
    paint();
    try {
      // 電波が弱いときに待ち続けないよう、20秒で区切る（その場合も、つながると届く）
      const result = await Promise.race([N().sendAnnouncement(draft), new Promise((resolve) => setTimeout(() => resolve('slow'), 20000))]);
      if (result === 'slow') {
        draft = { ...newDraft(), message: { ok: true, text: '送信を受け付けました。電波が戻ると届きます。' } };
      } else {
        const ng = (result.denied || 0) + (result.failed || 0);
        draft = { ...newDraft(), message: ng ? { ok: false, text: `${result.sent}人に送りました。${ng}人には送れませんでした（退職・担当外など）。` } : { ok: true, text: `${result.sent}人に送りました。` } };
      }
    } catch (err) {
      draft.busy = false;
      draft.message = { ok: false, text: err.code === 'permission-denied' ? '送る権限がありません（担当外の店舗が含まれている可能性があります）。' : err.message };
    }
    paint();
  }

  function init() {
    if (unwatch) return;
    unwatch = N().onChange(sync);
  }

  K.notifyUi = { init, sync, openCenter, close, whenText };
  document.addEventListener('DOMContentLoaded', init);
})();
