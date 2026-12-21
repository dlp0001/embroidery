import { STUDIO_TZ } from './time';

const MONTHS = ['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
const WEEKDAYS = ['воскресенье','понедельник','вторник','среда','четверг','пятница','суббота'];

/** "2026-03-11" → "11 марта". Дату разбираем вручную, чтобы не поймать сдвиг часового пояса. */
export function dayMonth(iso: string): string {
  const [, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}`;
}

/** "2026-09-22" → "22.09.26". Короткая дата: для строк, где важнее не читаемость, а длина. */
export function shortDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y.slice(2)}`;
}

export function weekdayDayMonth(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const name = WEEKDAYS[wd];
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}, ${d} ${MONTHS[m - 1]}`;
}

export function hhmm(time: string): string {
  return time.slice(0, 5);
}

export function money(amount: string | number, currency = 'ILS'): string {
  const raw = Number(amount);
  // Копейки в студии не ходят: суммы показываем целыми, половину округляем
  // вверх по модулю, как учили в школе. Дробными бывают только средние и
  // доли абонемента, и там десятые ничего не решают.
  const n = Math.sign(raw) * Math.round(Math.abs(raw));
  const sign = currency === 'ILS' ? '₪' : currency;
  // Тысячи отделяет узкий неразрывный пробел, сумму от знака валюты —
  // обычный неразрывный: ни то, ни другое не должно переноситься.
  const digits = n.toLocaleString('ru-RU').replace(/\u00a0/g, '\u202f');
  return `${digits}\u00a0${sign}`;
}

/** Сколько дней осталось до даты. Отрицательное — дата уже прошла. */
/** «23 сентября в 08:19» — для событий, у которых важен и час. */
export function dayAtTime(iso: string): string {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: STUDIO_TZ, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
  }).format(new Date(iso)).replace(', ', ' в ');
}

export function daysUntil(iso: string, from: string): number {
  const [ay, am, ad] = iso.split('-').map(Number);
  const [by, bm, bd] = from.split('-').map(Number);
  const a = Date.UTC(ay, am - 1, ad);
  const b = Date.UTC(by, bm - 1, bd);
  return Math.round((a - b) / 86400000);
}

/** Сдвиг даты на n дней. Через UTC, чтобы не поймать переход на летнее время. */
export function plusDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Сегодняшняя дата по времени студии, а не по времени сервера. */
export function todayISO(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: STUDIO_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/**
 * Во сколько день смены перестаёт принимать запись от родителей. Смена
 * идёт с утра, и к обеду состав нужен студии на руках: кто придёт, тому
 * готовят место и материалы, а не считают заново в дверях.
 */
export const EVENT_CLOSES_AT = 13;

/**
 * Закрыт ли день смены для родителя. Прошедший закрыт весь, сегодняшний —
 * после 13:00. Обычных занятий это не касается: у них правило другое.
 */
export function eventClosed(heldOn: string): boolean {
  const today = todayISO();
  if (heldOn !== today) return heldOn < today;
  return nowHM().hour >= EVENT_CLOSES_AT;
}

/** Часы и минуты по времени студии: от них зависит, здороваться утром или днём. */
export function nowHM(): { hour: number; hhmm: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: STUDIO_TZ, hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date());
  return { hour: Number(parts.slice(0, 2)), hhmm: parts };
}

/**
 * Ник в телеграме пишут как придётся: с «собакой», без неё, ссылкой
 * t.me или целым https. Приводим к одному виду — голому нику, «собаку»
 * дорисовываем при показе. Пусто — ника нет, это законно: поле необязательное.
 * ok = false — написано что-то, но на ник не похоже, и молча стирать это нельзя.
 */
export function telegramNick(raw: string): { ok: boolean; nick: string | null } {
  const bare = raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\//i, '')
    .replace(/^@/, '')
    .replace(/\/+$/, '');
  if (!bare) return { ok: true, nick: null };
  // Правила телеграма: латиница, цифры и подчёркивание, первый знак — буква,
  // всего от пяти до тридцати двух.
  if (!/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(bare)) return { ok: false, nick: null };
  return { ok: true, nick: bare };
}

/**
 * Телефон в профиле. Поле необязательное, поэтому пусто это не ошибка.
 * Формат не навязываем: у студии израильские номера, но пишут их и с
 * +972, и с нуля, и с дефисами, и с пробелами. Смотрим только на то,
 * похоже ли это вообще на номер, иначе вместо помощи получится придирка.
 *
 * ok = false — написано что-то, но на номер не похоже, и молча стирать
 * это нельзя.
 */
export function phoneNumber(raw: string): { ok: boolean; phone: string | null } {
  const value = raw.trim().replace(/\s+/g, ' ');
  if (!value) return { ok: true, phone: null };
  if (/[^\d+()\-. ]/.test(value)) return { ok: false, phone: null };
  const digits = value.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return { ok: false, phone: null };
  return { ok: true, phone: value };
}

/** Русские склонения: plural(2, 'занятие', 'занятия', 'занятий'). */
export function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

/**
 * С какого числа дней пакет становится дешевле поштучной оплаты.
 *
 * Считается по самим пакетам, а не пишется в тексте руками: пакеты Варя
 * меняет от смены к смене, и обещание «выгоднее с пяти дней» иначе
 * переживёт смену, к которой относилось.
 *
 * null — пакетов нет или ни один не дешевле дня по отдельности.
 */
export function packageFrom(
  dayPrice: number,
  offers: { lessons: number; price: number }[] | null,
): number | null {
  const cheaper = (offers ?? []).filter((o) => o.lessons > 0 && o.price < dayPrice * o.lessons);
  if (cheaper.length === 0) return null;
  return Math.min(...cheaper.map((o) => o.lessons));
}

/**
 * Сколько стоят столько дней смены. Если на это число дней есть пакет —
 * цена пакетная, иначе дни считаются по одному.
 *
 * Формула одна на всех: по ней родитель видит сумму на экране, по ней же
 * сервер считает, сколько списать. Иначе «шесть дней» на кнопке и «шесть
 * дней» в кассе однажды разойдутся.
 */
export function packCost(
  days: number,
  dayPrice: number,
  offers: { lessons: number; price: number }[] | null,
): number {
  const exact = (offers ?? []).find((o) => o.lessons === days);
  return exact ? exact.price : days * dayPrice;
}

/**
 * Чем меряется пакет: у смены — днями, у мастер-класса на один день —
 * людьми. Устроены они одинаково (пакет на три дня и пакет на троих —
 * одно и то же), но «оплатить 3 дня» там, где день один, просто враньё.
 */
export function packWord(sessions: number, n: number): string {
  return sessions > 1
    ? plural(n, 'день', 'дня', 'дней')
    : plural(n, 'человек', 'человека', 'человек');
}

/** «за день» или «с человека» — для цены за единицу. */
export function perWord(sessions: number): string {
  return sessions > 1 ? 'за день' : 'с человека';
}

/**
 * Чем отданы деньги напрямую, помимо карты. Слова одни и те же в реестре,
 * в кабинете родителя и в журнале, поэтому живут здесь, а не в billing:
 * про них знает и studio, а ему на billing ссылаться нельзя.
 */
export type PayMethod = 'cash' | 'transfer' | 'bit' | 'paybox';

export const WAY: Record<PayMethod, string> = {
  cash: 'наличными', transfer: 'переводом', bit: 'Bit', paybox: 'PayBox',
};

/**
 * Порядок в списках: сначала то, чем платят чаще. Биток идёт сразу за
 * наличными — на него приходится почти всё, что не касса, а банковский
 * перевод в студии редкость и стоит последним.
 */
export const WAYS: PayMethod[] = ['cash', 'bit', 'paybox', 'transfer'];

/**
 * Провайдер платежа отвечает ровно на один вопрос: кто принял деньги.
 * 'payplus' — банк через платёжную страницу, 'cash' — студия сама,
 * 'gift' — подарок, за которым денег нет вовсе. Чем именно отдали —
 * наличными, битом, пейбоксом, переводом — знает pay_method в самом
 * платеже, и только он.
 *
 * Раньше провайдер делил и то, и другое: принятое на счёт ложилось как
 * 'transfer'. Из-за этого одни и те же деньги выглядели по-разному в
 * зависимости от того, где их приняли, а журнал считал занятие,
 * оплаченное битом в «Оплатах», оплаченным картой и не давал его тронуть.
 */
export const BY_STUDIO = 'cash';

/**
 * Деньги с агорот. Студийные суммы круглые, и копейки там только мешают,
 * а чек из магазина — нет: в нём 320.60, и округление до шекеля в отчёте
 * о расходах превращается в копеечное враньё, которое потом не сходится
 * с выпиской.
 */
export function cents(amount: string | number, currency = 'ILS'): string {
  const n = Number(amount);
  const sign = currency === 'ILS' ? '₪' : currency;
  const digits = n.toLocaleString('ru-RU', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).replace(/ /g, ' ');
  return `${digits} ${sign}`;
}
