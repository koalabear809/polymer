mod app_host;
mod browser;
#[cfg(any(target_os = "macos", test))]
mod browser_keys;
mod clipboard;
mod fs;
#[cfg(target_os = "macos")]
mod macos;
mod mcp;
mod media_host;
mod net;
mod process;
mod terminal;

use serde::Serialize;
use std::path::PathBuf;
use tauri::Manager;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: String,
    platform: &'static str,
    /// CPU architecture: "x86_64", "aarch64", ... (language server downloads pick by it).
    arch: &'static str,
    config_dir: Option<PathBuf>,
    home_dir: Option<PathBuf>,
    cwd: Option<PathBuf>,
    /// Skip loading init.js: POLYMER_NO_INIT=1 or a -q / --no-init argument.
    no_init: bool,
}

/// The user's config directory: $POLYMER_CONFIG_DIR, else ~/.polymer on every platform.
fn config_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("POLYMER_CONFIG_DIR") {
        return Some(PathBuf::from(dir));
    }
    app.path().home_dir().ok().map(|h| h.join(".polymer"))
}

#[tauri::command]
fn app_info(app: tauri::AppHandle) -> AppInfo {
    AppInfo {
        version: app.package_info().version.to_string(),
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        config_dir: config_dir(&app),
        home_dir: app.path().home_dir().ok(),
        cwd: std::env::current_dir().ok(),
        no_init: std::env::var("POLYMER_NO_INIT").map(|v| !v.is_empty() && v != "0").unwrap_or(false)
            || std::env::args().any(|a| a == "-q" || a == "--no-init"),
    }
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

/// Toggle the calling window's fullscreen state. Returns the new state.
#[tauri::command]
fn toggle_fullscreen(window: tauri::Window) -> Result<bool, String> {
    let next = !window.is_fullscreen().map_err(|e| e.to_string())?;
    window.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

type InvokeHandler = Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync>;

/// Only the editor's own webview may call commands. The built-in browser's webviews show
/// arbitrary pages, which must never get at files or processes, wherever they navigate.
fn editor_only(handler: InvokeHandler) -> InvokeHandler {
    Box::new(move |invoke| {
        if invoke.message.webview_ref().label() != "main" {
            invoke.resolver.reject("Commands are only available to the editor");
            return true;
        }
        handler(invoke)
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    process::adopt_login_shell_path();
    #[cfg(target_os = "macos")]
    macos::enable_key_repeat();
    tauri::Builder::default()
        .manage(terminal::Terminals::default())
        .manage(process::Processes::default())
        .manage(net::Connections::default())
        .plugin(tauri_plugin_process::init())
        .manage(mcp::McpServer::default())
        .manage(app_host::AppHost::default())
        .manage(media_host::MediaHost::default())
        .manage(clipboard::ClipboardState::default())
        .register_uri_scheme_protocol("polymer-app", |ctx, request| {
            let host = ctx.app_handle().state::<app_host::AppHost>();
            app_host::handle_protocol_request(&host, request.uri().path())
        })
        .register_uri_scheme_protocol("polymer-media", |ctx, request| {
            let host = ctx.app_handle().state::<media_host::MediaHost>();
            media_host::handle_protocol_request(&host, &request)
        })
        .invoke_handler(editor_only(Box::new(tauri::generate_handler![
            app_info,
            quit_app,
            toggle_fullscreen,
            clipboard::clipboard_read_text,
            clipboard::clipboard_write_text,
            clipboard::clipboard_read_image,
            clipboard::clipboard_write_image,
            fs::read_text_file,
            fs::read_binary_file,
            fs::write_text_file,
            fs::write_binary_file,
            fs::list_directory,
            fs::path_info,
            fs::make_directory,
            fs::canonicalize_path,
            fs::delete_path,
            fs::rename_path,
            fs::copy_path,
            process::run_process,
            mcp::mcp_start,
            mcp::mcp_respond,
            app_host::app_register,
            app_host::app_update,
            app_host::app_remove,
            media_host::media_register,
            media_host::media_remove,
            process::proc_spawn,
            process::proc_write,
            process::proc_kill,
            process::proc_list,
            net::tcp_connect,
            net::tcp_write,
            net::tcp_close,
            net::tcp_close_tagged,
            terminal::term_spawn,
            terminal::term_write,
            terminal::term_resize,
            terminal::term_scroll,
            terminal::term_snapshot,
            terminal::term_kill,
            terminal::term_list,
            terminal::term_attach,
            browser::browser_supported,
            browser::browser_open,
            browser::browser_place,
            browser::browser_navigate,
            browser::browser_url,
            browser::browser_reload,
            browser::browser_eval,
            browser::browser_zoom,
            browser::browser_focus,
            browser::browser_devtools,
            browser::browser_close,
            browser::browser_close_all,
        ])))
        .setup(|app| {
            #[cfg(desktop)]
            app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Polymer");
}
