//! macOS-only setup.

use objc2::runtime::AnyObject;
use objc2_foundation::{NSDictionary, NSNumber, NSString, NSUserDefaults};

/// Make a held key repeat, as on Linux and Windows, instead of opening the accent picker.
/// This is only a default for this app, so `defaults write dev.polymer.editor
/// ApplePressAndHoldEnabled -bool true` brings the picker back.
pub fn enable_key_repeat() {
    let key = NSString::from_str("ApplePressAndHoldEnabled");
    let off = NSNumber::new_bool(false);
    let value: &AnyObject = &off;
    let defaults = NSDictionary::from_slices(&[&*key], &[value]);
    // SAFETY: the dictionary holds a property list value (a number) under a string key.
    unsafe { NSUserDefaults::standardUserDefaults().registerDefaults(&defaults) };
}
