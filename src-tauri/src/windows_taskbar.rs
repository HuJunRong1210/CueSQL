use std::sync::Mutex;
#[cfg(target_os = "windows")]
use tauri::Emitter;
use tauri::{AppHandle, Manager, State};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskbarAction {
    FocusWindow,
    ToggleWindow,
    NewQuery,
    OpenSettings,
}

impl TaskbarAction {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            TaskbarAction::FocusWindow => "focus",
            TaskbarAction::ToggleWindow => "toggle_window",
            TaskbarAction::NewQuery => "new_query",
            TaskbarAction::OpenSettings => "open_settings",
        }
    }

    #[cfg(any(target_os = "windows", test))]
    pub fn from_wire_str(raw: &str) -> Self {
        match raw.trim() {
            "new_query" => TaskbarAction::NewQuery,
            "open_settings" => TaskbarAction::OpenSettings,
            "toggle_window" => TaskbarAction::ToggleWindow,
            _ => TaskbarAction::FocusWindow,
        }
    }
}

pub struct PendingStartupAction(pub Mutex<Option<TaskbarAction>>);

/// 解析命令行参数中的任务栏快捷动作（跳过 argv[0] 后遍历所有参数）
pub fn parse_taskbar_action_from_args<I, S>(args: I) -> Option<TaskbarAction>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for arg in args.into_iter().skip(1) {
        let norm = arg.as_ref().trim().to_ascii_lowercase();
        match norm.as_str() {
            "--new-query" | "/new-query" => return Some(TaskbarAction::NewQuery),
            "--open-settings" | "/open-settings" => return Some(TaskbarAction::OpenSettings),
            "--toggle-window" | "/toggle-window" => return Some(TaskbarAction::ToggleWindow),
            "--focus" | "/focus" => return Some(TaskbarAction::FocusWindow),
            _ => {}
        }
    }
    None
}

pub fn restore_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn toggle_main_window_visibility(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        if visible && !minimized {
            let _ = window.hide();
        } else {
            restore_main_window(app);
        }
    }
}

#[cfg(target_os = "windows")]
pub fn dispatch_taskbar_action(app: &AppHandle, action: TaskbarAction) {
    match action {
        TaskbarAction::FocusWindow => {
            restore_main_window(app);
        }
        TaskbarAction::ToggleWindow => {
            toggle_main_window_visibility(app);
        }
        TaskbarAction::NewQuery => {
            restore_main_window(app);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.emit("app://tray-new-query", ());
            }
        }
        TaskbarAction::OpenSettings => {
            restore_main_window(app);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.emit("app://tray-open-settings", ());
            }
        }
    }
}

#[tauri::command]
pub fn take_pending_startup_action(state: State<'_, PendingStartupAction>) -> Option<String> {
    let mut guard = state.0.lock().ok()?;
    guard.take().map(|a| a.as_wire_str().to_string())
}

#[cfg(target_os = "windows")]
mod win_impl {
    use super::*;
    use windows::core::{HSTRING, Interface, PCWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_ALREADY_EXISTS, ERROR_PIPE_CONNECTED, GetLastError, HANDLE,
        INVALID_HANDLE_VALUE, PROPERTYKEY,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_GENERIC_WRITE, FILE_SHARE_NONE, OPEN_EXISTING, PIPE_ACCESS_INBOUND,
        ReadFile, WriteFile,
    };
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize,
    };
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE,
        PIPE_WAIT,
    };
    use windows::Win32::System::Threading::CreateMutexW;
    use windows::Win32::UI::Shell::Common::{IObjectArray, IObjectCollection};
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
    use windows::Win32::UI::Shell::{
        DestinationList, EnumerableObjectCollection, ICustomDestinationList, IShellLinkW, ShellLink,
    };
    use windows::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow};

    const SINGLE_INSTANCE_MUTEX: &str = "Local\\CueSQL_SingleInstance_Mutex_v3";
    const SINGLE_INSTANCE_PIPE: &str = "\\\\.\\pipe\\CueSQL_SingleInstance_Pipe_v3";

    // PKEY_Title: {F29F85E0-4FF9-1068-AB91-08002B27B3D9}, pid = 2
    const PKEY_TITLE: PROPERTYKEY = PROPERTYKEY {
        fmtid: windows::core::GUID::from_u128(0xf29f85e0_4ff9_1068_ab91_08002b27b3d9),
        pid: 2,
    };

    pub struct SingleInstanceGuard(HANDLE);

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() && self.0 != HANDLE::default() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    fn send_action_to_primary(action: TaskbarAction) -> bool {
        let pipe_name = HSTRING::from(SINGLE_INSTANCE_PIPE);
        let msg = action.as_wire_str().as_bytes();
        for _ in 0..8 {
            unsafe {
                let handle = CreateFileW(
                    PCWSTR(pipe_name.as_ptr()),
                    FILE_GENERIC_WRITE.0,
                    FILE_SHARE_NONE,
                    None,
                    OPEN_EXISTING,
                    Default::default(),
                    None,
                );
                if let Ok(h) = handle {
                    if h != INVALID_HANDLE_VALUE {
                        let mut written = 0u32;
                        let _ = WriteFile(h, Some(msg), Some(&mut written), None);
                        let _ = CloseHandle(h);
                        let _ = AllowSetForegroundWindow(ASFW_ANY);
                        return written > 0;
                    }
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(60));
        }
        false
    }

    /// 尝试获取单实例锁；若已有实例运行，则将动作转发至主实例后返回 None
    pub fn acquire_single_instance_or_forward(action: TaskbarAction) -> Option<SingleInstanceGuard> {
        let mutex_name = HSTRING::from(SINGLE_INSTANCE_MUTEX);
        unsafe {
            let handle = match CreateMutexW(None, false, PCWSTR(mutex_name.as_ptr())) {
                Ok(h) => h,
                Err(_) => return Some(SingleInstanceGuard(HANDLE::default())),
            };
            if GetLastError() == ERROR_ALREADY_EXISTS {
                let _ = send_action_to_primary(action);
                let _ = CloseHandle(handle);
                return None;
            }
            Some(SingleInstanceGuard(handle))
        }
    }

    pub fn spawn_single_instance_listener(app: AppHandle) {
        std::thread::spawn(move || {
            let pipe_name = HSTRING::from(SINGLE_INSTANCE_PIPE);
            loop {
                unsafe {
                    let pipe = CreateNamedPipeW(
                        PCWSTR(pipe_name.as_ptr()),
                        PIPE_ACCESS_INBOUND,
                        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                        4,
                        256,
                        256,
                        0,
                        None,
                    );
                    if pipe.is_invalid() {
                        std::thread::sleep(std::time::Duration::from_millis(400));
                        continue;
                    }
                    let connected = ConnectNamedPipe(pipe, None).is_ok()
                        || GetLastError() == ERROR_PIPE_CONNECTED;
                    if connected {
                        let mut buf = [0u8; 128];
                        let mut read_len = 0u32;
                        if ReadFile(pipe, Some(&mut buf), Some(&mut read_len), None).is_ok()
                            && read_len > 0
                        {
                            let raw = String::from_utf8_lossy(&buf[..read_len as usize]);
                            let action = TaskbarAction::from_wire_str(&raw);
                            let handle_for_main = app.clone();
                            let _ = app.run_on_main_thread(move || {
                                dispatch_taskbar_action(&handle_for_main, action);
                            });
                        }
                        let _ = DisconnectNamedPipe(pipe);
                    }
                    let _ = CloseHandle(pipe);
                }
            }
        });
    }

    fn create_jump_task(
        exe_path: &str,
        args: &str,
        title: &str,
        description: &str,
    ) -> windows::core::Result<IShellLinkW> {
        unsafe {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            let exe_h = HSTRING::from(exe_path);
            let args_h = HSTRING::from(args);
            let desc_h = HSTRING::from(description);

            link.SetPath(PCWSTR(exe_h.as_ptr()))?;
            link.SetArguments(PCWSTR(args_h.as_ptr()))?;
            link.SetDescription(PCWSTR(desc_h.as_ptr()))?;
            link.SetIconLocation(PCWSTR(exe_h.as_ptr()), 0)?;

            let store: IPropertyStore = link.cast()?;
            // 使用 windows crate 托管的 PROPVARIANT::from(&str)（内部分配 BSTR 并在 Drop 时安全清理），
            // 严禁把 Rust Vec<u16> 指针交给 PROPVARIANT，否则 PropVariantClear 会用 CoTaskMemFree 释放 Rust 堆导致 0xc0000374
            let pv = PROPVARIANT::from(title);
            store.SetValue(&PKEY_TITLE, &pv)?;
            store.Commit()?;
            Ok(link)
        }
    }

    pub(super) fn register_jump_list_on_current_thread(commit: bool) -> windows::core::Result<()> {
        let exe = std::env::current_exe()
            .map_err(|e| windows::core::Error::from(std::io::Error::other(e.to_string())))?;
        let exe_str = exe.to_string_lossy().into_owned();

        unsafe {
            let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let should_uninit = hr.is_ok();

            let result: windows::core::Result<()> = (|| {
                let dest_list: ICustomDestinationList =
                    CoCreateInstance(&DestinationList, None, CLSCTX_INPROC_SERVER)?;
                let mut min_slots = 0u32;
                let _removed: IObjectArray = dest_list.BeginList(&mut min_slots)?;

                let collection: IObjectCollection =
                    CoCreateInstance(&EnumerableObjectCollection, None, CLSCTX_INPROC_SERVER)?;

                let t1 = create_jump_task(
                    &exe_str,
                    "--new-query",
                    "新建 SQL 查询",
                    "打开 CueSQL 并新建 SQL 查询标签页",
                )?;
                let t2 = create_jump_task(
                    &exe_str,
                    "--open-settings",
                    "打开设置中心",
                    "打开 CueSQL 外观主题、背景与工作台设置",
                )?;
                let t3 = create_jump_task(
                    &exe_str,
                    "--toggle-window",
                    "显示 / 隐藏窗口",
                    "快速切换 CueSQL 主窗口显示状态",
                )?;

                collection.AddObject(&t1)?;
                collection.AddObject(&t2)?;
                collection.AddObject(&t3)?;

                let tasks_arr: IObjectArray = collection.cast()?;
                dest_list.AddUserTasks(&tasks_arr)?;
                if commit {
                    dest_list.CommitList()?;
                } else {
                    let _ = dest_list.AbortList();
                }
                Ok(())
            })();

            if should_uninit {
                CoUninitialize();
            }
            result
        }
    }

    /// 在独立后台 STA 线程异步注册 Windows 任务栏 Jump List，避免干扰主线程 / WebView2 的 COM 状态
    pub fn init_taskbar_jump_list() {
        let _ = std::thread::Builder::new()
            .name("cuesql-jumplist".into())
            .spawn(|| {
                if let Err(err) = register_jump_list_on_current_thread(true) {
                    eprintln!("[CueSQL] 注册 Windows 任务栏 Jump List 失败: {}", err);
                }
            });
    }
}

#[cfg(not(target_os = "windows"))]
mod win_impl {
    use super::*;
    pub struct SingleInstanceGuard;
    pub fn acquire_single_instance_or_forward(_action: TaskbarAction) -> Option<SingleInstanceGuard> {
        Some(SingleInstanceGuard)
    }
    pub fn spawn_single_instance_listener(_app: AppHandle) {}
}

#[cfg(target_os = "windows")]
pub use win_impl::init_taskbar_jump_list;
pub use win_impl::{
    acquire_single_instance_or_forward, spawn_single_instance_listener,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_taskbar_action_from_args() {
        assert_eq!(
            parse_taskbar_action_from_args(["CueSQL.exe"]),
            None
        );
        assert_eq!(
            parse_taskbar_action_from_args(["CueSQL.exe", "--new-query"]),
            Some(TaskbarAction::NewQuery)
        );
        assert_eq!(
            parse_taskbar_action_from_args(["CueSQL.exe", "--OPEN-SETTINGS"]),
            Some(TaskbarAction::OpenSettings)
        );
        assert_eq!(
            parse_taskbar_action_from_args(["CueSQL.exe", "/toggle-window"]),
            Some(TaskbarAction::ToggleWindow)
        );
        assert_eq!(
            parse_taskbar_action_from_args(["CueSQL.exe", "--unknown", "--focus"]),
            Some(TaskbarAction::FocusWindow)
        );
        assert_eq!(
            TaskbarAction::from_wire_str(TaskbarAction::NewQuery.as_wire_str()),
            TaskbarAction::NewQuery
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_windows_jump_list_com_and_propvariant_no_heap_corruption() {
        // 在独立线程中真实初始化 STA COM，执行 ShellLink + IPropertyStore(PROPVARIANT) + ICustomDestinationList
        // 验证跨多次连续构建与释放不会触发 0xc0000374 (STATUS_HEAP_CORRUPTION)
        let handle = std::thread::spawn(|| {
            win_impl::register_jump_list_on_current_thread(false)
        });
        let res = handle.join().expect("Jump List COM 线程不应 panic");
        assert!(res.is_ok(), "Win32 Jump List COM 初始化链路失败: {:?}", res);
    }
}
