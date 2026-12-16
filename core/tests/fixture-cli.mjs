// Spawned by cli.test.mjs. No network, model account or real vault is used.
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const [agent, ...args] = process.argv.slice(2);
for (const key of ['CODEBUDDY_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY']) {
  assert.equal(process.env[key], undefined);
}
if (args.join(' ') === 'login status') {
  console.error(process.env.OBSB_TEST_NON_SUBSCRIPTION ? 'Logged in using access token' : 'Logged in using ChatGPT');
  process.exit(0);
}
if (args[0] === '--version') {
  console.log(agent + ' 1.2.3');
  process.exit(0);
}
if (['acp','--acp'].includes(args[0])) {
  const server=args.includes('--tools');
  const custom=args.includes('--agents') && JSON.parse(args[args.indexOf('--agents')+1]).obsb;
  const mode=process.env.OBSB_FIXTURE_RULES;
  if (mode==='unsupported' && custom && !server) process.exit(2);
  let instructions=custom?.prompt;
  if (custom && server) assert.deepEqual(custom.tools,[]);
  if (custom && !server) assert.equal(custom.tools,undefined);
  if (custom && custom.prompt.includes('private-marker')) {
    assert(!process.connected);
    assert(!process.execArgv.join(' ').includes('private-marker'));
    if (process.platform === 'linux') assert(!(await readFile('/proc/self/cmdline','utf8')).includes('private-marker'));
  }
  if (server) {
    assert.equal(args[args.indexOf('--tools')+1],'');
    assert.ok(!args.includes('--dangerously-skip-permissions'));
  } else assert.ok(args.includes('--dangerously-skip-permissions'));
  const emit=x=>console.log(JSON.stringify({jsonrpc:'2.0',...x}));
  let n=0, sessionId, resumed=false, count=0;
  const update=(update,id=sessionId)=>emit({method:'session/update',params:{sessionId:id,update}});
  const chunk=(text,id)=>update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}},id);
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params}=JSON.parse(line);
    if (method==='initialize') emit({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,
      _meta:mode==='unsupported'?{}:{antigravity:{systemPrompt:{append:true}}}}}});
    if (method==='session/new' || method==='session/load') {
      if (agent==='antigravity') instructions=params._meta?.antigravity?.systemPrompt?.append;
      if (mode==='reject' && instructions) {emit({id,error:{code:-32602}});continue;}
      resumed=!!params.sessionId;
      sessionId=server?(sessionId && !resumed ? 'other-process-session':'one-process'):
        params.sessionId ?? (++count===1 ? 'session-test' : 'session-' + count);
      n=0;
      if (resumed) chunk('history');
      emit({id,result:{sessionId}});
    }
    if (method==='session/set_model') emit({id,result:{}});
    if (method!=='session/prompt') continue;
    const input=params.prompt[0].text;
    const question=input.split('用户问题\n\n').at(-1);
    if (question==='compact-test') update({sessionUpdate:'compaction_update',status:'completed'});
    if (question==='wait') continue;
    if (question==='empty') { emit({id,result:{stopReason:'end_turn'}}); continue; }
    update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'secret'}});
    chunk('other thread','other');
    if (server) {
      if (n===1) assert.match(input,/private tool result/);
      chunk(JSON.stringify(n++===0?{command:'cat Raw/private.md'}:{answer:n===2?'完整正文':'续接正文'}));
    } else {
      if (question==='inspect') {
        chunk(JSON.stringify({instructions,input}));
        emit({id,result:{stopReason:'end_turn'}});
        continue;
      }
      if (resumed) assert.ok((instructions || input).includes('公共 Skills') && ['compact-test','again'].includes(question));
      if (question==='getpid' || question==='again' && count>1) chunk(String(process.pid));
      else chunk(await readFile('Raw/测试.md','utf8'));
      chunk(' '+question);
    }
    const cached_tokens=server?2:question==='unknown'?undefined:resumed?42:0;
    update({sessionUpdate:'usage_update',_meta:{usage:{prompt_tokens:30,completion_tokens:8,prompt_tokens_details:{cached_tokens}}}});
    emit({id,result:{stopReason:'end_turn'}});
  }
  process.exit(0);
}
if (agent === 'codex' && args[0] === 'app-server') {
  const threadId = 'session-test', turnId = 'live';
  const emit = message => console.log(JSON.stringify(message));
  const notify = (method, params) => emit({ method, params: { threadId, turnId, ...params } });
  let resumed=false, instructions;
  for await (const line of createInterface({input:process.stdin})) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') emit({ id, result: {} });
    if (method === 'thread/start' || method === 'thread/resume') {
      instructions=params.developerInstructions;
      if (process.env.OBSB_FIXTURE_RULES==='reject' && instructions) {
        emit({id,error:{code:-32602}});continue;
      }
      resumed=method==='thread/resume';
      if (resumed) assert.equal(params.threadId, threadId);
      emit({id, result:{thread:{id:threadId}}});
    }
    if (method === 'turn/start') {
      emit({id, result:{turn:{id:turnId}}});
      const q=params.input[0].text.split('用户问题\n\n').at(-1);
      if (q==='compact-test') notify('item/completed',{item:{type:'contextCompaction'}});
      const answer=q==='inspect'?JSON.stringify({instructions,input:params.input[0].text}):
        q==='getpid'?String(process.pid):q==='测试'?'用户可见':await readFile('Raw/测试.md','utf8')+' '+q;
      for (const [phase, text] of [['commentary','hidden'],['final_answer',answer]]) {
        const item = {id:phase, type:'agentMessage', phase};
        notify('item/started',{item});
        notify('item/agentMessage/delta',{itemId:phase,delta:text});
        notify('item/agentMessage/delta',{itemId:phase,threadId:'other',delta:'hidden'});
        notify('item/completed',{item:{...item,text}});
      }
      notify('thread/tokenUsage/updated',{tokenUsage:{last:{cachedInputTokens:q==='unknown'?undefined:q==='测试'||resumed?42:0}}});
      notify('turn/completed',{turn:{id:turnId,status:'completed'}});
    }
  }
  process.exit(0);
}
if (['debug models', '--help', 'models'].includes(args.join(' '))) {
  if (args.join(' ') === 'debug models') console.log(JSON.stringify({ models: [
    {slug:'model-1', visibility:'list'}, {slug:'hidden', visibility:'hide'}, {slug:'--unsafe', visibility:'list'}
  ] }));
  if (args[0] === '--help') console.log('  --model <model>  Currently supported: (model-1, model-1, bad id)');
  if (args[0] === 'models') console.log('Fetching available models...\nmodel-1\tExample title\n--flag\tBad');
  process.exit(0);
}
let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;
if (agent === 'antigravity') prompt = JSON.parse(prompt).message.content;
const question = prompt.split('用户问题\n\n').at(-1);
const flag = { codex: 'resume', codebuddy: '--resume', antigravity: '--conversation' }[agent];
const resumed = args.includes(flag);
assert.equal(resumed, question === 'again');
if (resumed) {
  assert.equal(args[args.indexOf(flag) + 1], 'session-test');
  assert.ok(prompt.includes('公共 Skills') && prompt.endsWith('用户问题\n\nagain'));
} else {
  assert.ok(prompt.includes('"name":"knowledge-qa"'));
  assert.ok(prompt.includes('"name":"mindmap-reading"'));
  assert.ok(prompt.includes('"name":"note-editing"'));
  assert.ok(prompt.includes('终端全文搜索'));
  assert.ok(prompt.includes('公共 Skills'));
}
if (question === 'switch') {
  assert.ok(prompt.includes('临时笔记 first'));
  assert.ok(!prompt.includes('"private":"hidden"'));
}
if (['first','again','switch'].includes(question)) assert.match(args[args.indexOf('--model') + 1], /^model-[12]$/);
assert.ok(!prompt.includes('vault/Raw'));
assert.ok(!args.join(' ').includes(question));
assert.ok(!args.includes('--dangerously-bypass-hook-trust'));
if (agent === 'codex') {
  assert.ok(args.includes('--skip-git-repo-check'));
  assert.equal(args[args.indexOf('--sandbox') + 1], 'danger-full-access');
  assert.equal(args[args.indexOf('--ask-for-approval') + 1], 'never');
  assert.equal(args.at(-1), '-');
} else if (agent === 'codebuddy') {
  assert.ok(args.includes('-p'));
  assert.ok(!args.includes('--tools'));
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.equal(args[args.indexOf('--output-format') + 1], args.includes('--no-session-persistence') ? 'text' :
    args.includes('--include-partial-messages') ? 'stream-json' : 'json');
} else {
  assert.ok(!args.includes('--sandbox'));
  assert.ok(!args.includes('plan'));
  assert.ok(args.includes('--dangerously-skip-permissions'));
}
if (question === 'wait') setInterval(() => {}, 60000);
else if (question === 'fail') {
  console.error('private stderr');
  process.exitCode = 7;
} else if (question === 'malformed') console.log('{invalid JSON');
else if (question === 'empty') console.log('');
else {
  const note = await readFile('Raw/测试.md', 'utf8');
  const answer = note + ' ' + question;
  const cached = question === 'unknown' ? undefined : resumed ? 42 : 0;
  if (agent === 'codex') {
    const emit = event => console.log(JSON.stringify(event));
    emit({ type: 'thread.started', thread_id: 'session-test' });
    emit({ type: 'item.completed', item: { type: 'command_execution', text: 'private trace' } });
    emit({ type: 'item.completed', item: { type: 'agent_message', text: answer } });
    if (question !== 'partial') emit({ type: question === 'failed-turn' ? 'turn.failed' : 'turn.completed', usage: { cached_input_tokens: cached } });
  } else if (agent === 'antigravity') {
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: answer,
      conversation_id: 'session-test', usage: { cache_read_tokens: cached } } }));
  } else if (args.includes('stream-json')) {
    const emit = (type, text, parent_tool_use_id = null) => JSON.stringify({
      type: 'stream_event', event: { type: 'content_block_delta', delta: { type, text } }, parent_tool_use_id
    }) + '\n';
    process.stdout.write(emit('thinking_delta', 'hidden') + emit('text_delta', 'subagent', 'tool'));
    const buf = Buffer.from(emit('text_delta', note));
    const split = buf.indexOf(Buffer.from(note)) + 1;
    process.stdout.write(buf.subarray(0, split));
    await new Promise(r => setTimeout(r, 15));
    process.stdout.write(buf.subarray(split));
    process.stdout.write(emit('text_delta', ' ' + question));
    console.log(JSON.stringify({type:'assistant', message:{text:answer}}));
    console.log(JSON.stringify({type:'result', subtype:'success', result:answer, session_id:'session-test', usage:{cache_read_input_tokens:cached}}));
  } else if (args.includes('json')) {
    console.log(JSON.stringify([{ type: 'message' }, { type: 'result', subtype: 'success', is_error: false,
      session_id: 'session-test', result: answer, usage: { cache_read_input_tokens: cached } }]));
  } else console.log(answer);
}
