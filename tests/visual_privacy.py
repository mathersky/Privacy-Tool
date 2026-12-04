"""Offline integration test. Requires Pillow, Playwright, python-docx and PyMuPDF.

Pass the extracted v42.1 vendor directory, a Chromium executable and FFmpeg.
Fixtures and exports contain only generated data and live in a temporary folder.
"""

import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import io
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import urlsplit
from zipfile import ZipFile

from docx import Document
from docx.shared import Inches
import pymupdf
from PIL import Image, ImageDraw, ImageFont
from playwright.sync_api import sync_playwright


class TestServer(SimpleHTTPRequestHandler):
    def __init__(self, *args, app, vendor, **kwargs):
        self.vendor = vendor
        super().__init__(*args, directory=str(app), **kwargs)

    def log_message(self, *_):
        pass

    def translate_path(self, path):
        resolved = Path(super().translate_path(path))
        relative = resolved.relative_to(self.directory)
        if relative.parts[:1] == ("vendor",):
            return str(self.vendor.joinpath(*relative.parts[1:]))
        return str(resolved)


def create_fixtures(root):
    john, number = "TEST PERSON", "(02) 0000-0000"
    font = ImageFont.truetype(r"C:\Windows\Fonts\arial.ttf", 32)
    image = Image.new("RGB", (760, 210), "white")
    draw = ImageDraw.Draw(image)
    draw.text((30, 22), "NAME: " + john, font=font, fill="black")
    draw.text((30, 74), "TEL: " + number, font=font, fill="black")
    draw.text((30, 126), "ISSUE DATE: 2024-12-31", font=font, fill="black")
    image.save(root / "form.png")
    image.transpose(Image.Transpose.ROTATE_90).save(root / "sideways.png")
    image.transpose(Image.Transpose.ROTATE_180).save(root / "upside-down.png")
    image.transpose(Image.Transpose.ROTATE_270).save(root / "other-side.png")
    names = Image.new("RGB", (800, 160), "white")
    draw = ImageDraw.Draw(names)
    draw.text((30, 22), "PATIENT NAME: " + john, font=font, fill="black")
    draw.text((30, 75), "DOB: 1990/01/02", font=font, fill="black")
    names.save(root / "patient.png")
    dark = Image.new("RGB", (540, 100), "#111b27")
    ImageDraw.Draw(dark).text((22, 24), "MRN: 000-123456", font=font, fill="#d3e2ef")
    dark.save(root / "dark.png")
    desktop = Image.new("RGB", (800, 640), "#111b27")
    card = ImageDraw.Draw(desktop)
    card.rectangle((40, 250, 560, 362), fill="white")
    card.text((65, 280), "MRN: 000-123456", font=font, fill="black")
    desktop.save(root / "light-card.png")

    large = Image.new("RGB", (3000, 850), "white")
    tiny = ImageFont.truetype(r"C:\Windows\Fonts\arial.ttf", 22)
    ImageDraw.Draw(large).text((2500, 400), "MRN: 000-123456", font=tiny, fill="black")
    large.save(root / "small-text.png")
    word = Document()
    word.add_paragraph("Synthetic visual recognition fixture")
    word.add_picture(str(root / "small-text.png"), width=Inches(6))
    word.sections[0].header.paragraphs[0].add_run().add_picture(str(root / "dark.png"), width=Inches(3))
    word.save(root / "embedded.docx")

    pdf = pymupdf.open()
    page = pdf.new_page(width=612, height=792)
    page.insert_text((60, 65), "Synthetic visual recognition fixture", fontsize=14)
    page.insert_image(pymupdf.Rect(380, 380, 494, 401), filename=root / "dark.png")
    pdf.save(root / "mixed.pdf")
    pdf.close()
    pdf = pymupdf.open()
    page = pdf.new_page(width=612, height=792)
    page.insert_text((60, 65), "Synthetic PDF form", fontsize=14)
    field = pymupdf.Widget()
    field.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    field.field_name = "synthetic-caption"
    field.field_value = "MRN: 000-123456"
    field.rect = pymupdf.Rect(90, 100, 360, 140)
    field.text_fontsize = 19
    page.add_widget(field)
    pdf.save(root / "widget.pdf")
    pdf.close()

    for i, label in enumerate(("", "MRN: 000-123456", "")):
        frame = Image.new("RGB", (540, 100), "#111b27")
        ImageDraw.Draw(frame).text((22, 24), label, font=font, fill="#d3e2ef")
        frame.save(root / f"frame-{i}.png")


def covered(boxes, kind, point):
    x, y = point
    return any(box["kind"] == kind and box["x"] <= x < box["x"] + box["w"]
               and box["y"] <= y < box["y"] + box["h"] for box in boxes)


def masked(pixel):
    r, g, b = pixel[:3]
    return r < 65 and g < 65 and b < 65


def run(args, root, url):
    create_fixtures(root)

    def encode_video(pattern, name):
        subprocess.run([args.ffmpeg, "-v", "error", "-framerate", "10", "-i", str(root / pattern),
                        "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", str(root / name)], check=True)

    encode_video("frame-%d.png", "one-frame.webm")
    for i, color in enumerate(("#ffee00", "#00aaff", "#ef4500")):
        frame = Image.open(root / "dark.png").copy()
        ImageDraw.Draw(frame).rectangle((485, 70, 515, 90), fill=color)
        frame.save(root / f"gap-{i}.png")
    encode_video("gap-%d.png", "gap.webm")
    Image.new("RGB", (540, 100), "white").save(root / "gap-1.png")
    encode_video("gap-%d.png", "scene-cut.webm")
    failures = []

    def check(name, condition):
        print(f"{'PASS' if condition else 'FAIL'} {name}", flush=True)
        if not condition:
            failures.append(name)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chrome, headless=True)
        context = browser.new_context(accept_downloads=True)
        context.route("**/*", lambda route: route.continue_() if urlsplit(route.request.url).hostname in ("127.0.0.1", None) else route.abort())
        page = context.new_page()
        page.on("pageerror", lambda error: print(f"PAGE ERROR {error}", flush=True))
        page.goto(url + "/index.html")
        page.evaluate("""() => {
            window.scans = [];
            window.forcedVideoDrop = false;
            window.videoCalls = 0;
            const scan = PrivacyOCR.scan;
            PrivacyOCR.scan = async (...args) => {
                const result = await scan(...args);
                scans.push(result.privacyBoxes);
                if (forcedVideoDrop && args[2]?.video && ++videoCalls === 2) return {privacyBoxes: []};
                return result;
            };
        }""")
        for file, probes in (
            ("form.png", [("entire English name", "name", (282, 40), True),
                          ("Taiwan 8-digit landline", "phone", (262, 92), True),
                          ("issue date preserved", "dob", (280, 145), False)]),
            ("sideways.png", [("sideways name coordinates", "name", (40, 760 - 282), True)]),
            ("upside-down.png", [("upside down name coordinates", "name", (760 - 282, 210 - 40), True)]),
            ("other-side.png", [("other sideways name coordinates", "name", (210 - 40, 282), True)]),
            ("patient.png", [("composite English patient-name label", "name", (410, 40), True),
                             ("next birth-date label was not masked as name", "name", (56, 95), False)]),
            ("dark.png", [("light-on-dark medical record number", "id", (260, 48), True)]),
            ("light-card.png", [("light card on a dark background", "id", (275, 300), True)]),
        ):
            scans = page.evaluate("scans.length")
            page.locator("#fileInput").set_input_files(root / file)
            page.wait_for_function("count => scans.length > count", arg=scans, timeout=120_000)
            boxes = page.evaluate("scans.at(-1)")
            for name, kind, point, expected in probes:
                passed = covered(boxes, kind, point) == expected
                check(name, passed)
                if not passed:
                    print(f"{file} {boxes}", flush=True)
        page.locator("#fileInput").set_input_files(root / "one-frame.webm")
        page.wait_for_function("!document.querySelector('#vReview').disabled", timeout=120_000)
        counts = [page.locator("#vCount").inner_text()]
        for expected_index in (2, 3):
            page.locator("#vNext").click()
            page.wait_for_function("i => document.querySelector('#vPosition').textContent.includes('第 '+i+' / 3')", arg=expected_index)
            counts.append(page.locator("#vCount").inner_text())
        print(f"Video counts {counts}", flush=True)
        check("video detects one-frame private MRN only", [line.split()[0] for line in counts] == ["0", "1", "0"])
        page.locator("#vReview").check()
        with page.expect_download(timeout=120_000) as event:
            page.locator("#vExport").click()
        exported_video = root / "masked.webm"
        event.value.save_as(exported_video)
        raw = subprocess.check_output([args.ffmpeg, "-v", "error", "-i", str(exported_video), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
        size = 540 * 100 * 3
        check("video export preserves all three frames", len(raw) == size * 3)
        if len(raw) == size * 3:
            frame = Image.frombytes("RGB", (540, 100), raw[size:2 * size])
            check("video export removes MRN pixels", max(channel[1] for channel in frame.crop((110, 27, 263, 57)).getextrema()) < 100)
        for filename, expected in (("gap.webm", 1), ("scene-cut.webm", 0)):
            page.evaluate("forcedVideoDrop = true; videoCalls = 0")
            page.locator("#fileInput").set_input_files(root / filename)
            page.wait_for_function("!document.querySelector('#vReview').disabled", timeout=120_000)
            page.locator("#vNext").click()
            page.wait_for_function("document.querySelector('#vPosition').textContent.includes('第 2 / 3')")
            count = page.locator("#vCount").inner_text()
            middle_boxes = count.split()[0]
            check(f"{filename} handles a forced middle-frame OCR miss", middle_boxes == str(expected))

        page.goto(url + "/document.html?tab=word")
        page.locator("#file").set_input_files(root / "embedded.docx")
        page.wait_for_function("document.querySelector('#status').matches('.ok,.error')", timeout=180_000)
        print(f"Word status {page.locator('#status').inner_text()}", flush=True)
        page.locator("#pdfReview").check()
        with page.expect_download() as event:
            page.locator("#download").click()
        with ZipFile(event.value.path()) as word:
            media = [Image.open(io.BytesIO(word.read(part.filename))).convert("RGB")
                     for part in word.infolist() if part.filename.startswith("word/media/") and not part.is_dir()]
            check("DOCX export drops the original thumbnail", not any(name.startswith("docProps/thumbnail.") for name in word.namelist()))
        large = next(image for image in media if image.width == 3000)
        header = next(image for image in media if image.width == 540)
        check("DOCX export masks the small original-resolution image text", masked(large.getpixel((2650, 413))))
        check("DOCX export replaces header image pixels", header.getpixel((260, 48)) == (17, 27, 25))

        page.goto(url + "/document.html?tab=pdf")
        page.locator("#file").set_input_files(root / "mixed.pdf")
        page.wait_for_function("document.querySelector('#status').matches('.ok,.error')", timeout=180_000)
        print(f"PDF status {page.locator('#status').inner_text()}", flush=True)
        page.locator("#pdfReview").check()
        with page.expect_download() as event:
            page.locator("#downloadLayoutPdf").click()
        with pymupdf.open(event.value.path()) as pdf:
            pixmap = pdf[0].get_pixmap(matrix=pymupdf.Matrix(3, 3))
            check("PDF remains one page with matching size", len(pdf) == 1 and pdf[0].rect == pymupdf.Rect(0, 0, 612, 792))
            check("mixed PDF export removes embedded OCR glyphs", pixmap.pixel(round((380 + 260 / 540 * 114) * 3), round((380 + 48 / 100 * 21) * 3)) == (17, 27, 25))
        page.locator("#file").set_input_files(root / "widget.pdf")
        page.wait_for_function("document.querySelector('#status').matches('.ok,.error')", timeout=180_000)
        page.locator("#pdfReview").check()
        with page.expect_download() as event:
            page.locator("#downloadLayoutPdf").click()
        with pymupdf.open(event.value.path()) as pdf:
            pixmap = pdf[0].get_pixmap(matrix=pymupdf.Matrix(3, 3))
            check("PDF form field's visible identifier is masked", pixmap.pixel(185 * 3, 119 * 3) == (17, 27, 25))
        browser.close()
    return len(failures)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, default=Path(__file__).resolve().parents[1] / "app")
    parser.add_argument("--vendor", type=Path, required=True)
    parser.add_argument("--chrome", required=True)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    arguments = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(TestServer, app=arguments.app.resolve(), vendor=arguments.vendor.resolve()))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with TemporaryDirectory(prefix="privacy-visual-") as temporary:
            exit_code = run(arguments, Path(temporary), f"http://127.0.0.1:{server.server_port}")
    finally:
        server.shutdown()
        server.server_close()
    raise SystemExit(bool(exit_code))
