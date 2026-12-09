use super::super::super::watcher::{
  create_filesystem_watcher, resume_watchers_with, suspend_watchers_where, watch_state_key,
  ManagedFilesystemWatcher,
};
use super::super::TransferProgress;
use super::{
  affects_watch_on, is_gone, path_after_moves, rename_groups_core, take_back, Failure, GroupOutcome, RenameStep,
};
use notify::{RecursiveMode, Watcher};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// A cycle's temporary name, as the planner makes them.
const PLANNED_TEMPORARY_NAME: &str = "~grayspace-rename-planned";

fn unique_test_root(prefix: &str) -> PathBuf {
  let unique_id = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .expect("system time should be after unix epoch")
    .as_nanos();
  std::env::temp_dir().join(format!("{prefix}_{unique_id}"))
}

/// `relative` uses "/" between folders.
fn under(root: &Path, relative: &str) -> PathBuf {
  relative.split('/').fold(root.to_path_buf(), |path, part| path.join(part))
}

fn create_files(root: &Path, files: &[(&str, &str)]) {
  for (relative_path, contents) in files {
    let path = under(root, relative_path);
    fs::create_dir_all(path.parent().expect("file should have a parent")).expect("should create folders");
    fs::write(&path, contents).expect("should create file");
  }
}

/// The items in `folder`, sorted: "name/" for a folder, "name@" for a link, "name=contents" for a
/// file. Read through the verbatim path, so names ending in a space read back as they are.
fn listing(folder: &Path) -> Vec<String> {
  let folder = fs::canonicalize(folder).expect("folder should canonicalize");
  let mut entries: Vec<String> = fs::read_dir(&folder)
    .expect("should read folder")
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
  entries.sort();
  entries
}

fn step(folder: &Path, old_name: &str, new_name: &str) -> RenameStep {
  RenameStep {
    path: folder.join(old_name).to_string_lossy().to_string(),
    new_name: new_name.to_string(),
  }
}

/// The group the planner makes to swap two names.
fn swap(folder: &Path, first: &str, second: &str) -> Vec<RenameStep> {
  vec![
    step(folder, first, PLANNED_TEMPORARY_NAME),
    step(folder, second, first),
    step(folder, PLANNED_TEMPORARY_NAME, second),
  ]
}

fn rename(groups: &[Vec<RenameStep>], replay: bool) -> Vec<GroupOutcome> {
  rename_groups_core(groups, replay, &mut TransferProgress::silent()).0
}

/// A failure a retry could get past.
fn failed(error: &str) -> GroupOutcome {
  GroupOutcome::Failed(Failure { error: error.to_string(), can_retry: true })
}

/// A failure running the group again can't get past.
fn failed_for_good(error: &str) -> GroupOutcome {
  GroupOutcome::Failed(Failure { error: error.to_string(), can_retry: false })
}

fn already_exists(name: &str) -> GroupOutcome {
  failed(&format!("An item named '{name}' already exists in this folder."))
}

/// The root of a drive letter no drive or mapping has, as of a USB stick pulled out, if one is free.
/// Picked without touching the drives: a mapping to a server out of reach would wait it out.
#[cfg(target_os = "windows")]
fn missing_drive() -> Option<PathBuf> {
  use windows_sys::Win32::Storage::FileSystem::GetLogicalDrives;

  let drives = unsafe { GetLogicalDrives() };
  ('D'..='Z')
    .rev()
    .find(|&letter| drives & (1 << (letter as u32 - 'A' as u32)) == 0)
    .map(|letter| PathBuf::from(format!(r"{letter}:\")))
}

/// A registered watch on `folder` that holds the folder open, as filesystem_watch_start makes one.
fn watching(watch_id: &str, folder: &Path) -> (String, ManagedFilesystemWatcher) {
  let canonical_path = fs::canonicalize(folder).expect("folder should canonicalize");
  let mut watcher = create_filesystem_watcher(|_| {}).expect("watcher should initialize for test");
  watcher
    .watch(&canonical_path, RecursiveMode::NonRecursive)
    .expect("watcher should watch the folder");
  (
    watch_state_key("main", watch_id),
    ManagedFilesystemWatcher {
      watcher: Some(watcher),
      canonical_path,
      watch_id: watch_id.to_string(),
    },
  )
}

#[test]
fn renames_a_chain_one_group_per_step_from_its_free_end() {
  let test_root = unique_test_root("grayspace_rename_groups_chain");
  create_files(&test_root, &[("1", "one"), ("2", "two"), ("3", "three")]);

  let outcomes = rename(
    &[
      vec![step(&test_root, "3", "4")],
      vec![step(&test_root, "2", "3")],
      vec![step(&test_root, "1", "2")],
    ],
    false,
  );
  let items = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(outcomes, [GroupOutcome::Done, GroupOutcome::Done, GroupOutcome::Done]);
  assert_eq!(items, ["2=one", "3=two", "4=three"]);
}

#[test]
fn swaps_two_names_through_a_temporary_name_and_leaves_none_behind() {
  let test_root = unique_test_root("grayspace_rename_groups_swap");
  create_files(&test_root, &[("a.txt", "a"), ("b.txt", "b")]);

  let outcomes = rename(&[swap(&test_root, "a.txt", "b.txt")], false);
  let items = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(outcomes, [GroupOutcome::Done]);
  assert_eq!(items, ["a.txt=b", "b.txt=a"]);
}

#[test]
fn changes_only_the_case_of_a_file_and_of_a_folder_through_a_temporary_name() {
  let test_root = unique_test_root("grayspace_rename_groups_case");
  create_files(&test_root, &[("photo.JPG", "photo"), ("docs/notes.txt", "notes"), ("\u{c9}t\u{e9}.txt", "summer")]);

  let (outcomes, moves) = rename_groups_core(
    &[
      vec![step(&test_root, "photo.JPG", "photo.jpg")],
      vec![step(&test_root, "docs", "Docs")],
      // 'Été.txt' to 'été.txt': a change of case outside ASCII.
      vec![step(&test_root, "\u{c9}t\u{e9}.txt", "\u{e9}t\u{e9}.txt")],
    ],
    false,
    &mut TransferProgress::silent(),
  );
  let items = listing(&test_root);
  let inside = listing(&test_root.join("Docs"));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  // Temporary names are shown as "~".
  let shown_name = |path: &PathBuf| {
    let name = path.file_name().expect("a move should name an item").to_string_lossy().to_string();
    if name.starts_with("~grayspace-rename-") { "~".to_string() } else { name }
  };
  let hops: Vec<(String, String)> = moves.iter().map(|(from, to)| (shown_name(from), shown_name(to))).collect();
  assert_eq!(outcomes, [GroupOutcome::Done, GroupOutcome::Done, GroupOutcome::Done]);
  assert_eq!(items, ["Docs/", "photo.jpg=photo", "\u{e9}t\u{e9}.txt=summer"]);
  assert_eq!(inside, ["notes.txt=notes"]);
  assert_eq!(
    hops,
    [
      ("photo.JPG", "~"), ("~", "photo.jpg"),
      ("docs", "~"), ("~", "Docs"),
      ("\u{c9}t\u{e9}.txt", "~"), ("~", "\u{e9}t\u{e9}.txt"),
    ]
    .map(|(from, to)| (from.to_string(), to.to_string()))
  );
}

#[cfg(target_os = "windows")]
#[test]
fn a_change_of_case_whose_second_move_finds_the_name_taken_is_moved_back() {
  let test_root = unique_test_root("grayspace_rename_groups_case_taken");
  // NTFS keeps the Kelvin sign and 'k' apart, but to_lowercase makes them equal: a change of case
  // whose second move finds the name taken.
  create_files(&test_root, &[("\u{212A}.txt", "kelvin"), ("k.txt", "k")]);

  let outcomes = rename(&[vec![step(&test_root, "\u{212A}.txt", "k.txt")]], false);
  let items = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(outcomes, [already_exists("k.txt")]);
  assert_eq!(items, ["k.txt=k", "\u{212A}.txt=kelvin"]);
}

#[cfg(target_os = "windows")]
#[test]
fn never_replaces_an_item_that_already_has_the_new_name() {
  let test_root = unique_test_root("grayspace_rename_groups_taken");
  create_files(&test_root, &[
    ("file.txt", "file"),
    ("taken.txt", "taken"),
    ("folder/inside.txt", "inside"),
  ]);
  fs::create_dir(test_root.join("empty")).expect("should create an empty folder");

  let outcomes = rename(
    &[
      vec![step(&test_root, "file.txt", "taken.txt")],
      vec![step(&test_root, "file.txt", "empty")],
      vec![step(&test_root, "folder", "empty")],
      vec![step(&test_root, "file.txt", "folder")],
      vec![step(&test_root, "folder", "taken.txt")],
      // Windows names that differ only in case are the same name.
      vec![step(&test_root, "file.txt", "TAKEN.TXT")],
    ],
    false,
  );
  let items = listing(&test_root);
  let inside = listing(&test_root.join("folder"));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(outcomes, [
    already_exists("taken.txt"),
    already_exists("empty"),
    already_exists("empty"),
    already_exists("folder"),
    already_exists("taken.txt"),
    already_exists("TAKEN.TXT"),
  ]);
  assert_eq!(items, ["empty/", "file.txt=file", "folder/", "taken.txt=taken"]);
  assert_eq!(inside, ["inside.txt=inside"]);
}

#[cfg(target_os = "windows")]
#[test]
fn never_replaces_a_dangling_link_and_renames_one() {
  let test_root = unique_test_root("grayspace_rename_groups_dangling_link");
  create_files(&test_root, &[("file.txt", "file")]);
  if std::os::windows::fs::symlink_file(test_root.join("missing.txt"), test_root.join("link.txt")).is_err() {
    eprintln!("skipped: cannot create a symlink here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  let outcomes = rename(
    &[vec![step(&test_root, "file.txt", "link.txt")], vec![step(&test_root, "link.txt", "renamed.txt")]],
    false,
  );
  let items = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(outcomes, [already_exists("link.txt"), GroupOutcome::Done]);
  assert_eq!(items, ["file.txt=file", "renamed.txt@"]);
}

#[cfg(target_os = "windows")]
#[test]
fn never_drops_a_name_by_renaming_onto_another_hard_link_to_the_same_file() {
  // The move alone wouldn't refuse it: NTFS moves onto another hard link to the same file and drops
  // the name moved, also onto the name in another case. Undo and redo (a replay) have no dialog
  // that checks names first.
  for replay in [false, true] {
    let test_root = unique_test_root("grayspace_rename_groups_hard_link");
    create_files(&test_root, &[("a.txt", "shared")]);
    fs::hard_link(test_root.join("a.txt"), test_root.join("b.txt")).expect("should create hard link");

    // One call each, as a replay stops at its first failed group.
    let outcomes = ["b.txt", "B.TXT"].map(|new_name| rename(&[vec![step(&test_root, "a.txt", new_name)]], replay));
    let items = listing(&test_root);
    fs::remove_dir_all(&test_root).expect("should clean up temp root");

    assert_eq!(outcomes, [[already_exists("b.txt")], [already_exists("B.TXT")]], "replay: {replay}");
    assert_eq!(items, ["a.txt=shared", "b.txt=shared"], "replay: {replay}");
  }
}

#[cfg(target_os = "windows")]
#[test]
fn a_locked_item_fails_its_group_after_one_retry_and_the_group_is_moved_back() {
  use std::os::windows::fs::OpenOptionsExt;

  let test_root = unique_test_root("grayspace_rename_groups_locked");
  create_files(&test_root, &[("a.txt", "a"), ("b.txt", "b")]);
  // Without any sharing nothing can move the file while this handle is open.
  let lock = fs::OpenOptions::new()
    .read(true)
    .share_mode(0)
    .open(test_root.join("b.txt"))
    .expect("should lock the file");

  let started = Instant::now();
  let outcomes = rename(&[swap(&test_root, "a.txt", "b.txt")], false);
  let elapsed = started.elapsed();
  drop(lock);
  let items = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let [GroupOutcome::Failed(Failure { error, can_retry: true })] = outcomes.as_slice() else {
    panic!("the group should fail, and a retry could work: {outcomes:?}");
  };
  assert!(error.starts_with("'b.txt': ") && error.ends_with("(os error 32)"), "{error}");
  assert!(elapsed >= Duration::from_millis(150), "the move should be tried once more");
  assert_eq!(items, ["a.txt=a", "b.txt=b"], "'a.txt' should be back, and no temporary name left");
}

#[cfg(target_os = "windows")]
#[test]
fn a_group_that_leaves_an_item_under_a_temporary_name_cannot_be_retried() {
  use std::os::windows::fs::OpenOptionsExt;

  let test_root = unique_test_root("grayspace_rename_groups_left_behind");
  create_files(&test_root, &[("a", "a"), ("b", "b")]);
  // The swap moves 'a' to the temporary name and finds 'b' locked. While it waits to try 'b' again
  // a new 'a' appears, so the old 'a' can't be moved back, and a retry would rename the new one.
  let lock = fs::OpenOptions::new()
    .read(true)
    .share_mode(0)
    .open(test_root.join("b"))
    .expect("should lock the file");
  let folder = test_root.clone();
  let newcomer = std::thread::spawn(move || {
    let started = Instant::now();
    while !folder.join(PLANNED_TEMPORARY_NAME).exists() && started.elapsed() < Duration::from_secs(5) {
      std::thread::sleep(Duration::from_millis(5));
    }
    fs::write(folder.join("a"), "new a").expect("should create the new 'a'");
  });

  let outcomes = rename(&[swap(&test_root, "a", "b")], false);
  newcomer.join().expect("newcomer should finish");
  drop(lock);
  let items = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let [GroupOutcome::Failed(Failure { error, can_retry: false })] = outcomes.as_slice() else {
    panic!("the group should fail for good: {outcomes:?}");
  };
  assert!(error.ends_with(" '~grayspace-rename-planned' was left in the folder."), "{error}");
  assert_eq!(items, ["a=new a", "b=b", "~grayspace-rename-planned=a"]);
}

#[test]
fn an_undo_or_redo_stops_at_a_failed_group_while_a_rename_keeps_going() {
  let run = |replay: bool| {
    let test_root = unique_test_root(&format!("grayspace_rename_groups_replay_{replay}"));
    create_files(&test_root, &[("x", "x"), ("p", "p"), ("q", "q"), ("m", "m"), ("k", "k")]);
    let groups = [
      vec![step(&test_root, "x", "y")],
      vec![step(&test_root, "p", "q")],
      vec![step(&test_root, "m", "n")],
      vec![step(&test_root, "k", "j")],
    ];
    let mut progress = TransferProgress::silent();
    let (outcomes, _) = rename_groups_core(&groups, replay, &mut progress);
    let items = listing(&test_root);
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    (outcomes, items, progress.items_done)
  };

  let (replayed, replayed_items, replayed_count) = run(true);
  let (renamed, renamed_items, renamed_count) = run(false);

  assert_eq!(replayed, [GroupOutcome::Done, already_exists("q"), GroupOutcome::Skipped, GroupOutcome::Skipped]);
  assert_eq!(replayed_items, ["k=k", "m=m", "p=p", "q=q", "y=x"]);
  assert_eq!(renamed, [GroupOutcome::Done, already_exists("q"), GroupOutcome::Done, GroupOutcome::Done]);
  assert_eq!(renamed_items, ["j=k", "n=m", "p=p", "q=q", "y=x"]);
  assert_eq!((replayed_count, renamed_count), (4, 4), "every group should count as finished");
}

#[test]
fn refuses_new_names_windows_would_refuse_or_change_before_anything_changes() {
  let test_root = unique_test_root("grayspace_rename_groups_invalid");
  create_files(&test_root, &[("a.txt", "a")]);
  let too_long = "x".repeat(256);
  let mut groups: Vec<Vec<RenameStep>> = ["foo.", "bar ", "CON", "CON .txt", "nul.txt", "a:b", too_long.as_str()]
    .iter()
    .map(|name| vec![step(&test_root, "a.txt", name)])
    .collect();
  // Steps done before the refused one are moved back, the last one first.
  groups.push(vec![
    step(&test_root, "a.txt", "b.txt"),
    step(&test_root, "b.txt", "c.txt"),
    step(&test_root, "c.txt", "CON"),
  ]);

  let outcomes = rename(&groups, false);
  let items = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(outcomes, [
    failed_for_good("'a.txt': The name cannot end with a dot or a space."),
    failed_for_good("'a.txt': The name cannot end with a dot or a space."),
    failed_for_good("'a.txt': 'CON' is reserved by Windows."),
    failed_for_good("'a.txt': 'CON' is reserved by Windows."),
    failed_for_good("'a.txt': 'nul' is reserved by Windows."),
    failed_for_good("'a.txt': The name cannot contain ':'."),
    failed_for_good("'a.txt': The name cannot be longer than 255 characters."),
    failed_for_good("'c.txt': 'CON' is reserved by Windows."),
  ]);
  assert_eq!(items, ["a.txt=a"]);
}

#[test]
fn an_undo_or_redo_gives_back_names_the_rules_refuse_for_new_names() {
  let test_root = unique_test_root("grayspace_rename_groups_give_back");
  create_files(&test_root, &[("a.txt", "a"), ("b.txt", "b"), ("c.txt", "c")]);
  let groups = [
    vec![step(&test_root, "a.txt", "COM0.txt")],
    vec![step(&test_root, "b.txt", "Report ")],
    vec![step(&test_root, "c.txt", "notes.")],
  ];

  let refused = rename(&groups, false);
  let items_after_refusal = listing(&test_root);
  let given_back = rename(&groups, true);
  let items_given_back = listing(&test_root);
  // Names ending in a space or a dot work as old names too.
  let renamed_again = rename(
    &[vec![step(&test_root, "Report ", "Report")], vec![step(&test_root, "notes.", "notes")]],
    false,
  );
  let items_renamed_again = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(refused, [
    failed_for_good("'a.txt': 'COM0' is reserved by Windows."),
    failed_for_good("'b.txt': The name cannot end with a dot or a space."),
    failed_for_good("'c.txt': The name cannot end with a dot or a space."),
  ]);
  assert_eq!(items_after_refusal, ["a.txt=a", "b.txt=b", "c.txt=c"]);
  assert_eq!(given_back, [GroupOutcome::Done, GroupOutcome::Done, GroupOutcome::Done]);
  assert_eq!(items_given_back, ["COM0.txt=a", "Report =b", "notes.=c"]);
  assert_eq!(renamed_again, [GroupOutcome::Done, GroupOutcome::Done]);
  assert_eq!(items_renamed_again, ["COM0.txt=a", "Report=b", "notes=c"]);
}

#[test]
fn renames_in_a_folder_whose_name_ends_in_a_space_and_not_in_the_one_without_it() {
  let test_root = unique_test_root("grayspace_rename_groups_spaced_folder");
  create_files(&test_root, &[("Report/a.txt", "plain")]);
  // Only a verbatim path makes a name that ends in a space.
  let spaced_folder = fs::canonicalize(&test_root).expect("root should canonicalize").join("Report ");
  create_files(&spaced_folder, &[("a.txt", "spaced")]);

  let outcomes = rename(&[vec![step(&test_root.join("Report "), "a.txt", "b.txt")]], false);
  let items_spaced = listing(&spaced_folder);
  let items_plain = listing(&test_root.join("Report"));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(outcomes, [GroupOutcome::Done]);
  assert_eq!(items_spaced, ["b.txt=spaced"]);
  assert_eq!(items_plain, ["a.txt=plain"]);
}

#[test]
fn reports_an_item_or_a_folder_that_no_longer_exists() {
  let test_root = unique_test_root("grayspace_rename_groups_missing");
  create_files(&test_root, &[("taken.txt", "taken")]);

  let outcomes = rename(
    &[
      vec![step(&test_root, "missing.txt", "x.txt")],
      // The missing item is what is reported, even when another one has the new name.
      vec![step(&test_root, "missing.txt", "taken.txt")],
      vec![step(&test_root.join("gone"), "a.txt", "b.txt")],
    ],
    false,
  );
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(outcomes, [
    failed_for_good("'missing.txt' no longer exists."),
    failed_for_good("'missing.txt' no longer exists."),
    failed_for_good("'a.txt' no longer exists."),
  ]);
}

#[cfg(target_os = "windows")]
#[test]
fn a_network_path_it_cannot_reach_is_not_reported_as_gone() {
  let missing_share = Path::new(r"\\localhost\grayspace_no_such_share$");

  let outcomes = rename(&[vec![step(missing_share, "a.txt", "b.txt")]], false);

  let [GroupOutcome::Failed(Failure { error, can_retry: true })] = outcomes.as_slice() else {
    panic!("the group should fail, and a retry could work: {outcomes:?}");
  };
  assert!(error.starts_with("'a.txt': ") && !error.contains("no longer exists"), "{error}");
}

#[cfg(target_os = "windows")]
#[test]
fn a_drive_that_is_gone_is_not_reported_as_an_item_that_is_gone() {
  let Some(drive) = missing_drive() else {
    eprintln!("skipped: every drive letter is in use");
    return;
  };

  let outcomes = rename(&[vec![step(&drive.join("Photos"), "a.txt", "b.txt")]], false);

  let [GroupOutcome::Failed(Failure { error, can_retry: true })] = outcomes.as_slice() else {
    panic!("the group should fail, and a retry could work: {outcomes:?}");
  };
  assert!(error.starts_with("'a.txt': ") && error.ends_with("(os error 3)"), "{error}");
}

#[test]
fn a_share_it_cannot_reach_is_not_gone_also_behind_a_folder_that_answers() {
  // A link in an existing folder can lead to the share.
  let path = std::env::temp_dir().join("grayspace_no_such_link").join("a.txt");

  assert!(!is_gone(&io::Error::from_raw_os_error(53), &path));
  assert!(!is_gone(&io::Error::from_raw_os_error(67), &path));
  assert!(is_gone(&io::Error::from_raw_os_error(3), &path));
}

#[test]
fn a_path_without_an_item_name_fails_for_good() {
  let outcomes = rename(&[vec![RenameStep { path: "/".to_string(), new_name: "x".to_string() }]], false);

  assert_eq!(outcomes, [failed_for_good("Cannot determine the item name for '/'.")]);
}

#[test]
fn a_cancelled_batch_skips_every_group_it_has_not_started() {
  let test_root = unique_test_root("grayspace_rename_groups_cancelled");
  create_files(&test_root, &[("a", "a"), ("b", "b")]);
  let mut progress = TransferProgress::silent();
  progress.cancelled.store(true, Ordering::Relaxed);

  let (outcomes, moves) = rename_groups_core(
    &[vec![step(&test_root, "a", "c")], vec![step(&test_root, "b", "d")]],
    false,
    &mut progress,
  );
  let items = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(outcomes, [GroupOutcome::Skipped, GroupOutcome::Skipped]);
  assert!(moves.is_empty());
  assert_eq!(items, ["a=a", "b=b"]);
  assert_eq!(progress.items_done, 2);
}

#[cfg(target_os = "windows")]
#[test]
fn a_cancel_during_the_batch_skips_the_groups_not_started() {
  use std::os::windows::fs::OpenOptionsExt;

  let test_root = unique_test_root("grayspace_rename_groups_cancel_during");
  create_files(&test_root, &[("locked", "locked"), ("x", "x")]);
  let lock = fs::OpenOptions::new()
    .read(true)
    .share_mode(0)
    .open(test_root.join("locked"))
    .expect("should lock the file");
  let mut progress = TransferProgress::silent();
  let cancelled = progress.cancelled.clone();
  // The locked item's retry keeps the first group running for 150 ms; the cancel comes 50 ms in.
  let canceller = std::thread::spawn(move || {
    std::thread::sleep(Duration::from_millis(50));
    cancelled.store(true, Ordering::Relaxed);
  });

  let (outcomes, _) = rename_groups_core(
    &[vec![step(&test_root, "locked", "renamed")], vec![step(&test_root, "x", "y")]],
    false,
    &mut progress,
  );
  canceller.join().expect("canceller should finish");
  drop(lock);
  let items = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert!(matches!(outcomes[0], GroupOutcome::Failed(_)), "{outcomes:?}");
  assert_eq!(outcomes[1], GroupOutcome::Skipped);
  assert_eq!(items, ["locked=locked", "x=x"]);
}

#[test]
fn renames_to_a_path_longer_than_260_characters() {
  let test_root = unique_test_root("grayspace_rename_groups_long_path");
  let folder = test_root.join("x".repeat(200));
  create_files(&folder, &[("a.txt", "a")]);
  let new_name = format!("{}.txt", "y".repeat(120));

  let outcomes = rename(&[vec![step(&folder, "a.txt", &new_name)]], false);
  let items = listing(&folder);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert!(folder.join(&new_name).as_os_str().len() > 260);
  assert_eq!(outcomes, [GroupOutcome::Done]);
  assert_eq!(items, [format!("{new_name}=a")]);
}

#[test]
fn the_moves_tell_where_each_folder_and_what_it_holds_ended_up() {
  let test_root = unique_test_root("grayspace_rename_groups_moves");
  create_files(&test_root, &[
    ("A/inner/from.txt", "A"),
    ("B/inner/from.txt", "B"),
    ("X/child.txt", "child"),
  ]);
  let root = fs::canonicalize(&test_root).expect("root should canonicalize");
  let groups = [
    vec![step(&test_root.join("X"), "child.txt", "kid.txt")],
    vec![step(&test_root, "X", "Y")],
    swap(&test_root, "A", "B"),
  ];

  let (outcomes, moves) = rename_groups_core(&groups, false, &mut TransferProgress::silent());
  let after = |relative: &str| path_after_moves(&under(&root, relative), &moves);
  let ended_up = [after("A/inner"), after("B/inner"), after("X/child.txt"), after("Xavier")];
  let items_in_b = listing(&under(&test_root, "B/inner"));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(outcomes, [GroupOutcome::Done, GroupOutcome::Done, GroupOutcome::Done]);
  assert_eq!(
    ended_up,
    [under(&root, "B/inner"), under(&root, "A/inner"), under(&root, "Y/kid.txt"), under(&root, "Xavier")]
  );
  assert_eq!(items_in_b, ["from.txt=A"]);
}

#[test]
fn pauses_the_watches_the_batch_affects_and_resumes_them_where_their_folders_went() {
  let test_root = unique_test_root("grayspace_rename_groups_watches");
  create_files(&test_root, &[
    ("A/B/file.txt", "b"),
    ("C/file.txt", "c"),
    ("C/sub/file.txt", "sub"),
    ("D/file.txt", "d"),
  ]);
  let root = fs::canonicalize(&test_root).expect("root should canonicalize");
  let mut watchers = HashMap::from([
    watching("root", &test_root),
    watching("renamed", &test_root.join("A")),
    watching("inside renamed", &under(&test_root, "A/B")),
    watching("renamed in", &test_root.join("C")),
    watching("below renamed in", &under(&test_root, "C/sub")),
    watching("elsewhere", &test_root.join("D")),
  ]);
  let groups = [
    vec![step(&test_root, "A", "Z")],
    vec![step(&test_root.join("C"), "file.txt", "renamed.txt")],
  ];

  // A watch left open on A\B made renaming A fail with "Access is denied. (os error 5)".
  let mut paused = suspend_watchers_where(&mut watchers, affects_watch_on(&groups));
  let (outcomes, moves) = rename_groups_core(&groups, false, &mut TransferProgress::silent());
  let mut resumed = resume_watchers_with(
    &mut watchers,
    &paused,
    |watched| path_after_moves(watched, &moves),
    |_| create_filesystem_watcher(|_| {}),
  );
  let mut watched: Vec<(String, bool, PathBuf)> = watchers
    .into_values()
    .map(|entry| (entry.watch_id, entry.watcher.is_some(), entry.canonical_path))
    .collect();
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  paused.sort();
  resumed.sort();
  watched.sort();
  assert_eq!(
    paused,
    ["inside renamed", "renamed", "renamed in", "root"].map(|watch_id| watch_state_key("main", watch_id))
  );
  assert_eq!(outcomes, [GroupOutcome::Done, GroupOutcome::Done]);
  assert_eq!(resumed, ["inside renamed", "renamed", "renamed in", "root"]);
  assert_eq!(watched, [
    ("below renamed in".to_string(), true, under(&root, "C/sub")),
    ("elsewhere".to_string(), true, root.join("D")),
    ("inside renamed".to_string(), true, under(&root, "Z/B")),
    ("renamed".to_string(), true, root.join("Z")),
    ("renamed in".to_string(), true, root.join("C")),
    ("root".to_string(), true, root.clone()),
  ]);
}

#[test]
fn taking_back_names_an_item_it_cannot_move_back_from_a_temporary_name() {
  let test_root = unique_test_root("grayspace_rename_groups_take_back");
  // As if 'a' and 'b' went to temporary names and 'c' to 'd', and then a new 'a' and a new 'c'
  // appeared.
  create_files(&test_root, &[
    ("a", "new a"),
    ("~grayspace-rename-1", "old a"),
    ("~grayspace-rename-2", "b"),
    ("c", "new c"),
    ("d", "old c"),
  ]);
  let moves = [
    (test_root.join("a"), test_root.join("~grayspace-rename-1")),
    (test_root.join("b"), test_root.join("~grayspace-rename-2")),
    (test_root.join("c"), test_root.join("d")),
  ];

  let note = take_back(&moves);
  let items = listing(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  // 'd' is not named: an item that keeps the name it was given is where the user expects it.
  assert_eq!(note, " '~grayspace-rename-1' was left in the folder.");
  assert_eq!(items, ["a=new a", "b=b", "c=new c", "d=old c", "~grayspace-rename-1=old a"]);
}

#[cfg(target_os = "windows")]
#[test]
fn taking_back_names_a_temporary_item_whose_folder_it_cannot_check() {
  let Some(drive) = missing_drive() else {
    eprintln!("skipped: every drive letter is in use");
    return;
  };
  // As if 'a' went to a temporary name and then its drive went away.
  let moves = [(drive.join("a"), drive.join("~grayspace-rename-1"))];

  assert_eq!(take_back(&moves), " '~grayspace-rename-1' was left in the folder.");
}

#[test]
fn steps_and_outcomes_have_the_shape_the_frontend_sends_and_reads() {
  let groups: Vec<Vec<RenameStep>> =
    serde_json::from_str(r#"[[{"path": "C:\\Photos\\a.jpg", "newName": "b.jpg"}]]"#).expect("steps should parse");
  let outcomes = serde_json::to_value([GroupOutcome::Done, failed_for_good("why"), GroupOutcome::Skipped])
    .expect("outcomes should serialize");

  assert_eq!((groups[0][0].path.as_str(), groups[0][0].new_name.as_str()), (r"C:\Photos\a.jpg", "b.jpg"));
  assert_eq!(
    outcomes,
    serde_json::json!([
      { "status": "done" },
      { "status": "failed", "error": "why", "canRetry": false },
      { "status": "skipped" }
    ])
  );
}
