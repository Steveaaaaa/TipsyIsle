use tauri::{plugin::{Builder, TauriPlugin}, AppHandle, Runtime};
#[cfg(target_os = "android")]
use tauri::Manager;
#[cfg(target_os = "android")]
struct Display<R: Runtime>(tauri::plugin::PluginHandle<R>);

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("tipsy-display")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _app.manage(Display(_api.register_android_plugin("com.xiaoleng.tipsyisle", "DisplayControl")?));
            Ok(())
        })
        .build()
}

#[tauri::command]
pub async fn tipsy_set_immersive_status_bar(_app: AppHandle, hidden: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let display = _app.state::<Display<tauri::Wry>>();
        display.0.run_mobile_plugin_async::<()>("setImmersive", serde_json::json!({ "hidden": hidden }))
            .await.map_err(|error| error.to_string())?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = hidden;
    Ok(())
}
