'use strict';

const channelId = /^[CG][A-Z0-9]{2,31}$/;
const timestamp = /^\d{10,13}\.\d{6}$/;
const eventId = /^Ev[A-Za-z0-9]{2,64}$/;

function authorizedEvent(payload, config) {
    const event = payload?.event;
    if (payload?.type !== 'event_callback' || payload.team_id !== config.teamId || payload.api_app_id !== config.appId
        || !eventId.test(payload.event_id) || event?.type !== 'message' || event.subtype || event.bot_id || event.bot_profile
        || !['channel', 'group'].includes(event.channel_type) || !channelId.test(event.channel)
        || !timestamp.test(event.ts) || event.thread_ts && !timestamp.test(event.thread_ts)
        || typeof event.text !== 'string' || event.text.length > 40000) return null;
    const discordUserId = config.permitted.get(event.user);
    if (!discordUserId) return null;
    return { id: payload.event_id, text: event.text, channel: event.channel, ts: event.ts,
        threadTs: event.thread_ts || event.ts, discordUserId };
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
            if (!/https?:\/\//i.test(event.text)) return true;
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
