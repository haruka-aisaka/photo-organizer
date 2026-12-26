import { join } from "@std/path";
import type { Config } from "../src/config.ts";

export const FIXTURE_JPEG = "/app/test/fixtures/tiny.jpg";
export const FIXTURE_MP4 = "/app/test/fixtures/tiny.mp4";
/** moov アトムが mdat の後ろにある MP4。-fast2 の退行検知に使う。 */
export const FIXTURE_MP4_MOOV_END = "/app/test/fixtures/tiny_moov_end.mp4";

export interface Workspace {
  root: string;
  inbox: string;
  archive: string;
  unsorted: string;
  cfg: Config;
}

export async function makeWorkspace(
  overrides: Partial<Config> = {},
): Promise<Workspace> {
  const root = await Deno.makeTempDir({ prefix: "photorg_" });
  const archive = overrides.archive ?? root;
  const inbox = join(root, "_Inbox");
  const unsorted = join(archive, "_Unsorted");
  await Deno.mkdir(inbox, { recursive: true });
  const cfg: Config = {
    inbox,
    archive,
    unsorted,
    stableSeconds: 0,
    closeStableSeconds: 30,
    handleCheck: "auto",
    unwrittenTimeoutHours: 24,
    integrityCheck: "on",
    incompleteTimeoutHours: 24,
    zeroTailSeconds: 600,
    batchSize: 200,
    duplicatePolicy: "quarantine",
    dryRun: false,
    runOnce: true,
    pollIntervalMs: 60_000,
    logEach: true,
    photoSubdir: "Photo",
    movieSubdir: "Movie",
    dirMode: 0o775,
    ...overrides,
  };
  return { root, inbox, archive, unsorted, cfg };
}

async function exiftool(args: string[]): Promise<void> {
  const { code, stderr } = await new Deno.Command("exiftool", {
    args,
    stdout: "null",
    stderr: "piped",
  }).output();
  if (code !== 0) {
    throw new Error(`exiftool 失敗: ${new TextDecoder().decode(stderr)}`);
  }
}

/** 指定した撮影日時 (DateTimeOriginal) を持つ JPEG を作る。 */
export async function makeJpeg(
  dir: string,
  name: string,
  date: string,
  padBytes = 0,
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  const path = join(dir, name);
  // exiftool は中身と拡張子が食い違うファイルへの書き込みを拒否する
  // (例: JPEG の中身で名前が .ARW)。一旦 .jpg として書き、後で改名する。
  const stamped = join(dir, ".__stamp.jpg");
  await Deno.copyFile(FIXTURE_JPEG, stamped);
  await exiftool(["-overwrite_original", `-DateTimeOriginal=${date}`, stamped]);
  await Deno.rename(stamped, path);
  if (padBytes > 0) {
    // 内容だけを変えたい場合や、巨大ファイルを模したい場合に末尾を埋める
    const f = await Deno.open(path, { append: true, write: true });
    const chunk = new Uint8Array(1024 * 1024);
    let left = padBytes;
    while (left > 0) {
      const n = Math.min(left, chunk.length);
      await f.write(chunk.subarray(0, n));
      left -= n;
    }
    f.close();
  }
  return path;
}

/**
 * 指定した CreateDate を持つ MP4 を作る。
 * QuickTime の日時は仕様上 UTC なので、ここでは UTC 値をそのまま書き込む。
 * 読み出し側が JST に変換することを検証するため、意図的に変換せずに書く。
 */
export async function makeMp4(
  dir: string,
  name: string,
  utcDate: string,
  /** moov アトムが mdat の後ろにあるフィクスチャを使う。 */
  variant: "moovFront" | "moovEnd" = "moovFront",
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await Deno.copyFile(
    variant === "moovEnd" ? FIXTURE_MP4_MOOV_END : FIXTURE_MP4,
    path,
  );
  await exiftool([
    "-overwrite_original",
    "-api",
    "QuickTimeUTC=0",
    `-QuickTime:CreateDate=${utcDate}`,
    path,
  ]);
  return path;
}

/** EXIF を持たないファイルを作る。 */
export async function makeGarbage(
  dir: string,
  name: string,
  content = "これは画像ではありません",
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await Deno.writeTextFile(path, content);
  return path;
}

/** ルート以下の全ファイルを相対パスの昇順で返す。 */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    let entries: Deno.DirEntry[];
    try {
      entries = [...Deno.readDirSync(dir)];
    } catch {
      return;
    }
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory) walk(join(dir, e.name), rel);
      else out.push(rel);
    }
  };
  walk(root, "");
  return out.sort();
}

/** ルート以下のディレクトリを相対パスの昇順で返す。 */
export function listDirs(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isDirectory) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      out.push(rel);
      walk(join(dir, e.name), rel);
    }
  };
  walk(root, "");
  return out.sort();
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 中身が未転送のファイル (ガワ) を作る。
 * `size` が 0 なら 0 バイト、それ以外ならサイズだけ確保した中身ゼロのファイル
 * (事前確保型の SMB クライアントが作るもの) になる。
 */
export async function makeShell(
  dir: string,
  name: string,
  size = 0,
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  const path = join(dir, name);
  const f = await Deno.open(path, { write: true, create: true });
  if (size > 0) await f.truncate(size);
  f.close();
  return path;
}

/** ガワに中身を書き込む (後から転送されてくる状況の再現)。サイズは中身に合わせる。 */
export async function fillShell(shell: string, content: string): Promise<void> {
  const bytes = await Deno.readFile(content);
  await Deno.writeFile(shell, bytes);
}

// ------------------------------------ 途中までのファイルを作るための部品

export const ascii = (s: string) => new TextEncoder().encode(s);

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** ビッグエンディアンの整数列。 */
export const u32 = (...values: number[]) =>
  concat(...values.map((v) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v);
    return b;
  }));
export const u16 = (...values: number[]) =>
  concat(...values.map((v) => new Uint8Array([v >> 8, v & 0xff])));

/** ISO BMFF の箱。 */
export const box = (type: string, ...payload: Uint8Array[]) => {
  const body = concat(...payload);
  return concat(u32(8 + body.length), ascii(type), body);
};

/** ゼロでも 0xFF でもない値で埋めた、画像データの代わり。 */
export const filler = (n: number) => new Uint8Array(n).fill(0x55);

/** 画像データを `scanBytes` だけ増やした、妥当な終わりを持つ JPEG を作る。 */
export async function makeLargeJpeg(
  dir: string,
  name: string,
  date: string,
  scanBytes: number,
): Promise<string> {
  const path = await makeJpeg(dir, name, date);
  const bytes = await Deno.readFile(path);
  const eoi = bytes.length - 2;
  if (bytes[eoi] !== 0xff || bytes[eoi + 1] !== 0xd9) {
    throw new Error("フィクスチャの JPEG が EOI で終わっていない");
  }
  await Deno.writeFile(
    path,
    concat(bytes.subarray(0, eoi), filler(scanBytes), bytes.subarray(eoi)),
  );
  return path;
}

/** MPF の索引に載せる 1 枚分。`at` は MPF の TIFF ヘッダからの相対位置。 */
export interface MpEntry {
  size: number;
  at: number;
}

/** MPF の APP2 の先頭から、位置の基準になる TIFF ヘッダまでの長さ。 */
export const MPF_BASE = 8;

/** 後ろに付く画像の索引 (MPF) を持つ APP2。`count` は索引が名乗る枚数。 */
export function mpfSegment(
  entries: MpEntry[],
  { le = true, count = entries.length } = {},
): Uint8Array<ArrayBuffer> {
  const ENTRIES_AT = 50;
  const tiff = new Uint8Array(ENTRIES_AT + entries.length * 16);
  const v = new DataView(tiff.buffer);
  const field = (
    i: number,
    tag: number,
    type: number,
    n: number,
    x: number,
  ) => {
    const at = 10 + i * 12;
    v.setUint16(at, tag, le);
    v.setUint16(at + 2, type, le);
    v.setUint32(at + 4, n, le);
    v.setUint32(at + 8, x, le);
  };
  tiff.set(ascii(le ? "II" : "MM"));
  v.setUint16(2, 42, le);
  v.setUint32(4, 8, le);
  v.setUint16(8, 3, le);
  field(0, 0xb000, 7, 4, 0);
  tiff.set(ascii("0100"), 18);
  field(1, 0xb001, 4, 1, count);
  field(2, 0xb002, 7, count * 16, ENTRIES_AT);
  entries.forEach(({ size, at }, i) => {
    v.setUint32(ENTRIES_AT + i * 16 + 4, size, le);
    v.setUint32(ENTRIES_AT + i * 16 + 8, at, le);
  });
  return concat(
    new Uint8Array([0xff, 0xe2]),
    u16(2 + 4 + tiff.length),
    ascii("MPF\0"),
    tiff,
  );
}

/**
 * JPEG の SOI の直後に MPF を差し込み、後ろにプレビュー画像を付ける。
 * カメラと同じく、本画像とプレビューの間に詰め物を挟む。
 */
export function withMpf(
  jpeg: Uint8Array,
  previews: Uint8Array[],
  { le = true, padding = 10 } = {},
): { bytes: Uint8Array<ArrayBuffer>; mainEnd: number } {
  const segmentLength = mpfSegment(
    Array.from({ length: previews.length + 1 }, () => ({ size: 0, at: 0 })),
  ).length;
  const mainEnd = jpeg.length + segmentLength;
  const entries: MpEntry[] = [{ size: mainEnd, at: 0 }];
  const tail: Uint8Array[] = [];
  let at = mainEnd;
  for (const p of previews) {
    at += padding;
    entries.push({ size: p.length, at: at - 2 - MPF_BASE });
    tail.push(new Uint8Array(padding), p);
    at += p.length;
  }
  const bytes = concat(
    jpeg.subarray(0, 2),
    mpfSegment(entries, { le }),
    jpeg.subarray(2),
    ...tail,
  );
  return { bytes, mainEnd };
}

/** 末尾の mdat を `extra` だけ増やした MP4 を作る (moov は先頭側)。 */
export async function makeLargeMp4(
  dir: string,
  name: string,
  utcDate: string,
  extra: number,
): Promise<string> {
  const path = await makeMp4(dir, name, utcDate);
  const bytes = await Deno.readFile(path);
  const view = new DataView(bytes.buffer);
  let at = 0;
  let last = 0;
  while (at < bytes.length) {
    last = at;
    at += view.getUint32(at);
  }
  const type = new TextDecoder().decode(bytes.subarray(last + 4, last + 8));
  if (type !== "mdat") throw new Error(`末尾の箱が mdat ではない: ${type}`);
  view.setUint32(last, view.getUint32(last) + extra);
  await Deno.writeFile(path, concat(bytes, filler(extra)));
  return path;
}

/** 撮影日時と 1 本のストリップを持つ TIFF (ARW / DNG などの骨格)。 */
export function tiffBytes(
  date: string,
  strip: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const EXIF_IFD = 74;
  const DATE = 92;
  const STRIP = 112;
  const head = new Uint8Array(STRIP);
  const v = new DataView(head.buffer);
  const entry = (
    at: number,
    tag: number,
    type: number,
    n: number,
    x: number,
  ) => {
    v.setUint16(at, tag, true);
    v.setUint16(at + 2, type, true);
    v.setUint32(at + 4, n, true);
    v.setUint32(at + 8, x, true);
  };
  head.set(ascii("II*\0"));
  v.setUint32(4, 8, true);
  v.setUint16(8, 5, true);
  entry(10, 0x100, 4, 1, 16);
  entry(22, 0x101, 4, 1, 16);
  entry(34, 0x111, 4, 1, STRIP);
  entry(46, 0x117, 4, 1, strip.length);
  entry(58, 0x8769, 4, 1, EXIF_IFD);
  v.setUint16(EXIF_IFD, 1, true);
  entry(EXIF_IFD + 2, 0x9003, 2, 20, DATE);
  head.set(ascii(date), DATE);
  return concat(head, strip);
}

export async function makeTiffRaw(
  dir: string,
  name: string,
  date: string,
  stripBytes = 100_000,
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await Deno.writeFile(path, tiffBytes(date, filler(stripBytes)));
  return path;
}

/** 日時を持つ JPEG プレビューと、末尾に CFA (撮像データ) を持つ RAF。 */
export async function makeRaf(
  dir: string,
  name: string,
  date: string,
  cfaBytes = 100_000,
): Promise<string> {
  const path = await makeJpeg(dir, name, date);
  const jpeg = await Deno.readFile(path);
  const JPEG = 148;
  const meta = u32(0); // 項目が 0 個のメタデータ
  const metaAt = JPEG + jpeg.length;
  const cfaAt = metaAt + meta.length;
  const head = new Uint8Array(JPEG);
  head.set(ascii("FUJIFILMCCD-RAW 0201FF129502X100"));
  head.set(
    u32(JPEG, jpeg.length, metaAt, meta.length, cfaAt, cfaBytes),
    84,
  );
  await Deno.writeFile(path, concat(head, jpeg, meta, filler(cfaBytes)));
  return path;
}

/** Exif 項目を持つ最小の HEIC。画像データは mdat の後ろ側に置く。 */
export async function makeHeic(
  dir: string,
  name: string,
  date: string,
  imageBytes = 1000,
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  const NUL = new Uint8Array(1);
  const exif = concat(
    u32(6),
    ascii("Exif\0\0"),
    tiffBytes(date, new Uint8Array(0)),
  );
  const ftyp = box("ftyp", ascii("heic"), u32(0), ascii("mif1heic"));
  const infe = (id: number, type: string) =>
    box("infe", u32(0x02000000), u16(id, 0), ascii(type), NUL);
  const meta = (dataAt: number) =>
    box(
      "meta",
      u32(0),
      box("hdlr", u32(0, 0), ascii("pict"), u32(0, 0, 0), NUL),
      box("pitm", u32(0), u16(1)),
      box("iinf", u32(0), u16(2), infe(1, "hvc1"), infe(2, "Exif")),
      box("iref", u32(0), box("cdsc", u16(2, 1, 1))),
      box(
        "iloc",
        u32(0),
        new Uint8Array([0x44, 0x00]),
        u16(2),
        u16(1, 0, 1),
        u32(dataAt + exif.length, imageBytes),
        u16(2, 0, 1),
        u32(dataAt, exif.length),
      ),
    );
  const dataAt = ftyp.length + meta(0).length + 8;
  const path = join(dir, name);
  await Deno.writeFile(
    path,
    concat(ftyp, meta(dataAt), box("mdat", exif, filler(imageBytes))),
  );
  return path;
}

/** 先頭 `keep` バイトだけ届いた状態にする。戻り値は完全な中身。 */
export async function truncateTo(
  path: string,
  keep: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const full = await Deno.readFile(path);
  await Deno.writeFile(path, full.subarray(0, keep));
  return full;
}

/** 大きさだけ先に確保し、先頭 `keep` バイトまで書いた状態にする。 */
export async function preallocateTo(
  path: string,
  keep: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const full = await Deno.readFile(path);
  await Deno.writeFile(path, full.slice().fill(0, keep));
  return full;
}

/** 実行中の console.log の出力を集める。 */
export async function captureLog(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines;
}
