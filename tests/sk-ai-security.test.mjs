import test from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_INSTRUCTION } from '../src/ai/config.mjs';
import { validateStructuredIntent } from '../src/ai/intent-router.mjs';

test('SK personality bans profanity, slurs, harassment, and personal abuse',()=>{
 assert.match(SYSTEM_INSTRUCTION,/Profanity, slurs, harassment, and personal abuse are prohibited in every language/u);
 assert.match(SYSTEM_INSTRUCTION,/Roast the take or gameplay, not the person/u);
 assert.match(SYSTEM_INSTRUCTION,/Do not repeat recent openers, punchlines, or catchphrases/u);
 assert.doesNotMatch(SYSTEM_INSTRUCTION,/ordinary profanity and curse words are permitted/u);
});

test('untrusted plans cannot include DMs or moderation operations',()=>{
 assert.throws(()=>validateStructuredIntent({intent:'execute_plan',args:{steps:[{intent:'send_direct_message',args:{member_name:'Ace',content:'x'}}]}}),/not an approved channel or role operation/u);
 assert.throws(()=>validateStructuredIntent({intent:'execute_plan',args:{steps:[{intent:'moderate_member',args:{member_name:'Ace',operation:'kick'}}]}}),/not an approved channel or role operation/u);
});
