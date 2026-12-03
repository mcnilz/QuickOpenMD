#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FileAssociationAction {
    Register,
    Remove,
}

#[tauri::command]
pub(crate) fn set_file_associations(action: FileAssociationAction) -> Result<(), String> {
    #[cfg(windows)]
    return windows::set_registration(action).map_err(|error| {
        let verb = match action {
            FileAssociationAction::Register => "register",
            FileAssociationAction::Remove => "remove",
        };
        format!("Could not {verb} file associations. {error}")
    });

    #[cfg(not(windows))]
    {
        let _ = action;
        Err("File associations are only available on Windows.".into())
    }
}

#[cfg(windows)]
mod windows {
    use super::FileAssociationAction;
    use std::{env, ffi::OsString, io, ptr};
    use windows_sys::Win32::UI::Shell::{SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify};
    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, KEY_SET_VALUE},
    };

    const APP_NAME: &str = "QuickOpenMD";
    const PROG_ID: &str = "de.mschnabel.quickopenmd.Document";
    const CLASSES: &str = r"Software\Classes";
    const CAPABILITIES: &str = r"Software\de.mschnabel.quickopenmd\Capabilities";
    const REGISTERED_APPS: &str = r"Software\RegisteredApplications";
    const EXTENSIONS: [&str; 2] = [".md", ".markdown"];

    pub(super) fn set_registration(action: FileAssociationAction) -> io::Result<()> {
        let user = RegKey::predef(HKEY_CURRENT_USER);
        let result = match action {
            FileAssociationAction::Register => register(&user),
            FileAssociationAction::Remove => unregister(&user),
        };
        // The association event takes two null item pointers. Notify also after partial writes.
        unsafe {
            SHChangeNotify(
                SHCNE_ASSOCCHANGED as i32,
                SHCNF_IDLIST,
                ptr::null(),
                ptr::null(),
            )
        };
        result
    }

    fn register(user: &RegKey) -> io::Result<()> {
        let executable = env::current_exe()?;
        let mut quoted_executable = OsString::from("\"");
        quoted_executable.push(&executable);
        quoted_executable.push("\"");
        let mut icon = quoted_executable.clone();
        icon.push(",0");
        let mut command = quoted_executable;
        command.push(" \"%1\"");

        let (prog_id, _) = user.create_subkey(format!(r"{CLASSES}\{PROG_ID}"))?;
        prog_id.set_value("", &"Markdown Document")?;
        prog_id
            .create_subkey("DefaultIcon")?
            .0
            .set_value("", &icon)?;
        prog_id
            .create_subkey(r"shell\open\command")?
            .0
            .set_value("", &command)?;

        let (capabilities, _) = user.create_subkey(CAPABILITIES)?;
        capabilities.set_value("ApplicationName", &APP_NAME)?;
        capabilities.set_value(
            "ApplicationDescription",
            &"Read local Markdown documents with Mermaid diagrams.",
        )?;
        let (associations, _) = capabilities.create_subkey("FileAssociations")?;
        for extension in EXTENSIONS {
            associations.set_value(extension, &PROG_ID)?;
            user.create_subkey(open_with(extension))?
                .0
                .set_value(PROG_ID, &"")?;
        }
        user.create_subkey(REGISTERED_APPS)?
            .0
            .set_value(APP_NAME, &CAPABILITIES)
    }

    fn unregister(user: &RegKey) -> io::Result<()> {
        remove_value(user, REGISTERED_APPS, APP_NAME)?;
        for extension in EXTENSIONS {
            remove_value(user, &open_with(extension), PROG_ID)?;
        }
        ignore_missing(user.delete_subkey_all(CAPABILITIES))?;
        ignore_missing(user.delete_subkey_all(format!(r"{CLASSES}\{PROG_ID}")))
    }

    fn open_with(extension: &str) -> String {
        format!(r"{CLASSES}\{extension}\OpenWithProgids")
    }

    fn remove_value(user: &RegKey, key: &str, name: &str) -> io::Result<()> {
        ignore_missing(
            user.open_subkey_with_flags(key, KEY_SET_VALUE)
                .and_then(|key| key.delete_value(name)),
        )
    }

    fn ignore_missing(result: io::Result<()>) -> io::Result<()> {
        match result {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }
}
