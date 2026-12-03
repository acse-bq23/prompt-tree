'use strict';
const path = require('node:path');
const C = require('./core.cjs');
const S = require('./store.cjs');

const draws = 50000, seed = 20261127;
const check = (ok, message) => C.check(ok, 'INVALID_PAIRED_REPORT', message);

function classify(lower, upper, margin) {
  if (lower > margin) return 'improvement';
  if (upper < -margin) return 'regression';
  if (lower > -margin && upper < margin) return 'equivalent';
  return 'inconclusive';
}

function estimate(groups, sizes, rounds, margin) {
  // Both versions share every resampled batch and round. The denominator follows
  // the sampled batch sizes, including a partially filled final request.
  let state = seed;
  function index(length) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return Math.floor((state >>> 0) * length / 4294967296);
  }
  const total = groups.flat().reduce((sum,x)=>sum+x,0);
  const cases = sizes.reduce((s,n)=>s+n,0);
  const estimate = {delta_pp:100*total/(cases*rounds), margin_pp:margin, cases,
    batches:groups.length, rounds, method:'paired-crossed-percentile-v1', level:0.95};
  if (groups.length < 2 || rounds < 2) return {...estimate,interval_pp:null,status:'inconclusive'};
  const sampled = new Float64Array(draws), columns = new Array(rounds);
  for (let k=0;k<draws;k++) {
    for (let j=0;j<rounds;j++) columns[j]=index(rounds);
    let correctDifference=0, count=0;
    for (let i=0;i<groups.length;i++) {
      const g=index(groups.length);
      count+=sizes[g];
      for (const r of columns) correctDifference+=groups[g][r];
    }
    sampled[k]=100*correctDifference/(count*rounds);
  }
  sampled.sort();
  const interval=[sampled[Math.ceil(draws*0.025)-1],sampled[Math.ceil(draws*0.975)-1]];
  const varies=sampled[0]!==sampled[draws-1];
  return {...estimate,draws,seed,interval_pp:varies?interval:null,
    status:varies?classify(...interval,margin):'inconclusive'};
}

function analyze(plan, base, ids) {
  const {incumbent,candidate,rounds,margin_pp:margin}=plan;
  const versions=[incumbent,candidate];
  check(incumbent!==candidate && Number.isSafeInteger(rounds) && rounds>0 &&
    Number.isFinite(margin) && margin>0 && margin<=100,'Check comparison direction, rounds and margin');
  check(['prespecified','retrospective'].includes(plan.timing) && ['test','confirmation'].includes(plan.split),
    'Specify analysis timing and a held-out split');
  check(!plan.original_selection || versions.includes(plan.original_selection),'Unknown original selection');
  check(Array.isArray(plan.receipts) && plan.receipts.length===2*rounds,'Expected two complete panels');
  const cells=new Map(), requests=new Set(), valid=new Set(ids), gold=new Map(), hashes=[];
  const callsByRequest = {};
  let groups;
  for (const entry of plan.receipts) {
    const {round,version_id:version}=entry, key=version+'/'+round;
    check(versions.includes(version) && Number.isSafeInteger(round) && round>=1 && round<=rounds && !cells.has(key),'Unknown or duplicate version/round');
    const r=C.readJSON(C.inside(base,entry.result));
    check(r.version_id===version && r.template_hash===version.slice(2) && r.execution_kind==='real' && r.status==='succeeded' &&
      r.split===plan.split && r.coverage?.completed===ids.length && r.coverage?.expected===ids.length && r.coverage?.failed===0 &&
      Number.isSafeInteger(r.usage?.target_calls) && r.usage.target_calls>0 &&
      typeof r.request_id==='string' && r.request_id.length && !requests.has(r.request_id),'Mismatched receipt or reused request');
    requests.add(r.request_id);
    callsByRequest[C.hash(r.request_id)] = r.usage.target_calls;
    check(Array.isArray(r.case_ids) && r.case_ids.length===ids.length && new Set(r.case_ids).size===ids.length && r.case_ids.every(id=>valid.has(id)) &&
      Array.isArray(r.cases) && r.cases.length===ids.length,'Incomplete case coverage');
    const scored=new Map();
    for (const c of r.cases) {
      check(valid.has(c.case_id) && !scored.has(c.case_id) && typeof c.failed==='boolean','Incomplete or duplicate case result');
      if (Object.hasOwn(c,'expected')) {
        const label=C.hash(c.expected);
        check(!gold.has(c.case_id)||gold.get(c.case_id)===label,'Gold differs between receipts');
        gold.set(c.case_id,label);
      }
      scored.set(c.case_id,Number(!c.failed));
    }
    const correct=[...scored.values()].reduce((s,v)=>s+v,0), m=r.metrics?.accuracy;
    check(m?.denominator===ids.length && m.numerator===correct && Math.abs(m.value-correct/ids.length)<1e-10,'Case results disagree with accuracy');
    check(Array.isArray(entry.batches) && entry.batches.every(b=>Array.isArray(b) && b.length && b.every(id=>valid.has(id))),'Missing request batch membership');
    const flat=entry.batches.flat();
    check(flat.length===ids.length && new Set(flat).size===ids.length,'Batches must partition the cases');
    const batches=entry.batches.map(b=>[...b].sort()).sort((a,b)=>a[0]<b[0]?-1:1);
    if (groups) check(C.hash(groups)===C.hash(batches),'Request batches differ across versions or rounds');
    groups=batches; cells.set(key,scored); hashes.push({round,version_id:version,hash:C.hash(r)});
  }
  const totalByVersion=versions.map(()=>0), counts={better:0,tied:0,worse:0};
  const differences = groups.map(group=>{
    const sums=Array(rounds).fill(0);
    for (const id of group) {
      let net=0;
      for (let r=1;r<=rounds;r++) {
        const [a,b]=versions.map((v,j)=>{
          const value=cells.get(v+'/'+r).get(id);
          totalByVersion[j]+=value;return value;
        });
        sums[r-1]+=b-a;net+=b-a;
      }
      counts[net>0?'better':net<0?'worse':'tied']++;
    }
    return sums;
  });
  return {...estimate(differences,groups.map(b=>b.length),rounds,margin),incumbent,candidate,
    means:totalByVersion.map(x=>x/(ids.length*rounds)),case_counts:counts,timing:plan.timing,
    original_selection:plan.original_selection, dataset_hash:C.hash(ids), evidence_hash:C.hash({groups,hashes}), calls_by_request:callsByRequest};
}

function attachPaired(run, planFile) {
  const root=path.resolve(run), release=S.lock(root);
  try {
    const store=S.open(root), state=S.state(store), plan=C.readJSON(planFile), base=path.dirname(path.resolve(planFile));
    check(state.finalized && plan.experiment===store.contract.experiment_id && store.contract.task.primary_metric==='accuracy','Expected a finalized accuracy experiment');
    for (const v of [plan.incumbent,plan.candidate]) check(Object.hasOwn(state.versions,v),'Unknown prompt version');
    const {ids}=C.dataset(path.resolve(base,plan.dataset),plan.id_field||'case_id');
    const development=new Set(Object.values(store.contract.split_info).flatMap(s=>s.ids));
    check(ids.every(id=>!development.has(id)),'Held-out cases overlap development data');
    const result=analyze(plan,base,ids);
    const prior=store.events.findLast(e=>e.type==='PAIRED_CONFIRMATION');
    if (!prior || C.hash(prior.data)!==C.hash(result)) S.append(store,'PAIRED_CONFIRMATION',result);
    require('./report.cjs').exportReport(store);
    return result;
  } finally {release();}
}
module.exports={attachPaired,analyze,classify,estimate};
