use tauri::{WebviewUrl, WebviewWindowBuilder};

fn main() {
    if let Some(path) = std::env::var_os("KLIDE_BENCH_PIDFILE") {
        std::fs::write(path, std::process::id().to_string()).expect("write benchmark PID");
    }
    let url = std::env::args().nth(1).expect("benchmark URL");
    let url = tauri::Url::parse(&url).expect("valid URL");
    assert_eq!(url.scheme(), "http");
    assert_eq!(url.host_str(), Some("127.0.0.1"));
    assert_eq!(url.path(), "/preview/renderer-bench/index.html");
    let data = std::env::var_os("KLIDE_BENCH_PROFILE").expect("isolated profile");
    tauri::Builder::default()
        .setup(move |app| {
            eprintln!("Creating benchmark webview: {}", url);
            let window = WebviewWindowBuilder::new(app, "benchmark", WebviewUrl::External(url))
                .title("Klide renderer benchmark — Tauri")
                .inner_size(1440.0, 900.0)
                .decorations(false)
                .visible(false)
                .resizable(false)
                .data_directory(data.into())
                .on_page_load(|window, payload| {
                    if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                })
                .build()?;
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Regular);
                app.show()?;
            }
            window.set_focus()?;
            eprintln!("Benchmark webview created");
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("benchmark host failed");
}
