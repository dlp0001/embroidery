import { isAdmin, requireTeacher } from '@/lib/session';
import {
  PASS_WARN_DAYS, allActivePasses, debtors, lessonPrice, ownerlessDue, spentPasses,
} from '@/lib/studio';
import type { PassRow } from '@/lib/studio';
import { isConfigured as receiptsConfigured } from '@/lib/icount';
import {
  dayMonth, daysUntil, money, plural, todayISO, WAY, WAYS, type PayMethod,
} from '@/lib/format';
import Link from 'next/link';
import DropMenu from '@/components/DropMenu';
import { extendPassAction } from '@/app/admin/schedule-actions';
import Fold from '@/components/Fold';
import Section from '@/components/Section';

export const dynamic = 'force-dynamic';

/** Чем оплачен абонемент: способ помнит платёж, провайдер знает грубее. */
function paidWith(p: PassRow): string {
  if (!p.paid) return 'не оплачен';
  // «Наличными» и «переводом» — как деньги отдали, «через Bit» — чем.
  const how = p.paid_how as PayMethod | null;
  if (how === 'bit' || how === 'paybox') return `оплачен через ${WAY[how]}`;
  if (how) return `оплачен ${WAY[how]}`;
  return `оплачен ${p.paid === 'cash' ? 'наличными' : p.paid === 'transfer' ? 'переводом' : 'картой'}`;
}
/**
 * Ссылка на выписанную квитанцию. Её нет у тех, кому чек не просили, и
 * у старых платежей, по которым iCount отдал только номер документа.
 */
function Receipt({ url }: { url: string | null }) {
  if (!url) return null;
  return (
    <>
      {' · '}
      <a href={url} target="_blank" rel="noreferrer">чек</a>
    </>
  );
}

/**
 * Докупить дни в пакет смены. Стоит и у действующего пакета, и у
 * кончившегося: дни в смене ещё идут, а платить за них как за разовые
 * дороже, чем добрать в пакет.
 */
/** Можно ли в этот пакет добавить дни: цена дня задана и запас есть. */
function canExtend(p: PassRow): boolean {
  return p.extra_price !== null && p.max_days > 0;
}

function ExtendForm(
  { pass: p, currency, receipts }:
  { pass: PassRow; currency: string; receipts: boolean },
) {
  return (
    <form action={extendPassAction} style={{
      display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap', marginTop: 12,
    }}>
      <input type="hidden" name="passId" value={p.id} />
      <div className="field" style={{ marginBottom: 0, width: 80 }}>
        <label htmlFor={`ext-${p.id}`}>Дней</label>
        <select id={`ext-${p.id}`} name="days" defaultValue="1">
          {Array.from({ length: Math.min(p.max_days, 10) }, (_, i) => i + 1)
            .map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </div>
      <div className="field" style={{ marginBottom: 0, width: 150 }}>
        <label htmlFor={`extpaid-${p.id}`}>Оплата</label>
        <select id={`extpaid-${p.id}`} name="paid" defaultValue="cash">
          {WAYS.map((w) => <option key={w} value={w}>{WAY[w]}</option>)}
          <option value="unpaid">пока не оплачено</option>
        </select>
      </div>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
        <input type="checkbox" name="receipt" style={{ width: 20, height: 20 }} />
        <span className="hint">
          Чек в iCount{receipts ? '' : ' — не подключён'}
        </span>
      </label>
      <button className="btn-quiet" type="submit">
        Продлить · {money(p.extra_price ?? 0, currency)} за день
      </button>
    </form>
  );
}

export default async function DebtsPage({
  searchParams,
}: {
  searchParams: Promise<{ added?: string; paper?: string; covered?: string }>;
}) {
  const { added, paper, covered } = await searchParams;
  const user = await requireTeacher();
  const admin = isAdmin(user);
  const [rows, passes, price, orphan] = await Promise.all([
    debtors(),
    allActivePasses(),
    lessonPrice(),
    ownerlessDue(),
  ]);
  const spent = await spentPasses();
  const receipts = receiptsConfigured();
  // Скоро сгорят: срок на исходе, а занятия ещё остались.
  const today = todayISO();
  const burning = passes.filter(
    (p) => p.valid_to && p.left > 0 && daysUntil(p.valid_to, today) <= PASS_WARN_DAYS,
  );
  const currency = price.currency;
  const total = rows.reduce((s, d) => s + Number(d.amount), 0);
  const lessons = rows.reduce((s, d) => s + d.lessons, 0);
  const since = rows.map((d) => d.since).sort()[0] ?? todayISO();

  return (
    <>
      <div className="top">
        <div className="kicker">Re.Create.Art · Деньги</div>
        <h1 className="h1">Финансы</h1>
        <p className="sub">Долги, абонементы и полученные деньги</p>
      </div>

      <div className="body">
        {/* После «Продлить» карточка пакета меняется на одну цифру, и
            непонятно, случилось ли что-нибудь. Рассказываем словами. */}
        {added && (
          <div className="note" style={{ marginBottom: 16 }}>
            Докуплено: {added}.
            {Number(covered ?? 0) > 0 && (
              <> Закрыто дней смены: {covered}.</>
            )}
            {paper === 'ok' && ' Чек выписан и ушёл на почту.'}
            {paper === 'fail' && (
              <> Чек не вышел: iCount отказал. Его можно выписать на{' '}
                <Link href="/admin/studio/receipts">«Чеках»</Link>.</>
            )}
            {paper === 'no' && ' Чек не просили.'}
          </div>
        )}

        {/* Соседние денежные страницы: не в шапке, где они теснили
            заголовок, а здесь — перед первой цифрой, которую читают.
            Кнопками — то, куда ходят каждую неделю; остальное под
            «Функциями»: эти страницы нужны, но раз в месяц, и в ряду они
            отнимали внимание у ежедневных. */}
        {admin && (
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap',
                        alignItems: 'center', marginBottom: 14 }}>
            <Link className="btn-quiet" href="/admin/studio/stats">Статистика</Link>
            <Link className="btn-quiet" href="/admin/studio/costs">Расходы</Link>
            <DropMenu
              label="Функции"
              items={[
                // Сразу к выбору платежей: на странице он и так первым
                // делом раскрывается, а название обещает именно его.
                { href: '/admin/studio/receipts?issue=1', label: 'Выписать чеки' },
                { href: '/admin/studio/payments', label: 'Платежи' },
                { href: '/admin/studio/payouts', label: 'Выплаты Isracard' },
                { href: '/admin/studio/camp', label: 'Лагерь' },
              ]}
            />
          </div>
        )}

        {/* Разбор по семьям живёт на «Оплатах»: там же, где долг и
            закрывают. Здесь нужна одна цифра — сколько всего не дошло. */}
        {rows.length === 0 && !orphan ? (
          <p className="hint">Долгов нет.</p>
        ) : (
          <div className="card">
            {rows.length > 0 && (
              <div className="row">
                <div>
                  <div className="what">Не оплачено</div>
                  <div className="sub">
                    {rows.length}&nbsp;{plural(rows.length, 'семья', 'семьи', 'семей')} ·{' '}
                    {lessons}&nbsp;{plural(lessons, 'занятие', 'занятия', 'занятий')} с{' '}
                    {dayMonth(since)}
                  </div>
                </div>
                <div className="sum sum-due">{money(total, rows[0].currency)}</div>
              </div>
            )}
            {/* Та же строка «не оплачено», что и в статистике, только
                спросить не с кого: у ребёнка нет родителя. Пока его не
                привяжут, деньги числятся, а счёт выставить некому. */}
            {orphan && (
              <div className="row" style={{ marginTop: rows.length > 0 ? 14 : 0 }}>
                <div>
                  <div className="what">Без плательщика</div>
                  <div className="sub">
                    {orphan.lessons}&nbsp;
                    {plural(orphan.lessons, 'занятие', 'занятия', 'занятий')} с{' '}
                    {dayMonth(orphan.since)} · {orphan.who} ·{' '}
                    <Link href="/admin/studio/people">привязать к родителю</Link>
                  </div>
                </div>
                <div className="sum sum-due">{money(Number(orphan.amount), orphan.currency)}</div>
              </div>
            )}
          </div>
        )}

        {burning.length > 0 && (
          <div className="note" style={{ marginBottom: 18 }}>
            {burning.length === 1 ? 'У одной семьи' : `У ${burning.length} семей`} скоро
            кончится абонемент, а занятия в нём остались:{' '}
            {burning.map((p) => `${p.owner_name ?? p.owner_email} — ${p.left} до ${dayMonth(p.valid_to!)}`).join('; ')}.
          </div>
        )}

        <Section title="Действующие абонементы" count={passes.length}>
          {passes.length === 0 && <p className="hint">Ни одного не продано.</p>}
          {passes.map((p) => (
            <div className="card" key={p.id}>
              <div className="row">
                <div>
                  <div className="what">{p.owner_name ?? p.owner_email}</div>
                  <div className="sub">
                    {p.group_title ? `${p.group_title}: ` : ''}
                    осталось {p.left} из {p.lessons_total}
                    {p.valid_to ? ` · до ${dayMonth(p.valid_to)}` : ''}
                    {` · ${paidWith(p)}`}
                    <Receipt url={p.receipt_url} />
                  </div>
                </div>
              </div>

              {admin && canExtend(p) && (
                <Fold label="Продлить">
                  <ExtendForm pass={p} currency={currency} receipts={receipts} />
                </Fold>
              )}
            </div>
          ))}
        </Section>

        {/* Только что закончившиеся: в журнале по ним ещё стоит «по
            абонементу», и без этой строки непонятно, чем оплачено. */}
        {spent.length > 0 && (
          <Section title="Закончились" count={spent.length}>
            {spent.map((p) => (
              <div className="card" key={p.id} style={{ opacity: 0.7 }}>
                <div className="what">{p.owner_name ?? p.owner_email}</div>
                <div className="sub">
                  {p.group_title ? `${p.group_title}: ` : ''}
                  все {p.lessons_total} использованы
                  {p.last_used ? ` · последнее ${dayMonth(p.last_used)}` : ''}
                  {` · ${paidWith(p)}`}
                  <Receipt url={p.receipt_url} />
                </div>
                {admin && canExtend(p) && (
                  <Fold label="Продлить">
                    <ExtendForm pass={p} currency={currency} receipts={receipts} />
                  </Fold>
                )}
              </div>
            ))}
          </Section>
        )}

        {admin && (
          <div className="card-lin" style={{ marginTop: 16 }}>
            <div className="what" style={{ marginBottom: 6 }}>Принять деньги</div>
            <p className="sub" style={{ marginBottom: 14 }}>
              Наличные и переводы, заявки родителей и продажа абонементов — на
              «Оплатах». Там же видно, кто из семей сколько должен.
            </p>
            <Link className="btn-quiet" href="/admin/studio/pay">Открыть оплаты</Link>
          </div>
        )}
      </div>
    </>
  );
}
