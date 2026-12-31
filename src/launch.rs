use anyhow::{Context, Result, ensure};
use serde_json::{Value as V, json};
use std::{
    collections::HashSet,
    fs,
    path::{Component, Path, PathBuf},
};

pub fn safe(root: &Path, rel: &str) -> Result<PathBuf> {
    ensure!(
        !rel.is_empty()
            && rel
                .split(['/', char::from(92)])
                .all(|s| !s.is_empty() && !s.ends_with(['.', ' ']) && !s.contains(':'))
            && Path::new(rel)
                .components()
                .all(|c| matches!(c, Component::Normal(_))),
        "Недопустимый путь {rel}"
    );
    Ok(root.join(rel))
}
pub fn text(v: &V) -> &str {
    v.as_str().unwrap_or("")
}
pub fn list(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub fn allowed(rules: &V, features: &V) -> bool {
    let rules = list(rules);
    let mut allow = rules.is_empty();
    for rule in rules {
        let os = &rule["os"];
        if !matches!(text(&os["name"]), "" | "windows")
            || !matches!(text(&os["arch"]), "" | "amd64" | "x86_64" | "x64")
        {
            continue;
        }
        if let Some(version) = os["version"].as_str() {
            if regex::Regex::new(version).is_ok_and(|r| !r.is_match("10.0")) {
                continue;
            }
        }
        if rule["features"].as_object().is_some_and(|map| {
            map.iter().any(|(k, v)| {
                features[k].as_bool().unwrap_or(false) != v.as_bool().unwrap_or(false)
            })
        }) {
            continue;
        }
        allow = rule["action"] != "disallow";
    }
    allow
}
pub fn coordinate(name: &str) -> Result<String> {
    let (base, ext) = name.split_once('@').unwrap_or((name, "jar"));
    let c: Vec<_> = base.split(':').collect();
    ensure!(c.len() >= 3, "Некорректная библиотека {name}");
    let classifier = c.get(3).map(|s| format!("-{s}")).unwrap_or_default();
    Ok(format!(
        "{}/{}/{}/{}-{}{}.{}",
        c[0].replace('.', "/"),
        c[1],
        c[2],
        c[1],
        c[2],
        classifier,
        ext
    ))
}
pub fn args(p: &V) -> Result<V> {
    let root = Path::new(text(&p["root"]));
    let instance = Path::new(text(&p["instance"]));
    let opt = &p["options"];
    let acc = &p["account"];
    let mc = text(&opt["mc_version"]);
    let mut id = text(&opt["version_id"]).to_string();
    let mut visited = HashSet::new();
    let mut chain = Vec::new();
    while !id.is_empty() {
        ensure!(visited.insert(id.clone()), "Циклическая зависимость {id}");
        let path = safe(root, &format!("versions/{id}/{id}.json"))?;
        let data: V =
            serde_json::from_slice(&fs::read(path).with_context(|| format!("Нет описания {id}"))?)?;
        id = text(&data["inheritsFrom"]).to_owned();
        chain.push(data);
    }
    let main = chain
        .iter()
        .find_map(|v| v["mainClass"].as_str())
        .context("Не найден главный класс")?;
    let libs = root.join("libraries");
    let mut seen = HashSet::new();
    let mut paths = Vec::new();
    let mut missing = Vec::new();
    for data in &chain {
        let mut level = HashSet::new();
        for lib in list(&data["libraries"]) {
            if !allowed(&lib["rules"], &V::Null) {
                continue;
            }
            let name = text(&lib["name"]);
            let (base, ext) = name.split_once('@').unwrap_or((name, "jar"));
            let identity = (
                base.split(':')
                    .enumerate()
                    .filter_map(|(i, x)| (i != 2).then_some(x))
                    .collect::<Vec<_>>(),
                ext,
            );
            if !name.is_empty() && seen.contains(&identity) {
                continue;
            }
            level.insert(identity);
            let path = if let Some(rel) = lib["downloads"]["artifact"]["path"].as_str() {
                safe(&libs, rel)?
            } else if lib["natives"].is_object() || name.is_empty() {
                continue;
            } else {
                safe(&libs, &coordinate(name)?)?
            };
            if path.is_file() {
                if !paths.contains(&path) {
                    paths.push(path)
                }
            } else {
                missing.push(name)
            }
        }
        seen.extend(level);
    }
    if opt["custom_client"] == true {
        let client = instance.join("client.jar");
        ensure!(
            client.is_file(),
            "В папке своей версии нет client.jar. Повторите импорт."
        );
        paths.push(client);
    } else {
        paths.push(safe(root, &format!("versions/{mc}/{mc}.jar"))?);
    }
    let cp = paths
        .iter()
        .map(|p| p.to_string_lossy().replace('/', r"\"))
        .collect::<Vec<_>>()
        .join(";");
    let natives = instance.join("natives");
    fs::create_dir_all(&natives)?;
    let server = text(&opt["quick_join_server"]).trim();
    let quick = instance.join("quickPlay/log.json");
    let mut features = opt["features"].clone();
    if !server.is_empty() {
        features["has_quick_plays_support"] = json!(true);
        features["is_quick_play_multiplayer"] = json!(true);
        fs::create_dir_all(quick.parent().unwrap())?;
    }
    let res = &opt["resolution"];
    let width = res["width"].as_u64().unwrap_or(854);
    let height = res["height"].as_u64().unwrap_or(480);
    let custom = res["width"].is_number() && res["height"].is_number();
    if custom {
        features["has_custom_resolution"] = json!(true)
    }
    let token = p["session"].as_str().unwrap_or("0");
    let legacy = if p["session"].is_string() {
        format!("token:{token}:{}", text(&acc["uuid"]).replace('-', ""))
    } else {
        "0".into()
    };
    let user_type = if p["session"].is_string() {
        "mojang"
    } else {
        "msa"
    };
    let vars = json!({"auth_player_name":acc["username"],"auth_uuid":acc["uuid"],"auth_access_token":token,
        "auth_session":legacy,"version_name":opt["version_id"],"version_type":"NexusMC","user_type":user_type,
        "user_properties":"{}","game_directory":instance,"library_directory":libs,"classpath_separator":";",
        "classpath":cp,"natives_directory":natives,"assets_root":root.join("assets"),"assets_index_name":p["index"],
        "game_assets":p["game_assets"],"launcher_name":"NexusMC","launcher_version":env!("CARGO_PKG_VERSION"),"clientid":"-","auth_xuid":"-",
        "quickPlayMultiplayer":server,"quickPlayPath":quick,"resolution_width":width,"resolution_height":height});
    let sub = |s: &str| -> String {
        let mut out = s.to_string();
        for (k, v) in vars.as_object().unwrap() {
            let key = format!("\u{24}{{{k}}}");
            if out.contains(&key) {
                out = out.replace(
                    &key,
                    &v.as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| v.to_string()),
                );
            }
        }
        out
    };
    let ram = opt["ram_mb"].as_u64().unwrap_or(4096);
    let mut jvm = vec![format!("-Xmx{ram}M"), format!("-Xms{}M", ram.min(1024))];
    for key in ["file", "stdout", "stderr", "sun.stdout", "sun.stderr"] {
        jvm.push(format!("-D{key}.encoding=UTF-8"))
    }
    if opt["smooth_game"] != false {
        jvm.extend(
            [
                "-XX:+UseG1GC",
                "-XX:+ParallelRefProcEnabled",
                "-XX:MaxGCPauseMillis=100",
            ]
            .map(String::from),
        )
    }
    let mut game = vec![];
    if chain.iter().any(|v| v["arguments"].is_object()) {
        for data in chain.iter().rev() {
            for (key, out) in [("jvm", &mut jvm), ("game", &mut game)] {
                for entry in list(&data["arguments"][key]) {
                    if let Some(s) = entry.as_str() {
                        out.push(sub(s));
                        continue;
                    }
                    if !allowed(&entry["rules"], &features)
                        || !allowed(&entry["compatibilityRules"], &features)
                    {
                        continue;
                    }
                    let value = &entry["value"];
                    if let Some(s) = value.as_str() {
                        out.push(sub(s))
                    } else {
                        out.extend(list(value).iter().filter_map(V::as_str).map(sub))
                    }
                }
            }
        }
    } else {
        let legacy = chain
            .iter()
            .find_map(|v| v["minecraftArguments"].as_str())
            .unwrap_or_default();
        game.extend(legacy.split_whitespace().map(sub));
        if custom {
            game.extend([
                "--width".into(),
                width.to_string(),
                "--height".into(),
                height.to_string(),
            ])
        }
    }
    if !server.is_empty() && !game.iter().any(|s| s == "--quickPlayMultiplayer") {
        let (host, port) = server.split_once(':').unwrap_or((server, "25565"));
        game.extend(["--server", host, "--port", port].map(String::from));
    }
    if opt["fullscreen"] == true && !game.iter().any(|s| s == "--fullscreen") {
        game.push("--fullscreen".into())
    }
    if !jvm.iter().any(|s| s.starts_with("-Djava.library.path=")) {
        jvm.push(format!("-Djava.library.path={}", natives.display()))
    }
    if !jvm.iter().any(|s| s == "-cp" || s == "-classpath") {
        jvm.extend(["-cp".into(), cp])
    }
    if chain.iter().any(|v| v["logging"].is_object()) {
        jvm.push("-Dlog4j2.formatMsgNoLookups=true".into());
        if let Some(cfg) = p["log_config"].as_str() {
            jvm.push(format!("-Dlog4j.configurationFile={cfg}"))
        }
    }
    jvm.extend(
        list(&opt["extra_jvm_args"])
            .iter()
            .filter_map(V::as_str)
            .map(str::to_owned),
    );
    for arg in &mut jvm {
        if arg.starts_with("-DignoreList=")
            && !arg[13..].split(',').any(|v| v == format!("{mc}.jar"))
        {
            arg.push_str(&format!(",{mc}.jar"))
        }
    }
    Ok(json!({"args":[jvm,main,game],"missing":missing}))
}
