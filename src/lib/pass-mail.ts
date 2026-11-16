import { query } from './db';
import { dayMonth, daysUntil, money, plural, todayISO } from './format';
import { unsubToken } from './mail';
import { siteOrigin } from './site';
import { lessonPrice, PASS_WARN_DAYS } from './studio';
import { linkUrl } from './telegram';

/**
 * То же, что бот говорит про абонемент, но письмом — тем, у кого бота
 * нет. Про кончившиеся занятия и сгорающий срок человек иначе узнаёт
 * из долга в «Оплате», то есть недели через две и неприятно.
 *
 * Условия те же, что в passOutTargets и passEndsTargets, только наоборот
 * по телеграму. Кто в боте — получает сообщение и писем не получает:
 * одно и то же дважды раздражает сильнее, чем молчание.
 */

/** Ссылка привязки живёт две недели: письмо открывают не в тот же день. */
const BOT_LINK_DAYS = 14;

export type PassMail = {
  kind: 'out' | 'ends';
  userId: string;
  email: string;
  name: string | null;
  passId: string;
  lessonsTotal: number;
  left: number;
  validTo: string | null;
};

export async function passMailTargets(): Promise<PassMail[]> {
  return query<PassMail>(
    `select 'out' as "kind", u.id as "userId", u.email::text as email, u.name,
            p.id as "passId", p.lessons_total as "lessonsTotal", 0 as "left",
            p.valid_to::text as "validTo"
       from passes p
       join users u on u.id = p.owner_id
      where p.group_id is null
        and u.tg_chat_id is null
        and u.email is not null
        and u.mail_optout_at is null
        /* Бот говорит про истраченный абонемент в тот же вечер. Письмо
           ловит и тех, у кого срок уже вышел: про них бот молчал, и
           сказать некому было вовсе. Две недели — чтобы не писать про
           абонемент, о котором человек давно забыл. */
        and (p.valid_to is null or p.valid_to >= current_date - 14)
        and p.lessons_total <= (select count(*) from charges ch where ch.pass_id = p.id)
        and not exists (
          select 1 from passes q
           where q.owner_id = p.owner_id and q.group_id is null and q.id <> p.id
             and (q.valid_to is null or q.valid_to >= current_date)
             and q.lessons_total > (select count(*) from charges ch where ch.pass_id = q.id))
      union all
     select 'ends', u.id, u.email::text, u.name,
            p.id, p.lessons_total,
            (p.lessons_total - (select count(*) from charges ch where ch.pass_id = p.id))::int,
            p.valid_to::text
       from passes p
       join users u on u.id = p.owner_id
      where p.group_id is null
        and u.tg_chat_id is null
        and u.email is not null
        and u.mail_optout_at is null
        and p.valid_to is not null
        and p.valid_to >= current_date
        and p.valid_to <= current_date + $1::int
        and p.lessons_total > (select count(*) from charges ch where ch.pass_id = p.id)`,
    [PASS_WARN_DAYS],
  );
}

/**
 * Ключ рассылки: тот же, что у бота, плюс адрес. Повторно то же письмо
 * не уйдёт, а про новый абонемент или продлённый срок скажем снова.
 */
export function passCampaign(t: PassMail): string {
  return t.kind === 'out'
    ? `pass-out:${t.passId}:${t.lessonsTotal}`
    : `pass-ends:${t.passId}:${t.validTo}`;
}

export type Letter = { subject: string; text: string; html: string };

export async function passLetter(t: PassMail): Promise<Letter> {
  const origin = await siteOrigin();
  const price = await lessonPrice();
  const bot = await linkUrl(t.userId, BOT_LINK_DAYS * 24 * 60);
  const first = (t.name ?? '').trim().split(/\s+/)[0];
  const hello = first ? `Здравствуйте, ${first}.` : 'Здравствуйте.';
  const unsub = `${origin}/unsubscribe?email=${encodeURIComponent(t.email)}`
    + `&token=${unsubToken(t.email)}`;

  const what = t.kind === 'out'
    ? `В абонементе закончились занятия: все ${t.lessonsTotal} отмечены.`
      + ` Следующее занятие посчитается по базовой цене,`
      + ` ${money(price.amount, price.currency)}.`
    : endsLine(t);

  const text = [
    hello,
    '',
    what,
    '',
    `Новый абонемент: ${origin}/account/pay`,
    '',
    'Если удобнее получать такие напоминания в телеграме, подключите бота'
      + ' студии. Он же показывает расписание и записывает на занятие'
      + ' в одно нажатие:',
    bot ?? `${origin}/account/profile`,
    '',
    'Варя',
    '',
    `Отказаться от таких писем: ${unsub}`,
  ].join('\n');

  return {
    subject: t.kind === 'out' ? 'Абонемент закончился' : 'Абонемент скоро сгорит',
    text,
    html: letterHtml({ hello, what, origin, bot, unsub }),
  };
}

function endsLine(t: PassMail): string {
  const days = t.validTo ? daysUntil(t.validTo, todayISO()) : 0;
  const when = days === 0
    ? 'срок заканчивается сегодня'
    : `срок заканчивается через ${days} ${plural(days, 'день', 'дня', 'дней')},`
      + ` ${dayMonth(t.validTo as string)}`;
  return `В абонементе осталось ${t.left} ${
    plural(t.left, 'занятие', 'занятия', 'занятий')}, а ${when}.`
    + ' Неиспользованные занятия сгорают.';
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] as string));
}

function letterHtml(p: {
  hello: string; what: string; origin: string; bot: string | null; unsub: string;
}): string {
  const para = 'margin:0 0 18px;font-size:16px;line-height:1.75;color:#1a1a2e';
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f0fa">
<div style="max-width:560px;margin:0 auto;padding:40px 28px;background:#ffffff;font-family:Georgia,serif">
  <p style="font-size:11px;letter-spacing:.3em;text-transform:uppercase;color:#666;margin:0 0 32px">
    Re.Create.Art · Варя Перлина
  </p>
  <p style="${para}">${esc(p.hello)}</p>
  <p style="${para}">${esc(p.what)}</p>
  <p style="margin:0 0 28px">
    <a href="${p.origin}/account/pay"
       style="display:inline-block;padding:14px 28px;background:#e91e8c;color:#fff;
              font-size:13px;letter-spacing:.15em;text-transform:uppercase;
              text-decoration:none">Новый абонемент</a>
  </p>
  <p style="margin:0 0 6px;font-size:14px;line-height:1.7;color:#666">
    Если удобнее получать такие напоминания в телеграме,
    <a href="${p.bot ?? `${p.origin}/account/profile`}" style="color:#e91e8c">подключите бота студии</a>.
    Он же показывает расписание и записывает на занятие в одно нажатие.
  </p>
  <p style="margin:24px 0 0;font-size:16px;color:#1a1a2e">Варя</p>
  <p style="margin:40px 0 0;padding-top:20px;border-top:1px solid #eee;
            font-size:12px;line-height:1.7;color:#999">
    Это письмо про ваш абонемент в студии.
    <a href="${p.unsub}" style="color:#999">Отказаться от таких писем</a>.
  </p>
</div>
</body></html>`;
}

/**
 * Отправка. Место в журнале занимаем до письма: повторный запуск не
 * должен прислать то же дважды, а не ушедшее письмо не должно навсегда
 * занять ключ, поэтому при неудаче строку убираем.
 *
 * Возвращает, сколько ушло и кому: это пишется в лог крона.
 */
export async function sendPassMail(): Promise<{ sent: number; to: string[] }> {
  const to: string[] = [];
  for (const t of await passMailTargets()) {
    const campaign = passCampaign(t);
    const claimed = await query<{ email: string }>(
      `insert into mail_log (campaign, email, user_id) values ($1, $2, $3)
       on conflict (campaign, email) do nothing
       returning email`,
      [campaign, t.email, t.userId],
    );
    if (claimed.length === 0) continue;

    const letter = await passLetter(t);
    if (await sendMail(t.email, letter.subject, letter.html, letter.text)) {
      to.push(t.email);
    } else {
      await query('delete from mail_log where campaign = $1 and email = $2',
        [campaign, t.email]);
    }
  }
  return { sent: to.length, to };
}

async function sendMail(
  to: string, subject: string, html: string, text: string,
): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    // В разработке письма не уходят: текст видно в консоли.
    console.log(`\n  Письмо для ${to}: ${subject}\n${text}\n`);
    return process.env.NODE_ENV !== 'production';
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.MAIL_FROM ?? 'Варя · Re.Create.Art <info@re-create.art>',
        reply_to: process.env.MAIL_REPLY_TO ?? 'info@re-create.art',
        to,
        subject,
        html,
        text,
      }),
    });
    if (!res.ok) {
      console.error('pass-mail: resend', res.status, await res.text());
      return false;
    }
    return true;
  } catch (err) {
    console.error('pass-mail: письмо не ушло', err);
    return false;
  }
}
