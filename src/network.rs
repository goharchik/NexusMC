use crate::api::*;
use std::net::{TcpStream, ToSocketAddrs, UdpSocket};
pub fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}
pub fn key(s: &str) -> Result<&str> {
    ensure!(
        !s.is_empty()
            && s != ".."
            && s != "."
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-+".contains(&b)),
        "Неверный идентификатор"
    );
    Ok(s)
}
impl App {
    pub fn bytes(&self, url: &str) -> Result<Vec<u8>> {
        ensure!(url.starts_with("https://"), "Требуется HTTPS");
        Ok(self
            .http
            .get(url)
            .call()?
            .body_mut()
            .with_config()
            .limit(64 << 20)
            .read_to_vec()?)
    }
    pub fn get(&self, url: &str) -> Result<V> {
        Ok(serde_json::from_slice(&self.bytes(url)?)?)
    }
    pub fn post(&self, url: &str, data: V) -> Result<V> {
        let bytes = self
            .http
            .post(url)
            .header("Content-Type", "application/json")
            .send(data.to_string())?
            .body_mut()
            .with_config()
            .limit(64 << 20)
            .read_to_vec()?;
        Ok(serde_json::from_slice(&bytes)?)
    }
    pub fn cached(&self, name: &str, url: &str, xml: bool) -> Result<V> {
        if let Some(v) = self.catalog.lock().unwrap().get(name) {
            return Ok(v.clone());
        }
        let path = self
            .root
            .join("cache")
            .join(format!("native-{}.json", key(name)?));
        let old = read(&path).ok();
        let recent = path
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| m.elapsed().ok())
            .is_some_and(|d| d.as_secs() < 1800);
        let data = if recent && old.is_some() {
            old.unwrap()
        } else {
            let fresh = if xml {
                self.bytes(url).map(|d| {
                    json!(
                        regex::Regex::new(r"<version>([^<]+)</version>")
                            .unwrap()
                            .captures_iter(&String::from_utf8_lossy(&d))
                            .map(|c| c[1].to_owned())
                            .collect::<Vec<_>>()
                    )
                })
            } else {
                self.get(url)
            };
            match fresh {
                Ok(v) => {
                    let _ = write(&path, &serde_json::to_vec(&v)?);
                    v
                }
                Err(e) => old.ok_or(e)?,
            }
        };
        self.catalog
            .lock()
            .unwrap()
            .insert(name.to_string(), data.clone());
        Ok(data)
    }
    pub fn network(&self, m: &str, a: &V) -> Result<V> {
        if m == "local_play_info" {
            let s = self.snapshot();
            let acc = &s["accounts"];
            let name = list(&acc["accounts"])
                .iter()
                .find(|r| r["id"] == acc["selected"])
                .map(|r| text(&r["username"]))
                .unwrap_or("");
            let socket = UdpSocket::bind("0.0.0.0:0")?;
            let ips = socket
                .connect("192.0.2.1:80")
                .ok()
                .and_then(|_| socket.local_addr().ok())
                .map(|x| vec![x.ip().to_string()])
                .unwrap_or_default();
            return Ok(json!({"ok":true,"username":name,"ips":ips}));
        }
        server_status(text(&a[0]))
    }
}
fn server_status(addr: &str) -> Result<V> {
    let (host, port) = addr.rsplit_once(':').unwrap_or((addr, "25565"));
    let port = port.parse::<u16>()?;
    ensure!(host.len() < 256, "Неверный адрес");
    let start = Instant::now();
    let timeout = Duration::from_secs(4);
    let mut stream = TcpStream::connect_timeout(
        &(host, port)
            .to_socket_addrs()?
            .next()
            .context("Адрес не найден")?,
        timeout,
    )?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    let mut packet = vec![0, 47];
    var(host.len(), &mut packet);
    packet.extend(host.as_bytes());
    packet.extend(port.to_be_bytes());
    packet.push(1);
    let mut buf = vec![];
    var(packet.len(), &mut buf);
    buf.extend(packet);
    buf.extend([1, 0]);
    stream.write_all(&buf)?;
    ensure!(
        num(&mut stream)? < 2097152 && num(&mut stream)? == 0,
        "Неверный ответ"
    );
    let n = num(&mut stream)?;
    ensure!(n < 2097152, "Слишком большой ответ");
    let mut data = vec![0; n];
    stream.read_exact(&mut data)?;
    let v: V = serde_json::from_slice(&data)?;
    let icon = text(&v["favicon"]);
    Ok(
        json!({"ok":true,"online":v["players"]["online"],"max":v["players"]["max"],"motd":motd(&v["description"]),"version_name":v["version"]["name"],"latency_ms":start.elapsed().as_millis(),"icon":if icon.len()<=131072 && icon.starts_with("data:image/png;base64,")&&!icon.contains('\''){icon}else{""}}),
    )
}
fn motd(v: &V) -> String {
    if let Some(items) = v.as_array() {
        return items.iter().map(motd).collect();
    }
    if let Some(s) = v.as_str() {
        return s.into();
    }
    format!(
        "{}{}",
        text(&v["text"]),
        list(&v["extra"]).iter().map(motd).collect::<String>()
    )
}
fn var(mut n: usize, b: &mut Vec<u8>) {
    while n > 127 {
        b.push(n as u8 | 128);
        n >>= 7
    }
    b.push(n as u8)
}
fn num(s: &mut TcpStream) -> Result<usize> {
    let mut n = 0;
    for i in 0..5 {
        let mut b = [0];
        s.read_exact(&mut b)?;
        n |= ((b[0] & 127) as usize) << (7 * i);
        if b[0] < 128 {
            return Ok(n);
        }
    }
    bail!("Неверное число")
}
pub fn presence(app: Arc<App>) {
    thread::spawn(move || {
        let mut pipe = None;
        loop {
            if app.snapshot()["config"]["discord_enabled"] == false {
                pipe = None;
                thread::sleep(Duration::from_secs(5));
                continue;
            }
            if pipe.is_none() {
                for i in 0..10 {
                    if let Ok(mut f) = fs::OpenOptions::new()
                        .read(true)
                        .write(true)
                        .open(format!(r"\\.\pipe\discord-ipc-{i}"))
                    {
                        if frame(&mut f, 0, json!({"v":1,"client_id":"1559141378204766288"}))
                            .is_ok()
                        {
                            pipe = Some(f);
                            break;
                        }
                    }
                }
            }
            if let Some(f) = &mut pipe {
                let details = if app.busy() {
                    "Играет в Minecraft"
                } else {
                    "Выбирает сборку"
                };
                if frame(f,1,json!({"cmd":"SET_ACTIVITY","args":{"pid":std::process::id(),"activity":{"details":details,"state":"NexusMC"}},"nonce":uid()})).is_err(){pipe=None}
            }
            thread::sleep(Duration::from_secs(15));
        }
    });
}
fn frame(f: &mut fs::File, op: u32, v: V) -> Result<()> {
    let raw = v.to_string();
    f.write_all(&op.to_le_bytes())?;
    f.write_all(&(raw.len() as u32).to_le_bytes())?;
    f.write_all(raw.as_bytes())?;
    let mut hdr = [0; 8];
    f.read_exact(&mut hdr)?;
    let n = u32::from_le_bytes(hdr[4..].try_into()?) as usize;
    ensure!(n < 1 << 20, "IPC");
    f.read_exact(&mut vec![0; n])?;
    Ok(())
}

#[test]
fn minecraft_server_status() -> Result<()> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    let address = listener.local_addr()?.to_string();
    let server = thread::spawn(move || -> Result<()> {
        let (mut client, _) = listener.accept()?;
        client.set_read_timeout(Some(Duration::from_secs(3)))?;
        let size = num(&mut client)?;
        let mut request = vec![0; size + 2];
        client.read_exact(&mut request)?;
        assert_eq!(&request[size..], &[1, 0]);
        let data = serde_json::to_vec(
            &json!({"description":{"text":"Привет","extra":[{"text":" игрок!"}]},"players":{"online":7,"max":32},"version":{"name":"1.21"},"favicon":"data:image/png;base64,AAAA"}),
        )?;
        let mut payload = vec![0];
        var(data.len(), &mut payload);
        payload.extend(data);
        let mut packet = Vec::new();
        var(payload.len(), &mut packet);
        packet.extend(payload);
        client.write_all(&packet)?;
        Ok(())
    });
    let result = server_status(&address)?;
    server.join().unwrap()?;
    assert_eq!(result["motd"], "Привет игрок!");
    assert_eq!(result["online"], 7);
    assert_eq!(result["max"], 32);
    assert_eq!(result["version_name"], "1.21");
    assert_eq!(result["icon"], "data:image/png;base64,AAAA");
    Ok(())
}

pub(crate) fn saved_servers(dir: &Path) -> Result<V> {
    let path = dir.join("servers.dat");
    if !path.try_exists()? {
        return Ok(json!({"ok":true,"servers":[]}));
    }
    let mut bytes = Vec::new();
    fs::File::open(&path)?
        .take((16 << 20) + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 16 << 20, "Список серверов больше 16 МБ");
    let data: fastnbt::Value =
        fastnbt::from_bytes(&bytes).context("Не удалось прочитать servers.dat")?;
    use fastnbt::Value::{Compound, List, String as Str};
    let Compound(root) = data else {
        bail!("Неверный формат servers.dat")
    };
    let Some(List(entries)) = root.get("servers") else {
        return Ok(json!({"ok":true,"servers":[]}));
    };
    let mut rows = Vec::new();
    for entry in entries {
        let Compound(fields) = entry else { continue };
        let Some(Str(ip)) = fields.get("ip") else {
            continue;
        };
        let ip = ip.trim();
        if ip.is_empty() || ip.len() > 255 || ip.chars().any(char::is_control) {
            continue;
        }
        let name = match fields.get("name") {
            Some(Str(s)) if !s.trim().is_empty() => s.as_str(),
            _ => ip,
        };
        let icon = match fields.get("icon") {
            Some(Str(s)) if s.len() < 131072 && !s.is_empty() => format!(
                "data:image/png;base64,{}",
                s.trim_start_matches("data:image/png;base64,")
            ),
            _ => String::new(),
        };
        rows.push(json!({"name":name,"address":ip,"icon":icon}));
    }
    Ok(json!({"ok":true,"servers":rows}))
}
