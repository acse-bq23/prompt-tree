'use strict';
const { isDeepStrictEqual } = require('node:util');
const { check } = require('./core.cjs');

function inputExcerpt(vars) {
  const fields = Object.entries(vars).filter(([name,value]) =>
    !/api.?key|secret|password|token|authorization|cookie/i.test(name) &&
    ['string','number','boolean'].includes(typeof value));
  if (!fields.length) return undefined;
  const text = fields.length === 1 ? String(fields[0][1]) : JSON.stringify(Object.fromEntries(fields));
  return text.slice(0, 512);
}

function caseResult({ case_id, test }, result, reasons) {
  check(result, 'INCOMPLETE_COVERAGE', 'Missing Promptfoo case');
  const vars = test.vars || {};
  check(Object.entries(vars).every(([key,value]) => Object.hasOwn(result.vars || {},key) &&
    isDeepStrictEqual(result.vars[key],value)), 'INVALID_RESULT', 'Promptfoo input differs from the frozen case');

  const { success, failureReason, response, gradingResult:grade } = result;
  check(!response?.error && response?.output != null, 'EVALUATION_FAILED', 'Promptfoo provider did not return an output');
  // A score can be fractional when only some assertions pass. The suite decides the final verdict.
  check(typeof success === 'boolean' && grade?.pass === success &&
    failureReason === (success ? reasons.NONE : reasons.ASSERT),
    'INVALID_RESULT', 'Missing or inconsistent Promptfoo verdict');
  const assertions = result.testCase.assert ?? test.assert;
  const parts = grade.componentResults;
  check(Array.isArray(assertions) && assertions.length && !grade.metadata?.graderError && Array.isArray(parts) &&
    parts.length === assertions.length &&
    parts.every(p => typeof p?.pass === 'boolean' && !p.metadata?.graderError),
    'INVALID_RESULT', 'Missing or invalid Promptfoo assertion result');

  const equals = assertions.filter(a => a?.type === 'equals');
  const expected = equals.length === 1 ? equals[0].value : undefined;
  const fixed = ['string','number','boolean'].includes(typeof expected) && !/\{[{%#]|^file:\/\//.test(expected);
  // Raw grader reasons can include prompts, stack traces and provider credentials.
  const failedType = parts.find(p => !p.pass)?.assertion?.type;
  return { case_id, failed:!success, prediction:response.output, input_excerpt:inputExcerpt(vars),
    ...(fixed && {expected}), ...(!success && {error_pattern:failedType || 'assertion'}) };
}

function toReceipt({ request, rows, summary, calls, reasons }) {
  const { results, stats } = summary || {};
  const n = rows.length, mock = request.execution_kind === 'mock';
  check(mock || request.execution_kind === 'real', 'INVALID_RESULT', 'Invalid Promptfoo execution kind');
  check(calls === n && (mock || Number.isSafeInteger(request.max_target_calls) && calls <= request.max_target_calls),
    'BUDGET_VIOLATION', 'Expected one provider call per case within the reservation');
  check(reasons?.NONE !== undefined && reasons?.ASSERT !== undefined && reasons.NONE !== reasons.ASSERT,
    'INVALID_RESULT', 'Missing Promptfoo failure reasons');
  check(stats?.errors === 0, 'EVALUATION_FAILED', 'Promptfoo reported execution errors');
  check(n && Array.isArray(results) && results.length === n, 'INCOMPLETE_COVERAGE', 'Unexpected Promptfoo case count');
  const byId = new Map();
  for (const result of results) {
    const id = result?.testCase?.metadata?.case_id;
    check(typeof id === 'string' && id && !byId.has(id), 'INCOMPLETE_COVERAGE', 'Missing or duplicate Promptfoo case ID');
    byId.set(id,result);
  }
  const cases = rows.map(row => {
    const result = caseResult(row,byId.get(row.case_id),reasons);
    byId.delete(row.case_id);
    return result;
  });
  const correct = cases.filter(c => !c.failed).length;
  check(stats.successes === correct && stats.failures === n - correct,
    'INVALID_RESULT', 'Promptfoo totals disagree with individual verdicts');
  return { ...request, schema_version:'prompttree-evaluation-v1', status:'succeeded',
    coverage:{ expected:n, completed:n, failed:0 }, case_ids:cases.map(c=>c.case_id),
    metrics:{ pass_rate:{ numerator:correct, denominator:n, value:correct / n } },
    usage:{ target_calls:mock ? 0 : calls, simulated_calls:mock ? calls : 0 }, cases };
}

module.exports = { toReceipt };
