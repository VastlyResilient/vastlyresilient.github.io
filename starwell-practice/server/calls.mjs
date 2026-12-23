/* StarWell caller dashboard API (Node only; used by server.mjs).
   Sign-in per caller, private call logs, recording transcription with speaker labels,
   and a call review returned in one fixed format.

   Environment variables:
     PASS_DAN, PASS_RJ, PASS_BOBBY   each person's password. Set them in Railway, never in the repo.
     DATA_DIR                        folder for the call logs. Mount a Railway volume here (for example /data),
                                     or logs are lost on every redeploy.
     SESSION_SECRET                  optional. Any long random phrase; signs the sign-in tokens.
     XAI_API_KEY                     already used by the voice server; also used here.
     ALLOWED_ORIGIN                  same as the voice server. */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const XAI = process.env.XAI_BASE || 'https://api.x.ai/v1';   // XAI_BASE is for local tests only
const USERS = {dan:'Dan', rj:'RJ', bobby:'Bobby'};
const MAX_AUDIO = 40 * 1024 * 1024;
export const isCallsPath = p => p === '/auth' || p.startsWith('/calls/');

function cors(origin, env){
  const allowed = (env.ALLOWED_ORIGIN || 'https://vastlyresilient.github.io').split(',').map(s => s.trim());
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin || '');
  return {ok, headers:{'Access-Control-Allow-Origin': ok ? origin : allowed[0], 'Access-Control-Allow-Methods':'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers':'Content-Type, X-Token, X-File-Name', 'Access-Control-Max-Age':'600', 'Vary':'Origin'}};
}
const norm = s => String(s || '').toLowerCase().replace(/\s+/g, '');
const sha = s => crypto.createHash('sha256').update(s).digest();
const passFor = (env, key) => env['PASS_' + key.toUpperCase()] || '';
const configured = env => Object.keys(USERS).every(k => passFor(env, k));
const secret = env => env.SESSION_SECRET || sha(Object.keys(USERS).map(k => passFor(env, k)).join('|') + '|' + (env.TEAM_CODE || '')).toString('hex');
const b64 = b => Buffer.from(b).toString('base64url');
function sign(env, key){
  const body = b64(JSON.stringify({u:key, exp:Date.now() + 30 * 864e5}));
  return body + '.' + crypto.createHmac('sha256', secret(env)).update(body).digest('base64url');
}
function verify(env, token){
  const [body, mac] = String(token || '').split('.');
  if(!body || !mac) return null;
  const want = crypto.createHmac('sha256', secret(env)).update(body).digest('base64url');
  if(want.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return null;
  try{ const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() && USERS[p.u] ? p.u : null; }catch(e){ return null; }
}

/* ---- sign-in: 8 wrong passwords per 15 minutes per address and name ---- */
const tries = new Map();
const recent = k => (tries.get(k) || []).filter(t => Date.now() - t < 9e5);
const throttled = k => recent(k).length >= 8;
function missed(k){   // only wrong passwords count
  const a = recent(k); a.push(Date.now()); tries.set(k, a);
  if(tries.size > 2000) for(const [x, v] of tries) if(Date.now() - v[v.length - 1] > 9e5) tries.delete(x);
}

/* ---- storage: one JSON file per caller, plus two copies that are only ever added to ----
   1. calls-<name>.json            the current calls (rewritten safely on each save)
   2. journal/calls-<name>.jsonl   every save and every delete, one line each, appended and never rewritten
   3. snapshots/calls-<name>-<day>.json   a full copy taken once a day, never removed
   A delete only marks a call as deleted; the call stays in the file. Nothing here ever removes data. */
const dir = env => env.DATA_DIR || path.join(process.cwd(), 'data');
const file = (env, key) => path.join(dir(env), 'calls-' + key + '.json');
const journal = (env, key) => path.join(dir(env), 'journal', 'calls-' + key + '.jsonl');
const snapshot = (env, key, day) => path.join(dir(env), 'snapshots', 'calls-' + key + '-' + day + '.json');
let chain = Promise.resolve();
const locked = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
async function load(env, key){
  let txt;
  try{ txt = await fs.readFile(file(env, key), 'utf8'); }catch(e){ if(e.code === 'ENOENT') return rebuild(env, key); throw e; }
  try{ return JSON.parse(txt); }
  catch(e){   // a damaged file is never overwritten with less: keep the damaged copy, rebuild, and write the rebuilt file
    await fs.copyFile(file(env, key), file(env, key) + '.damaged-' + Date.now()).catch(() => {});
    const calls = await rebuild(env, key);
    if(calls.length) await save(env, key, calls);
    return calls;
  }
}
/* Rebuild the current calls from the newest daily snapshot plus every journal line
   (used only if the main file is missing or damaged). */
async function rebuild(env, key){
  const byId = new Map();
  try{ const snaps = (await fs.readdir(path.join(dir(env), 'snapshots'))).filter(f => f.startsWith('calls-' + key + '-')).sort();
    if(snaps.length) JSON.parse(await fs.readFile(path.join(dir(env), 'snapshots', snaps[snaps.length - 1]), 'utf8')).forEach(c => c && c.id && byId.set(c.id, c)); }catch(e){}
  let lines = [];
  try{ lines = (await fs.readFile(journal(env, key), 'utf8')).split('\n'); }catch(e){}
  for(const l of lines){ if(!l.trim()) continue; try{ const j = JSON.parse(l); if(j.call && j.call.id) byId.set(j.call.id, j.call); }catch(e){} }
  return [...byId.values()];
}
async function record(env, key, op, call){
  await fs.mkdir(path.dirname(journal(env, key)), {recursive:true});
  await fs.appendFile(journal(env, key), JSON.stringify({t:new Date().toISOString(), op, call}) + '\n');
}
async function save(env, key, calls){
  await fs.mkdir(dir(env), {recursive:true});
  const tmp = file(env, key) + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(calls));
  const fh = await fs.open(tmp, 'r+'); await fh.sync(); await fh.close();
  await fs.rename(tmp, file(env, key));
  const day = new Date().toISOString().slice(0, 10), snap = snapshot(env, key, day);
  try{ await fs.access(snap); }catch(e){ await fs.mkdir(path.dirname(snap), {recursive:true}); await fs.writeFile(snap, JSON.stringify(calls)); }
}
const live = calls => calls.filter(c => !c.deleted);
/* ---- notes typed before or during a call (the note to keep in mind, and wrap-up words not saved yet) ----
   One file per caller, a journal of every change, and a daily copy. A note is never removed: when a call
   is saved, its draft is only marked done, and the note to keep in mind stays. */
const nFile = (env, key) => path.join(dir(env), 'notes-' + key + '.json');
const nJournal = (env, key) => path.join(dir(env), 'journal', 'notes-' + key + '.jsonl');
async function loadNotes(env, key){
  let txt; try{ txt = await fs.readFile(nFile(env, key), 'utf8'); }catch(e){ if(e.code === 'ENOENT') return {}; throw e; }
  try{ return JSON.parse(txt); }
  catch(e){
    await fs.copyFile(nFile(env, key), nFile(env, key) + '.damaged-' + Date.now()).catch(() => {});
    const out = {}; try{ (await fs.readFile(nJournal(env, key), 'utf8')).split('\n').forEach(l => { try{ const j = JSON.parse(l); if(j.shop) out[j.shop] = j.note; }catch(e){} }); }catch(e){}
    return out;
  }
}
async function saveNotes(env, key, notes){
  await fs.mkdir(dir(env), {recursive:true});
  const tmp = nFile(env, key) + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(notes));
  const fh = await fs.open(tmp, 'r+'); await fh.sync(); await fh.close();
  await fs.rename(tmp, nFile(env, key));
  const snap = path.join(dir(env), 'snapshots', 'notes-' + key + '-' + new Date().toISOString().slice(0, 10) + '.json');
  try{ await fs.access(snap); }catch(e){ await fs.mkdir(path.dirname(snap), {recursive:true}); await fs.writeFile(snap, JSON.stringify(notes)); }
}
const NOTE_FIELDS = ['prep','note','quote','contact','outcome','email','nextAction','date','time','cbDate','cbTime','turnOn'];
function cleanNote(n){
  const o = {updated:Math.max(0, +n.updated || 0) || Date.now()};
  NOTE_FIELDS.forEach(k => { if(n[k] != null && n[k] !== '') o[k] = str(n[k], k === 'prep' || k === 'note' ? 6000 : 1000); });
  if(n.reached) o.reached = Math.min(9, Math.max(0, +n.reached || 0));
  if(n.done) o.done = true;
  return o;
}
async function storageReport(env){
  let volume = false;
  try{ const m = await fs.readFile('/proc/mounts', 'utf8'); volume = m.split('\n').some(l => l.split(' ')[1] === path.resolve(dir(env))); }catch(e){}
  const out = {volume, calls:{}, snapshots:0};
  for(const k of ['dan', 'rj']){ try{ out.calls[USERS[k]] = live(await load(env, k)).length; }catch(e){ out.calls[USERS[k]] = 'unreadable'; } }
  try{ out.snapshots = (await fs.readdir(path.join(dir(env), 'snapshots'))).length; }catch(e){}
  return out;
}
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
function cleanCall(c, who){
  const o = {id:str(c.id, 40).replace(/[^\w-]/g, ''), caller:who, shop:str(c.shop, 40), shopName:str(c.shopName, 120), at:str(c.at, 40), updated:new Date().toISOString(),
    outcome:str(c.outcome, 20), reached:Math.max(0, Math.min(5, +c.reached || 0)), objection:str(c.objection, 20), checks:{}, ratings:{}, answers:{}, next:{}};
  for(const k of Object.keys(c.checks || {}).slice(0, 30)) if(c.checks[k]) o.checks[str(k, 20)] = true;
  for(const k of ['calm','clear']) if(c.ratings && c.ratings[k]) o.ratings[k] = Math.max(1, Math.min(5, +c.ratings[k] || 0));
  if(c.ratings && c.ratings.talk) o.ratings.talk = str(c.ratings.talk, 10);
  for(const k of Object.keys(c.answers || {}).slice(0, 12)) o.answers[str(k, 20)] = str(c.answers[k], 2000);
  o.next = {action:str(c.next && c.next.action, 300), date:str(c.next && c.next.date, 20), done:!!(c.next && c.next.done)};
  if(c.transcript && Array.isArray(c.transcript.turns)) o.transcript = {callerSp:+c.transcript.callerSp || 0, duration:+c.transcript.duration || 0,
    turns:c.transcript.turns.slice(0, 400).map(t => ({sp:+t.sp || 0, t:str(t.t, 1500), s:+t.s || 0}))};
  if(c.analysis && checkAnalysis(c.analysis) === '') o.analysis = c.analysis;
  if(c.review) o.review = {win:str(c.review.win, 400), fix:str(c.review.fix, 400), line:str(c.review.line, 400), strength:str(c.review.strength, 20), habit:str(c.review.habit, 20)};
  if(c.followups) o.followups = Object.fromEntries(Object.entries(c.followups).slice(0, 6).map(([k, v]) => [str(k, 300), str(v, 1500)]));
  return o;
}

/* ---- the one fixed format for a call review ---- */
export const SKILLS = ['opener','tone','listening','question','offer','objection','ask','wrapup'];
export const OBJECTIONS = ['none','busy','email','office','selling','have','cost','ai','notint','hung'];
const isS = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= (max || 600);
export function checkAnalysis(a){
  if(!a || typeof a !== 'object' || Array.isArray(a)) return 'not an object';
  const keys = ['summary','talk_caller_pct','steps','moments','objection','accuracy_flags','strength','habit','win','fix','line_to_try','follow_up_questions','drill'];
  for(const k of keys) if(!(k in a)) return 'missing ' + k;
  for(const k of Object.keys(a)) if(!keys.includes(k)) return 'extra key ' + k;
  if(!isS(a.summary, 900)) return 'summary';
  if(typeof a.talk_caller_pct !== 'number' || a.talk_caller_pct < 0 || a.talk_caller_pct > 100) return 'talk_caller_pct';
  const st = a.steps; if(!st || typeof st !== 'object') return 'steps';
  for(const k of ['hello','notice','gift','rest','next']){ const s = st[k]; if(!s || typeof s.reached !== 'boolean' || !isS(s.note, 400)) return 'steps.' + k; }
  if(!Array.isArray(a.moments) || a.moments.length < 1 || a.moments.length > 4) return 'moments';
  for(const m of a.moments) if(!m || !isS(m.quote, 400) || !['caller','owner'].includes(m.speaker) || !isS(m.what_worked_or_happened, 500) || !isS(m.try_next_time, 500)) return 'moment shape';
  if(!a.objection || !OBJECTIONS.includes(a.objection.type) || !['yes','partly','not_yet','none'].includes(a.objection.handled)) return 'objection';
  if(!Array.isArray(a.accuracy_flags) || a.accuracy_flags.length > 5 || a.accuracy_flags.some(x => !isS(x, 300))) return 'accuracy_flags';
  if(!SKILLS.includes(a.strength) || !SKILLS.includes(a.habit)) return 'strength/habit';
  if(!isS(a.win, 400) || !isS(a.fix, 400) || !isS(a.line_to_try, 400)) return 'win/fix/line';
  if(!Array.isArray(a.follow_up_questions) || a.follow_up_questions.length < 2 || a.follow_up_questions.length > 3 || a.follow_up_questions.some(x => !isS(x, 300))) return 'follow_up_questions';
  if(!a.drill || !SKILLS.includes(a.drill.skill) || !isS(a.drill.how, 500)) return 'drill';
  return '';
}
const SYSTEM = `You are a warm, expert phone coach for StarWell, a small Connecticut team that calls HVAC shop owners to offer free help (a website, a search check, social posts, a free trial of an answering line). The goal of each call is a 15-minute walkthrough. The caller follows five steps: hello, notice and ask, the one gift, the rest and why it's free, next step.

How you coach:
- Encourage. Never criticize, grade or scold. The caller should finish reading and want to dial again.
- Be specific. Tie every point to an exact moment or quote. No generic advice.
- "fix" is ONE thing to try next time, written as an invitation ("Next time, try..."), never as a fault.
- "line_to_try" is one natural sentence they can say on the very next call.
- Notice honesty. If the caller made a claim they could not know (a missed call, a ranking, a revenue number), list it kindly in accuracy_flags. If none, use an empty list.
- Do not guess at emotions from the voice. Judge only the words.
- Use the caller's history, when given, to connect this call to their progress.
- Plain words. Short sentences. No jargon.

Return ONLY a JSON object with exactly these keys and no others:
{
 "summary": "2 to 3 sentences on what happened in the call",
 "talk_caller_pct": number 0-100 (share of the words spoken by the caller; estimate if no transcript),
 "steps": {"hello":{"reached":bool,"note":"one sentence"},"notice":{...},"gift":{...},"rest":{...},"next":{...}},
 "moments": [1 to 4 of {"quote":"exact words from the call or the caller's notes","speaker":"caller"|"owner","what_worked_or_happened":"one or two sentences","try_next_time":"one sentence"}],
 "objection": {"type": one of ${JSON.stringify(OBJECTIONS)}, "handled":"yes"|"partly"|"not_yet"|"none"},
 "accuracy_flags": [0 to 5 short strings],
 "strength": one of ${JSON.stringify(SKILLS)},
 "habit": one of ${JSON.stringify(SKILLS)} (the one skill to build next),
 "win": "one real win from this call",
 "fix": "one thing to try next time",
 "line_to_try": "one sentence to say on the next call",
 "follow_up_questions": [2 or 3 reflective questions about THIS call that help the caller learn from it],
 "drill": {"skill": one of ${JSON.stringify(SKILLS)}, "how":"a 2-minute practice drill for that skill"}
}
objection types: busy = too busy now; email = just email me; office = call the office or someone else; selling = are you selling something; have = already have someone; cost = what does it cost; ai = does not trust AI; notint = not interested; hung = call ended early.`;

async function analyze(env, body){
  const user = str(JSON.stringify({shop:body.shop, outcome:body.outcome, caller:body.caller, selfReport:body.selfReport, history:body.history, transcript:body.transcript}), 60000);
  let last = '';
  for(let attempt = 0; attempt < 2; attempt++){
    const messages = [{role:'system', content:SYSTEM}, {role:'user', content:user + (attempt ? '\n\nYour last answer did not match the format (' + last + '). Return the JSON object exactly as specified.' : '')}];
    const r = await fetch(XAI + '/chat/completions', {method:'POST', headers:{'Authorization':'Bearer ' + env.XAI_API_KEY, 'Content-Type':'application/json'},
      body:JSON.stringify({model:env.XAI_TEXT_MODEL || 'grok-4', messages, temperature:0.3, max_tokens:2200, response_format:{type:'json_object'}})});
    if(!r.ok) return {status:502, error:'The review service answered ' + r.status};
    let a = null;
    try{ a = JSON.parse((await r.json()).choices[0].message.content); }catch(e){ last = 'not valid JSON'; continue; }
    last = checkAnalysis(a);
    if(last === '') return {status:200, analysis:a};
  }
  return {status:422, error:'The review did not come back in the right format (' + last + '). Nothing was saved. Try again.'};
}

/* ---- a short note of how the call went, written from a transcript, for the next callback ---- */
const NOTE_SYSTEM = `You write the note a StarWell caller keeps after a phone call to a small Connecticut heating and cooling shop. StarWell offers shops free help. The next time anyone calls this shop, they read this note first, so it must help them pick up where this call left off.

Write it as the caller's own note to themselves: first person ("I"), warm, plain, like a quick note a friendly person jots down after hanging up.

The summary is 3 to 5 short sentences, in this order, skipping anything the call did not cover:
1. Who picked up, and their role if they said it.
2. What they said that matters for next time: when to call, who decides, what they care about or worry about, any pushback.
3. How the call was left.
4. What to say or do on the next call.

Rules:
- Use only what is in the transcript and the caller's notes. Never invent names, times, dates, prices or promises. If something is unclear, leave it out.
- No grades, no coaching, no sales words. Do not judge the caller or the shop.
- Keep names as they were said.

Return ONLY a JSON object with exactly these keys:
{"summary": "the 3 to 5 sentence note",
 "spoke_with": "name and role of the person the caller talked to, as said on the call, or an empty string",
 "next_step": "the one next step that was agreed or is clearly next, in a few words, or an empty string",
 "their_words": "one short exact quote from the shop side worth remembering, or an empty string"}`;
export function checkNote(a){
  if(!a || typeof a !== 'object' || Array.isArray(a)) return 'not an object';
  const keys = ['summary','spoke_with','next_step','their_words'];
  for(const k of keys) if(typeof a[k] !== 'string') return 'missing ' + k;
  for(const k of Object.keys(a)) if(!keys.includes(k)) return 'extra key ' + k;
  if(a.summary.trim().length < 20 || a.summary.length > 1200) return 'summary';
  if(a.spoke_with.length > 160 || a.next_step.length > 240 || a.their_words.length > 400) return 'too long';
  return '';
}
async function summarize(env, body){
  const user = str(JSON.stringify({shop:body.shop, outcome:body.outcome, caller:body.caller, callerNotes:body.notes, transcript:str(body.transcript, 60000)}), 70000);
  let last = '';
  for(let attempt = 0; attempt < 2; attempt++){
    const messages = [{role:'system', content:NOTE_SYSTEM}, {role:'user', content:user + (attempt ? '\n\nYour last answer did not match the format (' + last + '). Return the JSON object exactly as specified.' : '')}];
    const r = await fetch(XAI + '/chat/completions', {method:'POST', headers:{'Authorization':'Bearer ' + env.XAI_API_KEY, 'Content-Type':'application/json'},
      body:JSON.stringify({model:env.XAI_TEXT_MODEL || 'grok-4', messages, temperature:0.2, max_tokens:700, response_format:{type:'json_object'}})});
    if(!r.ok) return {status:502, error:'The summary service answered ' + r.status};
    let a = null;
    try{ a = JSON.parse((await r.json()).choices[0].message.content); }catch(e){ last = 'not valid JSON'; continue; }
    last = checkNote(a);
    if(last === '') return {status:200, note:{summary:a.summary.trim(), spoke_with:a.spoke_with.trim(), next_step:a.next_step.trim(), their_words:a.their_words.trim()}};
  }
  return {status:422, error:'The summary did not come back in the right format. Try again, or write the note yourself.'};
}

async function transcribe(env, buf, name){
  const fd = new FormData();
  fd.append('model', 'grok-voice-transcribe-2.0');
  fd.append('language', 'en'); fd.append('format', 'true'); fd.append('diarize', 'true'); fd.append('keyterm', 'StarWell');
  fd.append('file', new Blob([buf]), name || 'call.m4a');   // file goes last
  const r = await fetch(XAI + '/stt', {method:'POST', headers:{'Authorization':'Bearer ' + env.XAI_API_KEY}, body:fd});
  if(!r.ok) return {status:502, error:'Transcription answered ' + r.status, detail:(await r.text()).slice(0, 200)};
  const j = await r.json(), words = Array.isArray(j.words) ? j.words : [];
  const turns = []; let sp = 0;
  for(const w of words){
    if(typeof w.speaker === 'number') sp = w.speaker;
    const lastT = turns[turns.length - 1];
    if(lastT && lastT.sp === sp) lastT.t += ' ' + w.text; else turns.push({sp, t:String(w.text || ''), s:+w.start || 0});
  }
  if(!turns.length) return {status:422, error:'No speech was found in that file.'};
  const speakers = [...new Set(turns.map(t => t.sp))];
  if(speakers.length < 2) return {status:200, turns, duration:j.duration || 0, speakers, callerSp:speakers[0], oneVoice:true};
  const hit = turns.find(t => /star\s*well/i.test(t.t));
  const callerSp = hit ? hit.sp : (turns[1] ? turns[1].sp : turns[0].sp);
  return {status:200, turns, duration:j.duration || 0, speakers, callerSp, sure:!!hit};
}

export async function handleCalls(req, env, raw, ip){
  const url = new URL(req.url), c = cors(req.headers.get('Origin') || '', env);
  const json = (o, s) => new Response(JSON.stringify(o), {status:s || 200, headers:{...c.headers, 'Content-Type':'application/json'}});
  if(req.method === 'OPTIONS') return new Response(null, {status:204, headers:c.headers});
  if(url.pathname === '/calls/health') return json({ok:true, signIn:configured(env), keepsData:!!env.DATA_DIR, xai:!!env.XAI_API_KEY, storage:await storageReport(env)});
  if(req.method !== 'POST') return json({error:'POST only'}, 405);
  if(!c.ok) return json({error:'Origin not allowed'}, 403);
  if(!configured(env)) return json({error:'Sign-in is not set up on the server yet.'}, 503);
  try{
    if(url.pathname === '/calls/transcribe'){
      const who = verify(env, req.headers.get('X-Token'));
      if(!who) return json({error:'Please sign in again.'}, 401);
      if(!env.XAI_API_KEY) return json({error:'XAI_API_KEY not set'}, 500);
      if(!raw.length) return json({error:'No recording received.'}, 400);
      if(raw.length > MAX_AUDIO) return json({error:'That recording is over 40 MB.'}, 413);
      const r = await transcribe(env, raw, str(req.headers.get('X-File-Name'), 80).replace(/[^\w.\- ]/g, ''));
      return json(r, r.status);
    }
    if(raw.length > 400000) return json({error:'Too large'}, 413);
    let body = {}; try{ body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; }catch(e){ return json({error:'Bad JSON'}, 400); }
    if(url.pathname === '/auth'){
      const key = norm(body.user);
      if(!USERS[key]) return json({error:'Pick your name.'}, 400);
      if(throttled(ip + '|' + key)) return json({error:'Too many tries. Wait 15 minutes.'}, 429);
      const ok = crypto.timingSafeEqual(sha(norm(body.password)), sha(norm(passFor(env, key))));
      if(!ok){ missed(ip + '|' + key); return json({error:'That password did not match.'}, 401); }
      return json({token:sign(env, key), user:USERS[key]});
    }
    const who = verify(env, body.token);
    if(!who) return json({error:'Please sign in again.'}, 401);
    if(url.pathname === '/calls/list'){
      if(who === 'bobby') return json({team:{Dan:live(await load(env, 'dan')), RJ:live(await load(env, 'rj'))}});
      const all = await load(env, who);
      return json({calls:live(all), deleted:all.filter(c => c.deleted).map(c => c.id)});
    }
    if(url.pathname === '/calls/notes/list'){
      if(who === 'bobby') return json({team:{Dan:await loadNotes(env, 'dan'), RJ:await loadNotes(env, 'rj')}});
      return json({notes:await loadNotes(env, who)});
    }
    if(url.pathname === '/calls/notes/save'){
      if(who === 'bobby') return json({error:'Bobby\'s account is view only.'}, 403);
      const inc = body.notes && typeof body.notes === 'object' ? body.notes : {};
      const ids = Object.keys(inc).filter(id => /^[\w-]{1,80}$/.test(id)).slice(0, 200);
      const n = await locked(async () => {
        const notes = await loadNotes(env, who); let changed = 0;
        for(const id of ids){ const x = cleanNote(inc[id] || {}), cur = notes[id];
          if(cur && (cur.updated || 0) > x.updated) continue;
          if(cur && cur.prep && !x.prep && !inc[id].clearPrep) x.prep = cur.prep;   // the note to keep in mind is only replaced, never dropped
          notes[id] = x; changed++;
          await fs.mkdir(path.dirname(nJournal(env, who)), {recursive:true});
          await fs.appendFile(nJournal(env, who), JSON.stringify({t:new Date().toISOString(), shop:id, note:x}) + '\n');
        }
        if(changed) await saveNotes(env, who, notes);
        return changed;
      });
      return json({ok:true, saved:n});
    }
    if(url.pathname === '/calls/export'){   // everything, deleted calls included, for a download
      const keys = who === 'bobby' ? ['dan', 'rj'] : [who], out = {exported:new Date().toISOString(), notes:{}};
      for(const k of keys){ out[USERS[k]] = await load(env, k); out.notes[USERS[k]] = await loadNotes(env, k); }
      return json(out);
    }
    if(url.pathname === '/calls/save' || url.pathname === '/calls/delete'){
      if(who === 'bobby') return json({error:'Bobby\'s account is view only.'}, 403);
      const out = await locked(async () => {
        let calls = await load(env, who);
        if(url.pathname === '/calls/delete'){   // marks the call deleted; it is never removed
          const i = calls.findIndex(x => x.id === str(body.id, 40));
          if(i >= 0){ calls[i] = {...calls[i], deleted:true, deletedAt:new Date().toISOString()}; await record(env, who, 'delete', calls[i]); }
        }
        else { const call = cleanCall(body.call || {}, USERS[who]); if(!call.id || !call.shop) return null;
          await record(env, who, 'save', call);
          const i = calls.findIndex(x => x.id === call.id); if(i >= 0) calls[i] = call; else calls.push(call); }
        await save(env, who, calls); return live(calls);
      });
      return out ? json({ok:true, count:out.length}) : json({error:'That call was missing its id or shop.'}, 400);
    }
    if(url.pathname === '/calls/analyze'){
      if(!env.XAI_API_KEY) return json({error:'XAI_API_KEY not set'}, 500);
      const r = await analyze(env, {...body, caller:USERS[who]});
      return json(r.status === 200 ? {analysis:r.analysis} : {error:r.error}, r.status);
    }
    if(url.pathname === '/calls/summarize'){
      if(!env.XAI_API_KEY) return json({error:'XAI_API_KEY not set'}, 500);
      if(!str(body.transcript, 10).trim()) return json({error:'No transcript received.'}, 400);
      const r = await summarize(env, {...body, caller:USERS[who]});
      return json(r.status === 200 ? {note:r.note} : {error:r.error}, r.status);
    }
    return json({error:'Not found'}, 404);
  }catch(e){
    return json({error:'Something went wrong on the server.', detail:String(e && e.message || e).slice(0, 200)}, 500);
  }
}
