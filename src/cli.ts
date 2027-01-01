#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import * as apps from './apps.ts';
import { applyFirewall } from './firewall.ts';
import { setToken } from './git.ts';
import { getApp, listApps } from './store.ts';
import { printable, ZeusError } from './util.ts';

const HELP = `Usage: zeus <command>
  deploy <https repo link> [--name N] [settings]   create an app and deploy it
  redeploy <app>        fetch, rebuild and swap in the latest commit
  set <app> [settings]  change settings and restart the app
  list | logs <app> | start <app> | stop <app> | restart <app> | rollback <app>
  access <app> <off|tailnet|public>   who can reach the app
  delete <app> [--delete-data]   the app's files are kept unless you add the flag
  token <git host>      save an access token, read from standard input (empty removes it)
  password              set the web page password, read from standard input
  serve                 run the web page on http://127.0.0.1:8600
  install               run the web page as a service and share it on your tailnet
Settings: --branch B --port P --data-path /data --health-path / --memory 512m --cpus 1 --env KEY=VALUE (repeatable)
  --private-network <allow|block>   whether the app can connect to your home network and tailnet (default: block)
  --gpu <allow|block>   whether the app can use the graphics device (default: block)`;

const str = { type: 'string' } as const;
async function main() {
  const { values: v, positionals: [command, target, extra] } = parseArgs({
    allowPositionals: true,
    options: {
      name: str, branch: str, port: str, 'data-path': str, 'health-path': str, memory: str, cpus: str, 'private-network': str, gpu: str,
      env: { type: 'string', multiple: true }, 'delete-data': { type: 'boolean' },
    },
  });
  const settings = (env: Record<string, string>): apps.Settings => {
    for (const pair of v.env ?? []) {
      const at = pair.indexOf('=');
      if (at < 1) throw new ZeusError('Use --env KEY=VALUE.');
      env[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const network = v['private-network'];
    if (network !== undefined && network !== 'allow' && network !== 'block') throw new ZeusError('Use --private-network allow or --private-network block.');
    if (v.gpu !== undefined && v.gpu !== 'allow' && v.gpu !== 'block') throw new ZeusError('Use --gpu allow or --gpu block.');
    const all = {
      branch: v.branch, port: v.port === undefined ? undefined : Number(v.port), dataPath: v['data-path'],
      healthPath: v['health-path'], memory: v.memory, cpus: v.cpus, env,
      privateNetwork: network && network === 'allow',
      gpu: v.gpu && v.gpu === 'allow',
    };
    return Object.fromEntries(Object.entries(all).filter(([, x]) => x !== undefined));
  };
  const echo = (text: string) => void process.stdout.write(printable(text));

  if (command === 'list') {
    for (const a of listApps())
      console.log(`${a.name}\t${await apps.status(a)}\t${a.current?.commit ?? '-'}\t${a.access}\t${a.address || `http://127.0.0.1:${a.hostPort}`}`);
    return;
  }
  if (command === 'serve') return (await import('./server.ts')).serve();
  if (command === 'install') return (await import('./install.ts')).install();
  if (command === 'password') return (await import('./auth.ts')).setPassword(readFileSync(0, 'utf8').replace(/\r?\n$/, ''));
  if (!command || !target) return console.log(HELP);
  switch (command) {
    case 'deploy': {
      const app = await apps.createApp(target, v.name, settings({}));
      await apps.deploy(app.name, echo);
      return console.log(`http://127.0.0.1:${app.hostPort}`);
    }
    case 'redeploy': return void (await apps.deploy(target, echo));
    case 'set':
      await apps.configure(target, settings({ ...getApp(target).env }));
      if (getApp(target).current && !getApp(target).stopped) await apps.start(target);
      return;
    case 'start': case 'restart': return apps.start(target);
    case 'access':
      await apps.setAccess(target, extra as any);
      return console.log(getApp(target).address || 'Not shared.');
    case 'stop': return apps.stop(target);
    case 'rollback': return apps.rollback(target);
    case 'logs': return console.log(printable(await apps.logs(target)));
    case 'firewall': return applyFirewall(`zeus-${target}`); // run by the app's pod service
    case 'delete': return apps.remove(target, v['delete-data']);
    case 'token': return setToken(target, readFileSync(0, 'utf8').trim());
    default: console.log(HELP); process.exitCode = 2;
  }
}

main().catch((e) => {
  console.error(e instanceof ZeusError || e.code?.startsWith('ERR_PARSE_ARGS') ? printable(`Error: ${e.message}`) : e);
  process.exitCode = 1;
});
