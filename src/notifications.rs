use crate::{V, api::text};
use anyhow::Result;

fn message(name: &str, d: &V) -> Option<(&'static str, &'static str, String)> {
    let status = text(&d["status"]);
    match name {
        "install_done" if d["patch"]["interrupted"] != true => {
            let label = text(&d["profile_name"]);
            let label = if label.is_empty() { "Minecraft" } else { label };
            match status {
                "ready" => Some((
                    "notify_versions",
                    "Версия установлена",
                    format!("{label} — можно играть."),
                )),
                "error" => Some((
                    "notify_errors",
                    "Не удалось установить версию",
                    format!("{label} — подробности в разделе «Загрузки»."),
                )),
                _ => None,
            }
        }
        "store_install" | "browse_download" => match status {
            "done" if d["failed_deps"].as_array().is_some_and(|x| !x.is_empty()) => Some((
                "notify_errors",
                "Не все зависимости установлены",
                text(&d["filename"]).into(),
            )),
            "done" => Some((
                "notify_content",
                "Загрузка завершена",
                text(&d["filename"]).into(),
            )),
            "error" if !text(&d["error"]).contains("Отменено") => Some((
                "notify_errors",
                "Ошибка загрузки",
                "Не удалось установить контент. Проверьте раздел «Загрузки».".into(),
            )),
            _ => None,
        },
        "game_crash" => Some((
            "notify_errors",
            "Minecraft завершился с ошибкой",
            "Подробности доступны в журнале игры.".into(),
        )),
        "launch_failed" => Some((
            "notify_errors",
            "Не удалось запустить Minecraft",
            "Откройте лаунчер, чтобы посмотреть причину.".into(),
        )),
        _ => None,
    }
}

pub fn notify(app: &crate::api::App, name: &str, d: &V) {
    let Some((key, title, body)) = message(name, d) else {
        return;
    };
    if std::env::args().any(|a| a == "--self-test")
        || app.state.lock().unwrap()["config"][key] == false
    {
        return;
    }
    std::thread::spawn(move || {
        let _ = show(title, &body);
    });
}

fn escape(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control() && !matches!(*c, '\u{fffe}' | '\u{ffff}'))
        .take(160)
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(windows)]
pub fn show(title: &str, body: &str) -> Result<()> {
    use anyhow::Context;
    use windows::{
        Data::Xml::Dom::XmlDocument,
        UI::Notifications::*,
        Win32::System::{Registry::*, WinRT::*},
        core::{HSTRING, w},
    };
    // Called on a fresh worker thread. Register the portable launcher for this user only.
    unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { RoUninitialize() }
        }
    }
    let _guard = Apartment;
    unsafe {
        let mut key = HKEY::default();
        RegCreateKeyW(
            HKEY_CURRENT_USER,
            w!("Software\\Classes\\AppUserModelId\\NexusMC.Launcher"),
            &mut key,
        )
        .ok()?;
        let bytes: Vec<_> = "NexusMC\0"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let result = RegSetValueExW(key, w!("DisplayName"), None, REG_SZ, Some(&bytes));
        let _ = RegCloseKey(key);
        result.ok()?;
    }
    let notifier =
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from("NexusMC.Launcher"))
            .context("CreateToastNotifier")?;
    anyhow::ensure!(
        !matches!(notifier.Setting(), Ok(setting) if setting!=NotificationSetting::Enabled),
        "Уведомления отключены в параметрах Windows."
    );
    let xml = XmlDocument::new()?;
    xml.LoadXml(&HSTRING::from(format!("<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual></toast>",escape(title),escape(body))))?;
    notifier
        .Show(&ToastNotification::CreateToastNotification(&xml)?)
        .context("Show")?;
    Ok(())
}
#[cfg(not(windows))]
pub fn show(_: &str, _: &str) -> Result<()> {
    anyhow::bail!("Требуется Windows")
}

#[test]
fn notification_rules() {
    use serde_json::json;
    assert!(
        message(
            "install_done",
            &json!({"status":"error","patch":{"interrupted":true}})
        )
        .is_none()
    );
    assert!(message("store_install", &json!({"status":"progress"})).is_none());
    assert_eq!(
        message(
            "install_done",
            &json!({"status":"ready","profile_name":"Forge"})
        )
        .unwrap()
        .0,
        "notify_versions"
    );
    assert_eq!(
        message("browse_download", &json!({"status":"error"}))
            .unwrap()
            .0,
        "notify_errors"
    );
    assert_eq!(escape("A&B<1>"), "A&amp;B&lt;1&gt;");
}

#[cfg(windows)]
#[test]
#[ignore = "Sends a real local Windows notification"]
fn test_windows_delivery() -> Result<()> {
    show(
        "Проверка уведомлений",
        "NexusMC сообщит о завершении загрузки и ошибках.",
    )
}
