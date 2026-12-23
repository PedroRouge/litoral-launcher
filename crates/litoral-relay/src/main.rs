//! `litoral-relay`: run it on a small public server. See docs/RELAY.md.
//!
//! The ticket secret is read from the environment (`LITORAL_RELAY_SECRET`) or from a file
//! (`--secret-file`), never from the command line, and is never printed.

use std::net::IpAddr;
use std::sync::Arc;

use litoral_relay::server::{serve, Config, TicketAuth};
use tokio::net::TcpListener;

fn usage() -> ! {
    eprintln!(
        "litoral-relay [--control 0.0.0.0:7835] [--ports 20000-20999] [--public-host relay.example.com]\n\
         \x20             [--max-tunnels 50] [--secret-file /etc/litoral-relay/secret]\n\
         The secret (same value as the Worker's RELAY_SECRET) comes from LITORAL_RELAY_SECRET or --secret-file."
    );
    std::process::exit(2)
}

#[tokio::main]
async fn main() {
    let _ = std::env::var("RUST_LOG");
    let mut control = "0.0.0.0:7835".to_string();
    let mut cfg = Config::default();
    let mut secret_file: Option<String> = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let mut val = || args.next().unwrap_or_else(|| usage());
        match a.as_str() {
            "--control" => control = val(),
            "--ports" => {
                let v = val();
                let (lo, hi) = v.split_once('-').unwrap_or_else(|| usage());
                cfg.port_range = (lo.parse().unwrap_or_else(|_| usage()), hi.parse().unwrap_or_else(|_| usage()));
                if cfg.port_range.0 > cfg.port_range.1 {
                    usage();
                }
            }
            "--public-host" => cfg.public_host = val(),
            "--bind-ip" => cfg.bind_ip = val().parse::<IpAddr>().unwrap_or_else(|_| usage()),
            "--max-tunnels" => cfg.max_tunnels = val().parse().unwrap_or_else(|_| usage()),
            "--secret-file" => secret_file = Some(val()),
            _ => usage(),
        }
    }
    let secret = match secret_file {
        Some(p) => std::fs::read_to_string(&p).unwrap_or_else(|e| {
            eprintln!("cannot read the secret file {p}: {e}");
            std::process::exit(1)
        }),
        None => std::env::var("LITORAL_RELAY_SECRET").unwrap_or_default(),
    };
    let secret = secret.trim();
    if secret.len() < 16 {
        eprintln!("A secret of at least 16 characters is required (LITORAL_RELAY_SECRET or --secret-file).");
        std::process::exit(1);
    }
    let listener = TcpListener::bind(&control).await.unwrap_or_else(|e| {
        eprintln!("cannot listen on {control}: {e}");
        std::process::exit(1)
    });
    eprintln!("litoral-relay listening on {control}, public ports {}-{}", cfg.port_range.0, cfg.port_range.1);
    if let Err(e) = serve(listener, cfg, Arc::new(TicketAuth::new(secret))).await {
        eprintln!("relay stopped: {e}");
        std::process::exit(1);
    }
}
