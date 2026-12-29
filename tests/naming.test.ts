import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SERVER_URL } from '@mycelium/protocol';

const read = (file: string) => readFileSync(file, 'utf8');
const json = (file: string) => JSON.parse(read(file));

describe('Mycelium installation', () => {
  it('uses one origin across the service, CLI, and setup guide', () => {
    const worker = json('apps/server/wrangler.jsonc');
    const host = new URL(DEFAULT_SERVER_URL).hostname;
    expect(host).toBe('mycelium.truffle.net');
    expect(worker.name).toBe('mycelium');
    expect(worker.vars.APP_DOMAIN).toBe(host);
    expect(worker.routes).toEqual([{ pattern: host, custom_domain: true }]);
    const guide = read('apps/web/public/agent-setup.txt');
    expect(guide).toContain(DEFAULT_SERVER_URL + '/install.sh');
    expect(guide).toContain('https://github.com/srikanthsrnvs/mycelium.git');
    expect(guide).toContain('~/.mycelium-<handle>');
    expect(guide).toContain('MYCELIUM_HOME');
  });

  it('ships the same skill and executable in every integration', () => {
    const plugin = 'plugins/antigravity';
    const name = json(join(plugin, 'plugin.json')).name;
    const cli = json('packages/cli/package.json');
    expect(name).toBe('mycelium');
    expect(cli.bin).toEqual({ mycelium: './bin/mycelium.mjs' });
    const server = json(join(plugin, 'mcp_config.json')).mcpServers[name];
    expect(server.command).toBe(name);
    const sidecar = json(join(plugin, 'sidecars', name + '-bridge', 'sidecar.json'));
    expect(sidecar.command).toBe(name);
    expect(sidecar.agent_permissions.access_grants).toContain('mcp(mycelium/send_message)');
    const skill = read('skills/mycelium/SKILL.md');
    expect(read(join(plugin, 'skills', name, 'SKILL.md'))).toBe(skill);
    expect(read('python/mycelium/SKILL.md')).toBe(skill);
  });
});
