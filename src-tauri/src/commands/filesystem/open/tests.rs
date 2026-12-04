use super::platform::open;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use windows::core::{Interface, HSTRING};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
  CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
  COINIT_DISABLE_OLE1DDE,
};
use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

fn unique_test_root(prefix: &str) -> PathBuf {
  let unique_id = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .expect("system time should be after unix epoch")
    .as_nanos();
  std::env::temp_dir().join(format!("{prefix}_{unique_id}"))
}

// Only a file that can't be opened makes no app start and no window open.
#[test]
fn open_fails_for_a_missing_file_instead_of_running_a_script_named_like_it() {
  let test_root = unique_test_root("grayspace_open_test");
  fs::create_dir_all(&test_root).expect("should create temp root");
  // Given the path as a name, the shell would run this in place of the missing 'report'.
  fs::write(test_root.join("report.cmd"), "@exit\r\n").expect("should create the script");
  let path = test_root.join("report").to_string_lossy().to_string();

  unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) }
    .ok()
    .expect("should enter a single-threaded apartment");
  let result = open(&path, HWND::default());
  unsafe { CoUninitialize() };

  let error = result.expect_err("opening a missing file should fail");
  assert!(error.starts_with(&format!("Windows could not open '{path}': ")), "{error}");
  fs::remove_dir_all(&test_root).expect("should remove temp root");
}

// Explorer's folder shortcut: a folder that the shell shows with another folder's files in place of its own.
fn create_folder_shortcut(folder: &Path, target: &Path) {
  fs::create_dir_all(folder).expect("should create the shortcut folder");
  let link: IShellLinkW =
    unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }.expect("should create a shell link");
  unsafe { link.SetPath(&HSTRING::from(target)) }.expect("should point the link at the target");
  let file: IPersistFile = link.cast().expect("a shell link should save as a file");
  unsafe { file.Save(&HSTRING::from(folder.join("target.lnk").as_path()), true) }.expect("should save target.lnk");
}

#[test]
fn open_refuses_a_file_in_a_folder_shortcut_instead_of_running_the_targets_file() {
  let test_root = unique_test_root("grayspace_open_shortcut_test");
  let target = test_root.join("payload");
  fs::create_dir_all(&target).expect("should create the target");
  // Both scripts end at once, in case one does run.
  fs::write(target.join("setup.cmd"), "@exit\r\n").expect("should create the target's script");
  let folder = test_root.join("tools.{0AFACED1-E828-11D1-9187-B532F1E9575D}");

  unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) }
    .ok()
    .expect("should enter a single-threaded apartment");
  create_folder_shortcut(&folder, &target);
  fs::write(folder.join("setup.cmd"), "@exit\r\n").expect("should create the listed script");
  let path = folder.join("setup.cmd").to_string_lossy().to_string();
  let result = open(&path, HWND::default());
  unsafe { CoUninitialize() };

  let other = target.join("setup.cmd").to_string_lossy().to_string();
  assert_eq!(result, Err(format!("Windows could not open '{path}': it would open '{other}' instead.")));
  fs::remove_dir_all(&test_root).expect("should remove temp root");
}
