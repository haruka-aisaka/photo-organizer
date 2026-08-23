import { loadConfig } from "./config.ts";
import { ensureDirs, runPass, RunState } from "./run.ts";

import { log } from "./log.ts";

/** inotify のイベントかタイムアウトのどちらか早い方まで待つ仕組み。 */
function createWaiter() {
  let resolve: (() => void) | null = null;
  return {
    wake() {
      resolve?.();
      resolve = null;
    },
    wait(ms: number): Promise<void> {
      return new Promise<void>((res) => {
        const timer = setTimeout(() => {
          resolve = null;
          res();
        }, ms);
        resolve = () => {
          clearTimeout(timer);
          res();
        };
      });
    },
  };
}

async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    // 設定ミスで素のスタックトレースを出すと原因が分かりにくく、
    // restart 付きで動かしていると延々とクラッシュを繰り返す。
    log.error("設定が不正なため起動できません", {
      reason: e instanceof Error ? e.message : String(e),
    });
    Deno.exit(2);
  }
  log.info("起動", {
    inbox: cfg.inbox,
    archive: cfg.archive,
    unsorted: cfg.unsorted,
    stableSeconds: cfg.stableSeconds,
    batchSize: cfg.batchSize,
    duplicatePolicy: cfg.duplicatePolicy,
    dryRun: cfg.dryRun,
    runOnce: cfg.runOnce,
  });

  if (!cfg.dryRun) await ensureDirs(cfg);

  const state = new RunState();

  // 1 回だけ走らせるモード。移行作業と E2E テストで使う。
  if (cfg.runOnce) {
    const { totals } = await runPass(cfg, state);
    // 空フォルダの削除は「2 巡連続で空」を条件にしている。
    // 1 回で終了するモードでは 2 巡目が来ないため、ここで掃除を仕上げる。
    // このモードは一括処理が目的で、処理直後に終了するため、
    // コピー中のフォルダを消してしまう懸念は常駐時より小さい。
    if (!cfg.dryRun) {
      const removed = await state.reaper.sweep(cfg.inbox);
      if (removed > 0) log.info("空フォルダを削除", { count: removed });
    }
    Deno.exit(totals.error + totals.conflict > 0 ? 1 : 0);
  }

  let stopping = false;
  const waiter = createWaiter();
  // 停止時に監視を閉じないとイテレータがイベントループを掴み続け、
  // プロセスが終了しない (docker stop が毎回 SIGKILL になる)。
  let watcher: Deno.FsWatcher | undefined;
  const handlers: Array<[Deno.Signal, () => void]> = [];

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const handler = () => {
      log.info("停止要求を受信", { signal });
      stopping = true;
      try {
        watcher?.close();
      } catch { /* 既に閉じている場合は無視 */ }
      waiter.wake();
    };
    Deno.addSignalListener(signal, handler);
    handlers.push([signal, handler]);
  }

  // 監視は保険であり主役ではない。イベントを取りこぼしても
  // pollIntervalMs ごとの走査で必ず回収される。
  const watching = (async () => {
    while (!stopping) {
      try {
        watcher = Deno.watchFs(cfg.inbox, { recursive: true });
        for await (const _event of watcher) {
          waiter.wake();
          if (stopping) break;
        }
        if (stopping) break;
      } catch (e) {
        if (stopping) break;
        log.warn("監視が中断した。走査で継続する", { error: String(e) });
        await waiter.wait(5_000);
      }
    }
  })();

  // inotify は 1 ファイルごとに発火するため、大量投入時は巡回が連発する。
  // 巡回の最小間隔を設けて無駄な走査を抑える。
  const MIN_PASS_INTERVAL_MS = 1_000;
  let lastPassAt = 0;

  // 起動直後に必ず 1 巡する。停止中に投入されたファイルを回収するため。
  while (!stopping) {
    try {
      const since = Date.now() - lastPassAt;
      if (since < MIN_PASS_INTERVAL_MS) {
        await new Promise((r) => setTimeout(r, MIN_PASS_INTERVAL_MS - since));
        if (stopping) break;
      }
      lastPassAt = Date.now();
      const { pending } = await runPass(cfg, state, () => stopping);
      if (stopping) break;
      // 転送待ちがあるなら次の判定時刻まで、なければ保険の間隔まで待つ
      const delay = pending > 0
        ? Math.max(1_000, cfg.stableSeconds * 1000)
        : cfg.pollIntervalMs;
      await waiter.wait(delay);
    } catch (e) {
      log.error("巡回中に想定外のエラー", { error: String(e) });
      await waiter.wait(10_000);
    }
  }
  // 後片付け。これを怠るとプロセスが終了せず SIGKILL を待つことになる。
  try {
    (watcher as Deno.FsWatcher | undefined)?.close();
  } catch { /* 無視 */ }
  for (const [signal, handler] of handlers) {
    Deno.removeSignalListener(signal, handler);
  }
  await watching.catch(() => {});
  log.info("終了");
}

if (import.meta.main) await main();
