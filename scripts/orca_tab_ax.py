#!/usr/bin/env python3
"""Orca 顶部聊天标签页无障碍辅助脚本（纯标准库 ctypes，零剪贴板、不切外部窗口）。

设计原则（严格遵守不抢外部焦点底线）：
1. select-index <1..9>: 直接向 Orca 进程发送 Ctrl+<1..9>（对应 Orca 原生 tab.selectByIndex，
   由 Electron 主进程 before-input-event 统一拦截并派发 ui:jumpToTabIndex，含侧边栏聚焦态），
   零鼠标移动、零标题匹配误差、不受多屏坐标与长对话无障碍树规模影响。
2. focus <title> [--no-pointer] [fallback...]: 在当前 Orca 主窗口顶部标签栏定位目标标签（用于分屏多组、>9 个标签或兜底）。
   Orca 的 SortableTab 只响应 onPointerDown+pointerup 与聚焦态按键，不绑定 onClick（AXPress 无效）。
   激活策略：
   - 仅当允许指针（未传 --no-pointer）且 Orca 位于前台（AXFrontmost=True）时，取标签标题安全坐标（严格避开右侧关闭按钮并用
     AXUIElementCopyElementAtPosition 复核），经 kCGSessionEventTap + HIDSystemState 事件源依次发送
     MouseMoved -> LeftMouseDown(clickState=1) -> LeftMouseUp(clickState=1)，再立即复原指针。
   - 若传入 --no-pointer 或 Orca 不在前台，绝不发全局鼠标事件，仅在 AXFocused 严格验证已落到目标标签本身时用 PID 定向发 Space。
3. close-visible <title>: 仅查找当前已显示的顶部标签栏里对应的「关闭选项卡 <title>」按钮并发 AXPress；
   关闭按钮原生绑定 onClick，AXPress 即可零鼠标移动关闭，绝不切工作区或抢焦点。
4. list: 读取当前 Orca 顶部标签栏的标签列表（供调试与核对）。
"""
from __future__ import annotations

import ctypes
import json
import re
import subprocess
import sys
import time

_K_CF_STRING_UTF8 = 0x08000100
_K_CF_NUMBER_SINT64 = 4
_K_AX_VALUE_CGPOINT = 1
_K_AX_VALUE_CGSIZE = 2

_VAULT_TAB_TITLES = ('智能体', 'Agents')
_VAULT_SEARCH_HINTS = ('搜索会话', 'Search sessions')
_VAULT_CLEAR_TITLES = ('清除搜索', 'Clear search')
_VAULT_SCOPE_WORKSPACE = ('工作区', 'Workspace')
_VAULT_SCOPE_ALL = ('全部', 'All')
_VAULT_SCOPE_ALL_NAMES = ('工作区', '项目', '全部', 'Workspace', 'Project', 'All')
_VAULT_DIRECT_BUTTONS = (
    '在工作树中恢复',
    'Resume in worktree',
    '跳转到原始窗格',
    'Jump to Original Pane',
)
_VAULT_RESUME_BTN_PRIORITY = _VAULT_DIRECT_BUTTONS + ('在新标签页中恢复', 'Resume in new tab')
_VAULT_DETAILS_SUFFIXES = (' 会话详情', ' session details', ' Session Details')

_K_CG_SESSION_EVENT_TAP = 1
_K_CG_EVENT_SOURCE_HID_SYSTEM_STATE = 1
_K_CG_EVENT_LEFT_MOUSE_DOWN = 1
_K_CG_EVENT_LEFT_MOUSE_UP = 2
_K_CG_EVENT_MOUSE_MOVED = 5
_K_CG_MOUSE_BUTTON_LEFT = 0
_K_CG_MOUSE_EVENT_CLICK_STATE = 1
_K_CG_EVENT_FLAG_MASK_CONTROL = 0x40000
_KEY_SPACE = 49
_DIGIT_KEYCODES = {
    1: 18,
    2: 19,
    3: 20,
    4: 21,
    5: 23,
    6: 22,
    7: 26,
    8: 28,
    9: 25,
}


class _CGPoint(ctypes.Structure):
    _fields_ = [('x', ctypes.c_double), ('y', ctypes.c_double)]


class _CGSize(ctypes.Structure):
    _fields_ = [('w', ctypes.c_double), ('h', ctypes.c_double)]


def _compute_safe_click_point(tab: dict) -> tuple[float, float] | None:
    """计算标签页上严格避开右侧关闭按钮的安全点击坐标（优先命中标题文本区域）。"""
    pos = tab.get('pos')
    sz = tab.get('size')
    if not pos or not sz:
        return None
    x, y = float(pos[0]), float(pos[1])
    w, h = float(sz[0]), float(sz[1])
    if w < 12.0 or h < 8.0:
        return None

    close_pos = tab.get('closePos')
    close_sz = tab.get('closeSize')
    min_x = x + 4.0
    if close_pos and float(close_pos[0]) > x + 12.0:
        max_x = min(x + w - 4.0, float(close_pos[0]) - 8.0)
    else:
        max_x = x + w - 24.0
    if max_x < min_x:
        return None

    label_pos = tab.get('labelPos')
    label_sz = tab.get('labelSize')
    if (
        label_pos
        and label_sz
        and float(label_sz[0]) >= 4.0
        and float(label_sz[1]) >= 4.0
        and float(label_pos[0]) >= x
        and float(label_pos[0]) < max_x
    ):
        cx = min(float(label_pos[0]) + float(label_sz[0]) * 0.5, max_x)
        cx = max(cx, min_x)
        cy = float(label_pos[1]) + float(label_sz[1]) * 0.5
    else:
        cx = min(x + w * 0.35, (min_x + max_x) * 0.5)
        cx = max(cx, min_x)
        cy = y + h * 0.5

    cy = max(y + 2.0, min(cy, y + h - 2.0))

    # 双重保护：确认计算出的点绝不落入关闭按钮区域（含 4px 缓冲）
    if close_pos:
        cpx, cpy = float(close_pos[0]), float(close_pos[1])
        cw = float(close_sz[0]) if close_sz else 16.0
        ch = float(close_sz[1]) if close_sz else 16.0
        if (cpx - 4.0) <= cx <= (cpx + cw + 4.0) and (cpy - 4.0) <= cy <= (cpy + ch + 4.0):
            return None

    return (cx, cy)


def _is_close_button_title(title: str) -> bool:
    t = (title or '').strip()
    return t.startswith('关闭选项卡 ') or t.startswith('Close tab ')


class _LostForeground(Exception):
    pass


def _clean_tab_title(title):
    title = re.split(r'(?:关闭选项卡 |Close tab )', title, maxsplit=1)[0].strip()
    return re.sub(r'^(?:(?:未读的智能体完成|工作中)\s*)+', '', title).strip()


class _OrcaAX:
    def __init__(self):
        self.cf = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
        self.ax = ctypes.CDLL('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
        self.cg = ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
        self.libproc = ctypes.CDLL('/usr/lib/libSystem.B.dylib')
        self._tab_bar_container = None
        self._tab_bar_epoch = None
        self._bind()
        self._cf_true = ctypes.c_void_p.in_dll(self.cf, 'kCFBooleanTrue').value

    def _bind(self):
        cf, ax, cg, libproc = self.cf, self.ax, self.cg, self.libproc
        libproc.proc_listallpids.argtypes = [ctypes.c_void_p, ctypes.c_int]
        libproc.proc_listallpids.restype = ctypes.c_int
        libproc.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        libproc.proc_pidpath.restype = ctypes.c_int
        cf.CFRelease.argtypes = [ctypes.c_void_p]
        cf.CFRelease.restype = None
        cf.CFRetain.argtypes = [ctypes.c_void_p]
        cf.CFRetain.restype = ctypes.c_void_p
        cf.CFEqual.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        cf.CFEqual.restype = ctypes.c_bool
        cf.CFGetTypeID.argtypes = [ctypes.c_void_p]
        cf.CFGetTypeID.restype = ctypes.c_ulong
        cf.CFStringGetTypeID.argtypes = []
        cf.CFStringGetTypeID.restype = ctypes.c_ulong
        cf.CFArrayGetTypeID.argtypes = []
        cf.CFArrayGetTypeID.restype = ctypes.c_ulong
        cf.CFBooleanGetTypeID.argtypes = []
        cf.CFBooleanGetTypeID.restype = ctypes.c_ulong
        cf.CFBooleanGetValue.argtypes = [ctypes.c_void_p]
        cf.CFBooleanGetValue.restype = ctypes.c_bool
        cf.CFNumberGetTypeID.argtypes = []
        cf.CFNumberGetTypeID.restype = ctypes.c_ulong
        cf.CFNumberGetValue.argtypes = [ctypes.c_void_p, ctypes.c_long, ctypes.c_void_p]
        cf.CFNumberGetValue.restype = ctypes.c_bool
        cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
        cf.CFStringCreateWithCString.restype = ctypes.c_void_p
        cf.CFStringGetLength.argtypes = [ctypes.c_void_p]
        cf.CFStringGetLength.restype = ctypes.c_long
        cf.CFStringGetMaximumSizeForEncoding.argtypes = [ctypes.c_long, ctypes.c_uint32]
        cf.CFStringGetMaximumSizeForEncoding.restype = ctypes.c_long
        cf.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
        cf.CFStringGetCString.restype = ctypes.c_bool
        cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]
        cf.CFArrayGetCount.restype = ctypes.c_long
        cf.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
        cf.CFArrayGetValueAtIndex.restype = ctypes.c_void_p

        ax.AXIsProcessTrustedWithOptions.argtypes = [ctypes.c_void_p]
        ax.AXIsProcessTrustedWithOptions.restype = ctypes.c_bool
        ax.AXUIElementCreateApplication.argtypes = [ctypes.c_int32]
        ax.AXUIElementCreateApplication.restype = ctypes.c_void_p
        ax.AXUIElementCreateSystemWide.argtypes = []
        ax.AXUIElementCreateSystemWide.restype = ctypes.c_void_p
        ax.AXUIElementSetMessagingTimeout.argtypes = [ctypes.c_void_p, ctypes.c_float]
        ax.AXUIElementSetMessagingTimeout.restype = ctypes.c_int32
        ax.AXUIElementCopyAttributeValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
        ax.AXUIElementCopyAttributeValue.restype = ctypes.c_int32
        ax.AXUIElementSetAttributeValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
        ax.AXUIElementSetAttributeValue.restype = ctypes.c_int32
        ax.AXUIElementCopyActionNames.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
        ax.AXUIElementCopyActionNames.restype = ctypes.c_int32
        ax.AXUIElementPerformAction.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        ax.AXUIElementPerformAction.restype = ctypes.c_int32
        ax.AXUIElementCopyElementAtPosition.argtypes = [
            ctypes.c_void_p, ctypes.c_float, ctypes.c_float, ctypes.POINTER(ctypes.c_void_p),
        ]
        ax.AXUIElementCopyElementAtPosition.restype = ctypes.c_int32
        ax.AXValueGetTypeID.argtypes = []
        ax.AXValueGetTypeID.restype = ctypes.c_ulong
        ax.AXValueGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int32, ctypes.c_void_p]
        ax.AXValueGetValue.restype = ctypes.c_bool

        cg.CGEventSourceCreate.argtypes = [ctypes.c_uint32]
        cg.CGEventSourceCreate.restype = ctypes.c_void_p
        cg.CGEventCreate.argtypes = [ctypes.c_void_p]
        cg.CGEventCreate.restype = ctypes.c_void_p
        cg.CGEventGetLocation.argtypes = [ctypes.c_void_p]
        cg.CGEventGetLocation.restype = _CGPoint
        cg.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, _CGPoint, ctypes.c_uint32]
        cg.CGEventCreateMouseEvent.restype = ctypes.c_void_p
        cg.CGEventSetFlags.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
        cg.CGEventSetFlags.restype = None
        cg.CGEventSetIntegerValueField.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int64]
        cg.CGEventSetIntegerValueField.restype = None
        cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
        cg.CGEventPost.restype = None
        cg.CGEventCreateKeyboardEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint16, ctypes.c_bool]
        cg.CGEventCreateKeyboardEvent.restype = ctypes.c_void_p
        cg.CGEventPostToPid.argtypes = [ctypes.c_int32, ctypes.c_void_p]
        cg.CGEventPostToPid.restype = None
        cg.CGWarpMouseCursorPosition.argtypes = [_CGPoint]
        cg.CGWarpMouseCursorPosition.restype = ctypes.c_int32
        cg.CGAssociateMouseAndMouseCursorPosition.argtypes = [ctypes.c_bool]
        cg.CGAssociateMouseAndMouseCursorPosition.restype = ctypes.c_int32

    def is_trusted(self) -> bool:
        return bool(self.ax.AXIsProcessTrustedWithOptions(None))

    def _cfstr(self, s: str):
        return self.cf.CFStringCreateWithCString(None, s.encode('utf-8'), _K_CF_STRING_UTF8)

    def _to_str(self, ref) -> str:
        if not ref or self.cf.CFGetTypeID(ref) != self.cf.CFStringGetTypeID():
            return ''
        length = self.cf.CFStringGetLength(ref)
        cap = self.cf.CFStringGetMaximumSizeForEncoding(length, _K_CF_STRING_UTF8) + 1
        buf = ctypes.create_string_buffer(max(cap, 16))
        if self.cf.CFStringGetCString(ref, buf, len(buf), _K_CF_STRING_UTF8):
            return buf.value.decode('utf-8', 'replace')
        return ''

    def _attr(self, el, name: str):
        key = self._cfstr(name)
        out = ctypes.c_void_p()
        try:
            if self.ax.AXUIElementCopyAttributeValue(el, key, ctypes.byref(out)) == 0 and out.value:
                return out.value
            return None
        finally:
            self.cf.CFRelease(key)

    def _attr_str(self, el, name: str) -> str:
        ref = self._attr(el, name)
        if not ref:
            return ''
        try:
            return self._to_str(ref)
        finally:
            self.cf.CFRelease(ref)

    def _attr_bool(self, el, name: str) -> bool:
        ref = self._attr(el, name)
        if not ref:
            return False
        try:
            tid = self.cf.CFGetTypeID(ref)
            if tid == self.cf.CFBooleanGetTypeID():
                return bool(self.cf.CFBooleanGetValue(ref))
            if tid == self.cf.CFNumberGetTypeID():
                out = ctypes.c_int64(0)
                if self.cf.CFNumberGetValue(ref, _K_CF_NUMBER_SINT64, ctypes.byref(out)):
                    return out.value != 0
            return False
        finally:
            self.cf.CFRelease(ref)

    def _set_attr_str(self, el, name: str, value: str) -> bool:
        key = self._cfstr(name)
        val = self._cfstr(value)
        try:
            return self.ax.AXUIElementSetAttributeValue(el, key, val) == 0
        finally:
            self.cf.CFRelease(key)
            self.cf.CFRelease(val)

    def _point(self, el) -> tuple[float, float] | None:
        ref = self._attr(el, 'AXPosition')
        if not ref:
            return None
        try:
            if self.cf.CFGetTypeID(ref) != self.ax.AXValueGetTypeID():
                return None
            pt = _CGPoint()
            if self.ax.AXValueGetValue(ref, _K_AX_VALUE_CGPOINT, ctypes.byref(pt)):
                return (pt.x, pt.y)
            return None
        finally:
            self.cf.CFRelease(ref)

    def _size(self, el) -> tuple[float, float] | None:
        ref = self._attr(el, 'AXSize')
        if not ref:
            return None
        try:
            if self.cf.CFGetTypeID(ref) != self.ax.AXValueGetTypeID():
                return None
            sz = _CGSize()
            if self.ax.AXValueGetValue(ref, _K_AX_VALUE_CGSIZE, ctypes.byref(sz)):
                return (sz.w, sz.h)
            return None
        finally:
            self.cf.CFRelease(ref)

    def _children(self, el) -> list[int]:
        ref = self._attr(el, 'AXChildren')
        if not ref:
            return []
        try:
            if self.cf.CFGetTypeID(ref) != self.cf.CFArrayGetTypeID():
                return []
            cnt = self.cf.CFArrayGetCount(ref)
            out = []
            for i in range(cnt):
                child = self.cf.CFArrayGetValueAtIndex(ref, i)
                if child:
                    self.cf.CFRetain(child)
                    out.append(child)
            return out
        finally:
            self.cf.CFRelease(ref)

    def _has_press(self, el) -> bool:
        arr = ctypes.c_void_p()
        if self.ax.AXUIElementCopyActionNames(el, ctypes.byref(arr)) != 0 or not arr.value:
            return False
        try:
            cnt = self.cf.CFArrayGetCount(arr.value)
            for i in range(cnt):
                if self._to_str(self.cf.CFArrayGetValueAtIndex(arr.value, i)) == 'AXPress':
                    return True
            return False
        finally:
            self.cf.CFRelease(arr.value)

    def press(self, el) -> bool:
        key = self._cfstr('AXPress')
        try:
            return self.ax.AXUIElementPerformAction(el, key) == 0
        finally:
            self.cf.CFRelease(key)

    def _check_frontmost(self, pid):
        if getattr(self, 'require_frontmost', False) and not self.is_frontmost(pid):
            raise _LostForeground()

    def select_tab_index(self, pid: int, index_1based: int) -> tuple[bool, str]:
        """发送 Ctrl+<1..9> 到 Orca 主进程（原生 tab.selectByIndex），零鼠标移动。"""
        keycode = _DIGIT_KEYCODES.get(index_1based)
        if keycode is None:
            return False, 'index_out_of_range'
        down = self.cg.CGEventCreateKeyboardEvent(None, keycode, True)
        up = self.cg.CGEventCreateKeyboardEvent(None, keycode, False)
        if not down or not up:
            if down:
                self.cf.CFRelease(down)
            if up:
                self.cf.CFRelease(up)
            return False, 'key_event_failed'
        try:
            self.cg.CGEventSetFlags(down, _K_CG_EVENT_FLAG_MASK_CONTROL)
            self.cg.CGEventSetFlags(up, _K_CG_EVENT_FLAG_MASK_CONTROL)
            self._check_frontmost(pid)
            self.cg.CGEventPostToPid(int(pid), down)
            time.sleep(0.006)
            self.cg.CGEventPostToPid(int(pid), up)
            return True, 'ctrl_digit'
        finally:
            self.cf.CFRelease(down)
            self.cf.CFRelease(up)

    def close_focused_tab(self, pid: int) -> tuple[bool, str]:
        """发送 Cmd+W 到 Orca 主进程关闭当前聚焦标签页（零鼠标移动、不受顶栏滚动遮挡影响）。"""
        keycode_w = 13  # macOS virtual keycode for 'W'
        mask_cmd = 0x00100000  # kCGEventFlagMaskCommand
        down = self.cg.CGEventCreateKeyboardEvent(None, keycode_w, True)
        up = self.cg.CGEventCreateKeyboardEvent(None, keycode_w, False)
        if not down or not up:
            if down:
                self.cf.CFRelease(down)
            if up:
                self.cf.CFRelease(up)
            return False, 'key_event_failed'
        try:
            self.cg.CGEventSetFlags(down, mask_cmd)
            self.cg.CGEventSetFlags(up, mask_cmd)
            self._check_frontmost(pid)
            self.cg.CGEventPostToPid(int(pid), down)
            time.sleep(0.020)
            self.cg.CGEventPostToPid(int(pid), up)
            return True, 'cmd_w'
        finally:
            self.cf.CFRelease(down)
            self.cf.CFRelease(up)

    def _cursor_pos(self) -> _CGPoint | None:
        ev = self.cg.CGEventCreate(None)
        if not ev:
            return None
        try:
            return self.cg.CGEventGetLocation(ev)
        finally:
            self.cf.CFRelease(ev)

    def _element_at_is_close_btn(self, app_el, cx: float, cy: float, close_el) -> bool:
        hit = ctypes.c_void_p()
        if self.ax.AXUIElementCopyElementAtPosition(app_el, ctypes.c_float(cx), ctypes.c_float(cy), ctypes.byref(hit)) != 0 or not hit.value:
            return False
        try:
            if close_el and self.cf.CFEqual(hit.value, close_el):
                return True
            title = self._attr_str(hit.value, 'AXTitle') or self._attr_str(hit.value, 'AXDescription')
            return _is_close_button_title(title)
        finally:
            self.cf.CFRelease(hit.value)

    def _click_point_restore_cursor(self, cx: float, cy: float) -> bool:
        saved = self._cursor_pos()
        src = self.cg.CGEventSourceCreate(_K_CG_EVENT_SOURCE_HID_SYSTEM_STATE)
        pt = _CGPoint(cx, cy)
        mv = self.cg.CGEventCreateMouseEvent(src, _K_CG_EVENT_MOUSE_MOVED, pt, _K_CG_MOUSE_BUTTON_LEFT)
        down = self.cg.CGEventCreateMouseEvent(src, _K_CG_EVENT_LEFT_MOUSE_DOWN, pt, _K_CG_MOUSE_BUTTON_LEFT)
        up = self.cg.CGEventCreateMouseEvent(src, _K_CG_EVENT_LEFT_MOUSE_UP, pt, _K_CG_MOUSE_BUTTON_LEFT)
        if not mv or not down or not up:
            for ref in (mv, down, up, src):
                if ref:
                    self.cf.CFRelease(ref)
            return False
        try:
            # 清空修饰键、显式固定 clickState=1，经 Session Tap 完整派发移入->按下->松开，
            # 确保 Electron 顶栏标签页稳定触发 onPointerDown + pointerup 且不误触发双击重命名。
            for ev in (mv, down, up):
                self.cg.CGEventSetFlags(ev, 0)
            self.cg.CGEventSetIntegerValueField(down, _K_CG_MOUSE_EVENT_CLICK_STATE, 1)
            self.cg.CGEventSetIntegerValueField(up, _K_CG_MOUSE_EVENT_CLICK_STATE, 1)
            self.cg.CGEventPost(_K_CG_SESSION_EVENT_TAP, mv)
            time.sleep(0.030)
            self.cg.CGEventPost(_K_CG_SESSION_EVENT_TAP, down)
            time.sleep(0.040)
            self.cg.CGEventPost(_K_CG_SESSION_EVENT_TAP, up)
            time.sleep(0.060)
            return True
        finally:
            for ref in (mv, down, up, src):
                if ref:
                    self.cf.CFRelease(ref)
            if saved is not None:
                self.cg.CGWarpMouseCursorPosition(saved)
                self.cg.CGAssociateMouseAndMouseCursorPosition(True)

    def _focus_and_space_pid(self, pid: int, app_el, el) -> bool:
        """后台安全兜底：仅当 AXFocused 与 AXFocusedUIElement 双重确认已落到目标标签本身时发 Space。"""
        self._check_frontmost(pid)
        fkey = self._cfstr('AXFocused')
        try:
            if self.ax.AXUIElementSetAttributeValue(el, fkey, self._cf_true) != 0:
                return False
        finally:
            self.cf.CFRelease(fkey)
        if not self._attr_bool(el, 'AXFocused'):
            return False
        focused_el = self._attr(app_el, 'AXFocusedUIElement')
        if not focused_el:
            return False
        try:
            if not self.cf.CFEqual(focused_el, el):
                return False
        finally:
            self.cf.CFRelease(focused_el)
        down = self.cg.CGEventCreateKeyboardEvent(None, _KEY_SPACE, True)
        up = self.cg.CGEventCreateKeyboardEvent(None, _KEY_SPACE, False)
        if not down or not up:
            if down:
                self.cf.CFRelease(down)
            if up:
                self.cf.CFRelease(up)
            return False
        try:
            self._check_frontmost(pid)
            self.cg.CGEventPostToPid(int(pid), down)
            time.sleep(0.012)
            self.cg.CGEventPostToPid(int(pid), up)
            return True
        finally:
            self.cf.CFRelease(down)
            self.cf.CFRelease(up)

    def activate_tab(self, pid: int, tab: dict, allow_pointer: bool = True) -> tuple[bool, str]:
        """真实激活 Orca 顶部标签页（触发 SortableTab 的 onPointerDown+pointerup 或聚焦态 onKeyDown）。"""
        app_el = self.ax.AXUIElementCreateApplication(pid)
        if not app_el:
            return False, 'app_ax_failed'
        try:
            if not allow_pointer:
                if self._focus_and_space_pid(pid, app_el, tab['el']):
                    return True, 'ax_focus_space'
                return False, 'no_pointer_fallback'
            frontmost = self._attr_bool(app_el, 'AXFrontmost')
            if frontmost:
                pt = _compute_safe_click_point(tab)
                if pt is not None:
                    cx, cy = pt
                    if not self._element_at_is_close_btn(app_el, cx, cy, tab.get('closeEl')):
                        if self._click_point_restore_cursor(cx, cy):
                            return True, 'pointer_click'
            # Orca 不在前台或无法安全定位坐标时，绝不抢前台发全局鼠标点击，仅尝试严格校验过的 AX 聚焦按键
            if self._focus_and_space_pid(pid, app_el, tab['el']):
                return True, 'ax_focus_space'
            return False, 'orca_not_frontmost' if not frontmost else 'activate_failed'
        finally:
            self.cf.CFRelease(app_el)

    def _pid_path(self, pid: int) -> str:
        if pid <= 0:
            return ''
        buf = ctypes.create_string_buffer(4096)
        if self.libproc.proc_pidpath(int(pid), buf, 4096) > 0:
            return buf.value.decode('utf-8', 'replace')
        return ''

    def _is_orca_main_pid(self, pid: int) -> bool:
        p = self._pid_path(pid)
        return p.endswith('/Contents/MacOS/Orca')

    def find_orca_pid(self, preferred_pid: int | None = None) -> int | None:
        # 1. 优先核验调用方（Orca 插件 worker 的父进程）传入的宿主 PID，零子进程
        if preferred_pid and preferred_pid > 1 and self._is_orca_main_pid(preferred_pid):
            return int(preferred_pid)
        # 2. 纯 libproc 枚举本机进程路径（不依赖 pgrep、不依赖 PATH、不受子进程环境限制）
        try:
            n = self.libproc.proc_listallpids(None, 0)
            if n > 0:
                buf = (ctypes.c_int * (n + 128))()
                cnt = self.libproc.proc_listallpids(buf, ctypes.sizeof(buf))
                for i in range(max(0, cnt)):
                    pid = int(buf[i])
                    if pid > 1 and self._is_orca_main_pid(pid):
                        return pid
        except Exception:
            pass
        # 3. 最后兜底绝对路径 /usr/bin/pgrep
        try:
            out = subprocess.check_output(['/usr/bin/pgrep', '-x', 'Orca'], text=True, timeout=1.5).strip().splitlines()
            return int(out[0]) if out else None
        except Exception:
            return None

    def _find_main_window(self, app_el, owned: list[int]):
        """依次取 AXFocusedWindow -> AXMainWindow -> AXWindows 中首个有效标准窗口。"""
        for attr in ('AXFocusedWindow', 'AXMainWindow'):
            w = self._attr(app_el, attr)
            if not w:
                continue
            owned.append(w)
            pos = self._point(w)
            sz = self._size(w)
            if self._attr_str(w, 'AXRole') == 'AXWindow' and pos and sz and sz[0] > 100.0 and sz[1] > 100.0:
                return w, pos, sz

        wins_ref = self._attr(app_el, 'AXWindows')
        if not wins_ref:
            return None, None, None
        try:
            cnt = self.cf.CFArrayGetCount(wins_ref)
            for i in range(cnt):
                w = self.cf.CFArrayGetValueAtIndex(wins_ref, i)
                if not w:
                    continue
                self.cf.CFRetain(w)
                owned.append(w)
                pos = self._point(w)
                sz = self._size(w)
                if self._attr_str(w, 'AXRole') == 'AXWindow' and pos and sz and sz[0] > 100.0 and sz[1] > 100.0:
                    return w, pos, sz
        finally:
            self.cf.CFRelease(wins_ref)
        return None, None, None

    def _ensure_manual_ax(self, app_el) -> bool:
        """Electron/Chromium 重启后默认惰性关闭 DOM 无障碍树，须显式置 AXManualAccessibility=True 激活。"""
        if self._attr_bool(app_el, 'AXManualAccessibility'):
            return False
        key = self._cfstr('AXManualAccessibility')
        try:
            rc = self.ax.AXUIElementSetAttributeValue(app_el, key, self._cf_true)
        finally:
            self.cf.CFRelease(key)
        if rc == 0:
            time.sleep(0.26)
            return True
        return False

    def _tab_pill_classes(self, el):
        ref = self._attr(el, 'AXDOMClassList')
        if not ref:
            return set()
        try:
            if self.cf.CFGetTypeID(ref) == self.cf.CFArrayGetTypeID():
                return {
                    self._to_str(self.cf.CFArrayGetValueAtIndex(ref, i))
                    for i in range(self.cf.CFArrayGetCount(ref))
                }
            return set(self._to_str(ref).split())
        finally:
            self.cf.CFRelease(ref)

    def _read_active_tab_from_container(self, container, required_tabs=()):
        owned = []
        buttons = []
        active = []

        def visit(node, depth):
            if self._attr_str(node, 'AXRole') == 'AXButton':
                classes = self._tab_pill_classes(node)
                if classes & {'bg-pill-active-bg', 'bg-pill-bg'}:
                    if 'bg-pill-active-bg' in classes:
                        title = self._attr_str(node, 'AXTitle') or self._attr_str(node, 'AXDescription')
                        active.append((len(buttons), _clean_tab_title(title)))
                    buttons.append(node)
                    return
            if depth < 2:
                children = self._children(node)
                owned.extend(children)
                for child in children:
                    visit(child, depth + 1)

        try:
            visit(container, 0)
            if any(not any(self.cf.CFEqual(tab, button) for button in buttons) for tab in required_tabs):
                return None
            index, title = active[0] if active else (-1, '')
            return dict(count=len(buttons), activeIndex=index, activeCount=len(active), activeTitle=title)
        finally:
            self.release_all(owned)

    def clear_tab_bar_container(self):
        if self._tab_bar_container:
            self.cf.CFRelease(self._tab_bar_container)
            self._tab_bar_container = None

    def active_tab(self, pid, only_frontmost=False, refresh_container=False, cached_only=False, epoch=None):
        if epoch is not None and epoch != getattr(self, '_tab_bar_epoch', None):
            previous_epoch = getattr(self, '_tab_bar_epoch', None)
            if previous_epoch is not None and epoch < previous_epoch:
                return dict(ok=False, reason='stale_ax_epoch')
            self.clear_tab_bar_container()
            self._tab_bar_epoch = epoch
        if only_frontmost and not self.is_frontmost(pid):
            return dict(ok=True, frontmost=False, skipped=True)
        if self._tab_bar_container and not refresh_container:
            result = self._read_active_tab_from_container(self._tab_bar_container)
            if result and result['activeCount']:
                return dict(ok=True, frontmost=True, cached=True, **result)

        if cached_only:
            return dict(ok=False, reason='active_tab_cache_miss')
        self.clear_tab_bar_container()
        tabs, owned = self.scan_tab_bar(pid, include_all_pills=True)
        try:
            pills = [tab['el'] for tab in tabs if self._tab_pill_classes(tab['el']) & {'bg-pill-active-bg', 'bg-pill-bg'}]
            node = pills[0] if pills else None
            # A container farther up cannot contain the first button within two levels.
            for _ in range(2):
                if not node:
                    break
                node = self._attr(node, 'AXParent')
                if not node:
                    break
                owned.append(node)
                if self._attr_str(node, 'AXRole') != 'AXGroup':
                    continue
                result = self._read_active_tab_from_container(node, pills)
                if result and result['activeCount']:
                    self._tab_bar_container = self.cf.CFRetain(node)
                    return dict(ok=True, frontmost=True, cached=False, **result)
            return dict(ok=True, frontmost=True, cached=False, count=0, activeIndex=-1, activeCount=0, activeTitle='')
        finally:
            self.release_all(owned)

    def _scan_tab_bar_once(self, app_el, include_all_pills=False):
        owned: list[int] = []
        tabs: list[dict] = []
        win, win_pos, win_size = self._find_main_window(app_el, owned)
        if not win or not win_pos or not win_size:
            return tabs, owned
        wx, wy = win_pos
        ww, _ = win_size
        # 顶部标签栏 y 位于窗口顶边 0..72px 内（兼容缩放与不同顶栏高度）
        tab_max_y = wy + 72.0
        # 排除最左窗口交通灯按钮 (约 40px) 与最右边缘以外区域，兼容左右侧栏折叠态
        min_x = wx + 40.0
        max_x = wx + ww - 20.0

        queue: list[tuple[int, int]] = [(win, 0)]
        visited = 0
        while queue and visited < 2500:
            el, depth = queue.pop(0)
            visited += 1
            if depth > 28:
                continue
            pos = self._point(el)
            sz = self._size(el)
            # 剪枝：整块位于标签栏下方、已被滚出视口压成 1px 高度的聊天消息节点，或完全在左右边界外，直接跳过子树
            if depth >= 4 and pos and sz:
                if pos[1] > tab_max_y + 16.0:
                    continue
                if sz[1] <= 2.0:
                    continue
                if sz[0] > 0 and (pos[0] + sz[0] < min_x or pos[0] > max_x):
                    continue

            role = self._attr_str(el, 'AXRole')
            if role == 'AXButton' and pos and sz and wy <= pos[1] <= tab_max_y and sz[1] <= 44.0 and min_x <= pos[0] <= max_x:
                title = self._attr_str(el, 'AXTitle')
                desc = self._attr_str(el, 'AXDescription')
                combined = title or desc
                # Orca 聊天标签页的 AXButton 标题里含「关闭选项卡 」或「Close tab 」
                if ('关闭选项卡 ' in combined or 'Close tab ' in combined) and not _is_close_button_title(combined):
                    close_btn = None
                    close_pos = None
                    close_sz = None
                    tab_label = ''
                    label_pos = None
                    label_sz = None
                    close_full_title = ''
                    children = self._children(el)
                    owned.extend(children)
                    for ch in children:
                        c_role = self._attr_str(ch, 'AXRole')
                        if c_role == 'AXStaticText' and not tab_label:
                            tab_label = self._attr_str(ch, 'AXValue').strip()
                            label_pos = self._point(ch)
                            label_sz = self._size(ch)
                        elif c_role == 'AXButton':
                            c_title = self._attr_str(ch, 'AXTitle') or self._attr_str(ch, 'AXDescription')
                            if _is_close_button_title(c_title):
                                close_btn = ch
                                close_pos = self._point(ch)
                                close_sz = self._size(ch)
                                for sep in ('关闭选项卡 ', 'Close tab '):
                                    if c_title.startswith(sep):
                                        close_full_title = c_title[len(sep):].strip()
                                        break
                    if not close_full_title:
                        for sep in ('关闭选项卡 ', 'Close tab '):
                            if sep in combined:
                                close_full_title = combined.split(sep, 1)[1].strip()
                                break
                    if not tab_label:
                        tab_label = close_full_title
                    tabs.append({
                        'title': close_full_title or tab_label,
                        'displayTitle': _clean_tab_title(tab_label),
                        'rawTitle': combined,
                        'el': el,
                        'closeEl': close_btn,
                        'pos': pos,
                        'size': sz,
                        'labelPos': label_pos,
                        'labelSize': label_sz,
                        'closePos': close_pos,
                        'closeSize': close_sz,
                        'canPress': self._has_press(el),
                        'canClose': bool(close_btn and self._has_press(close_btn)),
                    })
                    continue
                if include_all_pills and self._tab_pill_classes(el) & {'bg-pill-active-bg', 'bg-pill-bg'}:
                    tabs.append(dict(title=_clean_tab_title(combined), el=el, canPress=self._has_press(el), canClose=False))
                    continue

            children = self._children(el)
            owned.extend(children)
            for ch in children:
                queue.append((ch, depth + 1))

        return tabs, owned

    def scan_tab_bar(self, pid: int, include_all_pills=False):
        """只扫描 Orca 主窗口顶部标签栏区域，极速返回每个聊天标签和关闭按钮。"""
        system = self.ax.AXUIElementCreateSystemWide()
        app_el = self.ax.AXUIElementCreateApplication(pid)
        try:
            if system:
                self.ax.AXUIElementSetMessagingTimeout(system, 0.12)
            just_enabled = self._ensure_manual_ax(app_el)
            attempts = 4 if just_enabled else 1
            tabs: list[dict] = []
            owned: list[int] = []
            for idx in range(attempts):
                if idx > 0:
                    self.release_all(owned)
                    time.sleep(0.10)
                tabs, owned = self._scan_tab_bar_once(app_el, include_all_pills)
                if tabs:
                    break
            return tabs, owned
        finally:
            if system:
                self.ax.AXUIElementSetMessagingTimeout(system, 0)
                self.cf.CFRelease(system)
            if app_el:
                self.cf.CFRelease(app_el)

    def _scan_right_sidebar_once(self, app_el, width_hint: float = 640.0):
        owned: list[int] = []
        items: list[dict] = []
        win, win_pos, win_size = self._find_main_window(app_el, owned)
        if not win or not win_pos or not win_size:
            return items, owned
        wx, wy = win_pos
        ww, _ = win_size
        effective_width = max(float(width_hint), ww * 0.45)
        min_x = wx + max(0.0, ww - effective_width)

        queue: list[tuple[int, int]] = [(win, 0)]
        visited = 0
        while queue and visited < 4200:
            el, depth = queue.pop(0)
            visited += 1
            if depth > 30:
                continue
            pos = self._point(el)
            sz = self._size(el)
            if depth >= 4 and pos and sz:
                if sz[0] > 0 and (pos[0] + sz[0] < min_x):
                    continue
                if sz[1] <= 1.0 and pos[1] > wy + 80.0:
                    continue

            role = self._attr_str(el, 'AXRole')
            if role in ('AXButton', 'AXRadioButton', 'AXTextField', 'AXSearchField', 'AXStaticText') and pos and pos[0] >= min_x:
                title = self._attr_str(el, 'AXTitle')
                desc = self._attr_str(el, 'AXDescription')
                val = self._attr_str(el, 'AXValue') if role in ('AXTextField', 'AXSearchField', 'AXStaticText') else ''
                if title or desc or val:
                    entry = {
                        'el': el,
                        'role': role,
                        'title': title,
                        'desc': desc,
                        'val': val,
                        'relX': float(pos[0] - wx),
                        'relY': float(pos[1] - wy),
                        'canPress': self._has_press(el) if role in ('AXButton', 'AXRadioButton') else False,
                    }
                    if role == 'AXRadioButton' or (role == 'AXButton' and entry['relY'] < 55.0):
                        entry['selected'] = self._attr_bool(el, 'AXSelected') or self._attr_bool(el, 'AXValue')
                    items.append(entry)

            children = self._children(el)
            owned.extend(children)
            for ch in children:
                queue.append((ch, depth + 1))

        return items, owned

    def scan_right_sidebar(self, pid: int, width_hint: float = 640.0):
        """扫描 Orca 主窗口右侧边栏内的关键无障碍控件（顶栏图标、范围切换、搜索框、会话行按钮与标题）。"""
        system = self.ax.AXUIElementCreateSystemWide()
        app_el = self.ax.AXUIElementCreateApplication(pid)
        try:
            if system:
                self.ax.AXUIElementSetMessagingTimeout(system, 0.14)
            just_enabled = self._ensure_manual_ax(app_el)
            attempts = 4 if just_enabled else 1
            items: list[dict] = []
            owned: list[int] = []
            for idx in range(attempts):
                if idx > 0:
                    self.release_all(owned)
                    time.sleep(0.10)
                items, owned = self._scan_right_sidebar_once(app_el, width_hint=width_hint)
                if items:
                    break
            return items, owned
        finally:
            if system:
                self.ax.AXUIElementSetMessagingTimeout(system, 0)
                self.cf.CFRelease(system)
            if app_el:
                self.cf.CFRelease(app_el)

    def is_frontmost(self, pid: int) -> bool:
        app_el = self.ax.AXUIElementCreateApplication(pid)
        if not app_el:
            return False
        try:
            return bool(self._attr_bool(app_el, 'AXFrontmost'))
        finally:
            self.cf.CFRelease(app_el)

    def reopen_closed_session(
        self,
        pid: int,
        target_title: str,
        target_agent: str = '',
        ws_path: str = '',
        restore_sidebar: bool = False,
        fallback_title: str = '',
        all_first: bool = False,
        worktree_only: bool = False,
    ) -> dict:
        """借 Orca 原生右侧栏「智能体会话历史」面板触发原生重开（agentSession.reveal）。

        全程零剪贴板、零键盘模拟、零鼠标移动、零外部焦点抢占：
        1. AXPress 切到右侧栏「智能体」面板（若 restore_sidebar=True，先记录切换前选中的侧栏页签）；
        2. 跨区只搜「全部」并限路径，只点工作树或原始窗格。区内先搜「工作区」，未命中再按路径查；
        3. 仅当「精确标题 + 智能体」唯一命中 1 条时 AXPress 点击该行原生恢复按钮，随后清空搜索并恢复原侧栏；
        4. 若出现多条重名或未找到，绝不误点（restore_sidebar=True 时同样清空搜索并恢复原侧栏）。
        """
        clean_path = (ws_path or '').strip()
        if (all_first or worktree_only) and not clean_path:
            return {'ok': False, 'reason': 'workspace_path_missing'}
        title_clean = (target_title or '').strip()
        if not title_clean:
            return {'ok': False, 'reason': 'empty_title'}

        titles = tuple(dict.fromkeys(t for t in (title_clean, (fallback_title or '').strip()) if t))
        prev_sidebar_title = ''
        vault_pressed = False
        for attempt in range(5):
            if attempt > 0:
                time.sleep(0.14 if attempt < 3 else 0.22)
            width_hint = 640.0 if attempt < 2 else 820.0
            items, owned = self.scan_right_sidebar(pid, width_hint=width_hint)
            try:
                if restore_sidebar and not prev_sidebar_title:
                    for it in items:
                        if it.get('role') in ('AXRadioButton', 'AXButton') and it.get('selected') and it.get('relY', 999.0) < 55.0:
                            cand = (it.get('title') or it.get('desc') or '').strip()
                            if cand and cand not in _VAULT_SCOPE_ALL_NAMES:
                                prev_sidebar_title = cand
                                break
                vault_btn = _find_sidebar_icon(items, _VAULT_TAB_TITLES)
                if vault_btn and vault_btn.get('canPress'):
                    if not self.press(vault_btn['el']):
                        return {'ok': False, 'reason': 'vault_tab_press_failed'}
                    vault_pressed = True
                    break
            finally:
                self.release_all(owned)
        if not vault_pressed:
            return {'ok': False, 'reason': 'vault_tab_not_found'}

        def _restore_panel_and_back_to_zhixu(restore_scope_title: str):
            p_items, p_owned = self.scan_right_sidebar(pid)
            try:
                clear_btn = next(
                    (x for x in p_items if x.get('role') == 'AXButton' and (x.get('title') in _VAULT_CLEAR_TITLES or x.get('desc') in _VAULT_CLEAR_TITLES)),
                    None,
                )
                if clear_btn and clear_btn.get('canPress') and self.press(clear_btn['el']):
                    time.sleep(0.04)
                else:
                    sb_cur = _find_vault_search_box(p_items)
                    if sb_cur:
                        self._set_attr_str(sb_cur['el'], 'AXValue', '')
                        time.sleep(0.04)
                if restore_scope_title:
                    rad = next((x for x in p_items if x.get('role') == 'AXRadioButton' and x.get('title') == restore_scope_title), None)
                    if rad and not rad.get('selected') and rad.get('canPress'):
                        self.press(rad['el'])
                        time.sleep(0.04)
                if restore_sidebar and prev_sidebar_title:
                    prev_btn = _find_sidebar_icon(p_items, (prev_sidebar_title,))
                    if prev_btn and prev_btn.get('canPress') and self.press(prev_btn['el']):
                        return True
                zx_btn = _find_zhixu_icon(p_items)
                if zx_btn and zx_btn.get('canPress'):
                    return bool(self.press(zx_btn['el']))
                return False
            finally:
                self.release_all(p_owned)

        # 等待「搜索会话」输入框挂载完成
        search_ready = False
        orig_scope = ''
        for _ in range(12):
            time.sleep(0.08)
            items, owned = self.scan_right_sidebar(pid)
            try:
                sb = _find_vault_search_box(items)
                if not orig_scope:
                    for it in items:
                        if it.get('role') == 'AXRadioButton' and it.get('title') in _VAULT_SCOPE_ALL_NAMES and it.get('selected'):
                            orig_scope = it['title']
                            break
                if sb:
                    search_ready = True
                    break
            finally:
                self.release_all(owned)

        if not search_ready:
            restored = _restore_panel_and_back_to_zhixu(orig_scope) if restore_sidebar else False
            return {
                'ok': False,
                'reason': 'vault_search_not_ready',
                'stayedInVault': not restored,
                'restoredSidebar': restored,
            }

        def _search_and_try_resume(scope_targets: tuple[str, ...], query_text: str, wait_rounds: int = 16):
            # 1. 切换范围并设搜索框 AXValue（1ms 触发 React onChange）
            s_items, s_owned = self.scan_right_sidebar(pid)
            try:
                rad = next((x for x in s_items if x.get('role') == 'AXRadioButton' and x.get('title') in scope_targets), None)
                if not rad and all_first and scope_targets == _VAULT_SCOPE_ALL:
                    return {'status': 'error', 'reason': 'scope_switch_failed'}
                if not rad and scope_targets == _VAULT_SCOPE_WORKSPACE and (clean_path or any(
                    x.get('role') == 'AXRadioButton' and x.get('title') in _VAULT_SCOPE_ALL_NAMES for x in s_items
                )):
                    return {'status': 'error', 'reason': 'scope_switch_failed'}
                if rad and not rad.get('selected'):
                    if not rad.get('canPress') or not self.press(rad['el']):
                        return {'status': 'error', 'reason': 'scope_switch_failed'}
                    time.sleep(0.07)
                sb = _find_vault_search_box(s_items)
                if not sb:
                    return {'status': 'error', 'reason': 'search_box_missing'}
                if not self._set_attr_str(sb['el'], 'AXValue', query_text):
                    return {'status': 'error', 'reason': 'set_query_failed'}
            finally:
                self.release_all(s_owned)

            # 2. 轮询等待搜索结果稳定并匹配唯一目标行
            last_status = 'none'
            last_count = 0
            # 给 React debounce (250ms) 和检索留出最小等待，命中即刻提前返回
            time.sleep(0.28)
            for _ in range(wait_rounds):
                r_items, r_owned = self.scan_right_sidebar(pid)
                try:
                    rows = _group_vault_rows(r_items)
                    # 索引名与渲染名可能不同。同屏两个名字分别命中两行也算歧义。
                    status, matched = _match_vault_rows(rows, title_clean, target_agent, titles[1:])
                    last_status = status
                    last_count = len(matched)
                    if status == 'unique':
                        hit = matched[0]
                        btn = hit.get('resumeBtn')
                        button_name = (btn.get('title') or btn.get('desc') or '').strip() if btn else ''
                        # 先判重名，再审按钮。不能把同名但只有新标签按钮的行提前过滤掉。
                        if worktree_only and (button_name not in _VAULT_DIRECT_BUTTONS or not btn.get('canPress')):
                            return {'status': 'error', 'reason': 'worktree_btn_unavailable'}
                        if btn and btn.get('canPress') and self.press(btn['el']):
                            return {
                                'status': 'pressed',
                                'matched': hit.get('title', ''),
                                'agent': hit.get('agent', ''),
                                'button': button_name,
                            }
                        return {'status': 'error', 'reason': 'resume_btn_press_failed'}
                    if status == 'ambiguous':
                        return {'status': 'ambiguous', 'count': len(matched)}
                    if _has_vault_empty_notice(r_items):
                        return {'status': 'none', 'count': 0}
                finally:
                    self.release_all(r_owned)
                time.sleep(0.09)
            return {'status': last_status, 'count': last_count}

        # 跨区恢复只搜带路径的全部历史。绝不能用原区的同名结果兜底。
        scopes = [] if all_first else [('workspace', _VAULT_SCOPE_WORKSPACE, '')]
        if clean_path:
            path_expr = f'path:"{clean_path}"' if ' ' in clean_path else f'path:{clean_path}'
            scopes.append(('all_with_path', _VAULT_SCOPE_ALL, path_expr + ' '))
        for used_scope, scope_targets, prefix in scopes:
            for title in titles:
                res = _search_and_try_resume(scope_targets, prefix + title, wait_rounds=14)
                if res.get('status') != 'none':
                    break
            if used_scope == 'workspace' and clean_path and res.get('reason') == 'scope_switch_failed':
                continue
            if res.get('status') != 'none':
                break

        if res.get('status') == 'pressed':
            time.sleep(0.12)
            restored = _restore_panel_and_back_to_zhixu(orig_scope)
            return {
                'ok': True,
                'matched': res.get('matched', title_clean),
                'agent': res.get('agent', ''),
                'button': res.get('button', ''),
                'scope': used_scope,
                'restoredSidebar': restored,
            }

        if res.get('status') == 'ambiguous':
            restored = _restore_panel_and_back_to_zhixu(orig_scope) if restore_sidebar else False
            return {
                'ok': False,
                'reason': 'ambiguous_match',
                'matchCount': res.get('count', 2),
                'scope': used_scope,
                'stayedInVault': not restored,
                'restoredSidebar': restored,
            }

        restored = _restore_panel_and_back_to_zhixu(orig_scope) if restore_sidebar else False
        return {
            'ok': False,
            'reason': res.get('reason') or 'session_not_found',
            'scope': used_scope,
            'stayedInVault': not restored,
            'restoredSidebar': restored,
        }

    def release_all(self, refs: list[int]):
        for r in refs:
            if r:
                self.cf.CFRelease(r)


def _normalize_agent_label(raw: str) -> str:
    s = (raw or '').strip().lower()
    if not s:
        return ''
    if 'antigravity' in s or s == 'agy':
        return 'antigravity'
    if 'codex' in s:
        return 'codex'
    if 'claude' in s:
        return 'claude'
    if 'gemini' in s:
        return 'gemini'
    if 'opencode' in s:
        return 'opencode'
    return s


def _find_sidebar_icon(items: list[dict], titles: tuple[str, ...]) -> dict | None:
    for it in items:
        if it.get('role') in ('AXButton', 'AXRadioButton') and it.get('relY', 999.0) < 55.0:
            if it.get('title') in titles or it.get('desc') in titles:
                return it
    return None


def _find_zhixu_icon(items: list[dict]) -> dict | None:
    for it in items:
        if it.get('role') == 'AXButton' and it.get('relY', 999.0) < 55.0:
            t = (it.get('title') or '') + ' ' + (it.get('desc') or '')
            if '知序' in t or 'zhixu' in t.lower():
                return it
    return None


def _find_vault_search_box(items: list[dict]) -> dict | None:
    for it in items:
        if it.get('role') in ('AXTextField', 'AXSearchField'):
            t = (it.get('title') or '') + ' ' + (it.get('desc') or '')
            if any(h in t for h in _VAULT_SEARCH_HINTS):
                return it
    return None


def _has_vault_empty_notice(items: list[dict]) -> bool:
    for it in items:
        if it.get('role') == 'AXStaticText':
            v = (it.get('val') or '').strip()
            if v in (
                '未找到智能体会话',
                '没有会话符合当前筛选条件',
                '未选择任何智能体',
                'No agent sessions found',
                'No sessions match filters',
                'No agents selected',
            ):
                return True
    return False


def _extract_agent_from_details_title(title: str) -> str:
    t = (title or '').strip()
    for suf in _VAULT_DETAILS_SUFFIXES:
        if t.endswith(suf):
            return _normalize_agent_label(t[:-len(suf)])
    return ''


def _resume_button_rank(title: str) -> int:
    t = (title or '').strip()
    try:
        return _VAULT_RESUME_BTN_PRIORITY.index(t)
    except ValueError:
        return -1


def _group_vault_rows(items: list[dict]) -> list[dict]:
    """将 AiVaultPanel 右侧栏元素按行锚点聚类成会话行（标题 + 智能体 + 原生恢复按钮）。"""
    # 行顶锚点：优先取每个卡片右上角的「<Agent> 会话详情」按钮或原生恢复按钮
    anchors: list[dict] = []
    for it in items:
        y = float(it.get('relY', 0.0))
        if y < 140.0:
            continue
        if it.get('role') != 'AXButton':
            continue
        title = (it.get('title') or it.get('desc') or '').strip()
        agent = _extract_agent_from_details_title(title)
        rank = _resume_button_rank(title)
        if not agent and rank < 0:
            continue
        # 归并同一行（|y1 - y2| <= 18px）的多个行顶按钮
        row = next((a for a in anchors if abs(a['y'] - y) <= 18.0), None)
        if row is None:
            row = {'y': y, 'agent': '', 'resumeBtn': None, 'resumeRank': 999, 'title': '', 'titleDist': 999.0}
            anchors.append(row)
        if agent and not row['agent']:
            row['agent'] = agent
        if rank >= 0 and rank < row['resumeRank']:
            row['resumeBtn'] = it
            row['resumeRank'] = rank

    anchors.sort(key=lambda a: a['y'])
    if not anchors:
        return []

    # 将每个卡片范围内的标题与智能体文本绑定到对应行
    for idx, row in enumerate(anchors):
        y_top = row['y'] - 12.0
        next_y = anchors[idx + 1]['y'] - 14.0 if idx + 1 < len(anchors) else row['y'] + 115.0
        y_bot = min(row['y'] + 110.0, next_y)
        for it in items:
            if it.get('role') != 'AXStaticText':
                continue
            iy = float(it.get('relY', 0.0))
            if iy < y_top or iy > y_bot:
                continue
            val = (it.get('val') or '').strip()
            if not val:
                continue
            # 行标题位于行顶最靠近锚点 y 的位置（偏差 <= 16px），跳过元信息短字
            dist = abs(iy - row['y'])
            if dist <= 16.0 and val not in ('你', '智能体', '工具', '系统', ':', '·') and dist < row['titleDist']:
                row['title'] = val
                row['titleDist'] = dist
            if not row['agent'] and iy > row['y'] + 20.0:
                norm_a = _normalize_agent_label(val)
                if norm_a in ('antigravity', 'codex', 'claude', 'gemini', 'opencode'):
                    row['agent'] = norm_a

    return [
        {
            'y': row['y'],
            'title': row['title'],
            'agent': row['agent'],
            'resumeBtn': row['resumeBtn'],
        }
        for row in anchors
        if row['title'] and (row['resumeBtn'] is not None or row['agent'])
    ]


def _match_vault_rows(rows: list[dict], target_title: str, target_agent: str = '', aliases: tuple[str, ...] = ()) -> tuple[str, list[dict]]:
    """严格匹配原生历史会话行：仅在唯一命中时放行，重名时返回 ambiguous 绝不误点。"""
    t = (target_title or '').strip()
    if not t:
        return 'none', []
    want_agent = _normalize_agent_label(target_agent)

    def _agent_ok(row: dict) -> bool:
        if not want_agent:
            return True
        ra = _normalize_agent_label(row.get('agent', ''))
        return (not ra) or (ra == want_agent)

    exact = [r for r in rows if (r.get('title') or '').strip() in (t, *aliases) and _agent_ok(r)]
    # 双标题恢复不靠截断前缀猜测，避免某个标题误中另一条历史。
    if aliases and (not exact or (len(exact) == 1 and want_agent and not exact[0].get('agent'))):
        return 'none', []
    if len(exact) == 1:
        return 'unique', exact
    if len(exact) > 1:
        return 'ambiguous', exact

    # 仅在精确匹配为 0 时，允许视觉截断（末尾带 … 或 ... 且有效前缀 >= 6 字符）的前缀匹配
    prefix_hits = []
    for r in rows:
        if not _agent_ok(r):
            continue
        rt = (r.get('title') or '').strip()
        if rt.endswith('…') or rt.endswith('...'):
            trimmed = rt.rstrip('.… ').strip()
            if len(trimmed) >= 6 and t.startswith(trimmed):
                prefix_hits.append(r)
    if len(prefix_hits) == 1:
        return 'unique', prefix_hits
    if len(prefix_hits) > 1:
        return 'ambiguous', prefix_hits
    return 'none', []


def _match_tab(tabs: list[dict], target: str, strict: bool = False) -> dict | None:
    t = (target or '').strip()
    if not t:
        return None
    # 1. 优先唯一完整标题精确匹配（close_full_title 来自无障碍完整标题，不截断）
    exact = [item for item in tabs if item['title'] == t or item.get('displayTitle') == t]
    if len(exact) == 1:
        return exact[0]
    if len(exact) > 1:
        return None if strict else exact[0]
    # 2. 仅当标签文本确实被视觉截断（以 … 或 ... 结尾）且命中唯一时允许前缀匹配
    prefix_hits = []
    for item in tabs:
        for cand in (item['title'], item.get('displayTitle', '')):
            c = (cand or '').strip()
            if c.endswith('…') or c.endswith('...'):
                trimmed = c.rstrip('.… ').strip()
                if len(trimmed) >= 4 and t.startswith(trimmed):
                    prefix_hits.append(item)
                    break
    if len(prefix_hits) == 1:
        return prefix_hits[0]
    if strict:
        return None
    for item in tabs:
        if t in item['title'] or item['title'] in t or t in item.get('rawTitle', ''):
            return item
    return None


def _match_tab_strict_status(tabs: list[dict], target: str) -> tuple[str, dict | None, int]:
    """严格匹配顶部标签页：仅接受唯一精确匹配或唯一视觉截断前缀匹配，重名返回 ambiguous。"""
    t = (target or '').strip()
    if not t:
        return 'none', None, 0
    exact = [item for item in tabs if item['title'] == t or item.get('displayTitle') == t]
    if len(exact) == 1:
        return 'unique', exact[0], 1
    if len(exact) > 1:
        return 'ambiguous', None, len(exact)
    prefix_hits = []
    for item in tabs:
        for cand in (item['title'], item.get('displayTitle', '')):
            c = (cand or '').strip()
            if c.endswith('…') or c.endswith('...'):
                trimmed = c.rstrip('.… ').strip()
                if len(trimmed) >= 4 and t.startswith(trimmed):
                    prefix_hits.append(item)
                    break
    if len(prefix_hits) == 1:
        return 'unique', prefix_hits[0], 1
    if len(prefix_hits) > 1:
        return 'ambiguous', None, len(prefix_hits)
    return 'none', None, 0


def _match_tab_with_fallbacks(tabs: list[dict], primary: str, fallbacks: list[str] | None = None) -> dict | None:
    hit = _match_tab(tabs, primary, strict=False)
    if hit:
        return hit
    for fb in fallbacks or []:
        hit = _match_tab(tabs, fb, strict=True)
        if hit:
            return hit
    return None


def main() -> int:
    argv = list(sys.argv[1:])
    preferred_pid = None
    if len(argv) >= 2 and argv[0] == '--pid':
        try:
            preferred_pid = int(argv[1])
        except ValueError:
            preferred_pid = None
        argv = argv[2:]

    if not argv:
        print(json.dumps({'ok': False, 'error': 'missing action'}))
        return 1
    action = argv[0]
    target = argv[1] if len(argv) > 1 else ''
    fallbacks = argv[2:] if len(argv) > 2 else []

    ax = _OrcaAX() if sys.platform == 'darwin' else None
    pid = ax.find_orca_pid(preferred_pid=preferred_pid) if ax and ax.is_trusted() else None

    def request(action, target, fallbacks):
        if ax is None:
            return {'ok': False, 'reason': 'not_macos'}
        if not ax.is_trusted():
            return {'ok': False, 'reason': 'ax_untrusted'}
        if not pid:
            return {'ok': False, 'reason': 'orca_not_running', 'preferredPid': preferred_pid}
        ax.require_frontmost = '--require-frontmost' in fallbacks
        try:
            return _dispatch(ax, pid, action, target, fallbacks)
        except _LostForeground:
            return {'ok': False, 'reason': 'orca_not_frontmost'}

    try:
        if action == '--daemon':
            for line in sys.stdin:
                request_id = None
                try:
                    msg = json.loads(line)
                    request_id = msg.get('id')
                    if msg.get('op') == 'close':
                        break
                    result = request(msg['action'], msg.get('target', ''), msg.get('fallbacks', []))
                except Exception as exc:
                    result = {'ok': False, 'reason': str(exc) or type(exc).__name__}
                print(json.dumps({'id': request_id, **result}), flush=True)
            return 0
        result = request(action, target, fallbacks)
        print(json.dumps(result, ensure_ascii=False))
        return int('error' in result)

    finally:
        if ax:
            ax.clear_tab_bar_container()


def _dispatch(ax, pid, action, target, fallbacks):
    epoch = None
    if action in ('active-tab', 'close-focused') and '--epoch' in fallbacks:
        try:
            epoch = int(fallbacks[fallbacks.index('--epoch') + 1])
        except (IndexError, ValueError):
            return {'ok': False, 'reason': 'invalid_ax_epoch'}

    if action == 'select-index':
        try:
            idx = int(target)
        except (TypeError, ValueError):
            return {'ok': False, 'reason': 'invalid_index'}
        if ax.require_frontmost and not ax.is_frontmost(pid):
            return {'ok': False, 'reason': 'orca_not_frontmost'}
        ok, method = ax.select_tab_index(pid, idx)
        out = {'ok': ok, 'index': idx, 'method': method}
        if not ok:
            out['reason'] = method
        return out

    if action == 'close-focused':
        if target:
            live = ax.active_tab(pid, only_frontmost=True, epoch=epoch)
            if live.get('activeCount') != 1 or json.loads(target) != [
                live['activeIndex'], live['count'], live['activeTitle'],
            ]:
                return {'ok': False, 'reason': 'focus_changed'}
        ok, method = ax.close_focused_tab(pid)
        out = {'ok': ok, 'method': method}
        if not ok:
            out['reason'] = method
        return out

    if action == 'active-tab':
        return ax.active_tab(pid, '--only-frontmost' in fallbacks, '--refresh-container' in fallbacks,
                             '--cached-only' in fallbacks, epoch=epoch)

    if action == 'is-frontmost':
        return {'ok': True, 'frontmost': ax.is_frontmost(pid)}

    if action == 'reopen-closed':
        agent_arg = ''
        ws_path_arg = ''
        fallback_title = ''
        all_first = worktree_only = False
        restore_sidebar = False
        i = 0
        while i < len(fallbacks):
            tok = fallbacks[i]
            if tok == '--agent' and i + 1 < len(fallbacks):
                agent_arg = fallbacks[i + 1]
                i += 2
            elif tok == '--ws-path' and i + 1 < len(fallbacks):
                ws_path_arg = fallbacks[i + 1]
                i += 2
            elif tok == '--fallback-title' and i + 1 < len(fallbacks):
                fallback_title = fallbacks[i + 1]
                i += 2
            elif tok == '--all-first':
                all_first = True
                i += 1
            elif tok == '--worktree-only':
                worktree_only = True
                i += 1
            elif tok == '--restore-sidebar':
                restore_sidebar = True
                i += 1
            else:
                i += 1
        res = ax.reopen_closed_session(pid, target, target_agent=agent_arg, ws_path=ws_path_arg,
                                       restore_sidebar=restore_sidebar, fallback_title=fallback_title,
                                       all_first=all_first, worktree_only=worktree_only)
        return res

    tabs, owned = ax.scan_tab_bar(pid)
    try:
        if action == 'list':
            return {
                'ok': True,
                'tabs': [{'title': t['title'], 'canPress': t['canPress'], 'canClose': t['canClose']} for t in tabs],
            }

        if action == 'focus':
            strict_mode = '--strict' in fallbacks
            allow_pointer = '--no-pointer' not in fallbacks
            clean_fallbacks = [x for x in fallbacks if x not in ('--strict', '--no-pointer', '--require-frontmost')]
            if strict_mode:
                status, hit, cnt = _match_tab_strict_status(tabs, target)
                if status == 'ambiguous':
                    return {'ok': False, 'reason': 'ambiguous_match', 'matchCount': cnt, 'visibleTabs': [t['title'] for t in tabs]}
                if status != 'unique' or not hit:
                    return {'ok': False, 'reason': 'tab_not_found', 'visibleTabs': [t['title'] for t in tabs]}
            else:
                hit = _match_tab_with_fallbacks(tabs, target, clean_fallbacks)
                if not hit:
                    return {'ok': False, 'reason': 'tab_not_found', 'visibleTabs': [t['title'] for t in tabs]}
            if ax.require_frontmost and not ax.is_frontmost(pid):
                return {'ok': False, 'reason': 'orca_not_frontmost'}
            ok, method = ax.activate_tab(pid, hit, allow_pointer=allow_pointer)
            out = {'ok': ok, 'matched': hit['title'], 'method': method}
            if not ok:
                out['reason'] = method
            return out

        if action == 'close-visible':
            hit = _match_tab(tabs, target, strict=True)
            if not hit or not hit['canClose']:
                return {'ok': False, 'reason': 'close_btn_not_visible', 'visibleTabs': [t['title'] for t in tabs]}
            ok = ax.press(hit['closeEl'])
            return {'ok': ok, 'closed': hit['title']}

        return {'ok': False, 'error': f'unknown action: {action}'}
    finally:
        ax.release_all(owned)


if __name__ == '__main__':
    raise SystemExit(main())
