#!/usr/bin/env bash
# Build the native benchmark test executable against the task's Linux distribution.
set -euo pipefail

if [[ $# != 1 ]]; then
    echo "Usage: bash $0 OUTPUT_DIRECTORY" >&2
    exit 2
fi

output="$(mkdir -p "$1" && cd "$1" && pwd)"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
context="$(mktemp -d)"
trap 'rm -rf -- "$context"' EXIT

# Copy the working source without local configuration, secrets, or build caches.
# The Rust crate embeds files from every folder listed here (include_str!).
git -C "$repo" ls-files -z -- src-tauri schemas scripts/remote-host src public preview/design-feedback |
    tar -C "$repo" --null -T - -cf - |
    tar -C "$context" -xf -
mkdir "$context/dist"
touch "$context/dist/index.html"

docker build --build-arg "BUILD_IMAGE=${KIT_BENCH_BUILD_IMAGE:-ubuntu:24.04}" \
    --output "type=local,dest=$output" --file - "$context" <<'DOCKERFILE'
# syntax=docker/dockerfile:1
ARG BUILD_IMAGE=ubuntu:24.04
FROM ${BUILD_IMAGE} AS build
ARG BUILD_IMAGE
ARG TARGETARCH
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl build-essential pkg-config libwebkit2gtk-4.1-dev \
    libayatana-appindicator3-dev librsvg2-dev libdbus-1-dev libssl-dev libxdo-dev
ENV CARGO_HOME=/opt/cargo RUSTUP_HOME=/opt/rustup PATH=/opt/cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | \
    sh -s -- -y --profile minimal --default-toolchain 1.100.1
WORKDIR /build
COPY . .
ENV CARGO_PROFILE_TEST_DEBUG=0 CARGO_INCREMENTAL=0
RUN --mount=type=cache,target=/opt/cargo/registry \
    --mount=type=cache,id=kit-harbor-${BUILD_IMAGE}-${TARGETARCH},target=/build/target \
    CARGO_TARGET_DIR=/build/target cargo test --locked --manifest-path src-tauri/Cargo.toml \
        --lib paired_harness_benchmark --no-run --message-format=json > /tmp/kit-build.jsonl && \
    mkdir /out && \
    install -m 755 "$(sed -n 's/.*"executable":"\([^"]*\)".*/\1/p' /tmp/kit-build.jsonl)" /out/kit-harness-bench

FROM scratch
COPY --from=build /out/kit-harness-bench /kit-harness-bench
DOCKERFILE
