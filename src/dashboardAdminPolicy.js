'use strict';

const defaults = ['796972193287503913', '933314562487386122'];
const isDiscordUserId = value => typeof value === 'string' && /^\d{5,32}$/.test(value);

function normalize(value) {
    if (Array.isArray(value)) return value.flatMap(normalize);
    return typeof value === 'string' ? value.split(/[,\s]+/).filter(isDiscordUserId) : [];
}

function dashboardAdminUserIds(configIds, envIds) {
    return [...new Set([...defaults, ...normalize(configIds), ...normalize(envIds)])];
}

module.exports = { dashboardAdminUserIds, isDiscordUserId };
