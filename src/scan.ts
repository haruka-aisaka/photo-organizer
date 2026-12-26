import { join } from "@std/path";
import type { Config } from "./config.ts";
import { fileKey, type HandleChecker } from "./handles.ts";
import { inspectIntegrity, type IntegrityResult } from "./integrity.ts";
import { log } from "./log.ts";
import { readFull } from "./organize.ts";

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
  /**
   * このサイズ・mtime の状態でガワ (中身が未転送) だったか。
   * 未判定なら undefined。サイズか mtime が変われば記録ごと作り直されるので、
   * 中身が書き込まれれば自然に判定し直しになる。
   */
  unwritten?: boolean;
  /** 終わりまで届いているかの判定結果と、そのときの ctime。 */
  integrity?: { result: IntegrityResult; ctimeMs: number | null };
  /** 途中までのファイルとして警告済みか。書き足されても引き継ぐ。 */
  warnedIncomplete?: boolean;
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
        warnedIncomplete: prev?.warnedIncomplete,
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

  /**
   * ガワかどうかを返す。判定済みなら記録を使い、未判定なら `probe` で調べて記録する。
   *
   * ガワは数時間待たされることがあり、巡回のたびに先頭を読み直すと
   * 大量のガワがある間ずっと無駄な読み込みが続くため、状態が変わるまで覚えておく。
   * `check` を呼んだ後に使うこと (記録が無ければ調べるだけで覚えない)。
   */
  async unwritten(
    path: string,
    probe: () => Promise<boolean>,
  ): Promise<boolean> {
    const seen = this.#seen.get(path);
    if (seen?.unwritten !== undefined) return seen.unwritten;
    const result = await probe();
    if (seen) seen.unwritten = result;
    return result;
  }

  /**
   * 終わりまで届いているかを返す。`unwritten` と同じく、状態が変わるまで覚えておく。
   *
   * ctime も見るのは、大きさを先に確保するツールが続きを書いた後、
   * mtime をコピー元の値に付け直すと、サイズも mtime も変わらないため。
   * 見落とすと、届き終わった写真を途中のまま退避してしまう。
   */
  async integrity(
    path: string,
    ctimeMs: number | null,
    probe: () => Promise<IntegrityResult>,
  ): Promise<IntegrityResult> {
    const seen = this.#seen.get(path);
    if (seen?.integrity && seen.integrity.ctimeMs === ctimeMs) {
      return seen.integrity.result;
    }
    const result = await probe();
    if (seen) seen.integrity = { result, ctimeMs };
    return result;
  }

  /** このファイルについて初めて警告するなら true。 */
  shouldWarnIncomplete(path: string): boolean {
    const seen = this.#seen.get(path);
    if (!seen || seen.warnedIncomplete) return false;
    seen.warnedIncomplete = true;
    return true;
  }

  /** 今のサイズ・mtime を最初に観測してからの経過時間 (ミリ秒)。 */
  observedMs(path: string): number {
    const seen = this.#seen.get(path);
    return seen ? monotonicMs() - seen.seenAt : 0;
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
  /** pending のうち、中身が未転送のファイル (ガワ) の数。 */
  pendingUnwritten: number;
  /**
   * ガワのまま `UNWRITTEN_TIMEOUT_HOURS` を過ぎたファイル。
   * 転送の中断で取り残されたとみなし、exiftool を通さず `_empty` へ退避する。
   */
  abandoned: string[];
  /** pending のうち、途中までしか届いていないファイルの数。 */
  pendingIncomplete: number;
  /**
   * 途中までのまま `INCOMPLETE_TIMEOUT_HOURS` を過ぎたファイル。
   * 日時は読めてしまうため、exiftool を通さず `_incomplete` へ退避する。
   */
  incomplete: { path: string; reason: string }[];
  /** 走査中に無視した名前の数。 */
  ignored: number;
}

/**
 * 先頭のこの長さがすべてゼロなら、中身が未転送のファイル (ガワ) とみなす。
 *
 * 一部の SMB クライアント (Mac) は、転送予定の全ファイルのガワを先に作り、
 * 中身を後から書き込む。ガワには 0 バイトのものと、サイズだけ確保されて
 * 中身がゼロのもの (事前確保型) がある。写真・動画の形式は必ず先頭に
 * ヘッダを持つため、先頭がゼロだけの写真・動画は存在しない。
 * 先頭数バイトだけがゼロの形式 (M2TS のタイムスタンプ等) はあり得るため、
 * 判定は 4KB 全体で行う。
 */
const UNWRITTEN_HEAD_BYTES = 4096;

/** 中身が未転送のファイル (ガワ) か。読めなかった場合は false (通常の処理に任せる)。 */
export async function isUnwrittenContent(
  path: string,
  size: number,
): Promise<boolean> {
  if (size === 0) return true;
  let file: Deno.FsFile;
  try {
    file = await Deno.open(path, { read: true });
  } catch {
    // 読めないファイルは exiftool も読めない。ここで待たせても解決しないので、
    // 従来どおり整理の経路でエラーとして記録させる
    return false;
  }
  try {
    const buf = new Uint8Array(Math.min(size, UNWRITTEN_HEAD_BYTES));
    const n = await readFull(file, buf);
    return buf.subarray(0, n).every((b) => b === 0);
  } finally {
    file.close();
  }
}

/**
 * ガワのまま放置されたとみなす時間を過ぎたか。
 *
 * 起点はファイルが最後に変化した時刻 (ctime)。ctime はクライアントから
 * 書き換えられず、コンテナを再起動しても失われないため、再起動のたびに
 * 待ち時間が延びることがない。ctime が取れない、または未来を指す
 * (時計の異常) 場合は、この状態を観測し続けた時間 (単調時計) で判定する。
 */
export function isUnwrittenAbandoned(
  ctimeMs: number | null,
  observedMs: number,
  timeoutHours: number,
  nowMs = Date.now(),
): boolean {
  return isUnchangedFor(ctimeMs, observedMs, timeoutHours * 3_600_000, nowMs);
}

/** 最後に変化してから `timeoutMs` 以上経ったか。起点の考え方は上記のとおり。 */
function isUnchangedFor(
  ctimeMs: number | null,
  observedMs: number,
  timeoutMs: number,
  nowMs = Date.now(),
): boolean {
  if (
    ctimeMs !== null && ctimeMs > 0 && ctimeMs <= nowMs + FUTURE_TOLERANCE_MS
  ) {
    return nowMs - ctimeMs >= timeoutMs;
  }
  return observedMs >= timeoutMs;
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
  /** ガワの放置時間の起点。取れない環境では null。 */
  ctimeMs: number | null;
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
        ctimeMs: stat.ctime?.getTime() ?? null,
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
  const abandoned: string[] = [];
  let pending = 0;
  let pendingOpen = 0;
  let pendingUnwritten = 0;
  const incomplete: ScanResult["incomplete"] = [];
  let pendingIncomplete = 0;

  /** ガワではない安定したファイルを、終わりまで届いているかで振り分ける。 */
  const classify = async (c: Candidate): Promise<void> => {
    if (cfg.integrityCheck === "off") {
      ready.push(c.path);
      return;
    }
    const { state, reason } = await tracker.integrity(
      c.path,
      c.ctimeMs,
      () => inspectIntegrity(c.path, c.size),
    );
    const zeroTail = state === "zero_tail";
    const timeoutMs = zeroTail
      ? cfg.zeroTailSeconds * 1000
      : cfg.incompleteTimeoutHours * 3_600_000;
    if (state !== "complete") {
      // 一括移行モードは書き込みが起きない前提なので待たない
      const expired = immediate ||
        isUnchangedFor(c.ctimeMs, tracker.observedMs(c.path), timeoutMs);
      if (!expired) {
        pending++;
        pendingIncomplete++;
        if (tracker.shouldWarnIncomplete(c.path)) {
          log.warn("途中までのファイルを待機", { path: c.path, reason });
        }
        return;
      }
      if (!zeroTail) {
        incomplete.push({ path: c.path, reason });
        return;
      }
      // 末尾がゼロなだけなら、詰め物を持つ正常なファイルとみなして整理する
    }
    ready.push(c.path);
  };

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
    if (!stable || fresh) {
      pending++;
      // 0 バイトは読まずに分かるので、安定前でもガワとして数える
      if (c.size === 0) pendingUnwritten++;
      continue;
    }

    // 閉じて安定したファイルだけ先頭を読む。転送中のファイルを開くと
    // クライアントのロック (oplock) を解除させ、転送を遅くするおそれがあるため。
    const unwritten = await tracker.unwritten(
      c.path,
      () => isUnwrittenContent(c.path, c.size),
    );
    if (!unwritten) {
      await classify(c);
      continue;
    }
    // 一括移行モードは書き込みが起きない前提なので、ガワは本当に空のファイル
    if (
      immediate ||
      isUnwrittenAbandoned(
        c.ctimeMs,
        tracker.observedMs(c.path),
        cfg.unwrittenTimeoutHours,
      )
    ) {
      abandoned.push(c.path);
      continue;
    }
    // 中身が後から書き込まれるのを待つ (docs/changes/2026-10-03-unwritten-shell-files.md)
    pending++;
    pendingUnwritten++;
  }

  return {
    ready,
    pending,
    pendingOpen,
    pendingUnwritten,
    abandoned,
    pendingIncomplete,
    incomplete,
    ignored,
  };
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
