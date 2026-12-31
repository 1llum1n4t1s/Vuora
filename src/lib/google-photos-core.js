"use strict";

/**
 * Google フォトの整理（重複した写真・動画の検出・期間を指定したまとめ削除）の純粋ロジック。
 *
 * DOM・通信・保存に触れない関数だけを置く。使うのは Google フォトのページだけなので、
 * 全サイト共通の actions.js には入れず、このページの content script とテストだけが読み込む
 * （crop-core.js と同じく公開名は内部用の __cpa 接頭辞）。
 *
 * 誤削除を防ぐための決まり:
 *   - 似た写真は「残す 1 枚」と直接似ているものだけを同じ組にする。A≒B・B≒C の連鎖で A と C をまとめない。
 *   - 最初から削除に選ぶのは、寸法と撮影時刻が一致し、見た目と色も同じ「ほぼ同一」だけ。寸法は、Google が
 *     約 1600 万画素へ圧縮したものだけ違ってよい（isStorageSaverCopy）。容量は問わない
 *     （isNearlySame を参照）。名前から連写・編集版と分かるものと、ほかの縮小版は、組に出すが選ばない。
 *     ごく弱い編集や、名前で分からない連写は画像でも見分けきれないので、画面で確認を促す。
 *   - 動画は動画とだけ比べる。見えているのは最初のコマだけなので、長さが違えば別の動画とみなし、最初から選ぶのは
 *     撮影時刻・長さに加えて容量か名前がそろうものだけにする（isSameVideo・isNearlySame）。
 *   - お気に入り・アルバム内の写真は最初から選ばない。
 *   - 削除は dedupKey（中身の識別子）単位で効くため、残す写真と同じ dedupKey は削除対象から必ず外す。
 */
(() => {
  if (globalThis.__cpaGooglePhotos) return;

  // ---------- 応答の読み取り ----------

  const list = (value) => (Array.isArray(value) ? value : []);
  const text = (value) => (typeof value === "string" ? value : "");
  const number = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const hasExtras = (row) => {
    const last = list(row).at(-1);
    return Boolean(last) && typeof last === "object" && !Array.isArray(last);
  };
  const extras = (row) => (hasExtras(row) ? row.at(-1) : {});

  /** 応答の形が想定と違うときの例外（Google 側の仕様変更を「0 件」と取り違えないため）。 */
  class FormatError extends Error {}

  /** batchexecute の応答本文から、指定した rpcid の中身を取り出す。失敗の応答は FormatError。 */
  function parseEnvelope(rpcid, body) {
    for (const line of String(body).split("\n")) {
      if (!line.includes("wrb.fr")) continue;
      let rows;
      try { rows = JSON.parse(line); } catch { continue; }
      const row = list(rows).find((entry) => entry?.[0] === "wrb.fr" && entry?.[1] === rpcid);
      if (!row) continue;
      if (typeof row[2] !== "string") throw new FormatError(rpcid + ": empty payload");
      try { return JSON.parse(row[2]); } catch { throw new FormatError(rpcid + ": broken payload"); }
    }
    throw new FormatError(rpcid + ": no payload");
  }

  /**
   * 一覧の 1 行を項目へ変換する。必要な値が欠けた行は null。末尾の付加情報が無い行も、お気に入りかどうかを
   * 判断できないため null にする（読めない行は削除の対象に入れない）。
   */
  function parseItem(row) {
    if (!hasExtras(row)) return null;
    const item = {
      mediaKey: text(row?.[0]),
      thumb: text(row?.[1]?.[0]),
      width: number(row?.[1]?.[1]),
      height: number(row?.[1]?.[2]),
      takenAt: number(row?.[2]),
      dedupKey: text(row?.[3]),
      uploadedAt: number(row?.[5]),
      favorite: Boolean(extras(row)["163238866"]?.[0]),
      /** 静止画として並ぶが、短い動画が付いているもの（Live Photo・モーションフォト）。 */
      motion: number(extras(row)["146008172"]?.[1]) > 0,
      video: extras(row)["76647426"] != null,
      /** 短い行では付加情報（末尾の要素）がこの位置に来るので、それは読まない。 */
      archived: Boolean(row?.[13]) && row[13] !== extras(row),
      /** 動画の長さ（ミリ秒）。写真と、長さの読めない動画（どれとも比べない）は 0。 */
      duration: number(extras(row)["76647426"]?.[0]),
      fileName: "",
      size: 0,
      spaceTaken: 0,
      owned: !list(row?.[7]).some((entry) => Array.isArray(entry) && entry.includes(27)),
    };
    if (!item.mediaKey || !item.dedupKey || !isThumbUrl(item.thumb)) return null;
    return item;
  }

  /** サムネイルの取得先を Google の画像配信に限定する。 */
  function isThumbUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.port && !url.username && !url.password
        && /(^|\.)(googleusercontent\.com|usercontent\.google\.com)$/.test(url.hostname);
    } catch { return false; }
  }

  function parsePage(payload, rowsIndex, tokenIndex, name) {
    if (!Array.isArray(payload) || (payload[rowsIndex] != null && !Array.isArray(payload[rowsIndex]))) {
      throw new FormatError(name + ": unexpected shape");
    }
    // 続きの印が読めないまま最後のページとみなすと、残りの保護が抜ける。
    const token = payload[tokenIndex] ?? "";
    if (typeof token !== "string") throw new FormatError(name + ": unexpected page token");
    return { rows: list(payload[rowsIndex]), next: token || null };
  }

  function parseLibraryPage(payload) {
    const { rows, next } = parsePage(payload, 0, 1, "library");
    const items = rows.map(parseItem).filter(Boolean);
    // 行はあるのに 1 件も読めないのは形式変更。空のライブラリと区別する。
    if (rows.length > 0 && items.length === 0) throw new FormatError("library: unreadable rows");
    return { items, next, skipped: rows.length - items.length };
  }

  /** count はアルバムの件数（読めなければ null）。中身が空で返ったときの照合に使う。 */
  function parseAlbumsPage(payload) {
    const { rows, next } = parsePage(payload, 0, 1, "albums");
    const albums = rows.map((row) => {
      const count = extras(row)["72930366"]?.[3];
      return { key: text(row?.[0]), count: typeof count === "number" ? count : null };
    });
    if (albums.some((album) => !album.key)) throw new FormatError("albums: unreadable rows");
    return { albums, next };
  }

  /** アルバムの中身。読めない行があると保護が漏れるので、1 行でも欠けたら失敗にする。 */
  function parseAlbumItemsPage(payload) {
    const { rows, next } = parsePage(payload, 1, 2, "album");
    const dedupKeys = rows.map((row) => text(row?.[3])).filter(Boolean);
    if (dedupKeys.length !== rows.length) throw new FormatError("album: unreadable rows");
    return { dedupKeys, next };
  }

  /** ファイル名・容量。占有容量は、保存容量を消費している項目だけ値が入る。 */
  function parseInfo(payload) {
    return list(payload?.[0]?.[1]).map((row) => {
      const space = list(row?.[1]).at(-1);
      return {
        mediaKey: text(row?.[0]),
        fileName: text(row?.[1]?.[3]),
        size: number(row?.[1]?.[9]),
        spaceTaken: space?.[0] === 1 ? number(space[1]) : 0,
      };
    }).filter((info) => info.mediaKey);
  }

  /** photos は Google フォトの使用量。読めない・合計を超えるときは null（内訳を出さない）。 */
  function parseStorage(payload) {
    const used = number(payload?.[6]?.[0]);
    const total = number(payload?.[6]?.[1]);
    const photos = payload?.[6]?.[3];
    const known = typeof photos === "number" && photos >= 0 && photos <= used;
    return used > 0 ? { used, total, photos: known ? photos : null } : null;
  }

  // ---------- 一覧の整理 ----------

  /**
   * 同じ dedupKey の行を 1 件にまとめる。お気に入りはどれか 1 つでも付いていれば付いている扱い、
   * 自分の写真でない行は除く。アルバム内かどうかは albumKeys（dedupKey の Set）で付ける。
   */
  function mergeLibrary(items, albumKeys) {
    const byKey = new Map();
    for (const item of items) {
      if (!item.owned) continue;
      const known = byKey.get(item.dedupKey);
      // 届く順は読むたびに変わるので、代表はいつも同じ行に決める（読み直しで別の写真に見えないようにする）。
      const main = known && known.mediaKey < item.mediaKey ? known : item;
      // 1 行でも表示中なら、ふだん見えている写真として扱う。
      byKey.set(item.dedupKey, { ...main, favorite: item.favorite || Boolean(known?.favorite), archived: item.archived && (known?.archived ?? true), inAlbum: albumKeys.has(item.dedupKey) });
    }
    // 一覧は並行して読むので、届いた順ではなく新しい順にそろえる。
    return [...byKey.values()].sort((a, b) => b.takenAt - a.takenAt);
  }

  /** "YYYY-MM-DD" をその日の 0 時（端末の時刻帯）へ。空・不正は null。
   * 入力欄に年を「24」と入れると 0024 年になり、ほぼ全期間が対象になるため、1900 年より前も不正とする。 */
  function dayStart(value, addDays = 0) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
    if (!match || Number(match[1]) < 1900) return null;
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + addDays);
    return Number.isFinite(date.getTime()) ? date.getTime() : null;
  }

  /**
   * まとめ削除の対象を選ぶ。期間は両端の日を含む。どちらの日付も無いとき・前後が逆のときは null
   * （日付の指定なしで全件を対象にしない）。撮影日時の無い項目は対象にしない。
   */
  function selectRange(items, { from, to, kind, keepFavorites, keepAlbums }) {
    const start = dayStart(from);
    const end = dayStart(to, 1);
    if ((start === null && end === null) || (from && start === null) || (to && end === null)) return null;
    if (start !== null && end !== null && start >= end) return null;
    return items.filter((item) => item.takenAt !== 0
      && (start === null || item.takenAt >= start) && (end === null || item.takenAt < end)
      && (kind === "all" || item.video === (kind === "video"))
      && !(keepFavorites && item.favorite) && !(keepAlbums && item.inAlbum));
  }

  // ---------- 見た目の指紋 ----------

  const SIDE = 32;
  const WORDS = 6;
  const ROTATIONS = 4;
  /** 指紋のうち、明暗の並びを表す部分の長さ（4 方向 × 平均 2 語・差分 2 語・周波数 2 語）。 */
  const HASH_WORDS = WORDS * ROTATIONS;
  /** 色を見る区画（8×8）ごとの赤・緑・青。1 語に 4 値を詰めて指紋の後ろに置く。 */
  const COLOR_BYTES = 8 * 8 * 3;
  /** 1 枚分の指紋の長さ。 */
  const PRINT_WORDS = HASH_WORDS + COLOR_BYTES / 4;
  /** これより明暗の差が小さい画像（真っ黒・真っ白など）は指紋が当てにならないので比べない。 */
  const MIN_DEVIATION = 6;
  const SIMILAR = 0.9;
  const NEARLY_SAME = 0.95;
  /** 同じ写真の複製とみなす、区画ごとの色の差（0〜255）の上限。圧縮し直しただけなら数段階に収まる。 */
  const MAX_COLOR_GAP = 8;
  /** 中身が同じと分かる組での上限。色の情報（カラープロファイル）だけが失われた複製は、20 前後ずれる。 */
  const MAX_PROFILE_GAP = 32;
  /** Google の圧縮版での上限。実際の写真では 0〜4 に集まり、次は編集版などの 9 以上になる。 */
  const MAX_SHRUNK_GAP = 4;
  const MAX_FREQUENCY_DISTANCE = 14;

  const COS = Array.from({ length: 8 }, (_, k) =>
    Float64Array.from({ length: SIDE }, (_unused, n) => Math.cos(((2 * n + 1) * k * Math.PI) / (2 * SIDE))));

  /** RGBA（32×32）を明るさの配列へ。 */
  function toGray(rgba) {
    const gray = new Float64Array(SIDE * SIDE);
    for (let i = 0; i < gray.length; i++) {
      gray[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
    }
    return gray;
  }

  function rotate(gray) {
    const out = new Float64Array(gray.length);
    for (let y = 0; y < SIDE; y++) {
      for (let x = 0; x < SIDE; x++) out[x * SIDE + (SIDE - 1 - y)] = gray[y * SIDE + x];
    }
    return out;
  }

  function setBits(target, offset, bits) {
    for (let i = 0; i < 64; i++) if (bits(i)) target[offset + (i >> 5)] |= 1 << (i & 31);
  }

  function hashInto(target, offset, gray) {
    // 平均: 4×4 の区画の明るさが全体の平均より明るいか
    const cells = new Float64Array(64);
    for (let y = 0; y < SIDE; y++) {
      for (let x = 0; x < SIDE; x++) cells[(y >> 2) * 8 + (x >> 2)] += gray[y * SIDE + x] / 16;
    }
    const mean = cells.reduce((sum, value) => sum + value, 0) / 64;
    setBits(target, offset, (i) => cells[i] > mean);
    // 差分: 隣の区画（右端は左端）より明るいか
    setBits(target, offset + 2, (i) => cells[i] > cells[(i & ~7) + ((i + 1) & 7)]);
    // 周波数: 低い周波数成分が中央値より大きいか（直流は使わない）
    const rows = new Float64Array(8 * SIDE);
    for (let y = 0; y < SIDE; y++) {
      for (let k = 0; k < 8; k++) {
        let sum = 0;
        for (let x = 0; x < SIDE; x++) sum += gray[y * SIDE + x] * COS[k][x];
        rows[y * 8 + k] = sum;
      }
    }
    const spectrum = new Float64Array(64);
    for (let j = 0; j < 8; j++) {
      for (let k = 0; k < 8; k++) {
        let sum = 0;
        for (let y = 0; y < SIDE; y++) sum += rows[y * 8 + k] * COS[j][y];
        spectrum[j * 8 + k] = sum;
      }
    }
    const median = [...spectrum.subarray(1)].sort((a, b) => a - b)[31];
    setBits(target, offset + 4, (i) => i > 0 && spectrum[i] > median);
  }

  /** 動画のサムネイルで、再生マークが重なる中央部（縦横とも 8〜23）か。 */
  const underMark = (i) => (i & 31) >= 8 && (i & 31) < 24 && (i >> 5) >= 8 && (i >> 5) < 24;

  /**
   * 32×32 の RGBA から 4 方向ぶんの指紋を作る。手がかりの少ない画像は null。
   * 動画は再生マークが必ず写るので、マークの外側だけで手がかりの有無を見る（黒い画面から始まる別々の動画を似ているとしない）。
   */
  function fingerprint(rgba, video = false) {
    let gray = toGray(rgba);
    const seen = video ? gray.filter((_, i) => !underMark(i)) : gray;
    const mean = seen.reduce((sum, value) => sum + value, 0) / seen.length;
    const variance = seen.reduce((sum, value) => sum + (value - mean) ** 2, 0) / seen.length;
    if (Math.sqrt(variance) < MIN_DEVIATION) return null;
    const print = new Int32Array(PRINT_WORDS);
    for (let turn = 0; turn < ROTATIONS; turn++) {
      if (turn > 0) gray = rotate(gray);
      hashInto(print, turn * WORDS, gray);
    }
    colorsOf(print).set(cellColors(rgba));
    return print;
  }

  /** 指紋の、色の部分。 */
  const colorsOf = (print) => new Uint8Array(print.buffer, print.byteOffset + HASH_WORDS * 4, COLOR_BYTES);

  /** 32×32 の RGBA を 8×8 の区画に分けた、区画ごとの赤・緑・青の平均。 */
  function cellColors(rgba) {
    const cells = new Float64Array(COLOR_BYTES);
    for (let i = 0; i < SIDE * SIDE; i++) {
      const cell = ((i >> 7) * 8 + ((i & 31) >> 2)) * 3;
      for (let c = 0; c < 3; c++) cells[cell + c] += rgba[i * 4 + c] / 16;
    }
    return cells.map(Math.round);
  }

  /** 区画ごとの色の差の最大。明暗の並びだけでは、白黒化・色調の補正・小さな書き込みを見分けられない。 */
  function colorGap(a, b) {
    const [x, y] = [colorsOf(a), colorsOf(b)];
    let gap = 0;
    for (let i = 0; i < COLOR_BYTES; i++) gap = Math.max(gap, Math.abs(x[i] - y[i]));
    return gap;
  }

  function popcount(value) {
    let v = value - ((value >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
  }

  /** a の正位置と b の turn 方向の近さ（0〜1）。周波数の差が大きければ 0。 */
  function similarity(a, b, turn = 0) {
    const o = turn * WORDS;
    const frequency = popcount(a[4] ^ b[o + 4]) + popcount(a[5] ^ b[o + 5]);
    if (frequency > MAX_FREQUENCY_DISTANCE) return 0;
    const average = popcount(a[0] ^ b[o]) + popcount(a[1] ^ b[o + 1]);
    const difference = popcount(a[2] ^ b[o + 2]) + popcount(a[3] ^ b[o + 3]);
    return 1 - (0.2 * average + 0.25 * difference + 0.55 * frequency) / 64;
  }

  /** 縦横比がほぼ同じか。寸法が不明なら比べない。 */
  function sameRatio(w1, h1, w2, h2) {
    if (!(w1 > 0 && h1 > 0 && w2 > 0 && h2 > 0)) return false;
    const a = w1 * h2;
    const b = w2 * h1;
    return Math.abs(a - b) <= 0.03 * Math.max(a, b);
  }

  /** 同じ中身の動画でも、圧縮し直すと長さは少し変わる（実測の多くは 0.1 秒、最大で約 0.9 秒）。 */
  const MAX_SIMILAR_LENGTH_GAP = 1000;
  /** 写真どうしか、長さがほぼ同じ動画どうしか。最初のコマが同じだけの動画（切り出し・同じ始まり方の別の動画）は比べない。 */
  function sameKind(a, b) {
    if (a.video !== b.video) return false;
    return !a.video || (a.duration > 0 && b.duration > 0 && Math.abs(a.duration - b.duration) <= MAX_SIMILAR_LENGTH_GAP);
  }

  /** 2 枚の近さ。回転は縦横比が合う向きだけを比べる。 */
  function compare(a, b, printA, printB) {
    if (!sameKind(a, b)) return 0;
    let best = 0;
    if (sameRatio(a.width, a.height, b.width, b.height)) {
      best = Math.max(similarity(printA, printB, 0), similarity(printA, printB, 2));
    }
    if (sameRatio(a.width, a.height, b.height, b.width)) {
      best = Math.max(best, similarity(printA, printB, 1), similarity(printA, printB, 3));
    }
    return best;
  }

  /** compare が SIMILAR 以上になりうる、周波数の差の上限（similarity の重み 0.55 から決まる）。 */
  const MATCH_FREQUENCY = Math.floor(((1 - SIMILAR) * 64) / 0.55);
  /** 16 ビットのうち 0〜2 個だけを反転させる値（137 個）。 */
  const FLIPS = [0];
  for (let i = 0; i < 16; i++) {
    FLIPS.push(1 << i);
    for (let j = 0; j < i; j++) FLIPS.push((1 << i) | (1 << j));
  }

  /**
   * 似た写真を探す索引を作る。結果は全部の組を compare で比べたときと同じで、比べる回数だけを減らす。
   *
   * 周波数の 64 ビットを 16 ビットずつ 4 つに分けると、差が 11 以下の 2 枚は、どれか 1 つの差が必ず 2 以下になる。
   * そこで、4 方向 × 4 つの値ごとに写真を並べておき、2 ビット以内の値を引いて出てきた写真だけを比べる。
   * @returns {(i: number) => number[]} i と似ている、i より後ろの番号（昇順）
   */
  function createMatcher(items, prints) {
    const size = items.length;
    const part = (print, turn, slot) => (print[turn * WORDS + 4 + (slot >> 1)] >>> ((slot & 1) * 16)) & 0xffff;
    const tables = [];
    for (let turn = 0; turn < ROTATIONS; turn++) {
      for (let slot = 0; slot < 4; slot++) {
        // starts[値] から starts[値 + 1] の手前までが、その値を持つ写真の番号（昇順）。
        const starts = new Uint32Array(0x10001);
        for (let i = 0; i < size; i++) starts[part(prints[i], turn, slot) + 1]++;
        for (let value = 0; value < 0x10000; value++) starts[value + 1] += starts[value];
        const filled = starts.slice();
        const members = new Uint32Array(size);
        // 比べる 2 語も同じ順に並べておくと、メモリを続けて読めるので速い。
        const words = new Int32Array(size * 2);
        for (let i = 0; i < size; i++) {
          const at = filled[part(prints[i], turn, slot)]++;
          members[at] = i;
          words[at * 2] = prints[i][turn * WORDS + 4];
          words[at * 2 + 1] = prints[i][turn * WORDS + 5];
        }
        tables.push({ slot, starts, members, words });
      }
    }
    const checked = new Int32Array(size).fill(-1);
    return (i) => {
      const print = prints[i];
      const found = [];
      for (const { slot, starts, members, words } of tables) {
        const value = part(print, 0, slot);
        for (const flip of FLIPS) {
          const start = starts[value ^ flip];
          for (let at = starts[(value ^ flip) + 1] - 1; at >= start; at--) {
            const j = members[at];
            if (j <= i) break;
            // 同じ相手は別の並びからも出てくるので、1 回だけ比べる。
            if (checked[j] === i) continue;
            if (popcount(print[4] ^ words[at * 2]) + popcount(print[5] ^ words[at * 2 + 1]) > MATCH_FREQUENCY) continue;
            checked[j] = i;
            if (compare(items[i], items[j], print, prints[j]) >= SIMILAR) found.push(j);
          }
        }
      }
      return found.sort((a, b) => a - b);
    };
  }

  const RAW_FILE = /\.(dng|cr2|cr3|nef|arw|raf|orf|rw2|pef|srw)$/i;
  /** 連写・ポートレートの組・iPhone の編集版に付く名前。元の写真と名前の形が違うので、個別に見分ける。 */
  const SERIES_NAME = /burst|portrait-\d|^img_e\d/;
  const baseOf = (name) => name.toLowerCase().replace(/\.[a-z0-9]+$/, "");
  /** 複製で付く印（「 (1)」「 - Copy」「 - コピー」「 (2026-10-31T22_09_39.186)」など）を除いた名前。 */
  const stemOf = (base) => base
    .replace(/(?:\s*\(\d+\)|\s*\(\d{4}-\d\d-\d\dt[\d_.:]+\)|[\s_-]+copy(?:[\s_]*\d+)?|[\s_-]+コピー(?:[\s_]*\d+)?)+$/, "");

  /** 番号以外の複製の印と、日時の印。 */
  const OTHER_MARKS = /(?:\s*\(\d{4}-\d\d-\d\dt[\d_.:]+\)|[\s_-]+copy|[\s_-]+コピー)+$/;
  const DATE_MARK = /\(\d{4}-\d\d-\d\dt[\d_.:]+\)$/;

  /**
   * ファイル名が、同じ写真の複製として不自然でないか。
   * 数字だけが違う名前は連写、片方の後ろに文字が付いた名前（-edited、~2 など）は編集版とみなす。
   * 「(1)」と「(2)」は一括改名、違う日時の印どうしは撮影時刻を付けた連写、「日付_時刻(0)」は同じ秒に撮った 2 枚目のことがあるので、複製とみなさない。
   */
  function namesAllowCopy(a, b) {
    if (!a || !b || RAW_FILE.test(a) !== RAW_FILE.test(b)) return false;
    const bases = [baseOf(a), baseOf(b)];
    if (bases[0] === bases[1]) return true;
    if (bases.every((base) => DATE_MARK.test(base))) return false;
    // 「(1) (日時)」「(1) - Copy」のように印が重なるので、番号より後ろの印を外してから番号を見る。
    const numbered = bases.map((base) => base.replace(OTHER_MARKS, ""));
    if (numbered[0] === numbered[1]) return true;
    if (numbered.some((base) => SERIES_NAME.test(base) || /^(?:img_|mvimg_|pxl_)?\d{8}_\d{6}\(\d+\)$/.test(base))) return false;
    if (numbered.every((base) => /\(\d+\)$/.test(base))) return false;
    const [x, y] = bases.map(stemOf);
    if (x === y) return true;
    const pattern = (stem) => stem.replace(/\d+/g, "#");
    return !x.startsWith(y) && !y.startsWith(x) && pattern(x) !== pattern(y);
  }

  /**
   * 容量の差が付加情報の書き換えで済む範囲か（画像の中身は同じとみてよい）。
   * カラープロファイルなどの有無による差は決まった大きさで、実際の写真では 3,500 バイトに収まる。
   * 色を補正して書き出した版は画像ごと圧縮し直されるので、ふつうはこれより大きくずれる。
   */
  const nearSize = (a, b) => a > 0 && b > 0 && Math.abs(a - b) <= Math.min(3500, 0.01 * Math.max(a, b));

  /**
   * item は、keep を Google の「保存容量の節約画質」で圧縮したものか。
   * 1600 万画素を超える写真は、縦横比を保って 1600 万画素に縮められる（端数は切り捨て）。その寸法と 1 画素以内で
   * 合うものだけを認める。約 1600 万画素というだけでは、カメラの原本とその拡大版の組で原本を選んでしまう。
   * 画素数だけが減って容量がほぼ同じものは、圧縮版ではなく編集した写真（容量は元のファイルのまま）なので除く。
   */
  function isStorageSaverCopy(keep, item) {
    const scale = Math.sqrt(16e6 / (keep.width * keep.height));
    const fits = (from, to) => Math.abs(Math.floor(from * scale) - to) <= 1;
    return scale < 1 && item.width < keep.width && item.height < keep.height
      && fits(keep.width, item.width) && fits(keep.height, item.height)
      && item.size > 0 && item.size < keep.size && !nearSize(keep.size, item.size);
  }

  /** 複製とみなす動画の長さの差の上限（ミリ秒）。 */
  const MAX_COPY_LENGTH_GAP = 200;
  /** 映像・音声の中身が同じ動画の、容量の差の上限（バイト）。付加情報だけが違う実例の差は 144〜290。 */
  const MAX_HEADER_GAP = 512;
  /** 圧縮し直した動画の、区画ごとの色の差の上限。暗い画面では局所的に大きくずれるので、平均の差と合わせて見る。 */
  const MAX_RECODED_GAP = 16;
  const MAX_RECODED_MEAN = 4;

  /** 区画ごとの色の差の平均。色調を変えた版は全体がずれるので大きくなる。 */
  function colorMean(a, b) {
    const [x, y] = [colorsOf(a), colorsOf(b)];
    return x.reduce((sum, value, i) => sum + Math.abs(value - y[i]), 0) / COLOR_BYTES;
  }

  /** 寸法が同じで、長さがほぼ同じ動画どうしか。 */
  const sameFrame = (a, b) => a.video && b.video && sameKind(a, b)
    && a.width > 0 && a.height > 0 && a.width === b.width && a.height === b.height;
  const sameShot = (a, b) => sameFrame(a, b) && a.takenAt !== 0 && Math.abs(a.takenAt - b.takenAt) < 1000;
  /** 複製の印を除いた名前と拡張子。拡張子が違うと、小さい方が元のことがある（互換形式へ変換した版は元より大きくなる）。 */
  const videoName = (name) => [stemOf(baseOf(name)), /\.[a-z0-9]+$/.exec(name.toLowerCase())?.[0]].join("\n");
  const sameName = (a, b) => namesAllowCopy(a, b) && videoName(a) === videoName(b);
  const sameStream = (a, b) => a.size > 0 && b.size > 0 && Math.abs(a.size - b.size) <= Math.min(MAX_HEADER_GAP, 0.01 * Math.max(a.size, b.size));

  /**
   * 撮影時刻・寸法・長さ・名前がそろう、同じ動画の複製か。最初のコマの絵は、同じ動画でも Google の処理の違いで
   * ずれることがあるので、補助にだけ使う。
   *   - 容量の差が付加情報の分だけなら、絵を見ずに同じとみる。
   *   - そうでなければ圧縮し直した版とみて、色が大きく違うもの（色調を変えた版など）を除く。
   *     両方とも真っ暗などで指紋が無いときは、絵の違いも無いとみる。
   */
  function isSameVideo(a, b, printA, printB) {
    if (!sameShot(a, b) || !sameName(a.fileName, b.fileName)) return false;
    if (sameStream(a, b)) return true;
    if (!(a.size > 0 && b.size > 0) || Math.abs(a.duration - b.duration) > MAX_COPY_LENGTH_GAP) return false;
    if (!printA || !printB) return printA === null && printB === null;
    const gap = colorGap(printA, printB);
    return similarity(printA, printB, 0) >= SIMILAR
      && (gap <= MAX_COLOR_GAP || (gap <= MAX_RECODED_GAP && colorMean(printA, printB) <= MAX_RECODED_MEAN));
  }

  /** 最初のコマが暗くて指紋を作れず、撮影時刻も違うが、寸法・長さはそろう動画どうしか（保存し直すと時刻が変わる）。 */
  const bothDark = (a, b, printA, printB) => printA === null && printB === null && sameFrame(a, b)
    && Math.abs(a.duration - b.duration) <= MAX_COPY_LENGTH_GAP;

  /** 指紋に頼らず同じ組に出す動画か。撮影時刻が違うものは組に出すだけで、最初からは選ばない（isNearlySame）。 */
  const isVideoPair = (a, b, printA, printB) => isSameVideo(a, b, printA, printB)
    || (bothDark(a, b, printA, printB) && sameName(a.fileName, b.fileName));

  /** 1 本の動画から探す相手の上限。並べた順に近いものから結ぶので、超えた分も別の組になり、結果から消えない。 */
  const MAX_VIDEO_LINKS = 100;

  /** items を並べ、差が gap 以内の相手のうち fits を満たすものを onPair へ渡す。 */
  function nearbyPairs(items, value, gap, fits, onPair, limit = MAX_VIDEO_LINKS) {
    const sorted = [...items].sort((a, b) => value(a) - value(b));
    sorted.forEach((a, i) => {
      let found = 0;
      for (let j = i + 1; j < sorted.length && found < limit && value(sorted[j]) - value(a) <= gap; j++) {
        if (!fits(a, sorted[j])) continue;
        found++;
        onPair(a, sorted[j]);
      }
    });
  }

  /** 暗くて指紋の無い動画を、key が同じものどうしに分ける。 */
  const darkVideos = (items, prints, key) =>
    Map.groupBy(items.filter((item) => item.video && prints.get(item.mediaKey) === null), key).values();
  const datedVideos = (items) => items.filter((item) => item.video && item.takenAt !== 0);
  const frameKey = (item) => item.width + "x" + item.height;

  /** 名前と容量を読んで確かめる価値のある（寸法・長さと、撮影時刻か暗さのそろう相手がいる）動画の mediaKey。 */
  function videoCandidates(items, prints) {
    const keys = new Set();
    const add = (a, b) => { keys.add(a.mediaKey).add(b.mediaKey); };
    for (const dark of darkVideos(items, prints, frameKey)) {
      nearbyPairs(dark, (item) => item.duration, MAX_COPY_LENGTH_GAP, (a, b) => bothDark(a, b, null, null), add, 1);
    }
    nearbyPairs(datedVideos(items), (item) => item.takenAt, 999, sameShot, add);
    return keys;
  }

  /** 指紋に頼らず同じ組に出す動画の組。名前と容量を読んでから呼ぶ。 */
  function findVideoPairs(items, prints) {
    const pairs = [];
    const add = (a, b) => { pairs.push([a, b]); };
    const fits = (a, b) => isVideoPair(a, b, prints.get(a.mediaKey), prints.get(b.mediaKey));
    for (const dark of darkVideos(items, prints, (item) => frameKey(item) + "\n" + videoName(item.fileName))) {
      nearbyPairs(dark, (item) => item.duration, MAX_COPY_LENGTH_GAP, (a, b) => !sameShot(a, b) && fits(a, b), add);
    }
    nearbyPairs(datedVideos(items), (item) => item.takenAt, 999, fits, add);
    return pairs;
  }

  /**
   * 最初から削除に選ぶ「ほぼ同一」か。回転しただけのものは含めない。
   * 容量の一致は求めないが、残す側より大きいものは選ばない。Google フォトは中身が完全に同じファイルを 1 件にまとめるため、別々に残っている
   * 複製は、付加情報や圧縮の違いで容量が違うのが普通だから。
   */
  function isNearlySame(keep, item, printKeep, printItem) {
    if (keep.video !== item.video) return false;
    // アーカイブ側を残して、ふだん表示されている写真を消すことはしない。
    if (keep.archived && !item.archived) return false;
    // 圧縮し直した動画は小さい方だけを選ぶ。残す側が圧縮版（お気に入り・アルバム内）なら、大きい方は元かもしれない。
    if (keep.video && isSameVideo(keep, item, printKeep, printItem)) return sameStream(keep, item) || item.size <= keep.size;
    if (!printKeep || !printItem) return false;
    // 動きの付いた写真を消して静止画だけを残すと、動きが失われる。
    if (item.motion && !keep.motion) return false;
    // 残す側が圧縮版（お気に入り・アルバム内）なら、大きい方は元かもしれない。
    if (!keep.video && item.size > keep.size && !nearSize(keep.size, item.size)) return false;
    const shrunk = !keep.video && isStorageSaverCopy(keep, item);
    if (keep.video) {
      // 名前が違う・片方だけ縮小後の寸法が返る動画は、容量がほぼ同じときだけ。
      if (!(keep.duration > 0 && item.duration > 0) || Math.abs(keep.duration - item.duration) > MAX_COPY_LENGTH_GAP
        || !nearSize(keep.size, item.size) || !sameRatio(keep.width, keep.height, item.width, item.height)) return false;
    } else if (!shrunk && (keep.width !== item.width || keep.height !== item.height)) return false;
    if (keep.takenAt === 0 || Math.abs(keep.takenAt - item.takenAt) >= 1000) return false;
    const sameSize = keep.size > 0 && keep.size === item.size;
    if (!sameSize && !namesAllowCopy(keep.fileName, item.fileName)) return false;
    if (similarity(printKeep, printItem, 0) < NEARLY_SAME) return false;
    if (shrunk) return colorGap(printKeep, printItem) <= MAX_SHRUNK_GAP;
    const sameContent = nearSize(keep.size, item.size) && stemOf(baseOf(keep.fileName)) === stemOf(baseOf(item.fileName));
    return colorGap(printKeep, printItem) <= (sameContent ? MAX_PROFILE_GAP : MAX_COLOR_GAP);
  }

  /**
   * 残す優先順: お気に入り → アルバム内 → 画素数 → 容量 → アーカイブでないもの → 先にアップロードされたもの。
   * アーカイブの有無は画素数・容量より前に置かない（アーカイブ側の大きい元画像を消さないため）。
   */
  function byKeepPriority(a, b) {
    return (Number(b.favorite) - Number(a.favorite)) || (Number(b.inAlbum) - Number(a.inAlbum))
      || (b.width * b.height - a.width * a.height) || (b.size - a.size) || (Number(a.archived) - Number(b.archived))
      || (a.uploadedAt - b.uploadedAt) || (a.mediaKey < b.mediaKey ? -1 : 1);
  }

  /** 先頭の 1 枚が、2 枚目より優先される理由（画面に出す）。同点なら空文字。 */
  function keepReason({ items: [first, second] }) {
    if (first.favorite && !second.favorite) return "favorite";
    if (first.inAlbum && !second.inAlbum) return "album";
    if (first.width * first.height > second.width * second.height) return "pixels";
    return first.size > second.size ? "size" : "";
  }

  /** 先頭の 1 枚と保護対象を残したとき、その組で空く容量。 */
  function freeable(group) {
    return group.items.slice(1).reduce((sum, item) => sum + (item.favorite || item.inAlbum ? 0 : item.spaceTaken), 0);
  }

  /**
   * 組のうち、最初から削除に選ぶ複製。残す優先順に見て、すでに残すと決めたどれか 1 枚の複製なら選ぶ。
   * 組の先頭とは色や撮影時刻が違っても、組の中に同じものが 2 枚あれば 1 枚だけを残せる。
   * 複製は撮影時刻の差が 1 秒未満なので、残す写真を秒ごとに分けておき、前後 1 秒のものとだけ比べる。
   * same は、お気に入り・アルバム内のため選ばないものも含めた、複製の全部。
   */
  function pickCopies(items, isCopy) {
    const kept = new Map();
    const suggested = new Set();
    const same = new Set();
    for (const item of items) {
      const second = Math.floor(item.takenAt / 1000);
      const isCopied = () => [second - 1, second, second + 1].some((at) => kept.get(at)?.some((keep) => isCopy(keep, item)));
      const copied = isCopied();
      if (copied) same.add(item.mediaKey);
      if (copied && !item.favorite && !item.inAlbum) suggested.add(item.mediaKey);
      else if (kept.has(second)) kept.get(second).push(item);
      else kept.set(second, [item]);
    }
    return { suggested, same };
  }

  /**
   * 似ている相手の表（mediaKey → mediaKey の Set）から組を作る。
   * 優先順の高い写真から順に「残す 1 枚」とし、それと直接似ていて、まだどの組にも入っていないものだけを集める。
   * 組は、空けられる容量の大きい順（同じなら新しい順）に並べる。
   * @param {(mediaKey: string) => Iterable<string>} rest 表に書き切れなかった相手を、残す 1 枚に決まったときだけ引く関数
   * @param {(done: number) => (Promise<void>|void)} onStep 1 枚ごとに呼ぶ。Promise を返せば、その間は画面へ処理を返せる
   */
  async function buildGroups(items, neighbours, prints, rest = () => [], onStep = () => {}) {
    const used = new Set();
    const byKey = new Map(items.map((item) => [item.mediaKey, item]));
    const groups = [];
    let done = 0;
    for (const keep of [...items].sort(byKeepPriority)) {
      const paused = onStep(done++);
      if (paused) await paused;
      if (used.has(keep.mediaKey)) continue;
      const members = [...new Set([...(neighbours.get(keep.mediaKey) ?? []), ...rest(keep.mediaKey)])]
        .filter((key) => !used.has(key) && byKey.has(key)).map((key) => byKey.get(key)).sort(byKeepPriority);
      if (members.length === 0) continue;
      used.add(keep.mediaKey);
      for (const member of members) used.add(member.mediaKey);
      const group = [keep, ...members];
      groups.push({
        items: group,
        ...pickCopies(group, (a, b) => isNearlySame(a, b, prints.get(a.mediaKey), prints.get(b.mediaKey))),
      });
    }
    return groups.sort((a, b) => freeable(b) - freeable(a) || b.items[0].takenAt - a.items[0].takenAt);
  }

  /**
   * 組と選択から、実際に削除する項目を決める。組の全部が選ばれている組は飛ばし、
   * 残る写真と同じ dedupKey は必ず外す。
   */
  function resolveSelection(groups, selected) {
    const kept = new Set();
    const removing = new Map();
    for (const group of groups) {
      const chosen = group.items.filter((item) => selected.has(item.mediaKey));
      const all = chosen.length === group.items.length;
      for (const item of group.items) {
        if (!all && selected.has(item.mediaKey)) removing.set(item.dedupKey, item);
        else kept.add(item.dedupKey);
      }
    }
    return [...removing].filter(([key]) => !kept.has(key)).map(([, item]) => item);
  }

  /** 撮影時刻の差が 1 秒未満のものを含む組か（複製は時刻がそろい、撮り直しは離れることが多い）。 */
  function hasSameTime({ items }) {
    const times = items.map((item) => item.takenAt).filter((time) => time > 0).sort((a, b) => a - b);
    return times.some((time, i) => i > 0 && time - times[i - 1] < 1000);
  }

  /**
   * 選び直しに使う「ほぼ同一」の候補を、今の組に合わせる。gone は、無くなったか別物になったものを見分ける。
   * 候補は候補でないもの（残す側）の複製なので、残す側が欠けた組では、どれも複製とは言えなくなる。
   */
  function trimCopies(group, gone) {
    const trim = (keys = []) => {
      const copies = new Set(keys);
      if (group.items.some((item) => !copies.has(item.mediaKey) && gone(item))) return [];
      return group.items.filter((item) => copies.has(item.mediaKey) && !gone(item)).map((item) => item.mediaKey);
    };
    return { suggested: trim(group.suggested), same: trim(group.same) };
  }

  /**
   * 組を最新の一覧に合わせ、検索の後に変わったものを選択から外す。外した件数を返す。
   * 残すはずだったものが無くなった・編集された組は、もう見比べた結果とは違うので、選択をすべて外す。
   * 検索の後に「残す側はアーカイブ・消す側は非アーカイブ」になった組も同じ（検索時からそうだった組の選択は利用者の判断）。
   */
  function refreshGroups(groups, selected, items) {
    const latest = new Map(items.map((item) => [item.mediaKey, item]));
    let dropped = 0;
    const drop = (item) => { if (selected.delete(item.mediaKey)) dropped++; };
    for (const group of groups) {
      const edited = (item) => latest.get(item.mediaKey)?.thumb !== item.thumb;
      if (group.items.some((item) => !selected.has(item.mediaKey) && edited(item))) group.items.forEach(drop);
      const archivedNow = (item) => latest.get(item.mediaKey)?.archived ?? item.archived;
      const newlyHides = (keep, item) => archivedNow(keep) && !archivedNow(item) && !(keep.archived && !item.archived);
      if (group.items.some((keep) => !selected.has(keep.mediaKey)
        && group.items.some((item) => selected.has(item.mediaKey) && newlyHides(keep, item)))) group.items.forEach(drop);
      const copies = trimCopies(group, edited);
      // 選び直しの候補からも、残す側（候補でないもの）だけがアーカイブになる組み合わせを外す。
      for (const [name, keys] of Object.entries(copies)) {
        const candidates = new Set(group[name]);
        const kept = group.items.filter((item) => !candidates.has(item.mediaKey));
        copies[name] = keys.filter((key) => !kept.some((keep) => newlyHides(keep, group.items.find((item) => item.mediaKey === key))));
      }
      Object.assign(group, copies);
      for (const item of group.items) {
        const now = latest.get(item.mediaKey);
        if (!now || edited(item) || (now.favorite && !item.favorite) || (now.inAlbum && !item.inAlbum)) drop(item);
      }
      group.items = group.items.filter((item) => latest.has(item.mediaKey));
      for (const item of group.items) {
        const { thumb, dedupKey, favorite, inAlbum, archived, width, height, takenAt } = latest.get(item.mediaKey);
        Object.assign(item, { thumb, dedupKey, favorite, inAlbum, archived, width, height, takenAt });
      }
    }
    return dropped;
  }

  function chunk(items, size) {
    const out = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
  }

  /** 複数アカウントの URL（/u/1/…）の接頭辞。単独なら空文字。 */
  function accountPrefix(pathname) {
    return /^\/u\/\d+(?=\/|$)/.exec(String(pathname))?.[0] ?? "";
  }

  /** 容量の表示（1024 刻み）。 */
  function formatBytes(bytes, locale) {
    const units = ["B", "KB", "MB", "GB", "TB", "PB"];
    let value = Math.max(0, Number(bytes) || 0);
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    const digits = unit === 0 || value >= 100 ? 0 : 1;
    return value.toLocaleString(locale, { maximumFractionDigits: digits }) + " " + units[unit];
  }

  /** 動画の長さを「分:秒」「時:分:秒」にする。 */
  function formatDuration(ms) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
    if (parts[0] === 0) parts.shift();
    return parts.map((part, i) => (i === 0 ? String(part) : String(part).padStart(2, "0"))).join(":");
  }

  globalThis.__cpaGooglePhotos = Object.freeze({
    SIDE, PRINT_WORDS, SIMILAR, FormatError,
    parseEnvelope, parseLibraryPage, parseAlbumsPage, parseAlbumItemsPage, parseInfo, parseStorage,
    mergeLibrary, selectRange, fingerprint, similarity, compare, createMatcher, isNearlySame, isVideoPair, videoCandidates, findVideoPairs,
    buildGroups, keepReason, freeable, resolveSelection, hasSameTime, trimCopies, refreshGroups, chunk, accountPrefix, formatBytes, formatDuration,
  });
})();
