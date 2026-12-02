use notify::{EventKind, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;
use tauri::{Emitter, Manager, State};

type FilesystemWatcher = notify::RecommendedWatcher;

pub(super) struct ManagedFilesystemWatcher {
  /// `None` while suspended: the folder handle is closed, but the entry stays registered, so a
  /// stop that arrives meanwhile really ends the watch.
  pub(super) watcher: Option<FilesystemWatcher>,
  pub(super) canonical_path: PathBuf,
  pub(super) watch_id: String,
}

const FILESYSTEM_WATCH_EVENT: &str = "filesystem-watch-event";

#[derive(Default)]
pub struct FilesystemWatchState {
  watchers: Mutex<HashMap<String, ManagedFilesystemWatcher>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FilesystemWatchEventPayload {
  watch_id: String,
  changed_path: String,
}

pub(super) fn watch_state_key(window_label: &str, watch_id: &str) -> String {
  format!("{window_label}::{watch_id}")
}

fn is_watch_event_relevant(kind: &EventKind) -> bool {
  matches!(
    kind,
    EventKind::Any | EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
  )
}

pub(super) fn create_filesystem_watcher<F>(event_handler: F) -> Result<FilesystemWatcher, String>
where
  F: FnMut(notify::Result<notify::Event>) + Send + 'static,
{
  notify::recommended_watcher(event_handler).map_err(|error| error.to_string())
}

fn create_emitting_filesystem_watcher(
  app_handle: tauri::AppHandle,
  watch_id: String,
) -> Result<FilesystemWatcher, String> {
  create_filesystem_watcher(move |event_result: notify::Result<notify::Event>| {
    let event = match event_result {
      Ok(event) => event,
      Err(_) => return,
    };

    if !is_watch_event_relevant(&event.kind) {
      return;
    }

    let changed_path = event
      .paths
      .first()
      .map(|entry_path| entry_path.to_string_lossy().to_string())
      .unwrap_or_default();

    let _ = app_handle.emit(
      FILESYSTEM_WATCH_EVENT,
      FilesystemWatchEventPayload {
        watch_id: watch_id.clone(),
        changed_path,
      },
    );
  })
}

pub(super) fn remap_path_prefix(path: &Path, source: &Path, destination: &Path) -> PathBuf {
  if path == source {
    return destination.to_path_buf();
  }

  match path.strip_prefix(source) {
    Ok(suffix) => destination.join(suffix),
    Err(_) => path.to_path_buf(),
  }
}

/// A watch holds its folder open, and an open folder blocks renaming any folder above it ("Access
/// is denied. (os error 5)"), so an operation first closes the handles of the watches it affects;
/// their entries stay registered. Entries already suspended are left to the operation that
/// suspended them. Returns the keys of the entries it suspended, for `resume_watchers`.
pub(super) fn suspend_watchers_where(
  watchers: &mut HashMap<String, ManagedFilesystemWatcher>,
  is_affected: impl Fn(&Path) -> bool,
) -> Vec<String> {
  let mut suspended_keys = Vec::new();
  for (key, entry) in watchers.iter_mut() {
    if entry.watcher.is_some() && is_affected(&entry.canonical_path) {
      entry.watcher = None;
      suspended_keys.push(key.clone());
    }
  }
  suspended_keys
}

pub(super) fn suspend_watchers(
  state: &State<FilesystemWatchState>,
  is_affected: impl Fn(&Path) -> bool,
) -> Result<Vec<String>, String> {
  let mut watchers = state
    .watchers
    .lock()
    .map_err(|_| "Failed to access filesystem watcher state.".to_string())?;
  Ok(suspend_watchers_where(&mut watchers, is_affected))
}

/// Watches the entries of `keys` again, at the path `remap` gives for the one each had. An entry
/// stopped or started again meanwhile is left as it is, and one that can't be watched at its new
/// path is removed. Returns the watch ids it resumed.
pub(super) fn resume_watchers_with(
  watchers: &mut HashMap<String, ManagedFilesystemWatcher>,
  keys: &[String],
  remap: impl Fn(&Path) -> PathBuf,
  mut create_watcher: impl FnMut(&str) -> Result<FilesystemWatcher, String>,
) -> Vec<String> {
  let mut resumed_watch_ids = Vec::new();
  for key in keys {
    let Some(entry) = watchers.get_mut(key).filter(|entry| entry.watcher.is_none()) else {
      continue;
    };
    let path = remap(&entry.canonical_path);
    let watched = create_watcher(&entry.watch_id).and_then(|mut watcher| {
      watcher
        .watch(&path, RecursiveMode::NonRecursive)
        .map_err(|error| error.to_string())?;
      Ok(watcher)
    });

    match watched {
      Ok(watcher) => {
        entry.watcher = Some(watcher);
        entry.canonical_path = path;
        resumed_watch_ids.push(entry.watch_id.clone());
      }
      Err(error) => {
        eprintln!(
          "[filesystem-watch] Failed to resume watcher for '{}': {}",
          path.to_string_lossy(),
          error
        );
        watchers.remove(key);
      }
    }
  }
  resumed_watch_ids
}

/// With `notify`, each resumed watch gets one event with no changed path, since it reported
/// nothing while suspended.
pub(super) fn resume_watchers(
  state: &State<FilesystemWatchState>,
  app_handle: &tauri::AppHandle,
  keys: &[String],
  remap: impl Fn(&Path) -> PathBuf,
  notify: bool,
) {
  let resumed_watch_ids = match state.watchers.lock() {
    Ok(mut watchers) => resume_watchers_with(&mut watchers, keys, remap, |watch_id| {
      create_emitting_filesystem_watcher(app_handle.clone(), watch_id.to_string())
    }),
    Err(_) => {
      eprintln!("[filesystem-watch] Failed to resume suspended watchers.");
      return;
    }
  };

  if notify {
    for watch_id in resumed_watch_ids {
      let _ = app_handle.emit(
        FILESYSTEM_WATCH_EVENT,
        FilesystemWatchEventPayload {
          watch_id,
          changed_path: String::new(),
        },
      );
    }
  }
}

/// notify closes the folder handle of a dropped watcher on its own thread, a moment later, so an
/// operation that fails on a handle still open (access denied or a sharing violation) gets one
/// more try.
pub(super) fn retry_while_handles_close<T>(
  mut operation: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
  match operation() {
    Err(error) if matches!(error.raw_os_error(), Some(5 | 32)) => {
      thread::sleep(Duration::from_millis(150));
      operation()
    }
    result => result,
  }
}

/// A watch on a folder that was removed stays on the removed folder and reports nothing once a
/// new folder is created at its path; this starts the watches on exactly that path again, not
/// the ones inside it. Returns the watch ids it restarted.
pub(super) fn restart_watchers_on_path_with(
  watchers: &mut HashMap<String, ManagedFilesystemWatcher>,
  canonical_path: &Path,
  create_watcher: impl FnMut(&str) -> Result<FilesystemWatcher, String>,
) -> Vec<String> {
  let stale_keys = suspend_watchers_where(watchers, |watched| watched == canonical_path);
  resume_watchers_with(watchers, &stale_keys, Path::to_path_buf, create_watcher)
}

pub(super) fn restart_watchers_on_path(
  state: &State<FilesystemWatchState>,
  app_handle: &tauri::AppHandle,
  canonical_path: &Path,
) {
  let Ok(mut watchers) = state.watchers.lock() else {
    eprintln!("[filesystem-watch] Failed to restart watchers.");
    return;
  };
  restart_watchers_on_path_with(&mut watchers, canonical_path, |watch_id| {
    create_emitting_filesystem_watcher(app_handle.clone(), watch_id.to_string())
  });
}

#[tauri::command]
pub fn filesystem_watch_start(
  window: tauri::Window,
  state: State<FilesystemWatchState>,
  watch_id: &str,
  path: &str,
) -> Result<(), String> {
  let normalized_watch_id = watch_id.trim();
  if normalized_watch_id.is_empty() {
    return Err("A watcher id is required.".to_string());
  }

  let watch_path = PathBuf::from(path);
  if !watch_path.is_dir() {
    return Err("The watcher path must be an existing folder.".to_string());
  }

  let canonical_watch_path = fs::canonicalize(&watch_path).map_err(|error| error.to_string())?;
  let app_handle = window.app_handle().clone();
  let watcher_key = watch_state_key(window.label(), normalized_watch_id);
  let watched_id = normalized_watch_id.to_string();

  let mut watcher = create_emitting_filesystem_watcher(app_handle, watched_id.clone())?;

  watcher
    .watch(&canonical_watch_path, RecursiveMode::NonRecursive)
    .map_err(|error| error.to_string())?;

  let mut watchers = state
    .watchers
    .lock()
    .map_err(|_| "Failed to access filesystem watcher state.".to_string())?;
  watchers.insert(
    watcher_key,
    ManagedFilesystemWatcher {
      watcher: Some(watcher),
      canonical_path: canonical_watch_path,
      watch_id: watched_id,
    },
  );
  Ok(())
}

#[tauri::command]
pub fn filesystem_watch_stop(
  window: tauri::Window,
  state: State<FilesystemWatchState>,
  watch_id: &str,
) -> Result<(), String> {
  let normalized_watch_id = watch_id.trim();
  if normalized_watch_id.is_empty() {
    return Ok(());
  }

  let mut watchers = state
    .watchers
    .lock()
    .map_err(|_| "Failed to access filesystem watcher state.".to_string())?;
  let watcher_key = watch_state_key(window.label(), normalized_watch_id);
  watchers.remove(&watcher_key);
  Ok(())
}

pub fn handle_filesystem_window_destroyed(state: &State<FilesystemWatchState>, window_label: &str) {
  let window_prefix = format!("{window_label}::");
  let mut watchers = match state.watchers.lock() {
    Ok(watchers) => watchers,
    Err(_) => return,
  };

  watchers.retain(|watcher_key, _| !watcher_key.starts_with(&window_prefix));
}
