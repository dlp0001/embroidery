import type { Metadata } from 'next';
import { currentUser } from '@/lib/session';
import { familyOwners } from '@/lib/family';
import {
  campDue, eventDays, eventSlotsForUser, publicEvents,
  type CampDue, type EventDay, type PublicEvent, type SlotRow,
} from '@/lib/studio';
import { toggleBooking } from '@/app/account/actions';
import { dayMonth, eventClosed, hhmm, money, packCost, plural } from '@/lib/format';
import { CAMP_CSS } from '@/app/camp/styles';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Пряничные домики · Re.Create.Art',
  description:
    'Мастер-класс по пряничным домикам в студии Вари Перлиной на Старом Севере Тель-Авива:'
    + ' тесто, выпечка, сборка и глазурь. Для детей и взрослых, домик уезжает домой.',
};

const DOW = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

function dowName(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

/** Конец считаем от начала и длительности — как на странице лагеря. */
function endsAt(e: PublicEvent): string {
  const [h, m] = e.starts_at.split(':').map(Number);
  const end = h * 60 + m + e.duration_min;
  return `${String(Math.floor(end / 60) % 24).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
}

/**
 * Страница мастер-класса по пряничным домикам. Даты, цена и места живут
 * в базе — в той же группе, по которой идёт запись и считаются деньги.
 * Поэтому «осталось два места» здесь не надпись, а правда.
 *
 * Группу ищем по названию: когда она кончится и Варя заведёт следующую,
 * страница сама подхватит новую, а не покажет чужой мастер-класс.
 */
export default async function GingerbreadPage() {
  const events = await publicEvents();
  const mk = events.find((e) => e.kind === 'event' && /пряничн/i.test(e.title)) ?? null;

  const me = await currentUser();
  const owners = me ? await familyOwners(me.id) : [];
  const [days, slots, dues] = await Promise.all([
    mk ? eventDays(mk.id) : Promise.resolve([] as EventDay[]),
    me ? eventSlotsForUser(me.id) : Promise.resolve([] as SlotRow[]),
    me ? campDue(owners) : Promise.resolve([] as CampDue[]),
  ]);
  const mine = mk ? slots.filter((s) => s.group_id === mk.id) : [];
  const due = mk ? dues.find((d) => d.groupId === mk.id) ?? null : null;
  const day = days[0] ?? null;
  const free = day && day.capacity !== null ? Math.max(day.capacity - day.taken, 0) : null;
  const closed = day ? eventClosed(day.held_on) : false;
  // Цены: один человек по цене занятия, двое и трое — пакетами.
  const one = mk ? Number(mk.price) : 0;
  const packs = [...(mk?.pass_offers ?? [])].sort((a, b) => a.lessons - b.lessons);

  return (
    <div className="lp">
      <style dangerouslySetInnerHTML={{ __html: CAMP_CSS }} />

      <nav>
        <a href="/" className="nav-logo">Re.Create.Art · <span>Варя Перлина</span></a>
        <div className="nav-side">
          <a href="/" className="nav-back" aria-label="На главную">←<span className="nav-word"> На главную</span></a>
          <a href="/login" className="nav-cta">Кабинет</a>
        </div>
      </nav>

      <section className="hero">
        <div className="hero-left">
          <div className="hero-pretitle">
            Мастер-класс · Старый Север, Тель-Авив
          </div>
          <h1 className="hero-title">Пряничные</h1>
          <div className="hero-title-italic">домики</div>
          <p className="hero-desc">
            {mk && day
              ? `${dowName(day.held_on)}, ${dayMonth(day.held_on)}, с ${hhmm(mk.starts_at)}.
                 Четыре-пять часов на то, чтобы раскатать тесто, испечь стены и крышу,
                 собрать домик на глазури и обклеить его всем, что найдётся сладкого.
                 Домик уезжает с вами.`
              : `Раскатываем тесто, печём стены и крышу, собираем домик на глазури и
                 украшаем всем, что найдётся сладкого. Дату ближайшего мастер-класса
                 напишем здесь.`}
          </p>
          <a href={mk ? '#zapis' : 'mailto:info@re-create.art'} className="hero-cta">
            {mk ? 'Записаться' : 'Написать Варе'}
          </a>
        </div>
        <div className="hero-right">
          {/* Кадр держим чуть выше обычного: домики стоят в середине, а
              при общем сдвиге вниз от них остаются одни крыши. */}
          <img src="/gingerbread.jpg" style={{ objectPosition: '50% 62%' }}
               alt="Три пряничных домика в глазури на столе, за ними Варя у плиты" />
        </div>
      </section>

      {!mk ? (
        <section className="wrap">
          <div className="eyebrow">Скоро</div>
          <h2 className="h2">Дата ещё не назначена</h2>
          <p className="lead">
            Про домики можно спросить письмом:{' '}
            <a className="mail" href="mailto:info@re-create.art">info@re-create.art</a>.
            А обычные занятия идут круглый год — расписание на странице{' '}
            <a className="mail" href="/studio">студии</a>.
          </p>
        </section>
      ) : (
        <>
          <section className="wrap">
            <div className="eyebrow">Что будет</div>
            <h2 className="h2">Тесто, стены,<br /><em>крыша и глазурь</em></h2>
            <p className="lead">
              Начинаем с теста: замешиваем, раскатываем, вырезаем стены и крышу
              по выкройкам. Пока детали пекутся и остывают, варим глазурь и
              разбираем сладкие запасы. Потом самое интересное — сборка:
              домик нужно поставить так, чтобы он стоял. И украшение, на
              котором никто никогда не останавливается вовремя.
            </p>

            <div className="sked">
              <div className="sked-row">
                <div className="sked-days">{dowName(day!.held_on)}</div>
                <div className="sked-time">
                  {hhmm(mk.starts_at)} — {endsAt(mk)}
                </div>
                <div className="sked-what">
                  {dayMonth(day!.held_on)}
                  <span className="sked-tag">Только по записи</span>
                  <span className="sked-note">
                    Четыре-пять часов: сколько займут тесто и выпечка, столько и
                    займут. {mk.capacity ? `Мест ${mk.capacity}.` : ''}
                    {free !== null && !closed
                      ? free > 0 ? ` Свободно ${free}.` : ' Мест уже нет.'
                      : ''}
                  </span>
                </div>
              </div>
            </div>

            <div className="shots">
              <img src="/gb-1.jpg" alt="Мальчик раскатывает пряничное тесто скалкой" />
              <img src="/gb-2.jpg" alt="Готовые домики, ёлочки и пряничный человечек на столе в муке" />
              <img src="/gb-3.jpg" alt="Два домика на столе и пряничный домик на краю чашки с какао" />
              <img src="/gb-4.jpg" alt="Большой пряничный дом с двумя трубами и светящимся окном" />
            </div>
            <p className="after">
              Фотографии с прошлых домиков, без постановки.
            </p>
          </section>

          <section className="wrap wrap-tint">
            <div className="inner">
              <div className="eyebrow">Цены</div>
              <h2 className="h2">Платим за человека,<br /><em>вместе — дешевле</em></h2>
              <p className="lead" style={{ marginBottom: 34 }}>
                Домик можно делать вдвоём и втроём — тогда и выходит дешевле.
                Считается по людям, а не по домикам: каждый лепит и украшает сам,
                а сколько из этого получится домиков, решаете вы.
              </p>
              <div className="prices">
                <div className="price">
                  <div className="price-kind">Один человек</div>
                  <div className="price-sum">{one} <span>₪</span></div>
                  <p className="price-desc">
                    Тесто, начинка, глазурь и украшения — всё студийное.
                    Приносить ничего не нужно.
                  </p>
                </div>
                {packs.map((o) => (
                  <div className="price" key={o.lessons}>
                    <div className="price-kind">
                      {o.lessons} {plural(o.lessons, 'человек', 'человека', 'человек')}
                    </div>
                    <div className="price-sum">{o.price} <span>₪</span></div>
                    <div className="price-per">
                      {money(Math.round(o.price / o.lessons), 'ILS')} с человека
                      {o.price < one * o.lessons
                        ? ` · экономия ${money(one * o.lessons - o.price, 'ILS')}`
                        : ''}
                    </div>
                    <p className="price-desc">
                      Ребёнок со взрослым, двое детей, вся семья — считаем просто
                      по головам.
                    </p>
                  </div>
                ))}
              </div>
              <p className="after">
                Оплата картой в кабинете, наличными или переводом Варе. Место
                держится за тем, кто записан, — оплатить можно и в день
                мастер-класса.
              </p>
            </div>
          </section>

          <section className="wrap" id="zapis">
            <div className="eyebrow">Запись</div>
            <h2 className="h2">Кто придёт<br /><em>из ваших</em></h2>
            <p className="lead">
              Отмечайте всех, кто будет лепить: и детей, и взрослых. От этого
              зависит, сколько теста Варя замесит, — поэтому отметка важнее, чем
              кажется. Снять её можно в любой момент до{' '}
              {dayMonth(day!.held_on)}.
            </p>

            <div className="prog">
              <div className={closed ? 'prog-row is-past' : 'prog-row'}>
                <div>
                  <span className="prog-dow">{dowName(day!.held_on)}</span>
                  <span className="prog-day">{dayMonth(day!.held_on)}</span>
                </div>
                <div className="prog-what">
                  Пряничные домики, с {hhmm(mk.starts_at)}
                </div>
                <div className="prog-act">
                  {closed && <span className="prog-past">запись закрыта</span>}
                  {!closed && free !== null && (
                    <span className="prog-seats">
                      {free > 0 ? `мест: ${free}` : 'мест нет'}
                    </span>
                  )}
                  {!closed && !me && <a className="prog-cta" href="/login">Кабинет</a>}
                  {!closed && me && mine.length === 0 && (
                    <a className="prog-cta" href="/account/profile">Кабинет</a>
                  )}
                  {!closed && mine.map((s) => {
                    const full = free === 0 && !s.booked;
                    return (
                      <form action={toggleBooking} key={s.participant_id}>
                        <input type="hidden" name="sessionId" value={s.session_id} />
                        <input type="hidden" name="participantId" value={s.participant_id} />
                        <input type="hidden" name="booked" value={s.booked ? '0' : '1'} />
                        <button type="submit" className={s.booked ? 'kid kid-on' : 'kid'}
                                disabled={full} aria-pressed={s.booked}
                                aria-label={`${s.who}: ${
                                  full ? 'мест нет'
                                    : s.booked ? 'отменить запись' : 'записать'}`}>
                          {s.who}
                        </button>
                      </form>
                    );
                  })}
                </div>
              </div>
            </div>

            {due && <PayBox due={due} />}

            <p className="after">
              {me
                ? 'Отметки видно и в кабинете, на закладке «Неделя», — там же оплата.'
                : 'Чтобы записаться, войдите в кабинет: пароль не нужен, придёт код на почту. Там видно и своих детей, и оплату.'}
            </p>
          </section>

          <section className="wrap wrap-tint">
            <div className="inner">
              <div className="eyebrow">Как это устроено</div>
              <h2 className="h2">Правила простые<br />и их немного</h2>

              <div className="rules">
                <div className="rule">
                  <div className="rule-t">Приходят и дети, и взрослые</div>
                  <p className="rule-d">
                    Это не «сдать ребёнка на три часа»: взрослым за столом так же
                    интересно, и руки нужны всем. Малышам взрослый рядом нужен
                    обязательно — тесто тяжёлое, а глазурь горячая.
                  </p>
                </div>
                <div className="rule">
                  <div className="rule-t">Всё своё приносим мы</div>
                  <p className="rule-d">
                    Тесто, выкройки, глазурь, драже, карамель, посыпки, фартуки.
                    Приносить ничего не нужно. Разве что коробку, если домик
                    большой, — но коробка у нас тоже найдётся.
                  </p>
                </div>
                <div className="rule">
                  <div className="rule-t">Домик уезжает домой</div>
                  <p className="rule-d">
                    Всё, что собрали и украсили, забираете с собой в тот же день.
                    Он съедобный целиком, но обычно его сначала долго ставят на
                    видное место.
                  </p>
                </div>
                <div className="rule">
                  <div className="rule-t">Мы кормим</div>
                  <p className="rule-d">
                    Четыре-пять часов — это долго, поэтому чай, какао и что-нибудь
                    посерьёзнее сладкого на столе будет. Платить отдельно не нужно.
                  </p>
                </div>
                <div className="rule">
                  <div className="rule-t">Записываться нужно заранее</div>
                  <p className="rule-d">
                    Тесто Варя заводит по числу записанных, а мест немного. Если
                    планы изменились — снимите отметку в кабинете или напишите,
                    место уйдёт следующему.
                  </p>
                </div>
                <div className="rule">
                  <div className="rule-t">Оплата</div>
                  <p className="rule-d">
                    Картой, Apple Pay или Google Pay в кабинете, битом, пейбоксом
                    или наличными Варе. Квитанцию выпишем, если нужна.
                  </p>
                </div>
              </div>
            </div>
          </section>
        </>
      )}

      <section className="wrap">
        <div>
          <div className="eyebrow">Кабинет</div>
          <h2 className="h2">Запись и оплата —<br /><em>в личном кабинете</em></h2>
          <p className="lead">
            Пароль не нужен: вводите почту, получаете код из письма и заходите.
            Внутри видно, кто записан, что оплачено и что ещё идёт в студии.
          </p>
          <a href="/login" className="cta">Войти в кабинет</a>
        </div>
      </section>

      <footer>
        <div className="footer-logo">Re.Create.Art · Варя Перлина</div>
        <div className="footer-links">
          <a href="/studio">Студия</a>
          <a href="/camp">Лагерь</a>
          <a href="/embroidery">Курс вышивки</a>
          <a href="/portfolio">Портфолио</a>
          <a href="/agreement">Соглашение</a>
          <a href="/privacy-ru">Конфиденциальность</a>
        </div>
      </footer>
    </div>
  );
}

/**
 * Сколько человек отмечено и сколько из них оплачено. Ведёт на «Оплату»:
 * там уже выбрано нужное число людей и можно заплатить картой.
 */
function PayBox({ due }: { due: CampDue }) {
  if (due.booked === 0) return null;
  const owed = Math.max(due.booked - due.packDays - due.paidDays, 0);
  const paid = Math.min(due.packDays + due.paidDays, due.booked);

  if (owed === 0) {
    return (
      <div className="paybox">
        <div>
          <div className="paybox-t">
            Записано {paid} {plural(paid, 'человек', 'человека', 'человек')}, всё оплачено
          </div>
          <p className="paybox-d">Ждём вас. Отметки видно в кабинете.</p>
        </div>
        <a className="cta" href="/account">Кабинет</a>
      </div>
    );
  }

  const can = due.dayPrice !== null || due.offers.length > 0;
  const cost = can ? packCost(owed, due.dayPrice ?? 0, due.offers) : null;

  return (
    <div className="paybox">
      <div>
        <div className="paybox-t">
          {paid > 0
            ? `Ещё не оплачено: ${owed} ${plural(owed, 'человек', 'человека', 'человек')}`
            : `Записано ${owed} ${plural(owed, 'человек', 'человека', 'человек')}`}
          {cost === null ? '' : ` · ${money(cost, 'ILS')}`}
        </div>
        <p className="paybox-d">
          {paid > 0 ? `Из ${due.booked} отмеченных оплачено ${paid}. ` : ''}
          Платить можно картой в кабинете или наличными Варе — хоть в день
          мастер-класса.
        </p>
      </div>
      <a className="cta" href="/account/pay">Оплатить</a>
    </div>
  );
}
