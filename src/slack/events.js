'use strict';

const { usesSlackUnfurl } = require('./config');

const channelId = /^[CG][A-Z0-9]{2,31}$/;
const timestamp = /^\d{10,13}\.\d{6}$/;
const unfurlTimestamp = /^\d{9,13}\.\d{1,6}$/;
const eventId = /^Ev[A-Za-z0-9]{2,64}$/;

function authorizedEvent(payload, config) {
    const event = payload?.event;
    if (payload?.type !== 'event_callback' || payload.team_id !== config.teamId || payload.api_app_id !== config.appId
        || !eventId.test(payload.event_id) || !event || event.subtype || event.bot_id || event.bot_profile || !channelId.test(event.channel)) return null;
    const botAuthorizations = Array.isArray(payload.authorizations) ? payload.authorizations.filter(item => item?.is_bot === true) : [];
    if (config.botUserId && botAuthorizations.length && !botAuthorizations.some(item => item.user_id === config.botUserId)) return null;
    const discordUserId = config.permitted.get(event.user);
    if (!discordUserId) return null;
    const base = { id: payload.event_id, channel: event.channel, discordUserId };
    if (event.type === 'link_shared') {
        // Enterprise events omit source. Valid channel IDs and message timestamps still exclude composers.
        if ((event.source !== undefined && event.source !== 'conversations_history') || event.is_bot_user_member !== true
            || !unfurlTimestamp.test(event.message_ts) || event.thread_ts && !unfurlTimestamp.test(event.thread_ts)
            || !Array.isArray(event.links)) return null;
        const urls = [...new Set(event.links.map(link => link?.url).filter(url => typeof url === 'string'
            && url.length <= 8192 && usesSlackUnfurl(url, config.unfurlDomains)))].slice(0, 5);
        if (!urls.length) return null;
        return { ...base, urls, ts: event.message_ts, threadTs: event.thread_ts || event.message_ts,
            refresh: event.is_unfurl_refresh === true };
    }
    if (event.type !== 'message' || !['channel', 'group'].includes(event.channel_type) || !timestamp.test(event.ts)
        || event.thread_ts && !timestamp.test(event.thread_ts) || typeof event.text !== 'string' || event.text.length > 40000) return null;
    return { ...base, text: event.text, ts: event.ts, threadTs: event.thread_ts || event.ts };
}

function createSlackInbox(config, expand, warn = (_message) => {}) {
    const seen = new Map();
    const pending = [];
    let active = null, closed = false;
    const WindowMs = 15 * 60 * 1000;

    function drain() {
        if (closed || active || !pending.length) return;
        const event = pending.shift();
        active = Promise.resolve().then(() => expand(event))
            .catch(() => warn('Slack expansion stopped after an error'))
            .finally(() => { active = null; drain(); });
    }

    return {
        accept(payload) {
            if (closed) return false;
            const event = authorizedEvent(payload, config);
            if (!event) return true;
            if ('text' in event && !/https?:\/\//i.test(event.text)) return true;
            const now = Date.now();
            for (const [id, at] of seen) {
                if (now - at < WindowMs && seen.size < 4096) break;
                seen.delete(id);
            }
            if (seen.has(event.id)) return true;
            // Leave a full inbox unacknowledged so Slack can redeliver the event.
            if (pending.length >= 16) return false;
            seen.set(event.id, now);
            pending.push(event);
            drain();
            return true;
        },
        async close() {
            closed = true;
            pending.length = 0;
            await active;
        },
    };
}

async function channelAvailable(api, id, teamId) {
    const info = await api.call('conversations.info', { channel: id });
    const channel = info.channel;
    return channel?.id === id && channel.is_member === true && channel.is_archived !== true
        && (channel.is_channel === true || channel.is_group === true)
        && channel.is_im !== true && channel.is_mpim !== true
        && (!channel.context_team_id || channel.context_team_id === teamId);
}

module.exports = { authorizedEvent, createSlackInbox, channelAvailable };
