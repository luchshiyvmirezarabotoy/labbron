import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, ArrowRight, Bell, CalendarDays, Check, ChevronDown, CircleDot, ClipboardList, Clock, FlaskConical, KeyRound, LayoutGrid, LogOut, MapPin, Microscope, Search, Settings, Wrench, X, Zap } from 'lucide-react';
import './style.css';

const roles = { student: 'Студент', staff: 'Лаборант', admin: 'Администратор' };
const statuses = {
  booked: ['Забронирован', 'blue'],
  issued: ['Выдан', 'amber'],
  returned: ['Возвращён', 'green'],
  cancelled: ['Отменён', 'muted'],
};
const categories = { 'Измерения': Activity, 'Оптика': Microscope, 'Питание': Zap };
const timeZone = 'Europe/Moscow';
const formatDate = new Intl.DateTimeFormat('ru', { timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const formatTime = new Intl.DateTimeFormat('ru', { timeZone, hour: '2-digit', minute: '2-digit' });
const today = new Intl.DateTimeFormat('ru', { timeZone, day: 'numeric', month: 'long', weekday: 'long' }).format(new Date());
const hour = 3600000;
const moscowOffset = 3 * hour;

function intervalText(slot) {
  const start = new Date(slot.startsAt);
  const end = new Date(slot.endsAt);
  return formatDate.format(start) + ' — ' +
    (moscowInput(+start).slice(0, 10) === moscowInput(+end).slice(0, 10) ? formatTime : formatDate).format(end);
}

function moscowInput(date) {
  return new Date(date + moscowOffset).toISOString().slice(0, 16);
}

function firstFreeHour(slots, earliestStart, latestEnd) {
  let start = earliestStart;
  for (const slot of slots) {
    if (Date.parse(slot.startsAt) >= start + hour) break;
    const end = Date.parse(slot.endsAt);
    if (end > start) start = Math.ceil(end / 60000) * 60000;
  }
  return start + hour <= latestEnd ? start : null;
}

async function api(path, body) {
  const response = await fetch('/api/' + path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-LabBron': '1' },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const labels = { 401: 'Проверьте почту и пароль.', 403: 'У вас нет доступа к этому действию.',
      429: 'Слишком много попыток. Попробуйте через минуту.' };
    const error = new Error(result?.message || labels[response.status] || 'Запрос не выполнен.');
    error.status = response.status;
    throw error;
  }
  return result;
}

function Brand() {
  return <div className="brand"><div className="brand-mark"><FlaskConical size={21}/></div>ЛабБронь</div>;
}

function App() {
  const [data, setData] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState('catalog');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [booking, setBooking] = useState(null);
  const [returning, setReturning] = useState(null);
  const [cancelling, setCancelling] = useState(null);
  const [entry, setEntry] = useState('login');
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);

  async function reload() {
    try { setData(await api('dashboard')); }
    catch (error) {
      if (error.status === 401) setData(null);
      else setMessage({ error: true, text: error.message });
    } finally { setLoaded(true); }
  }
  useEffect(() => { reload(); }, []);

  async function login(event) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setMessage(null);
    try {
      await api('session', form);
      setTab('catalog');
      setQuery('');
      setCategory('');
      await reload();
    } catch (error) { setMessage({ error: true, text: error.message }); }
    finally { setBusy(false); }
  }

  async function logout() {
    setBusy(true);
    try { await api('logout', {}); setData(null); setMessage(null); }
    catch (error) { setMessage({ error: true, text: error.message }); }
    finally { setBusy(false); }
  }

  async function act(id, action, details = {}) {
    setBusy(true);
    try {
      await api('bookings/' + id + '/' + action, details);
      setReturning(null);
      await reload();
      setMessage({ text: { issue: 'Выдача оформлена', return: 'Возврат оформлен', cancel: 'Бронь отменена' }[action] });
    } catch (error) { setMessage({ error: true, text: error.message }); }
    finally { setBusy(false); }
  }

  if (!loaded) return <div className="loading">Загрузка ЛабБрони…</div>;
  if (!data) return <main className="login-page"><section className="login-card">
    {entry === 'register' ? <Registration onBack={() => setEntry('login')}
      onSaved={async () => { setEntry('login'); setTab('catalog'); await reload(); }}/> : <>
    <Brand/><h1>Вход в ЛабБронь</h1>
    <form className="fields" onSubmit={login}>
      <label>Почта<input required name="email" type="email" autoComplete="username" placeholder="name@lab.test"/></label>
      <label>Пароль<input required name="password" type="password" autoComplete="current-password"/></label>
      <button className="primary wide" disabled={busy}>Войти <ArrowRight size={16}/></button>
    </form>
    {message && <p role="alert" className="error">{message.text}</p>}
    <button className="secondary login-switch" onClick={() => {setMessage(null); setEntry('register');}}>Зарегистрироваться</button>
    </>}
  </section></main>;

  const staff = data.user.role === 'staff';
  const admin = data.user.role === 'admin';
  const canBook = !staff && !admin;
  const bookingLabel = canBook ? 'Мои бронирования' : 'Журнал выдачи';
  const sectionName = { catalog: 'Оборудование', bookings: bookingLabel, repairs: 'Ремонт',
    notifications: 'Уведомления', admin: 'Управление', account: 'Мой аккаунт' }[tab];
  const active = data.bookings.filter(row => row.status === 'booked' || row.status === 'issued').length;
  const filtered = data.items.filter(item => (!category || item.category === category)
    && (item.name + ' ' + item.code).toLowerCase().includes(query.trim().toLowerCase()));
  const role = roles[data.user.role];

  return <div className="layout">
    <aside className="sidebar">
      <Brand/>
      <nav aria-label="Разделы">
        <button className={tab === 'catalog' ? 'selected' : ''} onClick={() => setTab('catalog')}><LayoutGrid size={18}/> Оборудование</button>
        <button className={tab === 'bookings' ? 'selected' : ''} onClick={() => setTab('bookings')}><CalendarDays size={18}/> {bookingLabel}</button>
        {(staff || admin) && <button className={tab === 'repairs' ? 'selected' : ''} onClick={() => setTab('repairs')}><Wrench size={18}/> Ремонт</button>}
        <button className={tab === 'notifications' ? 'selected' : ''} onClick={() => setTab('notifications')}><Bell size={18}/> Уведомления {data.unread > 0 && <span className="nav-count">{data.unread}</span>}</button>
        {admin && <button className={tab === 'admin' ? 'selected' : ''} onClick={() => setTab('admin')}><Settings size={18}/> Управление</button>}
        <button className={tab === 'account' ? 'selected' : ''} onClick={() => setTab('account')}><KeyRound size={18}/> Мой аккаунт</button>
      </nav>
      <div className="profile"><button onClick={logout} disabled={busy} title="Сменить пользователя" aria-label="Сменить пользователя"><span className="avatar">{initials(data.user.name)}</span><span><strong>{data.user.name}</strong><small>{role}</small></span><LogOut size={15}/></button></div>
    </aside>
    <main className="content">
      <div className="topline"><span>Лаборатории <span className="slash">/</span> {sectionName}</span><span className="date"><CalendarDays size={15}/> {today}</span></div>
      {data.user.status === 'pending' && <div className="verification-notice" role="status">
        <span className="badge amber">Неверифицированный аккаунт</span>
        <span>Бронировать уже можно. Прибор выдадут после проверки студенческого билета.</span>
      </div>}
      {tab === 'catalog' ? <>
        <header><h1>Оборудование</h1><p>Каталог приборов университетских лабораторий.</p></header>
        <div className="summary">
          <Metric icon={LayoutGrid} label="Всего приборов" value={data.items.length}/>
          <Metric icon={Check} label="Свободно сейчас" value={data.items.filter(item => item.condition === 'ready' && !item.reservedNow).length}/>
          <Metric icon={CalendarDays} label={canBook ? 'Мои активные брони' : 'Активные брони'} value={active}/>
        </div>
        <div className="filters">
          <label className="search"><Search size={18}/><input aria-label="Поиск прибора" value={query} onChange={event => setQuery(event.target.value)} placeholder="Название или номер прибора"/></label>
          <label className="select"><select aria-label="Категория" value={category} onChange={event => setCategory(event.target.value)}><option value="">Все категории</option>{Object.keys(categories).map(name => <option key={name}>{name}</option>)}</select><ChevronDown size={16}/></label>
        </div>
        <div className="cards">
          {filtered.map(item => <EquipmentCard key={item.id} item={item} staff={!canBook} onOpen={() => setBooking(item)}/>)}
        </div>
        {!filtered.length && <div className="empty">По этому запросу ничего не найдено.</div>}
      </> : tab === 'bookings' ? <>
        <header><h1>{bookingLabel}</h1><p>{canBook ? 'Предстоящие бронирования и история выдачи.' : 'Бронирования, выдача и возврат приборов.'}</p></header>
        {!canBook && <div className="summary">
          <Metric icon={CalendarDays} label="Ожидают выдачи" value={data.bookings.filter(row => row.status === 'booked').length}/>
          <Metric icon={Clock} label="Выданы" value={data.bookings.filter(row => row.status === 'issued').length}/>
          <Metric icon={Check} label="Возвращены" value={data.bookings.filter(row => row.status === 'returned').length}/>
        </div>}
        {data.bookings.length ? <div className="rows">
          {data.bookings.map(row => {
            const [status, color] = statuses[row.status];
            return <article className="row" key={row.id}><div className="row-icon"><ClipboardList size={20}/></div>
              <div className="row-details"><strong>{row.equipment}</strong><small>{formatDate.format(new Date(row.startsAt))} — {formatDate.format(new Date(row.endsAt))}{!canBook ? ' · ' + row.student : ''}</small>{row.purpose && <small>{row.purpose}</small>}</div>
              {!canBook && row.studentStatus === 'pending' && <span className="badge amber">Неверифицированный аккаунт</span>}
              {!canBook && row.studentStatus === 'removed' && <span className="badge muted">Аккаунт аннулирован</span>}
              <span className={'badge ' + color}>{status}</span>
              {!admin && row.status === 'booked' && <button className={staff ? 'primary' : 'secondary'} disabled={busy || (staff && row.studentStatus === 'pending')}
                title={staff && row.studentStatus === 'pending' ? 'Требуется подтверждение аккаунта' : undefined}
                onClick={() => act(row.id, staff ? 'issue' : 'cancel')}>{staff ? 'Выдать' : 'Отменить'}</button>}
              {admin && row.status === 'booked' && <button className="secondary" onClick={() => setCancelling(row)}>Отменить бронь</button>}
              {staff && row.status === 'issued' && <button className="primary" onClick={() => setReturning(row)}>Принять</button>}
            </article>;
          })}
        </div> : <div className="empty"><CalendarDays size={24}/><strong>Бронирований пока нет</strong><button className="secondary" onClick={() => setTab('catalog')}>Открыть каталог</button></div>}
      </> : tab === 'repairs' ? <Repairs items={data.items} changed={reload}/>
        : tab === 'admin' ? <Admin currentUser={data.user.id} changed={reload}/>
        : tab === 'notifications' ? <Notifications changed={reload}/>
        : <PasswordSettings name={data.user.name}/>}
    </main>
    {message && <div className={'toast ' + (message.error ? 'failed' : '')} role={message.error ? 'alert' : 'status'}>{message.text}<button className="icon-btn" aria-label="Закрыть сообщение" onClick={() => setMessage(null)}><X size={17}/></button></div>}
    {booking && <BookingModal item={booking} staff={!canBook} earliestBooking={data.earliestBooking} latestBooking={data.latestBooking} onClose={() => setBooking(null)}
      onBooked={async () => { setBooking(null); setTab('bookings'); await reload(); setMessage({ text: 'Бронирование создано' }); }}/>}
    {cancelling && <Modal title="Отмена брони" onClose={() => setCancelling(null)}>
      <p>{cancelling.equipment} · {cancelling.student}</p>
      <EditForm endpoint={'bookings/' + cancelling.id + '/cancel'} submitLabel="Подтвердить отмену"
        onSaved={async () => { setCancelling(null); await reload(); setMessage({ text: 'Бронь отменена' }); }}>
        <label>Причина отмены<textarea name="notes" required maxLength={500}/></label>
      </EditForm>
    </Modal>}
    {returning && <Modal title="Возврат прибора" onClose={() => setReturning(null)}>
      <p>{returning.equipment}</p>
      <form onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        act(returning.id, 'return', { damaged: form.get('damaged') === 'on', notes: form.get('notes') });
      }}>
        <label className="check"><input type="checkbox" name="damaged"/> Обнаружена неисправность</label>
        <label>Комментарий<textarea name="notes" maxLength={500} placeholder="Состояние прибора"/></label>
        <button className="primary wide" disabled={busy}>Подтвердить возврат</button>
      </form>
    </Modal>}
  </div>;
}

function initials(name) { return name.split(' ').map(part => part[0]).slice(0, 2).join(''); }

function Metric({ icon: Icon, label, value }) {
  return <div className="metric"><div className="metric-icon"><Icon size={20}/></div><div><span>{label}</span><strong>{value}</strong></div></div>;
}

function EquipmentCard({ item, staff, onOpen }) {
  const Icon = categories[item.category] || CircleDot;
  const maintenance = item.condition !== 'ready';
  const status = maintenance ? 'На обслуживании' : item.reservedNow ? 'Занят сейчас' : 'Доступен сейчас';
  return <article className="card">
    <div className="card-top"><div className="item-icon"><Icon size={25}/></div><span className={'badge ' + (maintenance ? 'muted' : item.reservedNow ? 'amber' : 'green')}><i/>{status}</span></div>
    <div className="equipment-code">{item.code}</div>
    <h2>{item.name}</h2><p>{item.description}</p>
    {!maintenance && <div className="card-schedule"><Clock size={15}/>
      <span>{item.nextBooking ? 'Занято: ' + intervalText(item.nextBooking) : 'Предстоящих броней нет'}</span>
    </div>}
    <div className="card-bottom"><span><MapPin size={15}/>{item.room}</span>
      <button className="secondary" onClick={onOpen} disabled={maintenance}>{maintenance ? <Wrench size={15}/> : <>{staff ? 'Расписание' : 'Расписание и бронь'} <ArrowRight size={15}/></>}</button>
    </div>
  </article>;
}

function Modal({ title, children, onClose }) {
  const dialog = React.useRef(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="modal"><div className="modal-heading"><h2>{title}</h2><button className="icon-btn" aria-label="Закрыть" onClick={onClose}><X size={20}/></button></div>{children}</section>
  </dialog>;
}

function BookingModal({ item, staff, earliestBooking, latestBooking, onClose, onBooked }) {
  const [slots, setSlots] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [period, setPeriod] = useState({ start: '', end: '' });
  const [scheduleError, setScheduleError] = useState('');
  const earliest = Date.parse(earliestBooking);
  const latest = Date.parse(latestBooking);
  const minimumInput = moscowInput(earliest);
  const maximumInput = moscowInput(latest);
  const start = Date.parse(period.start + '+03:00');
  const end = Date.parse(period.end + '+03:00');
  const conflict = slots?.find(slot => start < Date.parse(slot.endsAt) && end > Date.parse(slot.startsAt));
  const outOfWindow = start < earliest || end > latest;
  const invalidTime = period.start && period.end && (outOfWindow || end <= start);
  const freeHour = slots && firstFreeHour(slots, earliest, latest);

  function chooseFreeHour(occupied) {
    const freeStart = firstFreeHour(occupied, earliest, latest);
    if (freeStart === null) return;
    setPeriod({ start: moscowInput(freeStart), end: moscowInput(freeStart + hour) });
  }

  async function loadSchedule(setInitialPeriod = false) {
    try {
      const current = await api('equipment/' + item.id + '/availability');
      setSlots(current);
      setScheduleError('');
      if (setInitialPeriod) chooseFreeHour(current);
    } catch (error) { setScheduleError(error.message); }
  }
  useEffect(() => {
    loadSchedule(true);
  }, [item.id]);
  async function submit(event) {
    event.preventDefault();
    if (conflict || invalidTime || !slots || scheduleError) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await api('bookings', { equipmentId: item.id, startsAt: new Date(start).toISOString(),
        endsAt: new Date(end).toISOString(), purpose: form.get('purpose') });
      await onBooked();
    } catch (error) {
      setError(error.message);
      if (error.status === 409) await loadSchedule();
    }
    finally { setBusy(false); }
  }
  return <Modal title={staff ? 'Расписание прибора' : 'Бронирование прибора'} onClose={onClose}>
    <p>{item.name} · {item.room}</p>
    {!staff && <p>Выбери любой интервал внутри семи дней с завтра. Время московское (МСК).</p>}
    <h3 className="schedule-heading">Занятые интервалы</h3>
    {scheduleError ? <div className="schedule-error"><p className="error" role="alert">Расписание не загрузилось. {scheduleError}</p>
      <button className="secondary" onClick={() => loadSchedule(!period.start)}>Повторить</button></div>
      : slots === null ? <p>Проверяем расписание…</p> : slots.length ?
        <ul className="slots">{slots.map(slot => <li key={slot.startsAt + slot.endsAt}><Clock size={15}/>{intervalText(slot)}{slot.status === 'issued' && <span className="badge amber">Выдан</span>}</li>)}</ul>
        : <p className="free">Предстоящих броней нет.</p>}
    {!staff && <form onSubmit={submit}><div className="dates">
      <label>Начало<input required type="datetime-local" name="start" min={minimumInput} max={maximumInput} value={period.start} onChange={event => {
        setError('');
        const value = event.target.value;
        const nextStart = Date.parse(value + '+03:00');
        const suggestedEnd = Math.min(nextStart + hour, latest);
        setPeriod({ start: value, end: Number.isFinite(suggestedEnd) ? moscowInput(suggestedEnd) : period.end });
      }}/></label>
      <label>Конец<input required type="datetime-local" name="end" min={period.start || minimumInput} max={maximumInput} value={period.end} onChange={event => {
        setError(''); setPeriod({ ...period, end: event.target.value });
      }}/></label></div>
      {conflict && <div className="schedule-error"><p role="status" className="error">Пересечение с бронью: {intervalText(conflict)}.</p>
        {freeHour !== null && <button type="button" className="secondary" onClick={() => {setError(''); chooseFreeHour(slots);}}>Выбрать ближайший свободный час</button>}</div>}
      {invalidTime && <p className="error" role="status">{outOfWindow ? 'Бронь должна помещаться в семь дней начиная с завтрашнего.'
        : 'Конец должен быть позже начала.'}</p>}
      <label>Цель бронирования<textarea name="purpose" maxLength={250} placeholder="Например, лабораторная работа № 2"/></label>
      <button className="primary wide" disabled={busy || !period.start || !period.end || !slots || !!scheduleError || !!conflict || !!invalidTime}>Подтвердить бронь</button></form>}
    {error && <p className="error" role="alert">{error}</p>}
  </Modal>;
}

function useResource(path) {
  const [value, setValue] = useState(null);
  const [error, setError] = useState('');
  async function reload() {
    try { setValue(await api(path)); setError(''); }
    catch (error) { setError(error.message); }
  }
  useEffect(() => { reload(); }, [path]);
  return { value, error, reload };
}

function Registration({ onBack, onSaved }) {
  const groups = useResource('registration/groups');
  return <>
    <Brand/><h1>Регистрация студента</h1>
    <p>После регистрации можно бронировать. Чтобы получить прибор, нужно подтверждение студенческого билета.</p>
    {groups.error ? <div className="schedule-error"><p className="error" role="alert">Список групп не загрузился.</p>
      <button className="secondary" onClick={groups.reload}>Повторить</button></div>
      : groups.value ? <EditForm endpoint="register" onSaved={onSaved} submitLabel="Создать аккаунт"
        prepare={form => ({...form, studyGroupId: Number(form.studyGroupId)})}>
        <label>Фамилия, имя, отчество<input name="name" required maxLength={100} autoComplete="name"/></label>
        <label>Почта<input name="email" type="email" required maxLength={160} autoComplete="email"/></label>
        <label>Учебная группа<select name="studyGroupId" defaultValue="" required>
          <option value="" disabled>Выбери группу</option>
          {groups.value.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select></label>
        <label>Номер студенческого билета<input name="studentCard" required inputMode="numeric"
          pattern="[0-9]{6}" maxLength={6} placeholder="6 цифр" title="Ровно шесть цифр"/></label>
        <label>Пароль<input name="password" type="password" required minLength={10} maxLength={128}
          autoComplete="new-password" placeholder="Не менее 10 символов"/></label>
      </EditForm> : <p>Загружаем учебные группы…</p>}
    <button className="secondary login-switch" onClick={onBack}>Вернуться ко входу</button>
  </>;
}

function EditForm({ endpoint, prepare, onSaved, submitLabel, children, danger = false }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError('');
    try {
      await api(endpoint, prepare ? prepare(form) : form);
      await onSaved();
    } catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }
  return <form className="fields" onSubmit={submit}>{children}
    {error && <p className="error" role="alert">{error}</p>}
    <button className={danger ? 'danger' : 'primary'} disabled={busy}>{busy ? 'Сохраняем…' : submitLabel}</button>
  </form>;
}

function Repairs({ items, changed }) {
  const repairs = useResource('repairs');
  const [editing, setEditing] = useState(null);
  const available = items.filter(item => !repairs.value?.some(row => row.equipmentId === item.id && !row.resolvedAt));
  async function saved() { setEditing(null); await Promise.all([repairs.reload(), changed()]); }
  return <>
    <header className="section-head"><div><h1>Ремонт</h1><p>Заявки и история обслуживания оборудования.</p></div>
      <button className="primary" disabled={!available.length} onClick={() => setEditing('new')}>Открыть ремонт</button></header>
    {repairs.error && <p className="error" role="alert">{repairs.error}</p>}
    {repairs.value?.length ? <div className="rows">{repairs.value.map(row =>
      <article className="row" key={row.id}><div className="row-icon"><Wrench size={20}/></div>
        <div className="row-details"><strong>{row.equipment}</strong><small>{formatDate.format(new Date(row.createdAt))} · {row.details || 'Неисправность при возврате'}</small>
          {row.resolvedAt && <small>{row.resolution}</small>}</div>
        <span className={'badge ' + (row.resolvedAt ? 'green' : 'amber')}>{row.resolvedAt ? 'Завершён' : 'В ремонте'}</span>
        {!row.resolvedAt && <button className="secondary" onClick={() => setEditing(row)}>Закрыть ремонт</button>}
      </article>)}</div> : repairs.value && <div className="empty">Заявок на ремонт пока нет.</div>}
    {editing === 'new' && <Modal title="Открыть ремонт" onClose={() => setEditing(null)}>
      <EditForm endpoint="repairs/open" prepare={form => ({...form, equipmentId: Number(form.equipmentId)})} onSaved={saved} submitLabel="Отправить на обслуживание">
        <label>Прибор<select name="equipmentId" required>{available.map(item => <option key={item.id} value={item.id}>{item.name} · {item.code}</option>)}</select></label>
        <label>Неисправность<textarea name="details" required maxLength={500}/></label>
        <p>Открытие ремонта отменит активные бронирования этого прибора.</p>
      </EditForm></Modal>}
    {editing && editing !== 'new' && <Modal title="Закрыть ремонт" onClose={() => setEditing(null)}>
      <p>{editing.equipment}</p>
      <EditForm endpoint={'repairs/' + editing.id + '/resolve'} onSaved={saved} submitLabel="Вернуть прибор в каталог">
        <label>Что было сделано<textarea name="resolution" required maxLength={500}/></label>
      </EditForm></Modal>}
  </>;
}

function Admin({ currentUser, changed }) {
  const directory = useResource('admin/directory');
  const [section, setSection] = useState('equipment');
  const [editing, setEditing] = useState(null);
  const [review, setReview] = useState(null);
  const [removing, setRemoving] = useState(null);
  const isEquipment = section === 'equipment';
  const isPending = section === 'requests';
  const people = directory.value?.people ?? [];
  const pending = people.filter(row => row.status === 'pending');
  const rows = isEquipment ? (directory.value?.equipment ?? [])
    : isPending ? pending : people.filter(row => row.status === 'active');
  async function saved() { setEditing(null); await Promise.all([directory.reload(), changed()]); }
  async function reviewed() { setReview(null); setRemoving(null); await saved(); }
  return <>
    <header><h1>Управление</h1><p>Инвентарный каталог и учётные записи лаборатории.</p></header>
    <div className="management-bar"><div className="segments" aria-label="Справочники">
      <button className={'secondary ' + (isEquipment ? 'active' : '')} onClick={() => setSection('equipment')}>Приборы</button>
      <button className={'secondary ' + (section === 'people' ? 'active' : '')} onClick={() => setSection('people')}>Пользователи</button>
      <button className={'secondary ' + (isPending ? 'active' : '')} onClick={() => setSection('requests')}>Заявки {pending.length > 0 && '· ' + pending.length}</button>
    </div>{!isPending && <button className="primary" disabled={!directory.value} onClick={() => setEditing({})}>{isEquipment ? 'Добавить прибор' : 'Добавить пользователя'}</button>}</div>
    {directory.error && <p className="error" role="alert">{directory.error}</p>}
    <div className="rows">{rows.map(row => <article className="row" key={row.id}>
      <div className="row-icon">{isEquipment ? <Microscope size={20}/> : <KeyRound size={20}/>}</div>
      <div className="row-details"><strong>{row.name}</strong><small>{isEquipment
        ? row.code + ' · ' + directory.value.labs.find(lab => lab.id === row.labId)?.name
        : row.email + ' · ' + roles[row.role]}</small>
        {!isEquipment && row.studyGroupId && <small>Группа {directory.value.groups.find(group => group.id === row.studyGroupId)?.name}</small>}
        {row.studentCard && <small>Студенческий № {row.studentCard}</small>}</div>
      {isPending && <><span className="badge amber">Неверифицированный аккаунт</span><button className="primary" onClick={() => setReview(row)}>Проверить заявку</button></>}
      {!isPending && row.role !== 'admin' && <button className="secondary" onClick={() => setEditing(row)}>Редактировать</button>}
      {!isEquipment && row.id !== currentUser && <button className="secondary danger-text" onClick={() => setRemoving(row)}>{isPending ? 'Отклонить' : 'Аннулировать'}</button>}
    </article>)}</div>
    {isPending && directory.value && !rows.length && <div className="empty">Новых заявок нет.</div>}
    {review && <Modal title="Проверка студенческого билета" onClose={() => setReview(null)}>
      <p>{review.name} · № {review.studentCard}</p>
      <EditForm endpoint={'admin/people/' + review.id + '/approve'} onSaved={reviewed} submitLabel="Подтвердить аккаунт">
        <p>Сверьте ФИО и номер студенческого билета с данными университета.</p>
      </EditForm>
    </Modal>}
    {removing && <Modal title={removing.status === 'pending' ? 'Отклонить заявку?' : 'Аннулировать аккаунт?'} onClose={() => setRemoving(null)}>
      <p>{removing.name}{removing.studentCard ? ' · № ' + removing.studentCard : ''}</p>
      <EditForm endpoint={'admin/people/' + removing.id + '/remove'} onSaved={reviewed} submitLabel={removing.status === 'pending' ? 'Отклонить заявку и отменить брони' : 'Аннулировать аккаунт'} danger>
        <p>Доступ закроется, невыданные брони отменятся. История выдач сохранится.</p>
      </EditForm>
    </Modal>}
    {editing && <Modal title={isEquipment ? (editing.id ? 'Редактировать прибор' : 'Новый прибор')
      : (editing.id ? 'Редактировать пользователя' : 'Новый пользователь')} onClose={() => setEditing(null)}>
      <EditForm endpoint={'admin/' + section} onSaved={saved} submitLabel="Сохранить"
        prepare={form => isEquipment ? { ...form, id: editing.id, labId: Number(form.labId), categoryId: Number(form.categoryId) }
          : { ...form, id: editing.id, studyGroupId: Number(form.studyGroupId) || null }}>
        <label>{isEquipment ? 'Название' : 'Имя'}<input name="name" required maxLength={isEquipment ? 120 : 100} defaultValue={editing.name}/></label>
        {isEquipment ? <>
          <label>Инвентарный код<input name="code" required maxLength={32} defaultValue={editing.code}/></label>
          <label>Лаборатория<select name="labId" defaultValue={editing.labId} required>{directory.value.labs.map(lab => <option value={lab.id} key={lab.id}>{lab.name} · {lab.room}</option>)}</select></label>
          <label>Категория<select name="categoryId" defaultValue={editing.categoryId} required>{directory.value.categories.map(category => <option value={category.id} key={category.id}>{category.name}</option>)}</select></label>
          <label>Описание<textarea name="description" maxLength={500} defaultValue={editing.description}/></label>
        </> : <>
          <label>Почта<input name="email" type="email" required maxLength={160} defaultValue={editing.email}/></label>
          <label>Роль<select name="role" defaultValue={editing.role || 'student'}><option value="student">Студент</option><option value="staff">Лаборант</option></select></label>
          <label>Учебная группа<select name="studyGroupId" defaultValue={editing.studyGroupId || ''}><option value="">Без группы</option>{directory.value.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label>
          <label>{editing.id ? 'Новый пароль (по желанию)' : 'Пароль'}<input name="password" type="password" minLength={10} maxLength={128} required={!editing.id} autoComplete="new-password"/></label>
        </>}
      </EditForm></Modal>}
  </>;
}

function Notifications({ changed }) {
  const notifications = useResource('notifications');
  const [markError, setMarkError] = useState('');
  async function markAll() {
    try {
      await api('notifications/read', {});
      setMarkError('');
      await Promise.all([notifications.reload(), changed()]);
    } catch (error) { setMarkError(error.message); }
  }
  return <>
    <header className="section-head"><div><h1>Уведомления</h1><p>Сообщения о событиях в ЛабБрони.</p></div>
      <button className="secondary" disabled={!notifications.value?.some(item => !item.readAt)} onClick={markAll}>Прочитать все</button></header>
    {(notifications.error || markError) && <p className="error" role="alert">{notifications.error || markError}</p>}
    {notifications.value?.length ? <div className="rows">{notifications.value.map(item =>
      <article className="row" key={item.id}><div className="row-icon"><Bell size={20}/></div>
        <div className="row-details"><strong>{item.message}</strong><small>{formatDate.format(new Date(item.createdAt))}</small></div>
        {!item.readAt && <span className="badge blue">Новое</span>}
      </article>)}</div> : notifications.value && <div className="empty">Уведомлений пока нет.</div>}
  </>;
}

function PasswordSettings({ name }) {
  const [saved, setSaved] = useState(0);
  return <>
    <header><h1>Мой аккаунт</h1><p>{name}</p></header>
    <section className="panel"><h2>Сменить пароль</h2>
      <EditForm key={String(saved)} endpoint="account/password" onSaved={() => setSaved(value => value + 1)} submitLabel="Сохранить пароль">
        <label>Текущий пароль<input name="currentPassword" type="password" autoComplete="current-password" required maxLength={128}/></label>
        <label>Новый пароль<input name="newPassword" type="password" autoComplete="new-password" required minLength={10} maxLength={128}/></label>
      </EditForm>
      {saved > 0 && <p className="success" role="status">Пароль сохранён.</p>}
    </section>
  </>;
}

createRoot(document.getElementById('root')).render(<App/>);

