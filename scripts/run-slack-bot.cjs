'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readSlackConfig } = require('../src/slack/config');
const { createSlackApi } = require('../src/slack/api');
const { runSlackSocket } = require('../src/slack/socket');
const { createSlackExpansion } = require('../src/slack/expand');
const { createSlackInbox, channelAvailable } = require('../src/slack/events');

async function main() {
    let root;
    try { root = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')); }
    catch { throw new Error('Load the repository config.json to configure Slack expansion.'); }
    const config = readSlackConfig(root);
    if (!config) {
        console.info('[Slack] Expansion is disabled in config.json.');
        return;
    }
    const abort = new AbortController();
    for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => abort.abort());
    const signal = abort.signal;
    const warn = message => { if (!signal.aborted) console.warn('[Slack] ' + message); };
    const api = createSlackApi(config, { signal });
    const identity = await api.call('auth.test');
    if (identity.team_id !== config.teamId || !identity.bot_id) throw new Error('Slack bot token has an unexpected workspace or identity.');
    const canUseChannel = channel => channelAvailable(api, channel, config.teamId);
    const inbox = createSlackInbox(config, createSlackExpansion({ api, locale: config.locale, unfurlDomains: config.unfurlDomains, canUseChannel, signal, warn }), warn);
    try {
        console.info('[Slack] Starting Socket Mode.');
        await runSlackSocket({ api, accept: inbox.accept, signal, warn });
    } finally { await inbox.close(); }
}

if (require.main === module) main().catch(error => {
    console.error('[Slack] ' + error.message);
    process.exitCode = 1;
});
