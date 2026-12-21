import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { openAIDatabase } from '../src/ai/database.mjs';

function runWorker(directory,workerId){
 return new Promise((resolve,reject)=>{
  const worker=new Worker(new URL('./fixtures/sk-ai-quota-worker.mjs',import.meta.url),{workerData:{directory,workerId}});
  let result=null;
  let settled=false;
  worker.once('message',value=>{result=value;});
  worker.once('error',error=>{if(!settled){settled=true;reject(error);}});
  worker.once('exit',code=>{
   if(settled)return;
   settled=true;
   if(code!==0)reject(new Error('Quota worker exited with '+code));
   else if(!result)reject(new Error('Quota worker exited without a result.'));
   else resolve(result);
  });
 });
}

test('independent Node workers cannot race past atomic Tavily, Exa, or Jina limits',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'sk-ai-quota-race-'));
 let db;
 try{
  db=await openAIDatabase(directory,{bootId:'quota-main'});
  db.close(); db=null;
  const results=await Promise.all(Array.from({length:4},(_,index)=>runWorker(directory,index)));
  assert.equal(results.reduce((sum,row)=>sum+row.tavily,0),5);
  assert.equal(results.reduce((sum,row)=>sum+row.exa,0),3);
  assert.equal(results.reduce((sum,row)=>sum+row.jina,0),2);
  db=await openAIDatabase(directory,{bootId:'quota-verify'});
  assert.equal(db.getUsage('tavily','credits','2026-12'),5);
  assert.equal(db.getUsage('exa','micros_usd','2026-12'),12_000);
  assert.equal(db.getUsage('jina','requests',String(Math.floor(Date.parse('2026-12-21T12:00:00.000Z')/60_000))),2);
 }finally{db?.close();await rm(directory,{recursive:true,force:true});}
});
