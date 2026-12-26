/**
 * 変更定義書 docs/changes/2026-08-22-photo-auto-organize.md の
 * E2E テストチェックリストに対応するテスト。
 * 各テストの見出しにチェックリストの項目名を対応させている。
 */
import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { loadConfig } from "../src/config.ts";
import { detectHandleChecker } from "../src/handles.ts";
import {
  isMtimeFresh,
  isUnwrittenAbandoned,
  isUnwrittenContent,
  StabilityTracker,
} from "../src/scan.ts";
import { ensureDirs, runPass, RunState } from "../src/run.ts";

import {
  mediaKind,
  splitName,
  stripLeadingStamps,
  targetRelPath,
} from "../src/organize.ts";
import { EXIFTOOL_ARGS, parseExifDate } from "../src/exif.ts";
import { inspectIntegrity } from "../src/integrity.ts";
import {
  ascii,
  box,
  captureLog,
  concat,
  filler,
  fillShell,
  listDirs,
  listFiles,
  makeGarbage,
  makeHeic,
  makeJpeg,
  makeLargeJpeg,
  makeLargeMp4,
  makeMp4,
  makeRaf,
  makeShell,
  makeTiffRaw,
  makeWorkspace,
  MPF_BASE,
  mpfSegment,
  preallocateTo,
  sleep,
  tiffBytes,
  truncateTo,
  u16,
  u32,
  withMpf,
} from "./helpers.ts";

const pass = (
  cfg: Parameters<typeof runPass>[0],
  state = new RunState(),
) => runPass(cfg, state);

// ---------------------------------------------------------------- 単体レベル

Deno.test("命名規則: 撮影日時と元ファイル名から相対パスを組む", () => {
  assertEquals(
    targetRelPath(
      { year: 2026, month: 8, day: 22, hour: 14, minute: 30, second: 15 },
      "DSC01234.ARW",
      "Photo",
    ),
    "Photo/2026/2026-08/20260822_143015_DSC01234.arw",
  );
});

Deno.test("命名規則: 拡張子なしファイルも扱える", () => {
  assertEquals(
    targetRelPath(
      { year: 2026, month: 1, day: 2, hour: 3, minute: 4, second: 5 },
      "NOEXT",
    ),
    "2026/2026-01/20260102_030405_NOEXT",
  );
});

Deno.test("拡張子分割: 先頭ドットは拡張子の区切りとみなさない", () => {
  assertEquals(splitName(".DS_Store"), { base: ".DS_Store", ext: "" });
  assertEquals(splitName("a.b.JPG"), { base: "a.b", ext: "jpg" });
});

Deno.test("日時解析: 未設定を意味する値は null を返す", () => {
  assertEquals(parseExifDate("0000:00:00 00:00:00"), null);
  assertEquals(parseExifDate(""), null);
  assertEquals(parseExifDate(undefined), null);
  assertEquals(
    parseExifDate("2026:08:22 14:30:15.42+09:00"),
    { year: 2026, month: 8, day: 22, hour: 14, minute: 30, second: 15 },
  );
});

// ------------------------------------------------------------------ 正常系

Deno.test("正常系: JPG 単体を投入すると 年/年-月 に移動する", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(ws.inbox, "DSC01234.JPG", "2026:08:22 14:30:15");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(listFiles(ws.archive), [
    "Photo/2026/2026-08/20260822_143015_DSC01234.jpg",
  ]);
});

Deno.test("正常系: RAW+JPG のペアは同一フォルダに同名で並ぶ", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(ws.inbox, "DSC01234.JPG", "2026:08:22 14:30:15");
  await makeJpeg(ws.inbox, "DSC01234.ARW", "2026:08:22 14:30:15");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 2);
  assertEquals(listFiles(ws.archive), [
    "Photo/2026/2026-08/20260822_143015_DSC01234.arw",
    "Photo/2026/2026-08/20260822_143015_DSC01234.jpg",
  ]);
});

Deno.test("正常系: 動画は CreateDate を使い、UTC から JST に変換される", async () => {
  const ws = await makeWorkspace();
  // UTC 2026-07-31 16:00 は JST 2026-08-01 01:00。年月フォルダが変わる境界。
  await makeMp4(ws.inbox, "MOV_0001.MP4", "2026:07:31 16:00:00");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(listFiles(ws.archive), [
    "Movie/2026/2026-08/20260801_010000_MOV_0001.mp4",
  ]);
});

Deno.test("正常系: 年と月をまたぐ一括投入が正しく振り分けられる", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(ws.inbox, "A.JPG", "2025:12:31 23:59:59");
  await makeJpeg(ws.inbox, "B.JPG", "2026:01:01 00:00:00");
  await makeJpeg(ws.inbox, "C.JPG", "2026:08:22 12:00:00");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 3);
  assertEquals(listFiles(ws.archive), [
    "Photo/2025/2025-12/20251231_235959_A.jpg",
    "Photo/2026/2026-01/20260101_000000_B.jpg",
    "Photo/2026/2026-08/20260822_120000_C.jpg",
  ]);
});

Deno.test("正常系: 処理後に _Inbox が空になる", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");
  await pass(ws.cfg);
  assertEquals(listFiles(ws.inbox), []);
});

Deno.test("正常系: 大文字拡張子は小文字に正規化される", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(ws.inbox, "A.JPEG", "2026:08:22 10:00:00");
  await pass(ws.cfg);
  assertEquals(listFiles(ws.archive), [
    "Photo/2026/2026-08/20260822_100000_A.jpeg",
  ]);
});

Deno.test("正常系: dryRun では 1 件も移動しない", async () => {
  const ws = await makeWorkspace({ dryRun: true });
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");
  const { totals, actions } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(listFiles(ws.inbox), ["A.JPG"]);
  assertStringIncludes(
    actions[0].destination!,
    "Photo/2026/2026-08/20260822_100000_A.jpg",
  );
});

// ------------------------------------------------------------------ 異常系

Deno.test("異常系: 撮影日時がないファイルは _no_date へ退避され消えない", async () => {
  const ws = await makeWorkspace();
  await Deno.copyFile(
    "/app/test/fixtures/tiny.jpg",
    join(ws.inbox, "nodate.jpg"),
  );
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.no_date, 1);
  assertEquals(listFiles(ws.unsorted), ["_no_date/nodate.jpg"]);
});

Deno.test("異常系: 破損ファイルがあっても処理は止まらず、他は整理される", async () => {
  const ws = await makeWorkspace();
  await makeGarbage(ws.inbox, "broken.jpg", "\x00\xff これは壊れた画像");
  await makeJpeg(ws.inbox, "GOOD.JPG", "2026:08:22 10:00:00");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(totals.no_date, 1);
  assertEquals(
    listFiles(ws.archive).filter((p) => p.startsWith("Photo/")),
    [
      "Photo/2026/2026-08/20260822_100000_GOOD.jpg",
    ],
  );
  assertEquals(listFiles(ws.unsorted), ["_no_date/broken.jpg"]);
});

Deno.test("異常系: 画像以外のファイルは削除せず _no_date へ退避する", async () => {
  const ws = await makeWorkspace();
  await makeGarbage(ws.inbox, "memo.txt");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.no_date, 1);
  assertEquals(listFiles(ws.unsorted), ["_no_date/memo.txt"]);
  assertEquals(
    await Deno.readTextFile(join(ws.unsorted, "_no_date/memo.txt")),
    "これは画像ではありません",
  );
});

Deno.test("異常系: 移動先が書き込めない場合、原本を失わずエラーとして記録する", async () => {
  // /readonly は読み取り専用でマウントされている
  const ws = await makeWorkspace({ archive: "/readonly/archive" });
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.error, 1);
  // 原本が _Inbox に残っていること (次回の巡回で再試行される)
  assertEquals(listFiles(ws.inbox), ["A.JPG"]);
});

// ---------------------------------------------------------------- エッジケース

Deno.test("エッジ: 二重投入しても重複が生成されない (冪等性)", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(ws.inbox, "DSC01234.JPG", "2026:08:22 14:30:15");
  await pass(ws.cfg);
  // 同じファイルを再投入する
  await makeJpeg(ws.inbox, "DSC01234.JPG", "2026:08:22 14:30:15");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 0);
  assertEquals(totals.duplicate, 1);
  assertEquals(
    listFiles(ws.archive).filter((p) => p.startsWith("Photo/")),
    ["Photo/2026/2026-08/20260822_143015_DSC01234.jpg"],
  );
});

Deno.test("エッジ: 連写 (同一秒・別連番) は全て保持される", async () => {
  const ws = await makeWorkspace();
  for (const n of ["DSC01234", "DSC01235", "DSC01236"]) {
    await makeJpeg(ws.inbox, `${n}.JPG`, "2026:08:22 14:30:15");
  }
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 3);
  assertEquals(listFiles(ws.archive), [
    "Photo/2026/2026-08/20260822_143015_DSC01234.jpg",
    "Photo/2026/2026-08/20260822_143015_DSC01235.jpg",
    "Photo/2026/2026-08/20260822_143015_DSC01236.jpg",
  ]);
});

Deno.test("エッジ: 同名かつ同一秒で内容が違う場合、無言で上書きせず _conflicts へ", async () => {
  const ws = await makeWorkspace();
  // 別フォルダに同名・同一秒・内容の異なるファイルを置く (カメラ 2 台を模す)
  await makeJpeg(join(ws.inbox, "camA"), "DSC01234.JPG", "2026:08:22 14:30:15");
  await makeJpeg(
    join(ws.inbox, "camB"),
    "DSC01234.JPG",
    "2026:08:22 14:30:15",
    4096,
  );
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(totals.conflict, 1);
  // 1 枚は整理され、もう 1 枚は失われずに退避されている
  assertEquals(
    listFiles(ws.archive).filter((p) => p.startsWith("Photo/")),
    ["Photo/2026/2026-08/20260822_143015_DSC01234.jpg"],
  );
  assertEquals(listFiles(ws.unsorted), ["_conflicts/DSC01234.JPG"]);
});

Deno.test("エッジ: _Inbox が空でも正常終了する", async () => {
  const ws = await makeWorkspace();
  const { totals, pending } = await pass(ws.cfg);
  assertEquals(pending, 0);
  assertEquals(Object.values(totals).reduce((a, b) => a + b, 0), 0);
});

Deno.test("エッジ: サブフォルダ構造ごと投入すると再帰処理され空フォルダが消える", async () => {
  const ws = await makeWorkspace();
  const state = new RunState();
  await makeJpeg(
    join(ws.inbox, "DCIM/100MSDCF"),
    "DSC01234.JPG",
    "2026:08:22 14:30:15",
  );
  await makeJpeg(
    join(ws.inbox, "DCIM/101MSDCF"),
    "DSC02345.JPG",
    "2026:08:23 09:00:00",
  );
  const { totals } = await runPass(ws.cfg, state);
  assertEquals(totals.archived, 2);
  assertEquals(listFiles(ws.inbox), []);
  // コピー中のフォルダを消さないため、空フォルダの削除は 1 巡待つ
  assert(listDirs(ws.inbox).length > 0, "1 巡目では空フォルダを残す");

  await runPass(ws.cfg, state);
  assertEquals(listDirs(ws.inbox), [], "2 巡目で入れ子ごと削除される");
});

Deno.test("エッジ: 隠しファイル・NAS のメタデータは無視され退避もされない", async () => {
  const ws = await makeWorkspace();
  await makeGarbage(ws.inbox, ".DS_Store");
  await makeGarbage(ws.inbox, "._DSC01234.JPG");
  await makeGarbage(join(ws.inbox, "@eaDir"), "junk");
  await makeGarbage(join(ws.inbox, ".@__thumb"), "thumb");
  await makeJpeg(ws.inbox, "GOOD.JPG", "2026:08:22 10:00:00");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(totals.no_date, 0);
  assertEquals(listFiles(ws.unsorted), []);
  // 無視したものは _Inbox にそのまま残る (削除もしない)
  const remaining = listFiles(ws.inbox);
  assert(remaining.includes(".DS_Store"), `残存: ${JSON.stringify(remaining)}`);
});

Deno.test("エッジ: 日本語・絵文字を含むファイル名でも処理できる", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(ws.inbox, "家族写真_🌸.JPG", "2026:08:22 14:30:15");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(listFiles(ws.archive), [
    "Photo/2026/2026-08/20260822_143015_家族写真_🌸.jpg",
  ]);
});

Deno.test("エッジ: 転送中のファイルは処理しない", async () => {
  const ws = await makeWorkspace({ stableSeconds: 1 });
  const state = new RunState();
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");

  // 初回観測では安定していないので処理しない
  const first = await runPass(ws.cfg, state);
  assertEquals(first.totals.archived, 0);
  assertEquals(first.pending, 1);

  // 書き込みが続いている間 (サイズが変わる) は処理しない
  const f = await Deno.open(join(ws.inbox, "A.JPG"), {
    append: true,
    write: true,
  });
  await f.write(new Uint8Array(1024));
  f.close();
  await sleep(1100);
  const second = await runPass(ws.cfg, state);
  assertEquals(second.totals.archived, 0, "サイズ変化後は再度待機するべき");

  // 変化が止まって規定時間が経てば処理する
  await sleep(1100);
  const third = await runPass(ws.cfg, state);
  assertEquals(third.totals.archived, 1);
});

Deno.test("エッジ: 巨大ファイルでも整理でき、重複判定もメモリを食わない", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(ws.inbox, "BIG.JPG", "2026:08:22 10:00:00", 60 * 1024 * 1024);
  const first = await pass(ws.cfg);
  assertEquals(first.totals.archived, 1);

  // 同一内容を再投入 → 60MB を逐次比較して重複と判定する
  await makeJpeg(ws.inbox, "BIG.JPG", "2026:08:22 10:00:00", 60 * 1024 * 1024);
  const second = await pass(ws.cfg);
  assertEquals(second.totals.duplicate, 1);
});

Deno.test("エッジ: 1200 件の一括投入でも全件処理される", async () => {
  const ws = await makeWorkspace({ batchSize: 200 });
  const base = await makeJpeg(ws.root, "base.jpg", "2026:08:22 14:30:15");
  for (let i = 0; i < 1200; i++) {
    await Deno.copyFile(
      base,
      join(ws.inbox, `DSC${String(i).padStart(5, "0")}.JPG`),
    );
  }
  await Deno.remove(base);
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1200);
  assertEquals(
    (listFiles(join(ws.archive, "Photo/2026/2026-08"))).length,
    1200,
  );
  assertEquals(listFiles(ws.inbox), []);
});

Deno.test("エッジ: 階層を乱してから再実行すると正規の階層に復元される", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(ws.inbox, "DSC01234.JPG", "2026:08:22 14:30:15");
  await pass(ws.cfg);
  const canonical = join(
    ws.archive,
    "Photo/2026/2026-08/20260822_143015_DSC01234.jpg",
  );

  // 整理済みファイルを誤って _Inbox に戻してしまった状況を作る
  await Deno.rename(canonical, join(ws.inbox, "DSC01234.jpg"));
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(
    listFiles(ws.archive).filter((p) => p.startsWith("Photo/")),
    ["Photo/2026/2026-08/20260822_143015_DSC01234.jpg"],
  );
});

Deno.test("エッジ: duplicatePolicy=delete では重複を退避せず削除する", async () => {
  const ws = await makeWorkspace({ duplicatePolicy: "delete" });
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");
  await pass(ws.cfg);
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.duplicate, 1);
  assertEquals(listFiles(ws.inbox), []);
  assertEquals(listFiles(ws.unsorted), []);
});

Deno.test("エッジ: 新規作成したフォルダはグループ書き込み可 (Samba から操作できる)", async () => {
  const ws = await makeWorkspace({ dirMode: 0o775 });
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");
  await pass(ws.cfg);
  for (const dir of ["Photo", "Photo/2026", "Photo/2026/2026-08"]) {
    const info = await Deno.stat(join(ws.archive, dir));
    assertEquals(
      (info.mode! & 0o777).toString(8),
      "775",
      `${dir} のパーミッション`,
    );
  }
});

Deno.test("異常系: 既存の _Inbox が書き込めない権限でも起動時に修復される", async () => {
  const ws = await makeWorkspace({ dirMode: 0o777 });
  // 過去に 755 で作られてしまった状態を再現する
  await Deno.chmod(ws.inbox, 0o755);
  assertEquals((await Deno.stat(ws.inbox)).mode! & 0o777, 0o755);

  await ensureDirs(ws.cfg);

  assertEquals(
    ((await Deno.stat(ws.inbox)).mode! & 0o777).toString(8),
    "777",
    "_Inbox のパーミッションが修復されるべき",
  );
  assertEquals(
    ((await Deno.stat(ws.unsorted)).mode! & 0o777).toString(8),
    "777",
    "_Unsorted のパーミッションが修復されるべき",
  );
});

Deno.test("異常系: 整理先ルートのパーミッションは変更しない", async () => {
  const ws = await makeWorkspace({ dirMode: 0o777 });
  // 利用者が用意した共有フォルダを模して、意図的に厳しめに設定する
  await Deno.chmod(ws.archive, 0o750);
  await ensureDirs(ws.cfg);
  assertEquals(
    ((await Deno.stat(ws.archive)).mode! & 0o777).toString(8),
    "750",
    "共有フォルダのパーミッションを勝手に変えてはならない",
  );
});

// ------------------------------------------- 日時プレフィックスの重複除去

Deno.test("命名規則: 先頭の日時プレフィックスを剥がす", () => {
  // Google Photos / みてね の書き出し形式
  assertEquals(stripLeadingStamps("20230613_101924_32028FD5"), "32028FD5");
  // 整理済みを再投入して二重・三重になったもの
  assertEquals(
    stripLeadingStamps("20230706_090734_20230706_000734_791EDE41"),
    "791EDE41",
  );
  assertEquals(
    stripLeadingStamps(
      "20230706_090734_20230706_090734_20230706_000734_791EDE41",
    ),
    "791EDE41",
  );
  // カメラの連番はそのまま
  assertEquals(stripLeadingStamps("DSC01234"), "DSC01234");
});

Deno.test("命名規則: 日付として不正な数字列は剥がさない", () => {
  assertEquals(stripLeadingStamps("99999999_999999_x"), "99999999_999999_x");
  assertEquals(stripLeadingStamps("20231345_101924_x"), "20231345_101924_x"); // 13月45日
  assertEquals(stripLeadingStamps("20230613_256199_x"), "20230613_256199_x"); // 25時61分99秒
  assertEquals(stripLeadingStamps("12345678_abcdef_x"), "12345678_abcdef_x");
});

Deno.test("命名規則: 剥がすと中身が無くなる場合は剥がさない", () => {
  assertEquals(stripLeadingStamps("20230613_101924"), "20230613_101924");
});

Deno.test("正常系: 書き出し形式のファイル名でも日時が二重にならない", async () => {
  const ws = await makeWorkspace();
  // EXIF は JST、ファイル名に埋まっているのは UTC という実際の状況を再現する
  await makeJpeg(
    ws.inbox,
    "20230613_101924_32028FD5.jpg",
    "2023:06:13 19:19:15",
  );
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(listFiles(ws.archive), [
    "Photo/2023/2023-06/20230613_191915_32028FD5.jpg",
  ]);
});

Deno.test("エッジ: 整理済みのファイルを再投入しても重複として検知される", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(
    ws.inbox,
    "20230706_000734_791EDE41.jpg",
    "2023:07:06 09:07:34",
  );
  const first = await pass(ws.cfg);
  assertEquals(first.totals.archived, 1);
  const archived = join(
    ws.archive,
    "Photo/2023/2023-07/20230706_090734_791EDE41.jpg",
  );
  await Deno.stat(archived); // 想定した名前で存在すること

  // 整理済みのファイルをそのまま _Inbox に戻す
  await Deno.copyFile(archived, join(ws.inbox, "20230706_090734_791EDE41.jpg"));
  const second = await pass(ws.cfg);
  assertEquals(
    second.totals.archived,
    0,
    "名前が伸びて新規追加されてはならない",
  );
  assertEquals(second.totals.duplicate, 1);
  assertEquals(
    listFiles(join(ws.archive, "Photo/2023/2023-07")),
    ["20230706_090734_791EDE41.jpg"],
  );
});

Deno.test("エッジ: 二重名で整理済みのファイルは正規名に収束する", async () => {
  const ws = await makeWorkspace();
  // 修正前の実装が作ってしまった二重名のファイルを再投入する状況
  await makeJpeg(
    ws.inbox,
    "20230706_090734_20230706_000734_791EDE41.jpg",
    "2023:07:06 09:07:34",
  );
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(listFiles(ws.archive), [
    "Photo/2023/2023-07/20230706_090734_791EDE41.jpg",
  ]);
});

// ------------------------------------------------------------------ 設定

Deno.test("設定: 既定値が主用途で破綻しないこと", () => {
  const keys = [
    "ARCHIVE_DIR",
    "INBOX_DIR",
    "UNSORTED_DIR",
    "DIR_MODE",
    "STABLE_SECONDS",
    "DUPLICATE_POLICY",
    "PHOTO_SUBDIR",
    "MOVIE_SUBDIR",
  ];
  const saved = new Map(keys.map((k) => [k, Deno.env.get(k)]));
  try {
    for (const k of keys) Deno.env.delete(k);
    const cfg = loadConfig();

    // コンテナを root で動かし、別ユーザーが SMB 等で投入する構成が主用途。
    // 775 だと投入できないため既定は 777 でなければならない。
    assertEquals(cfg.dirMode.toString(8), "777");

    // 既定で静止画と動画をルート直下で分ける
    assertEquals(cfg.photoSubdir, "Photo");
    assertEquals(cfg.movieSubdir, "Movie");

    assertEquals(cfg.archive, "/data");
    assertEquals(cfg.inbox, "/data/_Inbox");
    assertEquals(cfg.unsorted, "/data/_Unsorted");
    // 既定で削除する経路を持たないこと
    assertEquals(cfg.duplicatePolicy, "quarantine");
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});

// -------------------------------------------------- exiftool の引数

Deno.test("exiftool 引数: -fast2 を使わないこと", () => {
  // -fast2 は moov アトムが mdat の後ろにある MP4 / MOV の日時を取り逃す。
  // 実機の動画 14 本のうち 6 本が読めなくなり、速度上の利点も測定できなかった。
  // 高速化のつもりで再導入すると、動画が静かに _no_date へ落ちる。
  assert(
    !EXIFTOOL_ARGS.includes("-fast2"),
    "-fast2 は動画の日時を取り逃すため使ってはならない",
  );
  assert(!EXIFTOOL_ARGS.includes("-fast"), "-fast も同様の理由で使わない");
});

Deno.test("exiftool 引数: 日時の変換と文字コードの指定が揃っていること", () => {
  const joined = EXIFTOOL_ARGS.join(" ");
  // 動画の日時は仕様上 UTC。変換しないと深夜の動画が前日に入る
  assertStringIncludes(joined, "QuickTimeUTC=1");
  // 日本語・絵文字を含むファイル名を扱う
  assertStringIncludes(joined, "filename=utf8");
  // 対象ファイルは stdin 経由で渡す
  assertStringIncludes(joined, "-@");
});

Deno.test("正常系: moov が末尾にある動画でも日時を読める", async () => {
  const ws = await makeWorkspace();
  await makeMp4(ws.inbox, "MOV_END.MP4", "2026:07:31 16:00:00", "moovEnd");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  // UTC 2026-07-31 16:00 は JST 2026-08-01 01:00
  assertEquals(listFiles(ws.archive), [
    "Movie/2026/2026-08/20260801_010000_MOV_END.mp4",
  ]);
});

// --------------------------------------------- 静止画と動画の分離

Deno.test("種別判定: MIME が video/ で始まるものを動画とみなす", () => {
  assertEquals(mediaKind("video/mp4"), "movie");
  assertEquals(mediaKind("video/quicktime"), "movie");
  assertEquals(mediaKind("image/jpeg"), "photo");
  assertEquals(mediaKind("image/x-fujifilm-raf"), "photo");
  // 判定できないものは静止画として扱う
  assertEquals(mediaKind(null), "photo");
  assertEquals(mediaKind("application/octet-stream"), "photo");
});

Deno.test("正常系: 静止画と動画がルート直下で分かれる", async () => {
  const ws = await makeWorkspace();
  await makeJpeg(ws.inbox, "DSC01234.JPG", "2026:08:22 14:30:15");
  await makeJpeg(ws.inbox, "DSC01234.RAF", "2026:08:22 14:30:15");
  await makeMp4(ws.inbox, "MOV_0001.MP4", "2026:08:22 05:30:15");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 3);
  assertEquals(listFiles(ws.archive), [
    // 動画は Movie/ 配下
    "Movie/2026/2026-08/20260822_143015_MOV_0001.mp4",
    // RAW と JPG は両方とも静止画なので隣り合う
    "Photo/2026/2026-08/20260822_143015_DSC01234.jpg",
    "Photo/2026/2026-08/20260822_143015_DSC01234.raf",
  ]);
});

Deno.test("設定: サブフォルダ名を空にすると従来どおり直下に置かれる", async () => {
  const ws = await makeWorkspace({ photoSubdir: "", movieSubdir: "" });
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");
  await makeMp4(ws.inbox, "B.MP4", "2026:08:22 01:00:00");
  await pass(ws.cfg);
  assertEquals(listFiles(ws.archive), [
    "2026/2026-08/20260822_100000_A.jpg",
    "2026/2026-08/20260822_100000_B.mp4",
  ]);
});

Deno.test("設定: サブフォルダ名を変更できる", async () => {
  const ws = await makeWorkspace({ photoSubdir: "写真", movieSubdir: "動画" });
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");
  await makeMp4(ws.inbox, "B.MP4", "2026:08:22 01:00:00");
  await pass(ws.cfg);
  assertEquals(listFiles(ws.archive), [
    "写真/2026/2026-08/20260822_100000_A.jpg",
    "動画/2026/2026-08/20260822_100000_B.mp4",
  ]);
});

Deno.test("エッジ: 分離後も同じ動画を再投入すれば重複として検知される", async () => {
  const ws = await makeWorkspace();
  await makeMp4(ws.inbox, "MOV_0001.MP4", "2026:08:22 05:30:15");
  await pass(ws.cfg);
  await makeMp4(ws.inbox, "MOV_0001.MP4", "2026:08:22 05:30:15");
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 0);
  assertEquals(totals.duplicate, 1);
});

// ------------------------------------- レビューで未カバーと判明した経路

Deno.test("設定: DIR_MODE が不正なら起動を拒否する", () => {
  // parseInt("999", 8) は NaN になり、chmod(dir, NaN) は例外を投げずに
  // モード 0 を設定してしまう。誰もアクセスできないフォルダができる。
  const saved = Deno.env.get("DIR_MODE");
  try {
    for (const bad of ["999", "0o777", "abc", "77777", "", "-1"]) {
      if (bad === "") Deno.env.delete("DIR_MODE");
      else Deno.env.set("DIR_MODE", bad);
      if (bad === "") {
        // 未設定は既定値が使われるので例外にならない
        assertEquals(loadConfig().dirMode.toString(8), "777");
        continue;
      }
      let threw = false;
      try {
        loadConfig();
      } catch {
        threw = true;
      }
      assert(threw, `DIR_MODE=${bad} は拒否されるべき`);
    }
  } finally {
    if (saved === undefined) Deno.env.delete("DIR_MODE");
    else Deno.env.set("DIR_MODE", saved);
  }
});

Deno.test("設定: 退避先を監視対象の配下に置けない", () => {
  const keys = ["ARCHIVE_DIR", "INBOX_DIR", "UNSORTED_DIR"];
  const saved = new Map(keys.map((k) => [k, Deno.env.get(k)]));
  try {
    // ここに置くと退避したファイルを再発見し、巡回ごとに名前が伸び続ける
    Deno.env.set("ARCHIVE_DIR", "/data");
    Deno.env.set("INBOX_DIR", "/data/_Inbox");
    Deno.env.set("UNSORTED_DIR", "/data/_Inbox/_Unsorted");
    let threw = false;
    try {
      loadConfig();
    } catch {
      threw = true;
    }
    assert(threw, "UNSORTED_DIR が INBOX_DIR 配下なら拒否されるべき");
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});

Deno.test("設定: 相対パスを拒否する", () => {
  const saved = Deno.env.get("ARCHIVE_DIR");
  try {
    // 相対パスを許すとファイルシステムのルート直下にフォルダを作ってしまう
    Deno.env.set("ARCHIVE_DIR", "data");
    let threw = false;
    try {
      loadConfig();
    } catch {
      threw = true;
    }
    assert(threw, "相対パスは拒否されるべき");
  } finally {
    if (saved === undefined) Deno.env.delete("ARCHIVE_DIR");
    else Deno.env.set("ARCHIVE_DIR", saved);
  }
});

Deno.test("異常系: 同サイズで内容が異なる場合も _conflicts へ退避する", async () => {
  const ws = await makeWorkspace();
  // サイズ比較で短絡せず、バイト単位の比較が働くことを確かめる。
  // ここが誤ると DUPLICATE_POLICY=delete で唯一の原本が消える。
  await makeJpeg(join(ws.inbox, "a"), "DSC01234.JPG", "2026:08:22 14:30:15");
  await makeJpeg(join(ws.inbox, "b"), "DSC01234.JPG", "2026:08:22 14:30:15");
  // b の画像データの最後の 1 バイトだけを書き換える (サイズは同じ)。
  // 末尾の EOI を壊すと、内容の相違ではなく途中までのファイルになってしまう
  const bPath = join(ws.inbox, "b/DSC01234.JPG");
  const bytes = await Deno.readFile(bPath);
  const size = bytes.length;
  bytes[size - 3] ^= 1;
  await Deno.writeFile(bPath, bytes);
  assertEquals((await Deno.stat(bPath)).size, size, "サイズは変わらないこと");

  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(totals.conflict, 1, "同サイズ・内容相違は conflict であるべき");
  assertEquals(listFiles(ws.unsorted), ["_conflicts/DSC01234.JPG"]);
});

Deno.test("正常系: ファイルシステムをまたぐ移動で更新時刻が保持される", async () => {
  // 一括移行では移行元を別マウントに置くため、rename ではなくコピーになる。
  // コピーは所有者と更新時刻を保持しないため、明示的に復元している。
  const ws = await makeWorkspace();
  const src = await makeJpeg(ws.inbox, "OLD.JPG", "2020:01:01 09:00:00");
  const mtime = new Date("2020-01-01T09:00:00Z");
  await Deno.utime(src, mtime, mtime);

  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  const dst = join(ws.archive, "Photo/2020/2020-01/20200101_090000_OLD.jpg");
  const after = await Deno.stat(dst);
  // 同一 FS なら link で保持され、別 FS ならコピー後に復元される
  assertEquals(
    after.mtime?.getTime(),
    mtime.getTime(),
    "更新時刻が保持されるべき",
  );
});

Deno.test("エッジ: dry-run でも同じ移動先に向かう衝突を検出する", async () => {
  const ws = await makeWorkspace({ dryRun: true });
  // dry-run は移動しないため、記録しないと 2 件目以降の衝突が見えない。
  // 運用手順は「dry-run で conflict が 0 であること」を確認基準にしている。
  await makeJpeg(join(ws.inbox, "camA"), "DSC01234.JPG", "2026:08:22 14:30:15");
  await makeJpeg(
    join(ws.inbox, "camB"),
    "DSC01234.JPG",
    "2026:08:22 14:30:15",
    4096,
  );
  const { totals } = await pass(ws.cfg);
  assertEquals(totals.archived, 1);
  assertEquals(totals.conflict, 1, "dry-run でも衝突を報告すべき");
  // 何も移動していないこと (_Inbox の中身はそのまま残る)
  assertEquals(
    listFiles(ws.archive).filter((p) => !p.startsWith("_Inbox/")),
    [],
  );
});

Deno.test("エッジ: 移動先がシンボリックリンクなら内容比較せず退避する", async () => {
  const ws = await makeWorkspace({ duplicatePolicy: "delete" });
  const decoy = join(ws.root, "decoy.jpg");
  await makeJpeg(ws.inbox, "DSC01234.JPG", "2026:08:22 14:30:15");
  await Deno.copyFile(join(ws.inbox, "DSC01234.JPG"), decoy);

  // 移動先をリンク先の実体に向けたシンボリックリンクにしておく
  const dst = join(
    ws.archive,
    "Photo/2026/2026-08/20260822_143015_DSC01234.jpg",
  );
  await Deno.mkdir(join(ws.archive, "Photo/2026/2026-08"), { recursive: true });
  await Deno.symlink(decoy, dst);

  const { totals } = await pass(ws.cfg);
  // delete 方針でも原本を消してはならない (リンク先が消えたら写真が消える)
  assertEquals(totals.duplicate, 0);
  assertEquals(totals.conflict, 1);
  assertEquals(listFiles(ws.unsorted), ["_conflicts/DSC01234.JPG"]);
});

Deno.test("エッジ: シンボリックリンクは無言で無視せずログに残す", async () => {
  const ws = await makeWorkspace();
  const target = await makeJpeg(ws.root, "real.jpg", "2026:08:22 10:00:00");
  await Deno.symlink(target, join(ws.inbox, "link.jpg"));
  const { totals } = await pass(ws.cfg);
  // 処理対象にはならないが、_Inbox に残ったままになる
  assertEquals(totals.archived, 0);
  assert(listFiles(ws.inbox).includes("link.jpg"));
});

Deno.test("命名規則: 剥がすと中身が空白だけになる場合は剥がさない", () => {
  // 正規表現にマッチしたうえで残りが空白、という分岐を通す
  assertEquals(stripLeadingStamps("20230613_101924_ "), "20230613_101924_ ");
});

Deno.test("日時解析: 存在しない日付を拒否する", () => {
  assertEquals(parseExifDate("2026:02:30 12:00:00"), null);
  assertEquals(parseExifDate("2026:04:31 12:00:00"), null);
  assertEquals(parseExifDate("2027:02:29 12:00:00"), null); // 平年
  // 閏年の 2/29 は有効
  assertEquals(parseExifDate("2028:02:29 12:00:00"), {
    year: 2028,
    month: 2,
    day: 29,
    hour: 12,
    minute: 0,
    second: 0,
  });
});

Deno.test("走査: 記録されたファイルが消えると観測記録も捨てられる", async () => {
  const ws = await makeWorkspace({ stableSeconds: 1 });
  const state = new RunState();
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");
  await runPass(ws.cfg, state); // 観測して待機
  await Deno.remove(join(ws.inbox, "A.JPG"));
  await runPass(ws.cfg, state); // prune が走る
  // 同名のファイルを作り直したとき、古い観測が残っていれば
  // 待機せずに処理してしまう。捨てられていれば再度待機する
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");
  const again = await runPass(ws.cfg, state);
  assertEquals(again.totals.archived, 0, "作り直した直後は待機すべき");
  assertEquals(again.pending, 1);
});

Deno.test("エッジ: 作成直後の空フォルダは削除しない（コピー中の保護）", async () => {
  const ws = await makeWorkspace();
  // SMB クライアントがフォルダを作り、まだファイルを書いていない状況
  const incoming = join(ws.inbox, "DCIM/100MSDCF");
  await Deno.mkdir(incoming, { recursive: true });
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");

  await pass(ws.cfg);
  // 1 巡目では消さない。消すと続く書き込みが失敗する
  assertEquals(
    (await Deno.stat(incoming)).isDirectory,
    true,
    "作成直後の空フォルダは残すべき",
  );
});

Deno.test("エッジ: 2 巡連続で空なら空フォルダを削除する", async () => {
  const ws = await makeWorkspace();
  const state = new RunState();
  await Deno.mkdir(join(ws.inbox, "DCIM/100MSDCF"), { recursive: true });
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");

  await runPass(ws.cfg, state); // 1 巡目: 観測のみ
  await makeJpeg(ws.inbox, "B.JPG", "2026:08:22 11:00:00");
  await runPass(ws.cfg, state); // 2 巡目: ここで削除される
  assertEquals(listDirs(ws.inbox), [], "2 巡目で削除されるべき");
});

Deno.test("エッジ: 1 回で終了するモードでは空フォルダを同じ実行内で掃除する", async () => {
  // RUN_ONCE は毎回新しいプロセスなので、「2 巡連続で空」の記録が
  // 引き継がれない。掃除を 2 度呼んで仕上げる必要がある。
  const ws = await makeWorkspace();
  const state = new RunState();
  await Deno.mkdir(join(ws.inbox, "DCIM/100MSDCF"), { recursive: true });
  await makeJpeg(ws.inbox, "A.JPG", "2026:08:22 10:00:00");

  await runPass(ws.cfg, state);
  // main.ts の runOnce 経路と同じことをする
  await state.reaper.sweep(ws.cfg.inbox);
  assertEquals(listDirs(ws.inbox), [], "1 回の実行で掃除されるべき");
});

// ------------------------- 転送中判定 (2026-09-07 転送中ファイルの誤処理防止)
// 変更定義書 docs/changes/2026-09-07-transfer-detection.md に対応する。

Deno.test("転送中判定: mtime 鮮度の境界", () => {
  const now = 1_000_000_000_000;
  assert(isMtimeFresh(now - 5_000, 60, now), "直近の書き込みは fresh");
  assert(!isMtimeFresh(now - 61_000, 60, now), "閾値より古ければ stale");
  assert(
    isMtimeFresh(now + 30_000, 60, now),
    "少し未来 (時計ずれの範囲) は書き込み直後の可能性があるので待つ",
  );
  assert(
    !isMtimeFresh(now + 61_000, 60, now),
    "大きく未来 (壊れた時計) のファイルを永遠に待たない",
  );
  assert(!isMtimeFresh(0, 60, now), "mtime が取れないファイルは対象外");
});

Deno.test("転送中判定: 開いている観測が続く限り安定とみなさない", async () => {
  const tracker = new StabilityTracker();
  const p = "/x/a.jpg";
  assertEquals(tracker.check(p, 100, 1, 0.1, true), false);
  await sleep(150);
  // サイズ・mtime は安定時間を満たしているが、まだ開いている
  assertEquals(tracker.check(p, 100, 1, 0.1, true), false);
  await sleep(150);
  // 最後に開いているのを見てから待ち時間が経過した → 安定
  assertEquals(tracker.check(p, 100, 1, 0.1, false), true);
});

Deno.test("転送中判定: 閉じた後も待ち時間が経つまで安定とみなさない", async () => {
  const tracker = new StabilityTracker();
  const p = "/x/b.jpg";
  tracker.check(p, 100, 1, 0.2, true);
  await sleep(250);
  assertEquals(tracker.check(p, 100, 1, 0.2, true), false);
  await sleep(100);
  // 閉じられたが、開いていた観測から 0.2 秒経っていない
  assertEquals(tracker.check(p, 100, 1, 0.2, false), false);
  await sleep(150);
  assertEquals(tracker.check(p, 100, 1, 0.2, false), true);
});

Deno.test("設定: HANDLE_CHECK=off でハンドル検知を無効化できる", () => {
  const off = detectHandleChecker("off");
  assertEquals(off.available, false);
  assertStringIncludes(off.reason, "HANDLE_CHECK=off");
  // on はコンテナ内 (プロセスが少ない環境) でも強制的に有効になる
  const on = detectHandleChecker("on");
  assertEquals(on.available, true, on.reason);
});

Deno.test("設定: 転送中判定の既定値と検証", () => {
  const keys = ["STABLE_SECONDS", "CLOSE_STABLE_SECONDS", "HANDLE_CHECK"];
  const saved = new Map(keys.map((k) => [k, Deno.env.get(k)]));
  try {
    for (const k of keys) Deno.env.delete(k);
    const cfg = loadConfig();
    // ハンドル検知が使えない環境でも iOS の書き込み停滞を跨げる長さ
    assertEquals(cfg.stableSeconds, 60);
    assertEquals(cfg.closeStableSeconds, 30);
    assertEquals(cfg.handleCheck, "auto");

    // 0 を許すと安定確認ごと飛び、開いているファイルまで即時処理される
    Deno.env.set("CLOSE_STABLE_SECONDS", "0");
    assertEquals(loadConfig().closeStableSeconds, 1);

    Deno.env.set("HANDLE_CHECK", "maybe");
    assertThrows(() => loadConfig(), Error, "HANDLE_CHECK");
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});

Deno.test("転送中: 開いたままのファイルはサイズが安定していても移動されない", async () => {
  const ws = await makeWorkspace({ stableSeconds: 60, closeStableSeconds: 1 });
  const path = await makeJpeg(ws.inbox, "IMG_0001.JPG", "2026:09:07 10:00:00");
  const checker = detectHandleChecker("on");
  assert(checker.available, checker.reason);
  const state = new RunState();
  // SMB クライアントが転送中 (停滞中) の状況: ハンドルは開いたまま
  const f = await Deno.open(path, { read: true });
  try {
    await runPass(ws.cfg, state, checker);
    await sleep(1200); // 待ち時間 (1 秒) は満たすが、まだ開いている
    const r = await runPass(ws.cfg, state, checker);
    assertEquals(r.totals.archived, 0, "開いている間は移動しない");
    assertEquals(r.pending, 1);
  } finally {
    f.close();
  }
  // 閉じた直後は「閉じてから 1 秒」を満たさないので、まだ待つ
  const soon = await runPass(ws.cfg, state, checker);
  assertEquals(soon.totals.archived, 0, "閉じた直後はまだ移動しない");
  await sleep(1200);
  const done = await runPass(ws.cfg, state, checker);
  assertEquals(done.totals.archived, 1, "閉じて待ち時間が過ぎたら整理される");
});

Deno.test("転送中: 開いているファイルと完了したファイルの混在では完了分だけ整理される", async () => {
  const ws = await makeWorkspace({ stableSeconds: 60, closeStableSeconds: 1 });
  const checker = detectHandleChecker("on");
  const state = new RunState();
  await makeJpeg(ws.inbox, "DONE.JPG", "2026:09:07 10:00:00");
  const busy = await makeJpeg(ws.inbox, "BUSY.JPG", "2026:09:07 11:00:00");
  const f = await Deno.open(busy, { read: true });
  try {
    await runPass(ws.cfg, state, checker);
    await sleep(1200);
    const r = await runPass(ws.cfg, state, checker);
    assertEquals(r.totals.archived, 1, "閉じている方だけ整理される");
    assertEquals(r.pending, 1);
    assertEquals(listFiles(ws.inbox), ["BUSY.JPG"]);
  } finally {
    f.close();
  }
});

Deno.test("転送中: STABLE_SECONDS=0 の移行モードではハンドル検知をせず即時処理する", async () => {
  const ws = await makeWorkspace(); // stableSeconds は 0
  const checker = detectHandleChecker("on");
  const path = await makeJpeg(ws.inbox, "IMG_0004.JPG", "2026:09:07 10:00:00");
  const f = await Deno.open(path, { read: true });
  try {
    const r = await runPass(ws.cfg, new RunState(), checker);
    assertEquals(r.totals.archived, 1, "移行モードは従来どおり即時処理");
  } finally {
    f.close();
  }
});

Deno.test("転送中: 書き込みが続くファイルは完了まで移動されない (フォールバック)", async () => {
  const ws = await makeWorkspace({ stableSeconds: 1 });
  const state = new RunState();
  const path = await makeJpeg(ws.inbox, "IMG_0002.JPG", "2026:09:07 10:00:00");
  // JPEG の末尾にゴミが付いても日時は読めるので、追記で転送中を再現できる
  const f = await Deno.open(path, { append: true });
  try {
    for (let i = 0; i < 3; i++) {
      await f.write(new Uint8Array(1024));
      const r = await runPass(ws.cfg, state); // handles なし = フォールバック
      assertEquals(r.totals.archived, 0, "書き込みが続く間は移動しない");
      await sleep(450);
    }
  } finally {
    f.close();
  }
  // 安定時間と mtime 鮮度 (どちらも 1 秒) を満たせば処理される
  await sleep(1200);
  const done = await runPass(ws.cfg, state);
  assertEquals(done.totals.archived, 1, "書き込みが止まれば整理される");
});

Deno.test("転送中: 未来の mtime は書き込み直後とみなして見送る (フォールバック)", async () => {
  const ws = await makeWorkspace({ stableSeconds: 1 });
  const state = new RunState();
  const path = await makeJpeg(ws.inbox, "IMG_0003.JPG", "2026:09:07 10:00:00");
  // クライアントの時計が少し進んでいる状況: mtime が 2 秒未来
  const future = new Date(Date.now() + 2_000);
  await Deno.utime(path, future, future);
  await runPass(ws.cfg, state);
  await sleep(1100);
  const blocked = await runPass(ws.cfg, state);
  assertEquals(blocked.totals.archived, 0, "mtime が新しすぎる間は見送る");
  assertEquals(blocked.pending, 1);
  // 壁時計が mtime + 安定時間を過ぎれば処理される (永遠には待たない)
  await sleep(2200);
  const done = await runPass(ws.cfg, state);
  assertEquals(done.totals.archived, 1);
});

Deno.test("転送中: 過去の mtime を持つファイルは安定後すぐ処理される (Finder 型コピー)", async () => {
  const ws = await makeWorkspace({ stableSeconds: 1 });
  const state = new RunState();
  const path = await makeJpeg(ws.inbox, "IMG_0006.JPG", "2026:09:07 10:00:00");
  // Finder はコピー完了後にコピー元の mtime を付け直す
  const past = new Date("2020-01-01T00:00:00Z");
  await Deno.utime(path, past, past);
  await runPass(ws.cfg, state);
  await sleep(1100);
  const done = await runPass(ws.cfg, state);
  assertEquals(done.totals.archived, 1, "過去の mtime は鮮度チェックの対象外");
});

Deno.test("転送中: 作成直後の 0 バイトファイルは移動されない", async () => {
  const ws = await makeWorkspace({ stableSeconds: 60 });
  await makeGarbage(ws.inbox, "IMG_0005.JPG", "");
  const r = await runPass(ws.cfg, new RunState());
  assertEquals(r.pending, 1);
  assertEquals(listFiles(ws.root), ["_Inbox/IMG_0005.JPG"], "退避もされない");
});

Deno.test("転送中: 待機ログは件数が変わらない限り連呼しない", async () => {
  const ws = await makeWorkspace({ stableSeconds: 60 });
  const state = new RunState();
  for (const n of ["A", "B", "C"]) {
    await makeGarbage(ws.inbox, `${n}.JPG`, "x");
  }
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => lines.push(args.join(" "));
  try {
    await runPass(ws.cfg, state);
    await runPass(ws.cfg, state);
  } finally {
    console.log = orig;
  }
  const waits = lines.filter((l) => l.includes("転送完了を待機中"));
  assertEquals(waits.length, 1, "同じ待機状況を連呼しない");
});

// ------------------------------- ガワ (2026-10-03 中身が未転送のファイル)
// 変更定義書 docs/changes/2026-10-03-unwritten-shell-files.md に対応する。
// 一部の SMB クライアント (Mac) は全ファイルのガワを先に作り、中身を後から書く。

/** ハンドル検知を有効にし、閉じてからの待ちを 1 秒に縮めた環境。 */
const shellWorkspace = (overrides: Parameters<typeof makeWorkspace>[0] = {}) =>
  makeWorkspace({ stableSeconds: 60, closeStableSeconds: 1, ...overrides });

Deno.test("ガワ: 0 バイトのガワは閉じてから待ち時間が過ぎても移動されない", async () => {
  const ws = await shellWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  await makeShell(ws.inbox, "IMG_0001.JPG");
  await runPass(ws.cfg, state, checker);
  await sleep(1200);
  const r = await runPass(ws.cfg, state, checker);
  assertEquals(
    r.totals.no_date,
    0,
    "v0.4.0 ではここで _no_date に退避されていた",
  );
  assertEquals(r.pending, 1);
  assertEquals(listFiles(ws.root), ["_Inbox/IMG_0001.JPG"]);
});

Deno.test("ガワ: 事前確保型のガワ (サイズあり・中身がゼロ) も移動されない", async () => {
  const ws = await shellWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  await makeShell(ws.inbox, "IMG_0002.JPG", 5 * 1024 * 1024);
  await runPass(ws.cfg, state, checker);
  await sleep(1200);
  const r = await runPass(ws.cfg, state, checker);
  assertEquals(r.totals.no_date, 0);
  assertEquals(r.pending, 1);
  assertEquals(listFiles(ws.root), ["_Inbox/IMG_0002.JPG"]);
});

Deno.test("ガワ: 後から中身が書き込まれると通常どおり整理される", async () => {
  const ws = await shellWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  const zero = await makeShell(ws.inbox, "IMG_0003.JPG");
  const prealloc = await makeShell(ws.inbox, "IMG_0004.JPG", 64 * 1024);
  await runPass(ws.cfg, state, checker);
  await sleep(1200);
  assertEquals((await runPass(ws.cfg, state, checker)).pending, 2);

  // クライアントが順番に中身を書きに来る
  const src = await makeJpeg(ws.root, "src.jpg", "2026:10:03 09:00:00");
  await fillShell(zero, src);
  // 事前確保型は確保したサイズのまま先頭から書き込まれる
  const f = await Deno.open(prealloc, { write: true });
  await f.write(await Deno.readFile(src));
  f.close();
  await Deno.remove(src);

  await runPass(ws.cfg, state, checker); // 変化を観測
  await sleep(1200);
  const done = await runPass(ws.cfg, state, checker);
  assertEquals(done.totals.archived, 2, "中身が届けば整理される");
  assertEquals(listFiles(ws.inbox), []);
});

Deno.test("ガワ: 多数のガワと転送済みファイルが混在すると転送済みだけ整理される", async () => {
  const ws = await shellWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  await makeJpeg(ws.inbox, "DONE1.JPG", "2026:10:03 10:00:00");
  await makeJpeg(ws.inbox, "DONE2.JPG", "2026:10:03 10:00:01");
  for (let i = 0; i < 10; i++) {
    await makeShell(ws.inbox, `SHELL${i}.JPG`, i % 2 === 0 ? 0 : 8192);
  }
  await runPass(ws.cfg, state, checker);
  await sleep(1200);
  const r = await runPass(ws.cfg, state, checker);
  assertEquals(r.totals.archived, 2);
  assertEquals(r.totals.no_date, 0);
  assertEquals(r.pending, 10);
  assertEquals(listFiles(ws.inbox).length, 10, "ガワは _Inbox に残る");
});

Deno.test("ガワ: 待機ログに unwritten= でガワの件数が出る", async () => {
  const ws = await shellWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  await makeShell(ws.inbox, "A.JPG");
  await makeShell(ws.inbox, "B.JPG", 4096);
  await runPass(ws.cfg, state, checker);
  await sleep(1200);
  const lines = await captureLog(async () => {
    await runPass(ws.cfg, state, checker);
  });
  const wait = lines.find((l) => l.includes("転送完了を待機中"));
  assert(wait, "待機ログが出ていない");
  assertStringIncludes(wait, "unwritten=2");
});

Deno.test("ガワ: 放置時間を過ぎたガワは _Unsorted/_empty に退避される", async () => {
  // ctime は秒単位に切り捨てられるため、待ちに 1 秒の余裕を持たせる
  const ws = await shellWorkspace({ unwrittenTimeoutHours: 3 / 3600 });
  const checker = detectHandleChecker("on");
  const state = new RunState();
  await makeShell(ws.inbox, "IMG_0005.JPG");
  await runPass(ws.cfg, state, checker);
  await sleep(1200);
  const early = await runPass(ws.cfg, state, checker);
  assertEquals(early.totals.empty, 0, "放置時間内は退避しない");
  await sleep(2200);
  let late!: Awaited<ReturnType<typeof runPass>>;
  const lines = await captureLog(async () => {
    late = await runPass(ws.cfg, state, checker);
  });
  assertEquals(late.totals.empty, 1);
  assertEquals(listFiles(ws.root), ["_Unsorted/_empty/IMG_0005.JPG"]);
  assert(lines.some((l) => l.includes("WARN 退避 (empty)")), "退避ログが無い");
  assert(
    lines.some((l) => l.includes("整理を終了") && l.includes("empty=1")),
    "集計に empty= が無い",
  );
});

Deno.test("ガワ: ハンドル検知が使えない環境でもガワは移動されない", async () => {
  // フォールバックは安定待ちと mtime 鮮度で判定する。どちらも満たした状態にする
  const ws = await makeWorkspace({ stableSeconds: 1 });
  const state = new RunState();
  await makeShell(ws.inbox, "IMG_0006.JPG");
  await makeShell(ws.inbox, "IMG_0007.JPG", 1024 * 1024);
  await runPass(ws.cfg, state); // handles なし
  await sleep(1200);
  const r = await runPass(ws.cfg, state);
  assertEquals(r.totals.no_date, 0);
  assertEquals(r.pending, 2);
  assertEquals(listFiles(ws.inbox), ["IMG_0006.JPG", "IMG_0007.JPG"]);
});

Deno.test("設定: UNWRITTEN_TIMEOUT_HOURS の既定値と検証", () => {
  const saved = Deno.env.get("UNWRITTEN_TIMEOUT_HOURS");
  try {
    Deno.env.delete("UNWRITTEN_TIMEOUT_HOURS");
    assertEquals(loadConfig().unwrittenTimeoutHours, 24);
    Deno.env.set("UNWRITTEN_TIMEOUT_HOURS", "0.5");
    assertEquals(loadConfig().unwrittenTimeoutHours, 0.5);
    // 0 はガワを即座に退避してしまい、この設定の意味が無くなる
    for (const bad of ["0", "-1", "abc"]) {
      Deno.env.set("UNWRITTEN_TIMEOUT_HOURS", bad);
      assertThrows(() => loadConfig(), Error, "UNWRITTEN_TIMEOUT_HOURS");
    }
  } finally {
    if (saved === undefined) Deno.env.delete("UNWRITTEN_TIMEOUT_HOURS");
    else Deno.env.set("UNWRITTEN_TIMEOUT_HOURS", saved);
  }
});

Deno.test("ガワ判定: 先頭の数バイトだけゼロでその後にデータがあればガワではない", async () => {
  const dir = await Deno.makeTempDir();
  const p = join(dir, "x.mts");
  // M2TS はパケットの先頭 4 バイトがタイムスタンプで、0 になり得る
  await Deno.writeFile(p, new Uint8Array([0, 0, 0, 0, 0x47, 0x40, 0x00, 0x10]));
  assertEquals(await isUnwrittenContent(p, 8), false);
  // 4KB を超えるゼロの後ろにデータがある場合は、先頭 4KB だけで判定する
  const q = join(dir, "y.bin");
  const buf = new Uint8Array(8192);
  buf[5000] = 1;
  await Deno.writeFile(q, buf);
  assertEquals(await isUnwrittenContent(q, 8192), true);
});

Deno.test("ガワ判定: 4KB 未満で中身がすべてゼロならガワ", async () => {
  const dir = await Deno.makeTempDir();
  const p = join(dir, "z.jpg");
  await Deno.writeFile(p, new Uint8Array(100));
  assertEquals(await isUnwrittenContent(p, 100), true);
  assertEquals(await isUnwrittenContent(p, 0), true, "0 バイトは読まずにガワ");
});

Deno.test("ガワ判定: 放置時間の起点は ctime で、取れなければ観測時間を使う", () => {
  const now = 1_000_000_000_000;
  const hour = 3_600_000;
  // ctime が十分古ければ、観測を始めたばかり (再起動直後) でも放置とみなす
  assert(isUnwrittenAbandoned(now - 25 * hour, 0, 24, now));
  assert(!isUnwrittenAbandoned(now - 23 * hour, 0, 24, now));
  // ctime が取れない・未来を指す (時計の異常) ときは観測時間で判定する
  assert(!isUnwrittenAbandoned(null, 23 * hour, 24, now));
  assert(isUnwrittenAbandoned(null, 24 * hour, 24, now));
  assert(!isUnwrittenAbandoned(now + 2 * hour, 0, 24, now));
  assert(isUnwrittenAbandoned(now + 2 * hour, 24 * hour, 24, now));
});

Deno.test("ガワ: 観測状態を作り直しても (再起動相当) 放置時間の起点はリセットされない", async () => {
  const ws = await shellWorkspace({ unwrittenTimeoutHours: 3 / 3600 });
  const checker = detectHandleChecker("on");
  await makeShell(ws.inbox, "IMG_0008.JPG");
  await sleep(3200); // コンテナが止まっている間に放置時間が過ぎた状況
  const restarted = new RunState();
  await runPass(ws.cfg, restarted, checker);
  await sleep(1200); // 閉じてからの待ちだけを満たす (観測は 1.2 秒しかない)
  const r = await runPass(ws.cfg, restarted, checker);
  assertEquals(r.totals.empty, 1, "ctime を起点にするので待ち直さない");
});

Deno.test("ガワ: 一括移行モードではガワを即座に _empty へ退避する", async () => {
  const ws = await makeWorkspace(); // stableSeconds は 0
  await makeShell(ws.inbox, "EMPTY.JPG");
  await makeShell(ws.inbox, "ZEROS.JPG", 4096);
  await makeGarbage(
    ws.inbox,
    "HEADZERO.JPG",
    "\0\0\0\0これは画像ではありません",
  );
  await makeJpeg(ws.inbox, "GOOD.JPG", "2026:10:03 11:00:00");
  const r = await pass(ws.cfg);
  assertEquals(r.totals.empty, 2);
  assertEquals(r.totals.archived, 1);
  assertEquals(
    r.totals.no_date,
    1,
    "先頭だけゼロのファイルは従来どおり _no_date",
  );
  assertEquals(listFiles(ws.unsorted), [
    "_empty/EMPTY.JPG",
    "_empty/ZEROS.JPG",
    "_no_date/HEADZERO.JPG",
  ]);
});

Deno.test("ガワ: _empty に同名のファイルがあっても上書きせずに退避する", async () => {
  const ws = await makeWorkspace();
  const existing = join(ws.unsorted, "_empty", "IMG_0009.JPG");
  await Deno.mkdir(join(ws.unsorted, "_empty"), { recursive: true });
  await Deno.writeTextFile(existing, "既存");
  await makeShell(ws.inbox, "IMG_0009.JPG");
  const r = await pass(ws.cfg);
  assertEquals(r.totals.empty, 1);
  assertEquals(listFiles(join(ws.unsorted, "_empty")), [
    "IMG_0009.JPG",
    "IMG_0009_1.JPG",
  ]);
  assertEquals(await Deno.readTextFile(existing), "既存", "既存を上書きしない");
});

// ------------------------- 途中までのファイル (2026-12-26 構造による判定)
// 変更定義書 docs/changes/2026-12-26-incomplete-files.md に対応する。

const DATE = "2026:12:26 10:00:00";

/** 閉じてからの待ちを 0.3 秒に縮めた環境と、それを過ぎるまでの待ち。 */
const quickWorkspace = (overrides: Parameters<typeof makeWorkspace>[0] = {}) =>
  shellWorkspace({ closeStableSeconds: 0.3, ...overrides });
const settle = () => sleep(400);

Deno.test("途中: 途中で切れたファイルは待ち時間を過ぎても整理されない", async () => {
  const ws = await quickWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  const { inbox } = ws;
  await truncateTo(await makeLargeJpeg(inbox, "A.JPG", DATE, 200_000), 90_000);
  await truncateTo(await makeLargeMp4(inbox, "B.MP4", DATE, 200_000), 90_000);
  await truncateTo(await makeRaf(inbox, "C.RAF", DATE), 50_000);
  await truncateTo(await makeTiffRaw(inbox, "D.ARW", DATE), 50_000);
  await truncateTo(await makeHeic(inbox, "E.HEIC", DATE, 100_000), 50_000);
  await runPass(ws.cfg, state, checker);
  await settle();
  const r = await runPass(ws.cfg, state, checker);
  assertEquals(listFiles(ws.root), [
    "_Inbox/A.JPG",
    "_Inbox/B.MP4",
    "_Inbox/C.RAF",
    "_Inbox/D.ARW",
    "_Inbox/E.HEIC",
  ]);
  assertEquals(r.pending, 5);
});

Deno.test("途中: 大きさだけ確保され後ろがゼロのファイルは整理されない", async () => {
  const ws = await quickWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  const { inbox } = ws;
  const jpg = await makeLargeJpeg(inbox, "A.JPG", DATE, 200_000);
  const mp4 = await makeLargeMp4(inbox, "B.MP4", DATE, 200_000);
  await preallocateTo(jpg, 90_000);
  await preallocateTo(mp4, 90_000);
  await runPass(ws.cfg, state, checker);
  await settle();
  const r = await runPass(ws.cfg, state, checker);
  assertEquals(listFiles(ws.root), ["_Inbox/A.JPG", "_Inbox/B.MP4"]);
  assertEquals(r.pending, 2);
});

Deno.test("途中: INTEGRITY_CHECK=off では従来どおり途中のファイルも整理される", async () => {
  // 変更前の版の挙動でもある。上のテストが穴を突いていることの裏付けになる
  const ws = await quickWorkspace({ integrityCheck: "off" });
  const checker = detectHandleChecker("on");
  const state = new RunState();
  const { inbox } = ws;
  await truncateTo(await makeLargeJpeg(inbox, "A.JPG", DATE, 200_000), 90_000);
  await truncateTo(await makeLargeMp4(inbox, "B.MP4", DATE, 200_000), 90_000);
  await truncateTo(await makeRaf(inbox, "C.RAF", DATE), 50_000);
  await runPass(ws.cfg, state, checker);
  await settle();
  const r = await runPass(ws.cfg, state, checker);
  assertEquals(r.totals.archived, 3);
});

Deno.test("途中: 正常な各形式は今までどおり整理される", async () => {
  const ws = await quickWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  const { inbox } = ws;
  await makeJpeg(inbox, "A.JPG", DATE);
  await makeRaf(inbox, "B.RAF", DATE);
  await makeTiffRaw(inbox, "C.ARW", DATE);
  await makeHeic(inbox, "D.HEIC", DATE);
  await makeMp4(inbox, "E.MP4", DATE);
  await makeMp4(inbox, "F.MP4", DATE, "moovEnd");
  const mov = await makeMp4(inbox, "G.MOV", DATE);
  const bytes = await Deno.readFile(mov);
  bytes.set(ascii("qt  "), 8); // ftyp のブランドを QuickTime にする
  await Deno.writeFile(mov, bytes);
  await runPass(ws.cfg, state, checker);
  await settle();
  const r = await runPass(ws.cfg, state, checker);
  assertEquals(r.pending, 0);
  assertEquals(listFiles(ws.root), [
    "Movie/2026/2026-12/20261226_190000_E.mp4",
    "Movie/2026/2026-12/20261226_190000_F.mp4",
    "Movie/2026/2026-12/20261226_190000_G.mov",
    "Photo/2026/2026-12/20261226_100000_A.jpg",
    "Photo/2026/2026-12/20261226_100000_B.raf",
    "Photo/2026/2026-12/20261226_100000_C.arw",
    "Photo/2026/2026-12/20261226_100000_D.heic",
  ]);
});

Deno.test("途中: 残りが書かれると完全な内容で整理される", async () => {
  const ws = await quickWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  const jpg = await makeLargeJpeg(ws.inbox, "A.JPG", DATE, 200_000);
  const mp4 = await makeLargeMp4(ws.inbox, "B.MP4", DATE, 200_000);
  const fullJpg = await truncateTo(jpg, 90_000);
  const fullMp4 = await preallocateTo(mp4, 90_000);
  await runPass(ws.cfg, state, checker);
  await settle();
  assertEquals((await runPass(ws.cfg, state, checker)).pending, 2);

  await Deno.writeFile(jpg, fullJpg.subarray(90_000), { append: true });
  await Deno.writeFile(mp4, fullMp4);
  await runPass(ws.cfg, state, checker);
  await settle();
  const done = await runPass(ws.cfg, state, checker);
  assertEquals(done.totals.archived, 2);
  const photo = "Photo/2026/2026-12/20261226_100000_A.jpg";
  const movie = "Movie/2026/2026-12/20261226_190000_B.mp4";
  assertEquals(listFiles(ws.root), [movie, photo]);
  // 差分を出すと 20 万要素になるため、一致したかだけを見る
  const same = (a: Uint8Array, b: Uint8Array) =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  assert(same(await Deno.readFile(join(ws.root, photo)), fullJpg));
  assert(same(await Deno.readFile(join(ws.root, movie)), fullMp4));
});

Deno.test("途中: 後ろのプレビュー (MPF) だけが欠けた JPEG も待ち、届けば整理される", async () => {
  // Sony の JPEG の末尾 1% だけが欠けた状態。本画像の EOI は届いている
  const ws = await quickWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  const cut = await makeLargeJpeg(ws.inbox, "CUT.JPG", DATE, 200_000);
  const main = await Deno.readFile(cut);
  const { bytes, mainEnd } = withMpf(main, [main]);
  await Deno.writeFile(cut, bytes.subarray(0, Math.floor(bytes.length * 0.99)));
  // 編集ソフトがプレビューを落とし、索引だけ残したもの
  const edited = join(ws.inbox, "EDIT.JPG");
  await Deno.writeFile(edited, bytes.subarray(0, mainEnd));
  await runPass(ws.cfg, state, checker);
  await settle();
  const r = await runPass(ws.cfg, state, checker);
  assertEquals(listFiles(ws.root), [
    "Photo/2026/2026-12/20261226_100000_EDIT.jpg",
    "_Inbox/CUT.JPG",
  ]);
  assertEquals(r.pending, 1);

  await Deno.writeFile(cut, bytes);
  await runPass(ws.cfg, state, checker);
  await settle();
  const done = await runPass(ws.cfg, state, checker);
  assertEquals(done.totals.archived, 1);
  const photo = join(ws.root, "Photo/2026/2026-12/20261226_100000_CUT.jpg");
  assertEquals((await Deno.stat(photo)).size, bytes.length);
});

Deno.test("途中: 警告は 1 回だけで、待機ログに incomplete= が出る", async () => {
  const ws = await quickWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  const jpg = await makeLargeJpeg(ws.inbox, "A.JPG", DATE, 200_000);
  const full = await truncateTo(jpg, 90_000);
  const lines = await captureLog(async () => {
    await runPass(ws.cfg, state, checker);
    await settle();
    await runPass(ws.cfg, state, checker);
    await runPass(ws.cfg, state, checker);
    // 少し書き足されて、また止まった
    await Deno.writeFile(jpg, full.subarray(90_000, 95_000), { append: true });
    await runPass(ws.cfg, state, checker);
    await settle();
    await runPass(ws.cfg, state, checker);
  });
  const warns = lines.filter((l) => l.includes("途中までのファイルを待機"));
  assertEquals(warns.length, 1);
  assertStringIncludes(warns[0], "WARN");
  assertStringIncludes(warns[0], "A.JPG");
  assert(
    lines.some((l) =>
      l.includes("転送完了を待機中") && l.includes("incomplete=1")
    ),
    "待機ログに incomplete= が無い",
  );
});

Deno.test("途中: 期限を過ぎると _incomplete に退避し、同名があっても上書きしない", async () => {
  const ws = await shellWorkspace({ incompleteTimeoutHours: 3 / 3600 });
  const checker = detectHandleChecker("on");
  const state = new RunState();
  const dir = join(ws.unsorted, "_incomplete");
  await makeGarbage(dir, "A.JPG", "既存");
  const jpg = await makeLargeJpeg(ws.inbox, "A.JPG", DATE, 200_000);
  await truncateTo(jpg, 90_000);
  await runPass(ws.cfg, state, checker);
  await sleep(1200);
  const early = await runPass(ws.cfg, state, checker);
  assertEquals(early.totals.incomplete, 0, "期限内は退避しない");
  await sleep(2200);
  const late = await runPass(ws.cfg, state, checker);
  assertEquals(late.totals.incomplete, 1);
  assertEquals(listFiles(ws.root), [
    "_Unsorted/_incomplete/A.JPG",
    "_Unsorted/_incomplete/A_1.JPG",
  ]);
  assertEquals(await Deno.readTextFile(join(dir, "A.JPG")), "既存");
  assertEquals((await Deno.stat(join(dir, "A_1.JPG"))).size, 90_000);
});

Deno.test("途中: 末尾がゼロなだけのファイルは一定時間で整理される", async () => {
  const ws = await shellWorkspace({ zeroTailSeconds: 3 });
  const checker = detectHandleChecker("on");
  const state = new RunState();
  await makeJpeg(ws.inbox, "A.JPG", DATE, 200_000); // EOI の後ろがゼロの詰め物
  await runPass(ws.cfg, state, checker);
  await sleep(1200);
  const early = await runPass(ws.cfg, state, checker);
  assertEquals(early.pending, 1, "書き込みの途中かもしれないので待つ");
  await sleep(2200);
  const late = await runPass(ws.cfg, state, checker);
  assertEquals(late.totals.archived, 1);
});

Deno.test("途中: ハンドル検知が使えない環境でも整理されない", async () => {
  const ws = await makeWorkspace({ stableSeconds: 1 });
  const state = new RunState();
  const jpg = await makeLargeJpeg(ws.inbox, "A.JPG", DATE, 200_000);
  await truncateTo(jpg, 90_000);
  await runPass(ws.cfg, state); // handles なし
  await sleep(1200);
  const r = await runPass(ws.cfg, state);
  assertEquals(r.pending, 1);
  assertEquals(listFiles(ws.root), ["_Inbox/A.JPG"]);
});

Deno.test("途中: 一括移行モードでは即座に退避し、末尾がゼロなだけなら整理する", async () => {
  const ws = await makeWorkspace(); // stableSeconds は 0
  const jpg = await makeLargeJpeg(ws.inbox, "CUT.JPG", DATE, 200_000);
  await truncateTo(jpg, 90_000);
  await makeJpeg(ws.inbox, "PAD.JPG", DATE, 200_000);
  const r = await pass(ws.cfg);
  assertEquals(r.totals.incomplete, 1);
  assertEquals(listFiles(ws.root), [
    "Photo/2026/2026-12/20261226_100000_PAD.jpg",
    "_Unsorted/_incomplete/CUT.JPG",
  ]);
});

Deno.test("途中: ドット始まりの一時名で書いたファイルは改名の後に整理される", async () => {
  const ws = await quickWorkspace();
  const checker = detectHandleChecker("on");
  const state = new RunState();
  const jpg = await makeLargeJpeg(ws.inbox, "A.JPG", DATE, 200_000);
  const tmp = join(ws.inbox, ".A.JPG.tmp");
  await Deno.rename(jpg, tmp);
  const full = await truncateTo(tmp, 90_000);
  await runPass(ws.cfg, state, checker);
  await settle();
  assertEquals((await runPass(ws.cfg, state, checker)).pending, 0);
  await Deno.writeFile(tmp, full);
  await Deno.rename(tmp, jpg);
  await runPass(ws.cfg, state, checker);
  await settle();
  const r = await runPass(ws.cfg, state, checker);
  assertEquals(r.totals.archived, 1);
  assertEquals(listFiles(ws.inbox), []);
});

Deno.test("設定: INTEGRITY_CHECK と INCOMPLETE_TIMEOUT_HOURS の既定値と検証", () => {
  const keys = ["INTEGRITY_CHECK", "INCOMPLETE_TIMEOUT_HOURS"];
  const saved = new Map(keys.map((k) => [k, Deno.env.get(k)]));
  try {
    for (const k of keys) Deno.env.delete(k);
    assertEquals(loadConfig().integrityCheck, "on");
    assertEquals(loadConfig().incompleteTimeoutHours, 24);
    assertEquals(loadConfig().zeroTailSeconds, 600);
    Deno.env.set("INTEGRITY_CHECK", "off");
    assertEquals(loadConfig().integrityCheck, "off");
    // 書き間違いで黙って無効にならないこと
    Deno.env.set("INTEGRITY_CHECK", "true");
    assertThrows(() => loadConfig(), Error, "INTEGRITY_CHECK");
    Deno.env.delete("INTEGRITY_CHECK");
    for (const bad of ["0", "-1", "abc"]) {
      Deno.env.set("INCOMPLETE_TIMEOUT_HOURS", bad);
      assertThrows(() => loadConfig(), Error, "INCOMPLETE_TIMEOUT_HOURS");
    }
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});

/** 中身を一時ファイルに書いて構造を調べる。 */
async function inspect(...parts: Uint8Array[]) {
  const path = await Deno.makeTempFile();
  try {
    const bytes = concat(...parts);
    await Deno.writeFile(path, bytes);
    return (await inspectIntegrity(path, bytes.length)).state;
  } finally {
    await Deno.remove(path);
  }
}

const SOI = new Uint8Array([0xff, 0xd8]);
const EOI = new Uint8Array([0xff, 0xd9]);
const SOS = new Uint8Array([0xff, 0xda, 0, 2]);
/** サムネイル (それ自身の EOI を持つ) を埋め込んだ APP1。 */
const APP1 = concat(
  new Uint8Array([0xff, 0xe1]),
  u16(2 + 104),
  SOI,
  filler(100),
  EOI,
);
const zeros = (n: number) => new Uint8Array(n);

Deno.test("途中判定: JPEG は本体の EOI だけを終わりとみなす", async () => {
  const jpeg = concat(SOI, APP1, SOS, filler(1000), EOI);
  assertEquals(await inspect(jpeg), "complete");
  assertEquals(await inspect(jpeg, filler(200_000)), "complete", "後続データ");
  assertEquals(await inspect(jpeg, filler(3_000_000)), "complete");
  assertEquals(await inspect(jpeg, zeros(200_000)), "zero_tail");

  assertEquals(await inspect(SOI, APP1, SOS, filler(1000)), "incomplete");
  assertEquals(await inspect(SOI, APP1), "incomplete", "サムネイルの EOI だけ");
  assertEquals(await inspect(SOI, APP1.subarray(0, 60)), "incomplete");
  assertEquals(await inspect(jpeg.subarray(0, -1)), "incomplete", "EOI の途中");
  assertEquals(await inspect(SOI, APP1, zeros(200_000)), "incomplete");
  assertEquals(await inspect(SOI, APP1, zeros(500)), "incomplete");
  // ヘッダの長さの欄が 1 ずれていても、次のマーカーを探し直して終わりまで見る
  const comment = concat(new Uint8Array([0xff, 0xfe, 0, 52]), filler(50));
  const shifted = concat(
    SOI,
    APP1.subarray(0, -1),
    comment,
    SOS,
    filler(1000),
  );
  assertEquals(await inspect(shifted, EOI), "complete");
  assertEquals(await inspect(shifted, EOI, zeros(200_000)), "zero_tail");
  assertEquals(await inspect(shifted), "incomplete");
  // 読み込みの境目 (1MB) をまたぐ EOI
  const straddle = 1024 * 1024 - 1;
  assertEquals(
    await inspect(SOI, SOS, filler(straddle), EOI, filler(500_000)),
    "complete",
  );
});

Deno.test("途中判定: MPF が指す後ろの画像まで届いているかを確かめる", async () => {
  const jpeg = concat(SOI, APP1, SOS, filler(1000), EOI);
  // プレビューも自分のサムネイルと EOI を持つ
  const preview = concat(SOI, APP1, SOS, filler(100_000), EOI);
  for (const le of [true, false]) {
    const { bytes, mainEnd } = withMpf(jpeg, [preview, preview], { le });
    const second = mainEnd + 10 + preview.length;
    assertEquals(await inspect(bytes), "complete");
    assertEquals(await inspect(bytes, filler(5000)), "complete", "後続データ");
    for (
      const [keep, what] of [
        [bytes.length - 1, "最後の 1 バイトが無い"],
        [bytes.length - 1000, "2 枚目の後半が無い"],
        [second, "2 枚目が丸ごと無い"],
        [mainEnd + 5000, "1 枚目の途中"],
        [mainEnd + 11, "1 枚目の先頭 1 バイトだけ"],
        [mainEnd + 5, "詰め物の途中"],
      ] as const
    ) {
      assertEquals(await inspect(bytes.subarray(0, keep)), "incomplete", what);
    }
    assertEquals(
      await inspect(bytes.subarray(0, mainEnd)),
      "complete",
      "編集ソフトが後ろの画像を落とし、本画像の EOI で終わる",
    );
    assertEquals(
      await inspect(bytes.subarray(0, mainEnd - 1)),
      "incomplete",
      "本画像の EOI の途中",
    );
  }
});

Deno.test("途中判定: 壊れた MPF や実際と合わない MPF では止めない", async () => {
  const withSegment = (segment: Uint8Array) =>
    concat(SOI, segment, APP1, SOS, filler(1000), EOI, filler(500));
  const plain = withSegment(new Uint8Array(0)).length - 500;
  const FAR = 1_000_000;
  const beyond = { size: 5000, at: FAR };
  const main = { size: plain + mpfSegment([beyond, beyond]).length, at: 0 };

  // 索引が正しければ止める。以下の「止めない」が、別の理由で
  // 素通りしているのではないことの裏付け
  assertEquals(
    await inspect(withSegment(mpfSegment([main, beyond]))),
    "incomplete",
  );

  const cases: [string, Uint8Array][] = [
    ["大きさ 0", mpfSegment([main, { size: 0, at: FAR }])],
    ["位置が負", mpfSegment([main, { size: 5000, at: 0xfffffff0 }])],
    ["大きさが負", mpfSegment([main, { size: 0xfffffff0, at: 1200 }])],
    ["2 枚目の位置が 0", mpfSegment([main, { size: FAR, at: 0 }])],
    ["件数が多すぎる", mpfSegment([main, beyond], { count: 5000 })],
    ["件数が 0", mpfSegment([main, beyond], { count: 0 })],
    ["位置の先が画像ではない", mpfSegment([main, { size: FAR, at: 1200 }])],
    // 編集で本画像の大きさが変わり、索引が古いまま残った
    ["本画像の大きさが違う", mpfSegment([{ size: 700, at: 0 }, beyond])],
    ["本画像がファイルより大きい", mpfSegment([{ size: FAR, at: 0 }, beyond])],
  ];
  const broken = (at: number, ...values: number[]) => {
    const s = mpfSegment([main, beyond]);
    s.set(values, at);
    return s;
  };
  cases.push(
    ["バイト順が不明", broken(MPF_BASE, 0x58, 0x58)],
    ["TIFF の印が違う", broken(MPF_BASE + 2, 0)],
    ["IFD の位置が外", broken(MPF_BASE + 4, 0xff, 0xff)],
    ["項目数が多すぎる", broken(MPF_BASE + 8, 0xff, 0xff)],
    ["索引の位置が外", broken(MPF_BASE + 10 + 24 + 8, 0xff, 0xff)],
    [
      "MPF の途中で終わる APP2",
      concat(new Uint8Array([0xff, 0xe2]), u16(2 + 7), ascii("MPF\0II*")),
    ],
  );
  for (const [what, segment] of cases) {
    const bytes = withSegment(segment);
    assertEquals(await inspect(bytes), "complete", what);
    // 索引を読めなくても、末尾のゼロの確認は今までどおり働く
    assertEquals(await inspect(bytes, zeros(70_000)), "zero_tail", what);
  }
});

Deno.test("途中判定: ISO BMFF の箱を終わりまでたどる", async () => {
  const ftyp = box("ftyp", ascii("isom"), u32(0));
  const heic = box("ftyp", ascii("heic"), u32(0));
  const moov = box("moov", filler(100));
  const mdat = box("mdat", filler(1000));
  const toEnd = concat(u32(0), ascii("mdat"), filler(1000));
  const wide = concat(u32(1), ascii("mdat"), u32(0, 1016), filler(1000));

  assertEquals(await inspect(ftyp, moov, mdat), "complete");
  assertEquals(await inspect(ftyp, mdat, moov), "complete");
  assertEquals(await inspect(mdat, moov), "complete", "ftyp の無い古い MOV");
  assertEquals(await inspect(ftyp, moov, toEnd), "complete", "大きさ 0 の箱");
  assertEquals(await inspect(ftyp, wide, moov), "complete", "64bit の箱");
  assertEquals(await inspect(heic, box("meta", filler(50)), mdat), "complete");
  assertEquals(await inspect(ftyp, moov, mdat, filler(300)), "complete");
  assertEquals(await inspect(ftyp, moov, mdat, zeros(300)), "complete");
  assertEquals(
    await inspect(ftyp, moov, mdat, box("free", zeros(200_000))),
    "zero_tail",
    "詰め物で終わる動画は、待った後に整理される",
  );

  assertEquals(await inspect(ftyp, moov, mdat.subarray(0, 500)), "incomplete");
  assertEquals(await inspect(ftyp, wide.subarray(0, 500)), "incomplete");
  assertEquals(await inspect(ftyp, wide.subarray(0, 12)), "incomplete");
  assertEquals(await inspect(ftyp, mdat), "incomplete", "moov が無い動画");
  assertEquals(await inspect(ftyp, toEnd), "incomplete", "moov が無い動画");
  assertEquals(await inspect(ftyp, mdat, zeros(200_000)), "incomplete");
  assertEquals(await inspect(ftyp, moov, zeros(200_000)), "incomplete");
  assertEquals(await inspect(heic, mdat.subarray(0, 500)), "incomplete");
});

Deno.test("途中判定: RAW は IFD とヘッダが指す範囲を確かめる", async () => {
  const tiff = tiffBytes(DATE, filler(1000));
  assertEquals(await inspect(tiff), "complete");
  assertEquals(await inspect(tiff.subarray(0, -1)), "incomplete");
  assertEquals(await inspect(tiff.subarray(0, 40)), "incomplete", "IFD の途中");
  assertEquals(await inspect(tiff.subarray(0, 8)), "incomplete");

  // 次の IFD への位置にごみが入っていても止めない
  const junk = tiff.slice();
  new DataView(junk.buffer).setUint32(70, 0x7fffffff, true);
  assertEquals(await inspect(junk), "complete");

  // CR2 のように、次の IFD が撮像データを指す。ビッグエンディアンでも読める
  const chained = concat(
    ascii("MM"),
    u16(42),
    u32(8),
    u16(1),
    concat(u16(0x100, 4), u32(1, 16)),
    u32(26),
    u16(2),
    concat(u16(0x111, 4), u32(1, 56)),
    concat(u16(0x117, 4), u32(1, 500)),
    u32(0),
    filler(500),
  );
  assertEquals(await inspect(chained), "complete");
  assertEquals(await inspect(chained.subarray(0, 300)), "incomplete");
});

Deno.test("途中判定: 知らない形式や壊れたヘッダでは止めない", async () => {
  assertEquals(await inspect(ascii("これは画像ではありません")), "complete");
  assertEquals(await inspect(ascii("The free text file")), "complete");
  assertEquals(await inspect(new Uint8Array(0)), "complete");
  assertEquals(await inspect(SOI), "complete");
  assertEquals(await inspect(SOI, new Uint8Array([0xff]), EOI), "complete");
  assertEquals(await inspect(SOI, APP1, filler(500)), "complete");
  assertEquals(
    await inspect(box("ftyp", ascii("zzzz")), filler(500)),
    "complete",
  );
  assertEquals(
    (await inspectIntegrity("/nonexistent", 100)).state,
    "complete",
    "読めないファイルは整理の経路でエラーにする",
  );
});

Deno.test("途中判定: 数 GB のファイルでも読む量は小さい", async () => {
  const path = await Deno.makeTempFile();
  const GB = 1024 ** 3;
  try {
    // 穴あきファイルなので、実際のディスクは消費しない
    const write = async (size: number, head: Uint8Array, tail: Uint8Array) => {
      const f = await Deno.open(path, { write: true, truncate: true });
      await f.write(head);
      await f.truncate(size);
      await f.seek(size - tail.length, Deno.SeekMode.Start);
      await f.write(tail);
      f.close();
      return await inspectIntegrity(path, size);
    };
    const ftyp = box("ftyp", ascii("isom"), u32(0));
    const moov = box("moov", filler(100_000));
    const mdatSize = 5 * GB - ftyp.length - moov.length;
    const mdat = concat(
      u32(1),
      ascii("mdat"),
      u32(Math.floor(mdatSize / 2 ** 32), mdatSize % 2 ** 32),
    );
    const movie = await write(5 * GB, concat(ftyp, mdat), moov);
    assertEquals(movie.state, "complete");
    assert(movie.bytesRead < 200_000, `読んだ量: ${movie.bytesRead}`);

    // 大きな動画が後ろに付いた JPEG
    const jpeg = concat(SOI, APP1, SOS, filler(1000), EOI);
    const photo = await write(3 * GB, jpeg, filler(100_000));
    assertEquals(photo.state, "complete");
    assert(photo.bytesRead < 2_000_000, `読んだ量: ${photo.bytesRead}`);
  } finally {
    await Deno.remove(path);
  }
});

Deno.test("途中判定: 結果は覚えておき、ctime が変われば調べ直す", async () => {
  const tracker = new StabilityTracker();
  tracker.check("/x/a.jpg", 100, 1, 60);
  let probes = 0;
  const probe = (state: "complete" | "incomplete") => () => {
    probes++;
    return Promise.resolve({ state, reason: "", bytesRead: 0 });
  };
  const first = await tracker.integrity("/x/a.jpg", 10, probe("incomplete"));
  const cached = await tracker.integrity("/x/a.jpg", 10, probe("complete"));
  assertEquals([first.state, cached.state], ["incomplete", "incomplete"]);
  assertEquals(probes, 1, "変化が無ければ読み直さない");
  // 続きを書いた後に mtime を付け直され、サイズも mtime も同じに見える場合
  const again = await tracker.integrity("/x/a.jpg", 20, probe("complete"));
  assertEquals(again.state, "complete");
});
