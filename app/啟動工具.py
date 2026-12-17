#!/usr/bin/env python3
"""Start the local Python desktop shell for Privacy Tool v42.5."""
from __future__ import annotations

import os
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
# A side-by-side installation shares the port preference with earlier releases.
_installed_root = Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "PrivacyTool"
_in_slot = ROOT.parent == _installed_root / "versions" and re.fullmatch(r"build-[a-f0-9]{32}", ROOT.name)
PORT_FILE = (_installed_root if _in_slot else ROOT) / "privacy-tool-port.txt"
APP_VERSION = "v42.5"
GITHUB_OWNER = "mathersky"
GITHUB_REPOSITORY = "Privacy-Tool"
GITHUB_LATEST_RELEASE = "https://api.github.com/repos/{}/{}/releases/latest".format(
    GITHUB_OWNER, GITHUB_REPOSITORY
)
MAX_UPDATE_BYTES = 150 * 1024 * 1024
REQUIRED_UPDATE_FILES = ("index.html", "excel.html", "document.html", "啟動工具.py")
OPTIONAL_UPDATE_FILES = ("README.txt",)
UPDATE_USER_AGENT = "PrivacyToolUpdater/1.0"
DEFAULT_PORT = 63481
PORT_ATTEMPTS = 100
STATIC_ASSETS = (
    'audio-export.js', 'editor.css', 'video.js', 'recognition.js',
    'photo-fields.js', 'photo-rescan.js', 'vendor/ffmpeg-core.js', 'vendor/ffmpeg-core.wasm',
    'vendor/chi_tra.traineddata.gz', 'vendor/eng.traineddata.gz', 'vendor/jszip.min.js',
    'vendor/mammoth.browser.min.js', 'vendor/mediabunny.min.mjs', 'vendor/pdf-lib.min.js',
    'vendor/pdf.min.js', 'vendor/pdf.worker.min.js', 'vendor/tesseract-core-lstm.wasm.js',
    'vendor/tesseract-core-simd-lstm.wasm.js', 'vendor/tesseract.min.js', 'vendor/worker.min.js',
    'vendor/xlsx.full.min.js',
)
ALLOWED_FILES = {"index.html", "excel.html", "document.html", *STATIC_ASSETS}
REQUIRED_UPDATE_FILES += STATIC_ASSETS + ("vendor/pdf-fonts.zip",)


def parse_version(value: str):
    match = re.fullmatch(r"v?(\d+(?:\.\d+)*)", value.strip(), re.IGNORECASE)
    return tuple(int(part) for part in match.group(1).split(".")) if match else None


def get_latest_update() -> dict:
    request = urllib.request.Request(
        GITHUB_LATEST_RELEASE,
        headers={
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2026-03-10",
            "User-Agent": UPDATE_USER_AGENT,
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            release = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            raise RuntimeError("GitHub 儲存庫目前沒有正式發布版本。") from None
        if exc.code == 403:
            raise RuntimeError("GitHub 暫時限制了版本查詢，請稍後再試。") from None
        raise RuntimeError("GitHub 版本查詢失敗（HTTP {}）。".format(exc.code)) from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise RuntimeError("無法連線到 GitHub，請確認網路後再試。") from None
    except (ValueError, UnicodeDecodeError):
        raise RuntimeError("GitHub 回傳的版本資訊無法讀取。") from None

    tag = str(release.get("tag_name", "")).strip()
    latest_version = parse_version(tag)
    current_version = parse_version(APP_VERSION)
    if latest_version is None or current_version is None:
        raise RuntimeError("版本標籤格式無法辨識：{}。".format(tag or "（空白）"))

    candidates = []
    for asset in release.get("assets", []):
        name = str(asset.get("name", ""))
        lowered = name.casefold()
        if (
            lowered.endswith(".zip")
            and ("隱私工具" in name or "privacy" in lowered)
            and "發布工具" not in name
            and "publisher" not in lowered
        ):
            candidates.append(asset)
    if len(candidates) > 1:
        matching = [asset for asset in candidates if tag.casefold() in str(asset.get("name", "")).casefold()]
        if len(matching) == 1:
            candidates = matching
    if len(candidates) != 1:
        if not candidates:
            raise RuntimeError("最新 Release 沒有隱私工具 ZIP 附件。")
        raise RuntimeError("最新 Release 有多個隱私工具 ZIP，請先確認發布附件名稱。")

    asset = candidates[0]
    download_url = str(asset.get("browser_download_url", ""))
    allowed_prefix = "https://github.com/{}/{}/releases/download/".format(
        GITHUB_OWNER, GITHUB_REPOSITORY
    )
    if not download_url.startswith(allowed_prefix):
        raise RuntimeError("更新附件網址不是指定的 GitHub 儲存庫。")
    asset_size = int(asset.get("size", 0) or 0)
    if asset_size < 1 or asset_size > MAX_UPDATE_BYTES:
        raise RuntimeError("更新 ZIP 大小不合理，已停止下載。")

    return {
        "current": APP_VERSION,
        "latest": tag,
        "release_name": str(release.get("name") or tag),
        "release_url": str(release.get("html_url", "")),
        "asset_name": str(asset.get("name", "")),
        "download_url": download_url,
        "asset_size": asset_size,
        "digest": str(asset.get("digest", "")),
        "latest_version": latest_version,
        "available": latest_version > current_version,
        "message": (
            "發現新版 {}。".format(tag)
            if latest_version > current_version
            else "目前工具版本為 {}；GitHub 最新正式版為 {}，沒有可用更新。".format(APP_VERSION, tag)
        ),
    }


def install_latest_update() -> dict:
    update = get_latest_update()
    if not update["available"]:
        raise RuntimeError("目前已是最新版本 {}。".format(APP_VERSION))

    request = urllib.request.Request(
        update["download_url"],
        headers={"User-Agent": UPDATE_USER_AGENT, "Accept": "application/octet-stream"},
    )
    with tempfile.TemporaryDirectory(prefix=".privacy_tool_update_", dir=str(ROOT)) as temp_name:
        stage = Path(temp_name)
        archive_path = stage / "update.zip"
        digest = hashlib.sha256()
        total = 0
        try:
            with urllib.request.urlopen(request, timeout=90) as response, archive_path.open("wb") as output:
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_UPDATE_BYTES:
                        raise RuntimeError("更新 ZIP 超過允許大小，已停止下載。")
                    digest.update(chunk)
                    output.write(chunk)
        except urllib.error.HTTPError as exc:
            raise RuntimeError("下載更新失敗（HTTP {}）。".format(exc.code)) from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise RuntimeError("無法下載 GitHub 更新，請確認網路後再試。") from None

        expected_digest = update.get("digest", "")
        if expected_digest.startswith("sha256:") and digest.hexdigest().lower() != expected_digest[7:].lower():
            raise RuntimeError("更新 ZIP 的 SHA-256 驗證失敗，沒有更動現有檔案。")
        if total != update["asset_size"]:
            raise RuntimeError("更新 ZIP 下載不完整，沒有更動現有檔案。")

        try:
            with zipfile.ZipFile(str(archive_path), "r") as archive:
                infos = archive.infolist()
                if len(infos) > 50 or sum(info.file_size for info in infos if not info.is_dir()) > MAX_UPDATE_BYTES:
                    raise RuntimeError("更新 ZIP 解壓後大小不合理，已停止安裝。")
                if archive.testzip() is not None:
                    raise RuntimeError("更新 ZIP 損毀，沒有更動現有檔案。")
                entries = {}
                allowed_names = set(REQUIRED_UPDATE_FILES + OPTIONAL_UPDATE_FILES)
                for info in infos:
                    if info.is_dir():
                        continue
                    if info.filename not in allowed_names:
                        raise RuntimeError("更新 ZIP 含有不安全的檔案路徑。")
                    if info.filename not in allowed_names:
                        raise RuntimeError("更新 ZIP 含有非隱私工具檔案：{}。".format(info.filename))
                    if info.file_size > MAX_UPDATE_BYTES:
                        raise RuntimeError("更新檔案大小不合理，已停止安裝。")
                    entries[info.filename] = archive.read(info)
        except zipfile.BadZipFile:
            raise RuntimeError("下載的更新不是有效 ZIP，沒有更動現有檔案。") from None

        missing = [name for name in REQUIRED_UPDATE_FILES if name not in entries]
        if missing:
            raise RuntimeError("更新 ZIP 缺少必要檔案：{}。".format("、".join(missing)))

        launcher = entries["啟動工具.py"].decode("utf-8-sig", errors="replace")
        version_match = re.search(r"^APP_VERSION\s*=\s*['\"]([^'\"]+)", launcher, re.MULTILINE)
        if not version_match or parse_version(version_match.group(1)) != update["latest_version"]:
            raise RuntimeError("更新 ZIP 內的程式版本與 GitHub 標籤不一致，沒有更動現有檔案。")

        backup_dir = stage / "backup"
        backup_dir.mkdir()
        install_names = list(REQUIRED_UPDATE_FILES)
        install_names.extend(name for name in OPTIONAL_UPDATE_FILES if name in entries)
        replaced = []
        try:
            for name in install_names:
                (stage / name).parent.mkdir(parents=True, exist_ok=True)
                (stage / name).write_bytes(entries[name])
            for name in install_names:
                target = ROOT / name
                backup = backup_dir / name
                backup.parent.mkdir(parents=True, exist_ok=True)
                target.parent.mkdir(parents=True, exist_ok=True)
                if target.exists():
                    shutil.copy2(str(target), str(backup))
                os.replace(str(stage / name), str(target))
                replaced.append(name)
        except Exception as exc:
            for name in reversed(replaced):
                target = ROOT / name
                backup = backup_dir / name
                try:
                    if backup.exists():
                        os.replace(str(backup), str(target))
                    elif target.exists():
                        target.unlink()
                except OSError:
                    pass
            raise RuntimeError("安裝更新失敗，已嘗試還原原檔：{}。".format(exc)) from None

    return update


class PrivacyToolHTTPServer(ThreadingHTTPServer):
    # Refuse to share a port with another application on Windows.
    allow_reuse_address = False
    daemon_threads = True

    def schedule_restart(self) -> None:
        def restart_after_response() -> None:
            time.sleep(1.5)
            global ACTIVE_WEBVIEW_WINDOW
            window = ACTIVE_WEBVIEW_WINDOW
            if window is not None:
                try:
                    window.destroy()
                except Exception:
                    pass
                ACTIVE_WEBVIEW_WINDOW = None
            self.shutdown()
            self.server_close()
            command = [sys.executable, str(ROOT / "啟動工具.py"), "--resume-after-update"]
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
            try:
                subprocess.Popen(command, cwd=str(ROOT), creationflags=flags)
            except OSError:
                return

        threading.Thread(target=restart_after_response, daemon=True).start()



class PrivacyToolHandler(BaseHTTPRequestHandler):
    server_version = "PrivacyTool/42"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, format_string: str, *args: object) -> None:
        # Keep the PowerShell-style launcher window readable.
        return

    def do_GET(self) -> None:
        self._handle_request(head_only=False)

    def do_HEAD(self) -> None:
        self._handle_request(head_only=True)

    def do_POST(self) -> None:
        path = urllib.parse.urlsplit(self.path).path
        if path == "/__privacy_tool_update/install":
            self._handle_update_install()
            return
        self._send_error(405, "Method Not Allowed")

    def _send_error(self, status: int, message: str) -> None:
        body = message.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        if self.command != "HEAD":
            self.wfile.write(body)

    def _handle_update_check(self, head_only: bool) -> None:
        try:
            update = get_latest_update()
            self._send_json(
                200,
                {
                    "ok": True,
                    "current": update["current"],
                    "latest": update["latest"],
                    "release_name": update["release_name"],
                    "release_url": update["release_url"],
                    "asset_name": update["asset_name"],
                    "available": update["available"],
                    "message": update["message"],
                },
            )
        except Exception as exc:
            self._send_json(502, {"ok": False, "message": str(exc)})

    def _handle_update_install(self) -> None:
        expected_host = "127.0.0.1:{}".format(self.server.server_port)
        expected_origin = "http://" + expected_host
        request_host = self.headers.get("Host", "").strip().lower()
        request_origin = self.headers.get("Origin", "").strip().rstrip("/")
        if request_host != expected_host or request_origin != expected_origin:
            self._send_error(403, "Forbidden")
            return
        try:
            if int(self.headers.get("Content-Length", "0") or "0") != 0:
                self._send_error(400, "Unexpected request body")
                return
        except ValueError:
            self._send_error(400, "Invalid request")
            return

        try:
            update = install_latest_update()
        except Exception as exc:
            self._send_json(502, {"ok": False, "message": str(exc)})
            return

        self._send_json(
            200,
            {
                "ok": True,
                "current": update["current"],
                "latest": update["latest"],
                "message": "更新已安裝，工具即將重新啟動。",
            },
        )
        self.server.schedule_restart()

    def _handle_request(self, head_only: bool) -> None:
        path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
        if path == "/__privacy_tool_update/check":
            self._handle_update_check(head_only)
            return
        if path == "/__privacy_tool_health":
            body = ("PrivacyTool-" + APP_VERSION).encode("ascii")
            content_type = "text/plain; charset=utf-8"
        elif re.fullmatch(r"/vendor/(?:cmaps|standard_fonts)/[A-Za-z0-9_.-]+\.(?:bcmap|pfb|ttf)", path):
            try:
                with zipfile.ZipFile(ROOT / "vendor/pdf-fonts.zip") as fonts:
                    body = fonts.read(path.removeprefix("/vendor/"))
            except (OSError, KeyError, zipfile.BadZipFile):
                self._send_error(404, "Not Found")
                return
            content_type = "application/octet-stream"
        else:
            filename = "index.html" if path in ("", "/") else path.lstrip("/")
            if filename not in ALLOWED_FILES:
                self._send_error(404, "Not Found")
                return
            try:
                body = (ROOT / filename).read_bytes()
            except OSError:
                self._send_error(404, "Not Found")
                return
            content_type = {".html":"text/html; charset=utf-8", ".css":"text/css; charset=utf-8", ".js":"application/javascript", ".mjs":"application/javascript", ".gz":"application/octet-stream", ".wasm":"application/wasm"}[Path(filename).suffix]

        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        if not head_only:
            self.wfile.write(body)


def read_saved_port() -> int:
    try:
        port = int(PORT_FILE.read_text(encoding="ascii").strip())
        if 1024 <= port <= 65535:
            return port
    except (OSError, ValueError):
        pass
    return DEFAULT_PORT


def candidate_ports(start_port: int):
    for offset in range(PORT_ATTEMPTS):
        port = start_port + offset
        if port > 65535:
            port = 20000 + (port - 65536)
        yield port


def is_privacy_tool_running(port: int) -> bool:
    url = f"http://127.0.0.1:{port}/__privacy_tool_health"
    request = urllib.request.Request(url, headers={"User-Agent": "PrivacyTool launcher"})
    try:
        with urllib.request.urlopen(request, timeout=1.0) as response:
            html = response.read(4096).decode("utf-8", errors="ignore")
        return html == "PrivacyTool-" + APP_VERSION
    except (OSError, urllib.error.URLError, TimeoutError):
        return False


def show_windows_error(message: str) -> None:
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(None, message, "隱私工具啟動", 0x10)
    except Exception:
        pass


WEBVIEW_DOWNLOAD_PAGE = "https://developer.microsoft.com/microsoft-edge/webview2/"
ACTIVE_WEBVIEW_WINDOW = None


def open_store_python() -> None:
    address = "ms-windows-store://search/?query=Python"
    try:
        os.startfile(address)  # type: ignore[attr-defined]
    except Exception:
        webbrowser.open("https://apps.microsoft.com/search?query=Python")


def start_setup_repair() -> bool:
    setup = ROOT / "隱私工具環境準備.py"
    if not setup.is_file():
        return False
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    try:
        subprocess.Popen(
            [sys.executable, str(setup), "--repair"],
            cwd=str(ROOT),
            creationflags=flags,
        )
        return True
    except OSError:
        return False


def ensure_runtime_package() -> bool:
    try:
        import webview  # noqa: F401
        return True
    except Exception:
        if start_setup_repair():
            return False
        raise RuntimeError("缺少桌面視窗套件，請重新執行 安裝軟體.cmd 修復。")


def run_app() -> int:
    saved_port = read_saved_port()
    server = None
    selected_port = saved_port
    existing_service = False

    for index, port in enumerate(candidate_ports(saved_port)):
        try:
            server = PrivacyToolHTTPServer(("127.0.0.1", port), PrivacyToolHandler)
            selected_port = port
            break
        except OSError:
            if is_privacy_tool_running(port):
                selected_port = port
                existing_service = True
                break
            if index == PORT_ATTEMPTS - 1:
                continue

    if server is None and not existing_service:
        raise OSError("找不到可用的本機連接埠。請關閉占用中的本機服務後再重試。")

    if server is not None:
        PORT_FILE.write_text(f"{selected_port}\n", encoding="ascii")
        server_thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.5},
            name="PrivacyToolLocalServer",
            daemon=True,
        )
        server_thread.start()

    url = f"http://127.0.0.1:{selected_port}/"
    profile = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "PrivacyTool" / "WebView2"
    profile.mkdir(parents=True, exist_ok=True)

    try:
        import webview
        webview.settings["ALLOW_DOWNLOADS"] = True
        window = webview.create_window(
            "隱私工具",
            url,
            width=1420,
            height=920,
            min_size=(1024, 700),
            resizable=True,
            maximized=True,
            text_select=True,
            background_color="#F4F7FB",
        )
        global ACTIVE_WEBVIEW_WINDOW
        ACTIVE_WEBVIEW_WINDOW = window
        webview.start(
            gui="edgechromium",
            private_mode=False,
            storage_path=str(profile),
        )
        return 0
    except Exception as exc:
        if server is not None:
            try:
                server.shutdown()
                server.server_close()
            except Exception:
                pass
        ACTIVE_WEBVIEW_WINDOW = None
        show_windows_error(
            "無法啟動隱私工具桌面視窗。請確認 Microsoft Edge WebView2 Runtime 已安裝；"
            "若仍無法啟動，請提供錯誤記錄。\n\n{}".format(exc)
        )
        try:
            webbrowser.open(WEBVIEW_DOWNLOAD_PAGE)
        except Exception:
            pass
        return 1
    finally:
        if server is not None:
            try:
                server.shutdown()
                server.server_close()
            except Exception:
                pass
        ACTIVE_WEBVIEW_WINDOW = None


def main() -> int:
    if sys.version_info < (3, 10):
        open_store_python()
        show_windows_error("隱私工具需要 Python 3.10 以上版本。已開啟 Microsoft Store 搜尋 Python，安裝完成後請重新執行。")
        return 1
    if not ensure_runtime_package():
        return 0
    try:
        return run_app()
    except Exception as exc:
        show_windows_error("無法啟動隱私工具：\n{}".format(exc))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

