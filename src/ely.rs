use crate::api::*;
use sha2::{Digest, Sha256};
use uuid::Uuid;

const AGENT: &str = "https://github.com/yushijinhun/authlib-injector/releases/download/v1.2.8/authlib-injector-1.2.8.jar";
const DIGEST: &str = "9c7f4343e6c82034958ffb48c14a2cb0c85928be7283103ce17da00c6d5a7b10";

fn auth(action: &str, payload: V) -> Result<V> {
    let agent = ureq::Agent::config_builder()
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .provider(ureq::tls::TlsProvider::NativeTls)
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        )
        .timeout_global(Some(Duration::from_secs(20)))
        .max_redirects(0)
        .http_status_as_error(false)
        .build()
        .new_agent();
    let mut res = agent
        .post(format!("https://authserver.ely.by/auth/{action}"))
        .header("Content-Type", "application/json")
        .send(payload.to_string())
        .map_err(|_| {
            anyhow::anyhow!("Нет соединения с authserver.ely.by. Проверьте сеть и системное время.")
        })?;
    let status = res.status().as_u16();
    if status == 429 {
        bail!("Слишком много попыток. Подождите перед повторным входом.")
    }
    if action == "validate" && matches!(status, 200 | 204) {
        return Ok(ok());
    }
    if !matches!(status, 200 | 400 | 401 | 403) {
        bail!("Сервис Ely.by недоступен (HTTP {status})")
    }
    let mut buf = Vec::new();
    res.body_mut()
        .as_reader()
        .take(65536)
        .read_to_end(&mut buf)?;
    let data: V = serde_json::from_slice(&buf).unwrap_or_default();
    if status != 200 {
        if action == "validate" {
            bail!("Сессия Ely.by истекла. Войдите снова в разделе «Аккаунты».")
        }
        if text(&data["errorMessage"])
            .to_lowercase()
            .contains("two factor")
        {
            bail!("Введите код двухфакторной аутентификации Ely.by.")
        }
        bail!("Ely.by отклонил вход. Проверьте логин, пароль и код подтверждения.")
    }
    Ok(data)
}
fn profile(reply: &V) -> Result<(String, String, String)> {
    let p = &reply["selectedProfile"];
    let uuid = Uuid::parse_str(text(&p["id"]))
        .context("Ely.by не вернул UUID")?
        .simple()
        .to_string();
    let name = text(&p["name"]);
    let token = text(&reply["accessToken"]);
    ensure!(
        !name.is_empty()
            && name.len() <= 64
            && !name.chars().any(char::is_control)
            && !token.is_empty()
            && token.len() < 8192
            && token.bytes().all(|c| c.is_ascii_graphic()),
        "Некорректный профиль Ely.by"
    );
    Ok((uuid, name.to_owned(), token.to_owned()))
}
impl App {
    pub fn ely_login(&self, a: &V) -> Result<V> {
        let login = text(&a[0]).trim();
        let password = text(&a[1]);
        let otp = text(&a[2]).trim();
        ensure!(
            !login.is_empty() && !password.is_empty(),
            "Введите логин и пароль Ely.by"
        );
        ensure!(
            otp.is_empty() || (otp.len() == 6 && otp.bytes().all(|c| c.is_ascii_digit())),
            "Код состоит из шести цифр"
        );
        let password = if otp.is_empty() {
            password.to_owned()
        } else {
            format!("{password}:{otp}")
        };
        let reply = auth(
            "authenticate",
            json!({"username":login,"password":password,"clientToken":uid(),"requestUser":false}),
        )?;
        let (uuid, name, token) = profile(&reply)?;
        let mut id = uid();
        self.change("accounts", |acc| {
            let rows = acc["accounts"]
                .as_array_mut()
                .context("Нет списка профилей")?;
            if let Some(row) = rows
                .iter_mut()
                .find(|r| r["type"] == "ely" && r["uuid"] == uuid)
            {
                id = text(&row["id"]).to_owned();
                row["username"] = json!(name);
            } else {
                rows.push(json!({"type":"ely","id":id,"username":name,"uuid":uuid}));
            }
            acc["selected"] = json!(id);
            Ok(())
        })?;
        self.ely_sessions.lock().unwrap().insert(id, token);
        Ok(json!({"ok":true,"accounts":self.snapshot()["accounts"]}))
    }
    pub fn ely_session(&self, acc: &V) -> Result<Option<String>> {
        if acc["type"] != "ely" {
            return Ok(None);
        }
        let token = self
            .ely_sessions
            .lock()
            .unwrap()
            .get(text(&acc["id"]))
            .cloned()
            .context("Откройте «Аккаунты» и войдите в Ely.by повторно.")?;
        auth("validate", json!({"accessToken":token}))?;
        Ok(Some(token))
    }
    pub fn ely_agent(&self) -> Result<String> {
        let path = self
            .root
            .join("libraries/nexusmc/authlib-injector-1.2.8.jar");
        let valid = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes)) == DIGEST;
        if !fs::read(&path).is_ok_and(|bytes| valid(&bytes)) {
            let mut bytes = Vec::new();
            self.http
                .get(AGENT)
                .call()
                .context("Не удалось скачать authlib-injector для Ely.by")?
                .body_mut()
                .as_reader()
                .take(8 * 1024 * 1024)
                .read_to_end(&mut bytes)?;
            ensure!(
                valid(&bytes),
                "Не совпала контрольная сумма authlib-injector. Запуск остановлен."
            );
            write(&path, &bytes)?;
        }
        Ok(format!("-javaagent:{}=ely.by", path.display()))
    }
}
#[test]
fn ely_reply() {
    let reply = json!({"selectedProfile":{"id":"11111111-2222-3333-4444-555555555555","name":"Alex"},"accessToken":"sample"});
    assert_eq!(
        profile(&reply).unwrap().0,
        "11111111222233334444555555555555"
    );
    assert!(profile(&json!({"selectedProfile":reply["selectedProfile"]})).is_err());
}
