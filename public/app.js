const $ = selector => document.querySelector(selector);
const state = { data: null, selectedGuild: null };
const commands = [['ban', 'Ban / حظر'], ['unban', 'Unban'], ['kick', 'Kick / طرد'], ['mute', 'Mute / اسكات'], ['unmute', 'Unmute'], ['warn', 'Warn / تحذير'], ['warnings', 'Warnings'], ['removewarn', 'Remove warning'], ['clear', 'Clear / مسح'], ['lock', 'Lock / قفل'], ['unlock', 'Unlock'], ['slowmode', 'Slowmode / بطء'], ['nick', 'Nickname'], ['role', 'Role add/remove'], ['move', 'Voice move'], ['track', 'Player tracking'], ['tracklist', 'Tracker list'], ['untrack', 'Remove tracker'], ['newgamedetect', 'New-game alerts'], ['logs', 'Audit log search'], ['logchannel', 'Log destinations'], ['duel', 'Fleet Duel'], ['prefix', 'Prefix settings'], ['alias', 'Command aliases'], ['announce', 'Admin announcements']];
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const list = value => Array.isArray(value) ? value.join(', ') : '';
const parseList = value => String(value || '').split(',').map(item => item.trim()).filter(Boolean);
const safeUrl = value => /^https?:\/\//iu.test(String(value || '')) ? String(value) : '#';
function time(value) { if (!value) return '—'; const date = new Date(value); return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
function currentConfig() { return state.data?.guilds?.[state.selectedGuild] || {}; }
function metricP95(metric) { return Number.isFinite(metric?.p95Ms) ? `${metric.p95Ms}ms` : '—'; }
async function load() { const response = await fetch('/api/state'); if (!response.ok) return; state.data = await response.json(); const guilds = Object.values(state.data.guilds || {}); if (!state.selectedGuild || !state.data.guilds[state.selectedGuild]) state.selectedGuild = guilds[0]?.id || 'demo'; render(); }
function render() { const data = state.data || {}; const bot = data.bot || {}; const telemetry = data.telemetry || {}; $('#botState').textContent = bot.status === 'online' ? 'BOT ONLINE' : 'PREVIEW MODE'; $('#gatewayStatus').textContent = bot.status === 'online' ? 'ONLINE' : bot.status === 'preview-mode' ? 'PREVIEW' : 'TOKEN REQUIRED'; $('#activeHost').textContent = 'single host'; const gatewayPing = data.performance?.gatewayPingMs; $('#latency').textContent = Number.isFinite(gatewayPing) ? `${Math.round(gatewayPing)}ms` : '—'; $('#syncStatus').textContent = telemetry.skLastError ? 'DEGRADED' : 'HEALTHY'; $('#presenceValue').textContent = bot.status === 'online' ? 'Idle' : 'Preview'; $('#roomCount').textContent = telemetry.skRooms || data.rooms?.length || 0; $('#trackerCount').textContent = data.trackers?.length || 0; $('#lastSync').textContent = time(telemetry.skLastSync); const timings = data.performance?.timings || {}; $('#slashP95').textContent = metricP95(timings['command.slash']); $('#prefixP95').textContent = metricP95(timings['command.prefix']); $('#fleetP95').textContent = metricP95(timings['fleet.request']); $('#eventLoopP95').textContent = metricP95(data.performance?.eventLoop?.p95Ms === null || data.performance?.eventLoop?.p95Ms === undefined ? null : { p95Ms: data.performance.eventLoop.p95Ms }); $('#footerState').textContent = bot.status === 'online' ? `connected as ${bot.username}` : 'preview mode'; renderGuilds(); renderEditor(); renderRooms(data.rooms || []); renderTrackers(data.trackers || []); renderLogs(data.logs || []); renderTimeline(data.logs || []); }
function renderGuilds() { const guilds = Object.values(state.data?.guilds || {}); $('#guildSelect').innerHTML = guilds.map(guild => `<option value="${esc(guild.id)}">${esc(guild.name || guild.id)}</option>`).join(''); $('#guildSelect').value = state.selectedGuild; }
function renderEditor() { const config = currentConfig(); $('#prefixInput').value = config.prefix || '!'; $('#dmInput').checked = config.dmPunishments !== false; $('#modRolesInput').value = list(config.modRoles); $('#adminRolesInput').value = list(config.adminRoles); $('#protectedRoleIdsInput').value = list(config.protectedRoleIds); $('#logModerationInput').value = config.logChannels?.moderation || ''; $('#logAnnouncementsInput').value = config.logChannels?.announcements || ''; $('#logDuelInput').value = config.logChannels?.duel || ''; $('#logTrackingInput').value = config.logChannels?.tracking || ''; $('#trackingDefaultChannelInput').value = config.tracking?.defaultChannelId || '1580179966505787404'; $('#logAllInput').value = config.logChannels?.all || ''; $('#logMembersInput').value = config.logChannels?.members || ''; $('#logMessagesInput').value = config.logChannels?.messages || ''; $('#logAvatarsInput').value = config.logChannels?.avatars || ''; $('#newGameDestinationInput').value = config.newGameDetect?.destination || 'channel'; $('#newGameChannelInput').value = config.newGameDetect?.channelId || ''; $('#newGameRecipientInput').value = config.newGameDetect?.recipientId || ''; $('#newGameMentionInput').value = config.newGameDetect?.mention || ''; $('#newGameEnabledInput').checked = config.newGameDetect?.enabled === true; $('#commandRules').innerHTML = commands.map(([id, label]) => { const rule = config.commands?.[id] || {}; const aliases = config.aliases?.[id] || []; return `<div class="rule-row"><div class="rule-title"><strong>${esc(label)}</strong><small>${rule.autoDelete ? 'auto-delete on' : 'trigger retained'} · ${rule.dm === false ? 'DM off' : 'DM on'}</small></div><input class="switch rule-enabled" data-command="${esc(id)}" type="checkbox" ${rule.enabled === false ? '' : 'checked'}><div class="rule-controls"><label>Aliases<input class="rule-aliases" data-command="${esc(id)}" value="${esc(list(aliases))}" placeholder="custom aliases"></label><label>Allowed roles<input class="rule-allowed-roles" data-command="${esc(id)}" value="${esc(list(rule.allowedRoles))}" placeholder="role IDs"></label><label>Ignored roles<input class="rule-ignored-roles" data-command="${esc(id)}" value="${esc(list(rule.ignoredRoles))}" placeholder="role IDs"></label><label>Allowed channels<input class="rule-allowed-channels" data-command="${esc(id)}" value="${esc(list(rule.allowedChannels))}" placeholder="channel IDs"></label><label>Ignored channels<input class="rule-ignored-channels" data-command="${esc(id)}" value="${esc(list(rule.ignoredChannels))}" placeholder="channel IDs"></label><label class="inline-check">Auto-delete<input class="rule-autodelete" data-command="${esc(id)}" type="checkbox" ${rule.autoDelete ? 'checked' : ''}></label><label class="inline-check">Punishment DM<input class="rule-dm" data-command="${esc(id)}" type="checkbox" ${rule.dm === false ? '' : 'checked'}></label></div></div>`; }).join(''); }
function renderRooms(rooms) { $('#trackingBadge').textContent = `${rooms.length} ROOMS`; $('#rooms').innerHTML = rooms.map(room => `<article class="room-card"><div class="room-id">${esc(room.id)}</div><div class="room-title">${esc(room.mode)}</div><div class="room-meta"><span>${esc(room.region)}</span><span>${esc(room.count)} players</span></div><a class="room-link" href="${esc(safeUrl(room.link))}" target="_blank" rel="noreferrer">Open room ↗</a></article>`).join('') || '<div class="panel muted">No live rooms in this snapshot.</div>'; }
function renderTrackers(trackers) { trackers = trackers.filter(item => !state.selectedGuild || item.guildId === state.selectedGuild); $('#trackers').innerHTML = trackers.map(item => `<div class="tracker-row"><span class="tracker-player">${esc(item.playerName)}<small class="muted"> · requested by ${esc(item.requesterId === 'preview' ? 'preview' : item.requesterId)}</small></span><span class="tracker-status">${item.forever ? 'UNLIMITED' : `${esc(item.remaining)} LEFT`} · ${esc((item.destination || 'both').toUpperCase())}${item.channelId ? ` · <#${esc(item.channelId)}>` : ''} · ${esc(item.status || 'WATCHING')}</span></div>`).join('') || '<div class="muted">No active trackers.</div>'; }
function renderLogs(logs) { logs = logs.filter(item => !item.guildId || item.guildId === state.selectedGuild); const config = currentConfig(); $('#modLogChannel').textContent = config.logChannels?.all || '—'; $('#messageLogChannel').textContent = config.logChannels?.messages || '—'; $('#avatarLogChannel').textContent = config.logChannels?.avatars || '—'; $('#memberLogChannel').textContent = config.logChannels?.members || '—'; $('#moderationLogChannel').textContent = config.logChannels?.moderation || config.logChannels?.all || '—'; $('#announcementLogChannel').textContent = config.logChannels?.announcements || config.logChannels?.all || '—'; $('#duelLogChannel').textContent = config.logChannels?.duel || config.logChannels?.all || '—'; $('#trackingLogChannel').textContent = config.logChannels?.tracking || config.logChannels?.all || '—'; $('#logsList').innerHTML = logs.slice(0, 6).map(log => `<div class="event"><b>${esc(log.type || 'EVENT')}</b>${esc(log.action || log.roomId || 'System event')} <span class="muted">${time(log.at)}</span></div>`).join('') || '<div class="muted">No events yet.</div>'; }
function renderTimeline(logs) { logs = logs.filter(item => !item.guildId || item.guildId === state.selectedGuild); const rows = [...logs.slice(0, 4), { type: 'sync', at: state.data?.telemetry?.skLastSync }, { type: 'host', at: new Date().toISOString() }]; $('#timeline').innerHTML = rows.map(row => `<div class="timeline-row"><span class="timeline-time">${time(row.at)}</span><span class="timeline-type">${esc(String(row.type || 'event').toUpperCase())}</span><span>${esc(row.action || row.roomId || (row.type === 'sync' ? 'SK serverlist synchronized' : 'single host ready'))}</span></div>`).join(''); }
function readRuleValue(className, command) { return document.querySelector(`.${className}[data-command="${CSS.escape(command)}"]`); }
document.querySelectorAll('.nav-item').forEach(button => button.addEventListener('click', () => { document.querySelectorAll('.nav-item').forEach(item => item.classList.remove('active')); document.querySelectorAll('.section').forEach(section => section.classList.remove('active')); button.classList.add('active'); $(`#${button.dataset.section}`).classList.add('active'); }));
$('#guildSelect').addEventListener('change', event => { state.selectedGuild = event.target.value; render(); });
$('#saveRules').addEventListener('click', async () => {
  const button = $('#saveRules');
  const status = $('#saveStatus');
  button.disabled = true;
  button.textContent = 'Saving…';
  status.textContent = 'Applying policy changes…';
  try {
    const commandsConfig = {};
    const aliases = {};
    for (const [id] of commands) {
      const existing = { ...(currentConfig().commands?.[id] || {}) };
      existing.enabled = readRuleValue('rule-enabled', id).checked;
      existing.autoDelete = readRuleValue('rule-autodelete', id).checked;
      existing.dm = readRuleValue('rule-dm', id).checked;
      existing.allowedRoles = parseList(readRuleValue('rule-allowed-roles', id).value);
      existing.ignoredRoles = parseList(readRuleValue('rule-ignored-roles', id).value);
      existing.allowedChannels = parseList(readRuleValue('rule-allowed-channels', id).value);
      existing.ignoredChannels = parseList(readRuleValue('rule-ignored-channels', id).value);
      commandsConfig[id] = existing;
      aliases[id] = parseList(readRuleValue('rule-aliases', id).value);
    }
    const payload = {
      prefix: $('#prefixInput').value.trim() || '!',
      dmPunishments: $('#dmInput').checked,
      modRoles: parseList($('#modRolesInput').value),
      adminRoles: parseList($('#adminRolesInput').value),
      protectedRoleIds: parseList($('#protectedRoleIdsInput').value),
      aliases,
      commands: commandsConfig,
      logChannels: {
        all: $('#logAllInput').value.trim(),
        members: $('#logMembersInput').value.trim(),
        messages: $('#logMessagesInput').value.trim(),
        avatars: $('#logAvatarsInput').value.trim(),
        moderation: $('#logModerationInput').value.trim(),
        announcements: $('#logAnnouncementsInput').value.trim(),
        duel: $('#logDuelInput').value.trim(),
        tracking: $('#logTrackingInput').value.trim()
      },
      tracking: {
        defaultChannelId: $('#trackingDefaultChannelInput').value.trim() || '1580179966505787404'
      },
      newGameDetect: {
        enabled: $('#newGameEnabledInput').checked,
        destination: $('#newGameDestinationInput').value,
        channelId: $('#newGameChannelInput').value.trim(),
        recipientId: $('#newGameRecipientInput').value.trim(),
        mention: $('#newGameMentionInput').value.trim()
      }
    };
    const response = await fetch(`/api/guilds/${encodeURIComponent(state.selectedGuild)}/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || result.error || `HTTP ${response.status}`);
    state.data.guilds[state.selectedGuild] = result;
    render();
    status.textContent = 'Configuration saved and verified.';
    button.textContent = 'Saved';
  } catch (error) {
    status.textContent = `Save failed: ${error.message}`;
    button.textContent = 'Retry save';
  } finally {
    button.disabled = false;
    if (button.textContent === 'Saved') setTimeout(() => { button.textContent = 'Save rules'; }, 1400);
  }
});
$('#refreshLogs').addEventListener('click', load); load(); setInterval(load, 12000);
