# Reproducible toolchain for ts2vault's IR-stage obfuscation.
#
# Pins:
#   - LLVM 23.1.7 (official Linux ARM64 prebuilt) for building our pass plugin.
#   - Rust nightly whose embedded LLVM is ALSO 23.1.x, so the plugin's ABI
#     matches the rustc that loads it (-Zllvm-plugins requires a major match;
#     we assert an exact major.minor match at build time and fail loudly).
#
# Build (from repo root):
#   docker build --platform=linux/arm64 -t ts2vault-obf -f tools/docker/Dockerfile .
# Then compile the obfuscated VM:
#   docker run --rm -v "$PWD":/work ts2vault-obf /work/tools/docker/build-obfuscated.sh
#
# Host is arm64, Docker is linux/aarch64 — native, no emulation.

FROM ubuntu:24.04

ARG LLVM_VERSION=23.1.7
ARG LLVM_URL=https://github.com/llvm/llvm-project/releases/download/llvmorg-${LLVM_VERSION}/LLVM-${LLVM_VERSION}-Linux-ARM64.tar.xz
# A nightly known to embed LLVM 23.1.x. Overridable at build time if the floating
# nightly drifts to a different LLVM; the assertion step below guards correctness.
ARG RUST_NIGHTLY=nightly

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils cmake ninja-build g++ git python3 \
      pkg-config libzstd-dev zlib1g-dev libxml2-dev nodejs && \
    rm -rf /var/lib/apt/lists/*

# --- LLVM 23.1.7 prebuilt (dev libs + CMake config for the plugin build) -----
RUN mkdir -p /opt/llvm && cd /opt/llvm && \
    echo "Downloading LLVM ${LLVM_VERSION} (~1.7GB)..." && \
    curl -fL "${LLVM_URL}" -o llvm.tar.xz && \
    tar --strip-components=1 -xf llvm.tar.xz && rm llvm.tar.xz && \
    test -f /opt/llvm/bin/llvm-config && \
    test -d /opt/llvm/lib/cmake/llvm || \
      (echo "FATAL: prebuilt lacks lib/cmake/llvm — cannot build a plugin against it" && exit 1)
ENV PATH=/opt/llvm/bin:$PATH
ENV LLVM_DIR=/opt/llvm/lib/cmake/llvm

# --- Rust nightly, LLVM major.minor asserted to match the prebuilt -----------
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --default-toolchain "${RUST_NIGHTLY}" \
      --profile minimal --component rust-src
ENV PATH=/root/.cargo/bin:$PATH
RUN rustup target add wasm32-unknown-unknown && \
    RUSTC_LLVM="$(rustc +${RUST_NIGHTLY} --version --verbose | sed -n 's/^LLVM version: //p')" && \
    PREBUILT_LLVM="$(llvm-config --version)" && \
    echo "rustc LLVM: ${RUSTC_LLVM} | prebuilt LLVM: ${PREBUILT_LLVM}" && \
    RMM="$(echo "$RUSTC_LLVM" | cut -d. -f1-2)" && \
    PMM="$(echo "$PREBUILT_LLVM" | cut -d. -f1-2)" && \
    test "$RMM" = "$PMM" || \
      (echo "FATAL: rustc LLVM ${RUSTC_LLVM} != prebuilt LLVM ${PREBUILT_LLVM} (major.minor must match for -Zllvm-plugins). Pass --build-arg RUST_NIGHTLY=nightly-YYYY-MM-DD that ships LLVM ${PMM}.x" && exit 1)

WORKDIR /work
