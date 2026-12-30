use crate::launch::{allowed, list, safe, text};
use anyhow::{Context, Result, ensure};
use serde_json::{Value as V, json};
use sha1::{Digest, Sha1};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

#[derive(Default, Clone)]
pub struct Control {
    flags: Arc<Mutex<HashMap<String, String>>>,
    // All workers, including simultaneous Modrinth jobs, share one schedule.
    bandwidth: Arc<Mutex<Bandwidth>>,
}
#[derive(Default)]
struct Bandwidth {
    bytes_per_second: u64,
    next: Option<Instant>,
    revision: u64,
}
impl Control {
    pub fn set_limit(&self, bytes_per_second: u64) {
        let bytes_per_second = if bytes_per_second == 0 {
            0
        } else {
            bytes_per_second.clamp(1024, 1 << 30)
        };
        let mut b = self.bandwidth.lock().unwrap();
        if b.bytes_per_second != bytes_per_second {
            b.bytes_per_second = bytes_per_second;
            b.next = None;
            b.revision = b.revision.wrapping_add(1);
        }
    }
    pub fn read_chunk(&self, id: &str, reader: &mut impl Read, buf: &mut [u8]) -> Result<usize> {
        self.check(id)?;
        let rate = self.bandwidth.lock().unwrap().bytes_per_second;
        // Limit read-ahead to about 10 ms per worker at low speeds.
        let len = if rate == 0 {
            buf.len()
        } else {
            buf.len().min((rate / 100).max(1) as usize)
        };
        let n = reader.read(&mut buf[..len])?;
        if n == 0 {
            return Ok(0);
        }
        let (deadline, revision) = {
            let mut b = self.bandwidth.lock().unwrap();
            if b.bytes_per_second == 0 || b.bytes_per_second != rate {
                return Ok(n);
            }
            let now = Instant::now();
            let start = b.next.unwrap_or(now).max(now - Duration::from_millis(25));
            let end = start + Duration::from_secs_f64(n as f64 / b.bytes_per_second as f64);
            b.next = Some(end);
            (end, b.revision)
        };
        loop {
            self.check(id)?;
            let wait = deadline.saturating_duration_since(Instant::now());
            if wait.is_zero() || self.bandwidth.lock().unwrap().revision != revision {
                break;
            }
            thread::sleep(wait.min(Duration::from_millis(40)));
        }
        Ok(n)
    }
    pub fn finish_install(&self, id: &str) -> bool {
        self.flags.lock().unwrap().remove(id).as_deref() == Some("delete")
    }
    pub fn update(&self, p: &V) {
        let mut flags = self.flags.lock().unwrap();
        let id = text(&p["id"]);
        if flags.get(id).is_some_and(|s| s == "delete") {
            return;
        }
        if p["state"] == "clear" {
            flags.remove(id);
        } else {
            flags.insert(id.into(), text(&p["state"]).into());
        }
    }
    pub fn check(&self, id: &str) -> Result<()> {
        loop {
            let flag = self.flags.lock().unwrap().get(id).cloned();
            match flag.as_deref() {
                Some("pause") => thread::sleep(Duration::from_millis(100)),
                Some("cancel" | "delete") => anyhow::bail!("Отменено"),
                _ => return Ok(()),
            }
        }
    }
}
pub fn valid(path: &Path, info: &V) -> bool {
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    if let Some(size) = info["size"].as_u64() {
        if f.metadata().map_or(true, |m| m.len() != size) {
            return false;
        }
    }
    let mut sha = Sha1::new();
    std::io::copy(&mut f, &mut sha).is_ok() && format!("{:x}", sha.finalize()) == info["sha1"]
}
// Cache only resource objects. Code (client, libraries, natives) always gets a full hash check.
fn asset_stamp(meta: &fs::Metadata) -> Option<u64> {
    use std::os::windows::fs::MetadataExt;
    if !meta.is_file() || meta.file_attributes() & 0x400 != 0 {
        return None;
    }
    Some(meta.last_write_time())
}
pub fn plan(p: &V, control: &Control) -> Result<V> {
    let root = Path::new(text(&p["root"]));
    let mc = text(&p["mc"]);
    let mut jobs = vec![];
    let mut seen = HashSet::new();
    let mut natives = vec![];
    let fast = p["fast"] == true;
    let cache_path = root.join("cache").join(format!(
        "verified-{}.json",
        text(&p["version"]["assetIndex"]["id"])
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
    ));
    let old: HashMap<String, u64> = if fast {
        fs::read(&cache_path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    } else {
        HashMap::new()
    };
    let mut verified = HashMap::new();
    let mut hits = 0;
    let mut directories = HashSet::new();
    let mut stamps = HashMap::new();
    let mut add = |rel: String, name: &str, info: &V, stage: &str| -> Result<()> {
        control.check(text(&p["id"]))?;
        let path = safe(root, &rel)?;
        if !seen.insert(rel.clone()) {
            return Ok(());
        }
        let mut stamp = None;
        let hash = text(&info["sha1"]);
        if fast && rel.starts_with("assets/objects/") {
            // On Windows a directory listing supplies size and last-write time without opening every file.
            let folder = path.parent().unwrap();
            if directories.insert(folder.to_owned())
                && let Ok(entries) = fs::read_dir(folder)
            {
                for entry in entries.flatten() {
                    if let Ok(meta) = entry.metadata()
                        && let Some(t) = asset_stamp(&meta)
                    {
                        stamps.insert(
                            entry.file_name().to_string_lossy().into_owned(),
                            (meta.len(), t),
                        );
                    }
                }
            }
            if let Some(&(size, t)) = stamps.get(hash)
                && info["size"].as_u64() == Some(size)
            {
                if old.get(hash) == Some(&t) {
                    hits += 1;
                    verified.insert(hash.to_owned(), t);
                    return Ok(());
                }
                stamp = Some(t);
            }
        }
        if !valid(&path, info) {
            let label = if name.is_empty() {
                path.file_name().unwrap().to_string_lossy().to_string()
            } else {
                name.to_string()
            };
            jobs.push(json!({"path":rel,"name":label,"url":info["url"],"size":info["size"],"sha1":info["sha1"],"stage":stage}));
        } else if let Some(t) = stamp {
            verified.insert(hash.to_owned(), t);
        }
        Ok(())
    };
    let v = &p["version"];
    add(
        format!("versions/{mc}/{mc}.jar"),
        "",
        &v["downloads"]["client"],
        "Клиент Minecraft",
    )?;
    for lib in list(&v["libraries"]) {
        if !allowed(&lib["rules"], &V::Null) {
            continue;
        }
        let dl = &lib["downloads"];
        let key = text(&lib["natives"]["windows"]).replace("\u{24}{arch}", "64");
        for (native, info) in [
            (false, &dl["artifact"]),
            (true, &dl["classifiers"][key.as_str()]),
        ] {
            if text(&info["url"]).is_empty() {
                continue;
            }
            let rel = format!("libraries/{}", text(&info["path"]));
            add(rel.clone(), "", info, "Библиотеки")?;
            if native {
                natives.push(json!([rel, lib["extract"]]))
            }
        }
    }
    if let Some(index) = v["assetIndex"]["id"].as_str() {
        let path = safe(root, &format!("assets/indexes/{index}.json"))?;
        let loaded;
        let data = if p["index"].is_object() {
            &p["index"]
        } else {
            loaded = serde_json::from_slice::<V>(&fs::read(path)?)?;
            &loaded
        };
        if let Some(objects) = data["objects"].as_object() {
            for (name, o) in objects {
                let h = text(&o["hash"]);
                ensure!(
                    h.len() == 40 && h.bytes().all(|c| c.is_ascii_hexdigit()),
                    "Неверный индекс ресурсов"
                );
                let tail = format!("{}/{h}", &h[..2]);
                add(
                    format!("assets/objects/{tail}"),
                    name,
                    &json!({"url":format!("https://resources.download.minecraft.net/{tail}"),"sha1":h,"size":o["size"]}),
                    "Ресурсы",
                )?;
            }
        }
    }
    if fast
        && old != verified
        && let Ok(bytes) = serde_json::to_vec(&verified)
    {
        let _ = crate::api::write(&cache_path, &bytes);
    }
    Ok(json!({"jobs":jobs,"natives":natives,"cached_assets":hits}))
}
fn fetch(
    agent: &ureq::Agent,
    job: &V,
    path: &Path,
    control: &Control,
    id: &str,
    mut tick: impl FnMut(u64),
) -> Result<u64> {
    let url = text(&job["url"]);
    ensure!(
        url.starts_with("https://") || (cfg!(test) && url.starts_with("http://127.0.0.1:")),
        "Ожидался HTTPS"
    );
    let mut response = agent.get(url).call()?;
    let mut reader = response.body_mut().as_reader();
    let mut sha = Sha1::new();
    let mut out = File::create(path)?;
    let mut buf = [0u8; 65536];
    let mut done = 0;
    loop {
        let n = control.read_chunk(id, &mut reader, &mut buf)?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n])?;
        sha.update(&buf[..n]);
        done += n as u64;
        tick(done);
    }
    out.flush()?;
    if let Some(size) = job["size"].as_u64() {
        ensure!(done == size, "Неполный файл")
    }
    if !list(&job["checksums"]).is_empty() {
        let digest = format!("{:x}", sha.clone().finalize());
        ensure!(
            list(&job["checksums"]).iter().any(|h| h == &digest),
            "Контрольная сумма библиотеки не совпала"
        );
    }
    if let Some(hash) = job["sha1"].as_str() {
        ensure!(
            format!("{:x}", sha.finalize()) == hash,
            "Ошибка проверки SHA-1"
        )
    }
    Ok(done)
}
pub fn install(p: &V, control: &Control, send: impl Fn(V) + Sync) -> Result<V> {
    let jobs = list(&p["jobs"]);
    let id = text(&p["id"]);
    let root = Path::new(text(&p["root"]));
    ensure!(
        id.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'),
        "Неверный ID версии"
    );
    let agent = ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .timeout_connect(Some(Duration::from_secs(12)))
        .timeout_recv_response(Some(Duration::from_secs(40)))
        .timeout_per_read(Some(Duration::from_secs(40)))
        .build()
        .new_agent();
    let next = AtomicUsize::new(0);
    let status = Mutex::new((0u64, Instant::now() - Duration::from_secs(1), None));
    thread::scope(|scope| {
        for worker in 0..p["threads"].as_u64().unwrap_or(4).clamp(1, 8) as usize {
            let run = |worker: usize| -> Result<()> {
                loop {
                    control.check(id)?;
                    if status.lock().unwrap().2.is_some() {
                        break;
                    }
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(job) = jobs.get(i) else { break };
                    let dest = safe(root, text(&job["path"]))?;
                    fs::create_dir_all(dest.parent().unwrap())?;
                    let tmp = dest.with_extension(format!(
                        "part.{}.{}.{}",
                        std::process::id(),
                        id,
                        worker
                    ));
                    let mut counted = 0;
                    let mut tick = |n: u64| {
                        let mut st = status.lock().unwrap();
                        st.0 = st.0 - counted + n;
                        counted = n;
                        if st.1.elapsed() >= Duration::from_millis(180) {
                            st.1 = Instant::now();
                            send(json!({"bytes":st.0,"file":job["name"],"stage":job["stage"]}));
                        }
                    };
                    let mut result = Ok(0);
                    let mut source = job.clone();
                    for attempt in 0..2 {
                        if attempt == 1 && job["fallback"].is_string() {
                            source["url"] = job["fallback"].clone()
                        }
                        control.check(id)?;
                        tick(0);
                        result = fetch(&agent, &source, &tmp, control, id, &mut tick);
                        if result.is_ok() {
                            break;
                        }
                        let _ = fs::remove_file(&tmp);
                    }
                    result.with_context(|| format!("Не удалось скачать {}", text(&job["name"])))?;
                    fs::rename(&tmp, &dest).or_else(|e| {
                        if valid(&dest, job) {
                            fs::remove_file(&tmp)
                        } else {
                            Err(e)
                        }
                    })?;
                }
                Ok(())
            };
            let status = &status;
            scope.spawn(move || {
                if let Err(e) = run(worker) {
                    status.lock().unwrap().2 = Some(e)
                }
            });
        }
    });
    let (bytes, _, error) = status.into_inner().unwrap();
    if let Some(e) = error {
        return Err(e);
    }
    Ok(json!({"bytes":bytes}))
}
