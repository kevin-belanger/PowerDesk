// 24 kHz mono PCM16, sent in ~100 ms frames. Input may have a different hardware sample rate.
class PowerPilotAudioCapture extends AudioWorkletProcessor {
  constructor(){
    super();this.frame=new Int16Array(2400);this.offset=0;this.phase=0;this.sum=0;this.weight=0;this.recording=true;
    this.port.onmessage=({data})=>{if(data==='flush'){this.recording=false;this.flush();this.port.postMessage('flushed');}};
  }
  flush(){
    if(!this.offset)return;
    const data=this.frame.slice(0,this.offset);this.port.postMessage(data.buffer,[data.buffer]);this.offset=0;
  }
  sample(value){
    this.frame[this.offset++]=Math.round(Math.max(-1,Math.min(1,value))* (value<0?32768:32767));
    if(this.offset===this.frame.length)this.flush();
  }
  process(inputs){
    if(!this.recording)return true;
    const ch=inputs[0]?.[0];if(!ch)return true;
    const step=24000/sampleRate;
    for(const x of ch){
      let left=step;
      while(left>0.000001){
        const part=Math.min(left,1-this.phase);
        this.sum+=x*part;this.weight+=part;this.phase+=part;left-=part;
        if(this.phase>=0.999999){this.sample(this.sum/this.weight);this.phase=0;this.sum=0;this.weight=0;}
      }
    }
    return true;
  }
}
registerProcessor('powerpilot-capture',PowerPilotAudioCapture);
