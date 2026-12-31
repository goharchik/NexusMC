pub use crate::launch::{list, safe, text};
pub use anyhow::{Context, Result, bail, ensure};
pub use serde_json::{Value as V, json};
pub use std::{
    fs,
    io::{Read, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tao::event_loop::EventLoopProxy;
use uuid::Uuid;
fn memory() -> Result<V> {
    use windows_sys::Win32::System::SystemInformation::{
        GetPhysicallyInstalledSystemMemory, GlobalMemoryStatusEx, MEMORYSTATUSEX,
    };
    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..unsafe { std::mem::zeroed() }
    };
    ensure!(
        unsafe { GlobalMemoryStatusEx(&mut status) } != 0,
        "Не удалось определить объём ОЗУ"
    );
    let mut kb = 0;
    let installed = if unsafe { GetPhysicallyInstalledSystemMemory(&mut kb) } != 0 {
        kb / 1024
    } else {
        status.ullTotalPhys / 1048576
    };
    Ok(
        json!({"installed":installed,"total":status.ullTotalPhys/1048576,"available":status.ullAvailPhys/1048576}),
    )
}
pub fn uid() -> String {
    Uuid::new_v4().to_string()
}
pub fn now() -> String {
    chrono::Local::now().to_rfc3339()
}
pub fn read(p: impl AsRef<Path>) -> Result<V> {
    Ok(serde_json::from_slice(&fs::read(p)?)?)
}
pub fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    fs::create_dir_all(path.parent().context("Нет папки")?)?;
    let tmp = path.with_extension(uid());
    fs::write(&tmp, bytes)?;
    fs::rename(tmp, path)?;
    Ok(())
}
pub fn file(dir: &Path, name: &str) -> Result<PathBuf> {
    ensure!(!name.contains(['/', '\\']), "Некорректное имя файла");
    safe(dir, name)
}
pub fn open(p: impl AsRef<Path>) -> Result<V> {
    let p = p.as_ref();
    ensure!(p.exists(), "Путь не найден");
    Command::new(if p.is_dir() {
        "explorer.exe"
    } else {
        "notepad.exe"
    })
    .arg(p)
    .spawn()?;
    Ok(ok())
}
pub fn link(url: &str) -> Result<V> {
    ensure!(
        matches!(url::Url::parse(url)?.scheme(), "https" | "http"),
        "Недопустимый адрес"
    );
    Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn()?;
    Ok(ok())
}
pub fn ok() -> V {
    json!({"ok":true})
}
pub fn size(p: &Path) -> u64 {
    let Ok(meta) = p.symlink_metadata() else {
        return 0;
    };
    use std::os::windows::fs::MetadataExt;
    if meta.file_attributes() & 0x400 != 0 {
        return 0;
    }
    if meta.is_file() {
        return meta.len();
    }
    fs::read_dir(p)
        .into_iter()
        .flatten()
        .flatten()
        .map(|x| size(&x.path()))
        .sum()
}
pub fn remove(p: &Path) -> Result<()> {
    if p.is_dir() {
        fs::remove_dir_all(p)?
    } else if p.exists() {
        fs::remove_file(p)?
    }
    Ok(())
}
#[derive(Default)]
pub struct DeveloperSession {
    pub until: Option<Instant>,
    pub imports: bool,
}
impl DeveloperSession {
    pub fn active(&self) -> bool {
        self.until.is_some_and(|t| t > Instant::now())
    }
}
pub struct App {
    pub ely_sessions: Mutex<std::collections::HashMap<String, String>>,
    pub developer: Mutex<DeveloperSession>,
    pub root: PathBuf,
    pub state: Mutex<V>,
    pub control: crate::downloads::Control,
    pub running: Mutex<std::collections::HashSet<String>>,
    pub log: Mutex<PathBuf>,
    pub proxy: EventLoopProxy<V>,
    pub http: ureq::Agent,
    pub active: Mutex<std::collections::HashSet<String>>,
    pub bundle_file: Mutex<Option<(String, fs::File)>>,
    pub catalog: Mutex<std::collections::HashMap<String, V>>,
}
impl App {
    pub fn new(proxy: EventLoopProxy<V>) -> Result<Arc<Self>> {
        let smoke = std::env::args().any(|a| a == "--self-test");
        let root = if smoke {
            std::env::temp_dir().join(format!("NexusMC-smoke-{}", uid()))
        } else {
            std::env::home_dir()
                .context("Профиль Windows")?
                .join(".nexusmc")
        };
        for dir in [
            "instances",
            "logs",
            "cache",
            "skins",
            "runtimes",
            "wallpapers",
            "temp",
            "backups",
        ] {
            fs::create_dir_all(root.join(dir))?
        }
        let mut s = json!({"config":{"game_dir_root":root.join("instances"),"theme":"dark","radius":12,"accent_color":"#7668e8","animations":true,"max_ram_default":4096,"update_client":true,"smooth_game":true,"confirm_delete":true,"density":"comfortable","gradient_speed":12,"gradient_intensity":35,"servers":[],"keybinds":[],"overlay_hotkey":[9,192],"overlay_enabled":true},"versions":[],"accounts":{"accounts":[],"selected":null},"app_name":"NexusMC","app_version":env!("CARGO_PKG_VERSION")});
        if smoke {
            let mods = root.join("instances/test/mods");
            fs::create_dir_all(&mods)?;
            write(
                &root.join("versions/1.21/1.21.json"),
                br#"{"javaVersion":{"majorVersion":21}}"#,
            )?;
            fs::write(mods.join("sample.jar"), b"sample")?;
            fs::write(mods.join("extra.jar.disabled"), b"extra")?;
            s["config"]["selected_version_id"] = json!("test");
            s["versions"] = json!([{"id":"other","name":"Second","mc_version":"1.20","loader":"vanilla","status":"ready","ram_mb":2048},{"id":"test","name":"Test","mc_version":"1.21","loader":"vanilla","status":"ready","ram_mb":2048}]);
        }
        for k in ["config", "accounts", "versions"] {
            let path = root.join(format!("{k}.json"));
            if !path.exists() {
                continue;
            }
            let v = read(&path).with_context(|| format!("Ошибка чтения {}", path.display()))?;
            match k {
                "config" => s[k]
                    .as_object_mut()
                    .unwrap()
                    .extend(v.as_object().context("Настройки")?.clone()),
                "versions" => s[k] = v[k].clone(),
                _ => s[k] = v,
            }
        }
        for v in s["versions"]
            .as_array_mut()
            .context("Повреждён список версий")?
        {
            if v["status"] == "installing" {
                v["status"] = json!("error");
                v["interrupted"] = json!(true);
                v["issues"] = json!(["Загрузка прервана. Нажмите «Продолжить»."])
            }
        }
        let http = ureq::Agent::config_builder()
            .tls_config(
                ureq::tls::TlsConfig::builder()
                    .provider(ureq::tls::TlsProvider::NativeTls)
                    .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                    .build(),
            )
            .timeout_connect(Some(Duration::from_secs(8)))
            .timeout_recv_response(Some(Duration::from_secs(15)))
            .timeout_recv_body(Some(Duration::from_secs(30)))
            .user_agent("NexusMC/3.0 (Windows)")
            .build()
            .new_agent();
        let control = crate::downloads::Control::default();
        control.set_limit(s["config"]["download_limit_bps"].as_u64().unwrap_or(0));
        Ok(Arc::new(Self {
            root,
            state: Mutex::new(s),
            control,
            running: Default::default(),
            log: Default::default(),
            proxy,
            http,
            active: Default::default(),
            ely_sessions: Default::default(),
            developer: Default::default(),
            bundle_file: Default::default(),
            catalog: Default::default(),
        }))
    }
    pub fn snapshot(&self) -> V {
        self.state.lock().unwrap().clone()
    }
    pub fn profile(&self, id: &str) -> Result<V> {
        list(&self.snapshot()["versions"])
            .iter()
            .find(|x| x["id"] == id)
            .cloned()
            .context("Версия не найдена")
    }
    pub fn dir(&self, id: &str) -> Result<PathBuf> {
        self.profile(id)?;
        file(
            Path::new(text(&self.snapshot()["config"]["game_dir_root"])),
            id,
        )
    }
    pub fn change(&self, k: &str, f: impl FnOnce(&mut V) -> Result<()>) -> Result<V> {
        let mut s = self.state.lock().unwrap();
        let mut v = s[k].clone();
        f(&mut v)?;
        let data = if k == "versions" {
            json!({"versions":v})
        } else {
            v.clone()
        };
        write(
            &self.root.join(format!("{k}.json")),
            &serde_json::to_vec_pretty(&data)?,
        )?;
        if k == "config" {
            self.control
                .set_limit(v["download_limit_bps"].as_u64().unwrap_or(0));
        }
        s[k] = v.clone();
        Ok(v)
    }
    pub fn edit(&self, id: &str, patch: V) -> Result<V> {
        let mut result = V::Null;
        self.change("versions", |v| {
            let item = v
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|p| p["id"] == id)
                .context("Нет версии")?;
            item.as_object_mut()
                .unwrap()
                .extend(patch.as_object().context("Параметры")?.clone());
            result = item.clone();
            Ok(())
        })?;
        Ok(result)
    }
    pub fn send(&self, msg: V) {
        let _ = self.proxy.send_event(msg);
    }
    pub fn event(&self, name: &str, mut data: V) {
        crate::notifications::notify(self, name, &data);
        data["event"] = json!(name);
        self.send(json!({"event":data}));
    }
    pub fn dispatch(self: &Arc<Self>, req: V) {
        let app = self.clone();
        thread::spawn(move || {
            let id = &req["id"];
            let m = text(&req["method"]);
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                app.handle(m, &req["args"])
            }))
            .unwrap_or_else(|_| Err(anyhow::anyhow!("Сбой операции {m}")));
            if m == "launch_game" && result.is_err() {
                crate::notifications::notify(&app, "launch_failed", &V::Null);
            }
            let value = result.unwrap_or_else(|e| json!({"ok":false,"error":format!("{e:#}")}));
            app.send(json!({"id":id,"value":value}));
        });
    }
    pub fn handle(self: &Arc<Self>, m: &str, a: &V) -> Result<V> {
        let id = text(&a[0]);
        let s = self.snapshot();
        match m {
            "ely_login" => self.ely_login(a),
            "system_memory" => memory(),
            "developer_mode" => {
                let mut dev = self.developer.lock().unwrap();
                match id {
                    "start" if !dev.active() => {
                        dev.until = Some(Instant::now() + Duration::from_secs(1800));
                        dev.imports = false;
                    }
                    "stop" => *dev = DeveloperSession::default(),
                    "imports" => {
                        ensure!(dev.active(), "Режим разработчика выключен");
                        dev.imports = a[1] == true;
                    }
                    _ => (),
                }
                Ok(
                    json!({"ok":true,"remaining":dev.until.map_or(0,|t|t.saturating_duration_since(Instant::now()).as_millis()),"imports":dev.active() && dev.imports}),
                )
            }
            "import_client" => self.import_client(id),
            "bundle_source" | "bundle_export" | "bundle_open" | "bundle_close" | "bundle_add" => {
                self.bundle(m, a)
            }
            "bootstrap" => {
                let pack = crate::bundles::startup().is_some();
                let mut boot = s;
                boot["self_test"] = json!(std::env::args().any(|a| a == "--self-test"));
                boot["memory"] = memory().unwrap_or(V::Null);
                boot["release"] = crate::updates::current();
                boot["app_version"] = json!(env!("CARGO_PKG_VERSION"));
                boot["open_bundle"] = json!(pack);
                boot["preview_tour"] = json!(std::env::args().any(|arg| arg == "--tour"));
                Ok(boot)
            }
            "test_notification" => {
                crate::notifications::show(
                    "Уведомления работают",
                    "NexusMC сообщит о загрузках и ошибках.",
                )?;
                Ok(ok())
            }
            "startup_check" => self.startup_check(id, &s),
            "ui_ready" => {
                if !std::env::args().any(|a| a == "--self-test") {
                    let _ = crate::association::register();
                }
                crate::network::presence(self.clone());
                Ok(ok())
            }
            "ui_failed" => {
                self.send(json!({"fatal":id}));
                Ok(ok())
            }
            "set_config"
            | "save_keybinds"
            | "save_overlay_hotkey"
            | "save_servers"
            | "save_gadgets"
            | "select_version" => {
                if m == "set_config"
                    && let Some(proxy) = a[0].get("game_socks5")
                {
                    ensure!(
                        self.developer.lock().unwrap().active(),
                        "Режим разработчика выключен"
                    );
                    crate::player::game_proxy(proxy.as_str().context("Адрес SOCKS5")?)?;
                }
                if m == "set_config"
                    && let Some(limit) = a[0].get("download_limit_bps")
                {
                    ensure!(
                        limit
                            .as_u64()
                            .is_some_and(|n| n == 0 || (1024..=1073741824).contains(&n)),
                        "Допустимая скорость от 1 КБ/с до 1024 МБ/с"
                    );
                }
                let cfg = self.change("config", |v| {
                    match m {
                        "set_config" => v
                            .as_object_mut()
                            .unwrap()
                            .extend(a[0].as_object().context("Настройки")?.clone()),
                        "select_version" => v["selected_version_id"] = a[0].clone(),
                        _ => v[&m[5..]] = a[0].clone(),
                    };
                    Ok(())
                })?;
                Ok(
                    json!({"ok":true,"config":cfg,"keybinds":cfg["keybinds"],"servers":cfg["servers"],"overlay_hotkey":cfg["overlay_hotkey"],"gadgets":cfg["gadgets"]}),
                )
            }
            "get_version_stats" => crate::files::stats(
                &json!({"versions":s["versions"],"instances":s["config"]["game_dir_root"],"root":self.root}),
            ),
            "backup_worlds" => {
                ensure!(!self.busy(), "Сначала закройте игру");
                let name = regex::Regex::new(r"[^\w.-]")?
                    .replace_all(text(&self.profile(id)?["name"]), "_")
                    .chars()
                    .take(48)
                    .collect::<String>();
                crate::files::backup(
                    &json!({"root":self.root,"instance":self.dir(id)?,"name":format!("Nexus-{name}-{}.zip",chrono::Local::now().format("%Y%m%d-%H%M%S"))}),
                )
            }
            "storage_usage" | "open_storage" => {
                let mut folders = vec![];
                for (key, label) in [
                    ("instances", "Сборки и миры"),
                    ("assets", "Ресурсы Minecraft"),
                    ("versions", "Клиенты игры"),
                    ("libraries", "Библиотеки"),
                    ("runtimes", "Java NexusMC"),
                    ("backups", "Копии миров"),
                    ("logs", "Журналы"),
                    ("cache", "Кэш"),
                    ("temp", "Временные файлы"),
                ] {
                    let path = if key == "instances" {
                        PathBuf::from(text(&s["config"]["game_dir_root"]))
                    } else {
                        self.root.join(key)
                    };
                    if m == "open_storage" {
                        if key == id {
                            ensure!(path.is_dir(), "Папка ещё не создана");
                            return open(path);
                        }
                        continue;
                    }
                    let mut bytes = 0u64;
                    let mut count = 0u64;
                    let exists = path.is_dir();
                    let partial = exists
                        && crate::files::visit(&path, &mut |_, len| {
                            bytes += len;
                            count += 1;
                            Ok(())
                        })
                        .is_err();
                    folders.push(json!({"key":key,"name":label,"bytes":bytes,"count":count,"partial":partial,"exists":exists}));
                }
                ensure!(m == "storage_usage", "Папка не найдена");
                Ok(json!({"ok":true,"folders":folders}))
            }
            "java_advice" => {
                let p = self.profile(id)?;
                let mc = text(&p["mc_version"]);
                let data = read(safe(&self.root, &format!("versions/{mc}/{mc}.json"))?)
                    .context("Для проверки завершите установку Minecraft")?;
                let required = crate::version::java_major(&data);
                let path = text(&p["java_path"]);
                Ok(
                    json!({"ok":true,"required":required,"missing":!path.is_empty()&&!Path::new(path).is_file()}),
                )
            }
            "open_backups" => open(self.root.join("backups")),
            "open_launcher_folder" => open(&self.root),
            "check_launcher" | "update_launcher" => self.launcher_update(m, id),
            "open_url" => link(id),
            "open_optifine_page" => link("https://optifine.net/downloads"),
            "choose_folder" => Ok(match rfd::FileDialog::new().pick_folder() {
                Some(p) => json!({"ok":true,"path":p}),
                None => json!({"ok":false,"cancelled":true}),
            }),
            "clear_launcher_cache" => {
                ensure!(!self.busy(), "Сначала закройте игру");
                ensure!(self.active.lock().unwrap().is_empty(), "Дождитесь загрузки");
                for d in ["temp", "cache"] {
                    let path = self.root.join(d);
                    remove(&path)?;
                    fs::create_dir_all(path)?
                }
                self.catalog.lock().unwrap().clear();
                Ok(ok())
            }
            "wipe_all_data" => {
                ensure!(
                    !self.busy() && self.active.lock().unwrap().is_empty(),
                    "Сначала завершите игру и загрузки"
                );
                if rfd::MessageDialog::new()
                    .set_title("NexusMC")
                    .set_description("Удалить все данные лаунчера и миры? Архивы останутся.")
                    .set_buttons(rfd::MessageButtons::YesNo)
                    .show()
                    != rfd::MessageDialogResult::Yes
                {
                    bail!("Отменено")
                }
                for k in [
                    "versions",
                    "libraries",
                    "assets",
                    "runtimes",
                    "temp",
                    "logs",
                    "wallpapers",
                    "skins",
                    "instances",
                    "cache",
                    "config.json",
                    "versions.json",
                    "accounts.json",
                    "launcher_profiles.json",
                    "launcher_profiles_microsoft_store.json",
                ] {
                    remove(&self.root.join(k))?
                }
                let fresh = Self::new(self.proxy.clone())?;
                *self.state.lock().unwrap() = fresh.snapshot();
                Ok(ok())
            }
            "create_account" | "update_account" | "select_account" | "delete_account" => {
                let mut result = V::Null;
                self.change("accounts", |acc| {
                    let name = if m == "create_account" {
                        id
                    } else {
                        text(&a[1])
                    };
                    let key = if m == "create_account" {
                        uid()
                    } else {
                        id.to_string()
                    };
                    let rows = acc["accounts"].as_array_mut().context("Аккаунты")?;
                    if m != "create_account" {
                        ensure!(rows.iter().any(|r| r["id"] == key), "Аккаунт не найден")
                    }
                    match m {
                        "select_account" => acc["selected"] = json!(key),
                        "delete_account" => {
                            rows.retain(|v| v["id"] != id);
                            let next = rows.first().map(|v| v["id"].clone()).unwrap_or_default();
                            if acc["selected"] == id {
                                acc["selected"] = next
                            }
                        }
                        _ => {
                            ensure!(
                                regex::Regex::new("^[a-zA-Z0-9_]{3,16}$")?.is_match(name),
                                "Ник должен содержать 3–16 латинских букв, цифр или _"
                            );
                            ensure!(
                                !rows.iter().any(|x| x["id"] != key
                                    && text(&x["username"]).eq_ignore_ascii_case(name)),
                                "Ник уже существует"
                            );
                            if m == "create_account" {
                                rows.push(json!({"id":key,"type":"offline"}))
                            }
                            let x = rows.iter_mut().find(|r| r["id"] == key).unwrap();
                            ensure!(x["type"] != "ely", "Ник Ely.by меняется на сайте");
                            x["username"] = json!(name);
                            x["uuid"] = json!(
                                Uuid::new_v3(
                                    &Uuid::NAMESPACE_DNS,
                                    format!("OfflinePlayer:{name}").as_bytes()
                                )
                                .to_string()
                            );
                            result = x.clone();
                            if acc["selected"].is_null() {
                                acc["selected"] = json!(key)
                            }
                        }
                    }
                    Ok(())
                })?;
                if m == "delete_account" {
                    self.ely_sessions.lock().unwrap().remove(id);
                    remove(&file(&self.root.join("skins"), &format!("{id}.png"))?)?
                }
                Ok(json!({"ok":true,"account":result}))
            }
            "launch_game" | "stop_game" | "save_logs_as" | "open_log_console"
            | "open_report_file" => self.player(m, a),
            "get_mojang_versions"
            | "get_latest_version_id"
            | "get_new_versions_since_last_visit"
            | "get_version_banner"
            | "get_available_loaders"
            | "get_loader_versions_for_mc"
            | "create_version_profile"
            | "update_version_profile"
            | "repair_version"
            | "delete_version_profile"
            | "cancel_install"
            | "pause_install"
            | "list_installed_java"
            | "delete_installed_java"
            | "download_java_version" => self.version(m, a),
            "export_skin"
            | "get_account_skin"
            | "set_account_skin_file"
            | "skin_apply_online"
            | "skin_download_online"
            | "skin_gallery"
            | "skin_search"
            | "reset_account_skin"
            | "choose_wallpaper"
            | "get_wallpaper_image"
            | "reset_wallpaper" => self.skins(m, a),
            "browse_content"
            | "get_browse_versions"
            | "get_browse_project"
            | "content_scan"
            | "content_update"
            | "check_dependencies"
            | "check_installed_dependencies"
            | "install_dependency"
            | "store_install"
            | "install_browsed_item" => self.market(m, a),
            "version_servers" => crate::network::saved_servers(&self.dir(id)?),
            "ping_server" | "local_play_info" => self.network(m, a),
            _ => self.library(m, a),
        }
    }
    pub fn busy(&self) -> bool {
        !self.running.lock().unwrap().is_empty()
    }
}

impl App {
    fn startup_check(&self, stage: &str, s: &V) -> Result<V> {
        let profiles = list(&s["versions"]);
        let instances = Path::new(text(&s["config"]["game_dir_root"]));
        let mut warnings = Vec::<String>::new();
        let summary = match stage {
            "storage" => {
                for folder in [self.root.join("cache"), instances.to_owned()] {
                    ensure!(folder.is_absolute(), "Проверьте путь папки версий");
                    fs::create_dir_all(&folder)?;
                    let probe = folder.join(format!(".nexus-test-{}", uid()));
                    drop(fs::File::create_new(&probe)?);
                    fs::remove_file(probe)?;
                }
                "Папки доступны для записи".to_string()
            }
            "profiles" => {
                let accounts = s["accounts"]["accounts"]
                    .as_array()
                    .context("Не удалось прочитать аккаунты")?;
                if let Some(selected) = s["accounts"]["selected"].as_str()
                    && !accounts.iter().any(|a| a["id"] == selected)
                {
                    warnings.push("Выберите аккаунт заново".into());
                }
                for v in profiles {
                    let name = text(&v["name"]);
                    if v["status"] != "ready" {
                        warnings.push(format!("{name} — установка не завершена"));
                        continue;
                    }
                    let mc = text(&v["mc_version"]);
                    let resolved = v["resolved_version_id"]
                        .as_str()
                        .filter(|x| !x.is_empty())
                        .unwrap_or(mc);
                    let manifest =
                        safe(&self.root, &format!("versions/{resolved}/{resolved}.json"))?;
                    if !file(instances, text(&v["id"]))?.is_dir()
                        || !safe(&self.root, &format!("versions/{mc}/{mc}.jar"))?.is_file()
                        || !manifest.is_file()
                        || (v["id"] == s["config"]["selected_version_id"]
                            && read(&manifest).is_err())
                    {
                        warnings.push(format!("{name} — проверьте файлы в разделе «Версии»"));
                    }
                }
                format!(
                    "Сборки · {}   Аккаунты · {}",
                    profiles.len(),
                    accounts.len()
                )
            }
            "java" => {
                let mut summary = "Java будет подобрана при выборе сборки".to_string();
                if let Some(v) = profiles.iter().find(|p| {
                    p["id"] == s["config"]["selected_version_id"] && p["status"] == "ready"
                }) {
                    let mc = text(&v["mc_version"]);
                    let metadata = read(safe(&self.root, &format!("versions/{mc}/{mc}.json"))?)
                        .context("Не найдено описание Minecraft")?;
                    let major = crate::version::java_major(&metadata);
                    let manual = text(&v["java_path"]);
                    let managed =
                        crate::version::jre(&self.root.join(format!("runtimes/java{major}")));
                    if !manual.is_empty() && !Path::new(manual).is_file() {
                        warnings.push(
                            "Указанный файл Java не найден. Включён автоматический подбор.".into(),
                        )
                    }
                    summary = if Path::new(manual).is_file() {
                        "Найдена выбранная Java".into()
                    } else if managed.is_some() {
                        format!("Java {major} найдена")
                    } else {
                        format!("Java {major} · автоподбор при запуске")
                    };
                }
                summary
            }
            _ => bail!("Неизвестный этап проверки"),
        };
        Ok(json!({"ok":true,"summary":summary,"warnings":warnings}))
    }
}
