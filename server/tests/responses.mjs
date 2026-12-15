// Offline Responses API fixture. Only copied into the codex-test image.
// The real CLI must issue a tool call and send back its executor's output.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';

export async function start() {
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.method !== 'POST' || req.headers.authorization) {
      return res.writeHead(403).end();
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body).input;
    const latest = input.findLastIndex(item => item.role === 'user');
    const question = input[latest]?.content?.at(-1)?.text?.split('用户问题\n\n').at(-1);
    const tool = input.slice(latest + 1).findLast(item => item.type === 'function_call_output');
    const id = randomUUID();
    let item;
    if (tool) {
      const output = String(tool.output);
      const match = output.match(/OBSB_RESULT=(\w+)/);
      if (!match) return res.writeHead(400).end();
      item = { type: 'message', id: 'msg_' + id, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: match[1], annotations: [] }] };
    } else {
      // Static commands; no client text or untrusted file content becomes code.
      const cmd = [
        'set -eu',
        'test "$HOME" = /agent',
        'test ! -e /controller',
        'test ! -e /server',
        'test ! -e /var/run/docker.sock',
        'test -z "${CODEX_API_KEY:-}"',
        'test -z "${OPENAI_API_KEY:-}"',
        'test -z "${CODEX_EXEC_SERVER_URL:-}"',
        'test -f /skills/marker',
        'test "$(cat /skills/marker)" = "$(cut -d_ -f1 /vault/Raw/note.md)"',
        question === 'edit' ? 'printf "_edited" >> /vault/Raw/note.md' : ':',
        question === 'wait' ? 'touch /vault/Raw/running && sleep 60' : ':',
        'printf "OBSB_RESULT=%s\\n" "$(cat /vault/Raw/note.md)"'
      ].join('\n');
      item = { type: 'function_call', id: 'fc_' + id, name: 'exec_command', call_id: 'call_' + id,
        arguments: JSON.stringify({ cmd, yield_time_ms: 10000 }) };
    }
    const response = { id: 'resp_' + id, object: 'response' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    emit('response.created', { response: { ...response, status: 'in_progress' } });
    emit('response.output_item.added', { output_index: 0, item });
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.completed', { response: { ...response, status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } });
    res.end();
  }).listen(9901, '127.0.0.1');
  await once(server, 'listening');
  server.unref();
}
