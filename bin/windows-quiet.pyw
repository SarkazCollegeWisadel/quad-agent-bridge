"""Start the local bridge and registered Windows applications without a console."""

import argparse
from contextlib import contextmanager
import ctypes as c
from ctypes import wintypes as w
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import time


if sys.platform != 'win32':
    raise SystemExit('Windows is required')

ROOT = Path(__file__).resolve().parents[1]
NO_WINDOW = subprocess.CREATE_NO_WINDOW
SW_SHOWMINNOACTIVE = 7


def bind(library, name, returns, *args):
    fn = getattr(library, name)
    fn.restype = returns
    fn.argtypes = args
    return fn


class ProcessRow(c.Structure):
    _fields_ = [('size', w.DWORD), ('usage', w.DWORD), ('pid', w.DWORD), ('heap', c.c_size_t),
                ('module', w.DWORD), ('threads', w.DWORD), ('parent', w.DWORD), ('priority', w.LONG),
                ('flags', w.DWORD), ('exe', w.WCHAR * 260)]


class PowerState(c.Structure):
    _fields_ = [('version', w.ULONG), ('control_mask', w.ULONG), ('state_mask', w.ULONG)]


kernel = c.WinDLL('kernel32', use_last_error=True)
user = c.WinDLL('user32', use_last_error=True)
callback = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
make_mutex = bind(kernel, 'CreateMutexW', w.HANDLE, c.c_void_p, w.BOOL, w.LPCWSTR)
wait = bind(kernel, 'WaitForSingleObject', w.DWORD, w.HANDLE, w.DWORD)
release = bind(kernel, 'ReleaseMutex', w.BOOL, w.HANDLE)
close = bind(kernel, 'CloseHandle', w.BOOL, w.HANDLE)
snapshot = bind(kernel, 'CreateToolhelp32Snapshot', w.HANDLE, w.DWORD, w.DWORD)
first = bind(kernel, 'Process32FirstW', w.BOOL, w.HANDLE, c.POINTER(ProcessRow))
next_process = bind(kernel, 'Process32NextW', w.BOOL, w.HANDLE, c.POINTER(ProcessRow))
open_process = bind(kernel, 'OpenProcess', w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
image_path = bind(kernel, 'QueryFullProcessImageNameW', w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD))
set_info = bind(kernel, 'SetProcessInformation', w.BOOL, w.HANDLE, c.c_int, c.c_void_p, w.DWORD)
set_priority = bind(kernel, 'SetPriorityClass', w.BOOL, w.HANDLE, w.DWORD)
process_session = bind(kernel, 'ProcessIdToSessionId', w.BOOL, w.DWORD, c.POINTER(w.DWORD))
enum_windows = bind(user, 'EnumWindows', w.BOOL, callback, w.LPARAM)
window_process = bind(user, 'GetWindowThreadProcessId', w.DWORD, w.HWND, c.POINTER(w.DWORD))
is_visible = bind(user, 'IsWindowVisible', w.BOOL, w.HWND)
is_iconic = bind(user, 'IsIconic', w.BOOL, w.HWND)
show_async = bind(user, 'ShowWindowAsync', w.BOOL, w.HWND, c.c_int)
foreground = bind(user, 'GetForegroundWindow', w.HWND)


@contextmanager
def lock(name):
    mutex = make_mutex(None, False, 'Local\\QuadAgentBridge-' + name)
    if not mutex:
        raise OSError('WINDOWS_MUTEX_UNAVAILABLE')
    try:
        if wait(mutex, 30_000) not in (0, 0x80):
            raise TimeoutError('WINDOWS_START_BUSY')
        try:
            yield
        finally:
            release(mutex)
    finally:
        close(mutex)


def process_ids(executable):
    expected = os.path.normcase(str(executable))
    session = w.DWORD()
    if not process_session(os.getpid(), c.byref(session)):
        raise OSError('WINDOWS_SESSION_UNAVAILABLE')
    handle = snapshot(2, 0)
    if not handle or handle == c.c_void_p(-1).value:
        raise OSError('WINDOWS_PROCESS_LIST_UNAVAILABLE')
    try:
        item = ProcessRow(size=c.sizeof(ProcessRow))
        has_row = first(handle, c.byref(item))
        while has_row:
            if item.exe.casefold() == executable.name.casefold():
                other_session = w.DWORD()
                if process_session(item.pid, c.byref(other_session)) and other_session.value == session.value:
                    process = open_process(0x1000, False, item.pid)
                    if process:
                        try:
                            image = c.create_unicode_buffer(32768)
                            size = w.DWORD(len(image))
                            if image_path(process, 0, image, c.byref(size)) and os.path.normcase(image.value) == expected:
                                yield item.pid
                        finally:
                            close(process)
            has_row = next_process(handle, c.byref(item))
    finally:
        close(handle)


def minimize_new_window(pid):
    windows = []

    @callback
    def visit(window, _):
        owner = w.DWORD()
        window_process(window, c.byref(owner))
        if owner.value == pid and is_visible(window):
            minimized = bool(is_iconic(window))
            windows.append(minimized)
            if not minimized:
                show_async(window, SW_SHOWMINNOACTIVE)
        return True

    enum_windows(visit, 0)
    return bool(windows), bool(windows and all(windows))


def ensure_app(exe, arguments, window_timeout=24):
    with lock('app-' + exe.name.casefold()):
        existing = next(process_ids(exe), None)
        if existing is not None:
            return {'launched': False, 'pid': existing}
        initial = foreground()
        startup = subprocess.STARTUPINFO(dwFlags=subprocess.STARTF_USESHOWWINDOW, wShowWindow=SW_SHOWMINNOACTIVE)
        child = subprocess.Popen([str(exe), *arguments], cwd=exe.parent, startupinfo=startup,
                                 creationflags=NO_WINDOW, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + window_timeout
        observed = minimized = activated = False
        stable = 0
        while time.monotonic() < deadline and child.poll() is None:
            current = foreground()
            if current and current != initial:
                owner = w.DWORD()
                window_process(current, c.byref(owner))
                activated |= owner.value == child.pid
            seen, minimized = minimize_new_window(child.pid)
            observed |= seen
            stable = (stable or time.monotonic()) if minimized else 0
            if stable and time.monotonic() - stable >= 1:
                break
            time.sleep(0.15)
        return {'launched': True, 'running': child.poll() is None, 'pid': child.pid, 'windowObserved': observed,
                'windowMinimized': minimized, 'foregroundTaken': activated}


def apply_eco(pid):
    process = open_process(0x0200, False, pid)
    if not process:
        return {'ecoQos': False, 'belowNormalPriority': False}
    try:
        state = PowerState(1, 1, 1)
        return {'ecoQos': bool(set_info(process, 4, c.byref(state), c.sizeof(state))),
                'belowNormalPriority': bool(set_priority(process, 0x4000))}
    finally:
        close(process)


def start_service(command, folder, instance):
    flags = NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
    options = {'cwd': folder, 'env': {**os.environ, 'QUAD_INSTANCE': instance}, 'stdin': subprocess.DEVNULL,
               'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL}
    try:
        return subprocess.Popen(command, creationflags=flags | subprocess.CREATE_BREAKAWAY_FROM_JOB, **options)
    except OSError as error:
        if error.winerror != 5:
            raise
        return subprocess.Popen(command, creationflags=flags, **options)


def health(port):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=0.45)
    try:
        conn.request('GET', '/health', headers={'Connection': 'close'})
        resp = conn.getresponse()
        if resp.status == 200:
            data = json.loads(resp.read(4096))
            if data.get('ok') is True and data.get('service') == 'quad-agent-bridge':
                return data
    except (OSError, ValueError, AttributeError, http.client.HTTPException):
        return None
    finally:
        conn.close()


def resolve_executable(value, folder):
    local = (folder / Path(value)).resolve()
    found = str(local) if local.is_file() else shutil.which(value)
    if not found or Path(found).suffix.lower() != '.exe':
        raise ValueError('WINDOWS_EXECUTABLE_REQUIRED')
    return Path(found).resolve()


def ensure_http(config, folder, settings):
    port = settings.get('http', {}).get('port', 8793)
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError('INVALID_HTTP_PORT')
    with lock('http-' + str(port)):
        if health(port):
            return {'healthy': True, 'launched': False}
        windows = settings.get('windows', {})
        node = resolve_executable(windows.get('nodeExecutable', 'node.exe'), folder)
        instance = secrets.token_hex(12)
        child = start_service([str(node), str(ROOT / 'bin/bridge.mjs'), 'http', str(config)], folder, instance)
        eco = apply_eco(child.pid)
        for _ in range(36):
            current = health(port)
            if current and current.get('instance') == instance:
                return {'healthy': True, 'launched': True, 'pid': child.pid, **eco}
            if child.poll() is not None:
                break
            time.sleep(0.2)
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=4)
        return {'healthy': False, 'launched': True}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('ensure-http', 'ensure-app'))
    parser.add_argument('agent', nargs='?')
    parser.add_argument('--config', default='config.json', type=Path)
    parser.add_argument('--report', type=Path)
    args = parser.parse_args()
    try:
        config = args.config.resolve(strict=True)
        settings = json.loads(config.read_text(encoding='utf-8-sig'))
        if args.action == 'ensure-http':
            result = ensure_http(config, config.parent, settings)
        else:
            app = settings.get('windows', {}).get('applications', {}).get(args.agent)
            if not app:
                raise ValueError('APPLICATION_NOT_CONFIGURED')
            executable = resolve_executable(app['executable'], config.parent)
            app_args = app.get('args', [])
            if not isinstance(app_args, list) or any(not isinstance(arg, str) for arg in app_args):
                raise ValueError('INVALID_APPLICATION_ARGUMENTS')
            result = ensure_app(executable, app_args)
        code = int(result.get('healthy', result.get('running', True)) is False)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        result = {'error': error.args[0] if isinstance(error, ValueError) and str(error).isupper() else type(error).__name__}
        code = 1
    output = json.dumps(result) + '\n'
    if args.report is not None:
        with args.report.open('w', encoding='utf-8') as report:
            report.write(output)
    if sys.stdout is not None:
        print(output, end='')
    return code


if __name__ == '__main__':
    sys.exit(main())
