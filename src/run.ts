import type { Config } from "./config.ts";
import { readBatch } from "./exif.ts";
import type { HandleChecker } from "./handles.ts";
import {
  ensureDirWithMode,
  organizeOne,
  quarantineIncomplete,
  quarantineUnwritten,
} from "./organize.ts";
import type { Action, Outcome } from "./organize.ts";
import { EmptyDirReaper, scanInbox, StabilityTracker } from "./scan.ts";
import { log } from "./log.ts";

export type Totals = Record<Outcome, number>;

export const zeroTotals = (): Totals => ({
  archived: 0,
  source_left: 0,
  duplicate: 0,
  conflict: 0,
  no_date: 0,
  empty: 0,
  incomplete: 0,
  error: 0,
});

/**
 * 「転送完了を待機中」の出力抑制。件数が変わったときか、30 秒経過時のみ出す。
 *
 * 件数にはガワの数も含める。待機件数が同じでも、ガワに中身が届き始めたか
 * (unwritten が減ったか) は転送が進んでいるかの手がかりになるため。
 * 途中までのファイルの数も同じ理由で含める。
 * 開いているファイルの数は転送中に絶えず増減するので含めない (連呼になる)。
 */
let lastPendingKey = "";
let lastPendingLoggedAt = 0;

function shouldLogPending(...counts: number[]): boolean {
  const now = Date.now();
  const key = counts.join(":");
  if (key !== lastPendingKey || now - lastPendingLoggedAt >= 30_000) {
    lastPendingKey = key;
    lastPendingLoggedAt = now;
    return true;
  }
  return false;
}

/**
 * 巡回をまたいで保持する状態。
 *
 * モジュールレベルに持つとプロセス内で共有されてしまい、
 * 単体テストの独立性も失われるため、明示的に受け渡す。
 */
export class RunState {
  /** 転送完了の判定に使う観測記録。 */
  readonly tracker = new StabilityTracker();
  /** 2 巡連続で空だったフォルダだけを削除するための記録。 */
  readonly reaper = new EmptyDirReaper();
  /**
   * 「移動先には置けたが原本を消せなかった」ファイル。
   *
   * 原本が残ったまま次の巡回に入ると、重複と判定されて退避され、
   * また消せずに残り、巡回ごとにコピーが積み上がる。
   * 一度この状態になったファイルは対象から外し、利用者の対処を待つ。
   */
  readonly stuckSources = new Set<string>();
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
  state: RunState,
  /** オープンハンドル検知。null なら安定待ちのみで判定する。 */
  handles: HandleChecker | null = null,
  /** true を返したらファイルの境界で処理を切り上げる。 */
  shouldStop: () => boolean = () => false,
): Promise<PassResult> {
  const scanned = await scanInbox(cfg, state.tracker, handles);
  const { pending, pendingOpen, pendingUnwritten, pendingIncomplete, ignored } =
    scanned;
  const stuck = [
    ...scanned.ready,
    ...scanned.abandoned,
    ...scanned.incomplete.map((f) => f.path),
  ].filter((p) => state.stuckSources.has(p));
  const ready = scanned.ready.filter((p) => !state.stuckSources.has(p));
  // 取り残されたファイル。exiftool に通さず退避する。途中までのファイルは
  // 日時が読めるため、通すと正しい写真として整理されてしまう
  const leftovers = [
    ...scanned.abandoned.map((path) => ({
      path,
      quarantine: () => quarantineUnwritten(cfg, path),
    })),
    ...scanned.incomplete.map(({ path, reason }) => ({
      path,
      quarantine: () => quarantineIncomplete(cfg, path, reason),
    })),
  ].filter((f) => !state.stuckSources.has(f.path));
  if (stuck.length > 0) {
    log.error("原本を削除できなかったファイルを処理対象から外している", {
      count: stuck.length,
      example: stuck[0],
      hint: "移動先には配置済み。原本を手動で削除してください",
    });
  }
  const totals = zeroTotals();
  const actions: Action[] = [];

  /**
   * 空フォルダの掃除。処理対象が無い巡回でも実行する。
   * 空フォルダは「2 巡連続で空」を条件に削除するため、
   * ファイルが無い巡回で走らせないと入れ子が残り続ける。
   */
  const sweepEmptyDirs = async (): Promise<void> => {
    if (cfg.dryRun) return;
    const removed = await state.reaper.sweep(cfg.inbox);
    if (removed > 0) log.info("空フォルダを削除", { count: removed });
  };

  if (ready.length === 0 && leftovers.length === 0) {
    // 大量投入中は inotify が高頻度で発火するため、同じ内容を連呼しない
    if (
      pending > 0 &&
      shouldLogPending(pending, pendingUnwritten, pendingIncomplete)
    ) {
      // open はクライアントが開いたままのファイル数、unwritten は中身が
      // 未転送のファイル (ガワ) の数、incomplete は途中までのファイルの数。
      // 転送が終わらない場合に理由を切り分けられるよう出しておく
      log.info("転送完了を待機中", {
        pending,
        open: pendingOpen,
        unwritten: pendingUnwritten,
        incomplete: pendingIncomplete,
        ignored,
      });
    }
    await sweepEmptyDirs();
    return { totals, pending, actions };
  }

  log.info("整理を開始", {
    files: ready.length + leftovers.length,
    pending,
    ignored,
    dryRun: cfg.dryRun,
  });

  /** 1 件分の結果を集計し、ログに出す。 */
  const record = (action: Action): void => {
    totals[action.outcome]++;
    actions.push(action);
    if (action.outcome === "source_left") {
      state.stuckSources.add(action.source);
    }
    const fields = {
      source: action.source,
      destination: action.destination ?? undefined,
      detail: action.detail,
    };
    // 退避とエラーは件数に関わらず必ず出す。見逃すと写真が行方不明になる。
    if (action.outcome === "error") log.error("整理に失敗", fields);
    else if (action.outcome === "source_left") {
      log.error("移動先には置けたが原本が残っている", fields);
    } else if (action.outcome !== "archived") {
      log.warn(`退避 (${action.outcome})`, fields);
    } else if (cfg.logEach) {
      log.info(cfg.dryRun ? "整理予定" : "整理完了", fields);
    } else if (totals.archived % 500 === 0) {
      log.info("進捗", { archived: totals.archived, total: ready.length });
    }
  };

  /** 例外を「エラー」の結果に変える。移動に失敗しても原本は消さず、次回再試行される。 */
  const attempt = async (
    source: string,
    run: () => Promise<Action>,
  ): Promise<Action> => {
    try {
      return await run();
    } catch (e) {
      return { source, outcome: "error", destination: null, detail: String(e) };
    }
  };

  for (const { path, quarantine } of leftovers) {
    if (shouldStop()) {
      log.info("停止要求により整理を中断", { processed: actions.length });
      return { totals, pending, actions };
    }
    record(await attempt(path, quarantine));
  }

  // dry-run では実際に移動しないため、この巡回で割り当てた移動先を記録して
  // 2 件目以降の衝突を検出する。記録しないと事前確認が空振りする。
  const reserved = new Set<string>();

  for (let i = 0; i < ready.length; i += cfg.batchSize) {
    const batch = ready.slice(i, i + cfg.batchSize);
    const results = await readBatch(batch);
    for (const result of results) {
      // ファイルの境界で中断する。移動処理の途中では止めない。
      if (shouldStop()) {
        log.info("停止要求により整理を中断", { processed: actions.length });
        return { totals, pending, actions };
      }
      record(
        await attempt(result.path, () => organizeOne(cfg, result, reserved)),
      );
    }
  }

  await sweepEmptyDirs();
  log.info("整理を終了", { ...totals });
  return { totals, pending, actions };
}
