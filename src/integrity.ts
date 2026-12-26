import { readFull } from "./organize.ts";

/**
 * ファイルが終わりまで届いているかを、形式の構造で調べる。
 *
 * **確信が持てないときは必ず「届いている」とみなす。** 正常な写真を止める害の方が、
 * 途中のファイルを見逃す (= 従来と同じ挙動になる) 害より大きいため。
 *
 * - complete:   終わりまで届いている、または判断できない
 * - incomplete: 構造から、終わりまで届いていないと言い切れる
 * - zero_tail:  構造に問題は無いが、末尾がゼロで埋まっている。先に大きさを確保した
 *               転送の途中か、詰め物を持つ正常なファイルかを中身だけでは区別できない
 */
export type IntegrityState = "complete" | "incomplete" | "zero_tail";

export interface IntegrityResult {
  state: IntegrityState;
  /** ログに出す理由。complete のときは空。 */
  reason: string;
  /** 調べるために読んだ量。大きなファイルを全部読んでいないことの確認に使う。 */
  bytesRead: number;
}

/** 末尾のこの長さがすべてゼロなら、まだ書かれていない可能性があるとみなす。 */
const TAIL_BYTES = 64 * 1024;

const SCAN_CHUNK_BYTES = 1024 * 1024;

/** JPEG の画像データを探す上限。これを超える JPEG は実在しないとみなし、判断しない。 */
const JPEG_SCAN_LIMIT_BYTES = 256 * 1024 * 1024;

/** JPEG のマーカーの位置がずれていたとき、次のマーカーを探す範囲。 */
const JPEG_RESYNC_BYTES = 256;

/** 壊れたファイルで延々とたどり続けないための上限。超えたら判断しない。 */
const MAX_STEPS = 10_000;

/** 「届いていない」理由。判断できない・問題ない場合は null。 */
type Problem = string | null;

/** 必要な位置だけを読む。 */
class Reader {
  bytesRead = 0;
  constructor(readonly file: Deno.FsFile, readonly size: number) {}

  /** `at` から最大 `length` バイト。ファイルの終わりを超える分は返さない。 */
  async read(at: number, length: number): Promise<Uint8Array> {
    const n = Math.min(length, this.size - at);
    if (n <= 0) return new Uint8Array(0);
    await this.file.seek(at, Deno.SeekMode.Start);
    const buf = new Uint8Array(n);
    const got = await readFull(this.file, buf);
    this.bytesRead += got;
    // 大きさを調べた後に縮んだファイル。読めた範囲だけで判断すると誤るため、
    // 例外にして「判断できない」に倒す
    if (got !== n) throw new Error("読み込み中にファイルが縮んだ");
    return buf;
  }

  /** 末尾 64KB (`from` より後ろに限る) がすべてゼロか。 */
  async zeroTail(from = 0): Promise<boolean> {
    const at = Math.max(from, this.size - TAIL_BYTES);
    return (await this.read(at, TAIL_BYTES)).every((b) => b === 0);
  }

  /**
   * `from` から後ろがまだ書かれていない (ゼロが続く) か。
   *
   * 間を全部は読まず、`from` の直後と末尾だけを見る。末尾だけで判断すると、
   * 詰め物で終わる正常なファイルの途中を「書かれていない」と取り違える。
   */
  async zeroUntilEnd(from: number): Promise<boolean> {
    if (from >= this.size) return false;
    const near = await this.read(from, 4096);
    return near.every((b) => b === 0) && await this.zeroTail(from);
  }
}

const viewOf = (b: Uint8Array) =>
  new DataView(b.buffer, b.byteOffset, b.byteLength);

const latin1 = (b: Uint8Array) => String.fromCharCode(...b);

// ------------------------------------------------------------------ JPEG

/** `FF D9` を含むか。 */
function hasEoi(buf: Uint8Array): boolean {
  for (let i = buf.indexOf(0xff); i !== -1; i = buf.indexOf(0xff, i + 1)) {
    if (buf[i + 1] === 0xd9) return true;
  }
  return false;
}

/**
 * マーカーを順にたどり、画像データ (SOS) より後ろにある EOI を探す。
 *
 * ヘッダ部は長さで読み飛ばすため、APP1 に埋め込まれたサムネイルの EOI は拾わない。
 * 画像データの中では FF の後に必ず 00 か再開マーカーが来るので、
 * SOS より後ろに `FF D9` があれば、本体の EOI まで届いている。
 */
async function checkJpeg(r: Reader): Promise<Problem> {
  const missing = "JPEG の終わりの印 (EOI) が無い";
  let mpf: Mpf | null = null;
  let pos = 2;
  for (let i = 0; i < MAX_STEPS; i++) {
    const head = await r.read(pos, 4);
    if (head.length < 2) return missing;
    if (head[0] !== 0xff || head[1] === 0) {
      // マーカーの位置がゼロなのは、大きさだけ確保されてここまで書かれた状態
      const from = head[0] === 0xff ? pos + 1 : pos;
      if (await r.zeroUntilEnd(from)) return missing;
      // 長さの欄が実際と少しずれた JPEG は、画像として開けるものが多い。
      // デコーダや exiftool と同じく次のマーカーを探し直す。
      // 近くに無ければ壊れたファイルであり、届いていないとは言えない
      const near = await r.read(pos, JPEG_RESYNC_BYTES);
      const skip = near.findIndex((b, k) =>
        b === 0xff && k + 1 < near.length && near[k + 1] !== 0 &&
        near[k + 1] !== 0xff
      );
      if (skip === -1) return null;
      pos += skip;
      continue;
    }
    const marker = head[1];
    if (marker === 0xff) { // 詰め物
      pos++;
      continue;
    }
    if (marker === 0xd9) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      pos += 2; // 長さを持たないマーカー
      continue;
    }
    if (head.length < 4) return missing;
    const length = viewOf(head).getUint16(2);
    if (length < 2) {
      return await r.zeroUntilEnd(pos + 2) ? missing : null;
    }
    pos += 2 + length;
    if (pos > r.size) return missing;
    if (marker === 0xe2 && mpf === null) {
      // pos は次のマーカーまで進んでいる。長さの欄は自分自身の 2 バイトを含む
      const payload = length - 2;
      mpf = await readMpf(r, pos - payload, payload);
    }
    if (marker === 0xda) {
      if (!await findEoi(r, pos)) return missing;
      return mpf === null ? null : await checkMpf(r, mpf, pos);
    }
  }
  return null;
}

interface MpfImage {
  /** ファイルの先頭からの位置。 */
  start: number;
  size: number;
}

/** MPF (Multi-Picture Format) の索引。本画像の後ろに付く画像の位置を持つ。 */
interface Mpf {
  /** 本画像の大きさ。読み方に確信が持てなければ 0。 */
  mainSize: number;
  /** 後ろに付く画像。読み方に確信が持てないものは含めない。 */
  others: MpfImage[];
}

const MP_ENTRY_BYTES = 16;

/** APP2 の中身 (`at` から `length` バイト) を MPF として読む。違えば null。 */
async function readMpf(
  r: Reader,
  at: number,
  length: number,
): Promise<Mpf | null> {
  // APP2 には大きな ICC プロファイルも入るため、識別子を見てから残りを読む
  if (latin1(await r.read(at, 4)) !== "MPF\0") return null;
  const base = at + 4; // 索引の中の位置は、すべてここからの相対
  const tiff = await r.read(base, length - 4);
  if (!isTiff(tiff)) return null;
  const le = tiff[0] === 0x49;
  const view = viewOf(tiff);
  const ifd = view.getUint32(4, le);
  if (ifd < 8 || ifd + 2 > tiff.length) return null;
  const fields = view.getUint16(ifd, le);
  if (ifd + 2 + fields * 12 > tiff.length) return null;

  let count = 0;
  let table = { at: 0, bytes: 0 };
  for (let i = 0; i < fields; i++) {
    const e = ifd + 2 + i * 12;
    const tag = view.getUint16(e, le);
    const n = view.getUint32(e + 4, le);
    const value = view.getUint32(e + 8, le);
    if (tag === 0xb001) count = value;
    if (tag === 0xb002) table = { at: value, bytes: n };
  }
  // 件数と表の長さが食い違う、または表が APP2 に収まらないなら読み方が違う
  if (count < 2 || table.bytes !== count * MP_ENTRY_BYTES) return null;
  if (table.at < 8 || table.at + table.bytes > tiff.length) return null;

  const mpf: Mpf = { mainSize: 0, others: [] };
  for (let i = 0; i < count; i++) {
    const e = table.at + i * MP_ENTRY_BYTES;
    const size = view.getUint32(e + 4, le);
    const offset = view.getUint32(e + 8, le);
    // 符号付きで負になる値は、JPEG の大きさや位置としてあり得ない
    if (size === 0 || size > 0x7fffffff || offset > 0x7fffffff) continue;
    if (i === 0) {
      if (offset === 0) mpf.mainSize = size;
    } else if (offset !== 0) {
      mpf.others.push({ start: base + offset, size });
    }
  }
  return mpf;
}

/**
 * 本画像の後ろに付く画像 (プレビュー等) が、終わりまで届いているか。
 * `scanStart` は本画像の画像データの先頭。
 *
 * 編集ソフトが後ろの画像を落としたり本画像を書き直したりして、索引だけが
 * 古いまま残ることがある。範囲がファイルを超えているだけでは決めず、
 * 索引が今の中身と合っていることを確かめてから「届いていない」とする。
 */
async function checkMpf(
  r: Reader,
  { mainSize, others }: Mpf,
  scanStart: number,
): Promise<Problem> {
  const images = others.filter((o) => o.start > scanStart);
  if (!images.some((o) => o.start + o.size > r.size)) return null;
  const cut = "JPEG の後ろに付く画像 (MPF) がファイルの終わりを超えている";

  // 画像データの中に SOI は現れないため、索引の位置に SOI があれば、
  // 本画像の後ろに索引どおりの画像が届き始めている
  const arrived = images.filter((o) => o.start < r.size);
  for (const { start } of arrived) {
    const soi = await r.read(start, 2);
    if (soi[0] !== 0xff || (soi.length > 1 && soi[1] !== 0xd8)) return null;
  }
  if (arrived.length > 0) return cut;

  // 後ろの画像がまだ 1 枚も始まっていない。本画像の EOI でちょうど終わるなら、
  // 後ろの画像を落とした正常なファイルとみなす
  if (mainSize <= scanStart || mainSize >= r.size) return null;
  return hasEoi(await r.read(mainSize - 2, 2)) ? cut : null;
}

/** SOS より後ろに EOI があるか。上限まで探しても決まらなければ「ある」とする。 */
async function findEoi(r: Reader, start: number): Promise<boolean> {
  // ほとんどの JPEG は EOI で終わる。末尾だけで済めば全体を読まずに済む
  const tail = Math.max(start, r.size - TAIL_BYTES);
  if (hasEoi(await r.read(tail, TAIL_BYTES))) return true;
  // モーションフォトの動画のように、大きなデータが後ろに付く場合は前から探す。
  // 本体の EOI で止まるため、後ろのデータは読まない
  for (let pos = start; pos < tail; pos += SCAN_CHUNK_BYTES) {
    if (pos - start >= JPEG_SCAN_LIMIT_BYTES) return true;
    // 境目をまたぐ EOI を見落とさないよう 1 バイト重ねる
    if (hasEoi(await r.read(pos, SCAN_CHUNK_BYTES + 1))) return true;
  }
  return false;
}

// -------------------------------------------------- ISO BMFF (MP4 / HEIC 等)

/**
 * 最上位に現れる箱の種類。大きさがファイルを超えていても、知らない種類なら
 * 箱ではなく後ろに付いた独自データかもしれないため、判断に使わない。
 */
const BOX_TYPES = new Set(
  ("ftyp styp moov mdat moof mfra free skip wide uuid meta udta sidx ssix " +
    "prft emsg pnot idat mpvd").split(" "),
);

/** ftyp を持たない古い QuickTime の先頭に来る箱。 */
const LEGACY_FIRST_BOXES = new Set(["moov", "mdat", "wide", "free", "skip"]);

/** moov が必須の動画と言い切れるブランド。静止画や知らないものは含めない。 */
const MOVIE_BRAND =
  /^(qt {2}|iso[m2-9]|mp4[12]|avc1|hvc1|M4V[ HP]|MSNV|XAVC|3g[p2].|dash|f4v )$/;

function isBmff(head: Uint8Array): boolean {
  if (head.length < 8) return false;
  const type = latin1(head.subarray(4, 8));
  if (type === "ftyp") return true;
  // 「The free ...」のような文章を箱と取り違えないよう、
  // 大きさの欄まで文字として読めるものは除く
  const text = head.subarray(0, 4).every((b) => b >= 0x20 && b < 0x7f);
  return !text && LEGACY_FIRST_BOXES.has(type);
}

async function checkBmff(r: Reader): Promise<Problem> {
  let movie = true;
  let hasMoov = false;
  let hasData = false;
  /** 箱として読めなくなった、または終わりに着いたときの判断。 */
  const noMoov = (): Problem => movie && !hasMoov ? "動画に moov が無い" : null;

  let pos = 0;
  for (let i = 0; i < MAX_STEPS; i++) {
    const head = await r.read(pos, 16);
    if (head.length < 8) return noMoov();
    const view = viewOf(head);
    const type = latin1(head.subarray(4, 8));

    if (view.getUint32(0) === 0 && view.getUint32(4) === 0) {
      // 箱の見出しがゼロ。中身より前なら、まだ書かれていない領域に当たっている。
      // 中身より後ろなら、箱の形をしていない詰め物かもしれない
      if (!hasData && await r.zeroUntilEnd(pos)) {
        return "箱の見出しがまだ書かれていない";
      }
      return noMoov();
    }
    if (!BOX_TYPES.has(type)) return noMoov();

    if (i === 0 && type === "ftyp") {
      movie = MOVIE_BRAND.test(latin1(head.subarray(8, 12)));
    }
    if (type === "moov") hasMoov = true;
    if (type === "mdat" || type === "moof") hasData = true;

    let size = view.getUint32(0);
    if (size === 0) return noMoov(); // ファイルの終わりまで続く箱
    let min = 8;
    if (size === 1) {
      if (head.length < 16) return `${type} の見出しが途中で切れている`;
      size = Number(view.getBigUint64(8));
      min = 16;
    }
    if (size < min) return noMoov();
    pos += size;
    if (pos > r.size) return `${type} がファイルの終わりを超えている`;
    if (pos === r.size) return noMoov();
  }
  return null;
}

// ------------------------------------------------------------- RAW (TIFF 系)

const isTiff = (h: Uint8Array): boolean =>
  h.length >= 8 &&
  ((h[0] === 0x49 && h[1] === 0x49 && h[2] === 42 && h[3] === 0) ||
    (h[0] === 0x4d && h[1] === 0x4d && h[2] === 0 && h[3] === 42));

/** 画像データの位置と長さを表すタグの組。 */
const RANGE_TAGS: readonly [number, number][] = [
  [0x111, 0x117], // ストリップ
  [0x144, 0x145], // タイル
  [0x201, 0x202], // 埋め込み JPEG
];
const SUB_IFDS = 0x14a;
/** 1 つのタグが持つ値の上限。超えるものは読まず、判断にも使わない。 */
const MAX_VALUES = 65_536;

/** IFD として自然な並びか (タグが昇順で、値の型が仕様の範囲にある)。 */
function looksLikeIfd(view: DataView, count: number, le: boolean): boolean {
  let prev = -1;
  for (let i = 0; i < count; i++) {
    const tag = view.getUint16(i * 12, le);
    const type = view.getUint16(i * 12 + 2, le);
    if (tag < prev || type < 1 || type > 13) return false;
    prev = tag;
  }
  return true;
}

async function checkTiff(r: Reader): Promise<Problem> {
  const head = await r.read(0, 8);
  const le = head[0] === 0x49;
  const beyond = "RAW の画像データがファイルの終わりを超えている";
  /**
   * known: 位置が確かか。「次の IFD」の欄にはごみが入ることがあるため、
   * その先が IFD として読めると確かめるまでは判断に使わない
   * (CR2 は撮像データをこの先に持つので、無視もできない)。
   */
  const queue = [{ at: viewOf(head).getUint32(4, le), known: true }];
  const visited = new Set<number>();

  while (queue.length > 0 && visited.size < 100) {
    const { at, known } = queue.shift()!;
    if (at < 8 || at === 0xffffffff || visited.has(at)) continue;
    visited.add(at);
    const countBytes = await r.read(at, 2);
    if (countBytes.length < 2) {
      if (known) return beyond;
      continue;
    }
    const count = viewOf(countBytes).getUint16(0, le);
    if (count === 0) {
      if (known && await r.zeroUntilEnd(at)) {
        return "RAW の見出しがまだ書かれていない";
      }
      continue;
    }
    if (count > 1000) continue;
    const table = await r.read(at + 2, count * 12 + 4);
    if (table.length < count * 12) {
      if (known) return beyond;
      continue;
    }

    const view = viewOf(table);
    if (!known && !looksLikeIfd(view, count, le)) continue;
    const values = new Map<number, number[]>();
    for (let i = 0; i < count; i++) {
      const e = i * 12;
      const tag = view.getUint16(e, le);
      if (tag !== SUB_IFDS && !RANGE_TAGS.some((p) => p.includes(tag))) {
        continue;
      }
      const type = view.getUint16(e + 2, le);
      const n = view.getUint32(e + 4, le);
      const width = type === 3 ? 2 : type === 4 || type === 13 ? 4 : 0;
      if (width === 0 || n === 0 || n > MAX_VALUES) continue;
      let data = table.subarray(e + 8, e + 12);
      if (n * width > 4) {
        data = await r.read(view.getUint32(e + 8, le), n * width);
        if (data.length < n * width) return beyond;
      }
      const dv = viewOf(data);
      values.set(
        tag,
        Array.from(
          { length: n },
          (_, k) =>
            width === 2 ? dv.getUint16(k * 2, le) : dv.getUint32(k * 4, le),
        ),
      );
    }

    for (const [offsetTag, lengthTag] of RANGE_TAGS) {
      const offsets = values.get(offsetTag) ?? [];
      const lengths = values.get(lengthTag) ?? [];
      // 対応が取れない組は読み方が違うので使わない
      if (offsets.length !== lengths.length) continue;
      for (let k = 0; k < offsets.length; k++) {
        // 0 と 0xFFFFFFFF は、位置や長さとして意味を持たない値
        if (offsets[k] === 0 || offsets[k] === 0xffffffff) continue;
        if (lengths[k] === 0 || lengths[k] === 0xffffffff) continue;
        if (offsets[k] + lengths[k] > r.size) return beyond;
      }
    }
    for (const sub of values.get(SUB_IFDS) ?? []) {
      queue.push({ at: sub, known: true });
    }
    if (table.length === count * 12 + 4) {
      queue.push({ at: view.getUint32(count * 12, le), known: false });
    }
  }
  return null;
}

const RAF_MAGIC = "FUJIFILMCCD-RAW ";

/** RAF の見出しは、プレビュー・メタデータ・撮像データの位置と長さを順に持つ。 */
async function checkRaf(r: Reader): Promise<Problem> {
  const RANGES_AT = 84;
  const table = await r.read(RANGES_AT, 24);
  if (table.length < 24) return "RAF の見出しが途中で切れている";
  const view = viewOf(table);
  for (let i = 0; i < 24; i += 8) {
    const offset = view.getUint32(i);
    const length = view.getUint32(i + 4);
    if (offset !== 0 && length !== 0 && offset + length > r.size) {
      return "RAF のデータがファイルの終わりを超えている";
    }
  }
  return null;
}

// ------------------------------------------------------------------ 入口

async function checkStructure(r: Reader): Promise<Problem> {
  const head = await r.read(0, 16);
  // 拡張子ではなく中身で見分ける。名前と中身が食い違うファイルがあるため
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return await checkJpeg(r);
  }
  if (isBmff(head)) return await checkBmff(r);
  if (latin1(head) === RAF_MAGIC) return await checkRaf(r);
  if (isTiff(head)) return await checkTiff(r);
  return null;
}

/** ファイルが終わりまで届いているかを調べる。読めなければ complete とする。 */
export async function inspectIntegrity(
  path: string,
  size: number,
): Promise<IntegrityResult> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(path, { read: true });
  } catch {
    // 読めないファイルを待っても解決しない。整理の経路でエラーとして記録させる
    return { state: "complete", reason: "", bytesRead: 0 };
  }
  const r = new Reader(file, size);
  try {
    const problem = await checkStructure(r);
    if (problem !== null) {
      return { state: "incomplete", reason: problem, bytesRead: r.bytesRead };
    }
    if (size >= TAIL_BYTES && await r.zeroTail()) {
      return {
        state: "zero_tail",
        reason: "末尾がゼロで埋まっている",
        bytesRead: r.bytesRead,
      };
    }
  } catch {
    // 読み込みの失敗を理由に止めない
  } finally {
    file.close();
  }
  return { state: "complete", reason: "", bytesRead: r.bytesRead };
}
