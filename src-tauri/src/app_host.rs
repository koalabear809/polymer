//! Sandboxed HTML app store served over the `polymer-app://` custom URI scheme.
//!
//! Why a custom scheme instead of `srcdoc` or `blob:` iframes?
//! Both `srcdoc` and `blob:` inherit the parent window's CSP, so inline `<script>` inside
//! an agent-sent HTML widget would be blocked unless we weakened the editor's own
//! `script-src`. Serving each app from `polymer-app://localhost/<id>` (or
//! `http://polymer-app.localhost/<id>` on Windows) lets us attach a dedicated, isolated CSP
//! header per app while keeping the editor window's CSP strict.

use std::collections::HashMap;
use std::sync::Mutex;
use tauri::http::{header, Response, StatusCode};
use tauri::State;

const MAX_HTML_BYTES: usize = 5 * 1024 * 1024;

/// Strict offline CSP: inline scripts/styles, canvas, SVG, and data/blob media work,
/// with zero access to the network, parent IPC, forms, or navigation base hijacking.
const CSP_OFFLINE: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";

/// Optional CSP when `agent-app-allow-network` is true: allows HTTPS resources while
/// still blocking plaintext loopback/local IPC (`http://127.0.0.1`, `ipc:`, `tauri:`).
const CSP_HTTPS: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; media-src data: blob: https:; connect-src https:; form-action 'none'; base-uri 'none'";

struct AppEntry {
    html: String,
    csp: &'static str,
}

#[derive(Default)]
pub struct AppHost {
    apps: Mutex<HashMap<String, AppEntry>>,
}

fn csp_for(allow_network: bool) -> &'static str {
    if allow_network { CSP_HTTPS } else { CSP_OFFLINE }
}

fn random_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("system random source");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

impl AppHost {
    fn insert(&self, html: String, allow_network: bool) -> Result<String, String> {
        if html.len() > MAX_HTML_BYTES {
            return Err(format!("App HTML exceeds {} bytes limit", MAX_HTML_BYTES));
        }
        let id = random_id();
        self.apps.lock().unwrap().insert(id.clone(), AppEntry { html, csp: csp_for(allow_network) });
        Ok(id)
    }

    fn update(&self, id: &str, html: String, allow_network: Option<bool>) -> Result<(), String> {
        if html.len() > MAX_HTML_BYTES {
            return Err(format!("App HTML exceeds {} bytes limit", MAX_HTML_BYTES));
        }
        let mut apps = self.apps.lock().unwrap();
        let entry = apps.get_mut(id).ok_or_else(|| format!("Unknown app id: {id}"))?;
        entry.html = html;
        if let Some(net) = allow_network {
            entry.csp = csp_for(net);
        }
        Ok(())
    }

    fn remove(&self, id: &str) {
        self.apps.lock().unwrap().remove(id);
    }

    fn serve(&self, path: &str) -> Response<Vec<u8>> {
        let id = path.trim_start_matches('/').split('/').next().unwrap_or("");
        if !is_valid_id(id) {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                .header("X-Content-Type-Options", "nosniff")
                .body(b"Not found".to_vec())
                .unwrap();
        }
        let apps = self.apps.lock().unwrap();
        match apps.get(id) {
            Some(entry) => Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-store")
                .header("Content-Security-Policy", entry.csp)
                .header("X-Content-Type-Options", "nosniff")
                .header("Referrer-Policy", "no-referrer")
                .body(entry.html.as_bytes().to_vec())
                .unwrap(),
            None => Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                .header("X-Content-Type-Options", "nosniff")
                .body(b"App not found".to_vec())
                .unwrap(),
        }
    }
}

/// Serve a request to `polymer-app://localhost/<id>` (or `http://polymer-app.localhost/<id>`).
pub fn handle_protocol_request(host: &AppHost, path: &str) -> Response<Vec<u8>> {
    host.serve(path)
}

#[tauri::command]
pub fn app_register(state: State<'_, AppHost>, html: String, allow_network: Option<bool>) -> Result<String, String> {
    state.insert(html, allow_network.unwrap_or(false))
}

#[tauri::command]
pub fn app_update(state: State<'_, AppHost>, id: String, html: String, allow_network: Option<bool>) -> Result<(), String> {
    state.update(&id, html, allow_network)
}

#[tauri::command]
pub fn app_remove(state: State<'_, AppHost>, id: String) {
    state.remove(&id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn register_serve_update_remove_roundtrip() {
        let host = AppHost::default();
        let id = host.insert("<h1>Hello</h1>".into(), false).unwrap();
        let resp = host.serve(&format!("/{id}"));
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(String::from_utf8(resp.body().clone()).unwrap(), "<h1>Hello</h1>");
        let csp = resp.headers().get("Content-Security-Policy").unwrap().to_str().unwrap();
        assert!(csp.contains("connect-src 'none'"));
        assert!(csp.contains("script-src 'unsafe-inline' 'unsafe-eval'"));
        assert_eq!(resp.headers().get("X-Content-Type-Options").unwrap(), "nosniff");

        host.update(&id, "<h1>Updated</h1>".into(), Some(true)).unwrap();
        let resp2 = host.serve(&format!("/{id}"));
        assert_eq!(String::from_utf8(resp2.body().clone()).unwrap(), "<h1>Updated</h1>");
        let csp2 = resp2.headers().get("Content-Security-Policy").unwrap().to_str().unwrap();
        assert!(csp2.contains("connect-src https:"));
        assert!(!csp2.contains("ipc:"));

        host.remove(&id);
        assert_eq!(host.serve(&format!("/{id}")).status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn rejects_invalid_ids_and_oversized_html() {
        let host = AppHost::default();
        assert_eq!(host.serve("/../etc/passwd").status(), StatusCode::NOT_FOUND);
        assert_eq!(host.serve("/").status(), StatusCode::NOT_FOUND);
        assert!(host.insert("x".repeat(MAX_HTML_BYTES + 1), false).is_err());
        assert!(host.update("missing", "<p>hi</p>".into(), None).is_err());
    }
}
