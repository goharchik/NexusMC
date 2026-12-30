use crate::{api::*, skins::data};
pub fn options(path: &Path) -> V {
    let mut v = json!({});
    for line in fs::read_to_string(path).unwrap_or_default().lines() {
        if let Some((k, x)) = line.split_once(':') {
            v[k] = json!(x)
        }
    }
    v
}
pub fn patch_options(path: &Path, patch: &V) -> Result<()> {
    let mut edits = patch.as_object().context("Нет параметров")?.clone();
    let mut out = String::new();
    if path.exists() {
        for line in fs::read_to_string(path)?.lines() {
            if !line
                .split_once(':')
                .is_some_and(|(k, _)| edits.contains_key(k))
            {
                out.push_str(line);
                out.push('\n')
            }
        }
    }
    for (k, v) in edits.iter_mut() {
        let raw = v
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| v.to_string());
        ensure!(
            !k.contains([':', '\n', '\r']) && !raw.contains(['\n', '\r']),
            "Неверное значение"
        );
        out.push_str(&format!("{k}:{raw}\n"))
    }
    write(path, out.as_bytes())
}
pub fn zip_item<R: Read + std::io::Seek>(
    z: &mut zip::ZipArchive<R>,
    name: &str,
) -> Option<Vec<u8>> {
    let file = z.by_name(name).ok()?;
    if file.size() > 4 << 20 {
        return None;
    }
    let mut b = vec![];
    file.take(4 << 20).read_to_end(&mut b).ok()?;
    Some(b)
}
pub(crate) fn icon(b: &[u8]) -> Option<String> {
    if b.len() > 4 << 20 {
        return None;
    }
    let (w, h) = image::ImageReader::new(std::io::Cursor::new(b))
        .with_guessed_format()
        .ok()?
        .into_dimensions()
        .ok()?;
    if u64::from(w) * u64::from(h) > 4096 * 4096 {
        return None;
    }
    Some(data(&crate::skins::thumbnail(b, 64).ok()?, "png"))
}
fn metadata(path: &Path, item: &mut V) -> Result<()> {
    if path.is_dir() {
        for name in ["icon.png", "pack.png"] {
            if let Ok(bytes) = fs::read(path.join(name)) {
                item["icon_data_url"] = json!(icon(&bytes));
                break;
            }
        }
        return Ok(());
    }
    archive_metadata(fs::File::open(path)?, item)
}
pub(crate) fn archive_metadata(reader: impl Read + std::io::Seek, item: &mut V) -> Result<()> {
    let mut zip = zip::ZipArchive::new(reader)?;
    let mut img = "pack.png".to_string();
    if let Some(b) = zip_item(&mut zip, "fabric.mod.json") {
        let f: V = serde_json::from_slice(&b)?;
        item["mod_loader"] = json!("fabric");
        item["mod_id"] = f["id"].clone();
        item["modmenu"] =
            json!(f["entrypoints"]["modmenu"].is_array() || f["custom"]["modmenu"].is_object());
        item["configurable"] = item["modmenu"].clone();
        for k in ["name", "version", "description"] {
            if f[k].is_string() {
                item[k] = f[k].clone()
            }
        }
        item["author"] = json!(
            list(&f["authors"])
                .iter()
                .filter_map(|x| x.as_str().or(x["name"].as_str()))
                .collect::<Vec<_>>()
                .join(", ")
        );
        item["mc_version_range"] = f["depends"]["minecraft"].clone();
        if let Some(i) = f["icon"]
            .as_str()
            .or_else(|| f["icon"].as_object()?.values().next()?.as_str())
        {
            img = i.to_owned()
        }
    } else if ![
        "META-INF/mods.toml",
        "META-INF/neoforge.mods.toml",
        "mcmod.info",
    ]
    .iter()
    .any(|name| zip.index_for_name(name).is_some())
        && let Some(b) = zip_item(&mut zip, "pack.mcmeta")
    {
        let p: V = serde_json::from_slice(&b)?;
        item["description"] = p["pack"]["description"].clone();
        item["pack_format"] = p["pack"]["pack_format"].clone()
    } else if let Some(b) = zip_item(&mut zip, "mcmod.info") {
        let v: V = serde_json::from_slice(&b)?;
        let v = v.get(0).or_else(|| v["modList"].get(0)).unwrap_or(&v);
        if let Some(path) = v["logoFile"].as_str() {
            img = path.into()
        }
        item["name"] = v["name"].clone();
        item["mod_id"] = v["modid"].clone();
        item["version"] = v["version"].clone();
        item["description"] = v["description"].clone();
        item["mod_loader"] = json!("forge");
        item["configurable"] = json!(true);
    } else {
        for kind in ["neoforge", "forge"] {
            let name = if kind == "neoforge" {
                "META-INF/neoforge.mods.toml"
            } else {
                "META-INF/mods.toml"
            };
            if let Some(b) = zip_item(&mut zip, name) {
                let src = String::from_utf8_lossy(&b);
                item["mod_loader"] = json!(kind);
                item["configurable"] = json!(true);
                for (field, key) in [
                    ("modId", "mod_id"),
                    ("displayName", "name"),
                    ("version", "version"),
                    ("authors", "author"),
                    ("description", "description"),
                    ("logoFile", "img"),
                ] {
                    if let Some(c) =
                        regex::Regex::new(&format!(r#"(?m)^\s*{field}\s*=\s*['"]+([^'"\n]+)"#))?
                            .captures(&src)
                    {
                        if key == "img" {
                            img = c[1].into()
                        } else {
                            item[key] = json!(&c[1])
                        }
                    }
                }
                break;
            }
        }
    }
    if let Some(b) = zip_item(&mut zip, img.trim_start_matches('/'))
        .or_else(|| zip_item(&mut zip, "icon.png"))
        .or_else(|| zip_item(&mut zip, "logo.png"))
        .or_else(|| zip_item(&mut zip, "pack.png"))
    {
        item["icon_data_url"] = json!(icon(&b))
    }
    Ok(())
}
fn config(path: &Path, updates: &V) -> Result<(Vec<V>, usize)> {
    let src = fs::read_to_string(path)?;
    ensure!(src.len() < 2 << 20, "Слишком большой файл настроек");
    let mut fields = vec![];
    let mut count = 0;
    let mut apply = |section: &str, key: &str, v: &mut V| -> Result<()> {
        let kind = if v.is_boolean() {
            "bool"
        } else if v.is_i64() {
            "int"
        } else if v.is_number() {
            "float"
        } else if v.is_string() {
            "str"
        } else {
            return Ok(());
        };
        fields.push(json!({"section":section,"key":key,"value":v,"kind":kind}));
        if let Some(u) = list(updates)
            .iter()
            .find(|r| r["section"] == section && r["key"] == key)
        {
            let new = if kind == "str" {
                u["value"].clone()
            } else if let Some(raw) = u["value"].as_str() {
                serde_json::from_str(raw)?
            } else {
                u["value"].clone()
            };
            ensure!(
                (new.is_number() && v.is_number())
                    || (new.is_boolean() && v.is_boolean())
                    || (new.is_string() && v.is_string()),
                "Недопустимый тип"
            );
            if new != *v {
                *v = new;
                count += 1
            }
        }
        Ok(())
    };
    let out = if path.extension().is_some_and(|s| s == "json") {
        let mut doc: V = serde_json::from_str(&src)?;
        for (k, v) in doc.as_object_mut().context("Настройки JSON")? {
            if let Some(obj) = v.as_object_mut() {
                for (sub, x) in obj {
                    apply(k, sub, x)?
                }
            } else {
                apply("", k, v)?
            }
        }
        serde_json::to_string_pretty(&doc)?
    } else {
        let mut section = "";
        let mut out = String::new();
        for line in src.lines() {
            let t = line.trim();
            let mut result = line.to_owned();
            if t.starts_with('[') {
                section = t.trim_matches(['[', ']'])
            } else if !t.starts_with(['#', ';'])
                && let Some((k, raw)) = line.split_once('=')
            {
                let val = raw.split(" #").next().unwrap().trim();
                if let Ok(mut v) = serde_json::from_str::<V>(val) {
                    let prev = v.clone();
                    apply(section, k.trim(), &mut v)?;
                    if prev != v {
                        result = format!("{k}={}", raw.replacen(val, &v.to_string(), 1))
                    }
                }
            }
            out.push_str(&result);
            out.push('\n')
        }
        out
    };
    if count > 0 {
        write(path, out.as_bytes())?
    }
    Ok((fields, count))
}
impl App {
    pub fn folder(&self, id: &str, kind: &str) -> Result<PathBuf> {
        let root = self.dir(id)?;
        let dir = if let Some(world) = kind.strip_prefix("datapacks:") {
            file(&root.join("saves"), world)?.join("datapacks")
        } else {
            ensure!(
                matches!(
                    kind,
                    "mods" | "shaderpacks" | "resourcepacks" | "saves" | "screenshots"
                ),
                "Раздел не найден"
            );
            root.join(kind)
        };
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }
    pub fn library(&self, m: &str, a: &V) -> Result<V> {
        let id = text(&a[0]);
        let dir = self.dir(id)?;
        let name = text(&a[1]);
        let options_file = dir.join("options.txt");
        match m {
            "open_version_folder" => {
                fs::create_dir_all(&dir)?;
                return open(dir);
            }
            "get_game_options" => {
                let v = self.profile(id)?;
                return Ok(
                    json!({"ok":true,"options":options(&options_file),"exists":options_file.is_file(),"status":v["status"],"loader":v["loader"],"mc_version":v["mc_version"]}),
                );
            }
            "set_game_options" => {
                patch_options(&options_file, &a[1])?;
                return Ok(json!({"ok":true,"saved":a[1].as_object().unwrap().len()}));
            }
            "open_game_options_file" => return open(options_file),
            "open_screenshots_folder" => return open(self.folder(id, "screenshots")?),
            "delete_screenshot" | "get_screenshot_data" | "save_screenshot_as" => {
                let src = file(&self.folder(id, "screenshots")?, name)?;
                ensure!(src.is_file(), "Снимок не найден");
                if m == "delete_screenshot" {
                    fs::remove_file(src)?;
                    return Ok(ok());
                }
                if m == "save_screenshot_as" {
                    if let Some(dest) = rfd::FileDialog::new().set_file_name(name).save_file() {
                        fs::copy(src, dest)?;
                        return Ok(ok());
                    }
                    return Ok(json!({"cancelled":true}));
                }
                let b = fs::read(src)?;
                let img = if a[2] == true {
                    crate::skins::thumbnail(&b, 420)?
                } else {
                    b
                };
                return Ok(json!({"ok":true,"data_url":data(&img,"png")}));
            }
            "get_mod_config" | "save_mod_config" => {
                let mut item = json!({});
                metadata(&file(&dir.join("mods"), name)?, &mut item)?;
                let mid = text(&item["mod_id"]);
                ensure!(!mid.is_empty(), "Не найден ID мода");
                let cfg = dir.join("config");
                let mut files = vec![];
                for d in [cfg.clone(), file(&cfg, mid)?] {
                    for f in fs::read_dir(&d).into_iter().flatten().flatten() {
                        let path = f.path();
                        let rel = path
                            .strip_prefix(&cfg)?
                            .to_string_lossy()
                            .replace('\\', "/");
                        if !rel.to_lowercase().contains(&mid.to_lowercase())
                            || !matches!(
                                path.extension().and_then(|v| v.to_str()),
                                Some("toml" | "cfg" | "json" | "properties")
                            )
                            || !path.canonicalize()?.starts_with(cfg.canonicalize()?)
                        {
                            continue;
                        }
                        if m == "save_mod_config" && a[2] == rel {
                            let (_, n) = config(&path, &a[3])?;
                            return Ok(json!({"ok":true,"changed":n}));
                        }
                        if let Ok((fields, _)) = config(&path, &V::Null) {
                            files.push(json!({"name":rel,"fields":fields}))
                        }
                    }
                }
                ensure!(m == "get_mod_config", "Не найден файл настроек");
                item["ok"] = json!(true);
                item["files"] = json!(files);
                return Ok(item);
            }
            _ => (),
        }
        if matches!(m, "save_mod_set" | "apply_mod_set" | "remove_mod_set") {
            let _guard = MOD_LOCK.lock().unwrap();
            let folder = self.folder(id, "mods")?;
            let profile = self.profile(id)?;
            let mut sets = list(&profile["mod_sets"]).to_vec();
            if m == "save_mod_set" {
                let label = name.trim();
                ensure!(
                    !label.is_empty() && label.chars().count() <= 45,
                    "Введите название набора"
                );
                ensure!(
                    !sets
                        .iter()
                        .any(|s| text(&s["name"]).eq_ignore_ascii_case(label)),
                    "Такой набор уже есть"
                );
                let files = mod_snapshot(&folder)?;
                ensure!(files != json!({}), "В этой сборке нет модов JAR");
                sets.push(json!({"id":uid(),"name":label,"files":files}));
            } else {
                let idx = sets
                    .iter()
                    .position(|s| s["id"] == name)
                    .context("Набор не найден")?;
                if m == "apply_mod_set" {
                    ensure!(
                        !self.busy() && self.active.lock().unwrap().is_empty(),
                        "Дождитесь окончания загрузок и закройте игру"
                    );
                    return apply_mod_set(&folder, &sets[idx]["files"]);
                }
                sets.remove(idx);
            }
            self.edit(id, json!({"mod_sets":sets}))?;
            return Ok(json!({"ok":true,"sets":sets}));
        }
        let kind = match m {
            "list_worlds" => "saves",
            "list_screenshots" => "screenshots",
            _ => name,
        };
        let folder = self.folder(id, kind)?;
        match m {
            "open_content_folder" => open(folder),
            "list_content" | "list_worlds" | "list_screenshots" => {
                let mut items = vec![];
                for f in fs::read_dir(&folder)?.flatten() {
                    let path = f.path();
                    let n = f.file_name().to_string_lossy().to_string();
                    if n.starts_with('.')
                        || n.starts_with("NexusMC-Skin")
                        || n.ends_with(".part")
                        || n.contains(".part.")
                    {
                        continue;
                    }
                    if kind == "screenshots"
                        && !matches!(
                            path.extension().and_then(|s| s.to_str()),
                            Some("png" | "jpg" | "jpeg")
                        )
                    {
                        continue;
                    }
                    if kind == "saves" && !path.is_dir() {
                        continue;
                    }
                    if m == "list_worlds" && !path.join("level.dat").is_file() {
                        continue;
                    }
                    let time = f
                        .metadata()
                        .and_then(|meta| meta.modified())
                        .map(chrono::DateTime::<chrono::Local>::from)
                        .map(|d| d.to_rfc3339())
                        .unwrap_or_default();
                    let mut row = json!({"name":n,"filename":n,"folder":n,"path":path,"is_dir":path.is_dir(),"enabled":!n.ends_with(".disabled"),"size":size(&path),"last_played":time,"modified":time});
                    if kind != "screenshots" {
                        let _ = metadata(&path, &mut row);
                    }
                    items.push(row);
                }
                items.sort_by(|x, y| {
                    if kind == "screenshots" {
                        text(&y["modified"]).cmp(text(&x["modified"]))
                    } else {
                        text(&x["name"]).cmp(text(&y["name"]))
                    }
                });
                if m == "list_worlds" {
                    Ok(json!({"ok":true,"worlds":items}))
                } else {
                    Ok(json!({"ok":true,"items":items}))
                }
            }
            "toggle_content" | "delete_content" => {
                let _guard = MOD_LOCK.lock().unwrap();
                let n = text(&a[2]);
                let src = file(&folder, n)?;
                if m == "delete_content" {
                    remove(&src)?;
                    return Ok(ok());
                }
                let dest = n
                    .strip_suffix(".disabled")
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("{n}.disabled"));
                let path = file(&folder, &dest)?;
                ensure!(!path.exists(), "Файл уже есть");
                fs::rename(src, path)?;
                Ok(json!({"ok":true,"new_filename":dest}))
            }
            "add_content_files" => {
                let ext = if kind == "mods" { "jar" } else { "zip" };
                let Some(paths) = rfd::FileDialog::new()
                    .add_filter("Minecraft", &[ext])
                    .pick_files()
                else {
                    return Ok(json!({"ok":false,"cancelled":true}));
                };
                let mut added = 0;
                let mut existing = 0;
                let mut errors = vec![];
                for src in paths {
                    let dest = folder.join(
                        if kind == "saves" {
                            src.file_stem()
                        } else {
                            src.file_name()
                        }
                        .context("Имя файла")?,
                    );
                    if dest.exists() {
                        existing += 1;
                        continue;
                    }
                    let res = (|| -> Result<()> {
                        if kind == "saves" {
                            let mut z = zip::ZipArchive::new(fs::File::open(&src)?)?;
                            let prefix = z
                                .file_names()
                                .find(|f| *f == "level.dat" || f.ends_with("/level.dat"))
                                .context("В архиве отсутствует level.dat")?
                                .trim_end_matches("level.dat")
                                .to_owned();
                            for i in 0..z.len() {
                                let mut f = z.by_index(i)?;
                                if f.is_dir() {
                                    continue;
                                }
                                if let Some(n) = f.name().strip_prefix(&prefix) {
                                    let p = safe(&dest, n)?;
                                    fs::create_dir_all(p.parent().unwrap())?;
                                    std::io::copy(&mut f, &mut fs::File::create(p)?)?;
                                }
                            }
                        } else {
                            fs::copy(&src, &dest)?;
                        }
                        Ok(())
                    })();
                    match res {
                        Ok(()) => added += 1,
                        Err(e) => errors.push(e.to_string()),
                    }
                }
                Ok(json!({"ok":true,"added":added,"already_present":existing,"errors":errors}))
            }
            _ => bail!("Неизвестный метод {m}"),
        }
    }
}

static MOD_LOCK: Mutex<()> = Mutex::new(());

// Match only files actually present in this profile. A saved set never supplies paths.
pub fn mod_snapshot(folder: &Path) -> Result<V> {
    let mut files = json!({});
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let base = name.strip_suffix(".disabled").unwrap_or(&name);
        if !base.to_ascii_lowercase().ends_with(".jar") || base.starts_with('.') {
            continue;
        }
        ensure!(
            files.get(base).is_none(),
            "Найдены две копии {base}. Уберите дубликат перед переключением."
        );
        files[base] = json!(name == base);
    }
    Ok(files)
}

pub fn apply_mod_set(folder: &Path, saved: &V) -> Result<V> {
    let current = mod_snapshot(folder)?;
    let mut changes = Vec::new();
    let mut missing = 0;
    for (name, target) in saved.as_object().context("Повреждён набор")? {
        let Some(on) = current[name].as_bool() else {
            missing += 1;
            continue;
        };
        if target.as_bool().context("Неверное состояние мода")? == on {
            continue;
        }
        let enabled = file(folder, name)?;
        let disabled = file(folder, &format!("{name}.disabled"))?;
        let (from, to) = if on {
            (enabled, disabled)
        } else {
            (disabled, enabled)
        };
        ensure!(!to.try_exists()?, "Файл уже существует: {}", to.display());
        changes.push((from, to));
    }
    for (i, (from, to)) in changes.iter().enumerate() {
        if let Err(err) = fs::rename(from, to) {
            let mut failed = 0;
            for (prev, next) in changes[..i].iter().rev() {
                if fs::rename(next, prev).is_err() {
                    failed += 1
                }
            }
            bail!(
                "Не удалось переключить {}: {err}. Не восстановлено файлов: {failed}",
                from.display()
            )
        }
    }
    Ok(json!({"ok":true,"changed":changes.len(),"missing":missing}))
}
