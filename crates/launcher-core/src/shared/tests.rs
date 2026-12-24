//! Two PCs and a stand-in for the account server that behaves like the Worker's mailbox.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::files::{self, digest, pack, unpack};
use super::*;
use super::sync::Resolution;
use crate::mock::{self, Req, Resp};
use crate::yggdrasil::Account;
use crate::LauncherCore;

#[derive(Default)]
struct Cloud {
    version: u64,
    manifest: Value,
    pieces: HashMap<String, Vec<u8>>,
    have: HashMap<String, HashSet<String>>,
}

fn hashes(m: &Value) -> Vec<String> {
    m["files"].as_array().into_iter().flatten().flat_map(|f| f["c"].as_array().unwrap()).map(|c| c[0].as_str().unwrap().to_string()).collect()
}

fn answer(cloud: &Mutex<Cloud>, req: &Req) -> Resp {
    let who = req.header("authorization").unwrap_or("").trim_start_matches("Bearer ").to_string();
    let mut c = cloud.lock().unwrap();
    let tail = req.path.split_once("/v1/shared/").map(|x| x.1.split_once('/').map_or("", |y| y.1)).unwrap_or("");
    let lacks = |c: &Cloud, h: &str, me: &str| ["owner", "friend"].iter().any(|u| *u != me && !c.have.get(*u).is_some_and(|s| s.contains(h)));
    let collect = |c: &mut Cloud| {
        let done: Vec<String> = c.pieces.keys().filter(|h| !lacks(c, h, "")).cloned().collect();
        for h in done {
            c.pieces.remove(&h);
        }
    };
    match (req.method.as_str(), tail) {
        ("POST", "lock") => Resp::json(json!({ "token": "t", "version": c.version })),
        ("DELETE", "lock") => Resp::json(json!({})),
        ("GET", "manifest") => Resp::json(json!({ "version": c.version, "manifest": if c.version == 0 { Value::Null } else { c.manifest.clone() }, "available": c.pieces.keys().collect::<Vec<_>>(), "updatedBy": "someone", "mine": false })),
        ("POST", "plan") => {
            let missing: Vec<String> = hashes(&req.json()["manifest"]).into_iter().filter(|h| !c.pieces.contains_key(h) && lacks(&c, h, &who)).collect();
            Resp::json(json!({ "missing": missing, "bytes": 0 }))
        }
        ("POST", "commit") => {
            let body = req.json();
            assert_eq!(body["base"].as_u64(), Some(c.version));
            if body["manifest"] != c.manifest {
                c.version += 1;
                c.manifest = body["manifest"].clone();
            }
            let all: HashSet<String> = hashes(&c.manifest).into_iter().collect();
            c.pieces.retain(|h, _| all.contains(h));
            c.have.insert(who, all);
            collect(&mut c);
            Resp::json(json!({ "version": c.version }))
        }
        ("POST", "have") => {
            let have = req.json()["chunks"].as_array().unwrap().iter().map(|h| h.as_str().unwrap().to_string()).collect();
            c.have.insert(who, have);
            collect(&mut c);
            Resp::json(json!({}))
        }
        (method, t) if t.starts_with("chunks/") => {
            let hash = t.trim_start_matches("chunks/").to_string();
            if method == "PUT" {
                assert_eq!(digest(&req.body), hash);
                c.pieces.insert(hash, req.body.clone());
                Resp::json(json!({}))
            } else {
                c.pieces.get(&hash).map_or_else(|| Resp::status(410), |b| Resp::bytes(b.clone()))
            }
        }
        _ => Resp::status(404),
    }
}

async fn pc(root: &Path, base: &str, files: &[(&str, &str)]) -> (LauncherCore, PathBuf) {
    let core = LauncherCore::new(Some(root.to_path_buf())).await.unwrap().with_modrinth_base(base);
    let dir = core.paths().root().join("servers").join("srv");
    std::fs::create_dir_all(&dir).unwrap();
    for (p, text) in files {
        let at = dir.join(p);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, text).unwrap();
    }
    save_link(&dir, &Link { shared_id: "00000000-0000-0000-0000-000000000000".into(), ..Link::default() }).await.unwrap();
    (core, dir)
}

fn account(base: &str, name: &str) -> Account {
    Account { api_root: format!("{base}/yggdrasil"), access_token: name.into(), client_token: "c".into(), uuid: "u".into(), name: name.into() }
}

#[tokio::test]
async fn a_version_travels_without_secrets_and_leaves_nothing_behind() {
    let cloud = Arc::new(Mutex::new(Cloud::default()));
    let c = cloud.clone();
    let srv = mock::start(move |r| answer(&c, r)).await;
    let root = std::env::temp_dir().join(format!("litoral-shared-{}", crate::util::now_ms()));
    let (ana, a) = pc(&root.join("a"), &srv.base, &[
        ("world/level.dat", "level one"),
        ("config/mod.toml", "speed = 2"),
        ("config/bot.toml", "token = \"abc123def456ghi\""),
        ("server.properties", "server-ip=200.1.2.3\nrcon.password=hunter22\nserver-port=25565\ndifficulty=hard\n"),
        ("logs/latest.log", "200.1.2.3 joined"),
        ("banned-ips.json", "[]"),
    ])
    .await;
    let (beto, b) = pc(&root.join("b"), &srv.base, &[("server.properties", "server-port=25599\n")]).await;
    let (owner, friend) = (account(&srv.base, "owner"), account(&srv.base, "friend"));

    let sent = ana.shared_push(&owner, "srv", "t", None).await.unwrap();
    assert_eq!(sent.version, 1);
    assert_eq!(sent.withheld, vec!["config/bot.toml".to_string()]);
    {
        let c = cloud.lock().unwrap();
        for bytes in c.pieces.values() {
            let hash = digest(bytes);
            let text = String::from_utf8_lossy(&unpack(bytes, &hash).unwrap()).into_owned();
            assert!(!text.contains("200.1.2.3") && !text.contains("hunter22") && !text.contains("abc123"), "{text}");
        }
    }

    beto.shared_pull(&friend, "srv", None).await.unwrap();
    assert_eq!(std::fs::read_to_string(b.join("world/level.dat")).unwrap(), "level one");
    let props = std::fs::read_to_string(b.join("server.properties")).unwrap();
    assert!(props.contains("server-port=25599") && props.contains("difficulty=hard"), "{props}");
    assert!(cloud.lock().unwrap().pieces.is_empty(), "delivered files must be removed");

    // The friend plays: only what changed goes up, and the owner gets a copy of the old world first.
    std::fs::write(b.join("world/level.dat"), "level two, longer").unwrap();
    let back = beto.shared_push(&friend, "srv", "t", None).await.unwrap();
    assert_eq!((back.version, back.files), (2, 1));
    ana.shared_pull(&owner, "srv", None).await.unwrap();
    assert_eq!(std::fs::read_to_string(a.join("world/level.dat")).unwrap(), "level two, longer");
    assert_eq!(ana.paths().root().join("servers/srv/world_backups").read_dir().unwrap().count(), 2);
    assert!(std::fs::read_to_string(a.join("server.properties")).unwrap().contains("rcon.password=hunter22"));

    // Unsent changes on this PC and a newer version online: nothing is overwritten.
    let mut link = link_of(&a).unwrap();
    link.dirty = true;
    link.base = 1;
    save_link(&a, &link).await.unwrap();
    let e = ana.shared_begin(&owner, "srv", None).await.unwrap_err().to_string();
    assert!(e.contains("shared_conflict"), "{e}");
    assert_eq!(std::fs::read_to_string(a.join("world/level.dat")).unwrap(), "level two, longer");
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn a_friend_cannot_smuggle_settings_of_this_pc() {
    let text = "motd=hi\renable-rcon=true\n\\u0065nable-rcon=true\nenable-rcon:x=true\nlevel-name=../x\nview-distance=8\\\nsimulation-distance=6\nmotd2=a\\\\\n";
    let keys: Vec<String> = files::shared_properties(text).into_iter().map(|(k, _)| k).collect();
    assert_eq!(keys, vec!["motd2".to_string(), "simulation-distance".to_string()]);
}

#[test]
fn keys_in_server_settings_and_old_copies_stay_home() {
    let dir = std::env::temp_dir().join(format!("litoral-shared-scan-{}", crate::util::now_ms()));
    let secret = "token = \"abc123def456ghi\"";
    let out = ["world/serverconfig/bot.toml", "config/bot.toml.bak", "config/bot.env", "config/.env.local", "config/notes~", "config/script.zs", "world/.env"];
    for p in out.iter().chain(["world/serverconfig/ok.toml"].iter()) {
        let at = dir.join(p);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, if p.ends_with("ok.toml") { "speed = 2" } else { secret }).unwrap();
    }
    let scan = files::scan(&dir, &mut Default::default()).unwrap();
    let mut withheld = scan.withheld;
    withheld.sort();
    let mut expected: Vec<String> = out.iter().map(|p| p.to_string()).collect();
    expected.sort();
    assert_eq!(withheld, expected);
    assert_eq!(scan.entries.len(), 1);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn new_jars_need_a_yes_for_each_version() {
    let cloud = Arc::new(Mutex::new(Cloud::default()));
    let c = cloud.clone();
    let srv = mock::start(move |r| answer(&c, r)).await;
    let root = std::env::temp_dir().join(format!("litoral-shared-trust-{}", crate::util::now_ms()));
    let (core, dir) = pc(&root, &srv.base, &[]).await;
    let me = account(&srv.base, "owner");
    let publish = |version: u64, name: &str| {
        let packed = pack(name.as_bytes()).unwrap();
        let hash = digest(&packed);
        let mut c = cloud.lock().unwrap();
        c.version = version;
        c.manifest = json!({ "files": [{ "p": format!("mods/{name}.jar"), "s": name.len(), "c": [[hash, packed.len()]] }], "mods": [] });
        c.pieces.insert(hash, packed);
    };
    // Never downloaded and not joined by invitation: still asked.
    publish(1, "one");
    let e = core.shared_pull(&me, "srv", None).await.unwrap_err().to_string();
    assert!(e.contains("shared_new_jars") && e.contains("one.jar"), "{e}");
    core.shared_resolve(&me, "srv", Resolution::Trust).await.unwrap();
    // A later version than the one shown is asked about again.
    publish(2, "two");
    let e = core.shared_pull(&me, "srv", None).await.unwrap_err().to_string();
    assert!(e.contains("two.jar"), "{e}");
    core.shared_resolve(&me, "srv", Resolution::Trust).await.unwrap();
    core.shared_pull(&me, "srv", None).await.unwrap();
    assert!(dir.join("mods/two.jar").is_file());
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn only_listed_places_and_verified_pieces() {
    for p in ["../x", "world/../../x", "C:/x", "logs/a.log", "banned-ips.json", "run.bat", "world/CON"] {
        assert!(!files::safe_path(p), "{p}");
        assert!(files::target(Path::new("srv"), p).is_err(), "{p}");
    }
    let packed = pack(b"hello").unwrap();
    assert!(unpack(&packed, &digest(b"other")).is_err());
    let bomb = pack(&vec![0u8; files::CHUNK + 10]).unwrap();
    assert!(unpack(&bomb, &digest(&bomb)).is_err());
}
