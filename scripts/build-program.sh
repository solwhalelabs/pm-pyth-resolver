#!/usr/bin/env bash
# Build the pyth_resolver SBF program into target/deploy/pyth_resolver.so.
# Needs the Solana CLI (cargo-build-sbf) and rustup on PATH.
set -euo pipefail
cd "$(dirname "$0")/../programs/pyth_resolver"
cargo-build-sbf --sbf-out-dir ../../target/deploy "$@"
