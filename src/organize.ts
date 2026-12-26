import { dirname, isAbsolute, join } from "@std/path";
import type { ExifResult, Timestamp } from "./exif.ts";
import type { Config } from "./config.ts";
import { log } from "./log.ts";

export type Outcome =
  | "archived" /** 正常に整理された */
  | "source_left" /** 移動先には置けたが原本を消せなかった */
  | "duplicate" /** 移動先に同名かつ内容も同一のファイルが既にあった */
  | "conflict" /** 移動先に同名だが内容が異なるファイルがあった */
  | "no_date" /** 撮影日時を読み取れなかった */
  | "empty" /** 中身が未転送のまま (ガワ) 取り残された */
  | "incomplete" /** 途中までしか届かないまま取り残された */
  | "error"; /** 移動処理そのものが失敗した */

export interface Action {
  source: string;
  outcome: Outcome;
  destination: string | null;
  detail?: string;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** ファイル名を拡張子なしの本体と、小文字化した拡張子に分割する。 */
export function splitName(name: string): { base: string; ext: string } {
  const dot = name.lastIndexOf(".");
  // 先頭のドットは隠しファイルの印であり拡張子の区切りではない
  if (dot <= 0) return { base: name, ext: "" };
  return { base: name.slice(0, dot), ext: name.slice(dot + 1).toLowerCase() };
}

/**
 * 先頭に付いた `YYYYMMDD_HHMMSS_` を、無くなるまで取り除く。
 *
 * 写真共有サービスからの書き出しは既に `日時_ハッシュ` という名前になっており、
 * そのまま日時を足すと二重になる。さらに整理済みのファイルを再投入すると
 * 名前が伸びて移動先が変わり、重複として検知できなくなる。
 * 繰り返し取り除くことで、何度投入しても同じ名前に収束する。
 *
 * 日付として妥当な値だけを対象にし、単なる数字の羅列は剥がさない。
 * 剥がした結果が空になる場合は剥がさない。
 */
const LEADING_STAMP =
  /^\d{4}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])_(?:[01]\d|2[0-3])[0-5]\d[0-5]\d_(.+)$/;

export function stripLeadingStamps(base: string): string {
  let out = base;
  for (let i = 0; i < 100; i++) {
    const m = out.match(LEADING_STAMP);
    if (!m) break;
    const rest = m[1];
    if (rest.trim() === "") break; // 剥がすと中身が無くなるなら残す
    out = rest;
  }
  return out;
}

/** 静止画と動画のどちらとして扱うか。 */
export type MediaKind = "photo" | "movie";

/**
 * MIME タイプから種別を判定する。
 * 判定できない場合は静止画として扱う (動画の方が数が少なく、
 * 誤って静止画側に入る方が影響が小さい)。
 */
export function mediaKind(mimeType: string | null): MediaKind {
  return mimeType?.startsWith("video/") ? "movie" : "photo";
}

/**
 * 整理後の相対パスを組み立てる。
 * `種別/年/年-月/撮影日時_元のファイル名.拡張子`
 *
 * 元のファイル名 (カメラの連番) を含めるのは、秒単位まで同一になる連写を
 * 区別するため。自動連番を使わないことで、同じ写真が常に同じパスに決まり
 * 再投入しても重複が増えない (冪等性)。
 *
 * `subdir` が空文字なら種別のフォルダを挟まず、年フォルダを直下に置く。
 */
export function targetRelPath(
  ts: Timestamp,
  originalName: string,
  subdir = "",
): string {
  const { base, ext } = splitName(originalName);
  const cleaned = stripLeadingStamps(base);
  const stamp = `${ts.year}${pad(ts.month)}${pad(ts.day)}_` +
    `${pad(ts.hour)}${pad(ts.minute)}${pad(ts.second)}`;
  const name = ext ? `${stamp}_${cleaned}.${ext}` : `${stamp}_${cleaned}`;
  const dated = join(String(ts.year), `${ts.year}-${pad(ts.month)}`, name);
  return subdir ? join(subdir, dated) : dated;
}

/**
 * フォルダを作りつつ、新規作成したものだけに指定パーミッションを与える。
 * mkdir のモード指定は umask に削られるため chmod で明示する。
 * 既存フォルダには触らない (利用者が用意したフォルダの設定を壊さないため)。
 */
export async function ensureDirWithMode(
  dir: string,
  mode: number,
): Promise<void> {
  if (!isAbsolute(dir)) {
    // 相対パスを渡すとファイルシステムのルート直下に作ってしまう
    throw new Error(`フォルダのパスは絶対パスで指定する必要があります: ${dir}`);
  }
  const parts = dir.split("/");
  let cur = "";
  for (const part of parts) {
    if (part === "") continue;
    cur = `${cur}/${part}`;
    try {
      await Deno.mkdir(cur);
      await Deno.chmod(cur, mode);
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
    }
  }
}

async function lstatOrNull(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.lstat(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
}

/**
 * ファイルから指定した長さを読み切る。
 *
 * `read` は正規ファイルでも要求より少ないバイト数を返してよく、
 * ネットワークマウント上では実際に起きる。読み切らずに比較すると
 * 内容が同一でも「相違」と誤判定してしまう。
 */
export async function readFull(
  file: Deno.FsFile,
  buf: Uint8Array,
): Promise<number> {
  let filled = 0;
  while (filled < buf.length) {
    const n = await file.read(buf.subarray(filled));
    if (n === null) break; // EOF
    if (n === 0) break;
    filled += n;
  }
  return filled;
}

/**
 * 2 つのファイルが完全に同一内容かを判定する。
 * ハッシュを取らず逐次比較するのは、100MB 超の RAW や動画でも
 * メモリ使用量を一定に保つため。
 */
export async function filesEqual(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([Deno.stat(a), Deno.stat(b)]);
  if (sa.size !== sb.size) return false;
  const fa = await Deno.open(a, { read: true });
  const fb = await Deno.open(b, { read: true });
  try {
    const ba = new Uint8Array(65536);
    const bb = new Uint8Array(65536);
    while (true) {
      const na = await readFull(fa, ba);
      const nb = await readFull(fb, bb);
      if (na !== nb) return false; // 読み切ったうえで長さが違えば内容も違う
      if (na === 0) return true; // 双方 EOF まで一致した
      for (let i = 0; i < na; i++) {
        if (ba[i] !== bb[i]) return false;
      }
    }
  } finally {
    fa.close();
    fb.close();
  }
}

/** 退避先で名前が衝突しないよう連番を付ける。拡張子の大小は変えない。 */
async function uniquePath(dir: string, name: string): Promise<string> {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : ""; // ドットを含む。大小はそのまま
  for (let i = 0; i < 10_000; i++) {
    const candidate = i === 0
      ? join(dir, name)
      : join(dir, `${base}_${i}${ext}`);
    if (await lstatOrNull(candidate) === null) return candidate;
  }
  throw new Error(`退避先の名前を確定できなかった: ${join(dir, name)}`);
}

export type MoveResult =
  | "moved" /** 移動できた */
  | "destination_exists" /** 移動先が既に存在した (何もしていない) */
  | "source_left"; /** 移動先には置けたが原本を消せなかった */

/**
 * 移動先が存在しないことを保証したうえでファイルを移動する。
 *
 * 存在チェックと作成を原子的に行うため、`rename` は使わない。
 * `rename(2)` は既存の移動先を無言で上書きするため、
 * チェックと実行の間に別プロセスが割り込むと写真が黙って消える。
 *
 * 1. `link` を試す。同一ファイルシステムなら実体をコピーせず、
 *    所有者・パーミッション・更新時刻がそのまま保たれる。
 *    移動先が既にあれば `AlreadyExists` で失敗する (原子的)。
 * 2. `link` が使えない場合 (ファイルシステムをまたぐ、hardlink 非対応) は
 *    排他作成でコピーする。こちらも移動先が既にあれば失敗する。
 *    コピーでは所有者と更新時刻が失われるため、明示的に復元する。
 */
export async function moveExclusive(
  src: string,
  dst: string,
  dirMode: number,
): Promise<MoveResult> {
  await ensureDirWithMode(dirname(dst), dirMode);

  const removeSource = async (): Promise<MoveResult> => {
    try {
      await Deno.remove(src);
      return "moved";
    } catch (e) {
      // 移動先には置けている。原本が残っていることを呼び出し元に伝える。
      log.error("移動先に置けたが原本を削除できなかった", {
        source: src,
        destination: dst,
        error: String(e),
      });
      return "source_left";
    }
  };

  try {
    await Deno.link(src, dst);
    return await removeSource();
  } catch (e) {
    if (e instanceof Deno.errors.AlreadyExists) return "destination_exists";
    // hardlink が使えない環境やファイルシステムをまたぐ場合はコピーに切り替える
  }

  const stat = await Deno.stat(src);
  let file: Deno.FsFile;
  try {
    // createNew は O_CREAT|O_EXCL 相当。既存なら AlreadyExists で失敗する
    file = await Deno.open(dst, { write: true, createNew: true });
  } catch (e) {
    if (e instanceof Deno.errors.AlreadyExists) return "destination_exists";
    throw e;
  }

  try {
    const input = await Deno.open(src, { read: true });
    try {
      await input.readable.pipeTo(file.writable, { preventClose: true });
    } finally {
      try {
        input.close();
      } catch { /* 既に閉じている場合は無視 */ }
    }
    await file.sync();
  } catch (e) {
    try {
      file.close();
    } catch { /* 無視 */ }
    // 中途半端な移動先を残さない
    await Deno.remove(dst).catch(() => {});
    throw e;
  }
  file.close();

  // コピーでは所有者と更新時刻が失われるため復元する。
  // 失敗しても写真自体は失われないので処理は続ける。
  try {
    if (stat.mode !== null) await Deno.chmod(dst, stat.mode & 0o7777);
  } catch (e) {
    log.warn("コピー先のパーミッションを復元できなかった", {
      destination: dst,
      error: String(e),
    });
  }
  try {
    await Deno.utime(dst, stat.atime ?? new Date(), stat.mtime ?? new Date());
  } catch (e) {
    log.warn("コピー先の更新時刻を復元できなかった", {
      destination: dst,
      error: String(e),
    });
  }
  if (stat.uid !== null && stat.gid !== null) {
    try {
      await Deno.chown(dst, stat.uid, stat.gid);
    } catch {
      // root でなければ失敗する。所有者が変わる旨は運用ガイドに記載している
    }
  }

  return await removeSource();
}

/** 判断できなかったファイルを `_Unsorted` の指定サブフォルダへ退避する。 */
async function quarantine(
  cfg: Config,
  src: string,
  category: string,
  outcome: Outcome,
  detail?: string,
): Promise<Action> {
  const dir = join(cfg.unsorted, category);
  const name = src.split("/").pop()!;
  if (cfg.dryRun) {
    return { source: src, outcome, destination: join(dir, name), detail };
  }
  await ensureDirWithMode(dir, cfg.dirMode);
  const dst = await uniquePath(dir, name);
  const result = await moveExclusive(src, dst, cfg.dirMode);
  if (result === "source_left") {
    return { source: src, outcome: "source_left", destination: dst, detail };
  }
  if (result === "destination_exists") {
    // uniquePath 直後に埋まった場合。次の巡回で別名を取り直す
    return {
      source: src,
      outcome: "error",
      destination: null,
      detail: `退避先が同時に埋まった: ${dst}`,
    };
  }
  return { source: src, outcome, destination: dst, detail };
}

/**
 * 中身が未転送のまま取り残されたファイル (ガワ) を `_Unsorted/_empty` へ退避する。
 *
 * exiftool に渡しても日時は読めないが、`_no_date` (日時を読めなかった実ファイル。
 * 中身の確認が要る) と混ぜると、確認せずに消してよいものの区別がつかなくなる。
 */
export async function quarantineUnwritten(
  cfg: Config,
  src: string,
): Promise<Action> {
  return await quarantine(cfg, src, "_empty", "empty", "中身が未転送のまま");
}

/**
 * 途中までしか届いていないファイルを `_Unsorted/_incomplete` へ退避する。
 *
 * 途中まででも見られる写真や動画かもしれないので、確認せずに消してよい
 * `_empty` とは分ける。
 */
export async function quarantineIncomplete(
  cfg: Config,
  src: string,
  reason: string,
): Promise<Action> {
  return await quarantine(cfg, src, "_incomplete", "incomplete", reason);
}

/**
 * 1 ファイルを整理する。いかなる経路でもファイルを失わないことを最優先とし、
 * 判断できないものは削除せず `_Unsorted` に退避する。
 *
 * `reserved` は dry-run 時に「この巡回で既に割り当てた移動先」を記録するための集合。
 * 実際には移動しないため、これが無いと同じ移動先に向かう 2 件目以降の衝突を
 * 検出できず、事前確認が空振りする。
 */
export async function organizeOne(
  cfg: Config,
  result: ExifResult,
  reserved?: Set<string>,
): Promise<Action> {
  const src = result.path;
  const name = src.split("/").pop()!;

  if (!result.timestamp) {
    return await quarantine(
      cfg,
      src,
      "_no_date",
      "no_date",
      result.mimeType ?? "unknown",
    );
  }

  const subdir = mediaKind(result.mimeType) === "movie"
    ? cfg.movieSubdir
    : cfg.photoSubdir;
  const dst = join(cfg.archive, targetRelPath(result.timestamp, name, subdir));

  const existing = await lstatOrNull(dst);
  const takenInDryRun = cfg.dryRun && reserved?.has(dst);

  if (existing === null && !takenInDryRun) {
    if (cfg.dryRun) {
      reserved?.add(dst);
      return {
        source: src,
        outcome: "archived",
        destination: dst,
        detail: result.source ?? undefined,
      };
    }
    const moved = await moveExclusive(src, dst, cfg.dirMode);
    if (moved === "moved") {
      return {
        source: src,
        outcome: "archived",
        destination: dst,
        detail: result.source ?? undefined,
      };
    }
    if (moved === "source_left") {
      return {
        source: src,
        outcome: "source_left",
        destination: dst,
        detail: "移動先には置けたが原本が残っている",
      };
    }
    // 移動先が同時に埋まった。以下の衝突判定に落ちる
  }

  // 移動先がシンボリックリンクの場合は内容比較をしない。
  // リンク先と比較して「同一」と判断すると、原本を消してリンクだけが残る。
  if (existing?.isSymlink) {
    log.error("移動先がシンボリックリンクになっている", {
      source: src,
      existing: dst,
    });
    return await quarantine(
      cfg,
      src,
      "_conflicts",
      "conflict",
      `移動先がシンボリックリンク: ${dst}`,
    );
  }

  if (takenInDryRun) {
    // dry-run では実ファイルが無いため内容比較ができない。
    // 本番で衝突することだけを報告する。
    log.error("同じ移動先に複数のファイルが割り当てられた", {
      source: src,
      destination: dst,
    });
    return {
      source: src,
      outcome: "conflict",
      destination: null,
      detail: `この巡回で既に割り当て済み: ${dst}`,
    };
  }

  // 移動先に同名ファイルがある。内容が同一なら再投入なので取り込まない。
  if (await filesEqual(src, dst)) {
    if (cfg.duplicatePolicy === "delete") {
      if (!cfg.dryRun) await Deno.remove(src);
      return {
        source: src,
        outcome: "duplicate",
        destination: null,
        detail: `既存と同一: ${dst}`,
      };
    }
    return await quarantine(
      cfg,
      src,
      "_duplicates",
      "duplicate",
      `既存と同一: ${dst}`,
    );
  }

  // 同名だが内容が異なる。無言で上書きすると写真を失うため退避して報告する。
  log.error("同名で内容の異なるファイルを検出", { source: src, existing: dst });
  return await quarantine(
    cfg,
    src,
    "_conflicts",
    "conflict",
    `既存と内容が相違: ${dst}`,
  );
}
