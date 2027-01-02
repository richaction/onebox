//! Updates Onebox itself. Every place that announces versions is asked in turn, for the announcement as well as for the
//! files, so that one that cannot be reached or answers with nonsense holds nobody up. None of them has to be trusted:
//! only what was signed with the key of Onebox is installed, and only as the version it was signed for.

use serde::Serialize;
use std::{path::{Path, PathBuf}, sync::Mutex, time::Duration};
use tauri::{ipc::Channel, AppHandle, Manager, Runtime, Url};
use tauri_plugin_updater::{Update, Updater, UpdaterExt};

/// A version that was loaded and checked, and waits for the reader to restart.
#[derive(Default)]
pub struct Loaded(Mutex<Option<(Update, Vec<u8>)>>);

#[derive(Serialize, Debug, PartialEq)]
pub struct Status { version: String, supported: bool }

#[derive(Serialize, Debug, PartialEq)]
pub struct Found { version: String, notes: String, notes_en: String }

#[derive(Serialize, Clone)]
pub struct Progress { received: u64, total: Option<u64> }

/// Only an installed app can replace itself: not a development build, nor one that runs from its disk image or from
/// the hidden place where macOS puts apps that were never moved.
fn replaceable(exe: &Path) -> bool {
    let path = exe.to_string_lossy();
    path.contains(".app/Contents/MacOS/") && !path.starts_with("/Volumes/") && !path.contains("/AppTranslocation/")
}

/// Who announces versions, and the app that is to be replaced, when it is not the one that runs.
struct Source { places: Vec<Url>, exe: Option<PathBuf> }

fn source<R: Runtime>(app: &AppHandle<R>) -> Source {
    let places = app.config().plugins.0.get("updater").and_then(|config| config["endpoints"].as_array()).into_iter().flatten()
        .filter_map(|place| Url::parse(place.as_str()?).ok()).collect();
    Source { places, exe: None }
}

fn updater<R: Runtime>(app: &AppHandle<R>, place: &Url, exe: Option<&Path>) -> Result<Updater, String> {
    // The proxy is the one that everything else in Onebox uses, with the same exceptions.
    let network = crate::ai_network::Network::resolve();
    let proxy = network.https_proxy().and_then(|(proxy, bypass)| Some(reqwest::Proxy::all(proxy).ok()?.no_proxy(reqwest::NoProxy::from_string(bypass))));
    let mut builder = app.updater_builder().timeout(Duration::from_secs(20)).endpoints(vec![place.clone()]).map_err(|err| err.to_string())?
        // A download may take long, but not stand still.
        .configure_client(move |client| {
            let client = client.connect_timeout(Duration::from_secs(10)).read_timeout(Duration::from_secs(30));
            match &proxy { Some(proxy) => client.proxy(proxy.clone()), None => client }
        });
    if let Some(exe) = exe { builder = builder.executable_path(exe) }
    builder.build().map_err(|err| err.to_string())
}

/// The newest version that any place knows, or nothing when this is it. Fails when no place answers.
async fn newest<R: Runtime>(app: &AppHandle<R>, source: Source) -> Result<Option<Update>, String> {
    let mut answered = false;
    for place in &source.places {
        match updater(app, place, source.exe.as_deref())?.check().await {
            Ok(Some(update)) => return Ok(Some(update)),
            // Another place may know of a version this one has not got yet.
            Ok(None) => answered = true,
            Err(_) => {}
        }
    }
    if answered { Ok(None) } else { Err("offline".into()) }
}

/// Loads the newest version from the first place that gives it whole. What is not signed as it should be counts as not given.
async fn load<R: Runtime>(app: &AppHandle<R>, source: Source, progress: impl Fn(Progress)) -> Result<(Update, Vec<u8>), String> {
    let mut problem = "offline".to_string();
    for place in &source.places {
        let Ok(Some(update)) = updater(app, place, source.exe.as_deref())?.check().await else { continue };
        let (mut received, mut told) = (0, 0);
        let result = update.download(|chunk, total| {
            received += chunk as u64;
            if received - told >= total.unwrap_or(0).max(1 << 20) / 100 { told = received; progress(Progress { received, total }) }
        }, || {}).await;
        match result.and_then(|bytes| update.verify(&bytes).map(|()| bytes)) {
            Ok(bytes) => return Ok((update, bytes)),
            Err(tauri_plugin_updater::Error::Reqwest(_) | tauri_plugin_updater::Error::Network(_)) => {}
            Err(_) => problem = "signature".into(),
        }
    }
    Err(problem)
}

#[tauri::command]
pub fn update_status(app: AppHandle) -> Status {
    Status { version: app.package_info().version.to_string(),
        supported: !cfg!(debug_assertions) && cfg!(target_os = "macos") && std::env::current_exe().is_ok_and(|exe| replaceable(&exe)) }
}

#[tauri::command]
pub async fn update_find(app: AppHandle) -> Result<Option<Found>, String> {
    Ok(newest(&app, source(&app)).await?.map(|update| Found {
        notes_en: update.raw_json["notes_en"].as_str().unwrap_or_default().chars().take(4000).collect(),
        notes: update.body.unwrap_or_default().chars().take(4000).collect(), version: update.version,
    }))
}

/// Resolves to the version that is ready, which can be newer than the one that was found.
#[tauri::command]
pub async fn update_load(app: AppHandle, updates: Channel<Progress>) -> Result<String, String> {
    let loaded = load(&app, source(&app), move |progress| { let _ = updates.send(progress); }).await?;
    let version = loaded.0.version.clone();
    *app.state::<Loaded>().0.lock().map_err(|err| err.to_string())? = Some(loaded);
    Ok(version)
}

/// Puts the loaded version in the place of this one and starts it. Does not return when that works.
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    let (update, bytes) = app.state::<Loaded>().0.lock().map_err(|err| err.to_string())?.take().ok_or("nothing loaded")?;
    let (update, bytes, result) = tauri::async_runtime::spawn_blocking(move || {
        let result = update.install(&bytes).map_err(|err| err.to_string());
        (update, bytes, result)
    }).await.map_err(|err| err.to_string())?;
    if let Err(problem) = result {
        // It can be tried again without loading it anew.
        *app.state::<Loaded>().0.lock().map_err(|err| err.to_string())? = Some((update, bytes));
        return Err(format!("install: {problem}"));
    }
    // The new one must not take this one for a second window of itself and leave.
    #[cfg(desktop)]
    tauri_plugin_single_instance::destroy(&app);
    app.restart()
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    /// A tiny app, and its signature as version 9.9.9 by a key that was thrown away.
    const APP: &str = "H4sIAPpgOGsAA+2SSw7CIBCGu/YUnECH9wFcGxaeAJXowtCmj+DxbWyMNqk1TQAXzreZEAjzwzfGu0N5W9uq2hSpAAAtJXlUNdSeZx0WVHKqQAHXjAAVAnhBZLJEb3RNa+s+Sij9ydXB+vP0uXBx7jpzz/hRJEXUFJiX/23pW+fbJvogLPevGAD6z8GU/509mn3EKVjuX1PB0H8OPvsfdmL06P9DCTHnX4z9M+CUFgRiNP/Gn/v3Lqx+nQFBEATJzx0+dfULAA4AAA==";
    const SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUakxBZk5tQmFqUlpjL1AzVnR4MkxTSHRZSmlCSHBqM3AvMzBQVHRMQmRLanZnMmxzWEcrbVNoSm9JSlFDeXVIMWh4VkRJWjZRS2oyU3l0YWM3SU9QdmRieFVsRDdrWkFZPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4ODU2OTU1CWZpbGU6YXBwLnRhci5negl2ZXJzaW9uOjkuOS45CmhTU05xcjh5VEp4MHBhZ1pYeU84UVpsNnJMeTdPVVovRGVmQU1MbThvWGUzQ2l2b1RYY1BIL2QyNE9DUUZrTk8xVkpZTXJYS2R0UDdJc1RJQUo3TENBPT0K";
    const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDQ1QTMxNjk4Q0QwNzJDRTMKUldUakxBZk5tQmFqUlZCa3p4c3Z6NjVzL0p6RGNFY2cxQXQvZmRCSFpmVnN3QTFiL21kZVN5MEwK";

    /// Answers a few paths as a web server would, until the test ends.
    fn serve(pages: Vec<(&'static str, Vec<u8>)>) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let mut request = [0; 2048];
            let length = stream.read(&mut request).unwrap_or(0);
            let request = String::from_utf8_lossy(&request[..length]).into_owned();
            let path = request.split(' ').nth(1).unwrap_or_default();
            let (status, body) = pages.iter().find(|(name, _)| *name == path).map_or(("404 Not Found", &[][..]), |(_, body)| ("200 OK", body));
            let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(body);
        });
        base
    }

    fn announce(version: &str, url: &str) -> Vec<u8> {
        let file = serde_json::json!({"url": url, "signature": SIGNATURE});
        serde_json::json!({"version": version, "notes": "新功能", "notes_en": "News", "platforms": {"darwin-aarch64": file, "darwin-x86_64": file}}).to_string().into_bytes()
    }

    #[test]
    fn goes_on_to_the_next_place_and_installs_only_what_is_signed() {
        use base64::Engine;
        let archive = base64::engine::general_purpose::STANDARD.decode(APP).unwrap();
        let files = serve(vec![("/app.tar.gz", archive.clone()), ("/forged.tar.gz", [archive, b"x".to_vec()].concat())]);
        let places = serve(vec![
            ("/broken", b"<html>Sign in</html>".to_vec()), ("/old", announce("0.0.1", &format!("{files}/app.tar.gz"))),
            ("/gone", announce("9.9.9", &format!("{files}/missing.tar.gz"))), ("/forged", announce("9.9.9", &format!("{files}/forged.tar.gz"))),
            // The right files, passed off as a later version than they were signed for.
            ("/renamed", announce("10.0.0", &format!("{files}/app.tar.gz"))), ("/good", announce("9.9.9", &format!("{files}/app.tar.gz"))),
        ]);
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins.0.insert("updater".into(), serde_json::json!({"pubkey": KEY, "endpoints": [], "requireSignedVersion": true, "dangerousInsecureTransportProtocol": true}));
        let app = tauri::test::mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context).unwrap();
        let app = app.handle();

        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("Onebox.app/Contents/MacOS/Onebox");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, "old").unwrap();
        let from = |names: &[&str]| Source { places: names.iter().map(|name| Url::parse(&format!("{places}/{name}")).unwrap()).collect(), exe: Some(exe.clone()) };
        tauri::async_runtime::block_on(async {
            assert_eq!(newest(app, from(&["broken", "nowhere"])).await.err().as_deref(), Some("offline"));
            assert!(newest(app, from(&["broken", "old"])).await.unwrap().is_none());
            let found = newest(app, from(&["broken", "old", "good"])).await.unwrap().unwrap();
            assert_eq!((found.version.as_str(), found.raw_json["notes_en"].as_str()), ("9.9.9", Some("News")));
            for bad in ["forged", "renamed"] { assert_eq!(load(app, from(&[bad]), |_| {}).await.err().as_deref(), Some("signature"), "{bad}") }
            assert!(load(app, from(&["gone"]), |_| {}).await.is_err());
            assert_eq!(std::fs::read_to_string(&exe).unwrap(), "old");
            let (update, bytes) = load(app, from(&["broken", "gone", "forged", "renamed", "good"]), |_| {}).await.unwrap();
            update.install(&bytes).unwrap();
        });
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "new\n");
    }

    #[test]
    fn replaces_only_an_app_that_was_installed() {
        assert!(replaceable(Path::new("/Applications/Onebox.app/Contents/MacOS/Onebox")));
        for other in ["/Volumes/Onebox/Onebox.app/Contents/MacOS/Onebox", "/private/var/folders/x/AppTranslocation/1/d/Onebox.app/Contents/MacOS/Onebox", "/src/target/debug/Onebox"] {
            assert!(!replaceable(Path::new(other)), "{other}");
        }
    }
}
