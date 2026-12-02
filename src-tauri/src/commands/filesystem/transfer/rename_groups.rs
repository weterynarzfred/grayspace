use super::super::naming::invalid_name_reason;
use super::super::watcher::{
  remap_path_prefix, resume_watchers, retry_while_handles_close, suspend_watchers, FilesystemWatchState,
};
use super::{finish_job, start_job_progress, FilesystemTransferState, TransferProgress};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Manager, State};

/// Renames go through names with this prefix: a change of case here, a cycle in the planner.
/// take_back looks for it to name an item it could not move back, which also keeps the group from
/// being offered again.
const TEMPORARY_NAME_PREFIX: &str = "~grayspace-rename-";

/// Gives the item at `path` the name `new_name`, in the same folder.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameStep {
  path: String,
  new_name: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum GroupOutcome {
  Done,
  Failed(Failure),
  /// Not started: the batch was cancelled, or an undo or redo stopped at an earlier group.
  Skipped,
}

/// The first failing step's error, and any item that stays under a temporary name because it
/// could not be moved back. `can_retry` is false when running the group again can't work: the step
/// itself is invalid, an item or its folder is gone, or an item stays under a temporary name, so a
/// path in the group may now lead to another item.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
  error: String,
  can_retry: bool,
}

/// Runs groups of renames in order, each group inside one folder, its steps in order. A group is
/// all or nothing, and nothing is ever overwritten. `replay` is set for undo and redo: they give
/// back names the items had, so the name check is skipped (another program may have made a name
/// the rules refuse), and they stop at the first failed group, so what was done is a prefix that
/// the history entry can be split at.
#[tauri::command]
pub async fn rename_groups(
  window: tauri::Window,
  state: State<'_, FilesystemTransferState>,
  groups: Vec<Vec<RenameStep>>,
  job_id: Option<String>,
  replay: bool,
) -> Result<Vec<GroupOutcome>, String> {
  let app_handle = window.app_handle().clone();
  let mut progress = start_job_progress(window, &state, job_id, groups.len());
  let (outcomes, progress) = tauri::async_runtime::spawn_blocking(move || {
    let outcomes = rename_groups_with_watchers_paused(&app_handle, &groups, replay, &mut progress);
    progress.emit(true);
    (outcomes, progress)
  })
  .await
  .map_err(|error| error.to_string())?;
  finish_job(&state, &progress);
  outcomes
}

/// Afterwards each paused watch watches again where its folder ended up, with one event for the
/// changes it missed.
fn rename_groups_with_watchers_paused(
  app_handle: &tauri::AppHandle,
  groups: &[Vec<RenameStep>],
  replay: bool,
  progress: &mut TransferProgress,
) -> Result<Vec<GroupOutcome>, String> {
  let watch_state = app_handle.state::<FilesystemWatchState>();
  let suspended_keys = suspend_watchers(&watch_state, affects_watch_on(groups))?;
  let (outcomes, moves) = rename_groups_core(groups, replay, progress);
  resume_watchers(
    &watch_state,
    app_handle,
    &suspended_keys,
    |watched| path_after_moves(watched, &moves),
    true,
  );
  Ok(outcomes)
}

/// Whether a watch on a folder has to pause while the groups run: one on a folder the steps rename
/// in, so its pane doesn't relist half way through, or one on or inside an item they rename, whose
/// open handle would make that fail (see `suspend_watchers`). A watch's path never goes through a
/// file or a link, so only real folders match the second test. Folders are taken as they are
/// before the batch.
fn affects_watch_on(groups: &[Vec<RenameStep>]) -> impl Fn(&Path) -> bool {
  let mut canonical_folders: HashMap<&Path, Option<PathBuf>> = HashMap::new();
  let mut renamed = HashSet::new();
  for path in groups.iter().flatten().map(|step| Path::new(&step.path)) {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
      continue;
    };
    if let Some(folder) = canonical_folders.entry(parent).or_insert_with(|| canonical_folder(parent).ok()) {
      renamed.insert(folder.join(name));
    }
  }
  let folders: HashSet<PathBuf> = canonical_folders.into_values().flatten().collect();
  move |watched: &Path| {
    folders.contains(watched) || watched.ancestors().any(|ancestor| renamed.contains(ancestor))
  }
}

/// Runs the groups in order and returns the outcome of each, with the moves of the groups that
/// were done, in the order they were made.
fn rename_groups_core(
  groups: &[Vec<RenameStep>],
  replay: bool,
  progress: &mut TransferProgress,
) -> (Vec<GroupOutcome>, Vec<(PathBuf, PathBuf)>) {
  let mut outcomes = Vec::with_capacity(groups.len());
  let mut moves = Vec::new();
  let mut has_failed = false;
  for group in groups {
    let outcome = if progress.is_cancelled() || (replay && has_failed) {
      GroupOutcome::Skipped
    } else {
      match rename_group(group, !replay) {
        Ok(group_moves) => {
          moves.extend(group_moves);
          GroupOutcome::Done
        }
        Err(failure) => {
          has_failed = true;
          GroupOutcome::Failed(failure)
        }
      }
    };
    outcomes.push(outcome);
    progress.items_done += 1;
    progress.emit(false);
  }
  (outcomes, moves)
}

/// At the first error the moves made so far are taken back.
fn rename_group(group: &[RenameStep], check_names: bool) -> Result<Vec<(PathBuf, PathBuf)>, Failure> {
  let mut moves = Vec::new();
  for step in group {
    if let Err(failure) = rename_step(step, check_names, &mut moves) {
      let left_behind = take_back(&moves);
      return Err(Failure {
        can_retry: failure.can_retry && left_behind.is_empty(),
        error: failure.error + &left_behind,
      });
    }
  }
  Ok(moves)
}

/// Moves the items back, last move first. Returns a note naming each item that stays under a
/// temporary name, so it can be found: one still there, or one whose folder can't be checked.
fn take_back(moves: &[(PathBuf, PathBuf)]) -> String {
  for (from, to) in moves.iter().rev() {
    let _ = retry_while_handles_close(|| move_without_replacing(to, from));
  }
  moves
    .iter()
    .map(|(_, to)| to)
    .filter(|to| is_temporary(to) && !matches!(fs::symlink_metadata(to), Err(error) if is_gone(&error, to)))
    .map(|to| format!(" '{}' was left in the folder.", to.file_name().unwrap_or_default().to_string_lossy()))
    .collect()
}

/// Renames one item in its folder, adding each move to `moves` once it is made. The move itself
/// reports a missing item, and it moves a link rather than what the link points to, so a dangling
/// link renames too.
fn rename_step(
  step: &RenameStep,
  check_name: bool,
  moves: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<(), Failure> {
  let path = Path::new(&step.path);
  let (Some(parent), Some(old_name)) = (path.parent(), path.file_name()) else {
    let error = format!("Cannot determine the item name for '{}'.", step.path);
    return Err(Failure { error, can_retry: false });
  };
  let old_name_text = old_name.to_string_lossy();
  if check_name {
    if let Some(reason) = invalid_name_reason(&step.new_name) {
      return Err(Failure { error: format!("'{old_name_text}': {reason}"), can_retry: false });
    }
  }
  let describe = |error: io::Error| {
    let is_missing = is_gone(&error, path);
    let message = match error.kind() {
      io::ErrorKind::AlreadyExists => format!("An item named '{}' already exists in this folder.", step.new_name),
      _ if is_missing => format!("'{old_name_text}' no longer exists."),
      _ => format!("'{old_name_text}': {error}"),
    };
    Failure { error: message, can_retry: !is_missing }
  };
  let folder = canonical_folder(parent).map_err(describe)?;
  let (from, to) = (folder.join(old_name), folder.join(&step.new_name));
  // FAT32 and exFAT reportedly ignore a change of case alone, so it goes through a temporary name.
  let step_moves = if old_name_text.to_lowercase() == step.new_name.to_lowercase() {
    let temporary = folder.join(temporary_name());
    vec![(from, temporary.clone()), (temporary, to)]
  } else {
    vec![(from, to)]
  };
  for (source, target) in step_moves {
    retry_while_handles_close(|| move_without_replacing(&source, &target)).map_err(describe)?;
    moves.push((source, target));
  }
  Ok(())
}

/// Whether `error`, met at `path`, means the item or a folder on the way to it is gone: NotFound
/// while a folder on the way to it answers. That leaves out a drive letter that is gone, which gives
/// os error 3 like a missing folder. std also maps a share that can't be reached (os error 53, 67)
/// to NotFound; it is told apart by its code, as a link can lead to it from a folder that answers.
fn is_gone(error: &io::Error, path: &Path) -> bool {
  error.kind() == io::ErrorKind::NotFound
    && !matches!(error.raw_os_error(), Some(53 | 67))
    && path.ancestors().skip(1).any(|folder| fs::metadata(folder).is_ok())
}

/// The verbatim form of `folder` (`\\?\C:\...`), in which names keep a trailing dot or space and
/// paths can be longer than 260 characters. Windows drops a trailing space from the last name in a
/// path it resolves, but not from a name followed by a separator, so one is added: 'Report \' stays
/// 'Report '.
fn canonical_folder(folder: &Path) -> io::Result<PathBuf> {
  fs::canonicalize(folder.join(""))
}

/// fs::rename replaces an item already at `to`; here one there, even a dangling link, makes the
/// move fail instead.
#[cfg(target_os = "windows")]
fn move_without_replacing(from: &Path, to: &Path) -> io::Result<()> {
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
fn move_without_replacing(from: &Path, to: &Path) -> io::Result<()> {
  // A missing item is reported before a taken name, as MoveFileExW does.
  fs::symlink_metadata(from)?;
  if fs::symlink_metadata(to).is_ok() {
    return Err(io::ErrorKind::AlreadyExists.into());
  }
  fs::rename(from, to)
}

/// The time keeps it apart from a name an earlier run may have left behind.
fn temporary_name() -> String {
  let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
  format!("{TEMPORARY_NAME_PREFIX}{nanos}")
}

fn is_temporary(path: &Path) -> bool {
  path.file_name().is_some_and(|name| name.to_string_lossy().starts_with(TEMPORARY_NAME_PREFIX))
}

/// Where an item at `path`, or the folder holding it, is after the moves, each applied in turn.
fn path_after_moves(path: &Path, moves: &[(PathBuf, PathBuf)]) -> PathBuf {
  moves.iter().fold(path.to_path_buf(), |path, (from, to)| remap_path_prefix(&path, from, to))
}

#[cfg(test)]
mod tests;
