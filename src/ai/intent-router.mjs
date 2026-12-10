import { AI_TOOL_ALLOWLIST } from './tools.mjs';

const ACTION_SCHEMAS = new Map(AI_TOOL_ALLOWLIST.map(entry => [entry.function.name, entry.function.parameters || {}]));
const BASE_INTENTS = Object.freeze([
  'get_server_overview', 'get_bot_health', 'get_fleet_rooms', 'list_server_structure',
  'get_member_name_change_audit', 'set_public_chat_access', 'set_owner_auto_confirm',
  'moderate_member', 'manage_member_role', 'create_channel', 'manage_channel',
  'delete_channel', 'delete_text_channel', 'create_text_channel', 'set_channel_access',
  'edit_role', 'create_role', 'delete_role', 'send_channel_message',
  'send_direct_message', 'send_role_dm_campaign', 'fleet_room_action',
  'fleet_host_duel', 'fleet_stop_room', 'remember_server_fact', 'forget_server_fact',
  'create_self_repair_pr', 'create_code_change_pr', 'rollback_code_change_pr'
]);
const ADVANCED_INTENTS = new Set(['create_code_change_pr', 'rollback_code_change_pr']);
const SEARCH_PATTERN = /(?:\b(?:search(?:\s+the\s+web)?|look\s+up|research|find\s+online|latest\s+news|current\s+price|what(?:'s| is)\s+the\s+latest)\b|ابحث|دور\s+على|هات\s+آخر|آخر\s+الأخبار|اخر\s+الاخبار)/iu;

function normalize(value) {
  return String(value || '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
}
function parseDuration(value) {
  const match = /(?:^|\s)(\d{1,5})\s*(s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hours?|d|days?|ثواني?|دقائق?|دقيقة|ساعات?|ساعة|أيام?|يوم)(?=\s|$)/iu.exec(value);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multiplier = /^(?:s|sec)/u.test(unit) || /ث/u.test(unit) ? 1
    : /^(?:m|min)/u.test(unit) || /د/u.test(unit) ? 60
      : /^(?:h|hour)/u.test(unit) || /س/u.test(unit) ? 3600 : 86400;
  return Number.isSafeInteger(amount * multiplier) ? amount * multiplier : null;
}
function parseTarget(value, needsDuration = false) {
  let text = normalize(value);
  const durationSeconds = parseDuration(text);
  if (durationSeconds !== null) text = text.replace(/(?:^|\s)\d{1,5}\s*(?:s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hours?|d|days?|ثواني?|دقائق?|دقيقة|ساعات?|ساعة|أيام?|يوم)(?=\s|$)/iu, ' ').trim();
  const reasonMatch = /\s+(?:for|because(?:\s+of)?|reason:|بسبب|علشان|عشان)\s+(.+)$/iu.exec(text);
  const target = normalize(reasonMatch ? text.slice(0, reasonMatch.index) : text).replace(/^["']|["']$/gu, '');
  if (!target || target.length > 100) return null;
  if (needsDuration && (durationSeconds === null || durationSeconds < 60 || durationSeconds > 2419200)) return null;
  return { target, reason: reasonMatch ? normalize(reasonMatch[1]).slice(0, 300) : 'No reason provided', durationSeconds };
}
export function parseFastIntent(input) {
  const text = normalize(input).replace(/^<@!?\d{17,22}>\s*/u, '');
  let match = /^(?:please\s+)?(?:turn|switch|set)\s+(?:the\s+)?public\s+chat\s+(off|on|disable|enable)$/iu.exec(text);
  if (match) return { intent: 'set_public_chat_access', args: { enabled: /^(?:on|enable)$/iu.test(match[1]) } };
  if (/^(?:اقفل|عطّل|عطل|وقف)\s+(?:الشات|الدردشة)\s+(?:العام|العامة)$/iu.test(text)) return { intent: 'set_public_chat_access', args: { enabled: false } };
  if (/^(?:افتح|فعّل|فعل|شغّل|شغل)\s+(?:الشات|الدردشة)\s+(?:العام|العامة)$/iu.test(text)) return { intent: 'set_public_chat_access', args: { enabled: true } };
  if (/^(?:(?:please\s+)?(?:show|get|check)\s+(?:the\s+)?(?:bot\s+)?(?:health|status|diagnostics)|(?:bot\s+)?(?:health|status|diagnostics|doctor)|(?:افحص|شيّك|شوف)\s+(?:صحة\s+)?(?:البوت|حالة\s+البوت))$/iu.test(text)) return { intent: 'get_bot_health', args: {} };
  if (/^(?:show|get)\s+(?:the\s+)?server overview$/iu.test(text)) return { intent: 'get_server_overview', args: {} };
  if (/^(?:list|show|get)\s+(?:the\s+)?(?:active\s+)?fleet rooms?$/iu.test(text)) return { intent: 'get_fleet_rooms', args: {} };
  const commands = [
    { pattern: /^(?:please\s+)?(ban|kick|unban)\s+(.+)$/iu, names: { ban: 'ban', kick: 'kick', unban: 'unban' } },
    { pattern: /^(?:please\s+)?(mute|timeout)\s+(.+)$/iu, names: { mute: 'timeout', timeout: 'timeout' } },
    { pattern: /^(?:please\s+)?(unmute|untimeout|remove\s+timeout)\s+(.+)$/iu, names: { unmute: 'remove_timeout', untimeout: 'remove_timeout', 'remove timeout': 'remove_timeout' } },
    { pattern: /^(احظر|حظر|باند|اطرد|طرد)\s+(.+)$/iu, names: { 'احظر': 'ban', 'حظر': 'ban', 'باند': 'ban', 'اطرد': 'kick', 'طرد': 'kick' } },
    { pattern: /^(اسكت|ميوت)\s+(.+)$/iu, names: { 'اسكت': 'timeout', 'ميوت': 'timeout' } },
    { pattern: /^(?:فك\s+الميوت|الغاء\s+الميوت|إلغاء\s+الميوت)\s+(.+)$/iu, operation: 'remove_timeout' }
  ];
  for (const command of commands) {
    match = command.pattern.exec(text);
    if (!match) continue;
    const operation = command.operation || command.names[match[1].toLowerCase()];
    const parsed = parseTarget(match[command.operation ? 1 : 2], operation === 'timeout');
    if (!parsed) return null;
    return { intent: 'moderate_member', args: { member_name: parsed.target, operation, reason: parsed.reason, ...(operation === 'timeout' ? { duration_seconds: parsed.durationSeconds } : {}) } };
  }
  return null;
}
export function isSearchIntent(input) { return SEARCH_PATTERN.test(normalize(input)); }
export function isLikelyAdminIntent(input) {
  return /\b(?:ban|kick|unban|mute|timeout|role|permission|channel|announce|broadcast|fleet|duel|moderate|delete|create|rename|lock|unlock|nickname|health|diagnostic|status|remember|forget|repair)\b|حظر|احظر|باند|طرد|اطرد|اسكت|ميوت|رتبة|صلاحية|قناة|اعلان|إعلان|دويِل|روم|غرفة|تتبع|سجلات|صحة\s+البوت/iu.test(normalize(input));
}
export function extractSearchQuery(input) {
  return normalize(input).replace(/^(?:please\s+)?(?:search(?:\s+the\s+web)?|look\s+up|research|find\s+online|ابحث|دور\s+على)\s*/iu, '').replace(/^(?:what(?:'s| is)\s+the\s+latest\s+on|latest\s+news\s+about)\s*/iu, '').slice(0, 300);
}
export function buildIntentCatalog({ advancedEnabled = false } = {}) {
  const rows = [];
  for (const name of BASE_INTENTS) {
    if (!advancedEnabled && ADVANCED_INTENTS.has(name)) continue;
    const schema = ACTION_SCHEMAS.get(name);
    if (!schema) continue;
    const fields = Object.entries(schema.properties || {}).map(([key, rule]) => key + ':' + (rule.enum ? rule.enum.join('|') : rule.type || 'value'));
    rows.push(name + ' required=' + (schema.required || []).join(',') + ' args={' + fields.join(',') + '}');
  }
  return rows.join('\n');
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
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['intent', 'args'].includes(key)) || typeof value.intent !== 'string' || !value.args || typeof value.args !== 'object' || Array.isArray(value.args)) invalid('Malformed structured intent.', 'ERR_AI_MALFORMED_JSON');
  if (value.intent === 'chat') {
    if (Object.keys(value.args).length) invalid('Chat intent must have empty args.');
    return { intent: 'chat', args: {} };
  }
  if (!BASE_INTENTS.includes(value.intent) || (!advancedEnabled && ADVANCED_INTENTS.has(value.intent))) invalid('Intent is not allowlisted.', 'ERR_AI_INVALID_INTENT');
  const schema = ACTION_SCHEMAS.get(value.intent);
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
      if (rule.items?.type && !item.every(entry => matchesType(entry, rule.items.type))) invalid('Invalid array item type: ' + key);
    }
  }
  for (const key of schema.required || []) if (value.args[key] === undefined) invalid('Missing argument: ' + key);
  return { intent: value.intent, args: value.args };
}
export function parseStructuredIntentText(content, options = {}) {
  const raw = String(content || '').trim().replace(/^\x60{3}(?:json)?\s*/iu, '').replace(/\s*\x60{3}$/u, '');
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw Object.assign(new Error('The model did not return valid JSON intent.'), { code: 'ERR_AI_MALFORMED_JSON' }); }
  return validateStructuredIntent(parsed, options);
}
