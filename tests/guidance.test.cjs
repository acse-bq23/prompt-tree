'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const skill = path.join(root, 'skills/prompttree');

test('entry points respect read-only requests and frozen experiments', () => {
  const main = fs.readFileSync(path.join(skill,'SKILL.md'),'utf8');
  const prompt = fs.readFileSync(path.join(skill,'agents/openai.yaml'),'utf8');
  const task = fs.readFileSync(path.join(skill,'assets/long-task.md'),'utf8');
  assert.match(main, /只读[^\n]*不调用评测器/);
  assert.match(main, /恢复已有实验[^\n]*冻结合同/);
  assert.match(prompt, /\$prompttree.*已确认.*预算/);
  assert.match(task, /冻结.*max_layers/);
  assert.match(task, /unknown_execution/);
  for (const [,link] of main.matchAll(/\]\((references\/[^)#]+)(?:#[^)]*)?\)/g)) {
    assert.ok(fs.existsSync(path.join(skill,link)),link);
  }
});

test('guidance covers both manifest states and test imports preserve the locked selection', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'prompttree-guidance-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  for (const location of ['skills/prompttree','examples/label-routing']) {
    fs.cpSync(path.join(root,location),path.join(dir,location),{
      recursive:true, filter:p => path.basename(p) !== '.prompttree'
    });
  }
  const run = require(path.join(dir,'examples/label-routing/demo.cjs')).prepare();
  const cli = path.join(dir,'skills/prompttree/scripts/prompttree.cjs');
  const call = (...args) => JSON.parse(execFileSync(process.execPath,[cli,...args,'--run',run],{encoding:'utf8'}));
  const write = (file,value) => {
    const target = path.join(dir,file);
    fs.writeFileSync(target,JSON.stringify(value));
    return target;
  };
  const plan = write('root.json',{level:1,nodes:[{}]});
  const [node] = call('layer-submit','--plan',plan,'--wait').nodes;
  const version = node.version_id;
  const locked = call('finalize','--version',version,'--reason','operator_stop').manifest;
  assert.equal(locked.test_status,'not_tested');

  // Synthetic receipt exercises the project's real-result schema without calling a provider.
  const {hash} = require('../skills/prompttree/lib/core.cjs');
  const {rendered} = JSON.parse(fs.readFileSync(path.join(run,'versions',version+'.json')));
  write('held.json',[{case_id:'held-out'}]);
  write('receipt.json',{version_id:version,template_hash:hash(rendered),request_id:'synthetic-test-1',
    execution_kind:'real',status:'succeeded',split:'test',case_ids:['held-out'],
    coverage:{expected:1,completed:1,failed:0},usage:{target_calls:1},
    metrics:{exact_set:{numerator:1,denominator:1,value:1}}});
  write('index.json',{receipts:[{version_id:version,round:1,result:'receipt.json'}]});
  const report = write('plan.json',{experiment:locked.experiment_id,metric:'exact_set',
    dataset:'held.json',rounds:1,indexes:['index.json']});
  const updated = call('report-test','--plan',report).manifest;
  assert.equal(updated.test_status,'project_reported');
  assert.equal(updated.version_id,version);
  assert.equal(updated.release_decision,null);
  for (const file of ['SKILL.md','assets/long-task.md']) {
    const text = fs.readFileSync(path.join(skill,file),'utf8');
    for (const m of [locked,updated]) assert.ok(text.includes(m.test_status),file+' missing '+m.test_status);
  }
});
