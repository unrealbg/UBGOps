use ubgops_model::{AppError, ErrorCode};

pub const MAX_REMOTE_PATH_BYTES: usize = 4096;

pub fn validate_remote_path(path: &str) -> Result<(), AppError> {
    if path.is_empty()
        || path.len() > MAX_REMOTE_PATH_BYTES
        || path.contains('\0')
        || !path.starts_with('/')
    {
        return Err(policy(
            "The remote path must be absolute, non-empty, contain no NUL, and be at most 4096 bytes.",
        ));
    }
    if path != "/" {
        if path.ends_with('/') {
            return Err(policy(
                "The remote path must be canonical without a trailing slash.",
            ));
        }
        for segment in path[1..].split('/') {
            if segment.is_empty() || segment == "." || segment == ".." {
                return Err(policy(
                    "The remote path contains an invalid empty, '.', or '..' segment.",
                ));
            }
        }
    }
    Ok(())
}

pub fn validate_child_name(name: &str) -> Result<(), AppError> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\0')
        || name.len() > 255
    {
        return Err(policy("The server returned an unsafe child entry name."));
    }
    Ok(())
}

pub fn join_remote(parent: &str, child: &str) -> Result<String, AppError> {
    validate_remote_path(parent)?;
    validate_child_name(child)?;
    let joined = if parent == "/" {
        format!("/{child}")
    } else {
        format!("{parent}/{child}")
    };
    validate_remote_path(&joined)?;
    Ok(joined)
}

pub fn parent_remote(path: &str) -> Result<String, AppError> {
    validate_remote_path(path)?;
    if path == "/" {
        return Ok("/".into());
    }
    Ok(match path.rsplit_once('/') {
        Some(("", _)) | None => "/".into(),
        Some((parent, _)) => parent.into(),
    })
}

pub fn display_name(value: &str) -> String {
    let mut output = String::new();
    for character in value.chars() {
        if character.is_control() || is_bidi_control(character) {
            use std::fmt::Write;
            let _ = write!(output, "\\u{{{:04X}}}", character as u32);
        } else {
            output.push(character);
        }
    }
    output
}

pub(crate) fn is_reserved_windows_device_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end_matches(['.', ' ']);
    let upper = stem.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let mut chars = stem.chars();
    let (Some(a), Some(b), Some(c), Some(d), None) = (
        chars.next(),
        chars.next(),
        chars.next(),
        chars.next(),
        chars.next(),
    ) else {
        return false;
    };
    let prefix = [
        a.to_ascii_uppercase(),
        b.to_ascii_uppercase(),
        c.to_ascii_uppercase(),
    ];
    matches!(prefix, ['C', 'O', 'M'] | ['L', 'P', 'T'])
        && matches!(d, '0'..='9' | '\u{00B9}' | '\u{00B2}' | '\u{00B3}')
}

pub fn validate_windows_file_name(name: &str) -> Result<(), AppError> {
    validate_child_name(name)?;
    if name.ends_with(['.', ' '])
        || name.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
        || name.chars().any(|c| c.is_control() || is_bidi_control(c))
    {
        return Err(policy(
            "The remote name is not a valid Windows file name. Rename it explicitly before download.",
        ));
    }
    if is_reserved_windows_device_name(name) {
        return Err(policy(
            "The remote name is reserved by Windows. Rename it explicitly before download.",
        ));
    }
    Ok(())
}

fn is_bidi_control(c: char) -> bool {
    matches!(c as u32, 0x061C | 0x200E | 0x200F | 0x202A..=0x202E | 0x2066..=0x2069)
}

fn policy(message: &'static str) -> AppError {
    AppError::new(ErrorCode::FilePolicy, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_server_traversal_and_windows_aliases() {
        for name in ["", ".", "..", "a/b", "a\0b"] {
            assert!(validate_child_name(name).is_err());
        }
        for name in [
            "CON",
            "nul.txt",
            "name.",
            "a:b",
            "dir\\file",
            "report_\u{202E}fdp.exe",
            "a\u{2066}b.txt",
            "a\u{200F}b.txt",
            "a\u{061C}b.txt",
            "COM0",
            "LPT0.txt",
            "COM\u{00B9}.txt",
            "LPT\u{00B3}",
            "CONIN$",
            "CONOUT$",
            "conin$.txt",
        ] {
            assert!(
                validate_windows_file_name(name).is_err(),
                "expected rejection for {name:?}"
            );
        }
        assert_eq!(
            join_remote("/home/test", "кирилица ' -$.txt").unwrap(),
            "/home/test/кирилица ' -$.txt"
        );
    }

    #[test]
    fn rejects_non_canonical_remote_paths_and_fixes_root_parent() {
        for bad in [
            "", "rel/path", "/a/../b", "../a", "/a/..", "/a/./b", "/a//b", "//", "/a/b/", "/a\0b",
        ] {
            assert!(
                validate_remote_path(bad).is_err(),
                "expected rejection for {bad:?}"
            );
        }
        for good in ["/", "/file.txt", "/a/b/c"] {
            assert!(
                validate_remote_path(good).is_ok(),
                "expected ok for {good:?}"
            );
        }
        assert_eq!(parent_remote("/").unwrap(), "/");
        assert_eq!(parent_remote("/file.txt").unwrap(), "/");
        assert_eq!(parent_remote("/a/b/c").unwrap(), "/a/b");
    }

    #[test]
    fn escapes_controls_only_for_display() {
        assert_eq!(display_name("a\n\u{202e}b"), "a\\u{000A}\\u{202E}b");
    }
}
