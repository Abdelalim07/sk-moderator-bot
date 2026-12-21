import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openAIDatabase } from '../src/ai/database.mjs';
import { validateStructuredIntent } from '../src/ai/intent-router.mjs';

test('plan schema rejects unsafe operations and preserves order',()=>{
 const plan=validateStructuredIntent({intent:'execute_plan',args:{steps:[
  {intent:'create_text_channel',args:{name:'first-room'}},
  {intent:'create_text_channel',args:{name:'second-room'}}
 ]}});
 assert.deepEqual(plan.args.steps.map(step=>step.args.name),['first-room','second-room']);
 assert.throws(()=>validateStructuredIntent({intent:'execute_plan',args:{steps:[{intent:'send_direct_message',args:{member_name:'Ace',content:'x'}}]}}),/not an approved channel or role operation/u);
});

test('durable action ledger records ordered steps and partial failure',async()=>{
 const directory=await mkdtemp(path.join(tmpdir(),'sk-ai-plan-test-'));
 let db;
 try{
  db=await openAIDatabase(directory,{bootId:'plan-test'});
  const run=db.createActionRun({id:'plan-run-1',guildId:'guild-plan',requesterId:'owner-plan',steps:[
   {action:'create_text_channel',args:{name:'scrims'}},
   {action:'manage_channel',args:{channelId:'channel-1',operation:'lock'}}
  ]});
  assert.equal(run.steps.length,2);
  assert.deepEqual(run.steps.map(step=>step.index),[0,1]);
  db.updateActionStep(run.id,0,'executing');
  db.updateActionStep(run.id,0,'succeeded',{result:{verified:true}});
  db.updateActionStep(run.id,1,'executing');
  db.updateActionStep(run.id,1,'failed',{errorCode:'MOCK_PERMISSION_DENIED'});
  const final=db.getActionRun(run.id);
  assert.equal(final.status,'failed');
  assert.deepEqual(final.steps.map(step=>step.status),['succeeded','failed']);
  assert.notEqual(final.steps[0].idempotencyKey,final.steps[1].idempotencyKey);
 }finally{db?.close();await rm(directory,{recursive:true,force:true});}
});
