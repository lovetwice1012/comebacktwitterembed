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

function readSlackConfig(root = {}, env = process.env) {
    const slack = root.slack;
    if (slack?.enabled !== true) return null;
    const appToken = env.SLACK_APP_TOKEN;
    const botToken = env.SLACK_BOT_TOKEN;
    if (!appToken?.startsWith('xapp-') || !botToken?.startsWith('xoxb-')
        || !teamId.test(slack.teamId) || !appId.test(slack.appId)
        || !slack.users || typeof slack.users !== 'object' || Array.isArray(slack.users)) {
        throw new Error('Slack expansion requires app and bot tokens, workspace and app IDs, and a Slack-to-Discord user mapping.');
    }
    const entries = Object.entries(slack.users);
    if (!entries.length || entries.some(([slackId, discordId]) => !userId.test(slackId) || !isDiscordUserId(discordId))) {
        throw new Error('Slack user mappings must contain valid Slack user IDs and Discord user IDs.');
    }
    const admins = new Set(dashboardAdminUserIds(root.dashboard?.adminUserIds, env.DASHBOARD_ADMIN_USER_IDS));
    const permitted = new Map(entries.filter(([_slackId, discordId]) => admins.has(String(discordId))));
    if (!permitted.size) throw new Error('No mapped Slack user has dashboard administrator access.');
    return { appToken, botToken, teamId: slack.teamId, appId: slack.appId, permitted, unfurlDomains: readUnfurlDomains(slack.unfurlDomains),
        locale: slack.locale === 'en' ? 'en' : 'ja' };
}

module.exports = { readSlackConfig, usesSlackUnfurl };
