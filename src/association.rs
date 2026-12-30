use anyhow::Result;
use windows::{Win32::System::Registry::*, core::HSTRING};

fn set(path: &str, name: &str, value: &str) -> Result<()> {
    let path = HSTRING::from(format!("Software\\Classes\\{path}"));
    let name = HSTRING::from(name);
    let bytes: Vec<u8> = value
        .encode_utf16()
        .chain([0])
        .flat_map(u16::to_le_bytes)
        .collect();
    unsafe {
        let mut key = HKEY::default();
        RegCreateKeyW(HKEY_CURRENT_USER, &path, &mut key).ok()?;
        let status = RegSetValueExW(key, &name, None, REG_SZ, Some(&bytes));
        let _ = RegCloseKey(key);
        status.ok()?;
    }
    Ok(())
}

#[link(name = "shell32")]
unsafe extern "system" {
    fn SHChangeNotify(
        event: i32,
        flags: u32,
        item1: *const std::ffi::c_void,
        item2: *const std::ffi::c_void,
    );
}

// Advertise the handler for the current user without replacing UserChoice.
pub fn register() -> Result<()> {
    let exe = std::env::current_exe()?;
    let cmd = format!(r#""{}" "%1""#, exe.display());
    let app = format!(
        "Applications\\{}",
        exe.file_name().unwrap().to_string_lossy()
    );
    set(&app, "FriendlyAppName", "NexusMC")?;
    set(&format!(r"{app}\shell\open\command"), "", &cmd)?;
    set(&format!(r"{app}\SupportedTypes"), ".nexuspack", "")?;
    set("NexusMC.Pack", "", "Сборка NexusMC")?;
    set("NexusMC.Pack", "FriendlyAppName", "NexusMC")?;
    set(r"NexusMC.Pack\shell\open\command", "", &cmd)?;
    set(r".nexuspack\OpenWithProgids", "NexusMC.Pack", "")?;
    unsafe { SHChangeNotify(0x08000000, 0, std::ptr::null(), std::ptr::null()) }
    Ok(())
}
