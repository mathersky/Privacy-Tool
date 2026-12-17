(() => {
'use strict';
// Identify continuous rules in the source, independently of OCR word boundaries.
function ruledPage(canvas) {
  const {width:w, height:h} = canvas;
  const pixels = canvas.getContext('2d',{willReadFrequently:true}).getImageData(0,0,w,h);
  const ink = new Uint8Array(w*h);
  let inkCount = 0;
  for (let i=0;i<ink.length;i++) {
    const k=i*4;
    ink[i] = pixels.data[k]*.299+pixels.data[k+1]*.587+pixels.data[k+2]*.114 < 195;
    inkCount += ink[i];
  }
  if (inkCount > ink.length * .55) return { ruled: false, cleaned: () => canvas, column: () => null };
  let horizontal=[],vertical=[];
  function runs(outer,inner,step,isRow,list,minimum) {
    for(let i=0;i<outer;i++){
      let start=-1;
      const offset=isRow?i*w:i;
      for(let j=0;j<=inner;j++){
        if(j<inner && ink[offset+j*step]) {if(start<0) start=j;continue;}
        if(start>=0 && j-start>=minimum) list.push({at:i,lo:start,hi:j-1});
        start=-1;
      }
    }
  }
  runs(h,w,1,true,horizontal,Math.max(30,Math.min(100,w*.09)));
  runs(w,h,w,false,vertical,Math.max(18,Math.min(65,h*.06)));
  // A glyph stroke may be long enough to pass the length test. Only erase
  // runs that cross distinct perpendicular rules of the table.
  function intersections(line,cross){
    let count=0,last=-10;
    for(const r of cross){
      if(r.at<line.lo-1)continue;if(r.at>line.hi+1)break;
      if(line.at>=r.lo-1 && line.at<=r.hi+1 && r.at-last>3){last=r.at;if(++count>=2)return true;}
    }
    return false;
  }
  vertical=vertical.filter(v=>intersections(v,horizontal));
  horizontal=horizontal.filter(h=>intersections(h,vertical));
  const ruled = horizontal.length>=3 && vertical.length>=2;
  function cleaned() {
    if(!ruled) return canvas;
    function erase(lines,row){
      for(const line of lines) for(let j=line.lo;j<=line.hi;j++){
        const k=(row?line.at*w+j:j*w+line.at)*4;
        pixels.data[k]=pixels.data[k+1]=pixels.data[k+2]=255;
      }
    }
    erase(horizontal,true);erase(vertical,false);
    const out=document.createElement('canvas');out.width=w;out.height=h;
    out.getContext('2d').putImageData(pixels,0,0);
    return out;
  }
  function column(box, infos, kind, scale) {
    if(!ruled) return null;
    const x=(box.left+box.right)*scale/2,y=(box.top+box.bottom)*scale/2;
    const walls=vertical.filter(v=>v.lo<=y && v.hi>=y);
    const left=walls.filter(v=>v.at<box.left*scale+1).at(-1);
    const right=walls.find(v=>v.at>box.right*scale-1);
    if(!left||!right||right.at-left.at<8||right.at-left.at>Math.max(120,(box.right-box.left)*scale*10))return null;
    const rows=horizontal.filter(r=>r.lo<=left.at+2 && r.hi>=right.at-2);
    const top=rows.filter(r=>r.at<y).at(-1), base=rows.find(r=>r.at>y);
    if(!top||!base||base.at-top.at>Math.max(60,(box.bottom-box.top)*scale*4))return null;
    const cells=[];
    let last=base.at;
    const leftEdge=left.at+1,rightEdge=right.at-1;
    for(const row of rows){
      if(row.at<=last)continue;
      if(row.at-last<=2){last=row.at;continue;}
      if(row.at>Math.min(left.hi,right.hi)+2 || row.at-last>Math.max(65,(base.at-top.at)*3))break;
      const inside=infos.some(info=>info.entries.some((e,i)=>{
        if(!e.box)return false;
        const cx=(e.box.left+e.box.right)*scale/2,cy=(e.box.top+e.box.bottom)*scale/2;
        return cx>=leftEdge && cx<=rightEdge && cy>last && cy<row.at && /^(?:小計|合計|總計|備註|姓名|病人姓名|手機|電話|身[分份]證|出生|生日|地址)/.test(info.entries.slice(i,i+8).map(a=>a.char).join('').replace(/\s/g,''));
      }));
      if(inside)break;
      let x0=w,y0=h,x1=-1,y1=-1,n=0;
      for(let yy=last+2;yy<row.at-1;yy++)for(let xx=leftEdge+1;xx<rightEdge;xx++){
        if(!ink[yy*w+xx])continue;
        x0=Math.min(x0,xx);y0=Math.min(y0,yy);x1=Math.max(x1,xx);y1=Math.max(y1,yy);n++;
      }
      if(n>=3) cells.push({x:Math.max(leftEdge,x0-2),y:Math.max(last+1,y0-2),
        w:Math.min(rightEdge+1,x1+3)-Math.max(leftEdge,x0-2),h:Math.min(row.at,y1+3)-Math.max(last+1,y0-2),kind,source:'auto'});
      last=row.at;
    }
    return cells.length ? {cells,top:top.at,bottom:last,left:leftEdge,right:rightEdge,kind} : null;
  }
  return {column,cleaned,ruled};
}

function detect(lines,scale,width,height,grid, identity = {}){
const image={naturalWidth:width,naturalHeight:height};let ocrCandidates=[],idCounter=0;
  const taiwanIdLabel = /(?:國民)?身[分份][證証](?:統一編號|字號|號碼?|編號)?|統一編號|\b(?:NATIONAL\s+ID(?:\s*(?:NUMBER|NO\.?))?|ID\s*(?:NUMBER|NO\.?))\b/i;
  const digitLookalikes = { O: '0', Q: '0', D: '0', I: '1', L: '1', '|': '1', '!': '1', Z: '2', S: '5', G: '6', B: '8' };
  function addCandidate(kind, bbox, confidence = null) {
    if (!bbox || !Number.isFinite(bbox.left) || !Number.isFinite(bbox.top)) return;
    const sourceScale = Number.isFinite(bbox.scale) ? bbox.scale : 1;
    const textHeight = Math.max(1, (bbox.bottom - bbox.top) * sourceScale);
    const padX = bbox.taiwanId ? Math.max(4, Math.min(16, textHeight * .23)) : kind === 'name'
      ? Math.max(3, Math.min(10, textHeight * .18))
      : kind === 'phone'
        ? Math.max(2, Math.min(6, textHeight * .12))
        : Math.max(1, Math.min(4, image.naturalWidth * .0025));
    const padY = bbox.taiwanId ? Math.max(3, Math.min(12, textHeight * .19)) : kind === 'name' || kind === 'phone'
      ? Math.max(2, Math.min(6, textHeight * .12))
      : Math.max(1, Math.min(3, image.naturalHeight * .0018));
    const x = Math.max(0, bbox.left * bbox.scale - padX, (bbox.limitLeft ?? -Infinity) * sourceScale);
    const y = Math.max(0, bbox.top * bbox.scale - padY);
    const right = Math.min(image.naturalWidth, bbox.right * bbox.scale + padX, (bbox.limitRight ?? Infinity) * sourceScale);
    const bottom = Math.min(image.naturalHeight, bbox.bottom * bbox.scale + padY);
    const candidate = { id: ++idCounter, kind, source: 'auto', confidence, x, y, w: Math.max(1, right - x), h: Math.max(1, bottom - y) };
    const duplicate = ocrCandidates.find(existing => existing.kind === kind &&
      Math.abs(existing.x - candidate.x) < Math.max(existing.w, candidate.w) * .22 &&
      Math.abs(existing.y - candidate.y) < Math.max(existing.h, candidate.h) * .25);
    if (duplicate) {
      const mergedRight = Math.max(duplicate.x + duplicate.w, candidate.x + candidate.w);
      const mergedBottom = Math.max(duplicate.y + duplicate.h, candidate.y + candidate.h);
      duplicate.x = Math.min(duplicate.x, candidate.x);
      duplicate.y = Math.min(duplicate.y, candidate.y);
      duplicate.w = mergedRight - duplicate.x;
      duplicate.h = mergedBottom - duplicate.y;
      if (Number.isFinite(candidate.confidence)) {
        duplicate.confidence = Number.isFinite(duplicate.confidence)
          ? Math.max(duplicate.confidence, candidate.confidence)
          : candidate.confidence;
      }
      return;
    }
    ocrCandidates.push(candidate);
  }

  function normalizeText(text) {
    return String(text || '').toUpperCase().normalize('NFKC');
  }

  function normalizeBox(box) {
    if (!box) return null;
    const normalized = {
      left: box.left ?? box.x0,
      top: box.top ?? box.y0,
      right: box.right ?? box.x1,
      bottom: box.bottom ?? box.y1
    };
    return Object.values(normalized).every(Number.isFinite) ? normalized : null;
  }

  function makeLineInfo(line) {
    const box = normalizeBox(line.bbox);
    const entries = [];
    const words = Array.isArray(line.words) ? line.words : [];
    if (words.length) {
      words.forEach((word, wordIndex) => {
        if (wordIndex) entries.push({ char: ' ', box: null });
        const wordBox = normalizeBox(word.bbox);
        const symbols = Array.isArray(word.symbols) ? word.symbols : [];
        const glyphs = [];
        symbols.forEach(symbol => {
          const symbolBox = normalizeBox(symbol.bbox) || wordBox;
          Array.from(normalizeText(symbol.text)).forEach(char => glyphs.push({ char, box: symbolBox }));
        });
        const wordText = normalizeText(word.text || glyphs.map(glyph => glyph.char).join(''));
        const chars = Array.from(wordText);
        let cursor = 0;
        let visibleIndex = 0;
        const visibleCount = chars.filter(char => !/\s/.test(char)).length;
        chars.forEach(char => {
          if (/\s/.test(char)) { entries.push({ char, box: null }); return; }
          let matchIndex = -1;
          for (let i = cursor; i < Math.min(glyphs.length, cursor + 6); i++) {
            if (glyphs[i].char === char) { matchIndex = i; break; }
          }
          let charBox = null;
          if (matchIndex >= 0) {
            charBox = glyphs[matchIndex].box;
            cursor = matchIndex + 1;
          } else if (wordBox) {
            const width = wordBox.right - wordBox.left;
            charBox = visibleCount > 1 ? {
              ...wordBox,
              left: wordBox.left + width * visibleIndex / visibleCount,
              right: wordBox.left + width * (visibleIndex + 1) / visibleCount
            } : wordBox;
          }
          entries.push({ char, box: charBox });
          visibleIndex++;
        });
      });
    } else {
      const chars = Array.from(normalizeText(line.text));
      const visibleCount = chars.filter(char => !/\s/.test(char)).length;
      let visibleIndex = 0;
      chars.forEach(char => {
        if (/\s/.test(char)) { entries.push({ char, box: null }); return; }
        let charBox = box;
        if (box && visibleCount > 1) {
          const width = box.right - box.left;
          charBox = { ...box, left: box.left + width * visibleIndex / visibleCount, right: box.left + width * (visibleIndex + 1) / visibleCount };
        }
        entries.push({ char, box: charBox });
        visibleIndex++;
      });
    }
    const text = entries.map(entry => entry.char).join('');
    return { line, text, box, entries };
  }

  function unionEntryBoxes(info, indices) {
    const boxes = indices.map(index => info.entries[index] && info.entries[index].box).filter(Boolean);
    if (!boxes.length) return null;
    return {
      left: Math.min(...boxes.map(box => box.left)),
      top: Math.min(...boxes.map(box => box.top)),
      right: Math.max(...boxes.map(box => box.right)),
      bottom: Math.max(...boxes.map(box => box.bottom))
    };
  }

  function compactText(info, includeChar) {
    const positions = [];
    const chars = [];
    info.entries.forEach((entry, index) => {
      if (includeChar(entry.char)) { positions.push(index); chars.push(entry.char); }
    });
    return { text: chars.join(''), positions };
  }

  function addViewRange(kind, info, view, start, end, scale, confidence) {
    const box = unionEntryBoxes(info, view.positions.slice(start, end));
    if (box) addCandidate(kind, { ...box, scale }, confidence);
  }

  function findQualifiedLabel(info, view, pattern) {
    const match = pattern.exec(view.text);
    if (!match) return null;
    let valueStart = match.index + match[0].length;
    const trailing = view.text.slice(valueStart);
    const punctuation = /^[\s:：=是]+/.exec(trailing);
    if (punctuation && /[:：=是]/.test(punctuation[0])) {
      valueStart += punctuation[0].length;
      return { match, valueStart };
    }
    if (valueStart >= view.text.length) return match.index === 0 ? { match, valueStart } : null;
    const previousEntry = view.positions[valueStart - 1];
    const nextEntry = view.positions[valueStart];
    const gap = previousEntry != null && nextEntry != null
      ? info.entries.slice(previousEntry + 1, nextEntry).map(entry => entry.char).join('')
      : '';
    const atLineStart = match.index === 0;
    const chineseLabel = /[\u3400-\u9fff]/.test(match[0]);
    if (atLineStart && (chineseLabel || /\s/.test(gap) || /\s/.test(trailing[0]))) {
      while (/\s/.test(view.text[valueStart] || '')) valueStart++;
      return { match, valueStart };
    }
    return null;
  }

  function fieldView(info, compact, raw, pattern) {
    const rawLabel = findQualifiedLabel(info, raw, pattern);
    if (rawLabel && /^[A-Z]/.test(rawLabel.match[0])) return { ...rawLabel, view: raw };
    const compactLabel = findQualifiedLabel(info, compact, pattern);
    if (compactLabel) return { ...compactLabel, view: compact };
    if (rawLabel) return { ...rawLabel, view: raw };
    return null;
  }

  function addCompactRange(kind, info, compact, start, end, scale, confidence) {
    const indices = compact.positions.slice(start, end);
    const box = unionEntryBoxes(info, indices);
    if (box) addCandidate(kind, { ...box, scale }, confidence);
  }

  function nextFieldBoundary(text, from) {
    const labels = /(?:受檢者姓名|家屬姓名|承辦人|申請人|負責人|人名|病患姓名|患者姓名|病人姓名|個案姓名|監護人姓名|通訊地址|戶籍地址|居住地址|聯絡地址|出生年月日|出生日期|生年月日|身分證字號|身份證字號|身分證號碼|身份證號碼|行動電話|聯絡電話|手機號碼|電話號碼|病歷號|掛號號|姓名|名字|病患|患者|病人|受檢者|身分證|身份證|居留證|統一編號|個人證號|證號|手提電話|市話|電話|手機|地址|住址|生日|年齡|年紀|性別|號碼|用途|檢查日期|疫苗廠牌|\b(?:PATIENT(?:\s*NAME)?|FULL\s*NAME|NAME|MRN)\b|\bID(?:\s*(?:NO|NUMBER))?\b|\bPHONE\b|\bMOBILE\b|\bTEL\b|\bADDRESS\b|\bDOB\b|\bDATE\s*OF\s*BIRTH\b|\b(?:ISSUE|PRINT|VISIT|EXPIR(?:Y|ATION))\s+DATE\b)/ig;
    let best = text.length;
    let match;
    while ((match = labels.exec(text)) !== null) {
      if (match.index >= from) { best = match.index; break; }
    }
    return best;
  }

  function phoneGeometryPlausible(info, start, end) {
    const digitBoxes = [];
    for (let i = start; i < end; i++) {
      if (!/[0-9]/.test(info.text[i])) continue;
      const box = info.entries[i] && info.entries[i].box;
      if (box) digitBoxes.push(box);
    }
    if (digitBoxes.length < 8) return false;
    for (let i = 1; i < digitBoxes.length; i++) {
      const previous = digitBoxes[i - 1];
      const current = digitBoxes[i];
      const height = Math.max(previous.bottom - previous.top, current.bottom - current.top, 1);
      const gap = current.left - previous.right;
      // A phone may contain grouping spaces, but numbers from separate table
      // columns must not be joined into one candidate.
      if (gap > Math.max(16, height * 1.8)) return false;
    }
    return true;
  }

  function dateGeometryPlausible(info, view, start, end) {
    const indices = view.positions.slice(start, end);
    const boxes = indices.filter(index => /[0-9]/.test(info.text[index]))
      .map(index => info.entries[index] && info.entries[index].box).filter(Boolean);
    if (boxes.length < 4) return false;
    for (let i = 1; i < boxes.length; i++) {
      const height = Math.max(boxes[i - 1].bottom - boxes[i - 1].top, boxes[i].bottom - boxes[i].top, 1);
      if (boxes[i].left - boxes[i - 1].right > Math.max(16, height * 2)) return false;
    }
    return true;
  }

  function addEntryIndices(kind, info, indices, scale, confidence) {
    const box = unionEntryBoxes(info, indices);
    if (box) addCandidate(kind, { ...box, scale }, confidence);
  }

  function findPhoneMatches(info) {
    // Match digits in their original OCR order. Do not remove every non-digit
    // from a line: that used to join unrelated values from adjacent columns.
    const pattern = /(^|[^A-Z0-9])((?:\+?886[\s().-]*(?:0?9)(?:[\s().-]*\d){8}|(?:0?9)(?:[\s().-]*\d){8}|0(?:2[0-9]?|3[0-9]?|4[0-9]?|5[0-9]?|6|7|8[0-9]?)(?:[\s().-]*\d){6,8}|0800(?:[\s().-]*\d){6}))(?![0-9])/g;
    const found = [];
    let match;
    while ((match = pattern.exec(info.text)) !== null) {
      const start = match.index + match[1].length;
      const end = start + match[2].length;
      const digits = match[2].replace(/\D/g, '');
      const normalized = digits.startsWith('886') ? digits.slice(3) : digits;
      const valid = /^0?9\d{8}$/.test(normalized) ||
        /^0(?:2[0-9]?|3[0-9]?|4[0-9]?|5[0-9]?|6|7|8[0-9]?)\d{6,8}$/.test(normalized) ||
        /^0800\d{6}$/.test(normalized);
      if (valid && phoneGeometryPlausible(info, start, end)) found.push({ start, end });
    }
    const ext=/(^|[^A-Z0-9])((?:\+886[\s()-]*(?:[2-8])(?:[\s.-]*\d){7,8}|0[2-8](?:[\s().-]*\d){7,8})(?:\s*(?:分機|EXT\.?|#)\s*\d{1,6})?)(?!\d)/gi;
    for(const m of info.text.matchAll(ext)){
      const start=m.index+m[1].length,end=start+m[2].length;
      if(phoneGeometryPlausible(info,start,end) && !found.some(x=>x.start===start && x.end>=end))found.push({start,end});
    }
    return found;
  }

  function validTaiwanId(value) {
    const normalized = String(value || '').toUpperCase();
    if (!/^[A-Z][1289]\d{8}$/.test(normalized)) return false;
    const codes = { A: 10, B: 11, C: 12, D: 13, E: 14, F: 15, G: 16, H: 17, I: 34, J: 18, K: 19, L: 20, M: 21, N: 22, O: 35, P: 23, Q: 24, R: 25, S: 26, T: 27, U: 28, V: 29, W: 32, X: 30, Y: 31, Z: 33 };
    const code = codes[normalized[0]];
    const weights = [8, 7, 6, 5, 4, 3, 2, 1];
    let sum = Math.floor(code / 10) + (code % 10) * 9;
    for (let index = 0; index < weights.length; index++) sum += Number(normalized[index + 1]) * weights[index];
    return (sum + Number(normalized[9])) % 10 === 0;
  }

  function scanTaiwanIds(infos, scale) {
    const heightOf = box => box.bottom - box.top;
    const centerY = box => (box.top + box.bottom) / 2;
    const rowOverlap = (a, b) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    const aligned = (a, b) => rowOverlap(a, b) >= Math.min(heightOf(a), heightOf(b)) * .55;
    const labels = [];
    const glyphs = [];
    for (const info of infos) {
      const view = compactText(info, char => !/\s/.test(char));
      const raw = { text: info.text, positions: info.entries.map((_, i) => i) };
      const label = fieldView(info, view, raw, taiwanIdLabel);
      const labelPositions = label ? label.view.positions.slice(label.match.index, label.match.index + label.match[0].length) : [];
      const labelBox = unionEntryBoxes(info, labelPositions);
      if (labelBox) {
        labels.push(labelBox);
        identity.labels?.push({ kind: 'id', x: labelBox.left * scale, y: labelBox.top * scale,
          w: (labelBox.right - labelBox.left) * scale, h: heightOf(labelBox) * scale });
      }
      const labelIndices = new Set(labelPositions);
      info.entries.forEach((entry, index) => {
        if (entry.box && entry.box.right > entry.box.left && heightOf(entry.box) > 0) {
          glyphs.push({ ...entry, label: labelIndices.has(index), confidence: info.line.confidence });
        }
      });
    }

    const rows = [];
    for (const glyph of glyphs.sort((a, b) => centerY(a.box) - centerY(b.box))) {
      const row = rows.findLast(({ anchor }) => aligned(anchor, glyph.box) &&
        Math.abs(centerY(anchor) - centerY(glyph.box)) <= Math.max(heightOf(anchor), heightOf(glyph.box)) * .35);
      if (row) row.entries.push(glyph);
      else rows.push({ anchor: glyph.box, entries: [glyph] });
    }

    function scanNumber(run, before, after) {
      const text = run.map(({ char }) => char).join('');
      const box = unionEntryBoxes({ entries: run }, run.map((_, i) => i));
      const height = heightOf(box);
      const labelled = identity.fromLabel || labels.some(label => {
        const gap = box.left - label.right;
        if (aligned(label, box)) return gap >= -height * .14 && gap <= height * 5;
        return box.top >= label.bottom - height * .1 && box.top - label.bottom <= height * 1.3 &&
          Math.abs(box.left - label.left) <= height;
      });
      const leading = /^[A-Z]/.test(text);
      const missingFirst = run.length === 9 && !leading;
      const firstAlternatives = leading ? text[0] : ({ 0: 'O', 1: 'IL', 2: 'Z', 5: 'S', 6: 'G', 8: 'B' }[text[0]] || '');
      if (run.length === 10 && !firstAlternatives) return;
      const rawDigits = missingFirst ? text : text.slice(1);
      const hidden = /[*○●□?]/.test(rawDigits);
      if (hidden && (!labelled || !leading || (rawDigits.match(/\d/g) || []).length < 2)) return;
      const digits = [...rawDigits].map(char => digitLookalikes[char] || char).join('').replace(/[*○●□?]/g, '0');
      if (!/^\d{8,9}$/.test(digits) || (!labelled || run.length === 9) && !/^[1289]/.test(digits)) return;
      if (!leading && !/^[12]/.test(digits)) return;
      const replacements = [...rawDigits].filter(char => !/[0-9*○●□?]/.test(char)).length + (!leading && !missingFirst ? 1 : 0);
      if (replacements > (labelled ? 4 : 2)) return;
      const checksum = !hidden && run.length === 10 && [...firstAlternatives].some(first => validTaiwanId(first + digits));
      if (!labelled && (run.length !== 10 || replacements && !checksum)) return;
      if (identity.fromLabel && !checksum && (rawDigits.match(/\d/g) || []).length < 7) return;

      if (run.length === 9) {
        const widths = run.map(({ box }) => box.right - box.left).sort((a, b) => a - b);
        const steps = run.slice(1).map(({ box }, i) => box.left - run[i].box.left).sort((a, b) => a - b);
        const step = Math.max(widths[4], Math.min(height * 1.25, steps[4]));
        if (missingFirst) {
          box.left -= step;
          if (before) box.limitLeft = before.box.right;
        } else {
          box.right += step;
          if (after) box.limitRight = after.box.left;
        }
      }
      const confidence = Math.min(...run.map(glyph => glyph.confidence ?? 75));
      addCandidate('id', { ...box, scale, taiwanId: true }, checksum || labelled ? confidence : Math.min(confidence, 50));
      if (run.length === 10) identity.complete?.push({ x: box.left * scale, y: box.top * scale,
        w: (box.right - box.left) * scale, h: height * scale });
      return true;
    }

    function scanRun(run) {
      if (run.length === 9) {
        scanNumber(run);
        return;
      }
      if (run.length < 10) return;
      // A nearby word or another ID can share the same OCR line. Only use a
      // segment with real spacing, punctuation, or a rule at its boundary.
      const boundary = (before, after) => !before || !after || after.delimiterBefore ||
        /^[|!]$/.test(before.char) || /^[|!]$/.test(after.char) ||
        after.box.left - before.box.right >= Math.max(7, Math.min(heightOf(before.box), heightOf(after.box)) * .43);
      const complete = new Set();
      for (let i = 0; i + 10 <= run.length; i++) {
        if (!boundary(run[i - 1], run[i]) || !boundary(run[i + 9], run[i + 10])) continue;
        const slice = run.slice(i, i + 10);
        if (scanNumber(slice)) slice.forEach(glyph => complete.add(glyph));
      }
      for (let i = 0; i + 9 <= run.length; i++) {
        if (!boundary(run[i - 1], run[i]) || !boundary(run[i + 8], run[i + 9])) continue;
        const slice = run.slice(i, i + 9);
        if (!slice.some(glyph => complete.has(glyph))) scanNumber(slice, run[i - 1], run[i + 9]);
      }
    }

    for (const { entries } of rows) {
      let run = [];
      let delimiterBefore = false;
      for (const entry of entries.sort((a, b) => a.box.left - b.box.left)) {
        if (/^[-‐‑–—.·]$/.test(entry.char)) {
          delimiterBefore = true;
          continue;
        }
        if (entry.label || !/^[A-Z0-9|!*○●□?]$/.test(entry.char)) {
          scanRun(run);
          run = [];
          delimiterBefore = false;
          continue;
        }
        const previous = run.at(-1)?.box;
        if (previous) {
          const height = Math.max(heightOf(previous), heightOf(entry.box));
          const gap = entry.box.left - previous.right;
          if (!aligned(previous, entry.box) || gap > Math.max(7, height * 1.12) || gap < -height * .42) {
            scanRun(run);
            run = [];
          }
        }
        run.push({ ...entry, delimiterBefore });
        delimiterBefore = false;
      }
      scanRun(run);
    }
  }

  function likelyChineseName(value, commonSurnames, compoundSurnames) {
    const normalized = String(value || '').replace(/\s/g, '');
    if (!/^[\u3400-\u9fff*＊○〇●□？?]{2,5}$/.test(normalized)) return false;
    return commonSurnames.includes(normalized[0]) || compoundSurnames.some(surname => normalized.startsWith(surname));
  }

  function findNameValue(text, commonSurnames, compoundSurnames, requireKnownSurname = false) {
    const source = String(text || '');
    const knownSurname = compoundSurnames.slice().sort((a, b) => b.length - a.length).find(surname => source.startsWith(surname)) ||
      (commonSurnames.includes(source[0]) ? source[0] : '');
    if (knownSurname) {
      const tail = source.slice(knownSurname.length);
      const stop = /(?:先生|小姐|女士|醫師|性別|出生|生日|身分證|身份證|證號|電話|手機|地址|年齡|男|女)/.exec(tail);
      const given = /^[\u3400-\u9fff*＊○〇●□？?]{1,3}/.exec(stop ? tail.slice(0, stop.index) : tail);
      if (given) return [knownSurname + given[0]];
    }
    if (requireKnownSurname) return null;
    const chinese = /^[\u3400-\u9fff*＊○〇●□？?]{2,5}/.exec(source);
    if (chinese) return chinese;
    const latin = /^[A-Z][A-Z.'’-]{1,35}(?: +[A-Z][A-Z.'’-]{0,34}){0,4}/.exec(source);
    return latin || null;
  }

  function plausibleDate(value, rocHint = false) {
    const normalized = String(value).replace(/[年月]/g, '/').replace(/[日\s]/g, '').replace(/[.-]/g, '/');
    const parts = normalized.split('/').filter(Boolean).map(Number);
    let year, month, day;
    let rocYear = false;
    if (parts.length >= 3) {
      if (parts[0] >= 1000) [year, month, day] = parts;
      else if (parts[2] >= 1000) { month = parts[0]; day = parts[1]; year = parts[2]; }
      else if (parts[0] <= 149 && parts[1] >= 1 && parts[1] <= 12 && parts[2] >= 1 && parts[2] <= 31 && (rocHint || parts[0] > 12)) {
        [year, month, day] = parts;
        rocYear = true;
      } else { month = parts[0]; day = parts[1]; year = parts[2]; }
      if (year < 1000) year = rocYear ? year + 1911 : year <= 30 ? year + 2000 : year + 1900;
    } else {
      const digits = normalized.replace(/\D/g, '');
      if (digits.length === 8) { year = +digits.slice(0, 4); month = +digits.slice(4, 6); day = +digits.slice(6); }
      else if (digits.length === 7) { year = +digits.slice(0, 3) + 1911; month = +digits.slice(3, 5); day = +digits.slice(5); }
      else if (digits.length === 6) {
        const shortYear = +digits.slice(0, 2);
        rocYear = rocHint || shortYear > 12;
        year = rocYear ? shortYear + 1911 : shortYear <= 30 ? 2000 + shortYear : 1900 + shortYear;
        month = +digits.slice(2, 4); day = +digits.slice(4);
      }
      else return false;
    }
    if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1) return false;
    return day <= new Date(year, month, 0).getDate();
  }

  function findDateCandidates(text, rocHint = false) {
    const pattern = /(^|[^\d])((?:\d{4}\s*(?:[-/.]|年)\s*\d{1,2}\s*(?:[-/.]|月)\s*\d{1,2}日?|\d{1,3}\s*(?:[-/.]|年)\s*\d{1,2}\s*(?:[-/.]|月)\s*\d{1,2}日?|\d{1,2}\s*[-/.]\s*\d{1,2}\s*[-/.]\s*\d{2,4}|\d{8}|\d{7}|\d{6}))(?!\d)/g;
    const candidates = [];
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const start = match.index + match[1].length;
      const context = text.slice(Math.max(0, start - 8), start);
      if (plausibleDate(match[2], rocHint || /民國/.test(context))) {
        candidates.push({ start, end: start + match[2].length, value: match[2] });
      }
    }
    return candidates;
  }

  function findDateCandidate(text, rocHint = false) {
    return findDateCandidates(text, rocHint)[0] || null;
  }

  function findAddressCandidate(text, labeled = false) {
    const city=/(?:臺北|台北|新北|桃園|臺中|台中|臺南|台南|高雄|基隆|新竹|嘉義)[市縣]|(?:苗栗|彰化|南投|雲林|屏東|宜蘭|花蓮|臺東|台東|澎湖|金門|連江)縣/.exec(text);
    if(!city&&!labeled)return null;
    const start=city?city.index:0;
    const tail=text.slice(start).split(/(?:姓名|生日|電話|手機|身[分份]證|備註|金額|聯絡人|[|,，;；])/)[0];
    const address=/^[\u3400-\u9fff\d-]{1,42}?(?:街|路|大道|巷|弄|里|村)[\u3400-\u9fff\d之-]{0,30}?\d+(?:[-之]\d+)?號(?:[地下B一二三四五六七八九十\d]+樓(?:之\d+)?)?(?:\d+室)?/i.exec(tail);
    if(address)return {start,end:start+address[0].length};
    if(labeled && /^[\u3400-\u9fff\d-]{4,48}$/.test(tail) && /[路街巷弄里村]/.test(tail) && /\d/.test(tail))return {start,end:start+tail.length};
    return null;
  }

  function candidateNeighbor(lines, index) {
    const current = lines[index];
    const box = current && current.box;
    if (!box) return null;
    const height = Math.max(10, box.bottom - box.top);
    let best = null;
    let bestGap = Infinity;
    for (let i = 0; i < lines.length; i++) {
      if (i === index) continue;
      const next = lines[i];
      if (!next.box || !next.text.trim()) continue;
      const gap = next.box.top - box.bottom;
      const nextHeight = Math.max(10, next.box.bottom - next.box.top);
      const hGap = next.box.left - box.right;
      const overlap = Math.min(box.bottom, next.box.bottom) - Math.max(box.top, next.box.top);
      if (hGap >= -height * .2 && hGap <= height * 3 && overlap >= Math.min(height, nextHeight) * .5) {
        const distance = hGap / Math.max(1, height) - 4;
        if (distance < bestGap) { best = next; bestGap = distance; }
        continue;
      }
      if (gap > Math.max(height, nextHeight) * 1.8) continue;
      if (gap < -height * .2) continue;
      const leftDistance = Math.abs(next.box.left - box.left);
      if (leftDistance > Math.max(80, image.naturalWidth * .22)) continue;
      if (gap < bestGap) { best = next; bestGap = gap; }
    }
    return best;
  }

  function lineTokenBoxes(info) {
    const words = Array.isArray(info.line.words) ? info.line.words : [];
    if (words.length) {
      return words.map(word => ({ box: normalizeBox(word.bbox), text: String(word.text || '') })).filter(item => item.box);
    }
    const tokens = [];
    const pattern = /\S+/g;
    let match;
    while ((match = pattern.exec(info.text)) !== null) {
      const indices = Array.from({ length: match[0].length }, (_, i) => match.index + i);
      const box = unionEntryBoxes(info, indices);
      if (box) tokens.push({ box, text: match[0] });
    }
    return tokens;
  }

  function boxesOverlapEnough(a, b) {
    const overlap = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const narrower = Math.max(1, Math.min(a.right - a.left, b.right - b.left));
    return overlap / narrower > .45;
  }

  function findHeaderColumnContext(infos, labels, commonSurnames, compoundSurnames, scale) {
    const anchors = [];
    const specs = [
      { kind: 'name', pattern: labels.name },
      { kind: 'dob', pattern: labels.dob },
      { kind: 'phone', pattern: labels.phone }
    ];
    infos.forEach((info, infoIndex) => {
      if (!info.text.trim() || !info.box) return;
      const view = compactText(info, char => !/\s/.test(char));
      for (const spec of specs) {
        const pattern = new RegExp(spec.pattern.source, spec.pattern.flags.replace(/[gy]/g, '') + 'g');
        let match;
        while ((match = pattern.exec(view.text)) !== null) {
          const box = unionEntryBoxes(info, view.positions.slice(match.index, match.index + match[0].length));
          if (!box) continue;
          const valueStart = match.index + match[0].length;
          const valueEnd = nextFieldBoundary(view.text, valueStart);
          const segment = view.text.slice(valueStart, valueEnd);
          let hasInlineValue = false;
          if (spec.kind === 'name') hasInlineValue = Boolean(findNameValue(segment, commonSurnames, compoundSurnames, true));
          if (spec.kind === 'dob') hasInlineValue = Boolean(findDateCandidate(segment, /民國/.test(view.text)));
          if (spec.kind === 'phone') hasInlineValue = findPhoneMatches(info).length > 0;
          anchors.push({ kind: spec.kind, box, infoIndex, view, labelText: match[0], hasInlineValue });
        }
      }
    });
    if (!anchors.length) return null;
    anchors.sort((a, b) => a.box.top - b.box.top || a.box.left - b.box.left);
    const heights = anchors.map(anchor => anchor.box.bottom - anchor.box.top).filter(height => height > 0).sort((a, b) => a - b);
    const typicalHeight = heights[Math.floor(heights.length / 2)] || 16;
    const clusters = [];
    for (const anchor of anchors) {
      let cluster = clusters.find(item => Math.abs(item.top - anchor.box.top) <= Math.max(12, typicalHeight * .9));
      if (!cluster) {
        cluster = { top: anchor.box.top, anchors: [] };
        clusters.push(cluster);
      }
      cluster.anchors.push(anchor);
    }
    const firstTop = Math.min(...infos.filter(info => info.box).map(info => info.box.top));
    const maxHeaderTop = firstTop + Math.max(120, image.naturalHeight / scale * .35);
    const header = clusters.filter(cluster => {
      if (cluster.top > maxHeaderTop || cluster.anchors.some(anchor => anchor.hasInlineValue)) return false;
      const kinds = new Set(cluster.anchors.map(anchor => anchor.kind));
      if (kinds.size >= 2 || cluster.anchors.length >= 2) return true;
      const only = cluster.anchors[0];
      const line = compactText(infos[only.infoIndex], char => !/\s/.test(char)).text.replace(/[：:()（）\[\]【】]/g, '');
      return line === only.labelText;
    }).sort((a, b) => a.top - b.top)[0];
    if (!header) return null;

    const rowTolerance = Math.max(8, typicalHeight * .45);
    const rowInfos = infos.map((info, index) => ({ info, index })).filter(item => item.info.box &&
      Math.abs(item.info.box.top - header.top) <= rowTolerance);
    const headerBottom = Math.max(...rowInfos.map(item => item.info.box.bottom), ...header.anchors.map(anchor => anchor.box.bottom));
    const headerInfoIndices = new Set(rowInfos.map(item => item.index));
    const tokenBoxes = rowInfos.flatMap(item => lineTokenBoxes(item.info).map(token => token.box));
    const ocrWidth = image.naturalWidth / scale;
    const fallbackHalfWidth = Math.max(80, Math.min(240, ocrWidth * .12));
    const columns = header.anchors.map(anchor => {
      const center = (anchor.box.left + anchor.box.right) / 2;
      const refs = [...tokenBoxes, ...header.anchors.filter(other => other !== anchor).map(other => other.box)]
        .filter(box => !boxesOverlapEnough(box, anchor.box))
        .map(box => ({ box, center: (box.left + box.right) / 2 }))
        .filter(item => Math.abs(item.center - center) > Math.max(4, (anchor.box.right - anchor.box.left) * .65));
      const previous = refs.filter(item => item.center < center).sort((a, b) => b.center - a.center)[0];
      const next = refs.filter(item => item.center > center).sort((a, b) => a.center - b.center)[0];
      let left = previous ? (previous.box.right + anchor.box.left) / 2 : center - fallbackHalfWidth;
      let right = next ? (anchor.box.right + next.box.left) / 2 : center + fallbackHalfWidth;
      left = Math.max(0, left);
      right = Math.min(ocrWidth, right);
      if (right - left < Math.max(24, (anchor.box.right - anchor.box.left) * 1.5)) {
        left = Math.max(0, center - fallbackHalfWidth / 2);
        right = Math.min(ocrWidth, center + fallbackHalfWidth / 2);
      }
      return { kind: anchor.kind, left, right, anchor };
    });
    return { columns, headerBottom, headerInfoIndices, rocHint: header.anchors.some(anchor => anchor.kind === 'dob') || /民國/.test(header.anchors.map(anchor => anchor.view.text).join('')) };
  }

  function fillHighCoverageNameColumn(infos, scale, headerContext) {
    if (!headerContext) return;
    const names = ocrCandidates.filter(candidate => candidate.kind === 'name');
    if (names.length < 2) return;
    const sortedCenters = names.map(candidate => (candidate.x + candidate.w / 2) / scale).sort((a, b) => a - b);
    const median = sortedCenters[Math.floor(sortedCenters.length / 2)];
    const sortedWidths = names.map(candidate => candidate.w / scale).sort((a, b) => a - b);
    const typicalWidth = sortedWidths[Math.floor(sortedWidths.length / 2)] || 40;
    const xTolerance = Math.max(24, Math.min(60, typicalWidth * .65));
    const columnNames = names.filter(candidate => Math.abs((candidate.x + candidate.w / 2) / scale - median) <= xTolerance);
    const columnCenters = columnNames.map(candidate => (candidate.x + candidate.w / 2) / scale).sort((a, b) => a - b);
    const columnCenter = columnCenters[Math.floor(columnCenters.length / 2)];
    const nearbyRows = infos.filter(info => info.box && info.text.trim() &&
      (info.box.top + info.box.bottom) / 2 > headerContext.headerBottom);
    const rowTolerance = Math.max(10, typicalWidth * .35);
    const populatedRows = [];
    for (const info of nearbyRows) {
      const tokens = lineTokenBoxes(info);
      const cellTokens = tokens.filter(token => Math.abs((token.box.left + token.box.right) / 2 - columnCenter) <= Math.max(28, typicalWidth * .65));
      if (!cellTokens.length) continue;
      const rowCenter = (info.box.top + info.box.bottom) / 2;
      let row = populatedRows.find(item => Math.abs(item.center - rowCenter) <= rowTolerance);
      if (!row) {
        row = { center: rowCenter, infos: [], tokens: [] };
        populatedRows.push(row);
      }
      row.infos.push(info);
      row.tokens.push(...cellTokens);
    }
    populatedRows.sort((a, b) => a.center - b.center);
    if (populatedRows.length < 2) return;
    const hitRows = populatedRows.filter(row => columnNames.some(candidate =>
      Math.abs((candidate.y + candidate.h / 2) / scale - row.center) <= rowTolerance));
    const leadingRows = populatedRows.slice(0, Math.min(3, populatedRows.length));
    if (leadingRows.filter(row => hitRows.includes(row)).length < Math.min(2, leadingRows.length)) return;
    for (const row of populatedRows) {
      if (hitRows.includes(row)) continue;
      for (const token of row.tokens) addCandidate('name', { ...token.box, scale }, null);
    }
  }

  function processOcrLines(lines, scale) {
    ocrCandidates = [];
    idCounter = 0;
    const infos = (lines || []).map(makeLineInfo);
    const commonSurnames = '陳林黃張李王吳劉蔡楊許鄭謝郭洪曾邱廖賴徐周葉蘇莊呂江何蕭羅高潘簡朱鍾彭游詹胡施沈余盧梁趙顏柯翁魏孫戴范方宋鄧杜傅侯曹薛丁卓阮馬董藍石紀姚連馮歐程湯官申嚴鄺鄔殷詹焦牛萬龔巫白田滕覃溫邵錢汪金熊鄒任';
    const compoundSurnames = ['歐陽', '司馬', '諸葛', '上官', '夏侯', '東方', '皇甫', '尉遲', '公孫', '令狐', '慕容', '司徒', '司空'];
    const labels = {
      name: /(?:受檢者姓名|家屬姓名|病患姓名|患者姓名|病人姓名|個案姓名|民眾姓名|聯絡人(?:姓名)?|監護人(?:姓名)?|代理人(?:姓名)?|承辦人(?:姓名)?|申請人(?:姓名)?|負責人(?:姓名)?|人名|姓名|名字|病患|患者|病人|受檢者|\b(?:PATIENT(?:\s*NAME)?|FULL\s*NAME|NAME)\b)/i,
      id: /(?:身分證字號|身份證字號|身分證號碼?|身份證號碼?|身分證|身份證|居留證(?:號碼|號)?|統一編號|個人證號|病歷(?:號碼|號)|掛號號碼?|證號|\b(?:MRN|ID(?:\s*(?:NO\.?|NUMBER))?)\b)/i,
      phone: /(?:行動電話|手機號碼?|手機|手提電話|聯絡電話|市話|電話號碼?|電話|\bPHONE\b|\bMOBILE\b|\bTEL\b)/i,
      address: /(?:通訊地址|戶籍地址|居住地址|聯絡地址|地址|住址|\bADDRESS\b)/i,
      dob: /(?:出生年月日|出生日期|生年月日|生日|\bDATE\s*OF\s*BIRTH\b|\bBIRTH\s*DATE\b|\bBIRTHDAY\b|\bDOB\b)/i
    };
    const compoundPattern = compoundSurnames.slice().sort((a, b) => b.length - a.length).join('|');
    const namePattern = new RegExp('(^|[^\\u3400-\\u9fff])((?:' + compoundPattern + '|[' + commonSurnames + '])[\\u3400-\\u9fff*＊○〇●□？?]{1,3})(?=$|[^\\u3400-\\u9fff]|先生|小姐|女士|醫師|性別|出生|生日|身分證|身份證|證號|電話|手機|地址|年齡|男|女)', 'g');
    const headerContext = findHeaderColumnContext(infos, labels, commonSurnames, compoundSurnames, scale);
    const grids=[];
    if(grid) for(const info of infos){
      const view=compactText(info,c=>!(/\s/.test(c)));
      for(const [kind,pattern] of Object.entries(labels)){
        for(const match of view.text.matchAll(new RegExp(pattern.source, 'gi'))){
          const box=unionEntryBoxes(info,view.positions.slice(match.index,match.index+match[0].length));
          if(!box || grids.some(g=>g.kind===kind && box.left*scale>=g.left-2 && box.right*scale<=g.right+2 && box.top*scale>=g.top && box.top*scale<g.bottom))continue;
          const g=grid.column(box,infos,kind,scale); if(g)grids.push(g);
        }
      }
    }
    const headerKinds = new Set(headerContext ? headerContext.columns.map(column => column.kind) : []);
    infos.forEach((info, index) => {
      if (!info.text.trim() || !info.box) return;
      if (/(?:可能文字重疊|請重新排版|不要重疊|需新增.{0,8}選取|請盡量放)/i.test(info.text)) return;
      const confidence = info.line.confidence;
      const view = compactText(info, char => !/\s/.test(char));
      const rawView = { text: info.text, positions: info.entries.map((_, charIndex) => charIndex) };
      const isHeaderLine = Boolean(headerContext && headerContext.headerInfoIndices.has(index));
      const nameLabel = fieldView(info, view, rawView, labels.name);
      const idLabel = fieldView(info, view, rawView, labels.id);
      const dobLabel = fieldView(info, view, rawView, labels.dob);
      const phoneLabel = fieldView(info, view, rawView, labels.phone);
      if (nameLabel) {
        const { valueStart: start, view: nameView } = nameLabel;
        const end = nextFieldBoundary(nameView.text, start);
        const segment = nameView.text.slice(start, end);
        const value = findNameValue(segment, commonSurnames, compoundSurnames);
        if (value) addViewRange('name', info, nameView, start, start + value[0].length, scale, confidence);
      
        else if (!isHeaderLine && !segment.trim()) {
          const next = candidateNeighbor(infos, index);
          if (next) {
            const latinLabel = /^[A-Z]/.test(nameLabel.match[0]);
            const nextView = latinLabel ? { text: next.text, positions: next.entries.map((_, i) => i) } : compactText(next, char => !/\s/.test(char));
            const fieldEnd = nextFieldBoundary(nextView.text, 0);
            const nextName = findNameValue(nextView.text.slice(0, fieldEnd), commonSurnames, compoundSurnames, !latinLabel);
            if (nextName) addViewRange('name', next, nextView, 0, nextName[0].length, scale, next.line.confidence);
          }
        }
      }

      if (idLabel && !/身[分份][證証]/.test(idLabel.match[0])) {
        const { valueStart: start, view: idView } = idLabel;
        const end = nextFieldBoundary(idView.text, start);
        const segment = idView.text.slice(start, end);
        const record = /^(?:MRN|病歷|掛號)/i.test(idLabel.match[0]);
        const pattern = record ? /^(?:[A-Z]{1,4}[ -]?)?[0-9OIL](?:\s*-?\s*[0-9OIL]){2,19}(?![A-Z0-9])/i : /^(?:[A-Z](?: ?\d){9}|[A-Z0-9*＊○](?:[ -]?[A-Z0-9*＊○]){3,17})(?![A-Z0-9*＊○])/i;
        const value = pattern.exec(segment);
        if (value && /[0-9*＊○]/.test(value[0])) addViewRange('id', info, idView, start, start + value[0].length, scale, confidence);
        else if (!isHeaderLine && !segment.trim()) {
          const next = candidateNeighbor(infos, index);
          if (next) {
            const nextId = pattern.exec(next.text);
            if (nextId && /[0-9*＊○]/.test(nextId[0])) addEntryIndices('id', next, next.entries.slice(0, nextId[0].length).map((_, i) => i), scale, next.line.confidence);
          }
        }
      }

      const phoneMatches = isHeaderLine ? [] : findPhoneMatches(info);
      const foundPhone = phoneMatches.length > 0;
      for (const phoneMatch of phoneMatches) {
        addViewRange('phone', info, rawView, phoneMatch.start, phoneMatch.end, scale, confidence);
      }

      const addressLabel = fieldView(info, view, rawView, labels.address);
      if (addressLabel) {
        const { valueStart: start, view: addressView } = addressLabel;
        const end = nextFieldBoundary(addressView.text, start);
        const candidate = findAddressCandidate(addressView.text.slice(start, end), true);
        if (candidate) addViewRange('address', info, addressView, start + candidate.start, start + candidate.end, scale, confidence);
        else {
          const next = candidateNeighbor(infos, index);
          if (next) {
            const nextView = compactText(next, char => !/\s/.test(char));
            const nextAddress = findAddressCandidate(nextView.text, true);
            const hasOtherField = Object.values(labels).some(pattern => pattern.test(nextView.text));
            if (nextAddress && !hasOtherField && !/(?:請|不要|重疊|排版|可能|年齡|生日|用途)/.test(nextView.text)) {
              addViewRange('address', next, nextView, nextAddress.start, nextAddress.end, scale, next.line.confidence);
            }
          }

        }
      }

      if (dobLabel) {
        const { valueStart: start, view: dobView } = dobLabel;
        const end = nextFieldBoundary(dobView.text, start);
        const date = findDateCandidate(dobView.text.slice(start, end), true);
        if (date) addViewRange('dob', info, dobView, start + date.start, start + date.end, scale, confidence);
        else if (!isHeaderLine) {
          const next = candidateNeighbor(infos, index);
          if (next) {
            const nextDigits = compactText(next, char => /[0-9]/.test(char));
            const nextDate = findDateCandidate(nextDigits.text, true);
            if (nextDate) addCompactRange('dob', next, nextDigits, nextDate.start, nextDate.end, scale, next.line.confidence);
          }
        }

      }

      if (phoneLabel && !foundPhone && !isHeaderLine) {
        const next = candidateNeighbor(infos, index);
        if (next) {
          const nextPhone = findPhoneMatches(next)[0];
          if (nextPhone) {
            const nextRawView = { text: next.text, positions: next.entries.map((_, charIndex) => charIndex) };
            addViewRange('phone', next, nextRawView, nextPhone.start, nextPhone.end, scale, next.line.confidence);
          }
        }
      }

      let nameMatch;
      namePattern.lastIndex = 0;
      if (!headerKinds.has('name') || nameLabel) {
        while ((nameMatch = namePattern.exec(view.text)) !== null) {
          addViewRange('name', info, view, nameMatch.index + nameMatch[1].length, nameMatch.index + nameMatch[1].length + nameMatch[2].length, scale, confidence);
        }
      }

      const fuzzyAddress = findAddressCandidate(view.text, false);
      if (fuzzyAddress) addViewRange('address', info, view, fuzzyAddress.start, fuzzyAddress.end, scale, confidence);

      if (!headerKinds.has('dob') || dobLabel) {
        const fuzzyDates = findDateCandidates(info.text, /民國/.test(info.text));
        for (const fuzzyDate of fuzzyDates) {
          const prefix = info.text.slice(0, fuzzyDate.start);
          if (/(?:檢\s*查\s*日\s*期|就\s*診\s*日\s*期|發\s*行\s*日\s*期|列\s*印\s*日\s*期|到\s*期\s*日|(?:ISSUE|PRINT|VISIT|EXPIR(?:Y|ATION))\s+DATE)\s*[:=]?\s*(?:民國\s*)?$/i.test(prefix)) continue;
          if (dateGeometryPlausible(info, rawView, fuzzyDate.start, fuzzyDate.end)) {
            addViewRange('dob', info, rawView, fuzzyDate.start, fuzzyDate.end, scale, confidence);
          }
        }
      }

      if (headerContext && (info.box.top + info.box.bottom) / 2 > headerContext.headerBottom && !isHeaderLine) {
        for (const column of headerContext.columns) {
          if(grids.some(g=>g.kind===column.kind && info.box.top*scale>=g.top && info.box.bottom*scale<=g.bottom)) continue;
          const cellIndices = [];
          info.entries.forEach((entry, entryIndex) => {
            if (/\s/.test(entry.char) || !entry.box) return;
            const center = (entry.box.left + entry.box.right) / 2;
            if (center >= column.left && center <= column.right) cellIndices.push(entryIndex);
          });
          if (cellIndices.length) addEntryIndices(column.kind, info, cellIndices, scale, confidence);
        }
      }
    });
    if(!grids.some(g=>g.kind==='name')) fillHighCoverageNameColumn(infos, scale, headerContext);
    for(const g of grids){
      ocrCandidates=ocrCandidates.filter(c=>!(c.kind===g.kind && c.y+c.h/2>=g.top && c.y+c.h/2<=g.bottom && c.x<g.right && c.x+c.w>g.left));
      ocrCandidates.push(...g.cells.map(c=>({...c,id:++idCounter})));
    }
    scanTaiwanIds(infos, scale);
  }


processOcrLines(lines,scale);return ocrCandidates;
}
function extractOcrLines(data) {
  if (Array.isArray(data.lines) && data.lines.length) return data.lines;
  const blocks = Array.isArray(data.blocks) ? data.blocks : [];
  return blocks.flatMap(block => (block.paragraphs || []).flatMap(paragraph => paragraph.lines || []));
}

function thresholdOcrPixels(pixels) {
  const histogram = new Uint32Array(256);
  const pixelCount = Math.floor(pixels.length / 4);
  let totalIntensity = 0;
  for (let i = 0; i < pixelCount; i++) {
    const offset = i * 4;
    const intensity = Math.max(0, Math.min(255, Math.round(
      pixels[offset] * .299 + pixels[offset + 1] * .587 + pixels[offset + 2] * .114
    )));
    histogram[intensity]++;
    totalIntensity += intensity;
  }
  let backgroundCount = 0;
  let backgroundIntensity = 0;
  let bestVariance = -1;
  let threshold = 160;
  for (let level = 0; level < 256; level++) {
    backgroundCount += histogram[level];
    if (!backgroundCount) continue;
    const foregroundCount = pixelCount - backgroundCount;
    if (!foregroundCount) break;
    backgroundIntensity += level * histogram[level];
    const backgroundMean = backgroundIntensity / backgroundCount;
    const foregroundMean = (totalIntensity - backgroundIntensity) / foregroundCount;
    const variance = backgroundCount * foregroundCount * (backgroundMean - foregroundMean) ** 2;
    if (variance > bestVariance) {
      bestVariance = variance;
      threshold = level;
    }
  }
  const darkBackground = histogram.subarray(0, threshold + 1).reduce((sum, count) => sum + count, 0) > pixelCount * .65;
  for (let i = 0; i < pixelCount; i++) {
    const offset = i * 4;
    const intensity = Math.round(pixels[offset] * .299 + pixels[offset + 1] * .587 + pixels[offset + 2] * .114);
    const value = (intensity <= threshold) === darkBackground ? 255 : 0;
    pixels[offset] = value;
    pixels[offset + 1] = value;
    pixels[offset + 2] = value;
  }
  return darkBackground;
}

function mergeBoxes(boxes) {
  const merged = [];
  for (const box of boxes) {
    const hit = merged.find(other => {
      if (box.kind !== other.kind) return false;
      const w = Math.max(0, Math.min(box.x + box.w, other.x + other.w) - Math.max(box.x, other.x));
      const h = Math.max(0, Math.min(box.y + box.h, other.y + other.h) - Math.max(box.y, other.y));
      return w * h >= Math.min(box.w * box.h, other.w * other.h) * .58;
    });
    if (!hit) {
      merged.push({ ...box, id: merged.length + 1 });
      continue;
    }
    const right = Math.max(hit.x + hit.w, box.x + box.w);
    const bottom = Math.max(hit.y + hit.h, box.y + box.h);
    hit.x = Math.min(hit.x, box.x);
    hit.y = Math.min(hit.y, box.y);
    hit.w = right - hit.x;
    hit.h = bottom - hit.y;
    if (Number.isFinite(box.confidence)) hit.confidence = Math.max(hit.confidence ?? 0, box.confidence);
  }
  return merged;
}

function localIdThreshold(canvas) {
  const { width, height } = canvas;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const pixels = ctx.getImageData(0, 0, width, height);
  const stride = width + 1;
  const integral = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += pixels.data[(y * width + x) * 4];
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + row;
    }
  }
  const radius = Math.max(5, Math.round(height * .13));
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - radius), bottom = Math.min(height, y + radius + 1);
    let dark = 0;
    for (let x = 0; x < width; x++) {
      const left = Math.max(0, x - radius), right = Math.min(width, x + radius + 1);
      const sum = integral[bottom * stride + right] - integral[top * stride + right]
        - integral[bottom * stride + left] + integral[top * stride + left];
      const i = (y * width + x) * 4;
      const value = pixels.data[i] + 12 < sum / ((bottom - top) * (right - left)) ? 0 : 255;
      pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = value;
      if (!value) dark++;
    }
    // The shaded strip's long horizontal edge is not part of the number.
    if (dark > width * .48) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = 255;
      }
    }
  }
  ctx.putImageData(pixels, 0, 0);
}

async function scanIdAreas(native, worker, identity) {
  const results = [];
  const unresolved = mergeBoxes(identity.labels).filter(label => !identity.complete.some(box =>
    box.x >= label.x + label.w - label.h * .5 && box.x <= label.x + label.w + label.h * 22 &&
    Math.abs(box.y + box.h / 2 - label.y - label.h / 2) <= label.h * .72));
  for (const label of unresolved.slice(0, 2)) {
    const x = Math.max(0, Math.floor(label.x + label.w + label.h * .1));
    const y = Math.max(0, Math.floor(label.y - label.h * .85));
    const w = Math.min(native.width - x, Math.ceil(label.h * 22));
    const h = Math.min(native.height - y, Math.ceil(label.h * 2.4));
    if (w <= 0 || h <= 0) continue;
    const crop = document.createElement('canvas');
    const factor = Math.min(3, 1450 / Math.max(w, h));
    crop.width = Math.max(1, Math.round(w * factor));
    crop.height = Math.max(1, Math.round(h * factor));
    const ctx = crop.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.filter = 'grayscale(1)';
    ctx.drawImage(native, x, y, w, h, 0, 0, crop.width, crop.height);
    await worker.setParameters({ tessedit_pageseg_mode: '7', tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' });
    const recognizeCrop = async () => {
      const result = await worker.recognize(crop, {}, { blocks: true });
      const detail = { fromLabel: true, complete: [] };
      const boxes = detect(extractOcrLines(result.data || {}), 1, crop.width, crop.height, null, detail);
      return { boxes: boxes.filter(box => box.kind === 'id'), complete: detail.complete.length > 0 };
    };
    const gray = await recognizeCrop();
    let boxes = gray.boxes;
    if (!gray.complete) {
      localIdThreshold(crop);
      const threshold = await recognizeCrop();
      boxes = threshold.complete ? threshold.boxes : boxes.concat(threshold.boxes);
    }
    for (const box of boxes) {
      results.push({ ...box, x: x + box.x * w / crop.width, y: y + box.y * h / crop.height,
        w: box.w * w / crop.width, h: box.h * h / crop.height });
    }
  }
  return results;
}

function fillIdColumnGaps(canvas, complete) {
  if (complete.length < 4) return [];
  const centerX = box => box.x + box.w / 2;
  const centerY = box => box.y + box.h / 2;
  const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const columns = [];
  // Prefer the tighter pass when two boxes describe the same cell. Some
  // OCR layouts include part of a nearby row in an otherwise correct word box.
  const anchors = [];
  for (const box of complete.slice().sort((a, b) => a.h - b.h)) {
    if (!anchors.some(other => Math.abs(centerX(box) - centerX(other)) <= other.w * .16 &&
      Math.abs(centerY(box) - centerY(other)) <= Math.max(2, other.h * .5))) anchors.push(box);
  }
  for (const box of anchors) {
    const column = columns.find(({ first }) => Math.abs(centerX(first) - centerX(box)) <= first.w * .18 &&
      box.w >= first.w * .73 && box.w <= first.w * 1.36 && box.h >= first.h * .5 && box.h <= first.h * 2);
    if (column) column.rows.push(box);
    else columns.push({ first: box, rows: [box] });
  }

  const added = [];
  for (const { rows } of columns) {
    if (rows.length < 4) continue;
    rows.sort((a, b) => centerY(a) - centerY(b));
    const typicalHeight = median(rows.map(box => box.h));
    const typicalWidth = median(rows.map(box => box.w));
    // OCR passes can put slightly different boxes on the same physical row.
    const distinct = rows.filter((box, i) => i === 0 || centerY(box) - centerY(rows[i - 1]) > typicalHeight * .65);
    if (distinct.length < 4) continue;
    const gaps = distinct.slice(1).map((box, i) => centerY(box) - centerY(distinct[i]));
    const spacing = gaps.filter(gap => gap >= typicalHeight * 1.25).sort((a, b) => a - b)
      .find(gap => gaps.filter(other => Math.abs(other - gap) <= gap * .17).length >= 2);
    if (spacing === undefined) continue;
    const pitch = median(gaps.filter(gap => Math.abs(gap - spacing) <= spacing * .17));
    const regular = gap => Math.abs(gap - pitch) <= pitch * .17;

    // A complete word in a confirmed column can survive even if the OCR line
    // accidentally joins it to the adjacent cell or invents an extra glyph.
    distinct.forEach((box, i) => {
      if (!regular(gaps[i - 1]) && !regular(gaps[i])) return;
      const horizontalPad = Math.max(2, box.w * .05);
      const x = Math.max(0, box.x - horizontalPad), y = Math.max(0, box.y - 2);
      const right = Math.min(canvas.width, box.x + box.w + horizontalPad);
      const bottom = Math.min(canvas.height, box.y + box.h + 2);
      added.push({ x, y, w: right - x, h: bottom - y, kind: 'id', source: 'auto' });
    });

    for (let i = 0; i < gaps.length; i++) {
      if (Math.abs(gaps[i] - pitch * 2) > pitch * .22 || !regular(gaps[i - 1]) && !regular(gaps[i + 1])) continue;
      const previous = distinct[i], next = distinct[i + 1];
      const middleY = (centerY(previous) + centerY(next)) / 2;
      const xPad = Math.max(4, Math.min(12, typicalWidth * .12));
      const yRadius = Math.min(pitch * .43, typicalHeight * .68 + 1);
      const x = Math.max(0, Math.floor(Math.min(previous.x, next.x) - xPad));
      const right = Math.min(canvas.width, Math.ceil(Math.max(previous.x + previous.w, next.x + next.w) + xPad));
      const y = Math.max(0, Math.floor(middleY - yRadius));
      const bottom = Math.min(canvas.height, Math.ceil(middleY + yRadius));
      if (right <= x || bottom <= y) continue;
      const box = { x, y, w: right - x, h: bottom - y, kind: 'id', source: 'auto' };
      if (hasIdCellInk(canvas, box, typicalWidth, typicalHeight)) added.push(box);
    }
  }
  return added;
}

function idWordAnchors(lines, scale) {
  const anchors = [];
  for (const line of lines) for (const word of line.words || []) {
    const text = String(word.text || '').normalize('NFKC').trim().toUpperCase();
    const { x0, y0, x1, y1 } = word.bbox || {};
    if (!/^[A-Z][1289]\d{8}$/.test(text) || ![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) continue;
    anchors.push({ x: x0 * scale, y: y0 * scale, w: (x1 - x0) * scale, h: (y1 - y0) * scale });
  }
  return anchors;
}

function hasIdCellInk(canvas, box, typicalWidth, typicalHeight) {
  const { x, y, w, h } = box;
  const { data } = canvas.getContext('2d', { willReadFrequently: true }).getImageData(x, y, w, h);
  let left = w, right = -1, top = h, bottom = -1, count = 0;
  for (let row = 0; row < h; row++) {
    const luminance = Array.from({ length: w }, (_, col) => {
      const i = (row * w + col) * 4;
      return .299 * data[i] + .587 * data[i + 1] + .114 * data[i + 2];
    });
    // Compare to each row's background so a dark selection bar is not mistaken for ink.
    const background = luminance.slice().sort((a, b) => a - b)[Math.floor(w / 2)];
    const contrasting = [];
    for (let col = 0; col < w; col++) if (Math.abs(luminance[col] - background) >= 22) contrasting.push(col);
    if (!contrasting.length || contrasting.length > w * .7) continue;
    left = Math.min(left, contrasting[0]);
    right = Math.max(right, contrasting.at(-1));
    top = Math.min(top, row);
    bottom = Math.max(bottom, row);
    count += contrasting.length;
  }
  return right - left + 1 >= typicalWidth * .62 && bottom - top + 1 >= Math.max(3, typicalHeight * .35) &&
    count >= Math.max(8, typicalWidth * typicalHeight * .05);
}

async function scanCanvas(native, worker, maxEdge, upscale, { rotated = false, tryId = true, onPass } = {}) {
  const { width, height } = native;
  const scale = Math.min(upscale, maxEdge / Math.max(width, height));
  const grid = rotated ? null : ruledPage(native);
  const cleaned = grid ? grid.cleaned() : native;
  const gray = document.createElement('canvas');
  gray.width = Math.max(1, Math.round(width * scale));
  gray.height = Math.max(1, Math.round(height * scale));
  const binary = document.createElement('canvas');
  binary.width = gray.width;
  binary.height = gray.height;
  const thresholdCtx = binary.getContext('2d', { willReadFrequently: true });
  thresholdCtx.drawImage(cleaned, 0, 0, binary.width, binary.height);
  const pixels = thresholdCtx.getImageData(0, 0, binary.width, binary.height);
  const inverted = thresholdOcrPixels(pixels.data);
  thresholdCtx.putImageData(pixels, 0, 0);
  const grayCtx = gray.getContext('2d');
  grayCtx.imageSmoothingQuality = 'high';
  grayCtx.filter = `grayscale(1) contrast(1.16)${rotated && inverted ? ' invert(1)' : ''}`;
  grayCtx.drawImage(native, 0, 0, gray.width, gray.height);

  const boxes = [];
  const identity = tryId ? { labels: [], complete: [], tableAnchors: [] } : {};
  const variants = rotated ? [[gray, '11']] : [[gray, '6'], [binary, '11']];
  for (const [canvas, mode] of variants) {
    await worker.setParameters({ preserve_interword_spaces: '1', tessedit_pageseg_mode: mode,
      tessedit_char_whitelist: '', user_defined_dpi: '300' });
    const result = await worker.recognize(canvas, {}, { blocks: true });
    const lines = extractOcrLines(result.data || {});
    onPass?.(lines, 1 / scale);
    if (tryId) identity.tableAnchors.push(...idWordAnchors(lines, 1 / scale));
    // Each segmentation pass supplies its own reading order and table geometry.
    boxes.push(...detect(lines, 1 / scale, width, height, grid, identity));
  }
  if (tryId) {
    boxes.push(...fillIdColumnGaps(native, identity.tableAnchors.concat(identity.complete)));
    if (identity.labels.length) boxes.push(...await scanIdAreas(native, worker, identity));
  }
  return mergeBoxes(boxes);
}

async function scanImage(image, worker, { video = false, renderedPage = false, tryRotation = true, onPass } = {}) {
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  const native = document.createElement('canvas');
  const maxEdge = video ? 2800 : 3600;
  const nativeScale = Math.min(1, maxEdge / Math.max(width, height));
  native.width = Math.max(1, Math.round(width * nativeScale));
  native.height = Math.max(1, Math.round(height * nativeScale));
  const ctx = native.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, native.width, native.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, native.width, native.height);
  const upscale = renderedPage ? 1 : 2;
  const sx = width / native.width;
  const sy = height / native.height;
  const boxes = await scanCanvas(native, worker, maxEdge, upscale, {
    tryId: !video,
    onPass: onPass && ((lines, scale) => onPass({ lines, sx: sx * scale, sy: sy * scale })),
  });
  if (!video && tryRotation && !boxes.some(box => (box.confidence ?? 100) >= 60)) {
    const rotated = document.createElement('canvas');
    for (const turn of [1, 3, 2]) {
      const sideways = turn !== 2;
      rotated.width = sideways ? native.height : native.width;
      rotated.height = sideways ? native.width : native.height;
      const target = rotated.getContext('2d', { willReadFrequently: true });
      const offsetX = turn === 1 ? native.height : turn === 2 ? native.width : 0;
      const offsetY = turn === 3 ? native.width : turn === 2 ? native.height : 0;
      target.translate(offsetX, offsetY);
      target.rotate(turn * Math.PI / 2);
      target.drawImage(native, 0, 0);
      const candidates = await scanCanvas(rotated, worker, maxEdge, upscale, { rotated: true });
      for (const box of candidates) {
        const { x, y, w, h } = box;
        if (turn === 1) boxes.push({ ...box, x: y, y: native.height - x - w, w: h, h: w });
        if (turn === 3) boxes.push({ ...box, x: native.width - y - h, y: x, w: h, h: w });
        if (turn === 2) boxes.push({ ...box, x: native.width - x - w, y: native.height - y - h });
      }
      if (candidates.some(box => (box.confidence ?? 100) >= 60)) break;
    }
  }
  return { privacyBoxes: mergeBoxes(boxes).map(box => ({ ...box, x: box.x * sx, y: box.y * sy, w: box.w * sx, h: box.h * sy })) };
}
const pendingScans = new WeakMap();
function scan(image, worker, options) {
  const previous = pendingScans.get(worker) || Promise.resolve();
  const result = previous.then(() => scanImage(image, worker, options));
  pendingScans.set(worker, result.then(() => {}, () => {}));
  return result;
}
function worker(logger=()=>{}) {
  const local=name=>new URL('vendor/'+name,location.href).href;
  return Tesseract.createWorker(['chi_tra','eng'],1,{workerPath:local('worker.min.js'),corePath:local('tesseract-core-lstm.wasm.js'),langPath:local(''),workerBlobURL:false,logger});
}
window.PrivacyOCR={scan,worker,detect,ruledPage,mergeBoxes};
})();
