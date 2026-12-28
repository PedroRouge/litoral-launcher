//! Checks a catalog against its signature with the very code the launcher uses (CI gate before publishing).
//!
//!   cargo run -p launcher-core --example verify_catalog_sig -- catalog.json catalog.json.minisig
//!
//! Exit code 0 = the embedded key signed it, 1 = refused, 2 = bad usage.

use launcher_core::rust_client::catalog_sig::verify_catalog;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [catalog, sig] = args.as_slice() else {
        eprintln!("usage: verify_catalog_sig <catalog.json> <catalog.json.minisig>");
        std::process::exit(2);
    };
    let read = |p: &str| std::fs::read(p).unwrap_or_else(|e| {
        eprintln!("cannot read {p}: {e}");
        std::process::exit(2);
    });
    let (bytes, sig) = (read(catalog), read(sig));
    match verify_catalog(&bytes, &String::from_utf8_lossy(&sig)) {
        Ok(()) => println!("catalog signature OK ({} bytes)", bytes.len()),
        Err(e) => {
            eprintln!("catalog signature REFUSED: {e}");
            std::process::exit(1);
        }
    }
}
