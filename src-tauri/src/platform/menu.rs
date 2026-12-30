//! Only macOS has an application menu outside the reader window.

type Builder = tauri::Builder<tauri::Wry>;

#[cfg(target_os = "macos")]
const APP_MENU: Option<fn(Builder) -> Builder> = Some(macos_menu);
#[cfg(not(target_os = "macos"))]
const APP_MENU: Option<fn(Builder) -> Builder> = None;

pub fn install(builder: Builder) -> Builder {
    match APP_MENU {
        Some(install) => install(builder),
        None => builder,
    }
}

#[cfg(target_os = "macos")]
fn macos_menu(builder: Builder) -> Builder {
    use tauri::{Emitter, Manager};

    builder
        .menu(|handle| {
            // The settings locale isn't available when Tauri builds the menu.
            let menu = tauri::menu::Menu::default(handle)?;
            if let Some(help_kind) = menu.get(tauri::menu::HELP_SUBMENU_ID) {
                if let Some(help) = help_kind.as_submenu() {
                    let item = tauri::menu::MenuItem::with_id(
                        handle,
                        "reveal_logs",
                        "Reveal Logs in Finder",
                        true,
                        None::<&str>,
                    )?;
                    help.append(&item)?;
                }
            }

            // The app submenu comes first. Insert immediately after About.
            if let Some(app_kind) = menu.items()?.first() {
                if let Some(app_submenu) = app_kind.as_submenu() {
                    let item = tauri::menu::MenuItem::with_id(
                        handle,
                        "check_for_updates",
                        "Check for Updates…",
                        true,
                        None::<&str>,
                    )?;
                    app_submenu.insert(&item, 1)?;
                }
            }

            Ok(menu)
        })
        .on_menu_event(|app, event| {
            if event.id() == "reveal_logs" {
                if let Err(e) = crate::commands::app::reveal_logs(app.clone()) {
                    log::warn!("menu: reveal_logs failed: {e}");
                }
            }
            // The update UI lives in the main window, which on macOS may be
            // hidden (red button hides rather than closes), so surface it
            // before asking it to check — otherwise the click does nothing
            // visible.
            if event.id() == "check_for_updates" {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                let _ = app.emit("menu:check-for-updates", ());
            }
        })
}

#[test]
fn only_macos_installs_an_application_menu() {
    assert_eq!(APP_MENU.is_some(), super::os_tag() == "macos");
}
