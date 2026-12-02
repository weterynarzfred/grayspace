// Windows' rules for file and folder names, kept the same as naming.rs (invalid_name_reason), so
// what the bulk rename dialog marks is what the backend refuses.

// Checked on the part before the first dot, with trailing spaces dropped ('con.txt', 'CON .txt').
// Like Rust's eq_ignore_ascii_case, only ASCII letters match in any case: without the u flag, /i
// never folds a non-ASCII letter into an ASCII one (dotless 'ı' into 'I'). COM0 and LPT0 are on
// Microsoft's list, though Windows 10 accepts them.
const RESERVED_DEVICE_NAME = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])$/i;

// What names are compared by. NTFS uppercases a name one UTF-16 unit at a time, so a letter whose
// uppercase takes more units ('ß' to 'SS', 'ﬀ' to 'FF') stays itself, and so do surrogate pairs.
// It only approximates NTFS's own table: it joins names NTFS keeps apart ('ı' and 'i', 'σ' and
// 'ς'), and keeps apart the Greek letters with a iota subscript NTFS joins ('ᾳ' and 'ᾼ'), which
// MoveFileExW then refuses at run time.
export function getNameKey(name) {
  // Most names are printable ASCII, which uppercases the same as a whole, ten times faster. The
  // dialog keys every row on each keystroke.
  if (/^[\u0020-\u007E]*$/.test(name)) return name.toUpperCase();
  return name.split("").map((unit) => {
    const upper = unit.toUpperCase();
    return upper.length === 1 ? upper : unit;
  }).join("");
}

// Why Windows would refuse `name` or store it under another one, in naming.rs's order and words;
// "" when the name is fine. The last check is JS's own: a Rust string can't hold a lone surrogate.
export function getNameError(name) {
  if (!name) return "The name cannot be empty.";
  if ([...name].some((character) => character < " ")) return "The name cannot contain control characters.";
  const forbiddenCharacter = name.match(/[<>:"/\\|?*]/)?.[0];
  if (forbiddenCharacter) return `The name cannot contain '${forbiddenCharacter}'.`;
  if (/[. ]$/.test(name)) return "The name cannot end with a dot or a space.";
  const deviceName = name.split(".")[0].replace(/ +$/, "");
  if (RESERVED_DEVICE_NAME.test(deviceName)) return `'${deviceName}' is reserved by Windows.`;
  if (name.length > 255) return "The name cannot be longer than 255 characters.";
  if (!name.isWellFormed()) return "The name cannot contain a broken character.";
  return "";
}
