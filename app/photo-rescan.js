(() => {
  "use strict";

  const isLong = (width, height) => Math.max(width, height) > 3600;

  function surface(w, h) {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    return canvas;
  }

  // Compare alignment of dark marks after subtracting each candidate line slope.
  // Local mean thresholding removes slow lighting gradients in photographs.
  function pageAngle(image, width, height) {
    const scale = Math.min(1, 840 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    if (w < 90 || h < 30) return 0;
    const ctx = surface(w, h).getContext("2d", {willReadFrequently: true});
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(image, 0, 0, w, h);
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const luma = new Uint8Array(w * h);
    const stride = w + 1;
    const sums = new Uint32Array(stride * (h + 1));
    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      for (let x = 0; x < w; x++) {
        const i = y * w + x, k = 4 * i;
        luma[i] = (3 * rgba[k] + 6 * rgba[k + 1] + rgba[k + 2]) / 10;
        rowSum += luma[i];
        sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + rowSum;
      }
    }
    const xx = [], yy = [];
    const radius = 7;
    const marginX = Math.max(radius, Math.ceil(w * 0.025));
    const marginY = Math.max(radius, Math.ceil(h * 0.025));
    for (let y = marginY; y < h - marginY; y++) {
      for (let x = marginX; x < w - marginX; x++) {
        const x0 = x - radius, x1 = x + radius + 1;
        const y0 = y - radius, y1 = y + radius + 1;
        const mean = (sums[y1 * stride + x1] - sums[y0 * stride + x1]
          - sums[y1 * stride + x0] + sums[y0 * stride + x0]) / ((x1 - x0) * (y1 - y0));
        if (mean - luma[y * w + x] > 33) {
          xx.push(x - w / 2);
          yy.push(y);
        }
      }
    }
    if (xx.length < 150) return 0;
    const step = Math.max(1, Math.ceil(xx.length / 35000));
    const pad = Math.ceil(w * 0.15) + 4;
    function score(degrees) {
      const projected = new Uint32Array(h + 2 * pad);
      const slope = Math.tan(degrees * Math.PI / 180);
      for (let i = 0; i < xx.length; i += step) projected[Math.round(yy[i] - slope * xx[i]) + pad]++;
      let power = 0;
      for (let i = 1; i < projected.length; i++) {
        const count = projected[i] + projected[i - 1];
        power += count * count;
      }
      return power;
    }
    const straight = score(0);
    let best = {angle: 0, score: straight};
    for (let angle = -8; angle <= 8; angle += 0.5) {
      const value = score(angle);
      if (value > best.score) best = {angle, score: value};
    }
    const coarse = best.angle;
    for (let inc = -0.4; inc <= 0.41; inc += 0.1) {
      const angle = coarse + inc;
      const value = score(angle);
      if (value > best.score) best = {angle, score: value};
    }
    return Math.abs(best.angle) >= 0.8 && best.score > straight * 1.10
      ? Math.round(best.angle * 10) / 10 : 0;
  }

  function starts(length, limit, overlap) {
    if (length <= limit) return [0];
    const pieces = Math.ceil((length - overlap) / (limit - overlap));
    return Array.from({length: pieces}, (_, i) => Math.round(i * (length - limit) / (pieces - 1)));
  }

  async function scanRegion(image, worker, ox, oy, width, height, angle, imageWidth, imageHeight) {
    const radians = angle * Math.PI / 180;
    const sine = Math.sin(radians), cosine = Math.cos(radians);
    const w = Math.ceil(width * cosine + height * Math.abs(sine));
    const h = Math.ceil(height * cosine + width * Math.abs(sine));
    const canvas = surface(w, h);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, w, h);
    ctx.translate(w / 2, h / 2);
    ctx.rotate(-radians);
    ctx.drawImage(image, ox, oy, width, height, -width / 2, -height / 2, width, height);
    const result = await window.PrivacyOCR.scan(canvas, worker, {tryRotation: false});
    const boxes = [];
    for (const box of result.privacyBoxes) {
      const xs = [], ys = [];
      for (const armX of [0, box.w]) {
        for (const armY of [0, box.h]) {
          const x = box.x + armX - w / 2, y = box.y + armY - h / 2;
          xs.push(x * cosine - y * sine + width / 2 + ox);
          ys.push(x * sine + y * cosine + height / 2 + oy);
        }
      }
      const xmin = Math.max(0, Math.min(...xs)), xmax = Math.min(imageWidth, Math.max(...xs));
      const ymin = Math.max(0, Math.min(...ys)), ymax = Math.min(imageHeight, Math.max(...ys));
      // A word cut by an artificial tile edge often creates a false new item.
      // A neighboring, overlapping tile receives the complete original word.
      if ((ox > 0 && xmin <= ox + 2) || (oy > 0 && ymin <= oy + 2) ||
          (ox + width < imageWidth && xmax >= ox + width - 2) ||
          (oy + height < imageHeight && ymax >= oy + height - 2)) continue;
      if (xmax > xmin && ymax > ymin) {
        boxes.push({...box, x: xmin, y: ymin, w: xmax - xmin, h: ymax - ymin});
      }
    }
    canvas.width = canvas.height = 1;
    return boxes;
  }

  async function scan(image, worker, {enhanced = false, tilesDone = false, onProgress = () => {}} = {}) {
    const w = image.naturalWidth || image.width, h = image.naturalHeight || image.height;
    const angle = enhanced ? pageAngle(image, w, h) : 0;
    const tiles = isLong(w, h);
    if ((!tiles || tilesDone) && !angle) return [];
    const regionW = tiles ? Math.min(w, 1800) : w;
    const regionH = tiles ? Math.min(h, 1800) : h;
    const columns = starts(w, regionW, 180);
    const rows = starts(h, regionH, 180);
    const total = columns.length * rows.length;
    let done = 0;
    const boxes = [];
    onProgress(done, total);
    for (const oy of rows) {
      for (const ox of columns) {
        boxes.push(...await scanRegion(image, worker, ox, oy, regionW, regionH, angle, w, h));
        onProgress(++done, total);
      }
    }
    return window.PrivacyOCR.mergeBoxes(boxes);
  }

  window.PrivacyPhotoRescan = {isLong, scan};
})();
