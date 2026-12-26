# photo-organizer — AI エージェント向けガイド

このリポジトリで作業する際の前提と規約。
人間向けの説明は [README.md](README.md) を参照。

## このツールが守るべき不変条件

変更を加える際、以下を壊してはならない。
E2E テストで検証しているが、**すべての経路が網羅されているとは限らない。**
テストが通ることは「壊していない」ことの証明にはならない。
不変条件に触る変更をしたら、その経路のテストが実際に存在するか確認すること。

1. **写真を失わない** — 判断できないファイルは削除せず `_Unsorted` へ退避する。
   移動に失敗した場合も原本を残す
2. **無言の上書きをしない** — 同名で内容が異なるファイルは退避し ERROR を出す
3. **冪等である** — 同じ写真は必ず同じパスに決まる。
   整理済みファイルを再投入しても名前が伸びたり重複したりしない
4. **転送中のファイルに触らない** — 開かれているファイルには触らず
   (オープンハンドル検知)、閉じられてからの無変化も確認する。
   検知が使えない環境では長めの安定待ちと mtime 鮮度で判定する。
   中身が未転送のファイル (0 バイト・先頭 4KB がゼロだけ) は閉じていても待つ。
   形式の構造から途中までと分かるファイルも待つ。ただし確信が持てないものは
   「届いている」とみなし、正常な写真を止める方向の判定を増やさない
5. **利用者のディレクトリのパーミッションを変えない** —
   `_Inbox` / `_Unsorted` / `年-月` は管理下だが、整理先のルートは触らない

`DIR_MODE` の既定は `777`。コンテナを root で動かしつつ別ユーザーが
SMB 等で投入する構成が主用途であり、775 では投入できないため。
安全側に見える値でも、主用途が動かなくなる既定値にしてはならない。

## 構成

```
src/
  main.ts       常駐ループ。変更通知と定期走査、シグナル処理
  run.ts        1 巡分の処理。テストからも直接呼ぶ
  scan.ts       ディレクトリ走査、転送完了判定、空フォルダ削除
  integrity.ts  終わりまで届いているかを形式の構造で調べる
  exif.ts       exiftool のバッチ呼び出しと日時の解析
  organize.ts   移動先パスの決定、衝突判定、安全な移動
  config.ts     環境変数の読み込み
  log.ts        構造化ログ (1 行 1 イベント)
test/
  e2e_test.ts   E2E テスト。定義済みの不変条件に対応する
  helpers.ts    フィクスチャ生成 (exiftool で EXIF を書き込む)
  fixtures/     最小の JPEG と MP4
```

処理の流れ: `main.ts` → `run.ts` → `scan.ts` (対象決定) → `exif.ts` (日時取得) → `organize.ts` (移動)

## 開発の進め方

**すべてコンテナ内で実行する。** ホストに Deno や exiftool を入れる必要はない。

```bash
# ビルド
docker build -t photo-organizer:dev .

# 型チェック
docker run --rm -v "$PWD/src:/app/src:ro" \
  --entrypoint deno photo-organizer:dev check src/main.ts

# lint
docker run --rm -v "$PWD/src:/app/src:ro" -v "$PWD/test:/app/test:ro" \
  --entrypoint deno photo-organizer:dev lint src/ test/

# テスト (src と test をマウントするので再ビルド不要)
# TZ は必ず指定する。UTC から JST への変換を検証しているため、
# イメージの既定値 (UTC) のままだと落ちる。
docker run --rm -e TZ=Asia/Tokyo \
  -v "$PWD/src:/app/src:ro" \
  -v "$PWD/test:/app/test:ro" \
  -v "$PWD/test/readonly:/readonly:ro" \
  --entrypoint deno photo-organizer:dev \
  test --allow-all test/e2e_test.ts
```

`test/readonly` は書き込み不可の状況を再現するために読み取り専用でマウントする。
このディレクトリは意図的に空。

## コーディング規約

- **言語は日本語** — コメント、ログメッセージ、テスト名、コミットメッセージ
- **コメントは「なぜ」を書く** — 「何をしているか」はコードを読めば分かる。
  非自明な判断の理由を残す
- **依存を増やさない** — 現状の依存は `jsr:@std/path` と `jsr:@std/assert` のみ。
  追加は本当に必要なときだけ
- **権限はコンテナレイヤーで絞る** — Deno は `/proc` (オープンハンドル検知に
  必須) を `--allow-all` でしか許可しないため、v0.4.0 で Deno レイヤーの
  権限制限を諦めた。代わりにネットワークを使うコードを持ち込まない・
  依存を増やさない・`--cached-only` を外さない、を守る
  (詳細は docs/design-decisions.md)
- **例外を握りつぶさない** — 失敗したら記録し、原本を残して次に進む

## 変更時の必須手順

1. 型チェックを通す
2. E2E テストを全件通す
3. **挙動を変える場合はテストを追加する** — 特に上記の不変条件に関わるもの
4. `docs/design-decisions.md` に判断の根拠を追記する (設計に関わる変更の場合)
5. 利用者から見える挙動が変わるなら README と `docs/operations.md` を更新する

## 落とし穴

### exiftool は中身と拡張子の不一致を拒否する

JPEG の中身に `.ARW` という名前を付けたファイルへの書き込みは失敗する。
テストでフィクスチャを作る際は、`.jpg` として EXIF を書いてから改名する
(`test/helpers.ts` の `makeJpeg` がそうしている)。

### 移動に `rename` を使ってはならない

`rename(2)` は既存の移動先を無言で上書きする。
存在チェックと移動の間に別プロセスが割り込むと、写真が黙って消える。
`Deno.link` か `Deno.open({createNew:true})` を使い、
存在チェックと作成を原子的に行うこと (`moveExclusive` がそれをしている)。

### exiftool に `-fast2` を付けてはならない

高速化のつもりで付けると、`moov` アトムが `mdat` の後ろにある
MP4 / MOV の日時を取り逃し、動画が静かに `_no_date` へ落ちる。
速度上の利点は測定できていない。
詳細は [docs/design-decisions.md](docs/design-decisions.md) を参照。
`test/e2e_test.ts` に引数を検査するテストがある。

### 動画の日時は UTC

QuickTime / MP4 の日時は仕様上 UTC。`-api QuickTimeUTC=1` で変換している。
静止画の `DateTimeOriginal` はローカル時刻なので変換してはならない。

### 配布イメージは形式変換が要る

`docker save` の出力は OCI アーカイブ形式で、
古い Docker (一部の NAS 環境) は読めない。
Release 用には skopeo でレガシー形式に変換する。
詳細は [CONTRIBUTING.md](CONTRIBUTING.md#配布用イメージを作る)。

### ログの出力量

大量投入時にファイル 1 件ごとのログを出すと膨大になる。
`LOG_EACH=0` で進捗のみに切り替わる。
退避とエラーは件数に関わらず必ず出す (見逃すと写真が行方不明になる)。

## テストを追加するときは

`test/e2e_test.ts` は「正常系 / 異常系 / エッジケース」で分類している。
新しいテストは対応する節に追加し、**日本語で何を保証するのかが分かる名前**にする。

```
Deno.test("エッジ: 整理済みのファイルを再投入しても重複として検知される", ...)
```

不変条件に関わるテストを消したり弱めたりしないこと。
それぞれが過去に実際に起きた不具合に対応している。
