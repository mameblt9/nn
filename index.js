'use strict';
const http = require('node:http');
const {
  Client, GatewayIntentBits: I, Partials, SlashCommandBuilder, PermissionFlagsBits: P, EmbedBuilder,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags, AuditLogEvent,
  InteractionContextType, AttachmentBuilder, Events, ActivityType, ModalBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const voice = require('@discordjs/voice');
const prism = require('prism-media');
const { Readable } = require('node:stream');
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
    col('applications').createIndex({ g: 1, u: 1 }),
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

/* ───────────── Dil (Türkçe / English) ───────────── */
const EN = [
  ["Bu parça çalınamadı. Ayrıntı Render loglarında.", "This track could not be played. See the Render logs."],
  ["🗑️ Komut Sil", "🗑️ Delete Command"],
  ["👑 Para Ver", "👑 Add Money"], ["🦹 Soygun", "🦹 Robbery"], ["🎛️ Yönetim Paneli", "🎛️ Control Panel"], ["Açmak veya kapatmak için butona bas. Yeşil = açık.", "Press a button to toggle. Green = on."],
  ["Bu komut yalnızca bot sahibine özel.", "Only the bot owner can use this."], ["✅ {} kullanıcısına {} 🪙 verildi.", "✅ Gave {1} 🪙 to {0}."], ["✅ {} kişiye {} 🪙 verildi.", "✅ Gave {1} 🪙 to {0} members."],
  ["Bu kişiyi soyamazsın.", "You cannot rob this user."], ["Cüzdanında çalmaya değecek para yok (en az 100).", "Not enough in their wallet (min 100)."], ["Saatte bir soygun yapabilirsin.", "You can rob once per hour."], ["Parayı çoktan bankaya kaçırdı!", "They already banked it!"],
  ["💰 {} cüzdanından {} 🪙 çaldın! Bankaya yatırılan para çalınamaz.", "💰 You stole {1} 🪙 from {0}! Banked money is safe."], ["🚓 Yakalandın! {} 🪙 ceza ödedin.", "🚓 Caught! You paid a {} 🪙 fine."],
  ["🖥️ Sunucular", "🖥️ Servers"], ["⏱️ Çalışma süresi", "⏱️ Uptime"], ["✉️ Davet", "✉️ Invite"],
  ["Sen: {} | Ben: {} — Berabere!", "You: {0} | Me: {1} — Draw!"], ["Sen: {} | Ben: {} — Kazandın!", "You: {0} | Me: {1} — You win!"], ["Sen: {} | Ben: {} — Kaybettin!", "You: {0} | Me: {1} — You lose!"],
  ["🪙 Yazı", "🪙 Heads"], ["🪙 Tura", "🪙 Tails"], ["🪨 Taş", "🪨 Rock"], ["📄 Kağıt", "📄 Paper"], ["✂️ Makas", "✂️ Scissors"],
  ["✨ İşlem", "✨ Done"],
  ["⚠️ Olmadı", "⚠️ Oops"],
  ["🎲 Zar", "🎲 Dice"],
  ["🪙 Yazı Tura", "🪙 Coin Flip"],
  ["🎱 Sihirli 8 Top", "🎱 Magic 8 Ball"],
  ["😂 Şaka", "😂 Joke"],
  ["✂️ Taş Kağıt Makas", "✂️ Rock Paper Scissors"],
  ["🤔 Seçim", "🤔 Choice"],
  ["💘 Aşk Ölçer", "💘 Love Meter"],
  ["🔞 Doğruluk mu Cesaret mi", "🔞 Truth or Dare"],
  ["🎁 Günlük Ödül", "🎁 Daily Reward"],
  ["💼 Mesai", "💼 Work"],
  ["🏦 Banka", "🏦 Bank"],
  ["💸 Transfer", "💸 Transfer"],
  ["🛒 Market", "🛒 Shop"],
  ["⭐ İtibar", "⭐ Reputation"],
  ["🎵 Müzik", "🎵 Music"],
  ["⏰ Hatırlatıcı", "⏰ Reminder"],
  ["🎣 Balık Tutma", "🎣 Fishing"],
  ["⛏️ Maden", "⛏️ Mining"],
  ["🏹 Define Avı", "🏹 Treasure Hunt"],
  ["🥺 Dilenme", "🥺 Begging"],
  ["📅 Haftalık Ödül", "📅 Weekly Reward"],
  ["📜 Güzel Söz", "📜 Quote"],
  ["🧠 İlginç Bilgi", "🧠 Fun Fact"],
  ["💡 Tavsiye", "💡 Advice"],
  ["🌸 İltifat", "🌸 Compliment"],
  ["🔮 Fal", "🔮 Fortune"],
  ["🔥 Motivasyon", "🔥 Motivation"],
  ["❓ Bilmece", "❓ Riddle"],
  ["⚖️ Hangisi", "⚖️ Would You Rather"],
  ["🤗 Sarılma", "🤗 Hug"],
  ["👋 Tokat", "👋 Slap"],
  ["🙏 Çak Bir Beşlik", "🙏 High Five"],
  ["👉 Dürtme", "👉 Poke"],
  ["👏 Alkış", "👏 Applause"],
  ["👋 Selam", "👋 Hello"],
  ["🍵 Çay", "🍵 Tea"],
  ["☕ Kahve", "☕ Coffee"],
  ["🍀 Şans Ölçer", "🍀 Luck Meter"],
  ["😎 Havalılık Ölçer", "😎 Cool Meter"],
  ["⚡ Enerji Ölçer", "⚡ Energy Meter"],
  ["🔄 Ters Yazı", "🔄 Reversed Text"],
  ["🔠 Büyük Harf", "🔠 Uppercase"],
  ["🔡 Küçük Harf", "🔡 Lowercase"],
  ["↔️ Aralıklı Yazı", "↔️ Spaced Text"],
  ["🔤 Emoji Yazı", "🔤 Emoji Text"],
  ["🔢 Sayaç", "🔢 Counter"],
  ["🧮 Hesap Makinesi", "🧮 Calculator"],
  ["⚔️ Düello", "⚔️ Duel"],
  ["👥 Üye Sayısı", "👥 Member Count"],
  ["🎭 Roller", "🎭 Roles"],
  ["🤖 Bot Bilgisi", "🤖 Bot Info"],
  ["🔗 Davet", "🔗 Invite"],
  ["🕒 Saat", "🕒 Time"],
  ["🔢 Sayı Tahmin", "🔢 Guess the Number"],
  ["#️⃣ Kanal Bilgisi", "#️⃣ Channel Info"],
  ["🖼️ Sunucu Resmi", "🖼️ Server Icon"],
  ["🚫 Spam Engel", "🚫 Anti-Spam"],
  ["🔗 Link Engel", "🔗 Anti-Link"],
  ["✉️ Davet Engel", "✉️ Anti-Invite"],
  ["🔠 Caps Engel", "🔠 Anti-Caps"],
  ["😶 Emoji Engel", "😶 Anti-Emoji"],
  ["🤬 Küfür Engel", "🤬 Profanity Filter"],
  ["🔒 Güvenlik Paneli", "🔒 Security Panel"],
  ["📖 Yardım Menüsü", "📖 Help Menu"],
  ["⚙️ Ayarlar", "⚙️ Settings"],
  ["🛡️ Yetkili rolleri", "🛡️ Staff roles"],
  ["🎶 Kuyruk", "🎶 Queue"],
  ["🏆 İlk 10", "🏆 Top 10"],
  ["🎒 Envanter", "🎒 Inventory"],
  ["🧩 Özel komutlar", "🧩 Custom commands"],
  ["Tepki rolleri", "Reaction roles"],
  ["🎫 Destek", "🎫 Support"],
  ["💡 Öneri", "💡 Suggestion"],
  ["🛡️ Koruma", "🛡️ Protection"],
  ["👋 Tekrar hoş geldin", "👋 Welcome back"],
  ["🎉 Seviye Atladın!", "🎉 Level Up!"],
  ["👋 Hoş Geldin!", "👋 Welcome!"],
  ["🚪 Güle Güle", "🚪 Goodbye"],
  ["📢 Duyuru", "📢 Announcement"],
  ["📝 Başvuru", "📝 Application"],
  ["📝 Yeni Başvuru", "📝 New Application"],
  ["Ticket Aç", "Open Ticket"],
  ["Kapat", "Close"],
  ["🎉 Katıl / Ayrıl", "🎉 Join / Leave"],
  ["Başvur", "Apply"],
  ["Kabul Et", "Accept"],
  ["Reddet", "Reject"],
  ["💰 {} · Bakiye", "💰 {} · Balance"],
  ["👛 Cüzdan", "👛 Wallet"],
  ["🏦 Banka", "🏦 Bank"],
  ["💎 Toplam", "💎 Total"],
  ["⚠️ {} uyarıları", "⚠️ Warnings of {}"],
  ["🎫 Ticket", "🎫 Ticket"],
  ["Bot henüz hazır değil.", "The bot is not ready yet."],
  ["Bu işlem için yetkin yok.", "You do not have permission for this."],
  ["Bunu kendine uygulayamazsın.", "You cannot do this to yourself."],
  ["Bu kullanıcıya işlem yapılamaz.", "This user cannot be targeted."],
  ["Hedefin rolü seninkine eşit veya daha yüksek.", "The target's role is equal to or higher than yours."],
  ["Botun rolü hedefin rolünden yüksek olmalı.", "The bot's role must be above the target's role."],
  ["Bu rol dağıtılamaz.", "This role cannot be assigned."],
  ["Yönetici/moderasyon yetkisi olan roller otomatik dağıtılamaz.", "Roles with admin or moderation permissions cannot be assigned."],
  ["Botun rolü bu rolün üstünde olmalı.", "The bot's role must be above this role."],
  ["Kendi rolüne eşit/üst bir rolü ayarlayamazsın.", "You cannot use a role equal to or above your own."],
  ["Kendini yasaklayamazsın.", "You cannot ban yourself."],
  ["Geçersiz ID.", "Invalid ID."],
  ["Bu kullanıcı yasaklı değil veya işlem yapılamadı.", "This user is not banned or the action failed."],
  ["Üye bulunamadı.", "Member not found."],
  ["Kullanıcı bulunamadı.", "User not found."],
  ["Bu numarada uyarı yok.", "There is no warning with that number."],
  ["Değiştirilecek bir seçenek belirtmedin.", "You did not choose anything to change."],
  ["@everyone yetkili yapılamaz.", "@everyone cannot be staff."],
  ["Önce /ayar ticket kullan.", "Use /ayar ticket first."],
  ["Ticket sistemi ayarlanmamış.", "The ticket system is not set up."],
  ["Zaten açık ticketin var: {}", "You already have an open ticket: {}"],
  ["Ticketin zaten oluşturuluyor.", "Your ticket is already being created."],
  ["Bu kanal bir ticket değil.", "This channel is not a ticket."],
  ["Bu ticketi kapatamazsın.", "You cannot close this ticket."],
  ["Çekiliş bulunamadı.", "Giveaway not found."],
  ["Çekiliş henüz bitmedi.", "The giveaway has not ended yet."],
  ["Çekiliş zaten bitmiş.", "The giveaway has already ended."],
  ["Bu çekiliş sona erdi.", "This giveaway has ended."],
  ["Tekrar deneme: {}", "Try again {}"],
  ["Yetersiz bakiye.", "Not enough coins."],
  ["Geçersiz alıcı.", "Invalid recipient."],
  ["Ürün zaten var veya market dolu (25).", "Item exists or the shop is full (25)."],
  ["Ürün yok.", "No such item."],
  ["Yetersiz bakiye ya da ürüne zaten sahipsin.", "Not enough coins or you already own it."],
  ["Rol verilemedi, paran iade edildi.", "Could not give the role; you were refunded."],
  ["En az iki seçenek yaz.", "Write at least two options."],
  ["Mesaj bu kanalda bulunamadı.", "Message not found in this channel."],
  ["Bu emoji kullanılamıyor.", "This emoji cannot be used."],
  ["2-10 seçenek, her biri en fazla 55 karakter olmalı.", "Use 2-10 options of at most 55 characters each."],
  ["Bu kanalda anket açma yetkin yok.", "You cannot create polls in this channel."],
  ["Öneri kanalı ayarlanmamış (/ayar oneri).", "No suggestion channel set (/ayar oneri)."],
  ["Öneri kanalına mesaj gönderemiyorum.", "I cannot post in the suggestion channel."],
  ["Öneri bulunamadı.", "Suggestion not found."],
  ["18+ modülü kapalı. Yönetici: /ayar moduller nsfw:True", "The 18+ module is off. Admin: /ayar moduller nsfw:True"],
  ["Bu komut yalnızca yaş kısıtlı (18+) kanallarda çalışır.", "This command only works in age-restricted (18+) channels."],
  ["Önce bir ses kanalına katıl.", "Join a voice channel first."],
  ["Başka bir ses kanalındayım.", "I am in another voice channel."],
  ["O kanala bağlanma/konuşma yetkim yok.", "I cannot connect or speak in that channel."],
  ["Ses bağlantısı kurulamadı (barındırma UDP trafiğini engelliyor olabilir).", "Voice connection failed (the host may block UDP)."],
  ["En fazla 25 MB boyutunda bir ses dosyası yükle.", "Upload an audio file up to 25 MB."],
  ["Audius yanıt vermedi ({}).", "Audius did not respond ({})."],
  ["Sonuç bulunamadı.", "No results."],
  ["Kuyruk dolu.", "The queue is full."],
  ["Şu an müzik çalmıyor.", "Nothing is playing."],
  ["Benimle aynı ses kanalında olmalısın.", "You must be in my voice channel."],
  ["Kendine veya bota puan veremezsin.", "You cannot give points to yourself or a bot."],
  ["Bugünkü itibar puanını zaten verdin.", "You already gave reputation today."],
  ["En fazla 10 bekleyen hatırlatıcın olabilir.", "You can have at most 10 pending reminders."],
  ["Sunucunun ikonu yok.", "The server has no icon."],
  ["Örnek kullanım: N!hesapla 12 * 4", "Example: N!calc 12 * 4"],
  ["Sıfıra bölünemez.", "Cannot divide by zero."],
  ["Kendinle düello yapamazsın.", "You cannot duel yourself."],
  ["Böyle bir özel komut yok.", "No such custom command."],
  ["Ad yalnızca harf, rakam ve tire içerebilir (boşluksuz).", "The name may only contain letters, numbers and dashes."],
  ["Bu ad zaten kullanılıyor.", "That name is already taken."],
  ["En fazla 25 özel komut olabilir.", "At most 25 custom commands."],
  ["Tek bir kelime yaz. Örnek: N!kufurengel ekle kelime", "Write a single word. Example: N!kufurengel ekle word"],
  ["En fazla 200 kelime eklenebilir.", "At most 200 words."],
  ["Kullanım: {}", "Usage: {}"],
  ["{} şunlardan biri olmalı: {}", "{0} must be one of: {1}"],
  ["{}: {}-{} arası bir tam sayı yaz.", "{0}: write a whole number from {1} to {2}."],
  ["{} en fazla {} karakter olabilir.", "{0} can be at most {1} characters."],
  ["Botun bu işlem için yetkisi yok.", "The bot lacks permission for this."],
  ["Beklenmeyen bir hata oluştu.", "An unexpected error occurred."],
  ["Komut çalıştırılamadı.", "The command failed."],
  ["Bahis bir sayı ya da hepsi olmalı.", "The bet must be a number or all."],
  ["En fazla 250000 bahis yapabilirsin.", "The maximum bet is 250000."],
  ["Başvuru sistemi ayarlanmamış.", "Applications are not set up."],
  ["Zaten bekleyen bir başvurun var.", "You already have a pending application."],
  ["Sorular en fazla 45 karakter ve 5 adet olmalı.", "Up to 5 questions of at most 45 characters."],
  ["Bu başvuru zaten sonuçlanmış.", "This application was already handled."],
  ["✅ Başvuru paneli gönderildi.", "✅ Application panel sent."],
  ["✅ Başvurun gönderildi.", "✅ Your application was sent."],
  ["✅ Başvuru kabul edildi.", "✅ Application accepted."],
  ["❌ Başvuru reddedildi.", "❌ Application rejected."],
  ["**{}** sunucusundaki başvurun kabul edildi! 🎉", "Your application in **{}** was accepted! 🎉"],
  ["**{}** sunucusundaki başvurun reddedildi.", "Your application in **{}** was rejected."],
  ["Başvurmak için butona bas.", "Press the button to apply."],
  ["Destek talebi açmak için butona bas.", "Press the button to open a support ticket."],
  ["Sorununu yaz; yetkililer ilgilenecek.", "Describe your issue; staff will help."],
  ["🔒 Kanal kilitlendi.", "🔒 Channel locked."],
  ["🔓 Kanal açıldı.", "🔓 Channel unlocked."],
  ["✅ Yavaş mod güncellendi.", "✅ Slow mode updated."],
  ["🧹 {} mesaj silindi.", "🧹 {} messages deleted."],
  ["✅ Ayar kaydedildi.", "✅ Setting saved."],
  ["✅ Raid modu kapatıldı.", "✅ Raid mode disabled."],
  ["✅ Panel gönderildi.", "✅ Panel sent."],
  ["✅ Ticket açıldı: {}", "✅ Ticket opened: {}"],
  ["🔒 Ticket 5 saniye içinde silinecek.", "🔒 The ticket will be deleted in 5 seconds."],
  ["✅ Çekiliş başladı. Mesaj ID: {}", "✅ Giveaway started. Message ID: {}"],
  ["✅ İşlem tamam.", "✅ Done."],
  ["✅ Tamam.", "✅ Done."],
  ["Çekilişten ayrıldın.", "You left the giveaway."],
  ["🎉 Çekilişe katıldın!", "🎉 You joined the giveaway!"],
  ["✅ Market güncellendi.", "✅ Shop updated."],
  ["✅ **{}** satın alındı.", "✅ You bought **{}**."],
  ["✅ {} 🪙 aktarıldı.", "✅ Moved {} 🪙."],
  ["💸 {} kullanıcısına {} 🪙 gönderildi.", "💸 Sent {1} 🪙 to {0}."],
  ["🎁 Günlük ödül: **{}** 🪙 kazandın!", "🎁 Daily reward: you got **{}** 🪙!"],
  ["💼 Mesai: **{}** 🪙 kazandın!", "💼 Work: you earned **{}** 🪙!"],
  ["{}: **{}** 🪙 kazandın!", "{0}: you got **{1}** 🪙!"],
  ["💤 AFK oldun: {}", "💤 You are now AFK: {}"],
  ["AFK modun kapatıldı.", "Your AFK mode was removed."],
  ["✅ Tepki rolü güncellendi.", "✅ Reaction role updated."],
  ["✅ Anket oluşturuldu.", "✅ Poll created."],
  ["✅ Önerin gönderildi.", "✅ Suggestion sent."],
  ["✅ Sonuç işlendi.", "✅ Result saved."],
  ["✅ {} eklendi.", "✅ {} added."],
  ["✅ {} çıkarıldı.", "✅ {} removed."],
  ["✅ **{}** eklendi.", "✅ **{}** added."],
  ["✅ **{}** silindi.", "✅ **{}** deleted."],
  ["✅ Açıldı.", "✅ Enabled."],
  ["❌ Kapatıldı.", "❌ Disabled."],
  ["✅ Küfür engel açıldı.", "✅ Profanity filter enabled."],
  ["❌ Küfür engel kapatıldı.", "❌ Profanity filter disabled."],
  ["✅ Kelime eklendi.", "✅ Word added."],
  ["✅ Kelime silindi.", "✅ Word removed."],
  ["Ek kelime yok. Hazır liste etkin.", "No extra words. The built-in list is active."],
  ["Eklediğin kelimeler: {}", "Your words: {}"],
  ["✅ {} günden yeni hesaplar atılacak.", "✅ Accounts newer than {} days will be kicked."],
  ["✅ Duyuru gönderildi.", "✅ Announcement sent."],
  ["✅ {} üyesi {} rolünü aldı.", "✅ {0} received {1}."],
  ["✅ {} üyesi {} rolünü kaybetti.", "✅ {0} lost {1}."],
  ["✅ {} üyesinin adı değişti.", "✅ Nickname of {} changed."],
  ["🎵 Eklendi: **{}**", "🎵 Added: **{}**"],
  ["🔁 Döngü açık.", "🔁 Loop on."],
  ["🔁 Döngü kapalı.", "🔁 Loop off."],
  ["Çalan: {}", "Now playing: {}"],
  ["⭐ {} bir itibar puanı kazandı! Toplam: **{}**", "⭐ {0} got a reputation point! Total: **{1}**"],
  ["⏰ Tamam, {} hatırlatacağım.", "⏰ OK, I will remind you {}."],
  ["⏰ {} Hatırlatma: {}", "⏰ {0} Reminder: {1}"],
  ["🤔 Seçimim: **{}**", "🤔 I choose: **{}**"],
  ["Kesinlikle evet.", "Definitely yes."],
  ["Büyük ihtimalle.", "Most likely."],
  ["Şimdi söyleyemem.", "Cannot say now."],
  ["Pek sanmıyorum.", "I doubt it."],
  ["Hayır.", "No."],
  ["Tekrar sor.", "Ask again."],
  ["🎱 {}", "🎱 {}"],
  ["Kelime: **{}**", "Words: **{}**"],
  ["Karakter: **{}**", "Characters: **{}**"],
  ["Toplam üye: **{}**", "Total members: **{}**"],
  ["Rol yok.", "No roles."],
  ["Sunucu: **{}**", "Servers: **{}**"],
  ["Komut: **{}**", "Commands: **{}**"],
  ["Çalışma süresi: **{} sa {} dk**", "Uptime: **{}h {}m**"],
  ["[Botu sunucuna ekle]({})", "[Add the bot to your server]({})"],
  ["Şans: **%{}**", "Luck: **{}%**"],
  ["Havalılık: **%{}**", "Coolness: **{}%**"],
  ["Enerji: **%{}**", "Energy: **{}%**"],
  ["🏆 Kazanan: {}", "🏆 Winner: {}"],
  ["{} → {}: sarıldı 🤗", "{0} hugged {1} 🤗"],
  ["{} → {}: şakadan bir tokat attı 👋", "{0} playfully slapped {1} 👋"],
  ["{} → {}: beşlik çaktı ✋", "{0} high-fived {1} ✋"],
  ["{} → {}: dürttü 👉", "{0} poked {1} 👉"],
  ["{} → {}: alkışladı 👏", "{0} applauded {1} 👏"],
  ["{} → {}: selam gönderdi 👋", "{0} said hi to {1} 👋"],
  ["{} → {}: bir çay ısmarladı 🍵", "{0} bought {1} a tea 🍵"],
  ["{} → {}: bir kahve ısmarladı ☕", "{0} bought {1} a coffee ☕"],
  ["⬆️ Daha büyük!", "⬆️ Higher!"],
  ["⬇️ Daha küçük!", "⬇️ Lower!"],
  ["🎉 Doğru! Sayı **{}**, {}. denemede bulundu.", "🎉 Correct! **{0}**, found in {1} tries."],
  ["Ad: **{}**", "Name: **{}**"],
  ["Oluşturma: {}", "Created: {}"],
  ["Üye: {}", "Members: {}"],
  ["Renk: {}", "Color: {}"],
  ["Sahip: {}", "Owner: {}"],
  ["Kanal: {}", "Channels: {}"],
  ["Rol: {}", "Roles: {}"],
  ["Kuruluş: {}", "Founded: {}"],
  ["Hesap: {}", "Account: {}"],
  ["Katılım: {}", "Joined: {}"],
  ["Roller: {}", "Roles: {}"],
  ["Seviye: **{}**", "Level: **{}**"],
  ["İtibar: ⭐ {}", "Reputation: ⭐ {}"],
  ["Sıra: #{}", "Rank: #{}"],
  ["Cüzdan: **{}** 🪙", "Wallet: **{}** 🪙"],
  ["Henüz veri yok.", "No data yet."],
  ["Henüz yok.", "None yet."],
  ["Market boş.", "The shop is empty."],
  ["Boş", "Empty"],
  ["Yok", "None"],
  ["Uyarı yok.", "No warnings."],
  ["{} (N! yok)", "{} (no N!)"],
  ["Hoş geldin: {}", "Welcome: {}"],
  ["Ayrılma: {}", "Leave: {}"],
  ["Öneri: {}", "Suggestions: {}"],
  ["Otorol: {}", "Auto role: {}"],
  ["Yeni hesap sınırı: kapalı", "New account limit: off"],
  ["Yeni hesap sınırı: {} gün", "New account limit: {} days"],
  ["✅ Açık", "✅ On"],
  ["❌ Kapalı", "❌ Off"],
  ["🤬 Küfür", "🤬 Profanity"],
  ["✉️ Davet", "✉️ Invite"],
  ["Kazanan sayısı: {}", "Winners: {}"],
  ["Katılımcı: {}", "Entries: {}"],
  ["Sona erdi", "Ended"],
  ["Bitiş: {}", "Ends: {}"],
  ["Düzenleyen: {}", "Host: {}"],
  ["🎊 Tebrikler {}! Ödül: **{}**", "🎊 Congrats {0}! Prize: **{1}**"],
  ["😢 **{}** çekilişine katılan olmadı.", "😢 Nobody joined **{}**."],
  ["{}, davet bağlantısı engellendi.", "{}, invite link blocked."],
  ["{}, bağlantı engellendi.", "{}, link blocked."],
  ["{}, küfür engellendi.", "{}, profanity blocked."],
  ["{}, aşırı büyük harf engellendi.", "{}, excessive caps blocked."],
  ["{}, emoji spamı engellendi.", "{}, emoji spam blocked."],
  ["{}, spam engellendi.", "{}, spam blocked."],
  ["{}, toplu etiketleme engellendi.", "{}, mass mention blocked."],
  ["{}, **{}. seviyeye** ulaştın!", "{0}, you reached **level {1}**!"],
  ["👋 {}, **{}** sunucusuna hoş geldin! Üye sayısı: {}", "👋 {0}, welcome to **{1}**! Members: {2}"],
  ["🚪 **{}** aramızdan ayrıldı. Üye sayısı: {}", "🚪 **{0}** left us. Members: {1}"],
  ["Damlaya damlaya göl olur.", "Drop by drop, a lake is formed."],
  ["Sabreden derviş muradına ermiş.", "Good things come to those who wait."],
  ["Bir elin nesi var, iki elin sesi var.", "Two hands are better than one."],
  ["Ağaç yaşken eğilir.", "As the twig is bent, so grows the tree."],
  ["Ne ekersen onu biçersin.", "You reap what you sow."],
  ["Ahtapotların üç kalbi vardır.", "Octopuses have three hearts."],
  ["Venüs’te bir gün, bir Venüs yılından uzundur.", "A day on Venus is longer than its year."],
  ["Muz botanik olarak bir üzümsü meyvedir.", "Botanically, a banana is a berry."],
  ["Bal uygun saklanırsa çok uzun süre bozulmaz.", "Properly stored honey lasts a very long time."],
  ["Işık Güneş’ten Dünya’ya yaklaşık 8 dakikada gelir.", "Sunlight takes about 8 minutes to reach Earth."],
  ["Bir bardak su iç.", "Drink a glass of water."],
  ["Kısa bir yürüyüşe çık.", "Take a short walk."],
  ["Bugün bir arkadaşını ara.", "Call a friend today."],
  ["Ekrana biraz ara ver.", "Take a screen break."],
  ["Büyük işi küçük parçalara böl.", "Split big tasks into small ones."],
  ["Enerjin harika!", "Your energy is great!"],
  ["Bugün çok iyi iş çıkarıyorsun.", "You are doing great today."],
  ["Sunucunun neşesisin.", "You are the joy of this server."],
  ["Fikirlerin gerçekten değerli.", "Your ideas really matter."],
  ["Gülüşün bulaşıcı.", "Your smile is contagious."],
  ["Yakında güzel bir haber alacaksın.", "Good news is coming soon."],
  ["Bir yol görünüyor, hayırlı olsun.", "A journey awaits you."],
  ["Eski bir arkadaş seni arayabilir.", "An old friend may call."],
  ["Bu hafta şans senden yana.", "Luck is on your side this week."],
  ["Küçük bir sürpriz kapıda.", "A small surprise is near."],
  ["Başlamak bitirmenin yarısıdır.", "Starting is half of finishing."],
  ["Yavaş gitsen de durma.", "Go slow but do not stop."],
  ["Dünkü senden bir adım öndesin.", "You are a step ahead of yesterday."],
  ["Denemekten vazgeçme.", "Never stop trying."],
  ["Küçük adımlar da ilerlemedir.", "Small steps are still progress."],
  ["Ben giderim o gider. ||Gölge||", "It follows wherever I go. ||Shadow||"],
  ["Dal üstünde kilitli sandık. ||Ceviz||", "A locked chest on a branch. ||Walnut||"],
  ["Ağzı var dili yok. ||Fırın||", "Has a mouth but no tongue. ||Oven||"],
  ["Kat kat döşek, bunu bilmeyen eşek değil, acemi aşçı. ||Lahana||", "Layer upon layer, green and round. ||Cabbage||"],
  ["Uzaktan baktım hiç yok, yanına vardım pek çok. ||Karınca||", "None from afar, many up close. ||Ants||"],
  ["Uçmak mı, görünmez olmak mı?", "Fly or be invisible?"],
  ["Hep yaz mı, hep kış mı?", "Always summer or always winter?"],
  ["Geçmişe mi, geleceğe mi gitmek?", "Visit the past or the future?"],
  ["Deniz mi, dağ mı?", "Sea or mountains?"],
  ["Müziksiz mi, filmsiz mi yaşamak?", "Live without music or without movies?"],
  ["Programcı neden gözlük takar? Çünkü C# göremez.", "Why do programmers wear glasses? Because they cannot C#."],
  ["Temel bilgisayara sormuş: Beni hatırlıyor musun? Bilgisayar: Belleğim yetersiz.", "I asked my computer: remember me? It said: out of memory."],
  ["İki bit karşılaşmış. Biri: Hasta mısın? Diğeri: Hayır, biraz ters döndüm.", "Two bits meet. \"Are you ill?\" \"No, just a bit flipped.\""],
  ["Kod çalışmıyor, neden bilmiyorum. Kod çalışıyor, neden bilmiyorum.", "The code fails, I don't know why. The code works, I don't know why."],
  ["🔞 İlk buluşmada yaptığın en büyük hata neydi?", "🔞 What was your biggest first-date mistake?"],
  ["🔞 Flört ederken en çok hangi özellik seni etkiler?", "🔞 What attracts you most when flirting?"],
  ["🔞 Bir eski sevgiline gece mesaj attın mı?", "🔞 Have you texted an ex at night?"],
  ["🔞 Hiç birinden hoşlanıyormuş gibi yaptın mı?", "🔞 Have you ever faked a crush?"],
  ["🔞 En utanç verici flört anın hangisi?", "🔞 Your most embarrassing dating moment?"],
  ["🔞 Gruba en iddialı tanışma cümleni yaz.", "🔞 Post your boldest pickup line."],
  ["🔞 Aşk hayatını bir film adıyla özetle.", "🔞 Sum up your love life with a movie title."],
  ["🔞 Hayalindeki randevuyu üç cümleyle anlat.", "🔞 Describe your dream date in three sentences."],
  ["🔞 Sohbette birine abartılı bir iltifat et.", "🔞 Give someone an over-the-top compliment."],
  ["🔞 En kötü flört taktiğini itiraf et.", "🔞 Confess your worst flirting tactic."],
  ["🛡️ Moderasyon", "🛡️ Moderation"],
  ["🔒 Güvenlik", "🔒 Security"],
  ["⚙️ Yönetim", "⚙️ Management"],
  ["💰 Ekonomi & Seviye", "💰 Economy & Levels"],
  ["🎰 Kumar (sanal para)", "🎰 Gambling (virtual coins)"],
  ["🎮 Eğlence", "🎮 Fun"],
  ["📜 İçerik", "📜 Content"],
  ["🤝 Etkileşim", "🤝 Social"],
  ["🔤 Araçlar", "🔤 Tools"],
  ["ℹ️ Bilgi & Topluluk", "ℹ️ Info & Community"],
  ["★ olanlar hem / hem N! ile, ● olanlar yalnızca N! ile çalışır.", "★ works with / and N!, ● works with N! only."],
  ["Dil değiştirmek için: /dil", "Change language: /dil"],
];
const exact = new Map(), patterns = [];
for (const [from, to] of EN) {
  if (!from.includes('{}')) { exact.set(from, to); continue; }
  const source = from.split('{}').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([\\s\\S]*?)');
  patterns.push([new RegExp(`^${source}$`), to, from.replaceAll('{}', '').length]);
}
patterns.sort((a, b) => b[2] - a[2]); // en belirgin kalıp önce
function english(text) {
  if (!text) return text;
  if (exact.has(text)) return exact.get(text);
  if (text.includes('\n')) return text.split('\n').map(english).join('\n');
  for (const [re, to] of patterns) {
    const m = text.match(re);
    if (!m) continue;
    let n = 1;
    return to.replace(/\{(\d?)\}/g, (_, x) => english(m[x === '' ? n++ : Number(x) + 1]));
  }
  return text;
}
function translate(payload) {
  if (typeof payload === 'string') return english(payload);
  const out = { ...payload };
  if (out.content) out.content = english(out.content);
  if (out.embeds) out.embeds = out.embeds.map((raw) => {
    const e = { ...(raw.toJSON ? raw.toJSON() : raw) };
    if (e.title) e.title = english(e.title);
    if (e.description) e.description = english(e.description);
    if (e.fields) e.fields = e.fields.map((f) => ({ ...f, name: english(f.name), value: english(f.value) }));
    return e;
  });
  if (out.components) out.components = out.components.map((r) => {
    const data = r.toJSON ? r.toJSON() : r;
    return { ...data, components: data.components.map((b) => (b.label ? { ...b, label: english(b.label) } : b)) };
  });
  return out;
}
const loc = async (g, payload) => ((await cfg(g)).lang === 'en' ? translate(payload) : payload);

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
  return ch.send(await loc(guild.id, payload)).catch((err) => { console.error('Mesaj gönderilemedi:', err.message); return null; });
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
  sub(d, 'ticket', 'Ticket kategorisi ve destek rolleri', opts(
    opt('Channel', 'kategori', 'Kategori', true, (o) => o.addChannelTypes(ChannelType.GuildCategory)), opt('Role', 'rol', 'Destek rolü'),
    ...[2, 3, 4, 5].map((n) => opt('Role', `rol${n}`, `${n}. destek rolü`, false))));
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
  else if (s === 'ticket') { $set.ticketCategory = o.getChannel('kategori').id; $set.ticketRoles = [...new Set(['rol', 'rol2', 'rol3', 'rol4', 'rol5'].map((n) => o.getRole(n)?.id).filter((id) => id && id !== g))]; if (!$set.ticketRoles.length) fail('Bu rol dağıtılamaz.'); }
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
  await ch.send(await loc(i.guildId, { embeds: [embed('🎫 Destek', 'Destek talebi açmak için butona bas.')], components: [row(button('ticket:open', 'Ticket Aç'))] }));
  await say(i, '✅ Panel gönderildi.');
}, { admin: true, ephemeral: true });

async function ticketOpen(i) {
  await i.deferReply({ flags: E });
  const c = await cfg(i.guildId), g = i.guildId, u = i.user.id;
  const roles = c.ticketRoles || (c.ticketRole ? [c.ticketRole] : []);
  if (!c.ticketCategory || !roles.length) fail('Ticket sistemi ayarlanmamış.');
  const old = await col('tickets').findOne({ g, u });
  if (old?.channel && await i.guild.channels.fetch(old.channel).catch(() => null)) fail(`Zaten açık ticketin var: <#${old.channel}>`);
  if (old) await col('tickets').deleteOne({ _id: old._id });
  await col('tickets').insertOne({ g, u }).catch(() => fail('Ticketin zaten oluşturuluyor.'));
  try {
    const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles];
    const ch = await i.guild.channels.create({
      name: `ticket-${i.user.username}`.slice(0, 90), type: ChannelType.GuildText, parent: c.ticketCategory,
      permissionOverwrites: [{ id: g, deny: [P.ViewChannel] }, { id: u, allow }, ...roles.map((id) => ({ id, allow })), { id: client.user.id, allow: [...allow, P.ManageChannels] }],
    });
    await col('tickets').updateOne({ g, u }, { $set: { channel: ch.id } });
    await ch.send(await loc(g, { content: `${i.user} ${roles.map((id) => `<@&${id}>`).join(' ')}`, allowedMentions: { users: [u], roles }, embeds: [embed('🎫 Ticket', 'Sorununu yaz; yetkililer ilgilenecek.')], components: [row(button('ticket:close', 'Kapat', ButtonStyle.Danger))] }));
    await say(i, `✅ Ticket açıldı: ${ch}`);
  } catch (err) { await col('tickets').deleteOne({ g, u }); throw err; }
}
async function ticketClose(i) {
  await i.deferReply();
  const t = await col('tickets').findOne({ g: i.guildId, channel: i.channelId }) || fail('Bu kanal bir ticket değil.');
  const c = await cfg(i.guildId);
  if (i.user.id !== t.u && !(c.ticketRoles || [c.ticketRole]).some((id) => i.member.roles.cache.has(id)) && !await isStaff(i.member)) fail('Bu ticketi kapatamazsın.');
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
  await msg?.edit(await loc(g.g, { embeds: [gwEmbed(g)], components: [] })).catch(console.error);
  const w = draw(g.users, g.winners);
  await ch.send(await loc(g.g, { content: w.length ? `🎊 Tebrikler ${w.map((x) => `<@${x}>`).join(', ')}! Ödül: **${g.prize}**` : `😢 **${g.prize}** çekilişine katılan olmadı.`, allowedMentions: { users: w } }));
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
    const msg = await i.channel.send(await loc(i.guildId, { embeds: [gwEmbed(g)], components: [row(button(`gw:${g._id}`, '🎉 Katıl / Ayrıl'))] }));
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
  if (next) await i.message.edit(await loc(i.guildId, { embeds: [gwEmbed(next)] }));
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
function release(s) {
  s.turn = (s.turn || 0) + 1;
  s.abort?.abort();
  s.source?.destroy();
  s.ffmpeg?.destroy();
  s.resource = null;
}
function stopMusic(g) {
  const s = players.get(g); if (!s) return;
  players.delete(g); clearTimeout(s.idle); release(s);
  s.player.stop(true);
  if (s.connection.state.status !== voice.VoiceConnectionStatus.Destroyed) s.connection.destroy();
}
async function musicError(s, reason) {
  console.error('Müzik hatası:', s.current?.title, '-', reason);
  s.loop = false;
  await s.text?.send(await loc(s.g, { embeds: [embed('⚠️ Olmadı', 'Bu parça çalınamadı. Ayrıntı Render loglarında.', 0xed4245)] })).catch(() => {});
}
async function playNext(s) {
  release(s); clearTimeout(s.idle);
  const turn = s.turn;
  s.current = s.queue.shift();
  if (!s.current) { s.idle = setTimeout(() => stopMusic(s.g), 120000); return; }
  try {
    s.abort = new AbortController();
    const timer = setTimeout(() => s.abort.abort(), 15000); // yalnızca bağlanma süresi
    const res = await fetch(s.current.url, { signal: s.abort.signal }).finally(() => clearTimeout(timer));
    if (turn !== s.turn) return;
    if (!res.ok || !res.body) throw new Error(`Kaynak ${res.status} döndürdü`);
    s.source = Readable.fromWeb(res.body);
    s.ffmpeg = new prism.FFmpeg({ args: ['-analyzeduration', '0', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-f', 's16le', '-ar', '48000', '-ac', '2'] });
    s.ffmpeg.process.stderr?.on('data', (d) => console.error('FFmpeg:', String(d).trim().slice(0, 500)));
    s.ffmpeg.process.on('error', (e) => console.error('FFmpeg çalışmadı:', e.message));
    s.source.on('error', (e) => turn === s.turn && console.error('Ses akışı:', e.message));
    s.ffmpeg.on('error', (e) => turn === s.turn && console.error('FFmpeg:', e.message));
    s.source.pipe(s.ffmpeg);
    s.resource = voice.createAudioResource(s.ffmpeg, { inputType: voice.StreamType.Raw, inlineVolume: true });
    s.resource.volume.setVolume(s.volume);
    s.player.play(s.resource);
  } catch (err) {
    if (turn !== s.turn) return;
    await musicError(s, err.message);
    await playNext(s);
  }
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
  s.player.on(voice.AudioPlayerStatus.Idle, () => {
    if (s.resource && s.resource.playbackDuration === 0) musicError(s, 'hiç ses verisi üretilmedi');
    else if (s.loop && s.current) s.queue.unshift(s.current);
    playNext(s);
  });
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
    s.text = i.channel;
    if (s.queue.length >= 50) fail('Kuyruk dolu.');
    s.queue.push(track);
    if (!s.current) playNext(s);
    return say(i, `🎵 Eklendi: **${track.title}**`);
  }
  const s = players.get(i.guildId) || fail('Şu an müzik çalmıyor.');
  if (c === 'kuyruk') return show(i, '🎶 Kuyruk', `Çalan: ${s.current?.title || 'yok'}\n${s.queue.map((t, n) => `${n + 1}. ${t.title}`).join('\n')}`);
  if (i.member.voice.channelId !== s.channel) fail('Benimle aynı ses kanalında olmalısın.');
  if (c === 'gec') {
    if (s.player.state.status === voice.AudioPlayerStatus.Idle) playNext(s);
    else { const loop = s.loop; s.loop = false; s.player.stop(true); s.loop = loop; }
  }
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
  '⚙️ Yönetim': ['ayar', 'yetkili', 'ticket-panel', 'cekilis', 'tepkirol', 'ozelkomut', 'komutsil', 'duyuru', 'basvuru', 'dil', 'panel'],
  '💰 Ekonomi & Seviye': ['bakiye', 'gunluk', 'haftalik', 'calis', 'balik', 'maden', 'avlan', 'dilen', 'yatir', 'cek', 'transfer', 'soy', 'paraver', 'market', 'seviye', 'siralama', 'rep'],
  '🎮 Eğlence': ['zar', 'yazitura', '8top', 'saka', 'tkm', 'sec', 'duello', 'ask-olc', 'sans-olc', 'havali-olc', 'enerji-olc', 'sayitahmin', 'yetiskin'],
  '🎰 Kumar (sanal para)': ['slot', 'bahis', 'rulet', 'cark', 'yaris', 'kazikazan'],
  '📜 İçerik': ['soz', 'bilgi', 'tavsiye', 'iltifat', 'fal', 'motivasyon', 'bilmece', 'hangisi'],
  '🤝 Etkileşim': ['saril', 'tokat', 'cak', 'durt', 'alkisla', 'selam', 'cay', 'kahve'],
  '🔤 Araçlar': ['ters', 'buyuk', 'kucuk', 'aralikli', 'emojiyazi', 'say-kelime', 'hesapla'],
  'ℹ️ Bilgi & Topluluk': ['yardim', 'ping', 'botbilgi', 'davet', 'saat', 'avatar', 'kullanici', 'sunucu', 'sunucu-resmi', 'uye-sayisi', 'roller', 'rol-bilgi', 'kanal-bilgi', 'afk', 'hatirlat', 'anket', 'oneri'],
  '🎵 Müzik': ['muzik'],
};
cmd('yardim', 'Komut listesi', null, async (i) => {
  const en = (await cfg(i.guildId)).lang === 'en';
  const e = embed('📖 Yardım Menüsü', '★ olanlar hem / hem N! ile, ● olanlar yalnızca N! ile çalışır.\nDil değiştirmek için: /dil');
  if (client.user) e.setThumbnail(client.user.displayAvatarURL());
  const label = (n) => `\`${(en && ENGLISH[n]) || n}\`${PREFIX_ONLY.has(n) ? '●' : PREFIXED.has(n) ? '★' : ''}`;
  e.addFields(Object.entries(CATEGORIES).map(([name, list]) => ({ name, value: list.map(label).join(' · ') })));
  return i.editReply({ embeds: [e] });
}, { ephemeral: true });

/* ───────────── Ek özellikler: slot, itibar, hatırlatıcı, aşk ölçer, ping ───────────── */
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
  sub(d, 'ekle', 'Özel komut ekle', opts(opt('String', 'ad', 'Komut adı', true, (o) => o.setMaxLength(30)), opt('String', 'cevap', 'Botun cevabı', true, (o) => o.setMaxLength(1500)), opt('Boolean', 'onek', 'N! gereksin mi? (varsayılan: evet)', false),
    opt('String', 'stil', 'Cevap görünümü (varsayılan: güzel)', false, (o) => o.addChoices({ name: 'Sade yazı', value: 'sade' }, { name: 'Güzel kart', value: 'guzel' }))));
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
    await setCfg(i.guildId, { $push: { custom: { name, reply: i.options.getString('cevap'), prefix: i.options.getBoolean('onek') ?? true, style: i.options.getString('stil') || 'guzel' } } });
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
quick('kanal-bilgi', '#️⃣ Kanal Bilgisi', 'Bu kanalın bilgileri', null, (i) => say(i, `Ad: **${i.channel.name}**\nID: \`${i.channelId}\`\nOluşturma: ${ts(i.channel.createdTimestamp)}`), 0x5865f2);
cmd('rol-bilgi', 'Rol bilgisi', opt('Role', 'rol', 'Rol'), (i) => {
  const r = i.options.getRole('rol');
  return i.editReply({ embeds: [embed(`🎭 ${r.name}`, `ID: \`${r.id}\`\nÜye: ${r.members.size}\nRenk: ${r.hexColor}\nOluşturma: ${ts(r.createdTimestamp)}`)] });
});

/* ───────────── Kumar: OwO tarzı animasyonlu (yalnızca sanal para) ───────────── */
const MAX_BET = 250000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stake = opt('String', 'miktar', 'Bahis miktarı veya hepsi', true, (o) => o.setMaxLength(10));
const isEn = async (i) => (await cfg(i.guildId)).lang === 'en';
async function takeBet(i) {
  const raw = i.options.getString('miktar').toLocaleLowerCase('tr');
  const d = await member(i.guildId, i.user.id);
  const n = ['hepsi', 'all'].includes(raw) ? Math.min(d.cash, MAX_BET) : /^\d+$/.test(raw) ? Number(raw) : fail('Bahis bir sayı ya da hepsi olmalı.');
  if (n > MAX_BET) fail('En fazla 250000 bahis yapabilirsin.');
  if (n < 1) fail('Yetersiz bakiye.');
  return n;
}
// Sonuç önce atomik olarak işlenir, animasyon sonra gösterilir
async function settle(i, n, payout) {
  await change(i.guildId, i.user.id, { cash: { $gte: n } }, { $inc: { cash: payout - n } }) || fail('Yetersiz bakiye.');
}
async function spin(i, frames) {
  for (let k = 0; k < frames.length; k++) {
    if (k) await sleep(900);
    await i.editReply({ content: frames[k] });
  }
}
const who = (i) => i.user.displayName || i.user.username;
const money = (n) => n.toLocaleString('en-US');
const outcome = (en, n, payout) => (payout > 0 ? (en ? `and won 💵 **${money(payout)}**` : `ve 💵 **${money(payout)}** kazandın`) : (en ? `and lost it all... :c` : `ve hepsini kaybettin... :c`));
function gamble(name, desc, build, run) {
  EXTRA.push(name);
  cmd(name, desc, build, run);
}
gamble('slot', 'Slot makinesi', stake, async (i) => {
  const n = await takeBet(i), en = await isEn(i);
  const faces = ['🍒', '🍋', '🔔', '⭐', '💎'], r = [pick(faces), pick(faces), pick(faces)];
  const same = new Set(r).size, payout = same === 1 ? n * 10 : same === 2 ? n : 0;
  await settle(i, n, payout);
  const box = (cells, tail) => `**\`  ___SLOTS___  \`**\n\`|\` ${cells.join(' ')} \`|\` **${who(i)}** ${en ? 'bet' : 'bahis:'} 💵 **${money(n)}**\n\`|         |\` ${tail}\n\`|         |\``;
  const roll = '🌀';
  await spin(i, [box([roll, roll, roll], ''), box([r[0], roll, roll], ''), box([r[0], r[1], roll], ''), box(r, outcome(en, n, payout))]);
});
gamble('bahis', 'Yazı tura bahsi', opts(stake, opt('String', 'yuz', 'Seçim (varsayılan Yazı)', false, (o) => o.addChoices({ name: 'Yazı', value: 'Yazı' }, { name: 'Tura', value: 'Tura' }))), async (i) => {
  const n = await takeBet(i), en = await isEn(i), choice = i.options.getString('yuz') || 'Yazı';
  const side = pick(['Yazı', 'Tura']), payout = side === choice ? n * 2 : 0;
  await settle(i, n, payout);
  const label = (x) => (en ? (x === 'Yazı' ? 'heads' : 'tails') : x);
  const head = `**${who(i)}** ${en ? 'spent' : 'yatırdı:'} 💵 **${money(n)}** ${en ? 'and chose' : '· seçim:'} **${label(choice)}**`;
  await spin(i, [`${head}\n${en ? 'The coin spins' : 'Para dönüyor'}... 🔄`, `${head}\n${en ? 'The coin spins' : 'Para dönüyor'}... 🪙 ${label(side)}, ${outcome(en, n, payout)}`]);
});
gamble('rulet', 'Rulet', opts(stake, opt('String', 'renk', 'Renk', true, (o) => o.addChoices({ name: 'Kırmızı', value: 'kirmizi' }, { name: 'Siyah', value: 'siyah' }, { name: 'Yeşil', value: 'yesil' }))), async (i) => {
  const n = await takeBet(i), en = await isEn(i), roll = rnd(0, 36);
  const color = roll === 0 ? 'yesil' : roll % 2 ? 'kirmizi' : 'siyah', dot = { kirmizi: '🔴', siyah: '⚫', yesil: '🟢' };
  const payout = color === i.options.getString('renk') ? n * (color === 'yesil' ? 14 : 2) : 0;
  await settle(i, n, payout);
  const ball = () => `🎡 ${dot.kirmizi}${dot.siyah}${dot.yesil}`.concat(` ⏩ **${rnd(0, 36)}**`);
  await spin(i, [ball(), ball(), `🎡 ${dot[color]} **${roll}** · **${who(i)}** ${outcome(en, n, payout)}`]);
});
gamble('cark', 'Çarkıfelek', stake, async (i) => {
  const n = await takeBet(i), en = await isEn(i);
  const wheel = [0, 2, 0.5, 0, 3, 0.5, 0, 1.5], at = rnd(0, 7), payout = Math.floor(n * wheel[at]);
  await settle(i, n, payout);
  const view = (k) => `🎡 **${en ? 'WHEEL' : 'ÇARK'}**\n\`${[-2, -1].map((x) => `x${wheel[(k + x + 8) % 8]}`).join('  ')}\` ▶ **x${wheel[k]}** ◀ \`${[1, 2].map((x) => `x${wheel[(k + x) % 8]}`).join('  ')}\``;
  await spin(i, [view((at + 5) % 8), view((at + 6) % 8), view((at + 7) % 8), `${view(at)}\n**${who(i)}** ${outcome(en, n, payout)}`]);
});
gamble('yaris', 'At yarışı', opts(stake, opt('Integer', 'at', 'Atın numarası (1-4)', true, (o) => o.setMinValue(1).setMaxValue(4))), async (i) => {
  const n = await takeBet(i), en = await isEn(i), mine = i.options.getInteger('at'), winner = rnd(1, 4);
  const payout = mine === winner ? n * 3 : 0;
  await settle(i, n, payout);
  const track = (p) => p.map((x, k) => `\`${k + 1}\` 🏁${'·'.repeat(10 - x)}🐎${'·'.repeat(x)}`).join('\n');
  const step = (min, max) => [1, 2, 3, 4].map(() => rnd(min, max));
  const end = step(6, 9); end[winner - 1] = 10;
  await spin(i, [track([0, 0, 0, 0]), track(step(2, 4)), track(step(5, 7)), `${track(end)}\n🏆 **${winner}** · **${who(i)}** ${outcome(en, n, payout)}`]);
});
gamble('kazikazan', 'Kazı kazan', stake, async (i) => {
  const n = await takeBet(i), en = await isEn(i), faces = ['🍀', '💰', '👑', '💣'];
  const r = [pick(faces), pick(faces), pick(faces)], payout = new Set(r).size === 1 && r[0] !== '💣' ? n * 14 : new Set(r).size === 2 ? n : 0;
  await settle(i, n, payout);
  const card3 = (k) => `🎟️ ${r.map((x, j) => (j < k ? x : '⬜')).join(' ')}`;
  await spin(i, [card3(0), card3(1), card3(2), `${card3(3)}\n**${who(i)}** ${outcome(en, n, payout)}`]);
});

/* ───────────── Dil seçimi ───────────── */
const langPrompt = () => ({
  embeds: [embed('🌍 Dil / Language', 'Sunucu dilini seçin · Choose the server language\n(Sunucuyu Yönet yetkisi / Manage Server permission)')],
  components: [row(button('lang:tr', '🇹🇷 Türkçe'), button('lang:en', '🇬🇧 English', ButtonStyle.Secondary))],
});
const asked = new Set();
async function askLanguage(g, channel) {
  if ((await cfg(g)).lang || asked.has(g)) return;
  asked.add(g);
  await channel?.send(langPrompt()).catch(() => asked.delete(g));
}
async function setLanguage(g, lang) { await setCfg(g, { $set: { lang } }); }
client.on(Events.GuildCreate, (guild) => dbReady && askLanguage(guild.id, guild.systemChannel).catch(console.error));
STYLES.dil = ['🌍 Dil / Language', 0x5865f2];
cmd('dil', 'Bot dilini seç / Choose language', opt('String', 'dil', 'Türkçe / English', true, (o) => o.addChoices({ name: 'Türkçe', value: 'tr' }, { name: 'English', value: 'en' })), async (i) => {
  await need(i, P.ManageGuild);
  const lang = i.options.getString('dil');
  await setLanguage(i.guildId, lang);
  await say(i, lang === 'en' ? '✅ Language set to English.' : '✅ Dil Türkçe olarak ayarlandı.');
});

/* ───────────── Başvuru sistemi ───────────── */
const QUESTIONS = { tr: ['Adın ve yaşın?', 'Günde kaç saat aktifsin?', 'Daha önce yetkilik yaptın mı?', 'Neden seni seçmeliyiz?'], en: ['Your name and age?', 'Hours active per day?', 'Any previous staff experience?', 'Why should we pick you?'] };
cmd('basvuru', 'Başvuru sistemi', (d) => sub(d, 'kur', 'Başvuru panelini kur', opts(
  textChannel('panel'), textChannel('inceleme'), opt('Role', 'rol', 'Kabul edilene verilecek rol', false),
  opt('String', 'sorular', '| ile ayır, en fazla 5 soru', false, (o) => o.setMaxLength(250)))), async (i) => {
  await need(i, P.ManageGuild);
  const role = i.options.getRole('rol'); if (role) checkRole(i, role);
  const c = await cfg(i.guildId);
  const questions = i.options.getString('sorular')?.split('|').map((x) => x.trim()).filter(Boolean) || QUESTIONS[c.lang === 'en' ? 'en' : 'tr'];
  if (!questions.length || questions.length > 5 || questions.some((q) => q.length > 45)) fail('Sorular en fazla 45 karakter ve 5 adet olmalı.');
  await setCfg(i.guildId, { $set: { appReview: i.options.getChannel('inceleme').id, appRole: role?.id || null, appQuestions: questions } });
  await i.options.getChannel('panel').send(await loc(i.guildId, { embeds: [embed('📝 Başvuru', 'Başvurmak için butona bas.')], components: [row(button('app:apply', 'Başvur', ButtonStyle.Success))] }));
  await say(i, '✅ Başvuru paneli gönderildi.');
}, { admin: true, ephemeral: true });
async function application(i, action, userId) {
  const g = i.guildId, c = await cfg(g);
  if (!c.appReview) fail('Başvuru sistemi ayarlanmamış.');
  if (action === 'apply') {
    if (await col('applications').findOne({ g, u: i.user.id, status: 'pending' })) fail('Zaten bekleyen bir başvurun var.');
    const modal = new ModalBuilder().setCustomId('app:form').setTitle(c.lang === 'en' ? 'Application' : 'Başvuru');
    modal.addComponents(c.appQuestions.map((q, n) => row(new TextInputBuilder().setCustomId(`q${n}`).setLabel(q).setStyle(TextInputStyle.Paragraph).setMaxLength(900).setRequired(true))));
    return i.showModal(modal);
  }
  await i.deferReply({ flags: E });
  if (action === 'form') {
    if (await col('applications').findOne({ g, u: i.user.id, status: 'pending' })) fail('Zaten bekleyen bir başvurun var.');
    const answers = embed('📝 Yeni Başvuru', `${i.user} (\`${i.user.id}\`)`);
    answers.addFields(c.appQuestions.map((q, n) => ({ name: q, value: i.fields.getTextInputValue(`q${n}`) })));
    await sendTo(i.guild, c.appReview, { embeds: [answers], components: [row(button(`app:ok:${i.user.id}`, 'Kabul Et', ButtonStyle.Success), button(`app:no:${i.user.id}`, 'Reddet', ButtonStyle.Danger))] }) || fail('Başvuru sistemi ayarlanmamış.');
    await col('applications').insertOne({ g, u: i.user.id, status: 'pending' });
    return say(i, '✅ Başvurun gönderildi.');
  }
  await need(i, P.ManageGuild, true);
  const ok = action === 'ok';
  await col('applications').findOneAndUpdate({ g, u: userId, status: 'pending' }, { $set: { status: ok ? 'accepted' : 'rejected' } }) || fail('Bu başvuru zaten sonuçlanmış.');
  const m = await i.guild.members.fetch(userId).catch(() => null);
  if (ok && m && c.appRole) {
    const role = await i.guild.roles.fetch(c.appRole).catch(() => null);
    if (role && !DANGEROUS.some((p) => role.permissions.has(p, false))) await m.roles.add(role).catch(console.error);
  }
  await m?.send(await loc(g, { content: `**${i.guild.name}** sunucusundaki başvurun ${ok ? 'kabul edildi! 🎉' : 'reddedildi.'}` })).catch(() => {});
  await i.message.edit({ components: [] });
  await say(i, ok ? '✅ Başvuru kabul edildi.' : '❌ Başvuru reddedildi.');
}

/* ───────────── Bot sahibi, soygun ve yönetim paneli ───────────── */
const OWNER_ID = process.env.OWNER_ID || '1454190707521622313';
STYLES.paraver = ['👑 Para Ver', 0xfee75c];
cmd('paraver', 'Bot sahibi: sınırsız bakiye ver (kullanıcı boşsa herkese)', opts(
  opt('Integer', 'miktar', 'Miktar', true, (o) => o.setMinValue(1).setMaxValue(1e12)), user(false)), async (i) => {
  if (i.user.id !== OWNER_ID) fail('Bu komut yalnızca bot sahibine özel.');
  const n = i.options.getInteger('miktar'), u = i.options.getUser('kullanici');
  if (u?.bot) fail('Geçersiz alıcı.');
  const ids = u ? [u.id] : (await i.guild.members.fetch()).filter((m) => !m.user.bot).map((m) => m.id);
  for (const id of ids) { await member(i.guildId, id); await change(i.guildId, id, {}, { $inc: { cash: n } }); }
  await log(i.guild, 'Bakiye verildi', `${i.user}: ${ids.length} kişiye ${n} 🪙`);
  await say(i, u ? `✅ ${u} kullanıcısına ${n} 🪙 verildi.` : `✅ ${ids.length} kişiye ${n} 🪙 verildi.`);
});
STYLES.soy = ['🦹 Soygun', 0xed4245];
cmd('soy', 'Birinin cüzdanından para çal (bankadaki para güvende)', user(), async (i) => {
  const u = i.options.getUser('kullanici'), g = i.guildId, now = Date.now();
  if (u.bot || u.id === i.user.id) fail('Bu kişiyi soyamazsın.');
  const victim = await member(g, u.id);
  await member(g, i.user.id);
  if (victim.cash < 100) fail('Cüzdanında çalmaya değecek para yok (en az 100).');
  await change(g, i.user.id, { robAt: { $not: { $gt: now - 3600000 } } }, { $set: { robAt: now } }) || fail('Saatte bir soygun yapabilirsin.');
  if (Math.random() < 0.5) {
    const loot = Math.floor(victim.cash * rnd(10, 40) / 100);
    await change(g, u.id, { cash: { $gte: loot } }, { $inc: { cash: -loot } }) || fail('Parayı çoktan bankaya kaçırdı!');
    await change(g, i.user.id, {}, { $inc: { cash: loot } });
    return say(i, `💰 ${u} cüzdanından ${loot} 🪙 çaldın! Bankaya yatırılan para çalınamaz.`);
  }
  const mine = await member(g, i.user.id), fine = Math.floor(mine.cash * 0.1);
  if (fine) await change(g, i.user.id, { cash: { $gte: fine } }, { $inc: { cash: -fine } });
  return say(i, `🚓 Yakalandın! ${fine} 🪙 ceza ödedin.`);
});

const TOGGLES = { antiSpam: '🚫 Spam', antiLink: '🔗 Link', antiInvite: '✉️ Davet', swear: '🤬 Küfür', caps: '🔠 Caps', emojiSpam: '😶 Emoji', antiRaid: '🚨 Anti-Raid', antiNuke: '💣 Anti-Nuke', level: '📈 Level', nsfw: '🔞 18+' };
async function panelView(i) {
  const c = await cfg(i.guildId);
  const e = embed('🎛️ Yönetim Paneli', 'Açmak veya kapatmak için butona bas. Yeşil = açık.');
  if (i.user.id === OWNER_ID) e.addFields(
    { name: '🖥️ Sunucular', value: `${client.guilds.cache.size}`, inline: true },
    { name: '⏱️ Çalışma süresi', value: `${Math.floor(process.uptime() / 60)} dk`, inline: true },
    { name: '🧠 RAM', value: `${Math.round(process.memoryUsage().rss / 1048576)} MB`, inline: true });
  const buttons = Object.entries(TOGGLES).map(([key, label]) => button(`panel:${key}`, label, c[key] ? ButtonStyle.Success : ButtonStyle.Secondary));
  return { embeds: [e], components: [row(...buttons.slice(0, 5)), row(...buttons.slice(5))] };
}
cmd('panel', 'Bot yönetim paneli', null, async (i) => {
  await need(i, P.ManageGuild);
  await i.editReply(await panelView(i));
}, { ephemeral: true, admin: true });
async function panelToggle(i, key) {
  await i.deferUpdate();
  if (!Object.hasOwn(TOGGLES, key)) return;
  await need(i, key === 'antiNuke' ? P.Administrator : P.ManageGuild);
  const value = !(await cfg(i.guildId))[key];
  await setCfg(i.guildId, { $set: { [key]: value } });
  await log(i.guild, 'Panel', `${i.user}: ${TOGGLES[key]} ${value ? 'açıldı' : 'kapatıldı'}`);
  await i.editReply(await panelView(i));
}

const customReply = (own) => (own.style === 'sade' ? { content: own.reply } : { embeds: [embed(`🧩 ${own.name}`, own.reply)] });
STYLES.komutsil = ['🗑️ Komut Sil', 0x57f287];
cmd('komutsil', 'Özel komut siler', opt('String', 'ad', 'Komut adı', true, (o) => o.setMaxLength(30)), async (i) => {
  await need(i, P.ManageGuild);
  const name = plain(i.options.getString('ad').trim().replace(/^n!/i, ''));
  if (!(await cfg(i.guildId)).custom?.some((x) => x.name === name)) fail('Böyle bir özel komut yok.');
  await setCfg(i.guildId, { $pull: { custom: { name } } });
  await say(i, `✅ **${name}** silindi.`);
});

/* ───────────── N! ön ekli komutlar ───────────── */
const PREFIX = 'n!';
const PREFIXED = new Set(['yardim', 'ping', 'zar', 'yazitura', '8top', 'saka', 'tkm', 'sec', 'ask-olc', 'avatar', 'kullanici', 'sunucu', 'afk', 'rep', 'hatirlat',
  'bakiye', 'gunluk', 'calis', 'yatir', 'cek', 'transfer', 'bahis', 'slot', 'seviye', 'siralama']);
[...EXTRA, 'spamengel', 'linkengel', 'davetengel', 'capsengel', 'emojiengel', 'antinuke', 'kufurengel', 'hesapyasi', 'guvenlik', 'dil', 'paraver', 'soy', 'panel', 'komutsil'].forEach((n) => PREFIXED.add(n));
const plain = (t) => t.toLocaleLowerCase('tr').replace(/[ışğçöü]/g, (c) => ({ ı: 'i', ş: 's', ğ: 'g', ç: 'c', ö: 'o', ü: 'u' })[c]);
// İngilizce komut adları (N! için takma ad, İngilizce Discord istemcisinde slash adı)
const ENGLISH = { yardim: 'help', ping: 'ping', zar: 'dice', yazitura: 'flip', '8top': '8ball', saka: 'joke', tkm: 'rps', sec: 'choose', 'ask-olc': 'love', avatar: 'avatar', kullanici: 'userinfo', sunucu: 'serverinfo', afk: 'afk', rep: 'rep', hatirlat: 'remind',
  bakiye: 'balance', gunluk: 'daily', calis: 'work', yatir: 'deposit', cek: 'withdraw', transfer: 'give', bahis: 'cf', slot: 'slots', seviye: 'level', siralama: 'top', market: 'shop', haftalik: 'weekly', balik: 'fish', maden: 'mine', avlan: 'hunt', dilen: 'beg',
  rulet: 'roulette', cark: 'wheel', yaris: 'race', kazikazan: 'scratch', dil: 'language', basvuru: 'application', cekilis: 'giveaway', ayar: 'settings', yetkili: 'staff', kilit: 'lock', yavasmod: 'slowmode', muzik: 'music', oneri: 'suggest', anket: 'poll', tepkirol: 'reactionrole', ozelkomut: 'customcommand', duyuru: 'announce', rol: 'role',
  'rol-bilgi': 'roleinfo', 'kanal-bilgi': 'channelinfo', 'sunucu-resmi': 'servericon', 'uye-sayisi': 'membercount', roller: 'roles', botbilgi: 'botinfo', davet: 'invite', saat: 'time', guvenlik: 'security', kufurengel: 'swearfilter', spamengel: 'antispam', linkengel: 'antilink', davetengel: 'antiinvite', capsengel: 'anticaps', emojiengel: 'antiemoji', hesapyasi: 'accountage',
  soz: 'quote', bilgi: 'fact', tavsiye: 'advice', iltifat: 'compliment', fal: 'fortune', motivasyon: 'motivate', bilmece: 'riddle', hangisi: 'wyr', saril: 'hug', tokat: 'slap', cak: 'highfive', durt: 'poke', alkisla: 'clap', selam: 'hello', cay: 'tea', kahve: 'coffee',
  'sans-olc': 'luck', 'havali-olc': 'cool', 'enerji-olc': 'energy', ters: 'reverse', buyuk: 'upper', kucuk: 'lower', aralikli: 'space', emojiyazi: 'emojify', 'say-kelime': 'wordcount', hesapla: 'calc', duello: 'duel', sayitahmin: 'guess', komutsil: 'delcommand', paraver: 'addmoney', soy: 'rob' };
const ALIASES = new Map([...Object.entries(ENGLISH).map(([t, e]) => [e, t]), ['s', 'slot'], ['bal', 'bakiye']]);
// Discord'un 100 slash komutu sınırı için bunlar yalnızca N! ile çalışır
const PREFIX_ONLY = new Set(['komutsil', 'soz', 'bilgi', 'tavsiye', 'iltifat', 'fal', 'motivasyon', 'bilmece', 'hangisi', 'saril', 'tokat', 'cak', 'durt', 'alkisla', 'selam', 'cay', 'kahve', 'ters', 'buyuk', 'kucuk', 'aralikli', 'emojiyazi', 'say-kelime', 'hesapla']);
function slashList() {
  return [...commands.values()].filter((c) => !PREFIX_ONLY.has(c.data.name)).map((c) => {
    const en = ENGLISH[c.data.name];
    if (en) c.data.setNameLocalizations({ 'en-US': en, 'en-GB': en }).setDescriptionLocalizations({ 'en-US': `${en} command`, 'en-GB': `${en} command` });
    return c.data.toJSON();
  });
}
const prefixCooldown = new Map();

// Slash komutunun seçenek tanımını kullanarak yazılan argümanları doğrular
async function parseArgs(m, data, words) {
  const defs = data.toJSON().options || [], values = {};
  const usage = `Kullanım: N!${data.name} ${defs.map((d) => (d.required ? `<${d.name}>` : `[${d.name}]`)).join(' ')}`;
  const mention = /^(?:<@!?)?(\d{17,20})>?$/;
  let person;
  if (defs.some((d) => d.type === 6)) {
    const at = words.findIndex((w) => mention.test(w));
    if (at >= 0) [person] = words.splice(at, 1);
  }
  for (const [n, d] of defs.entries()) {
    const rest = d.type === 3 && n === defs.length - 1;
    const raw = d.type === 6 ? person : rest ? words.splice(0).join(' ') : words.shift();
    if (!raw) { if (d.required) fail(usage); continue; }
    if (d.choices) {
      const side = d.name === 'yuz' && { h: 'yazi', heads: 'yazi', t: 'tura', tails: 'tura' }[plain(raw)];
      const c = d.choices.find((x) => plain(x.name) === (side || plain(raw)) || plain(String(x.value)) === (side || plain(raw)));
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
    await m.reply(customReply(own)).catch(console.error);
    return true;
  }
  const words = m.content.slice(PREFIX.length).trim().split(/\s+/);
  const typed = plain(words.shift() || '');
  const name = ALIASES.get(typed) || typed;
  if (!PREFIXED.has(name)) {
    const own = (await cfg(m.guildId)).custom?.find((x) => x.name === typed);
    if (!own) return false;
    await m.reply(customReply(own)).catch(console.error);
    return true;
  }
  const key = `${m.guildId}:${m.author.id}`;
  if (Date.now() - (prefixCooldown.get(key) || 0) < 2000) return true;
  prefixCooldown.set(key, Date.now());
  let sent; // animasyonlu komutlar aynı mesajı düzenler
  const reply = async (p) => {
    const payload = await loc(m.guildId, p);
    return sent ? sent.edit(payload) : (sent = await m.reply(payload));
  };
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
  await askLanguage(m.guildId, m.channel);
  return true;
}
async function sendReminders() {
  const due = await col('reminders').find({ at: { $lte: Date.now() } }).toArray();
  for (const r of due) {
    await col('reminders').deleteOne({ _id: r._id });
    const payload = { content: `⏰ <@${r.u}> Hatırlatma: ${r.text}`, allowedMentions: { users: [r.u] } };
    const ch = await client.channels.fetch(r.c).catch(() => null);
    const sent = await ch?.send(await loc(r.g, payload)).catch(() => null);
    if (!sent) await client.users.send(r.u, payload).catch(() => {});
  }
}

/* ───────────── Etkileşimler ───────────── */
client.on(Events.InteractionCreate, async (i) => {
  if (!i.inCachedGuild() || !(i.isChatInputCommand() || i.isButton() || i.isModalSubmit())) return;
  try {
    if (!dbReady) fail('Bot henüz hazır değil.');
    // Tüm cevaplar sunucu diline çevrilir
    const isLang = (await cfg(i.guildId)).lang === 'en';
    if (isLang) for (const method of ['reply', 'editReply', 'followUp']) {
      const original = i[method]?.bind(i);
      if (original) i[method] = (p) => original(translate(p));
    }
    if (i.isModalSubmit()) return void await application(i, 'form');
    if (i.isButton()) {
      const [kind, arg, extra] = i.customId.split(':');
      if (kind === 'lang') {
        await need(i, P.ManageGuild);
        await setLanguage(i.guildId, arg);
        return void await i.update({ embeds: [embed('🌍 Dil / Language', arg === 'en' ? '✅ Language set to English. Change it with /dil.' : '✅ Dil Türkçe. /dil ile değiştirebilirsin.')], components: [] });
      }
      if (kind === 'panel') return void await panelToggle(i, arg);
      if (kind === 'app') return void await application(i, arg, extra);
      if (kind === 'ticket') await (arg === 'open' ? ticketOpen(i) : ticketClose(i));
      else if (kind === 'gw') await gwJoin(i, arg);
      else if (kind === 'sug') await vote(i, arg);
      return;
    }
    const c = commands.get(i.commandName);
    if (!c) return;
    await i.deferReply(c.ephemeral ? { flags: E } : {});
    await c.run(i);
    if (i.commandName !== 'dil') await askLanguage(i.guildId, i.channel);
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
  const warn = await m.channel.send(await loc(m.guildId, { embeds: [embed('🛡️ Koruma', `${m.author}, ${why} engellendi.`, 0xed4245)] })).catch(() => null);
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
    await m.reply(await loc(g, { embeds: [embed('👋 Tekrar hoş geldin', 'AFK modun kapatıldı.', 0x57f287)] }));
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
    if (d && levelOf(d.xp) > levelOf(d.xp - gain)) await m.channel.send(await loc(g, { embeds: [embed('🎉 Seviye Atladın!', `${m.author}, **${levelOf(d.xp)}. seviyeye** ulaştın!`, 0xfee75c).setThumbnail(m.author.displayAvatarURL())] }));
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
  client.user.setActivity({ name: 'komutlar', state: 'n!yardım | n!help', type: ActivityType.Custom });
  await client.application.edit({ description: '🤖 Çok amaçlı bot · Multipurpose bot\n📖 n!yardım | n!help\n🎰 n!s all | n!cf all\n🌍 /dil' })
    .catch((e) => console.error('Profil açıklaması güncellenemedi:', e.message));
  try {
    const list = slashList();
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
module.exports = { client, commands, initDb, runPrefix, col, hasSwear, cfg, setCfg, english, slashList, playNext };
