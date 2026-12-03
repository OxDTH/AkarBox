# syntax=docker/dockerfile:1
# AkarBox self-hosted image: `docker compose up -d`, then open http://localhost:8080

# --- 1. Build the web UI -------------------------------------------------------
FROM node:22-bookworm-slim AS web
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# --- 2. Build the Rust server (the UI gets embedded into the binary) -----------
FROM rust:1-bookworm AS server
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY --from=web /src/frontend/dist ./frontend/dist
RUN cargo build --release --locked -p akarbox-server

# --- 3. Optional: Real-ESRGAN for AI upscaling ---------------------------------
# The release binary is x86_64 only, so it is skipped on arm64 (Apple Silicon,
# Raspberry Pi), where upscaling falls back to ImageMagick. Build with
# --build-arg WITH_REALESRGAN=false to skip it anywhere (~50 MB smaller).
FROM debian:bookworm-slim AS realesrgan
ARG WITH_REALESRGAN=true
# Set automatically by BuildKit (docker build / docker compose) to amd64, arm64...
ARG TARGETARCH
ARG REALESRGAN_URL=https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip
RUN mkdir -p /opt/realesrgan \
 && if [ "$WITH_REALESRGAN" = "true" ] && [ "${TARGETARCH:-amd64}" = "amd64" ]; then \
      apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip \
      && curl -fsSL "$REALESRGAN_URL" -o /tmp/realesrgan.zip \
      && unzip -q /tmp/realesrgan.zip -d /opt/realesrgan -x '*.mp4' \
      && chmod +x /opt/realesrgan/realesrgan-ncnn-vulkan; \
    fi

# --- 4. Runtime: the server + the converter tools it drives --------------------
FROM debian:bookworm-slim
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates ffmpeg imagemagick ghostscript librsvg2-bin pandoc qpdf libheif-examples libraw-bin \
      libarchive-tools \
      # Vulkan for Real-ESRGAN: a GPU driver if passed through, else Mesa's CPU driver.
      libvulkan1 mesa-vulkan-drivers libgomp1 \
      # VAAPI video encoding for AMD and older Intel GPUs (the Intel driver is added below).
      mesa-va-drivers \
      libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
      fonts-dejavu fonts-liberation \
 # Intel's VAAPI driver (Broadwell and newer) only exists for x86_64.
 && if [ "${TARGETARCH:-amd64}" = "amd64" ]; then apt-get install -y --no-install-recommends intel-media-va-driver; fi \
 && rm -rf /var/lib/apt/lists/* \
 # Debian's ImageMagick policy blocks PDF by default; we need it for PDF <-> image.
 && sed -i 's/rights="none" pattern="PDF"/rights="read|write" pattern="PDF"/' /etc/ImageMagick-6/policy.xml \
 # Debian's limits (256 MiB memory, 1 GiB disk) are too small for big images:
 # a 4x upscale to 8000x5656 fails with "cache resources exhausted". These fit
 # the largest result AkarBox allows (8192x8192). ImageMagick uses memory first,
 # then spills to disk under /tmp, so the limits are ceilings, not reservations.
 && sed -i -E \
      -e 's/(name="memory" value=)"[^"]*"/\1"2GiB"/' \
      -e 's/(name="map" value=)"[^"]*"/\1"4GiB"/' \
      -e 's/(name="disk" value=)"[^"]*"/\1"8GiB"/' \
      -e 's/(name="area" value=)"[^"]*"/\1"512MP"/' \
      -e 's/(name="width" value=)"[^"]*"/\1"32KP"/' \
      -e 's/(name="height" value=)"[^"]*"/\1"32KP"/' \
      /etc/ImageMagick-6/policy.xml \
 && useradd --system --create-home --uid 10001 akarbox

COPY --from=server /src/target/release/akarbox-server /usr/local/bin/akarbox-server
COPY --from=realesrgan /opt/realesrgan /opt/realesrgan

USER akarbox
ENV AKARBOX_ADDR=0.0.0.0:8080 \
    AKARBOX_DOCKER=1 \
    AKARBOX_REALESRGAN_DIR=/opt/realesrgan \
    HOME=/home/akarbox \
    TMPDIR=/tmp
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["sh", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080"]
ENTRYPOINT ["akarbox-server"]
