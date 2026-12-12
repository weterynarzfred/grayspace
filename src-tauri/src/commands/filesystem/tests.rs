use super::watcher::{
  create_filesystem_watcher, create_reporting_watcher, remap_path_prefix, restart_watchers_on_path_with,
  resume_watchers_with, retry_while_handles_close, start_watch, suspend_watchers_where, watch_state_key,
  ManagedFilesystemWatcher,
};
use super::listing::{build_directory_page, filter_entries, read_sorted_directory_entries, ListingSort};
use super::naming::invalid_name_reason;
#[cfg(target_os = "windows")]
use super::filesystem_existing_paths;
use super::{
  create_folder, create_text_file, filesystem_get_properties, filesystem_resolve_workspace_folders,
  list_directory, parent_path, rename_path_core,
};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn unique_test_root(prefix: &str) -> PathBuf {
  let unique_id = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .expect("system time should be after unix epoch")
    .as_nanos();
  std::env::temp_dir().join(format!("{prefix}_{unique_id}"))
}

#[test]
fn list_directory_sorts_directories_before_files() {
  let test_root = unique_test_root("grayspace_test");
  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::create_dir(test_root.join("b_dir")).expect("should create b_dir");
  fs::create_dir(test_root.join("A_dir")).expect("should create A_dir");
  fs::write(test_root.join("b.txt"), "b").expect("should create b.txt");
  fs::write(test_root.join("A.txt"), "a").expect("should create A.txt");

  let test_root_path = test_root.to_string_lossy().to_string();
  let entries = list_directory(&test_root_path, None, None).expect("list_directory should succeed");
  let ordered_names: Vec<String> = entries.into_iter().map(|entry| entry.name).collect();

  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(ordered_names, vec!["A_dir", "b_dir", "A.txt", "b.txt"]);
}

#[test]
fn list_directory_page_returns_limited_chunk_with_has_more() {
  let test_root = unique_test_root("grayspace_page");
  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(test_root.join("a.txt"), "a").expect("should create a.txt");
  fs::write(test_root.join("b.txt"), "b").expect("should create b.txt");
  fs::write(test_root.join("c.txt"), "c").expect("should create c.txt");

  let test_root_path = test_root.to_string_lossy().to_string();
  let entries = read_sorted_directory_entries(&test_root_path, ListingSort::default())
    .expect("read_sorted_directory_entries should succeed");
  let visible_entries = filter_entries(&entries, "", true);
  let first_page = build_directory_page(&visible_entries, 0, 2);
  let second_page = build_directory_page(&visible_entries, 2, 2);

  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(first_page.entries.len(), 2);
  assert!(first_page.has_more);
  assert_eq!(second_page.entries.len(), 1);
  assert!(!second_page.has_more);
}

#[test]
fn list_directory_page_preserves_directory_first_sorting() {
  let test_root = unique_test_root("grayspace_page_sorted");
  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::create_dir(test_root.join("b_dir")).expect("should create b_dir");
  fs::create_dir(test_root.join("A_dir")).expect("should create A_dir");
  fs::write(test_root.join("b.txt"), "b").expect("should create b.txt");
  fs::write(test_root.join("A.txt"), "a").expect("should create A.txt");

  let test_root_path = test_root.to_string_lossy().to_string();
  let all_entries = list_directory(&test_root_path, None, None).expect("list_directory should succeed");
  let expected_names: Vec<String> = all_entries.into_iter().map(|entry| entry.name).collect();

  let entries = read_sorted_directory_entries(&test_root_path, ListingSort::default())
    .expect("read_sorted_directory_entries should succeed");
  let visible_entries = filter_entries(&entries, "", true);
  let first_page = build_directory_page(&visible_entries, 0, 2);
  let second_page = build_directory_page(&visible_entries, 2, 2);
  let mut paged_names: Vec<String> = first_page.entries.into_iter().map(|entry| entry.name).collect();
  paged_names.extend(second_page.entries.into_iter().map(|entry| entry.name));

  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(paged_names, expected_names);
}

#[cfg(target_os = "windows")]
#[test]
fn parent_path_handles_windows_paths() {
  assert_eq!(
    parent_path(r"C:\Users\alice"),
    Some(r"C:\Users".to_string())
  );
  assert_eq!(parent_path(r"C:\"), None);
}

#[cfg(target_os = "windows")]
#[test]
fn parent_path_drive_root_edge_cases() {
  assert_eq!(parent_path(r"C:\\"), None);
  assert_eq!(parent_path(r"D:\"), None);
  assert_eq!(
    parent_path(r"C:\Users\alice\"),
    Some(r"C:\Users".to_string())
  );
}

#[cfg(not(target_os = "windows"))]
#[test]
fn parent_path_handles_unix_paths() {
  assert_eq!(parent_path("/usr/local"), Some("/usr".to_string()));
  assert_eq!(parent_path("/"), None);
}

#[test]
fn parent_path_handles_relative_paths() {
  let path = PathBuf::from("foo").join("bar");
  let path_string = path.to_string_lossy().to_string();
  assert_eq!(parent_path(&path_string), Some("foo".to_string()));
}

#[test]
fn list_directory_returns_error_for_missing_path() {
  let missing_path = unique_test_root("grayspace_missing")
    .to_string_lossy()
    .to_string();

  let result = list_directory(&missing_path, None, None);
  assert!(result.is_err());
}

#[test]
fn filesystem_resolve_workspace_folders_detects_direct_grayspace_child() {
  let test_root = unique_test_root("grayspace_workspace_marker");
  let workspace_dir = test_root.join("workspace");
  let plain_dir = test_root.join("plain");
  let non_existing_dir = test_root.join("missing");

  fs::create_dir_all(workspace_dir.join(".grayspace")).expect("should create workspace marker");
  fs::create_dir_all(&plain_dir).expect("should create plain directory");

  let result = filesystem_resolve_workspace_folders(vec![
    workspace_dir.to_string_lossy().to_string(),
    plain_dir.to_string_lossy().to_string(),
    non_existing_dir.to_string_lossy().to_string(),
  ]);

  assert_eq!(
    result.get(&workspace_dir.to_string_lossy().to_string()),
    Some(&true)
  );
  assert_eq!(result.get(&plain_dir.to_string_lossy().to_string()), Some(&false));
  assert_eq!(
    result.get(&non_existing_dir.to_string_lossy().to_string()),
    Some(&false)
  );

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn filesystem_get_properties_returns_file_details() {
  let test_root = unique_test_root("grayspace_properties_file");
  let file_path = test_root.join("notes.txt");

  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(&file_path, "hello").expect("should write test file");

  let file_path_string = file_path.to_string_lossy().to_string();
  let properties = filesystem_get_properties(&file_path_string)
    .expect("filesystem_get_properties should read file metadata");

  assert_eq!(properties.path, file_path_string);
  assert_eq!(properties.entry_type, "TXT file");
  assert_eq!(properties.size_bytes, Some(5));
  assert!(
    properties.date_modified_ms.is_some(),
    "file modified date should be available"
  );

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn filesystem_get_properties_returns_folder_details() {
  let test_root = unique_test_root("grayspace_properties_folder");
  let folder_path = test_root.join("assets");

  fs::create_dir_all(&folder_path).expect("should create test folder");

  let folder_path_string = folder_path.to_string_lossy().to_string();
  let properties = filesystem_get_properties(&folder_path_string)
    .expect("filesystem_get_properties should read folder metadata");

  assert_eq!(properties.path, folder_path_string);
  assert_eq!(properties.entry_type, "Folder");
  assert_eq!(properties.size_bytes, None);

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn rename_path_renames_file_when_target_name_is_available() {
  let test_root = unique_test_root("grayspace_rename_available");
  let source_file = test_root.join("notes.txt");

  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(&source_file, "hello").expect("should create source file");

  let result = rename_path_core(&source_file.to_string_lossy(), "renamed.txt", None)
    .expect("rename_path should rename file");

  assert_eq!(result.name, "renamed.txt");
  assert_eq!(result.requested_name, "renamed.txt");
  assert!(!result.adjusted);
  assert!(test_root.join("renamed.txt").exists(), "renamed file should exist");
  assert!(!source_file.exists(), "source path should be renamed");

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn rename_path_appends_increment_suffix_when_target_exists() {
  let test_root = unique_test_root("grayspace_rename_collision");
  let source_file = test_root.join("notes.txt");
  let existing_file = test_root.join("draft.md");

  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(&source_file, "hello").expect("should create source file");
  fs::write(&existing_file, "existing").expect("should create existing file");

  let result = rename_path_core(&source_file.to_string_lossy(), "draft.md", None)
    .expect("rename_path should auto-adjust colliding target");

  assert_eq!(result.name, "draft.001.md");
  assert_eq!(result.requested_name, "draft.md");
  assert!(result.adjusted);
  assert!(
    test_root.join("draft.001.md").exists(),
    "adjusted rename target should exist"
  );
  assert!(!source_file.exists(), "source path should be renamed");

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn rename_path_increments_existing_numeric_suffix_until_available() {
  let test_root = unique_test_root("grayspace_rename_increment");
  let source_file = test_root.join("notes.txt");
  let existing_file_a = test_root.join("draft.001.md");
  let existing_file_b = test_root.join("draft.002.md");

  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(&source_file, "hello").expect("should create source file");
  fs::write(&existing_file_a, "existing").expect("should create first existing file");
  fs::write(&existing_file_b, "existing").expect("should create second existing file");

  let result = rename_path_core(&source_file.to_string_lossy(), "draft.001.md", None)
    .expect("rename_path should increment numeric suffix");

  assert_eq!(result.name, "draft.003.md");
  assert_eq!(result.requested_name, "draft.001.md");
  assert!(result.adjusted);
  assert!(
    test_root.join("draft.003.md").exists(),
    "incremented target should exist"
  );
  assert!(!source_file.exists(), "source path should be renamed");

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn rename_path_rejects_collisions_when_adjustment_is_disabled() {
  let test_root = unique_test_root("grayspace_rename_strict_collision");
  let source_file = test_root.join("notes.txt");
  let existing_file = test_root.join("draft.md");

  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(&source_file, "hello").expect("should create source file");
  fs::write(&existing_file, "existing").expect("should create existing file");

  let result = rename_path_core(&source_file.to_string_lossy(), "draft.md", Some(false));

  assert!(result.is_err());
  assert!(result
    .expect_err("should reject strict collision")
    .contains("already exists"));
  assert!(source_file.exists(), "source file should remain in place");

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn invalid_name_reason_explains_the_names_windows_refuses_or_changes() {
  const CONTROL: Option<&str> = Some("The name cannot contain control characters.");
  const TRAILING: Option<&str> = Some("The name cannot end with a dot or a space.");
  const TOO_LONG: Option<&str> = Some("The name cannot be longer than 255 characters.");
  let (x255, x256) = ("x".repeat(255), "x".repeat(256));
  // Counted in UTF-16 units: 255 'é' take 510 bytes, 128 emoji are 256 units.
  let (accents255, emoji128) = ("\u{e9}".repeat(255), "\u{1F600}".repeat(128));
  let cases = [
    ("", Some("The name cannot be empty.")),
    ("tab\there", CONTROL),
    ("a\u{1}", CONTROL),
    ("a<b", Some("The name cannot contain '<'.")),
    ("a>b", Some("The name cannot contain '>'.")),
    ("a:b", Some("The name cannot contain ':'.")),
    ("a\"b", Some("The name cannot contain '\"'.")),
    ("a/b", Some("The name cannot contain '/'.")),
    ("a\\b", Some("The name cannot contain '\\'.")),
    ("a|b", Some("The name cannot contain '|'.")),
    ("a?b", Some("The name cannot contain '?'.")),
    ("a*b", Some("The name cannot contain '*'.")),
    ("foo.", TRAILING),
    ("bar ", TRAILING),
    ("CON", Some("'CON' is reserved by Windows.")),
    ("con.txt", Some("'con' is reserved by Windows.")),
    ("CON .txt", Some("'CON' is reserved by Windows.")),
    ("nul.tar.gz", Some("'nul' is reserved by Windows.")),
    ("COM0", Some("'COM0' is reserved by Windows.")),
    ("COM\u{b9}.log", Some("'COM\u{b9}' is reserved by Windows.")),
    ("LPT9", Some("'LPT9' is reserved by Windows.")),
    ("conin$.log", Some("'conin$' is reserved by Windows.")),
    (x256.as_str(), TOO_LONG),
    (emoji128.as_str(), TOO_LONG),
    (x255.as_str(), None),
    (accents255.as_str(), None),
    ("CLOCK$", None),
    (" NUL.txt", None),
    ("CONSOLE.txt", None),
    (".gitignore", None),
  ];

  for (name, reason) in cases {
    assert_eq!(invalid_name_reason(name).as_deref(), reason, "{name:?}");
  }
}

#[test]
fn rename_path_core_rejects_names_windows_would_refuse_or_change() {
  let test_root = unique_test_root("grayspace_rename_invalid_name");
  let source_file = test_root.join("notes.txt");

  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(&source_file, "hello").expect("should create source file");

  let rename_to = |name: &str| {
    rename_path_core(&source_file.to_string_lossy(), name, None).map(|result| result.name)
  };
  let (trailing_dot, reserved) = (rename_to("foo."), rename_to("CON"));
  let names: Vec<String> = fs::read_dir(&test_root)
    .expect("should read temp root")
    .map(|entry| entry.expect("should read entry").file_name().to_string_lossy().to_string())
    .collect();

  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(trailing_dot, Err("The name cannot end with a dot or a space.".to_string()));
  assert_eq!(reserved, Err("'CON' is reserved by Windows.".to_string()));
  assert_eq!(names, ["notes.txt"], "the file should keep its name");
}

#[cfg(target_os = "windows")]
#[test]
fn rename_path_core_changes_only_the_case_of_a_name() {
  let test_root = unique_test_root("grayspace_rename_case_only");
  fs::create_dir_all(test_root.join("Docs")).expect("should create folder");
  fs::create_dir_all(test_root.join("νομοσ")).expect("should create folder");
  fs::write(test_root.join("notes.txt"), "hello").expect("should create file");
  fs::write(test_root.join("README.md"), "read me").expect("should create file");

  // The item itself is no clash, told by Windows' own case rules, which pair a word-final 'σ' with
  // 'Σ' where to_lowercase doesn't. F2 allows adjusting the name, undo and redo don't.
  let file = rename_path_core(&test_root.join("notes.txt").to_string_lossy(), "Notes.txt", None)
    .map(|result| (result.name, result.adjusted));
  let folder = rename_path_core(&test_root.join("Docs").to_string_lossy(), "DOCS", Some(false))
    .map(|result| (result.name, result.adjusted));
  let greek = rename_path_core(&test_root.join("νομοσ").to_string_lossy(), "ΝΟΜΟΣ", None)
    .map(|result| (result.name, result.adjusted));
  // Nor when the listing shows the name in an older case, as after another program changed it.
  let stale = rename_path_core(&test_root.join("readme.md").to_string_lossy(), "Readme.md", None)
    .map(|result| (result.name, result.adjusted));
  let mut names: Vec<String> = fs::read_dir(&test_root)
    .expect("should read temp root")
    .map(|entry| entry.expect("should read entry").file_name().to_string_lossy().to_string())
    .collect();
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  names.sort();
  assert_eq!(file, Ok(("Notes.txt".to_string(), false)));
  assert_eq!(folder, Ok(("DOCS".to_string(), false)));
  assert_eq!(greek, Ok(("ΝΟΜΟΣ".to_string(), false)));
  assert_eq!(stale, Ok(("Readme.md".to_string(), false)));
  assert_eq!(names, ["DOCS", "Notes.txt", "Readme.md", "ΝΟΜΟΣ"]);
}

/// The items in `folder`, sorted: "name/" for a folder, "name=contents" for a file, and
/// "name->target" for a link, with the name of the item it leads to. Give it a verbatim path, so
/// names ending in a dot or a space read back as they are.
fn items_in(folder: &Path) -> Vec<String> {
  let mut items: Vec<String> = fs::read_dir(folder)
    .expect("should read folder")
    .map(|entry| {
      let entry = entry.expect("should read entry");
      let name = entry.file_name().to_string_lossy().to_string();
      let file_type = entry.file_type().expect("should read entry type");
      if file_type.is_symlink() {
        let target = fs::read_link(entry.path()).expect("should read link");
        format!("{name}->{}", target.file_name().unwrap_or_default().to_string_lossy())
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

#[test]
fn rename_path_core_renames_an_item_whose_name_ends_in_a_dot_or_a_space_and_not_the_one_without() {
  let test_root = unique_test_root("grayspace_rename_trailing_dot_or_space");
  fs::create_dir_all(&test_root).expect("should create temp root");
  // Only a verbatim path makes a name that ends in a dot or a space.
  let verbatim_root = fs::canonicalize(&test_root).expect("root should canonicalize");
  for (name, contents) in [("foo", "plain"), ("foo.", "dot"), ("foo ", "space"), ("same.txt", "same")] {
    fs::write(verbatim_root.join(name), contents).expect("should create file");
  }

  let rename_to = |name: &str, new_name: &str| {
    rename_path_core(&test_root.join(name).to_string_lossy(), new_name, None).map(|result| result.path)
  };
  let renamed = [rename_to("foo.", "bar"), rename_to("foo ", "baz"), rename_to("same.txt", "same.txt")];
  let items = items_in(&verbatim_root);
  fs::remove_dir_all(&verbatim_root).expect("should clean up temp root");

  // Paths come back in the form sent, not the verbatim one, also when the name stays.
  let sent = |name: &str| -> Result<String, String> { Ok(test_root.join(name).to_string_lossy().to_string()) };
  assert_eq!(renamed, [sent("bar"), sent("baz"), sent("same.txt")]);
  assert_eq!(items, ["bar=dot", "baz=space", "foo=plain", "same.txt=same"]);
}

#[test]
fn rename_path_core_drops_a_trailing_dot_or_space_and_refuses_or_numbers_a_name_that_is_taken() {
  let test_root = unique_test_root("grayspace_rename_drop_trailing");
  fs::create_dir_all(&test_root).expect("should create temp root");
  let verbatim_root = fs::canonicalize(&test_root).expect("root should canonicalize");
  for name in ["foo.", "bar", "bar ", "baz", "baz."] {
    fs::write(verbatim_root.join(name), name).expect("should create file");
  }

  let rename_to = |name: &str, new_name: &str, allow_adjustment: Option<bool>| {
    rename_path_core(&test_root.join(name).to_string_lossy(), new_name, allow_adjustment)
      .map(|result| (result.name, result.adjusted))
  };
  let renamed = [
    rename_to("foo.", "foo", None),
    rename_to("bar ", "bar", Some(false)),
    rename_to("bar ", "bar", None),
    rename_to("baz.", "baz", Some(false)),
    rename_to("baz.", "baz", None),
  ];
  let items = items_in(&verbatim_root);
  fs::remove_dir_all(&verbatim_root).expect("should clean up temp root");

  assert_eq!(renamed, [
    Ok(("foo".to_string(), false)),
    Err("An item named 'bar' already exists in this folder.".to_string()),
    Ok(("bar.001".to_string(), true)),
    Err("An item named 'baz' already exists in this folder.".to_string()),
    Ok(("baz.001".to_string(), true)),
  ]);
  assert_eq!(items, ["bar.001=bar ", "bar=bar", "baz.001=baz.", "baz=baz", "foo=foo."]);
}

#[test]
fn rename_path_core_renames_a_folder_named_only_a_no_break_space_and_not_its_parent() {
  let test_root = unique_test_root("grayspace_rename_no_break_space");
  let parent = test_root.join("parent");
  fs::create_dir_all(parent.join("\u{a0}")).expect("should create folders");

  let renamed = rename_path_core(&parent.join("\u{a0}").to_string_lossy(), "x", None).map(|result| result.path);
  let items = items_in(&parent);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(renamed, Ok(parent.join("x").to_string_lossy().to_string()));
  assert_eq!(items, ["x/"]);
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

#[cfg(target_os = "windows")]
#[test]
fn rename_path_core_takes_a_link_and_the_file_it_leads_to_for_two_items() {
  let test_root = unique_test_root("grayspace_rename_file_link");
  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(test_root.join("notes.txt"), "notes").expect("should create file");
  fs::write(test_root.join("report.txt"), "report").expect("should create file");
  // A link to a file needs Developer Mode or an elevated process.
  let linked = [("notes link.txt", "notes.txt"), ("report link.txt", "report.txt")]
    .into_iter()
    .all(|(link, target)| std::os::windows::fs::symlink_file(test_root.join(target), test_root.join(link)).is_ok());
  if !linked {
    eprintln!("skipped: cannot create a link to a file here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // A link and the file it leads to are two items: either one renamed to the other's name gets a
  // number, or without adjustment an error. The link's own name in another case is still its own.
  let rename_to = |name: &str, new_name: &str, allow_adjustment: Option<bool>| {
    rename_path_core(&test_root.join(name).to_string_lossy(), new_name, allow_adjustment)
      .map(|result| (result.name, result.adjusted))
  };
  let renamed = [
    rename_to("notes link.txt", "notes.txt", Some(false)),
    rename_to("notes link.txt", "notes.txt", None),
    rename_to("report.txt", "report link.txt", None),
    rename_to("notes.001.txt", "Notes.001.txt", None),
  ];
  let items = items_in(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(renamed, [
    Err("An item named 'notes.txt' already exists in this folder.".to_string()),
    Ok(("notes.001.txt".to_string(), true)),
    Ok(("report link.001.txt".to_string(), true)),
    Ok(("Notes.001.txt".to_string(), false)),
  ]);
  assert_eq!(items, [
    "Notes.001.txt->notes.txt",
    "notes.txt=notes",
    "report link.001.txt=report",
    "report link.txt->report.txt",
  ]);
}

#[cfg(target_os = "windows")]
#[test]
fn rename_path_core_takes_a_junction_for_an_item_of_its_own_also_once_its_folder_is_gone() {
  let test_root = unique_test_root("grayspace_rename_junction");
  for folder in ["Photos", "Music", "Old"] {
    fs::create_dir_all(test_root.join(folder)).expect("should create folder");
  }
  fs::write(test_root.join("plain.txt"), "plain").expect("should create file");
  let linked = ["Photos", "Music", "Old"]
    .into_iter()
    .all(|folder| create_junction(&test_root.join(format!("{folder} link")), &test_root.join(folder)));
  if !linked {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }
  fs::remove_dir(test_root.join("Old")).expect("should remove folder");

  // A junction that leads nowhere still takes its name, and can be renamed.
  let rename_to = |name: &str, new_name: &str| {
    rename_path_core(&test_root.join(name).to_string_lossy(), new_name, None)
      .map(|result| (result.name, result.adjusted))
  };
  let renamed = [
    rename_to("Photos link", "Photos"),
    rename_to("Music", "Music link"),
    rename_to("plain.txt", "Old link"),
    rename_to("Old link", "Lost link"),
  ];
  let items = items_in(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(renamed, [
    Ok(("Photos.001".to_string(), true)),
    Ok(("Music link.001".to_string(), true)),
    Ok(("Old link.001".to_string(), true)),
    Ok(("Lost link".to_string(), false)),
  ]);
  assert_eq!(items, [
    "Lost link->Old",
    "Music link->Music",
    "Music link.001/",
    "Old link.001=plain",
    "Photos.001->Photos",
    "Photos/",
  ]);
}

#[cfg(target_os = "windows")]
#[test]
fn rename_path_core_numbers_a_name_another_item_has_in_a_folder_that_tells_case_apart() {
  let test_root = unique_test_root("grayspace_rename_case_sensitive");
  fs::create_dir_all(&test_root).expect("should create temp root");
  // A folder can be set to tell case apart, as WSL does for the folders it makes on a drive mounted
  // with case=dir.
  let is_case_sensitive = std::process::Command::new("fsutil")
    .args(["file", "setCaseSensitiveInfo"])
    .arg(&test_root)
    .arg("enable")
    .output()
    .is_ok_and(|output| output.status.success());
  if !is_case_sensitive {
    eprintln!("skipped: cannot make a folder tell case apart here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }
  fs::write(test_root.join("notes.txt"), "lower").expect("should create file");
  fs::write(test_root.join("Notes.txt"), "upper").expect("should create file");

  let renamed = rename_path_core(&test_root.join("notes.txt").to_string_lossy(), "Notes.txt", None)
    .map(|result| (result.name, result.adjusted));
  let items = items_in(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(renamed, Ok(("Notes.001.txt".to_string(), true)));
  assert_eq!(items, ["Notes.001.txt=lower", "Notes.txt=upper"]);
}

#[cfg(target_os = "windows")]
#[test]
fn rename_path_core_takes_another_hard_link_to_the_same_file_for_another_item() {
  let test_root = unique_test_root("grayspace_rename_hard_link");
  fs::create_dir_all(&test_root).expect("should create temp root");
  fs::write(test_root.join("a.txt"), "shared").expect("should create file");
  fs::hard_link(test_root.join("a.txt"), test_root.join("b.txt")).expect("should create hard link");
  fs::write(test_root.join("\u{212A}.txt"), "kelvin").expect("should create file");
  fs::hard_link(test_root.join("\u{212A}.txt"), test_root.join("K.txt")).expect("should create hard link");

  // Another hard link to the same file is an item of its own. The move alone wouldn't refuse its
  // name: NTFS moves onto it and drops the name moved. Windows tells the Kelvin sign apart from
  // 'K', though to_lowercase pairs them.
  let rename_to = |name: &str, new_name: &str, allow_adjustment: Option<bool>| {
    rename_path_core(&test_root.join(name).to_string_lossy(), new_name, allow_adjustment)
      .map(|result| (result.name, result.adjusted))
  };
  let renamed = [
    rename_to("a.txt", "b.txt", Some(false)),
    rename_to("a.txt", "b.txt", None),
    rename_to("\u{212A}.txt", "K.txt", None),
  ];
  let items = items_in(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(renamed, [
    Err("An item named 'b.txt' already exists in this folder.".to_string()),
    Ok(("b.001.txt".to_string(), true)),
    Ok(("K.001.txt".to_string(), true)),
  ]);
  assert_eq!(items, ["K.001.txt=kelvin", "K.txt=kelvin", "b.001.txt=shared", "b.txt=shared"]);
}

#[test]
fn create_folder_and_text_file_put_the_item_where_the_folder_is_listed() {
  let test_root = unique_test_root("grayspace_create_where_listed");
  fs::create_dir_all(test_root.join("Docs")).expect("should create folder");
  fs::create_dir_all(test_root.join("app")).expect("should create folder");
  let verbatim_root = fs::canonicalize(&test_root).expect("root should canonicalize");
  fs::create_dir(verbatim_root.join("Docs.")).expect("should create folder");
  fs::create_dir(verbatim_root.join("Docs ")).expect("should create folder");

  // A listing reads 'Docs.' as its sibling 'Docs', so New does too, or the new item wouldn't show.
  // 'app.' is 'app' typed with a stray dot.
  let in_folder = |name: &str| test_root.join(name).to_string_lossy().to_string();
  let created = [
    create_folder(&in_folder("Docs."), "New folder", None),
    create_text_file(&in_folder("Docs "), "untitled.txt", None),
    create_folder(&in_folder("app."), "New folder", None),
  ]
  .map(|result| result.map(|result| result.path));
  let listed = ["Docs.", "Docs ", "app."].map(|name| {
    list_directory(&in_folder(name), None, None)
      .expect("should list folder")
      .into_iter()
      .map(|entry| entry.path)
      .collect::<Vec<_>>()
  });
  let items = ["Docs", "Docs.", "Docs ", "app"].map(|name| items_in(&verbatim_root.join(name)));
  fs::remove_dir_all(&verbatim_root).expect("should clean up temp root");

  // Paths come back in the form sent, as the listing gives them.
  let sent = |folder: &str, name: &str| test_root.join(folder).join(name).to_string_lossy().to_string();
  assert_eq!(created, [
    Ok(sent("Docs.", "New folder")),
    Ok(sent("Docs ", "untitled.txt")),
    Ok(sent("app.", "New folder")),
  ]);
  assert_eq!(listed, [
    vec![sent("Docs.", "New folder")],
    vec![sent("Docs ", "untitled.txt")],
    vec![sent("app.", "New folder")],
  ]);
  assert_eq!(items, [vec!["New folder/"], vec![], vec!["untitled.txt="], vec!["New folder/"]]);
}

#[test]
fn create_text_file_creates_file_with_requested_name() {
  let test_root = unique_test_root("grayspace_create_text_file");
  fs::create_dir_all(&test_root).expect("should create temp root");

  let result = create_text_file(&test_root.to_string_lossy(), "untitled.txt", None)
    .expect("create_text_file should create file");

  assert_eq!(result.name, "untitled.txt");
  assert_eq!(result.requested_name, "untitled.txt");
  assert!(!result.adjusted);
  assert!(test_root.join("untitled.txt").is_file(), "text file should exist");

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[test]
fn create_folder_adjusts_colliding_name() {
  let test_root = unique_test_root("grayspace_create_folder_collision");
  fs::create_dir_all(test_root.join("New folder")).expect("should create colliding folder");

  let result = create_folder(&test_root.to_string_lossy(), "New folder", None)
    .expect("create_folder should adjust colliding name");

  assert_eq!(result.requested_name, "New folder");
  assert_eq!(result.name, "New folder.001");
  assert!(result.adjusted);
  assert!(test_root.join("New folder.001").is_dir(), "adjusted folder should exist");

  fs::remove_dir_all(&test_root).expect("should clean up temp root");
}

#[cfg(target_os = "windows")]
#[test]
fn create_folder_takes_a_link_that_leads_nowhere_for_an_item_of_its_own() {
  let test_root = unique_test_root("grayspace_create_folder_over_a_dangling_link");
  fs::create_dir_all(test_root.join("gone")).expect("should create folder");
  let linked = create_junction(&test_root.join("New folder"), &test_root.join("gone"));
  fs::remove_dir(test_root.join("gone")).expect("should remove the junction's folder");
  if !linked {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Taken for what it leads to, the link counted as no item, and the new folder failed on it.
  let parent = test_root.to_string_lossy().to_string();
  let created = [create_folder(&parent, "New folder", None), create_folder(&parent, "New folder", Some(false))]
    .map(|result| result.map(|result| (result.name, result.adjusted)));
  let items = items_in(&test_root);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(created, [
    Ok(("New folder.001".to_string(), true)),
    Err("An item named 'New folder' already exists in this folder.".to_string()),
  ]);
  assert_eq!(items, ["New folder->gone", "New folder.001/"]);
}

#[cfg(target_os = "windows")]
#[test]
fn create_text_file_never_writes_through_a_link_that_leads_nowhere() {
  let test_root = unique_test_root("grayspace_create_file_over_a_dangling_link");
  fs::create_dir_all(test_root.join("elsewhere")).expect("should create folder");
  // A link to a file needs Developer Mode or an elevated process.
  let target = test_root.join("elsewhere").join("notes.txt");
  if std::os::windows::fs::symlink_file(target, test_root.join("notes.txt")).is_err() {
    eprintln!("skipped: cannot create a symlink here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Taken for what it leads to, the link counted as no item, and the new file was made where it
  // leads.
  let parent = test_root.to_string_lossy().to_string();
  let created = [create_text_file(&parent, "notes.txt", None), create_text_file(&parent, "notes.txt", Some(false))]
    .map(|result| result.map(|result| (result.name, result.adjusted)));
  let items = items_in(&test_root);
  let elsewhere = items_in(&test_root.join("elsewhere"));
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(created, [
    Ok(("notes.001.txt".to_string(), true)),
    Err("An item named 'notes.txt' already exists in this folder.".to_string()),
  ]);
  assert_eq!(items, ["elsewhere/", "notes.001.txt=", "notes.txt->notes.txt"]);
  assert!(elsewhere.is_empty(), "nothing should be made where the link leads: {elsewhere:?}");
}

#[cfg(target_os = "windows")]
#[test]
fn properties_and_the_search_refresh_find_a_link_that_leads_nowhere() {
  let test_root = unique_test_root("grayspace_dangling_link_details");
  fs::create_dir_all(test_root.join("gone")).expect("should create folder");
  fs::create_dir_all(test_root.join("music")).expect("should create folder");
  let (link_path, live_link_path) = (test_root.join("photos"), test_root.join("songs"));
  let linked = create_junction(&link_path, &test_root.join("gone"))
    && create_junction(&live_link_path, &test_root.join("music"));
  fs::remove_dir(test_root.join("gone")).expect("should remove the junction's folder");
  if !linked {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }

  // Looked up through the link, it seemed not to be there, though the listing shows it. It is
  // described as the listing describes it, a folder link, while a link that leads somewhere is
  // described by what it leads to.
  let [link, live_link] = [&link_path, &live_link_path].map(|path| path.to_string_lossy().to_string());
  let properties = [&link, &live_link]
    .map(|path| filesystem_get_properties(path).map(|properties| (properties.entry_type, properties.size_bytes)));
  let existing = filesystem_existing_paths(vec![link.clone(), test_root.join("gone").to_string_lossy().to_string()]);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(properties, [Ok(("Folder".to_string(), None)), Ok(("Folder".to_string(), None))]);
  assert_eq!(existing, [link]);
}

#[test]
fn remap_path_prefix_updates_renamed_folder_and_descendants() {
  let source = PathBuf::from("C:\\Users");
  let destination = PathBuf::from("C:\\People");

  let remapped_root = remap_path_prefix(&source, &source, &destination);
  assert_eq!(remapped_root, destination);

  let source_child = PathBuf::from("C:\\Users\\docs\\note.txt");
  let remapped_child = remap_path_prefix(&source_child, &source, &destination);
  assert_eq!(remapped_child, PathBuf::from("C:\\People\\docs\\note.txt"));

  let outside_path = PathBuf::from("C:\\Other\\file.txt");
  let remapped_outside = remap_path_prefix(&outside_path, &source, &destination);
  assert_eq!(remapped_outside, outside_path);
}

/// A registered watch on `folder` that holds the folder open, as filesystem_watch_start makes one.
fn watching(watch_id: &str, folder: &Path) -> (String, ManagedFilesystemWatcher) {
  let entry = start_watch(watch_id, &folder.to_string_lossy(), |_| create_filesystem_watcher(|_| {}))
    .expect("should watch the folder");
  (watch_state_key("main", watch_id), entry)
}

/// The changes a watch on `path` reports once `change` ran, up to the first that names `last`.
fn changes_reported_until(path: &Path, change: impl FnOnce(), last: &Path) -> Result<Vec<String>, String> {
  let (sender, receiver) = mpsc::channel();
  let _watch = start_watch("watch", &path.to_string_lossy(), |entry| {
    create_reporting_watcher(entry, move |changed_path| {
      let _ = sender.send(changed_path);
    })
  })?;
  change();
  let last = last.to_string_lossy().to_string();
  let mut reported = Vec::new();
  while reported.last() != Some(&last) {
    reported.push(receiver.recv_timeout(Duration::from_secs(5)).map_err(|error| error.to_string())?);
  }
  Ok(reported)
}

#[cfg(target_os = "windows")]
#[test]
fn a_watch_reports_changes_under_the_folder_as_named_not_where_a_link_leads() {
  let test_root = unique_test_root("grayspace_watch_through_link");
  let (music, link) = (test_root.join("Music"), test_root.join("My Music"));
  fs::create_dir_all(&music).expect("should create folder");
  fs::write(music.join("song.mp3"), "song").expect("should create file");
  if !create_junction(&link, &music) {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }
  let song = link.join("song.mp3");

  // An edit of a file open in Preview, which `notify` reports only as a modification.
  let edit_song = || fs::write(music.join("song.mp3"), "new song").expect("should write");
  let reported = changes_reported_until(&link, edit_song, &song);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(reported, Ok(vec![song.to_string_lossy().to_string()]));
}

/// After a change of case, or a rename undone, the path the watch was asked for leads to its
/// folder again, and nothing in the app watches that path anew.
#[cfg(target_os = "windows")]
#[test]
fn a_resumed_watch_reports_under_the_path_it_was_asked_for() {
  let test_root = unique_test_root("grayspace_resume_through_link");
  let (music, link) = (test_root.join("Music"), test_root.join("My Music"));
  fs::create_dir_all(music.join("docs")).expect("should create folders");
  if !create_junction(&link, &music) {
    eprintln!("skipped: cannot create a junction here");
    fs::remove_dir_all(&test_root).expect("should clean up temp root");
    return;
  }
  let (sender, receiver) = mpsc::channel();
  let reporting = move |entry: &ManagedFilesystemWatcher| {
    let sender = sender.clone();
    create_reporting_watcher(entry, move |changed_path| {
      let _ = sender.send(changed_path);
    })
  };
  let docs = link.join("docs");
  let watch = start_watch("docs", &docs.to_string_lossy(), &reporting).expect("should watch the folder");
  let old_canonical = watch.canonical_path.clone();
  let mut watchers = HashMap::from([(watch_state_key("main", "docs"), watch)]);

  let suspended_keys = suspend_watchers_where(&mut watchers, |path| path == old_canonical);
  retry_while_handles_close(|| fs::rename(music.join("docs"), music.join("Docs"))).expect("should rename");
  let new_canonical = fs::canonicalize(music.join("Docs")).expect("folder should canonicalize");
  let remap = |path: &Path| remap_path_prefix(path, &old_canonical, &new_canonical);
  let resumed = resume_watchers_with(&mut watchers, &suspended_keys, remap, &reporting);
  fs::write(music.join("Docs").join("notes.txt"), "notes").expect("should write");
  let reported = receiver.recv_timeout(Duration::from_secs(5)).map_err(|error| error.to_string());
  drop(watchers);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(resumed, ["docs"]);
  assert_eq!(reported, Ok(docs.join("notes.txt").to_string_lossy().to_string()));
}

/// Folders this deep are common under node_modules.
#[cfg(target_os = "windows")]
#[test]
fn a_watch_reaches_a_folder_past_max_path() {
  let test_root = unique_test_root("grayspace_watch_long_path");
  let folder = (0..6).fold(test_root.clone(), |path, index| path.join(format!("{index}{}", "x".repeat(49))));
  fs::create_dir_all(&folder).expect("should create folders");
  let file = folder.join("a.txt");

  let reported = changes_reported_until(&folder, || fs::write(&file, "a").expect("should write"), &file);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert!(folder.as_os_str().len() > 260, "the folder should be past MAX_PATH");
  assert_eq!(reported, Ok(vec![file.to_string_lossy().to_string()]));
}

/// A pane on C:\ would otherwise relist on every change anywhere on the drive.
#[test]
fn a_watch_reports_nothing_from_inside_its_subfolders() {
  let test_root = unique_test_root("grayspace_watch_not_recursive");
  fs::create_dir_all(test_root.join("sub")).expect("should create folders");
  let top = test_root.join("top.txt");

  let write_deep_then_top = || {
    fs::write(test_root.join("sub").join("deep.txt"), "deep").expect("should write");
    fs::write(&top, "top").expect("should write");
  };
  let reported = changes_reported_until(&test_root, write_deep_then_top, &top);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let reported = reported.expect("the change at the top should be reported");
  assert!(!reported.iter().any(|path| path.ends_with("deep.txt")), "reported {reported:?}");
}

#[test]
fn start_watch_refuses_anything_but_a_folder() {
  let test_root = unique_test_root("grayspace_watch_no_folder");
  let vanishing = test_root.join("vanishing");
  fs::create_dir_all(&vanishing).expect("should create folders");
  fs::write(test_root.join("notes.txt"), "notes").expect("should create file");

  let started = ["notes.txt", "gone"].map(|name| {
    start_watch("watch", &test_root.join(name).to_string_lossy(), |_| create_filesystem_watcher(|_| {}))
      .map(|entry| entry.watch_id)
  });
  // As if the folder were removed once start_watch had looked at it.
  let vanished = start_watch("watch", &vanishing.to_string_lossy(), |_| {
    fs::remove_dir(&vanishing).expect("should remove folder");
    create_filesystem_watcher(|_| {})
  })
  .map(|entry| entry.watch_id);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  let refusal = Err("The watcher path must be an existing folder.".to_string());
  assert_eq!(started, [refusal.clone(), refusal]);
  assert!(vanished.is_err(), "a watch on a folder gone by then should fail");
}

#[test]
fn suspend_watchers_where_closes_the_matching_handles_and_keeps_the_entries() {
  let test_root = unique_test_root("grayspace_suspend_watchers");
  let (source, outside) = (test_root.join("source"), test_root.join("outside"));
  let nested = source.join("nested");
  fs::create_dir_all(&nested).expect("should create nested folder");
  fs::create_dir_all(&outside).expect("should create outside folder");
  let source_canonical = fs::canonicalize(&source).expect("source should canonicalize");
  let mut watchers = HashMap::from([
    watching("source", &source),
    watching("nested", &nested),
    watching("outside", &outside),
  ]);

  let is_affected = |path: &Path| path.starts_with(&source_canonical);
  let mut suspended_keys = suspend_watchers_where(&mut watchers, is_affected);
  let suspended_again = suspend_watchers_where(&mut watchers, is_affected);
  let still_watching = ["source", "nested", "outside"]
    .map(|watch_id| watchers[&watch_state_key("main", watch_id)].watcher.is_some());
  let registered_count = watchers.len();
  drop(watchers);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  suspended_keys.sort();
  assert_eq!(
    suspended_keys,
    [watch_state_key("main", "nested"), watch_state_key("main", "source")]
  );
  assert!(suspended_again.is_empty(), "the operation that suspended an entry resumes it");
  assert_eq!(still_watching, [false, false, true]);
  assert_eq!(registered_count, 3, "suspended entries should stay registered");
}

#[test]
fn resume_watchers_with_watches_again_at_the_remapped_path() {
  let test_root = unique_test_root("grayspace_resume_watchers");
  let (old_folder, new_folder) = (test_root.join("old"), test_root.join("new"));
  for folder in [old_folder.join("kept"), old_folder.join("gone"), new_folder.join("kept")] {
    fs::create_dir_all(folder).expect("should create folder");
  }
  let old_canonical = fs::canonicalize(&old_folder).expect("old folder should canonicalize");
  let new_canonical = fs::canonicalize(&new_folder).expect("new folder should canonicalize");
  let mut watchers = HashMap::from([
    watching("folder", &old_folder),
    watching("kept", &old_folder.join("kept")),
    watching("gone", &old_folder.join("gone")),
  ]);

  let suspended_keys =
    suspend_watchers_where(&mut watchers, |path| path.starts_with(&old_canonical));
  let mut created_with = Vec::new();
  let mut resumed = resume_watchers_with(
    &mut watchers,
    &suspended_keys,
    |path| remap_path_prefix(path, &old_canonical, &new_canonical),
    |entry| {
      created_with.push((entry.watch_id.clone(), entry.canonical_path.clone(), entry.path.clone()));
      create_filesystem_watcher(|_| {})
    },
  );
  let mut watched: Vec<(String, bool, PathBuf)> = watchers
    .into_values()
    .map(|entry| (entry.watch_id, entry.watcher.is_some(), entry.canonical_path))
    .collect();
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  resumed.sort();
  watched.sort();
  created_with.sort();
  assert_eq!(resumed, ["folder", "kept"]);
  assert_eq!(
    watched,
    [
      ("folder".to_string(), true, new_canonical.clone()),
      ("kept".to_string(), true, new_canonical.join("kept")),
    ],
    "the watch whose new folder is missing should be removed"
  );
  assert_eq!(
    created_with,
    [
      ("folder".to_string(), new_canonical.clone(), old_folder.clone()),
      ("gone".to_string(), new_canonical.join("gone"), old_folder.join("gone")),
      ("kept".to_string(), new_canonical.join("kept"), old_folder.join("kept")),
    ],
    "each watcher should map the changes at the new folder onto the path its watch was asked for"
  );
}

#[test]
fn resume_watchers_with_leaves_the_watches_stopped_or_started_again_meanwhile() {
  let test_root = unique_test_root("grayspace_resume_stopped_watchers");
  let (stopped, restarted) = (test_root.join("stopped"), test_root.join("restarted"));
  fs::create_dir_all(&stopped).expect("should create folder");
  fs::create_dir_all(&restarted).expect("should create folder");
  let mut watchers =
    HashMap::from([watching("stopped", &stopped), watching("restarted", &restarted)]);

  let suspended_keys = suspend_watchers_where(&mut watchers, |_| true);
  watchers.remove(&watch_state_key("main", "stopped"));
  let (restarted_key, restarted_entry) = watching("restarted", &restarted);
  watchers.insert(restarted_key, restarted_entry);
  let resumed = resume_watchers_with(&mut watchers, &suspended_keys, Path::to_path_buf, |_| {
    create_filesystem_watcher(|_| {})
  });
  let registered_keys: Vec<String> = watchers.keys().cloned().collect();
  drop(watchers);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert!(resumed.is_empty(), "neither watch should be resumed");
  assert_eq!(
    registered_keys,
    [watch_state_key("main", "restarted")],
    "the stopped watch should stay stopped"
  );
}

#[test]
fn restart_watchers_on_path_with_restarts_the_watches_on_the_folder_but_not_inside_it() {
  let test_root = unique_test_root("grayspace_restart_watchers");
  let folder = test_root.join("Photos");
  fs::create_dir_all(folder.join("Trips")).expect("should create folders");
  let folder_canonical = fs::canonicalize(&folder).expect("folder should canonicalize");
  let mut watchers =
    HashMap::from([watching("folder", &folder), watching("child", &folder.join("Trips"))]);

  let mut created_for = Vec::new();
  let restarted = restart_watchers_on_path_with(&mut watchers, &folder_canonical, |entry| {
    created_for.push(entry.watch_id.clone());
    create_filesystem_watcher(|_| {})
  });
  let mut watched: Vec<(String, bool, PathBuf, PathBuf)> = watchers
    .into_values()
    .map(|entry| (entry.watch_id, entry.watcher.is_some(), entry.canonical_path, entry.path))
    .collect();
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  watched.sort();
  assert_eq!(restarted, ["folder"]);
  assert_eq!(created_for, ["folder"], "the watch inside the folder should be left as it was");
  assert_eq!(
    watched,
    [
      ("child".to_string(), true, folder_canonical.join("Trips"), folder.join("Trips")),
      ("folder".to_string(), true, folder_canonical.clone(), folder.clone()),
    ],
    "a watch restarted in place should report under the path it was asked for"
  );
}

#[test]
fn rename_path_core_renames_a_folder_once_the_watch_on_its_subfolder_is_suspended() {
  let test_root = unique_test_root("grayspace_rename_watched_folder");
  let folder = test_root.join("A");
  fs::create_dir_all(folder.join("B")).expect("should create folders");
  let folder_canonical = fs::canonicalize(&folder).expect("folder should canonicalize");
  let mut watchers = HashMap::from([watching("child", &folder.join("B"))]);

  // A watch left open on A\B made this fail with "Access is denied. (os error 5)" every time.
  suspend_watchers_where(&mut watchers, |path| path.starts_with(&folder_canonical));
  let result = rename_path_core(&folder.to_string_lossy(), "C", None).map(|result| result.name);
  let moved_with_folder = test_root.join("C").join("B").is_dir();
  drop(watchers);
  fs::remove_dir_all(&test_root).expect("should clean up temp root");

  assert_eq!(result, Ok("C".to_string()));
  assert!(moved_with_folder, "the subfolder should move with its folder");
}

#[test]
fn retry_while_handles_close_tries_once_more_only_while_a_handle_is_open() {
  let run_failing_with = |codes: &[i32]| {
    let mut attempts = 0;
    let result = retry_while_handles_close(|| {
      attempts += 1;
      codes.get(attempts - 1).map_or(Ok(()), |&code| Err(io::Error::from_raw_os_error(code)))
    });
    (attempts, result.is_ok())
  };

  assert_eq!(run_failing_with(&[32]), (2, true), "a sharing violation should be tried again");
  assert_eq!(run_failing_with(&[5, 5]), (2, false), "access denied should be tried again once");
  assert_eq!(run_failing_with(&[2]), (1, false), "a missing file should not be tried again");
}

