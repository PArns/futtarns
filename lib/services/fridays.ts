import { and, asc, eq, gte, inArray, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import { parseArrival } from '@/lib/arrival';
import {
  effectiveAttendance,
  hostLast,
  isAway,
  type AttendancePerson,
  type EffectiveAttendance,
} from '@/lib/attendance';
import {
  DRINKS_FEE_CENTS,
  isBilled,
  moneyFor,
  payeeOf,
  type Debt,
  type Money,
} from '@/lib/balance';
import {
  addWeeks,
  autoReleaseAt,
  currentFriday,
  daysBetween,
  fridaysFrom,
  isPastDeadline,
  isWithin,
  orderDeadline,
  orderTime,
  type IsoDate,
} from '@/lib/dates';
import type { Db } from '@/lib/db/client';
import {
  attendance,
  charges,
  dishes,
  drinksOptOuts,
  fridays,
  memberDefaults,
  members,
  orderItems,
  payments,
  restaurantVotes,
  restaurants,
  type AttendanceStatus,
  type Dish,
  type Friday,
  type FridayMode,
  type Member,
  type OrderItem,
  type Restaurant,
} from '@/lib/db/schema';
import { unitPriceCents } from '@/lib/menu/options';
import { offWording } from '@/lib/messages';
import {
  eaterCount,
  estimateFees,
  splitTotal,
  withDefaults,
  type FeeEstimate,
  type MemberShare,
} from '@/lib/pricing';
import { canTakeOver } from '@/lib/permissions';
import { absencesOverlapping, getDefaultHost, ServiceError } from '@/lib/services/members';
import { hostRestaurant, restaurantHostIds, restaurantsForHost } from '@/lib/services/restaurants';
import { voteClosesAt, voteWinner, votingAt, type Vote } from '@/lib/vote';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * Who is away on a Friday (`isAway`): an absence covers it and no yes for that day beats it.
 */
export async function awayOn(db: Db, date: IsoDate): Promise<(memberId: number) => boolean> {
  const absent = await absencesOverlapping(db, date, date);
  const answers = await db
    .select({ memberId: attendance.memberId, status: attendance.status })
    .from(attendance)
    .where(eq(attendance.fridayDate, date));
  return (memberId) =>
    isAway(memberId, date, answers.find((entry) => entry.memberId === memberId)?.status, absent);
}

async function ensureFridayRow(db: Db, date: IsoDate) {
  await db.insert(fridays).values({ date }).onConflictDoNothing();
}

export async function getFridayRow(db: Db, date: IsoDate): Promise<Friday | null> {
  const [row] = await db.select().from(fridays).where(eq(fridays.date, date));
  return row ?? null;
}

/**
 * Who hosts a Friday with this row: nobody when an admin put it at nobody's place, else
 * the one entered for it, else the default host.
 */
function hostIdOf(
  row: Pick<Friday, 'hostId' | 'noHost'> | null | undefined,
  defaultHostId: number | null
): number | null {
  if (row?.noHost) return null;
  return row?.hostId ?? defaultHostId;
}

/** `hostIdOf`, asking for the default host only when it matters. */
async function resolveHostId(
  db: Db,
  row: Pick<Friday, 'hostId' | 'noHost'> | null | undefined
): Promise<number | null> {
  if (row?.noHost || row?.hostId) return hostIdOf(row, null);
  return (await getDefaultHost(db))?.id ?? null;
}

/** The host of a Friday: the one entered for it, nobody, or the default host. */
export async function hostIdFor(db: Db, date: IsoDate): Promise<number | null> {
  return resolveHostId(db, await getFridayRow(db, date));
}

async function touch(db: Db, date: IsoDate, values: Partial<Friday>) {
  await ensureFridayRow(db, date);
  await db
    .update(fridays)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(fridays.date, date));
}

/**
 * The restaurant a delivery Friday orders from as it stands: the one picked or pinned by
 * the first order, otherwise the host's usual one.
 */
export async function currentRestaurantId(db: Db, date: IsoDate): Promise<number | null> {
  const row = await getFridayRow(db, date);
  if (row?.mode === 'flat') return null;
  if (row?.restaurantId) return row.restaurantId;
  return (await hostRestaurant(db, await resolveHostId(db, row)))?.id ?? null;
}

/**
 * Deletes a Friday's orders from every restaurant but those in `keep`, for everyone or for
 * one member, and says how many went.
 */
async function dropOrdersExcept(
  db: Db,
  date: IsoDate,
  keep: (number | null)[],
  memberId?: number
): Promise<number> {
  const kept = keep.filter((id) => id !== null);
  const deleted = await db
    .delete(orderItems)
    .where(
      and(
        eq(orderItems.fridayDate, date),
        kept.length ? notInArray(orderItems.restaurantId, kept) : undefined,
        memberId === undefined ? undefined : eq(orderItems.memberId, memberId)
      )
    )
    .returning({ id: orderItems.id });
  return deleted.length;
}

/**
 * Hands a Friday to a host, or with `null` back to the default host. Only an active member of
 * the Stammtruppe hosts, whatever id the caller sends.
 */
export async function setHost(db: Db, date: IsoDate, hostId: number | null) {
  if (hostId !== null) {
    const [host] = await db.select().from(members).where(eq(members.id, hostId));
    if (!host || host.kind !== 'member' || !host.active || !host.core) {
      throw new ServiceError('Gastgeber kann nur jemand aus der Stammtruppe sein');
    }
  }
  await touch(db, date, { hostId, noHost: false });
}

/**
 * Puts a Friday at nobody's place: no host, not even the default one, so the group sorts
 * out among themselves who takes it over (`takeOverFriday`).
 */
export async function clearHost(db: Db, date: IsoDate) {
  await touch(db, date, { hostId: null, noHost: true });
}

/**
 * A member steps in for a host who is away that day, for the usual host (even while they are
 * around), or on a Friday without a host. Checked here against the database, not the page:
 * the host must be away, missing or only the usual one, the member around and in the
 * Stammtruppe. Whoever takes it over is there, so their answer becomes „Bin dabei“ whatever
 * it was; like any answer they can change it afterwards. Returns their answer from before
 * (null: none), so the reply can say what changed, and the usual host it was taken from
 * while they are around, who should hear about it.
 */
export async function takeOverFriday(
  db: Db,
  date: IsoDate,
  memberId: number,
  now: Date
): Promise<{ before: AttendanceStatus | null; from: Member | null }> {
  const row = await getFridayRow(db, date);
  const hostId = await resolveHostId(db, row);
  const away = await awayOn(db, date);
  const [viewer] = await db.select().from(members).where(eq(members.id, memberId));
  const hostAbsent = hostId !== null && away(hostId);
  const hostIsDefault = hostId !== null && !row?.hostId && !row?.noHost;
  const allowed =
    viewer &&
    canTakeOver(viewer, {
      hostId,
      hostIsDefault,
      hostAbsent,
      viewerAbsent: away(memberId),
      locked: Boolean(row?.lockedAt) || isPastDeadline(date, now),
      cancelled: row?.cancelled ?? false,
    });
  if (!allowed) {
    throw new ServiceError(
      'Übernehmen geht nur vom Standard-Gastgeber, ohne Gastgeber oder wenn er an dem Tag weg ist'
    );
  }
  const [answer] = await db
    .select({ status: attendance.status })
    .from(attendance)
    .where(and(eq(attendance.fridayDate, date), eq(attendance.memberId, memberId)));
  await db.transaction(async (tx) => {
    await setHost(tx, date, memberId);
    await setAttendance(tx, date, memberId, 'in', now);
  });
  const [usual] =
    hostIsDefault && !hostAbsent
      ? await db.select().from(members).where(eq(members.id, hostId!))
      : [];
  return { before: answer?.status ?? null, from: usual ?? null };
}

/** Calls a Friday off, or back on; back on also ends a pause. */
export async function setCancelled(
  db: Db,
  date: IsoDate,
  cancelled: boolean,
  reason: string | null
) {
  await touch(db, date, { cancelled, paused: false, cancelReason: cancelled ? reason : null });
}

/**
 * Pauses a Friday, or ends the pause: the evening takes place, but without the app (they
 * fetch something themselves), so it is as quiet as a cancelled one, with its own message.
 * The reason or note goes where a cancellation's reason goes.
 */
export async function setPaused(db: Db, date: IsoDate, paused: boolean, reason: string | null) {
  await touch(db, date, { cancelled: paused, paused, cancelReason: paused ? reason : null });
}

export async function setFridayNote(db: Db, date: IsoDate, note: string | null) {
  await touch(db, date, { note });
}

async function requireOpen(tx: Tx, date: IsoDate) {
  await ensureFridayRow(tx, date);
  const [row] = await tx.select().from(fridays).where(eq(fridays.date, date));
  if (row!.lockedAt) throw new ServiceError('Die Bestellung ist schon geschlossen');
  return row!;
}

/**
 * Picks the restaurant. Switching drops the orders placed so far, except those ordered ahead
 * from the new one during the vote. After the deadline the
 * host may still switch (the first choice turned out to be closed); everyone who counts
 * as coming then gets their default from the new restaurant. A host's pick (`chosen`)
 * ends the vote. A restaurant that does not deliver to the host but offers pickup turns
 * the Friday into one where someone fetches the food.
 */
export async function setRestaurant(
  db: Db,
  date: IsoDate,
  restaurantId: number | null,
  { chosen = true } = {}
) {
  await db.transaction(async (tx) => {
    await ensureFridayRow(tx, date);
    const [row] = await tx.select().from(fridays).where(eq(fridays.date, date));
    if (row!.settledAt) throw new ServiceError('Schon abgerechnet – erst die Abrechnung öffnen');
    const restaurantChosen = row!.restaurantChosen || chosen;
    if (row!.mode === 'delivery' && row!.restaurantId === restaurantId) {
      if (restaurantChosen !== row!.restaurantChosen) {
        await tx.update(fridays).set({ restaurantChosen }).where(eq(fridays.date, date));
      }
      // The pick ends the vote, and with it what was ordered ahead elsewhere.
      await dropOrdersExcept(tx, date, [restaurantId]);
      return;
    }
    const [restaurant] = restaurantId
      ? await tx.select().from(restaurants).where(eq(restaurants.id, restaurantId))
      : [];
    const hostId = await resolveHostId(tx, row);
    const area = restaurant ? await restaurantHostIds(tx, restaurant.id) : [];
    const delivers = area.length === 0 || (hostId !== null && area.includes(hostId));
    // Orders from the old restaurant go; what was ordered ahead from the new one stays.
    await dropOrdersExcept(tx, date, [restaurantId]);
    await tx
      .update(fridays)
      .set({
        mode: 'delivery',
        restaurantId,
        restaurantChosen,
        ...(restaurant && !delivers && restaurant.pickup ? { pickup: true } : {}),
        updatedAt: new Date(),
      })
      .where(eq(fridays.date, date));
    if (row!.lockedAt && restaurantId) await applyDefaults(tx, date, restaurantId);
  });
}

/**
 * Counts the restaurant vote once it closes on Friday at 16:00: the most votes win, no votes
 * or a tie leave the restaurant as it is. Orders from the winner stay, all others go. Runs
 * once per Friday, from a page view or the timer.
 */
export async function closeVote(db: Db, date: IsoDate, now: Date): Promise<boolean> {
  if (now < voteClosesAt(date)) return false;
  const row = await getFridayRow(db, date);
  if (!row || row.voteClosedAt) return false;
  const [claimed] = await db
    .update(fridays)
    .set({ voteClosedAt: now })
    .where(and(eq(fridays.date, date), isNull(fridays.voteClosedAt)))
    .returning();
  if (!claimed || claimed.mode !== 'delivery' || claimed.cancelled || claimed.restaurantChosen) {
    return false;
  }
  if (claimed.lockedAt || claimed.settledAt) return false;
  const hostId = await resolveHostId(db, claimed);
  const options = await restaurantsForHost(db, hostId);
  const allVotes = await db
    .select()
    .from(restaurantVotes)
    .where(eq(restaurantVotes.fridayDate, date));
  const votes = allVotes.filter((vote) =>
    options.some((option) => option.id === vote.restaurantId)
  );
  const currentId = claimed.restaurantId ?? (await hostRestaurant(db, hostId))?.id ?? null;
  const winner = voteWinner(votes, currentId);
  const switched = winner !== currentId;
  // Orders from any other restaurant go, those placed before the vote and those ordered
  // ahead from a loser alike. Whoever is left without an order from the winner hears about
  // it right away when it concerns them: their orders went, their pick lost, or they said
  // yes to a restaurant the vote replaced.
  const ordered = await db
    .select({ memberId: orderItems.memberId, restaurantId: orderItems.restaurantId })
    .from(orderItems)
    .where(eq(orderItems.fridayDate, date));
  const saidYes = await db
    .select({ memberId: attendance.memberId })
    .from(attendance)
    .where(and(eq(attendance.fridayDate, date), eq(attendance.status, 'in')));
  const concerned = new Set([
    ...ordered.map((item) => item.memberId),
    ...allVotes.filter((vote) => vote.restaurantId !== winner).map((vote) => vote.memberId),
    ...(switched ? saidYes.map((entry) => entry.memberId) : []),
  ]);
  const toTell = [...concerned].filter(
    (memberId) =>
      !ordered.some((item) => item.memberId === memberId && item.restaurantId === winner)
  );
  if (winner !== null && switched) {
    await setRestaurant(db, date, winner, { chosen: false });
  } else {
    await dropOrdersExcept(db, date, [winner]);
  }
  if (toTell.length) {
    await db.update(fridays).set({ voteDroppedIds: toTell }).where(eq(fridays.date, date));
  }
  return switched;
}

/**
 * The Friday as closing the vote would leave it if `winner` won: the winner's orders
 * stay, all others go, and whoever that leaves without an order hears about it, by the
 * same rule as `closeVote`. For the host's preview of the messages still to come.
 */
export function projectVoteResult(view: FridayView, winner: Restaurant | null): FridayView {
  const winnerId = winner?.id ?? null;
  const switched = winner !== null && winnerId !== (view.restaurant?.id ?? null);
  const all = [...view.participants.flatMap((entry) => entry.items), ...view.preorders];
  const kept = all.filter((item) => item.restaurantId === winnerId);
  const concerned = new Set([
    ...all.map((item) => item.memberId),
    ...view.votes.filter((vote) => vote.restaurantId !== winnerId).map((vote) => vote.memberId),
    ...(switched
      ? view.participants
          .filter(
            (entry) => entry.attendance.reason === 'answered' && entry.attendance.status === 'in'
          )
          .map((entry) => entry.member.id)
      : []),
  ]);
  return {
    ...view,
    restaurant: switched ? winner : view.restaurant,
    voteClosed: true,
    preorders: [],
    ahead: [],
    voteDroppedIds: [...concerned].filter(
      (memberId) => !kept.some((item) => item.memberId === memberId)
    ),
    participants: view.participants.map((entry) => ({
      ...entry,
      items: kept.filter((item) => item.memberId === entry.member.id),
    })),
  };
}

/** Whether a Friday's group can vote at `now`; a Friday without a row is a normal one. */
function voteOpenAt(row: Friday | null, date: IsoDate, now: Date): boolean {
  return votingAt(
    {
      date,
      mode: row?.mode ?? 'delivery',
      cancelled: row?.cancelled ?? false,
      restaurantChosen: row?.restaurantChosen ?? false,
      voteClosed: Boolean(row?.voteClosedAt),
    },
    now
  );
}

/**
 * One member's vote for a Friday's restaurant, or null to take it back. Only while the
 * vote is open and only for a restaurant that can serve this Friday's host. A vote is a
 * yes: whoever had not answered or was out is in now, and gets their default there unless
 * they pick something else; coming without food stays. What they ordered ahead from the
 * restaurant they voted for before goes. Says how many dishes went and whether the vote
 * made them say yes.
 */
export async function castVote(
  db: Db,
  date: IsoDate,
  memberId: number,
  restaurantId: number | null,
  now: Date
) {
  if (!voteOpenAt(await getFridayRow(db, date), date, now)) {
    throw new ServiceError('Die Restaurantwahl für diesen Freitag ist vorbei');
  }
  // Outside the Stammtruppe, only those invited to this Friday have a say in it.
  const [voter] = await db.select().from(members).where(eq(members.id, memberId));
  if (!voter || voter.kind !== 'member' || !voter.active) {
    throw new ServiceError('Abstimmen kann nur, wer dabei ist');
  }
  if (!voter.core) {
    const [invited] = await db
      .select()
      .from(attendance)
      .where(and(eq(attendance.fridayDate, date), eq(attendance.memberId, memberId)));
    if (!invited)
      throw new ServiceError('Abstimmen kannst du an Freitagen, zu denen du eingeladen bist');
  }
  const where = and(eq(restaurantVotes.fridayDate, date), eq(restaurantVotes.memberId, memberId));
  // The count looks for the Friday's row, so a vote makes sure there is one.
  await ensureFridayRow(db, date);
  if (restaurantId === null) {
    await db.delete(restaurantVotes).where(where);
  } else {
    const options = await restaurantsForHost(db, await hostIdFor(db, date));
    if (!options.some((option) => option.id === restaurantId)) {
      throw new ServiceError('Das Restaurant steht nicht zur Wahl');
    }
    await db
      .insert(restaurantVotes)
      .values({ fridayDate: date, memberId, restaurantId })
      .onConflictDoUpdate({
        target: [restaurantVotes.fridayDate, restaurantVotes.memberId],
        set: { restaurantId, createdAt: now },
      });
  }
  // What they ordered ahead goes with the vote it came with.
  const dropped = await dropOrdersExcept(
    db,
    date,
    [await currentRestaurantId(db, date), restaurantId],
    memberId
  );
  const [answer] = await db
    .select({ status: attendance.status })
    .from(attendance)
    .where(and(eq(attendance.fridayDate, date), eq(attendance.memberId, memberId)));
  const joined = restaurantId !== null && (!answer || answer.status === 'out');
  if (joined) await setAttendance(db, date, memberId, 'in', now);
  return { dropped, joined };
}

/** Whether a Friday's vote is open at `now`, and which restaurant a member votes for. */
export async function voteState(
  db: Db,
  date: IsoDate,
  memberId: number,
  now: Date
): Promise<{ open: boolean; votedFor: number | null }> {
  const open = voteOpenAt(await getFridayRow(db, date), date, now);
  const [vote] = await db
    .select({ restaurantId: restaurantVotes.restaurantId })
    .from(restaurantVotes)
    .where(and(eq(restaurantVotes.fridayDate, date), eq(restaurantVotes.memberId, memberId)));
  return { open, votedFor: vote?.restaurantId ?? null };
}

/** Turns a Friday into one with a single price for everyone, e.g. a barbecue. */
export async function setFlat(db: Db, date: IsoDate, title: string, priceCents: number) {
  if (priceCents <= 0) throw new ServiceError('Bitte einen Betrag angeben');
  await db.transaction(async (tx) => {
    const row = await requireOpen(tx, date);
    if (row.mode !== 'flat') await tx.delete(orderItems).where(eq(orderItems.fridayDate, date));
    await tx
      .update(fridays)
      .set({
        mode: 'flat' satisfies FridayMode,
        flatTitle: title,
        flatPriceCents: priceCents,
        restaurantId: null,
        updatedAt: new Date(),
      })
      .where(eq(fridays.date, date));
  });
}

/** Records an answer. Anything but a plain yes takes back what that person had ordered. */
export async function setAttendance(
  db: Db,
  date: IsoDate,
  memberId: number,
  status: AttendanceStatus,
  now: Date = new Date()
) {
  // Whoever is out does not come later either.
  const late = status === 'out' ? { late: false, arrivesAt: null } : {};
  await db.transaction(async (tx) => {
    await tx
      .insert(attendance)
      .values({ fridayDate: date, memberId, status, updatedAt: now })
      .onConflictDoUpdate({
        target: [attendance.fridayDate, attendance.memberId],
        set: { status, updatedAt: now, ...late },
      });
    if (status !== 'in') {
      await tx
        .delete(orderItems)
        .where(and(eq(orderItems.fridayDate, date), eq(orderItems.memberId, memberId)));
    }
  });
}

/**
 * „Ich komm später“: they come, but after the food, maybe at a rough time (`21:00`), so the
 * host can order their dish later. Saying so is a yes for whoever had not answered or was
 * out; coming without food stays. `late: false` takes it back.
 */
export async function setLate(
  db: Db,
  date: IsoDate,
  memberId: number,
  late: boolean,
  arrivesAt: string | null,
  now: Date = new Date()
) {
  if (arrivesAt !== null && parseArrival(arrivesAt) !== arrivesAt) {
    throw new ServiceError('Die Uhrzeit bitte wie „21:30“');
  }
  const [answer] = await db
    .select({ status: attendance.status })
    .from(attendance)
    .where(and(eq(attendance.fridayDate, date), eq(attendance.memberId, memberId)));
  if (!late && !answer) return;
  const status = !answer || answer.status === 'out' ? 'in' : answer.status;
  const values = { status, late, arrivesAt: late ? arrivesAt : null, updatedAt: now };
  await db
    .insert(attendance)
    .values({ fridayDate: date, memberId, ...values })
    .onConflictDoUpdate({ target: [attendance.fridayDate, attendance.memberId], set: values });
}

/**
 * Closes ordering for a Friday once its deadline has passed: everyone who counts as
 * coming but picked nothing gets their default dish for the chosen restaurant. Runs at
 * most once per Friday, whoever triggers it first (a page view or the timer).
 */
export async function lockFriday(db: Db, date: IsoDate, now: Date): Promise<boolean> {
  if (!isPastDeadline(date, now)) return false;
  return db.transaction(async (tx) => {
    await ensureFridayRow(tx, date);
    // The host is written down at the lock, so payments keep going to whoever hosted even
    // if the default host changes later. The same goes for the host's usual restaurant
    // when nobody picked one.
    const [current] = await tx
      .select({ hostId: fridays.hostId, noHost: fridays.noHost })
      .from(fridays)
      .where(eq(fridays.date, date));
    const hostId = await resolveHostId(tx, current);
    const restaurantId = (await hostRestaurant(tx, hostId))?.id ?? null;
    const [row] = await tx
      .update(fridays)
      .set({
        lockedAt: now,
        updatedAt: now,
        hostId: sql`coalesce(${fridays.hostId}, ${hostId})`,
        restaurantId: sql`case when ${fridays.mode} = 'delivery' then coalesce(${fridays.restaurantId}, ${restaurantId}) else ${fridays.restaurantId} end`,
      })
      .where(and(eq(fridays.date, date), isNull(fridays.lockedAt), eq(fridays.cancelled, false)))
      .returning();
    if (!row) return false;
    // Whatever is left from another restaurant was ordered ahead for a vote it lost.
    if (row.mode === 'delivery') await dropOrdersExcept(tx, date, [row.restaurantId]);
    // Without a host around nobody orders, so nobody gets a default dish to pay for.
    const hostAway = row.hostId === null || (await awayOn(tx, date))(row.hostId);
    if (row.mode === 'delivery' && row.restaurantId && !hostAway) {
      await applyDefaults(tx, date, row.restaurantId);
    }
    return true;
  });
}

async function applyDefaults(tx: Tx, date: IsoDate, restaurantId: number) {
  const everyone = await tx
    .select()
    .from(members)
    .where(and(eq(members.kind, 'member'), eq(members.active, true)));
  const answers = await tx.select().from(attendance).where(eq(attendance.fridayDate, date));
  const absent = await absencesOverlapping(tx, date, date);
  const ordered = new Set(
    (
      await tx
        .select({ memberId: orderItems.memberId })
        .from(orderItems)
        .where(eq(orderItems.fridayDate, date))
    ).map((item) => item.memberId)
  );
  const defaults = await tx
    .select({ entry: memberDefaults, dish: dishes })
    .from(memberDefaults)
    .innerJoin(dishes, eq(dishes.id, memberDefaults.dishId))
    .where(and(eq(memberDefaults.restaurantId, restaurantId), eq(dishes.archived, false)));

  for (const member of everyone) {
    if (ordered.has(member.id)) continue;
    const answer = answers.find((entry) => entry.memberId === member.id)?.status;
    if (effectiveAttendance(member, date, answer, absent).status !== 'in') continue;
    const fallback = defaults.find((entry) => entry.entry.memberId === member.id);
    if (!fallback) continue;
    await tx.insert(orderItems).values({
      fridayDate: date,
      memberId: member.id,
      restaurantId,
      dishId: fallback.dish.id,
      name: fallback.dish.name,
      category: fallback.dish.category,
      unitPriceCents: unitPriceCents(fallback.dish.priceCents, fallback.entry.options),
      options: fallback.entry.options,
      note: fallback.entry.note,
      quantity: 1,
      isDefault: true,
    });
  }
}

/**
 * Locks the recent Fridays whose deadline has passed while nobody had the page open. A
 * Friday nobody touched has no row and nothing to lock; opening it locks it anyway.
 */
export async function lockDueFridays(db: Db, now: Date): Promise<IsoDate[]> {
  const thisWeek = currentFriday(now);
  const due = await db
    .select({ date: fridays.date })
    .from(fridays)
    .where(
      and(
        gte(fridays.date, addWeeks(thisWeek, -1)),
        lte(fridays.date, thisWeek),
        isNull(fridays.lockedAt),
        eq(fridays.cancelled, false)
      )
    );
  const locked: IsoDate[] = [];
  for (const { date } of due) {
    if (await lockFriday(db, date, now)) locked.push(date);
  }
  return locked;
}

/** Splits the amount Lieferando actually charged and stores what everyone owes. */
export async function settleFriday(db: Db, date: IsoDate, totalCents: number, now: Date) {
  // What the links told before, for Fridays released before what they told was kept.
  const before = duesOf(await loadFriday(db, date, now));
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(fridays).where(eq(fridays.date, date));
    if (!row?.lockedAt) throw new ServiceError('Erst nach Bestellschluss abrechnen');
    if (row.mode === 'flat')
      throw new ServiceError('Bei einer Pauschale gibt es nichts abzurechnen');
    const items = await tx.select().from(orderItems).where(eq(orderItems.fridayDate, date));
    const shares = splitTotal(items, totalCents);
    if (shares.length === 0) throw new ServiceError('Es wurde nichts bestellt');
    await tx.delete(charges).where(eq(charges.fridayDate, date));
    await tx.insert(charges).values(
      shares.map((share) => ({
        fridayDate: date,
        memberId: share.memberId,
        amountCents: share.totalCents,
      }))
    );
    await tx
      .update(fridays)
      .set({ finalTotalCents: totalCents, settledAt: now, updatedAt: now })
      .where(eq(fridays.date, date));
  });
  return correctPayLinks(db, date, now, before);
}

/** Undoes the split so orders can be corrected; payments stay in the ledger. */
export async function reopenSettlement(db: Db, date: IsoDate) {
  await db
    .update(fridays)
    .set({ settledAt: null, updatedAt: new Date() })
    .where(eq(fridays.date, date));
}

/** What everyone owes in total for a Friday, by member id: what the payment links tell. */
function duesOf(view: FridayView): Record<string, number> {
  return Object.fromEntries(
    view.participants.map((entry) => [String(entry.member.id), entry.money.dueCents])
  );
}

/**
 * Starts a round of corrections for whoever owes something else than the payment links told
 * them, and returns how many that are. Nothing changes before the release: the links will
 * tell the amounts as they are then. `baseline` stands in for what was told when nothing was
 * kept, as on Fridays released before it was.
 */
async function correctPayLinks(
  db: Db,
  date: IsoDate,
  now: Date,
  baseline?: Record<string, number>
): Promise<number> {
  const row = await getFridayRow(db, date);
  if (!row?.paymentReleasedAt) return 0;
  const told = Object.keys(row.paymentToldCents).length ? row.paymentToldCents : baseline;
  const dues = duesOf(await loadFriday(db, date, now));
  const changed = Object.keys(dues)
    // Whoever was not told yet gets their first link, not a correction.
    .filter((id) => told && id in told && dues[id] !== told[id])
    .map(Number);
  await db
    .update(fridays)
    .set({
      paymentToldCents: dues,
      ...(changed.length ? { paymentRound: row.paymentRound + 1, paymentChangedIds: changed } : {}),
      updatedAt: now,
    })
    .where(eq(fridays.date, date));
  return changed.length;
}

/** After prices changed, the host sends the new amount to whoever's changed; returns how many. */
export async function resendPayLinks(db: Db, date: IsoDate, now: Date) {
  const row = await getFridayRow(db, date);
  if (!row?.paymentReleasedAt || !row.paymentNotify) {
    throw new ServiceError('Erst die Zahlung mit Link freigeben');
  }
  if (row.cancelled) throw new ServiceError(`Dieser Freitag ${offWording(row)}`);
  return correctPayLinks(db, date, now);
}

/**
 * Paying opens when the host releases it, once they checked the orders and prices: before
 * that everyone's share may still change, so an amount paid early would rarely be right. A
 * cancelled Friday pays back what was paid ahead from the deadline on.
 */
export function paymentOpen(
  view: Pick<FridayView, 'date' | 'cancelled' | 'paymentReleasedAt'>,
  now: Date
): boolean {
  return view.paymentReleasedAt !== null || (view.cancelled && isPastDeadline(view.date, now));
}

/**
 * The host releases paying after the deadline, with the bot sending everyone their payment
 * link (and later the reminders) or silently. A silent release can still be told later.
 */
export async function releasePayment(db: Db, date: IsoDate, notify: boolean, now: Date) {
  const view = await loadFriday(db, date, now);
  const row = await getFridayRow(db, date);
  if (!row?.lockedAt) throw new ServiceError('Freigeben geht erst nach dem Bestellschluss');
  if (row.cancelled) throw new ServiceError(`Dieser Freitag ${offWording(row)}`);
  // The links tell the amounts as they are when they first go out.
  const tellsNow = !row.paymentReleasedAt || (notify && !row.paymentNotify);
  await db
    .update(fridays)
    .set({
      paymentReleasedAt: row.paymentReleasedAt ?? now,
      paymentNotify: row.paymentNotify || notify,
      ...(tellsNow ? { paymentToldCents: duesOf(view) } : {}),
      updatedAt: now,
    })
    .where(eq(fridays.date, date));
}

export async function recordPayment(
  db: Db,
  input: {
    date: IsoDate;
    memberId: number;
    amountCents: number;
    recordedById: number;
    /** Who got the money; null or left out for the host. */
    payeeId?: number | null;
  }
) {
  if (input.amountCents === 0) return;
  await db.insert(payments).values({
    fridayDate: input.date,
    memberId: input.memberId,
    amountCents: input.amountCents,
    payeeId: input.payeeId ?? null,
    recordedById: input.recordedById,
  });
}

/**
 * Books what someone still owes, one payment per payee, so the food money can go to
 * whoever fetched the food and the drinks money to the host. With `refunds`, money due
 * back is booked as paid back too. Returns the amount booked.
 */
export async function bookOpen(
  db: Db,
  input: { date: IsoDate; memberId: number; money: Money; recordedById: number },
  { refunds = false } = {}
): Promise<number> {
  let booked = 0;
  for (const debt of input.money.debts) {
    if (debt.openCents === 0 || (debt.openCents < 0 && !refunds)) continue;
    await recordPayment(db, {
      date: input.date,
      memberId: input.memberId,
      amountCents: debt.openCents,
      recordedById: input.recordedById,
      payeeId: debt.payeeId,
    });
    booked += debt.openCents;
  }
  return booked;
}

/**
 * Books one open debt of a Friday as received, or paid back when it is negative: only the
 * one to `payeeId`, so the other payee's stays open. Returns the amount booked.
 */
export async function settleDebt(
  db: Db,
  view: FridayView,
  input: { memberId: number; payeeId: number | null; recordedById: number }
): Promise<number> {
  const entry = view.participants.find((participant) => participant.member.id === input.memberId);
  const debt = entry?.money.debts.find(
    (candidate) => candidate.payeeId === input.payeeId && candidate.openCents !== 0
  );
  if (!debt) throw new ServiceError('Da ist nichts offen');
  await recordPayment(db, {
    date: view.date,
    memberId: input.memberId,
    amountCents: debt.openCents,
    recordedById: input.recordedById,
    payeeId: debt.payeeId,
  });
  return debt.openCents;
}

/** Forgets every payment of one person for a Friday, for when one was a mistake. */
export async function clearPayments(db: Db, date: IsoDate, memberId: number) {
  await db
    .delete(payments)
    .where(and(eq(payments.fridayDate, date), eq(payments.memberId, memberId)));
}

export async function setDrinksOptOut(db: Db, date: IsoDate, memberId: number, optOut: boolean) {
  if (optOut) {
    await db.insert(drinksOptOuts).values({ fridayDate: date, memberId }).onConflictDoNothing();
  } else {
    await db
      .delete(drinksOptOuts)
      .where(and(eq(drinksOptOuts.fridayDate, date), eq(drinksOptOuts.memberId, memberId)));
  }
}

/** The tip for this Friday, or null for the usual amount. */
export async function setTip(db: Db, date: IsoDate, tipCents: number | null) {
  await touch(db, date, { tipCents });
}

/** A voucher for this Friday's order, or null for none. */
export async function setVoucher(db: Db, date: IsoDate, voucherCents: number | null) {
  await touch(db, date, { voucherCents });
}

/**
 * Whether someone fetches the food, and who (null: the host). Once anyone has paid, the
 * money already went to someone, so it stays as it is.
 */
export async function setPickup(db: Db, date: IsoDate, pickup: boolean, pickerId: number | null) {
  const row = await getFridayRow(db, date);
  if (row?.settledAt) throw new ServiceError('Schon abgerechnet – erst die Abrechnung öffnen');
  const [paid] = await db
    .select({ id: payments.id })
    .from(payments)
    .where(eq(payments.fridayDate, date))
    .limit(1);
  if (paid) {
    throw new ServiceError('Es wurde schon bezahlt, Abholen und Abholer bleiben deshalb so');
  }
  if (pickerId !== null) {
    const [picker] = await db.select().from(members).where(eq(members.id, pickerId));
    if (!picker || picker.kind !== 'member' || !picker.active) {
      throw new ServiceError('Abholen kann nur jemand aus der Runde');
    }
  }
  await touch(db, date, { pickup, pickerId: pickup ? pickerId : null });
}

/** The drinks fee per person for the Friday, or null for the usual one; 0 means none. */
export async function setDrinksFee(db: Db, date: IsoDate, drinksFeeCents: number | null) {
  await touch(db, date, { drinksFeeCents });
}

export type Participant = {
  member: Member;
  attendance: EffectiveAttendance;
  /** When they last answered for this Friday, if they did. */
  answeredAt: Date | null;
  /** Comes after the food („Ich komm später“), at `arrivesAt` (`21:00`) if they said. */
  late: boolean;
  arrivesAt: string | null;
  addedById: number | null;
  items: OrderItem[];
  itemsCents: number;
  hasDefault: boolean;
  /** Before the lock: the default this silent member is going to get. */
  projectedDefault: { name: string; unitPriceCents: number } | null;
  share: MemberShare | null;
  drinksOptOut: boolean;
  money: Money;
};

/**
 * A restaurant ordered ahead from, with its estimated fees if it won and how many would
 * share them: those who eat now or ordered there.
 */
export type AheadEstimate = { restaurant: Restaurant; estimate: FeeEstimate; eaters: number };

export type FridayView = {
  date: IsoDate;
  host: Member | null;
  hostIsDefault: boolean;
  /** An admin put the Friday at nobody's place: the group sorts out who takes it over. */
  noHost: boolean;
  /** The host is away that day, so someone has to take over or the Friday is called off. */
  hostAbsent: boolean;
  /** Called off for the app; with `paused` the evening still takes place (`setPaused`). */
  cancelled: boolean;
  paused: boolean;
  cancelReason: string | null;
  note: string | null;
  mode: FridayMode;
  flatTitle: string | null;
  flatPriceCents: number | null;
  restaurant: Restaurant | null;
  /** Someone fetches the food: the restaurant offers it and the host chose it. */
  pickup: boolean;
  /** Who fetches it, pays the restaurant and gets the food money; the host unless set. */
  picker: Member | null;
  /** The restaurant delivers to this Friday's host (otherwise it can only be fetched). */
  restaurantDelivers: boolean;
  /** The host picked the restaurant, so there is no vote. */
  restaurantChosen: boolean;
  /** The vote was counted. */
  voteClosed: boolean;
  votes: Vote[];
  /**
   * Whom the vote left without an order from the restaurant it decided on: their orders
   * went, their pick lost, or they said yes to the restaurant it replaced.
   */
  voteDroppedIds: number[];
  /**
   * Ordered ahead during the vote from the restaurant someone votes for: it counts only
   * if that restaurant wins.
   */
  preorders: OrderItem[];
  /** For each restaurant ordered ahead from, roughly what its fees would come to. */
  ahead: AheadEstimate[];
  /** True when no restaurant was picked and the default one applies. */
  restaurantIsDefault: boolean;
  dishes: Dish[];
  deadline: Date;
  orderTime: Date;
  locked: boolean;
  settled: boolean;
  /** When the host released paying; null while nobody can pay yet. */
  paymentReleasedAt: Date | null;
  /** Whether the bot sends payment links and reminders once paying is released. */
  paymentNotify: boolean;
  /** How often the host sent the payment links again; each time they go out anew. */
  paymentRound: number;
  /** Whom the last correction is for: their amount changed since the links told them. */
  paymentChangedIds: number[];
  finalTotalCents: number | null;
  participants: Participant[];
  estimate: FeeEstimate | null;
  shares: MemberShare[];
  /** The drinks fee per person this Friday (0 when switched off). */
  drinksFeeCents: number;
  /** What the host set for this Friday; null means the restaurant's tip. */
  fixedTipCents: number | null;
  customDrinksFeeCents: number | null;
  /** A voucher the host entered for this Friday's order, or null. */
  voucherCents: number | null;
  /** What the drinks fees add up to: the host's drinks kitty. */
  drinksTotalCents: number;
};

/** Everything a Friday page shows, after closing ordering if the deadline has passed. */
export async function loadFriday(db: Db, date: IsoDate, now: Date): Promise<FridayView> {
  await closeVote(db, date, now);
  await lockFriday(db, date, now);
  const row = await getFridayRow(db, date);
  const defaultHost = await getDefaultHost(db);
  const mode = row?.mode ?? 'delivery';

  const answers = await db.select().from(attendance).where(eq(attendance.fridayDate, date));
  const ledger = await db.select().from(payments).where(eq(payments.fridayDate, date));
  const optedOut = new Set(
    (
      await db
        .select({ memberId: drinksOptOuts.memberId })
        .from(drinksOptOuts)
        .where(eq(drinksOptOuts.fridayDate, date))
    ).map((entry) => entry.memberId)
  );
  const involvedIds = [...new Set([...answers, ...ledger].map((entry) => entry.memberId))];
  const people = await db
    .select()
    .from(members)
    .where(
      or(
        and(eq(members.kind, 'member'), eq(members.active, true), eq(members.core, true)),
        involvedIds.length ? inArray(members.id, involvedIds) : undefined
      )
    )
    .orderBy(asc(members.name));
  const hostId = hostIdOf(row, defaultHost?.id ?? null);
  const host =
    people.find((person) => person.id === hostId) ??
    (hostId ? ((await db.select().from(members).where(eq(members.id, hostId)))[0] ?? null) : null);

  const defaultRestaurant =
    mode === 'delivery' && !row?.restaurantId ? await hostRestaurant(db, hostId) : null;
  const restaurantId =
    mode === 'delivery' ? (row?.restaurantId ?? defaultRestaurant?.id ?? null) : null;
  const [restaurant] = restaurantId
    ? await db.select().from(restaurants).where(eq(restaurants.id, restaurantId))
    : [];
  const menu = restaurantId
    ? await db
        .select()
        .from(dishes)
        .where(and(eq(dishes.restaurantId, restaurantId), eq(dishes.archived, false)))
        .orderBy(asc(dishes.sortOrder), asc(dishes.id))
    : [];
  const defaults = restaurantId
    ? (
        await db
          .select({ entry: memberDefaults, dish: dishes })
          .from(memberDefaults)
          .leftJoin(dishes, eq(dishes.id, memberDefaults.dishId))
          .where(eq(memberDefaults.restaurantId, restaurantId))
      ).filter((entry) => !entry.dish?.archived)
    : [];

  const ordered = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.fridayDate, date))
    .orderBy(asc(orderItems.id));
  // Only the Friday's restaurant counts; anything else was ordered ahead during the vote.
  const items = ordered.filter((item) => item.restaurantId === restaurantId);
  const preorders = ordered.filter((item) => item.restaurantId !== restaurantId);
  const absent = await absencesOverlapping(db, date, date);
  const hostAway =
    hostId !== null &&
    isAway(hostId, date, answers.find((entry) => entry.memberId === hostId)?.status, absent);
  // The drinks money is the host's kitty; without a host around there is none to pay into.
  const hostAround = hostId !== null && !hostAway;
  const drinksFeeCents = hostAround ? (row?.drinksFeeCents ?? DRINKS_FEE_CENTS) : 0;
  const storedCharges = await db.select().from(charges).where(eq(charges.fridayDate, date));
  const settled = Boolean(row?.settledAt);

  const locked = Boolean(row?.lockedAt);
  const cancelled = row?.cancelled ?? false;
  const base = hostLast(people, hostId, (member) => member.id).map((member) => {
    const answer = answers.find((entry) => entry.memberId === member.id);
    const own = items.filter((item) => item.memberId === member.id);
    const fallback = defaults.find((entry) => entry.entry.memberId === member.id);
    // A default of „nix“ means: when they say nothing, they come without eating.
    // A flat-price evening needs a yes, except from its host, who is there anyway.
    const silentMeans =
      mode === 'flat'
        ? member.id === hostId
          ? 'in'
          : 'out'
        : fallback && !fallback.dish
          ? 'nofood'
          : 'in';
    const attendance = effectiveAttendance(member, date, answer?.status, absent, silentMeans);
    // Until the lock, a silent member's default is what they will get, so the estimate
    // counts it; otherwise early payers would pay fees split among too few people.
    const projectedDefault =
      !locked &&
      member.kind === 'member' &&
      attendance.status === 'in' &&
      own.length === 0 &&
      fallback?.dish
        ? {
            name: fallback.dish.name,
            unitPriceCents: unitPriceCents(fallback.dish.priceCents, fallback.entry.options),
          }
        : null;
    return {
      member,
      attendance,
      answeredAt: answer?.updatedAt ?? null,
      late: (answer?.late ?? false) && attendance.status !== 'out',
      arrivesAt: answer?.arrivesAt ?? null,
      addedById: answer?.addedById ?? null,
      items: own,
      itemsCents: own.reduce((sum, item) => sum + item.unitPriceCents * item.quantity, 0),
      hasDefault: Boolean(fallback),
      projectedDefault,
    };
  });

  const priced = withDefaults(
    items,
    base.flatMap((entry) =>
      entry.projectedDefault
        ? [{ memberId: entry.member.id, unitPriceCents: entry.projectedDefault.unitPriceCents }]
        : []
    )
  );
  const subtotal = priced.reduce((sum, item) => sum + item.unitPriceCents * item.quantity, 0);
  const area = restaurant ? await restaurantHostIds(db, restaurant.id) : [];
  const restaurantDelivers = area.length === 0 || (hostId !== null && area.includes(hostId));
  const votes = await db
    .select({ memberId: restaurantVotes.memberId, restaurantId: restaurantVotes.restaurantId })
    .from(restaurantVotes)
    .where(eq(restaurantVotes.fridayDate, date))
    .orderBy(asc(restaurantVotes.createdAt));
  // A restaurant that does not deliver to the host can only be fetched.
  const pickup = Boolean(restaurant?.pickup && (row?.pickup || !restaurantDelivers));
  const picker = !pickup
    ? null
    : ((row?.pickerId
        ? (people.find((person) => person.id === row.pickerId) ??
          (await db.select().from(members).where(eq(members.id, row.pickerId)))[0])
        : null) ?? host);
  const estimate = restaurant
    ? estimateFees(
        subtotal,
        restaurant,
        row?.tipCents ?? restaurant.tipCents,
        row?.voucherCents ?? 0,
        pickup
      )
    : null;
  const finalTotalCents = row?.finalTotalCents ?? null;
  const flatPrice = row?.flatPriceCents ?? 0;
  const shares: MemberShare[] = cancelled
    ? []
    : mode === 'flat'
      ? base
          .filter((entry) => entry.attendance.status === 'in')
          .map((entry) => ({
            memberId: entry.member.id,
            itemsCents: flatPrice,
            sharedCents: 0,
            totalCents: flatPrice,
          }))
      : splitTotal(priced, finalTotalCents ?? estimate?.totalCents ?? subtotal);

  // Each restaurant someone ordered ahead from or votes for, with roughly what its fees would
  // come to if it won. It is priced like the Friday's restaurant: what was ordered there,
  // plus the default there of whoever comes and has nothing there, so both estimates split
  // their fees among the people who would really eat.
  const voteRuns = voteOpenAt(row ?? null, date, now);
  const aheadIds = [
    ...new Set([
      ...preorders.map((item) => item.restaurantId),
      ...(voteRuns ? votes.map((vote) => vote.restaurantId) : []).filter(
        (id) => id !== restaurantId
      ),
    ]),
  ];
  const aheadRestaurants = aheadIds.length
    ? await db.select().from(restaurants).where(inArray(restaurants.id, aheadIds))
    : [];
  const aheadDefaults = aheadIds.length
    ? (
        await db
          .select({ entry: memberDefaults, dish: dishes })
          .from(memberDefaults)
          .innerJoin(dishes, eq(dishes.id, memberDefaults.dishId))
          .where(inArray(memberDefaults.restaurantId, aheadIds))
      ).filter((entry) => !entry.dish.archived)
    : [];
  const hungry = new Set(
    base
      .filter((entry) => entry.member.kind === 'member' && entry.attendance.status === 'in')
      .map((entry) => entry.member.id)
  );
  const ahead = await Promise.all(
    aheadRestaurants.map(async (option): Promise<AheadEstimate> => {
      const there = withDefaults(
        preorders.filter((item) => item.restaurantId === option.id),
        aheadDefaults
          .filter(({ entry }) => entry.restaurantId === option.id && hungry.has(entry.memberId))
          .map(({ entry, dish }) => ({
            memberId: entry.memberId,
            unitPriceCents: unitPriceCents(dish.priceCents, entry.options),
          }))
      );
      const optionArea = await restaurantHostIds(db, option.id);
      const delivers = optionArea.length === 0 || (hostId !== null && optionArea.includes(hostId));
      const estimate = estimateFees(
        there.reduce((sum, item) => sum + item.unitPriceCents * item.quantity, 0),
        option,
        row?.tipCents ?? option.tipCents,
        row?.voucherCents ?? 0,
        !delivers && option.pickup
      );
      return { restaurant: option, estimate, eaters: eaterCount(there) };
    })
  );

  const participants = base.map((entry): Participant => {
    const share = shares.find((candidate) => candidate.memberId === entry.member.id) ?? null;
    const charge = storedCharges.find((candidate) => candidate.memberId === entry.member.id);
    const foodCents =
      settled && mode === 'delivery' ? (charge?.amountCents ?? 0) : (share?.totalCents ?? 0);
    const drinksOptOut = optedOut.has(entry.member.id);
    const comes = entry.attendance.status !== 'out' && !cancelled;
    return {
      ...entry,
      share,
      drinksOptOut,
      money: moneyFor({
        memberId: entry.member.id,
        hostId,
        pickerId: picker?.id ?? null,
        foodCents,
        drinksCents: comes && !drinksOptOut ? drinksFeeCents : 0,
        payments: ledger.filter((payment) => payment.memberId === entry.member.id),
      }),
    };
  });

  const view: FridayView = {
    date,
    host,
    hostIsDefault: !row?.hostId && !row?.noHost,
    noHost: row?.noHost ?? false,
    hostAbsent: hostAway,
    cancelled,
    paused: cancelled && (row?.paused ?? false),
    cancelReason: row?.cancelReason ?? null,
    note: row?.note ?? null,
    mode,
    flatTitle: row?.flatTitle ?? null,
    flatPriceCents: row?.flatPriceCents ?? null,
    restaurant: restaurant ?? null,
    pickup,
    picker,
    restaurantDelivers,
    restaurantChosen: row?.restaurantChosen ?? false,
    voteClosed: Boolean(row?.voteClosedAt),
    votes,
    voteDroppedIds: row?.voteDroppedIds ?? [],
    preorders,
    ahead,
    restaurantIsDefault: Boolean(defaultRestaurant),
    dishes: menu,
    deadline: orderDeadline(date),
    orderTime: orderTime(date),
    locked,
    settled,
    paymentReleasedAt: row?.paymentReleasedAt ?? null,
    paymentNotify: row?.paymentNotify ?? false,
    paymentRound: row?.paymentRound ?? 0,
    paymentChangedIds: row?.paymentChangedIds ?? [],
    finalTotalCents,
    participants,
    estimate,
    shares,
    drinksFeeCents,
    fixedTipCents: row?.tipCents ?? null,
    customDrinksFeeCents: row?.drinksFeeCents ?? null,
    voucherCents: row?.voucherCents ?? null,
    drinksTotalCents: participants.reduce((sum, entry) => sum + entry.money.drinksCents, 0),
  };
  // Unless the host released paying, silently or not, the links go out the next morning
  // with the amounts as they are then.
  if (locked && !cancelled && !view.paymentReleasedAt && now >= autoReleaseAt(date)) {
    await db
      .update(fridays)
      .set({
        paymentReleasedAt: now,
        paymentNotify: true,
        paymentToldCents: duesOf(view),
        updatedAt: now,
      })
      .where(and(eq(fridays.date, date), isNull(fridays.paymentReleasedAt)));
    view.paymentReleasedAt = now;
    view.paymentNotify = true;
  }
  return view;
}

export type CalendarEntry = {
  date: IsoDate;
  host: Member | null;
  hostIsDefault: boolean;
  /** Put at nobody's place by an admin; someone has to take it over. */
  noHost: boolean;
  cancelled: boolean;
  paused: boolean;
  cancelReason: string | null;
  note: string | null;
  mode: FridayMode;
  flatTitle: string | null;
  flatPriceCents: number | null;
  restaurant: Pick<Restaurant, 'id' | 'name' | 'cuisine'> | null;
  restaurantIsDefault: boolean;
  hostAbsent: boolean;
  absentMemberIds: number[];
  /** Members and the guests added to this Friday, with whether they come, by name. */
  people: CalendarPerson[];
  /** The group still votes on its restaurant; only known for the first Friday. */
  voting: boolean;
};

export type CalendarPerson = AttendancePerson;

/** The coming Fridays with host, restaurant and who is away, for the calendar. */
export async function loadCalendar(
  db: Db,
  from: IsoDate,
  weeks: number,
  now?: Date
): Promise<CalendarEntry[]> {
  const dates = fridaysFrom(from, weeks);
  const to = dates[dates.length - 1]!;
  const rows = await db
    .select()
    .from(fridays)
    .where(and(gte(fridays.date, from), lte(fridays.date, to)));
  const everyone = await db.select().from(members);
  const defaultHost = everyone.find((member) => member.isDefaultHost && member.active) ?? null;
  // With `now`, whether the group still votes on the first Friday's restaurant.
  const first = rows.find((entry) => entry.date === from) ?? null;
  const votingFirst =
    now !== undefined &&
    voteOpenAt(first, from, now) &&
    (await restaurantsForHost(db, hostIdOf(first, defaultHost?.id ?? null))).length > 1;
  const allRestaurants = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      cuisine: restaurants.cuisine,
      archived: restaurants.archived,
    })
    .from(restaurants);
  const absent = await absencesOverlapping(db, from, to);
  const answers = await db
    .select()
    .from(attendance)
    .where(and(gte(attendance.fridayDate, from), lte(attendance.fridayDate, to)));
  // Only the restaurant matters, and only whether the default is „nix“.
  const nothingDefaults = await db
    .select({ memberId: memberDefaults.memberId, restaurantId: memberDefaults.restaurantId })
    .from(memberDefaults)
    .where(isNull(memberDefaults.dishId));

  return dates.map((date) => {
    const row = rows.find((entry) => entry.date === date);
    const hostId = hostIdOf(row, defaultHost?.id ?? null);
    const host = everyone.find((member) => member.id === hostId) ?? null;
    const dayAnswers = answers.filter((entry) => entry.fridayDate === date);
    // Away unless they said yes for this Friday after all (`isAway`).
    const absentMemberIds = [...new Set(absent.map((absence) => absence.memberId))].filter(
      (memberId) =>
        isAway(
          memberId,
          date,
          dayAnswers.find((entry) => entry.memberId === memberId)?.status,
          absent
        )
    );
    const mode = row?.mode ?? 'delivery';
    const defaultRestaurant =
      allRestaurants.find((entry) => entry.id === host?.defaultRestaurantId && !entry.archived) ??
      null;
    const restaurantId = mode === 'delivery' ? (row?.restaurantId ?? defaultRestaurant?.id) : null;
    // The same rule as the Friday page (loadFriday): silence means in, „nix“ as default means
    // coming without food, and a flat-price evening needs a yes.
    const people = everyone
      .filter(
        (member) =>
          (member.kind === 'member' && member.active && member.core) ||
          dayAnswers.some((entry) => entry.memberId === member.id)
      )
      .map((member) => {
        const answer = dayAnswers.find((entry) => entry.memberId === member.id)?.status;
        const eatsNothing = nothingDefaults.some(
          (entry) => entry.memberId === member.id && entry.restaurantId === restaurantId
        );
        const silentMeans =
          mode === 'flat' ? (member.id === host?.id ? 'in' : 'out') : eatsNothing ? 'nofood' : 'in';
        const effective = effectiveAttendance(member, date, answer, absent, silentMeans);
        return {
          id: member.id,
          name: member.name,
          status: effective.status,
          answered: effective.reason === 'answered' || (mode === 'flat' && member.id === host?.id),
          waiting: effective.reason === 'silent' && effective.status === 'out',
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'de'));
    return {
      people: hostLast(people, host?.id ?? null, (person) => person.id),
      date,
      host,
      hostIsDefault: !row?.hostId && !row?.noHost,
      noHost: row?.noHost ?? false,
      cancelled: row?.cancelled ?? false,
      paused: Boolean(row?.cancelled && row.paused),
      cancelReason: row?.cancelReason ?? null,
      note: row?.note ?? null,
      mode,
      flatTitle: row?.flatTitle ?? null,
      flatPriceCents: row?.flatPriceCents ?? null,
      restaurant:
        mode === 'delivery'
          ? row?.restaurantId
            ? (allRestaurants.find((entry) => entry.id === row.restaurantId) ?? null)
            : defaultRestaurant
          : null,
      restaurantIsDefault: mode === 'delivery' && !row?.restaurantId && Boolean(defaultRestaurant),
      hostAbsent: host ? absentMemberIds.includes(host.id) : false,
      absentMemberIds,
      voting: date === from && votingFirst,
    };
  });
}

/**
 * The Fridays from `from` to `to` that `memberId` hosts and that still take place, from
 * this week on: what someone who enters an absence has to find a substitute for.
 */
export async function hostedFridaysBetween(
  db: Db,
  memberId: number,
  from: IsoDate,
  to: IsoDate,
  now: Date
): Promise<IsoDate[]> {
  const start = currentFriday(now);
  if (to < start) return [];
  const weeks = Math.min(Math.floor(daysBetween(start, to) / 7) + 1, 53);
  const entries = await loadCalendar(db, start, weeks);
  return entries
    .filter(
      (entry) => isWithin(entry.date, from, to) && entry.host?.id === memberId && !entry.cancelled
    )
    .map((entry) => entry.date);
}

/** What one person still owes one payee, or gets back, for an earlier Friday. */
export type OpenBalance = {
  fridayDate: IsoDate;
  member: Pick<Member, 'id' | 'name' | 'kind' | 'phone'>;
  /** Who brought a guest; their open money is that person's to sort out. */
  addedById: number | null;
  money: Money;
  debt: Debt;
  payee: Pick<Member, 'id' | 'name' | 'paypalMe'> | null;
  /** The Friday's host, who may tick it off like the payee. */
  hostId: number | null;
  title: string;
};

const BALANCE_LOOKBACK_WEEKS = 8;

/**
 * Everyone who still owes money or gets some back for the Fridays before `before`, once
 * the Friday's amounts are final (`isBilled`), one entry per payee.
 */
export async function openBalances(db: Db, before: IsoDate, now: Date): Promise<OpenBalance[]> {
  const candidates = await db
    .select({ date: fridays.date })
    .from(fridays)
    .where(
      and(
        gte(fridays.date, addWeeks(before, -BALANCE_LOOKBACK_WEEKS)),
        lte(fridays.date, addWeeks(before, -1))
      )
    )
    .orderBy(asc(fridays.date));
  const result: OpenBalance[] = [];
  for (const { date } of candidates) {
    const view = await loadFriday(db, date, now);
    if (!isBilled(view)) continue;
    const title = view.cancelled
      ? view.paused
        ? 'ohne Bestellsystem'
        : 'abgesagt'
      : view.mode === 'flat'
        ? (view.flatTitle ?? 'Pauschale')
        : (view.restaurant?.name ?? 'Freitag');
    for (const participant of view.participants) {
      for (const debt of participant.money.debts) {
        if (debt.openCents === 0) continue;
        const payee = payeeOf(view, debt);
        result.push({
          fridayDate: date,
          member: participant.member,
          addedById: participant.addedById,
          money: participant.money,
          debt,
          payee: payee ? { id: payee.id, name: payee.name, paypalMe: payee.paypalMe } : null,
          hostId: view.host?.id ?? null,
          title,
        });
      }
    }
  }
  return result;
}

/** A member's own open balances and those of the guests they brought. */
export async function openBalancesFor(db: Db, memberId: number, before: IsoDate, now: Date) {
  return (await openBalances(db, before, now)).filter(
    (balance) => balance.member.id === memberId || balance.addedById === memberId
  );
}
