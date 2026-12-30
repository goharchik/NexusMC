use anyhow::{Context, Result, ensure};
use std::{
    env, fs,
    io::{Read, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    ptr::null_mut,
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::*,
    Graphics::Gdi::*,
    System::{LibraryLoader::GetModuleHandleW, Registry::*},
    UI::WindowsAndMessaging::*,
};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}
fn runtime() -> Option<String> {
    for (root, sub) in [
        (HKEY_CURRENT_USER, "Software"),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node"),
    ] {
        let key =
            format!(r"{sub}\Microsoft\EdgeUpdate\Clients\{{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}}");
        let mut buf = [0u16; 128];
        let mut len = 256;
        if unsafe {
            RegGetValueW(
                root,
                wide(&key).as_ptr(),
                wide("pv").as_ptr(),
                RRF_RT_REG_SZ,
                null_mut(),
                buf.as_mut_ptr().cast(),
                &mut len,
            )
        } == 0
        {
            let v = String::from_utf16_lossy(
                &buf[..buf.iter().position(|&n| n == 0).unwrap_or(buf.len())],
            );
            if v.split('.')
                .next()
                .and_then(|n| n.parse::<u32>().ok())
                .unwrap_or(0)
                > 0
            {
                return Some(v);
            }
        }
    }
    None
}
fn powershell(script: &str, path: &Path, link: Option<&Path>) -> Result<()> {
    let mut cmd = Command::new(
        env::var_os("SystemRoot")
            .map(PathBuf::from)
            .context("Windows")?
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
    );
    cmd.creation_flags(0x08000000)
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("NEXUS_TARGET", path)
        .env_remove("NEXUS_TEST_LINK");
    if let Some(link) = link {
        cmd.env("NEXUS_TEST_LINK", link);
    }
    ensure!(
        cmd.status()?.success(),
        "Windows не удалось выполнить операцию"
    );
    Ok(())
}
fn shortcut(path: &Path, test: Option<&Path>) -> Result<()> {
    powershell(
        r#"$ErrorActionPreference='Stop'
    $p=$env:NEXUS_TEST_LINK
    if(!$p){$p=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'NexusMC.lnk'}
    $s=(New-Object -ComObject WScript.Shell).CreateShortcut($p)
    $s.TargetPath=$env:NEXUS_TARGET
    $s.Arguments=''
    $s.WorkingDirectory=Split-Path $env:NEXUS_TARGET
    $s.IconLocation=$env:NEXUS_TARGET+',0'
    $s.Save()"#,
        path,
        test,
    )
    .context("Не удалось создать ярлык")
}
#[derive(Clone, Copy)]
struct Transfer {
    bytes: usize,
    total: Option<usize>,
    speed: f64,
}
impl Transfer {
    fn details(&self) -> (String, String) {
        let mb = 1048576.;
        let got = self.bytes as f64 / mb;
        let rate = if self.speed <= 0. {
            "Считаем скорость…".into()
        } else if self.speed < mb {
            format!("{:.0} КБ/с", self.speed / 1024.)
        } else {
            format!("{:.1} МБ/с", self.speed / mb)
        };
        let Some(total) = self.total else {
            return (
                format!("Загружено {got:.1} МБ   ·   {rate}"),
                "Сервер не сообщил размер файла".into(),
            );
        };
        let left = total.saturating_sub(self.bytes);
        let eta = if self.speed > 0. {
            let sec = (left as f64 / self.speed).ceil() as u64;
            format!("   ·   ≈ {} мин {:02} с", sec / 60, sec % 60)
        } else {
            String::new()
        };
        (
            format!("{got:.1} из {:.1} МБ   ·   {rate}", total as f64 / mb),
            format!("Осталось {:.1} МБ{eta}", left as f64 / mb),
        )
    }
}
enum Event {
    Stage(String),
    Data(Transfer),
    Finished(Result<String>),
}
fn download(file: &Path, send: &impl Fn(String), progress: &impl Fn(Transfer)) -> Result<()> {
    let agent = ureq::Agent::config_builder()
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .provider(ureq::tls::TlsProvider::NativeTls)
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        )
        .timeout_connect(Some(Duration::from_secs(20)))
        .timeout_recv_response(Some(Duration::from_secs(40)))
        .timeout_recv_body(Some(Duration::from_secs(3600)))
        .build()
        .new_agent();
    let mut response = agent
        .get("https://go.microsoft.com/fwlink/p/?LinkId=2124701")
        .call()
        .context("Не удалось скачать WebView2 с сайта Microsoft. Проверьте подключение")?;
    let total = response
        .headers()
        .get("content-length")
        .and_then(|s| s.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
        .filter(|n| *n > 0);
    let mut stream = response.body_mut().as_reader();
    let mut out = fs::File::create_new(file)?;
    let mut buf = [0; 65536];
    let mut count = 0;
    let mut last = std::time::Instant::now();
    let mut previous = 0;
    let mut speed = 0.;
    progress(Transfer {
        bytes: 0,
        total,
        speed,
    });
    loop {
        let n = stream.read(&mut buf)?;
        if n == 0 {
            break;
        }
        count += n;
        ensure!(
            count <= 768 * 1024 * 1024,
            "Неожиданный размер загрузчика WebView2"
        );
        out.write_all(&buf[..n])?;
        let dt = last.elapsed().as_secs_f64();
        if dt >= 0.25 {
            let rate = (count - previous) as f64 / dt;
            speed = if speed == 0. {
                rate
            } else {
                speed * 0.65 + rate * 0.35
            };
            previous = count;
            last = std::time::Instant::now();
            progress(Transfer {
                bytes: count,
                total,
                speed,
            });
        }
    }
    ensure!(
        count > 0 && total.is_none_or(|t| t == count),
        "Загрузка WebView2 прервалась. Повторите установку."
    );
    drop(out);
    send("2 / 4     Проверяем цифровую подпись Microsoft".into());
    powershell(r#"$s=Get-AuthenticodeSignature -LiteralPath $env:NEXUS_TARGET
    if($s.Status -ne 'Valid' -or $s.SignerCertificate.GetNameInfo('SimpleName',$false) -ne 'Microsoft Corporation'){exit 1}"#,file,None).context("Подпись Microsoft не подтверждена. Установка остановлена")?;
    send("2 / 4     Microsoft устанавливает WebView2. Дождитесь окончания…".into());
    let status = Command::new(file).args(["/silent", "/install"]).status()?;
    ensure!(
        runtime().is_some(),
        "WebView2 не обнаружен после установки. Код {status}. Перезапустите установщик."
    );
    Ok(())
}
fn install(
    dst: &Path,
    test: bool,
    send: impl Fn(String),
    progress: impl Fn(Transfer),
) -> Result<String> {
    send("1 / 4     Проверяем Windows и папку установки".into());
    let folder = dst.parent().context("Папка установки")?;
    fs::create_dir_all(folder)?;
    let src = env::current_exe()?;
    let same = src == dst;
    let tmp = folder.join(format!("{}.exe", crate::api::uid()));
    let result = (|| -> Result<String> {
        if !same {
            fs::copy(&src, &tmp).context(
                "Не удалось скопировать NexusMC. Проверьте место на диске и права доступа",
            )?;
        }
        let found = runtime();
        if let Some(v) = &found {
            send(format!("2 / 4     WebView2 {v} уже установлен"))
        } else {
            ensure!(!test, "Нет WebView2");
            send("2 / 4     Подключаемся к Microsoft".into());
            let bootstrap = folder.join(format!("{}.exe", crate::api::uid()));
            let result = download(&bootstrap, &send, &progress);
            let _ = fs::remove_file(bootstrap);
            result?;
        }
        send("3 / 4     Проверяем запуск NexusMC и интерфейс WebView2".into());
        let status = Command::new(if same { dst } else { &tmp })
            .arg("--self-test")
            .creation_flags(0x08000000)
            .status()?;
        ensure!(
            status.success(),
            "Проверка интерфейса не прошла ({status}). Восстановите Microsoft Edge WebView2 Runtime в настройках Windows."
        );
        send("4 / 4     Сохраняем NexusMC".into());
        if !same {
            fs::rename(&tmp, dst)
                .context("Закройте установленный NexusMC и повторите установку")?;
        }
        Ok(format!(
            "WebView2 {} · Проверка запуска пройдена",
            if found.is_some() {
                "уже установлен"
            } else {
                "установлен"
            }
        ))
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

const WIDTH: i32 = 824;
const HEIGHT: i32 = 520;
const ACCENT: u32 = 0xff9859;
const INK: u32 = 0xfafaff;
const DIM: u32 = 0xc4c9d6;
#[derive(Default)]
struct Screen {
    update: bool,
    runtime: Option<String>,
    backdrop: Vec<u8>,
    path: String,
    message: String,
    stage: usize,
    transfer: Option<Transfer>,
    done: bool,
    failed: bool,
    checks: [bool; 3],
    hover: usize,
    focus: usize,
    pressed: usize,
}
fn backdrop() -> Result<Vec<u8>> {
    use image::imageops::{FilterType, blur, resize};
    let img = image::load_from_memory(include_bytes!("../web/art/image2.jpg"))?
        .resize_to_fill(WIDTH as u32, HEIGHT as u32, FilterType::Triangle)
        .into_rgb8();
    let soft = resize(
        &blur(&resize(&img, 95, 60, FilterType::Triangle), 4.),
        WIDTH as u32,
        HEIGHT as u32,
        FilterType::Triangle,
    );
    let mut pixels = Vec::with_capacity((WIDTH * HEIGHT * 4) as usize);
    for (x, y, _) in img.enumerate_pixels() {
        let u = x as f32 / WIDTH as f32;
        let v = y as f32 / HEIGHT as f32;
        let amt = if x < 296 {
            0.96 - 0.58 * (1. - v * 4.).max(0.) - 0.86 * ((v - 0.54) / 0.46).max(0.).powf(1.2)
        } else {
            0.11 + 0.12 * (1. - v) + 0.06 * u
        };
        let rgb = if x < 296 {
            img.get_pixel(x + 244, y)
        } else {
            soft.get_pixel(x, y)
        };
        for c in [2, 1, 0] {
            let value = rgb[c] as f32 * amt + [14., 16., 27.][c] * (1. - amt);
            pixels.push(if x == 296 {
                (value + 35.) as u8
            } else {
                value as u8
            });
        }
        pixels.push(255);
    }
    Ok(pixels)
}
fn rect(x: i32, y: i32, w: i32, h: i32) -> RECT {
    RECT {
        left: x,
        top: y,
        right: x + w,
        bottom: y + h,
    }
}
fn rgb(c: u32) -> u32 {
    (c & 255) << 16 | c & 0xff00 | c >> 16
}
fn panel(dc: HDC, r: RECT, color: u32, border: u32, radius: i32) {
    unsafe {
        let b = CreateSolidBrush(rgb(color));
        let pen = CreatePen(PS_SOLID, 1, rgb(border));
        let old = SelectObject(dc, b);
        let oldpen = SelectObject(dc, pen);
        RoundRect(dc, r.left, r.top, r.right, r.bottom, radius, radius);
        SelectObject(dc, oldpen);
        SelectObject(dc, old);
        DeleteObject(b);
        DeleteObject(pen);
    }
}
fn text_at(dc: HDC, mut r: RECT, s: &str, size: i32, weight: i32, color: u32, center: bool) {
    unsafe {
        let f = CreateFontW(
            -size,
            0,
            0,
            0,
            weight,
            0,
            0,
            0,
            1,
            0,
            0,
            5,
            0,
            wide("Segoe UI").as_ptr(),
        );
        let old = SelectObject(dc, f);
        SetTextColor(dc, rgb(color));
        SetBkMode(dc, TRANSPARENT as i32);
        let flags = DT_NOPREFIX
            | if center {
                DT_CENTER | DT_VCENTER | DT_SINGLELINE
            } else {
                DT_WORDBREAK | DT_END_ELLIPSIS
            };
        DrawTextW(dc, wide(s).as_mut_ptr(), -1, &mut r, flags);
        SelectObject(dc, old);
        DeleteObject(f);
    }
}
impl Screen {
    fn busy(&self) -> bool {
        self.stage != 0 && !self.done && !self.failed
    }
    fn controls(&self) -> Vec<(usize, RECT)> {
        let mut v = vec![];
        if !self.busy() {
            if self.done {
                for i in 0..3 {
                    v.push((3 + i, rect(336, 201 + 63 * i as i32, 448, 54)))
                }
            } else {
                v.push((8, rect(668, 308, 105, 40)))
            }
            v.extend([
                (1, rect(558, 428, 226, 52)),
                (2, rect(336, 428, 105, 52)),
                (7, rect(772, 14, 36, 33)),
            ]);
        }
        v.push((6, rect(730, 14, 36, 33)));
        v
    }
    fn hit(&self, l: LPARAM) -> usize {
        let (x, y) = (l as i16 as i32, (l >> 16) as i16 as i32);
        self.controls()
            .into_iter()
            .find(|(_, r)| x >= r.left && x < r.right && y >= r.top && y < r.bottom)
            .map_or(0, |p| p.0)
    }
    fn paint(&self, dc: HDC) {
        unsafe {
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = WIDTH;
            info.bmiHeader.biHeight = -HEIGHT;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            SetDIBitsToDevice(
                dc,
                0,
                0,
                WIDTH as _,
                HEIGHT as _,
                0,
                0,
                0,
                HEIGHT as _,
                self.backdrop.as_ptr().cast(),
                &info,
                DIB_RGB_COLORS,
            );
        }
        let line = |x, y, w, h, s: &str, size, weight, color| {
            text_at(dc, rect(x, y, w, h), s, size, weight, color, false)
        };
        panel(dc, rect(26, 26, 40, 40), ACCENT, 0xffbb87, 18);
        text_at(dc, rect(26, 25, 40, 40), "N", 24, 900, 0x211713, true);
        line(78, 30, 190, 40, "NexusMC", 23, 750, INK);
        line(28, 424, 240, 40, "NexusMC", 32, 750, INK);
        line(30, 468, 242, 28, &crate::updates::label(), 15, 500, DIM);
        let x = 336;
        let green = 0x75e2af;
        let step = if self.done {
            3
        } else if self.busy() {
            2
        } else {
            1
        };
        for i in 0..3 {
            let c = if i < step {
                if self.done { green } else { ACCENT }
            } else {
                0x565762
            };
            panel(dc, rect(x + 42 * i, 50, 35, 5), c, c, 5);
        }
        let title = if self.done {
            "Всё готово!"
        } else if self.failed {
            "Ошибка установки"
        } else if self.busy() {
            "Устанавливаем NexusMC"
        } else if self.update {
            "Обновление NexusMC"
        } else {
            "Установка NexusMC"
        };
        line(x, 77, 460, 51, title, 31, 700, INK);
        if self.done {
            line(
                x,
                132,
                448,
                65,
                "Лаунчер установлен и прошёл проверку запуска. Выберите, что сделать дальше.",
                17,
                400,
                DIM,
            );
        } else if self.busy() {
            line(x, 132, 452, 65, &self.message, 17, 400, DIM);
            for (i, s) in [
                "Папка и файлы",
                "Microsoft WebView2",
                "Проверка запуска",
                "Сохранение лаунчера",
            ]
            .iter()
            .enumerate()
            {
                let y = 207 + i as i32 * 44;
                let active = i + 1 == self.stage;
                let c = if i < self.stage {
                    if active { ACCENT } else { green }
                } else {
                    0x525562
                };
                panel(dc, rect(x, y, 25, 25), c, c, 25);
                text_at(
                    dc,
                    rect(x, y, 25, 25),
                    if i + 1 < self.stage {
                        "✓"
                    } else {
                        ["1", "2", "3", "4"][i]
                    },
                    14,
                    700,
                    if i < self.stage { 0x111520 } else { INK },
                    true,
                );
                line(
                    x + 40,
                    y + 1,
                    388,
                    31,
                    s,
                    17,
                    if active { 650 } else { 400 },
                    if active { INK } else { DIM },
                );
            }
            if let Some(t) = self.transfer {
                let (volume, left) = t.details();
                line(
                    x,
                    390,
                    452,
                    24,
                    "MicrosoftEdgeWebView2RuntimeInstallerX64.exe",
                    16,
                    600,
                    INK,
                );
                panel(dc, rect(x, 423, 448, 7), 0x484b58, 0x484b58, 7);
                if let Some(total) = t.total {
                    let width = (448. * t.bytes as f64 / total as f64).clamp(0., 448.) as i32;
                    if width > 0 {
                        panel(dc, rect(x, 423, width, 7), ACCENT, ACCENT, 7);
                    }
                }
                line(x, 440, 450, 24, &volume, 16, 600, INK);
                line(x, 466, 450, 24, &left, 15, 400, DIM);
            } else {
                panel(dc, rect(x, 427, 448, 8), 0x474956, 0x474956, 8);
                panel(
                    dc,
                    rect(x, 427, 112 * (self.stage as i32 - 1) + 56, 8),
                    ACCENT,
                    ACCENT,
                    8,
                );
                line(
                    x,
                    449,
                    430,
                    33,
                    &format!("Этап {} из 4", self.stage),
                    15,
                    500,
                    DIM,
                );
            }
        } else {
            if self.failed {
                line(x, 130, 450, 102, &self.message, 16, 500, 0xffb79d);
            } else {
                line(
                    x,
                    132,
                    448,
                    65,
                    "Установим лаунчер для вашей учётной записи. Миры, моды и настройки сохранятся.",
                    17,
                    400,
                    DIM,
                );
                let found = self.runtime.is_some();
                let color = if found { green } else { ACCENT };
                panel(dc, rect(x, 207, 10, 10), color, color, 10);
                let status = match &self.runtime {
                    Some(v) => format!("WebView2 {v} уже установлен"),
                    None => "Загрузим WebView2 с сайта Microsoft".into(),
                };
                line(x + 20, 199, 430, 34, &status, 16, 500, color);
            }
            line(x, 263, 440, 29, "Папка установки", 16, 600, INK);
            panel(dc, rect(x, 298, 448, 60), 0x181b27, 0x464958, 22);
            let mut path = self.path.clone();
            if path.chars().count() > 34 {
                path = format!(
                    "{}…{}",
                    path.chars().take(12).collect::<String>(),
                    path.chars()
                        .skip(path.chars().count() - 21)
                        .collect::<String>()
                );
            }
            line(x + 14, 317, 306, 43, &path, 15, 400, DIM);
        }
        for (id, r) in self.controls() {
            let over = self.hover == id || self.focus == id;
            let edge = if self.focus == id {
                INK
            } else if over {
                0x96939b
            } else {
                0x535360
            };
            if (3..=5).contains(&id) {
                let on = self.checks[id - 3];
                panel(
                    dc,
                    r,
                    if over { 0x343744 } else { 0x272a36 },
                    if over { edge } else { 0x404350 },
                    18,
                );
                panel(
                    dc,
                    rect(x + 15, r.top + 16, 22, 22),
                    if on { ACCENT } else { 0x171924 },
                    if on { ACCENT } else { 0x777a88 },
                    10,
                );
                if on {
                    text_at(
                        dc,
                        rect(x + 15, r.top + 15, 22, 22),
                        "✓",
                        17,
                        800,
                        0x181821,
                        true,
                    );
                }
                line(
                    x + 50,
                    r.top + 15,
                    392,
                    29,
                    [
                        "Создать ярлык на рабочем столе",
                        "Открыть файл для закрепления на панели задач",
                        "Запустить NexusMC",
                    ][id - 3],
                    16,
                    500,
                    INK,
                );
            } else {
                let primary = id == 1;
                let color = match (primary, over, self.pressed == id) {
                    (true, _, true) => 0xdf7841,
                    (true, true, _) => 0xffb17b,
                    (true, _, _) => ACCENT,
                    (false, true, _) if id == 7 => 0xad3f4a,
                    (false, true, _) => 0x42454f,
                    _ => 0x30323c,
                };
                if primary || over || id == 8 {
                    panel(
                        dc,
                        r,
                        color,
                        if primary && self.focus != id {
                            0xffbc8a
                        } else {
                            edge
                        },
                        18,
                    );
                }
                let label = match id {
                    1 if self.done && self.checks[2] => "Запустить NexusMC",
                    1 if self.done => "Готово",
                    1 if self.failed => "Повторить",
                    1 if self.update => "Обновить",
                    1 => "Установить",
                    2 if self.done => "Закрыть",
                    2 => "Отмена",
                    6 => "−",
                    8 => "Изменить",
                    _ => "×",
                };
                text_at(
                    dc,
                    r,
                    label,
                    if id == 8 {
                        15
                    } else if id > 5 {
                        22
                    } else {
                        17
                    },
                    if primary { 650 } else { 500 },
                    if primary { 0x261909 } else { INK },
                    true,
                );
            }
        }
    }
}

static ACTION: AtomicUsize = AtomicUsize::new(0);
unsafe extern "system" fn procedure(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match m {
        WM_CLOSE => {
            ACTION.store(2, Ordering::Relaxed);
            0
        }
        WM_ERASEBKGND => 1,
        WM_PAINT => {
            unsafe {
                ValidateRect(h, null_mut());
            }
            ACTION.fetch_or(128, Ordering::Relaxed);
            0
        }
        _ => unsafe { DefWindowProcW(h, m, w, l) },
    }
}
fn wizard(mut dst: PathBuf, test: bool) -> Result<()> {
    let mut ui = Screen {
        backdrop: backdrop()?,
        path: dst.parent().context("Папка")?.display().to_string(),
        runtime: runtime(),
        update: dst.exists(),
        checks: [false, false, true],
        ..Screen::default()
    };
    unsafe {
        let module = GetModuleHandleW(null_mut());
        let class = wide("NexusMCSetup");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(procedure),
            hInstance: module,
            lpszClassName: class.as_ptr(),
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            ..std::mem::zeroed()
        };
        ensure!(RegisterClassW(&wc) != 0, "Не удалось зарегистрировать окно");
        let h = CreateWindowExW(
            WS_EX_APPWINDOW,
            class.as_ptr(),
            wide("NexusMC   ·   Установка").as_ptr(),
            WS_POPUP | WS_SYSMENU | WS_MINIMIZEBOX,
            (GetSystemMetrics(SM_CXSCREEN) - WIDTH) / 2,
            (GetSystemMetrics(SM_CYSCREEN) - HEIGHT) / 2,
            WIDTH,
            HEIGHT,
            null_mut(),
            null_mut(),
            module,
            null_mut(),
        );
        ensure!(!h.is_null(), "Не удалось открыть мастер");
        SetWindowRgn(
            h,
            CreateRoundRectRgn(0, 0, WIDTH + 1, HEIGHT + 1, 34, 34),
            1,
        );
        let dc = GetDC(h);
        let buffer = CreateCompatibleDC(dc);
        let bmp = CreateCompatibleBitmap(dc, WIDTH, HEIGHT);
        let old = SelectObject(buffer, bmp);
        if !test {
            ShowWindow(h, SW_SHOW);
        }
        let mut dirty = true;
        let (tx, rx) = mpsc::channel::<Event>();
        if test {
            ACTION.store(1, Ordering::Relaxed);
        }
        loop {
            let mut msg: MSG = std::mem::zeroed();
            while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                match msg.message {
                    WM_MOUSEMOVE => {
                        let hit = ui.hit(msg.lParam);
                        SetCursor(LoadCursorW(
                            null_mut(),
                            if hit != 0 { IDC_HAND } else { IDC_ARROW },
                        ));
                        if hit != ui.hover {
                            ui.hover = hit;
                            dirty = true
                        }
                    }
                    WM_LBUTTONDOWN => {
                        ui.pressed = ui.hit(msg.lParam);
                        ui.focus = 0;
                        dirty = true;
                        if ui.pressed == 0 && ((msg.lParam >> 16) < 68 || (msg.lParam as i16) < 296)
                        {
                            SendMessageW(h, WM_NCLBUTTONDOWN, HTCAPTION as _, msg.lParam);
                        }
                    }
                    WM_LBUTTONUP => {
                        if ui.pressed != 0 && ui.pressed == ui.hit(msg.lParam) {
                            ACTION.store(ui.pressed, Ordering::Relaxed);
                        }
                        ui.pressed = 0;
                        dirty = true;
                    }
                    WM_KEYDOWN => match msg.wParam {
                        27 => ACTION.store(2, Ordering::Relaxed),
                        9 => {
                            let controls = ui.controls();
                            ui.focus = controls[controls
                                .iter()
                                .position(|v| v.0 == ui.focus)
                                .map_or(0, |i| (i + 1) % controls.len())]
                            .0;
                            dirty = true;
                        }
                        13 | 32 => ACTION.store(ui.focus.max(1), Ordering::Relaxed),
                        _ => (),
                    },
                    _ => {
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
            }
            let flags = ACTION.swap(0, Ordering::Relaxed);
            dirty |= flags & 128 != 0;
            let action = flags & 127;
            if action == 6 {
                ShowWindow(h, SW_MINIMIZE);
            }
            if !ui.busy() && !ui.done && action == 8 {
                let selected = rfd::FileDialog::new()
                    .set_title("Где создать папку NexusMC?")
                    .set_directory(dst.parent().unwrap())
                    .pick_folder();
                if let Some(mut folder) = selected {
                    if !folder
                        .file_name()
                        .is_some_and(|s| s.eq_ignore_ascii_case("NexusMC"))
                    {
                        folder.push("NexusMC");
                    }
                    dst = folder.join("NexusMC.exe");
                    ui.path = folder.display().to_string();
                    ui.update = dst.is_file();
                    ui.failed = false;
                    ui.stage = 0;
                }
                ui.hover = 0;
                ui.focus = 1;
                dirty = true;
            }
            if !ui.busy() && matches!(action, 2 | 7) {
                break;
            }
            if ui.done && (3..=5).contains(&action) {
                ui.checks[action - 3] ^= true;
                dirty = true;
            }
            if dirty {
                let demo =
                    test && ui.busy() && ui.stage == 3 && env::var_os("NEXUS_PREVIEW").is_some();
                if demo {
                    ui.stage = 2;
                    ui.message = "Скачиваем Microsoft WebView2".into();
                    ui.transfer = Some(Transfer {
                        bytes: 119_300_000,
                        total: Some(295_200_992),
                        speed: 4_150_000.,
                    });
                }
                ui.paint(buffer);
                if demo {
                    ui.transfer = None;
                    ui.stage = 3;
                }
                if test && std::env::var_os("NEXUS_PREVIEW").is_some() {
                    SelectObject(buffer, old);
                    let mut info: BITMAPINFO = std::mem::zeroed();
                    info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
                    info.bmiHeader.biWidth = WIDTH;
                    info.bmiHeader.biHeight = -HEIGHT;
                    info.bmiHeader.biPlanes = 1;
                    info.bmiHeader.biBitCount = 32;
                    let mut pixels = vec![0u8; (WIDTH * HEIGHT * 4) as usize];
                    GetDIBits(
                        dc,
                        bmp,
                        0,
                        HEIGHT as _,
                        pixels.as_mut_ptr().cast(),
                        &mut info,
                        DIB_RGB_COLORS,
                    );
                    for p in pixels.chunks_exact_mut(4) {
                        p.swap(0, 2);
                        p[3] = 255;
                    }
                    let name = if demo {
                        "download"
                    } else if ui.done {
                        "finish"
                    } else if ui.busy() {
                        "progress"
                    } else {
                        "start"
                    };
                    image::save_buffer(
                        format!("build/setup-{name}.png"),
                        &pixels,
                        WIDTH as _,
                        HEIGHT as _,
                        image::ColorType::Rgba8,
                    )?;
                    SelectObject(buffer, bmp);
                }
                BitBlt(dc, 0, 0, WIDTH, HEIGHT, buffer, 0, 0, SRCCOPY);
                dirty = false;
            }
            if !ui.busy() && action == 1 {
                if ui.done {
                    if test {
                        let link = dst.with_extension("lnk");
                        shortcut(&dst, Some(&link))?;
                        ensure!(link.is_file(), "Нет ярлыка");
                        fs::remove_file(link)?;
                        break;
                    }
                    if ui.checks[0] {
                        if let Err(e) = shortcut(&dst, None) {
                            crate::show_error(&format!("{e:#}"));
                            continue;
                        }
                    }
                    if ui.checks[1] {
                        Command::new(
                            env::var_os("SystemRoot")
                                .map(PathBuf::from)
                                .context("Windows")?
                                .join("explorer.exe"),
                        )
                        .arg("/select,")
                        .arg(&dst)
                        .spawn()?;
                        rfd::MessageDialog::new().set_title("NexusMC").set_description("В Проводнике нажмите правой кнопкой на NexusMC.exe и выберите «Закрепить на панели задач». Иногда сначала нужно выбрать «Показать дополнительные параметры».").show();
                    }
                    if ui.checks[2] {
                        Command::new(&dst)
                            .current_dir(dst.parent().unwrap())
                            .spawn()?;
                    }
                    break;
                }
                ui.failed = false;
                ui.stage = 1;
                ui.focus = 0;
                dirty = true;
                ui.message = "Проверяем папку установки…".into();
                let path = dst.clone();
                let sender = tx.clone();
                thread::spawn(move || {
                    let res = install(
                        &path,
                        test,
                        |s| {
                            let _ = sender.send(Event::Stage(s));
                        },
                        |t| {
                            let _ = sender.send(Event::Data(t));
                        },
                    );
                    let _ = sender.send(Event::Finished(res));
                });
            }
            for event in rx.try_iter() {
                dirty = true;
                match event {
                    Event::Data(t) => {
                        ui.stage = 2;
                        ui.message = "Скачиваем Microsoft WebView2".into();
                        ui.transfer = Some(t);
                    }
                    Event::Stage(s) => {
                        ui.transfer = None;
                        ui.stage = s.as_bytes()[0].saturating_sub(b'0').min(4) as usize;
                        ui.message = s.split_once("     ").map_or(s.as_str(), |v| v.1).into();
                    }
                    Event::Finished(Ok(s)) => {
                        ui.done = true;
                        if !test {
                            if let Err(e) = save_location(&dst) {
                                crate::show_error(&format!("Не удалось запомнить папку. {e:#}"));
                            }
                        }
                        ui.message = s;
                        if test {
                            ACTION.store(1, Ordering::Relaxed);
                        }
                    }
                    Event::Finished(Err(e)) => {
                        ui.transfer = None;
                        if test {
                            return Err(e);
                        }
                        ui.failed = true;
                        ui.message = format!("{e:#}");
                        if ui.message.chars().count() > 135 {
                            crate::show_error(&ui.message);
                        }
                    }
                }
            }
            thread::sleep(Duration::from_millis(16));
        }
        SelectObject(buffer, old);
        DeleteObject(bmp);
        DeleteDC(buffer);
        ReleaseDC(h, dc);
        DestroyWindow(h);
    }
    Ok(())
}
fn location_file() -> Result<PathBuf> {
    Ok(
        PathBuf::from(env::var_os("LOCALAPPDATA").context("Нет LOCALAPPDATA")?)
            .join(r"NexusMC\install-path.txt"),
    )
}
fn save_location(dst: &Path) -> Result<()> {
    crate::api::write(&location_file()?, dst.to_string_lossy().as_bytes())
}
pub fn first_run() -> Result<bool> {
    let arg = env::args_os().nth(1);
    if arg.as_deref() == Some(std::ffi::OsStr::new("--setup-test")) {
        let dir = env::temp_dir().join(crate::api::uid());
        let file = dir.join("NexusMC.exe");
        let res = wizard(file.clone(), true);
        let _ = fs::remove_file(file);
        let _ = fs::remove_dir(dir);
        if let Err(e) = res {
            let _ = fs::write(
                env::temp_dir().join("NexusMC-setup-test.log"),
                format!("{e:#}"),
            );
            std::process::exit(5);
        }
        return Ok(true);
    }
    if arg.is_some() {
        return Ok(false);
    }
    let exe = env::current_exe()?;
    let dst = PathBuf::from(env::var_os("LOCALAPPDATA").context("Нет LOCALAPPDATA")?)
        .join(r"Programs\NexusMC\NexusMC.exe");
    let dst = fs::read_to_string(location_file()?)
        .ok()
        .map(PathBuf::from)
        .filter(|p| {
            p.is_absolute()
                && p.file_name()
                    .is_some_and(|s| s.eq_ignore_ascii_case("NexusMC.exe"))
                && p.is_file()
        })
        .unwrap_or(dst);
    let explicit = exe
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase()
        .starts_with("nexusmc-setup");
    if !explicit
        && (dst.is_file()
            || exe
                .parent()
                .and_then(Path::file_name)
                .is_some_and(|s| s.eq_ignore_ascii_case("NexusMC"))
                && exe
                    .file_name()
                    .is_some_and(|s| s.eq_ignore_ascii_case("NexusMC.exe")))
        && runtime().is_some()
    {
        return Ok(false);
    }
    wizard(dst, false)?;
    Ok(true)
}
