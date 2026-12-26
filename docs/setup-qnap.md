# セットアップ (QNAP Container Station)

QNAP NAS の Container Station で常駐させる手順。
SSH は不要で、すべて Web UI から完結する。

> **確認環境**: QNAP TS-216G (ARM Cortex-A55 / RAM 4GB) + QTS

## 事前準備

### 写真用の共有フォルダを作る

File Station で写真を保管するフォルダを作成する。
例として共有フォルダ `MyShare` の下に `CameraPhotos` を作る。

**必ず先に File Station で作成すること。** 存在しないパスをバインドマウントすると
Container Station が root 所有で作成し、SMB から書き込めなくなる。

### 実パスを確認する

QNAP では共有フォルダが 2 つの経路から見える。

```
/share/<共有名>                    シンボリックリンク
/share/CACHEDEV1_DATA/<共有名>     実パス
```

ストレージプール名は `CACHEDEV1_DATA` とは限らない。
File Station でフォルダのプロパティを開いて実パスを確認する。

## 方法 A: GHCR から取得する (推奨)

NAS がインターネットに接続できる場合はこちらが簡単。

1. Container Station → **Images** → **Pull**
2. イメージ名に `ghcr.io/haruka-aisaka/photo-organizer:0.6.0` を指定
3. 取得後、下記「アプリケーションとして起動する」へ

## 方法 B: イメージファイルを取り込む

NAS がインターネットに接続できない場合。

### イメージを入手する

[Releases](https://github.com/haruka-aisaka/photo-organizer/releases) から
**`photo-organizer-<version>-arm64-docker.tar.gz`**
(x86 系 NAS なら `-amd64-`) をダウンロードする。

> **重要**: ファイル名に `-docker` が付いたものを使うこと。
>
> Container Station 同梱の Docker は **OCI アーカイブ形式に対応していない**。
> `docker save` の出力をそのまま渡すと `Invalid File Format` で拒否される。
> Release に添付されている `-docker.tar.gz` は、古い Docker が読める
> レガシー docker-archive 形式に変換済みのもの。

自分で変換する場合は [CONTRIBUTING.md](../CONTRIBUTING.md#配布用イメージを作る) を参照。

### 取り込む

1. Container Station → **Images** → **Import**
2. ダウンロードした `.tar.gz` を選択

> **`Invalid File Format` が出る場合**
>
> Container Station には **Containers** と **Images** の両方に Import があり、
> **Containers 側にイメージを渡すと同じエラーが出る**。
> 左メニューの **Images** に入ってから Import すること。

## アプリケーションとして起動する

**CLI (`docker run`) ではなく UI から作成すること。**
CLI で作成したコンテナは Container Station の UI に表示されるものの、
自動起動を有効にできない場合がある。NAS 再起動後に復帰しなくなる。

1. Container Station → **Applications** → **Create**
2. 名前を `photo-organizer` とする
3. 下記の YAML を貼り付け、`volumes` のパスを実環境に合わせる
4. **Validate** で構文を確認
5. **Create**

```yaml
services:
  photo-organizer:
    image: ghcr.io/haruka-aisaka/photo-organizer:0.6.0
    container_name: photo-organizer
    restart: unless-stopped
    # オープンハンドル検知に必要。NAS の Samba (smbd) が開いているファイルを
    # /proc から確認し、転送中のファイルには決して触らないようにする。
    pid: host
    cap_add:
      - SYS_PTRACE
    volumes:
      # 【要変更】確認した実パスに合わせる
      - /share/CACHEDEV1_DATA/MyShare/CameraPhotos:/data
    environment:
      TZ: Asia/Tokyo
      CLOSE_STABLE_SECONDS: "30"
      STABLE_SECONDS: "60"
      HANDLE_CHECK: auto
      UNWRITTEN_TIMEOUT_HOURS: "24"
      INTEGRITY_CHECK: "on"
      INCOMPLETE_TIMEOUT_HOURS: "24"
      BATCH_SIZE: "200"
      DUPLICATE_POLICY: quarantine
      DIR_MODE: "777"
      POLL_INTERVAL_MS: "60000"
      LOG_EACH: "1"
    user: "0:0"
    mem_limit: 256m
```

> **Validate で弾かれる場合**: `mem_limit` と `logging` を削除してみる。
> Container Station のパーサーが対応していないことがある。
> `pid: host` / `cap_add` が弾かれる場合も同様に削除して構わない
> (ハンドル検知は無効になるが、安定待ちの判定で動作は継続する)。
>
> **Create に失敗する場合**: `volumes` のパスをシンボリックリンク側
> (`/share/MyShare/CameraPhotos`) に変えてみる。

## 動作を確認する

Applications → photo-organizer → ログ。

まず起動直後のログで**転送中判定の方式**を確認する。

```
INFO 転送中判定: オープンハンドル検知が有効 detail="fd を読めるプロセス 230/230"
```

`WARN 転送中判定: ハンドル検知が使えないため…` と出る場合は
`pid: host` と `cap_add: SYS_PTRACE` が効いていない。
そのままでも動作するが、転送が長く停滞した場合の保護が弱くなる。

```
INFO 起動 inbox="/data/_Inbox" archive="/data" unsorted="/data/_Unsorted" ...
```

次に SMB で `CameraPhotos/_Inbox` に写真を 1 枚置く。

```
INFO 整理完了 source="/data/_Inbox/DSCF0947.JPG" destination="/data/Photo/2026/2026-08/20260819_065654_DSCF0947.jpg"
```

最後に、**作られた `Photo/2026/2026-08/` の中のファイルを SMB から削除できるか**確認する。
できない場合は [operations.md の「パーミッション」](operations.md#パーミッション) を参照。

## QNAP 固有の注意点

### DIR_MODE は 777 を推奨

コンテナを root で動かすと、作られるディレクトリは root 所有になる。
SMB のログインユーザーは root のグループに属さないため、
`775` では「その他」に書き込み権が無く `_Inbox` に投入できない。

共有フォルダ自体が QTS の権限設定で保護されているため、
その内側で `777` とすることによる実害はない。

コンテナの実行ユーザーを共有フォルダの実 UID:GID に合わせるなら `775` でよい。
UID は SSH で確認できる。

```bash
stat -c '%u:%g' /share/CACHEDEV1_DATA/MyShare/CameraPhotos
```

### Multimedia Console のインデックス対象に含めない

QNAP のマルチメディア機能を有効にすると、
写真フォルダ内に隠しサムネイルディレクトリが生成される。
アーカイブを純粋に保ちたい場合は対象から外しておく。
