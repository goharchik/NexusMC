use crate::{api::*, game, launch, version};
pub fn game_proxy(value: &str) -> Result<Option<(&str, u16)>> {
    if value.is_empty() {
        return Ok(None);
    }
    let (host, port) = value
        .rsplit_once(':')
        .context("Укажите адрес и порт SOCKS5, например 127.0.0.1:1080")?;
    ensure!(
        host.len() <= 253
            && host.split('.').all(|part| (1..=63).contains(&part.len())
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')),
        "Нужен IPv4 или домен без схемы, логина и пароля"
    );
    let port = port
        .parse::<u16>()
        .ok()
        .filter(|p| *p > 0)
        .context("Порт должен быть от 1 до 65535")?;
    Ok(Some((host, port)))
}

fn analyze_line(diag: &mut Option<V>, line: &str, lower: &str) {
    let rules = [
        (
            "outofmemoryerror: unable to create native thread",
            "Java не может создать поток. Закройте лишние процессы и проверьте свободную память.",
            false,
        ),
        (
            "outofmemoryerror",
            "Java не хватило памяти. Проверьте лимит ОЗУ сборки и свободную память Windows.",
            false,
        ),
        (
            "could not reserve enough space",
            "Java не смогла выделить память. Уменьшите лимит ОЗУ и проверьте разрядность Java.",
            false,
        ),
        (
            "unsupportedclassversion",
            "Класс требует более новой Java. Сверьте требования мода и версии игры с выбранной Java.",
            false,
        ),
        (
            "requires version",
            "Не выполнено требование мода. Установите указанную зависимость нужной версии.",
            false,
        ),
        (
            "incompatible mods",
            "Конфликт модов. Сверьте версии модов, Minecraft и загрузчика.",
            false,
        ),
        (
            "mixin apply failed",
            "Не удалось применить изменение мода. Проверьте мод из строки ошибки и его зависимости.",
            false,
        ),
        (
            "nosuchmethoderror",
            "Метод отсутствует. Проверьте совместимость модов и библиотек.",
            false,
        ),
        (
            "glfw error 65542",
            "Нет поддержки OpenGL. Проверьте драйвер видеокарты и требования игры.",
            false,
        ),
        (
            "zipexception",
            "Ошибка чтения архива. Проверьте указанный JAR и повторно скачайте повреждённый файл.",
            true,
        ),
        (
            "could not find or load main class",
            "Не найден главный класс игры. Восстановите файлы версии.",
            true,
        ),
        (
            "classnotfoundexception",
            "Класс не найден. Проверьте зависимости модов и файлы версии.",
            true,
        ),
        (
            "noclassdeffounderror",
            "Класс недоступен. Проверьте зависимости модов и ошибки инициализации в журнале.",
            false,
        ),
        (
            "caused by:",
            "В журнале есть вложенное исключение. Точную причину определить не удалось.",
            false,
        ),
    ];
    for (i, (needle, message, repair)) in rules.iter().enumerate() {
        if lower.contains(needle) {
            if diag
                .as_ref()
                .and_then(|d| d["priority"].as_u64())
                .is_none_or(|old| old >= i as u64)
            {
                *diag = Some(
                    json!({"message":message,"suggest_repair":repair,"priority":i,"line":line.trim().chars().take(460).collect::<String>()}),
                );
            }
            break;
        }
    }
}

impl App {
    pub fn player(self: &Arc<Self>, m: &str, a: &V) -> Result<V> {
        let id = text(&a[0]);
        let log = self.log.lock().unwrap().clone();
        match m {
            "stop_game" => game::stop(
                id,
                a[1].as_u64().context("Нет номера процесса")?,
                a[2] == true,
            ),
            "open_log_console" => {
                ensure!(log.is_file(), "Сначала запустите игру");
                Command::new("powershell.exe")
                    .env("NEXUS_LOG", log)
                    .args([
                        "-NoProfile",
                        "-Command",
                        "Get-Content -LiteralPath $env:NEXUS_LOG -Encoding UTF8 -Tail 2000 -Wait",
                    ])
                    .creation_flags(0x10)
                    .spawn()?;
                Ok(ok())
            }
            "save_logs_as" => {
                ensure!(log.is_file(), "Журнал пуст");
                if let Some(p) = rfd::FileDialog::new()
                    .set_file_name("nexusmc.log")
                    .save_file()
                {
                    fs::copy(log, &p)?;
                    Ok(json!({"ok":true,"path":p}))
                } else {
                    Ok(json!({"cancelled":true}))
                }
            }
            "open_report_file" => {
                ensure!(
                    Path::new(id) == log
                        || Path::new(id)
                            .parent()
                            .is_some_and(|p| p.ends_with("crash-reports")),
                    "Нет отчёта"
                );
                open(id)
            }
            _ => {
                let active = self.active.lock().unwrap();
                ensure!(!active.contains(id), "Версия ещё устанавливается");
                let p = self.profile(id)?;
                ensure!(p["status"] == "ready", "Версия ещё не установлена");
                let s = self.snapshot();
                let acc = list(&s["accounts"]["accounts"])
                    .iter()
                    .find(|r| r["id"] == a[1])
                    .context("Выберите аккаунт")?
                    .clone();
                ensure!(
                    self.running.lock().unwrap().insert(id.to_owned()),
                    "Игра уже запущена"
                );
                drop(active);
                let app = self.clone();
                let join = a[2].clone();
                let (tx, rx) = std::sync::mpsc::channel();
                thread::spawn(move || {
                    let result = app.run_game(&p, &acc, &join, Some(tx.clone()));
                    app.running.lock().unwrap().remove(text(&p["id"]));
                    if let Err(e) = result {
                        app.event("launch_progress", json!({"done":true}));
                        let _ = tx.send(Err(e));
                    }
                });
                rx.recv()?
            }
        }
    }
    pub fn run_game(
        &self,
        p: &V,
        acc: &V,
        join: &V,
        started: Option<std::sync::mpsc::Sender<Result<V>>>,
    ) -> Result<V> {
        let id = text(&p["id"]);
        let mc = text(&p["mc_version"]);
        let session = self.ely_session(acc)?;
        let dir = self.dir(id)?;
        let mut config = self.snapshot()["config"].clone();
        for key in ["update_client", "close_on_launch", "smooth_game"] {
            if let Some(value) = p["launch_overrides"][key].as_bool() {
                config[key] = json!(value);
            }
        }
        let stage = |n: u64, msg: &str| {
            self.event(
                "launch_stage",
                json!({"version_id":id,"step":n,"message":msg}),
            )
        };
        stage(0, "Проверяем файлы");
        let v = read(safe(&self.root, &format!("versions/{mc}/{mc}.json"))?)?;
        if config["update_client"] != false {
            self.prepare(&v, p, true, vec![])?
        }
        self.event("launch_progress", json!({"done":true}));
        stage(1, "Подготавливаем Java");
        let java = if let Some(path) = p["java_path"].as_str().filter(|x| Path::new(x).is_file()) {
            PathBuf::from(path)
        } else {
            self.java(version::java_major(&v), false, id)?
        };
        let javaw = java.with_file_name("javaw.exe");
        let java = if javaw.exists() { javaw } else { java };
        let index = v["assetIndex"]["id"].as_str().unwrap_or("legacy");
        let mut assets = self.root.join("assets");
        let virtual_dir = file(&assets.join("virtual"), index)?;
        if virtual_dir.is_dir() {
            assets = virtual_dir
        } else if dir.join("resources").exists() {
            assets = dir.join("resources")
        }
        let cfg = self.root.join("assets/log_configs/nexusmc-log4j2.xml");
        write(&cfg, include_bytes!("log4j.xml"))?;
        if started.is_some()
            && session.is_none()
            && let Err(e) = self.apply_skin(p, acc)
        {
            self.event("skin_warning", json!({"message":e.to_string()}))
        }
        let mut opt = p.clone();
        opt["version_id"] = p["resolved_version_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(mc)
            .into();
        opt["resolution"] = json!({"width":p["window_width"].as_u64().or(config["default_window_width"].as_u64()),"height":p["window_height"].as_u64().or(config["default_window_height"].as_u64())});
        opt["smooth_game"] = config["smooth_game"].clone();
        if join.is_string() {
            opt["quick_join_server"] = join.clone()
        }
        opt["extra_jvm_args"] = json!(
            text(&p["extra_jvm_args"])
                .split_whitespace()
                .collect::<Vec<_>>()
        );
        let data = launch::args(
            &json!({"root":self.root,"instance":dir,"index":index,"game_assets":assets,"options":opt,"account":acc,"session":session,"log_config":cfg}),
        )?;
        let mut args = list(&data["args"][0]).to_vec();
        if session.is_some() {
            args.insert(0, json!(self.ely_agent()?));
        }
        if let Some((host, port)) = game_proxy(text(&config["game_socks5"]))? {
            args.push(json!(format!("-DsocksProxyHost={host}")));
            args.push(json!(format!("-DsocksProxyPort={port}")));
            args.push(json!("-DsocksProxyVersion=5"));
        }
        args.push(data["args"][1].clone());
        args.extend_from_slice(list(&data["args"][2]));
        let logfile = self.root.join("logs").join(format!(
            "{}-{}.log",
            id,
            chrono::Local::now().format("%Y%m%d-%H%M%S")
        ));
        let mut writer = std::io::BufWriter::new(fs::File::create(&logfile)?);
        *self.log.lock().unwrap() = logfile.clone();
        let start = Instant::now();
        let mut step = 1;
        let mut diag = None;
        let mut stopped = false;
        let code = game::start(
            &json!({"id":id,"instance":dir,"java":java,"args":args}),
            |msg| {
                if msg["stopped"] == true {
                    stopped = true;
                }
                if let Some(pid) = msg["pid"].as_u64() {
                    step = 2;
                    stage(2, "Запускаем клиент");
                    self.event("game_started", json!({"pid":pid,"version_id":id,"name":p["name"],"username":acc["username"]}));
                    if let Some(tx) = &started {
                        let _ = self.edit(id, json!({"last_played":now()}));
                        let _ = tx.send(Ok(ok()));
                    }
                }
                let mut lines = vec![];
                for raw in list(&msg["lines"]) {
                    let filtered;
                    let line = if let Some(token) = session.as_deref() {
                        filtered = text(raw).replace(token, "[Ely.by]");
                        filtered.as_str()
                    } else {
                        text(raw)
                    };
                    let _ = writeln!(writer, "{line}");
                    let lower = line.to_lowercase();
                    let level = if lower.contains("error") || lower.contains("exception") {
                        "error"
                    } else if lower.contains("warn") {
                        "warn"
                    } else {
                        "info"
                    };
                    lines.push(json!({"line":line,"level":level}));
                    if step < 3
                        && [
                            "lwjgl",
                            "backend library",
                            "setting user",
                            "loading minecraft",
                        ]
                        .iter()
                        .any(|k| lower.contains(k))
                    {
                        step = 3;
                        stage(3, "Инициализация графики")
                    }
                    if step < 4
                        && [
                            "reloading resourcemanager",
                            "reloading resource manager",
                            "openal initialized",
                            "created:",
                        ]
                        .iter()
                        .any(|k| lower.contains(k))
                    {
                        step = 4;
                        stage(4, "Загрузка текстур и звуков")
                    }
                    if step < 5
                        && [
                            "atlas",
                            "sound engine started",
                            "sound system started",
                            "narrator library",
                            "minecraft started",
                        ]
                        .iter()
                        .any(|k| lower.contains(k))
                    {
                        step = 5;
                        stage(5, "Клиент запущен");
                        self.event("game_window", json!({"version_id":id}));
                        if config["close_on_launch"] == true {
                            self.send(json!({"minimized":true}))
                        }
                    }
                    if !lower.contains("[chat]") && !lower.contains("/info]") {
                        analyze_line(&mut diag, line, &lower);
                    }
                }
                if !lines.is_empty() {
                    let _ = writer.flush();
                    self.event("log_lines", json!({"lines":lines,"version_id":id}))
                }
            },
        )?;
        self.event("game_exit", json!({"code":code,"version_id":id}));
        if config["close_on_launch"] == true {
            self.send(json!({"minimized":false}))
        }
        let elapsed = start.elapsed().as_secs();
        if !stopped && (code != 0 || elapsed < 5) {
            let report = fs::read_dir(dir.join("crash-reports"))
                .into_iter()
                .flatten()
                .flatten()
                .filter(|f| {
                    f.metadata()
                        .and_then(|m| m.modified())
                        .is_ok_and(|t| t.elapsed().is_ok_and(|d| d.as_secs() <= elapsed + 2))
                })
                .max_by_key(|f| f.file_name())
                .map(|f| f.path());
            if let Some(path) = &report {
                use std::io::Read;
                if let Ok(file) = fs::File::open(path) {
                    let mut buf = Vec::new();
                    if file.take(262144).read_to_end(&mut buf).is_ok() {
                        for line in String::from_utf8_lossy(&buf).lines().take(500) {
                            analyze_line(&mut diag, line, &line.to_lowercase());
                        }
                    }
                }
            }
            self.event("game_crash",json!({"version_id":id,"code":code,"elapsed":elapsed,"quick_exit":elapsed<5,"diagnosis":diag,"log_path":logfile,"crash_report_path":report}));
        }
        Ok(code)
    }
}

#[test]
fn proxy_endpoint_validation() {
    assert_eq!(game_proxy("").unwrap(), None);
    assert_eq!(
        game_proxy("127.0.0.1:1080").unwrap(),
        Some(("127.0.0.1", 1080))
    );
    for bad in [
        "server:0",
        "server:65536",
        "a:b@host:80",
        "host",
        "-Dtest:80",
    ] {
        assert!(game_proxy(bad).is_err());
    }
}

#[test]
fn specific_cause_wins() {
    let mut result = None;
    for line in [
        "Caused by: java.lang.UnsupportedClassVersionError",
        "ClassNotFoundException",
    ] {
        analyze_line(&mut result, line, &line.to_lowercase());
    }
    let cause = result.unwrap();
    assert!(text(&cause["line"]).contains("UnsupportedClassVersionError"));
    assert_eq!(cause["suggest_repair"], false);
}
