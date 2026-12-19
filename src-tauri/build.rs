fn main() {
    println!("cargo:rerun-if-changed=src/caption_overlay.m");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("src/caption_overlay.m")
            .flag("-fobjc-arc")
            .compile("onebox_caption_overlay");
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
    println!("cargo:rerun-if-changed=icons");
    // The macOS executable has no external Rust ABI. Keep internal Rust names
    // out of dyld's export trie while leaving Objective-C and C exports alone.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos")
        && std::env::var("PROFILE").as_deref() == Ok("release")
    {
        println!("cargo:rustc-link-arg-bin=Onebox=-Wl,-unexported_symbol,__R*");
    }
    tauri_build::build()
}
