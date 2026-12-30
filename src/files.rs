use crate::launch::{list, safe, text};
use anyhow::{Context, Result, ensure};
use serde_json::{Value as V, json};
use std::{
    fs::{self, File},
    os::windows::fs::MetadataExt,
    path::Path,
};

pub(crate) fn visit(path: &Path, visitor: &mut impl FnMut(&Path, u64) -> Result<()>) -> Result<()> {
    if fs::symlink_metadata(path)?.file_attributes() & 0x400 != 0 {
        return Ok(());
    }
    for entry in fs::read_dir(path)? {
        let item = entry?;
        let meta = item.metadata()?;
        if meta.file_attributes() & 0x400 != 0 {
            continue;
        }
        if meta.is_dir() {
            visit(&item.path(), visitor)?
        } else if meta.is_file() {
            visitor(&item.path(), meta.len())?
        }
    }
    Ok(())
}
pub fn stats(p: &V) -> Result<V> {
    let mut stats = json!({});
    for profile in list(&p["versions"]) {
        let id = text(&profile["id"]);
        let mc = text(&profile["mc_version"]);
        let mut size = safe(
            Path::new(text(&p["root"])),
            &format!("versions/{mc}/{mc}.jar"),
        )?
        .metadata()
        .map_or(0, |m| m.len());
        let _ = visit(
            &safe(Path::new(text(&p["instances"])), id)?,
            &mut |_, len| {
                size += len;
                Ok(())
            },
        );
        stats[id] =
            json!({"size":size,"created":profile["created"],"last_played":profile["last_played"]});
    }
    Ok(json!({"ok":true,"stats":stats}))
}
pub fn backup(p: &V) -> Result<V> {
    let saves = Path::new(text(&p["instance"])).join("saves");
    ensure!(saves.is_dir(), "В этой версии ещё нет миров");
    let dir = Path::new(text(&p["root"])).join("backups");
    fs::create_dir_all(&dir)?;
    ensure!(
        !dir.canonicalize()?.starts_with(saves.canonicalize()?),
        "Неверный каталог копий"
    );
    let path = safe(&dir, text(&p["name"]))?;
    let tmp = path.with_extension("partial");
    let file = File::create_new(&tmp)?;
    let result = (|| -> Result<V> {
        let mut zip = zip::ZipWriter::new(file);
        let mut count = 0;
        visit(&saves, &mut |src, len| {
            if src.ends_with("session.lock") {
                return Ok(());
            }
            let rel = src
                .strip_prefix(&saves)?
                .to_str()
                .context("Имя файла")?
                .replace(char::from(92), "/");
            zip.start_file(
                format!("saves/{rel}"),
                zip::write::SimpleFileOptions::default().large_file(len > u32::MAX as u64),
            )?;
            std::io::copy(&mut File::open(src)?, &mut zip)?;
            count += 1;
            Ok(())
        })?;
        ensure!(count > 0, "В этой версии ещё нет миров");
        zip.finish()?.sync_all()?;
        ensure!(!path.exists(), "Копия уже существует");
        fs::rename(&tmp, &path)?;
        Ok(json!({"ok":true,"path":path,"files":count}))
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}
