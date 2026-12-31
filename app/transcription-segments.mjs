// Lightweight speech/pause detector for 24 kHz mono PCM16.
// Whisper is still a batch model: send complete phrases, not overlapping windows.
// 50 ms frames, 300 ms pre-roll, 700 ms pause, 3 s minimum / 12 s maximum.
const FRAME_BYTES=24000*2/20;
const PRE=6,PAUSE=14,MIN=60,SOFT_MAX=180,SHORT_PAUSE=4,MAX=240,MIN_VOICE=3;
const VOICE_RMS=220;
export const MAX_BATCH_BYTES=24000*2*24;

function voiced(frame){
  let sum=0,count=0;
  for(let i=0;i+1<frame.length;i+=2){const x=frame.readInt16LE(i);sum+=x*x;count++;}
  return count>0&&sum/count>=VOICE_RMS*VOICE_RMS;
}
export function createPcmSegmenter(emit){
  let remainder=Buffer.alloc(0),pre=[],frames=[],speech=0,silence=0;
  function flush(final=false){
    if(speech>=(final?1:MIN_VOICE)){
      // Keep a little trailing silence but skip long quiet tails.
      const end=frames.length-Math.max(0,silence-PRE);
      emit(Buffer.concat(frames.slice(0,end)));
    }
    frames=[];pre=[];speech=0;silence=0;
  }
  function frame(data){
    if(!frames.length){
      pre.push(data);if(pre.length>PRE)pre.shift();
      if(voiced(data)){frames=pre;pre=[];speech=1;silence=0;}
      return;
    }
    frames.push(data);
    if(voiced(data)){speech++;silence=0;}else silence++;
    // If speech is continuous, bound latency at 12 seconds.
    if(frames.length>=MAX||frames.length>=MIN&&silence>=PAUSE||frames.length>=SOFT_MAX&&silence>=SHORT_PAUSE)flush();
  }
  function append(pcm){
    const data=remainder.length?Buffer.concat([remainder,pcm]):pcm;
    let offset=0;
    for(;offset+FRAME_BYTES<=data.length;offset+=FRAME_BYTES)frame(data.subarray(offset,offset+FRAME_BYTES));
    remainder=Buffer.from(data.subarray(offset));
  }
  function finish(){
    if(remainder.length)frame(remainder);
    remainder=Buffer.alloc(0);
    if(frames.length)flush(true);
    pre=[];
  }
  function clear(){remainder=Buffer.alloc(0);pre=[];frames=[];speech=0;silence=0;}
  return {append,finish,clear};
}
