import type { Config } from "./config.ts";
import { readBatch } from "./exif.ts";
import { ensureDirWithMode, organizeOne } from "./organize.ts";
import type { Action, Outcome } from "./organize.ts";
import { removeEmptyDirs, scanInbox, StabilityTracker } from "./scan.ts";
import { log } from "./log.ts";

export type Totals = Record<Outcome, number>;

export const zeroTotals = (): Totals => ({
  archived: 0,
  duplicate: 0,
  conflict: 0,
  no_date: 0,
  error: 0,
});

/** 「転送完了を待機中」の出力抑制。件数が変わったときか、30 秒経過時のみ出す。 */
let lastPendingCount = -1;
let lastPendingLoggedAt = 0;

function shouldLogPending(pending: number): boolean {
  const now = Date.now();
  if (pending !== lastPendingCount || now - lastPendingLoggedAt >= 30_000) {
    lastPendingCount = pending;
    lastPendingLoggedAt = now;
    return true;
  }
  return false;
}

export interface PassResult {
  totals: Totals;
  /** まだ転送中と判断して見送ったファイル数。 */
  pending: number;
  actions: Action[];
}

export async function ensureDirs(cfg: Config): Promise<void> {
  // 整理先のルートは利用者が用意した共有フォルダなので、
  // 存在を保証するだけでパーミッションには触れない。
  await ensureDirWithMode(cfg.archive, cfg.dirMode);

  // _Inbox と _Unsorted は本ツールが管理するフォルダなので、
  // 既に存在していてもパーミッションを揃える。
  // これをしないと、一度 root 所有 755/775 で作られた _Inbox に
  // Samba から書き込めないまま復旧できなくなる。
  for (const dir of [cfg.inbox, cfg.unsorted]) {
    await ensureDirWithMode(dir, cfg.dirMode);
    try {
      await Deno.chmod(dir, cfg.dirMode);
    } catch (e) {
      log.warn("フォルダのパーミッションを設定できなかった", {
        dir,
        mode: cfg.dirMode.toString(8),
        error: String(e),
      });
    }
  }
}

/** 1 巡分の処理。転送完了したファイルをバッチで整理する。 */
export async function runPass(
  cfg: Config,
  tracker: StabilityTracker,
): Promise<PassResult> {
  const { ready, pending, ignored } = await scanInbox(cfg, tracker);
  const totals = zeroTotals();
  const actions: Action[] = [];
  if (ready.length === 0) {
    // 大量投入中は inotify が高頻度で発火するため、同じ内容を連呼しない
    if (pending > 0 && shouldLogPending(pending)) {
      log.info("転送完了を待機中", { pending, ignored });
    }
    return { totals, pending, actions };
  }

  log.info("整理を開始", {
    files: ready.length,
    pending,
    ignored,
    dryRun: cfg.dryRun,
  });

  for (let i = 0; i < ready.length; i += cfg.batchSize) {
    const batch = ready.slice(i, i + cfg.batchSize);
    const results = await readBatch(batch);
    for (const result of results) {
      let action: Action;
      try {
        action = await organizeOne(cfg, result);
      } catch (e) {
        // 移動に失敗しても原本は消さない。次回の巡回で再試行される。
        action = {
          source: result.path,
          outcome: "error",
          destination: null,
          detail: String(e),
        };
      }
      totals[action.outcome]++;
      actions.push(action);
      const fields = {
        source: action.source,
        destination: action.destination ?? undefined,
        detail: action.detail,
      };
      // 退避とエラーは件数に関わらず必ず出す。見逃すと写真が行方不明になる。
      if (action.outcome === "error") log.error("整理に失敗", fields);
      else if (action.outcome !== "archived") {
        log.warn(`退避 (${action.outcome})`, fields);
      } else if (cfg.logEach) {
        log.info(cfg.dryRun ? "整理予定" : "整理完了", fields);
      } else if (totals.archived % 500 === 0) {
        log.info("進捗", { archived: totals.archived, total: ready.length });
      }
    }
  }

  if (!cfg.dryRun) {
    const removed = await removeEmptyDirs(cfg.inbox);
    if (removed > 0) log.info("空フォルダを削除", { count: removed });
  }
  log.info("整理を終了", { ...totals });
  return { totals, pending, actions };
}
