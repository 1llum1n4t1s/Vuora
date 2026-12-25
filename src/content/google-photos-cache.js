"use strict";

/**
 * Google フォトの重複検索で使う指紋の保存（端末内の IndexedDB）。次の検索で、比べ済みの写真の
 * サムネイルを取り直さないためだけに使う。
 *
 * - 保存するのは写真の識別子・寸法・画像の版を見分ける値・指紋（明暗の並びと、8×8 に区切った色の平均）だけ。画像・ファイル名・日時は保存しない。
 * - content script の IndexedDB は photos.google.com のサイトデータに入る。拡張機能を削除しても消えないため、
 *   OFF のときに消す（呼び出し側が clear を呼ぶ）。
 * - 複数アカウントの写真が混ざらないよう、キーに URL の /u/N を付ける。番号の割り当てが変わったときは取り直しになる。
 * - Firefox では型付き配列がページ側の領域の値として返り読めないことがあるため、値は文字列にする。
 * - 失敗しても検索はできるので、呼び出し側は例外を無視してよい。
 */
(() => {
  if (globalThis.__cpaGooglePhotosCache) return;
  const DATABASE = "__cpa_google_photos";
  /** 指紋の作り方を変えたら上げる（古い指紋と比べないよう、保存分を捨てる）。 */
  const VERSION = 3;
  const STORE = "prints";

  const request = (target) => new Promise((resolve, reject) => {
    target.onsuccess = () => resolve(target.result);
    target.onerror = () => reject(target.error);
  });

  function open() {
    const opening = indexedDB.open(DATABASE, VERSION);
    opening.onupgradeneeded = () => {
      const database = opening.result;
      if (database.objectStoreNames.contains(STORE)) database.deleteObjectStore(STORE);
      database.createObjectStore(STORE);
    };
    return request(opening);
  }

  /** 1 回ごとに開いて閉じる（開いたままだと、ほかのタブからの削除を待たせる）。 */
  async function use(mode, work) {
    const database = await open();
    try {
      const transaction = database.transaction(STORE, mode);
      const finished = new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
      });
      const [result] = await Promise.all([work(transaction.objectStore(STORE)), finished]);
      return result;
    } finally { database.close(); }
  }

  const keyOf = (account, mediaKey) => account + "|" + mediaKey;
  /** 「|」の次の文字「}」の手前まで = そのアカウントの全キー。 */
  const rangeOf = (account) => IDBKeyRange.bound(account + "|", account + "}", false, true);

  /** サムネイルの URL の短い要約。写真を編集すると URL が変わるので、編集前の指紋を使わないための印にする。 */
  function versionOf(url) {
    let a = 0xdeadbeef;
    let b = 0x41c6ce57;
    for (let i = 0; i < url.length; i++) {
      a = Math.imul(a ^ url.charCodeAt(i), 2654435761);
      b = Math.imul(b ^ url.charCodeAt(i), 1597334677);
    }
    return (a >>> 0).toString(36) + (b >>> 0).toString(36);
  }

  const headOf = (item) => item.width + "x" + item.height + ":" + versionOf(item.thumb) + ":";
  /** 指紋を 1 文字 1 バイトの文字列にする（数万枚ぶんを読むので短くする）。 */
  const encode = (print) => String.fromCharCode(...new Uint8Array(print.buffer, print.byteOffset, print.byteLength));

  /**
   * 保存済みの指紋を読み、写真から引く関数を返す。寸法や画像が変わった写真（編集・切り抜きなど）と、形の合わない値は
   * undefined になる。null は比べられない画像。
   * @returns {Promise<(item: object) => Int32Array|null|undefined>}
   */
  async function load(account, words) {
    const [keys, values] = await use("readonly", (store) =>
      Promise.all([request(store.getAllKeys(rangeOf(account))), request(store.getAll(rangeOf(account)))]));
    const saved = new Map();
    for (let i = 0; i < keys.length; i++) saved.set(keys[i], values[i]);
    return (item) => {
      const value = String(saved.get(keyOf(account, item.mediaKey)) ?? "");
      const head = headOf(item);
      if (!value.startsWith(head)) return undefined;
      const length = value.length - head.length;
      if (length === 0) return null;
      if (length !== words * 4) return undefined;
      return new Int32Array(Uint8Array.from({ length }, (_, i) => value.charCodeAt(head.length + i)).buffer);
    };
  }

  /** @param {{item: object, print: Int32Array|null}[]} entries */
  async function save(account, entries) {
    await use("readwrite", (store) => {
      for (const { item, print } of entries) {
        store.put(headOf(item) + (print ? encode(print) : ""), keyOf(account, item.mediaKey));
      }
    });
  }

  /** 一覧に無くなった写真の分を消す。 */
  async function prune(account, items) {
    const keep = new Set(items.map((item) => keyOf(account, item.mediaKey)));
    await use("readwrite", async (store) => {
      const keys = await request(store.getAllKeys(rangeOf(account)));
      for (const key of keys) if (!keep.has(key)) store.delete(key);
    });
  }

  async function clear() {
    await request(indexedDB.deleteDatabase(DATABASE));
  }

  globalThis.__cpaGooglePhotosCache = Object.freeze({ load, save, prune, clear });
})();
