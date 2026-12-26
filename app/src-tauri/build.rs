fn main() {
    // Pin the context macro to one complete, immutable renderer snapshot.
    // Reading the marker once avoids mixing assets when a UI build runs in parallel.
    const MARKER: &str = "../target/renderer/current/id";
    println!("cargo:rerun-if-changed={MARKER}");
    let id = std::fs::read_to_string(MARKER)
        .expect("run node scripts/stage-ui.mjs from app before compiling the desktop");
    assert!(id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let mut config: serde_json::Value = std::env::var("TAURI_CONFIG")
        .map(|raw| serde_json::from_str(&raw).expect("valid Tauri build override"))
        .unwrap_or_else(|_| serde_json::json!({}));
    config["build"]["frontendDist"] = format!("../target/renderer/{id}").into();
    println!("cargo:rustc-env=TAURI_CONFIG={config}");

    #[cfg(target_os = "macos")]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/macos.m");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
        println!("cargo:rustc-link-lib=framework=WebKit");
        cc::Build::new()
            .file("src/macos.m")
            .flag("-fobjc-arc")
            .compile("momo_appkit");
    }
    tauri_build::build()
}
