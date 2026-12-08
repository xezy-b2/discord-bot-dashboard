const axios = require('axios');

/**
 * Kick n'a pas (encore) d'API officielle publique aussi simple que celle de Twitch.
 * On utilise ici le endpoint public non-officiel utilisé par le site lui-même
 * (pas d'authentification requise), dans le même esprit "best-effort" que le poller TikTok :
 * Kick peut faire évoluer cette route sans préavis.
 *
 * @param {string} username - pseudo/slug Kick (visible dans l'URL kick.com/pseudo)
 * @returns {Promise<{isLive: boolean, title?: string, categoryName?: string, thumbnailUrl?: string, url: string}>}
 */
async function checkKick(username) {
  const { data } = await axios.get(`https://kick.com/api/v2/channels/${encodeURIComponent(username)}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
    validateStatus: s => s === 200 || s === 404
  });

  const stream = data?.livestream;
  return {
    isLive: !!stream,
    title: stream?.session_title,
    categoryName: stream?.categories?.[0]?.name,
    thumbnailUrl: stream?.thumbnail?.url,
    url: `https://kick.com/${username}`
  };
}

module.exports = { checkKick };
