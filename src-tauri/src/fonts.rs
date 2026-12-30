use std::collections::BTreeSet;

#[derive(Default, serde::Serialize)]
pub(crate) struct FontFamilies {
    all: BTreeSet<String>,
    monospace: BTreeSet<String>,
}

impl FontFamilies {
    fn insert(&mut self, name: String, fixed: bool) {
        if fixed {
            self.monospace.insert(name.clone());
        }
        self.all.insert(name);
    }
}

#[tauri::command]
pub(crate) async fn installed_fonts() -> FontFamilies {
    families()
}

#[cfg(windows)]
fn families() -> FontFamilies {
    use std::ptr::null_mut;
    use windows_sys::Win32::Graphics::Gdi::{
        DEFAULT_CHARSET, EnumFontFamiliesExW, GetDC, LOGFONTW, ReleaseDC, TEXTMETRICW,
        TMPF_FIXED_PITCH,
    };

    unsafe extern "system" fn collect(
        font: *const LOGFONTW,
        metrics: *const TEXTMETRICW,
        _: u32,
        data: isize,
    ) -> i32 {
        // GDI calls synchronously with valid font and metric pointers and our live collection.
        let face = unsafe { &(*font).lfFaceName };
        let names = unsafe { &mut *(data as *mut FontFamilies) };
        let len = face.iter().position(|&c| c == 0).unwrap_or(face.len());
        let name = String::from_utf16_lossy(&face[..len]);
        // Vertical aliases of East Asian families begin with @.
        if !name.is_empty() && !name.starts_with('@') {
            // In TEXTMETRIC, a set TMPF_FIXED_PITCH bit means variable pitch.
            let fixed = unsafe { (*metrics).tmPitchAndFamily } & TMPF_FIXED_PITCH == 0;
            names.insert(name, fixed);
        }
        1
    }

    let mut names = FontFamilies::default();
    let filter = LOGFONTW {
        lfCharSet: DEFAULT_CHARSET,
        ..Default::default()
    };
    // Acquire and release the screen DC on this thread without yielding.
    unsafe {
        let dc = GetDC(null_mut());
        if !dc.is_null() {
            EnumFontFamiliesExW(
                dc,
                &filter,
                Some(collect),
                std::ptr::from_mut(&mut names) as isize,
                0,
            );
            ReleaseDC(null_mut(), dc);
        }
    }
    names
}

#[cfg(not(windows))]
fn families() -> FontFamilies {
    let Ok(output) = std::process::Command::new("fc-list")
        .args(["--format", "%{family[0]}\t%{spacing}\n"])
        .output()
    else {
        return FontFamilies::default();
    };
    let mut names = FontFamilies::default();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if let Some((name, spacing)) = line.split_once('\t')
            && !name.is_empty()
        {
            // Fontconfig FC_MONO and FC_CHARCELL.
            names.insert(name.to_owned(), matches!(spacing, "100" | "110"));
        }
    }
    names
}
