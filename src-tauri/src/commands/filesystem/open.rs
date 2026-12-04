//! Opens a file the way a double-click in Explorer does: with its default app, started in the file's folder.

use std::sync::mpsc;
use tauri::Window;

#[tauri::command]
pub async fn open_path(window: Window, path: String) -> Result<(), String> {
  let (sender, receiver) = mpsc::channel();
  // Opening can wait on a prompt (UAC, a downloaded file's security warning) or on a slow share, so it stays off
  // the UI thread. It gets a fresh thread rather than a pooled one: the shell's handlers run in its apartment,
  // and whatever they leave on it ends with the thread.
  std::thread::spawn(move || {
    let _ = sender.send(platform::open_path(&window, &path));
  });
  tauri::async_runtime::spawn_blocking(move || receiver.recv())
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?
}

#[cfg(windows)]
mod platform {
  use super::super::pidl::Pidl;
  use std::path::Path;
  use tauri::Window;
  use windows::core::{HSTRING, PCWSTR};
  use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
  use windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
  };
  use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_IDLIST, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW};
  use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

  pub(super) fn open_path(window: &Window, path: &str) -> Result<(), String> {
    // With an owner, UAC can prompt in front instead of flashing in the taskbar, and the shell's own messages
    // stay on top of grayspace.
    let owner = window.hwnd().map_err(|error| error.to_string())?;
    // The shell may start COM handlers on this thread, and some need a single-threaded apartment.
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) }
      .ok()
      .map_err(|error| error.message())?;
    let result = open(path, owner);
    unsafe { CoUninitialize() };
    result
  }

  /// Runs the file's default verb, the one a double-click runs.
  pub(super) fn open(path: &str, owner: HWND) -> Result<(), String> {
    // The item itself, not a name for the shell to resolve: given 'C:\x\notes', the shell runs a 'notes.cmd' or
    // 'notes.exe' beside it, even when 'notes' exists. A missing item fails here, before anything runs.
    let item = Pidl::parse(path)?;
    // Parsing follows folder shortcuts (a folder named '<x>.{0AFACED1-E828-11D1-9187-B532F1E9575D}', or one its
    // desktop.ini marks so): the item is then a same-named one in the shortcut's target, which grayspace neither
    // listed nor previewed. The target need not be on disk, so an item with no path is refused as well; a library
    // file (.library-ms) is one. A folder typed in other case ('c:\users') still matches.
    let resolved = item
      .file_system_path()
      .map_err(|_| format!("Windows could not open '{path}': Windows does not treat it as a file on disk."))?;
    if resolved.to_lowercase() != path.to_lowercase() {
      return Err(format!("Windows could not open '{path}': it would open '{resolved}' instead."));
    }
    // As in Explorer: a script finds its neighbors there.
    let folder = HSTRING::from(Path::new(path).parent().unwrap_or(Path::new("")));
    let mut info = SHELLEXECUTEINFOW {
      cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
      // NOASYNC: this thread has no message loop, and it ends once the call returns.
      fMask: SEE_MASK_IDLIST | SEE_MASK_NOASYNC,
      hwnd: owner,
      lpIDList: item.0.cast(),
      lpDirectory: PCWSTR(folder.as_ptr()),
      nShow: SW_SHOWNORMAL.0,
      ..Default::default()
    };
    match unsafe { ShellExecuteExW(&mut info) } {
      // The user declined a prompt, or closed the shell's own message about what went wrong.
      Err(error) if error.code() == ERROR_CANCELLED.to_hresult() => Ok(()),
      result => result.map_err(|error| format!("Windows could not open '{path}': {}", error.message())),
    }
  }
}

#[cfg(not(windows))]
mod platform {
  use std::process::Command;
  use tauri::Window;

  pub(super) fn open_path(_window: &Window, path: &str) -> Result<(), String> {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    Command::new(opener).arg(path).spawn().map(|_| ()).map_err(|error| error.to_string())
  }
}

#[cfg(all(test, windows))]
mod tests;
