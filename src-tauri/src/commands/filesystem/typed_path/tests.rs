use super::resolve_typed_path;
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

#[test]
fn a_typed_path_is_read_relative_to_the_folder_on_screen_and_in_the_form_items_are_listed() {
  let unique_id = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .expect("system time should be after unix epoch")
    .as_nanos();
  let test_root = std::env::temp_dir().join(format!("grayspace_typed_path_test_{unique_id}"));
  fs::create_dir_all(test_root.join("Photos").join("2024")).expect("should create folders");
  // The temp folder's own path may hold 8.3 names, which come back in full.
  let root = resolve_typed_path(&test_root.to_string_lossy(), "");
  let photos = format!(r"{root}\Photos");
  let year = format!(r"{photos}\2024");

  assert_eq!(resolve_typed_path("2024", &photos), year);
  assert_eq!(resolve_typed_path("..", &photos), root);
  assert_eq!(resolve_typed_path(&format!("{}/Photos/./2024", root.replace('\\', "/")), &photos), year);
  assert_eq!(resolve_typed_path(&format!(" \"{year}\" "), &photos), year);
  assert_eq!(resolve_typed_path(&format!(r"\\?\{year}"), &photos), year);
  // A missing folder still loses its '..', so the error names the folder Windows would look for.
  assert_eq!(resolve_typed_path(r"missing\..\2024\new", &photos), format!(r"{year}\new"));
  // It has no form without '\\?\', so it stays as typed instead of turning into a name inside the folder on screen.
  let volume_path = r"\\?\Volume{00000000-0000-0000-0000-000000000000}\Photos";
  assert_eq!(resolve_typed_path(volume_path, &photos), volume_path);
  fs::remove_dir_all(&test_root).expect("should remove temp root");
}

#[test]
fn a_drive_typed_alone_opens_its_root() {
  // Windows reads it as the process's current folder on that drive: here, the test's own.
  let current_folder = std::env::current_dir().expect("should have a current folder");
  let drive = &current_folder.to_string_lossy()[..2];

  assert_eq!(resolve_typed_path(drive, ""), format!(r"{drive}\"));
  assert_eq!(resolve_typed_path(&format!(r"\\?\{drive}"), ""), format!(r"{drive}\"));
}

#[test]
fn a_server_typed_without_a_share_stays_a_network_path() {
  for typed in [r"\\nas", "//nas", r"\\?\UNC\nas"] {
    assert_eq!(resolve_typed_path(typed, r"D:\Photos"), r"\\nas");
  }
}

#[test]
fn a_typed_short_name_is_read_in_full() {
  // The shell names items the long way only, so a pane's path has to as well.
  assert_eq!(resolve_typed_path(r"c:\progra~1", ""), r"c:\Program Files");
}
