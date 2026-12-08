fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["connect", "open_external", "quit_app"]),
        ),
    )
    .expect("tauri build step failed");
}
