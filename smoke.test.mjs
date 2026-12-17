import { test } from 'node:test';
import assert from 'node:assert/strict';

const base = process.env.LABBRON_URL ?? 'http://127.0.0.1:5088';

const config = [
  ['alex@lab.test', 'Alex-Lab-2026'],
  ['maria@lab.test', 'Maria-Lab-2026'],
  ['staff@lab.test', 'Staff-Lab-2026'],
  ['admin@lab.test', 'Admin-Lab-2026'],
];

function publicPost(path, form) {
  return fetch(base + '/api/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-LabBron': '1' },
    body: JSON.stringify(form),
  });
}

async function login(email, password) {
  const response = await publicPost('session', { email, password });
  assert.equal(response.status, 200);
  return sessionFrom(response);
}

function sessionFrom(response) {
  const cookie = response.headers.getSetCookie()[0].split(';')[0];
  return (path, body) => fetch(base + '/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-LabBron': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('reservation conflict, roles, repair, notifications and administration', async (t) => {
  const home = await fetch(base);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /ЛабБронь/);
  const health = await fetch(base + '/api/health');
  assert.equal(health.status, 200);
  const [first, second, staff, admin] = await Promise.all(config.map(pair => login(...pair)));
  const dashboard = await (await staff('dashboard')).json();
  assert.ok(dashboard.items.length >= 6);
  assert.equal((await first('admin/directory')).status, 403);
  assert.equal((await second('repairs')).status, 403);
  const directory = await (await admin('admin/directory')).json();
  const suffix = Date.now().toString(36);
  const equipment = { name: 'Учебный измеритель', code: 'QA-' + suffix, description: 'Интеграционная проверка',
    labId: directory.labs[0].id, categoryId: directory.categories[0].id };
  const createdItem = await admin('admin/equipment', equipment);
  assert.equal(createdItem.status, 200);
  const item = await createdItem.json();
  assert.equal((await admin('admin/equipment', { ...equipment, id: item.id, name: 'Измеритель для стенда' })).status, 200);
  assert.equal((await admin('admin/equipment', equipment)).status, 409);

  const email = 'qa-' + suffix + '@lab.test';
  const password = 'Test-Only-2026';
  const newPassword = 'Test-Rotated-2026';
  const person = await admin('admin/people', { name: 'Тестовый студент', email, password,
    role: 'student', studyGroupId: directory.groups[0].id });
  assert.equal(person.status, 200);
  const oldSession = await login(email, password);
  assert.equal((await oldSession('account/password', { currentPassword: password, newPassword })).status, 204);
  assert.equal((await oldSession('dashboard')).status, 401);
  const replacement = await login(email, newPassword);
  assert.equal((await replacement('dashboard')).status, 200);
  const start = Date.parse(dashboard.earliestBooking);
  const lastEnd = Date.parse(dashboard.latestBooking);
  assert.ok(start > Date.now() && start <= Date.now() + 24 * 60 * 60 * 1000);
  assert.equal(new Date(start).toISOString().slice(11, 16), '21:00');
  assert.equal(lastEnd - start, 7 * 24 * 60 * 60 * 1000);
  const booking = {
    equipmentId: item.id,
    startsAt: new Date(start).toISOString(),
    endsAt: new Date(start + 60 * 60 * 1000).toISOString(),
    purpose: 'Интеграционная проверка',
  };
  await t.test('student cancels own reservation and frees the time slot', async () => {
    const created = await first('bookings', booking);
    assert.equal(created.status, 201);
    const { id } = await created.json();
    assert.equal((await first('bookings/' + id + '/cancel', {})).status, 200);
    const dashboard = await (await first('dashboard')).json();
    assert.equal(dashboard.bookings.find(row => row.id === id).status, 'cancelled');
    const slots = await (await second('equipment/' + item.id + '/availability')).json();
    assert.equal(slots.length, 0);
  });

  await t.test('staff records a normal return and equipment stays available', async () => {
    const created = await second('bookings', booking);
    assert.equal(created.status, 201);
    const { id } = await created.json();
    assert.equal((await staff('bookings/' + id + '/issue', {})).status, 200);
    assert.equal((await staff('bookings/' + id + '/return', { damaged: false })).status, 200);
    const dashboard = await (await second('dashboard')).json();
    assert.equal(dashboard.bookings.find(row => row.id === id).status, 'returned');
    assert.equal(dashboard.items.find(row => row.id === item.id).condition, 'ready');
    const repairs = await (await staff('repairs')).json();
    assert.ok(!repairs.some(row => row.equipmentId === item.id));
  });

  await t.test('staff opens and resolves a manual repair', async () => {
    const created = await staff('repairs/open', { equipmentId: item.id, details: 'Плановое обслуживание' });
    assert.equal(created.status, 200);
    const { id } = await created.json();
    assert.equal((await first('bookings', booking)).status, 409);
    assert.equal((await staff('repairs/' + id + '/resolve', { resolution: 'Прибор проверен' })).status, 200);
    const dashboard = await (await first('dashboard')).json();
    assert.equal(dashboard.items.find(row => row.id === item.id).condition, 'ready');
  });

  const earlier = await first('bookings', { ...booking, startsAt: new Date(start - 1000).toISOString() });
  assert.equal(earlier.status, 400);
  assert.match((await earlier.json()).message, /семь дней/);
  const today = await first('bookings', { ...booking,
    startsAt: new Date(start - 24 * 60 * 60 * 1000).toISOString(),
    endsAt: new Date(start - 23 * 60 * 60 * 1000).toISOString() });
  assert.equal(today.status, 400);
  assert.match((await today.json()).message, /семь дней/);
  const [one, two] = await Promise.all([first('bookings', booking), second('bookings', booking)]);
  assert.deepEqual([one.status, two.status].sort(), [201, 409]);
  const winner = one.status === 201 ? first : second;
  const other = one.status === 201 ? second : first;
  const { id } = await (one.status === 201 ? one : two).json();
  assert.equal((await other('bookings/' + id + '/cancel', {})).status, 404);
  assert.equal((await winner('bookings/' + id + '/issue', {})).status, 403);
  const available = await (await winner('equipment/' + item.id + '/availability')).json();
  assert.ok(available.some(slot => Date.parse(slot.startsAt) === start));
  const otherCatalog = await (await other('dashboard')).json();
  const occupied = otherCatalog.items.find(row => row.id === item.id).nextBooking;
  assert.equal(Date.parse(occupied.startsAt), start);
  assert.equal(Date.parse(occupied.endsAt), start + 60 * 60 * 1000);
  assert.deepEqual(Object.keys(occupied).sort(), ['endsAt', 'startsAt']);
  assert.equal((await staff('bookings/' + id + '/issue', {})).status, 200);
  assert.equal((await admin('bookings/' + id + '/cancel', { notes: 'Проверка статуса' })).status, 409);
  assert.equal((await staff('bookings/' + id + '/issue', {})).status, 409);
  const adjacent = await other('bookings', { ...booking, startsAt: booking.endsAt,
    endsAt: new Date(start + 2 * 60 * 60 * 1000).toISOString() });
  assert.equal(adjacent.status, 201);
  const adjacentId = (await adjacent.json()).id;
  assert.equal((await staff('bookings/' + id + '/return', { damaged: true, notes: 'Нестабильное питание' })).status, 200);
  const history = await (await winner('dashboard')).json();
  assert.equal(history.bookings.find(row => row.id === id).status, 'returned');
  assert.equal(history.items.find(row => row.id === item.id).condition, 'service');
  const otherDashboard = await (await other('dashboard')).json();
  assert.equal(otherDashboard.bookings.find(row => row.id === adjacentId).status, 'cancelled');
  assert.equal((await other('bookings', booking)).status, 409);
  const notices = await (await other('notifications')).json();
  assert.ok(notices.some(notification => !notification.readAt && notification.message.includes('Бронь отменена')));
  assert.equal((await other('notifications/read', {})).status, 204);
  assert.equal((await (await other('dashboard')).json()).unread, 0);
  const repairs = await (await staff('repairs')).json();
  const repair = repairs.find(row => row.equipmentId === item.id && !row.resolvedAt);
  assert.ok(repair);
  assert.equal((await staff('repairs/' + repair.id + '/resolve', { resolution: 'Проверили источник питания' })).status, 200);
  const restored = await (await winner('dashboard')).json();
  assert.equal(restored.items.find(row => row.id === item.id).condition, 'ready');
  const rescheduled = await winner('bookings', booking);
  assert.equal(rescheduled.status, 201);
  const rescheduledId = (await rescheduled.json()).id;
  assert.equal((await admin('bookings/' + rescheduledId + '/cancel', {})).status, 400);
  const reason = 'Лаборатория закрыта на профилактику';
  assert.equal((await admin('bookings/' + rescheduledId + '/cancel', { notes: reason })).status, 200);
  const unlocked = await (await other('dashboard')).json();
  assert.equal(unlocked.items.find(row => row.id === item.id).nextBooking, null);
  const messages = await (await winner('notifications')).json();
  assert.ok(messages.some(notification => notification.message.includes(reason)));
  assert.equal((await other('bookings', booking)).status, 201);
  const later = { ...booking, startsAt: new Date(start + 72 * 60 * 60 * 1000).toISOString(),
    endsAt: new Date(start + 73 * 60 * 60 * 1000).toISOString() };
  assert.equal((await winner('bookings', later)).status, 201);
  const fullDay = { ...booking, startsAt: new Date(lastEnd - 13 * 60 * 60 * 1000).toISOString(),
    endsAt: new Date(lastEnd).toISOString() };
  assert.equal((await winner('bookings', { ...fullDay, endsAt: new Date(lastEnd + 60000).toISOString() })).status, 400);
  assert.equal((await winner('bookings', fullDay)).status, 201);
  const acrossMidnight = { ...booking,
    startsAt: new Date(start + (4 * 24 + 22) * 60 * 60 * 1000).toISOString(),
    endsAt: new Date(start + (6 * 24 + 2) * 60 * 60 * 1000).toISOString() };
  assert.equal((await winner('bookings', acrossMidnight)).status, 201);
  const outsideWeek = { ...booking, startsAt: new Date(start + 7 * 24 * 60 * 60 * 1000).toISOString(),
    endsAt: new Date(start + (7 * 24 + 1) * 60 * 60 * 1000).toISOString() };
  assert.equal((await winner('bookings', outsideWeek)).status, 400);
  const secondItem = dashboard.items.find(candidate => candidate.id !== item.id && candidate.condition === 'ready');
  const wholeWeek = { ...booking, equipmentId: secondItem.id, endsAt: new Date(lastEnd).toISOString() };
  assert.equal((await winner('bookings', wholeWeek)).status, 201);

  const groups = await (await fetch(base + '/api/registration/groups')).json();
  assert.deepEqual(groups.map(group => group.name).sort(),
    ['ИДБ', 'МДБ'].flatMap(prefix => [1, 2, 3, 4, 5].map(number => prefix + '-24-0' + number)).sort());
  const studentGroup = groups.find(group => group.name === 'МДБ-24-05');
  const applicant = { name: 'Петров Пётр Сергеевич', email: 'new-' + suffix + '@lab.test',
    password: 'Student-Reg-2026', studentCard: '002381', studyGroupId: studentGroup.id };
  assert.equal((await publicPost('register', { ...applicant, studentCard: '12345' })).status, 400);
  assert.equal((await publicPost('register', { ...applicant, studyGroupId: 9999 })).status, 400);
  const registered = await publicPost('register', applicant);
  assert.equal(registered.status, 201);
  const newSession = sessionFrom(registered);
  assert.equal((await publicPost('register', { ...applicant, email: 'duplicate-' + suffix + '@lab.test' })).status, 409);
  assert.equal((await publicPost('session', applicant)).status, 200);
  assert.equal((await (await newSession('dashboard')).json()).user.status, 'pending');
  const requests = (await (await admin('admin/directory')).json()).people;
  const newStudent = requests.find(row => row.email === applicant.email);
  assert.ok(newStudent);
  assert.equal(newStudent.name, applicant.name);
  assert.equal(newStudent.studentCard, '002381');
  assert.equal(newStudent.studyGroupId, studentGroup.id);
  assert.equal(newStudent.status, 'pending');
  assert.equal((await first('admin/people/' + newStudent.id + '/approve', {})).status, 403);
  const adminInbox = await (await admin('notifications')).json();
  assert.ok(adminInbox.some(notice => notice.message.includes(applicant.name)));
  const newBooking = { ...booking, startsAt: new Date(start + 48 * 60 * 60 * 1000).toISOString(),
    endsAt: new Date(start + 49 * 60 * 60 * 1000).toISOString() };
  const pendingBooking = await newSession('bookings', newBooking);
  assert.equal(pendingBooking.status, 201);
  const { id: pendingBookingId } = await pendingBooking.json();
  const adminJournal = await (await admin('dashboard')).json();
  assert.equal(adminJournal.bookings.find(row => row.id === pendingBookingId).studentStatus, 'pending');
  assert.equal((await staff('bookings/' + pendingBookingId + '/issue', {})).status, 409);
  assert.equal((await admin('admin/people/' + newStudent.id + '/approve', {})).status, 204);
  assert.equal((await admin('admin/people/' + newStudent.id + '/approve', {})).status, 409);
  assert.equal((await (await newSession('dashboard')).json()).user.status, 'active');
  assert.equal((await admin('admin/people/' + newStudent.id + '/remove', {})).status, 204);
  assert.equal((await newSession('dashboard')).status, 401);
  assert.equal((await publicPost('session', applicant)).status, 401);
  const afterRemoval = await (await staff('dashboard')).json();
  assert.ok(afterRemoval.bookings.some(row => row.student === applicant.name && row.status === 'cancelled'));
  assert.equal((await other('bookings', newBooking)).status, 201);
  const registeredAgain = await publicPost('register', applicant);
  assert.equal(registeredAgain.status, 201);
  const pendingAgain = (await (await admin('admin/directory')).json()).people.find(row => row.email === applicant.email);
  assert.notEqual(pendingAgain.id, newStudent.id);
  const raceBooking = { ...booking, startsAt: new Date(start + 24 * 60 * 60 * 1000).toISOString(),
    endsAt: new Date(start + 25 * 60 * 60 * 1000).toISOString() };
  const toReject = await sessionFrom(registeredAgain)('bookings', raceBooking);
  assert.equal(toReject.status, 201);
  const { id: rejectedBooking } = await toReject.json();
  assert.equal((await admin('admin/people/' + pendingAgain.id + '/remove', {})).status, 204);
  const afterRejection = await (await admin('dashboard')).json();
  assert.equal(afterRejection.bookings.find(row => row.id === rejectedBooking).status, 'cancelled');
  assert.equal((await publicPost('register', applicant)).status, 201);
  const raceAccount = (await (await admin('admin/directory')).json()).people.find(row => row.email === applicant.email);
  assert.equal((await admin('admin/people/' + raceAccount.id + '/approve', {})).status, 204);
  const raceSession = await login(applicant.email, applicant.password);
  const [reservation, removal] = await Promise.all([
    raceSession('bookings', raceBooking), admin('admin/people/' + raceAccount.id + '/remove', {}),
  ]);
  assert.equal(removal.status, 204);
  assert.ok([201, 401, 403].includes(reservation.status), await reservation.text());
  const afterRace = await (await staff('dashboard')).json();
  assert.ok(!afterRace.bookings.some(row => row.student === applicant.name && row.status === 'booked'));
  const adminAccount = directory.people.find(row => row.role === 'admin');
  const staffAccount = directory.people.find(row => row.role === 'staff');
  assert.equal((await admin('admin/people/' + adminAccount.id + '/remove', {})).status, 409);
  assert.equal((await admin('admin/people/' + staffAccount.id + '/remove', {})).status, 204);
  assert.equal((await staff('dashboard')).status, 401);
});
