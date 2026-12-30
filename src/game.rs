use anyhow::{Context, Result, ensure};
use serde_json::{Value as V, json};
use std::{
    io::{BufRead, BufReader, Read},
    os::windows::process::CommandExt,
    process::{Command, Stdio},
    sync::{Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

struct Running {
    pid: u32,
    stop: mpsc::Sender<()>,
}
type Games = std::collections::HashMap<String, Running>;
static GAMES: std::sync::LazyLock<Mutex<Games>> =
    std::sync::LazyLock::new(|| Mutex::new(Games::new()));
struct Registration(String);
impl Drop for Registration {
    fn drop(&mut self) {
        GAMES.lock().unwrap().remove(&self.0);
    }
}

#[link(name = "user32")]
unsafe extern "system" {
    fn EnumWindows(callback: unsafe extern "system" fn(isize, isize) -> i32, data: isize) -> i32;
    fn GetWindowThreadProcessId(hwnd: isize, pid: *mut u32) -> u32;
    fn IsWindowVisible(hwnd: isize) -> i32;
    fn PostMessageW(hwnd: isize, msg: u32, w: usize, l: isize) -> i32;
}
unsafe extern "system" fn request_close(hwnd: isize, target: isize) -> i32 {
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == target as u32 && IsWindowVisible(hwnd) != 0 {
            PostMessageW(hwnd, 0x0010, 0, 0);
        }
    }
    1
}
pub fn stop(id: &str, pid: u64, force: bool) -> Result<V> {
    let guard = GAMES.lock().unwrap();
    let game = guard.get(id).context("Игра уже завершилась")?;
    ensure!(game.pid as u64 == pid, "Сеанс уже завершён");
    if force {
        game.stop.send(())?;
    } else {
        unsafe {
            EnumWindows(request_close, game.pid as isize);
        }
    }
    Ok(json!({"ok":true}))
}
fn reader(pipe: impl Read + Send + 'static, tx: mpsc::Sender<String>) {
    thread::spawn(move || {
        for raw in BufReader::new(pipe).split(b'\n').map_while(Result::ok) {
            let text = String::from_utf8_lossy(&raw);
            if tx.send(text.trim_end_matches('\r').to_owned()).is_err() {
                break;
            }
        }
    });
}
pub fn start(p: &V, mut send: impl FnMut(V)) -> Result<V> {
    let id = crate::launch::text(&p["id"]).to_owned();
    let mut slot = GAMES.lock().unwrap();
    ensure!(!slot.contains_key(&id), "Эта версия уже запущена");
    let java = p["java"].as_str().context("Не указана Java")?;
    let cwd = p["instance"].as_str().context("Отсутствует папка версии")?;
    let args = p["args"].as_array().context("Нет аргументов запуска")?;
    std::fs::create_dir_all(cwd)?;
    let mut child = Command::new(java)
        .current_dir(cwd)
        .args(args.iter().map(crate::launch::text))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(0x08000000)
        .spawn()
        .with_context(|| format!("Не удалось запустить Java ({java})"))?;
    let (stop, requests) = mpsc::channel();
    let pid = child.id();
    slot.insert(id.clone(), Running { pid, stop });
    let _registration = Registration(id);
    drop(slot);
    send(json!({"pid":pid}));
    let (tx, rx) = mpsc::channel();
    reader(child.stdout.take().unwrap(), tx.clone());
    reader(child.stderr.take().unwrap(), tx);
    let mut batch = Vec::new();
    let mut last = Instant::now();
    let status = loop {
        if requests.try_recv().is_ok() {
            if child.kill().is_ok() {
                send(json!({"stopped":true}));
            }
        }
        match rx.recv_timeout(Duration::from_millis(40)) {
            Ok(first) => {
                batch.push(first);
                batch.extend(rx.try_iter().take(199));
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => thread::sleep(Duration::from_millis(40)),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if !batch.is_empty() && (batch.len() >= 200 || last.elapsed() >= Duration::from_millis(100))
        {
            send(json!({"lines":batch}));
            batch.clear();
            last = Instant::now();
        }
        if let Some(status) = child.try_wait()? {
            break status;
        }
    };

    while let Ok(line) = rx.recv_timeout(Duration::from_millis(100)) {
        batch.push(line);
        if batch.len() >= 200 {
            send(json!({"lines":batch}));
            batch.clear();
        }
    }
    if !batch.is_empty() {
        send(json!({"lines":batch}));
    }
    Ok(json!(status.code().unwrap_or(-1)))
}
