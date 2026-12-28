// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(
    all(not(debug_assertions), not(feature = "remote-host")),
    windows_subsystem = "windows"
)]

fn main() {
    #[cfg(unix)]
    if std::env::args().nth(1).as_deref() == Some("companion") {
        std::process::exit(klide_lib::companion::cli_main(
            &std::env::args().skip(2).collect::<Vec<_>>(),
        ));
    }
    #[cfg(debug_assertions)]
    if std::env::args().nth(1).as_deref() == Some("design-pilot-run") {
        klide_lib::design_pilot_main();
        return;
    }
    // Bare `klide` at a terminal: Kit (agent/kit_tui). Finder, the Dock and
    // `tauri dev` still get the window; `klide app` asks for it.
    if klide_lib::kit_wanted() {
        klide_lib::kit_main();
    }
    #[cfg(unix)]
    if std::env::args().nth(1).as_deref() == Some("install-cli") {
        std::process::exit(klide_lib::install_cli_main());
    }
    // `klide run "<task>"` — Klide's own agent from a terminal or CI, no
    // window (agent/cli_run.rs, docs/KLIDE_RUN.md).
    if std::env::args().nth(1).as_deref() == Some("run") {
        klide_lib::cli_run_main();
    }
    // `klide github-token [get]` — a klide-bot installation token for this
    // checkout's repository, or git's credential helper on a Remote machine
    // with GitHub access on (machine_github.rs). No window, no runtime.
    {
        let args: Vec<String> = std::env::args().skip(1).collect();
        if args.first().map(String::as_str) == Some("github-token") {
            std::process::exit(klide_lib::machine_github::cli_main(&args[1..]));
        }
    }
    // `klide mcp coordination` serves the embedded MCP server over stdio for a
    // Delegate CLI Klide launched (mcp_server.rs). Same binary as the GUI and
    // the ptyd daemon below. Every platform: an MCP child has no PTY.
    {
        let args: Vec<String> = std::env::args().skip(1).collect();
        if args.first().map(String::as_str) == Some("mobility") {
            let enabled = match args.get(1).map(String::as_str) {
                Some("status") => None,
                Some("enable") => Some(true),
                Some("disable") => Some(false),
                _ => {
                    eprintln!("usage: klide mobility status | enable | disable");
                    std::process::exit(2);
                }
            };
            match klide_lib::mobility_clients::clients(enabled) {
                Ok(clients) => println!("{}", serde_json::json!(clients)),
                Err(error) => { eprintln!("{error}"); std::process::exit(1); }
            }
            return;
        }
        if args.first().map(String::as_str) == Some("mobility-antigravity-hook") {
            if let Err(e) = klide_lib::mcp_server::antigravity_hook() {
                eprintln!("{e}");
                std::process::exit(1);
            }
            return;
        }
        if matches!(
            args.first().map(String::as_str),
            Some("request-move" | "request-opencode-move" | "request-omp-move")
        ) {
            if args.len() != 2 {
                eprintln!("usage: klide request-move <saved-machine-name>");
                std::process::exit(2);
            }
            let request = match args[0].as_str() {
                "request-opencode-move" => {
                    klide_lib::mcp_server::request_plugin_move("opencode", &args[1])
                }
                "request-omp-move" => klide_lib::mcp_server::request_plugin_move("omp", &args[1]),
                _ => klide_lib::mcp_server::request_native_move(&args[1]),
            };
            match request {
                Ok(receipt) => println!("{receipt}"),
                Err(error) => {
                    eprintln!("{error}");
                    std::process::exit(1);
                }
            }
            return;
        }
        if args.first().map(String::as_str) == Some("mcp") {
            match args.get(1).map(String::as_str) {
                Some("mobility") => klide_lib::mcp_server::serve_mobility_main(args.get(2).map(String::as_str)),
                Some("coordination") => klide_lib::mcp_server::serve_main(),
                Some(klide_lib::connector_relay::SUBCOMMAND) => klide_lib::mcp_server::serve_connectors_main(),
                _ => {
                    eprintln!("usage: klide mcp coordination | klide mcp connectors | klide mcp mobility");
                    std::process::exit(2);
                }
            }
        }
    }
    // From here on this process is a host (the app, ptyd, the scheduled
    // service), not a tool some agent called: the session it was opened from
    // is not its own. `request-move` and `mcp` above do need it.
    klide_lib::forget_launching_session();
    // `klide ptyd --data-dir <dir>` runs the headless delegate session host
    // instead of the GUI (docs/delegate-session-replay.md, Slice 3). Same
    // binary, so there is nothing extra to bundle, sign, or version-skew.
    {
        let args: Vec<String> = std::env::args().skip(1).collect();
        if matches!(args.first().map(String::as_str), Some("ptyd" | "scheduled")) {
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("wall-check") {
                // Linux walls a key folder; macOS keeps keys in the Run host's
                // memory (`check` is always Ok there); Windows has neither.
                if !cfg!(any(target_os = "linux", target_os = "macos")) { println!("unsupported"); return; }
                match klide_lib::secret_wall::check() {
                    Ok(()) => println!("ready"),
                    Err(reason) => { println!("blocked"); eprintln!("{reason}"); std::process::exit(1); }
                }
                return;
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("schedules") {
                // A Mac editing the schedules this machine's clock owns.
                let dir = args.iter().position(|a| a == "--data-dir").and_then(|i| args.get(i + 1));
                let Some(dir) = dir else { eprintln!("usage: klide ptyd schedules --data-dir <dir>"); std::process::exit(2) };
                std::process::exit(klide_lib::machine_clock::schedules_main(std::path::Path::new(dir)));
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("clock-status") {
                println!("{}", klide_lib::machine_clock::status());
                return;
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("api-manifest") {
                println!("{}", serde_json::to_string(&klide_lib::machine_inference::reported_manifest()).unwrap_or_default());
                return;
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("github-app") {
                std::process::exit(klide_lib::machine_github::sync_main());
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("github-status") {
                std::process::exit(klide_lib::machine_github::status_main(&args[2..]));
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("sync-keys") {
                std::process::exit(klide_lib::machine_inference::sync_main());
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("openrouter-status") {
                // A macOS key lives in the Run host's memory, not this process.
                if cfg!(target_os = "macos") && klide_lib::machine_inference::reported_manifest().contains_key("openrouter") { println!("ready"); return; }
                match klide_lib::machine_inference::configured_key() {
                    Ok(Some(_)) => println!("ready"),
                    Ok(None) => println!("missing"),
                    Err(error) => { eprintln!("{error}"); std::process::exit(1); }
                }
                return;
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("api-status") {
                // The same set the manifest reports: files behind the wall, or
                // (macOS) the Run host's memory.
                let held: Vec<String> = klide_lib::machine_inference::reported_manifest().into_keys().collect();
                println!("{}", held.join(" "));
                return;
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("agent-status") {
                println!("{}", serde_json::to_string(&klide_lib::machine_credentials::inventory()).unwrap_or_default());
                return;
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("capabilities") {
                let mut capabilities = vec![klide_lib::machine_inference::CAPABILITY, klide_lib::machine_inference::API_CAPABILITY, klide_lib::machine_inference::SYNC_CAPABILITY, klide_lib::machine_endpoints::CAPABILITY, klide_lib::machine_inference::VIBE_CAPABILITY, klide_lib::machine_credentials::CAPABILITY, klide_lib::machine_github::CAPABILITY];
                // A macOS helper holds synced keys in its Run host's memory.
                if cfg!(target_os = "macos") { capabilities.push(klide_lib::machine_inference::MEMORY_CAPABILITY); }
                if cfg!(target_os = "linux") {
                    capabilities.extend([klide_lib::machine_clock::CAPABILITY, klide_lib::machine_clock::REPORT_CAPABILITY]);
                }
                println!("{}", capabilities.join(" "));
                return;
            }
            if args[0] == "ptyd" && args.get(1).map(String::as_str) == Some("version") {
                println!(
                    "{} {} {}",
                    env!("CARGO_PKG_VERSION"),
                    klide_lib::pty_daemon::protocol_version(),
                    env!("KLIDE_HOST_SOURCE")
                );
                return;
            }
            if args[0] == "ptyd"
                && matches!(
                    args.get(1).map(String::as_str),
                    Some("connect" | "ping" | "ensure" | "prepare-upgrade" | "install")
                )
            {
                let option = |name: &str| {
                    args.iter()
                        .position(|a| a == name)
                        .and_then(|i| args.get(i + 1))
                        .map(String::as_str)
                };
                let code = match (args[1].as_str(), option("--data-dir")) {
                    ("install", Some(dir))
                        if option("--expected").is_some() && option("--destination").is_some() =>
                    {
                        klide_lib::machine_install::install_main(
                            std::path::Path::new(option("--destination").unwrap()),
                            std::path::Path::new(dir),
                            option("--expected").unwrap(),
                        )
                    }
                    ("ensure", Some(dir)) => {
                        klide_lib::pty_daemon::ensure_main(std::path::Path::new(dir))
                    }
                    ("prepare-upgrade", Some(dir)) => {
                        klide_lib::pty_daemon::prepare_upgrade_main(std::path::Path::new(dir))
                    }
                    ("connect", Some(dir)) => klide_lib::pty_daemon::connect_main(
                        std::path::Path::new(dir),
                        args.iter().any(|a| a == "--ensure"),
                    ),
                    ("ping", Some(dir))
                        if option("--ssh").is_some() && option("--binary").is_some() =>
                    {
                        klide_lib::pty_daemon::ping_remote_main(
                            option("--ssh").unwrap(),
                            option("--binary").unwrap(),
                            dir,
                        )
                    }
                    _ => {
                        eprintln!("usage: klide ptyd connect --data-dir <dir>\n       klide ptyd ping --ssh <host> --binary <remote-path> --data-dir <remote-dir>");
                        2
                    }
                };
                std::process::exit(code);
            }
            let data_dir = args
                .iter()
                .position(|a| a == "--data-dir")
                .and_then(|i| args.get(i + 1))
                .map(std::path::PathBuf::from);
            // The host walls itself before it starts a thread or a program:
            // everything it runs inherits a view without the API keys
            // (secret_wall.rs). Exits if keys are present and it can't.
            if let Some(dir) = &data_dir { klide_lib::secret_wall::host_start(dir); }
            match data_dir {
                Some(dir) if args[0] == "scheduled" => klide_lib::pty_daemon::scheduled_main(dir),
                Some(dir) => klide_lib::pty_daemon::daemon_main(dir),
                None => {
                    eprintln!("usage: klide {} --data-dir <dir>", args[0]);
                    std::process::exit(2);
                }
            }
        }
    }
    klide_lib::run()
}
