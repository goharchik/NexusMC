use crate::{api::*, downloads, network::key};
const FAB: &str = "https://meta.fabricmc.net/v2/versions";
const FORGE: &str = "https://maven.minecraftforge.net/net/minecraftforge/forge";
const NEO: &str = "https://maven.neoforged.net/releases/net/neoforged/neoforge";
pub fn java_major(v: &V) -> u64 {
    v["javaVersion"]["majorVersion"].as_u64().unwrap_or(8)
}
pub(crate) fn jre(dir: &Path) -> Option<PathBuf> {
    let p = dir.join("bin/java.exe");
    if p.is_file() {
        return Some(p);
    }
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|d| d.path().join("bin/java.exe"))
        .find(|p| p.is_file())
}
fn system_java() -> Option<(PathBuf, u64)> {
    let path = std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|d| d.join("java.exe"))
        .find(|p| p.is_file())?;
    let out = Command::new(&path)
        .arg("-version")
        .creation_flags(0x08000000)
        .output()
        .ok()?;
    let version = regex::Regex::new(r#"version "(?:1\.)?(\d+)"#)
        .ok()?
        .captures(&String::from_utf8_lossy(&out.stderr))?[1]
        .parse()
        .ok()?;
    Some((path, version))
}
fn neo_prefix(mc: &str) -> String {
    let parts = mc.strip_prefix("1.").unwrap_or(mc);
    if parts.contains('.') {
        format!("{parts}.")
    } else {
        format!("{parts}.0.")
    }
}
impl App {
    pub fn import_client(&self, base: &str) -> Result<V> {
        let session = {
            let dev = self.developer.lock().unwrap();
            ensure!(dev.active() && dev.imports, "Импорт отключён");
            dev.until
        };
        let profile = self.profile(base)?;
        ensure!(
            profile["status"] == "ready",
            "Выберите установленную версию"
        );
        let mc = text(&profile["mc_version"]);
        let meta = read(safe(&self.root, &format!("versions/{mc}/{mc}.json"))?)?;
        let Some(path) = rfd::FileDialog::new()
            .set_title("Выберите доверенный клиент Minecraft")
            .add_filter("Клиент Minecraft", &["jar"])
            .pick_file()
        else {
            return Ok(json!({"cancelled":true}));
        };
        let mut source = fs::File::open(&path)?;
        let mut jar = zip::ZipArchive::new(&mut source).context("Не удалось открыть JAR")?;
        let main = meta["mainClass"]
            .as_str()
            .context("Нет главного класса Minecraft")?;
        ensure!(
            jar.by_name(&format!("{}.class", main.replace('.', "/")))
                .is_ok(),
            "В JAR нет класса {main}. Выберите клиент Minecraft {mc}, а не мод или установщик."
        );
        drop(jar);
        std::io::Seek::rewind(&mut source)?;
        let id = uid();
        let dir = file(
            Path::new(text(&self.snapshot()["config"]["game_dir_root"])),
            &id,
        )?;
        let name = path.file_stem().unwrap_or_default().to_string_lossy();
        let item = json!({"name":format!("{name} · свой JAR"),"mc_version":mc,"id":id,"loader":"vanilla","custom_client":true,"status":"ready","issues":[],"created":now(),"ram_mb":profile["ram_mb"],"java_major":java_major(&meta)});
        let valid = || {
            let dev = self.developer.lock().unwrap();
            ensure!(
                dev.active() && dev.imports && dev.until == session,
                "Сеанс импорта завершён"
            );
            Ok::<_, anyhow::Error>(())
        };
        valid()?;
        fs::create_dir_all(dir.parent().context("Не указана папка сборок")?)?;
        fs::create_dir(&dir)?;
        let dest = dir.join("client.jar");
        let result = (|| -> Result<()> {
            let mut out = fs::File::create_new(&dest)?;
            std::io::copy(&mut source, &mut out)?;
            out.sync_all()?;
            valid()?;
            self.change("versions", |rows| {
                rows.as_array_mut()
                    .context("Список версий недоступен")?
                    .push(item.clone());
                Ok(())
            })?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(dest);
            let _ = fs::remove_dir(dir);
        }
        result?;
        Ok(json!({"ok":true,"version":item}))
    }
    fn manifest(&self) -> Result<V> {
        self.cached(
            "mojang",
            "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json",
            false,
        )
    }
    fn loader_list(&self, mc: &str, kind: &str) -> Result<Vec<String>> {
        file(&self.root, mc)?;
        let mut out = vec![];
        match kind {
            "fabric" => {
                let v = self.get(&format!("{FAB}/loader/{}", crate::network::enc(mc)))?;
                for l in list(&v) {
                    out.push(text(&l["loader"]["version"]).to_string())
                }
            }
            "optifine" => {
                out = list(&self.optifine_catalog()?[mc])
                    .iter()
                    .map(|n| text(n).to_owned())
                    .collect();
                out.sort_by_key(|s| s.starts_with("preview_"));
            }
            "forge" | "neoforge" => {
                let forge = kind == "forge";
                let base = if forge { FORGE } else { NEO };
                let prefix = if forge {
                    format!("{mc}-")
                } else {
                    neo_prefix(mc)
                };
                let all = self.cached(kind, &format!("{base}/maven-metadata.xml"), true)?;
                for v in list(&all) {
                    if let Some(part) = text(v).strip_prefix(&prefix) {
                        out.push(if forge { part } else { text(v) }.to_string())
                    }
                }
                out.sort_by_cached_key(|s| {
                    std::cmp::Reverse(
                        s.split(['.', '-'])
                            .map(|n| n.parse::<u32>().unwrap_or_default())
                            .collect::<Vec<_>>(),
                    )
                });
                if forge && let Ok(promos)=self.cached("promos","https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json",false){
 let recommended=text(&promos["promos"][format!("{mc}-recommended")]);if let Some(i)=out.iter().position(|v|v.split('-').next()==Some(recommended)){out.swap(0,i)}
 }
            }
            _ => (),
        }
        Ok(out)
    }
    pub fn version(self: &Arc<Self>, m: &str, a: &V) -> Result<V> {
        let id = text(&a[0]);
        let runtimes = self.root.join("runtimes");
        match m {
            "get_version_banner" => {
                let url = format!(
                    "https://minecraft.wiki/images/{}_banner.jpg",
                    crate::network::enc(id)
                );
                Ok(json!({"ok":true,"url":url,"exact":true}))
            }
            "get_latest_version_id"
            | "get_new_versions_since_last_visit"
            | "get_mojang_versions" => {
                let manifest = self.manifest()?;
                let versions = list(&manifest["versions"]);
                if m == "get_latest_version_id" {
                    return Ok(
                        json!({"ok":true,"id":versions.first().context("Нет версий")?["id"]}),
                    );
                }
                if m == "get_new_versions_since_last_visit" {
                    let prev = self.snapshot()["config"]["last_seen_at"].clone();
                    self.change("config", |v| {
                        v["last_seen_at"] = json!(now());
                        Ok(())
                    })?;
                    let items=versions.iter().filter(|v|!prev.is_null()&&text(&v["releaseTime"])>text(&prev)).take(30).map(|v|json!({"id":v["id"],"type":v["type"],"release_time":v["releaseTime"]})).collect::<Vec<_>>();
                    return Ok(json!({"ok":true,"items":items}));
                }
                let (fab, forge, neo, opti) = if a[1] == true {
                    Default::default()
                } else {
                    thread::scope(|s| {
                        let o = s.spawn(|| self.optifine_catalog().unwrap_or_default());
                        let f = s.spawn(|| {
                            self.cached("fabric", &format!("{FAB}/game"), false)
                                .unwrap_or_default()
                        });
                        let g = s.spawn(|| {
                            self.cached("forge", &format!("{FORGE}/maven-metadata.xml"), true)
                                .unwrap_or_default()
                        });
                        let n = self
                            .cached("neoforge", &format!("{NEO}/maven-metadata.xml"), true)
                            .unwrap_or_default();
                        (f.join().unwrap(), g.join().unwrap(), n, o.join().unwrap())
                    })
                };
                let filters = list(&a[0]);
                let mut result = vec![];
                let fabric_versions = list(&fab)
                    .iter()
                    .map(|f| text(&f["version"]))
                    .collect::<std::collections::HashSet<_>>();
                let forge_versions = list(&forge)
                    .iter()
                    .filter_map(|v| text(v).split_once('-').map(|x| x.0))
                    .collect::<std::collections::HashSet<_>>();
                for v in versions {
                    let name = text(&v["id"]);
                    let prank = matches!(
                        name.to_lowercase().as_str(),
                        "15w14a"
                            | "1.rv-pre1"
                            | "3d shareware v1.34"
                            | "20w14infinite"
                            | "22w13oneblockatatime"
                            | "23w13a_or_b"
                            | "24w14potato"
                    ) || text(&v["releaseTime"]).contains("-04-01T");
                    if !filters.is_empty()
                        && !filters.contains(&v["type"])
                        && !(prank && filters.contains(&json!("april_fools")))
                    {
                        continue;
                    }
                    let mut loaders = vec![];
                    if fabric_versions.contains(name) {
                        loaders.push("fabric")
                    }
                    if forge_versions.contains(name) {
                        loaders.push("forge")
                    }
                    let prefix = neo_prefix(name);
                    if list(&neo).iter().any(|n| text(n).starts_with(&prefix)) {
                        loaders.push("neoforge")
                    }
                    if opti[name].is_array() {
                        loaders.push("optifine")
                    }
                    result.push(json!({"id":name,"type":v["type"],"release_time":v["releaseTime"],"is_april_fools":prank,"available_loaders":loaders}));
                }
                Ok(json!({"ok":true,"versions":result}))
            }
            "get_available_loaders" => {
                let mut choices = vec!["vanilla"];
                for k in ["fabric", "forge", "neoforge"] {
                    if self.loader_list(id, k).is_ok_and(|v| !v.is_empty()) {
                        choices.push(k)
                    }
                }
                if self.optifine_catalog().is_ok_and(|v| v[id].is_array()) {
                    choices.push("optifine")
                }
                Ok(json!({"ok":true,"loaders":choices}))
            }
            "get_loader_versions_for_mc" => {
                let items = self
                    .loader_list(id, text(&a[1]))?
                    .iter()
                    .map(|n| json!({"label":n,"version":n}))
                    .collect::<Vec<_>>();
                Ok(json!({"ok":true,"items":items}))
            }
            "list_installed_java" => {
                let mut found = vec![];
                for d in fs::read_dir(runtimes)?.flatten() {
                    if let Some(path) = jre(&d.path())
                        && let Ok(major) = d
                            .file_name()
                            .to_string_lossy()
                            .trim_start_matches("java")
                            .parse::<u64>()
                    {
                        found.push(json!({"source":"NexusMC","major":major,"path":path,"size":size(&d.path())}))
                    }
                }
                if let Some((path, major)) = system_java() {
                    found.push(json!({"source":"система","major":major,"path":path}))
                }
                found.sort_by_key(|j| j["major"].as_u64());
                Ok(json!({"ok":true,"java":found}))
            }
            "delete_installed_java" => {
                let dir = runtimes.join(format!("java{}", a[0].as_u64().context("Java")?));
                ensure!(
                    !self.busy()
                        && !list(&self.snapshot()["versions"])
                            .iter()
                            .any(|v| Path::new(text(&v["java_path"])).starts_with(&dir)),
                    "Эта Java используется сборками"
                );
                remove(&dir)?;
                Ok(ok())
            }
            "download_java_version" => {
                let path = self.java(a[0].as_u64().context("Java")?, true, "")?;
                Ok(json!({"ok":true,"path":path}))
            }
            "create_version_profile" | "repair_version" => {
                let profile = if m == "create_version_profile" {
                    let mut v = self.profile(text(&a[0]["clone_from"])).unwrap_or(json!({}));
                    for k in [
                        "mc_version",
                        "name",
                        "loader",
                        "loader_version",
                        "java_path",
                        "ram_mb",
                        "window_width",
                        "window_height",
                        "extra_jvm_args",
                        "fullscreen",
                        "quick_join_server",
                    ] {
                        if let Some(val) = a[0].get(k) {
                            v[k] = val.clone()
                        }
                    }
                    if let Some(obj) = v.as_object_mut() {
                        obj.remove("custom_client");
                    }
                    let name = text(&v["mc_version"]).to_owned();
                    file(&self.root, &name)?;
                    if text(&v["name"]).trim().is_empty() {
                        v["name"] = json!(format!("{name} ({})", text(&v["loader"])))
                    }
                    v["id"] = json!(uid());
                    v["issues"] = json!([]);
                    v["status"] = json!("installing");
                    v["created"] = json!(now());
                    v["last_played"] = V::Null;
                    v["resolved_version_id"] = V::Null;
                    self.change("versions", |rows| {
                        rows.as_array_mut().unwrap().push(v.clone());
                        Ok(())
                    })?;
                    v
                } else {
                    ensure!(!self.active.lock().unwrap().contains(id), "Уже загружается");
                    self.edit(
                        id,
                        json!({"issues":[],"status":"installing","interrupted":false}),
                    )?
                };
                let app = self.clone();
                let p = profile.clone();
                let key = text(&p["id"]).to_owned();
                ensure!(
                    app.active.lock().unwrap().insert(key.clone()),
                    "Уже загружается"
                );
                thread::spawn(move || {
                    let result = app.install_profile(&p);
                    let mut patch = match result {
                        Ok(data) => data,
                        Err(e) => {
                            json!({"status":"error","interrupted":format!("{e:#}").contains("Отменено"),"issues":[if format!("{e:#}").contains("Отменено"){"Загрузка остановлена. Готовые файлы сохранены.".to_owned()}else{format!("{e:#}")}]})
                        }
                    };
                    let mut active = app.active.lock().unwrap();
                    if app.control.finish_install(&key) {
                        let removal = if app.running.lock().unwrap().contains(&key) {
                            Err(anyhow::anyhow!("Закройте игру перед удалением"))
                        } else {
                            app.remove_profile(&key, true)
                        };
                        patch = match removal {
                            Ok(()) => json!({"status":"cancelled","issues":[]}),
                            Err(e) => {
                                json!({"status":"error","issues":[format!("Не удалось удалить версию: {e}")]})
                            }
                        };
                    }
                    if patch["status"] != "cancelled" {
                        let _ = app.edit(&key, patch.clone());
                    }
                    active.remove(&key);
                    drop(active);
                    app.event(
                        "install_done",
                        json!({"profile_name":p["name"],"version_id":key,"status":patch["status"],"issues":patch["issues"],"patch":patch}),
                    );
                });
                Ok(json!({"ok":true,"version":profile}))
            }
            "pause_install" | "cancel_install" => {
                let active = self.active.lock().unwrap();
                ensure!(active.contains(id), "Загрузка завершена");
                let state = if m == "cancel_install" {
                    "cancel"
                } else if a[1] == true {
                    "pause"
                } else {
                    "clear"
                };
                self.control.update(&json!({"id":id,"state":state}));
                Ok(ok())
            }
            "update_version_profile" => {
                let mut patch = a[1].clone();
                patch.as_object_mut().context("Параметры")?.retain(|k, _| {
                    matches!(
                        k.as_str(),
                        "name"
                            | "ram_mb"
                            | "java_path"
                            | "java_major"
                            | "extra_jvm_args"
                            | "window_width"
                            | "window_height"
                            | "fullscreen"
                            | "quick_join_server"
                            | "launch_overrides"
                            | "profile_note"
                    )
                });
                Ok(json!({"ok":true,"version":self.edit(id,patch)?}))
            }
            "delete_version_profile" => {
                let active = self.active.lock().unwrap();
                ensure!(
                    !self.running.lock().unwrap().contains(id),
                    "Сначала завершите эту игру"
                );
                if active.contains(id) {
                    ensure!(a[2] == true && a[1] == true, "Сначала завершите установку");
                    self.control.update(&json!({"id":id,"state":"delete"}));
                    return Ok(json!({"ok":true,"pending":true}));
                }
                self.remove_profile(id, a[1] == true)?;
                Ok(ok())
            }
            _ => bail!("Неизвестный запрос"),
        }
    }
    fn remove_profile(&self, id: &str, files: bool) -> Result<()> {
        let dir = self.dir(id)?;
        if files {
            remove(&dir)?
        }
        self.change("versions", |rows| {
            rows.as_array_mut().unwrap().retain(|v| v["id"] != id);
            Ok(())
        })?;
        self.change("config", |cfg| {
            if cfg["selected_version_id"] == id {
                cfg["selected_version_id"] = V::Null
            }
            Ok(())
        })?;
        Ok(())
    }
    pub fn java(&self, major: u64, managed: bool, id: &str) -> Result<PathBuf> {
        let root = self.root.join(format!("runtimes/java{major}"));
        if let Some(p) = jre(&root) {
            return Ok(p);
        }
        if !managed
            && let Some((p, n)) = system_java()
            && n == major
        {
            return Ok(p);
        }
        let url = format!(
            "https://api.adoptium.net/v3/binary/latest/{major}/ga/windows/x64/jdk/hotspot/normal/eclipse"
        );
        let tmp = self.root.join("temp").join(uid());
        let archive = tmp.join(format!("Java-{major}.zip"));
        let job = json!({"name":format!("Java-{major}.zip"),"url":url,"stage":"Загрузка Java","path":archive.file_name().unwrap().to_string_lossy()});
        self.transfer(&tmp, id, &[job], false)?;
        let mut zip = zip::ZipArchive::new(fs::File::open(&archive)?)?;
        zip.extract(&root)?;
        drop(zip);
        remove(&tmp)?;
        jre(&root).context("Java не найдена в архиве")
    }
    pub fn transfer(&self, root: &Path, id: &str, jobs: &[V], checking: bool) -> Result<()> {
        if jobs.is_empty() {
            return Ok(());
        }
        let mut todo = jobs.to_vec();
        for job in &mut todo {
            if job["fallback"].is_null()
                && !job["size"].is_number()
                && let Ok(r) = self.http.head(text(&job["url"])).call()
                && let Some(n) = r
                    .headers()
                    .get("content-length")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok())
            {
                job["size"] = json!(n)
            }
        }
        let total = todo
            .iter()
            .map(|v| v["size"].as_u64())
            .sum::<Option<u64>>()
            .unwrap_or(0);
        let speed = Mutex::new((Instant::now(), 0u64, 0u64));
        downloads::install(
            &json!({"root":root,"id":id,"jobs":todo,"threads":self.snapshot()["config"]["download_threads"]}),
            &self.control,
            |v| {
                if id.is_empty() {
                    return;
                }
                let mut s = speed.lock().unwrap();
                let done = v["bytes"].as_u64().unwrap_or(0);
                let dt = s.0.elapsed().as_secs_f64();
                if dt >= 0.5 {
                    let rate = (done.saturating_sub(s.1) as f64 / dt) as u64;
                    *s = (
                        Instant::now(),
                        done,
                        if s.2 == 0 { rate } else { (s.2 * 2 + rate) / 3 },
                    );
                }
                let eta = total
                    .saturating_sub(done)
                    .checked_div(s.2)
                    .map(|n| n.max(1));
                self.event(if checking{"launch_progress"}else{"install_progress"},json!({"version_id":id,"stage":v["stage"],"filename":v["file"],"progress":done as f64/total.max(1)as f64,"downloaded_bytes":done,"total_bytes":total,"bytes_per_second":s.2,"eta_seconds":eta}));
            },
        )?;
        Ok(())
    }

    pub fn prepare(&self, v: &V, profile: &V, checking: bool, mut extras: Vec<V>) -> Result<()> {
        let id = text(&profile["id"]);
        let mc = text(&profile["mc_version"]);
        let dir = self.dir(id)?;
        let mut index = V::Null;
        if let Some(idx) = v["assetIndex"]["id"].as_str() {
            let path = file(&self.root.join("assets/indexes"), &format!("{idx}.json"))?;
            let info = &v["assetIndex"];
            if !downloads::valid(&path, info) {
                let mut job = info.clone();
                job["name"] = json!(format!("{idx}.json"));
                job["path"] = json!(format!("assets/indexes/{idx}.json"));
                job["stage"] = json!("Индекс ресурсов");
                self.transfer(&self.root, id, &[job], checking)?;
            }
            index = read(&path)?;
        }
        let mut inputs = json!({"root":self.root,"id":id,"version":v,"mc":mc,"fast":checking && self.snapshot()["config"]["fast_launch"]!=false});
        inputs["index"] = index;
        let plan = downloads::plan(&inputs, &self.control)?;
        let index = &inputs["index"];
        let mut jobs = list(&plan["jobs"]).to_vec();
        jobs.append(&mut extras);
        self.transfer(&self.root, id, &jobs, checking)?;
        fs::create_dir_all(dir.join("natives"))?;
        for native in list(&plan["natives"]) {
            let mut z = zip::ZipArchive::new(fs::File::open(safe(&self.root, text(&native[0]))?)?)?;
            for i in 0..z.len() {
                let mut f = z.by_index(i)?;
                if f.is_dir()
                    || f.name().starts_with("META-INF")
                    || list(&native[1]["exclude"])
                        .iter()
                        .any(|e| f.name().starts_with(text(e)))
                {
                    continue;
                }
                let out = safe(&dir.join("natives"), f.name())?;
                if checking && out.is_file() {
                    continue;
                }
                fs::create_dir_all(out.parent().unwrap())?;
                std::io::copy(&mut f, &mut fs::File::create(out)?)?;
            }
        }
        if index["virtual"] == true || index["map_to_resources"] == true {
            let target = if index["map_to_resources"] == true {
                dir.join("resources")
            } else {
                file(
                    &self.root.join("assets/virtual"),
                    text(&v["assetIndex"]["id"]),
                )?
            };
            for (name, o) in index["objects"].as_object().context("Ресурсы")? {
                let h = text(&o["hash"]);
                let to = safe(&target, name)?;
                if !to.exists() {
                    fs::create_dir_all(to.parent().unwrap())?;
                    fs::copy(
                        self.root.join(format!("assets/objects/{}/{h}", &h[..2])),
                        to,
                    )?;
                }
            }
        }
        Ok(())
    }
    pub(crate) fn install_profile(&self, p: &V) -> Result<V> {
        let mc = text(&p["mc_version"]);
        let id = text(&p["id"]);
        let kind = text(&p["loader"]);
        let stage = |s: &str| {
            self.event(
                "install_progress",
                json!({"version_id":id,"stage":s,"progress":0}),
            )
        };
        stage("Читаем описание версии");
        let manifest = self.manifest()?;
        let entry = list(&manifest["versions"])
            .iter()
            .find(|r| r["id"] == mc)
            .context("Версия не найдена в каталоге Mojang")?;
        let bytes = self.bytes(text(&entry["url"]))?;
        use sha1::Digest;
        if let Some(h) = entry["sha1"].as_str() {
            ensure!(
                format!("{:x}", sha1::Sha1::digest(&bytes)) == h,
                "Ошибка проверки описания версии"
            )
        }
        let v: V = serde_json::from_slice(&bytes)?;
        let major = java_major(&v);
        stage("Подготовка Java");
        let java = if let Some(path) = p["java_path"].as_str().filter(|s| Path::new(s).is_file()) {
            PathBuf::from(path)
        } else {
            self.java(major, false, id)?
        };
        let mut resolved = mc.to_string();
        let mut jobs = vec![];
        let mut loader = p["loader_version"].as_str().unwrap_or("").to_string();
        let mut fabric = V::Null;
        let mut installer = None;
        let notes: Vec<String> = vec![];
        if matches!(kind, "forge" | "neoforge" | "fabric") {
            if loader.is_empty() {
                loader = self
                    .loader_list(mc, kind)?
                    .first()
                    .context("Нет загрузчика для версии")?
                    .to_owned()
            }
            key(&loader)?;
            if kind == "fabric" {
                fabric = self.get(&format!("{FAB}/loader/{mc}/{loader}/profile/json"))?;
                resolved = text(&fabric["id"]).to_string();
                key(&resolved)?;
                for lib in list(&fabric["libraries"]) {
                    let rel = crate::launch::coordinate(text(&lib["name"]))?;
                    let path = format!("libraries/{rel}");
                    if !safe(&self.root, &path)?.is_file() {
                        let base = lib["url"]
                            .as_str()
                            .unwrap_or("https://maven.fabricmc.net/")
                            .trim_end_matches('/');
                        jobs.push(json!({"path":path,"url":format!("{base}/{rel}"),"stage":"Fabric","name":rel.rsplit('/').next(),"size":lib["size"],"sha1":lib["sha1"]}))
                    }
                }
            } else {
                let (base, full) = if kind == "forge" {
                    let versions = self.loader_list(mc, "forge")?;
                    let exact = crate::loaders::forge_version(mc, &loader, &versions)?;
                    loader = exact[mc.len() + 1..].to_string();
                    (FORGE, exact)
                } else {
                    (NEO, loader.clone())
                };
                let name = format!("{kind}-{full}-installer.jar");
                let path = format!("temp/{id}/{name}");
                jobs.push(json!({"url":format!("{base}/{full}/{name}"),"path":path,"name":name,"stage":"Загрузка установщика"}));
                installer = Some(safe(&self.root, &path)?);
            }
        }
        stage("Проверка кэша");
        self.prepare(&v, p, false, jobs)?;
        write(
            &safe(&self.root, &format!("versions/{mc}/{mc}.json"))?,
            &bytes,
        )?;
        if !fabric.is_null() {
            write(
                &safe(&self.root, &format!("versions/{resolved}/{resolved}.json"))?,
                &serde_json::to_vec(&fabric)?,
            )?
        }
        if kind == "optifine" {
            stage("Подбор OptiFine");
            (resolved, loader) = self.install_optifine(mc, id, &java, &loader)?;
        }
        if let Some(path) = installer {
            self.control.check(id)?;
            stage("Установка загрузчика");
            if kind == "forge"
                && let Some(legacy) = self.legacy_forge(mc, id, &path)?
            {
                resolved = legacy;
            } else {
                for name in [
                    "launcher_profiles.json",
                    "launcher_profiles_microsoft_store.json",
                ] {
                    let dest = self.root.join(name);
                    if !dest.exists() {
                        write(&dest, br#"{"profiles":{}}"#)?
                    }
                }
                let out = Command::new(&java)
                    .current_dir(self.root.join("temp"))
                    .arg("-jar")
                    .arg(path)
                    .arg("--installClient")
                    .arg(&self.root)
                    .creation_flags(0x08000000)
                    .output()?;
                ensure!(
                    out.status.success(),
                    "Ошибка установки {kind}: {}",
                    String::from_utf8_lossy(&out.stderr)
                        .chars()
                        .take(400)
                        .collect::<String>()
                );
                resolved = if kind == "forge" {
                    format!("{mc}-forge-{loader}")
                } else {
                    format!("neoforge-{loader}")
                };
                if !self.root.join("versions").join(&resolved).is_dir() {
                    resolved = fs::read_dir(self.root.join("versions"))?
                        .flatten()
                        .map(|d| d.file_name().to_string_lossy().to_string())
                        .find(|n| n.contains(&loader) && n.contains(kind))
                        .context("Загрузчик не создал профиль")?
                }
            }
        }
        self.control.check(id)?;
        Ok(
            json!({"status":"ready","issues":notes,"resolved_version_id":resolved,"loader_version":loader,"java_path":java,"java_major":major}),
        )
    }
}
