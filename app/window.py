"""Finds the Air Drag window and gives it a normal wide shape, without taking focus.

python app/window.py second    moves it to the second monitor
"""
import ctypes
import sys
import time
from ctypes import wintypes as w

user = ctypes.WinDLL("user32", use_last_error=True)
user.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
user.MonitorFromWindow.restype = w.HMONITOR
user.MonitorFromWindow.argtypes = [w.HWND, w.DWORD]
user.SetWindowPos.argtypes = [w.HWND, w.HWND] + [ctypes.c_int] * 4 + [w.UINT]
ENUM = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
MON = ctypes.WINFUNCTYPE(w.BOOL, w.HMONITOR, w.HDC, ctypes.POINTER(w.RECT), w.LPARAM)


class Info(ctypes.Structure):
    _fields_ = [("size", w.DWORD), ("mon", w.RECT), ("work", w.RECT), ("flags", w.DWORD)]


user.GetMonitorInfoW.argtypes = [w.HMONITOR, ctypes.POINTER(Info)]
user.EnumDisplayMonitors.argtypes = [w.HDC, ctypes.c_void_p, MON, w.LPARAM]


def app_windows():
    """Edge or Chrome app windows titled Air Drag (not the console, not browser tabs)."""
    found = []

    def each(h, _):
        title, cls = ctypes.create_unicode_buffer(100), ctypes.create_unicode_buffer(100)
        user.GetWindowTextW(h, title, 100)
        user.GetClassNameW(h, cls, 100)
        if user.IsWindowVisible(h) and title.value == "Air Drag" and cls.value.startswith("Chrome_WidgetWin"):
            found.append(h)
        return True
    user.EnumWindows(ENUM(each), 0)
    return found


def monitor_info(m):
    i = Info()
    i.size = ctypes.sizeof(i)
    user.GetMonitorInfoW(m, ctypes.byref(i))
    return i


def second_monitor():
    others = []

    def each(m, *_):
        i = monitor_info(m)
        if not i.flags & 1:
            others.append(i)
        return True
    user.EnumDisplayMonitors(None, None, MON(each), 0)
    return others[0] if others else None


def shape(h, info=None):
    """Make the window 16:9, filling most of a monitor. Leaves focus where it is."""
    if user.IsIconic(h) or user.IsZoomed(h) and not info:
        return
    if user.IsZoomed(h):
        user.ShowWindow(h, 4)        # restore without activating
    a = (info or monitor_info(user.MonitorFromWindow(h, 2))).work
    aw, ah = a.right - a.left, a.bottom - a.top
    cw = int(min(aw * 0.92, ah * 0.94 * 16 / 9))
    ch = int(cw * 9 / 16)
    user.SetWindowPos(h, None, a.left + (aw - cw) // 2, a.top + (ah - ch) // 2, cw, ch, 0x4 | 0x10)


def widen_new(before, wait=8):
    """Wait for a newly opened window and widen it if it came up tall."""
    user.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    end = time.time() + wait
    while time.time() < end:
        for h in set(app_windows()) - set(before):
            r = w.RECT()
            user.GetWindowRect(h, ctypes.byref(r))
            if (r.right - r.left) < 1.35 * (r.bottom - r.top):
                shape(h)
            return True
        time.sleep(0.2)
    return False


if __name__ == "__main__":
    user.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    target = second_monitor() if "second" in sys.argv else None
    for win in app_windows():
        shape(win, target)
        r = w.RECT()
        user.GetWindowRect(win, ctypes.byref(r))
        print("window at", r.left, r.top, "size", r.right - r.left, "x", r.bottom - r.top,
              "focused:", user.GetForegroundWindow() == win)
