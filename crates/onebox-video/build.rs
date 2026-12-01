fn main() {
    println!("cargo:rerun-if-changed=src/public_player.m");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("src/public_player.m")
            .flag("-fobjc-arc")
            .compile("onebox_public_player");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
}
