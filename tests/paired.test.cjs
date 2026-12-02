'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,writeFileSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const path=require('node:path');
const {classify,analyze,estimate}=require('../skills/prompttree/lib/paired.cjs');

test('interval evidence uses strict margins and separates equivalence from uncertainty',()=>{
  for(const [lo,hi,status] of [[1.01,5,'improvement'],[-4,-1.01,'regression'],[-0.5,0.5,'equivalent'],[-2,11,'inconclusive'],[0,1,'inconclusive'],[-1,0,'inconclusive'],[1,2,'inconclusive']]){
    assert.equal(classify(lo,hi,1),status);
  }
  for(const [rows,sizes,rounds] of [[[[1],[0]],[1,1],1],[[[0,1]],[1],2],[[[0,0],[0,0]],[1,1],2]]){
    assert.equal(estimate(rows,sizes,rounds,1).interval_pp,null);
  }
});

test('paired import weights the partial batch, aligns cases and rejects broken evidence',t=>{
  const base=mkdtempSync(path.join(tmpdir(),'paired-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const ids=['a','b','c'], versions=['V-a','V-b'];
  const p={incumbent:versions[0],candidate:versions[1],rounds:2,split:'test',margin_pp:1,timing:'prespecified',receipts:[]};
  for(const v of versions)for(const r of [1,2]){
    const cases=ids.map(id=>({case_id:id,failed:v==='V-a'||id==='c'||r===2}));
    const n=cases.filter(c=>!c.failed).length, file=v+r+'.json';
    writeFileSync(path.join(base,file),JSON.stringify({version_id:v,template_hash:v.slice(2),request_id:file,execution_kind:'real',
      status:'succeeded',usage:{target_calls:2},coverage:{expected:3,completed:3,failed:0},split:'test',case_ids:ids,cases:cases.reverse(),
      metrics:{accuracy:{numerator:n,denominator:3,value:n/3}}}));
    p.receipts.push({version_id:v,round:r,result:file,batches:r===1?[['a','b'],['c']]:[['c'],['b','a']]});
  }
  const a=analyze(p,base,ids);
  assert.deepEqual(a.case_counts,{better:2,tied:1,worse:0});
  assert.equal(a.delta_pp,100/3);
  assert.deepEqual(analyze(p,base,ids),a);
  const reverse=analyze({...p,candidate:p.incumbent,incumbent:p.candidate},base,ids);
  assert.equal(reverse.delta_pp,-a.delta_pp);
  assert.throws(()=>analyze({...p,receipts:p.receipts.slice(1)},base,ids),/complete panels/);
  p.receipts[0].batches=[['a'],['b','c']];
  assert.throws(()=>analyze(p,base,ids),/batches differ/);
});
