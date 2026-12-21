//! One registry shared by the client, the picker and the Run host.
//! A Delegate is never movable just because its CLI has a --resume flag.
use super::{Delegate, Env};
use serde::Deserialize;
use std::{collections::BTreeMap, path::PathBuf, sync::LazyLock};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Store {
    Claude,
    Codex,
    Opencode,
    Folder,
    Omp,
    Copilot,
    Hermes,
    Antigravity,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Identity {
    Environment,
    Thread,
    Plugin,
    Journal,
    Events,
    Messages,
    Hook,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Client {
    Claude,
    Codex,
    Vibe,
    Opencode,
    Omp,
    Copilot,
    Antigravity,
    Hermes,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Capability {
    pub client: Client,
    pub store: Store,
    pub identity: Identity,
}

static CATALOG: LazyLock<BTreeMap<String, Capability>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("mobility.json")).expect("invalid CLI mobility registry")
});

pub fn capability(id: &str) -> Option<&'static Capability> {
    CATALOG.get(id)
}
pub fn store(id: &str) -> Option<Store> {
    capability(id).map(|c| c.store)
}
pub fn agents() -> impl Iterator<Item = &'static str> {
    super::ALL
        .iter()
        .filter(|d| d.mobility().is_some())
        .map(|d| d.id())
}

pub fn settings(cli: &dyn Delegate, env: &dyn Env) -> Option<PathBuf> {
    let home = cli.config_home(env)?;
    Some(match cli.mobility()?.client {
        Client::Claude => super::ClaudeCode.user_state_file(env)?,
        Client::Opencode => home.join("plugin/klide-mobility.js"),
        Client::Omp => home.join("agent/extensions/klide-mobility.ts"),
        Client::Copilot => home.join("mcp-config.json"),
        Client::Antigravity => home.parent()?.join("config/mcp_config.json"),
        Client::Hermes => home.join("config.yaml"),
        Client::Codex | Client::Vibe => cli.config_file(env)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_registered_resumable_delegates_can_move() {
        assert_eq!(agents().count(), CATALOG.len());
        for id in agents() {
            let d = super::super::lookup(id).unwrap();
            assert!(d.resumes_sessions(), "{id} must support native resume");
            assert!(settings(d, &super::super::ProcessEnv).is_some());
        }
        assert!(store("unknown").is_none());
    }
}
