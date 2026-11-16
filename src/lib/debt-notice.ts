import { query } from './db';
import { dayMonth, daysUntil, money, plural, todayISO } from './format';
import { unsubToken } from './mail';
import { debtors, unpaidCharges } from './studio';

/**
 * Напоминание про неоплаченные занятия. До сих пор бот про долг молчал:
 * он говорит только про абонемент, а неоплаченные занятия показывает
 * лишь тому, кто сам спросит командой /pay. В итоге человек узнаёт о
 * долге, когда тот вырастет: шесть занятий подряд — это шестьсот
 * шекелей и неприятный разговор вместо двух спокойных.
 *
 * Канал тот же, что у абонемента: кто в боте — получает сообщение, у
 * кого бота нет — письмо.
 */

/** От скольких занятий напоминаем. Одно-два — обычное дело, не повод. */
const MIN_LESSONS = 3;

/** Или с какого возраста долга: ходит раз в неделю, долг копится медленно. */
const MIN_DAYS = 14;

/** Чаще раза в неделю про одно и то же не пишем. */
export function weekKey(today = todayISO()): string {
  const [y, m, d] = today.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  // Понедельник этой недели: воскресенье у телеграма и у студии разное,
  // а ключу нужен просто один и тот же день для всей недели.
  const shift = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - shift);
  return date.toISOString().slice(0, 10);
}

export type DebtTarget = {
  userId: string;
  name: string | null;
  email: string;
  chatId: string | null;
  lessons: number;
  amount: number;
  currency: string;
  since: string;
};

/**
 * Кому пора напомнить. Заявленные наличными занятия долгом остаются:
 * деньги за них ещё не подтверждены, но человек уже сказал, что отдал,
 * — поэтому их исключаем, иначе напоминание выглядит недоверием.
 */
export async function debtTargets(today = todayISO()): Promise<DebtTarget[]> {
  const rows = await debtors();
  const out: DebtTarget[] = [];
  for (const d of rows) {
    const old = -daysUntil(d.since, today);
    if (d.lessons < MIN_LESSONS && old < MIN_DAYS) continue;

    const charges = await unpaidCharges(d.owner_id);
    // Всё заявлено наличными — ждём подтверждения, а не напоминаем.
    if (charges.length > 0 && charges.every((c) => c.declared)) continue;

    const who = await query<{ email: string; chat: string | null; optout: boolean }>(
      `select email::text as email, tg_chat_id::text as chat,
              mail_optout_at is not null as optout
         from users where id = $1`, [d.owner_id]);
    const u = who[0];
    if (!u) continue;
    // Бота нет и от писем отписан — сказать нечем, и это его право.
    if (!u.chat && u.optout) continue;

    out.push({
      userId: d.owner_id,
      name: d.name,
      email: u.email,
      chatId: u.chat,
      lessons: d.lessons,
      amount: Math.round(Number(d.amount)),
      currency: d.currency,
      since: d.since,
    });
  }
  return out;
}

export function debtCampaign(t: DebtTarget, today = todayISO()): string {
  return `debt:${t.userId}:${weekKey(today)}`;
}

/** Строки «когда · кто · сколько»: по ним видно, откуда взялась сумма. */
async function debtLines(userId: string): Promise<string[]> {
  const charges = await unpaidCharges(userId);
  return charges.map((c) => `${dayMonth(c.held_on)} · ${c.who} · ${
    money(c.amount, c.currency)}${c.declared ? ' · заявлено' : ''}`);
}

/** Сообщение в бот. */
export async function debtBotText(t: DebtTarget, origin: string): Promise<string> {
  const lines = await debtLines(t.userId);
  return [
    `За занятия с ${dayMonth(t.since)} накопилось ${t.lessons} ${
      plural(t.lessons, 'неоплаченное занятие', 'неоплаченных занятия',
        'неоплаченных занятий')} на ${money(t.amount, t.currency)}.`,
    '',
    ...lines,
    '',
    `Оплатить: ${origin}/account/pay`,
    '',
    'Там же можно сказать, что отдали наличными, — Варя подтвердит.',
  ].join('\n');
}

export type Letter = { subject: string; text: string; html: string };

/** Письмо тем, у кого бота нет. */
export async function debtLetter(t: DebtTarget, origin: string): Promise<Letter> {
  const lines = await debtLines(t.userId);
  const first = (t.name ?? '').trim().split(/\s+/)[0];
  const hello = first ? `Здравствуйте, ${first}.` : 'Здравствуйте.';
  const unsub = `${origin}/unsubscribe?email=${encodeURIComponent(t.email)}`
    + `&token=${unsubToken(t.email)}`;
  const head = `За занятия с ${dayMonth(t.since)} накопилось ${t.lessons} ${
    plural(t.lessons, 'неоплаченное занятие', 'неоплаченных занятия', 'неоплаченных занятий')}`
    + ` на ${money(t.amount, t.currency)}.`;

  return {
    subject: 'Неоплаченные занятия',
    text: [
      hello,
      '',
      head,
      '',
      ...lines,
      '',
      `Оплатить: ${origin}/account/pay`,
      'Там же можно сказать, что отдали наличными, — Варя подтвердит.',
      '',
      'Варя',
      '',
      `Отказаться от таких писем: ${unsub}`,
    ].join('\n'),
    html: letterHtml({ hello, head, lines, origin, unsub }),
  };
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] as string));
}

function letterHtml(p: {
  hello: string; head: string; lines: string[]; origin: string; unsub: string;
}): string {
  const para = 'margin:0 0 18px;font-size:16px;line-height:1.75;color:#1a1a2e';
  const row = 'margin:0 0 8px;font-size:14px;line-height:1.6;color:#333';
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f0fa">
<div style="max-width:560px;margin:0 auto;padding:40px 28px;background:#ffffff;font-family:Georgia,serif">
  <p style="font-size:11px;letter-spacing:.3em;text-transform:uppercase;color:#666;margin:0 0 32px">
    Re.Create.Art · Варя Перлина
  </p>
  <p style="${para}">${esc(p.hello)}</p>
  <p style="${para}">${esc(p.head)}</p>
  <div style="border-left:3px solid #e91e8c;background:#f5f0fa;padding:14px 16px;margin:0 0 24px">
    ${p.lines.map((l) => `<p style="${row}">${esc(l)}</p>`).join('\n    ')}
  </div>
  <p style="margin:0 0 20px">
    <a href="${p.origin}/account/pay"
       style="display:inline-block;padding:14px 28px;background:#e91e8c;color:#fff;
              font-size:13px;letter-spacing:.15em;text-transform:uppercase;
              text-decoration:none">Оплатить</a>
  </p>
  <p style="margin:0 0 6px;font-size:14px;line-height:1.7;color:#666">
    Там же можно сказать, что отдали наличными, — Варя подтвердит.
  </p>
  <p style="margin:24px 0 0;font-size:16px;color:#1a1a2e">Варя</p>
  <p style="margin:40px 0 0;padding-top:20px;border-top:1px solid #eee;
            font-size:12px;line-height:1.7;color:#999">
    Это письмо про занятия вашего ребёнка в студии.
    <a href="${p.unsub}" style="color:#999">Отказаться от таких писем</a>.
  </p>
</div>
</body></html>`;
}
