'use strict';
const http = require('node:http');
const {
  Client, GatewayIntentBits: I, Partials, SlashCommandBuilder, PermissionFlagsBits: P, EmbedBuilder,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags, AuditLogEvent,
  InteractionContextType, AttachmentBuilder, Events,
} = require('discord.js');
const voice = require('@discordjs/voice');
const prism = require('prism-media');
const { MongoClient, ObjectId } = require('mongodb');

const { DISCORD_TOKEN, MONGODB_URI, GUILD_ID, AUDIUS_API_KEY } = process.env;
const PORT = process.env.PORT || 10000;
const E = MessageFlags.Ephemeral;

/* ───────────── HTTP sağlık sunucusu ───────────── */
let dbReady = false;
const server = http.createServer((req, res) => {
  const ok = client.isReady() && dbReady;
  const health = req.url === '/health';
  res.writeHead(health && !ok ? 503 : 200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ durum: ok ? 'hazır' : 'başlatılıyor', discord: client.isReady(), veritabani: dbReady, uptime: Math.floor(process.uptime()) }));
});

const client = new Client({
  intents: [I.Guilds, I.GuildMembers, I.GuildModeration, I.GuildMessages, I.MessageContent, I.GuildVoiceStates, I.GuildMessageReactions],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction],
  allowedMentions: { parse: [] },
});

/* ───────────── Veritabanı ───────────── */
let db;
const col = (n) => db.collection(n);
/* ───────────── Bellek veritabanı (MONGODB_URI yoksa; veriler yeniden başlatınca silinir) ───────────── */
function memoryDb() {
  const tables = new Map();
  const clone = (v) => Array.isArray(v) ? v.map(clone) : v && v.constructor === Object ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v;
  const same = (a, b) => (a instanceof ObjectId || b instanceof ObjectId ? String(a) === String(b) : a === b);
  const has = (x, v) => (Array.isArray(x) ? x.some((y) => same(y, v)) : same(x, v));
  const ops = {
    $gt: (x, a) => x > a, $gte: (x, a) => x >= a, $lte: (x, a) => x <= a, $ne: (x, a) => !has(x, a),
    $in: (x, a) => a.some((v) => has(x, v)), $exists: (x, a) => (x !== undefined) === a,
    $not: (x, a) => !Object.entries(a).every(([o, v]) => ops[o](x, v)),
  };
  const match = (d, q) => Object.entries(q).every(([k, v]) => v && v.constructor === Object
    ? Object.entries(v).every(([o, a]) => ops[o](d[k], a)) : has(d[k], v));
  const apply = (d, u) => {
    for (const [k, v] of Object.entries(u.$set || {})) d[k] = clone(v);
    for (const k of Object.keys(u.$unset || {})) delete d[k];
    for (const [k, v] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + v;
    for (const [k, v] of Object.entries(u.$push || {})) (d[k] ||= []).push(clone(v));
    for (const [k, v] of Object.entries(u.$addToSet || {})) { d[k] ||= []; if (!has(d[k], v)) d[k].push(v); }
    for (const [k, v] of Object.entries(u.$pull || {})) d[k] = (d[k] || []).filter((x) => (v && v.constructor === Object ? !match(x, v) : !same(x, v)));
  };
  return {
    collection(name) {
      if (!tables.has(name)) tables.set(name, { rows: [], unique: [] });
      const t = tables.get(name);
      const find = (q) => t.rows.find((d) => match(d, q));
      const insert = (doc) => {
        if (t.unique.some((keys) => t.rows.some((d) => keys.every((k) => same(d[k], doc[k]))))) throw new Error('Kayıt zaten var');
        const d = { _id: new ObjectId(), ...clone(doc) };
        t.rows.push(d);
        return d;
      };
      const upsert = (q, u) => insert({ ...Object.fromEntries(Object.entries(q).filter(([, v]) => v?.constructor !== Object)), ...u.$setOnInsert });
      return {
        createIndex: async (keys, o) => { if (o?.unique) t.unique.push(Object.keys(keys)); },
        findOne: async (q) => clone(find(q)) || null,
        find: (q) => ({ toArray: async () => clone(t.rows.filter((d) => match(d, q))) }),
        countDocuments: async (q) => t.rows.filter((d) => match(d, q)).length,
        insertOne: async (doc) => { insert(doc); },
        updateOne: async (q, u, o) => { const d = find(q) || (o?.upsert && upsert(q, u)); if (d) apply(d, u); },
        findOneAndUpdate: async (q, u, o) => { const d = find(q) || (o?.upsert && upsert(q, u)); if (!d) return null; apply(d, u); return clone(d); },
        deleteOne: async (q) => { const n = t.rows.findIndex((d) => match(d, q)); if (n >= 0) t.rows.splice(n, 1); },
      };
    },
  };
}
async function initDb() {
  if (MONGODB_URI) {
    const mongo = new MongoClient(MONGODB_URI);
    await mongo.connect();
    db = mongo.db('discordbot');
  } else {
    db = memoryDb();
    console.warn('MONGODB_URI yok: veriler bellekte tutulacak ve bot yeniden başlayınca silinecek.');
  }
  await Promise.all([
    col('guilds').createIndex({ g: 1 }, { unique: true }),
    col('members').createIndex({ g: 1, u: 1 }, { unique: true }),
    col('tickets').createIndex({ g: 1, u: 1 }, { unique: true }),
    col('reactionroles').createIndex({ m: 1, e: 1 }, { unique: true }),
  ]);
  dbReady = true;
}
const DEFAULTS = { antiSpam: true, antiLink: false, antiInvite: true, antiRaid: true, raidLimit: 8, raidAction: 'timeout', level: true, nsfw: false, staff: [], shop: [], swear: false, swearWords: [], caps: false, emojiSpam: false, minAge: 0, antiNuke: false };
const cache = new Map();
async function cfg(g) {
  if (!cache.has(g)) cache.set(g, { ...DEFAULTS, ...(await col('guilds').findOne({ g })) });
  return cache.get(g);
}
async function setCfg(g, update) {
  await col('guilds').updateOne({ g }, update, { upsert: true });
  cache.delete(g);
}
async function member(g, u) {
  return col('members').findOneAndUpdate({ g, u },
    { $setOnInsert: { g, u, xp: 0, cash: 0, bank: 0, warns: [], inv: [], daily: 0, work: 0, lastXp: 0 } },
    { upsert: true, returnDocument: 'after' });
}
// Atomik güncelleme: filtre tutmazsa null döner (yetersiz bakiye, bekleme süresi vb.)
const change = (g, u, filter, update) => col('members').findOneAndUpdate({ g, u, ...filter }, update, { returnDocument: 'after' });

/* ───────────── Yardımcılar ───────────── */
const embed = (title, desc, color = 0x5865f2) => {
  const e = new EmbedBuilder().setTitle(title).setColor(color).setTimestamp();
  if (desc) e.setDescription(String(desc).slice(0, 4000));
  if (client.user) e.setFooter({ text: client.user.username, iconURL: client.user.displayAvatarURL() });
  return e;
};
const row = (...b) => new ActionRowBuilder().addComponents(...b);
const button = (id, label, style = ButtonStyle.Primary) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const rnd = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
const pick = (a) => a[rnd(0, a.length - 1)];
const levelOf = (xp) => Math.floor(0.1 * Math.sqrt(xp));
const ts = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;
class Uyari extends Error {}
const fail = (m) => { throw new Uyari(m); };

async function sendTo(guild, channelId, payload) {
  if (!channelId) return null;
  const ch = await guild.channels.fetch(channelId).catch(() => null);
  if (!ch?.isTextBased()) return null;
  return ch.send(payload).catch((err) => { console.error('Mesaj gönderilemedi:', err.message); return null; });
}
const log = async (guild, title, desc, files) => sendTo(guild, (await cfg(guild.id)).logChannel, { embeds: [embed(`📋 ${title}`, desc, 0x99aab5)], files });

async function isStaff(m) {
  if (m.permissions.has(P.ManageGuild)) return true;
  const c = await cfg(m.guild.id);
  return c.staff.some((r) => m.roles.cache.has(r));
}
async function need(i, perm, staffOk = false) {
  if (i.memberPermissions.has(perm) || (staffOk && await isStaff(i.member))) return;
  fail('Bu işlem için yetkin yok.');
}
function checkTarget(i, target) {
  if (!target) return;
  if (target.id === i.user.id) fail('Bunu kendine uygulayamazsın.');
  if (target.id === client.user.id || target.id === i.guild.ownerId) fail('Bu kullanıcıya işlem yapılamaz.');
  if (i.user.id !== i.guild.ownerId && i.member.roles.highest.comparePositionTo(target.roles.highest) <= 0) fail('Hedefin rolü seninkine eşit veya daha yüksek.');
  if (i.guild.members.me.roles.highest.comparePositionTo(target.roles.highest) <= 0) fail('Botun rolü hedefin rolünden yüksek olmalı.');
}
const DANGEROUS = [P.Administrator, P.ManageGuild, P.ManageRoles, P.ManageChannels, P.ManageMessages, P.BanMembers, P.KickMembers, P.ModerateMembers, P.ManageWebhooks, P.MentionEveryone];
function checkRole(i, role) {
  if (role.id === i.guild.id || role.managed) fail('Bu rol dağıtılamaz.');
  if (DANGEROUS.some((p) => role.permissions.has(p, false))) fail('Yönetici/moderasyon yetkisi olan roller otomatik dağıtılamaz.');
  if (i.guild.members.me.roles.highest.comparePositionTo(role) <= 0) fail('Botun rolü bu rolün üstünde olmalı.');
  if (i.user.id !== i.guild.ownerId && i.member.roles.highest.comparePositionTo(role) <= 0) fail('Kendi rolüne eşit/üst bir rolü ayarlayamazsın.');
}

/* ───────────── Komut kayıt sistemi ───────────── */
const commands = new Map();
function cmd(name, desc, build, run, { ephemeral = false, admin = false } = {}) {
  const data = new SlashCommandBuilder().setName(name).setDescription(desc).setContexts(InteractionContextType.Guild);
  if (admin) data.setDefaultMemberPermissions(P.ManageGuild);
  build?.(data);
  commands.set(name, { data, run, ephemeral, admin });
}
const sub = (d, name, desc, build) => d.addSubcommand((s) => { s.setName(name).setDescription(desc); build?.(s); return s; });
const opt = (type, name, desc, required = true, extra) => (b) => b[`add${type}Option`]((o) => { o.setName(name).setDescription(desc).setRequired(required); extra?.(o); return o; });
const opts = (...fns) => (b) => fns.forEach((f) => f(b));
const user = (req = true) => opt('User', 'kullanici', 'Kullanıcı', req);
const reason = opt('String', 'sebep', 'Sebep', false, (o) => o.setMaxLength(400));
const amount = opt('Integer', 'miktar', 'Miktar', true, (o) => o.setMinValue(1).setMaxValue(1e9));
const textChannel = (name = 'kanal', req = true) => opt('Channel', name, 'Metin kanalı', req, (o) => o.addChannelTypes(ChannelType.GuildText));
const STYLES = {
  zar: ['🎲 Zar', 0xeb459e], yazitura: ['🪙 Yazı Tura', 0xeb459e], '8top': ['🎱 Sihirli 8 Top', 0xeb459e], saka: ['😂 Şaka', 0xeb459e], tkm: ['✂️ Taş Kağıt Makas', 0xeb459e], sec: ['🤔 Seçim', 0xeb459e], 'ask-olc': ['💘 Aşk Ölçer', 0xff6fa5], yetiskin: ['🔞 Doğruluk mu Cesaret mi', 0xeb459e],
  gunluk: ['🎁 Günlük Ödül', 0xfee75c], calis: ['💼 Mesai', 0xfee75c], yatir: ['🏦 Banka', 0xfee75c], cek: ['🏦 Banka', 0xfee75c], transfer: ['💸 Transfer', 0xfee75c], bahis: ['🪙 Bahis', 0xfee75c], slot: ['🎰 Slot', 0xfee75c], market: ['🛒 Market', 0xfee75c], rep: ['⭐ İtibar', 0xfee75c],
  muzik: ['🎵 Müzik', 0x1db954], afk: ['💤 AFK', 0x99aab5], ping: ['🏓 Ping', 0x5865f2], hatirlat: ['⏰ Hatırlatıcı', 0x5865f2],
};
// Tüm kısa cevaplar ve uyarılar aynı kart tasarımını kullanır
function card(who, name, text, color) {
  const [title, base] = STYLES[name] || ['✨ İşlem', 0x57f287];
  const e = embed(title, text, color ?? base);
  if (who?.displayAvatarURL) e.setAuthor({ name: who.displayName || who.username, iconURL: who.displayAvatarURL() });
  return e;
}
const oops = (who, text) => card(who, null, text, 0xed4245).setTitle('⚠️ Olmadı');
const say = (i, text) => i.editReply({ embeds: [card(i.user, i.commandName, text)] });
const show = (i, title, desc, color) => i.editReply({ embeds: [embed(title, desc, color)] });

/* ───────────── Moderasyon ───────────── */
async function modAction(i, title, u, why, extra = '') {
  const text = `Kullanıcı: ${u} (\`${u.id}\`)\nYetkili: ${i.user}\nSebep: ${why}${extra}`;
  await log(i.guild, title, text);
  return show(i, `✅ ${title}`, text, 0xed4245);
}
const why = (i) => i.options.getString('sebep') || 'Belirtilmedi';
const getMember = (i, u) => i.guild.members.fetch(u.id).catch(() => null);

cmd('ban', 'Kullanıcıyı yasaklar', opts(user(), reason, opt('Integer', 'mesaj_gun', 'Silinecek mesaj günü', false, (o) => o.setMinValue(0).setMaxValue(7))), async (i) => {
  await need(i, P.BanMembers);
  const u = i.options.getUser('kullanici'); checkTarget(i, await getMember(i, u));
  if (u.id === i.user.id) fail('Kendini yasaklayamazsın.');
  await i.guild.members.ban(u.id, { reason: why(i), deleteMessageSeconds: (i.options.getInteger('mesaj_gun') || 0) * 86400 });
  await modAction(i, 'Yasaklama', u, why(i));
});
cmd('unban', 'Yasağı kaldırır', opts(opt('String', 'id', 'Kullanıcı ID'), reason), async (i) => {
  await need(i, P.BanMembers);
  const id = i.options.getString('id').trim();
  if (!/^\d{17,20}$/.test(id)) fail('Geçersiz ID.');
  const u = await i.guild.members.unban(id, why(i)).catch(() => fail('Bu kullanıcı yasaklı değil veya işlem yapılamadı.'));
  await modAction(i, 'Yasak kaldırma', u || await client.users.fetch(id), why(i));
});
cmd('kick', 'Kullanıcıyı atar', opts(user(), reason), async (i) => {
  await need(i, P.KickMembers, true);
  const m = await getMember(i, i.options.getUser('kullanici')) || fail('Üye bulunamadı.');
  checkTarget(i, m); await m.kick(why(i));
  await modAction(i, 'Atma', m.user, why(i));
});
cmd('timeout', 'Susturur (0 dakika = kaldır)', opts(user(), opt('Integer', 'dakika', 'Süre (dakika)', true, (o) => o.setMinValue(0).setMaxValue(40320)), reason), async (i) => {
  await need(i, P.ModerateMembers, true);
  const m = await getMember(i, i.options.getUser('kullanici')) || fail('Üye bulunamadı.');
  checkTarget(i, m);
  const min = i.options.getInteger('dakika');
  await m.timeout(min ? min * 60000 : null, why(i));
  await modAction(i, min ? 'Zaman aşımı' : 'Zaman aşımı kaldırma', m.user, why(i), min ? `\nSüre: ${min} dakika` : '');
});
cmd('warn', 'Uyarı sistemi', (d) => {
  sub(d, 'ekle', 'Uyarı ver', opts(user(), reason));
  sub(d, 'liste', 'Uyarıları gör', user());
  sub(d, 'sil', 'Uyarı sil (numara boşsa tümü)', opts(user(), opt('Integer', 'numara', 'Uyarı numarası', false, (o) => o.setMinValue(1))));
}, async (i) => {
  await need(i, P.ModerateMembers, true);
  const u = i.options.getUser('kullanici'), s = i.options.getSubcommand(), g = i.guildId;
  const doc = await member(g, u.id);
  if (s === 'liste') return show(i, `⚠️ ${u.username} uyarıları`, doc.warns.map((w, n) => `**${n + 1}.** ${w.reason} — <@${w.by}> ${ts(w.at)}`).join('\n') || 'Uyarı yok.');
  checkTarget(i, await getMember(i, u));
  if (s === 'ekle') {
    const d = await change(g, u.id, {}, { $push: { warns: { reason: why(i), by: i.user.id, at: Date.now() } } });
    await u.send(`**${i.guild.name}** sunucusunda uyarıldın: ${why(i)}`).catch(() => {});
    return modAction(i, 'Uyarı', u, why(i), `\nToplam uyarı: ${d.warns.length}`);
  }
  const n = i.options.getInteger('numara');
  if (n && !doc.warns[n - 1]) fail('Bu numarada uyarı yok.');
  await change(g, u.id, {}, { $set: { warns: n ? doc.warns.filter((_, x) => x !== n - 1) : [] } });
  await modAction(i, 'Uyarı silme', u, n ? `${n}. uyarı` : 'Tüm uyarılar');
});
cmd('clear', 'Mesajları toplu siler (14 günden yeni)', opts(opt('Integer', 'adet', '1-100', true, (o) => o.setMinValue(1).setMaxValue(100)), user(false)), async (i) => {
  await need(i, P.ManageMessages, true);
  const n = i.options.getInteger('adet'), u = i.options.getUser('kullanici');
  let msgs = await i.channel.messages.fetch({ limit: u ? 100 : n });
  if (u) msgs = [...msgs.values()].filter((m) => m.author.id === u.id).slice(0, n);
  const done = await i.channel.bulkDelete(msgs, true);
  await log(i.guild, 'Toplu silme', `${i.user}, ${i.channel} kanalında ${done.size} mesaj sildi.`);
  await say(i, `🧹 ${done.size} mesaj silindi.`);
}, { ephemeral: true });
cmd('yavasmod', 'Yavaş mod ayarlar', opt('Integer', 'saniye', '0-21600', true, (o) => o.setMinValue(0).setMaxValue(21600)), async (i) => {
  await need(i, P.ManageChannels, true);
  await i.channel.setRateLimitPerUser(i.options.getInteger('saniye'));
  await say(i, '✅ Yavaş mod güncellendi.');
});
cmd('kilit', 'Kanalı kilitler veya açar', opt('Boolean', 'kilitli', 'Kilitlensin mi?'), async (i) => {
  await need(i, P.ManageChannels, true);
  const lock = i.options.getBoolean('kilitli');
  await i.channel.permissionOverwrites.edit(i.guild.roles.everyone, { SendMessages: lock ? false : null });
  await log(i.guild, 'Kanal kilidi', `${i.user}: ${i.channel} ${lock ? 'kilitlendi' : 'açıldı'}`);
  await say(i, lock ? '🔒 Kanal kilitlendi.' : '🔓 Kanal açıldı.');
});

/* ───────────── Ayarlar ve yetkililer ───────────── */
cmd('ayar', 'Sunucu ayarları', (d) => {
  sub(d, 'goster', 'Mevcut ayarlar');
  sub(d, 'hosgeldin', 'Karşılama ({uye} {sunucu} {sayi})', opts(textChannel(), opt('String', 'mesaj', 'Mesaj', false, (o) => o.setMaxLength(1000))));
  sub(d, 'ayrilma', 'Ayrılma ({uye} {sunucu} {sayi})', opts(textChannel(), opt('String', 'mesaj', 'Mesaj', false, (o) => o.setMaxLength(1000))));
  sub(d, 'otorol', 'Yeni üyelere rol (boş = kapat)', opt('Role', 'rol', 'Rol', false));
  sub(d, 'log', 'Log kanalı', textChannel());
  sub(d, 'oneri', 'Öneri kanalı', textChannel());
  sub(d, 'ticket', 'Ticket kategorisi ve destek rolü', opts(
    opt('Channel', 'kategori', 'Kategori', true, (o) => o.addChannelTypes(ChannelType.GuildCategory)), opt('Role', 'rol', 'Destek rolü')));
  sub(d, 'koruma', 'Koruma sistemleri', opts(
    opt('Boolean', 'antispam', 'Anti-spam', false), opt('Boolean', 'antilink', 'Anti-link', false), opt('Boolean', 'antiinvite', 'Anti-invite', false), opt('Boolean', 'antiraid', 'Anti-raid', false),
    opt('Integer', 'raid_limiti', '10 saniyede katılım sınırı', false, (o) => o.setMinValue(3).setMaxValue(50)),
    opt('String', 'raid_islemi', 'Raid sırasında işlem', false, (o) => o.addChoices({ name: 'Zaman aşımı', value: 'timeout' }, { name: 'Sunucudan at', value: 'kick' }))));
  sub(d, 'moduller', 'Modülleri aç/kapat', opts(opt('Boolean', 'level', 'Level sistemi', false), opt('Boolean', 'nsfw', '18+ modülü', false)));
}, async (i) => {
  await need(i, P.ManageGuild);
  const s = i.options.getSubcommand(), o = i.options, g = i.guildId, $set = {};
  if (s === 'goster') {
    const c = await cfg(g), on = (v) => (v ? '✅' : '❌'), ch = (v) => (v ? `<#${v}>` : 'yok');
    return show(i, '⚙️ Ayarlar', [`Hoş geldin: ${ch(c.welcomeChannel)}`, `Ayrılma: ${ch(c.leaveChannel)}`, `Log: ${ch(c.logChannel)}`, `Öneri: ${ch(c.suggestChannel)}`,
      `Otorol: ${c.autoRole ? `<@&${c.autoRole}>` : 'yok'}`, `Ticket: ${ch(c.ticketCategory)}`, `Anti-spam ${on(c.antiSpam)} · Anti-link ${on(c.antiLink)} · Anti-invite ${on(c.antiInvite)}`,
      `Anti-raid ${on(c.antiRaid)} (${c.raidLimit}/10sn, ${c.raidAction})`, `Level ${on(c.level)} · 18+ ${on(c.nsfw)}`].join('\n'));
  }
  if (s === 'hosgeldin' || s === 'ayrilma') {
    const k = s === 'hosgeldin' ? 'welcome' : 'leave';
    $set[`${k}Channel`] = o.getChannel('kanal').id;
    $set[`${k}Text`] = o.getString('mesaj') || (k === 'welcome' ? '👋 {uye}, **{sunucu}** sunucusuna hoş geldin! Üye sayısı: {sayi}' : '🚪 **{uye}** aramızdan ayrıldı. Üye sayısı: {sayi}');
  } else if (s === 'otorol') {
    const r = o.getRole('rol'); if (r) checkRole(i, r); $set.autoRole = r?.id || null;
  } else if (s === 'log') $set.logChannel = o.getChannel('kanal').id;
  else if (s === 'oneri') $set.suggestChannel = o.getChannel('kanal').id;
  else if (s === 'ticket') { $set.ticketCategory = o.getChannel('kategori').id; $set.ticketRole = o.getRole('rol').id; }
  else if (s === 'koruma') {
    for (const [name, key] of [['antispam', 'antiSpam'], ['antilink', 'antiLink'], ['antiinvite', 'antiInvite'], ['antiraid', 'antiRaid']]) if (o.getBoolean(name) !== null) $set[key] = o.getBoolean(name);
    if (o.getInteger('raid_limiti')) $set.raidLimit = o.getInteger('raid_limiti');
    if (o.getString('raid_islemi')) $set.raidAction = o.getString('raid_islemi');
  } else for (const k of ['level', 'nsfw']) if (o.getBoolean(k) !== null) $set[k] = o.getBoolean(k);
  if (!Object.keys($set).length) fail('Değiştirilecek bir seçenek belirtmedin.');
  await setCfg(g, { $set });
  await log(i.guild, 'Ayar değişikliği', `${i.user} → /ayar ${s}`);
  await say(i, '✅ Ayar kaydedildi.');
}, { admin: true, ephemeral: true });

cmd('yetkili', 'Yetkili rolleri', (d) => {
  sub(d, 'ekle', 'Yetkili rolü ekle', opt('Role', 'rol', 'Rol'));
  sub(d, 'cikar', 'Yetkili rolü çıkar', opt('Role', 'rol', 'Rol'));
  sub(d, 'liste', 'Yetkili rolleri');
}, async (i) => {
  await need(i, P.Administrator);
  const s = i.options.getSubcommand(), r = i.options.getRole('rol');
  if (s === 'liste') return show(i, '🛡️ Yetkili rolleri', (await cfg(i.guildId)).staff.map((x) => `<@&${x}>`).join('\n') || 'Yok');
  if (r.id === i.guild.id) fail('@everyone yetkili yapılamaz.');
  await setCfg(i.guildId, s === 'ekle' ? { $addToSet: { staff: r.id } } : { $pull: { staff: r.id } });
  await say(i, `✅ ${r} ${s === 'ekle' ? 'eklendi' : 'çıkarıldı'}.`);
}, { admin: true, ephemeral: true });

const raids = new Map(); // sunucu -> { joins: [], until }
cmd('raid-kapat', 'Aktif raid modunu kapatır', null, async (i) => {
  await need(i, P.ManageGuild, true);
  raids.delete(i.guildId);
  await say(i, '✅ Raid modu kapatıldı.');
});

/* ───────────── Ticket ───────────── */
cmd('ticket-panel', 'Ticket açma paneli gönderir', textChannel('kanal', false), async (i) => {
  await need(i, P.ManageGuild);
  if (!(await cfg(i.guildId)).ticketCategory) fail('Önce /ayar ticket kullan.');
  const ch = i.options.getChannel('kanal') || i.channel;
  await ch.send({ embeds: [embed('🎫 Destek', 'Destek talebi açmak için butona bas.')], components: [row(button('ticket:open', 'Ticket Aç'))] });
  await say(i, '✅ Panel gönderildi.');
}, { admin: true, ephemeral: true });

async function ticketOpen(i) {
  await i.deferReply({ flags: E });
  const c = await cfg(i.guildId), g = i.guildId, u = i.user.id;
  if (!c.ticketCategory || !c.ticketRole) fail('Ticket sistemi ayarlanmamış.');
  const old = await col('tickets').findOne({ g, u });
  if (old?.channel && await i.guild.channels.fetch(old.channel).catch(() => null)) fail(`Zaten açık ticketin var: <#${old.channel}>`);
  if (old) await col('tickets').deleteOne({ _id: old._id });
  await col('tickets').insertOne({ g, u }).catch(() => fail('Ticketin zaten oluşturuluyor.'));
  try {
    const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles];
    const ch = await i.guild.channels.create({
      name: `ticket-${i.user.username}`.slice(0, 90), type: ChannelType.GuildText, parent: c.ticketCategory,
      permissionOverwrites: [{ id: g, deny: [P.ViewChannel] }, { id: u, allow }, { id: c.ticketRole, allow }, { id: client.user.id, allow: [...allow, P.ManageChannels] }],
    });
    await col('tickets').updateOne({ g, u }, { $set: { channel: ch.id } });
    await ch.send({ content: `${i.user} <@&${c.ticketRole}>`, allowedMentions: { users: [u], roles: [c.ticketRole] }, embeds: [embed('🎫 Ticket', 'Sorununu yaz; yetkililer ilgilenecek.')], components: [row(button('ticket:close', 'Kapat', ButtonStyle.Danger))] });
    await say(i, `✅ Ticket açıldı: ${ch}`);
  } catch (err) { await col('tickets').deleteOne({ g, u }); throw err; }
}
async function ticketClose(i) {
  await i.deferReply();
  const t = await col('tickets').findOne({ g: i.guildId, channel: i.channelId }) || fail('Bu kanal bir ticket değil.');
  const c = await cfg(i.guildId);
  if (i.user.id !== t.u && !i.member.roles.cache.has(c.ticketRole) && !await isStaff(i.member)) fail('Bu ticketi kapatamazsın.');
  const lines = []; let before;
  for (let n = 0; n < 10; n++) {
    const batch = await i.channel.messages.fetch({ limit: 100, before });
    if (!batch.size) break;
    batch.forEach((m) => lines.push(`[${m.createdAt.toISOString()}] ${m.author.tag}: ${m.content} ${m.attachments.map((a) => a.url).join(' ')}`));
    before = batch.last().id;
  }
  const file = new AttachmentBuilder(Buffer.from(lines.reverse().join('\n') || 'Boş'), { name: `${i.channel.name}.txt` });
  await log(i.guild, 'Ticket kapatıldı', `Sahibi: <@${t.u}>\nKapatan: ${i.user}`, [file]);
  await col('tickets').deleteOne({ _id: t._id });
  await say(i, '🔒 Ticket 5 saniye içinde silinecek.');
  setTimeout(() => i.channel.delete().catch(console.error), 5000);
}

/* ───────────── Çekiliş ───────────── */
const gwEmbed = (g) => embed(`🎉 ${g.prize}`, `Kazanan sayısı: ${g.winners}\nKatılımcı: ${g.users.length}\n${g.ended ? 'Sona erdi' : `Bitiş: ${ts(g.end)}`}\nDüzenleyen: <@${g.host}>`, 0xfee75c);
const draw = (users, n) => { const a = [...users]; for (let i = a.length - 1; i > 0; i--) { const j = rnd(0, i); [a[i], a[j]] = [a[j], a[i]]; } return a.slice(0, n); };
async function endGiveaway(id, reroll = false) {
  const g = reroll ? await col('giveaways').findOne({ _id: id, ended: true })
    : await col('giveaways').findOneAndUpdate({ _id: id, ended: false }, { $set: { ended: true } }, { returnDocument: 'after' });
  if (!g) return false;
  const ch = await client.channels.fetch(g.channel).catch(() => null);
  if (!ch) return true;
  const msg = await ch.messages.fetch(g.message).catch(() => null);
  await msg?.edit({ embeds: [gwEmbed(g)], components: [] }).catch(console.error);
  const w = draw(g.users, g.winners);
  await ch.send({ content: w.length ? `🎊 Tebrikler ${w.map((x) => `<@${x}>`).join(', ')}! Ödül: **${g.prize}**` : `😢 **${g.prize}** çekilişine katılan olmadı.`, allowedMentions: { users: w } });
  return true;
}
cmd('cekilis', 'Çekiliş sistemi', (d) => {
  sub(d, 'baslat', 'Çekiliş başlat', opts(opt('String', 'odul', 'Ödül', true, (o) => o.setMaxLength(200)),
    opt('Integer', 'dakika', 'Süre', true, (o) => o.setMinValue(1).setMaxValue(43200)), opt('Integer', 'kazanan', 'Kazanan sayısı', false, (o) => o.setMinValue(1).setMaxValue(20))));
  sub(d, 'bitir', 'Hemen bitir', opt('String', 'mesaj_id', 'Çekiliş mesajının ID\'si'));
  sub(d, 'yeniden', 'Yeniden çek', opt('String', 'mesaj_id', 'Çekiliş mesajının ID\'si'));
}, async (i) => {
  await need(i, P.ManageGuild, true);
  const s = i.options.getSubcommand();
  if (s === 'baslat') {
    const g = { _id: new ObjectId(), g: i.guildId, channel: i.channelId, prize: i.options.getString('odul'), winners: i.options.getInteger('kazanan') || 1, end: Date.now() + i.options.getInteger('dakika') * 60000, host: i.user.id, users: [], ended: false };
    const msg = await i.channel.send({ embeds: [gwEmbed(g)], components: [row(button(`gw:${g._id}`, '🎉 Katıl / Ayrıl'))] });
    await col('giveaways').insertOne({ ...g, message: msg.id });
    return say(i, `✅ Çekiliş başladı. Mesaj ID: \`${msg.id}\``);
  }
  const g = await col('giveaways').findOne({ g: i.guildId, message: i.options.getString('mesaj_id') }) || fail('Çekiliş bulunamadı.');
  if (!await endGiveaway(g._id, s === 'yeniden')) fail(s === 'yeniden' ? 'Çekiliş henüz bitmedi.' : 'Çekiliş zaten bitmiş.');
  await say(i, '✅ İşlem tamam.');
}, { ephemeral: true });
async function gwJoin(i, id) {
  await i.deferReply({ flags: E });
  const q = { _id: new ObjectId(id), ended: false, end: { $gt: Date.now() } };
  const g = await col('giveaways').findOne(q) || fail('Bu çekiliş sona erdi.');
  const joined = g.users.includes(i.user.id);
  const next = await col('giveaways').findOneAndUpdate(q, joined ? { $pull: { users: i.user.id } } : { $addToSet: { users: i.user.id } }, { returnDocument: 'after' });
  if (next) await i.message.edit({ embeds: [gwEmbed(next)] });
  await say(i, joined ? 'Çekilişten ayrıldın.' : '🎉 Çekilişe katıldın!');
}

/* ───────────── Level ve ekonomi ───────────── */
cmd('seviye', 'Seviye ve XP bilgisi', user(false), async (i) => {
  const u = i.options.getUser('kullanici') || i.user, d = await member(i.guildId, u.id);
  const lv = levelOf(d.xp), rank = await col('members').countDocuments({ g: i.guildId, xp: { $gt: d.xp } }) + 1;
  await show(i, `📈 ${u.username}`, `Seviye: **${lv}**\nİtibar: ⭐ ${d.rep || 0}\nXP: **${d.xp}** / ${((lv + 1) * 10) ** 2}\nSıra: #${rank}`);
});
cmd('siralama', 'Liderlik tablosu', opt('String', 'tur', 'Tür', true, (o) => o.addChoices({ name: 'XP', value: 'xp' }, { name: 'Para', value: 'cash' })), async (i) => {
  const t = i.options.getString('tur');
  const all = await col('members').find({ g: i.guildId }).toArray();
  const list = all.map((d) => ({ ...d, score: t === 'xp' ? d.xp : d.cash + d.bank })).sort((a, b) => b.score - a.score).slice(0, 10);
  await show(i, '🏆 İlk 10', list.map((d, n) => `**${n + 1}.** <@${d.u}> — ${d.score} ${t === 'xp' ? 'XP' : '🪙'}`).join('\n') || 'Henüz veri yok.');
});
cmd('bakiye', 'Bakiyeni gösterir', user(false), async (i) => {
  const u = i.options.getUser('kullanici') || i.user, d = await member(i.guildId, u.id);
  await i.editReply({ embeds: [embed(`💰 ${u.username} · Bakiye`, null, 0xfee75c).setThumbnail(u.displayAvatarURL?.() || null)
    .addFields({ name: '👛 Cüzdan', value: `**${d.cash}** 🪙`, inline: true }, { name: '🏦 Banka', value: `**${d.bank}** 🪙`, inline: true }, { name: '💎 Toplam', value: `**${d.cash + d.bank}** 🪙`, inline: true })] });
});
async function timed(i, key, wait, min, max, label) {
  await member(i.guildId, i.user.id);
  const gain = rnd(min, max), now = Date.now();
  const ok = await change(i.guildId, i.user.id, { [key]: { $not: { $gt: now - wait } } }, { $set: { [key]: now }, $inc: { cash: gain } });
  if (!ok) fail(`Tekrar deneme: ${ts((await member(i.guildId, i.user.id))[key] + wait)}`);
  await say(i, `${label}: **${gain}** 🪙 kazandın!`);
}
cmd('gunluk', 'Günlük ödül', null, (i) => timed(i, 'daily', 86400000, 500, 500, '🎁 Günlük ödül'));
cmd('calis', 'Çalışıp para kazan', null, (i) => timed(i, 'work', 3600000, 100, 300, '💼 Mesai'));
async function move(i, from, to) {
  await member(i.guildId, i.user.id);
  const n = i.options.getInteger('miktar');
  await change(i.guildId, i.user.id, { [from]: { $gte: n } }, { $inc: { [from]: -n, [to]: n } }) || fail('Yetersiz bakiye.');
  await say(i, `✅ ${n} 🪙 aktarıldı.`);
}
cmd('yatir', 'Bankaya para yatır', amount, (i) => move(i, 'cash', 'bank'));
cmd('cek', 'Bankadan para çek', amount, (i) => move(i, 'bank', 'cash'));
cmd('transfer', 'Para gönder', opts(user(), amount), async (i) => {
  const u = i.options.getUser('kullanici'), n = i.options.getInteger('miktar');
  if (u.bot || u.id === i.user.id) fail('Geçersiz alıcı.');
  await member(i.guildId, i.user.id); await member(i.guildId, u.id);
  await change(i.guildId, i.user.id, { cash: { $gte: n } }, { $inc: { cash: -n } }) || fail('Yetersiz bakiye.');
  try { await change(i.guildId, u.id, {}, { $inc: { cash: n } }); }
  catch (err) { await change(i.guildId, i.user.id, {}, { $inc: { cash: n } }); throw err; }
  await say(i, `💸 ${u} kullanıcısına ${n} 🪙 gönderildi.`);
});
cmd('bahis', 'Sanal para ile yazı tura bahsi', opts(amount, opt('String', 'yuz', 'Seçim', true, (o) => o.addChoices({ name: 'Yazı', value: 'Yazı' }, { name: 'Tura', value: 'Tura' }))), async (i) => {
  const n = i.options.getInteger('miktar'), side = pick(['Yazı', 'Tura']), win = side === i.options.getString('yuz');
  await member(i.guildId, i.user.id);
  await change(i.guildId, i.user.id, { cash: { $gte: n } }, { $inc: { cash: win ? n : -n } }) || fail('Yetersiz bakiye.');
  await say(i, `🪙 ${side}! ${win ? `Kazandın: +${n}` : `Kaybettin: -${n}`}`);
});
cmd('market', 'Sunucu marketi', (d) => {
  sub(d, 'liste', 'Ürünler');
  sub(d, 'al', 'Ürün al', opt('String', 'urun', 'Ürün adı'));
  sub(d, 'envanter', 'Aldıkların');
  sub(d, 'ekle', 'Ürün ekle (yönetici)', opts(opt('String', 'urun', 'Ürün adı', true, (o) => o.setMaxLength(50)), amount, opt('Role', 'rol', 'Verilecek rol', false)));
  sub(d, 'sil', 'Ürün sil (yönetici)', opt('String', 'urun', 'Ürün adı'));
}, async (i) => {
  const s = i.options.getSubcommand(), c = await cfg(i.guildId), name = i.options.getString('urun')?.trim();
  if (s === 'liste') return show(i, '🛒 Market', c.shop.map((x) => `**${x.name}** — ${x.price} 🪙${x.role ? ` (<@&${x.role}>)` : ''}`).join('\n') || 'Market boş.');
  if (s === 'envanter') return show(i, '🎒 Envanter', (await member(i.guildId, i.user.id)).inv.join('\n') || 'Boş');
  const item = c.shop.find((x) => x.name.toLocaleLowerCase('tr') === name.toLocaleLowerCase('tr'));
  if (s === 'ekle' || s === 'sil') {
    await need(i, P.ManageGuild);
    if (s === 'ekle') {
      if (item || c.shop.length >= 25) fail('Ürün zaten var veya market dolu (25).');
      const r = i.options.getRole('rol'); if (r) checkRole(i, r);
      await setCfg(i.guildId, { $push: { shop: { name, price: i.options.getInteger('miktar'), role: r?.id || null } } });
    } else { if (!item) fail('Ürün yok.'); await setCfg(i.guildId, { $pull: { shop: { name: item.name } } }); }
    return say(i, '✅ Market güncellendi.');
  }
  if (!item) fail('Ürün yok.');
  await member(i.guildId, i.user.id);
  await change(i.guildId, i.user.id, { cash: { $gte: item.price }, inv: { $ne: item.name } }, { $inc: { cash: -item.price }, $push: { inv: item.name } }) || fail('Yetersiz bakiye ya da ürüne zaten sahipsin.');
  if (item.role) {
    try {
      const r = await i.guild.roles.fetch(item.role);
      if (!r || DANGEROUS.some((p) => r.permissions.has(p, false))) throw new Error('güvensiz rol');
      await i.member.roles.add(r);
    } catch {
      await change(i.guildId, i.user.id, {}, { $inc: { cash: item.price }, $pull: { inv: item.name } });
      fail('Rol verilemedi, paran iade edildi.');
    }
  }
  await say(i, `✅ **${item.name}** satın alındı.`);
});

/* ───────────── Eğlence ve bilgi ───────────── */
cmd('zar', 'Zar atar', opt('Integer', 'yuz', 'Yüz sayısı', false, (o) => o.setMinValue(2).setMaxValue(1000)), (i) => say(i, `🎲 ${rnd(1, i.options.getInteger('yuz') || 6)}`));
cmd('yazitura', 'Yazı tura', null, (i) => say(i, `🪙 ${pick(['Yazı', 'Tura'])}`));
cmd('8top', 'Sihirli 8 top', opt('String', 'soru', 'Sorun', true, (o) => o.setMaxLength(500)), (i) => say(i, `❓ ${i.options.getString('soru')}\n🎱 ${pick(['Kesinlikle evet.', 'Büyük ihtimalle.', 'Şimdi söyleyemem.', 'Pek sanmıyorum.', 'Hayır.', 'Tekrar sor.'])}`));
cmd('saka', 'Rastgele şaka', null, (i) => say(i, pick(['Programcı neden gözlük takar? Çünkü C# göremez.', 'Temel bilgisayara sormuş: Beni hatırlıyor musun? Bilgisayar: Belleğim yetersiz.', 'İki bit karşılaşmış. Biri: Hasta mısın? Diğeri: Hayır, biraz ters döndüm.', 'Kod çalışmıyor, neden bilmiyorum. Kod çalışıyor, neden bilmiyorum.'])));
cmd('tkm', 'Taş kağıt makas', opt('Integer', 'secim', 'Seçimin', true, (o) => o.addChoices({ name: 'Taş', value: 0 }, { name: 'Kağıt', value: 1 }, { name: 'Makas', value: 2 })), (i) => {
  const a = i.options.getInteger('secim'), b = rnd(0, 2), n = ['🪨 Taş', '📄 Kağıt', '✂️ Makas'];
  return say(i, `Sen: ${n[a]} | Ben: ${n[b]} — ${a === b ? 'Berabere!' : (a - b + 3) % 3 === 1 ? 'Kazandın!' : 'Kaybettin!'}`);
});
cmd('sec', 'Seçenekler arasından seçer', opt('String', 'secenekler', 'Virgülle ayır', true, (o) => o.setMaxLength(1000)), (i) => {
  const a = i.options.getString('secenekler').split(',').map((x) => x.trim()).filter(Boolean);
  if (a.length < 2) fail('En az iki seçenek yaz.');
  return say(i, `🤔 Seçimim: **${pick(a)}**`);
});
cmd('avatar', 'Avatar gösterir', user(false), (i) => {
  const u = i.options.getUser('kullanici') || i.user;
  return i.editReply({ embeds: [embed(u.username).setImage(u.displayAvatarURL({ size: 1024 }))] });
});
cmd('kullanici', 'Kullanıcı bilgisi', user(false), async (i) => {
  const u = i.options.getUser('kullanici') || i.user, m = await getMember(i, u);
  await i.editReply({ embeds: [embed(u.tag, `ID: \`${u.id}\`\nHesap: ${ts(u.createdTimestamp)}${m ? `\nKatılım: ${ts(m.joinedTimestamp)}\nRoller: ${m.roles.cache.filter((r) => r.id !== i.guildId).map(String).join(' ') || 'yok'}` : ''}`).setThumbnail(u.displayAvatarURL())] });
});
cmd('sunucu', 'Sunucu bilgisi', null, (i) => {
  const g = i.guild;
  return i.editReply({ embeds: [embed(g.name, `ID: \`${g.id}\`\nSahip: <@${g.ownerId}>\nÜye: ${g.memberCount}\nKanal: ${g.channels.cache.size}\nRol: ${g.roles.cache.size}\nBoost: ${g.premiumSubscriptionCount || 0}\nKuruluş: ${ts(g.createdTimestamp)}`).setThumbnail(g.iconURL())] });
});
cmd('afk', 'AFK moduna geçer', reason, async (i) => {
  await member(i.guildId, i.user.id);
  await change(i.guildId, i.user.id, {}, { $set: { afk: { reason: why(i), at: Date.now() } } });
  await say(i, `💤 AFK oldun: ${why(i)}`);
});

/* ───────────── Tepki rolleri, anket, öneri ───────────── */
cmd('tepkirol', 'Reaction role sistemi', (d) => {
  const base = [opt('String', 'mesaj_id', 'Bu kanaldaki mesajın ID\'si'), opt('String', 'emoji', 'Emoji')];
  sub(d, 'ekle', 'Ekle', opts(...base, opt('Role', 'rol', 'Rol')));
  sub(d, 'sil', 'Sil', opts(...base));
  sub(d, 'liste', 'Liste');
}, async (i) => {
  await need(i, P.ManageRoles);
  const s = i.options.getSubcommand(), g = i.guildId;
  if (s === 'liste') return show(i, 'Tepki rolleri', (await col('reactionroles').find({ g }).toArray()).map((x) => `\`${x.m}\` ${x.label} → <@&${x.role}>`).join('\n') || 'Yok');
  const msg = await i.channel.messages.fetch(i.options.getString('mesaj_id')).catch(() => fail('Mesaj bu kanalda bulunamadı.'));
  const raw = i.options.getString('emoji').trim(), e = raw.match(/^<a?:\w+:(\d+)>$/)?.[1] || raw;
  if (s === 'sil') {
    await col('reactionroles').deleteOne({ g, m: msg.id, e });
    await msg.reactions.cache.find((r) => (r.emoji.id || r.emoji.name) === e)?.users.remove(client.user.id);
  } else {
    const r = i.options.getRole('rol'); checkRole(i, r);
    await msg.react(raw).catch(() => fail('Bu emoji kullanılamıyor.'));
    await col('reactionroles').updateOne({ m: msg.id, e }, { $set: { g, role: r.id, label: raw } }, { upsert: true });
  }
  await say(i, '✅ Tepki rolü güncellendi.');
}, { admin: true, ephemeral: true });
async function reaction(r, u, add) {
  if (u.bot) return;
  if (r.partial) await r.fetch();
  const x = await col('reactionroles').findOne({ m: r.message.id, e: r.emoji.id || r.emoji.name });
  if (!x) return;
  const guild = await client.guilds.fetch(x.g), role = await guild.roles.fetch(x.role);
  if (!role || DANGEROUS.some((p) => role.permissions.has(p, false))) return;
  const m = await guild.members.fetch(u.id);
  await m.roles[add ? 'add' : 'remove'](role);
}
cmd('anket', 'Discord anketi oluşturur', opts(opt('String', 'soru', 'Soru', true, (o) => o.setMaxLength(300)), opt('String', 'secenekler', '| ile ayır (2-10)'),
  opt('Integer', 'saat', 'Süre', false, (o) => o.setMinValue(1).setMaxValue(768)), opt('Boolean', 'coklu', 'Çoklu seçim', false)), async (i) => {
  const a = i.options.getString('secenekler').split('|').map((x) => x.trim()).filter(Boolean);
  if (a.length < 2 || a.length > 10 || a.some((x) => x.length > 55)) fail('2-10 seçenek, her biri en fazla 55 karakter olmalı.');
  if (!i.channel.permissionsFor(i.member).has(P.SendPolls)) fail('Bu kanalda anket açma yetkin yok.');
  await i.channel.send({ poll: { question: { text: i.options.getString('soru') }, answers: a.map((text) => ({ text })), duration: i.options.getInteger('saat') || 24, allowMultiselect: i.options.getBoolean('coklu') || false } });
  await say(i, '✅ Anket oluşturuldu.');
}, { ephemeral: true });
const voteRow = (s) => row(button('sug:up', `👍 ${s.up.length}`, ButtonStyle.Success), button('sug:down', `👎 ${s.down.length}`, ButtonStyle.Danger));
cmd('oneri', 'Öneri sistemi', (d) => {
  sub(d, 'yap', 'Öneri gönder', opt('String', 'metin', 'Önerin', true, (o) => o.setMaxLength(1500)));
  sub(d, 'durum', 'Öneriyi sonuçlandır (yetkili)', opts(opt('String', 'mesaj_id', 'Öneri mesaj ID\'si'), opt('String', 'sonuc', 'Sonuç', true, (o) => o.addChoices({ name: 'Onaylandı', value: 'Onaylandı' }, { name: 'Reddedildi', value: 'Reddedildi' })), reason));
}, async (i) => {
  const c = await cfg(i.guildId);
  if (!c.suggestChannel) fail('Öneri kanalı ayarlanmamış (/ayar oneri).');
  if (i.options.getSubcommand() === 'yap') {
    const msg = await sendTo(i.guild, c.suggestChannel, { embeds: [embed('💡 Öneri', i.options.getString('metin')).setFooter({ text: i.user.tag })], components: [voteRow({ up: [], down: [] })] }) || fail('Öneri kanalına mesaj gönderemiyorum.');
    await col('suggestions').insertOne({ g: i.guildId, m: msg.id, up: [], down: [] });
    return say(i, '✅ Önerin gönderildi.');
  }
  await need(i, P.ManageGuild, true);
  const s = await col('suggestions').findOne({ g: i.guildId, m: i.options.getString('mesaj_id') }) || fail('Öneri bulunamadı.');
  const ch = await i.guild.channels.fetch(c.suggestChannel), msg = await ch.messages.fetch(s.m);
  const res = i.options.getString('sonuc');
  await msg.edit({ embeds: [EmbedBuilder.from(msg.embeds[0]).setColor(res === 'Onaylandı' ? 0x57f287 : 0xed4245).addFields({ name: res, value: `${why(i)} — ${i.user}` })], components: [] });
  await col('suggestions').deleteOne({ _id: s._id });
  await say(i, '✅ Sonuç işlendi.');
}, { ephemeral: true });
async function vote(i, dir) {
  await i.deferUpdate();
  const other = dir === 'up' ? 'down' : 'up';
  const s = await col('suggestions').findOneAndUpdate({ m: i.message.id }, { $addToSet: { [dir]: i.user.id }, $pull: { [other]: i.user.id } }, { returnDocument: 'after' });
  if (s) await i.message.edit({ components: [voteRow(s)] });
}

/* ───────────── 18+ modülü (metin tabanlı, açık içerik yok) ───────────── */
const ADULT = {
  dogruluk: ['İlk buluşmada yaptığın en büyük hata neydi?', 'Flört ederken en çok hangi özellik seni etkiler?', 'Bir eski sevgiline gece mesaj attın mı?', 'Hiç birinden hoşlanıyormuş gibi yaptın mı?', 'En utanç verici flört anın hangisi?'],
  cesaret: ['Gruba en iddialı tanışma cümleni yaz.', 'Aşk hayatını bir film adıyla özetle.', 'Hayalindeki randevuyu üç cümleyle anlat.', 'Sohbette birine abartılı bir iltifat et.', 'En kötü flört taktiğini itiraf et.'],
};
cmd('yetiskin', '18+ doğruluk mu cesaret mi (yaş kısıtlı kanal)', opt('String', 'tur', 'Tür', true, (o) => o.addChoices({ name: 'Doğruluk', value: 'dogruluk' }, { name: 'Cesaret', value: 'cesaret' })), async (i) => {
  if (!(await cfg(i.guildId)).nsfw) fail('18+ modülü kapalı. Yönetici: /ayar moduller nsfw:True');
  const ch = i.channel.isThread() ? i.channel.parent : i.channel;
  if (!ch?.nsfw) fail('Bu komut yalnızca yaş kısıtlı (18+) kanallarda çalışır.');
  await say(i, `🔞 ${pick(ADULT[i.options.getString('tur')])}`);
});

/* ───────────── Müzik (Audius, internet radyosu, yüklenen dosya) ───────────── */
const RADIOS = {
  groove: ['SomaFM Groove Salad', 'https://ice1.somafm.com/groovesalad-128-mp3'],
  indie: ['SomaFM Indie Pop Rocks', 'https://ice1.somafm.com/indiepop-128-mp3'],
  drone: ['SomaFM Drone Zone', 'https://ice1.somafm.com/dronezone-128-mp3'],
};
const players = new Map();
const audius = (path, q = {}) => `https://api.audius.co/v1${path}?${new URLSearchParams({ app_name: 'TurkceDiscordBot', ...(AUDIUS_API_KEY && { api_key: AUDIUS_API_KEY }), ...q })}`;
function stopMusic(g) {
  const s = players.get(g); if (!s) return;
  players.delete(g); clearTimeout(s.idle); s.ffmpeg?.destroy();
  s.player.stop(true);
  if (s.connection.state.status !== voice.VoiceConnectionStatus.Destroyed) s.connection.destroy();
}
function playNext(s) {
  s.ffmpeg?.destroy(); clearTimeout(s.idle);
  s.current = s.queue.shift();
  if (!s.current) { s.idle = setTimeout(() => stopMusic(s.g), 120000); return; }
  s.ffmpeg = new prism.FFmpeg({ args: ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-i', s.current.url, '-analyzeduration', '0', '-loglevel', 'error', '-vn', '-f', 's16le', '-ar', '48000', '-ac', '2'] });
  s.ffmpeg.on('error', (e) => console.error('FFmpeg:', e.message));
  s.resource = voice.createAudioResource(s.ffmpeg, { inputType: voice.StreamType.Raw, inlineVolume: true });
  s.resource.volume.setVolume(s.volume);
  s.player.play(s.resource);
}
async function getPlayer(i) {
  const vc = i.member.voice.channel || fail('Önce bir ses kanalına katıl.');
  let s = players.get(i.guildId);
  if (s) { if (s.channel !== vc.id) fail('Başka bir ses kanalındayım.'); return s; }
  if (!vc.permissionsFor(i.guild.members.me).has([P.ViewChannel, P.Connect, P.Speak])) fail('O kanala bağlanma/konuşma yetkim yok.');
  const connection = voice.joinVoiceChannel({ channelId: vc.id, guildId: i.guildId, adapterCreator: i.guild.voiceAdapterCreator, selfDeaf: true });
  try { await voice.entersState(connection, voice.VoiceConnectionStatus.Ready, 20000); }
  catch { connection.destroy(); fail('Ses bağlantısı kurulamadı (barındırma UDP trafiğini engelliyor olabilir).'); }
  s = { g: i.guildId, channel: vc.id, connection, player: voice.createAudioPlayer(), queue: [], volume: 0.5, loop: false };
  players.set(i.guildId, s);
  connection.subscribe(s.player);
  connection.on('error', (e) => console.error('Ses:', e.message));
  connection.on(voice.VoiceConnectionStatus.Disconnected, async () => {
    try { await Promise.race([voice.entersState(connection, voice.VoiceConnectionStatus.Signalling, 5000), voice.entersState(connection, voice.VoiceConnectionStatus.Connecting, 5000)]); }
    catch { stopMusic(s.g); }
  });
  s.player.on(voice.AudioPlayerStatus.Idle, () => { if (s.loop && s.current) s.queue.unshift(s.current); playNext(s); });
  s.player.on('error', (e) => { console.error('Oynatıcı:', e.message); s.loop = false; });
  return s;
}
cmd('muzik', 'Müzik sistemi', (d) => {
  sub(d, 'cal', 'Audius\'ta ara ve çal', opt('String', 'arama', 'Şarkı/sanatçı', true, (o) => o.setMaxLength(100)));
  sub(d, 'radyo', 'İnternet radyosu', opt('String', 'istasyon', 'İstasyon', true, (o) => o.addChoices(...Object.entries(RADIOS).map(([value, [name]]) => ({ name, value })))));
  sub(d, 'dosya', 'Yüklediğin ses dosyasını çal', opt('Attachment', 'dosya', 'Ses dosyası'));
  sub(d, 'gec', 'Sıradakine geç'); sub(d, 'duraklat', 'Duraklat'); sub(d, 'devam', 'Devam et');
  sub(d, 'durdur', 'Durdur ve ayrıl'); sub(d, 'kuyruk', 'Kuyruk'); sub(d, 'dongu', 'Döngüyü aç/kapat');
  sub(d, 'ses', 'Ses seviyesi', opt('Integer', 'yuzde', '1-100', true, (o) => o.setMinValue(1).setMaxValue(100)));
}, async (i) => {
  const c = i.options.getSubcommand();
  if (['cal', 'radyo', 'dosya'].includes(c)) {
    let track;
    if (c === 'radyo') { const [title, url] = RADIOS[i.options.getString('istasyon')]; track = { title, url }; }
    else if (c === 'dosya') {
      const a = i.options.getAttachment('dosya');
      if (!a.contentType?.startsWith('audio/') || a.size > 25e6) fail('En fazla 25 MB boyutunda bir ses dosyası yükle.');
      track = { title: a.name, url: a.url };
    } else {
      const res = await fetch(audius('/tracks/search', { query: i.options.getString('arama') }), { signal: AbortSignal.timeout(10000) });
      if (!res.ok) fail(`Audius yanıt vermedi (${res.status}).`);
      const t = (await res.json()).data?.find((x) => x.is_streamable !== false && !x.is_stream_gated) || fail('Sonuç bulunamadı.');
      track = { title: `${t.title} — ${t.user?.name}`, url: audius(`/tracks/${encodeURIComponent(t.id)}/stream`) };
    }
    const s = await getPlayer(i);
    if (s.queue.length >= 50) fail('Kuyruk dolu.');
    s.queue.push(track);
    if (!s.current) playNext(s);
    return say(i, `🎵 Eklendi: **${track.title}**`);
  }
  const s = players.get(i.guildId) || fail('Şu an müzik çalmıyor.');
  if (c === 'kuyruk') return show(i, '🎶 Kuyruk', `Çalan: ${s.current?.title || 'yok'}\n${s.queue.map((t, n) => `${n + 1}. ${t.title}`).join('\n')}`);
  if (i.member.voice.channelId !== s.channel) fail('Benimle aynı ses kanalında olmalısın.');
  if (c === 'gec') { const loop = s.loop; s.loop = false; s.player.stop(true); s.loop = loop; }
  else if (c === 'duraklat') s.player.pause();
  else if (c === 'devam') s.player.unpause();
  else if (c === 'durdur') stopMusic(i.guildId);
  else if (c === 'dongu') s.loop = !s.loop;
  else { s.volume = i.options.getInteger('yuzde') / 100; s.resource?.volume.setVolume(s.volume); }
  await say(i, c === 'dongu' ? `🔁 Döngü ${s.loop ? 'açık' : 'kapalı'}.` : '✅ Tamam.');
});

const CATEGORIES = {
  '🔒 Güvenlik': ['guvenlik', 'kufurengel', 'spamengel', 'linkengel', 'davetengel', 'capsengel', 'emojiengel', 'antinuke', 'hesapyasi'],
  '🛡️ Moderasyon': ['ban', 'unban', 'kick', 'timeout', 'warn', 'clear', 'yavasmod', 'kilit', 'raid-kapat', 'rol', 'nick'],
  '⚙️ Yönetim': ['ayar', 'yetkili', 'ticket-panel', 'cekilis', 'tepkirol', 'ozelkomut', 'duyuru'],
  '💰 Ekonomi & Seviye': ['bakiye', 'gunluk', 'haftalik', 'calis', 'balik', 'maden', 'avlan', 'dilen', 'yatir', 'cek', 'transfer', 'bahis', 'slot', 'market', 'seviye', 'siralama', 'rep'],
  '🎮 Eğlence': ['zar', 'yazitura', '8top', 'saka', 'tkm', 'sec', 'duello', 'ask-olc', 'sans-olc', 'havali-olc', 'enerji-olc', 'sayitahmin', 'rulet', 'yetiskin'],
  '📜 İçerik': ['soz', 'bilgi', 'tavsiye', 'iltifat', 'fal', 'motivasyon', 'bilmece', 'hangisi'],
  '🤝 Etkileşim': ['saril', 'tokat', 'cak', 'durt', 'alkisla', 'selam', 'cay', 'kahve'],
  '🔤 Araçlar': ['ters', 'buyuk', 'kucuk', 'aralikli', 'emojiyazi', 'say-kelime', 'hesapla'],
  'ℹ️ Bilgi & Topluluk': ['yardim', 'ping', 'botbilgi', 'davet', 'saat', 'avatar', 'kullanici', 'sunucu', 'sunucu-resmi', 'uye-sayisi', 'roller', 'rol-bilgi', 'kanal-bilgi', 'afk', 'hatirlat', 'anket', 'oneri'],
  '🎵 Müzik': ['muzik'],
};
cmd('yardim', 'Komut listesi', null, (i) => {
  const e = embed('📖 Yardım Menüsü', `**${commands.size}** komut hazır.\n\`/\` ile hepsini, ★ olanları \`N!\` ile de kullanabilirsin.`);
  if (client.user) e.setThumbnail(client.user.displayAvatarURL());
  e.addFields(Object.entries(CATEGORIES).map(([name, list]) => ({ name, value: list.map((n) => `\`${n}\`${PREFIXED.has(n) ? '★' : ''}`).join(' · ') })));
  return i.editReply({ embeds: [e] });
}, { ephemeral: true });

/* ───────────── Ek özellikler: slot, itibar, hatırlatıcı, aşk ölçer, ping ───────────── */
cmd('slot', 'Sanal para ile slot (3 aynı: 10 kat, 2 aynı: iade)', amount, async (i) => {
  const n = i.options.getInteger('miktar'), r = [0, 1, 2].map(() => pick(['🍒', '🍋', '🔔', '⭐', '💎']));
  const same = new Set(r).size, net = same === 1 ? n * 9 : same === 2 ? 0 : -n;
  await member(i.guildId, i.user.id);
  await change(i.guildId, i.user.id, { cash: { $gte: n } }, { $inc: { cash: net } }) || fail('Yetersiz bakiye.');
  await say(i, `🎰 ${r.join(' | ')}\n${net > 0 ? `Kazandın: +${net} 🪙` : net === 0 ? 'Paran iade edildi.' : `Kaybettin: -${n} 🪙`}`);
});
cmd('rep', 'Birine itibar puanı ver (günde 1)', user(), async (i) => {
  const u = i.options.getUser('kullanici'), now = Date.now();
  if (u.bot || u.id === i.user.id) fail('Kendine veya bota puan veremezsin.');
  await member(i.guildId, i.user.id); await member(i.guildId, u.id);
  await change(i.guildId, i.user.id, { repAt: { $not: { $gt: now - 86400000 } } }, { $set: { repAt: now } }) || fail('Bugünkü itibar puanını zaten verdin.');
  const d = await change(i.guildId, u.id, {}, { $inc: { rep: 1 } });
  await say(i, `⭐ ${u} bir itibar puanı kazandı! Toplam: **${d.rep}**`);
});
cmd('hatirlat', 'Süre sonunda hatırlatır', opts(opt('Integer', 'dakika', 'Kaç dakika sonra', true, (o) => o.setMinValue(1).setMaxValue(43200)), opt('String', 'metin', 'Hatırlatılacak şey', true, (o) => o.setMaxLength(500))), async (i) => {
  const g = i.guildId, u = i.user.id, at = Date.now() + i.options.getInteger('dakika') * 60000;
  if (await col('reminders').countDocuments({ g, u }) >= 10) fail('En fazla 10 bekleyen hatırlatıcın olabilir.');
  await col('reminders').insertOne({ g, u, c: i.channelId, text: i.options.getString('metin'), at });
  await say(i, `⏰ Tamam, ${ts(at)} hatırlatacağım.`);
});
cmd('ask-olc', 'İki kişinin aşk uyumunu ölçer (eğlence)', user(), (i) => {
  const u = i.options.getUser('kullanici');
  const n = [...[i.user.id, u.id].sort().join('')].reduce((t, c) => (t * 31 + c.charCodeAt(0)) % 101, 7);
  return say(i, `💘 ${i.user} + ${u}: **%${n}**\n${'❤️'.repeat(Math.round(n / 10)) || '💔'}`);
});
cmd('ping', 'Bot gecikmesi', null, (i) => say(i, `🏓 ${Math.max(0, Math.round(client.ws.ping))} ms`));

/* ───────────── Özel komutlar ───────────── */
cmd('ozelkomut', 'Sunucuya özel N! komutları', (d) => {
  sub(d, 'ekle', 'Özel komut ekle', opts(opt('String', 'ad', 'Komut adı', true, (o) => o.setMaxLength(30)), opt('String', 'cevap', 'Botun cevabı', true, (o) => o.setMaxLength(1500)), opt('Boolean', 'onek', 'N! gereksin mi? (varsayılan: evet)', false)));
  sub(d, 'sil', 'Özel komut sil', opt('String', 'ad', 'Komut adı'));
  sub(d, 'liste', 'Özel komutlar');
}, async (i) => {
  const s = i.options.getSubcommand(), list = (await cfg(i.guildId)).custom || [];
  if (s === 'liste') return show(i, '🧩 Özel komutlar', list.map((x) => (x.prefix === false ? `${x.name} (N! yok)` : `N!${x.name}`)).join('\n') || 'Henüz yok.');
  await need(i, P.ManageGuild);
  const name = plain(i.options.getString('ad').trim());
  if (s === 'sil') {
    if (!list.some((x) => x.name === name)) fail('Böyle bir özel komut yok.');
    await setCfg(i.guildId, { $pull: { custom: { name } } });
  } else {
    if (!/^[a-z0-9-]+$/.test(name)) fail('Ad yalnızca harf, rakam ve tire içerebilir (boşluksuz).');
    if (commands.has(name) || list.some((x) => x.name === name)) fail('Bu ad zaten kullanılıyor.');
    if (list.length >= 25) fail('En fazla 25 özel komut olabilir.');
    await setCfg(i.guildId, { $push: { custom: { name, reply: i.options.getString('cevap'), prefix: i.options.getBoolean('onek') ?? true } } });
  }
  const shown = (s === 'sil' ? list.find((x) => x.name === name).prefix : i.options.getBoolean('onek')) === false ? name : `N!${name}`;
  await say(i, `✅ **${shown}** ${s === 'sil' ? 'silindi' : 'eklendi'}.`);
});

/* ───────────── Ek komut paketi ───────────── */
const EXTRA = [];
function quick(name, title, desc, build, run, color = 0xeb459e) {
  STYLES[name] = [title, color];
  EXTRA.push(name);
  cmd(name, desc, build, run);
}
const target = (i) => i.options.getUser('kullanici');
const metin = opt('String', 'metin', 'Metin', true, (o) => o.setMaxLength(500));

// Rastgele içerik
for (const [name, title, desc, list] of [
  ['soz', '📜 Güzel Söz', 'Rastgele güzel söz', ['Damlaya damlaya göl olur.', 'Sabreden derviş muradına ermiş.', 'Bir elin nesi var, iki elin sesi var.', 'Ağaç yaşken eğilir.', 'Ne ekersen onu biçersin.']],
  ['bilgi', '🧠 İlginç Bilgi', 'Rastgele bilgi', ['Ahtapotların üç kalbi vardır.', 'Venüs’te bir gün, bir Venüs yılından uzundur.', 'Muz botanik olarak bir üzümsü meyvedir.', 'Bal uygun saklanırsa çok uzun süre bozulmaz.', 'Işık Güneş’ten Dünya’ya yaklaşık 8 dakikada gelir.']],
  ['tavsiye', '💡 Tavsiye', 'Rastgele tavsiye', ['Bir bardak su iç.', 'Kısa bir yürüyüşe çık.', 'Bugün bir arkadaşını ara.', 'Ekrana biraz ara ver.', 'Büyük işi küçük parçalara böl.']],
  ['iltifat', '🌸 İltifat', 'Sana iltifat eder', ['Enerjin harika!', 'Bugün çok iyi iş çıkarıyorsun.', 'Sunucunun neşesisin.', 'Fikirlerin gerçekten değerli.', 'Gülüşün bulaşıcı.']],
  ['fal', '🔮 Fal', 'Eğlencelik fal', ['Yakında güzel bir haber alacaksın.', 'Bir yol görünüyor, hayırlı olsun.', 'Eski bir arkadaş seni arayabilir.', 'Bu hafta şans senden yana.', 'Küçük bir sürpriz kapıda.']],
  ['motivasyon', '🔥 Motivasyon', 'Motivasyon verir', ['Başlamak bitirmenin yarısıdır.', 'Yavaş gitsen de durma.', 'Dünkü senden bir adım öndesin.', 'Denemekten vazgeçme.', 'Küçük adımlar da ilerlemedir.']],
  ['bilmece', '❓ Bilmece', 'Rastgele bilmece', ['Ben giderim o gider. ||Gölge||', 'Dal üstünde kilitli sandık. ||Ceviz||', 'Ağzı var dili yok. ||Fırın||', 'Kat kat döşek, bunu bilmeyen eşek değil, acemi aşçı. ||Lahana||', 'Uzaktan baktım hiç yok, yanına vardım pek çok. ||Karınca||']],
  ['hangisi', '⚖️ Hangisi', 'Hangisini seçerdin?', ['Uçmak mı, görünmez olmak mı?', 'Hep yaz mı, hep kış mı?', 'Geçmişe mi, geleceğe mi gitmek?', 'Deniz mi, dağ mı?', 'Müziksiz mi, filmsiz mi yaşamak?']],
]) quick(name, title, desc, null, (i) => say(i, pick(list)));

// Kişiye yönelik eylemler
for (const [name, title, desc, text] of [
  ['saril', '🤗 Sarılma', 'Birine sarıl', 'sarıldı 🤗'], ['tokat', '👋 Tokat', 'Şakadan tokat at', 'şakadan bir tokat attı 👋'],
  ['cak', '🙏 Çak Bir Beşlik', 'Beşlik çak', 'beşlik çaktı ✋'], ['durt', '👉 Dürtme', 'Birini dürt', 'dürttü 👉'],
  ['alkisla', '👏 Alkış', 'Birini alkışla', 'alkışladı 👏'], ['selam', '👋 Selam', 'Birine selam ver', 'selam gönderdi 👋'],
  ['cay', '🍵 Çay', 'Çay ısmarla', 'bir çay ısmarladı 🍵'], ['kahve', '☕ Kahve', 'Kahve ısmarla', 'bir kahve ısmarladı ☕'],
]) quick(name, title, desc, user(), (i) => say(i, `${i.user} → ${target(i)}: ${text}`));

// Ölçerler
for (const [name, title, desc, label] of [['sans-olc', '🍀 Şans Ölçer', 'Şansını ölç', 'Şans'], ['havali-olc', '😎 Havalılık Ölçer', 'Havalılığı ölç', 'Havalılık'], ['enerji-olc', '⚡ Enerji Ölçer', 'Enerjiyi ölç', 'Enerji']]) {
  quick(name, title, desc, user(false), (i) => {
    const u = target(i) || i.user, n = rnd(0, 100), bar = Math.round(n / 10);
    return say(i, `${u}\n${label}: **%${n}**\n${'🟩'.repeat(bar)}${'⬛'.repeat(10 - bar)}`);
  });
}

// Yazı araçları
for (const [name, title, desc, fn] of [
  ['ters', '🔄 Ters Yazı', 'Yazıyı ters çevirir', (t) => [...t].reverse().join('')],
  ['buyuk', '🔠 Büyük Harf', 'Büyük harfe çevirir', (t) => t.toLocaleUpperCase('tr')],
  ['kucuk', '🔡 Küçük Harf', 'Küçük harfe çevirir', (t) => t.toLocaleLowerCase('tr')],
  ['aralikli', '↔️ Aralıklı Yazı', 'Harfleri aralıklı yazar', (t) => [...t].join(' ')],
  ['emojiyazi', '🔤 Emoji Yazı', 'Yazıyı emojiye çevirir', (t) => [...t.toLowerCase().slice(0, 100)].map((c) => (/[a-z]/.test(c) ? `:regional_indicator_${c}:` : c)).join(' ')],
  ['say-kelime', '🔢 Sayaç', 'Kelime ve harf sayar', (t) => `Kelime: **${t.trim().split(/\s+/).length}**\nKarakter: **${[...t].length}**`],
]) quick(name, title, desc, metin, (i) => say(i, fn(i.options.getString('metin'))), 0x5865f2);

quick('hesapla', '🧮 Hesap Makinesi', 'İki sayılı işlem (örn: 12*4)', opt('String', 'islem', 'Örnek: 12 * 4', true, (o) => o.setMaxLength(60)), (i) => {
  const m = i.options.getString('islem').replaceAll(',', '.').match(/^\s*(-?\d+(?:\.\d+)?)\s*([+\-*/x])\s*(-?\d+(?:\.\d+)?)\s*$/) || fail('Örnek kullanım: N!hesapla 12 * 4');
  const a = Number(m[1]), b = Number(m[3]);
  if (m[2] === '/' && b === 0) fail('Sıfıra bölünemez.');
  const r = { '+': a + b, '-': a - b, '*': a * b, x: a * b, '/': a / b }[m[2]];
  return say(i, `${a} ${m[2]} ${b} = **${Math.round(r * 1e6) / 1e6}**`);
}, 0x5865f2);
quick('duello', '⚔️ Düello', 'Biriyle düello yap (eğlence)', user(), (i) => {
  const u = target(i);
  if (u.id === i.user.id) fail('Kendinle düello yapamazsın.');
  return say(i, `${i.user} ⚔️ ${u}\n🏆 Kazanan: ${pick([i.user, u])}`);
});

// Ekonomi
for (const [name, title, desc, key, wait, min, max] of [
  ['balik', '🎣 Balık Tutma', 'Balık tut, para kazan', 'fish', 600000, 20, 90], ['maden', '⛏️ Maden', 'Maden kaz, para kazan', 'mine', 900000, 30, 130],
  ['avlan', '🏹 Define Avı', 'Define ara, para kazan', 'hunt', 1200000, 40, 180], ['dilen', '🥺 Dilenme', 'Biraz bozukluk iste', 'beg', 300000, 1, 40],
  ['haftalik', '📅 Haftalık Ödül', 'Haftalık ödül', 'weekly', 604800000, 3000, 3000],
]) quick(name, title, desc, null, (i) => timed(i, key, wait, min, max, title), 0xfee75c);

// Bilgi
quick('sunucu-resmi', '🖼️ Sunucu Resmi', 'Sunucu ikonunu gösterir', null, (i) => {
  const url = i.guild.iconURL({ size: 1024 }) || fail('Sunucunun ikonu yok.');
  return i.editReply({ embeds: [embed(i.guild.name).setImage(url)] });
}, 0x5865f2);
quick('uye-sayisi', '👥 Üye Sayısı', 'Sunucudaki üye sayısı', null, (i) => say(i, `Toplam üye: **${i.guild.memberCount}**`), 0x5865f2);
quick('roller', '🎭 Roller', 'Sunucu rollerini listeler', null, (i) => say(i, i.guild.roles.cache.filter((r) => r.id !== i.guildId).sort((a, b) => b.position - a.position).map(String).slice(0, 60).join(' ') || 'Rol yok.'), 0x5865f2);
quick('botbilgi', '🤖 Bot Bilgisi', 'Bot istatistikleri', null, (i) => say(i, `Sunucu: **${client.guilds.cache.size}**\nKomut: **${commands.size}**\nÇalışma süresi: **${Math.floor(process.uptime() / 3600)} sa ${Math.floor(process.uptime() / 60) % 60} dk**`), 0x5865f2);
quick('davet', '🔗 Davet', 'Botu davet etme bağlantısı', null, (i) => say(i, `[Botu sunucuna ekle](https://discord.com/oauth2/authorize?client_id=${client.user.id}&scope=bot+applications.commands&permissions=1099780156502)`), 0x5865f2);
quick('saat', '🕒 Saat', 'Türkiye saati', null, (i) => say(i, new Date().toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' })), 0x5865f2);

/* ───────────── Güvenlik komutları ───────────── */
const onOff = opt('String', 'durum', 'Aç veya kapat', true, (o) => o.addChoices({ name: 'Aç', value: 'ac' }, { name: 'Kapat', value: 'kapat' }));
for (const [name, title, desc, key] of [
  ['spamengel', '🚫 Spam Engel', 'Spam korumasını aç/kapat', 'antiSpam'], ['linkengel', '🔗 Link Engel', 'Link korumasını aç/kapat', 'antiLink'],
  ['davetengel', '✉️ Davet Engel', 'Davet korumasını aç/kapat', 'antiInvite'], ['capsengel', '🔠 Caps Engel', 'Büyük harf korumasını aç/kapat', 'caps'],
  ['emojiengel', '😶 Emoji Engel', 'Emoji spam korumasını aç/kapat', 'emojiSpam'], ['antinuke', '🚨 Anti-Nuke', 'Toplu silme/yasaklama koruması', 'antiNuke'],
]) {
  STYLES[name] = [title, 0x57f287];
  cmd(name, desc, onOff, async (i) => {
    await need(i, key === 'antiNuke' ? P.Administrator : P.ManageGuild);
    const on = i.options.getString('durum') === 'ac';
    await setCfg(i.guildId, { $set: { [key]: on } });
    await say(i, on ? '✅ Açıldı.' : '❌ Kapatıldı.');
  }, { admin: true });
}
STYLES.kufurengel = ['🤬 Küfür Engel', 0x57f287];
cmd('kufurengel', 'Küfür koruması ve yasaklı kelimeler', opts(
  opt('String', 'islem', 'İşlem', true, (o) => o.addChoices(...[['Aç', 'ac'], ['Kapat', 'kapat'], ['Ekle', 'ekle'], ['Sil', 'sil'], ['Liste', 'liste']].map(([name, value]) => ({ name, value })))),
  opt('String', 'kelime', 'Eklenecek/silinecek kelime', false, (o) => o.setMaxLength(30))), async (i) => {
  await need(i, P.ManageGuild);
  const s = i.options.getString('islem'), word = i.options.getString('kelime')?.trim().toLocaleLowerCase('tr'), c = await cfg(i.guildId);
  if (s === 'liste') return say(i, c.swearWords.length ? `Eklediğin kelimeler: ||${c.swearWords.join(', ')}||` : 'Ek kelime yok. Hazır liste etkin.');
  if (s === 'ac' || s === 'kapat') await setCfg(i.guildId, { $set: { swear: s === 'ac' } });
  else {
    if (!word || !/^\p{L}+$/u.test(word)) fail('Tek bir kelime yaz. Örnek: N!kufurengel ekle kelime');
    if (s === 'ekle' && c.swearWords.length >= 200) fail('En fazla 200 kelime eklenebilir.');
    await setCfg(i.guildId, s === 'ekle' ? { $addToSet: { swearWords: word } } : { $pull: { swearWords: word } });
  }
  await say(i, { ac: '✅ Küfür engel açıldı.', kapat: '❌ Küfür engel kapatıldı.', ekle: '✅ Kelime eklendi.', sil: '✅ Kelime silindi.' }[s]);
}, { admin: true });
cmd('hesapyasi', 'Yeni hesapları atar (0 = kapalı)', opt('Integer', 'gun', 'En az hesap yaşı (gün)', true, (o) => o.setMinValue(0).setMaxValue(365)), async (i) => {
  await need(i, P.ManageGuild);
  const n = i.options.getInteger('gun');
  await setCfg(i.guildId, { $set: { minAge: n } });
  await say(i, n ? `✅ ${n} günden yeni hesaplar atılacak.` : '❌ Kapatıldı.');
}, { admin: true });
cmd('guvenlik', 'Güvenlik durumu', null, async (i) => {
  const c = await cfg(i.guildId), on = (v) => (v ? '✅ Açık' : '❌ Kapalı');
  const rows = [['🚫 Spam', c.antiSpam], ['🔗 Link', c.antiLink], ['✉️ Davet', c.antiInvite], ['🤬 Küfür', c.swear], ['🔠 Caps', c.caps], ['😶 Emoji', c.emojiSpam], ['🚨 Anti-Raid', c.antiRaid], ['💣 Anti-Nuke', c.antiNuke]];
  const e = embed('🔒 Güvenlik Paneli', `Yeni hesap sınırı: ${c.minAge ? `${c.minAge} gün` : 'kapalı'}`);
  e.addFields(rows.map(([name, v]) => ({ name, value: on(v), inline: true })));
  await i.editReply({ embeds: [e] });
});

/* ───────────── Ek yönetim ve oyunlar ───────────── */
cmd('duyuru', 'Duyuru kartı gönderir', opts(textChannel(), opt('String', 'mesaj', 'Duyuru', true, (o) => o.setMaxLength(2000))), async (i) => {
  await need(i, P.ManageGuild);
  const ch = i.options.getChannel('kanal');
  await ch.send({ embeds: [embed('📢 Duyuru', i.options.getString('mesaj'), 0xfee75c)] });
  await say(i, '✅ Duyuru gönderildi.');
}, { admin: true, ephemeral: true });
cmd('rol', 'Üyeye rol ver veya al', (d) => {
  sub(d, 'ver', 'Rol ver', opts(user(), opt('Role', 'rol', 'Rol')));
  sub(d, 'al', 'Rol al', opts(user(), opt('Role', 'rol', 'Rol')));
}, async (i) => {
  await need(i, P.ManageRoles);
  const m = await getMember(i, i.options.getUser('kullanici')) || fail('Üye bulunamadı.'), r = i.options.getRole('rol');
  checkRole(i, r);
  if (m.id !== i.user.id) checkTarget(i, m);
  const give = i.options.getSubcommand() === 'ver';
  await m.roles[give ? 'add' : 'remove'](r);
  await say(i, `✅ ${m} üyesi ${r} rolünü ${give ? 'aldı' : 'kaybetti'}.`);
});
cmd('nick', 'Üyenin takma adını değiştirir', opts(user(), opt('String', 'ad', 'Yeni ad', true, (o) => o.setMaxLength(32))), async (i) => {
  await need(i, P.ManageNicknames);
  const m = await getMember(i, i.options.getUser('kullanici')) || fail('Üye bulunamadı.');
  checkTarget(i, m);
  await m.setNickname(i.options.getString('ad'));
  await say(i, `✅ ${m} üyesinin adı değişti.`);
});
const secrets = new Map();
quick('sayitahmin', '🔢 Sayı Tahmin', '1-100 arası tutulan sayıyı bul', opt('Integer', 'sayi', 'Tahminin', true, (o) => o.setMinValue(1).setMaxValue(100)), (i) => {
  const n = i.options.getInteger('sayi'), g = secrets.get(i.channelId) || { num: rnd(1, 100), tries: 0 };
  g.tries++; secrets.set(i.channelId, g);
  if (n !== g.num) return say(i, n < g.num ? '⬆️ Daha büyük!' : '⬇️ Daha küçük!');
  secrets.delete(i.channelId);
  return say(i, `🎉 Doğru! Sayı **${n}**, ${g.tries}. denemede bulundu.`);
});
quick('rulet', '🎡 Rulet', 'Sanal para ile rulet', opts(amount, opt('String', 'renk', 'Renk', true, (o) => o.addChoices({ name: 'Kırmızı', value: 'kirmizi' }, { name: 'Siyah', value: 'siyah' }, { name: 'Yeşil', value: 'yesil' }))), async (i) => {
  const n = i.options.getInteger('miktar'), pickd = i.options.getString('renk'), roll = rnd(0, 36);
  const color = roll === 0 ? 'yesil' : roll % 2 ? 'kirmizi' : 'siyah';
  const net = color === pickd ? n * (color === 'yesil' ? 13 : 1) : -n;
  await member(i.guildId, i.user.id);
  await change(i.guildId, i.user.id, { cash: { $gte: n } }, { $inc: { cash: net } }) || fail('Yetersiz bakiye.');
  await say(i, `${{ kirmizi: '🔴', siyah: '⚫', yesil: '🟢' }[color]} ${roll}\n${net > 0 ? `Kazandın: +${net}` : `Kaybettin: -${n}`} 🪙`);
}, 0xfee75c);
quick('kanal-bilgi', '#️⃣ Kanal Bilgisi', 'Bu kanalın bilgileri', null, (i) => say(i, `Ad: **${i.channel.name}**\nID: \`${i.channelId}\`\nOluşturma: ${ts(i.channel.createdTimestamp)}`), 0x5865f2);
cmd('rol-bilgi', 'Rol bilgisi', opt('Role', 'rol', 'Rol'), (i) => {
  const r = i.options.getRole('rol');
  return i.editReply({ embeds: [embed(`🎭 ${r.name}`, `ID: \`${r.id}\`\nÜye: ${r.members.size}\nRenk: ${r.hexColor}\nOluşturma: ${ts(r.createdTimestamp)}`)] });
});

/* ───────────── N! ön ekli komutlar ───────────── */
const PREFIX = 'n!';
const PREFIXED = new Set(['yardim', 'ping', 'zar', 'yazitura', '8top', 'saka', 'tkm', 'sec', 'ask-olc', 'avatar', 'kullanici', 'sunucu', 'afk', 'rep', 'hatirlat',
  'bakiye', 'gunluk', 'calis', 'yatir', 'cek', 'transfer', 'bahis', 'slot', 'seviye', 'siralama']);
[...EXTRA, 'spamengel', 'linkengel', 'davetengel', 'capsengel', 'emojiengel', 'antinuke', 'kufurengel', 'hesapyasi', 'guvenlik'].forEach((n) => PREFIXED.add(n));
const plain = (t) => t.toLocaleLowerCase('tr').replace(/[ışğçöü]/g, (c) => ({ ı: 'i', ş: 's', ğ: 'g', ç: 'c', ö: 'o', ü: 'u' })[c]);
const prefixCooldown = new Map();

// Slash komutunun seçenek tanımını kullanarak yazılan argümanları doğrular
async function parseArgs(m, data, words) {
  const defs = data.toJSON().options || [], values = {};
  const usage = `Kullanım: N!${data.name} ${defs.map((d) => (d.required ? `<${d.name}>` : `[${d.name}]`)).join(' ')}`;
  for (const [n, d] of defs.entries()) {
    const rest = d.type === 3 && n === defs.length - 1;
    const raw = rest ? words.splice(0).join(' ') : words.shift();
    if (!raw) { if (d.required) fail(usage); continue; }
    if (d.choices) {
      const c = d.choices.find((x) => plain(x.name) === plain(raw) || plain(String(x.value)) === plain(raw));
      if (!c) fail(`${d.name} şunlardan biri olmalı: ${d.choices.map((x) => x.name).join(', ')}`);
      values[d.name] = c.value;
    } else if (d.type === 4) {
      const v = Number(raw);
      if (!/^\d+$/.test(raw) || v < (d.min_value ?? 0) || v > (d.max_value ?? Number.MAX_SAFE_INTEGER)) fail(`${d.name}: ${d.min_value}-${d.max_value} arası bir tam sayı yaz.`);
      values[d.name] = v;
    } else if (d.type === 6) {
      const id = raw.match(/^(?:<@!?)?(\d{17,20})>?$/)?.[1] || fail(usage);
      values[d.name] = await client.users.fetch(id).catch(() => fail('Kullanıcı bulunamadı.'));
    } else {
      if (d.max_length && raw.length > d.max_length) fail(`${d.name} en fazla ${d.max_length} karakter olabilir.`);
      values[d.name] = raw;
    }
  }
  return values;
}
async function runPrefix(m) {
  if (!m.content.toLowerCase().startsWith(PREFIX)) {
    const word = plain(m.content.trim());
    const own = (await cfg(m.guildId)).custom?.find((x) => x.prefix === false && x.name === word);
    if (!own) return false;
    await m.reply({ embeds: [embed(`🧩 ${own.name}`, own.reply)] }).catch(console.error);
    return true;
  }
  const words = m.content.slice(PREFIX.length).trim().split(/\s+/);
  const name = plain(words.shift() || '');
  if (!PREFIXED.has(name)) {
    const own = (await cfg(m.guildId)).custom?.find((x) => x.name === name);
    if (!own) return false;
    await m.reply({ embeds: [embed(`🧩 ${own.name}`, own.reply)] }).catch(console.error);
    return true;
  }
  const key = `${m.guildId}:${m.author.id}`;
  if (Date.now() - (prefixCooldown.get(key) || 0) < 2000) return true;
  prefixCooldown.set(key, Date.now());
  const reply = (p) => m.reply(p);
  try {
    const c = commands.get(name), values = await parseArgs(m, c.data, words);
    const get = (k) => values[k] ?? null;
    await c.run({
      guild: m.guild, guildId: m.guildId, channel: m.channel, channelId: m.channelId,
      commandName: name, user: m.author, member: m.member, memberPermissions: m.channel.permissionsFor(m.member),
      options: { getString: get, getInteger: get, getUser: get, getSubcommand: () => null },
      editReply: reply,
    });
  } catch (err) {
    if (!(err instanceof Uyari)) console.error('N! komut hatası:', err);
    await reply({ embeds: [oops(m.author, err instanceof Uyari ? err.message : 'Komut çalıştırılamadı.')] }).catch(console.error);
  }
  return true;
}
async function sendReminders() {
  const due = await col('reminders').find({ at: { $lte: Date.now() } }).toArray();
  for (const r of due) {
    await col('reminders').deleteOne({ _id: r._id });
    const payload = { content: `⏰ <@${r.u}> Hatırlatma: ${r.text}`, allowedMentions: { users: [r.u] } };
    const ch = await client.channels.fetch(r.c).catch(() => null);
    const sent = await ch?.send(payload).catch(() => null);
    if (!sent) await client.users.send(r.u, payload).catch(() => {});
  }
}

/* ───────────── Etkileşimler ───────────── */
client.on(Events.InteractionCreate, async (i) => {
  if (!i.inCachedGuild() || !(i.isChatInputCommand() || i.isButton())) return;
  try {
    if (!dbReady) fail('Bot henüz hazır değil.');
    if (i.isButton()) {
      const [kind, arg] = i.customId.split(':');
      if (kind === 'ticket') await (arg === 'open' ? ticketOpen(i) : ticketClose(i));
      else if (kind === 'gw') await gwJoin(i, arg);
      else if (kind === 'sug') await vote(i, arg);
      return;
    }
    const c = commands.get(i.commandName);
    if (!c) return;
    await i.deferReply(c.ephemeral ? { flags: E } : {});
    await c.run(i);
  } catch (err) {
    const known = err instanceof Uyari;
    if (!known) console.error('Etkileşim hatası:', err);
    const text = known ? err.message : err.code === 50013 ? 'Botun bu işlem için yetkisi yok.' : 'Beklenmeyen bir hata oluştu.';
    const embeds = [oops(i.user, text)];
    const p = i.deferred || i.replied ? i.followUp({ embeds, flags: E }) : i.reply({ embeds, flags: E });
    await p.catch(console.error);
  }
});

/* ───────────── Mesajlar: koruma, AFK, XP ───────────── */
const INVITE = /(discord\.(gg|io|me)|discord(app)?\.com\/invite)\/[\w-]+/i;
const LINK = /(https?:\/\/|www\.)\S+/i;
const spam = new Map();
// Tam kelime eşleşmesi: "sık", "got" gibi masum kelimeler engellenmesin
const SWEARS = ['amk', 'amq', 'aq', 'sik', 'sikik', 'oç', 'piç', 'göt', 'ibne', 'gavat', 'kahpe', 'yarak'];
const STEMS = ['orospu', 'siktir', 'sikey', 'siker', 'yarrak', 'amcık', 'amına', 'amina', 'pezevenk', 'yavşak', 'yavsak'];
function hasSwear(text, extra) {
  const words = text.toLocaleLowerCase('tr').replace(/(\p{L})\1{2,}/gu, '$1').split(/[^\p{L}]+/u);
  return words.some((w) => SWEARS.includes(w) || extra.includes(w) || STEMS.some((x) => w.startsWith(x)));
}
function isCaps(text) {
  const letters = text.match(/\p{L}/gu) || [];
  return letters.length >= 12 && letters.filter((h) => h !== h.toLocaleLowerCase('tr')).length / letters.length > 0.7;
}
async function guard(m, isEdit) {
  const c = await cfg(m.guildId);
  if (m.member.permissions.has(P.ManageMessages) || await isStaff(m.member)) return false;
  let why = null;
  if (c.antiInvite && INVITE.test(m.content)) why = 'davet bağlantısı';
  else if (c.antiLink && LINK.test(m.content)) why = 'bağlantı';
  else if (c.swear && hasSwear(m.content, c.swearWords)) why = 'küfür';
  else if (c.caps && isCaps(m.content)) why = 'aşırı büyük harf';
  else if (c.emojiSpam && (m.content.match(/<a?:\w+:\d+>|\p{Extended_Pictographic}/gu)?.length || 0) > 8) why = 'emoji spamı';
  else if (c.antiSpam && !isEdit) {
    const key = `${m.guildId}:${m.author.id}`, now = Date.now();
    const list = (spam.get(key) || []).filter((x) => now - x.at < 6000);
    list.push({ at: now, id: m.id, ch: m.channelId }); spam.set(key, list);
    const mentions = m.mentions.users.size + m.mentions.roles.size;
    if (list.length >= 6 || mentions >= 6) {
      why = mentions >= 6 ? 'toplu etiketleme' : 'spam';
      spam.delete(key);
      await m.channel.bulkDelete(list.filter((x) => x.ch === m.channelId).map((x) => x.id), true).catch(() => {});
      if (m.member.moderatable) await m.member.timeout(300000, `Anti-spam: ${why}`);
    }
  }
  if (!why) return false;
  await m.delete().catch(() => {});
  const warn = await m.channel.send({ embeds: [embed('🛡️ Koruma', `${m.author}, ${why} engellendi.`, 0xed4245)] }).catch(() => null);
  if (warn) setTimeout(() => warn.delete().catch(() => {}), 5000);
  await log(m.guild, 'Koruma', `${m.author} — ${why} (${m.channel})`);
  return true;
}
client.on(Events.MessageCreate, async (m) => {
  if (!dbReady || !m.inGuild() || m.author.bot || !m.member) return;
  if (await guard(m, false)) return;
  const g = m.guildId;
  if (await col('members').findOne({ g, u: m.author.id, afk: { $exists: true } })) {
    await change(g, m.author.id, {}, { $unset: { afk: '' } });
    await m.reply({ embeds: [embed('👋 Tekrar hoş geldin', 'AFK modun kapatıldı.', 0x57f287)] });
  }
  if (m.mentions.users.size) {
    const away = await col('members').find({ g, u: { $in: [...m.mentions.users.keys()].slice(0, 5) }, afk: { $exists: true } }).toArray();
    if (away.length) await m.reply({ embeds: [embed('💤 AFK', away.map((d) => `<@${d.u}>: ${d.afk.reason} (${ts(d.afk.at)})`).join('\n'), 0x99aab5)] });
  }
  if (await runPrefix(m)) return;
  if ((await cfg(g)).level) {
    await member(g, m.author.id);
    const gain = rnd(15, 25), now = Date.now();
    const d = await change(g, m.author.id, { lastXp: { $lte: now - 60000 } }, { $inc: { xp: gain }, $set: { lastXp: now } });
    if (d && levelOf(d.xp) > levelOf(d.xp - gain)) await m.channel.send({ embeds: [embed('🎉 Seviye Atladın!', `${m.author}, **${levelOf(d.xp)}. seviyeye** ulaştın!`, 0xfee75c).setThumbnail(m.author.displayAvatarURL())] });
  }
});
client.on(Events.MessageUpdate, async (old, m) => {
  if (!dbReady || !m.guild || m.partial || m.author.bot || !m.member || old.content === m.content) return;
  if (await guard(m, true)) return;
  await log(m.guild, 'Mesaj düzenlendi', `${m.author} (${m.channel})\n**Eski:** ${old.content?.slice(0, 1500) ?? 'bilinmiyor'}\n**Yeni:** ${m.content.slice(0, 1500)}`);
});
client.on(Events.MessageDelete, async (m) => {
  if (!dbReady || !m.guild || m.author?.bot) return;
  await log(m.guild, 'Mesaj silindi', `Yazan: ${m.author ?? 'bilinmiyor'} (${m.channel})\n${m.content || '(içerik önbellekte yok veya ek dosya)'}`);
});

/* ───────────── Üyeler: karşılama, otorol, anti-raid ───────────── */
const fill = (t, m) => t.replaceAll('{uye}', `${m.user}`).replaceAll('{sunucu}', m.guild.name).replaceAll('{sayi}', `${m.guild.memberCount}`);
client.on(Events.GuildMemberAdd, async (m) => {
  if (!dbReady) return;
  const c = await cfg(m.guild.id);
  if (c.minAge && !m.user.bot && Date.now() - m.user.createdTimestamp < c.minAge * 86400000) {
    await m.send(`**${m.guild.name}** sunucusuna katılmak için hesabın en az ${c.minAge} günlük olmalı.`).catch(() => {});
    await m.kick('Yeni hesap koruması').catch(console.error);
    return log(m.guild, 'Yeni hesap engellendi', `${m.user} (\`${m.id}\`)`);
  }
  if (c.antiRaid) {
    const now = Date.now(), r = raids.get(m.guild.id) || { joins: [], until: 0 };
    r.joins = r.joins.filter((t) => now - t < 10000); r.joins.push(now);
    if (r.joins.length >= c.raidLimit) {
      if (r.until < now) await log(m.guild, '🚨 RAID ALGILANDI', `10 saniyede ${r.joins.length} katılım. 10 dakika raid modu (${c.raidAction}).`);
      r.until = now + 600000;
    }
    raids.set(m.guild.id, r);
    if (r.until > now) {
      if (c.raidAction === 'kick') await m.kick('Anti-raid');
      else await m.timeout(600000, 'Anti-raid');
      return;
    }
  }
  if (c.autoRole && !m.user.bot) {
    const role = await m.guild.roles.fetch(c.autoRole).catch(() => null);
    if (role && !DANGEROUS.some((p) => role.permissions.has(p, false))) await m.roles.add(role).catch((e) => console.error('Otorol:', e.message));
  }
  if (c.welcomeChannel) await sendTo(m.guild, c.welcomeChannel, { content: `${m.user}`, embeds: [embed('👋 Hoş Geldin!', fill(c.welcomeText, m), 0x57f287).setThumbnail(m.user.displayAvatarURL({ size: 256 }))], allowedMentions: { users: [m.id] } });
  await log(m.guild, 'Üye katıldı', `${m.user} (\`${m.id}\`)`);
});
client.on(Events.GuildMemberRemove, async (m) => {
  if (!dbReady) return;
  const c = await cfg(m.guild.id);
  if (c.leaveChannel) await sendTo(m.guild, c.leaveChannel, { embeds: [embed('🚪 Güle Güle', fill(c.leaveText, m).replace(`${m.user}`, m.user.username), 0xed4245).setThumbnail(m.user.displayAvatarURL({ size: 256 }))] });
  await log(m.guild, 'Üye ayrıldı', `${m.user.tag} (\`${m.id}\`)`);
});
const nuke = new Map();
async function antiNuke(entry, guild) {
  const watched = [AuditLogEvent.ChannelDelete, AuditLogEvent.RoleDelete, AuditLogEvent.MemberBanAdd, AuditLogEvent.MemberKick];
  const who = entry.executorId;
  if (!watched.includes(entry.action) || who === client.user.id || who === guild.ownerId || !(await cfg(guild.id)).antiNuke) return;
  const key = `${guild.id}:${who}`, now = Date.now();
  const times = (nuke.get(key) || []).filter((t) => now - t < 30000);
  times.push(now); nuke.set(key, times);
  if (times.length < 3) return;
  const m = await guild.members.fetch(who);
  const roles = m.roles.cache.filter((r) => r.editable && !r.managed && DANGEROUS.some((p) => r.permissions.has(p, false)));
  if (roles.size) await m.roles.remove(roles, 'Anti-nuke');
  await log(guild, '🚨 ANTI-NUKE', `<@${who}> 30 saniyede ${times.length} silme/yasaklama/atma yaptı. Alınan yetkili rol sayısı: ${roles.size}`);
}
client.on(Events.GuildAuditLogEntryCreate, async (entry, guild) => {
  if (dbReady) await antiNuke(entry, guild).catch(console.error);
  const names = { [AuditLogEvent.MemberBanAdd]: 'Yasaklandı', [AuditLogEvent.MemberBanRemove]: 'Yasak kaldırıldı', [AuditLogEvent.ChannelDelete]: 'Kanal silindi', [AuditLogEvent.RoleDelete]: 'Rol silindi' };
  if (dbReady && names[entry.action] && entry.executorId !== client.user.id) await log(guild, names[entry.action], `Yapan: <@${entry.executorId}>\nHedef ID: \`${entry.targetId}\``);
});
client.on(Events.MessageReactionAdd, (r, u) => dbReady && reaction(r, u, true).catch(console.error));
client.on(Events.MessageReactionRemove, (r, u) => dbReady && reaction(r, u, false).catch(console.error));
client.on(Events.VoiceStateUpdate, (old) => {
  const s = players.get(old.guild.id);
  if (!s) return;
  const ch = old.guild.channels.cache.get(s.channel);
  if (!ch || !ch.members.some((m) => !m.user.bot)) stopMusic(old.guild.id);
});

/* ───────────── Başlatma ve hata yakalama ───────────── */
client.once(Events.ClientReady, async () => {
  console.log(`Giriş yapıldı: ${client.user.tag}`);
  try {
    const list = [...commands.values()].map((c) => c.data.toJSON());
    await client.application.commands.set(list, GUILD_ID || undefined);
    console.log(`${list.length} slash komutu kaydedildi.`);
  } catch (err) { console.error('Komut kaydı başarısız:', err); }
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const due = await col('giveaways').find({ ended: false, end: { $lte: Date.now() } }).toArray();
      for (const g of due) await endGiveaway(g._id).catch(console.error);
      await sendReminders();
      for (const [k, v] of spam) if (Date.now() - v.at(-1).at > 60000) spam.delete(k);
    } catch (err) { console.error('Zamanlayıcı:', err); }
    busy = false;
  }, 10000);
});
client.on(Events.Error, (e) => console.error('Discord hatası:', e));
process.on('unhandledRejection', (e) => console.error('Yakalanmamış Promise:', e));
process.on('uncaughtException', (e) => { console.error('Kritik hata:', e); process.exit(1); });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  [...players.keys()].forEach(stopMusic);
  server.close();
  await client.destroy();
  process.exit(0);
});

async function main() {
  if (!DISCORD_TOKEN) throw new Error('DISCORD_TOKEN ortam değişkeni gerekli.');
  server.listen(PORT, '0.0.0.0', () => console.log(`Sağlık sunucusu: ${PORT}`));
  await initDb();
  await client.login(DISCORD_TOKEN);
}
if (require.main === module) main().catch((e) => { console.error('Başlatılamadı:', e.message); process.exit(1); });
module.exports = { client, commands, initDb, runPrefix, col, hasSwear, cfg };
