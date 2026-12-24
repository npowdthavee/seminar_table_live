// Seminar Table for Cloudflare Workers.
// Students join with a class code and a name, then tap in and out as they speak.
// Each room is one Durable Object with its own small database, and deletes itself after KEEP_DAYS.
// Add a secret called HOST_PASSWORD in the Cloudflare dashboard so only you can open rooms.
import { DurableObject } from "cloudflare:workers";

const KEEP_DAYS = 365;
const json = (o, status = 200) => Response.json(o, { status, headers: { "cache-control": "no-store" } });
const secret = () => crypto.randomUUID().replaceAll("-", "");
const newCode = () => [...crypto.getRandomValues(new Uint8Array(5))].map((b) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[b % 31]).join("");
const text = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
// Questions arrive as one block of text, one per line. Numbers and bullets pasted with them are dropped, as the page adds its own.
const lines = (s) => String(s ?? "").split(/[\r\n]+/).map((q) => text(q, 1e4).replace(/^(\d{1,2}[.)]|[•·*–-])\s+/, "")).filter(Boolean);
const bad = (status, error) => ({ status, error });

// A finished turn is [person, start time, seconds, 1 if the instructor marked it as a good point].
const stop = (r) => { if (r.cur) { r.log.push([r.cur.p, r.cur.at, Math.max(1, Math.round((Date.now() - r.cur.at) / 1000)), r.cur.g ? 1 : 0]); r.cur = null; } };
const start = (r, p) => { r.line = r.line.filter((q) => q !== p); r.cur = { p, at: Date.now() }; };
const next = (r) => { stop(r); if (r.line.length) start(r, r.line[0]); };

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.r = (await ctx.storage.get("room")) ?? null; });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  async save() { await this.ctx.storage.put("room", this.r); this.tell(); }
  async alarm() { await this.wipe(); }
  async wipe() {
    for (const w of this.ctx.getWebSockets()) w.close(4404, "expired");
    this.r = null; await this.ctx.storage.deleteAll();
  }
  async open(title, qs = []) {
    if (this.r) return null;
    this.r = { title, qs, ask: null, host: secret(), people: [], log: [], cur: null, line: [], ended: false, opened: Date.now() };
    await this.ctx.storage.put("room", this.r);
    await this.ctx.storage.setAlarm(Date.now() + KEEP_DAYS * 864e5);
    return { key: this.r.host };
  }
  // For the list of past classes. Both return null once the room has deleted itself.
  async brief() { const r = this.r; return r && { title: r.title, key: r.host, opened: r.opened, ended: r.ended, people: r.people.filter((p) => !p.x).length, turns: r.log.length }; }
  async results() { return this.r && this.view({ host: true }); }
  // One extra object, named "past", holds no room of its own. It only remembers the codes of the rooms that were opened.
  async remember(code) { await this.ctx.storage.put("code:" + code, 1); }
  async forget(codes) { for (const c of codes) await this.ctx.storage.delete("code:" + c); }
  async codes() { return [...(await this.ctx.storage.list({ prefix: "code:" })).keys()].map((k) => k.slice(5)); }

  // The same object keeps the seminars prepared in advance, until the instructor deletes them. One can be opened for several classes.
  async prepare(id, o) { await this.ctx.storage.put("prep:" + id, o); }
  async unprepare(id) { await this.ctx.storage.delete("prep:" + id); }
  async prepared(id) { return (await this.ctx.storage.get("prep:" + id)) ?? null; }
  async plans() { return [...(await this.ctx.storage.list({ prefix: "prep:" }))].map(([k, o]) => ({ id: k.slice(5), ...o })).sort((a, b) => b.at - a.at); }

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
    const r = this.r, o = { now: Date.now(), title: r.title, cur: r.cur && { p: r.cur.p, at: r.cur.at }, line: r.line, ended: r.ended,
      people: r.people.map((p) => w.host ? { n: p.n, x: !!p.x, free: !p.k } : { n: p.n }) };
    if (w.host) { o.log = r.log; o.cur = r.cur; o.opened = r.opened; o.qs = r.qs ?? []; o.ask = r.ask ?? null; } // only the instructor's screen gets good points and questions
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
    else if (a === "good") { // i is the turn's start time, so a late tap can't land on the next speaker
      const g = r.log.findLast((g) => g[1] === i);
      if (r.cur?.at === i) r.cur.g = !r.cur.g; else if (g) g[3] = g[3] ? 0 : 1; else return "That turn is no longer in the record";
    }
    else if (a === "ask") { if (!r.qs?.[i]) return "That question is not on the list"; r.ask = r.ask === i ? null : i; }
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
        const plan = b.plan && env.HOST_PASSWORD ? await room("past").prepared(String(b.plan)) : null;
        if (b.plan && !plan) return json({ error: "That seminar is no longer saved" }, 404);
        const title = plan?.title ?? text(b.title, 120);
        if (!title) return json({ error: "Add a title" }, 400);
        for (;;) { const code = newCode(), o = await room(code).open(title, plan?.qs); if (o) { await room("past").remember(code); return json({ code, key: o.key }); } }
      }
      if (["past", "results", "delete", "plans", "prepare", "unprepare"].includes(f)) {
        // These show every class at once, so unlike opening a room they stay shut until a password is set.
        if (!env.HOST_PASSWORD) return json({ error: "Add HOST_PASSWORD in Cloudflare to use this page" }, 403);
        if (b.pass !== env.HOST_PASSWORD) return json({ error: "That password is not right" }, 401);
        if (f === "prepare") {
          const title = text(b.title, 120), qs = lines(b.qs);
          if (!title) return json({ error: "Add a title" }, 400);
          if (!qs.length) return json({ error: "Add at least one question" }, 400);
          if (qs.length > 20) return json({ error: "That is " + qs.length + " questions. The most is 20, one on each line." }, 400);
          const long = qs.findIndex((q) => q.length > 400);
          if (long >= 0) return json({ error: "Question " + (long + 1) + " is too long to show. Keep each one under 400 characters." }, 400);
          await room("past").prepare(/^[0-9a-f]{32}$/.test(b.id) ? b.id : secret(), { title, qs, at: Date.now() });
        }
        if (f === "unprepare") await room("past").unprepare(String(b.id));
        if (["plans", "prepare", "unprepare"].includes(f)) return json({ plans: await room("past").plans() });
        if (f === "past") {
          const codes = await room("past").codes(), all = await Promise.all(codes.map(async (code) => ({ code, ...(await room(code).brief()) })));
          const lost = all.filter((o) => !o.key).map((o) => o.code);
          if (lost.length) await room("past").forget(lost);
          return json({ classes: all.filter((o) => o.key).sort((a, b) => b.opened - a.opened) });
        }
        if (!valid(c)) return json({ error: "That class is no longer saved" }, 404);
        if (f === "delete") { await room(c).wipe(); await room("past").forget([c]); return json({}); }
        const o = await room(c).results();
        return o ? json(o) : json({ error: "That class is no longer saved" }, 404);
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
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#ffffff"><meta name="robots" content="noindex">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fredoka:wght@400;500;600;700&display=swap">
<style>
:root{--sun:#ddd2f8;--blend:linear-gradient(120deg,#ffe2d3,#fcdbe8 35%,#e5dcfa 68%,#d5e9fc);--web:#cbbdee;--ink:#3b3658;--soft:#69648a;--hot:#b3261e;--tint:#f6f3fc;--line:#ddd7ec}
*{box-sizing:border-box;min-width:0}[hidden]{display:none!important}
body{margin:0;min-height:100dvh;background:#fff;color:var(--ink);font:400 17px/1.45 Fredoka,system-ui,sans-serif}
h1,h2{font-weight:600;line-height:1.1;margin:0;overflow-wrap:anywhere}h1{font-size:clamp(28px,5vw,42px)}h2{font-size:26px}p{margin:0}svg{display:block}
button{font:500 17px/1.2 Fredoka,system-ui,sans-serif;min-height:44px;padding:10px 18px;border-radius:99px;border:0;background:var(--tint);color:inherit;cursor:pointer}button.go{background:var(--sun)}button:disabled{opacity:.5;cursor:default}
input,textarea{font:18px Fredoka,system-ui,sans-serif;width:100%;min-height:52px;margin-top:6px;padding:10px 16px;border:2px solid var(--line);border-radius:16px;background:#fff;color:var(--ink)}
textarea{display:block;min-height:190px;line-height:1.4;resize:vertical}label{display:block;font-weight:500}:focus-visible{outline:3px solid var(--ink);outline-offset:3px}.soft{color:var(--soft);font-size:16px}.err{color:var(--hot);font-weight:500}.err:empty{display:none}.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
/* start and join */
.head{padding:clamp(28px,7vh,72px) 20px 28px;text-align:center;max-width:640px;margin:auto}.head p{margin-top:10px;font-size:19px}.faces{display:flex;justify-content:center;margin-bottom:20px}.faces svg{margin:0 -5px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:18px;max-width:820px;margin:auto;padding:0 16px 40px;align-items:start}.cards.one{max-width:440px}
.card{background:var(--tint);border-radius:28px;padding:24px;display:grid;gap:16px}.card .plain{background:#fff}
.past{max-width:820px;margin:auto;padding:0 16px 40px;display:grid;gap:12px}.past .card{grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:12px 20px;padding:18px 24px}.past h2{font-size:22px}.past button,.past a{background:#fff}.past button.go{background:var(--sun)}.past a,a.plain{font-weight:500;line-height:1.2;color:inherit;text-decoration:none;min-height:44px;padding:12px 18px;border-radius:99px;text-align:center}a.plain{background:#fff}@media(max-width:640px){.past .card{grid-template-columns:minmax(0,1fr)}}
/* student */
.me{min-height:100dvh;display:flex;flex-direction:column;align-items:center;padding:28px 20px max(24px,env(safe-area-inset-bottom));text-align:center;gap:6px;position:relative;overflow:hidden}.me h1{font-size:26px}.me>p{font-size:19px}.me>*{position:relative}
#tap{flex:1;width:100%;min-height:330px;padding:12px;border-radius:32px;background:none;display:grid;place-content:center;justify-items:center;font-weight:600;font-size:clamp(48px,16vw,66px);line-height:1;touch-action:manipulation;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent}.me:not(.on) #tap{background:var(--blend);margin:14px 0}.me.wait #tap,.me.done #tap{background:var(--tint)}#tap:disabled{opacity:1}#tap:active svg{transform:scale(.94)}#tap:focus-visible{outline-color:currentColor;outline-offset:-4px}
#tap svg{width:min(200px,28vh);height:auto;margin-bottom:22px;transition:transform .12s}#tap .pet{width:min(200px,28vh);margin-bottom:22px}#tap .pet svg{width:100%;margin:0}#tap .pet .dog{position:absolute;left:74%;bottom:-12px;width:60%;border-radius:0;box-shadow:none}#tap small{font-weight:400;font-size:21px;line-height:1.3;margin-top:10px}#tap time{font-size:clamp(68px,22vw,88px);font-variant-numeric:tabular-nums}#tap .out{font-size:46px;margin-top:4px}
.on #tap svg{border-radius:50%;box-shadow:0 0 0 8px #fff}.ring{display:none;position:absolute!important;left:50%;top:44%;width:300px;height:300px;margin:-150px;border-radius:50%;background:#fff;opacity:.28}.on .ring{display:block;animation:ring 3s ease-in-out infinite alternate}.on .ring+.ring{animation-delay:-1.5s;width:460px;height:460px;margin:-230px}@keyframes ring{to{transform:scale(1.3)}}
#mine{background:var(--tint);border-radius:99px;padding:10px 22px;font-weight:500;font-size:18px;overflow-wrap:anywhere}.on #mine{background:#fff}#ms:not(:empty){font-weight:500;margin-top:6px}
/* host */
.top{padding:20px 28px 0;display:flex;flex-wrap:wrap;gap:10px 24px;align-items:center;justify-content:space-between}.top h1{font-size:clamp(26px,3vw,40px)}
.live{display:grid;grid-template-columns:minmax(0,1fr) 312px;gap:24px;padding:14px 28px 24px;max-width:1800px;margin:auto;align-items:start}
.room{position:relative;height:clamp(460px,100dvh - 112px,1000px)}.room>svg{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.mid{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);text-align:center;font-size:44px;font-weight:600;line-height:1;pointer-events:none;overflow-wrap:anywhere;text-wrap:balance}.mid time{display:block;font-size:.84em;font-weight:500;font-variant-numeric:tabular-nums;margin-top:.1em}
.seat{position:absolute;width:138px;margin-left:-69px;padding:0;min-height:0;background:none;border-radius:16px;font-weight:600;font-size:19px;line-height:1.1}.seat svg{margin:0 auto 5px;overflow:visible}.seat span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}.tight .seat{width:112px;margin-left:-56px}.tight .seat span{-webkit-line-clamp:1;word-break:break-all}.seat em{position:absolute;left:50%;top:-6px;min-width:34px;height:34px;padding:0 6px;border-radius:99px;background:var(--ink);color:#fff;font:600 19px/34px Fredoka,sans-serif}.seat:hover svg{filter:brightness(1.07)}.seat.talk{z-index:2}#pup{position:absolute;left:0;top:0;z-index:3;pointer-events:none;width:0;height:0}#pup svg{position:absolute;bottom:0;display:none;overflow:visible;height:auto}#pup[data-pose=sit] .dog,#pup[data-pose=walk] .go4{display:block}
#pup .dog{width:var(--w);left:calc(var(--w)*-.5)}#pup .go4{width:calc(var(--w)*1.3);left:calc(var(--w)*-.65)}
.go4 .leg{animation:leg .5s ease-in-out infinite alternate}.go4 .leg.b{animation-delay:-.5s}.go4 .tail{animation:tail .25s ease-in-out infinite alternate;transform-origin:24px 46px}@keyframes leg{from{transform:rotate(-22deg)}to{transform:rotate(22deg)}}@keyframes tail{from{transform:rotate(-8deg)}to{transform:rotate(14deg)}}
.pet{display:block;position:relative;width:var(--z);margin:auto}.seat .dog{position:absolute;left:66%;bottom:-6%;width:72%;height:auto;margin:0}
.room.grid{height:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:18px 8px}.grid>svg{display:none}.grid .mid{position:static;transform:none;grid-column:1/-1;border-radius:32px;padding:26px 20px;background:linear-gradient(120deg,#e0efcb,#c3dda9)}.mid .dog{width:84px;height:auto;margin:0 auto 10px}.grid .seat{position:relative;margin:0;width:auto;align-self:start;font-size:17px}
.side{display:grid;gap:18px}.box{background:var(--tint);border-radius:28px;padding:20px 22px;display:grid;gap:10px}#jn{text-align:center;justify-items:center}#qr{width:min(200px,25vh)}#qr svg{width:100%;height:auto}.code{font-weight:700;font-size:56px;line-height:1;letter-spacing:.05em}#url{font-size:15px;overflow-wrap:anywhere}
.ln{display:grid;gap:6px;max-height:34vh;overflow:auto}.ln span{display:flex;gap:12px;align-items:center;font-size:21px;font-weight:500;line-height:1.15}.ln svg,.bar svg{flex:none}
.gp{background:#fff;overflow-wrap:anywhere}.gp[aria-pressed=true]{background:var(--sun);font-weight:600}
.bar{display:grid;grid-template-columns:30px minmax(0,1fr) 28% 42px;gap:8px;align-items:center;font-size:16px;line-height:1.15}.bar i{height:14px;border-radius:9px;display:block}.bar span:last-child{text-align:right;font-variant-numeric:tabular-nums}.bar span{overflow-wrap:anywhere}.ppl button{padding:8px 14px;font-size:16px;background:#fff}.ppl>button{background:#fff}
/* questions prepared in advance: a column of their own on a wide screen, otherwise above the line with a smaller join box */
#qs{align-content:start}#qs ol{list-style:none;margin:0;padding:0;display:grid;gap:.2em}#qs button{display:flex;gap:.55em;width:100%;text-align:left;font-size:inherit;line-height:1.25;background:none;border-radius:16px;min-height:0;padding:.4em .5em;overflow-wrap:anywhere}#qs b{font-weight:600;min-width:1.1em;text-align:right;flex:none}.asked button{color:var(--soft)}#qs button[aria-pressed=true]{background:var(--sun);color:var(--ink)}
.live.q{grid-template-columns:minmax(340px,430px) minmax(0,1fr) 312px}
@media(max-width:1499px){.live.q{grid-template:"t q" auto "t s" 1fr/minmax(0,1fr) minmax(312px,33vw);row-gap:12px}.q .side:not(#st){gap:12px}.q #qs{padding:14px 14px 12px;gap:4px}.q #qs h2{font-size:22px;padding-left:8px}#qs button{padding:.26em .5em}.q #nx{padding:14px 18px}.q #tb{grid-area:t}.q #qs{grid-area:q}.q .side:not(#st){grid-area:s}.q #jn{grid-template-columns:88px minmax(0,1fr);gap:4px 16px;padding:14px 18px;text-align:left;justify-items:start;align-items:center}.q #jn h2{font-size:18px;align-self:end}.q #qr{width:88px;grid-row:1/4}.q .code{font-size:36px}.q #url{font-size:13px;align-self:start}}
@media(max-width:860px){.live.q{grid-template:"t" "q" "s"/minmax(0,1fr)}.live{grid-template-columns:minmax(0,1fr);padding:14px 16px}.top{padding:16px 16px 0}.top button{padding:10px 14px}}
@media(prefers-reduced-motion:reduce){.on .ring{animation:none}#tap svg{transition:none}}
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
const col=i=>['#ffc7a3','#f9b9d3','#c9baf5','#a9d5f8','#abe3c6','#ffe193','#ffb3ab'][i%7];
// Eyes for the faces: open, happy, a wink.
const DOT=x=>'<ellipse cx="'+x+'" cy="-7" rx="4.6" ry="6.6" fill="#3b3658"/>',ARC=x=>'<path d="M'+(x-7)+' -4Q'+x+' -14 '+(x+7)+' -4" fill="none" stroke="#3b3658" stroke-width="4" stroke-linecap="round"/>',EYES=[DOT(-15)+DOT(15),ARC(-15)+ARC(15),DOT(-15)+ARC(15)];
// Each person keeps one face, picked by the order they joined. A dashed ring means they have not spoken yet.
const face=(i,s,talk,ring)=>'<svg aria-hidden="true" width="'+s+'" height="'+s+'" viewBox="-48 -48 96 96"><circle r="48" fill="'+col(i)+'"/><g fill="#f0788c" opacity=".38"><circle cx="-28" cy="8" r="7"/><circle cx="28" cy="8" r="7"/></g>'+EYES[talk?0:(i+Math.floor(i/7))%3]+(talk?'<path d="M-15 10H15A15 18 0 0 1 -15 10Z" fill="#3b3658"/><path d="M-8 23Q0 15 8 23Q0 31 -8 23" fill="#ff9d9d"/>':'<path d="M-14 12Q0 27 14 12" fill="none" stroke="#3b3658" stroke-width="4" stroke-linecap="round"/>')+(ring?'<circle r="56" fill="none" stroke="var(--web)" stroke-width="5" stroke-dasharray="9 9" stroke-linecap="round"/>':'')+'</svg>';
const dog='<svg class="dog" aria-hidden="true" viewBox="0 0 100 112"><path d="M70 92Q100 92 95 64Q92 56 88 63Q86 78 66 80Z" fill="#e0a55c"/><path d="M24 104Q18 62 50 56Q82 62 76 104Z" fill="#f0bd77"/><path d="M36 62Q50 54 64 62Q66 78 59 80Q57 88 50 90Q43 88 41 80Q34 78 36 62Z" fill="#fce6c4"/><ellipse cx="25" cy="100" rx="13" ry="9" fill="#e6ae66"/><ellipse cx="75" cy="100" rx="13" ry="9" fill="#e6ae66"/><path d="M34 80Q33 96 32 102H49V84M66 80Q67 96 68 102H51V84" fill="#f0bd77"/><ellipse cx="40" cy="103" rx="10" ry="6.5" fill="#fce6c4"/><ellipse cx="60" cy="103" rx="10" ry="6.5" fill="#fce6c4"/><path d="M50 6C72 6 80 20 79 36C78 54 66 64 50 64C34 64 22 54 21 36C20 20 28 6 50 6Z" fill="#f0bd77"/><path d="M42 9Q50 17 58 9M45 14Q50 20 55 14" fill="none" stroke="#e0a55c" stroke-width="2.4" stroke-linecap="round"/><path d="M29 12C14 12 8 28 11 44C13 55 22 57 26 48C29 38 26 26 34 17Z" fill="#dea257"/><path d="M71 12C86 12 92 28 89 44C87 55 78 57 74 48C71 38 74 26 66 17Z" fill="#dea257"/><ellipse cx="50" cy="45" rx="17" ry="13.5" fill="#fce6c4"/><path d="M44.5 50H55.5V57A5.5 6.5 0 0 1 44.5 57Z" fill="#ff9d9d"/><path d="M39 47Q44 54 50 49Q56 54 61 47" fill="none" stroke="#3b3658" stroke-width="2.6" stroke-linecap="round"/><path d="M43 37Q50 33 57 37Q57 43 50 45Q43 43 43 37Z" fill="#3b3658"/><ellipse cx="37" cy="30" rx="3.6" ry="4.6" fill="#3b3658"/><ellipse cx="63" cy="30" rx="3.6" ry="4.6" fill="#3b3658"/><circle cx="38.2" cy="28.3" r="1.2" fill="#fff"/><circle cx="64.2" cy="28.3" r="1.2" fill="#fff"/></svg>';
const DOGS=dog+'<svg class="go4" aria-hidden="true" viewBox="0 0 130 97"><g style="transform-origin:40px 64px" class="leg b"><path d="M40 62V89" stroke="#dea257" stroke-width="12" stroke-linecap="round"/><path d="M41 91H44" stroke="#fce6c4" stroke-width="9" stroke-linecap="round"/></g><g style="transform-origin:80px 64px" class="leg"><path d="M80 62V89" stroke="#dea257" stroke-width="12" stroke-linecap="round"/><path d="M81 91H84" stroke="#fce6c4" stroke-width="9" stroke-linecap="round"/></g><path class="tail" d="M28 50Q8 44 6 22Q14 14 18 24Q22 38 36 42Z" fill="#e0a55c"/><path d="M22 52Q24 36 46 38L80 36Q98 38 94 58Q92 74 74 72L40 73Q22 72 22 52Z" fill="#f0bd77"/><path d="M78 72Q94 70 96 50Q86 56 78 72Z" fill="#fce6c4"/><g style="transform-origin:34px 64px" class="leg"><path d="M34 62V89" stroke="#f0bd77" stroke-width="12" stroke-linecap="round"/><path d="M35 91H38" stroke="#fce6c4" stroke-width="9" stroke-linecap="round"/></g><g style="transform-origin:86px 64px" class="leg b"><path d="M86 62V89" stroke="#f0bd77" stroke-width="12" stroke-linecap="round"/><path d="M87 91H90" stroke="#fce6c4" stroke-width="9" stroke-linecap="round"/></g><path d="M76 28C76 10 88 4 99 5C111 6 116 16 116 24Q127 26 126 34Q124 43 110 43Q104 52 92 50C80 48 76 40 76 28Z" fill="#f0bd77"/><path d="M108 27Q126 24 126 34Q124 43 110 43Q100 38 108 27Z" fill="#fce6c4"/><ellipse cx="123" cy="28" rx="5" ry="4" fill="#3b3658"/><path d="M121 37Q114 40 109 36" fill="none" stroke="#3b3658" stroke-width="2.4" stroke-linecap="round"/><ellipse cx="104" cy="20" rx="3.4" ry="4.4" fill="#3b3658"/><path d="M84 10C74 12 72 28 76 40C79 48 88 46 90 38C92 28 94 18 90 12Z" fill="#dea257"/></svg>';
const faces='<div class="faces">'+[0,1,4,2,6].map((i,k)=>face(i,k===2?92:68,k===2)).join('')+'</div>';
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
const gone=m=>{app.innerHTML='<div class="head"><h1>'+E(m)+'</h1></div><div class="cards one"><button class="go" onclick="location.href=\\'/\\'">Go to the start page</button></div>'};

function home(){app.innerHTML='<div class="head">'+faces+'<h1>Seminar Table</h1><p>Tap in when you speak. Tap out when you finish.</p></div><div class="cards"><form class="card" id="j"><h2>Join a seminar</h2><label>Class code<input id="c" required maxlength="5" autocapitalize="characters" autocomplete="off" style="text-transform:uppercase"></label><button class="go">Continue</button></form><form class="card" id="n"><h2>Run a seminar</h2><label>Seminar title<input id="t" required maxlength="120"></label><label id="pl" hidden>Instructor password<input id="p" type="password" autocomplete="current-password"></label><button class="plain">Open the room</button><a class="plain" href="/prepare">Prepare questions</a><a class="plain" href="/past">Past classes</a><p class="err" id="er" role="alert"></p></form></div>';
  $('#j').onsubmit=e=>{e.preventDefault();location.href='/'+encodeURIComponent($('#c').value.trim().toUpperCase())};
  $('#n').onsubmit=async e=>{e.preventDefault();try{const r=await api('new',{title:$('#t').value,pass:$('#p').value});set('h-'+r.code,r.key);location.href='/'+r.code+'/host'}catch(x){if(x.status===401)$('#pl').hidden=false;$('#er').textContent=x.message}}}
// Every class the instructor has opened. The password stays in this page only and is asked for again next time.
function past(){app.innerHTML='<div class="head"><h1>Past classes</h1><p>Every class is saved here as it happens. Each one is deleted a year after it opens.</p></div><div class="cards one"><form class="card" id="f"><label>Instructor password<input id="p" type="password" required autocomplete="current-password" autofocus></label><button class="go">Show my classes</button><p class="err" id="er" role="alert"></p></form></div>';
  $('#f').onsubmit=async e=>{e.preventDefault();const pass=$('#p').value;try{list((await api('past',{pass})).classes,pass)}catch(x){$('#er').textContent=x.message}}}
function list(all,pass){const many=(n,w)=>n+' '+w+(n===1?'':'s'),when=t=>new Date(t).toLocaleString('en-GB',{weekday:'short',day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
  app.innerHTML='<div class="head"><h1>Past classes</h1><p>'+(all.length?'Newest first. Each one is deleted a year after it opens.':'No classes saved yet. Each class you open will appear here.')+'</p></div><div class="past"><p class="err" id="er" role="alert"></p>'+all.map((o,k)=>'<div class="card"><div><h2>'+E(o.title)+'</h2><span class="soft">'+when(o.opened)+', '+many(o.people,'student')+', '+many(o.turns,'turn')+(o.ended?'':', not finished')+'</span></div><div class="row"><button data-k="'+k+'" data-d="csv">Download CSV</button><a href="/'+o.code+'/host#k'+o.key+'" target="_blank">Open</a><button data-k="'+k+'" data-d="del">Delete</button></div></div>').join('')+'</div>';
  $('.past').onclick=async e=>{const b=e.target.closest('[data-d]');if(!b)return;const o=all[b.dataset.k];$('#er').textContent='';
    if(b.dataset.d==='del'&&!b.dataset.sure){b.dataset.sure=1;b.textContent='Delete for good?';setTimeout(()=>{delete b.dataset.sure;b.textContent='Delete'},5000);return}
    b.disabled=true;try{if(b.dataset.d==='csv')download(await api('results',{pass,code:o.code}),o.code,o.opened);else{await api('delete',{pass,code:o.code});set('h-'+o.code,null);b.closest('.card').remove()}}catch(x){$('#er').textContent=x.message}b.disabled=false}}
// Seminars prepared before class. Opening one starts a new room with its questions beside the table.
function prepare(){app.innerHTML='<div class="head"><h1>Prepare questions</h1><p>Write the questions for a seminar now, then open it here when class starts.</p></div><div class="cards one"><form class="card" id="f"><label>Instructor password<input id="p" type="password" required autocomplete="current-password" autofocus></label><button class="go">Continue</button><p class="err" id="er" role="alert"></p></form></div>';
  $('#f').onsubmit=async e=>{e.preventDefault();const pass=$('#p').value;try{plans((await api('plans',{pass})).plans,pass)}catch(x){$('#er').textContent=x.message}}}
function plans(all,pass,edit){
  app.innerHTML='<div class="head"><h1>Prepare questions</h1><p>Open a saved seminar when class starts. You can open the same one for several classes.</p></div><div class="past"><form class="card" id="f" style="grid-template-columns:minmax(0,1fr)"><h2>'+(edit?'Edit seminar':'New seminar')+'</h2><label>Seminar title<input id="t" required maxlength="120"></label><label>Questions, one on each line<textarea id="q" required></textarea></label><div class="row"><button class="go">Save</button>'+(edit?'<button type="button" id="no">Cancel</button>':'')+'</div><p class="err" id="er" role="alert"></p></form>'+all.map((o,k)=>'<div class="card"><div><h2>'+E(o.title)+'</h2><span class="soft">'+o.qs.length+(o.qs.length===1?' question':' questions')+'</span></div><div class="row"><button class="go" data-k="'+k+'" data-d="open">Open the room</button><button data-k="'+k+'" data-d="edit">Edit</button><button data-k="'+k+'" data-d="del">Delete</button></div></div>').join('')+'</div>';
  if(edit){$('#t').value=edit.title;$('#q').value=edit.qs.join('\\n');$('#no').onclick=()=>plans(all,pass);scrollTo(0,0)}
  $('#f').onsubmit=async e=>{e.preventDefault();const b=e.target.querySelector('.go');b.disabled=true;try{plans((await api('prepare',{pass,id:edit?.id,title:$('#t').value,qs:$('#q').value})).plans,pass)}catch(x){$('#er').textContent=x.message;b.disabled=false}};
  const was=$('#t').value+$('#q').value;
  $('.past').onclick=async e=>{const b=e.target.closest('[data-d]');if(!b)return;const o=all[b.dataset.k],d=b.dataset.d,er=$('#er');er.textContent='';
    if(d!=='del'&&$('#t').value+$('#q').value!==was){er.textContent='Save or clear what you have typed first.';er.scrollIntoView({block:'center'});return}
    if(d==='edit'){plans(all,pass,o);return}
    if(d==='del'&&!b.dataset.sure){b.dataset.sure=1;b.textContent='Delete for good?';setTimeout(()=>{delete b.dataset.sure;b.textContent='Delete'},5000);return}
    b.disabled=true;try{if(d==='open'){const r=await api('new',{pass,plan:o.id});set('h-'+r.code,r.key);location.href='/'+r.code+'/host'}else{await api('unprepare',{pass,id:o.id});all=all.filter(p=>p!==o);if(edit===o||$('#t').value+$('#q').value===was)plans(all,pass,edit===o?null:edit);else b.closest('.card').hidden=true}}catch(x){er.textContent=x.message;b.disabled=false}}}
async function join(){let r;try{r=await api('peek',{code})}catch(e){gone(e.message);return}
  app.innerHTML='<div class="head">'+faces+'<h1>'+E(r.title)+'</h1><p>Your class will see your name. How long and how often you speak, and good points your instructor marks, are recorded for your instructor and kept for up to a year.</p></div><div class="cards one"><form class="card" id="j"><label>Your name<input id="nm" required maxlength="40" autocomplete="name" autofocus></label><button class="go">Join the table</button><p class="err" id="er" role="alert"></p></form></div>';
  $('#j').onsubmit=async e=>{e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;try{const r=await api('join',{code,name:$('#nm').value});key=r.key;set('s-'+code,key);S=null;poll()}catch(x){$('#er').textContent=x.message;b.disabled=false}}}

function draw(){if(!S)return;host?drawHost():drawMe()}
function drawMe(){const on=S.cur?.p===S.me,q=S.line.indexOf(S.me);
  if(!$('#tap')){app.innerHTML='<div class="me"><i class="ring"></i><i class="ring"></i><h1 id="ti"></h1><p id="who"></p><p id="dg" hidden>The golden retriever is sitting with you</p><button id="tap"></button><p id="mine"></p><p id="ms" role="status"></p></div>';$('#tap').onclick=()=>{const o=S.cur?.p===S.me||S.line.includes(S.me);act(o?'out':'in')}}
  $('#ti').textContent=S.title;$('#who').textContent=S.ended?'This seminar has finished.':on?'You have the floor':S.cur?S.people[S.cur.p].n+' is speaking':'Nobody is speaking';
  const m=$('.me'),t=$('#tap');m.className='me '+(S.ended?'done':on?'on':q>=0?'wait':'');m.style.cssText=on?'background:'+col(S.me):'';t.disabled=S.ended;
  $('#dg').hidden=!on;t.innerHTML='<i class="pet">'+face(S.me,200,on)+(on?dog:'')+'</i>'+(S.ended?'Finished':on?'<time id="clk"></time><span class="out">Tap out</span>':q>=0?(q?'In line':'You are next')+'<small>'+(q?q+' ahead of you. ':'')+'Tap to leave the line</small>':S.cur?'Tap in<small>Joins the line to speak</small>':'Tap in<small>Starts your turn</small>');
  $('#mine').textContent=S.people[S.me].n+', '+(S.my.t===1?'1 turn':S.my.t+' turns')+', '+clock(S.my.d);
  $('#ms').textContent=lost>1?'Connection lost. Trying again.':msg;tick()}
function sums(s=S){const o=s.people.map(()=>({t:0,d:0,g:0}));for(const[p,,d,g]of s.log){o[p].t++;o[p].d+=d;if(g)o[p].g++}return o}
// Buttons for the person speaking and the one before, since the next in line starts straight away. No totals here, as this screen is projected.
const good=()=>{const l=S.log[S.log.length-1],b=(p,at,g)=>'<button class="gp" data-a="good" data-i="'+at+'" aria-pressed="'+!!g+'">'+(g?'✓ ':'')+'Good point, '+E(S.people[p].n)+'</button>';return(S.cur?b(S.cur.p,S.cur.at,S.cur.g):'')+(l?b(l[0],l[1],l[3]):'')};
const gini=a=>{const n=a.length,t=a.reduce((x,y)=>x+y,0);if(!n||!t)return null;return[...a].sort((x,y)=>x-y).reduce((x,v,i)=>x+(2*(i+1)-n-1)*v,0)/(n*t)};
// The class's golden retriever, on the room display from the moment the room opens. It sits beside whoever is speaking.
// When nobody is, it strolls round the table now and then and sits down wherever it stops. Only this screen moves it.
const pup=document.createElement('div');pup.id='pup';
let walk=null,spot=null,dx=0,dy=0,dang=Math.PI*.6,plan=[],resting=true,hurry=false,due=0,then=0,flip=1; // spot is the seat it is at, or null for the table
const calm=matchMedia('(prefers-reduced-motion:reduce)'),onTable=a=>({x:walk.cx+walk.rx*Math.cos(a),y:walk.cy+walk.ry*Math.sin(a),a});
const lane=(from,by)=>{const k=Math.max(1,Math.ceil(Math.abs(by)/.12));return Array.from({length:k},(_,j)=>({a:from+by*(j+1)/k}))};
function stroll(now){requestAnimationFrame(stroll);const dt=Math.min(.05,(now-then)/1000);then=now;if(!walk||!pup.isConnected)return;
  const c=S.cur?.p;let pose='sit';
  if(spot!==null&&!walk.has(spot)){spot=null;plan=[{a:dang}];resting=calm.matches}
  if(walk.has(c)&&spot!==c){const d=walk.seat(c).a-dang;spot=c;plan=calm.matches?[]:[...lane(dang,Math.atan2(Math.sin(d),Math.cos(d))),{sit:true}];resting=calm.matches;hurry=true}
  if(!plan.length)resting=true;
  if(resting){const p=spot===null?onTable(dang):walk.seat(spot);dx=p.x;dy=p.y;dang=p.a;if(S.cur||S.ended||calm.matches)due=0;else if(!due)due=now+10000+Math.random()*15000;
    else if(now>due){plan=[{a:dang},...lane(dang,(1+Math.random()*4)*(Math.random()<.5?-1:1))];spot=null;resting=hurry=false;due=0}}
  else{const t=plan[0],q=t.sit?walk.seat(spot):onTable(t.a),d=Math.hypot(q.x-dx,q.y-dy),m=walk.w*(hurry?4:1.2)*dt;pose='walk';
    if(Math.abs(q.x-dx)>2)flip=q.x<dx?-1:1;
    if(d<=m){dx=q.x;dy=q.y;dang=q.a;plan.shift()}else{dx+=(q.x-dx)/d*m;dy+=(q.y-dy)/d*m}}
  if(pup.dataset.pose!==pose)pup.dataset.pose=pose;pup.style.setProperty('--w',walk.w+'px');pup.style.transform='translate('+dx+'px,'+dy+'px) scaleX('+(pose==='sit'?1:flip)+')'}
if(host){pup.innerHTML=DOGS;requestAnimationFrame(stroll)}
// Angles for a big class, with the same distance between neighbours all the way round. Equal angles would crowd the two ends of the table.
function spread(rx,ry,n){const N=720,P=k=>[rx*Math.cos(2*Math.PI*k/N-Math.PI/2),ry*Math.sin(2*Math.PI*k/N-Math.PI/2)],len=[0];for(let k=1;k<=N;k++){const a=P(k-1),b=P(k);len.push(len[k-1]+Math.hypot(b[0]-a[0],b[1]-a[1]))}
  const gap=len[N]/n,f=k=>2*Math.PI*len.findIndex(l=>l>=gap*k-1e-6)/N-Math.PI/2;f.gap=gap;return f}
function drawHost(){if(!$('#room')){app.innerHTML='<div class="top"><h1 id="ti"></h1><div class="row"><button id="b-st"></button><button id="b-un">Undo last turn</button><button id="b-csv">Copy results</button><button id="b-dl">Download CSV</button><button class="go" id="b-end"></button></div></div><div class="live"><div class="box" id="qs" hidden></div><div id="tb"><p class="err" id="ms" role="status"></p><div id="room" class="room"></div></div><div class="side"><div class="box" id="jn"><h2>Join here</h2><div id="qr"></div><span class="code"></span><span class="soft" id="url"></span></div><div class="box" id="nx"></div><div id="st" class="side"></div></div></div>';
    $('.code').textContent=code;$('#url').textContent=location.host+'/'+code;
    const s=document.createElement('script');s.src='https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js';s.onload=()=>{const q=qrcode(0,'M');q.addData(location.origin+'/'+code);q.make();$('#qr').innerHTML=q.createSvgTag({cellSize:4,margin:0,scalable:true})};s.onerror=()=>$('#qr').hidden=true;document.head.append(s);
    $('#b-st').onclick=()=>{stats=!stats;draw()};$('#b-un').onclick=()=>act('undo');$('#b-end').onclick=()=>act(S.ended?'reopen':'end');
    $('#b-dl').onclick=()=>download(S,code,S.opened);
    $('#b-csv').onclick=e=>navigator.clipboard.writeText(table('\\t')).then(()=>{e.target.textContent='Copied';setTimeout(()=>e.target.textContent='Copy results',1500)}).catch(()=>{msg='Copying was blocked. Use Download CSV.';draw()});
    app.addEventListener('click',e=>{const b=e.target.closest('[data-a]');if(!b)return;const i=+b.dataset.i;if(b.dataset.a==='seat')act(S.cur?.p===i||S.line.includes(i)?'out':'now',i);else if(b.dataset.a==='link')navigator.clipboard.writeText(location.origin+'/'+code+'/host#k'+key).then(()=>b.textContent='Copied. Keep it private.').catch(()=>{});else act(b.dataset.a,i)});
    addEventListener('resize',draw)}
  const all=S.people.map((p,i)=>i).filter(i=>!S.people[i].x),n=all.length,su=sums(),R=$('#room');
  $('#ti').textContent=S.title;$('#b-st').textContent=stats?'Hide talk time':'Show talk time';$('#b-un').disabled=!S.cur&&!S.log.length;$('#b-end').textContent=S.ended?'Reopen':'Finish';
  $('#ms').textContent=lost>1?'Connection lost. Trying again.':msg;
  questions();
  // Seats sit on an ellipse sized to the room. Faces shrink as the class grows, a big class is spaced evenly by distance, and if that is still too tight the room becomes a grid.
  R.className='room';const W=R.clientWidth,H=R.clientHeight,cx=W/2,cy=H/2,ry=cy-78,even=n>3?ry*Math.sin(2*Math.PI/n)-27:88,many=n>22||even<45,rx=Math.min(cx-(many?44:72),ry*1.8),turn=many?spread(rx,ry,n):k=>2*Math.PI*k/n-Math.PI/2,gap=many?turn.gap:0,big=many?1.25:1.4,f=Math.floor(Math.min(88,many?gap*.6:even)),grid=W<640||f<34;
  const at=(k,m)=>{const a=turn(k);return[cx+rx*m*Math.cos(a),cy+ry*m*Math.sin(a)]},pos=Object.fromEntries(all.map((i,k)=>[i,k])),c=S.cur?.p,bx=rx*.5,by=ry*.46;
  let art='';
  if(grid)R.className='room grid';
  else{if(f<72)R.className='room tight';const pr={};for(let k=1;k<S.log.length;k++){const a=S.log[k-1][0],b=S.log[k][0];if(a!==b&&a in pos&&b in pos){const z=Math.min(a,b)+'-'+Math.max(a,b);pr[z]=(pr[z]||0)+1}}
    art='<linearGradient id="bl" x2="1" y2="1"><stop stop-color="#e0efcb"/><stop offset=".35" stop-color="#d6e9bf"/><stop offset=".68" stop-color="#cce3b3"/><stop offset="1" stop-color="#c3dda9"/></linearGradient><ellipse cx="'+cx+'" cy="'+cy+'" rx="'+rx*.8+'" ry="'+ry*.7+'" fill="url(#bl)"/>'+Object.entries(pr).map(([z,v])=>{const[a,b]=z.split('-').map(i=>at(pos[i],.71)),q=j=>[cx,cy][j]*.4+(a[j]+b[j])*.3;return '<path d="M'+a+'Q'+q(0)+' '+q(1)+' '+b+'" fill="none" stroke="#fff" stroke-linecap="round" stroke-width="'+Math.min(3+v*3,20)+'"/>'}).join('');
    if(c in pos){const a=turn(pos[c]),s=at(pos[c],1),d=Math.hypot(s[0]-cx,s[1]-cy),r=1-(f*.7+(Math.sin(a)<-.3?34:6))/d,e=t=>(cx+bx*.94*Math.cos(t))+' '+(cy+by*.94*Math.sin(t));
      art+='<path d="M'+e(a-.3)+'L'+(cx+(s[0]-cx)*r)+' '+(cy+(s[1]-cy)*r)+'L'+e(a+.3)+'Z" fill="'+col(c)+'"/>'}
    art+='<ellipse cx="'+cx+'" cy="'+cy+'" rx="'+bx+'" ry="'+by+'" fill="'+(S.cur?col(c):'#fff')+'"/>'}
  const nm=S.cur?S.people[c].n:S.ended?'Seminar finished':!n?'Waiting for people to join':S.log.length?'Who is next?':'Who will start?',fs=grid?'':'width:'+bx*1.6+'px;font-size:'+Math.max(bx*.16,Math.min(bx*.33,bx*2.9/nm.length))+'px;';
  R.innerHTML='<svg viewBox="0 0 '+W+' '+H+'" aria-hidden="true">'+art+'</svg><div class="mid" style="'+fs+(S.cur&&grid?'background:'+col(c):'')+'">'+(grid&&!S.cur?dog:'')+E(nm)+(S.cur?'<time id="clk"></time>':'')+'</div>'+all.map((i,k)=>{const q=S.line.indexOf(i),on=c===i,z=grid?64:on?Math.round(f*big):f,p=at(k,1);return '<button class="seat'+(on?' talk':'')+'" style="'+(grid?'':'left:'+p[0]+'px;top:'+(p[1]-z/2)+'px'+(many?';width:'+(gap-4)+'px;margin-left:'+(2-gap/2)+'px;font-size:'+Math.max(11,Math.min(19,gap*.2))+'px':''))+'" data-a="seat" data-i="'+i+'">'+(grid&&on?'<i class="pet" style="--z:'+z+'px">'+face(i,z,on,!su[i].t&&!on)+dog+'</i>':face(i,z,on,!su[i].t&&!on))+'<span>'+E(S.people[i].n)+'</span>'+(q>=0?'<em style="margin-left:'+z*.22+'px" aria-label="In line, '+(q+1)+'">'+(q+1)+'</em>':'')+'</button>'}).join('');
  if(grid)walk=null;
  else{walk={cx,cy,rx:rx*.67,ry:ry*.56,w:many?Math.max(42,f*.95):f*.72,has:i=>i in pos,seat:i=>{const t=turn(pos[i]);if(many)return{x:cx+rx*.78*Math.cos(t+.22),y:cy+ry*(Math.sin(t+.22)<0?.66:.78)*Math.sin(t+.22)+f*.5,a:t};const p=at(pos[i],1),z=c===i?f*big:f;return{x:p[0]+z*.52,y:p[1]+z*.56,a:t}}};R.append(pup)}
  $('#nx').innerHTML='<h2>In line</h2>'+(S.line.length?'<div class="ln">'+S.line.map((i,k)=>'<span>'+(k+1)+face(i,40)+E(S.people[i].n)+'</span>').join('')+'</div>':'<span class="soft">Nobody is waiting.</span>')+(S.cur?'<button class="go" data-a="out" data-i="'+S.cur.p+'">End this turn</button>':'')+good();
  const quiet=all.filter(i=>!su[i].t&&S.cur?.p!==i),G=gini(all.map(i=>su[i].d)),mx=Math.max(1,...su.map(s=>s.d));
  $('#st').innerHTML=!stats?'':'<div class="box"><h2>'+(n-quiet.length)+' of '+n+' have spoken</h2><span>Talk-time Gini '+(G===null?'not available yet':G.toFixed(2)+', where 0 is even')+'</span>'+(quiet.length?'<span><b>Not heard yet.</b> '+E(quiet.map(i=>S.people[i].n).join(', '))+'</span>':'')+'</div><div class="box" style="gap:4px"><h2 style="margin-bottom:6px">Talk time</h2>'+[...all].sort((a,b)=>su[b].d-su[a].d).map(i=>'<div class="bar">'+face(i,30)+'<span>'+E(S.people[i].n)+'</span><div><i style="width:'+su[i].d/mx*100+'%;background:'+col(i)+'"></i></div><span>'+clock(su[i].d)+'</span></div>').join('')+'</div><div class="box ppl"><h2>Manage people</h2><span class="soft">Use Let back in if someone changes phone or clears their browser. They then rejoin with the same name.</span>'+all.map(i=>'<div><div>'+E(S.people[i].n)+'</div><div class="row" style="gap:6px"><button data-a="free" data-i="'+i+'" '+(S.people[i].free?'disabled':'')+'>'+(S.people[i].free?'Waiting for them':'Let back in')+'</button><button data-a="hide" data-i="'+i+'">Remove</button></div></div>').join('')+'<button data-a="link">Copy instructor link</button></div>';tick()}
// Tapping a question marks it as the one being discussed, and tapping it again clears that. The type is as large as fits beside the table.
function questions(){const Q=$('#qs'),qs=S.qs||[],on=qs.length>0;Q.hidden=!on;$('.live').classList.toggle('q',on);if(!on)return;
  Q.innerHTML='<h2>Questions</h2><ol'+(S.ask===null?'':' class="asked"')+'>'+qs.map((q,k)=>'<li><button data-a="ask" data-i="'+k+'" aria-pressed="'+(S.ask===k)+'"><b>'+(k+1)+'</b><span>'+E(q)+'</span></button></li>').join('')+'</ol>';
  const wide=innerWidth>1499,most=Math.max(260,(innerHeight-112)*(wide?1:.6));let z=wide?32:28;do Q.style.fontSize=z+'px';while(Q.offsetHeight>most&&--z>=17)}
const table=(d,s=S)=>{const su=sums(s),q=v=>{let s=String(v);if(typeof v==='string'&&/^[=+\\-@\\t]/.test(s))s="'"+s;return d===','?'"'+s.replace(/"/g,'""')+'"':s.replace(/[\\t\\n]/g,' ')};return[['Student','Turns','Seconds','Good points'],...s.people.map((p,i)=>[p.n,su[i].t,su[i].d,su[i].g]).filter((r,i)=>!s.people[i].x||r[1])].map(r=>r.map(q).join(d)).join('\\r\\n')};
// The file is named after the class's date and title, so several classes on one day stay apart.
function download(s,c,at){const t=at?new Date(at):null,day=t?[t.getFullYear(),t.getMonth()+1,t.getDate()].map(n=>String(n).padStart(2,'0')).join('-')+' ':'',a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob(['\\ufeff'+table(',',s)],{type:'text/csv'}));a.download=day+s.title.replace(/[^\\p{L}\\p{N} _-]+/gu,' ').replace(/ +/g,' ').trim()+' '+c+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)}
function tick(){const c=$('#clk');if(c&&S?.cur)c.textContent=clock((Date.now()+off-S.cur.at)/1000)}setInterval(tick,500);
if(!code)home();else if(code==='PAST')past();else if(code==='PREPARE')prepare();else if(host){key?poll():gone('This device cannot run that seminar')}else key?poll():join();
}
</script></body></html>
`;
