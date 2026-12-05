"""Exercise screenshot table masking with a synthetic missed OCR cell."""

import argparse
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import urlsplit

from PIL import Image, ImageChops, ImageDraw, ImageFont
from playwright.sync_api import sync_playwright

from visual_privacy import TestServer


def draw_grid(path, *, selected=False, gap='id'):
    image = Image.new('RGB', (1010, 300), 'white')
    draw = ImageDraw.Draw(image)
    glyphs = Image.new('L', image.size)
    expected = ImageDraw.Draw(glyphs)
    header = ImageFont.truetype(r'C:\Windows\Fonts\msjh.ttc', 12)
    body = ImageFont.truetype(r'C:\Windows\Fonts\arial.ttf', 11)
    draw.rectangle((4, 5, 1005, 26), fill='#f3f4f5')
    for x, label in [(64, '姓名'), (187, '序號'), (303, '日期'), (413, '病歷號'),
                     (543, '身分證'), (671, '生日'), (787, '年齡'), (888, '用途')]:
        draw.text((x, 9), label, font=header, fill='#162d44')

    cell = (523, 103, 618, 120)
    for index, serial in enumerate(['Z200084275', 'E100029731', 'H209128167', 'R281065021',
                                    'P211390705', 'F202178217', 'L109257081', 'Q200036812']):
        y = 28 + 19 * index
        color = '#183553'
        if index == 4 and selected:
            draw.rectangle((4, y - 2, 1005, y + 16), fill='#244d70')
            color = '#f7fbff'
        if index == 4 and gap == 'blank':
            serial = ''
        if index == 4 and gap == 'short':
            serial = 'N/A'
        draw.text((62, y), '林測試', font=header, fill=color)
        draw.text((191, y), str(86 - index), font=body, fill=color)
        draw.text((302, y), '2024-10-21', font=body, fill=color)
        draw.text((410, y), 'P01832', font=body, fill=color)
        draw.text((536, y), serial, font=body, fill=color)
        draw.text((664, y), '1980/03/15', font=body, fill=color)
        draw.text((793, y), '44', font=body, fill=color)
        if index == 4 and gap != 'blank':
            expected.text((536, y), serial, font=body, fill=255)
    draw.line((3, 191, 1006, 191), fill='#c6ced5')
    draw.text((536, 212), '202400001', font=body, fill='#183553')
    image.save(path)
    return image, glyphs, cell


MOCK_MISSED_CELL = '''region => {
    const make = PrivacyOCR.worker;
    PrivacyOCR.worker = async (...args) => {
        const worker = await make(...args);
        const recognize = worker.recognize;
        worker.recognize = async (canvas, ...options) => {
            const result = await recognize(canvas, ...options);
            if (Math.abs(canvas.width / canvas.height - 1010 / 300) > .02) return result;
            const scale = canvas.width / 1010;
            for (const block of result.data.blocks || []) for (const paragraph of block.paragraphs) {
                for (const line of paragraph.lines) {
                    line.words = line.words.filter(word => {
                        const centerX = (word.bbox.x0 + word.bbox.x1) / (2 * scale);
                        const centerY = (word.bbox.y0 + word.bbox.y1) / (2 * scale);
                        return centerX < region[0] || centerX >= region[2] || centerY < region[1] || centerY >= region[3];
                    });
                }
                paragraph.lines = paragraph.lines.filter(line => line.words.length);
            }
            return result;
        };
        return worker;
    };
}'''


def run(args, directory, url):
    failures = []

    def check(name, passed):
        print(f'{"PASS" if passed else "FAIL"} {name}', flush=True)
        if not passed:
            failures.append(name)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chrome)
        context = browser.new_context(accept_downloads=True)
        context.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).hostname in ('127.0.0.1', None) else route.abort())
        page = context.new_page()
        for selected, gap in [(False, 'id'), (True, 'id'), (False, 'blank'), (True, 'blank'), (False, 'short')]:
            label = f'{gap} on {"selected" if selected else "normal"} row'
            path = directory / f'{gap}-{selected}.png'
            original, glyphs, cell = draw_grid(path, selected=selected, gap=gap)
            page.goto(url + '/index.html')
            # Isolate ID masking from the independently selected birthday and phone categories.
            for kind in ('name', 'dob', 'phone', 'address'):
                page.locator(f'[data-category="{kind}"]').uncheck()
            page.evaluate(MOCK_MISSED_CELL, cell)
            page.locator('#fileInput').set_input_files(path)
            page.wait_for_function("!document.querySelector('#reviewCheck').disabled", timeout=120_000)
            page.locator('#reviewCheck').check()
            with page.expect_download() as event:
                page.locator('#downloadButton').click()
            with Image.open(event.value.path()) as image:
                exported = image.convert('RGB')
            if gap == 'id':
                left, top, right, bottom = glyphs.getbbox()
                check(label + ': all 10 missed glyphs are covered', all(
                    glyphs.getpixel((x, y)) <= 50 or exported.getpixel((x, y)) == (17, 27, 25)
                    for x in range(left, right) for y in range(top, bottom)))
            else:
                area = glyphs.getbbox() if gap == 'short' else cell
                check(label + ': cell stays as-is', ImageChops.difference(original.crop(area), exported.crop(area)).getbbox() is None)
            unchanged = [(398, 101, 458, 122), (644, 101, 725, 122), (526, 195, 618, 240)]
            check(label + ': neighbouring columns and footer preserved', all(
                ImageChops.difference(original.crop(box), exported.crop(box)).getbbox() is None for box in unchanged))
        browser.close()
    return bool(failures)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', type=Path, default=Path(__file__).resolve().parents[1] / 'app')
    parser.add_argument('--vendor', type=Path, required=True)
    parser.add_argument('--chrome', required=True)
    args = parser.parse_args()
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(TestServer, app=args.app.resolve(), vendor=args.vendor.resolve()))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with TemporaryDirectory(prefix='privacy-id-table-') as temporary:
            failure = run(args, Path(temporary), f'http://127.0.0.1:{server.server_port}')
    finally:
        server.shutdown()
        server.server_close()
    raise SystemExit(failure)
