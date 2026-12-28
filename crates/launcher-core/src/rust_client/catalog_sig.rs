//! Signature of the Rust client catalog (minisign / Ed25519).
//!
//! The catalog decides which zip is downloaded and run, and it travels over a repository branch, so it is signed:
//! `catalog.json.minisig` sits next to `catalog.json` and is what `tauri signer sign` writes (the base64 of a
//! minisign signature file). The key is the same as the launcher updater's (`plugins.updater.pubkey` in
//! `src-tauri/tauri.conf.json`): one root of trust, and a test keeps the two copies equal. Rotating the key means
//! changing both; launchers already installed keep the old one, exactly as with the updater.
//!
//! The signature covers the exact bytes of `catalog.json` (never a re-serialisation), and its trusted comment must name
//! the file (`file:catalog.json`), so the signature of an installer (`file:<name>.exe`) cannot stand in for it.

use base64::Engine;
use minisign_verify::{PublicKey, Signature};

use crate::error::{Error, Result};

/// Public key, as written in `tauri.conf.json` (base64 of the `.pub` file).
pub const CATALOG_PUBKEY_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDc0RUQxQ0UxMEM4MTZBNTIKUldSU2FvRU00Unp0ZE9SYmZDU3crOGQ2MEZPM3ZjV3kveUNyaFBMcC92Z1dzc2JxMndxSG8rMksK";
/// A signature file is about 400 bytes; anything much bigger is not one.
pub const MAX_SIG_BYTES: usize = 4096;
/// The last field of the trusted comment (`tauri signer sign` writes `timestamp:<n>\tfile:<name>`).
const SIGNED_FILE: &str = "file:catalog.json";

/// The catalog bytes are signed by the embedded key.
pub fn verify_catalog(catalog_bytes: &[u8], sig_file_b64: &str) -> Result<()> {
    verify_with(CATALOG_PUBKEY_B64, catalog_bytes, sig_file_b64)
}

/// Same, with the key given (tests use their own).
pub(crate) fn verify_with(pubkey_b64: &str, catalog_bytes: &[u8], sig_file_b64: &str) -> Result<()> {
    let sig_b64 = sig_file_b64.trim();
    if sig_b64.is_empty() {
        return Err(Error::rust("rust_catalog_unsigned", "the catalog has no signature"));
    }
    if sig_b64.len() > MAX_SIG_BYTES {
        return Err(bad("the signature file is too big"));
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let text = b64.decode(sig_b64).map_err(|_| bad("the signature is not base64"))?;
    let text = String::from_utf8(text).map_err(|_| bad("the signature is not text"))?;
    let sig = Signature::decode(&text).map_err(|e| bad(format!("unreadable signature: {e}")))?;
    let key_text = b64.decode(pubkey_b64.trim()).map_err(|_| bad("the public key is not base64"))?;
    let key_text = String::from_utf8(key_text).map_err(|_| bad("the public key is not text"))?;
    let key = PublicKey::decode(&key_text).map_err(|e| bad(format!("unreadable public key: {e}")))?;
    // `false`: no legacy (non pre-hashed) signatures.
    key.verify(catalog_bytes, &sig, false).map_err(|e| bad(format!("the signature does not match: {e}")))?;
    // The trusted comment is covered by the signature (checked above); it must say what file was signed.
    if sig.trusted_comment().rsplit('\t').next() != Some(SIGNED_FILE) {
        return Err(bad("the signature is of another file"));
    }
    Ok(())
}

fn bad(why: impl std::fmt::Display) -> Error {
    Error::rust("rust_catalog_bad_signature", why)
}

#[cfg(test)]
mod tests {
    use super::*;

    pub const TEST_PUB: &str = include_str!("../../tests/fixtures/catalog-sig/test.pub");
    const CATALOG: &[u8] = include_bytes!("../../tests/fixtures/catalog-sig/catalog.json");
    const SIG: &str = include_str!("../../tests/fixtures/catalog-sig/catalog.json.minisig");
    const OTHER_KEY: &str = include_str!("../../tests/fixtures/catalog-sig/catalog.other-key.minisig");
    const WRONG_FILE: &str = include_str!("../../tests/fixtures/catalog-sig/catalog.wrong-file.minisig");

    #[test]
    fn a_good_signature_passes() {
        verify_with(TEST_PUB, CATALOG, SIG).expect("valid");
        // a trailing newline of the file is fine
        verify_with(TEST_PUB, CATALOG, &format!("{SIG}\n")).expect("valid with newline");
    }

    #[test]
    fn the_embedded_key_is_the_updater_key() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../../../../src-tauri/tauri.conf.json")).unwrap();
        assert_eq!(conf["plugins"]["updater"]["pubkey"].as_str(), Some(CATALOG_PUBKEY_B64));
        // and it is a key the verifier can read
        let key = base64::engine::general_purpose::STANDARD.decode(CATALOG_PUBKEY_B64).unwrap();
        PublicKey::decode(std::str::from_utf8(&key).unwrap()).expect("readable key");
    }

    #[test]
    fn missing_or_empty_signature_is_unsigned() {
        for s in ["", "  \n"] {
            let e = verify_with(TEST_PUB, CATALOG, s).unwrap_err();
            assert!(e.is_rust("rust_catalog_unsigned"), "{e}");
        }
    }

    #[test]
    fn altered_bytes_garbage_and_foreign_signatures_are_refused() {
        let mut changed = CATALOG.to_vec();
        changed[10] ^= 1;
        let longer = [CATALOG, b" "].concat();
        let cases: Vec<(&str, &[u8], String)> = vec![
            ("changed bytes", &changed, SIG.to_string()),
            ("a byte more", &longer, SIG.to_string()),
            ("other key", CATALOG, OTHER_KEY.to_string()),
            ("other file", CATALOG, WRONG_FILE.to_string()),
            ("not base64", CATALOG, "%%%%".to_string()),
            ("not a signature", CATALOG, base64::engine::general_purpose::STANDARD.encode("hello")),
            ("too big", CATALOG, "A".repeat(MAX_SIG_BYTES + 1)),
        ];
        for (what, bytes, sig) in cases {
            let e = verify_with(TEST_PUB, bytes, &sig).unwrap_err();
            assert!(e.is_rust("rust_catalog_bad_signature"), "{what}: {e}");
        }
        // the real key does not accept a test signature
        let e = verify_catalog(CATALOG, SIG).unwrap_err();
        assert!(e.is_rust("rust_catalog_bad_signature"), "{e}");
    }
}
