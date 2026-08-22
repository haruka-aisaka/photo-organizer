# arm64 (Raspberry Pi 4 / QNAP TS-216G の Cortex-A55) で動作する
FROM denoland/deno:debian

# exiftool 本体。Debian パッケージ名は libimage-exiftool-perl
RUN apt-get update \
 && apt-get install -y --no-install-recommends libimage-exiftool-perl tzdata \
 && rm -rf /var/lib/apt/lists/*

ENV TZ=Asia/Tokyo
WORKDIR /app

COPY src/ ./src/

# 依存を事前にキャッシュし、実行時のネットワークアクセスを不要にする
RUN deno cache src/main.ts

# 権限は最小限。/data 配下の読み書きと exiftool の実行のみ許可する
ENTRYPOINT ["deno", "run", \
  "--allow-read=/data", \
  "--allow-write=/data", \
  "--allow-run=exiftool", \
  "--allow-env", \
  "src/main.ts"]
