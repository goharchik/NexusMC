use crate::api::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Security::Cryptography::*;
const ORIGIN: &str = "https://nexusmc-releases-31.pages.dev";
pub fn current() -> V {
    serde_json::from_str(include_str!("release.json")).expect("release.json")
}
pub fn label() -> String {
    let r = current();
    let mark = match text(&r["channel"]) {
        "stable" => "Релиз",
        "rc" => "Предрелиз",
        "beta" => "Бета",
        "alpha" => "Альфа",
        _ => "Тест",
    };
    format!("{} · {mark}", env!("CARGO_PKG_VERSION"))
}
fn number(s: &str) -> Result<[u32; 3]> {
    let v = s
        .split('.')
        .map(str::parse::<u32>)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    v.try_into()
        .map_err(|_| anyhow::anyhow!("Неверная версия NexusMC"))
}
fn verify(v: &V) -> Result<()> {
    let version = text(&v["version"]);
    number(version)?;
    let hash = text(&v["sha256"]);
    ensure!(
        hash.len() == 64 && hash.bytes().all(|c| c.is_ascii_hexdigit()),
        "Неверная контрольная сумма"
    );
    let sig = STANDARD.decode(text(&v["signature"]))?;
    ensure!(sig.len() == 64, "Нет подписи выпуска");
    let build = v["build"].as_u64().context("Нет номера сборки")?;
    let channel = text(&v["channel"]);
    ensure!(
        matches!(channel, "alpha" | "beta" | "rc" | "test" | "stable"),
        "Неизвестный тип выпуска"
    );
    let digest = Sha256::digest(format!("v2\n{build}\n{channel}\n{version}\n{hash}"));
    let key = include_bytes!("release.pub");
    unsafe {
        let mut provider = null_mut();
        ensure!(
            BCryptOpenAlgorithmProvider(&mut provider, BCRYPT_ECDSA_P256_ALGORITHM, null(), 0) == 0,
            "Проверка подписи недоступна"
        );
        let mut public = null_mut();
        let imported = BCryptImportKeyPair(
            provider,
            null_mut(),
            BCRYPT_ECCPUBLIC_BLOB,
            &mut public,
            key.as_ptr(),
            key.len() as u32,
            0,
        ) == 0;
        let verified = imported
            && BCryptVerifySignature(public, null(), digest.as_ptr(), 32, sig.as_ptr(), 64, 0) == 0;
        if imported {
            BCryptDestroyKey(public);
        }
        BCryptCloseAlgorithmProvider(provider, 0);
        ensure!(verified, "Подпись выпуска NexusMC не подтверждена");
    }
    Ok(())
}
impl App {
    pub fn launcher_update(&self, method: &str, requested: &str) -> Result<V> {
        let build = current()["build"].as_u64().unwrap();
        let raw = self
            .http
            .get(format!("{ORIGIN}/v2/check"))
            .header("X-NexusMC-Build", build.to_string())
            .header("X-NexusMC-Version", env!("CARGO_PKG_VERSION"))
            .header("Cache-Control", "no-cache")
            .call()
            .context("Сервер обновлений недоступен")?
            .body_mut()
            .with_config()
            .limit(8192)
            .read_to_vec()?;
        let info: V = serde_json::from_slice(&raw).context("Сервер не вернул описание выпуска")?;
        verify(&info)?;
        let version = text(&info["version"]);
        let remote = info["build"].as_u64().unwrap();
        let newer = remote > build;
        ensure!(info["available"] == newer, "Неверный ответ сервера");
        if method == "check_launcher" && !newer {
            return Ok(json!({"ok":true,"version":version,"available":newer}));
        }
        ensure!(
            newer && (method == "check_launcher" || version == requested),
            "Проверьте доступную версию заново"
        );
        let folder = self.root.join("updates").join(remote.to_string());
        let path = folder.join("NexusMC-Setup.exe");
        let matches =
            |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes)) == text(&info["sha256"]);
        if !fs::read(&path).is_ok_and(|bytes| matches(&bytes)) {
            let data = self
                .http
                .get(format!("{ORIGIN}/v2/download/{remote}"))
                .header("X-NexusMC-Build", build.to_string())
                .header("X-NexusMC-Version", env!("CARGO_PKG_VERSION"))
                .call()?
                .body_mut()
                .with_config()
                .limit(25 << 20)
                .read_to_vec()?;
            ensure!(
                format!("{:x}", Sha256::digest(&data)) == text(&info["sha256"]),
                "Установщик отличается от подписанного выпуска. Запуск отменён"
            );
            write(&path, &data)?;
        }
        if method == "check_launcher" {
            return Ok(
                json!({"ok":true,"available":true,"version":version,"channel":info["channel"],"build":remote}),
            );
        }
        ensure!(matches(&fs::read(&path)?), "Файл обновления изменён");
        Command::new(&path).current_dir(&folder).spawn()?;
        Ok(ok())
    }
}
#[cfg(test)]
#[test]
fn release_check() -> Result<()> {
    assert!(number("3.10.0")? > number("3.9.9")?);
    assert!(number("3.2").is_err());
    if let Some(path) = std::env::var_os("NEXUS_TEST_MANIFEST") {
        let mut v = read(path)?;
        verify(&v)?;
        let saved = v.clone();
        v["build"] = json!(999999);
        assert!(verify(&v).is_err());
        v = saved;
        v["version"] = json!("0.0.1");
        assert!(verify(&v).is_err());
    }
    Ok(())
}
