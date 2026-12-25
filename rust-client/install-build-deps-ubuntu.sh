#!/usr/bin/env bash
# Installs, with apt only, what build.sh needs to compile the Linux client on Ubuntu 22.04 (glibc 2.35).
# Used by .github/workflows/rust-client.yml (inside the ubuntu:22.04 container) and by local Docker runs.
# Vulkan: the client loads the loader at run time (dlopen), so only the headers/loader dev package are needed
# to build; shaderc (compiled from its vendored source by the shaderc-sys crate) needs cmake, ninja and python3.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  ca-certificates curl git zip unzip xz-utils \
  build-essential pkg-config cmake ninja-build python3 python3-pip patchelf binutils \
  libvulkan-dev libxkbcommon-dev libwayland-dev libasound2-dev libudev-dev libdbus-1-dev \
  libx11-dev libxcb1-dev libssl-dev
# rustup itself (the toolchain is the one pinned by the fork, installed by build.sh).
if ! command -v rustup >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none --no-modify-path
fi
