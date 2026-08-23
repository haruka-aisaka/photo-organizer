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
  // 年月日が 0 のものは「未設定」を意味する。
  // 下限を 1800 にしているのは、フィルム写真をスキャンして
  // 撮影年を書き込んだファイルを取りこぼさないため。
  if (year < 1800 || year > 9999) return null;
  if (month < 1 || month > 12) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  // 存在しない日付 (2月30日など) を弾く。
  // 放置すると実在しない日付のフォルダが作られる。
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;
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
/**
 * exiftool に渡す固定の引数。
 *
 * **`-fast2` を付けてはならない。**
 *
 * `-fast2` は「メタデータ以降を読まない」最適化だが、MP4 / MOV で
 * `moov` アトムが `mdat` の後ろにあるファイルの日時を取り逃す。
 * 実機の動画 14 本で検証したところ 6 本 (ドローン、スマホの一部、
 * 写真共有サービスからの書き出し) が日時を読めず `_no_date` に落ちた。
 * 一方で速度上の利点は測定できなかった
 * (動画 1.3GB、20MB の静止画 30 枚のいずれでも有意差なし)。
 * 失うものが大きく得るものが無いため使わない。
 */
export const EXIFTOOL_ARGS: readonly string[] = [
  "-json",
  "-q", // 「N image files read」等の進捗表示を抑制する (警告・エラーは残る)
  "-charset",
  "filename=utf8",
  "-api",
  "largefilesupport=1",
  // QuickTime の日時は仕様上 UTC で記録される。ローカル時刻に変換させる
  "-api",
  "QuickTimeUTC=1",
  ...DATE_TAGS.map((tag) => `-${tag}`),
  "-MIMEType",
  "-@",
  "-", // 対象ファイルは stdin から受け取る (ARG_MAX と引用符の問題を回避)
];

export async function readBatch(paths: string[]): Promise<ExifResult[]> {
  if (paths.length === 0) return [];

  const cmd = new Deno.Command("exiftool", {
    args: [...EXIFTOOL_ARGS],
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
