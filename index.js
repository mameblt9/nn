'use strict';
const http = require('node:http');
const {
  Client, GatewayIntentBits: I, Partials, Events, SlashCommandBuilder, PermissionFlagsBits: P, EmbedBuilder, ActionRowBuilder,
  ButtonBuilder, ButtonStyle, ChannelType, MessageFlags, AuditLogEvent: A, InteractionContextType, AttachmentBuilder, ActivityType,
  RoleSelectMenuBuilder, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');

const TOKEN = process.env.DISCORD_TOKEN;
const OWNER_ID = process.env.OWNER_ID || '1454190707521622313';
const PREFIX = 't!';
const E = MessageFlags.Ephemeral;

const client = new Client({
  intents: [I.Guilds, I.GuildMembers, I.GuildModeration, I.GuildMessages, I.MessageContent, I.GuildVoiceStates],
  partials: [Partials.GuildMember, Partials.Message, Partials.Channel],
  allowedMentions: { parse: [] },
});

/* ───── Sağlık sunucusu (Render) ───── */
let ready = false;
const server = http.createServer((req, res) => {
  res.writeHead(req.url === '/health' && !ready ? 503 : 200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(ready ? 'hazir' : 'baslatiliyor');
});

/* ───── Kalıcı veri: gizli "bot-veri" kanalında JSON dosyası ───── */
let data = { guilds: {}, bans: {}, banYetki: [] };
let dataChannel = null, saveTimer = null, saving = Promise.resolve(), dirty = false;
const DEFAULT_SEC = { spam: true, link: false, davet: true, kufur: true, caps: false, etiket: true, raid: true, nuke: true, bot: true, hesap: false };
function guildData(id) {
  return (data.guilds[id] ||= { logs: {}, staff: [], tickets: {}, open: {}, ticketNo: 0, apps: {}, pending: {}, warns: {}, warnNo: 0, sec: { ...DEFAULT_SEC }, white: [], words: [] });
}
async function writeData() {
  if (!dataChannel || !dirty) return;
  dirty = false;
  try {
    const file = new AttachmentBuilder(Buffer.from(JSON.stringify(data)), { name: 'veri.json' });
    await dataChannel.send({ content: `Yedek: <t:${Math.floor(Date.now() / 1000)}:f>`, files: [file] });
    const old = [...(await dataChannel.messages.fetch({ limit: 20 })).values()].filter((m) => m.author.id === client.user.id && m.attachments.size).slice(3);
    for (const m of old) await m.delete().catch(() => {});
  } catch (err) { dirty = true; console.error('Veri kaydedilemedi:', err.message); }
}
function save() {
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saving = saving.then(writeData); }, 2000);
}
async function loadData() {
  let best = null, channel = null;
  for (const guild of client.guilds.cache.values()) {
    const channels = await guild.channels.fetch();
    for (const ch of channels.values()) {
      if (ch?.type !== ChannelType.GuildText || ch.topic !== `veri:${client.user.id}`) continue;
      channel ||= ch;
      const msgs = await ch.messages.fetch({ limit: 20 });
      // Yalnızca botun kendi yazdığı dosyalara güvenilir
      const msg = msgs.find((m) => m.author.id === client.user.id && m.attachments.size);
      if (msg && (!best || msg.createdTimestamp > best.createdTimestamp)) { best = msg; channel = ch; }
    }
  }
  if (best) {
    const res = await fetch(best.attachments.first().url);
    if (!res.ok) throw new Error(`Yedek indirilemedi (${res.status})`);
    data = { ...data, ...(await res.json()) };
    console.log('Veriler yüklendi.');
  }
  dataChannel = channel;
  if (!channel) console.warn('Veri kanalı yok. Bot sahibi /verikur yazmalı, yoksa ayarlar kalıcı olmaz.');
}

/* ───── Yardımcılar ───── */
class Uyari extends Error {}
const fail = (m) => { throw new Uyari(m); };
const embed = (title, desc, color = 0x1f4fbf) => {
  const e = new EmbedBuilder().setTitle(title.slice(0, 256)).setColor(color).setTimestamp();
  if (desc) e.setDescription(String(desc).slice(0, 4000));
  return e;
};
const row = (...c) => new ActionRowBuilder().addComponents(...c);
const btn = (id, label, style = ButtonStyle.Primary) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const slug = (t) => t.toLocaleLowerCase('tr').replace(/[çğıöşü]/g, (c) => ({ ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' })[c]).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
const now = () => `<t:${Math.floor(Date.now() / 1000)}:f>`;
const roleList = (ids) => ids.map((r) => `<@&${r}>`).join(' ') || 'yok';

async function log(guild, type, title, desc, extra = {}) {
  const id = data.guilds[guild.id]?.logs[type];
  if (!id) return;
  const ch = await guild.channels.fetch(id).catch(() => null);
  await ch?.send({ embeds: [embed(title, desc, extra.color ?? 0x5865f2)], files: extra.files }).catch((err) => console.error('Log:', err.message));
}
function isStaff(member) {
  return member.permissions.has(P.Administrator) || guildData(member.guild.id).staff.some((r) => member.roles.cache.has(r));
}
function need(member, perm, staffOk = true) {
  if (member.permissions.has(perm) || (staffOk && isStaff(member))) return;
  fail('Bu işlem için yetkin yok.');
}
function checkTarget(actor, target) {
  if (!target) return;
  const guild = actor.guild;
  if (target.id === actor.id) fail('Bunu kendine uygulayamazsın.');
  if ([guild.ownerId, client.user.id, OWNER_ID].includes(target.id)) fail('Bu kullanıcıya işlem yapılamaz.');
  if (actor.id !== guild.ownerId && actor.roles.highest.comparePositionTo(target.roles.highest) <= 0) fail('Hedefin rolü seninkine eşit veya daha yüksek.');
  if (guild.members.me.roles.highest.comparePositionTo(target.roles.highest) <= 0) fail('Botun rolü hedefin rolünden yüksek olmalı.');
}
const DANGEROUS = [P.Administrator, P.ManageGuild, P.ManageRoles, P.ManageChannels, P.BanMembers, P.KickMembers, P.ManageWebhooks, P.MentionEveryone];
function checkRole(actor, role) {
  if (role.id === actor.guild.id || role.managed) fail('Bu rol verilemez.');
  if (actor.guild.members.me.roles.highest.comparePositionTo(role) <= 0) fail('Botun rolü bu rolün üstünde olmalı.');
  if (actor.id !== actor.guild.ownerId && actor.roles.highest.comparePositionTo(role) <= 0) fail('Kendi rolüne eşit veya üst rolü veremezsin.');
}

/* ───── Uyarı sistemi ───── */
async function addWarn(actor, user, name, reason) {
  const g = guildData(actor.guild.id), no = ++g.warnNo;
  g.warns[no] = { u: user.id, name, reason, by: actor.id, at: Date.now() };
  save();
  const total = Object.values(g.warns).filter((w) => w.u === user.id).length;
  const text = `**Uyarı No:** #${no}\n**Uyarı Adı:** ${name}\n**Kullanıcı:** <@${user.id}> (${user.username} · \`${user.id}\`)\n**Yetkili:** <@${actor.id}>\n**Sebep:** ${reason}\n**Toplam uyarı:** ${total}`;
  await log(actor.guild, 'uyari', `⚠️ Uyarı Verildi · #${no}`, text, { color: 0xfee75c });
  await user.send(`**${actor.guild.name}** sunucusunda uyarı aldın (#${no}): ${name}\nSebep: ${reason}`).catch(() => {});
  return embed(`⚠️ Uyarı #${no}`, text, 0xfee75c);
}
async function removeWarn(actor, no) {
  const g = guildData(actor.guild.id), w = g.warns[no] || fail('Bu numarada uyarı yok.');
  delete g.warns[no];
  save();
  const text = `**Uyarı No:** #${no}\n**Uyarı Adı:** ${w.name}\n**Kullanıcı:** <@${w.u}>\n**Silen:** <@${actor.id}>`;
  await log(actor.guild, 'uyari', `🗑️ Uyarı Silindi · #${no}`, text, { color: 0x57f287 });
  return embed(`🗑️ Uyarı #${no} silindi`, text, 0x57f287);
}
function listWarns(guildId, user) {
  const list = Object.entries(guildData(guildId).warns).filter(([, w]) => w.u === user.id);
  return embed(`📋 ${user.username} uyarıları (${list.length})`, list.map(([no, w]) => `**#${no}** ${w.name} — ${w.reason} (<@${w.by}>, <t:${Math.floor(w.at / 1000)}:d>)`).join('\n') || 'Uyarı yok.');
}

/* ───── Tüm sunuculardan yasaklama ───── */
const canGlobalBan = (id) => id === OWNER_ID || data.banYetki.includes(id);
async function resolveUser(input) {
  const text = input.trim();
  const id = text.match(/^(?:<@!?)?(\d{17,20})>?$/)?.[1];
  if (id) return client.users.fetch(id).catch(() => fail('Bu ID ile kullanıcı bulunamadı.'));
  const name = text.replace(/^@/, '').toLowerCase(), found = new Map();
  for (const guild of client.guilds.cache.values()) {
    const members = await guild.members.fetch({ query: name, limit: 20 });
    for (const m of members.values()) if (m.user.username.toLowerCase() === name) found.set(m.id, m.user);
  }
  if (!found.size) fail('Bu kullanıcı adı bulunamadı. ID ile dene.');
  if (found.size > 1) fail('Birden fazla eşleşme var. ID ile dene.');
  return [...found.values()][0];
}
async function globalBan(userId, reason) {
  const ok = [], bad = [];
  for (const guild of client.guilds.cache.values()) {
    try { await guild.bans.create(userId, { reason: `Tam yasak: ${reason}`.slice(0, 500) }); ok.push(guild.name); }
    catch { bad.push(guild.name); }
  }
  return { ok, bad };
}

/* ───── Güvenlik paneli ───── */
const SEC = { spam: 'Anti-Spam', link: 'Anti-Link', davet: 'Anti-Davet', kufur: 'Anti-Küfür', caps: 'Anti-Caps', etiket: 'Toplu Etiket', raid: 'Anti-Raid', nuke: 'Anti-Nuke', bot: 'İzinsiz Bot', hesap: 'Yeni Hesap (7 gün)' };
function secPanel(guildId) {
  const g = guildData(guildId);
  const buttons = Object.entries(SEC).map(([k, label]) => btn(`sec:${k}`, label, g.sec[k] ? ButtonStyle.Success : ButtonStyle.Secondary));
  return { embeds: [embed('🛡️ Güvenlik Paneli', `Yeşil = açık. Butona basarak değiştir.\nBeyaz liste: ${g.white.map((u) => `<@${u}>`).join(' ') || 'yok'}`)], components: [row(...buttons.slice(0, 5)), row(...buttons.slice(5))] };
}

/* ───── Log kurulumu ───── */
const LOGS = { mesaj: '💬・mesaj-log', uye: '👥・üye-log', rol: '🎭・rol-log', kanal: '📁・kanal-log', mod: '🔨・mod-log', uyari: '⚠️・uyarı-log', ticket: '🎫・ticket-log', basvuru: '📝・başvuru-log', ses: '🔊・ses-log', guvenlik: '🛡️・güvenlik-log', sunucu: '⚙️・sunucu-log' };
async function setupLogs(guild) {
  const g = guildData(guild.id);
  const overwrites = [{ id: guild.id, deny: [P.ViewChannel] }, { id: client.user.id, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles] },
    ...g.staff.filter((r) => guild.roles.cache.has(r)).map((id) => ({ id, allow: [P.ViewChannel], deny: [P.SendMessages] }))];
  const known = Object.values(g.logs).map((id) => guild.channels.cache.get(id)).find((c) => c?.parentId);
  const category = known ? known.parent : await guild.channels.create({ name: '📋 LOGLAR', type: ChannelType.GuildCategory, permissionOverwrites: overwrites });
  for (const [key, name] of Object.entries(LOGS)) {
    if (g.logs[key] && guild.channels.cache.has(g.logs[key])) continue;
    g.logs[key] = (await guild.channels.create({ name, type: ChannelType.GuildText, parent: category.id, permissionOverwrites: overwrites })).id;
  }
  save();
}

/* ───── Ticket ───── */
const roleMenu = (id) => row(new RoleSelectMenuBuilder().setCustomId(id).setPlaceholder('Bakacak rolleri seç (25 taneye kadar)').setMinValues(1).setMaxValues(25));
function panel(kind, guildId) {
  const g = guildData(guildId), types = Object.entries(kind === 'ticket' ? g.tickets : g.apps).filter(([, t]) => t.roles.length);
  if (!types.length) fail(`Önce /${kind === 'ticket' ? 'ticket' : 'basvuru'} ekle ile tür ekleyip rollerini seç.`);
  const menu = new StringSelectMenuBuilder().setCustomId(`${kind}:open`).setPlaceholder(kind === 'ticket' ? 'Destek türünü seç' : 'Başvuru türünü seç')
    .addOptions(types.slice(0, 25).map(([value, t]) => ({ label: t.name, value, description: (t.desc || (kind === 'ticket' ? 'Destek talebi aç' : 'Başvuru yap')).slice(0, 100) })));
  return { embeds: [embed(kind === 'ticket' ? '🎫 Destek Merkezi' : '📝 Başvuru Merkezi', kind === 'ticket' ? 'Aşağıdan uygun destek türünü seç.' : 'Aşağıdan başvurmak istediğin alanı seç.')], components: [row(menu)] };
}
const creating = new Set();
async function openTicket(i, key) {
  await i.deferReply({ flags: E });
  const g = guildData(i.guildId), type = g.tickets[key] || fail('Bu destek türü artık yok.');
  const lock = `${i.guildId}:${i.user.id}:${key}`;
  const old = Object.entries(g.open).find(([id, t]) => t.u === i.user.id && t.type === key && i.guild.channels.cache.has(id));
  if (old) fail(`Bu türde zaten açık ticketin var: <#${old[0]}>`);
  if (creating.has(lock)) fail('Ticketin oluşturuluyor, bekle.');
  creating.add(lock);
  try {
    const no = ++g.ticketNo, allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
    const roles = type.roles.filter((r) => i.guild.roles.cache.has(r)).slice(0, 90);
    const ch = await i.guild.channels.create({
      name: `${key}-${no}`, type: ChannelType.GuildText, parent: i.guild.channels.cache.has(type.category) ? type.category : null,
      permissionOverwrites: [{ id: i.guildId, deny: [P.ViewChannel] }, { id: i.user.id, allow }, { id: client.user.id, allow: [...allow, P.ManageChannels] }, ...roles.map((id) => ({ id, allow }))],
    });
    g.open[ch.id] = { u: i.user.id, type: key };
    save();
    const tags = roles.slice(0, 20);
    await ch.send({ content: `<@${i.user.id}> ${roleList(tags)}`, allowedMentions: { users: [i.user.id], roles: tags }, embeds: [embed(`🎫 ${type.name} · #${no}`, 'Sorununu ayrıntılı yaz, ilgili ekip bakacak.')], components: [row(btn('ticket:claim', 'Üstlen', ButtonStyle.Success), btn('ticket:close', 'Kapat', ButtonStyle.Danger))] });
    await log(i.guild, 'ticket', '🎫 Ticket açıldı', `**Tür:** ${type.name}\n**Açan:** <@${i.user.id}>\n**Kanal:** <#${ch.id}>`);
    await i.editReply(`✅ Ticketin açıldı: <#${ch.id}>`);
  } finally { creating.delete(lock); }
}
const handles = (member, type) => isStaff(member) || type?.roles.some((r) => member.roles.cache.has(r));
async function ticketButton(i, action) {
  const g = guildData(i.guildId), t = g.open[i.channelId] || fail('Bu kanal bir ticket değil.'), type = g.tickets[t.type];
  if (action === 'claim') {
    if (!handles(i.member, type)) fail('Bu ticketi yalnızca yetkili ekip üstlenebilir.');
    if (t.claimed) fail(`Bu ticket zaten <@${t.claimed}> tarafından üstlenildi.`);
    t.claimed = i.user.id; save();
    return i.reply({ embeds: [embed('🙋 Ticket üstlenildi', `<@${i.user.id}> ilgilenecek.`)] });
  }
  if (i.user.id !== t.u && !handles(i.member, type)) fail('Bu ticketi kapatamazsın.');
  if (t.closing) fail('Ticket zaten kapatılıyor.');
  t.closing = true;
  await i.deferReply();
  const lines = []; let before;
  for (let n = 0; n < 10; n++) {
    const batch = await i.channel.messages.fetch({ limit: 100, before });
    if (!batch.size) break;
    batch.forEach((m) => lines.push(`[${m.createdAt.toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' })}] ${m.author.username}: ${m.content} ${m.attachments.map((a) => a.url).join(' ')}`));
    before = batch.last().id;
  }
  const file = new AttachmentBuilder(Buffer.from(lines.reverse().join('\n') || 'Boş'), { name: `${i.channel.name}.txt` });
  await log(i.guild, 'ticket', '🔒 Ticket kapatıldı', `**Tür:** ${type?.name ?? t.type}\n**Açan:** <@${t.u}>\n**Kapatan:** <@${i.user.id}>\n**Üstlenen:** ${t.claimed ? `<@${t.claimed}>` : 'yok'}`, { files: [file], color: 0xed4245 });
  delete g.open[i.channelId]; save();
  await i.editReply('🔒 Ticket 5 saniye içinde silinecek.');
  setTimeout(() => i.channel.delete().catch(console.error), 5000);
}

/* ───── Başvuru ───── */
async function openApp(i, key) {
  const g = guildData(i.guildId), type = g.apps[key] || fail('Bu başvuru türü artık yok.');
  if (g.pending[`${key}:${i.user.id}`]) fail('Bu alanda bekleyen bir başvurun var.');
  const modal = new ModalBuilder().setCustomId(`basvuru:form:${key}`).setTitle(type.name.slice(0, 45));
  modal.addComponents(type.questions.map((q, n) => row(new TextInputBuilder().setCustomId(`q${n}`).setLabel(q).setStyle(TextInputStyle.Paragraph).setMaxLength(800).setRequired(true))));
  await i.showModal(modal);
}
async function submitApp(i, key) {
  await i.deferReply({ flags: E });
  const g = guildData(i.guildId), type = g.apps[key] || fail('Bu başvuru türü artık yok.'), id = `${key}:${i.user.id}`;
  if (g.pending[id]) fail('Bu alanda bekleyen bir başvurun var.');
  const ch = await i.guild.channels.fetch(type.channel).catch(() => null) || fail('İnceleme kanalı bulunamadı.');
  const e = embed(`📝 ${type.name}`, `Başvuran: <@${i.user.id}> (\`${i.user.id}\`)`);
  e.addFields(type.questions.map((q, n) => ({ name: q, value: i.fields.getTextInputValue(`q${n}`) || '-' })));
  await ch.send({ embeds: [e], components: [row(btn(`basvuru:ok:${key}:${i.user.id}`, 'Kabul Et', ButtonStyle.Success), btn(`basvuru:no:${key}:${i.user.id}`, 'Reddet', ButtonStyle.Danger))] });
  g.pending[id] = Date.now(); save();
  await log(i.guild, 'basvuru', '📝 Yeni başvuru', `**Tür:** ${type.name}\n**Başvuran:** <@${i.user.id}>`);
  await i.editReply('✅ Başvurun gönderildi.');
}
async function decideApp(i, ok, key, userId) {
  const g = guildData(i.guildId), type = g.apps[key] || fail('Bu başvuru türü artık yok.'), id = `${key}:${userId}`;
  if (!handles(i.member, type)) fail('Bu başvuruyu sonuçlandıramazsın.');
  if (!g.pending[id]) fail('Bu başvuru zaten sonuçlanmış.');
  await i.deferUpdate();
  delete g.pending[id]; save();
  const m = await i.guild.members.fetch(userId).catch(() => null);
  let note = '';
  if (ok && type.give && m) await m.roles.add(type.give, 'Başvuru kabul').catch(() => { note = '\n⚠️ Rol verilemedi, botun rol sırasını kontrol et.'; });
  await m?.send(`**${i.guild.name}** · ${type.name} başvurun ${ok ? 'kabul edildi ✅' : 'reddedildi ❌'}.`).catch(() => {});
  const e = EmbedBuilder.from(i.message.embeds[0]).setColor(ok ? 0x57f287 : 0xed4245).setFooter({ text: `${ok ? 'Kabul eden' : 'Reddeden'}: ${i.user.username}` });
  await i.editReply({ embeds: [e], components: [] });
  await log(i.guild, 'basvuru', ok ? '✅ Başvuru kabul' : '❌ Başvuru red', `**Tür:** ${type.name}\n**Başvuran:** <@${userId}>\n**Yetkili:** <@${i.user.id}>${note}`);
}

/* ───── Slash komutları ───── */
const commands = new Map();
function slash(name, desc, build, run, perm) {
  const d = new SlashCommandBuilder().setName(name).setDescription(desc).setContexts(InteractionContextType.Guild);
  if (perm) d.setDefaultMemberPermissions(perm);
  build?.(d);
  commands.set(name, { data: d, run });
}
const sub = (d, name, desc, build) => d.addSubcommand((s) => { s.setName(name).setDescription(desc); build?.(s); return s; });
const add = (b, type, name, desc, required = true, extra) => b[`add${type}Option`]((o) => { o.setName(name).setDescription(desc).setRequired(required); extra?.(o); return o; });
const textType = (o) => o.addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

slash('yardım', 'Komut listesi', null, (i) => i.editReply({ embeds: [helpEmbed()] }));
function helpEmbed() {
  return embed('👮 Komutlar').addFields(
    { name: '⚙️ Kurulum', value: '`/verikur` `/logkur` `/yetkili` `/güvenlik` `/beyazliste`' },
    { name: '🎫 Ticket', value: '`/ticket ekle` `roller` `sil` `liste` `panel`' },
    { name: '📝 Başvuru', value: '`/basvuru ekle` `roller` `sil` `panel`' },
    { name: '📢 Duyuru ve uyarı', value: '`/duyuru` `/uyarı ekle` `/uyarı sil` `/uyarı liste` `/uyarılog`' },
    { name: '🎮 Roblox', value: '`/roblox profil isim:`' },
    { name: '🌍 Tam yasak', value: '`/tamyasakla` `/tamyasakkaldır` `/tamyasakyetki`' },
    { name: '🔨 Moderasyon (t!)', value: '`t!ban` `t!unban` `t!kick` `t!mute` `t!unmute` `t!uyar` `t!uyarisil` `t!uyarilar` `t!sil` `t!kilit` `t!ac` `t!yavasmod` `t!rolver` `t!rolal` `t!isim` `t!ekle` `t!cikar`' },
  );
}

slash('verikur', 'Kalıcı veri kanalını oluşturur (bot sahibi)', null, async (i) => {
  if (i.user.id !== OWNER_ID) fail('Bu komut yalnızca bot sahibine özel.');
  if (dataChannel) fail(`Veri kanalı zaten var: <#${dataChannel.id}>`);
  dataChannel = await i.guild.channels.create({ name: 'bot-veri', type: ChannelType.GuildText, topic: `veri:${client.user.id}`,
    permissionOverwrites: [{ id: i.guildId, deny: [P.ViewChannel] }, { id: client.user.id, allow: [P.ViewChannel, P.SendMessages, P.AttachFiles, P.ReadMessageHistory] }] });
  dirty = true; await writeData();
  await i.editReply(`✅ Veri kanalı hazır: <#${dataChannel.id}>. Bu kanalı silme.`);
});

slash('logkur', 'Tüm log kanallarını otomatik kurar', null, async (i) => {
  need(i.member, P.Administrator, false);
  await setupLogs(i.guild);
  await i.editReply('✅ Log kanalları kuruldu.');
}, P.Administrator);

slash('yetkili', 'Moderasyon yetkilisi rollerini seçer', null, async (i) => {
  need(i.member, P.Administrator, false);
  await i.editReply({ content: `Şu anki yetkili roller: ${roleList(guildData(i.guildId).staff)}\nYeni listeyi seç:`, components: [roleMenu('roles:staff')] });
}, P.Administrator);

slash('güvenlik', 'Güvenlik paneli', null, async (i) => {
  need(i.member, P.Administrator, false);
  await i.editReply(secPanel(i.guildId));
}, P.Administrator);

slash('beyazliste', 'Güvenlikten muaf kişi ekle/çıkar', (d) => add(d, 'User', 'kullanici', 'Kullanıcı'), async (i) => {
  if (![OWNER_ID, i.guild.ownerId].includes(i.user.id)) fail('Yalnızca sunucu sahibi veya bot sahibi kullanabilir.');
  const g = guildData(i.guildId), id = i.options.getUser('kullanici').id, has = g.white.includes(id);
  g.white = has ? g.white.filter((x) => x !== id) : [...g.white, id]; save();
  await i.editReply(`✅ <@${id}> beyaz listeden ${has ? 'çıkarıldı' : 'eklendi'}.`);
}, P.Administrator);

for (const kind of ['ticket', 'basvuru']) {
  const isTicket = kind === 'ticket', label = isTicket ? 'Ticket' : 'Başvuru';
  slash(kind, `${label} sistemi`, (d) => {
    sub(d, 'ekle', `${label} türü ekle veya güncelle`, (s) => {
      add(s, 'String', 'ad', 'Örn: Genel Destek, Oyun Desteği', true, (o) => o.setMaxLength(40));
      if (isTicket) add(s, 'Channel', 'kategori', 'Ticketların açılacağı kategori', true, (o) => o.addChannelTypes(ChannelType.GuildCategory));
      else {
        add(s, 'Channel', 'inceleme', 'Başvuruların düşeceği kanal', true, textType);
        add(s, 'String', 'sorular', '| ile ayır, en fazla 5 soru', false, (o) => o.setMaxLength(250));
        add(s, 'Role', 'verilecek_rol', 'Kabul edilene verilecek rol', false);
      }
      add(s, 'String', 'aciklama', 'Menüde görünen açıklama', false, (o) => o.setMaxLength(100));
    });
    sub(d, 'roller', 'Bakacak rolleri değiştir', (s) => add(s, 'String', 'ad', 'Tür adı'));
    sub(d, 'sil', 'Türü sil', (s) => add(s, 'String', 'ad', 'Tür adı'));
    sub(d, 'liste', 'Türleri göster');
    sub(d, 'panel', 'Paneli gönder', (s) => add(s, 'Channel', 'kanal', 'Panel kanalı', true, textType));
  }, async (i) => {
    need(i.member, P.Administrator, false);
    const g = guildData(i.guildId), types = isTicket ? g.tickets : g.apps, action = i.options.getSubcommand();
    if (action === 'liste') return i.editReply({ embeds: [embed(`${label} türleri`, Object.values(types).map((t) => `**${t.name}** → ${roleList(t.roles)}`).join('\n') || 'Henüz yok.')] });
    if (action === 'panel') {
      await i.options.getChannel('kanal').send(panel(kind, i.guildId));
      return i.editReply('✅ Panel gönderildi.');
    }
    const name = i.options.getString('ad').trim(), key = slug(name) || fail('Geçerli bir ad yaz.');
    if (action !== 'ekle' && !types[key]) fail('Bu adda bir tür yok.');
    if (action === 'sil') { delete types[key]; save(); return i.editReply('✅ Silindi. Paneli yeniden gönder.'); }
    if (action === 'ekle') {
      if (!types[key] && Object.keys(types).length >= 25) fail('En fazla 25 tür eklenebilir.');
      const t = { name, desc: i.options.getString('aciklama') || '', roles: types[key]?.roles || [] };
      if (isTicket) t.category = i.options.getChannel('kategori').id;
      else {
        t.channel = i.options.getChannel('inceleme').id;
        t.questions = i.options.getString('sorular')?.split('|').map((q) => q.trim()).filter(Boolean) || ['Adın ve yaşın?', 'Rol oyunu tecrüben?', 'Günde kaç saat aktifsin?', 'Neden katılmak istiyorsun?'];
        if (!t.questions.length || t.questions.length > 5 || t.questions.some((q) => q.length > 45)) fail('En fazla 5 soru, her biri en fazla 45 karakter.');
        const give = i.options.getRole('verilecek_rol');
        if (give) { checkRole(i.member, give); if (DANGEROUS.some((p) => give.permissions.has(p, false))) fail('Yetkili izni olan rol başvuruyla verilemez.'); }
        t.give = give?.id || null;
      }
      types[key] = t; save();
    }
    await i.editReply({ content: `**${types[key].name}** için bakacak rolleri seç:`, components: [roleMenu(`roles:${kind}:${key}`)] });
  }, P.Administrator);
}

slash('duyuru', 'Duyuru gönderir', (d) => {
  add(d, 'Channel', 'kanal', 'Kanal', true, textType);
  add(d, 'String', 'mesaj', 'Duyuru metni (yeni satır için \\n)', true, (o) => o.setMaxLength(3000));
  add(d, 'String', 'baslik', 'Başlık', false, (o) => o.setMaxLength(200));
  add(d, 'String', 'etiket', 'Herkesi etiketle', false, (o) => o.addChoices({ name: '@everyone', value: 'everyone' }, { name: '@here', value: 'here' }));
  add(d, 'Role', 'rol', 'Etiketlenecek rol', false);
}, async (i) => {
  need(i.member, P.ManageGuild);
  const tag = i.options.getString('etiket'), role = i.options.getRole('rol'), ch = i.options.getChannel('kanal');
  if ((tag || role) && !ch.permissionsFor(i.member).has(P.MentionEveryone)) fail('Etiket kullanmak için "Herkesi Etiketle" yetkin olmalı.');
  const content = [tag && `@${tag}`, role && `<@&${role.id}>`].filter(Boolean).join(' ');
  await ch.send({ content: content || undefined, allowedMentions: { parse: tag ? ['everyone'] : [], roles: role ? [role.id] : [] }, embeds: [embed(`📢 ${i.options.getString('baslik') || 'Duyuru'}`, i.options.getString('mesaj').replaceAll('\\n', '\n'), 0xfee75c)] });
  await log(i.guild, 'mod', '📢 Duyuru gönderildi', `<@${i.user.id}> → <#${ch.id}>`);
  await i.editReply('✅ Duyuru gönderildi.');
});

slash('uyarı', 'Uyarı sistemi', (d) => {
  sub(d, 'ekle', 'Uyarı ver', (s) => { add(s, 'User', 'kullanici', 'Kullanıcı'); add(s, 'String', 'isim', 'Uyarının adı', true, (o) => o.setMaxLength(80)); add(s, 'String', 'sebep', 'Sebep', false, (o) => o.setMaxLength(500)); });
  sub(d, 'sil', 'Numarayla uyarı sil', (s) => add(s, 'Integer', 'numara', 'Uyarı numarası', true, (o) => o.setMinValue(1)));
  sub(d, 'liste', 'Uyarıları göster', (s) => add(s, 'User', 'kullanici', 'Kullanıcı'));
}, async (i) => {
  need(i.member, P.ModerateMembers);
  const action = i.options.getSubcommand(), user = i.options.getUser('kullanici');
  if (action === 'sil') return i.editReply({ embeds: [await removeWarn(i.member, i.options.getInteger('numara'))] });
  if (action === 'liste') return i.editReply({ embeds: [listWarns(i.guildId, user)] });
  if (user.bot) fail('Botlara uyarı verilemez.');
  checkTarget(i.member, await i.guild.members.fetch(user.id).catch(() => null));
  await i.editReply({ embeds: [await addWarn(i.member, user, i.options.getString('isim'), i.options.getString('sebep') || 'Belirtilmedi')] });
});

slash('tamyasakla', 'Botun olduğu TÜM sunuculardan yasaklar', (d) => { add(d, 'String', 'hedef', 'ID, etiket veya kullanıcı adı'); add(d, 'String', 'sebep', 'Sebep', false, (o) => o.setMaxLength(300)); }, async (i) => {
  if (!canGlobalBan(i.user.id)) fail('Bu komutu yalnızca bot sahibi ve yetki verdiği kişiler kullanabilir.');
  const user = await resolveUser(i.options.getString('hedef'));
  if (canGlobalBan(user.id) || user.id === client.user.id) fail('Bu kullanıcı yasaklanamaz.');
  pendingBans.set(`${i.user.id}:${user.id}`, i.options.getString('sebep') || 'Belirtilmedi');
  await i.editReply({ embeds: [embed('⚠️ Onay', `**${user.username}** (\`${user.id}\`) botun olduğu **${client.guilds.cache.size}** sunucudan yasaklanacak.`, 0xed4245)], components: [row(btn(`gban:${user.id}`, 'Onayla ve Yasakla', ButtonStyle.Danger))] });
});
const pendingBans = new Map();
slash('tamyasakkaldır', 'Tam yasağı kaldırır', (d) => add(d, 'String', 'hedef', 'Kullanıcı ID'), async (i) => {
  if (!canGlobalBan(i.user.id)) fail('Yetkin yok.');
  const id = i.options.getString('hedef').match(/\d{17,20}/)?.[0] || fail('Kullanıcı ID yaz.');
  if (!data.bans[id]) fail('Bu kişi tam yasak listesinde değil.');
  delete data.bans[id]; save();
  let n = 0;
  for (const guild of client.guilds.cache.values()) await guild.bans.remove(id, `Tam yasak kaldırıldı: ${i.user.username}`).then(() => n++).catch(() => {});
  await i.editReply(`✅ Tam yasak kaldırıldı (${n} sunucu).`);
});
slash('tamyasakyetki', 'Tam yasak yetkisi ver/al (bot sahibi)', (d) => add(d, 'User', 'kullanici', 'Kullanıcı'), async (i) => {
  if (i.user.id !== OWNER_ID) fail('Bu komut yalnızca bot sahibine özel.');
  const id = i.options.getUser('kullanici').id, has = data.banYetki.includes(id);
  data.banYetki = has ? data.banYetki.filter((x) => x !== id) : [...data.banYetki, id]; save();
  await i.editReply(`✅ <@${id}> için yetki ${has ? 'alındı' : 'verildi'}.`);
});

/* ───── Ayrı uyarı log kanalı ───── */
slash('uyarılog', 'Uyarı loglarının gideceği ayrı kanalı seçer', (d) => add(d, 'Channel', 'kanal', 'Uyarı log kanalı', true, textType), async (i) => {
  need(i.member, P.Administrator, false);
  const ch = i.options.getChannel('kanal');
  if (!ch.permissionsFor(i.guild.members.me).has([P.ViewChannel, P.SendMessages, P.EmbedLinks])) fail('Botun o kanala yazma yetkisi yok.');
  guildData(i.guildId).logs.uyari = ch.id; save();
  await i.editReply(`✅ Uyarı logları artık <#${ch.id}> kanalına gidecek.`);
}, P.Administrator);

/* ───── Roblox profil ───── */
const robloxCache = new Map();
async function roblox(url, body) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000), ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    .catch(() => fail('Roblox’a ulaşılamadı, biraz sonra dene.'));
  if (res.status === 429) fail('Roblox istek sınırı doldu, bir dakika sonra dene.');
  if (!res.ok) fail(`Roblox hata döndürdü (${res.status}).`);
  return res.json();
}
async function robloxProfile(name) {
  const found = (await roblox('https://users.roblox.com/v1/usernames/users', { usernames: [name], excludeBannedUsers: false })).data?.[0] || fail('Bu isimde bir Roblox hesabı bulunamadı.');
  const id = found.id;
  const [user, groups, thumb] = await Promise.all([
    roblox(`https://users.roblox.com/v1/users/${id}`),
    roblox(`https://groups.roblox.com/v1/users/${id}/groups/roles`),
    roblox(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${id}&size=150x150&format=Png`).catch(() => null),
  ]);
  const profile = { id, user, image: thumb?.data?.[0]?.imageUrl || null, groups: (groups.data || []).sort((a, b) => b.role.rank - a.role.rank) };
  robloxCache.set(String(id), { at: Date.now(), profile });
  return profile;
}
function robloxPage({ id, user, image, groups }, page) {
  const size = 10, pages = Math.max(1, Math.ceil(groups.length / size)), p = Math.min(Math.max(page, 0), pages - 1);
  const created = new Date(user.created), days = Math.floor((Date.now() - created) / 86400000), unix = Math.floor(created / 1000);
  const list = groups.slice(p * size, (p + 1) * size).map((g, n) => `**${p * size + n + 1}.** [${g.group.name.replace(/[\[\]]/g, '')}](https://www.roblox.com/communities/${g.group.id})\n└ Rütbe: **${g.role.name}** (${g.role.rank})`).join('\n');
  const e = embed(`👤 ${user.displayName} (@${user.name})`, `**Gruplar (${groups.length}) · rütbeye göre**\n${list || 'Hiç grupta değil.'}`, 0xe2231a)
    .setURL(`https://www.roblox.com/users/${id}/profile`)
    .addFields({ name: '🆔 Roblox ID', value: String(id), inline: true }, { name: '📅 Hesap açılış', value: `<t:${unix}:D> (${days} gün)`, inline: true }, { name: '🚫 Roblox banı', value: user.isBanned ? 'Var' : 'Yok', inline: true })
    .setFooter({ text: `Sayfa ${p + 1}/${pages}` });
  if (image) e.setThumbnail(image);
  const nav = row(btn(`rbx:${id}:${p - 1}`, '◀', ButtonStyle.Secondary).setDisabled(p === 0), btn(`rbx:${id}:${p + 1}`, '▶', ButtonStyle.Secondary).setDisabled(p === pages - 1));
  return { embeds: [e], components: pages > 1 ? [nav] : [] };
}
slash('roblox', 'Roblox sorgulama', (d) => sub(d, 'profil', 'Hesap açılış tarihi, gruplar ve rütbeler', (s) => add(s, 'String', 'isim', 'Roblox kullanıcı adı', true, (o) => o.setMinLength(3).setMaxLength(20))), async (i) => {
  await i.editReply(robloxPage(await robloxProfile(i.options.getString('isim').trim()), 0));
});
commands.get('roblox').public = true;

/* ───── t! moderasyon ───── */
const mod = new Map();
const reasonOf = (args) => args.join(' ').slice(0, 400) || 'Belirtilmedi';
async function targetOf(m, args, mustBeMember = true) {
  const id = args.shift()?.match(/^(?:<@!?)?(\d{17,20})>?$/)?.[1] || fail('Kullanıcıyı etiketle veya ID yaz.');
  const member = await m.guild.members.fetch(id).catch(() => null);
  if (member) return { member, user: member.user };
  if (mustBeMember) fail('Üye bulunamadı.');
  return { member: null, user: await client.users.fetch(id).catch(() => fail('Kullanıcı bulunamadı.')) };
}
async function done(m, title, user, reason) {
  const text = `**Kullanıcı:** <@${user.id}> (\`${user.id}\`)\n**Yetkili:** <@${m.author.id}>\n**Sebep:** ${reason}`;
  await log(m.guild, 'mod', title, text, { color: 0xed4245 });
  await m.reply({ embeds: [embed(title, text, 0xed4245)] });
}
mod.set('ban', async (m, a) => { need(m.member, P.BanMembers, false); const t = await targetOf(m, a, false); if (t.user.id === m.author.id) fail('Kendini yasaklayamazsın.'); checkTarget(m.member, t.member); const r = reasonOf(a); await m.guild.members.ban(t.user.id, { reason: r }); await done(m, '🔨 Yasaklandı', t.user, r); });
mod.set('unban', async (m, a) => { need(m.member, P.BanMembers, false); const t = await targetOf(m, a, false); if (data.bans[t.user.id]) fail('Bu kişi tam yasaklı. /tamyasakkaldır gerekir.'); await m.guild.bans.remove(t.user.id).catch(() => fail('Bu kişi yasaklı değil.')); await done(m, '🔓 Yasak kaldırıldı', t.user, reasonOf(a)); });
mod.set('kick', async (m, a) => { need(m.member, P.KickMembers); const t = await targetOf(m, a); checkTarget(m.member, t.member); const r = reasonOf(a); await t.member.kick(r); await done(m, '👢 Atıldı', t.user, r); });
mod.set('mute', async (m, a) => { need(m.member, P.ModerateMembers); const t = await targetOf(m, a); checkTarget(m.member, t.member); const min = Number(a.shift()); if (!Number.isInteger(min) || min < 1 || min > 40320) fail('Kullanım: t!mute @kişi dakika sebep'); const r = reasonOf(a); await t.member.timeout(min * 60000, r); await done(m, `🔇 Susturuldu (${min} dk)`, t.user, r); });
mod.set('unmute', async (m, a) => { need(m.member, P.ModerateMembers); const t = await targetOf(m, a); checkTarget(m.member, t.member); await t.member.timeout(null); await done(m, '🔊 Susturma kaldırıldı', t.user, reasonOf(a)); });
mod.set('uyar', async (m, a) => { need(m.member, P.ModerateMembers); const t = await targetOf(m, a); if (t.user.bot) fail('Botlara uyarı verilemez.'); checkTarget(m.member, t.member); const [name, ...why] = a.join(' ').split('|').map((x) => x.trim()); if (!name) fail('Kullanım: t!uyar @kişi Uyarı Adı | sebep'); await m.reply({ embeds: [await addWarn(m.member, t.user, name.slice(0, 80), why.join(' ').slice(0, 500) || 'Belirtilmedi')] }); });
mod.set('uyarisil', async (m, a) => { need(m.member, P.ModerateMembers); await m.reply({ embeds: [await removeWarn(m.member, Number(a[0]?.replace('#', '')))] }); });
mod.set('uyarilar', async (m, a) => { need(m.member, P.ModerateMembers); const t = await targetOf(m, a, false); await m.reply({ embeds: [listWarns(m.guildId, t.user)] }); });
mod.set('sil', async (m, a) => { need(m.member, P.ManageMessages); const n = Number(a[0]); if (!Number.isInteger(n) || n < 1 || n > 99) fail('Kullanım: t!sil 1-99'); const gone = await m.channel.bulkDelete(n + 1, true); await log(m.guild, 'mod', '🧹 Toplu silme', `<@${m.author.id}> <#${m.channelId}> kanalında ${Math.max(gone.size - 1, 0)} mesaj sildi.`); const x = await m.channel.send(`🧹 ${Math.max(gone.size - 1, 0)} mesaj silindi.`); setTimeout(() => x.delete().catch(() => {}), 4000); });
for (const [name, value, title] of [['kilit', false, '🔒 Kanal kilitlendi'], ['ac', null, '🔓 Kanal açıldı']]) mod.set(name, async (m) => { need(m.member, P.ManageChannels); await m.channel.permissionOverwrites.edit(m.guild.roles.everyone, { SendMessages: value }); await log(m.guild, 'mod', title, `<#${m.channelId}> · <@${m.author.id}>`); await m.reply(title); });
mod.set('yavasmod', async (m, a) => { need(m.member, P.ManageChannels); const n = Number(a[0]); if (!Number.isInteger(n) || n < 0 || n > 21600) fail('Kullanım: t!yavasmod saniye'); await m.channel.setRateLimitPerUser(n); await m.reply('✅ Yavaş mod ayarlandı.'); });
for (const [name, method, word] of [['rolver', 'add', 'verildi'], ['rolal', 'remove', 'alındı']]) mod.set(name, async (m, a) => {
  need(m.member, P.ManageRoles, false);
  const t = await targetOf(m, a), id = a[0]?.match(/\d{17,20}/)?.[0];
  const role = m.guild.roles.cache.get(id) || fail(`Kullanım: t!${name} @kişi @rol`);
  checkRole(m.member, role); if (t.user.id !== m.author.id) checkTarget(m.member, t.member);
  await t.member.roles[method](role); await m.reply(`✅ <@${t.user.id}> için ${role.name} rolü ${word}.`);
});
mod.set('isim', async (m, a) => { need(m.member, P.ManageNicknames); const t = await targetOf(m, a); checkTarget(m.member, t.member); const n = a.join(' ').slice(0, 32) || null; await t.member.setNickname(n); await m.reply('✅ İsim güncellendi.'); });
for (const [name, adding] of [['ekle', true], ['cikar', false]]) mod.set(name, async (m, a) => {
  const g = guildData(m.guildId), ticket = g.open[m.channelId] || fail('Bu komut ticket kanalında kullanılır.');
  if (!handles(m.member, g.tickets[ticket.type])) fail('Yetkin yok.');
  const t = await targetOf(m, a);
  if (!adding && t.user.id === ticket.u) fail('Ticket sahibi çıkarılamaz.');
  if (adding) await m.channel.permissionOverwrites.edit(t.user.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true });
  else await m.channel.permissionOverwrites.delete(t.user.id);
  await m.reply(`✅ <@${t.user.id}> ${adding ? 'eklendi' : 'çıkarıldı'}.`);
});
mod.set('yardim', (m) => m.reply({ embeds: [helpEmbed()] }));
mod.set('yardım', mod.get('yardim'));

/* ───── Etkileşimler ───── */
async function component(i) {
  const [kind, a, b, c] = i.customId.split(':');
  if (kind === 'ticket') return a === 'open' ? openTicket(i, i.values[0]) : ticketButton(i, a);
  if (kind === 'basvuru') {
    if (a === 'open') return openApp(i, i.values[0]);
    if (a === 'form') return submitApp(i, b);
    return decideApp(i, a === 'ok', b, c);
  }
  if (kind === 'roles') {
    need(i.member, P.Administrator, false);
    const g = guildData(i.guildId), ids = i.values.filter((r) => r !== i.guildId);
    if (a === 'staff') g.staff = ids;
    else {
      const t = (a === 'ticket' ? g.tickets : g.apps)[b] || fail('Bu tür artık yok.');
      t.roles = ids;
    }
    save();
    return i.update({ content: `✅ Kaydedildi: ${roleList(ids)}`, components: [] });
  }
  if (kind === 'sec') {
    need(i.member, P.Administrator, false);
    const g = guildData(i.guildId);
    if (!Object.hasOwn(SEC, a)) return;
    g.sec[a] = !g.sec[a]; save();
    await i.update(secPanel(i.guildId));
    return log(i.guild, 'guvenlik', '🛡️ Güvenlik ayarı', `<@${i.user.id}>: ${SEC[a]} ${g.sec[a] ? 'açıldı' : 'kapatıldı'}`);
  }
  if (kind === 'rbx') {
    await i.deferUpdate();
    const hit = robloxCache.get(a);
    if (!hit || Date.now() - hit.at > 900000) fail('Süre doldu, /roblox profil komutunu tekrar yaz.');
    return i.editReply(robloxPage(hit.profile, Number(b)));
  }
  if (kind === 'gban') {
    const key = `${i.user.id}:${a}`, reason = pendingBans.get(key);
    if (!canGlobalBan(i.user.id) || !reason) fail('Onayın süresi dolmuş, komutu tekrar yaz.');
    pendingBans.delete(key);
    await i.deferUpdate();
    data.bans[a] = { reason, by: i.user.id, at: Date.now() }; save();
    const { ok, bad } = await globalBan(a, reason);
    const text = `**Kullanıcı:** <@${a}> (\`${a}\`)\n**Yetkili:** <@${i.user.id}>\n**Sebep:** ${reason}\n**Yasaklandı:** ${ok.length} sunucu\n**Başarısız:** ${bad.length ? bad.join(', ') : 'yok'}`;
    for (const guild of client.guilds.cache.values()) await log(guild, 'mod', '🌍 Tam yasak', text, { color: 0xed4245 });
    return i.editReply({ embeds: [embed('🌍 Tam yasak uygulandı', text, 0xed4245)], components: [] });
  }
}
client.on(Events.InteractionCreate, async (i) => {
  if (!i.inCachedGuild()) return;
  try {
    if (!ready) fail('Bot henüz hazır değil, birkaç saniye sonra dene.');
    if (i.isChatInputCommand()) {
      const cmd = commands.get(i.commandName);
      if (!cmd) return;
      await i.deferReply(cmd.public ? {} : { flags: E });
      await cmd.run(i);
    } else if (i.isMessageComponent() || i.isModalSubmit()) await component(i);
  } catch (err) {
    if (!(err instanceof Uyari)) console.error('Etkileşim:', err);
    const content = err instanceof Uyari ? `⚠️ ${err.message}` : err.code === 50013 ? '⚠️ Botun yetkisi yetmiyor. Rolünü yukarı taşı ve izinlerini kontrol et.' : '❌ Beklenmeyen bir hata oluştu.';
    await (i.deferred || i.replied ? i.followUp({ content, flags: E }) : i.reply({ content, flags: E })).catch(console.error);
  }
});

/* ───── Mesaj koruması ve t! ───── */
const INVITE = /(discord\.(gg|io|me)|discord(app)?\.com\/invite)\/[\w-]+/i;
const LINK = /(https?:\/\/|www\.)\S+/i;
const SWEARS = ['amk', 'amq', 'aq', 'sik', 'sikik', 'oç', 'piç', 'göt', 'ibne', 'gavat', 'kahpe', 'yarak'];
const STEMS = ['orospu', 'siktir', 'sikey', 'siker', 'yarrak', 'amcık', 'amına', 'amina', 'pezevenk', 'yavşak', 'yavsak'];
const hasSwear = (t) => t.toLocaleLowerCase('tr').replace(/(\p{L})\1{2,}/gu, '$1').split(/[^\p{L}]+/u).some((w) => SWEARS.includes(w) || STEMS.some((s) => w.startsWith(s)));
const isCaps = (t) => { const l = t.match(/\p{L}/gu) || []; return l.length >= 12 && l.filter((h) => h !== h.toLocaleLowerCase('tr')).length / l.length > 0.7; };
const spam = new Map();
async function guard(m, edited) {
  const g = guildData(m.guildId), s = g.sec;
  if (isStaff(m.member) || m.member.permissions.has(P.ManageMessages) || g.white.includes(m.author.id) || g.open[m.channelId]) return false;
  let why = null;
  if (s.davet && INVITE.test(m.content)) why = 'davet bağlantısı';
  else if (s.link && LINK.test(m.content)) why = 'bağlantı';
  else if (s.kufur && hasSwear(m.content)) why = 'küfür';
  else if (s.caps && isCaps(m.content)) why = 'aşırı büyük harf';
  else if (s.etiket && m.mentions.users.size + m.mentions.roles.size >= 5) why = 'toplu etiketleme';
  else if (s.spam && !edited) {
    const key = `${m.guildId}:${m.author.id}`, t = Date.now();
    const list = (spam.get(key) || []).filter((x) => t - x < 6000);
    list.push(t); spam.set(key, list);
    if (list.length >= 6) { why = 'spam'; spam.delete(key); await m.member.timeout(300000, 'Anti-spam').catch(() => {}); }
  }
  if (!why) return false;
  await m.delete().catch(() => {});
  const x = await m.channel.send(`⚠️ <@${m.author.id}>, ${why} yasak.`).catch(() => null);
  if (x) setTimeout(() => x.delete().catch(() => {}), 5000);
  await log(m.guild, 'guvenlik', '🛡️ Engellendi', `<@${m.author.id}> · ${why} · <#${m.channelId}>\n${m.content.slice(0, 1000)}`, { color: 0xed4245 });
  return true;
}
client.on(Events.MessageCreate, async (m) => {
  if (!ready || !m.inGuild() || m.author.bot || !m.member) return;
  try {
    if (await guard(m, false)) return;
    if (!m.content.toLowerCase().startsWith(PREFIX)) return;
    const args = m.content.slice(PREFIX.length).trim().split(/\s+/);
    const run = mod.get((args.shift() || '').toLocaleLowerCase('tr'));
    if (run) await run(m, args);
  } catch (err) {
    if (!(err instanceof Uyari)) console.error('t!:', err);
    await m.reply(err instanceof Uyari ? `⚠️ ${err.message}` : '❌ İşlem yapılamadı. Botun izinlerini ve rol sırasını kontrol et.').catch(() => {});
  }
});

/* ───── Loglar ───── */
const clip = (t) => (t ? t.slice(0, 1500) : '(içerik yok veya bot açılmadan önce yazılmış)');
client.on(Events.MessageDelete, async (m) => {
  if (!ready || !m.guild || m.author?.bot) return;
  await log(m.guild, 'mesaj', '🗑️ Mesaj silindi', `**Yazan:** ${m.author ? `<@${m.author.id}>` : 'bilinmiyor'}\n**Kanal:** <#${m.channelId}>\n**İçerik:** ${clip(m.content)}\n${m.attachments?.map((a) => a.url).join('\n') || ''}`, { color: 0xed4245 });
});
client.on(Events.MessageBulkDelete, async (msgs, channel) => {
  if (!ready) return;
  const text = [...msgs.values()].reverse().map((m) => `${m.author?.username ?? '?'}: ${m.content ?? ''}`).join('\n');
  await log(channel.guild, 'mesaj', '🧹 Toplu mesaj silindi', `<#${channel.id}> · ${msgs.size} mesaj`, { files: [new AttachmentBuilder(Buffer.from(text || 'Boş'), { name: 'silinenler.txt' })] });
});
client.on(Events.MessageUpdate, async (old, m) => {
  if (!ready || !m.guild || m.partial || m.author.bot || old.content === m.content) return;
  if (m.member && await guard(m, true)) return;
  await log(m.guild, 'mesaj', '✏️ Mesaj düzenlendi', `**Yazan:** <@${m.author.id}>\n**Kanal:** <#${m.channelId}> · [git](${m.url})\n**Eski:** ${clip(old.content)}\n**Yeni:** ${clip(m.content)}`, { color: 0xfee75c });
});
client.on(Events.VoiceStateUpdate, async (old, cur) => {
  if (!ready || old.channelId === cur.channelId) return;
  const text = !old.channelId ? `<#${cur.channelId}> kanalına katıldı` : !cur.channelId ? `<#${old.channelId}> kanalından ayrıldı` : `<#${old.channelId}> → <#${cur.channelId}>`;
  await log(cur.guild, 'ses', '🔊 Ses', `<@${cur.id}> ${text}`);
});

// Denetim kaydı: kim yaptı bilgisiyle kanal, rol, yasak, emoji, davet, webhook vb.
const AUDIT = {
  [A.ChannelCreate]: ['kanal', '➕ Kanal oluşturuldu'], [A.ChannelUpdate]: ['kanal', '✏️ Kanal güncellendi'], [A.ChannelDelete]: ['kanal', '🗑️ Kanal silindi'],
  [A.ChannelOverwriteCreate]: ['kanal', '🔐 Kanal izni eklendi'], [A.ChannelOverwriteUpdate]: ['kanal', '🔐 Kanal izni değişti'], [A.ChannelOverwriteDelete]: ['kanal', '🔐 Kanal izni silindi'],
  [A.ThreadCreate]: ['kanal', '🧵 Alt başlık açıldı'], [A.ThreadDelete]: ['kanal', '🧵 Alt başlık silindi'],
  [A.RoleCreate]: ['rol', '➕ Rol oluşturuldu'], [A.RoleUpdate]: ['rol', '✏️ Rol güncellendi'], [A.RoleDelete]: ['rol', '🗑️ Rol silindi'], [A.MemberRoleUpdate]: ['rol', '🎭 Üyenin rolü değişti'],
  [A.MemberUpdate]: ['uye', '✏️ Üye güncellendi'], [A.MemberKick]: ['mod', '👢 Üye atıldı'], [A.MemberBanAdd]: ['mod', '🔨 Üye yasaklandı'], [A.MemberBanRemove]: ['mod', '🔓 Yasak kaldırıldı'],
  [A.MemberMove]: ['ses', '↔️ Üye taşındı'], [A.MemberDisconnect]: ['ses', '📴 Sesten atıldı'], [A.MessageDelete]: ['mesaj', '🗑️ Yetkili mesaj sildi'], [A.MessagePin]: ['mesaj', '📌 Mesaj sabitlendi'], [A.MessageUnpin]: ['mesaj', '📌 Sabit kaldırıldı'],
  [A.GuildUpdate]: ['sunucu', '⚙️ Sunucu güncellendi'], [A.EmojiCreate]: ['sunucu', '😀 Emoji eklendi'], [A.EmojiDelete]: ['sunucu', '😶 Emoji silindi'], [A.StickerCreate]: ['sunucu', '🏷️ Çıkartma eklendi'], [A.StickerDelete]: ['sunucu', '🏷️ Çıkartma silindi'],
  [A.InviteCreate]: ['sunucu', '🔗 Davet oluşturuldu'], [A.InviteDelete]: ['sunucu', '🔗 Davet silindi'], [A.WebhookCreate]: ['guvenlik', '🪝 Webhook oluşturuldu'], [A.WebhookDelete]: ['guvenlik', '🪝 Webhook silindi'], [A.BotAdd]: ['guvenlik', '🤖 Bot eklendi'],
};
const nuke = new Map();
const DESTRUCTIVE = [A.ChannelDelete, A.ChannelCreate, A.RoleDelete, A.MemberBanAdd, A.MemberKick, A.WebhookCreate];
async function protect(entry, guild) {
  const g = guildData(guild.id), who = entry.executorId;
  if (!who || [client.user.id, guild.ownerId, OWNER_ID].includes(who) || g.white.includes(who)) return;
  if (entry.action === A.BotAdd && g.sec.bot) {
    await guild.members.kick(entry.targetId, 'İzinsiz bot').catch(() => {});
    return log(guild, 'guvenlik', '🚨 İzinsiz bot atıldı', `Ekleyen: <@${who}> · Bot: <@${entry.targetId}>\nBot eklemek için sunucu sahibi ya da beyaz listedeki biri eklemeli.`, { color: 0xed4245 });
  }
  if (!g.sec.nuke || !DESTRUCTIVE.includes(entry.action)) return;
  const key = `${guild.id}:${who}`, t = Date.now();
  const list = (nuke.get(key) || []).filter((x) => t - x < 30000);
  list.push(t); nuke.set(key, list);
  if (list.length < 4) return;
  const m = await guild.members.fetch(who).catch(() => null);
  if (!m) return;
  const roles = m.roles.cache.filter((r) => r.editable && !r.managed && DANGEROUS.some((p) => r.permissions.has(p, false)));
  if (roles.size) await m.roles.remove(roles, 'Anti-nuke').catch(() => {});
  await log(guild, 'guvenlik', '🚨 ANTI-NUKE', `<@${who}> 30 saniyede ${list.length} riskli işlem yaptı. Alınan yetkili rol: ${roles.size}`, { color: 0xed4245 });
}
client.on(Events.GuildAuditLogEntryCreate, async (entry, guild) => {
  if (!ready) return;
  await protect(entry, guild).catch(console.error);
  const info = AUDIT[entry.action];
  if (!info || (entry.executorId === client.user.id && entry.targetType === 'Message')) return;
  const target = { User: `<@${entry.targetId}>`, Channel: `<#${entry.targetId}>`, Role: `<@&${entry.targetId}>` }[entry.targetType] || `\`${entry.targetId ?? '-'}\``;
  const name = entry.target?.name ? ` (${entry.target.name})` : '';
  const show = (v) => (Array.isArray(v) ? v.map((x) => x.name ?? x.id).join(', ') : typeof v === 'object' && v ? JSON.stringify(v) : String(v ?? '-')).slice(0, 150);
  const changes = entry.changes.slice(0, 10).map((c) => (c.key === '$add' ? `➕ Verilen rol: ${show(c.new)}` : c.key === '$remove' ? `➖ Alınan rol: ${show(c.new)}` : `• ${c.key}: ${show(c.old)} → ${show(c.new)}`)).join('\n');
  await log(guild, info[0], info[1], `**Yapan:** <@${entry.executorId}>\n**Hedef:** ${target}${name}\n${changes}${entry.reason ? `\n**Sebep:** ${entry.reason}` : ''}`);
});

/* ───── Üye giriş/çıkış, raid, tam yasak ───── */
const raids = new Map();
client.on(Events.GuildMemberAdd, async (m) => {
  if (!ready) return;
  if (data.bans[m.id]) return void await m.ban({ reason: `Tam yasak: ${data.bans[m.id].reason}` }).catch(console.error);
  const g = guildData(m.guild.id);
  await log(m.guild, 'uye', '📥 Üye katıldı', `<@${m.id}> (${m.user.username} · \`${m.id}\`)\nHesap: <t:${Math.floor(m.user.createdTimestamp / 1000)}:R>`, { color: 0x57f287 });
  if (m.user.bot) return;
  if (g.sec.hesap && Date.now() - m.user.createdTimestamp < 7 * 86400000) {
    await m.kick('Yeni hesap').catch(console.error);
    return log(m.guild, 'guvenlik', '🛡️ Yeni hesap atıldı', `<@${m.id}>`);
  }
  if (!g.sec.raid) return;
  const t = Date.now(), r = raids.get(m.guild.id) || { joins: [], until: 0 };
  r.joins = [...r.joins.filter((x) => t - x < 10000), t];
  if (r.joins.length >= 8) {
    if (r.until < t) await log(m.guild, 'guvenlik', '🚨 RAID', '10 saniyede 8+ katılım. 10 dakika boyunca yeni gelenler susturulacak.', { color: 0xed4245 });
    r.until = t + 600000;
  }
  raids.set(m.guild.id, r);
  if (r.until > t) await m.timeout(600000, 'Anti-raid').catch(console.error);
});
client.on(Events.GuildMemberRemove, async (m) => {
  if (!ready) return;
  await log(m.guild, 'uye', '📤 Üye ayrıldı', `<@${m.id}> (${m.user?.username ?? '?'} · \`${m.id}\`)`, { color: 0xed4245 });
});
client.on(Events.GuildCreate, async (guild) => {
  if (!ready) return;
  for (const [id, ban] of Object.entries(data.bans)) await guild.bans.create(id, { reason: `Tam yasak: ${ban.reason}` }).catch(() => {});
});

/* ───── Başlatma ───── */
client.once(Events.ClientReady, async () => {
  console.log(`Giriş yapıldı: ${client.user.tag}`);
  client.user.setActivity({ name: 'durum', state: '👮 t!yardım | /yardım', type: ActivityType.Custom });
  // Veri okunamazsa boş veriyle üstüne yazmamak için tekrar dene
  for (let attempt = 1; ; attempt++) {
    try { await loadData(); break; }
    catch (err) { console.error(`Veri yüklenemedi (deneme ${attempt}):`, err.message); await new Promise((r) => setTimeout(r, Math.min(attempt * 5000, 60000))); }
  }
  try { await client.application.commands.set([...commands.values()].map((c) => c.data.toJSON())); console.log('Komutlar kaydedildi.'); }
  catch (err) { console.error('Komut kaydı:', err); }
  ready = true;
});
client.on(Events.Error, (e) => console.error('Discord:', e));
process.on('unhandledRejection', (e) => console.error('Yakalanmamış hata:', e));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => {
  clearTimeout(saveTimer);
  await saving.then(writeData);
  await client.destroy();
  process.exit(0);
});
if (require.main === module) {
  if (!TOKEN) { console.error('DISCORD_TOKEN ortam değişkeni gerekli.'); process.exit(1); }
  server.listen(process.env.PORT || 10000, '0.0.0.0');
  client.login(TOKEN).catch((e) => { console.error('Giriş başarısız:', e.message); process.exit(1); });
}
module.exports = { client, commands, mod, guildData, addWarn, removeWarn, listWarns, panel, secPanel, hasSwear, helpEmbed, globalBan, robloxProfile, robloxPage };
