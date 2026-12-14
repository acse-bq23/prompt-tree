'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toReceipt } = require('../skills/prompttree/lib/promptfoo-result.cjs');

function fixture() {
  const reasons = { NONE:0, ASSERT:1, ERROR:2 };
  const rows = ['ticket/A','ticket/B'].map((case_id,i) => ({ case_id,
    test:{ metadata:{case_id}, vars:{ question:i ? 'pear' : 'apple' },
      assert:[{ type:'equals', value:i ? 'B' : 'A' }] } }));
  const request = { schema_version:'prompttree-request-v1', execution_kind:'mock', max_target_calls:0,
    run_id:'run', request_id:'one', split:'search', version_id:'version', contract_hash:'contract',
    template_hash:'hash', expected_case_ids:rows.map(r => r.case_id) };
  const results = rows.map(({test},i) => ({
    testCase:structuredClone(test), vars:{ ...test.vars, extra:'default' },
    response:{ output:'A' }, success:!i, score:i ? 0 : 1, failureReason:i ? reasons.ASSERT : reasons.NONE,
    gradingResult:{ pass:!i, componentResults:[{ pass:!i, assertion:test.assert[0] }] }
  }));
  return { request, rows, calls:2, reasons, summary:{ results, stats:{ successes:1, failures:1, errors:0 } } };
}

test('Promptfoo uses case IDs and the final boolean verdict, not fractional assertion scores', () => {
  const input = fixture(), bad = input.summary.results[1];
  bad.testCase.assert.unshift({ type:'contains', value:'A' });
  bad.gradingResult.componentResults.unshift({ pass:true, assertion:bad.testCase.assert[0] });
  bad.score = bad.gradingResult.score = 0.5;
  bad.error = 'private diagnostic';
  bad.gradingResult.reason = 'private diagnostic';
  bad.vars.apiKey = input.rows[1].test.vars.apiKey = 'private credential';
  input.summary.results.reverse();
  const result = toReceipt(input);
  assert.equal(result.schema_version,'prompttree-evaluation-v1');
  assert.equal(result.status,'succeeded');
  for (const key of ['run_id','request_id','contract_hash','version_id','split','template_hash','execution_kind']) {
    assert.equal(result[key], input.request[key]);
  }
  assert.deepEqual(result.case_ids, input.request.expected_case_ids);
  assert.deepEqual(result.metrics.pass_rate, { numerator:1, denominator:2, value:0.5 });
  assert.deepEqual(result.usage, { target_calls:0, simulated_calls:2 });
  assert.deepEqual(result.coverage, { expected:2, completed:2, failed:0 });
  assert.deepEqual(result.cases[1], { case_id:'ticket/B', input_excerpt:'pear', expected:'B',
    prediction:'A', failed:true, error_pattern:'equals' });
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('Promptfoo omits ambiguous or templated gold labels and honors default assertions', () => {
  const input = fixture();
  delete input.rows[0].test.assert;
  input.summary.results[0].testCase.assert[0].value = '{{ label }}';
  input.summary.results[1].testCase.assert.push({ type:'equals', value:'C' });
  input.summary.results[1].gradingResult.componentResults.push({ pass:false, assertion:{type:'equals', value:'C'} });
  for (const row of toReceipt(input).cases) assert.equal(Object.hasOwn(row,'expected'),false);
});

test('Promptfoo rejects missing, duplicate, foreign and mismatched cases', () => {
  for (const alter of [
    r => r.pop(), r => r.push(r[0]), r => delete r[1].testCase.metadata.case_id,
    r => r[1].testCase.metadata.case_id = 'ticket/A', r => r[1].testCase.metadata.case_id = 'ticket/X'
  ]) {
    const input = fixture();
    alter(input.summary.results);
    assert.throws(() => toReceipt(input), { code:'INCOMPLETE_COVERAGE' });
  }
  const input = fixture();
  input.summary.results[1].vars.question = 'changed';
  assert.throws(() => toReceipt(input), { code:'INVALID_RESULT' });
});

test('Promptfoo never counts execution faults or uncertain grades as ordinary wrong answers', () => {
  for (const alter of [
    r => r.failureReason = 2, r => r.gradingResult = null, r => delete r.success,
    r => r.gradingResult.pass = 0, r => r.gradingResult.metadata = { graderError:true },
    r => r.gradingResult.componentResults[0].metadata = { graderError:true },
    r => r.testCase.assert = [], r => delete r.gradingResult.componentResults,
    r => r.gradingResult.componentResults.pop()
  ]) {
    const input = fixture();
    alter(input.summary.results[1]);
    assert.throws(() => toReceipt(input), { code:'INVALID_RESULT' });
  }
  const input = fixture();
  input.summary.stats.successes = 2;
  assert.throws(() => toReceipt(input), { code:'INVALID_RESULT' });
  input.summary.stats.errors = 1;
  assert.throws(() => toReceipt(input), { code:'EVALUATION_FAILED' });
  input.summary.stats.errors = 0;
  input.summary.results[1].response = { error:'private diagnostic' };
  assert.throws(() => toReceipt(input), { code:'EVALUATION_FAILED' });
});

test('Promptfoo charges actual provider calls only within the reservation', () => {
  const input = fixture();
  Object.assign(input.request, { execution_kind:'real', max_target_calls:2 });
  assert.deepEqual(toReceipt(input).usage, { target_calls:2, simulated_calls:0 });
  for (const calls of [1,3]) assert.throws(() => toReceipt({...input,calls}), { code:'BUDGET_VIOLATION' });
  input.request.max_target_calls = 1;
  assert.throws(() => toReceipt(input), { code:'BUDGET_VIOLATION' });
});
