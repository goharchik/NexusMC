use crate::{
    api::*,
    network::{enc, key},
};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
const MR: &str = "https://api.modrinth.com/v2";
fn primary(v: &V) -> Result<&V> {
    let files = list(&v["files"]);
    files
        .iter()
        .find(|f| f["primary"] == true)
        .or(files.first())
        .context("В релизе нет файлов")
}
fn kind(k: &str) -> &str {
    k.split(':').next().unwrap_or("")
}
fn loaders(p: &V, k: &str) -> Vec<String> {
    match kind(k) {
        "shaderpacks" => vec!["iris".into(), "optifine".into()],
        "resourcepacks" => vec!["minecraft".into()],
        "datapacks" => vec!["datapack".into()],
        _ => match text(&p["loader"]) {
            "vanilla" | "optifine" | "" => vec![],
            l => vec![l.into()],
        },
    }
}
fn compatible(v: &V, p: &V, k: &str) -> bool {
    let l = loaders(p, k);
    l.is_empty()
        || list(&v["loaders"])
            .iter()
            .any(|x| l.iter().any(|name| name == x))
}
fn hashes(folder: &Path) -> Result<HashMap<String, String>> {
    let mut map = HashMap::new();
    for entry in fs::read_dir(folder)?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if ![".jar", ".zip"]
            .iter()
            .any(|ext| name.trim_end_matches(".disabled").ends_with(ext))
        {
            continue;
        }
        if let Ok(mut f) = fs::File::open(entry.path()) {
            let mut h = Sha1::new();
            if std::io::copy(&mut f, &mut h).is_ok() {
                map.insert(format!("{:x}", h.finalize()), name);
            }
        }
    }
    Ok(map)
}
impl App {
    fn best(&self, project: &str, profile: &V, k: &str) -> Result<V> {
        let l = loaders(profile, k);
        let mut url = format!(
            "{MR}/project/{}/version?game_versions={}",
            key(project)?,
            enc(&json!([profile["mc_version"]]).to_string())
        );
        if !l.is_empty() {
            url += &format!("&loaders={}", enc(&json!(l).to_string()))
        }
        let vs = self.get(&url)?;
        list(&vs)
            .iter()
            .filter(|v| primary(v).is_ok())
            .min_by_key(|v| match text(&v["version_type"]) {
                "release" => 0,
                "beta" => 1,
                _ => 2,
            })
            .cloned()
            .context("Нет совместимых файлов для версии и загрузчика")
    }
    fn mr_download(
        &self,
        folder: &Path,
        f: &V,
        job: &str,
        event: &str,
        title: &str,
    ) -> Result<String> {
        let name = text(&f["filename"]);
        let dest = file(folder, name)?;
        ensure!(
            name.ends_with(".jar") || name.ends_with(".zip"),
            "Ожидался файл JAR или ZIP"
        );
        let url = url::Url::parse(text(&f["url"]))?;
        ensure!(
            url.scheme() == "https" && url.host_str() == Some("cdn.modrinth.com"),
            "Файл не с CDN Modrinth"
        );
        let tmp = folder.join(format!(".{}.part", uid()));
        let run = (|| -> Result<()> {
            self.control.check(job)?;
            let mut response = self
                .http
                .get(url.as_str())
                .config()
                .timeout_recv_body(None)
                .timeout_per_read(Some(Duration::from_secs(30)))
                .build()
                .call()?;
            let size = f["size"]
                .as_u64()
                .or_else(|| {
                    response
                        .headers()
                        .get("content-length")?
                        .to_str()
                        .ok()?
                        .parse()
                        .ok()
                })
                .unwrap_or_default();
            let mut reader = response.body_mut().as_reader();
            let mut file = fs::File::create_new(&tmp)?;
            let mut buf = [0; 65536];
            let mut done = 0u64;
            let mut h = Sha1::new();
            let mut h512 = sha2::Sha512::new();
            let mut sample = (Instant::now(), 0u64, 0u64);
            let mut last = sample.0 - Duration::from_secs(1);
            loop {
                let n = self.control.read_chunk(job, &mut reader, &mut buf)?;
                if n == 0 {
                    break;
                }
                file.write_all(&buf[..n])?;
                h.update(&buf[..n]);
                h512.update(&buf[..n]);
                done += n as u64;
                if last.elapsed().as_millis() > 150 || done == size {
                    let dt = sample.0.elapsed().as_secs_f64();
                    if dt >= 0.5 {
                        sample = (Instant::now(), done, ((done - sample.1) as f64 / dt) as u64)
                    }
                    let rate = sample.2;
                    self.event(event,json!({"id":job,"status":"progress","stage":"Загрузка","title":title,"filename":name,"progress":if size>0{done as f64/size as f64}else{0.},"total_bytes":size,"downloaded_bytes":done,"bytes_per_second":rate,"eta_seconds":size.saturating_sub(done).checked_div(rate)}));
                    last = Instant::now();
                }
            }
            drop(file);
            ensure!(
                done > 0 && (size == 0 || size == done),
                "Файл не скачан целиком"
            );
            if let Some(expected) = f["hashes"]["sha512"].as_str() {
                ensure!(
                    format!("{:x}", h512.finalize()) == expected,
                    "Ошибка проверки SHA-512"
                )
            }
            if let Some(expected) = f["hashes"]["sha1"].as_str() {
                ensure!(
                    format!("{:x}", h.finalize()) == expected,
                    "Ошибка проверки SHA-1"
                )
            }
            zip::ZipArchive::new(fs::File::open(&tmp)?)?;
            fs::rename(&tmp, &dest)?;
            Ok(())
        })();
        if run.is_err() {
            let _ = fs::remove_file(tmp);
        }
        run?;
        Ok(name.into())
    }
    fn install_mod(&self, id: &str, k: &str, project: &str, version: &str, job: &str) -> Result<V> {
        let profile = self.profile(id)?;
        let folder = self.folder(id, k)?;
        let mut pending = vec![(project.to_owned(), version.to_owned())];
        let mut seen = HashSet::new();
        let mut installed = vec![];
        let mut failed = vec![];
        while let Some((pid, vid)) = pending.pop() {
            self.control.check(job)?;
            if !seen.insert(pid.clone()) || seen.len() > 64 {
                continue;
            }
            let main = installed.is_empty();
            let result = (|| -> Result<String> {
                let v = if vid.is_empty() {
                    self.best(&pid, &profile, if main { k } else { "mods" })?
                } else {
                    self.get(&format!("{MR}/version/{}", key(&vid)?))?
                };
                let f = primary(&v)?;
                let name = text(&f["filename"]);
                if !main && file(&folder, name)?.is_file() {
                    return Ok(name.to_owned());
                }
                let file = self.mr_download(&folder, f, job, "store_install", text(&v["name"]))?;
                if kind(k) == "mods" {
                    for d in list(&v["dependencies"]) {
                        if d["dependency_type"] == "required"
                            && let Some(p) = d["project_id"].as_str()
                        {
                            pending.push((p.to_string(), text(&d["version_id"]).to_string()))
                        }
                    }
                }
                Ok(file)
            })();
            match result {
                Ok(name) => installed.push(name),
                Err(e) if main => return Err(e),
                Err(e) => failed.push(format!("{pid}: {e}")),
            }
        }
        self.control.check(job)?;
        Ok(
            json!({"ok":true,"id":job,"status":"done","filename":installed.first(),"installed":installed,"failed_deps":failed}),
        )
    }
    pub fn dependency(&self, id: &str, project: &str) -> Result<V> {
        let job = uid();
        self.active.lock().unwrap().insert(job.clone());
        let r = self.install_mod(id, "mods", project, "", &job);
        self.finish_mod(&job, "store_install", &r);
        r
    }
    fn finish_mod(&self, job: &str, event: &str, result: &Result<V>) {
        self.active.lock().unwrap().remove(job);
        self.control.update(&json!({"id":job,"state":"clear"}));
        self.event(
            event,
            match result {
                Ok(v) => v.clone(),
                Err(e) => json!({"id":job,"status":"error","error":format!("{e:#}")}),
            },
        );
    }
    fn scan(&self, id: &str, k: &str, deps: Option<&str>) -> Result<V> {
        let p = self.profile(id)?;
        let folder = self.folder(id, if deps.is_some() { "mods" } else { k })?;
        let map = hashes(&folder)?;
        let keys = map.keys().collect::<Vec<_>>();
        let known = if keys.is_empty() {
            json!({})
        } else {
            self.post(
                &format!("{MR}/version_files"),
                json!({"hashes":keys,"algorithm":"sha1"}),
            )?
        };
        let mut installed = json!({});
        let mut files = json!({});
        let mut updates = vec![];
        let mut needed = HashSet::new();
        for (h, name) in &map {
            let v = &known[h];
            if let Some(pid) = v["project_id"].as_str() {
                installed[pid] =
                    json!({"filename":name,"version_number":v["version_number"],"id":v["id"]});
                if deps == Some("") {
                    collect_deps(v, &mut needed)
                }
            }
        }
        if let Some(vid) = deps {
            if !vid.is_empty() {
                collect_deps(
                    &self.get(&format!("{MR}/version/{}", key(vid)?))?,
                    &mut needed,
                )
            }
            if k == "shaderpacks" {
                match text(&p["loader"]) {
                    "fabric" | "neoforge" => {
                        needed.insert("iris".into());
                    }
                    "forge" => {
                        needed.insert("oculus".into());
                    }
                    _ => (),
                }
            }
            let mut rows = vec![];
            let mut missing = vec![];
            for dep in needed.into_iter().take(64) {
                let info = self
                    .get(&format!("{MR}/project/{}", key(&dep)?))
                    .unwrap_or_default();
                let pid = info["id"].as_str().unwrap_or(&dep);
                let has = !installed[pid].is_null();
                let row = json!({"project_id":pid,"title":info["title"].as_str().unwrap_or(&dep),"icon_url":info["icon_url"],"installed":has});
                if !has {
                    missing.push(row.clone())
                }
                rows.push(row)
            }
            return Ok(json!({"ok":true,"deps":rows,"missing":missing,"notes":[]}));
        }
        let ids = installed.as_object().unwrap().keys().collect::<Vec<_>>();
        if !ids.is_empty() {
            let projects = self
                .get(&format!(
                    "{MR}/projects?ids={}",
                    enc(&json!(ids).to_string())
                ))
                .unwrap_or_default();
            let latest=self.post(&format!("{MR}/version_files/update"),json!({"hashes":keys,"algorithm":"sha1","loaders":loaders(&p,k),"game_versions":[p["mc_version"]]}))?;
            for (h, name) in &map {
                let v = &known[h];
                let Some(pid) = v["project_id"].as_str() else {
                    continue;
                };
                let proj = list(&projects)
                    .iter()
                    .find(|v| v["id"] == pid)
                    .unwrap_or(&V::Null);
                let title = proj["title"].as_str().unwrap_or(name);
                files[name] = json!({"project_id":pid,"title":title,"icon_url":proj["icon_url"],"version_number":v["version_number"],"url":format!("https://modrinth.com/project/{pid}")});
                let x = &latest[h];
                if !name.ends_with(".disabled")
                    && text(&x["date_published"]) > text(&v["date_published"])
                    && let Ok(f) = primary(x)
                {
                    updates.push(json!({"filename":name,"project_id":pid,"title":title,"current":v["version_number"],"latest":{"id":x["id"],"name":x["name"],"version_number":x["version_number"],"filename":f["filename"],"filesize":f["size"]}}))
                }
            }
        }
        Ok(json!({"ok":true,"installed":installed,"files":files,"updates":updates}))
    }
    pub fn market(self: &Arc<Self>, m: &str, a: &V) -> Result<V> {
        let id = text(&a[0]);
        let k = text(&a[1]);
        match m {
            "browse_content" => {
                let q = &a[0];
                let t = match kind(text(&q["kind"])) {
                    "mods" => "mod",
                    "resourcepacks" => "resourcepack",
                    "datapacks" => "datapack",
                    "shaderpacks" => "shader",
                    _ => bail!("Раздел"),
                };
                let mut facets = vec![vec![format!("project_type:{t}")]];
                if let Ok(p) = self.profile(text(&q["version_id"])) {
                    if q["match_version"] != false {
                        facets.push(vec![format!("versions:{}", text(&p["mc_version"]))])
                    }
                    if t == "mod"
                        && q["match_loader"] != false
                        && let Some(l) = loaders(&p, "mods").first()
                    {
                        facets.push(vec![format!("categories:{l}")])
                    }
                }
                for (field, key) in [("category", "categories"), ("environment", "environment")] {
                    let value = text(&q[field]);
                    if !value.is_empty() {
                        facets.push(vec![format!("{key}:{value}")])
                    }
                }
                if q["open_source"] == true {
                    facets.push(vec!["open_source:true".into()])
                }
                if let Some(n) = q["min_downloads"].as_u64().filter(|n| *n > 0) {
                    facets.push(vec![format!("downloads>={n}")])
                }
                let mut v = self.get(&format!(
                    "{MR}/search?query={}&limit={}&offset={}&index={}&facets={}",
                    enc(text(&q["query"])),
                    q["limit"].as_u64().unwrap_or(20).min(100),
                    q["offset"].as_u64().unwrap_or(0),
                    enc(q["index"].as_str().unwrap_or("relevance")),
                    enc(&json!(facets).to_string())
                ))?;
                if q["compact"] == true
                    && let Some(hits) = v["hits"].as_array_mut()
                {
                    for hit in hits {
                        if let Some(fields) = hit.as_object_mut() {
                            fields.retain(|k, _| {
                                matches!(
                                    k.as_str(),
                                    "project_id"
                                        | "slug"
                                        | "project_type"
                                        | "title"
                                        | "description"
                                        | "icon_url"
                                        | "author"
                                        | "categories"
                                        | "date_modified"
                                        | "downloads"
                                        | "follows"
                                )
                            });
                        }
                    }
                }
                v["ok"] = json!(true);
                Ok(v)
            }
            "get_browse_versions" => {
                let all = self.get(&format!("{MR}/project/{}/version", key(id)?))?;
                let p = self.profile(k).unwrap_or_default();
                let mut rows = list(&all).iter().collect::<Vec<_>>();
                let matched = rows
                    .iter()
                    .any(|v| list(&v["game_versions"]).contains(&p["mc_version"]));
                if matched && a[2] != true {
                    rows.retain(|v| list(&v["game_versions"]).contains(&p["mc_version"]))
                }
                let loader = rows.iter().any(|v| compatible(v, &p, text(&a[3])));
                if loader && a[2] != true {
                    rows.retain(|v| compatible(v, &p, text(&a[3])))
                }
                let versions=rows.into_iter().take(40).filter_map(|v|{let f=primary(v).ok()?;Some(json!({"id":v["id"],"name":v["name"],"game_versions":v["game_versions"],"loaders":v["loaders"],"filename":f["filename"],"file_url":f["url"],"filesize":f["size"]}))}).collect::<Vec<_>>();
                Ok(
                    json!({"ok":true,"versions":versions,"mc_version":p["mc_version"],"loader":p["loader"],"matched_mc":matched,"matched_loader":loader,"matched_current":matched&&loader,"total_unfiltered":list(&all).len()}),
                )
            }
            "get_browse_project" => {
                let mut project = self.get(&format!("{MR}/project/{}", key(id)?))?;
                project["url"] = json!(format!(
                    "https://modrinth.com/{}/{}",
                    text(&project["project_type"]),
                    text(&project["slug"])
                ));
                if let Ok(team) = self.get(&format!("{MR}/project/{id}/members"))
                    && let Some(member) = list(&team).first()
                {
                    let u = &member["user"];
                    project["author"] = json!({"name":u["username"],"username":u["username"],"avatar_url":u["avatar_url"],"url":format!("https://modrinth.com/user/{}",text(&u["username"]))})
                }
                Ok(json!({"ok":true,"project":project}))
            }
            "content_scan" => self.scan(id, k, None),
            "check_dependencies" => self.scan(id, k, Some(text(&a[2]))),
            "check_installed_dependencies" => self.scan(id, k, Some("")),
            "install_dependency" => self.dependency(id, k),
            "content_update" => {
                let job = text(&a[4]);
                self.active.lock().unwrap().insert(job.into());
                let r = (|| -> Result<V> {
                    let dir = self.folder(id, k)?;
                    let old = file(&dir, text(&a[2]))?;
                    let v = self.get(&format!("{MR}/version/{}", key(text(&a[3]))?))?;
                    let name = self.mr_download(
                        &dir,
                        primary(&v)?,
                        job,
                        "store_install",
                        text(&v["name"]),
                    )?;
                    if a[2] != name {
                        fs::remove_file(old)?
                    }
                    Ok(
                        json!({"ok":true,"status":"done","id":job,"new_filename":name,"filename":name}),
                    )
                })();
                self.finish_mod(job, "store_install", &r);
                r
            }
            "store_install" | "install_browsed_item" => {
                let browse = m == "install_browsed_item";
                let job = text(&a[if browse { 2 } else { 3 }]).to_owned();
                ensure!(
                    self.active.lock().unwrap().insert(job.clone()),
                    "Уже загружается"
                );
                let app = self.clone();
                let args = a.clone();
                let event = if browse {
                    "browse_download"
                } else {
                    "store_install"
                };
                self.event(event,json!({"id":job,"status":"start","stage":"Подбор версии","title":if browse{text(&a[3])}else{text(&a[2])}}));
                thread::spawn(move || {
                    let id = text(&args[0]);
                    let k = text(&args[1]);
                    let r = if browse {
                        app.folder(id, k)
                            .and_then(|dir| {
                                app.mr_download(
                                    &dir,
                                    &json!({"filename":args[3],"url":args[4]}),
                                    &job,
                                    event,
                                    text(&args[3]),
                                )
                            })
                            .map(|name| json!({"id":job,"status":"done","filename":name}))
                    } else {
                        app.install_mod(id, k, text(&args[2]), text(&args[4]), &job)
                    };
                    app.finish_mod(&job, event, &r)
                });
                Ok(ok())
            }
            _ => bail!("Запрос не найден"),
        }
    }
}
fn collect_deps(v: &V, needed: &mut HashSet<String>) {
    for dep in list(&v["dependencies"]) {
        if dep["dependency_type"] == "required"
            && let Some(id) = dep["project_id"].as_str()
        {
            needed.insert(id.to_owned());
        }
    }
}
