import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Db } from '@/lib/db/client';
import { charges, orderItems } from '@/lib/db/schema';
import { parseOptionGroups } from '@/lib/menu/options';
import {
  clearHost,
  hostedFridaysBetween,
  loadCalendar,
  loadFriday,
  lockDueFridays,
  lockFriday,
  openBalancesFor,
  recordPayment,
  setAttendance,
  setCancelled,
  setDrinksOptOut,
  setFlat,
  setHost,
  setPaused,
  setRestaurant,
  settleDebt,
  settleFriday,
  setTip,
  setVoucher,
  takeOverFriday,
} from '@/lib/services/fridays';
import { addAbsence, addGuest, createMember } from '@/lib/services/members';
import { addItem, setDefaultDish, setItemPrice, setNoFoodDefault } from '@/lib/services/orders';
import {
  addMissingDish,
  createDish,
  createRestaurant,
  deleteAllDishes,
  deleteRestaurant,
  getRestaurant,
  listDishes,
  setHostRestaurant,
  setRestaurantArchived,
  updateRestaurant,
} from '@/lib/services/restaurants';
import { foodLines, shareLines } from '@/lib/balance';
import { createTestDb } from '@/test/db';

const FRIDAY = '2026-10-16';
const BEFORE = new Date('2026-10-16T12:00:00Z');
const AFTER = new Date('2026-10-16T17:35:00Z');

let db: Db;
let close: () => Promise<void>;

async function setup() {
  const patrick = (
    await createMember(db, { name: 'Patrick', isAdmin: true, isDefaultHost: true }, null)
  ).member;
  const anna = (await createMember(db, { name: 'Anna' }, patrick.id)).member;
  const ben = (await createMember(db, { name: 'Ben' }, patrick.id)).member;
  const clara = (await createMember(db, { name: 'Clara' }, patrick.id)).member;
  const pizzeria = await createRestaurant(db, {
    name: 'Pizzeria Test',
    cuisine: 'Pizza',
    lieferandoUrl: null,
    minOrderCents: 1500,
    deliveryFeeCents: 300,
    freeDeliveryFromCents: null,
    serviceFeeCents: 0,
    notes: null,
  });
  await createDish(db, pizzeria.id, {
    category: 'Pizza',
    name: 'Margherita',
    description: null,
    priceCents: 800,
    optionGroups: parseOptionGroups('Größe (1): Normal | Groß +2').groups,
  });
  await createDish(db, pizzeria.id, {
    category: 'Pizza',
    name: 'Salami',
    description: null,
    priceCents: 900,
    optionGroups: [],
  });
  const [margherita, salami] = await listDishes(db, pizzeria.id);
  await setRestaurant(db, FRIDAY, pizzeria.id);
  return { patrick, anna, ben, clara, pizzeria, margherita: margherita!, salami: salami! };
}

beforeEach(async () => {
  ({ db, close } = await createTestDb());
});

afterEach(async () => {
  await close();
});

describe('a Friday', () => {
  it('uses the default host unless someone else is entered', async () => {
    const { patrick, anna } = await setup();
    expect((await loadFriday(db, FRIDAY, BEFORE)).host?.id).toBe(patrick.id);
    await setHost(db, FRIDAY, anna.id);
    const view = await loadFriday(db, FRIDAY, BEFORE);
    expect(view.host?.id).toBe(anna.id);
    expect(view.hostIsDefault).toBe(false);
  });

  it('only lets the Stammtruppe host, whatever id is sent', async () => {
    const { patrick, anna } = await setup();
    const guest = await addGuest(db, FRIDAY, 'Gast', anna.id);
    const outside = (await createMember(db, { name: 'Dora', core: false }, patrick.id)).member;
    await expect(setHost(db, FRIDAY, guest.id)).rejects.toThrow('Stammtruppe');
    await expect(setHost(db, FRIDAY, outside.id)).rejects.toThrow('Stammtruppe');
    await expect(setHost(db, FRIDAY, 999_999)).rejects.toThrow('Stammtruppe');
    expect((await loadFriday(db, FRIDAY, BEFORE)).host?.id).toBe(patrick.id);
  });

  it('gives silent members their default at the deadline, and nobody else', async () => {
    const { patrick, anna, ben, clara, pizzeria, margherita, salami } = await setup();
    await setDefaultDish(db, anna.id, pizzeria.id, {
      dishId: margherita.id,
      selection: { grosse: ['gross'] },
      note: 'scharf',
    });
    await setDefaultDish(db, ben.id, pizzeria.id, { dishId: salami.id, selection: {}, note: null });
    await setDefaultDish(db, clara.id, pizzeria.id, {
      dishId: salami.id,
      selection: {},
      note: null,
    });
    await setDefaultDish(db, patrick.id, pizzeria.id, {
      dishId: salami.id,
      selection: {},
      note: null,
    });
    await addItem(db, FRIDAY, patrick.id, {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
      quantity: 1,
    });
    await setAttendance(db, FRIDAY, ben.id, 'nofood');
    await addAbsence(db, clara.id, '2026-10-10', '2026-10-20', 'Urlaub');

    expect(await lockFriday(db, FRIDAY, BEFORE)).toBe(false);
    expect(await lockFriday(db, FRIDAY, AFTER)).toBe(true);
    expect(await lockFriday(db, FRIDAY, AFTER)).toBe(false);

    const view = await loadFriday(db, FRIDAY, AFTER);
    const byName = Object.fromEntries(view.participants.map((p) => [p.member.name, p]));
    expect(view.locked).toBe(true);
    expect(byName.Anna!.items).toMatchObject([
      { name: 'Margherita', unitPriceCents: 1000, isDefault: true, note: 'scharf' },
    ]);
    expect(byName.Patrick!.items).toMatchObject([{ name: 'Margherita', isDefault: false }]);
    expect(byName.Ben!.items).toEqual([]);
    expect(byName.Ben!.attendance.status).toBe('nofood');
    expect(byName.Clara!.items).toEqual([]);
    expect(byName.Clara!.attendance.reason).toBe('absent');
  });

  it('brings a silent member with a default of „nix“ along without food', async () => {
    const { anna, ben, pizzeria, margherita } = await setup();
    await setNoFoodDefault(db, anna.id, pizzeria.id);
    await setNoFoodDefault(db, ben.id, pizzeria.id);
    await addItem(db, FRIDAY, ben.id, {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
      quantity: 1,
    });

    const before = await loadFriday(db, FRIDAY, BEFORE);
    const anna0 = before.participants.find((p) => p.member.id === anna.id)!;
    expect(anna0.attendance.status).toBe('nofood');
    expect(anna0.projectedDefault).toBeNull();
    expect(before.participants.find((p) => p.member.id === ben.id)!.attendance.status).toBe('in');

    await lockFriday(db, FRIDAY, AFTER);
    const after = await loadFriday(db, FRIDAY, AFTER);
    const byName = Object.fromEntries(after.participants.map((p) => [p.member.name, p]));
    expect(byName.Anna!.items).toEqual([]);
    expect(byName.Anna!.share).toBeFalsy();
    expect(byName.Ben!.items).toMatchObject([{ name: 'Margherita', isDefault: false }]);
  });

  it('names the Fridays an absent host has to find someone for', async () => {
    const { patrick, anna } = await setup();
    await setHost(db, '2026-10-23', anna.id);
    await setCancelled(db, '2026-10-30', true, null);
    expect(await hostedFridaysBetween(db, patrick.id, '2026-10-14', '2026-11-08', BEFORE)).toEqual([
      '2026-10-16',
      '2026-11-06',
    ]);
    expect(await hostedFridaysBetween(db, patrick.id, '2026-10-01', '2026-10-10', BEFORE)).toEqual(
      []
    );

    expect((await loadFriday(db, FRIDAY, BEFORE)).hostAbsent).toBe(false);
    await addAbsence(db, patrick.id, '2026-10-14', '2026-10-18', 'Urlaub', BEFORE);
    expect((await loadFriday(db, FRIDAY, BEFORE)).hostAbsent).toBe(true);
    await setHost(db, FRIDAY, anna.id);
    expect((await loadFriday(db, FRIDAY, BEFORE)).hostAbsent).toBe(false);
  });

  it('lets a yes for the day beat an absence, and a later absence take the yes back', async () => {
    const { patrick, anna, salami } = await setup();
    const hostAway = async () => {
      const [entry] = await loadCalendar(db, FRIDAY, 1);
      return {
        page: (await loadFriday(db, FRIDAY, BEFORE)).hostAbsent,
        calendar: entry!.hostAbsent,
        away: entry!.absentMemberIds,
      };
    };
    await addAbsence(db, patrick.id, FRIDAY, FRIDAY, null, BEFORE);
    expect(await hostAway()).toEqual({ page: true, calendar: true, away: [patrick.id] });
    // The trip fell through: „Bin dabei“ makes the host host again.
    await setAttendance(db, FRIDAY, patrick.id, 'in', BEFORE);
    expect(await hostAway()).toEqual({ page: false, calendar: false, away: [] });
    await expect(takeOverFriday(db, FRIDAY, anna.id, BEFORE)).resolves.toMatchObject({
      from: { id: patrick.id },
    });
    await setHost(db, FRIDAY, null);
    // Without food is a yes too; out is not.
    await setAttendance(db, FRIDAY, patrick.id, 'nofood', BEFORE);
    expect((await hostAway()).page).toBe(false);
    await setAttendance(db, FRIDAY, patrick.id, 'out', BEFORE);
    expect((await hostAway()).page).toBe(true);

    // A yes with an order, then an absence: the absence is newer, so yes and order go.
    await addItem(
      db,
      FRIDAY,
      anna.id,
      { dishId: salami.id, selection: {}, note: null, quantity: 1 },
      { now: BEFORE }
    );
    expect(await addAbsence(db, anna.id, '2026-10-10', '2026-10-20', null, BEFORE)).toEqual([
      FRIDAY,
    ]);
    const anne = (await loadFriday(db, FRIDAY, BEFORE)).participants.find(
      (entry) => entry.member.id === anna.id
    )!;
    expect(anne.attendance).toEqual({ status: 'out', reason: 'absent' });
    expect(anne.items).toEqual([]);
    // Once the Friday is locked its answers stay as they were.
    await setAttendance(db, FRIDAY, anna.id, 'in', BEFORE);
    await lockFriday(db, FRIDAY, AFTER);
    expect(await addAbsence(db, anna.id, FRIDAY, FRIDAY, null, AFTER)).toEqual([]);
  });

  it('orders from the host’s usual restaurant unless someone picks another', async () => {
    const { patrick, anna, pizzeria, margherita } = await setup();
    const sushi = await createRestaurant(db, {
      name: 'Sushi Test',
      cuisine: null,
      lieferandoUrl: null,
      minOrderCents: 0,
      deliveryFeeCents: 0,
      freeDeliveryFromCents: null,
      serviceFeeCents: 0,
      notes: null,
    });
    await setHostRestaurant(db, patrick.id, pizzeria.id);
    await setHostRestaurant(db, anna.id, sushi.id);
    const next = '2026-10-23';
    const later = '2026-10-30';
    await setHost(db, later, anna.id);

    const calendar = await loadCalendar(db, FRIDAY, 3);
    expect(calendar.map((entry) => [entry.restaurant?.name, entry.restaurantIsDefault])).toEqual([
      ['Pizzeria Test', false],
      ['Pizzeria Test', true],
      ['Sushi Test', true],
    ]);
    expect((await loadFriday(db, later, BEFORE)).restaurant?.id).toBe(sushi.id);

    // The first order pins Patrick's restaurant, so handing over the Friday keeps the menu.
    await addItem(db, next, anna.id, {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
      quantity: 1,
    });
    await setHost(db, next, anna.id);
    expect((await loadFriday(db, next, BEFORE)).restaurant?.id).toBe(pizzeria.id);

    // The lock writes the host's restaurant down for a Friday nobody ordered on. The clocks
    // went back by then, so 18:35Z is past the 19:30 deadline.
    await lockFriday(db, later, new Date('2026-10-30T18:35:00Z'));
    const locked = await loadFriday(db, later, new Date('2026-10-30T18:35:00Z'));
    expect(locked.restaurant?.id).toBe(sushi.id);
    expect(locked.restaurantIsDefault).toBe(false);
  });

  it('clears a menu but keeps what was already ordered', async () => {
    const { anna, ben, pizzeria, margherita, salami } = await setup();
    await addItem(db, FRIDAY, anna.id, {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
      quantity: 1,
    });
    await setDefaultDish(db, ben.id, pizzeria.id, { dishId: salami.id, selection: {}, note: null });

    expect(await deleteAllDishes(db, pizzeria.id)).toBe(2);
    expect(await listDishes(db, pizzeria.id, true)).toEqual([]);
    const view = await loadFriday(db, FRIDAY, BEFORE);
    const byName = Object.fromEntries(view.participants.map((p) => [p.member.name, p]));
    expect(byName.Anna!.items).toMatchObject([
      { name: 'Margherita', unitPriceCents: 800, dishId: null },
    ]);
    expect(byName.Ben!.hasDefault).toBe(false);
  });

  it('changes the price of one order line only, not the menu or the next one', async () => {
    const { anna, pizzeria, margherita } = await setup();
    const normal = {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
      quantity: 1,
    };
    await addItem(db, FRIDAY, anna.id, normal, { now: BEFORE });
    const items = async () =>
      (await loadFriday(db, FRIDAY, BEFORE)).participants.find((p) => p.member.id === anna.id)!
        .items;
    const [line] = await items();
    // She wants it large, which this menu does not know at this price.
    await setItemPrice(db, line!.id, 1150);
    await expect(setItemPrice(db, line!.id, 10_001)).rejects.toThrow('Preis');

    // Another one from the menu gets a line of its own, at the menu price.
    await addItem(db, FRIDAY, anna.id, normal, { now: new Date(BEFORE.getTime() + 60_000) });
    expect((await items()).map((item) => [item.quantity, item.unitPriceCents])).toEqual([
      [1, 1150],
      [1, 800],
    ]);
    expect((await listDishes(db, pizzeria.id))[0]!.priceCents).toBe(800);
  });

  it('takes a missing dish only once and at a sane price', async () => {
    const { anna, pizzeria } = await setup();
    const dish = { name: 'Tonno', description: null, priceCents: 950 };
    expect(await addMissingDish(db, pizzeria.id, dish, anna.id)).toMatchObject({
      category: 'Selbst eingetragen',
      createdById: anna.id,
    });
    await expect(
      addMissingDish(db, pizzeria.id, { ...dish, name: 'tonno' }, anna.id)
    ).rejects.toThrow('schon auf der Karte');
    await expect(
      addMissingDish(db, pizzeria.id, { ...dish, name: 'Gold', priceCents: 10_001 }, anna.id)
    ).rejects.toThrow('100 €');
    await setRestaurantArchived(db, pizzeria.id, true);
    await expect(
      addMissingDish(db, pizzeria.id, { ...dish, name: 'Hawaii' }, anna.id)
    ).rejects.toThrow('nicht gefunden');
  });

  it('shows in the calendar who comes, as the Friday page counts it', async () => {
    const { anna, ben, clara, pizzeria } = await setup();
    await setAttendance(db, FRIDAY, anna.id, 'out');
    await setNoFoodDefault(db, ben.id, pizzeria.id);
    await addAbsence(db, clara.id, '2026-10-10', '2026-10-20', 'Urlaub');
    await addGuest(db, FRIDAY, 'Gast', anna.id);

    const [entry] = await loadCalendar(db, FRIDAY, 1);
    const view = await loadFriday(db, FRIDAY, BEFORE);
    const byName = (list: { name: string; status: string }[]) =>
      Object.fromEntries(list.map((person) => [person.name, person.status]));
    expect(byName(entry!.people)).toEqual(
      byName(view.participants.map((p) => ({ name: p.member.name, status: p.attendance.status })))
    );
    expect(byName(entry!.people)).toMatchObject({
      Anna: 'out',
      Ben: 'nofood',
      Clara: 'out',
      Gast: 'in',
      Patrick: 'in',
    });
    expect(entry!.people.find((person) => person.name === 'Anna')?.answered).toBe(true);
    expect(entry!.people.find((person) => person.name === 'Patrick')?.answered).toBe(false);
  });

  it('deletes only a restaurant no Friday ran on', async () => {
    const { pizzeria } = await setup();
    const unused = await createRestaurant(db, {
      name: 'Nie benutzt',
      cuisine: null,
      lieferandoUrl: null,
      minOrderCents: 0,
      deliveryFeeCents: 0,
      freeDeliveryFromCents: null,
      serviceFeeCents: 0,
      notes: null,
    });
    await expect(deleteRestaurant(db, pizzeria.id)).rejects.toThrow('aus dem Angebot');
    await deleteRestaurant(db, unused.id);
    expect(await getRestaurant(db, unused.id)).toBeNull();
    expect(await getRestaurant(db, pizzeria.id)).not.toBeNull();
  });

  it('turns the drinks fee back on every week', async () => {
    const { anna } = await setup();
    await setDrinksOptOut(db, FRIDAY, anna.id, true);
    const drinks = async (date: string) =>
      (await loadFriday(db, date, BEFORE)).participants.find((p) => p.member.id === anna.id)!
        .drinksOptOut;
    expect(await drinks(FRIDAY)).toBe(true);
    expect(await drinks('2026-10-23')).toBe(false);
  });

  it('locks due Fridays from the timer, but not a cancelled one', async () => {
    await setup();
    expect(await lockDueFridays(db, BEFORE)).toEqual([]);
    expect(await lockDueFridays(db, AFTER)).toEqual([FRIDAY]);

    const next = '2026-10-23';
    await setCancelled(db, next, true, 'Feiertag');
    expect(await lockDueFridays(db, new Date('2026-10-23T17:35:00Z'))).toEqual([]);
    expect((await loadFriday(db, next, new Date('2026-10-23T17:35:00Z'))).locked).toBe(false);
  });

  it('pauses a Friday: it takes place, but as quiet as a cancelled one', async () => {
    const { patrick, anna, pizzeria, salami } = await setup();
    await setDefaultDish(db, anna.id, pizzeria.id, {
      dishId: salami.id,
      selection: {},
      note: null,
    });
    await setPaused(db, FRIDAY, true, 'Wir holen Döner');
    const view = await loadFriday(db, FRIDAY, BEFORE);
    expect(view).toMatchObject({
      cancelled: true,
      paused: true,
      cancelReason: 'Wir holen Döner',
      drinksTotalCents: 0,
    });
    expect(view.participants.every((entry) => entry.money.dueCents === 0)).toBe(true);
    expect(view.host?.id).toBe(patrick.id);
    expect((await loadCalendar(db, FRIDAY, 1))[0]).toMatchObject({ cancelled: true, paused: true });
    // Nobody orders, and at the deadline nobody gets a default dish.
    await expect(
      addItem(db, FRIDAY, anna.id, { dishId: salami.id, selection: {}, note: null, quantity: 1 })
    ).rejects.toThrow('läuft ohne Bestellsystem');
    expect(await lockDueFridays(db, AFTER)).toEqual([]);
    const after = await loadFriday(db, FRIDAY, AFTER);
    expect([after.locked, after.participants.flatMap((entry) => entry.items)]).toEqual([false, []]);

    // Calling it off instead ends the pause; back on ends both.
    await setCancelled(db, FRIDAY, true, 'Krank');
    expect((await loadFriday(db, FRIDAY, BEFORE)).paused).toBe(false);
    await setPaused(db, FRIDAY, true, null);
    await setCancelled(db, FRIDAY, false, null);
    expect(await loadFriday(db, FRIDAY, BEFORE)).toMatchObject({ cancelled: false, paused: false });
  });

  it('drops orders when someone backs out or the restaurant changes', async () => {
    const { anna, ben, margherita } = await setup();
    await addItem(db, FRIDAY, anna.id, {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
      quantity: 2,
    });
    await addItem(db, FRIDAY, ben.id, {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
      quantity: 1,
    });
    await setAttendance(db, FRIDAY, anna.id, 'out');
    expect(await db.select().from(orderItems).where(eq(orderItems.memberId, anna.id))).toEqual([]);

    const other = await createRestaurant(db, {
      name: 'Sushi Test',
      cuisine: null,
      lieferandoUrl: null,
      minOrderCents: 0,
      deliveryFeeCents: 0,
      freeDeliveryFromCents: null,
      serviceFeeCents: 0,
      notes: null,
    });
    await setRestaurant(db, FRIDAY, other.id);
    expect(await db.select().from(orderItems)).toEqual([]);
  });

  it('rejects an option combination the dish does not allow', async () => {
    const { anna, margherita } = await setup();
    await expect(
      addItem(db, FRIDAY, anna.id, {
        dishId: margherita.id,
        selection: {},
        note: null,
        quantity: 1,
      })
    ).rejects.toThrow('Größe');
  });

  it('counts a double tap once and the same dish again as one more on its line', async () => {
    const { anna, margherita, salami } = await setup();
    const size = margherita.optionGroups[0]!;
    const pizza = (choice: number, note: string | null = null) => ({
      dishId: margherita.id,
      selection: { [size.id]: [size.choices[choice]!.id] },
      note,
      quantity: 1,
    });
    const at = (iso: string) => ({ now: new Date(iso) });

    expect((await addItem(db, FRIDAY, anna.id, pizza(0), at('2026-10-16T10:00:00Z'))).outcome).toBe(
      'added'
    );
    // The second tap a moment later changes nothing.
    expect((await addItem(db, FRIDAY, anna.id, pizza(0), at('2026-10-16T10:00:02Z'))).outcome).toBe(
      'repeated'
    );
    // Asked for one more right after, it counts; later the same pizza raises its line too.
    expect(
      (
        await addItem(db, FRIDAY, anna.id, pizza(0), {
          now: new Date('2026-10-16T10:00:05Z'),
          again: true,
        })
      ).outcome
    ).toBe('more');
    expect((await addItem(db, FRIDAY, anna.id, pizza(0), at('2026-10-16T10:05:00Z'))).outcome).toBe(
      'more'
    );
    // Another size, a note or another dish gets a line of its own.
    await addItem(db, FRIDAY, anna.id, pizza(1), at('2026-10-16T10:06:00Z'));
    await addItem(db, FRIDAY, anna.id, pizza(0, ' ohne Basilikum '), at('2026-10-16T10:07:00Z'));
    await addItem(
      db,
      FRIDAY,
      anna.id,
      { dishId: salami.id, selection: {}, note: null, quantity: 1 },
      at('2026-10-16T10:08:00Z')
    );

    const items = (await loadFriday(db, FRIDAY, BEFORE)).participants.find(
      (entry) => entry.member.id === anna.id
    )!.items;
    expect(
      items.map((item) => [
        item.name,
        item.options.map((option) => option.choiceName).join(),
        item.note,
        item.quantity,
      ])
    ).toEqual([
      ['Margherita', 'Normal', null, 3],
      ['Margherita', 'Groß', null, 1],
      ['Margherita', 'Normal', 'ohne Basilikum', 1],
      ['Salami', '', null, 1],
    ]);
  });

  it('splits the real total and nets prepayments and drinks', async () => {
    const { patrick, anna, ben, clara, margherita, salami } = await setup();
    const guest = await addGuest(db, FRIDAY, 'Tim', anna.id);
    await addItem(db, FRIDAY, patrick.id, {
      dishId: salami.id,
      selection: {},
      note: null,
      quantity: 1,
    });
    await addItem(db, FRIDAY, anna.id, {
      dishId: margherita.id,
      selection: { grosse: ['gross'] },
      note: null,
      quantity: 1,
    });
    await addItem(db, FRIDAY, guest.id, {
      dishId: salami.id,
      selection: {},
      note: null,
      quantity: 1,
    });
    const dora = (await createMember(db, { name: 'Dora' }, null)).member;
    await setAttendance(db, FRIDAY, dora.id, 'out');

    // 2800 in dishes, 300 delivery, 250 tip: estimate 3350.
    const before = await loadFriday(db, FRIDAY, BEFORE);
    const moneyBefore = (id: number) => before.participants.find((p) => p.member.id === id)!.money;
    expect(moneyBefore(anna.id)).toMatchObject({
      foodCents: 1183,
      drinksCents: 150,
      dueCents: 1333,
      paidCents: 0,
      openCents: 1333,
    });
    expect(moneyBefore(ben.id).openCents).toBe(150);
    expect(moneyBefore(dora.id).openCents).toBe(0);
    await recordPayment(db, {
      date: FRIDAY,
      memberId: anna.id,
      amountCents: 1333,
      recordedById: anna.id,
    });

    await expect(settleFriday(db, FRIDAY, 3000, BEFORE)).rejects.toThrow('Bestellschluss');
    await lockFriday(db, FRIDAY, AFTER);
    // A voucher made it cheaper: 3000 instead of 3350, so Anna gets money back.
    await settleFriday(db, FRIDAY, 3000, AFTER);

    const stored = await db.select().from(charges);
    expect(stored.map((c) => [c.memberId, c.amountCents]).sort()).toEqual(
      [
        [patrick.id, 967],
        [anna.id, 1067],
        [guest.id, 966],
      ].sort()
    );
    const view = await loadFriday(db, FRIDAY, AFTER);
    const money = (id: number) => view.participants.find((p) => p.member.id === id)!.money;
    expect(money(patrick.id).openCents).toBe(0);
    expect(money(anna.id).openCents).toBe(1067 + 150 - 1333);
    expect(money(guest.id).openCents).toBe(966 + 150);
    expect(view.drinksTotalCents).toBe(4 * 150);
    expect(view.host?.id).toBe(patrick.id);

    const balances = await openBalancesFor(db, anna.id, '2026-10-23', AFTER);
    expect(balances.map((b) => [b.member.name, b.money.openCents])).toEqual([
      ['Anna', -116],
      ['Tim', 1116],
    ]);
    expect(clara.id).toBeGreaterThan(0);
  });

  it('counts the defaults of silent members in the estimate before the lock', async () => {
    const { anna, ben, pizzeria, margherita } = await setup();
    await setDefaultDish(db, ben.id, pizzeria.id, {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
    });
    await addItem(db, FRIDAY, anna.id, {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
      quantity: 1,
    });
    const view = await loadFriday(db, FRIDAY, BEFORE);
    const benEntry = view.participants.find((p) => p.member.id === ben.id)!;
    expect(benEntry.projectedDefault).toEqual({ name: 'Margherita', unitPriceCents: 800 });
    expect(view.estimate?.subtotalCents).toBe(1600);
    expect(benEntry.money.foodCents).toBeGreaterThan(800);
  });

  it('explains every amount: dish, each fee share, drinks, and the host without drinks', async () => {
    const { patrick, anna, ben, pizzeria, margherita } = await setup();
    await setDefaultDish(db, ben.id, pizzeria.id, {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
    });
    for (const id of [anna.id, patrick.id]) {
      await addItem(db, FRIDAY, id, {
        dishId: margherita.id,
        selection: { grosse: ['normal'] },
        note: null,
        quantity: 1,
      });
    }
    const view = await loadFriday(db, FRIDAY, BEFORE);
    const entry = (id: number) => view.participants.find((p) => p.member.id === id)!;
    const sum = (lines: { cents: number }[]) =>
      lines.reduce((total, line) => total + line.cents, 0);

    const annaLines = shareLines(view, entry(anna.id));
    // Three eat (Anna, Patrick, and Ben with his default): 3,00 € delivery, 2,50 € tip.
    expect(annaLines.map((line) => line.label)).toEqual([
      'Margherita',
      'Anteil Liefergebühr (3,00\u00a0€ ÷ 3)',
      'Anteil Trinkgeld (2,50\u00a0€ ÷ 3)',
      'Getränke',
    ]);
    expect(sum(annaLines)).toBe(entry(anna.id).money.openCents);
    expect(shareLines(view, entry(ben.id))[0]!.label).toBe('Margherita (Standard)');
    // The host pays Lieferando, so owes nothing; their own share is shown on its own.
    expect(shareLines(view, entry(patrick.id))).toEqual([]);
    expect(sum(foodLines(view, entry(patrick.id)))).toBe(entry(patrick.id).share!.totalCents);
  });

  it('lets a member take a Friday over from the usual host or one who is away, not from a substitute', async () => {
    const { patrick, anna, ben } = await setup();
    // The usual host is around, and still anyone of the Stammtruppe may host instead; the
    // usual host is named, so they can be told.
    expect((await takeOverFriday(db, FRIDAY, anna.id, BEFORE)).from?.id).toBe(patrick.id);
    expect((await loadFriday(db, FRIDAY, BEFORE)).host?.id).toBe(anna.id);
    // Now Anna is entered for it, and keeps it while she is around.
    await expect(takeOverFriday(db, FRIDAY, ben.id, BEFORE)).rejects.toThrow('weg ist');
    // Once she is away, Ben may; nobody around to tell.
    await addAbsence(db, anna.id, FRIDAY, FRIDAY, 'Hochzeit', BEFORE);
    expect((await takeOverFriday(db, FRIDAY, ben.id, BEFORE)).from).toBeNull();
    // Not after the deadline: then the order is due and the host was written down.
    await setHost(db, FRIDAY, null);
    await expect(takeOverFriday(db, FRIDAY, ben.id, AFTER)).rejects.toThrow('weg ist');
  });

  it('says „Bin dabei“ for whoever takes a Friday over, whatever they answered before', async () => {
    const { anna, ben, clara } = await setup();
    await clearHost(db, FRIDAY);
    const answerOf = async (id: number) =>
      (await loadFriday(db, FRIDAY, BEFORE)).participants.find((entry) => entry.member.id === id)!
        .attendance;
    // Out before: in after, and the reply knows what it was.
    await setAttendance(db, FRIDAY, anna.id, 'out', BEFORE);
    expect(await takeOverFriday(db, FRIDAY, anna.id, BEFORE)).toEqual({
      before: 'out',
      from: null,
    });
    expect(await answerOf(anna.id)).toEqual({ status: 'in', reason: 'answered' });
    // Like any answer it can be changed afterwards.
    await setAttendance(db, FRIDAY, anna.id, 'nofood', BEFORE);
    expect(await answerOf(anna.id)).toEqual({ status: 'nofood', reason: 'answered' });
    // Without food before: in after. Anna is away now, so Ben may take it over from her.
    await addAbsence(db, anna.id, FRIDAY, FRIDAY, null, BEFORE);
    await setAttendance(db, FRIDAY, ben.id, 'nofood', BEFORE);
    expect(await takeOverFriday(db, FRIDAY, ben.id, BEFORE)).toEqual({
      before: 'nofood',
      from: null,
    });
    expect(await answerOf(ben.id)).toEqual({ status: 'in', reason: 'answered' });
    // Silent before: now a real answer.
    await addAbsence(db, ben.id, FRIDAY, FRIDAY, null, BEFORE);
    expect(await takeOverFriday(db, FRIDAY, clara.id, BEFORE)).toEqual({
      before: null,
      from: null,
    });
    expect(await answerOf(clara.id)).toEqual({ status: 'in', reason: 'answered' });
    expect((await loadFriday(db, FRIDAY, BEFORE)).host?.id).toBe(clara.id);
  });

  it('puts a Friday at nobody’s place until someone takes it over, then locks with them', async () => {
    const { patrick, anna, ben } = await setup();
    await clearHost(db, FRIDAY);
    const view = await loadFriday(db, FRIDAY, BEFORE);
    expect(view.host).toBeNull();
    expect([view.noHost, view.hostIsDefault]).toEqual([true, false]);
    expect((await loadCalendar(db, FRIDAY, 1))[0]).toMatchObject({ host: null, noHost: true });
    await takeOverFriday(db, FRIDAY, anna.id, BEFORE);
    expect((await loadFriday(db, FRIDAY, BEFORE)).noHost).toBe(false);
    // Only one can take it: once Anna hosts and is around, it is hers.
    await expect(takeOverFriday(db, FRIDAY, ben.id, BEFORE)).rejects.toThrow('weg ist');
    await lockFriday(db, FRIDAY, AFTER);
    expect((await loadFriday(db, FRIDAY, AFTER)).host?.id).toBe(anna.id);
    // Back to the usual host on the next Friday at nobody's place.
    await clearHost(db, '2026-10-23');
    await setHost(db, '2026-10-23', null);
    expect((await loadFriday(db, '2026-10-23', BEFORE)).host?.id).toBe(patrick.id);
  });

  it('tips what the restaurant asks for, unless the host sets another amount', async () => {
    const { anna, pizzeria, margherita } = await setup();
    await updateRestaurant(db, pizzeria.id, { tipCents: 400 });
    await addItem(db, FRIDAY, anna.id, {
      dishId: margherita.id,
      selection: { grosse: ['normal'] },
      note: null,
      quantity: 1,
    });
    expect((await loadFriday(db, FRIDAY, BEFORE)).estimate?.tipCents).toBe(400);
    await setTip(db, FRIDAY, 100);
    expect((await loadFriday(db, FRIDAY, BEFORE)).estimate?.tipCents).toBe(100);
  });

  it('takes a voucher off everyone who eats, as a line of its own', async () => {
    const { patrick, anna, margherita } = await setup();
    for (const id of [anna.id, patrick.id]) {
      await addItem(db, FRIDAY, id, {
        dishId: margherita.id,
        selection: { grosse: ['normal'] },
        note: null,
        quantity: 1,
      });
    }
    await setVoucher(db, FRIDAY, 400);
    const view = await loadFriday(db, FRIDAY, BEFORE);
    // 16,00 € dishes, 3,00 € delivery, 2,50 € tip, minus the 4,00 € voucher.
    expect(view.estimate).toMatchObject({ voucherCents: 400, totalCents: 1600 + 550 - 400 });
    const anna_ = view.participants.find((p) => p.member.id === anna.id)!;
    const lines = shareLines(view, anna_);
    expect(lines).toContainEqual({ label: 'Anteil Gutschein (-4,00\u00a0€ ÷ 2)', cents: -200 });
    expect(lines.reduce((sum, line) => sum + line.cents, 0)).toBe(anna_.money.openCents);
  });

  it('lets the host switch restaurant after the lock and hands out the new defaults', async () => {
    const { anna, ben, pizzeria } = await setup();
    const other = await createRestaurant(db, {
      name: 'Sushi Test',
      cuisine: null,
      lieferandoUrl: null,
      minOrderCents: 0,
      deliveryFeeCents: 0,
      freeDeliveryFromCents: null,
      serviceFeeCents: 99,
      notes: null,
    });
    await createDish(db, other.id, {
      category: null,
      name: 'Maki',
      description: null,
      priceCents: 700,
      optionGroups: [],
    });
    const [maki] = await listDishes(db, other.id);
    await setDefaultDish(db, ben.id, other.id, { dishId: maki!.id, selection: {}, note: null });
    await lockFriday(db, FRIDAY, AFTER);
    await setRestaurant(db, FRIDAY, other.id);
    const view = await loadFriday(db, FRIDAY, AFTER);
    expect(view.restaurant?.id).toBe(other.id);
    expect(view.participants.find((p) => p.member.id === ben.id)!.items).toMatchObject([
      { name: 'Maki', isDefault: true },
    ]);
    expect(view.participants.find((p) => p.member.id === anna.id)!.items).toEqual([]);
    expect(pizzeria.id).not.toBe(other.id);
  });

  it('owes nothing on a cancelled Friday and shows what was paid as a refund', async () => {
    const { anna } = await setup();
    await recordPayment(db, {
      date: FRIDAY,
      memberId: anna.id,
      amountCents: 500,
      recordedById: anna.id,
    });
    await setCancelled(db, FRIDAY, true, 'Krank');
    const view = await loadFriday(db, FRIDAY, AFTER);
    expect(view.participants.find((p) => p.member.id === anna.id)!.money.openCents).toBe(-500);
    expect(await openBalancesFor(db, anna.id, '2026-10-23', AFTER)).toMatchObject([
      { fridayDate: FRIDAY, title: 'abgesagt', money: { openCents: -500 } },
    ]);
  });

  it('charges a flat price only to those who said yes', async () => {
    const { patrick, anna, ben, clara } = await setup();
    const eva = (await createMember(db, { name: 'Eva' }, null)).member;
    await setFlat(db, FRIDAY, 'Grillen', 1500);
    await setAttendance(db, FRIDAY, anna.id, 'in');
    await setAttendance(db, FRIDAY, ben.id, 'nofood');
    await setAttendance(db, FRIDAY, clara.id, 'out');
    const view = await loadFriday(db, FRIDAY, AFTER);
    const open = (id: number) => view.participants.find((p) => p.member.id === id)!.money.openCents;
    expect(view.mode).toBe('flat');
    expect(view.restaurant).toBeNull();
    // Eva said nothing, and a barbecue needs a yes.
    expect([patrick.id, anna.id, ben.id, clara.id, eva.id].map(open)).toEqual([0, 1650, 150, 0, 0]);
    await expect(settleFriday(db, FRIDAY, 1000, AFTER)).rejects.toThrow('Pauschale');
  });

  it('ticks off one open debt of an earlier Friday, and only that one', async () => {
    const { patrick, anna } = await setup();
    await setFlat(db, FRIDAY, 'Grillen', 1500);
    await setAttendance(db, FRIDAY, anna.id, 'in');
    const before = await openBalancesFor(db, anna.id, '2026-10-23', AFTER);
    expect(before.map((balance) => balance.debt.openCents)).toEqual([1650]);
    expect(before[0]!.hostId).toBe(patrick.id);
    const view = await loadFriday(db, FRIDAY, AFTER);
    const tick = { memberId: anna.id, payeeId: before[0]!.debt.payeeId, recordedById: patrick.id };
    expect(await settleDebt(db, view, tick)).toBe(1650);
    expect(await openBalancesFor(db, anna.id, '2026-10-23', AFTER)).toEqual([]);
    await expect(settleDebt(db, await loadFriday(db, FRIDAY, AFTER), tick)).rejects.toThrow(
      'nichts offen'
    );
  });

  it('reuses a guest who comes again', async () => {
    const { anna } = await setup();
    const first = await addGuest(db, FRIDAY, 'Tim', anna.id);
    const again = await addGuest(db, '2026-10-23', ' tim ', anna.id);
    expect(again.id).toBe(first.id);
  });
});
