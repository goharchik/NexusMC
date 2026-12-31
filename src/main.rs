#![windows_subsystem = "windows"]
mod api;
mod ely;
mod association;
mod bundles;
mod downloads;
mod files;
mod game;
mod launch;
mod library;
mod loaders;
mod market;
mod network;
mod notifications;
mod player;
mod skins;
mod setup;
mod version;
mod updates;
use anyhow::Result;
use serde_json::{Value as V, json};
use std::{io::Write, thread, time::Duration};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    window::WindowBuilder,
};
use wry::{NewWindowResponse, WebViewBuilder};

fn show_error(reason: &str) {
    rfd::MessageDialog::new()
        .set_title("NexusMC")
        .set_description(reason)
        .set_level(rfd::MessageLevel::Error)
        .show();
}

fn run() -> Result<()> {
    let smoke = std::env::args().any(|a| a == "--self-test");
    let events = EventLoopBuilder::<V>::with_user_event().build();
    let icon=image::load_from_memory(include_bytes!("../web/nexus.png"))?.into_rgba8();
    let (w,h)=icon.dimensions();
    let window = WindowBuilder::new()
        .with_window_icon(Some(tao::window::Icon::from_rgba(icon.into_raw(),w,h)?))
        .with_visible(!smoke)
        .with_title("NexusMC  ·  Rust")
        .with_inner_size(LogicalSize::new(1280., 800.))
        .with_min_inner_size(LogicalSize::new(1040., 680.))
        .build(&events)?;
    let proxy = events.create_proxy();
    let test_proxy = proxy.clone();
    if smoke {
        let timeout = proxy.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_secs(30));
            let _ = timeout.send_event(json!({"test":3}));
        });
    }
    let app = api::App::new(proxy)?;
    let page = "nexus://localhost/index.html";
    let allowed = "http://nexus.localhost/index.html";
    let view = WebViewBuilder::new()
        .with_custom_protocol("nexus".into(), move |_, request| {
            let rel = request.uri().path().trim_start_matches('/');
            let mime = match rel.rsplit('.').next().unwrap_or("") {
                "html" => "text/html; charset=utf-8",
                "css" => "text/css",
                "js" => "text/javascript",
                "woff2" => "font/woff2",
                "jpg" | "jpeg" | "jfif" => "image/jpeg",
                "png" => "image/png",
                "webp" => "image/webp",
                "svg" => "image/svg+xml",
                _ => "application/octet-stream",
            };
            static WEB: include_dir::Dir = include_dir::include_dir!("$CARGO_MANIFEST_DIR/web");
            let file = WEB.get_file(rel).map(|f| f.contents());
            wry::http::Response::builder()
                .status(if file.is_some() { 200 } else { 404 })
                .header("Content-Type", mime)
                .header("Cache-Control", "no-store")
                .header(
                    "Content-Security-Policy",
                    "script-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'",
                )
                .body(file.unwrap_or_default().into())
                .unwrap()
        })
        .with_url(page)
        .with_initialization_script(include_str!("bridge.js"))
        .with_navigation_handler(move |s| s == allowed || s == page)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_ipc_handler(move |request| {
            if request.uri().host() != Some("nexus.localhost") {
                return;
            }
            if let Ok(msg) = serde_json::from_str::<V>(request.body()) {
                if smoke && msg["method"] == "ui_ready" {
                    let _ = test_proxy.send_event(json!({"check":true}));
                    return;
                }
                if smoke && msg["method"] == "test_result" {
                    let _ = test_proxy.send_event(json!({"test":msg["args"][0]}));
                    return;
                }
                if msg["id"].is_u64() && msg["method"].is_string() && msg["args"].is_array() {
                    app.dispatch(msg);
                }
            }
        })
        .build(&window)?;
    let mut view = Some(view);
    events.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(msg) => {
                let Some(view) = view.as_ref() else { return };
                if smoke && msg["check"] == true {
                    let _ = view.evaluate_script(include_str!("smoke.js"));
                } else if smoke && msg.get("test").is_some() {
                    *flow = ControlFlow::ExitWithCode(msg["test"].as_i64().unwrap_or(6) as i32);
                } else if let Some(reason) = msg["fatal"].as_str() {
                    if !smoke {
                        show_error(reason);
                    }
                    *flow = ControlFlow::ExitWithCode(2);
                } else if let Some(mode) = msg["minimized"].as_bool() {
                    window.set_minimized(mode)
                } else {
                    let _ = view.evaluate_script(&format!("window.nexusReceive({msg})"));
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                drop(view.take());
                *flow = ControlFlow::Exit
            }
            _ => (),
        }
    })
}
fn main() {
    std::panic::set_hook(Box::new(|info| {
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(std::env::temp_dir().join("nexusmc-startup.log"))
        {
            let _ = writeln!(f, "{info}");
        }
    }));
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--register-nexuspack")) {
        if association::register().is_err() {
            std::process::exit(1)
        }
        return;
    }
    if let Err(e) = setup::first_run().and_then(|done| if done { Ok(()) } else { run() }) {
        if !std::env::args().any(|a| a == "--self-test") {
            show_error(&format!("{e:#}"));
        }
        std::process::exit(1);
    }
}
#[cfg(test)]
mod tests;
