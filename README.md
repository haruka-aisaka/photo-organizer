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
      20260822_143015_DSC01234.arw     ← 撮影日時 + 元のファイル名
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
- **日時の二重付与をしない**: 元のファイル名の先頭にある `YYYYMMDD_HHMMSS_` は
  取り除いてから付け直す。書き出し形式のファイル名でも冗長にならず、
  整理済みファイルを再投入しても名前が伸びない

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

### 2. イメージを tar に固める (形式に注意)

**`docker save` の出力をそのまま渡すと Container Station が
`invalid file format` で拒否する。** 新しい Docker (25 以降 / containerd
イメージストア) の `docker save` は OCI アーカイブ形式 (`oci-layout` +
`blobs/`) を出力するが、Container Station 同梱の Docker は
OCI アーカイブに対応していないため読めない。

古い Docker が読めるレガシー形式 (`repositories` + `<id>/layer.tar`) に
変換して渡す。skopeo を使うのが確実。

```bash
# 1. OCI アーカイブとして書き出す
docker save -o /tmp/po-oci.tar photo-organizer:0.1.0
chmod 644 /tmp/po-oci.tar

# 2. レガシー docker-archive 形式へ変換する
docker run --rm -v /tmp:/work quay.io/skopeo/stable:latest copy \
  oci-archive:/work/po-oci.tar \
  docker-archive:/work/po-docker.tar:photo-organizer:0.1.0

# 3. 圧縮する
gzip -c /tmp/po-docker.tar > photo-organizer-0.1.0-docker.tar.gz
```

変換できたことを確認する。

```bash
tar tzf photo-organizer-0.1.0-docker.tar.gz | grep -qx oci-layout \
  && echo "NG: OCI 形式のまま" || echo "OK: レガシー形式"
tar tzf photo-organizer-0.1.0-docker.tar.gz | grep -qx repositories \
  && echo "OK: repositories あり" || echo "NG: repositories なし"
```

念のため往復検証しておく (イメージを消してから tar から復元し、テストを通す)。

```bash
docker rmi photo-organizer:0.1.0
docker load -i /tmp/po-docker.tar
# 復元したイメージで E2E テストを再実行する
```

これを NAS から見える場所 (例: `Public` 共有) に置く。約 84MB。

### 3. Container Station に取り込む (SSH 不要)

CLI (`docker load` + `docker run`) でも動作はするが、その方法で作成した
コンテナは Container Station の UI で **自動起動を有効にできない場合がある**。
NAS 再起動後の自動復帰が必要なので、**UI から登録する**。

1. Container Station → **Images** → **Import**
2. ソースに上記で作った `-docker.tar.gz` を指定する。Samba で共有を
   マウントしていれば、ブラウザのファイル選択からネットワーク上の
   ファイルを直接指定できる
3. 取り込み後、Images 一覧に `photo-organizer:0.1.0` が現れることを確認する

### 4. アプリケーションとして起動する

1. Container Station → **Applications** → **Create**
2. 名前を `photo-organizer` とする
3. `docker-compose.yml` の内容を貼り付ける
4. **Validate** で構文を確認する
5. **Create**

Application はローカルに取り込んだイメージをそのまま使うため、
レジストリへのアクセスは発生しない。
Container Station がライフサイクルを管理するので、
`restart: unless-stopped` により NAS 再起動後も自動復帰する。

### 5. 起動確認

Applications → photo-organizer → ログに以下が出ていること。

```
INFO 起動 inbox="/data/_Inbox" archive="/data" ...
```

`_Inbox` に写真を 1 枚置いて、`年/年-月/` に移動することを確認する。
あわせて **Samba からそのフォルダ内のファイルを削除できるか**を確認する
(できない場合は `DIR_MODE` か `user` の調整が必要)。

## イメージの取り込みが失敗する場合

Container Station の Import で `Invalid File Format` が出るときの切り分け。

### 1. UI のセクションを確認する

Container Station には **Containers** と **Images** の両方に Import があり、
**Containers 側にイメージの tar を渡すと `Invalid File Format` になる**。
左メニューの **Images** に入ってから Import すること。
このエラーメッセージは原因を示さないので紛らわしい。

### 2. アーカイブ形式を確認する

「2. イメージを tar に固める」の通り、レガシー docker-archive 形式に
変換してあるか確認する。

```bash
tar tzf <ファイル> | grep -qx oci-layout && echo "NG: OCI 形式" || echo "OK"
```

### 3. NAS 上で直接ビルドする (最終手段)

イメージの受け渡し自体をやめれば形式の問題は起きない。
`docker-compose.build.yml` を使う。

```bash
# ソース一式 (約 80KB) を共有に置く
rsync -a --exclude=.git --exclude=test --exclude='*.tar*' \
  ~/photo-organizer/ /mnt/nas/Public/photo-organizer-src/
```

Applications → Create に `docker-compose.build.yml` を貼り付ける。
`context` のパスを実パスに合わせること。

NAS がインターネットに接続できる必要があり、Cortex-A55 では数分かかる。
ビルドが通れば以降は通常の運用と同じ。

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
| E2E テスト | 36 件すべてパス |

TS-216G の Cortex-A55 は Pi 4 の Cortex-A72 より遅いため、
18,000 件規模の移行は 10〜20 分程度を見込む。

## 既知の制約

- **実機の RAW ファイルでの検証は未実施**。テストでは JPEG に RAW の拡張子を
  付けたファイルで拡張子処理を検証している。ARW / CR3 等の実ファイルでの
  日時読み取りは、本番投入前に実写ファイルで確認すること (exiftool 13.25 を使用)
- 改行を含むファイル名は処理できない (exiftool へは改行区切りでパスを渡すため)。
  該当ファイルはエラーログに出力し、移動しない
- `_Inbox` に残った `.DS_Store` 等の隠しファイルは無視するだけで削除しない
