/* Image-specific OCR recovery. Coordinates refer to the original image. */
(() => {
  'use strict';

  const patterns = {
    id: /(?:國民)?身[份分][證証](?:統一編號|字號|號碼?|編號)?|[身份分]分證字號|NATIONALID(?:NUMBER|NO)?|ID(?:NUMBER|NO)/gu,
    name: /(?:患者|病患|病人|聯絡人|個案|受檢者|申請人|民眾)?姓名|名字|PATIENTNAME|FULLNAME|NAME/gu,
    dob: /出生(?:年月日|日期|年月)|生年月日|生日|DATEOFBIRTH|BIRTHDATE|DOB/gu,
    phone: /(?:行動|聯絡|連絡|住宅|連繫|住家)?電[話话]|手機(?:號碼)?|市話|PHONE|MOBILE|TEL/gu,
    control: /(?:本次)?(?:掛號|報到|登錄|列印|登記|申請|就診|看診|檢查|建檔|訪視|預約|處理|工作|發行|有效|填表|填寫|服務|辦理|到期|採檢)日期|列印時間|掛號序號|掛號號碼|病歷[號号](?:碼)?|序號|序次|編號|項次|項目|日期|組別|地區|備註|備考|狀態|代碼|流水號|科別|診別|金額|性別|年齡|地址|住址|識別碼|單位|批次|PRINTDATE|VISITDATE|DATE|MRN|NO\./gu,
  };
  const fields = new Set(['name','dob','phone']);
  const median = values => {
    const sorted = values.filter(Number.isFinite).sort((a,b)=>a-b);
    return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  };
  const center = a => (a.y0 + a.y1) / 2;
  const height = a => a.y1 - a.y0;
  const isFooter = row => /^(?:共[計]?\d+|合計|小計|總計|備註|第\d+頁|PAGE\d)/u.test(row.text);
  function bounds(items) {
    if (!items.length) return null;
    return {x0:Math.min(...items.map(a=>a.x0)), x1:Math.max(...items.map(a=>a.x1)),
      y0:Math.min(...items.map(a=>a.y0)), y1:Math.max(...items.map(a=>a.y1))};
  }
  function locate(raw,pass) {
    if (!raw) return null;
    const sx = pass.sx ?? pass.scaleX ?? pass.scale ?? 1;
    const sy = pass.sy ?? pass.scaleY ?? pass.scale ?? 1;
    const x0=(raw.x0 ?? raw.left ?? raw.x)*sx+(pass.offsetX||0);
    const x1=(raw.x1 ?? raw.right ?? (raw.x+raw.w))*sx+(pass.offsetX||0);
    const y0=(raw.y0 ?? raw.top ?? raw.y)*sy+(pass.offsetY||0);
    const y1=(raw.y1 ?? raw.bottom ?? (raw.y+raw.h))*sy+(pass.offsetY||0);
    return [x0,x1,y0,y1].every(Number.isFinite) && x1>x0 && y1>y0 ? {x0,x1,y0,y1}:null;
  }
  function fromToken(token,pass) {
    if (token.symbols?.length) {
      const parts = token.symbols.map(s=>({...locate(s.bbox,pass),text:s.text||''})).filter(s=>Number.isFinite(s.x0));
      if (parts.length) return parts;
    }
    const box=locate(token.bbox,pass);
    const chars=Array.from(token.text||'');
    if (!box || !chars.length) return [];
    return chars.map((text,i)=>({text,y0:box.y0,y1:box.y1,
      x0:box.x0+(box.x1-box.x0)*i/chars.length,x1:box.x0+(box.x1-box.x0)*(i+1)/chars.length}));
  }
  function getRows(pass) {
    const chunks=[];
    for(const line of pass.lines||[]) {
      for(const word of line.words?.length ? line.words:[line]) {
        const atoms=fromToken(word,pass).filter(a=>a.text.trim());
        if(atoms.length) chunks.push({...bounds(atoms),atoms});
      }
    }
    const rows=[];
    for(const token of chunks.sort((a,b)=>center(a)-center(b))) {
      const h=height(token);
      let best=null,distance=Infinity;
      for(let j=rows.length-1;j>=0;j--) {
        const row=rows[j], diff=Math.abs(center(token)-row.cy);
        if (row.cy < center(token)-Math.max(h, row.h)*2) break;
        const overlap=Math.min(token.y1,row.y1)-Math.max(token.y0,row.y0);
        if (diff<Math.max(h,row.h)*.72 && overlap>Math.min(h,row.h)*.22 && diff<distance) {
          best=row; distance=diff;
        }
      }
      if(!best) { rows.push({...token,h,cy:center(token),parts:[token]}); continue; }
      best.parts.push(token);
      best.cy=median(best.parts.map(center)); best.h=median(best.parts.map(height));
      best.y0=Math.min(best.y0,token.y0);best.y1=Math.max(best.y1,token.y1);
    }
    return rows.sort((a,b)=>a.cy-b.cy).map(row=>{
      const atoms=row.parts.flatMap(p=>p.atoms).sort((a,b)=>a.x0-b.x0);
      const map=[];
      let text='';
      for(const a of atoms) {
        const segment=a.text.normalize('NFKC').toUpperCase().replace(/\s/g,'');
        text+=segment;
        for(let i=0;i<segment.length;i++) map.push(a);
      }
      const hits=[];
      for(const [kind,regex] of Object.entries(patterns)) {
        for(const m of text.matchAll(regex)) {
          const a=m.index,b=a+m[0].length;
          const chars=map.slice(a,b), box=bounds(chars);
          if (!box || chars.some((p,i)=> i && p.x0-chars[i-1].x1>Math.max(height(p),height(chars[i-1]))*1.4)) continue;
          hits.push({...box,a,b,kind});
        }
      }
      hits.sort((a,b)=>a.a-b.a || b.b-a.b);
      const labels=[];
      for(const hit of hits) if(!labels.length || hit.a>=labels[labels.length-1].b) labels.push(hit);
      return {...row,atoms,map,text,labels};
    });
  }
  function readValue(row,label,end) {
    const after=row.text.slice(label.b,end);
    const prefix=after.match(/^[：:=\-·|]*/u)[0].length;
    const original=after.slice(prefix);
    let match;
    if (label.kind==='name') {
      match=/^(?:[\p{Script=Han}]{1,12}(?:[·•‧・][\p{Script=Han}]{1,12})*|[A-Z][A-Z.'’\-]{1,32})/u.exec(original);
      if(match && Array.from(match[0]).length<2) return null;
    } else {
      const translation={O:'0',Q:'0',I:'1',L:'1','|':'1',S:'5',B:'8',Z:'2'};
      const numeric=original.replace(/[OQIL|SBZ]/g,k=>translation[k]);
      const numericPatterns={
        dob:/^(?:民國)?(?:\d{2,4}[-./年]\d{1,2}[-./月]\d{1,2}日?|\d{6,8})(?!\d)/u,
        phone:/^\(?(?:\+?886|0)[\d()\-./]{7,17}(?:(?:分機|#|EXT\.?|X)[:.]?\d{1,6})?/u,
      };
      match=numericPatterns[label.kind].exec(numeric);
      if(match && label.kind==='dob') {
        const parts=match[0].replace(/^民國/u,'').match(/\d+/g);
        if(parts.length===3 && (!(+parts[1]>=1 && +parts[1]<=12) || !(+parts[2]>=1 && +parts[2]<=31))) return null;
      }
      if(match && label.kind==='phone' && match[0].replace(/\D/g,'').length<8) return null;
    }
    if(!match) return null;
    const first=label.b+prefix, chars=row.map.slice(first,first+match[0].length);
    if (!chars.length || chars[0].x0-label.x1>height(label)*7) return null;
    const split=chars.findIndex((p,i)=>i && p.x0-chars[i-1].x1>Math.max(height(p),height(chars[i-1]))*1.5);
    if(split>=0) return null;
    return bounds(chars);
  }
  function makeInk(width,height,canvas) {
    const {data}=canvas.getContext('2d',{willReadFrequently:true}).getImageData(0,0,width,height);
    const gray=new Uint8Array(width*height), ink=new Uint8Array(width*height);
    for(let i=0,j=0;i<gray.length;i++,j+=4) gray[i]=(data[j]*77+data[j+1]*150+data[j+2]*29)>>8;
    const tile=64;
    for(let y=0;y<height;y+=tile) for(let x=0;x<width;x+=tile) {
      const y1=Math.min(y+tile,height),x1=Math.min(x+tile,width),hist=new Uint16Array(32);
      let sample=0;
      for(let yy=y;yy<y1;yy+=3) for(let xx=x;xx<x1;xx+=3) {hist[gray[yy*width+xx]>>3]++;sample++;}
      let peak=31,total=0;
      for(let n=0;n<32;n++){total+=hist[n];if(total>=sample*.82){peak=n;break;}}
      const threshold=Math.max(5,(peak*8+4)*.82-9);
      for(let yy=y;yy<y1;yy++) for(let xx=x;xx<x1;xx++) ink[yy*width+xx]=gray[yy*width+xx]<threshold?1:0;
    }
    return ink;
  }
  function inkGroups(ink,W,H,x0,x1,y0,y1,h) {
    x0=Math.max(0,Math.floor(x0));x1=Math.min(W,Math.ceil(x1));
    y0=Math.max(0,Math.floor(y0));y1=Math.min(H,Math.ceil(y1));
    const w=x1-x0,hh=y1-y0;
    if(w<2 || hh<2) return [];
    const rows=new Uint32Array(hh),cols=new Uint32Array(w);
    for(let j=0;j<hh;j++) for(let i=0;i<w;i++) if(ink[(y0+j)*W+x0+i]){rows[j]++;cols[i]++;}
    const good=new Uint8Array(w),lo=new Int32Array(w).fill(hh),hi=new Int32Array(w);
    for(let j=0;j<hh;j++) {
      if(rows[j]>.77*w) continue;
      for(let i=0;i<w;i++) if(cols[i]<hh*.81 && ink[(y0+j)*W+x0+i]) { good[i]=1;lo[i]=Math.min(lo[i],j);hi[i]=Math.max(hi[i],j+1); }
    }
    const groups=[];let first=-1,last=-1,top=hh,bottom=0;
    const flush=()=>{if(last>=first && first>=0 && bottom-top>=Math.max(2,h*.23))
      groups.push({x0:x0+first,x1:x0+last+1,y0:y0+top,y1:y0+bottom});
      first=-1;top=hh;bottom=0;};
    for(let i=0;i<w;i++) if(good[i]) {
      if(first>=0 && i-last>Math.max(3,h*.8)) flush();
      if(first<0) first=i;
      last=i;top=Math.min(top,lo[i]);bottom=Math.max(bottom,hi[i]);
    }
    flush();return groups;
  }
  function propose(options) {
    const {width:W,height:H,passes=[],canvas}=options;
    const ink=canvas && makeInk(W,H,canvas);
    const boxes=[];
    const add=(kind,b,pad,rightLimit=W)=>{
      if(!b || !fields.has(kind) || ![b.x0,b.x1,b.y0,b.y1].every(Number.isFinite)) return;
      const x=Math.max(0,Math.floor(b.x0-pad)),y=Math.max(0,Math.floor(b.y0-pad));
      const w=Math.min(W,Math.floor(rightLimit),Math.ceil(b.x1+pad))-x,h=Math.min(H,Math.ceil(b.y1+pad))-y;
      if(w<2||h<2) return;
      if(boxes.some(r=>r.kind===kind && x>=r.x && y>=r.y && x+w<=r.x+r.w && y+h<=r.y+r.h))return;
      boxes.push({x,y,w,h,kind});
    };
    function tableCut(prev,next,top,bottom,h) {
      const l=Math.max(0,Math.floor(prev.x1+h*.05)),r=Math.min(W-1,Math.ceil(next.x0-h*.05));
      if(!ink || r<=l) return (prev.x1+next.x0)/2;
      const y0=Math.max(0,Math.floor(top)),y1=Math.min(H,Math.ceil(bottom)),step=Math.max(1,Math.floor((y1-y0)/400));
      const samples=Math.ceil((y1-y0)/step), occ=[];
      for(let x=l;x<=r;x++){let sum=0;for(let y=y0;y<y1;y+=step)sum+=ink[y*W+x];occ.push(sum);}
      const middle=(r+l)/2,vertical=[];
      for(let i=0;i<occ.length;i++) if(occ[i]>samples*.72) vertical.push(i+l);
      if(vertical.length) return vertical.sort((a,b)=>Math.abs(a-middle)-Math.abs(b-middle))[0];
      let start=-1,best=null;
      for(let i=0;i<=occ.length;i++){
        if(i<occ.length && occ[i]<=Math.max(2,samples*.025)){if(start<0)start=i;continue;}
        if(start>=0){const cut=l+(start+i)/2,score=i-start-Math.abs(middle-cut)*.06;if(!best || score>best.score)best={cut,score};start=-1;}
      }
      return best?.cut??next.x0-h*.35;
    }
    for(const pass of passes) {
      const rows=getRows(pass);
      let table=null;
      for(let ri=0;ri<rows.length;ri++){
        const row=rows[ri],labels=row.labels,h=Math.max(5,row.h);
        const nh=Math.max(h,median(labels.map(height)));
        const isHeader=labels.length>=2 && labels.some(l=>fields.has(l.kind)) &&
          labels.filter((l,i)=>row.text.slice(l.b,labels[i+1]?.a??row.text.length).replace(/[|丨：:=\-()（）]/gu,'').length>=2).length===0;
        if (isHeader && ink) {
          const yEnd=Math.min(H,row.y1+nh*20);
          const cuts=labels.slice(1).map((next,i)=>tableCut(labels[i],next,row.y1,yEnd,nh));
          const spacing=median(labels.slice(1).map((l,i)=>l.x0-labels[i].x0))||nh*10;
          table={prev:row,header:row,columns:labels.map((l,i)=>({kind:l.kind,
            x0:i?cuts[i-1]:Math.max(0,l.x0-spacing*.5),
            x1:i<cuts.length?cuts[i]:Math.min(W,l.x1+spacing*.92)}))};
          continue;
        }
        if(table && (labels.length || isFooter(row) || row.cy-table.prev.cy>Math.max(nh,table.prev.h)*5.3))table=null;
        if(table){
          const prev=table.prev,next=rows[ri+1];
          const y0=Math.max((prev.cy+row.cy)/2,row.cy-nh*.97);
          const y1=Math.min(next?(row.cy+next.cy)/2:H,row.cy+nh*.97);
          for (const col of table.columns) {
            if(!fields.has(col.kind))continue;
            const groups=inkGroups(ink,W,H,col.x0+1,col.x1-1,y0,y1,nh);
            const b=bounds(groups);
            if(b && b.x1-b.x0>nh*.55) add(col.kind,b,Math.max(2,nh*.12),col.x1);
          }
          table.prev=row;
        }
        for(let i=0;i<labels.length;i++){
          const l=labels[i], next=labels[i+1];
          if(!fields.has(l.kind))continue;
          const value=readValue(row,l,next?.a??row.text.length);
          if(value) add(l.kind,value,Math.max(2,nh*.17),next?.x0);
          if(!ink)continue;
          const limit=Math.min(W,next?next.x0-nh*.16:W,l.x1+nh*(l.kind==='phone'?19:16));
          let groups=inkGroups(ink,W,H,l.x1+nh*.08,limit,row.cy-nh*.85,row.cy+nh*.85,nh)
            .filter(b=>b.x1-b.x0>nh*.38);
          if(groups.length && groups[0].x0-l.x1<nh*6 && groups[0].x1-groups[0].x0>nh*.60) {
            add(l.kind,groups[0],Math.max(2,nh*.15),next?.x0);
          } else {
            const below=rows[ri+1];
            if(!below || below.labels.length || below.cy-row.cy>nh*3.5) continue;
            groups=inkGroups(ink,W,H,l.x0-nh*.32,limit,below.cy-below.h*.78,below.cy+below.h*.78,nh);
            const b=groups.find(b=>b.x0<=l.x1+nh*1.5 && b.x1-b.x0>=nh);
            if(b)add(l.kind,b,Math.max(2,nh*.15),next?.x0);
          }
        }
      }
    }
    return boxes;
  }
  const localFields = new Set([...fields, 'id']);
  const dateDigit = { O:'0', Q:'0', I:'1', L:'1', '|':'1' };
  const numberDigit = { ...dateDigit, S:'5', B:'8', Z:'2' };
  const correctDigits = (text, map) => text.replace(/[OQIL|SBZ]/g, letter => map[letter] ?? letter);

  function validCellText(kind, value) {
    const text = value.normalize('NFKC').toUpperCase().replace(/\s/gu, '');
    if (kind === 'name') {
      return /^\p{L}[\p{L}\p{M}·•‧・･.'’\-]*\p{L}$/u.test(text);
    }
    if (kind === 'id') {
      return globalThis.PrivacyOCR.validTaiwanId(text[0] + correctDigits(text.slice(1), numberDigit));
    }
    if (kind === 'dob') {
      const digits = correctDigits(text, dateDigit);
      const date = /^(?:民國)?(\d{2,4})[-./年](\d{1,2})[-./月](\d{1,2})日?$/u.exec(digits)
        || /^(?:民國)?(\d{2,4})(\d{2})(\d{2})$/u.exec(digits);
      if (!date) return false;
      if (Number(date[1]) === 0 || (digits.startsWith('民國') && date[1].length === 4)) return false;
      const year = Number(date[1]) + (date[1].length <= 3 ? 1911 : 0);
      const month = Number(date[2]), day = Number(date[3]);
      return year >= 1900 && year <= 2100 && month >= 1 && month <= 12 &&
        day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
    }
    const [base, extension, ...rest] = text.split(/(?:分機|EXT\.?|#|X)[:：.]?/u);
    if (rest.length || (extension !== undefined && !/^\d{1,6}$/.test(correctDigits(extension, numberDigit)))) return false;
    const digits = correctDigits(base, numberDigit).replace(/[()\-.]/g, '').replace(/^\+?886/, '0');
    return /^(?:09\d{8}|0800\d{6}|0[2-8]\d{7,8})$/.test(digits);
  }

  function cropSource(image, box, maxEdge, scale = 1, border = 0) {
    const width = box.x1 - box.x0, height = box.y1 - box.y0;
    scale = Math.min(scale, (maxEdge - 2 * border) / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w + 2 * border;
    canvas.height = h + 2 * border;
    const ctx = canvas.getContext('2d', {willReadFrequently: !border});
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, box.x0, box.y0, width, height, border, border, w, h);
    return {canvas, sx: width / w, sy: height / h,
      offsetX: box.x0 - border * width / w, offsetY: box.y0 - border * height / h};
  }

  function cropBounds(image, x0, x1, y0, y1) {
    return {x0: Math.max(0, Math.ceil(x0)), x1: Math.min(image.naturalWidth, Math.floor(x1)),
      y0: Math.max(0, Math.ceil(y0)), y1: Math.min(image.naturalHeight, Math.floor(y1))};
  }

  // Locate ruled borders or gutters that remain empty across several records.
  function tableCuts(image, header, rows, h) {
    const area = cropBounds(image, 0, image.naturalWidth, header.y1 + h * .12, rows.at(-1).cy + h * .8);
    if (height(area) < h) return null;
    const {canvas, sx} = cropSource(image, area, 1500);
    const w = canvas.width, hh = canvas.height, ink = makeInk(w, hh, canvas);
    canvas.width = canvas.height = 1;
    const counts = new Uint32Array(w);
    for (let y = 0; y < hh; y++) {
      for (let x = 0; x < w; x++) counts[x] += ink[y * w + x];
    }
    function border(lo, hi, edge) {
      lo = Math.max(0, Math.ceil(lo / sx));
      hi = Math.min(w - 1, Math.floor(hi / sx));
      let best = null, start = -1;
      const middle = (lo + hi) / 2;
      for (let x = lo; x <= hi; x++) {
        if (counts[x] > hh * .76 && (best === null || Math.abs(x - middle) < Math.abs(best - middle))) best = x;
      }
      if (best !== null) return best * sx;
      if (edge) return edge === 'left' ? 0 : image.naturalWidth;
      let longest = 0;
      for (let x = lo; x <= hi + 1; x++) {
        if (x <= hi && counts[x] <= hh * .032) {
          if (start < 0) start = x;
        } else if (start >= 0) {
          if (x - start > longest) {
            best = (x + start) / 2;
            longest = x - start;
          }
          start = -1;
        }
      }
      return longest * sx >= h * .30 ? best * sx : null;
    }
    const labels = header.labels;
    const cuts = [border(labels[0].x0 - h * 3, labels[0].x0 - h * .12, 'left')];
    for (let i = 1; i < labels.length; i++) cuts.push(border(labels[i-1].x1, labels[i].x0));
    const last = labels.at(-1);
    cuts.push(border(last.x1 + h * .12, last.x1 + h * 25, 'right'));
    return cuts;
  }

  function tableCells(image, header, rows, start, h) {
    const data = [];
    let previous = header;
    for (let i = start; i < rows.length; i++) {
      const row = rows[i];
      if (row.cy - previous.cy > h * 4.4 || row.labels.length || isFooter(row)) break;
      data.push(row);
      previous = row;
    }
    if (!data.length) return [];
    const cuts = tableCuts(image, header, data.slice(0, 10), h);
    if (!cuts) return [];
    const cells = [];
    const pitch = median(data.slice(1).map((row,i) => row.cy - data[i].cy)) || data[0].cy - header.cy;
    for (let i = 0; i < data.length; i++) {
      const row = data[i], before = data[i-1] || header, after = data[i+1];
      if (row.cy - before.cy > Math.max(1.65 * pitch, h * 3)) break;
      const occupied = cuts.slice(1).filter((right, j) => right != null && cuts[j] != null &&
        row.atoms.some(atom => atom.x0 >= cuts[j] && atom.x1 <= right)).length;
      if (occupied < 2) break;
      const half = Math.max(row.h, h) * .87;
      const top = Math.max((before.cy + row.cy)/2, row.cy - half);
      const bottom = Math.min(after ? (row.cy + after.cy)/2 : Infinity, row.cy + half);
      header.labels.forEach((label,j) => {
        const left = cuts[j], right = cuts[j+1];
        if (!localFields.has(label.kind) || left == null || right == null) return;
        // An unruled right edge has no fixed neighboring heading. Require this
        // row to start the value near the heading and use only its first run.
        cells.push({kind:label.kind, box:cropBounds(image, left + 1, right - 1, top, bottom),
          h:row.h, firstRun:right === image.naturalWidth, anchor:label.x0});
      });
    }
    return cells;
  }

  function findCells(image, passes) {
    const cells = [];
    for (const pass of passes) {
      const rows = getRows(pass);
      rows.forEach((row, ri) => {
        const {labels} = row;
        if (!labels.some(label => localFields.has(label.kind))) return;
        const onlyHeadings = labels.length >= 2 && labels.every((label, i) =>
          !row.text.slice(label.b, labels[i+1]?.a ?? row.text.length).replace(/[|丨()]/gu, ''));
        if (onlyHeadings) {
          cells.push(...tableCells(image, row, rows, ri + 1, Math.max(5, row.h)));
          return;
        }
        labels.forEach((label, i) => {
          if (!localFields.has(label.kind)) return;
          const next = labels[i+1];
          const h = Math.max(5, height(label));
          const delimiter = row.text.slice(label.b, next?.a).match(/^[：:=]/u);
          if (!delimiter && (label.kind === 'id' || !readValue(row, label, next?.a ?? row.text.length))) return;
          const x = delimiter ? row.map[label.b].x1 : label.x1;
          const left = x + h * .12;
          const right = Math.min(next ? next.x0 - h * .12 : Infinity, x + h * (label.kind === 'phone' ? 18 : 13));
          const cy = center(label);
          cells.push({kind:label.kind, box:cropBounds(image, left, right, cy - h * .87, cy + h * .87),
            h, firstRun:true, anchor:left});
        });
      });
    }
    return cells;
  }

  function readInk(image, cell) {
    const {box, h, firstRun, anchor} = cell;
    if (box.x1 - box.x0 < h * .5 || height(box) < h * .55) return null;
    const crop = cropSource(image, box, 960);
    const {canvas, sx, sy} = crop, w = canvas.width, hh = canvas.height;
    const ink = makeInk(w, hh, canvas);
    canvas.width = canvas.height = 1;
    const runs = inkGroups(ink,w,hh,0,w,0,hh,h/sy).filter(run =>
      height(run) >= h / sy * .38 && run.x1 - run.x0 >= h / sx * .28);
    const run = firstRun ? runs[0] : bounds(runs);
    if (!run || (firstRun && box.x0 + run.x0 * sx > anchor + h * 5) ||
        run.x0 <= 0 || run.x1 >= w || run.y0 <= 0 || run.y1 >= hh) return null;
    return {x0:box.x0 + run.x0 * sx, x1:box.x0 + run.x1 * sx,
      y0:box.y0 + run.y0 * sy, y1:box.y0 + run.y1 * sy};
  }

  function overlapsField(a, b) {
    const intersection = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) *
      Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
    return intersection >= .65 * Math.min((a.x1 - a.x0) * height(a), (b.x1 - b.x0) * height(b));
  }

  function contains(box, ink) {
    return box.x <= ink.x0 && box.y <= ink.y0 && box.x + box.w >= ink.x1 && box.y + box.h >= ink.y1;
  }

  function coveredByMasks(ink, boxes, kind) {
    const nearby = boxes.filter(box => box.kind === kind && box.x < ink.x1 &&
      box.x + box.w > ink.x0 && box.y < ink.y1 && box.y + box.h > ink.y0);
    if (nearby.some(box => contains(box, ink))) return true;
    if (nearby.length < 2) return false;
    const levels = [...new Set([ink.y0, ink.y1, ...nearby.flatMap(box =>
      [Math.max(ink.y0, box.y), Math.min(ink.y1, box.y + box.h)])])].sort((a,b) => a - b);
    nearby.sort((a,b) => a.x - b.x);
    return levels.slice(1).every((bottom, i) => {
      let right = ink.x0;
      for (const box of nearby) {
        if (box.x > right) break;
        if (box.y <= levels[i] && box.y + box.h >= bottom) right = Math.max(right, box.x + box.w);
      }
      return right >= ink.x1;
    });
  }

  async function recover(image, passes, worker, {selected, existing, attempted, signal, progress}) {
    const chosen = selected();
    if (!chosen.size) return {boxes:[], attempts:[], limited:false};
    const pending = [];
    for (const cell of findCells(image, passes)) {
      if (!chosen.has(cell.kind)) continue;
      const ink = readInk(image, cell);
      if (!ink || coveredByMasks(ink, existing(), cell.kind)) continue;
      if (attempted.concat(pending).some(other => other.kind === cell.kind && overlapsField(other.ink, ink))) continue;
      pending.push({...cell, ink});
    }
    const scans = pending.slice(0, Math.max(0, 48 - attempted.length));
    const boxes = [], attempts = [];
    let done = 0;
    for (const cell of scans) {
      signal.throwIfAborted();
      if (!selected().has(cell.kind)) continue;
      const {ink, box, h} = cell;
      const pad = Math.max(2, h * .14);
      const limit = cropBounds(image, Math.max(box.x0, ink.x0 - pad), Math.min(box.x1, ink.x1 + pad),
        Math.max(box.y0, ink.y0 - pad), Math.min(box.y1, ink.y1 + pad));
      const crop = cropSource(image, limit, 1100, Math.min(3, 55 / h), 12);
      try {
        progress(done, scans.length);
        await worker.setParameters({preserve_interword_spaces:'1', tessedit_pageseg_mode:'7',
          tessedit_char_whitelist:'', user_defined_dpi:'300'});
        const {data} = await worker.recognize(crop.canvas, {}, {blocks:true});
        signal.throwIfAborted();
        const lines = data?.lines?.length ? data.lines :
          (data?.blocks || []).flatMap(block => (block.paragraphs || []).flatMap(paragraph => paragraph.lines || []));
        const reread = bounds(lines.flatMap(line => fromToken(line, crop)));
        const reliable = Boolean(reread && contains({x:reread.x0-pad, y:reread.y0-pad,
          w:reread.x1-reread.x0+2*pad, h:height(reread)+2*pad}, ink) &&
          (data.confidence ?? 0) >= 55 && validCellText(cell.kind, data.text || lines.map(line=>line.text).join('')));
        boxes.push({kind:cell.kind, x:limit.x0, y:limit.y0, w:limit.x1 - limit.x0, h:height(limit),
          needsReview: !reliable});
        attempts.push({kind:cell.kind, ink});
        progress(++done, scans.length);
      } finally {
        crop.canvas.width = crop.canvas.height = 1;
      }
    }
    return {boxes, attempts, limited: pending.length > scans.length};
  }

  globalThis.PrivacyPhotoFields={propose, recover};
})();
