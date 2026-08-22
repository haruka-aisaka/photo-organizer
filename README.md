# photo-organizer

ミラーレスで撮影した写真を、撮影日時をもとに NAS 上で自動整理するツール。
QNAP TS-216G の Container Station で常駐させることを想定している。

仕様の根拠は [変更定義書](docs/changes/2026-08-22-photo-auto-organize.md) を参照。

## 何をするか

`_Inbox` に投入されたファイルを、EXIF の撮影日時をもとに以下へ移動する。

```
BulkData/CameraPhotos/
  _Inbox/                              ← PC から Samba でここへ投入する
  2026/
    2026-08/
      20260822_143015_DSC01234.arw     ← 撮影日時 + カメラの元連番
      20260822_143015_DSC01234.jpg
  _Unsorted/
    _no_date/                          ← 撮影日時が読めなかったもの
    _duplicates/                       ← 既存と内容が完全一致したもの
    _conflicts/                        ← 同名だが内容が異なるもの (要確認)
```

### 設計上の性質

- **冪等**: 同じ写真は必ず同じパスに決まる。同じ SD カードを何度投入しても重複しない
- **非破壊**: 判断できないファイルは削除せず `_Unsorted` へ退避する。
  移動に失敗した場合も原本は `_Inbox` に残り、次の巡回で再試行される
- **無言の上書きをしない**: 同名で内容が異なるファイルは `_conflicts` へ退避しエラーログを出す
- **再構築可能**: 配置は EXIF から導出されるため、階層が乱れても再実行で復元できる
- **転送中のファイルに触らない**: サイズと mtime が `STABLE_SECONDS` 秒変化しないことを確認してから処理する

## デプロイ手順

Docker Hub 等のレジストリは使わない。Pi 上でビルドしたイメージを直接 NAS へ渡す。
Pi (Cortex-A72) と TS-216G (Cortex-A55) はどちらも arm64 なのでそのまま動作する。

### 1. ビルドとテスト (Pi 上)

```bash
cd ~/photo-organizer
docker build -t photo-organizer:0.1.0 .

# E2E テスト
docker run --rm \
  -v "$PWD/src:/app/src:ro" \
  -v "$PWD/test:/app/test:ro" \
  -v "$PWD/test/readonly:/readonly:ro" \
  --entrypoint deno photo-organizer:0.1.0 \
  test --allow-all test/e2e_test.ts
```

### 2. イメージを tar に固めて NAS へ転送

```bash
docker save photo-organizer:0.1.0 | gzip > photo-organizer-0.1.0.tar.gz
scp photo-organizer-0.1.0.tar.gz <NASのユーザー>@nas01.local:/share/Public/
```

### 3. NAS 側で読み込み

Container Station がインストールされている前提。SSH でログインして実行する。

```bash
# Container Station の docker CLI のパスは環境により異なる
docker load -i /share/Public/photo-organizer-0.1.0.tar.gz
docker images | grep photo-organizer
```

### 4. 起動

`docker-compose.yml` の `volumes` と `user` を NAS の実態に合わせてから、
Container Station の「アプリケーション」に貼り付けて作成する。

確認すべき値:

```bash
# 共有フォルダの実パス
ls -d /share/CACHEDEV1_DATA/BulkData
# フォルダの所有者 (user: に指定する値)
stat -c '%u:%g' /share/CACHEDEV1_DATA/BulkData
```

## 過去写真の移行

Lightroom のローカル保存フォルダから、同じ規則で `CameraPhotos` へ統合する。

> **前提**: 変更定義書の「解約前の必須検証」を完了していること。
> Lightroom は終了させておくこと (同期中にファイルを動かすと再ダウンロードが走る)。

### まず dry-run で計画を確認する

```bash
docker run --rm \
  -v /share/CACHEDEV1_DATA/BulkData:/bulk \
  -e RUN_ONCE=1 -e DRY_RUN=1 -e STABLE_SECONDS=0 -e LOG_EACH=1 \
  -e INBOX_DIR="/bulk/Lightroom CC Saved Photos" \
  -e ARCHIVE_DIR=/bulk/CameraPhotos \
  -e UNSORTED_DIR=/bulk/CameraPhotos/_Unsorted \
  photo-organizer:0.1.0 2>&1 | tee /share/Public/migration-plan.log
```

出力の末尾に `整理を終了 archived=... duplicate=... conflict=... no_date=... error=...` が出る。
`conflict` と `error` が 0 であること、`archived` が想定枚数と一致することを確認する。

### 実行する

`DRY_RUN=1` を外して同じコマンドを実行する。移行元・移行先が同一共有内なので
ファイルの実体は移動せず、rename だけで完了する。

### 検証する

```bash
# 移行後の総ファイル数が移行前と一致すること
find /share/CACHEDEV1_DATA/BulkData/CameraPhotos -type f ! -name '.*' | wc -l
# 退避されたものを確認する
find /share/CACHEDEV1_DATA/BulkData/CameraPhotos/_Unsorted -type f | head -50
```

## 環境変数

| 変数 | 既定値 | 説明 |
|---|---|---|
| `INBOX_DIR` | `$ARCHIVE_DIR/_Inbox` | 監視対象 |
| `ARCHIVE_DIR` | `/data` | 整理先のルート。直下に `年/年-月/` を作る |
| `UNSORTED_DIR` | `$ARCHIVE_DIR/_Unsorted` | 退避先 |
| `STABLE_SECONDS` | `5` | 転送完了と判定するまでの無変化時間。移行時は `0` |
| `BATCH_SIZE` | `200` | exiftool 1 回あたりの処理件数 |
| `DUPLICATE_POLICY` | `quarantine` | `quarantine` / `delete` |
| `DIR_MODE` | `775` | 新規作成するフォルダのパーミッション (8 進数) |
| `DRY_RUN` | `false` | 移動せず予定のみ出力 |
| `RUN_ONCE` | `false` | 1 巡して終了。移行とテストで使う |
| `POLL_INTERVAL_MS` | `60000` | inotify 取りこぼしの保険となる走査間隔 |
| `LOG_EACH` | `true` | 1 件ずつログに出す。大量移行では `0` にする |

## 実測値 (Raspberry Pi 4 / arm64)

| 項目 | 結果 |
|---|---|
| 1,200 件の一括処理 | 17 秒 |
| ピークメモリ | 約 39MiB (上限 192MB で OOM なし) |
| E2E テスト | 28 件すべてパス |

TS-216G の Cortex-A55 は Pi 4 の Cortex-A72 より遅いため、
18,000 件規模の移行は 10〜20 分程度を見込む。

## 既知の制約

- **実機の RAW ファイルでの検証は未実施**。テストでは JPEG に RAW の拡張子を
  付けたファイルで拡張子処理を検証している。ARW / CR3 等の実ファイルでの
  日時読み取りは、本番投入前に実写ファイルで確認すること (exiftool 13.25 を使用)
- 改行を含むファイル名は処理できない (exiftool へは改行区切りでパスを渡すため)。
  該当ファイルはエラーログに出力し、移動しない
- `_Inbox` に残った `.DS_Store` 等の隠しファイルは無視するだけで削除しない
