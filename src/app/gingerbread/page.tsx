import type { Metadata } from 'next';
import { currentUser } from '@/lib/session';
import { familyOwners } from '@/lib/family';
import {
  campDue, eventDays, eventSlotsForUser, publicEvents,
  type CampDue, type EventDay, type PublicEvent, type SlotRow,
} from '@/lib/studio';
import { toggleBooking } from '@/app/account/actions';
import { dayMonth, eventClosed, hhmm, money, packCost, plural, todayISO } from '@/lib/format';
import { CAMP_CSS } from '@/app/camp/styles';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Пряничные домики · Re.Create.Art',
  description:
    'Мастер-класс по пряничным домикам в студии Вари Перлиной на Старом Севере Тель-Авива:'
    + ' тесто, выпечка, сборка и глазурь. Днём с детьми, вечером только для взрослых.',
};

/**
 * Один большой кадр рядом с текстом — только на этой странице, поэтому
 * и стили здесь, а не в общем CAMP_CSS. Фото вертикальное, так что
 * колонка под него уже текстовой; на телефоне оно идёт первым.
 */
const GB_CSS = `
  .lp .figure { display: grid; grid-template-columns: 0.8fr 1fr; gap: 24px 56px; align-items: center; }
  .lp .figure img { width: 100%; aspect-ratio: 4/5; object-fit: cover; display: block; }
  @media (max-width: 900px) {
    .lp .figure { grid-template-columns: 1fr; gap: 30px; }
    .lp .figure img { aspect-ratio: 3/4; }
  }
`;

const DOW = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
/** «Вдвоём», «втроём» — для цены на компанию. */
const TOGETHER = ['', 'одному', 'вдвоём', 'втроём', 'вчетвером', 'впятером', 'вшестером'];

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

/** Один мастер-класс со всем, что про него нужно знать странице. */
type Shift = {
  mk: PublicEvent;
  day: EventDay | null;
  free: number | null;
  closed: boolean;
  /** Кого из семьи сюда вообще пускают: во взрослый — только взрослых. */
  mine: SlotRow[];
  due: CampDue | null;
  adults: boolean;
};

/**
 * Страница мастер-класса по пряничным домикам. Даты, цена и места живут
 * в базе — в тех же группах, по которым идёт запись и считаются деньги.
 * Поэтому «осталось два места» здесь не надпись, а правда.
 *
 * Группы ищем по названию: когда они пройдут и Варя заведёт следующие,
 * страница сама подхватит новые, а не покажет чужой мастер-класс.
 */
export default async function GingerbreadPage() {
  const events = await publicEvents();
  const mks = events
    .filter((e) => e.kind === 'event' && /пряничн/i.test(e.title))
    .sort((a, b) => a.starts_on.localeCompare(b.starts_on)
      || a.starts_at.localeCompare(b.starts_at));

  const me = await currentUser();
  const owners = me ? await familyOwners(me.id) : [];
  const [dayLists, slots, dues] = await Promise.all([
    Promise.all(mks.map((e) => eventDays(e.id))),
    me ? eventSlotsForUser(me.id) : Promise.resolve([] as SlotRow[]),
    me ? campDue(owners) : Promise.resolve([] as CampDue[]),
  ]);

  // Берём ближайший непрошедший день: если от прошлого мастер-класса
  // в группе остался день, страница должна звать на будущий, а не на него.
  const today = todayISO();
  const shifts: Shift[] = mks.map((mk, i) => {
    const day = dayLists[i].find((d) => d.held_on >= today) ?? dayLists[i][0] ?? null;
    return {
      mk,
      day,
      free: day && day.capacity !== null ? Math.max(day.capacity - day.taken, 0) : null,
      closed: day ? eventClosed(day.held_on) : false,
      mine: slots.filter((s) => s.group_id === mk.id),
      due: dues.find((d) => d.groupId === mk.id) ?? null,
      adults: mk.audience === 'adults',
    };
  });

  const family = shifts.find((s) => !s.adults) ?? null;
  const night = shifts.find((s) => s.adults) ?? null;
  const first = shifts[0] ?? null;
  const when = first?.day ?? null;

  // Цены дневного: первый человек по цене занятия, остальные — пакетами.
  // Если шаг между пакетами везде одинаковый, так и пишем — «каждый
  // следующий по 150». Если Варя сделает его неровным, покажем пакеты
  // как есть, а не красивую, но неверную фразу.
  const one = family ? Number(family.mk.price) : 0;
  const packs = [...(family?.mk.pass_offers ?? [])].sort((a, b) => a.lessons - b.lessons);
  const steps = packs.map((o, i) => o.price - (i === 0 ? one : packs[i - 1].price));
  const step = steps.length > 0 && steps.every((x) => x === steps[0]) ? steps[0] : null;

  return (
    <div className="lp">
      <style dangerouslySetInnerHTML={{ __html: CAMP_CSS }} />
      <style dangerouslySetInnerHTML={{ __html: GB_CSS }} />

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
            {!when
              ? `Раскатываем тесто, печём стены и крышу, собираем домик на глазури и
                 украшаем всем, что найдётся сладкого. Дату ближайшего мастер-класса
                 напишем здесь.`
              : family && night
                ? `${dowName(when.held_on)}, ${dayMonth(when.held_on)}, дважды.
                   Днём, с ${hhmm(family.mk.starts_at)}, — с детьми: раскатываем тесто,
                   печём стены и крышу, собираем домик на глазури и обклеиваем его всем,
                   что найдётся сладкого. Вечером, с ${hhmm(night.mk.starts_at)}, — то же
                   самое, только без детей. Домик уезжает с вами.`
                : `${dowName(when.held_on)}, ${dayMonth(when.held_on)},
                   с ${hhmm(first!.mk.starts_at)}. Раскатываем тесто, печём стены и крышу,
                   собираем домик на глазури и обклеиваем его всем, что найдётся
                   сладкого. Домик уезжает с вами.`}
          </p>
          <a href={when ? '#zapis' : 'mailto:info@re-create.art'} className="hero-cta">
            {when ? 'Записаться' : 'Написать Варе'}
          </a>
        </div>
        <div className="hero-right">
          {/* Кадр держим чуть выше обычного: домики стоят в середине, а
              при общем сдвиге вниз от них остаются одни крыши. */}
          <img src="/gingerbread.jpg" style={{ objectPosition: '50% 62%' }}
               alt="Три пряничных домика в глазури на столе, за ними Варя у плиты" />
        </div>
      </section>

      {!when ? (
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
              {shifts.map((s) => (
                <div className="sked-row" key={s.mk.id}>
                  <div className="sked-days">{dowName(s.day!.held_on)}</div>
                  <div className="sked-time">
                    {hhmm(s.mk.starts_at)} — {endsAt(s.mk)}
                  </div>
                  <div className="sked-what">
                    {dayMonth(s.day!.held_on)}
                    <span className="sked-tag">
                      {s.adults ? 'Только взрослым' : 'Детям и взрослым'}
                    </span>
                    <span className="sked-note">
                      {s.adults
                        ? 'Вместо вечернего взрослого занятия: тот же стол, но без детей.'
                        : 'Приходят вместе: взрослый за столом нужен не меньше ребёнка.'}
                      {s.mk.capacity ? ` Мест ${s.mk.capacity}.` : ''}
                      {s.free !== null && !s.closed
                        ? s.free > 0 ? ` Свободно ${s.free}.` : ' Мест уже нет.'
                        : ''}
                    </span>
                  </div>
                </div>
              ))}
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
                Считается по людям, а не по домикам: каждый лепит и украшает сам,
                а сколько из этого выйдет домиков, решаете вы. Тесто, начинка,
                глазурь и украшения — всё студийное, приносить ничего не нужно.
              </p>
              <div className="prices">
                {family && (
                  <div className="price">
                    <div className="price-kind">Днём · первый человек</div>
                    <div className="price-sum">{one} <span>₪</span></div>
                    <p className="price-desc">
                      Ребёнок или взрослый — цена одна. Дети помладше приходят
                      со своим взрослым, и он тоже считается.
                    </p>
                  </div>
                )}
                {family && step !== null && (
                  <div className="price">
                    <div className="price-kind">Днём · каждый следующий</div>
                    <div className="price-sum">{step} <span>₪</span></div>
                    <div className="price-per">
                      {packs.map((o) => `${TOGETHER[o.lessons] ?? `${o.lessons} человек`
                        } — ${o.price} ₪`).join(', ')}
                    </div>
                    <p className="price-desc">
                      Второй ребёнок, мама с ребёнком, вся семья — считаем
                      просто по головам.
                    </p>
                  </div>
                )}
                {family && step === null && packs.map((o) => (
                  <div className="price" key={o.lessons}>
                    <div className="price-kind">
                      Днём · {o.lessons} {plural(o.lessons, 'человек', 'человека', 'человек')}
                    </div>
                    <div className="price-sum">{o.price} <span>₪</span></div>
                    <div className="price-per">
                      {money(Math.round(o.price / o.lessons), 'ILS')} с человека
                    </div>
                    <p className="price-desc">
                      Ребёнок со взрослым, двое детей, вся семья — считаем просто
                      по головам.
                    </p>
                  </div>
                ))}
                {night && (
                  <div className="price">
                    <div className="price-kind">Вечером · взрослым</div>
                    <div className="price-sum">{Number(night.mk.price)} <span>₪</span></div>
                    <div className="price-per">с человека</div>
                    <p className="price-desc">
                      Вечерний мастер-класс идёт вместо обычного взрослого
                      занятия. Абонемент на него не тратится: он сам по себе.
                    </p>
                  </div>
                )}
              </div>
              <p className="after">
                Оплата картой в кабинете, наличными или переводом Варе. Место
                держится за тем, кто записан, — оплатить можно и в день
                мастер-класса.
              </p>
            </div>
          </section>

          <section className="wrap">
            <div className="figure">
              <img src="/gb-5.jpg"
                   alt="Пряничный особняк с колоннадой и круглой башней на подложке из теста" />
              <div>
                <div className="eyebrow">Не только избушки</div>
                <h2 className="h2">Домик бывает<br /><em>и вот таким</em></h2>
                <p className="lead">
                  Избушка с трубой — уже победа: главное, чтобы она стояла.
                  Но если хочется колоннаду, балкон и круглую башню, скажите
                  заранее — выкройку нарисуем, а стены рассчитаем так, чтобы
                  всё это держалось на глазури и доехало домой целым.
                </p>
              </div>
            </div>
          </section>

          <section className="wrap" id="zapis">
            <div className="eyebrow">Запись</div>
            <h2 className="h2">Кто придёт<br /><em>из ваших</em></h2>
            <p className="lead">
              Отмечайте всех, кто будет лепить. От этого зависит, сколько теста
              Варя замесит, — поэтому отметка важнее, чем кажется. Снять её можно
              в любой момент до {dayMonth(when.held_on)}.
              {night && ' В вечерний пускают только взрослых, поэтому в его строке дети и не предлагаются.'}
            </p>

            <div className="prog">
              {shifts.map((s) => (
                <div className={s.closed ? 'prog-row is-past' : 'prog-row'} key={s.mk.id}>
                  <div>
                    <span className="prog-dow">{dowName(s.day!.held_on)}</span>
                    <span className="prog-day">{dayMonth(s.day!.held_on)}</span>
                  </div>
                  <div className="prog-what">
                    {s.adults ? 'Взрослым' : 'Детям и взрослым'}, с {hhmm(s.mk.starts_at)}
                  </div>
                  <div className="prog-act">
                    {s.closed && <span className="prog-past">запись закрыта</span>}
                    {!s.closed && s.free !== null && (
                      <span className="prog-seats">
                        {s.free > 0 ? `мест: ${s.free}` : 'мест нет'}
                      </span>
                    )}
                    {!s.closed && !me && <a className="prog-cta" href="/login">Кабинет</a>}
                    {!s.closed && me && s.mine.length === 0 && (
                      <a className="prog-cta" href="/account/profile">Кабинет</a>
                    )}
                    {!s.closed && s.mine.map((r) => {
                      const full = s.free === 0 && !r.booked;
                      return (
                        <form action={toggleBooking} key={r.participant_id}>
                          <input type="hidden" name="sessionId" value={r.session_id} />
                          <input type="hidden" name="participantId" value={r.participant_id} />
                          <input type="hidden" name="booked" value={r.booked ? '0' : '1'} />
                          <button type="submit" className={r.booked ? 'kid kid-on' : 'kid'}
                                  disabled={full} aria-pressed={r.booked}
                                  aria-label={`${r.who}, ${
                                    s.adults ? 'вечером' : 'днём'}: ${
                                    full ? 'мест нет'
                                      : r.booked ? 'отменить запись' : 'записать'}`}>
                            {r.who}
                          </button>
                        </form>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            {shifts.map((s) => (s.due
              ? <PayBox due={s.due} when={shifts.length > 1 ? (s.adults ? 'вечером' : 'днём') : null}
                        key={s.mk.id} />
              : null))}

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
                  <div className="rule-t">Днём с детьми, вечером без</div>
                  <p className="rule-d">
                    Дневной — семейный: это не «сдать ребёнка на четыре часа»,
                    взрослым за столом так же интересно, и руки нужны всем.
                    Малышам взрослый рядом нужен обязательно — тесто тяжёлое, а
                    глазурь горячая. Вечерний — взрослый, вместо обычного
                    вечернего занятия.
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
                    За столом будет чай, какао и что-нибудь посерьёзнее сладкого:
                    и днём, и вечером это надолго. Платить отдельно не нужно.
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
 * там уже выбрано нужное число людей и можно заплатить картой. Когда
 * мастер-классов два, каждый считается отдельно — отсюда и «днём».
 */
function PayBox({ due, when }: { due: CampDue; when: string | null }) {
  if (due.booked === 0) return null;
  const owed = Math.max(due.booked - due.packDays - due.paidDays, 0);
  const paid = Math.min(due.packDays + due.paidDays, due.booked);
  const tail = when ? ` ${when}` : '';

  if (owed === 0) {
    return (
      <div className="paybox">
        <div>
          <div className="paybox-t">
            Записано {paid} {plural(paid, 'человек', 'человека', 'человек')}
            {tail}, всё оплачено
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
            ? `Ещё не оплачено${tail}: ${owed} ${plural(owed, 'человек', 'человека', 'человек')}`
            : `Записано ${owed} ${plural(owed, 'человек', 'человека', 'человек')}${tail}`}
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
