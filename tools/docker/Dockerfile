# Reproducible toolchain for ts2vault's IR-stage obfuscation.
#
# Pins:
#   - LLVM 23.1.7 (official Linux ARM64 prebuilt) for building our pass plugin.
#   - Rust nightly whose embedded LLVM is ALSO 23.1.x, so the plugin's ABI
#     matches the rustc that loads it (-Zllvm-plugins requires a major match;
#     we assert an exact major.minor match at build time and fail loudly).
#   - Node 22, for the runtime suite that build-obfuscated.sh runs afterwards.
#
# Build (from repo root):
#   docker build --platform=linux/arm64 -t ts2vault-obf -f tools/docker/Dockerfile .
# Then compile the obfuscated VM:
#   docker run --rm -v "$PWD":/work ts2vault-obf /work/tools/docker/build-obfuscated.sh
#
# Needs an arm64 host (Apple Silicon, or an arm64 Linux machine such as the
# ubuntu-24.04-arm runner); the image is linux/arm64, so nothing is emulated.

FROM ubuntu:24.04

# When overriding a version, override its checksum with it.
ARG LLVM_VERSION=23.1.7
ARG LLVM_SHA256=66cef051e42dd9b131130495079886549a51c6c03766636a7ec3d505c04ff153
ARG LLVM_URL=https://github.com/llvm/llvm-project/releases/download/llvmorg-${LLVM_VERSION}/LLVM-${LLVM_VERSION}-Linux-ARM64.tar.xz
ARG NODE_VERSION=22.24.0
ARG NODE_SHA256=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152
# A nightly known to embed LLVM 23.1.x. Overridable at build time if the floating
# nightly drifts to a different LLVM; the assertion step below guards correctness.
ARG RUST_NIGHTLY=nightly

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils cmake ninja-build g++ git python3 \
      pkg-config libzstd-dev zlib1g-dev libxml2-dev && \
    rm -rf /var/lib/apt/lists/*

# --- Node, for the runtime suite ---------------------------------------------
# Not from apt: Ubuntu 24.04 ships Node 18 and the packages require 20 or later.
RUN set -eu; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-arm64.tar.xz" -o /tmp/node.tar.xz; \
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; \
    rm /tmp/node.tar.xz; \
    node --version

# --- LLVM 23.1.7 prebuilt (dev libs + CMake config for the plugin build) -----
# Unpacked in full it takes 12 GB, most of it Clang, Flang, MLIR and LLDB, which a
# hosted runner's disk has no room for. The plugin needs only LLVM itself: headers,
# the CMake package, llvm-config, and the files whose existence that package checks.
RUN set -eu; \
    mkdir -p /opt/llvm; cd /opt/llvm; \
    echo "Downloading LLVM ${LLVM_VERSION} (~1.7GB)..."; \
    curl -fL "${LLVM_URL}" -o /tmp/llvm.tar.xz; \
    echo "${LLVM_SHA256}  /tmp/llvm.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/llvm.tar.xz --strip-components=1 \
      --exclude='*/bin/clang*' --exclude='*/bin/flang*' --exclude='*/bin/mlir*' \
      --exclude='*/bin/lld*' --exclude='*/bin/bbc' --exclude='*/bin/fir-*' \
      --exclude='*/lib/libclang*' --exclude='*/lib/libMLIR*' \
      --exclude='*/lib/libFortran*' --exclude='*/lib/liblldb*'; \
    rm /tmp/llvm.tar.xz; \
    test -x bin/llvm-config; \
    test -d lib/cmake/llvm || \
      { echo "FATAL: prebuilt lacks lib/cmake/llvm — cannot build a plugin against it"; exit 1; }; \
    du -sh /opt/llvm
ENV PATH=/opt/llvm/bin:$PATH
ENV LLVM_DIR=/opt/llvm/lib/cmake/llvm

# --- Rust nightly, LLVM major.minor asserted to match the prebuilt -----------
# It becomes rustup's default toolchain, which is what build-obfuscated.sh uses.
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
