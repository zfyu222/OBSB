// Runs only inside a fresh controller, without a Vault or any host environment.
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const agent = process.argv[2];
const config = ['-c', 'cli_auth_credentials_store="file"'];
const login = {
  codex: ['codex', ...config, 'login', '--device-auth'],
  codebuddy: ['codebuddy'],
  antigravity: ['agy', 'login', '--no-browser']
};

// CodeBuddy's print mode can exit zero even when signed out. ACP session/new
// checks authentication without submitting a model prompt. Discard all details.
async function buddySignedIn() {
  const child = spawn('codebuddy', ['--acp', '--strict-mcp-config', '--tools', ''], {
    stdio: ['pipe', 'pipe', 'ignore'], timeout: 15000
  });
  child.stdin.on('error', () => {});
  child.on('error', () => {});
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  try {
    send(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
    for await (const line of createInterface({ input: child.stdout })) {
      let response;
      try { response = JSON.parse(line); } catch { continue; }
      if (response.id === 1 && response.result?.protocolVersion === 1) {
        send(2, 'session/new', { cwd: '/vault', mcpServers: [] });
      }
      if (response.id === 2) return !!response.result?.sessionId && !response.error;
    }
    return false;
  } finally { child.kill('SIGKILL'); }
}

if (!Object.hasOwn(login, agent)) process.exit(1);
if (process.argv[3] === 'login') {
  const [file, ...args] = login[agent];
  process.exit(spawnSync(file, args, { stdio: 'inherit' }).status ?? 1);
}
let signedIn;
if (agent === 'codebuddy') signedIn = await buddySignedIn();
else {
  const result = spawnSync(login[agent][0], agent === 'codex'
    ? [...config, 'login', 'status'] : ['login', '--status'], { encoding: 'utf8', timeout: 15000 });
  signedIn = result.status === 0 && (agent !== 'codex' || /^Logged in using ChatGPT\b/im.test(result.stderr));
}
console.log(signedIn ? 'signed-in' : 'signed-out');
