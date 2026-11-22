#!/bin/sh
# Rebuild the TLS engine (tls/, Rust + rustls) into src/tls-wasm/.
# The output is committed, so deploying doesn't need a Rust toolchain.
# Needs: rustup target wasm32-unknown-unknown, rustup component llvm-tools,
#        a clang that targets wasm32 (Apple clang does), and
#        wasm-bindgen-cli at the same version as the wasm-bindgen crate in tls/Cargo.lock.
set -eu
cd "$(dirname "$0")/.."
LLVM_AR="$(find "$(rustc --print sysroot)/lib/rustlib" -name llvm-ar -type f | head -1)"
[ -n "$LLVM_AR" ] || { echo "llvm-ar not found: rustup component add llvm-tools" >&2; exit 1; }
(cd tls && CC_wasm32_unknown_unknown=clang AR_wasm32_unknown_unknown="$LLVM_AR" \
	cargo build --release --target wasm32-unknown-unknown)
rm -rf src/tls-wasm
wasm-bindgen --target web --out-dir src/tls-wasm --out-name tls \
	tls/target/wasm32-unknown-unknown/release/edgeircd_tls.wasm
# We always initialise with the bundled module (initSync), never by fetching a URL.
sed -i.bak "s|module_or_path = new URL('tls_bg.wasm', import.meta.url);|throw new Error('initialise with initSync({ module })');|" src/tls-wasm/tls.js
rm -f src/tls-wasm/tls.js.bak src/tls-wasm/tls_bg.wasm.d.ts # we import the .wasm as a WebAssembly.Module (src/wasm.d.ts)
ls -l src/tls-wasm
