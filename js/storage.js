// データの保存・読み込みを担当するファイル
// 画面のファイルは、必ずこのファイルの関数を通してデータを読み書きする。
// 将来インターネット上の保存（スタッフが入力できる形）に切り替えるときも、変更するのは基本的にこのファイルだけ。
//
// 保存されるデータの形：
// {
//   version: 1,
//   stores: [...],            店舗
//   staff: [...],             スタッフ
//   shiftPatterns: [...],     勤務パターン
//   shifts: [...],            シフト（Step2〜）
//   businessTimes: [...],     社用時間（Step3〜）
//   businessTimeSkips: [...], 毎週の社用時間の取り消し（Step3〜）
//   staffingRules: [...],     必要人数（Step4〜）
//   dayOverrides: [...],      日付ごとの上書き（Step4〜）
//   holidays: [...],          祝日の手直し（Step4〜）
//   requests: [...],          スタッフの希望（使っていない。将来のために残している）
//   staffAccounts: [...],     スタッフのログイン用メールと、本人の記録・所属店舗の対応（スタッフの設定から自動で作る）
//   publications: [...],      シフト確定の記録（店舗・月ごと）
//   managers: [...],          幹部（id＝ログイン用のメールアドレス・担当店舗 storeIds。11/15〜 設定 > スタッフの幹部の欄から）
//   settings: { checks: {...} }
// }
// すべての記録に id / createdAt / updatedAt / deleted を持たせる（同期のため）。
// 削除は本当に消さず deleted: true にする。
(function () {
  'use strict';
  const K = window.ShiftApp;
  const U = K.utils;

  // 家計簿アプリとは別の名前で保存する（同じブラウザで開いても混ざらないように）
  const STORAGE_KEY = 'shift-app-data';
  const DATA_VERSION = 1;
  const DEFAULTS_TIMESTAMP = '2000-01-01T00:00:00.000Z'; // 初期データの日時（同期で編集したほうが必ず優先されるように）
  const LIST_KEYS = [
    'stores', 'staff', 'shiftPatterns', 'shifts', 'businessTimes', 'businessTimeSkips',
    'staffingRules', 'dayOverrides', 'holidays', 'requests', 'staffAccounts', 'publications', 'managers',
    'bookingChecks', // 11/20〜 予約サイトへの入力のチェック（管理者だけ）
    'bookingPatterns', // 12/1〜 v63 予約サイトの勤務パターン（名前・短縮名・時間。転記アシスタントで、時間が同じものを出す。管理者だけ）
    'meetingPlans', // 12/12〜 AI会議日程調整（月ごと：対象の人・会議時間・取り込んだ予約のふさがっている時間・確定の履歴。管理者と、決める人に選ばれた幹部が読む）
    'meetingDecisions', // 12/13〜 代表（決める人に選ばれた幹部）が決めた会議の日（id は meetingPlans と同じ）。書くのは代表、管理者の画面が社用予定に登録する
  ];
  // 職種（St／As のどちらで数えるかは U.POSITION_ROLE）と雇用形態
  const POSITIONS = ['stylist', 'junior_stylist', 'junior_assistant', 'assistant'];
  const EMPLOYMENTS = ['full', 'part'];
  const MAX_STAFF_NOTE = 100;
  const MAX_STORE_NAME = 10;
  const MAX_STAFF_NAME = 12;
  const MAX_TITLE = 10;
  const MAX_PATTERN_LABEL = 12; // "10:30-19:30"（11文字）が入る長さ

  let data = null;

  function stamp(record) {
    return { ...record, createdAt: DEFAULTS_TIMESTAMP, updatedAt: DEFAULTS_TIMESTAMP, deleted: false };
  }

  function createInitialData() {
    const obj = { version: DATA_VERSION };
    for (const key of LIST_KEYS) obj[key] = [];
    obj.stores = K.defaults.stores.map((s, i) => stamp({ ...s, closedWeekdays: [...s.closedWeekdays], order: i }));
    obj.shiftPatterns = K.defaults.shiftPatterns.map((p) => stamp({ ...p }));
    obj.settings = { checks: { ...K.defaults.checks }, updatedAt: DEFAULTS_TIMESTAMP };
    return obj;
  }

  // 古い形式のデータを、今の形式に変換する（今はバージョン1だけなので確認のみ）
  function migrate(obj) {
    if (!obj || typeof obj.version !== 'number') throw new Error('データの形式が正しくありません。');
    if (obj.version > DATA_VERSION) throw new Error('このアプリより新しい形式のデータです。アプリを最新にしてください。');
    for (const key of LIST_KEYS) obj[key] = Array.isArray(obj[key]) ? obj[key] : [];
    // 臨時休業日の機能はなくしたので、以前のデータに残っていても使わない
    for (const s of obj.stores) delete s.closedDates;
    // 幹部：Firebase の管理画面で作った記録（storeIds と deleted だけ）にも、ほかの記録と同じ項目をそろえる
    for (const m of obj.managers) {
      if (!m.email) m.email = m.id;
      if (!m.createdAt) m.createdAt = DEFAULTS_TIMESTAMP;
      if (!m.updatedAt) m.updatedAt = DEFAULTS_TIMESTAMP;
      if (typeof m.deleted !== 'boolean') m.deleted = false;
      if (!Array.isArray(m.storeIds)) m.storeIds = [];
    }
    obj.settings = obj.settings || {};
    obj.settings.checks = { ...K.defaults.checks, ...(obj.settings.checks || {}) };
    return obj;
  }

  // 最後に読み込んだ・保存した内容（別のタブやウィンドウで変更されたかを見分けるため）
  let lastSaved = null;
  let externalChangeHandler = null;

  // 別のタブで保存された内容を読み込み直す
  function reloadFromStorage() {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null || raw === lastSaved) return false;
    data = migrate(JSON.parse(raw));
    lastSaved = raw;
    return true;
  }

  // 変更して保存する。保存に失敗したら、変更前の状態に戻す
  // 通常の変更では「バックアップしていない変更あり」の目印を付ける（markChanged: false で付けない）
  // guard（共有モードだけ）：シフトを書く直前に、保存先の最新の状態を確かめる（guardAllows を参照）。onGuarded({ skipped, failed })：確かめた結果
  function commit(mutate, { markChanged = true, guard = null, onGuarded = null } = {}) {
    // 共有モードのときは、共有の保存場所に保存する（端末のデータには書き込まない）
    if (backend) {
      commitCloud(mutate, markChanged, guard, onGuarded);
      return;
    }
    // 別のタブで先に保存されていたら、古い内容で上書きしないよう、最新を読み込んでやり直してもらう
    if (reloadFromStorage()) {
      if (externalChangeHandler) setTimeout(externalChangeHandler, 0);
      throw new Error('別のタブ（ウィンドウ）で変更されていたので、最新の内容を読み込みました。もう一度操作してください。');
    }
    const backup = JSON.stringify(data);
    mutate(data);
    if (markChanged) {
      data.settings.backup = { ...(data.settings.backup || {}), changedSinceBackup: true };
    }
    try {
      const raw = JSON.stringify(data);
      localStorage.setItem(STORAGE_KEY, raw);
      lastSaved = raw;
    } catch (err) {
      data = JSON.parse(backup);
      throw new Error('保存に失敗しました。ブラウザの設定や空き容量を確認してください。');
    }
  }

  // 別のタブで保存されたときに呼ぶ処理を登録する（画面の作り直しなど）
  // ---- 共有モード（Firebase） ----
  // 共有モードかどうかは、端末ごとに選ぶ（この端末の設定として保存する。シフトのデータとは別）。
  // 共有モードのときは、共有の保存場所（backend＝K.cloud。テストでは偽物）のデータを使い、
  // 端末のデータ（shift-app-data）には読み書きしない。

  const MODE_KEY = 'shift-app-mode';
  let backend = null;
  let cloudErrorHandler = null;

  function getMode() {
    try {
      return localStorage.getItem(MODE_KEY) === 'cloud' ? 'cloud' : 'local';
    } catch (err) {
      return 'local';
    }
  }

  // モードを選んだことがあるか（「共有モードに切り替える」「この端末だけで使う形に戻す」を押したことがあるか）
  function hasChosenMode() {
    try {
      return localStorage.getItem(MODE_KEY) !== null;
    } catch (err) {
      return true;
    }
  }

  // この端末のデータが、最初に作られた見本（店舗A・店舗B・見本の勤務パターン）のままか。読むだけで、データは変えない。
  // スタッフ・シフトなどが1件でもある、店舗やパターンを変えた・足した・消したことがあるときは false
  function isPristineSample() {
    let obj;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw === null) return true;
      obj = JSON.parse(raw);
    } catch (err) {
      return false;
    }
    if (!obj || typeof obj !== 'object') return false;
    const sameDefaults = (list, defaults) =>
      Array.isArray(list) &&
      list.length === defaults.length &&
      list.every((r) => r && !r.deleted && r.updatedAt === DEFAULTS_TIMESTAMP && defaults.some((d) => d.id === r.id));
    for (const key of LIST_KEYS) {
      if (key === 'stores' || key === 'shiftPatterns') continue;
      if (Array.isArray(obj[key]) && obj[key].length) return false;
    }
    if (!sameDefaults(obj.stores, K.defaults.stores) || !sameDefaults(obj.shiftPatterns, K.defaults.shiftPatterns)) return false;
    return !obj.settings || !obj.settings.updatedAt || obj.settings.updatedAt === DEFAULTS_TIMESTAMP;
  }

  function setMode(mode) {
    localStorage.setItem(MODE_KEY, mode === 'cloud' ? 'cloud' : 'local');
  }

  function isCloud() {
    return Boolean(backend);
  }

  // 共有の保存場所に保存できなかったときに呼ぶ処理を登録する（画面で知らせる）
  function onCloudError(handler) {
    cloudErrorHandler = handler;
  }

  // 共有データを使い始める
  function attachCloud(b, cloudData) {
    backend = b;
    data = migrate(JSON.parse(JSON.stringify(cloudData)));
  }

  // 共有データが変わったとき（ほかの管理者の変更など）に、最新の内容に入れ替える
  function receiveCloudData(cloudData) {
    if (!backend) return;
    data = migrate(JSON.parse(JSON.stringify(cloudData)));
  }

  // 共有データを使うのをやめて、端末のデータに戻す
  function detachCloud() {
    backend = null;
    const raw = localStorage.getItem(STORAGE_KEY);
    data = raw === null ? createInitialData() : migrate(JSON.parse(raw));
    lastSaved = raw;
  }

  // 共有の保存場所に書く形：シフトには店舗と月を必ず入れる（スタッフの閲覧範囲をルールで絞るため）
  function toCloudRecord(key, record, source) {
    if (key !== 'shifts') return record;
    const member = source.staff.find((m) => m.id === record.staffId);
    return { ...record, storeId: record.storeId || (member ? member.storeId : null), month: record.date.slice(0, 7) };
  }

  // 変更前と変更後を比べて、変わった記録だけを取り出す
  function diffForCloud(before, after) {
    const changes = [];
    for (const key of LIST_KEYS) {
      const prev = new Map((before[key] || []).map((r) => [r.id, JSON.stringify(r)]));
      for (const r of after[key]) {
        if (prev.get(r.id) !== JSON.stringify(r)) changes.push({ collection: key, id: r.id, data: toCloudRecord(key, r, after) });
      }
    }
    if (JSON.stringify(before.settings) !== JSON.stringify(after.settings)) {
      changes.push({ collection: 'settings', id: 'main', data: after.settings });
    }
    return changes;
  }

  // ほかの端末の入力を上書きしないための決まり（cloud.js の writeGuarded とテスト用の偽物で使う）
  //   ifEmpty：保存先でまだ空いている（記録がない・削除の印）ときだけ書く（AIシフト作成）
  //   ifAuto ：保存先で、同じ自動作成の印（autoRunId）のまま手直しされていないときだけ書く（自動作成を取り消す）
  function guardAllows(guard, server, record) {
    if (guard === 'ifEmpty') return !server || server.deleted === true;
    if (guard === 'ifAuto') return Boolean(server && !server.deleted && server.autoRunId && server.autoRunId === record.autoRunId);
    return true;
  }

  // 書かなかったマスは、手元の記録を保存先の内容に合わせる（server が null なら手元から消す）
  function adoptServerRecords(list) {
    for (const x of list) {
      const arr = data[x.collection];
      if (!arr) continue;
      const i = arr.findIndex((r) => r.id === x.id);
      if (x.server) {
        const rec = JSON.parse(JSON.stringify(x.server));
        if (i >= 0) arr[i] = rec;
        else arr.push(rec);
      } else if (i >= 0) {
        arr.splice(i, 1);
      }
    }
  }

  function commitCloud(mutate, markChanged, guard, onGuarded) {
    const before = JSON.parse(JSON.stringify(data));
    mutate(data);
    if (markChanged) {
      data.settings.backup = { ...(data.settings.backup || {}), changedSinceBackup: true };
    }
    // シフトに店舗と月を入れた形を、手元のデータにも合わせておく（次の比較で差が出ないように）
    for (const s of data.shifts) {
      if (!s.storeId || !s.month) Object.assign(s, toCloudRecord('shifts', s, data));
    }
    const changes = diffForCloud(before, data);
    if (!changes.length) return;
    if (guard && backend.writeGuarded) {
      for (const c of changes) if (c.collection === 'shifts') c.guard = guard;
      Promise.resolve()
        .then(() => backend.writeGuarded(changes))
        .then(({ skipped }) => {
          if (skipped.length) adoptServerRecords(skipped);
          if (onGuarded) onGuarded({ skipped: skipped.length, failed: false });
        })
        .catch((err) => {
          // 確かめられなかった（電波がないなど）：何も書かずに、手元も元に戻す
          console.error(err);
          const back = changes.filter((c) => c.collection === 'shifts').map((c) => ({ collection: 'shifts', id: c.id, server: (before.shifts || []).find((r) => r.id === c.id) || null }));
          adoptServerRecords(back);
          if (onGuarded) onGuarded({ skipped: 0, failed: true });
        });
      return;
    }
    // 電波がないときは、この端末に一時的に保存され、つながったときに送られる。失敗したときだけ知らせる
    Promise.resolve()
      .then(() => backend.write(changes))
      .catch((err) => {
        console.error(err);
        if (cloudErrorHandler) cloudErrorHandler(err);
      });
  }

  // 店舗名の空白を整える（初回の移行のときに使う）
  // 例：「店舗 A」→「店舗A」、「Salon  1」→「Salon 1」
  function normalizeStoreName(name) {
    return String(name)
      .replace(/[\s　]+/g, ' ')
      .trim()
      .replace(/([\x21-\x7e]) (?=[^\x00-\x7f])/g, '$1')
      .replace(/([^\x00-\x7f]) (?=[\x21-\x7e])/g, '$1');
  }

  // 初回だけ：バックアップファイルの内容を、空の共有の保存場所にアップロードする（写し）
  // incoming は K.backup.parseFile の data。店舗名を整え、シフトに店舗と月を入れる。
  // 戻り値：アップロードした内容のまとめ
  async function uploadToCloud(b, incoming) {
    return writeFirstData(b, migrate(JSON.parse(JSON.stringify({ version: DATA_VERSION, ...incoming }))));
  }

  // 初回だけ：店舗名を入力して、空の状態から始める（スタッフ・シフトは、このあとアプリの画面から登録する）
  // 勤務パターンとチェックの基準は、初期データ（架空の一般的な値）を使う
  async function startFreshCloud(b, storeName) {
    const name = normalizeStoreName(storeName || '');
    if (!name) throw new Error('店舗名を入力してください。');
    if (name.length > 10) throw new Error('店舗名は10文字以内で入力してください。');
    const d = createInitialData();
    d.stores = [{ ...d.stores[0], id: U.uuid(), name, createdAt: U.nowIso(), updatedAt: U.nowIso() }];
    return writeFirstData(b, d);
  }

  async function writeFirstData(b, d) {
    if (!(await b.isEmpty())) {
      throw new Error('共有の保存場所には、すでにデータがあります。二重に登録しないよう、登録を中止しました。');
    }
    const now = U.nowIso();
    for (const s of d.stores) {
      const name = normalizeStoreName(s.name);
      if (name !== s.name) Object.assign(s, { name, updatedAt: now });
    }
    const changes = [];
    for (const key of LIST_KEYS) {
      for (const r of d[key]) changes.push({ collection: key, id: r.id, data: toCloudRecord(key, r, d) });
    }
    const settings = { ...d.settings };
    delete settings.backup;
    changes.push({ collection: 'settings', id: 'main', data: settings });
    await b.write(changes);
    const live = (list) => list.filter((x) => !x.deleted);
    return {
      stores: live(d.stores).map((s) => ({ name: s.name, staff: live(d.staff).filter((m) => m.storeId === s.id).length })),
      shifts: live(d.shifts).length,
      records: changes.length,
    };
  }

  function onExternalChange(handler) {
    externalChangeHandler = handler;
    window.addEventListener('storage', (event) => {
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      // 共有モードのときは、端末のデータの変化は関係ない（共有データの変化は別に届く）
      if (backend) return;
      try {
        if (reloadFromStorage()) handler();
      } catch (err) {
        console.error(err);
      }
    });
  }

  // ブラウザに「このデータは消さないで」と頼む（対応しているブラウザだけ）
  function requestPersistence() {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      navigator.storage.persist().catch(() => {});
    }
  }

  // 保存の状態：{ persisted（消されにくい設定になっているか：true/false/null＝不明）, usage, quota }
  // ブラウザが答えない場合に備えて、2秒で打ち切って「不明」にする
  async function getStorageInfo() {
    const info = { persisted: null, usage: null, quota: null };
    const ask = async () => {
      if (navigator.storage && navigator.storage.persisted) info.persisted = await navigator.storage.persisted();
      if (navigator.storage && navigator.storage.estimate) Object.assign(info, await navigator.storage.estimate());
    };
    try {
      await Promise.race([ask(), new Promise((resolve) => setTimeout(resolve, 2000))]);
    } catch (err) {
      // 対応していないブラウザでは不明のまま
    }
    return info;
  }

  // 起動時に1回だけ呼ぶ。結果を { ok, message } で返す
  function init() {
    let raw;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch (err) {
      return {
        ok: false,
        message: 'このブラウザではデータを保存できません。プライベートブラウズを使っている場合は、通常のウィンドウで開いてください。',
      };
    }

    requestPersistence();

    if (raw === null) {
      data = createInitialData();
      try {
        const initial = JSON.stringify(data);
        localStorage.setItem(STORAGE_KEY, initial);
        lastSaved = initial;
      } catch (err) {
        return { ok: false, message: 'データを保存できませんでした。ブラウザの設定を確認してください。' };
      }
      return { ok: true };
    }

    try {
      data = migrate(JSON.parse(raw));
      lastSaved = raw;
    } catch (err) {
      // 読めないデータを上書きしないよう、ここで止める
      console.error(err);
      return {
        ok: false,
        message: `保存されているデータを読み込めませんでした（${err.message}）。データは消さずにそのまま残しています。`,
      };
    }
    return { ok: true };
  }

  // ---- 共通 ----

  function copy(record) {
    return JSON.parse(JSON.stringify(record));
  }

  function active(list) {
    return list.filter((x) => !x.deleted);
  }

  function findActive(list, id, notFoundMessage) {
    const found = list.find((x) => x.id === id && !x.deleted);
    if (!found) throw new Error(notFoundMessage);
    return found;
  }

  function cleanText(value, { label, max, required }) {
    const text = String(value ?? '').trim();
    if (required && !text) throw new Error(`${label}を入力してください。`);
    if (text.length > max) throw new Error(`${label}は${max}文字以内で入力してください。`);
    return text;
  }

  function cleanColor(color) {
    if (!/^#[0-9a-fA-F]{6}$/.test(String(color))) throw new Error('色が正しくありません。');
    return color.toLowerCase();
  }

  function nextOrder(list) {
    return Math.max(-1, ...list.map((x) => x.order ?? -1)) + 1;
  }

  // ---- 表示順（設定の「↑」「↓」で変える：毎週の社用・必要人数の時間帯） ----
  // まだ並び替えていない項目（order がない）は、今までどおりの順（曜日・時刻の順など）で、並び替えた項目のあとに並ぶ。
  // あとから追加した項目も order を持たないので、並び替えた一覧では一番下に入る。
  function byOrder(fallback) {
    return (a, b) => {
      const ao = Number.isFinite(a.order);
      const bo = Number.isFinite(b.order);
      if (ao && bo) return a.order - b.order || fallback(a, b);
      if (ao !== bo) return ao ? -1 : 1;
      return fallback(a, b);
    };
  }

  // 表示中の並び（ids）で、id の項目を1つ上（-1）か1つ下（+1）へ動かし、その並びを 0, 1, 2… の order として保存する
  function reorderList(key, ids, id, direction) {
    const index = ids.indexOf(id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= ids.length) return;
    const next = [...ids];
    [next[index], next[target]] = [next[target], next[index]];
    commit((d) => {
      const now = U.nowIso();
      next.forEach((rid, i) => {
        const r = d[key].find((x) => x.id === rid);
        if (r && r.order !== i) Object.assign(r, { order: i, updatedAt: now });
      });
    });
  }

  // ---- 店舗（初期は 店舗A・店舗B。自由に追加・削除できる） ----
  // 削除は本当に消さず deleted: true にする（その店舗のスタッフ・シフト・集計の記録は残り、「元に戻す」で戻せる）

  function getStores() {
    return active(data.stores)
      .sort((a, b) => a.order - b.order)
      .map(copy);
  }

  function getStore(id) {
    const s = data.stores.find((x) => x.id === id);
    return s ? copy(s) : null;
  }

  // 削除した店舗の一覧（元に戻す用）
  function getDeletedStores() {
    return data.stores
      .filter((s) => s.deleted)
      .sort((a, b) => a.order - b.order)
      .map(copy);
  }

  // 店舗名・営業時間・定休日のチェック
  function normalizeStore(fields, exceptId) {
    const name = cleanText(fields.name, { label: '店舗名', max: MAX_STORE_NAME, required: true });
    if (active(data.stores).some((s) => s.id !== exceptId && s.name === name)) {
      throw new Error(`「${name}」はすでにあります。別の名前にしてください。`);
    }

    if (!U.isValidTime(fields.open) || !U.isValidTime(fields.close)) throw new Error('営業時間が正しくありません。');
    if (U.toMinutes(fields.open) >= U.toMinutes(fields.close)) throw new Error('閉店時刻は開店時刻より後にしてください。');

    const closedWeekdays = [...new Set(fields.closedWeekdays || [])].map(Number).sort((a, b) => a - b);
    if (closedWeekdays.some((w) => !Number.isInteger(w) || w < 0 || w > 6)) throw new Error('定休日が正しくありません。');
    if (closedWeekdays.length === 7) throw new Error('すべての曜日を定休日にはできません。');

    // 第○週の○曜日の定休日（例：第1・第3火曜 → [{ weekday: 2, weeks: [1, 3] }]）。毎週の定休日と同じ曜日は不要なので外す
    const nth = new Map();
    for (const item of fields.closedNthWeekdays || []) {
      const weekday = Number(item && item.weekday);
      const weeks = [...new Set((item && item.weeks) || [])].map(Number).sort((a, b) => a - b);
      if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new Error('第○週の定休日の曜日が正しくありません。');
      if (!weeks.length || weeks.some((w) => !Number.isInteger(w) || w < 1 || w > 5)) throw new Error('第○週の定休日は、第1〜第5週から選んでください。');
      if (closedWeekdays.includes(weekday)) continue;
      nth.set(weekday, [...new Set([...(nth.get(weekday) || []), ...weeks])].sort((a, b) => a - b));
    }
    const closedNthWeekdays = [...nth].sort((a, b) => a[0] - b[0]).map(([weekday, weeks]) => ({ weekday, weeks }));

    return { name, open: fields.open, close: fields.close, closedWeekdays, closedNthWeekdays };
  }

  // まだ使われていない色を選ぶ（店舗の目印の色）
  function nextStoreColor() {
    const used = new Set(active(data.stores).map((s) => s.color));
    return K.defaults.storeColors.find((c) => !used.has(c)) || K.defaults.storeColors[data.stores.length % K.defaults.storeColors.length];
  }

  // 店舗を追加する。チェックの基準も、その店舗専用に初期値で持たせる
  function addStore(fields) {
    const clean = normalizeStore(fields);
    const now = U.nowIso();
    const store = {
      id: U.uuid(),
      ...clean,
      color: fields.color ? cleanColor(fields.color) : nextStoreColor(),
      order: nextOrder(data.stores),
      checks: { ...K.defaults.checks },
      createdAt: now,
      updatedAt: now,
      deleted: false,
    };
    commit((d) => d.stores.push(store));
    return copy(store);
  }

  // 店舗を削除する（在籍中のスタッフがいる店舗は削除できない。最後の1店舗も削除できない）
  function deleteStore(id) {
    const store = findActive(data.stores, id, '店舗が見つかりませんでした。');
    if (active(data.stores).length <= 1) throw new Error('店舗は最低1つ必要です。');
    const members = active(data.staff).filter((m) => m.storeId === id && m.active);
    if (members.length) {
      throw new Error(
        `${store.name}には在籍中のスタッフが${members.length}人います（${members.map((m) => m.name).join('、')}）。` +
          '先にスタッフをほかの店舗に移すか、「在籍中」を外してください。'
      );
    }
    commit((d) => {
      const s = d.stores.find((x) => x.id === id);
      s.deleted = true;
      s.updatedAt = U.nowIso();
    });
  }

  // 削除した店舗を元に戻す
  function restoreStore(id) {
    const store = data.stores.find((s) => s.id === id && s.deleted);
    if (!store) throw new Error('店舗が見つかりませんでした。');
    if (active(data.stores).some((s) => s.name === store.name)) {
      throw new Error(`「${store.name}」という店舗がすでにあるため、元に戻せません。先にどちらかの名前を変えてください。`);
    }
    commit((d) => {
      const s = d.stores.find((x) => x.id === id);
      s.deleted = false;
      s.updatedAt = U.nowIso();
    });
  }

  // 店舗の並び順を、1つ上（-1）か1つ下（+1）と入れ替える
  function moveStore(id, direction) {
    findActive(data.stores, id, '店舗が見つかりませんでした。');
    const list = getStores();
    const index = list.findIndex((s) => s.id === id);
    const other = list[index + direction];
    if (index < 0 || !other) return;
    commit((d) => {
      const a = d.stores.find((s) => s.id === id);
      const b = d.stores.find((s) => s.id === other.id);
      [a.order, b.order] = [b.order, a.order];
      a.updatedAt = b.updatedAt = U.nowIso();
    });
  }

  function updateStore(id, fields) {
    const current = findActive(data.stores, id, '店舗が見つかりませんでした。');
    // 第○週の定休日を渡されないときは、今の設定のまま
    const { name, closedWeekdays, closedNthWeekdays } = normalizeStore({ closedNthWeekdays: current.closedNthWeekdays, ...fields }, id);
    const color = fields.color ? cleanColor(fields.color) : null;

    commit((d) => {
      if (color) d.stores.find((s) => s.id === id).color = color;
      Object.assign(d.stores.find((s) => s.id === id), {
        name,
        open: fields.open,
        close: fields.close,
        closedWeekdays,
        closedNthWeekdays,
        updatedAt: U.nowIso(),
      });
    });
  }

  // ---- 臨時休業（期間）：店舗ごと・入れた期間だけ（年末年始など）。くり返さない ----
  // store.closedPeriods：[{ id, start, end, note }]（start・end は "2026-12-29" の形。両端の日を含む）
  const MAX_CLOSED_PERIODS = 400;
  const MAX_CLOSED_DAYS = 62;
  const MAX_SPECIAL_HOURS = 400;

  function closedPeriodsOf(store) {
    return Array.isArray(store && store.closedPeriods) ? store.closedPeriods : [];
  }

  // 追加する。期間の中に入力済みの勤務があれば、その件数を返す（勤務は変えない）
  function addClosedPeriod(storeId, fields) {
    const store = findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    const start = String((fields && fields.start) || '');
    const end = String((fields && fields.end) || start);
    if (!U.isValidDate(start) || !U.isValidDate(end)) throw new Error('休業の開始日と終了日を選んでください。');
    if (start > end) throw new Error('終了日は開始日と同じか、後の日にしてください。');
    const days = Math.round((new Date(`${end}T00:00:00Z`) - new Date(`${start}T00:00:00Z`)) / 86400000) + 1;
    if (days > MAX_CLOSED_DAYS) throw new Error(`臨時休業は${MAX_CLOSED_DAYS}日以内にしてください。`);
    const note = cleanText((fields && fields.note) || '', { label: 'メモ', max: 20, required: false });
    const list = closedPeriodsOf(store);
    if (list.length >= MAX_CLOSED_PERIODS) throw new Error(`臨時休業は${MAX_CLOSED_PERIODS}件までです。古いものを削除してください。`);
    const overlap = list.find((p) => p.start <= end && start <= p.end);
    if (overlap) throw new Error(`${overlap.start}〜${overlap.end} の臨時休業と重なっています。`);
    const period = { id: U.uuid(), start, end, note };
    commit((d) => {
      const s = d.stores.find((x) => x.id === storeId);
      s.closedPeriods = [...closedPeriodsOf(s), period].sort((a, b) => a.start.localeCompare(b.start));
      s.specialHours = (s.specialHours || []).filter((h) => h.date < start || h.date > end); // 休業にした日の特別営業時間は外す
      s.updatedAt = U.nowIso();
    });
    const worked = active(data.shifts).filter((s) => s.storeId === storeId && s.date >= start && s.date <= end && (s.kind === 'work' || s.kind === 'business')).length;
    return { period, worked };
  }

  function removeClosedPeriod(storeId, periodId) {
    const store = findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    if (!closedPeriodsOf(store).some((p) => p.id === periodId)) throw new Error('臨時休業が見つかりませんでした。');
    commit((d) => {
      const s = d.stores.find((x) => x.id === storeId);
      s.closedPeriods = closedPeriodsOf(s).filter((p) => p.id !== periodId);
      s.updatedAt = U.nowIso();
    });
  }

  // ---- カレンダーから：日付ごと・曜日ごとに休業にする／戻す ----
  // 休業の日は closedPeriods（続いた日は1つの期間）にまとめて持つ。日付で足し引きしたあと、続いた日をつなぎ直す

  function addDaysStr(date, n) {
    const t = new Date(`${date}T00:00:00Z`);
    t.setUTCDate(t.getUTCDate() + n);
    return t.toISOString().slice(0, 10);
  }

  // 期間の一覧 → 日付ごとのメモ（Map：日付 → メモ）
  function closedDayMap(store) {
    const days = new Map();
    for (const p of closedPeriodsOf(store)) {
      for (let d = p.start; d <= p.end; d = addDaysStr(d, 1)) days.set(d, p.note || '');
    }
    return days;
  }

  // 日付ごとのメモ → 期間の一覧（続いた日で、メモが同じものを1つにまとめる）
  function periodsFromDays(days, oldList) {
    const dates = [...days.keys()].sort();
    const list = [];
    for (const d of dates) {
      const last = list[list.length - 1];
      if (last && addDaysStr(last.end, 1) === d && last.note === days.get(d)) last.end = d;
      else list.push({ start: d, end: d, note: days.get(d) });
    }
    // 前と同じ期間は、id をそのまま使う
    return list.map((p) => {
      const same = oldList.find((o) => o.start === p.start && o.end === p.end && (o.note || '') === p.note);
      return { id: same ? same.id : U.uuid(), ...p };
    });
  }

  function workedOn(storeId, dates) {
    const set = new Set(dates);
    return active(data.shifts).filter((x) => x.storeId === storeId && set.has(x.date) && (x.kind === 'work' || x.kind === 'business')).length;
  }

  // dates を休業にする（on）／戻す（off）。休業にした日の特別営業時間は外す。戻り値：入力済みの勤務の件数（休業にした日だけ）
  function setClosedDays(storeId, dates, on, note = '') {
    const store = findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    if (!dates.length || dates.some((d) => !U.isValidDate(d))) throw new Error('日付が正しくありません。');
    const memo = cleanText(note, { label: 'メモ', max: 20, required: false });
    const days = closedDayMap(store);
    for (const d of dates) {
      if (on) days.set(d, days.has(d) ? days.get(d) : memo);
      else days.delete(d);
    }
    const list = periodsFromDays(days, closedPeriodsOf(store));
    if (list.length > MAX_CLOSED_PERIODS) throw new Error(`臨時休業は${MAX_CLOSED_PERIODS}件までです。古いものを削除してください。`);
    const dateSet = new Set(dates);
    commit((d) => {
      const s = d.stores.find((x) => x.id === storeId);
      s.closedPeriods = list;
      if (on) s.specialHours = (s.specialHours || []).filter((h) => !dateSet.has(h.date));
      s.updatedAt = U.nowIso();
    });
    return { worked: on ? workedOn(storeId, dates) : 0 };
  }

  // その日を休業に／戻す（カレンダーの日付）
  function setClosedDay(storeId, date, on, note = '') {
    return setClosedDays(storeId, [date], on, note);
  }

  // その月のその曜日を、すべて休業に／戻す（カレンダーの曜日）。毎週の定休日・第○週の定休日の日は対象にしない
  function setClosedWeekdayInMonth(storeId, month, weekday, on) {
    const store = findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    if (!/^\d{4}-\d{2}$/.test(month) || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new Error('月・曜日が正しくありません。');
    const plain = { ...store, closedPeriods: [] };
    const dates = K.calc.monthDates(month).filter((d) => K.calc.weekdayOf(d) === weekday && !K.calc.isStoreClosed(plain, d));
    if (!dates.length) return { worked: 0, count: 0 };
    return { ...setClosedDays(storeId, dates, on), count: dates.length };
  }

  // ---- 曜日ごとの営業時間・特別営業時間 ----
  // store.weekHours：{ "0"〜"6": { open, close } }（入れた曜日だけ。ない曜日は store.open〜store.close）
  // store.specialHours：[{ id, date, open, close, note }]（その日だけ。くり返さない）
  function checkHours(open, close) {
    if (!U.isValidTime(open) || !U.isValidTime(close)) throw new Error('営業時間が正しくありません。');
    if (U.toMinutes(open) >= U.toMinutes(close)) throw new Error('閉店時刻は開店時刻より後にしてください。');
  }

  // 7曜日分をまとめて保存する。hours：{ "0"〜"6": { open, close } }。store.open〜close と同じ曜日も、そのまま持つ
  function setWeekHours(storeId, hours) {
    findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    const clean = {};
    for (let w = 0; w < 7; w += 1) {
      const h = hours && hours[String(w)];
      if (!h) continue;
      checkHours(h.open, h.close);
      clean[String(w)] = { open: h.open, close: h.close };
    }
    commit((d) => {
      const s = d.stores.find((x) => x.id === storeId);
      s.weekHours = clean;
      s.updatedAt = U.nowIso();
    });
  }

  // その日の特別営業時間を入れる（休業の日なら、休業を外す）。同じ日があれば書き換える
  function setSpecialHours(storeId, date, fields) {
    const store = findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    if (!U.isValidDate(date)) throw new Error('日付が正しくありません。');
    checkHours(fields && fields.open, fields && fields.close);
    const note = cleanText((fields && fields.note) || '', { label: 'メモ', max: 20, required: false });
    const list = (store.specialHours || []).filter((h) => h.date !== date);
    if (list.length >= MAX_SPECIAL_HOURS) throw new Error(`特別営業時間は${MAX_SPECIAL_HOURS}件までです。古いものを削除してください。`);
    const old = (store.specialHours || []).find((h) => h.date === date);
    const item = { id: old ? old.id : U.uuid(), date, open: fields.open, close: fields.close, note };
    const days = closedDayMap(store);
    const wasClosed = days.delete(date);
    commit((d) => {
      const s = d.stores.find((x) => x.id === storeId);
      s.specialHours = [...list, item].sort((a, b) => a.date.localeCompare(b.date));
      if (wasClosed) s.closedPeriods = periodsFromDays(days, closedPeriodsOf(s));
      s.updatedAt = U.nowIso();
    });
    return item;
  }

  function removeSpecialHours(storeId, date) {
    const store = findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    if (!(store.specialHours || []).some((h) => h.date === date)) throw new Error('特別営業時間が見つかりませんでした。');
    commit((d) => {
      const s = d.stores.find((x) => x.id === storeId);
      s.specialHours = (s.specialHours || []).filter((h) => h.date !== date);
      s.updatedAt = U.nowIso();
    });
  }

  // ---- 勤務パターン ----

  // 勤務パターンは「全店舗共通」（storeId なし。以前からのパターンはすべてこれ）か「その店舗専用」（storeId あり）
  // 出勤・退勤の時刻は15分単位まで（画面では30分単位が基本で、切り替えると15分単位も選べる）
  const PATTERN_TIME_STEP = 15;
  const PATTERN_SLOTS = ['early', 'late'];

  function patternAvailableIn(pattern, storeId) {
    return !pattern.storeId || pattern.storeId === storeId;
  }

  // 勤務パターンの並び順。店舗ごとに持つ（store.patternOrder：勤務パターンIDの並び）。
  // 全店舗共通のパターンも、店舗ごとに別の順番にできる。並びにないもの（並び替えていない・あとから追加）は開始時刻の早い順で後ろに
  function comparePatterns(storeId) {
    const store = storeId ? data.stores.find((s) => s.id === storeId) : null;
    const order = store && Array.isArray(store.patternOrder) ? store.patternOrder : [];
    const rank = (p) => {
      const i = order.indexOf(p.id);
      return i < 0 ? order.length : i;
    };
    return (a, b) => rank(a) - rank(b) || a.start.localeCompare(b.start) || a.end.localeCompare(b.end);
  }

  // storeId を渡すと、その店舗で使えるもの（共通＋その店舗専用）だけを、その店舗の並び順で。渡さないときは開始時刻の早い順
  function getPatterns({ storeId } = {}) {
    return active(data.shiftPatterns)
      .filter((p) => !storeId || patternAvailableIn(p, storeId))
      .sort(comparePatterns(storeId))
      .map(copy);
  }

  // その店舗での並び順で、1つ上（-1）か1つ下（+1）へ動かす。
  // 画面では「店舗専用」と「全店舗共通」に分けて表示するので、同じ区分の中で隣のものと入れ替える
  function movePattern(id, direction, storeId) {
    findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    const list = getPatterns({ storeId });
    const me = list.find((p) => p.id === id);
    if (!me) throw new Error('勤務パターンが見つかりませんでした。');
    const group = list.filter((p) => Boolean(p.storeId) === Boolean(me.storeId));
    const other = group[group.findIndex((p) => p.id === id) + direction];
    if (!other) return;
    const ids = list.map((p) => p.id);
    const i = ids.indexOf(id);
    const j = ids.indexOf(other.id);
    [ids[i], ids[j]] = [ids[j], ids[i]];
    commit((d) => {
      Object.assign(d.stores.find((s) => s.id === storeId), { patternOrder: ids, updatedAt: U.nowIso() });
    });
  }

  function getPattern(id) {
    const p = data.shiftPatterns.find((x) => x.id === id);
    return p ? copy(p) : null;
  }

  function normalizePattern(fields, exceptId) {
    if (!U.isValidTime(fields.start, PATTERN_TIME_STEP) || !U.isValidTime(fields.end, PATTERN_TIME_STEP)) {
      throw new Error('勤務時間が正しくありません（15分単位で設定してください）。');
    }
    const duration = U.toMinutes(fields.end) - U.toMinutes(fields.start);
    if (duration <= 0) throw new Error('終了時刻は開始時刻より後にしてください。');

    const breakMinutes = Number(fields.breakMinutes);
    if (!Number.isInteger(breakMinutes) || breakMinutes < 0 || breakMinutes % 15 !== 0) {
      throw new Error('休憩の長さが正しくありません。');
    }
    if (breakMinutes >= duration) throw new Error('休憩の長さは、勤務時間より短くしてください。');

    // 使う店舗：空なら全店舗共通
    const storeId = fields.storeId || null;
    if (storeId) findActive(data.stores, storeId, '店舗が見つかりませんでした。');

    // 同じ店舗で使えるパターンどうしで、表示名が重ならないようにする
    const label = cleanText(fields.label, { label: '表示名', max: MAX_PATTERN_LABEL, required: true });
    const clash = active(data.shiftPatterns).some(
      (p) => p.id !== exceptId && p.label === label && (!p.storeId || !storeId || p.storeId === storeId)
    );
    if (clash) throw new Error(`表示名「${label}」はすでにあります。別の表示名にしてください。`);

    // 専用にする店舗以外のスタッフが使っていたら、変えられない
    if (exceptId && storeId) {
      const others = active(data.staff).filter((s) => s.storeId !== storeId && s.patternIds.includes(exceptId));
      if (others.length) {
        throw new Error(`${others.map((s) => s.name).join('、')} さん（ほかの店舗）が使っているため、この店舗専用にはできません。`);
      }
    }

    // 平日用／土日祝用（空＝どちらでも）と、早番／遅番（空＝区別なし）。AIシフト作成で、その日に使えるパターンを選ぶのに使う
    const dayType = fields.dayType || null;
    if (dayType !== null && !DAY_TYPES.includes(dayType)) throw new Error('平日用か土日祝用かを選んでください。');
    const slot = fields.slot || null;
    if (slot !== null && !PATTERN_SLOTS.includes(slot)) throw new Error('早番か遅番かを選んでください。');

    return { start: fields.start, end: fields.end, breakMinutes, label, color: cleanColor(fields.color), storeId, dayType, slot };
  }

  function addPattern(fields) {
    const clean = normalizePattern(fields);
    const now = U.nowIso();
    const pattern = { id: U.uuid(), ...clean, createdAt: now, updatedAt: now, deleted: false };
    commit((d) => d.shiftPatterns.push(pattern));
    return copy(pattern);
  }

  function updatePattern(id, fields) {
    const current = findActive(data.shiftPatterns, id, '勤務パターンが見つかりませんでした。');
    // 平日用／土日祝用・早番／遅番を渡されないときは、今の設定のまま
    const clean = normalizePattern({ dayType: current.dayType, slot: current.slot, ...fields }, id);
    commit((d) => {
      Object.assign(d.shiftPatterns.find((p) => p.id === id), clean, { updatedAt: U.nowIso() });
    });
  }

  // この勤務パターンを使えるスタッフ（削除されていない人）
  function getPatternUsers(id) {
    return active(data.staff)
      .filter((s) => s.patternIds.includes(id))
      .map(copy);
  }

  // 削除すると、スタッフの「使える勤務パターン」からも外れる。
  // それで使えるパターンが0になるスタッフがいる場合は削除できない
  function deletePattern(id) {
    findActive(data.shiftPatterns, id, '勤務パターンが見つかりませんでした。');
    const stuck = getPatternUsers(id).filter((s) => s.patternIds.filter((p) => p !== id).length === 0);
    if (stuck.length) {
      const names = stuck.map((s) => s.name).join('、');
      throw new Error(`${names} さんが使える勤務パターンがなくなるため、削除できません。先にスタッフの設定で別のパターンを選んでください。`);
    }
    commit((d) => {
      const now = U.nowIso();
      const pattern = d.shiftPatterns.find((p) => p.id === id);
      pattern.deleted = true;
      pattern.updatedAt = now;
      for (const s of d.staff) {
        if (!s.deleted && s.patternIds.includes(id)) {
          s.patternIds = s.patternIds.filter((p) => p !== id);
          // 曜日ごとの勤務からも外す
          if (s.weeklyPatterns) {
            for (const w of Object.keys(s.weeklyPatterns)) if (s.weeklyPatterns[w] === id) delete s.weeklyPatterns[w];
          }
          s.updatedAt = now;
        }
      }
    });
  }

  // ---- スタッフ ----

  // storeId を指定するとその店舗だけ。includeInactive で在籍していない人も含める
  // 12/4〜 削除した人・在籍中を外した人（勤怠の画面で、その月に打刻がある人を出すため）。former: 'deleted' | 'inactive'
  function getFormerStaff(storeId) {
    return data.staff
      .filter((s) => s.storeId === storeId && (s.deleted || !s.active))
      .sort((a, b) => a.order - b.order)
      .map((s) => ({ ...copy(s), former: s.deleted ? 'deleted' : 'inactive' }));
  }

  function getStaff({ storeId, includeInactive = false } = {}) {
    return active(data.staff)
      .filter((s) => (!storeId || s.storeId === storeId) && (includeInactive || s.active))
      .sort((a, b) => a.order - b.order)
      .map(copy);
  }

  function getStaffMember(id) {
    const s = data.staff.find((x) => x.id === id);
    return s ? copy(s) : null;
  }

  function normalizeStaff(fields, exceptId) {
    const name = cleanText(fields.name, { label: '表示名', max: MAX_STAFF_NAME, required: true });
    // 同じ表示名は、同じ店舗の中だけ重ならないようにする（複数の店舗で働く人は、店舗ごとに同じ名前で登録できる）
    if (active(data.staff).some((s) => s.id !== exceptId && s.name === name && s.storeId === fields.storeId)) {
      throw new Error(`「${name}」さんは、この店舗にすでに登録されています。別の表示名にしてください。`);
    }

    findActive(data.stores, fields.storeId, '所属店舗を選んでください。');
    // 職種（4種類）。St／As のどちらで数えるか（role）は職種から決める。職種のない以前の記録は役割から
    const position = fields.position || fields.role;
    if (!POSITIONS.includes(position)) throw new Error('職種を選んでください。');
    const role = U.POSITION_ROLE[position];

    const title = cleanText(fields.title, { label: '肩書き', max: MAX_TITLE, required: false });

    // 勤務時間がまだ決まっていない人もいるので、使える勤務パターンは0個でもよい
    const patternIds = [...new Set(fields.patternIds || [])];
    for (const pid of patternIds) {
      const p = findActive(data.shiftPatterns, pid, '選んだ勤務パターンが見つかりませんでした。');
      if (!patternAvailableIn(p, fields.storeId)) throw new Error(`「${p.label}」は、ほかの店舗専用の勤務パターンです。`);
    }

    // 曜日ごとのいつもの勤務：{ "0"〜"6"（日〜土）: 勤務パターンID・"off"（通常休）・"business:勤務パターンID"（社用・11/5〜） }
    // 使える勤務パターンから外したものは、自動で外す
    const weeklyPatterns = {};
    for (const [w, value] of Object.entries(fields.weeklyPatterns || {})) {
      if (!/^[0-6]$/.test(w) || !value) continue;
      if (value === 'off' || patternIds.includes(value) || (weeklyBusinessPattern(value) && patternIds.includes(weeklyBusinessPattern(value)))) weeklyPatterns[w] = value;
    }

    return {
      name,
      storeId: fields.storeId,
      role,
      position,
      title,
      patternIds,
      weeklyPatterns,
      active: fields.active !== false,
      ...normalizeStaffConditions(fields),
    };
  }

  // いつもの勤務の「社用」（"business:勤務パターンID"）なら、その勤務パターンID。ほかは null
  function weeklyBusinessPattern(value) {
    return typeof value === 'string' && value.startsWith('business:') ? value.slice(9) || null : null;
  }

  // 勤務条件（AIシフト作成でも使う）：雇用形態・新人・戦力外・週休・月の休日数・固定休・この店舗で働く曜日・備考・ログイン用メール
  function normalizeStaffConditions(fields) {
    const employment = fields.employment || 'full';
    if (!EMPLOYMENTS.includes(employment)) throw new Error('雇用形態を選んでください。');
    // パートの「休みの日数を決めない」（11/5〜）：AIシフト作成は、人数が足りない日にだけ入れる。週休・月の休日数は使わない
    const offFlex = employment === 'part' && Boolean(fields.offFlex);
    // この人が休み・社用の日は出勤する相手（スタッフID・11/8〜）。空ならなし
    const coverFor = typeof fields.coverFor === 'string' && fields.coverFor ? fields.coverFor : null;

    let weeklyOffDays = offFlex || fields.weeklyOffDays === '' || fields.weeklyOffDays === undefined ? null : fields.weeklyOffDays;
    if (weeklyOffDays !== null) {
      weeklyOffDays = Number(weeklyOffDays);
      if (!Number.isInteger(weeklyOffDays) || weeklyOffDays < 1 || weeklyOffDays > 6) throw new Error('週休の日数が正しくありません。');
    }
    // 本人の月の休日数（空＝設定 > チェックの「月の休日数の目安」を使う）
    let monthlyOffDays = offFlex || fields.monthlyOffDays === '' || fields.monthlyOffDays === undefined || fields.monthlyOffDays === null ? null : fields.monthlyOffDays;
    if (monthlyOffDays !== null) {
      monthlyOffDays = Number(monthlyOffDays);
      if (!Number.isInteger(monthlyOffDays) || monthlyOffDays < 0 || monthlyOffDays > 31) throw new Error('月の休日数が正しくありません（0〜31日）。');
    }

    const weekdays = (list, label) => {
      const clean = [...new Set((list || []).map(Number))].sort((a, b) => a - b);
      if (clean.some((w) => !Number.isInteger(w) || w < 0 || w > 6)) throw new Error(`${label}が正しくありません。`);
      return clean;
    };
    const fixedOff = {
      weekdays: weekdays(fields.fixedOff && fields.fixedOff.weekdays, '固定休'),
      holidays: Boolean(fields.fixedOff && fields.fixedOff.holidays),
    };
    // この店舗で働く曜日（空＝すべての曜日）。複数の店舗で働く人の、店舗ごとの曜日
    const workWeekdays = weekdays(fields.workWeekdays, 'この店舗で働く曜日');
    if (workWeekdays.length === 7) workWeekdays.length = 0;

    const note = cleanText(fields.note, { label: '備考', max: MAX_STAFF_NOTE, required: false });
    const email = cleanEmail(fields.email);
    // 勤怠の集計表の上の欄（11/12〜）：従業員番号・氏名（空なら表示名を使う）
    const employeeNo = cleanText(fields.employeeNo, { label: '従業員番号', max: 20, required: false });
    const fullName = cleanText(fields.fullName, { label: '氏名', max: 30, required: false });

    return {
      employment,
      offFlex,
      coverFor,
      isNew: Boolean(fields.isNew),
      excludeFromCount: Boolean(fields.excludeFromCount),
      weeklyOffDays,
      monthlyOffDays,
      fixedOff,
      workWeekdays,
      note,
      email,
      employeeNo,
      fullName,
      personId: fields.personId || null,
    };
  }

  // ログイン用のメールアドレス（小文字にそろえる。空はなし）
  function cleanEmail(value) {
    const email = String(value || '').trim().toLowerCase();
    if (!email) return '';
    if (email.length > 254 || !/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(email)) throw new Error('メールアドレスが正しくありません。');
    return email;
  }

  // ---- スタッフのログイン（staffAccounts） ----
  // スタッフに登録したメールアドレスから作る（画面からは直接変えない）。
  // id はメールアドレス。同じ人（personId が同じ、または同じ記録）にだけ、同じメールを使える。
  // Firestore のルールは、ログインした人のメールでこの記録を探し、本人のスタッフ記録と所属店舗だけを読めるようにする。
  function rebuildStaffAccounts(d) {
    const byEmail = new Map();
    for (const s of d.staff) {
      if (s.deleted || !s.active || !s.email) continue;
      if (!byEmail.has(s.email)) byEmail.set(s.email, []);
      byEmail.get(s.email).push(s);
    }
    const now = U.nowIso();
    d.staffAccounts = d.staffAccounts || [];
    for (const account of d.staffAccounts) {
      if (!byEmail.has(account.id) && !account.deleted) Object.assign(account, { staffIds: [], storeIds: [], deleted: true, updatedAt: now });
    }
    for (const [email, members] of byEmail) {
      const next = { staffIds: members.map((m) => m.id).sort(), storeIds: [...new Set(members.map((m) => m.storeId))].sort() };
      const account = d.staffAccounts.find((a) => a.id === email);
      if (!account) {
        d.staffAccounts.push({ id: email, email, ...next, createdAt: now, updatedAt: now, deleted: false });
      } else if (account.deleted || JSON.stringify([account.staffIds, account.storeIds]) !== JSON.stringify([next.staffIds, next.storeIds])) {
        Object.assign(account, next, { deleted: false, updatedAt: now });
      }
    }
  }

  // ---- 幹部（managers・11/15〜） ----
  // id はログイン用のメールアドレス（小文字）。Firestore のルールは、ログインした人のメールでこの記録を探し、担当店舗（storeIds）を決める。
  // staffId：スタッフの名簿の本人（つないだとき）。つないだ幹部は、名前とメールアドレスを名簿から取り、
  //   名簿でメールアドレスを変えると、幹部の記録も新しいアドレスに移る（updateStaff）。
  //   Firebase の管理画面で作った以前の記録（staffId がない）は、名簿に同じアドレスの人がいれば、その人とつながっているとみなす。
  // 外すときは消さず deleted: true にする（ルールでも消せない）。
  const MAX_MANAGER_NAME = 12;

  // つながっている名簿の人（いなければ null）
  function managerStaff(m, d = data) {
    if (m.staffId) {
      const s = d.staff.find((x) => x.id === m.staffId && !x.deleted);
      if (s) return s;
    }
    return d.staff.find((s) => !s.deleted && s.email && s.email === m.id) || null;
  }

  // この名簿の人が幹部なら、その記録（なければ null）
  function managerOfStaff(member, d = data) {
    return active(d.managers).find((m) => m.staffId === member.id || (!m.staffId && member.email && m.id === member.email && managerStaff(m, d) === member)) || null;
  }

  // 幹部の一覧（外した人は入れない）。name・email は、つながっている名簿の人がいればそちらから
  // ---- 予約サイトへの入力のチェック（11/20〜 シフト表 › 予約サイト） ----
  // 1件＝店舗・スタッフ・予約サイト・月（「設定なし」は月なし＝次の月もそのまま）。sig は、チェックしたときの予定のしるし（あとで変わったら知らせる）
  const BOOKING_SITES = ['coming', 'hpb'];
  function bookingCheckId(storeId, staffId, site, month) {
    return site === 'none' ? `bk_${storeId}_${staffId}_none` : `bk_${storeId}_${staffId}_${site}_${month}`;
  }
  function getBookingChecks({ storeId, month } = {}) {
    return active(data.bookingChecks)
      .filter((c) => (!storeId || c.storeId === storeId) && (c.site === 'none' || !month || c.month === month))
      .map(copy);
  }
  function setBookingCheck({ storeId, staffId, site, month = '', sig = '', by = '' }) {
    if (!active(data.stores).some((s) => s.id === storeId)) throw new Error('店舗が見つかりませんでした。');
    if (!data.staff.some((m) => m.id === staffId && !m.deleted)) throw new Error('スタッフが見つかりませんでした。');
    if (![...BOOKING_SITES, 'none'].includes(site)) throw new Error('予約サイトの種類が正しくありません。');
    if (site !== 'none' && !/^\d{4}-\d{2}$/.test(month)) throw new Error('月が正しくありません。');
    const id = bookingCheckId(storeId, staffId, site, month);
    const now = U.nowIso();
    const record = { id, storeId, staffId, site, month: site === 'none' ? '' : month, sig: String(sig).slice(0, 40), by: String(by).slice(0, 254), checkedAt: now };
    commit((d) => {
      const cur = d.bookingChecks.find((x) => x.id === id);
      if (cur) Object.assign(cur, record, { deleted: false, updatedAt: now });
      else d.bookingChecks.push({ ...record, createdAt: now, updatedAt: now, deleted: false });
    });
    return copy(record);
  }
  function clearBookingCheck({ storeId, staffId, site, month = '' }) {
    const id = bookingCheckId(storeId, staffId, site, month);
    if (!active(data.bookingChecks).some((x) => x.id === id)) return;
    commit((d) => {
      const cur = d.bookingChecks.find((x) => x.id === id);
      cur.deleted = true;
      cur.updatedAt = U.nowIso();
    });
  }

  // ---- 予約サイトの勤務パターン（12/1〜 v63 シフト転記アシスタント） ----
  // 1件＝店舗・予約サイト（'hpb'＝SALON BOARD／'coming'＝coming-soon）の勤務パターン1つ
  //   { id, storeId, site, name（プルダウンの名前 例：佐2）, short（SALON BOARD の表の短縮名 例：佐。coming-soon は空）, start, end（"09:30"） }
  const MAX_BOOKING_PATTERNS = 60;
  const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
  function normTime(t) {
    const m = String(t || '').trim().match(/^(\d{1,2}):?(\d{2})$/);
    if (!m) return '';
    const v = `${m[1].padStart(2, '0')}:${m[2]}`;
    return TIME_RE.test(v) ? v : '';
  }
  function getBookingPatterns({ storeId, site } = {}) {
    return active(data.bookingPatterns)
      .filter((p) => (!storeId || p.storeId === storeId) && (!site || p.site === site))
      .sort((a, b) => (a.start + a.end).localeCompare(b.start + b.end) || String(a.name).localeCompare(String(b.name)))
      .map(copy);
  }
  function addBookingPattern({ storeId, site, name, short = '', start, end }) {
    if (!active(data.stores).some((s) => s.id === storeId)) throw new Error('店舗が見つかりませんでした。');
    if (!BOOKING_SITES.includes(site)) throw new Error('予約サイトの種類が正しくありません。');
    const nm = String(name || '').trim().slice(0, 30);
    if (!nm) throw new Error('勤務パターンの名前を入れてください。');
    const st = normTime(start);
    const en = normTime(end);
    if (!st || !en) throw new Error('開始と終了の時間を「09:30」の形で入れてください。');
    if (st >= en) throw new Error('終了は開始より後の時間にしてください。');
    const list = active(data.bookingPatterns).filter((p) => p.storeId === storeId && p.site === site);
    if (list.length >= MAX_BOOKING_PATTERNS) throw new Error(`勤務パターンは${MAX_BOOKING_PATTERNS}個までです。`);
    if (list.some((p) => p.name === nm)) throw new Error(`「${nm}」はもう登録されています。`);
    const now = U.nowIso();
    const record = { id: `bp_${U.uuid()}`, storeId, site, name: nm, short: String(short || '').trim().slice(0, 6), start: st, end: en, createdAt: now, updatedAt: now, deleted: false };
    commit((d) => {
      d.bookingPatterns.push(record);
    });
    return copy(record);
  }
  function deleteBookingPattern(id) {
    if (!active(data.bookingPatterns).some((p) => p.id === id)) return;
    commit((d) => {
      const cur = d.bookingPatterns.find((p) => p.id === id);
      cur.deleted = true;
      cur.updatedAt = U.nowIso();
    });
  }

  // ---- AI会議日程調整（12/12〜）：月ごとに1件（id：mp_YYYY-MM） ----
  //   { month, staffIds, durationMin, windowStart, windowEnd, busy: [{ staffId, date, start, end }], importedAt, importedCount, runAt, history: [{ at, by, date, start, end, staffIds }] }
  //   お客様の情報は入れない（ふさがっている時間だけ）
  const MAX_MEETING_STAFF = 8;
  const MAX_MEETING_BUSY = 3000;
  const MAX_MEETING_HISTORY = 50;
  const meetingId = (month) => `mp_${month}`;
  function getMeetingPlan(month) {
    const r = active(data.meetingPlans).find((x) => x.id === meetingId(month));
    return r ? copy(r) : null;
  }
  function putMeetingPlan(month, patch) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('対象の年月が正しくありません。');
    const now = U.nowIso();
    commit((d) => {
      let r = d.meetingPlans.find((x) => x.id === meetingId(month));
      if (!r) {
        r = { id: meetingId(month), month, staffIds: [], durationMin: null, windowStart: '10:00', windowEnd: '19:00', busy: [], importedAt: null, importedCount: 0, runAt: null, history: [], createdAt: now, deleted: false };
        d.meetingPlans.push(r);
      }
      Object.assign(r, patch, { deleted: false, updatedAt: now });
    });
    return getMeetingPlan(month);
  }
  function saveMeetingSettings(month, { staffIds, durationMin, windowStart, windowEnd }) {
    const ids = [...new Set(staffIds || [])];
    if (ids.length > MAX_MEETING_STAFF) throw new Error(`対象の人は${MAX_MEETING_STAFF}人までです。`);
    for (const id of ids) findActive(data.staff, id, 'スタッフが見つかりませんでした。');
    const dur = durationMin === null || durationMin === '' || durationMin === undefined ? null : Number(durationMin);
    if (dur !== null && (!Number.isInteger(dur) || dur < 30 || dur > 480 || dur % 30)) throw new Error('会議時間は30分〜8時間（30分きざみ）で選んでください。');
    if (!U.isValidTime(windowStart) || !U.isValidTime(windowEnd) || windowStart >= windowEnd) throw new Error('会議にしてよい時間帯が正しくありません。');
    return putMeetingPlan(month, { staffIds: ids, durationMin: dur, windowStart, windowEnd });
  }
  function importMeetingBusy(month, items) {
    const clean = (items || []).filter((x) => x && isActiveStaffId(x.staffId) && U.isValidDate(x.date) && x.date.slice(0, 7) === month && U.isValidTime(x.start, 1) && U.isValidTime(x.end, 1) && x.start < x.end).map((x) => ({ staffId: x.staffId, date: x.date, start: x.start, end: x.end }));
    if (clean.length > MAX_MEETING_BUSY) throw new Error(`取り込めるのは${MAX_MEETING_BUSY}件までです。`);
    return putMeetingPlan(month, { busy: clean, importedAt: U.nowIso(), importedCount: clean.length });
  }
  function markMeetingRun(month) {
    return putMeetingPlan(month, { runAt: U.nowIso() });
  }
  // 確定：対象の人ごとに、日付を指定した社用（会議・ミーティング）を入れる。全員分を確かめてから、まとめて入れる
  //   同じ日・同じ時間の会議がもう入っている人は入れない（重ねて入れない）。戻り値：{ added: [staffId], skipped: [staffId] }
  function confirmMeeting(month, { date, start, end, staffIds }, who) {
    if (!U.isValidDate(date) || date.slice(0, 7) !== month) throw new Error('日付が正しくありません。');
    const ids = [...new Set(staffIds || [])];
    if (!ids.length) throw new Error('対象の人がいません。');
    const added = [];
    const skipped = [];
    const records = [];
    const now = U.nowIso();
    for (const id of ids) {
      const same = active(data.businessTimes).some((b) => b.type === 'date' && b.staffId === id && b.date === date && b.start === start && b.end === end && b.category === 'meeting');
      if (same) {
        skipped.push(id);
        continue;
      }
      const member = findActive(data.staff, id, 'スタッフが見つかりませんでした。');
      let clean;
      try {
        clean = normalizeBusinessTime({ staffId: id, type: 'date', date, start, end, category: 'meeting', note: '' });
      } catch (err) {
        throw new Error(`${member.name}さん：${err.message}`);
      }
      records.push({ id: U.uuid(), ...clean, createdAt: now, updatedAt: now, deleted: false });
      added.push(id);
    }
    const plan = getMeetingPlan(month);
    const history = [{ at: now, by: String(who || ''), date, start, end, staffIds: ids, added: added.length }, ...((plan && plan.history) || [])].slice(0, MAX_MEETING_HISTORY);
    commit((d) => {
      for (const r of records) d.businessTimes.push(r);
    });
    putMeetingPlan(month, { history });
    return { added, skipped };
  }
  // ---- 12/13〜 代表（決める人）に候補を送る・代表が決めた日を、管理者の画面で社用予定に登録する ----
  const MAX_OFFER = 10;
  const offerKey = (c) => `${c.date} ${c.start}-${c.end}`;
  function setMeetingDecider(month, email) {
    const e = String(email || '').trim().toLowerCase();
    if (e && !active(data.managers).some((m) => m.id === e)) throw new Error('決める人は、幹部から選んでください。');
    return putMeetingPlan(month, { deciderEmail: e });
  }
  // 候補（[{ date, start, end, count, all, missing, staffIds }]）を代表に送る。前に送った分と入れ替え。決めた日の登録の記録は消す
  function sendMeetingOffer(month, items, who) {
    const plan = getMeetingPlan(month);
    if (!plan || !plan.deciderEmail) throw new Error('先に「決める人（代表）」を選んでください。');
    const list = (items || []).slice(0, MAX_OFFER).map((c) => {
      const staffIds = (c.staffIds || []).filter(isActiveStaffId);
      return { date: c.date, start: c.start, end: c.end, count: staffIds.length, all: Boolean(c.all), staffIds, names: staffIds.map((id) => (data.staff.find((m) => m.id === id) || {}).name || '') };
    }).filter((c) => U.isValidDate(c.date) && c.date.slice(0, 7) === month && U.isValidTime(c.start) && U.isValidTime(c.end) && c.start < c.end && c.staffIds.length);
    if (!list.length) throw new Error('送る候補がありません。');
    return putMeetingPlan(month, { offer: { sentAt: U.nowIso(), sentBy: String(who || ''), items: list }, offerKeys: list.map(offerKey), applied: null });
  }
  function getMeetingDecision(month) {
    const r = active(data.meetingDecisions).find((x) => x.id === meetingId(month));
    return r ? copy(r) : null;
  }
  // 管理者の画面：代表が決めた日のうち、まだ登録していないもの（送った候補の中にあるものだけ）
  function pendingMeetingDecisions() {
    const out = [];
    for (const d of active(data.meetingDecisions)) {
      const plan = active(data.meetingPlans).find((p) => p.id === d.id);
      if (!plan || !plan.offer) continue;
      const item = plan.offer.items.find((c) => offerKey(c) === offerKey(d));
      if (!item) continue;
      const a = plan.applied;
      if (a && offerKey(a) === offerKey(d) && (a.ok || a.decisionAt === d.updatedAt)) continue; // 登録済み・同じ決定で前に失敗したもの
      out.push({ month: plan.month, decision: copy(d), item: copy(item) });
    }
    return out;
  }
  // 代表が決めた日を、対象の人の社用予定に登録する（失敗しても記録して、同じ決定ではもう試さない）
  function applyMeetingDecision(month) {
    const p = pendingMeetingDecisions().find((x) => x.month === month);
    if (!p) return null;
    const { decision: d, item } = p;
    const base = { date: d.date, start: d.start, end: d.end, at: U.nowIso(), decisionAt: d.updatedAt, by: d.by };
    try {
      const r = confirmMeeting(month, { date: d.date, start: d.start, end: d.end, staffIds: item.staffIds }, `代表 ${d.by}`);
      putMeetingPlan(month, { applied: { ...base, ok: true, added: r.added.length, skipped: r.skipped.length, error: '' } });
      return { ok: true, ...r, decision: d, item };
    } catch (err) {
      putMeetingPlan(month, { applied: { ...base, ok: false, added: 0, skipped: 0, error: String(err.message || err).slice(0, 200) } });
      return { ok: false, error: err.message, decision: d, item };
    }
  }
  // 前に失敗した登録を、もう一度試す（確定を取り消したあとなど）
  function retryMeetingDecision(month) {
    const plan = getMeetingPlan(month);
    if (plan && plan.applied && !plan.applied.ok) putMeetingPlan(month, { applied: null });
    return applyMeetingDecision(month);
  }

  function isActiveStaffId(id) {
    return active(data.staff).some((m) => m.id === id);
  }

  function getManagers() {
    return active(data.managers)
      .map((m) => {
        const s = managerStaff(m);
        return { id: m.id, email: m.id, name: s ? s.name : m.name || '', storeIds: (m.storeIds || []).slice(), staffId: s ? s.id : null };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'ja') || a.id.localeCompare(b.id));
  }

  // 記録を新しいアドレスに移す（同じアドレスなら名前などだけ合わせる）。commit の中で呼ぶ
  function moveManager(d, oldId, { email, name, staffId, storeIds }) {
    const now = U.nowIso();
    const old = d.managers.find((m) => m.id === oldId);
    const nextStores = storeIds || (old ? old.storeIds.slice() : []);
    const fields = { storeIds: nextStores, name: String(name || '').slice(0, MAX_MANAGER_NAME), staffId: staffId || null };
    if (old && old.id === email) {
      const same = JSON.stringify([old.storeIds, old.name || '', old.staffId || null, old.deleted]) === JSON.stringify([fields.storeIds, fields.name, fields.staffId, false]);
      if (!same) Object.assign(old, fields, { deleted: false, updatedAt: now });
      return;
    }
    if (old && !old.deleted) Object.assign(old, { deleted: true, updatedAt: now });
    const existing = d.managers.find((m) => m.id === email);
    if (existing) Object.assign(existing, fields, { email, deleted: false, updatedAt: now });
    else d.managers.push({ id: email, email, ...fields, createdAt: now, updatedAt: now, deleted: false });
  }

  // 幹部を登録する・直す。oldId：直すときの今のアドレス（新しく登録するときは null）
  // fields：{ staffId（名簿の人。名簿にいない人は空）, name, email（名簿にいない人だけ使う）, storeIds }
  function saveManager(oldId, fields) {
    const old = oldId ? findActive(data.managers, oldId, '幹部の登録が見つかりませんでした。') : null;
    const storeIds = [...new Set((fields.storeIds || []).filter((id) => data.stores.some((s) => s.id === id && !s.deleted)))];
    if (!storeIds.length) throw new Error('担当する店舗を1つ以上選んでください。');
    let email;
    let name;
    let staffId = null;
    if (fields.staffId) {
      const member = findActive(data.staff, fields.staffId, 'スタッフが見つかりませんでした。');
      if (!member.active) throw new Error(`${member.name}さんは「在籍中」ではありません。`);
      if (!member.email) throw new Error(`${member.name}さんのログイン用のメールアドレスが、まだ登録されていません。先にスタッフの編集で登録してください。`);
      const other = managerOfStaff(member);
      if (other && other.id !== oldId) throw new Error(`${member.name}さんは、すでに幹部として登録されています。`);
      email = member.email;
      name = member.name;
      staffId = member.id;
    } else {
      email = cleanEmail(fields.email);
      if (!email) throw new Error('メールアドレスを入れてください。');
      name = String(fields.name || '').trim();
      if (!name) throw new Error('名前を入れてください。');
      if (name.length > MAX_MANAGER_NAME) throw new Error(`名前は${MAX_MANAGER_NAME}文字以内にしてください。`);
      const clash = active(data.staff).find((s) => s.email === email);
      if (clash) {
        const store = data.stores.find((x) => x.id === clash.storeId);
        throw new Error(`このメールアドレスは、スタッフの${clash.name}さん（${store ? store.name : 'ほかの店舗'}）に登録されています。「スタッフの名簿の人」で${clash.name}さんを選んでください。`);
      }
    }
    if (email !== oldId && active(data.managers).some((m) => m.id === email)) throw new Error('このメールアドレスは、すでに幹部として登録されています。');
    commit((d) => {
      if (old) moveManager(d, old.id, { email, name, staffId, storeIds });
      else moveManager(d, null, { email, name, staffId, storeIds });
    });
    return email;
  }

  // 幹部から外す（記録は残す）
  function removeManager(id) {
    findActive(data.managers, id, '幹部の登録が見つかりませんでした。');
    commit((d) => {
      Object.assign(d.managers.find((m) => m.id === id), { deleted: true, updatedAt: U.nowIso() });
    });
  }

  // 同じメールを、同じ人でないスタッフに使っていないか（保存の前に確かめる）
  function checkEmailOwner(email, id, personId) {
    if (!email) return;
    const clash = active(data.staff).find((s) => s.id !== id && s.email === email && (!personId || s.personId !== personId));
    if (clash) {
      throw new Error(`このメールアドレスは、${clash.name}さん（${(data.stores.find((s) => s.id === clash.storeId) || {}).name || 'ほかの店舗'}）に登録されています。同じ人（「ほかの店舗の同じ人」でつないだ記録）にだけ、同じメールを使えます。`);
    }
  }

  // ほかの店舗の同じ人とつなぐ（otherId が null ならつながりを外す）。
  // 例：2つの店舗で働く人。店舗ごとに勤務条件を持ち、同じ日に2店舗に入ると自動チェックで知らせる
  function setSamePerson(id, otherId) {
    const member = findActive(data.staff, id, 'スタッフが見つかりませんでした。');
    let other = null;
    if (otherId) {
      other = findActive(data.staff, otherId, 'つなぐスタッフが見つかりませんでした。');
      if (other.id === member.id) throw new Error('同じ記録どうしはつなげません。');
      if (other.storeId === member.storeId) throw new Error('同じ人としてつなげるのは、ほかの店舗の記録だけです。');
    } else if (member.personId && member.email) {
      // つながりを外すと、同じメールが別の人のものになってしまう
      const sameEmail = active(data.staff).some((s) => s.id !== id && s.personId === member.personId && s.email === member.email);
      if (sameEmail) throw new Error('同じ人の記録に同じメールアドレスが登録されているため、つながりを外せません。先にメールアドレスを変えてください。');
    }
    commit((d) => {
      const now = U.nowIso();
      const me = d.staff.find((s) => s.id === id);
      const oldPerson = me.personId || null;
      if (other) {
        const o = d.staff.find((s) => s.id === other.id);
        const person = o.personId || me.personId || `person_${U.uuid()}`;
        for (const s of d.staff) {
          // 両方のグループを1つにまとめる
          if (s.id === me.id || s.id === o.id || (s.personId && (s.personId === o.personId || s.personId === oldPerson))) {
            if (s.personId !== person) Object.assign(s, { personId: person, updatedAt: now });
          }
        }
      } else if (oldPerson) {
        Object.assign(me, { personId: null, updatedAt: now });
        // 残りが1人だけなら、そのつながりも外す
        const rest = d.staff.filter((s) => !s.deleted && s.personId === oldPerson);
        if (rest.length === 1) Object.assign(rest[0], { personId: null, updatedAt: now });
      }
      rebuildStaffAccounts(d);
    });
  }

  // 同じ人のほかの店舗の記録（自分は含まない）
  function getSamePersonStaff(id) {
    const member = data.staff.find((s) => s.id === id);
    if (!member || !member.personId) return [];
    return active(data.staff)
      .filter((s) => s.id !== id && s.personId === member.personId)
      .map(copy);
  }

  // 曜日ごとのいつもの勤務を、その月の「未入力の日」に反映する（入力済みの日・定休日は変えない）
  // 戻り値：反映した日数
  function applyWeeklyPatterns(storeId, month) {
    const store = findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    assertEditable(storeId, `${month}-01`);
    const [y, m] = month.split('-').map(Number);
    const days = new Date(y, m, 0).getDate();
    const members = active(data.staff).filter((s) => s.storeId === storeId && s.active && s.weeklyPatterns);
    const plans = [];
    for (let day = 1; day <= days; day++) {
      const date = `${month}-${String(day).padStart(2, '0')}`;
      const weekday = new Date(y, m - 1, day).getDay();
      if (store.closedWeekdays.includes(weekday)) continue;
      for (const s of members) {
        const value = s.weeklyPatterns[String(weekday)];
        if (!value) continue;
        if (data.shifts.some((x) => x.id === shiftId(s.id, date) && !x.deleted)) continue; // 入力済みは変えない
        const pid = weeklyBusinessPattern(value) || value;
        if (value !== 'off' && !data.shiftPatterns.some((p) => p.id === pid && !p.deleted)) continue;
        plans.push({ staffId: s.id, date, value });
      }
    }
    if (!plans.length) return 0;
    commit((d) => {
      const now = U.nowIso();
      for (const { staffId, date, value } of plans) {
        const id = shiftId(staffId, date);
        const biz = weeklyBusinessPattern(value);
        const fields = { kind: value === 'off' ? 'off' : biz ? 'business' : 'work', patternId: value === 'off' ? null : biz || value, storeId, breaks: [] };
        const existing = d.shifts.find((x) => x.id === id);
        if (existing) clearCustomTime(existing);
        if (existing) Object.assign(existing, fields, { deleted: false, updatedAt: now });
        else d.shifts.push({ id, staffId, date, ...fields, createdAt: now, updatedAt: now, deleted: false });
      }
    });
    return plans.length;
  }

  function addStaff(fields) {
    const clean = normalizeStaff(fields);
    checkEmailOwner(clean.email, null, null);
    const now = U.nowIso();
    const member = { id: U.uuid(), ...clean, order: nextOrder(data.staff), createdAt: now, updatedAt: now, deleted: false };
    commit((d) => {
      d.staff.push(member);
      rebuildStaffAccounts(d);
    });
    return copy(member);
  }

  function updateStaff(id, fields) {
    const current = findActive(data.staff, id, 'スタッフが見つかりませんでした。');
    const merged = { ...current, ...fields };
    // 役割（St／As）だけを渡されたときは、職種もそれに合わせる（以前の呼び出し方との互換）
    if ('role' in fields && !('position' in fields)) merged.position = fields.role;
    const clean = normalizeStaff(merged, id);
    checkEmailOwner(clean.email, id, current.personId);
    const mgr = managerOfStaff(current);
    if (mgr) {
      if (!clean.email || !clean.active) throw new Error(`${current.name}さんは幹部として登録されています。メールアドレスを消す・「在籍中」を外すときは、先に幹部の欄で「幹部から外す」を押してください。`);
      if (clean.email !== mgr.id && active(data.managers).some((m) => m.id === clean.email)) throw new Error('このメールアドレスは、ほかの幹部に登録されています。');
    }
    commit((d) => {
      const s = d.staff.find((x) => x.id === id);
      const moved = clean.storeId !== s.storeId;
      if (moved) {
        // 店舗を移っても、これまでのシフトは元の店舗の記録として残す
        // （店舗の記録がない以前のシフトに、元の店舗を書き込む。内容は変わらないので更新日時は変えない）
        for (const shift of d.shifts) {
          if (shift.staffId === id && !shift.storeId) shift.storeId = s.storeId;
        }
      }
      // 店舗を変えたときは、新しい店舗の一番下に並べる
      const order = moved ? nextOrder(d.staff) : s.order;
      Object.assign(s, clean, { order, updatedAt: U.nowIso() });
      rebuildStaffAccounts(d);
      // 幹部としても登録されている人：メールアドレス・名前を変えたら、幹部の記録も合わせる（アドレスが変わったら新しいアドレスに移す）
      if (mgr) moveManager(d, mgr.id, { email: clean.email, name: clean.name, staffId: id });
    });
  }

  // 同じ店舗・在籍中のスタッフの中で、1つ上（-1）か1つ下（+1）と入れ替える
  function moveStaff(id, direction) {
    const current = findActive(data.staff, id, 'スタッフが見つかりませんでした。');
    const list = getStaff({ storeId: current.storeId });
    const index = list.findIndex((s) => s.id === id);
    const other = list[index + direction];
    if (index < 0 || !other) return;
    commit((d) => {
      const a = d.staff.find((s) => s.id === id);
      const b = d.staff.find((s) => s.id === other.id);
      [a.order, b.order] = [b.order, a.order];
      a.updatedAt = b.updatedAt = U.nowIso();
    });
  }

  // シフト表のスタッフ列の並び順。店舗ごとに持つ（store.rosterOrder：スタッフIDの並び）。
  // シフト表の表示だけに使う。スタッフの order（設定の並び順・自動作成で決める順）は変えない。
  // 並びに入っていない人（あとから入った人など）は、設定の並び順で右に並ぶ。
  function compareRosterStaff(storeId) {
    const store = data.stores.find((s) => s.id === storeId);
    const order = store && Array.isArray(store.rosterOrder) ? store.rosterOrder : [];
    const rank = (m) => {
      const i = order.indexOf(m.id);
      return i < 0 ? order.length : i;
    };
    return (a, b) => rank(a) - rank(b) || a.order - b.order;
  }

  // ids：シフト表に並べるスタッフIDの順。空の配列で、設定の並び順に戻す
  // （表示の順だけなので、確定済みの月でも変えられる）
  function setRosterOrder(storeId, ids) {
    findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    if (!Array.isArray(ids) || ids.length > 500 || !ids.every((id) => data.staff.some((m) => m.id === id))) {
      throw new Error('並び順が正しくありません。');
    }
    const next = [...new Set(ids)];
    const store = data.stores.find((s) => s.id === storeId);
    if (JSON.stringify(store.rosterOrder || []) === JSON.stringify(next)) return;
    commit((d) => {
      Object.assign(d.stores.find((s) => s.id === storeId), { rosterOrder: next, updatedAt: U.nowIso() });
    });
  }

  // 間違えて登録したときの削除。辞めた人は「在籍中」を外す（過去のシフトを残すため）
  function deleteStaff(id) {
    const current = findActive(data.staff, id, 'スタッフが見つかりませんでした。');
    if (managerOfStaff(current)) throw new Error(`${current.name}さんは幹部として登録されています。先に幹部の欄で「幹部から外す」を押してください。`);
    commit((d) => {
      const s = d.staff.find((x) => x.id === id);
      s.deleted = true;
      s.updatedAt = U.nowIso();
      rebuildStaffAccounts(d);
    });
  }

  // ---- シフト ----
  // 1人の1日につき1件。id を「スタッフID＋日付」から作るので、
  // 同期で2台が同じマスを編集しても重複せず、新しいほうが残る。
  // kind：'work'（通常勤務）/ 'off'（通常休）/ 'paid'（有給）/ 'business'（社用：出勤するが予約は受けない）
  // 通常勤務と社用は、勤務パターン（patternId）で時間を持つ

  const SHIFT_KINDS = ['work', 'off', 'paid', 'business'];
  const TIMED_KINDS = ['work', 'business'];

  function shiftId(staffId, date) {
    return `shift_${staffId}_${date}`;
  }

  // month（"2026-10"）や staffId で絞り込める
  // シフトがどの店舗の勤務か
  // これから入力するシフトには storeId を記録する。店舗の記録がない以前のシフトは、スタッフの所属店舗とみなす
  function shiftStoreId(shift) {
    if (shift.storeId) return shift.storeId;
    const member = data.staff.find((m) => m.id === shift.staffId);
    return member ? member.storeId : null;
  }

  // month（"2026-10"）・staffId・storeId（その店舗の勤務だけ）で絞り込める
  function getShifts({ month, staffId, storeId } = {}) {
    return active(data.shifts)
      .filter(
        (s) =>
          (!month || s.date.startsWith(`${month}-`)) && (!staffId || s.staffId === staffId) && (!storeId || shiftStoreId(s) === storeId)
      )
      .map((s) => ({ ...copy(s), storeId: shiftStoreId(s) }));
  }

  // storeId を渡すと、その店舗の勤務のときだけ返す
  function getShift(staffId, date, storeId) {
    const s = data.shifts.find((x) => x.id === shiftId(staffId, date) && !x.deleted);
    if (!s || (storeId && shiftStoreId(s) !== storeId)) return null;
    return { ...copy(s), storeId: shiftStoreId(s) };
  }

  // storeId（入力している店舗）は必ず指定する。スタッフの所属店舗か、その日のシフトがすでに記録されている店舗でなければ入力できない
  // ---- シフト確定（publications） ----
  // 店舗・月ごとに「確定済み」を記録する（id は「店舗ID_月」）。確定を取り消すと status を draft に戻す（記録は消さない）。
  // 確定済みの月は、「確定を取り消す」まで、シフト・休憩・日付指定の社用時間を変えられない。
  function publicationId(storeId, month) {
    return `${storeId}_${month}`;
  }

  function getPublication(storeId, month) {
    const p = data.publications.find((x) => x.id === publicationId(storeId, month) && !x.deleted && x.status === 'confirmed');
    return p ? copy(p) : null;
  }

  function assertEditable(storeId, date) {
    if (!storeId || !date || !getPublication(storeId, date.slice(0, 7))) return;
    const store = data.stores.find((s) => s.id === storeId);
    throw new Error(
      `${store ? store.name : 'この店舗'}の${Number(date.slice(5, 7))}月のシフトは確定済みです。変更するときは、シフト表の「確定を取り消す」を押してください。`
    );
  }

  function confirmMonth(storeId, month, by) {
    findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('月が正しくありません。');
    const id = publicationId(storeId, month);
    const now = U.nowIso();
    const fields = { status: 'confirmed', confirmedAt: now, confirmedBy: String(by || ''), deleted: false, updatedAt: now };
    commit((d) => {
      const existing = d.publications.find((p) => p.id === id);
      if (existing) Object.assign(existing, fields);
      else d.publications.push({ id, storeId, month, ...fields, createdAt: now });
    });
  }

  function unconfirmMonth(storeId, month) {
    const id = publicationId(storeId, month);
    if (!getPublication(storeId, month)) return;
    commit((d) => {
      Object.assign(d.publications.find((p) => p.id === id), { status: 'draft', updatedAt: U.nowIso() });
    });
  }

  // ---- AIシフト作成の結果を入れる ----
  // assignments：[{ staffId, date, kind, patternId }]。入力済みのマスは変えない。
  // 自動で入れた記録には autoRunId を付ける（手で直すと外れる）。「自動作成を取り消す」は autoRunId が付いたものだけを消す。
  // onGuarded（共有モード）：保存先を確かめた結果 { skipped（ほかの端末で入力済みだったので書かなかったマス）, failed }
  function applyAutoShifts(storeId, month, assignments, { onGuarded = null } = {}) {
    findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    assertEditable(storeId, `${month}-01`);
    const runId = `auto_${U.uuid()}`;
    const plans = [];
    for (const a of assignments) {
      if (!U.isValidDate(a.date) || !a.date.startsWith(`${month}-`)) continue;
      if (data.shifts.some((x) => x.id === shiftId(a.staffId, a.date) && !x.deleted)) continue; // 入力済みは変えない
      const member = findActive(data.staff, a.staffId, 'スタッフが見つかりませんでした。');
      if (member.storeId !== storeId) throw new Error(`${member.name}さんは、この店舗の所属ではありません。`);
      if (!SHIFT_KINDS.includes(a.kind)) throw new Error('シフトの種類が正しくありません。');
      if (TIMED_KINDS.includes(a.kind) && !member.patternIds.includes(a.patternId)) {
        throw new Error(`${member.name}さんに登録されていない勤務パターンです。`);
      }
      plans.push(a);
    }
    // 手入力の休み・有給（この店舗・この月の入力済みの休み）。入れる前と後で変わっていないことを確かめる
    const keptOff = () =>
      JSON.stringify(active(data.shifts).filter((x) => !x.autoRunId && (x.kind === 'off' || x.kind === 'paid') && x.date.startsWith(`${month}-`) && shiftStoreId(x) === storeId).map((x) => [x.id, x.kind]).sort());
    const keptBefore = keptOff();
    const keptCount = JSON.parse(keptBefore).length;
    if (!plans.length) return { runId: null, count: 0, keptOff: keptCount };
    if (plans.some((a) => data.shifts.some((x) => x.id === shiftId(a.staffId, a.date) && !x.deleted))) throw new Error('入力済みのマスを変えようとしたため、入れませんでした。');
    commit((d) => {
      const now = U.nowIso();
      for (const a of plans) {
        const id = shiftId(a.staffId, a.date);
        const fields = { kind: a.kind, patternId: TIMED_KINDS.includes(a.kind) ? a.patternId : null, storeId, breaks: [], autoRunId: runId };
        const existing = d.shifts.find((x) => x.id === id);
        if (existing) clearCustomTime(existing);
        if (existing) Object.assign(existing, fields, { deleted: false, updatedAt: now });
        else d.shifts.push({ id, staffId: a.staffId, date: a.date, ...fields, createdAt: now, updatedAt: now, deleted: false });
      }
    }, { guard: 'ifEmpty', onGuarded });
    if (keptOff() !== keptBefore) throw new Error('手入力の休みが変わってしまいました。画面を読み込み直してください。');
    return { runId, count: plans.length, keptOff: keptCount };
  }

  // 自動で入れて、まだ手で直していないシフトの数
  function autoShiftCount(storeId, month) {
    return active(data.shifts).filter((s) => s.autoRunId && s.date.startsWith(`${month}-`) && shiftStoreId(s) === storeId).length;
  }

  function undoAutoShifts(storeId, month, { onGuarded = null } = {}) {
    assertEditable(storeId, `${month}-01`);
    const ids = active(data.shifts)
      .filter((s) => s.autoRunId && s.date.startsWith(`${month}-`) && shiftStoreId(s) === storeId)
      .map((s) => s.id);
    if (!ids.length) return 0;
    commit((d) => {
      const now = U.nowIso();
      for (const s of d.shifts) {
        if (ids.includes(s.id)) Object.assign(s, { deleted: true, updatedAt: now });
      }
    }, { guard: 'ifAuto', onGuarded });
    return ids.length;
  }

  function setShift(staffId, date, { kind, patternId, storeId }) {
    const member = findActive(data.staff, staffId, 'スタッフが見つかりませんでした。');
    if (!U.isValidDate(date)) throw new Error('日付が正しくありません。');
    const store = findActive(data.stores, storeId, '店舗を選んでください。');
    assertEditable(store.id, date);
    const existingShift = data.shifts.find((x) => x.id === shiftId(staffId, date) && !x.deleted);
    if (member.storeId !== store.id && !(existingShift && shiftStoreId(existingShift) === store.id)) {
      const home = data.stores.find((s) => s.id === member.storeId);
      throw new Error(`${member.name}さんは${home ? home.name : '別の店舗'}の所属です。${store.name}のシフトには入力できません。`);
    }
    if (existingShift && shiftStoreId(existingShift) !== store.id) {
      const other = data.stores.find((s) => s.id === shiftStoreId(existingShift));
      throw new Error(`この日は${other ? other.name : '別の店舗'}のシフトが入っています。`);
    }
    if (!SHIFT_KINDS.includes(kind)) throw new Error('通常勤務・通常休・有給・社用のどれかを選んでください。');
    if (TIMED_KINDS.includes(kind)) {
      findActive(data.shiftPatterns, patternId, '勤務パターンが見つかりませんでした。');
      if (!member.patternIds.includes(patternId)) {
        throw new Error(`この勤務パターンは${member.name}さんに登録されていません。設定画面で追加してください。`);
      }
    }

    const id = shiftId(staffId, date);
    const now = U.nowIso();
    const fields = { kind, patternId: TIMED_KINDS.includes(kind) ? patternId : null, storeId: store.id };
    commit((d) => {
      const existing = d.shifts.find((s) => s.id === id);
      // 休憩は通常勤務の日だけ。勤務時間を変えたときは、新しい勤務時間に収まる休憩だけ残す
      fields.breaks = [];
      if (existing && !existing.deleted && kind === 'work' && Array.isArray(existing.breaks)) {
        const p = data.shiftPatterns.find((x) => x.id === patternId);
        fields.breaks = existing.breaks.filter((b) => b.start >= p.start && b.end <= p.end);
      }
      // 手で直したシフトは、自動作成の印（autoRunId）を外す（「自動作成を取り消す」で消えないように）
      if (existing) delete existing.autoRunId;
      // 手で直したマスは、当日の欠勤・休暇の情報も外す（古い情報が残らないように）
      if (existing) delete existing.absence;
      // 勤務パターンを選び直したら、その日だけの勤務時間は消す（パターンの時間に戻す）
      if (existing) clearCustomTime(existing);
      // 12/5〜 マスを選び直したら、イベントも外す（選び直した内容が新しい予定）
      if (existing) {
        delete existing.event;
        delete existing.eventTbd;
      }
      if (existing) Object.assign(existing, fields, { deleted: false, updatedAt: now });
      else d.shifts.push({ id, staffId, date, ...fields, createdAt: now, updatedAt: now, deleted: false });
    });
    return getShift(staffId, date);
  }

  // ---- 当日の欠勤・休暇（急な休み） ----
  // 通常の希望休とは別に、店長が登録する（事前の申請は求めない）。種類はアプリが決めず、店長が本人の申出・就業規則に沿って選ぶ。
  // マスの種類は、年次有給休暇なら「有給」、それ以外は「通常休」（古い版のアプリでも休み・有給として表示される）。
  // absence：{ type, status（handling：対応中 / settled：確定）, reason（任意）, planned（もともとのマス）, reportedAt, settledAt }
  // 確定済みの月でも、欠勤・休暇の登録・変更・確定・取り消しだけはできる（ほかのマスの変更は、今までどおり確定を取り消してから）。
  const ABSENCE_TYPES = { emergency: '緊急欠勤（種類は未確定）', annual: '年次有給休暇', childCare: '子の看護等休暇', other: 'その他' };
  const ABSENCE_STATUS = { handling: '対応中', settled: '確定' };
  const MAX_ABSENCE_REASON = 50;

  function absenceTarget(staffId, date, storeId) {
    const member = findActive(data.staff, staffId, 'スタッフが見つかりませんでした。');
    if (!U.isValidDate(date)) throw new Error('日付が正しくありません。');
    const store = findActive(data.stores, storeId, '店舗を選んでください。');
    const existing = data.shifts.find((x) => x.id === shiftId(staffId, date) && !x.deleted) || null;
    if (existing && shiftStoreId(existing) !== store.id) {
      const other = data.stores.find((x) => x.id === shiftStoreId(existing));
      throw new Error(`この日は${other ? other.name : '別の店舗'}のシフトが入っています。`);
    }
    if (!existing && member.storeId !== store.id) {
      const home = data.stores.find((x) => x.id === member.storeId);
      throw new Error(`${member.name}さんは${home ? home.name : '別の店舗'}の所属です。${store.name}のシフトには入力できません。`);
    }
    return { member, store, existing };
  }

  function cleanAbsenceFields({ type, reason }) {
    if (!ABSENCE_TYPES[type]) throw new Error('休みの種類を選んでください（本人の申出・就業規則に沿って選びます）。');
    return { type, reason: cleanText(reason, { label: '理由', max: MAX_ABSENCE_REASON, required: false }) };
  }

  // 登録する：その日のマスを休み（年次有給休暇なら有給）にして、もともとのマスを覚えておく。状態は「対応中」
  function registerAbsence(staffId, date, storeId, fields) {
    const { store, existing } = absenceTarget(staffId, date, storeId);
    if (existing && existing.absence) throw new Error('この日は、すでに欠勤・休暇が登録されています。');
    const { type, reason } = cleanAbsenceFields(fields);
    const planned = existing ? { kind: existing.kind, patternId: existing.patternId || null, breaks: Array.isArray(existing.breaks) ? copy(existing.breaks) : [], ...(hasCustomTime(existing) ? { start: existing.start, end: existing.end } : {}) } : null;
    const id = shiftId(staffId, date);
    const now = U.nowIso();
    commit((d) => {
      const s = d.shifts.find((x) => x.id === id);
      const next = {
        kind: type === 'annual' ? 'paid' : 'off',
        patternId: null,
        storeId: store.id,
        breaks: [],
        absence: { type, status: 'handling', reason, planned, reportedAt: now, settledAt: null },
      };
      if (s) {
        delete s.autoRunId;
        clearCustomTime(s);
        Object.assign(s, next, { deleted: false, updatedAt: now });
      } else d.shifts.push({ id, staffId, date, ...next, createdAt: now, updatedAt: now, deleted: false });
    });
    return getShift(staffId, date);
  }

  function absenceShift(staffId, date, storeId) {
    const { existing } = absenceTarget(staffId, date, storeId);
    if (!existing || !existing.absence) throw new Error('この日に、欠勤・休暇は登録されていません。');
    return existing;
  }

  // 種類・理由を変える（状態はそのまま）
  function updateAbsence(staffId, date, storeId, fields) {
    absenceShift(staffId, date, storeId);
    const { type, reason } = cleanAbsenceFields(fields);
    const id = shiftId(staffId, date);
    commit((d) => {
      const s = d.shifts.find((x) => x.id === id);
      Object.assign(s.absence, { type, reason });
      s.kind = type === 'annual' ? 'paid' : 'off';
      s.updatedAt = U.nowIso();
    });
    return getShift(staffId, date);
  }

  // 確定する（店長が勤務状況を確定したとき）
  function settleAbsence(staffId, date, storeId) {
    const s0 = absenceShift(staffId, date, storeId);
    if (s0.absence.status === 'settled') throw new Error('この欠勤・休暇は、すでに確定しています。');
    const id = shiftId(staffId, date);
    commit((d) => {
      const s = d.shifts.find((x) => x.id === id);
      const now = U.nowIso();
      Object.assign(s.absence, { status: 'settled', settledAt: now });
      s.updatedAt = now;
    });
    return getShift(staffId, date);
  }

  // 取り消す：もともとのマスに戻す（もともと空欄なら空欄に）
  function cancelAbsence(staffId, date, storeId) {
    const s0 = absenceShift(staffId, date, storeId);
    const planned = s0.absence.planned;
    const id = shiftId(staffId, date);
    commit((d) => {
      const s = d.shifts.find((x) => x.id === id);
      const now = U.nowIso();
      delete s.absence;
      clearCustomTime(s);
      if (planned) Object.assign(s, { kind: planned.kind, patternId: planned.patternId || null, breaks: planned.breaks || [], ...(hasCustomTime(planned) ? { start: planned.start, end: planned.end } : {}), updatedAt: now });
      else Object.assign(s, { deleted: true, updatedAt: now });
    });
    return getShift(staffId, date);
  }

  // その店舗・その月の欠勤・休暇（日付順）
  function getAbsences({ storeId, month } = {}) {
    return getShifts({ storeId, month })
      .filter((x) => x.absence)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  // 30分刻みの時間帯のチェック。within（{start, end}）を渡すと、その範囲内かも確かめる
  function checkRange(range, label, within) {
    if (!range || !U.isValidTime(range.start) || !U.isValidTime(range.end)) throw new Error(`${label}の時刻が正しくありません。`);
    if (range.start >= range.end) throw new Error(`${label}の終了時刻は、開始時刻より後にしてください。`);
    if (within && (range.start < within.start || range.end > within.end)) {
      throw new Error(`${label}は勤務時間（${U.formatTime(within.start)}〜${U.formatTime(within.end)}）の中で設定してください。`);
    }
    return { start: range.start, end: range.end };
  }

  function overlaps(a, b) {
    return a.start < b.end && b.start < a.end;
  }

  // その日の通常勤務のシフトと勤務時間（なければエラー）
  function workShiftOf(staffId, date, label) {
    const shift = getShift(staffId, date);
    if (!shift || shift.kind !== 'work') throw new Error(`${label}は、通常勤務の日だけ設定できます。`);
    const pattern = shiftPattern(shift);
    return { shift, range: { start: pattern.start, end: pattern.end } };
  }

  // ---- その日だけの勤務時間（日別のタイムラインで長押しして動かす・11/5〜） ----
  // シフトに start・end（"10:00" の形）があれば、その日はその時間で働く（通常勤務だけ）。勤務パターンそのものは変えない
  function hasCustomTime(shift) {
    return Boolean(shift) && typeof shift.start === 'string' && typeof shift.end === 'string';
  }

  function clearCustomTime(shift) {
    delete shift.start;
    delete shift.end;
  }

  // シフトの勤務時間：勤務パターンと同じ形で返す（その日だけの時間なら start・end を置きかえて custom: true）。パターンがなければ null
  function shiftPattern(shift) {
    if (!shift || !shift.patternId) return null;
    const p = getPattern(shift.patternId);
    if (!p) return null;
    return shift.kind === 'work' && hasCustomTime(shift) ? { ...p, start: shift.start, end: shift.end, custom: true } : p;
  }

  // ---- イベント（その日だけ・12/5〜）：成人式など。マスを押した画面で、内容と出勤・退勤の時刻（スクロールで選ぶ）を入れる ----
  // shift.event：内容（20文字まで）／shift.eventTbd：時間はまだ決まっていない（true のときは勤務パターンの時間で仮に数える）
  // 保存すると、そのマスは通常勤務になる（その日だけの勤務時間）。もとが勤務ならその勤務パターン、そうでなければ
  // その人に登録された、その店舗で使える最初の勤務パターンを、休憩などの元にする
  const MAX_EVENT = 20;
  const EVENT_FROM = '03:00';
  const EVENT_TO = '24:00';
  function setShiftEvent(staffId, date, storeId, { title, start, end, tbd } = {}) {
    const member = findActive(data.staff, staffId, 'スタッフが見つかりませんでした。');
    if (!U.isValidDate(date)) throw new Error('日付が正しくありません。');
    const store = findActive(data.stores, storeId, '店舗を選んでください。');
    assertEditable(store.id, date);
    const name = cleanText(title, { label: 'イベントの内容', max: MAX_EVENT, required: true });
    const existing = data.shifts.find((x) => x.id === shiftId(staffId, date) && !x.deleted) || null;
    if (existing && shiftStoreId(existing) !== store.id) {
      const other = data.stores.find((x) => x.id === shiftStoreId(existing));
      throw new Error(`この日は${other ? other.name : '別の店舗'}のシフトが入っています。`);
    }
    if (member.storeId !== store.id && !existing) throw new Error(`${member.name}さんはこの店舗の所属ではありません。`);
    if (existing && existing.absence) throw new Error('この日は当日の欠勤・休暇が登録されています。先に取り消してください。');
    const usable = (id) => {
      const p = data.shiftPatterns.find((x) => x.id === id && !x.deleted);
      return p && patternAvailableIn(p, store.id) ? p : null;
    };
    const pattern = (existing && existing.kind === 'work' && usable(existing.patternId)) || member.patternIds.map(usable).find(Boolean);
    if (!pattern) throw new Error(`${member.name}さんに、この店舗で使える勤務パターンが登録されていません。設定画面で追加してください。`);
    let range = null;
    if (!tbd) {
      if (!U.isValidTime(start, 15) || !U.isValidTime(end, 15)) throw new Error('出勤・退勤の時刻を選んでください。');
      if (start < EVENT_FROM || end > EVENT_TO) throw new Error('時刻は朝3:00〜夜24:00の間で選んでください。');
      if (U.toMinutes(end) - U.toMinutes(start) < 30) throw new Error('退勤は出勤の30分以上あとにしてください。');
      range = { start, end };
      const inside = (r) => r.start >= start && r.end <= end;
      const outBreak = existing && existing.kind === 'work' ? (existing.breaks || []).find((b) => !inside(b)) : null;
      if (outBreak) throw new Error(`休憩（${U.formatTime(outBreak.start)}〜${U.formatTime(outBreak.end)}）が、この時間からはみ出します。先に休憩を直してください。`);
      const outPlan = getBusinessTimes({ staffId }).find((b) => b.type === 'date' && b.date === date && !inside(b));
      if (outPlan) throw new Error(`社用の予定（${U.formatTime(outPlan.start)}〜${U.formatTime(outPlan.end)}）が、この時間からはみ出します。先に社用の予定を直してください。`);
    }
    const id = shiftId(staffId, date);
    const now = U.nowIso();
    commit((d) => {
      let x = d.shifts.find((y) => y.id === id);
      const keepBreaks = x && !x.deleted && x.kind === 'work' && x.patternId === pattern.id && Array.isArray(x.breaks) ? x.breaks : [];
      if (!x) {
        x = { id, staffId, date, createdAt: now, deleted: false };
        d.shifts.push(x);
      }
      delete x.autoRunId;
      delete x.absence;
      clearCustomTime(x);
      Object.assign(x, { kind: 'work', patternId: pattern.id, storeId: store.id, breaks: keepBreaks, event: name, deleted: false, updatedAt: now });
      if (range && !(range.start === pattern.start && range.end === pattern.end)) Object.assign(x, { start: range.start, end: range.end });
      if (tbd) x.eventTbd = true;
      else delete x.eventTbd;
    });
    return getShift(staffId, date);
  }
  // イベントを外す（勤務・時間はそのまま。未定の印も外す）
  function clearShiftEvent(staffId, date) {
    const shift = data.shifts.find((x) => x.id === shiftId(staffId, date) && !x.deleted);
    if (!shift || !shift.event) return null;
    assertEditable(shiftStoreId(shift), date);
    commit((d) => {
      const x = d.shifts.find((y) => y.id === shift.id);
      delete x.event;
      delete x.eventTbd;
      x.updatedAt = U.nowIso();
    });
    return getShift(staffId, date);
  }
  // その店舗・月で、イベントの時間がまだ未定のマス（確定の前に知らせる）
  function tbdEventShifts(storeId, month) {
    return active(data.shifts).filter((x) => x.kind === 'work' && x.event && x.eventTbd && x.date.slice(0, 7) === month && shiftStoreId(x) === storeId).map(copy);
  }

  // その日だけの勤務時間を保存する（range：{ start, end }。パターンと同じ時間なら、その日だけの時間を消す）
  // 15分単位・0:00〜24:00・30分以上。確定済みの月は変えられない。休憩・社用予定（日付指定）がはみ出すときは保存しない
  function setShiftTime(staffId, date, range) {
    const shift = getShift(staffId, date);
    if (!shift || shift.kind !== 'work') throw new Error('勤務時間は、通常勤務の日だけ変えられます。');
    const pattern = getPattern(shift.patternId);
    if (!pattern) throw new Error('勤務パターンが見つかりませんでした。');
    assertEditable(shiftStoreId(shift), date);
    if (!range || !U.isValidTime(range.start, 15) || !U.isValidTime(range.end, 15)) throw new Error('勤務時間の時刻が正しくありません。');
    if (U.toMinutes(range.end) - U.toMinutes(range.start) < 30) throw new Error('勤務時間は30分以上にしてください。');
    const inside = (r) => r.start >= range.start && r.end <= range.end;
    const outBreak = (shift.breaks || []).find((b) => !inside(b));
    if (outBreak) throw new Error(`休憩（${U.formatTime(outBreak.start)}〜${U.formatTime(outBreak.end)}）が、新しい勤務時間からはみ出します。先に休憩を直してください。`);
    const outPlan = getBusinessTimes({ staffId }).find((b) => b.type === 'date' && b.date === date && !inside(b));
    if (outPlan) throw new Error(`社用の予定（${U.formatTime(outPlan.start)}〜${U.formatTime(outPlan.end)}）が、新しい勤務時間からはみ出します。先に社用の予定を直してください。`);
    const same = range.start === pattern.start && range.end === pattern.end;
    const id = shiftId(staffId, date);
    commit((d) => {
      const s = d.shifts.find((x) => x.id === id);
      // 手で直したシフトは、自動作成の印を外す（「自動作成を取り消す」で消えないように）
      delete s.autoRunId;
      if (same) clearCustomTime(s);
      else Object.assign(s, { start: range.start, end: range.end });
      delete s.eventTbd; // 12/5〜 時間を決めたら、イベントの「未定」は外す
      s.updatedAt = U.nowIso();
    });
    return getShift(staffId, date);
  }

  // その日の休憩をまとめて保存する（breaks：[{ start, end }]。空の配列で休憩なし）
  function setShiftBreaks(staffId, date, breaks) {
    const { range } = workShiftOf(staffId, date, '休憩');
    assertEditable(shiftStoreId(data.shifts.find((s) => s.id === shiftId(staffId, date))), date);
    const clean = breaks.map((b) => checkRange(b, '休憩', range)).sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 1; i < clean.length; i++) {
      if (overlaps(clean[i - 1], clean[i])) throw new Error('休憩の時間が重なっています。');
    }
    const id = shiftId(staffId, date);
    commit((d) => {
      Object.assign(d.shifts.find((s) => s.id === id), { breaks: clean, updatedAt: U.nowIso() });
    });
  }

  // ---- 社用時間 ----
  // type：'date'（日付指定：date）/ 'weekly'（毎週：weekday。validFrom〜validTo の期間だけ。空なら期限なし）
  // 毎週分は「この日だけ取り消し」（businessTimeSkips）ができる

  const MAX_BUSINESS_NOTE = 20;
  // 日付を指定した社用予定：社用内容（選択式）・詳細・備考。内容が空の記録（以前の分・毎週の社用）は、メモだけを表示する
  const BUSINESS_CATEGORIES = {
    training: '外部講習',
    move: '店舗間の移動',
    meeting: '会議・ミーティング',
    media: '撮影・SNS業務',
    shopping: '買い出し',
    other: 'その他',
  };
  const MAX_BUSINESS_DETAIL = 30;
  const MAX_BUSINESS_PLAN_NOTE = 50;

  function getBusinessTimes({ staffId, type } = {}) {
    return active(data.businessTimes)
      .filter((b) => (!staffId || b.staffId === staffId) && (!type || b.type === type))
      .sort(byOrder((a, b) => (a.weekday ?? 0) - (b.weekday ?? 0) || (a.date || '').localeCompare(b.date || '') || a.start.localeCompare(b.start)))
      .map(copy);
  }

  // 設定の一覧（その店舗の在籍・休職中スタッフの、同じ種類の社用）の中で、1つ上（-1）か1つ下（+1）へ動かす
  function moveBusinessTime(id, direction) {
    const bt = findActive(data.businessTimes, id, '社用時間が見つかりませんでした。');
    const storeOf = (b) => {
      const m = data.staff.find((s) => s.id === b.staffId && !s.deleted);
      return m ? m.storeId : null;
    };
    const storeId = storeOf(bt);
    const ids = getBusinessTimes({ type: bt.type })
      .filter((b) => storeId && storeOf(b) === storeId)
      .map((b) => b.id);
    reorderList('businessTimes', ids, id, direction);
  }

  function normalizeBusinessTime(fields, exceptId) {
    const member = findActive(data.staff, fields.staffId, 'スタッフを選んでください。');
    const isDate = fields.type === 'date';
    const note = cleanText(fields.note, isDate ? { label: '備考', max: MAX_BUSINESS_PLAN_NOTE, required: false } : { label: 'メモ', max: MAX_BUSINESS_NOTE, required: false });
    const clean = { staffId: member.id, type: fields.type, note };
    const category = fields.category || '';
    if (category && !BUSINESS_CATEGORIES[category]) throw new Error('社用内容を選んでください。');
    if (category) clean.category = category;
    const detail = cleanText(fields.detail, { label: '詳細', max: MAX_BUSINESS_DETAIL, required: false });
    if (detail) clean.detail = detail;

    if (isDate) {
      if (!U.isValidDate(fields.date)) throw new Error('日付が正しくありません。');
      const { range } = workShiftOf(member.id, fields.date, '日付を指定した社用時間');
      assertEditable(member.storeId, fields.date);
      Object.assign(clean, { date: fields.date, ...checkRange(fields, '社用時間', range) });
      const sameDay = active(data.businessTimes).filter(
        (b) => b.id !== exceptId && b.type === 'date' && b.staffId === member.id && b.date === fields.date
      );
      if (sameDay.some((b) => overlaps(b, clean))) throw new Error('この日の社用時間と重なっています。');
    } else if (fields.type === 'weekly') {
      const weekday = Number(fields.weekday);
      if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new Error('曜日を選んでください。');
      const validFrom = fields.validFrom || '';
      const validTo = fields.validTo || '';
      if ((validFrom && !U.isValidDate(validFrom)) || (validTo && !U.isValidDate(validTo))) throw new Error('有効期間の日付が正しくありません。');
      if (validFrom && validTo && validFrom > validTo) throw new Error('有効期間の終了日は、開始日以降にしてください。');
      Object.assign(clean, { weekday, validFrom, validTo, ...checkRange(fields, '社用時間') });
    } else {
      throw new Error('社用時間の種類が正しくありません。');
    }
    return clean;
  }

  function addBusinessTime(fields) {
    const clean = normalizeBusinessTime(fields);
    const now = U.nowIso();
    const record = { id: U.uuid(), ...clean, createdAt: now, updatedAt: now, deleted: false };
    commit((d) => d.businessTimes.push(record));
    return copy(record);
  }

  function updateBusinessTime(id, fields) {
    const current = findActive(data.businessTimes, id, '社用時間が見つかりませんでした。');
    const clean = normalizeBusinessTime({ ...current, ...fields, type: current.type }, id);
    commit((d) => {
      const b = d.businessTimes.find((x) => x.id === id);
      // 詳細・内容を空にしたときは、項目ごと消す
      for (const key of ['category', 'detail']) if (!(key in clean)) delete b[key];
      Object.assign(b, clean, { updatedAt: U.nowIso() });
    });
  }

  function deleteBusinessTime(id) {
    const current = findActive(data.businessTimes, id, '社用時間が見つかりませんでした。');
    if (current.type === 'date') {
      const member = data.staff.find((m) => m.id === current.staffId);
      assertEditable(member ? member.storeId : null, current.date);
    }
    commit((d) => {
      const b = d.businessTimes.find((x) => x.id === id);
      b.deleted = true;
      b.updatedAt = U.nowIso();
    });
  }

  // 毎週の社用時間を「この日だけ取り消し」にする（skip = false で取り消しを戻す）
  function skipId(businessTimeId, date) {
    return `skip_${businessTimeId}_${date}`;
  }

  function isBusinessTimeSkipped(businessTimeId, date) {
    return data.businessTimeSkips.some((s) => s.id === skipId(businessTimeId, date) && !s.deleted);
  }

  function setBusinessTimeSkip(businessTimeId, date, skip) {
    const bt = findActive(data.businessTimes, businessTimeId, '社用時間が見つかりませんでした。');
    if (bt.type !== 'weekly') throw new Error('取り消しできるのは、毎週の社用時間だけです。');
    if (!U.isValidDate(date)) throw new Error('日付が正しくありません。');
    const id = skipId(businessTimeId, date);
    const now = U.nowIso();
    commit((d) => {
      const existing = d.businessTimeSkips.find((s) => s.id === id);
      if (existing) Object.assign(existing, { deleted: !skip, updatedAt: now });
      else if (skip) d.businessTimeSkips.push({ id, businessTimeId, date, createdAt: now, updatedAt: now, deleted: false });
    });
  }

  // 未入力に戻す
  function clearShift(staffId, date) {
    const id = shiftId(staffId, date);
    if (!data.shifts.some((s) => s.id === id && !s.deleted)) return;
    assertEditable(shiftStoreId(data.shifts.find((s) => s.id === id)), date);
    commit((d) => {
      const s = d.shifts.find((x) => x.id === id);
      s.deleted = true;
      delete s.absence;
      s.updatedAt = U.nowIso();
    });
  }

  // ---- 必要人数 ----
  // 店舗 × 日の区分（weekday：平日 / holiday：土日祝）ごとに、時間帯とスタイリスト・アシスタントの最低人数・上限
  // 上限（stMax / asMax）は null なら「上限なし」

  const DAY_TYPES = ['weekday', 'holiday'];
  const MAX_PEOPLE = 50;

  function cleanCount(value, label, { optional } = {}) {
    if (optional && (value === '' || value === null || value === undefined)) return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0 || n > MAX_PEOPLE) throw new Error(`${label}は0〜${MAX_PEOPLE}の整数で入力してください。`);
    return n;
  }

  // 1つの時間帯の必要人数をチェックして整える
  function normalizeBand(band) {
    const clean = checkRange(band, '必要人数の時間帯');
    clean.stMin = cleanCount(band.stMin, 'スタイリストの最低人数');
    clean.stMax = cleanCount(band.stMax, 'スタイリストの上限', { optional: true });
    clean.asMin = cleanCount(band.asMin, 'アシスタントの最低人数');
    clean.asMax = cleanCount(band.asMax, 'アシスタントの上限', { optional: true });
    if (clean.stMax !== null && clean.stMax < clean.stMin) throw new Error('スタイリストの上限は、最低人数以上にしてください。');
    if (clean.asMax !== null && clean.asMax < clean.asMin) throw new Error('アシスタントの上限は、最低人数以上にしてください。');
    return clean;
  }

  function checkBandsOverlap(bands) {
    const sorted = [...bands].sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 1; i < sorted.length; i++) {
      if (overlaps(sorted[i - 1], sorted[i])) throw new Error('時間帯が、ほかの時間帯と重なっています。');
    }
    return sorted;
  }

  function getStaffingRules({ storeId, dayType } = {}) {
    return active(data.staffingRules)
      .filter((r) => (!storeId || r.storeId === storeId) && (!dayType || r.dayType === dayType))
      .sort(byOrder((a, b) => a.start.localeCompare(b.start)))
      .map(copy);
  }

  // 同じ店舗・同じ日の区分（平日／土日祝）の中で、1つ上（-1）か1つ下（+1）へ動かす（表示の順番だけ。チェックの結果は変わらない）
  function moveStaffingRule(id, direction) {
    const rule = findActive(data.staffingRules, id, '必要人数の時間帯が見つかりませんでした。');
    const ids = getStaffingRules({ storeId: rule.storeId, dayType: rule.dayType }).map((r) => r.id);
    reorderList('staffingRules', ids, id, direction);
  }

  function normalizeStaffingRule(fields, exceptId) {
    findActive(data.stores, fields.storeId, '店舗が見つかりませんでした。');
    if (!DAY_TYPES.includes(fields.dayType)) throw new Error('平日か土日祝かを選んでください。');
    const band = normalizeBand(fields);
    const others = getStaffingRules({ storeId: fields.storeId, dayType: fields.dayType }).filter((r) => r.id !== exceptId);
    checkBandsOverlap([...others, band]);
    return { storeId: fields.storeId, dayType: fields.dayType, ...band };
  }

  function addStaffingRule(fields) {
    const clean = normalizeStaffingRule(fields);
    const now = U.nowIso();
    const rule = { id: U.uuid(), ...clean, createdAt: now, updatedAt: now, deleted: false };
    commit((d) => d.staffingRules.push(rule));
    return copy(rule);
  }

  function updateStaffingRule(id, fields) {
    const current = findActive(data.staffingRules, id, '必要人数の設定が見つかりませんでした。');
    const clean = normalizeStaffingRule({ ...current, ...fields, storeId: current.storeId, dayType: current.dayType }, id);
    commit((d) => {
      Object.assign(d.staffingRules.find((r) => r.id === id), clean, { updatedAt: U.nowIso() });
    });
  }

  function deleteStaffingRule(id) {
    findActive(data.staffingRules, id, '必要人数の設定が見つかりませんでした。');
    commit((d) => {
      const r = d.staffingRules.find((x) => x.id === id);
      r.deleted = true;
      r.updatedAt = U.nowIso();
    });
  }

  // ---- 日付ごとの上書き（その日だけの必要人数） ----
  // mode：'type'（平日／土日祝の区分だけ変える：dayType）/ 'custom'（その日だけの時間帯：bands）

  function overrideId(storeId, date) {
    return `override_${storeId}_${date}`;
  }

  function getDayOverride(storeId, date) {
    const o = data.dayOverrides.find((x) => x.id === overrideId(storeId, date) && !x.deleted);
    return o ? copy(o) : null;
  }

  function setDayOverride(storeId, date, { mode, dayType, bands }) {
    findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    if (!U.isValidDate(date)) throw new Error('日付が正しくありません。');
    const fields = { mode, dayType: null, bands: [] };
    if (mode === 'type') {
      if (!DAY_TYPES.includes(dayType)) throw new Error('平日か土日祝かを選んでください。');
      fields.dayType = dayType;
    } else if (mode === 'custom') {
      fields.bands = checkBandsOverlap((bands || []).map(normalizeBand));
    } else {
      throw new Error('上書きの種類が正しくありません。');
    }
    const id = overrideId(storeId, date);
    const now = U.nowIso();
    commit((d) => {
      const existing = d.dayOverrides.find((o) => o.id === id);
      if (existing) Object.assign(existing, fields, { deleted: false, updatedAt: now });
      else d.dayOverrides.push({ id, storeId, date, ...fields, createdAt: now, updatedAt: now, deleted: false });
    });
  }

  function clearDayOverride(storeId, date) {
    const id = overrideId(storeId, date);
    if (!data.dayOverrides.some((o) => o.id === id && !o.deleted)) return;
    commit((d) => {
      const o = d.dayOverrides.find((x) => x.id === id);
      o.deleted = true;
      o.updatedAt = U.nowIso();
    });
  }

  // ---- 祝日の手直し ----
  // action：'add'（祝日として扱う：name）/ 'remove'（自動で判定された祝日を、祝日として扱わない）

  function holidayEditId(date) {
    return `holiday_${date}`;
  }

  function getHolidayEdit(date) {
    const h = data.holidays.find((x) => x.id === holidayEditId(date) && !x.deleted);
    return h ? copy(h) : null;
  }

  function getHolidayEdits() {
    return active(data.holidays)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(copy);
  }

  function setHolidayEdit(date, action, name) {
    if (!U.isValidDate(date)) throw new Error('日付が正しくありません。');
    if (action !== 'add' && action !== 'remove') throw new Error('祝日の設定が正しくありません。');
    const clean = action === 'add' ? cleanText(name, { label: '名前', max: 12, required: true }) : '';
    const id = holidayEditId(date);
    const now = U.nowIso();
    commit((d) => {
      const existing = d.holidays.find((h) => h.id === id);
      const fields = { action, name: clean, deleted: false, updatedAt: now };
      if (existing) Object.assign(existing, fields);
      else d.holidays.push({ id, date, ...fields, createdAt: now });
    });
  }

  function clearHolidayEdit(date) {
    const id = holidayEditId(date);
    if (!data.holidays.some((h) => h.id === id && !h.deleted)) return;
    commit((d) => {
      const h = d.holidays.find((x) => x.id === id);
      h.deleted = true;
      h.updatedAt = U.nowIso();
    });
  }

  // ---- 設定 ----

  // チェックの基準
  // 店舗ごとに持てる（store.checks）。店舗専用の基準がない店舗（以前からの 店舗A・店舗Bなど）は、共通の基準（settings.checks）を使う
  function getChecks(storeId) {
    const store = storeId ? data.stores.find((s) => s.id === storeId) : null;
    return { ...K.defaults.checks, ...data.settings.checks, ...((store && store.checks) || {}) };
  }

  // 毎日そろえる出勤時刻："HH:MM"（15分単位）の配列。6個まで・重ならない・早い順
  function startTimesIn(value, label) {
    const list = Array.isArray(value) ? value : [];
    if (list.length > 6) throw new Error(`${label}は6個までにしてください。`);
    if (list.some((t) => !U.isValidTime(t, 15) || t === '24:00')) throw new Error(`${label}が正しくありません。`);
    return [...new Set(list)].sort();
  }

  // チェックの基準を保存する（storeId を渡すと、その店舗専用の基準として保存する）
  function updateChecks(storeIdOrFields, maybeFields) {
    const storeId = typeof storeIdOrFields === 'string' ? storeIdOrFields : null;
    const fields = storeId ? maybeFields : storeIdOrFields;
    if (storeId) findActive(data.stores, storeId, '店舗が見つかりませんでした。');
    const intIn = (value, label, min, max) => {
      const n = Number(value);
      if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label}は${min}〜${max}の整数で入力してください。`);
      return n;
    };
    const numIn = (value, label, min, max) => {
      const n = Number(value);
      if (!Number.isFinite(n) || n < min || n > max || Math.round(n * 2) !== n * 2) {
        throw new Error(`${label}は${min}〜${max}の範囲で、0.5刻みで入力してください。`);
      }
      return n;
    };
    const clean = {
      maxConsecutiveDays: intIn(fields.maxConsecutiveDays, '連勤の上限', 1, 31),
      monthlyOffDays: intIn(fields.monthlyOffDays, '月の休日数の目安', 0, 31),
      shortageMinSlots: intIn(fields.shortageMinSlots, '不足とする枠の数', 1, 48),
      hoursCheckEnabled: Boolean(fields.hoursCheckEnabled),
      dailyHoursLimit: numIn(fields.dailyHoursLimit, '1日の実働時間の目安', 1, 24),
      weeklyHoursLimit: numIn(fields.weeklyHoursLimit, '1週の実働時間の目安', 1, 168),
      countPaidLeaveAsOff: Boolean(fields.countPaidLeaveAsOff),
      closedDayAsOff: Boolean(fields.closedDayAsOff),
      // 平日の週のシフト休・月の連休（渡されなければ今の値のまま）
      weekdayShiftOff: intIn(fields.weekdayShiftOff ?? getChecks(storeId).weekdayShiftOff, '平日の週のシフト休', 0, 5),
      monthlyRenkyu: intIn(fields.monthlyRenkyu ?? getChecks(storeId).monthlyRenkyu, '月の連休の回数', 0, 10),
      // 同じ日の休みは、なるべく1人まで（渡されなければ今の値のまま）
      offSpread: fields.offSpread === undefined ? getChecks(storeId).offSpread !== false : Boolean(fields.offSpread),
      // 毎日そろえる出勤時刻（平日・土日祝。渡されなければ今の値のまま）
      startTimesWeekday: startTimesIn(fields.startTimesWeekday ?? getChecks(storeId).startTimesWeekday, '平日の出勤時刻'),
      startTimesHoliday: startTimesIn(fields.startTimesHoliday ?? getChecks(storeId).startTimesHoliday, '土日祝の出勤時刻'),
    };
    commit((d) => {
      if (storeId) {
        const s = d.stores.find((x) => x.id === storeId);
        s.checks = clean;
        s.updatedAt = U.nowIso();
      } else {
        Object.assign(d.settings.checks, clean);
        d.settings.updatedAt = U.nowIso();
      }
    });
  }

  // すべてのデータのコピーを返す（バックアップ・同期用）
  function exportData() {
    return copy(data);
  }

  // ---- バックアップと復元 ----
  // ファイルの中身のチェックと合体は backup.js（K.backup）が行い、保存はここで行う

  const RESTORE_BACKUP_KEY = 'shift-app-data-before-restore'; // 復元の直前の状態

  // バックアップの状態：{ lastBackupAt, changedSinceBackup }
  function getBackupStatus() {
    const b = data.settings.backup || {};
    const hasData = data.staff.some((s) => !s.deleted) || data.shifts.some((s) => !s.deleted);
    return {
      lastBackupAt: b.lastBackupAt || null,
      // 一度もバックアップしていないのにデータがある場合（Step5 までのデータなど）も「変更あり」とする
      changedSinceBackup: Boolean(b.changedSinceBackup) || (!b.lastBackupAt && hasData),
    };
  }

  // バックアップファイルの中身を作る
  function buildBackup() {
    return K.backup.buildFile(copy(data));
  }

  // バックアップを保存したことを記録する
  function markBackedUp() {
    commit(
      (d) => {
        d.settings.backup = { lastBackupAt: U.nowIso(), changedSinceBackup: false };
      },
      { markChanged: false }
    );
  }

  // バックアップファイルと合体する（両方の端末で入力した分を両方残す。同じ記録は新しいほう）
  // incoming は K.backup.parseFile の data
  function mergeBackup(incoming) {
    const merged = K.backup.mergeData(copy(data), incoming);
    commit(
      (d) => {
        for (const key of LIST_KEYS) d[key] = merged.data[key];
        // この端末にしかない変更がなければ、ファイルと同じ内容になっている
        d.settings = {
          ...merged.data.settings,
          backup: { ...(d.settings.backup || {}), changedSinceBackup: merged.stats.localNewer > 0 },
        };
      },
      { markChanged: false }
    );
    return merged.stats;
  }

  // 復元の直前の状態が残っていれば、その日時を返す
  function getRestoreBackupDate() {
    if (backend) return null; // 共有モードでは使わない
    try {
      const raw = localStorage.getItem(RESTORE_BACKUP_KEY);
      return raw ? JSON.parse(raw).savedAt : null;
    } catch (err) {
      return null;
    }
  }

  // バックアップの内容で丸ごと置き換える。直前の状態は1つだけ残しておく
  function replaceWithBackup(incoming) {
    // 共有モードでは、ほかの管理者のデータまで置き換えてしまうため使えない（「合体する」を使う）
    if (backend) throw new Error('共有モードでは「丸ごと置き換える」は使えません。「合体する」を使ってください。');
    try {
      localStorage.setItem(RESTORE_BACKUP_KEY, JSON.stringify({ savedAt: U.nowIso(), data }));
    } catch (err) {
      throw new Error('復元の前に、今のデータを残せませんでした。復元を中止しました。');
    }
    commit((d) => {
      for (const key of LIST_KEYS) d[key] = incoming[key];
      d.settings = { ...incoming.settings, backup: d.settings.backup };
    });
  }

  // 復元を取り消して、復元の直前の状態に戻す
  function undoRestore() {
    if (backend) throw new Error('共有モードでは「復元を取り消す」は使えません。');
    let saved;
    try {
      saved = JSON.parse(localStorage.getItem(RESTORE_BACKUP_KEY));
    } catch (err) {
      saved = null;
    }
    if (!saved || !saved.data) throw new Error('戻せる状態が見つかりませんでした。');
    const previous = migrate(saved.data);
    commit((d) => {
      for (const key of LIST_KEYS) d[key] = previous[key];
      d.settings = previous.settings;
    });
    localStorage.removeItem(RESTORE_BACKUP_KEY);
  }

  K.storage = {
    init,
    getStores,
    getStore,
    getDeletedStores,
    addStore,
    deleteStore,
    restoreStore,
    moveStore,
    updateStore,
    addClosedPeriod,
    removeClosedPeriod,
    setClosedDay,
    setClosedWeekdayInMonth,
    setWeekHours,
    setSpecialHours,
    removeSpecialHours,
    getPatterns,
    comparePatterns,
    movePattern,
    getPattern,
    shiftPattern,
    weeklyBusinessPattern,
    hasCustomTime,
    setShiftTime,
    setShiftEvent,
    clearShiftEvent,
    tbdEventShifts,
    MAX_EVENT,
    addPattern,
    updatePattern,
    getPatternUsers,
    deletePattern,
    getStaff,
    getFormerStaff,
    getStaffMember,
    addStaff,
    updateStaff,
    moveStaff,
    compareRosterStaff,
    setRosterOrder,
    deleteStaff,
    applyWeeklyPatterns,
    shiftStoreId,
    getShifts,
    getShift,
    setShift,
    clearShift,
    ABSENCE_TYPES,
    ABSENCE_STATUS,
    MAX_ABSENCE_REASON,
    registerAbsence,
    updateAbsence,
    settleAbsence,
    cancelAbsence,
    getAbsences,
    setShiftBreaks,
    getBusinessTimes,
    BUSINESS_CATEGORIES,
    MAX_BUSINESS_DETAIL,
    MAX_BUSINESS_PLAN_NOTE,
    moveBusinessTime,
    addBusinessTime,
    updateBusinessTime,
    deleteBusinessTime,
    isBusinessTimeSkipped,
    setBusinessTimeSkip,
    getStaffingRules,
    moveStaffingRule,
    addStaffingRule,
    updateStaffingRule,
    deleteStaffingRule,
    getDayOverride,
    setDayOverride,
    clearDayOverride,
    getHolidayEdit,
    getHolidayEdits,
    setHolidayEdit,
    clearHolidayEdit,
    getChecks,
    updateChecks,
    exportData,
    onExternalChange,
    getStorageInfo,
    getBackupStatus,
    buildBackup,
    markBackedUp,
    mergeBackup,
    getRestoreBackupDate,
    replaceWithBackup,
    undoRestore,
    LIST_KEYS,
    getMode,
    hasChosenMode,
    isPristineSample,
    setMode,
    isCloud,
    onCloudError,
    attachCloud,
    receiveCloudData,
    detachCloud,
    normalizeStoreName,
    uploadToCloud,
    setSamePerson,
    getPublication,
    confirmMonth,
    unconfirmMonth,
    applyAutoShifts,
    guardAllows,
    autoShiftCount,
    undoAutoShifts,
    getSamePersonStaff,
    getManagers,
    getMeetingPlan,
    saveMeetingSettings,
    importMeetingBusy,
    markMeetingRun,
    confirmMeeting,
    setMeetingDecider,
    sendMeetingOffer,
    getMeetingDecision,
    pendingMeetingDecisions,
    applyMeetingDecision,
    retryMeetingDecision,
    BOOKING_SITES,
    getBookingChecks,
    getBookingPatterns,
    addBookingPattern,
    deleteBookingPattern,
    setBookingCheck,
    clearBookingCheck,
    saveManager,
    removeManager,
    startFreshCloud,
  };
})();
