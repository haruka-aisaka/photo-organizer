import { log } from "./log.ts";

/** 撮影日時 (ローカル壁時計)。タイムゾーン計算は行わず、表記をそのまま使う。 */
export interface Timestamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface ExifResult {
  path: string;
  /** 撮影日時。読み取れなかった場合は null。 */
  timestamp: Timestamp | null;
  /** どのタグを採用したか (ログ・デバッグ用)。 */
  source: string | null;
  mimeType: string | null;
}

/**
 * exiftool の日時文字列を解析する。
 * 例: "2026:08:22 14:30:15", "2026:08:22 14:30:15.42+09:00"
 * 未設定を意味する "0000:00:00 00:00:00" 等は null を返す。
 */
export function parseExifDate(raw: unknown): Timestamp | null {
  if (typeof raw !== "string") return null;
  const m = raw.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
  // 年月日が 0 のものは「未設定」を意味する
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) return null;
  return { year, month, day, hour, minute, second };
}

/** 採用するタグの優先順位。先に見つかったものを使う。 */
const DATE_TAGS = [
  "DateTimeOriginal",
  "CreateDate",
  "MediaCreateDate",
  "TrackCreateDate",
] as const;

/**
 * exiftool を 1 回だけ起動して複数ファイルのメタデータをまとめて取得する。
 * ファイルごとに exiftool を起動すると Perl の起動コストが支配的になるため、
 * 大量移行を現実的な時間で終わらせるにはバッチ化が必須である。
 */
export async function readBatch(paths: string[]): Promise<ExifResult[]> {
  if (paths.length === 0) return [];

  const cmd = new Deno.Command("exiftool", {
    args: [
      "-json",
      "-q", // 「N image files read」等の進捗表示を抑制する (警告・エラーは残る)
      "-fast2", // メタデータ以降を読まない。RAW で特に効く
      "-charset",
      "filename=utf8",
      "-api",
      "largefilesupport=1",
      // QuickTime の日時は仕様上 UTC で記録される。ローカル時刻に変換させる
      "-api",
      "QuickTimeUTC=1",
      "-DateTimeOriginal",
      "-CreateDate",
      "-MediaCreateDate",
      "-TrackCreateDate",
      "-MIMEType",
      "-@",
      "-", // 対象ファイルは stdin から受け取る (ARG_MAX と引用符の問題を回避)
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });

  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(paths.join("\n") + "\n"));
  await writer.close();

  const { code, stdout, stderr } = await child.output();
  const err = new TextDecoder().decode(stderr).trim();
  const out = new TextDecoder().decode(stdout).trim();

  // exiftool は一部ファイルの読み取りに失敗しても非 0 を返す。
  // 読めたぶんは JSON に含まれるため、出力があれば処理を続行する。
  if (err) log.warn("exiftool からの警告", { detail: err.slice(0, 2000) });
  if (!out) {
    log.error("exiftool が出力を返さなかった", { code, count: paths.length });
    return paths.map((p) => ({
      path: p,
      timestamp: null,
      source: null,
      mimeType: null,
    }));
  }

  let parsed: Record<string, unknown>[];
  try {
    parsed = JSON.parse(out);
  } catch (e) {
    log.error("exiftool の JSON を解析できなかった", { error: String(e) });
    return paths.map((p) => ({
      path: p,
      timestamp: null,
      source: null,
      mimeType: null,
    }));
  }

  const byPath = new Map<string, ExifResult>();
  for (const entry of parsed) {
    const source = typeof entry.SourceFile === "string"
      ? entry.SourceFile
      : null;
    if (!source) continue;
    let timestamp: Timestamp | null = null;
    let usedTag: string | null = null;
    for (const tag of DATE_TAGS) {
      timestamp = parseExifDate(entry[tag]);
      if (timestamp) {
        usedTag = tag;
        break;
      }
    }
    byPath.set(source, {
      path: source,
      timestamp,
      source: usedTag,
      mimeType: typeof entry.MIMEType === "string" ? entry.MIMEType : null,
    });
  }

  // exiftool が返さなかったファイル (完全に読めなかったもの) も結果に含める
  return paths.map((p) =>
    byPath.get(p) ?? { path: p, timestamp: null, source: null, mimeType: null }
  );
}
