import type { App } from './store.ts';

/** HTML that is already safe. Everything else put into a template is escaped. */
class Safe { text: string; constructor(text: string) { this.text = text; } }
type Part = Safe | string | number | false | null | undefined | Part[];
const show = (p: Part): string =>
  Array.isArray(p) ? p.map(show).join('') : p instanceof Safe ? p.text : p === false || p == null ? ''
    : String(p).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const html = (s: TemplateStringsArray, ...parts: Part[]) => new Safe(s.map((x, i) => x + (i < parts.length ? show(parts[i]) : '')).join(''));

const page = (title: string, body: Safe, signedIn = true) => html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><link rel="stylesheet" href="/style.css"><script src="/app.js" defer></script></head>
<body><header><a href="/">Zeus</a>${signedIn && html`<form method="post" action="/logout"><button class="quiet">Sign out</button></form>`}</header>
<main>${body}</main></body></html>`.text;

const notice = (message?: string) => message ? html`<p class="notice" role="alert">${message}</p>` : '';
const badge = (state: string) => html`<span class="badge" data-state="${state}">${state}</span>`;
const field = (label: string, name: string, value: string | number, extra: Part = '') =>
  html`<label>${label}<input name="${name}" value="${value}" ${extra}></label>`;

const settingsFields = (a?: App) => html`
  ${field('Branch', 'branch', a?.branch ?? '', html`placeholder="default branch"`)}
  ${field('Port the app listens on', 'port', a?.port || '', html`type="number" min="1" max="65535" placeholder="automatic"`)}
  ${field('Data folder in the container', 'dataPath', a?.dataPath ?? '/data')}
  ${field('Health check path', 'healthPath', a?.healthPath ?? '/')}
  ${field('Memory limit', 'memory', a?.memory ?? '512m')}
  ${field('CPU limit', 'cpus', a?.cpus ?? '1')}
  <label class="wide"><input type="checkbox" name="privateNetwork" value="yes" ${a?.privateNetwork && 'checked'}> Let the app connect to your home network and tailnet</label>
  <label class="wide"><input type="checkbox" name="gpu" value="yes" ${a?.gpu && 'checked'}> Let the app use the graphics device, for example to encode video</label>
  <label class="wide">Environment variables, one KEY=VALUE per line
  <textarea name="env" rows="4" spellcheck="false">
${Object.entries(a?.env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n')}</textarea></label>`;

export const loginPage = (ready: boolean, message?: string) => page('Sign in - Zeus', html`<h1>Sign in</h1>${notice(message)}
  ${ready ? html`<form method="post" action="/login" class="stack"><label>Password<input type="password" name="password" autocomplete="current-password" required autofocus></label>
  <button>Sign in</button></form>` : html`<p>No password is set yet. On the server, run <code>zeus password</code>, type one, press Enter, then Ctrl-D.</p>`}`, false);

export type Row = { app: App; state: string };
export const homePage = (rows: Row[], hosts: string[], message?: string) => page('Zeus', html`${notice(message)}
  <h1>Apps</h1>
  ${rows.length ? html`<ul class="apps">${rows.map(({ app, state }) => html`<li><a href="/apps/${app.name}">${app.name}</a>
    <span data-live="${app.name}">${badge(state)}</span><span class="muted">${app.access === 'off' ? 'not shared' : app.access}</span>
    ${app.address && html`<a href="${app.address}" rel="noreferrer">${app.address.replace('https://', '')}</a>`}</li>`)}</ul>`
    : html`<p class="muted">Nothing deployed yet.</p>`}
  <section><h2>Deploy an app</h2><form method="post" action="/apps" class="grid">
    <label class="wide">Git repo link<input name="repo" type="url" required placeholder="https://github.com/you/app"></label>
    ${field('Name', 'name', '', html`placeholder="taken from the repo"`)}
    <details class="wide"><summary>Settings</summary><div class="grid">${settingsFields()}</div></details>
    <button>Deploy</button></form>
    <p class="muted">The repo needs a Dockerfile in its top folder.</p></section>
  <section><h2>Access tokens for private repos</h2>
    <p class="muted">${hosts.length ? `Saved for: ${hosts.join(', ')}` : 'None saved.'}</p>
    <form method="post" action="/tokens" class="grid">${field('Git host', 'host', 'github.com', html`required`)}
    <label>Token<input type="password" name="token" autocomplete="off" placeholder="leave empty to remove"></label><button>Save token</button></form></section>`);

const action = (name: string, verb: string, label: string, quiet = true) =>
  html`<form method="post" action="/apps/${name}/${verb}"><button class="${quiet ? 'quiet' : ''}">${label}</button></form>`;

export const appPage = (a: App, state: string, message?: string) => page(`${a.name} - Zeus`, html`
  <div id="problem">${notice(message)}</div>
  <h1>${a.name} <span data-live="${a.name}">${badge(state)}</span></h1>
  <dl><dt>Repo</dt><dd>${a.repo}</dd><dt>Version</dt><dd>${a.current ? `${a.current.commit}, deployed ${a.current.at.slice(0, 16).replace('T', ' ')} UTC` : 'none'}</dd>
  <dt>On this machine</dt><dd>http://127.0.0.1:${a.hostPort}</dd>
  <dt>Shared at</dt><dd>${a.address ? html`<a href="${a.address}" rel="noreferrer">${a.address}</a> (${a.access})` : 'not shared'}</dd>
  <dt>Last deploy</dt><dd>${a.lastDeploy?.message ?? 'none'}</dd></dl>
  <div class="actions">${action(a.name, 'deploy', 'Deploy latest commit', false)}
    ${a.current && [action(a.name, 'start', a.stopped ? 'Start' : 'Restart'), !a.stopped && action(a.name, 'stop', 'Stop')]}
    ${a.previous && action(a.name, 'rollback', `Roll back to ${a.previous.commit}`)}</div>
  ${a.current && html`<section><h2>Who can reach it</h2><form method="post" action="/apps/${a.name}/access" class="choices">
    ${[['off', 'Only this machine'], ['tailnet', 'My tailnet'], ['public', 'Anyone on the internet']].map(([v, label]) =>
      html`<label><input type="radio" name="access" value="${v}" ${a.access === v && 'checked'}> ${label}</label>`)}<button>Change access</button></form></section>`}
  <section><h2>App logs</h2><pre data-log="/apps/${a.name}/logs"></pre><h2>Last deploy log</h2><pre data-log="/apps/${a.name}/deploy-log"></pre></section>
  <section><h2>Settings</h2><form method="post" action="/apps/${a.name}/settings" class="grid">${settingsFields(a)}<button>Save and restart</button></form>
    <p class="muted">A new branch is used at the next deploy.</p></section>
  <section class="danger"><h2>Delete</h2><form method="post" action="/apps/${a.name}/delete" class="stack">
    <label><input type="checkbox" name="data" value="yes"> Also delete everything in its data folder. This cannot be undone.</label>
    <label>Type <strong>${a.name}</strong> to confirm<input name="confirm" autocomplete="off" required></label><button>Delete app</button></form></section>`);

export const STYLE = `:root{color-scheme:light dark;--line:light-dark(#d5d8dc,#3a3f45);--muted:light-dark(#5b636c,#a0a8b0);--accent:light-dark(#1d5fa8,#7db4ee);--on:light-dark(#fff,#10161c)}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,sans-serif;background:light-dark(#fff,#16191c);color:light-dark(#1b1f23,#e6e9ec)}
header,main{max-width:56rem;margin:auto;padding:1rem}header{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--line)}header>a{font-weight:700;color:inherit;text-decoration:none}
h1{font-size:1.5rem}h2{font-size:1.1rem;margin:0 0 .75rem}section{border-top:1px solid var(--line);margin-top:2rem;padding-top:1.25rem}a{color:var(--accent);overflow-wrap:anywhere}.muted{color:var(--muted)}
.apps{list-style:none;padding:0}.apps li{display:flex;flex-wrap:wrap;gap:.25rem 1rem;padding:.75rem 0;border-bottom:1px solid var(--line)}.apps li>a:first-child{font-weight:600;min-width:9rem}
.badge{font-size:.8rem;font-weight:600;padding:.1rem .5rem;border:1px solid currentColor;border-radius:4px;color:var(--muted)}.badge[data-state=running]{color:light-dark(#187a3c,#6fd08f)}.badge[data-state=failed],.badge[data-state="deploy failed"]{color:light-dark(#b3261e,#ff938a)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(15rem,1fr));gap:.9rem;align-items:end}.wide{grid-column:1/-1}.stack{display:grid;gap:.9rem;max-width:28rem}.actions,.choices{display:flex;flex-wrap:wrap;gap:.6rem 1.2rem;align-items:center}
label{display:block;font-size:.9rem}input:not([type=radio]):not([type=checkbox]),textarea{display:block;width:100%;font:inherit;padding:.45rem .6rem;margin-top:.2rem;border:1px solid var(--line);border-radius:4px;background:transparent;color:inherit}textarea{font-family:ui-monospace,monospace;font-size:.85rem}
button{font:inherit;font-weight:600;padding:.45rem 1rem;border:1px solid var(--accent);border-radius:4px;background:var(--accent);color:var(--on);cursor:pointer;justify-self:start}button.quiet{background:transparent;color:var(--accent)}.danger button{background:light-dark(#b3261e,#ff938a);border-color:transparent}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}dl{display:grid;grid-template-columns:max-content 1fr;gap:.3rem 1rem}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
pre{max-height:20rem;overflow:auto;padding:.75rem;border:1px solid var(--line);border-radius:4px;font-size:.8rem;white-space:pre-wrap;overflow-wrap:anywhere}.notice{padding:.75rem 1rem;border:1px solid light-dark(#b3261e,#ff938a);border-radius:4px}
@media(max-width:32rem){dl{grid-template-columns:1fr}dd{margin-bottom:.5rem}}`;

export const SCRIPT = `const logs=[...document.querySelectorAll('[data-log]')],live=[...document.querySelectorAll('[data-live]')];let wasBusy=false;
async function tick(){
  if(!document.hidden)try{
    const r=await fetch('/status');if(r.redirected||!r.ok){location.href='/login';return}
    const all=await r.json();
    for(const el of live){const s=all[el.dataset.live];if(!s){if(logs.length)location.href='/';continue}
      const b=el.firstElementChild;b.textContent=b.dataset.state=s.busy||s.state;
      if(logs.length){const box=document.getElementById('problem');
        if(wasBusy&&!s.busy&&!document.querySelector('form :focus')){location.reload();return}
        wasBusy=!!s.busy;if(s.error&&!box.firstElementChild){const p=document.createElement('p');p.className='notice';p.setAttribute('role','alert');p.textContent=s.error;box.append(p)}}}
    for(const el of logs){const t=await(await fetch(el.dataset.log)).text();if(t!==el.textContent){const end=el.scrollTop+el.clientHeight>=el.scrollHeight-20;el.textContent=t;if(end)el.scrollTop=el.scrollHeight}}
  }catch{}
  setTimeout(tick,2000)}
if(live.length)tick();`;
