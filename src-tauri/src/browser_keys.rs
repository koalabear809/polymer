//! macOS: keeping the editor's keybindings working while a web page has the keyboard.
//!
//! A native monitor sees each key press before it is delivered. When a page has the
//! keyboard (it was clicked) and the user isn't typing into it, the editor is made first
//! responder and the same event carries on to it, so every binding works as if the editor
//! had had the keyboard all along. Pages can't forge any of this: the monitor only sees
//! real events, and the script that says whether a text field has the focus runs in a
//! content world of its own, which page scripts can't reach.

/// What a page that has the keyboard is doing with it.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode {
    /// Clicked, but not in a text field: keys are the editor's.
    Idle,
    /// A text field has the focus.
    Typing,
    /// The user handed it the keyboard (i): everything goes to the page until ESC.
    Passthrough,
}

#[derive(Clone, Copy, Default, Debug)]
pub struct Key {
    pub command: bool,
    pub control: bool,
    /// The character without modifiers, lower case.
    pub char: Option<char>,
}

/// Whether a key pressed while a page has the keyboard belongs to the editor.
pub fn for_editor(key: Key, mode: Mode) -> bool {
    if mode == Mode::Passthrough {
        return false;
    }
    if key.command {
        // The page keeps the editing shortcuts, and in a field Cmd with arrows or delete
        // (AppKit's private-use characters and DEL) moves around the text.
        let editing = matches!(key.char, Some('c' | 'x' | 'v' | 'a' | 'z'));
        let motion = matches!(key.char, Some('\u{7f}' | '\u{f700}'..='\u{f8ff}'));
        return !(editing || (motion && mode == Mode::Typing));
    }
    mode == Mode::Idle || key.control
}

/// Runs in every frame of a page, in Polymer's own content world.
const SCRIPT: &str = r#"(() => {
  const post = (m) => window.webkit.messageHandlers.polymer.postMessage(m);
  const textless = /^(button|checkbox|radio|range|color|file|image|reset|submit)$/;
  const focused = () => {
    let e = document.activeElement;
    while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
    return e;
  };
  const report = () => {
    const e = focused();
    if (e?.tagName === 'IFRAME' || e?.tagName === 'FRAME') return; // that frame reports
    const typing = !!e && (e.isContentEditable || document.designMode === 'on'
      || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT'
      || (e.tagName === 'INPUT' && !textless.test(e.type)));
    post(typing ? 'typing' : 'idle');
  };
  const later = () => setTimeout(report, 0);
  window.addEventListener('focusin', report, true);
  window.addEventListener('focusout', later, true);
  window.addEventListener('keyup', later, true);
  window.addEventListener('pointerup', later, true);
  window.addEventListener('pointerdown', (e) => { if (e.isTrusted) post('pointer'); }, true);
  let last = -1000;
  window.addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.key !== 'Escape' || e.repeat || e.isComposing) return;
    const twice = e.timeStamp - last < 500;
    last = e.timeStamp;
    if (twice) post('escape');
    else setTimeout(() => { if (!e.defaultPrevented) post('escape'); }, 0);
  }, true);
  if (document.activeElement && document.activeElement !== document.body) report();
})();"#;

#[cfg(target_os = "macos")]
pub use mac::{attach, detach, editor_inset, pass_through, reset};

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::browser::BrowserEvent;
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, ProtocolObject};
    use objc2::{define_class, msg_send, DefinedClass, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags, NSView};
    use objc2_foundation::{NSObject, NSObjectProtocol, NSString};
    use objc2_web_kit::{
        WKContentWorld, WKScriptMessage, WKScriptMessageHandler, WKUserContentController,
        WKUserScript, WKUserScriptInjectionTime, WKWebView,
    };
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::ptr::NonNull;
    use tauri::ipc::Channel;
    use tauri::Webview;

    struct Page {
        view: Retained<WKWebView>,
        channel: Channel<BrowserEvent>,
        mode: Mode,
        typing: bool,
    }

    // AppKit objects: only ever touched on the main thread.
    thread_local! {
        static PAGES: RefCell<HashMap<u32, Page>> = RefCell::new(HashMap::new());
        static EDITOR: RefCell<Option<Retained<WKWebView>>> = const { RefCell::new(None) };
        static MONITORING: Cell<bool> = const { Cell::new(false) };
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "PolymerPageMessages"]
        #[ivars = u32]
        struct Messages;

        unsafe impl NSObjectProtocol for Messages {}

        unsafe impl WKScriptMessageHandler for Messages {
            #[unsafe(method(userContentController:didReceiveScriptMessage:))]
            fn receive(&self, _: &WKUserContentController, message: &WKScriptMessage) {
                let body = unsafe { message.body() };
                if let Some(text) = body.downcast_ref::<NSString>() {
                    heard(*self.ivars(), &text.to_string());
                }
            }
        }
    );

    fn heard(id: u32, what: &str) {
        let mut leave = false;
        PAGES.with_borrow_mut(|pages| {
            let Some(page) = pages.get_mut(&id) else { return };
            match what {
                "typing" | "idle" => {
                    page.typing = what == "typing";
                    if page.mode != Mode::Passthrough {
                        page.mode = if page.typing { Mode::Typing } else { Mode::Idle };
                    }
                }
                "pointer" => {
                    let _ = page.channel.send(BrowserEvent::Pointer);
                }
                "escape" => {
                    leave = true;
                    page.mode = if page.typing { Mode::Typing } else { Mode::Idle };
                    let _ = page.channel.send(BrowserEvent::Returned);
                }
                _ => {}
            }
        });
        if leave {
            focus_editor();
        }
    }

    fn focus_editor() {
        EDITOR.with_borrow(|editor| {
            if let Some(editor) = editor {
                if let Some(window) = editor.window() {
                    window.makeFirstResponder(Some(editor));
                }
            }
        });
    }

    /// Before a key press is delivered: if it is the editor's but a page has the keyboard,
    /// move the keyboard first. The event itself goes on unchanged.
    fn route(event: &NSEvent, mtm: MainThreadMarker) {
        let Some(responder) = event.window(mtm).and_then(|w| w.firstResponder()) else { return };
        let Ok(focused) = responder.downcast::<NSView>() else { return };
        let flags = event.modifierFlags();
        let key = Key {
            command: flags.contains(NSEventModifierFlags::Command),
            control: flags.contains(NSEventModifierFlags::Control),
            char: event
                .charactersIgnoringModifiers()
                .and_then(|s| s.to_string().chars().next())
                .map(|c| c.to_ascii_lowercase()),
        };
        let mut take = false;
        PAGES.with_borrow_mut(|pages| {
            for page in pages.values_mut() {
                if !focused.isDescendantOf(&page.view) {
                    // The keyboard has been elsewhere since i: that hand-over is over.
                    if page.mode == Mode::Passthrough {
                        page.mode = if page.typing { Mode::Typing } else { Mode::Idle };
                    }
                } else if for_editor(key, page.mode) {
                    take = true;
                    let _ = page.channel.send(BrowserEvent::Returned);
                }
            }
        });
        if take {
            focus_editor();
        }
    }

    fn monitor(mtm: MainThreadMarker) {
        if MONITORING.replace(true) {
            return;
        }
        let block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
            // SAFETY: AppKit passes a live event, and runs monitors on the main thread.
            route(unsafe { event.as_ref() }, mtm);
            event.as_ptr()
        });
        // SAFETY: the block returns the event it was given.
        let token: Option<Retained<AnyObject>> = unsafe {
            NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &block)
        };
        std::mem::forget(token); // monitors for as long as the app runs
    }

    /// Watch the new page `view`. Call before it loads anything.
    pub fn attach(
        view: &Webview,
        editor: &Webview,
        id: u32,
        channel: Channel<BrowserEvent>,
    ) -> Result<(), String> {
        editor
            .with_webview(|platform| {
                // SAFETY: on macOS `inner` is the WKWebView, and this is the main thread.
                let web = unsafe { Retained::retain(platform.inner().cast::<WKWebView>()) };
                EDITOR.set(web);
            })
            .map_err(|e| e.to_string())?;
        view.with_webview(move |platform| {
            let Some(mtm) = MainThreadMarker::new() else { return };
            // SAFETY: `inner` is the WKWebView and `controller` its user content
            // controller; with_webview runs on the main thread.
            unsafe {
                let Some(web) = Retained::retain(platform.inner().cast::<WKWebView>()) else { return };
                let controller = &*platform.controller().cast::<WKUserContentController>();
                let world = WKContentWorld::worldWithName(&NSString::from_str("polymer"), mtm);
                let handler = Messages::alloc(mtm).set_ivars(id);
                let handler: Retained<Messages> = msg_send![super(handler), init];
                controller.addScriptMessageHandler_contentWorld_name(
                    ProtocolObject::from_ref(&*handler),
                    &world,
                    &NSString::from_str("polymer"),
                );
                let script = WKUserScript::initWithSource_injectionTime_forMainFrameOnly_inContentWorld(
                    WKUserScript::alloc(mtm),
                    &NSString::from_str(SCRIPT),
                    WKUserScriptInjectionTime::AtDocumentStart,
                    false,
                    &world,
                );
                controller.addUserScript(&script);
                PAGES.with_borrow_mut(|pages| {
                    pages.insert(id, Page { view: web, channel, mode: Mode::Idle, typing: false })
                });
            }
            monitor(mtm);
        })
        .map_err(|e| e.to_string())
    }

    /// A new document: nothing in it has the focus yet.
    pub fn reset(view: &Webview, id: u32) {
        let _ = view.with_webview(move |_| {
            PAGES.with_borrow_mut(|pages| {
                if let Some(page) = pages.get_mut(&id) {
                    page.typing = false;
                    if page.mode == Mode::Typing {
                        page.mode = Mode::Idle;
                    }
                }
            })
        });
    }

    /// Everything typed goes to the page until ESC.
    pub fn pass_through(view: &Webview, id: u32) -> Result<(), String> {
        view.with_webview(move |_| {
            PAGES.with_borrow_mut(|pages| {
                if let Some(page) = pages.get_mut(&id) {
                    page.mode = Mode::Passthrough;
                }
            })
        })
        .map_err(|e| e.to_string())
    }

    pub fn detach(view: &Webview, id: u32) {
        let _ = view.with_webview(move |_| {
            PAGES.with_borrow_mut(|pages| pages.remove(&id));
        });
    }

    /// How far below the top of its webview the editor's page starts: the webview reaches
    /// up under the title bar (except in fullscreen). Asked of AppKit, so it is current
    /// while the window is being resized.
    pub fn editor_inset(editor: &Webview) -> Result<f64, String> {
        let (tx, rx) = std::sync::mpsc::channel();
        editor
            .with_webview(move |platform| {
                // SAFETY: `inner` is the WKWebView, and this is the main thread.
                let web = unsafe { &*platform.inner().cast::<WKWebView>() };
                let _ = tx.send(web.safeAreaInsets().top);
            })
            .map_err(|e| e.to_string())?;
        rx.recv_timeout(std::time::Duration::from_secs(2)).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(command: bool, control: bool, c: char) -> Key {
        Key { command, control, char: Some(c) }
    }

    #[test]
    fn a_clicked_page_leaves_the_keyboard_to_the_editor() {
        for k in [key(false, false, ' '), key(false, false, 'j'), key(false, true, 'w'), key(true, false, 's')] {
            assert!(for_editor(k, Mode::Idle), "{k:?}");
        }
        assert!(!for_editor(key(true, false, 'c'), Mode::Idle));
    }

    #[test]
    fn typing_stays_in_the_page_but_chords_come_back() {
        assert!(!for_editor(key(false, false, ' '), Mode::Typing));
        assert!(!for_editor(key(false, false, '\u{1b}'), Mode::Typing)); // the page sees ESC first
        assert!(!for_editor(key(true, false, 'v'), Mode::Typing));
        assert!(!for_editor(key(true, false, '\u{f702}'), Mode::Typing)); // Cmd-Left
        assert!(for_editor(key(false, true, 'w'), Mode::Typing));
        assert!(for_editor(key(true, false, 's'), Mode::Typing));
    }

    #[test]
    fn i_hands_over_everything() {
        for k in [key(false, false, ' '), key(false, true, 'w'), key(true, false, 's')] {
            assert!(!for_editor(k, Mode::Passthrough), "{k:?}");
        }
    }
}
