import { AI_TOOL_ALLOWLIST } from './tools.mjs';
import { extractDuration } from '../../discord-bot/duration.mjs';
import { createHash } from 'node:crypto';

const PLAN_ACTIONS=new Set(['create_channel','create_text_channel','manage_channel','delete_channel','delete_text_channel','set_channel_access','create_role','edit_role','delete_role','manage_member_role']);
const PLAN_SCHEMA={type:'object',properties:{steps:{type:'array',minItems:1,maxItems:3,items:{type:'object',properties:{intent:{type:'string',enum:[...PLAN_ACTIONS]},args:{type:'object'}},required:['intent','args'],additionalProperties:false}}},required:['steps'],additionalProperties:false};
const SCHEMAS = new Map(AI_TOOL_ALLOWLIST.map(item => [item.function.name, item.function.parameters || {}]));
SCHEMAS.set('execute_plan',PLAN_SCHEMA);
const INTENTS = Object.freeze([
  'get_server_overview', 'get_bot_health', 'get_fleet_rooms', 'list_server_structure',
  'get_member_name_change_audit', 'set_public_chat_access', 'set_owner_auto_confirm',
  'moderate_member', 'manage_member_role', 'delete_messages', 'create_channel', 'manage_channel',
  'delete_channel', 'delete_text_channel', 'create_text_channel', 'set_channel_access',
  'edit_role', 'create_role', 'delete_role', 'send_channel_message',
  'send_direct_message', 'send_role_dm_campaign', 'fleet_room_action', 'fleet_host_duel',
  'fleet_stop_room', 'remember_server_fact', 'forget_server_fact',
  'create_self_repair_pr', 'create_code_change_pr', 'rollback_code_change_pr', 'execute_plan'
]);
const ADVANCED = new Set(['create_self_repair_pr', 'create_code_change_pr', 'rollback_code_change_pr']);
const SEARCH = /(?:\b(?:search(?:\s+the\s+web)?|look\s+up|research|find\s+online|latest\s+news|current\s+price|what(?:'s| is)\s+the\s+latest)\b|\b(?:best|top|rank(?:ed|ing)?|recommend(?:ations?)?)\b.{0,120}\b20\d{2}\b|\b20\d{2}\b.{0,120}\b(?:best|top|rank(?:ed|ing)?|recommend(?:ations?)?)\b|ابحث|دور\s+على|هات\s+آخر|آخر\s+الأخبار|اخر\s+الاخبار)/iu;

function normalize(value) { return String(value || '').normalize('NFKC').replace(/\s+/gu, ' ').trim(); }

const NUMBER_WORDS = Object.freeze({ two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 });

export function requestedListCount(input) {
  const text = normalize(input);
  const patterns = [
    /\b(?:top|best)\s+(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten)\b/iu,
    /\b(?:give|show|list|name|recommend)\s+(?:me\s+)?(?:the\s+)?(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten)\b/iu,
    /\b(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten)\s+(?:best\s+)?(?:movies?|films?|shows?|games?|songs?|books?|ideas?|examples?|tips?|reasons?|ways?|items?|options?|places?|players?)\b/iu
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const raw = String(match[1]).toLowerCase();
    const count = NUMBER_WORDS[raw] || Number(raw);
    if (Number.isInteger(count) && count >= 2 && count <= 20) return count;
  }
  return null;
}

export function countNumberedListItems(value) {
  const text = String(value || '');
  const numbered = new Set();
  for (const match of text.matchAll(/^\s*(\d{1,2})[.)]\s+\S/gmu)) {
    const number = Number(match[1]);
    if (number >= 1 && number <= 20) numbered.add(number);
  }
  let numberedCount = 0;
  while (numbered.has(numberedCount + 1)) numberedCount += 1;
  const bulletCount = text.split(/\r?\n/u).filter(line => /^\s*(?:[-*•])\s+\S/u.test(line)).length;
  return Math.max(numberedCount, bulletCount);
}

function parseTarget(value, needsDuration = false) {
  let text = normalize(value);
  let durationSeconds = null;
  let trailingReason = '';
  let extracted = null;
  try {
    extracted = extractDuration(text, { minMs: 1_000, maxMs: 28 * 24 * 60 * 60 * 1_000 });
  } catch {
    return null;
  }
  if (extracted) {
    if (!needsDuration) return null;
    durationSeconds = extracted.milliseconds / 1_000;
    const before = extracted.before
      .replace(/\s+(?:for|بسبب|علشان|عشان)\s*$/iu, '')
      .trim();
    const after = extracted.after.trim();
    if (after && !/^(?:because(?:\s+of)?|reason:|for|بسبب|علشان|عشان)\s+/iu.test(after)) {
      text = before;
      trailingReason = after;
    } else {
      text = [before, after].filter(Boolean).join(' ').trim();
    }
  }
  text = text.replace(/\s+(?:for|بسبب|علشان|عشان)\s*$/iu, '').trim();
  const reasonMatch = /\s+(?:for|because(?:\s+of)?|reason:|بسبب|علشان|عشان)\s+(.+)$/iu.exec(text);
  const target = normalize(reasonMatch ? text.slice(0, reasonMatch.index) : text).replace(/^["']|["']$/gu, '');
  if (!target || target.length > 100) return null;
  if (needsDuration && durationSeconds === null) return null;
  const reason = trailingReason || (reasonMatch ? normalize(reasonMatch[1]).slice(0, 300) : 'No reason provided');
  return { target, reason, durationSeconds };
}


export function isTimedBanRequest(input) {
  const text = normalize(input);
  const ban = /\bban\b/iu.exec(text);
  if (!ban) return false;
  const banEnd = ban.index + ban[0].length;
  const dmSuffix = splitBanDmSuffix(text.slice(banEnd));
  const dmStart = dmSuffix?.dmMessage ? banEnd + dmSuffix.suffixIndex : Number.POSITIVE_INFINITY;
  const durationPattern = /\b\d+\s*(?:mo|months?|mos|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|y|yrs?|years?)\b/giu;
  for (const match of text.matchAll(durationPattern)) {
    if (match.index <= ban.index || match.index >= dmStart) continue;
    const between = text.slice(banEnd, match.index);
    // A duration in the explicitly separated DM body is not a ban expiry.
    if (/\b(?:and|then|after|later)\b/iu.test(between)) continue;
    return true;
  }
  return false;
}

export function explicitTimeoutDurationSeconds(input) {
  const text = String(input || '').normalize('NFKC');
  const hasUnitToken = /\b\d+\s*(?:mo|months?|mos|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|y|yrs?|years?)\b/iu.test(text);
  if (!hasUnitToken) return null;
  const parsed = extractDuration(text, { minMs: 1_000, maxMs: 28 * 24 * 60 * 60 * 1_000 });
  if (!parsed) throw new Error('The explicit timeout duration could not be parsed. Use 3s, 10m, 2h, or 1d.');
  return parsed.milliseconds / 1_000;
}
function splitBanDmSuffix(value) {
  const text = String(value || '');
  const emptyMarkers = [
    /\\s+--dm(?:-message)?\\s*$/iu,
    /\\s+(?:and\\s+)?(?:dm(?:\\s+message)?|direct\\s+message)\\s*[:=]?\\s*$/iu,
    /\\s+and\\s+send\\s+(?:(?:him|her|them)\\s+)?(?:this\\s+)?(?:dm|direct\\s+message)\\s*[:=]?\\s*$/iu,
    /\\s+and\\s+send\\s+in\\s+(?:his|her|their)\\s+dm\\s*$/iu
  ];
  if (emptyMarkers.some(pattern => pattern.test(text))) return null;
  const patterns = [
    /\s+--dm(?:-message)?\s+(.+)$/iu,
    /\s+(?:and\s+)?(?:dm(?:\s+message)?|direct\s+message)\s*[:=]\s*(.+)$/iu,
    /\s+and\s+send\s+(?:(?:him|her|them)\s+)?(?:this\s+)?(?:dm|direct\s+message)\s*[:=]\s*(.+)$/iu,
    /\s+and\s+send\s+in\s+(?:his|her|their)\s+dm(?:\s*[:=]\s*|\s+)(.+)$/iu
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(String(value || ''));
    if (!match) continue;
    const dmMessage = normalize(match[1]).replace(/^["']|["']$/gu, '').trim();
    if (!dmMessage) return null;
    return { commandText: normalize(String(value).slice(0, match.index)), dmMessage, suffixIndex: match.index };
  }
  return { commandText: normalize(value), dmMessage: '' };
}

export function parseFastIntent(input) {
  const text = normalize(input).replace(/^<@!?\d{17,22}>\s*/u, '');
  const memoryMatch = /^(?:please\s+)?(?:remember|save|store)\s+(?:this|that|the following|in memory)?\s*[:—-]?\s*(.+)$/iu.exec(text);
  if (memoryMatch) {
    const content = normalize(memoryMatch[1]).replace(/^["']|["']$/gu, '');
    if (content.length >= 5 && content.length <= 1000) {
      const slug = content.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 40) || createHash('sha256').update(content).digest('hex').slice(0, 12);
      return { intent: 'remember_server_fact', args: { key: 'note-' + slug, content } };
    }
  }
  const arabicMemoryMatch = /^(?:\u0627\u062d\u0641\u0638|\u0627\u0641\u062a\u0643\u0631|\u062a\u0630\u0643\u0631|\u0633\u062c\u0644)\s+(?:(?:\u062f\u0647|\u062f\u064a|\u0627\u0646|\u0625\u0646|\u0639\u0646\u062f\u0643)\s*)?[:—-]?\s*(.+)$/iu.exec(text);
  if (arabicMemoryMatch) {
    const content = normalize(arabicMemoryMatch[1]);
    if (content.length >= 5 && content.length <= 1000) {
      const slug = content.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 40) || createHash('sha256').update(content).digest('hex').slice(0, 12);
      return { intent: 'remember_server_fact', args: { key: 'note-' + slug, content } };
    }
  }
  const forgetMatch = /^(?:please\s+)?(?:forget|delete from memory|remove from memory)\s+(?:this|that|the note|the memory)?\s*[:—-]?\s*(.+)$/iu.exec(text);
  if (forgetMatch) {
    const key = normalize(forgetMatch[1]).toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 64);
    if (key.length >= 2) return { intent: 'forget_server_fact', args: { key } };
  }
  let match = /^(?:please\s+)?(?:turn|switch|set)\s+(?:the\s+)?public\s+chat\s+(off|on|disable|enable)$/iu.exec(text);
  if (match) return { intent: 'set_public_chat_access', args: { enabled: /^(?:on|enable)$/iu.test(match[1]) } };
  if (/^(?:اقفل|عطّل|عطل|وقف)\s+(?:الشات|الدردشة)\s+(?:العام|العامة)$/iu.test(text)) return { intent: 'set_public_chat_access', args: { enabled: false } };
  if (/^(?:افتح|فعّل|فعل|شغّل|شغل)\s+(?:الشات|الدردشة)\s+(?:العام|العامة)$/iu.test(text)) return { intent: 'set_public_chat_access', args: { enabled: true } };
  match = /^(?:turn|switch|set)\s+(?:the\s+)?owner\s+auto[- ]?confirm\s+(on|off|enable|disable)$/iu.exec(text);
  if (match) return { intent: 'set_owner_auto_confirm', args: { enabled: /^(?:on|enable)$/iu.test(match[1]) } };
  if (/^(?:فعّل|فعل|شغّل|شغل)\s+التأكيد\s+التلقائي\s+للمالك$/iu.test(text)) return { intent: 'set_owner_auto_confirm', args: { enabled: true } };
  if (/^(?:عطّل|عطل|اقفل|وقف)\s+التأكيد\s+التلقائي\s+للمالك$/iu.test(text)) return { intent: 'set_owner_auto_confirm', args: { enabled: false } };
  if (/^(?:(?:please\s+)?(?:show|get|check)\s+(?:the\s+)?(?:bot\s+)?(?:health|status|diagnostics)|(?:bot\s+)?(?:health|status|diagnostics|doctor)|(?:افحص|شيّك|شوف)\s+(?:صحة\s+)?(?:البوت|حالة\s+البوت))$/iu.test(text)) return { intent: 'get_bot_health', args: {} };
  if (/^(?:show|get)\s+(?:the\s+)?server overview$/iu.test(text)) return { intent: 'get_server_overview', args: {} };
  if (/^(?:list|show|get)\s+(?:the\s+)?(?:active\s+)?fleet rooms?$/iu.test(text)) return { intent: 'get_fleet_rooms', args: {} };

  const commands = [
    { re: /^(?:please\s+)?(?:bot\s+)?(ban|kick|unban)\s+(.+)$/iu, names: { ban: 'ban', kick: 'kick', unban: 'unban' } },
    { re: /^(?:please\s+)?(?:bot\s+)?(mute|timeout)\s+(.+)$/iu, names: { mute: 'timeout', timeout: 'timeout' } },
    { re: /^(?:please\s+)?(?:bot\s+)?(unmute|untimeout|remove\s+timeout)\s+(.+)$/iu, names: { unmute: 'remove_timeout', untimeout: 'remove_timeout', 'remove timeout': 'remove_timeout' } },
    { re: /^(احظر|حظر|باند|اطرد|طرد)\s+(.+)$/iu, names: { احظر: 'ban', حظر: 'ban', باند: 'ban', اطرد: 'kick', طرد: 'kick' } },
    { re: /^(اسكت|ميوت)\s+(.+)$/iu, names: { اسكت: 'timeout', ميوت: 'timeout' } },
    { re: /^(?:فك\s+الميوت|الغاء\s+الميوت|إلغاء\s+الميوت)\s+(.+)$/iu, operation: 'remove_timeout' }
  ];
  for (const command of commands) {
    match = command.re.exec(text);
    if (!match) continue;
    const operation = command.operation || command.names[match[1].toLowerCase()];
    const dmSuffix = operation === 'ban'
      ? splitBanDmSuffix(match[command.operation ? 1 : 2])
      : { commandText: match[command.operation ? 1 : 2], dmMessage: '' };
    if (!dmSuffix) return null;
    const parsed = parseTarget(dmSuffix.commandText, operation === 'timeout');
    if (!parsed) return null;
    return { intent: 'moderate_member', args: {
      member_name: parsed.target, operation, reason: parsed.reason,
      ...(operation === 'timeout' ? { duration_seconds: parsed.durationSeconds } : {}),
      ...(operation === 'ban' && dmSuffix.dmMessage ? { dm_message: dmSuffix.dmMessage } : {})
    } };
  }
  return null;
}

export function isSearchIntent(input) { return SEARCH.test(normalize(input)); }
export function classifyAssistantTask(input) {
  const text = normalize(input);
  if (SEARCH.test(text)) return 'research';
  if (/\b(?:debug|bug|stack trace|architecture|implement|regression|security|diagnose|database|sqlite|provider|model|api|code)\b/iu.test(text) ||
      /(?:خطأ|مشكلة|كود|برمجة|قاعدة بيانات|صلاحيات)/u.test(text)) return 'technical';
  if (/\b(?:channel|role|permission|kick|ban|timeout|moderate|fleet|duel|room|delete|create|rename|lock|unlock)\b/iu.test(text) ||
      /(?:قناة|رتبة|صلاحيات|طرد|حظر|روم|غرفة|فليت|دويِل)/u.test(text)) return 'administration';
  if (/[\u0600-\u06FF]/u.test(text)) return 'multilingual';
  return 'casual';
}

const EXPLICIT_DEEP_REASONING = /\b(?:step[- ]by[- ]step|in[- ]depth|deep dive|analy[sz]e|compare|evaluate|break down|explain (?:why|how)|think carefully|detailed|comprehensive|reason through)\b|(?:بالتفصيل|خطوة\s+بخطوة|حلل|تحليل\s+(?:عميق|معمق)|تفكير\s+عميق|قارن|قيّم|اشرح.{0,30}(?:لماذا|ليه|ازاي|إزاي))/iu;

export function selectReasoningEffort(input, taskClass = classifyAssistantTask(input)) {
  if (['technical', 'administration', 'research'].includes(String(taskClass || ''))) return 'medium';
  const text = normalize(input);
  if (text.length >= 420 || EXPLICIT_DEEP_REASONING.test(text)) return 'medium';
  return 'low';
}

export function isLikelyAdminIntent(input) {
  const text = normalize(input);
  const explicitServerMemoryIntent = /^(?:please\s+)?(?:remember|save|store|forget)\b/iu.test(text) || /\b(?:server|guild)\s+(?:fact|rule|setting|memory)\b/iu.test(text);
  const englishAdministrativeIntent = /\b(?:ban|kick|unban|mute|timeout|role|permission|channel|announce|broadcast|fleet|duel|moderate|delete|create|rename|lock|unlock|nickname|health|diagnostic|status|repair)\b/iu.test(text);
  const arabicAdministrativeIntent = /(?:\u062d\u0638\u0631|\u0627\u062d\u0638\u0631|\u0628\u0627\u0646\u062f|\u0637\u0631\u062f|\u0627\u0637\u0631\u062f|\u0627\u0633\u0643\u062a|\u0645\u064a\u0648\u062a|\u0631\u062a\u0628\u0629|\u0635\u0644\u0627\u062d\u064a\u0629|\u0642\u0646\u0627\u0629|\u0627\u0639\u0644\u0627\u0646|\u0625\u0639\u0644\u0627\u0646|\u062f\u0648\u064a\u0644|\u0631\u0648\u0645|\u063a\u0631\u0641\u0629|\u062a\u062a\u0628\u0639|\u0633\u062c\u0644\u0627\u062a|\u0635\u062d\u0629\s+\u0627\u0644\u0628\u0648\u062a)/u.test(text);
  return englishAdministrativeIntent || arabicAdministrativeIntent || explicitServerMemoryIntent;
}
export function extractSearchQuery(input) {
  return normalize(input)
    .replace(/^(?:please\s+)?(?:search(?:\s+the\s+web)?|look\s+up|research|find\s+online|ابحث|دور\s+على)\s*/iu, '')
    .replace(/^(?:for|about)\s+/iu, '')
    .replace(/^(?:what(?:'s| is)\s+the\s+latest\s+on|latest\s+news\s+about)\s*/iu, '')
    .slice(0, 300);
}
export function buildIntentCatalog({ advancedEnabled = false } = {}) {
  const lines = [];
  for (const name of INTENTS) {
    if (!advancedEnabled && ADVANCED.has(name)) continue;
    const schema = SCHEMAS.get(name);
    if (!schema) continue;
    const props = Object.entries(schema.properties || {}).map(([key, rule]) => key + ':' + (rule.enum ? rule.enum.join('|') : rule.type || 'value'));
    lines.push(name + ' required=' + (schema.required || []).join(',') + ' args={' + props.join(',') + '}');
  }
  return lines.join('\n');
}
function matchesType(value, type) {
  if (type === 'string') return typeof value === 'string';
  if (type === 'integer') return Number.isSafeInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return Boolean(value && typeof value === 'object' && !Array.isArray(value));
  return true;
}
export function validateStructuredIntent(value, { advancedEnabled = false } = {}) {
  const invalid = (message, code = 'ERR_AI_INVALID_ARGS') => { throw Object.assign(new Error(message), { code }); };
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['intent', 'args'].includes(key)) ||
      typeof value.intent !== 'string' || !value.args || typeof value.args !== 'object' || Array.isArray(value.args)) {
    invalid('Malformed structured intent.', 'ERR_AI_MALFORMED_JSON');
  }
  if (value.intent === 'chat') {
    if (Object.keys(value.args).length) invalid('Chat intent must have empty args.');
    return { intent: 'chat', args: {} };
  }
  if(value.intent==='execute_plan'){
    if(Object.keys(value.args).length!==1||!Array.isArray(value.args.steps)||value.args.steps.length<1||value.args.steps.length>3)invalid('An administrative plan must contain 1–3 steps.');
    const steps=value.args.steps.map((step,index)=>{if(!step||typeof step!=='object'||Array.isArray(step)||Object.keys(step).some(key=>!['intent','args'].includes(key))||!PLAN_ACTIONS.has(step.intent))invalid('Plan step '+(index+1)+' is not an approved channel or role operation.');return validateStructuredIntent({intent:step.intent,args:step.args},{advancedEnabled:false});});
    return {intent:'execute_plan',args:{steps}};
  }
  if (!INTENTS.includes(value.intent) || (ADVANCED.has(value.intent) && !advancedEnabled)) invalid('Intent is not allowlisted.', 'ERR_AI_INVALID_INTENT');
  const schema = SCHEMAS.get(value.intent);
  if (!schema) invalid('Intent has no executable schema.', 'ERR_AI_INVALID_INTENT');
  const props = schema.properties || {};
  for (const [key, item] of Object.entries(value.args)) {
    const rule = props[key];
    if (!rule || !matchesType(item, rule.type)) invalid('Invalid argument type or unknown argument: ' + key);
    if (rule.enum && !rule.enum.includes(item)) invalid('Invalid value for: ' + key);
    if (typeof item === 'string' && ((rule.minLength !== undefined && item.length < rule.minLength) || (rule.maxLength !== undefined && item.length > rule.maxLength))) invalid('Invalid length for: ' + key);
    if (typeof item === 'number' && ((rule.minimum !== undefined && item < rule.minimum) || (rule.maximum !== undefined && item > rule.maximum))) invalid('Out-of-range argument: ' + key);
    if (Array.isArray(item)) {
      if (rule.minItems !== undefined && item.length < rule.minItems) invalid('Too few items in: ' + key);
      if (rule.maxItems !== undefined && item.length > rule.maxItems) invalid('Too many items in: ' + key);
      if (rule.items?.type && !item.every(value => matchesType(value, rule.items.type))) invalid('Invalid array item type: ' + key);
    }
  }
  for (const key of schema.required || []) if (value.args[key] === undefined) invalid('Missing argument: ' + key);
  if (value.intent === 'fleet_room_action' && !['kick', 'ban'].includes(value.args.fleet_action)) invalid('This Fleet operation is disabled until verification is implemented.', 'ERR_AI_UNVERIFIED_OPERATION');
  if (value.intent === 'manage_channel' && !['rename', 'move', 'set_topic', 'set_slowmode', 'lock', 'unlock'].includes(value.args.operation)) invalid('This channel operation has no verifier.', 'ERR_AI_UNVERIFIED_OPERATION');
  if (value.intent === 'edit_role' && !['rename', 'set_color', 'set_permissions', 'set_position'].includes(value.args.operation)) invalid('This role operation has no verifier.', 'ERR_AI_UNVERIFIED_OPERATION');
  return { intent: value.intent, args: value.args };
}
export function parseStructuredIntentText(content, options = {}) {
  const raw = String(content || '').trim().replace(/^\x60{3}(?:json)?\s*/iu, '').replace(/\s*\x60{3}$/u, '');
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw Object.assign(new Error('The model did not return valid JSON intent.'), { code: 'ERR_AI_MALFORMED_JSON' }); }
  return validateStructuredIntent(parsed, options);
}
