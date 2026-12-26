fn main() {
    #[cfg(target_os = "macos")]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/macos.m");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
        cc::Build::new()
            .file("src/macos.m")
            .flag("-fobjc-arc")
            .compile("momo_appkit");
    }
    tauri_build::build()
}
