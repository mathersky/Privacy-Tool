"""Taiwan ID OCR regression cases generated with synthetic text and geometry.

Run with --vendor <offline app/vendor> and --chrome <Chromium executable>.
Requires Pillow and Playwright (and the visual_privacy test module dependencies).
"""

import argparse
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import urlsplit

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont
from playwright.sync_api import sync_playwright

from visual_privacy import TestServer


def ocr_line(text, x, y, pitch=16):
    words = []
    for char in text:
        if not char.isspace():
            bbox = {'x0': x, 'y0': y, 'x1': x + pitch - 3, 'y1': y + 24}
            words.append({'text': char, 'bbox': bbox, 'symbols': [{'text': char, 'bbox': bbox}]})
        x += pitch
    return {'text': text, 'words': words, 'confidence': 90,
            'bbox': {'x0': words[0]['bbox']['x0'], 'y0': y, 'x1': x, 'y1': y + 24}}


def regions_cover(boxes, expected):
    x0, y0, x1, y1 = expected
    return any(b['kind'] == 'id' and b['x'] <= x0 and b['x'] + b['w'] >= x1
               and b['y'] <= y0 and b['y'] + b['h'] >= y1 for b in boxes)


def create_fixture(path, *, separated=False, contrast=False, rotation=None):
    card = Image.new('RGB', (760, 440), '#f5f0df')
    draw = ImageDraw.Draw(card)
    text_layer = Image.new('L', card.size, 0)
    text_pixels = ImageDraw.Draw(text_layer)
    zh = ImageFont.truetype(r'C:\Windows\Fonts\msjh.ttc', 29)
    serial_font = ImageFont.truetype(r'C:\Windows\Fonts\consola.ttf', 46)
    draw.text((40, 35), '合成測試卡片', font=zh, fill='#303d3b')
    draw.text((40, 100), '姓名：溫測試', font=zh, fill='#151b18')
    draw.text((40, 155), '出生日期：民國 80 年 6 月 21 日', font=zh, fill='#151b18')
    draw.text((40, 271), '統一編號', font=zh, fill='#151b18')
    draw.text((41, 365), '公開說明', font=zh, fill='#151b18')
    if contrast:
        draw.rectangle((234, 260, 693, 320), fill='#aaa293')

    x = 255
    for i, char in enumerate('Z201003096'):
        draw.text((x, 259), char, font=serial_font, fill='#59544b' if contrast else '#121511')
        text_pixels.text((x, 259), char, font=serial_font, fill=255)
        x += 27
        if separated and i in (0, 8):
            x += 27
    if contrast:
        card = card.filter(ImageFilter.GaussianBlur(1.0))
        text_layer = text_layer.filter(ImageFilter.MaxFilter(3))
    if rotation is not None:
        card = card.transpose(rotation)
        text_layer = text_layer.transpose(rotation)
    card.save(path)
    return text_layer


def run(args, root, url):
    failed = []

    def check(name, passed, details=None):
        print(f'{"PASS" if passed else "FAIL"} {name}', flush=True)
        if not passed:
            failed.append(name)
            if details is not None:
                print(details, flush=True)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chrome)
        context = browser.new_context(accept_downloads=True)
        context.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).hostname in ('127.0.0.1', None) else route.abort())
        page = context.new_page()
        page.goto(url + '/index.html')
        def detect(*lines):
            return page.evaluate('lines => PrivacyOCR.detect(lines, 1, 800, 700)', lines)

        label = ocr_line('身分證字號', 20, 90, 21)
        first = ocr_line('Z', 165, 90)
        digits = ocr_line('2O1OO3O9', 200, 91)
        last = ocr_line('6', 341, 91)
        # All values are synthetic, including values with an invalid check digit.
        for name, lines, expected in (
            ('split first letter, digits and check digit on one row', [last, label, first, digits], (165, 90, 354, 115)),
            ('missing check digit extends the box by one character', [label, ocr_line('Z20100309', 166, 90)], (166, 90, 323, 114)),
            ('missing first letter extends the box to the left', [label, ocr_line('201003096', 182, 90)], (166, 90, 320, 114)),
            ('three OCR confusions with a strong label', [label, ocr_line('Z2O1O03O96', 165, 90)], (165, 90, 322, 114)),
            ('full-width lowercase letter and digits', [ocr_line('ｚ２０１００３０９６', 95, 200)], (95, 200, 252, 224)),
            ('full ID with a label and a misread second digit', [label, ocr_line('Z701003096', 165, 90)], (165, 90, 322, 114)),
            ('partially masked ID covers all remaining visible digits', [label, ocr_line('Z20****096', 165, 90)], (165, 90, 322, 114)),
            ('ID beneath a separate label is covered', [label, ocr_line('Z201003096', 21, 134)], (21, 134, 178, 158)),
        ):
            boxes = detect(*lines)
            check(name, regions_cover(boxes, expected), boxes)

        for name, lines in (
            ('standalone nine-digit code has no inferred ID', [ocr_line('201003096', 95, 200)]),
            ('separated columns are not joined as an ID', [ocr_line('Z', 95, 200), ocr_line('201003096', 345, 200)]),
            ('different text rows are not joined as an ID', [ocr_line('Z', 95, 200), ocr_line('201003096', 110, 245)]),
            ('long product identifier does not get a partial ID box', [ocr_line('TZ201003096X', 95, 200)]),
            ('mobile number is not interpreted as a national ID', [ocr_line('0900000000', 95, 200)]),
        ):
            boxes = detect(*lines)
            check(name, not any(box['kind'] == 'id' for box in boxes), boxes)
        boxes = detect(ocr_line('姓名：溫測試', 18, 90), ocr_line('出生日期：1990/06/21', 18, 135),
                       ocr_line('身分證字號：Z201003096', 18, 180))
        check('same card still detects the name and date of birth', {'name', 'dob', 'id'}.issubset({b['kind'] for b in boxes}), boxes)
        for name, text in (
            ('adjacent demographic marker', 'Z201003096 M'), ('adjacent date', 'Z201003096 1991/06/21'),
            ('trailing table border', 'Z201003096|'), ('dash suffix', 'Z201003096-01'),
        ):
            boxes = detect(label, ocr_line(text, 165, 90))
            check(f'full ID before {name}', regions_cover(boxes, (165, 90, 322, 114)), boxes)
        boxes = detect(ocr_line('NO.Z201003096', 96, 90))
        check('full ID after a punctuated prefix', regions_cover(boxes, (144, 90, 301, 114)), boxes)
        boxes = detect(ocr_line('|Z201003096|', 96, 90))
        check('full ID between two table borders', regions_cover(boxes, (112, 90, 269, 114)), boxes)
        boxes = detect(ocr_line('Z201003096 A123456789', 96, 90))
        check('two separate IDs on one row', regions_cover(boxes, (96, 90, 253, 114)) and
              regions_cover(boxes, (272, 90, 429, 114)), boxes)
        for name, text, x0, x1 in (
            ('missing check digit before a marker', 'Z20100309 M', 165, 322),
            ('missing check digit before a date', 'Z20100309 1991/06/21', 165, 322),
            ('missing initial letter before a marker', '201003096 M', 149, 306),
        ):
            boxes = detect(label, ocr_line(text, 165, 90))
            right_edges = [box['x'] + box['w'] for box in boxes if box['kind'] == 'id']
            check(name, regions_cover(boxes, (x0, 90, x1, 114)) and max(right_edges, default=0) <= 325, boxes)

        for name, options in (
            ('clear synthetic card', {}), ('spaced head and check digit', {'separated': True}),
            ('low-contrast synthetic card', {'contrast': True, 'separated': True}),
            ('low-contrast synthetic card turned 90 degrees', {'contrast': True, 'separated': True, 'rotation': Image.Transpose.ROTATE_90}),
            ('low-contrast synthetic card turned 180 degrees', {'contrast': True, 'separated': True, 'rotation': Image.Transpose.ROTATE_180}),
            ('low-contrast synthetic card turned 270 degrees', {'contrast': True, 'separated': True, 'rotation': Image.Transpose.ROTATE_270}),
        ):
            path = root / (name + '.png')
            glyphs = create_fixture(path, **options)
            page.locator('#fileInput').set_input_files(path)
            page.wait_for_function("!document.querySelector('#reviewCheck').disabled", timeout=120_000)
            page.locator('#reviewCheck').check()
            with page.expect_download() as event:
                page.locator('#downloadButton').click()
            with Image.open(event.value.path()) as image:
                output = image.convert('RGB')
            x0, y0, x1, y1 = glyphs.getbbox()
            exposed = sum(glyphs.getpixel((x, y)) > 50 and output.getpixel((x, y)) != (17, 27, 25)
                          for y in range(y0, y1) for x in range(x0, x1))
            check(f'{name}: all 10 glyphs covered in exported PNG', exposed == 0, f'{exposed} exposed synthetic glyph pixels')
            with Image.open(path) as source:
                caption = (38, 360, 175, 407)
                if options.get('rotation') is not None:
                    caption = {
                        Image.Transpose.ROTATE_90: (360, 760 - 175, 407, 760 - 38),
                        Image.Transpose.ROTATE_180: (760 - 175, 440 - 407, 760 - 38, 440 - 360),
                        Image.Transpose.ROTATE_270: (440 - 407, 38, 440 - 360, 175),
                    }[options['rotation']]
                check(f'{name}: unrelated caption preserved',
                      ImageChops.difference(source.crop(caption), output.crop(caption)).getbbox() is None)
        browser.close()
    return len(failed)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', type=Path, default=Path(__file__).resolve().parents[1] / 'app')
    parser.add_argument('--vendor', type=Path, required=True)
    parser.add_argument('--chrome', required=True)
    arguments = parser.parse_args()
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(TestServer, app=arguments.app.resolve(), vendor=arguments.vendor.resolve()))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with TemporaryDirectory(prefix='privacy-taiwan-id-') as temporary:
            exit_code = run(arguments, Path(temporary), f'http://127.0.0.1:{server.server_port}')
    finally:
        server.shutdown()
        server.server_close()
    raise SystemExit(bool(exit_code))
