import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openAIDatabase } from '../src/ai/database.mjs';
import { reserveTavilyCredit, reserveExaSearch, reserveJinaRequest } from '../src/ai/quota.mjs';

test('two SQLite connections cannot race past Tavily, Exa, or Jina quota caps',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'sk-ai-quota-race-'));
 let dbA,dbB;
 try{
  dbA=await openAIDatabase(directory,{bootId:'quota-a'});
  dbB=await openAIDatabase(directory,{bootId:'quota-b'});
  const instant=new Date('2026-12-21T12:00:00.000Z');
  const tavilyConfig={tavilyMonthlyLimit:5},exaConfig={exaMonthlyMicrosLimit:12_000},jinaConfig={jinaRpmLimit:2};
  const tavily=Array.from({length:12},(_,i)=>(i%2?dbA:dbB)).map(db=>reserveTavilyCredit(db,tavilyConfig,instant).allowed);
  const exa=Array.from({length:12},(_,i)=>(i%2?dbA:dbB)).map(db=>reserveExaSearch(db,exaConfig,instant).allowed);
  const jina=Array.from({length:12},(_,i)=>(i%2?dbA:dbB)).map(db=>reserveJinaRequest(db,jinaConfig,instant.getTime()).allowed);
  assert.equal(tavily.filter(Boolean).length,5);
  assert.equal(exa.filter(Boolean).length,3);
  assert.equal(jina.filter(Boolean).length,2);
  assert.equal(dbA.getUsage('tavily','credits','2026-12'),5);
  assert.equal(dbA.getUsage('exa','micros_usd','2026-12'),12_000);
  assert.equal(dbA.getUsage('jina','requests',String(Math.floor(instant.getTime()/60_000))),2);
 }finally{dbA?.close();dbB?.close();await rm(directory,{recursive:true,force:true});}
});
