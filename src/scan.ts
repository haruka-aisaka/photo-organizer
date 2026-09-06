import { join } from "@std/path";
import type { Config } from "./config.ts";
import { fileKey, type HandleChecker } from "./handles.ts";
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
  // 大小を区別しない共有で取りこぼさないよう小文字化して比較する
  if (name.toLowerCase().endsWith(".part")) return true;
  return IGNORED_EXACT.has(name);
}

interface Seen {
  size: number;
  mtimeMs: number;
  /** このサイズ・mtime の組み合わせを最初に観測した時刻 (単調時計)。 */
  seenAt: number;
  /** 同じサイズ・mtime を連続で観測した回数。 */
  observations: number;
  /**
   * 最後に「開かれている」のを観測した時刻 (単調時計)。
   * ハンドル検知が使えない環境では常に undefined。
   */
  lastOpenAt?: number;
}

/**
 * 経過時間の計測に使う単調時計。
 *
 * 壁時計 (`Date.now`) を使うと、RTC を持たない機器が起動直後に
 * NTP で時刻を数時間ジャンプさせた際、転送中のファイルを
 * 「安定した」と誤判定する。時刻が巻き戻った場合は逆に永久に待ち続ける。
 */
const monotonicMs = (): number => performance.now();

/**
 * 転送完了を待つための観測記録。
 * Samba でコピー中のファイルに触ると中途半端な状態で整理してしまうため、
 * サイズと mtime が一定時間変化しないことを確認してから処理する。
 */
export class StabilityTracker {
  #seen = new Map<string, Seen>();

  /**
   * 安定していれば true。まだ書き込み中の可能性があれば false。
   *
   * `isOpen` はオープンハンドル検知の結果。true の間は絶対に安定と
   * みなさず、閉じられたあとも「最後に開いているのを観測してから
   * stableSeconds」が経つまで待つ。undefined は検知不能 (フォールバック)。
   */
  check(
    path: string,
    size: number,
    mtimeMs: number,
    stableSeconds: number,
    isOpen?: boolean,
  ): boolean {
    const now = monotonicMs();
    const prev = this.#seen.get(path);
    if (!prev || prev.size !== size || prev.mtimeMs !== mtimeMs) {
      this.#seen.set(path, {
        size,
        mtimeMs,
        seenAt: now,
        observations: 1,
        // サイズが変わっても「開いていた」事実は引き継ぐ
        lastOpenAt: isOpen ? now : prev?.lastOpenAt,
      });
      // 移行作業のように書き込みが起きない前提なら即座に処理してよい
      return stableSeconds === 0;
    }
    prev.observations++;
    if (isOpen) prev.lastOpenAt = now;
    // 開いているファイル、および閉じてから間もないファイルは待つ
    if (
      prev.lastOpenAt !== undefined &&
      now - prev.lastOpenAt < stableSeconds * 1000
    ) {
      return false;
    }
    // 時間の経過に加えて 2 回以上の観測を求める。
    // 時計の異常だけで「安定」と判定されるのを防ぐ。
    return prev.observations >= 2 && now - prev.seenAt >= stableSeconds * 1000;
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
  /** pending のうち、クライアントが開いたままのファイルの数。 */
  pendingOpen: number;
  /** 走査中に無視した名前の数。 */
  ignored: number;
}

/**
 * 未来の mtime を鮮度チェックの対象とみなす上限。
 *
 * 書き込み中の mtime はサーバー側の時計で付くため通常は未来にならないが、
 * クライアントが転送の仕上げに自分の時計で mtime を設定することがある。
 * 少し先 (時計ずれの範囲) なら書き込み直後の可能性があるので待ち、
 * これを超えて未来 (時計が壊れた機器の写真など) は待っても意味がないので
 * 鮮度チェックの対象にしない。
 */
const FUTURE_TOLERANCE_MS = 60_000;

/**
 * mtime が「今」に近いファイルは書き込み直後とみなして待つ。
 *
 * ハンドル検知が使えない環境での防御。書き込みが停滞しただけのファイルは
 * mtime が最終書き込み時刻 (= 直近) のままなので、安定待ちを
 * すり抜けても、ここで見送られる。コピー完了後に過去の mtime を
 * 付け直すクライアント (Finder 等) は、付け直し = 転送完了後なので
 * 待たずに処理してよい。
 */
export function isMtimeFresh(
  mtimeMs: number,
  thresholdSeconds: number,
  nowMs = Date.now(),
): boolean {
  if (mtimeMs <= 0) return false;
  const ageMs = nowMs - mtimeMs;
  return ageMs < thresholdSeconds * 1000 && -ageMs < FUTURE_TOLERANCE_MS;
}

/** 走査で見つかった、判定待ちのファイル。 */
interface Candidate {
  path: string;
  size: number;
  mtimeMs: number;
  /** オープンハンドルとの突合に使う dev:inode。 */
  key: string;
}

/** `_Inbox` を再帰的に走査し、転送が完了したファイルだけを返す。 */
export async function scanInbox(
  cfg: Config,
  tracker: StabilityTracker,
  handles: HandleChecker | null = null,
): Promise<ScanResult> {
  const candidates: Candidate[] = [];
  const alive = new Set<string>();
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
      if (!entry.isFile) {
        // 無言で放置すると利用者は処理済みだと思い込む
        log.warn("通常ファイルではないため対象外", {
          path,
          symlink: entry.isSymlink,
        });
        continue;
      }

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
      candidates.push({
        path,
        size: stat.size,
        mtimeMs: stat.mtime?.getTime() ?? 0,
        key: fileKey(stat.dev, stat.ino),
      });
    }
  };

  await walk(cfg.inbox);
  tracker.prune(alive);

  // STABLE_SECONDS=0 は一括移行用の即時モード。書き込みが起きない前提なので
  // ハンドル検知も鮮度チェックも行わない (変更定義書 2026-09-07)。
  const immediate = cfg.stableSeconds === 0;
  // スナップショットは走査ごとに 1 回。取得に失敗した巡回は
  // openSet が null になり、フォールバック判定に切り替わる。
  const openSet = !immediate && candidates.length > 0 && handles?.available
    ? await handles.snapshot()
    : null;

  const ready: string[] = [];
  let pending = 0;
  let pendingOpen = 0;
  for (const c of candidates) {
    const isOpen = openSet?.has(c.key);
    if (isOpen) pendingOpen++;
    // ハンドル検知が効いているときは「閉じてからの待ち時間」で、
    // 効いていないときは長めの安定待ちで判定する
    const windowSeconds = immediate
      ? 0
      : openSet !== null
      ? cfg.closeStableSeconds
      : cfg.stableSeconds;
    const stable = tracker.check(
      c.path,
      c.size,
      c.mtimeMs,
      windowSeconds,
      isOpen,
    );
    // ハンドル検知が使えないときだけ mtime の鮮度も見る
    const fresh = !immediate && openSet === null &&
      isMtimeFresh(c.mtimeMs, cfg.stableSeconds);
    if (stable && !fresh) ready.push(c.path);
    else pending++;
  }

  return { ready, pending, pendingOpen, ignored };
}

/**
 * `_Inbox` 配下に残った空フォルダを削除する。
 * フォルダ構造ごと投入された場合に、殻だけが残らないようにする。
 * 無視対象のファイル (.DS_Store 等) が残るフォルダは空ではないので削除しない。
 *
 * **2 回連続で空だったフォルダだけを削除する。**
 * コピー中のクライアントが作った直後の空フォルダを消すと、
 * 続く書き込みが「パスが見つからない」で失敗する。
 * 一巡待てば、作成直後のフォルダを消してしまう窓を塞げる。
 */
export class EmptyDirReaper {
  #seenEmpty = new Set<string>();

  async sweep(root: string): Promise<number> {
    let removed = 0;
    const stillEmpty = new Set<string>();

    /** 戻り値: このフォルダ配下から何かを削除したか。 */
    const visit = async (dir: string): Promise<boolean> => {
      let entries: Deno.DirEntry[];
      try {
        entries = [...Deno.readDirSync(dir)];
      } catch {
        return false;
      }
      let removedChild = false;
      for (const entry of entries) {
        if (entry.isDirectory && !entry.isSymlink) {
          if (await visit(join(dir, entry.name))) removedChild = true;
        }
      }
      if (dir === root) return removedChild; // 監視対象のルートは残す
      try {
        if ([...Deno.readDirSync(dir)].length !== 0) return removedChild;
      } catch {
        return removedChild;
      }
      // 自分が子を消した結果として空になったなら、外部の書き込みとは無関係。
      // その場合は待たずに削除してよい (入れ子が 1 階層ずつしか消えないのを避ける)。
      if (!removedChild && !this.#seenEmpty.has(dir)) {
        // 今回初めて空だと分かった。コピー中の可能性があるのでまだ消さない
        stillEmpty.add(dir);
        return removedChild;
      }
      try {
        await Deno.remove(dir);
        return true;
      } catch {
        return removedChild; // 消せなくても処理は続行する
      }
    };

    const visitRoot = async (): Promise<void> => {
      await visit(root);
    };
    // 削除件数は再帰の戻り値では数えにくいため、走査前後の差分で数える
    const before = countDirs(root);
    await visitRoot();
    removed = before - countDirs(root);
    this.#seenEmpty = stillEmpty;
    return removed;
  }
}

/** ルート配下のフォルダ数を数える (ルート自身は含めない)。 */
function countDirs(root: string): number {
  let n = 0;
  const walk = (dir: string) => {
    let entries: Deno.DirEntry[];
    try {
      entries = [...Deno.readDirSync(dir)];
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory && !e.isSymlink) {
        n++;
        walk(join(dir, e.name));
      }
    }
  };
  walk(root);
  return n;
}
