'use client';

import { useState } from 'react';
import { buyPassAction } from './actions';
import { money, packCost, packWord, perWord, plural } from '@/lib/format';

/**
 * Сколько дней смены оплатить. Раньше тут стояли две кнопки — «5 дней» и
 * «6 дней», ровно те пакеты, которые Варя завела смене, — и человек,
 * записавшийся на три дня, не мог заплатить вперёд вообще: ждал, пока
 * дни станут долгом.
 *
 * Теперь дни выбираются числом, а цена пересчитывается: на пакетных
 * числах она пакетная, на остальных — по дню. Считает её `packCost`, тот
 * же, по которому сервер потом выставит счёт.
 */
export default function PackPicker({
  groupId,
  maxDays,
  dayPrice,
  offers,
  currency,
  start,
  booked,
  sessions,
}: {
  groupId: string;
  maxDays: number;
  dayPrice: number | null;
  offers: { lessons: number; price: number }[];
  currency: string;
  /** Сколько дней предложить сразу: обычно столько, сколько записано. */
  start: number;
  /** Записанных и ещё не оплаченных дней: о них и речь. */
  booked: number;
  /** Сколько дней в смене: от этого зависит, дни считать или людей. */
  sessions: number;
}) {
  // Без цены дня продаются только сами пакеты: посчитать три дня нечем.
  const counts = dayPrice === null
    ? [...new Set(offers.map((o) => o.lessons))].sort((a, b) => a - b)
    : Array.from({ length: maxDays }, (_, i) => i + 1);
  const first = counts.includes(start) ? start : counts[counts.length - 1];
  const [days, setDays] = useState(first);
  if (counts.length === 0) return null;

  const cost = (n: number): number => packCost(n, dayPrice ?? 0, offers);
  const total = cost(days);
  const perDay = Math.round(total / days);
  // Те же дни по одному: с чем сравнивать выгоду пакета.
  const byDay = dayPrice === null ? null : dayPrice * days;
  // Ближайшее число дней, на котором пакет дешевле тех же дней по одному:
  // подсказываем, что шаг вправо стоит меньше, чем кажется.
  const better = counts
    .filter((n) => n > days && cost(n) < (dayPrice ?? 0) * n)
    .sort((a, b) => a - b)[0] ?? null;

  return (
    <div style={{ marginTop: 4 }}>
      <div className="lbl" style={{ margin: '0 0 8px' }}>
        {sessions > 1 ? 'Сколько дней оплатить' : 'За скольких человек платим'}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        {counts.map((n) => (
          <button key={n} type="button" className={n === days ? 'chip-on' : 'chip'}
                  aria-pressed={n === days}
                  aria-label={`${n} ${packWord(sessions, n)} · ${money(cost(n), currency)}`}
                  onClick={() => setDays(n)}
                  style={{ minWidth: 44, textAlign: 'center' }}>
            {n}
          </button>
        ))}
      </div>

      <form action={buyPassAction}>
        <input type="hidden" name="offer" value={`${groupId}:${days}`} />
        <button className="btn" type="submit"
                style={{ width: '100%', justifyContent: 'space-between' }}>
          <span>Оплатить {days}&nbsp;{packWord(sessions, days)}</span>
          <span>{money(total, currency)}</span>
        </button>
      </form>

      <p className="hint" style={{ marginTop: 10 }}>
        {byDay !== null && total < byDay
          ? `Пакетная цена: ${money(perDay, currency)} ${perWord(sessions)} вместо ${
              money(dayPrice!, currency)}, выгода ${money(byDay - total, currency)}.`
          : `${money(perDay, currency)} ${perWord(sessions)}.`}
        {better !== null
          ? ` ${better} ${packWord(sessions, better)} — ${
              money(cost(better), currency)}, по ${
              money(Math.round(cost(better) / better), currency)} ${perWord(sessions)}.`
          : ''}
        {booked > 0 && booked !== days
          ? ` Записано и не оплачено ${booked} ${packWord(sessions, booked)}.`
          : ''}
      </p>
    </div>
  );
}
