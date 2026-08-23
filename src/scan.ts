import { join } from "jsr:@std/path@^1";
import type { Config } from "./config.ts";
import { log } from "./log.ts";

/**
 * 無視するファイル・フォルダ名。
 * macOS / Windows / NAS が勝手に作るものを `_Unsorted` に溜め込まないため。
 */
const IGNORED_EXACT = new Set([
  "@eaDir", // Synology のメタデータ
  "@Recycle", // QNAP のゴミ箱
  "Thumbs.db",
  "desktop.ini",
  "$RECYCLE.BIN",
  "System Volume Information",
]);

/** 無視すべき名前か判定する。ドットで始まるものは全て対象 (.DS_Store, ._*, .@__thumb 等)。 */
export function isIgnored(name: string): boolean {
  if (name.startsWith(".")) return true;
  if (name.endsWith(".part")) return true; // 本ツール自身の一時ファイル
  return IGNORED_EXACT.has(name);
}

interface Seen {
  size: number;
  mtimeMs: number;
  /** このサイズ・mtime の組み合わせを最初に観測した時刻。 */
  seenAt: number;
}

/**
 * 転送完了を待つための観測記録。
 * Samba でコピー中のファイルに触ると中途半端な状態で整理してしまうため、
 * サイズと mtime が一定時間変化しないことを確認してから処理する。
 */
export class StabilityTracker {
  #seen = new Map<string, Seen>();

  /** 安定していれば true。まだ書き込み中の可能性があれば false。 */
  check(
    path: string,
    size: number,
    mtimeMs: number,
    stableSeconds: number,
  ): boolean {
    const now = Date.now();
    const prev = this.#seen.get(path);
    if (!prev || prev.size !== size || prev.mtimeMs !== mtimeMs) {
      this.#seen.set(path, { size, mtimeMs, seenAt: now });
      // 移行作業のように書き込みが起きない前提なら即座に処理してよい
      return stableSeconds === 0;
    }
    return now - prev.seenAt >= stableSeconds * 1000;
  }

  /** 既に存在しないファイルの記録を捨て、メモリの肥大化を防ぐ。 */
  prune(alive: Set<string>): void {
    for (const key of this.#seen.keys()) {
      if (!alive.has(key)) this.#seen.delete(key);
    }
  }
}

export interface ScanResult {
  /** 処理してよいファイル。 */
  ready: string[];
  /** まだ転送中と判断したファイルの数。 */
  pending: number;
  /** 走査中に無視した名前の数。 */
  ignored: number;
}

/** `_Inbox` を再帰的に走査し、転送が完了したファイルだけを返す。 */
export async function scanInbox(
  cfg: Config,
  tracker: StabilityTracker,
): Promise<ScanResult> {
  const ready: string[] = [];
  const alive = new Set<string>();
  let pending = 0;
  let ignored = 0;

  const walk = async (dir: string): Promise<void> => {
    let entries: Deno.DirEntry[];
    try {
      entries = [...Deno.readDirSync(dir)];
    } catch (e) {
      log.warn("フォルダを読めなかった", { dir, error: String(e) });
      return;
    }
    for (const entry of entries) {
      if (isIgnored(entry.name)) {
        ignored++;
        continue;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory) {
        await walk(path);
        continue;
      }
      if (!entry.isFile) continue; // シンボリックリンク等は対象外

      // exiftool へは改行区切りでパスを渡すため、改行を含む名前は扱えない
      if (path.includes("\n")) {
        log.error("改行を含むファイル名は処理できない", { path });
        continue;
      }

      let stat: Deno.FileInfo;
      try {
        stat = await Deno.stat(path);
      } catch (e) {
        log.warn("ファイル情報を取得できなかった", { path, error: String(e) });
        continue;
      }
      alive.add(path);
      if (
        tracker.check(
          path,
          stat.size,
          stat.mtime?.getTime() ?? 0,
          cfg.stableSeconds,
        )
      ) {
        ready.push(path);
      } else {
        pending++;
      }
    }
  };

  await walk(cfg.inbox);
  tracker.prune(alive);
  return { ready, pending, ignored };
}

/**
 * `_Inbox` 配下に残った空フォルダを削除する。
 * フォルダ構造ごと投入された場合に、殻だけが残らないようにする。
 * 無視対象のファイル (.DS_Store 等) が残るフォルダは空ではないので削除しない。
 */
export async function removeEmptyDirs(root: string): Promise<number> {
  let removed = 0;
  const visit = async (dir: string): Promise<void> => {
    let entries: Deno.DirEntry[];
    try {
      entries = [...Deno.readDirSync(dir)];
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory) await visit(join(dir, entry.name));
    }
    if (dir === root) return; // 監視対象のルートは残す
    try {
      if ([...Deno.readDirSync(dir)].length === 0) {
        await Deno.remove(dir);
        removed++;
      }
    } catch { /* 消せなくても処理は続行する */ }
  };
  await visit(root);
  return removed;
}
