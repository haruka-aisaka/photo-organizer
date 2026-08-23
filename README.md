# photo-organizer

撮影した写真を **EXIF の撮影日時をもとに自動で整理する**常駐ツール。
投入用ディレクトリにファイルを放り込むだけで、年月ごとのフォルダに振り分け、
撮影日時を含む一意な名前にリネームする。

NAS 上の Docker で動かすことを想定しているが、Docker が動く環境ならどこでも使える。

```
photos/
  _Inbox/                              ← ここにファイルを投入する
  2026/
    2026-08/
      20260819_065654_DSCF0947.raf     ← 撮影日時 + 元のファイル名
      20260819_065654_DSCF0947.jpg
  _Unsorted/
    _no_date/                          ← 撮影日時が読めなかったもの
    _duplicates/                       ← 既存と内容が完全一致したもの
    _conflicts/                        ← 同名だが内容が異なるもの (要確認)
```

## 特徴

- **冪等** — 同じ写真は必ず同じパスに決まる。同じ SD カードを何度投入しても重複しない。
  整理済みのファイルを投入し直しても増殖しない
- **非破壊** — 判断できないファイルは削除せず `_Unsorted` へ退避する。
  移動に失敗した場合も原本は残り、次の巡回で再試行される
- **無言の上書きをしない** — 同名で内容が異なるファイルは退避してエラーログを出す
- **RAW と JPG が隣り合う** — 拡張子だけが違う同名になるのでペアが一目で分かる
- **転送中のファイルに触らない** — サイズと更新時刻が一定時間変化しないことを確認してから処理する
- **再構築可能** — 配置は EXIF から導出される。階層が乱れても再実行で復元できる
- **軽量** — 実測ピークメモリ 約 39MiB。1,200 件の処理が 17 秒 (Raspberry Pi 4 / arm64)

## 動作条件

- Docker が動作する環境 (linux/amd64 または linux/arm64)
- 空きメモリ 256MB 程度

## クイックスタート

```bash
docker run -d \
  --name photo-organizer \
  --restart unless-stopped \
  -v /path/to/your/photos:/data \
  -e TZ=Asia/Tokyo \
  ghcr.io/haruka-aisaka/photo-organizer:0.1.4
```

`/path/to/your/photos/_Inbox` にファイルを置くと自動的に整理される。

compose を使う場合は [`docker-compose.yml`](docker-compose.yml) の `volumes` を
書き換えて `docker compose up -d`。

### セットアップガイド

- [Docker / Docker Compose 全般](docs/setup-docker.md)
- [QNAP Container Station](docs/setup-qnap.md) — イメージ形式の注意点あり

## 命名規則

```
年/年-月/撮影日時_元のファイル名.拡張子
```

| 投入されたファイル | 整理後 |
|---|---|
| `DSCF0947.RAF` | `2026/2026-08/20260819_065654_DSCF0947.raf` |
| `IMG_1234.JPG` | `2026/2026-08/20260819_065654_IMG_1234.jpg` |
| `20230613_101924_32028FD5.jpg` | `2023/2023-06/20230613_191924_32028FD5.jpg` |

- 拡張子は小文字に正規化される
- 元のファイル名を残すことで、秒単位まで同一になる連写を区別できる
- 元のファイル名の先頭に `YYYYMMDD_HHMMSS_` が付いている場合は取り除く。
  写真共有サービスからの書き出しで日時が二重になるのを防ぐ
- 撮影日時は `DateTimeOriginal` を使い、無ければ `CreateDate` にフォールバックする。
  動画の日時は UTC で記録されるため、`TZ` で指定したタイムゾーンに変換する

## 設定

すべて環境変数で指定する。

| 変数 | 既定値 | 説明 |
|---|---|---|
| `TZ` | `UTC` | 撮影日時の解釈に使うタイムゾーン |
| `ARCHIVE_DIR` | `/data` | 整理先のルート。直下に `年/年-月/` を作る |
| `INBOX_DIR` | `$ARCHIVE_DIR/_Inbox` | 監視対象 |
| `UNSORTED_DIR` | `$ARCHIVE_DIR/_Unsorted` | 退避先 |
| `STABLE_SECONDS` | `5` | 転送完了と判定するまでの無変化時間。一括移行時は `0` |
| `BATCH_SIZE` | `200` | exiftool 1 回あたりの処理件数 |
| `DUPLICATE_POLICY` | `quarantine` | `quarantine` = 退避 / `delete` = 削除 |
| `DIR_MODE` | `777` | 新規作成するディレクトリのパーミッション (8 進数)。下記参照 |
| `DRY_RUN` | `false` | 移動せず予定のみ出力 |
| `RUN_ONCE` | `false` | 1 巡して終了。一括移行やテストで使う |
| `POLL_INTERVAL_MS` | `60000` | 変更通知の取りこぼしに備えた走査間隔 |
| `LOG_EACH` | `true` | 1 件ずつログに出す。大量移行時は `0` を推奨 |

### `DIR_MODE` について

既定を `777` にしているのは、**コンテナを root で動かしつつ、別のユーザーが
SMB や NFS 経由で `_Inbox` に投入する**構成が主用途のため。
`775` だと root のグループに属さない利用者に書き込み権が無く、投入できない。

なお**ファイル自体の所有者とパーミッションは保持される**。
コピーではなく rename で移動するため、投入したユーザーの所有のまま整理される。
`DIR_MODE` が効くのは本ツールが新規作成するディレクトリだけ。

対象ディレクトリが共有フォルダの権限などで保護されている前提なら、
その内側を `777` にする実害はない。
厳密にしたい場合は、コンテナの実行ユーザーを対象ディレクトリの所有者に合わせて
`775` に戻す ([docs/operations.md](docs/operations.md#パーミッション) 参照)。

## ドキュメント

| 文書 | 内容 |
|---|---|
| [docs/setup-docker.md](docs/setup-docker.md) | Docker / Compose でのセットアップ |
| [docs/setup-qnap.md](docs/setup-qnap.md) | QNAP Container Station でのセットアップ |
| [docs/operations.md](docs/operations.md) | 日常運用・一括移行・トラブルシュート |
| [docs/design-decisions.md](docs/design-decisions.md) | 設計判断とその根拠 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 開発・テスト手順 |

## 動作実績

| 項目 | 結果 |
|---|---|
| E2E テスト | 36 件 |
| 1,200 件の一括処理 | 17 秒 (Raspberry Pi 4 / arm64) |
| ピークメモリ | 約 39MiB (上限 192MB で OOM なし) |
| 実機での 502 件処理 | 約 15 秒 (QNAP TS-216G / Cortex-A55) |

読み取り確認済みの形式: JPEG / Fujifilm RAF / MP4 / MOV

動画は実機 14 本 (スマホ、ドローン、ミラーレス、写真共有サービスからの
書き出し) で撮影日時の読み取りとタイムゾーン変換を確認済み。
ただし下記「既知の制約」のとおり、カメラによってはずれる可能性が残る。

## 既知の制約

- 改行を含むファイル名は処理できない。
  exiftool へは改行区切りでパスを渡すため。該当ファイルはエラーログに出力し、移動しない
- `_Inbox` に残った `.DS_Store` などの隠しファイルは無視するだけで削除しない
- 撮影日時を持たないファイルは整理できない。`_Unsorted/_no_date/` へ退避される
- **動画の日時がカメラによってずれる可能性がある**。
  QuickTime / MP4 の日時は仕様上 UTC だが、ローカル時刻を書き込む
  カメラも存在する。本ツールは仕様通り UTC とみなして `TZ` へ変換するため、
  そうしたカメラではタイムゾーンの差分だけ未来にずれる。
  実機 14 本 (スマホ、ドローン、ミラーレス等) では全て仕様通り UTC だったが、
  手持ちの機種で一度確認することを勧める

  ```bash
  # 変換前の生の値を見る。実際の撮影時刻と一致すれば
  # そのカメラはローカル時刻を書いている (ずれる)
  exiftool -api QuickTimeUTC=0 -QuickTime:CreateDate 動画ファイル
  ```

## ライセンス

[MIT](LICENSE)
