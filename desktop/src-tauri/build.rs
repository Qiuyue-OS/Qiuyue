fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "get_boot_state",
            "retry_boot",
            "open_logs_folder",
            "consume_session_token",
            "open_data_dir",
            "open_external_url",
            "get_autostart",
            "set_autostart",
            "life_companion",
            "notify_private_message",
            "quit_app",
        ]),
    ))
    .expect("failed to run tauri-build");
}
