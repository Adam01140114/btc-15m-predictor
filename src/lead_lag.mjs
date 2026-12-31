// Does the ask drift because the model is early, or just because a cheap ask reverts?
//
// fill_realism.mjs shows the favoured side's ask rising ~2c in the 15 s after a signal. On its own that proves
// nothing: the signal fires BECAUSE the ask is low, and a low ask drifts up on its own. This matches the control
// to the signal's ask-band mix and compares like with like.
//
//   node src/lead_lag.mjs
//
// Dec 31, 2026 at w+240s: favoured sides +1.59c, equally cheap sides the model does NOT favour -0.40c,
// difference 1.99c, 95% CI 1.00 to 2.98, z=3.93. The book is not worse at the arithmetic - it is 15-30 s late.
// This is the measurement the entry zone in src/live_signal.mjs rests on.
import { loadRecording } from './live_replay_core.mjs';
import { takerFee } from '../web/core.js';
const NORM=(z)=>{const t=1/(1+0.2316419*Math.abs(z)),d=0.3989423*Math.exp(-z*z/2);
 const p=d*t*(0.3193815+t*(-0.3565638+t*(1.781478+t*(-1.821256+t*1.330274))));return z>0?1-p:p;};
const {secs,settled}=await loadRecording();
const px=new Map(); for(const [s,b] of secs){const p=b.c??b.bid??null; if(p) px.set(s,p);}
const span=(f,t)=>{let n=0,s=0;for(let x=f;x<t;x++){const p=px.get(x);if(p){s+=p;n++;}}return{sum:s,n,mean:n?s/n:null};};
const windows=[];
for(const [w,rec] of settled){
  const open=span(w-60,w); if(open.n<45) continue;
  let prev=null,ss=0,nn=0;
  for(let t=w-3600;t<w;t++){const p=px.get(t);if(!p)continue;if(prev){const lr=Math.log(p/prev);ss+=lr*lr;nn++;}prev=p;}
  if(nn<1500) continue;
  const close=span(w+840,w+900); if(close.n<45) continue;
  windows.push({w,rec,up:rec.up,openRef:open.mean,sig:Math.sqrt(ss/nn)});
}
function probUp(win,x){
  const now=px.get(win.w+x); if(!now) return null;
  const seen=x>840?span(win.w+840,win.w+x):{sum:0,n:0};
  const left=60-seen.n; if(left<=0) return seen.sum/seen.n>=win.openRef?1:0;
  const need=(60*win.openRef-seen.sum)/left;
  const sd=now*win.sig*Math.sqrt(Math.max(0,840-x)+Math.max(1,left)/3);
  return 1-NORM((need-now)/(sd||1e-9));
}
const mean=(a)=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
const sd=(a)=>{const m=mean(a);return a.length>1?Math.sqrt(a.reduce((s,v)=>s+(v-m)**2,0)/(a.length-1)):null;};
const X=240, MARGIN=0.04;
const groups={signal:[],control:[]};
const askBandOf=(a)=>Math.round(a*20)/20;
const sigAsks=[];
// pass 1: collect qualifying asks so the control can be matched on ask level
for(const win of windows){
  const p=probUp(win,X); if(p===null) continue;
  const at=(win.w+X)*1000; const st={U:null,D:null};
  for(const row of win.rec.book){ if(row[0]>at) break; st[row[1]]=row; }
  if(!st.U||!st.D) continue;
  const up=p>=0.5, side=up?st.U:st.D, ask=side[3];
  if(!(ask>0&&ask<1)||side[5]<=0) continue;
  const pWin=up?p:1-p;
  if(pWin-(ask+takerFee(ask,0.05))>=MARGIN && side[5]>=10) sigAsks.push(askBandOf(ask));
}
const want=new Map(); for(const b of sigAsks) want.set(b,(want.get(b)||0)+1);
// pass 2: forward drift for signals, and for same-ask-band moments the model does NOT favour
const fwd=(win,key,at,ask,dt)=>{
  const at2=at+dt*1000; let r2=null;
  for(const row of win.rec.book){ if(row[0]>at2) break; if(row[1]===key) r2=row; }
  if(!r2||!(r2[3]>0&&r2[3]<1)||r2[5]<=0) return null;
  return r2[3]-ask;
};
for(const win of windows){
  const p=probUp(win,X); if(p===null) continue;
  const at=(win.w+X)*1000; const st={U:null,D:null};
  for(const row of win.rec.book){ if(row[0]>at) break; st[row[1]]=row; }
  if(!st.U||!st.D) continue;
  for(const key of ['U','D']){
    const side=st[key], ask=side[3];
    if(!(ask>0&&ask<1)||side[5]<10) continue;
    const pWin=key==='U'?p:1-p;
    const edge=pWin-(ask+takerFee(ask,0.05));
    const band=askBandOf(ask);
    const d15=fwd(win,key,at,ask,15);
    if(d15===null) continue;
    if(edge>=MARGIN) groups.signal.push({band,d15});
    else if(edge<0 && want.has(band)) groups.control.push({band,d15});
  }
}
// match the control to the signal's ask-band mix so neither group is simply cheaper than the other
const byBand=new Map();
for(const r of groups.control){ if(!byBand.has(r.band)) byBand.set(r.band,[]); byBand.get(r.band).push(r.d15); }
const matched=[];
for(const [band,n] of want){ const pool=byBand.get(band)||[];
  for(let i=0;i<Math.min(n,pool.length);i++) matched.push(pool[i]); }
const s=groups.signal.map(r=>r.d15);
const se=(a)=>sd(a)/Math.sqrt(a.length);
console.log(`\nt=w+${X}s, 15-second forward move of the ask, in cents\n`);
console.log(`  model favours the side (the signal):   n=${s.length}   mean ${(100*mean(s)).toFixed(2)}c  +/- ${(100*1.96*se(s)).toFixed(2)}`);
console.log(`  same ask levels, model does NOT favour: n=${matched.length}   mean ${(100*mean(matched)).toFixed(2)}c  +/- ${(100*1.96*se(matched)).toFixed(2)}`);
const diff=mean(s)-mean(matched);
const dse=Math.sqrt(se(s)**2+se(matched)**2);
console.log(`\n  difference: ${(100*diff).toFixed(2)}c   95% CI ${(100*(diff-1.96*dse)).toFixed(2)} to ${(100*(diff+1.96*dse)).toFixed(2)}   z=${(diff/dse).toFixed(2)}`);
console.log(diff-1.96*dse>0
  ? '\n  -> The drift is NOT just a cheap ask reverting: the model-favoured side rises significantly more.'
  : '\n  -> Cannot separate the signal from ordinary mean reversion in the ask.');
