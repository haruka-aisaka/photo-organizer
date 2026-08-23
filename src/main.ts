import { loadConfig } from "./config.ts";
import { ensureDirs, runPass } from "./run.ts";
import { StabilityTracker } from "./scan.ts";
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
  const cfg = loadConfig();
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

  const tracker = new StabilityTracker();

  // 1 回だけ走らせるモード。移行作業と E2E テストで使う。
  if (cfg.runOnce) {
    const { totals } = await runPass(cfg, tracker);
    Deno.exit(totals.error + totals.conflict > 0 ? 1 : 0);
  }

  let stopping = false;
  const waiter = createWaiter();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    Deno.addSignalListener(signal, () => {
      log.info("停止要求を受信", { signal });
      stopping = true;
      waiter.wake();
    });
  }

  // 監視は保険であり主役ではない。イベントを取りこぼしても
  // pollIntervalMs ごとの走査で必ず回収される。
  (async () => {
    while (!stopping) {
      try {
        const watcher = Deno.watchFs(cfg.inbox, { recursive: true });
        for await (const _event of watcher) {
          waiter.wake();
          if (stopping) break;
        }
      } catch (e) {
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
      const { pending } = await runPass(cfg, tracker);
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
  log.info("終了");
}

if (import.meta.main) await main();
