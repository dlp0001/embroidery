import type { PoolClient } from 'pg';
import { one, query, tx } from './db';
import {
  BY_STUDIO, EVENT_CLOSES_AT, plural, WAY, type PayMethod,
} from './format';
import { logMoneyIn } from './ledger';

export type AttendanceStatus = 'present' | 'absent' | 'sick' | 'trial';

export type PassType = { lessons: number; price: number; months: number };

/**
 * Занятия бывают трёх видов. Обычные идут по кругу каждую неделю,
 * лагерь и мастер-класс — в свои дни, со своей ценой и своими пакетами.
 */
export type GroupKind = 'lesson' | 'camp' | 'event';

export const KIND_NAME: Record<GroupKind, string> = {
  lesson: 'занятия',
  camp: 'лагерь',
  event: 'мастер-класс',
};

/** Пакет дней внутри лагеря или мастер-класса: свой, не студийный абонемент. */
export type PassOffer = { lessons: number; price: number };

const DEFAULT_PASS_TYPES: PassType[] = [
  { lessons: 4, price: 360, months: 1 },
  { lessons: 8, price: 680, months: 2 },
];

/** Цена абонемента задана отдельно: он дешевле, чем те же занятия по одному. */
export async function passTypes(): Promise<PassType[]> {
  const row = await one<{ value: string }>(
    `select value from settings where key = 'pass_types'`,
  );
  if (!row?.value) return DEFAULT_PASS_TYPES;
  try {
    const parsed = JSON.parse(row.value) as PassType[];
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : DEFAULT_PASS_TYPES;
  } catch {
    return DEFAULT_PASS_TYPES;
  }
}

export type Participant = {
  id: string;
  name: string;
  kind: 'self' | 'child';
};

export async function getSetting(key: string, fallback: string): Promise<string> {
  const row = await one<{ value: string }>('select value from settings where key = $1', [key]);
  return row?.value ?? fallback;
}

/**
 * Цена занятия в этой группе. У лагеря и мастер-класса она своя, у
 * обычных занятий — общая студийная. Начисление всё равно запоминает
 * сумму у себя, так что прошлое от смены цены не меняется.
 */
export async function sessionPrice(
  sessionId: string,
): Promise<{ amount: number; currency: string }> {
  const row = await one<{ amount: string | null; currency: string | null }>(
    `select coalesce(g.price::text,
                     (select value from settings where key = 'studio_lesson_price')) as amount,
            (select value from settings where key = 'studio_currency') as currency
       from studio_sessions s join studio_groups g on g.id = s.group_id
      where s.id = $1`,
    [sessionId],
  );
  return { amount: Number(row?.amount ?? 100), currency: row?.currency ?? 'ILS' };
}

/**
 * Какие абонементы можно потратить на это занятие. Пакет, купленный в
 * лагерь, работает только в нём; обычный абонемент — только на обычных
 * занятиях. Одно правило на всё, чтобы деньги не списались не с того.
 */
/**
 * Кого вообще можно записать на это занятие. Семейное — для обоих: на
 * пряничные домики приходят с ребёнком, и платят там за человека, а не
 * за ребёнка, так что в журнале нужны и дети, и взрослые.
 *
 * Алиасы задаются, потому что в запросах группа зовётся то `g`, то `ses`.
 */
/** Детское, взрослое — или семейное, куда приходят вместе. */
export type Audience = 'kids' | 'adults' | 'family';

export function audienceFits(group = 'g', part = 'p'): string {
  return `((${group}.audience in ('adults', 'family') and ${part}.user_id is not null)
        or (${group}.audience in ('kids', 'family') and ${part}.child_id is not null))`;
}

export const PASS_FITS = `
  (ps.group_id = g.id or (ps.group_id is null and g.kind = 'lesson'))`;

/**
 * Абонемент ещё можно потратить на это занятие: он начался и был жив
 * либо в день занятия, либо жив до сих пор.
 *
 * Раньше смотрели только на сегодня — и день, отмеченный в журнале после
 * того, как срок вышел, не списывался с оплаченного пакета, а становился
 * долгом. На смене это выходило дорого: Варя отметила последние три дня
 * лагеря через два дня после его конца, и пять дней, за которые деньги
 * давно получены, превратились в долг на 1750 ₪.
 *
 * Сегодняшний срок оставлен рядом нарочно: абонемент, купленный после
 * занятия, по-прежнему закрывает его задним числом — так же, как это
 * делают `issuePass` с галочкой «погасить долги» и `coverCampDays`.
 *
 * Запрос рассчитан на алиас `ps` у passes и `g` у занятия с его днём.
 */
export const PASS_LIVE = `
  (ps.valid_from <= current_date
   and (ps.valid_to is null or ps.valid_to >= current_date or ps.valid_to >= g.held_on))`;

/**
 * Сколько дней ещё можно докупить в пакет смены. Два слагаемых:
 * дни смены, которые ещё впереди, и дни, на которые ребёнок уже сходил,
 * но они не закрыты ничем. Второе и делает докупку осмысленной после
 * смены: отхоженный сверх пакета день дешевле закрыть пакетной ценой,
 * чем разовой. Из суммы вычитаем то, что в пакете ещё не потрачено.
 *
 * Запрос рассчитан на алиас `p` у таблицы passes.
 */
export const PACK_ROOM = `
  greatest(
    coalesce((select count(*)::int from studio_sessions s
               where s.group_id = p.group_id and s.status <> 'cancelled'
                 and s.held_on >= current_date), 0)
    + coalesce((select count(*)::int from charges ch
                 join studio_sessions s2 on s2.id = ch.session_id
                where s2.group_id = p.group_id and ch.owner_id = p.owner_id
                  and ch.pass_id is null and ch.payment_id is null), 0)
    - (p.lessons_total - (select count(*)::int from charges c2 where c2.pass_id = p.id)),
    0)`;

/**
 * Пока у смены можно докупать дни. Месяц после конца: дольше держать
 * незачем, а в первые дни после смены как раз и считают, кто сколько
 * отходил сверх пакета.
 */
export const PACK_OPEN = `
  (g.ends_on is null or g.ends_on >= current_date - 30)`;

export async function lessonPrice(): Promise<{ amount: number; currency: string }> {
  const row = await one<{ amount: string | null; currency: string | null }>(
    `select max(value) filter (where key = 'studio_lesson_price') as amount,
            max(value) filter (where key = 'studio_currency') as currency
       from settings`,
  );
  return {
    amount: Number(row?.amount ?? 100),
    currency: row?.currency ?? 'ILS',
  };
}

/** Участники семьи: сам взрослый и его дети. */
export async function familyParticipants(userId: string): Promise<Participant[]> {
  return query<Participant>(
    `select p.id, coalesce(u.name, 'Я') as name, 'self' as kind
       from participants p join users u on u.id = p.user_id
      where p.user_id = $1 and u.attends
      union all
     select p.id, c.name, 'child' as kind
       from participants p
       join children c on c.id = p.child_id and c.archived_at is null
       join guardians g on g.child_id = c.id
      where g.user_id = $1
      order by kind desc, name`,
    [userId],
  );
}

export type PayWay = 'none' | 'cash' | 'pass' | 'gift';

/**
 * Отметка в журнале. Способ оплаты говорит, куда делись деньги: в руки
 * или на счёт, — и записывается всегда, чтобы отчёт не выдавал догадку
 * за запись. Чек — необязательная просьба поверх: если он назван, при
 * сохранении выписывается квитанция, и способ в ней точнее — бит и
 * пейбокс для iCount разные вещи, поэтому про них спрашиваем отдельно.
 */
export type Mark = {
  participantId: string;
  status: AttendanceStatus;
  pay?: PayWay;
  /** Куда делись деньги. Пусто — способа не назвали: у старого платежа его нет. */
  took?: 'cash' | 'transfer' | null;
  receipt?: PayMethod | null;
};

/**
 * Сохраняет журнал занятия. Деньги считаются здесь и только здесь:
 * присутствие заводит начисление, оно либо садится на абонемент,
 * либо остаётся долгом. Остальные статусы начисления снимают.
 */
export type SaveActor = { id: string };

export type SaveResult = {
  present: number;
  onPass: number;
  toDebt: number;
  cash: number;
  /** Подаренные занятия: прошли, но денег за них нет. */
  gift: number;
  /** Сколько уже проведённых строк переписали: это видно в реестре. */
  changed: number;
  /** Платежи, на которые просили чек. Выписывает их уже вызывающий. */
  bill: string[];
};

type ChargeRow = {
  id: string;
  participant_id: string;
  /** Пусто, пока ребёнка не привязали к взрослому: платить некому. */
  owner_id: string | null;
  pass_id: string | null;
  payment_id: string | null;
  /** Чек уже выписан: такую строку журнал больше не трогает. */
  billed: boolean;
  /** Чем закрыт платёж: наличные правятся руками, карта нет. */
  provider: string | null;
};

/**
 * Сохраняет журнал занятия. Деньги считаются здесь и только здесь.
 *
 * Всё, что можно, делается пакетом: база в другом городе, и полсотни
 * последовательных запросов складывались в заметную паузу. Поэтому
 * начисления, владельцы и абонементы читаются разом, а отметки
 * записываются одним запросом.
 */
export async function saveAttendance(
  sessionId: string,
  marks: Mark[],
  actor: SaveActor,
): Promise<SaveResult> {
  const { amount, currency } = await sessionPrice(sessionId);
  const ids = marks.map((m) => m.participantId);

  return tx(async (c) => {
    const stat: SaveResult = {
      present: 0, onPass: 0, toDebt: 0, cash: 0, gift: 0, changed: 0, bill: [],
    };
    if (ids.length === 0) return stat;

    // 1. Что уже начислено по этому занятию.
    const charges = new Map<string, ChargeRow>();
    const { rows: existing } = await c.query<ChargeRow>(
      `select ch.id, ch.participant_id, ch.owner_id, ch.pass_id, ch.payment_id,
              pay.provider,
              coalesce(pay.invoice_url is not null or pay.raw ? 'receipt', false) as billed
         from charges ch
         left join payments pay on pay.id = ch.payment_id
        where ch.session_id = $1 and ch.participant_id = any($2::uuid[])
        for update of ch`,
      [sessionId, ids],
    );
    for (const row of existing) charges.set(row.participant_id, row);

    // Строку с выписанным чеком не двигаем совсем: бумага ушла родителю и
    // в бухгалтерию, а отменить её из журнала нельзя. Такие отметки
    // пропускаем целиком, чтобы их не переписала и вкладка,
    // открытая до того, как чек появился.
    const live = marks.filter((m) => !charges.get(m.participantId)?.billed);
    if (live.length === 0) return stat;
    const liveIds = live.map((m) => m.participantId);

    // 2. Отметки — одним запросом на всех.
    await c.query(
      `insert into attendance (session_id, participant_id, status, marked_by)
       select $1, p, s, $4
         from unnest($2::uuid[], $3::text[]) as t(p, s)
       on conflict (session_id, participant_id)
       do update set status = excluded.status, marked_by = excluded.marked_by, marked_at = now()`,
      [sessionId, liveIds, live.map((m) => m.status), actor.id],
    );

    // 3. Кому выставлять счёт: для взрослого он сам, для ребёнка опекун.
    const needOwner = live
      .filter((m) => m.status === 'present' && !charges.has(m.participantId))
      .map((m) => m.participantId);
    const owners = new Map<string, string[]>();
    if (needOwner.length > 0) {
      const { rows } = await c.query<{ participant_id: string; owner_id: string }>(
        `select p.id as participant_id, coalesce(p.user_id, g.user_id) as owner_id
           from participants p
           left join guardians g on g.child_id = p.child_id
          where p.id = any($1::uuid[]) and coalesce(p.user_id, g.user_id) is not null
          order by p.id, g.user_id`,
        [needOwner],
      );
      for (const r of rows) {
        owners.set(r.participant_id, [...(owners.get(r.participant_id) ?? []), r.owner_id]);
      }
    }

    // 4. Свободные занятия в абонементах — тоже разом, с запасом на списание.
    //    Абонемент может понадобиться и там, где занятие уже посчитано:
    //    Варя вправе переставить оплату на абонемент задним числом.
    const candidates = [...new Set([
      ...[...owners.values()].flat(),
      ...live
        .filter((m) => m.status === 'present')
        .map((m) => charges.get(m.participantId)?.owner_id)
        .filter((id): id is string => Boolean(id)),
    ])];
    const passes = new Map<string, { id: string; left: number }[]>();
    if (candidates.length > 0) {
      const { rows } = await c.query<{ id: string; owner_id: string; left: number }>(
        `select ps.id, ps.owner_id,
                ps.lessons_total - (select count(*)::int from charges c where c.pass_id = ps.id) as left
           from passes ps
           cross join (select g2.id, g2.kind, s2.held_on from studio_sessions s2
                        join studio_groups g2 on g2.id = s2.group_id
                       where s2.id = $2) g
          where ps.owner_id = any($1::uuid[])
            and ${PASS_LIVE}
            and ${PASS_FITS}
          order by ps.valid_to nulls last, ps.created_at
          for update of ps`,
        [candidates, sessionId],
      );
      for (const r of rows) {
        if (r.left > 0) passes.set(r.owner_id, [...(passes.get(r.owner_id) ?? []), { id: r.id, left: r.left }]);
      }
    }

    /** Занимает одно занятие в абонементе владельца, если оно там есть. */
    const takePass = (ownerId: string): string | null => {
      const list = passes.get(ownerId);
      if (!list || list.length === 0) return null;
      const pass = list[0];
      pass.left--;
      if (pass.left <= 0) list.shift();
      return pass.id;
    };

    /** Возвращает занятие в абонемент: в тот же заход его можно отдать другому. */
    const givePass = (ownerId: string, passId: string): void => {
      const list = passes.get(ownerId) ?? [];
      const pass = list.find((p) => p.id === passId);
      if (pass) pass.left++;
      else list.unshift({ id: passId, left: 1 });
      passes.set(ownerId, list);
    };

    for (const mark of live) {
      let charge = charges.get(mark.participantId);
      const wasSettled = Boolean(charge && (charge.pass_id || charge.payment_id));
      if (wasSettled) stat.changed++;

      if (mark.status !== 'present') {
        if (charge) {
          // Подарок держится на нулевом платеже: пока он есть, начисление
          // не удалить, и снятая отметка оставила бы висеть пустой счёт.
          if (charge.provider === 'gift') {
            await dropGift(c, charge, amount, sessionId, actor.id);
            charge = { ...charge, payment_id: null, provider: null };
          }
          const wasCash = await dropCashPayment(c, sessionId, mark.participantId, actor.id);
          const { rowCount } = await c.query(
            `delete from charges where id = $1 and payment_id is null`, [charge.id]);
          if (rowCount) {
            await logMoneyIn(c, {
              kind: 'charge_removed', actorId: actor.id, ownerId: charge.owner_id,
              participantId: mark.participantId, sessionId, chargeId: charge.id,
              amount, currency, note: wasCash ? 'снята отметка, оплата отменена' : 'снята отметка',
            });
          }
        }
        continue;
      }

      stat.present++;
      const way: PayWay = mark.pay ?? 'none';

      if (!charge) {
        const list = owners.get(mark.participantId) ?? [];
        // Владелец — тот, у кого есть свободный абонемент, иначе первый.
        // Пусто — ребёнка привели без родителя: начисление ждёт плательщика.
        const owner = list.find((o) => (passes.get(o)?.length ?? 0) > 0) ?? list[0] ?? null;
        const passId = way === 'pass' && owner ? takePass(owner) : null;
        const inserted = await c.query<ChargeRow>(
          `insert into charges (participant_id, session_id, owner_id, amount, currency, pass_id)
           values ($1, $2, $3, $4, $5, $6)
           returning id, participant_id, owner_id, pass_id, payment_id,
                     false as billed, null::text as provider`,
          [mark.participantId, sessionId, owner, amount, currency, passId],
        );
        charge = inserted.rows[0];
        charges.set(mark.participantId, charge);
        await logMoneyIn(c, {
          kind: passId ? 'charge_on_pass' : 'charge_created',
          actorId: actor.id, ownerId: owner, participantId: mark.participantId,
          sessionId, chargeId: charge.id, passId, amount, currency,
          note: passId ? 'списано с абонемента'
            : owner ? 'занятие в долг'
            : 'занятие посчитано, плательщик пока не известен',
        });
      }

      // Выбрали другой способ — занятие возвращается в абонемент.
      if (way !== 'pass' && charge.pass_id) {
        const freed = charge.pass_id;
        await c.query('update charges set pass_id = null where id = $1', [charge.id]);
        if (charge.owner_id) givePass(charge.owner_id, freed);
        charge = { ...charge, pass_id: null };
        await logMoneyIn(c, {
          kind: 'charge_off_pass', actorId: actor.id, ownerId: charge.owner_id,
          participantId: mark.participantId, sessionId, chargeId: charge.id,
          passId: freed, amount, currency, note: 'занятие возвращено в абонемент',
        });
      }

      // Подарок сняли — начисление снова стоит своих денег. Делаем это
      // до всего остального: дальше код считает, что сумма настоящая.
      if (way !== 'gift' && charge.provider === 'gift') {
        await dropGift(c, charge, amount, sessionId, actor.id);
        charge = { ...charge, payment_id: null, provider: null };
      }

      /* Подарок: занятие прошло, денег за него нет. Начисление обнуляем
         и закрываем нулевым платежом — так оно не висит в долгах, видно
         родителю и не попадает в среднюю цену занятия. */
      if (way === 'gift') {
        if (charge.payment_id && charge.provider !== 'gift') {
          const wasCash = await dropCashPayment(c, sessionId, mark.participantId, actor.id);
          if (!wasCash) continue; // оплачено картой, руками не трогаем
          charge = { ...charge, payment_id: null, provider: null };
        }
        if (!charge.payment_id) {
          const pay = await c.query<{ id: string }>(
            `insert into payments (provider, user_id, amount, currency, status, purpose)
             values ('gift', $1, 0, $2, 'paid', 'studio_lesson') returning id`,
            [charge.owner_id, currency],
          );
          await c.query(
            'update charges set payment_id = $2, amount = 0 where id = $1',
            [charge.id, pay.rows[0].id],
          );
          charge = { ...charge, payment_id: pay.rows[0].id, provider: 'gift' };
          await logMoneyIn(c, {
            kind: 'gift', actorId: actor.id, ownerId: charge.owner_id,
            participantId: mark.participantId, sessionId, chargeId: charge.id,
            paymentId: pay.rows[0].id, amount: 0, currency,
            note: 'занятие подарено',
          });
        }
        stat.gift++;
        continue;
      }

      // Деньги приняли сами: заводим платёж. Способ и просьбу о чеке
      // кладём в сам платёж: по ним квитанция выпишется уже после
      // транзакции, а если iCount откажет, пометка останется и следующая
      // попытка подхватит её сама.
      if (way === 'cash') {
        const want = mark.receipt ?? null;
        // Способ чека точнее: «переводом» в отчёте и «битом» в квитанции
        // — это одни и те же деньги, просто бухгалтерии нужно подробнее.
        const method = want ?? mark.took ?? null;
        // Время просьбы нужно журналу: по нему он отличает «выписывается
        // прямо сейчас» от «просили давно, а чека нет».
        const detail = method
          ? JSON.stringify({
              pay_method: method,
              ...(want ? { receipt_wanted: 'yes', receipt_asked_at: new Date().toISOString() } : {}),
            })
          : null;
        if (!charge.payment_id) {
          const pay = await c.query<{ id: string }>(
            `insert into payments (provider, user_id, amount, currency, status, purpose, raw)
             values ('cash', $1, $2, $3, 'paid', 'studio_lesson', $4::jsonb) returning id`,
            [charge.owner_id, amount, currency, detail],
          );
          await c.query('update charges set payment_id = $2 where id = $1', [charge.id, pay.rows[0].id]);
          charge = { ...charge, payment_id: pay.rows[0].id, provider: 'cash' };
          await logMoneyIn(c, {
            kind: 'cash_taken', actorId: actor.id, ownerId: charge.owner_id,
            participantId: mark.participantId, sessionId, chargeId: charge.id,
            paymentId: pay.rows[0].id, amount, currency,
            note: want
              ? `оплачено ${WAY[want]}, 1 занятие, с чеком`
              : method
                ? `оплачено ${WAY[method]}, 1 занятие`
                : 'оплачено наличными или переводом, 1 занятие',
            details: want
              ? { pay_method: want, receipt: true }
              : method ? { pay_method: method } : undefined,
          });
        } else if (detail && charge.provider === 'cash') {
          // Деньги взяли раньше, чек попросили теперь — или он не вышел с
          // первого раза. Способ мог и поменяться: пишем тот, что назвали.
          // Молчим только тогда, когда ничего нового не сказали: иначе
          // каждое сохранение журнала писало бы в ленту денег пустую
          // строку про каждого, кто когда-то заплатил.
          const seen = await c.query<{ method: string | null }>(
            `select raw ->> 'pay_method' as method from payments where id = $1`,
            [charge.payment_id],
          );
          if (want || seen.rows[0]?.method !== method) {
            await c.query(
              `update payments set raw = coalesce(raw, '{}'::jsonb) || $2::jsonb where id = $1`,
              [charge.payment_id, detail],
            );
            await logMoneyIn(c, {
              kind: 'cash_taken', actorId: actor.id, ownerId: charge.owner_id,
              participantId: mark.participantId, sessionId, chargeId: charge.id,
              paymentId: charge.payment_id, amount, currency,
              note: want ? `запрошен чек, ${WAY[want]}` : `способ оплаты — ${WAY[method!]}`,
              details: want ? { pay_method: want, receipt: true } : { pay_method: method },
            });
          }
        }
        if (want && charge.payment_id && charge.provider === 'cash') {
          stat.bill.push(charge.payment_id);
        }
        stat.cash++;
        continue;
      }

      // Оплату сняли: платёж убираем.
      if (charge.payment_id) {
        const wasCash = await dropCashPayment(c, sessionId, mark.participantId, actor.id);
        if (!wasCash) continue; // оплачено картой, руками не трогаем
        charge = { ...charge, payment_id: null };
      }

      if (way === 'pass' && !charge.pass_id && charge.owner_id) {
        const passId = takePass(charge.owner_id);
        if (passId) {
          await c.query('update charges set pass_id = $2 where id = $1', [charge.id, passId]);
          charge = { ...charge, pass_id: passId };
          await logMoneyIn(c, {
            kind: 'charge_on_pass', actorId: actor.id, ownerId: charge.owner_id,
            participantId: mark.participantId, sessionId, chargeId: charge.id,
            passId, amount, currency, note: 'списано с абонемента',
          });
        }
      }

      // Было проведено, стало «не оплачено» — это тоже движение денег.
      if (way === 'none' && wasSettled && !charge.pass_id && !charge.payment_id) {
        await logMoneyIn(c, {
          kind: 'charge_created', actorId: actor.id, ownerId: charge.owner_id,
          participantId: mark.participantId, sessionId, chargeId: charge.id,
          amount, currency, note: 'занятие переведено в долг',
        });
      }

      if (charge.pass_id) stat.onPass++;
      else stat.toDebt++;
    }

    await c.query(
      `update studio_sessions set status = 'done', closed_at = now() where id = $1`,
      [sessionId],
    );
    return stat;
  });
}

/** Убирает прямой платёж с начисления. Возвращает true, если он там был. */
/**
 * Снимает подарок: начисление снова стоит своих денег. Нулевой платёж
 * удаляем целиком — он ничего не значил, кроме пометки «подарено».
 */
async function dropGift(
  c: PoolClient,
  charge: ChargeRow,
  amount: number,
  sessionId: string,
  actorId: string,
): Promise<void> {
  if (!charge.payment_id) return;
  await c.query(
    'update charges set payment_id = null, amount = $2 where id = $1',
    [charge.id, amount],
  );
  await logMoneyIn(c, {
    kind: 'gift_reverted', actorId, ownerId: charge.owner_id,
    participantId: charge.participant_id, sessionId, chargeId: charge.id,
    paymentId: charge.payment_id, amount, note: 'подарок снят, занятие снова платное',
  });
  await c.query('delete from payments where id = $1', [charge.payment_id]);
}

async function dropCashPayment(
  c: PoolClient,
  sessionId: string,
  participantId: string,
  actorId: string,
): Promise<boolean> {
  const { rows } = await c.query<{ payment_id: string; covers: number }>(
    `select ch.payment_id,
            (select count(*)::int from charges c2 where c2.payment_id = ch.payment_id) as covers
       from charges ch
       join payments p on p.id = ch.payment_id
      where ch.session_id = $1 and ch.participant_id = $2 and p.provider = 'cash'`,
    [sessionId, participantId],
  );
  if (rows.length === 0) return false;
  // Одним платежом в «Оплатах» закрывают сразу несколько занятий. Удалить
  // его отсюда значит снять оплату и с остальных — молча, у чужих дней.
  // Такие деньги правятся там же, где их приняли.
  if (rows[0].covers > 1) return false;
  await c.query('update charges set payment_id = null where session_id = $1 and participant_id = $2', [
    sessionId,
    participantId,
  ]);
  await logMoneyIn(c, {
    kind: 'cash_reverted', actorId, participantId, sessionId,
    paymentId: rows[0].payment_id, note: 'оплата отменена',
  });
  await c.query('delete from payments where id = $1', [rows[0].payment_id]);
  return true;
}

export type PassBalance = {
  id: string;
  lessons_total: number;
  used: number;
  left: number;
  valid_to: string | null;
  /** Пакет лагеря: тратится только в нём. У обычного абонемента пусто. */
  group_id: string | null;
  group_title: string | null;
  kind: GroupKind;
  /**
   * Цена докупаемого дня, если пакет можно продлить. Продлевают только
   * самый большой пакет смены: у меньших есть куда расти — следующий
   * пакет, и он выгоднее поштучных дней.
   */
  extra_price: number | null;
  /** Сколько дней ещё можно докупить: дальше конца смены смысла нет. */
  max_days: number;
  /** Срок вышел: тратить нечего, даже если занятия остались. */
  ended: boolean;
};

/**
 * Абонементы владельца. Список — это семья: абонемент покупает один
 * родитель, а тратится он на общих детей, и видеть его вправе оба.
 */
export async function passBalances(owner: string | string[]): Promise<PassBalance[]> {
  return query<PassBalance>(
    `select p.id, p.lessons_total, p.valid_to::text, p.group_id,
            (select g.title from studio_groups g where g.id = p.group_id) as group_title,
            coalesce((select g.kind from studio_groups g where g.id = p.group_id), 'lesson') as kind,
            (select count(*)::int from charges ch where ch.pass_id = p.id) as used,
            p.lessons_total - (select count(*)::int from charges ch where ch.pass_id = p.id) as left,
            /* Продлевается только самый большой пакет смены: пока есть
               пакет побольше, дешевле купить его. */
            (select g.extra_price::float from studio_groups g
              where g.id = p.group_id and g.extra_price is not null
                and g.active and ${PACK_OPEN}
                and p.lessons_total >= coalesce((
                      select max((o->>'lessons')::int)
                        from jsonb_array_elements(g.pass_offers) o), 0)) as extra_price,
            ${PACK_ROOM} as max_days,
            coalesce(p.valid_to < current_date, false) as ended
       from passes p
      where p.owner_id = any($1::uuid[])
        /* Недавно кончившиеся отдаём тоже: родителю надо видеть, что
           абонемент истёк, а не гадать, почему он пропал с экрана.
           Кому нужны только живые, тот отбирает по ended и left. */
        and (p.valid_to is null or p.valid_to >= current_date - 30)
      order by p.valid_to nulls last, p.created_at`,
    [[owner].flat()],
  );
}

export type UnpaidCharge = {
  id: string;
  held_on: string;
  /** Чьё это занятие: по нему долг сходится с пакетом той же смены. */
  group_id: string;
  group_title: string;
  /** Регулярное занятие, лагерь или мастер-класс: в списке долгов это видно. */
  kind: GroupKind;
  who: string;
  amount: string;
  currency: string;
  /** Родитель уже заявил, что заплатит напрямую, ждём подтверждения студии. */
  declared: boolean;
};

/**
 * Неоплаченные занятия. Список владельцев — это семья: долг у неё
 * общий, и закрыть его вправе любой из родителей, на кого бы журнал ни
 * записал само начисление.
 */
export async function unpaidCharges(owner: string | string[]): Promise<UnpaidCharge[]> {
  return query<UnpaidCharge>(
    `select ch.id, s.held_on::text, g.id as group_id, g.title as group_title, g.kind,
            ch.amount::text, ch.currency,
            coalesce(c.name, u.name, 'Я') as who,
            exists (
              select 1 from payments pay
               where pay.provider = 'cash' and pay.status = 'pending'
                 and pay.purpose = 'studio_debt'
                 and pay.raw -> 'charge_ids' ? ch.id::text
            ) as declared
       from charges ch
       join studio_sessions s on s.id = ch.session_id
       join studio_groups g on g.id = s.group_id
       join participants p on p.id = ch.participant_id
       left join children c on c.id = p.child_id
       left join users u on u.id = p.user_id
      where ch.owner_id = any($1::uuid[]) and ch.pass_id is null and ch.payment_id is null
      order by s.held_on`,
    [[owner].flat()],
  );
}

export type VisitRow = {
  session_id: string;
  held_on: string;
  group_title: string;
  kind: GroupKind;
  participant_id: string;
  who: string;
  status: AttendanceStatus;
  amount: string | null;
  currency: string | null;
  /** Чем закрыто: абонементом, платежом, подарком, ничем. */
  money: 'pass' | 'paid' | 'gift' | 'due' | 'none';
  /** Пакет смены, а не обычный абонемент. */
  pass_event: boolean;
  provider: string | null;
  pay_method: string | null;
  paid_at: string | null;
};

/**
 * История посещений семьи: свои занятия и детские.
 *
 * Показываем только то, что человека касается. «Был» — с суммой и тем,
 * чем занятие закрыто. «Не был» — только если на занятие записывались:
 * отметка «нет» стоит у всего состава группы, и без этого условия родитель
 * видел бы пропуски в днях, на которые никто и не собирался.
 *
 * Болезнь показываем всегда: её ставят руками, а значит, ребёнка ждали.
 */
export async function visitHistory(
  userId: string,
  filter: { participantId?: string; onlyDue?: boolean } = {},
): Promise<VisitRow[]> {
  return query<VisitRow>(
    `select a.session_id, s.held_on::text, g.title as group_title, g.kind,
            p.id as participant_id, coalesce(c.name, u.name, 'Я') as who, a.status,
            ch.amount::text, ch.currency,
            case when ch.pass_id is not null then 'pass'
                 when pay.provider = 'gift' then 'gift'
                 when ch.payment_id is not null then 'paid'
                 when ch.id is not null then 'due'
                 else 'none' end as money,
            (ps.group_id is not null) as pass_event,
            pay.provider, pay.raw ->> 'pay_method' as pay_method,
            coalesce((select max(me.at) from money_events me
                       where me.payment_id = ch.payment_id
                         and me.kind in ('payment_paid', 'cash_confirmed')),
                     pay.created_at)::text as paid_at
       from attendance a
       join studio_sessions s on s.id = a.session_id
       join studio_groups g on g.id = s.group_id
       join participants p on p.id = a.participant_id
       left join children c on c.id = p.child_id
       left join users u on u.id = p.user_id
       left join charges ch on ch.session_id = a.session_id and ch.participant_id = a.participant_id
       left join passes ps on ps.id = ch.pass_id
       left join payments pay on pay.id = ch.payment_id
       left join bookings b on b.session_id = a.session_id and b.participant_id = a.participant_id
      where (p.user_id = $1 or p.child_id in (select child_id from guardians where user_id = $1))
        and (a.status in ('present', 'trial', 'sick')
             or (a.status = 'absent' and b.status = 'booked'))
        and ($2::uuid is null or p.id = $2)
        and (not $3::boolean or (ch.id is not null and ch.pass_id is null and ch.payment_id is null))
      order by s.held_on desc, who`,
    [userId, filter.participantId ?? null, filter.onlyDue ?? false],
  );
}

/**
 * Создаёт занятия групп на несколько недель вперёд. Зовётся с каждого
 * открытия экрана, поэтому чаще раза в час не работает: иначе на каждый
 * показ страницы уходил бы тяжёлый запрос.
 */
/**
 * Досоздаёт занятия по расписанию групп на несколько недель вперёд.
 * Только вперёд: раньше подсыпалось ещё и 28 дней назад, и удалённое
 * прошлое возвращалось само собой. Разовое занятие задним числом
 * добавляется руками в календаре.
 */
export async function ensureSessions(weeksAhead = 6): Promise<number> {
  const fresh = await one<{ recent: boolean }>(
    `select value::timestamptz > now() - interval '1 hour' as recent
       from settings where key = 'sessions_filled_at'`,
  );
  if (fresh?.recent) return 0;

  const rows = await query<{ n: string }>(
    `with made as (
       insert into studio_sessions (group_id, held_on)
       select g.id, d::date
         from studio_groups g
         cross join generate_series(current_date,
                                    current_date + ($1 || ' weeks')::interval,
                                    interval '1 day') d
        where g.active and g.kind = 'lesson' and extract(isodow from d) = g.weekday
        on conflict (group_id, held_on) do nothing
       returning 1
     ), stamp as (
       insert into settings (key, value) values ('sessions_filled_at', now()::text)
       on conflict (key) do update set value = excluded.value
     )
     select 1 as n from made`,
    [String(weeksAhead)],
  );
  return rows.length;
}

export type UpcomingRow = {
  session_id: string;
  held_on: string;
  starts_at: string;
  group_id: string;
  group_title: string;
  participant_id: string;
  who: string;
  booked: boolean;
};

/**
 * Записывает или снимает запись. Место занимается только если оно есть:
 * на экране полный день не нажимается, но два родителя могут потянуться
 * к последнему месту одновременно, и решает это база, а не экран.
 */
/** Занятие уже прошло: сегодняшнее прошедшим не считаем. */
export async function sessionIsPast(sessionId: string): Promise<boolean> {
  const row = await one<{ past: boolean }>(
    'select held_on < current_date as past from studio_sessions where id = $1',
    [sessionId]);
  return row?.past ?? false;
}

/**
 * День смены закрыт для родителя: прошёл или сегодня уже за 13:00.
 * Считает база — у неё время студии; экран те же дни рисует серыми, но
 * вкладка могла провисеть открытой с утра.
 */
export async function eventBookingClosed(sessionId: string): Promise<boolean> {
  const row = await one<{ closed: boolean }>(
    `select (g.kind <> 'lesson'
             and (s.held_on < current_date
                  or (s.held_on = current_date and localtime >= time '13:00'))) as closed
       from studio_sessions s join studio_groups g on g.id = s.group_id
      where s.id = $1`,
    [sessionId],
  );
  return row?.closed ?? false;
}

/** Откуда пришло изменение записи: кабинет, журнал или бот. */
export type BookingVia = 'cabinet' | 'journal' | 'bot';
export type BookingBy = { userId: string | null; via: BookingVia };

/**
 * Кто и откуда менял запись — запоминаем: «кто снял запись» спрашивают
 * через неделю, когда никто уже не помнит.
 */
export async function setBooking(
  sessionId: string,
  participantId: string,
  booked: boolean,
  by: BookingBy,
): Promise<{ ok: boolean; reason?: string }> {
  // Из журнала состав правят и после закрытия: Варя видит, кто пришёл,
  // и это её право. Закрывается только запись родителем.
  if (by.via !== 'journal' && await eventBookingClosed(sessionId)) {
    return {
      ok: false,
      reason: `Запись на этот день уже закрыта: состав нужен студии к ${EVENT_CLOSES_AT}:00.`,
    };
  }

  if (booked) {
    const done = await tx(async (c) => {
      const { rows } = await c.query<{ capacity: number | null; taken: number }>(
        `select g.capacity,
                (select count(*)::int from bookings b
                  where b.session_id = s.id and b.status = 'booked'
                    and b.participant_id <> $2) as taken
           from studio_sessions s
           join studio_groups g on g.id = s.group_id
          where s.id = $1
          for update of s`,
        [sessionId, participantId],
      );
      const row = rows[0];
      if (!row) return false;
      if (row.capacity !== null && row.taken >= row.capacity) return false;
      await c.query(
        `insert into bookings (session_id, participant_id, status, changed_by, changed_via)
         values ($1, $2, 'booked', $3, $4)
         on conflict (session_id, participant_id)
         do update set status = 'booked', updated_at = now(), declined_at = null,
                       changed_by = $3, changed_via = $4`,
        [sessionId, participantId, by.userId, by.via],
      );
      return true;
    });
    if (!done) return { ok: false, reason: 'В этот день мест уже нет.' };
    return { ok: true };
  }
  {
    // Отказ заводит строку, даже если записи не было. «Не придёт» — это
    // ответ, а не пустота: бот спрашивает накануне, и надо уметь отличить
    // сказавшего «нет» от промолчавшего. Отменённая строка нигде не
    // считается: и места, и журнал смотрят только на 'booked'.
    await query(
      `insert into bookings (session_id, participant_id, status, changed_by, changed_via)
       values ($1, $2, 'cancelled', $3, $4)
       on conflict (session_id, participant_id)
       do update set status = 'cancelled', updated_at = now(),
                     changed_by = $3, changed_via = $4`,
      [sessionId, participantId, by.userId, by.via],
    );
    return { ok: true };
  }
}

/**
 * Родитель сказал «не придёт» — не просто снял запись, а ответил на
 * вопрос. Отдельная отметка, потому что для преподавателя это разные
 * вещи: отсутствие записи и обещание не прийти.
 *
 * Ставится только из вечернего вопроса. Снимается сама, когда человек
 * записывается обратно, — этим занимается setBooking.
 */
export async function markDeclined(sessionId: string, participantId: string): Promise<void> {
  await query(
    `update bookings set declined_at = now()
      where session_id = $1 and participant_id = $2 and status = 'cancelled'`,
    [sessionId, participantId]);
}

// ── Экран преподавателя ───────────────────────────────────

export type TeacherSession = {
  session_id: string;
  group_id: string;
  group_title: string;
  held_on: string;
  starts_at: string;
  status: string;
  audience: string;
  kind: GroupKind;
  /** Цена этого дня: у лагеря своя, у обычного занятия общая студийная. */
  price: string | null;
  /** Занятие идёт не в обычное время группы. */
  moved: boolean;
  people: number;
  marked: number;
};

/**
 * Занятия преподавателя за день. Без даты — за сегодня: так эту функцию
 * зовут с главной, и день студии берётся из базы, а не из часов сервера.
 */
export async function teacherSessions(
  teacherId: string | null, day?: string | null,
): Promise<TeacherSession[]> {
  return query<TeacherSession>(
    `select s.id as session_id, g.id as group_id, g.title as group_title,
            s.held_on::text, coalesce(s.starts_at, g.starts_at)::text as starts_at,
            s.status, g.audience, g.kind,
            (s.starts_at is distinct from null
             and s.starts_at is distinct from g.starts_at) as moved,
            coalesce(g.price::text,
                     (select value from settings where key = 'studio_lesson_price')) as price,
            (select count(*)::int
               from participants p
              where ${audienceFits()}
                and (exists (select 1 from preferred_days pd
                              where pd.participant_id = p.id and g.kind = 'lesson'
                                and pd.weekday = extract(isodow from s.held_on)::int)
                  or exists (select 1 from bookings b
                              where b.session_id = s.id and b.participant_id = p.id
                                and b.status = 'booked'))) as people,
            (select count(*)::int from attendance a where a.session_id = s.id) as marked
       from studio_sessions s
       join studio_groups g on g.id = s.group_id
      where ($1::uuid is null or g.teacher_id = $1)
        and s.held_on = coalesce($2::date, current_date)
        and s.status <> 'cancelled'
      order by coalesce(s.starts_at, g.starts_at)`,
    [teacherId, day ?? null],
  );
}

/** Ближайший день с занятиями впереди. Нужен, когда сегодня пусто. */
export async function nextSessions(teacherId: string | null): Promise<TeacherSession[]> {
  return query<TeacherSession>(
    `with soonest as (
       select min(s.held_on) as day
         from studio_sessions s
         join studio_groups g on g.id = s.group_id
        where ($1::uuid is null or g.teacher_id = $1)
          and s.held_on > current_date
          and s.status <> 'cancelled'
     )
     select s.id as session_id, g.id as group_id, g.title as group_title,
            s.held_on::text, coalesce(s.starts_at, g.starts_at)::text as starts_at,
            s.status, g.audience, g.kind,
            (s.starts_at is distinct from null
             and s.starts_at is distinct from g.starts_at) as moved,
            coalesce(g.price::text,
                     (select value from settings where key = 'studio_lesson_price')) as price,
            (select count(*)::int from participants p
              where ${audienceFits()}
                and (exists (select 1 from preferred_days pd
                              where pd.participant_id = p.id and g.kind = 'lesson'
                                and pd.weekday = g.weekday)
                  or exists (select 1 from bookings b
                              where b.session_id = s.id and b.participant_id = p.id
                                and b.status = 'booked'))) as people,
            (select count(*)::int from attendance a where a.session_id = s.id) as marked
       from studio_sessions s
       join studio_groups g on g.id = s.group_id
       join soonest on s.held_on = soonest.day
      where ($1::uuid is null or g.teacher_id = $1)
        and s.status <> 'cancelled'
      order by coalesce(s.starts_at, g.starts_at)`,
    [teacherId],
  );
}

/** Занятия прошлых дней, которые так и не отметили. */
export async function unclosedBefore(teacherId: string | null): Promise<TeacherSession[]> {
  return query<TeacherSession>(
    `select s.id as session_id, g.id as group_id, g.title as group_title,
            s.held_on::text, coalesce(s.starts_at, g.starts_at)::text as starts_at,
            s.status, g.audience,
            (select count(*)::int from participants p
              where ${audienceFits()}
                and (exists (select 1 from preferred_days pd
                              where pd.participant_id = p.id and g.kind = 'lesson'
                                and pd.weekday = g.weekday)
                  or exists (select 1 from bookings b
                              where b.session_id = s.id and b.participant_id = p.id
                                and b.status = 'booked'))) as people,
            0 as marked
       from studio_sessions s
       join studio_groups g on g.id = s.group_id
      where ($1::uuid is null or g.teacher_id = $1)
        and s.held_on < current_date
        and s.held_on > current_date - interval '30 days'
        and s.status <> 'cancelled'
        and not exists (select 1 from attendance a where a.session_id = s.id)
      order by s.held_on desc, coalesce(s.starts_at, g.starts_at)`,
    [teacherId],
  );
}

export type RosterRow = {
  participant_id: string;
  who: string;
  owner_id: string | null;
  status: AttendanceStatus | null;
  has_pass: boolean;
  on_pass: boolean;
  paid: boolean;
  cash: boolean;
  /** Этот платёж закрыл сразу несколько занятий: из журнала его не правят. */
  batch: boolean;
  /** Занятие подарено: денег нет и не будет. */
  gift: boolean;
  booked: boolean;
  preferred: boolean;
  /** Сколько раз этот день недели случался за восемь недель. */
  was: number;
  /** В скольких из них человек был в студии — на любом занятии дня. */
  came: number;
  /** Сколько раз был именно на этом занятии. */
  here: number;
  /** И сколько раз — на соседнем занятии того же дня. */
  there: number;
  /** В последний раз был именно здесь. Null — не был нигде. */
  last_here: boolean | null;
  /** Записан на соседнее занятие того же дня. */
  booked_other: boolean;
  /** Деньги уже проведены: менять может только суперадмин. */
  locked: boolean;
  /**
   * Чек: 'none' — не просили, 'sending' — просьба только что ушла и
   * квитанция выписывается, 'wanted' — просили давно, а её всё нет,
   * 'done' — выписана. Выписанный чек запирает строку насовсем.
   */
  receipt: 'none' | 'sending' | 'wanted' | 'done';
  receipt_url: string | null;
  /** Каким способом провели оплату, если про чек уже говорили. */
  pay_method: PayMethod | null;
};

export async function sessionRoster(sessionId: string): Promise<RosterRow[]> {
  return query<RosterRow>(
    `with ses as (
       select s.id, s.group_id, s.held_on, g.audience, g.kind,
              extract(isodow from s.held_on)::int as dow
         from studio_sessions s join studio_groups g on g.id = s.group_id
        where s.id = $1
     ),
     /* В журнале все, кто подходит занятию по типу: дети на детское,
        взрослые на взрослое. Кого ждём, решают записи и дни, но это
        только порядок в списке, а не право быть в нём.
        На мастер-класс приходят и те взрослые, кто обычно не ходит, —
        им хватает записи. */
     owned as (
       select p.id as participant_id,
              coalesce(ch.name, u.name, 'Я') as who,
              coalesce(p.user_id,
                       (select g.user_id from guardians g
                         where g.child_id = p.child_id order by g.user_id limit 1)) as owner_id
         from participants p
         cross join ses
         left join children ch on ch.id = p.child_id
         left join users u on u.id = p.user_id
        where ch.archived_at is null
          and ((ses.audience in ('adults', 'family') and p.user_id is not null
                and (u.attends or (ses.kind <> 'lesson' and exists (
                      select 1 from bookings b
                       where b.session_id = ses.id and b.participant_id = p.id
                         and b.status = 'booked'))))
            or (ses.audience in ('kids', 'family') and p.child_id is not null))
     )
     select o.participant_id, o.who, o.owner_id,
            a.status,
            coalesce((select count(*) from passes ps
                       cross join (select g2.id, g2.kind, s2.held_on from studio_sessions s2
                                    join studio_groups g2 on g2.id = s2.group_id
                                   where s2.id = $1) g
                       where ps.owner_id = o.owner_id
                         and ${PASS_LIVE}
                         and ${PASS_FITS}
                         and (select count(*) from charges c2 where c2.pass_id = ps.id) < ps.lessons_total
                     ) > 0, false) as has_pass,
            (c.pass_id is not null) as on_pass,
            (c.payment_id is not null) as paid,
            coalesce((select pay.provider = 'cash' from payments pay where pay.id = c.payment_id), false) as cash,
            coalesce((select count(*) from charges c2 where c2.payment_id = c.payment_id) > 1, false) as batch,
            coalesce((select pay.provider = 'gift' from payments pay where pay.id = c.payment_id), false) as gift,
            /* Квитанция выписывается уже после ответа страницы, поэтому
               первые секунды её честно ещё нет. Сказать в этот момент
               «не вышел» — соврать: она в дороге. */
            coalesce((select case
                        when pay.invoice_url is not null or pay.raw ? 'receipt' then 'done'
                        when pay.raw ->> 'receipt_wanted' = 'yes'
                             and coalesce((pay.raw ->> 'receipt_asked_at')::timestamptz,
                                          pay.created_at) > now() - interval '3 minutes'
                          then 'sending'
                        when pay.raw ->> 'receipt_wanted' = 'yes' then 'wanted'
                        else 'none' end
                        from payments pay where pay.id = c.payment_id), 'none') as receipt,
            (select pay.invoice_url from payments pay where pay.id = c.payment_id) as receipt_url,
            (select pay.raw ->> 'pay_method' from payments pay where pay.id = c.payment_id) as pay_method,
            (c.id is not null) as locked,
            /* Как часто человек бывает в студии в этот день недели.
               Считаем по дням, а не по занятиям: когда день разделён
               надвое, занятий вдвое больше, а ходит человек по-прежнему
               раз в неделю — и постоянный иначе выглядел бы редким.
               Болезнь приходом не считаем: намерение было, а занятия не
               случилось. */
            (select count(distinct s3.held_on)::int
               from studio_sessions s3
               join studio_groups g3 on g3.id = s3.group_id
               cross join ses
              where g3.kind = 'lesson' and g3.weekday = ses.dow
                and s3.status <> 'cancelled'
                and s3.held_on between ses.held_on - 56 and ses.held_on - 1) as was,
            (select count(distinct s3.held_on)::int
               from attendance a3
               join studio_sessions s3 on s3.id = a3.session_id
               join studio_groups g3 on g3.id = s3.group_id
               cross join ses
              where a3.participant_id = o.participant_id
                and g3.kind = 'lesson' and g3.weekday = ses.dow
                and s3.status <> 'cancelled' and a3.status in ('present', 'trial')
                and s3.held_on between ses.held_on - 56 and ses.held_on - 1) as came,
            /* А это про то, куда именно он ходит, когда занятий в дне
               два: сюда или к соседям. Окно короче: после перехода на
               другое время старый след должен выветриться за три недели,
               а не висеть два месяца. */
            (select count(*)::int from attendance a4
               join studio_sessions s4 on s4.id = a4.session_id
               cross join ses
              where a4.participant_id = o.participant_id
                and s4.group_id = ses.group_id
                and s4.status <> 'cancelled' and a4.status in ('present', 'trial')
                and s4.held_on between ses.held_on - 21 and ses.held_on - 1) as here,
            (select count(*)::int from attendance a5
               join studio_sessions s5 on s5.id = a5.session_id
               join studio_groups g5 on g5.id = s5.group_id
               cross join ses
              where a5.participant_id = o.participant_id
                and g5.kind = 'lesson' and g5.weekday = ses.dow and g5.id <> ses.group_id
                and s5.status <> 'cancelled' and a5.status in ('present', 'trial')
                and s5.held_on between ses.held_on - 21 and ses.held_on - 1) as there,
            /* Когда свежего следа нет совсем, смотрим, где человек был
               в последний раз: пропавший на месяц ходил куда-то вполне
               определённо, и показывать его в обоих журналах незачем.
               Пусто — не был нигде, это новенький, и тогда ждём в обоих. */
            /* Записался на соседнее занятие того же дня — значит там и
               будет. Запись это прямое слово семьи, и привычку она
               перевешивает. */
            exists (select 1 from bookings b2
                      join studio_sessions s7 on s7.id = b2.session_id
                      join studio_groups g7 on g7.id = s7.group_id
                      cross join ses
                     where b2.participant_id = o.participant_id and b2.status = 'booked'
                       and g7.kind = 'lesson'
                       and s7.held_on = ses.held_on and s7.id <> ses.id) as booked_other,
            ((select (array_agg(s6.group_id order by s6.held_on desc))[1]
                from attendance a6
                join studio_sessions s6 on s6.id = a6.session_id
                join studio_groups g6 on g6.id = s6.group_id
               where a6.participant_id = o.participant_id
                 and g6.kind = 'lesson' and g6.weekday = (select dow from ses)
                 and s6.status <> 'cancelled' and a6.status in ('present', 'trial')
                 and s6.held_on between (select held_on from ses) - 56
                                    and (select held_on from ses) - 1)
             = (select group_id from ses)) as last_here,
            coalesce(b.status = 'booked', false) as booked,
            exists (select 1 from preferred_days pd cross join ses
                     where pd.participant_id = o.participant_id and pd.weekday = ses.dow
                       and ses.kind = 'lesson') as preferred
       from owned o
       left join attendance a on a.session_id = $1 and a.participant_id = o.participant_id
       left join charges c on c.session_id = $1 and c.participant_id = o.participant_id
       left join bookings b on b.session_id = $1 and b.participant_id = o.participant_id
      order by o.who`,
    [sessionId],
  );
}

export type SessionHead = {
  session_id: string;
  group_title: string;
  age_hint: string | null;
  held_on: string;
  starts_at: string;
  status: string;
  audience: string;
  teacher_id: string | null;
  kind: GroupKind;
  /** Цена этого дня: у лагеря своя. */
  price: string | null;
};

export async function sessionHead(sessionId: string): Promise<SessionHead | null> {
  return one<SessionHead>(
    `select s.id as session_id, g.title as group_title, g.age_hint,
            s.held_on::text, coalesce(s.starts_at, g.starts_at)::text as starts_at,
            s.status, g.audience, g.teacher_id, g.kind,
            coalesce(g.price::text,
                     (select value from settings where key = 'studio_lesson_price')) as price
       from studio_sessions s join studio_groups g on g.id = s.group_id
      where s.id = $1`,
    [sessionId],
  );
}

export type Debtor = {
  owner_id: string;
  name: string | null;
  email: string;
  lessons: number;
  amount: string;
  currency: string;
  since: string;
  who: string;
};

export type OwnerlessDue = {
  lessons: number;
  amount: string;
  currency: string;
  since: string;
  /** Чьи это занятия: имена детей, которых не к кому привязать. */
  who: string;
};

/**
 * Неоплаченное без плательщика. В список должников такое не попадает —
 * он строится по людям, а человека тут нет, — и занятие пропадало с
 * «Финансов», хотя в статистике честно стояло в «не оплачено». Одна и
 * та же сотня была долгом в одном окне и ничем в другом.
 */
export async function ownerlessDue(): Promise<OwnerlessDue | null> {
  const row = await one<OwnerlessDue>(
    `select count(*)::int as lessons, coalesce(sum(ch.amount), 0)::text as amount,
            coalesce(min(ch.currency), 'ILS') as currency,
            min(s.held_on)::text as since,
            coalesce(string_agg(distinct coalesce(c.name, 'без имени'), ', '), '') as who
       from charges ch
       join studio_sessions s on s.id = ch.session_id
       join participants p on p.id = ch.participant_id
       left join children c on c.id = p.child_id
      where ch.owner_id is null and ch.pass_id is null and ch.payment_id is null`,
  );
  return row && row.lessons > 0 ? row : null;
}

export async function debtors(): Promise<Debtor[]> {
  return query<Debtor>(
    `select ch.owner_id, u.name, u.email,
            count(*)::int as lessons,
            sum(ch.amount)::text as amount,
            min(ch.currency) as currency,
            min(s.held_on)::text as since,
            string_agg(distinct coalesce(c.name, pu.name, 'сам'), ', ') as who
       from charges ch
       join users u on u.id = ch.owner_id
       join studio_sessions s on s.id = ch.session_id
       join participants p on p.id = ch.participant_id
       left join children c on c.id = p.child_id
       left join users pu on pu.id = p.user_id
      where ch.pass_id is null and ch.payment_id is null
      group by ch.owner_id, u.name, u.email
      order by sum(ch.amount) desc`,
  );
}

// ── Расписание для родителя ───────────────────────────────

export type SlotRow = {
  session_id: string;
  held_on: string;
  starts_at: string;
  group_id: string;
  group_title: string;
  audience: Audience;
  kind: GroupKind;
  /** Цена дня: у лагеря и мастер-класса своя. */
  price: string;
  weekday: number | null;
  capacity: number | null;
  /** Занятие перенесли на другое время: родителю это надо видеть. */
  moved: boolean;
  /** Пакеты дней: нужны, чтобы сказать, с какого дня пакет выгоднее. */
  pass_offers: { lessons: number; price: number }[] | null;
  taken: number;
  participant_id: string;
  who: string;
  is_adult: boolean;
  booked: boolean;
  preferred: boolean;
  /** Ходит сюда: был на этом занятии за последний месяц. */
  went: boolean;
};

/** Общая часть запроса: кто из семьи на какое занятие может записаться. */
function slotsQuery(extra: string): string {
  return `select s.id as session_id, s.held_on::text,
            coalesce(s.starts_at, g.starts_at)::text as starts_at,
            (s.starts_at is distinct from null
             and s.starts_at is distinct from g.starts_at) as moved,
            g.id as group_id, g.title as group_title,
            g.audience, g.kind, g.weekday, g.capacity, g.duration_min, g.pass_offers,
            coalesce(g.price::text,
                     (select value from settings where key = 'studio_lesson_price')) as price,
            (select count(*)::int from bookings bb
              where bb.session_id = s.id and bb.status = 'booked') as taken,
            p.id as participant_id,
            coalesce(c.name, u.name, 'Я') as who,
            (p.user_id is not null) as is_adult,
            (b.id is not null and b.status = 'booked') as booked,
            (pd.weekday is not null) as preferred,
            /* «Возможно придёт» — это либо отмеченный день в профиле,
               либо привычка: был здесь на днях. Второе важнее, потому
               что профиль заполняют далеко не все. */
            exists (select 1 from attendance a
                      join studio_sessions s2 on s2.id = a.session_id
                     where a.participant_id = p.id and a.status = 'present'
                       and s2.group_id = g.id
                       and s2.held_on > current_date - 30) as went
       from studio_sessions s
       join studio_groups g on g.id = s.group_id and g.active
       join participants p on ${audienceFits()}
       left join children c on c.id = p.child_id
       left join users u on u.id = p.user_id
       left join bookings b on b.session_id = s.id and b.participant_id = p.id
       left join preferred_days pd on pd.participant_id = p.id and pd.weekday = g.weekday
      where (p.user_id = $1 or p.child_id in (select child_id from guardians where user_id = $1))
        and c.archived_at is null
        /* На мастер-класс записывается и взрослый, который обычно не ходит. */
        and (p.user_id is null or u.attends or g.kind <> 'lesson')
        and s.status <> 'cancelled'
        ${extra}
      order by s.held_on, coalesce(s.starts_at, g.starts_at), (p.user_id is not null) desc, who`;
}

export async function slotsForUser(userId: string, from: string, to: string): Promise<SlotRow[]> {
  return query<SlotRow>(
    slotsQuery('and s.held_on between $2::date and $3::date'),
    [userId, from, to],
  );
}

/**
 * Дни лагерей и мастер-классов впереди — все сразу, а не только на
 * ближайшую неделю. Смена начинается через месяц, и записываться на неё
 * удобнее одним списком, чем ходя по календарю день за днём.
 */
export async function eventSlotsForUser(userId: string): Promise<SlotRow[]> {
  return query<SlotRow>(
    slotsQuery(`and g.kind <> 'lesson' and s.held_on >= current_date`),
    [userId],
  );
}

export type FamilyMember = {
  participant_id: string;
  child_id: string | null;
  who: string;
  is_adult: boolean;
  attends: boolean;
  days: number[];
};

export async function familyWithDays(userId: string): Promise<FamilyMember[]> {
  return query<FamilyMember>(
    `select p.id as participant_id, p.child_id,
            coalesce(c.name, u.name, 'Я') as who,
            (p.user_id is not null) as is_adult,
            coalesce(u.attends, false) as attends,
            coalesce(array_agg(pd.weekday order by pd.weekday)
                     filter (where pd.weekday is not null), '{}') as days
       from participants p
       left join children c on c.id = p.child_id
       left join users u on u.id = p.user_id
       left join preferred_days pd on pd.participant_id = p.id
      where c.archived_at is null
        and (p.user_id = $1
             or p.child_id in (select child_id from guardians where user_id = $1))
      group by p.id, p.child_id, c.name, u.name, u.attends
      order by (p.user_id is not null) desc, coalesce(c.name, u.name)`,
    [userId],
  );
}

export async function addChild(userId: string, name: string): Promise<void> {
  await tx(async (c) => {
    const { rows } = await c.query<{ id: string }>(
      'insert into children (name) values ($1) returning id',
      [name],
    );
    await c.query('insert into guardians (child_id, user_id) values ($1, $2)', [rows[0].id, userId]);
    await c.query('insert into participants (child_id) values ($1)', [rows[0].id]);
  });
}

export async function renameChild(userId: string, childId: string, name: string): Promise<void> {
  await query(
    `update children set name = $3
      where id = $2 and exists (select 1 from guardians g where g.child_id = $2 and g.user_id = $1)`,
    [userId, childId, name],
  );
}

export async function setPreferredDay(
  participantId: string,
  weekday: number,
  on: boolean,
): Promise<void> {
  if (on) {
    await query(
      `insert into preferred_days (participant_id, weekday) values ($1, $2)
       on conflict do nothing`,
      [participantId, weekday],
    );
  } else {
    await query('delete from preferred_days where participant_id = $1 and weekday = $2', [
      participantId,
      weekday,
    ]);
  }
}

export type PublicEvent = {
  id: string;
  title: string;
  kind: GroupKind;
  audience: Audience;
  age_hint: string | null;
  starts_on: string;
  ends_on: string;
  starts_at: string;
  duration_min: number;
  weekdays: number[];
  price: string;
  pass_offers: PassOffer[] | null;
  capacity: number | null;
  /** Сколько дней в нём на самом деле: по ним считается пакет. */
  days: number;
};

/**
 * Лагеря и мастер-классы, о которых стоит рассказать на сайте: те, что
 * ещё не закончились. Страница живёт с этих данных, поэтому даты и цены
 * на ней всегда те же, что в кабинете.
 */
export async function publicEvents(): Promise<PublicEvent[]> {
  return query<PublicEvent>(
    `select g.id, g.title, g.kind, g.audience, g.age_hint,
            g.starts_on::text, g.ends_on::text, g.starts_at::text, g.duration_min,
            g.weekdays, g.price::text, g.pass_offers, g.capacity,
            (select count(*)::int from studio_sessions s
              where s.group_id = g.id and s.status <> 'cancelled') as days
       from studio_groups g
      where g.active and g.kind <> 'lesson'
        and g.starts_on is not null and g.ends_on is not null
        and g.ends_on >= current_date
      order by g.starts_on`,
  );
}

export type EventDay = {
  session_id: string;
  held_on: string;
  taken: number;
  capacity: number | null;
};

/** Дни смены для публичной страницы: с занятыми местами, без имён. */
export async function eventDays(groupId: string): Promise<EventDay[]> {
  return query<EventDay>(
    `select s.id as session_id, s.held_on::text, g.capacity,
            (select count(*)::int from bookings b
              where b.session_id = s.id and b.status = 'booked') as taken
       from studio_sessions s join studio_groups g on g.id = s.group_id
      where s.group_id = $1 and s.status <> 'cancelled'
      order by s.held_on`,
    [groupId],
  );
}

// ── Управление расписанием ────────────────────────────────

export type GroupRow = {
  id: string;
  title: string;
  teacher_id: string | null;
  weekday: number | null;
  starts_at: string;
  duration_min: number;
  room: string | null;
  audience: Audience;
  age_hint: string | null;
  capacity: number | null;
  active: boolean;
  people: number;
  kind: GroupKind;
  /** Своя цена дня. У обычных занятий её нет — берётся студийная. */
  price: string | null;
  /** Цена дня, докупаемого к самому большому пакету. */
  extra_price: string | null;
  pass_offers: PassOffer[] | null;
  starts_on: string | null;
  ends_on: string | null;
  weekdays: number[];
  /** Сколько дней уже заведено: у лагеря это его размер. */
  days: number;
};

export async function allGroups(): Promise<GroupRow[]> {
  return query<GroupRow>(
    `select g.id, g.title, g.teacher_id, g.weekday, g.starts_at::text, g.duration_min,
            g.room, g.audience, g.age_hint, g.capacity, g.active,
            g.kind, g.price::text, g.extra_price::text, g.pass_offers,
            g.starts_on::text, g.ends_on::text, g.weekdays,
            (select count(*)::int from studio_sessions s
              where s.group_id = g.id and s.status <> 'cancelled') as days,
            /* Те же люди, что и в журнале: скрытые дети и взрослые,
               которые сами не ходят, в счёт не идут. У лагеря дни недели
               не работают — там считаются записавшиеся. */
            case when g.kind = 'lesson' then
              (select count(*)::int from participants p
                 left join children ch on ch.id = p.child_id
                 left join users u on u.id = p.user_id
                where ch.archived_at is null
                  and ((g.audience = 'adults' and p.user_id is not null and u.attends)
                    or (g.audience = 'kids' and p.child_id is not null))
                  and exists (select 1 from preferred_days pd
                               where pd.participant_id = p.id and pd.weekday = g.weekday))
            else
              (select count(distinct b.participant_id)::int
                 from bookings b join studio_sessions s on s.id = b.session_id
                where s.group_id = g.id and b.status = 'booked')
            end as people
       from studio_groups g
      order by g.active desc, g.kind <> 'lesson', g.weekday nulls last, g.starts_at`,
  );
}

export async function teachers(): Promise<{ id: string; name: string | null; email: string }[]> {
  return query(
    `select u.id, u.name, u.email
       from users u
      where exists (
        select 1 from user_roles r
         where r.user_id = u.id and r.role in ('teacher', 'admin', 'superadmin'))
      order by coalesce(u.name, u.email)`,
  );
}

export type GroupInput = {
  title: string;
  weekday: number | null;
  startsAt: string;
  durationMin: number;
  audience: Audience;
  ageHint: string | null;
  capacity: number | null;
  room: string | null;
  teacherId: string | null;
  kind: GroupKind;
  price: number | null;
  extraPrice: number | null;
  passOffers: PassOffer[] | null;
  startsOn: string | null;
  endsOn: string | null;
  weekdays: number[];
};

const GROUP_COLS = [
  'title', 'weekday', 'starts_at', 'duration_min', 'audience', 'age_hint',
  'capacity', 'room', 'teacher_id', 'kind', 'price', 'pass_offers',
  'starts_on', 'ends_on', 'weekdays', 'extra_price',
];

function groupValues(input: GroupInput): unknown[] {
  return [
    input.title, input.weekday, input.startsAt, input.durationMin, input.audience,
    input.ageHint, input.capacity, input.room, input.teacherId, input.kind,
    input.price, input.passOffers ? JSON.stringify(input.passOffers) : null,
    input.startsOn, input.endsOn, input.weekdays, input.extraPrice,
  ];
}

export async function createGroup(input: GroupInput): Promise<string> {
  const row = await one<{ id: string }>(
    `insert into studio_groups (${GROUP_COLS.join(', ')})
     values (${GROUP_COLS.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
    groupValues(input),
  );
  return row!.id;
}

export async function updateGroup(id: string, input: GroupInput): Promise<void> {
  await query(
    `update studio_groups
        set ${GROUP_COLS.map((c, i) => `${c} = $${i + 2}`).join(', ')}
      where id = $1`,
    [id, ...groupValues(input)],
  );
}

export async function setGroupActive(id: string, active: boolean): Promise<void> {
  await query('update studio_groups set active = $2 where id = $1', [id, active]);
}

export type CalendarSession = {
  session_id: string;
  group_id: string;
  group_title: string;
  /** Детское занятие или взрослое: ребёнка записывают только на детское. */
  audience: Audience;
  /** Лагерь, мастер-класс или обычное занятие: в календаре у них своя точка. */
  kind: GroupKind;
  held_on: string;
  starts_at: string;
  status: string;
  /** Время этому дню поставили руками: идёт не тогда, когда обычно. */
  moved: boolean;
  /** Журнал закрыт: хоть одна отметка есть, неважно какая. */
  marked: number;
  /** Пришли: только те, у кого стоит «был». */
  came: number;
  /** Ждали: записанные на занятие плюс те, у кого этот день в профиле. */
  expected: number;
  /** Из них записались сами: сказали, что придут именно на это занятие. */
  booked: number;
};

export async function sessionsInRange(from: string, to: string): Promise<CalendarSession[]> {
  return query<CalendarSession>(
    `select s.id as session_id, g.id as group_id, g.title as group_title,
            s.held_on::text, coalesce(s.starts_at, g.starts_at)::text as starts_at,
            (s.starts_at is not null) as moved,
            s.status, g.audience, g.kind,
            (s.starts_at is distinct from null
             and s.starts_at is distinct from g.starts_at) as moved,
            (select count(*)::int from attendance a where a.session_id = s.id) as marked,
            (select count(*)::int from attendance a
              where a.session_id = s.id and a.status = 'present') as came,
            /* Кого ждали — ровно те, кто в журнале попадает в блок «ждём». */
            (select count(*)::int
               from participants p
               left join children ch on ch.id = p.child_id
               left join users u on u.id = p.user_id
              where ch.archived_at is null
                and ((g.audience = 'adults' and p.user_id is not null and u.attends)
                  or (g.audience = 'kids' and p.child_id is not null))
                and (exists (select 1 from preferred_days pd
                              where pd.participant_id = p.id and g.kind = 'lesson'
                                and pd.weekday = g.weekday)
                  or exists (select 1 from bookings b
                              where b.session_id = s.id and b.participant_id = p.id
                                and b.status = 'booked'))) as expected,
            (select count(*)::int
               from bookings b
               join participants p on p.id = b.participant_id
               left join children ch on ch.id = p.child_id
               left join users u on u.id = p.user_id
              where b.session_id = s.id and b.status = 'booked'
                and ch.archived_at is null
                and ((g.audience = 'adults' and p.user_id is not null and u.attends)
                  or (g.audience = 'kids' and p.child_id is not null))) as booked
       from studio_sessions s
       join studio_groups g on g.id = s.group_id
      where s.held_on between $1::date and $2::date
      order by s.held_on, coalesce(s.starts_at, g.starts_at)`,
    [from, to],
  );
}

/** Разовое занятие в произвольный день, вне обычного расписания группы. */
export async function addSession(groupId: string, heldOn: string): Promise<void> {
  await query(
    `insert into studio_sessions (group_id, held_on) values ($1, $2::date)
     on conflict (group_id, held_on) do update set status = 'planned'`,
    [groupId, heldOn],
  );
}

/**
 * Отмена занятия или возврат его в расписание.
 *
 * Прошедшее занятие с отметками отменить нельзя: по нему уже посчитаны
 * деньги, и «отменено» рядом с начисленным долгом — это не отмена, а
 * расхождение. Проверку держим здесь, в запросе, а не только на экране.
 */
/**
 * Время и состояние занятия до правки. Нужны, чтобы не рассылать
 * «занятие перенесли» тем, у кого ничего не изменилось: Варя может
 * нажать сохранить, ничего не поменяв.
 */
export async function sessionNow(
  id: string,
): Promise<{ at: string; status: string } | null> {
  // Отдаём действующее время, а не переопределение: снять переопределение
  // и попасть в обычное время группы значит не изменить ничего, и
  // рассылать по такому поводу нечего.
  return one<{ at: string; status: string }>(
    `select coalesce(s.starts_at, g.starts_at)::text as at, s.status
       from studio_sessions s join studio_groups g on g.id = s.group_id
      where s.id = $1`, [id]);
}

export async function setSessionStatus(id: string, status: 'planned' | 'cancelled'): Promise<boolean> {
  const rows = await query(
    `update studio_sessions s set status = $2
      where s.id = $1
        and ($2 <> 'cancelled'
             or s.held_on >= current_date
             or not exists (select 1 from attendance a where a.session_id = s.id))
      returning s.id`,
    [id, status]);
  return rows.length > 0;
}

/** Время одного занятия. null возвращает ему обычное время группы. */
export async function setSessionTime(id: string, startsAt: string | null): Promise<void> {
  await query('update studio_sessions set starts_at = $2 where id = $1', [id, startsAt]);
}

/**
 * Пересобирает будущие занятия группы под её текущий день и время.
 * Прошлое и всё, где уже есть отметки или деньги, не трогает.
 *
 * Обычная группа расставляется по кругу на несколько недель вперёд.
 * Лагерь и мастер-класс — ровно по своему периоду: сколько дней задано,
 * столько и будет, ни одним больше.
 */
export async function resyncGroupSessions(groupId: string, weeksAhead = 6): Promise<void> {
  await tx(async (c) => {
    // Сегодняшний день тоже пересобираем: правка расписания утром
    // должна убирать сегодняшнее занятие, а не оставлять его висеть
    // до завтра. Прошлое не трогаем, как и всё, где уже есть отметки,
    // деньги или записи.
    await c.query(
      `delete from studio_sessions s
        where s.group_id = $1
          and s.held_on >= current_date
          /* Перенесённый день не трогаем: время ему поставили руками. */
          and s.starts_at is null
          and not exists (select 1 from attendance a where a.session_id = s.id)
          and not exists (select 1 from charges ch where ch.session_id = s.id)
          and not exists (select 1 from bookings b where b.session_id = s.id
                            and b.status = 'booked')`,
      [groupId],
    );
    await c.query(
      `insert into studio_sessions (group_id, held_on)
       select g.id, d::date
         from studio_groups g
         cross join generate_series(
                      case when g.kind = 'lesson' then current_date
                           else greatest(g.starts_on, current_date) end,
                      case when g.kind = 'lesson'
                           then current_date + ($2 || ' weeks')::interval
                           else g.ends_on::timestamp end,
                      interval '1 day') d
        where g.id = $1 and g.active
          and (case when g.kind = 'lesson'
                    then extract(isodow from d) = g.weekday
                    else g.starts_on is not null and g.ends_on is not null
                         and (cardinality(g.weekdays) = 0
                              or extract(isodow from d)::int = any(g.weekdays))
               end)
       on conflict (group_id, held_on) do nothing`,
      [groupId, String(weeksAhead)],
    );
  });
}

// ── Абонементы ────────────────────────────────────────────

export type CabinetOwner = {
  id: string;
  name: string | null;
  email: string;
  /** Ведёт занятия: кабинета родителя у такого человека нет, есть журнал. */
  teaches: boolean;
};

/**
 * Все, у кого есть свой кабинет: родители, взрослые ученики и те, кто
 * ведёт занятия. Нужен, чтобы суперадмин мог открыть кабинет чужими
 * глазами — в том числе Вариными: у неё свои дети и свои оплаты.
 */
export async function cabinetOwners(): Promise<CabinetOwner[]> {
  return query<CabinetOwner>(
    `select u.id, u.name, u.email,
            exists (select 1 from user_roles r
                     where r.user_id = u.id and r.role = 'teacher') as teaches
       from users u
      where exists (select 1 from guardians g where g.user_id = u.id)
         or exists (select 1 from user_roles r where r.user_id = u.id)
      order by coalesce(u.name, u.email)`,
  );
}

export type PassOwner = { id: string; name: string | null; email: string; active_left: number };

/** Взрослые, кому можно продать абонемент: родители и взрослые ученики. */
export async function passOwners(): Promise<PassOwner[]> {
  return query<PassOwner>(
    `select u.id, u.name, u.email,
            coalesce((select sum(p.lessons_total - (select count(*) from charges c where c.pass_id = p.id))::int
                        from passes p
                       where p.owner_id = u.id
                         and (p.valid_to is null or p.valid_to >= current_date)), 0) as active_left
       from users u
      where exists (select 1 from guardians g where g.user_id = u.id)
         or exists (select 1 from user_roles r where r.user_id = u.id and r.role in ('parent', 'student'))
      order by coalesce(u.name, u.email)`,
  );
}

export type IssuePassInput = {
  ownerId: string;
  lessons: number;
  months: number;
  paid: PayMethod | 'unpaid';
  /** Нужен ли чек: за деньги в руки его выписывают только по просьбе. */
  receipt: boolean;
  coverDebt: boolean;
  /** Пакет лагеря принадлежит своей группе и тратится только в ней. */
  groupId?: string | null;
  /** Цена пакета, если она своя. Без неё считаем по студийной. */
  price?: number | null;
  /** Последний день пакета: у лагеря он заканчивается вместе с лагерем. */
  validTo?: string | null;
};

export type SaleOffer = {
  /** Ключ для формы: «» для студийного абонемента, иначе id группы. */
  groupId: string | null;
  groupTitle: string | null;
  kind: GroupKind;
  lessons: number;
  price: number;
  months: number;
  /** Последний день у пакета группы; у абонемента считается от покупки. */
  validTo: string | null;
  /** Цена одного дня в этой смене: нужна, чтобы объяснить, за что платят. */
  dayPrice: number | null;
};

/**
 * Всё, что сейчас можно продать: студийные абонементы и пакеты лагерей
 * и мастер-классов, которые ещё не кончились. Одно место, откуда берут
 * список и Варя в журнале, и родитель в кабинете.
 */
export async function saleOffers(): Promise<SaleOffer[]> {
  const [types, groups] = await Promise.all([
    passTypes(),
    query<{
      id: string; title: string; kind: GroupKind; pass_offers: PassOffer[] | null;
      ends_on: string | null; price: string | null;
    }>(
      `select g.id, g.title, g.kind, g.pass_offers, g.ends_on::text, g.price::text
         from studio_groups g
        where g.active and g.kind <> 'lesson' and g.pass_offers is not null
          and (g.ends_on is null or g.ends_on >= current_date)
        order by g.starts_on`,
    ),
  ]);

  const studio: SaleOffer[] = types.map((t) => ({
    groupId: null, groupTitle: null, kind: 'lesson' as const,
    lessons: t.lessons, price: t.price, months: t.months, validTo: null, dayPrice: null,
  }));

  const packs: SaleOffer[] = groups.flatMap((g) =>
    (g.pass_offers ?? []).map((o) => ({
      groupId: g.id, groupTitle: g.title, kind: g.kind,
      lessons: o.lessons, price: o.price, months: 0, validTo: g.ends_on,
      dayPrice: g.price === null ? null : Number(g.price),
    })),
  );

  return [...studio, ...packs];
}

export type PackQuote = {
  groupId: string;
  title: string;
  kind: GroupKind;
  /** Сколько дней покупают. */
  days: number;
  /** Во что это встанет: пакетная цена, если на столько дней есть пакет. */
  price: number;
  dayPrice: number | null;
  /** Больше дней, чем в смене, продавать нечего. */
  maxDays: number;
  validTo: string | null;
};

/**
 * Пакет на произвольное число дней. Пакеты, которые Варя завела смене, —
 * только опорные точки: пять дней стоят 1650, шесть — 1900. Всё, что
 * между и до, считается по дню. Так родитель может оплатить ровно те
 * дни, на которые записался, а не выбирать между «мало» и «много».
 *
 * Цену считает сервер, по своим числам: на экране её мог бы поправить
 * кто угодно.
 */
export async function packQuote(groupId: string, days: number): Promise<PackQuote | null> {
  if (!Number.isInteger(days) || days < 1) return null;
  const row = await one<{
    id: string; title: string; kind: GroupKind; day_price: string | null;
    pass_offers: PassOffer[] | null; valid_to: string | null; days: number;
  }>(
    `select g.id, g.title, g.kind, g.price::text as day_price, g.pass_offers,
            g.ends_on::text as valid_to,
            (select count(*)::int from studio_sessions s
              where s.group_id = g.id and s.status <> 'cancelled') as days
       from studio_groups g
      where g.id = $1 and g.active and g.kind <> 'lesson'
        and (g.ends_on is null or g.ends_on >= current_date)`,
    [groupId],
  );
  if (!row) return null;
  const offers = row.pass_offers ?? [];
  const dayPrice = row.day_price === null ? null : Number(row.day_price);
  // Дней в смене столько, сколько в ней занятий. Но если пакет заведён
  // больше смены, верим пакету: его цену Варя назначила руками.
  const maxDays = Math.max(row.days, ...offers.map((o) => o.lessons), 0);
  if (days > maxDays) return null;
  const exact = offers.find((o) => o.lessons === days);
  // Ни пакета ровно на столько дней, ни цены дня — считать нечем.
  if (!exact && dayPrice === null) return null;
  return {
    groupId: row.id, title: row.title, kind: row.kind, days,
    price: exact ? exact.price : dayPrice! * days,
    dayPrice, maxDays, validTo: row.valid_to,
  };
}

export type CampDue = {
  groupId: string;
  groupTitle: string;
  kind: GroupKind;
  dayPrice: number | null;
  offers: PassOffer[];
  /** Дней в смене всего. */
  days: number;
  /** Отмечено дней: по всем детям семьи, за всю смену. */
  booked: number;
  /** Дней куплено в пакетах. */
  packDays: number;
  /** Дней закрыто деньгами помимо пакета: разовой оплатой. */
  paidDays: number;
  validTo: string | null;
};

/**
 * Записались — и сколько за это должны. Считаем дни, а не деньги:
 * отмеченные дни против тех, за которые уже заплачено — пакетом или
 * по одному. Нужно затем, чтобы кнопка «оплатить» стояла там, где
 * записываются, а не только на «Оплате».
 */
export async function campDue(owner: string | string[]): Promise<CampDue[]> {
  const owners = [owner].flat();
  const rows = await query<{
    group_id: string; group_title: string; kind: GroupKind; day_price: string | null;
    pass_offers: PassOffer[] | null; days: number; booked: number;
    pack_days: number; paid_days: number; valid_to: string | null;
  }>(
    `with fam as (
       select p.id from participants p
         left join guardians gu on gu.child_id = p.child_id
        where p.user_id = any($1::uuid[]) or gu.user_id = any($1::uuid[]))
     select g.id as group_id, g.title as group_title, g.kind,
            g.price::text as day_price, g.pass_offers, g.ends_on::text as valid_to,
            (select count(*)::int from studio_sessions s
              where s.group_id = g.id and s.status <> 'cancelled') as days,
            (select count(*)::int from bookings b
               join studio_sessions s on s.id = b.session_id
              where s.group_id = g.id and s.status <> 'cancelled'
                and b.status = 'booked'
                and b.participant_id in (select id from fam)) as booked,
            coalesce((select sum(ps.lessons_total)::int from passes ps
                       where ps.group_id = g.id
                         and ps.owner_id = any($1::uuid[])), 0) as pack_days,
            (select count(*)::int from charges ch
               join studio_sessions s on s.id = ch.session_id
              where s.group_id = g.id and ch.owner_id = any($1::uuid[])
                and ch.pass_id is null and ch.payment_id is not null) as paid_days
       from studio_groups g
      where g.active and g.kind <> 'lesson'
        and (g.ends_on is null or g.ends_on >= current_date)
      order by g.starts_on`,
    [owners],
  );
  return rows.map((r) => ({
    groupId: r.group_id, groupTitle: r.group_title, kind: r.kind,
    dayPrice: r.day_price === null ? null : Number(r.day_price),
    offers: r.pass_offers ?? [], days: r.days, booked: r.booked,
    packDays: r.pack_days, paidDays: r.paid_days, validTo: r.valid_to,
  }));
}

/**
 * Выдаёт абонемент. При оплате наличными или переводом сразу заводит
 * платёж. Если попросили, гасит уже накопленные неоплаченные занятия:
 * самые старые вперёд, пока хватает занятий в пакете.
 */
export async function issuePass(
  input: IssuePassInput, byUser: string,
): Promise<{ covered: number; paymentId: string | null }> {
  const { amount, currency } = await lessonPrice();
  // Абонемент стоит своих денег; если пакет нестандартный, считаем по занятиям.
  const type = (await passTypes()).find((t) => t.lessons === input.lessons);
  const total = input.price ?? (type ? type.price : amount * input.lessons);
  const groupId = input.groupId ?? null;
  const groupTitle = groupId
    ? (await one<{ title: string }>('select title from studio_groups where id = $1', [groupId]))?.title ?? null
    : null;
  const what = groupTitle
    ? `${groupTitle}: пакет на ${input.lessons} ${plural(input.lessons, 'день', 'дня', 'дней')}`
    : `абонемент на ${input.lessons} ${plural(input.lessons, 'занятие', 'занятия', 'занятий')}`;

  return tx(async (c) => {
    let paymentId: string | null = null;
    if (input.paid !== 'unpaid') {
      const pay = await c.query<{ id: string }>(
        `insert into payments (provider, user_id, amount, currency, status, purpose, raw)
         values ($1, $2, $3, $4, 'paid', 'studio_pass', $5) returning id`,
        [BY_STUDIO, input.ownerId, total, currency,
         JSON.stringify({
           issued_by: byUser, lessons: input.lessons,
           group_id: groupId, group_title: groupTitle,
           // Способ нужен чеку: наличные, перевод и приложения —
           // в отчётности разные места.
           pay_method: input.paid,
           receipt_wanted: input.receipt ? 'yes' : 'no',
           receipt_asked_at: new Date().toISOString(),
         })],
      );
      paymentId = pay.rows[0].id;
    }

    const pass = await c.query<{ id: string }>(
      `insert into passes (owner_id, lessons_total, valid_from, valid_to, payment_id, group_id)
       values ($1, $2, current_date,
               coalesce($5::date, current_date + ($3 || ' months')::interval), $4, $6)
       returning id`,
      [input.ownerId, input.lessons, String(input.months), paymentId,
       input.validTo ?? null, groupId],
    );
    const passId = pass.rows[0].id;

    await logMoneyIn(c, {
      kind: 'pass_issued', actorId: byUser, ownerId: input.ownerId,
      passId, paymentId, amount: total, currency,
      note: `${what}, ${input.paid === 'unpaid' ? 'не оплачен' : WAY[input.paid]}`,
      details: { lessons: input.lessons, months: input.months, paid: input.paid, group_id: groupId },
    });

    let covered = 0;
    if (input.coverDebt) {
      // Гасим только то, на что этот пакет и годится: дни лагеря —
      // лагерным, обычные занятия — обычным абонементом.
      const debts = await c.query<{ id: string; amount: string }>(
        `select ch.id, ch.amount::text from charges ch
           join studio_sessions s on s.id = ch.session_id
           join studio_groups g on g.id = s.group_id
          where ch.owner_id = $1 and ch.pass_id is null and ch.payment_id is null
            and ($3::uuid is null and g.kind = 'lesson' or g.id = $3::uuid)
          order by s.held_on
          limit $2`,
        [input.ownerId, input.lessons, groupId],
      );
      for (const row of debts.rows) {
        await c.query('update charges set pass_id = $2 where id = $1', [row.id, passId]);
        await logMoneyIn(c, {
          kind: 'pass_covered_debt', actorId: byUser, ownerId: input.ownerId,
          chargeId: row.id, passId, amount: row.amount, currency,
          note: groupTitle ? 'день закрыт пакетом' : 'старое занятие закрыто абонементом',
        });
        covered++;
      }
    }
    return { covered, paymentId };
  });
}

export type ExtendOffer = {
  passId: string;
  ownerId: string;
  title: string;
  /** Цена одного докупаемого дня. */
  price: number;
  /** Сколько дней ещё можно докупить. */
  maxDays: number;
};

/**
 * Можно ли продлить этот пакет и почём. Отвечает только про пакеты смен,
 * у которых задана цена докупаемого дня и нет пакета побольше: пока он
 * есть, дешевле купить его.
 */
export async function extendOffer(
  passId: string, owner?: string | string[],
): Promise<ExtendOffer | null> {
  const row = await one<{
    owner_id: string; title: string; price: string; max_days: number;
  }>(
    `select p.owner_id, g.title, g.extra_price::text as price,
            ${PACK_ROOM} as max_days
       from passes p
       join studio_groups g on g.id = p.group_id
      where p.id = $1
        and ($2::uuid[] is null or p.owner_id = any($2::uuid[]))
        and g.kind <> 'lesson' and g.active and g.extra_price is not null
        and ${PACK_OPEN}
        and (p.valid_to is null or p.valid_to >= current_date - 30)
        and p.lessons_total >= coalesce((
              select max((o->>'lessons')::int) from jsonb_array_elements(g.pass_offers) o), 0)`,
    [passId, owner === undefined ? null : [owner].flat()],
  );
  if (!row || row.max_days < 1) return null;
  return {
    passId, ownerId: row.owner_id, title: row.title,
    price: Number(row.price), maxDays: row.max_days,
  };
}

/**
 * Докупает дни в уже купленный пакет смены. Пакет не заводится второй
 * раз: у семьи один пакет на смену, и он просто становится больше — так
 * же, как его и читают, «осталось 3 из 10».
 *
 * Деньги за докупленные дни — отдельный платёж, но он помнит, к какому
 * пакету относится: иначе в отчёте день по такому пакету считался бы по
 * старой цене, размазанной на большее число дней.
 */
/**
 * Закрывает свободными днями пакета уже отхоженное: начисления этой же
 * смены, которые не закрыты ни пакетом, ни деньгами, начиная с самых
 * старых. Зовётся сразу после докупки — иначе докупленные дни лежали бы
 * в пакете, а те самые дни, ради которых их покупали, висели бы долгом.
 */
export async function coverCampDays(
  c: PoolClient, passId: string, actorId: string | null,
): Promise<number> {
  const { rows: info } = await c.query<{
    owner_id: string; group_id: string | null; free: number;
  }>(
    `select p.owner_id, p.group_id,
            p.lessons_total - (select count(*)::int from charges ch
                                where ch.pass_id = p.id) as free
       from passes p where p.id = $1`,
    [passId],
  );
  const pass = info[0];
  if (!pass || !pass.group_id || pass.free < 1) return 0;

  // Валюту берём у самого начисления: у пакета своей нет, а в реестре
  // событие без валюты читается хуже, чем с ней.
  const { rows: debts } = await c.query<{ id: string; amount: string; currency: string }>(
    `select ch.id, ch.amount::text, ch.currency
       from charges ch
       join studio_sessions s on s.id = ch.session_id
      where s.group_id = $1 and ch.owner_id = $2
        and ch.pass_id is null and ch.payment_id is null
      order by s.held_on
      limit $3`,
    [pass.group_id, pass.owner_id, pass.free],
  );
  for (const row of debts) {
    await c.query('update charges set pass_id = $2 where id = $1', [row.id, passId]);
    await logMoneyIn(c, {
      kind: 'pass_covered_debt', actorId, ownerId: pass.owner_id,
      chargeId: row.id, passId, amount: row.amount, currency: row.currency,
      note: 'день закрыт докупленным',
    });
  }
  return debts.length;
}

export async function extendPass(
  input: {
    passId: string;
    days: number;
    price: number;
    paid: PayMethod | 'unpaid';
    /** Нужен ли чек: за деньги в руки его выписывают только по просьбе. */
    receipt: boolean;
  },
  byUser: string | null,
): Promise<{
  ok: boolean; reason?: string; total?: number; paymentId?: string;
  /** Сколько неоплаченных дней смены закрылось этими деньгами. */
  covered?: number;
}> {
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > 30) {
    return { ok: false, reason: 'Странное число дней.' };
  }

  return tx(async (c) => {
    const { rows } = await c.query<{
      id: string; owner_id: string; lessons_total: number;
      max_days: number; currency: string | null;
    }>(
      `select p.id, p.owner_id, p.lessons_total, p.group_id,
              ${PACK_ROOM} as max_days,
              (select value from settings where key = 'studio_currency') as currency
         from passes p where p.id = $1 for update`,
      [input.passId],
    );
    const pass = rows[0];
    if (!pass) return { ok: false, reason: 'Пакет не найден.' };
    /* Больше, чем есть куда потратить: дни впереди плюс уже отхоженные
       и не закрытые. Остальное сгорело бы вместе со сменой. */
    if (input.days > pass.max_days) {
      return {
        ok: false,
        reason: pass.max_days < 1
          ? 'В пакете уже оплачены все дни этой смены.'
          : `Докупить можно не больше ${pass.max_days} ${plural(pass.max_days, 'дня', 'дней', 'дней')}.`,
      };
    }

    const currency = pass.currency ?? 'ILS';
    const sum = input.price * input.days;

    let paymentId: string | null = null;
    if (input.paid !== 'unpaid') {
      const pay = await c.query<{ id: string }>(
        `insert into payments (provider, user_id, amount, currency, status, purpose, raw)
         values ($1, $2, $3, $4, 'paid', 'studio_pass', $5) returning id`,
        [BY_STUDIO, pass.owner_id, sum, currency,
         JSON.stringify({
           extends_pass: pass.id, days: input.days, issued_by: byUser,
           // Способ нужен чеку: наличные, перевод и приложения —
           // в отчётности разные места.
           pay_method: input.paid,
           receipt_wanted: input.receipt ? 'yes' : 'no',
           receipt_asked_at: new Date().toISOString(),
         })],
      );
      paymentId = pay.rows[0].id;
    }

    const total = pass.lessons_total + input.days;
    await c.query('update passes set lessons_total = $2 where id = $1', [pass.id, total]);
    // Докупали обычно затем, чтобы закрыть уже отхоженное: закрываем.
    const covered = await coverCampDays(c, pass.id, byUser);

    await logMoneyIn(c, {
      kind: 'pass_extended', actorId: byUser, ownerId: pass.owner_id,
      passId: pass.id, paymentId, amount: sum, currency,
      note: `докуплено ${input.days} ${plural(input.days, 'день', 'дня', 'дней')} к пакету,`
        + ` всего стало ${total}`
        + (covered > 0
          ? `, закрыто ${covered} ${plural(covered, 'день', 'дня', 'дней')}`
          : ''),
      details: { days: input.days, price: input.price, paid: input.paid, covered },
    });

    return { ok: true, total, covered, paymentId: paymentId ?? undefined };
  });
}

export type PassRow = {
  id: string;
  owner_name: string | null;
  owner_email: string;
  lessons_total: number;
  left: number;
  valid_to: string | null;
  paid: string | null;
  group_title: string | null;
  kind: GroupKind;
  /** Чем именно заплатили: наличные, перевод, биток, пейбокс. */
  paid_how: string | null;
  /** Квитанция, если её выписали: ссылку отдаёт iCount. */
  receipt_url: string | null;
  /** Цена докупаемого дня, если этот пакет можно нарастить. */
  extra_price: number | null;
  /** Сколько дней ещё можно докупить: дальше конца смены смысла нет. */
  max_days: number;
};

export async function allActivePasses(): Promise<PassRow[]> {
  return query<PassRow>(
    `select p.id, u.name as owner_name, u.email as owner_email, p.lessons_total,
            p.lessons_total - (select count(*)::int from charges c where c.pass_id = p.id) as left,
            p.valid_to::text,
            (select g.title from studio_groups g where g.id = p.group_id) as group_title,
            coalesce((select g.kind from studio_groups g where g.id = p.group_id), 'lesson') as kind,
            (select g.extra_price::float from studio_groups g
              where g.id = p.group_id and g.extra_price is not null
                and g.active and ${PACK_OPEN}
                and p.lessons_total >= coalesce((
                      select max((o->>'lessons')::int)
                        from jsonb_array_elements(g.pass_offers) o), 0)) as extra_price,
            ${PACK_ROOM} as max_days,
            (select pay.provider from payments pay where pay.id = p.payment_id) as paid,
            (select pay.raw ->> 'pay_method' from payments pay
              where pay.id = p.payment_id) as paid_how,
            (select pay.invoice_url from payments pay
              where pay.id = p.payment_id) as receipt_url
       from passes p
       join users u on u.id = p.owner_id
      where (p.valid_to is null or p.valid_to >= current_date)
        /* Израсходованный абонемент действующим не считается: тратить
           в нём нечего, а в списке он мешает видеть настоящие. */
        and p.lessons_total > (select count(*) from charges c where c.pass_id = p.id)
      order by p.valid_to nulls last, coalesce(u.name, u.email)`,
  );
}

export type SpentPass = PassRow & { last_used: string | null };

/**
 * Абонементы, которые только что закончились: срок ещё не вышел, а
 * занятия уже все. В списке действующих им не место, но и совсем
 * прятать нельзя — иначе в журнале стоит «по абонементу», а абонемента
 * нигде нет, и непонятно, приснился он или был.
 */
export async function spentPasses(days = 30): Promise<SpentPass[]> {
  return query<SpentPass>(
    `select p.id, u.name as owner_name, u.email as owner_email, p.lessons_total,
            0 as left, p.valid_to::text,
            (select g.title from studio_groups g where g.id = p.group_id) as group_title,
            coalesce((select g.kind from studio_groups g where g.id = p.group_id), 'lesson') as kind,
            /* Кончившийся пакет смены — первый кандидат на продление:
               дни в смене ещё есть, а платить за них как за разовые
               дороже. */
            (select g.extra_price::float from studio_groups g
              where g.id = p.group_id and g.extra_price is not null
                and g.active and ${PACK_OPEN}
                and p.lessons_total >= coalesce((
                      select max((o->>'lessons')::int)
                        from jsonb_array_elements(g.pass_offers) o), 0)) as extra_price,
            ${PACK_ROOM} as max_days,
            (select pay.provider from payments pay where pay.id = p.payment_id) as paid,
            (select pay.raw ->> 'pay_method' from payments pay
              where pay.id = p.payment_id) as paid_how,
            (select pay.invoice_url from payments pay
              where pay.id = p.payment_id) as receipt_url,
            (select max(s.held_on)::text from charges c
               join studio_sessions s on s.id = c.session_id
              where c.pass_id = p.id) as last_used
       from passes p
       join users u on u.id = p.owner_id
      where p.lessons_total <= (select count(*) from charges c where c.pass_id = p.id)
        and (select max(s.held_on) from charges c
               join studio_sessions s on s.id = c.session_id
              where c.pass_id = p.id) >= current_date - ($1 || ' days')::interval
      order by last_used desc nulls last, coalesce(u.name, u.email)`,
    [String(days)],
  );
}

// ── Люди: семьи, дети, состав групп ───────────────────────

export type FamilyChild = {
  child_id: string;
  participant_id: string;
  name: string;
  days: number[];
  archived: boolean;
  /** Другие взрослые, к которым привязан этот же ребёнок. */
  parents: { id: string; name: string; receipts: boolean }[];
};

export type Family = {
  user_id: string;
  participant_id: string | null;
  name: string | null;
  billing_name: string | null;
  /** Квитанции семьи выписываются на него. В семье это кто-то один. */
  receipts: boolean;
  telegram: string | null;
  phone: string | null;
  email: string;
  roles: string[];
  attends: boolean;
  own_days: number[];
  children: FamilyChild[];
};

export type BookedChild = {
  session_id: string;
  participant_id: string;
  who: string;
  status: 'booked' | 'cancelled';
  /** Когда запись в последний раз меняли. */
  changed_at: string;
  /** Кто менял. Пусто у записей, сделанных до того, как мы это запомнили. */
  changed_by: string | null;
  changed_via: BookingVia | null;
};

/**
 * Кто записан на эти занятия и кто записался, да передумал. Нужно в
 * расписании: Варя видит не только сколько человек записано, но и кого
 * именно, может снять запись — и увидеть, кто снял её до неё.
 */
export async function bookedInSessions(sessionIds: string[]): Promise<BookedChild[]> {
  if (sessionIds.length === 0) return [];
  return query<BookedChild>(
    `select b.session_id, b.participant_id, b.status,
            coalesce(ch.name, u.name, 'Я') as who,
            b.updated_at::text as changed_at, b.changed_via,
            (select coalesce(au.name, au.email) from users au where au.id = b.changed_by)
              as changed_by
       from bookings b
       join participants p on p.id = b.participant_id
       left join children ch on ch.id = p.child_id
       left join users u on u.id = p.user_id
      where b.session_id = any($1::uuid[])
      order by who`,
    [sessionIds],
  );
}

export type MergeCandidate = {
  child_id: string;
  name: string;
  parent: string | null;
  archived: boolean;
};

/**
 * Все дети студии для объединения записей. Скрытых тоже показываем: чаще
 * всего склеивают как раз спрятанный дубль с живой записью.
 */
export async function mergeCandidates(): Promise<MergeCandidate[]> {
  return query<MergeCandidate>(
    `select ch.id as child_id, ch.name, ch.archived_at is not null as archived,
            (select coalesce(u.name, u.email) from guardians g
               join users u on u.id = g.user_id
              where g.child_id = ch.id order by u.name limit 1) as parent
       from children ch
       join participants p on p.child_id = ch.id
      order by ch.archived_at nulls first, ch.name`,
  );
}

export type BookableChild = {
  participant_id: string;
  name: string;
  /** Чей это ребёнок: тёзки в списке иначе неразличимы. */
  parent: string | null;
};

/**
 * Дети, которых можно записать на занятие: все, кто ходит в студию.
 * Нужен Варе, когда родитель договаривается голосом, а не через кабинет.
 */
export async function bookableChildren(): Promise<BookableChild[]> {
  return query<BookableChild>(
    `select p.id as participant_id, ch.name,
            (select coalesce(u.name, u.email) from guardians g
               join users u on u.id = g.user_id
              where g.child_id = ch.id order by u.name limit 1) as parent
       from participants p
       join children ch on ch.id = p.child_id
      where ch.archived_at is null
      order by ch.name`,
  );
}

export type BookableAdult = {
  participant_id: string;
  name: string;
  /**
   * Ходит на занятия. У того, кто не ходит, запись на обычное взрослое
   * занятие бессмысленна: журнал его всё равно не покажет — туда он
   * пускает только отмеченных этим флагом. А на мастер-класс пускает по
   * самой записи, и там записывать можно кого угодно.
   */
  attends: boolean;
};

/**
 * Взрослые, которых можно записать на занятие. Нужны Варе там же, где и
 * дети: человек договорился голосом, а в кабинет не зашёл.
 */
export async function bookableAdults(): Promise<BookableAdult[]> {
  return query<BookableAdult>(
    `select p.id as participant_id, coalesce(u.name, u.email) as name, u.attends
       from participants p
       join users u on u.id = p.user_id
      order by u.attends desc, coalesce(u.name, u.email)`,
  );
}

/** Все взрослые с детьми и составом групп. */
export async function families(): Promise<Family[]> {
  const rows = await query<Family>(
    `select u.id as user_id, u.name, u.billing_name, u.receipts,
            u.telegram, u.phone, u.email, u.attends,
            (select p.id from participants p where p.user_id = u.id) as participant_id,
            coalesce((select array_agg(r.role order by r.role) from user_roles r
                       where r.user_id = u.id), '{}') as roles,
            coalesce((select array_agg(pd.weekday order by pd.weekday)
                        from preferred_days pd
                        join participants p on p.id = pd.participant_id
                       where p.user_id = u.id), '{}') as own_days,
            coalesce((
              select json_agg(json_build_object(
                       'child_id', ch.id,
                       'participant_id', p.id,
                       'name', ch.name,
                       'archived', ch.archived_at is not null,
                       'days', coalesce((select array_agg(pd.weekday order by pd.weekday)
                                           from preferred_days pd
                                          where pd.participant_id = p.id), '{}'),
                       /* Чаще всего родитель один. Двое бывают после склейки
                          двух записей одного ребёнка — и тогда лишнего видно. */
                       'parents', coalesce((select json_agg(json_build_object(
                                                     'id', gu.id,
                                                     'name', coalesce(gu.name, gu.email),
                                                     'receipts', gu.receipts)
                                                   order by coalesce(gu.name, gu.email))
                                              from guardians g2
                                              join users gu on gu.id = g2.user_id
                                             where g2.child_id = ch.id and g2.user_id <> u.id),
                                           '[]'::json)
                     ) order by ch.archived_at nulls first, ch.name)
                from guardians g
                join children ch on ch.id = g.child_id
                left join participants p on p.child_id = ch.id
               where g.user_id = u.id), '[]') as children
       from users u
      where exists (select 1 from guardians g where g.user_id = u.id)
         or exists (select 1 from user_roles r where r.user_id = u.id
                     and r.role in ('parent', 'student'))
      order by coalesce(u.name, u.email)`,
  );
  return rows.map((r) => ({ ...r, children: r.children ?? [] }));
}

/**
 * Заводит родителя вручную. Адрес уже может быть в базе: человек покупал
 * курс или его завели раньше. Тогда дописываем то, чего не хватало,
 * и не стираем то, что уже стоит — пустое поле формы не должно
 * затирать заполненное.
 */
export async function createParent(
  email: string, name: string, telegram: string | null,
): Promise<string> {
  const row = await one<{ id: string }>(
    `insert into users (email, name, telegram) values ($1, $2, $3)
     on conflict (email) do update set name = coalesce(excluded.name, users.name),
                                       telegram = coalesce(excluded.telegram, users.telegram)
     returning id`,
    [email.trim().toLowerCase(), name.trim() || null, telegram],
  );
  await query(`insert into user_roles (user_id, role) values ($1, 'parent') on conflict do nothing`, [row!.id]);
  await query('insert into participants (user_id) values ($1) on conflict do nothing', [row!.id]);
  return row!.id;
}

/**
 * Ходит ли взрослый на занятия сам. По умолчанию нет: он просто родитель.
 * Сказал «да» — заводим ему участника, иначе отмечать дни будет не на ком.
 */
export async function setAttends(userId: string, attends: boolean): Promise<void> {
  await tx(async (c) => {
    await c.query('update users set attends = $2 where id = $1', [userId, attends]);
    if (attends) {
      await c.query(
        'insert into participants (user_id) values ($1) on conflict do nothing', [userId]);
    }
  });
}

/** Своя карточка: имя и ник в телеграме родитель правит сам. Ник приходит уже разобранным. */
export async function saveProfile(
  userId: string, name: string, telegram: string | null, phone: string | null,
): Promise<void> {
  await query(
    'update users set name = $2, telegram = $3, phone = $4 where id = $1',
    [userId, name.trim() || null, telegram, phone],
  );
}

/**
 * Правка админа: заодно с именем правятся и то, как человек назван
 * в квитанции, и ник в телеграме. Ник приходит уже разобранным.
 */
export async function saveParent(
  userId: string, name: string, billingName: string,
  telegram: string | null, phone: string | null,
): Promise<void> {
  await query(
    'update users set name = $2, billing_name = $3, telegram = $4, phone = $5 where id = $1',
    [userId, name.trim() || null, billingName.trim() || null, telegram, phone],
  );
}

export async function addChildTo(userId: string, name: string): Promise<void> {
  await tx(async (c) => {
    const { rows } = await c.query<{ id: string }>(
      'insert into children (name) values ($1) returning id', [name.trim()]);
    await c.query('insert into guardians (child_id, user_id) values ($1, $2)', [rows[0].id, userId]);
    await c.query('insert into participants (child_id) values ($1)', [rows[0].id]);
  });
}

export async function renameChildById(childId: string, name: string): Promise<void> {
  await query('update children set name = $2 where id = $1', [childId, name.trim()]);
}

/** Убирает ребёнка совсем. Отметки и деньги держат его: тогда отказ. */
/**
 * Прячет ребёнка: он перестаёт появляться в журналах, в расписании и в
 * списках для записи, но всё, что с ним было, остаётся на месте. Ничего
 * не удаляем: за ребёнком могут стоять посещения и деньги, а «скрыть» и
 * «стереть» — разные обещания.
 */
export async function hideChild(childId: string): Promise<{ name: string | null }> {
  const row = await one<{ name: string }>(
    `update children set archived_at = now()
      where id = $1 and archived_at is null returning name`,
    [childId],
  );
  return { name: row?.name ?? null };
}

/**
 * Ребёнок, которого привели на занятие прямо сейчас. Родителя у него ещё
 * нет: заводим запись, ставим «был» и сразу считаем занятие.
 *
 * Начисление создаём здесь же, а не ждём «Сохранить»: на экране ребёнок
 * уже отмечен, и выглядит это как готовое дело. Раз отметка настоящая,
 * деньги за неё должны считаться так же, как у всех. Плательщика пока
 * нет — начисление ждёт привязки к взрослому.
 */
export async function addWalkIn(
  sessionId: string, name: string, actorId: string,
): Promise<{ ok: boolean; reason?: string }> {
  const ses = await one<{ audience: string }>(
    `select g.audience from studio_sessions s
       join studio_groups g on g.id = s.group_id where s.id = $1`,
    [sessionId],
  );
  if (!ses) return { ok: false, reason: 'Занятие не найдено.' };
  if (ses.audience !== 'kids') {
    return { ok: false, reason: 'На взрослое занятие человека заводят через «Люди»: ему нужен вход в кабинет.' };
  }

  await tx(async (c) => {
    const child = await c.query<{ id: string }>(
      'insert into children (name) values ($1) returning id', [name]);
    const part = await c.query<{ id: string }>(
      'insert into participants (child_id) values ($1) returning id', [child.rows[0].id]);
    await c.query(
      `insert into attendance (session_id, participant_id, status, marked_by)
       values ($1, $2, 'present', $3)
       on conflict (session_id, participant_id) do nothing`,
      [sessionId, part.rows[0].id, actorId]);

    const { amount, currency } = await sessionPrice(sessionId);
    const charge = await c.query<{ id: string }>(
      `insert into charges (participant_id, session_id, amount, currency)
       values ($1, $2, $3, $4)
       on conflict (participant_id, session_id) do nothing
       returning id`,
      [part.rows[0].id, sessionId, amount, currency]);

    if (charge.rows[0]) {
      await logMoneyIn(c, {
        kind: 'charge_created', actorId,
        participantId: part.rows[0].id, sessionId, chargeId: charge.rows[0].id,
        amount, currency,
        note: 'занятие посчитано, плательщик пока не известен',
      });
    }
  });
  return { ok: true };
}

export type OrphanChild = {
  child_id: string;
  participant_id: string;
  name: string;
  visits: number;
  last_seen: string | null;
};

/** Дети без родителя: за них некому платить, поэтому их видно отдельно. */
export async function orphanChildren(): Promise<OrphanChild[]> {
  return query<OrphanChild>(
    `select ch.id as child_id, p.id as participant_id, ch.name,
            (select count(*)::int from attendance a
              where a.participant_id = p.id and a.status = 'present') as visits,
            (select max(s.held_on)::text from attendance a
               join studio_sessions s on s.id = a.session_id
              where a.participant_id = p.id and a.status = 'present') as last_seen
       from children ch
       join participants p on p.child_id = ch.id
      where ch.archived_at is null
        and not exists (select 1 from guardians g where g.child_id = ch.id)
      order by ch.name`,
  );
}

/**
 * За сколько дней до конца абонемента начинаем предупреждать. Раньше
 * незачем, позже уже не успеть отходить остаток.
 */
export const PASS_WARN_DAYS = 7;

/** Сколько в студии людей. Варю и админов не считаем: они не ученики. */
export async function peopleCount(): Promise<{ adults: number; children: number }> {
  const row = await one<{ adults: number; children: number }>(
    `select (select count(*)::int from users u
              where exists (select 1 from user_roles r
                             where r.user_id = u.id and r.role in ('parent', 'student'))
                and not exists (select 1 from user_roles r
                                 where r.user_id = u.id
                                   and r.role in ('admin', 'superadmin', 'teacher'))) as adults,
            (select count(*)::int from children where archived_at is null) as children`,
  );
  return { adults: row?.adults ?? 0, children: row?.children ?? 0 };
}

/**
 * Привязывает ребёнка к взрослому и, если попросили, забирает на него
 * прошлые занятия: посчитанные переезжают вместе со своей ценой и
 * оплатой, а непосчитанные — те, что отметили, когда платить было
 * некому, — считаются сейчас, по нынешней цене.
 *
 * Абонемент при этом не трогаем. Списывать занятие задним числом —
 * решение Вари, а не наше: она откроет журнал и поставит «по абонементу»
 * сама, если так и было.
 */
export async function linkChild(
  childId: string, userId: string, takePast: boolean, byUser: string,
): Promise<{ moved: number; counted: number }> {
  return tx(async (c) => {
    await c.query(
      'insert into guardians (child_id, user_id) values ($1, $2) on conflict do nothing',
      [childId, userId]);
    if (!takePast) return { moved: 0, counted: 0 };

    const { rows } = await c.query<{
      id: string; participant_id: string; session_id: string;
      amount: string; currency: string; payment_id: string | null;
    }>(
      `update charges ch set owner_id = $2
         from participants p
        where p.id = ch.participant_id and p.child_id = $1 and ch.owner_id is null
        returning ch.id, ch.participant_id, ch.session_id, ch.amount::text, ch.currency,
                  ch.payment_id`,
      [childId, userId]);

    for (const r of rows) {
      // Наличные, принятые до привязки, тоже обретают плательщика.
      if (r.payment_id) {
        await c.query('update payments set user_id = $2 where id = $1 and user_id is null',
          [r.payment_id, userId]);
      }
      await logMoneyIn(c, {
        kind: r.payment_id ? 'cash_taken' : 'charge_created',
        actorId: byUser, ownerId: userId,
        participantId: r.participant_id, sessionId: r.session_id,
        chargeId: r.id, paymentId: r.payment_id, amount: r.amount, currency: r.currency,
        note: r.payment_id
          ? 'оплаченное занятие закреплено за родителем'
          : 'занятие закреплено за родителем',
      });
    }

    // Посещения, по которым начисления нет вовсе: их отметили, когда
    // плательщика ещё не было, и деньги за них никто не считал.
    const { rows: missed } = await c.query<{
      participant_id: string; session_id: string; amount: string; currency: string;
    }>(
      `select a.participant_id, a.session_id,
              coalesce(g.price::text,
                       (select value from settings where key = 'studio_lesson_price')) as amount,
              coalesce((select value from settings where key = 'studio_currency'), 'ILS') as currency
         from attendance a
         join participants p on p.id = a.participant_id
         join studio_sessions s on s.id = a.session_id
         join studio_groups g on g.id = s.group_id
        where p.child_id = $1 and a.status = 'present'
          and not exists (select 1 from charges x
                           where x.participant_id = a.participant_id
                             and x.session_id = a.session_id)`,
      [childId]);

    for (const m of missed) {
      const made = await c.query<{ id: string }>(
        `insert into charges (participant_id, session_id, owner_id, amount, currency)
         values ($1, $2, $3, $4, $5) returning id`,
        [m.participant_id, m.session_id, userId, m.amount, m.currency]);
      await logMoneyIn(c, {
        kind: 'charge_created', actorId: byUser, ownerId: userId,
        participantId: m.participant_id, sessionId: m.session_id,
        chargeId: made.rows[0].id, amount: m.amount, currency: m.currency,
        note: 'занятие посчитано при привязке к родителю, по нынешней цене',
      });
    }

    return { moved: rows.length, counted: missed.length };
  });
}

/**
 * Отвязывает ребёнка от взрослого. Нужен после склейки: у оставшейся
 * записи оказываются родители обеих, а настоящий — один. Прошлое не
 * трогаем: за кем занятие записано, тот за него и платит. Меняется
 * только то, кто видит ребёнка у себя и на кого пойдут будущие занятия.
 */
export async function unlinkChild(
  childId: string, userId: string,
): Promise<{ name: string | null; left: number }> {
  return tx(async (c) => {
    const { rows } = await c.query<{ name: string }>(
      `delete from guardians g using children ch
        where g.child_id = $1 and g.user_id = $2 and ch.id = g.child_id
        returning ch.name`,
      [childId, userId]);
    if (rows.length === 0) return { name: null, left: 0 };
    const { rows: rest } = await c.query<{ n: number }>(
      'select count(*)::int as n from guardians where child_id = $1', [childId]);
    return { name: rows[0].name, left: rest[0]?.n ?? 0 };
  });
}

/**
 * Склеивает двух детей в одного: так бывает, когда ребёнка сначала
 * заводит Варя на занятии, а потом родитель добавляет его сам.
 *
 * Всё, что накопилось за лишней записью — записи на занятия, отметки,
 * начисления, дни и составы групп, — переезжает на ту, что остаётся.
 * Там, где обе записи оказались на одном занятии, побеждает остающаяся:
 * дублировать посещение или начисление нельзя. Опекуны объединяются,
 * лишняя запись удаляется.
 */
export type MergeResult = { ok: boolean; reason?: string; moved: number; name?: string };

export async function mergeChildren(
  fromChildId: string, intoChildId: string, byUser: string,
): Promise<MergeResult> {
  if (fromChildId === intoChildId) return { ok: false, reason: 'Это одна и та же запись.', moved: 0 };

  return tx(async (c) => {
    const { rows: pair } = await c.query<{ child_id: string; participant_id: string; name: string }>(
      `select ch.id as child_id, p.id as participant_id, ch.name
         from children ch join participants p on p.child_id = ch.id
        where ch.id = any($1::uuid[])`,
      [[fromChildId, intoChildId]]);
    const from = pair.find((r) => r.child_id === fromChildId);
    const into = pair.find((r) => r.child_id === intoChildId);
    if (!from || !into) return { ok: false, reason: 'Одну из записей не нашли.', moved: 0 };

    let moved = 0;
    const move = async (table: string, key: string) => {
      const { rowCount } = await c.query(
        `update ${table} set participant_id = $2
          where participant_id = $1
            and not exists (select 1 from ${table} t
                             where t.participant_id = $2 and t.${key} = ${table}.${key})`,
        [from.participant_id, into.participant_id]);
      moved += rowCount ?? 0;
      // Что не переехало — дубль по тому же занятию или дню: он лишний.
      await c.query(`delete from ${table} where participant_id = $1`, [from.participant_id]);
    };

    await move('bookings', 'session_id');
    await move('attendance', 'session_id');
    await move('charges', 'session_id');
    await move('preferred_days', 'weekday');
    await move('studio_members', 'group_id');

    // Родители обеих записей становятся родителями оставшейся.
    await c.query(
      `insert into guardians (child_id, user_id)
       select $2, g.user_id from guardians g where g.child_id = $1
       on conflict do nothing`,
      [fromChildId, intoChildId]);

    await c.query('delete from children where id = $1', [fromChildId]);

    await logMoneyIn(c, {
      kind: 'child_merged', actorId: byUser, participantId: into.participant_id,
      note: `«${from.name}» объединён(а) с «${into.name}»: перенесено записей ${moved}`,
      details: { merged_from: fromChildId, into: intoChildId, moved },
    });

    return { ok: true, moved, name: from.name };
  });
}

/** Возвращает скрытого ребёнка обратно в списки. */
export async function restoreChild(childId: string): Promise<void> {
  await query('update children set archived_at = null where id = $1', [childId]);
}

/** Скрытые дети семьи: показываем отдельно, чтобы можно было вернуть. */
export async function archivedChildren(userId: string): Promise<{ child_id: string; name: string }[]> {
  return query<{ child_id: string; name: string }>(
    `select c.id as child_id, c.name
       from children c join guardians g on g.child_id = c.id
      where g.user_id = $1 and c.archived_at is not null
      order by c.name`,
    [userId],
  );
}


