//! Own only the HWND belonging to the Velotype process started for this draft.
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{
    process::Child,
    ptr::null_mut,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*,
    UI::{HiDpi::*, WindowsAndMessaging::*},
};

struct Find {
    pid: u32,
    window: HWND,
}
unsafe extern "system" fn find_window(hwnd: HWND, arg: LPARAM) -> i32 {
    // EnumWindows calls synchronously; arg points at the stack object in tick().
    unsafe {
        let found = &mut *(arg as *mut Find);
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == found.pid && GetWindow(hwnd, GW_OWNER).is_null() && IsWindowVisible(hwnd) != 0 {
            let mut r = RECT::default();
            if GetClientRect(hwnd, &mut r) != 0 && r.right > 200 && r.bottom > 100 {
                found.window = hwnd;
                return 0;
            }
        }
    }
    1
}
pub struct Editor {
    child: Child,
    hwnd: HWND,
    parent: HWND,
    original: i32,
    started: Instant,
    rect: Option<[i32; 4]>,
}
impl Editor {
    pub fn new(child: Child) -> Self {
        Self {
            child,
            hwnd: null_mut(),
            parent: null_mut(),
            original: 0,
            started: Instant::now(),
            rect: None,
        }
    }
    pub fn attached(&self) -> bool {
        !self.hwnd.is_null() && self.owns_window() && unsafe { GetParent(self.hwnd) == self.parent }
    }
    fn owns_window(&self) -> bool {
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(self.hwnd, &mut pid);
        }
        pid == self.child.id()
    }
    pub fn tick(&mut self, host: HWND) -> Result<bool, String> {
        if self.child.try_wait().map_err(|e| e.to_string())?.is_some() {
            return Err("Velotype 已关闭，已保存的副本仍可导入".into());
        }
        if !self.hwnd.is_null() {
            return if self.attached() {
                Ok(false)
            } else {
                Err("编辑窗口已关闭".into())
            };
        }
        let mut f = Find {
            pid: self.child.id(),
            window: null_mut(),
        };
        unsafe {
            EnumWindows(Some(find_window), &mut f as *mut _ as isize);
            let hwnd = f.window;
            if hwnd.is_null() {
                if self.started.elapsed() > Duration::from_secs(15) {
                    return Err(
                        "未找到可嵌入的编辑窗口，请检查 Velotype 是否有待处理的对话框".into(),
                    );
                }
                return Ok(false);
            }
            if AreDpiAwarenessContextsEqual(
                GetWindowDpiAwarenessContext(host),
                GetWindowDpiAwarenessContext(hwnd),
            ) == 0
            {
                return Err("窗口 DPI 模式不兼容，保留独立编辑窗口".into());
            }
            self.original = GetWindowLongW(hwnd, GWL_STYLE);
            let style = (self.original as u32
                & !(WS_POPUP
                    | WS_CAPTION
                    | WS_THICKFRAME
                    | WS_MINIMIZEBOX
                    | WS_MAXIMIZEBOX
                    | WS_SYSMENU))
                | WS_CHILD;
            ShowWindow(hwnd, SW_HIDE);
            SetWindowLongW(hwnd, GWL_STYLE, style as i32);
            SetParent(hwnd, host);
            if GetParent(hwnd) != host {
                SetWindowLongW(hwnd, GWL_STYLE, self.original);
                ShowWindow(hwnd, SW_SHOW);
                return Err("Windows 无法嵌入，已保留独立窗口".into());
            }
            self.hwnd = hwnd;
            self.parent = host;
            Ok(true)
        }
    }
    pub fn place(&mut self, b: gpui::Bounds<gpui::Pixels>, scale: f32) {
        let r = [b.origin.x, b.origin.y, b.size.width, b.size.height]
            .map(|v| (f32::from(v) * scale).round() as i32);
        if self.rect == Some(r) || !self.attached() {
            return;
        }
        if r[2] < 1 || r[3] < 1 {
            self.hide();
            return;
        }
        unsafe {
            if SetWindowPos(
                self.hwnd,
                HWND_TOP,
                r[0],
                r[1],
                r[2],
                r[3],
                SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
            ) != 0
            {
                self.rect = Some(r)
            }
        }
    }
    pub fn hide(&mut self) {
        if self.rect.take().is_some() && self.attached() {
            unsafe {
                ShowWindow(self.hwnd, SW_HIDE);
            }
        }
    }
    // Never kill a process containing unsaved edits when closing the host.
    pub fn detach(&mut self) {
        if self.attached() {
            unsafe {
                SetParent(self.hwnd, null_mut());
                SetWindowLongW(self.hwnd, GWL_STYLE, self.original);
                SetWindowPos(
                    self.hwnd,
                    HWND_TOP,
                    80,
                    80,
                    940,
                    680,
                    SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                );
            }
        }
        self.hwnd = null_mut()
    }
    #[cfg(debug_assertions)]
    pub fn close_test(mut self) {
        let h = self.hwnd;
        self.detach();
        unsafe {
            PostMessageW(h, WM_CLOSE, 0, 0);
        }
    }
    #[cfg(debug_assertions)]
    pub fn verify(&self, show: bool) {
        assert!(self.attached());
        assert_eq!(self.rect.is_some(), show);
        let mut rect = RECT::default();
        unsafe {
            assert_ne!(GetClientRect(self.hwnd, &mut rect), 0);
            assert!(rect.right > 200 && rect.bottom > 100);
            if let Some([_, _, w, h]) = self.rect {
                assert_eq!((w, h), (rect.right, rect.bottom));
            }
            assert_ne!(GetWindowLongW(self.hwnd, GWL_STYLE) as u32 & WS_CHILD, 0);
            eprintln!(
                "EMBED pid={} child={}x{}",
                self.child.id(),
                rect.right,
                rect.bottom
            );
        }
    }
}
impl Drop for Editor {
    fn drop(&mut self) {
        self.detach()
    }
}
pub fn host(window: &gpui::Window) -> HWND {
    match HasWindowHandle::window_handle(window).unwrap().as_raw() {
        RawWindowHandle::Win32(w) => w.hwnd.get() as HWND,
        _ => unreachable!(),
    }
}
