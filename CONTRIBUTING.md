# 開発者向けガイド

## 必要なもの

Docker だけ。Deno と exiftool はイメージに含まれるため、
ホストにインストールする必要はない。

## セットアップ

```bash
git clone https://github.com/haruka-aisaka/photo-organizer.git
cd photo-organizer
docker build -t photo-organizer:dev .
```

## 型チェック

```bash
docker run --rm -v "$PWD/src:/app/src:ro" \
  --entrypoint deno photo-organizer:dev check src/main.ts
```

## テスト

`src` と `test` をマウントするので、コードを変えても再ビルドは不要。

```bash
docker run --rm -e TZ=Asia/Tokyo \
  -v "$PWD/src:/app/src:ro" \
  -v "$PWD/test:/app/test:ro" \
  -v "$PWD/test/readonly:/readonly:ro" \
  --entrypoint deno photo-organizer:dev \
  test --allow-all test/e2e_test.ts
```

`TZ` は必ず指定する。UTC から JST への変換を検証しているため、
イメージの既定値 (`UTC`) のままだと落ちる。

特定のテストだけ実行する場合。

```bash
docker run --rm -e TZ=Asia/Tokyo \
  -v "$PWD/src:/app/src:ro" -v "$PWD/test:/app/test:ro" \
  --entrypoint deno photo-organizer:dev \
  test --allow-all --filter "冪等" test/e2e_test.ts
```

### テストの構成

| 分類 | 内容 |
|---|---|
| 単体レベル | 命名規則、日時解析、拡張子分割 |
| 正常系 | JPG / RAW / 動画、年月の振り分け、dry-run |
| 異常系 | 日時なし、破損ファイル、画像以外、書き込み不可 |
| エッジケース | 冪等性、連写、同名別内容、巨大ファイル、大量投入、日本語ファイル名 |

`test/readonly` は書き込み不可の状況を再現するために読み取り専用でマウントする
(意図的に空のディレクトリ)。

### フィクスチャ

`test/fixtures/tiny.jpg` (411 バイト) と `tiny.mp4` (2.2KB) をコピーし、
exiftool で日時を書き込んで使う。`test/helpers.ts` を参照。

exiftool は中身と拡張子が食い違うファイルへの書き込みを拒否するため、
`.jpg` として書き込んでから改名している。

## 手元で動かす

```bash
mkdir -p /tmp/photos
docker run --rm \
  -v /tmp/photos:/data \
  -e TZ=Asia/Tokyo -e RUN_ONCE=1 -e STABLE_SECONDS=0 -e DRY_RUN=1 \
  photo-organizer:dev
```

`RUN_ONCE=1` で 1 巡して終了、`DRY_RUN=1` で移動せず予定のみ出力。

## 配布用イメージを作る

**`docker save` の出力をそのまま配布してはいけない。**

Docker 25 以降 (containerd イメージストア) の `docker save` は
OCI アーカイブ形式 (`oci-layout` + `blobs/`) を出力する。
一部の NAS 向け Docker 環境はこれに対応しておらず、
取り込もうとすると `Invalid File Format` で拒否される。

skopeo でレガシー docker-archive 形式に変換する。

```bash
# 1. OCI アーカイブとして書き出す
docker save -o /tmp/oci.tar photo-organizer:dev
chmod 644 /tmp/oci.tar

# 2. レガシー形式へ変換する
docker run --rm -v /tmp:/work quay.io/skopeo/stable:latest copy \
  oci-archive:/work/oci.tar \
  docker-archive:/work/docker.tar:photo-organizer:dev

# 3. 圧縮する
gzip -c /tmp/docker.tar > photo-organizer-docker.tar.gz
```

### 形式を検証する

```bash
tar tzf photo-organizer-docker.tar.gz | grep -qx oci-layout \
  && echo "NG: OCI 形式のまま" || echo "OK: レガシー形式"
tar tzf photo-organizer-docker.tar.gz | grep -qx repositories \
  && echo "OK: repositories あり" || echo "NG"
```

### 往復検証

配布前にイメージを消して復元し、テストが通ることを確認する。

```bash
docker rmi photo-organizer:dev
docker load -i /tmp/docker.tar
# テストを再実行する
```

この変換と検証は `.github/workflows/release.yml` が自動で行う。

## リリース手順

1. `README.md` / `docker-compose.yml` / `docs/` 内のバージョン参照を更新する
   (`grep -rn 'photo-organizer:0' README.md docs/ docker-compose.yml` で漏れを確認)
2. 変更内容をコミットする
3. タグを打って push する

```bash
git tag v0.1.3
git push origin v0.1.3
```

`release.yml` が以下を実行する。

- linux/amd64 と linux/arm64 のイメージをビルドし GHCR へ push
- レガシー形式の `.tar.gz` を生成し、形式を検証して Release に添付

## コミットメッセージ

日本語で、何を変えたかと**なぜ変えたか**を書く。

```
v0.1.2: 先頭の日時プレフィックスを取り除いてから命名する

デプロイ後の実運用で 2 つの問題が判明した。
...
```

## 設計方針

変更を加える前に [docs/design-decisions.md](docs/design-decisions.md) と
[CLAUDE.md](CLAUDE.md) を読むこと。
守るべき不変条件と、その背景にある判断が書いてある。
