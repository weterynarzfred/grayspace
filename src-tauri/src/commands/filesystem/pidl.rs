//! The shell's id for an item (a PIDL), which the Windows menu and opening a file hand to the shell instead of
//! a path.

use windows::core::HSTRING;
use windows::Win32::System::Com::{CoTaskMemFree, IBindCtx};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{ILFree, SHGetNameFromIDList, SHParseDisplayName, SIGDN_FILESYSPATH};

pub(super) struct Pidl(pub(super) *mut ITEMIDLIST);

impl Pidl {
  pub(super) fn parse(path: &str) -> Result<Self, String> {
    let mut pidl = std::ptr::null_mut();
    unsafe { SHParseDisplayName(&HSTRING::from(path), None::<&IBindCtx>, &mut pidl, 0, None) }
      .map_err(|error| format!("Windows could not open '{path}': {}", error.message()))?;
    Ok(Self(pidl))
  }

  /// The item's path as the shell has it: names as stored on disk, long names in place of 8.3 ones.
  pub(super) fn file_system_path(&self) -> Result<String, String> {
    let name = unsafe { SHGetNameFromIDList(self.0, SIGDN_FILESYSPATH) }.map_err(|error| error.message())?;
    let path = unsafe { name.to_string() };
    unsafe { CoTaskMemFree(Some(name.0 as *const _)) };
    let path = path.map_err(|error| error.to_string())?;
    // Past MAX_PATH the shell names it with a '\\?\' prefix, which a listed path doesn't have.
    Ok(path.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(path))
  }
}

impl Drop for Pidl {
  fn drop(&mut self) {
    unsafe { ILFree(Some(self.0 as *const _)) };
  }
}
