fn main() {
    println!("cargo:rerun-if-changed=src/nexus.ico");
    winresource::WindowsResource::new()
        .set_icon("src/nexus.ico")
        .set("ProductName","NexusMC")
        .set("FileDescription","NexusMC Launcher")
        .compile().expect("Windows icon");
    println!("cargo:rerun-if-changed=web");
    println!("cargo:rerun-if-changed=src/NexusOpti.java");
    let status = std::process::Command::new("javac")
        .args(["--release", "8", "-Xlint:-options", "-d"])
        .arg(std::env::var_os("OUT_DIR").unwrap())
        .arg("src/NexusOpti.java")
        .status()
        .expect("Для сборки нужен javac из JDK 17 или 21");
    assert!(status.success());
}
