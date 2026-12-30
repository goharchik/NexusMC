use super::*;
use std::{fs, io::Read, net::TcpListener, path::PathBuf};
struct Scratch(PathBuf);
impl Scratch {
    fn new(name: &str) -> Result<Self> {
        let dir = std::env::temp_dir().join(format!(
            "nexus-{}-{name}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_nanos()
        ));
        fs::create_dir(&dir)?;
        Ok(Self(dir))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn archive_worlds() -> Result<()> {
    let t = Scratch::new("worlds")?;
    let world = t.0.join("saves/Мой мир");
    fs::create_dir_all(&world)?;
    fs::write(world.join("level.dat"), "contents")?;
    fs::write(world.join("session.lock"), "lock")?;
    let req = json!({"root":t.0,"instance":t.0,"name":"save.zip"});
    assert_eq!(files::backup(&req)?["files"], 1);
    let mut zip = zip::ZipArchive::new(fs::File::open(t.0.join("backups/save.zip"))?)?;
    assert_eq!(zip.len(), 1);
    let mut contents = String::new();
    zip.by_name("saves/Мой мир/level.dat")?
        .read_to_string(&mut contents)?;
    assert_eq!(contents, "contents");
    assert!(files::backup(&req).is_err());
    Ok(())
}

#[test]
fn verify_transfer_and_cache() -> Result<()> {
    let t = Scratch::new("transfer")?;
    let server = TcpListener::bind("127.0.0.1:0")?;
    let url = format!("http://{}/file", server.local_addr()?);
    let handle = thread::spawn(move || {
        for payload in ["bad", "abc"] {
            let (mut socket, _) = server.accept().unwrap();
            let mut buf = [0; 2000];
            let _ = socket.read(&mut buf);
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\n{payload}"
            )
            .unwrap();
        }
    });
    let flags = downloads::Control::default();
    let mut p = json!({"root":t.0,"mc":"test","id":"v1","version":{"downloads":{"client":{
        "sha1":"a9993e364706816aba3e25717850c26c9cd0d89d","size":3,"url":url
    }}}});
    p["jobs"] = downloads::plan(&p, &flags)?["jobs"].take();
    assert_eq!(downloads::install(&p, &flags, |_| {})?["bytes"], 3);
    handle.join().unwrap();
    assert_eq!(fs::read(t.0.join("versions/test/test.jar"))?, b"abc");
    assert_eq!(downloads::plan(&p, &flags)?["jobs"], json!([]));
    Ok(())
}
#[test]
fn pause_cancel_and_paths() -> Result<()> {
    for name in ["../bad", "D:/root", "foo/../bad", "x:y"] {
        assert!(launch::safe(Path::new("test"), name).is_err())
    }
    let flags = downloads::Control::default();
    flags.update(&json!({"id":"test","state":"pause"}));
    let ctl = flags.clone();
    let worker = thread::spawn(move || downloads::plan(&json!({"id":"test","mc":"test"}), &ctl));
    thread::sleep(Duration::from_millis(150));
    assert!(!worker.is_finished());
    flags.update(&json!({"id":"test","state":"cancel"}));
    assert!(worker.join().unwrap().is_err());
    Ok(())
}

#[test]
#[ignore = "Uses installed version manifests read-only"]
fn local_profiles() -> Result<()> {
    let t = Scratch::new("launch")?;
    let root = PathBuf::from(std::env::var("USERPROFILE")?).join(".nexusmc");
    let mut count = 0;
    for dir in fs::read_dir(root.join("versions"))? {
        let dir = dir?;
        let name = dir.file_name().to_string_lossy().to_string();
        let path = dir.path().join(format!("{name}.json"));
        if !path.is_file() {
            continue;
        }
        let v: V = serde_json::from_slice(&fs::read(path)?)?;
        let mc = v["inheritsFrom"].as_str().unwrap_or(&name);
        let req = json!({"root":root,"instance":t.0,"options":{"mc_version":mc,"version_id":name,
            "ram_mb":2048,"resolution":{"width":1280,"height":720},"quick_join_server":"localhost"},
            "account":{"username":"Test","uuid":"test"},"game_assets":t.0,"index":"test"});
        let result = launch::args(&req)?;
        let args = &result["args"];
        assert_eq!(args[1], v["mainClass"]);
        assert!(
            args[0]
                .as_array()
                .unwrap()
                .iter()
                .any(|a| a == "-cp" || a == "-classpath")
        );
        assert!(
            !args.to_string().contains("\u{24}{"),
            "Unexpanded argument for {name}"
        );
        count += 1;
    }
    println!("Checked {count} local profiles");
    assert!(count > 0);
    Ok(())
}

#[test]
#[ignore = "Requires java.exe on PATH"]
fn java_process() -> Result<()> {
    let dir = Scratch::new("jdk")?;
    let events = std::cell::RefCell::new(Vec::new());
    let exit = game::start(
        &json!({"instance": dir.0, "java":"java.exe","args":["-version"]}),
        |msg| events.borrow_mut().push(msg),
    )?;
    assert_eq!(exit, 0);
    let events = events.into_inner();
    assert!(events[0]["pid"].is_number());
    assert!(
        events
            .iter()
            .any(|e| e["lines"].to_string().contains("version"))
    );
    Ok(())
}

#[test]
#[ignore = "Starts locally installed vanilla client in a separate persistent game directory"]
fn run_local_minecraft() -> Result<()> {
    use tao::platform::windows::EventLoopBuilderExtWindows;
    let events = EventLoopBuilder::<V>::with_user_event()
        .with_any_thread(true)
        .build();
    let app = api::App::new(events.create_proxy())?;
    let scratch = app.root.join("diagnostics").join(api::uid());
    fs::create_dir_all(&scratch)?;
    let mc = std::env::var("NEXUS_TEST_MC").unwrap_or("1.21.11".into());
    let p = json!({"id":"verify-client","mc_version":mc,"loader":"vanilla","ram_mb":2048,"window_width":854,"window_height":480});
    {
        let mut s = app.state.lock().unwrap();
        s["config"] = json!({"game_dir_root":scratch,"update_client":true});
        s["versions"] = json!([p]);
    }
    let code = app.run_game(
        &p,
        &json!({"username":"NexusTest","uuid":"10fbdace-beab-4b3b-8ed1-57d742716b01"}),
        &V::Null,
        None,
    )?;
    assert_eq!(code, 0);
    Ok(())
}

use std::path::Path;

#[test]
fn mod_set_roundtrip() -> Result<()> {
    let dir = Scratch::new("mods")?;
    let d = &dir.0;
    fs::write(d.join("a.jar"), "a")?;
    fs::write(d.join("б.jar.disabled"), "b")?;
    fs::write(d.join("old.jar"), "old")?;
    let saved = library::mod_snapshot(d)?;
    fs::rename(d.join("a.jar"), d.join("a.jar.disabled"))?;
    fs::rename(d.join("б.jar.disabled"), d.join("б.jar"))?;
    fs::remove_file(d.join("old.jar"))?;
    fs::write(d.join("new.jar"), "new")?;
    let r = library::apply_mod_set(d, &saved)?;
    assert_eq!(r["changed"], 2);
    assert_eq!(r["missing"], 1);
    assert_eq!(fs::read(d.join("a.jar"))?, b"a");
    assert_eq!(fs::read(d.join("б.jar.disabled"))?, b"b");
    assert!(d.join("new.jar").is_file());
    assert_eq!(library::apply_mod_set(d, &saved)?["changed"], 0);
    fs::write(d.join("a.jar.disabled"), "duplicate")?;
    assert!(library::apply_mod_set(d, &saved).is_err());
    assert_eq!(fs::read(d.join("a.jar.disabled"))?, b"duplicate");
    Ok(())
}

#[test]
fn asset_cache_invalidation() -> Result<()> {
    let t = Scratch::new("asset-check")?;
    let hash = "a9993e364706816aba3e25717850c26c9cd0d89d";
    let dir = t.0.join("assets/objects/a9");
    fs::create_dir_all(&dir)?;
    let path = dir.join(hash);
    fs::write(&path, "abc")?;
    let p = json!({"root":t.0,"id":"test","mc":"test","fast":true,"version":{"assetIndex":{"id":"1"}},"index":{"objects":{"sound":{"hash":hash,"size":3}}}});
    let flags = downloads::Control::default();
    let run = || downloads::plan(&p, &flags);
    assert_eq!(run()?["cached_assets"], 0);
    assert_eq!(run()?["cached_assets"], 1);
    fs::write(&path, "bad")?;
    fs::File::options()
        .write(true)
        .open(&path)?
        .set_modified(std::time::SystemTime::UNIX_EPOCH)?;
    assert_eq!(run()?["jobs"].as_array().unwrap().len(), 2);
    fs::remove_file(path)?;
    assert_eq!(run()?["jobs"].as_array().unwrap().len(), 2);
    Ok(())
}
#[test]
#[ignore = "Uses installed Minecraft 1.21.11 files"]
fn measure_launch_check() -> Result<()> {
    let root = std::env::home_dir().unwrap().join(".nexusmc");
    let v = api::read(root.join("versions/1.21.11/1.21.11.json"))?;
    let mut previous = None;
    for fast in [false, true, true] {
        let now = std::time::Instant::now();
        let data = downloads::plan(
            &json!({"root":root,"version":v,"mc":"1.21.11","fast":fast}),
            &Default::default(),
        )?;
        println!(
            "fast {fast} elapsed {:?} hits {} missing {}",
            now.elapsed(),
            data["cached_assets"],
            data["jobs"].as_array().unwrap().len()
        );
        if let Some(old) = previous {
            assert_eq!(data["jobs"], old)
        }
        previous = Some(data["jobs"].clone());
    }
    Ok(())
}

#[test]
fn forge_suffix_lookup() -> Result<()> {
    let versions = vec!["11.15.1.2318-1.8.9".to_string(), "11.15.1.1875".to_string()];
    assert_eq!(
        loaders::forge_version("1.8.9", "11.15.1.2318", &versions)?,
        "1.8.9-11.15.1.2318-1.8.9"
    );
    assert_eq!(
        loaders::forge_version("1.8.9", "11.15.1.1875", &versions)?,
        "1.8.9-11.15.1.1875"
    );
    assert!(loaders::forge_version("1.8.9", "11.15", &versions).is_err());
    Ok(())
}
#[test]
#[ignore = "Checks online installers using isolated staging folders"]
fn loader_roundtrip() -> Result<()> {
    use tao::platform::windows::EventLoopBuilderExtWindows;
    let events = EventLoopBuilder::<V>::with_user_event()
        .with_any_thread(true)
        .build();
    let mut app = api::App::new(events.create_proxy())?;
    let old = app.root.clone();
    let scratch = Scratch::new("loaders")?;
    std::sync::Arc::get_mut(&mut app).unwrap().root = scratch.0.clone();
    for mc in ["1.8.9", "1.21.11"] {
        let dir = format!("versions/{mc}");
        fs::create_dir_all(app.root.join(&dir))?;
        for ext in ["jar", "json"] {
            let path = format!("{dir}/{mc}.{ext}");
            fs::copy(old.join(&path), app.root.join(&path))?;
        }
        let major = version::java_major(&api::read(app.root.join(format!("{dir}/{mc}.json")))?);
        let java = version::jre(&old.join(format!("runtimes/java{major}"))).unwrap();
        let (resolved, _) = app.install_optifine(mc, "opti", &java, "")?;
        println!("OptiFine: {resolved}");
        assert!(
            app.root
                .join(format!("versions/{resolved}/{resolved}.json"))
                .is_file()
        );
    }
    for mc in ["1.8.9", "1.7.10", "1.12.2", "1.20.1"] {
        let v = app.handle("get_loader_versions_for_mc", &json!([mc, "forge"]))?;
        let version = launch::text(&v["items"][0]["version"]);
        let full = format!("{mc}-{version}");
        println!("Trying Forge {full}");
        let installer = app.root.join("forge.jar");
        fs::write(&installer,app.bytes(&format!("https://maven.minecraftforge.net/net/minecraftforge/forge/{full}/forge-{full}-installer.jar"))?)?;
        let result = app.legacy_forge(mc, "forge", &installer)?;
        println!("Installed legacy or detected modern format: {result:?}");
        if mc != "1.20.1" {
            assert!(result.is_some())
        }
    }
    Ok(())
}

#[test]
fn shared_download_limit() {
    let control = downloads::Control::default();
    control.set_limit(262144);
    let start = std::time::Instant::now();
    let workers: Vec<_> = (0..4)
        .map(|i| {
            let c = control.clone();
            std::thread::spawn(move || {
                let data = vec![1u8; 65536];
                let mut reader = data.as_slice();
                let mut buf = [0u8; 65536];
                let id = i.to_string();
                while c.read_chunk(&id, &mut reader, &mut buf).unwrap() != 0 {}
                assert!(reader.is_empty());
            })
        })
        .collect();
    for w in workers {
        w.join().unwrap();
    }
    assert!(start.elapsed().as_millis() >= 950);
    let mut buf = [0; 4096];
    control.set_limit(1024);
    assert!(
        control
            .read_chunk("a", &mut &[0; 4096][..], &mut buf)
            .unwrap()
            <= 11
    );
    control.set_limit(0);
    assert_eq!(
        control
            .read_chunk("a", &mut &[0; 4096][..], &mut buf)
            .unwrap(),
        4096
    );
}

#[test]
fn separate_server_lists() -> Result<()> {
    let a = Scratch::new("realm-a")?;
    let b = Scratch::new("realm-b")?;
    let data = fastnbt::to_bytes(
        &json!({"servers":[{"name":"Тест","ip":"localhost:25565","icon":"AAAA"}]}),
    )?;
    fs::write(a.0.join("servers.dat"), &data)?;
    let saved = network::saved_servers(&a.0)?;
    assert_eq!(saved["servers"][0]["name"], "Тест");
    assert_eq!(saved["servers"][0]["icon"], "data:image/png;base64,AAAA");
    assert_eq!(network::saved_servers(&b.0)?["servers"], json!([]));
    assert_eq!(fs::read(a.0.join("servers.dat"))?, data);
    Ok(())
}
#[test]
#[ignore = "Read installed server lists without connecting"]
fn read_local_servers() -> Result<()> {
    let root = std::env::home_dir().unwrap().join(".nexusmc/instances");
    let mut n = 0;
    for dir in fs::read_dir(root)? {
        let path = dir?.path();
        if path.join("servers.dat").is_file() {
            network::saved_servers(&path)?;
            n += 1;
        }
    }
    println!("Lists read: {n}");
    Ok(())
}

#[test]
fn bundle_server_list() -> Result<()> {
    let target = Scratch::new("bundle-hosts")?;
    let m = json!({"servers":[{"name":"Тест","address":"play.example.org:25565"}]});
    crate::bundles::install_pack_servers(&target.0, &json!({}))?;
    assert!(!target.0.join("servers.dat").exists());
    crate::bundles::install_pack_servers(&target.0, &m)?;
    let list = network::saved_servers(&target.0)?;
    assert_eq!(list["servers"][0]["address"], "play.example.org:25565");
    assert_eq!(list["servers"][0]["name"], "Тест");
    assert!(crate::bundles::install_pack_servers(&target.0, &m).is_err());
    Ok(())
}

#[test]
fn remove_during_pause() {
    let control = downloads::Control::default();
    for action in ["pause", "delete", "clear", "cancel"] {
        control.update(&json!({"id":"v","state":action}));
    }
    assert!(control.check("v").is_err());
    assert!(control.finish_install("v"));
    assert!(control.check("v").is_ok());
    assert!(!control.finish_install("v"));
}

#[test]
#[ignore = "Only used as a child by independent_game_processes"]
fn session_child() {
    std::thread::sleep(Duration::from_secs(12));
}
#[test]
fn independent_game_processes() -> Result<()> {
    let dir = Scratch::new("two-games")?;
    let spawn = |id: &'static str| -> Result<_> {
        let p = json!({"id":id,"instance":dir.0,"java":std::env::current_exe()?,"args":["--exact","tests::session_child","--ignored"]});
        let (tx, rx) = std::sync::mpsc::channel();
        let task = std::thread::spawn(move || {
            game::start(&p, |msg| {
                if let Some(pid) = msg["pid"].as_u64() {
                    let _ = tx.send(pid);
                }
            })
        });
        Ok((rx.recv_timeout(Duration::from_secs(4))?, task))
    };
    let (a, t1) = spawn("test-profile-1")?;
    let (b, t2) = spawn("test-profile-2")?;
    assert_ne!(a, b);
    assert!(game::stop("test-profile-2", a, true).is_err());
    game::stop("test-profile-1", a, true)?;
    t1.join().unwrap()?;
    assert!(!t2.is_finished());
    game::stop("test-profile-2", b, true)?;
    t2.join().unwrap()?;
    assert!(game::stop("test-profile-2", b, true).is_err());
    Ok(())
}

#[test]
fn developer_client_classpath() -> Result<()> {
    let t = Scratch::new("developer")?;
    let instance = t.0.join("profile");
    let request = json!({"root":t.0,"instance":instance,"options":{"mc_version":"test","version_id":"test","custom_client":true}});
    api::write(
        &t.0.join("versions/test/test.json"),
        br#"{"mainClass":"test.Main","minecraftArguments":"--demo"}"#,
    )?;
    assert!(launch::args(&request).is_err());
    api::write(&instance.join("client.jar"), b"test")?;
    let result = launch::args(&request)?;
    let args = &result["args"][0];
    assert!(args.to_string().contains("client.jar"));
    assert!(!args.to_string().contains("test.jar"));
    Ok(())
}

#[test]
fn developer_expiry() {
    let mut session = api::DeveloperSession::default();
    assert!(!session.active());
    session.until = Some(std::time::Instant::now() + std::time::Duration::from_secs(1800));
    assert!(session.active());
    session.until = Some(std::time::Instant::now());
    assert!(!session.active());
}
