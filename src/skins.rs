use crate::{
    api::*,
    library::{options, patch_options, zip_item},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::io::Cursor;
pub fn data(b: &[u8], kind: &str) -> String {
    format!("data:image/{kind};base64,{}", STANDARD.encode(b))
}
fn png(img: &image::DynamicImage) -> Result<Vec<u8>> {
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, image::ImageFormat::Png)?;
    Ok(buf.into_inner())
}
pub fn thumbnail(b: &[u8], width: u32) -> Result<Vec<u8>> {
    let img = image::load_from_memory(b)?;
    png(&img.thumbnail(width, width))
}
fn validate(b: &[u8]) -> Result<()> {
    ensure!(
        b.len() <= 4 << 20,
        "Файл занимает {} КБ. Максимум 4096 КБ.",
        b.len().div_ceil(1024)
    );
    ensure!(
        b.starts_with(b"\x89PNG\r\n\x1a\n"),
        "Файл не является PNG. Экспортируйте изображение в PNG, простая смена расширения не поможет."
    );
    let (width, height) = image::ImageReader::with_format(Cursor::new(b), image::ImageFormat::Png)
        .into_dimensions()
        .context("Повреждён заголовок PNG. Скачайте скин заново")?;
    ensure!(
        width == 64 && matches!(height, 32 | 64),
        "Размер {width}×{height}. Экспортируйте развёртку скина 64×64 или 64×32."
    );
    image::load_from_memory_with_format(b, image::ImageFormat::Png)
        .context("Повреждены данные PNG. Сохраните файл заново")?;
    Ok(())
}
impl App {
    fn skin_default(&self) -> Result<Vec<u8>> {
        let cache = self.root.join("cache/default.png");
        if let Ok(bytes) = fs::read(&cache) {
            return Ok(bytes);
        }
        for d in fs::read_dir(self.root.join("versions"))
            .into_iter()
            .flatten()
            .flatten()
        {
            if let Ok(f) = fs::File::open(
                d.path()
                    .join(format!("{}.jar", d.file_name().to_string_lossy())),
            ) && let Ok(mut z) = zip::ZipArchive::new(f)
            {
                for file in ["steve", "player/wide/steve"] {
                    if let Some(b) = zip_item(
                        &mut z,
                        &format!("assets/minecraft/textures/entity/{file}.png"),
                    ) {
                        let _ = write(&cache, &b);
                        return Ok(b);
                    }
                }
            }
        }
        let mut img = image::RgbaImage::new(64, 64);
        for (x, y, p) in img.enumerate_pixels_mut() {
            if y < 16 && x > 31 || y >= 32 && y < 48 {
                continue;
            }
            *p = image::Rgba(if y < 16 {
                if y < 11 {
                    [59, 42, 37, 255]
                } else if y == 12 && (x == 9 || x == 14) {
                    [78, 96, 164, 255]
                } else {
                    [192, 134, 95, 255]
                }
            } else if x < 16 || y > 47 && x < 32 {
                [50, 57, 96, 255]
            } else {
                [43, 144, 157, 255]
            })
        }
        png(&image::DynamicImage::ImageRgba8(img))
    }
    fn texture(&self, id: &str) -> Result<Vec<u8>> {
        ensure!(
            (16..=80).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_hexdigit()),
            "Неверный ID текстуры"
        );
        let path = self.root.join(format!("cache/skin-{id}.png"));
        if let Ok(b) = fs::read(&path) {
            return Ok(b);
        }
        let b = self.bytes(&format!("https://textures.minecraft.net/texture/{id}"))?;
        validate(&b)?;
        write(&path, &b)?;
        Ok(b)
    }
    fn skin_by_name(&self, name: &str) -> Result<V> {
        let user = self.get(&format!(
            "https://api.mojang.com/users/profiles/minecraft/{}",
            crate::network::key(name)?
        ))?;
        let profile = self.get(&format!(
            "https://sessionserver.mojang.com/session/minecraft/profile/{}",
            text(&user["id"])
        ))?;
        let prop = list(&profile["properties"])
            .iter()
            .find(|p| p["name"] == "textures")
            .context("Скин не найден")?;
        let v: V = serde_json::from_slice(&STANDARD.decode(text(&prop["value"]))?)?;
        let h = text(&v["textures"]["SKIN"]["url"])
            .rsplit('/')
            .next()
            .unwrap_or("");
        Ok(json!({"name":name,"id":h,"data_url":data(&self.texture(h)?,"png")}))
    }
    pub fn skins(&self, m: &str, a: &V) -> Result<V> {
        let id = text(&a[0]);
        if m.ends_with("wallpaper") || m == "get_wallpaper_image" {
            ensure!(matches!(id, "day" | "night"), "Выберите тему");
            let k = format!("wallpaper_{id}");
            let path = self.root.join(format!("wallpapers/{id}.png"));
            if m == "get_wallpaper_image" {
                let s = self.snapshot();
                let source = text(&s["config"][&k]);
                return Ok(
                    json!({"ok":true,"data_url":fs::read(source).ok().map(|b|data(&b,if b.starts_with(&[255,216]){"jpeg"}else if b.starts_with(b"RIFF"){"webp"}else{"png"}))}),
                );
            }
            if m == "choose_wallpaper" {
                let Some(src) = rfd::FileDialog::new()
                    .add_filter("Фон", &["png", "jpg", "jpeg", "webp"])
                    .pick_file()
                else {
                    return Ok(json!({"cancelled":true}));
                };
                write(&path, &png(&image::open(src)?)?)?;
            } else {
                remove(&path)?
            }
            self.change("config", |v| {
                v[k] = if m == "reset_wallpaper" {
                    V::Null
                } else {
                    json!(path)
                };
                Ok(())
            })?;
            return Ok(json!({"ok":true,"path":path}));
        }
        if m == "skin_gallery" {
            let page = self
                .get(&format!(
                    "https://api.mineskin.org/v2/skins?size=18&after={}",
                    crate::network::enc(id)
                ))
                .or_else(|_| self.get("https://api.mineskin.org/v2/skins?size=18"))?;
            let mut items = vec![];
            for group in list(&page["skins"]).chunks(6) {
                thread::scope(|s| {
                    let workers=group.iter().map(|skin|s.spawn(move||{let h=text(&skin["texture"]);self.texture(h).ok().map(|b|json!({"id":h,"name":skin["name"].as_str().unwrap_or("Скин"),"data_url":data(&b,"png")}))})).collect::<Vec<_>>();
                    for w in workers {
                        if let Ok(Some(x)) = w.join() {
                            items.push(x)
                        }
                    }
                })
            }
            return Ok(json!({"ok":true,"items":items,"next":page["pagination"]["next"]["after"]}));
        }
        if m == "skin_search" {
            let mut items = vec![];
            let mut missing = vec![];
            for n in id
                .split([',', ' ', ';', '\n'])
                .filter(|s| !s.is_empty())
                .take(12)
            {
                match self.skin_by_name(n) {
                    Ok(x) => items.push(x),
                    Err(_) => missing.push(n),
                }
            }
            return Ok(json!({"ok":true,"items":items,"missing":missing}));
        }
        if m == "skin_download_online" || m == "export_skin" {
            let bytes = if m == "export_skin" {
                fs::read(file(&self.root.join("skins"), &format!("{id}.png"))?)
                    .or_else(|_| self.skin_default())?
            } else {
                self.texture(id)?
            };
            if let Some(dest) = rfd::FileDialog::new()
                .set_file_name("skin.png")
                .add_filter("PNG", &["png"])
                .save_file()
            {
                write(&dest, &bytes)?;
                return Ok(json!({"ok":true,"path":dest}));
            }
            return Ok(json!({"cancelled":true}));
        }
        let path = file(&self.root.join("skins"), &format!("{id}.png"))?;
        ensure!(
            list(&self.snapshot()["accounts"]["accounts"])
                .iter()
                .any(|a| a["id"] == id),
            "Нет аккаунта"
        );
        if m == "reset_account_skin" {
            remove(&path)?
        } else if m != "get_account_skin" {
            let b = if m == "set_account_skin_file" {
                let Some(src) = rfd::FileDialog::new()
                    .add_filter("PNG", &["png"])
                    .pick_file()
                else {
                    return Ok(json!({"cancelled":true}));
                };
                fs::read(src)?
            } else {
                self.texture(text(&a[1]))?
            };
            validate(&b)?;
            write(&path, &b)?;
        }
        if m != "get_account_skin" {
            self.change("accounts", |a| {
                for row in a["accounts"].as_array_mut().context("Аккаунты")? {
                    if row["id"] == id {
                        row["skin_path"] = if path.exists() { json!(path) } else { V::Null }
                    }
                }
                Ok(())
            })?;
        }
        let b = if path.exists() {
            fs::read(&path)?
        } else {
            self.skin_default()?
        };
        Ok(json!({"ok":true,"has_custom":path.exists(),"data_url":data(&b,"png")}))
    }
    pub fn apply_skin(&self, p: &V, acc: &V) -> Result<()> {
        let id = text(&p["id"]);
        let dir = self.dir(id)?;
        let mc = text(&p["mc_version"]);
        let name = text(&acc["username"]);
        let path = file(
            &self.root.join("skins"),
            &format!("{}.png", text(&acc["id"])),
        )?;
        let local = file(
            &dir.join("CustomSkinLoader/LocalSkin/skins"),
            &format!("{name}.png"),
        )?;
        let pack = "NexusMC-Skin.zip";
        let dest = dir.join("resourcepacks").join(pack);
        let mut use_pack = path.is_file();
        if !use_pack {
            remove(&local)?;
            if !dest.exists() {
                return Ok(());
            }
        }
        if use_pack && matches!(text(&p["loader"]), "fabric" | "forge" | "neoforge") {
            let have = fs::read_dir(dir.join("mods"))
                .into_iter()
                .flatten()
                .flatten()
                .any(|f| {
                    let n = f.file_name().to_string_lossy().to_lowercase();
                    n.contains("customskinloader") && n.ends_with(".jar")
                });
            if have || self.dependency(id, "customskinloader").is_ok() {
                write(&local, &fs::read(&path)?)?;
                use_pack = false;
                let c = dir.join("CustomSkinLoader/CustomSkinLoader.json");
                if let Ok(mut v) = read(&c)
                    && let Some(rows) = v["loadlist"].as_array_mut()
                {
                    rows.sort_by_key(|r| r["name"] != "LocalSkin");
                    write(&c, &serde_json::to_vec_pretty(&v)?)?
                }
            }
        }
        let options_path = dir.join("options.txt");
        let opts = options(&options_path);
        let mut packs: Vec<String> =
            serde_json::from_str(text(&opts["resourcePacks"])).unwrap_or_default();
        packs.retain(|n| !n.ends_with(pack));
        if use_pack {
            let mut z = zip::ZipArchive::new(fs::File::open(safe(
                &self.root,
                &format!("versions/{mc}/{mc}.jar"),
            )?)?)?;
            let json = zip_item(&mut z, "version.json")
                .and_then(|b| serde_json::from_slice::<V>(&b).ok())
                .unwrap_or_default();
            let fmt = json["pack_version"]["resource"]
                .as_u64()
                .or(json["pack_version"]["resource"]["major"].as_u64())
                .unwrap_or(if mc.starts_with("1.8") { 1 } else { 3 });
            let mut out = zip::ZipWriter::new(Cursor::new(vec![]));
            let settings = zip::write::SimpleFileOptions::default();
            out.start_file("pack.mcmeta", settings)?;
            out.write_all(json!({"pack":{"pack_format":fmt,"min_format":fmt,"max_format":fmt,"description":"NexusMC"}}).to_string().as_bytes())?;
            let skin = fs::read(path)?;
            let re = regex::Regex::new(
                r"^assets/minecraft/textures/entity/(player/(wide|slim)/[^/]+|steve|alex)\.png$",
            )?;
            for n in z.file_names().filter(|n| re.is_match(n)) {
                out.start_file(n, settings)?;
                out.write_all(&skin)?
            }
            write(&dest, &out.finish()?.into_inner())?;
            packs.push(if fmt >= 4 {
                format!("file/{pack}")
            } else {
                pack.to_owned()
            });
        } else {
            remove(&dest)?
        }
        patch_options(&options_path, &json!({"resourcePacks":packs}))
    }
}
