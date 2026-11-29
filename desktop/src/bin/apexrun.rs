//! Cross-platform Apex Run desktop executable entrypoint (`apexrun`).
//! On macOS/iOS launches the native Metal + AppKit/UIKit host (`macos_ffi::run_macos_app`).
//! On Windows/Linux launches `desktop_host::run_desktop_app`.

fn main() {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        apexrun_desktop_host::macos_ffi::run_macos_app();
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        apexrun_desktop_host::desktop_host::run_desktop_app();
    }
}
