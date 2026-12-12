use super::naming::{is_same_entry, is_within_entry, path_conflicts_with_existing, resolve_non_conflicting_create_name};
use merge::{is_folder_merge, merge_copy, merge_move, MergeRecord};
use replace::{free_staging_path, replace_item, Transfer, STAGING_NAME_PREFIX};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, State};

mod history_folders;
mod merge;
mod rename_groups;
mod replace;

pub use history_folders::{recreate_folders, remove_empty_folders};
pub use rename_groups::rename_groups;

const FILESYSTEM_TRANSFER_PROGRESS_EVENT: &str = "filesystem-transfer-progress";
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);
/// The frontend tells it from a failure by these words (`CANCELLED_ERROR`).
pub(super) const TRANSFER_CANCELLED_ERROR: &str = "The transfer was cancelled.";

#[cfg(target_os = "windows")]
const CROSS_DEVICE_ERROR_CODE: i32 = 17;
#[cfg(not(target_os = "windows"))]
const CROSS_DEVICE_ERROR_CODE: i32 = 18;

/// What to do when the destination folder already has an item with the same name.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum ConflictPolicy {
  #[default]
  Fail,
  KeepBoth,
  /// The existing item goes to the Recycle Bin once the new one is ready next to it (see
  /// `replace_item`), except that a folder landing on a folder merges into it (see `merge_copy`
  /// and `merge_move`).
  Replace,
}

#[derive(Default)]
pub struct FilesystemTransferState {
  cancel_flags: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TransferProgressPayload {
  job_id: String,
  bytes_done: u64,
  bytes_total: u64,
  items_done: usize,
  items_total: usize,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPathsResult {
  pub(super) copied_paths: Vec<String>,
  skipped_paths: Vec<String>,
  /// Links the copy could not follow and left out: ones inside the copied folders (see
  /// `cannot_follow`), and dead ends it was given (see `dead_end`).
  left_out_links: Vec<String>,
  /// Why each item that failed did. The copy goes on past them, except past an error that
  /// `ends_batch`, which comes first here. A cancel, which stops it as well, is no error.
  errors: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovePathResult {
  /// Where the item ended up, or None when it already was there.
  destination: Option<String>,
  /// What the move did inside the existing folder it merged into.
  merge: Option<MergeRecord>,
  /// Why the merge stopped part way; what it moved until then is in `merge`.
  error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferConflict {
  path: String,
  /// Both are folders, so Replace merges them.
  merges_folders: bool,
}

/// Byte and item counters for one command call, emitted as throttled progress events when the
/// call belongs to a job. Long copies check `cancelled` between files and inside large files.
pub(super) struct TransferProgress {
  emitter: Option<(tauri::Window, String)>,
  cancelled: Arc<AtomicBool>,
  bytes_done: u64,
  bytes_total: u64,
  items_done: usize,
  items_total: usize,
  last_emit: Instant,
  /// The links a copy left out (see `copy_path_recursive` and `import_paths_core`).
  left_out_links: Vec<String>,
}

impl TransferProgress {
  pub(super) fn silent() -> Self {
    Self {
      emitter: None,
      cancelled: Arc::new(AtomicBool::new(false)),
      bytes_done: 0,
      bytes_total: 0,
      items_done: 0,
      items_total: 0,
      last_emit: Instant::now(),
      left_out_links: Vec::new(),
    }
  }

  fn is_cancelled(&self) -> bool {
    self.cancelled.load(Ordering::Relaxed)
  }

  fn check_cancelled(&self) -> Result<(), String> {
    if self.is_cancelled() {
      Err(TRANSFER_CANCELLED_ERROR.to_string())
    } else {
      Ok(())
    }
  }

  fn add_bytes(&mut self, bytes: u64) {
    self.bytes_done += bytes;
    self.emit(false);
  }

  fn finish_item(&mut self) {
    self.items_done += 1;
    self.emit(true);
  }

  fn emit(&mut self, force: bool) {
    let Some((window, job_id)) = &self.emitter else {
      return;
    };
    if !force && self.last_emit.elapsed() < PROGRESS_EMIT_INTERVAL {
      return;
    }
    self.last_emit = Instant::now();
    let _ = window.emit(FILESYSTEM_TRANSFER_PROGRESS_EVENT, TransferProgressPayload {
      job_id: job_id.clone(),
      bytes_done: self.bytes_done,
      bytes_total: self.bytes_total,
      items_done: self.items_done,
      items_total: self.items_total,
    });
  }
}

fn start_job_progress(
  window: tauri::Window,
  state: &FilesystemTransferState,
  job_id: Option<String>,
  items_total: usize,
) -> TransferProgress {
  let mut progress = TransferProgress::silent();
  progress.items_total = items_total;
  if let Some(job_id) = job_id {
    if let Ok(mut cancel_flags) = state.cancel_flags.lock() {
      cancel_flags.insert(job_id.clone(), progress.cancelled.clone());
    }
    progress.emitter = Some((window, job_id));
  }
  progress
}

fn finish_job(state: &FilesystemTransferState, progress: &TransferProgress) {
  let Some((_, job_id)) = &progress.emitter else {
    return;
  };
  if let Ok(mut cancel_flags) = state.cancel_flags.lock() {
    cancel_flags.remove(job_id);
  }
}

fn is_cross_device_error(error: &std::io::Error) -> bool {
  matches!(error.raw_os_error(), Some(code) if code == CROSS_DEVICE_ERROR_CODE)
}

/// An error with the path of its item, so a failure deep inside a big transfer says where it was.
pub(super) fn path_error(path: &Path, error: impl std::fmt::Display) -> String {
  format!("'{}': {error}", path.display())
}

/// A folder that is not a link (symlink, junction).
fn is_real_dir(path: &Path) -> bool {
  fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
}

/// A symlink or junction, also one that leads nowhere.
fn is_link(path: &Path) -> bool {
  fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_symlink())
}

fn remove_path(path: &Path) -> Result<(), String> {
  if path.is_dir() {
    fs::remove_dir_all(path).map_err(|error| path_error(path, error))
  } else {
    fs::remove_file(path).map_err(|error| path_error(path, error))
  }
}

/// The bytes a copy of `path` to `destination_path` writes. Only a merge (`merging`) writes into
/// what is there already. Below any other copy nothing is there yet, so only a link makes the count
/// look there (see `links_into_the_copy`): a look per folder would take a round trip each on a
/// network drive.
fn measure_bytes(path: &Path, destination_path: &Path, merging: bool) -> u64 {
  if !path.is_dir() {
    return fs::metadata(path).map(|metadata| metadata.len()).unwrap_or(0);
  }
  // A copy leaves such a link out and a move refuses it. Followed, two links in one folder that
  // lead back would count about 2^32 paths.
  if cannot_follow(path, destination_path) {
    return 0;
  }
  // A merge merges a folder into a real folder of its name, and copies one that takes the place of
  // a file or link beside it first (see `replace_item`), so what it holds is written there, not
  // through a link it replaces.
  let there = if merging { fs::symlink_metadata(destination_path).ok() } else { None };
  let (written_path, merging) = match there {
    Some(metadata) if metadata.is_dir() => (destination_path.to_path_buf(), true),
    Some(_) => (free_staging_path(destination_path), false),
    None => (destination_path.to_path_buf(), false),
  };
  fs::read_dir(path)
    .map(|read_dir| {
      let measure = |entry: fs::DirEntry| measure_bytes(&entry.path(), &written_path.join(entry.file_name()), merging);
      read_dir.flatten().map(measure).sum()
    })
    .unwrap_or(0)
}

/// The bytes a copy of `source_path` into `destination_dir_path` writes. Where it writes decides
/// which links it leaves out: a merge writes into the folder of its name, any other copy a new
/// item (under a free name for Keep both, staged beside the old item for Replace).
fn measure_copy(source_path: &Path, destination_dir_path: &Path, policy: ConflictPolicy) -> u64 {
  match resolve_destination(source_path, destination_dir_path, None, policy, true) {
    Ok(Destination::Free(path)) => measure_bytes(source_path, &path, false),
    Ok(Destination::Merge(path)) => measure_bytes(source_path, &path, true),
    Ok(Destination::Replace(path)) => measure_bytes(source_path, &free_staging_path(&path), false),
    Ok(Destination::AlreadyThere) | Err(_) => 0,
  }
}

#[cfg(target_os = "windows")]
fn copy_file_with_progress(
  source_path: &Path,
  destination_path: &Path,
  progress: &mut TransferProgress,
) -> Result<(), String> {
  use std::os::windows::ffi::OsStrExt;
  use windows_sys::Win32::Foundation::HANDLE;
  use windows_sys::Win32::Storage::FileSystem::{
    CopyFileExW, COPY_FILE_FAIL_IF_EXISTS, PROGRESS_CANCEL, PROGRESS_CONTINUE,
  };

  struct CopyState<'a> {
    progress: &'a mut TransferProgress,
    reported_bytes: u64,
  }

  unsafe extern "system" fn on_copy_progress(
    _total_file_size: i64,
    total_bytes_transferred: i64,
    _stream_size: i64,
    _stream_bytes_transferred: i64,
    _stream_number: u32,
    _callback_reason: u32,
    _source_file: HANDLE,
    _destination_file: HANDLE,
    data: *const std::ffi::c_void,
  ) -> u32 {
    let state = unsafe { &mut *(data as *mut CopyState) };
    let transferred = total_bytes_transferred as u64;
    state.progress.add_bytes(transferred.saturating_sub(state.reported_bytes));
    state.reported_bytes = transferred;
    if state.progress.is_cancelled() { PROGRESS_CANCEL } else { PROGRESS_CONTINUE }
  }

  // Canonicalized (verbatim) paths lift the 260-character limit, like std's own fs::copy.
  let source_verbatim = fs::canonicalize(source_path).map_err(|error| path_error(source_path, error))?;
  let destination_verbatim = match (destination_path.parent(), destination_path.file_name()) {
    (Some(parent), Some(name)) => fs::canonicalize(parent).map_err(|error| path_error(parent, error))?.join(name),
    _ => destination_path.to_path_buf(),
  };
  let wide = |path: &Path| path.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<u16>>();
  let (source_wide, destination_wide) = (wide(&source_verbatim), wide(&destination_verbatim));
  let mut state = CopyState { progress, reported_bytes: 0 };
  // Copies attributes and timestamps like Explorer; a cancelled copy deletes the partial file.
  let copied = unsafe {
    CopyFileExW(
      source_wide.as_ptr(),
      destination_wide.as_ptr(),
      Some(on_copy_progress),
      &mut state as *mut CopyState as *const std::ffi::c_void,
      std::ptr::null_mut(),
      COPY_FILE_FAIL_IF_EXISTS,
    )
  };
  if copied != 0 {
    return Ok(());
  }
  state.progress.check_cancelled()?;
  Err(path_error(source_path, std::io::Error::last_os_error()))
}

#[cfg(not(target_os = "windows"))]
fn copy_file_with_progress(
  source_path: &Path,
  destination_path: &Path,
  progress: &mut TransferProgress,
) -> Result<(), String> {
  let copied_bytes = fs::copy(source_path, destination_path).map_err(|error| path_error(source_path, error))?;
  progress.add_bytes(copied_bytes);
  Ok(())
}

/// Copies a link to a folder as the folder it leads to, as Explorer copies the item it is given,
/// except one that would copy the copy into itself or a folder into itself. Explorer makes a link
/// inside a folder an empty folder; this copies what it leads to as well, but leaves out a link it
/// can't follow (see `cannot_follow`) and lists it in `progress.left_out_links`. A move across
/// drives (`is_copy` false) fails on such a link instead, as it removes the source once copied, and
/// the link with it; nor can it take a dead end it is given (see `dead_end`), as it makes no links.
/// A copy leaves that one out before it starts (see `import_paths_core`).
pub(super) fn copy_path_recursive(
  source_path: &Path,
  destination_path: &Path,
  is_copy: bool,
  progress: &mut TransferProgress,
) -> Result<(), String> {
  progress.check_cancelled()?;
  if !source_path.is_dir() {
    return copy_file_with_progress(source_path, destination_path, progress)
      .map_err(|error| dead_end_error(source_path, is_copy).unwrap_or(error));
  }
  if links_into_the_copy(source_path, destination_path) {
    return Err(link_error(source_path, is_copy, "it leads to a folder that holds the copy."));
  }
  if loops_back(source_path) {
    return Err(link_error(source_path, is_copy, "it leads back to a folder that holds it."));
  }

  // Names the source, as for a file: the destination may be a staging name (see `ends_batch`).
  fs::create_dir(destination_path).map_err(|error| path_error(source_path, error))?;
  let read_dir = fs::read_dir(source_path)
    .map_err(|error| dead_end_error(source_path, is_copy).unwrap_or_else(|| path_error(source_path, error)))?;
  for entry in read_dir {
    let source_entry = entry.map_err(|error| path_error(source_path, error))?;
    let (child_path, child_destination_path) = (source_entry.path(), destination_path.join(source_entry.file_name()));
    if is_copy && cannot_follow(&child_path, &child_destination_path) {
      progress.left_out_links.push(child_path.to_string_lossy().to_string());
      continue;
    }
    copy_path_recursive(&child_path, &child_destination_path, is_copy, progress)?;
  }
  Ok(())
}

/// A link a copy can't follow: a dead end (see `dead_end`), one to a folder that holds the copy, or
/// one back to a folder that holds the link.
pub(super) fn cannot_follow(source_path: &Path, destination_path: &Path) -> bool {
  // Asked first, so an item that is no link takes one look.
  is_link(source_path)
    && (dead_end(source_path).is_some()
      || links_into_the_copy(source_path, destination_path)
      || loops_back(source_path))
}

/// Whether the link at `path` is a dead end: it leads nowhere ("can't be reached"), or to a folder
/// that "can't be listed through it", as Windows makes its compatibility junctions, like
/// Documents\My Music, by denying the listing on the link itself. None for anything else.
fn dead_end(path: &Path) -> Option<&'static str> {
  if !is_link(path) {
    return None;
  }
  match fs::metadata(path) {
    Err(_) => Some("can't be reached"),
    Ok(target) if target.is_dir() && fs::read_dir(path).is_err() => Some("can't be listed through it"),
    Ok(_) => None,
  }
}

/// Why a transfer refuses the link at `path`. A move copies only across drives.
fn link_error(path: &Path, is_copy: bool, reason: &str) -> String {
  if is_copy {
    format!("Cannot copy the link '{}': {reason}", path.display())
  } else {
    format!("Cannot move the link '{}' to another drive: {reason}", path.display())
  }
}

/// The error for a dead end (see `dead_end`) that names where it leads, or None for any other item.
/// Asked only once copying the item failed, so the items copied take no extra look, which would
/// take a round trip each on a network drive.
fn dead_end_error(path: &Path, is_copy: bool) -> Option<String> {
  let why = dead_end(path)?;
  // A relative target is taken from the link's folder; on Windows, absolute drops the '..' in it.
  let target = std::path::absolute(path.with_file_name(fs::read_link(path).ok()?)).ok()?;
  Some(link_error(path, is_copy, &format!("it leads to '{}', which {why}.", target.display())))
}

/// A link to a folder that holds the folder being written: copying it would copy the copy again
/// inside itself, without end. A merge writes into the destination folder itself, so there a link
/// to that very folder, or into it, counts too: merged, it would put items in the place of
/// themselves, or read what it has just written.
fn links_into_the_copy(source_path: &Path, destination_path: &Path) -> bool {
  // A link to a file is copied as the file; in the place of a folder, a merge refuses it (see
  // `replace_child`).
  if !is_link(source_path) || !source_path.is_dir() {
    return false;
  }
  let Ok(target) = fs::canonicalize(source_path) else {
    return false;
  };
  if is_real_dir(destination_path) {
    return fs::canonicalize(destination_path).is_ok_and(|dir| dir.starts_with(&target) || target.starts_with(&dir));
  }
  // While the bytes to copy are counted, the folder being written isn't there yet: the nearest
  // folder above it that is decides.
  destination_path
    .parent()
    .and_then(|dir| dir.ancestors().find_map(|folder| fs::canonicalize(folder).ok()))
    .is_some_and(|dir| dir.starts_with(&target))
}

/// A link to a folder that holds it, as reached through the links before it: copying it would
/// copy that folder again inside itself, until Windows' limit on links in one path. Each folder on
/// the way is resolved, since the path as reached names a folder a link led to by the link's name.
fn loops_back(path: &Path) -> bool {
  if !is_link(path) {
    return false;
  }
  let Ok(target) = fs::canonicalize(path) else {
    return false;
  };
  path.ancestors().skip(1).any(|folder| fs::canonicalize(folder).is_ok_and(|folder| folder.starts_with(&target)))
}

/// A folder can't go into itself or what it holds. Nor can a link to one: moved into a folder reached
/// through it, the link would land where it leads, and the path given back would name nothing.
/// Telling such a path from another way there would take resolving it link by link, drive mappings
/// included.
fn validate_transfer(source_path: &Path, destination_dir_path: &Path, verb: &str) -> Result<(), String> {
  // symlink_metadata, unlike exists(), finds a link that leads nowhere. Its error tells a network
  // drive that went off from an item that is gone.
  fs::symlink_metadata(source_path).map_err(|error| path_error(source_path, error))?;
  if !destination_dir_path.is_dir() {
    return Err("The destination must be an existing folder.".to_string());
  }
  // Only a folder, or a link to one, can hold the destination; a link that leads nowhere holds nothing.
  if !source_path.is_dir() {
    return Ok(());
  }

  let source_canonical = fs::canonicalize(source_path).map_err(|error| path_error(source_path, error))?;
  let destination_canonical =
    fs::canonicalize(destination_dir_path).map_err(|error| path_error(destination_dir_path, error))?;
  if source_canonical == destination_canonical {
    return Err(format!("Cannot {verb} '{}' into itself.", source_path.display()));
  }
  if destination_canonical.starts_with(&source_canonical) {
    return Err(format!("Cannot {verb} '{}' into a folder inside it.", source_path.display()));
  }
  Ok(())
}

fn already_exists_error(destination_path: &Path) -> String {
  format!(
    "An item named '{}' already exists in the destination folder.",
    destination_path.file_name().unwrap_or_default().to_string_lossy()
  )
}

enum Destination {
  /// Nothing is there.
  Free(PathBuf),
  /// An existing item that the source takes the place of (see `replace_item`).
  Replace(PathBuf),
  /// An existing folder that the source folder merges into.
  Merge(PathBuf),
  /// A move found the item already there.
  AlreadyThere,
}

/// Where the item should land, under `target_name` or else its own name. Copying an item into its
/// own folder always keeps both.
fn resolve_destination(
  source_path: &Path,
  destination_dir_path: &Path,
  target_name: Option<&str>,
  policy: ConflictPolicy,
  is_copy: bool,
) -> Result<Destination, String> {
  let name = target_name
    .map(OsStr::new)
    .or_else(|| source_path.file_name())
    .ok_or_else(|| format!("Cannot determine the item name for '{}'.", source_path.display()))?;
  let destination_path = destination_dir_path.join(name);
  // symlink_metadata, unlike exists(), finds a link that leads nowhere, which a move would replace
  // and a copy write through.
  if fs::symlink_metadata(&destination_path).is_err() {
    return Ok(Destination::Free(destination_path));
  }

  // A link there, also one to the source, is an item of its own.
  let is_same_item = is_same_entry(&destination_path, source_path);
  let effective_policy = if is_same_item && is_copy { ConflictPolicy::KeepBoth } else { policy };
  if is_same_item && !is_copy {
    return Ok(Destination::AlreadyThere);
  }

  match effective_policy {
    ConflictPolicy::Fail => Err(already_exists_error(&destination_path)),
    ConflictPolicy::KeepBoth => Ok(Destination::Free(destination_dir_path.join(
      resolve_non_conflicting_create_name(destination_dir_path, &name.to_string_lossy()),
    ))),
    ConflictPolicy::Replace => {
      // Moved into the place of an item it leads to, or through, a link would lead to itself; copied,
      // it would replace the item with a copy of itself or of something inside it, as unlikely meant.
      if leads_through(source_path, &destination_path) {
        return Err(format!("Cannot replace '{}' with a link to it.", destination_path.display()));
      }
      let merges = is_folder_merge(source_path, &destination_path);
      if reaches_source(source_path, &destination_path, merges) {
        return Err(format!(
          "Cannot replace or merge into '{}' because it holds '{}'.",
          destination_path.display(),
          source_path.display()
        ));
      }
      Ok(if merges { Destination::Merge(destination_path) } else { Destination::Replace(destination_path) })
    }
  }
}

/// Whether the link at `source_path` leads to the item at `destination_path` or into it, at once or
/// through the links its target leads on to, followed one at a time and kept as each link spells its
/// target: canonical paths can't tell a link to that item from a link to where that item leads,
/// which may take its place. A link among the folders a target names isn't followed.
fn leads_through(source_path: &Path, destination_path: &Path) -> bool {
  let mut hop = source_path.to_path_buf();
  // Windows gives up on a path after 63 reparse points, so no longer chain leads anywhere.
  for _ in 0..63 {
    let Ok(target) = fs::read_link(&hop) else {
      return false;
    };
    // A relative target is taken from the link's folder.
    hop = hop.with_file_name(target);
    if is_within_entry(&hop, destination_path) {
      return true;
    }
  }
  false
}

/// Whether replacing or merging into `destination_path` reaches the source inside it, as moving
/// X\X onto X does. A real folder that holds the source is not replaced, as a copy would send the
/// source to the Recycle Bin with it; a link to it is, which leaves what the link leads to alone.
/// A merge only goes into the folder between the two through the source's child of that name, so
/// without one (a plain flatten) it never reaches the source.
fn reaches_source(source_path: &Path, destination_path: &Path, merges: bool) -> bool {
  let (Ok(source), Ok(destination)) = (fs::canonicalize(source_path), fs::canonicalize(destination_path)) else {
    return false;
  };
  let Ok(inside) = source.strip_prefix(&destination) else {
    return false;
  };
  if !merges {
    // A link may be replaced, unless the source is reached through it: once the link is gone, the
    // source path would name something inside the new item.
    return is_real_dir(destination_path) || source_path.starts_with(destination_path);
  }
  inside.components().next().is_some_and(|between| fs::symlink_metadata(source_path.join(between)).is_ok())
}

/// Renames when possible; across drives it copies with progress (see `copy_across_devices`). The
/// item keeps its name unless `target_name` gives another: undo and redo put an item that Keep
/// both renamed back under the name it had. A merge that an error or a cancel stops part way still
/// returns what it moved, so that much can be undone, and why it stopped.
pub(super) fn move_item(
  source_path: &Path,
  destination_dir_path: &Path,
  target_name: Option<&str>,
  policy: ConflictPolicy,
  progress: &mut TransferProgress,
) -> Result<MovePathResult, String> {
  validate_transfer(source_path, destination_dir_path, "move")?;
  let destination = resolve_destination(source_path, destination_dir_path, target_name, policy, false)?;
  let (destination_path, merge, error) = match destination {
    Destination::AlreadyThere => return Ok(MovePathResult { destination: None, merge: None, error: None }),
    Destination::Free(destination_path) => {
      move_whole(source_path, &destination_path, rename_or_copy, progress)?;
      (destination_path, None, None)
    }
    Destination::Replace(destination_path) => {
      replace_item(source_path, &destination_path, Transfer::Move(rename_or_copy), progress)?;
      (destination_path, None, None)
    }
    Destination::Merge(destination_path) => {
      let mut record = MergeRecord::default();
      let error = merge_move(source_path, &destination_path, rename_or_copy, progress, &mut record).err();
      (destination_path, Some(record), error)
    }
  };
  Ok(MovePathResult { destination: Some(destination_path.to_string_lossy().to_string()), merge, error })
}

/// How a move first gets an item to a free path. Returns true when it copied the item, which
/// leaves the source for the caller to remove once the copy is in place.
pub(super) type MoveStep = fn(&Path, &Path, &mut TransferProgress) -> Result<bool, String>;

/// The `MoveStep` of every move: a rename, or across drives a copy.
pub(super) fn rename_or_copy(
  source_path: &Path,
  destination_path: &Path,
  progress: &mut TransferProgress,
) -> Result<bool, String> {
  match fs::rename(source_path, destination_path) {
    Ok(()) => Ok(false),
    Err(rename_error) if is_cross_device_error(&rename_error) => {
      copy_across_devices(source_path, destination_path, progress)
    }
    Err(rename_error) => Err(path_error(source_path, rename_error)),
  }
}

/// The `MoveStep` across drives; tests also use it to run that path on one drive.
pub(super) fn copy_across_devices(
  source_path: &Path,
  destination_path: &Path,
  progress: &mut TransferProgress,
) -> Result<bool, String> {
  progress.bytes_total += measure_bytes(source_path, destination_path, false);
  copy_to_free_path(source_path, destination_path, false, progress)?;
  Ok(true)
}

/// The destination must be free, so cleaning up after a failed or cancelled copy only removes what
/// this copy created.
fn copy_to_free_path(
  source_path: &Path,
  destination_path: &Path,
  is_copy: bool,
  progress: &mut TransferProgress,
) -> Result<(), String> {
  if fs::symlink_metadata(destination_path).is_ok() {
    return Err(already_exists_error(destination_path));
  }
  let left_out_before = progress.left_out_links.len();
  if let Err(copy_error) = copy_path_recursive(source_path, destination_path, is_copy, progress) {
    // What it left out goes with it, unless it stays.
    if remove_path(destination_path).is_ok() {
      progress.left_out_links.truncate(left_out_before);
    }
    return Err(copy_error);
  }
  Ok(())
}

/// Moves an item to a free path; across drives the source goes once the copy is finished.
fn move_whole(
  source_path: &Path,
  destination_path: &Path,
  move_step: MoveStep,
  progress: &mut TransferProgress,
) -> Result<(), String> {
  if move_step(source_path, destination_path, progress)? {
    remove_copied_source(source_path)?;
  }
  Ok(())
}

/// Removes the source of a move across drives, whose copy is in place by now.
fn remove_copied_source(source_path: &Path) -> Result<(), String> {
  remove_path(source_path).map_err(|error| format!("Copied, but the original could not be fully removed: {error}"))
}

/// A copy that fails inside a folder keeps what it copied until then, and its error names only what
/// it stopped at, as if nothing else were missing.
fn cut_short_error(source_path: &Path, destination_path: &Path, error: String) -> String {
  if destination_path.is_dir() {
    format!("'{}' was not copied in full: {error}", source_path.display())
  } else {
    error
  }
}

pub(super) fn copy_item(
  source_path: &Path,
  destination_dir_path: &Path,
  policy: ConflictPolicy,
  progress: &mut TransferProgress,
) -> Result<Option<PathBuf>, String> {
  validate_transfer(source_path, destination_dir_path, "copy")?;
  let destination_path = match resolve_destination(source_path, destination_dir_path, None, policy, true)? {
    Destination::AlreadyThere => return Ok(None),
    Destination::Free(destination_path) => {
      copy_path_recursive(source_path, &destination_path, true, progress)
        .map_err(|error| cut_short_error(source_path, &destination_path, error))?;
      destination_path
    }
    Destination::Replace(destination_path) => {
      replace_item(source_path, &destination_path, Transfer::Copy, progress)?;
      destination_path
    }
    Destination::Merge(destination_path) => {
      merge_copy(source_path, &destination_path, progress)
        .map_err(|error| cut_short_error(source_path, &destination_path, error))?;
      destination_path
    }
  };
  Ok(Some(destination_path))
}

/// Runs off the main thread, as network drives can take a while, and for a copy this follows each
/// link whose name is taken, wherever it leads.
#[tauri::command]
pub async fn filesystem_transfer_conflicts(
  sources: Vec<String>,
  destination_dir: String,
  is_copy: bool,
) -> Result<Vec<TransferConflict>, String> {
  tauri::async_runtime::spawn_blocking(move || transfer_conflicts(sources, destination_dir, is_copy))
    .await
    .map_err(|error| error.to_string())
}

/// Source paths whose name is already taken in the destination folder (see
/// `path_conflicts_with_existing`). Copies into the item's own folder and moves to where the item
/// already is are not conflicts, nor are dead ends that a copy leaves out (see `import_paths_core`).
fn transfer_conflicts(sources: Vec<String>, destination_dir: String, is_copy: bool) -> Vec<TransferConflict> {
  let destination_dir_path = PathBuf::from(destination_dir);
  sources
    .into_iter()
    .filter_map(|source| {
      let source_path = Path::new(&source);
      let destination_path = destination_dir_path.join(source_path.file_name()?);
      let is_conflict = path_conflicts_with_existing(&destination_path, source_path)
        && !(is_copy && dead_end(source_path).is_some());
      let merges_folders = is_folder_merge(source_path, &destination_path);
      is_conflict.then(|| TransferConflict { path: source, merges_folders })
    })
    .collect()
}

#[tauri::command]
pub fn filesystem_transfer_cancel(state: State<FilesystemTransferState>, job_id: String) {
  if let Some(cancelled) = state.cancel_flags.lock().ok().and_then(|flags| flags.get(&job_id).cloned()) {
    cancelled.store(true, Ordering::Relaxed);
  }
}

#[tauri::command]
pub async fn move_path(
  window: tauri::Window,
  state: State<'_, FilesystemTransferState>,
  source: String,
  destination_dir: String,
  target_name: Option<String>,
  job_id: Option<String>,
  conflict_policy: Option<ConflictPolicy>,
) -> Result<MovePathResult, String> {
  let mut progress = start_job_progress(window, &state, job_id, 1);
  let (result, progress) = tauri::async_runtime::spawn_blocking(move || {
    let result = move_item(
      Path::new(&source),
      Path::new(&destination_dir),
      target_name.as_deref(),
      conflict_policy.unwrap_or_default(),
      &mut progress,
    );
    progress.finish_item();
    (result, progress)
  })
  .await
  .map_err(|error| error.to_string())?;
  finish_job(&state, &progress);
  result
}

#[tauri::command]
pub async fn import_paths(
  window: tauri::Window,
  state: State<'_, FilesystemTransferState>,
  paths: Vec<String>,
  destination_dir: String,
  job_id: Option<String>,
  conflict_policy: Option<ConflictPolicy>,
) -> Result<ImportPathsResult, String> {
  let mut progress = start_job_progress(window, &state, job_id, paths.len());
  let (result, progress) = tauri::async_runtime::spawn_blocking(move || {
    let result = import_paths_core(&paths, Path::new(&destination_dir), conflict_policy.unwrap_or_default(), &mut progress);
    (result, progress)
  })
  .await
  .map_err(|error| error.to_string())?;
  finish_job(&state, &progress);
  result
}

/// Whether an item's error ends its whole batch: after a Replace that could not finish, another new
/// item could stay under a staging name, and after a folder that met a full disk (112), each folder
/// would be copied part way too. A file that doesn't fit leaves nothing, and others may fit: FAT32
/// gives the same error for any file of 4 GB or more. The frontend ends a batch of moves by the same
/// rule (`endsBatch`).
fn ends_batch(source_path: &Path, error: &str) -> bool {
  error.contains(STAGING_NAME_PREFIX) || (source_path.is_dir() && error.ends_with("(os error 112)"))
}

pub(super) fn import_paths_core(
  paths: &[String],
  destination_dir_path: &Path,
  policy: ConflictPolicy,
  progress: &mut TransferProgress,
) -> Result<ImportPathsResult, String> {
  if paths.is_empty() {
    return Err("No paths were provided for import.".to_string());
  }
  if !destination_dir_path.is_dir() {
    return Err("The destination must be an existing folder.".to_string());
  }
  // Every item given is looked at here and again below, and a look can wait out a network drive, so a
  // cancel stops both.
  let item_bytes: Vec<u64> = paths
    .iter()
    .map(|path| if progress.is_cancelled() { 0 } else { measure_copy(Path::new(path), destination_dir_path, policy) })
    .collect();
  progress.bytes_total = item_bytes.iter().sum();
  progress.emit(true);

  let mut result = ImportPathsResult::default();
  for (source, bytes) in paths.iter().zip(item_bytes) {
    // Not left to copy_item, which a dead end never reaches.
    if progress.is_cancelled() {
      break;
    }
    let source_path = Path::new(source);
    let bytes_before = progress.bytes_done;
    // Left out as one inside a copied folder is, and before anything happens at the destination,
    // where Replace would send the item of its name to the Recycle Bin with nothing in its place.
    if dead_end(source_path).is_some() {
      progress.left_out_links.push(source.clone());
    } else {
      match copy_item(source_path, destination_dir_path, policy, progress) {
        Ok(Some(destination_path)) => result.copied_paths.push(destination_path.to_string_lossy().to_string()),
        Ok(None) => result.skipped_paths.push(source.clone()),
        // The cancel's own error: alone for a file, at the end of a `cut_short_error` for a folder.
        Err(error) if error.ends_with(TRANSFER_CANCELLED_ERROR) => break,
        Err(error) if ends_batch(source_path, &error) => {
          result.errors.insert(0, error);
          break;
        }
        Err(error) => {
          result.errors.push(error);
          // What it didn't copy is no longer to come, or the items after it would end short of 100%.
          progress.bytes_total -= bytes.saturating_sub(progress.bytes_done - bytes_before);
        }
      }
    }
    progress.finish_item();
  }
  result.left_out_links = std::mem::take(&mut progress.left_out_links);
  Ok(result)
}

/// Sends the items to the Recycle Bin; runs off the main thread so big folders don't freeze the UI.
#[tauri::command]
pub async fn delete_paths(paths: Vec<String>) -> Result<(), String> {
  tauri::async_runtime::spawn_blocking(move || delete_paths_core(paths))
    .await
    .map_err(|error| error.to_string())?
}

pub(super) fn delete_paths_core(paths: Vec<String>) -> Result<(), String> {
  let normalized_paths: Vec<PathBuf> = paths
    .into_iter()
    .filter_map(|path| (!path.trim().is_empty()).then_some(PathBuf::from(path)))
    .collect();

  if normalized_paths.is_empty() {
    return Err("No paths were provided for deletion.".to_string());
  }

  for path in normalized_paths {
    // A queued delete can run after an earlier operation moved or deleted some of its items.
    // symlink_metadata, unlike exists(), does not follow links, so a dangling link is still trashed.
    if fs::symlink_metadata(&path).is_err() {
      continue;
    }
    trash::delete(&path).map_err(|error| error.to_string())?;
  }

  Ok(())
}

#[cfg(test)]
mod tests;
