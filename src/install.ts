import { chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hasPassword } from './auth.ts';
import { PORT } from './server.ts';
import { systemctl } from './units.ts';
import { run, writePrivate } from './util.ts';

export async function install(): Promise<void> {
  const cli = join(import.meta.dirname, 'cli.ts');
  const command = join(homedir(), '.local/bin/zeus');
  writePrivate(command, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`);
  chmodSync(command, 0o755);
  writePrivate(join(homedir(), '.config/systemd/user/zeus.service'), `[Unit]
Description=Zeus web page

[Service]
ExecStart="${process.execPath}" "${cli}" serve
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`);
  await systemctl('daemon-reload');
  await systemctl('enable', 'zeus.service');
  await systemctl('restart', 'zeus.service');
  // "serve" is tailnet only. Zeus never turns on Funnel for its own page.
  await run('tailscale', ['serve', '--bg', `--https=${PORT}`, `http://127.0.0.1:${PORT}`]);
  const self = JSON.parse((await run('tailscale', ['status', '--json', '--peers=false'])).out).Self.DNSName.replace(/\.$/, '');
  console.log(`Zeus is running at https://${self}:${PORT}`);
  if (!hasPassword()) console.log('Set a password before signing in: zeus password');
}
