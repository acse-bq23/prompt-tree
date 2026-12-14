'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const C = require('./core.cjs');
const { splitExamples } = require('./intake.cjs');

const supported = (ok, message) => C.check(ok, 'UNSUPPORTED_PROMPTFOO', message);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = value => Array.isArray(value) ? value : [value];

function only(value, allowed, where) {
  supported(object(value), where + ' must be an object');
  for (const key of Object.keys(value)) supported(allowed.includes(key), 'Unsupported ' + where + ' field: ' + key);
}

function select(items, index, flag) {
  const choices = list(items);
  const i = index === undefined && choices.length === 1 ? 0 : Number(index);
  supported(Number.isSafeInteger(i) && i >= 0 && i < choices.length && choices[i] != null,
    'Select one configured entry with --' + flag + ' (zero-based)');
  return choices[i];
}

function runtime(config) {
  try {
    const entry = createRequire(config).resolve('promptfoo');
    const manifest = path.resolve(path.dirname(entry), '../../package.json');
    const pkg = C.readJSON(manifest);
    if (pkg.name !== 'promptfoo') throw new Error();
    // Use the project's YAML parser so the portable skill has no install step.
    const yaml = createRequire(entry).resolve('js-yaml');
    return { entry, manifest, yaml, version:pkg.version };
  } catch {
    throw new C.ToolError('MISSING_PROMPTFOO', 'Install promptfoo locally in the target project (tested with promptfoo@0.128.0)');
  }
}

function readFile(file, sdk) {
  supported(fs.statSync(file).size <= 32 * 1024 * 1024, 'Use a file smaller than 32 MiB');
  const text = fs.readFileSync(file, 'utf8');
  if (/\.(md|j2)$/i.test(file)) return text;
  if (/\.txt$/i.test(file)) {
    const lines = text.split(/\r?\n/);
    supported(!lines.some(s => s.trim() === (process.env.PROMPTFOO_PROMPT_SEPARATOR || '---')),
      'Select a text file with one prompt');
    return lines.join('\n').trim();
  }
  try {
    if (/\.json$/i.test(file)) return JSON.parse(text.replace(/^\uFEFF/,''));
    const yaml = require(sdk.yaml);
    return yaml.load(text, yaml.mergeTag ? { schema:yaml.CORE_SCHEMA.withTags(yaml.mergeTag) } : {});
  } catch {
    throw new C.ToolError('INVALID_PROMPTFOO', 'Invalid YAML or JSON in ' + path.basename(file));
  }
}

function checkVariables(value) {
  supported(!/\{\{[^{}]*\b(?:env|_conversation|_history)\b|\{%/.test(JSON.stringify(value)),
    'Use static templates and independent examples without environment or conversation references');
}

function promptTemplate(raw) {
  checkVariables(raw);
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try { const parsed = JSON.parse(raw); if (Array.isArray(parsed)) raw = parsed; } catch {}
  }
  const chat = Array.isArray(raw);
  const messages = chat ? raw : [{ role:'user',content:raw }];
  C.validateRendered({ messages });
  for (const m of messages) {
    only(m,['role','content'],'message');
    supported(m.content.trim() && !/^\s*(?:exec:|[a-z]+:\/\/)/i.test(m.content),
      'Provide one static text or chat prompt');
  }
  const editable = messages.flatMap((m,i)=>['system','developer','user'].includes(m.role) ? ['/messages/'+i+'/content'] : []);
  supported(editable.length, 'No editable instruction');
  return { candidate:{ messages }, chat, editable };
}

const deterministic = new Set(['equals','contains','icontains','starts-with',
  'contains-any','contains-all','icontains-any','icontains-all','regex','is-json','contains-json']);
function validateTest(test) {
  only(test,['description','vars','metadata','assert','threshold','options'],'test');
  if (test.options !== undefined) only(test.options,['disableConversationVar'],'test options');
  supported(object(test.vars || {}) && object(test.metadata || {}), 'Use static vars and metadata');
  for (const value of Object.values(test.vars || {})) {
    supported(['string','number','boolean'].includes(typeof value), 'Expand each variable combination into one test before import');
  }
  supported(Array.isArray(test.assert ?? []), 'Use an assertion list');
  for (const a of test.assert || []) {
    only(a,['type','value','threshold','weight','metric'],'assertion');
    const type = typeof a.type === 'string' && a.type.replace(/^not-/,'');
    supported(deterministic.has(type),
      'Use deterministic assertions. Model graders, external scripts and unknown assertions are unsupported');
    if (!type.endsWith('-json')) supported(a.value != null, 'Missing assertion value');
    if (type === 'regex') {
      supported(typeof a.value === 'string' && a.value && !a.value.includes('{{'), 'Use a static regular expression');
      try { new RegExp(a.value); } catch { supported(false, 'Invalid regular expression'); }
    }
  }
  checkVariables(test);
  supported(!JSON.stringify(test).includes('file://'), 'Use literal test data and static assertions');
}

function loadSuite(config, options) {
  const workspace = path.dirname(config), sdk = runtime(config);
  const sources = new Set([config,sdk.manifest,sdk.entry,sdk.yaml]);
  const resolve = (ref, extensions) => {
    const file = path.resolve(workspace, ref.replace(/^file:\/\//,''));
    supported(extensions.includes(path.extname(file).toLowerCase()) && !/[*?]/.test(file), 'Unsupported file reference');
    supported(fs.existsSync(file) && fs.statSync(file).isFile(), 'Missing referenced file: ' + path.basename(file));
    sources.add(file);
    return file;
  };
  const cfg = readFile(config,sdk);
  only(cfg,['description','tags','prompts','providers','tests','defaultTest','sharing','outputPath','evaluateOptions','$schema'],'config');
  only(cfg.evaluateOptions ?? {},['maxConcurrency','delay','cache','showProgressBar'],'evaluateOptions');
  const provider = select(cfg.providers,options['provider-index'],'provider-index');
  if (object(provider)) only(provider,['id','config','label','delay'],'provider');
  const id = typeof provider === 'string' ? provider : provider?.id;
  supported(typeof id === 'string' && !/[{}]/.test(id) && /^(echo$|file:\/\/|openai:|anthropic:|ollama:|http[s]?:)/.test(id),
    'Select echo, a local JS provider, OpenAI, Anthropic, Ollama or HTTP');
  if (id.startsWith('file://')) resolve(id,['.js','.mjs','.cjs']);
  supported(!/file:\/\/|"(?:tools|functions|linkedTargetId|transform|transformResponse|sessionParser|responseParser|requestTransform)"\s*:/.test(
    JSON.stringify(provider.config || {})), 'Use a static single-call provider configuration');
  let raw = select(cfg.prompts,options['prompt-index'],'prompt-index');
  if (object(raw)) {
    only(raw, ['raw','label','id'], 'prompt');
    raw = raw.raw ?? raw.id;
  }
  const promptSources = [config];
  const filePattern = /^(?:file:\/\/|\.{1,2}\/)|\.(?:md|j2|txt|jsonl?|ya?ml|py|[cm]?[jt]s)(?::\w+)?$/i;
  if (typeof raw === 'string' && !raw.includes('\n') &&
      (filePattern.test(raw) || fs.existsSync(path.resolve(workspace,raw)))) {
    const file = resolve(raw,['.txt','.md','.j2','.json','.yaml','.yml']);
    raw = readFile(file,sdk);
    if (/\.(json|ya?ml)$/i.test(file)) supported(Array.isArray(raw),'Use a JSON or YAML chat message array');
    promptSources.push(file);
  }
  const template = promptTemplate(raw);
  const defaults = cfg.defaultTest ?? {};
  validateTest(defaults);
  const tests = list(cfg.tests).flatMap(item => typeof item === 'string'
    ? readFile(resolve(item,['.json','.yaml','.yml']),sdk) : [item]);
  const ids = new Set();
  const rows = tests.map((test,i) => {
    validateTest(test);
    supported(test.assert?.length || defaults.assert?.length, 'Every test needs an assertion');
    const metadata = { ...defaults.metadata,...test.metadata };
    const case_id = metadata.case_id ?? 'case-' + (i+1);
    supported(typeof case_id === 'string' && case_id.trim() && !ids.has(case_id), 'Use unique, nonempty metadata.case_id strings');
    ids.add(case_id);
    return { case_id, test:{ ...test,metadata:{ ...metadata,case_id } } };
  });
  for (const name of ['package-lock.json','pnpm-lock.yaml','yarn.lock','bun.lock']) {
    const file = path.join(workspace,name);
    if (fs.existsSync(file)) sources.add(file);
  }
  return { sdk, workspace, provider, id, defaults, rows, evaluation:cfg.evaluateOptions || {},
    template, promptSources, sources:[...sources] };
}

function snapshots(rows, group, out) {
  if (group) {
    supported(rows.every(r=>r.test.metadata.split === undefined), 'Do not override existing metadata.split assignments with --group');
    const grouped = rows.map(row=>({ ...row,group:group === 'case_id' ? row.case_id : row.test.metadata[group] }));
    const file = path.join(out,'cases.json');
    C.writeJSON(file,grouped);
    return splitExamples({ dataset:file, group:'group', out:path.join(out,'splits') }).datasets;
  }
  const datasets = {};
  supported(rows.every(r=>['search','validation','test','confirmation'].includes(r.test.metadata.split)),
    'Set metadata.split to search or validation, or use --group FIELD (case_id for independent examples)');
  for (const split of ['search','validation']) {
    const records = rows.filter(r=>r.test.metadata.split === split);
    supported(records.length, 'Missing ' + split + ' cases');
    const file = path.join(out,split+'.json');
    C.writeJSON(file,records);
    datasets[split] = { path:file,expected_cases:records.length };
  }
  return datasets;
}

function importSuite(options) {
  C.check(options.out, 'INVALID_INPUT', 'Use --out with a new directory');
  const config = fs.realpathSync(options.config || 'promptfooconfig.yaml');
  const out = path.resolve(options.out);
  const maxLayers = Number(options['max-layers']);
  C.budgetNumber(maxLayers, 'max-layers');
  const suite = loadSuite(config,options);
  const mock = suite.id === 'echo' || options.mock === true;
  supported(!options.mock || suite.id === 'echo' || suite.id.startsWith('file://'), 'Only a reviewed local JS mock or echo may be simulated');
  const limit = Number(options['max-target-calls'] ?? 0);
  if (!mock) {
    C.budgetNumber(limit,'max-target-calls');
    supported(options['accept-declared-bound'], 'Confirm one call per case including provider retries with --accept-declared-bound');
  } else supported(limit === 0, 'Mock runs require zero target calls');
  const evaluations = Number(options['max-evaluations'] ?? (3 ** maxLayers - 1));
  C.budgetNumber(evaluations, 'max-evaluations');
  fs.mkdirSync(path.dirname(out), { recursive:true });
  fs.mkdirSync(out,{ mode:0o700 });
  try {
    const write = (name,data) => { const file = path.join(out,name); C.writeJSON(file,data); return file; };
    const datasets = snapshots(suite.rows, options.group, out);
    const prompt = write('prompt.json',suite.template.candidate);
    const baselineCalls = datasets.search.expected_cases + datasets.validation.expected_cases;
    supported(evaluations >= 2 && (mock || limit >= baselineCalls), 'Budget must cover both baseline splits');
    const kind = mock ? 'mock' : 'real';
    const binding = write('binding.json',{ config, execution_kind:kind, 'prompt-index':options['prompt-index'],
      datasets:{ search:datasets.search.path,validation:datasets.validation.path },
      'provider-index':options['provider-index'], files:C.fingerprint([...suite.sources,prompt,...Object.values(datasets).map(d=>d.path)]) });
    const project = write('project.json',{
      schema_version:'prompttree-project-v1', project_id:'promptfoo', execution_kind:kind,
      workspace:suite.workspace, prompt_entry:prompt, prompt_sources:suite.promptSources,
      policy:{ editable_paths:suite.template.editable },
      evaluate_argv:['node',path.join(__dirname,'promptfoo-runner.cjs'),binding,'{candidate_file}','{dataset_file}','{request_file}','{result_file}'],
      protected_files:[binding,...suite.sources], runner_timeout_seconds:600, remote_effects:!mock,
      target_calls_per_case_bound:mock ? 0 : 1, call_bound_kind:mock ? 'none' : 'declared',
      execution_profile:{ evaluator:'promptfoo',version:suite.sdk.version }
    });
    const task = write('task.json',{
      schema_version:'prompttree-task-v1',mode:'probe',max_layers:maxLayers,allow_cache:true,
      objective:'Improve Promptfoo assertion pass rate',primary_metric:'pass_rate',metrics:['pass_rate'],
      rules:[{ id:'promptfoo-assertions',version:'1',source:path.basename(config) }],
      datasets,accept_declared_call_bound:!mock,
      budget:{ max_attempts:evaluations,max_evaluations:evaluations,max_target_calls:limit,max_wall_time_seconds:3600 },
      evidence:{ search_cases_visible:true,export_search_cases:false }
    });
    const plan = write('level-1.json',{ level:1,nodes:[{}] });
    return { ok:true,project,task,plan,prompt,version:suite.sdk.version,execution_kind:kind,
      search:datasets.search.expected_cases,validation:datasets.validation.expected_cases,
      baseline_target_calls:mock ? 0 : baselineCalls, max_target_calls:limit, model_calls:0 };
  } catch(error) {
    fs.rmSync(out,{ recursive:true,force:true });
    throw error;
  }
}
module.exports = { importSuite, loadSuite, checkVariables };
