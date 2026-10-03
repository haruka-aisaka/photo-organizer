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
