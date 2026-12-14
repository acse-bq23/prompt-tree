'use strict';
const path = require('node:path');
const C = require('./core.cjs');
const { loadSuite, checkVariables } = require('./promptfoo.cjs');
const { toReceipt } = require('./promptfoo-result.cjs');

async function run(bindingFile, candidateFile, dataFile, requestFile, output) {
  const binding = C.readJSON(bindingFile), candidate = C.readJSON(candidateFile), request = C.readJSON(requestFile);
  C.assertFingerprints(binding.files);
  C.validateRendered(candidate);
  checkVariables(candidate);
  const rows = C.dataset(dataFile,'case_id',true);
  C.check(request.schema_version === 'prompttree-request-v1' && request.execution_kind === binding.execution_kind &&
    request.template_hash === C.hash(candidate) && request.version_id === 'V-' + request.template_hash,
    'INVALID_REQUEST', 'Promptfoo request or candidate mismatch');
  C.check(binding.datasets[request.split] === path.resolve(dataFile) &&
    JSON.stringify(rows.map(r=>r.case_id)) === JSON.stringify(request.expected_case_ids),
    'INVALID_SPLIT', 'Use the frozen Promptfoo split');
  C.check(request.max_target_calls === (binding.execution_kind === 'mock' ? 0 : rows.length),
    'BUDGET_VIOLATION', 'Reserve one call per real case');

  Object.assign(process.env,{
    PROMPTFOO_CONFIG_DIR:path.join(path.dirname(output),'promptfoo'), PROMPTFOO_DISABLE_TELEMETRY:'1',
    PROMPTFOO_DISABLE_UPDATE:'1', PROMPTFOO_DISABLE_SHARING:'1', PROMPTFOO_DISABLE_REMOTE_GENERATION:'1',
    LOG_LEVEL:'silent'
  });
  const { sdk, workspace, template, defaults, provider, evaluation } = loadSuite(binding.config,binding);
  const { evaluate, loadApiProviders, ResultFailureReason } = require(sdk.entry);
  const providers = await loadApiProviders([provider],{ basePath:workspace });
  C.check(providers.length === 1, 'UNSUPPORTED_PROMPTFOO', 'Expected one provider');
  const target = providers[0], call = target.callApi.bind(target);
  const remaining = new Set(request.expected_case_ids);
  target.callApi = async (text,context,...rest) => {
    C.check(remaining.delete(context?.test?.metadata?.case_id), 'BUDGET_VIOLATION', 'Unexpected or repeated provider call');
    const reply = await call(text,context,...rest);
    C.check(!reply?.cached && !(reply?.tokenUsage?.numRequests > 1),
      'BUDGET_VIOLATION', 'Expected one uncached provider call');
    return reply;
  };
  // Pass raw content, so a candidate cannot be resolved as a new prompt file.
  const raw = template.chat ? JSON.stringify(candidate.messages) : candidate.messages[0].content;
  const record = await evaluate({
    basePath:workspace, prompts:[{ raw,label:'Prompt Tree' }], providers:[target],
    defaultTest:defaults,tests:rows.map(row=>row.test), writeLatestResults:false,sharing:false
  },{ ...evaluation, cache:false,showProgressBar:false,silent:true });
  const summary = await record.toEvaluateSummary();
  const result = toReceipt({ request,rows,summary,calls:rows.length-remaining.size,reasons:ResultFailureReason });
  C.writeJSON(output,result);
}

run(...process.argv.slice(2)).catch(error=>{
  console.error(error instanceof C.ToolError ? error.code + ' ' + error.message :
    'Promptfoo evaluation failed. Check the local installation, provider and test configuration.');
  process.exitCode = 1;
});
