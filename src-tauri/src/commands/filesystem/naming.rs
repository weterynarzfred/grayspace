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

pub(super) fn path_conflicts_with_existing(candidate_path: &Path, source_canonical_path: &Path) -> bool {
  if !candidate_path.exists() {
    return false;
  }

  match fs::canonicalize(candidate_path) {
    Ok(candidate_canonical_path) => candidate_canonical_path != source_canonical_path,
    Err(_) => true,
  }
}

pub(super) fn resolve_non_conflicting_name(
  parent_path: &Path,
  requested_name: &str,
  source_canonical_path: &Path,
) -> String {
  let mut candidate_name = requested_name.to_string();
  loop {
    let candidate_path = parent_path.join(&candidate_name);
    if !path_conflicts_with_existing(&candidate_path, source_canonical_path) {
      return candidate_name;
    }
    candidate_name = build_next_collision_name(&candidate_name);
  }
}

pub(super) fn resolve_non_conflicting_create_name(parent_path: &Path, requested_name: &str) -> String {
  let mut candidate_name = requested_name.to_string();
  loop {
    let candidate_path = parent_path.join(&candidate_name);
    if !candidate_path.exists() {
      return candidate_name;
    }
    candidate_name = build_next_collision_name(&candidate_name);
  }
}
