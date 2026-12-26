# セットアップ (Docker / Docker Compose)

Docker が動作する環境向けの手順。
QNAP Container Station を使う場合は [setup-qnap.md](setup-qnap.md) を参照。

## 1. ディレクトリを用意する

写真を保管するディレクトリを決める。この直下に `_Inbox` などが作られる。

```bash
mkdir -p /path/to/your/photos
```

**先に自分で作っておくこと。** 存在しないパスをバインドマウントすると
Docker が root 所有で作成し、後から書き込めなくなることがある。

## 2. 起動する

### docker run

```bash
docker run -d \
  --name photo-organizer \
  --restart unless-stopped \
  --pid=host \
  --cap-add SYS_PTRACE \
  -v /path/to/your/photos:/data \
  -e TZ=Asia/Tokyo \
  --memory 256m \
  ghcr.io/haruka-aisaka/photo-organizer:0.6.0
```

`--pid=host` と `--cap-add SYS_PTRACE` はオープンハンドル検知
(転送中のファイルを誰かが開いていないかの確認) に使う。
省略しても安定待ちの判定で動作するが、起動ログに WARN が出る。

### Docker Compose

[`docker-compose.yml`](../docker-compose.yml) の `volumes` を書き換えて起動する。

```bash
docker compose up -d
docker compose logs -f
```

## 3. 起動を確認する

```
INFO 起動 inbox="/data/_Inbox" archive="/data" unsorted="/data/_Unsorted" ...
```

## 4. 動作を確認する

`_Inbox` に写真を 1 枚置く。数秒から 1 分ほどで移動する。

```
INFO 整理完了 source="/data/_Inbox/DSCF0947.JPG" destination="/data/Photo/2026/2026-08/20260819_065654_DSCF0947.jpg" detail="DateTimeOriginal"
```

あわせて、**作られたディレクトリ内のファイルを自分のユーザーで削除できるか**確認する。
できない場合は [operations.md の「パーミッション」](operations.md#パーミッション) を参照。

## 自分でビルドする

公開イメージを使わない場合。

```bash
git clone https://github.com/haruka-aisaka/photo-organizer.git
cd photo-organizer
docker build -t photo-organizer:local .
```

Compose を使う場合は [`docker-compose.build.yml`](../docker-compose.build.yml) を利用する。

```bash
docker compose -f docker-compose.build.yml up -d --build
```

## タイムゾーンについて

`TZ` は必ず自分の地域に合わせること。イメージの既定は `UTC`。

動画 (MP4 など) の作成日時は仕様上 UTC で記録されるため、
本ツールは `TZ` に従ってローカル時刻へ変換してから振り分ける。
`TZ` が正しくないと、深夜に撮影した動画が前日のフォルダに入る。

静止画の `DateTimeOriginal` はカメラのローカル時刻がそのまま記録されているため、
`TZ` の影響を受けない。
