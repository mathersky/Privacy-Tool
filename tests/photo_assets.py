"""Verify the installed desktop HTTP handler serves the image-only scripts."""

import argparse
import runpy
from pathlib import Path
from threading import Thread
from urllib.request import urlopen


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', type=Path, default=Path(__file__).resolve().parents[1] / 'app')
    app = parser.parse_args().app.resolve()
    launcher = runpy.run_path(str(app / '啟動工具.py'))
    server_class = launcher['PrivacyToolHTTPServer']
    handler = launcher['PrivacyToolHandler']
    with server_class(('127.0.0.1', 0), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            local_url = f'http://127.0.0.1:{server.server_port}'
            for name in ('photo-fields.js', 'photo-rescan.js'):
                with urlopen(f'{local_url}/{name}', timeout=5) as response:
                    assert response.headers.get_content_type() == 'application/javascript', name
                    assert response.read() == (app / name).read_bytes(), name
                print(f'PASS desktop serves {name}')
        finally:
            server.shutdown()
            thread.join()
