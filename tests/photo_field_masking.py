"""Synthetic full-field fixtures exported through the image editor."""

import argparse
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import urlsplit

from PIL import Image, ImageDraw, ImageFont
from playwright.sync_api import sync_playwright

from visual_privacy import TestServer


SOLID = (17, 27, 25)
PRIVATE = {'name', 'dob', 'phone', 'id'}
COLUMNS = {
    'serial': ('序號', 90), 'name': ('姓名', 250), 'mrn': ('病歷號', 148),
    'dob': ('出生日期', 182), 'visit': ('就診日期', 175),
    'id': ('身分證字號', 197), 'phone': ('聯絡電話', 314), 'print': ('列印日期', 162),
}


def roster(directory, label, order, *, size=24, top=35, short=False):
    font = ImageFont.truetype(r'C:\Windows\Fonts\msjh.ttc', size)
    pitch = size + 24
    records = [
        dict(name='米卡·尤明', dob='1990/05/18', id='Z200084279', phone='0912-345-678'),
        dict(name='歐陽珮蕎‧宇明菲', dob='089/04/09', id='E100029731', phone='(02) 2345-6789 分機 112'),
        dict(name='林𠮷安', dob='112/02/30', id='', phone='0922-125-678'),
        dict(name='端木洵・亞魯', dob='2000/02/29', id='R281065021', phone='0932-345-678'),
    ]
    if short:
        records = records[:1]
    width = 40 + sum(COLUMNS[k][1] for k in order)
    bottom = top + (len(records) + 1) * pitch
    image = Image.new('RGB', (width, bottom + 80 if top < 100 else bottom + 480), 'white')
    draw = ImageDraw.Draw(image)
    edges = [20]
    for kind in order:
        edges.append(edges[-1] + COLUMNS[kind][1])
    for x in edges:
        draw.line((x, top, x, bottom), fill='#51606d')
    for y in range(top, bottom + 1, pitch):
        draw.line((edges[0], y, edges[-1], y), fill='#51606d')
    fields, lines, calls, original, blanks = [], [], [], [], []

    def write(text, x, y, kind):
        draw.text((x, y), text, font=font, fill='black')
        x0, y0, x1, y1 = draw.textbbox((x, y), text, font=font)
        mask = Image.new('L', (x1 - x0, y1 - y0))
        ImageDraw.Draw(mask).text((x - x0, y - y0), text, font=font, fill=255)
        pixels = [(x0+a, y0+b) for b in range(mask.height) for a in range(mask.width)
                  if mask.getpixel((a, b)) >= 170]
        fields.append((kind, text, pixels))
        return {'text': text, 'bbox': {'x0': x0, 'y0': y0, 'x1': x1, 'y1': y1}}

    headings = [write(COLUMNS[key][0], x + 9, top + 6, 'heading') for x, key in zip(edges, order)]
    lines.append({'words': headings})
    for i, record in enumerate(records):
        y = top + (i + 1) * pitch + 6
        data = {**record, 'serial':f'{i+11:02}', 'mrn':f'M00928{i}',
                'visit':'115/05/06', 'print':'115/06/07'}
        words = []
        for x, key in zip(edges, order):
            value = data[key]
            if not value:
                blanks.append((x+8, y, x+COLUMNS[key][1]-8, y+size+4))
                continue
            word = write(value, x + 9, y, key)
            if key not in PRIVATE:
                words.append(word)
                continue
            if key == 'id':
                calls.append({'text': '' if i in (1, 3) else value, 'review': i in (1, 3)})
            elif key == 'phone' and i == 1:
                calls.append({'text':'(02) 2345-6789 分機 112', 'review':False})
            elif key == 'name' or i == 0 or (key == 'dob' and i == 2):
                text = {'1990/05/18': '199O/05/18', '0912-345-678': '0912-34S-678'}.get(value, value)
                calls.append({'text':text, 'review':value == '112/02/30'})
                if key == 'name' and i == 0:
                    # Simulate a name already recognized through its first part.
                    left = write('米卡', x + 9, y, 'part')['bbox']
                    fields.pop()
                    words.append({'text':'米卡','bbox':left})
                    original.append(dict(x=left['x0']-2, y=left['y0']-2,
                                         w=left['x1']-left['x0']+4, h=left['y1']-left['y0']+4, kind=key))
            else:
                box = word['bbox']
                words.append(word)
                original.append(dict(x=box['x0']-2, y=box['y0']-2,
                                     w=box['x1']-box['x0']+4, h=box['y1']-box['y0']+4, kind=key))
        lines.append({'words':words})
    lines.append({'words':[write('合計 5 筆', 30, bottom+18, 'footer'),
                           write('K-0472', edges[-2]+9, bottom+18, 'footer')]})
    path = directory / f'{label}.png'
    image.save(path)
    return path, fields, blanks, {'lines':lines, 'original':original, 'calls':calls}


MOCK_READS = """fixture => {
  window.fixture = fixture;
  window.crops = [];
  PrivacyOCR.scan = async (_, worker, opts) => {
    if (!opts?.onPass) throw new Error('Unexpected full-image pass');
    const pass = {lines:window.fixture.lines, sx:1, sy:1};
    opts.onPass(pass);
    opts.onPass(pass);
    return {privacyBoxes:window.fixture.original};
  };
  PrivacyOCR.worker = async () => ({
    setParameters: async p => { if (p.tessedit_pageseg_mode !== '7') throw new Error('Expected local OCR'); },
    recognize: async canvas => {
      const i = crops.length;
      crops.push([canvas.width, canvas.height]);
      if (window.cropDelay) await new Promise(resolve => setTimeout(resolve, window.cropDelay));
      const text = fixture.calls[i]?.text;
      if (!text) return {data:{}};
      const pixels = canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
      let x0=canvas.width, y0=canvas.height, x1=0, y1=0;
      for (let y=0; y<canvas.height; y++) for (let x=0; x<canvas.width; x++) {
        if (pixels[(y*canvas.width+x)*4]>140) continue;
        x0=Math.min(x0,x); y0=Math.min(y0,y); x1=Math.max(x1,x+1); y1=Math.max(y1,y+1);
      }
      return {data:{text,confidence:95,lines:[{text,bbox:{x0,y0,x1,y1}}]}};
    },
    terminate: async () => {},
  });
  PrivacyPhotoRescan.scan = async () => [];
}"""


def wait_done(page, enhanced=False):
    page.wait_for_function(
        '(caption) => !document.querySelector("#reviewCheck").disabled && '
        'document.querySelector("#progressCaption").textContent.startsWith(caption)',
        arg='加強辨識已完成' if enhanced else '辨識已完成', timeout=35_000)


def export(page, path):
    page.locator('#reviewCheck').check()
    with page.expect_download() as pending:
        page.locator('#downloadButton').click()
    pending.value.save_as(path)


def compare_png(path, fields, blanks):
    with Image.open(path) as output:
        pixels = output.convert('RGB').load()
        for kind, label, core in fields:
            match = sum(pixels[p] == SOLID for p in core)
            assert match == (len(core) if kind in PRIVATE else 0), (path.name, kind, label, match, len(core))
        for x0,y0,x1,y1 in blanks:
            assert not any(pixels[x,y] == SOLID for x in range(x0,x1) for y in range(y0,y1)), path.name


def check_editor(page, url, root, full, short):
    page.goto(url)
    path, _, _, ocr = full
    page.evaluate(MOCK_READS, ocr)
    page.evaluate('window.cropDelay = 180')
    page.locator('#fileInput').set_input_files(path)
    page.wait_for_function('crops.length === 1')
    assert page.locator('#reviewCheck').is_disabled()
    assert page.locator('#downloadButton').is_disabled()
    page.locator('#manualButton').click()
    page.locator('#imageCanvas').evaluate('''canvas => {
      const r = canvas.getBoundingClientRect();
      canvas.setPointerCapture = () => {};
      for (const [type,x,y] of [['pointerdown',20,20],['pointermove',70,45],['pointerup',70,45]]) {
        canvas.dispatchEvent(new PointerEvent(type,{pointerId:1,clientX:r.left+x,clientY:r.top+y,bubbles:true}));
      }
    }''')
    page.locator('#manualButton').click()
    wait_done(page)
    assert page.locator('.mask-row.manual').count() == 1
    count = page.locator('.mask-row').count()
    page.locator('#undoButton').click()
    assert page.locator('.mask-row').count() == count - 1
    page.locator('#redoButton').click()
    assert page.locator('.mask-row').count() == count
    print('PASS 局部重讀進行中加入手動框，完成後可復原與重做', flush=True)

    page.evaluate('crops.length = 0')
    page.locator('#fileInput').set_input_files(path)
    page.wait_for_function('crops.length === 1')
    other, fields, blanks, other_ocr = short
    page.evaluate('data => { window.fixture = data; window.cropDelay = 0; crops.length = 0; }', other_ocr)
    page.locator('#fileInput').set_input_files(other)
    wait_done(page)
    page.wait_for_timeout(250)  # Allow the superseded mock OCR request to settle.
    assert page.locator('.mask-row.manual').count() == 0
    output = root / 'after-switch.png'
    export(page, output)
    compare_png(output, fields, blanks)
    print('PASS 重讀中切換圖片，舊圖背景結果與手動框均未進入新圖 PNG', flush=True)

    for kind in sorted(PRIVATE):
        page.locator(f'#categoryChecks label:has([data-category="{kind}"])').click()
    page.reload()
    assert all(not page.locator(f'[data-category={kind}]').is_checked() for kind in PRIVATE)
    page.evaluate(MOCK_READS, other_ocr)
    page.locator('#fileInput').set_input_files(other)
    wait_done(page)
    assert page.evaluate('crops.length') == 0
    assert page.locator('.mask-row').count() == 0
    for kind in sorted(PRIVATE):
        page.locator(f'#categoryChecks label:has([data-category="{kind}"])').click()
    wait_done(page)
    output = root / 'after-category-selection.png'
    export(page, output)
    compare_png(output, fields, blanks)
    page.reload()
    assert all(page.locator(f'[data-category={kind}]').is_checked() for kind in PRIVATE)
    print('PASS 四類停用時無局部重讀，重新勾選後補框並跨重新載入保留偏好', flush=True)
    page.evaluate(MOCK_READS, {**other_ocr, 'lines': other_ocr['lines'][1:]})
    page.locator('#fileInput').set_input_files(other)
    wait_done(page)
    assert page.evaluate('crops.length') == 0
    assert page.locator('.mask-row').count() == len(other_ocr['original'])
    print('PASS 找不到表頭時維持原辨識框', flush=True)


def run(args, root, url):
    fixtures = [
        roster(root, 'reordered', ['serial','phone','mrn','name','visit','id','dob','print']),
        roster(root, 'short', ['visit','id','name','serial','print','phone','dob','mrn'], short=True),
        roster(root, 'long-small', ['serial','name','print','phone','id','mrn','dob','visit'], size=17, top=3705),
    ]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chrome, args=['--disable-gpu'])
        page = browser.new_page(accept_downloads=True, viewport={'width':1500,'height':1000})
        page.route('**/*', lambda req: req.continue_() if urlsplit(req.request.url).hostname == '127.0.0.1' else req.abort())
        for path, fields, blanks, ocr in fixtures:
            page.goto(url)
            page.evaluate(MOCK_READS, ocr)
            page.locator('#fileInput').set_input_files(path)
            wait_done(page)
            for mode in ('normal', 'enhanced'):
                if mode == 'enhanced':
                    page.locator('#enhanceButton').click()
                    wait_done(page, enhanced=True)
                output = root / f'{path.stem}-{mode}.png'
                export(page, output)
                compare_png(output, fields, blanks)
                assert page.evaluate('crops.length') == len(ocr['calls']), path
                review = page.locator('.mask-detail', has_text='欄位待確認').count()
                assert review == sum(c['review'] for c in ocr['calls']), (
                    path, mode, review, page.evaluate('crops'), page.locator('#maskList').inner_text(), ocr['calls'])
                print(f'PASS {path.stem} {mode} 全欄筆畫、鄰欄、頁尾與空白格', flush=True)
        check_editor(page, url, root, fixtures[0], fixtures[1])
        browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', type=Path, default=Path(__file__).resolve().parents[1] / 'app')
    parser.add_argument('--vendor', type=Path, required=True)
    parser.add_argument('--chrome', required=True)
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(TestServer, app=args.app, vendor=args.vendor)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with TemporaryDirectory() as temporary:
                root = args.out or Path(temporary)
                root.mkdir(parents=True, exist_ok=True)
                run(args, root, f'http://127.0.0.1:{server.server_port}/index.html')
        finally:
            server.shutdown()
