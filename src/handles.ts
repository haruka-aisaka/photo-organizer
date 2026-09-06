/**
 * オープンハンドル検知。
 *
 * 本ツールは整理対象と同じマシン (NAS) 上で動く前提なので、
 * `/proc` を通じて「どのプロセスがどのファイルを開いているか」を確認できる。
 * Samba (smbd) がまだ開いているファイル = クライアントが転送中のファイルであり、
 * これを主判定にすることで、書き込みが何秒停滞しても途中のファイルに触らない。
 *
 * ホストのプロセスを見るには、コンテナに pid: host と cap_add: SYS_PTRACE が
 * 必要になる。無い環境では自動的に無効となり、呼び出し側は安定待ちの
 * ヒューリスティックにフォールバックする。
 */
import { log } from "./log.ts";
import type { HandleCheckMode } from "./config.ts";

/**
 * ファイルの同一性はデバイス番号と inode 番号の組で判定する。
 *
 * パスで比較しないのは、/proc の fd が指すのはホスト側のマウント名前空間の
 * パスであり、コンテナ内から見えるパスと一致しないため。dev と inode は
 * バインドマウントを挟んでも変わらない。
 */
export type FileKey = string;

export function fileKey(dev: number | null, ino: number | null): FileKey {
  return `${dev}:${ino}`;
}

export interface HandleChecker {
  /** ハンドル検知が使える環境か。起動時に一度だけ判定する。 */
  available: boolean;
  /** 利用可否の理由。起動ログに出して運用者が確認できるようにする。 */
  reason: string;
  /**
   * いま開かれている全ファイルの dev:ino 集合を返す。
   * 取得に失敗した場合は null (呼び出し側は安定待ちのみで判定する)。
   */
  snapshot(): Promise<Set<FileKey> | null>;
}

/** /proc 直下の数字ディレクトリ = プロセス ID の一覧。読めなければ null。 */
function listPids(): string[] | null {
  try {
    const pids: string[] = [];
    for (const e of Deno.readDirSync("/proc")) {
      if (e.isDirectory && /^\d+$/.test(e.name)) pids.push(e.name);
    }
    return pids;
  } catch {
    return null;
  }
}

/**
 * コンテナがホストのプロセス空間を共有しているとみなす下限プロセス数。
 *
 * 分離されたコンテナ内から見えるのは自分と子プロセスの数個だけであり、
 * その状態で「利用可能」と誤判定すると、smbd の書き込みが見えないまま
 * 短い待ち時間で移動してしまう。実機 (QTS) では数百プロセスが見える。
 */
const MIN_HOST_PIDS = 15;

const disabled = (reason: string): HandleChecker => ({
  available: false,
  reason,
  snapshot: () => Promise.resolve(null),
});

/** 環境を調べてハンドル検知の利用可否を確定する。起動時に一度だけ呼ぶ。 */
export function detectHandleChecker(mode: HandleCheckMode): HandleChecker {
  if (mode === "off") {
    return disabled("設定 (HANDLE_CHECK=off) で無効化されている");
  }
  const pids = listPids();
  if (pids === null) {
    return disabled("/proc を読めない (実行権限を確認)");
  }
  if (mode === "auto" && pids.length < MIN_HOST_PIDS) {
    return disabled(
      `ホストのプロセスが見えない (可視プロセス ${pids.length} 個)。` +
        "compose に pid: host と cap_add: SYS_PTRACE を追加する",
    );
  }
  // 他プロセスの fd 一覧が読めるかを確認する。root どうしなら大半は読めるが、
  // dumpable でないプロセスには CAP_SYS_PTRACE が要る。
  let readable = 0;
  for (const pid of pids) {
    try {
      [...Deno.readDirSync(`/proc/${pid}/fd`)];
      readable++;
    } catch {
      // 読めないプロセスがあっても、大半が読めれば実用上は足りる
    }
  }
  // 自分しか読めない = smbd の書き込みが見えないので誤検知しかしない。
  // on は「環境の判定を信用しない」強制モード (テスト用) なので通す。
  if (mode === "auto" && readable <= 1) {
    return disabled(
      "他プロセスの fd を読む権限がない。cap_add: SYS_PTRACE を確認する",
    );
  }
  return {
    available: true,
    reason: `fd を読めるプロセス ${readable}/${pids.length}`,
    snapshot: takeSnapshot,
  };
}

/** 全プロセスの fd を走査し、開かれている通常ファイルの dev:ino を集める。 */
async function takeSnapshot(): Promise<Set<FileKey> | null> {
  const pids = listPids();
  if (pids === null) {
    log.warn("オープンハンドルを取得できない。この巡回は安定待ちで判定する");
    return null;
  }
  const open = new Set<FileKey>();
  for (const pid of pids) {
    const fdDir = `/proc/${pid}/fd`;
    let fds: Deno.DirEntry[];
    try {
      fds = [...Deno.readDirSync(fdDir)];
    } catch {
      continue; // 走査中に終了したプロセスや、権限の無いプロセスは飛ばす
    }
    for (const fd of fds) {
      const link = `${fdDir}/${fd.name}`;
      let target: string;
      try {
        target = await Deno.readLink(link);
      } catch {
        continue;
      }
      // ソケット (socket:[...]) やパイプ、疑似ファイルは対象外。
      // stat の回数を抑えるため、明らかに無関係なものを先に落とす。
      if (!target.startsWith("/")) continue;
      if (
        target.startsWith("/dev/") || target.startsWith("/proc/") ||
        target.startsWith("/sys/")
      ) continue;
      try {
        // /proc の fd リンクを stat すると、名前空間をまたいでも
        // 実体の dev と inode が得られる
        const st = await Deno.stat(link);
        if (st.isFile) open.add(fileKey(st.dev, st.ino));
      } catch {
        // fd が閉じられた直後などは無視してよい
      }
    }
  }
  return open;
}
