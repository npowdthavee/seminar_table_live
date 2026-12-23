// Seminar Table for Cloudflare Workers.
// Students join with a class code and a name, then tap in and out as they speak.
// Each room is one Durable Object with its own small database, and deletes itself after KEEP_DAYS.
// Add a secret called HOST_PASSWORD in the Cloudflare dashboard so only you can open rooms.
import { DurableObject } from "cloudflare:workers";

const KEEP_DAYS = 7;
const json = (o, status = 200) => Response.json(o, { status, headers: { "cache-control": "no-store" } });
const secret = () => crypto.randomUUID().replaceAll("-", "");
const newCode = () => [...crypto.getRandomValues(new Uint8Array(5))].map((b) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[b % 31]).join("");
const text = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const bad = (status, error) => ({ status, error });

const stop = (r) => { if (r.cur) { r.log.push([r.cur.p, r.cur.at, Math.max(1, Math.round((Date.now() - r.cur.at) / 1000))]); r.cur = null; } };
const start = (r, p) => { r.line = r.line.filter((q) => q !== p); r.cur = { p, at: Date.now() }; };
const next = (r) => { stop(r); if (r.line.length) start(r, r.line[0]); };

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.r = (await ctx.storage.get("room")) ?? null; });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  async save() { await this.ctx.storage.put("room", this.r); this.tell(); }
  async alarm() {
    for (const w of this.ctx.getWebSockets()) w.close(4404, "expired");
    this.r = null; await this.ctx.storage.deleteAll();
  }
  async open(title) {
    if (this.r) return null;
    this.r = { title, host: secret(), people: [], log: [], cur: null, line: [], ended: false };
    await this.ctx.storage.put("room", this.r);
    await this.ctx.storage.setAlarm(Date.now() + KEEP_DAYS * 864e5);
    return { key: this.r.host };
  }
  async peek() { return this.r ? { title: this.r.title } : bad(404, "There is no seminar with that code"); }
  async join(name) {
    const r = this.r, n = text(name, 40), key = secret();
    if (!r) return bad(404, "There is no seminar with that code");
    if (!n) return bad(400, "Type your name");
    if (r.ended) return bad(409, "This seminar has finished");
    const p = r.people.find((p) => p.n.toLowerCase() === n.toLowerCase());
    if (p?.k && !p.x) return bad(409, "Someone has already joined with that name. Add an initial, or ask your instructor to let you back in.");
    if (p) { p.k = key; p.x = false; }
    else if (r.people.length >= 150) return bad(409, "This room is full");
    else r.people.push({ n, k: key });
    await this.save();
    return { key };
  }
  who(key) {
    const r = this.r;
    if (!r || typeof key !== "string" || !key) return null;
    if (key === r.host) return { host: true };
    const i = r.people.findIndex((p) => p.k === key && !p.x);
    return i < 0 ? null : { host: false, i };
  }
  view(w) {
    const r = this.r, o = { now: Date.now(), title: r.title, cur: r.cur, line: r.line, ended: r.ended,
      people: r.people.map((p) => w.host ? { n: p.n, x: !!p.x, free: !p.k } : { n: p.n }) };
    if (w.host) o.log = r.log;
    else { const m = r.log.filter((g) => g[0] === w.i); o.me = w.i; o.my = { t: m.length, d: m.reduce((a, g) => a + g[2], 0) }; }
    return o;
  }
  // Sends one person their own view, or sends them back to the name screen if they no longer have a seat.
  show(ws, key) {
    const w = this.who(key);
    try { ws.send(JSON.stringify(w ? this.view(w) : this.r ? { gone: 403, error: "This link cannot run that seminar" } : { gone: 404, error: "There is no seminar with that code" })); } catch { /* already closed */ }
    return w;
  }
  tell() { for (const ws of this.ctx.getWebSockets()) { const a = ws.deserializeAttachment(); if (a?.key && !this.show(ws, a.key)) ws.serializeAttachment(null); } }

  async fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, data) {
    if (typeof data !== "string" || data.length > 500) return;
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== "object") return;
    if (m.key) { if (this.show(ws, m.key)) ws.serializeAttachment({ key: m.key }); return; }
    const w = this.who(ws.deserializeAttachment()?.key);
    if (!w) return;
    const error = this.act(w, m.act, w.host ? m.i : w.i);
    if (error) ws.send(JSON.stringify({ error })); else await this.save();
  }
  async webSocketClose(ws) { try { ws.close(); } catch { /* already closed */ } }

  act(w, a, i) {
    const r = this.r;
    if (!w.host && a !== "in" && a !== "out") return "Only the instructor can do that";
    if (["in", "out", "now", "free", "hide"].includes(a) && (!Number.isInteger(i) || !r.people[i])) return "That person is not at the table";
    if (a === "in" || a === "now") {
      if (r.ended) return "This seminar has finished";
      if (r.log.length >= 5000) return "This record is full. Open a new room.";
    }
    if (a === "in") { if (r.cur?.p === i || r.line.includes(i)) return; r.cur ? r.line.push(i) : start(r, i); }
    else if (a === "out") { if (r.cur?.p === i) next(r); else r.line = r.line.filter((q) => q !== i); }
    else if (a === "now") { stop(r); start(r, i); }
    else if (a === "undo") { if (r.cur) r.cur = null; else r.log.pop(); }
    else if (a === "end") { stop(r); r.line = []; r.ended = true; }
    else if (a === "reopen") r.ended = false;
    else if (a === "free") r.people[i].k = null;
    else if (a === "hide") { r.people[i].x = true; r.people[i].k = null; if (r.cur?.p === i) next(r); r.line = r.line.filter((q) => q !== i); }
    else return "Unknown action";
  }
}

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    const room = (c) => env.ROOMS.get(env.ROOMS.idFromName(c), { locationHint: "apac" });
    const valid = (c) => /^[A-Z0-9]{5}$/.test(c);
    if (pathname.startsWith("/ws/")) {
      const c = pathname.slice(4).toUpperCase();
      if (req.headers.get("upgrade") !== "websocket" || !valid(c)) return new Response("Not found", { status: 404 });
      return room(c).fetch(req);
    }
    if (pathname.startsWith("/api/")) {
      if (req.method !== "POST") return json({ error: "Not found" }, 404);
      let b; try { b = await req.json(); } catch { b = null; }
      if (!b || typeof b !== "object") return json({ error: "That did not go through. Try again." }, 400);
      const c = text(b.code, 5).toUpperCase(), f = pathname.slice(5);
      if (f === "new") {
        if (env.HOST_PASSWORD && b.pass !== env.HOST_PASSWORD) return json({ error: b.pass ? "That password is not right" : "Enter the instructor password" }, 401);
        const title = text(b.title, 120);
        if (!title) return json({ error: "Add a title" }, 400);
        for (;;) { const code = newCode(), o = await room(code).open(title); if (o) return json({ code, key: o.key }); }
      }
      if (f !== "peek" && f !== "join") return json({ error: "Not found" }, 404);
      if (!valid(c)) return json({ error: "There is no seminar with that code" }, 404);
      const o = f === "peek" ? await room(c).peek() : await room(c).join(b.name);
      return json(o, o.status ?? 200);
    }
    if (pathname === "/favicon.ico") return new Response(null, { status: 204 });
    return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "x-frame-options": "SAMEORIGIN" } });
  },
};

// The page that both students and the instructor see.
const PAGE = `<!DOCTYPE html>
<html lang="en-GB"><head><meta charset="utf-8"><title>Seminar Table</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Figtree:wght@400;600;700&family=Gabarito:wght@600;700&display=swap">
<style>
:root{--deep:#0d4650;--oak:#e9b44c;--hot:#c23f18;--ink:#10282e;--soft:#4c646a;--panel:#e6f0f0;--line:#bcd0d1}
*{box-sizing:border-box;min-width:0}[hidden]{display:none!important}
body{margin:0;background:#fff;color:var(--ink);font:16px/1.5 Figtree,system-ui,sans-serif}
h1,h2,b.n{font-family:Gabarito,Figtree,sans-serif;line-height:1.1;margin:0;overflow-wrap:anywhere}h1{font-size:clamp(28px,5vw,42px)}h2{font-size:21px}p{margin:0}
button{font:600 16px/1.2 Figtree,sans-serif;min-height:44px;padding:9px 16px;border-radius:8px;border:1.5px solid var(--line);background:#fff;color:inherit;cursor:pointer}button.go{background:var(--oak);border-color:var(--oak)}button.dark{background:transparent;color:#fff;border-color:#5d8b93}button:disabled{opacity:.5}
input{font:18px Figtree,sans-serif;width:100%;min-height:50px;padding:10px 14px;border:1.5px solid var(--line);border-radius:8px;background:#fff;color:var(--ink)}
label{display:block;font-weight:600}:focus-visible{outline:3px solid var(--hot);outline-offset:2px}.soft{color:var(--soft);font-size:15px}.err{color:var(--hot);font-weight:600}.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.card{max-width:440px;margin:auto;padding:28px 20px;display:grid;gap:16px}.head{background:var(--deep);color:#fff;padding:36px 20px;text-align:center}.head p{color:#c5dcdf;margin-top:8px}
/* student */
.me{min-height:100dvh;display:flex;flex-direction:column;background:var(--deep);color:#fff;padding:20px;text-align:center;gap:14px}.me h1{font-size:24px}.me p{color:#c5dcdf}
#tap{flex:1;max-height:480px;border:0;border-radius:28px;font:700 clamp(40px,13vw,68px)/1.05 Gabarito,sans-serif;background:var(--oak);color:var(--ink);touch-action:manipulation;user-select:none}#tap.on{background:#c23f18;color:#fff}#tap.wait{background:#fff}#tap small{display:block;font:600 18px/1.35 Figtree,sans-serif;margin-top:12px}
/* host */
.top{background:var(--deep);color:#fff;padding:14px 20px;display:flex;flex-wrap:wrap;gap:10px 20px;align-items:center;justify-content:space-between}.top h1{font-size:clamp(24px,3.5vw,34px)}
.live{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:24px;padding:20px;max-width:1500px;margin:auto;align-items:start}@media(max-width:860px){.live{grid-template-columns:minmax(0,1fr);padding:14px}}
.room{position:relative;aspect-ratio:16/10;max-height:calc(100dvh - 120px);width:100%;background:var(--panel);border-radius:14px}.oval{position:absolute;inset:21% 17%;border-radius:50%;background:var(--oak);display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:0 8%}
.room svg{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}.oval>*{position:relative;z-index:1;background:var(--oak);padding:0 8px;border-radius:8px}.oval b{font-size:clamp(20px,3.4vw,40px)}.oval time{font:700 clamp(24px,4.6vw,54px)/1.1 Gabarito,sans-serif;font-variant-numeric:tabular-nums}
.seat{position:absolute;transform:translate(-50%,-50%);width:104px;min-height:48px;padding:4px;font-size:14px;line-height:1.15;border-color:var(--deep);z-index:2;overflow-wrap:anywhere}.seat small{display:block;font:400 13px Figtree,sans-serif;color:var(--soft)}.seat.new{border-style:dashed;border-color:var(--hot)}.seat.talk{background:var(--hot);border-color:var(--hot);color:#fff}.seat.talk small{color:#fff}.seat.hand{box-shadow:0 0 0 4px var(--oak)}
.room.grid{aspect-ratio:auto;max-height:none;display:grid;grid-template-columns:repeat(auto-fill,minmax(100px,1fr));gap:8px;padding:12px}.grid .oval{position:static;border-radius:12px;grid-column:1/-1;min-height:110px;padding:12px}.grid .seat{position:static;transform:none;width:auto}.grid svg{display:none}
.side{display:grid;gap:16px}.box{background:var(--panel);border-radius:12px;padding:16px;display:grid;gap:10px}.code{font:700 44px/1 Gabarito,sans-serif;letter-spacing:.06em}#qr{background:#fff;border-radius:8px;padding:10px;width:100%;max-width:240px}#qr svg{display:block;width:100%;height:auto}
.bar{display:grid;grid-template-columns:minmax(0,1fr) 34% 42px;gap:8px;align-items:center;font-size:14px}.bar i{height:12px;background:var(--hot);border-radius:2px;display:block}.bar span:last-child{text-align:right;font-variant-numeric:tabular-nums}.ppl button{min-height:36px;padding:4px 9px;font-size:14px}
</style></head><body><main id="app"></main>
<script>
{
const app=document.getElementById('app'),$=q=>document.querySelector(q);
const E=s=>String(s??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const mem={},get=k=>{try{return localStorage.getItem(k)}catch{return mem[k]}},set=(k,v)=>{mem[k]=v;try{v===null?localStorage.removeItem(k):localStorage.setItem(k,v)}catch{}};
const seg=location.pathname.split('/').filter(Boolean),code=(seg[0]||'').toUpperCase(),host=seg[1]==='host';
if(host&&location.hash.startsWith('#k')){set('h-'+code,location.hash.slice(2));history.replaceState(null,'',location.pathname)}
let key=get((host?'h-':'s-')+code),S=null,off=0,stats=false,msg='',lost=0;
const clock=s=>{s=Math.max(0,Math.floor(s));return Math.floor(s/60)+':'+String(s%60).padStart(2,'0')};
async function api(path,body){const r=await fetch('/api/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(r.status===204)return null;const j=await r.json().catch(()=>({error:'The server did not answer. Try again.'}));if(!r.ok){const e=new Error(j.error);e.status=r.status;throw e}return j}
const take=j=>{if(j){off=j.now-Date.now();S=j;draw()}};
let ws,pong=0,retry;
function poll(){clearTimeout(retry);if(ws){ws.onclose=null;ws.close()}
  const w=ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws/'+encodeURIComponent(code));
  const slow=setTimeout(()=>w.close(),8000);
  w.onopen=()=>w.send(JSON.stringify({key}));
  w.onmessage=e=>{if(w!==ws)return;if(e.data==='pong'){pong=0;return}clearTimeout(slow);const j=JSON.parse(e.data);
    if(j.gone){w.onclose=null;w.close();if(j.gone===403&&!host){set('s-'+code,null);key=null;S=null;join()}else gone(j.error);return}
    lost=0;if(j.error){msg=j.error;draw()}else{msg='';take(j)}};
  w.onclose=()=>{clearTimeout(slow);if(w!==ws)return;lost++;draw();clearTimeout(retry);retry=setTimeout(poll,Math.min(8000,400*2**lost)*(.7+Math.random()*.6))}}
function ping(){if(!S||!ws)return;if(ws.readyState!==1){if(ws.readyState>1)poll();return}pong=1;const w=ws;w.send('ping');setTimeout(()=>{if(pong&&w===ws)poll()},5000)}
setInterval(()=>{if(!document.hidden)ping()},60000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)ping()});addEventListener('online',()=>S&&poll());
function act(a,i){if(ws?.readyState===1){msg='';ws.send(JSON.stringify({act:a,i}))}else{msg='Not connected yet. Try again in a moment.';draw()}}
const gone=m=>{app.innerHTML='<div class="head"><h1>'+E(m)+'</h1></div><div class="card"><button class="go" onclick="location.href=\\'/\\'">Go to the start page</button></div>'};

function home(){app.innerHTML='<div class="head"><h1>Seminar Table</h1><p>Tap in when you speak. Tap out when you finish.</p></div><form class="card" id="j"><h2>Join a seminar</h2><label>Class code<input id="c" required maxlength="5" autocapitalize="characters" autocomplete="off" style="text-transform:uppercase"></label><button class="go">Continue</button></form><hr style="border:0;border-top:1.5px solid var(--line);max-width:400px"><form class="card" id="n"><h2>Run a seminar</h2><label>Seminar title<input id="t" required maxlength="120"></label><label id="pl" hidden>Instructor password<input id="p" type="password" autocomplete="current-password"></label><button>Open the room</button><p class="err" id="er" role="alert"></p></form>';
  $('#j').onsubmit=e=>{e.preventDefault();location.href='/'+encodeURIComponent($('#c').value.trim().toUpperCase())};
  $('#n').onsubmit=async e=>{e.preventDefault();try{const r=await api('new',{title:$('#t').value,pass:$('#p').value});set('h-'+r.code,r.key);location.href='/'+r.code+'/host'}catch(x){if(x.status===401)$('#pl').hidden=false;$('#er').textContent=x.message}}}
async function join(){let r;try{r=await api('peek',{code})}catch(e){gone(e.message);return}
  app.innerHTML='<div class="head"><h1>'+E(r.title)+'</h1><p>Your class will see your name. How long and how often you speak is recorded for your instructor.</p></div><form class="card" id="j"><label>Your name<input id="nm" required maxlength="40" autocomplete="name" autofocus></label><button class="go">Join the table</button><p class="err" id="er" role="alert"></p></form>';
  $('#j').onsubmit=async e=>{e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;try{const r=await api('join',{code,name:$('#nm').value});key=r.key;set('s-'+code,key);S=null;poll()}catch(x){$('#er').textContent=x.message;b.disabled=false}}}

function draw(){if(!S)return;host?drawHost():drawMe()}
function drawMe(){const on=S.cur?.p===S.me,q=S.line.indexOf(S.me);
  if(!$('#tap')){app.innerHTML='<div class="me"><h1 id="ti"></h1><p id="who"></p><button id="tap"></button><p id="mine"></p><p id="ms" role="status" style="color:#fff"></p></div>';$('#tap').onclick=()=>{const o=S.cur?.p===S.me||S.line.includes(S.me);act(o?'out':'in')}}
  $('#ti').textContent=S.title;$('#who').textContent=S.ended?'This seminar has finished.':on?'You have the floor':S.cur?S.people[S.cur.p].n+' is speaking':'Nobody is speaking';
  const t=$('#tap');t.className=on?'on':q>=0?'wait':'';t.disabled=S.ended;t.innerHTML=S.ended?'Finished':on?'Tap out<small id="clk"></small>':q>=0?(q?'In line':'You are next')+'<small>'+(q?q+' ahead of you. ':'')+'Tap to leave the line</small>':S.cur?'Tap in<small>Joins the line to speak</small>':'Tap in<small>Starts your turn</small>';
  $('#mine').textContent=S.people[S.me].n+', '+(S.my.t===1?'1 turn':S.my.t+' turns')+', '+clock(S.my.d);
  $('#ms').textContent=lost>1?'Connection lost. Trying again.':msg;tick()}
const xy=(i,n)=>{const a=2*Math.PI*i/n-Math.PI/2;return[50+42*Math.cos(a),50+41*Math.sin(a)]};
function sums(){const o=S.people.map(()=>({t:0,d:0}));for(const[p,,d]of S.log){o[p].t++;o[p].d+=d}return o}
const gini=a=>{const n=a.length,t=a.reduce((x,y)=>x+y,0);if(!n||!t)return null;return[...a].sort((x,y)=>x-y).reduce((x,v,i)=>x+(2*(i+1)-n-1)*v,0)/(n*t)};
function drawHost(){if(!$('#room')){app.innerHTML='<div class="top"><h1 id="ti"></h1><div class="row"><button class="dark" id="b-st"></button><button class="dark" id="b-un">Undo last turn</button><button class="dark" id="b-csv">Copy results</button><button class="dark" id="b-dl">Download CSV</button><button class="dark" id="b-end"></button></div></div><div class="live"><div><p class="err" id="ms" role="status"></p><div id="room" class="room"></div></div><div class="side"><div class="box" id="jn"><h2>Join here</h2><div id="qr"></div><span class="soft" id="url" style="overflow-wrap:anywhere"></span><span class="code"></span></div><div class="box" id="nx"></div><div id="st" class="side"></div></div></div>';
    $('.code').textContent=code;$('#url').textContent=location.host+'/'+code;
    const s=document.createElement('script');s.src='https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js';s.onload=()=>{const q=qrcode(0,'M');q.addData(location.origin+'/'+code);q.make();$('#qr').innerHTML=q.createSvgTag({cellSize:4,margin:0,scalable:true})};s.onerror=()=>$('#qr').hidden=true;document.head.append(s);
    $('#b-st').onclick=()=>{stats=!stats;draw()};$('#b-un').onclick=()=>act('undo');$('#b-end').onclick=()=>act(S.ended?'reopen':'end');
    $('#b-dl').onclick=()=>{const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\\ufeff'+table(',')],{type:'text/csv'}));a.download='Seminar '+code+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)};
    $('#b-csv').onclick=e=>navigator.clipboard.writeText(table('\\t')).then(()=>{e.target.textContent='Copied';setTimeout(()=>e.target.textContent='Copy results',1500)}).catch(()=>{msg='Copying was blocked. Use Download CSV.';draw()});
    app.addEventListener('click',e=>{const b=e.target.closest('[data-a]');if(!b)return;const i=+b.dataset.i;if(b.dataset.a==='seat')act(S.cur?.p===i||S.line.includes(i)?'out':'now',i);else if(b.dataset.a==='link')navigator.clipboard.writeText(location.origin+'/'+code+'/host#k'+key).then(()=>b.textContent='Copied. Keep it private.').catch(()=>{});else act(b.dataset.a,i)});
    addEventListener('resize',draw)}
  const all=S.people.map((p,i)=>i).filter(i=>!S.people[i].x),n=all.length,su=sums(),R=$('#room'),pos=Object.fromEntries(all.map((i,k)=>[i,xy(k,n)]));
  $('#ti').textContent=S.title;$('#b-st').textContent=stats?'Hide talk time':'Show talk time';$('#b-un').disabled=!S.cur&&!S.log.length;$('#b-end').textContent=S.ended?'Reopen':'Finish';
  $('#ms').textContent=lost>1?'Connection lost. Trying again.':msg;
  R.className='room'+(n>22||R.clientWidth<640?' grid':'');
  const pr={};for(let k=1;k<S.log.length;k++){const a=S.log[k-1][0],b=S.log[k][0];if(a!==b&&pos[a]&&pos[b]){const z=Math.min(a,b)+'-'+Math.max(a,b);pr[z]=(pr[z]||0)+1}}
  R.innerHTML='<div class="oval">'+(S.cur?'<b class="n">'+E(S.people[S.cur.p].n)+'</b><time id="clk"></time>':'<b class="n">'+(S.ended?'Seminar finished':!n?'Waiting for people to join':S.log.length?'Who is next?':'Who will start?')+'</b>')+'</div><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">'+Object.entries(pr).map(([z,c])=>{const[a,b]=z.split('-'),p=pos[a],q=pos[b];return '<line x1="'+p[0]+'" y1="'+p[1]+'" x2="'+q[0]+'" y2="'+q[1]+'" stroke="#0d4650" stroke-opacity=".5" stroke-width="'+Math.min(1+c*1.5,9)+'" vector-effect="non-scaling-stroke"/>'}).join('')+'</svg>'+all.map(i=>{const q=S.line.indexOf(i),on=S.cur?.p===i;return '<button class="seat '+(on?'talk ':'')+(!su[i].t&&!on?'new ':'')+(q>=0?'hand':'')+'" style="left:'+pos[i][0]+'%;top:'+pos[i][1]+'%" data-a="seat" data-i="'+i+'">'+E(S.people[i].n)+(on?'<small>Speaking</small>':q>=0?'<small>In line, '+(q+1)+'</small>':'')+'</button>'}).join('');
  $('#nx').innerHTML='<h2>In line</h2>'+(S.line.length?S.line.map((i,k)=>'<span>'+(k+1)+'. '+E(S.people[i].n)+'</span>').join(''):'<span class="soft">Nobody is waiting.</span>')+(S.cur?'<button data-a="out" data-i="'+S.cur.p+'">End this turn</button>':'');
  const quiet=all.filter(i=>!su[i].t&&S.cur?.p!==i),G=gini(all.map(i=>su[i].d)),mx=Math.max(1,...su.map(s=>s.d));
  $('#st').innerHTML=!stats?'':'<div class="box"><h2>'+(n-quiet.length)+' of '+n+' have spoken</h2><span>Talk-time Gini '+(G===null?'not available yet':G.toFixed(2)+', where 0 is even')+'</span>'+(quiet.length?'<span><b>Not heard yet.</b> '+E(quiet.map(i=>S.people[i].n).join(', '))+'</span>':'')+'</div><div class="box" style="gap:4px"><h2 style="margin-bottom:6px">Talk time</h2>'+[...all].sort((a,b)=>su[b].d-su[a].d).map(i=>'<div class="bar"><span>'+E(S.people[i].n)+'</span><div><i style="width:'+su[i].d/mx*100+'%"></i></div><span>'+clock(su[i].d)+'</span></div>').join('')+'</div><div class="box ppl"><h2>Manage people</h2><span class="soft">Use Let back in if someone changes phone or clears their browser. They then rejoin with the same name.</span>'+all.map(i=>'<div><div>'+E(S.people[i].n)+'</div><div class="row" style="gap:6px"><button data-a="free" data-i="'+i+'" '+(S.people[i].free?'disabled':'')+'>'+(S.people[i].free?'Waiting for them':'Let back in')+'</button><button data-a="hide" data-i="'+i+'">Remove</button></div></div>').join('')+'<button data-a="link">Copy instructor link</button></div>';tick()}
const table=d=>{const su=sums(),q=v=>{let s=String(v);if(typeof v==='string'&&/^[=+\\-@\\t]/.test(s))s="'"+s;return d===','?'"'+s.replace(/"/g,'""')+'"':s.replace(/[\\t\\n]/g,' ')};return[['Student','Turns','Seconds'],...S.people.map((p,i)=>[p.n,su[i].t,su[i].d]).filter((r,i)=>!S.people[i].x||r[1])].map(r=>r.map(q).join(d)).join('\\r\\n')};
function tick(){const c=$('#clk');if(c&&S?.cur)c.textContent=clock((Date.now()+off-S.cur.at)/1000)}setInterval(tick,500);
if(!code)home();else if(host){key?poll():gone('This device cannot run that seminar')}else key?poll():join();
}
</script></body></html>
`;
