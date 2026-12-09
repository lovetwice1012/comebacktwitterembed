'use strict';

const { dashboardAdminUserIds, isDiscordUserId } = require('../dashboardAdminPolicy');

const userId = /^[UW][A-Z0-9]{2,31}$/;
const teamId = /^T[A-Z0-9]{2,31}$/;
const appId = /^A[A-Z0-9]{2,31}$/;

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
    return { appToken, botToken, teamId: slack.teamId, appId: slack.appId, permitted,
        locale: slack.locale === 'en' ? 'en' : 'ja' };
}

module.exports = { readSlackConfig };
