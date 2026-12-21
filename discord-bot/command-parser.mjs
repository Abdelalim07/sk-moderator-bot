const TOKEN_PATTERN = /(?:[^\s"]+|"[^"]*")+/gu;
const ALIAS_PATTERN = /^[a-z0-9_-]{1,32}$/iu;

export function tokenizeCommand(input) {
  return (String(input || '').match(TOKEN_PATTERN) || []).map(value => {
    const signedQuotedValue = /^([+-])"([^"]*)"$/u.exec(value);
    if (signedQuotedValue) return signedQuotedValue[1] + signedQuotedValue[2];
    return value.replace(/^"|"$/gu, '');
  });
}

function customAliasOwner(alias, configuredAliases = {}) {
  const normalized = String(alias || '').toLocaleLowerCase('en-US');
  for (const [command, values] of Object.entries(configuredAliases)) {
    if (Array.isArray(values) && values.some(value => String(value).toLocaleLowerCase('en-US') === normalized)) return command;
  }
  return null;
}

export function parseCommand(content, config = {}, builtInAliases = {}) {
  const text = String(content || '');
  const prefix = String(config.prefix || '!');
  const prefixed = Boolean(prefix && text.startsWith(prefix));
  if (!prefixed) {
    const parts = tokenizeCommand(text.trim());
    const token = parts.shift();
    if (!token || !ALIAS_PATTERN.test(token)) return null;
    const owner = customAliasOwner(token, config.aliases);
    if (owner && Object.hasOwn(builtInAliases, owner)) {
      return { name: owner, args: parts, source: 'custom-alias', prefixed: false };
    }
    const builtIn = Object.entries(builtInAliases).find(([name, values]) =>
      String(name).toLocaleLowerCase('en-US') !== token.toLocaleLowerCase('en-US') &&
      values.some(value => String(value).toLocaleLowerCase('en-US') === token.toLocaleLowerCase('en-US'))
    )?.[0];
    if (!builtIn) return null;
    return { name: builtIn, args: parts, source: 'built-in-alias', prefixed: false };
  }
  const parts = tokenizeCommand(text.slice(prefix.length).trim());
  const raw = parts.shift()?.toLocaleLowerCase('en-US');
  if (!raw) return null;
  const custom = customAliasOwner(raw, config.aliases);
  const builtIn = Object.entries(builtInAliases).find(([, values]) =>
    values.some(value => String(value).toLocaleLowerCase('en-US') === raw)
  )?.[0];
  return { name: custom || builtIn || raw, args: parts, source: custom ? 'custom-alias' : 'prefix', prefixed: true };
}

export function addCustomAlias(configuredAliases = {}, command, alias, builtInAliases = {}) {
  const canonical = String(command || '').trim().toLocaleLowerCase('en-US');
  const value = String(alias || '').trim();
  const normalized = value.toLocaleLowerCase('en-US');
  if (!Object.hasOwn(builtInAliases, canonical)) throw new Error('Unknown command target.');
  if (!ALIAS_PATTERN.test(value)) throw new Error('Aliases must use 1–32 letters, numbers, underscores, or hyphens.');
  const reserved = new Set(Object.entries(builtInAliases).flatMap(([name, values]) => [name, ...values].map(item => String(item).toLocaleLowerCase('en-US'))));
  if (reserved.has(normalized)) throw new Error('This alias conflicts with a built-in command.');
  for (const [owner, values] of Object.entries(configuredAliases)) {
    if (owner !== canonical && Array.isArray(values) && values.some(item => String(item).toLocaleLowerCase('en-US') === normalized)) {
      throw new Error('This alias is already assigned to another command.');
    }
  }
  const next = structuredClone(configuredAliases);
  const values = Array.isArray(next[canonical]) ? next[canonical].map(String) : [];
  if (!values.some(item => item.toLocaleLowerCase('en-US') === normalized)) values.push(value);
  next[canonical] = values;
  return next;
}

export function removeCustomAlias(configuredAliases = {}, command, alias, builtInAliases = {}) {
  const canonical = String(command || '').trim().toLocaleLowerCase('en-US');
  const normalized = String(alias || '').trim().toLocaleLowerCase('en-US');
  if (!Object.hasOwn(builtInAliases, canonical)) throw new Error('Unknown command target.');
  const next = structuredClone(configuredAliases);
  next[canonical] = (Array.isArray(next[canonical]) ? next[canonical] : [])
    .filter(value => String(value).toLocaleLowerCase('en-US') !== normalized);
  return next;
}

export function normalizeCustomAliasMap(configuredAliases = {}, builtInAliases = {}) {
  const normalized = {};
  for (const [command, values] of Object.entries(configuredAliases)) {
    if (!Object.hasOwn(builtInAliases, command) || !Array.isArray(values)) continue;
    for (const value of values) {
      try { Object.assign(normalized, { [command]: addCustomAlias(normalized, command, value, builtInAliases)[command] }); }
      catch { /* Ignore legacy conflicting entries instead of breaking command handling. */ }
    }
  }
  return normalized;
}
