// Replays load the faces in a short window. Keep a second, longer interval
// for packets that persist across windows. Every triangle still carries its
// exact birth and death frames when it changes during the relevant interval.
const GROUP=16;

function plan(pages,range) {
  const groups=new Map();
  for(const p of pages) {
    if(!groups.has(p.body))groups.set(p.body,{body:p.body,parts:[]});
    const {vertices,indices,first,stop,life}=p;
    // Only copy the immutable geometry to the worker. The playback cursor
    // and WebGL draw indices stay in the browser.
    groups.get(p.body).parts.push({vertices,indices,first,stop,life});
  }
  return {range,groups:Array.from(groups.values())};
}

export function replayPlan(meta,pages,w,previous) {
  const start=w*meta.window;
  const stop=Math.min(start+meta.window,meta.frames);
  const epoch=Math.floor(w/GROUP)*GROUP*meta.window;
  const end=Math.min(epoch+GROUP*meta.window,meta.frames);
  const stable=[],edits=[];
  let always=true;
  for(const p of pages){
    if(p.first<=epoch && p.stop>=end) {
      stable.push(p);
      if(p.life||p.first!==0||p.stop!==meta.frames)always=false;
    }else edits.push(p);
  }
  // Packet identity and the interval both matter. A backward seek can
  // require triangles that were already dead in a later interval.
  const stamp=always?-1:epoch;
  const reuse=previous&&previous.stamp===stamp&&previous.pages.size===stable.length&&
    stable.every(p=>previous.pages.has(p));
  return {
    key:reuse?previous:{stamp,pages:new Set(stable)},
    base:reuse?null:plan(stable,[epoch,end]),
    tail:edits.length?plan(edits,[start,stop]):null,
  };
}
