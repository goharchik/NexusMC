use crate::{api::*, launch, network::key};
use sha1::{Digest, Sha1};

pub fn forge_version(mc: &str, requested: &str, versions: &[String]) -> Result<String> {
    let short = requested
        .strip_prefix(&format!("{mc}-"))
        .unwrap_or(requested);
    let version = versions
        .iter()
        .find(|v| v.as_str() == short)
        .or_else(|| versions.iter().find(|v| v.split('-').next() == Some(short)))
        .with_context(|| format!("Forge {requested} отсутствует в каталоге Minecraft {mc}"))?;
    Ok(format!("{mc}-{version}"))
}

pub fn parse_optifine(html: &str) -> Result<V> {
    let re = regex::Regex::new(
        r#"(?i)href=["'](?:https?://(?:www\.)?optifine\.net/|/)?adloadx\?f=((?:preview_)?OptiFine_([0-9.]+)_[a-z0-9_.-]+\.jar)["']"#,
    )?;
    let mut groups = json!({});
    for cap in re.captures_iter(html) {
        let names = groups
            .as_object_mut()
            .unwrap()
            .entry(&cap[2])
            .or_insert(json!([]))
            .as_array_mut()
            .unwrap();
        if !names.iter().any(|v| v == &cap[1]) {
            names.push(json!(&cap[1]))
        }
    }
    ensure!(groups != json!({}), "Не удалось прочитать каталог OptiFine");
    Ok(groups)
}
impl App {
    pub fn optifine_catalog(&self) -> Result<V> {
        let name = "optifine-catalog";
        if let Some(data) = self.catalog.lock().unwrap().get(name) {
            return Ok(data.clone());
        }
        let path = self.root.join("cache/optifine-catalog.json");
        let fresh = path
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age.as_secs() < 3600);
        let catalog = if fresh && let Ok(v) = read(&path) {
            v
        } else {
            match self
                .bytes("https://optifine.net/downloads")
                .and_then(|b| parse_optifine(&String::from_utf8_lossy(&b)))
            {
                Ok(v) => {
                    let _ = write(&path, &serde_json::to_vec(&v)?);
                    v
                }
                Err(e) => read(&path).map_err(|_| e)?,
            }
        };
        self.catalog
            .lock()
            .unwrap()
            .insert(name.into(), catalog.clone());
        Ok(catalog)
    }
    pub fn install_optifine(
        &self,
        mc: &str,
        id: &str,
        java: &Path,
        chosen: &str,
    ) -> Result<(String, String)> {
        key(mc)?;
        let catalog = self.optifine_catalog()?;
        let releases = list(&catalog[mc]);
        let pick = if chosen.is_empty() {
            releases
                .iter()
                .find(|n| !text(n).starts_with("preview_"))
                .or_else(|| releases.first())
        } else {
            releases.iter().find(|n| text(n) == chosen)
        };
        let name = key(text(pick.with_context(|| {
            format!("Нет подходящего выпуска OptiFine для {mc}")
        })?))?;
        let page = self.bytes(&format!("https://optifine.net/adloadx?f={name}"))?;
        let re = regex::Regex::new(&format!(
            r#"href=['"](?:https://optifine\.net/|/)?(downloadx\?f={}(?:&(?:amp;)?x=[a-zA-Z0-9_-]+)?)['"]"#,
            regex::escape(name)
        ))?;
        let html = String::from_utf8_lossy(&page);
        let link = re
            .captures(&html)
            .context("Ссылка OptiFine недоступна. Повторите позже.")?[1]
            .replace("&amp;", "&");
        let tmp = self.root.join("temp").join(uid());
        let result = (|| -> Result<_> {
            self.transfer(&tmp,id,&[json!({"url":format!("https://optifine.net/{link}"),"name":name,"path":name,"stage":"Загрузка OptiFine"})],false)?;
            self.control.check(id)?;
            let jar = tmp.join(name);
            let mut archive = zip::ZipArchive::new(fs::File::open(&jar)?)
                .context("Сайт OptiFine не вернул JAR")?;
            archive
                .by_name("optifine/Installer.class")
                .context("В этом выпуске нет установщика OptiFine")?;
            drop(archive);
            self.event(
                "install_progress",
                json!({"version_id":id,"stage":"Установка OptiFine","progress":0.95}),
            );
            let dir = tmp.join("versions").join(mc);
            fs::create_dir_all(&dir)?;
            for ext in ["json", "jar"] {
                let filename = format!("{mc}.{ext}");
                fs::copy(
                    self.root.join("versions").join(mc).join(&filename),
                    dir.join(filename),
                )?;
            }
            for f in [
                "launcher_profiles.json",
                "launcher_profiles_microsoft_store.json",
            ] {
                write(&tmp.join(f), br#"{"profiles":{}}"#)?;
            }
            write(
                &tmp.join("NexusOpti.class"),
                include_bytes!(concat!(env!("OUT_DIR"), "/NexusOpti.class")),
            )?;
            let out = Command::new(java)
                .current_dir(&tmp)
                .args(["-Djava.awt.headless=true", "-cp"])
                .arg(std::env::join_paths([&tmp, &jar])?)
                .arg("NexusOpti")
                .arg(&tmp)
                .creation_flags(0x08000000)
                .output()?;
            ensure!(
                out.status.success(),
                "OptiFine: {}",
                String::from_utf8_lossy(&out.stderr)
                    .chars()
                    .rev()
                    .take(420)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect::<String>()
            );
            let resolved = fs::read_dir(tmp.join("versions"))?
                .flatten()
                .map(|d| d.file_name().to_string_lossy().to_string())
                .find(|s| s.starts_with(&format!("{mc}-OptiFine")))
                .context("OptiFine не создал профиль")?;
            key(&resolved)?;
            let path = format!("versions/{resolved}/{resolved}.json");
            let profile = read(tmp.join(&path))?;
            ensure!(
                profile["id"] == resolved && profile["inheritsFrom"] == mc,
                "Установщик создал несовместимый профиль"
            );
            self.install_loader_libs(id, &profile, Some(&tmp))?;
            self.control.check(id)?;
            write(&self.root.join(path), &serde_json::to_vec(&profile)?)?;
            Ok((resolved, name.into()))
        })();
        let _ = remove(&tmp);
        result
    }
    pub fn legacy_forge(&self, mc: &str, id: &str, installer: &Path) -> Result<Option<String>> {
        let mut zip = zip::ZipArchive::new(fs::File::open(installer)?)?;
        let mut data: V = serde_json::from_slice(
            &crate::library::zip_item(&mut zip, "install_profile.json")
                .context("В установщике Forge отсутствует профиль")?,
        )?;
        if !data["versionInfo"].is_object() {
            if data["spec"] != 0 || !list(&data["processors"]).is_empty() {
                return Ok(None);
            }
            let artifact = launch::coordinate(text(&data["path"]))?;
            let entry = format!("maven/{artifact}");
            if zip.by_name(&entry).is_err() {
                return Ok(None);
            }
            data["install"] =
                json!({"minecraft":data["minecraft"],"path":data["path"],"filePath":entry});
            data["versionInfo"] = serde_json::from_slice(
                &crate::library::zip_item(&mut zip, "version.json").context("Нет профиля Forge")?,
            )?;
        }
        let info = &data["install"];
        ensure!(
            info["minecraft"] == mc,
            "Установщик Forge для другой версии Minecraft"
        );
        let rel = launch::coordinate(text(&info["path"]))?;
        let mut bytes = Vec::new();
        zip.by_name(text(&info["filePath"]))?
            .read_to_end(&mut bytes)?;
        write(&safe(&self.root.join("libraries"), &rel)?, &bytes)?;
        let mut profile = data["versionInfo"].take();
        let resolved = key(text(&profile["id"]))?.to_owned();
        ensure!(resolved != mc, "Недопустимый профиль Forge");
        profile["inheritsFrom"] = json!(mc);
        profile["libraries"]
            .as_array_mut()
            .context("Библиотеки Forge")?
            .retain(|lib| lib["clientreq"] != false);
        self.install_loader_libs(id, &profile, None)?;
        write(
            &safe(&self.root, &format!("versions/{resolved}/{resolved}.json"))?,
            &serde_json::to_vec(&profile)?,
        )?;
        Ok(Some(resolved))
    }
    fn install_loader_libs(&self, id: &str, profile: &V, staging: Option<&Path>) -> Result<()> {
        let mut jobs = vec![];
        for lib in list(&profile["libraries"]) {
            if !launch::allowed(&lib["rules"], &V::Null) || lib["natives"].is_object() {
                continue;
            }
            let rel = launch::coordinate(text(&lib["name"]))?;
            let path = format!("libraries/{rel}");
            let dest = safe(&self.root, &path)?;
            if let Some(dir) = staging
                && dir.join(&path).is_file()
            {
                write(&dest, &fs::read(dir.join(&path))?)?;
                continue;
            }
            let artifact = &lib["downloads"]["artifact"];
            let mut hashes = list(&lib["checksums"]).to_vec();
            if artifact["sha1"].is_string() {
                hashes.push(artifact["sha1"].clone());
            }
            if dest.is_file()
                && (hashes.is_empty()
                    || hashes.contains(&json!(format!("{:x}", Sha1::digest(fs::read(&dest)?)))))
            {
                continue;
            }
            let base = if text(&lib["url"]).contains("forge")
                || text(&artifact["url"]).contains("forge")
            {
                "https://maven.minecraftforge.net"
            } else {
                "https://libraries.minecraft.net"
            };
            jobs.push(json!({"name":rel.rsplit('/').next(),"path":path,"url":format!("{base}/{rel}"),"fallback":format!("https://maven.minecraftforge.net/{rel}"),"checksums":hashes,"size":artifact["size"],"stage":"Библиотеки загрузчика"}));
        }
        self.transfer(&self.root, id, &jobs, false)
    }
}
