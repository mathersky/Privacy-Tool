'use strict';
// Original media and the rendered video are mounted read-only inside the worker.
importScripts('vendor/ffmpeg-core.js');

self.onmessage = async event => {
  try {
    const {original, video, firstFrame} = event.data;
    const wasmURL = new URL('vendor/ffmpeg-core.wasm', self.location.href).href;
    const core = await createFFmpegCore({mainScriptUrlOrBlob: '#' + btoa(JSON.stringify({wasmURL}))});
    const fs = core.FS;
    fs.mkdir('/in');
    fs.mount(fs.filesystems.WORKERFS, {blobs:[
      {name:'source',data:original}, {name:'redacted.webm',data:video}
    ]}, '/in');

    function inspect(path) {
      core.reset();
      // This build's ffprobe wrapper returns -1 even after a successful
      // probe. Require a fresh, parseable result and stream table.
      core.ffprobe('-v','error','-protocol_whitelist','file,pipe','-count_packets','-show_entries',
        'stream=codec_type,codec_name,sample_rate,channels,start_time,nb_read_packets:format=format_name','-of','json','-o','/probe.json',path);
      if(!fs.analyzePath('/probe.json').exists)throw Error('無法確認音軌資訊。');
      const info=JSON.parse(fs.readFile('/probe.json',{encoding:'utf8'}));
      fs.unlink('/probe.json');
      if(!info.format?.format_name || !Array.isArray(info.streams) || !info.streams.some(s=>s.codec_type==='video'))throw Error('讀取音軌資料失敗。');
      return {format:info.format.format_name, audio:info.streams.filter(s=>s.codec_type==='audio'),
        videoStart:Number(info.streams.find(s=>s.codec_type==='video')?.start_time)};
    }
    const input=inspect('/in/source');
    if(!input.audio.length){
      self.postMessage({blob:video,extension:'webm',audioCount:0});return;
    }
    // Use the input container family first to preserve codec delay, priming and padding.
    const isIso=input.format.split(',').includes('mov');
    const choices=isIso ? ['mp4','mov','mkv'] :
      (/\.webm$/i.test(original.name) ? ['webm','mkv'] : ['mkv']);
    const mimes={mp4:'video/mp4',mov:'video/quicktime',mkv:'video/x-matroska',webm:'video/webm'};
    for(const extension of choices){
      const path='/output.'+extension;
      const corrections=input.audio.map(()=>0);
      let ready=false;
      for(let pass=0;pass<2;pass++){
        core.reset();
        const sourceArgs=[], maps=['-map','0:v:0'];
        // Use one input for tracks that need the same timestamp adjustment.
        const offsets=[...new Set(corrections)];
        for(const seconds of offsets)sourceArgs.push('-itsoffset',seconds.toFixed(6),'-protocol_whitelist','file,pipe','-i','/in/source');
        corrections.forEach((seconds,i)=>maps.push('-map',(offsets.indexOf(seconds)+1)+':a:'+i));
        const ret=core.exec('-v','error','-xerror','-copyts','-itsoffset',firstFrame.toFixed(6),
          '-protocol_whitelist','file,pipe','-i','/in/redacted.webm',...sourceArgs,...maps,'-c','copy','-map_metadata','-1','-map_chapters','-1',
          '-avoid_negative_ts','disabled',path);
        if(ret!==0){if(fs.analyzePath(path).exists)fs.unlink(path);break;}
        const output=inspect(path);
        if(input.audio.length!==output.audio.length || input.audio.some((s,i)=>
          ['codec_name','sample_rate','channels','nb_read_packets'].some(k=>s[k]!==output.audio[i][k]))) {
          fs.unlink(path);break;
        }
        input.audio.forEach((s,i)=>{
          const difference=(Number(s.start_time)-firstFrame)-(Number(output.audio[i].start_time)-output.videoStart);
          corrections[i]=Number.isFinite(difference)?difference:0;
        });
        if(corrections.every(d=>Math.abs(d)<=.0011)){ready=true;break;}
        fs.unlink(path);
      }
      if(!ready)continue;
      const bytes=fs.readFile(path);
      self.postMessage({bytes:bytes.buffer,extension,mime:mimes[extension],audioCount:input.audio.length},[bytes.buffer]);
      return;
    }
    throw Error('無法完整保留原音軌，請保留原始影片。');
  }catch(error){self.postMessage({error:error.message || '本機影片封裝失敗。'});}
};
