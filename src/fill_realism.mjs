// Is the price the settlement strategy fills at actually on the book at that instant?
//
// The backtest takes the last book row at or before the decision second. If those rows were sparse it would be
// filling against a quote that no longer exists, and every profitable cell would be an artifact. This reports how
// old that row is, how much is resting behind it, and what the same side's ask does over the next 30 seconds.
//
//   node src/fill_realism.mjs
//
// Dec 31, 2026: median age 0.12 s, p90 0.29 s, worst 4.24 s, 848 shares resting at the median, and the offer was
// never gone a second later in 215 signals - while the ask moved 2c IN THE PREDICTED DIRECTION within 15 s. The
// backtest fills conservatively, and the signal leads the market rather than chasing it.
import { loadRecording } from './live_replay_core.mjs';
import { takerFee } from '../web/core.js';

const NORM = (z) => { const t = 1/(1+0.2316419*Math.abs(z)), d = 0.3989423*Math.exp(-z*z/2);
  const p = d*t*(0.3193815+t*(-0.3565638+t*(1.781478+t*(-1.821256+t*1.330274)))); return z>0?1-p:p; };

const { secs, settled } = await loadRecording();
const px = new Map();
for (const [s,b] of secs) { const p = b.c ?? b.bid ?? null; if (p) px.set(s,p); }
const span = (f,t)=>{let n=0,s=0;for(let x=f;x<t;x++){const p=px.get(x);if(p){s+=p;n++;}}return {sum:s,n,mean:n?s/n:null};};

const windows=[];
for (const [w,rec] of settled) {
  const open=span(w-60,w); if(open.n<45) continue;
  let prev=null,ss=0,nn=0;
  for(let t=w-3600;t<w;t++){const p=px.get(t);if(!p)continue;if(prev){const lr=Math.log(p/prev);ss+=lr*lr;nn++;}prev=p;}
  if(nn<1500) continue;
  const close=span(w+840,w+900); if(close.n<45) continue;
  windows.push({w,rec,up:rec.up,openRef:open.mean,sig:Math.sqrt(ss/nn)});
}
function probUp(win,x){
  const now=px.get(win.w+x); if(!now) return null;
  const seen = x>840?span(win.w+840,win.w+x):{sum:0,n:0};
  const left=60-seen.n; if(left<=0) return seen.sum/seen.n>=win.openRef?1:0;
  const need=(60*win.openRef-seen.sum)/left;
  const sd=now*win.sig*Math.sqrt(Math.max(0,840-x)+Math.max(1,left)/3);
  return 1-NORM((need-now)/(sd||1e-9));
}
const quant=(a,p)=>{const s=[...a].sort((x,y)=>x-y);return s.length?s[Math.min(s.length-1,Math.floor(p*s.length))]:null;};

for (const [X,MARGIN] of [[240,0.04],[240,0.02],[300,0.06]]) {
  const ages=[], fwd={1:[],5:[],15:[],30:[]}, gone={1:0,5:0,15:0,30:0}, sizes=[];
  let n=0;
  for (const win of windows) {
    const p=probUp(win,X); if(p===null) continue;
    const at=(win.w+X)*1000;
    const st={U:null,D:null};
    for(const row of win.rec.book){ if(row[0]>at) break; st[row[1]]=row; }
    if(!st.U||!st.D) continue;
    const up=p>=0.5, side=up?st.U:st.D;
    const ask=side[3], size=side[5];
    if(!(ask>0&&ask<1)||size<=0) continue;
    const pWin=up?p:1-p;
    if(pWin-(ask+takerFee(ask,0.05))<MARGIN) continue;
    if(size<10) continue;
    n++;
    ages.push((at-side[0])/1000);
    sizes.push(size);
    const key=up?'U':'D';
    for(const dt of [1,5,15,30]){
      const at2=at+dt*1000; let r2=null;
      for(const row of win.rec.book){ if(row[0]>at2) break; if(row[1]===key) r2=row; }
      if(!r2){ gone[dt]++; continue; }
      if(!(r2[3]>0&&r2[3]<1)||r2[5]<=0){ gone[dt]++; continue; }
      fwd[dt].push(r2[3]-ask);
    }
  }
  console.log(`\n=== t=w+${X}s margin ${MARGIN} : ${n} qualifying signals ===`);
  console.log(`  age of the book row filled against (seconds):  p50 ${quant(ages,0.5)?.toFixed(2)}  p90 ${quant(ages,0.9)?.toFixed(2)}  p99 ${quant(ages,0.99)?.toFixed(2)}  max ${Math.max(...ages).toFixed(2)}`);
  console.log(`  resting size on that side:                     p10 ${quant(sizes,0.1)}  p50 ${quant(sizes,0.5)}`);
  console.log(`  how the SAME side's ask moves after the signal (+ = it got more expensive, i.e. you were late):`);
  for(const dt of [1,5,15,30]){
    const a=fwd[dt]; const m=a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
    console.log(`    +${String(dt).padStart(2)}s  mean ${m===null?'  --  ':(m>=0?'+':'')+m.toFixed(4)}   median ${quant(a,0.5)===null?' -- ':(quant(a,0.5)>=0?'+':'')+quant(a,0.5).toFixed(4)}   (offer gone in ${gone[dt]} of ${n})`);
  }
}
