//! Local video/audio file server over the `polymer-media://` custom URI scheme.
//!
//! Why a custom scheme instead of `read_binary_file` + `blob:`?
//! - Avoids loading large video/audio files through IPC into JS memory all at once.
//! - Supports HTTP `Range` requests (`206 Partial Content`, `Accept-Ranges: bytes`),
//!   which WKWebView/WebKit and Chromium require for responsive seeking and playback.
//! - Only serves paths explicitly registered by the editor via `media_register`,
//!   keyed by opaque random IDs so URLs can never traverse the filesystem.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::State;

/// Cap bytes read per single response so seeking/open-ended `bytes=0-` on large videos stays bounded.
const MAX_RANGE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_FULL_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone)]
struct MediaEntry {
    path: PathBuf,
    mime: &'static str,
}

#[derive(Default)]
pub struct MediaHost {
    entries: Mutex<HashMap<String, MediaEntry>>,
    by_path: Mutex<HashMap<PathBuf, String>>,
}

fn random_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("system random source");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// MIME type for a supported local video or audio file, by extension.
pub fn media_mime_for_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        // Video
        "mp4" | "m4v" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mov" => Some("video/quicktime"),
        "ogv" => Some("video/ogg"),
        "mkv" => Some("video/x-matroska"),
        "avi" => Some("video/x-msvideo"),
        // Audio
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "m4a" => Some("audio/mp4"),
        "aac" => Some("audio/aac"),
        "ogg" | "oga" | "opus" => Some("audio/ogg"),
        "flac" => Some("audio/flac"),
        "weba" => Some("audio/webm"),
        _ => None,
    }
}

/// Parse an HTTP single byte-range header (e.g. `bytes=0-1023`, `bytes=1024-`, `bytes=-512`).
/// Returns inclusive `(start, end)` clamped to `file_len` and `MAX_RANGE_BYTES`.
fn parse_range(raw: &str, file_len: u64) -> Option<(u64, u64)> {
    if file_len == 0 {
        return None;
    }
    let spec = raw.trim().strip_prefix("bytes=")?.trim();
    if spec.contains(',') {
        return None; // Multi-range not supported.
    }
    let (start_s, end_s) = spec.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();

    let (start, mut end) = if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        (file_len.saturating_sub(suffix), file_len - 1)
    } else {
        let start: u64 = start_s.parse().ok()?;
        if start >= file_len {
            return None;
        }
        let end = if end_s.is_empty() {
            file_len - 1
        } else {
            let parsed: u64 = end_s.parse().ok()?;
            if parsed < start {
                return None;
            }
            parsed.min(file_len - 1)
        };
        (start, end)
    };

    let max_end = start.saturating_add(MAX_RANGE_BYTES - 1).min(file_len - 1);
    if end > max_end {
        end = max_end;
    }
    Some((start, end))
}

fn plain_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .body(msg.as_bytes().to_vec())
        .unwrap()
}

fn read_slice(file: &mut File, start: u64, len: u64) -> Result<Vec<u8>, std::io::Error> {
    file.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::with_capacity(len as usize);
    file.take(len).read_to_end(&mut buf)?;
    Ok(buf)
}

impl MediaHost {
    fn register(&self, path_str: &str) -> Result<String, String> {
        let requested = PathBuf::from(path_str);
        let mime = media_mime_for_path(&requested)
            .ok_or_else(|| format!("Unsupported media file type: {path_str}"))?;
        let canonical = std::fs::canonicalize(&requested)
            .map_err(|e| format!("{}: {}", requested.display(), e))?;
        if !canonical.is_file() {
            return Err(format!("Not a file: {}", canonical.display()));
        }
        let mut by_path = self.by_path.lock().unwrap();
        if let Some(existing) = by_path.get(&canonical) {
            return Ok(existing.clone());
        }
        let id = random_id();
        self.entries
            .lock()
            .unwrap()
            .insert(id.clone(), MediaEntry { path: canonical.clone(), mime });
        by_path.insert(canonical, id.clone());
        Ok(id)
    }

    fn remove(&self, id: &str) {
        if let Some(entry) = self.entries.lock().unwrap().remove(id) {
            let mut by_path = self.by_path.lock().unwrap();
            if by_path.get(&entry.path).map(String::as_str) == Some(id) {
                by_path.remove(&entry.path);
            }
        }
    }

    fn get(&self, id: &str) -> Option<MediaEntry> {
        self.entries.lock().unwrap().get(id).cloned()
    }
}

/// Serve a request to `polymer-media://localhost/<id>` (or `http://polymer-media.localhost/<id>`).
pub fn handle_protocol_request(host: &MediaHost, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let id = request.uri().path().trim_start_matches('/').split('/').next().unwrap_or("");
    if !is_valid_id(id) {
        return plain_response(StatusCode::NOT_FOUND, "Not found");
    }
    let Some(entry) = host.get(id) else {
        return plain_response(StatusCode::NOT_FOUND, "Media not found");
    };
    let method = request.method();
    if method != Method::GET && method != Method::HEAD {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    let mut file = match File::open(&entry.path) {
        Ok(f) => f,
        Err(e) => return plain_response(StatusCode::NOT_FOUND, &format!("Could not open media: {e}")),
    };
    let file_len = match file.metadata() {
        Ok(m) => m.len(),
        Err(e) => return plain_response(StatusCode::INTERNAL_SERVER_ERROR, &format!("Metadata error: {e}")),
    };

    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());

    if let Some(raw_range) = range_header {
        let Some((start, end)) = parse_range(raw_range, file_len) else {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{file_len}"))
                .header("X-Content-Type-Options", "nosniff")
                .body(Vec::new())
                .unwrap();
        };
        let len = end - start + 1;
        let body = if method == Method::HEAD {
            Vec::new()
        } else {
            match read_slice(&mut file, start, len) {
                Ok(b) => b,
                Err(e) => return plain_response(StatusCode::INTERNAL_SERVER_ERROR, &format!("Read error: {e}")),
            }
        };
        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, entry.mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{file_len}"))
            .header(header::CONTENT_LENGTH, body_len_or(method, &body, len))
            .header(header::CACHE_CONTROL, "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .body(body)
            .unwrap();
    }

    // No Range header: send 200 OK for reasonably sized files, or a bounded 206 chunk for huge ones.
    if file_len > MAX_FULL_BYTES && file_len > 0 {
        let end = (MAX_RANGE_BYTES - 1).min(file_len - 1);
        let len = end + 1;
        let body = if method == Method::HEAD {
            Vec::new()
        } else {
            match read_slice(&mut file, 0, len) {
                Ok(b) => b,
                Err(e) => return plain_response(StatusCode::INTERNAL_SERVER_ERROR, &format!("Read error: {e}")),
            }
        };
        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, entry.mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_RANGE, format!("bytes 0-{end}/{file_len}"))
            .header(header::CONTENT_LENGTH, body_len_or(method, &body, len))
            .header(header::CACHE_CONTROL, "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .body(body)
            .unwrap();
    }

    let body = if method == Method::HEAD || file_len == 0 {
        Vec::new()
    } else {
        match read_slice(&mut file, 0, file_len) {
            Ok(b) => b,
            Err(e) => return plain_response(StatusCode::INTERNAL_SERVER_ERROR, &format!("Read error: {e}")),
        }
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, entry.mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, body_len_or(method, &body, file_len))
        .header(header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(body)
        .unwrap()
}

fn body_len_or(method: &Method, body: &[u8], planned: u64) -> String {
    if method == Method::HEAD {
        planned.to_string()
    } else {
        body.len().to_string()
    }
}

#[tauri::command]
pub fn media_register(state: State<'_, MediaHost>, path: String) -> Result<String, String> {
    state.register(&path)
}

#[tauri::command]
pub fn media_remove(state: State<'_, MediaHost>, id: String) {
    state.remove(&id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mime_lookup_matches_video_and_audio() {
        assert_eq!(media_mime_for_path(Path::new("/tmp/a.mp4")), Some("video/mp4"));
        assert_eq!(media_mime_for_path(Path::new("/tmp/a.WEBM")), Some("video/webm"));
        assert_eq!(media_mime_for_path(Path::new("/tmp/a.mov")), Some("video/quicktime"));
        assert_eq!(media_mime_for_path(Path::new("/tmp/a.mp3")), Some("audio/mpeg"));
        assert_eq!(media_mime_for_path(Path::new("/tmp/a.wav")), Some("audio/wav"));
        assert_eq!(media_mime_for_path(Path::new("/tmp/a.m4a")), Some("audio/mp4"));
        assert_eq!(media_mime_for_path(Path::new("/tmp/a.flac")), Some("audio/flac"));
        assert_eq!(media_mime_for_path(Path::new("/tmp/a.png")), None);
        assert_eq!(media_mime_for_path(Path::new("/tmp/a.txt")), None);
    }

    #[test]
    fn parse_range_handles_valid_and_invalid_ranges() {
        assert_eq!(parse_range("bytes=0-1", 100), Some((0, 1)));
        assert_eq!(parse_range("bytes=10-", 100), Some((10, 99)));
        assert_eq!(parse_range("bytes=-25", 100), Some((75, 99)));
        assert_eq!(parse_range("bytes=90-500", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("bytes=50-10", 100), None);
        assert_eq!(parse_range("bytes=-0", 100), None);
        assert_eq!(parse_range("bytes=0-1,2-3", 100), None);
        assert_eq!(parse_range("bytes=0-1", 0), None);

        // Open-ended range on large file is capped to MAX_RANGE_BYTES.
        let big = 50 * 1024 * 1024;
        assert_eq!(parse_range("bytes=0-", big), Some((0, MAX_RANGE_BYTES - 1)));
    }
}
