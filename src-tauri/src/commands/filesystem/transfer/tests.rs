#[cfg(target_os = "windows")]
use super::super::naming::is_same_entry;
#[cfg(target_os = "windows")]
use super::replace::{replace_item, Transfer, STAGING_NAME_PREFIX};
use super::{
  copy_across_devices, copy_item, delete_paths_core, ends_batch, import_paths_core, move_item, move_whole, path_error,
  transfer_conflicts, ConflictPolicy, TransferProgress,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{SystemTime, UNIX_EPOCH};

fn unique_test_root(prefix: &str) -> PathBuf {
  let unique_id = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .expect("system time should be after unix epoch")
    .as_nanos();
  std::env::temp_dir().join(format!("{prefix}_{unique_id}"))
}

fn move_path(source: &str, destination_dir: &str) -> Result<(), String> {
  move_item(Path::new(source), Path::new(destination_dir), None, ConflictPolicy::Fail, &mut TransferProgress::silent())
    .map(|_| ())
}

/// The copy's error, also when only its item failed.
fn import_paths(paths: Vec<String>, destination_dir: &str) -> Result<(), String> {
  import_paths_core(&paths, Path::new(destination_dir), ConflictPolicy::Fail, &mut TransferProgress::silent())
    .and_then(|mut result| result.errors.pop().map_or(Ok(()), Err))
}

fn delete_paths(paths: Vec<String>) -> Result<(), String> {
  delete_paths_core(paths)
}

/// What a transfer tells of an item that is gone.
fn missing_error(path: &Path) -> String {
  path_error(path, std::io::Error::from_raw_os_error(2))
}

#[test]
fn move_path_moves_file_into_destination_folder() {
  let test_root = unique_test_root("grayspace_move");
  let source_dir = test_root.join("source");
  let destination_dir = test_root.join("destination");
  let source_file = source_dir.join("notes.txt");

  fs::create_dir_all(&source_dir).expect("should create source dir");
  fs::create_dir_all(&destination_dir).expect("should create destination dir");
  fs::write(&source_file, "hello").expect("should create source file");

  let source = source_file.to_string_lossy().to_string();
  let destination = destination_dir.to_string_lossy().to_string();
  move_path(&source, &destination).expect("move_path should move file");

  assert!(!source_file.exists(), "source file should be moved out");
  assert!(
    destination_dir.join("notes.txt").exists(),
    "destination should contain moved file"
  );

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn move_path_rejects_moving_folder_into_descendant() {
  let test_root = unique_test_root("grayspace_move_descendant");
  let parent_dir = test_root.join("photos");
  let child_dir = parent_dir.join("archive");

  fs::create_dir_all(&child_dir).expect("should create nested directories");

  let source = parent_dir.to_string_lossy().to_string();
  let destination = child_dir.to_string_lossy().to_string();
  let result = move_path(&source, &destination);

  assert_eq!(result, Err(format!("Cannot move '{source}' into a folder inside it.")));

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn move_path_rejects_destination_name_collision() {
  let test_root = unique_test_root("grayspace_move_collision");
  let source_dir = test_root.join("source");
  let destination_dir = test_root.join("destination");
  let source_file = source_dir.join("notes.txt");
  let destination_file = destination_dir.join("notes.txt");

  fs::create_dir_all(&source_dir).expect("should create source dir");
  fs::create_dir_all(&destination_dir).expect("should create destination dir");
  fs::write(&source_file, "source").expect("should create source file");
  fs::write(&destination_file, "destination").expect("should create destination file");

  let source = source_file.to_string_lossy().to_string();
  let destination = destination_dir.to_string_lossy().to_string();
  let result = move_path(&source, &destination);

  assert!(result.is_err());
  assert!(result
    .expect_err("should return an error")
    .contains("already exists in the destination folder"));
  assert!(source_file.exists(), "source file should remain in place");

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn move_path_rejects_missing_source() {
  let test_root = unique_test_root("grayspace_move_missing_source");
  let destination_dir = test_root.join("destination");
  let missing_source = test_root.join("does-not-exist.txt");

  fs::create_dir_all(&destination_dir).expect("should create destination dir");

  let source = missing_source.to_string_lossy().to_string();
  let destination = destination_dir.to_string_lossy().to_string();
  let result = move_path(&source, &destination);

  assert_eq!(result, Err(missing_error(&missing_source)));

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn move_across_devices_falls_back_to_copy_and_delete_for_file() {
  let test_root = unique_test_root("grayspace_move_cross_drive_file");
  let source_dir = test_root.join("source");
  let destination_dir = test_root.join("destination");
  let source_file = source_dir.join("notes.txt");
  let destination_file = destination_dir.join("notes.txt");

  fs::create_dir_all(&source_dir).expect("should create source dir");
  fs::create_dir_all(&destination_dir).expect("should create destination dir");
  fs::write(&source_file, "hello").expect("should create source file");

  move_whole(&source_file, &destination_file, copy_across_devices, &mut TransferProgress::silent())
    .expect("cross-device fallback should copy and delete source file");

  assert!(
    !source_file.exists(),
    "source file should be removed after fallback"
  );
  assert!(
    destination_file.exists(),
    "destination file should exist after fallback"
  );

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn move_across_devices_falls_back_to_copy_and_delete_for_directory() {
  let test_root = unique_test_root("grayspace_move_cross_drive_dir");
  let source_dir = test_root.join("source").join("assets");
  let nested_dir = source_dir.join("nested");
  let destination_dir = test_root.join("destination");
  let destination_path = destination_dir.join("assets");

  fs::create_dir_all(&nested_dir).expect("should create nested source dir");
  fs::create_dir_all(&destination_dir).expect("should create destination dir");
  fs::write(source_dir.join("root.txt"), "root").expect("should create source root file");
  fs::write(nested_dir.join("leaf.txt"), "leaf").expect("should create nested source file");

  move_whole(&source_dir, &destination_path, copy_across_devices, &mut TransferProgress::silent())
    .expect("cross-device fallback should copy and delete source directory");

  assert!(
    !source_dir.exists(),
    "source directory should be removed after fallback"
  );
  assert!(
    destination_path.join("root.txt").exists(),
    "destination directory should contain copied root file"
  );
  assert!(
    destination_path.join("nested").join("leaf.txt").exists(),
    "destination directory should contain copied nested file"
  );

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}


#[test]
fn delete_paths_removes_file() {
  let test_root = unique_test_root("grayspace_delete_file");
  let file_path = test_root.join("notes.txt");
  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(&file_path, "remove me").expect("should create temp file");

  let delete_target = file_path.to_string_lossy().to_string();
  delete_paths(vec![delete_target]).expect("delete_paths should remove file");

  assert!(!file_path.exists(), "file should be removed");

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn delete_paths_removes_directory_recursively() {
  let test_root = unique_test_root("grayspace_delete_dir");
  let folder_path = test_root.join("workspace");
  let nested_path = folder_path.join("nested");
  fs::create_dir_all(&nested_path).expect("should create nested folders");
  fs::write(folder_path.join("root.txt"), "root").expect("should create root file");
  fs::write(nested_path.join("leaf.txt"), "leaf").expect("should create nested file");

  let delete_target = folder_path.to_string_lossy().to_string();
  delete_paths(vec![delete_target]).expect("delete_paths should remove folder recursively");

  assert!(
    !folder_path.exists(),
    "folder should be removed recursively"
  );

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn delete_paths_skips_missing_paths_and_trashes_the_rest() {
  let test_root = unique_test_root("grayspace_delete_missing");
  let missing_path = test_root.join("missing.txt");
  let file_path = test_root.join("notes.txt");
  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(&file_path, "remove me").expect("should create temp file");

  delete_paths(vec![
    missing_path.to_string_lossy().to_string(),
    file_path.to_string_lossy().to_string(),
  ])
  .expect("delete_paths should skip the missing path");

  assert!(!file_path.exists(), "file after the missing path should be removed");

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[cfg(target_os = "windows")]
#[test]
fn delete_paths_sends_a_link_to_a_folder_to_the_recycle_bin_without_what_it_leads_to() {
  let test_root = unique_test_root("grayspace_delete_junction");
  let (photos, link) = (test_root.join("photos"), test_root.join("photos link"));
  fs::create_dir_all(&photos).expect("should create folder");
  fs::write(photos.join("photo.txt"), "photo").expect("should create file");
  if !create_junction(&link, &photos) {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Listed as a folder, a link still goes as Explorer deletes it: by itself.
  let deleted = delete_paths(vec![path_string(&link)]);
  let items = [listing(&test_root), listing(&photos)];
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(deleted, Ok(()));
  assert_eq!(items, [["photos/"], ["photo.txt=photo"]]);
}

#[test]
fn import_paths_copies_file_into_destination_folder() {
  let test_root = unique_test_root("grayspace_import_file");
  let source_dir = test_root.join("source");
  let destination_dir = test_root.join("destination");
  let source_file = source_dir.join("notes.txt");

  fs::create_dir_all(&source_dir).expect("should create source dir");
  fs::create_dir_all(&destination_dir).expect("should create destination dir");
  fs::write(&source_file, "hello").expect("should create source file");

  let source = source_file.to_string_lossy().to_string();
  let destination = destination_dir.to_string_lossy().to_string();
  import_paths(vec![source.clone()], &destination).expect("import_paths should copy file");

  assert!(
    source_file.exists(),
    "source file should remain in place after import"
  );
  assert!(
    destination_dir.join("notes.txt").exists(),
    "destination should contain imported file"
  );

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn import_paths_copies_directory_recursively() {
  let test_root = unique_test_root("grayspace_import_dir");
  let source_dir = test_root.join("assets");
  let nested_dir = source_dir.join("nested");
  let destination_dir = test_root.join("destination");

  fs::create_dir_all(&nested_dir).expect("should create nested source dirs");
  fs::create_dir_all(&destination_dir).expect("should create destination dir");
  fs::write(source_dir.join("root.txt"), "root").expect("should create source root file");
  fs::write(nested_dir.join("leaf.txt"), "leaf").expect("should create nested source file");

  let source = source_dir.to_string_lossy().to_string();
  let destination = destination_dir.to_string_lossy().to_string();
  import_paths(vec![source], &destination).expect("import_paths should copy directory");

  let imported_root = destination_dir.join("assets");
  assert!(
    imported_root.exists(),
    "destination should contain imported folder"
  );
  assert!(
    imported_root.join("root.txt").exists(),
    "destination should contain top-level file"
  );
  assert!(
    imported_root.join("nested").join("leaf.txt").exists(),
    "destination should contain nested file"
  );

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn import_paths_rejects_destination_name_collision() {
  let test_root = unique_test_root("grayspace_import_collision");
  let source_dir = test_root.join("source");
  let destination_dir = test_root.join("destination");
  let source_file = source_dir.join("notes.txt");
  let destination_file = destination_dir.join("notes.txt");

  fs::create_dir_all(&source_dir).expect("should create source dir");
  fs::create_dir_all(&destination_dir).expect("should create destination dir");
  fs::write(&source_file, "source").expect("should create source file");
  fs::write(&destination_file, "destination").expect("should create destination file");

  let source = source_file.to_string_lossy().to_string();
  let destination = destination_dir.to_string_lossy().to_string();
  let result = import_paths(vec![source], &destination);

  assert!(result.is_err());
  assert!(result
    .expect_err("should return an error")
    .contains("already exists in the destination folder"));
  assert!(source_file.exists(), "source file should remain in place");

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn import_paths_rejects_empty_input() {
  let test_root = unique_test_root("grayspace_import_empty");
  fs::create_dir_all(&test_root).expect("should create destination dir");

  let destination = test_root.to_string_lossy().to_string();
  let result = import_paths(Vec::new(), &destination);

  assert!(result.is_err());
  assert_eq!(
    result.expect_err("should return an error"),
    "No paths were provided for import."
  );

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn import_paths_rejects_destination_that_is_not_a_directory() {
  let test_root = unique_test_root("grayspace_import_bad_destination");
  let source_dir = test_root.join("source");
  let source_file = source_dir.join("notes.txt");
  let destination_file = test_root.join("destination.txt");

  fs::create_dir_all(&source_dir).expect("should create source dir");
  fs::write(&source_file, "hello").expect("should create source file");
  fs::write(&destination_file, "not a directory").expect("should create destination file");

  let source = source_file.to_string_lossy().to_string();
  let destination = destination_file.to_string_lossy().to_string();
  let result = import_paths(vec![source], &destination);

  assert!(result.is_err());
  assert_eq!(
    result.expect_err("should return an error"),
    "The destination must be an existing folder."
  );

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn import_paths_rejects_importing_folder_into_descendant() {
  let test_root = unique_test_root("grayspace_import_descendant");
  let source_dir = test_root.join("workspace");
  let nested_destination = source_dir.join("nested");

  fs::create_dir_all(&nested_destination).expect("should create source and nested destination");

  let source = source_dir.to_string_lossy().to_string();
  let destination = nested_destination.to_string_lossy().to_string();
  let result = import_paths(vec![source.clone()], &destination);

  assert_eq!(result, Err(format!("Cannot copy '{source}' into a folder inside it.")));

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

fn create_conflict_fixture(prefix: &str) -> (PathBuf, PathBuf, PathBuf) {
  let test_root = unique_test_root(prefix);
  let source_dir = test_root.join("source");
  let destination_dir = test_root.join("destination");
  fs::create_dir_all(&source_dir).expect("should create source dir");
  fs::create_dir_all(&destination_dir).expect("should create destination dir");
  fs::write(source_dir.join("notes.txt"), "new").expect("should create source file");
  fs::write(destination_dir.join("notes.txt"), "old").expect("should create destination file");
  (test_root, source_dir, destination_dir)
}

#[test]
fn copy_item_keep_both_copies_under_a_new_name() {
  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_copy_policies");
  let source_file = source_dir.join("notes.txt");

  let kept = copy_item(&source_file, &destination_dir, ConflictPolicy::KeepBoth, &mut TransferProgress::silent())
    .expect("keep both should succeed")
    .expect("keep both should copy");

  let original = fs::read_to_string(destination_dir.join("notes.txt")).expect("original should remain");
  let copied = fs::read_to_string(&kept).expect("copy should exist");
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(kept.file_name().and_then(|name| name.to_str()), Some("notes.001.txt"));
  assert_eq!(original, "old");
  assert_eq!(copied, "new");
}

#[test]
fn copy_item_into_its_own_folder_keeps_both_even_when_failing_on_conflicts() {
  let (test_root, source_dir, _) = create_conflict_fixture("grayspace_copy_same_folder");

  let copied = copy_item(&source_dir.join("notes.txt"), &source_dir, ConflictPolicy::Fail, &mut TransferProgress::silent())
    .expect("self copy should succeed")
    .expect("self copy should create a file");
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(copied.file_name().and_then(|name| name.to_str()), Some("notes.001.txt"));
}

#[test]
fn move_item_is_a_no_op_for_items_already_in_place_and_fails_on_conflicts() {
  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_move_policies");
  let source_file = source_dir.join("notes.txt");

  let conflict = move_item(&source_file, &destination_dir, None, ConflictPolicy::Fail, &mut TransferProgress::silent());
  let in_place = move_item(&source_file, &source_dir, None, ConflictPolicy::Fail, &mut TransferProgress::silent())
    .expect("moving into the same folder should be a no-op");
  let source_still_exists = source_file.exists();
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert!(conflict.is_err());
  assert_eq!(in_place.destination, None);
  assert!(source_still_exists);
}

#[test]
fn move_item_puts_the_item_under_the_target_name_as_undo_and_redo_of_keep_both_do() {
  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_move_target_name");
  let move_named = |source: &Path, destination_dir: &Path, target_name: Option<&str>, policy: ConflictPolicy| {
    move_item(source, destination_dir, target_name, policy, &mut TransferProgress::silent())
  };
  let kept_file = destination_dir.join("notes.001.txt");

  let kept = move_named(&source_dir.join("notes.txt"), &destination_dir, None, ConflictPolicy::KeepBoth)
    .expect("keep both should move the file");
  let undone = move_named(&kept_file, &source_dir, Some("notes.txt"), ConflictPolicy::Fail)
    .expect("undo should move the file back under its own name");
  let source_names = file_names(&source_dir);
  let redone = move_named(&source_dir.join("notes.txt"), &destination_dir, Some("notes.001.txt"), ConflictPolicy::Fail)
    .expect("redo should move the file under the name keep both gave it");
  let taken = move_named(&kept_file, &destination_dir, Some("notes.txt"), ConflictPolicy::Fail);
  let mut destination_names = file_names(&destination_dir);
  destination_names.sort();
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let path_of = |path: PathBuf| Some(path.to_string_lossy().to_string());
  assert_eq!(kept.destination, path_of(kept_file.clone()));
  assert_eq!(undone.destination, path_of(source_dir.join("notes.txt")));
  assert_eq!(source_names, ["notes.txt"]);
  assert_eq!(redone.destination, path_of(kept_file));
  assert!(taken.err().is_some_and(|error| error.contains("already exists")), "the target name should be taken");
  assert_eq!(destination_names, ["notes.001.txt", "notes.txt"]);
}

fn file_names(dir: &Path) -> Vec<String> {
  fs::read_dir(dir)
    .expect("should list folder")
    .map(|entry| entry.expect("should read entry").file_name().to_string_lossy().to_string())
    .collect()
}

#[test]
fn copy_item_and_move_item_replace_put_the_new_file_in_the_place_of_the_old_one() {
  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_replace");
  let source_file = source_dir.join("notes.txt");
  let destination_file = destination_dir.join("notes.txt");

  let copied = copy_item(&source_file, &destination_dir, ConflictPolicy::Replace, &mut TransferProgress::silent())
    .expect("replacing copy should succeed");
  let copied_contents = fs::read_to_string(&destination_file).expect("copy should exist");
  fs::write(&destination_file, "old").expect("should put the old file back");
  let moved = move_item(&source_file, &destination_dir, None, ConflictPolicy::Replace, &mut TransferProgress::silent())
    .expect("replacing move should succeed");
  let moved_contents = fs::read_to_string(&destination_file).expect("moved file should exist");
  let destination_names = file_names(&destination_dir);
  let source_still_exists = source_file.exists();
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(copied, Some(destination_file.clone()));
  assert_eq!(copied_contents, "new");
  assert_eq!(moved.destination, Some(destination_file.to_string_lossy().to_string()));
  assert_eq!(moved_contents, "new");
  assert!(!source_still_exists);
  assert_eq!(destination_names, ["notes.txt"]);
}

#[cfg(target_os = "windows")]
#[test]
fn replace_keeps_the_old_file_when_the_new_one_cannot_be_copied_or_moved_next_to_it() {
  use std::os::windows::fs::OpenOptionsExt;

  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_replace_failure");
  let source_file = source_dir.join("notes.txt");
  // Without any sharing nothing can read or move the file while this handle is open.
  let lock = fs::OpenOptions::new().read(true).share_mode(0).open(&source_file).expect("should lock the file");

  let copied = copy_item(&source_file, &destination_dir, ConflictPolicy::Replace, &mut TransferProgress::silent());
  let moved = move_item(&source_file, &destination_dir, None, ConflictPolicy::Replace, &mut TransferProgress::silent());
  drop(lock);
  let destination_contents = fs::read_to_string(destination_dir.join("notes.txt")).expect("old file should remain");
  let destination_names = file_names(&destination_dir);
  let source_contents = fs::read_to_string(&source_file).expect("source should remain");
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let source = source_file.to_string_lossy().to_string();
  assert!(copied.expect_err("copying a locked file should fail").contains(&source));
  assert!(moved.err().is_some_and(|error| error.contains(&source)));
  assert_eq!(destination_contents, "old");
  assert_eq!(destination_names, ["notes.txt"]);
  assert_eq!(source_contents, "new");
}

#[test]
fn transfer_conflicts_lists_sources_whose_name_is_taken() {
  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_transfer_conflicts");
  fs::write(source_dir.join("unique.txt"), "").expect("should create unique file");
  let path_of = |path: PathBuf| path.to_string_lossy().to_string();

  let conflicts = transfer_conflicts(
    vec![path_of(source_dir.join("notes.txt")), path_of(source_dir.join("unique.txt"))],
    path_of(destination_dir.clone()),
    false,
  );
  let same_folder_conflicts = transfer_conflicts(
    vec![path_of(source_dir.join("notes.txt"))],
    path_of(source_dir.clone()),
    false,
  );
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let conflicting_paths: Vec<_> = conflicts.into_iter().map(|conflict| conflict.path).collect();
  assert_eq!(conflicting_paths, vec![path_of(source_dir.join("notes.txt"))]);
  assert!(same_folder_conflicts.is_empty());
}

#[test]
fn import_paths_core_counts_bytes_and_items() {
  let test_root = unique_test_root("grayspace_import_progress");
  let source_dir = test_root.join("source");
  let destination_dir = test_root.join("destination");
  fs::create_dir_all(source_dir.join("nested")).expect("should create source dirs");
  fs::create_dir_all(&destination_dir).expect("should create destination dir");
  fs::write(source_dir.join("nested").join("a.bin"), [0u8; 1000]).expect("should create a.bin");
  fs::write(source_dir.join("b.bin"), [0u8; 24]).expect("should create b.bin");
  let mut progress = TransferProgress::silent();

  let result = import_paths_core(
    &[source_dir.to_string_lossy().to_string()],
    &destination_dir,
    ConflictPolicy::Fail,
    &mut progress,
  )
  .expect("import should succeed");
  let copied_nested = destination_dir.join("source").join("nested").join("a.bin").exists();
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(result.copied_paths.len(), 1);
  assert!(copied_nested);
  assert_eq!(progress.bytes_total, 1024);
  assert_eq!(progress.bytes_done, 1024);
  assert_eq!(progress.items_done, 1);
}

#[cfg(target_os = "windows")]
#[test]
fn a_copy_goes_on_past_the_items_that_fail_and_tells_why_each_did() {
  use std::os::windows::fs::OpenOptionsExt;

  // The fixture's notes.txt is taken at the destination.
  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_copy_goes_on");
  let album = source_dir.join("Album");
  fs::create_dir_all(&album).expect("should create folder");
  for (path, contents) in [
    (album.join("a.jpg"), "12345"),
    (album.join("locked.jpg"), "1234567890"),
    (album.join("z.jpg"), "123"),
    (source_dir.join("a.txt"), "a"),
    (source_dir.join("z.txt"), "z"),
  ] {
    fs::write(path, contents).expect("should create file");
  }
  let locked = album.join("locked.jpg");
  let lock = fs::OpenOptions::new().read(true).share_mode(0).open(&locked).expect("should lock the file");
  let sources =
    ["Album", "a.txt", "notes.txt", "missing.txt", "z.txt"].map(|name| path_string(&source_dir.join(name)));
  let mut progress = TransferProgress::silent();

  let copied = import_paths_core(&sources, &destination_dir, ConflictPolicy::Fail, &mut progress);
  drop(lock);
  let destination_items = [&destination_dir, &destination_dir.join("Album")].map(|folder| listing(folder));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let result = copied.expect("the copy should tell what it did");
  assert_eq!(result.copied_paths, ["a.txt", "z.txt"].map(|name| path_string(&destination_dir.join(name))));
  let [album_error, other_errors @ ..] = result.errors.as_slice() else {
    panic!("the copy should tell its errors");
  };
  // Naming only locked.jpg, it read as if nothing else of Album were missing.
  let start = format!("'{}' was not copied in full: '{}': ", album.display(), locked.display());
  assert!(album_error.starts_with(&start), "{album_error}");
  assert_eq!(other_errors, [taken_error("notes.txt"), missing_error(&source_dir.join("missing.txt"))]);
  assert_eq!(destination_items, [
    vec!["Album/", "a.txt=a", "notes.txt=old", "z.txt=z"],
    vec!["a.jpg=12345"],
  ]);
  // Without the 13 bytes of Album that never came.
  assert_eq!((progress.items_done, progress.bytes_done, progress.bytes_total), (5, 7, 7));
}

#[test]
fn a_folder_that_meets_a_full_disk_ends_a_batch_but_a_file_or_a_locked_item_does_not() {
  let test_root = unique_test_root("grayspace_ends_batch");
  let (album, film) = (test_root.join("Album"), test_root.join("film.mkv"));
  fs::create_dir_all(&album).expect("should create folder");
  fs::write(&film, "film").expect("should create file");
  let ends = |source: &Path, failed: &Path, code| {
    ends_batch(source, &path_error(failed, std::io::Error::from_raw_os_error(code)))
  };

  let song = album.join("song.flac");
  let ended = [ends(&album, &song, 112), ends(&film, &film, 112), ends(&album, &song, 32)];
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(ended, [true, false, false]);
}

#[cfg(target_os = "windows")]
#[test]
fn folders_that_cannot_be_made_there_are_named_and_let_the_copy_go_on() {
  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_copy_no_new_folders");
  // Album is to take the place of a file, so it is made under a staging name first; Photos is new.
  let (album, photos) = (source_dir.join("Album"), source_dir.join("Photos"));
  for folder in [&album, &photos] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  fs::write(destination_dir.join("Album"), "old").expect("should create file");
  let icacls = |args: &[&str]| {
    std::process::Command::new("icacls")
      .arg(&destination_dir)
      .args(args)
      .output()
      .is_ok_and(|output| output.status.success())
  };
  // Takes new files, but no new folders.
  if !icacls(&["/deny", "*S-1-1-0:(AD)"]) {
    eprintln!("skipped: cannot deny access here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  let sources = ["Album", "Photos", "notes.txt"].map(|name| path_string(&source_dir.join(name)));
  let copied =
    import_paths_core(&sources, &destination_dir, ConflictPolicy::Replace, &mut TransferProgress::silent());
  icacls(&["/remove:d", "*S-1-1-0"]);
  let destination_items = listing(&destination_dir);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  // Named by its staging name, Album would have counted as left behind and ended the copy. And
  // nothing of either is there that could be said to lack the rest.
  let denied = |folder: &Path| path_error(folder, std::io::Error::from_raw_os_error(5));
  assert_eq!(copied.map(|result| result.errors), Ok(vec![denied(&album), denied(&photos)]));
  assert_eq!(destination_items, ["Album=old", "notes.txt=new"]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_replace_that_leaves_its_new_item_behind_ends_the_copy_and_is_told_first() {
  let (test_root, source_dir, stuck) = create_conflict_fixture("grayspace_copy_ends_stuck");
  fs::write(source_dir.join("z.txt"), "new").expect("should create file");
  fs::write(stuck.join("z.txt"), "old").expect("should create file");
  let icacls = |args: &[&str]| {
    std::process::Command::new("icacls")
      .arg(&stuck)
      .args(args)
      .output()
      .is_ok_and(|output| output.status.success())
  };
  // Nothing in stuck can be deleted: neither its old items nor the staged copies made in it.
  if !icacls(&["/deny", "*S-1-1-0:(OI)(CI)(DE,DC)"]) {
    eprintln!("skipped: cannot deny access here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  let sources = ["missing.txt", "notes.txt", "z.txt"].map(|name| path_string(&source_dir.join(name)));
  let copied = import_paths_core(&sources, &stuck, ConflictPolicy::Replace, &mut TransferProgress::silent());
  icacls(&["/remove:d", "*S-1-1-0"]);
  let staged_count = file_names(&stuck).iter().filter(|name| name.starts_with(STAGING_NAME_PREFIX)).count();
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  // z.txt would have left another one there.
  assert_eq!(staged_count, 1);
  let errors = copied.expect("the copy should tell what it did").errors;
  let [stuck_error, missing_error] = errors.as_slice() else {
    panic!("the copy should have ended at notes.txt: {errors:?}");
  };
  assert!(stuck_error.contains(&path_string(&stuck.join(STAGING_NAME_PREFIX))), "{stuck_error}");
  assert!(missing_error.contains("missing.txt"), "{missing_error}");
}

#[cfg(target_os = "windows")]
#[test]
fn replace_refuses_an_item_on_a_network_drive_before_anything_is_copied_there() {
  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_replace_on_share");
  let source_file = source_dir.join("notes.txt");
  // The same folder through this computer's own share of the drive, which only administrators reach.
  let local_path = path_string(&destination_dir);
  let share_dir = PathBuf::from(format!(r"\\localhost\{}$\{}", &local_path[..1], &local_path[3..]));
  if !share_dir.is_dir() {
    eprintln!("skipped: cannot reach a drive through its share here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  let mut progress = TransferProgress::silent();
  let copied = copy_item(&source_file, &share_dir, ConflictPolicy::Replace, &mut progress).err();
  let moved = move_item(&source_file, &share_dir, None, ConflictPolicy::Replace, &mut progress).err();
  let items = [&source_dir, &destination_dir].map(|folder| listing(folder));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let refusal = format!(
    "Cannot replace '{}': items on a network drive can't go to the Recycle Bin.",
    share_dir.join("notes.txt").display()
  );
  assert_eq!([copied, moved], [Some(refusal.clone()), Some(refusal)]);
  assert_eq!(progress.bytes_done, 0);
  assert_eq!(items, [["notes.txt=new"], ["notes.txt=old"]]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_move_across_drives_says_so_when_it_copied_an_item_it_cannot_remove() {
  use std::os::windows::fs::OpenOptionsExt;

  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_move_unremovable");
  let source_file = source_dir.join("notes.txt");
  // Open for others to read (1), but not to delete.
  let lock = fs::OpenOptions::new().read(true).share_mode(1).open(&source_file).expect("should open the file");
  let mut progress = TransferProgress::silent();

  let moved = [
    move_whole(&source_file, &destination_dir.join("free.txt"), copy_across_devices, &mut progress),
    replace_item(&source_file, &destination_dir.join("notes.txt"), Transfer::Move(copy_across_devices), &mut progress),
  ];
  drop(lock);
  let items = [&source_dir, &destination_dir].map(|folder| listing(folder));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  for result in moved {
    let error = result.expect_err("the original should stay");
    let start = format!("Copied, but the original could not be fully removed: '{}': ", source_file.display());
    assert!(error.starts_with(&start), "{error}");
  }
  assert_eq!(items, [vec!["notes.txt=new"], vec!["free.txt=new", "notes.txt=new"]]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_cancel_during_a_copy_stops_it_without_an_error_of_its_own() {
  use notify::{RecursiveMode, Watcher};

  let test_root = unique_test_root("grayspace_copy_cancel_during");
  let (photos, notes, destination_dir) =
    (test_root.join("Photos"), test_root.join("notes.txt"), test_root.join("destination"));
  for folder in [&photos, &destination_dir] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  fs::write(&notes, "notes").expect("should create file");
  // Takes no time to make, and long enough to copy for the cancel to come meanwhile.
  fs::File::create(photos.join("film.mp4")).and_then(|film| film.set_len(1 << 30)).expect("should create file");
  let mut progress = TransferProgress::silent();
  // Cancels at the first thing made there, Photos. A thread polling for it could get its turn too
  // late on a busy machine.
  let cancelled = progress.cancelled.clone();
  let mut canceller = notify::recommended_watcher(move |_| cancelled.store(true, Ordering::Relaxed))
    .expect("should create the watcher");
  canceller.watch(&destination_dir, RecursiveMode::NonRecursive).expect("should watch the folder");

  let missing = test_root.join("missing.txt");
  let sources = [&missing, &photos, &notes].map(|path| path_string(path));
  let copied = import_paths_core(&sources, &destination_dir, ConflictPolicy::Fail, &mut progress)
    .map(|result| (result.copied_paths, result.errors));
  drop(canceller);
  let destination_names = file_names(&destination_dir);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  // What failed before the cancel is still told.
  assert_eq!(copied, Ok((vec![], vec![missing_error(&missing)])));
  assert_eq!(destination_names, ["Photos"]);
  assert_eq!(progress.items_done, 1);
}

#[cfg(target_os = "windows")]
fn create_junction(link: &Path, target: &Path) -> bool {
  std::process::Command::new("cmd")
    .args(["/C", "mklink", "/J"])
    .arg(link)
    .arg(target)
    .output()
    .is_ok_and(|output| output.status.success())
}

/// The items in `dir`, sorted: "name/" for a folder, "name@" for a link, "name=contents" for a file.
#[cfg(target_os = "windows")]
fn listing(dir: &Path) -> Vec<String> {
  let mut items: Vec<String> = fs::read_dir(dir)
    .expect("should list folder")
    .map(|entry| {
      let entry = entry.expect("should read entry");
      let name = entry.file_name().to_string_lossy().to_string();
      let file_type = entry.file_type().expect("should read entry type");
      if file_type.is_symlink() {
        format!("{name}@")
      } else if file_type.is_dir() {
        format!("{name}/")
      } else {
        format!("{name}={}", fs::read_to_string(entry.path()).expect("should read file"))
      }
    })
    .collect();
  items.sort();
  items
}

#[cfg(target_os = "windows")]
fn path_string(path: &Path) -> String {
  path.to_string_lossy().to_string()
}

#[cfg(target_os = "windows")]
fn taken_error(name: &str) -> String {
  format!("An item named '{name}' already exists in the destination folder.")
}

#[cfg(target_os = "windows")]
fn conflict_paths(sources: &[&Path], destination_dir: &Path, is_copy: bool) -> Vec<String> {
  let sources = sources.iter().map(|source| path_string(source)).collect();
  transfer_conflicts(sources, path_string(destination_dir), is_copy)
    .into_iter()
    .map(|conflict| conflict.path)
    .collect()
}

#[cfg(target_os = "windows")]
#[test]
fn a_move_never_replaces_a_link_that_leads_nowhere() {
  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_move_onto_a_dangling_link");
  fs::remove_file(destination_dir.join("notes.txt")).expect("should make room for a link");
  fs::create_dir_all(test_root.join("gone")).expect("should create folder");
  let linked = create_junction(&destination_dir.join("notes.txt"), &test_root.join("gone"));
  fs::remove_dir(test_root.join("gone")).expect("should remove the junction's folder");
  if !linked {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Taken for what it leads to, the link counted as no item, and the move replaced it for good.
  let notes = source_dir.join("notes.txt");
  let conflicts = conflict_paths(&[&notes], &destination_dir, false);
  let moved = [ConflictPolicy::Fail, ConflictPolicy::KeepBoth].map(|policy| {
    move_item(&notes, &destination_dir, None, policy, &mut TransferProgress::silent()).map(|result| result.destination)
  });
  let destination_items = listing(&destination_dir);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(conflicts, [path_string(&notes)]);
  assert_eq!(moved, [Err(taken_error("notes.txt")), Ok(Some(path_string(&destination_dir.join("notes.001.txt"))))]);
  assert_eq!(destination_items, ["notes.001.txt=new", "notes.txt@"]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_copy_never_writes_through_a_file_link_that_leads_nowhere() {
  let (test_root, source_dir, destination_dir) = create_conflict_fixture("grayspace_copy_onto_a_dangling_link");
  fs::remove_file(destination_dir.join("notes.txt")).expect("should make room for a link");
  fs::create_dir_all(test_root.join("elsewhere")).expect("should create folder");
  // A link to a file needs Developer Mode or an elevated process.
  let elsewhere_notes = test_root.join("elsewhere").join("notes.txt");
  if std::os::windows::fs::symlink_file(elsewhere_notes, destination_dir.join("notes.txt")).is_err() {
    eprintln!("skipped: cannot create a symlink here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Taken for what it leads to, the link counted as no item, and the copy wrote through it into the
  // folder it leads to.
  let notes = source_dir.join("notes.txt");
  let conflicts = conflict_paths(&[&notes], &destination_dir, true);
  let copied = [ConflictPolicy::Fail, ConflictPolicy::KeepBoth]
    .map(|policy| copy_item(&notes, &destination_dir, policy, &mut TransferProgress::silent()));
  // The link goes to the Recycle Bin, and the copy takes its place.
  let replaced = copy_item(&notes, &destination_dir, ConflictPolicy::Replace, &mut TransferProgress::silent());
  let destination_items = listing(&destination_dir);
  let elsewhere_items = listing(&test_root.join("elsewhere"));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(conflicts, [path_string(&notes)]);
  assert_eq!(copied, [Err(taken_error("notes.txt")), Ok(Some(destination_dir.join("notes.001.txt")))]);
  assert_eq!(replaced, Ok(Some(destination_dir.join("notes.txt"))));
  assert_eq!(destination_items, ["notes.001.txt=new", "notes.txt=new"]);
  assert!(elsewhere_items.is_empty(), "nothing should be written where the link leads: {elsewhere_items:?}");
}

#[cfg(target_os = "windows")]
#[test]
fn a_link_to_the_item_itself_at_the_destination_is_a_conflict_that_replace_settles() {
  let test_root = unique_test_root("grayspace_transfer_onto_a_link_to_itself");
  let (source_dir, destination_dir) = (test_root.join("source"), test_root.join("destination"));
  let photos = source_dir.join("photos");
  fs::create_dir_all(&photos).expect("should create source folder");
  fs::write(photos.join("a.txt"), "a").expect("should create file");
  fs::create_dir_all(&destination_dir).expect("should create destination folder");
  if !create_junction(&destination_dir.join("photos"), &photos) {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Taken for the item itself, the link made a move do nothing and a copy keep both, without asking.
  let conflicts: Vec<(String, bool)> =
    transfer_conflicts(vec![path_string(&photos)], path_string(&destination_dir), false)
      .into_iter()
      .map(|conflict| (conflict.path, conflict.merges_folders))
      .collect();
  let refused = [
    move_item(&photos, &destination_dir, None, ConflictPolicy::Fail, &mut TransferProgress::silent()).err(),
    copy_item(&photos, &destination_dir, ConflictPolicy::Fail, &mut TransferProgress::silent()).err(),
  ];
  // The link goes to the Recycle Bin, and the folder takes its place.
  let replaced = move_item(&photos, &destination_dir, None, ConflictPolicy::Replace, &mut TransferProgress::silent())
    .map(|result| result.destination);
  let source_items = listing(&source_dir);
  let destination_items = listing(&destination_dir);
  let moved_items = listing(&destination_dir.join("photos"));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(conflicts, [(path_string(&photos), false)]);
  assert_eq!(refused, [Some(taken_error("photos")), Some(taken_error("photos"))]);
  assert_eq!(replaced, Ok(Some(path_string(&destination_dir.join("photos")))));
  assert!(source_items.is_empty(), "the folder should have moved: {source_items:?}");
  assert_eq!(destination_items, ["photos/"]);
  assert_eq!(moved_items, ["a.txt=a"]);
}

/// The outcomes of moving, then copying, `name` from `source_dir` into `destination_dir` with Replace.
#[cfg(target_os = "windows")]
fn replace_both_ways(source_dir: &Path, destination_dir: &Path, name: &str) -> [Result<(), String>; 2] {
  let source = source_dir.join(name);
  [
    move_item(&source, destination_dir, None, ConflictPolicy::Replace, &mut TransferProgress::silent()).map(|_| ()),
    copy_item(&source, destination_dir, ConflictPolicy::Replace, &mut TransferProgress::silent()).map(|_| ()),
  ]
}

#[cfg(target_os = "windows")]
#[test]
fn replace_refuses_a_link_that_leads_to_the_item_or_through_it() {
  let test_root = unique_test_root("grayspace_replace_with_a_link_to_it");
  let [source_dir, destination_dir, real] = ["source", "destination", "real"].map(|name| test_root.join(name));
  fs::create_dir_all(&source_dir).expect("should create source folder");
  fs::create_dir_all(destination_dir.join("photos")).expect("should create destination folder");
  fs::write(destination_dir.join("photos").join("keep.txt"), "keep").expect("should create file");
  fs::create_dir_all(destination_dir.join("relayed")).expect("should create destination folder");
  fs::create_dir_all(real.join("sub")).expect("should create folder");
  fs::write(real.join("sub").join("keep.txt"), "keep").expect("should create file");
  // photos leads to the folder it would replace, current to the link it would replace, inner into
  // the folder through the link it would replace, and relayed to the folder through another link.
  let linked = [
    (destination_dir.join("current"), real.clone()),
    (destination_dir.join("inner"), real.clone()),
    (test_root.join("relay"), destination_dir.join("relayed")),
    (source_dir.join("photos"), destination_dir.join("photos")),
    (source_dir.join("current"), destination_dir.join("current")),
    (source_dir.join("inner"), destination_dir.join("inner").join("sub")),
    (source_dir.join("relayed"), test_root.join("relay")),
  ]
  .iter()
  .all(|(link, target)| create_junction(link, target));
  if !linked {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Moved into the place of the item, each link would lead to itself once that item went to the
  // Recycle Bin.
  let names = ["photos", "current", "inner", "relayed"];
  let refused = names.map(|name| replace_both_ways(&source_dir, &destination_dir, name));
  let source_items = listing(&source_dir);
  let destination_items = listing(&destination_dir);
  let reached = [listing(&destination_dir.join("photos")), listing(&destination_dir.join("current").join("sub"))];
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let refusal =
    |name: &str| Err(format!("Cannot replace '{}' with a link to it.", destination_dir.join(name).display()));
  assert_eq!(refused, names.map(|name| [refusal(name), refusal(name)]));
  assert_eq!(source_items, ["current@", "inner@", "photos@", "relayed@"]);
  assert_eq!(destination_items, ["current@", "inner@", "photos/", "relayed/"]);
  assert_eq!(reached, [["keep.txt=keep"], ["keep.txt=keep"]]);
}

#[cfg(target_os = "windows")]
#[test]
fn replace_refuses_a_file_link_to_the_file_or_link_it_would_replace() {
  let test_root = unique_test_root("grayspace_replace_with_a_file_link_to_it");
  let (source_dir, destination_dir) = (test_root.join("source"), test_root.join("destination"));
  fs::create_dir_all(&source_dir).expect("should create source folder");
  fs::create_dir_all(&destination_dir).expect("should create destination folder");
  fs::write(destination_dir.join("notes.txt"), "notes").expect("should create file");
  fs::write(test_root.join("real.txt"), "real").expect("should create file");
  // A link to a file needs Developer Mode or an elevated process.
  let linked = [
    (destination_dir.join("current.txt"), test_root.join("real.txt")),
    (source_dir.join("notes.txt"), destination_dir.join("notes.txt")),
    (source_dir.join("current.txt"), destination_dir.join("current.txt")),
  ]
  .iter()
  .all(|(link, target)| std::os::windows::fs::symlink_file(target, link).is_ok());
  if !linked {
    eprintln!("skipped: cannot create a symlink here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  let names = ["notes.txt", "current.txt"];
  let refused = names.map(|name| replace_both_ways(&source_dir, &destination_dir, name));
  let source_items = listing(&source_dir);
  let destination_items = listing(&destination_dir);
  let reached = fs::read_to_string(destination_dir.join("current.txt"));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let refusal =
    |name: &str| Err(format!("Cannot replace '{}' with a link to it.", destination_dir.join(name).display()));
  assert_eq!(refused, names.map(|name| [refusal(name), refusal(name)]));
  assert_eq!(source_items, ["current.txt@", "notes.txt@"]);
  assert_eq!(destination_items, ["current.txt@", "notes.txt=notes"]);
  assert_eq!(reached.ok(), Some("real".to_string()));
}

#[cfg(target_os = "windows")]
#[test]
fn replace_swaps_a_link_for_another_that_leads_to_the_same_folder() {
  let test_root = unique_test_root("grayspace_replace_link_with_link");
  let (source_dir, destination_dir, photos) =
    (test_root.join("source"), test_root.join("destination"), test_root.join("photos"));
  fs::create_dir_all(&source_dir).expect("should create source folder");
  fs::create_dir_all(&destination_dir).expect("should create destination folder");
  fs::create_dir_all(&photos).expect("should create folder");
  fs::write(photos.join("keep.txt"), "keep").expect("should create file");
  if !create_junction(&source_dir.join("shortcut"), &photos)
    || !create_junction(&destination_dir.join("shortcut"), &photos)
  {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Only the link there goes to the Recycle Bin; the folder both lead to stays.
  let source = source_dir.join("shortcut");
  let moved = move_item(&source, &destination_dir, None, ConflictPolicy::Replace, &mut TransferProgress::silent())
    .map(|result| result.destination);
  let source_items = listing(&source_dir);
  let destination_items = listing(&destination_dir);
  let photos_items = listing(&photos);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(moved, Ok(Some(path_string(&destination_dir.join("shortcut")))));
  assert!(source_items.is_empty(), "the link should have moved: {source_items:?}");
  assert_eq!(destination_items, ["shortcut@"]);
  assert_eq!(photos_items, ["keep.txt=keep"]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_link_that_leads_nowhere_moves_as_itself() {
  let test_root = unique_test_root("grayspace_move_links");
  let (source_dir, destination_dir) = (test_root.join("source"), test_root.join("destination"));
  fs::create_dir_all(&source_dir).expect("should create source folder");
  fs::create_dir_all(&destination_dir).expect("should create destination folder");
  fs::write(destination_dir.join("keep.txt"), "keep").expect("should create file");
  fs::create_dir_all(test_root.join("gone")).expect("should create folder");
  let linked = create_junction(&source_dir.join("lost"), &test_root.join("gone"));
  fs::remove_dir(test_root.join("gone")).expect("should remove the junction's folder");
  if !linked {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Taken for what it leads to, the link seemed not to be there.
  let lost = source_dir.join("lost");
  let moved = move_item(&lost, &destination_dir, None, ConflictPolicy::Fail, &mut TransferProgress::silent())
    .map(|result| result.destination);
  let source_items = listing(&source_dir);
  let destination_items = listing(&destination_dir);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(moved, Ok(Some(path_string(&destination_dir.join("lost")))));
  assert!(source_items.is_empty(), "the link should have moved: {source_items:?}");
  assert_eq!(destination_items, ["keep.txt=keep", "lost@"]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_link_to_a_folder_goes_into_it_no_more_than_the_folder_does() {
  let test_root = unique_test_root("grayspace_transfer_a_link_into_its_folder");
  let (source_dir, destination_dir) = (test_root.join("source"), test_root.join("destination"));
  let (inbox, shortcut) = (source_dir.join("inbox"), test_root.join("shortcut"));
  fs::create_dir_all(destination_dir.join("free")).expect("should create destination folder");
  fs::create_dir_all(destination_dir.join("sub").join("inbox")).expect("should create destination folders");
  fs::create_dir_all(&source_dir).expect("should create source folder");
  if !create_junction(&inbox, &destination_dir) || !create_junction(&shortcut, &inbox) {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Moved into a folder reached through it, as 'inbox\free' is, or 'shortcut\free' through a link to
  // it, the link would land where it leads, the path given back would name nothing, so undo would
  // fail, and Replace would leave it under its staging name. The folder it leads to, spelled
  // directly, is refused too, as telling the two apart would take resolving paths link by link.
  let refused = [
    move_item(&inbox, &destination_dir, None, ConflictPolicy::Fail, &mut TransferProgress::silent()).err(),
    move_item(&inbox, &destination_dir.join("free"), None, ConflictPolicy::Fail, &mut TransferProgress::silent()).err(),
    move_item(&inbox, &inbox.join("free"), None, ConflictPolicy::Fail, &mut TransferProgress::silent()).err(),
    move_item(&inbox, &inbox.join("sub"), None, ConflictPolicy::Replace, &mut TransferProgress::silent()).err(),
    copy_item(&inbox, &inbox.join("free"), ConflictPolicy::Fail, &mut TransferProgress::silent()).err(),
    move_item(&inbox, &shortcut.join("free"), None, ConflictPolicy::Fail, &mut TransferProgress::silent()).err(),
  ];
  let source_items = listing(&source_dir);
  let free_items = listing(&destination_dir.join("free"));
  let sub_items = listing(&destination_dir.join("sub"));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let into_itself = |verb: &str| Some(format!("Cannot {verb} '{}' into a folder inside it.", inbox.display()));
  assert_eq!(refused, [
    Some(format!("Cannot move '{}' into itself.", inbox.display())),
    into_itself("move"),
    into_itself("move"),
    into_itself("move"),
    into_itself("copy"),
    into_itself("move"),
  ]);
  assert_eq!(source_items, ["inbox@"]);
  assert!(free_items.is_empty(), "nothing should have moved in: {free_items:?}");
  assert_eq!(sub_items, ["inbox/"]);
}

#[cfg(target_os = "windows")]
#[test]
fn an_item_named_through_a_link_or_in_another_case_is_already_in_place() {
  let test_root = unique_test_root("grayspace_transfer_same_item_another_way");
  let real = test_root.join("real");
  fs::create_dir_all(&real).expect("should create folder");
  fs::write(real.join("notes.txt"), "notes").expect("should create file");
  let link = test_root.join("link");
  if !create_junction(&link, &real) {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Panes keep a folder as it was typed or reached, so one item can come spelled several ways.
  let linked_notes = link.join("notes.txt");
  let shouted_real = test_root.join("REAL");
  let conflicts = conflict_paths(&[&linked_notes], &real, false);
  let moved = [(&linked_notes, &real), (&real.join("notes.txt"), &shouted_real)].map(|(source, destination)| {
    move_item(source, destination, None, ConflictPolicy::Fail, &mut TransferProgress::silent())
      .map(|result| result.destination)
  });
  let copied = copy_item(&linked_notes, &real, ConflictPolicy::Fail, &mut TransferProgress::silent());
  let real_items = listing(&real);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert!(conflicts.is_empty(), "no source should be taken for a conflict: {conflicts:?}");
  assert_eq!(moved, [Ok(None), Ok(None)]);
  assert_eq!(copied, Ok(Some(real.join("notes.001.txt"))));
  assert_eq!(real_items, ["notes.001.txt=notes", "notes.txt=notes"]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_name_with_a_wildcard_names_no_item() {
  let test_root = unique_test_root("grayspace_wildcard_names");
  let photos = test_root.join("photos");
  fs::create_dir_all(&photos).expect("should create folder");

  // A link's target can hold any name, and leads_through looks each one up: FindFirstFileW, which
  // takes the name for a pattern, matched 'phot?s' to 'photos'.
  let same = ["phot?s", "p*", "phot<", "photo>", "photos\""].map(|name| is_same_entry(&test_root.join(name), &photos));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(same, [false; 5]);
}

/// A junction made like Windows' compatibility junctions (Documents\My Music): it opens, but
/// listing it is denied to everyone. fs::remove_dir_all fails on it; fs::remove_dir takes it away.
#[cfg(target_os = "windows")]
fn create_unlistable_junction(link: &Path, target: &Path) -> bool {
  create_junction(link, target)
    && std::process::Command::new("icacls")
      .arg(link)
      .args(["/deny", "*S-1-1-0:(RD)", "/L"])
      .output()
      .is_ok_and(|output| output.status.success())
}

#[cfg(target_os = "windows")]
#[test]
fn a_copy_leaves_out_the_links_inside_it_that_it_cannot_follow() {
  let test_root = unique_test_root("grayspace_copy_unfollowable_links");
  let documents = test_root.join("Documents");
  for folder in ["Documents", "destination", "replacing", "Music", "Photos", "gone"] {
    fs::create_dir_all(test_root.join(folder)).expect("should create folder");
  }
  fs::write(documents.join("notes.txt"), "notes").expect("should create file");
  fs::write(test_root.join("replacing").join("Documents"), "old").expect("should create file");
  fs::write(test_root.join("Music").join("song.txt"), "song").expect("should create file");
  fs::write(test_root.join("Photos").join("photo.txt"), "photo").expect("should create file");
  let my_music = documents.join("My Music");
  let linked = create_unlistable_junction(&my_music, &test_root.join("Music"))
    && create_junction(&documents.join("Old"), &test_root.join("gone"))
    && create_junction(&documents.join("Back"), &documents)
    && create_junction(&documents.join("Photos"), &test_root.join("Photos"));
  fs::remove_dir(test_root.join("gone")).expect("should remove the junction's folder");
  if !linked {
    eprintln!("skipped: cannot create the junctions here");
    let _ = fs::remove_dir(&my_music);
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // A copy of Documents stopped at My Music. The copy still follows a link it can follow, also when
  // it takes the place of an item with its name.
  let copy_into = |destination_dir: &Path, policy: ConflictPolicy| {
    let mut progress = TransferProgress::silent();
    let left_out = import_paths_core(&[path_string(&documents)], destination_dir, policy, &mut progress)
      .and_then(|mut result| result.errors.pop().map_or(Ok(result.left_out_links), Err));
    // A folder a wrong copy didn't make lists as empty: a panic here would leave the unlistable
    // junction behind, which fs::remove_dir_all can't delete.
    let list = |dir: &Path| if dir.is_dir() { listing(dir) } else { Vec::new() };
    let copied_documents = destination_dir.join("Documents");
    let copied_items = [list(&copied_documents), list(&copied_documents.join("Photos"))];
    (left_out, copied_items, progress.bytes_done, progress.bytes_total)
  };
  let copies = [
    copy_into(&test_root.join("destination"), ConflictPolicy::Fail),
    copy_into(&test_root.join("replacing"), ConflictPolicy::Replace),
  ];
  let _ = fs::remove_dir(&my_music);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  for (left_out, copied_items, bytes_done, bytes_total) in copies {
    assert_eq!(left_out, Ok(["Back", "My Music", "Old"].map(|name| path_string(&documents.join(name))).to_vec()));
    assert_eq!(copied_items, [vec!["Photos/", "notes.txt=notes"], vec!["photo.txt=photo"]]);
    assert_eq!((bytes_done, bytes_total), (10, 10));
  }
}

#[cfg(target_os = "windows")]
#[test]
fn a_copy_leaves_out_a_link_it_is_given_that_leads_nowhere_or_cannot_be_listed() {
  let test_root = unique_test_root("grayspace_copy_given_dead_ends");
  let (source_dir, music) = (test_root.join("source"), test_root.join("Music"));
  let [destination_dir, taken, replacing] = ["destination", "taken", "replacing"].map(|name| test_root.join(name));
  for folder in [&source_dir, &music, &test_root.join("Photos"), &destination_dir, &test_root.join("gone")] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  for (name, contents) in [("a.txt", "a"), ("z.txt", "z")] {
    fs::write(source_dir.join(name), contents).expect("should create file");
  }
  // The names of the links, taken by items of their own.
  for folder in [&taken, &replacing] {
    fs::create_dir_all(folder.join("My Music")).expect("should create folder");
    fs::create_dir_all(folder.join("Photos")).expect("should create folder");
    fs::write(folder.join("Old"), "old").expect("should create file");
  }
  let [my_music, old, photos] = ["My Music", "Old", "Photos"].map(|name| source_dir.join(name));
  let linked = create_unlistable_junction(&my_music, &music)
    && create_junction(&old, &test_root.join("gone"))
    && create_junction(&photos, &test_root.join("Photos"));
  fs::remove_dir(test_root.join("gone")).expect("should remove the junction's folder");
  if !linked {
    eprintln!("skipped: cannot create the junctions here");
    let _ = fs::remove_dir(&my_music);
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Each link stopped the copy with a raw error, and z.txt wasn't copied; My Music left an empty
  // folder behind. Copied one at a time, they were asked about when their names were taken, and
  // only then failed.
  let sources = ["a.txt", "My Music", "Old", "z.txt"].map(|name| path_string(&source_dir.join(name)));
  let copy_into = |destination_dir: &Path, policy: ConflictPolicy| {
    let mut progress = TransferProgress::silent();
    let copied = import_paths_core(&sources, destination_dir, policy, &mut progress)
      .map(|result| (result.copied_paths.len(), result.skipped_paths, result.left_out_links, result.errors));
    (copied, progress.items_done)
  };
  let copies = [
    copy_into(&destination_dir, ConflictPolicy::Fail),
    copy_into(&taken, ConflictPolicy::Fail),
    copy_into(&replacing, ConflictPolicy::Replace),
  ];
  let destination_items = [&destination_dir, &taken, &replacing].map(|folder| listing(folder));
  // A link that leads somewhere is asked about as any item is.
  let conflicts = [true, false].map(|is_copy| conflict_paths(&[&my_music, &old, &photos], &taken, is_copy));
  // Past that check, as when a link breaks after it, the copy tells why it fails.
  let refused = [&my_music, &old].map(|link| {
    copy_item(link, &destination_dir, ConflictPolicy::Fail, &mut TransferProgress::silent())
  });
  let _ = fs::remove_dir(&my_music);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let paths = |links: &[&Path]| links.iter().map(|link| path_string(link)).collect::<Vec<_>>();
  let left_out = Ok((2, vec![], paths(&[&my_music, &old]), vec![]));
  assert_eq!(copies, [(left_out.clone(), 4), (left_out.clone(), 4), (left_out, 4)]);
  let kept = vec!["My Music/", "Old=old", "Photos/", "a.txt=a", "z.txt=z"];
  assert_eq!(destination_items, [vec!["a.txt=a", "z.txt=z"], kept.clone(), kept]);
  assert_eq!(conflicts, [paths(&[&photos]), paths(&[&my_music, &old, &photos])]);
  let refusal = |link: &Path, target: &Path, why: &str| {
    format!("Cannot copy the link '{}': it leads to '{}', which {why}.", link.display(), target.display())
  };
  // It found My Music out only when it listed it, with the folder for it made.
  let music_refusal = refusal(&my_music, &music, "can't be listed through it");
  assert_eq!(refused, [
    Err(format!("'{}' was not copied in full: {music_refusal}", my_music.display())),
    Err(refusal(&old, &test_root.join("gone"), "can't be reached")),
  ]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_cancelled_copy_stops_before_a_link_it_would_leave_out() {
  let test_root = unique_test_root("grayspace_copy_cancelled_before_dead_ends");
  let (old, notes, destination_dir) =
    (test_root.join("Old"), test_root.join("notes.txt"), test_root.join("destination"));
  for folder in [&destination_dir, &test_root.join("gone")] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  fs::write(&notes, "notes").expect("should create file");
  let linked = create_junction(&old, &test_root.join("gone"));
  fs::remove_dir(test_root.join("gone")).expect("should remove the junction's folder");
  if !linked {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Only copy_item noticed a cancel, which a link left out never reaches. So the copy still followed
  // each such link, measuring and then copying, and each time could wait out a network drive.
  let mut progress = TransferProgress::silent();
  progress.cancelled.store(true, Ordering::Relaxed);
  let sources = [path_string(&old), path_string(&notes)];
  let copied = import_paths_core(&sources, &destination_dir, ConflictPolicy::Fail, &mut progress)
    .map(|result| (result.copied_paths, result.left_out_links, result.errors));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(copied, Ok((vec![], vec![], vec![])));
  assert_eq!((progress.items_done, progress.bytes_total), (0, 0));
}

#[cfg(target_os = "windows")]
#[test]
fn a_copy_fails_at_a_real_folder_it_cannot_list_rather_than_leave_it_out() {
  let test_root = unique_test_root("grayspace_copy_unlistable_folder");
  let (documents, music) = (test_root.join("Documents"), test_root.join("Music"));
  let (locked, destination_dir) = (music.join("locked"), test_root.join("destination"));
  let (taken, missing) = (test_root.join("taken"), test_root.join("missing"));
  for folder in [&documents, &locked, &destination_dir, &taken.join("locked"), &test_root.join("gone")] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  fs::write(documents.join("notes.txt"), "notes").expect("should create file");
  let icacls = |args: &[&str]| {
    std::process::Command::new("icacls")
      .arg(&locked)
      .args(args)
      .output()
      .is_ok_and(|output| output.status.success())
  };
  let ready = create_junction(&documents.join("Old"), &test_root.join("gone")) && icacls(&["/deny", "*S-1-1-0:(RD)"]);
  fs::remove_dir(test_root.join("gone")).expect("should remove the junction's folder");
  if !ready {
    eprintln!("skipped: cannot create the junction or deny listing here");
    icacls(&["/remove:d", "*S-1-1-0"]);
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // What a link leads to stays where it is; a folder left out would be lost from the copy. What was
  // copied besides it stays, and so does the word about the links left out of that.
  let mut progress = TransferProgress::silent();
  let sources = [path_string(&documents), path_string(&music)];
  let copied = import_paths_core(&sources, &destination_dir, ConflictPolicy::Fail, &mut progress);
  // Neither that folder nor a missing item is a link that leads nowhere, which a copy leaves out
  // without asking about it.
  let given_alone = [&locked, &missing].map(|source| {
    let mut progress = TransferProgress::silent();
    import_paths_core(&[path_string(source)], &destination_dir, ConflictPolicy::Fail, &mut progress)
      .map(|result| (result.left_out_links, result.errors.concat()))
  });
  let conflicts = [true, false].map(|is_copy| conflict_paths(&[&locked], &taken, is_copy));
  icacls(&["/remove:d", "*S-1-1-0"]);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let result = copied.expect("the copy should tell what it did");
  assert_eq!(result.copied_paths, [path_string(&destination_dir.join("Documents"))]);
  assert_eq!(result.left_out_links, [path_string(&documents.join("Old"))]);
  let error = result.errors.concat();
  let start = format!("'{}' was not copied in full: '{}': ", music.display(), locked.display());
  assert!(error.starts_with(&start) && error.ends_with("(os error 5)"), "{error}");
  let [locked_alone, missing_alone] = given_alone;
  let (left_out, error) = locked_alone.expect("the copy should tell what it did");
  assert!(left_out.is_empty() && error.ends_with("(os error 5)"), "{left_out:?}: {error}");
  assert_eq!(missing_alone, Ok((vec![], missing_error(&missing))));
  assert_eq!(conflicts, [[path_string(&locked)], [path_string(&locked)]]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_copy_counts_the_bytes_a_link_brings_in_and_none_for_a_link_it_leaves_out() {
  let test_root = unique_test_root("grayspace_copy_link_bytes");
  let (project, backup) = (test_root.join("Project"), test_root.join("Backup"));
  let earlier_copy = backup.join("again").join("Project");
  for folder in [&project, &earlier_copy, &backup.join("linked")] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  fs::write(project.join("notes.txt"), "notes").expect("should create file");
  fs::write(backup.join("archive.bin"), [0u8; 1000]).expect("should create file");
  fs::write(earlier_copy.join("old.bin"), [0u8; 100]).expect("should create file");
  // backup link leads to a folder that holds every copy below; previous leads to the earlier copy,
  // which only a merge writes into. In linked, a link to the earlier copy has the copy's name: a
  // Replace swaps it for a new copy.
  let linked = create_junction(&project.join("backup link"), &backup)
    && create_junction(&project.join("previous"), &earlier_copy)
    && create_junction(&backup.join("linked").join("Project"), &earlier_copy);
  if !linked {
    eprintln!("skipped: cannot create the junctions here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // The count followed the links the copy left out, and the copy ended near 0%. Counting as if
  // every copy merged into the folder of its name, Keep both and the swap ended far past 100%.
  let copy_into = |destination_dir: &Path, policy: ConflictPolicy| {
    let mut progress = TransferProgress::silent();
    let left_out = import_paths_core(&[path_string(&project)], destination_dir, policy, &mut progress)
      .and_then(|mut result| result.errors.pop().map_or(Ok(result.left_out_links), Err));
    (left_out, progress.bytes_done, progress.bytes_total)
  };
  let copies = [
    copy_into(&backup, ConflictPolicy::Fail),
    copy_into(&backup.join("again"), ConflictPolicy::KeepBoth),
    copy_into(&backup.join("linked"), ConflictPolicy::Replace),
    copy_into(&backup.join("again"), ConflictPolicy::Replace),
  ];
  let swapped_in = fs::symlink_metadata(backup.join("linked").join("Project")).is_ok_and(|metadata| metadata.is_dir());
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let left_out = |names: &[&str]| Ok(names.iter().map(|name| path_string(&project.join(name))).collect::<Vec<_>>());
  assert_eq!(copies, [
    (left_out(&["backup link"]), 105, 105),
    (left_out(&["backup link"]), 105, 105),
    (left_out(&["backup link"]), 105, 105),
    (left_out(&["backup link", "previous"]), 5, 5),
  ]);
  assert!(swapped_in);
}

#[cfg(target_os = "windows")]
#[test]
fn a_merge_counts_the_bytes_of_a_folder_it_puts_in_place_of_a_link() {
  let test_root = unique_test_root("grayspace_merge_staged_bytes");
  let (library, music) = (test_root.join("Library").join("Playlists"), test_root.join("Music"));
  let destination_dir = test_root.join("destination");
  for folder in [&library, &music.join("Playlists"), &destination_dir.join("Music")] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  fs::write(library.join("all.m3u"), [0u8; 1000]).expect("should create file");
  fs::write(music.join("Playlists").join("new.m3u"), "new").expect("should create file");
  // The destination's Playlists is a link to the library's. The copied Playlists, a real folder,
  // holds a link to the library's too, and one to the destination.
  let linked = create_junction(&destination_dir.join("Music").join("Playlists"), &library)
    && create_junction(&music.join("Playlists").join("library"), &library)
    && create_junction(&music.join("Playlists").join("up"), &destination_dir);
  if !linked {
    eprintln!("skipped: cannot create the junctions here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // The merge copies Playlists beside the link it replaces, so the copy follows library and leaves
  // up out. The count went through the link instead, took library for a link into the copy, and
  // the copy ended at 33433%.
  let mut progress = TransferProgress::silent();
  let left_out = import_paths_core(&[path_string(&music)], &destination_dir, ConflictPolicy::Replace, &mut progress)
    .and_then(|mut result| result.errors.pop().map_or(Ok(result.left_out_links), Err));
  let copied_playlists = listing(&destination_dir.join("Music").join("Playlists"));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(left_out, Ok(vec![path_string(&music.join("Playlists").join("up"))]));
  assert_eq!(copied_playlists, ["library/", "new.m3u=new"]);
  assert_eq!((progress.bytes_done, progress.bytes_total), (1003, 1003));
}

#[cfg(target_os = "windows")]
#[test]
fn a_replace_counts_the_bytes_of_a_folder_link_it_puts_in_place_of_a_folder() {
  let test_root = unique_test_root("grayspace_replace_link_bytes");
  let (library, backup) = (test_root.join("Library").join("Photos"), test_root.join("Backup"));
  let old_photos = backup.join("Photos");
  for folder in [&library, &old_photos] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  fs::write(library.join("new.jpg"), "new").expect("should create file");
  fs::write(old_photos.join("old.jpg"), [0u8; 1000]).expect("should create file");
  // Photos, a link to the library's, takes the place of a real folder of its name. The library
  // holds a link to that old folder, which the copy follows before the old folder goes.
  let linked = create_junction(&test_root.join("Photos"), &library)
    && create_junction(&library.join("previous"), &old_photos);
  if !linked {
    eprintln!("skipped: cannot create the junctions here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Counted as if it merged into the old folder, previous was a link into the copy.
  let mut progress = TransferProgress::silent();
  let photos = path_string(&test_root.join("Photos"));
  let left_out = import_paths_core(&[photos], &backup, ConflictPolicy::Replace, &mut progress)
    .and_then(|mut result| result.errors.pop().map_or(Ok(result.left_out_links), Err));
  let copied_photos = listing(&old_photos);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(left_out, Ok(Vec::new()));
  assert_eq!(copied_photos, ["new.jpg=new", "previous/"]);
  assert_eq!((progress.bytes_done, progress.bytes_total), (1003, 1003));
}

#[cfg(target_os = "windows")]
#[test]
fn a_replace_that_takes_back_its_staged_copy_reports_no_links_left_out_of_it() {
  use std::os::windows::fs::OpenOptionsExt;

  let test_root = unique_test_root("grayspace_replace_left_out_links");
  let (kept, docs, photos) = (test_root.join("Kept"), test_root.join("Docs"), test_root.join("Photos"));
  let (zlocked, gone) = (docs.join("zlocked"), test_root.join("gone"));
  for folder in [&kept, &zlocked, &photos, &gone, &test_root.join("replacing"), &test_root.join("locked")] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  fs::write(photos.join("photo.txt"), "photo").expect("should create file");
  let old_items = [test_root.join("replacing").join("Docs"), test_root.join("locked").join("Photos")];
  for old_item in &old_items {
    fs::write(old_item, "old").expect("should create file");
  }
  let icacls = |args: &[&str]| {
    std::process::Command::new("icacls")
      .arg(&zlocked)
      .args(args)
      .output()
      .is_ok_and(|output| output.status.success())
  };
  let ready = [&kept, &docs, &photos].iter().all(|folder| create_junction(&folder.join("Old"), &gone))
    && icacls(&["/deny", "*S-1-1-0:(RD)"]);
  fs::remove_dir(&gone).expect("should remove the junctions' folder");
  if !ready {
    eprintln!("skipped: cannot create the junctions or deny listing here");
    icacls(&["/remove:d", "*S-1-1-0"]);
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Each staged copy left Old out and was then removed: its copy failed at zlocked, or the old
  // item, held open, couldn't go to the Recycle Bin. The warning named a link of a copy now gone.
  // Kept, copied before it and kept, still has its Old named.
  let replace_into = |sources: [&PathBuf; 2], destination_dir: &Path| {
    let mut progress = TransferProgress::silent();
    let sources = sources.map(|source| path_string(source));
    import_paths_core(&sources, destination_dir, ConflictPolicy::Replace, &mut progress)
      .map(|result| (result.copied_paths.len(), result.left_out_links, !result.errors.is_empty()))
  };
  let failed_copy = replace_into([&kept, &docs], &test_root.join("replacing"));
  // Only that copy needs zlocked unlistable, and a failed lock below must not leave it so.
  icacls(&["/remove:d", "*S-1-1-0"]);
  let lock = fs::OpenOptions::new().read(true).share_mode(0).open(&old_items[1]).expect("should lock the file");
  let failed_recycle = replace_into([&kept, &photos], &test_root.join("locked"));
  drop(lock);
  let old_contents = old_items.each_ref().map(|old_item| fs::read_to_string(old_item).unwrap_or_default());
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let kept_named = Ok((1, vec![path_string(&kept.join("Old"))], true));
  assert_eq!([failed_copy, failed_recycle], [kept_named.clone(), kept_named]);
  assert_eq!(old_contents, ["old", "old"]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_replace_whose_staged_copy_stays_still_names_the_links_left_out_of_it() {
  let test_root = unique_test_root("grayspace_replace_stuck_staging");
  let (docs, photos, stuck) = (test_root.join("Docs"), test_root.join("Photos"), test_root.join("stuck"));
  let (zlocked, gone) = (docs.join("zlocked"), test_root.join("gone"));
  for folder in [&zlocked, &photos, &stuck, &gone] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  fs::write(photos.join("photo.txt"), "photo").expect("should create file");
  for name in ["Docs", "Photos"] {
    fs::write(stuck.join(name), "old").expect("should create file");
  }
  let icacls = |path: &Path, args: &[&str]| {
    std::process::Command::new("icacls")
      .arg(path)
      .args(args)
      .output()
      .is_ok_and(|output| output.status.success())
  };
  let remove_denials = || {
    for path in [&zlocked, &stuck] {
      icacls(path, &["/remove:d", "*S-1-1-0"]);
    }
  };
  // Nothing in stuck can be deleted: neither its old items nor the staged copies made in it.
  let ready = create_junction(&docs.join("Old"), &gone)
    && create_junction(&photos.join("Old"), &gone)
    && icacls(&zlocked, &["/deny", "*S-1-1-0:(RD)"])
    && icacls(&stuck, &["/deny", "*S-1-1-0:(OI)(CI)(DE,DC)"]);
  fs::remove_dir(&gone).expect("should remove the junctions' folder");
  if !ready {
    eprintln!("skipped: cannot create the junctions or deny access here");
    remove_denials();
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // The copy of Docs failed at zlocked; that of Photos was made, but the old Photos couldn't go to
  // the Recycle Bin. Neither staged copy could be removed, so each stays without its Old.
  let replace_into = |source: &Path| {
    let mut progress = TransferProgress::silent();
    import_paths_core(&[path_string(source)], &stuck, ConflictPolicy::Replace, &mut progress)
      .map(|result| (result.left_out_links, !result.errors.is_empty()))
  };
  let results = [replace_into(&docs), replace_into(&photos)];
  remove_denials();
  let staged_count = listing(&stuck).iter().filter(|item| item.starts_with(".grayspace-")).count();
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let named = |source: &Path| Ok((vec![path_string(&source.join("Old"))], true));
  assert_eq!(results, [named(&docs), named(&photos)]);
  assert_eq!(staged_count, 2);
}

#[cfg(target_os = "windows")]
#[test]
fn a_move_across_drives_refuses_the_links_a_copy_leaves_out_and_keeps_its_source() {
  let test_root = unique_test_root("grayspace_move_unfollowable_links");
  let destination_dir = test_root.join("destination");
  let folders = ["unlistable", "lost", "looping", "into"];
  for folder in folders.into_iter().chain(["destination", "Music", "gone"]) {
    fs::create_dir_all(test_root.join(folder)).expect("should create folder");
  }
  for folder in folders {
    fs::write(test_root.join(folder).join("notes.txt"), "notes").expect("should create file");
  }
  // A long name makes a move that follows the link into itself fail at the path length limit before it
  // can overflow the stack.
  let into_name = format!("loop_{}", "x".repeat(95));
  let links = [("unlistable", "My Music"), ("lost", "Old"), ("looping", "Back"), ("into", into_name.as_str())];
  let [unlistable_link, lost_link, looping_link, into_link] =
    links.map(|(folder, link)| test_root.join(folder).join(link));
  let linked = create_unlistable_junction(&unlistable_link, &test_root.join("Music"))
    && create_junction(&lost_link, &test_root.join("gone"))
    && create_junction(&looping_link, &test_root.join("looping"))
    && create_junction(&into_link, &destination_dir);
  fs::remove_dir(test_root.join("gone")).expect("should remove the junction's folder");
  if !linked {
    eprintln!("skipped: cannot create the junctions here");
    let _ = fs::remove_dir(&unlistable_link);
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Leaving the link out of the copy and then removing the source would lose it. Given on its own,
  // a link that leads nowhere has nothing to copy, and a move makes no links. Each dead end was
  // refused with the raw error of the step that failed ('Access is denied', 'cannot find the file
  // specified'), and the other links with 'Cannot copy the link'.
  let move_across = |source: &Path| {
    let destination_path = destination_dir.join(source.file_name().expect("should have a name"));
    move_whole(source, &destination_path, copy_across_devices, &mut TransferProgress::silent())
  };
  let moved = folders.map(|folder| move_across(&test_root.join(folder)));
  let moved_links = [&unlistable_link, &lost_link].map(|link| move_across(link));
  // A failed check must not stop the cleanup, which an unlistable junction left behind would make fail.
  let kept = folders.map(|folder| {
    let source = test_root.join(folder);
    if source.exists() { listing(&source) } else { Vec::new() }
  });
  let destination_items = listing(&destination_dir);
  let _ = fs::remove_dir(&unlistable_link);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let refusal = |link: &Path, reason: &str| {
    format!("Cannot move the link '{}' to another drive: {reason}", link.display())
  };
  let dead_end = |link: &Path, target: &str, why: &str| {
    refusal(link, &format!("it leads to '{}', which {why}.", test_root.join(target).display()))
  };
  let unlistable = dead_end(&unlistable_link, "Music", "can't be listed through it");
  let lost = dead_end(&lost_link, "gone", "can't be reached");
  assert_eq!(moved, [
    Err(unlistable.clone()),
    Err(lost.clone()),
    Err(refusal(&looping_link, "it leads back to a folder that holds it.")),
    Err(refusal(&into_link, "it leads to a folder that holds the copy.")),
  ]);
  assert_eq!(moved_links, [Err(unlistable), Err(lost)]);
  let (into_item, notes) = (format!("{into_name}@"), "notes.txt=notes");
  assert_eq!(kept, [["My Music@", notes], ["Old@", notes], ["Back@", notes], [into_item.as_str(), notes]]);
  assert!(destination_items.is_empty(), "nothing should stay at the destination: {destination_items:?}");
}

#[cfg(target_os = "windows")]
#[test]
fn a_refused_link_is_named_with_where_it_leads_from_its_own_folder() {
  let test_root = unique_test_root("grayspace_move_relative_dead_end");
  let (source_dir, destination_dir) = (test_root.join("source"), test_root.join("destination"));
  for folder in [&source_dir, &destination_dir] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  // A symlink needs Developer Mode or an elevated process; a junction can't lead somewhere relative.
  let old = source_dir.join("Old");
  if std::os::windows::fs::symlink_dir(r"..\gone", &old).is_err() {
    eprintln!("skipped: cannot create a symlink here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  let moved = move_whole(&old, &destination_dir.join("Old"), copy_across_devices, &mut TransferProgress::silent());
  let source_items = listing(&source_dir);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let gone = test_root.join("gone");
  assert_eq!(
    moved,
    Err(format!(
      "Cannot move the link '{}' to another drive: it leads to '{}', which can't be reached.",
      old.display(),
      gone.display()
    ))
  );
  assert_eq!(source_items, ["Old@"]);
}
