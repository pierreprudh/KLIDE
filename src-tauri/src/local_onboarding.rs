// First-run discovery is read-only. Only a user-initiated test can load a model.
use crate::providers::{lookup, ProviderGroup, WireFormat, OLLAMA_URL};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(serde::Serialize)]
pub(crate) struct LocalOptions {
    running: bool,
    models: Vec<String>,
}

fn endpoints(provider: &str) -> Result<(String, String), String> {
    let entry = lookup(provider)
        .filter(|p| matches!(p.group, ProviderGroup::Local))
        .ok_or("Choose a local provider.")?;
    match entry.wire {
        WireFormat::Ollama => Ok((
            format!("{OLLAMA_URL}/api/tags"),
            format!("{OLLAMA_URL}/api/chat"),
        )),
        WireFormat::OpenAi(cfg) => Ok((cfg.models_url.into(), cfg.chat_url.into())),
        _ => Err("Unsupported local provider.".into()),
    }
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())
}

fn names(value: &Value, ollama: bool) -> Vec<String> {
    let (rows, key) = if ollama {
        ("models", "name")
    } else {
        ("data", "id")
    };
    value[rows]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let name = row[key].as_str()?.trim();
            if name.is_empty()
                || (ollama
                    && (row["remote_host"].is_string()
                        || row["remote_model"].is_string()
                        || name.ends_with(":cloud")
                        || name.ends_with("-cloud")))
            {
                return None;
            }
            Some(name.to_string())
        })
        .collect()
}

#[tauri::command]
pub(crate) async fn ai_local_model_options(provider: String) -> Result<LocalOptions, String> {
    let (url, _) = endpoints(&provider)?;
    let response = client()?
        .get(url)
        .timeout(Duration::from_secs(3))
        .send()
        .await;
    let running = response.is_ok();
    let mut models = match response {
        Ok(res) => {
            let value = res
                .error_for_status()
                .map_err(|_| {
                    "The local server could not list its models. Check the server and refresh."
                })?
                .json::<Value>()
                .await
                .map_err(|_| "Could not read the local model list.")?;
            names(&value, provider == "ollama")
        }
        Err(e) if e.is_connect() => vec![],
        Err(_) => return Err("The local server did not respond. Refresh to try again.".into()),
    };
    if provider == "llamacpp" {
        // launch_model only resolves the configured or recommended alias. It never starts a server.
        let selected = crate::blocking::run(|| Ok(crate::llamacpp_models::launch_model())).await?;
        if running && !models.contains(&selected) {
            return Err(format!(
                "A different model is running on port 8081. Stop it and refresh to use {selected}."
            ));
        }
        models = vec![selected];
    } else if provider == "mlx" && !running {
        models = crate::blocking::run(|| Ok(crate::models::mlx_installed_models())).await?;
    }
    Ok(LocalOptions { running, models })
}

fn answered(value: &Value, ollama: bool) -> bool {
    let message = if ollama {
        &value["message"]
    } else {
        &value["choices"][0]["message"]
    };
    message["content"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
}

#[tauri::command]
pub(crate) async fn ai_test_local_model(provider: String, model: String) -> Result<(), String> {
    let options = ai_local_model_options(provider.clone()).await?;
    if !options.running || !options.models.contains(&model) {
        return Err("This model is no longer available. Refresh and choose a model.".into());
    }
    let (_, url) = endpoints(&provider)?;
    let ollama = provider == "ollama";
    let mut body = json!({
        "model": model, "stream": false,
        "messages": [{"role":"user","content":"Reply with just the word OK."}]
    });
    if ollama {
        body["options"] = json!({"num_predict": 128});
    } else {
        body["max_tokens"] = json!(128);
    }
    let response = client()?
        .post(url)
        .json(&body)
        .timeout(Duration::from_secs(90))
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                "The model may still be loading. Wait a moment and try again."
            } else {
                "No reply. Check the server and try again."
            }
        })?;
    if !response.status().is_success() {
        return Err(format!(
            "The server couldn't run this model ({}). Check compatibility or choose another model.",
            response.status()
        ));
    }
    let value = response
        .json::<Value>()
        .await
        .map_err(|_| "Could not read the model reply.")?;
    if !answered(&value, ollama) {
        return Err("The model returned no text. Retry or choose another model.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_local_endpoints_and_non_cloud_models() {
        assert!(endpoints("openai").is_err());
        assert!(endpoints("custom:remote").is_err());
        for id in ["mlx", "llamacpp", "lmstudio", "llamaapp", "ollama"] {
            let (list, chat) = endpoints(id).unwrap();
            for url in [list, chat] {
                assert!(
                    url.starts_with("http://127.0.0.1:") || url.starts_with("http://localhost:")
                );
            }
        }
        assert_eq!(
            names(
                &json!({"models":[{"name":"a:cloud"},{"name":"b","remote_host":"example.org"},{"name":"c"}]}),
                true
            ),
            ["c"]
        );
        assert_eq!(names(&json!({"data":[{"id":"d"}]}), false), ["d"]);
    }

    #[test]
    fn success_requires_reply_text() {
        assert!(!answered(&json!({"error":"generation thread died"}), false));
        assert!(!answered(&json!({"message":{"content":" "}}), true));
        assert!(answered(&json!({"message":{"content":"OK"}}), true));
        assert!(answered(
            &json!({"choices":[{"message":{"content":"OK"}}]}),
            false
        ));
    }
}

#[cfg(test)]
#[tokio::test]
#[ignore = "requires an explicitly chosen model served on a local endpoint"]
async fn live_local_reply() {
    let provider = std::env::var("KLIDE_TEST_LOCAL_PROVIDER").unwrap();
    let model = std::env::var("KLIDE_TEST_LOCAL_MODEL").unwrap();
    ai_test_local_model(provider, model).await.unwrap();
}
