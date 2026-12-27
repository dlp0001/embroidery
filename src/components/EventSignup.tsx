import Link from 'next/link';
import {
  dayMonth, eventClosed, EVENT_CLOSES_AT, hhmm, money, packCost, packWord, packageFrom,
  perWord, plural, todayISO,
} from '@/lib/format';
import type { CampDue, SlotRow } from '@/lib/studio';
import { toggleBooking } from '@/app/account/actions';
import { buyPassAction } from '@/app/account/pay/actions';

/** Неделя начинается с воскресенья: так живёт Израиль. */
const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

function utc(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function shift(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86400000);
}

/**
 * Все дни целыми неделями: от воскресенья перед сменой до субботы после
 * неё. Так видно не только рабочие дни, но и дырки между ними — смена
 * из десяти дней подряд и смена «через выходной» перестают выглядеть
 * одинаково.
 */
function calendarDays(days: string[]): string[] {
  const first = utc(days[0]);
  const last = utc(days[days.length - 1]);
  const to = shift(last, 6 - last.getUTCDay());
  const out: string[] = [];
  for (let d = shift(first, -first.getUTCDay()); d <= to; d = shift(d, 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** Первое число месяца подписываем целиком: иначе сентябрь и октябрь сливаются. */
function label(day: string): string {
  const [, m, d] = day.split('-');
  return d === '01' ? `1.${m}` : String(Number(d));
}

const cell: React.CSSProperties = {
  padding: '7px 0 6px', width: '100%', textAlign: 'center',
  letterSpacing: 0, fontSize: 13, lineHeight: 1.25,
};

/**
 * Сколько мест осталось в этот день. Себе «нет мест» не пишем: когда
 * человек уже записан, последнее место — его, и надпись только пугает.
 */
function seats(capacity: number | null, taken: number, booked: boolean): string {
  if (capacity === null) return '';
  const free = Math.max(capacity - taken, 0);
  if (free === 0) return booked ? '' : 'нет мест';
  return `мест: ${free}`;
}

/**
 * Оплата отмеченных дней — прямо под сеткой. Отметил три дня — тут же
 * видишь, сколько это стоит, и уходишь платить одной кнопкой: раньше за
 * этим надо было идти на «Оплату» и догадываться, что покупать.
 *
 * Когда пакет у семьи уже есть, кнопки тут нет: дни к такому пакету
 * докупаются дешевле пакетной цены, и этим занимается «Оплата», где
 * докупка и живёт.
 */
function PayDays({ due, online }: { due: CampDue; online: boolean }) {
  const owed = Math.max(due.booked - due.packDays - due.paidDays, 0);
  const paid = Math.min(due.packDays + due.paidDays, due.booked);
  const can = due.dayPrice !== null || due.offers.length > 0;

  if (owed === 0) {
    if (paid === 0) return null;
    return (
      <p className="hint" style={{ marginTop: 4 }}>
        Оплачено {paid}&nbsp;{packWord(due.days, paid)} — все отмеченные.
      </p>
    );
  }

  const cost = can ? packCost(owed, due.dayPrice ?? 0, due.offers) : null;
  const perDay = cost === null ? null : Math.round(cost / owed);

  return (
    <div style={{ borderTop: '1px solid var(--line)', marginTop: 4, paddingTop: 14 }}>
      {paid > 0 && (
        <p className="hint" style={{ margin: '0 0 8px' }}>
          Оплачено {paid}&nbsp;{packWord(due.days, paid)} из{' '}
          {due.booked}&nbsp;отмеченных.
        </p>
      )}
      {/* Пакет уже есть: докупка к нему идёт по своей цене, и считает её
          «Оплата». Отправлять человека платить второй пакет — обманывать
          его на разнице. */}
      {due.packDays > 0 || !online || cost === null ? (
        <div className="row" style={{ alignItems: 'baseline', gap: 12 }}>
          <div className="sub" style={{ margin: 0 }}>
            Не оплачено {owed}&nbsp;{packWord(due.days, owed)}
          </div>
          {online
            ? <Link className="btn-quiet" href="/account/pay">Оплатить</Link>
            : <span className="hint">скажите Варе</span>}
        </div>
      ) : (
        <>
          <form action={buyPassAction}>
            <input type="hidden" name="offer" value={`${due.groupId}:${owed}`} />
            <button className="btn" type="submit"
                    style={{ width: '100%', justifyContent: 'space-between' }}>
              <span>Оплатить {owed}&nbsp;{packWord(due.days, owed)}</span>
              <span>{money(cost, 'ILS')}</span>
            </button>
          </form>
          <p className="hint" style={{ marginTop: 10 }}>
            {money(perDay!, 'ILS')} {perWord(due.days)}. Можно и не сейчас:
            отметки никуда не денутся, а оплата ждёт в{' '}
            <Link href="/account/pay">«Оплате»</Link> — там же меняют число
            и платят наличными.
          </p>
        </>
      )}
    </div>
  );
}

/**
 * Запись на лагерь и мастер-класс. В отличие от обычных занятий, смена
 * идёт подряд несколько дней, и выбирать их удобнее не по одному дню в
 * календаре, а сразу сеткой: строка на человека, клетка на день.
 */
export default function EventSignup({
  rows, due = [], online = false,
}: {
  rows: SlotRow[];
  /** Сколько дней смены записано и сколько из них оплачено. */
  due?: CampDue[];
  online?: boolean;
}) {
  if (rows.length === 0) return null;
  // Дни смены, которые уже прошли, остаются в сетке: по ним видно, сколько
  // ребёнок отходил. Но записаться в них нельзя.
  const today = todayISO();

  const byGroup = new Map<string, SlotRow[]>();
  for (const r of rows) byGroup.set(r.group_id, [...(byGroup.get(r.group_id) ?? []), r]);
  const dues = new Map(due.map((d) => [d.groupId, d]));

  return (
    <>
      {[...byGroup.values()].map((slots) => {
        const head = slots[0];
        const days = [...new Set(slots.map((s) => s.held_on))].sort();
        const people = [...new Map(slots.map((s) => [s.participant_id, s.who])).entries()];
        const grid = calendarDays(days);
        // С какого дня пакет дешевле поштучной оплаты: считаем по пакетам
        // этой смены, а не пишем число в тексте.
        const from = packageFrom(Number(head.price), head.pass_offers);
        // Мастер-класс на один день: сетка недели с единственной живой
        // клеткой выглядит глупо, да и цена там не за дни, а за людей.
        const oneDay = days.length === 1;
        // Сколько стоит прийти вдвоём и втроём: про это и спрашивают.
        // Только те пакеты, которые и правда дешевле поштучного счёта:
        // пакет без скидки заводят просто чтобы можно было оплатить
        // нескольких разом, и называть его выгодой — враньё.
        const together = (head.pass_offers ?? [])
          .filter((o) => o.lessons > 1 && o.price < Number(head.price) * o.lessons)
          .sort((a, b) => a.lessons - b.lessons);

        return (
          <div className="card" key={head.group_id}>
            <div className="row" style={{ alignItems: 'baseline', marginBottom: 4 }}>
              <div className="when" style={{ marginBottom: 0 }}>
                {oneDay
                  ? dayMonth(days[0])
                  : `${dayMonth(days[0])} — ${dayMonth(days[days.length - 1])}`}
                {' · '}{hhmm(head.starts_at)}
              </div>
              <div className="tag tag-ok">{head.kind === 'camp' ? 'лагерь' : 'мастер-класс'}</div>
            </div>
            <div className="what">{head.group_title}</div>
            {/* Текст под названием не меняется от отметок: иначе он то в одну
                строку, то в две, и дни под ним прыгают. Сколько отмечено —
                написано у каждого в своей строке, справа. */}
            <div className="sub" style={{ marginBottom: 14 }}>
              {oneDay ? (
                <>
                  Участие стоит {money(Number(head.price), 'ILS')} с человека
                  {head.capacity ? `, мест ${head.capacity}` : ''}. Отметьте всех,
                  кто придёт{head.audience === 'family' ? ' — и детей, и взрослых' : ''}.{' '}
                  {together.length > 0 && `Вместе дешевле: ${together
                    .map((o) => `${o.lessons} ${plural(o.lessons, 'человек', 'человека', 'человек')}
                                 — ${money(o.price, 'ILS')}`)
                    .join(', ')}. `}
                  Запись закрывается в {EVENT_CLOSES_AT}:00 в этот же день:
                  дальше состав уже у студии — напишите, если планы изменились.
                </>
              ) : (
                <>
                  День стоит {money(Number(head.price), 'ILS')}
                  {head.capacity ? `, мест в день ${head.capacity}` : ''}. Отметьте
                  дни, в которые придёте.{' '}
                  {from === null
                    ? 'Платится за те дни, в которые ребёнок пришёл.'
                    : `Если планируете ${from} ${plural(from, 'день', 'дня', 'дней')} и больше,
                       выгоднее взять пакет: он покупается в «Оплате».`}
                  {' '}Запись на день закрывается в {EVENT_CLOSES_AT}:00 в этот же
                  день: дальше состав уже у студии — напишите, если планы
                  изменились.
                </>
              )}
            </div>

            {/* Один день — одна кнопка на человека: «кто придёт», а не
                «в какие дни». */}
            {oneDay && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
                {people.map(([participantId, who]) => {
                  const slot = slots.find((s) => s.participant_id === participantId)!;
                  const closed = eventClosed(slot.held_on);
                  const full = closed || (slot.capacity !== null
                    && slot.taken >= slot.capacity && !slot.booked);
                  return (
                    <form action={toggleBooking} key={participantId}>
                      <input type="hidden" name="sessionId" value={slot.session_id} />
                      <input type="hidden" name="participantId" value={participantId} />
                      <input type="hidden" name="booked" value={slot.booked ? '0' : '1'} />
                      <button type="submit" className={slot.booked ? 'chip-on' : 'chip'}
                              aria-pressed={slot.booked} disabled={full}
                              aria-label={`${who}: ${
                                closed ? 'запись закрыта'
                                  : full ? 'мест нет'
                                  : slot.booked ? 'отменить запись' : 'записать'}`}
                              style={{ opacity: full ? 0.45 : 1,
                                       cursor: full ? 'default' : 'pointer' }}>
                        {who}
                      </button>
                    </form>
                  );
                })}
              </div>
            )}

            {!oneDay && people.map(([participantId, who]) => {
              const picked = slots.filter(
                (s) => s.participant_id === participantId && s.booked,
              ).length;
              return (
              <div key={participantId} style={{ marginBottom: 16 }}>
                {/* Высота строки задана жёстко, а счётчик есть всегда —
                    пустой он или нет. Иначе появившееся «2 дня» тянет
                    строку на пару пикселей и сетка под ней съезжает. */}
                <div style={{ display: 'flex', justifyContent: 'space-between',
                              alignItems: 'baseline', gap: 10,
                              height: 20, marginBottom: 6, overflow: 'hidden' }}>
                  <div className="lbl" style={{ margin: 0 }}>{who}</div>
                  <div className="hint" style={{ whiteSpace: 'nowrap', fontSize: 11, margin: 0 }}>
                    {picked > 0 ? `${picked} ${plural(picked, 'день', 'дня', 'дней')}` : '\u00a0'}
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 4 }}>
                  {WD.map((w) => (
                    <div key={w} className="hint"
                         style={{ textAlign: 'center', fontSize: 10, letterSpacing: '0.1em',
                                  textTransform: 'uppercase', marginBottom: 2 }}>
                      {w}
                    </div>
                  ))}

                  {grid.map((day) => {
                    const slot = slots.find(
                      (s) => s.held_on === day && s.participant_id === participantId,
                    );
                    // В этот день смены нет: клетка нерабочая, с крестиком.
                    if (!slot) {
                      return (
                        <div key={day}
                             style={{ ...cell, color: 'var(--warm-gray)', opacity: 0.45 }}
                             title={`${dayMonth(day)} — занятий нет`}>
                          ×
                        </div>
                      );
                    }
                    const left = seats(slot.capacity, slot.taken, slot.booked);
                    // День закрыт — клетка не нажимается вовсе: после
                    // закрытия состав уже у студии, и снимать запись
                    // молча, не сказав никому, поздно.
                    const closed = eventClosed(day);
                    const past = day < today;
                    // Занять последнее место можно только тому, кто ещё не
                    // записан: себя отменить всегда можно.
                    const full = closed || (slot.capacity !== null
                      && slot.taken >= slot.capacity && !slot.booked);
                    return (
                      <form action={toggleBooking} key={day}>
                        <input type="hidden" name="sessionId" value={slot.session_id} />
                        <input type="hidden" name="participantId" value={participantId} />
                        <input type="hidden" name="booked" value={slot.booked ? '0' : '1'} />
                        <button
                          type="submit"
                          className={slot.booked ? 'chip-on' : 'chip'}
                          aria-pressed={slot.booked}
                          disabled={full}
                          aria-label={`${who}, ${dayMonth(day)}${left ? `, ${left}` : ''}: ${
                            past ? 'день прошёл'
                              : closed ? `запись закрыта, состав нужен к ${EVENT_CLOSES_AT}:00`
                              : full ? 'мест нет'
                              : slot.booked ? 'отменить запись' : 'записать'}`}
                          style={{ ...cell, opacity: full ? 0.45 : 1,
                                   cursor: full ? 'default' : 'pointer' }}
                        >
                          {label(day)}
                          {/* Строка всегда на месте, даже пустая: иначе
                              клетки в сетке разной высоты. */}
                          {slot.capacity !== null && (
                            <span style={{ display: 'block', fontSize: 9, letterSpacing: 0,
                                           color: 'var(--warm-gray)' }}>
                              {left || '\u00a0'}
                            </span>
                          )}
                        </button>
                      </form>
                    );
                  })}
                </div>
              </div>
              );
            })}

            {dues.has(head.group_id) && (
              <PayDays due={dues.get(head.group_id)!} online={online} />
            )}
          </div>
        );
      })}
    </>
  );
}
