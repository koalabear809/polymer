//! The built-in web browser: each browser buffer is a native child webview laid over its
//! editor window. (An iframe would be refused by most sites through X-Frame-Options or
//! frame-ancestors.) The frontend owns the layout and tells us where each one goes.
//!
//! Pages are untrusted. They never reach Polymer's commands (see `invoke_handler` in
//! lib.rs and the capability file, which names only the "main" webview), and they can't
//! navigate to the app's own pages.
//!
//! macOS and Windows only: on Linux, Tauri packs child webviews into the window's box and
//! ignores their bounds, so `browser_supported` is false there.

use serde::{Deserialize, Serialize};
use tauri::Url;

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
pub enum BrowserEvent {
    /// A page started or finished loading.
    Load { url: String, loading: bool },
    Title { title: String },
    /// The page asked for a new window (a target="_blank" link, window.open).
    NewWindow { url: String },
    /// A navigation we refused.
    Blocked { url: String },
    /// Downloads aren't handled here; the frontend offers the system browser.
    Download { url: String },
    /// The page was clicked.
    Pointer,
    /// The keyboard is back in the editor.
    Returned,
}

#[derive(Deserialize, Clone, Copy)]
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
pub struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// The scheme the page script navigates to when ESC hands the keyboard back.
const KEY_SCHEME: &str = "polymer-key";

#[derive(Debug, PartialEq)]
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
enum Verdict {
    Allow,
    Escape,
    Block,
    /// Blocked without telling anyone (a forged key URL).
    Ignore,
}

/// What to do with a navigation. `nonce` is this webview's secret for the key scheme;
/// `app_url` is the dev server the app itself is served from, when there is one.
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn judge(url: &Url, nonce: &str, app_url: Option<&Url>) -> Verdict {
    match url.scheme() {
        KEY_SCHEME => {
            if url.host_str() == Some(nonce) {
                Verdict::Escape
            } else {
                Verdict::Ignore
            }
        }
        "http" | "https" => {
            let host = url.host_str().unwrap_or_default();
            // Where Tauri serves the app and its IPC on Windows.
            let internal = matches!(host, "tauri.localhost" | "ipc.localhost" | "asset.localhost");
            let own = app_url.is_some_and(|app| app.origin() == url.origin());
            if internal || own {
                Verdict::Block
            } else {
                Verdict::Allow
            }
        }
        "about" | "data" | "blob" => Verdict::Allow,
        _ => Verdict::Block,
    }
}

/// Windows (macOS has browser_keys.rs). Runs in every page before its own scripts. ESC that the page doesn't use, or ESC twice
/// quickly if it does, returns the keyboard to the editor.
#[cfg_attr(not(windows), allow(dead_code))]
fn page_script(nonce: &str) -> String {
    format!(
        r#"(() => {{
  const location = window.location;
  const leave = () => {{ location.href = '{KEY_SCHEME}://{nonce}/escape'; }};
  const escape = (e) => e.isTrusted && e.key === 'Escape' && !e.repeat && !e.isComposing;
  let last = -1000;
  window.addEventListener('keydown', (e) => {{
    if (!escape(e)) return;
    const twice = e.timeStamp - last < 500;
    last = e.timeStamp;
    if (twice) leave();
    else setTimeout(() => {{ if (!e.defaultPrevented) leave(); }}, 0);
  }}, true);
}})();"#
    )
}

#[cfg(any(target_os = "macos", windows))]
mod native {
    use super::*;
    #[cfg(target_os = "macos")]
    use crate::browser_keys;
    use tauri::ipc::Channel;
    use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
    use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Rect, Webview, WebviewUrl};

    const PREFIX: &str = "browser-";

    fn find(app: &AppHandle, id: u32) -> Result<Webview, String> {
        app.get_webview(&format!("{PREFIX}{id}"))
            .ok_or_else(|| format!("No browser view {id}"))
    }

    fn focus_editor(app: &AppHandle) -> Result<(), String> {
        let main = app.get_webview("main").ok_or("No editor webview")?;
        main.set_focus().map_err(|e| e.to_string())
    }

    /// Where a child webview goes to cover `b` (CSS pixels of the editor's page).
    fn rect(app: &AppHandle, b: Bounds) -> Result<Rect, String> {
        #[cfg(target_os = "macos")]
        let inset = browser_keys::editor_inset(&app.get_webview("main").ok_or("No editor webview")?)?;
        #[cfg(not(target_os = "macos"))]
        let inset = {
            let _ = app;
            0.0
        };
        Ok(Rect {
            position: LogicalPosition::new(b.x, b.y + inset).into(),
            size: LogicalSize::new(b.width, b.height).into(),
        })
    }

    fn parse(url: &str) -> Result<Url, String> {
        Url::parse(url).map_err(|e| format!("{url}: {e}"))
    }

    fn nonce() -> Result<String, String> {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
        Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
    }

    // Commands that create webviews must be async: on Windows, creating one from a
    // synchronous command deadlocks.

    pub async fn open(
        app: AppHandle,
        id: u32,
        url: String,
        bounds: Bounds,
        channel: Channel<BrowserEvent>,
    ) -> Result<(), String> {
        let url = parse(&url)?;
        let nonce = nonce()?;
        let app_url = if tauri::is_dev() { app.config().build.dev_url.clone() } else { None };
        if matches!(judge(&url, &nonce, app_url.as_ref()), Verdict::Block) {
            return Err(format!("Not opening {url}"));
        }
        let window = app.get_window("main").ok_or("No editor window")?;

        // On macOS the page starts empty, so the key handling is in place before it loads.
        #[cfg(target_os = "macos")]
        let (first, keys_channel) = (parse("about:blank")?, channel.clone());
        #[cfg(not(target_os = "macos"))]
        let first = url.clone();
        let blank_wanted = url.as_str() == "about:blank";

        let (nav_app, nav_channel, nav_nonce) = (app.clone(), channel.clone(), nonce.clone());
        let load_channel = channel.clone();
        let title_channel = channel.clone();
        let new_channel = channel.clone();
        let download_channel = channel;
        let builder = WebviewBuilder::new(format!("{PREFIX}{id}"), WebviewUrl::External(first))
            .focused(false)
            // Pages handle their own drag and drop; Tauri's would report it to the editor.
            .disable_drag_drop_handler()
            .on_navigation(move |url| match judge(url, &nav_nonce, app_url.as_ref()) {
                Verdict::Allow => true,
                Verdict::Escape => {
                    let _ = focus_editor(&nav_app);
                    let _ = nav_channel.send(BrowserEvent::Returned);
                    false
                }
                Verdict::Block => {
                    let _ = nav_channel.send(BrowserEvent::Blocked { url: url.to_string() });
                    false
                }
                Verdict::Ignore => false,
            })
            .on_page_load(move |view, payload| {
                if payload.url().as_str() == "about:blank" && !blank_wanted {
                    return;
                }
                let loading = matches!(payload.event(), PageLoadEvent::Started);
                #[cfg(target_os = "macos")]
                if loading {
                    browser_keys::reset(&view, id);
                }
                #[cfg(not(target_os = "macos"))]
                let _ = view;
                let _ = load_channel.send(BrowserEvent::Load {
                    url: payload.url().to_string(),
                    loading,
                });
            })
            .on_document_title_changed(move |_, title| {
                let _ = title_channel.send(BrowserEvent::Title { title });
            })
            .on_new_window(move |url, _| {
                let _ = new_channel.send(BrowserEvent::NewWindow { url: url.to_string() });
                NewWindowResponse::Deny
            })
            .on_download(move |_, event| {
                if let DownloadEvent::Requested { url, .. } = event {
                    let _ = download_channel.send(BrowserEvent::Download { url: url.to_string() });
                }
                false
            });
        let at = rect(&app, bounds)?;
        #[cfg(not(target_os = "macos"))]
        let builder = builder.initialization_script(page_script(&nonce));
        let view = window
            .add_child(builder, at.position, at.size)
            .map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        {
            let editor = app.get_webview("main").ok_or("No editor webview")?;
            browser_keys::attach(&view, &editor, id, keys_channel)?;
            view.navigate(url).map_err(|e| e.to_string())?;
        }
        #[cfg(not(target_os = "macos"))]
        let _ = view;
        Ok(())
    }

    /// Move a view to `bounds` (CSS pixels of the editor page) and show it, or hide it.
    pub async fn place(app: AppHandle, id: u32, bounds: Option<Bounds>) -> Result<(), String> {
        let view = find(&app, id)?;
        match bounds {
            // Both at once: macOS measures from the bottom, so moving and then resizing
            // would leave the view out of place.
            Some(b) => view
                .set_bounds(rect(&app, b)?)
                .and_then(|_| view.show()),
            // A hidden view mustn't keep the keyboard.
            None => view.hide().and_then(|_| {
                let _ = focus_editor(&app);
                Ok(())
            }),
        }
        .map_err(|e| e.to_string())
    }

    pub async fn navigate(app: AppHandle, id: u32, url: String) -> Result<(), String> {
        find(&app, id)?.navigate(parse(&url)?).map_err(|e| e.to_string())
    }

    pub async fn url(app: AppHandle, id: u32) -> Result<String, String> {
        find(&app, id)?.url().map(|u| u.to_string()).map_err(|e| e.to_string())
    }

    pub async fn reload(app: AppHandle, id: u32) -> Result<(), String> {
        find(&app, id)?.reload().map_err(|e| e.to_string())
    }

    /// Run a script in the page (history and scrolling). Nothing comes back.
    pub async fn eval(app: AppHandle, id: u32, script: String) -> Result<(), String> {
        find(&app, id)?.eval(script).map_err(|e| e.to_string())
    }

    pub async fn zoom(app: AppHandle, id: u32, factor: f64) -> Result<(), String> {
        find(&app, id)?.set_zoom(factor).map_err(|e| e.to_string())
    }

    /// Give the keyboard to a page, or (no id) back to the editor.
    pub async fn focus(app: AppHandle, id: Option<u32>) -> Result<(), String> {
        match id {
            Some(id) => {
                let view = find(&app, id)?;
                view.set_focus().map_err(|e| e.to_string())?;
                #[cfg(target_os = "macos")]
                browser_keys::pass_through(&view, id)?;
                Ok(())
            }
            None => focus_editor(&app),
        }
    }

    /// Open the web inspector (debug builds only).
    pub async fn devtools(app: AppHandle, id: u32) -> Result<(), String> {
        let view = find(&app, id)?;
        #[cfg(debug_assertions)]
        {
            view.open_devtools();
            Ok(())
        }
        #[cfg(not(debug_assertions))]
        {
            let _ = view;
            Err("The web inspector is only in debug builds".into())
        }
    }

    pub async fn close(app: AppHandle, id: u32) -> Result<(), String> {
        match find(&app, id) {
            Ok(view) => {
                #[cfg(target_os = "macos")]
                browser_keys::detach(&view, id);
                view.close().map_err(|e| e.to_string())
            }
            Err(_) => Ok(()), // never created, or already gone
        }
    }

    /// Close every view: the ones left over from before the editor reloaded.
    pub async fn close_all(app: AppHandle) -> Result<(), String> {
        for (label, view) in app.webviews() {
            if let Some(id) = label.strip_prefix(PREFIX).and_then(|n| n.parse::<u32>().ok()) {
                #[cfg(target_os = "macos")]
                browser_keys::detach(&view, id);
                #[cfg(not(target_os = "macos"))]
                let _ = id;
                view.close().map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod native {
    use super::*;
    use tauri::ipc::Channel;
    use tauri::AppHandle;

    fn unsupported<T>() -> Result<T, String> {
        Err("The built-in browser isn't available on this system".into())
    }

    pub async fn open(_: AppHandle, _: u32, _: String, _: Bounds, _: Channel<BrowserEvent>) -> Result<(), String> {
        unsupported()
    }
    pub async fn place(_: AppHandle, _: u32, _: Option<Bounds>) -> Result<(), String> {
        unsupported()
    }
    pub async fn navigate(_: AppHandle, _: u32, _: String) -> Result<(), String> {
        unsupported()
    }
    pub async fn url(_: AppHandle, _: u32) -> Result<String, String> {
        unsupported()
    }
    pub async fn reload(_: AppHandle, _: u32) -> Result<(), String> {
        unsupported()
    }
    pub async fn eval(_: AppHandle, _: u32, _: String) -> Result<(), String> {
        unsupported()
    }
    pub async fn zoom(_: AppHandle, _: u32, _: f64) -> Result<(), String> {
        unsupported()
    }
    pub async fn focus(_: AppHandle, _: Option<u32>) -> Result<(), String> {
        unsupported()
    }
    pub async fn devtools(_: AppHandle, _: u32) -> Result<(), String> {
        unsupported()
    }
    pub async fn close(_: AppHandle, _: u32) -> Result<(), String> {
        Ok(())
    }
    pub async fn close_all(_: AppHandle) -> Result<(), String> {
        Ok(())
    }
}

#[tauri::command]
pub fn browser_supported() -> bool {
    cfg!(any(target_os = "macos", windows))
}

#[tauri::command]
pub async fn browser_open(
    app: tauri::AppHandle,
    id: u32,
    url: String,
    bounds: Bounds,
    channel: tauri::ipc::Channel<BrowserEvent>,
) -> Result<(), String> {
    native::open(app, id, url, bounds, channel).await
}

#[tauri::command]
pub async fn browser_place(app: tauri::AppHandle, id: u32, bounds: Option<Bounds>) -> Result<(), String> {
    native::place(app, id, bounds).await
}

#[tauri::command]
pub async fn browser_navigate(app: tauri::AppHandle, id: u32, url: String) -> Result<(), String> {
    native::navigate(app, id, url).await
}

#[tauri::command]
pub async fn browser_url(app: tauri::AppHandle, id: u32) -> Result<String, String> {
    native::url(app, id).await
}

#[tauri::command]
pub async fn browser_reload(app: tauri::AppHandle, id: u32) -> Result<(), String> {
    native::reload(app, id).await
}

#[tauri::command]
pub async fn browser_eval(app: tauri::AppHandle, id: u32, script: String) -> Result<(), String> {
    native::eval(app, id, script).await
}

#[tauri::command]
pub async fn browser_zoom(app: tauri::AppHandle, id: u32, factor: f64) -> Result<(), String> {
    native::zoom(app, id, factor).await
}

#[tauri::command]
pub async fn browser_focus(app: tauri::AppHandle, id: Option<u32>) -> Result<(), String> {
    native::focus(app, id).await
}

#[tauri::command]
pub async fn browser_devtools(app: tauri::AppHandle, id: u32) -> Result<(), String> {
    native::devtools(app, id).await
}

#[tauri::command]
pub async fn browser_close(app: tauri::AppHandle, id: u32) -> Result<(), String> {
    native::close(app, id).await
}

#[tauri::command]
pub async fn browser_close_all(app: tauri::AppHandle) -> Result<(), String> {
    native::close_all(app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn verdict(url: &str) -> Verdict {
        let app = Url::parse("http://127.0.0.1:1430").unwrap();
        judge(&Url::parse(url).unwrap(), "secret", Some(&app))
    }

    #[test]
    fn web_pages_and_local_servers_load() {
        for url in ["https://example.com/", "http://localhost:3000/a", "http://127.0.0.1:5173/", "about:blank"] {
            assert_eq!(verdict(url), Verdict::Allow, "{url}");
        }
    }

    #[test]
    fn the_app_and_other_schemes_are_refused() {
        for url in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://ipc.localhost/run_process",
            "http://127.0.0.1:1430/index.html",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            assert_eq!(verdict(url), Verdict::Block, "{url}");
        }
    }

    #[test]
    fn only_the_right_nonce_returns_the_keyboard() {
        assert_eq!(verdict("polymer-key://secret/escape"), Verdict::Escape);
        assert_eq!(verdict("polymer-key://guess/escape"), Verdict::Ignore);
    }
}
