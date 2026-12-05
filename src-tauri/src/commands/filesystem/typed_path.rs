//! A folder path typed into the address bar, read the way Windows reads it, relative to the folder on screen.

use std::path::{self, Path, PathBuf};

/// Runs off the main thread: reading 8.3 names asks the disk, and a network drive can take a while.
#[tauri::command]
pub async fn filesystem_resolve_typed_path(path: String, base: String) -> Result<String, String> {
  tauri::async_runtime::spawn_blocking(move || resolve_typed_path(&path, &base))
    .await
    .map_err(|error| error.to_string())
}

/// The folder `path` names when typed with `base` on screen, in the form a pane keeps: absolute, '/', '.' and
/// '..' resolved, without quotes or a '\\?\' prefix, 8.3 names in full. Windows' file functions read the other
/// forms too, but the shell can't parse some and names others differently, so open_path would refuse the items.
fn resolve_typed_path(path: &str, base: &str) -> String {
  // Explorer's 'Copy as path' puts the path in quotes.
  let path = path.trim().trim_matches('"');
  // A drive or share path means the same without '\\?\', which only stops Windows from reading it. Other forms
  // ('\\?\Volume{...}\') exist only with it, so they stay as typed.
  let path = match path.strip_prefix(r"\\?\") {
    Some(rest) if rest.to_ascii_uppercase().starts_with(r"UNC\") => format!(r"\\{}", &rest[4..]),
    Some(rest) if rest.chars().nth(1) == Some(':') => rest.to_string(),
    _ => path.to_string(),
  };
  // Alone, 'C:' would name the process's current folder on that drive.
  let path = if path.len() == 2 && path.ends_with(':') { format!(r"{path}\") } else { path };
  // Two separators start a network path. Rust sees no prefix in one without a share ('\\nas'), so joined onto
  // the base it would name a folder at the root of the base's drive ('D:\nas').
  let is_network_path = path.starts_with(['\\', '/']) && path[1..].starts_with(['\\', '/']);
  let joined = if is_network_path { PathBuf::from(path) } else { Path::new(base).join(path) };
  let absolute = path::absolute(&joined).unwrap_or(joined);
  long_path_name(&absolute).unwrap_or(absolute).to_string_lossy().to_string()
}

/// The path with its 8.3 names in full ('C:\PROGRA~1' is 'C:\Program Files'), or None when Windows can't read it:
/// a folder on the way is missing or can't be listed, or the path is past MAX_PATH.
#[cfg(windows)]
fn long_path_name(path: &Path) -> Option<PathBuf> {
  use std::ffi::OsString;
  use std::os::windows::ffi::{OsStrExt, OsStringExt};
  use windows_sys::Win32::Storage::FileSystem::GetLongPathNameW;

  let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
  // Given no room, it returns the room it needs, the terminating null included.
  let size = unsafe { GetLongPathNameW(path.as_ptr(), std::ptr::null_mut(), 0) };
  if size == 0 {
    return None;
  }
  let mut long = vec![0; size as usize];
  let length = unsafe { GetLongPathNameW(path.as_ptr(), long.as_mut_ptr(), size) };
  // A folder renamed in between can need more room, and then the room is all it returns.
  (length > 0 && length < size).then(|| PathBuf::from(OsString::from_wide(&long[..length as usize])))
}

#[cfg(not(windows))]
fn long_path_name(_path: &Path) -> Option<PathBuf> {
  None
}

#[cfg(all(test, windows))]
mod tests;
