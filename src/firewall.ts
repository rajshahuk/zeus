import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { run, ZeusError } from './util.ts';

const nft = () => {
  const path = ['/usr/sbin/nft', '/usr/bin/nft', '/sbin/nft'].find((p) => existsSync(p));
  if (!path) throw new ZeusError('Zeus needs nft to keep apps off your private network: sudo apt install nftables');
  return path;
};
export const checkFirewall = () => void nft();

const PRIVATE4 = ['10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/3'];
const PRIVATE6 = ['fc00::/7', 'fe80::/10', 'ff00::/8'];

/** Networks this machine is directly on. They can use public addresses, above all with IPv6. */
const localNetworks = () => Object.values(networkInterfaces()).flat().filter((i) => i && !i.internal && i.cidr).map((i) => i!.cidr!);

/** Rules for inside an app's network: replies, lookups and the internet are allowed, private addresses are not. */
export function renderFirewall(local: string[]): string {
  const set = (all: string[]) => [...new Set(all)].join(', ');
  // 169.254.x.1 is where Podman forwards DNS lookups to this machine's resolver.
  return `table inet zeus {
  set private4 { type ipv4_addr; flags interval; auto-merge; elements = { ${set([...PRIVATE4, ...local.filter((c) => !c.includes(':'))])} } }
  set private6 { type ipv6_addr; flags interval; auto-merge; elements = { ${set([...PRIVATE6, ...local.filter((c) => c.includes(':'))])} } }
  chain output {
    type filter hook output priority 0; policy accept;
    ct state established,related accept
    oifname "lo" accept
    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit } accept
    ip daddr { 169.254.0.1, 169.254.1.1 } meta l4proto { tcp, udp } th dport 53 accept
    ip daddr @private4 reject
    ip6 daddr @private6 reject
  }
}
`;
}

/** Load the rules into a running pod. Its containers lack the privilege to change them. */
export async function applyFirewall(pod: string): Promise<void> {
  const infra = (await run('podman', ['pod', 'inspect', '--format', '{{.InfraContainerID}}', pod])).out;
  const pid = (await run('podman', ['inspect', '--format', '{{.State.Pid}}', infra])).out;
  if (!/^[1-9]\d*$/.test(pid)) throw new ZeusError(`${pod} is not running.`);
  const r = spawnSync('podman', ['unshare', 'nsenter', `--net=/proc/${pid}/ns/net`, nft(), '-f', '-'],
    { input: renderFirewall(localNetworks()), encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) throw new ZeusError(`Could not load the firewall for ${pod}: ${r.error?.message ?? r.stderr}`);
}
