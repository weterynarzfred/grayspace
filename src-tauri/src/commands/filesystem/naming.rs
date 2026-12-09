use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Device names Windows reserves in every folder. COM0 and LPT0 are on Microsoft's list, though
/// Windows 10 accepts them.
const RESERVED_NAMES: &[&str] = &[
  "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
  "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
  "COM¹", "COM²", "COM³", "LPT¹", "LPT²", "LPT³",
];

/// Why Windows would refuse `name` for a file or folder, or store it under another name (it drops
/// a trailing dot or space). Device names stay reserved with an extension, as in 'con.txt'.
pub(super) fn invalid_name_reason(name: &str) -> Option<String> {
  if name.is_empty() {
    return Some("The name cannot be empty.".to_string());
  }
  if name.chars().any(|character| character < ' ') {
    return Some("The name cannot contain control characters.".to_string());
  }
  if let Some(character) = name.chars().find(|character| "<>:\"/\\|?*".contains(*character)) {
    return Some(format!("The name cannot contain '{character}'."));
  }
  if name.ends_with(['.', ' ']) {
    return Some("The name cannot end with a dot or a space.".to_string());
  }
  let device_name = name.split('.').next().unwrap_or_default().trim_end_matches(' ');
  if RESERVED_NAMES.iter().any(|reserved| reserved.eq_ignore_ascii_case(device_name)) {
    return Some(format!("'{device_name}' is reserved by Windows."));
  }
  if name.encode_utf16().count() > 255 {
    return Some("The name cannot be longer than 255 characters.".to_string());
  }
  None
}

/// The verbatim form of `folder` (`\\?\C:\...`), in which paths can be longer than 260 characters
/// and names joined to it keep a trailing dot or space. Windows drops a trailing space from the last
/// name in a path it resolves, but not from a name followed by a separator, so one is added:
/// 'Report \' stays 'Report '. A name ending in a single dot still loses it, here and in the folders
/// above: 'v1.\' resolves to 'v1' and 'v1 .\' to 'v1 ', while 'v1..\' stays. Listings read a folder
/// the same way, since read_dir adds '\*'.
pub(super) fn canonical_folder(folder: &Path) -> io::Result<PathBuf> {
  fs::canonicalize(folder.join(""))
}

/// The verbatim form of the item at `path`: its folder's, with its name joined as given. Resolved
/// plainly, a name ending in a dot or a space loses them and leads to another item ('foo.' to
/// 'foo'), or to none.
pub(super) fn verbatim_path(path: &Path) -> io::Result<PathBuf> {
  match (path.parent(), path.file_name()) {
    (Some(folder), Some(name)) => Ok(canonical_folder(folder)?.join(name)),
    // A drive or share root.
    _ => fs::canonicalize(path),
  }
}

fn has_valid_extension_suffix(suffix: &str) -> bool {
  if suffix.is_empty() {
    return true;
  }
  if !suffix.starts_with('.') {
    return false;
  }
  suffix[1..].split('.').all(|segment| !segment.is_empty())
}

fn parse_incrementable_suffix(name: &str) -> Option<(String, u64, usize, String)> {
  let mut last_match: Option<(String, u64, usize, String)> = None;

  for (dot_index, character) in name.char_indices() {
    if character != '.' {
      continue;
    }

    let prefix = &name[..dot_index];
    if prefix.is_empty() {
      continue;
    }

    let remainder = &name[(dot_index + 1)..];
    let digits_len = remainder
      .chars()
      .take_while(|character| character.is_ascii_digit())
      .count();
    if digits_len < 3 {
      continue;
    }

    let digits = &remainder[..digits_len];
    let suffix = &remainder[digits_len..];
    if !has_valid_extension_suffix(suffix) {
      continue;
    }

    let number = digits.parse::<u64>().ok()?;
    last_match = Some((prefix.to_string(), number, digits.len(), suffix.to_string()));
  }

  last_match
}

fn split_name_for_fallback_suffix(name: &str) -> (String, String) {
  match name.rfind('.') {
    Some(dot_index) if dot_index > 0 => (
      name[..dot_index].to_string(),
      name[dot_index..].to_string(),
    ),
    _ => (name.to_string(), String::new()),
  }
}

fn build_next_collision_name(name: &str) -> String {
  if let Some((prefix, number, width, suffix)) = parse_incrementable_suffix(name) {
    let incremented = number.saturating_add(1);
    return format!("{prefix}.{incremented:0width$}{suffix}");
  }

  let (base_name, extension_suffix) = split_name_for_fallback_suffix(name);
  format!("{base_name}.001{extension_suffix}")
}

/// The name stored for the item at `path`, found the way its folder matches names (regardless of
/// case, unless the folder is set to tell case apart) and without following a link. None when
/// nothing is there. FindFirstFileW takes the name as a pattern, so a name with a wildcard in it,
/// which Windows gives no item but a link's target can hold, finds nothing.
#[cfg(target_os = "windows")]
fn stored_name(path: &Path) -> Option<OsString> {
  use std::os::windows::ffi::{OsStrExt, OsStringExt};
  use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
  use windows_sys::Win32::Storage::FileSystem::{FindClose, FindFirstFileW, WIN32_FIND_DATAW};

  if path.file_name()?.to_string_lossy().contains(['*', '?', '<', '>', '"']) {
    return None;
  }
  let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
  let mut found: WIN32_FIND_DATAW = unsafe { std::mem::zeroed() };
  let handle = unsafe { FindFirstFileW(wide.as_ptr(), &mut found) };
  if handle == INVALID_HANDLE_VALUE {
    return None;
  }
  unsafe { FindClose(handle) };
  let length = found.cFileName.iter().position(|&unit| unit == 0).unwrap_or(found.cFileName.len());
  Some(OsString::from_wide(&found.cFileName[..length]))
}

/// The name as looked up, which is the stored one where folders tell case apart, as on Linux. Where
/// they don't (macOS's default volumes), an item's own name in another case counts as another's.
#[cfg(not(target_os = "windows"))]
fn stored_name(path: &Path) -> Option<OsString> {
  fs::symlink_metadata(path).ok().and(path.file_name().map(OsString::from))
}

/// The item at `path` as its verbatim path, which follows links in the folders above it but not one
/// at the end, with the name stored for it. None when nothing is there.
fn entry_identity(path: &Path) -> Option<PathBuf> {
  let path = verbatim_path(path).ok()?;
  Some(path.with_file_name(stored_name(&path)?))
}

/// Whether `path` and `other` lead to one entry in one folder, however a local path spells them
/// (case, 8.3 names, links in the folders above); a share path to a local folder still names
/// another folder. Told by the names stored there, not the names in the paths: a listing from
/// before another program changed a name's case still shows the old case. A link is an entry of
/// its own, also one that leads nowhere, and so is another hard link to the same file. Folding case
/// in Rust instead would miss the folder's own rules: to_lowercase pairs the Kelvin sign with 'k',
/// and keeps a word-final 'σ' apart from 'Σ'.
pub(super) fn is_same_entry(path: &Path, other: &Path) -> bool {
  entry_identity(path).is_some_and(|identity| Some(identity) == entry_identity(other))
}

/// Whether `path` names the entry at `entry_path` or something inside it, by the way it is spelled
/// (see `is_same_entry`): through a link to where that entry leads is not inside it.
pub(super) fn is_within_entry(path: &Path, entry_path: &Path) -> bool {
  let Some(entry) = entry_identity(entry_path) else {
    return false;
  };
  path.ancestors().any(|folder| entry_identity(folder).as_ref() == Some(&entry))
}

/// Whether an item other than the one at `source_path` is at `candidate_path` (see
/// `is_same_entry`). symlink_metadata, unlike exists(), finds a link that leads nowhere. A source
/// that is gone clashes with nothing, so the step that needs it reports it gone.
pub(super) fn path_conflicts_with_existing(candidate_path: &Path, source_path: &Path) -> bool {
  if fs::symlink_metadata(candidate_path).is_err() {
    return false;
  }
  entry_identity(source_path).is_some_and(|source| entry_identity(candidate_path) != Some(source))
}

pub(super) fn resolve_non_conflicting_name(
  parent_path: &Path,
  requested_name: &str,
  source_path: &Path,
) -> String {
  let mut candidate_name = requested_name.to_string();
  loop {
    let candidate_path = parent_path.join(&candidate_name);
    if !path_conflicts_with_existing(&candidate_path, source_path) {
      return candidate_name;
    }
    candidate_name = build_next_collision_name(&candidate_name);
  }
}

/// fs::rename replaces an item already at `to`; here one there, even a dangling link, makes the
/// move fail instead. Another hard link to the same file doesn't: NTFS moves onto it, and the name
/// at `from` is gone.
#[cfg(target_os = "windows")]
pub(super) fn move_without_replacing(from: &Path, to: &Path) -> io::Result<()> {
  use std::os::windows::ffi::OsStrExt;
  use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

  let wide = |path: &Path| path.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<u16>>();
  let (from_wide, to_wide) = (wide(from), wide(to));
  // No MOVEFILE_REPLACE_EXISTING, and no MOVEFILE_COPY_ALLOWED: both paths are in one folder.
  if unsafe { MoveFileExW(from_wide.as_ptr(), to_wide.as_ptr(), 0) } == 0 {
    return Err(io::Error::last_os_error());
  }
  Ok(())
}

#[cfg(not(target_os = "windows"))]
pub(super) fn move_without_replacing(from: &Path, to: &Path) -> io::Result<()> {
  // A missing item is reported before a taken name, as MoveFileExW does.
  fs::symlink_metadata(from)?;
  if fs::symlink_metadata(to).is_ok() {
    return Err(io::ErrorKind::AlreadyExists.into());
  }
  fs::rename(from, to)
}

/// symlink_metadata, unlike exists(), finds a link that leads nowhere.
pub(super) fn resolve_non_conflicting_create_name(parent_path: &Path, requested_name: &str) -> String {
  let mut candidate_name = requested_name.to_string();
  loop {
    let candidate_path = parent_path.join(&candidate_name);
    if fs::symlink_metadata(&candidate_path).is_err() {
      return candidate_name;
    }
    candidate_name = build_next_collision_name(&candidate_name);
  }
}
