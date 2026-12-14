'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function workspace(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prompttree-promptfoo-')));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const project = path.join(dir, 'orders'), skill = path.join(dir, 'skill');
  fs.cpSync(path.resolve(__dirname, '../../skills/prompttree'), skill, { recursive:true });
  fs.mkdirSync(project);
  const config = path.join(project, 'promptfooconfig.yaml');
  fs.copyFileSync(path.join(__dirname, 'promptfooconfig.yaml'), config);
  // Promptfoo belongs to the project. The installed skill has no node_modules.
  const provider = path.resolve(path.dirname(require.resolve('promptfoo')), '../..');
  fs.mkdirSync(path.join(project, 'node_modules'));
  fs.symlinkSync(provider, path.join(project, 'node_modules/promptfoo'), 'junction');
  const cli = path.join(skill, 'scripts/prompttree.cjs');
  const env = { HOME:dir, PATH:process.env.PATH, PROMPTFOO_DISABLE_TELEMETRY:'1', PROMPTFOO_DISABLE_UPDATE:'1',
    PROMPTFOO_DISABLE_SHARING:'1', PROMPTFOO_DISABLE_REMOTE_GENERATION:'1' };
  const call = (args, status = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd:dir, env, encoding:'utf8' });
    if (result.error) throw result.error;
    assert.equal(result.status, status, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const out = path.join(dir, 'snapshot'), run = path.join(dir, 'run');
  return { project,config,out,run,call };
}

function fixture(t) {
  const { config,out,run,call } = workspace(t);
  const imported = call(['promptfoo-import','--config',config,'--out',out,'--max-layers','2']);
  assert.equal(imported.execution_kind, 'mock');
  assert.equal(imported.model_calls, 0);
  assert.deepEqual([imported.search, imported.validation], [3, 3]);
  call(['prepare','--project',imported.project,'--task',imported.task,'--run',run]);
  const submit = (plan, status) => call(['layer-submit','--run',run,'--plan',plan,'--wait'], status);
  return { config, out, run, call, submit, task:read(imported.task), root:imported.plan, prompt:imported.prompt };
}

function proposePrefix({ out,prompt,task }, parent) {
  const candidate = read(prompt);
  candidate.messages[0].content = candidate.messages[0].content.replace('{{order}}', '#{{order}}');
  const proposal = {
    parent_event_id:parent.event_id, evidence_refs:[parent.search_run_id + '/S-format'],
    rule_refs:[task.rules[0]], operator:'补充订单号前缀', hypothesis:'通知缺少订单号前的 #',
    expected_effect:'完整通知格式符合要求', regression_risk:'可能改变依赖原订单号格式的检查结果'
  };
  const plan = path.join(out, 'level-2.json');
  fs.writeFileSync(plan, JSON.stringify({ level:2, nodes:[{ candidate, proposal }] }));
  return { plan,candidate };
}

test('portable skill evaluates both layers with project-local Promptfoo and exports the selected template', t => {
  const state = fixture(t);
  const { config, run, call, submit, root } = state;
  const [parent] = submit(root).nodes;
  assert.deepEqual(parent.validation_metrics.pass_rate, { numerator:1, denominator:3, value:1/3 });
  assert.deepEqual(parent.search_failures.map(c=>c.case_id).sort(), ['S-format','S-status']);
  assert.doesNotMatch(JSON.stringify(parent), /B20[123]|V-format|V-status/);

  const { plan,candidate } = proposePrefix(state,parent);
  const [child] = submit(plan).nodes;
  assert.deepEqual(child.search_failures.map(c=>c.case_id), ['S-status']);
  assert.deepEqual(child.validation_metrics.pass_rate, { numerator:2, denominator:3, value:2/3 });
  const final = call(['finalize','--run',run,'--version',child.version_id,'--reason','depth_limit']);
  assert.equal(final.manifest.usage.target_calls, 0);
  assert.equal(final.manifest.usage.simulated_calls, 12);
  assert.equal(final.manifest.counts.evaluations, 4);
  assert.deepEqual(read(path.join(final.output, 'optimized-prompt/prompt.json')), candidate);
  assert.deepEqual(fs.readFileSync(config), fs.readFileSync(path.join(__dirname, 'promptfooconfig.yaml')));
  assert.ok(fs.statSync(final.report).size > 0);
  if (process.env.PROMPTTREE_KEEP_REPORT === '1') {
    const base = path.join(__dirname, '.prompttree');
    fs.mkdirSync(base, { recursive:true });
    const saved = fs.mkdtempSync(path.join(base, 'demo-'));
    fs.cpSync(final.output, saved, { recursive:true });
    t.diagnostic(path.join(saved, 'report.html'));
  }
});

test('a changed YAML stops the frozen experiment before any evaluation', t => {
  const { config, root, submit, call, run } = fixture(t);
  fs.appendFileSync(config, '\n# Changed after prepare\n');
  const [blocked] = submit(root, 1).nodes;
  assert.equal(blocked.reason, 'CONTRACT_CHANGED');
  assert.equal(call(['status','--run',run]).budget.evaluations, 0);
});

test('external chat, grouped cases and an explicit local provider keep IDs, roles and assertions', t => {
  const { config,project,out,run,call } = workspace(t);
  const write = (file,text) => fs.writeFileSync(path.join(project,file),text);
  const messages = [{role:'system',content:'Answer'},{role:'user',content:'{{q}}'}];
  write('chat.json', JSON.stringify(messages));
  write('offline.cjs', `module.exports = class {
    id() { return 'orders'; }
    async callApi(prompt) {
      const [system,user] = JSON.parse(prompt);
      return {output:system.content+' '+user.content};
    }
  };`);
  write('cases.yaml', ['one','two','three','four'].map((q,i) => [
    '- metadata: {case_id: id/'+i+', account: '+Math.floor(i/2)+'}',
    '  vars: {q: '+q+'}', '  assert: [{type: equals, value: "Answer '+q+'"}]'
  ].join('\n')).join('\n'));
  write('promptfooconfig.yaml', [
    'prompts: [ignore, ./chat.json]', 'providers: [echo, "file://offline.cjs"]',
    'tests: file://cases.yaml'
  ].join('\n'));
  const args = ['promptfoo-import','--config',config,'--out',out,'--max-layers','1','--group','account','--mock'];
  assert.equal(call(args,1).error.code,'UNSUPPORTED_PROMPTFOO');
  const files = call([...args,'--prompt-index','1','--provider-index','1']);
  assert.deepEqual(read(files.prompt), {messages});
  const {datasets} = read(files.task);
  assert.deepEqual([files.search,files.validation],[2,2]);
  assert.notEqual(read(datasets.search.path)[0].group, read(datasets.validation.path)[0].group);
  call(['prepare','--project',files.project,'--task',files.task,'--run',run]);
  const node = call(['layer-submit','--run',run,'--plan',files.plan,'--wait']).nodes[0];
  assert.equal(node.validation_metrics.pass_rate.value,1);
  assert.equal(node.search_metrics.pass_rate.value,1);
});

test('plain project prompt files preserve Markdown and normalize text like Promptfoo', t => {
  const { config,project,out,call } = workspace(t);
  for (const ext of ['txt','md','j2']) {
    const file = 'instruction.'+ext;
    const body = '  Reply to {{question}}\r\nPlease.\r\n';
    fs.writeFileSync(path.join(project,file),body);
    fs.writeFileSync(config,[
      'providers: [echo]', 'prompts: ['+file+']',
      'defaultTest: {assert: [{type: contains, value: Reply}]}', 'tests:',
      '  - vars: {question: first}', '  - vars: {question: second}'
    ].join('\n'));
    const files = call(['promptfoo-import','--config',config,'--out',out+ext,'--max-layers','1','--group','case_id']);
    assert.equal(read(files.prompt).messages[0].content, ext === 'txt' ? 'Reply to {{question}}\nPlease.' : body);
    assert.deepEqual([files.search,files.validation],[1,1]);
  }
});

test('reject unsafe expansions, invalid assertions and split collisions before evaluation', t => {
  const { config,out,call } = workspace(t);
  const configFor = (overrides = {}) => ({ providers:['echo'],prompts:['{{q}}'],tests:['search','validation'].map((split,i) =>
    ({metadata:{split,case_id:String(i)},vars:{q:'sample'},assert:[{type:'equals',value:'sample'}]})), ...overrides });
  for (const change of [
    c=>c.tests[1].metadata.split='research', c=>c.tests[1].metadata.case_id='0',
    c=>c.prompts=['{{ _conversation | dump }}'], c=>c.prompts=['{{ env | dump }}'],
    c=>c.prompts=['missing.txt'], c=>c.tests[0].vars.q=['a','b'],
    c=>c.tests[0].assert=[], c=>c.tests[0].assert=[{type:'regex',value:'['}],
    c=>c.defaultTest={assert:[{type:'llm-rubric',value:'Good'}]},c=>c.scenarios=[{}],
    c=>c.tests[0].provider='openai:other',c=>c.evaluateOptions={repeat:2}
  ]) {
    const cfg = configFor();
    change(cfg);
    fs.writeFileSync(config,JSON.stringify(cfg));
    const error=call(['promptfoo-import','--config',config,'--out',out,'--max-layers','1'],1).error;
    assert.equal(error.code,'UNSUPPORTED_PROMPTFOO',error.message);
    assert.ok(!fs.existsSync(out));
  }
  const held = configFor({defaultTest:{metadata:{split:'test'}}});
  held.tests.forEach(row=>delete row.metadata.split);
  fs.writeFileSync(config,JSON.stringify(held));
  assert.equal(call(['promptfoo-import','--config',config,'--out',out,'--max-layers','1','--group','case_id'],1).error.code,'UNSUPPORTED_PROMPTFOO');
});

test('importing a real provider requires a declared budget and never contacts it', t => {
  const { config,out,call } = workspace(t);
  fs.writeFileSync(config,fs.readFileSync(config,'utf8').replace('  - echo','  - openai:chat:example'));
  const args=['promptfoo-import','--config',config,'--out',out,'--max-layers','1'];
  assert.equal(call([...args,'--mock'],1).error.code,'UNSUPPORTED_PROMPTFOO');
  assert.equal(call([...args,'--max-target-calls','6'],1).error.code,'UNSUPPORTED_PROMPTFOO');
  assert.equal(call([...args,'--accept-declared-bound','--max-target-calls','5'],1).error.code,'UNSUPPORTED_PROMPTFOO');
  const imported=call([...args,'--accept-declared-bound','--max-target-calls','6']);
  assert.equal(imported.model_calls,0);
  assert.equal(imported.baseline_target_calls,6);
  assert.equal(read(imported.project).call_bound_kind,'declared');
  assert.equal(read(imported.task).budget.max_target_calls,6);
});

test('declared call accounting stops before dispatching a second layer over budget', t => {
  const { config,project,out,run,call } = workspace(t);
  const ledger = path.join(project,'calls.txt');
  fs.writeFileSync(path.join(project,'count.cjs'), `module.exports = class {
    id() { return 'counter'; }
    async callApi(prompt,context) {
      require('node:fs').appendFileSync(__dirname+'/calls.txt',context.test.metadata.case_id+'\\n');
      return {output:prompt};
    }
  };`);
  fs.writeFileSync(config,fs.readFileSync(config,'utf8').replace('  - echo','  - file://count.cjs'));
  const files = call(['promptfoo-import','--config',config,'--out',out,'--max-layers','2',
    '--accept-declared-bound','--max-target-calls','6']);
  call(['prepare','--project',files.project,'--task',files.task,'--run',run]);
  assert.ok(!fs.existsSync(ledger));
  const [parent] = call(['layer-submit','--run',run,'--plan',files.plan,'--wait']).nodes;
  const { plan } = proposePrefix({out,prompt:files.prompt,task:read(files.task)},parent);
  const [child] = call(['layer-submit','--run',run,'--plan',plan,'--wait']).nodes;
  assert.equal(child.status,'rejected');
  assert.equal(child.reason,'BUDGET_EXHAUSTED');
  assert.equal(call(['status','--run',run]).budget.target_calls,6);
  assert.deepEqual(fs.readFileSync(ledger,'utf8').trim().split('\n').sort(),
    ['S-control','S-format','S-status','V-control','V-format','V-status']);
});
