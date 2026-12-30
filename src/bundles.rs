use crate::api::*;
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::{Seek, SeekFrom},
    os::windows::fs::OpenOptionsExt,
};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

const GROUPS: [&str; 4] = ["mods", "resourcepacks", "shaderpacks", "saves"];
const MAX: u64 = 16 * 1024 * 1024 * 1024;
const COUNT: usize = 100000;
const META: &str = "nexus.json";

fn pack_servers(m: &V) -> Result<Vec<V>> {
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    if let Some(value) = m.get("servers") {
        let servers = value.as_array().context("Неверный список серверов")?;
        ensure!(servers.len() <= 256, "В сборке может быть до 256 серверов");
        for server in servers {
            let name = text(&server["name"]).trim();
            let addr = text(&server["address"]).trim();
            let (host, port) = addr.split_once(':').unwrap_or((addr, "25565"));
            ensure!(
                !name.is_empty()
                    && name.chars().count() <= 128
                    && !name.chars().any(char::is_control),
                "Некорректное название сервера"
            );
            ensure!(
                addr.len() <= 255
                    && host.split('.').all(|part| !part.is_empty()
                        && part.len() <= 63
                        && !part.starts_with('-')
                        && !part.ends_with('-')
                        && part
                            .chars()
                            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_')))
                    && port.bytes().all(|b| b.is_ascii_digit())
                    && port.parse::<u16>().is_ok_and(|p| p != 0),
                "Некорректный адрес сервера"
            );
            if seen.insert(addr.to_lowercase().trim_end_matches(":25565").to_owned()) {
                rows.push(json!({"name":name,"ip":addr}));
            }
        }
    }
    Ok(rows)
}
pub(crate) fn install_pack_servers(dir: &Path, m: &V) -> Result<()> {
    let servers = pack_servers(m)?;
    if !servers.is_empty() {
        let data = fastnbt::to_bytes(&json!({"servers":servers}))?;
        File::create_new(dir.join("servers.dat"))?.write_all(&data)?;
    }
    Ok(())
}

fn validate(m: &V) -> Result<()> {
    pack_servers(m)?;
    ensure!(
        serde_json::to_vec(m)?.len() <= 262144,
        "Слишком большое описание сборки"
    );
    ensure!(m["format"] == 1, "Неподдерживаемый формат NexusPack");
    ensure!(
        matches!(
            text(&m["loader"]),
            "vanilla" | "fabric" | "forge" | "neoforge" | "optifine"
        ),
        "Неизвестный загрузчик"
    );
    for k in ["mc_version", "loader_version"] {
        let s = m[k].as_str().context("Нет версии")?;
        ensure!(
            s.len() <= 100
                && !s.contains("..")
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-+ ".contains(&c)),
            "Некорректная версия"
        );
        if k == "mc_version" {
            file(Path::new("."), s)?;
        }
    }
    for (k, max) in [("name", 64), ("author", 64), ("description", 800)] {
        let s = m[k].as_str().context("Нет описания сборки")?;
        ensure!(
            s.chars().count() <= max && (k != "name" || !s.trim().is_empty()),
            "Проверьте название и описание"
        );
    }
    Ok(())
}

#[derive(Default)]
struct Index {
    items: BTreeMap<String, u64>,
    icons: BTreeMap<String, String>,
    icon_bytes: usize,
    names: HashSet<String>,
    size: u64,
}
impl Index {
    fn add(&mut self, path: &str, len: u64) -> Result<()> {
        safe(Path::new("."), path)?;
        ensure!(
            path.len() <= 1024
                && !path.contains(['\\', '*', '?', '<', '>', '"', '|'])
                && !path.chars().any(char::is_control),
            "Недопустимый путь"
        );
        let mut parts = path.split('/');
        let group = parts.next().unwrap();
        let item = parts.next().context("Не указано имя файла")?;
        ensure!(GROUPS.contains(&group), "Неизвестная папка");
        let lower = path.to_lowercase();
        ensure!(
            ![
                ".exe", ".bat", ".cmd", ".lnk", ".ps1", ".vbs", ".scr", ".com", ".dll", ".url"
            ]
            .iter()
            .any(|e| lower.ends_with(e)),
            "Недопустимый файл в сборке"
        );
        if group == "mods" {
            ensure!(
                parts.next().is_none()
                    && (lower.ends_with(".jar") || lower.ends_with(".jar.disabled")),
                "Ожидался мод .jar"
            );
        }
        if group == "saves" {
            ensure!(parts.next().is_some(), "Ожидалась папка мира");
        }
        ensure!(
            self.names.len() < COUNT && self.names.insert(lower),
            "Слишком много файлов или повтор пути"
        );
        ensure!(len <= MAX - self.size, "Размер сборки превышает 16 ГБ");
        self.size += len;
        *self.items.entry(format!("{group}/{item}")).or_default() += len;
        if let Some(key) = datapack(path) {
            *self.items.entry(key).or_default() += len;
        }
        Ok(())
    }
    fn read_icon(&mut self, key: String, raw: bool, mut reader: impl Read + Seek) {
        if self.icon_bytes >= 8 << 20 || self.icons.contains_key(&key) {
            return;
        }
        let icon = if raw {
            let mut bytes = Vec::new();
            if reader
                .by_ref()
                .take((4 << 20) + 1)
                .read_to_end(&mut bytes)
                .is_err()
            {
                return;
            }
            crate::library::icon(&bytes)
        } else {
            let mut metadata = json!({});
            let _ = crate::library::archive_metadata(reader, &mut metadata);
            metadata["icon_data_url"].as_str().map(String::from)
        };
        if let Some(url) = icon {
            self.icon_bytes += url.len();
            self.icons.insert(key, url);
        }
    }
    fn preview(self, m: V) -> V {
        json!({"ok":true,"meta":m,"items":self.items,"icons":self.icons,"size":self.size,"count":self.names.len()})
    }
}

fn datapack(path: &str) -> Option<String> {
    let mut parts = path.split('/');
    if parts.next()? != "saves" {
        return None;
    }
    let world = parts.next()?;
    if parts.next()? != "datapacks" {
        return None;
    }
    let pack = parts.next()?;
    if parts.next().is_none()
        && !pack
            .to_lowercase()
            .trim_end_matches(".disabled")
            .ends_with(".zip")
    {
        return None;
    }
    Some(format!("datapacks/{world}/{pack}"))
}

fn icon_target(path: &str) -> Option<(String, bool)> {
    let p: Vec<_> = path.split('/').collect();
    let (key, tail) = if let Some(key) = datapack(path) {
        (key, &p[4..])
    } else {
        (format!("{}/{}", p[0], p[1]), &p[2..])
    };
    match tail {
        [] => Some((key, false)),
        ["icon.png"] | ["pack.png"] => Some((key, true)),
        _ => None,
    }
}

fn collect(
    root: &Path,
    groups: &V,
    mut callback: impl FnMut(&Path, &str, u64) -> Result<()>,
) -> Result<Index> {
    let mut idx = Index::default();
    for group in GROUPS {
        let dir = root.join(group);
        if !groups[group].as_bool().unwrap_or(false) || !dir.is_dir() {
            continue;
        }
        crate::files::visit(&dir, &mut |path, len| {
            let name = path
                .strip_prefix(root)?
                .to_str()
                .context("Неверное имя")?
                .replace('\\', "/");
            let low = name.to_lowercase();
            if group == "mods" && !low.ends_with(".jar") && !low.ends_with(".jar.disabled") {
                return Ok(());
            }
            if group == "saves" && (name.split('/').count() < 3 || low.ends_with("/session.lock")) {
                return Ok(());
            }
            if group != "mods"
                && group != "saves"
                && name.split('/').count() == 2
                && !low.ends_with(".zip")
                && !low.ends_with(".zip.disabled")
            {
                return Ok(());
            }
            idx.add(&name, len)?;
            if let Some((key, raw)) = icon_target(&name)
                && let Ok(reader) = File::open(path)
            {
                idx.read_icon(key, raw, reader)
            }
            callback(path, &name, len)
        })?;
    }
    Ok(idx)
}

fn export(root: &Path, groups: &V, m: &V, out: File) -> Result<Index> {
    validate(m)?;
    let mut z = ZipWriter::new(out);
    let options = SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored)
        .large_file(true);
    z.start_file(META, options)?;
    z.write_all(&serde_json::to_vec_pretty(m)?)?;
    let idx = collect(root, groups, |path, name, len| {
        z.start_file(name, options)?;
        ensure!(
            std::io::copy(&mut File::open(path)?.take(len + 1), &mut z)? == len,
            "Файл изменился во время упаковки"
        );
        Ok(())
    })?;
    z.finish()?.sync_all()?;
    Ok(idx)
}

fn inspect(f: &mut File, dest: Option<&Path>) -> Result<V> {
    f.seek(SeekFrom::Start(0))?;
    let mut z = ZipArchive::new(f)?;
    ensure!(z.len() <= COUNT + 1, "Слишком много файлов");
    let mut idx = Index::default();
    let mut meta = None;
    for i in 0..z.len() {
        let mut entry = z.by_index(i)?;
        ensure!(
            entry.is_file() && !entry.is_symlink(),
            "Недопустимый элемент архива"
        );
        let name = entry.name().to_owned();
        if name == META {
            ensure!(
                meta.is_none() && entry.size() <= 262144,
                "Повтор или слишком большой манифест"
            );
            let mut raw = Vec::new();
            entry.take(262145).read_to_end(&mut raw)?;
            let m: V = serde_json::from_slice(&raw)?;
            validate(&m)?;
            meta = Some(m);
            continue;
        }
        let len = entry.size();
        idx.add(&name, len)?;
        if dest.is_none()
            && let Some((key, raw)) = icon_target(&name)
        {
            if entry.compression() == zip::CompressionMethod::Stored {
                drop(entry);
                if let Ok(reader) = z.by_index_seek(i) {
                    idx.read_icon(key, raw, reader)
                }
            } else if len <= 16 << 20 {
                let mut bytes = Vec::new();
                if entry.take(len + 1).read_to_end(&mut bytes).is_ok() {
                    idx.read_icon(key, raw, std::io::Cursor::new(bytes))
                }
            }
            continue;
        }
        if let Some(root) = dest {
            let p = safe(root, &name)?;
            fs::create_dir_all(p.parent().context("Нет папки")?)?;
            let mut out = File::create_new(p)?;
            ensure!(
                std::io::copy(&mut entry.by_ref().take(len + 1), &mut out)? == len,
                "Повреждённый файл"
            );
        }
    }
    Ok(idx.preview(meta.context("В архиве отсутствует nexus.json")?))
}

pub fn startup() -> Option<PathBuf> {
    std::env::args_os().skip(1).map(PathBuf::from).find(|p| {
        p.extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("nexuspack"))
            && p.is_file()
    })
}

impl App {
    pub fn bundle(self: &Arc<Self>, method: &str, a: &V) -> Result<V> {
        let cancel = json!({"ok":false,"cancelled":true});
        match method {
            "bundle_source" | "bundle_export" => {
                let id = text(&a[0]);
                let profile = self.profile(id)?;
                let root = self.dir(id)?;
                let groups = &a[1];
                let m = json!({"servers":list(&a[2]["servers"]),"format":1,"name":a[2]["name"],"description":a[2]["description"],"author":a[2]["author"],"mc_version":profile["mc_version"],"loader":profile["loader"].as_str().unwrap_or("vanilla"),"loader_version":text(&profile["loader_version"])});
                if method == "bundle_source" {
                    return Ok(collect(&root, groups, |_, _, _| Ok(()))?.preview(m));
                }
                validate(&m)?;
                ensure!(!self.busy(), "Перед экспортом закройте Minecraft");
                let Some(mut path) = rfd::FileDialog::new()
                    .add_filter("NexusPack", &["nexuspack"])
                    .set_file_name("MyPack.nexuspack")
                    .save_file()
                else {
                    return Ok(cancel);
                };
                path.set_extension("nexuspack");
                let out = File::create_new(&path).context("Выберите новое имя файла")?;
                let result = export(&root, groups, &m, out);
                if result.is_err() {
                    let _ = fs::remove_file(&path);
                }
                let mut preview = result?.preview(m);
                preview["path"] = json!(path);
                Ok(preview)
            }
            "bundle_open" => {
                let path = if a[0] == true {
                    startup()
                } else {
                    rfd::FileDialog::new()
                        .add_filter("NexusPack", &["nexuspack"])
                        .pick_file()
                };
                let Some(path) = path else { return Ok(cancel) };
                ensure!(
                    path.extension()
                        .is_some_and(|e| e.eq_ignore_ascii_case("nexuspack")),
                    "Выберите .nexuspack"
                );
                let mut f = File::options().read(true).share_mode(1).open(path)?;
                let mut view = inspect(&mut f, None)?;
                let token = uid();
                view["token"] = json!(token);
                *self.bundle_file.lock().unwrap() = Some((token, f));
                Ok(view)
            }
            "bundle_close" | "bundle_add" => {
                let mut slot = self.bundle_file.lock().unwrap();
                ensure!(
                    slot.as_ref().is_some_and(|(t, _)| t == text(&a[0])),
                    "Откройте сборку повторно"
                );
                let (_, mut f) = slot.take().unwrap();
                drop(slot);
                if method == "bundle_close" {
                    return Ok(ok());
                }
                let config = self.snapshot()["config"].clone();
                let id = uid();
                let root = Path::new(text(&config["game_dir_root"]));
                fs::create_dir_all(root)?;
                let dir = file(root, &id)?;
                fs::create_dir(&dir)?;
                let result = (|| -> Result<()> {
                    let view = inspect(&mut f, Some(&dir))?;
                    let m = &view["meta"];
                    if a[1] == true {
                        install_pack_servers(&dir, m)?;
                    }
                    let mut p = json!({"id":id,"created":now(),"status":"error","interrupted":true,"issues":[],"ram_mb":config["max_ram_default"].as_u64().unwrap_or(4096),"bundle_author":m["author"],"bundle_description":m["description"]});
                    for k in ["name", "mc_version", "loader", "loader_version"] {
                        p[k] = m[k].clone()
                    }
                    self.change("versions", |rows| {
                        rows.as_array_mut().context("Нет списка версий")?.push(p);
                        Ok(())
                    })?;
                    Ok(())
                })();
                if let Err(e) = result {
                    let _ = fs::remove_dir_all(&dir);
                    return Err(e);
                }
                self.version("repair_version", &json!([id]))
            }
            _ => bail!("Неизвестное действие"),
        }
    }
}

#[test]
fn bundle_round_trip() -> Result<()> {
    let root = std::env::temp_dir().join(uid());
    fs::create_dir(&root)?;
    let result = (|| -> Result<()> {
        let source = root.join("source");
        let dest = root.join("import");
        let paths = [
            "mods/test.jar",
            "mods/off.jar.disabled",
            "resourcepacks/a.zip",
            "shaderpacks/shader.zip",
            "saves/Мир/level.dat",
            "saves/Мир/region/r.0.0.mca",
        ];
        for name in
            paths
                .into_iter()
                .chain(["saves/Мир/session.lock", "logs/latest.log", "accounts.json"])
        {
            let p = source.join(name);
            fs::create_dir_all(p.parent().unwrap())?;
            fs::write(p, name)?;
        }
        let groups = json!({"mods":true,"resourcepacks":true,"shaderpacks":true,"saves":true});
        let meta = json!({"format":1,"name":"Тест","author":"A","description":"Example","loader":"forge","mc_version":"1.20.1","loader_version":"47.4.28","servers":[{"name":"Тест","address":"play.example.org"}]});
        let path = root.join("test.nexuspack");
        export(&source, &groups, &meta, File::create_new(&path)?)?;
        let mut f = File::open(path)?;
        let view = inspect(&mut f, None)?;
        assert_eq!(view["meta"]["servers"], meta["servers"]);
        assert_eq!(view["count"], 6);
        assert_eq!(view["items"].as_object().unwrap().len(), 5);
        assert!(!dest.exists());
        assert_eq!(inspect(&mut f, Some(&dest))?["items"], view["items"]);
        for name in paths {
            assert_eq!(fs::read_to_string(dest.join(name))?, name);
        }
        assert!(!dest.join("accounts.json").exists());
        Ok(())
    })();
    let _ = fs::remove_dir_all(root);
    result
}
#[test]
fn bundle_rejects_bad_entries() {
    let mut idx = Index::default();
    for p in [
        "mods/../test.jar",
        "mods/x.exe",
        "saves/w/../../x",
        "config/args.txt",
        "saves/w/x:ads",
        "mods/test.jar/child.jar",
    ] {
        assert!(idx.add(p, 1).is_err())
    }
    assert!(idx.add("mods/x.jar", 1).is_ok());
    assert!(idx.add("mods/X.jar", 1).is_err());
    assert!(idx.add("mods/y.jar", MAX).is_err());
}

#[test]
fn bundle_icons_and_datapacks() -> Result<()> {
    let path = std::env::temp_dir().join(uid());
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(16, 16).write_to(&mut png, image::ImageFormat::Png)?;
    let opt = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let mut inner = ZipWriter::new(std::io::Cursor::new(Vec::new()));
    inner.start_file("pack.png", opt)?;
    inner.write_all(png.get_ref())?;
    inner.start_file("fabric.mod.json", opt)?;
    inner.write_all(br#"{"icon":"pack.png"}"#)?;
    let jar = inner.finish()?.into_inner();
    let mut z = ZipWriter::new(File::create_new(&path)?);
    z.start_file(META, opt)?;
    z.write_all(br#"{"format":1,"name":"pack","loader":"fabric","mc_version":"1.21","loader_version":"","author":"","description":""}"#)?;
    for name in [
        "mods/test.jar",
        "resourcepacks/a.zip",
        "saves/world/datapacks/data.zip",
    ] {
        z.start_file(name, opt)?;
        z.write_all(&jar)?;
    }
    for name in [
        "saves/world/icon.png",
        "saves/world/datapacks/folder/pack.png",
    ] {
        z.start_file(name, opt)?;
        z.write_all(png.get_ref())?;
    }
    drop(z.finish()?);
    let r = inspect(&mut File::open(&path)?, None);
    fs::remove_file(path)?;
    let view = r?;
    for key in [
        "mods/test.jar",
        "resourcepacks/a.zip",
        "saves/world",
        "datapacks/world/data.zip",
        "datapacks/world/folder",
    ] {
        assert!(
            text(&view["icons"][key]).starts_with("data:image/png;base64,"),
            "{key}"
        );
    }
    Ok(())
}
