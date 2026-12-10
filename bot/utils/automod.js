// Cache mémoire pour l'anti-spam (pas besoin de DB pour ça, c'est éphémère)
const spamCache = new Map(); // key: guildId-userId -> [timestamps]

const INVITE_REGEX = /(discord\.gg|discordapp\.com\/invite|discord\.com\/invite)\/\S+/i;
const EMOJI_REGEX = /(<a?:\w+:\d+>|\p{Emoji_Presentation}|\p{Extended_Pictographic})/gu;
const SPOILER_REGEX = /\|\|[\s\S]+?\|\|/;
const HEADER_REGEX = /^#{1,3}\s/m;
const CODEBLOCK_REGEX = /```[\s\S]*?```/;

/** Vrai si le message est exempte pour CETTE fonctionnalite precise (son salon ou l'un des roles du membre) */
function isExempt(message, featureCfg) {
  if (!featureCfg) return false;
  if (featureCfg.ignoredChannels?.includes(message.channel.id)) return true;
  if (message.member?.roles.cache.some(r => featureCfg.ignoredRoles?.includes(r.id))) return true;
  return false;
}

function checkSpam(guildId, userId, spamCfg) {
  const key = `${guildId}-${userId}`;
  const now = Date.now();
  const arr = (spamCache.get(key) || []).filter(t => now - t < spamCfg.intervalMs);
  arr.push(now);
  spamCache.set(key, arr);
  return arr.length > spamCfg.threshold;
}

function checkCaps(content, percentLimit) {
  if (!percentLimit || content.length < 8) return false;
  const letters = content.replace(/[^a-zA-Z]/g, '');
  if (letters.length < 8) return false;
  const upper = letters.replace(/[^A-Z]/g, '');
  return (upper.length / letters.length) * 100 >= percentLimit;
}

function checkEmojiSpam(content, maxEmojis) {
  const matches = content.match(EMOJI_REGEX);
  return !!matches && matches.length > maxEmojis;
}

function checkForbiddenMentions(message, pingCfg) {
  const hasProtectedUser = pingCfg.protectedUserIds?.some(id => message.mentions.users.has(id));
  if (hasProtectedUser) return true;

  const hasProtectedRole = pingCfg.protectedRoleIds?.some(roleId =>
    message.mentions.roles.has(roleId) ||
    message.mentions.members?.some(m => m.roles.cache.has(roleId))
  );
  return !!hasProtectedRole;
}

function checkMarkdownAbuse(content) {
  return SPOILER_REGEX.test(content) || HEADER_REGEX.test(content) || CODEBLOCK_REGEX.test(content);
}

/** Extrait toutes les URL brutes presentes dans le texte. */
function extractUrls(content) {
  return content.match(/https?:\/\/[^\s<>]+/gi) || [];
}

/** Nom d'hote (sans "www.") d'une URL, ou null si elle n'est pas analysable. */
function urlDomain(urlString) {
  try {
    return new URL(urlString).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return null;
  }
}

/** Vrai si `domain` correspond a l'un des domaines de `list` (ou a l'un de ses sous-domaines). */
function domainInList(domain, list) {
  return !!list?.some(d => {
    const base = d.toLowerCase();
    return domain === base || domain.endsWith(`.${base}`);
  });
}

// Services connus pour ne servir que des GIF (les liens vers ces domaines sont consideres comme des GIF,
// meme sans extension .gif dans l'URL, car ce sont des pages de partage/redirection).
const GIF_SERVICES = ['tenor.com', 'giphy.com', 'klipy.com', 'klipy.co'];

/** Vrai si l'URL pointe vers un GIF : extension .gif, ou domaine d'un service de GIF connu. */
function isGifUrl(urlString) {
  const domain = urlDomain(urlString);
  if (!domain) return false;
  if (GIF_SERVICES.some(d => domain === d || domain.endsWith(`.${d}`))) return true;
  try {
    return /\.gif$/i.test(new URL(urlString).pathname);
  } catch {
    return false;
  }
}

/**
 * Vrai si le message doit etre sanctionne par la fonctionnalite "liens externes",
 * en tenant compte : du verrouillage temporaire des nouveaux arrivants (prioritaire,
 * bloque tout lien quel qu'il soit tant qu'il est actif), de l'autorisation des GIF
 * (Tenor/Giphy/.gif, exclus de l'analyse si activee), puis du mode (tout bloquer /
 * whitelist / blacklist) applique aux liens restants.
 */
function checkLinks(message, linkCfg) {
  const urls = extractUrls(message.content);
  if (urls.length === 0) return false;

  const lockoutCfg = linkCfg.newMemberLockout;
  if (lockoutCfg?.enabled && message.member?.joinedTimestamp) {
    const minutesSinceJoin = (Date.now() - message.member.joinedTimestamp) / 60_000;
    if (minutesSinceJoin < (lockoutCfg.minutes ?? 60)) return true;
  }

  const allowGifs = linkCfg.allowGifs !== false; // true par defaut
  const relevantUrls = allowGifs ? urls.filter(u => !isGifUrl(u)) : urls;
  if (relevantUrls.length === 0) return false; // il n'y avait que des GIF, et ils sont autorises

  const mode = linkCfg.mode || 'all';
  if (mode === 'all') return true;

  const domains = relevantUrls.map(urlDomain).filter(Boolean);
  if (domains.length === 0) return true; // lien detecte mais non analysable -> on bloque par securite

  if (mode === 'whitelist') return domains.some(d => !domainInList(d, linkCfg.allowedDomains));
  if (mode === 'blacklist') return domains.some(d => domainInList(d, linkCfg.blockedDomains));
  return true;
}

/**
 * Analyse un message et retourne { reason, action } de la premiere violation trouvee (ou null si RAS).
 * Chaque fonctionnalite est independamment activable, possede ses propres exemptions de
 * salons/roles, et sa propre action de sanction (delete/warn/mute/kick).
 */
function analyzeMessage(message, cfg) {
  if (!cfg.enabled) return null;
  const content = message.content;

  if (cfg.invite?.enabled && !isExempt(message, cfg.invite) && INVITE_REGEX.test(content)) return { reason: 'invite_link', action: cfg.invite.action };
  if (cfg.link?.enabled && !isExempt(message, cfg.link) && checkLinks(message, cfg.link)) return { reason: 'external_link', action: cfg.link.action };
  if (cfg.bannedWords?.enabled && !isExempt(message, cfg.bannedWords) && cfg.bannedWords.words?.some(w => content.toLowerCase().includes(w.toLowerCase()))) return { reason: 'banned_word', action: cfg.bannedWords.action };
  if (cfg.caps?.enabled && !isExempt(message, cfg.caps) && checkCaps(content, cfg.caps.percent)) return { reason: 'excessive_caps', action: cfg.caps.action };
  if (cfg.emojiSpam?.enabled && !isExempt(message, cfg.emojiSpam) && checkEmojiSpam(content, cfg.emojiSpam.maxEmojis)) return { reason: 'emoji_spam', action: cfg.emojiSpam.action };
  if (cfg.mentionSpam?.enabled && !isExempt(message, cfg.mentionSpam) && message.mentions.users.size >= cfg.mentionSpam.limit) return { reason: 'mention_spam', action: cfg.mentionSpam.action };
  if (cfg.pingProtection?.enabled && !isExempt(message, cfg.pingProtection) && checkForbiddenMentions(message, cfg.pingProtection)) return { reason: 'forbidden_mention', action: cfg.pingProtection.action };
  if (cfg.markdown?.enabled && !isExempt(message, cfg.markdown) && checkMarkdownAbuse(content)) return { reason: 'markdown_abuse', action: cfg.markdown.action };
  if (cfg.spam?.enabled && !isExempt(message, cfg.spam) && checkSpam(message.guildId, message.author.id, cfg.spam)) return { reason: 'spam', action: cfg.spam.action };

  return null;
}

module.exports = { analyzeMessage };
