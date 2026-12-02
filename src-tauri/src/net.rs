//! TCP connections with streamed input, for debug adapters that only listen on a socket
//! (delve's `dlv dap`, vscode-js-debug's DAP server, or one the user started).
//!
//! Like processes: the frontend connects with a channel and gets `data` events (split only
//! at UTF-8 boundaries) and one `close` event; it writes with `tcp_write`.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::State;

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum NetEvent {
    Data { data: String },
    Close { error: Option<String> },
}

struct Conn {
    stream: Mutex<TcpStream>,
    tag: Option<String>,
}

#[derive(Default)]
pub struct Connections {
    conns: Mutex<HashMap<u32, Arc<Conn>>>,
    next_id: AtomicU32,
}

/// "host:port" for a socket address lookup; IPv6 literals need brackets.
fn address(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn connect(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, String> {
    let addrs = address(host, port).to_socket_addrs().map_err(|e| format!("{host}:{port}: {e}"))?;
    let mut last = format!("{host}:{port}: no address");
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(s) => return Ok(s),
            Err(e) => last = format!("{addr}: {e}"),
        }
    }
    Err(last)
}

/// Split `pending` at the last complete UTF-8 character: the text, and what stays pending.
fn take_utf8(pending: &mut Vec<u8>) -> Option<String> {
    let valid = match std::str::from_utf8(pending) {
        Ok(_) => pending.len(),
        Err(e) => e.valid_up_to(),
    };
    if valid == 0 {
        return None;
    }
    let text = String::from_utf8_lossy(&pending[..valid]).into_owned();
    pending.drain(..valid);
    Some(text)
}

#[tauri::command]
pub async fn tcp_connect(
    state: State<'_, Connections>,
    host: String,
    port: u16,
    timeout_ms: Option<u64>,
    tag: Option<String>,
    channel: Channel<NetEvent>,
) -> Result<u32, String> {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(5000).max(1));
    let stream = tauri::async_runtime::spawn_blocking(move || connect(&host, port, timeout))
        .await
        .map_err(|e| e.to_string())??;
    let _ = stream.set_nodelay(true);
    let mut reader = stream.try_clone().map_err(|e| e.to_string())?;
    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    state.conns.lock().unwrap().insert(id, Arc::new(Conn { stream: Mutex::new(stream), tag }));
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        let mut pending: Vec<u8> = Vec::new();
        let error = loop {
            match reader.read(&mut buf) {
                Ok(0) => break None,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    if let Some(data) = take_utf8(&mut pending) {
                        if channel.send(NetEvent::Data { data }).is_err() {
                            break None;
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => break Some(e.to_string()),
            }
        };
        let _ = channel.send(NetEvent::Close { error });
    });
    Ok(id)
}

#[tauri::command]
pub fn tcp_write(state: State<'_, Connections>, id: u32, data: String) -> Result<(), String> {
    let conn = state.conns.lock().unwrap().get(&id).cloned().ok_or_else(|| format!("No connection {id}"))?;
    let mut s = conn.stream.lock().unwrap();
    s.write_all(data.as_bytes()).map_err(|e| e.to_string())?;
    s.flush().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn tcp_close(state: State<'_, Connections>, id: u32) -> Result<(), String> {
    if let Some(conn) = state.conns.lock().unwrap().remove(&id) {
        let _ = conn.stream.lock().unwrap().shutdown(Shutdown::Both);
    }
    Ok(())
}

/// Close every connection with this tag (those left over from before a webview reload).
#[tauri::command]
pub fn tcp_close_tagged(state: State<'_, Connections>, tag: String) -> u32 {
    let mut conns = state.conns.lock().unwrap();
    let ids: Vec<u32> = conns.iter().filter(|(_, c)| c.tag.as_deref() == Some(tag.as_str())).map(|(id, _)| *id).collect();
    for id in &ids {
        if let Some(conn) = conns.remove(id) {
            let _ = conn.stream.lock().unwrap().shutdown(Shutdown::Both);
        }
    }
    ids.len() as u32
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn ipv6_literals_get_brackets() {
        assert_eq!(address("127.0.0.1", 80), "127.0.0.1:80");
        assert_eq!(address("::1", 80), "[::1]:80");
        assert_eq!(address("[::1]", 80), "[::1]:80");
        assert_eq!(address("localhost", 80), "localhost:80");
    }

    #[test]
    fn utf8_is_split_only_at_character_boundaries() {
        let mut pending = "aé".as_bytes().to_vec();
        let last = pending.pop().unwrap(); // half of é
        assert_eq!(take_utf8(&mut pending).as_deref(), Some("a"));
        assert_eq!(pending.len(), 1);
        pending.push(last);
        assert_eq!(take_utf8(&mut pending).as_deref(), Some("é"));
        assert!(pending.is_empty());
        assert_eq!(take_utf8(&mut pending), None);
    }

    #[test]
    fn connects_to_a_listener_and_fails_on_a_closed_port() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(connect("127.0.0.1", port, Duration::from_secs(2)).is_ok());
        drop(listener);
        assert!(connect("127.0.0.1", port, Duration::from_millis(500)).is_err());
    }
}
