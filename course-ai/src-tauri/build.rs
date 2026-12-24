fn main() {
    println!("cargo:rerun-if-changed=migrations");
    // sherpa-onnx 的动态库在安装包里放在 Contents/Frameworks（tauri.macos.conf.json 的 frameworks）。
    // 它自己的构建脚本只加了 @loader_path（开发时库就在可执行文件旁边），装好的 .app 里还得找这里。
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg=-Wl,-rpath,@executable_path/../Frameworks");
        // 依赖的构建脚本加的链接参数不会传到本包；不在 .app 里直接跑可执行文件时（库就在旁边）靠这一条。
        println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path");
    }
    #[cfg(target_os = "macos")]
    prepare_ios_plugin_api();
    #[cfg(target_os = "macos")]
    link_ios_plugin();
    #[cfg(target_os = "macos")]
    build_macos_cloud_sync();
    let windows = if embed_windows_manifest() {
        tauri_build::WindowsAttributes::new_without_app_manifest()
    } else {
        tauri_build::WindowsAttributes::new()
    };
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .windows_attributes(windows)
            .plugin(
                "mobile-files",
                tauri_build::InlinedPlugin::new()
                    .commands(&[
                        "persist_picked_file",
                        "pick_and_persist_file",
                        "share_file",
                        "system_bar_insets",
                        "move_task_to_back",
                        "network_info",
                        // 后台播放：报播放状态，通知栏的播放暂停经插件事件回来（要 register_listener）。
                        "set_background_playback",
                        "play_native",
                        "open_bili",
                        "has_widget",
                        "update_widget",
                        "take_launch",
                        "cache_report",
                        "clean_cache",
                        "clear_web_cache",
                        "register_listener",
                        "remove_listener",
                        // 视频全屏：横向视频转横屏、收起系统栏，退出时放开（#59）。
                        "set_video_fullscreen",
                        // 数据线导入：不在这里列出就生成不了权限，前端调用会被 ACL 拒掉。
                        "list_cable_files",
                        "take_cable_file",
                        "return_cable_file",
                    ])
                    .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
            )
            .plugin(
                "cloud-sync",
                tauri_build::InlinedPlugin::new()
                    .commands(&["account", "start", "status", "sync_now", "stop"])
                    .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
            ),
    )
    .expect("tauri build");
}

/// 让链接器给应用、单测、例子都嵌上同一份清单（内容和 tauri-build 默认的一样）。
/// tauri-build 自己只嵌给应用本体：单测一旦碰到 Tauri 开窗口的代码，没有清单的测试程序拿到的是
/// 旧版通用控件，里面没有 TaskDialogIndirect，一启动就退出（0xc0000139）。
/// 嵌了返回 true，这时不能再让 tauri-build 嵌一次（清单资源重复，链接会失败）。
fn embed_windows_manifest() -> bool {
    let target = |name: &str| std::env::var(format!("CARGO_CFG_TARGET_{name}")).unwrap_or_default();
    if target("OS") != "windows" || target("ENV") != "msvc" {
        return false;
    }
    let path = std::path::Path::new(&std::env::var("OUT_DIR").unwrap()).join("windows.manifest");
    std::fs::write(
        &path,
        r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0"
        processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*" />
    </dependentAssembly>
  </dependency>
</assembly>
"#,
    )
    .expect("write windows manifest");
    println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", path.display());
    // 不要链接器自作主张加上权限声明，和原来的清单保持一致。
    println!("cargo:rustc-link-arg=/MANIFESTUAC:NO");
    true
}

#[cfg(target_os = "macos")]
fn build_macos_cloud_sync() {
    use std::process::Command;

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }

    let target_arch = std::env::var("CARGO_CFG_TARGET_ARCH").expect("target arch");
    let target = format!("{target_arch}-apple-macosx14.0");
    let out_dir = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let module_cache = out_dir.join("swift-module-cache");
    std::fs::create_dir_all(&module_cache).expect("create Swift module cache");
    let output = out_dir.join("libcourse_cloud_sync.a");
    let sdk = Command::new("xcrun")
        .args(["--sdk", "macosx", "--show-sdk-path"])
        .output()
        .expect("locate macOS SDK");
    assert!(sdk.status.success(), "locate macOS SDK failed");
    let sdk = String::from_utf8(sdk.stdout)
        .expect("macOS SDK path is UTF-8")
        .trim()
        .to_string();

    for source in [
        "ios/CloudSyncCore/Sources/CloudSyncCore/CloudSyncProbeCore.swift",
        "ios/Sources/CloudSyncManager.swift",
        "macos/CloudSyncBridge.swift",
    ] {
        println!("cargo:rerun-if-changed={source}");
    }
    let status = Command::new("xcrun")
        .args([
            "swiftc",
            "-emit-library",
            "-static",
            "-parse-as-library",
            "-target",
            &target,
            "-module-cache-path",
            module_cache.to_str().expect("module cache path"),
            "-sdk",
            &sdk,
            "-module-name",
            "CourseCloudSync",
            "-o",
            output.to_str().expect("output path"),
            "ios/CloudSyncCore/Sources/CloudSyncCore/CloudSyncProbeCore.swift",
            "ios/Sources/CloudSyncManager.swift",
            "macos/CloudSyncBridge.swift",
        ])
        .status()
        .expect("compile macOS CloudKit bridge");
    assert!(status.success(), "compile macOS CloudKit bridge failed");

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-search=native={sdk}/usr/lib/swift");
    println!("cargo:rustc-link-lib=static=course_cloud_sync");
    for framework in ["CloudKit", "CryptoKit", "Foundation", "Security"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
    for library in [
        "swiftCore",
        "swift_Concurrency",
        "swiftCoreFoundation",
        "swiftDispatch",
        "swiftFoundation",
        "swiftIOKit",
        "swiftObjectiveC",
        "swiftUniformTypeIdentifiers",
        "swiftXPC",
        "swift_Builtin_float",
        "swiftos",
    ] {
        println!("cargo:rustc-link-lib=dylib={library}");
    }
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
}

#[cfg(target_os = "macos")]
fn link_ios_plugin() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        tauri_utils::build::link_apple_library("mobile-files", "ios");
    }
}

#[cfg(target_os = "macos")]
fn prepare_ios_plugin_api() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("ios") {
        return;
    }
    let Ok(source) = std::env::var("DEP_TAURI_IOS_LIBRARY_PATH") else {
        return;
    };
    let target = std::path::Path::new("ios").join(".tauri").join("tauri-api");
    let _ = std::fs::remove_dir_all(&target);
    copy_dir_filtered(
        std::path::Path::new(&source),
        &target,
        &[".build", "Package.resolved", "Tests"],
    )
    .expect("copy Tauri iOS API");
}

#[cfg(target_os = "macos")]
fn copy_dir_filtered(
    source: &std::path::Path,
    target: &std::path::Path,
    ignore: &[&str],
) -> std::io::Result<()> {
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let path = entry.path();
        let rel = path.strip_prefix(source).unwrap();
        let rel_str = rel.to_string_lossy();
        if ignore.iter().any(|item| rel_str.starts_with(item)) {
            continue;
        }
        let dest = target.join(rel);
        if path.is_dir() {
            std::fs::create_dir_all(&dest)?;
            copy_dir_filtered(&path, &dest, ignore)?;
        } else {
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(&path, &dest)?;
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
    Ok(())
}
