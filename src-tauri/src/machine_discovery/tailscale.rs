//! Read-only hints after an unsuccessful SSH connection. Never select a
//! replacement host or send the local peer list to the webview.
use serde::Serialize;
use serde_json::Value;
use std::net::IpAddr;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Issue {
    Disconnected,
    NotVisible,
    PeerOffline,
    Unverified,
}

fn address(host: &str) -> &str {
    host.rsplit('@')
        .next()
        .unwrap_or(host)
        .trim_matches(['[', ']'])
        .trim_end_matches('.')
}

pub(crate) fn is_tailnet_ip(host: &str) -> bool {
    match host.trim_matches(['[', ']']).parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]),
        Ok(IpAddr::V6(ip)) => ip.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
        Err(_) => false,
    }
}

fn tailnet_host(host: &str) -> bool {
    is_tailnet_ip(host) || host.to_ascii_lowercase().ends_with(".ts.net")
}

// For aliases prefer the address reported by ssh. When ssh only reports a
// timeout, use a literal Host stanza, without running Match or ProxyCommand.
fn configured_host(config: &str, alias: &str) -> Option<String> {
    let mut matched = false;
    for line in config.lines() {
        let line = line.split('#').next()?.trim();
        let Some((key, rest)) = line.split_once(|c: char| c.is_whitespace() || c == '=') else {
            continue;
        };
        let rest = rest.trim_start_matches([' ', '\t', '=']);
        if key.eq_ignore_ascii_case("Host") {
            matched = shell_words::split(rest).is_ok_and(|hosts| {
                hosts.iter().all(|h| super::valid_host(h))
                    && hosts.iter().any(|h| h.eq_ignore_ascii_case(alias))
            });
        } else if key.eq_ignore_ascii_case("Match") {
            matched = false;
        } else if matched && key.eq_ignore_ascii_case("HostName") {
            let values = shell_words::split(rest).ok()?;
            let [value] = values.as_slice() else {
                return None;
            };
            return Some(address(value).to_owned());
        }
    }
    None
}

fn issue(host: &str, status: &Value) -> Option<Issue> {
    match status["BackendState"].as_str() {
        Some("Running") => {}
        Some("Stopped" | "NeedsLogin" | "NeedsMachineAuth") => return Some(Issue::Disconnected),
        _ => return Some(Issue::Unverified),
    }
    let Some(peers) = status["Peer"].as_object() else {
        return Some(Issue::Unverified);
    };
    let ip = host.parse::<IpAddr>().ok();
    for peer in peers.values() {
        let matches = match ip {
            Some(ip) => peer["TailscaleIPs"].as_array().is_some_and(|ips| {
                ips.iter()
                    .any(|v| v.as_str().and_then(|s| s.parse().ok()) == Some(ip))
            }),
            None => peer["DNSName"]
                .as_str()
                .is_some_and(|dns| dns.trim_end_matches('.').eq_ignore_ascii_case(host)),
        };
        if matches {
            // A visible, online peer may simply have SSH turned off.
            return (peer["Online"] == false).then_some(Issue::PeerOffline);
        }
    }
    Some(Issue::NotVisible)
}

pub(crate) fn diagnose(ssh_host: &str, error: &str) -> Option<Issue> {
    let host = address(ssh_host);
    let resolved = error.lines().find_map(|line| {
        let rest = line.trim().strip_prefix("ssh: connect to host ")?;
        Some(address(rest.split_once(" port ")?.0))
    });
    let target = match resolved {
        Some(destination) if destination != host => destination.to_owned(),
        _ if tailnet_host(host) => host.to_owned(),
        _ => configured_host(&super::ssh_config(), host)?,
    };
    if !tailnet_host(&target) {
        return None;
    }
    // SSH already timed out. Don't make the user wait through another full
    // discovery timeout if the local Tailscale service isn't responding.
    let status = super::tailscale_binary()
        .and_then(|bin| super::read_status(&bin, std::time::Duration::from_millis(1500)).ok());
    match status {
        Some(status) => issue(&target, &status),
        None => Some(Issue::Unverified),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resolves_only_the_selected_alias_and_recognizes_tailnet_addresses() {
        let config =
            "Host other\n HostName public.example\nHost build vps\n HostName = 100.64.0.2\n";
        assert_eq!(
            configured_host(config, address("me@vps")).as_deref(),
            Some("100.64.0.2")
        );
        assert_eq!(configured_host(config, "missing"), None);
        assert!(tailnet_host("100.127.255.255"));
        assert!(tailnet_host("fd7a:115c:a1e0::2"));
        assert!(tailnet_host(address("me@vps.example.ts.net.")));
        assert!(!tailnet_host("100.128.0.1"));
        assert!(!tailnet_host("example.ts.net.invalid"));
        assert!(!tailnet_host("192.168.1.1"));
    }

    #[test]
    fn missing_peer_is_distinct_from_an_offline_peer_or_unknown_status() {
        let mut status = json!({"BackendState":"Running","Peer":{"a":{
            "TailscaleIPs":["100.64.0.2","fd7a:115c:a1e0::2"],
            "DNSName":"vps.example.ts.net.","Online":true
        }}});
        assert_eq!(issue("100.64.0.2", &status), None);
        assert_eq!(issue("100.64.0.3", &status), Some(Issue::NotVisible));
        status["Peer"]["a"]["Online"] = false.into();
        assert_eq!(
            issue("VPS.example.ts.net", &status),
            Some(Issue::PeerOffline)
        );
        assert_eq!(
            issue("fd7a:115c:a1e0::2", &status),
            Some(Issue::PeerOffline)
        );
        status["BackendState"] = "Stopped".into();
        assert_eq!(issue("100.64.0.2", &status), Some(Issue::Disconnected));
        assert_eq!(
            issue("100.64.0.2", &json!({"BackendState":"Running"})),
            Some(Issue::Unverified)
        );
    }
}
