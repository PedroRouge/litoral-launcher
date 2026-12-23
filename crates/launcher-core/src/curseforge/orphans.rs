//! Dependencies that were installed for a mod that is no longer there.

use std::collections::HashSet;

use super::*;
use super::modrinth::{state_path, MrState};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Orphan {
    /// `curseforge` or `modrinth`.
    pub source: &'static str,
    /// Project id (digits for CurseForge).
    pub id: String,
    pub name: String,
}

/// Keeps what is needed: everything picked by the player and whatever that requires, transitively.
/// Returns the automatic ids nothing needs.
fn unneeded(mods: &[(String, bool, Vec<String>)]) -> Vec<String> {
    let mut needed: HashSet<&str> = mods.iter().filter(|m| !m.1).map(|m| m.0.as_str()).collect();
    loop {
        let more: Vec<&str> = mods
            .iter()
            .filter(|m| needed.contains(m.0.as_str()))
            .flat_map(|m| m.2.iter().map(String::as_str))
            .filter(|d| !needed.contains(d))
            .collect();
        if more.is_empty() {
            break;
        }
        needed.extend(more);
    }
    mods.iter().filter(|m| m.1 && !needed.contains(m.0.as_str())).map(|m| m.0.clone()).collect()
}

impl LauncherCore {
    pub async fn mod_orphans(&self, instance_id: &str) -> Result<Vec<Orphan>> {
        instance::get(&self.paths, instance_id).await?;
        let mut out = Vec::new();

        let cf: ModsFile = read_state(&mods_json(&self.paths, instance_id)?).await;
        if cf.mods.iter().any(|m| m.auto_dependency) {
            let ids: Vec<u32> = cf.mods.iter().map(|m| m.file_id).collect();
            let files = self.cf.get_files(&ids).await?;
            let graph: Vec<_> = cf
                .mods
                .iter()
                .map(|m| {
                    let deps = files
                        .iter()
                        .find(|f| f.id == m.file_id)
                        .map(|f| f.dependencies.iter().filter(|d| d.relation == Relation::Required).map(|d| d.project_id.to_string()).collect())
                        .unwrap_or_default();
                    (m.project_id.to_string(), m.auto_dependency, deps)
                })
                .collect();
            for id in unneeded(&graph) {
                if let Some(m) = cf.mods.iter().find(|m| m.project_id.to_string() == id) {
                    out.push(Orphan { source: "curseforge", id, name: m.project_name.clone() });
                }
            }
        }

        let mr: MrState = read_state(&state_path(&self.paths, instance_id)?).await;
        if mr.mods.iter().any(|m| m.auto_dependency) {
            let mut graph = Vec::new();
            for m in &mr.mods {
                let v = self.mr_get(&format!("/version/{}", m.version_id)).await?;
                let deps = v["dependencies"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|d| d["dependency_type"].as_str() == Some("required"))
                    .filter_map(|d| d["project_id"].as_str().map(str::to_string))
                    .collect();
                graph.push((m.project_id.clone(), m.auto_dependency, deps));
            }
            for id in unneeded(&graph) {
                if let Some(m) = mr.mods.iter().find(|m| m.project_id == id) {
                    out.push(Orphan { source: "modrinth", id, name: m.name.clone() });
                }
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::unneeded;

    fn m(id: &str, auto: bool, deps: &[&str]) -> (String, bool, Vec<String>) {
        (id.into(), auto, deps.iter().map(|d| d.to_string()).collect())
    }

    #[test]
    fn a_dependency_is_orphaned_only_when_nothing_chosen_needs_it() {
        let mods = [m("kept", false, &["lib"]), m("lib", true, &["core"]), m("core", true, &[]), m("old", true, &["older"]), m("older", true, &[])];
        assert_eq!(unneeded(&mods), vec!["old", "older"]);
    }
}
