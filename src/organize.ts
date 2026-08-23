import { dirname, join } from "jsr:@std/path@^1";
import type { ExifResult, Timestamp } from "./exif.ts";
import type { Config } from "./config.ts";
import { log } from "./log.ts";

export type Outcome =
  | "archived" /** 正常に整理された */
  | "duplicate" /** 移動先に同名かつ内容も同一のファイルが既にあった */
  | "conflict" /** 移動先に同名だが内容が異なるファイルがあった */
  | "no_date" /** 撮影日時を読み取れなかった */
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
 * Google Photos や「みてね」からの書き出しは既に `日時_ハッシュ` という
 * 名前になっているため、そのまま日時を足すと二重になる。
 * さらに、整理済みのファイルを再投入すると名前が伸び続け、
 * 移動先が変わってしまうため重複として検知できなくなる。
 * 繰り返し剥がすことで、何度投入しても同じ名前に収束させる。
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
 * 誤って写真側に入る方が影響が小さい)。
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
 * 既存フォルダには触らない (共有フォルダのルートの設定を壊さないため)。
 */
export async function ensureDirWithMode(
  dir: string,
  mode: number,
): Promise<void> {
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

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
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
      const na = await fa.read(ba);
      const nb = await fb.read(bb);
      if (na === null || nb === null) return na === nb;
      if (na !== nb) return false; // 通常は起きない (サイズ一致済み)
      for (let i = 0; i < na; i++) {
        if (ba[i] !== bb[i]) return false;
      }
    }
  } finally {
    fa.close();
    fb.close();
  }
}

/** 退避先で名前が衝突しないよう連番を付ける。 */
async function uniquePath(dir: string, name: string): Promise<string> {
  const { base, ext } = splitName(name);
  for (let i = 0; i < 10_000; i++) {
    const candidate = i === 0
      ? join(dir, name)
      : join(dir, ext ? `${base}_${i}.${ext}` : `${base}_${i}`);
    if (!await exists(candidate)) return candidate;
  }
  throw new Error(`退避先の名前を確定できなかった: ${join(dir, name)}`);
}

/**
 * ファイルを移動する。同一ファイルシステム内なら rename で瞬時に終わる。
 * ボリュームをまたぐ場合はコピーしてから元を削除する。
 * 移動先に一時ファイル名で置いてから rename するため、
 * 途中で中断しても不完全なファイルが最終的な名前で残らない。
 */
async function move(src: string, dst: string, dirMode: number): Promise<void> {
  await ensureDirWithMode(dirname(dst), dirMode);
  try {
    await Deno.rename(src, dst);
    return;
  } catch (renameError) {
    const part = `${dst}.part`;
    try {
      await Deno.copyFile(src, part);
      await Deno.rename(part, dst);
      await Deno.remove(src);
    } catch (copyError) {
      await Deno.remove(part).catch(() => {});
      throw new Error(
        `移動に失敗 (rename: ${renameError}; copy: ${copyError})`,
      );
    }
  }
}

/** 撮影日時が読めなかったファイルなどを `_Unsorted` の指定サブフォルダへ退避する。 */
async function quarantine(
  cfg: Config,
  src: string,
  category: string,
  outcome: Outcome,
  detail?: string,
): Promise<Action> {
  const dir = join(cfg.unsorted, category);
  const dst = await uniquePath(dir, src.split("/").pop()!);
  if (!cfg.dryRun) await move(src, dst, cfg.dirMode);
  return { source: src, outcome, destination: dst, detail };
}

/**
 * 1 ファイルを整理する。いかなる経路でもファイルを失わないことを最優先とし、
 * 判断できないものは削除せず `_Unsorted` に退避する。
 */
export async function organizeOne(
  cfg: Config,
  result: ExifResult,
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

  if (!await exists(dst)) {
    if (!cfg.dryRun) await move(src, dst, cfg.dirMode);
    return {
      source: src,
      outcome: "archived",
      destination: dst,
      detail: result.source ?? undefined,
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
