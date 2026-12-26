//! Build script: bake the split-key secret `seedB` into the VM at compile time.
//!
//! M7-A (split-key decryption): the module's decryption key is
//! `K = key_schedule(seedA, seedB)`. `seedA` is passed in by JS at load time
//! (it rides in the bundle). `seedB` is compiled into the wasm here and never
//! appears in the JS bundle, so reading the JS-side seed is no longer enough to
//! decrypt a module offline — an attacker must also extract `seedB` from the
//! wasm and know the key schedule. In the default build `seedB` is an ordinary
//! constant there; only the opt-in LLVM-obfuscated build (tools/) hides it.
//!
//! The value comes from the `TS2VAULT_KEY_B` environment variable (a decimal or
//! 0x-hex u32), falling back to a fixed default so ordinary builds and tests are
//! reproducible. A release build injects a per-release secret via the env var;
//! the JS compiler must be given the *same* value (see packages/compiler).

fn main() {
    println!("cargo:rerun-if-env-changed=TS2VAULT_KEY_B");

    // Keep this default byte-identical to DEFAULT_KEY_B in the JS compiler
    // (packages/compiler/src/crypto.js).
    const DEFAULT_KEY_B: u32 = 0x9E3B_7A15;

    let key_b = match std::env::var("TS2VAULT_KEY_B") {
        Ok(s) => parse_u32(&s).unwrap_or_else(|| {
            panic!("TS2VAULT_KEY_B must be a u32 (decimal or 0x-hex), got: {s:?}")
        }),
        Err(_) => DEFAULT_KEY_B,
    };

    // Expose as a compile-time env so src/ can `env!("TS2VAULT_KEY_B_RESOLVED")`.
    println!("cargo:rustc-env=TS2VAULT_KEY_B_RESOLVED={key_b}");
}

fn parse_u32(s: &str) -> Option<u32> {
    let s = s.trim();
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        u32::from_str_radix(hex, 16).ok()
    } else {
        s.parse::<u32>().ok()
    }
}
