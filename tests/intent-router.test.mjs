import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseFastIntent, isTimedBanRequest, isSearchIntent, isLikelyAdminIntent, extractSearchQuery,
  buildIntentCatalog, classifyAssistantTask, explicitTimeoutDurationSeconds, parseStructuredIntentText, requestedListCount, countNumberedListItems, selectReasoningEffort
} from '../src/ai/intent-router.mjs';

test('public-chat fast path handles owner phrasing and Arabic toggle language', () => {
  assert.deepEqual(parseFastIntent('turn public chat off'), { intent: 'set_public_chat_access', args: { enabled: false } });
  assert.deepEqual(parseFastIntent('turn public chat on'), { intent: 'set_public_chat_access', args: { enabled: true } });
  assert.deepEqual(parseFastIntent('turn owner auto-confirm on'), { intent: 'set_owner_auto_confirm', args: { enabled: true } });
  assert.deepEqual(parseFastIntent('turn owner auto-confirm off'), { intent: 'set_owner_auto_confirm', args: { enabled: false } });
  assert.deepEqual(parseFastIntent('اقفل الشات العام'), { intent: 'set_public_chat_access', args: { enabled: false } });
  assert.deepEqual(parseFastIntent('افتح الشات العام'), { intent: 'set_public_chat_access', args: { enabled: true } });
});

test('moderation fast path parses English targets and every supported timeout unit', () => {
  assert.deepEqual(parseFastIntent('ban @ToxicUser for spamming'), {
    intent: 'moderate_member',
    args: { member_name: '@ToxicUser', operation: 'ban', reason: 'spamming' }
  });
  assert.equal(parseFastIntent('ban Ahmed for 3s'), null);
  assert.deepEqual(parseFastIntent('mute Ahmed for 15m'), {
    intent: 'moderate_member',
    args: { member_name: 'Ahmed', operation: 'timeout', reason: 'No reason provided', duration_seconds: 900 }
  });
  assert.deepEqual(parseFastIntent('timeout madara 3m testing'), {
    intent: 'moderate_member',
    args: { member_name: 'madara', operation: 'timeout', reason: 'testing', duration_seconds: 180 }
  });
  assert.deepEqual(parseFastIntent('bot timeout @NARTAX 2s testing bot'), {
    intent: 'moderate_member',
    args: { member_name: '@NARTAX', operation: 'timeout', reason: 'testing bot', duration_seconds: 2 }
  });
  assert.deepEqual(parseFastIntent('timeout Ahmed for 3s'), {
    intent: 'moderate_member',
    args: { member_name: 'Ahmed', operation: 'timeout', reason: 'No reason provided', duration_seconds: 3 }
  });
  assert.deepEqual(parseFastIntent('mute Ahmed for 3s because spam'), {
    intent: 'moderate_member',
    args: { member_name: 'Ahmed', operation: 'timeout', reason: 'spam', duration_seconds: 3 }
  });
  assert.deepEqual(parseFastIntent('mute Ahmed for 3s spamming'), {
    intent: 'moderate_member',
    args: { member_name: 'Ahmed', operation: 'timeout', reason: 'spamming', duration_seconds: 3 }
  });
  assert.deepEqual(parseFastIntent('mute Ahmed for 1w'), {
    intent: 'moderate_member',
    args: { member_name: 'Ahmed', operation: 'timeout', reason: 'No reason provided', duration_seconds: 604_800 }
  });
  assert.equal(parseFastIntent('mute Ahmed for 1mo'), null);
  assert.equal(parseFastIntent('mute Ahmed for 1y'), null);
  assert.equal(parseFastIntent('mute Ahmed for 0s'), null);
  assert.equal(explicitTimeoutDurationSeconds('bot timeout madara 3m testing'), 180);
  assert.equal(explicitTimeoutDurationSeconds('timeout madara 10s'), 10);
  assert.equal(explicitTimeoutDurationSeconds('timeout madara'), null);
  assert.throws(() => explicitTimeoutDurationSeconds('timeout madara 30d'), /maximum allowed/u);
});

test('moderation fast path parses Egyptian Arabic', () => {
  assert.deepEqual(parseFastIntent('احظر أحمد بسبب السب'), {
    intent: 'moderate_member',
    args: { member_name: 'أحمد', operation: 'ban', reason: 'السب' }
  });
});

test('AI ban fast path separates explicitly marked custom DM text from the ban reason', () => {
  assert.deepEqual(parseFastIntent('bot ban @Gucci for repeated spam and DM: "You were banned from Shadow Kings."'), {
    intent: 'moderate_member',
    args: {
      member_name: '@Gucci',
      operation: 'ban',
      reason: 'repeated spam',
      dm_message: 'You were banned from Shadow Kings.'
    }
  });
  assert.deepEqual(parseFastIntent('ban @Gucci --dm "Custom notice"'), {
    intent: 'moderate_member',
    args: { member_name: '@Gucci', operation: 'ban', reason: 'No reason provided', dm_message: 'Custom notice' }
  });
  assert.deepEqual(parseFastIntent('bot ban Gucci for spam and send in his DM: Please contact staff.'), {
    intent: 'moderate_member',
    args: { member_name: 'Gucci', operation: 'ban', reason: 'spam', dm_message: 'Please contact staff.' }
  });
  assert.equal(parseFastIntent('bot ban Gucci and DM:'), null);
});

test('timed-ban guard ignores durations contained only in the custom DM body', () => {
  assert.equal(isTimedBanRequest('ban Gucci for 3s --dm "You were banned for 3s."'), true);
  assert.equal(isTimedBanRequest('ban Gucci --dm "This notice mentions a ban for 3s."'), false);
  assert.equal(isTimedBanRequest('ban Gucci for spam and DM: You were banned for 3s.'), false);
});

test('explicit remember/save/forget requests route to persistent server memory', () => {
  assert.deepEqual(parseFastIntent('remember this verified detail'), { intent: 'remember_server_fact', args: { key: 'note-verified-detail', content: 'verified detail' } });
  assert.deepEqual(parseFastIntent('save this: The event starts at 7 PM'), { intent: 'remember_server_fact', args: { key: 'note-the-event-starts-at-7-pm', content: 'The event starts at 7 PM' } });
  const arabicMemory = parseFastIntent('\u0627\u062d\u0641\u0638 \u062f\u0647: \u0642\u0648\u0627\u0639\u062f \u0627\u0644\u0633\u064a\u0631\u0641\u0631 \u062a\u0645\u0646\u0639 \u0627\u0644\u0633\u0628');
  assert.equal(arabicMemory?.intent, 'remember_server_fact');
  assert.equal(arabicMemory?.args?.content, '\u0642\u0648\u0627\u0639\u062f \u0627\u0644\u0633\u064a\u0631\u0641\u0631 \u062a\u0645\u0646\u0639 \u0627\u0644\u0633\u0628');
  assert.deepEqual(parseFastIntent('forget note-verified-detail'), { intent: 'forget_server_fact', args: { key: 'note-verified-detail' } });
  assert.equal(isLikelyAdminIntent('remember this verified detail'), true);
  assert.equal(isLikelyAdminIntent('What should I remember about this?'), false);
  assert.equal(isLikelyAdminIntent('remember this as a server fact'), true);
  assert.equal(isLikelyAdminIntent('forget the guild setting'), true);
  assert.equal(isLikelyAdminIntent('\u0635\u062d\u0629 \u0627\u0644\u0628\u0648\u062a'), true);
});
test('search classification routes year-specific top rankings to verified research', () => {
  assert.equal(isSearchIntent('search the web for Starblast updates'), true);
  assert.equal(extractSearchQuery('search the web for Starblast updates'), 'Starblast updates');
  const query = 'Best 10 movies of the 2026 year?';
  assert.equal(isSearchIntent(query), true);
  assert.equal(classifyAssistantTask(query), 'research');
  assert.equal(extractSearchQuery(query), query);
});

test('explicit list counts and returned list lengths are detected without treating years as list items', () => {
  assert.equal(requestedListCount('Best 10 movies of the 2026 year?'), 10);
  assert.equal(requestedListCount('Give me five Starblast tips'), 5);
  assert.equal(requestedListCount('List 3 reasons to upgrade'), 3);
  assert.equal(requestedListCount('Best 1 movie'), null);
  assert.equal(requestedListCount('Tell me about the 2026 movie year'), null);
  assert.equal(countNumberedListItems('1. First\n2. Second\n3. Third'), 3);
  assert.equal(countNumberedListItems('1. First\n3. Third'), 1);
  assert.equal(countNumberedListItems('- First\n- Second\n- Third'), 3);
});

test('adaptive reasoning keeps short everyday chats fast and deeper tasks deliberate', () => {
  assert.equal(selectReasoningEffort('hey', 'casual'), 'low');
  assert.equal(selectReasoningEffort('ازيك يا بوت', 'multilingual'), 'low');
  assert.equal(selectReasoningEffort('What is 2 + 2?', 'casual'), 'low');
  assert.equal(selectReasoningEffort('debug this stack trace', 'technical'), 'medium');
  assert.equal(selectReasoningEffort('create a Discord channel', 'administration'), 'medium');
  assert.equal(selectReasoningEffort('compare the latest official changes', 'research'), 'medium');
  assert.equal(selectReasoningEffort('Please explain this idea step by step', 'casual'), 'medium');
  assert.equal(selectReasoningEffort('Can you explain how the server tracking works?', 'casual'), 'medium');
  assert.equal(selectReasoningEffort('اشرح بالتفصيل الفكرة دي', 'multilingual'), 'medium');
  assert.equal(selectReasoningEffort('x'.repeat(420), 'casual'), 'medium');
});

test('JSON router rejects unexpected arguments and unknown intents', () => {
  assert.throws(() => parseStructuredIntentText('{"intent":"set_public_chat_access","args":{"enabled":false,"unexpected":true}}'), { code: 'ERR_AI_INVALID_ARGS' });
  assert.throws(() => parseStructuredIntentText('{"intent":"delete_everything","args":{}}'), { code: 'ERR_AI_INVALID_INTENT' });
  assert.deepEqual(parseStructuredIntentText('{"intent":"chat","args":{}}'), { intent: 'chat', args: {} });
});

test('unfinished admin/development features are absent from default intent prompt', () => {
  const prompt = buildIntentCatalog();
  for (const intent of ['create_self_repair_pr', 'create_code_change_pr', 'rollback_code_change_pr']) {
    assert.equal(prompt.includes(intent), false);
  }
  assert.equal(prompt.includes('send_role_dm_campaign'), true);
});
