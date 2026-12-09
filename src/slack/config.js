'use strict';

const { dashboardAdminUserIds, isDiscordUserId } = require('../dashboardAdminPolicy');

const userId = /^[UW][A-Z0-9]{2,31}$/;
const teamId = /^T[A-Z0-9]{2,31}$/;
const appId = /^A[A-Z0-9]{2,31}$/;

function readUnfurlDomains(value) {
    if (value === undefined) return new Set();
    if (!Array.isArray(value) || value.length > 5) throw new Error('Slack supports up to five app unfurl domains.');
    const domains = value.map(domain => {
        if (typeof domain !== 'string' || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain) || domain.length > 253) {
            throw new Error('Slack unfurl domains must be hostnames without a scheme or path.');
        }
        return domain.toLowerCase();
    });
    return new Set(domains);
}

function usesSlackUnfurl(rawUrl, domains) {
    if (!domains?.size) return false;
    let url;
    try { url = new URL(rawUrl); } catch { return false; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return false;
    return [...domains].some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain));
}

function readApp(app, providerId, common, env, credentials) {
    const prefix = providerId ? 'SLACK_' + providerId.toUpperCase() : 'SLACK';
    const privateApp = credentials?.[providerId || 'shared'];
    const appToken = credentials ? privateApp?.appToken : env[prefix + '_APP_TOKEN'];
    const botToken = credentials ? privateApp?.botToken : env[prefix + '_BOT_TOKEN'];
    if (typeof appToken !== 'string' || !/^xapp-[A-Za-z0-9-]+$/.test(appToken)
        || typeof botToken !== 'string' || !/^xoxb-[A-Za-z0-9-]+$/.test(botToken) || !appId.test(app?.appId)) {
        throw new Error('Slack expansion requires app and bot tokens and an app ID for ' + (providerId || 'the shared app') + '.');
    }
    return { ...common, providerId, appId: app.appId, appToken, botToken, unfurlDomains: readUnfurlDomains(app.unfurlDomains) };
}

function validateDistinctApps(apps) {
    for (const field of ['appId', 'appToken', 'botToken']) {
        if (new Set(apps.map(app => app[field])).size !== apps.length) throw new Error('Each Slack site needs its own app ID and tokens.');
    }
    const previous = new Set();
    for (const app of apps) {
        for (const domain of app.unfurlDomains) {
            if ([...previous].some(other => domain === other || domain.endsWith('.' + other) || other.endsWith('.' + domain))) {
                throw new Error('Slack unfurl domains must not overlap between site apps.');
            }
        }
        for (const domain of app.unfurlDomains) previous.add(domain);
    }
}

function readSlackConfigs(root = {}, env = process.env, credentials) {
    const slack = root.slack;
    if (slack?.enabled !== true) return [];
    if (!teamId.test(slack.teamId) || !slack.users || typeof slack.users !== 'object' || Array.isArray(slack.users)) {
        throw new Error('Slack expansion requires a workspace ID and a Slack-to-Discord user mapping.');
    }
    const entries = Object.entries(slack.users);
    if (!entries.length || entries.some(([slackId, discordId]) => !userId.test(slackId) || !isDiscordUserId(discordId))) {
        throw new Error('Slack user mappings must contain valid Slack user IDs and Discord user IDs.');
    }
    const admins = new Set(dashboardAdminUserIds(root.dashboard?.adminUserIds, env.DASHBOARD_ADMIN_USER_IDS));
    const permitted = new Map(entries.filter(([_slackId, discordId]) => admins.has(String(discordId))));
    if (!permitted.size) throw new Error('No mapped Slack user has dashboard administrator access.');
    const common = { teamId: slack.teamId, permitted, locale: slack.locale === 'en' ? 'en' : 'ja' };
    if (slack.apps === undefined) return [readApp(slack, null, common, env, credentials)];
    if (!slack.apps || typeof slack.apps !== 'object' || Array.isArray(slack.apps) || !Object.keys(slack.apps).length) {
        throw new Error('Configure at least one Slack site app in slack.apps.');
    }
    if (slack.appId !== undefined || slack.unfurlDomains !== undefined) throw new Error('Slack site apps have their own app IDs and unfurl domains.');
    const registered = new Set(require('../providers/_loader').loadProviders().map(provider => provider.id));
    const apps = Object.entries(slack.apps).map(([providerId, app]) => {
        if (!registered.has(providerId)) throw new Error('Slack site apps must use an existing provider ID.');
        return readApp(app, providerId, common, env, credentials);
    });
    validateDistinctApps(apps);
    return apps;
}

module.exports = { readSlackConfigs, usesSlackUnfurl };
