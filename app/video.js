(() => {
  'use strict';
  const el=id=>document.getElementById(id);
  const panel=el('videoWorkspace'), canvas=el('vCanvas'), viewer=el('vViewer');
  const ctx=canvas.getContext('2d'), seek=el('vSeek'), status=el('vStatus');
  const checked=el('vReview');
  let session=null, focusing=false, draft=null;
  const live=s=>s===session;
  const editable=()=>session?.ready && !session.exporting && !!session.current;
  const manualAt=(s,index)=>s.manual.get(index)||[];
  function controls() {
    const s=session, ok=editable(), i=s?.index||0;
    el('vPrev').disabled=!ok||i===0;el('vNext').disabled=!ok||i===s.frames.length-1;
    seek.disabled=!s?.ready||s.exporting;
    el('vManual').disabled=!ok;el('vUndo').disabled=!ok||!s.undo.length;el('vRedo').disabled=!ok||!s.redo.length;
    checked.disabled=!ok;el('vExport').disabled=!ok||!checked.checked;
    el('vKinds').disabled=!!s?.exporting;el('vStyle').disabled=!!s?.exporting;
  }
  function focus(on){
    focusing=on;draft=null;panel.classList.toggle('focused',on);
    document.body.classList.toggle('focus-edit',on);
    el('vManual').textContent=on?'完成手動補框':'放大手動補框';
    canvas.style.cursor=on?'crosshair':'';requestAnimationFrame(fit);
  }
  function fit(){
    if(panel.hidden||canvas.hidden)return;
    const scale=Math.min((viewer.clientWidth-4)/canvas.width,(viewer.clientHeight-4)/canvas.height);
    canvas.style.width=Math.max(1,Math.floor(canvas.width*scale))+'px';
    canvas.style.height=Math.max(1,Math.floor(canvas.height*scale))+'px';
  }
  new ResizeObserver(fit).observe(viewer);
  function boxes(s,i){
    const kinds=new Set(Array.from(el('vKinds').querySelectorAll(':checked'),c=>c.value));
    const frame=s.frames[i];
    return [...frame.auto,...(frame.inferred||[])].filter(b=>kinds.has(b.kind)).concat(manualAt(s,i));
  }
  function paint(c,source,regions){
    c.drawImage(source,0,0);
    for(const region of regions) window.paintPrivacyMask(c,source,region,el('vStyle').value);
  }
  function preview(){
    const s=session;if(!s?.current)return;
    const img=s.current;
    if(canvas.width!==img.width||canvas.height!==img.height){canvas.width=img.width;canvas.height=img.height;}
    canvas.hidden=false;el('vEmpty').hidden=true;
    const regions=boxes(s,s.index);paint(ctx,img,regions);
    if(draft){ctx.strokeStyle='#ffad2b';ctx.lineWidth=Math.max(2,canvas.width/600);ctx.strokeRect(draft.x,draft.y,draft.w,draft.h);}
    seek.value=s.index;
    el('vPosition').textContent='第 '+(s.index+1)+' / '+s.frames.length+' 幀 · '+(s.frames[s.index].t-s.frames[0].t).toFixed(3)+' 秒';
    const added=(s.frames[s.index].inferred||[]).filter(box=>[...el('vKinds').querySelectorAll(':checked')].some(input=>input.value===box.kind)).length;
    el('vCount').textContent=regions.length+' 個遮蔽區（相鄰影格補框 '+added+' · 手動 '+manualAt(s,s.index).length+'）';fit();controls();
  }
  async function show(index){
    const s=session;if(!s?.ready||s.exporting)return;
    index=Math.max(0,Math.min(index,s.frames.length-1));
    const serial=++s.seekId, target=s.frames[index];
    s.current=null;draft=null;controls();
    try{
      const frame=await s.seekSink.getCanvas(target.t+Math.min(.000001,target.d/2));
      if(!live(s)||serial!==s.seekId)return;
      if(!frame||Math.abs(frame.timestamp-target.t)>.000002)throw Error('無法定位到指定影格');
      s.current=frame.canvas;s.index=index;preview();
    }catch(err){if(live(s)&&serial===s.seekId){status.textContent='影格讀取失敗：'+err.message;controls();}}
  }
  function equal(a,b){
    if(!a||a.length!==b.length)return false;
    const x=new Uint32Array(a.buffer,a.byteOffset,a.length/4), y=new Uint32Array(b.buffer,b.byteOffset,b.length/4);
    for(let i=0;i<x.length;i++)if(x[i]!==y[i])return false;
    return true;
  }
  function frameSignature(pixels, width, height) {
    const signature = new Float32Array(16 * 9);
    for (let row = 0; row < 9; row++) for (let col = 0; col < 16; col++) {
      let sum = 0;
      for (const dy of [.25, .75]) for (const dx of [.25, .75]) {
        const i = 4 * (Math.floor((row + dy) * height / 9) * width + Math.floor((col + dx) * width / 16));
        sum += .299 * pixels[i] + .587 * pixels[i + 1] + .114 * pixels[i + 2];
      }
      signature[row * 16 + col] = sum / 4;
    }
    return signature;
  }
  function sameScene(a, b) {
    const distance = a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0) / a.length;
    return distance < 12;
  }
  function aligned(a, b) {
    if (a.kind !== b.kind) return false;
    const w = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    const h = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return w * h >= .55 * Math.max(a.w * a.h, b.w * b.h);
  }
  function fillFrameGap(before, current, after) {
    if (after.t - before.t > .25 || !sameScene(before.signature, current.signature) || !sameScene(current.signature, after.signature)) return;
    const extra = [];
    for (const first of before.auto) {
      const last = after.auto.find(box => aligned(first, box));
      if (!last) continue;
      const x = Math.min(first.x, last.x), y = Math.min(first.y, last.y);
      const w = Math.max(first.x + first.w, last.x + last.w) - x;
      const h = Math.max(first.y + first.h, last.y + last.h) - y;
      const candidate = { ...first, x, y, w, h };
      // Require two original OCR hits. Inferred boxes never seed another frame.
      if (!current.auto.some(box => aligned(candidate, box) && box.x <= x && box.y <= y && box.x + box.w >= x + w && box.y + box.h >= y + h)) extra.push(candidate);
    }
    current.inferred = extra;
  }
  function close(s){
    if(!s)return;
    if(s.worker){s.worker.terminate().catch(()=>{});s.worker=null;}
    s.audioJob?.abort();
    s.input?.dispose();
  }
  async function open(file){
    const old=session;
    const s={frames:[],manual:new Map(),undo:[],redo:[],index:0,seekId:0};
    session=s;close(old);focus(false);checked.checked=false;canvas.hidden=true;el('vEmpty').hidden=false;
    el('vEmpty').textContent='正在讀取影片…';el('vFile').textContent=file.name;s.file=file;
    seek.value=0;seek.max=0;el('vPosition').textContent='讀取中';el('vCount').textContent='';
    status.textContent='正在辨識影片格式…';controls();
    try{
      const m=await import('./vendor/mediabunny.min.mjs');if(!live(s))return;
      s.media=m;s.input=new m.Input({source:new m.BlobSource(file),formats:m.ALL_FORMATS});
      const track=await s.input.getPrimaryVideoTrack();
      if(!track||!await track.canDecode())throw Error('這個影片的視訊編碼無法在目前的瀏覽器解碼。請使用 MP4（H.264）或 WebM（VP8／VP9）。');
      const duration=await track.computeDuration();if(!live(s))return;
      const sink=new m.CanvasSink(track,{poolSize:1});s.seekSink=new m.CanvasSink(track);s.track=track;
      const worker=await PrivacyOCR.worker();if(!live(s)){await worker.terminate();return;}s.worker=worker;
      let previous=null,auto=[],last=-Infinity;
      for await(const frame of sink.canvases()){
        if(!live(s))return;
        if(!Number.isFinite(frame.timestamp)||frame.timestamp<=last)throw Error('影片時間戳異常，無法安全對應遮蔽框。');
        last=frame.timestamp;
        const img=frame.canvas, pixels=img.getContext('2d').getImageData(0,0,img.width,img.height).data;
        status.textContent='正在逐幀辨識：第 '+(s.frames.length+1)+' 幀 · '+frame.timestamp.toFixed(2)+' / '+duration.toFixed(2)+' 秒';
        if(!equal(previous,pixels))auto=(await PrivacyOCR.scan(img,worker,{video:true})).privacyBoxes;
        if(!live(s))return;
        s.frames.push({t:frame.timestamp,d:frame.duration,auto,signature:frameSignature(pixels,img.width,img.height)});previous=pixels;
        const i=s.frames.length-1;
        if(i>=2){fillFrameGap(s.frames[i-2],s.frames[i-1],s.frames[i]);delete s.frames[i-2].signature;}
        if(s.frames.length===1){s.current=img;preview();}
      }
      if(!live(s))return;
      if(!s.frames.length)throw Error('沒有可讀取的影格。');
      for(const frame of s.frames.slice(-2))delete frame.signature;
      s.ready=true;seek.max=s.frames.length-1;
      status.textContent='辨識完成，共 '+s.frames.length+' 幀。可逐幀檢查或放大補框，匯出會保留原本的聲音。';
      await show(0);
    }catch(err){if(live(s)){s.ready=false;s.current=null;canvas.hidden=true;el('vEmpty').hidden=false;el('vEmpty').textContent='影片未完成辨識';status.textContent='處理失敗：'+err.message;close(s);}}
    finally{if(s.worker){await s.worker.terminate();s.worker=null;}if(live(s))controls();}
  }
  async function restoreAudio(session, video) {
    const worker = new Worker('audio-export.js');
    const job = new AbortController();
    session.audioJob = job;
    try {
      return await new Promise((resolve,reject)=>{
        job.signal.onabort=()=>reject(new Error('檔案已更換。'));
        worker.onerror=e=>reject(new Error(e.message || '原音軌封裝模組未能載入。'));
        worker.onmessageerror=()=>reject(new Error('無法讀取封裝結果。'));
        worker.onmessage=({data})=>{
          if(data.error){reject(new Error(data.error));return;}
          resolve({blob:data.blob || new Blob([data.bytes],{type:data.mime}),extension:data.extension,count:data.audioCount});
        };
        worker.postMessage({original:session.file,video,firstFrame:session.frames[0].t});
      });
    } finally {
      worker.terminate();
      session.audioJob=null;
    }
  }
  async function save(){
    const s=session;if(!editable()||!checked.checked)return;
    s.exporting=true;controls();let output;
    try{
      const m=s.media, c=document.createElement('canvas');c.width=canvas.width;c.height=canvas.height;
      const config={width:c.width,height:c.height,bitrate:Math.min(32000000,Math.max(1500000,c.width*c.height*5))};
      let codec=null;
      for(const name of ['vp9','vp8'])if(await m.canEncodeVideo(name,config)){codec=name;break;}
      if(!codec)throw Error('本機未提供 WebM 視訊編碼器。');
      const target=new m.BufferTarget();output=new m.Output({format:new m.WebMOutputFormat(),target});
      const src=new m.CanvasSource(c,{codec,bitrate:config.bitrate});
      output.addVideoTrack(src);await output.start();let i=0;
      const sink=new m.CanvasSink(s.track,{poolSize:1}), context=c.getContext('2d');
      for await(const frame of sink.canvases()){
        const f=s.frames[i];
        if(!live(s)||!f||Math.abs(f.t-frame.timestamp)>.000002)throw Error('影格與辨識記錄不一致，已停止輸出。');
        paint(context,frame.canvas,boxes(s,i));
        const d=i+1<s.frames.length?s.frames[i+1].t-f.t:f.d;
        await src.add(f.t-s.frames[0].t,d);i++;
        status.textContent='正在匯出第 '+i+' / '+s.frames.length+' 幀…';
      }
      if(i!==s.frames.length||!live(s))throw Error('影片未完整輸出。');
      src.close();await output.finalize();if(!live(s))return;
      status.textContent='畫面已遮蔽，正在保留原音軌…';
      const result=await restoreAudio(s,new Blob([target.buffer],{type:'video/webm'}));
      if(!live(s))return;
      const url=URL.createObjectURL(result.blob);
      const a=document.createElement('a');a.href=url;a.download=s.file.name.replace(/\.[^.]*$/,'')+'-privacy.'+result.extension;
      document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
      status.textContent='已匯出 '+i+' 幀。'+(result.count?'已保留 '+result.count+' 條原音軌。':'原檔沒有音軌。');
    }catch(err){if(output?.state==='started')await output.cancel().catch(()=>{});if(live(s))status.textContent='匯出失敗：'+err.message;}
    finally{if(live(s)){s.exporting=false;controls();}}
  }
  function point(e){const r=canvas.getBoundingClientRect();return {x:Math.max(0,Math.min(canvas.width,(e.clientX-r.left)*canvas.width/r.width)),y:Math.max(0,Math.min(canvas.height,(e.clientY-r.top)*canvas.height/r.height))};}
  function extend(e){const p=point(e);draft.x=Math.min(draft.start.x,p.x);draft.y=Math.min(draft.start.y,p.y);draft.w=Math.abs(p.x-draft.start.x);draft.h=Math.abs(p.y-draft.start.y);}
  canvas.onpointerdown=e=>{if(!focusing||!editable())return;const p=point(e);draft={start:p,x:p.x,y:p.y,w:0,h:0};canvas.setPointerCapture(e.pointerId);};
  canvas.onpointermove=e=>{if(!draft)return;extend(e);preview();};
  canvas.onpointercancel=()=>{draft=null;preview();};
  canvas.onpointerup=e=>{if(!draft)return;extend(e);const {x,y,w,h}=draft;draft=null;
    const s=session;if(w>=1&&h>=1){const box={x,y,w,h,kind:'manual'};s.manual.set(s.index,[...manualAt(s,s.index),box]);s.undo.push({i:s.index,box});s.redo=[];checked.checked=false;}preview();};
  function history(redo){const s=session;if(!editable())return;const from=redo?s.redo:s.undo,to=redo?s.undo:s.redo;
    const a=from.pop();if(!a)return;const boxes=manualAt(s,a.i);s.manual.set(a.i,redo?[...boxes,a.box]:boxes.filter(b=>b!==a.box));
    to.push(a);checked.checked=false;if(s.index===a.i)preview();else show(a.i);}
  el('vManual').onclick=()=>focus(!focusing);el('vUndo').onclick=()=>history(false);el('vRedo').onclick=()=>history(true);
  el('vPrev').onclick=()=>show(session.index-1);el('vNext').onclick=()=>show(session.index+1);
  seek.oninput=()=>show(Number(seek.value));checked.onchange=controls;el('vExport').onclick=save;
  el('vKinds').onchange=el('vStyle').onchange=()=>{checked.checked=false;preview();};
  window.addEventListener('keydown',e=>{if(panel.hidden)return;
    if(e.key==='Escape'&&focusing){focus(false);return;}
    if((e.ctrlKey||e.metaKey)&&['y','z'].includes(e.key.toLowerCase())){e.preventDefault();history(e.shiftKey||e.key.toLowerCase()==='y');}
    if(focusing&&editable()&&['ArrowLeft','ArrowRight'].includes(e.key)&&e.target!==seek){e.preventDefault();show(session.index+(e.key==='ArrowLeft'?-1:1));}
  });
  window.VideoPrivacy={open,fit};controls();
})();
