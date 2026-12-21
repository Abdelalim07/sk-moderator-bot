import test from 'node:test';
import assert from 'node:assert/strict';
import { getAIConfig } from '../src/ai/config.mjs';
import { classifyAssistantTask, validateStructuredIntent } from '../src/ai/intent-router.mjs';

test('Anthropic stays zero-spend unless explicitly enabled with a key and positive cap',()=>{
 const defaults=getAIConfig({});
 assert.equal(defaults.anthropicEnabled,false);
 assert.equal(defaults.anthropicMonthlyCapMicros,0);
 assert.equal(defaults.anthropicKey,'');
 const keyOnly=getAIConfig({ANTHROPIC_API_KEY:'fake-key'});
 assert.equal(keyOnly.anthropicKey,'');
 const invalid=getAIConfig({SK_AI_ANTHROPIC_ENABLED:'true',ANTHROPIC_API_KEY:'fake-key',SK_AI_ANTHROPIC_MONTHLY_CAP_USD:'bad'});
 assert.equal(invalid.anthropicEnabled,false);
 assert.equal(invalid.anthropicMonthlyCapMicros,0);
 const enabled=getAIConfig({SK_AI_ANTHROPIC_ENABLED:'true',ANTHROPIC_API_KEY:'fake-key',SK_AI_ANTHROPIC_MONTHLY_CAP_USD:'1.25'});
 assert.equal(enabled.anthropicEnabled,true);
 assert.equal(enabled.anthropicMonthlyCapMicros,1250000);
});

test('task classifier separates research, technical, administration, and casual chat',()=>{
 assert.equal(classifyAssistantTask('what is the latest Groq API documentation?'),'research');
 assert.equal(classifyAssistantTask('debug this SQLite migration bug'),'technical');
 assert.equal(classifyAssistantTask('rename the scrim channel'),'administration');
 assert.equal(classifyAssistantTask('gg bro, that was close'),'casual');
 assert.equal(classifyAssistantTask('عاوز أغير اسم الروم دي'),'administration');
});

test('structured plan permits at most three allowlisted channel/role steps',()=>{
 const plan=validateStructuredIntent({intent:'execute_plan',args:{steps:[
  {intent:'create_text_channel',args:{name:'private-scrims'}},
  {intent:'create_text_channel',args:{name:'team-room'}},
  {intent:'create_text_channel',args:{name:'staff-room'}}
 ]}});
 assert.equal(plan.args.steps.length,3);
 assert.throws(()=>validateStructuredIntent({intent:'execute_plan',args:{steps:Array.from({length:4},()=>({intent:'create_text_channel',args:{name:'room'}}))}}),/1–3 steps/u);
 assert.throws(()=>validateStructuredIntent({intent:'execute_plan',args:{steps:[{intent:'moderate_member',args:{operation:'kick',member_name:'Ace'}}]}}),/not an approved channel or role operation/u);
});
