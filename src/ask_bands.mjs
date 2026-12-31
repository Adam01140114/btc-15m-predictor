// Inside the entry zone, does the edge live at every price, or only at some?
//
// The first live call the tool ever made was a 0.44 near-coinflip and it lost, which raised the obvious question
// - whether the edge belongs to favourites and cheap signals are a leak. It is the other way round.
//
//   node src/ask_bands.mjs
//
// Dec 31, 2026, w+180..360s at margin 0.04, 809 signals: the 0.30-0.55 band is the BEST (+0.1616 a share, profit
// factor 1.96, bootstrap +0.0787 to +0.2725), so cheap signals stay. The band that earns nothing is 0.85-1.00:
// 227 signals, +0.0001 a share, profit factor 1.00, bootstrap -0.058 to +0.049. At a 0.90 ask you stake 90c to
// make 10c, so you need better than 90% to break even and the measured rate is 89.9%. Dropping that band takes
// the rest from +0.0507 to +0.0704 a share and lifts the bootstrap floor from +0.0148 to +0.0252, which is why
// live_signal.mjs will not pay 0.85 or more.
import { loadRecording } from './live_replay_core.mjs';
import { span, priorVol, probUp } from './settlement_core.mjs';
import { takerFee } from '../web/core.js';
const {secs,settled}=await loadRecording();
const px=new Map(); for(const [s,b] of secs){const p=b.c??b.bid??null; if(p) px.set(s,p);}
const windows=[];
for(const [w,rec] of settled){
  const o=span(px,w-60,w); if(o.n<45) continue;
  const v=priorVol(px,w); if(!v) continue;
  const c=span(px,w+840,w+900); if(c.n<45) continue;
  windows.push({w,rec,up:rec.up,openRef:o.mean,sig:v.sig,day:new Date(w*1000).toISOString().slice(0,10)});
}
const MARGIN=0.04, TIMES=[180,240,300,360];
const bands=[[0.30,0.55],[0.55,0.65],[0.65,0.75],[0.75,0.85],[0.85,1.00]];
const acc=bands.map(()=>[]);
for(const win of windows){
  for(const x of TIMES){
    const p=probUp(px,win,x); if(p===null) continue;
    const at=(win.w+x)*1000; const st={U:null,D:null};
    for(const row of win.rec.book){ if(row[0]>at) break; st[row[1]]=row; }
    if(!st.U||!st.D) continue;
    const up=p>=0.5, side=up?st.U:st.D, ask=side[3];
    if(!(ask>0&&ask<1)||side[5]<10) continue;
    const pWin=up?p:1-p, cost=ask+takerFee(ask,0.05);
    if(pWin-cost<MARGIN) continue;
    const i=bands.findIndex(([lo,hi])=>ask>=lo&&ask<hi); if(i<0) continue;
    acc[i].push({pnl:(up===win.up?1:0)-cost, won:up===win.up, day:win.day});
  }
}
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
console.log('entry zone w+180..360s, margin 0.04, every qualifying signal\n');
console.log('  ask band      bets   win%    profit/share   profit factor');
for(let i=0;i<bands.length;i++){
  const a=acc[i]; if(!a.length){ console.log(`  ${bands[i][0].toFixed(2)}-${bands[i][1].toFixed(2)}        0      --        --`); continue; }
  const pn=a.map(r=>r.pnl);
  const gw=pn.filter(v=>v>0).reduce((x,y)=>x+y,0), gl=-pn.filter(v=>v<=0).reduce((x,y)=>x+y,0);
  console.log(`  ${bands[i][0].toFixed(2)}-${bands[i][1].toFixed(2)}     ${String(a.length).padStart(5)}   ${(100*a.filter(r=>r.won).length/a.length).toFixed(1).padStart(5)}   ${(mean(pn)>=0?'+':'')+mean(pn).toFixed(4)}        ${gl>0?(gw/gl).toFixed(2):'inf'}`);
}
function boot(a,n=3000){
  if(a.length<2) return [null,null];
  const byDay=new Map(); for(const r of a){ if(!byDay.has(r.day)) byDay.set(r.day,[]); byDay.get(r.day).push(r.pnl); }
  const days=[...byDay.values()]; if(days.length<2) return [null,null];
  const m=[];
  for(let i=0;i<n;i++){ let s=0,k=0;
    for(let d=0;d<days.length;d++){ const pick=days[(Math.random()*days.length)|0]; for(const v of pick){s+=v;k++;} }
    if(k) m.push(s/k); }
  m.sort((x,y)=>x-y);
  return [m[Math.floor(0.025*m.length)], m[Math.floor(0.975*m.length)]];
}
console.log('\n  95% day-block bootstrap:');
for(let i=0;i<bands.length;i++){
  const [lo,hi]=boot(acc[i]);
  if(lo===null){ console.log(`    ${bands[i][0].toFixed(2)}-${bands[i][1].toFixed(2)}   too few`); continue; }
  console.log(`    ${bands[i][0].toFixed(2)}-${bands[i][1].toFixed(2)}   ${(lo>=0?'+':'')+lo.toFixed(4)} to ${(hi>=0?'+':'')+hi.toFixed(4)}${lo>0?'   above zero':''}`);
}
const kept=acc.slice(0,4).flat(), keptPn=kept.map(r=>r.pnl);
const [klo,khi]=boot(kept);
const km=keptPn.reduce((a,b)=>a+b,0)/keptPn.length;
console.log(`\n  dropping asks at 0.85 and above: ${kept.length} bets, ${(km>=0?'+':'')+km.toFixed(4)}/share, 95% ${(klo>=0?'+':'')+klo.toFixed(4)} to ${(khi>=0?'+':'')+khi.toFixed(4)}`);

const all=acc.flat(); const pn=all.map(r=>r.pnl);
const [alo,ahi]=boot(all);
console.log(`  keeping everything:              ${all.length} bets, ${(pn.reduce((a,b)=>a+b,0)/pn.length>=0?'+':'')+(pn.reduce((a,b)=>a+b,0)/pn.length).toFixed(4)}/share, 95% ${(alo>=0?'+':'')+alo.toFixed(4)} to ${(ahi>=0?'+':'')+ahi.toFixed(4)}`);
console.log(`\n  all           ${String(all.length).padStart(5)}   ${(100*all.filter(r=>r.won).length/all.length).toFixed(1).padStart(5)}   ${(mean(pn)>=0?'+':'')+mean(pn).toFixed(4)}`);
