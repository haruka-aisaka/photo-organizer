# arm64 / amd64 の両方で動作する。
# ベースイメージはバージョンとダイジェストで固定し、ビルドの再現性を確保する。
# 更新は意識的に行う (Deno のメジャー更新で壊れるのを避けるため)。
FROM denoland/deno:debian-2.9.5@sha256:b429777c3dcff34a6488f365a1537db1640b2d48379b60f5e6206be034472463

# exiftool 本体。Debian パッケージ名は libimage-exiftool-perl
RUN apt-get update \
 && apt-get install -y --no-install-recommends libimage-exiftool-perl tzdata \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

# タイムゾーンは利用者が必ず指定する前提。
# 既定を特定の地域にすると、指定を忘れた利用者の動画の日時が無言でずれる。
ENV TZ=UTC

WORKDIR /app

# 依存の解決を先に済ませ、ソース変更時にキャッシュが効くようにする
COPY deno.json deno.lock ./
COPY src/ ./src/

# ロックファイルどおりの依存だけを取得する。
# 実行時にネットワークアクセスは発生しない。
RUN deno install --frozen --entrypoint src/main.ts

LABEL org.opencontainers.image.title="photo-organizer" \
      org.opencontainers.image.description="EXIF の撮影日時をもとに写真と動画を自動整理する常駐ツール" \
      org.opencontainers.image.source="https://github.com/haruka-aisaka/photo-organizer" \
      org.opencontainers.image.licenses="MIT"

# 権限は最小限。/data 配下の読み書きと exiftool の実行のみ許可する。
# /proc の読み取りはオープンハンドル検知 (転送中ファイルの判定) に使う
ENTRYPOINT ["deno", "run", \
  "--cached-only", \
  "--allow-read=/data,/proc", \
  "--allow-write=/data", \
  "--allow-run=exiftool", \
  "--allow-env", \
  "src/main.ts"]
