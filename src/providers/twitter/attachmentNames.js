'use strict';

const path = require('node:path');
const { detectTwitterMediaFormat } = require('./safeMedia');

const photoPath = /^\/media\/([a-z0-9_-]+(?:\.(?:jpe?g|png|gif|webp|avif))?)(?::(?:orig|large|medium|small|thumb))?$/i;
const imageExtension = /^(?:jpe?g|png|gif|webp|avif)$/;
const normalizeExtension = extension => extension === 'jpeg' ? 'jpg' : extension;

// The URL itself stays untouched. The CDN's size suffix and query string
// describe the download and do not belong in the Discord filename.
function describeTwitterPhoto(source, name) {
    if (typeof source !== 'string') return null;
    let url;
    try { url = new URL(source); } catch { return null; }
    if (url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com' || url.username || url.password || url.port) return null;
    const match = photoPath.exec(url.pathname);
    if (!match) return null;
    const filename = typeof name === 'string' && name ? name : match[1];
    return { filename, needsExtension: !path.extname(filename).slice(1),
        urlFormats: [url.searchParams.get('format')?.toLowerCase() || '', path.extname(match[1]).slice(1).toLowerCase()] };
}

function twitterPhotoFilename(photo, bytes, contentType = '') {
    if (!photo) return null;
    if (!photo.needsExtension) return photo.filename;
    let extension;
    if (Buffer.isBuffer(bytes)) {
        try { extension = detectTwitterMediaFormat(bytes, 'photo'); }
        catch { /* The response type or CDN parameters may still identify the image. */ }
    }
    const mime = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
    if (!extension && mime.startsWith('image/') && imageExtension.test(mime.slice(6))) extension = mime.slice(6);
    if (!extension && (!mime || mime === 'application/octet-stream')) extension = photo.urlFormats.find(format => imageExtension.test(format));
    return extension ? photo.filename.replace(/\.+$/, '') + '.' + normalizeExtension(extension) : null;
}

module.exports = { describeTwitterPhoto, twitterPhotoFilename };
