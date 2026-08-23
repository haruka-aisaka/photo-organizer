/** 環境変数から設定を読み込む。既定値は Container Station での運用を想定している。 */

/** 重複ファイル (移動先に同名かつ内容も同一のファイルが既に存在) の扱い。 */
export type DuplicatePolicy = "quarantine" | "delete";

export interface Config {
  /** 監視対象。ここに投入されたファイルを整理する。 */
  inbox: string;
  /** 整理先のルート。この直下に `年/年-月/` を作る。 */
  archive: string;
  /** 整理できなかったファイルの退避先。 */
  unsorted: string;
  /** この秒数だけサイズと mtime が変化しなければ「転送完了」と判定する。 */
  stableSeconds: number;
  /** exiftool 1 回の呼び出しで処理するファイル数。 */
  batchSize: number;
  duplicatePolicy: DuplicatePolicy;
  /** 実際には移動せず、予定を出力するだけにする。 */
  dryRun: boolean;
  /** 1 回スキャンして終了する (移行作業やテスト用)。 */
  runOnce: boolean;
  /** inotify を取りこぼした場合の保険として、この間隔で必ず走査する。 */
  pollIntervalMs: number;
  /** 整理できたファイルを 1 件ずつログに出す。大量移行時は false にする。 */
  logEach: boolean;
  /**
   * 静止画を入れるルート直下のフォルダ名。空文字なら直下に置く。
   * 動画と分けることで、写真だけを一覧したい場合に扱いやすくなる。
   */
  photoSubdir: string;
  /** 動画を入れるルート直下のフォルダ名。空文字なら直下に置く。 */
  movieSubdir: string;
  /**
   * 本ツールが新規作成するフォルダのパーミッション (8 進数)。
   *
   * 既定を 777 にしているのは、コンテナを root で動かしつつ
   * 別のユーザーが SMB や NFS 経由で `_Inbox` に投入する構成が主用途のため。
   * 775 だと root のグループに属さない利用者に書き込み権が無く、
   * 投入そのものができない。
   * コンテナの実行ユーザーを対象ディレクトリの所有者に合わせるなら 775 でよい。
   */
  dirMode: number;
}

function str(name: string, fallback: string): string {
  return Deno.env.get(name) ?? fallback;
}

function num(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${name} は 0 以上の数値である必要があります: ${raw}`);
  }
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = Deno.env.get(name);
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

export function loadConfig(): Config {
  const archive = str("ARCHIVE_DIR", "/data");
  const policy = str("DUPLICATE_POLICY", "quarantine");
  if (policy !== "quarantine" && policy !== "delete") {
    throw new Error(`DUPLICATE_POLICY は quarantine か delete のみ: ${policy}`);
  }
  return {
    inbox: str("INBOX_DIR", `${archive}/_Inbox`),
    archive,
    unsorted: str("UNSORTED_DIR", `${archive}/_Unsorted`),
    stableSeconds: num("STABLE_SECONDS", 5),
    batchSize: Math.max(1, num("BATCH_SIZE", 200)),
    duplicatePolicy: policy,
    dryRun: bool("DRY_RUN", false),
    runOnce: bool("RUN_ONCE", false),
    pollIntervalMs: num("POLL_INTERVAL_MS", 60_000),
    logEach: bool("LOG_EACH", true),
    photoSubdir: str("PHOTO_SUBDIR", "Photo"),
    movieSubdir: str("MOVIE_SUBDIR", "Movie"),
    dirMode: parseInt(str("DIR_MODE", "777"), 8),
  };
}
