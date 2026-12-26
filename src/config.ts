/** 環境変数から設定を読み込む。既定値は Container Station での運用を想定している。 */

/** 重複ファイル (移動先に同名かつ内容も同一のファイルが既に存在) の扱い。 */
export type DuplicatePolicy = "quarantine" | "delete";

/**
 * オープンハンドル検知のモード。
 * - auto: 環境から利用可否を自動判定する (既定)
 * - on:   自動判定を飛ばして有効にする (テストや特殊環境用)
 * - off:  常に無効にし、安定待ちだけで判定する
 */
export type HandleCheckMode = "auto" | "on" | "off";

/** 終わりまで届いているかの確認。off では時間とハンドルだけで判定する。 */
export type IntegrityCheckMode = "on" | "off";

export interface Config {
  /** 監視対象。ここに投入されたファイルを整理する。 */
  inbox: string;
  /** 整理先のルート。この直下に `年/年-月/` を作る。 */
  archive: string;
  /** 整理できなかったファイルの退避先。 */
  unsorted: string;
  /**
   * この秒数だけサイズと mtime が変化しなければ「転送完了」と判定する。
   * オープンハンドル検知が使えない環境での主判定。0 は即時処理 (一括移行用)。
   */
  stableSeconds: number;
  /**
   * オープンハンドル検知が有効なとき、ファイルが閉じられてから
   * この秒数だけサイズと mtime が変化しなければ移動する。
   */
  closeStableSeconds: number;
  /** オープンハンドル検知のモード。 */
  handleCheck: HandleCheckMode;
  /**
   * 中身が未転送のファイル (ガワ) が、最後に変化してからこの時間を過ぎても
   * ガワのままなら、転送の中断で取り残されたとみなして `_empty` へ退避する。
   */
  unwrittenTimeoutHours: number;
  /** 終わりまで届いているかを形式の構造で確かめるか。 */
  integrityCheck: IntegrityCheckMode;
  /**
   * 途中までしか届いていないファイルが、最後に変化してからこの時間を過ぎても
   * そのままなら、転送が中断したとみなして `_incomplete` へ退避する。
   */
  incompleteTimeoutHours: number;
  /**
   * 構造はそろっているが末尾がゼロのファイルを待つ秒数。
   * 詰め物を持つ正常なファイルかもしれないため、過ぎたら整理する。
   * 環境変数では変えられない (テストで短くするために設定に置いている)。
   */
  zeroTailSeconds: number;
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

function positive(name: string, fallback: number): number {
  const n = num(name, fallback);
  if (n <= 0) {
    throw new Error(`${name} は 0 より大きい数値である必要があります: ${n}`);
  }
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = Deno.env.get(name);
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

/**
 * パーミッションを 8 進数の文字列として読む。
 *
 * `parseInt("999", 8)` や `parseInt("0o777", 8)` は NaN になり、
 * `Deno.chmod(dir, NaN)` は例外を投げずにモード 0 を設定してしまう。
 * そうなると誰もフォルダにアクセスできなくなるため、起動時に弾く。
 */
function mode(name: string, fallback: string): number {
  const raw = str(name, fallback);
  if (!/^[0-7]{3,4}$/.test(raw)) {
    throw new Error(
      `${name} は 3〜4 桁の 8 進数で指定してください (例: 777): ${raw}`,
    );
  }
  return parseInt(raw, 8);
}

/** `child` が `parent` の配下にあるか。 */
function isInside(child: string, parent: string): boolean {
  const norm = (p: string) => (p.endsWith("/") ? p : `${p}/`);
  return norm(child).startsWith(norm(parent));
}

export function loadConfig(): Config {
  const archive = str("ARCHIVE_DIR", "/data");
  const policy = str("DUPLICATE_POLICY", "quarantine");
  if (policy !== "quarantine" && policy !== "delete") {
    throw new Error(`DUPLICATE_POLICY は quarantine か delete のみ: ${policy}`);
  }
  const inbox = str("INBOX_DIR", `${archive}/_Inbox`);
  const unsorted = str("UNSORTED_DIR", `${archive}/_Unsorted`);

  for (
    const [name, value] of [
      ["ARCHIVE_DIR", archive],
      ["INBOX_DIR", inbox],
      ["UNSORTED_DIR", unsorted],
    ] as const
  ) {
    if (!value.startsWith("/")) {
      throw new Error(`${name} は絶対パスで指定してください: ${value}`);
    }
  }

  // 退避先が監視対象の配下にあると、退避したファイルを再発見して
  // 巡回ごとに名前が伸び続ける (最終的にファイル名の長さ上限に達する)。
  if (isInside(unsorted, inbox)) {
    throw new Error(
      `UNSORTED_DIR を INBOX_DIR の配下に置くことはできません: ${unsorted} は ${inbox} の中にあります`,
    );
  }
  // 整理先が監視対象の配下にあると、整理したファイルを再発見してしまう。
  if (isInside(archive, inbox)) {
    throw new Error(
      `ARCHIVE_DIR を INBOX_DIR の配下に置くことはできません: ${archive} は ${inbox} の中にあります`,
    );
  }

  // 0 を許すと、中身を書きに来る前のガワを即座に退避してしまい、
  // この設定を設けた意味が無くなる (docs/changes/2026-10-03-unwritten-shell-files.md)。
  // 途中までのファイルも、続きが書かれる前に退避してしまうので同じ。
  const unwrittenTimeoutHours = positive("UNWRITTEN_TIMEOUT_HOURS", 24);
  const incompleteTimeoutHours = positive("INCOMPLETE_TIMEOUT_HOURS", 24);

  // 真偽値として緩く読むと、書き間違いで黙って無効になる
  const integrityCheck = str("INTEGRITY_CHECK", "on");
  if (integrityCheck !== "on" && integrityCheck !== "off") {
    throw new Error(`INTEGRITY_CHECK は on / off のみ: ${integrityCheck}`);
  }

  const handleCheck = str("HANDLE_CHECK", "auto");
  if (handleCheck !== "auto" && handleCheck !== "on" && handleCheck !== "off") {
    throw new Error(
      `HANDLE_CHECK は auto / on / off のみ: ${handleCheck}`,
    );
  }

  return {
    inbox,
    archive,
    unsorted,
    // 既定を 5 秒から引き上げた。ハンドル検知が使えない環境で
    // iOS の書き込み停滞を「完了」と誤判定しないため
    // (docs/changes/2026-09-07-transfer-detection.md)。
    stableSeconds: num("STABLE_SECONDS", 60),
    // 0 を許すと安定確認そのものが飛び、開いているファイルまで
    // 即時処理されてしまうため 1 秒を下限にする。
    closeStableSeconds: Math.max(1, num("CLOSE_STABLE_SECONDS", 30)),
    unwrittenTimeoutHours,
    integrityCheck,
    incompleteTimeoutHours,
    zeroTailSeconds: 600,
    handleCheck,
    batchSize: Math.max(1, num("BATCH_SIZE", 200)),
    duplicatePolicy: policy,
    dryRun: bool("DRY_RUN", false),
    runOnce: bool("RUN_ONCE", false),
    pollIntervalMs: num("POLL_INTERVAL_MS", 60_000),
    logEach: bool("LOG_EACH", true),
    photoSubdir: str("PHOTO_SUBDIR", "Photo"),
    movieSubdir: str("MOVIE_SUBDIR", "Movie"),
    dirMode: mode("DIR_MODE", "777"),
  };
}
