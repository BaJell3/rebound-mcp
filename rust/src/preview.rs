use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use tokio::net::TcpListener;

use crate::config::current_rules_for_project;
use crate::security::{is_path_blocked_by_rules, is_secret_rel_path, jail_in, realpath_or_ancestor, rel_of};

#[derive(Clone)]
struct PreviewState {
    project_root: Arc<RwLock<PathBuf>>,
    secret: String,
    port: u16,
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        _ => "application/octet-stream",
    }
}

async fn handle_preview(
    State(state): State<PreviewState>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let expected_host = format!("127.0.0.1:{}", state.port);
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if host != expected_host {
        return StatusCode::NOT_FOUND.into_response();
    }

    let prefix = format!("/{}/", state.secret);
    let path = uri.path();
    let Some(rest) = path.strip_prefix(&prefix) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let decoded = percent_encoding::percent_decode_str(rest).decode_utf8_lossy();
    let root = state.project_root.read().unwrap().clone();
    let rel = if decoded.is_empty() { "." } else { decoded.as_ref() };

    let Ok(mut abs) = jail_in(&root, &root, rel, rel) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let empty_map = std::collections::HashMap::new();
    let rules = current_rules_for_project(&root);
    let rel_str = rel_of(&root, &empty_map, &abs);
    if (!rules.allow_secret_files && is_secret_rel_path(&rel_str))
        || is_path_blocked_by_rules(&rules, &rel_str, &abs)
        || rel_str
            .split('/')
            .any(|seg| seg.eq_ignore_ascii_case(".git"))
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    if abs.is_dir() {
        abs = abs.join("index.html");
        if !realpath_or_ancestor(&abs).starts_with(realpath_or_ancestor(&root)) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let idx_rel = rel_of(&root, &empty_map, &abs);
        if (!rules.allow_secret_files && is_secret_rel_path(&idx_rel))
            || is_path_blocked_by_rules(&rules, &idx_rel, &abs)
        {
            return StatusCode::NOT_FOUND.into_response();
        }
    }
    match tokio::fs::read(&abs).await {
        Ok(bytes) => {
            let ext = abs
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, mime_for_ext(&ext)),
                    (header::CACHE_CONTROL, "no-store"),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                ],
                bytes,
            )
                .into_response()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Starts the local-only preview HTTP server on an ephemeral loopback port.
pub async fn start_preview_server(
    project_root: Arc<RwLock<PathBuf>>,
    secret: String,
) -> std::io::Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let state = PreviewState {
        project_root,
        secret,
        port,
    };
    let app = Router::new()
        .fallback(get(handle_preview))
        .with_state(state);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Ok(port)
}
